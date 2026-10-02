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
// 「已经登录上了」。**两条都要认**（2026-09-20 补齐，与 dead-session-detect.js 对齐）：
//   扫码登录走 `Login successful! UID: u_… nick: …`；
//   而**免扫码的会话恢复路径不打它** —— 靠 qq-session-<uin>.json 恢复成功时整个日志里只有
//   `Online registered!`（2026-09-19 实测，当时只把 dead-session-detect.js 那份改了）。
// ⚠️ 这份是**同一个判据的第二份拷贝**，09-19 的修只落在另一份上、这份漏了 ⇒ 两份漂移。
//   漏判的后果：恢复之后 `lastOkT` 仍停在 -1 ⇒ 60s 窗口内的旧重试全被算成"当前正在失败"
//   ⇒ `retries >= LOOP_THRESHOLD` 误报红 ⇒ healthCheck 弹一张多余的"需扫码"（约 60s 后自愈，
//   但"喊了人去扫码"这件事已经发生）。守卫 `llbot-login-state.test.js` 钉住两份不许再漂。
const OK_RE = /Login successful!|Online registered!/;
const KICK_RE = /\[Kick\] code=(\d+)(?: \(([^)]+)\))?/;
const LOOP_THRESHOLD = 6;
const LOOP_WINDOW_MS = 60 * 1000;

