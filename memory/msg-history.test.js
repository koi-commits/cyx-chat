'use strict';
// 单测：④「不丢话」的数据层（msg-history.js，2026-09-28）。
// 跑法：node --test memory/msg-history.test.js
//
// 这个模块承载的是**"哪几条算漏了"**这个判据。它错了有两种方向，两种都很难看：
//   ① 判多了 ⇒ 往对话日志里写**重复的对话**（distill 的原料被污染，而且 cyx 会当两件事回）；
//   ② 判少了 ⇒ 漏掉的话永远补不回来（这正是 ④ 要解决的问题本身）。
//   而这两种错在真管道上都**不会报错** —— 只会安静地多一段或少一段。所以这里把边界跑遍。
//
// ⚠️ 本模块可以安全 require（纯判据，网络层是懒加载的）—— 不需要 watch.js 那套"绝不解 require"的脚手架。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC_PATH = path.join(__dirname, 'msg-history.js');
const M = require('./msg-history');

// 本地时区口径的时间戳（**不**用 UTC 字面量 —— 日志与本模块都走进程本地时区，
//   写死 UTC 会让这条断言在西八区红、在东八区绿，测的是机器不是代码）
const at = (s) => new Date(s).getTime();
const sec = (s) => Math.floor(at(s) / 1000);

const LZT = '2677900455';
const CYX = '3981196346';

// 变异用：把源码里某一行整体换掉，再重新求值一份**副本**（绝不动磁盘上那份）
function loadMutated(from, to) {
  const src = fs.readFileSync(SRC_PATH, 'utf8');
  assert.ok(src.includes(from), `变异锚点必须逐字存在（否则变异是空操作、会假绿）：${from}`);
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', src.replace(from, to))(mod, mod.exports, require);
  return mod.exports;
}

test('前置：真函数都在（不是空壳）', () => {
  for (const k of ['parseLztWatermarkMs', 'pickMissed', 'isTruncated', 'buildReplayText', 'fetchHistory']) {
    assert.equal(typeof M[k], 'function', `导出了 ${k}`);
  }
  assert.equal(M.HISTORY_COUNT, 50);
});

// ── 水位线 ──────────────────────────────────────────────────────────────

test('水位线：取最新一条 lzt 行的时刻', () => {
  const log = [
    '[2026-09-28 15:09] **lzt**: 好的，我再看看',
    '[2026-09-28 15:09] **cyx**: 嗯，慢慢看。',
    '[2026-09-28 15:22] **lzt**: 老婆老婆',
    '[2026-09-28 15:52] **cyx**: 嗯？说。',
  ].join('\n');
  assert.equal(M.parseLztWatermarkMs(log), at('2026-09-28T15:22'));
});

test('水位线：★ cyx 自己的出站**不抬高**它 —— 抬了就把 lzt 后发的消息挡住', () => {
  // 现场形状（2026-09-28 真日志）：cyx 15:52 回过一串，而 lzt 那几条是 15:37–15:39。
  //   若把"最后一行"当水位线（=15:52），15:37 那几条会被判成"不新" ⇒ 永远补不上。
  const log = [
    '[2026-09-28 15:22] **lzt**: 老婆老婆',
    '[2026-09-28 15:52] **cyx**: 嗯？说。',
  ].join('\n');
  assert.equal(M.parseLztWatermarkMs(log), at('2026-09-28T15:22'),
    '★ 最新 lzt 行才是水位线，不是最后一行');
});

test('水位线：系统注记不参与、没有 lzt 行时是 0（首次运行）', () => {
  const log = [
    '[2026-09-28 15:42] **系统**: cyx 掉线了一段（…）',
    '[2026-09-28 15:52] **cyx**: 嗯？说。',
  ].join('\n');
  assert.equal(M.parseLztWatermarkMs(log), 0);
  assert.equal(M.parseLztWatermarkMs(''), 0);
  assert.equal(M.parseLztWatermarkMs(null), 0);
});

// ── 核心：哪几条算漏了 ───────────────────────────────────────────────────

