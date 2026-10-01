'use strict';

// 腾讯官方事件长连接（wss://api.sgroup.qq.com/websocket）。
//
// 三类错误的恢复策略各不相同（规格用户故事 37），在这里分开处理：
//   鉴权失败（关码 4004）      → 作废 token 重取，再连
//   会话失效（4006/4007/4900-4913，或 op9 且 d 为假）→ 清 session，下次 Hello 走 Identify
//   限频（4008）               → 等 60s 再连
// 其它断开按 [2,5,10,30,60]s 退避重连，短暂抖动靠 Resume 续上（用户故事 38）。

const EventEmitter = require('events');
const { WebSocket } = require('ws');

const OP = { DISPATCH: 0, HEARTBEAT: 1, IDENTIFY: 2, RESUME: 6, RECONNECT: 7, INVALID_SESSION: 9, HELLO: 10, HEARTBEAT_ACK: 11 };

// 官方 intents：群 @ 消息(25) + 单聊/私信(12) + 互动(26) + 公域 @(30)。
// 自用形态只需要单聊，但位与参考实现保持一致，免得日后排查对不上。
const INTENTS = (1 << 25) | (1 << 30) | (1 << 12) | (1 << 26);

const FATAL_CLOSE_CODES = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915]);
const SESSION_INVALID_CODES = new Set([4006, 4007, ...Array.from({ length: 14 }, (_, i) => 4900 + i)]);
const RATE_LIMIT_DELAY_MS = 60000;
const QUICK_DISCONNECT_MS = 5000;
const MAX_QUICK_DISCONNECTS = 3;
const DEDUP_TTL_MS = 300000;
const DEDUP_MAX = 1000;

class Deduper {
  constructor({ ttlMs = DEDUP_TTL_MS, max = DEDUP_MAX } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.seen = new Map();
  }

  isDuplicate(id, nowMs) {
    if (!id) return false;
    // 归一成字符串：id 从 JSON 来，同一条事件可能以 1 / "1" 两种形态到手（Resume 重投、
    // 服务端重发），Map 的键是身份比较，不归一就会双双放行、lzt 收到两遍。
    const key = String(id);
    const prev = this.seen.get(key);
    if (prev !== undefined && nowMs - prev < this.ttlMs) return true;
    this.seen.set(key, nowMs);
    if (this.seen.size > this.max) {
      const cutoff = nowMs - this.ttlMs;
      for (const [k, v] of this.seen) if (v < cutoff) this.seen.delete(k);
    }
    return false;
  }
}

class Gateway extends EventEmitter {
  constructor({ config, tokens, rest, log, now, WebSocketImpl } = {}) {
    super();
    this.config = config;
    this.tokens = tokens;
    this.rest = rest;
    this.log = log || { hop() {}, error() {} };
    this.now = now || (() => Date.now());
    this.WebSocketImpl = WebSocketImpl || WebSocket;

    this.ws = null;
    this.sessionId = null;
    this.lastSeq = null;
    this.heartbeatTimer = null;
    this.heartbeatIntervalMs = 30000;
    this.reconnectAttempts = 0;
    this.quickDisconnects = 0;
    this.stopped = false;
    this.connected = false;
    this.deduper = new Deduper();
  }

