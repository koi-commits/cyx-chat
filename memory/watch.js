// 对话监听器 v2 — checkpoint 文件驱动，多文件扫描，PMHQ 兼容
// 所有状态落盘，不依赖内存。重启不丢进度。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const http = require('http');
const { spawn, execSync, execFileSync } = require('child_process');
const { isDistillRunning: isDistillRunningByPid } = require('./distill-liveness');
const { atomicWriteSync } = require('./atomic-write');
const { judgeLoginState, describeLoginState, readSessionUins, LOOP_THRESHOLD, scanLoginLoop, KICK_DEEP_FILES } = require('./llbot-login-state');
const { PS_KILL_LLBOT, findLLBotPids, isLLBotProcessGone } = require('./llbot-process');
// 死会话/停在扫码页的判据在 dead-session-detect.js（2026-09-13 外置）—— 回归测试 require 的是同一份
// ⚠️ 2026-09-19 起**刻意不引入** quarantineSession：watch.js 永不自动隔离会话文件。
//   那份改名能力留在 dead-session-detect.js 里，只给人工脚本（.scratch/quarantine-session.js）用。
//
//   守卫是 `memory/watch-no-auto-quarantine.test.js`，它断言的是「**去掉注释后**不含
//   quarantineSession」。⚠️ **别用 grep 当判据，用那条测试。**
//
//   为什么这里不给一条能手敲的 grep —— 因为给不出来，这是个自指陷阱：任何"断言 X 不出现"
//   的注释，只要把 X 写出来，就已经让 X 出现了。本文件第 12 行（"刻意不引入 …"）和本条
//   注释自己就是命中项。加 `(` 之类的限定也只是把陷阱挪个位置（试过，照样被示范串命中）。
//   → 判据必须落在**去掉注释后的代码**上，这就是守卫测试要先 stripComments 的唯一原因。
const { scanDeadSession, classifyDeadSession, scanSignNetworkError, scanQrWait, DEFAULT_DATA_DIR: LLBOT_DATA_DIR } = require('./dead-session-detect');
// 扫码页（2026-09-20 转正，原 .scratch/qr-server.js）—— **2026-10-02 起常驻**：watch 一启动就
//   走收口函数 startScanPage() 把它摆上，一直挂到 watch 退出（退出路径显式收摊）。那两档判决
//   （被顶号 / 卡死兜底）照旧调它，但只是幂等地"确保在跑"+ 取 URL 放进喊人的文案。
//   为什么从"只在判决时拉起"改成常驻：见 qr-serve.js 文件头（一句话——最需要它的那一刻，
//   恰恰是旧规则下它不会出现的时刻）。
const { startQrServe, stopQrServe } = require('./qr-serve');
// 「只在状态变化时写一行」的去重器（2026-09-20）—— 两处自愈日志共用同一份，见 log-once.js 文件头。
const { makeLogOnce } = require('./log-once');
const { downText } = require('./notify-mail');   // 只剩 downText —— 邮件通道 2026-10-02 取消（见该文件头）
const { parseLztWatermarkMs, pickMissed, isTruncated, buildReplayText, fetchHistoryPaged, HISTORY_COUNT } = require('./msg-history');
const { checkTokenBinding, DEFAULT_TOKEN_PATH: LLBOT_TOKEN_PATH, nextAskAt, BINDING_RETRY_MS } = require('./token-binding');
// 2026-09-19 新增两套判据（同样外置 + 回归测试 require 同一份）：
//  · agent-liveness —— 「cyx 的 claude 是在干活还是真卡死」。旧判据拿"3 分钟没回复"当死锁，
//    把一个合法的 10 分钟工具调用当成死人反复杀（详见该文件头）。
//  · session-snapshot —— `qq-session-<uin>.json` 的存档/还原。llbot.js 收到 KickNT 会**无条件硬删**
//    这份免扫码凭据，有了存档才谈得上"掉线自愈不扫码"。
const { judgeAgentLiveness } = require('./agent-liveness');
const { snapshotIfChanged, restoreNewest, inspectLive } = require('./session-snapshot');
const { qq, paths, ports } = require('../config/identity');

// === 单实例锁 ===
const PID_FILE = path.join(__dirname, 'watch.pid');

function acquireLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      if (isAlive(oldPid)) {
        console.log(`[watch] 已有实例运行 (PID ${oldPid})，本进程退出`);
        process.exit(0);
      }
      console.log(`[watch] 清理僵尸 PID 文件 (${oldPid} 已不存在)`);
    }
  } catch (e) { /* ignore */ }
  fs.writeFileSync(PID_FILE, String(process.pid));
  console.log(`[watch] 单实例锁已获取 (PID ${process.pid})`);
}

function isAlive(pid) {
  try {
    const result = execSync(`tasklist /fi "PID eq ${pid}" /fo csv /nh`, { timeout: 3000, encoding: 'utf8' });
    // 只看 image name 是否 node.exe——`|| result.includes(String(pid))` 会在 PID 被复用（如 node 崩溃后 PID 给了别的进程）
    // 时误判「还活着」，违背「distill 没在跑时返回 false」。tasklist 命中时首列即 "node.exe"，无需再比对 PID 数字。
    return result.includes('node.exe');
  } catch { return false; }
}

function releaseLock() {
  try { if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE); } catch (e) { /* ignore */ }
}

// === 配置 ===
const LOG_DIRS = ['D:/LLBot/bin/llbot/data/logs', 'D:/LLBot/data/logs'];
const MEMORY_DIR = paths.memoryDir;
const CONV_LOG = path.join(MEMORY_DIR, '时间线', 'cyx-conversation-log.md');
const CHECKPOINT = path.join(__dirname, '..', 'logs', 'watch-checkpoint.json');

// === 换本触发（章节断点驱动，spec v0.2） ===
const LOG_ROLL_SOFT = 1 * 1024 * 1024;            // 软上限 1MB：达到后等静默断点
const LOG_ROLL_HARD = 5 * 1024 * 1024;            // 硬上限 5MB：强制换本兜底
const LOG_ROLL_SILENT_MS = 12 * 60 * 60 * 1000;   // 静默断点：12h 无新消息算一章收尾
const ROLL_TRIGGER_FILE = path.join(__dirname, '..', 'logs', 'roll-trigger.txt'); // 手动翻页标记（内容为章节名）
const LZT_QQ = qq.lzt;
const CYX_QQ = qq.cyx;
const DISTILL_SCRIPT = path.join(__dirname, 'distill.js');

// 2026-09-19：所有**会打外网 HTTPS** 的 node 子进程都必须带 --use-system-ca。
//
// 【为什么】本机卡巴斯基（`avp.exe` / AVP21.24）开着「扫描加密连接」，对
//   api.deepseek.com 做 HTTPS 中间人，用它自己的根证书重签。那个根装在
//   **Windows 证书库**里，所以 curl(Schannel)、浏览器、Claude Code 全都不受影响；
//   但 **Node 自带的 fetch 只认内置的 Mozilla CA 列表**，于是只有 Node 报
//   `SELF_SIGNED_CERT_IN_CHAIN`。实测（2026-09-19 22:1x，18 次请求）：
//     · 裸跑 node      → 15/18 失败（★ 间歇，失败耗时 37–102ms，不是超时）
//     · --use-system-ca → 0/18 失败（TLS 通过，拿到 HTTP 401）
//   distill 每 2–3 分钟跑一次 ⇒ 83% 概率挂，正是今晚「触发记忆提炼」刷屏的燃料。
//
// 【为什么不用 NODE_OPTIONS 环境变量】它会被子进程继承 —— watch 拉起 cc-connect
//   时会把 env 一路传给 claude.exe。宁可用**命令行参数**（只作用于这一个进程），
//   也不要在环境里埋一个会传染给 cyx 大脑的开关。
const NODE_SYS_CA = '--use-system-ca';
// 换本（章节滚动）逻辑复用自 roll-log.js，watch 与手动命令共用一套
const { performRoll } = require('./roll-log.js');

// === QQ 小黄脸 face ID → 名称映射（与 filter.js 共用 face-map.json） ===
// 纯表情出站消息落盘时生成占位文本（如 [表情:爱心]），避免整对丢失
const FACE_MAP_PATH = path.join(__dirname, '..', 'proxy', 'face-map.json');
const FACE_MAP = new Map();
try {
  const faceData = JSON.parse(fs.readFileSync(FACE_MAP_PATH, 'utf8'));
  for (const [id, name] of Object.entries(faceData)) {
    if (id.startsWith('_')) continue;
    FACE_MAP.set(id, name);
  }
} catch (e) {
  console.error('[watch] face-map.json 加载失败（纯表情回复将记录为 [表情:id]）:', e.message);
}

// === 新正则（PMHQ 格式兼容） ===
// 入站：昵称可变（koi/Sakura），用 \S+ 匹配
const RE_IN = new RegExp(`\\[收-私\\] \\S+\\(${LZT_QQ}\\)：(.+)`);
// 出站时间戳
const LOG_TS_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}):\d{2}/;

// === Distill 触发阈值 ===
const DISTILL_MIN_EXCHANGES = 3;
const DISTILL_MAX_EXCHANGES = 50;
const DISTILL_IDLE_MINUTES = 30;
const DISTILL_MAX_GAP_HOURS = 2;
// distill 失败退避（2026-09-19）：失败后不再每 tick 重试 —— 2→4→8…分钟，封顶 30。
// 为什么不干脆"失败就不重试"：② 停歇那条**已经**刻意不重试（lastDistill 在触发时就写下去），
// 若 ① 轮数那条也不重试，一次失败后就只剩 ③ 两小时天花板能救 —— 等于把一次网络抖动放大成两小时不提炼。
// 退避保留了自愈，同时把"每 60~75 秒重来一次"的形态掐掉（当晚 ① 在 unDistilled≥50 时是无条件触发的）。
const DISTILL_BACKOFF_BASE_MS = 2 * 60 * 1000;
const DISTILL_BACKOFF_MAX_MS = 30 * 60 * 1000;
// 启动宽限（2026-09-19）：checkpoint 说 distilling、但判活为 false 时，若"刚触发过"就先别复位 ——
// 跨进程重启（老 watch 拉起 distill 后立刻被杀）时 PID 文件可能还没落盘，此刻复位会立刻再拉一个。
const DISTILL_LIVENESS_GRACE_MS = 60 * 1000;

// 当前内存状态（只是缓存，真相在 checkpoint）
let checkpoint = null;     // 从文件加载的 checkpoint 对象
// 最近一条 lzt 消息 { text, time } 持久化在 checkpoint.pendingLzt——
// 无 cyx 回复也能单独落库（不丢最后一句），且 watch 重启后不丢失
let distilling = false;    // 是否有 distill 进程在跑
// 本进程亲手 spawn 的 distill 子进程句柄（2026-09-19）。判活的**权威**来源：
// `distill.pid` 是固定文件名，两个 distill 并排时后写的覆盖先写的、任一个退出又会删它
// ⇒ "PID 文件在不在"随时可能说谎（当晚实证：文件里是 29572，而 43680 也活着）。
let distillChild = null;
// 「正在退避中」这句话只在跨过一次退避点时喊一声，别每 tick 刷屏（内存态：watch 重启后重印一次无妨）
let backoffLoggedAt = null;

// === Checkpoint 操作 ===
function loadCheckpoint() {
  try {
    if (fs.existsSync(CHECKPOINT)) {
      checkpoint = JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'));
    }
  } catch (e) { /* 损坏则重建 */ }
  if (!checkpoint || typeof checkpoint !== 'object') {
    checkpoint = { files: {}, unDistilled: 0, lastDistill: null, distilling: false };
  }
  // 兼容旧格式
  if (!checkpoint.files) checkpoint.files = {};
  if (typeof checkpoint.unDistilled !== 'number') checkpoint.unDistilled = 0;
  if (!checkpoint.lastDistill) checkpoint.lastDistill = null;
  if (typeof checkpoint.distilling !== 'boolean') checkpoint.distilling = false;
  // 换本字段兼容（v0.2）：缺失时回退固定名活动日志
  if (!checkpoint.activeLogPath) checkpoint.activeLogPath = CONV_LOG;
  if (!checkpoint.lastRolledAt) checkpoint.lastRolledAt = null;
  if (typeof checkpoint.rollCount !== 'number') checkpoint.rollCount = 0;
  // 待落库的 lzt 消息（无 cyx 回复时单独写）：兼容旧 checkpoint 无此字段
  if (!checkpoint.pendingLzt || typeof checkpoint.pendingLzt !== 'object') checkpoint.pendingLzt = null;
}

function saveCheckpoint() {
  try {
    // 合并外部换本（roll-log.js 独立进程手动翻页）：磁盘上的 lastRolledAt/rollCount 可能比
    // watch 内存更新（内存不知道外部翻页），写盘前以较新的一方为准，避免旧内存值覆盖。
    try {
      const disk = JSON.parse(fs.readFileSync(CHECKPOINT, 'utf8'));
      if (disk.lastRolledAt && (!checkpoint.lastRolledAt || disk.lastRolledAt > checkpoint.lastRolledAt)) {
        checkpoint.lastRolledAt = disk.lastRolledAt;
      }
      if (typeof disk.rollCount === 'number' && disk.rollCount > (checkpoint.rollCount || 0)) {
        checkpoint.rollCount = disk.rollCount;
      }
      if (disk.activeLogPath && disk.activeLogPath !== checkpoint.activeLogPath && fs.existsSync(disk.activeLogPath)) {
        checkpoint.activeLogPath = disk.activeLogPath;
      }
    } catch (e) { /* 磁盘 checkpoint 读不到/损坏则用内存值 */ }
    const dir = path.dirname(CHECKPOINT);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    atomicWriteSync(CHECKPOINT, JSON.stringify(checkpoint, null, 2));
  } catch (e) {
    console.error('[watch] checkpoint 写入失败:', e.message);
  }
}

// === 日志文件发现与指纹 ===
// 根据 checkpoint 中的文件名 key 解析磁盘完整路径（遍历两个日志目录）
function entryPath(name) {
  for (const dir of LOG_DIRS) {
    try {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) return p;
    } catch {}
  }
  return path.join(LOG_DIRS[0], name);
}

function computeFingerprint(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, 1024, 0);
    fs.closeSync(fd);
    return crypto.createHash('md5').update(buf.slice(0, n)).digest('hex').slice(0, 12);
  } catch { return null; }
}

function findAllLogs() {
  let candidates = [];
  for (const dir of LOG_DIRS) {
    try {
      const files = fs.readdirSync(dir)
        .filter(f => f.startsWith('llbot-') && f.endsWith('.log') && !f.includes('stdout') && !f.includes('webui'))
        .map(f => ({ name: f, path: path.join(dir, f) }));
      candidates = candidates.concat(files);
    } catch (e) { /* 目录不存在 */ }
  }
  candidates.sort((a, b) => a.name.localeCompare(b.name));
  return candidates;
}

// === 行解析（PMHQ 格式） ===
// 转义感知文本片段（正则源码）：匹配"非引号非反斜杠字符，或任意转义序列（\n \r \\ \' 等）"
// simpleRe 与 textRe 共用——以后改转义处理只需改这一处
const ESC_TEXT = String.raw`(?:[^'\\]|\\.)*?`;

