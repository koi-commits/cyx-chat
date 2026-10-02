// 守卫测试：(A) sign 通路死着时**不许重启 LLBot** + (B) `:7897` 探针进健康检查
//          （memory/watch.js 的静态不变量；2026-09-28 收口，lzt 批「做 (A)+(B)」）
//
// ── 这两条钉的是什么事故 ────────────────────────────────────────────────
// 2026-09-28 21:05 lzt 在托盘点了 Clash Verge 的「退出」（他自己确认，非崩溃）。后果不是"少个代理"：
//   LLBot 的 sign 三件事（sign 初始化 / 用会话文件恢复登录 / 出一张新二维码）**全走 Clash :7897**
//   ⇒ **cyx 整条离线**（连"有会话可恢复"的登录也过不去，而 LLBot 会把它误报成
//   `Saved session expired, will need QR login`）。
// 当晚 21:26 我优雅重启 watch 收尾时，**新 watch 的首扫**读到日志尾部 21:26:34 的 sign 报错 →
//   判"sign 过期" → `restartLLBot()` → 杀掉**已登录、健康**的 LLBot 40840 → 换来的 35080 因为
//   `:7897` 死着而恢复不了会话 ⇒ `:3001` 断线 **110 秒**（lzt 恰好没发消息，损失 0）。
// ⇒ (A)：**注定失败的重启不许做** —— 它的实际效果不是"原地失败"，而是"把还能用的 cyx 换成登不回来的"。
// ⇒ (B)：`:7897` 此前**没有探针**，`✅ 全部正常` 与"代理死着"并存了半小时（21:05–21:26）。

const fs = require('fs');
const path = require('path');

const WATCH = path.join(__dirname, 'watch.js');
let failed = 0;
const ok = (cond, label, extra) => {
  if (cond) console.log(`✅    ${label}`);
  else { failed++; console.log(`❌    ${label}${extra ? ' — ' + extra : ''}`); }
};

// 与 watch-restart-cooldown.test.js / watch-no-auto-quarantine.test.js 同一套：只留"代码行"。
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

// 取顶层函数体：从 `async function NAME(` 到**下一个顶格函数声明**。
//   ⚠️ 刻意不用固定长度 slice（restartLLBot 那次 2200 字符窗已经在边缘上：本次插了一段
//   注释就把它往下推了）—— "锚点要容得下合法的形态变化、容不下语义变化"（09-28 教训）。
function bodyOf(src, header) {
  const i = src.indexOf(header);
  if (i < 0) return null;
  const rest = src.slice(i + header.length);
  const m = rest.match(/\n(async\s+)?function\s+[A-Za-z_$]/);
  return rest.slice(0, m ? m.index : rest.length);
}

console.log('\n════ (A) sign 通路死着 → 放弃重启 LLBot ／ (B) :7897 探针（静态不变量）════\n');

if (!fs.existsSync(WATCH)) {
  console.log(`❌ 找不到 ${WATCH}`);
  process.exit(1);
}
const raw = fs.readFileSync(WATCH, 'utf8');
const code = stripComments(raw);
console.log(`   watch.js ${raw.length} 字符（去注释后 ${code.length}）\n`);

// ── ① 端口只有一个来源 ───────────────────────────────────────────────
console.log('── ① :7897 只有一处字面量（探针 / spawn env / 文案都从常量派生）──');
{
  const defs = code.match(/const\s+SIGN_PROXY_PORT\s*=\s*7897\s*;/g) || [];
  ok(defs.length === 1, '★ `const SIGN_PROXY_PORT = 7897;` 全文件恰好一次', `实得 ${defs.length} 次`);
  // 去注释后不该再有裸 7897 —— 否则就是"同一份配置的第二份拷贝"（本仓栽过：08-16 的两份 OK_RE 漂移）
  const bare = (code.match(/\b7897\b/g) || []).length;
  ok(bare === 1, '★ 去注释后的代码里 7897 只出现在那个常量定义上', `实得 ${bare} 处`);
  ok(/const\s+SIGN_PROXY_URL\s*=\s*`http:\/\/127\.0\.0\.1:\$\{SIGN_PROXY_PORT\}`\s*;/.test(code),
    'SIGN_PROXY_URL 由 SIGN_PROXY_PORT 派生（不另写一份字面 URL）');
  // spawn LLBot 的 env：必须走常量。写成字面 URL 的话，改了端口不会生效（而它正是 sign 的命门）
  ok(/HTTP_PROXY:\s*SIGN_PROXY_URL\s*,\s*HTTPS_PROXY:\s*SIGN_PROXY_URL/.test(code),
    '★ spawn LLBot 的 env 用的是 SIGN_PROXY_URL（不是字面 URL）');
}

