'use strict';
// RC4 单测（2026-09-19）：max_tokens 截断必须"响"，绝不静默返回空串。
// 跑法：node --test distill-api.test.js
// fetchImpl 注入假 fetch，不真发网络请求。
//
// 背景：deepseek-v4-flash 强制输出 thinking，思考与正文共享 max_tokens。思考吃光预算时
// 响应只剩 thinking 块 → 旧代码取不到 text → 返回 '' → 上层判"无新事实，跳过"、退出码仍 0
// → 记忆静默冻结 8 天。以下是这条链的守卫。

const { test } = require('node:test');
const assert = require('node:assert');
const { callClaude, callClaudeSmall, DEFAULT_MAX_TOKENS } = require('./distill/api');

// 假 fetch：按调用顺序吐出 scripted 响应，并记录每次请求的 max_tokens。
function fakeFetch(sequence) {
  const seen = [];
  const impl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    seen.push(body.max_tokens);
    const data = sequence[Math.min(seen.length - 1, sequence.length - 1)];
    return { ok: true, status: 200, json: async () => data };
  };
  impl.seen = seen;
  return impl;
}

const okText = (text) => ({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
const truncated = (thinking) => ({ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking }] });

test('正常返回：end_turn → 取 text 块，只请求一次', async () => {
  const ff = fakeFetch([okText('改进笔记正文')]);
  const out = await callClaude('prompt', ff);
  assert.strictEqual(out, '改进笔记正文');
  assert.deepStrictEqual(ff.seen, [DEFAULT_MAX_TOKENS]);
});

test('截断 → 预算翻倍重试一次，拿到第二次的正文（不再静默空串）', async () => {
  const ff = fakeFetch([truncated('很长很长的思考'), okText('重试后的正文')]);
  const out = await callClaude('prompt', ff);
  assert.strictEqual(out, '重试后的正文');
  assert.deepStrictEqual(ff.seen, [DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS * 2]);
});

test('两次都截断 → 抛错，而不是返回空串', async () => {
  const ff = fakeFetch([truncated('思考 1'), truncated('思考 2')]);
  await assert.rejects(() => callClaude('prompt', ff), /max_tokens=\d+ 截断/);
  assert.strictEqual(ff.seen.length, 2);
});

test('callClaudeSmall 同样受守卫保护（分类/去重/生命周期 都走它）', async () => {
  const ff = fakeFetch([truncated('思考'), okText('[]')]);
  const out = await callClaudeSmall('prompt', undefined, ff);
  assert.strictEqual(out, '[]');
  assert.deepStrictEqual(ff.seen, [DEFAULT_MAX_TOKENS, DEFAULT_MAX_TOKENS * 2]);
});

test('默认预算不低于实测安全感线 8000（思考峰值约 4500 token）', () => {
  assert.ok(DEFAULT_MAX_TOKENS >= 8000, `默认预算 ${DEFAULT_MAX_TOKENS} < 8000`);
});

test('回归：content 是纯字符串 → 直接返回', async () => {
  const ff = fakeFetch([{ stop_reason: 'end_turn', content: '字符串正文' }]);
  assert.strictEqual(await callClaude('prompt', ff), '字符串正文');
});

test('回归：end_turn 但确实没有 text 块 → 返回空串（模型真没话说，不是失败）', async () => {
  const ff = fakeFetch([{ stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '嗯' }] }]);
  assert.strictEqual(await callClaude('prompt', ff), '');
});

test('回归：HTTP 非 2xx 仍抛错', async () => {
  const ff = async () => ({ ok: false, status: 500, json: async () => ({ error: 'boom' }) });
  await assert.rejects(() => callClaude('prompt', ff), /^Error: 500:/);
});
