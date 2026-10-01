'use strict';

// App access token 取用与刷新。规格：鉴权失败、长连接断开、限频这三类错误要有各自的恢复策略。
// token 这一档的策略是：提前 60s 刷新（不等到 401），WS 关码 4004 时作废重取。

const test = require('node:test');
const assert = require('node:assert');
const { TokenManager } = require('./token');

function makeFetch(responses) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    const r = responses.shift();
    return { ok: r.status ? r.status < 400 : true, status: r.status || 200, json: async () => r.body };
  };
  return { fetchImpl, calls };
}

const CFG = { tokenUrl: 'https://bots.qq.com/app/getAppAccessToken', appId: '102', clientSecret: 's3cret' };

test('取 token：请求体用 camelCase appId/clientSecret，返回 access_token 与过期时间', async () => {
  const { fetchImpl, calls } = makeFetch([{ body: { access_token: 'TK-1', expires_in: 7200 } }]);
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => 0 });

  assert.strictEqual(await tm.get(), 'TK-1');
  assert.deepStrictEqual(calls[0].body, { appId: '102', clientSecret: 's3cret' });
});

test('缓存复用：未过期不重复取', async () => {
  const { fetchImpl, calls } = makeFetch([{ body: { access_token: 'TK-1', expires_in: 7200 } }]);
  let nowMs = 0;
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => nowMs });

  await tm.get();
  nowMs = 7000 * 1000;
  assert.strictEqual(await tm.get(), 'TK-1');
  assert.strictEqual(calls.length, 1, '只取过一次');
});

test('提前 60s 刷新', async () => {
  const { fetchImpl, calls } = makeFetch([
    { body: { access_token: 'TK-1', expires_in: 7200 } },
    { body: { access_token: 'TK-2', expires_in: 7200 } },
  ]);
  let nowMs = 0;
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => nowMs });

  await tm.get();
  nowMs = (7200 - 59) * 1000; // 进入 60s 提前量 → 该刷新
  assert.strictEqual(await tm.get(), 'TK-2');
  assert.strictEqual(calls.length, 2);
});

test('invalidate 后强制重取（WS 4004 走这条路）', async () => {
  const { fetchImpl, calls } = makeFetch([
    { body: { access_token: 'TK-1', expires_in: 7200 } },
    { body: { access_token: 'TK-2', expires_in: 7200 } },
  ]);
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => 0 });

  await tm.get();
  tm.invalidate();
  assert.strictEqual(await tm.get(), 'TK-2');
  assert.strictEqual(calls.length, 2);
});

test('并发取 token 只发一次请求（single-flight）', async () => {
  const { fetchImpl, calls } = makeFetch([{ body: { access_token: 'TK-1', expires_in: 7200 } }]);
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => 0 });

  const [a, b, c] = await Promise.all([tm.get(), tm.get(), tm.get()]);
  assert.deepStrictEqual([a, b, c], ['TK-1', 'TK-1', 'TK-1']);
  assert.strictEqual(calls.length, 1);
});

test('响应缺 access_token → 抛错（不静默用坏 token）', async () => {
  const { fetchImpl } = makeFetch([{ body: { code: 100007, message: 'appid invalid' } }]);
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => 0 });
  await assert.rejects(() => tm.get(), /access_token/);
});

test('HTTP 失败 → 抛错带状态码', async () => {
  const { fetchImpl } = makeFetch([{ status: 500, body: { message: 'boom' } }]);
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => 0 });
  await assert.rejects(() => tm.get(), /500/);
});

test('expires_in 缺省按 7200 处理', async () => {
  const { fetchImpl } = makeFetch([
    { body: { access_token: 'TK-1' } },
    { body: { access_token: 'TK-2' } },
  ]);
  let nowMs = 0;
  const tm = new TokenManager({ ...CFG, fetchImpl, now: () => nowMs });
  await tm.get();
  nowMs = 7100 * 1000;
  assert.strictEqual(await tm.get(), 'TK-1');
  nowMs = 7200 * 1000;
  assert.strictEqual(await tm.get(), 'TK-2');
});
