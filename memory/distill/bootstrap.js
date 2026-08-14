// distill 拆分（M4.1）— Bootstrap 模式：从 supplements 回填已有事实到索引。
// 依赖：classify（classifyFacts）、saga（generateSaga）、index（load/nextEntryId/updateInvertedIndexes/save）、markdown、constants。

const fs = require('fs');
const { classifyFacts } = require('./classify');
const { generateSaga } = require('./saga');
const { loadIndex, nextEntryId, updateInvertedIndexes, saveIndex } = require('./index');
const { generateMarkdown, writeMarkdown } = require('./markdown');
const { SUPPLEMENTS, todayCN, DRY } = require('./constants');

function parseSupplementsForFacts() {
  let content;
  try {
    content = fs.readFileSync(SUPPLEMENTS, 'utf8');
  } catch (e) {
    console.log('[distill] supplements 文件不存在，跳过 bootstrap');
    return [];
  }

  const facts = [];
  // 匹配所有 "自动提取" 块（兼容多种日期格式）
  const blocks = content.split(/^---$/m);
  for (const block of blocks) {
    // 跳过 形象改进笔记
    if (block.includes('形象改进笔记')) continue;
    // 跳过 frontmatter
    if (block.includes('node_type: memory')) continue;

    // 提取日期
    let dateMatch = block.match(/自动提取\s*[·(]\s*(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    let date = null;
    if (dateMatch) {
      date = `${dateMatch[1]}-${String(dateMatch[2]).padStart(2, '0')}-${String(dateMatch[3]).padStart(2, '0')}`;
    }

    // 提取事实行
    const lines = block.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // 跳过分隔线和标题
      if (trimmed.startsWith('---') || trimmed.startsWith('#') || trimmed.startsWith('自动提取')) continue;
      if (trimmed.startsWith('形象改进笔记')) continue;
      // 匹配以 - 或 cyx/lzt 开头的事实
      if (trimmed.startsWith('-') || trimmed.startsWith('cyx') || trimmed.startsWith('lzt')) {
        const factText = trimmed.replace(/^[\s\-•·]+/, '').trim();
        if (factText && factText.length > 5 && !factText.startsWith('originSessionId') && !factText.startsWith('modified')) {
          facts.push({ text: factText, date: date || '2026-07-20' });
        }
      }
    }
  }

  console.log(`[distill] 从 supplements 解析出 ${facts.length} 条已有事实`);
  return facts;
}

async function runBootstrap() {
  console.log('[distill] === Bootstrap 模式：从 supplements 回填索引 ===');

  const rawFacts = parseSupplementsForFacts();
  if (rawFacts.length === 0) {
    console.log('[distill] 无可回填的事实');
    return;
  }

  // 分批分类（每批 8 条，避免大 JSON 格式不稳定）
  const BATCH = 8;
  let allEntries = [];
  for (let i = 0; i < rawFacts.length; i += BATCH) {
    const batch = rawFacts.slice(i, i + BATCH);
    const batchText = batch.map(f => `- ${f.text}`).join('\n');
    const classified = await classifyFacts(batchText);
    // 回填日期
    for (let j = 0; j < classified.length; j++) {
      classified[j].date = batch[j]?.date || classified[j].date;
    }
    allEntries = allEntries.concat(classified);
  }

  // 创建全新索引
  const index = loadIndex();
  // 清空（bootstrap 重建）
  index.entries = {};
  index.keywordIndex = {};
  index.entityIndex = {};
  index.timeline = {};

  for (const fact of allEntries) {
    if (!fact.fact || !fact.fact.trim()) continue;
    const id = nextEntryId(index);
    const entry = {
      id,
      category: fact.category || 'facts',
      entity: fact.entity || '未归类',
      fact: fact.fact.slice(0, 80),
      date: fact.date || todayCN(),
      keywords: fact.keywords || [],
      source: { type: 'bootstrap', ref: 'supplements' },
      status: 'active',
      supersedes: null,
      supersededBy: null,
      consolidatedInto: null,
      created: new Date().toISOString(),
      updated: new Date().toISOString()
    };
    index.entries[id] = entry;
    updateInvertedIndexes(index, id, entry);
  }

  index.runCount = 0;

  // 首次生成 saga
  await generateSaga(index);

  // 写入
  if (DRY) {
    console.log('\n[distill] --dry 模式，预览不写入。');
    console.log(`[distill] JSON 条目: ${Object.keys(index.entries).length}`);
    console.log(generateMarkdown(index));
  } else {
    saveIndex(index);
    writeMarkdown(index);
    console.log(`[distill] Bootstrap 完成: ${Object.keys(index.entries).length} 条已入库`);
  }
}

module.exports = { parseSupplementsForFacts, runBootstrap };
