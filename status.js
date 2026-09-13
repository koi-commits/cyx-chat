// status.js — cyx 管道健康状态（只读诊断工具）
//
// 用法:
//   node status.js             # 终端表格
//   node status.js --json      # 结构化 JSON（供后续 supervisor 复用）
//
// 设计约束（docs/cyx-hardening-plan.md 步骤 3）:
//   - 全部探测只读：TCP 端口 / HTTP 健康端点 / 读 checkpoint 与日志尾部。
//   - 不启动、不杀；零 npm 依赖（只用 Node 内置模块）。
//   - 任何单一探测失败都降级为「未知/离线」，绝不抛错中断。
//   - 唯一写路径：记忆审批交互（2026-08-16 并入口）——仅当探测到候选且你确认后，
//     status 才调用 distill commitReview 写 index.json（滚动备份 + 原子写，与 CLI 同一条路径）。
//
// 目的：一条命令 30 秒内回答「哪个组件坏了」——QQ、filter、模型会话、
// 记忆进程还是生理侧车；记忆审批也在同一屏直接处理。

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

// === 路径常量 ===
const CYX_CHAT = __dirname;
// 端口可 env 覆盖（CYX_STATUS_*_PORT）：默认生产三端口；隔离 filter 验证 / E2E 可指到测试端口
const PORTS = {
  llbot: Number(process.env.CYX_STATUS_LLBOT_PORT) || 3001,
  filter: Number(process.env.CYX_STATUS_FILTER_PORT) || 3002,
  inject: Number(process.env.CYX_STATUS_INJECT_PORT) || 3003,
};
// LLBot 数据/日志目录：**数据目录不再在这里定义**——会话文件判据已收进 memory/llbot-login-state.js
// （它自己持有 DEFAULT_DATA_DIR），留两个副本就是下一个漂移点。日志目录仍归 status 用（展示心跳/错误）。
const LLBOT_LOG_DIR = 'D:/LLBot/bin/llbot/data/logs';
// 期望登录的 QQ（cyx），取自 config/identity.json；读不到退回内置值。
// 2026-09-11 事故：扫码时登成了主人的号（2677900455），而 status 只看端口+心跳，
// 照样报「✅ 已登录」——错号差点一路跑下去。
const EXPECTED_UIN = (() => {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(CYX_CHAT, 'config', 'identity.json'), 'utf8')).qq.cyx);
  } catch { return '3981196346'; }
})();
const CONVERSATION_LOG = "C:/Users/ko'i/.claude/projects/D--Claude-code/memory/时间线/cyx-conversation-log.md";
const CHECKPOINT = path.join(CYX_CHAT, 'logs', 'watch-checkpoint.json');
const HEALTH_LOG = path.join(CYX_CHAT, 'logs', 'health.log');
const FORWARDER_LOG = 'D:/Claude code/cyx-physio/core/forwarder/forwarder-run.log';
const PID_FILES = {
  watch: path.join(CYX_CHAT, 'memory', 'watch.pid'),
  sticker: path.join(CYX_CHAT, 'memory', 'sticker-collector.pid'),
};
const NOW = new Date();
const JSON_OUT = process.argv.includes('--json');

// 记忆纠错层（tier 1+2）：status 只读探测候选数；交互审批时按需加载 distill 写路径。
// distill 加载失败只影响"交互处理"，不影响只读探测（probeReview 直接读 index.json）。
// 加载聚合入口 memory/distill.js（模块守卫不触发 main），拿到 loadIndex/pendingCandidates/commitReview。
const MEMORY_INDEX = "C:/Users/ko'i/.claude/projects/D--Claude-code/memory/我们的记忆/memory-index.json";
let distill = null;
try { distill = require('./memory/distill.js'); } catch (e) { distill = null; }

// LLBot 登录态判据 —— **与 watch.js 共用同一份**（memory/llbot-login-state.js）。
// 2026-09-12 事故的教训：watch 与 status 各自判「LLBot 健康」，两套判据同时失效、同时报假绿；
// 判据存两份就一定漂移，所以收进一个模块，两边 require 同一个文件。
const { judgeLoginState } = require('./memory/llbot-login-state');

