// distill 拆分（M4.1）— 文本/实体/约定/称呼分析层。
// 纯函数为主（appendHistory/mergeAgreementRestatement/foldVictimHistory 会原地改条目，但不碰 fs/API）。
// 依赖：constants。

const {
  CANON_ENTITY_MAP, COUPLE_KEYWORDS, MILESTONE_KEYWORDS,
  CANON_AGREEMENT_NOUNS, CANON_COMPOUND_TOPICS, AGREEMENT_CHANGE_WORDS,
  PURE_RESTATE_MAX_LEN, AGREEMENT_NOUN_ALIAS, CONTENT_ANCHORS,
  PROPER_NOUN_ANCHORS, ANCHOR_MERGE_MAX_LEN,
  PURE_ADDRESS_PHRASES, PURE_GENERIC_FRAMING
} = require('./constants');

// === 实体归一化 ===
// 规范化实体：先查映射，再启发式纠正单侧误标
function normalizeEntity(entity, factText) {
  let e = (entity || '未归类').trim();
  if (CANON_ENTITY_MAP[e]) e = CANON_ENTITY_MAP[e];
  if ((e === 'cyx' || e === 'lzt') && factText) {
    const mentionsBoth = factText.includes('cyx') && factText.includes('lzt');
    const hasCoupleKw = COUPLE_KEYWORDS.some(w => factText.includes(w));
    if (mentionsBoth && hasCoupleKw) e = 'cyx↔lzt';
  }
  if (e === '未归类' && factText && (factText.includes('两人') || factText.includes('二人')) &&
      COUPLE_KEYWORDS.some(w => factText.includes(w))) {
    e = 'cyx↔lzt';
  }
  return e;
}

// 里程碑 pin（v0.3）：关系性质变化的关键事件永不归档
function isMilestone(entry) {
  const text = ((entry.fact || '') + ' ' + (entry.keywords || []).join(' ')).toLowerCase();
  return MILESTONE_KEYWORDS.some(kw => text.includes(kw));
}

// === 约定类 canonical 合并（v0.4）===
// 命中哪些约定名词（子串去重：铁底线 命中时不单独算 底线）
function matchAgreementNouns(text) {
  const hits = [];
  for (const n of CANON_AGREEMENT_NOUNS) {
    if ((text || '').includes(n)) hits.push(n);
  }
  return hits.filter(n => !hits.some(other => other !== n && other.includes(n)));
}

// 纯重申 → 返回约定键（约定名词）；否则 null
function agreementKeyOf(text) {
  if (!text) return null;
  const nouns = matchAgreementNouns(text);
  if (nouns.length !== 1) return null;
  if (CANON_COMPOUND_TOPICS.some(w => text.includes(w))) return null;
  const n = nouns[0];
  if (new RegExp(n + '(快|即将|马上)?就?(结束|过后|期间|之前|之后|第\\d+[天次回夜])').test(text)) return null;
  const dt = distinctiveText(text);
  if (!dt || dt.length > PURE_RESTATE_MAX_LEN) return null;
  return nouns[0];
}

// v0.4.2：时间尾巴守卫（宽松版）
function timeTailGuardV2(text) {
  for (const n of CANON_AGREEMENT_NOUNS) {
    if (!(text || '').includes(n)) continue;
    const m = new RegExp(n + '(快|即将|马上)?就?(结束|过后|期间|之前|之后|第\\d+[天次回夜])').exec(text);
    if (m) {
      const after = text.slice(m.index + m[0].length);
      if (distinctiveText(after).length < 4) return true;
    }
  }
  return false;
}

// 两文本都命中的内容锚（去重返回）
function sharedContentAnchors(a, b) {
  const la = (a || '').toLowerCase(), lb = (b || '').toLowerCase();
  return CONTENT_ANCHORS.filter(x => la.includes(x) && lb.includes(x));
}

