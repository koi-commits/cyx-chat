// llbot-login-state.js — 「LLBot 到底登录没登录」的唯一判据（watch.js / status.js 共用）
//
// 为什么必须收进一个模块：2026-09-12 事故（cyx 号在手机端登录 → QQ 下发 [Kick] code=1001 异地登录
//   顶号）里，watch.js 和 status.js **各自**在判「LLBot 健康」，两套判据同时失效、同时报假绿：
//     · watch.js  `checkPort(ports.llbot)` —— 被顶号后 OneBot 适配器仍占着 :3001，裸 TCP 照样通
//     · status.js 「心跳近(≤5min) → adapter 在推 meta_event → QQ 已登录」—— 适配器活着 ≠ QQ 登录着
//   实证：23:28:34 被顶号，而 logs/health.log 在 23:31:07 仍写「心跳 #80 — 正常」，直到人手动杀了
//   llbot 进程才翻红。**判据存两份就一定漂移**，所以收进这里，两边 require 同一份。
//
// 唯一可信的「登录成功」信号 = LLBot 按**登录成功**的账号写下的 qq-session-<uin>.json。
//   ⚠️ 别拿日志里的 `Specified login uin` 判——那是 --qq 参数值（**请求**的号），登错号时它照样
//      写着请求值，拿它判正好漏掉那类事故（2026-09-11 踩坑）。
//
// 三态（**绿色必须有证据**，不能靠"没看见毛病"）：
//   red    端口不通 / 重试循环火热（被顶号）/ 登错号 —— 任一命中即确定坏了
//   green  有 cyx 的会话文件、且不处于重试循环
//   yellow 其余（:3001 在，却没有 cyx 的会话文件）—— **未知，不是"正常"**
// yellow 这一档是这次事故的直接教训：被顶号后如果 LLBot 哪天不再重试（放弃重连、停在扫码页），
//   就既没有会话文件、也没有重试循环，旧判据（端口通 = 健康）会**再次报假绿**。未知就说未知。

const fs = require('fs');
const path = require('path');
const net = require('net');

const DEFAULT_DATA_DIR = 'D:/LLBot/bin/llbot/data';
const DEFAULT_LOG_DIRS = ['D:/LLBot/bin/llbot/data/logs', 'D:/LLBot/data/logs'];

// 重试循环阈值：登不上后每 5s 一条 `Specified login uin: …` → 6 条 ≈ 循环跑了 30s。
// 正常暖机也会打 1~2 条，但**一旦登录成功就不再打**，所以用「最后一条 Login successful 之后」
// 来数，把暖机与真卡死分开（实测暖机 1~2 条，阈值给了 3 倍余量）。
const LOOP_RE = /Specified login uin: \d+, will try qq-session-/;
const OK_RE = /Login successful!/;
const KICK_RE = /\[Kick\] code=(\d+)(?: \(([^)]+)\))?/;
const LOOP_THRESHOLD = 6;
const LOOP_WINDOW_MS = 60 * 1000;
// 扫描字节窗口比重试窗口宽：[Kick] **只发生一次且在开头**，若同样只看 60s，被顶号 3 分钟后
// 才去看就只剩「原因未知」。故 kick 的可见期 = 这个字节窗口，只有重试计数用 60s 时间窗口。
const SCAN_BYTES = 512 * 1024;
const PORT_TIMEOUT_MS = 3000;

function checkPort(port, timeoutMs = PORT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    const sock = new net.Socket();
    sock.setTimeout(timeoutMs);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.connect(port, '127.0.0.1');
  });
}

// 活跃会话文件 = LLBot 按「登录成功」的账号写下的。.dead / .dead-<日期> / 其它后缀是已作废或
// 人工隔离的，不算。
// 返回 null = 目录读不到（**不等于"没有会话"**）；[] = 确实没有。
function readSessionUins(dataDir) {
  try {
    return fs.readdirSync(dataDir)
      .filter(f => /^qq-session-\d+\.json$/.test(f))
      .map(f => ({
        uin: f.match(/^qq-session-(\d+)\.json$/)[1],
        mtimeMs: fs.statSync(path.join(dataDir, f)).mtimeMs,
      }));
  } catch { return null; }
}