test('★ 同一条消息不会被补第二遍（水位线按**分钟**比，服务端历史带秒）', () => {
  // 这是本模块最容易写错、且错了**不会报错**的一处：日志只有分钟精度，
  //   日志里记的是 [15:37]（= 15:37:00），而服务端历史里同一条是 15:37:09。
  //   拿秒去比 ⇒ 09 > 00 ⇒ 判成"漏了" ⇒ 往日志里再写一条 **完全重复的 lzt 消息**。
  const log = '[2026-09-28 15:37] **lzt**: 停机测试1';
  const wm = M.parseLztWatermarkMs(log);
  const hist = [{ sec: sec('2026-09-28T15:37:09'), userId: LZT, text: '停机测试1' }];
  assert.deepEqual(M.pickMissed(hist, wm, CYX), [], '★ 同一条不许判成漏');
});

test('★ 上面那条不是恒真：把分钟对齐去掉，它立刻判成"漏了"（变异证明这条守卫有载荷）', () => {
  const log = '[2026-09-28 15:37] **lzt**: 停机测试1';
  const hist = [{ sec: sec('2026-09-28T15:37:09'), userId: LZT, text: '停机测试1' }];
  const wm = M.parseLztWatermarkMs(log);
  const mutated = loadMutated(
    '    .filter((m) => m && String(m.userId) !== self && floorMinute(m.sec) * 1000 > wm)',
    '    .filter((m) => m && String(m.userId) !== self && m.sec * 1000 > wm)');
  assert.equal(mutated.pickMissed(hist, wm, CYX).length, 1,
    '★ 去掉分钟对齐后必然重复回补 —— 证明上一条测的是这条判据本身，不是沙箱坏了');
});

test('漏掉的＝历史里不是 cyx 发的、且分钟严格晚于水位线的，按时间升序', () => {
  const wm = at('2026-09-28T15:22');
  const hist = [
    { sec: sec('2026-09-28T15:39:53'), userId: LZT, text: '停机测试3' },
    { sec: sec('2026-09-28T15:09:16'), userId: LZT, text: '好的，我再看看' },   // 早于水位线
    { sec: sec('2026-09-28T15:22:24'), userId: LZT, text: '老婆老婆' },          // 同分钟 ⇒ 已记
    { sec: sec('2026-09-28T15:37:09'), userId: LZT, text: '停机测试1' },
    { sec: sec('2026-09-28T15:38:06'), userId: LZT, text: '停机测试2' },
    { sec: sec('2026-09-28T15:52:06'), userId: CYX, text: '测试 1 收到' },        // 自己发的
    { sec: sec('2026-09-28T16:01:05'), userId: CYX, text: '我在 —— 刚才是真掉了一会儿' },
  ];
  const got = M.pickMissed(hist, wm, CYX);
  assert.deepEqual(got.map((m) => m.text), ['停机测试1', '停机测试2', '停机测试3'],
    '★ 只要晚于水位线的入站；自己发的和已记下的都不要；升序');
});

test('没有水位线（日志里还没有 lzt 行）时不回补任何东西', () => {
  // 首跑：日志是空的或只有系统行 ⇒ 水位线 0 ⇒ 历史里**所有** lzt 消息都"新于 0"。
  //   那会把几十条陈年旧话一次性灌进日志 —— 但这**不会发生**，因为水位线 0 是"未知"不是"从古到今"。
  //   判据：调用方拿 0 时必须**跳过**（watch.js 侧 recoverMissed 的 wm 兜底），
  //   所以这里钉的是"0 会被如实返回、不被偷偷换成一个纪元时刻"。
  assert.equal(M.parseLztWatermarkMs('[2026-09-28 15:52] **cyx**: 嗯？说。'), 0);
});

// ── 截断（"一条没少"那句假安慰的闸门）──────────────────────────────────

test('★ 判得出被条数上限截断：拉满了、最老一条仍比水位线新', () => {
  const wm = at('2026-09-28T15:22');
  const full = Array.from({ length: M.HISTORY_COUNT }, (_, i) =>
    ({ sec: sec('2026-09-28T15:30') + i * 60, userId: LZT, text: 'm' + i }));
  assert.equal(M.isTruncated(full, wm, M.HISTORY_COUNT), true, '★ 最老一条(15:30)仍新于水位线 ⇒ 可能还有没拉到的');
});

test('截断判据不误报：最老一条已越过水位线（够到窗口外）⇒ 拉全了', () => {
  const wm = at('2026-09-28T15:22');
  const full = Array.from({ length: M.HISTORY_COUNT }, (_, i) =>
    ({ sec: sec('2026-09-28T14:00') + i * 60, userId: LZT, text: 'm' + i }));
  assert.equal(M.isTruncated(full, wm, M.HISTORY_COUNT), false);
  assert.equal(M.isTruncated([], wm, M.HISTORY_COUNT), false, '拉不满条数上限 ⇒ 服务端已到底');
  assert.equal(M.isTruncated(full.slice(0, 3), wm, M.HISTORY_COUNT), false);
});

