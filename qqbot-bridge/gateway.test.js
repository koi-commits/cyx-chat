'use strict';

// 事件去重（官方 WS 会重投：Resume 续传、服务端重发都可能同一条来两遍）。
//
// 规格用户故事 40：同一条消息只能进 lzt 的对话框一次。桥是消息进入系统的第一道门，
// 在这之前 dedup 没做对，下游（cyx 会回两遍）再修就晚了。
//
// isDuplicate(id, nowMs) 把时钟当参数收——不用假定时器，断言就是确定性的。
// 注意 id 由桥在调用点传 String(id)（见 gateway.js 的 _onMessage），类里也做一次归一。

const { test } = require('node:test');
const assert = require('node:assert');
const { Deduper } = require('./gateway');

test('TTL 内的同一 id 判为重复', () => {
  const d = new Deduper({ ttlMs: 1000, max: 100 });
  assert.strictEqual(d.isDuplicate('evt-1', 0), false, '第一次见 → 不是重复');
  assert.strictEqual(d.isDuplicate('evt-1', 1), true, '1ms 后同一个 → 重复');
  assert.strictEqual(d.isDuplicate('evt-1', 999), true, 'TTL 边界内 → 重复');
});

test('过了 TTL 同一个 id 重新放行（不能因为见过一次就永久吞掉）', () => {
  const d = new Deduper({ ttlMs: 1000, max: 100 });
  assert.strictEqual(d.isDuplicate('evt-1', 0), false);
  assert.strictEqual(d.isDuplicate('evt-1', 1001), false, 'TTL 外 → 放行');
  assert.strictEqual(d.isDuplicate('evt-1', 1002), true, '放行后重新计时');
});

test('不同 id 互不影响', () => {
  const d = new Deduper({ ttlMs: 1000, max: 100 });
  assert.strictEqual(d.isDuplicate('a', 0), false);
  assert.strictEqual(d.isDuplicate('b', 0), false);
  assert.strictEqual(d.isDuplicate('a', 0), true);
});

test('没有 id 的事件永不判重、也不进表', () => {
  // 腾讯部分事件不带 d.id。这些一律放行，且不能占表——否则表会被无名事件撑满。
  const d = new Deduper({ ttlMs: 1000, max: 100 });
  for (const bad of [undefined, null, '', 0]) {
    assert.strictEqual(d.isDuplicate(bad, 0), false, `${String(bad)} → 放行`);
    assert.strictEqual(d.isDuplicate(bad, 0), false, `${String(bad)} 再来一次仍放行`);
  }
  assert.strictEqual(d.seen.size, 0, '无名事件不进表');
});

test('数字 id 与它的字符串形态是同一条（JSON 到手可能是任一种）', () => {
  const d = new Deduper({ ttlMs: 1000, max: 100 });
  assert.strictEqual(d.isDuplicate(1, 0), false);
  assert.strictEqual(d.isDuplicate('1', 0), true, 'Map 键是身份比较，不归一就会双双放行');
  assert.strictEqual(d.seen.size, 1);
});

test('表不会随会话时长无限膨胀：陈旧条目在下一次超限时被清掉', () => {
  // max 是"触发清理的水位"而不是硬上限——清理只删陈旧条目，从不丢还新鲜的 id
  // （丢新鲜 id 会削弱 dedup，而那正是最需要它的时候）。这条钉的是"不无限增长"这个真性质。
  const d = new Deduper({ ttlMs: 1000, max: 10 });
  for (let i = 0; i < 15; i++) d.isDuplicate(`evt-${i}`, 0);
  assert.strictEqual(d.seen.size, 15, '全是新鲜条目时不硬删（宁可暂时超水位）');

  d.isDuplicate('evt-new', 5000); // 此刻前面 15 条全部过期
  assert.strictEqual(d.seen.size, 1, '超限触发清理，陈旧条目清光');
});

test('清理不误删仍新鲜的 id（去重保护不因清理而丢失）', () => {
  const d = new Deduper({ ttlMs: 100000, max: 2 });
  d.isDuplicate('fresh', 0);
  d.isDuplicate('a', 10);
  d.isDuplicate('b', 10); // 顶过水位 → 触发清理，但 fresh 还新鲜，不能删
  assert.strictEqual(d.seen.size, 3, '清理只删陈旧条目');
  assert.strictEqual(d.isDuplicate('fresh', 10), true, 'fresh 仍在表里、仍然去重');
});
