// qqbot-bridge 端到端：规格规定的唯一一条缝 —— 桥进程的两条网络边。
//
//   [假 OneBot 客户端]  ←→  真 qqbot-bridge  ←→  [假腾讯 API]
//                              :3031              假 token 端点
//                                                 假 REST 端点
//                                                 假 WS 事件源
//
// 两侧都是假服务器，中间跑真的桥进程（spawn node index.js）。不连真实腾讯接口，
// 不碰真实的 :3001/:3002/:3003。
//
// 写法沿用 proxy/filter.e2e.test.mjs：自建 check 计数 + 显式退出码。

import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.join(HERE, '..');

const QQ_PORT = 3021;        // 假腾讯（REST + WS 同一个 http server）
const ONEBOT_PORT = 3031;    // 桥的 OneBot 面
const PASSIVE_WINDOW_MS = 400;
const PASSIVE_MAX_REPLIES = 4;

const LZT_QQ = 2677900455;
const OPENID = 'OPENID-LZT';

const failures = [];
function check(name, cond, extra = '') {
  if (cond) console.log(`  PASS ${name}`);
  else { failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-bridge-e2e-'));
const DATA_DIR = path.join(TMP, 'data');
const LOG_FILE = path.join(TMP, 'bridge.log');
const STICKER = path.join(TMP, 'sticker.png');
// 1x1 PNG，够真实到能算哈希、能走完三步上传
fs.writeFileSync(STICKER, Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
));

// ─────────────────────────── 假腾讯 ───────────────────────────

const qq = {
  restCalls: [],      // {method, path, body}
  uploads: [],        // {uploadId, partIndex, bytes}
  socket: null,
  seq: 1,
  sentEvents: [],
  // 断线重连时"该 Resume 还是该重新 Identify"只能靠计数区分（两者都会给 qq.identify/lastResume 赋值）
  identifyCount: 0,
  resumeCount: 0,
  lastResume: null,
};

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

async function startFakeQQ() {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake');
    const p = url.pathname;
    const bodyRaw = await readBody(req);
    let body = null;
    try { body = bodyRaw.length ? JSON.parse(bodyRaw.toString('utf8')) : null; } catch { /* 非 JSON（COS PUT） */ }

    if (p === '/cos/put') {
      const idx = Number(url.searchParams.get('part'));
      qq.uploads.push({ uploadId: url.searchParams.get('upload_id'), partIndex: idx, bytes: bodyRaw.length });
      res.writeHead(200); res.end(); return;
    }

    if (req.method !== 'GET') qq.restCalls.push({ method: req.method, path: p, body });

    if (p === '/app/getAppAccessToken') return json(res, 200, { access_token: 'FAKE-TK', expires_in: 7200 });
    if (p === '/gateway') return json(res, 200, { url: `ws://127.0.0.1:${QQ_PORT}/websocket` });

    // 发消息
    const msgMatch = p.match(/^\/v2\/(users|groups)\/[^/]+\/messages$/);
    if (msgMatch && req.method === 'POST') {
      return json(res, 200, { id: `QQ-MSG-${qq.seq++}`, timestamp: Date.now() });
    }

    // 上传：prepare
    if (/\/upload_prepare$/.test(p)) {
      const size = Number(body.file_size) || 0;
      const blockSize = 65536;
      const partCount = Math.max(1, Math.ceil(size / blockSize));
      return json(res, 200, {
        upload_id: 'UP-1',
        block_size: blockSize,
        parts: Array.from({ length: partCount }, (_, i) => ({
          part_index: i + 1,
          presigned_url: `http://127.0.0.1:${QQ_PORT}/cos/put?upload_id=UP-1&part=${i + 1}`,
          block_size: blockSize,
        })),
      });
    }
    if (/\/upload_part_finish$/.test(p)) return json(res, 200, {});
    if (/\/files$/.test(p)) {
      if (body && body.url) return json(res, 200, { file_info: 'FAKE-FILE-INFO-URL' });
      return json(res, 200, { file_info: 'FAKE-FILE-INFO-1' });
    }

    return json(res, 404, { code: 11255, message: 'not found' });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (ws) => {
    qq.socket = ws;
    ws.on('message', (data) => {
      const m = JSON.parse(data.toString());
      if (m.op === 2) {                 // Identify
        qq.identify = m.d;
        qq.identifyCount += 1;
        ws.send(JSON.stringify({ op: 0, t: 'READY', s: qq.seq++, d: { session_id: 'SESS-1' } }));
      } else if (m.op === 6) {          // Resume
        qq.resumed = true;
        qq.resumeCount += 1;
        qq.lastResume = m.d;
        ws.send(JSON.stringify({ op: 0, t: 'RESUMED', s: qq.seq++, d: {} }));
      } else if (m.op === 1) {          // Heartbeat
        ws.send(JSON.stringify({ op: 11, d: null }));
      }
    });
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
  });

  await new Promise((resolve) => server.listen(QQ_PORT, '127.0.0.1', resolve));
  return { server, wss, close: () => { wss.close(); server.close(); } };
}

