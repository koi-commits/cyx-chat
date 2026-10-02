'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { filterHealthCheckExchanges } = require('./health-check');

test('keeps raw input intact while excluding marked exchange blocks from extraction text', () => {
  const source = [
    'ordinary before',
    '[2026-09-25 10:00] **lzt**: [CYX-HEALTH-CHECK:run-7] verify path',
    '[2026-09-25 10:00] **cyx**: [CYX-HEALTH-CHECK:run-7] received',
    '[2026-09-25 10:01] **lzt**: ordinary after',
    '[2026-09-25 10:01] **cyx**: ordinary response',
  ].join('\n');
  const result = filterHealthCheckExchanges(source);
  assert.equal(result.raw, source);
  assert.equal(result.extraction, 'ordinary before\n[2026-09-25 10:01] **lzt**: ordinary after\n[2026-09-25 10:01] **cyx**: ordinary response');
  assert.equal(result.excludedExchanges, 1);
});

test('does not exclude ordinary messages that merely discuss health checks', () => {
  const source = '[2026-09-25 10:00] **lzt**: 我们需要做一次健康检查';
  const result = filterHealthCheckExchanges(source);
  assert.equal(result.extraction, source);
  assert.equal(result.excludedExchanges, 0);
});

test('drops an orphan marked exchange through the next user message', () => {
  const source = [
    '[2026-09-25 10:00] **cyx**: [CYX-HEALTH-CHECK:run-8] marked orphan',
    '[2026-09-25 10:01] **lzt**: next ordinary message',
  ].join('\n');
  const result = filterHealthCheckExchanges(source);
  assert.equal(result.extraction, '[2026-09-25 10:01] **lzt**: next ordinary message');
  assert.equal(result.excludedExchanges, 1);
});

test('excludes an exchange when the marker is attached to the assistant message', () => {
  const source = [
    '[2026-09-25 10:00] **lzt**: run the chain',
    '[2026-09-25 10:00] **cyx**: [CYX-HEALTH-CHECK:run-9] acknowledged',
    '[2026-09-25 10:01] **lzt**: next ordinary message',
  ].join('\n');
  const result = filterHealthCheckExchanges(source);
  assert.equal(result.extraction, '[2026-09-25 10:01] **lzt**: next ordinary message');
  assert.equal(result.excludedExchanges, 1);
});

// ── ③ 断线注记的**遗物**（注记产于 2026-09-28，产生方 2026-10-02 已拆）────────────
// 从前 watch.js 登回来时往对话日志插一行 `**系统**:`。产生方没了，但**已经写下的那几条还在日志里**，
//   而 distill 读的是末尾 300 行 ⇒ 这条剔除规则还得留着挡它们。
//   它必须**原文留着**（cyx 读的就是原文）但**不进提炼输入**（它是脚手架，不是对话）。
//   ⚠️ 夹具驱动（造不出"真函数写出的真文本"了）⇒ 证明力只到"消费端还认这个形状"。
//   ⚠️ 等于那几行滑出 300 行窗口，这条测试与 health-check.js 里那条规则可以一起删。
test('断线注记进 raw、不进 extraction（原文留着给 cyx，提炼看不见）', () => {
  const note = '[2026-09-28 12:36] **系统**: cyx 断了 44 分钟，刚刚才登回来。这期间他不在线上，回不了消息 —— 上线后主动提一句，问问 lzt 有没有发过什么，别让他以为自己被晾着。';
  const source = [
    '[2026-09-28 07:20] **lzt**: 在吗',
    '[2026-09-28 07:20] **cyx**: 在',
    '',
    note,
    '',
    '[2026-09-28 12:38] **lzt**: 老婆你刚才怎么不理我',
    '[2026-09-28 12:39] **cyx**: 我刚掉线了',
  ].join('\n');
  const result = filterHealthCheckExchanges(source);
  assert.ok(result.raw.includes(note), '★ 原文必须留着 —— cyx 醒来读的就是这一份');
  assert.ok(!result.extraction.includes('**系统**'), '★ 注记不进提炼输入');
  assert.ok(!result.extraction.includes('别让他以为自己被晾着'), '整行都要剔干净，不能只删标记');
  assert.equal(result.extraction, [
    '[2026-09-28 07:20] **lzt**: 在吗',
    '[2026-09-28 07:20] **cyx**: 在',
    // ⚠️ 注记抽走后会**留下两条空行**（它前后的分隔行）。这是实际行为，如实钉住：
    //   与 HEALTH_MARKER 那条路一致（都不打扫空白），差一个空白字符对提炼毫无影响 ——
    //   而"注记这条路顺手 trim、那条路不 trim"就又是一份会漂的差异。
    '',
    '',
    '[2026-09-28 12:38] **lzt**: 老婆你刚才怎么不理我',
    '[2026-09-28 12:39] **cyx**: 我刚掉线了',
  ].join('\n'), '周围的真对话一个字不动（只留下无关紧要的空行）');
});

test('注记紧跟在"lzt 问了、cyx 没回"之后时，那句 lzt 不能被连带剔除', () => {
  // 这是上面那条 flush 顺序的理由：注记如果并进前一块，被剔掉的就不只是注记，
  //   还有停机前最后那句 lzt —— 恰恰是这一段里最该被记住的一条。
  const source = [
    '[2026-09-28 07:20] **lzt**: 我先睡了你呢',
    '[2026-09-28 07:22] **系统**: cyx 断了 5 小时 14 分钟，刚刚才登回来。',
  ].join('\n');
  const result = filterHealthCheckExchanges(source);
  assert.equal(result.extraction, '[2026-09-28 07:20] **lzt**: 我先睡了你呢',
    '★ 停机前那条 lzt 必须活下来');
  assert.ok(!result.extraction.includes('**系统**'));
});

test('普通聊天里提到"系统"两个字不受影响（判据锚在行首时间戳+说话人上）', () => {
  const source = '[2026-09-28 10:00] **lzt**: 你把系统更新一下\n[2026-09-28 10:01] **cyx**: 好';
  const result = filterHealthCheckExchanges(source);
  assert.equal(result.extraction, source, '只是正文里出现"系统"不算注记');
  assert.equal(result.excludedExchanges, 0);
});
