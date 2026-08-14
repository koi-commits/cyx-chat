// distill 拆分（M4.1）— 去重层：LLM 语义去重（批量）+ 启发式去重/冲突处理。
// 依赖：api、text、index、constants。

const { callClaudeSmall } = require('./api');
const {
  normalizeEntity, factSimilarity, agreementKeyOf, agreementRestatementKeyOf,
  sharedContentAnchors, appendHistory, mergeAgreementRestatement
} = require('./text');
const { nextEntryId, updateInvertedIndexes, removeFromInvertedIndexes } = require('./index');
const { AGREEMENT_CHANGE_WORDS, ANCHOR_MERGE_MAX_LEN, todayCN } = require('./constants');

// LLM 语义去重（P2 #16，批量）：启发式漏掉"语义同但字面异"的重复。纯增量，失败回退 {}。
async function semanticDedupBatch(index, newEntries, llmFn = callClaudeSmall) {
  if (!newEntries || !newEntries.length) return {};

  const rows = [];
  for (let i = 0; i < newEntries.length; i++) {
    const fact = newEntries[i];
    if (!fact || !fact.fact || !fact.fact.trim()) continue;
    const entity = normalizeEntity(fact.entity, fact.fact);
    const candIds = new Set();
    for (const kw of (fact.keywords || [])) {
      for (const id of (index.keywordIndex[kw.toLowerCase()] || [])) candIds.add(id);
    }
    const cands = [];
    for (const id of candIds) {
      const e = index.entries[id];
      if (!e || e.status !== 'active' || e.consolidatedInto) continue;
      if (normalizeEntity(e.entity, e.fact) !== entity) continue;
      cands.push({ id, fact: e.fact });
    }
    if (cands.length) rows.push({ idx: i, fact: fact.fact, cands });
  }
  if (!rows.length) return {};

  const prompt = `你是记忆去重助手。判断每条"新事实"是否与它下面的候选"已有事实"语义重复。
已有事实是正身，只回答新事实是否已经表达过相同的信息（措辞不同也算重复）。
输出 JSON 数组，每项：{"idx": <新事实序号>, "match": "<已有事实id或null>"}
"match" 为 null 表示新事实是全新的，不与任何候选重复。只输出 JSON，不要其他文字。

${rows.map(r => `[新事实 #${r.idx}] ${r.fact}\n候选:\n${r.cands.map(c => `- ${c.id}: ${c.fact}`).join('\n')}`).join('\n\n')}`;

  try {
    const result = await llmFn(prompt, 3000);
    const m = result.match(/\[[\s\S]*\]/);
    if (!m) return {};
    let js = m[0].replace(/,(\s*[}\]])/g, '$1');
    const parsed = JSON.parse(js);
    const map = {};
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (item && typeof item.idx === 'number' && item.match && index.entries[item.match]) {
          map[item.idx] = item.match;
        }
      }
    }
    return map;
  } catch (e) {
    console.log(`[distill] LLM 语义去重失败（回退纯启发式）: ${e.message}`);
    return {};
  }
}