function pushEvent(t, d) {
  const frame = JSON.stringify({ op: 0, t, s: qq.seq++, d });
  qq.sentEvents.push({ t, d });
  if (qq.socket && qq.socket.readyState === 1) qq.socket.send(frame);
}

// ─────────────────────── 假 OneBot 客户端 ───────────────────────

class FakeOneBotClient {
  constructor() {
    this.events = [];
    this.waiters = [];
    this.pending = new Map();
    this.echoSeq = 0;
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`ws://127.0.0.1:${ONEBOT_PORT}`);
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
      this.ws.on('message', (data) => {
        const m = JSON.parse(data.toString());
        if (m.echo !== undefined && this.pending.has(m.echo)) {
          const { resolve: r } = this.pending.get(m.echo);
          this.pending.delete(m.echo);
          r(m);
          return;
        }
        if (m.post_type === 'message') {
          // 有等待者就直接交给它，**不能同时入队**（否则同一个事件会被消费两次）
          const w = this.waiters.shift();
          if (w) w.fn(m); else this.events.push(m);
        }
      });
    });
  }

  close() { try { this.ws.close(); } catch { /* 已断 */ } }

  sendAction(action, params) {
    const echo = `t${++this.echoSeq}`;
    this.lastEcho = echo;
    return new Promise((resolve) => {
      this.pending.set(echo, { resolve });
      this.ws.send(JSON.stringify({ action, params, echo }));
      setTimeout(() => {
        if (this.pending.has(echo)) { this.pending.delete(echo); resolve(null); }
      }, 5000);
    });
  }

  waitForEvent(timeoutMs = 4000) {
    if (this.events.length) return Promise.resolve(this.events.shift());
    return new Promise((resolve) => {
      const w = { fn: null };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1); // 超时要把自己摘掉，否则会吞掉下一个真事件
        resolve(null);
      }, timeoutMs);
      w.fn = (e) => { clearTimeout(timer); resolve(e); };
      this.waiters.push(w);
    });
  }
}

// ─────────────────────────── 桥进程 ───────────────────────────

let bridge = null;

async function startBridge() {
  // --use-system-ca 与线上一致（卡巴斯基对本机 HTTPS 做中间人，Node 只认内置 CA 会炸）
  bridge = spawn(process.execPath, ['--use-system-ca', 'index.js'], {
    cwd: BRIDGE_DIR,
    env: {
      ...process.env,
      QQ_APP_ID: '10001',
      QQ_CLIENT_SECRET: 'fake-secret',
      QQBOT_TOKEN_URL: `http://127.0.0.1:${QQ_PORT}/app/getAppAccessToken`,
      QQBOT_API_BASE: `http://127.0.0.1:${QQ_PORT}`,
      QQBOT_WS_URL: `ws://127.0.0.1:${QQ_PORT}/websocket`,
      QQBOT_ONEBOT_PORT: String(ONEBOT_PORT),
      QQBOT_DATA_DIR: DATA_DIR,
      QQBOT_LOG_FILE: LOG_FILE,
      QQBOT_PASSIVE_WINDOW_MS: String(PASSIVE_WINDOW_MS),
      QQBOT_PASSIVE_MAX_REPLIES: String(PASSIVE_MAX_REPLIES),
      QQBOT_MAX_RECONNECT: '3',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  bridge.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write(`  [bridge] ${d}`));
  bridge.stderr.on('data', (d) => process.stderr.write(`  [bridge:err] ${d}`));

  // 等桥就绪：OneBot 面能连上 + 假腾讯收到 Identify
  await waitFor(() => qq.identify, 8000, '桥向假腾讯 Identify');
}

function stopBridge() {
  if (bridge) { bridge.kill(); bridge = null; }
}

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(50);
  }
  throw new Error(`等待超时：${what}`);
}

