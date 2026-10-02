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
//   ① 阈值 3 —— 三条 -10003 才算数，于是得等它被 watch 重启三次才凑够，实测迟了约 27 分钟才触发。
//      ⚠️ **2026-09-20 订正：当初给这个阈值写的理由（「LLBot 每次启动只写一条 -10003，一次 restore
//         失败就转 QR 分支」）在顶号那一档是错的** —— 被顶号时 LLBot **根本不重启**，就在**同一个
//         进程里**按 5 秒周期反复拿死会话 restore，把同一行 -10003 写了 **130+ 条**（15 分钟窗口内）。
//         所以「-10003 条数 ≈ 尝试次数」这个直觉不成立：**130 条 ≠ 失败了 130 次，是同一个故障空转**
//         （现场：09-20 00:42:21 顶号 → 06:23:06 人工扫码，5 小时 41 分里只有 1 个故障）。
//         **阈值 1 这个取值本身没错**（一条 -10003 已含三条 pattern、本身就是"会话被服务端作废"的
//         确定证据，不必凑数），错的只是给「阈值 3」写的理由。**别拿 -10003 的条数去估严重程度。**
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

// sign 服务的**网络层**失败（不是"token 无效"）。
// 2026-09-17 事故：09-16 22:56 与 09-17 00:29 两次 restore 都栽在这里——
//   `Found saved session ... attempting restore` → `/api/bu: tls handshake eof` ×5 → `[Sign] /api/bu:
//   network error after 5 retries` → 会话压根没被送去验证，恢复流程自己断了。00:39 那次真送达、
//   拿回 -10003，watch 随即把会话改名 .dead-20260916 —— 也就是说 09-16 那份会话在没被证伪的情况下
//   就被隔离了（同一 machine_id `bdef2bfc` 下 09-12~09-16 连accumulate 5 个 .dead）。
// 判据写宽是故意的：这里的代价是**漏判**（真死会话晚 15 分钟处理，不丢数据），
//   而误判的代价是**把一个还能用的会话改名隔离掉**（只能人工扫码才能回来）。宽严不对称，故选宽。
// ⚠️ 只匹配 sign 的 **Rust 侧网络错误**。`400/401/403` 一类是明确答复，**不算**网络错误——
//   那种情况恰恰要靠 -10003 判死会话（2026-09-15 的 allowed_uins 空绑定就是这样暴露的）。
const SIGN_NETWORK_ERROR_PATTERNS = [
  /tls handshake eof/,
  /peer closed connection without sending TLS close_notify/,
  /network error \(attempt \d+\/\d+\)/,
  /network error after \d+ retries/,
  /auth_token 校验网络失败/,
];

// 「停在扫码页」的证据：LLBot 每约 2 分钟重出一张码，出码后会打这一行。
const QR_RE = /二维码文件已保存/;
// 「已经登录上了」的证据。**两条都要认**（2026-09-19 实测补）：
//   扫码登录走 `Login successful! UID: u_… nick: …`；
//   而**免扫码的会话恢复路径不打它** —— 22:57:57 那个进程靠 qq-session-3981196346.json 恢复成功，
//   整个日志里只有 `Online registered!`，一条 `Login successful!` 都没有。
// 只认前者的话，"命中 -10003 之后其实已经自愈"这个信号在恢复路径上永远看不见 ——
// watch.js 的 checkDeadSession 正是靠它避免拿旧账重启（当晚实测被误重启一次）。
const OK_RE = /Login successful!|Online registered!/;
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
  let lastOkAt = 0;
  const llbotStartMs = eachLine(recentLogs, { now, scanBytes }, (line, t) => {
    if (DEAD_SESSION_PATTERNS.every(p => p.test(line))) hits.push({ t, line: line.trim() });
    if (OK_RE.test(line) && t > lastOkAt) lastOkAt = t;
  });
  const lastHitAt = hits.length ? hits.reduce((m, h) => Math.max(m, h.t), 0) : 0;
  return {
    dead: hits.length >= threshold,
    hits: hits.length,
    hitAt: hits.length ? hits[0].t : 0,
    // 最后一条命中（不是最早那条）。判断"之后有没有恢复"必须跟**最后**一条比：
    // 命中 10:00 → 恢复 10:05 → 又命中 10:10 是真死，拿最早的 10:00 去比会误判成"已恢复"。
    lastHitAt,
    // 最后一条「登录成功」的时刻（同一个进程门之内）。> lastHitAt ⇒ 命中之后已自愈。
    lastOkAt,
    lines: hits,
    logs: recentLogs.map(r => r.name),
    llbotStartMs,
  };
}