// v0.4.2：宽松约定键——恰好一个约定名词（别名归一）+ 非时间背景 → 返回归一键；否则 null。
function agreementRestatementKeyOf(text) {
  if (!text) return null;
  const nouns = matchAgreementNouns(text);
  if (nouns.length !== 1) return null;
  if (timeTailGuardV2(text)) return null;
  return AGREEMENT_NOUN_ALIAS[nouns[0]] || nouns[0];
}

// v0.4.2：展示层近似重复判定
function isNearDuplicate(a, b) {
  const ta = a.fact || '', tb = b.fact || '';
  if (!ta || !tb) return false;
  if (ta.length > ANCHOR_MERGE_MAX_LEN || tb.length > ANCHOR_MERGE_MAX_LEN) return false;
  const na = matchAgreementNouns(ta).map(n => AGREEMENT_NOUN_ALIAS[n] || n);
  const nb = matchAgreementNouns(tb).map(n => AGREEMENT_NOUN_ALIAS[n] || n);
  if (na.length && nb.some(n => na.includes(n)) && sharedContentAnchors(ta, tb).length >= 1) return true;
  const shared = sharedContentAnchors(ta, tb);
  if (shared.length >= 2 && shared.some(x => PROPER_NOUN_ANCHORS.includes(x))) return true;
  return factSimilarity({ fact: ta, keywords: a.keywords || [] }, { fact: tb, keywords: b.keywords || [] }) > 0.6;
}

// v0.4.3 展示层：纯称呼断言检测（residue-based）
function isPureAddressAssertion(fact) {
  if (!fact) return false;
  if (fact.length > 80) return false;
  const low = fact.toLowerCase();
  if (!PURE_ADDRESS_PHRASES.some(w => low.includes(w))) return false;
  let t = distinctiveText(low);
  t = t.replace(/^[与和及于]?(cyx|lzt)/, '');
  for (const w of PURE_ADDRESS_PHRASES) t = t.split(w).join('');
  for (const w of PURE_GENERIC_FRAMING) t = t.split(w).join('');
  return t === '';
}

