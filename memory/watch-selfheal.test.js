'use strict';
/**
 * watch-selfheal.test.js — 「cyx 掉线自愈」这套接线的回归测试。
 *
 * 2026-09-19 事故的两条链各自修好了，但**接线**散在 watch.js 各处，改别的东西时很容易被无声改回去。
 * 本测试就钉这几根线。
 *
 * 约定（与 watch-no-auto-quarantine.test.js 一致）：
 * - **只做源码静态检查，绝不 require watch.js** —— 那个模块一加载就 acquireLock() + 起定时器，
 *   会把线上 watch 顶掉。
 * - 检查前先 `stripComments`。这是本仓踩过三次的**自指陷阱**：任何"断言 X 不出现"的注释，
 *   只要把 X 写出来就已经让 X 出现了。判据必须落在**去注释后的代码**上。
 * - 唯一的例外是「import 的名字模块是否真的导出」那组 —— 它 require 的是**判据模块本身**
 *   （纯函数、无副作用），不是 watch.js。
 */

const fs = require('fs');
const path = require('path');

const WATCH = path.join(__dirname, 'watch.js');
const SRC = fs.readFileSync(WATCH, 'utf8');

/**
 * 去注释 —— **按行**，与 watch-no-auto-quarantine.test.js 用的是同一套写法，刻意不重写第二份。
 *
 * ⚠️ 别改成"逐字符 + 字符串状态机"那种更"精确"的实现：本文件第一版就是那么写的，
 * 结果在 `watch.js:212` 的 `replace(/\\'/g, "'")` 上跑飞了 —— **正则字面量里的撇号**
 * 被当成字符串开头，此后整份文件都以为自己在字符串里，注释再也没被剥掉，
 * 于是断言把注释里的 `Stop-Process` 当成真代码，报了一个假红。
 * 按行剥天然免疫这一整类问题（`//` 前有空白才算行尾注释，所以 `https://` 也安全）。
 */
function stripComments(src) {
  return src.split('\n')
    .filter((l) => {
      const t = l.trim();
      return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
    })
    .map((l) => l.replace(/\s\/\/.*$/, ''))   // 行尾注释；要求 `//` 前有空白，避开 https://
    .join('\n');
}
const CODE = stripComments(SRC);

/**
 * 取某个顶层函数的函数体。
 * 同样**不做花括号配对**（字符串/注释里的 `{}` 会让计数跑飞），改为按行切：
 * 从声明行切到下一个顶层声明行，再按行剥注释。本文件的顶层函数之间总有 `const`/`function`
 * 起头，切得干净；多带进来的下个函数的注释块会被 stripComments 一并去掉。
 */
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

console.log('\n【① import 的名字，模块真的导出】（node --check 不查引用，只能这样查）');
{
  // 2026-09-19 实翻过的车：watch.js 写 `require('./agent-liveness')` 取 `judgeAgentLiveness`，
  // 而模块当时导出的是 `judgeLiveness` —— `node --check` 语法全过，运行时才 TypeError。
  const re = /const\s*\{([^}]+)\}\s*=\s*require\(\s*'(\.\/[^']+)'\s*\)/g;
  let m, checked = 0, bad = [];
  while ((m = re.exec(CODE))) {
    // `A: B` 里**从模块取的是 A**（B 只是本地别名），所以要核对 p[0]——
    // 写成 p[1] 会去问模块"你导出了别名吗"，那永远是错的。
    const names = m[1].split(',').map(s => s.trim()).filter(Boolean)
      .map(s => s.split(/\s*:\s*/)[0]);
    let mod;
    try { mod = require(path.join(__dirname, m[2])); } catch { continue; } // 有副作用的模块直接跳过
    checked++;
    for (const n of names) if (!(n in mod)) bad.push(`${m[2]} 未导出 ${n}`);
  }
  ok(checked >= 4, `静态扫到 ${checked} 处 destruct import 并逐个核对`, checked);
  ok(bad.length === 0, '★ 每个 import 的名字模块都真的导出（零个未定义引用）', bad);
}

console.log('\n【② 死锁判据：先看 transcript，再决定杀不杀】');
{
  const body = bodyOf(CODE, 'checkStuckSession');
  ok(!!body, '取到 checkStuckSession 函数体');
  const iJudge = body.indexOf('judgeAgentLiveness');
  const iKill = body.indexOf('taskkill');
  ok(iJudge > 0, '★ 调用了 judgeAgentLiveness（不再只拿"3 分钟没回复"当死锁）', iJudge);
  ok(iJudge < iKill, '★ 判据在杀进程**之前**（顺序反了就等于没修）', { iJudge, iKill });
  ok(/if\s*\(\s*live\.alive\s*\)[\s\S]{0,400}?return\s+false/.test(body),
    '★ 判为「在干活」时直接 return，绝不往下走到杀进程', body.slice(iJudge, iJudge + 200));
  ok(body.includes('agent_session_id'), '把 agent_session_id 交给判据（transcript 靠它定位）');
}