function extractOutboundText(line) {
  if (!line.includes('send_private_msg')) return null;

  // 纯文本: message: '...'
  const simpleRe = new RegExp(`message:\\s*'(${ESC_TEXT})'(?:\\s*[,}])`);
  const sm = line.match(simpleRe);
  if (sm) {
    const userMatch = line.match(/user_id:\s*(\d+)/);
    if (userMatch && userMatch[1] === LZT_QQ) {
      return sm[1].replace(/\\'/g, "'").replace(/\\n/g, '\n');
    }
  }

  // 数组: message: [ { type: 'text', data: { text: '...' } }, ... ]
  const arrIdx = line.indexOf('message: [');
  if (arrIdx === -1) return null;
  const userMatch = line.match(/user_id:\s*(\d+)/);
  if (!userMatch || userMatch[1] !== LZT_QQ) return null;

  const parts = [];
  const textRe = new RegExp(`\\{\\s*type:\\s*'text',\\s*data:\\s*\\{\\s*text:\\s*'(${ESC_TEXT})'\\s*\\}\\s*\\}`, 'g');
  let m;
  while ((m = textRe.exec(line)) !== null) {
    parts.push(m[1].replace(/\\'/g, "'").replace(/\\n/g, '\n'));
  }

  // 纯表情/图片/提及回复兜底：无 text 段时把非文本段转成占位文本。
  // 否则 cyx 只回表情（如纯爱心 face 66）时 outText 为 null，parseLine 会丢弃
  // 整对——连对应的 lzt 入站消息也会一起丢失。
  if (parts.length === 0) {
    // 按消息出现顺序遍历所有非文本段（data 内字段均为扁平结构）
    const segRe = /\{\s*type:\s*'(face|image|at)',\s*data:\s*\{[^}]*\}\s*\}/g;
    let seg;
    while ((seg = segRe.exec(line)) !== null) {
      if (seg[1] === 'face') {
        const idMatch = seg[0].match(/id:\s*'(\d+)'/);
        const id = idMatch ? idMatch[1] : '?';
        const name = FACE_MAP.get(id);
        parts.push(name ? `[表情:${name}]` : `[表情:${id}]`);
      } else if (seg[1] === 'image') {
        parts.push('[图片]');
      } else if (seg[1] === 'at') {
        const qqMatch = seg[0].match(/qq:\s*'(\d+)'/);
        parts.push(qqMatch ? `[@${qqMatch[1]}]` : '[@]');
      }
    }
  }

  return parts.length > 0 ? parts.join('') : null;
}

function parseLine(line) {
  const timeMatch = line.match(LOG_TS_RE);
  const logTime = timeMatch ? timeMatch[1] : null;

  // lzt 的消息
  const inMatch = line.match(RE_IN);
  if (inMatch) {
    // 持久化到 checkpoint.pendingLzt——即使无 cyx 回复也能单独落库，watch 重启也不丢
    checkpoint.pendingLzt = { text: inMatch[1].trim(), time: logTime };
    return null;
  }

  // cyx 的回复
  const outText = extractOutboundText(line);
  if (!outText) return null;
  if (!checkpoint.pendingLzt) {
    // 孤儿出站——lzt 消息走了 filter 直通/卡死回投(/replay)等路径，LLBot 日志里没有对应入站。
    // 若按旧逻辑直接丢弃，cyx 的回复凭空消失（记忆断档）。单独记一条 cyx，不编造 lzt 时间。
    // 2026-08-10 修复：/replay 数字 user_id 修复后 cyx 回复进了 s2 并送达 lzt，但 watch 丢了这个孤儿出站。
    return { lzt: null, lztTime: null, cyx: outText, cyxTime: logTime };
  }

  const pair = { lzt: checkpoint.pendingLzt.text, lztTime: checkpoint.pendingLzt.time, cyx: outText, cyxTime: logTime };
  checkpoint.pendingLzt = null;
  return pair;
}

// === 写入记忆（原子追加） ===
// 对话日志的**唯一**落盘口：建目录 → 读现行 → 缺就补日期头 → 原子写。
//   ⚠️ 只许这一处。日期头判据 / 原子写站点各写一份必然漂（本仓被两份 OK_RE 害过一整天），
//   而"第 2 次写同一文件撞 EPERM"那条老坑也正是靠"单一写口"才守得住（见 atomic-write.js）。
function appendEntryToConvLog(entry, now) {
  try {
    if (!fs.existsSync(MEMORY_DIR)) {
      fs.mkdirSync(MEMORY_DIR, { recursive: true });
    }
  } catch (e) {
    console.error('[watch] 无法创建记忆目录:', e.message);
    return false;
  }

  const active = getActiveLogPath();
  // 读现有内容（只读，不修改已写内容）
  let content = '';
  try {
    if (fs.existsSync(active)) content = fs.readFileSync(active, 'utf8');
  } catch (e) { /* 文件不存在则重头写 */ }

  // 日期头用上海时区（与 distill.js 的 todayCN 对齐）——旧 toISOString().slice(0,10) 取 UTC 日期，
  // 凌晨 0-8 点（中国时间）的聊天会被落进前一天的日期头（M2-3）。
  const dateStr = (now || new Date()).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
  const todayHeader = `## ${dateStr}`;
  let newContent = '';
  if (!content.includes(todayHeader)) {
    newContent += `\n\n${todayHeader}\n\n`;
  }
  newContent += entry + '\n';

  atomicWriteSync(active, content + newContent);
  return true;
}

function appendToLog(pair) {
  const now = new Date();

  function tsNow() {
    return `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
  }

  let entry = '';
  // 孤儿出站（lzt: null）：只有 cyx 单条，不编造 lzt 消息
  if (pair.lzt) {
    const lztTs = pair.lztTime || tsNow();
    entry += `[${lztTs}] **lzt**: ${pair.lzt}\n`;
  }
  if (pair.cyx) {
    const cyxTs = pair.cyxTime || tsNow();
    entry += `[${cyxTs}] **cyx**: ${pair.cyx}\n`;
  }

  if (!appendEntryToConvLog(entry, now)) return false;

  checkpoint.unDistilled++;
  const timeStr = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const lztPreview = pair.lzt ? `lzt("${pair.lzt.slice(0, 20)}...")` : '(孤儿出站)';
  const cyxPreview = pair.cyx ? ` → cyx("${pair.cyx.slice(0, 20)}...")` : '';
  console.log(`[watch] ${timeStr} — #${checkpoint.unDistilled} 已追加: ${lztPreview}${cyxPreview}`);

  return true;
}

// === ④「不丢话」的回补：把漏掉的 lzt 消息**按原始时刻**写回对话日志 ===
// 说话人仍是 **lzt** —— 那是他真说过的话，原样补录，不是伪造对话（红线）。
//
// 为什么走对话日志、**不走 filter 的 :3003 inject**：inject 落的是 cc-connect 的 `qq:0` 系统会话
//   （s56），跟 lzt 那条通道（s58）不是同一个 Claude 会话 —— 补到那儿 cyx 根本读不到，
//   反而会把 s56 撑成"用户消息堆积"（2026-09 那次 watch 误报卡死循环就是这么来的）。
// 补进去**不计入 checkpoint.unDistilled** —— 那个计数是"有多少轮对话待提炼"的触发量；
//   回补的这几条本来就会被 distill 读到（它们就是 lzt 的对话），不差这一次提前触发。
//
// ⚠️ 一次原子写：同文件连写两次、第 2 次 rename 必 EPERM（本仓老坑）。
function appendMissedEntries(missed) {
  const now = new Date();
  const p = (n) => String(n).padStart(2, '0');
  // 按**每条被发出来的原始时刻**写回 —— 日志里因此会出现"时间倒着走"的一小段
  //   （回补落在几小时前）；紧随其后的 /replay 会把这几条一起递给他。
  let entry = '';
  for (const m of (missed || [])) {
    const d = new Date(m.sec * 1000);
    entry += `[${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ` +
      `${p(d.getHours())}:${p(d.getMinutes())}] **lzt**: ${m.text}\n`;
  }
  return appendEntryToConvLog(entry, now);
}

// === ④「不丢话」：把掉线窗口里漏掉的 lzt 消息捞回来 ===
// 背景（2026-09-28 ⑤ 受控实测）：QQ 服务端**存着**停机期间的离线消息，但**从不**在重连时推给
//   我们 —— 4 次观测间隔 18s / 2m11s / 3m58s / 4m55s，LLBot 日志里 0 次 `[收-`，而服务端
//   历史一次不落地全在。⇒「存着」那一半能捞（get_friend_msg_history，只读），
//   「不推」那一半只能我们自己补。
//
// 两步，缺一不可（这是 ④ 最关键的一条发现）：
//   A 回补对话日志 —— 按**原始时刻**写回去（appendMissedEntries，一次原子写补上那几行）；
//   B 回放给 cyx  —— **光补日志他不会回**：他是"一直醒着"的，session 里已有自己的上下文，
//      不会中途重读日志（日志只在会话启动时当 L2 常驻加载一次）。只做 A 的话，那几条要等他
//      下次开新会话才被看见，而那个由 reset_on_idle_mins 决定，可能是几小时。
//
// 判据是**水位线**、不是时长：捞的是服务端历史里"比日志中最新一条 lzt 消息还新"的入站。于是
//   - 与故障类型无关（顶号 / 崩溃 / filter 死 / cc-connect 死），一律自愈；
//   - 自限：没漏就什么都不做（watch 每次重启都会走一遍，白跑一轮而已）；
//   - 不会被自己的回放污染：/replay **不经 LLBot**（走 cc-connect 直连），回放出去的消息在
//     服务端历史里根本不存在 —— 演练现场验证过（16:01 那条 cyx 回复在历史里，被回放的两条不在）。
// 拉历史**要重试**（2026-09-28 收口时翻归档日志翻出来的）：
//   登录态刚转绿那几秒，OneBot 的协议客户端还没完全就绪，`get_friend_msg_history` 会直接回
//   `retcode=1200 Direct client not logged in`。实证：归档日志里那次失败就紧跟在一行 `red → green`
//   后面几秒；而**客户端稳定时它秒回**（只读探针实测 1.2s / 50 条，同一晚）。失败**不重试**的代价
//   是 ④ 整个作废：lzt 那几条既不进日志、也不回放，静默丢掉。
//   ⚠️ 这是**押注不是解药**：样本只有一负（16:35 拉失败）一正（20:19 拉成功），窗口多长没人量过。
//     退避 5/15/40s（累计 ~60s，加每轮硬超时最坏 ~75s）——上限是有意的：这段静默期里 cyx 一个字
//     都没说，宁可过了一会儿诚实地说"不知道"，也不要让他沉默几分钟。
//   ⚠️ 别在函数里再写一份退避字面量（本仓"同一判据两份拷贝、只改一份 = 没改"的老病）。
const HISTORY_RETRY_DELAYS_MS = [5000, 15000, 40000];

// === ④ 的两处补（2026-10-02）：失败要留痕、要能自己再试 ===
// 那两个洞都是"漏了以后没人知道、也不会再试"：
//   洞 1 拉历史失败 —— recoverMissed 只挂在「红→绿」和 watch 启动两处，而**下一个转绿可能永远不来**
//     （登录态一直绿着）。今天 16:31 那次四次全挂，是靠 17:20 又被顶号、又造出一次转绿才补上的
//     —— 那是运气，不是设计。
//   洞 2 A 成了、B 没成 —— A（补日志）先做、水位线随即前进；B 那次 /replay 要是没投出去，
//     那几条就永远停在"日志里有、cyx 没见过"，得等他自己开新会话（可能几小时）。
// 补法：两个内存待办，挂在**健康检查那一轮**上（不新开定时器 —— 本仓已有"setInterval 的 async
//   回调会叠起来跑"的坑，多一个定时器就多一处要防的叠）。
//   ⚠️ **重试天生幂等**：水位线只在消息真写进日志时才前进 ⇒ 续试要么捞到新的、要么什么都不做。
//   ⚠️ 待办只在内存里、重启就没了 —— 这是**故意**的：watch 重启本来就会走一遍 firstLook 那支，
//     水位线没动过，同一个窗口重捞一遍即可，用不着把它落盘（落盘反而多一份要跟水位线对账的状态）。
const RECALL_RETRY_MS = 10 * 60 * 1000;      // 拉失败后多久自己再试一次
const RECALL_MAX_ATTEMPTS = 3;               // 含转绿那一次；超了就放弃并喊人
const REPLAY_RETRY_MS = 60 * 1000;           // /replay 没投出去的接下来多久重投
const REPLAY_MAX_ATTEMPTS = 3;

let pendingRecall = null;        // { ms, attempt, nextAt } —— 拉历史失败，等续试
let pendingReplayBatch = null;   // { texts, count, attempt, nextAt } —— 回放没投出去，等重投
let missedRecallBusy = false;    // 同一时刻只许一轮在跑（重叠会把待办互相覆盖掉）

async function fetchHistoryWithRetry(opts) {
  let last = null;
  for (let i = 0; i <= HISTORY_RETRY_DELAYS_MS.length; i++) {
    if (i > 0) {
      console.log(`[watch] 漏话回收：拉服务端历史失败（${last.reason}）→ ${HISTORY_RETRY_DELAYS_MS[i - 1] / 1000}s 后重试（第 ${i}/${HISTORY_RETRY_DELAYS_MS.length} 次）`);
      await new Promise((r) => setTimeout(r, HISTORY_RETRY_DELAYS_MS[i - 1]));
    }
    // 翻页拉（2026-10-02）：一页 50 条装不下的掉线窗口往回多够几页（上限见 HISTORY_MAX_PAGES）。
    //   退避重试**套在整把翻页上**，不是每页各退各的 —— 重试的意义是"登录刚转绿那几秒
    //   OneBot 还没挂上"这个整体状态，逐页退避只会把一次拉取拖成一分钟。
    const h = await fetchHistoryPaged(opts);
    if (h.ok) {
      // 重试成功要留痕：否则"这条注记为什么晚了一分钟"在日志里无从解释（本仓判过"无声 return/无声重试"的罪）。
      if (i > 0) console.log(`[watch] 漏话回收：第 ${i} 次重试拉到了（那几秒的竞态自己好了）`);
      return h;
    }
    last = h;
  }
  return last;
}

async function recoverMissed({ ms, attempt = 1 }) {
  // 新的一轮（转绿那一刻 / watch 启动 / 续试）作废掉**旧的**续试排程：这一轮的水位线更新，
  //   而且 attempt 从这里重新数。⚠️ 必须写在开头 —— 下面失败分支会自己再排一次，
  //   排完再清就等于把自己刚排的那次抹掉（"读到自己刚写的值"这类错本仓出现过）。
  pendingRecall = null;
  // 硬超时在 fetchHistory 里 —— 健康检查每分钟一轮，卡住的连接会一轮压一轮地叠起来。
  const h = await fetchHistoryWithRetry({ userId: Number(qq.lzt), count: HISTORY_COUNT, port: ports.llbot });
  // 拉失败 ⇒ missed **保持 null**（"不知道"），**不许退化成 `[]`** —— 那会被写成"他没发过消息"，
  //   把未知说成已知（旧写法靠一句提前 return 守住同一件事；现在换成"失败分支不碰 missed"，
  //   判据与被判的数据在同一处）。
  let missed = null;
  let truncated = false;
  if (h.ok) {
    // ⚠️ 水位线在**拿到历史之后**才算，日志快照也是**此刻**才读：拉取（现在还要算上重试，最长一分钟）
    //   期间可能有新消息落进日志或 pendingLzt，用拉取前的快照会把刚记下的那条再补一遍（**重复**）。
    //   读 → 算 → 判 → 写之间没有 await（单线程），所以这一段仍是原子的。
    //   （旧写法把这次读放在函数开头 —— 加上重试后那个快照会旧到一分钟，正是同一个洞；2026-09-28 一并收进来。）
    //   pendingLzt 必须一起算：入站**收到但还没等到回复**时并不在日志里（在 checkpoint 里等 flush），
    //   只按日志算水位线会把刚收到的那条判成"漏了"⇒ 回补一次 + 随后 flushPendingLzt 再写一次 = 重复。
    let logText = '';
    try { logText = fs.readFileSync(getActiveLogPath(), 'utf8'); } catch { /* 首次运行还没有日志文件 */ }
    const wm = Math.max(parseLztWatermarkMs(logText), pendingLztMs());
    missed = pickMissed(h.msgs, wm, Number(qq.cyx));
    // 截断 = 「翻到了上限、而手上最老那条仍比水位线新」两个条件**同时**成立。
    //   `h.capped === false` 表示服务端已经被我们翻到底了 ⇒ 没拉到的根本不存在，
    //   不许再说"更早的可能还有"（那是句假安慰，演练里他真照着说过"一条没少"）。
    truncated = h.capped === true && isTruncated(h.msgs, wm, HISTORY_COUNT);
    if (h.degraded) {
      console.log(`[watch] 漏话回收：往回翻页中途失败（${h.degraded}）→ 只用已拉到的 ${h.msgs.length} 条（共 ${h.pages} 页）`);
    }
  } else {
    console.log(`[watch] 漏话回收：拉服务端历史失败（${h.reason}）→ 这次补不了`);
    // 失败要留痕、也要自己排下一次（洞 1）。此前它只 console.log 一行就完了，
    //   而 console 只活在 watch 那个最小化窗口里 —— 关掉就没人知道 ④ 这次没做成。
    scheduleRecallRetry({ ms, attempt, reason: h.reason });
  }

  const hasMissed = !!(missed && missed.length);

  // 没漏就什么都不做 —— 水位线自限（watch 每次重启都会走一遍，白跑一轮而已）。
  if (!hasMissed) return;

  // 两步，缺一不可：
  //   A 回补对话日志（按**原始时刻**写回去）；
  //   B 合并成一条回放给 cyx —— **光补日志他不会回**：他是"一直醒着"的，session 里已有自己的
  //     上下文，不会中途重读日志（日志只在会话启动时当 L2 常驻加载一次）。只做 A 的话，那几条
  //     要等他下次开新会话才被看见，而那个由 reset_on_idle_mins 决定，可能是几小时。
  appendMissedEntries(missed);
  console.log(`[watch] 漏话回收：捞到 ${missed.length} 条（${truncated ? '可能还有更早的' : '已拉全'}）→ 已回补日志，接着投回放`);
  const text = buildReplayText({ downMs: ms, missed, truncated, downText });
  // B 步单独一个**可重试**的出口（洞 2）：A 已经把日志补上、水位线也前进了 ⇒ B 这一投要是失败，
  //   没有任何东西会再捞它们一次（水位线已经越过）。所以交给一个自己会重投的出口。
  await deliverReplay({ text, count: missed.length, attempt: 1 });
}

// 洞 1 的出口：拉历史失败 → 排一次续试；试满就放弃 + **喊人**（喊 ko'i，不是 lzt）。
function scheduleRecallRetry({ ms, attempt, reason }) {
  const now = Date.now();
  const stamp = new Date(now).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  if (attempt >= RECALL_MAX_ATTEMPTS) {
    pendingRecall = null;
    writeHealthLog(`[${stamp}] 🔴 漏话回收：拉服务端历史连续 ${attempt} 次失败（${reason}）→ 放弃自动续试`
      + `（这段窗口里 lzt 要是发过消息，日志里不会有、cyx 也看不到）\n`);
    notifyDesktop('cyx 的漏话没捞回来',
      `拉服务端历史连续 ${attempt} 次失败（${reason}）。掉线那段他要是发过消息，得手动补一次。`);
    return;
  }
  pendingRecall = { ms, attempt: attempt + 1, nextAt: now + RECALL_RETRY_MS };
  writeHealthLog(`[${stamp}] ⚠️ 漏话回收：拉服务端历史失败（${reason}）→ ${Math.round(RECALL_RETRY_MS / 60000)} 分钟后自动续试`
    + `（第 ${attempt}/${RECALL_MAX_ATTEMPTS} 次；此前这一档只进 console，看着像"从来没跑过"）\n`);
}

// 洞 2 的出口：把合并好的回放投给 cyx，投不出去就排队重投。
//   ⚠️ 成败看 filter 的**回执**（不是有没有抛异常 —— postReplay 永不抛，一切失败都归到字符串里）：
//     `delivered` = 已投给 cyx；`queued` = cc-connect 不在、filter 缓存着等重连后投 —— 两种都算交接成功。
//     其余（error / timeout / 空回执）才算没投出去。
//   ⚠️ 判据写成**白名单**：filter 以后加新状态（比如 `throttled`）时，宁可这边多投一次，
//     也不要默认它能到 —— 这条路上"以为送到了"的代价是那几条永远没人再管。
async function deliverReplay({ text, count, attempt = 1 }) {
  // 手上可能还压着上一条没投出去的 —— 并进来一起投：filter 的 pendingReplay 只有**一槽**，
  //   分两次投会把前一条挤掉，而两条都是 cyx 该看见的。
  const texts = (pendingReplayBatch ? pendingReplayBatch.texts : []).concat([text]);
  const total = (pendingReplayBatch ? pendingReplayBatch.count : 0) + count;
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const r = await postReplay(texts.join('\n\n'));
  if (/"status":"(delivered|queued)"/.test(r)) {
    pendingReplayBatch = null;
    console.log(`[watch] 漏话回放 ${total} 条已交出 → ${r}`);
    // 只有**真捞到东西**才写这行：它正是"④ 最近有没有生效"的唯一凭据（成功且没漏时不该留痕）。
    writeHealthLog(`[${now}] ✅ 漏话回收：捞回 ${total} 条并回放给 cyx → ${r}\n`);
    return true;
  }
  if (attempt >= REPLAY_MAX_ATTEMPTS) {
    pendingReplayBatch = null;
    writeHealthLog(`[${now}] 🔴 漏话回收：${total} 条回放投不出去（${r}）→ 放弃重投`
      + `（原文在对话日志里，但 cyx 这次看不到 —— 得等他下次开新会话）\n`);
    notifyDesktop('cyx 的漏话没送到',
      `${total} 条回放投不出去（${r}）。日志里补上了，但 cyx 这次没看见。`);
    return false;
  }
  pendingReplayBatch = { texts, count: total, attempt: attempt + 1, nextAt: Date.now() + REPLAY_RETRY_MS };
  console.log(`[watch] 漏话回放没投出去（${r}）→ ${Math.round(REPLAY_RETRY_MS / 1000)}s 后重投（第 ${attempt}/${REPLAY_MAX_ATTEMPTS} 次）`);
  return false;
}

// 两个待办的续跑，挂在健康检查那一轮（每 HEALTH_CHECK_MS 一次）。**一轮最多动一件**，
//   且同一时刻只许一轮在跑（missedRecallBusy）—— 两件都碰 pendingReplayBatch，并发会互相覆盖。
async function drainMissedRecall() {
  if (missedRecallBusy) return;
  const now = Date.now();
  // 先补投回放（快，≤5s）；它欠着的时候不急着去拉历史 —— 那件最长 ~60s，会把这轮拖长。
  if (pendingReplayBatch && now >= pendingReplayBatch.nextAt) {
    missedRecallBusy = true;
    const p = pendingReplayBatch;
    pendingReplayBatch = null;   // 先摘下来：重投失败会自己再排上（不摘的话下面那次赋值会把它当"上一条"再并一遍）
    try {
      await deliverReplay({ text: p.texts.join('\n\n'), count: p.count, attempt: p.attempt });
    } catch (e) {
      console.log(`[watch] (漏话回放重投异常: ${e.message})`);
    } finally {
      missedRecallBusy = false;
    }
    return;
  }
  if (pendingRecall && now >= pendingRecall.nextAt) {
    missedRecallBusy = true;
    const p = pendingRecall;
    pendingRecall = null;
    // ⚠️ **不 await**：拉历史最长 ~60s（硬超时 5s + 退避），健康检查每分钟一轮、不该被它拖住
    //   —— 与转绿那一刻的处置一致。跑完（无论成败）再放开闸，期间这轮不再重复触发。
    recoverMissed({ ms: p.ms, attempt: p.attempt })
      .catch((e) => console.log(`[watch] (漏话续试异常: ${e.message})`))
      .finally(() => { missedRecallBusy = false; });
  }
}

// pendingLzt 的时刻（epoch ms）。它记的就是分钟精度，与日志同一口径。
function pendingLztMs() {
  const p = checkpoint.pendingLzt;
  if (!p || !p.time) return 0;
  const t = new Date(p.time.replace(' ', 'T')).getTime();
  return Number.isFinite(t) ? t : 0;
}

// 把漏掉的消息**经 filter 的 /replay 投给 cyx**，让他当场真回。
//   ⚠️ user_id 必须是 **number** —— 见 filter.js buildUserMessage 的注释：字符串会被 cc-connect
//     当系统消息路由进 default 会话，回复归 user_id:0 ⇒ filter 丢弃 ⇒ lzt 收不到（2026-08-10 那颗雷）。
//   ⚠️ 投**一条合并**消息、不是 N 条分开投：filter 的 pendingReplay 只有**一个槽位**
//      （cc-connect 不在时缓存待投），分开投会把前面的挤掉；合并投还顺带让时间标记只解释一次。
//   永不抛。cc-connect 不在时 filter 会缓存、重连后投出去（那条老机制本来就是为卡死恢复做的）。
function postReplay(text) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ text, userId: Number(qq.lzt) });
    let req;
    try {
      req = http.request({
        host: '127.0.0.1', port: ports.inject, path: '/replay', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
        timeout: 5000,
      }, (res) => {
        let s = '';
        res.on('data', (c) => { s += c; });
        res.on('end', () => resolve(s.slice(0, 120)));
      });
    } catch (e) { return resolve(`error: ${e.message}`); }
    req.on('timeout', () => { req.destroy(); resolve('timeout'); });
    req.on('error', (e) => resolve(`error: ${e.message}`));
    req.write(body);
    req.end();
  });
}

// === 无回复落库：lzt 消息等不到 cyx 回复时单独落库（不丢最后一句） ===
const PENDING_FLUSH_MS = 3 * 60 * 1000; // 3 分钟无回复即视为"最后一句"

function pendingAgeMs(p) {
  if (!p || !p.time) return null;
  const t = new Date(p.time.replace(' ', 'T')).getTime();
  return Number.isFinite(t) ? Date.now() - t : null;
}

function flushPendingLzt(force) {
  const p = checkpoint.pendingLzt;
  if (!p) return;
  const age = pendingAgeMs(p);
  if (!force && (age === null || age < PENDING_FLUSH_MS)) return;
  const pair = { lzt: p.text, lztTime: p.time, cyx: null, cyxTime: null };
  if (appendToLog(pair)) {
    console.log(`[watch] 无回复的 lzt 消息单独落库: "${p.text.slice(0, 40)}"`);
  }
  checkpoint.pendingLzt = null;
  saveCheckpoint();
}

// === 优雅关机（M2-2）：stop.bat 写 shutdown.flag → watch flush pendingLzt + 干净退出 ===
// 背景：taskkill /f 绕过信号处理，SIGINT/SIGTERM 处理器不会触发。Windows 上对 node 发可捕获信号不可靠，
// 改用标志文件——stop.bat 落标志后等 watch 自己 flush + exit，再 taskkill 兜底（此时 watch 已退出，taskkill 空操作）。
const SHUTDOWN_FLAG = path.join(__dirname, '..', 'logs', 'shutdown.flag');

function checkShutdownFlag() {
  if (!fs.existsSync(SHUTDOWN_FLAG)) return;
  console.log('[watch] 收到优雅关机信号（shutdown.flag），flush pendingLzt 后退出');
  try { fs.unlinkSync(SHUTDOWN_FLAG); } catch (e) { /* ignore */ }
  flushPendingLzt(true);
  // 扫码页是**托在 watch 进程里**的（2026-10-02 常驻）：显式收摊，别指望进程退出时顺带带走。
  //   只影响这一步的整洁（process.exit 之后监听本来也会没）；留着是因为"谁在用 :3099"要有明确交代。
  try { stopQrServe(); } catch (e) { /* ignore */ }
  releaseLock();
  process.exit(0);
}

// === 多文件扫描（checkpoint 驱动） ===
function scan() {
  checkShutdownFlag();
  const logFiles = findAllLogs();
  if (logFiles.length === 0) return;

  let anyNew = false;

  for (const lf of logFiles) {
    // 清理 checkpoint 中已不在磁盘的条目
    const entry = checkpoint.files[lf.name];

    // 惰性重评估：即使标记 done，若文件仍在增长（offset < 实际大小）也要继续读
    if (entry && entry.done) {
      try {
        const stat = fs.statSync(lf.path);
        if (entry.offset < stat.size) {
          console.log(`[watch] done 但文件增长: ${lf.name} (offset ${entry.offset} < size ${stat.size})，重置继续读`);
          entry.done = false;
        }
      } catch { /* 文件不可读，保持 done */ }
    }

    if (entry && entry.done) continue; // 已完成，跳过

    // 指纹检查——同名但内容不同（LLBot 同分钟重启）
    if (entry) {
      const fp = computeFingerprint(lf.path);
      if (fp && entry.fingerprint !== fp) {
        console.log(`[watch] 指纹变化: ${lf.name} (${entry.fingerprint} → ${fp})，从头读`);
        entry.fingerprint = fp;
        entry.offset = 0;
      }
    } else {
      // 新文件
      const fp = computeFingerprint(lf.path);
      if (!fp) continue;
      checkpoint.files[lf.name] = { fingerprint: fp, offset: 0, done: false };
    }

    const current = checkpoint.files[lf.name];
    try {
      const stat = fs.statSync(lf.path);

      // 文件被截断
      if (stat.size < current.offset) {
        console.log(`[watch] 文件截断: ${lf.name} (${current.offset} → ${stat.size})`);
        current.offset = 0;
      }

      if (stat.size <= current.offset) continue;

      // 读取新内容
      const fd = fs.openSync(lf.path, 'r');
      const readLen = stat.size - current.offset;
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, current.offset);
      fs.closeSync(fd);
      current.offset = stat.size;

      const lines = buf.toString('utf8').split('\n');
      for (const line of lines) {
        const pair = parseLine(line);
        if (pair) {
          if (appendToLog(pair)) anyNew = true;
        }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(`[watch] scan error ${lf.name}:`, e.message);
    }
  }

  // 待落库的 lzt 消息也持久化（无回复时下一次 scan 按阈值落库）
  if (anyNew || checkpoint.pendingLzt) saveCheckpoint();

  // 无回复的最后一句：超过阈值单独落库（不丢 lzt 的收尾话）
  flushPendingLzt(false);

  // 换本检查（章节断点驱动，v0.2）
  maybeRoll();

  // 检查 distill 触发
  checkDistill();
}

// 失败退避闸门：true = 现在还不该再触发（上次 distill 失败后还在等）。
// nextDistillAt 由 exit 处理器（非 0 退出）写、成功时清空；损坏/缺失一律当"没在退避"。
function distillBackingOff() {
  const at = checkpoint.nextDistillAt ? new Date(checkpoint.nextDistillAt).getTime() : 0;
  return Number.isFinite(at) && at > Date.now();
}

// 记录一次 distill 失败并算出退避点（2026-09-19）。
// 退避点写进 checkpoint（不是只放内存）：watch 自己被重启也不该立刻重试。
// ⚠️ unDistilled **不归零** —— 攒着没提炼的对话一条都不会丢，这是退避敢做的前提。
function noteDistillFailure(code) {
  const streak = (checkpoint.distillFailStreak || 0) + 1;
  const waitMs = Math.min(DISTILL_BACKOFF_BASE_MS * Math.pow(2, streak - 1), DISTILL_BACKOFF_MAX_MS);
  checkpoint.distillFailStreak = streak;
  checkpoint.nextDistillAt = new Date(Date.now() + waitMs).toISOString();
  console.log(`[watch] ⏸️ 提炼失败（exit ${code}，连续 ${streak} 次）→ ${Math.round(waitMs / 60000)} 分钟后才再试`);
}