// ─────────────────────────── 用例 ───────────────────────────

async function main() {
  const fake = await startFakeQQ();
  await startBridge();

  const client = new FakeOneBotClient();
  await client.connect();

  console.log('\n① 入站翻译');
  pushEvent('C2C_MESSAGE_CREATE', {
    id: 'MSG-P1',
    content: '在吗',
    timestamp: new Date().toISOString(),
    author: { user_openid: OPENID },
    attachments: [{ content_type: 'image/png', url: 'https://cdn.example/photo.png' }],
  });
  const evt = await client.waitForEvent();
  check('入站事件到达假 OneBot 客户端', Boolean(evt), JSON.stringify(evt));
  check('user_id 是 lzt 的 QQ 号而不是 openid', evt && evt.user_id === LZT_QQ, `got=${evt && evt.user_id}`);
  check('self_id 是 cyx 的 QQ 号', evt && evt.self_id === 3981196346, `got=${evt && evt.self_id}`);
  check('message_type 为 private', evt && evt.message_type === 'private');
  check('文本段正确', evt && JSON.stringify(evt.message[0]) === JSON.stringify({ type: 'text', data: { text: '在吗' } }));
  check('图片段带 url（filter 优先直下）', evt && evt.message[1] && evt.message[1].data.url === 'https://cdn.example/photo.png',
    JSON.stringify(evt && evt.message[1]));
  check('身份首次入站即绑定并落盘', fs.existsSync(path.join(DATA_DIR, 'identity-map.json')));

  console.log('\n② 出站翻译');
  const before = qq.restCalls.length;
  const resp = await client.sendAction('send_private_msg', { user_id: LZT_QQ, message: '在的' });
  const calls = qq.restCalls.slice(before);
  check('假腾讯收到一条 REST 调用', calls.length === 1, JSON.stringify(calls));
  check('REST 路径为单聊消息端点', calls[0] && calls[0].path === `/v2/users/${OPENID}/messages`, calls[0] && calls[0].path);
  check('正文正确', calls[0] && calls[0].body.content === '在的');
  check('msg_type 为纯文本 0', calls[0] && calls[0].body.msg_type === 0);
  check('动作回执带数字 message_id（filter 的送达判据）', resp && resp.retcode === 0 && typeof resp.data.message_id === 'number',
    JSON.stringify(resp));
  check('回执带回 echo', resp && resp.echo === client.lastEcho, JSON.stringify(resp));

  console.log('\n③ 被动/主动状态机');
  // 上一段的「在的」已经用掉一个被动额度；重新来一条入站把窗口与计数复位
  pushEvent('C2C_MESSAGE_CREATE', { id: 'MSG-P1b', content: '在吗', author: { user_openid: OPENID } });
  await client.waitForEvent();
  const beforeState = qq.restCalls.length;
  for (let i = 0; i < 5; i++) await client.sendAction('send_private_msg', { user_id: LZT_QQ, message: `连发${i}` });
  const bursts = qq.restCalls.slice(beforeState).map((c) => c.body);
  check('前 4 条携带 msg_id', bursts.slice(0, 4).every((b) => b.msg_id === 'MSG-P1b'), JSON.stringify(bursts.map((b) => b.msg_id)));
  check('msg_seq 递增 1..4', JSON.stringify(bursts.slice(0, 4).map((b) => b.msg_seq)) === '[1,2,3,4]',
    JSON.stringify(bursts.slice(0, 4).map((b) => b.msg_seq)));
  check('第 5 条降级为主动（不带 msg_id）', bursts[4] && bursts[4].msg_id === undefined, JSON.stringify(bursts[4]));

  await sleep(PASSIVE_WINDOW_MS + 200); // 把时钟推过窗口
  const beforeExpired = qq.restCalls.length;
  await client.sendAction('send_private_msg', { user_id: LZT_QQ, message: '窗口外' });
  const expired = qq.restCalls.slice(beforeExpired)[0];
  check('窗口过期后也不带 msg_id', expired && expired.body.msg_id === undefined, JSON.stringify(expired && expired.body));

  console.log('\n④ 图片出站（三步分片上传 + msg_type 7）');
  const beforeMedia = qq.restCalls.length;
  qq.uploads.length = 0;
  const mediaResp = await client.sendAction('send_private_msg', {
    user_id: LZT_QQ,
    message: [{ type: 'text', data: { text: '看这个' } }, { type: 'image', data: { file: `file:///${STICKER.replace(/\\/g, '/')}` } }],
  });
  const mediaCalls = qq.restCalls.slice(beforeMedia);
  const paths = mediaCalls.map((c) => c.path);
  check('走了 upload_prepare', paths.some((p) => /upload_prepare$/.test(p)), JSON.stringify(paths));
  check('走了 upload_part_finish', paths.some((p) => /upload_part_finish$/.test(p)), JSON.stringify(paths));
  check('分片 PUT 到了预签名地址', qq.uploads.length === 1 && qq.uploads[0].bytes > 0, JSON.stringify(qq.uploads));
  const mediaMsg = mediaCalls.find((c) => c.body && c.body.msg_type === 7);
  check('以 msg_type 7 发送', Boolean(mediaMsg));
  check('media.file_info 来自完成响应', mediaMsg && mediaMsg.body.media.file_info === 'FAKE-FILE-INFO-1',
    JSON.stringify(mediaMsg && mediaMsg.body));
  check('前置文本仍以 msg_type 0 发出', mediaCalls.some((c) => c.body && c.body.msg_type === 0 && c.body.content === '看这个'));
  check('回执正常', mediaResp && mediaResp.retcode === 0, JSON.stringify(mediaResp));

  console.log('\n⑤ 未知消息类型不静默吞掉');
  const beforeUnknown = qq.restCalls.length;
  const unknownResp = await client.sendAction('set_group_card', { group_id: 1, user_id: 1 });
  check('未实现的动作返回失败回执而不是沉默', unknownResp && unknownResp.status === 'failed' && unknownResp.retcode === 1404,
    JSON.stringify(unknownResp));
  check('未实现的动作没有打给腾讯', qq.restCalls.length === beforeUnknown);

  pushEvent('C2C_MESSAGE_CREATE', {
    id: 'MSG-P2', content: '这是什么', author: { user_openid: OPENID },
    attachments: [{ content_type: 'application/x-weird' }],
  });
  const weird = await client.waitForEvent();
  check('未知附件类型留下可见占位', weird && /未识别的附件类型: application\/x-weird/.test(weird.raw_message),
    weird && weird.raw_message);

  // 不支持的出站段（官方 API 没有 face 段）→ 丢弃但要留痕
  const beforeFace = qq.restCalls.length;
  await client.sendAction('send_private_msg', {
    user_id: LZT_QQ,
    message: [{ type: 'text', data: { text: '嗯' } }, { type: 'face', data: { id: 122 } }],
  });
  const faceCalls = qq.restCalls.slice(beforeFace);
  // 先钉"确实发出去了、且只有文本那一条"——否则下面那条 .every 在空数组上恒真，等于没断言
  check('face 段只发文本一条（face 被丢、文本没被连坐）',
    faceCalls.length === 1 && faceCalls[0].body.content === '嗯', JSON.stringify(faceCalls.map((c) => c.body)));
  check('face 段不发给腾讯（官方无此段类型）', faceCalls.every((c) => c.body.content !== '[CQ:face,id=122]'));
  const logText = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '';
  check('face 段丢弃留下可归因的日志', /丢弃不支持的段 type=face/.test(logText));

  console.log('\n⑥ 身份映射：重建后仍稳定 + 白名单只含 lzt');
  stopBridge();
  await sleep(300);
  qq.identify = null;
  await startBridge();
  const client2 = new FakeOneBotClient();
  await client2.connect();

  // 顺序要紧：陌生人**先**来。
  // 若先送 lzt 的事件，这一轮会自己把 lztOpenid 绑上，之后拒绝陌生人是必然的 —— 那样两条断言
  // 都证明不了"表是从磁盘读回来的"（把 identity-map.js 的 _load() 摘掉，全绿，靠的是重新绑定兜底）。
  // 陌生人先来则只有一种解释：磁盘上那份绑定确实被读进来了。
  pushEvent('C2C_MESSAGE_CREATE', { id: 'MSG-P4', content: '我是别人', author: { user_openid: 'OPENID-STRANGER' } });
  const stranger = await client2.waitForEvent(1200);
  check('重建后陌生 openid 仍被拒（证明绑定是从磁盘读回的，不是重新绑的）', stranger === null, JSON.stringify(stranger));

  pushEvent('C2C_MESSAGE_CREATE', { id: 'MSG-P3', content: '还在吗', author: { user_openid: OPENID } });
  const again = await client2.waitForEvent();
  check('重建后同一 openid 仍映射到同一个 QQ 号', again && again.user_id === LZT_QQ, `got=${again && again.user_id}`);

  console.log('\n⑦ 长连接断线：续上会话（Resume）而不是从头再来（Identify）');
  // 官方 WS 会掉；掉了必须靠 Resume 续上，否则重连期间的 @ 消息全丢。
  // gateway.js 实现了这条路，此前没有任何用例走过它。
  const identifiesBefore = qq.identifyCount;
  const resumeBefore = qq.resumeCount;
  qq.socket.terminate(); // 服务端硬断（相当于网络掉线），不是正常关闭

  await waitFor(() => qq.resumeCount > resumeBefore, 15000, '桥断线后发 Resume');
  check('断线后发出 Resume（不是重新 Identify）', qq.identifyCount === identifiesBefore,
    `identify ${identifiesBefore} → ${qq.identifyCount}`);
  check('Resume 带上原 session_id', qq.lastResume && qq.lastResume.session_id === 'SESS-1',
    JSON.stringify(qq.lastResume));
  check('Resume 带上原 seq（续传水位）', qq.lastResume && typeof qq.lastResume.seq === 'number',
    JSON.stringify(qq.lastResume));
  check('Resume 的 token 形状与 Identify 一致', qq.lastResume && /^QQBot /.test(qq.lastResume.token || ''),
    JSON.stringify(qq.lastResume && qq.lastResume.token));

  // 续上之后链路照常：新事件仍能翻译并投给 filter
  pushEvent('C2C_MESSAGE_CREATE', { id: 'MSG-P5', content: '断线后还在吗', author: { user_openid: OPENID } });
  const afterResume = await client2.waitForEvent();
  check('Resume 之后仍能收到并翻译消息', afterResume && afterResume.raw_message === '断线后还在吗',
    JSON.stringify(afterResume && afterResume.raw_message));

  // 清理
  client.close();
  client2.close();
  stopBridge();
  fake.close();
  await sleep(200);

  console.log('');
  if (failures.length === 0) {
    console.log('全部通过 ✓');
    fs.rmSync(TMP, { recursive: true, force: true });
    process.exit(0);
  } else {
    console.log(`${failures.length} 项失败: ${failures.join(' | ')}`);
    console.log(`（现场保留在 ${TMP}）`);
    process.exit(1);
  }
}

main().catch(async (e) => {
  console.error(`E2E 异常: ${e.stack || e.message}`);
  stopBridge();
  process.exit(1);
});
