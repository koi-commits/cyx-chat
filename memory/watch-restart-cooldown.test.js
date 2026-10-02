// 守卫测试：`restartLLBot` 的冷却闸门必须**按 reason 分流**（memory/watch.js 的静态不变量）
//
// ── 这条测试钉的是什么事故 ──────────────────────────────────────────────
// 2026-09-19 23:39:18 手动杀掉 llbot 进程，验"watch 能不能把整个没了的 llbot 拉起来"。
//   结果 23:40 / 23:41 两轮**什么都没发生**，QQ 通路一直断着，最后是人工拉起来的。
//
// 真因（当晚绕了远路才找到，见下方"归因教训"）：
//   `restartLLBot` 的**第一行**是
//       if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return;
//   —— 冷却闸门对**所有 reason** 生效，`process-gone` 也不例外。
//   而 23:33:17 一次 `-10003` 重启刚把 lastSignRestart 设成 23:33:17（15 分钟额度，解禁 23:48:17），
//   于是 23:39/23:40/23:41 三次 `restartLLBot('process-gone')` 全被那一行 **无声 return** 吃掉：
//   不写 health.log、不写 stdout、不弹气泡 ⇒ **现场零证据**，事后只能手算冷却窗反推。
//
// 为什么它是判据错配，而不是"冷却调短一点"这么简单：
//   15 分钟这道额度是给「登录反复失败」设计的 —— 那种情况**进程还活着**，重启只是白费力气；
//   而「进程整个不在」是**零服务**：QQ 通路全断，等 15 分钟纯属白等。
//   两条不同的病共用一个闸门，就会出现"最该立刻救的那一种被挡得最死"。
//
// ── 归因教训（写在这里，免得下一个人重走）────────────────────────────
//   当晚先在**调用方**（healthCheck 里 llbotGone 那一段）找了很久：怀疑过 booting 短路、
//   怀疑过 healthCheck 没走到那行、怀疑过 PowerShell 查询超时（实测 5 次 454~505ms，被排除），
//   还专门加了一段诊断打印四个前提。**真因却在被调用方（restartLLBot 第一行）**。
//   判据本身是对的、前提也都算对了 —— 唯独没读调用链的下一层就把"没拉起"记成"判据没命中"。
//
// ── 钉住的不变量 ────────────────────────────────────────────────────
//   ① 旧的**无条件**闸门 `if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return;` 已不存在
//   ② 闸门按 reason 分流：process-gone → PROCESS_GONE_COOLDOWN，其余 → SIGN_CHECK_COOLDOWN
//   ③ PROCESS_GONE_COOLDOWN 严格短于 SIGN_CHECK_COOLDOWN，且 **≥ 一个心跳间隔**
//      （短于一个 tick 就等于每 tick 都拉；单次重启要阻塞 healthCheck 约 63 秒，
//        而 `setInterval(healthCheck, ...)` 的 async 回调长于间隔就会叠起来跑）
//   ④ 被判冷却时**必须留痕**（先 console.log 再 return）—— 无声 return 正是这次查不出原因的直接原因
//   ⑤ 两类重启都要压 `lastSignRestart`（刚拉起/重启的进程若立刻再报 -10003，不该下一 tick 马上又重启）
//
// 用法：node memory/watch-restart-cooldown.test.js
// 纯静态检查（读源码文本），**不 require watch.js** —— 那个模块一被 require 就会
// acquireLock + 起定时器，测试里绝不能碰。

const fs = require('fs');
const path = require('path');

const WATCH = path.join(__dirname, 'watch.js');
let failed = 0;
const ok = (cond, label, extra) => {
  if (cond) console.log(`✅    ${label}`);
  else { failed++; console.log(`❌    ${label}${extra ? ' — ' + extra : ''}`); }
};

// 与 watch-no-auto-quarantine.test.js 同一套：只留"代码行"，丢掉整行注释与行尾注释。
// 刻意不做正经词法分析器 —— 守卫测试的**误报比漏报更坏**（会训练人忽略它）。
function stripComments(src) {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .map((l) => l.replace(/\s\/\/.*$/, ''))   // 要求 `//` 前有空白，避开 https://
    .join('\n');
}

