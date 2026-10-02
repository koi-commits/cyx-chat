'use strict';
// issue 04 单测：存活判定函数（PID 文件判活）。
// 跑法：node --test distill-liveness.test.js
// 关键：isDistillRunning 的 aliveCheck 参数注入假实现，不碰真实 tasklist / 进程表。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isDistillRunning, releasePidFor } = require('./distill-liveness');

// 假实现：任何 pid 都判活 / 判死。生产里这是 watch.js 的 isAlive（tasklist 查 PID）。
const alwaysAlive = () => true;
const alwaysDead = () => false;

// 在系统临时目录建 PID 文件（不污染 memory/ 目录）；contents == null 表示「文件不存在」。
let seq = 0;
function tmpPidFile(contents) {
  const f = path.join(os.tmpdir(), `distill-liveness-${process.pid}-${seq++}.pid`);
  if (contents != null) fs.writeFileSync(f, String(contents), 'utf8');
  return f;
}

test('无 PID 文件 → false（即使系统里有别的 node 进程 / aliveCheck 恒 true）', () => {
  const missing = tmpPidFile(null);
  assert.strictEqual(isDistillRunning(alwaysAlive, missing), false);
});

test('有 PID 文件且进程活着 → true', () => {
  const f = tmpPidFile(4242);
  try {
    assert.strictEqual(isDistillRunning(alwaysAlive, f), true);
  } finally {
    fs.unlinkSync(f);
  }
});

test('有 PID 文件但进程已死（aliveCheck false）→ false', () => {
  const f = tmpPidFile(99999);
  try {
    assert.strictEqual(isDistillRunning(alwaysDead, f), false);
  } finally {
    fs.unlinkSync(f);
  }
});

test('PID 文件内容非法（非数字）→ false', () => {
  const f = tmpPidFile('not-a-pid');
  try {
    assert.strictEqual(isDistillRunning(alwaysAlive, f), false);
  } finally {
    fs.unlinkSync(f);
  }
});

// ── releasePidFor：只删自己写着的那份（2026-09-19）────────────────────────
// 文件名是**固定**的，两个 distill 并排跑时后来的会把先来的 PID 覆盖进去
// （当晚实证：文件内容 29572，而 43680 也活着）。此时先来的退出、若无条件 unlink，
// 删掉的就是**后来者的** PID 文件 ⇒ watch 判活 false ⇒ 再拉一个，两个变三个。
test('releasePidFor：文件内容仍是自己的 pid → 删掉', () => {
  const f = tmpPidFile(process.pid);
  try {
    assert.strictEqual(releasePidFor(f, process.pid), true);
    assert.strictEqual(fs.existsSync(f), false);
  } finally { try { fs.unlinkSync(f); } catch { /* 已删 */ } }
});

test('★ releasePidFor：已被后来者接管（内容不是自己）→ 不删', () => {
  const f = tmpPidFile(22222);          // 后来者写进去的 pid
  try {
    assert.strictEqual(releasePidFor(f, 11111), false);
    assert.strictEqual(fs.existsSync(f), true, '别人的 PID 文件必须留着');
    assert.strictEqual(fs.readFileSync(f, 'utf8'), '22222');
  } finally { fs.unlinkSync(f); }
});

test('releasePidFor：文件不存在 → false，且不抛', () => {
  const missing = tmpPidFile(null);
  assert.strictEqual(releasePidFor(missing, process.pid), false);
});

// 静态守卫：releasePid 被 `process.on('exit', releasePid)` 直接引用，**不能**加带默认值的参数 ——
// exit 事件会把退出码当第一个实参传进来，默认值只在实参为 undefined 时生效，届时 pidFile 变成数字，
// 比对永远不等 ⇒ PID 文件再也删不掉（清理静默倒退，比误删更难发现）。
test('★ 静态：releasePid 必须保持零参数（exit 事件会把退出码当第一个实参塞进来）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'distill-liveness.js'), 'utf8');
  assert.match(src, /function releasePid\(\)\s*\{/, 'releasePid 必须写成 function releasePid()');
  // ⚠️ 必须是 `[^)]+` 不能是 `[^)]*` —— `*` 允许空匹配，那连 `function releasePid()` 本身都算命中，
  // 这条断言就永远为红（写它的当天就踩了：测试自己的正则，也得当场跑过才算数）。
  assert.doesNotMatch(src, /function releasePid\s*\([^)]+\)/, 'releasePid 不许带参数（含默认值）');
});