// === Distill 触发（五重条件，从 checkpoint 读数） ===
function checkDistill() {
  if (distilling) {
    // 检查 distill 进程是否还在跑
    if (!isDistillRunning()) {
      console.log('[watch] 上一个 distill 进程已结束，重置标记');
      distilling = false;
      checkpoint.distilling = false;
      saveCheckpoint();
    } else {
      return; // 还在跑，不触发新的
    }
  }

  const unDistilled = checkpoint.unDistilled;
  if (unDistilled < DISTILL_MIN_EXCHANGES) return;

  let shouldTrigger = false;
  let reason = '';

  // ① 轮数兜底
  if (unDistilled >= DISTILL_MAX_EXCHANGES) {
    shouldTrigger = true;
    reason = `达到 ${unDistilled} 轮（阈值 ${DISTILL_MAX_EXCHANGES}）`;
  }

  // ② 自然停歇（从对话日志文件时间戳判断）
  // ⚠️ 必须带"这段停歇已经提炼过没有"的判断（2026-09-19 修）：
  //    idleMins 只涨不落，而能让循环停下的只有 distill **成功**（code===0 → unDistilled 归零）。
  //    distill 一失败就 unDistilled 不清零、停歇条件照旧成立 ⇒ **每个 tick 重触发一次**。
  //    实测 2026-09-19 21:56–21:59 三分钟内触发 18 次（起因是 Clash 某节点 TLS 中间人
  //    导致 distill 的 API 调用间歇性 SELF_SIGNED_CERT_IN_CHAIN）。
  //    lastDistill 是**触发时**就写的（见下），所以 distill 失败也算"这段停歇已提炼过"，
  //    失败不会被立刻重试 —— 这是刻意的：比无限重试好，兜底交给 ①轮数 与 ③时间天花板。
  if (!shouldTrigger) {
    const lastMsgTime = getLastMessageTime();
    if (lastMsgTime) {
      const idleMins = (Date.now() - lastMsgTime) / 60000;
      const distilledSince = checkpoint.lastDistill &&
        new Date(checkpoint.lastDistill).getTime() >= lastMsgTime;
      if (idleMins >= DISTILL_IDLE_MINUTES && !distilledSince) {
        shouldTrigger = true;
        reason = `停歇 ${Math.round(idleMins)} 分钟`;
      }
    }
  }

  // ③ 时间天花板
  if (!shouldTrigger && checkpoint.lastDistill) {
    const gapHours = (Date.now() - new Date(checkpoint.lastDistill).getTime()) / 3600000;
    if (gapHours >= DISTILL_MAX_GAP_HOURS) {
      shouldTrigger = true;
      reason = `距上次提炼 ${Math.round(gapHours)} 小时`;
    }
  }

  if (!shouldTrigger) return;

  // 失败退避闸门（2026-09-19）：三档触发**统一**受它管。
  // 典型形态：unDistilled 已 ≥50（① 原先无条件成立），distill 因任何原因失败 → 不退避就是每 tick 一拉。
  // 这里刻意让它**说话**一次：沉默地不工作正是 RC4 冻结八天的形态，但也不能每 tick 刷屏。
  if (distillBackingOff()) {
    if (backoffLoggedAt !== checkpoint.nextDistillAt) {
      backoffLoggedAt = checkpoint.nextDistillAt;
      console.log(`[watch] ⏸️ 提炼失败退避中（连续 ${checkpoint.distillFailStreak || 0} 次），暂不触发：${reason}` +
        `（下次可试 ${new Date(checkpoint.nextDistillAt).toLocaleTimeString('zh-CN')}）`);
    }
    return;
  }

  console.log(`[watch] 🧠 触发记忆提炼 (${reason})`);
  checkpoint.distilling = true;
  checkpoint.lastDistill = new Date().toISOString();
  distilling = true;
  saveCheckpoint();

  // 有未提炼的新对话时强制提炼（distill 有"今日已提炼"检查，不带 --force 可能跳过新对话）
  const distillArgs = [NODE_SYS_CA, DISTILL_SCRIPT];
  if ((checkpoint.unDistilled || 0) > 0) distillArgs.push('--force');
  const child = spawn(process.execPath, distillArgs, {
    stdio: 'inherit',
    cwd: __dirname
  });
  distillChild = child;   // 判活的权威来源（见 isDistillRunning）
  child.on('exit', (code) => {
    console.log(`[watch] 提炼完成 (exit ${code})`);
    if (code !== 0) noteDistillFailure(code);
    if (code === 0) {
      checkpoint.unDistilled = 0;
      checkpoint.distillFailStreak = 0;
      checkpoint.nextDistillAt = null;
      // 只把"已读完"的旧文件标 done；正在增长/未读完的文件保持 false，下次继续读追加内容
      for (const key of Object.keys(checkpoint.files)) {
        const entry = checkpoint.files[key];
        const fp = computeFingerprint(entryPath(key));
        const entryFp = entry ? entry.fingerprint : null;
        const isDone = entry && entry.done;
        // 若文件已读完（offset>=size）才标 done，否则保留未完成状态以便继续追读
        if (isDone) continue; // 已是 done 的保持
        // 这里不自动标 done —— 让 scan() 根据 offset 与文件大小自行判断
        // 旧逻辑误把所有文件标 done 导致活跃文件新增内容不再被读取
      }
      // 修正：重置所有文件的 done 状态，让 scan() 基于 offset 重新判断（活跃文件会继续读）
      for (const key of Object.keys(checkpoint.files)) {
        const entry = checkpoint.files[key];
        if (!entry) continue;
        const fp = computeFingerprint(entryPath(key));
        if (fp && entry.fingerprint === fp) {
          // 文件未被替换——保留 offset，若 offset 落后于文件大小则 done 应为 false
          try {
            const p = entryPath(key);
            const size = fs.statSync(p).size;
            if (entry.offset >= size) {
              entry.done = true; // 确实读完了
            } else {
              entry.done = false; // 文件还在增长，继续读
            }
          } catch { entry.done = true; }
        }
      }
    }
    checkpoint.distilling = false;
    distilling = false;
    saveCheckpoint();
  });
}

// 获取对话日志中最后一条消息的时间戳
function getLastMessageTime() {
  try {
    const active = getActiveLogPath();
    if (!fs.existsSync(active)) return null;
    const content = fs.readFileSync(active, 'utf8');
    const lines = content.split('\n');
    // 从后往前找最近一条带时间戳的行
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\]/);
      if (m) return new Date(m[1]).getTime();
    }
    return null;
  } catch { return null; }
}

// === 换本：章节断点驱动（v0.2） ===
// 活动日志路径：checkpoint.activeLogPath（缺省固定名 CONV_LOG），便于将来改名也跟随
function getActiveLogPath() {
  return (checkpoint && checkpoint.activeLogPath) || CONV_LOG;
}

// 换本触发条件（spec v0.2）：① 手动翻页标记 ② 软上限+静默断点 ③ 硬上限兜底
function maybeRoll() {
  const active = getActiveLogPath();
  let stat = null;
  try { stat = fs.statSync(active); } catch { return; }
  if (!stat || stat.size === 0) return;

  let reason = '';
  let title = null;

  // ① 手动翻页：logs/roll-trigger.txt 存在（内容为章节名）
  if (fs.existsSync(ROLL_TRIGGER_FILE)) {
    try { title = fs.readFileSync(ROLL_TRIGGER_FILE, 'utf8').trim() || null; } catch (e) { /* 读不到就默认标题 */ }
    try { fs.unlinkSync(ROLL_TRIGGER_FILE); } catch (e) { /* 已删 */ }
    reason = '手动翻页';
  } else if (stat.size >= LOG_ROLL_HARD) {
    reason = `硬上限 ${(stat.size / 1024 / 1024).toFixed(1)}MB`;
  } else if (stat.size >= LOG_ROLL_SOFT) {
    const last = getLastMessageTime();
    if (last && (Date.now() - last) >= LOG_ROLL_SILENT_MS) {
      reason = `软上限 ${(stat.size / 1024 / 1024).toFixed(1)}MB + 静默 ≥12h`;
    }
  }

  if (!reason) return;
  console.log(`[watch] 📖 触发换本 (${reason})`);
  const roll = performRoll(title);
  // 修复衔接丢内容 bug：performRoll 只更新磁盘 checkpoint，不同步 watch 内存。
  // 若不立即同步，下一次 saveCheckpoint() 会用旧内存值覆盖磁盘的 lastRolledAt/rollCount，
  // 使 distill "活动文件空→回读刚归档" 的兜底失效。立即同步内存并落盘，消除窗口。
  if (roll) {
    checkpoint.activeLogPath = active;
    checkpoint.lastRolledAt = new Date().toISOString();
    checkpoint.rollCount = roll.count;
    saveCheckpoint();
    spawnCard(roll.archivePath, title); // spec 第 2 步：章节卡后台生成，不阻塞心跳
  }
}

// 后台启动章节卡生成（detached，不阻塞 watch 主循环）
function spawnCard(archivePath, title) {
  try {
    const { spawn } = require('child_process');
    const child = spawn(process.execPath,
      [NODE_SYS_CA, path.join(__dirname, 'chapter-card.js'), '--archive', archivePath, '--title', String(title || '')],
      { detached: true, stdio: 'ignore' });
    child.unref();
    console.log('[watch] 📇 章节卡生成已后台启动');
  } catch (e) {
    console.error('[watch] 章节卡生成启动失败:', e.message);
  }
}

// 检查 distill 进程是否还在运行
// issue 04：PID 文件判活，不再靠「系统里有没有 node 进程」
// 2026-09-19 补一层**更权威**的判据：本进程亲手 spawn 的那个子进程句柄。
//   为什么 PID 文件不够：`distill.pid` 是**固定文件名**，两个 distill 并排时后写的覆盖先写的
//   （当晚实证：文件内容是 29572，而 43680 也活着），任一个退出又会 unlink 它
//   ⇒ 判活会在"其实活着"时返回 false ⇒ 复位标记 ⇒ 再拉一个，两个变三个。
//   句柄不需要手动清空：子进程退出后 exitCode / signalCode 必有一个非 null，自然判否。
function isDistillRunning() {
  if (distillChild && distillChild.exitCode === null && distillChild.signalCode === null) return true;
  return isDistillRunningByPid(isAlive);
}

// === 启动时检查 — 条件④ ===
function checkDistillOnStartup() {
  if (checkpoint.distilling) {
    // 上次可能 crash 了
    if (!isDistillRunning()) {
      // 启动宽限（2026-09-19）：**刚触发过就先别复位**。
      // 实测形态：本进程的 scan 先把 distill 拉起来了（22:57:51），5 秒后启动检查跑到这里，
      // 读到"标记在、判活否"，于是复位标记 → 下一个 tick ① 又触发 → **两个 distill 并排**（43680/29572）。
      // 真死的情况下一轮 tick 就会重新判到（判活仍为否），只晚一分钟，代价远小于多拉一个进程。
      const agoMs = checkpoint.lastDistill ? Date.now() - new Date(checkpoint.lastDistill).getTime() : Infinity;
      if (agoMs < DISTILL_LIVENESS_GRACE_MS) {
        console.log(`[watch] 启动检测：distill 标记在、判活为否，但触发仅 ${Math.round(agoMs / 1000)}s 前` +
          ' —— 先按"仍在跑"处理（PID 文件可能还没落盘），下一轮再判');
        distilling = true;
        return;
      }
      console.log('[watch] 启动检测：上次 distill 标记残留，进程已不在，重置');
      checkpoint.distilling = false;
      distilling = false;
      saveCheckpoint();
    } else {
      console.log('[watch] 启动检测：distill 仍在运行中，等待完成');
      distilling = true;
      return;
    }
  }

  if (checkpoint.unDistilled < DISTILL_MIN_EXCHANGES) return;

  // 距上次提炼 ≥ 30 分钟 且 有未提炼内容
  if (checkpoint.lastDistill) {
    const gapMins = (Date.now() - new Date(checkpoint.lastDistill).getTime()) / 60000;
    if (gapMins < 30) return;
  }

  console.log(`[watch] 启动触发追炼 (${checkpoint.unDistilled} 条未提炼)`);
  checkpoint.distilling = true;
  checkpoint.lastDistill = new Date().toISOString();
  distilling = true;
  saveCheckpoint();

  // 追炼同样强制处理新对话
  const distillArgs = [NODE_SYS_CA, DISTILL_SCRIPT];
  if ((checkpoint.unDistilled || 0) > 0) distillArgs.push('--force');
  const child = spawn(process.execPath, distillArgs, {
    stdio: 'inherit',
    cwd: __dirname
  });
  distillChild = child;   // 判活的权威来源（见 isDistillRunning）
  child.on('exit', (code) => {
    console.log(`[watch] 追炼完成 (exit ${code})`);
    if (code !== 0) noteDistillFailure(code);
    if (code === 0) {
      checkpoint.unDistilled = 0;
      checkpoint.distillFailStreak = 0;
      checkpoint.nextDistillAt = null;
      // 与提炼完成同样的修复：不误标活跃文件为 done
      for (const key of Object.keys(checkpoint.files)) {
        const entry = checkpoint.files[key];
        if (!entry) continue;
        const fp = computeFingerprint(entryPath(key));
        if (fp && entry.fingerprint === fp) {
          try {
            const p = entryPath(key);
            const size = fs.statSync(p).size;
            if (entry.offset >= size) {
              entry.done = true;
            } else {
              entry.done = false;
            }
          } catch { entry.done = true; }
        }
      }
    }
    checkpoint.distilling = false;
    distilling = false;
    saveCheckpoint();
  });
}

// === 健康检查 ===
const HEALTH_LOG = path.join(__dirname, '..', 'logs', 'health.log');
const HEALTH_CHECK_MS = 60 * 1000;
let lastHealthOk = true;
let healthCheckCount = 0;

// ── sign 通路（Clash Verge :7897）—— 2026-09-28 收口，(A)+(B) ─────────────────────
// 为什么它值得一个**常量**、而不是把 7897 散在几处：本文件里它至少有三个用处
//   （探针 / spawn LLBot 的 env / 给人看的文案），写三份字面量必漂移。
//   ⚠️ 仍有**第二份拷贝在 start.bat**（那份给 llbot.js 直跑用），改这里要顺手看一眼那边。
const SIGN_PROXY_PORT = 7897;
const SIGN_PROXY_URL = `http://127.0.0.1:${SIGN_PROXY_PORT}`;
// 喊人节流：状态行（health.log）每次翻转都写，**只有"喊人"这一步**受它约束 —— 代理抖动时不该把人刷爆，
//   但日志必须留住每一次翻转（那才是事后对账的凭据）。60s 一轮的探针，10 分钟足够压住抖动。
const PROXY_ALERT_COOLDOWN = 10 * 60 * 1000;
// 上一次由 healthCheck **报出去**的状态（null = 还没探过）。**只由 healthCheck 写**：
//   restartLLBot 的 (A) 闸门自己现场探一次（判决必须新鲜），若它也写这个变量，
//   翻转检测会被"闸门先探到 down"吃掉 —— healthCheck 那一轮就一条日志都不留。
let lastProxyState = null;
let lastProxyAlertAt = 0;        // 喊人节流（**状态行不节流**：health.log 每次翻转都写）
let signPathBlockedLogged = false;  // (A) 的"放弃重启"每轮故障只留一条痕（见闸门处注释）
// 现场探活。**永不抛**：闸门里"探不到"按"不通"处理是**有意的失败方向** ——
//   宁可这一次不重启（什么也不动），也不要因为一次探测异常去杀一个健康的实例。
async function signProxyAlive() {
  try { return await checkPort(SIGN_PROXY_PORT); } catch { return false; }
}

function checkPort(port) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(3000);
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
    sock.connect(port, '127.0.0.1');
  });
}

// 轮询端口直到就绪或超时（2026-08-23：autoLoginLLBot 确认真登录用）
function waitForPort(port, timeoutMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const timer = setInterval(async () => {
      if (await checkPort(port)) { clearInterval(timer); resolve(true); return; }
      if (Date.now() - start > timeoutMs) { clearInterval(timer); resolve(false); }
    }, 2000);
  });
}

function checkCCConnect() {
  try {
    const result = execSync('tasklist /fi "IMAGENAME eq cc-connect.exe" /fo csv /nh', {
      timeout: 5000, encoding: 'utf8'
    });
    return result.includes('cc-connect.exe');
  } catch { return false; }
}

function checkClaudeCode() {
  try {
    const result = execSync('tasklist /fi "IMAGENAME eq claude.exe" /fo csv /nh', {
      timeout: 5000, encoding: 'utf8'
    });
    return result.includes('claude.exe');
  } catch { return false; }
}

// === 模型配置日志 ===
function logModelConfig() {
  try {
    const ccConfig = fs.readFileSync(paths.ccConfig, 'utf8');
    const modelMatch = ccConfig.match(/model\s*=\s*"([^"]+)"/);
    const ccModel = modelMatch?.[1] || '?';
    const resetMatch = ccConfig.match(/reset_on_idle_mins\s*=\s*(\d+)/);
    const idleMins = resetMatch?.[1] || '?';

    const globalSettings = JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8'));
    const haikuModel = globalSettings.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL || '(not set)';
    const sonnetModel = globalSettings.env?.ANTHROPIC_DEFAULT_SONNET_MODEL || '(not set)';
    const apiTimeout = globalSettings.env?.ANTHROPIC_TIMEOUT || '(not set)';

    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const line = `[${now}] 📋 模型配置: cc模型="${ccModel}" idle=${idleMins}min, Haiku→"${haikuModel}", Sonnet→"${sonnetModel}", timeout=${apiTimeout}ms\n`;
    try {
      const dir = path.dirname(HEALTH_LOG);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(HEALTH_LOG, line);
    } catch {}
    console.log(`[watch] ${line.trim()}`);
  } catch (e) {
    console.error('[watch] 读取模型配置失败:', e.message);
  }
}

// === cc-connect 自动拉起 ===
let lastCCRestartAttempt = 0;
const CC_RESTART_COOLDOWN = 30000;

function restartCCConnect() {
  const now = Date.now();
  if (now - lastCCRestartAttempt < CC_RESTART_COOLDOWN) return false;
  lastCCRestartAttempt = now;

  console.log('[watch] 🔧 尝试拉起 cc-connect...');
  try {
    // 2026-08-23 根治：先杀残留 cc-connect.exe（僵尸实例占着 .config.toml.lock/api.sock 会让新实例起不来）
    try { execSync('taskkill /f /im cc-connect.exe', { timeout: 5000, stdio: 'ignore' }); } catch (e) { /* 本来就没在跑 */ }
    const lockFile = paths.ccConfigLock;
    try { if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile); } catch (e) { /* ignore */ }
    // 2026-08-23 根治：旧实例崩溃会遗留陈旧的 run/api.sock，新实例把它当"已有实例在跑"启动即退出
    // （只清 .config.toml.lock 不够，start.bat 同样已补这条）
    const apiSock = path.join(paths.home, '.cc-connect/run/api.sock');
    try { if (fs.existsSync(apiSock)) fs.unlinkSync(apiSock); } catch (e) { /* ignore */ }

    // 补 deepseek 端点 + token 环境变量（2026-08-15）：cc-connect 内部 sdk/标题生成查询只读环境变量，
    // 而 settings.json（cc-switch 管）只管 claude.exe，故此处显式注入（与 start.bat 的 export-env.js 一致）
    let ccEnv;
    try {
      const gs = JSON.parse(fs.readFileSync(paths.claudeSettings, 'utf8'));
      ccEnv = { ...process.env };
      if (gs.env?.ANTHROPIC_BASE_URL) ccEnv.ANTHROPIC_BASE_URL = gs.env.ANTHROPIC_BASE_URL;
      if (gs.env?.ANTHROPIC_AUTH_TOKEN) ccEnv.ANTHROPIC_AUTH_TOKEN = gs.env.ANTHROPIC_AUTH_TOKEN;
    } catch (e) { /* 读不到就继承现有 env，不阻塞拉起 */ }

    const child = spawn('D:/nodejs/node.exe', [
      'D:/nodejs/node_modules/cc-connect/run.js',
      '-config', paths.ccConfig
    ], { detached: true, stdio: 'ignore', env: ccEnv || process.env });
    child.unref();

    setTimeout(() => {
      if (checkCCConnect()) {
        console.log('[watch] ✅ cc-connect 已拉起并验证存活');
      } else {
        console.log('[watch] ⚠️ cc-connect 进程未检测到（可能启动较慢或失败）');
      }
    }, 3000);

    return true;
  } catch (e) {
    console.error('[watch] ❌ 拉起 cc-connect 失败:', e.message);
    return false;
  }
}

// === health.log 统一写入 + 轮转（M2-1：appendFileSync 无轮转会无限增长，超 1MB 滚动到 .bak） ===
const HEALTH_LOG_MAX_BYTES = 1024 * 1024;
function writeHealthLog(line) {
  try {
    const dir = path.dirname(HEALTH_LOG);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(HEALTH_LOG) && fs.statSync(HEALTH_LOG).size >= HEALTH_LOG_MAX_BYTES) {
      const bak = HEALTH_LOG + '.bak';
      try { fs.unlinkSync(bak); } catch (e) { /* ignore */ }
      fs.renameSync(HEALTH_LOG, bak);
    }
    fs.appendFileSync(HEALTH_LOG, line);
  } catch (e) { /* ignore */ }
}

// === filter 自动重启（M2-1 / 评价书 P1#6：watch.js 能探测 filter 死，补上拉起这步） ===
let lastFilterRestartAttempt = 0;
const FILTER_RESTART_COOLDOWN = 30 * 1000;

// 按端口找 LISTENING 的 PID 并强杀（filter/LLBot 共用；端口是可靠定位器，PID 判活统一）
function killByPort(port) {
  try {
    const result = execSync(`netstat -ano | findstr ":${port}.*LISTENING"`, { timeout: 5000, encoding: 'utf8' });
    const lines = result.trim().split('\n').filter(Boolean);
    for (const ln of lines) {
      const pidMatch = ln.match(/\s+(\d+)\s*$/);
      if (pidMatch) {
        execSync(`taskkill /f /pid ${pidMatch[1]}`, { timeout: 5000, stdio: 'ignore' });
        console.log(`[watch] 已杀 :${port} 进程 (PID ${pidMatch[1]})`);
      }
    }
  } catch (e) { /* 端口已释放或 netstat 未命中 */ }
}

// 杀全部 LLBot 实例（按命令行匹配 llbot.js）。
// 为什么不能只按 :3001 端口：LLBot 退登后 :3001 未监听，killByPort(:3001) 是空操作，
// 旧实例残留 → 每次 sign 过期重启都泄漏一个进程 → 多实例抢 webui 端口（3080→3085），
// quick-login 又写死 3080 打到最早卡死的实例上，登录永远起不来（2026-08-17 事故根因）。
// PowerShell 执行入口（查进程表用，要 stdout）。命令本体与判据都在 llbot-process.js ——
// 那里与 killLLBotAll 共用同一个过滤式，免得「杀」与「查」各自漂移（llbot-login-state 那次的教训）。
function psRun(psCmd) {
  return execSync(`powershell -NoProfile -Command "${psCmd}"`, { timeout: 10000, encoding: 'utf8' });
}

function killLLBotAll() {
  try {
    execSync(`powershell -NoProfile -Command "${PS_KILL_LLBOT}"`, { timeout: 10000, stdio: 'ignore' });
    console.log('[watch] 已杀全部 LLBot 实例（含退登态残留）');
  } catch (e) { /* 无匹配进程/杀进程失败，不影响后续拉起 */ }
}

// 杀 cc-connect + 其 cyx 专用 claude 子进程（filter 重启后 cc-connect 不会自动重连，必须重建桥）
function killCCConnectTree() {
  try {
    // 只杀 cyx 专用 claude（cc-connect 子进程），不杀用户自己的交互会话（同 start.bat/stop.bat）
    const psCmd = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'claude.exe' -and $_.CommandLine -like '*cc-connect-system.md*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
    spawn('powershell', ['-NoProfile', '-Command', psCmd], { stdio: 'ignore' });
  } catch (e) { /* ignore */ }
  try { execSync('taskkill /f /im cc-connect.exe', { timeout: 5000, stdio: 'ignore' }); } catch (e) { /* ignore */ }
}

// 重启 filter.js：杀旧 filter + 杀 cc-connect 树 → 拉起 filter → filter 就绪后拉起 cc-connect。
// 为什么连带 cc-connect：filter 是 cc-connect 的上游服务端，filter 死后 cc-connect（client）不会自动重连，
// 必须重建整个桥（与手工重启 filter 时同理）。
function restartFilter() {
  if (Date.now() - lastFilterRestartAttempt < FILTER_RESTART_COOLDOWN) return false;
  lastFilterRestartAttempt = Date.now();

  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  console.log('[watch] 🔧 === 检测到 filter.js 掉线，自动重启（含 cc-connect 桥重建） ===');

  // 1. 杀旧 filter（:3002） + 2. 杀 cc-connect 树
  killByPort(ports.filter);
  killCCConnectTree();

  // 3. 拉起新 filter（复刻 start.bat：node proxy/filter.js，cwd=项目根）
  try {
    const child = spawn('D:/nodejs/node.exe', ['D:/Claude code/cyx-chat/proxy/filter.js'], {
      detached: true, stdio: 'ignore', cwd: 'D:/Claude code/cyx-chat'
    });
    child.unref();
  } catch (e) {
    console.error('[watch] ❌ 拉起 filter.js 失败:', e.message);
  }

  // 4. 等 filter 就绪（:3002 监听）后再拉起 cc-connect，避免 cc-connect 连不上未就绪的 filter
  setTimeout(() => {
    checkPort(ports.filter).then(alive => {
      if (alive) {
        console.log('[watch] ✅ filter.js 已监听 :3002，拉起 cc-connect...');
        restartCCConnect();
      } else {
        console.log('[watch] ⚠️ filter.js 未监听 :3002（启动可能失败），下一轮健康检查再试');
      }
    });
  }, 3000);

  writeHealthLog(`[${now}] 🔴 filter.js 掉线 → 自动重启（含 cc-connect 桥重建）\n`);
  return true;
}

