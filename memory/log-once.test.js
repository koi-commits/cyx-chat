// log-once.test.js — 「只在状态变化时写一行」去重器的回归测试
//
// 为什么这个能真测（而 watch.js 的其它接线只能做源码静态钉）：判据本身被收进了纯模块
// log-once.js，**不 require watch.js**（那个模块一加载就 acquireLock + 起定时器，会把线上
// watch 顶掉）。所以这里跑的是**真代码**，不是抄一份的副本。
//
// 本测试要钉住的**核心性质**不是"重复的键不再放行"（那条一眼可见），而是：
//   ★ **状态变了必须重新放行** —— 一个手工复位的布尔旗标最容易在这里出错（忘了复位就把
//     之后真正的一轮自愈静默吞掉，而"日志安静"与"确实没事"事后分不开）。
//   所以下面专门造"同一段停歇 → 结束 → 新的一轮停歇"这条时间线，断言第二轮**照样写**。
'use strict';

const assert = require('assert');
const { makeLogOnce } = require('./log-once');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log(`  ✅ ${name}`); }
  catch (e) { fail++; console.log(`  ❌ ${name}\n     ${e.message}`); }
}

console.log('\n【log-once.test.js】');

console.log('\n【① 基本语义】');
check('第一次调用放行', () => {
  const l = makeLogOnce();
  assert.strictEqual(l('a'), true);
});
check('同一个键再问多少次都不放行', () => {
  const l = makeLogOnce();
  assert.strictEqual(l('a'), true);
  assert.strictEqual(l('a'), false);
  assert.strictEqual(l('a'), false);
  assert.strictEqual(l('a'), false);
});
check('键变了就放行', () => {
  const l = makeLogOnce();
  l('a');
  assert.strictEqual(l('b'), true);
});
check('A→B→A：回到旧键也算"变了"（键比对，不是"见过没有"）', () => {
  const l = makeLogOnce();
  assert.strictEqual(l('a'), true);
  assert.strictEqual(l('b'), true);
  assert.strictEqual(l('a'), true);
});

console.log('\n【② 空串/哨兵（第一版想把 "未设置" 当成哨兵值，会把空串的第一次调用吞掉）】');
check('空串键的**第一次**调用必须放行', () => {
  const l = makeLogOnce();
  assert.strictEqual(l(''), true);
});
check('空串键的第二次不放行', () => {
  const l = makeLogOnce();
  l('');
  assert.strictEqual(l(''), false);
});
check("键是 'null'/'undefined' 字面量时同样按普通字符串处理", () => {
  const l = makeLogOnce();
  assert.strictEqual(l('null'), true);
  assert.strictEqual(l('undefined'), true);
  assert.strictEqual(l('null'), true);
});

console.log('\n【③ ★ 核心性质：新的一轮状态变化必须重新放行（反静默）】');
check('★ 两轮自愈（hitAt/okAt 都推后）⇒ 第二轮照样写', () => {
  const l = makeLogOnce();
  // 第一轮：-10003 命中于 1000，登录成功于 2000（自愈）
  assert.strictEqual(l('1000|2000'), true, '第一轮该写');
  assert.strictEqual(l('1000|2000'), false, '同一段停歇的每次扫描都该安静');
  // （中间会话又坏又自己好了一次，两个时间戳都推后）
  assert.strictEqual(l('3000|4000'), true, '第二轮该写 —— 忘了复位就把这条吞了');
  assert.strictEqual(l('3000|4000'), false);
});
check('★ 只有 hitAt 推后（新的 -10003，还没恢复）也必须让键变', () => {
  const l = makeLogOnce();
  assert.strictEqual(l('1000|2000'), true);
  assert.strictEqual(l('3000|2000'), true, '键必须**两个时间戳都参与** —— 只放进 hitAt 会漏掉这一档');
});
check('★ 只有 okAt 推后（又成功登录了一次）也必须让键变', () => {
  const l = makeLogOnce();
  assert.strictEqual(l('1000|2000'), true);
  assert.strictEqual(l('1000|4000'), true, '只把 hitAt 放进键、漏掉 okAt 就会静默吞掉这一档');
});

console.log('\n【④ 多实例互不干扰（两个日志点各一个实例）】');
check('两个实例各自计数，A 写不消耗 B 的额度', () => {
  const deadSession = makeLogOnce();
  const signWedge = makeLogOnce();
  assert.strictEqual(deadSession('x'), true);
  assert.strictEqual(signWedge('x'), true, 'B 的第一次必须是放行 —— 共用一个实例就会吞掉');
  assert.strictEqual(deadSession('x'), false);
  assert.strictEqual(signWedge('x'), false);
});

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
if (fail > 0) process.exit(1);
