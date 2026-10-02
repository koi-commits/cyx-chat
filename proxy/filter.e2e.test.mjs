// 切片 10 半真实 E2E：假 LLOneBot + 假 cc-connect + 真实 filter.js（env 覆盖隔离端口）
// 跑法：node filter.e2e.test.mjs
//
// 断言主动注入往返：/inject → 注入 [💌 身体信号] prompt → 假 cyx 回复 → 改写送达 ko'i(2677900455)
// 以及：对话活跃不插播（suppressed）、cc 掉线降级（no_cyx + /send 直达）、超时后迟到回复无双送、镜像不受影响。
// 不碰真实 :3001/:3002/:3003/:3004——全部用假端口。

import { WebSocketServer, WebSocket } from 'ws';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';

const __dirname = dirname(fileURLToPath(import.meta.url));
const identity = JSON.parse(readFileSync(join(__dirname, '..', 'config', 'identity.json'), 'utf8'));
const LPORT = 3011;   // 假 LLOneBot（filter.js 上游）
const CPORT = 3012;   // filter.js 监听（假 cc-connect 连这里）
const IPORT = 3013;   // filter.js 注入 HTTP
const MPORT = 3014;   // 镜像
const KOI_QQ = identity.qq.lzt;
const CYX_QQ = identity.qq.cyx;
const REPLY_TIMEOUT_MS = 800; // 生产 20s，测试压到 800ms
const ACTIVE_WINDOW_MS = 800; // 生产 15min，测试压到 800ms（用后即衰）
const ECHO_TIMEOUT_MS = 600;  // 生产 5s，测试压到 600ms（测 no_ack 回执超时）
const TEST_PID_FILE = join(tmpdir(), `cyx-filter-e2e-${process.pid}.pid`);

const failures = [];
function check(name, cond, extra = '') {
  if (cond) console.log(`  PASS ${name}`);
  else { failures.push(name); console.log(`  FAIL ${name} ${extra}`); }
}

// ---- 假 LLOneBot：WS server，记录收到的出站消息；llConn 用于向 filter 注入 ko'i 入站 ----
let llConn = null;
let messageIdSeq = 1000; // 假 LLOneBot 的送达回执 message_id 自增
const outbound = []; // filter.js → 假 LLOneBot 的出站消息（原始 JSON string）
let llWss = null;
function startFakeLLBot() {
  llWss = new WebSocketServer({ port: LPORT });
  llWss.on('connection', (ws) => {
    llConn = ws;
    console.log('[harness] fake LLOneBot: filter connected');
    ws.on('message', (data) => {
      const raw = data.toString();
      outbound.push(raw);
      // 像真实 LLOneBot 一样回执：带 echo 的出站动作 → 回 status:ok + message_id（filter /send 的真实送达回执，M4.3 audit）
      try {
        const m = JSON.parse(raw);
        if (m && m.echo) {
          const text = typeof m.params?.message === 'string' ? m.params.message
            : Array.isArray(m.params?.message) ? m.params.message.map((s) => s.data?.text || '').join('') : '';
          if (text.includes('__NOACK__')) return;   // no_ack 测试：不回执，等 filter echo 超时
          if (text.includes('__FAIL_SEND__')) {     // send_failed 测试：LLBot 拒绝（retcode≠0）
            ws.send(JSON.stringify({ status: 'failed', retcode: 100, data: { message_id: -1 }, echo: m.echo }));
          } else if (text.includes('__NEG_MSGID__')) { // qqnt 真实成功回执：message_id 是 signed int32 负数（实测 -1880515608，2026-08-16）
            ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: -2000000 }, echo: m.echo }));
          } else if (text.includes('__FAIL_NULL__')) { // 真实失败回执形状：data:null 无 message_id
            ws.send(JSON.stringify({ status: 'failed', retcode: 1200, data: null, echo: m.echo }));
          } else {
            ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: ++messageIdSeq }, echo: m.echo }));
          }
        }
      } catch {}
    });
  });
}
startFakeLLBot();
function sendInbound(obj) { if (llConn) llConn.send(JSON.stringify(obj)); }