console.log('\n【③ 杀进程要连整棵进程树】');
{
  const body = bodyOf(CODE, 'checkStuckSession');
  ok(/execFileSync\('taskkill',\s*\[[^\]]*'\/F'[^\]]*'\/T'[^\]]*'\/PID'/.test(body.replace(/\s+/g, ' ')),
    '★ 用 taskkill /F /T /PID 杀整棵树（不留 powershell → WINWORD 孤儿）', '未匹配到 /T');
  ok(/Win32_Process[\s\S]{0,200}ProcessId/.test(body), '先问出 PID 再逐棵杀（管道直接 Stop-Process 拿不到 PID）');
  ok(!/Stop-Process/.test(body), '★ 旧的 Stop-Process 单杀写法已不存在', '仍残留 Stop-Process');
}

console.log('\n【④ 熔断要连「杀」一起停】');
{
  const body = bodyOf(CODE, 'checkStuckSession');
  const iBreaker = body.indexOf('stuckRestartCount >= STUCK_RESTART_LIMIT');
  const iKill = body.indexOf('taskkill');
  ok(iBreaker > 0, '函数里有熔断判断');
  ok(iBreaker < iKill, '★ 熔断判断在杀进程**之前**（放在后面 = 只停回放、杀照杀，09-19 实证空转 8 轮）', { iBreaker, iKill });
  const seg = body.slice(iBreaker, iKill);
  ok(/return\s+false/.test(seg), '★ 熔断命中即 return，不再往下杀', seg.slice(0, 120));
  ok(!/stuckRestartCount >= STUCK_RESTART_LIMIT[\s\S]*?回放/.test(body.slice(iKill)),
    '杀进程之后不再有第二处熔断分支（死代码）');
}

console.log('\n【⑤ LLBot 登录重试循环：终于有动作了】');
{
  const body = bodyOf(CODE, 'healthCheck');
  ok(!!body, '取到 healthCheck 函数体');
  ok(/loginKey === 'red'[\s\S]{0,80}retries >= LOOP_THRESHOLD/.test(body),
    '★ 判到「协议层重试循环」这一档红');
  const iCond = body.indexOf('loginKey === \'red\' && login.retries >= LOOP_THRESHOLD');
  const iRestore = body.indexOf('restoreNewest');
  const iRestart = body.indexOf("restartLLBot('login-loop')");
  ok(iRestore > 0, '★ 重启前先尝试还原会话存档');
  ok(iRestart > 0, "★ 调用了 restartLLBot('login-loop')");
  ok(iCond > 0 && iRestore > iCond && iRestart > iRestore,
    '★ 顺序 = 判红 → 还原存档 → 重启（llbot 收到 Kick 会硬删凭据，不先补回来 quick-login 无源可用）',
    { iCond, iRestore, iRestart });

  // 「有东西可试才重启」：没有活文件也没有存档时，llbot.js 必然 fall-through 到扫码，
  // 重启只会再出一张码、把正在扫的码换掉 —— 那种情况只能喊人。
  ok(/canTry[\s\S]{0,120}restartLLBot\('login-loop'\)/.test(body),
    '★ 先算 canTry，再决定要不要重启', body.slice(iRestore, iRestore + 300));
  ok(/r\.restored\s*\|\|\s*r\.reason\s*===\s*'live-exists'/.test(body),
    "★ canTry = 刚还原出凭据 或 活文件本来就在（这两种才有东西可试）");
  const iAlert = body.indexOf('alertNeedScan', iRestore);
  ok(iAlert > iRestart, '★ 无凭据可试时不重启，改为喊人（alertNeedScan 在重启分支之后）', { iRestart, iAlert });
  ok(/loginLoopKey\s*!==\s*r\.reason/.test(body), '喊人带闸门，不会每分钟重复喊');

  // ★ 一轮红档只自愈一次：还原成功后活文件就存在了 → 下一分钟 reason 变 live-exists →
  //   canTry 又真 → 又重启……每分钟一次、永不停，且因为不走 alert 分支，人永远收不到气泡。
  //   那正是本仓反复踩的"看起来在自愈、实际在空转"。必须有时刻闸门 + 宽限期 + 最终喊人。
  ok(/loginHealAt/.test(body), '★ 有 loginHealAt 闸门（自愈时刻）');
  ok(/loginHealAt\s*&&\s*Date\.now\(\)\s*-\s*loginHealAt\s*<\s*HEAL_GRACE_MS/.test(body),
    '★ 宽限期内不重复自愈（给 LLBot 时间自己登）');
  ok(/loginHealAt\s*=\s*Date\.now\(\)/.test(body), '触发自愈时记下时刻');
  const iHealSet = body.indexOf('loginHealAt = Date.now()');
  ok(iHealSet > 0 && iHealSet < body.indexOf("restartLLBot('login-loop')") + 200,
    '先记时刻再重启（顺序反了会漏掉一轮）');
  ok(/heal-exhausted/.test(body), '★ 宽限期过了还是红 → 换 key 喊人（不再重启）');
  ok(/loginHealAt\s*=\s*0/.test(body), '★ 恢复绿档时闸门复位（下一轮掉线可以再自愈一次）');
}

