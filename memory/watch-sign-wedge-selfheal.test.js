// 白重启回归测试（2026-09-12 事故）——「sign 初始化慢」被误判成「卡登出循环」
//
// 事故：08:08:31~08:09:13 那 42 秒里 api-auth.luckylillia.com 的 TLS 连续失败
//   （tls handshake eof / peer closed connection without sending TLS close_notify），
//   LLBot 每秒刷一对「sign 未初始化 / 获取登录二维码失败」共 50+ 条 →
//   checkSignExpiry 的 SIGN_WEDGE 阈值（5 分钟内 ≥5 条）达标 → 08:09:37 杀进程重启。
//   可 08:09:13 一条 `[SignToken] acquired` 就已经自愈（会话本来就恢复成功），
//   **白杀了一个健康的 llbot**。
//
// 修复：噪声之后若已有「登录路走通」的进展（[SignToken] acquired / Login successful），
//   说明它自己走出来了 → 不重启。（09-11 那条笔记预言过要补这个门限，今天正是那一天；
//   09-11 补的 birthtime 门限挡不住这个——那些噪声**就是当前进程自己写的**。）
//
// 两个场景（同一份真实日志，只换"现在几点"，天然 A/B）：
//   C  now = 08:09:37（事故当时的判定时刻）→ 改动前「触发」/ 改动后「不触发」 ← 修好了
//   D  now = 08:09:05（sign 还没自愈，acquired 尚未出现）→ 前后都「触发」   ← 没削弱检测
//
// 只读日志，不碰任何线上文件。用法（在 cyx-chat/ 下）：
//   node memory/watch-sign-wedge-selfheal.test.js 1789171777000   # C
//   node memory/watch-sign-wedge-selfheal.test.js 1789171745000   # D
//   <epochMs> 省略时用当前时刻。⚠️ 判据依赖日志仍在盘上，轮转/清理后旧场景会自然失效。
//
// ⚠️ 下面的模式与循环是从 watch.js **抄**的（watch.js 有顶层副作用——acquireLock/setInterval，
//    不能 require）——抄一份就是下一个漂移点：改动 watch.js 的 SIGN_WEDGE_* / SIGN_PROGRESS_*
//    / 那两道门限时，务必同步这里。
const fs = require('fs');
const path = require('path');

const LOG_DIRS = ['D:/LLBot/bin/llbot/data/logs', 'D:/LLBot/data/logs'];
const SIGN_LOG_SCAN_BYTES = 128 * 1024;
const SIGN_WEDGE_WINDOW_MS = 5 * 60 * 1000;
const SIGN_WEDGE_PATTERNS = [
  /sign 未初始化/,
  /获取登录二维码失败/,
  /sign failed for wtlogin/,
];
const SIGN_WEDGE_THRESHOLD = 5;
const SIGN_PROGRESS_PATTERNS = [
  /\[SignToken\] acquired/,
  /Login successful!/,
];

const NOW = Number(process.argv[2]) || Date.now();
const fmt = t => (t ? new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : '—');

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
  // 还原"该时刻磁盘上已存在的文件集"（此刻之后才写的日志不算）
  return candidates.filter(c => c.stat.birthtimeMs <= NOW).slice(0, count);
}

// useFix = false → 改动前的判据（只数噪声条数）；true → 改动后（加自愈门 + 两道门限）
function check(useFix) {
  const recentLogs = getRecentLogs(3);
  const empty = { wedge: 0, fired: false, scanned: [], lastWedge: 0, lastProgress: 0 };
  if (recentLogs.length === 0) return empty;

  const llbotStartMs = useFix ? (recentLogs[0].stat.birthtimeMs || 0) : 0;
  let wedge = 0;
  let lastWedgeT = 0;
  let lastProgressT = 0;

  for (const entry of recentLogs) {
    if (entry.stat.size < 1024) continue;
    const fd = fs.openSync(entry.path, 'r');
    const readSize = Math.min(entry.stat.size, SIGN_LOG_SCAN_BYTES);
    const buf = Buffer.alloc(readSize);
    fs.readSync(fd, buf, 0, readSize, entry.stat.size - readSize);
    fs.closeSync(fd);

    for (const line of buf.toString('utf8').split('\n')) {
      const m = line.match(/^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
      if (!m) continue;
      const t = new Date(m[1]).getTime();
      if (useFix) {
        if (t < llbotStartMs) continue;   // 只认当前这个 llbot 进程写的（2026-09-11）
        if (t > NOW) continue;            // 未来的行：时钟回拨 / 回看历史时刻时的假阴性
      }
      if (NOW - t > SIGN_WEDGE_WINDOW_MS) continue;

      if (useFix && SIGN_PROGRESS_PATTERNS.some(p => p.test(line))) {
        lastProgressT = Math.max(lastProgressT, t);
        continue;
      }
      if (SIGN_WEDGE_PATTERNS.some(p => p.test(line))) {
        wedge++;
        lastWedgeT = Math.max(lastWedgeT, t);
      }
    }
  }

  const selfHealed = useFix && lastProgressT > lastWedgeT;
  return {
    wedge,
    fired: wedge >= SIGN_WEDGE_THRESHOLD && !selfHealed,
    scanned: recentLogs.map(r => r.name),
    lastWedge: lastWedgeT,
    lastProgress: lastProgressT,
  };
}

console.log('════ 模拟时刻 now =', fmt(NOW), '════');
const before = check(false);
const after = check(true);
console.log('候选日志:', before.scanned.join(' | '));
console.log(`噪声条数 = ${before.wedge}（阈值 ${SIGN_WEDGE_THRESHOLD}）`);
console.log(`最后一条噪声 = ${fmt(after.lastWedge)}   最后一条进展 = ${fmt(after.lastProgress)}`);
console.log('改动前 =>', before.fired ? '🔴 触发重启' : '不触发');
console.log('改动后 =>', after.fired ? '🔴 触发重启' : `不触发${after.lastProgress > after.lastWedge ? '（已自愈）' : ''}`);
console.log('');
