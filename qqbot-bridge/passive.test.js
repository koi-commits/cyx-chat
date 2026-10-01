'use strict';

// 被动/主动状态机单测。
// 规格 Testing Decisions 第 3 条：喂一条入站后连发 5 条——前 4 条携带 msg_id 且 msg_seq 递增，
// 第 5 条不携带；再把时钟推过窗口后发一条，也不携带。
// 时钟在这里是直接传参的（e2e 里靠 QQBOT_PASSIVE_WINDOW_MS 调小窗口来达到同样效果）。

const test = require('node:test');
const assert = require('node:assert');
const { PassiveGuard } = require('./passive');

const WINDOW = 60 * 60 * 1000;
const MAX = 4;

function guard(opts = {}) {
  return new PassiveGuard({ windowMs: WINDOW, maxReplies: MAX, ...opts });
}

test('没有入站记录时一律降级为主动消息', () => {
  const g = guard();
  assert.strictEqual(g.claim('u1', 1_000), null);
});

test('入站后前 4 条被动、msg_seq 递增，第 5 条降级为主动', () => {
  const g = guard();
  g.noteInbound('u1', 'MSG-1', 1_000_000);

  const got = [];
  for (let i = 0; i < 5; i++) got.push(g.claim('u1', 1_000_000 + i));

  assert.deepStrictEqual(got.slice(0, 4), [
    { msgId: 'MSG-1', msgSeq: 1 },
    { msgId: 'MSG-1', msgSeq: 2 },
    { msgId: 'MSG-1', msgSeq: 3 },
    { msgId: 'MSG-1', msgSeq: 4 },
  ]);
  assert.strictEqual(got[4], null);
});

test('时钟推过窗口后降级为主动', () => {
  const g = guard();
  g.noteInbound('u1', 'MSG-1', 1_000_000);
  assert.notStrictEqual(g.claim('u1', 1_000_000), null);

  assert.strictEqual(g.claim('u1', 1_000_000 + WINDOW), null, '窗口边界即为过期');
  assert.strictEqual(g.claim('u1', 1_000_000 + WINDOW + 60_000), null);
});

test('窗口内新入站重置次数与 msg_id', () => {
  const g = guard();
  g.noteInbound('u1', 'MSG-1', 1_000_000);
  g.claim('u1', 1_000_000);
  g.claim('u1', 1_000_001);
  g.claim('u1', 1_000_002);
  g.claim('u1', 1_000_003);
  assert.strictEqual(g.claim('u1', 1_000_004), null, '额度已用尽');

  g.noteInbound('u1', 'MSG-2', 1_000_005);
  assert.deepStrictEqual(g.claim('u1', 1_000_006), { msgId: 'MSG-2', msgSeq: 1 });
});

test('用户之间互不影响', () => {
  const g = guard();
  g.noteInbound('u1', 'MSG-1', 1_000_000);
  assert.strictEqual(g.claim('u2', 1_000_000), null);
  assert.deepStrictEqual(g.claim('u1', 1_000_000), { msgId: 'MSG-1', msgSeq: 1 });
});

test('额度和窗口可配置（e2e 用小窗口走这条路）', () => {
  const g = guard({ windowMs: 400, maxReplies: 1 });
  g.noteInbound('u1', 'MSG-1', 0);
  assert.deepStrictEqual(g.claim('u1', 0), { msgId: 'MSG-1', msgSeq: 1 });
  assert.strictEqual(g.claim('u1', 0), null, 'maxReplies=1 时第二条即降级');
  assert.strictEqual(g.claim('u1', 400), null, '400ms 窗口已过');
});

test('入站 msg_id 为空时不建立被动上下文', () => {
  const g = guard();
  g.noteInbound('u1', '', 1_000_000);
  assert.strictEqual(g.claim('u1', 1_000_000), null);
});

test('state 可观测（供 /health 与排障）', () => {
  const g = guard();
  g.noteInbound('u1', 'MSG-1', 1_000_000);
  const s = g.state('u1', 1_000_000);
  assert.deepStrictEqual(s, { msgId: 'MSG-1', used: 0, remaining: 4, windowOpen: true });
  g.claim('u1', 1_000_000);
  assert.strictEqual(g.state('u1', 1_000_000).remaining, 3);
  assert.strictEqual(g.state('u2', 1_000_000), null);
});