// ── ② (A) 闸门：在杀进程之前拦住 ─────────────────────────────────────
console.log('\n── ② restartLLBot 的 (A) 闸门 ──');
const fn = bodyOf(code, 'async function restartLLBot(');
ok(fn !== null, '取到了 restartLLBot 函数体');
{
  const iGate = fn.indexOf('await signProxyAlive()');
  const iKill = fn.indexOf('killLLBotAll()');
  const iWrite = fn.indexOf('writeHealthLog');
  const iRet = fn.indexOf('return;', iGate);
  ok(iGate > 0, '★ restartLLBot 里现场探 sign 通路（await signProxyAlive()）');
  ok(/if\s*\(\s*!\s*\(\s*await\s+signProxyAlive\(\)\s*\)\s*\)/.test(fn),
    '★ 闸门形状是 `if (!(await signProxyAlive()))`（没有别的绕过口）');
  // ★ 这一条就是本次事故的核心：**代理死着时绝不杀进程**
  ok(iGate > 0 && iKill > 0 && iGate < iKill,
    `★ 探测发生在 killLLBotAll() **之前**（iGate=${iGate} < iKill=${iKill}）`,
    '闸门若在杀进程之后，等于杀完了才发现不该重启 —— 正是 21:26 断 110 秒的形状');
  ok(iGate > 0 && iRet > iGate && iWrite > iGate && iWrite < iRet,
    '★ 放弃分支里先写 health.log 再 return（不是无声 return）',
    `iGate=${iGate} iWrite=${iWrite} iRet=${iRet}`);
  // 冷却记账必须在闸门之后：一次没发生的重启不该吃掉 15 分钟额度（否则 Clash 拉回来还要白等）
  const iAssign = fn.indexOf('lastSignRestart = Date.now()');
  ok(iGate > 0 && iAssign > iGate,
    `★ 闸门在 lastSignRestart 记账**之前**（iGate=${iGate} < iAssign=${iAssign}）`,
    '写在之后 ⇒ 一次没发生的重启也占额度 ⇒ 人修好 Clash 后 cyx 白等最多 15 分钟');
  // 只留一条痕
  ok(/if\s*\(\s*!\s*signPathBlockedLogged\s*\)/.test(fn),
    '★ 放弃分支用 signPathBlockedLogged 门住（每轮故障只留一条痕，不每分钟刷）');
  // ⚠️ 这一条**必须是位置断言**，不能只 /signPathBlockedLogged\s*=\s*false\s*;/.test(fn)：
  //   模块层的 `let signPathBlockedLogged = false;` 就长那个样子 ⇒ 那种写法**恒真**
  //   （变异检验里 M3 实测没咬住）。要钉的是"复位发生在**放弃分支 return 之后**"。
  {
    const i = fn.indexOf('await signProxyAlive()');
    const iRet = fn.indexOf('return;', i);
    const iTrue = fn.indexOf('signPathBlockedLogged = true');
    const iReset = fn.indexOf('signPathBlockedLogged = false', iRet);
    ok(iTrue > i && iTrue < iRet, `★ 分支内置 true（在 return 之前，iTrue=${iTrue} < iRet=${iRet}）`);
    ok(iReset > iRet,
      `★ 探通之后才复位成 false（**在放弃分支的 return 之后**，iReset=${iReset} > iRet=${iRet}）`,
      '复位写在分支里 ⇒ 一次故障永远只喊一遍、之后再也不提');
    const n = (fn.match(/signPathBlockedLogged\s*=\s*(true|false)/g) || []).length;
    ok(n === 2, `★ 赋值恰好两处（true 一处 / false 一处），实得 ${n} 处`);
  }
}

