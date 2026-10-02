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

// ── 2026-09-19 机器文本闸门 ────────────────────────────────────────────────────
// 依据见 sanitize.js 顶部注释与 docs/cyx-chat-pitfalls.md：历史 944 条 cyx 出站中无 CJK 的 52 条
// 逐条都是机器文本，零条是"跟 lzt 说英文"。下面把判据的边界钉死在测试里。
const {
  isMachineOutbound, isEnglishNarration, stripNoReplyMarker,
  stripNoReplyFromMessage, messageTextOf,
} = require('./sanitize');

test('报错体整条判机器文本（带不带 API Error: 前缀都算）', () => {
  assert.strictEqual(isMachineOutbound('API Error: 402 Insufficient Balance'), true);
  assert.strictEqual(isMachineOutbound('API Error: Connection refused — a firewall or proxy may be blocking it'), true);
  assert.strictEqual(isMachineOutbound('the API key has no subscription quota or balance available'), true);
  assert.strictEqual(isMachineOutbound('ECONNREFUSED'), true, '单词但命中报错表，不受两词下限影响');
});

test('英文施工旁白判机器文本（≥2 词、无 CJK）', () => {
  assert.strictEqual(isEnglishNarration('Let me systematically locate the content with strip crops.'), true);
  assert.strictEqual(isEnglishNarration('All 16 pages read. Now let me crop a few regions.'), true);
  assert.strictEqual(isEnglishNarration('Now the second paper, tj-1.'), true);
  assert.strictEqual(isEnglishNarration('Bug in my assign function. Let me fix it.'), true);
});

test('中文正文永不判机器文本（含一个汉字即安全）', () => {
  assert.strictEqual(isEnglishNarration('老公，我先去写作业了'), false);
  assert.strictEqual(isEnglishNarration('好，那我看一下这个 API 的问题'), false, '中英混排也不丢');
  assert.strictEqual(isMachineOutbound('晚安'), false);
});

test('会话体短词不被两词下限误伤', () => {
  for (const t of ['233', '88', 'www', 'ok', '嗯', '😂', 'mua😘', '[CQ:face,id=122]']) {
    assert.strictEqual(isMachineOutbound(t), false, `${JSON.stringify(t)} 不该被丢`);
  }
  assert.strictEqual(isEnglishNarration('ok'), false, 'ok 是 1 个词，低于下限');
  assert.strictEqual(isEnglishNarration('www'), false, 'www 是 1 个词，低于下限');
});

test('含 CQ 码/贴纸标记永不丢（可能是纯 segment 消息的文本部分）', () => {
  assert.strictEqual(isEnglishNarration('[CQ:image,file=abc.jpg]'), false);
  assert.strictEqual(isEnglishNarration('[贴纸:猫恋-晚安]'), false);
  assert.strictEqual(isMachineOutbound('[CQ:image,file=x.jpg] wait for it'), false);
});

test('空串/纯空白/纯符号不算机器文本', () => {
  assert.strictEqual(isMachineOutbound(''), false);
  assert.strictEqual(isMachineOutbound('   \n  '), false);
  assert.strictEqual(isMachineOutbound('。。。'), false);
  assert.strictEqual(isMachineOutbound(null), false);
  assert.strictEqual(isMachineOutbound(undefined), false);
});

test('messageTextOf 抽正文而非 JSON 序列化', () => {
  assert.strictEqual(messageTextOf('老公晚安'), '老公晚安');
  assert.strictEqual(messageTextOf([{ type: 'text', data: { text: '晚安' } }]), '晚安');
  assert.strictEqual(messageTextOf([{ type: 'image', data: { file: 'a.png' } }]), '', '纯图片消息抽不出文本');
  assert.strictEqual(
    messageTextOf([{ type: 'text', data: { text: '晚安' } }, { type: 'image', data: { file: 'a.png' } }]),
    '晚安',
  );
});

test('纯图片 array 消息不被机器文本判据误杀（关键假阳性守卫）', () => {
  // 若把 message 的 JSON 序列化喂给判据，`[{"type":"image",…}]` 是一串英文词 → 误杀。
  // 所以 filter.js 必须先 messageTextOf 抽正文再判。这条钉住该分工。
  // ⚠️ 文件名用纯 ASCII：起初拿 `(猫恋) 晚安.png` 试，序列化里自带 CJK ⇒ 判据反而放行，用例失去证明力。
  const imgOnly = [{ type: 'image', data: { file: 'file:///D:/x/cat-goodnight.png' } }];
  assert.strictEqual(isMachineOutbound(JSON.stringify(imgOnly)), true, '喂序列化形态确实会被误判——所以不能那么喂');
  assert.strictEqual(isMachineOutbound(messageTextOf(imgOnly)), false, '喂抽出的正文才是对的');
});

