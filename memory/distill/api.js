// distill 拆分（M4.1）— API 层：deepseek 调用封装。
// 依赖 fetch-timeout（外部模块）。settings.json 在模块加载时读一次。

const fs = require('fs');
const { fetchWithTimeout } = require('../fetch-timeout');
const { paths } = require('../../config/identity');

const settings = JSON.parse(fs.readFileSync(
  paths.claudeSettings, 'utf8'
));
const BASE_URL = settings.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic';
const API_KEY = settings.env.ANTHROPIC_AUTH_TOKEN;
const MODEL = 'deepseek-v4-flash';

async function callClaude(prompt) {
  const res = await fetchWithTimeout(`${BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 4000,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${res.status}: ${JSON.stringify(data)}`);
  if (typeof data.content === 'string') return data.content;
  const textBlock = Array.isArray(data.content) ? data.content.find(b => b.type === 'text') : null;
  return textBlock?.text || '';
}

// 小参数版本（分类/saga 等轻量调用）
async function callClaudeSmall(prompt, maxTokens = 2000) {
  const res = await fetchWithTimeout(`${BASE_URL}/v1/messages`, {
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

module.exports = { callClaude, callClaudeSmall };
