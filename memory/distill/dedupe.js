// distill 拆分（M4.1）— 去重层：LLM 语义去重（批量）+ 启发式去重/冲突处理。
// tier 1+2（2026-08-16）：candidate 判定 + 置信度 + 来源（sources[]）+ 自动晋升（重复出现/强烈表达）。
// 依赖：api、text、index、constants。

const crypto = require('crypto');
const { callClaudeSmall } = require('./api');
const {
  normalizeEntity, factSimilarity, agreementKeyOf, agreementRestatementKeyOf,
  sharedContentAnchors, appendHistory, mergeAgreementRestatement
} = require('./text');
const { nextEntryId, updateInvertedIndexes, removeFromInvertedIndexes } = require('./index');
const {
  AGREEMENT_CHANGE_WORDS, ANCHOR_MERGE_MAX_LEN, todayCN,
  STRONG_ASSERTION_WORDS, KNOWN_ENTITIES, CANDIDATE_SHORT_FACT,
  CANDIDATE_AMBIGUOUS_MIN, CANDIDATE_AMBIGUOUS_MAX, HIGH_IMPACT_KEYWORDS
} = require('./constants');

// === 记忆纠错层（tier 1+2）—— 纯函数，供审阅/测试复用 ===

// 事实原文指纹（来源可追溯，去重 provenance）
function sha256(s) {
  return crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16);
}

// 置信度（0-1，审阅展示用；不直接决定候选——候选由风险信号决定，保持"默认自动晋升"）
function computeConfidence(fact) {
  const text = fact.fact || '';
  const entity = fact.entity || '未归类';
  const len = text.length;
  let c = 0.5;
  if (KNOWN_ENTITIES.includes(entity)) c += 0.15;
  if (len >= 20) c += 0.15; else if (len >= 12) c += 0.05;
  if ((fact.keywords || []).length >= 2) c += 0.1;
  if (STRONG_ASSERTION_WORDS.some(w => text.includes(w))) c += 0.1;
  if (entity === '未归类') c -= 0.1;
  if (len < 8) c -= 0.1;
  return Math.max(0, Math.min(1, Math.round(c * 100) / 100));
}

// 高影响事实（健康/身份/住址/时间安排/长期承诺，2026-08-16）：宁多收漏审
function isHighImpact(text) {
  const t = String(text || '');
  return HIGH_IMPACT_KEYWORDS.some(w => t.includes(w));
}

// 候选判定：只有风险信号才标 candidate，否则默认 active。
// ① 强烈表达 → 自动晋升（active） ② 实体未归类 + 过短 → 需要人判断
// ③ 与现有 active 模糊重叠（[0.45, 0.6)，既非清断重复也非清断矛盾）→ 需要人判断
// ④ 高影响事实（2026-08-16，步骤 4 追加）→ 强制 candidate——**即使默认强表达自动晋升**，
//    一次误提炼在长期上下文里放大的代价，比审阅队列多一条的代价大得多
function decideEntryStatus(fact, ambiguousMatch) {
  const text = fact.fact || '';
  if (isHighImpact(text)) return 'candidate';
  if (STRONG_ASSERTION_WORDS.some(w => text.includes(w))) return 'active';
  if ((fact.entity || '未归类') === '未归类' && text.length < CANDIDATE_SHORT_FACT) return 'candidate';
  if (ambiguousMatch) return 'candidate';
  return 'active';
}

// 重复出现 → 自动晋升：存量 candidate 吸收新事实、转 active、置信度上浮。
// 返回是否真的晋升（高影响候选只加强、不自动晋升——待 lzt 人工确认，2026-08-16）。
function promoteCandidate(candidate, fact, today) {
  appendHistory(candidate, {
    id: null, date: fact.date || today, fact: fact.fact,
    keywords: fact.keywords, source: { ref: today }
  }, today);
  if (isHighImpact(candidate.fact)) {
    candidate.confidence = Math.min(1, Math.round(((candidate.confidence ?? 0.5) + 0.1) * 100) / 100);
    candidate.updated = new Date().toISOString();
    return false;
  }
  candidate.status = 'active';
  candidate.confidence = Math.min(1, Math.round(((candidate.confidence ?? 0.5) + 0.2) * 100) / 100);
  candidate.updated = new Date().toISOString();
  return true;
}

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
    // 不传预算 → 由 llmFn（默认 callClaudeSmall）用 api.js 的 DEFAULT_MAX_TOKENS（现为 32000，
    // 2026-09-19 由 8000 抬高）；老早传的 3000 会被思考吃光 ⇒ 别在这里写死预算。
    const result = await llmFn(prompt);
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

