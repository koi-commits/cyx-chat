// 守卫测试：watch.js **永不**自动隔离登录会话文件（memory/watch.js 的静态不变量）
//
// ── 为什么需要这条测试 ────────────────────────────────────────────────
// 需求本体（lzt 2026-09-19）："LLBot 每次失效后都能被 watch 拉起，就像 9 月 1 号之前那样，
//   每次重启都不需要扫码。"
//
// 第一性原理：免扫码的**唯一**凭据是 llbot data 目录里的 `qq-session-<uin>.json`。
//   而 09-10 引入的 `quarantineSession()` 会把它 rename 成 `.dead-<日期>` —— **单向、不可逆**，
//   改完 quick-login 没了源，除了人工扫码没有第二条路。
//
// 触发它的判据是日志里的 `retCode=-10003`，而 -10003 **有歧义**：它同时是
//   (a) 会话真被服务端作废，和
//   (b) 签名没签上（sign 通路坏 → LLBot 把 403 静默降级成空 sign token）→ 包被 QQ 拒
//   两件事的同一个回码。读日志的判据**原理上无法区分**这两者。
//
// 代价完全不对称：判错一次 = 毁掉一份完好会话 = 一次人工扫码；判对一次 = 什么也没多得到
//   （会话真死时 quick-login 本就无源可用，扫码是唯一出路）。
//   → 2026-09-19 判定：这件事收益为零、风险毁灭性，**取消自动隔离**。
//
// 实证：09-12~09-17 六天内连积 5 个 .dead（bdef2bfc 下 09-13/09-14/09-15/09-16/09-17），
//   逐个反解 savedAt/guid 确认，**每一个里面都是一份真登录成功过的会话** ——
//   这就是"每次重启都要扫码"的机械成因。
//
// ── 本测试钉住的三条不变量 ────────────────────────────────────────────
//   ① watch.js 的**代码**里不出现 quarantineSession（注释里可以提，作为史实记录）
//   ② watch.js 不再产出 `dead-session` 这个 reason（改名时代的分支），
//     而是产出 `dead-session-suspect`（会话保留）
//   ③ 卡死兜底 checkSessionStuck 仍在，且仍以 SESSION_STUCK_MS 为阈值 ——
//     取消自动隔离**必须**配套兜底，否则真死会话会无声地烂在那里
//
// 用法：node memory/watch-no-auto-quarantine.test.js
// 这是纯静态检查（读源码文本），不 require watch.js —— 那个模块一被 require 就会
// acquireLock + 起定时器，测试里绝不能碰。

const fs = require('fs');
const path = require('path');

const WATCH = path.join(__dirname, 'watch.js');
let failed = 0;
const ok = (cond, label, extra) => {
  if (cond) console.log(`✅    ${label}`);
  else { failed++; console.log(`❌    ${label}${extra ? ' — ' + extra : ''}`); }
};

// 只保留"代码行"：丢掉整行注释，再去掉行尾注释。
//
// ⚠️ 这里**刻意不写一个正经的 JS 词法分析器**。第一版就是那么干的（逐字符跟踪
//   //、/* */、字符串三态），结果自己有个洞：注释里的一个撇号会把状态机推进"字符串"态，
//   于是后面几行的 `//` 不再被当成注释 → 注释正文残留进"代码" → 误报 quarantineSession。
//   守卫测试的误报比漏报更坏——它会训练人忽略这条测试。
//   所以改用行级判断：简单、无状态、可一眼验证。代价是极少数情况会多删一点（比如
//   字符串里带 " // " 的行），而本测试的断言绝大多数是"**不许出现**"，
//   多删只会让断言更宽松——已知且可接受，换来了"不会再自己骗自己"。
function stripComments(src) {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .map((l) => l.replace(/\s\/\/.*$/, ''))   // 行尾注释；要求 `//` 前有空白，避开 https://
    .join('\n');
}

console.log('\n════ watch.js 永不自动隔离会话文件（静态不变量）════\n');

if (!fs.existsSync(WATCH)) {
  console.log(`❌ 找不到 ${WATCH}`);
  process.exit(1);
}
const raw = fs.readFileSync(WATCH, 'utf8');
const code = stripComments(raw);

console.log(`   watch.js ${raw.length} 字符（去注释后 ${code.length}）\n`);

// ── ① 代码里不许出现 quarantineSession ──────────────────────────────
console.log('── ① 代码里没有 quarantineSession ──');
ok(!/quarantineSession/.test(code),
  'watch.js 去注释后不含 quarantineSession',
  '自动隔离又回来了 —— 这正是 09-12~09-17 连积 5 个 .dead 的成因');