async function deduplicateAndMerge(index, newEntries, llmFn = callClaudeSmall) {
  const llmDup = await semanticDedupBatch(index, newEntries, llmFn);

  const accepted = [];
  const today = todayCN();
  const contradictionWords = ['不再', '其实不', '改成了', '换成了', '之前说错了', '不是', '并没有'];

  for (let fi = 0; fi < newEntries.length; fi++) {
    const fact = newEntries[fi];
    if (!fact.fact || !fact.fact.trim()) continue;

    fact.entity = normalizeEntity(fact.entity, fact.fact);

    const llmMatch = llmDup[fi];
    if (llmMatch) {
      const keeper = index.entries[llmMatch];
      const isChange = contradictionWords.some(w => fact.fact.includes(w)) ||
                       AGREEMENT_CHANGE_WORDS.some(w => fact.fact.includes(w));
      if (keeper && keeper.status === 'active' && !keeper.consolidatedInto && !isChange) {
        appendHistory(keeper, { id: llmMatch, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } }, today);
        removeFromInvertedIndexes(index, keeper.id, keeper);
        updateInvertedIndexes(index, keeper.id, keeper);
        console.log(`[distill] LLM 语义去重 → ${keeper.id}: "${fact.fact.slice(0, 30)}..."`);
        continue;
      }
    }

    const newKeywords = new Set((fact.keywords || []).map(k => k.toLowerCase()));
    let isDuplicate = false;
    let isSuperseding = null;

    const candidates = new Set();
    for (const kw of newKeywords) {
      for (const id of (index.keywordIndex[kw] || [])) {
        candidates.add(id);
      }
    }

    for (const id of candidates) {
      const existing = index.entries[id];
      if (!existing || existing.status === 'superseded' || existing.status === 'merged') continue;
      if (existing.consolidatedInto) continue;

      const existingEntity = normalizeEntity(existing.entity, existing.fact);
      if (existingEntity !== fact.entity) continue;

      const sim = factSimilarity(fact, existing);

      const agrKey = agreementKeyOf(fact.fact);
      if (agrKey) {
        const existingAgrKey = agreementKeyOf(existing.fact);
        if (existingAgrKey === agrKey) {
          const isChange = AGREEMENT_CHANGE_WORDS.some(w => fact.fact.includes(w)) ||
                           contradictionWords.some(w => fact.fact.includes(w));
          if (isChange) {
            isSuperseding = id;
            console.log(`[distill] 约定改动优先于合并: "${fact.fact.slice(0, 30)}..." 将取代 ${id}`);
            break;
          }
          isDuplicate = true;
          const upgraded = mergeAgreementRestatement(
            { id, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } },
            existing, today);
          removeFromInvertedIndexes(index, existing.id, existing);
          updateInvertedIndexes(index, existing.id, existing);
          console.log(`[distill] 约定重申${upgraded ? '升级正身' : '并入历史'} ${existing.id}: "${fact.fact.slice(0, 30)}..."`);
          break;
        }
      }

      const restateKey = agreementRestatementKeyOf(fact.fact);
      const isChangeFact = AGREEMENT_CHANGE_WORDS.some(w => fact.fact.includes(w)) ||
                           contradictionWords.some(w => fact.fact.includes(w));
      if (restateKey && !isChangeFact &&
          agreementRestatementKeyOf(existing.fact) === restateKey &&
          (fact.fact || '').length <= ANCHOR_MERGE_MAX_LEN &&
          (existing.fact || '').length <= ANCHOR_MERGE_MAX_LEN &&
          sharedContentAnchors(fact.fact, existing.fact).length >= 1) {
        isDuplicate = true;
        const upgraded = mergeAgreementRestatement(
          { id, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } },
          existing, today);
        removeFromInvertedIndexes(index, existing.id, existing);
        updateInvertedIndexes(index, existing.id, existing);
        console.log(`[distill] 约定复述(锚)${upgraded ? '升级正身' : '并入历史'} ${existing.id}: "${fact.fact.slice(0, 30)}..."`);
        break;
      }

      if (sim > 0.6) {
        isDuplicate = true;
        appendHistory(existing, { id, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } }, today);
        removeFromInvertedIndexes(index, existing.id, existing);
        updateInvertedIndexes(index, existing.id, existing);
        console.log(`[distill] 合并重复 → ${existing.id}: "${fact.fact.slice(0, 30)}..." (相似度 ${sim.toFixed(2)})`);
        break;
      }

      if (sim > 0.5 && existing.status === 'active') {
        const hasContradiction = contradictionWords.some(w => fact.fact.includes(w));
        if (hasContradiction) {
          isSuperseding = id;
          console.log(`[distill] 检测到矛盾: "${fact.fact.slice(0, 30)}..." 将取代 ${id}`);
          break;
        }
      }
    }

    if (isDuplicate) continue;

    const id = nextEntryId(index);
    const candidate = {
      id,
      category: fact.category || 'facts',
      entity: fact.entity || '未归类',
      fact: fact.fact.slice(0, 80),
      date: fact.date || today,
      keywords: fact.keywords || [],
      source: { type: 'conversation', ref: today },
      status: 'active',
      supersedes: isSuperseding,
      supersededBy: null,
      consolidatedInto: null,
      created: new Date().toISOString(),
      updated: new Date().toISOString()
    };
    const entry = candidate;

    if (isSuperseding) {
      const old = index.entries[isSuperseding];
      if (old) {
        old.status = 'superseded';
        old.supersededBy = id;
        old.updated = new Date().toISOString();
      }
    }

    index.entries[id] = entry;
    updateInvertedIndexes(index, id, entry);
    accepted.push(entry);
  }

  return accepted;
}

module.exports = { semanticDedupBatch, deduplicateAndMerge };
