// 分析 memory-index.json：实体分布 + 重复聚类（只读，不改文件）
// 用法: node analyze-index.js
const fs = require('fs');
const path = require('path');
const { paths } = require('../config/identity');
const INDEX_JSON = path.join(paths.memoryDir, '我们的记忆', 'memory-index.json');

const idx = JSON.parse(fs.readFileSync(INDEX_JSON, 'utf8'));
const entries = Object.values(idx.entries);
console.log(`总条目: ${entries.length}`);
console.log(`status 分布:`, entries.reduce((a, e) => (a[e.status] = (a[e.status] || 0) + 1, a), {}));
console.log(`category 分布:`, entries.reduce((a, e) => (a[e.category] = (a[e.category] || 0) + 1, a), {}));

// 实体分布
const entityCount = {};
for (const e of entries) entityCount[e.entity] = (entityCount[e.entity] || 0) + 1;
const sorted = Object.entries(entityCount).sort((a, b) => b[1] - a[1]);
console.log(`\n=== 实体分布（前 40）===`);
for (const [ent, cnt] of sorted.slice(0, 40)) console.log(`${String(cnt).padStart(3)}  "${ent}"`);

// 看几条实际条目结构
console.log(`\n=== 前 3 条条目结构 ===`);
for (const e of entries.slice(0, 3)) console.log(JSON.stringify(e, null, 1).slice(0, 600), '\n');

// 找出同事实不同实体的重复（按 fact 关键词前缀聚类）
console.log(`\n=== 疑似重复（fact 前 12 字相同）===\n`);
const byPrefix = {};
for (const e of entries) {
  if (e.status !== 'active') continue;
  const p = (e.fact || '').replace(/[\s，。、；：,;]/g, '').slice(0, 12);
  if (p.length < 4) continue;
  if (!byPrefix[p]) byPrefix[p] = [];
  byPrefix[p].push(e);
}
let dupGroups = 0;
for (const [p, list] of Object.entries(byPrefix)) {
  if (list.length >= 2) {
    dupGroups++;
    console.log(`「${p}」×${list.length}:`);
    for (const e of list) console.log(`   [${e.entity}] ${e.date} | ${e.fact.slice(0, 60)} | ${e.source?.ref || '?'}`);
  }
}
console.log(`\n疑似重复组数: ${dupGroups}`);