// 扫日志得出「重试循环」与「[Kick] 归因」。
// 门限 = 最新那份日志的 birthtime（2026-09-11 踩坑：只认当前这个 LLBot 进程写下的，
//   否则已被替换掉的旧进程日志会被重复消费 → 白重启一次）。
// logFiles：显式指定要扫哪些日志（绝对路径数组）。**只给"回看某个历史时刻"用**——生产一律
//   走 logDirs 自动挑最新，因为 now 恒 ≥ 最新日志的 birthtime。回看历史时若也自动挑最新，
//   门限会落到"今天那个进程"上，历史日志会被整片挡掉（实测：now=09-11 23:31 时重试数=0）。
function scanLoginLoop({ logDirs = DEFAULT_LOG_DIRS, logFiles = null, now = Date.now(), windowMs = LOOP_WINDOW_MS, scanBytes = SCAN_BYTES } = {}) {
  const candidates = [];
  if (logFiles) {
    for (const p of logFiles) {
      try { candidates.push({ name: path.basename(p), path: p, stat: fs.statSync(p) }); } catch { /* 已轮转掉：跳过 */ }
    }
  } else {
    for (const dir of logDirs) {
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!f.startsWith('llbot-') || !f.endsWith('.log')) continue;
          const p = path.join(dir, f);
          candidates.push({ name: f, path: p, stat: fs.statSync(p) });
        }
      } catch { /* 目录不在/读不到：跳过 */ }
    }
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const recentLogs = candidates.slice(0, 3);
  const empty = { retries: 0, kick: null, logs: [], llbotStartMs: 0 };
  if (recentLogs.length === 0) return empty;

  const llbotStartMs = recentLogs[0].stat.birthtimeMs || 0;
  const events = [];
  const kicks = [];

  for (const entry of recentLogs) {
    try {
      if (entry.stat.size < 1024) continue;
      const readSize = Math.min(entry.stat.size, scanBytes);
      const buf = Buffer.alloc(readSize);
      const fd = fs.openSync(entry.path, 'r');
      fs.readSync(fd, buf, 0, readSize, entry.stat.size - readSize);
      fs.closeSync(fd);

      for (const line of buf.toString('utf8').split('\n')) {
        const m = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
        if (!m) continue;
        const t = new Date(m[1]).getTime();
        if (t < llbotStartMs) continue;   // 只要当前这个 LLBot 进程写下的
        // 未来的行不算：平时 t ≤ now 恒成立（日志只写"已经发生"的事），但这行挡的是**时钟回拨**
        // ——NTP 把系统时间往回拨一次，已写下的行就全成"未来"，下面 `now - t > 窗口` 是负数恒假、
        // 一条都挡不住 → 满屏重试 → 立刻假告警。
        if (t > now) continue;

        const k = line.match(KICK_RE);
        if (k) kicks.push({ t, code: k[1], reason: k[2] || '' });

        if (now - t > windowMs) continue;   // 重试计数只看近窗口
        if (LOOP_RE.test(line)) events.push({ t, kind: 'retry' });
        else if (OK_RE.test(line)) events.push({ t, kind: 'ok' });
      }
    } catch { /* 文件被轮转/锁：跳过 */ }
  }

  const lastOkT = events.reduce((acc, e) => (e.kind === 'ok' ? Math.max(acc, e.t) : acc), -1);
  const retries = events.filter(e => e.kind === 'retry' && e.t > lastOkT).length;
  return {
    retries,
    kick: kicks.length ? kicks[kicks.length - 1] : null,
    logs: recentLogs.map(r => r.name),
    llbotStartMs,
  };
}

