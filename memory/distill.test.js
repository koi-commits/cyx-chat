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

  const { accepted } = await d.deduplicateAndMerge(index, newEntries, {}, llmFn);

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

  const { accepted } = await d.deduplicateAndMerge(index, newEntries, {}, llmFn);

  assert.equal(accepted.length, 1, '矛盾事实不应被 LLM 误合并掉');
  const keeper = index.entries['e-001'];
  assert.ok(!(keeper.history || []).some(h => h.fact === 'lzt 不再爱吃辣'), '改动事实不得并入正身 history');
});

test('classifyHeuristic: 人名→people / 事件词→events / 偏好词→preferences / 其他→facts', () => {
  const text = '- lzt 喜欢喝奶茶\n- 明天要考试\n- 我喜欢安静\n- 今天天气不错';
  const out = d.classifyHeuristic(text);
  const byFact = Object.fromEntries(out.map(e => [e.fact, e.category]));
  assert.equal(byFact['lzt 喜欢喝奶茶'], 'people', '含人名 → people');
  assert.equal(byFact['明天要考试'], 'events', '含事件词 → events');
  assert.equal(byFact['我喜欢安静'], 'preferences', '含偏好词 → preferences');
  assert.equal(byFact['今天天气不错'], 'facts', '均不命中 → facts');
  // 实体：people 归到人名本身
  const people = out.find(e => e.fact === 'lzt 喜欢喝奶茶');
  assert.equal(people.entity, 'lzt', 'people 类实体应为人名');
});

test('shouldUpdateSaga: 关系关键词即时触发 / 首次 3 事件触发 / 静默不触发', () => {
  // 🔴 关系关键词即时触发
  const k = d.emptyIndex();
  assert.equal(d.shouldUpdateSaga(k, [{ fact: '我们在一起了', keywords: [] }]), true, '关系关键词应即时触发');

  // 🟢 首次生成：≥3 条事件
  const e = d.emptyIndex();
  addEntry(e, { id: 'e-001', fact: '第一次出游', category: 'events', keywords: [] });
  addEntry(e, { id: 'e-002', fact: '一起吃饭', category: 'events', keywords: [] });
  addEntry(e, { id: 'e-003', fact: '考试', category: 'events', keywords: [] });
  assert.equal(d.shouldUpdateSaga(e, []), true, '≥3 条事件且 saga 未生成应触发');

  // 静默：无关键词、saga 未生成、事件不足
  const q = d.emptyIndex();
  assert.equal(d.shouldUpdateSaga(q, [{ fact: '今天天气不错', keywords: [] }]), false, '普通事实不应触发');
});

test('archiveOldEntries: 超 90 天归档 + 里程碑 pin 豁免 + 近期保留', () => {
  const index = d.emptyIndex();
  const oldDate = todayCN(100);
  const recentDate = todayCN(0);
  addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', date: oldDate, category: 'preferences', keywords: ['辣'] });
  addEntry(index, { id: 'e-002', fact: '8月12日结婚', date: oldDate, category: 'events', keywords: ['结婚'] });
  addEntry(index, { id: 'e-003', fact: 'lzt 爱喝奶茶', date: recentDate, category: 'preferences', keywords: ['奶茶'] });

  d.archiveOldEntries(index);

  assert.equal(index.entries['e-001'].status, 'archived', '超 90 天普通事实应归档');
  assert.equal(index.entries['e-002'].status, 'active', '里程碑 pin 永不归档');
  assert.equal(index.entries['e-003'].status, 'active', '近期事实保留');
});

test('shouldConsolidate: runCount 每 10 次触发', () => {
  const index = d.emptyIndex();
  index.runCount = 10;
  assert.equal(d.shouldConsolidate(index), true, '第 10 次应触发合并');
  index.runCount = 11;
  assert.equal(d.shouldConsolidate(index), false, '第 11 次不触发');
  index.runCount = 0;
  assert.equal(d.shouldConsolidate(index), false, 'runCount=0 不触发');
});

test('mergeExistingDuplicates: 同实体相似条目归入 keeper', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 无辣不欢特别爱吃辣', entity: 'lzt', keywords: ['辣'] });
  addEntry(index, { id: 'e-002', fact: 'lzt 爱吃辣', entity: 'lzt', keywords: ['辣'] });

  const merged = d.mergeExistingDuplicates(index);

  assert.equal(merged, 1, '应合并 1 条');
  assert.equal(index.entries['e-002'].status, 'merged', '候选条目应标 merged');
  assert.equal(index.entries['e-002'].consolidatedInto, 'e-001', '候选应指向 keeper');
  assert.equal(index.entries['e-001'].status, 'active', 'keeper 保持 active');
});