console.log('\n【⑤b 高数那条路：别再出现超长阻塞调用】');
{
  // 本次事故的直接触发条件 = 一个 timeout 600000 的 Word COM 批量转换。
  // watch 侧已改成按 transcript 预算判定；cyx 侧的处理方式见 docs（改分批），
  // 这里只钉住"预算必须能从 transcript 里读到 timeout"这条链没断。
  const al = fs.readFileSync(path.join(__dirname, 'agent-liveness.js'), 'utf8');
  ok(/b\.input\.timeout/.test(al), '从 tool_use 入参读 timeout（不是写死一个常数）');
  ok(!/timeout\s*\?\?\s*600000|600000\b/.test(al.split('\n').filter(l => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n')),
    'agent-liveness.js 的代码里没有把 600000 写死成常数');
}

console.log('\n【⑥ 登录态健康时自动留档】');
{
  const body = bodyOf(CODE, 'healthCheck');
  const i = body.indexOf('snapshotIfChanged');
  ok(i > 0, '★ healthCheck 在绿档调用了 snapshotIfChanged');
  ok(/loginKey === 'green'[\s\S]{0,120}snapshotIfChanged/.test(body),
    '★ 只在 loginKey === green 时留档（绿是唯一有证据"凭据健在"的时刻）');
}

console.log('\n【⑦ restartLLBot 认得新 reason】');
{
  const body = bodyOf(CODE, 'restartLLBot');
  ok(body.includes("'login-loop'"), 'reason 分支里有 login-loop');
  ok(/login-loop[\s\S]{0,200}(还原|存档)/.test(body), 'why/headline 文案说明了"已尝试还原存档"');
}

console.log('\n【⑧ 出站文本红线（沿用本仓约定）】');
{
  const body = bodyOf(CODE, 'restartLLBot') + bodyOf(CODE, 'healthCheck');
  ok(!body.includes('[CQ:'), '不把 [CQ:...] 字面写进任何文案');
}

console.log('\n【⑨ 存档目录必须在 gitignore 里】');
{
  const gi = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
  const lines = gi.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  ok(lines.includes('logs/') || lines.some(l => l.startsWith('logs')),
    '★ 存档落在 logs/ 下，而 logs/ 已被忽略（会话文件是活凭据，绝不能进 git）', lines);
  const snap = require('./session-snapshot');
  ok(snap.DEFAULT_SNAPSHOT_DIR.replace(/\\/g, '/').includes('/cyx-chat/logs/'),
    '★ 存档路径确实在 cyx-chat/logs/ 下', snap.DEFAULT_SNAPSHOT_DIR);
}

console.log('\n【⑩ 自愈日志只在状态变化时写（去重器接线）】');
{
  // 2026-09-20：两支「已自愈」分支都**不更新各自的冷却变量**（正确 —— 没动作不该占用冷却额度），
  //   于是冷却对它们无效，每 1 分钟的健康检查把**逐字相同的一行**重复打一遍
  //   （实测 logs/watch-run.out.log 里 6 行完全一致）。行为约定收进了 log-once.js（纯模块、有真单测
  //   log-once.test.js）；本节只钉**接线**：watch.js 必须用那个共用实现，且键必须含两个时间戳。
  //   ⚠️ 真行为测得动的是 log-once.test.js，这里钉的是"别把它抄回来各写一份"——判据存两份必漂移。
  const n = (CODE.match(/makeLogOnce\(\)/g) || []).length;
  ok(n === 2, '★ 恰好两个日志点各一个独立实例（共用一个实例会让第二个日志点的第一次被吞）', n);

  const dead = bodyOf(CODE, 'checkDeadSession');
  ok(!!dead, '取到 checkDeadSession 函数体');
  ok(dead.includes('deadSessionHealOnce(`${r.lastHitAt}|${r.lastOkAt}`)'),
    '★ 键含 **hitAt 与 okAt 两个**时间戳（抄漏一个 ⇒ 新的一轮自愈不再写行，且只是"变安静"不报错）');

  const wedge = bodyOf(CODE, 'checkSignExpiry');
  ok(!!wedge, '取到 checkSignExpiry 函数体');
  ok(wedge.includes('signWedgeHealOnce(`${lastWedgeT}|${lastProgressT}`)'),
    '★ 键含 **lastWedgeT 与 lastProgressT 两个**时间戳（同上一档的理由）');

  // 去重的是**日志**，不是判定：两处的判据比较必须原样还在。
  ok(dead.includes('r.lastOkAt > r.lastHitAt'), '★ 去重只包住 console.log，判据本身照跑');
  ok(wedge.includes('lastProgressT > lastWedgeT'), '★ 同上（sign 暖机那档）');
}

console.log(`\n${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 项失败`}  (watch-selfheal)\n`);
process.exit(failed === 0 ? 0 : 1);
