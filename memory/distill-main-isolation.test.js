'use strict';
// 原料写入的失败隔离（2026-09-19，lzt 批）—— 单测。
//
// 背景：EPERM 事故的形状是"一份改进笔记写不进去，把整轮 distill 连索引一起带走"。
// 只有 index.json 是提交点、必须致命；supplements / tech-log / lang-habits 是幂等 append 原料，
// 它们的写失败应当降级 —— 索引照写，原料挪到索引提交后再补一次。
//
// 本文件测到的是**机制与薄壳语义**（真实、可跑）：
//   · runOrDefer 捕获而不抛；重试闭包被登记
//   · flushDeferred 会重新执行闭包、统计仍失败数、清空队列
//   · main() 薄壳：无论 runner 正常返回/提前返回/抛错，flush 都跑到；
//     有残留失败且 runner 本身没抛错时以非零码退出；runner 自己的错不被补写失败盖掉
// ⚠️ 测不到（诚实标注）：在**真实** runDistill 里"supplements 抛 EPERM 后 index.json 照样提交"——
//    那需要把 memoryDir 沙箱化，而 config/identity.json 是硬编码、无 env 覆盖，
//    临时改写它会把整个 cyx 管道的写入重定向到沙箱，风险远大于收益（本会话无人值守）。
//    那一段的正确性靠 runDistill 内的顺序（runOrDefer 在写索引之前、且它绝不抛）+ 本文件的薄壳测试共同支撑。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { main, runOrDefer, flushDeferred } = require('./distill/main');

// 每个测试后清空队列，避免跨测试串味（flushDeferred 也清，但抛错路径可能留残留）。
test.afterEach(() => { flushDeferred(); });

test('runOrDefer: 写成功 → 返回 true 且不登记重试', () => {
  let calls = 0;
  const ok = runOrDefer('supplements', () => { calls++; });
  assert.equal(ok, true);
  assert.equal(calls, 1);
  assert.equal(flushDeferred(), 0, '没有登记时 flush 应为 0');
});

test('runOrDefer: 写失败 → **不抛**、返回 false、登记重试闭包（不中止本轮）', () => {
  let calls = 0;
  let threw = false;
  let ok;
  // 只在第 1 次抛（模拟"锁被放开后补写就成功了"）
  const flaky = () => { calls++; if (calls === 1) throw new Error('EPERM: operation not permitted'); };
  try {
    ok = runOrDefer('supplements', flaky);
  } catch (e) { threw = true; }
  assert.equal(threw, false, '必须捕获 —— 抛出去就是 EPERM 事故的重演');
  assert.equal(ok, false);
  assert.equal(calls, 1);
  assert.equal(flushDeferred(), 0, '补写这次会成功（第 2 次不抛了）');
  assert.equal(calls, 2, 'flush 应重新执行闭包 → 共 2 次');
});

test('flushDeferred: 补写仍失败 → 返回失败个数，且队列清空（不跨轮泄漏）', () => {
  runOrDefer('supplements', () => { throw new Error('EPERM'); });
  runOrDefer('tech-log', () => { throw new Error('EBUSY'); });
  runOrDefer('语言习惯库', () => {});
  assert.equal(flushDeferred(), 2, '两个仍失败');
  assert.equal(flushDeferred(), 0, '第二次 flush 应为空 —— 队列已清空');
});

test('flushDeferred: 空队列时是空操作', () => {
  assert.equal(flushDeferred(), 0);
});

test('flushDeferred: 闭包是重新执行的 —— 补写看得见"文件最新态"（这是存闭包而不是存内容的原因）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'distill-iso-'));
  const f = path.join(dir, 'supp.md');
  try {
    fs.writeFileSync(f, '第一行\n', 'utf8');
    // 闭包每次执行都重新读文件 —— 若实现改成"登记内容快照"，第二次就会写回陈旧内容
    const appendLine = () => fs.writeFileSync(f, fs.readFileSync(f, 'utf8') + '新增行\n', 'utf8');
    assert.equal(runOrDefer('supplements', appendLine), true);
    fs.writeFileSync(f, '第一行\n别人插进来的行\n', 'utf8');   // 模拟期间文件被改
    assert.equal(flushDeferred(), 0);                          // 没登记失败的，不补写
    assert.equal(fs.readFileSync(f, 'utf8'), '第一行\n别人插进来的行\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('main(): runner 正常返回 → flush 跑到，无残留失败则 resolve', async () => {
  let flushedAt = null;
  await main(async () => {
    runOrDefer('supplements', () => {});   // 成功，不进队列
    flushedAt = 'runner-returned';
  });
  assert.equal(flushedAt, 'runner-returned');
  assert.equal(flushDeferred(), 0, '队列应为空');
});

test('main(): runner **提前 return** → flush 一样跑到（finally 覆盖每个出口）', async () => {
  let ran = false;
  await main(async () => {
    let n = 0;
    // 第 1 次抛 ⇒ 登记待补写；补写时（第 2 次）成功
    runOrDefer('tech-log', () => { n++; if (n === 1) throw new Error('EPERM'); });
    ran = true;
    return;                                                        // 模拟"无新事实，跳过索引更新"那几处 return
  });
  assert.equal(ran, true);
  assert.equal(flushDeferred(), 0, 'runner 返回后 flush 已经把它补写掉了');
});

test('main(): 残留补写失败 → 以非零码退出（抛错给 main().catch）', async () => {
  await assert.rejects(
    () => main(async () => {
      runOrDefer('supplements', () => { throw new Error('EPERM'); });   // 登记 + 立即失败
    }),
    /有 1 个原料文件延后补写仍失败[\s\S]*index\.json 已提交/,
    '必须让退出码非零，watch 才会重放这段日志把原料补回来'
  );
});

test('main(): runner 自己的错**不被**补写失败盖掉（真错误优先）', async () => {
  await assert.rejects(
    () => main(async () => {
      runOrDefer('supplements', () => { throw new Error('EPERM'); });
      throw new Error('分类阶段炸了');
    }),
    /分类阶段炸了/,
    '抛出的应是 runner 的原始错误，而不是"补写仍失败"'
  );
});

test('main(): runner 抛错时 flush 仍然跑到（延后的原料不会因为上游炸了就永久丢）', async () => {
  let declined = 0;
  await assert.rejects(
    () => main(async () => {
      runOrDefer('supplements', () => { declined++; throw new Error('EPERM'); });
      throw new Error('上游炸了');
    }),
    /上游炸了/
  );
  assert.equal(declined, 2, '初次 1 次 + flush 重试 1 次');
});