// === 基础工具 ===

function checkPort(port) {
  // 镜像 watch.js checkPort：TCP 连 127.0.0.1，3s 超时
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(3000);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.connect(port, '127.0.0.1');
  });
}

function fetchJSON(url, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch { resolve(null); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

function pidAlive(pidFile) {
  // process.kill(pid, 0) 只做存在性探测，不真的发信号
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (!pid) return null;
    try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
  } catch { return null; }
}

function readJSON(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readTail(file, maxBytes = 64 * 1024) {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    const len = Math.min(maxBytes, st.size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

function parseLogTs(line) {
  // 日志行格式: 2026-08-16 10:07:39 [I] ...
  const m = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
  if (!m) return null;
  const d = new Date(m[1].replace(' ', 'T') + '+08:00');
  return isNaN(d) ? null : d;
}

function ageStr(ms) {
  if (ms == null) return '未知';
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s 前`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}min 前`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}min 前`;
}

// === 各组件探测 ===

async function probeLLBot() {
  // 三态判定全部走共用模块：绿 = 有 cyx 的会话文件；黄 = :3001 在但登录态未知；红 = 端口不通/重试循环/登错号。
  // 2026-09-12 事故：这里原先是「心跳近（≤5min）→ adapter 在推 meta_event → QQ 已登录」——
  //   但被顶号（[Kick] code=1001）后适配器仍占着 :3001、meta_event 照推，该判据照样报「✅ 已登录」。
  //   适配器活着 ≠ QQ 登录着。心跳/登录标记现在只作**展示**，不再参与判定。
  const verdict = await judgeLoginState({ port: PORTS.llbot, expectedUin: EXPECTED_UIN });
  const up = verdict.portUp;
  let log = {
    file: null, lastMetaAgeS: null, login: '—', lastError: null, loginMarker: null,
    uin: verdict.uin, uinOk: verdict.state === 'green' ? true : (verdict.wrongUins.length ? false : null),
    state: verdict.state, reason: verdict.reason, kickText: verdict.kickText, retries: verdict.retries,
  };

  try {
    const files = fs.readdirSync(LLBOT_LOG_DIR)
      .filter((f) => /^llbot-.*\.log$/.test(f))
      .map((f) => ({ f, mtime: fs.statSync(path.join(LLBOT_LOG_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (files.length) log.file = path.join(LLBOT_LOG_DIR, files[0].f);
  } catch {}
  if (log.file) {
    // 登录标记在文件头部（每次重启新建文件，登录行在开头）；心跳/错误在尾部。
    // 分别读 head 与 tail，避免为找头部标记读整个大文件。
    const head = fs.readFileSync(log.file, 'utf8').slice(0, 65536);
    const tail = readTail(log.file);
    const headLines = head.split('\n');
    const tailLines = tail.split('\n');

    // 登录标记：头部顺序扫，last-wins（auth 通过→存二维码→找到会话→会话恢复）
    let loginMarker = null;
    for (const line of headLines) {
      if (/Found saved session/.test(line)) loginMarker = '会话恢复';
      else if (/二维码文件已保存/.test(line)) loginMarker = '需扫码';
      else if (/auth_token 校验通过/.test(line)) loginMarker = 'auth 已校验';
    }

    // 心跳：尾部倒扫，取最近一条 meta_event
    let lastMeta = null;
    for (let i = tailLines.length - 1; i >= 0; i--) {
      const ts = parseLogTs(tailLines[i]);
      if (!lastMeta && /meta_event/.test(tailLines[i])) lastMeta = ts;
      if (lastMeta) break;
    }

    // 错误：尾部倒扫，取最近一条
    let lastError = null;
    for (let i = tailLines.length - 1; i >= 0; i--) {
      if (/\[E\]|error|失败|exception|崩溃/.test(tailLines[i])) { lastError = tailLines[i].slice(0, 160); break; }
    }

    log.lastMeta = lastMeta;
    log.lastMetaAgeS = lastMeta ? Math.floor((NOW - lastMeta) / 1000) : null;
    log.loginMarker = loginMarker;
    // ⚠️ 这里原来写的是「心跳近（≤5min）→ adapter 在推 meta_event → QQ 已登录」——**已删除**。
    // 被顶号后适配器仍占着 :3001、meta_event 照推，那条推断会把已经死掉的会话判成「已登录」。
    // 登录标记（会话恢复/需扫码/auth 已校验）现在只作展示补充，判定权全归上面的 verdict。
    log.lastError = lastError;
  }
  // 展示用的一行：绿 = 已登录（号）；其余沿用共用模块的 reason（未知/登错号/协议层登不上…）
  log.login = verdict.state === 'green' ? `已登录（${verdict.uin}）` : verdict.reason;
  return { up, ...log };
}

async function probeFilter() {
  const health = await fetchJSON(`http://127.0.0.1:${PORTS.inject}/inject/health`);
  const met = await fetchJSON(`http://127.0.0.1:${PORTS.inject}/metrics`);
  const tcpUp = await checkPort(PORTS.filter);
  if (!health) return { reachable: false, tcpUp, ccAlive: null, llAlive: null, active: null, lastActivityAgeMs: null, metrics: null, outbound: null };
  return {
    reachable: true, tcpUp,
    ccAlive: health.ccAlive, llAlive: health.llAlive,
    active: health.active, lastActivityAgeMs: health.lastActivityAgeMs,
    metrics: met || null,
    outbound: met ? { events: met.outboundEvents || [], counters: met.outbound || null } : null,
  };
}

function probeSession() {
  const text = readTail(CONVERSATION_LOG);
  let lastCyxReply = null, lastLzt = null;
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]\s*\*\*(cyx|lzt)\*\*/i);
    if (m && !lastCyxReply && m[2].toLowerCase() === 'cyx') {
      const d = new Date(m[1].replace(' ', 'T') + ':00');
      lastCyxReply = isNaN(d) ? null : d;
    }
    if (m && !lastLzt && m[2].toLowerCase() === 'lzt') {
      const d = new Date(m[1].replace(' ', 'T') + ':00');
      lastLzt = isNaN(d) ? null : d;
    }
    if (lastCyxReply && lastLzt) break;
  }
  return { lastCyxReply, lastLzt };
}

