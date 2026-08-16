// status.js — cyx 管道健康状态（只读诊断工具）
//
// 用法:
//   node status.js             # 终端表格
//   node status.js --json      # 结构化 JSON（供后续 supervisor 复用）
//
// 设计约束（docs/cyx-hardening-plan.md 步骤 3）:
//   - 全部探测只读：TCP 端口 / HTTP 健康端点 / 读 checkpoint 与日志尾部。
//   - 不启动、不杀、不写任何东西；零 npm 依赖（只用 Node 内置模块）。
//   - 任何单一探测失败都降级为「未知/离线」，绝不抛错中断。
//
// 目的：一条命令 30 秒内回答「哪个组件坏了」——QQ、filter、模型会话、
// 记忆进程还是生理侧车。

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');

// === 路径常量 ===
const CYX_CHAT = __dirname;
const PORTS = { llbot: 3001, filter: 3002, inject: 3003 };
const LLBOT_LOG_DIR = 'D:/LLBot/bin/llbot/data/logs';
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
  const up = await checkPort(PORTS.llbot);
  let log = { file: null, lastMetaAgeS: null, login: '—', lastError: null };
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
    // 心跳近（≤5min）→ adapter 在推送 meta_event → QQ 已登录；否则看登录标记兜底
    if (log.lastMetaAgeS != null && log.lastMetaAgeS <= 300) log.login = '已登录';
    else if (loginMarker) log.login = loginMarker;
    log.lastError = lastError;
  }
  return { up, ...log };
}

async function probeFilter() {
  const health = await fetchJSON(`http://127.0.0.1:${PORTS.inject}/inject/health`);
  const tcpUp = await checkPort(PORTS.filter);
  if (!health) return { reachable: false, tcpUp, ccAlive: null, llAlive: null, active: null, lastActivityAgeMs: null, metrics: null };
  return {
    reachable: true, tcpUp,
    ccAlive: health.ccAlive, llAlive: health.llAlive,
    active: health.active, lastActivityAgeMs: health.lastActivityAgeMs,
    metrics: health.metrics || null,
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
  const errors = probeErrors();
  return { ts: NOW.toISOString(), llbot, filter, session, watch, sticker, physio, errors };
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
  if (!ll.up) return '❌ LLBot 端口 3001 不通';
  let t = '✅ 在线';
  if (ll.login !== '—') t += ` · QQ ${ll.login}`;
  t += ` · 心跳 ${ll.lastMetaAgeS == null ? '—' : ageStr(ll.lastMetaAgeS * 1000)}`;
  return t;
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

function buildRows(data) {
  const { llbot, filter, session, watch, sticker, physio } = data;
  const rows = [
    { name: 'LLBot', ok: llbot.up, text: fmtLLBot(llbot) },
    { name: 'filter', ok: filter.reachable && filter.ccAlive, text: filter.reachable
        ? `✅ ${filter.ccAlive ? 'ccAlive' : 'ccAlive:❌'} · ${filter.llAlive ? 'llAlive' : 'llAlive:❌'} · 对话${filter.active ? '活跃' : '空闲'}${
            filter.lastActivityAgeMs == null ? '' : filter.lastActivityAgeMs > 365 * 24 * 3600 * 1000 ? ' · 无活动记录' : ` ${ageStr(filter.lastActivityAgeMs)}`}`
        : '❌ :3003 不通' },
    { name: 'cyx 会话', ok: filter.ccAlive, text: fmtSession(filter.ccAlive, session) },
    { name: 'memory', ok: watch.alive, text: fmtWatch(watch) },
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

function printTable(data) {
  const rows = buildRows(data);
  const allOk = rows.every((r) => r.ok);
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
  const down = rows.filter((r) => !r.ok).map((r) => r.name);
  console.log(allOk ? ' ✅ 全部正常' : ` ❌ 异常组件: ${down.join(', ')}`);
}

function printJSON(data) {
  process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

collect().then((data) => {
  if (JSON_OUT) printJSON(data);
  else printTable(data);
}).catch((e) => {
  console.error('status 采集失败:', e.message);
  process.exit(1);
});