// 用 `const NAME = A * B * C;` 求值（纯数字乘式，本仓的常量都是这个形状）
function constMs(name, src) {
  const m = src.match(new RegExp(`const\\s+${name}\\s*=\\s*([0-9][0-9\\s*]*)\\s*;`));
  if (!m) return null;
  return m[1].split('*').map((s) => Number(s.trim())).reduce((a, b) => a * b, 1);
}

// ── 闸门那一行的**定位**（2026-09-28 修）───────────────────────────────
// 它从前写成 `if (waited < cooldownMs)`；人工那档（manual-requeue）上线后变成
//   `if (!isManual && waited < cooldownMs) {`，
// 而下面 ②④⑤ 三条断言找的都是**旧串** ⇒ 一起变红。那次红**不是代码坏了，是锚点过期**；
// 但也正因为三条一起红，"冷却按 reason 分流"这条不变量在人工那档落地后**一整天没人守**。
// 教训：锚点要写成"容得下合法的形态变化、容不下语义变化"的形状 —— 于是这里拆成两件事：
//   · `GATE_RE`（严）：钉住闸门的**确切形状**，含 bypass 是哪一位。放宽 bypass = 变红。
//   · `gateAt()`（松）：只用来**定位**，好让"先 log 再 return""戳写在闸门之后"这两条
//     与前缀无关地继续成立（前缀本身已被 GATE_RE 钉死，不怕这里松）。
const GATE_RE = /if\s*\(\s*!\s*isManual\s*&&\s*waited\s*<\s*cooldownMs\s*\)/;
function gateAt(src) {
  const m = src.match(/if\s*\([^)]*\bwaited\s*<\s*cooldownMs\b/);
  return m ? m.index : -1;
}

console.log('\n════ restartLLBot 冷却闸门按 reason 分流（静态不变量）════\n');

if (!fs.existsSync(WATCH)) {
  console.log(`❌ 找不到 ${WATCH}`);
  process.exit(1);
}
const raw = fs.readFileSync(WATCH, 'utf8');
const code = stripComments(raw);
console.log(`   watch.js ${raw.length} 字符（去注释后 ${code.length}）\n`);

// ── ① 旧的无条件闸门必须消失（**只看 restartLLBot 函数体内**）────────
// ⚠️ 断言范围必须收窄到函数体内：watch.js 里还有 `checkSignExpiry()` 开头那句
//   `if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return false;` —— 那是个**谓词**，
//   冷却期内直接判"没到期"是有意设计，而且它在 `else if` 链里排在 llbotGone **之后**，不挡拉起。
//   第一版断言写成全文件范围，被它误报（守卫测试的误报比漏报更坏）。
console.log('── ① restartLLBot 里的无条件闸门已拆除 ──');
const fnStart = code.indexOf('async function restartLLBot(');
ok(fnStart > 0, '取到了 restartLLBot 函数');
const fnBody = code.slice(fnStart, fnStart + 2200);
ok(!/Date\.now\(\)\s*-\s*lastSignRestart\s*<\s*SIGN_CHECK_COOLDOWN\s*\)\s*return/.test(fnBody),
  '★ restartLLBot 内不再有 `if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return;`',
  '这一行对所有 reason 生效 —— 它就是 23:40/23:41 两次拉起被无声吃掉的成因');