// === 卡死检测 ===
const CC_SESSIONS_DIR = paths.ccSessions;

// 卡死恢复回投：把未回复的 lzt 消息 POST 到 filter.js :3003/replay，作为真实入站重投给新会话。
// 背景：filter 的 recentInbound 在首次回放后已 splice 清空，恢复后新会话连上时 totalPending=0 → 不回放 → 消息丢。
// 2026-08-10 新增：恢复后显式把最后那条未回复消息回投，cyx 在新会话里收到真实 lzt 消息并回复。
function replayStuckMessage(content) {
  if (!content || typeof content !== 'string') return;
  const clean = content.replace(/^\[\d{4}-\d{2}-\d{2}[^\]]*\]\s*/, '').trim(); // 剥掉 cc-connect 加的时间戳前缀
  if (!clean) return;
  try {
    fetch(`http://127.0.0.1:${ports.inject}/replay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: clean, userId: LZT_QQ }),
    })
      .then(r => r.json())
      .then(j => console.log(`[watch] 卡死恢复回投 /replay → ${j.status}${j.reason ? ' (' + j.reason + ')' : ''}`))
      .catch(e => console.log(`[watch] /replay 调用失败: ${e.message}`));
  } catch (e) {
    console.log(`[watch] /replay 调用异常: ${e.message}`);
  }
}
const STUCK_TIMEOUT_MS = 3 * 60 * 1000;
const STUCK_RESTART_COOLDOWN = 5 * 60 * 1000;
let lastStuckRestart = 0;
let lastSessionId = null;
let lastSessionStart = 0;
// 2026-09-03 死锁熔断：同一消息连续卡死重启达到 STUCK_RESTART_LIMIT 次 → 停止回放，避免无限重触发同一个坏 turn
// 2026-09-19：熔断**同时停止杀进程**（原来只停回放，杀照杀），并且判据改为「先看 transcript 再决定杀不杀」
const STUCK_RESTART_LIMIT = 3;
let stuckRestartKey = null;
let stuckRestartCount = 0;
let lastBreakerKey = null;   // 熔断日志只登一次，别每分钟刷
let lastLivePhase = null;    // "在干活"的日志同理
let loginLoopKey = null;     // 「登录重试循环但无凭据可试」的喊人只喊一次（换 key 才再喊）
let loginHealAt = 0;         // 本轮红档自愈（还原存档+重启）的时刻；**一轮只自愈一次**，0 = 本轮还没试过

// 读取对话日志末尾最新一条真实 lzt 消息（死锁回放时用它，而不是会话台账里卡住的那条旧消息）。
// 2026-09-03：watch 原来直接回放 last.content，常是 lzt 最早那句"好的，查吧"，重触发同一个坏 turn；
// 改为回放最新 lzt 提问，恢复后 cyx 回答的才是 lzt 真正在等的上一句。
function readNewestLztMsg() {
  try {
    if (!fs.existsSync(CONV_LOG)) return null;
    const lines = fs.readFileSync(CONV_LOG, 'utf8').split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/\*\*lzt\*\*\s*:\s*(.+)$/);
      if (m && m[1] && m[1].trim()) return m[1].trim();
    }
  } catch {}
  return null;
}

function checkStuckSession() {
  if (Date.now() - lastStuckRestart < STUCK_RESTART_COOLDOWN) return false;

  try {
    if (!fs.existsSync(CC_SESSIONS_DIR)) return false;

    const files = fs.readdirSync(CC_SESSIONS_DIR)
      .filter(f => f.endsWith('.json'))
      .map(f => path.join(CC_SESSIONS_DIR, f))
      .filter(f => {
        try { return fs.statSync(f).mtimeMs > Date.now() - 10 * 60 * 1000; }
        catch { return false; }
      });

    if (files.length === 0) return false;

    const sessionFile = files.reduce((a, b) =>
      (fs.statSync(a).mtimeMs > fs.statSync(b).mtimeMs) ? a : b
    );
    const data = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));

    const activeId = data.active_session?.[`qq:${LZT_QQ}`];
    if (!activeId) return false;

    const session = data.sessions?.[activeId];
    if (!session?.history?.length) return false;

    if (session.agent_session_id !== lastSessionId) {
      lastSessionId = session.agent_session_id;
      lastSessionStart = Date.now();
      return false;
    }

    const sessionAge = Date.now() - lastSessionStart;
    if (sessionAge < 180 * 1000) return false;

    const last = session.history[session.history.length - 1];
    if (last.role !== 'user') return false;

    const elapsed = Date.now() - new Date(last.timestamp).getTime();
    if (elapsed < STUCK_TIMEOUT_MS) return false;

    // ── 2026-09-19 根治：先问「他到底是不是在干活」，再决定杀不杀 ──────────────
    // 旧判据只有一句「3 分钟没回复 = 死锁」。可一个 turn 经常**就是一整次长工具调用**
    // （当时 cyx 在跑 timeout=600000 的 Word 批量转 PDF），于是合法的 10 分钟被误杀 →
    // 回放 → 同一段转换从头再来 → 再被杀，8 轮空转、`pdf/mid/` 至今是空的。
    // 真实状态就写在 Claude Code 的 transcript 里（最后一条是带 tool_use 的 assistant
    // 就是"工具在飞"），读它，别拿时间猜。判据本体在 agent-liveness.js。
    const live = judgeAgentLiveness({ agentSessionId: session.agent_session_id });
    if (live.alive) {
      // 每分钟写一行会把 health.log 淹掉，只在阶段切换时留痕
      if (live.phase !== lastLivePhase) {
        lastLivePhase = live.phase;
        console.log(`[watch] ⏳ 不判卡死：cyx 在干活（${live.phase} · ${live.detail} · 已 ${Math.round(live.ageMs / 1000)}s / 预算 ${Math.round(live.budgetMs / 1000)}s）`);
      }
      return false;
    }
    lastLivePhase = null;

    const mins = Math.round(elapsed / 60000);
    const preview = String(last.content || '').slice(0, 40);
    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    // 2026-09-03 熔断计数：判断是否同一条消息反复卡死
    const contentKey = String(last.content || '').trim();
    if (contentKey === stuckRestartKey) stuckRestartCount++;
    else { stuckRestartKey = contentKey; stuckRestartCount = 1; }

    // ── 2026-09-19 修：熔断要连「杀」一起停 ──────────────────────────────────
    // 原来熔断判断在杀进程**之后**，所以它只停住了回放，杀照杀不误 ——
    // 实测 20:43→21:10 那几轮里熔断计数从 3 一路涨到 8，cyx 每 5 分钟仍被杀一次。
    // 那是一台空转的绞肉机：cyx 永远起不来、日志每 5 分钟一条，人却看不出坏在哪。
    // 现在熔断即彻底收手：不杀、不回放，只登一次记；等 lzt 的新消息自然驱动
    // （新消息内容不同 → contentKey 变 → 计数归 1 → 自愈恢复）。
    if (stuckRestartCount >= STUCK_RESTART_LIMIT) {
      lastStuckRestart = Date.now(); // 推后下一轮，免得每分钟空转
      if (contentKey !== lastBreakerKey) {
        lastBreakerKey = contentKey;
        console.log(`[watch] ⚠️ 死锁熔断 — "${preview}" 连续 ${stuckRestartCount} 次卡死 → 连杀也停（等 lzt 新消息驱动）`);
        try {
          const dir = path.dirname(HEALTH_LOG);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          fs.appendFileSync(HEALTH_LOG, `[${now}] ⚠️ 死锁熔断 — "${preview}" 连续 ${stuckRestartCount} 次卡死，停止回放**并停止杀进程**（等 lzt 新消息驱动）\n`);
        } catch {}
      }
      return false;
    }

    lastStuckRestart = Date.now();
    console.log(`[watch] 🔴 卡死！最后消息 "${preview}" ${mins}分钟前无回复 → 强制重启`);

    try {
      const snapshot = {
        agent_session_id: session.agent_session_id,
        history_len: session.history.length,
        last_role: last.role,
        last_content_preview: String(last.content || '').slice(0, 100),
        last_timestamp: last.timestamp,
      };
      const dir = path.dirname(HEALTH_LOG);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(HEALTH_LOG, `[${now}] 🔬 Session快照: ${JSON.stringify(snapshot)}\n`);
    } catch {}

    // 只杀 cc-connect 拉起的 cyx claude（子进程），不杀用户自己的交互会话（2026-08-10 精准清理）。
    // 2026-09-19：改成 taskkill /F /T —— 连**整棵进程树**一起杀。
    // 原来只 Stop-Process claude.exe，它底下的 powershell → WINWORD 全成孤儿：
    // 实测积了 8 对、每对烧掉 400~1900 CPU 秒、共约 1.6GB。机器越卡工具越慢、越容易被判卡死
    // ——一个正反馈。孤儿不清干净，判据修好了也白搭。
    // 先问 PID 再逐棵杀（不用管道直接 Stop-Process，那样拿不到 PID、也就没法 /T）。
    try {
      const out = execSync(
        `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'claude.exe' -and $_.CommandLine -like '*cc-connect-system.md*' } | ForEach-Object { $_.ProcessId }"`,
        { encoding: 'utf8', timeout: 10000 }
      );
      const pids = String(out).split(/\s+/).filter(s => /^\d+$/.test(s));
      for (const pid of pids) {
        try { execFileSync('taskkill', ['/F', '/T', '/PID', pid], { timeout: 10000, stdio: 'ignore' }); } catch {}
      }
    } catch {}
    try { execSync('taskkill /f /im cc-connect.exe', { timeout: 5000, stdio: 'ignore' }); } catch {}

    const lockFile = paths.ccConfigLock;
    try { if (fs.existsSync(lockFile)) fs.unlinkSync(lockFile); } catch {}

    try {
      const dir = path.dirname(HEALTH_LOG);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(HEALTH_LOG, `[${now}] 🔴 卡死重启 — "${preview}" ${mins}分钟无回复\n`);
    } catch {}

    setTimeout(() => restartCCConnect(), 2000);
    // 卡死恢复后把"最新一条真实 lzt 消息"回投给 cyx（2026-09-03 修复：不再回放台账里卡住的那条旧消息）。
    // readNewestLztMsg() 从对话日志取最新 lzt 提问；取不到则回退到台账 last.content。
    // 注：熔断分支已在杀进程**之前**返回（2026-09-19），走到这里的必然还没熔断，只需回放。
    const newestLzt = readNewestLztMsg();
    const replayContent = newestLzt || (typeof last.content === 'string' ? last.content : null);
    if (replayContent) {
      setTimeout(() => replayStuckMessage(replayContent), 8000);
    }
    return true;
  } catch (e) { return false; }
}

// === Sign 过期检测与 LLBot 自动重启 ===
const SIGN_CHECK_COOLDOWN = 15 * 60 * 1000;
const SIGN_LOG_SCAN_BYTES = 128 * 1024;
const SIGN_ERROR_WINDOW_MS = 5 * 60 * 1000;
let lastSignRestart = 0;

// ── process-gone 专属短冷却（2026-09-19 深夜，实证补） ────────────────────────────
// 症状：`restartLLBot` 的**第一行**是 `if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return;`
//   —— 冷却闸门对**所有 reason** 生效，`process-gone` 也不例外。
// 实证：23:33:17 一次 `-10003` 重启把 lastSignRestart 设成 23:33:17（解禁 23:48:17）；
//   23:39:18 杀掉 llbot 进程后，23:40 / 23:41 两轮 `restartLLBot('process-gone')`
//   **全被那一行无声吃掉**（直接 return，一行日志都不写）⇒ 现场零证据，事后只能靠推算。
// 为什么必须拆开：15 分钟这道额度是给「登录反复失败」用的 —— 那种情况**进程还活着**，
//   重启只是白费；而「进程整个不在」是**零服务**（QQ 通路全断），等 15 分钟纯属白等。
//   这是把两条不同的病用了同一个闸门，属判据错配。
// 为什么不是"完全不设防"：单次重启要阻塞 healthCheck 约 63 秒（kill + 3s + 最多 20×3s autoLogin），
//   而 `setInterval(healthCheck, HEALTH_CHECK_MS)` 的回调是 async ⇒ 长于间隔就会**叠起来跑**。
//   所以给一个 > 心跳间隔的额度：崩溃循环下最多每 3 分钟拉一次，一次性死亡仍能在一个 tick 内恢复。
const PROCESS_GONE_COOLDOWN = 3 * 60 * 1000;
let lastProcessGoneRestart = 0;

const SIGN_ERROR_PATTERNS = [
  /\[E\] sign \[Sign\/error\]/,
  /\[SignToken\] acquire failed/,
  /Saved session expired.*sign failed/,
];

// 2026-09-04 加固：LLBot 登出后卡在"重新登录"循环（反复打 sign 未初始化 / 获取登录二维码失败 /
// sign failed for wtlogin），这些不匹配上面的 sign 过期 pattern——靠 quick-login 清不掉，
// 必须整进程重启。正常启动暖机也会零星打 1-3 条，故用数量阈值区分：窗口内 ≥SIGN_WEDGE_THRESHOLD 条才算真卡死。
const SIGN_WEDGE_PATTERNS = [
  /sign 未初始化/,
  /获取登录二维码失败/,
  /sign failed for wtlogin/,
];
const SIGN_WEDGE_THRESHOLD = 5;
const SIGN_WEDGE_WINDOW_MS = 5 * 60 * 1000;

// 2026-09-12 白重启修复：光数「5 分钟内 ≥5 条噪声」分不出**真卡死**和**sign 初始化慢**。
//   当天 08:08:31~08:09:13 那 42 秒里 api-auth.luckylillia.com 的 TLS 连续失败
//   （`tls handshake eof` / `peer closed connection without sending TLS close_notify`），
//   LLBot 每秒刷一对「sign 未初始化 / 获取登录二维码失败」共 50+ 条 → 数够了 → 08:09:37
//   杀掉重启；可 08:09:13 一条 `[SignToken] acquired` 就已经自愈（会话本来就恢复成功），
//   **白杀了一个健康进程**。09-11 那条笔记预言过要补这个门限，今天正是那一天。
//   判据：噪声之后若已有「登录路走通」的进展，说明它自己走出来了 → 不重启。
//   ⚠️ 只认**登录路上**的成功信号（sign 拿到 token / 登录成功）——`OneBot WS server started`
//   与 `meta_event` **不能用**：09-12 被顶号事故实证，协议层会话已死时适配器照样起、
//   meta_event 照推，拿它们当"进展"会把真故障一起压掉。
//   写法与 llbot-login-state.js「只数最后一条 Login successful **之后**的重试」同源：
//   不看历史累积了多少条，看**此刻还在不在里面**。
const SIGN_PROGRESS_PATTERNS = [
  /\[SignToken\] acquired/,
  /Login successful!/,
];

