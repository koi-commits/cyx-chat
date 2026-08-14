// distill 拆分（M4.1）— 合并层：mergeExistingDuplicates（一次性迁移合并）+ runMigration（--migrate 编排）。
// 依赖：text、index、markdown、constants。

const fs = require('fs');
const {
  normalizeEntity, distinctiveText, factSimilarity, agreementKeyOf,
  agreementRestatementKeyOf, sharedContentAnchors, appendHistory, mergeAgreementRestatement
} = require('./text');
const { rebuildInvertedIndexes, loadIndex, saveIndex } = require('./index');
const { writeMarkdown } = require('./markdown');
const { AGREEMENT_CHANGE_WORDS, ANCHOR_MERGE_MAX_LEN, todayCN, PREVIEW, INDEX_JSON, INDEX_MD } = require('./constants');

// 合并既有重复：同规范实体下，区分性文本相似 ≥0.5 或包含关系 → 并入 keeper（保留时间线）
function mergeExistingDuplicates(index) {
  // 1) 全量实体归一化（映射 + 单侧误标纠正）
  for (const entry of Object.values(index.entries)) {
    entry.entity = normalizeEntity(entry.entity, entry.fact);
  }
  // v0.4：历史 consolidate 后 status 仍为 active 的死条目正名为 merged
  // （它们本就被所有过滤逻辑排除，这里只是让原始 JSON 不再虚高、不再误导人）
  let normalized = 0;
  for (const entry of Object.values(index.entries)) {
    if (entry.status === 'active' && entry.consolidatedInto) {
      entry.status = 'merged';
      entry.updated = new Date().toISOString();
      normalized++;
    }
  }
  if (normalized) console.log(`[migrate] 正名 ${normalized} 条历史死条目 status=active → merged（数据整理，不影响任何过滤）`);
  // 2) 重建倒排索引（实体变了，必须重建）
  rebuildInvertedIndexes(index);

  const today = todayCN();
  const groups = {};
  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active' || entry.consolidatedInto) continue;
    if (!groups[entry.entity]) groups[entry.entity] = [];
    groups[entry.entity].push(id);
  }

  let merged = 0;
  const report = [];

  // v0.4：约定类先并 —— 同一约定"纯重申"归入一页（最新日期优先当 canonical，原话全进 history）
  for (const [entity, ids] of Object.entries(groups)) {
    const byKey = {};
    for (const id of ids) {
      const entry = index.entries[id];
      const key = agreementKeyOf(entry.fact);
      if (!key) continue;
      if (!byKey[key]) byKey[key] = [];
      byKey[key].push(entry);
    }
    for (const [key, entries] of Object.entries(byKey)) {
      if (entries.length < 2) continue;
      const keeper = entries
        .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.fact || '').length - (a.fact || '').length)[0];
      for (const e of entries) {
        if (e.id === keeper.id) continue;
        // v0.4.1：升级判定（新文本 ⊇ 正身 → 顶替；否则并进 history）
        const upgraded = mergeAgreementRestatement(e, keeper, today);
        e.status = 'merged';
        e.consolidatedInto = keeper.id;
        e.updated = new Date().toISOString();
        merged++;
        report.push(`  约定并页${upgraded ? '(升级)' : ''} ${keeper.id} ← ${e.id} [${entity}] · ${key}`);
      }
    }
  }

  // v0.4.2：同约定名词（别名归一）+ 共享内容锚 → 复述并页（补上面 A 的盲区：长句/复合句）。
  // 时间尾巴守卫 + 复合长条目长度守卫 + 改动词守卫兜底。
  for (const [entity, ids] of Object.entries(groups)) {
    const byKey = {};
    for (const id of ids) {
      const e = index.entries[id];
      if (!e || e.status !== 'active' || e.consolidatedInto) continue;
      const k = agreementRestatementKeyOf(e.fact);
      if (!k) continue;
      if (!byKey[k]) byKey[k] = [];
      byKey[k].push(e);
    }
    for (const [key, entries] of Object.entries(byKey)) {
      if (entries.length < 2) continue;
      const sorted = [...entries]
        .sort((a, b) => (b.date || '').localeCompare(a.date || '') || (b.fact || '').length - (a.fact || '').length);
      const keepers = [];
      for (const e of sorted) {
        if (e.status !== 'active' || e.consolidatedInto) continue;
        if (AGREEMENT_CHANGE_WORDS.some(w => (e.fact || '').includes(w))) { keepers.push(e); continue; }
        let target = null;
        for (const kp of keepers) {
          if ((e.fact || '').length > ANCHOR_MERGE_MAX_LEN || (kp.fact || '').length > ANCHOR_MERGE_MAX_LEN) continue;
          if (sharedContentAnchors(e.fact, kp.fact).length >= 1) { target = kp; break; }
        }
        if (target) {
          const upgraded = mergeAgreementRestatement(e, target, today);
          e.status = 'merged';
          e.consolidatedInto = target.id;
          e.updated = new Date().toISOString();
          merged++;
          report.push(`  约定复述(锚)${upgraded ? '(升级)' : ''} ${target.id} ← ${e.id} [${entity}] · ${key}`);
        } else {
          keepers.push(e);
        }
      }
    }
  }

  for (const [entity, ids] of Object.entries(groups)) {
    if (ids.length < 2) continue;
    // 按 fact 长度降序 → 最完整的先当 keeper
    const sorted = ids
      .map(id => index.entries[id])
      .sort((a, b) => (b.fact || '').length - (a.fact || '').length);

    const keepers = [];
    for (const entry of sorted) {
      if (entry.status !== 'active' || entry.consolidatedInto) continue; // 约定并页已并掉的跳过
      let target = null;
      for (const k of keepers) {
        const comparable = [k.fact, ...(k.history || []).map(h => h.fact)];
        const sameAsAny = comparable.some(t => {
          if (factSimilarity({ fact: t, keywords: k.keywords }, entry) >= 0.5) return true;
          const nt = distinctiveText(t), ne = distinctiveText(entry.fact);
          // keeper 文本包含 candidate 文本 → 是它的完整版
          if (nt.length >= 8 && nt.includes(ne)) return true;
          return false;
        });
        if (sameAsAny) { target = k; break; }
      }
      if (target) {
        appendHistory(target, entry, today);
        entry.status = 'merged';
        entry.consolidatedInto = target.id;
        entry.updated = new Date().toISOString();
        merged++;
        report.push(`  归入 ${target.id} ← ${entry.id} [${entity}]`);
      } else {
        keepers.push(entry);
      }
    }
  }
  if (report.length) console.log('[migrate] 合并明细（前 60 条）:\n' + report.slice(0, 60).join('\n'));
  return merged;
}

