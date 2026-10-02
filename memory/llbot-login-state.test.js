'use strict';
// llbot-login-state.js 的判据测试。
//
// 为什么单开一份：这个模块原先没有自己的测试，行为靠 watch-dead-session.test.js 间接覆盖，
//   于是「OK_RE 有两份拷贝、09-19 只改了一份」这个漂移没人看得见（2026-09-20 发现并修）。
//   这里的重点是**两份拷贝不许再漂**，以及"恢复成功之后不该再算作正在失败"这个语义。
//
// 跑法：node --test llbot-login-state.test.js

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { scanLoginLoop, LOOP_THRESHOLD } = require('./llbot-login-state');

// ── 夹具 ────────────────────────────────────────────────────────────────────
// ⚠️ 三个坑（都是本项目踩过的，写这里当护栏）：
//   ① 文件名必须 llbot-*.log —— scanLoginLoop 按前缀筛，名字不对 ⇒ 一个文件都读不到，
//      而"没读到"与"读到了但没有重试"返回值同形 ⇒ 用例看着绿、其实什么也没证明。
//   ② 文件必须 ≥1024 字节 —— 小于它的直接被 `entry.stat.size < 1024` 跳过（同一个假绿入口）。
//   ③ 行时间要**相对 birthtime** 取，且 floor 到整秒 —— scanLoginLoop 的进程门是
//      `t >= 最新日志的 birthtime`，夹具刚创建 ⇒ birthtime ≈ 现在，若把行时间写成"现在减 30 秒"，
//      整份文件会被进程门挡掉；而日志行只精确到秒，带毫秒的边界运算会凭空多出至多 999ms。
function fmt(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const RETRY = '[I] Specified login uin: 3981196346, will try qq-session-3981196346.json';
const OK_QR = '[I] Login successful! UID: u_abc nick: cyx';        // 扫码路径
const OK_RESUME = '[I] Online registered!';                        // 免扫码恢复路径**只打这句**

function mkLog(dir, name, rows) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'x'.repeat(1200) + '\n');                    // ② 越过 1024 字节门槛
  const base = Math.floor(fs.statSync(p).birthtimeMs / 1000) * 1000;  // ③ 整秒
  fs.appendFileSync(p, rows.map((r) => `${fmt(new Date(base + r.off * 1000))} ${r.text}`).join('\n') + '\n');
  return { p, base };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-login-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// 8 条重试（> LOOP_THRESHOLD=6），可选在末尾加一条"登录成功"
function retryRows(okText) {
  const rows = [];
  for (let i = 1; i <= 8; i++) rows.push({ off: i, text: RETRY });
  if (okText) rows.push({ off: 9, text: okText });
  return rows;
}

// ── ① 防漂移（静态钉，读两份源码）────────────────────────────────────────────
// 与 llbot-process.test.js 读 watch.js 源码同一手法：不 require，只钉住"两份拷贝认同一组信号"。
test('★ 两份 OK_RE 都不许漏 Online registered!（09-19 只改了一份 ⇒ 漂移）', () => {
  const grab = (f) => {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    const m = src.match(/^const OK_RE = (\/.*\/);$/m);
    assert.ok(m, `${f} 里取到 OK_RE 定义`);
    return m[1];
  };
  for (const f of ['llbot-login-state.js', 'dead-session-detect.js']) {
    const re = new RegExp(grab(f).slice(1, -1));
    assert.ok(re.test('Login successful! UID: u_x nick: y'), `${f}: 认扫码登录`);
    // 免扫码恢复**只打这一句**（2026-09-19 实测）—— 漏了它就会把已恢复的会话当成还在失败
    assert.ok(re.test('Online registered!'), `${f}: 必须也认免扫码恢复那句`);
  }
});

// ── ② 行为：恢复成功之后，之前那些重试不算"当前正在失败" ──────────────────────
test('★ 免扫码恢复（只写 Online registered!）之后重试计数归零 —— 不该再判成登不上', () => {
  withTempDir((dir) => {
    const { p, base } = mkLog(dir, 'llbot-a.log', retryRows(OK_RESUME));
    const r = scanLoginLoop({ logFiles: [p], now: base + 30 * 1000 });
    assert.deepStrictEqual(r.logs, ['llbot-a.log'], '夹具确实被读到了（不是"没读到"那种假绿）');
    assert.strictEqual(r.retries, 0,
      `恢复之前那 8 条重试都在 60s 窗口内，但它们在"最后一次登录成功"之前 ⇒ 计数必须是 0（实际 ${r.retries}）`);
  });
});

test('★ 正对照：同一形状但**没有**恢复行 ⇒ 8 条重试全算数（证明上一条的 0 来自 OK 行，不是没读到）', () => {
  withTempDir((dir) => {
    const { p, base } = mkLog(dir, 'llbot-a.log', retryRows(null));
    const r = scanLoginLoop({ logFiles: [p], now: base + 30 * 1000 });
    assert.deepStrictEqual(r.logs, ['llbot-a.log'], '夹具确实被读到了');
    assert.strictEqual(r.retries, 8, '没有恢复行 ⇒ 重试全数计入');
    assert.ok(r.retries >= LOOP_THRESHOLD, '这一档才会被判成"协议层登不上"（红）');
  });
});

test('扫码登录（Login successful!）同样让计数归零 —— 两条路径语义一致', () => {
  withTempDir((dir) => {
    const { p, base } = mkLog(dir, 'llbot-a.log', retryRows(OK_QR));
    const r = scanLoginLoop({ logFiles: [p], now: base + 30 * 1000 });
    assert.strictEqual(r.retries, 0, '扫码路径本来就被认，别在补恢复路径时把它弄坏');
  });
});
