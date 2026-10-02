'use strict';
/**
 * watch-distill-trigger.test.js — 「蒸馏触发别空转」的回归测试。
 *
 * 2026-09-19 事故：Clash 某个节点做 TLS 中间人 → distill 的 API 调用间歇性
 * `SELF_SIGNED_CERT_IN_CHAIN` → distill exit 1 → **每 tick 重触发一次**，三分钟跑了 18 次。
 * 机制：② 自然停歇这条判据只看 `idleMins`，不看"这段停歇提炼过没有"。
 *      `idleMins` 只涨不落，而能让循环停下的只有 distill **成功**（code===0 → unDistilled 归零）
 *      ⇒ distill 失败一次，循环就永远停不下来。
 *
 * 约定（与 watch-selfheal.test.js / watch-no-auto-quarantine.test.js 一致）：
 * - **只做源码静态检查，绝不 require watch.js** —— 那个模块一加载就 acquireLock() + 起定时器，
 *   会把线上 watch 顶掉。
 * - 检查前先 `stripComments`。本仓踩过三次的**自指陷阱**：任何"断言 X 不出现"的注释，
 *   只要把 X 写出来就已经让 X 出现了。判据必须落在**去注释后的代码**上。
 * - 这里做到的是"接线还在"这一层：断言三档触发各自的判据都在、且②带上了去重判断。
 *   真正的行为验证要靠线上（改完重启 watch.js，看 health.log/stdout 不再刷屏）。
 */

const fs = require('fs');
const path = require('path');

const WATCH = path.join(__dirname, 'watch.js');
const SRC = fs.readFileSync(WATCH, 'utf8');

/**
 * 去注释 —— **按行**。别改成"逐字符 + 字符串状态机"那种更"精确"的实现：
 * watch.js 里 `replace(/\\'/g, "'")` 这种**正则字面量里的撇号**会被当成字符串开头，
 * 此后整份文件都以为自己在字符串里，注释再也没被剥掉 → 断言把注释里的字当成真代码，报假红。
 * 按行剥天然免疫这一整类问题（`//` 前有空白才算行尾注释，所以 `https://` 也安全）。
 */
function stripComments(src) {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .map((l) => l.replace(/\s\/\/.*$/, ''))
    .join('\n');
}
const CODE = stripComments(SRC);

/** 取某个顶层函数的函数体（按行切到下一个顶层声明，不做花括号配对）。 */
function bodyOf(src, name) {
  const lines = src.split('\n');
  const startRe = new RegExp(`^(async\\s+)?function\\s+${name}\\s*\\(`);
  const s = lines.findIndex((l) => startRe.test(l));
  if (s < 0) return null;
  const nextRe = /^(async\s+)?function\s+\w|^const\s|^let\s|^class\s|^module\.exports/;
  let e = lines.length;
  for (let i = s + 1; i < lines.length; i++) { if (nextRe.test(lines[i])) { e = i; break; } }
  return stripComments(lines.slice(s, e).join('\n'));
}

