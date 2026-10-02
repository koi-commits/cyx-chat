// log-once.js — 「只在状态变化时写一行」的去重器（watch.js 两处自愈日志共用同一份）
//
// 为什么需要（2026-09-20）：watch.js 里两支「已自愈，不重启」的分支都**不更新各自的冷却变量**
//   （理由正确 —— 没动作就不该占用冷却额度，见 checkDeadSession 里"先于 lastDeadSessionHandledAt
//   返回"那条注释），于是冷却对它们无效：每 1 分钟的健康检查都会走完整扫描，把**逐字相同的一行**
//   重复打一遍。实测 `logs/watch-run.out.log`：`✅ -10003 命中…已自愈，不重启` 6 行完全一致。
//   而同一份 watch.js 的**健康日志**早就是"仅在状态变化时写"（`if (ok !== lastHealthOk)`）——
//   这两行只是漏了同样的处理，不是新设计。
//
// 为什么键取「判据自己的输入」（时间戳），而**不是**一个手工复位的布尔旗标：
//   旗标一旦在某个 return 分支上忘了复位，就会把**之后真正的自愈**静默吞掉 ——
//   而"日志安静"与"确实没事"在事后是分不开的（本仓同族教训：把"没报警"当成"没问题"）。
//   键比对天然满足"状态变了就再写一行"：新的命中会推后 hitAt、新的一次登录成功会推后 okAt，
//   两者任一变化 ⇒ 键变 ⇒ 重新写；而同一段停歇里这两个值恒定 ⇒ 只写一次。
//
// ⚠️ 为什么做成模块而不是在两处各写三行：**同一个判据存两份就一定漂移**（本仓 09-12 的教训，
//   `dead-session-detect.js` 整个模块就是为这条而收的）。两处各写一份 `if (key !== last)` 看着
//   无害，但真正的行为约定是"**两个时间戳都参与键**"—— 抄漏一个就退化成"新的一轮自愈不再写行"，
//   而那种退化**不报错、只是变安静**。收成一份 + 真单测（见 log-once.test.js）才钉得住。
//
// 用法：
//   const { makeLogOnce } = require('./log-once');
//   const deadSessionHealOnce = makeLogOnce();          // 每个日志点一个独立实例
//   ...
//   if (deadSessionHealOnce(`${r.lastHitAt}|${r.lastOkAt}`)) console.log('……');
//
// 纯状态、无 IO、无副作用。**刻意不 require watch.js**（那个模块一加载就 acquireLock + 起定时器，
// 会把线上 watch 顶掉）—— 所以本模块能被直接单测，与 watch.js 的胶水层不同。
'use strict';

/**
 * 造一个去重器。返回 `(key) => boolean`：该 key 与上次不同 ⇒ 返回 true（调用方据此写日志）；
 * 与上次相同 ⇒ 返回 false。同一个 key 连问多少次都只放行第一次。
 *
 * @returns {(key: string) => boolean}
 */
function makeLogOnce() {
  let last;
  let seen = false;
  return function shouldLog(key) {
    // `seen` 而不是 `last === undefined` 起手：键是模板字符串拼出来的，理论上可能为空串，
    // 用"未设置"当哨兵值会把 `shouldLog('')` 的第一次调用误判成"重复"（第一次就吞掉）。
    if (seen && key === last) return false;
    seen = true;
    last = key;
    return true;
  };
}

module.exports = { makeLogOnce };