function getRecentLogs(count) {
  let candidates = [];
  for (const dir of LOG_DIRS) {
    try {
      const files = fs.readdirSync(dir)
        .filter(f => f.startsWith('llbot-') && f.endsWith('.log'))
        .map(f => ({ name: f, path: path.join(dir, f), stat: fs.statSync(path.join(dir, f)) }));
      candidates = candidates.concat(files);
    } catch (e) { /* ignore */ }
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return candidates.slice(0, count);
}

function checkSignExpiry() {
  if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return false;

  const recentLogs = getRecentLogs(3);
  if (recentLogs.length === 0) return false;

  const now = Date.now();
  let wedgeCount = 0;
  let lastWedgeT = 0;      // 最后一条 sign 噪声的时刻
  let lastProgressT = 0;   // 最后一条「登录路走通」的时刻（见 SIGN_PROGRESS_PATTERNS）

  // 2026-09-11：sign 报错只认「当前这个 LLBot 进程」写下的。getRecentLogs(3) 会连**已被替换掉的**
  //   旧进程日志一并扫进来——那上面的报错多半早已被消费并恢复，拿它判定会重复触发一次重启。
  //   实证：22:01:18 那行 [E] sign 报错触发了 22:01:36 的重启；22:04:19 新起的 watch.js 又从
  //   21-57-36.log（属 22:01:41 就被杀掉的进程）扫到同一行，距今 3 分 01 秒 < 5 分钟窗口 → 白重启一次。
  //   门限 = 最新那份日志的 birthtime（实测 NTFS 上可用，且 == 文件名里的进程启动时刻）。
  const llbotStartMs = recentLogs[0].stat.birthtimeMs || 0;

  for (const logEntry of recentLogs) {
    try {
      if (logEntry.stat.size < 1024) continue;

      const fd = fs.openSync(logEntry.path, 'r');
      const readSize = Math.min(logEntry.stat.size, SIGN_LOG_SCAN_BYTES);
      const buf = Buffer.alloc(readSize);
      fs.readSync(fd, buf, 0, readSize, logEntry.stat.size - readSize);
      fs.closeSync(fd);

      const recent = buf.toString('utf8');
      const lines = recent.split('\n');

      for (const pattern of SIGN_ERROR_PATTERNS) {
        for (const line of lines) {
          if (pattern.test(line)) {
            const timeMatch = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
            if (timeMatch) {
              const logTime = new Date(timeMatch[1]).getTime();
              // logTime >= llbotStartMs：丢掉上一个 LLBot 进程留下的历史报错（见上方注释）。
              // birthtimeMs 取不到时退化为 0 = 不做门限，绝不会误吞当前进程的证据。
              if (now - logTime < SIGN_ERROR_WINDOW_MS && logTime >= llbotStartMs) {
                console.log(`[watch] 🔴 检测到 sign 过期: ${line.trim().slice(0, 130)}`);
                return true;
              }
            }
          }
        }
      }

      // 2026-09-04 加固：登出循环计数，卡死登出也能触发整进程重启（quick-login 清不掉）
      for (const line of lines) {
        const timeMatch = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
        if (!timeMatch) continue;
        const logTime = new Date(timeMatch[1]).getTime();
        // 与上面 SIGN_ERROR 同一道门限：别吃已被替换掉的旧进程写下的噪声（2026-09-11）。
        if (logTime < llbotStartMs) continue;
        // 未来的行不算：生产里恒成立，但（a）NTP 把时钟往回拨一次，已写下的行会全成"未来"而被计入 →
        // 假告警；（b）回看历史时刻做回归测试时，那一刻**之后**才写的行会被算进来 → 假阴性。
        if (logTime > now) continue;
        if (now - logTime > SIGN_WEDGE_WINDOW_MS) continue;

        if (SIGN_PROGRESS_PATTERNS.some(p => p.test(line))) {
          lastProgressT = Math.max(lastProgressT, logTime);
          continue;
        }
        for (const wp of SIGN_WEDGE_PATTERNS) {
          if (wp.test(line)) { wedgeCount++; lastWedgeT = Math.max(lastWedgeT, logTime); break; }
        }
      }
    } catch (e) { /* 文件被轮转/锁 */ }
  }

  if (wedgeCount >= SIGN_WEDGE_THRESHOLD) {
    // 「最后一条噪声之后已有进展」= 已经自己走出来了（2026-09-12 白重启，见 SIGN_PROGRESS_PATTERNS）。
    if (lastProgressT > lastWedgeT) {
      // 同 checkDeadSession 的自愈行：这一支也不更新 lastSignRestart ⇒ 冷却对它无效，会每分钟重复。
      // 键取两个时间戳（不是 wedgeCount）：噪声停了就恒定 ⇒ 只写一行；之后又有新噪声/新进展 ⇒ 键变 ⇒ 再写。
      if (signWedgeHealOnce(`${lastWedgeT}|${lastProgressT}`)) {
        console.log(`[watch] ⏳ LLBot 启动暖机噪声 ${wedgeCount} 条，但最后一次 sign 报错之后已自愈 — 不重启`);
      }
      return false;
    }
    console.log(`[watch] 🔴 检测到 LLBot 卡在登出循环 (${wedgeCount} 条，最后一条 ${new Date(lastWedgeT).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}) — 触发整进程重启`);
    return true;
  }

  return false;
}

// === 死会话检测（2026-09-10；判据 2026-09-13 外置到 dead-session-detect.js）===
// QQ 服务端作废本地会话（qq-session-<uin>.json）时，LLBot 每次启动都拿它去 restore，被回
//   retCode=-10003「身份验证失败，请你重新登录」→ 掉进 QR 分支，一直重出二维码等人扫。
// 区别于 sign 过期 / 登出循环：**quick-login 无源可恢复，只能人工扫码**，重启一百次也没用。
// 处置：把死会话改名 .dead-<日期>（保留不删，可回滚）→ llbot 下次启动直走干净 QR。
//
// 判据（阈值/进程门/三条同现/无时间窗口的理由）全在 dead-session-detect.js —— 那里也是回归测试
//   require 的那一份。这里只管「拿到判定 → 该喊的喊 → 改名 → 交给调用方重启」。
// ⚠️ 2026-09-13 两处旧洞（都在判据里，已随之修掉）：
//   ① 阈值 3 —— LLBot 每次启动只写一条 -10003，得等被重启三次才凑够，实测迟 ~27 分钟才触发；
//   ② 没有「只看当前 LLBot 进程」的门 —— 旧进程的报错会被重复消费。
// 这里新增的一件：**命中时弹桌面气泡**。以前这条路径是哑的（只有 console + health.log），
//   于是"会话被作废、正等着人扫码"全靠人自己发现 cyx 不回消息才暴露 —— 而它恰恰是自动恢复
//   不了的一类，最该第一时间喊人。气泡与登录态告警共用 30 分钟节流（见 alertNeedScan）。
// 历史：2026-08-25 首次踩到（人工改名修复）、09-10 复发（间隔约 2~4 周）故自动化、09-13 三次踩到。
let lastDeadSessionHandledAt = 0;
// 「已证伪」态（2026-09-20 新增）：本轮红档已确认"会话被服务端作废、只剩人工扫码一条路"。
// 置位后**冻结一切自动重启**，直到登录成功（复位点在 healthCheck 的 loginKey==='green' 处）。
// 为什么不落盘：与 sessionStuckSince 同理 —— 宁可 watch 重启后多判一次，也不引入一个会写坏的状态文件。
let deadSessionProven = false;
let deadSessionProvenAt = 0;
// 「卡死兜底冻结」（2026-09-27 新增）：与 deadSessionProven **并列**的第二面冻结旗，判据完全不同。
//   来源 = checkSessionStuck 的 30 分钟判决（会话文件在 + sign 通路干净 + 就是登不上）。
//   事故：那条判决**每次都判对了**（09-20 两次 / 09-25 / 09-26 / 09-27 04:58，共 5 次），
//   却**只弹了个气泡、什么都没停** —— 与此同时 checkDeadSession 的 -10003 那一档因为"可能只是签名
//   没签上"照旧每 15 分钟重启一次，把正跑去扫码的人手里的码一换再换（health.log 实证：判决之后
//   06:10 / 06:25 / … / 07:40 重启照跑）。**喊话与重启循环各跑各的**，正是 09-20 空转 5.5 小时的形态。
//   判据本身够硬：它的前提"sign 通路干净"恰好排除了 -10003 三种来源里最难分的那一支（签名没签上）。
// 为什么**不复用** deadSessionProven：两面旗的证据不同源（一个靠 [Kick] 晚于最后一次登录成功，
//   一个靠"sign 干净却连续 30 分钟登不上"）、给气泡的说明也不同。共用一面旗会让"冻结的依据"与
//   "喊人的文案"脱钩 —— 本仓为这种漂移栽过（陈旧 kick / 两份 OK_RE 各一次），宁可多一个变量。
// 为什么不落盘：与 deadSessionProven / sessionStuckSince 同理 —— 宁可 watch 重启后多判一次，
//   也不引入一个会写坏的状态文件。
let sessionStuckProven = false;
let sessionStuckProvenAt = 0;
// 「自愈」那两行 console 的去重器（2026-09-20 补）—— 一个日志点一个独立实例。
//   为什么需要：这两支都**不更新各自的冷却变量**（没动作就不该占用冷却额度 —— 见
//   checkDeadSession 里"先于 lastDeadSessionHandledAt 返回"那条注释），于是冷却对它们无效，
//   每 1 分钟的健康检查都会走完整扫描、把**逐字相同的一行**重复打一遍
//   （实测 `logs/watch-run.out.log`：6 行内容完全一致）。
//   键与"为什么不用手工复位的布尔旗标"见 log-once.js 文件头；判据**每次照跑**，去重的只是日志。
const deadSessionHealOnce = makeLogOnce();
const signWedgeHealOnce = makeLogOnce();

// 2026-09-17 加固：**sign 网络错误不改名会话文件**。
//   09-16 22:56 与 09-17 00:29 两次 restore 的失败原因都是 `tls handshake eof`（sign 服务握手被切断），
//   会话根本没被送去验证就断了；00:39 那次真送达、拿回 -10003，watch 随即改名 .dead-20260916。
//   同一 machine_id（bdef2bfc）下 09-12~09-16 已连积 5 个 .dead —— 也就是说"死会话"里混着
//   **网络抖动误杀**的可用会话，而改名是单向的（改名后 quick-login 直接没了源，只能人工扫码）。
//   判据：此刻只要进程里出现过 sign 网络错误，就**只重启、改名留到网络干净之后**。
//   宽严不对称是有意的——漏判的代价是晚 15 分钟处理真死会话（不丢数据），误判的代价是一次人工扫码。
// 返回 {reason, note, at} = 命中；{reason, noRestart:true} = 已证伪（调用方**不许重启**）；false = 未命中
//
// ── 2026-09-20：第三档「已证伪」───────────────────────────────────────────────
// 事故：00:42:21 `[Kick] code=1001 异地登录顶号` → 服务端作废会话。此后 LLBot **同一个进程**每 5 秒
//   拿死会话 restore 一次、被回 -10003（15 分钟 130+ 条）。而本函数一律按"有歧义"处置 → 每 15 分钟
//   重启一次，**空转 5.5 小时**；05:01 卡死兜底其实已经正确喊过"需人工扫码"，但**喊话与重启循环互不影响**
//   —— 喊归喊，重启照跑。而重启在这一档**纯有害**：必然失败，且每次都把正在扫的那张码换掉。
//   ★ 2026-09-27 收口：卡死兜底那一档**已接上冻结**（见 sessionStuckProven）—— 它现在会真的停下来
//     并把可扫的码递到人手里。上面这段记的是"喊话与动作各跑各的"这个**形态**（同类事故还会再来），
//     不是它的现状；读到这里别以为判决仍然只弹气泡。
// 判据与理由见 dead-session-detect.js 的 classifyDeadSession（[Kick] 晚于最后一次登录成功 ⇒ 已证伪）。
function checkDeadSession(kick, kickAny) {
  // 已证伪态一旦置位就一直维持（连扫都不必扫）——它只有一个解除条件：登录成功。
  // ⚠️ 这一句必须在**冷却之前**：否则冷却窗一开，本函数返回 false，healthCheck 就会往下走到
  //   `login-loop` 那一支，而那一支是**会重启的**（canTry）—— 冻结就被绕过去了。
  if (deadSessionProven) return { reason: 'dead-session-proven', noRestart: true, at: deadSessionProvenAt };
  // 卡死兜底那一面旗同理（2026-09-27）——**同样必须在冷却之前**，理由逐字相同：冷却窗一开本函数返回
  //   false，healthCheck 就继续往下走到会重启的 `login-loop` 那一支，冻结被绕过去。
  if (sessionStuckProven) return { reason: 'session-stuck-proven', noRestart: true, at: sessionStuckProvenAt };

  // 冷却按 kick 分流：有 [Kick] 说明这一档**可能已经成立**，要尽快定性，不受 15 分钟约束；
  //   没有 kick 时维持原节奏（否则每分钟白读 ~1.5MB 日志，而那一档绝大多数时候不会命中）。
  const kickAt = (kick && kick.t) || 0;
  if (!kickAt && Date.now() - lastDeadSessionHandledAt < SIGN_CHECK_COOLDOWN) return false;

  const r = scanDeadSession();
  if (!r.dead) return false;

  // 陈旧证据：命中之后**又登录成功过** ⇒ 这段会话已经自愈，别拿旧账重启（2026-09-19 实测补）。
  // 当晚现场：watch 起来读到 22:54:37 那条 -10003（当时会话确实是坏的），
  // 却不知道 22:55:49 已扫码登录成功、22:57:5x 免扫码恢复也成功了 —— 于是把刚恢复好的 LLBot 又重启一次。
  // 判据落在**最后一条**命中上（不是最早那条）：命中 → 恢复 → 再命中 是真死，拿最早的比会误判成"已恢复"。
  // ⚠️ 这里**先于** lastDeadSessionHandledAt 返回：没动作就不该占用 15 分钟冷却额度，
  //    否则紧接着来的真死会话会因为"刚处理过"被静默吞掉。
  // ⚠️ 这里**不用** okAny（深挖捞到的登录成功），不是漏写：本子句问的是"**这个进程**里命中之后
  //   又登录成功过吗"，而 r.lastHitAt 是进程门内的（≥ 当前进程 birthtime）；深挖区的 OK 按定义
  //   来自更早的进程 ⇒ 恒早于 r.lastHitAt，放进来也永远不会翻转这个比较。语义上也不该放：
  //   上一个进程恢复过，证明不了"当前这串 -10003 之后自愈了"。
  if (r.lastOkAt > r.lastHitAt) {
    const fmt = (ms) => new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    // 只在**状态变化**时写（键 = 本判据的两个输入，见 log-once.js）。
    // 判据本身每一次都照跑 —— 去重的是**日志**，不是判定。
    if (deadSessionHealOnce(`${r.lastHitAt}|${r.lastOkAt}`)) {
      console.log(`[watch] ✅ -10003 命中（最后一条 ${fmt(r.lastHitAt)}）之后已登录成功（${fmt(r.lastOkAt)}）` +
        ' —— 会话已自愈，不重启');
    }
    return false;
  }

  // ── 已证伪：会话被服务端作废，重启无用 ⇒ 冻结重启 + 把可扫的码备好 + 喊人一次 ──
  // 判定依据在 classifyDeadSession（[Kick] 晚于最后一次登录成功）。
  // ⚠️ 判定用的是 **kickAny**（跨进程回看），文案用的是 `kickAny || kick` —— 必须跟判定一致，
  //   否则会出现"凭一条 kick 冻结了、气泡里却写 [Kick] 或写着另一条"的自相矛盾。
  //   为什么不用 kick：kick 只在**当前进程**内可见，而"被顶号"恰恰是 watch 自己会去重启的那一档
  //   ⇒ kick 后只要重启过一次，kick 就没了、这里会退回 suspect 重启循环（09-20 空转 5.5 小时的真因）。
  let kickForVerdict = kickAny || kick;
  // ── 有界深挖（2026-09-20，lzt 批「kick 跨进程回看的缺口补」）────────────────────
  // 触发条件 = **当前进程没有 kick**（`kickAt` 为 0）—— 不是"手里一条 kick 都没有"。
  //   ⚠️ 这个区别是 2026-09-20 当天在**真实状态**上才看出来的，我第一版写的就是后者（错的）：
  //   线上此刻的 kickAny（07:07:37）来自 **rank 2**，而 rank 2 里那条"否证它的 `Online registered!`"
  //   对 `lastOkAt` **同样不可见**（lastOkAt 是进程门内的，只认当前进程写的）。
  //   ⇒ 按"一条都没有"开闸，这一档根本不会去深挖 ⇒ 陈旧 kick 照样误判 proven。
  //   正确口径：**kick 只要不是当前进程写的，它的否证证据就必须同深**（见 classifyDeadSession）。
  //   另一半：`kickAt ≠ 0` 时深浅窗**同门**（kick 与 lastOkAt 都要求 ≥ 当前进程 birthtime）
  //   ⇒ 任何晚于该 kick 的 OK 必然也在门内、看得见 ⇒ 挖了没有额外信息，故这一支不付费。
  // 位置讲究：放在**冷却门之后**，所以最坏约每 15 分钟深挖一次；健康时一次都不做
  //   （健康时 r.dead=false，早就 return 了）。
  // ⚠️ 拿到 kick 的同时**必须**拿走 okAny —— 只挖 kick 不挖 OK，会把"陈旧 kick 活得比否证久"
  //   这个不对称**挖得更深**、更容易误判 proven（那是"冻结 + 喊人扫码"的代价，白付一次人工扫码）。
  let okAny = 0;
  if (!kickAt) {
    const deep = scanLoginLoop({ kickDeepFiles: KICK_DEEP_FILES });
    if (!kickForVerdict) kickForVerdict = deep.kickAny || null;   // 浅窗 3 份一条都没有 ⇒ 用深挖的
    okAny = deep.okAny || 0;
    const fmtD = (ms) => new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    console.log(`[watch] 🔎 深挖 ${KICK_DEEP_FILES} 份日志：kick=` +
      (kickForVerdict ? `${kickForVerdict.code}@${fmtD(kickForVerdict.t)}` : '（无）') +
      ` · 同深度最新一次登录成功=${okAny ? fmtD(okAny) : '（无）'}`);
  }
  if (classifyDeadSession(r, kickForVerdict, okAny) === 'proven') {
    deadSessionProven = true;
    deadSessionProvenAt = Date.now();
    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const at = new Date(r.hitAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    // 这条 kick 是不是**上一个 LLBot 进程**写下的？是的话要说明白 —— 否则人看到"已被顶号"
    //   会以为刚刚才发生，而实际可能是昨晚关机前那一下（重启过 ⇒ 这条来自历史进程）。
    // ⚠️ 用 kickForVerdict、**不要**用 kickAny —— kick 可能来自上面的深挖（那时 kickAny 是 null），
    //   写成 kickAny 会让"冻结的依据"与"气泡里的说明"脱钩（正是下面那条注释警告的自相矛盾）。
    const kickIsOld = !kickAt && !!(kickForVerdict && kickForVerdict.t);
    const kickIsDeep = kickIsOld && !(kickAny && kickAny.t);   // 连浅窗回看都没有 ⇒ 是深挖捞出来的
    const kickWhen = kickForVerdict
      ? new Date(kickForVerdict.t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
      : '';
    const kickText = kickForVerdict
      ? `[Kick] code=${kickForVerdict.code}${kickForVerdict.reason ? `（${kickForVerdict.reason}）` : ''}` +
        (kickIsOld ? `（${kickWhen}，上一个 LLBot 进程${kickIsDeep ? '，深挖所得' : ''}）` : '')
      : '[Kick]';
    // 顺手把扫码页拉起来：整晚最难的一步就是"码扫不动/不知道去哪拿码"，这里把它变成点一个链接。
    // 起不来（端口占用等）不影响主流程 —— startQrServe 内部只记一行 console。
    const qr = startScanPage();
    console.log(`[watch] 🔴 会话已被服务端作废（${kickText}，-10003 ${r.hits} 条，最早 ${at}）` +
      `—— 重启必然失败且会换掉正在扫的码，**冻结自动重启**；扫码页 ${qr.url}`);
    writeHealthLog(`[${now}] 🔴 会话已被顶号作废（${kickText}，-10003 ${r.hits} 条）→ **已冻结自动重启**` +
      `（重启只会把正在扫的码换掉），等人工扫码：${qr.url}\n`);
    alertNeedScan(`cyx 被异地登录顶号，会话已作废（${kickText}）—— 重启无用，已停止无效重试`);
    return { reason: 'dead-session-proven', noRestart: true, at: r.hitAt };
  }

  lastDeadSessionHandledAt = Date.now();
  const at = new Date(r.hitAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  // 先看当前进程有没有 sign 网络错误：有 → 会话未必真死，别动它
  const net = scanSignNetworkError();
  if (net.netErr) {
    const netAt = new Date(net.lastAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    console.log(`[watch] ⚠️ 检测到 -10003（最早 ${at}），但当前进程有 ${net.hits} 条 sign 网络错误（最后 ${netAt}）` +
      ' — 会话未证伪，**不改名**，重启后让 LLBot 重试握手');
    writeHealthLog(`[${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}] ⚠️ 会话判死被拦下：` +
      `sign 网络错误在先（${netAt} · ${net.hits} 条），会话文件未改名，重启重试\n`);
    return { reason: 'sign-network', note: '会话文件未改名（sign 网络错误在先）', at: r.hitAt };
  }

  // ── 2026-09-19：**取消自动改名隔离**（推翻 09-10 引入、09-17 加固过的那条 quarantineSession）──
  //
  // 第一性原理：会话文件 qq-session-<uin>.json 是「重启免扫码」的**唯一**凭据，而改名是**单向**的
  //   —— 改完 quick-login 就没了源，除了人工扫码没有第二条路回来。
  //
  // 而判死所依据的 -10003 **本身有歧义**：它同时是
  //   (a) 会话真被服务端作废，和
  //   (b) 签名没签上（sign 通路坏 → LLBot 把 403 静默降级成空 sign token）→ 包被 QQ 拒
  //   两件事的**同一个回码**。任何"读 LLBot 日志"的判据都只能在 LLBot 已经把它翻译成
  //   「会话过期，请扫码」之后被动阅读，**原理上无法区分这两者**。
  //
  // 于是代价完全不对称：
  //   · 判错一次 = 毁掉一份**完好**的会话 = 一次人工扫码（不可逆）
  //   · 判对一次 = 什么也没多得到 —— 会话真死时 quick-login 本就无源可用，
  //                扫码是唯一出路，早 15 分钟改名只是早点失败而已
  //   收益为零、风险是毁灭性的 → 自动改名这件事根本不该存在。09-17 那次"网络错误在先就不改名"
  //   的加固方向是对的，但只是**打了个补丁**：它只看**同一个 LLBot 进程**里的 sign 错误，
  //   跨进程（sign 坏 → 重启 → 新进程只写 -10003）照样误杀。
  //
  // 证据：09-12~09-17 六天内连积 **5 个 .dead**，逐个反解 savedAt/guid 后确认，
  //   **每一个里面都是一份真登录成功过的会话** —— 这就是"每次重启都要扫码"的机械成因。
  //
  // 处置：只重启、不改名。真死会话由 checkSessionStuck 的卡死兜底（30 分钟）**喊人 + 冻结自动重启**来接
  // （冻结是 2026-09-27 补的：此前它只喊人，于是喊话与 15 分钟一轮的重启循环各跑各的。）
  // 喊人时也不改名 —— 09-11 被顶号那条教训（session 文件本身可能还有救）同样适用。
  console.log(`[watch] ⚠️ 检测到 -10003（${r.hits} 条，最早 ${at}）— 会话**未证伪**，` +
    '文件保留不动，重启让 LLBot 用原会话重试');
  writeHealthLog(`[${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}] ⚠️ -10003 命中` +
    `（${r.hits} 条，最早 ${at}）：会话文件**保留**（判据有歧义，不再自动隔离），重启重试\n`);
  return { reason: 'dead-session-suspect', note: '会话文件保留（-10003 有歧义，不自动隔离）', at: r.hitAt };
}

// === 卡死兜底（2026-09-19）===
// 「永不自动隔离」的直接代价：一份**真死**的会话会永远躺在那里。本函数就是接这一档的兜底。
//
// 判据（三者同时成立才计时）：
//   ① 登录态不是绿       —— 还没登上
//   ② 本地有会话文件     —— 本可以免扫码，却没成功 = 可疑
//   ③ sign 通路干净      —— 排除 (b) 那一支歧义。sign 不通时登录必红，把这段时间算进来
//                          等于"一次网络故障"升级成"一次误判"，所以 sign 报错期间计时清零。
// 只有"sign 明明好好的、会话文件明明在、就是登不上"连续 30 分钟，才认定会话真死。
//
// 为什么是**喊人**而不是改名：30 分钟足够强，但仍不是证明 —— 09-11 被顶号时 session 文件
//   本身可能还有救，而改名不可逆。所以这里只弹气泡 + 写健康日志，把判断权交回人手里；
//   确认要重扫时，一条命令即可（.scratch/quarantine-session.js）。
// ★ 2026-09-27 起，判决之后**不再只是喊人**：同时冻结自动重启（把 15 分钟一轮的换码循环停掉）
//   并把 :3099 扫码页拉起来，只喊一次。理由见 sessionStuckProven 的声明处 —— "只喊不停"
//   正是这一档 09-20 / 09-25 / 09-26 / 09-27 共 5 次判决全部落空的原因。
// 计时器**不落盘**：watch 重启即清零。宁可晚一点喊，也不要为了"精确累计"引入一个会写坏的状态文件。
const SESSION_STUCK_MS = 30 * 60 * 1000;
let sessionStuckSince = 0;
let sessionStuckAlerted = false;

function checkSessionStuck(loginKey) {
  // 已冻结就不再判（2026-09-27）：本函数的判决是一次性的（"要不要冻结"），置位后维持到登录成功。
  //   不这么写会有个坏性质：冻结期间若清零条件成立（sign 抖动 / 会话文件被 KickNT 删掉），
  //   sessionStuckAlerted 会被清回 false，30 分钟后**再喊一次** —— 冻结那一刻已经喊过人了，
  //   重复喊只稀释那条真正可操作的告警（与"已冻结时不弹通用气泡"同一个理由）。
  //   ⚠️ 这一句必须在清零分支**之前**：放后面等于没放（清零先把 alerted 抹掉，然后 30 分钟后再喊）。
  if (sessionStuckProven) return false;
  const net = scanSignNetworkError();
  const sessions = readSessionUins(LLBOT_DATA_DIR);
  const hasSession = sessions !== null && sessions.some(s => s.uin === String(qq.cyx));

  // 任一前提不成立 → 清零重来（并说明是哪一个断的，排障时一眼看得出计时为什么没走）
  if (loginKey === 'green' || !hasSession || net.netErr) {
    if (sessionStuckSince) {
      const why = loginKey === 'green' ? '已登录成功' : !hasSession ? '没有可恢复的会话文件' : 'sign 通路有网络错误';
      console.log(`[watch] ✅ 卡死计时清零（${why}）`);
    }
    sessionStuckSince = 0;
    sessionStuckAlerted = false;
    return false;
  }

  if (!sessionStuckSince) {
    sessionStuckSince = Date.now();
    sessionStuckAlerted = false;
    console.log(`[watch] ⏳ 会话文件在、sign 通路干净、却登不上 —— 开始卡死计时` +
      `（${SESSION_STUCK_MS / 60000} 分钟后喊人；期间**不会**改名隔离）`);
    return false;
  }

  const stuckMs = Date.now() - sessionStuckSince;
  if (stuckMs < SESSION_STUCK_MS) {
    if (healthCheckCount % 10 === 0) {
      console.log(`[watch] ⏳ 卡死计时中 ${Math.round(stuckMs / 60000)}/${SESSION_STUCK_MS / 60000} 分钟` +
        '（会话文件保留，未改名）');
    }
    return false;
  }

  if (sessionStuckAlerted) return false;   // 只喊一次，不每 60s 刷屏
  sessionStuckAlerted = true;
  // 冻结自动重启（2026-09-27，理由见 sessionStuckProven 的声明处）。置位点在这里，**复位点只有一处**
  //   （healthCheck 的 loginKey==='green' 处，与 deadSessionProven 同点）。
  sessionStuckProven = true;
  sessionStuckProvenAt = Date.now();
  const mins = Math.round(stuckMs / 60000);
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  // 顺手把扫码页拉起来（与 dead-session-proven 同一处置）：这一档唯一的出路是人扫一次码，而
  //   "码在哪儿"整晚都最难。"重启只会换掉正在扫的码"这半句必须留在日志里 —— 否则下次看到
  //   "怎么不重启了"的人会以为判据坏了（本仓为"动作与说明脱钩"栽过不止一次）。
  const qr = startScanPage();
  console.log(`[watch] 🔴 卡死兜底：连续 ${mins} 分钟"会话文件在 + sign 通路干净 + 登不上" ` +
    `—— 会话大概率真被作废，需人工扫码。**已冻结自动重启**（重启只会把正在扫的码换掉），扫码页 ${qr.url}`);
  writeHealthLog(`[${now}] 🔴 卡死兜底：连续 ${mins} 分钟登不上（会话文件在、sign 干净）` +
    ` → 大概率真死会话，需人工扫码；**已冻结自动重启**，扫码页 ${qr.url}` +
    '。会话文件**未改名**，如需清掉请手动执行 `.scratch/quarantine-session.js`\n');
  alertNeedScan(`连续 ${mins} 分钟登不上（会话文件在、sign 通路干净）—— 会话大概率已作废，已停止无效重启`);
  return { reason: 'session-stuck', mins };
}

// === LLBot 登录态（三态：绿/黄/红）===
// 判据在 llbot-login-state.js，与 status.js 共用同一份 —— 这里只管「拿到判定 + 该喊的喊」。
// 2026-09-11 事故：cyx 号在手机端登录 → QQ 下发 [Kick] code=1001「异地登录顶号」→ 协议层断开。
//   LLBot 之后每 5 秒重试 `Specified login uin: <uin>, will try qq-session-<uin>.json`，永远失败
//   （会话已被服务端作废），只能人工扫码。
// ⚠️ 这时**两个监控都报假绿**：OneBot 适配器仍占着 :3001（watch 的 checkPort 通过），且照常每 3s
//   推 meta_event（status.js 的心跳判据通过）。实证：23:28:34 被顶号，23:31:07 health.log 仍写
//   「心跳 #80 — 正常」——监控自始至终没发现，是人发现 cyx 不回消息才暴露。
// 处置：**只告警，不重启、不改名**——quick-login 对已被顶掉的会话无源可恢复，而 session 文件本身
//   可能还有救（手机端登出后或可复用），改名会把它毁掉。
const LOGIN_ALERT_COOLDOWN = 30 * 60 * 1000; // 每半小时最多喊一次，别刷屏
let lastLoginAlertAt = 0;
let lastLoginState = null;   // null = 尚未判过，启动后第一次必定记一行（让人一眼看出登录态）
// 上面那个是**字符串**（loginKey，只够判"变没变"）。扫码页要的更多：它得挂一条人话横幅、
//   还要知道这份判定有多旧 ⇒ 另存一份带 text/at 的快照。**判据仍只有一份**（llbot-login-state.js，
//   这里只是把它这一轮的结论连同 describeLoginState 的措辞抄下来），与 lastProxyState 的形状一致。
//   ⚠️ 名字别跟 lastLoginState 混：那个是对比用的字符串，这个是给页面读的对象。
let lastLoginInfo = null;    // { state, text, at } | null（还没判过）

// 掉线要算"断了多久"（④ 回放的抬头要写"cyx 断了 X 分钟"）。两个量分开，是因为它们**可以是未知的**：
//   outageSeen = 本次进程里见过"从绿转出去"或"起来时就已经是坏的" ⇒ 才有资格去捞漏话。
//     单看 downSince 不够：watch 正常启动、一切从绿开始时 downSince 也是 0，那会把"起点不可知"
//     误当成"刚断过"。
//   downSince = 掉线起点。**0 表示起点不可知**（watch 自己也在重启 / 起来时 LLBot 已经坏了），
//     这时照样去捞（水位线自限），但抬头不报时长（downText(0) 的调用方会收到 null）。
let outageSeen = false;
let downSince = 0;

// 2026-09-12：启动宽限期。watch.js 一起来就同步做第一次判定（见文件末尾的 `healthCheck();`），
//   而那一刻 llbot 才刚被 start.bat 拉起，还要 ~50~70 秒才把 :3001 打开（得先等 sign 初始化、
//   再走完会话恢复）→ 判红 → health.log 每次开机都留一条 `🔴 LLBot 登录态: :3001 端口不通`，
//   读起来像故障，其实只是**还没起完**（实证：08:08:37 判红，:3001 到 08:09:13 才 listening）。
//   宽限期内端口没开只当「启动中」：不判红、不写 ❌、不进心跳异常，但**照样记一行**——
//   「启动后一眼看见登录态」的原意保留，只是不再说成故障。
//   基准取 llbot 自己那份日志的 birthtime（== 进程启动时刻，2026-09-11 实测 NTFS 上即文件名里的时刻），
//   取不到才退回 watch 的启动时刻。
const LLBOT_STARTUP_GRACE_MS = 120 * 1000;
const WATCH_STARTED_AT = Date.now();
function llbotBootAgeMs() {
  const logs = getRecentLogs(1);
  const bt = logs.length ? (logs[0].stat.birthtimeMs || 0) : 0;
  return Date.now() - (bt || WATCH_STARTED_AT);
}

// 判据全部委托给 llbot-login-state.js —— **status.js 用的是同一份**。
// 原先两边各写各的（watch 裸 TCP 探 :3001、status 看心跳），被顶号时同时失效、同时报假绿。
// 告警**不在这里喊**（2026-09-13 移出）：该不该喊取决于「是不是刚重启完、还在宽限期内」，
//   而那要等 healthCheck 把 booting 算出来才知道（见那边）。
async function checkLoginState() {
  return judgeLoginState({ port: ports.llbot, expectedUin: qq.cyx });
}

// Windows 气泡通知。watch.js 由 start.bat 的 cmd 窗口拉起、自己没有 UI，故走 PowerShell 的
// NotifyIcon（不依赖 BurntToast，也不写临时文件）。失败只记一行 console，绝不影响主循环。
function notifyDesktop(title, body) {
  const q = s => String(s).replace(/'/g, "''");
  const ps = 'Add-Type -AssemblyName System.Windows.Forms;' +
    'Add-Type -AssemblyName System.Drawing;' +
    '$n=New-Object System.Windows.Forms.NotifyIcon;' +
    '$n.Icon=[System.Drawing.SystemIcons]::Warning;$n.Visible=$true;' +
    `$n.ShowBalloonTip(20000,'${q(title)}','${q(body)}',[System.Windows.Forms.ToolTipIcon]::Warning);` +
    'Start-Sleep -Seconds 25;$n.Dispose()';
  try {
    // windowsHide 必加：detached 的 powershell 在 Windows 上会弹一个控制台窗口，
    // 而告警本来就是"要人看见"，弹黑框只会让人以为是脚本崩了。
    spawn('powershell', ['-NoProfile', '-Command', ps],
      { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch (e) {
    console.log(`[watch] (桌面通知失败: ${e.message})`);
  }
}

// 需要人动手时的**唯一出口**：桌面气泡 + 一行 console。
// 账不在这里记（登录态变化、restartLLBot 各自已写 health.log），这里只管"喊人"，免得同一件事记两遍。
// 节流是共享的：同一次事故只弹一个气泡 —— 例如死会话那条已经弹过，紧随其后的登录态红就不再弹。
// ⚠️ **扫码页地址由 alertNeedScan 统一给**（2026-09-28 16:07 现场补）：那天 lzt 手机上收到的邮件正文里
//   **一个链接都没有** —— 先喊的是当时那条"通用"文案（不带 URL），而它顺手把 30 分钟冷却用掉了
//   ⇒ 紧随其后那条**带着** URL 的专用告警被静默吞掉，人手上只剩一句"需要扫码"，去哪儿扫不知道。
//   症状之所以隐蔽，是因为当时日志与邮件是**两份**文案：run log 那行 🔴 读着完全正常，
//   而它**不是**发出去的那句话 —— 少个 URL 从日志上根本看不出来。
//   故现在：调用方**没有**传不传 URL 的余地（"漏给"这个错误在结构上消失了），
//   且 console 打的就是**发出去的那一句**（同一份文案 ⇒ 日志即收据）。
//   ⚠️ 这条纪律**不随邮件通道一起取消**（2026-10-02）—— 只是那个地址现在只落在控制台里，见 alertNeedScan。
// 「要人动手」统一走这一个函数：**现在只有桌面气泡**。
//   2026-09-28 这里曾并上一条手机邮件通道（理由：人不在电脑前时气泡看不见 —— 当天 07:23 顶号
//   → 12:31 才处理，中间 5 小时 08 分 cyx 全程哑着没人知道）；**2026-10-02 lzt 把那条通道取消了**
//   （「把之前做的那个 llbot 挂了就发邮件的功能取消了吧」），发信实现整个删除 ⇒ 这里回到只有气泡。
//   ⚠️ 代价是明摆着的、也是知情认下的：人不在电脑前时，掉线只能等他回到电脑前才发现。
// 为什么仍收口成一个函数：本仓栽过"同一判据两份拷贝、只改一份 = 没改"（09-20 的 OK_RE 漂移一整天；
//   09-28 加通道时 token 那一档就没走这里）—— 将来再加通道，"漏掉某一档"不该靠人记得。
function alertHuman(title, body) {
  notifyDesktop(title, body);
}

function alertNeedScan(why) {
  if (Date.now() - lastLoginAlertAt < LOGIN_ALERT_COOLDOWN) {
    // 被冷却挡下也**照样留一行**：这行是"它还红着"的逐分钟心跳（与从前一样每轮都打），
    //   而且顺手回答了"这一轮为什么没再喊人"—— 无声 return 吃掉调用现场，本仓为这个绕过大弯。
    const mins = Math.ceil((LOGIN_ALERT_COOLDOWN - (Date.now() - lastLoginAlertAt)) / 60000);
    console.log(`[watch] 🔴 ${why} → 需扫码（${mins} 分钟内已喊过，本轮不重喊）`);
    return false;
  }
  lastLoginAlertAt = Date.now();
  // 扫码页**从 2026-10-02 起是常驻的**（watch 启动就摆上，见文件末尾），这里这行只剩两个作用：
  //   确保它真在跑（幂等）、以及**拿到 URL 拼进喊人的文案里**。它必须排在喊人之前。
  //   ⚠️ 2026-10-02 拆掉 ② 之后，页面**只能在 PC 上打开**（对着屏幕扫）—— 2026-10-02 也没有邮件了
  //   ⇒ 这句话只落在 watch 的控制台里（start.bat 那个窗口）：**不会有人主动把地址递到任何地方**，
  //   人不在电脑前时得自己记得开它（这是他取消邮件、又拆掉手机通道时认下的代价）。
  const msg = `${why} → ${scanHint(startScanPage())}`;
  // console 打的就是**发出去的那一句** —— 日志即收据。上面那条注释说的"看不出来"就是靠这一行根治的。
  console.log(`[watch] 🔴 ${msg}`);
  // 喊人走统一出口 alertHuman（现在只剩桌面气泡；手机邮件通道 2026-10-02 取消，见那个函数头）。
  //   文案与冷却都只在这一处，不需要第二套时钟（两个时钟各算各的必然打架，09-19 的教训）。
  // ⚠️ 必须在冷却 `return` **之后** —— 否则每轮心跳都弹一张，正是它要防的刷屏。
  alertHuman('cyx 掉线了，需要扫码', msg);
  return true;
}

// ── 扫码页的拉起与文案（②「随手救」，2026-09-28）──────────────────────────────
// 收口成一个函数：两档判决（「被顶号作废」与「卡死兜底」）都要拉扫码页、都要把 URL 说给人听，
//   而"两处各写一份"正是本仓反复栽的那一类（同一判据两份拷贝、只改一份 = 没改，见 09-20 的
//   OK_RE 漂移）。watch.js 里**不该再有裸的 startQrServe()**，由 qr-serve.test.js 的静态钉守着。
function startScanPage() {
  // `dataDir` 必须**显式**给（用的是本文件已经在用的那个常量，与 hasRestorableSession 同一个来源）：
  //   qr-serve 的「清死会话」只在收到它时才接上真货，否则那一步会拒绝执行并回一句"没被告知数据目录"
  //   —— 那道闸门是防"忘了注入替身的测试去改线上会话"的，别把它当成可以省掉的参数。
  // `getLoginState`（2026-10-02 常驻起）给页面两件事：绿档时把结论改成 idle 并把残留的码藏起来、
  //   红/黄时**才**让那个不可逆的按钮可以按。读的是上面 healthCheck 每轮写的快照 —— **不在这里
  //   重判一次登录态**（判据 owner 是 llbot-login-state.js；两份拷贝只改一份 = 没改，本仓栽过）。
  // `onBindError`：:3099 绑不上时在 health.log 里留一行。绑不上 = 扫码页等于没有，而从前它只落在
  //   watch 那个控制台窗口里（没人盯着窗口时，这件事就这么静悄悄地没了）。
  return startQrServe({
    onRequeue: manualRequeue,
    uin: qq.cyx,
    dataDir: LLBOT_DATA_DIR,
    getLoginState: () => lastLoginInfo,
    // 页面拿这个数跟人解释"这份登录态结论有多旧、多久刷新一次" —— **别在 qr-serve 里写死 60**：
    //   那是同一个常量的第二份拷贝，这里的周期一改、页面还会接着报旧数字，而人正是照它决定
    //   按不按那个不可逆的钮。（本仓对两份拷贝的代价栽过：OK_RE 漂移栽了一整天。）
    loginCheckS: Math.round(HEALTH_CHECK_MS / 1000),
    onBindError: (note) => {
      const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      writeHealthLog(`[${now}] ⚠️ 扫码页 ${note} —— 需要扫码时没有页面可用\n`);
    },
  });
}

// 人在扫码页上点了「清死会话 + 重出码」：这是对**冻结**的主动覆盖。
//   为什么需要它：冻结的用意是"别把正在扫的码换掉"，可这一档真正要动的不是码 ——
//   是那份**已经死掉但还在盘上的会话文件**（见 qr-serve.js 文件头「按钮语义」）。
//   死会话在场时 LLBot 把登录循环整个耗在"恢复它"上，人扫进去的授权没人收（09-28 实证）。
//   ⚠️ **改名那一步不在这里**（不变量：watch.js 的代码里永不出现 quarantineSession，
//   由 watch-no-auto-quarantine.test.js 的 ① 号钉着）。它落在 qr-serve.js 的 `/requeue` 里、
//   排在控制口令校验之后 —— 所以仍然只可能由"人按了按钮"发起。这里只负责重启。
function manualRequeue() {
  // ⚠️ 代理死着时**先说真话**（2026-09-28 收口）：那种情况下 restartLLBot 的 (A) 闸门会**放弃重启**
  //   （sign 通路断着，出不了码），而这里若照旧回一句"已开始重启、约 1 分钟后出新码"，人就站在
  //   页面前等一张**永远不会来**的码 —— 正是 LLBot 那句 `Saved session expired` 的同一种罪
  //   （拿一句听着合理的错话把人指错方向）。故先判、再决定说不说"已开始"。
  //   读的是 healthCheck 每分钟报出的那份状态（**判据的 owner 仍是 signProxyAlive()**，这里只读缓存，
  //   不另探一次 —— 同一判据两份拷贝必漂移，本仓 09-20 的 OK_RE 已经栽过一整天）。
  //   缓存为 null（watch 刚起、还没探过）时照旧往下走：真死着也还有 (A) 闸门兜底。
  if (lastProxyState === false) {
    return `⛔ 现在出不了码：Clash Verge（:${SIGN_PROXY_PORT}）没在跑，LLBot 的 sign 通路是断的 ——`
      + `点几次都一样，只会白重启一轮。**先把 Clash 起起来，再点这个按钮**（顺序：Clash → 再出码）。`;
  }
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  // 人工覆盖**必须留痕**：事后看到"冻结期间居然重启过 llbot"时不至于当成判据坏了。
  writeHealthLog(`[${now}] 🔁 人工点了「清死会话 + 重出码」→ 重启 LLBot 换一张新码（对冻结的人工覆盖）\n`);
  // 不 await：重启本身要 3 秒 + quick-login 最多 60 秒，而这句回话是给**手机**看的 ——
  //   让它干等一分钟，不如立刻说"已经开始了"。失败照样进 console 与 health.log（restartLLBot 自己写）。
  restartLLBot('manual-requeue').catch(e => console.log(`[watch] ⚠️ 人工出码重启失败：${e.message}`));
  return '已开始重启 LLBot，约 1 分钟后出新码 —— 这期间旧码立刻失效，别再扫。出新码后本页会自动换。';
}

// 给人看的那一句"去哪扫"。
//   ⚠️ **2026-10-02 起扫码页只绑回环**（② 已拆）⇒ 只剩"在 PC 上打开"这一条路，不再分支。
//   原来这里有两个 `return`（有 / 没有 Tailscale 地址各一条，给手机那条用的是 Tailscale URL），
//   现在合一。谁要把手机那条路加回来，先看 docs/cyx-chat-pitfalls.md 的 `## 2026-10-02 ★ 拆掉 ②`。
function scanHint(qr) {
  const scanHow = '用手机 QQ 扫（确认框须显示绘梨衣；扫完切回 lzt 2677900455）';
  return `在 PC 上打开 ${qr.url} ${scanHow}；扫不动就点页面上的「清死会话 + 重出码」`;
}

// === auth_token 绑定守卫（2026-09-15）===
// 事故本体：token 的 allowed_uins 为空 → /api/sign/* 全 403 → LLBot 的 acquireSignToken 把 403
//   **静默降级成空 sign token** → 包不带签名 → QQ 回 -10003 → LLBot **误报成「Saved session expired，
//   请扫码」**。坏了 5 天，watch 的四套判据（sign 过期 / 死会话 / 被顶号 / 登录态）**没有一套响过**。
//
// 为什么现有判据救不了：它们全是**被动**的——从 LLBot 写的日志里读"已经出事了"。而 LLBot 把原因
//   翻译成了"会话过期"，于是四套判据读到的都是同一个假象，动作还各不相同（重启/改名/扫码），
//   唯独没有一套会去看**服务端的那一个字段**。这一条是唯一**主动**的：直接问服务端 allowed_uins，
//   不经过 LLBot 的任何翻译。本次真正的教训不是"403 怎么来的"，是"它静默坏了 5 天"——
//   所以这个守卫的价值全在**赶在 LLBot 死之前**响，而不是死之后多一条正确的解释。
//
// 判据本体在 token-binding.js（与回归测试共用那一份）；这里只管「多久问一次 + 该喊的喊」。
// ⚠️ 两档绝不喊：bound（正常）与 unknown（问不到——断网/Clash 没开/超时，**绝不许升级成故障**，
//    否则它自己就成了新的假警报源，09-12 假绿假红各坑过一次）。
// ⚠️ 一小时一问：外网请求，再密没必要；而"绑定没了"到"LLBot 登不上"有几分钟到几十分钟，
//    一小时足够把「坏 5 天没人知道」压成「坏 1 小时内必定有人知道」。
let nextBindingAskAt = 0;      // 下次允许问服务端的时刻（epoch ms）
let lastBindingState = null;

async function checkTokenBindingGuard() {
  if (Date.now() < nextBindingAskAt) return;

  const r = await checkTokenBinding({ expectedUin: CYX_QQ, tokenPath: LLBOT_TOKEN_PATH });

  // ⚠️ 这行**必须**在 await 之后。额度在发请求前扣的写法碰上冷启动必瞎：开机那一刻网络还没起来
  //    （LLBot 同屏也在报 `auth_token 校验网络失败, 15s 后重试`），问出来的只能是 unknown，而那一次
  //    已经把一小时额度用掉了 —— 守卫会在最该开口的场景里沉默一小时（2026-09-15 冷启动实测踩到）。
  //    现在 unknown 只退 5 分钟重问，不占整点。策略本体在 token-binding.js 的 nextAskAt。
  nextBindingAskAt = nextAskAt(Date.now(), r.state);

  if (r.state === lastBindingState) return;   // 只在**变化**时记行/喊人，不刷屏

  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const from = lastBindingState || '启动';
  lastBindingState = r.state;

  if (r.state === 'bound') {
    console.log(`[watch] ✅ auth_token 绑定 ${from} → bound: ${r.detail}`);
    writeHealthLog(`[${now}] ✅ auth_token 绑定: ${r.detail}\n`);
    return;
  }

  // unknown：问不到（断网 / Clash 没开 / 刚开机网络没起来）。**不喊人**——它自己不能变成新的
  // 假警报源。但**要记一行**：否则重启后 health.log 里一条"绑定"都没有，读的人分不清
  // "守卫没跑" 和 "守卫跑了、网络没起来、在重试" —— 而"分不清守卫死没死"正是这次事故的教训。
  // 只记一次：状态没变就落到上面的 return，不刷屏。
  if (r.state === 'unknown') {
    console.log(`[watch] ⏳ auth_token 绑定 ${from} → unknown: ${r.detail}`);
    writeHealthLog(`[${now}] ⏳ auth_token 绑定: 问不到（${r.detail}）— ${BINDING_RETRY_MS / 60000} 分钟后再问，不算故障\n`);
    return;
  }

  console.log(`[watch] 🔴 auth_token 绑定 ${from} → ${r.state}: ${r.detail}`);
  writeHealthLog(`[${now}] 🔴 auth_token 绑定异常 (${r.state}): ${r.detail}\n`);

  // 分两种喊法，因为**修复动作不一样**——说错了人会白跑一趟：
  //   empty / other：绑定的唯一入口是「用这个 token 登录一次 Bot」，所以出路就是扫一次码。
  //   其余（token 失效 / 文件没了）：扫码救不了，得换新 token —— 别让人对着扫码页干等。
  if (r.state === 'empty' || r.state === 'other') {
    alertNeedScan(`auth_token 没绑上 cyx 的 QQ（${r.detail}）— 签名会 403，LLBot 迟早登不上，别等它死`);
  } else {
    // 走统一出口 alertHuman（气泡）：这一档是"扫码救不了、只能换 token"的那种，而换 token 只能人来做
    //   （09-28 当天的 12:08 就是这一档）。
    alertHuman('cyx 的 auth_token 有问题', `${r.detail} → LLBot 会登不上。这一档扫码救不了，要换新 token 放进 LLBot 的 data 目录。`);
  }
}

// 判红时给人看的那句话 —— 把**证据**说清楚：这几类的动作相同（去扫码），原因却完全不同，
// 事后回看、以及判断"要不要现在爬起来"全靠这一行。
//   ① 重试循环   → 被顶号/会话作废（有 [Kick] 就带上）
//   ② 停在扫码页 → llbot 出过码、之后再没登录成功，:3001 自然不通（09-13 的实际情形）
//   ③ 其余（端口一直不通 / 登错号）→ 直接说判据给的 reason
// 2026-09-20 修：证据取 `kickAny || kick`，与 checkDeadSession 的 kickForVerdict **同一口径**。
//   原先只用 `info.kick`（当前进程）⇒ 顶号后 LLBot 被重启过一次就写成"原因未知（日志里没有 [Kick]）"
//   —— 而**日志里明明有**，只是属于上一个 LLBot 进程。现场（09-20 07:23:51）后果是同一分钟里
//   同时喊了「被顶号、会话已作废」与「原因未知」两个**互相矛盾**的气泡，人不知道信哪个。
function loginTroubleReason(info, qr) {
  if (info.retries >= LOOP_THRESHOLD) {
    const k = info.kickAny || info.kick;
    const cross = !info.kick && !!(info.kickAny && info.kickAny.t);
    const why = k
      ? `[Kick] code=${k.code}${k.reason ? `（${k.reason}）` : ''}` + (cross ? '（上一个 LLBot 进程）' : '')
      : '原因未知（日志里没有 [Kick]）';
    return `协议层登不上：${info.retries} 次重试未成功 · ${why}`;
  }
  if (qr && qr.waiting) {
    return `LLBot 停在扫码页等着（最后一张码 ${qr.qrAgeS}s 前出的，之后没有登录成功）：${info.reason}`;
  }
  return `LLBot 登录态异常：${info.reason}`;
}

// === LLBot 自动登录 ===
const AUTO_LOGIN_COOLDOWN = 2 * 60 * 1000;
let lastAutoLoginAttempt = 0;
const WEBUI_TOKEN_FILE = 'D:/LLBot/bin/llbot/data/webui_token.txt';

// 探测当前 LLBot 实例的真实 webui 端口。
// LLBot 检测到 3080 被占会自动 +1（3081/3082/...），写死 3080 会把 quick-login 打到旧实例上（2026-08-17 根因）。
// 从最新日志的启动行解析；读不到（或只有旧的大日志）时回退 3080。
function findWebuiPort() {
  for (const entry of getRecentLogs(5)) {
    try {
      if (entry.stat.size > 512 * 1024) continue; // 大日志是旧实例的，跳过避免反复整读
      const content = fs.readFileSync(entry.path, 'utf8');
      const matches = [...content.matchAll(/Webui 服务器已启动 127\.0\.0\.1:(\d+)/g)];
      if (matches.length) return Number(matches[matches.length - 1][1]);
    } catch { /* 下一个日志 */ }
  }
  return 3080;
}

function getWebuiAuthHeader() {
  try {
    const token = fs.readFileSync(WEBUI_TOKEN_FILE, 'utf8').trim();
    return crypto.createHash('sha256').update(token).digest('hex');
  } catch { return null; }
}

function httpGet(host, port, path) {
  return new Promise((resolve, reject) => {
    const headers = {};
    const authHash = getWebuiAuthHeader();
    if (authHash) headers['X-Webui-Token'] = authHash;
    const req = http.get({ hostname: host, port, path, timeout: 5000, headers }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function httpPost(host, port, path, body) {
  return new Promise((resolve, reject) => {
    const headers = { 'Content-Type': 'application/json' };
    const authHash = getWebuiAuthHeader();
    if (authHash) headers['X-Webui-Token'] = authHash;
    headers['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({
      hostname: host, port, path, method: 'POST',
      headers, timeout: 5000
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(body);
    req.end();
  });
}

// quick-login 只能"恢复"**本地还留着会话文件**的号：LLBot 的 quickLogin(uin) → loadSession(uin)，
//   取不到 qq-session-<uin>.json 就直接 throw（"session 已失效(可能换了机器或加密 key 变了), 请扫码重新登录"），
//   连登录流程都走不到。
// 所以没有会话文件时调它 = 20 次注定失败的请求（2026-09-13 实测：每 3 秒一次、两分钟一轮、
//   每小时约 600 次全打在同一个号上；webui_access.log 15:28–15:32 全是 POST /api/quick-login）。
//   更要命的是那几分钟里 LLBot 一直在重出二维码 —— 正拿着手机扫的人每两分钟就被换一张码。
// 会话目录读不到（null）时保守放行：那是"不知道"，不是"没有"，别把唯一可能自动救活的路堵死。
function hasRestorableSession() {
  const sessions = readSessionUins(LLBOT_DATA_DIR);
  return sessions === null || sessions.some(s => s.uin === String(qq.cyx));
}

async function autoLoginLLBot(retries, delayMs) {
  for (let i = 0; i < retries; i++) {
    await new Promise(r => setTimeout(r, delayMs));
    // 每轮重探端口：新实例启动初期日志可能还没有 webui 行，且端口可能被旧实例占着
    const webuiPort = findWebuiPort();
    try {
      const result = await httpPost('127.0.0.1', webuiPort, '/api/quick-login',
        JSON.stringify({ uin: qq.cyx }));
      const data = JSON.parse(result);
      // 2026-09-11：LLBot WebUI 的 authMiddleware 对所有 /api/* 生效，X-Webui-Token 错
      //   累计 4 次即锁 1 小时（残留的 WebUI 标签页拿旧 token 连打 /api/config 就能触发）。
      //   锁定期间 quick-login 一律 403，body 为 {success:false, locked:true, remainingMinutes:N}。
      //   继续重试 20 次是纯空转（实测刷满 60s）且解不开锁 → 直接放弃本轮，如实上报需人工。
      //   ⚠️ 判据只认 locked 字段：日志里的「账户锁定中」是 logAccess 文案，不在响应体里。
      if (data && data.locked) {
        console.log(`[watch] ⚠️ LLBot WebUI 账户已锁定（剩余 ${data.remainingMinutes} 分钟），quick-login 无法进行 → 放弃本轮`);
        return false;
      }
      if (data.success) {
        // 2026-08-23 根治：quick-login 的 success 只是"请求已发起"，不代表真登录成功
        // （2026-08-17 事故假阳性：sign 服务挂了也报"自动登录成功"）。
        // 轮询 OneBot :3001 确认真登录，sign 服务有问题时如实上报。
        const ready = await waitForPort(ports.llbot, 25 * 1000);
        if (ready) {
          console.log(`[watch] ✅ LLBot 登录成功，OneBot :${ports.llbot} 就绪`);
          return true;
        }
        console.log(`[watch] ⚠️ quick-login 已发起但 OneBot :${ports.llbot} 未就绪（sign 服务问题?），重试中...`);
      }
      if (i % 5 === 4) {
        console.log(`[watch] LLBot quick-login 返回: ${result.slice(0, 100)} (${(i + 1) * delayMs / 1000}s)`);
      }
    } catch (e) {
      if (i % 5 === 4) {
        console.log(`[watch] 等待 LLBot WebUI :${webuiPort} 就绪... (${(i + 1) * delayMs / 1000}s)`);
      }
    }
  }
  console.log('[watch] ⚠️ LLBot 自动登录超时，需手动 http://127.0.0.1:3080 登录');
  return false;
}

async function restartLLBot(reason = 'sign') {
  // 闸门按 reason 分流（2026-09-19 深夜，见 PROCESS_GONE_COOLDOWN 注释）：process-gone 走 3 分钟短冷却，
  //   其余走 15 分钟。**被判冷却是要留痕的** —— 上一版这里是无声 return，一次拉起被吃掉时现场不留
  //   任何证据（23:40 / 23:41 那两轮就是这么消失的），事后只能手算冷却窗反推，差点归错因。
  const isProcessGone = reason === 'process-gone';
  // 人工点「清死会话 + 重出码」= 对冻结的**有意覆盖**（见 manualRequeue）：人就在扫码页前面看着，
  //   而这一档的出路不是"再换一张码"，是先把那份死会话清掉。所以它**绕过冷却闸门** ——
  //   否则"15 分钟内刚自动重启过"这个窗口里按钮点了没反应，而那一刻恰恰是最需要它的时候。
  //   冷却仍照记（下面 lastSignRestart = Date.now() 照跑），免得人工重启之后自动那套立刻再叠一次。
  const isManual = reason === 'manual-requeue';
  const cooldownMs = isProcessGone ? PROCESS_GONE_COOLDOWN : SIGN_CHECK_COOLDOWN;
  const lastAt = isProcessGone ? lastProcessGoneRestart : lastSignRestart;
  const waited = Date.now() - lastAt;
  if (!isManual && waited < cooldownMs) {
    console.log(`[watch] ⏭ 跳过拉起 LLBot (${reason})：冷却中（已等 ${Math.round(waited / 1000)}s / ${Math.round(cooldownMs / 1000)}s）`);
    return;
  }
  // ── 闸门（2026-09-28 收口，(A)）：sign 通路死着 ⇒ **放弃这次重启，不碰正在跑的实例** ──────
  // 位置是**有讲究的**：夹在冷却闸门与 `lastSignRestart` 记账**之间** ——
  //   ① 在冷却闸门之后：冷却耗尽时照旧先留痕再退（那条不变量不受本闸门影响）；
  //   ② 在记账**之前**：一次**没发生**的重启不该吃掉 15 分钟额度，否则人把 Clash 拉起来之后
  //      cyx 还要白等最多 15 分钟 —— 而这一档的等待是纯损失（不是"等进程自愈"，是等一个额度）。
  //      ⚠️ 第一版就是写在记账之后，被 watch-sign-proxy-gate.test.js 的 ② 当场逮住。
  // 为什么必须拦：LLBot 的 sign 三件事（sign 初始化 / 用会话文件恢复登录 / 出一张新二维码）
  //   **全走 Clash :7897**。代理死着时"重启"注定失败，而且它**不是原地失败** —— `killLLBotAll()`
  //   在下面，它先把**还活着、还登录着**的那个杀掉 ⇒ 一次注定失败的重启把"还能用的 cyx"
  //   换成"登不回来的 cyx"。有会话文件也救不了：sign 挂着的会话恢复同样失败，而 LLBot 会把它
  //   误报成 `Saved session expired, will need QR login`（第三种误导线，见 pitfalls 09-28 节）。
  //   2026-09-28 21:26 现场实证：新 watch 首扫读到日志尾部的 sign 报错 → 走这条 → 杀掉已登录
  //   健康的 40840 → 换来的 35080 恢复不了会话 → `:3001` 断了 110 秒（lzt 恰好没发消息，损失 0）。
  // 与既有处置同一哲学：**注定失败的动作不做**（注定失败的 quick-login 不打 / 判死的会话冻结不重启）。
  //   `process-gone` 也拦：spawn 出来照样登不上（sign init 失败不会自愈），等 Clash 回来下一轮
  //   tick 就能拉起来，最多晚 60 秒 —— 而少一个登不上的僵尸实例。
  // ⚠️ 刻意放在 `lastSignRestart` 记账**之前**：一次没发生的重启不该吃掉冷却额度 ——
  //   否则人把 Clash 拉起来之后 cyx 还要白等最多 15 分钟，而这一档的等待是纯损失。
  // ⚠️ 每轮故障只留一条痕（signPathBlockedLogged）：判定那一刻已经写过 health.log + 气泡，
  //   之后每分钟再写一行就是刷屏 —— 正是本仓"重启重试每小时 4 遍把真相淹掉"的形态（09-20）。
  if (!(await signProxyAlive())) {
    if (!signPathBlockedLogged) {
      signPathBlockedLogged = true;
      const t = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
      console.log(`[watch] ⛔ 放弃重启 LLBot（${reason}）：Clash :${SIGN_PROXY_PORT} 不通 —— sign 通路断着，`
        + `重启必然失败、还会杀掉正在跑的那个；什么都不做，让它撑着`);
      writeHealthLog(`[${t}] ⛔ 放弃重启 LLBot（${reason}）：Clash :${SIGN_PROXY_PORT} 不通（sign 通路断着）`
        + ` —— 不杀不拉，让现有实例撑着；**先把 Clash 起起来**再谈重启\n`);
    }
    return;
  }
  signPathBlockedLogged = false;   // 通了就复位：下次再断还能再喊一次

  // 两类都压 sign 冷却：刚拉起/重启的进程若立刻再报 -10003，不该被下一个 tick 马上又重启一次（风暴）
  lastSignRestart = Date.now();
  if (isProcessGone) lastProcessGoneRestart = lastSignRestart;

  // 2026-09-19：reason `dead-session` 已不再产生 —— checkDeadSession **永不改名**（见该函数注释）。
  //   现在两类"看到 -10003"的处置**都是保留会话文件**，只是成因不同：
  //     dead-session-suspect → 日志里有 -10003，但判据本身有歧义（可能只是签名没签上）
  //     sign-network         → sign 握手就断了，会话根本没被验证过
  //   措辞上**绝不能**写成"需手动扫码"：两者都还有源可恢复，重启后 LLBot 用原会话重试即可，
  //   写成扫码会把人误导去扫一次根本不需要的码（09-17 已是这个坑）。
  // 2026-09-20 补：`dead-session-suspect` 现在**只剩真正有歧义的那一半**了 —— 有 `[Kick]` 佐证的
  //   那一半被 checkDeadSession 升级成 `dead-session-proven`，**根本走不到这里**（它在 tick 里就被
  //   noRestart 拦住）。所以下面那句"判据有歧义"现在是对**它自己**的准确描述，不再是误导。
  const isSessionKept = reason === 'dead-session-suspect' || reason === 'sign-network';
  const isSignNet = reason === 'sign-network';
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const why = reason === 'process-gone' ? 'llbot 进程已不在（崩溃或被结束），重新拉起，会话保留'
    : isSignNet ? 'sign 网络错误，会话保留，重启重试'
      : reason === 'dead-session-suspect' ? '-10003（判据有歧义），会话保留，重启重试'
        : reason === 'session-stuck' ? '卡死兜底触发，会话保留，重启重试'
          : reason === 'login-loop' ? '协议层重试循环（登不上），已尝试还原会话存档后重启'
            : reason === 'manual-requeue' ? '人工在扫码页点了「清死会话 + 重出码」（死会话已被人工清掉，换一张新码）'
              : 'sign 过期';
  console.log(`[watch] 🔧 === 开始重启 LLBot (${why}) ===`);

  // ⚠️ 2026-10-02：重启的**同一刻**就把递给扫码页的那份登录态缓存置成"正在重启"。
  //   为什么非置不可：那份缓存由 healthCheck **每 60 秒**才写一次 ⇒ 不置的话，从"杀掉旧实例"
  //   到"下一轮判定"之间最长 60 秒里，页面还挂着**上一次**的结论。而人正站在页面前按按钮的那一刻，
  //   恰恰是这 60 秒最危险：cyx 可能已经扫码回来了，页面却还在喊"现在登不上"、并把那个
  //   **不可逆**的钮亮着 —— 再按一下就清掉刚拿到手的好会话（2026-10-02 22:11 实测现场：
  //   22:11:29 按下 → 22:11:36 出新码 → 22:11:42 登录成功，而缓存要到 22:12:22 那轮才翻绿，
  //   中间 40 秒是"红灯 + 按钮亮"的假现场）。
  //   'booting' 在 canPress/loginIsBad 里**不算**"登不上" ⇒ 按钮立刻变灰；码照旧显示（新码马上来）。
  //   真在重启没成、还想再按：等下一轮判定（≤60 秒）重新点亮即可 —— 灰是"此刻别按"的安全默认。
  //   位置有讲究：排在两道闸门**之后**（冷却 / sign 代理）—— 那两档是"这次重启没发生"，
  //   页面上的结论（比如"登不上，可以按"）必须原样留着，不能被我这里改掉。
  lastLoginInfo = {
    state: 'booting',
    text: 'LLBot 正在重启，新码马上来 —— 这一轮判定出来之前按钮先灰着',
    at: Date.now(),
  };

  // 按进程身份杀全部 LLBot（不只按 :3001 端口——退登态 :3001 未监听，killByPort 是空操作）
  killLLBotAll();

  await new Promise(r => setTimeout(r, 3000));

  const child = spawn('D:/nodejs/node.exe', ['D:/LLBot/bin/llbot/llbot.js', '--qq', qq.cyx], {
    detached: true,
    stdio: 'ignore',
    cwd: 'D:/LLBot/bin/llbot',
    // 2026-09-04 晚：HTTP(S)_PROXY 从飞鸟 :7892 切到 Flybit/Clash Verge :7897——飞鸟晚高峰 TLS 上游持续
    //   schannel 握手失败（走 :7892 的 sign 请求 TLS fail、走 :7897 成功）。当时还把 sign 域名
    //   api-auth.luckylillia.com 加进 NO_PROXY 走直连（当晚 load-bearing）；**09-27 已把那个域名删掉**：
    //   09-19 实测那条直连路本身坏了（6 次里 3 次超时），真根子在 Clash 分流规则 —— 已改成 Script.js 里
    //   DOMAIN-SUFFIX,luckylillia.com,Final 组（改后 sign 3/3 200 @0.47s）。且 **TUN 开着时 NO_PROXY 本来就
    //   不生效**：09-27 实测 `curl --noproxy '*'` 直连仍落到 fake-IP 198.18.0.63（被 Clash TUN 接管），与走
    //   :7897 同样 405 / 0.55s ⇒ 路由由 Clash 规则决定。删它是为了将来若关掉 TUN，不会再被钉回那条已证伪的路。
    //   ⚠️ 本地三项**必须保留**（本地服务不该送进代理）。
    //   ⚠️ 这一行与 start.bat 的 `set "NO_PROXY=..."` 是同一份配置的**两份拷贝** —— 改一份不改另一份＝没改。
    //   历史更正：早前注释误称「已 hosts pin 104.21.75.32」——实际 hosts 无此条目，当时的直连靠正常 DNS。
    // 2026-08-25 历史：sign 曾走本地代理 :7892（那阵子 sign 直连报 CRYPT_E_REVOCATION_OFFLINE）；QQ 协议直连不被 TUN 劫持。
    // 2026-08-23 历史：spawn 必须带 --qq 3981196346（getSpecifiedUin 恢复 qq-session），否则走全新扫码登录、quick-login 报"请输入密码"。
    env: { ...process.env, HTTP_PROXY: SIGN_PROXY_URL, HTTPS_PROXY: SIGN_PROXY_URL, NO_PROXY: 'localhost,127.0.0.1,::1' }
  });
  child.unref();
  console.log('[watch] LLBot 进程已启动，等待 WebUI 就绪...');

  // 没有会话文件就别打 quick-login（见 hasRestorableSession）：注定失败，还白换码。
  // ⚠️ 订正（2026-09-28）：这里原写"死会话正是这一种——上面 checkDeadSession 已经把文件改名成
  //   .dead-<日期> 了"，**是错的** —— watch **从不改名**（见 checkDeadSession 与
  //   watch-no-auto-quarantine.test.js）。所以 `!canRestore` 只剩两个真实来源：
  //   文件本来就不在（首次部署 / 人手工清过），或**人刚在扫码页上按了「清死会话 + 重出码」**。
  const canRestore = hasRestorableSession();
  if (!canRestore) {
    console.log('[watch] ⏭ 跳过 quick-login：本地没有可恢复的会话文件（qq-session-<uin>.json 不在），只能人工扫码');
  }
  const loginOk = canRestore ? await autoLoginLLBot(20, 3000) : false;

  // 两种结局分开写：quick-login 无源可恢复时扫码是唯一出路，不能含糊成"自动登录超时"。
  // 2026-09-19：删掉了 isDeadSession 那一支 —— 只有"文件真的不在"才说扫码；
  //   文件被 watch 自己保留的情况下再喊扫码，就是把一次网络抖动说成需要人工介入。
  const status = loginOk
    ? '自动登录成功'
    : (!canRestore
      ? '需手动扫码登录（本地无可恢复会话，quick-login 无从下手）'
      : '自动登录超时需手动');
  const headline = reason === 'process-gone' ? '🔴 LLBot 进程消失，自动重新拉起（会话文件保留，不需要扫码）'
    : isSignNet ? '⚠️ sign 网络错误触发重启（会话文件保留）'
      : reason === 'dead-session-suspect' ? '⚠️ -10003 触发重启（判据有歧义，会话文件保留）'
        : reason === 'login-loop' ? '⚠️ 登录重试循环触发重启（已用会话存档补齐凭据）'
          : reason === 'manual-requeue' ? '🔁 人工「清死会话 + 重出码」触发重启（死会话已清，出新手码）'
            : '🔴 Sign过期自动重启';
  writeHealthLog(`[${now}] ${headline} → ${status}\n`);

  // 无源可恢复 = "只能人工扫码"的一类，同样喊人（气泡与登录态那条共用节流，同一次事故仍只弹一个）。
  // sign-network 这一态文件还在，若 quick-login 仍失败，多半是网络还没好 —— 提示语要指对方向。
  // 2026-09-19：删掉 `isDeadSession` 那一支 —— watch 再也不会自己把会话改成 .dead，
  //   于是 `!canRestore` 现在**只剩一个含义**：文件本来就不在（人扫过码或手工清过），直说即可。
  if (!loginOk && !canRestore) {
    alertNeedScan('LLBot 重启后仍登不上（本地无可恢复会话，只能人工扫码）');
  } else if (!loginOk && reason === 'login-loop') {
    // 走到这里说明：存档还原后 LLBot 仍登不上 ⇒ 这份会话大概率真被服务端作废了
    // （不是我们能修的），或者说存档本身就是死的。如实喊人，别装作还能自愈。
    alertNeedScan('LLBot 登录重试循环仍在继续（会话存档已还原仍登不上 → 这份会话可能真被作废，需要扫码）');
  } else if (!loginOk && isSignNet) {
    alertNeedScan('LLBot 重启后仍登不上（sign 服务连不上，会话在，网络恢复后会自动登录）');
  } else if (!loginOk && reason === 'dead-session-suspect') {
    alertNeedScan('LLBot 重启后仍登不上（日志里有 -10003，会话文件已保留 —— ' +
      '再连续 30 分钟登不上，卡死兜底会再喊一次）');
  } else if (!loginOk && reason === 'process-gone') {
    // 进程消失是我们自己判出来的确定事实，但"登不上"只能说明**这次没登上**：可能只是登录慢，
    // 也可能是拉起来又崩（连崩扫码也救不了）。别把话说死，先让人看一眼进程还在不在。
    alertNeedScan('LLBot 进程消失后已自动拉起，但仍未登上（先看进程是不是又没了，再决定要不要扫码）');
  }

  console.log(`[watch] 🔧 === LLBot 重启完成 (登录: ${loginOk ? '✅ 自动' : '⚠️ 需手动'}) ===`);
}

async function healthCheck() {
  healthCheckCount++;
  // 登录态走共用判据：`:3001` 端口通 ≠ QQ 登录着——被顶号后 OneBot 适配器仍占着端口，
  // 裸 TCP 探测照样通过（2026-09-12 假绿的机制之一）。判据在 llbot-login-state.js，与 status.js 共用。
  const login = await checkLoginState();
  // 启动宽限：端口不通这一种红，在 llbot 还没起完时降级成「启动中」——见 llbotBootAgeMs 注释。
  // 只摘这一种：登错号 / 重试循环那些红是「起来了但不对」，与起没起无关，照旧判红。
  // 2026-09-13 补 `restarting`：watch 自己重启 llbot 时，「杀旧进程 → 新进程写下第一份日志」之间
  //   有约 4~6 秒是"端口不通、而最新日志还是旧进程那份"——光看 llbotBootAgeMs() 会算成"起了很久
  //   却不通"→ 判红 → 在重启窗口里弹一个假气泡（每次重启约 7% 概率撞上）。刚重启过就一样算启动中。
  const restarting = Date.now() - lastSignRestart < LLBOT_STARTUP_GRACE_MS;
  const booting = login.state === 'red' && !login.portUp && (restarting || llbotBootAgeMs() < LLBOT_STARTUP_GRACE_MS);
  const loginKey = booting ? 'booting' : login.state;
  const onebotPort = login.portUp;   // 端口单留一份给下面的自动登录门——那是"进程起没起"，与"登录没登录"是两件事
  // 给常驻扫码页读的那份快照（2026-10-02）。**在这里写**，因为 `loginKey` 是这一轮判定的最终结论
  //   （含启动宽限那一层降级）—— 页面要是自己再看 login.state，绿档横幅与 watch 的日志就会各说各话。
  //   text 用 describeLoginState 的措辞（那一个函数同时供 status.js 与控制台用，别再造第三份说法）。
  //   ⚠️ booting 那档**不借 describeLoginState 的措辞**：它这一档下面压着的 login.state 是 red，
  //   照抄会得到"正在启动：:3001 端口不通"——把宽限期内的正常现象说成了故障的原因。
  lastLoginInfo = {
    state: loginKey,
    text: booting ? '刚启动，宽限期内（:3001 还没开是正常的，最多等 2 分钟）' : describeLoginState(login),
    at: Date.now(),
  };
  const webui = await checkPort(findWebuiPort());
  // 「llbot 进程还在不在」（2026-09-19）—— 只在端口已经全不通时才去查进程表：每轮都查等于每分钟
  //   起一个 PowerShell，而 llbot 健康时完全没必要。短路由外层条件负责，纯判据在 llbot-process.js。
  //   pids 为 null（查询失败）时 isLLBotProcessGone 恒为 false ⇒ 查不到**不拉起**，见那里的注释。
  const llbotPids = (!booting && !onebotPort && !webui) ? findLLBotPids(psRun) : null;
  const llbotGone = isLLBotProcessGone({ booting, onebotPort, webui, pids: llbotPids });
  // 诊断（2026-09-19 深夜）：23:39:18 杀掉 llbot 后，watch 在 23:40 / 23:41 两轮里**没有拉起它**。
  //   ⚠️ **事后归因**：真因不在这一段，而在 `restartLLBot` **第一行的冷却闸门**——它对所有 reason
  //   生效，23:33:17 那次 `-10003` 重启把额度占到 23:48:17，于是 `process-gone` 被无声 return 吃掉。
  //   （当时先怀疑过这里：booting / onebotPort / pids 三个前提都被证据排除，只剩 webui 没见过真值，
  //   还怀疑过 healthCheck 根本没走到这行；两条都不是。**先读调用链、别先怀疑被判据挡住**，
  //   这一晚在"真因在被调用方、而我在调用方找"上面栽了一次。）
  //   这段仍然留着：判红且端口全不通时把四个前提原样打出来，下次一眼看到是谁挡的，不用再猜。
  //   ⚠️ 只在"llbot 不通"时打（每分钟一轮的健康检查里这条件平时恒假），不会刷屏。
  if (!onebotPort && !webui) {
    console.log(`[watch] 🔎 llbot 进程判据输入: booting=${booting} onebotPort=${onebotPort} webui=${webui}`
      + ` pids=${llbotPids === null ? 'null(查不到)' : JSON.stringify(llbotPids)}`
      + ` → llbotGone=${llbotGone}（登录态 ${login.state}, 重试 ${login.retries}）`);
  }
  const filter = await checkPort(ports.filter);
  const ccconnect = checkCCConnect();
  const claudeCode = checkClaudeCode();

  // ── sign 通路探针（2026-09-28 收口，(B)）：Clash :7897 ─────────────────────────
  // 它是本文件里**唯一一条"看未来"的判据**：其余四套都是"看日志里已经出了什么事"，而 :7897 一死，
  //   日志里还没出事、cyx 也还活着 —— 坏掉的是"他重新登录的能力"，要等到真需要重启那一刻才炸。
  //   2026-09-28 21:05–21:26 正是写照：`✅ 全部正常` 与"代理死着"并存了半小时，无人察觉。
  // 后果不是"少一条提示"：那一刻起，任何一次掉线都**回不来**（连有会话文件的恢复也过不去）。
  // 状态行**每次翻转都写** health.log；喊人只在**转不通**时发，另有自己的节流 ——
  //   "恢复了"不喊：cyx 能重登录不是 lzt 需要知道的事（同 09-28「他回来了」那封的处置）。
  const proxyUp = await signProxyAlive();
  if (proxyUp !== lastProxyState) {
    const from = lastProxyState === null ? '启动' : (lastProxyState ? '通' : '不通');
    const t = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    if (proxyUp) {
      // ⚠️ "启动 → 通"**不许说"已恢复"**：那是每次开机的正常态，说成"恢复"会让人以为刚出过事
      //   （本仓对"拿一句听着合理的错话指方向"零容忍）。只有"不通 → 通"才配得上"恢复"。
      const worded = lastProxyState === false
        ? `✅ Clash :${SIGN_PROXY_PORT} 已恢复（不通 → 通）—— sign 通路可用，重启 LLBot 又安全了`
        : `✅ Clash :${SIGN_PROXY_PORT} 在听（sign 通路可用）`;
      console.log(`[watch] ${worded}`);
      writeHealthLog(`[${t}] ${worded}\n`);
    } else {
      console.log(`[watch] 🔴 Clash :${SIGN_PROXY_PORT} 不通（${from} → 不通）—— sign 通路已断：`
        + `cyx 现在只能靠现有登录撑着，一掉线就回不来`);
      writeHealthLog(`[${t}] 🔴 Clash :${SIGN_PROXY_PORT} 不通 —— sign 通路断着（LLBot 的登录/恢复/出码都走它）：`
        + `cyx 此刻只能靠现有登录撑着，**一旦掉线就再也登不回来**（有会话文件也不行）。`
        + `先把 Clash Verge 起起来 —— 恢复顺序 Clash → LLBot → watch\n`);
      if (Date.now() - lastProxyAlertAt > PROXY_ALERT_COOLDOWN) {
        lastProxyAlertAt = Date.now();
        alertHuman(`Clash 没在跑，cyx 的"重登录"能力已断`,
          `Clash Verge（:${SIGN_PROXY_PORT}）不在，LLBot 的 sign 通路是断的：cyx 现在还醒着、还能聊天，`
          + `但**下一次掉线他回不来**（会话恢复和新二维码都要 sign）。\n`
          + `不用现在做什么紧急的事：想让这条路稳着，把 Clash Verge 起起来即可（cyx 不必重启）。`);
      }
    }
    lastProxyState = proxyUp;
  }

  // -10003 优先于 sign 过期判定：会话疑似作废时也会零星打 sign 类报错，别被带偏去走 quick-login。
  // 2026-09-19：两种命中**现在都保留会话文件**，只重启不改名（见 checkDeadSession 的长注释）：
  //   dead-session-suspect → 日志里有 -10003，但判据有歧义（可能只是签名没签上）
  //   sign-network         → sign 握手断在先，会话根本没被送去验证过
  //   两者重启后 LLBot 都会用原会话重试，恢复成功即自动登录（**不必扫码**）。
  // ── 会话存档（2026-09-19）：把「每次掉线 = 一次人工扫码」压成「只有会话真被作废才扫码」 ──
  // 绿 = 唯一有证据"凭据健在"的时刻，就在此刻留档。内容没变不重复存（见 session-snapshot.js），
  // 所以挂在每分钟一轮的心跳上不会刷出垃圾。
  if (loginKey === 'green') {
    // 绿 = 这一轮红档结束了，自愈闸门复位，下次掉线可以再自愈一次
    loginHealAt = 0;
    loginLoopKey = null;
    const snap = snapshotIfChanged({ dataDir: LLBOT_DATA_DIR, uin: qq.cyx });
    if (snap.taken) {
      const meta = inspectLive({ dataDir: LLBOT_DATA_DIR, uin: qq.cyx }).meta;
      console.log(`[watch] 📸 会话快照已更新（${path.basename(snap.path)}，${snap.bytes}B${meta && meta.nick ? '，' + meta.nick : ''}）`);
    }
    // 已证伪态的**唯一**解除点（见 checkDeadSession）：登录成功即解冻，下次顶号还能再判一次。
    // ⚠️ 放在 snapshotIfChanged **之后**：watch-selfheal.test.js 用「green 与 snapshot 紧邻」钉住
    //   "只在绿档留档"，插在中间会把那个间距撑破、报一个与本次改动无关的假红（本次已栽一次）。
    if (deadSessionProven) {
      console.log(`[watch] ✅ 会话已恢复（登录成功）—— 解除"已证伪"冻结，重启闸门恢复`);
      deadSessionProven = false;
      deadSessionProvenAt = 0;
    }
    // 卡死兜底那面旗在**同一个复位点**解除（2026-09-27）—— 它同样只有一个解除条件：登录成功。
    //   ⚠️ 刻意**不**跟着 checkSessionStuck 的清零一起解除：清零说的是"这 30 分钟的证据没了"
    //   （sign 抖一下、或会话文件被 KickNT 硬删），**不是**"会话活了"。解冻会立刻把 15 分钟一轮的
    //   自动重启放回来，正在扫码的人被换码 —— 而反方向的代价（文件没了、存档还原那条路被压住）
    //   在冻结那一刻就已经喊人去扫码了，人的动作不会因此多一步。宽严不对称，理由是那个更贵的代价。
    if (sessionStuckProven) {
      console.log(`[watch] ✅ 会话已恢复（登录成功）—— 解除"卡死兜底"冻结，重启闸门恢复`);
      sessionStuckProven = false;
      sessionStuckProvenAt = 0;
    }
    // ⚠️ 扫码页**不在这里收摊了**（2026-10-02 起常驻，见 qr-serve.js 文件头）。
    //   从前这里是唯一的生产 stopQrServe()：登录成功即收，免得挂着一张过期的码。
    //   现在页面自己会翻成"✅ 不需要扫码"并把那张残留的码藏起来 —— 两条理由：
    //   ① 那正是最该开着它的时刻（2026-10-02 的实事：LLBot 陷在死会话恢复循环里、**不产生任何码**，
    //      watch 判的是"有歧义"档 ⇒ 按旧规则页面根本不会出现，而上面那个按钮是唯一能救它的东西）；
    //   ② 收摊还有个更硬的坏处：**旧标签页会失效**（收摊即作废口令），人正开着的那一页连按钮都点不动了。
  }

  // llbotGone 时不查死会话：checkDeadSession 一旦命中就**占用 15 分钟冷却额度**（见其注释），
  //   而进程不在时我们走的是另一条路 —— 白占额度会让紧接着来的真死会话被静默吞掉。
  // kick 从 login 里取（llbot-login-state.js 的 scanLoginLoop 已经在扫 `[Kick]`，且带同样的进程门）
  // —— **不在这里另扫一遍**：判据存两份必漂移（09-12 的教训）。
  const dead = llbotGone ? null : checkDeadSession(login.kick, login.kickAny);
  // 判「进程整个没了」**优先于**全部日志类判据：进程都不在了，日志里那些 sign / -10003 痕迹是
  //   **临死前**写的，拿它当病因就把一次崩溃记成"sign 网络错误"（真因与记录不符，正是这一晚反复踩的坑）。
  //   顺带：进程死了不写日志 ⇒ login.retries 恒 0 ⇒ 下面「登录重试循环」那一档永远不触发 —— 只有这里接得住。
  if (llbotGone) {
    restartLLBot('process-gone');
  } else if (dead && dead.noRestart) {
    // 已证伪（会话被顶号作废）：**不重启**。重启必然失败，且每次都把正在扫的那张码换掉。
    // 冻结的解除只有一条路：登录成功（见上面 loginKey==='green' 处的复位）。
    // 这里刻意**不写日志**：判定那一刻已经写过 health.log + 气泡，冻结期间每分钟再写一行就是刷屏
    //   —— 正是这次事故里"重启重试"那行每小时写 4 遍、把真相淹掉的形态。
  } else if (dead) {
    restartLLBot(dead.reason);   // 'sign-network' | 'dead-session-suspect'
  } else if (checkSignExpiry()) {
    restartLLBot('sign');
  } else if (loginKey === 'red' && login.retries >= LOOP_THRESHOLD && !booting) {
    // ── 2026-09-19 新增：这一档此前**没有任何动作** ─────────────────────────
    // 症状长这样：llbot 进程活着、WebUI 在、:3001 甚至还在监听，但协议层每 5 秒
    //   `Specified login uin: …, will try qq-session-<uin>.json` 重试一次、永远登不上。
    // 为什么以前没人管：`checkDeadSession` 只认 `-10003`、`checkSignExpiry` 只认 `[E] sign`，
    //   而 20:35 那次 kick 两者都没有（`[Kick] code=0 (未知) title="" desc=""`）——
    //   于是 20:36 判红之后 **40 分钟按兵不动**，只弹了一个气泡，cyx 全程掉线。
    //   下面那个「webui && !onebotPort」的自动登录块也进不去，因为 :3001 **是**通的。
    // 动作 = 先尽量把凭据补回来，再整进程重启让它拿原会话去试。
    //   llbot.js 收到 KickNT 会 `deleteSession()` **硬删** qq-session-<uin>.json（源码实证），
    //   文件没了 quick-login 就无源可用——还原存档正是补上这一步。
    //
    // ⚠️ **一轮红档只自愈一次**（`loginHealAt` 闸门）。这不是保守，是必须：
    //   还原成功之后活文件就**存在**了，于是下一分钟 `restoreNewest` 返回 `live-exists`
    //   → `canTry` 又为真 → 又重启……**每分钟重启一次、永远不停**，而且因为 `canTry`
    //   分支不走 alert，**人永远收不到气泡**。那正是本仓反复踩的"看起来在自愈、
    //   实际在空转"的形态。所以：自愈一次 → 给 5 分钟宽限看它能不能登上去 → 还红就**喊人**。
    const HEAL_GRACE_MS = 5 * 60 * 1000;
    if (loginHealAt && Date.now() - loginHealAt < HEAL_GRACE_MS) {
      // 刚自愈过，给 LLBot 时间自己登；这轮静默（否则每分钟刷一条日志）
    } else if (loginHealAt) {
      // 自愈过、宽限期也过了，还是红 ⇒ 不是"凭据丢了"能解释的：这份会话大概真被服务端作废了
      if (loginLoopKey !== 'heal-exhausted') {
        loginLoopKey = 'heal-exhausted';
        const nowE = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
        console.log('[watch] ⚠️ 还原存档并重启后仍登不上 → 停止自动重试（再重启只会不停换码），只能人工扫码');
        writeHealthLog(`[${nowE}] ⚠️ LLBot 登录重试循环：已还原会话存档并重启，${Math.round(HEAL_GRACE_MS / 60000)} 分钟宽限内仍未登上 → ` +
          `这份会话很可能真被服务端作废了（本地文件完好、破解不开不是原因）→ 只能人工扫码一次。\n`);
        alertNeedScan('LLBot 还原了会话凭据、也重启过了，还是登不上 → 大概真被服务端作废了，需要扫码一次');
      }
    } else {
      const r = restoreNewest({ dataDir: LLBOT_DATA_DIR, uin: qq.cyx });
      if (r.restored) {
        const nowR = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
        console.log(`[watch] ♻️ 会话文件缺失 → 已从存档还原（${path.basename(r.from)}，${r.bytes}B` +
          `${r.meta && r.meta.nick ? '，' + r.meta.nick : ''}）`);
        writeHealthLog(`[${nowR}] ♻️ 会话文件缺失（llbot 收到 Kick 会硬删）→ 已从存档还原 ${path.basename(r.from)}，重启重试（无需扫码）\n`);
      }

      // **有东西可试才重启**（2026-09-19）：`loadSession()` 拿不到会话文件时，llbot.js 是**直接
      //   fall-through 到扫码**（源码实证：`if (persisted) {...}` 整块跳过 → 出码）。
      //   所以在「没有活文件、也没有可用存档」时重启 LLBot，**必然**只是再出一张码：
      //   对恢复零帮助，却会把正在扫码的人手里的码换掉（本仓记过的坑）。
      //   而且重试循环每 5 秒稳定打印 `Specified login uin: …`，本身就证明循环没卡死 ——
      //   它只是没凭据可登。此时唯一有意义的动作是**喊人**，不是重启。
      //   两种情况才值得重启：① 刚还原出凭据（LLBot 有新的东西可试）；② 活文件本来就在
      //   （那是 LLBot 自己的恢复通道走不通了，重启一次是对症的）。
      const canTry = r.restored || r.reason === 'live-exists';
      if (canTry) {
        loginHealAt = Date.now();
        loginLoopKey = null;
        restartLLBot('login-loop');
      } else if (loginLoopKey !== r.reason) {
        loginLoopKey = r.reason;
        const nowN = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
        console.log(`[watch] ⚠️ 登录重试循环且无凭据可试（${r.reason}）→ 不重启（重启只会再出一张码），只能人工扫码`);
        writeHealthLog(`[${nowN}] ⚠️ LLBot 登录重试循环，且本地既无会话文件也无可用存档 → ` +
          `重启无意义（llbot 无凭据必然落到扫码），只能人工扫码。此后一旦登录成功即会自动存档，下次掉线即可自愈。\n`);
        alertNeedScan('LLBot 登不上且本地无可用凭据（会话文件被 Kick 删掉、也没有存档）→ 需要扫码一次；' +
          '扫完会自动存档，之后掉线就能自愈了');
      }
    }
  }

  // 绑定守卫（2026-09-15）：唯一一条主动判据，直接问服务端 token 绑着谁（见 checkTokenBindingGuard）。
  // 不 await —— 它是外网请求（最长 10s），健康检查每 60s 一轮，不该被它拖住；模块内部已保证
  // 任何失败都归到 unknown 档而不 throw，这里再兜一层，免得将来改动把整轮体检带崩。
  checkTokenBindingGuard().catch(e => console.log(`[watch] (绑定守卫异常: ${e.message})`));

  // 告警搬到下面「登录态变化」那道门里喊（2026-09-13）：以前只在 checkLoginState() 里喊
  //   `retries >= LOOP_THRESHOLD` 这一种，于是另两种**确定坏**的红——登错号、以及停在扫码页
  //   (:3001 一直不通)——全程静默：health.log 里有、桌面无气泡，人只能靠自己发现 cyx 不回消息。
  //   挂在变化门上还顺手解决了"每 60s 重复喊同一条"的问题。

  // 登录态变化**单独记一行——必须挂在下面 `ok !== lastHealthOk` 那道门之外**。
  // 那道门只在 ok 变化时开；而被顶号后 ok 可能一直为真（假绿），连一行都不会留，
  // 这正是 09-12 事故监控全程失明的机制（23:28:34 被顶号，23:31:07 还在写「心跳 #80 — 正常」）。
  if (loginKey !== lastLoginState) {
    const from = lastLoginState || '启动';
    const mark = loginKey === 'green' ? '✅' : loginKey === 'booting' ? '⏳' : loginKey === 'yellow' ? '⚠️' : '🔴';
    const desc = loginKey === 'booting'
      ? `启动中（:${ports.llbot} 尚未监听，llbot 还在起，宽限 ${Math.round(LLBOT_STARTUP_GRACE_MS / 1000)}s）`
      : describeLoginState(login);
    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    console.log(`[watch] LLBot 登录态 ${from} → ${loginKey}: ${desc}`);
    writeHealthLog(`[${now}] ${mark} LLBot 登录态: ${desc}\n`);

    // ── 漏话回收（④「不丢话」，2026-09-28）─────────────────────────────────────
    // 挂在**状态变化门**里，与气泡同一个理由：转移那一刻才动作，不重复刷。
    // ⚠️ 放在 `lastLoginState = loginKey` **之前** —— 下面判"是不是从绿转出去的"用的就是它，
    //   写在后面会让旧值永远是新的、起点永远记不上（这类"读到自己刚写的值"的错在本仓出现过）。
    {
      const wasGreen = lastLoginState === 'green';
      const firstLook = lastLoginState === null;
      if (loginKey === 'green') {
        if (outageSeen) {
          const ms = downSince ? Date.now() - downSince : null;
          // 捞掉线窗口里漏掉的 lzt 消息（水位线自限：没漏就什么都不做，短抖动因此天然不响）。
          //   （为什么不走 :3003 inject：那落的是 qq:0/s56 系统会话，cyx 根本读不到。详见 appendMissedEntries 注释）
          //   ⚠️ 不 await：里面要拉一次服务端历史（硬超时 5s + 退避重试），健康检查每分钟一轮、
          //     不该被它拖住；整条链路自己吞错（与下面 checkTokenBindingGuard 同一处置）。
          recoverMissed({ ms }).catch((e) => console.log(`[watch] (漏话回收异常: ${e.message})`));
          outageSeen = false;
          downSince = 0;
        } else if (firstLook) {
          // ⚠️ **watch 自己也在掉线期间死过**这一档（2026-09-28 现场发现）：人扫完码才把 watch 拉起来、
          //   或 watch 崩在掉线窗口里 —— 那时"红→绿"那一次转移发生在 watch 看不见的时候，
          //   outageSeen 永远是 false ⇒ 上面那支整个不跑 ⇒ 那段窗口的漏话**永远**捞不回来。
          //   只靠"回执"那套判据是看不见这一档的：它本来就是"看日志里已经出了什么事"，
          //   而 watch 不在场时，日志里发生了什么它一条也不知道。
          //   所以这里不判起点、直接扫一遍：**没漏就什么都不做**（水位线自限）；
          //   起点不可知 ⇒ ms:null ⇒ 回放抬头不报时长。
          recoverMissed({ ms: null }).catch((e) => console.log(`[watch] (漏话回收异常: ${e.message})`));
        }
      } else if (wasGreen || firstLook) {
        outageSeen = true;
        // 从绿转出去：起点就是现在。**起来时就已经是坏的**（firstLook 非绿）：起点不可知，记 0。
        downSince = wasGreen ? Date.now() : 0;
      }
    }

    lastLoginState = loginKey;

    // 确定坏 → 喊人（宽限期内不喊，那只是还没起完）。挂在"变化"门上，转红那一刻才喊，不重复刷。
    // 例外（2026-09-19）：**进程整个没了这一种不弹气泡** —— alertNeedScan 的文案写死了
    //   "→ 需人工扫码（手机 QQ 用 cyx …）"，而这一档拉起就自动登录（会话文件在），根本不用扫码；
    //   弹了只会半夜把人赶去扫一次多余的码。自动拉起**失败**时另有出口（restartLLBot 末尾那条
    //   process-gone 告警），所以这里静音不会变成静默。
    if (loginKey === 'red') {
      if (llbotGone) console.log('[watch] LLBot 进程不在 → 已在自动拉起，不弹"需扫码"气泡');
      // 已证伪（被顶号）时也**不弹这个通用气泡**（2026-09-20 加）：同一 tick 里 checkDeadSession
      //   已经弹过一条**更具体**的（"被异地登录顶号，会话已作废 → 打开 :3099 扫"）。两条同分钟
      //   出去，人不知道信哪个；而这条是通用文案，信息量严格更少。
      //   与 checkSessionStuck 同一处置（见下面 `!deadSessionProven` 那行）——理由也是同一个：
      //   重复喊只会稀释那条真正可操作的告警。
      else if (deadSessionProven) console.log('[watch] 已冻结（会话被顶号）→ 不弹通用"需扫码"气泡（专用气泡已发）');
      // 卡死兜底冻结同理（2026-09-27）—— 专用气泡里带 :3099 地址，通用那条严格更少。
      else if (sessionStuckProven) console.log('[watch] 已冻结（卡死兜底）→ 不弹通用"需扫码"气泡');
      else alertNeedScan(loginTroubleReason(login, scanQrWait()));
    }
  }

  // 卡死兜底（2026-09-19）：接住"永不自动隔离"留下的那一档 —— 会话文件在、sign 通路干净、
  //   却连续 30 分钟登不上 → 认定会话真死，**喊人**（仍然不改名）。放在这里是因为它需要 loginKey。
  // 宽限期内（booting）**跳过判定但不清零**：清零会带来一个坏性质 —— 反复重启却始终登不上
  //   恰好就是本兜底要抓的那种病，如果每次重启都清零，它反而永远攒不满 30 分钟、永远不喊。
  //   真正的清零只有三个正当理由（已登录 / 没有会话文件 / sign 报错），都在函数内部。
  // 已证伪时**跳过卡死兜底**：它喊的是"大概率真死会话、需人工扫码"，而这一档**已经确定**了，
  //   再说一遍只是稀释那条真正可操作的告警（这次事故里 00:55 / 01:12 / 05:01 三次正确喊话，
  //   正是被淹没在每小时 4 遍的"重启重试"里）。
  if (!booting && !deadSessionProven) checkSessionStuck(loginKey);

  // 宽限期内不去 quick-login：llbot 的 WebUI 常比 :3001 早开（08:09:42 vs 08:09:51），
  //   中间这段"webui 在线但未登录"是**正常启动过程**，不是登不上——此刻戳 quick-login 是白打，还会刷日志。
  if (!booting && webui && !onebotPort && Date.now() - lastAutoLoginAttempt > AUTO_LOGIN_COOLDOWN) {
    // 同样要先有可恢复的会话文件（见 hasRestorableSession）——webui 在线 ≠ 有东西可恢复。
    // 旧代码在这里无条件打 20 次：会话作废/停在扫码页时就是**纯粹的 quick-login 风暴**
    //   （09-13 实测 20 次/2 分钟、~600 次/小时，且每次都让 LLBot 重出一张码，正在扫的人被反复换码）。
    lastAutoLoginAttempt = Date.now();   // 无论打不打，都推后下一轮，免得每个健康检查周期都刷一行
    if (hasRestorableSession()) {
      console.log('[watch] 🔧 检测到 LLBot WebUI 在线但未登录，尝试自动登录...');
      autoLoginLLBot(20, 3000);
    } else {
      console.log('[watch] ⏭ 不尝试 quick-login：本地没有可恢复的会话文件（qq-session-<uin>.json 不在），只能人工扫码');
    }
  }

  if (!filter) {
    restartFilter();
  } else if (!ccconnect) {
    restartCCConnect();
  } else {
    checkStuckSession();
  }

  // ok 的含义收紧了：**绿必须有证据**。旧式 `onebot && …` 里的 onebot 只是"端口通"，
  // 被顶号时恒真 → 假绿。现在只有拿到 `qq-session-<cyx>.json` 才算绿。
  const othersOk = filter && ccconnect && claudeCode;
  const ok = loginKey === 'green' && othersOk;
  const llbotMark = loginKey === 'green' ? '✅' : loginKey === 'booting' ? '⏳' : loginKey === 'yellow' ? '⚠️' : '❌';

  // 宽限期内**只记状态、不写行**：写行会留一条开机噪声 ❌；而若干脆不动 `lastHealthOk`，
  //   它初值是 `true`，等 llbot 起来 ok 也变 true 时 `!==` 判等 → 反而把该有的「✅ 全部正常」
  //   一起吞掉。故记成"未就绪"(false)，起来后照常写 ✅；宽限期过了仍没起来 → 写 ❌。
  if (booting) {
    lastHealthOk = false;
  } else if (ok !== lastHealthOk) {
    lastHealthOk = ok;
    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const detail = ok ? '全部正常' : `LLBot:${llbotMark} Filter:${filter ? '✅' : '❌'} CC:${ccconnect ? '✅' : '❌'} Claude:${claudeCode ? '✅' : '❌'}`;
    const line = `[${now}] ${ok ? '✅' : '❌'} ${detail}\n`;
    console.log(`[watch] 健康状态变化: ${detail}`);
    writeHealthLog(line);
  }

  // ④ 那两个待办的续跑（洞 1 拉失败续试 / 洞 2 回放重投）。挂在这里而不是新开定时器：
  //   本仓已有"setInterval 的 async 回调长于间隔就叠起来跑"的坑，多一个定时器就多一处要防的叠。
  await drainMissedRecall();

  if (healthCheckCount % 10 === 0) {
    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    // 黄（登录态未知）不写成「异常」：LLBot 暖机/等在扫码页时会短暂进这一档，
    // 一个字之差决定人要不要半夜爬起来——未知就说未知，别升级成故障。
    const hb = booting ? '启动中（LLBot 尚未监听）'
      : !othersOk ? '异常'
        : loginKey === 'green' ? '正常'
          : loginKey === 'yellow' ? '正常（LLBot 登录态未知 ⚠️）'
            : '异常';
    writeHealthLog(`[${now}] 心跳 #${healthCheckCount} — ${hb}\n`);
  }
}

// === 启动 ===
acquireLock();
process.on('exit', releaseLock);
// 两条信号路径也各收一次扫码页（同 checkShutdownFlag 的理由：页面托在本进程里）。
//   ⚠️ 这两行从前是**逐字重复**的两条箭头函数（改一条忘一条 = 两条信号行为不一致）。收成一个
//   shutdown() 两个人共用；退出顺序照旧：先冲待写的对话，再收页面，最后放锁退出。
function shutdown() {
  flushPendingLzt(true);
  try { stopQrServe(); } catch (e) { /* ignore */ }
  releaseLock();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[watch] v2 开始监听 LLBot 日志...`);
console.log(`[watch] 日志目录: ${LOG_DIRS.join(', ')}`);
console.log(`[watch] lzt: ${LZT_QQ}  cyx: ${CYX_QQ}`);
console.log(`[watch] 输出: ${CONV_LOG}`);
console.log(`[watch] Checkpoint: ${CHECKPOINT}`);
console.log(`[watch] 健康检查: 每 ${HEALTH_CHECK_MS / 60000} 分钟 → ${HEALTH_LOG}`);

loadCheckpoint();
console.log(`[watch] Checkpoint 已加载: ${Object.keys(checkpoint.files).length} 个文件, ${checkpoint.unDistilled} 条待提炼`);

// === 扫码页常驻（2026-10-02）===
// 从"两档判决时才拉起来"改成"watch 活着就一直开着"，理由见 qr-serve.js 文件头：
//   最需要这个页面的那一刻（LLBot 不产生码、判的是"有歧义"档）恰恰是旧规则下它不出现的时刻。
// ⚠️ 必须走收口函数 startScanPage()，**不许裸调 startQrServe**（qr-serve.test.js 静态钉着）——
//   裸调会漏掉 uin / dataDir，那个按钮就变成"点了报错"。
// ⚠️ 放在首轮 healthCheck() **之前**：这一行不依赖登录态（页面读不到时会显示"登录态还没判出来，
//   最多等 1 分钟"），先摆上页面比先判登录态有用 —— 首轮 healthCheck 要跑几秒到几十秒。
// ⚠️ 幂等：那两档判决回头再调 startScanPage() 只会拿到"已在运行"。
// 失败**不拦启动**：扫码页是救急通道，不是 watch 的立命之本（绑不上就写 health.log，见 onBindError）。
try {
  const qr = startScanPage();
  console.log(`[watch] 📱 扫码页常驻: ${qr.url}（${qr.note}）`);
} catch (e) {
  console.log(`[watch] ⚠️ 扫码页常驻失败: ${e.message}`);
}

logModelConfig();
scan();
healthCheck();
checkDistillOnStartup();
setInterval(() => scan(), 5000);
setInterval(healthCheck, HEALTH_CHECK_MS);
