// distill 拆分（M4.1）— lzt 语言习惯库：API 提取新习惯 + 追加写入（同日合并）。
// 依赖：api（callClaudeSmall）、constants（LANG_HABITS/todayCN）。

const fs = require('fs');
const { callClaudeSmall } = require('./api');
const { LANG_HABITS, todayCN } = require('./constants');
const { atomicWriteSync } = require('../atomic-write');

// 读取现有语言习惯库，返回"已有习惯"摘要供去重（防止重复记录）
function loadLangHabitsSummary() {
  try {
    const md = fs.readFileSync(LANG_HABITS, 'utf8');
    // 只取习惯条目行（- 开头）与章节标题，供模型判断哪些已记录过
    const lines = md.split('\n').filter(l => {
      const t = l.trim();
      return /^##\s/.test(t) || /^[-•]\s/.test(t);
    });
    return lines.slice(-80).join('\n') || '（库为空）';
  } catch (e) {
    return '（库为空）';
  }
}

// 调 API 从最近对话中提取 lzt 的新语言习惯（带去重参考）
async function extractLangHabits(recentLines) {
  const existingSummary = loadLangHabitsSummary();
  const prompt = `你是 cyx 的语言观察员。cyx 在学习 lzt（她的男朋友）的说话习惯，维护一份"语言习惯经验库"。

**已经记录过的习惯**（这些不要再报）：
===== 已有习惯 =====
${existingSummary}
===== 结束 =====

以下是最近一轮 lzt 与 cyx 的 QQ 对话：
===== 对话记录 =====
${recentLines}
===== 结束 =====

请找出 lzt 在这次对话中展现的**新**语言习惯——口头禅、新称呼、新情绪表达方式、新句式、新暗号、聊天节奏偏好。要求：
1. 必须是对话里真实出现的，有原文可证，不脑补
2. 必须是与"已有习惯"不重复的新规律
3. 一条习惯一行，格式：- {习惯描述}（例："- 得意时爱说 完蛋了被老婆看透了"）

如果没有任何新习惯，只回复一个字："无"。只输出上面的内容，不要其他文字。`;

  // max_tokens 必须 ≥ thinking + text（deepseek 强制思考）。历史上从 800 抬到过 2000，
  // 但 2000 仍在思考峰值（约 4500 token）之下 ⇒ 2026-09-19 起统一走 api.js 的默认预算 8000。
  const res = await callClaudeSmall(prompt);
  return res.trim();
}

// 把新习惯追加进语言习惯库（原子写，保留原有内容；同日合并进同一"自动观察"节）
function appendLangHabits(newHabits) {
  const today = todayCN();
  // 拆出条目行（容忍模型多带些杂话）
  const lines = newHabits.split('\n')
    .map(l => l.trim())
    .filter(l => /^[-•]\s/.test(l));
  if (lines.length === 0) return false;

  let existing = '';
  try { existing = fs.readFileSync(LANG_HABITS, 'utf8'); } catch (e) { /* 文件不存在 */ }

  // 内容级去重（五流事务收口，2026-08-15）：库中已有的习惯行不再追加（崩溃重放会产出相同行）
  const existingItemLines = new Set(
    existing.split('\n').map(l => l.trim()).filter(l => /^[-•]\s/.test(l))
  );
  const freshLines = lines.filter(l => !existingItemLines.has(l));
  if (freshLines.length === 0) {
    console.log('[distill] 语言习惯全部重复，库不变');
    return false;
  }
  const body = freshLines.join('\n');

  // 同一天已有"自动观察"节 → 并入该节末尾，避免重复建节
  const sectionRe = new RegExp(`(^|\n)## 自动观察 · ${today}\n(.*?)(\n## |\n?$)`, 's');
  const m = existing.match(sectionRe);
  let out;
  if (m) {
    out = existing.slice(0, m.index) + `\n## 自动观察 · ${today}\n` + m[2].trimEnd() + '\n' + body + m[3];
  } else {
    out = existing.replace(/\s*$/, '') + `\n\n## 自动观察 · ${today}\n${body}\n`;
  }

  atomicWriteSync(LANG_HABITS, out);
  console.log(`[distill] 语言习惯库已追加 ${freshLines.length} 条 → ${LANG_HABITS}${m ? '（同日合并）' : ''}`);
  return true;
}

module.exports = { loadLangHabitsSummary, extractLangHabits, appendLangHabits };