function probeWatch() {
  const cp = readJSON(CHECKPOINT);
  const alive = pidAlive(PID_FILES.watch);
  return {
    alive,
    unDistilled: cp?.unDistilled ?? null,
    lastDistill: cp?.lastDistill || null,
    distilling: cp?.distilling ?? null,
    pendingLzt: cp?.pendingLzt ?? null,
    activeLogPath: cp?.activeLogPath || null,
  };
}

function probeSticker() {
  return { alive: pidAlive(PID_FILES.sticker) };
}

function probeReview() {
  // 只读探测：直接读 index.json 数候选（不依赖 distill 模块，探测永不因 distill 损坏而中断）
  try {
    const raw = JSON.parse(fs.readFileSync(MEMORY_INDEX, 'utf8'));
    const entries = Object.entries(raw.entries || {});
    const cands = entries
      .map(([id, e]) => ({ id, ...e }))
      .filter(e => e.status === 'candidate' && !e.consolidatedInto)
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
      .map(e => ({
        id: e.id, date: e.date || '?', entity: e.entity || '未归类',
        fact: (e.fact || '').slice(0, 60),
        confidence: e.confidence == null ? null : Math.round(e.confidence * 100) + '%',
        source: (e.sources && e.sources[0] && e.sources[0].log) || (e.source && e.source.ref) || '?',
      }));
    return {
      available: true, candidates: cands.length,
      rejected: entries.filter(([, e]) => e.status === 'rejected').length,
      pending: cands,
    };
  } catch (e) {
    return { available: true, candidates: null, rejected: null, pending: [], error: e.message };
  }
}

async function probePhysio() {
  const health = await fetchJSON('http://127.0.0.1:8090/health');
  const now = await fetchJSON('http://127.0.0.1:8090/now');
  return {
    reachable: !!health,
    ok: health?.ok ?? null,
    uptimeS: health?.uptime_s ?? null,
    db: health?.db ?? null,
    cloud: health?.cloud?.ok ?? null,
    deviceOnline: now?.device_online ?? null,
    hrBpm: now?.hr?.bpm ?? null,
    hrUpdatedAt: now?.hr?.updated_at ?? null,
    steps: now?.activity?.steps_today ?? null,
    sleepDate: now?.sleep?.date ?? null,
    sleepStatus: now?.sleep?.status ?? null,
  };
}

