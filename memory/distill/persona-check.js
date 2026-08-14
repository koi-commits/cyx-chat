// distill 拆分（M4.1）— 章节体检：画像卡更新提案 + lzt 审批（纯本地规则式，不调 API）。
// 依赖：constants（PERSONA/LZT_PERSONA/PERSONA_PROPOSALS/阈值/todayCN/PREVIEW/DRY）。

const fs = require('fs');
const {
  PERSONA, LZT_PERSONA, PERSONA_PROPOSALS,
  HEALTH_CHECK_INTERVAL_DAYS, HEALTH_WINDOW_DAYS, HEALTH_MIN_FREQ,
  todayCN, PREVIEW, DRY
} = require('./constants');

// 提取画像卡社交圈已覆盖的人名（`## 社交圈` 章节的 **名字** + 全文 [[wiki]] 链接）
function extractPersonaCoveredNames() {
  try {
    const raw = fs.readFileSync(PERSONA, 'utf8');
    const names = new Set();
    const sec = raw.match(/## 社交圈\n([\s\S]*?)(?=## |$)/);
    if (sec) {
      for (const m of sec[1].matchAll(/\*\*([^*]+)\*\*/g)) {
        names.add(m[1].trim().replace(/\(.*$/, '').trim());
      }
    }
    for (const m of raw.matchAll(/\[\[([^\]]+)\]\]/g)) {
      const n = m[1].split('|')[0].trim();
      if (n.length >= 2 && n.length <= 8) names.add(n);
    }
    return names;
  } catch (e) { return new Set(); }
}

// 提取画像卡里最新的月日（'7 月 24 日' / '8月2日' / '2026年8月X日'），映射到 2026 年
function extractPersonaLatestDate() {
  try {
    const raw = fs.readFileSync(PERSONA, 'utf8');
    let latest = null;
    for (const m of raw.matchAll(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/g)) {
      const cand = new Date(2026, (+m[1]) - 1, +m[2]);
      if (!latest || cand > latest) latest = cand;
    }
    return latest;
  } catch (e) { return null; }
}

function fmtMD(d) {
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

// 名字相似度：相等 / 子串包含 / 共享≥2字且占较长名≥2/3（兼容 景↔璟 类异体字写法）
function personaNameSimilar(a, b) {
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen < 3) return false;
  const common = [...new Set([...a])].filter(c => b.includes(c)).length;
  return common >= 2 && common / maxLen >= 2 / 3;
}

// 生成画像卡更新提案数组
function personaHealthCheck(index) {
  const now = new Date();
  const cutoffStr = todayCN(HEALTH_WINDOW_DAYS);
  const proposals = [];
  const covered = extractPersonaCoveredNames();
  const coveredArr = [...covered];

  // === 信号 1: 新人物（画像卡社交圈未覆盖，最近窗口内 ≥2 条） ===
  const entityCount = {};
  const entitySample = {};
  for (const e of Object.values(index.entries)) {
    if (e.status !== 'active' || e.consolidatedInto) continue;
    const ent = (e.entity || '').trim();
    if (!ent || ent === 'cyx' || ent === 'lzt' || ent === 'cyx↔lzt') continue;
    if (ent.length < 2 || ent.length > 8) continue;
    if (coveredArr.some(cn => personaNameSimilar(ent, cn))) continue;
    if ((e.date || '') < cutoffStr) continue;
    entityCount[ent] = (entityCount[ent] || 0) + 1;
    entitySample[ent] = entitySample[ent] || { fact: e.fact, date: e.date, source: e.source?.ref };
  }
  const newPeople = Object.entries(entityCount).filter(([, c]) => c >= HEALTH_MIN_FREQ)
    .sort((a, b) => b[1] - a[1]);
  if (newPeople.length) {
    proposals.push({
      section: '社交圈',
      severity: '🆕',
      title: `新人物（画像卡社交圈未覆盖）— ${newPeople.length} 位`,
      body: newPeople.map(([n, c]) =>
        `- **${n}** ×${c}条 — ${(entitySample[n].fact || '').slice(0, 48)}…（${entitySample[n].date}${entitySample[n].source ? ' · ' + entitySample[n].source : ''}）`
      ).join('\n'),
    });
  }

  // === 信号 2: 关系里程碑落后（saga 对话日期比画像卡最新日期晚 >3 天） ===
  const saga = index.saga || {};
  if (saga.lastConversationDate) {
    const pLatest = extractPersonaLatestDate();
    const sLatest = new Date(saga.lastConversationDate);
    if (pLatest && sLatest > pLatest && (sLatest - pLatest) > 3 * 86400000) {
      proposals.push({
        section: '与 lzt 的关系全史 / 对话基调',
        severity: '📈',
        title: `关系时间线可能落后（画像卡止于 ${fmtMD(pLatest)}，对话已到 ${saga.lastConversationDate.slice(0, 10)}）`,
        body: (saga.inProgress ? '关系仍进行中。' : '') + '\n> ' + (saga.text || '').slice(0, 200) + '…',
      });
    }
  }

  // === 信号 3: 近期 supersede 反转（画像卡如提过旧描述需同步） ===
  const reverses = Object.values(index.entries)
    .filter(e => e.status === 'superseded' && e.supersededBy && (e.date || '') >= cutoffStr);
  if (reverses.length) {
    proposals.push({
      section: '不确定章节',
      severity: '⚠️',
      title: `近期被更替的事实（${reverses.length} 条 — 画像卡如提到旧说法需同步）`,
      body: reverses.map(e => `- ~~${e.fact.slice(0, 60)}~~ → 已更替（${e.date}）`).join('\n'),
    });
  }

  // === 信号 4: 晋升信号（v0.4）—— 反复提及 ≥3 次、但 L2 画像卡未覆盖 → 建议晋升进 L2 常驻层 ===
  // 背景：supplements/索引按需 Grep，忘了具体关键词就搜不到（"不知道自己不知道"）。
  // 反复提及 = 重要 → 晋升后每次唤醒必带，不用再查。审批走既有提案流。
  const l2Text = [PERSONA, LZT_PERSONA].map(p => {
    try { return fs.readFileSync(p, 'utf8'); } catch (e) { return ''; }
  }).join('\n');
  const genericKw = new Set(['cyx', 'lzt', '互称', '老婆', '老公', '关系', '亲密', '恋爱', '在一起', '称呼', '状态', '互动', '习惯', '喜欢', '约定', '承诺', '之后', '对方', '之间', '经常', '有时', '经历', '事情']);
  const kwCount = {};
  const kwSample = {};
  for (const e of Object.values(index.entries)) {
    if (e.status !== 'active' || e.consolidatedInto) continue;
    for (const k of (e.keywords || [])) {
      if (k.length < 2 || k.length > 12 || genericKw.has(k)) continue;
      kwCount[k] = (kwCount[k] || 0) + 1;
      kwSample[k] = kwSample[k] || { fact: e.fact, entity: e.entity };
    }
  }
  const recurring = Object.entries(kwCount)
    .filter(([, c]) => c >= 3)
    .filter(([k]) => !l2Text.includes(k))
    .sort((a, b) => b[1] - a[1]);
  if (recurring.length) {
    proposals.push({
      section: '（晋升 L2 建议）',
      severity: '📈',
      title: `反复提及但画像卡未覆盖的关键词（${recurring.length} 个 — 建议晋升进 L2 常驻层，避免"忘了该查啥"）`,
      body: recurring.map(([k, c]) =>
        `- **${k}** ×${c}条 — ${(kwSample[k].fact || '').slice(0, 48)}…（${kwSample[k].entity}）`
      ).join('\n'),
    });
  }

  return proposals;
}

// 生成提案 markdown（不写盘）
function buildPersonaProposals(proposals) {
  const now = new Date();
  const md = [
    '# 画像卡更新提案',
    '',
    `> 自动生成 | ${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
    '> 依据：memory-index 最近 30 天 active 事实 vs 画像卡现状。纯本地生成，不依赖 API。',
    '',
    proposals.length === 0
      ? '**✅ 画像卡当前健康，无待更新提案。**'
      : `共 **${proposals.length}** 项提案。请逐条审阅：` + '批准就自行更新 `cyx-persona.md` 对应章节，然后忽略本条（下次体检自动重新评估）。',
    '',
  ];
  for (const p of proposals) {
    md.push(`## ${p.severity} ${p.title}`);
    md.push('');
    md.push(`**建议章节**：${p.section}`);
    md.push('');
    md.push(p.body);
    md.push('');
    md.push('- [ ] 待审批');
    md.push('');
    md.push('---');
    md.push('');
  }
  return md.join('\n');
}

// 节流体检：提案文件距上次生成 < 间隔天数则跳过；--dry 只预览不写入
function personaHealthCheckIfDue(index, force) {
  try {
    const stat = fs.statSync(PERSONA_PROPOSALS);
    const daysSince = (Date.now() - stat.mtimeMs) / 86400000;
    if (!force && daysSince < HEALTH_CHECK_INTERVAL_DAYS) {
      console.log(`[distill] 章节体检跳过（距上次 ${Math.round(daysSince)} 天 < ${HEALTH_CHECK_INTERVAL_DAYS} 天）`);
      return null;
    }
  } catch (e) { /* 提案文件不存在 → 首次体检 */ }

  const proposals = personaHealthCheck(index);
  const md = buildPersonaProposals(proposals);
  if (PREVIEW) {
    console.log(`[distill] 章节体检: ${proposals.length} 项提案（${DRY ? '--dry' : '彩排'} 仅预览，不写入）`);
    return md;
  }
  const tmp = PERSONA_PROPOSALS + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, PERSONA_PROPOSALS);
  console.log(`[distill] 章节体检完成: ${proposals.length} 项提案 → persona-update-proposals.md`);
  return md;
}

module.exports = {
  extractPersonaCoveredNames, extractPersonaLatestDate, fmtMD, personaNameSimilar,
  personaHealthCheck, buildPersonaProposals, personaHealthCheckIfDue
};
