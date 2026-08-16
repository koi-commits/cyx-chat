// 记忆纠错层（tier 1+2，2026-08-16，cyx-hardening-plan 步骤 4）— 审阅页 + 人工纠正 CLI。
//
// 硬规则：
// 1. 确认/拒绝/替换命令只走 CLI，绝不进 QQ 管道（否则 lzt 一句"确认第 1 条"会被 watch.js 录下、
//    distill 再提炼成新事实——递归陷阱）。本模块只被 distill/main.js 的 CLI 分发调用，watch.js 永不传这些标志。
// 2. candidate 未晋升前不进 L1/L2 上下文（渲染层按 active 过滤，天然隔离）。
// 3. 存量 active 条目不重审（review 只标记新候选与本次冲突）。
// 4. 绝不截断真相：--replace 把旧文本留进 revisions；--reject 保留原文、只改 status。
// 5. index.json 是唯一提交点——CLI 命令同样走 saveIndex（滚动备份 + 原子写）。

const fs = require('fs');
const { MEMORY_REVIEW, PREVIEW, FIXTURE, todayCN } = require('./constants');
const {
  loadIndex, saveIndex, updateInvertedIndexes, removeFromInvertedIndexes
} = require('./index');
const { writeMarkdown, writeMemoryNow } = require('./markdown');

// 当前待判断候选（candidate 且未被碎片合并吸收）
function pendingCandidates(index) {
  return Object.values(index.entries)
    .filter(e => e.status === 'candidate' && !e.consolidatedInto)
    .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

function confLabel(c) {
  return c == null ? '?' : Math.round(c * 100) + '%';
}

function srcLabel(e) {
  if (e.sources && e.sources[0] && e.sources[0].log) return e.sources[0].log;
  if (e.source && e.source.ref) return e.source.ref;
  return '?';
}

function generateReview(index, events = {}) {
  const candidates = pendingCandidates(index);
  const promoted = (events.promoted || []).filter(Boolean);
  const superseded = (events.superseded || []).filter(Boolean);
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

  let md = `# 记忆审阅 — 待判断项\n\n`;
  md += `> 自动生成 | ${now} | 有候选/冲突时更新\n`;
  md += `> **处理命令只走 CLI，绝不进 QQ 管道**（lzt 聊天里说"确认"不会生效，反而会被当新事实提炼）：\n`;
  md += `> \`node distill.js --confirm <id>\` 确认晋升 · \`--reject <id>\` 拒绝 · \`--replace <id> <新文本>\` 改写事实\n\n`;

  // 1. 待确认候选
  md += `## ⏳ 待确认候选（${candidates.length} 条）\n\n`;
  if (!candidates.length) {
    md += '（当前无待判断候选）\n\n';
  } else {
    md += `| id | 日期 | 实体 | 事实 | 置信度 | 来源 |\n|----|------|------|------|--------|------|\n`;
    for (const c of candidates) {
      md += `| \`${c.id}\` | ${c.date || '?'} | ${c.entity || '未归类'} | ${c.fact} | ${confLabel(c.confidence)} | ${srcLabel(c)} |\n`;
    }
    md += '\n';
    md += '> 候选未晋升前不进 L1/L2 上下文（cyx 看不到）；判断请用上方 CLI 命令。\n\n';
  }

  // 2. 最近冲突 / 替代（supersede）
  md += `## 🔀 最近冲突 / 替代（${superseded.length} 条）\n\n`;
  if (!superseded.length) {
    md += '（本次无冲突）\n\n';
  } else {
    md += `| 新 id | 替代旧 id | 事实 |\n|------|----------|------|\n`;
    for (const s of superseded) {
      md += `| \`${s.id}\` | \`${s.oldId}\` | ${s.fact || ''} |\n`;
    }
    md += '\n';
    md += '> 冲突已按 supersede 链自动替代（旧条目转 superseded→归档，原文不删）。如判断错误，用 `--replace <新id> <正确文本>` 修正。\n\n';
  }

  // 3. 最近自动晋升（重复出现）
  md += `## ✅ 最近自动晋升（${promoted.length} 条）\n\n`;
  if (!promoted.length) {
    md += '（本次无自动晋升）\n\n';
  } else {
    md += `| id | 事实 | 触发 |\n|----|------|------|\n`;
    for (const p of promoted) {
      const entry = typeof p === 'string' ? index.entries[p] : index.entries[p.id];
      md += `| \`${p.id}\` | ${entry ? entry.fact : p.fact || ''} | ${p.from || 'repeat'} |\n`;
    }
    md += '\n';
  }

  // 4. 检索地图
  md += `## 🗺️ 检索地图\n\n`;
  md += `- 拒绝的条目仍在 \`memory-index.json\`（status:rejected，原文保留），Grep 可查；不再进 L1/L2 上下文。\n`;
  md += `- 完整记忆索引 \`我们的记忆/memory-index.md\` · 此刻的我 \`我们的记忆/memory-now.md\`\n`;

  return md;
}

// 常规 distill：仅在"有候选 或 本次有冲突/晋升"时写审阅页；无事不写（保持文件现状）
function writeReviewIfNeeded(index, events = {}, reviewPath = MEMORY_REVIEW) {
  if (PREVIEW) return; // --dry / 彩排只预览，绝不写审阅页
  const candidates = pendingCandidates(index);
  const hasEvents = (events.promoted && events.promoted.length) ||
                    (events.superseded && events.superseded.length);
  if (!candidates.length && !hasEvents) return;
  const md = generateReview(index, events);
  const tmp = reviewPath + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, reviewPath);
  console.log(`[distill] memory-review.md ${candidates.length ? '已更新' : '已生成'}（待确认候选 ${candidates.length} 条）`);
}

