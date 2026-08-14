'use strict';
// distill.js 单测（M3 验证）—— require 本文件不触发 main()（模块守卫 require.main === module）。
// 覆盖：isMilestone 新词表 / splitArchive 冷数据迁移 / saveIndex 僵尸计数修复 /
//       generateMemoryNow 热窗口 cap / semanticDedupBatch + deduplicateAndMerge LLM 语义去重。
// 所有写盘路径均指向临时目录，绝不碰真实记忆文件（memory-index.json / memory-index-archive.json）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const d = require('./distill');

// 与 distill.js 内部 todayCN 完全同构，保证测试日期落在热窗口内。
function todayCN(offsetDays = 0) {
  return new Date(Date.now() - offsetDays * 86400000)
    .toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

// 构造一个空索引 + 手动挂一条 active 条目（含 keywordIndex），供去重/归档测试用。
function addEntry(index, { id, fact, entity = 'lzt', category = 'preferences', status = 'active', keywords = [], date = todayCN(), consolidatedInto = null }) {
  const entry = {
    id, category, entity, fact, date, keywords,
    source: { type: 'conversation', ref: date },
    status, supersedes: null, supersededBy: null, consolidatedInto,
    created: date, updated: date,
  };
  index.entries[id] = entry;
  for (const kw of keywords) {
    if (!index.keywordIndex[kw]) index.keywordIndex[kw] = [];
    if (!index.keywordIndex[kw].includes(id)) index.keywordIndex[kw].push(id);
  }
  return entry;
}

// 每个测试独立临时目录，跑完删除。
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'distill-test-'));
}

test('isMilestone: 新窄表只命中关系状态转折词', () => {
  assert.equal(d.isMilestone({ fact: 'lzt 向我告白', keywords: [] }), true, '告白 应在窄表');
  assert.equal(d.isMilestone({ fact: '我们表白成功了', keywords: [] }), true, '表白 应在窄表');
  assert.equal(d.isMilestone({ fact: '8-12 结婚计划', keywords: [] }), true, '结婚 应在窄表');
  assert.equal(d.isMilestone({ fact: '分手了又复合', keywords: [] }), true, '分手/复合 应在窄表');

  // 已移出窄表的本关系日常词：不再当里程碑
  assert.equal(d.isMilestone({ fact: '我们在一起了', keywords: [] }), false, '在一起 已移出');
  assert.equal(d.isMilestone({ fact: 'lzt 说安全词是芒果', keywords: [] }), false, '安全词 已移出');
  assert.equal(d.isMilestone({ fact: 'lzt 答应我了', keywords: [] }), false, '答应 已移出');
  assert.equal(d.isMilestone({ fact: '今天食堂红烧肉不错', keywords: [] }), false, '普通事实不是里程碑');
});