  async start() {
    this.stopped = false;
    await this._connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.heartbeatTimer);
    if (this.ws) {
      try { this.ws.close(1000, 'bye'); } catch { /* 已断 */ }
      this.ws = null;
    }
    this.connected = false;
  }

  async _connect() {
    if (this.stopped) return;
    try {
      const url = this.config.wsUrl || await this.rest.getGatewayUrl();
      // 凭据预检：拿不到 token 的失败在这里就报成 "connect failed"，不必等 socket 开来才发现；
      // 顺带把 token 灌进缓存，HELLO 到 Identify 之间不必再等一次网络往返。
      await this.tokens.get();
      const ws = new this.WebSocketImpl(url, {
        headers: { 'User-Agent': 'cyx-qqbot-bridge/1.0' },
      });
      this.ws = ws;
      this._openedAt = this.now();

      ws.on('message', (data) => this._onMessage(data));
      ws.on('close', (code, reason) => this._onClose(code, reason));
      ws.on('error', (e) => this.log.error(`[ws] error: ${e.message}`));

      await new Promise((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      this.log.hop('ws', `connected ${url}`);
      this.emit('state', { connected: true });
    } catch (e) {
      this.log.error(`[ws] connect failed: ${e.message}`);
      this._scheduleReconnect();
    }
  }

  _onMessage(data) {
    let payload;
    try { payload = JSON.parse(data.toString()); } catch { return; }
    const { op, t, s, d } = payload;

    if (typeof s === 'number' && (this.lastSeq === null || s > this.lastSeq)) this.lastSeq = s;

    switch (op) {
      case OP.HELLO: {
        const hb = (d && d.heartbeat_interval) || 30000;
        this.heartbeatIntervalMs = hb * 0.8;
        this._startHeartbeat();
        this.connected = true;
        if (this.sessionId && this.lastSeq !== null) this._sendResume();
        else this._sendIdentify();
        break;
      }
      case OP.DISPATCH: {
        if (t === 'READY') {
          this.sessionId = d && d.session_id;
          this.reconnectAttempts = 0;
          this.quickDisconnects = 0;
          this.log.hop('ws', `READY session=${this.sessionId}`);
          this.emit('ready', d);
        } else if (t === 'RESUMED') {
          this.reconnectAttempts = 0;
          this.log.hop('ws', 'RESUMED');
          this.emit('resumed');
        } else {
          const id = d && d.id;
          if (id && this.deduper.isDuplicate(String(id), this.now())) {
            this.log.hop('ws', `dup event ${t} id=${id} → 丢弃`);
            return;
          }
          this.emit('event', { t, d });
        }
        break;
      }
      case OP.HEARTBEAT_ACK:
      case OP.HEARTBEAT:
        break;
      case OP.RECONNECT:
        // 服务端要求重连：会话保留，重连后 Resume
        this.log.hop('ws', 'op7 server reconnect');
        this._closeNow(4000);
        break;
      case OP.INVALID_SESSION:
        if (!d) { this.sessionId = null; this.lastSeq = null; }
        this.log.hop('ws', `op9 invalid session resumable=${Boolean(d)}`);
        this._closeNow(4009);
        break;
      default:
        break;
    }
  }

  _sendIdentify() {
    this._send({
      op: OP.IDENTIFY,
      d: {
        token: `QQBot ${this._tokenCache || ''}`,
        intents: INTENTS,
        shard: [0, 1],
        properties: { $os: 'windows', $browser: 'cyx-qqbot-bridge', $device: 'cyx-qqbot-bridge' },
      },
    });
  }

  _sendResume() {
    this._send({
      op: OP.RESUME,
      d: { token: `QQBot ${this._tokenCache || ''}`, session_id: this.sessionId, seq: this.lastSeq },
    });
  }

  async _send(obj) {
    if (obj.op === OP.IDENTIFY || obj.op === OP.RESUME) {
      // Identify/Resume 里要带 token，这里同步取一次
      try {
        this._tokenCache = await this.tokens.get();
        obj.d.token = `QQBot ${this._tokenCache}`; // Identify 与 Resume 同一形状
      } catch (e) {
        this.log.error(`[ws] token for ${obj.op} failed: ${e.message}`);
        this._closeNow(4004);
        return;
      }
    }
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify(obj)); } catch (e) { this.log.error(`[ws] send failed: ${e.message}`); }
    }
  }

  _startHeartbeat() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this._send({ op: OP.HEARTBEAT, d: this.lastSeq });
    }, this.heartbeatIntervalMs);
    if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
  }

  _closeNow(code) {
    if (this.ws) {
      try { this.ws.close(code); } catch { /* noop */ }
    }
  }

  _onClose(code, reason) {
    this.connected = false;
    clearInterval(this.heartbeatTimer);
    this.emit('state', { connected: false, code });
    const lived = this.now() - (this._openedAt || 0);
    this.log.hop('ws', `closed code=${code} lived=${lived}ms reason=${reason || ''}`);

    if (this.stopped) return;

    if (FATAL_CLOSE_CODES.has(code)) {
      this.log.error(`[ws] 致命关码 ${code} → 停止重连（配置/权限问题，重试无意义）`);
      this.emit('fatal', { code });
      this.stopped = true;
      return;
    }
    if (code === 4004) {
      this.log.error('[ws] 4004 → token 作废，重新获取');
      this.tokens.invalidate();
    }
    if (SESSION_INVALID_CODES.has(code)) {
      this.sessionId = null;
      this.lastSeq = null;
      this.log.hop('ws', 'session 失效 → 下次走 Identify');
    }
    if (code === 4008) {
      this.log.error(`[ws] 4008 限频 → ${RATE_LIMIT_DELAY_MS / 1000}s 后再连`);
      setTimeout(() => this._scheduleReconnect(true), RATE_LIMIT_DELAY_MS).unref?.();
      return;
    }
    if (lived < QUICK_DISCONNECT_MS && ++this.quickDisconnects >= MAX_QUICK_DISCONNECTS) {
      this.log.error(`[ws] 连续 ${MAX_QUICK_DISCONNECTS} 次秒断 → 停止重连（八成是凭据或权限不对）`);
      this.emit('fatal', { code, reason: 'quick-disconnect' });
      this.stopped = true;
      return;
    }
    this._scheduleReconnect();
  }

  _scheduleReconnect(skipBackoff) {
    if (this.stopped) return;
    const backoff = this.config.reconnectBackoffMs || [2000, 5000, 10000, 30000, 60000];
    const delay = skipBackoff ? 0 : backoff[Math.min(this.reconnectAttempts, backoff.length - 1)];
    this.reconnectAttempts += 1;
    if (this.reconnectAttempts > (this.config.maxReconnectAttempts || 100)) {
      this.log.error('[ws] 重连次数超上限 → 停止');
      this.emit('fatal', { reason: 'max-reconnects' });
      this.stopped = true;
      return;
    }
    this.log.hop('ws', `reconnect in ${delay}ms (attempt ${this.reconnectAttempts})`);
    const timer = setTimeout(() => { this._connect(); }, delay);
    if (timer.unref) timer.unref();
  }
}

module.exports = { Gateway, Deduper, OP, INTENTS, FATAL_CLOSE_CODES, SESSION_INVALID_CODES };