// CLI 命令后：无论是否还有候选都重建审阅页（让已确认/已拒绝的项从列表消失，干净可查）
function writeReviewAlways(index, reviewPath = MEMORY_REVIEW) {
  const md = generateReview(index, {});
  const tmp = reviewPath + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, reviewPath);
}

// 纯内存审阅动作（不落盘）。返回 { ok, msg, noop }——noop=true 表示"无需处理"（已是目标态）。
// CLI（runReviewCommand）、status 交互、单测共用这一层，保证所有入口行为一致。
function mutateReview(index, action, id, replaceText) {
  const entry = index.entries[id];
  if (!entry) return { ok: false, msg: `找不到条目 ${id}` };

  if (action === 'confirm') {
    if (entry.status === 'active') return { ok: false, noop: true, msg: `${id} 已是 active，无需确认` };
    entry.status = 'active';
    entry.updated = new Date().toISOString();
    // 候选若曾 supersedes 旧条目 → 旧条目正式转 superseded（原文保留，归档）
    let note = '';
    if (entry.supersedes && index.entries[entry.supersedes]) {
      const old = index.entries[entry.supersedes];
      if (old.status !== 'superseded') {
        old.status = 'superseded';
        old.supersededBy = id;
        old.updated = new Date().toISOString();
        note = `（${entry.supersedes} 正式标记 superseded）`;
      }
    }
    updateInvertedIndexes(index, id, entry); // 晋升进倒排索引（正式进 L1/L2 检索面）
    return { ok: true, msg: `confirm ${id}${note}` };
  }

  if (action === 'reject') {
    if (entry.status === 'rejected') return { ok: false, noop: true, msg: `${id} 已是 rejected` };
    // 绝不截断真相：原文保留在 revisions，只改 status
    entry.revisions = entry.revisions || [];
    entry.revisions.push({ fact: entry.fact, date: todayCN(), reason: 'cli-reject', source: entry.sources && entry.sources[0] });
    entry.revisions = entry.revisions.slice(-10);
    entry.status = 'rejected';
    entry.updated = new Date().toISOString();
    removeFromInvertedIndexes(index, id, entry); // 拒绝 → 退出倒排索引，不再进 L1/L2
    return { ok: true, msg: `reject ${id}` };
  }

  if (action === 'replace') {
    entry.revisions = entry.revisions || [];
    entry.revisions.push({ fact: entry.fact, date: todayCN(), reason: 'cli-replace', source: entry.sources && entry.sources[0] });
    entry.revisions = entry.revisions.slice(-10); // 保留最近 10 版（真相不删）
    entry.fact = replaceText.slice(0, 80);
    entry.status = 'active';
    entry.updated = new Date().toISOString();
    updateInvertedIndexes(index, id, entry);
    return { ok: true, msg: `replace ${id}` };
  }

  return { ok: false, msg: `未知动作 ${action}` };
}

