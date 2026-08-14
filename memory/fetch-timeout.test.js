'use strict';
// issue 05 单测：fetch 超时包装。
// 跑法：node --test fetch-timeout.test.js
// fetchImpl 注入假 fetch，不真发网络请求。

const { test } = require('node:test');
const assert = require('node:assert');
const { fetchWithTimeout } = require('./fetch-timeout');

test('正常返回：结果透传，注入 signal 是未中止的 AbortSignal', async () => {
  let captured = null;
  const fake = async (url, opts) => {
    captured = opts.signal;
    return { ok: true, status: 200 };
  };
  const res = await fetchWithTimeout('http://x/v1/messages', {}, 1000, fake);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.status, 200);
  assert.ok(captured instanceof AbortSignal);
  assert.strictEqual(captured.aborted, false);
});

test('超时到期 abort → 拒绝（挂起不再无限等待）', async () => {
  // 仿真实 fetch：监听 signal 的 abort 事件并拒绝（Node fetch 在 signal abort 时抛 AbortError）
  const fake = (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener('abort', () => reject(new Error('This operation was aborted')));
  });
  const t0 = Date.now();
  await assert.rejects(() => fetchWithTimeout('http://x/v1/messages', {}, 25, fake), /aborted/);
  assert.ok(Date.now() - t0 < 500, `25ms 超时应按时触发，实测 ${Date.now() - t0}ms`);
});
