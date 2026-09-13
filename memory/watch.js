// 对话监听器 v2 — checkpoint 文件驱动，多文件扫描，PMHQ 兼容
// 所有状态落盘，不依赖内存。重启不丢进度。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const http = require('http');
const { spawn, execSync } = require('child_process');
const { isDistillRunning: isDistillRunningByPid } = require('./distill-liveness');
const { judgeLoginState, describeLoginState, readSessionUins, LOOP_THRESHOLD } = require('./llbot-login-state');
// 死会话/停在扫码页的判据在 dead-session-detect.js（2026-09-13 外置）—— 回归测试 require 的是同一份
const { scanDeadSession, scanQrWait, quarantineSession, DEFAULT_DATA_DIR: LLBOT_DATA_DIR } = require('./dead-session-detect');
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

// 当前内存状态（只是缓存，真相在 checkpoint）
let checkpoint = null;     // 从文件加载的 checkpoint 对象
// 最近一条 lzt 消息 { text, time } 持久化在 checkpoint.pendingLzt——
// 无 cyx 回复也能单独落库（不丢最后一句），且 watch 重启后不丢失
let distilling = false;    // 是否有 distill 进程在跑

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
    const tmp = CHECKPOINT + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(checkpoint, null, 2), 'utf8');
    fs.renameSync(tmp, CHECKPOINT);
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
function appendToLog(pair) {
  try {
    if (!fs.existsSync(MEMORY_DIR)) {
      fs.mkdirSync(MEMORY_DIR, { recursive: true });
    }
  } catch (e) {
    console.error('[watch] 无法创建记忆目录:', e.message);
    return false;
  }

  const now = new Date();
  // 日期头用上海时区（与 distill.js 的 todayCN 对齐）——旧 toISOString().slice(0,10) 取 UTC 日期，
  // 凌晨 0-8 点（中国时间）的聊天会被落进前一天的日期头（M2-3）。
  const dateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });

  function tsNow() {
    return `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`;
  }

  const active = getActiveLogPath();
  // 读现有内容（只读，不修改已写内容）
  let content = '';
  try {
    if (fs.existsSync(active)) content = fs.readFileSync(active, 'utf8');
  } catch (e) { /* 文件不存在则重头写 */ }

  const todayHeader = `## ${dateStr}`;
  let newContent = '';
  if (!content.includes(todayHeader)) {
    newContent += `\n\n${todayHeader}\n\n`;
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
  newContent += entry + '\n';

  // 原子写入：读-追加-写临时文件-rename
  const tmpPath = active + '.tmp';
  fs.writeFileSync(tmpPath, content + newContent, 'utf8');
  fs.renameSync(tmpPath, active);

  checkpoint.unDistilled++;
  const timeStr = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const lztPreview = pair.lzt ? `lzt("${pair.lzt.slice(0, 20)}...")` : '(孤儿出站)';
  const cyxPreview = pair.cyx ? ` → cyx("${pair.cyx.slice(0, 20)}...")` : '';
  console.log(`[watch] ${timeStr} — #${checkpoint.unDistilled} 已追加: ${lztPreview}${cyxPreview}`);

  return true;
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
  if (!shouldTrigger) {
    const lastMsgTime = getLastMessageTime();
    if (lastMsgTime) {
      const idleMins = (Date.now() - lastMsgTime) / 60000;
      if (idleMins >= DISTILL_IDLE_MINUTES) {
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

  console.log(`[watch] 🧠 触发记忆提炼 (${reason})`);
  checkpoint.distilling = true;
  checkpoint.lastDistill = new Date().toISOString();
  distilling = true;
  saveCheckpoint();

  // 有未提炼的新对话时强制提炼（distill 有"今日已提炼"检查，不带 --force 可能跳过新对话）
  const distillArgs = [DISTILL_SCRIPT];
  if ((checkpoint.unDistilled || 0) > 0) distillArgs.push('--force');
  const child = spawn(process.execPath, distillArgs, {
    stdio: 'inherit',
    cwd: __dirname
  });
  child.on('exit', (code) => {
    console.log(`[watch] 提炼完成 (exit ${code})`);
    if (code === 0) {
      checkpoint.unDistilled = 0;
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
      [path.join(__dirname, 'chapter-card.js'), '--archive', archivePath, '--title', String(title || '')],
      { detached: true, stdio: 'ignore' });
    child.unref();
    console.log('[watch] 📇 章节卡生成已后台启动');
  } catch (e) {
    console.error('[watch] 章节卡生成启动失败:', e.message);
  }
}

// 检查 distill 进程是否还在运行（issue 04：PID 文件判活，不再靠「系统里有没有 node 进程」）
function isDistillRunning() {
  return isDistillRunningByPid(isAlive);
}

// === 启动时检查 — 条件④ ===
function checkDistillOnStartup() {
  if (checkpoint.distilling) {
    // 上次可能 crash 了
    if (!isDistillRunning()) {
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
  const distillArgs = [DISTILL_SCRIPT];
  if ((checkpoint.unDistilled || 0) > 0) distillArgs.push('--force');
  const child = spawn(process.execPath, distillArgs, {
    stdio: 'inherit',
    cwd: __dirname
  });
  child.on('exit', (code) => {
    console.log(`[watch] 追炼完成 (exit ${code})`);
    if (code === 0) {
      checkpoint.unDistilled = 0;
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
function killLLBotAll() {
  try {
    const psCmd = "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*llbot.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
    execSync(`powershell -NoProfile -Command "${psCmd}"`, { timeout: 10000, stdio: 'ignore' });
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
const STUCK_RESTART_LIMIT = 3;
let stuckRestartKey = null;
let stuckRestartCount = 0;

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

    lastStuckRestart = Date.now();
    // 2026-09-03 熔断计数：判断是否同一条消息反复卡死
    const contentKey = String(last.content || '').trim();
    if (contentKey === stuckRestartKey) stuckRestartCount++;
    else { stuckRestartKey = contentKey; stuckRestartCount = 1; }
    const mins = Math.round(elapsed / 60000);
    const preview = String(last.content || '').slice(0, 40);
    const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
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

    // 只杀 cc-connect 拉起的 cyx claude（子进程），不杀用户自己的交互会话（2026-08-10 精准清理）
    try { execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'claude.exe' -and $_.CommandLine -like '*cc-connect-system.md*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`, { timeout: 10000, stdio: 'ignore' }); } catch {}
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
    const newestLzt = readNewestLztMsg();
    const replayContent = newestLzt || (typeof last.content === 'string' ? last.content : null);
    if (stuckRestartCount >= STUCK_RESTART_LIMIT) {
      // 熔断：同一消息连卡 STUCK_RESTART_LIMIT 次，重试无效（坏 turn / 坏上下文），停止回放，避免无限重启空转。
      // cyx 保持健康待机，等 lzt 下一条新消息自然驱动回复。
      try {
        fs.appendFileSync(HEALTH_LOG, `[${now}] ⚠️ 死锁熔断 — "${preview}" 连续 ${stuckRestartCount} 次卡死，停止回放（等 lzt 新消息驱动）\n`);
      } catch {}
    } else if (replayContent) {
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
      console.log(`[watch] ⏳ LLBot 启动暖机噪声 ${wedgeCount} 条，但最后一次 sign 报错之后已自愈 — 不重启`);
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

// 返回 'handled' = 已处理死会话、调用方应重启 llbot；false = 未命中
function checkDeadSession() {
  if (Date.now() - lastDeadSessionHandledAt < SIGN_CHECK_COOLDOWN) return false;

  const r = scanDeadSession();
  if (!r.dead) return false;

  lastDeadSessionHandledAt = Date.now();
  const { note } = quarantineSession({ uin: qq.cyx });
  const at = new Date(r.hitAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  console.log(`[watch] 🔴 检测到死会话 (${r.hits} 条 -10003，最早 ${at}) — ${note}，将重启 LLBot 走干净扫码`);
  alertNeedScan(`cyx 的登录会话已被 QQ 作废（${at} · ${note}）`);
  return 'handled';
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
function alertNeedScan(why) {
  const msg = `${why} → 需人工扫码（手机 QQ 用 cyx 3981196346 确认，确认框须显示绘梨衣；扫完切回 lzt 2677900455）`;
  console.log(`[watch] 🔴 ${msg}`);
  if (Date.now() - lastLoginAlertAt < LOGIN_ALERT_COOLDOWN) return false;
  lastLoginAlertAt = Date.now();
  notifyDesktop('cyx 掉线了，需要扫码', msg);
  return true;
}

// 判红时给人看的那句话 —— 把**证据**说清楚：这几类的动作相同（去扫码），原因却完全不同，
// 事后回看、以及判断"要不要现在爬起来"全靠这一行。
//   ① 重试循环   → 被顶号/会话作废（有 [Kick] 就带上）
//   ② 停在扫码页 → llbot 出过码、之后再没登录成功，:3001 自然不通（09-13 的实际情形）
//   ③ 其余（端口一直不通 / 登错号）→ 直接说判据给的 reason
function loginTroubleReason(info, qr) {
  if (info.retries >= LOOP_THRESHOLD) {
    const why = info.kick
      ? `[Kick] code=${info.kick.code}${info.kick.reason ? `（${info.kick.reason}）` : ''}`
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
  if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return;
  lastSignRestart = Date.now();

  const isDeadSession = reason === 'dead-session';
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  console.log(`[watch] 🔧 === 开始重启 LLBot (${isDeadSession ? '死会话，需手动扫码' : 'sign 过期'}) ===`);

  // 按进程身份杀全部 LLBot（不只按 :3001 端口——退登态 :3001 未监听，killByPort 是空操作）
  killLLBotAll();

  await new Promise(r => setTimeout(r, 3000));

  const child = spawn('D:/nodejs/node.exe', ['D:/LLBot/bin/llbot/llbot.js', '--qq', qq.cyx], {
    detached: true,
    stdio: 'ignore',
    cwd: 'D:/LLBot/bin/llbot',
    // 2026-09-04 晚：HTTP(S)_PROXY 从飞鸟 :7892 切到 Flybit/Clash Verge :7897——飞鸟晚高峰 TLS 上游持续
    //   schannel 握手失败（实测走 :7892 的 sign 请求 TLS fail、走 :7897 成功 HTTP 404、直连也稳定）。sign 域名
    //   api-auth.luckylillia.com 仍走 NO_PROXY 直连（当晚 load-bearing 路径，cyx 顶住飞鸟挂掉靠它）。注意：早前
    //   注释误称「已 hosts pin 104.21.75.32」——实际 hosts 无此条目，直连靠正常 DNS。
    // 2026-08-25 历史：sign 曾走本地代理 :7892（那阵子 sign 直连报 CRYPT_E_REVOCATION_OFFLINE）；QQ 协议直连不被 TUN 劫持。
    // 2026-08-23 历史：spawn 必须带 --qq 3981196346（getSpecifiedUin 恢复 qq-session），否则走全新扫码登录、quick-login 报"请输入密码"。
    env: { ...process.env, HTTP_PROXY: 'http://127.0.0.1:7897', HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'localhost,127.0.0.1,::1,api-auth.luckylillia.com' }
  });
  child.unref();
  console.log('[watch] LLBot 进程已启动，等待 WebUI 就绪...');

  // 没有会话文件就别打 quick-login（见 hasRestorableSession）：注定失败，还白换码。
  // 死会话正是这一种——上面 checkDeadSession 已经把文件改名成 .dead-<日期> 了。
  const canRestore = hasRestorableSession();
  if (!canRestore) {
    console.log('[watch] ⏭ 跳过 quick-login：本地没有可恢复的会话文件（qq-session-<uin>.json 不在），只能人工扫码');
  }
  const loginOk = canRestore ? await autoLoginLLBot(20, 3000) : false;

  // 三种结局分开写：quick-login 无源可恢复时扫码是唯一出路，不能含糊成"自动登录超时"
  const status = loginOk
    ? '自动登录成功'
    : (!canRestore
      ? '需手动扫码登录（本地无可恢复会话，quick-login 无从下手）'
      : isDeadSession ? '需手动扫码登录（会话已作废，quick-login 无法恢复）' : '自动登录超时需手动');
  writeHealthLog(`[${now}] ${isDeadSession ? '🔴 会话已被服务器作废' : '🔴 Sign过期自动重启'} → ${status}\n`);

  // 无源可恢复 = "只能人工扫码"的一类，同样喊人（气泡与死会话那条共用节流，同一次事故仍只弹一个）
  if (!loginOk && !canRestore) {
    alertNeedScan(`LLBot 重启后仍登不上（${isDeadSession ? '会话已被 QQ 作废' : '本地无可恢复会话'}）`);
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
  const webui = await checkPort(findWebuiPort());
  const filter = await checkPort(ports.filter);
  const ccconnect = checkCCConnect();
  const claudeCode = checkClaudeCode();

  // 死会话优先于 sign 过期判定：会话被服务器作废时也会零星打 sign 类报错，别被带偏去走 quick-login
  if (checkDeadSession()) {
    restartLLBot('dead-session');
  } else if (checkSignExpiry()) {
    restartLLBot('sign');
  }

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
    lastLoginState = loginKey;

    // 确定坏 → 喊人（宽限期内不喊，那只是还没起完）。挂在"变化"门上，转红那一刻才喊，不重复刷。
    if (loginKey === 'red') alertNeedScan(loginTroubleReason(login, scanQrWait()));
  }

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
process.on('SIGINT', () => { flushPendingLzt(true); releaseLock(); process.exit(0); });
process.on('SIGTERM', () => { flushPendingLzt(true); releaseLock(); process.exit(0); });

console.log(`[watch] v2 开始监听 LLBot 日志...`);
console.log(`[watch] 日志目录: ${LOG_DIRS.join(', ')}`);
console.log(`[watch] lzt: ${LZT_QQ}  cyx: ${CYX_QQ}`);
console.log(`[watch] 输出: ${CONV_LOG}`);
console.log(`[watch] Checkpoint: ${CHECKPOINT}`);
console.log(`[watch] 健康检查: 每 ${HEALTH_CHECK_MS / 60000} 分钟 → ${HEALTH_LOG}`);

loadCheckpoint();
console.log(`[watch] Checkpoint 已加载: ${Object.keys(checkpoint.files).length} 个文件, ${checkpoint.unDistilled} 条待提炼`);

logModelConfig();
scan();
healthCheck();
checkDistillOnStartup();
setInterval(() => scan(), 5000);
setInterval(healthCheck, HEALTH_CHECK_MS);