// 执行审阅动作并落盘（CLI 与 status 交互共用同一条写路径）。
// index.json 是唯一提交点——同样走 saveIndex（滚动备份 + 原子写）+ 重建派生（index.md / memory-now.md / review.md）。
function commitReview(index, action, id, replaceText) {
  const r = mutateReview(index, action, id, replaceText);
  if (!r.ok) return r;
  saveIndex(index);
  writeMarkdown(index);
  writeMemoryNow(index);
  writeReviewAlways(index);
  return { ok: true, msg: `[review] ${r.msg} → memory-index.json / index.md / memory-now.md / memory-review.md 已重建` };
}

// 硬规则红线：审阅命令绝不接受 --fixture（只操作真实索引；彩排路径走的是沙箱，语义冲突）
// 也拒绝在 --dry 下写盘（预览则打印结果）。
async function runReviewCommand() {
  const argv = process.argv;
  const next = (i) => argv[i + 1];
  const confirmIdx = argv.indexOf('--confirm');
  const rejectIdx = argv.indexOf('--reject');
  const replaceIdx = argv.indexOf('--replace');

  const confirmId = confirmIdx >= 0 ? next(confirmIdx) : null;
  const rejectId = rejectIdx >= 0 ? next(rejectIdx) : null;
  const replaceId = replaceIdx >= 0 ? next(replaceIdx) : null;
  // replace 文本收集到下一个 `--` 标志为止（否则 --dry/--force 会被拼进事实文本）
  let replaceText = null;
  if (replaceIdx >= 0) {
    const parts = [];
    for (const a of argv.slice(replaceIdx + 2)) {
      if (a.startsWith('--')) break;
      parts.push(a);
    }
    replaceText = parts.join(' ').trim();
  }

  if (FIXTURE) {
    console.error('[review] 审阅命令不接受 --fixture（它们操作真实 index.json）。彩排审阅请用 --dry 预览。');
    process.exit(1);
  }
  if (!confirmId && !rejectId && !replaceId) {
    console.error('[review] 用法: node distill.js --confirm <id> | --reject <id> | --replace <id> <新文本>');
    process.exit(1);
  }
  if (replaceId && !replaceText) {
    console.error('[review] --replace 需要 <新文本>（可含空格）');
    process.exit(1);
  }

  const index = loadIndex();
  const id = confirmId || rejectId || replaceId;
  const action = confirmId ? 'confirm' : rejectId ? 'reject' : 'replace';

  if (PREVIEW) {
    const r = mutateReview(index, action, id, replaceText);
    if (!r.ok) { console.error(`[review] ${r.msg}`); process.exit(r.noop ? 0 : 1); }
    console.log(`[review] [预览] ${action} ${id} 将执行（不写入）：新 fact = "${index.entries[id].fact}"`);
    return;
  }

  // 审阅命令也是写提交点：滚动备份 → save → 重建派生（index.md / memory-now.md / review.md）
  const r = commitReview(index, action, id, replaceText);
  if (!r.ok) { console.error(`[review] ${r.msg}`); process.exit(r.noop ? 0 : 1); }
  console.log(r.msg);
}

module.exports = { pendingCandidates, generateReview, writeReviewIfNeeded, writeReviewAlways, mutateReview, commitReview, runReviewCommand };
