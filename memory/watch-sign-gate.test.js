// 门限回归测试：两个场景对照
//   场景A（误触发）now = 22:04:19 —— 报错属于**已被替换掉的旧进程** → 改动后应「不触发」
//   场景B（真故障）now = 22:01:20 —— 报错属于**当时活着的进程**   → 改动前后都应「触发」（证明没削弱检测）
// 只读日志，不碰任何线上文件。用法（在 cyx-chat/ 下）：node memory/watch-sign-gate.test.js <epochMs>
//   <epochMs> 可省略，省略时用当前时刻（即「现在的日志里还有没有该触发的 sign 报错」）。
//   复现本次事故的两个时刻：
//     node memory/watch-sign-gate.test.js 1789135459000   # 22:04:19 期望「不触发」（旧进程日志）
//     node memory/watch-sign-gate.test.js 1789135280000   # 22:01:20 期望「触发」  （当时活着的进程）
//   注意：判据依赖日志文件仍在盘上；LLBot 日志轮转/清理后旧场景会自然失效。
const fs = require('fs');
const path = require('path');

const LOG_DIRS = ['D:/LLBot/bin/llbot/data/logs', 'D:/LLBot/data/logs'];
const SIGN_LOG_SCAN_BYTES = 128 * 1024;
const SIGN_ERROR_WINDOW_MS = 5 * 60 * 1000;
const SIGN_ERROR_PATTERNS = [
  /\[E\] sign \[Sign\/error\]/,
  /\[SignToken\] acquire failed/,
  /Saved session expired.*sign failed/,
];

// 省略参数 = 用当前时刻（探「此刻日志里有没有该触发的 sign 报错」）。
// 早期版本写成 Number(process.argv[2]) —— 省略时得 NaN，NaN 比较恒 false →
// 静默输出「不触发」，是个会骗人的假阴性，故补 Date.now() 兜底。
const NOW = Number(process.argv[2]) || Date.now();
const fmt = t => new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

function getRecentLogs(count) {
  let candidates = [];
  for (const dir of LOG_DIRS) {
    try {
      candidates = candidates.concat(
        fs.readdirSync(dir)
          .filter(f => f.startsWith('llbot-') && f.endsWith('.log'))
          .map(f => ({ name: f, path: path.join(dir, f), stat: fs.statSync(path.join(dir, f)) }))
      );
    } catch (e) { /* ignore */ }
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  // 还原事故当时磁盘上已存在的文件集
  return candidates.filter(c => c.stat.birthtimeMs <= NOW).slice(0, count);
}

function check(useGate) {
  const recentLogs = getRecentLogs(3);
  if (recentLogs.length === 0) return { fired: false, scanned: [], hits: [], gate: null };
  const llbotStartMs = useGate ? (recentLogs[0].stat.birthtimeMs || 0) : 0;
  const hits = [];

  for (const logEntry of recentLogs) {
    if (logEntry.stat.size < 1024) continue;
    const fd = fs.openSync(logEntry.path, 'r');
    const readSize = Math.min(logEntry.stat.size, SIGN_LOG_SCAN_BYTES);
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, logEntry.stat.size - readSize);
    fs.closeSync(fd);

    for (const pattern of SIGN_ERROR_PATTERNS) {
      for (const line of buf.toString('utf8').split('\n')) {
        if (!pattern.test(line)) continue;
        const m = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
        if (!m) continue;
        const logTime = new Date(m[1]).getTime();
        if (NOW - logTime < SIGN_ERROR_WINDOW_MS && logTime >= llbotStartMs) {
          hits.push({ file: logEntry.name, logTime });
        }
      }
    }
  }
  return { fired: hits.length > 0, scanned: recentLogs.map(r => r.name), hits, gate: recentLogs[0].stat.birthtimeMs };
}

console.log('════ 模拟时刻 now =', fmt(NOW), '════');
const before = check(false);
const after = check(true);
console.log('候选日志:', before.scanned.join(' | '));
console.log('门限(当前进程启动) =', fmt(after.gate), '  命中数 前/后 =', before.hits.length + '/' + after.hits.length);
console.log('改动前 =>', before.fired ? '🔴 触发重启' : '不触发');
console.log('改动后 =>', after.fired ? '🔴 触发重启' : '不触发');
console.log('');
