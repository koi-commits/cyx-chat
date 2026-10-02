// distill 拆分（M4.1）— 生命周期：归档三态（active→cooling→archived）+ 碎片合并（每 N 次）。
// 依赖：text（isMilestone）、api（callClaudeSmall）、index（nextEntryId/updateInvertedIndexes）、constants。

const { isMilestone } = require('./text');
const { callClaudeSmall, CONSOLIDATE_MAX_TOKENS } = require('./api');
const { nextEntryId, updateInvertedIndexes } = require('./index');
const {
  ARCHIVE_DAYS, COOLING_DAYS, CONSOLIDATE_INTERVAL, CONSOLIDATE_MIN_FRAGMENTS, todayCN
} = require('./constants');

function archiveOldEntries(index, maxAgeDays = ARCHIVE_DAYS) {
  const cutoffStr = todayCN(maxAgeDays);
  let count = 0;

  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active') continue;
    // 里程碑 pin：关系性质变化的关键事件永不归档（按实时关键词表判定，不读陈旧 milestone 字段）
    if (isMilestone(entry)) continue;
    if ((entry.date || '') < cutoffStr) {
      entry.status = 'archived';
      entry.updated = new Date().toISOString();
      count++;
    }
  }

  if (count > 0) {
    console.log(`[distill] 归档了 ${count} 条超过 ${maxAgeDays} 天的记忆`);
  }

  // 冷却标记：14-90 天
  const coolingStr = todayCN(COOLING_DAYS);

  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active') continue;
    if ((entry.date || '') < coolingStr && (entry.date || '') >= cutoffStr) {
      // 只在 markdown 中标记 [冷却]，不改 status
    }
  }
}

function shouldConsolidate(index) {
  return index.runCount > 0 && index.runCount % CONSOLIDATE_INTERVAL === 0;
}

async function consolidateFragments(index) {
  // 按 entity 分组 active 条目
  const groups = {};
  for (const [id, entry] of Object.entries(index.entries)) {
    if (entry.status !== 'active') continue;
    if (entry.consolidatedInto) continue; // 已被合并过
    const key = `${entry.category}:${entry.entity}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(id);
  }

  let consolidated = 0;
  for (const [key, ids] of Object.entries(groups)) {
    if (ids.length < CONSOLIDATE_MIN_FRAGMENTS) continue;

    const fragments = ids.map(id => index.entries[id]).sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const [category, entity] = key.split(':', 2);

    // 调 API 合并
    const fragText = fragments.map(f => `[${f.date}] ${f.fact}`).join('\n');
    const prompt = `你是档案合并助手。以下是关于"${entity}"的 ${fragments.length} 条碎片事实，请合并为 1-2 条情节叙事。

要求：
- 保留所有关键信息，去除重复
- 按时间顺序组织，形成连贯叙述
- 每条叙事 60-200 字
- 输出格式：每行一条叙事，以" - "开头

===== 碎片列表 =====
${fragText}
===== 结束 =====

只输出合并后的叙事（以 - 开头），不要其他内容。`;

    try {
      const result = await callClaudeSmall(prompt, CONSOLIDATE_MAX_TOKENS);
      const narratives = result.split('\n').filter(l => l.trim().startsWith('-')).map(l => l.replace(/^[\s\-]+/, '').trim());

      if (narratives.length > 0) {
        // 创建合并条目
        for (const narrative of narratives) {
          const id = nextEntryId(index);
          const allKeywords = [...new Set(fragments.flatMap(f => f.keywords || []))];
          const dates = fragments.map(f => f.date).filter(Boolean).sort();
          const latestDate = dates[dates.length - 1] || todayCN();

          const merged = {
            id,
            category,
            entity,
            fact: narrative.slice(0, 200),
            date: latestDate,
            keywords: allKeywords.slice(0, 10),
            source: { type: 'consolidated', ref: ids.join(',') },
            sources: [{ log: null, exchangeId: null, excerptHash: null }], // tier 1+2 字段（碎片来源见 source.ref）
            revisions: [],
            confidence: null,
            status: 'active',
            supersedes: null,
            supersededBy: null,
            consolidatedInto: null,
            created: new Date().toISOString(),
            updated: new Date().toISOString()
          };

          index.entries[id] = merged;
          updateInvertedIndexes(index, id, merged);

          // 标记碎片为已合并
          for (const fragId of ids) {
            if (index.entries[fragId]) {
              index.entries[fragId].consolidatedInto = id;
            }
          }
        }

        consolidated += ids.length;
        console.log(`[distill] 合并 "${entity}" ${ids.length} 条碎片 → ${narratives.length} 条叙事`);
      }
    } catch (e) {
      console.log(`[distill] 合并 "${entity}" 失败: ${e.message}`);
    }
  }

  return consolidated;
}

module.exports = { archiveOldEntries, shouldConsolidate, consolidateFragments };