test('generateMarkdown: 四分类结构 + 归档计数 + 事实渲染', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', entity: 'lzt', category: 'preferences', keywords: ['辣'] });
  index.stats = { activeEntries: 1, archivedEntries: 3, byCategory: { preferences: 1 } };

  const md = d.generateMarkdown(index);

  assert.ok(md.includes('# cyx 记忆索引'), '标题');
  assert.ok(md.includes('## 关键词速查'), '关键词速查');
  assert.ok(md.includes('## 👤 人物'), '人物分区');
  assert.ok(md.includes('## 💭 偏好'), '偏好分区');
  assert.ok(md.includes('lzt 爱吃辣'), '事实内容渲染');
  assert.ok(md.includes('## 归档'), '归档分区');
  assert.ok(md.includes('活跃: 1条'), '活跃计数');
});

test('saveIndex/loadIndex 往返: 冷数据迁出 + 计数一致', () => {
  const dir = tmpDir();
  const idxPath = path.join(dir, 'index.json');
  const archPath = path.join(dir, 'archive.json');
  try {
    const index = d.emptyIndex();
    addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', keywords: ['辣'] });
    addEntry(index, { id: 'e-002', fact: '旧事实', status: 'archived', keywords: ['旧'] });

    d.saveIndex(index, idxPath, archPath);

    const loaded = d.loadIndex(idxPath);
    assert.deepEqual(Object.keys(loaded.entries), ['e-001'], '归档条目应迁出主索引');
    assert.equal(loaded.stats.activeEntries, 1, 'activeEntries=1');
    assert.equal(loaded.stats.archivedEntries, 1, 'archivedEntries=1');
    assert.equal(loaded.stats.totalEntries, 2, 'totalEntries=2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ==================== 记忆纠错层 tier 1+2（2026-08-16）====================

test('tier4 splitArchive: candidate/rejected 留在主索引（供审阅/CLI），只迁冷状态', () => {
  const dir = tmpDir();
  const arch = path.join(dir, 'archive.json');
  try {
    const index = d.emptyIndex();
    addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', status: 'active', keywords: ['辣'] });
    addEntry(index, { id: 'e-002', fact: '待判断的短事', status: 'candidate', keywords: ['短'] });
    addEntry(index, { id: 'e-003', fact: '被拒绝的错误记忆', status: 'rejected', keywords: ['错'] });
    addEntry(index, { id: 'e-004', fact: '旧事实已归档', status: 'archived', keywords: ['旧'] });
    addEntry(index, { id: 'e-005', fact: '被 supersede 的旧条目', status: 'superseded', keywords: ['sup'] });

    const count = d.splitArchive(index, arch);

    assert.equal(count, 2, '应只迁出 archived + superseded 两条冷状态');
    assert.deepEqual(Object.keys(index.entries).sort(), ['e-001', 'e-002', 'e-003'], 'active+candidate+rejected 都留主索引');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tier4 computeConfidence: 已知实体/长句/多关键词加分，未归类/短句减分', () => {
  assert.ok(d.computeConfidence({ entity: 'lzt', fact: 'lzt 最近开始每天跑步五公里减肥', keywords: ['跑步', '减肥'] }) > 0.7, '已知实体+长句+多关键词 → 高置信');
  assert.ok(d.computeConfidence({ entity: '未归类', fact: '短事', keywords: [] }) < 0.5, '未归类+短句 → 低置信');
  assert.equal(d.computeConfidence({ entity: 'lzt', fact: 'lzt 承诺每天说早安', keywords: ['承诺'] }), 0.75, '已知实体+强烈表达词 → 0.75');
});

test('tier4 decideEntryStatus: 强烈表达→active / 未归类过短→candidate / 模糊重叠→candidate / 正常→active', () => {
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'lzt 承诺每天说早安' }, false), 'active', '强烈表达词 → 自动晋升');
  assert.equal(d.decideEntryStatus({ entity: '未归类', fact: '短事' }, false), 'candidate', '未归类+过短 → 候选');
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'lzt 最近开始健身了' }, true), 'candidate', '模糊重叠 → 候选');
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'lzt 最近开始健身了' }, false), 'active', '正常事实默认 active（自动晋升）');
});