// ── ③ (B) 探针进健康检查 ─────────────────────────────────────────────
console.log('\n── ③ healthCheck 的 (B) 探针 ──');
const hc = bodyOf(code, 'async function healthCheck(');
ok(hc !== null, '取到了 healthCheck 函数体');
{
  ok(/const\s+proxyUp\s*=\s*await\s+signProxyAlive\(\)\s*;/.test(hc),
    '★ healthCheck 里探 sign 通路（走同一个 signProxyAlive）');
  ok(/if\s*\(\s*proxyUp\s*!==\s*lastProxyState\s*\)/.test(hc),
    '★ 状态行挂在**翻转门**上（proxyUp !== lastProxyState），不是每轮写一行');
  const iGate = hc.indexOf('proxyUp !== lastProxyState');
  const iAssign = hc.indexOf('lastProxyState = proxyUp');
  ok(iGate > 0 && iAssign > iGate, '★ lastProxyState 在门内更新（iAssign 在 iGate 之后）',
    `iGate=${iGate} iAssign=${iAssign}`);
  // 转不通：状态行 + 喊人；转通：只写状态行（"恢复了"不喊，同 09-28「他回来了」那封的处置）
  //   ⚠️ 2026-10-02 邮件通道取消后"喊人"只剩桌面气泡 —— 下面几条断言与**通道**无关，原样有效。
  const iDown = hc.indexOf('} else {', iGate);
  const iEnd = hc.indexOf('lastProxyState = proxyUp', iGate);
  const upBranch = hc.slice(iGate, iDown);
  const downBranch = hc.slice(iDown, iEnd);
  ok(iDown > 0 && downBranch.includes('writeHealthLog'), '★ 转不通那一支写 health.log');
  ok(downBranch.includes('alertHuman('), '★ 转不通那一支喊人（alertHuman = 唯一出口，现在是桌面气泡）');
  ok(!/alertHuman\(/.test(upBranch), '★ 转通那一支**不喊人**（只留状态行）');
  ok(/lastProxyAlertAt\s*>\s*PROXY_ALERT_COOLDOWN/.test(downBranch) && /lastProxyAlertAt\s*=\s*Date\.now\(\)/.test(downBranch),
    '★ 邮件有自己的节流（PROXY_ALERT_COOLDOWN）；状态行不受它约束');
}

// ── ④ 判据只有一份实现 ───────────────────────────────────────────────
console.log('\n── ④ 探活判据不许多份（09-20 两份 OK_RE 漂移的教训）──');
{
  const defs = code.match(/async\s+function\s+signProxyAlive\s*\(/g) || [];
  ok(defs.length === 1, '★ signProxyAlive 只定义一次', `实得 ${defs.length} 次`);
  const uses = code.match(/await\s+signProxyAlive\(\)/g) || [];
  ok(uses.length >= 2, `★ 两处（闸门 + 健康检查）都走它（实得 ${uses.length} 处调用）`);
  ok(!/checkPort\(\s*7897\s*\)/.test(code) && !/checkPort\(\s*SIGN_PROXY_PORT\s*\)/.test(code.replace(
    /async\s+function\s+signProxyAlive[\s\S]*?\n\}/, '')),
    '★ 别的站点不另探一次端口（checkPort(SIGN_PROXY_PORT) 只住在 signProxyAlive 里）');
}

// ── ⑤ 人的按钮：代理死着时**不许回"已开始重启"** ─────────────────────
console.log('\n── ⑤ manualRequeue 的文案要说真话 ──');
const mq = bodyOf(code, 'function manualRequeue(');
ok(mq !== null, '取到了 manualRequeue 函数体');
{
  const iRead = mq.indexOf('lastProxyState === false');
  const iLog = mq.indexOf('writeHealthLog');
  ok(iRead > 0, '★ manualRequeue 读 lastProxyState（复用同一份探针结论，不另探）');
  ok(iRead > 0 && iLog > 0 && iRead < iLog,
    `★ 判在留痕**之前**（iRead=${iRead} < iLog=${iLog}）`,
    '判在之后 ⇒ 页面上写着"已开始重启"、health.log 里也记着，实际什么都没发生');
  ok(/lastProxyState\s*===?\s*false/.test(mq) && /return/.test(mq.slice(iRead, iRead + 600)),
    '★ 代理不通时直接返回一句真话（"先把 Clash 起起来"），不进重启流程');
}

console.log(failed === 0 ? '\n—— 全部符合预期 ——\n' : `\n—— ${failed} 项不符 ——\n`);
process.exit(failed === 0 ? 0 : 1);
