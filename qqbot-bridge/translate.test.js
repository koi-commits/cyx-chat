'use strict';

// 翻译层的线格式契约。这里钉住的是"桥两侧边界上的形状"，
// 不是桥内部怎么组织——内部随便重构，这些断言该继续成立。

const test = require('node:test');
const assert = require('node:assert');
const { eventToOneBot, actionToIntent, normalizeMessage, stripMentions } = require('./translate');

const LZT = '2677900455';
const CYX = '3981196346';

function tr(evt, map = () => LZT) {
  let n = 1000;
  return eventToOneBot(evt, { lztQq: LZT, cyxQq: CYX, openidToQq: map, nextMessageId: () => ++n });
}

const C2C = (d) => ({ t: 'C2C_MESSAGE_CREATE', d: { id: 'MSG-1', author: { user_openid: 'OPENID-A' }, ...d } });

test('C2C 文本 → OneBot 私聊事件，user_id 是 lzt 的 QQ 号而不是 openid', () => {
  const out = tr(C2C({ content: '在吗' }));
  assert.strictEqual(out.event.post_type, 'message');
  assert.strictEqual(out.event.message_type, 'private');
  assert.strictEqual(out.event.sub_type, 'friend');
  assert.strictEqual(out.event.user_id, 2677900455);
  assert.strictEqual(out.event.self_id, 3981196346);
  assert.deepStrictEqual(out.event.message, [{ type: 'text', data: { text: '在吗' } }]);
  assert.strictEqual(out.event.raw_message, '在吗');
  assert.strictEqual(out.event.sender.user_id, 2677900455);
  assert.strictEqual(out.platformMessageId, 'MSG-1');
  assert.ok(Number.isInteger(out.event.message_id));
});

test('C2C 图片附件 → image 段，file 与 url 都带（filter 优先用 url 直下）', () => {
  const out = tr(C2C({
    content: '',
    attachments: [{ content_type: 'image/png', url: 'https://cdn.example/a.png', filename: 'a.png' }],
  }));
  assert.deepStrictEqual(out.event.message, [
    { type: 'image', data: { file: 'https://cdn.example/a.png', url: 'https://cdn.example/a.png' } },
  ]);
});

test('协议相对 URL（// 开头）补成 https', () => {
  const out = tr(C2C({ attachments: [{ content_type: 'image/jpeg', url: '//cdn.example/b.jpg' }] }));
  assert.strictEqual(out.event.message[0].data.url, 'https://cdn.example/b.jpg');
});

test('语音附件：有转写就带转写，没有就诚实说没识别', () => {
  const withAsr = tr(C2C({ attachments: [{ content_type: 'voice', asr_refer_text: '晚安' }] }));
  assert.strictEqual(withAsr.event.message[0].data.text, '[语音] 晚安');

  const noAsr = tr(C2C({ attachments: [{ content_type: 'voice', url: 'https://cdn/v.silk' }] }));
  assert.match(noAsr.event.message[0].data.text, /语音/);
  assert.match(noAsr.event.message[0].data.text, /未能识别/);
});

test('未识别的附件类型留下可见占位（不静默丢弃）', () => {
  const out = tr(C2C({ attachments: [{ content_type: 'application/x-weird' }] }));
  assert.match(out.event.raw_message, /未识别的附件类型: application\/x-weird/);
});

test('空消息也给占位，不让下游拿到空数组', () => {
  const out = tr(C2C({ content: '' }));
  assert.deepStrictEqual(out.event.message, [{ type: 'text', data: { text: '[空消息]' } }]);
});

test('@ 标记从正文里剥掉', () => {
  assert.strictEqual(stripMentions('<@!1234> 你好'), '你好');
  assert.strictEqual(stripMentions('<@1234><@!5678> 在'), '在');
});

test('引用消息把被引正文带过去', () => {
  const out = tr(C2C({ content: '就那个', message_type: 103, msg_elements: [{ content: '明天几点' }] }));
  assert.deepStrictEqual(out.event.message.slice(0, 2), [
    { type: 'text', data: { text: '[引用] 明天几点' } },
    { type: 'text', data: { text: '就那个' } },
  ]);
});

test('未知 openid（未绑定）→ rejected，由 bridge 决定绑定或拒绝', () => {
  const out = tr(C2C({ content: 'hi' }), () => null);
  assert.deepStrictEqual(out, { rejected: true, openid: 'OPENID-A', t: 'C2C_MESSAGE_CREATE' });
});

test('群 @ 消息翻译成 group 事件并带稳定 group_id', () => {
  const evt = { t: 'GROUP_AT_MESSAGE_CREATE', d: { id: 'G1', content: '<@!9> 在', group_openid: 'GRP-A', author: { member_openid: 'OPENID-A' } } };
  const a = tr(evt);
  const b = tr(evt);
  assert.strictEqual(a.event.message_type, 'group');
  assert.strictEqual(a.event.group_id, b.event.group_id, '同一个群恒定同一个号');
  assert.strictEqual(a.event.raw_message, '在');
});

test('非消息事件（如 READY）→ null', () => {
  assert.strictEqual(tr({ t: 'READY', d: { session_id: 's' } }), null);
});

test('action 解析：三个动作 + 未知动作', () => {
  assert.strictEqual(actionToIntent('get_login_info').kind, 'login');
  assert.deepStrictEqual(actionToIntent('send_private_msg', { user_id: 2677900455, message: 'hi' }), {
    kind: 'private', userId: '2677900455', segments: [{ type: 'text', data: { text: 'hi' } }],
  });
  assert.strictEqual(actionToIntent('send_group_msg', { group_id: 9, message: 'x' }).kind, 'group');
  assert.deepStrictEqual(actionToIntent('set_group_card', { x: 1 }), { kind: 'unknown', action: 'set_group_card' });
});

test('message 字段：字符串与段数组两种形状都归一化', () => {
  assert.deepStrictEqual(normalizeMessage('hi'), [{ type: 'text', data: { text: 'hi' } }]);
  assert.deepStrictEqual(normalizeMessage(''), []);
  const arr = [{ type: 'text', data: { text: 'a' } }, { type: 'image', data: { file: 'f' } }];
  assert.deepStrictEqual(normalizeMessage(arr), arr);
  assert.deepStrictEqual(normalizeMessage(undefined), []);
});