test('splitArchive: 非 active 冷数据迁出主索引，主索引只留 active', () => {
  const dir = tmpDir();
  const arch = path.join(dir, 'archive.json');
  try {
    const index = d.emptyIndex();
    addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', status: 'active', keywords: ['辣'] });
    addEntry(index, { id: 'e-002', fact: 'lzt 爱喝奶茶', status: 'active', keywords: ['奶茶'] });
    addEntry(index, { id: 'e-003', fact: '旧事实已归档', status: 'archived', keywords: ['旧'] });
    addEntry(index, { id: 'e-004', fact: '被碎片合并掉的僵尸', status: 'active', consolidatedInto: 'e-001', keywords: ['僵尸'] });

    const count = d.splitArchive(index, arch);

    assert.equal(count, 2, '应迁出 archived + consolidatedInto 两条冷数据');
    assert.deepEqual(Object.keys(index.entries).sort(), ['e-001', 'e-002'], '主索引只留 active 且无 consolidatedInto');
    const onDisk = JSON.parse(fs.readFileSync(arch, 'utf8'));
    assert.equal(Object.keys(onDisk.entries).length, 2, '归档分片落盘 2 条');
    assert.ok(onDisk.entries['e-003'], 'archived 条目在分片');
    assert.ok(onDisk.entries['e-004'], 'consolidatedInto 僵尸在分片');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('saveIndex: 僵尸计数修复——activeEntries 不再虚高', () => {
  const dir = tmpDir();
  const idx = path.join(dir, 'index.json');
  const arch = path.join(dir, 'archive.json');
  try {
    const index = d.emptyIndex();
    addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', status: 'active', keywords: ['辣'] });
    addEntry(index, { id: 'e-002', fact: 'lzt 爱喝奶茶', status: 'active', keywords: ['奶茶'] });
    // 僵尸：consolidatedInto 置位但 status 仍是 active（修复前会被算进 activeEntries）
    addEntry(index, { id: 'e-003', fact: '被合并的碎片', status: 'active', consolidatedInto: 'e-001', keywords: ['碎片'] });
    addEntry(index, { id: 'e-004', fact: '已归档冷事实', status: 'archived', keywords: ['冷'] });

    d.saveIndex(index, idx, arch);

    const written = JSON.parse(fs.readFileSync(idx, 'utf8'));
    assert.equal(written.stats.activeEntries, 2, 'activeEntries = 2（不含僵尸/归档）');
    assert.equal(written.stats.archivedEntries, 2, 'archivedEntries = 2（僵尸 + 归档）');
    assert.equal(written.stats.totalEntries, 4, 'totalEntries = active + archived');
    assert.deepEqual(Object.keys(written.entries).sort(), ['e-001', 'e-002'], '写入的主索引只留 active');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('generateMemoryNow: 热窗口 80 条 cap + 溢出指针', () => {
  const index = d.emptyIndex();
  // 85 条 active 热事实 → 溢出 5 条
  for (let i = 0; i < 85; i++) {
    addEntry(index, { id: `e-${String(i + 1).padStart(3, '0')}`, fact: `热事实第 ${i} 条`, keywords: [`k${i}`] });
  }
  const out = d.generateMemoryNow(index);
  assert.ok(out.includes('80 条，另有 5 条溢出进 L1 索引，Grep 可查'), `溢出指针缺失，实际头: ${out.split('\n').filter(l => l.includes('最近')).join('')}`);

  // 少量条目不溢出
  const small = d.emptyIndex();
  addEntry(small, { id: 'e-001', fact: '一条热事实', keywords: ['a'] });
  addEntry(small, { id: 'e-002', fact: '两条热事实', keywords: ['b'] });
  const smallOut = d.generateMemoryNow(small);
  assert.ok(smallOut.includes('最近 7 天发生了什么（2 条）'), '未溢出时无溢出指针');
  assert.ok(!smallOut.includes('溢出进 L1'), '未溢出时不应出现溢出文案');
});

test('semanticDedupBatch: 命中返回 idx→match 映射，失败回退空对象', async () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', keywords: ['辣'] });

  const newEntries = [{ fact: 'lzt 无辣不欢', entity: 'lzt', keywords: ['辣'] }];
  const llmFn = async () => '[{"idx":0,"match":"e-001"}]';

  const map = await d.semanticDedupBatch(index, newEntries, llmFn);
  assert.deepEqual(map, { 0: 'e-001' }, 'LLM 命中应返回映射');

  // 失败回退：抛错 → {}
  const badLlm = async () => { throw new Error('boom'); };
  const empty = await d.semanticDedupBatch(index, newEntries, badLlm);
  assert.deepEqual(empty, {}, 'LLM 失败应回退空对象');
});

test('deduplicateAndMerge: LLM 语义去重补启发式漏判（字面异、语义同）', async () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', keywords: ['辣'] });

  const newEntries = [{ fact: 'lzt 无辣不欢', entity: 'lzt', keywords: ['辣'], date: todayCN() }];
  const llmFn = async () => '[{"idx":0,"match":"e-001"}]';

  const accepted = await d.deduplicateAndMerge(index, newEntries, llmFn);

  assert.equal(accepted.length, 0, '语义重复不应新增条目');
  assert.ok(index.entries['e-001'].history, '应并入正身 history');
  assert.ok(index.entries['e-001'].history.some(h => h.fact === 'lzt 无辣不欢'), 'history 应含被合并的新事实');
  assert.equal(index.entries['e-001'].status, 'active', '正身保持 active');
});

test('deduplicateAndMerge: 改动词守卫——LLM 不合并矛盾（那是取代不是重复）', async () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', keywords: ['辣'] });

  // LLM 误判为重复，但新事实含改动词「不再」→ 守卫跳过 LLM 合并，交给启发式（此处成为新条目）
  const newEntries = [{ fact: 'lzt 不再爱吃辣', entity: 'lzt', keywords: ['辣'], date: todayCN() }];
  const llmFn = async () => '[{"idx":0,"match":"e-001"}]';

  const accepted = await d.deduplicateAndMerge(index, newEntries, llmFn);

  assert.equal(accepted.length, 1, '矛盾事实不应被 LLM 误合并掉');
  const keeper = index.entries['e-001'];
  assert.ok(!(keeper.history || []).some(h => h.fact === 'lzt 不再爱吃辣'), '改动事实不得并入正身 history');
});
