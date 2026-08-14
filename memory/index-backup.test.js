// issue 06 单测 — index-backup.js（滚动备份 + 原子写 + 恢复）
// 运行：node --test memory/index-backup.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { bakPath, rollingBackup, atomicWriteWithBackup, readLatestBackup, restoreLatest, BACKUP_KEEP } = require('./index-backup');

function tmpFile(name) {
  return path.join(os.tmpdir(), `index-backup-test-${process.pid}-${name}.json`);
}
function write(f, s) { fs.writeFileSync(f, s, 'utf8'); }
function read(f) { return fs.readFileSync(f, 'utf8'); }
function cleanup(f, keep = BACKUP_KEEP) {
  for (const p of [f, `${f}.tmp`]) { try { fs.unlinkSync(p); } catch {} }
  for (let n = 1; n <= keep + 1; n++) { try { fs.unlinkSync(bakPath(f, n)); } catch {} }
}

test('rollingBackup: 当前档变 .bak-1，旧的依次后移', () => {
  const f = tmpFile('rotate');
  try {
    write(f, 'v1'); rollingBackup(f);
    write(f, 'v2'); rollingBackup(f);
    assert.strictEqual(read(bakPath(f, 1)), 'v2');
    assert.strictEqual(read(bakPath(f, 2)), 'v1');
    assert.ok(!fs.existsSync(bakPath(f, 3)), '不该有 .bak-3');
  } finally { cleanup(f); }
});

test('rollingBackup: 超过 keep 的最旧一份被轮转删除', () => {
  const f = tmpFile('keep');
  const keep = 2;
  try {
    write(f, 'v0');
    for (let i = 1; i <= keep; i++) { write(f, `v${i}`); rollingBackup(f, keep); }
    assert.strictEqual(read(bakPath(f, 1)), `v${keep}`);
    assert.strictEqual(read(bakPath(f, 2)), `v${keep - 1}`);
    // 再滚一次，最旧（.bak-2 的原 v1）被删，新的 .bak-2 = 原 .bak-1
    write(f, `v${keep + 1}`); rollingBackup(f, keep);
    assert.strictEqual(read(bakPath(f, 1)), `v${keep + 1}`);
    assert.strictEqual(read(bakPath(f, 2)), `v${keep}`);
    assert.ok(!fs.existsSync(bakPath(f, keep + 1)), '最旧应被删，不无限占盘');
  } finally { cleanup(f, keep); }
});

test('rollingBackup: 文件不存在 → 跳过（不抛错）', () => {
  const f = tmpFile('missing');
  try {
    assert.doesNotThrow(() => rollingBackup(f));
    assert.ok(!fs.existsSync(bakPath(f, 1)), '无旧档可备，不应产生 .bak-1');
  } finally { cleanup(f); }
});

test('atomicWriteWithBackup: 写内容 + 不留 tmp + 备份上一档', () => {
  const f = tmpFile('atomic');
  try {
    write(f, '{"a":1}');
    atomicWriteWithBackup(f, '{"a":2}');
    assert.strictEqual(read(f), '{"a":2}');
    assert.ok(!fs.existsSync(`${f}.tmp`), '不留 tmp 残留');
    assert.strictEqual(read(bakPath(f, 1)), '{"a":1}', '上一档进 .bak-1');
  } finally { cleanup(f); }
});

test('restoreLatest: 坏档从 .bak-1 恢复', () => {
  const f = tmpFile('restore');
  try {
    write(f, 'good');
    rollingBackup(f);                 // .bak-1 = good
    write(f, 'BAD{not-json');         // 模拟写坏
    assert.strictEqual(restoreLatest(f), true);
    assert.strictEqual(read(f), 'good', '应从最新备份恢复原内容');
  } finally { cleanup(f); }
});

test('restoreLatest: 无任何备份 → false（不动原档）', () => {
  const f = tmpFile('nobak');
  try {
    write(f, 'x');
    assert.strictEqual(restoreLatest(f), false);
    assert.strictEqual(read(f), 'x', '无备份时不改动原档');
  } finally { cleanup(f); }
});

test('readLatestBackup: 返回最新 .bak-1 原文（只读，不写回）', () => {
  const f = tmpFile('readbak');
  try {
    write(f, 'cur');
    rollingBackup(f);            // .bak-1 = cur
    write(f, 'newer'); rollingBackup(f); // .bak-1 = newer, .bak-2 = cur
    assert.strictEqual(readLatestBackup(f), 'newer', '应返回 .bak-1 而非 .bak-2');
    assert.strictEqual(read(f), 'newer', '只读，不改动原档');
  } finally { cleanup(f); }
});

test('readLatestBackup: 无任何备份 → null', () => {
  const f = tmpFile('readnobak');
  try {
    write(f, 'x');
    assert.strictEqual(readLatestBackup(f), null);
  } finally { cleanup(f); }
});