test('tier4 deduplicateAndMerge: 新条目带 sources[]/confidence/revisions，未归类短句成候选', async () => {
  const index = d.emptyIndex();
  const newEntries = [
    { fact: '某人短事', entity: '未归类', keywords: [], date: todayCN() },        // → candidate
    { fact: 'lzt 今天买了个新篮球', entity: 'lzt', keywords: ['篮球'], date: todayCN() }, // → active
  ];

  const result = await d.deduplicateAndMerge(index, newEntries, { log: 'cyx-conversation-log.md' });

  const cand = result.accepted.find(e => e.fact === '某人短事');
  const act = result.accepted.find(e => e.fact === 'lzt 今天买了个新篮球');
  assert.equal(cand.status, 'candidate', '未归类短句 → candidate');
  assert.equal(act.status, 'active', '正常事实 → active');
  assert.ok(Array.isArray(act.sources) && act.sources[0].log === 'cyx-conversation-log.md', 'sources[0].log 带日志名');
  assert.match(act.sources[0].excerptHash, /^[0-9a-f]{16}$/, 'excerptHash 是 16 位 hex 指纹');
  assert.deepEqual(act.revisions, [], '新条目 revisions 为空');
  assert.ok(act.confidence >= 0 && act.confidence <= 1, 'confidence 在 [0,1]');
});

test('tier4 deduplicateAndMerge: 重复出现 → 存量 candidate 自动晋升（accepted 不新增）', async () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', entity: 'lzt', status: 'candidate', keywords: ['辣'] });

  const newEntries = [{ fact: 'lzt 爱吃辣', entity: 'lzt', keywords: ['辣'], date: todayCN() }];
  const result = await d.deduplicateAndMerge(index, newEntries, {});

  assert.equal(result.accepted.length, 0, '重复事实不再新增条目');
  assert.equal(result.promoted.length, 1, '应记录一次自动晋升');
  assert.equal(result.promoted[0].id, 'e-001', '晋升的是存量候选');
  assert.equal(index.entries['e-001'].status, 'active', '候选转 active');
  assert.ok(index.entries['e-001'].history.some(h => h.fact === 'lzt 爱吃辣'), '重复证据进 history');
});

test('tier4 高影响事实（2026-08-16 步骤4）: 即使强表达也强制 candidate，普通强表达仍自动晋升', () => {
  // 高影响 + 强表达词 → 仍 candidate（宁多收漏审，不让误提炼放大）
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'lzt 说他们要结婚了' }, false), 'candidate', '结婚（高影响）即使强表达也候选');
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'cyx 记住她的血型是 A' }, false), 'candidate', '血型（身份）→ 候选');
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'lzt 下个月搬家到新地址' }, false), 'candidate', '搬家（住址）→ 候选');
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'lzt 9 月 1 号开学' }, false), 'candidate', '开学（时间安排）→ 候选');
  // 普通强表达（不在高影响表）不受影响 → 仍自动晋升
  assert.equal(d.decideEntryStatus({ entity: 'lzt', fact: 'lzt 答应每晚说晚安' }, false), 'active', '答应（普通强表达）仍自动晋升');
  // 助手函数
  assert.equal(d.isHighImpact('她过敏很严重'), true, 'isHighImpact: 过敏');
  assert.equal(d.isHighImpact('lzt 今天吃了好吃的'), false, 'isHighImpact: 日常事实');
});

test('tier4 deduplicateAndMerge: 高影响新事实 → candidate（即使强表达）', async () => {
  const index = d.emptyIndex();
  const newEntries = [
    { fact: 'lzt 说他们要结婚了', entity: 'cyx↔lzt', keywords: ['结婚'], date: todayCN() }, // 高影响 + 强表达 → candidate
    { fact: 'lzt 答应每晚说晚安', entity: 'lzt', keywords: ['答应'], date: todayCN() },     // 普通强表达 → active
  ];
  const result = await d.deduplicateAndMerge(index, newEntries, {});
  const marriage = result.accepted.find(e => e.fact === 'lzt 说他们要结婚了');
  const promise = result.accepted.find(e => e.fact === 'lzt 答应每晚说晚安');
  assert.equal(marriage.status, 'candidate', '高影响+强表达 → 候选（等 lzt 审批）');
  assert.equal(promise.status, 'active', '普通强表达 → 自动晋升不变');
});

