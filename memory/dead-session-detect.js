// dead-session-detect.js — 「会话被服务端作废」与「停在扫码页」两类**只能人工扫码**故障的判据
// （watch.js 与回归测试共用同一份）
//
// 背景：QQ 服务端作废了本地保存的 qq-session-<uin>.json 时，LLBot 每次启动都拿它去 restore，
//   被回 retCode=-10003「身份验证失败，请你重新登录」→ 掉进 QR 分支 → 二维码文件一直重出。
//   quick-login **无源可恢复**：LLBot 的 quickLogin → loadSession 找不到会话文件**直接 throw**
//   （"session 已失效(可能换了机器或加密 key 变了), 请扫码重新登录"），故此刻重启/重试一百次也没用，
//   唯一出路是人工扫码。历史：2026-08-25 首次踩到（人工改名修复）、09-10 复发、09-13 三次踩到。
//
// 为什么判据收到这里：watch.js 的 checkDeadSession 有两处洞，2026-09-13 实测暴露——
//   ① 阈值 3 —— 三条 -10003 才算数，而 LLBot 每次启动只写一条（一次 restore 失败就转 QR 分支），
//      于是得等它被 watch 重启三次才凑够，实测迟了约 27 分钟才触发。
//   ② 没有「只看当前这个 LLBot 进程」的门 —— 已被替换掉的旧进程的报错会被重复消费。
//      llbot-login-state.js 的 scanLoginLoop 早就有这道门（取最新日志的 birthtime），这里当初漏抄。
//   （一条 -10003 里三条 pattern 同现，本身就是"会话被服务端作废"的确定证据，不需要凑数。）
// 判据存两份就一定漂移（09-12 的教训），故收进本模块；watch.js 只负责「拿到判定 → 该喊的喊 →
//   改名重启」，回归测试 require 同一份。

const fs = require('fs');
const path = require('path');

const DEFAULT_DATA_DIR = 'D:/LLBot/bin/llbot/data';
const DEFAULT_LOG_DIRS = ['D:/LLBot/bin/llbot/data/logs', 'D:/LLBot/data/logs'];

// 三条必须**同现于一行**：这是 SsoInfoSync 拒绝保存会话的唯一权威签名，暖机噪声不会三条齐。
const DEAD_SESSION_PATTERNS = [
  /Saved session expired/,
  /SsoInfoSync failed: retCode=-10003/,
  /身份验证失败，请你重新登录/,
];
// 1 条就够 —— 见文件头 ①。留着这个常量是为了让「阈值是几」在测试里可断言、日后可调。
const DEAD_SESSION_THRESHOLD = 1;

// 扫描字节窗口：日志可能很长（watch 自己也往里写），只读末尾。
const SCAN_BYTES = 512 * 1024;

// 「停在扫码页」的证据：LLBot 每约 2 分钟重出一张码，出码后会打这一行。
const QR_RE = /二维码文件已保存/;
const OK_RE = /Login successful!/;
// 出码比这还早 = 早登进去了、或早已放弃，不算「正等着人扫」。
const QR_TTL_MS = 5 * 60 * 1000;

const TIME_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/;

// 挑要扫的日志：logFiles 显式指定（**只给"回看历史时刻"用**——生产一律走 logDirs 自动挑最新，
// 因为 now 恒 ≥ 最新日志的 birthtime）；回看历史时若也自动挑最新，门限会落到"今天那个进程"上，
// 历史日志被整片挡掉（同 llbot-login-state.js 的注释，踩过一次）。
function pickLogs(logDirs, logFiles) {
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
  return candidates.slice(0, 3);
}

// 逐行喂给 cb(line, t)：只喂「当前这个 LLBot 进程写下的」（t ≥ 最新日志的 birthtime）。
// 门限取最新日志的 birthtime == llbot 进程启动时刻（2026-09-11 实测 NTFS 上即文件名里的时刻）。
// 未来的行不算：平时 t ≤ now 恒成立（日志只写"已经发生"的事），这行挡的是**时钟回拨**——
//   NTP 把时间往回拨一次，已写下的行就全成"未来"，`now - t > 窗口` 是负数恒假、一条都挡不住。
function eachLine(recentLogs, { now, scanBytes = SCAN_BYTES }, cb) {
  const llbotStartMs = recentLogs.length ? (recentLogs[0].stat.birthtimeMs || 0) : 0;
  for (const entry of recentLogs) {
    try {
      if (entry.stat.size < 1024) continue;
      const readSize = Math.min(entry.stat.size, scanBytes);
      const buf = Buffer.alloc(readSize);
      const fd = fs.openSync(entry.path, 'r');
      fs.readSync(fd, buf, 0, readSize, entry.stat.size - readSize);
      fs.closeSync(fd);

      for (const line of buf.toString('utf8').split('\n')) {
        const m = line.match(TIME_RE);
        if (!m) continue;
        const t = new Date(m[1]).getTime();
        if (t < llbotStartMs) continue;   // 只要当前这个 LLBot 进程写下的
        if (t > now) continue;            // 挡时钟回拨
        cb(line, t);
      }
    } catch { /* 文件被轮转/锁：跳过 */ }
  }
  return llbotStartMs;
}