// ── ② 闸门按 reason 分流 ─────────────────────────────────────────────
console.log('\n── ② 闸门按 reason 分流 ──');
ok(/reason\s*===\s*['"]process-gone['"]/.test(fnBody),
  "函数内认得出 reason === 'process-gone'");
ok(/cooldownMs\s*=\s*isProcessGone\s*\?\s*PROCESS_GONE_COOLDOWN\s*:\s*SIGN_CHECK_COOLDOWN/.test(fnBody),
  '★ 冷却时长按 isProcessGone 二选一',
  'process-gone 走短冷却，其余走 15 分钟');
ok(/lastAt\s*=\s*isProcessGone\s*\?\s*lastProcessGoneRestart\s*:\s*lastSignRestart/.test(fnBody),
  '★ 计时戳也按 isProcessGone 二选一（两条时间线互不干扰）');
ok(/if\s*\([^)]*\bwaited\s*<\s*cooldownMs\b/.test(fnBody), '闸门比较的是 waited < cooldownMs');
// ⚠️ 上面那条**只证明"有个闸门"**。下面两条才钉住"谁能穿过去" —— 这才是人工那档上线后
//   真正需要守的东西：bypass 一旦被放宽到别的 reason，等于给"该立刻救的那一种"又加了一道无声闸门
//   （本次事故的形状就是这么来的）。
ok(GATE_RE.test(fnBody),
  '★ 闸门的确切形状是 `!isManual && waited < cooldownMs`（bypass 只此一位，别处不许再插条件）',
  `实得 fnBody 里找不到 GATE_RE：${GATE_RE}`);
ok(/const\s+isManual\s*=\s*reason\s*===\s*['"]manual-requeue['"]\s*;/.test(fnBody),
  "★ isManual 只认 'manual-requeue'（改成别的 reason / 恒真 ⇒ 冷却对那一档永久失效）");

// ── ③ 两个常量的数值关系 ─────────────────────────────────────────────
console.log('\n── ③ 短冷却的取值约束 ──');
const signCd = constMs('SIGN_CHECK_COOLDOWN', code);
const goneCd = constMs('PROCESS_GONE_COOLDOWN', code);
const tick = constMs('HEALTH_CHECK_MS', code);
ok(goneCd !== null, `PROCESS_GONE_COOLDOWN 已定义（= ${goneCd} ms）`);
ok(signCd !== null && goneCd !== null && goneCd < signCd,
  `★ 短冷却严格小于 sign 冷却（${goneCd} < ${signCd}）`,
  '不小于就还是"进程没了也得等 15 分钟"');
ok(goneCd !== null && tick !== null && goneCd >= tick,
  `★ 短冷却 ≥ 一个心跳间隔（${goneCd} >= ${tick}）`,
  '短于一个 tick = 每 tick 都拉；单次重启要阻塞 healthCheck 约 63 秒，async 回调会叠起来跑');

// ── ④ 被判冷却时必须留痕 ─────────────────────────────────────────────
console.log('\n── ④ 冷却命中要留痕（不许无声 return）──');
{
  const iBranch = gateAt(fnBody);
  const iLog = fnBody.indexOf('跳过拉起', iBranch);
  const iRet = fnBody.indexOf('return;', iBranch);
  ok(iBranch > 0, '取到了冷却分支');
  ok(iLog > iBranch && iRet > iBranch && iLog < iRet,
    '★ 冷却分支里先 console.log 再 return',
    `iBranch=${iBranch} iLog=${iLog} iRet=${iRet}`);
}

// ── ⑤ 两类重启都要压 sign 冷却（防紧跟一次 sign 重启的风暴）──────────
console.log('\n── ⑤ 压冷却戳：两类都压 sign，process-gone 另压自己那条 ──');
ok(/lastSignRestart\s*=\s*Date\.now\(\)/.test(fnBody),
  '重启时仍写 lastSignRestart（闸门之后，即"真的重启了"才写）');
ok(/if\s*\(\s*isProcessGone\s*\)\s*lastProcessGoneRestart\s*=\s*lastSignRestart/.test(fnBody),
  '★ process-gone 额外写 lastProcessGoneRestart');
{
  // 赋值必须在闸门之后 —— 否则"被判冷却"也会占额度，等于把 15 分钟变成永久
  const iGate = gateAt(fnBody);
  const iAssign = fnBody.indexOf('lastSignRestart = Date.now()');
  ok(iGate > 0 && iAssign > iGate, `冷却戳写在闸门之后（iGate=${iGate} < iAssign=${iAssign}）`,
    '写在闸门之前 = 每轮被拒也刷新时间戳 = 永远解不了禁');
}
ok(/let\s+lastProcessGoneRestart\s*=\s*0\s*;/.test(code),
  'lastProcessGoneRestart 初始化为 0（首次进程消失必然立刻拉起）');

console.log(failed === 0 ? '\n—— 全部符合预期 ——\n' : `\n—— ${failed} 项不符 ——\n`);
process.exit(failed === 0 ? 0 : 1);