test('tier4 promoteCandidate 高影响: 重复出现只加强、不自动晋升；普通候选照常晋升', async () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 说他们要结婚了', entity: 'cyx↔lzt', status: 'candidate', keywords: ['结婚'] }); // 高影响候选
  addEntry(index, { id: 'e-002', fact: 'lzt 爱吃辣', entity: 'lzt', status: 'candidate', keywords: ['辣'] });               // 普通候选

  // 高影响候选重复 → 不晋升，留在审阅队列
  const r1 = await d.deduplicateAndMerge(index, [{ fact: 'lzt 说他们要结婚了', entity: 'cyx↔lzt', keywords: ['结婚'], date: todayCN() }], {});
  assert.equal(r1.accepted.length, 0, '重复事实不再新增条目');
  assert.equal(r1.promoted.length, 0, '高影响候选不自动晋升');
  assert.equal(index.entries['e-001'].status, 'candidate', '高影响候选仍待审批');
  assert.ok(index.entries['e-001'].history.some(h => h.fact === 'lzt 说他们要结婚了'), '重复证据仍进 history');

  // 普通候选重复 → 照常自动晋升
  const r2 = await d.deduplicateAndMerge(index, [{ fact: 'lzt 爱吃辣', entity: 'lzt', keywords: ['辣'], date: todayCN() }], {});
  assert.equal(r2.promoted.length, 1, '普通候选重复 → 晋升');
  assert.equal(index.entries['e-002'].status, 'active', '普通候选转 active');
});

test('tier4 normalizeEntry 读时兜底: 存量条目自动补齐 sources/revisions/confidence', () => {
  const idx = d.normalizeIndex({ entries: { 'e-001': { id: 'e-001', fact: '旧事实', status: 'active' } } });
  assert.deepEqual(idx.entries['e-001'].sources, [], '存量条目 sources 兜底为空数组');
  assert.deepEqual(idx.entries['e-001'].revisions, [], '存量条目 revisions 兜底为空数组');
  assert.equal(idx.entries['e-001'].confidence, null, '存量条目 confidence 兜底为 null');
});

test('tier4 pendingCandidates + generateReview: 只列 candidate，含 CLI 提示与检索地图', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: 'lzt 爱吃辣', status: 'active', keywords: ['辣'] });
  addEntry(index, { id: 'e-002', fact: '待判断的短事', status: 'candidate', entity: '未归类', keywords: [] });
  addEntry(index, { id: 'e-003', fact: '被拒绝的错误记忆', status: 'rejected', keywords: ['错'] });

  const pending = d.pendingCandidates(index);
  assert.equal(pending.length, 1, '只列 candidate');
  assert.equal(pending[0].id, 'e-002', '候选是 e-002');

  const md = d.generateReview(index, { promoted: [{ id: 'e-099', fact: '旧候选重复出现', from: 'repeat' }], superseded: [{ id: 'e-005', oldId: 'e-004', fact: '纠正' }] });
  assert.ok(md.includes('待确认候选（1 条）'), '候选计数');
  assert.ok(md.includes('`e-002`'), '候选 id 出现');
  assert.ok(md.includes('--confirm'), 'CLI 提示出现');
  assert.ok(md.includes('待确认候选（0 条）') === false, 'active 不算候选');
  assert.ok(md.includes('旧候选重复出现'), '自动晋升行');
  assert.ok(md.includes('纠正'), '冲突替代行');
});