// 会话作废证据。
// 返回 { dead, hits, hitAt, lines, logs, llbotStartMs }
//   dead  → 命中阈值（≥ DEAD_SESSION_THRESHOLD 条 -10003 且属于当前进程）
//   hitAt → 最早那条命中的时刻（写给人看的：健康日志/气泡里报"什么时候开始的"）
// 注意：**没有时间窗口**。窗口在这里只会漏不会多——同一进程写下的 -10003 不会"过期"（会话作废后
//   不人工扫码就一直作废），而 watch 若在报错后十几分钟才起来，有窗口就会永远不处理它。
//   真正需要挡的是"别的进程写的"，那由 llbotStartMs 门负责。
function scanDeadSession({ logDirs = DEFAULT_LOG_DIRS, logFiles = null, now = Date.now(), scanBytes = SCAN_BYTES, threshold = DEAD_SESSION_THRESHOLD } = {}) {
  const recentLogs = pickLogs(logDirs, logFiles);
  const hits = [];
  const llbotStartMs = eachLine(recentLogs, { now, scanBytes }, (line, t) => {
    if (DEAD_SESSION_PATTERNS.every(p => p.test(line))) hits.push({ t, line: line.trim() });
  });
  return {
    dead: hits.length >= threshold,
    hits: hits.length,
    hitAt: hits.length ? hits[0].t : 0,
    lines: hits,
    logs: recentLogs.map(r => r.name),
    llbotStartMs,
  };
}

// 「停在扫码页」：当前进程出过码，且**出码之后再没有** `Login successful!`，且最后一张码还不算旧。
// 这正是 09-13 人手不够用的那一段——watch 把死会话改名重启后，llbot 就一直停在扫码页，
// 而 :3001 全程不开 → 只看端口只会写「端口不通」，看日志才知道是"在等人扫"。
// 返回 { waiting, qrAt, qrAgeS, logs, llbotStartMs }
function scanQrWait({ logDirs = DEFAULT_LOG_DIRS, logFiles = null, now = Date.now(), scanBytes = SCAN_BYTES, windowMs = QR_TTL_MS } = {}) {
  const recentLogs = pickLogs(logDirs, logFiles);
  let qrAt = 0;
  let lastOkT = -1;
  const llbotStartMs = eachLine(recentLogs, { now, scanBytes }, (line, t) => {
    if (QR_RE.test(line)) { if (t > qrAt) qrAt = t; }
    else if (OK_RE.test(line)) { if (t > lastOkT) lastOkT = t; }
  });
  const waiting = qrAt > 0 && qrAt > lastOkT && (now - qrAt) <= windowMs;
  return { waiting, qrAt, qrAgeS: qrAt ? Math.round((now - qrAt) / 1000) : -1, logs: recentLogs.map(r => r.name), llbotStartMs };
}

// 死会话改名 .dead-<日期>。**保留不删**——万一判错、或日后那个会话还能复用，人都能改回来
// （改名而不是删除是 08-25 人工修复时就定下的规矩）。
// 返回 { ok, existed, src, dst, note }：ok=真的改名成功；existed=false 表示文件本就不在。
function quarantineSession({ dataDir = DEFAULT_DATA_DIR, uin, stamp } = {}) {
  const src = path.join(dataDir, `qq-session-${uin}.json`);
  const day = stamp || new Date().toISOString().slice(0, 10).replace(/-/g, '');
  try {
    if (!fs.existsSync(src)) return { ok: false, existed: false, src, dst: null, note: '会话文件本就不存在' };
    const dst = `${src}.dead-${day}`;
    fs.renameSync(src, dst);
    return { ok: true, existed: true, src, dst, note: `已改名 ${path.basename(dst)}` };
  } catch (e) {
    return { ok: false, existed: true, src, dst: null, note: `改名失败: ${e.message}` };
  }
}

module.exports = {
  scanDeadSession,
  scanQrWait,
  quarantineSession,
  DEAD_SESSION_PATTERNS,
  DEAD_SESSION_THRESHOLD,
  QR_TTL_MS,
  SCAN_BYTES,
  DEFAULT_DATA_DIR,
  DEFAULT_LOG_DIRS,
};
