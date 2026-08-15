// distill 拆分（M4.1）— tech-log 操作档案：解析操作事实 → 分节写入 + 重建关键词速查表。
// 依赖：constants（TECH_LOG）。

const fs = require('fs');
const { TECH_LOG } = require('./constants');

function loadTechLog() {
  try {
    return fs.readFileSync(TECH_LOG, 'utf8');
  } catch (e) {
    return null; // 文件不存在
  }
}

// 解析 API 返回的操作事实文本（- 任务：… 缩进字段）
function parseOpsBlocks(opsText) {
  const blocks = [];
  let cur = null;
  for (const line of opsText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '无') continue;
    if (/^[-•]\s+/.test(trimmed)) {
      if (cur) blocks.push(cur);
      const raw = trimmed.replace(/^[-•]\s+/, '').trim();
      cur = { raw, fields: {} };
      // "- 字段：值" 的第一行也解析进 fields（如 "- 任务：配置代理"）
      const m = raw.match(/^(.+?)[：:]\s*(.+)$/);
      if (m) cur.fields[m[1].trim()] = m[2].trim();
    } else if (cur) {
      const m = trimmed.match(/^(.+?)[：:]\s*(.+)$/);
      if (m) cur.fields[m[1].trim()] = m[2].trim();
    }
  }
  if (cur) blocks.push(cur);
  return blocks;
}

// 丢弃 existing 中所有 header/速查表前缀（可能含旧残留），只留 "## 日期 · 主题" 节
function stripTechLogExisting(existing) {
  const lines = existing.split('\n');
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^##\s+\d{4}-\d{2}-\d{2}\s*·/.test(lines[i])) { start = i; break; }
  }
  if (start === -1) return '';
  return lines.slice(start).join('\n').trim();
}

// 把操作块格式化为 "## 日期 · 主题" 分节
function buildOpsSections(blocks, today) {
  let out = '';
  for (const b of blocks) {
    const f = b.fields;
    const title = f['任务'] || b.raw || '技术协作';
    const date = (f['日期'] && f['日期'] !== '无') ? f['日期'] : today;
    out += `## ${date} · ${title}\n`;
    out += `- **任务**: ${f['任务'] || title}\n`;
    out += `  **关键配置**: ${f['关键配置'] || '—'}\n`;
    out += `  **命令·路径**: ${f['命令·路径'] || '—'}\n`;
    out += `  **结果**: ${f['结果'] || '—'}\n`;
    out += `  **原文指针**: cyx-conversation-log.md @ ${date}\n\n`;
  }
  return out.trim();
}

// 从节标题 + 条目文本提取关键词（供速查表）
function extractSectionKeywords(title, sectionText) {
  const kws = new Set();
  // 主题拆词（· | ，、 分隔），跳过含"字段："前缀的残渣
  for (const part of title.split(/[·|,，、]/)) {
    const p = part.trim();
    if (p.length >= 2 && !/[：:]/.test(p)) kws.add(p);
  }
  // 条目中抓 2-4 字中文片段
  const skip = new Set(['任务', '关键配置', '命令', '路径', '结果', '日期', '原文', '指针', 'cyx', 'lzt']);
  const nounMatch = (sectionText || '').match(/[一-龥]{2,4}/g) || [];
  for (const w of nounMatch) {
    if (skip.has(w)) continue;
    if (w.length >= 2) kws.add(w);
    if (kws.size >= 8) break;
  }
  return [...kws].slice(0, 6);
}

// 重建关键词速查表：扫描全部 "## 日期 · 主题" 节，收集关键词
function rebuildKeywordTOC(body) {
  const rows = [];
  const sectionRe = /^##\s+(\d{4}-\d{2}-\d{2})\s*·\s*(.+)$/gm;
  let m;
  while ((m = sectionRe.exec(body)) !== null) {
    const date = m[1];
    const title = m[2].trim();
    const start = m.index + m[0].length;
    const next = body.indexOf('\n## ', start);
    const end = next === -1 ? body.length : next;
    const sectionText = body.slice(start, end);
    rows.push({ date, title, keywords: extractSectionKeywords(title, sectionText) });
  }
  if (rows.length === 0) return '';
  let toc = '| 关键词 | 日期节 |\n|--------|--------|\n';
  for (const r of rows) toc += `| ${r.keywords.join(' · ')} | ${r.date} |\n`;
  return toc;
}

// 把新操作事实写进 tech-log.md（原子写 + 重建速查表）
function writeOpsToTechLog(blocks, today) {
  const now = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const existing = loadTechLog();
  const existingBody = existing ? stripTechLogExisting(existing) : '';

  // 内容级去重（五流事务收口，2026-08-15）：崩溃重放会产出相同任务节。按 "日期 · 任务" 节头
  // 去重——同任务改天再来算一次新操作，不误杀（date+title 都匹配才跳过）。
  const existingHeaders = new Set();
  const headerRe = /^##\s+(\d{4}-\d{2}-\d{2})\s*·\s*(.+)$/gm;
  let m;
  while ((m = headerRe.exec(existingBody)) !== null) {
    existingHeaders.add(`${m[1]} · ${m[2].trim()}`);
  }
  const freshBlocks = blocks.filter(b => {
    const f = b.fields;
    const date = (f['日期'] && f['日期'] !== '无') ? f['日期'] : today;
    const title = f['任务'] || b.raw || '技术协作';
    return !existingHeaders.has(`${date} · ${title}`);
  });
  if (freshBlocks.length === 0) {
    console.log('[distill] 操作事实全部重复，tech-log 不变');
    return '';
  }

  const newSections = buildOpsSections(freshBlocks, today);
  let body = existingBody ? existingBody + '\n\n' : '';
  body += newSections;
  const toc = rebuildKeywordTOC(body);
  const header = `# cyx 技术工作档案 (tech-log)\n\n> 宽容的地图，不是真相源。原始对话真相在 cyx-conversation-log.md。\n> 自动生成 | 最后更新: ${now}\n\n`;
  const md = header + (toc ? `## 关键词速查\n${toc}\n` : '') + body + '\n';
  const tmp = TECH_LOG + '.tmp';
  fs.writeFileSync(tmp, md, 'utf8');
  fs.renameSync(tmp, TECH_LOG);
  console.log(`[distill] tech-log 已更新 → ${TECH_LOG} (${md.length} 字)`);
  return md;
}

module.exports = {
  loadTechLog, parseOpsBlocks, stripTechLogExisting, buildOpsSections,
  extractSectionKeywords, rebuildKeywordTOC, writeOpsToTechLog
};