test('tier4 writeReviewIfNeeded: 有候选时写文件，无候选且无事件时不写；writeReviewAlways 清理', () => {
  const dir = tmpDir();
  const reviewPath = path.join(dir, 'memory-review.md');
  try {
    const withCand = d.emptyIndex();
    addEntry(withCand, { id: 'e-001', fact: '待判断短事', status: 'candidate', entity: '未归类', keywords: [] });
    d.writeReviewIfNeeded(withCand, {}, reviewPath);
    assert.ok(fs.existsSync(reviewPath), '有候选 → 写审阅页');
    assert.ok(fs.readFileSync(reviewPath, 'utf8').includes('待确认候选（1 条）'), '审阅页列出候选');

    // 清掉候选后：writeReviewAlways 把审阅页清空（无待判断项）
    withCand.entries['e-001'].status = 'active';
    d.writeReviewAlways(withCand, reviewPath);
    assert.ok(fs.readFileSync(reviewPath, 'utf8').includes('当前无待判断候选'), '无候选 → 审阅页显示空态');

    // 无候选且无事件 → writeReviewIfNeeded 不写（保持现状）
    const quiet = d.emptyIndex();
    const quietPath = path.join(dir, 'quiet.md');
    d.writeReviewIfNeeded(quiet, {}, quietPath);
    assert.ok(!fs.existsSync(quietPath), '无候选无事件 → 不生成审阅页');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── tier4 mutateReview（status 交互 / CLI 共用同一条纯内存动作层）──

test('tier4 mutateReview confirm: 候选 → active + 进倒排索引 + 原文不进 revisions', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-001', fact: '待判断短事', status: 'candidate', entity: '未归类', keywords: ['待判断'] });
  const r = d.mutateReview(index, 'confirm', 'e-001');
  assert.equal(r.ok, true, 'confirm 成功');
  assert.equal(index.entries['e-001'].status, 'active', '候选晋升 active');
  assert.ok(index.keywordIndex['待判断'].includes('e-001'), '进倒排索引（正式进 L1/L2）');
  assert.equal((index.entries['e-001'].revisions || []).length, 0, '确认不留 revisions（无错可改）');
});

test('tier4 mutateReview confirm: 候选 supersedes 旧条目 → 旧条目正式转 superseded', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-002', fact: '旧说法', status: 'active' });
  addEntry(index, { id: 'e-003', fact: '新纠正', status: 'candidate', entity: '未归类', keywords: [] });
  index.entries['e-003'].supersedes = 'e-002';
  const r = d.mutateReview(index, 'confirm', 'e-003');
  assert.equal(r.ok, true);
  assert.equal(index.entries['e-002'].status, 'superseded', '旧条目转 superseded');
  assert.equal(index.entries['e-002'].supersededBy, 'e-003', 'supersededBy 指向新条目');
});

test('tier4 mutateReview reject: 候选 → rejected + 原文进 revisions + 退出倒排索引', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-004', fact: '错误记忆', status: 'candidate', entity: '未归类', keywords: ['错误'] });
  const r = d.mutateReview(index, 'reject', 'e-004');
  assert.equal(r.ok, true);
  assert.equal(index.entries['e-004'].status, 'rejected', '候选转 rejected');
  assert.equal(index.entries['e-004'].revisions[0].fact, '错误记忆', '原文保留在 revisions（绝不截断真相）');
  assert.ok(!index.keywordIndex['错误'] || !index.keywordIndex['错误'].includes('e-004'), '拒绝 → 退出倒排索引，不再进 L1/L2');
});

test('tier4 mutateReview replace: 旧事实进 revisions + 新文本生效 + revisions 保留最近 10 版', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-005', fact: '旧文本', status: 'candidate', entity: '未归类', keywords: [] });
  index.entries['e-005'].revisions = Array.from({ length: 12 }, (_, i) => ({ fact: `v${i}` }));
  const r = d.mutateReview(index, 'replace', 'e-005', '新文本（带空格的内容）');
  assert.equal(r.ok, true);
  assert.equal(index.entries['e-005'].status, 'active', 'replace 后转 active');
  assert.equal(index.entries['e-005'].fact, '新文本（带空格的内容）', '新文本生效');
  assert.equal(index.entries['e-005'].revisions.length, 10, '保留最近 10 版（13 条截到 10）');
  assert.equal(index.entries['e-005'].revisions[9].fact, '旧文本', '最后一条是本次写入的旧文本');
});

test('tier4 mutateReview noop/未知: 已是目标态不重复改；找不到/未知动作返回 ok:false', () => {
  const index = d.emptyIndex();
  addEntry(index, { id: 'e-006', fact: '已经是 active', status: 'active' });
  addEntry(index, { id: 'e-007', fact: '已经 rejected', status: 'rejected' });
  const c1 = d.mutateReview(index, 'confirm', 'e-006');
  assert.equal(c1.ok, false); assert.equal(c1.noop, true, 'active 再 confirm → noop');
  const r1 = d.mutateReview(index, 'reject', 'e-007');
  assert.equal(r1.ok, false); assert.equal(r1.noop, true, 'rejected 再 reject → noop');
  const nf = d.mutateReview(index, 'confirm', 'e-999');
  assert.equal(nf.ok, false); assert.equal(nf.noop, undefined, '找不到 → 错误');
  const unk = d.mutateReview(index, 'nuke', 'e-006');
  assert.equal(unk.ok, false, '未知动作 → 错误');
});
