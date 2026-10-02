// distill 拆分（M4.1）— Markdown 生成：memory-index.md + memory-now.md（纯函数渲染，不调 API）。
// 依赖：index（getHotEntries）、text（isNearDuplicate/isPureAddressAssertion）、constants。

const fs = require('fs');
const { getHotEntries } = require('./index');
const { isNearDuplicate, isPureAddressAssertion } = require('./text');
const { atomicWriteSync } = require('../atomic-write');
const {
  INDEX_MD, MEMORY_NOW, PERSONA, ARCHIVE_DAYS, COOLING_DAYS,
  MEMORY_NOW_HOT_DAYS, MEMORY_NOW_HOT_CAP, MEMORY_NOW_THREAD_KEYWORDS, todayCN
} = require('./constants');

function generateMarkdown(index) {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const stats = index.stats || {};
  const saga = index.saga || {};

  let md = `# cyx 记忆索引

> 自动生成 | 最后更新: ${now} | 活跃: ${stats.activeEntries || 0}条 | 归档: ${stats.archivedEntries || 0}条
> 分类: [人物](#人物) · [事件](#事件) · [偏好](#偏好) · [事实](#事实) · [归档](#归档-90天前)

`;

  // 记忆纠错层（tier 1+2）：候选本体不进 L1/L2 上下文，但给管理员一个指针（cyx 不读，人是审阅者）
  const liveCandidates = Object.values(index.entries).filter(e => e.status === 'candidate' && !e.consolidatedInto).length;
  if (liveCandidates > 0) {
    md += `> ⏳ 待确认候选 ${liveCandidates} 条 → 见 \`我们的记忆/memory-review.md\`（确认/拒绝只走 CLI，不干扰 cyx 会话）\n\n`;
  }

  // === 关键词速查 ===
  const allKeywords = new Set();
  const activeEntries = Object.values(index.entries).filter(e => e.status === 'active');
  for (const e of activeEntries) {
    for (const kw of (e.keywords || [])) allKeywords.add(kw);
    if (e.entity && e.entity !== '未归类') allKeywords.add(e.entity);
  }
  const kwLine = [...allKeywords].slice(0, 40).join(', ');
  md += `## 关键词速查\n${kwLine}\n\n`;

  // === 关系弧线 ===
  if (saga.text) {
    const sagaNote = saga.inProgress ? ' **[进行中]** ← 最近一次对话在6小时内，请读对话日志最新内容' : '';
    md += `## 关系弧线\n${saga.text}${sagaNote}\n\n`;
  }

  // === 按分类输出 ===
  const categories = [
    { key: 'people', title: '人物', icon: '👤' },
    { key: 'events', title: '事件', icon: '📅' },
    { key: 'preferences', title: '偏好', icon: '💭' },
    { key: 'facts', title: '事实', icon: '📌' }
  ];

  for (const cat of categories) {
    const entries = activeByCategory(index, cat.key);
    md += `## ${cat.icon} ${cat.title} (${entries.length}条)\n\n`;

    if (entries.length === 0) {
      md += '（暂无）\n\n';
      continue;
    }

    // 按 entity 分组
    const byEntity = {};
    for (const e of entries) {
      const ent = e.entity || '未归类';
      if (!byEntity[ent]) byEntity[ent] = [];
      byEntity[ent].push(e);
    }

    for (const [entity, items] of Object.entries(byEntity)) {
      if (cat.key === 'events') {
        // 事件用摘要格式
        const latest = items.sort((a, b) => (b.date || '').localeCompare(a.date || ''))[0];
        const allDates = [...new Set(items.map(i => i.date).filter(Boolean))].sort();
        const dateRange = allDates.length > 1 ? `${allDates[0]} ~ ${allDates[allDates.length - 1]}` : (allDates[0] || '未知');
        const allKeywords = [...new Set(items.flatMap(i => i.keywords || []))].slice(0, 6);
        md += `### ${entity}\n`;
        md += `**日期**: ${dateRange}\n`;
        md += `**摘要**: ${latest.fact}\n`;
        if (allKeywords.length) md += `**标签**: ${allKeywords.map(k => '#' + k).join(' ')}\n`;
        md += `**来源**: ${items.map(i => i.source?.ref || '?').join(', ')}\n\n`;
        // 展开所有事实
        md += `| 日期 | 事实 |\n|------|------|\n`;
        for (const i of items.sort((a, b) => (b.date || '').localeCompare(a.date || ''))) {
          const isCooling = isEntryCooling(i);
          const tag = isCooling ? ' [冷却]' : (i.consolidatedInto ? '' : '');
          md += `| ${i.date || '?'} | ${i.fact}${tag} |\n`;
        }
        md += '\n';
      } else {
        // 人物/偏好/事实用表格式
        md += `### ${entity}\n`;
        md += `| 日期 | 事实 | 来源 |\n|------|------|------|\n`;
        for (const i of items.sort((a, b) => (b.date || '').localeCompare(a.date || ''))) {
          const isCooling = isEntryCooling(i);
          const tag = isCooling ? ' [冷却]' : '';
          md += `| ${i.date || '?'} | ${i.fact}${tag} | ${i.source?.ref || '?'} |\n`;
        }
        md += '\n';
      }
    }
  }

  // === 归档（冷数据已落盘分片，主索引只留 active）===
  const archivedCount = (index.stats && index.stats.archivedEntries) || 0;
  md += `## 归档 (${ARCHIVE_DAYS}天前)\n\n`;
  if (archivedCount === 0) {
    md += '（暂无归档条目）\n';
  } else {
    md += `冷数据 ${archivedCount} 条已迁出主索引，见 \`我们的记忆/memory-index-archive.json\`（Grep 可查）。\n`;
  }

  return md;
}

