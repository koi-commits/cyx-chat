'use strict';
// 绑定判据的回归测试 —— 纯本地，**不发任何网络请求**（fetch 全注入假的），不碰 token 文件。
// 用法（在 cyx-chat/ 下）：node memory/token-binding.test.js
//
// 这个判据最怕两件事，两件都在这里钉住：
//   ① 把「问不到」说成「没绑」—— 断网/Clash 没开时乱喊，它自己就成了新的假警报源（09-12 的教训：
//      假绿和假红一样能让人半夜爬起来）。
//   ② 把「没绑」说成「正常」—— 那就是这次事故本身：坏了 5 天，四套监控没一个响。
const assert = require('assert');
const { judgeBinding, checkTokenBinding, nextAskAt } = require('./token-binding');

const CYX = 3981196346;
let pass = 0;

function eq(name, actual, expected) {
  assert.strictEqual(actual, expected, `${name}: 期望 ${expected}，实际 ${actual}`);
  console.log(`  ✅ ${name} → ${expected}`);
  pass++;
}

// ── ① 纯判据：服务端响应 → 六档状态 ────────────────────────────────
console.log('【判据 judgeBinding】');
eq('绑了 cyx', judgeBinding({ allowed_uins: [CYX] }, CYX).state, 'bound');
eq('绑了 cyx + 别的号（多号共存也正常）', judgeBinding({ allowed_uins: [111, CYX, 222] }, CYX).state, 'bound');
eq('字符串形式的 uin 也认', judgeBinding({ allowed_uins: ['3981196346'] }, CYX).state, 'bound');
eq('空数组 = 本次事故本体', judgeBinding({ allowed_uins: [] }, CYX).state, 'empty');
eq('列表非空但没有 cyx', judgeBinding({ allowed_uins: [2677900455] }, CYX).state, 'other');
eq('没有 allowed_uins 字段', judgeBinding({ groups: [] }, CYX).state, 'unknown');
eq('allowed_uins 不是数组', judgeBinding({ allowed_uins: 'x' }, CYX).state, 'unknown');
eq('响应是 null', judgeBinding(null, CYX).state, 'unknown');
eq('响应是 undefined', judgeBinding(undefined, CYX).state, 'unknown');

// 「其他号」这一档必须把真实列表原样说出来 —— 排障时要一眼看出"这 token 是给谁的"。
const other = judgeBinding({ allowed_uins: [2677900455, 111] }, CYX);
assert.ok(other.detail.includes('2677900455'), 'other 档的 detail 应含实际 uin 列表');
console.log(`  ✅ other 档 detail 带出真实列表: ${other.detail}`);

// ── ② 端到端：文件 + HTTP 状态码 → 状态（假 fetch） ─────────────────
console.log('\n【取数 checkTokenBinding（假 fetch）】');

const tmpTok = __dirname + '/.tmp-binding-test-token';
const fs = require('fs');

// 假响应工厂：只实现本模块用到的那三样
const fakeRes = (status, body) => ({
  status, ok: status >= 200 && status < 300,
  json: async () => { if (body === undefined) throw new SyntaxError('bad json'); return body; },
});
const fakeFetch = (status, body) => async () => fakeRes(status, body);

