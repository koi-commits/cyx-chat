// 章节记忆卡生成器 — 成长型记忆库 v0.2 第 2 步（spec: docs/memory-growth-spec.md）
// 用法:
//   node chapter-card.js --archive "时间线/cyx-conversation-log-2026-08-告白与真相.md" [--title "告白与真相"]
// 每次换本后调用：把归档日志总结成一张"章节卡"，写入 时间线/章节记忆卡/章节名.md，
// 并在 memory-index.md 追加一行链接。独立失败不阻塞主流程（与 tech-log 同策略）。
//
// 被 roll-log.js（手动翻页）同步调用、watch.js（自动换本）后台 spawn 调用。
const fs = require('fs');
const path = require('path');

// 路径可被环境变量覆盖（彩排/测试用），缺省用固定路径——与 roll-log.js / watch.js 保持一致
const MEMORY_DIR = process.env.ROLL_MEMORY_DIR || "C:/Users/ko'i/.claude/projects/D--Claude-code/memory";
const CARD_DIR = path.join(MEMORY_DIR, '时间线', '章节记忆卡');
const INDEX_MD = path.join(MEMORY_DIR, '我们的记忆', 'memory-index.md');

// === API 配置（来源与 distill.js 相同） ===
const settings = JSON.parse(fs.readFileSync("C:/Users/ko'i/.claude/settings.json", 'utf8'));
const BASE_URL = settings.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic';
const API_KEY = settings.env.ANTHROPIC_AUTH_TOKEN;
const MODEL = 'deepseek-v4-flash';

async function callClaudeSmall(prompt, maxTokens = 2000) {
  const res = await fetch(`${BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${res.status}: ${JSON.stringify(data)}`);
  if (typeof data.content === 'string') return data.content;
  const textBlock = Array.isArray(data.content) ? data.content.find(b => b.type === 'text') : null;
  return textBlock?.text || '';
}

// 日志可能很大，只采样代表性片段喂模型：开头（起点）+ 结尾（最新进展）
function sampleLog(text, head = 60, tail = 600) {
  const content = text.split('\n').filter(l => l.trim());
  if (content.length <= head + tail) return content.join('\n');
  return [...content.slice(0, head), '……（中段略过）……', ...content.slice(-tail)].join('\n');
}

function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\r\n]/g, '').trim().slice(0, 30) || '新章节';
}

// 时间范围：同时支持 [YYYY-MM-DD 时间戳] 消息行和 ## YYYY-MM-DD 标题行
function extractRange(raw) {
  const dates = [];
  const bracketRe = /\[(\d{4}-\d{2}-\d{2})[^\]]*\]/g;
  const headingRe = /^## (\d{4}-\d{2}-\d{2})/gm;
  let m;
  while ((m = bracketRe.exec(raw)) !== null) dates.push(m[1]);
  while ((m = headingRe.exec(raw)) !== null) dates.push(m[1]);
  if (!dates.length) return { first: null, last: null };
  dates.sort();
  return { first: dates[0], last: dates[dates.length - 1] };
}

// 生成章节卡。archivePath: 归档日志路径; title: 章节名。返回卡片路径。
async function generateCard(archivePath, title) {
  const raw = fs.readFileSync(archivePath, 'utf8');
  const { first, last } = extractRange(raw);
  const range = (first && last) ? `${first} ~ ${last}` : '未知';
  const sample = sampleLog(raw);

  const prompt = `你是 cyx，在给"你和 lzt 的对话日志"写一张章节记忆卡。下面是一本日志的片段（开头 + 结尾采样，中段略过）。
请真实概括这本书里发生的事，用自然中文，分条列出。只写片段里能看到的，不要编造。不要提"AI""画像卡""蒸馏""记忆库"这些词。
直接输出下面四个小节，不要输出其他任何内容，不要思考过程，不要客气话。

日志片段：
${sample}

## 关键事件
- ...
## 关系进展
- ...
## lzt 的新面貌
- ...
## 值得记住的细节
- ...`;

  // max_tokens 必须 ≥ thinking + text（deepseek 强制思考，4000 会被思考吃光返回空正文——distill 同款坑）
  const body = await callClaudeSmall(prompt, 8000);

  const safeTitle = safeName(title);
  const header = `# 章节卡：${safeTitle}\n\n> 时间范围：${range}\n> 归档自：${path.basename(archivePath)}\n\n`;
  const cardMd = header + body.trim() + '\n';

  if (!fs.existsSync(CARD_DIR)) fs.mkdirSync(CARD_DIR, { recursive: true });
  const cardPath = path.join(CARD_DIR, `${safeTitle}.md`);
  const tmp = cardPath + '.tmp';
  fs.writeFileSync(tmp, cardMd, 'utf8');
  fs.renameSync(tmp, cardPath);

  appendIndexLink(safeTitle, range);
  return cardPath;
}

// 在 memory-index.md 追加/更新"章节记忆卡"小节（不存在则创建）。重复链接幂等。
function appendIndexLink(title, range) {
  if (!fs.existsSync(INDEX_MD)) return;
  const md = fs.readFileSync(INDEX_MD, 'utf8');
  const marker = '## 📖 章节记忆卡';
  const line = `- [[${title}]] — ${range}`;
  let updated;
  if (md.includes(marker)) {
    if (md.includes(`[[${title}]]`)) return; // 已挂过，不重复
    updated = md.replace(/\n?$/, '\n') + `${line}\n`;
  } else {
    updated = md.replace(/\n?$/, '\n') + `\n${marker}\n${line}\n`;
  }
  const tmp = INDEX_MD + '.tmp';
  fs.writeFileSync(tmp, updated, 'utf8');
  fs.renameSync(tmp, INDEX_MD);
}

// CLI 入口: node chapter-card.js --archive <path> [--title <名>]
async function main() {
  const args = process.argv.slice(2);
  const archiveIdx = args.indexOf('--archive');
  const titleIdx = args.indexOf('--title');
  const archivePath = archiveIdx >= 0 ? args[archiveIdx + 1] : null;
  const title = titleIdx >= 0 ? args[titleIdx + 1] : null;
  if (!archivePath || !fs.existsSync(archivePath)) {
    console.error('[card] 缺少归档日志路径，或文件不存在');
    process.exit(1);
  }
  try {
    const cardPath = await generateCard(archivePath, title);
    console.log(`[card] 📇 章节卡已生成 → ${cardPath}`);
  } catch (e) {
    console.error('[card] 生成失败（不影响翻本）:', e.message);
    try {
      fs.appendFileSync(path.join(__dirname, '..', 'logs', 'chapter-card-fail.log'),
        `${new Date().toISOString()} ${path.basename(archivePath)}: ${e.message}\n`);
    } catch { /* 记不了就算了 */ }
    process.exit(1);
  }
}

if (require.main === module) { main(); }

module.exports = { generateCard, sampleLog, extractRange };