function probeErrors() {
  const llbot = probeLLBotLogError();
  let pipeline = null;
  for (const line of readTail(HEALTH_LOG).split('\n').reverse()) {
    if (/❌|Sign|卡死|重启|异常/.test(line)) { pipeline = line.slice(0, 160); break; }
  }
  let physio = null;
  for (const line of readTail(FORWARDER_LOG).split('\n').reverse()) {
    if (/\[E\]|error|失败|exception|Traceback/i.test(line)) { physio = line.slice(0, 160); break; }
  }
  return { llbot, pipeline, physio };
}

function probeLLBotLogError() {
  try {
    const files = fs.readdirSync(LLBOT_LOG_DIR)
      .filter((f) => /^llbot-.*\.log$/.test(f))
      .map((f) => ({ f, mtime: fs.statSync(path.join(LLBOT_LOG_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (!files.length) return null;
    const text = readTail(path.join(LLBOT_LOG_DIR, files[0].f));
    for (const line of text.split('\n').reverse()) {
      if (/\[E\]|error|失败|exception|崩溃/.test(line)) return line.slice(0, 160);
    }
    return null;
  } catch { return null; }
}

// === 汇总 & 输出 ===

async function collect() {
  const [llbot, filter, physio] = await Promise.all([probeLLBot(), probeFilter(), probePhysio()]);
  const session = probeSession();
  const watch = probeWatch();
  const sticker = probeSticker();
  const review = probeReview();
  const errors = probeErrors();
  return { ts: NOW.toISOString(), llbot, filter, session, watch, sticker, review, physio, errors };
}

function fmtSession(ccAlive, s) {
  if (!ccAlive) return '❌ cc-connect 断连';
  let t = 'cc-connect 在线';
  if (s.lastCyxReply) t += ` · cyx 上次回复 ${ageStr(NOW - s.lastCyxReply)}`;
  else t += ' · 日志未见 cyx 回复';
  if (s.lastLzt && (!s.lastCyxReply || s.lastLzt > s.lastCyxReply)) {
    t += ` · lzt 最新消息未回复(${ageStr(NOW - s.lastLzt)})`;
  }
  return t;
}

function fmtLLBot(ll) {
  const hb = ` · 心跳 ${ll.lastMetaAgeS == null ? '—' : ageStr(ll.lastMetaAgeS * 1000)}`;
  // 登错号比端口不通更隐蔽：管道全绿、消息却在以错误的账号收发（2026-09-11 事故）
  if (ll.state === 'red' && ll.uinOk === false) return `❌ 登录账号不对：${ll.uin}（应为 ${EXPECTED_UIN}）${hb}`;
  // 启动标记（需扫码/会话恢复/auth 已校验）只是**提示**，且是 head 里 last-wins 的陈旧值——
  // 今早扫码登成功后 '需扫码' 仍留在日志头部，挂在绿线上就是说反话。故只在红/黄（真出问题时）显示。
  const hint = ll.loginMarker ? ` · 启动标记:${ll.loginMarker}` : '';
  if (ll.state === 'red') {
    return `❌ ${ll.reason}${ll.kickText ? ` · ${ll.kickText}` : ''}${hint}${hb}`;
  }
  // 黄 = "不知道"，**不是"在线"**。写成 ✅ 就是 09-12 的假绿；写成 ❌ 又是半夜误报。
  if (ll.state === 'yellow') return `⚠️ ${ll.reason}${hint}${hb}`;
  // 绿：唯一有证据的一档 —— LLBot 按登录成功写下了 qq-session-<cyx>.json
  let t = `✅ 在线 · QQ ${ll.uin}`;
  if (ll.retries > 0) t += ` · 重试 ${ll.retries}`;
  return t + hb;
}

function fmtWatch(w) {
  if (!w.alive) return '❌ watch 进程不在（pid 文件失效？）';
  let t = '✅ 在线';
  if (w.unDistilled != null) t += ` · 待提炼 ${w.unDistilled}`;
  if (w.distilling) t += ' · ⏳ 提炼中';
  if (w.lastDistill) {
    const d = new Date(w.lastDistill);
    t += ` · 上次提炼 ${ageStr(NOW - d)}`;
  }
  if (w.pendingLzt) t += ' · 有未处理入站';
  return t;
}

function fmtPhysio(p) {
  if (!p.reachable) return '❌ :8090 不通';
  let t = '✅ 在线';
  if (p.deviceOnline != null) t += ` · 手环${p.deviceOnline ? '在线' : '离线'}`;
  if (p.hrBpm != null) t += ` · HR ${p.hrBpm}`;
  else if (p.hrUpdatedAt) t += ` · HR 上次 ${ageStr(NOW - new Date(p.hrUpdatedAt))}`;
  else t += ' · HR 空闲';
  t += ` · 云${p.cloud ? '✅' : '❌'}`;
  if (p.steps != null) t += ` · 步数 ${p.steps}`;
  return t;
}

function fmtReview(r) {
  if (!r || r.candidates == null) return '❓ 索引读不到';
  if (r.candidates > 0) return `⏳ ${r.candidates} 条待审批 · 回车可处理`;
  return '✅ 无待审批';
}

// 出站分级（M4.3.2，2026-08-16）：累计计数随进程重启归零且无时间分布，用事件时间戳环算
// 「最近 1h / 24h」的错误数与送达数，并按失败跳点（上游离线/发送失败/编码失败/无回执）分解——
// 让 status 从「知道有错误」升级成「知道错误在哪一跳」。
const OUTBOUND_HOP_LABEL = {
  upstream_offline: '上游离线',
  send_failed: '发送失败',
  encode_failed: '编码失败',
  no_ack: '无回执',
};

function outboundWindows(ob) {
  const now = NOW.getTime();
  const H = 3600 * 1000, D = 24 * H;
  const w = { err1h: 0, err24h: 0, del24h: 0, att24h: 0, hops: {} };
  for (const e of ob.events) {
    if (!e || typeof e.ts !== 'number' || now - e.ts > D) continue;
    if (e.kind === 'error') {
      w.err24h++;
      if (now - e.ts < H) w.err1h++;
      w.hops[e.hop] = (w.hops[e.hop] || 0) + 1;
    } else if (e.kind === 'delivered') w.del24h++;
    else if (e.kind === 'attempt') w.att24h++;
  }
  return w;
}

// 出站当下健康判定（2026-09-04 误报修）：只看「能不能发出去」，不看 24h 历史错误。
// 规则：无错误 → 健康；有错误但最近一次成功送达晚于上次错误 → 已恢复 → 健康；
//       只有错误且其后无任何成功送达（即最新出站结局是失败）→ 真的发不出去 → 异常。
function outboundHealthOk(ob) {
  if (!ob || !Array.isArray(ob.events)) return false;
  let lastDelivered = null, lastError = null;
  for (const e of ob.events) {
    if (!e || typeof e.ts !== 'number') continue;
    if (e.kind === 'delivered') lastDelivered = Math.max(lastDelivered ?? -1, e.ts);
    else if (e.kind === 'error') lastError = Math.max(lastError ?? -1, e.ts);
  }
  if (lastError == null) return true;
  if (lastDelivered == null) return false;
  return lastDelivered > lastError;
}

function fmtOutbound(ob) {
  if (!ob || !Array.isArray(ob.events)) return '❓ /metrics 读不到';
  const w = outboundWindows(ob);
  const rate = w.att24h + w.del24h > 0 ? `${Math.round((w.del24h / (w.att24h + w.del24h)) * 100)}%` : '—';
  let t = `1h err ${w.err1h} · 24h err ${w.err24h} · 24h确认率 ${rate}`;
  if (w.err24h > 0) {
    const hopStr = Object.entries(w.hops).map(([k, v]) => `${OUTBOUND_HOP_LABEL[k] || k}${v}`).join('/');
    t += ` · ${hopStr}`;
  }
  if (ob.counters) t += ` · 累计 ${ob.counters.attempts}/${ob.counters.delivered}/${ob.counters.errors}`;
  return t;
}

function buildRows(data) {
  const { llbot, filter, session, watch, sticker, review, physio } = data;
  const rows = [
    // ok 三态：true=绿 / false=红 / null=黄（登录态未知）。旧式 `llbot.up && llbot.uinOk !== false`
    // 在"端口通但会话文件没了"（uinOk=null）时判绿 —— 那正是 09-12 假绿的入口。
    { name: 'LLBot', ok: llbot.state === 'green' ? true : llbot.state === 'yellow' ? null : false, text: fmtLLBot(llbot) },
    { name: 'filter', ok: filter.reachable && filter.ccAlive, text: filter.reachable
        ? `✅ ${filter.ccAlive ? 'ccAlive' : 'ccAlive:❌'} · ${filter.llAlive ? 'llAlive' : 'llAlive:❌'} · 对话${filter.active ? '活跃' : '空闲'}${
            filter.lastActivityAgeMs == null ? '' : filter.lastActivityAgeMs > 365 * 24 * 3600 * 1000 ? ' · 无活动记录' : ` ${ageStr(filter.lastActivityAgeMs)}`}`
        : '❌ :3003 不通' },
    { name: '出站', ok: filter.outbound ? outboundHealthOk(filter.outbound) : false, text: fmtOutbound(filter.outbound) },
    { name: 'cyx 会话', ok: filter.ccAlive, text: fmtSession(filter.ccAlive, session) },
    { name: 'memory', ok: watch.alive, text: fmtWatch(watch) },
    { name: '记忆审批', ok: true, text: fmtReview(review) },
    { name: 'sticker', ok: sticker.alive, text: sticker.alive ? '✅ 在线' : '❌ 不在' },
    { name: 'physio', ok: physio.ok ?? false, text: fmtPhysio(physio) },
  ];
  return rows;
}

function fmtErrors(e) {
  const parts = [];
  if (e.llbot) parts.push(`LLBot: ${e.llbot}`);
  if (e.pipeline) parts.push(`管道: ${e.pipeline}`);
  if (e.physio) parts.push(`physio: ${e.physio}`);
  return parts.length ? parts : ['无'];
}

// 逐行读取器：TTY 与管道输入都可靠。readline.question 在管道 stdin 下只读第一行就退
//（pipe EOF 后后续 question 永不回调），这里手动按 \n 切行缓冲，EOF 后未消费的排队行仍可继续取——
// 脚本 E2E（printf 'y\n2\n' | node status.js）也能跑通完整交互循环。
function createLineReader(stream) {
  let buffer = '';
  const queue = [];
  const waiters = [];
  let ended = false;
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (waiters.length) waiters.shift()(line);
      else queue.push(line);
    }
  });
  stream.on('end', () => { ended = true; while (waiters.length) waiters.shift()(null); });
  stream.on('error', () => { ended = true; while (waiters.length) waiters.shift()(null); });
  return {
    ask(q) {
      process.stdout.write(q);
      return new Promise((resolve) => {
        if (queue.length) resolve(queue.shift());
        else if (ended) resolve(null);
        else waiters.push(resolve);
      });
    },
    close() {
      stream.removeAllListeners('data');
      stream.removeAllListeners('end');
      stream.removeAllListeners('error');
      try { stream.pause(); } catch {}
    },
  };
}

// 交互审批（步骤 4 tier1+2）：status 里看到候选 → 当场 1/2/3 处理完，不用记第二个命令。
// 默认只在 TTY 下进入（--json / 管道输入不阻塞）；CYX_STATUS_FORCE_REVIEW=1 强制进入（自动化测试用）。
// 写路径与 CLI 完全一致（commitReview）。
async function promptReview(review) {
  if (!distill) {
    console.log('\n  ⚠️ distill 模块加载失败，无法交互处理——可手动跑 CLI：node memory/distill.js --confirm <id>');
    return;
  }
  const rl = createLineReader(process.stdin);

  console.log('');
  console.log(`  ⏳ 记忆审批：${review.candidates} 条待处理`);
  const ans = (await rl.ask('  立即处理？[y/N] ')) || '';
  if (!/^y/i.test(ans.trim())) {
    console.log('  已跳过。下次直接跑 `node status.js` 即可处理。');
    rl.close();
    return;
  }

  const index = distill.loadIndex();
  const list = distill.pendingCandidates(index);
  let processed = 0;
  for (let k = 0; k < list.length; k++) {
    const c = list[k];
    console.log('');
    console.log(`  [${k + 1}/${list.length}] ${c.entity || '未归类'}：${c.fact}`);
    console.log(`      置信度 ${c.confidence == null ? '?' : Math.round(c.confidence * 100) + '%'} · 来源 ${(c.sources && c.sources[0] && c.sources[0].log) || '?'}`);
    const choice = (await rl.ask('      1) 确认  2) 拒绝  3) 替换  回车=跳过 > ')) || '';
    const t = choice.trim();
    let result = null;
    if (t === '1') result = distill.commitReview(index, 'confirm', c.id);
    else if (t === '2') result = distill.commitReview(index, 'reject', c.id);
    else if (t === '3') {
      const text = (await rl.ask('      新文本（≤80字）: ')) || '';
      if (text.trim()) result = distill.commitReview(index, 'replace', c.id, text.trim());
      else { console.log('      空文本，跳过'); continue; }
    } else { console.log('      跳过'); continue; }
    if (result && result.ok) { processed++; console.log(`      ✅ ${result.msg}`); }
    else if (result) console.log(`      ⚠️ ${result.msg}`);
  }
  const remaining = distill.pendingCandidates(index).length;
  console.log('');
  console.log(processed ? `  ✅ 处理 ${processed} 条，剩余 ${remaining} 条待审批` : '  未做任何修改（全部跳过）');
  rl.close();
}

function printTable(data) {
  const rows = buildRows(data);
  // 三态收口：**只有全部为 true 才算"全部正常"**。null（未知）不再被当成通过——
  // 旧式 `r.ok` 里 null 是 falsy，看着像拦住了，但它同时会掉进 down 列表被写成"异常组件"，
  // 把"不知道"说成"坏了"。未知必须是独立的一档。
  const allOk = rows.every((r) => r.ok === true);
  const bad = rows.filter((r) => r.ok === false).map((r) => r.name);
  const unknown = rows.filter((r) => r.ok === null).map((r) => r.name);
  const errors = fmtErrors(data.errors);

  // 表头宽度按 CJK 双宽对齐
  const dispWidth = (s) => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) > 255 ? 2 : 1), 0);
  const nameW = Math.max(...rows.map((r) => dispWidth(r.name))) + 1;
  const line = '─'.repeat(nameW + 52);
  console.log(line);
  for (const r of rows) {
    const pad = ' '.repeat(nameW - dispWidth(r.name));
    console.log(` ${r.name}${pad} │ ${r.text}`);
  }
  console.log(line);
  console.log(` 最近错误 │ ${errors.join(' / ')}`);
  console.log(line);
  let verdict;
  if (allOk) verdict = ' ✅ 全部正常';
  else if (bad.length) verdict = ` ❌ 异常组件: ${bad.join(', ')}`;
  else verdict = ` ⚠️ 全部在线，但 ${unknown.join(', ')} 状态未知`;
  // 有真异常时也把"未知"带上——不然没被点名的那几项会被人默认成"好的"
  if (bad.length && unknown.length) verdict += ` · ⚠️ ${unknown.join(', ')} 状态未知`;
  console.log(verdict);
}

function printJSON(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

collect().then(async (data) => {
  if (JSON_OUT) { printJSON(data); return; }
  printTable(data);
  // 交互审批仅在真实终端进入；CYX_STATUS_FORCE_REVIEW=1 供管道/自动化测试强制进入
  if (data.review && data.review.candidates > 0 && (process.stdin.isTTY || process.env.CYX_STATUS_FORCE_REVIEW === '1')) {
    await promptReview(data.review);
  }
}).catch((e) => {
  console.error('status 采集失败:', e.message);
  process.exit(1);
});