test('NO_REPLY 哨兵：只剥"自己一行"的标记，句中出现的词是正文', () => {
  assert.strictEqual(stripNoReplyMarker('晚安\nNO_REPLY'), '晚安');
  assert.strictEqual(stripNoReplyMarker('晚安\nNO_REPLY\n'), '晚安');
  assert.strictEqual(stripNoReplyMarker('NO_REPLY'), '');
  assert.strictEqual(stripNoReplyMarker('我说 NO_REPLY 是个哨兵值'), '我说 NO_REPLY 是个哨兵值', '句中词不动');
  assert.strictEqual(stripNoReplyMarker('no_reply'), '', '大小写不敏感');
  assert.strictEqual(stripNoReplyMarker('晚安\nNO_REPLY\nNO_REPLY'), '晚安', '连写两遍也剥净');
});

test('剥哨兵不越界：正文里的其他内容一字不动', () => {
  const body = '老婆，先跟你说个事——语料里查出 6 处重卷。\n\nNO_REPLY';
  // 正则吃掉的是**紧邻标记的那个 \n**（`(?:^|\n)[ \t]*NO_REPLY…`），所以 \n\n 会剩一个 \n。
  // 这是有意的：QQ 文本尾部一个换行不可见、filter 不做 trim 后再发，无害；为它把正则改激进，
  // 反而有伤及「句中出现的 NO_REPLY 是正文」这条保证的风险。断言写实际值，别写想要的干净值。
  assert.strictEqual(stripNoReplyMarker(body).trim(), '老婆，先跟你说个事——语料里查出 6 处重卷。');
  assert.strictEqual(stripNoReplyMarker(body), '老婆，先跟你说个事——语料里查出 6 处重卷。\n');
});

test('stripNoReplyFromMessage：string 形态', () => {
  assert.deepStrictEqual(stripNoReplyFromMessage('晚安'), { message: '晚安', empty: false });
  assert.deepStrictEqual(stripNoReplyFromMessage('NO_REPLY'), { message: '', empty: true });
  // 纯空白串也判 empty=true ⇒ 会被闸门①丢弃。行为可接受（空白出站本就无意义），但 filter 的
  // 日志标签会写成「NO_REPLY 哨兵（无正文）」——标签略不准。纯空白出站在实际链路上不可达，
  // 不值得为它加一条分支，只在此记明。
});

test('stripNoReplyFromMessage：array 形态逐段剥（哨兵后还有图片段也要剥到）', () => {
  const msg = [
    { type: 'text', data: { text: '老婆，先跟你说个事——语料里查出 6 处重卷。\n\nNO_REPLY' } },
    { type: 'image', data: { file: 'file:///D:/x/(猫恋) 晚安.png' } },
  ];
  const { message, empty } = stripNoReplyFromMessage(msg);
  assert.strictEqual(empty, false, '正文还在，不该整条丢');
  assert.strictEqual(message[0].data.text.trim(), '老婆，先跟你说个事——语料里查出 6 处重卷。');
  assert.strictEqual(message[0].data.text, '老婆，先跟你说个事——语料里查出 6 处重卷。\n');
  assert.strictEqual(message.length, 2, '图片段保住');
  assert.strictEqual(message[1].type, 'image');
});

test('stripNoReplyFromMessage：整条只剩哨兵段 → empty', () => {
  assert.strictEqual(stripNoReplyFromMessage([{ type: 'text', data: { text: 'NO_REPLY' } }]).empty, true);
  assert.strictEqual(stripNoReplyFromMessage([{ type: 'text', data: { text: 'NO_REPLY' } }]).message.length, 0);
  assert.strictEqual(
    stripNoReplyFromMessage([{ type: 'image', data: { file: 'a.png' } }]).empty, false,
    '纯图片消息没有哨兵，不能因为抽不出文本就丢',
  );
});

test('哨兵与机器文本分工：闸门①先剥干净，闸门②就再看不到它', () => {
  // 起初以为 NO_REPLY 是"1 个英文词、过不了两词下限"，实测**错**：词正则 [A-Za-z'’-] 不含下划线，
  // NO_REPLY 被切成 `NO` + `REPLY` 两个词 ⇒ 闸门②**也**能抓它。所以分工不是"②够不着"，
  // 而是**顺序**：filter.js 里闸门①在前，整条只剩标记时先按"哨兵"丢弃、日志语义更准；
  // 剥剩的正文若仍是英文旁白（如 `Done. NO_REPLY`），才轮到闸门②。两条断言一起钉住这个事实。
  assert.strictEqual(isEnglishNarration('NO_REPLY'), true, '下划线断词 ⇒ NO+REPLY 两词，②够得着');
  assert.strictEqual(stripNoReplyFromMessage('NO_REPLY').empty, true, '但①在前，先按哨兵丢弃');
});

test('闸门②的代价钉死：无 CJK 的两词英文会被丢（已知取舍，非 bug）', () => {
  // 944 条历史出站里无 CJK 的 52 条逐条都是机器文本 ⇒ 该判据在全部历史样本上误伤率为 0。
  // 代价是"good night"这类真英文回整句会被吃 —— 这是 lzt 知情后选的"按证据丢"。
  assert.strictEqual(isMachineOutbound('good night'), true, '两词英文 → 丢（已知代价）');
  assert.strictEqual(isMachineOutbound('ok'), false, '单词不丢');
});