// 三态判定。now 可注入（回归测试用）。
// 返回 { state, reason, kickText, portUp, uin, wrongUins, retries, logs }
async function judgeLoginState({
  port,
  expectedUin,
  dataDir = DEFAULT_DATA_DIR,
  logDirs = DEFAULT_LOG_DIRS,
  logFiles = null,
  now = Date.now(),
  timeoutMs = PORT_TIMEOUT_MS,
} = {}) {
  const expected = expectedUin == null ? null : String(expectedUin);
  const portUp = port ? await checkPort(port, timeoutMs) : false;
  const sessions = readSessionUins(dataDir);
  const loop = scanLoginLoop({ logDirs, logFiles, now });

  const kickText = loop.kick
    ? `[Kick] code=${loop.kick.code}${loop.kick.reason ? `（${loop.kick.reason}）` : ''}`
    : '';
  const base = { kickText, portUp, retries: loop.retries, logs: loop.logs, kick: loop.kick };

  // ① 端口不通 —— LLBot 根本没在服务（进程没起 / 已退登）。确定坏。
  if (!portUp) return { state: 'red', reason: `LLBot :${port ?? 3001} 端口不通`, uin: null, wrongUins: [], ...base };

  // ② 重试循环火热 —— 会话已被服务端作废（被顶号/死会话），quick-login 无源可恢复。确定坏。
  //    放在会话文件之前判：被顶号时会话文件**可能还在**（LLBot 未必删），
  //    一条"登录成功"的旧痕迹会把它误判成绿——而循环是"此刻正在失败"的直接证据，更权威。
  if (loop.retries >= LOOP_THRESHOLD) {
    return { state: 'red', reason: `协议层登不上：${loop.retries} 次重试未成功`, uin: null, wrongUins: [], ...base };
  }

  const uinOf = sessions && sessions.length
    ? sessions.slice().sort((a, b) => b.mtimeMs - a.mtimeMs)[0].uin
    : null;
  const wrongUins = sessions ? sessions.filter(s => s.uin !== expected).map(s => s.uin) : [];
  const hasCorrect = !!sessions && sessions.some(s => s.uin === expected);

  // ③ 有 cyx 的会话文件且不在循环里 —— 唯一可以判绿的情形。
  if (hasCorrect) return { state: 'green', reason: '已登录', uin: expected, wrongUins, ...base };

  // ④ 登错号 —— 管道全绿却在用错账号收发（2026-09-11 事故）。确定坏。
  if (wrongUins.length) {
    return { state: 'red', reason: `登录账号不对：${wrongUins.join(', ')}（应为 ${expected}）`, uin: uinOf, wrongUins, ...base };
  }

  // ⑤ 其余 = 未知。:3001 在、没有重试循环、却没有 cyx 的会话文件——
  //    可能是暖机中、可能在扫码页等着、也可能已被顶号但 LLBot 不再重试。
  //    **不判绿**（这就是 09-12 假绿的入口），也**不判红**（夜里误报比漏报更扰人）。
  const extra = sessions === null ? '（会话目录读不到）' : '';
  return {
    state: 'yellow',
    reason: `未知：没有 cyx 的会话文件（${expected}）${extra}`,
    uin: uinOf, wrongUins, ...base,
  };
}

// 给健康日志/终端用的一行摘要
function describeLoginState(r) {
  const tail = r.kickText ? ` · ${r.kickText}` : '';
  switch (r.state) {
    case 'green': return `已登录（qq-session-${r.uin}.json）`;
    case 'red': return r.reason + tail;
    default: return r.reason;
  }
}

module.exports = {
  judgeLoginState,
  describeLoginState,
  scanLoginLoop,
  readSessionUins,
  checkPort,
  DEFAULT_DATA_DIR,
  DEFAULT_LOG_DIRS,
  LOOP_THRESHOLD,
  LOOP_WINDOW_MS,
};
