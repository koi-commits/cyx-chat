'use strict';
// 单测：原子写 + 撞锁重试（2026-09-19 EPERM 事故）。
// 跑法：node --test atomic-write.test.js
// fs 依赖注入假实现，不真碰磁盘、不真睡。
const { test } = require('node:test');
const assert = require('node:assert');
const { atomicWriteSync, renameWithRetrySync, isLockError } = require('./atomic-write');

// 造一个假 fs：前 failN 次 renameSync 抛指定 code，之后成功。
function fakeFs(failN, code) {
  const calls = { rename: 0, write: [] };
  return {
    calls,
    fs: {
      renameSync(from, to) {
        calls.rename++;
        if (calls.rename <= failN) { const e = new Error(`${code}: 假失败`); e.code = code; throw e; }
        calls.lastRename = [from, to];
      },
      writeFileSync(p, c) { calls.write.push([p, c]); },
      mkdirSync() {}
    }
  };
}
const noSleep = () => {};

test('正常一次成功：只 rename 一次', () => {
  const f = fakeFs(0);
  const r = renameWithRetrySync('a.tmp', 'a', { fs: f.fs, sleepSync: noSleep });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(f.calls.rename, 1);
});

test('撞 EPERM 后重试成功（核心：瞬时占用不该致命）', () => {
  const f = fakeFs(2, 'EPERM');
  const r = renameWithRetrySync('a.tmp', 'a', { fs: f.fs, sleepSync: noSleep });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.attempts, 3);
  assert.strictEqual(f.calls.rename, 3);
});

test('撞 EBUSY / EACCES 同样重试（Windows 三种映射都要接住）', () => {
  for (const code of ['EBUSY', 'EACCES']) {
    const f = fakeFs(1, code);
    const r = renameWithRetrySync('a.tmp', 'a', { fs: f.fs, sleepSync: noSleep });
    assert.strictEqual(r.attempts, 2, code);
  }
});

test('重试耗尽 → 抛错，且错误里写明占用者线索', () => {
  const f = fakeFs(999, 'EPERM');
  assert.throws(
    () => renameWithRetrySync('a.tmp', 'a', { fs: f.fs, sleepSync: noSleep }),
    /被占用，重试 \d+ 次仍失败.*Obsidian/s
  );
});

test('非锁类错误立刻抛，不做无意义重试', () => {
  const f = fakeFs(999, 'ENOSPC');
  assert.throws(() => renameWithRetrySync('a.tmp', 'a', { fs: f.fs, sleepSync: noSleep }), /ENOSPC/);
  assert.strictEqual(f.calls.rename, 1, 'ENOSPC 不该重试');
});

test('atomicWriteSync：先写 tmp 再 rename，内容与编码透传', () => {
  const f = fakeFs(0);
  atomicWriteSync('X.md', '正文', { fs: f.fs, sleepSync: noSleep });
  assert.deepStrictEqual(f.calls.write, [['X.md.tmp', '正文']]);
  assert.deepStrictEqual(f.calls.lastRename, ['X.md.tmp', 'X.md']);
});

test('atomicWriteSync：可指定 tmp 名（沿用调用方原约定）', () => {
  const f = fakeFs(0);
  atomicWriteSync('X.md', 'v', { fs: f.fs, sleepSync: noSleep, tmp: 'X.custom' });
  assert.deepStrictEqual(f.calls.lastRename, ['X.custom', 'X.md']);
});

test('真实 fs 冒烟 + 默认 sleepSync（Atomics.wait）在 Node 主线程可用', () => {
  const os = require('os'), fs = require('fs'), path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-'));
  const target = path.join(dir, 'real.md');
  fs.writeFileSync(target, 'old', 'utf8');
  const r = atomicWriteSync(target, 'new');   // 不注入任何东西：走真实 fs 与真实 sleepSync
  assert.strictEqual(fs.readFileSync(target, 'utf8'), 'new');
  assert.strictEqual(r.attempts, 1);
  assert.strictEqual(fs.existsSync(target + '.tmp'), false, 'tmp 不应残留');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('isLockError 只认锁类码', () => {
  assert.ok(isLockError({ code: 'EPERM' }));
  assert.ok(isLockError({ code: 'EBUSY' }));
  assert.ok(!isLockError({ code: 'ENOENT' }));
  assert.ok(!isLockError(null));
});