let failed = 0;
const ok = (cond, label, extra) => {
  if (cond) { console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${extra !== undefined ? '  → ' + JSON.stringify(extra) : ''}`); }
};

const body = bodyOf(CODE, 'checkDistill');

console.log('\n【① 取到判据本体】');
ok(!!body, '取到 checkDistill 函数体');
// 自指陷阱的自检：这句话只存在于 watch.js 的**注释**里。若 stripComments 失效，
// 它就会出现在 CODE 里 —— 那后面所有"断言代码里有 X"的判据都可能被注释喂饱。
ok(!CODE.includes('这段停歇已提炼过'), '自指陷阱自检：只写在注释里的字没进判据（stripComments 真的生效）');

console.log('\n【② 停歇触发必须带「这段停歇提炼过没有」】');
{
  ok(/\bdistilledSince\b/.test(body), '★ checkDistill 里有 distilledSince（这段停歇是否已提炼过）');
  ok(/idleMins\s*>=\s*DISTILL_IDLE_MINUTES\s*&&\s*!distilledSince/.test(body),
    '★ 停歇判据是「够久 **且** 还没提炼过」两个条件同时成立（少任何一半都会空转）',
    (body.match(/idleMins\s*>=[^\n]*/) || ['未匹配'])[0]);
  ok(/distilledSince\s*=[\s\S]{0,200}checkpoint\.lastDistill/.test(body),
    '★ distilledSince 读的是 checkpoint.lastDistill（唯一记录"上次什么时候提炼的"的地方）');
  ok(/new Date\(checkpoint\.lastDistill\)\.getTime\(\)\s*>=\s*lastMsgTime/.test(body),
    '★ 判据是「lastDistill 不早于最后一条消息」（= 这段停歇之后再没提炼过）',
    (body.match(/distilledSince\s*=[\s\S]{0,200}/) || ['未匹配'])[0]);

  // 顺序：先算出 distilledSince 再拿它做条件。反了就是 undefined 参与判断 → 永远 falsy → 又变回空转。
  const iDef = body.indexOf('const distilledSince');
  const iUse = body.indexOf('!distilledSince');
  ok(iDef > 0 && iUse > iDef, '★ distilledSince 先定义后使用（顺序反了就是 undefined 参与判断，等于没修）', { iDef, iUse });
}

console.log('\n【③ lastDistill 必须在触发点就写下去（否则②无从判断）】');
{
  ok(/checkpoint\.lastDistill\s*=\s*new Date\(\)\.toISOString\(\)/.test(body),
    '★ 触发时写 lastDistill —— 刻意写在 distill **启动前**：失败也算"这段停歇已提炼过"，不会被立刻重试');
  const iWrite = body.indexOf('checkpoint.lastDistill = new Date().toISOString()');
  const iSpawn = body.indexOf('spawn(');
  ok(iWrite > 0 && iSpawn > iWrite, '★ 写 lastDistill 在 spawn distill **之前**', { iWrite, iSpawn });
}

console.log('\n【④ 另外两档触发不能被这次改动带走（它们才是失败后的兜底）】');
{
  ok(/unDistilled\s*>=\s*DISTILL_MAX_EXCHANGES/.test(body),
    '★ ① 轮数兜底还在（对话继续时会靠它触发）');
  ok(/gapHours\s*>=\s*DISTILL_MAX_GAP_HOURS/.test(body),
    '★ ③ 时间天花板还在（②被跳过时，靠它保证最长间隔内一定提炼一次）');
  ok(/reason\s*=\s*`停歇 \$\{Math\.round\(idleMins\)\} 分钟`/.test(body),
    '② 的 reason 文案未变（health.log 里按这个字符串认档）');
}

console.log('\n【⑤ 失败必须退避：不许每 tick 重拉（2026-09-19 补）】');
{
  // ① 轮数那条（unDistilled ≥ 50）原先**无条件**成立，而能让循环停下的只有 distill 成功
  //   ⇒ 一失败就每 tick 拉一次。② 那条早就有 distilledSince 挡着，① 没有 —— 这条测试钉的就是它。
  ok(!!bodyOf(CODE, 'distillBackingOff'), '取到 distillBackingOff（退避闸门）');
  ok(/distillBackingOff\(\)/.test(body), '★ checkDistill 接上了退避闸门');
  {
    const iGate = body.indexOf('distillBackingOff()');
    const iLog = body.indexOf('触发记忆提炼');
    ok(iGate > 0 && iLog > iGate, '★ 闸门在触发日志之前（先判退避再动手）', { iGate, iLog });
  }
  ok(/DISTILL_BACKOFF_BASE_MS/.test(CODE) && /DISTILL_BACKOFF_MAX_MS/.test(CODE),
    '退避常量（基数 / 封顶）已定义');

  const failBody = bodyOf(CODE, 'noteDistillFailure');
  ok(!!failBody, '取到 noteDistillFailure（失败时算退避点）');
  ok(/distillFailStreak/.test(failBody),
    '★ 失败次数记在 checkpoint（watch 自己被重启也不该立刻重试）');
  ok(/Math\.pow\(2,\s*streak\s*-\s*1\)/.test(failBody) && /Math\.min\(/.test(failBody),
    '★ 退避指数增长且有封顶（2→4→8…封顶 30 分钟）');
  ok(/nextDistillAt/.test(failBody), '★ 写 nextDistillAt（退避点）');
  ok(/checkpoint\.distillFailStreak = 0/.test(CODE) && /checkpoint\.nextDistillAt = null/.test(CODE),
    '★ 成功时清空 streak / nextDistillAt（不清就是成功后仍被退避卡住）');
  {
    // 匹配**整条调用语句**：只写 `noteDistillFailure(code)` 会把函数定义 `function noteDistillFailure(code)` 也数进去
    const calls = (CODE.match(/if \(code !== 0\) noteDistillFailure\(code\);/g) || []).length;
    ok(calls === 2, '★ 两个 spawn 点（提炼 / 启动追炼）的 exit 处理器都接了失败记账', { calls });
  }
}

console.log('\n【⑥ 判活：本进程子进程句柄优先，PID 文件退为跨进程兜底（2026-09-19 补）】');
{
  // 当晚实测：22:57:51 拉起 distill 43680 → 5 秒后启动检查判"进程已不在"→ 复位 → 又拉起 29572，
  //   两个并排写同一批文件。PID 文件说谎的两个途径：后写的覆盖先写的（实证文件内容是 29572
  //   而 43680 也活着）、任一方退出都会 unlink 它（releasePid 已改为只删自己的）。
  const liveBody = bodyOf(CODE, 'isDistillRunning');
  ok(!!liveBody, '取到 isDistillRunning');
  ok(/distillChild/.test(liveBody) && /exitCode === null/.test(liveBody),
    '★ 先看本进程亲手 spawn 的句柄（PID 文件是固定名，随时可能说谎）');
  ok(/isDistillRunningByPid/.test(liveBody),
    'PID 文件仍是兜底（watch 重启后没有句柄可用，只能靠它）');
  {
    const assigns = (CODE.match(/distillChild = child;/g) || []).length;
    ok(assigns === 2, '★ 两个 spawn 点都存了句柄（漏一处即那条路径退回只看 PID 文件）', { assigns });
  }

  const startBody = bodyOf(CODE, 'checkDistillOnStartup');
  ok(!!startBody, '取到 checkDistillOnStartup');
  ok(/DISTILL_LIVENESS_GRACE_MS/.test(startBody), '★ 启动检查有"刚触发过就先别复位"的宽限');
  {
    const iGrace = startBody.indexOf('DISTILL_LIVENESS_GRACE_MS');
    const iReset = startBody.indexOf('进程已不在，重置');
    ok(iGrace > 0 && iReset > iGrace,
      '★ 宽限判据在「复位标记」**之前** —— 复位的直接后果就是下一个 tick 再拉一个', { iGrace, iReset });
  }
  // 反向：真死的兜底不能被宽限吃掉（宽限只推迟一轮，下一轮仍须能复位）
  ok(/checkpoint\.distilling = false/.test(startBody), '真死路径仍会复位标记（宽限不是"永不复位"）');
}

console.log(`\n${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 项失败`}  (watch-distill-trigger)\n`);
process.exit(failed === 0 ? 0 : 1);
