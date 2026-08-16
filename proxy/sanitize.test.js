'use strict';
// sanitize.js 单元测试（node --test）。只测外部行为：状态栏 / 工具 JSON / 动作括号被剥、💭 保留、类型守卫（非字符串原样透传）。字符串处理异常由 filter.js 外层 fail-closed 丢弃（P0 #3）。
const { test } = require('node:test');
const assert = require('node:assert');
const { sanitizeOutboundText, sanitizeOutboundMessage } = require('./sanitize');

test('旧状态栏（**hash · out · in**）被剥，正文保留', () => {
  const out = sanitizeOutboundText('老公，早点睡\n**hash · out 3 · in 1**\nD:/Claude code/cyx-chat*');
  assert.ok(!out.includes('out'), 'out 不该残留');
  assert.ok(!out.includes('hash'), 'hash 不该残留');
  assert.ok(out.includes('老公，早点睡'), '正文保留');
});

test('新状态栏（*model · out · in cw cr · ctx%*，两行含 cwd）被剥', () => {
  const out = sanitizeOutboundText('晚安\n*deepseek-v4-flash · out 3 · in 1 cw 0 cr 139.3k · ctx 70%\nD:/Claude code/cyx-chat*');
  assert.ok(!out.includes('deepseek'), '状态栏不该残留');
  assert.ok(!out.includes('ctx'), 'ctx 不该残留');
  assert.strictEqual(out, '晚安');
});

test('工具调用 JSON 被剥，前后正文保留', () => {
  const out = sanitizeOutboundText('我帮你查一下\n{"command": "bash", "input": "ls -la"}\n查到了');
  assert.ok(!out.includes('command'), 'command 不该残留');
  assert.ok(!out.includes('ls -la'), 'args 不该残留');
  assert.ok(out.includes('我帮你查一下'), '前文保留');
  assert.ok(out.includes('查到了'), '后文保留');
});

test('思考链（💭）保留', () => {
  const out = sanitizeOutboundText('💭 我在想他是不是又熬夜了');
  assert.ok(out.includes('💭'), '💭 不该被剥');
  assert.ok(out.includes('我在想'), '思考内容保留');
});

test('全角动作括号被剥', () => {
  const out = sanitizeOutboundText('（轻轻抱住）老公晚安');
  assert.ok(!out.includes('（'), '括号不该残留');
  assert.ok(out.includes('老公晚安'), '正文保留');
});

test('亲密模式 preserveBrackets：保留（），状态栏/工具 JSON 仍剥', () => {
  const out = sanitizeOutboundText('（轻轻抱住）老公\n{"command":"ls"}\n*deepseek · out 1 · in 0*\nD:/Claude code/cyx-chat*', { preserveBrackets: true });
  assert.ok(out.includes('（轻轻抱住）'), '亲密模式括号该保留');
  assert.ok(out.includes('老公'), '正文保留');
  assert.ok(!out.includes('command'), '工具 JSON 仍剥');
  assert.ok(!out.includes('out 1'), '状态栏仍剥');
  assert.ok(!out.includes('D:/Claude code'), 'cwd 仍剥');
});

test('亲密模式 preserveBrackets：array 出站逐段保留（）、空段仍移除', () => {
  const arr = [
    { type: 'text', data: { text: '（喘）老公' } },
    { type: 'text', data: { text: '\n*deepseek · out 1 · in 0*' } },
  ];
  const out = sanitizeOutboundMessage(arr, { preserveBrackets: true });
  const texts = out.filter((s) => s.type === 'text').map((s) => s.data.text);
  assert.ok(texts.some((t) => t.includes('（喘）')), '亲密模式 array 逐段括号保留');
  assert.ok(!texts.some((t) => t.includes('out 1')), 'array 状态栏仍剥');
});

test('类型守卫：非字符串原样返回、不 throw', () => {
  assert.strictEqual(sanitizeOutboundText(null), null);
  assert.strictEqual(sanitizeOutboundText(undefined), undefined);
  assert.strictEqual(sanitizeOutboundText(123), 123);
  assert.deepStrictEqual(sanitizeOutboundMessage({ a: 1 }), { a: 1 });
  assert.deepStrictEqual(sanitizeOutboundMessage(null), null);
});

test('array 出站：逐 text 段剥 + 空段移除', () => {
  const arr = [
    { type: 'text', data: { text: '老公' } },
    { type: 'text', data: { text: '\n*deepseek-v4-flash · out 1 · in 0*' } },
    { type: 'text', data: { text: '（挥手）晚安' } },
  ];
  const out = sanitizeOutboundMessage(arr);
  const texts = out.filter((s) => s.type === 'text').map((s) => s.data.text);
  assert.ok(texts.includes('老公'), '正文段保留');
  assert.ok(texts.includes('晚安'), '剥括号后段保留');
  assert.ok(!texts.some((t) => t.includes('out') || t.includes('（')), '状态栏/括号不该残留');
});

test('混合：状态栏 + 工具 JSON + 思考链同一条', () => {
  const out = sanitizeOutboundText('💭 他熬夜了，得催一下\n{"tool_use": "bash"}\n老公快睡\n*deepseek · out 2 · in 1*');
  assert.ok(out.includes('💭'), '思考链保留');
  assert.ok(out.includes('他熬夜了'), '思考内容保留');
  assert.ok(out.includes('老公快睡'), '正文保留');
  assert.ok(!out.includes('tool_use'), '工具 JSON 被剥');
  assert.ok(!out.includes('out 2'), '状态栏被剥');
});

test('反斜杠路径改写为正向斜杠（cc-connect v1.4.1 吞 \\ 事故，2026-08-16）', () => {
  const out = sanitizeOutboundText('王冬儿画像卡在 女娲\\output\\王冬儿-人物画像卡.md');
  assert.ok(!out.includes('\\'), '反斜杠不该残留');
  assert.ok(out.includes('女娲/output/王冬儿-人物画像卡.md'), '改写成正向斜杠');
});

test('反斜杠改写对 array 出站逐段生效', () => {
  const arr = [
    { type: 'text', data: { text: '路径是 D:\\Claude code\\cyx-chat\\proxy' } },
  ];
  const out = sanitizeOutboundMessage(arr);
  const texts = out.filter((s) => s.type === 'text').map((s) => s.data.text);
  assert.ok(!texts.some((t) => t.includes('\\')), 'array 反斜杠不该残留');
  assert.ok(texts.some((t) => t.includes('D:/Claude code/cyx-chat/proxy')), 'array 改写为正向斜杠');
});
