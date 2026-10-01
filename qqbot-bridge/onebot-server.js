'use strict';

// OneBot 侧：在 :3001 上冒充 LLOneBot。filter.js 是客户端，桥是服务端——方向不能弄反。
//
// 同一个端口同时提供：
//   ws://127.0.0.1:3001        正向 WebSocket（事件推送 + 动作调用）
//   POST http://…:3001/get_image   filter.js 取入站图片（它只在上游 url 缺失时才走这条）
//   POST http://…:3001/get_file    filter.js 取入站视频/文件
//   GET  http://…:3001/health      桥自身的可观测面

const http = require('http');
const { WebSocketServer } = require('ws');

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

class OneBotServer {
  constructor({ host = '127.0.0.1', port = 3001, log, onAction, healthProvider, mediaResolver } = {}) {
    this.host = host;
    this.port = port;
    this.log = log || { hop() {}, error() {} };
    this.onAction = onAction;
    this.healthProvider = healthProvider || (() => ({}));
    this.mediaResolver = mediaResolver || {};
    this.clients = new Set();
    this.server = null;
    this.wss = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => this._onHttp(req, res));
      this.wss = new WebSocketServer({ noServer: true });

      this.server.on('upgrade', (req, socket, head) => {
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.wss.emit('connection', ws, req);
        });
      });

      this.wss.on('connection', (ws) => this._onClient(ws));
      this.server.on('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.port = this.server.address().port;
        this.log.hop('onebot', `listening ws://${this.host}:${this.port}`);
        resolve({ port: this.port });
      });
    });
  }

  stop() {
    for (const c of this.clients) {
      try { c.close(); } catch { /* 已断 */ }
    }
    this.clients.clear();
    if (this.wss) this.wss.close();
    if (this.server) this.server.close();
  }

  get clientCount() { return this.clients.size; }

  _onClient(ws) {
    this.clients.add(ws);
    this.log.hop('onebot', `filter 接入（当前 ${this.clients.size} 个客户端）`);
    ws.on('message', (data) => this._onClientMessage(ws, data));
    ws.on('close', () => {
      this.clients.delete(ws);
      this.log.hop('onebot', `filter 断开（剩 ${this.clients.size} 个客户端）`);
    });
    ws.on('error', (e) => this.log.error(`[onebot] client error: ${e.message}`));
  }

  async _onClientMessage(ws, data) {
    let frame;
    try { frame = JSON.parse(data.toString()); } catch (e) {
      this.log.error(`[onebot] 无法解析的帧: ${e.message}`);
      return;
    }
    if (!frame || typeof frame.action !== 'string') {
      // filter.js 只发动作帧；其它形状原样记下，不猜
      this.log.hop('onebot', `收到非动作帧: ${data.toString().slice(0, 120)}`);
      return;
    }

    let resp;
    try {
      resp = await this.onAction({ action: frame.action, params: frame.params || {} });
    } catch (e) {
      this.log.error(`[onebot] action ${frame.action} 抛错: ${e.message}`);
      resp = { status: 'failed', retcode: 1400, data: null, message: e.message };
    }
    if (frame.echo !== undefined) resp.echo = frame.echo;
    this._sendTo(ws, resp);
  }

  _sendTo(ws, obj) {
    if (ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(obj)); } catch (e) { this.log.error(`[onebot] send failed: ${e.message}`); }
  }

  // 事件推送：推向所有已连接的 filter 实例（并行期也只有一个）
  broadcast(obj) {
    const payload = JSON.stringify(obj);
    for (const ws of this.clients) {
      if (ws.readyState === 1) {
        try { ws.send(payload); } catch (e) { this.log.error(`[onebot] broadcast failed: ${e.message}`); }
      }
    }
    return this.clients.size;
  }

  async _onHttp(req, res) {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
    };

    if (req.method === 'GET' && req.url === '/health') {
      return send(200, { status: 'ok', ...this.healthProvider() });
    }

    if (req.method === 'POST' && (req.url === '/get_image' || req.url === '/get_file')) {
      let params = {};
      try { params = JSON.parse(await readBody(req) || '{}'); } catch { /* 用空参往下走 */ }
      const resolver = req.url === '/get_image' ? this.mediaResolver.image : this.mediaResolver.file;
      try {
        const data = await resolver(params.file, params.self_id);
        return send(200, { status: 'ok', retcode: 0, data });
      } catch (e) {
        return send(200, { status: 'failed', retcode: 1404, data: null, message: e.message });
      }
    }

    return send(404, { status: 'failed', retcode: 1404, data: null, message: 'not found' });
  }
}

module.exports = { OneBotServer };