// [Kick] 的**跨进程回看**窗口（2026-09-20 补，见 scanLoginLoop 的 kickAny）。
// 为什么需要它：kick 原本也受"当前进程"门（t ≥ 最新日志 birthtime）约束，于是
//   **kick 之后只要 LLBot 被重启过一次，那条 kick 就永远看不见了** —— 而"被顶号"恰恰是
//   watch 自己会去重启的那一档（旧 watch 在 kick 后 102 秒就重启了，现场实证）。
//   后果不是"看不到原因"，而是**判据退化成"有歧义"、重启循环重新开始**：09-20 那次空转 5.5 小时
//   就是这么来的。
// ⚠️ **回看真正的界是"最新 3 份日志"，不是这个时间窗**（2026-09-20 记，别把它读成"关机也不怕"）：
//   kickAny 只在 recentLogs 里找，而 LLBot **每次启动换一份日志文件** ⇒ 能回看多远取决于
//   "kick 之后又启动过几次"，与 24h 无关，24h 只是兜底上限。**残留缺口**：kick 之后若 LLBot
//   又启动 ≥3 次（顶号后关机过夜、第二天开机又反复重启），那条 kick 就掉出 3 份窗口。
//   **✅ 已补（2026-09-20，lzt 批「kick 跨进程回看的缺口补」）**：`kickDeepFiles` 参数
//   + 本文件的"有界深挖"段（**默认关**，只有 watch 的 checkDeadSession 在要定性时才开）。
//   ⚠️ 先前这里写的"要让 kick 跨重启存活只能落盘（写 checkpoint）"**是错的**，已推翻：
//   被看见过的那条 kick 当场就是 proven（根本无需落盘），而从没被看见的那种落盘也救不了。
//   实践中还另有一层保险：**冻结本身掐断了重启** —— 判成 proven 后 watch 不再重启 LLBot（见
//   watch.js 的 deadSessionProven 短路，它把整条 else-if 链吞掉，含 `canTry` 那条会重启的 login-loop），
//   于是日志文件不再增加，那条 kick 会一直留在最新 3 份里，直到有人扫码恢复。
//   （"kick 被挤出窗口"的那个机制，本来就是本判据要消灭的重启风暴自己造成的。）
// 窗口取 24h：给"顶号 → 当晚反复重启 → 第二天早上人来看"留足余量。
// ⚠️ 为什么**不设更宽**：kickAny 只喂 classifyDeadSession，而那条判据要求 kick **晚于最后一次
//   登录成功**（lastOkAt）。窗口越宽，越可能把一条早已作废的旧 kick 拖进来当"新证据"——
//   虽然误判 proven 的代价（冻结重启 + 喊人）在所有能构造的场景里都不算坏（那一档本就要人工扫码），
//   但没必要放宽到"上个月"。24 小时够用且好解释。
const KICK_LOOKBACK_MS = 24 * 60 * 60 * 1000;
// 「有界深挖」时要往后多看几份日志（2026-09-20，lzt 批「kick 跨进程回看的缺口补」）。
// ⚠️ **默认不深挖**（默认值 = 浅窗 3）：只有 watch.js 的 checkDeadSession 在**要定性**时才显式传它。
//   若默认就深挖，judgeLoginState 每分钟一次 ⇒ 每分钟多读 27 份文件，而"最新 3 份里没有 kick"
//   恰恰是**日常**状态（kick 本来就罕见），等于给健康时强加一笔常驻开销。
// 代价与收益：深挖只在「有 -10003、手里却没有 kick」这个歧义点触发，且被 checkDeadSession 的
//   15 分钟冷却兜住（无 kick 时走冷却）⇒ 最坏约每 15 分钟多读 27 份。
//   ⚠️ **实测代价（2026-09-20，.scratch/probe-deep-kick.js）**：真实日志 293 份、尾部合计 29MB，
//   但深挖只读前 30 份 ≈ **2.3MB / 8ms**（浅窗 11ms → 深挖 18ms）。别按 512KB/份去估——
//   512KB 是**单份读的上限**，真实单份约 80KB。所以"每 15 分钟 8ms"完全不值得优化，
//   默认关掉它的理由只是**原则**（健康路径一分钱不花），不是省这点开销。
// 为什么值得（2026-09-20 20:xx 补做，理由比"覆盖更全"更硬）：它同时修掉一个**不对称**——
//   `kickAny` 的时间窗是 24h，而用来**否证**它的 `lastOkAt` 只覆盖最新 3 份日志
//   ⇒ **一条陈旧 kick 能活得比它自己的否证证据更久**，于是"kick 老、否证没了"的一档会被误判 proven
//   （冻结 + 喊人扫码），而那次重启本来可能自愈。故深挖必须**同时**把 kick 与 OK 一起放宽
//   （见 okAny），让否证证据跟 kick 走同样深 —— 只挖 kick 会把这个洞挖得更大。
const KICK_DEEP_FILES = 30;
// 浅窗宽度（"最新几份日志"）。单独取个名字，是因为**深挖的开关必须与它比**，而不是与
//   `recentLogs.length` 比：盘上只有 1~2 份日志时（日志目录刚起步、或刚清过）后者恒小于 3
//   ⇒ 默认就"算开启深挖" ⇒ judgeLoginState 每分钟白读一遍 rank1/2。踩过，别改回去。
const SHALLOW_FILES = 3;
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
// 返回 { retries, kick, kickAny, okAny, logs, llbotStartMs }
//   okAny —— 深挖区（rank ≥ 1）里最新的「登录成功」时刻，0 = 没挖到 / 没深挖。
//     只在 kickDeepFiles 被显式调大时才有值。**必须与 kickAny 配对使用**（见 classifyDeadSession
//     的 extraOkAt）：单独用 kickAny 判定会误判 proven。默认不深挖，故 judgeLoginState 恒 0。
// logFiles：显式指定要扫哪些日志（绝对路径数组）。**只给"回看某个历史时刻"用**——生产一律
//   走 logDirs 自动挑最新，因为 now 恒 ≥ 最新日志的 birthtime。回看历史时若也自动挑最新，
//   门限会落到"今天那个进程"上，历史日志会被整片挡掉（实测：now=09-11 23:31 时重试数=0）。
//   kick    —— 当前这个 LLBot 进程写下的最新 kick。给人看的文案、以及"要不要豁免 15 分钟冷却"用它。
//   kickAny —— **跨进程**回看窗口（KICK_LOOKBACK_MS）内的最新 kick，**只给 classifyDeadSession 用**。
// 两个字段分开是必须的，不是啰嗦：`kick` 在 watch.js 里兼任**冷却豁免**的信号
//   （有 kick ⇒ 这一档可能已成立、要尽快定性 ⇒ 不走 15 分钟冷却，见 checkDeadSession）。
//   若把 kickAny 混进 kick，一条陈年 kick 会让冷却**永远失效** ⇒ 每分钟白读 ~1.5MB 日志。
//   （2026-09-20 实测：本机三份日志约 1.5MB，正是 checkDeadSession 注释里算过的那笔账。）
// ⚠️ kick 的"最新"用 **max(t)** 取，不用 `arr[arr.length-1]`：recentLogs 是按 mtime **新→旧**
//   排的，而每个文件内部的行走的是时间顺序 ⇒ 数组末位往往落在**最旧那份日志**里的 kick 上。
//   （这条对 kick 与 kickAny 都改了；原先 `kicks[kicks.length-1]` 是个潜在取错。）
function scanLoginLoop({ logDirs = DEFAULT_LOG_DIRS, logFiles = null, now = Date.now(), windowMs = LOOP_WINDOW_MS, scanBytes = SCAN_BYTES, kickLookbackMs = KICK_LOOKBACK_MS, kickDeepFiles = 3 } = {}) {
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
  const recentLogs = candidates.slice(0, SHALLOW_FILES);
  const empty = { retries: 0, kick: null, kickAny: null, okAny: 0, logs: [], llbotStartMs: 0 };
  if (recentLogs.length === 0) return empty;

  const llbotStartMs = recentLogs[0].stat.birthtimeMs || 0;
  const events = [];
  const kicks = [];
  const kicksAny = [];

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
        // 未来的行不算：平时 t ≤ now 恒成立（日志只写"已经发生"的事），但这行挡的是**时钟回拨**
        // ——NTP 把系统时间往回拨一次，已写下的行就全成"未来"，下面 `now - t > 窗口` 是负数恒假、
        // 一条都挡不住 → 满屏重试 → 立刻假告警。**对 kick 同样适用**，故它排在 kick 之前。
        if (t > now) continue;

        // [Kick] 在这里取，**先于**下面那道进程门 —— 这就是本次要补的那个洞：
        //   kick 是"会话被服务端作废"的唯一决定性证据，而它恰恰最容易被一次重启冲掉。
        const k = line.match(KICK_RE);
        if (k) {
          const item = { t, code: k[1], reason: k[2] || '' };
          if (t >= llbotStartMs) kicks.push(item);                    // 当前进程（人看的 / 豁免冷却）
          if (now - t <= kickLookbackMs) kicksAny.push(item);         // 跨进程回看（只给判定用）
        }

        if (t < llbotStartMs) continue;   // 其余证据**仍只要当前这个 LLBot 进程写下的**
        if (now - t > windowMs) continue;   // 重试计数只看近窗口
        if (LOOP_RE.test(line)) events.push({ t, kind: 'retry' });
        else if (OK_RE.test(line)) events.push({ t, kind: 'ok' });
      }
    } catch { /* 文件被轮转/锁：跳过 */ }
  }

  // ── 有界深挖（2026-09-20，**仅当调用方显式把 kickDeepFiles 调大**时才有事做）────────
  // 目的有二，且必须一起达成：
  //   ① lzt 批的那个缺口：kick 之后 LLBot 若又启动过 ≥3 次，那条 kick 就掉出浅窗了；
  //   ② 修掉**不对称**：`lastOkAt` 是**进程门内**的（要 t ≥ 最新文件的 birthtime），
  //      于是"当前这个进程一次都没登录成功过"时它恒为 0 —— 哪怕**第 2、3 份日志里**明明
  //      有一个比 kick 更晚的 `Online registered!`（那正是"被顶号后又恢复过"的形状）。
  //      ⇒ 一条已被否证的旧 kick 会被判 proven ⇒ 冻结重启 + 喊人扫码，而重启本来可能自愈。
  // ⚠️ 由此，范围**不是** `slice(3)`：从 **rank 1 起**（rank 0 的全部 OK 已被浅窗的 lastOkAt
  //    process-gate-free 覆盖，因为 rank 0 每行都 ≥ 自己的 birthtime）。只挖 slice(3) 会漏掉
  //    第 2、3 份里那些"比 kick 晚、却早于 rank 0 出生"的 OK —— 而它们正是否证的主力。
  // ⚠️ **必须同时收 OK（okAny）**：只挖 kick 不挖 OK，会把这个不对称**挖得更深**。
  // 门：kick 与 OK 共用 kickLookbackMs。对 OK 用同一道门是**安全的**——能否证某条 kick 的 OK
  //    必然晚于它 ⇒ kick 在窗内则 OK 必在窗内；这道门只会滤掉**比 kick 还旧**的 OK，那本就不能否证。
  // 进程门在深挖区**不适用**：这些文件按定义是更早的进程写的（rank≥1），套门就是全挡。
  let okAny = 0;
  // ⚠️ 只有"显式调大"才算开启（默认 3 ⇒ 与浅窗同宽 ⇒ 本段**完全不做**）。
  //    否则 judgeLoginState 每分钟都会白读 rank1/2 两份文件，而它根本不用 okAny。
  //    比的是常量 SHALLOW_FILES 而**不是** recentLogs.length（见 SHALLOW_FILES 处的踩坑）。
  const deepOn = kickDeepFiles > SHALLOW_FILES;
  for (const entry of (deepOn ? candidates.slice(1, kickDeepFiles) : [])) {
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
        if (t > now) continue;                      // 时钟回拨，同浅窗
        if (now - t > kickLookbackMs) continue;     // 与 kickAny 同一个界
        const k = line.match(KICK_RE);
        if (k) kicksAny.push({ t, code: k[1], reason: k[2] || '' });   // rank1/2 的 kick 浅窗已有，重复无害（取 max）
        if (OK_RE.test(line) && t > okAny) okAny = t;
      }
    } catch { /* 文件被轮转/锁：跳过 */ }
  }

  // 取最新用 max(t)。**别写成 `arr[arr.length-1]`** —— recentLogs 是 mtime 新→旧，
  //   数组末位通常落在最旧那份日志上，那样取到的是"最旧文件里的最后一条 kick"，不是全时间最新。
  const latest = (arr) => (arr.length ? arr.reduce((m, x) => (x.t > m.t ? x : m)) : null);
  const lastOkT = events.reduce((acc, e) => (e.kind === 'ok' ? Math.max(acc, e.t) : acc), -1);
  const retries = events.filter(e => e.kind === 'retry' && e.t > lastOkT).length;
  return {
    retries,
    kick: latest(kicks),
    kickAny: latest(kicksAny),
    // 深挖区里最新的"登录成功"时刻（0 = 没挖到 / 没深挖）。字段名刻意与 kickAny 配对，
    // 提醒调用方**两个一起用**：classifyDeadSession 的否证证据要取 max(浅窗 lastOkAt, 这个)。
    okAny,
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
  const base = { kickText, portUp, retries: loop.retries, logs: loop.logs, kick: loop.kick, kickAny: loop.kickAny };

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
  KICK_LOOKBACK_MS,
  KICK_DEEP_FILES,
};