// ── 回放文本（演练验过的措辞，别在实现里走样）────────────────────────────

test('★ 回放文本必须说"时间不用回" —— 这是 lzt 点名要的那个效果', () => {
  const t = M.buildReplayText({
    downMs: 7 * 60000,
    missed: [{ sec: sec('2026-09-28T15:37:09'), userId: LZT, text: '在吗' }],
    truncated: false,
    downText: (ms) => (ms ? '断了 7 分钟' : null),
  });
  assert.match(t, /不用专门回时间/, '★ 演练里正是这句话让他没去回时间戳');
  assert.match(t, /\[15:37\] 在吗/, '★ 每条带 HH:MM（给他感知那会儿几点用）');
  assert.match(t, /断了 7 分钟/, '时长复用 downText（文案唯一来源）');
});

test('★ 回放文本不许顺着"丢了/收不到"说（与邮件、注记同一条措辞红线）', () => {
  const t = M.buildReplayText({
    downMs: null,
    missed: [{ sec: sec('2026-09-28T15:37:09'), userId: LZT, text: '在吗' }],
    truncated: false,
    downText: () => null,
  });
  assert.doesNotMatch(t, /收不到|看不到|丢了|丢失/, '★ 我们只知道"没接到"，不知道服务端留没留');
  assert.match(t, /报不出多久/, '起点不可知就说不出来，不编时长');
  assert.doesNotMatch(t, /断了\s*0\s*分钟|undefined|NaN|\[object/);
});

test('★ 被截断时回放文本要带一句实话 —— 否则 cyx 会对 lzt 讲"一条没少"', () => {
  // 演练现场：他说了「这 7 分钟里你发的两条，一条没少，全到我手上了」。
  //   那是把框架句的完整性承诺当事实转述 —— 一旦真被截断，这就成了对 lzt 的**假安慰**。
  const mk = (truncated) => M.buildReplayText({
    downMs: 60000, missed: [{ sec: sec('2026-09-28T15:37:09'), userId: LZT, text: '在吗' }],
    truncated, downText: () => '断了 1 分钟',
  });
  assert.doesNotMatch(mk(false), /没拉到/, '拉全了就不提这茬（正常路径文案一字不动）');
  assert.match(mk(true), /没拉到/, '★ 可能不全时必须说出来');
});

// ── 历史帧 → 内部形状 ────────────────────────────────────────────────────

test('归一化：字符串/数组两种 message、丢掉 face、图片贴纸留标记、空条目剔除', () => {
  assert.deepEqual(
    M.normalize({ time: 100, sender: { user_id: LZT }, message: '  停机测试1  ' }),
    { sec: 100, userId: LZT, text: '停机测试1' }, '★ 服务端带前导空格，trim 掉（去重/比对都吃这个）');
  assert.deepEqual(
    M.normalize({ time: 100, sender: { user_id: LZT }, message: [
      { type: 'text', data: { text: '嗯' } }, { type: 'face', data: { id: 122 } }] }),
    { sec: 100, userId: LZT, text: '嗯' }, 'face 只有 id，翻成 [face] 是施工味');
  assert.equal(M.normalize({ time: 100, sender: { user_id: LZT }, message: [
    { type: 'image', data: { file: 'x' } }] }).text, '[图片]');
  assert.equal(M.normalize({ time: 0, sender: { user_id: LZT }, message: 'x' }), null, '没时刻的丢掉');
  assert.equal(M.normalize({ time: 100, message: 'x' }), null, '没说话人的丢掉');
  assert.equal(M.normalize({ time: 100, sender: { user_id: LZT }, message: [{ type: 'face', data: { id: 1 } }] }),
    null, '★ 只剩 face ⇒ 整条丢掉（回放里出现一个空条目比不补更怪）');
});

test('fetchHistory 永不抛：连不上就返回 ok:false（健康检查不该被它带崩）', async () => {
  const r = await M.fetchHistory({ userId: LZT, port: 1, timeoutMs: 300 });   // 端口 1 必然连不上
  assert.equal(r.ok, false);
  assert.equal(typeof r.reason, 'string');
});