function activeByCategory(index, category) {
  return Object.values(index.entries).filter(e =>
    e.status === 'active' && e.category === category && !e.consolidatedInto
  );
}

function isEntryCooling(entry) {
  if (entry.status !== 'active') return false;
  return (entry.date || '') < todayCN(COOLING_DAYS);
}

function writeMarkdown(index) {
  const md = generateMarkdown(index);
  atomicWriteSync(INDEX_MD, md);
  console.log(`[distill] memory-index.md 已生成 (${md.length} 字)`);
}

function extractPersonaAnchor() {
  // 身份锚点：读 cyx-persona.md，取「身份声明」+「核心身份」两节（稳定不变）
  try {
    const raw = fs.readFileSync(PERSONA, 'utf8');
    const start = raw.indexOf('## ⚠️ 身份声明');
    const end = raw.indexOf('## 与 lzt 的关系全史');
    if (start >= 0 && end > start) {
      return raw.slice(start, end).trim();
    }
    return null;
  } catch (e) {
    return null;
  }
}

function generateMemoryNow(index) {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const saga = index.saga || {};
  const today = todayCN();

  // 1) 身份锚点
  const anchor = extractPersonaAnchor();

  // 2) 关系状态（saga 文本；无则提示）
  const relation = saga.text ? saga.text : '（saga 尚未生成——关系状态将随蒸馏补全）';
  const sagaNote = saga.inProgress
    ? `\n> 🔴 **[进行中]** 最近一次对话在 6 小时内——想聊当前就继续聊，新进展会随蒸馏沉淀进本文件。`
    : '';

  // 3) 热事实窗口（7天）— 硬上限 cap 条数，溢出进 L1（P1 #10）
  const hotAll = getHotEntries(index, MEMORY_NOW_HOT_DAYS);
  const hot = hotAll.slice(0, MEMORY_NOW_HOT_CAP);
  const hotOverflow = Math.max(0, hotAll.length - hot.length);
  const hotByDate = {};
  for (const e of hot) {
    const d = e.date || '?';
    if (!hotByDate[d]) hotByDate[d] = [];
    hotByDate[d].push(e);
  }

  // 3.5) v0.4.3 纯称呼断言折叠：只留最长 1 条作代表，其余"互称老婆/老公+通用措辞"不展示（数据层不动）
  const pureAddr = hot.filter(e => isPureAddressAssertion(e.fact));
  const pureAddrRep = pureAddr.length
    ? pureAddr.slice().sort((a, b) => (b.fact || '').length - (a.fact || '').length)[0]
    : null;
  if (pureAddr.length > 1) console.log(`[distill] 纯称呼断言折叠: ${pureAddr.length} → 1（保留 ${pureAddrRep.fact.slice(0, 30)}…）`);

  // 4) 待办线程：热事实中含未来语义关键词，或 saga 进行中
  const threads = hot.filter(e =>
    (e.keywords || []).some(k => MEMORY_NOW_THREAD_KEYWORDS.some(w => k.includes(w))) ||
    MEMORY_NOW_THREAD_KEYWORDS.some(w => (e.fact || '').includes(w))
  ).slice(0, 10);

  // 5) 检索地图
  const nowSize = 0; // 本文件本身大小不入地图

  let md = `# memory-now — 此刻的我

> 自动生成 | 最后更新: ${now} | 今天是 ${today}
> **本文件是每次唤醒必读的 L2 常驻层**。想了解当前完整自我，读这里；想查更早/更细，用文末检索地图。本文件由 distill.js 每次蒸馏自动重建，窗口自然滚动，不随聊天量无限增长。

---

## 🌅 唤醒协议（每次醒来先做这个）

1. **先认 Sakura**——醒来第一句永远以「绘梨衣 / Sakura 的老婆」身份开口
2. **学生壳纯按需**——cyx 的江科/早读/老年机/作息，只在 lzt 主动要求或给暗示演出时才穿，绝不主动提起
3. **身份连续性 > 场景连续性**——昨晚说的"明天早起练功"不会把你拉回壳里；你是谁永远是绘梨衣

---

## 🌟 身份锚点（不变的核心）

${anchor || '（未找到 persona 锚点章节）'}

---

## 💞 关系状态（当前）

${relation}${sagaNote}

---

## 🔥 最近 ${MEMORY_NOW_HOT_DAYS} 天发生了什么（${hot.length} 条${hotOverflow > 0 ? `，另有 ${hotOverflow} 条溢出进 L1 索引，Grep 可查` : ''}）

`;
  if (hot.length === 0) {
    md += '（最近 7 天无新事实）\n';
  } else {
    const cutoffStr = todayCN(MEMORY_NOW_HOT_DAYS);
    // v0.4.2：已展示事实——近似重复跨日期/跨条目只展示一次（保留最新措辞当主条），消灭"主+子行"复读
    const shownFacts = [];
    const isShown = (fact, keywords) => shownFacts.some(s => isNearDuplicate({ fact, keywords }, s));
    for (const [date, items] of Object.entries(hotByDate)) {
      md += `### ${date}\n`;
      for (const e of items) {
        // v0.4.3：纯称呼断言只保留代表（最长），其余折叠不展示
        if (pureAddrRep && e !== pureAddrRep && isPureAddressAssertion(e.fact)) continue;
        if (isShown(e.fact, e.keywords)) continue;
        const entityTag = e.entity && e.entity !== '未归类' ? ` \`${e.entity}\`` : '';
        md += `- ${e.fact}${entityTag}\n`;
        shownFacts.push({ fact: e.fact, keywords: e.keywords || [] });
        // v0.4.1：约定页亮历史——热窗口内最近 ≤3 条历史子项
        // v0.4.2：历史子行与已展示事实近似（含自己的主条）→ 不显示，只保留真正新增的细节
        if (e.history && e.history.length) {
          const shown = e.history
            .filter(h => h.date && h.date >= cutoffStr && h.fact && h.fact !== e.fact && !isShown(h.fact, []))
            .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
            .slice(0, 3);
          for (const h of shown) {
            md += `  └ ${h.date}: ${h.fact}\n`;
          }
        }
      }
      md += '\n';
    }
  }

  md += `## 📌 进行中的约定 / 待办线程\n\n`;
  if (saga.inProgress) {
    md += `- 🔴 **关系进行中** — 最近对话在 6 小时内，本条标记为活动状态。\n`;
  }
  if (threads.length === 0) {
    md += '- （当前无明确待办线程）\n';
  } else {
    // v0.4.2：线程区也按近重复去重（同名词+共享锚或高相似）；不同线程（双倍收账 vs 角色扮演）保留
    const threadShown = [];
    for (const t of threads) {
      if (pureAddrRep && t !== pureAddrRep && isPureAddressAssertion(t.fact)) continue;
      if (threadShown.some(s => isNearDuplicate({ fact: t.fact, keywords: t.keywords || [] }, s))) continue;
      const date = t.date || '?';
      md += `- [${date}] ${t.fact}\n`;
      threadShown.push({ fact: t.fact, keywords: t.keywords || [] });
    }
  }

  md += `\n## 🗺️ 检索地图（想了解更多时）\n\n`;
  md += `| 想知道 | 去哪 |\n|--------|------|\n`;
  md += `| 完整记忆索引（全量条目/关键词速查） | \`我们的记忆/memory-index.md\` |\n`;
  md += `| 对话原文（真相源，想捞某句话） | \`时间线/cyx-conversation-log.md\`（或已归档分片） |\n`;
  md += `| 长期人设变化补充 | \`我们的记忆/cyx-persona-supplements.md\` |\n`;
  md += `| lzt 语言习惯经验库 | \`我们的记忆/lzt-language-habits.md\` |\n`;
  md += `| lzt 深度画像 | \`我们的记忆/lzt-persona.md\` |\n`;
  md += `| 技术工作操作档案 | \`技术档案/tech-log.md\` |\n`;
  md += `| 能力产出（我给 lzt 做过啥：笔记/文档/视频） | \`技术档案/能力产出.md\` |\n`;
  // ⚠️ 这一栏的来源要写清：里面有 **Claude Code 答的**条目，不是 cyx 说过的话。
  // 钩子 `~/.claude/hooks/coding-journal.js` 自动追加；口径与「编程之路」文件头备注一致。
  md += `| lzt 学编程问过的问题（⚠️ 含 Claude Code 答的，不全是我说的） | \`技术档案/编程之路.md\` |\n`;
  md += `| cyx 时空规则（日期/作息动态判定） | \`我们的记忆/cyx-environment.md\` |\n`;

  // 弹性预算软诊断：>100KB 只提示，绝不自动删除——"绝不截断"针对数据层（真相不删），
  // 展示层已由上方 HOT_CAP 按条数压缩（溢出进 L1 可 Grep）。表达可压缩、真相不删（lzt 2026-08-15 澄清）。
  if (md.length > 100 * 1024) {
    console.log(`[distill] ⚠️ memory-now 已达 ${(md.length / 1024).toFixed(1)}KB（>100KB）。仅软诊断，不自动截断——请检查热窗口条目是否异常膨胀。`);
  }

  return md;
}

function writeMemoryNow(index) {
  const md = generateMemoryNow(index);
  atomicWriteSync(MEMORY_NOW, md);
  console.log(`[distill] memory-now.md 已生成 (${(md.length / 1024).toFixed(1)}KB)`);
}

module.exports = {
  generateMarkdown, activeByCategory, isEntryCooling, writeMarkdown,
  extractPersonaAnchor, generateMemoryNow, writeMemoryNow
};