async function deduplicateAndMerge(index, newEntries, opts = {}, llmFn = callClaudeSmall) {
  const log = opts.log || null;
  const llmDup = await semanticDedupBatch(index, newEntries, llmFn);

  const accepted = [];
  const promoted = [];   // 自动晋升的存量 candidate（重复出现）
  const superseded = []; // 本次冲突替代记录（review.md 展示）
  const today = todayCN();
  const contradictionWords = ['不再', '其实不', '改成了', '换成了', '之前说错了', '不是', '并没有'];

  for (let fi = 0; fi < newEntries.length; fi++) {
    const fact = newEntries[fi];
    if (!fact.fact || !fact.fact.trim()) continue;

    fact.entity = normalizeEntity(fact.entity, fact.fact);

    // 来源（tier 1+2）：excerptHash 是事实原文指纹，log 是对话日志文件名（exchangeId 暂无法从自由文本推导）
    const sourceRef = { type: 'conversation', ref: today };
    const sourceDetail = { log, exchangeId: null, excerptHash: sha256(fact.fact) };

    const llmMatch = llmDup[fi];
    if (llmMatch) {
      const keeper = index.entries[llmMatch];
      const isChange = contradictionWords.some(w => fact.fact.includes(w)) ||
                       AGREEMENT_CHANGE_WORDS.some(w => fact.fact.includes(w));
      if (keeper && keeper.status === 'active' && !keeper.consolidatedInto && !isChange) {
        appendHistory(keeper, { id: null, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } }, today);
        removeFromInvertedIndexes(index, keeper.id, keeper);
        updateInvertedIndexes(index, keeper.id, keeper);
        console.log(`[distill] LLM 语义去重 → ${keeper.id}: "${fact.fact.slice(0, 30)}..."`);
        continue;
      }
    }

    const newKeywords = new Set((fact.keywords || []).map(k => k.toLowerCase()));
    let isDuplicate = false;
    let isSuperseding = null;
    let ambiguousMatch = false;

    const candidates = new Set();
    for (const kw of newKeywords) {
      for (const id of (index.keywordIndex[kw] || [])) {
        candidates.add(id);
      }
    }

    for (const id of candidates) {
      const existing = index.entries[id];
      if (!existing || existing.status === 'superseded' || existing.status === 'merged' || existing.status === 'rejected') continue;
      if (existing.consolidatedInto) continue;

      const existingEntity = normalizeEntity(existing.entity, existing.fact);
      if (existingEntity !== fact.entity) continue;

      const sim = factSimilarity(fact, existing);

      // 命中存量 candidate（待判断项）→ 重复出现，自动晋升（"重复出现"信号）
      if (existing.status === 'candidate') {
        const repeat = sim > 0.6 ||
          sharedContentAnchors(fact.fact, existing.fact).length >= 1 ||
          (agreementKeyOf(fact.fact) && agreementKeyOf(fact.fact) === agreementKeyOf(existing.fact));
        if (repeat) {
          const didPromote = promoteCandidate(existing, fact, today);
          removeFromInvertedIndexes(index, existing.id, existing);
          updateInvertedIndexes(index, existing.id, existing);
          if (didPromote) {
            promoted.push({ id: existing.id, fact: existing.fact, from: 'repeat' });
            console.log(`[distill] 自动晋升（重复出现） ${existing.id}: "${fact.fact.slice(0, 30)}..."`);
          } else {
            console.log(`[distill] 高影响候选加强（不自动晋升，待审批） ${existing.id}: "${fact.fact.slice(0, 30)}..."`);
          }
          isDuplicate = true;
          break;
        }
        continue; // 没到重复线，不拿候选去 merge
      }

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
        appendHistory(existing, { id: null, date: fact.date || today, fact: fact.fact, keywords: fact.keywords, source: { ref: today } }, today);
        removeFromInvertedIndexes(index, existing.id, existing);
        updateInvertedIndexes(index, existing.id, existing);
        console.log(`[distill] 合并重复 → ${existing.id}: "${fact.fact.slice(0, 30)}..." (相似度 ${sim.toFixed(2)})`);
        break;
      }

      if (sim > 0.5) {
        const hasContradiction = contradictionWords.some(w => fact.fact.includes(w));
        if (hasContradiction) {
          isSuperseding = id;
          console.log(`[distill] 检测到矛盾: "${fact.fact.slice(0, 30)}..." 将取代 ${id}`);
          break;
        }
      }

      // 模糊重叠：没清断重复(>0.6)也没清断矛盾 → 需要人判断（tier 1+2 候选信号）
      if (sim >= CANDIDATE_AMBIGUOUS_MIN && sim < CANDIDATE_AMBIGUOUS_MAX) {
        ambiguousMatch = true;
      }
    }

    if (isDuplicate) continue;

    const id = nextEntryId(index);
    // 冲突替代的必然是修正后的真相 → 自动 active；其余按风险信号决定候选
    const status = isSuperseding ? 'active' : decideEntryStatus(fact, ambiguousMatch);
    const entry = {
      id,
      category: fact.category || 'facts',
      entity: fact.entity || '未归类',
      fact: fact.fact.slice(0, 80),
      date: fact.date || today,
      keywords: fact.keywords || [],
      source: sourceRef,                       // 向后兼容（markdown 渲染读 source.ref）
      sources: [sourceDetail],                 // tier 1+2 富来源
      revisions: [],
      confidence: computeConfidence(fact),
      status,
      supersedes: isSuperseding,
      supersededBy: null,
      consolidatedInto: null,
      created: new Date().toISOString(),
      updated: new Date().toISOString()
    };

    if (isSuperseding) {
      const old = index.entries[isSuperseding];
      if (old) {
        old.status = 'superseded';
        old.supersededBy = id;
        old.updated = new Date().toISOString();
        superseded.push({ id, oldId: old.id, reason: 'supersede', fact: fact.fact });
      }
    }

    index.entries[id] = entry;
    // 候选也入倒排索引（供重复出现晋升），但不进 L1/L2（渲染层按 active 过滤）
    updateInvertedIndexes(index, id, entry);
    accepted.push(entry);
    if (status === 'candidate') {
      console.log(`[distill] ⏳ 新候选 ${id}（${computeConfidence(fact)} 置信）: "${fact.fact.slice(0, 30)}..." — 待人工判断（--confirm/--reject）`);
    }
  }

  return { accepted, promoted, superseded };
}

module.exports = { semanticDedupBatch, deduplicateAndMerge, computeConfidence, decideEntryStatus, promoteCandidate, isHighImpact, sha256 };
