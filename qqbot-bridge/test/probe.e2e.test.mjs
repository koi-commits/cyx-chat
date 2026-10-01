// probe.js 的自检：拿假腾讯跑一遍，证明它**真的**能判出事实①②③，
// 而不是"跑起来没报错"。
//
// 假腾讯的行为刻意设计成：
//   · 被动回复只接受到第 4 条，第 5 条起拒（模拟平台条数上限）
//   · 主动消息接受
// ⇒ probe --count 5 应当报「接受 4/5」且事实③ ✅。
// 如果 probe 的判据写反了（比如把 HTTP 200 当成功、或数错条数），这里会红。

import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_DIR = path.join(HERE, '..');
const PORT = 3051;

const failures = [];
function check(name, cond, extra = '') {
  if (cond) console.log(`  PASS ${name}`);
  else { failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}

const sent = [];
let socket = null;

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  const body = raw ? JSON.parse(raw) : null;
  const url = new URL(req.url, 'http://fake');
  const reply = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (url.pathname === '/app/getAppAccessToken') return reply(200, { access_token: 'TK', expires_in: 7200 });
  if (url.pathname === '/gateway') return reply(200, { url: `ws://127.0.0.1:${PORT}/websocket` });
  if (/\/messages$/.test(url.pathname)) {
    sent.push(body);
    if (body.msg_id && body.msg_seq > 4) {
      return reply(500, { code: 304032, message: '主动消息额度已用尽 / 被动回复条数超限' });
    }
    return reply(200, { id: `QQ-${sent.length}`, timestamp: Date.now() });
  }
  return reply(404, { code: 11255, message: 'not found' });
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, s, head) => wss.handleUpgrade(req, s, head, (ws) => wss.emit('connection', ws)));
wss.on('connection', (ws) => {
  socket = ws;
  ws.on('message', (data) => {
    const m = JSON.parse(data.toString());
    if (m.op === 2) {
      ws.send(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 'S' } }));
      // READY 之后推一条单聊，probe 应该认出来
      setTimeout(() => {
        ws.send(JSON.stringify({
          op: 0, t: 'C2C_MESSAGE_CREATE', s: 2,
          d: { id: 'IN-MSG-1', content: '在吗', author: { user_openid: 'OPENID-X' } },
        }));
      }, 120);
    }
  });
  ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }));
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const out = await new Promise((resolve) => {
  const p = spawn(process.execPath, ['--use-system-ca', 'probe.js', '--send', '--count', '5', '--wait', '20', '--json'], {
    cwd: BRIDGE_DIR,
    env: {
      ...process.env,
      QQ_APP_ID: '10001', QQ_CLIENT_SECRET: 'x',
      QQBOT_TOKEN_URL: `http://127.0.0.1:${PORT}/app/getAppAccessToken`,
      QQBOT_API_BASE: `http://127.0.0.1:${PORT}`,
      QQBOT_WS_URL: `ws://127.0.0.1:${PORT}/websocket`,
    },
  });
  let buf = '';
  p.stdout.on('data', (d) => { buf += d; });
  p.stderr.on('data', (d) => { buf += d; });
  p.on('close', (code) => resolve({ code, buf }));
});

console.log(out.buf.trimEnd());
console.log('');

const jsonStart = out.buf.indexOf('{');
let facts = null;
try { facts = JSON.parse(out.buf.slice(jsonStart, out.buf.lastIndexOf('}') + 1)); } catch { /* 解析失败下面会红 */ }

const f1 = facts && facts['事实1_能收到单聊'];
const f2 = facts && facts['事实2_被动条数上限'];

check('probe 退出码 0', out.code === 0, `code=${out.code}`);
check('证据块是合法 JSON', Boolean(facts));
check('认出事实①：收到单聊并记下 msg_id', f1 && f1.msgId === 'IN-MSG-1', JSON.stringify(f1));
check('openid 被记录下来（后面主动消息要用）', f1 && f1.openid === 'OPENID-X', JSON.stringify(f1));
check('事实② 数对了条数：5 发 4 成', f2 && f2.接受 === 4 && f2.尝试 === 5, JSON.stringify(f2));
check('事实② 记下了被拒的那条', f2 && f2.前几条被拒的.length === 1 && f2.前几条被拒的[0].msgSeq === 5, JSON.stringify(f2));
check('事实③ 主动消息判为可用', facts && facts['事实3_主动消息可用'] && facts['事实3_主动消息可用'].ok === true,
  JSON.stringify(facts && facts['事实3_主动消息可用']));
check('真的发到了假腾讯（5 被动 + 1 主动）', sent.length === 6, `sent=${sent.length}`);
check('被动回复都带 msg_id 与递增 msg_seq',
  sent.slice(0, 5).every((b) => b.msg_id === 'IN-MSG-1') && JSON.stringify(sent.slice(0, 5).map((b) => b.msg_seq)) === '[1,2,3,4,5]',
  JSON.stringify(sent.slice(0, 5).map((b) => [b.msg_id, b.msg_seq])));
check('主动消息不带 msg_id', sent[5] && sent[5].msg_id === undefined, JSON.stringify(sent[5]));

wss.close();
server.close();
await new Promise((r) => setTimeout(r, 100));

if (failures.length) {
  console.log(`\n${failures.length} 项失败: ${failures.join(' | ')}`);
  process.exit(1);
}
console.log('\n全部通过 ✓');
process.exit(0);
