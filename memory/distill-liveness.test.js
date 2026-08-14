'use strict';
// issue 04 单测：存活判定函数（PID 文件判活）。
// 跑法：node --test distill-liveness.test.js
// 关键：isDistillRunning 的 aliveCheck 参数注入假实现，不碰真实 tasklist / 进程表。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { isDistillRunning } = require('./distill-liveness');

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