// ---- 假 cc-connect：WS client 连 filter.js；收 [💌 身体信号] 注入 → 200ms 后以 user_id:0 回 cyx 的回复 ----
let cc = null;
const inbound = []; // filter.js → 假 cc 的注入/系统消息
const MARKER = '[💌 身体信号]';
let replyMode = 'single'; // 'single' | 'double'（分析段 + 关怀段，复现真实 cyx 双出站）
function connectCC() {
  cc = new WebSocket(`ws://127.0.0.1:${CPORT}`);
  cc.on('open', () => console.log('[harness] fake cc-connect connected'));
  cc.on('message', (data) => {
    const msg = JSON.parse(data.toString());
    inbound.push(msg);
    const text = typeof msg.raw_message === 'string'
      ? msg.raw_message
      : (msg.message || []).map((s) => s.data?.text || '').join('');
    if (text.includes(MARKER) && cc.readyState === WebSocket.OPEN) {
      setTimeout(() => {
        if (cc.readyState !== WebSocket.OPEN) return;
        if (replyMode === 'double') {
          // 复现真实 cyx：先 💭 分析段，再关怀段（深思考会拆两条出站）
          cc.send(JSON.stringify({
            action: 'send_private_msg',
            params: { user_id: 0, message: '💭 Another identical physio trigger — analysis segment' },
          }));
          setTimeout(() => {
            if (cc.readyState !== WebSocket.OPEN) return;
            cc.send(JSON.stringify({
              action: 'send_private_msg',
              params: { user_id: 0, message: 'Seventh test trigger.\n\n老公，都十一点了，快睡吧，明天还要早起呢，晚安\n\n*deepseek-v4-flash · out 315 · in 144 cw 0 cr 139.3k · ctx 70%\nD:/Claude code/cyx-chat*' },
            }));
          }, 250);
        } else {
          cc.send(JSON.stringify({
            action: 'send_private_msg',
            params: { user_id: 0, message: '都这个点了快去睡吧（测试回复）' },
          }));
        }
      }, 200);
    }
  });
}

// ---- 启动真实 filter.js（隔离端口）----
const filter = spawn('node', ['filter.js'], {
  cwd: __dirname,
  env: {
    ...process.env,
    FILTER_UPSTREAM: `ws://127.0.0.1:${LPORT}`,
    FILTER_LISTEN: String(CPORT),
    FILTER_INJECT_PORT: String(IPORT),
    FILTER_MIRROR_PORT: String(MPORT),
    FILTER_INJECT_REPLY_TIMEOUT_MS: String(REPLY_TIMEOUT_MS),
    FILTER_ACTIVE_WINDOW_MS: String(ACTIVE_WINDOW_MS),
    FILTER_ECHO_TIMEOUT_MS: String(ECHO_TIMEOUT_MS),
    FILTER_PID_FILE: TEST_PID_FILE,
  },
});
filter.stdout.on('data', (d) => process.stdout.write(`  [filter] ${d}`));
filter.stderr.on('data', (d) => process.stderr.write(`  [filter-err] ${d}`));