(async () => {
  fs.writeFileSync(tmpTok, 'eyJfake.token.notarealcredential\n');
  const opts = { tokenPath: tmpTok, expectedUin: CYX, timeoutMs: 500 };

  eq('200 + 空列表', (await checkTokenBinding({ ...opts, fetchImpl: fakeFetch(200, { allowed_uins: [] }) })).state, 'empty');
  eq('200 + 绑了 cyx', (await checkTokenBinding({ ...opts, fetchImpl: fakeFetch(200, { allowed_uins: [CYX] }) })).state, 'bound');
  eq('401（token 被吊销）', (await checkTokenBinding({ ...opts, fetchImpl: fakeFetch(401, {}) })).state, 'token-invalid');
  eq('403（token 被吊销）', (await checkTokenBinding({ ...opts, fetchImpl: fakeFetch(403, {}) })).state, 'token-invalid');
  eq('500 → 未知，不当故障', (await checkTokenBinding({ ...opts, fetchImpl: fakeFetch(500, {}) })).state, 'unknown');
  eq('200 但不是 JSON → 未知', (await checkTokenBinding({ ...opts, fetchImpl: fakeFetch(200, undefined) })).state, 'unknown');

  // ① 的核心：网络层抛异常（断网 / Clash 没开 / DNS 失败 / 超时）必须归到 unknown。
  const boom = async () => { const e = new Error('fetch failed'); e.name = 'TypeError'; e.cause = { code: 'ENOTFOUND' }; throw e; };
  const netFail = await checkTokenBinding({ ...opts, fetchImpl: boom });
  eq('网络异常 → 未知（绝不许喊人）', netFail.state, 'unknown');
  assert.ok(netFail.detail.includes('ENOTFOUND'), 'unknown 档应带出底层错误码');
  console.log(`  ✅ unknown 档 detail 带出底层错误: ${netFail.detail}`);

  // 文件不在 / 是空的 —— 这也是"要人动手"，不能静默
  eq('token 文件不存在', (await checkTokenBinding({ tokenPath: tmpTok + '.nope', expectedUin: CYX })).state, 'no-token');
  fs.writeFileSync(tmpTok, '   \n');
  eq('token 文件是空的', (await checkTokenBinding({ ...opts, fetchImpl: fakeFetch(200, { allowed_uins: [CYX] }) })).state, 'no-token');
  fs.unlinkSync(tmpTok);

  // ── ③ 不许 throw：调用方是 watch.js 的健康检查循环，抛出去会把整轮体检带崩 ──
  console.log('\n【健壮性】');
  const neverThrows = async () => { const e = new Error('x'); e.cause = null; throw e; };
  await checkTokenBinding({ ...opts, fetchImpl: neverThrows }).then(() => {
    console.log('  ✅ 底层抛异常时也不 throw，返回状态对象'); pass++;
  });
  await checkTokenBinding({ tokenPath: 'D:/definitely/not/here', expectedUin: CYX }).then(() => {
    console.log('  ✅ 路径非法时也不 throw'); pass++;
  });

  // ── ④ 重问策略：unknown 不许占掉整点额度 ─────────────────────────────
  // 这条是 2026-09-15 冷启动实测踩出来的：额度在发请求前扣，开机那一刻网络还没起来 →
  // 问出来只能是 unknown，而那一枪已经把一小时用光 → 守卫在你双击完 start.bat 最需要它的时候沉默一小时。
  console.log('\n【重问策略 nextAskAt】');
  const T = 1_700_000_000_000;
  const HOUR = 60 * 60 * 1000;
  const MIN5 = 5 * 60 * 1000;

  eq('bound → 一小时后再问', nextAskAt(T, 'bound') - T, HOUR);
  eq('empty（真故障）→ 也是一小时后，不刷屏', nextAskAt(T, 'empty') - T, HOUR);
  eq('other → 一小时后', nextAskAt(T, 'other') - T, HOUR);
  eq('token-invalid → 一小时后', nextAskAt(T, 'token-invalid') - T, HOUR);
  eq('no-token → 一小时后', nextAskAt(T, 'no-token') - T, HOUR);
  eq('unknown（开机网络没起来）→ 只退 5 分钟，不占整点额度', nextAskAt(T, 'unknown') - T, MIN5);

  assert.ok(
    nextAskAt(T, 'unknown') - T < nextAskAt(T, 'bound') - T,
    'unknown 的重问间隔必须短于正常档 —— 否则冷启动那一枪落空后，守卫会瞎整整一小时'
  );
  console.log('  ✅ unknown 的重问间隔确实短于正常档（冷启动不会瞎一小时）'); pass++;

  // 时刻必须是"从 now 起算"，不能是"距上次"。写反过一次，故钉住：
  assert.ok(nextAskAt(T, 'bound') > T, 'nextAskAt 必须返回未来时刻，不能返回过去/距上次的差值');
  console.log('  ✅ nextAskAt 返回的是未来时刻（不是距上次的差值）'); pass++;

  console.log(`\n════ 全部通过（${pass} 项）════`);
})().catch(e => { console.error('\n❌ 失败:', e.message); process.exit(1); });