ok(!/require\(['"]\.\/dead-session-detect['"]\)[\s\S]{0,400}?quarantineSession/.test(code),
  'require 的解构里也没把它引进来',
  '只要它被 import 进来，下一个人就可能顺手调一下');

// 反向确认：这个函数在模块里**还在**（给人工脚本用），只是 watch 不用了
const detect = fs.readFileSync(path.join(__dirname, 'dead-session-detect.js'), 'utf8');
ok(/function\s+quarantineSession/.test(stripComments(detect)),
  'dead-session-detect.js 仍导出 quarantineSession（人工脚本要用）');

// ── ② 不再产出 dead-session（改名时代的 reason）────────────────────
console.log('\n── ② reason 契约：dead-session-suspect（会话保留）──');
ok(/dead-session-suspect/.test(code),
  'watch.js 产出 dead-session-suspect');
// `reason === 'dead-session'` 这种精确比较不该再出现；'dead-session-suspect' 不匹配这个正则
ok(!/reason\s*===\s*['"]dead-session['"]/.test(code),
  "没有代码再精确比较 reason === 'dead-session'",
  '旧分支会去喊"需手动扫码"，而文件其实还在 —— 把人误导去扫一次不需要的码');
ok(!/isDeadSession/.test(code),
  '旧变量 isDeadSession 已彻底移除',
  '它已无定义，留一处引用就是运行时 ReferenceError');

// ── ③ 卡死兜底必须在（取消自动隔离的配套）──────────────────────────
console.log('\n── ③ 卡死兜底仍在（取消隔离的配套条件）──');
ok(/function\s+checkSessionStuck/.test(code), 'checkSessionStuck 函数在');
ok(/SESSION_STUCK_MS\s*=\s*\d+\s*\*\s*60\s*\*\s*1000/.test(code),
  'SESSION_STUCK_MS 以"分钟 × 60 × 1000"定义（阈值可读）');
ok(/checkSessionStuck\(loginKey\)/.test(code), 'checkSessionStuck 挂进了健康检查（实参 loginKey）');

// 兜底必须也**不改名** —— 09-11 被顶号那条教训：session 文件本身可能还有救
const stuckBody = code.slice(
  code.indexOf('function checkSessionStuck'),
  code.indexOf('function checkSessionStuck') + 4000,
);
ok(stuckBody.length > 100, '取到了 checkSessionStuck 函数体');
ok(!/quarantineSession|renameSync/.test(stuckBody),
  '兜底里也没有改名/删除动作（只喊人，判断权交回人手里）');

// 清零的三个正当理由必须都在（少一个就会误判）
ok(/loginKey === 'green'/.test(stuckBody), "清零条件含「已登录」");
ok(/hasSession/.test(stuckBody), "清零条件含「有没有会话文件」");
ok(/net\.netErr/.test(stuckBody), "清零条件含「sign 是否有网络错误」");

// ── ④ 结构性确认：改名只可能发生在人工脚本里 ────────────────────────
console.log('\n── ④ 唯一改名入口是人工脚本 ──');
const manual = path.join(__dirname, '..', '.scratch', 'quarantine-session.js');
ok(fs.existsSync(manual), '.scratch/quarantine-session.js 存在（人工确认后手动执行）');

// ── ⑤ 陈旧 -10003 不许拿旧账重启（2026-09-19 实测补）──────────────
// 当晚现场：watch 起来读到 22:54:37 那条 -10003（当时会话确实是坏的），却不知道 22:55:49
//   已扫码登录成功、22:57:5x 免扫码恢复也成功 —— 于是把刚恢复好的 LLBot 又重启了一次。
// 判据必须落在 checkDeadSession 里，且**先于**冷却戳返回：没动作就不该吃掉 15 分钟冷却额度，
//   否则紧接着来的真死会话会因为"15 分钟内处理过"被静默吞掉。
console.log('\n── ⑤ -10003 命中之后若已登录成功，不拿旧账重启 ──');
const deadBody = code.slice(
  code.indexOf('function checkDeadSession'),
  code.indexOf('function checkDeadSession') + 6000,
);
ok(deadBody.length > 100, '取到了 checkDeadSession 函数体');
ok(/r\.lastOkAt\s*>\s*r\.lastHitAt/.test(deadBody),
  '★ 有「最后一条命中之后是否登录成功」的判据（lastOkAt > lastHitAt）',
  '少了它就会把已经自愈的 LLBot 再重启一次');
{
  const iRecover = deadBody.indexOf('r.lastOkAt > r.lastHitAt');
  const iCooldown = deadBody.indexOf('lastDeadSessionHandledAt = Date.now()');
  ok(iRecover > 0 && iCooldown > iRecover,
    '★ 该判据在占用冷却额度**之前**返回', `iRecover=${iRecover} iCooldown=${iCooldown}`);
}
// 检测器侧必须真的提供这两个字段，否则上面的判据永远是 undefined > undefined = false（等于没修）
ok(/lastOkAt/.test(stripComments(detect)) && /lastHitAt/.test(stripComments(detect)),
  'dead-session-detect.js 确实返回 lastOkAt / lastHitAt 两个字段');
ok(/Online registered!/.test(stripComments(detect)),
  '★ 恢复信号认得免扫码路径的 "Online registered!"（该路径**不打** Login successful!，实测）');

console.log(failed === 0 ? '\n—— 全部符合预期 ——\n' : `\n—— ${failed} 项不符 ——\n`);
process.exit(failed === 0 ? 0 : 1);