async function post(path, body) {
  const r = await fetch(`http://127.0.0.1:${IPORT}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
}
function getHealth() { return fetch(`http://127.0.0.1:${IPORT}/inject/health`).then((r) => r.json()); }

const toKoi = (m) => {
  try {
    const j = JSON.parse(m);
    return j.action === 'send_private_msg' && String(j.params?.user_id) === KOI_QQ ? j : null;
  } catch { return null; }
};
const textOf = (j) => {
  if (typeof j.params?.message === 'string') return j.params.message;
  if (Array.isArray(j.params?.message)) {
    return j.params.message.filter((s) => s?.type === 'text' && s.data?.text).map((s) => s.data.text).join('');
  }
  return '';
};

async function main() {
  await sleep(600); // filter.js 启动 + 连上假 LLOneBot
  connectCC();
  await sleep(600); // 假 cc 连上

  // —— 0. 健康端点 ——
  const h0 = await getHealth();
  check('health: ccAlive=true', h0.ccAlive === true, JSON.stringify(h0));
  check('health: llAlive=true', h0.llAlive === true, JSON.stringify(h0));
  check('health: metrics 摘要字段存在（M4.3）', h0.metrics && h0.metrics.outbound && h0.metrics.inject && typeof h0.metrics.dropsTotal === 'number', JSON.stringify(h0));

  // —— 1. idle 时 /inject → 驱动 cyx 实时回应 → 改写送达 ko'i ——
  const before1 = outbound.length;
  const r1 = await post('/inject', { scene: 'deepnight', escalation: 0, prompt: `${MARKER} 主人这个点了还没睡，催他去睡` });
  await sleep(400);
  check('inject: delivered/realtime', r1.status === 'delivered' && r1.via === 'realtime', JSON.stringify(r1));
  const cyx1 = outbound.slice(before1).map(JSON.parse).find((m) => toKoi(JSON.stringify(m)));
  check('inject: cyx 回复送达 ko\'i', !!cyx1, JSON.stringify(outbound.slice(before1)));
  if (cyx1) check('inject: 回复内容是 cyx 的话（非数据台词）', textOf(cyx1).includes('快去睡'), textOf(cyx1));
  const injected1 = inbound.filter((m) => m.user_id === 0 && String(m.raw_message || '').includes(MARKER));
  check('inject: 注入的是 user_id:0 系统消息（不伪造 ko\'i 入站）', injected1.length >= 1);

  // —— 1b. 双条回复（分析段 + 关怀段）→ 分析段丢弃不 resolve，只送关怀段 ——
  await sleep(700); // 等测试1出站 noteActivity 的 800ms 活跃窗口过期（1b 需 idle）
  replyMode = 'double';
  const before1b = outbound.length;
  const r1b = await post('/inject', { scene: 'deepnight', escalation: 0, prompt: `${MARKER} 双条回复测试` });
  await sleep(1000); // 等分析段(💭) + 关怀段都到达（0.2s 起，间隙 0.25s）
  check('inject double: delivered/realtime', r1b.status === 'delivered' && r1b.via === 'realtime', JSON.stringify(r1b));
  check('inject double: 回执文本是关怀段（无分析前缀/无状态栏）', typeof r1b.text === 'string' && r1b.text.includes('老公') && !r1b.text.includes('Another') && !r1b.text.includes('Seventh') && !r1b.text.includes('deepseek') && !r1b.text.includes('cyx-chat*'), JSON.stringify(r1b));
  const cyx1b = outbound.slice(before1b).map(JSON.parse).find((m) => toKoi(JSON.stringify(m)));
  check('inject double: 送达 ko\'i 的是关怀段', !!cyx1b && textOf(cyx1b).includes('老公') && !textOf(cyx1b).includes('Another'), JSON.stringify(outbound.slice(before1b)));
  const analysisSent = outbound.slice(before1b).map(JSON.parse).some((m) => textOf(m).includes('Another identical'));
  check('inject double: 分析段未发出去', !analysisSent, JSON.stringify(outbound.slice(before1b)));
  const footerSent = outbound.slice(before1b).map(JSON.parse).some((m) => textOf(m).includes('deepseek-v4-flash'));
  check('inject double: 状态栏未发出去（FOOTER_RE 剥新格式）', !footerSent, JSON.stringify(outbound.slice(before1b)));
  replyMode = 'single';

  // —— 2. 对话活跃 → 不插播（suppressed）；safety 绕过 ——
  sendInbound({
    post_type: 'message', message_type: 'private', sub_type: 'friend',
    user_id: Number(KOI_QQ), sender: { user_id: Number(KOI_QQ), nickname: 'lzt' },
    message: [{ type: 'text', data: { text: '在吗' } }], raw_message: '在吗',
    time: Math.floor(Date.now() / 1000), self_id: CYX_QQ,
  });
  await sleep(250); // noteActivity 已触发（ll.on message 同步）
  const before2 = outbound.length;
  const r2 = await post('/inject', { scene: 'deepnight', prompt: `${MARKER} 测试2` });
  check('inject active: suppressed（聊天中不插播）', r2.status === 'suppressed' && r2.reason === 'conversation_active', JSON.stringify(r2));
  check('inject active: 无任何发送', outbound.length === before2);
  const r2s = await post('/inject', { scene: 'safety-resting-high-hr', safety: true, prompt: `${MARKER} safety` });
  await sleep(400);
  check('inject active+safety: 仍注入送达（安全级永不抑制）', r2s.status === 'delivered' && r2s.via === 'realtime', JSON.stringify(r2s));

  // —— 3. 注入超时 → failed/timeout；迟到回复被丢（无双送）——
  await sleep(900); // 等对话窗口过期（ACTIVE_WINDOW_MS=800）
  const before3 = outbound.length;
  const r3 = await post('/inject', { scene: 'sedentary', prompt: 'plain no marker prompt' });
  check('inject timeout: failed/timeout', r3.status === 'failed' && r3.reason === 'timeout', JSON.stringify(r3));
  cc.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: 0, message: '迟到回复' } })); // 超时后才到
  await sleep(350);
  const late = outbound.slice(before3).map(JSON.parse).find((m) => textOf(m).includes('迟到回复'));
  check('inject timeout: 迟到回复被丢（无双送）', !late, JSON.stringify(outbound.slice(before3)));

  // —— 4. cc-connect 掉线 → /inject failed:no_cyx；/send 兜底文案直达 ——
  cc.close();
  await sleep(500); // filter 检测 close → ccAlive=false
  const h4 = await getHealth();
  check('cc down: health ccAlive=false', h4.ccAlive === false, JSON.stringify(h4));
  const r4 = await post('/inject', { scene: 'deepnight', prompt: 'x' });
  check('cc down: /inject failed/no_cyx（立即返回不干等）', r4.status === 'failed' && r4.reason === 'no_cyx', JSON.stringify(r4));
  const before4 = outbound.length;
  const r4s = await post('/send', { text: '兜底文案：该睡了（测试）', safety: false });
  check('/send: delivered', r4s.status === 'delivered', JSON.stringify(r4s));
  check('/send: 真实回执 phase=delivered（M4.3 audit）', r4s.phase === 'delivered' && typeof r4s.messageId === 'number', JSON.stringify(r4s));
  const fb = outbound.slice(before4).map(JSON.parse).find((m) => textOf(m).includes('兜底文案'));
  check('/send: 兜底文案送达 ko\'i', !!fb, JSON.stringify(outbound.slice(before4)));

  // —— 4b. /metrics 端点（M4.3 可观测性）——
  const m1 = await fetch(`http://127.0.0.1:${IPORT}/metrics`).then((r) => r.json());
  check('metrics: 形状完整（drops/queue/outbound/inject/uptimeMs）',
    m1 && m1.drops && m1.queue && m1.outbound && m1.inject && typeof m1.uptimeMs === 'number', JSON.stringify(m1));
  check('metrics: outbound.attempts + delivered 已计', m1.outbound.attempts >= 1 && m1.outbound.delivered >= 1, JSON.stringify(m1.outbound));
  check('metrics: 兜底直发计入 inject.library', m1.inject.library >= 1, JSON.stringify(m1.inject));

  // —— 5. 回归：普通出站 + 镜像广播不受影响 ——
  const mirrored = [];
  const mws = new WebSocket(`ws://127.0.0.1:${MPORT}`);
  mws.on('message', (d) => mirrored.push(d.toString()));
  await sleep(250);
  connectCC();
  await sleep(400); // 假 cc 重连
  // 普通出站带状态栏（真实泄露格式：两行，含 cwd）→ 走正常管线 FOOTER_RE 剥掉
  cc.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: Number(KOI_QQ), message: '普通回复[CQ:face,id=106]\n\n*deepseek-v4-flash · out 18 · in 265 cw 0 cr 71.6k · ctx 36%\nD:/Claude code/cyx-chat*' } }));
  await sleep(400);
  const normal = outbound.map(JSON.parse).find((m) => textOf(m).includes('普通回复'));
  check('回归: 普通出站送达 ko\'i', !!normal, JSON.stringify(outbound));
  check('回归: 普通出站状态栏被剥（两行格式）', !!normal && !textOf(normal).includes('deepseek-v4-flash') && !textOf(normal).includes('cyx-chat*') && !textOf(normal).includes('ctx 36'), JSON.stringify(outbound));
  check('回归: 镜像收到出站广播', mirrored.some((m) => { try { return textOf(JSON.parse(m)).includes('普通回复'); } catch { return false; } }), JSON.stringify(mirrored));

  // —— 6. 回归：array 格式出站带状态栏 → 逐 text 段剥掉，不 throw 不落 catch 裸奔 ——
  cc.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: Number(KOI_QQ), message: [
    { type: 'text', data: { text: '数组格式回复' } },
    { type: 'face', data: { id: 108 } },
    { type: 'text', data: { text: '\n\n*deepseek-v4-flash · out 99 · in 200 cw 0 cr 90k · ctx 55%\nD:/Claude code/cyx-chat*' } },
  ] } }));
  await sleep(400);
  const arrMsg = outbound.map(JSON.parse).find((m) => textOf(m).includes('数组格式回复'));
  check('回归: array 出站送达 ko\'i', !!arrMsg, JSON.stringify(outbound));
  check('回归: array 状态栏被剥（不 throw → 不裸奔）', !!arrMsg && !textOf(arrMsg).includes('deepseek-v4-flash') && !textOf(arrMsg).includes('ctx 55') && !textOf(arrMsg).includes('cyx-chat*'), JSON.stringify(outbound));

  // —— 7. 思考链（💭）丢弃：不泄露到 QQ（issue 03 回滚，2026-08-15）——
  const before7 = outbound.length;
  cc.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: Number(KOI_QQ), message: '💭 我在想他是不是又熬夜了' } }));
  await sleep(400);
  const think = outbound.slice(before7).map(JSON.parse).find((m) => toKoi(JSON.stringify(m)) && textOf(m).includes('我在想'));
  check('思考链: 💭 消息被丢（未送达 ko\'i）', !think, JSON.stringify(outbound.slice(before7)));

  // —— 8. 工具调用 JSON 被剥（issue 03 硬规则，异常也保证剥）——
  const before8 = outbound.length;
  cc.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: Number(KOI_QQ), message: '我帮你查一下\n{"command": "bash", "input": "ls -la"}\n查到了' } }));
  await sleep(400);
  const tool = outbound.slice(before8).map(JSON.parse).find((m) => toKoi(JSON.stringify(m)) && textOf(m).includes('查到了'));
  check('工具JSON: 消息未丢（送达 ko\'i）', !!tool, JSON.stringify(outbound.slice(before8)));
  check('工具JSON: command 被剥', !!tool && !textOf(tool).includes('command') && !textOf(tool).includes('ls -la'), textOf(tool));

  // —— 9. 出站事件分级（M4.3.2，2026-08-16）：/metrics.outboundEvents 时间戳环 + 失败跳点分解 ——
  const getMetrics = () => fetch(`http://127.0.0.1:${IPORT}/metrics`).then((r) => r.json());
  await sleep(500); // 等上面全部出站的 echo 落账
  const m9 = await getMetrics();
  check('出站事件: /metrics.outboundEvents 是数组', Array.isArray(m9.outboundEvents), JSON.stringify(m9.outboundEvents && m9.outboundEvents.slice(-3)));
  const ev9 = m9.outboundEvents || [];
  check('出站事件: 记录 attempt/delivered 成功路径（hop=ok）',
    ev9.some((e) => e.kind === 'attempt' && e.hop === 'ok') && ev9.some((e) => e.kind === 'delivered' && e.hop === 'ok'),
    JSON.stringify(ev9.slice(-6)));
  check('出站事件: 环内 delivered 数与累计计数一致',
    ev9.filter((e) => e.kind === 'delivered').length === m9.outbound.delivered,
    `${ev9.filter((e) => e.kind === 'delivered').length} vs ${m9.outbound.delivered}`);

  // 9a. send_failed：LLBot 回执 retcode≠0 → QQ 发送失败跳
  const before9a = ev9.length;
  await post('/send', { text: '__FAIL_SEND__ 这条会被 LLBot 拒绝（测试）', safety: true });
  await sleep(400);
  const m9a = await getMetrics();
  check('出站事件: send_failed 命中（retcode≠0）',
    (m9a.outboundEvents || []).slice(before9a).some((e) => e.kind === 'error' && e.hop === 'send_failed'),
    JSON.stringify((m9a.outboundEvents || []).slice(before9a)));
  check('出站事件: send_failed 计入累计 errors',
    m9a.outbound.errors === m9.outbound.errors + 1, `${m9a.outbound.errors} vs ${m9.outbound.errors}+1`);

  // 9b. no_ack：已发出但回执超时（FILTER_ECHO_TIMEOUT_MS=600）
  const before9b = (m9a.outboundEvents || []).length;
  await post('/send', { text: '__NOACK__ 这条无回执（测试）', safety: true }); // post 本身等 echo 超时（600ms）才 resolve
  await sleep(350); // 事件落账余量
  const m9b = await getMetrics();
  check('出站事件: no_ack 命中（回执超时）',
    (m9b.outboundEvents || []).slice(before9b).some((e) => e.kind === 'error' && e.hop === 'no_ack'),
    JSON.stringify((m9b.outboundEvents || []).slice(before9b)));

  // 9d. 成功回执 message_id 为负（qqnt signed int32，实测 -1880515608）→ 仍计 delivered（修复：> 0 误判 send_failed）
  const before9d = (m9b.outboundEvents || []).length;
  await post('/send', { text: '__NEG_MSGID__ 负数 message_id 成功（qqnt 真实场景）', safety: true });
  await sleep(300);
  const m9d = await getMetrics();
  check('出站事件: 负数 message_id 回执记 delivered（hop=ok）',
    (m9d.outboundEvents || []).slice(before9d).some((e) => e.kind === 'delivered' && e.hop === 'ok'),
    JSON.stringify((m9d.outboundEvents || []).slice(before9d)));
  check('出站事件: 负数 message_id 不误记 error',
    !(m9d.outboundEvents || []).slice(before9d).some((e) => e.kind === 'error'),
    JSON.stringify((m9d.outboundEvents || []).slice(before9d)));

  // 9e. 失败回执 data:null（实测 {status:'failed',retcode:1200,data:null}）→ 记 send_failed 且立即 resolve（不吞成 no_ack）
  const before9e = (m9d.outboundEvents || []).length;
  const r9e = await post('/send', { text: '__FAIL_NULL__ data:null 失败回执', safety: true }); // 立即 resolve error，不等 echo 超时
  await sleep(300);
  const m9e = await getMetrics();
  check('出站事件: data:null 失败回执记 send_failed',
    (m9e.outboundEvents || []).slice(before9e).some((e) => e.kind === 'error' && e.hop === 'send_failed'),
    JSON.stringify((m9e.outboundEvents || []).slice(before9e)));
  check('/send: data:null 失败立即 resolve phase=error',
    r9e.phase === 'error', JSON.stringify(r9e));

  // 9c. upstream_offline：LLBot 不在线 → 排队缓存（terminate 单连接，模拟 LLBot 掉线；重连首退 1s 未到即 send）
  llConn.terminate();
  await sleep(500); // 等 filter 检测 ll 断开（ll.readyState → CLOSED）
  const before9c = (m9b.outboundEvents || []).length;
  await post('/send', { text: '离线排队（测试）', safety: true });
  const m9c = await getMetrics();
  check('出站事件: upstream_offline 命中（上游不在线→队列）',
    (m9c.outboundEvents || []).slice(before9c).some((e) => e.kind === 'error' && e.hop === 'upstream_offline'),
    JSON.stringify((m9c.outboundEvents || []).slice(before9c)));
  await sleep(1200); // 等 filter 首退重连回假 LLBot（llWss 仍在监听，自动恢复连接）

  // 9f. 反斜杠路径消息不被吞（2026-08-16 真实事故：cyx 回复含 `女娲\output\...` 出站被静默吞、lzt 收不到；
  // 已验证 filter 各 drop 计数（encodeError/userId0/internalContent）无对应增长 + LLBot 无 send 记录 → 嫌疑在
  // cc-connect v1.4.1 发送侧。此处验证 filter 侧对含 `\` 路径的合法 JSON 出站能原样送达——filter 正常则根因在 cc-connect）
  const before9f = outbound.length;
  cc.send(JSON.stringify({
    action: 'send_private_msg',
    params: { user_id: 2677900455, message: '王冬儿画像卡在 女娲\\output\\王冬儿-人物画像卡.md（反斜杠路径测试）', self_id: 3981196346 },
  }));
  await sleep(400);
  const bsFound = outbound.slice(before9f).map(JSON.parse).find((m) => textOf(m).includes('王冬儿画像卡'));
  check('反斜杠路径: 含 \\ 路径的合法出站送达 LLBot', !!bsFound, JSON.stringify(outbound.slice(before9f)));
  check('反斜杠路径: filter 改写为正向斜杠（无 \\ 残留）',
    !!bsFound && textOf(bsFound).includes('女娲/output/王冬儿-人物画像卡.md') && !textOf(bsFound).includes('\\'),
    bsFound ? textOf(bsFound) : '(未送达)');

  // 9g. 正文里的 CQ 图片码示例（file 不存在）→ 不转 image、原文保留送达（2026-08-16 事故：
  // cyx 讲斜杠影响时写了 `[CQ:image,file=file:///D:/...]` 示例 → cqToArray 照转 image → LLBot「路径不存在」整条 send 失败被吞）
  const before9g = outbound.length;
  cc.send(JSON.stringify({
    action: 'send_private_msg',
    params: { user_id: 2677900455, message: 'CQ 图片码示例：[CQ:image,file=file:///D:/不存在/示例.png]，这条要能送达', self_id: 3981196346 },
  }));
  await sleep(400);
  const cqMsg = outbound.slice(before9g).map(JSON.parse).find((m) => textOf(m).includes('示例.png'));
  const cqSegs = cqMsg && cqMsg.params?.message;
  check('CQ 示例: 含无效 CQ 图片码的消息仍送达 LLBot', !!cqMsg, JSON.stringify(outbound.slice(before9g)));
  check('CQ 示例: 无效 file 不转 image segment',
    !!cqMsg && (!Array.isArray(cqSegs) || !cqSegs.some((s) => s?.type === 'image')),
    JSON.stringify(cqSegs));
  check('CQ 示例: CQ 码原文保留（文本可见，不吞）',
    !!cqMsg && textOf(cqMsg).includes('[CQ:image,file=file:///D:/不存在/示例.png]'),
    cqMsg ? textOf(cqMsg) : '(未送达)');

  // 9h. 机器文本闸门（2026-09-19：lzt 收到 402 报错刷屏 + NO_REPLY 哨兵原文 + 40 多条英文施工旁白）
  // 判据本体的单测在 sanitize.test.js；这里验的是**接线** —— 真跑一遍 processOutbound，
  // 看什么真的没进 LLBot。这一层必须真跑：判据写对了但没接上，线上照样漏。
  const before9h = outbound.length;
  const machineDrop = [
    'API Error: 402 Insufficient Balance',
    'API Error: Connection refused — a firewall or proxy may be blocking it',
    'Let me systematically locate the content with strip crops.',
    'All 16 pages read. Now let me crop a few regions at full resolution to verify ambiguous details.',
    'Now the second paper, tj-1.',
    'NO_REPLY',
  ];
  for (const m of machineDrop) {
    cc.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: Number(KOI_QQ), message: m } }));
  }
  await sleep(700);
  const leaked = outbound.slice(before9h).map(JSON.parse).filter((j) => toKoi(JSON.stringify(j)));
  const leakedTexts = leaked.map(textOf);
  for (const m of machineDrop) {
    const head = m.slice(0, 24);
    check(`机器文本闸门: 未送达 LLBot — ${head}`, !leakedTexts.some((t) => t.includes(head)), JSON.stringify(leakedTexts));
  }

  // 9i. 会话语体不能被误伤（这是这条判据唯一的风险面：静默丢弃）
  const before9i = outbound.length;
  const mustKeep = [
    '老公，我先去写作业了',
    '233',
    'ok',
    'www',
    '我说 NO_REPLY 是个哨兵值', // 哨兵出现在句中 → 是正文，不许剥
  ];
  for (const m of mustKeep) {
    cc.send(JSON.stringify({ action: 'send_private_msg', params: { user_id: Number(KOI_QQ), message: m } }));
  }
  await sleep(700);
  const kept = outbound.slice(before9i).map(JSON.parse).filter((j) => toKoi(JSON.stringify(j))).map(textOf);
  for (const m of mustKeep) {
    check(`会话语体未误伤: 送达 LLBot — ${m.slice(0, 16)}`, kept.some((t) => t.includes(m.slice(0, 16))), JSON.stringify(kept));
  }
  check('句中哨兵未被剥（剥的是尾行标记，不是词）',
    kept.some((t) => t.includes('NO_REPLY 是个哨兵值')), JSON.stringify(kept));

  // 9j. 哨兵在 array 出站里：实测形状是「长正文 text 段（尾部带标记）+ image 段」
  // → 该剥标记留正文、图片保住，**不许整条丢**（整条丢会丢真消息）
  const before9j = outbound.length;
  cc.send(JSON.stringify({
    action: 'send_private_msg',
    params: {
      user_id: Number(KOI_QQ),
      message: [
        { type: 'text', data: { text: '老婆，先跟你说个事——语料里查出 6 处重卷。\n\nNO_REPLY' } },
        { type: 'image', data: { file: 'file:///D:/Claude code/cyx-chat/stickers/favorites/(猫恋) 晚安.png' } },
      ],
    },
  }));
  await sleep(500);
  const sentinel = outbound.slice(before9j).map(JSON.parse).find((j) => toKoi(JSON.stringify(j)) && textOf(j).includes('6 处重卷'));
  check('array 哨兵: 正文照发（不是整条丢）', !!sentinel, JSON.stringify(outbound.slice(before9j).map(textOf)));
  check('array 哨兵: 标记已剥（正文里无 NO_REPLY）',
    !!sentinel && !textOf(sentinel).includes('NO_REPLY') && !JSON.stringify(sentinel.params.message).includes('NO_REPLY'),
    sentinel ? JSON.stringify(sentinel.params.message) : '(未送达)');
  check('array 哨兵: 图片段保住（哨兵在后面还不止一段时也要剥到）',
    !!sentinel && Array.isArray(sentinel.params?.message) && sentinel.params.message.some((s) => s?.type === 'image'),
    sentinel ? JSON.stringify(sentinel.params.message) : '(未送达)');

  // 9k. 纯图片段出站不能被"英文词数"判据误杀（判据喂的是抽出来的正文，不是 JSON 序列化形态）
  const before9k = outbound.length;
  cc.send(JSON.stringify({
    action: 'send_private_msg',
    params: {
      user_id: Number(KOI_QQ),
      message: [{ type: 'image', data: { file: 'file:///D:/Claude code/cyx-chat/stickers/favorites/(喵羽雪) 项目.png' } }],
    },
  }));
  await sleep(400);
  const imgOnly = outbound.slice(before9k).map(JSON.parse).find((j) => toKoi(JSON.stringify(j)));
  check('纯图片段出站: 仍送达（未被机器文本判据误杀）',
    !!imgOnly && Array.isArray(imgOnly.params?.message) && imgOnly.params.message.some((s) => s?.type === 'image'),
    JSON.stringify(outbound.slice(before9k).map(textOf)));

  // 收尾
  try { mws.close(); } catch {}
  try { cc.close(); } catch {}
  filter.kill();
  llWss.close();
  await sleep(200);
  if (existsSync(TEST_PID_FILE)) unlinkSync(TEST_PID_FILE);

  console.log('\n=== 结果 ===');
  if (failures.length === 0) { console.log('全部通过 ✓'); process.exit(0); }
  else { console.log(`${failures.length} 项失败: ${failures.join(' | ')}`); process.exit(1); }
}

main().catch((e) => {
  console.error('harness 崩溃:', e);
  filter.kill();
  try { if (existsSync(TEST_PID_FILE)) unlinkSync(TEST_PID_FILE); } catch {}
  process.exit(1);
});