// === 文本相似度 ===
function normText(s) {
  return (s || '').replace(/[\s，。、；：,;.!！？?—–\-·'"“”‘’（）()/\\]/g, '').toLowerCase();
}
// 区分性文本：剥离日期表达式 + 开头实体前缀
function distinctiveText(s) {
  let t = (s || '').toLowerCase();
  t = t.replace(/\d{4}[年\-/.]\d{1,2}[月\-/.]\d{1,2}日?/g, '');
  t = t.replace(/(\d{1,2})月(\d{1,2})日/g, '');
  t = t.replace(/\d{4}\d{2}\d{2}/g, '');
  t = t.replace(/^\s*(cyx|lzt|两人|同日|当天|当日|当晚|随后|后来|期间)((与|和|及|于)\s*(lzt|cyx))?[\s,，:：]*/g, '');
  return t.replace(/[\s，。、；：,;.!！？?—–\-·'"“”‘’（）()/\\]/g, '');
}
function bigramSet(s) {
  const t = distinctiveText(s);
  const set = new Set();
  for (let i = 0; i + 1 < t.length; i++) set.add(t.slice(i, i + 2));
  return set;
}
function bigramJaccard(a, b) {
  const sa = bigramSet(a), sb = bigramSet(b);
  const inter = [...sa].filter(x => sb.has(x)).length;
  const union = new Set([...sa, ...sb]).size;
  return union ? inter / union : 0;
}
function jaccardSimilarity(setA, setB) {
  const intersection = [...setA].filter(x => setB.has(x)).length;
  const union = new Set([...setA, ...setB]).size;
  return union === 0 ? 0 : intersection / union;
}
// 综合相似度：区分性文本 bigram 是主信号，关键词只作弱辅助。
function factSimilarity(a, b) {
  const kwA = new Set((a.keywords || []).map(k => k.toLowerCase()));
  const kwB = new Set((b.keywords || []).map(k => k.toLowerCase()));
  const kwJ = jaccardSimilarity(kwA, kwB);
  const bigJ = bigramJaccard(a.fact || '', b.fact || '');
  if (bigJ >= 0.5) return bigJ;
  if (bigJ >= 0.3 && kwJ >= 0.8) return Math.max(bigJ, kwJ * 0.7);
  return bigJ;
}

// === 条目合并 helper（原地改条目）===
function foldVictimHistory(keep, victim, today) {
  if (!victim || !victim.history || !victim.history.length) return;
  if (!keep.history) keep.history = [];
  for (const h of victim.history) {
    if (!h || !h.fact) continue;
    if (!keep.history.some(x => x.fact === h.fact)) {
      keep.history.push({ id: h.id || null, date: h.date || victim.date || today || '', fact: h.fact, source: h.source || null });
    }
  }
  keep.history.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
}

function appendHistory(keep, victim, today) {
  if (!keep.history) keep.history = [];
  const date = victim.date || today;
  const fact = victim.fact || '';
  if (!keep.history.some(h => h.fact === fact)) {
    keep.history.push({ id: victim.id || null, date, fact, source: (victim.source && victim.source.ref) || null });
  }
  foldVictimHistory(keep, victim, today);
  keep.history.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  keep.keywords = [...new Set([...(keep.keywords || []), ...(victim.keywords || [])])];
  if (date > (keep.date || '')) keep.date = date;
  keep.updated = new Date().toISOString();
}

// v0.4.1：约定重申并入的"完整版升级"
function mergeAgreementRestatement(entry, existing, today) {
  const dtOld = distinctiveText(existing.fact);
  const dtNew = distinctiveText(entry.fact);
  if (dtOld && dtNew.includes(dtOld) && dtNew.length > dtOld.length) {
    const oldMain = {
      id: existing.id,
      date: existing.date,
      fact: existing.fact,
      source: (existing.source && existing.source.ref) || null
    };
    if (!existing.history) existing.history = [];
    if (!existing.history.some(h => h.fact === oldMain.fact)) {
      existing.history.unshift(oldMain);
    }
    existing.history.sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    existing.fact = (entry.fact || '').slice(0, 80);
    existing.keywords = [...new Set([...(existing.keywords || []), ...(entry.keywords || [])])];
    if ((entry.date || today) > (existing.date || '')) existing.date = entry.date || today;
    existing.updated = new Date().toISOString();
    foldVictimHistory(existing, entry, today);
    return true;
  }
  appendHistory(existing, entry, today);
  return false;
}

// === 自动挂关联：根据新事实内容推断关联的记忆文件 ===
const RELATED_RULES = [
  { keywords: ['Sakura', '绘梨衣', '告白', '爱你', '约定'], target: '[[cyx-persona]]' },
  { keywords: ['画像卡', '身份声明', '称呼约定'], target: '[[cyx-persona]]' },
  { keywords: ['修复', 'bug', '脚本', 'skill', 'Codex', 'Obsidian', 'GitHub', '配置', '代理'], target: '[[tech-log]]' },
  { keywords: ['学习', '网课', '课程', '高数', 'C语言'], target: '[[tech-log]]' },
  { keywords: ['谷歌账号', 'Gmail', 'Skinny卡', '验证码'], target: '[[gmail-account-info]]' },
  { keywords: ['我们聊', '那次对话', '说过的话'], target: '[[cyx-conversation-log]]' },
  { keywords: ['口头禅', '说话方式', '表达', '习惯', '句式'], target: '[[lzt-language-habits]]' },
];

function inferRelatedFiles(factsText) {
  const targets = new Set();
  for (const rule of RELATED_RULES) {
    for (const kw of rule.keywords) {
      if (factsText.includes(kw)) {
        targets.add(rule.target);
        break;
      }
    }
  }
  return [...targets];
}

module.exports = {
  normalizeEntity, isMilestone,
  matchAgreementNouns, agreementKeyOf, timeTailGuardV2, sharedContentAnchors,
  agreementRestatementKeyOf, isNearDuplicate, isPureAddressAssertion,
  normText, distinctiveText, bigramSet, bigramJaccard, jaccardSimilarity, factSimilarity,
  foldVictimHistory, appendHistory, mergeAgreementRestatement, inferRelatedFiles
};