// ── 2026-09-20：把「有歧义」拆出第三档 —— 「已证伪」─────────────────────────────
// 事故（09-20 00:42）：cyx 号被**异地登录顶号**（`[Kick] code=1001`）→ 服务端作废会话。
//   之后 LLBot 在**同一个进程里**每 5 秒拿死会话 restore 一次、被回 -10003，
//   15 分钟就能写 130+ 条。而 watch 的 checkDeadSession 一律按「判据有歧义」处理
//   → 每 15 分钟重启一次，**空转 5.5 小时**（重启又只会把正在扫的码换掉）。
//   ⚠️ 顺带订正本文件头 ① 那句「LLBot 每次启动只写一条 -10003」——**顶号这一档不成立**：
//   它不重启，就在同进程里按 5 秒周期反复写。阈值 1 依然够用（一条即是证据），
//   但"条数 ≈ 尝试次数"这个直觉是错的，别拿 130 条去推"失败了 130 次"。
//
// 为什么 `[Kick]` 能把"有歧义"变成"已证伪"：-10003 的歧义在于它同时是
//   (a) 会话被服务端作废 与 (b) 签名没签上（sign 通路坏 → LLBot 把 403 静默降级成空 sign token → 包被拒）。
//   而 `[Kick] code=1001 异地登录顶号 title="下线通知"` 是**服务端主动下发**的一句话，
//   它明说这份会话已失效 ⇒ (a) 从推测变成事实、(b) 被排除 ⇒ 重启/quick-login **必然无效**。
//
// 判据要求 kick **晚于最后一次登录成功**（而不是"存在 kick"）：同一进程里完全可能先 kick、
//   之后又登录成功（09-17 实测 `sign failed` 后 **22 秒**就 `Online registered!`），
//   此后新冒出来的 -10003 与那次 kick 无关，不该被它连坐。
//   这与 checkDeadSession 的自愈子句用的是**同一个参照点**（lastOkAt），不是另立一套。
//
// ⚠️ extraOkAt（2026-09-20 加）：**否证证据必须跟 kick 走同样深**。
//   `scan.lastOkAt` 只覆盖最新 3 份日志（进程门），而喂进来的 kick 可能是**跨进程回看**
//   （24h）捞到的 —— 于是存在一个不对称：**一条陈旧 kick 能活得比它自己的否证证据更久**，
//   明明是"kick 老、后来登录成功过"的一档，却因为"那次登录成功在窗口外的第 4 份文件里"
//   而被判 proven ⇒ 冻结重启 + 喊人扫码，而重启本来可能自愈。
//   调用方深挖 kick 时**必须同时**深挖 OK 行，把结果从这里传进来（取 max）。
//   （只挖 kick 不挖 OK，会把这个洞挖**更深** —— 这是本次最容易被写错的地方。）
//
// 返回 'none'（没命中 -10003）| 'suspect'（有歧义，照旧重启）| 'proven'（已证伪，停手喊人）
// ⚠️ kick 由调用方从 llbot-login-state.js 的 scanLoginLoop 取（**不在这里再扫一遍**）：
//   判据存两份就一定漂移（本文件头的教训），且那边已经有同样的进程门。
function classifyDeadSession(scan, kick, extraOkAt = 0) {
  if (!scan || !scan.dead) return 'none';
  const kickAt = kick && kick.t ? kick.t : 0;
  const okAt = Math.max(scan.lastOkAt || 0, extraOkAt || 0);
  if (kickAt && kickAt > okAt) return 'proven';
  return 'suspect';
}

// sign 网络错误证据。**只判断"要不要因此动会话文件"，不做任何动作**（动作在 watch.js）。
// 返回 { netErr, hits, lastAt, lines, logs, llbotStartMs }
//   netErr → 当前这个 LLBot 进程写过 ≥1 条 sign 网络错误
//   lastAt → 最后一条的时刻（写给人看：气泡/健康日志里报"从什么时候开始连不上的"）
// 与 scanDeadSession 同用 eachLine 的进程门：只要**当前进程**写下的，历史进程的不算。
// 这里**不需要时间窗口**——网络恢复不会让已经写下的报错消失，而 watch 判定时会另看
//   「之后有没有恢复成功的进展」（见 watch.js 的 checkDeadSession）。窗口在这里只会漏。
function scanSignNetworkError({ logDirs = DEFAULT_LOG_DIRS, logFiles = null, now = Date.now(), scanBytes = SCAN_BYTES } = {}) {
  const recentLogs = pickLogs(logDirs, logFiles);
  const hits = [];
  const llbotStartMs = eachLine(recentLogs, { now, scanBytes }, (line, t) => {
    if (SIGN_NETWORK_ERROR_PATTERNS.some(p => p.test(line))) hits.push({ t, line: line.trim() });
  });
  return {
    netErr: hits.length > 0,
    hits: hits.length,
    lastAt: hits.length ? hits[hits.length - 1].t : 0,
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
  classifyDeadSession,
  scanSignNetworkError,
  scanQrWait,
  quarantineSession,
  DEAD_SESSION_PATTERNS,
  DEAD_SESSION_THRESHOLD,
  SIGN_NETWORK_ERROR_PATTERNS,
  QR_TTL_MS,
  SCAN_BYTES,
  DEFAULT_DATA_DIR,
  DEFAULT_LOG_DIRS,
};
