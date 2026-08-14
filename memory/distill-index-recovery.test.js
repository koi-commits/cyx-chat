// issue 06 集成测 — loadIndex 的损坏恢复接线（distill.js 里「损坏 → readLatestBackup → parse」这条真路径）
// 运行：node --test memory/distill-index-recovery.test.js
// 说明：require('./distill') 不会触发 main()（模块守卫 require.main===module），只拿到导出函数。
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadIndex } = require('./distill');

const GOOD = JSON.stringify({
  version: 1,
  updated: '2026-08-14T00:00:00.000Z',
  stats: { totalEntries: 1, activeEntries: 1, archivedEntries: 0, byCategory: { 人物: 1 } },
  entries: { 'e-001': { id: 'e-001', category: '人物', text: '测试事实', status: 'active', entity: '测试', keywords: ['测试'] } },
  keywordIndex: { 测试: ['e-001'] },
  entityIndex: { 测试: ['e-001'] },
  timeline: {},
  saga: { text: '', updated: null, inProgress: false, lastConversationDate: null },
  runCount: 3
});

function tmp(name) {
  return path.join(os.tmpdir(), `distill-recovery-${process.pid}-${name}.json`);
}
function cleanup(f) {
  for (const p of [f, `${f}.tmp`]) { try { fs.unlinkSync(p); } catch {} }
  for (let n = 1; n <= 6; n++) { try { fs.unlinkSync(`${f}.bak-${n}`); } catch {} }
}

test('loadIndex: 损坏索引 + 好备份 → 返回恢复内容并写回治愈，且不覆盖好备份', () => {
  const f = tmp('heal');
  try {
    fs.writeFileSync(`${f}.bak-1`, GOOD, 'utf8'); // 上一份好备份
    fs.writeFileSync(f, '{"broken', 'utf8');       // 当前档损坏
    const idx = loadIndex(f);
    assert.strictEqual(idx.entries['e-001'].text, '测试事实', '应从备份恢复条目');
    assert.strictEqual(idx.runCount, 3, '恢复出原 runCount');
    // 写回治愈：f 现在应是合法 JSON 且含原条目
    const healed = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.strictEqual(healed.entries['e-001'].text, '测试事实', '写回后文件含恢复条目');
    // 好备份不被坏档覆盖
    assert.strictEqual(fs.readFileSync(`${f}.bak-1`, 'utf8'), GOOD, '.bak-1 应仍是好备份原文');
  } finally { cleanup(f); }
});

test('loadIndex: 损坏索引 + 无备份 → 返回空索引（不抛错）', () => {
  const f = tmp('nobak');
  try {
    fs.writeFileSync(f, '{"broken', 'utf8');
    const idx = loadIndex(f);
    assert.deepStrictEqual(idx.entries, {}, '无备份时落到空索引');
    assert.strictEqual(idx.runCount, 0);
    assert.ok(idx.keywordIndex && idx.entityIndex && idx.stats, '补齐必要字段');
  } finally { cleanup(f); }
});