async function runMigration() {
  console.log('[migrate] 加载索引...');
  const index = loadIndex();
  const before = Object.values(index.entries).filter(e => e.status === 'active' && !e.consolidatedInto).length;

  const merged = mergeExistingDuplicates(index);

  const afterEntries = Object.values(index.entries).filter(e => e.status === 'active' && !e.consolidatedInto);
  const after = afterEntries.length;
  const ec = {};
  for (const e of afterEntries) ec[e.entity] = (ec[e.entity] || 0) + 1;

  console.log(`\n[migrate] 迁移前活跃: ${before} 条 | 合并: ${merged} 条 | 迁移后有效: ${after} 条`);
  console.log('[migrate] 归一化后实体分布:', Object.entries(ec).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, v]) => `${k}:${v}`).join('  '));

  if (PREVIEW) {
    console.log('[migrate] --dry/彩排：不写入。');
    return;
  }

  // 备份后写入
  const stamp = todayCN();
  for (const f of [INDEX_JSON, INDEX_MD]) {
    try { fs.copyFileSync(f, f + '.bak-' + stamp); } catch (e) { console.log(`[migrate] 备份失败 ${f}: ${e.message}`); }
  }
  saveIndex(index);
  writeMarkdown(index);
  console.log('[migrate] 已写入 memory-index.json + memory-index.md（已备份 .bak-' + stamp + '）');
}

module.exports = { mergeExistingDuplicates, runMigration };
