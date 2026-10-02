'use strict';
// issue：watch 接不住「llbot.js 进程整个没了」（2026-09-19）。
// 跑法：node --test llbot-process.test.js
//
// 两层：
//   ① 行为 —— llbot-process.js 是纯判据模块（不 acquireLock、不起定时器），可以直接 require；
//      查进程的副作用通过 exec 注入假实现，**绝不碰真实进程表**。
//   ② 接线 —— watch.js 只做源码静态检查，**绝不 require**（一加载就抢锁 + 起定时器会把线上 watch 顶掉）。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  PS_LLBOT_FILTER, PS_KILL_LLBOT, PS_LIST_LLBOT_PIDS,
  parsePids, findLLBotPids, isLLBotProcessGone
} = require('./llbot-process');

// ── ① 判据本体 ───────────────────────────────────────────────────────────

test('parsePids：PowerShell 两行 PID → 数组', () => {
  assert.deepStrictEqual(parsePids('1234\r\n5678\r\n'), ['1234', '5678']);
  assert.deepStrictEqual(parsePids('1234\n5678'), ['1234', '5678']);
});

test('parsePids：空输出 = 没有匹配进程 → []（PowerShell 对空结果不打任何东西）', () => {
  assert.deepStrictEqual(parsePids(''), []);
  assert.deepStrictEqual(parsePids('   \r\n \n'), []);
  assert.deepStrictEqual(parsePids(null), []);
  assert.deepStrictEqual(parsePids(undefined), []);
});

test('parsePids：非数字行被剔除（噪声行不许冒充 PID）', () => {
  assert.deepStrictEqual(parsePids('1234\nGet-CimInstance : 拒绝访问\n5678'), ['1234', '5678']);
  assert.deepStrictEqual(parsePids('no pids here'), []);
});

test('findLLBotPids：有输出 → PID 数组', () => {
  const exec = () => '4242\r\n';
  assert.deepStrictEqual(findLLBotPids(exec), ['4242']);
});

test('★ findLLBotPids：空输出 → []（真"没有进程"）', () => {
  assert.deepStrictEqual(findLLBotPids(() => ''), []);
});

test('★ findLLBotPids：查询抛错 → null（不是 []）', () => {
  // 代价不对称：把"查不到"当成"没有"会凭空拉起一个 —— 而 llbot 正在跑时多拉一个，
  // 正是多实例抢 3080/3085 那次的成因。漏拉只是晚一分钟（下一轮还查），错拉是杀掉活着的那个。
  assert.strictEqual(findLLBotPids(() => { throw new Error('powershell 超时'); }), null);
});

test('findLLBotPids：查的是**共用过滤式**那条命令（不是自己另写一份）', () => {
  let seen = null;
  findLLBotPids((cmd) => { seen = cmd; return ''; });
  assert.strictEqual(seen, PS_LIST_LLBOT_PIDS);
});

// isLLBotProcessGone 的真值表 —— 参数名就是判据的四个前提，逐个翻转让它变假。
const DOWN = { booting: false, onebotPort: false, webui: false, pids: [] };

test('★ isLLBotProcessGone：端口全不通 + 进程表确证为空 → true（这就是要拉起的那一档）', () => {
  assert.strictEqual(isLLBotProcessGone({ ...DOWN }), true);
});

test('★ isLLBotProcessGone：pids 为 null（查询失败）→ false，绝不凭空拉起', () => {
  assert.strictEqual(isLLBotProcessGone({ ...DOWN, pids: null }), false);
  assert.strictEqual(isLLBotProcessGone({ ...DOWN, pids: undefined }), false);
});

test('★ isLLBotProcessGone：进程还在（pids 非空）→ false，别重复拉起', () => {
  assert.strictEqual(isLLBotProcessGone({ ...DOWN, pids: ['1234'] }), false);
});

test('isLLBotProcessGone：启动宽限期内 → false（刚拉起的新进程端口本来就不通，否则无限重启）', () => {
  assert.strictEqual(isLLBotProcessGone({ ...DOWN, booting: true, pids: [] }), false);
});

test('isLLBotProcessGone：:3001 通 → false', () => {
  assert.strictEqual(isLLBotProcessGone({ ...DOWN, onebotPort: true, pids: [] }), false);
});

test('isLLBotProcessGone：WebUI 通 → false（有活着的实例，该走 quick-login 那条路）', () => {
  assert.strictEqual(isLLBotProcessGone({ ...DOWN, webui: true, pids: [] }), false);
});

test('杀与查认同一件事：两条命令都含同一个过滤式，且过滤式按命令行认身份', () => {
  assert.ok(PS_KILL_LLBOT.includes(PS_LLBOT_FILTER), 'kill 命令含共用过滤式');
  assert.ok(PS_LIST_LLBOT_PIDS.includes(PS_LLBOT_FILTER), 'list 命令含共用过滤式');
  assert.match(PS_LLBOT_FILTER, /CommandLine/, '按命令行认身份，不按端口（退登态 :3001 未监听）');
  assert.match(PS_LLBOT_FILTER, /llbot\.js/, '认的就是 llbot.js');
  assert.match(PS_KILL_LLBOT, /Stop-Process/, 'kill 那条必须真的杀（防止过滤式被改坏成"只列不杀"）');
  assert.doesNotMatch(PS_LIST_LLBOT_PIDS, /Stop-Process/, 'list 那条必须只列不杀');
});

// ── ② watch.js 接线（静态，绝不 require） ─────────────────────────────────

const WATCH = path.join(__dirname, 'watch.js');
const SRC = fs.readFileSync(WATCH, 'utf8');

// 按行去注释（与 watch-distill-trigger.test.js 同一份，别改成逐字符状态机 —— watch.js 里
// `replace(/\\'/g, "'")` 那种正则字面量里的撇号会让状态机以为整份文件在字符串里）。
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

test('自指陷阱自检：只写在注释里的字没进判据（stripComments 真的生效）', () => {
  // 这句话只存在于 watch.js 的注释里。若 stripComments 失效，后面所有"代码里有 X"的断言都可能被注释喂饱。
  // ⚠️ 哨兵串必须**真的只在注释里**：第一版挑了"已在自动拉起，不弹"，而那串正好也在一条 console.log 里
  //    ⇒ 自检当场为红（这已经是本晚第三次栽在自己写的正则/哨兵上了，写判据本身也得当场跑过）。
  assert.ok(!CODE.includes('弹了只会半夜把人赶去扫一次多余的码'), '注释里的字不该进 CODE');
});

test('★ watch.js 的 healthCheck 会判「进程不在」并拉起 llbot（这一档以前没有任何动作）', () => {
  const hc = bodyOf(CODE, 'healthCheck');
  assert.ok(hc, '取到 healthCheck 函数体');
  assert.match(hc, /isLLBotProcessGone\s*\(/, '判据走 llbot-process.js 的纯函数，不在这里另写一份');
  assert.match(hc, /findLLBotPids\s*\(/, '要用进程表查（端口与日志都靠不住）');
  assert.match(hc, /if\s*\(llbotGone\)\s*\{\s*restartLLBot\('process-gone'\)/, '★ 进程不在 → restartLLBot');
});

test('★ 绝不用 `findLLBotPids() || []` 那种写法（会把「查询失败」变成「没有进程」）', () => {
  // `|| []` / `?? []` 把 null 洗成空数组，正好把 findLLBotPids 唯一的保护抹掉 ⇒ 查询一失败就凭空拉起。
  assert.doesNotMatch(CODE, /findLLBotPids\s*\([^)]*\)\s*(\|\||\?\?)\s*\[\s*\]/,
    'findLLBotPids 的结果不许被 || [] 兜底');
  const hc = bodyOf(CODE, 'healthCheck');
  assert.match(hc, /isLLBotProcessGone\s*\(\s*\{[^}]*pids:\s*llbotPids/, '判据收到的必须是原始 pids（含 null）');
});

test('★ 只在端口已经全不通时才查进程表（健康时每分钟起一个 PowerShell 是白花）', () => {
  const hc = bodyOf(CODE, 'healthCheck');
  // ⚠️ 括号必须转义：写成 `(!booting … !webui)` 的话 `(` 开的是**捕获组**、`)` 提前闭合，
  //    模式就变成"`!webui` 后面紧跟 `?`"，而实际字符串里隔着一个 `)` ⇒ 断言永远为红。
  assert.match(hc, /\(!booting\s*&&\s*!onebotPort\s*&&\s*!webui\)\s*\?\s*findLLBotPids/,
    '短路条件：三条都要先成立才查');
});

test('★ 进程不在这一档必须**优先于**日志类判据（否则把一次崩溃记成 "sign 网络错误"）', () => {
  const hc = bodyOf(CODE, 'healthCheck');
  const iGone = hc.indexOf("if (llbotGone)");
  const iDead = hc.indexOf('restartLLBot(dead.reason)');
  assert.ok(iGone >= 0 && iDead >= 0, '两支都在');
  assert.ok(iGone < iDead, 'llbotGone 分支排在 dead 分支之前');
});

test('★ llbotGone 时不查死会话（checkDeadSession 命中会白占 15 分钟冷却额度）', () => {
  const hc = bodyOf(CODE, 'healthCheck');
  assert.match(hc, /const\s+dead\s*=\s*llbotGone\s*\?\s*null\s*:\s*checkDeadSession\s*\(/,
    '进程不在时跳过 checkDeadSession，把冷却额度留给真死会话');
});

test('★ checkDeadSession 必须同时收到 kick 与 kickAny（2026-09-20：前者给人看，后者判死用）', () => {
  // 事故：00:42 `[Kick] code=1001 异地登录顶号` → 会话被服务端作废 → LLBot 同进程每 5 秒写一条
  //   -10003（15 分钟 130+ 条），而旧判据一律按"有歧义"处理 ⇒ 每 15 分钟重启一次、空转 5.5 小时。
  //   修法是把 scanLoginLoop **早就在解析**的 kick 喂给判据（不另扫一遍 —— 判据存两份必漂移）。
  //   这条线一旦被改回无参，那个 5.5 小时空转会**无声复现**（行为退化成"重启重试"，照样有日志、照样不像故障）。
  const hc = bodyOf(CODE, 'healthCheck');
  assert.match(hc, /checkDeadSession\s*\(\s*login\.kick\s*,\s*login\.kickAny\s*\)/,
    '两个都传：kick 供冷却豁免与文案，kickAny 供跨进程判定');
});

test('★ 判死必须用 kickAny（跨进程回看），不是 kick', () => {
  // kick 只在**当前进程**内可见，而"被顶号"恰恰是 watch 自己会去重启的那一档 ⇒
  //   kick 后只要重启过一次，kick 就没了 ⇒ 退回 suspect 重启循环（09-20 空转 5.5 小时的真因）。
  // ⚠️ 这条是**行为**断言不是风格偏好：把 kickForVerdict 改回 kick，线上症状与"没修"完全一样。
  const cds = bodyOf(CODE, 'checkDeadSession');
  assert.ok(cds, '取到 checkDeadSession 函数体');
  // ⚠️ 必须是 `let`：2026-09-20 的深挖会在这句之后**重新赋值**（同一条 kickForVerdict 贯穿
  //   "判定"与"文案"两处）。写成 const 则深挖那半会另起一个变量，两处迟早脱钩。
  assert.match(cds, /let\s+kickForVerdict\s*=\s*kickAny\s*\|\|\s*kick/,
    '判定用的那个 kick 必须优先取跨进程的 kickAny（且是 let —— 深挖会再赋值）');
  assert.match(cds, /classifyDeadSession\s*\(\s*r\s*,\s*kickForVerdict\s*,\s*okAny\s*\)/,
    'classifyDeadSession 喂的是 kickForVerdict（**不是** kick）+ okAny');
  assert.doesNotMatch(cds, /classifyDeadSession\s*\(\s*r\s*,\s*kick\s*\)/,
    '绝不能退回只喂当前进程的 kick —— 那正是本次要修的洞');
});

test('★ 深挖 kick 时必须同时取 okAny（否证证据要跟 kick 同深）', () => {
  // 2026-09-20 补（lzt 批「kick 跨进程回看的缺口补」）：kickAny 的窗是 24h，而否证它的
  //   `lastOkAt` 是**进程门内**的 —— "当前进程一次都没登录成功过"时它恒为 0，
  //   于是第 2、3 份日志里那个"比 kick 更晚的 Online registered!"看不见 ⇒ 一条**已被否证的**
  //   旧 kick 被判 proven ⇒ 冻结重启 + 喊人扫码，而重启本来可能自愈。
  // ⚠️ 只深挖 kick、不深挖 OK，会把这个不对称**挖得更深**（越容易捞到陈旧 kick 去误判），
  //   所以这两件事必须成对出现 —— 这条断言就是钉住"成对"。
  const cds = bodyOf(CODE, 'checkDeadSession');
  assert.ok(cds, '取到 checkDeadSession 函数体');
  assert.match(cds, /scanLoginLoop\s*\(\s*\{\s*kickDeepFiles\s*:\s*KICK_DEEP_FILES\s*\}\s*\)/,
    '深挖走 scanLoginLoop({ kickDeepFiles: KICK_DEEP_FILES })（判据不另写一份）');
  assert.match(cds, /kickForVerdict\s*=\s*deep\.kickAny/,
    '深挖捞到的 kick 要接进 kickForVerdict（否则挖了不用，等于没挖）');
  assert.match(cds, /okAny\s*=\s*deep\.okAny/,
    '**必须同时**接 okAny —— 只挖 kick 会把"陈旧 kick 活得比否证久"这个洞挖得更深');
  // 闸门看的是 **`!kickAt`（当前进程没有 kick）**，不是 `!kickForVerdict`。
  //   ⚠️ 我第一版写的是后者，错的：线上此刻的 kickAny 来自 **rank 2**，而 rank 2 里那条
  //   "否证它的 Online registered!" 对 lastOkAt 同样不可见（进程门）⇒ 按"一条都没有"开闸，
  //   这一档不会深挖 ⇒ 陈旧 kick 照样误判 proven。钉住这个口径，别再退回去。
  assert.match(cds, /if\s*\(\s*!\s*kickAt\s*\)\s*\{[\s\S]{0,400}scanLoginLoop/,
    '深挖挂在"当前进程没有 kick"这一支上（不是"一条 kick 都没有"—— kickAny 命中的 kick 常来自 rank 1/2，那档照样需要同深否证）');
});

test('★ 判红文案的证据也必须走 kickAny（否则同一分钟喊出两个互相矛盾的气泡）', () => {
  // 现场（09-20 07:23:51）：checkDeadSession 刚喊完「被异地登录顶号，会话已作废」，
  //   同一 tick 的 loginTroubleReason 又喊「协议层登不上 · **原因未知（日志里没有 [Kick]）**」
  //   —— 日志里明明有，只是那条 kick 属于上一个 LLBot 进程。两条同分钟出去，人不知道信哪个。
  const ltr = bodyOf(CODE, 'loginTroubleReason');
  assert.ok(ltr, '取到 loginTroubleReason 函数体');
  assert.match(ltr, /const\s+k\s*=\s*info\.kickAny\s*\|\|\s*info\.kick/,
    '证据取 kickAny || kick（与 checkDeadSession 的 kickForVerdict 同一口径）');
  assert.doesNotMatch(ltr, /info\.kick\s*\?/, '绝不能退回只看当前进程的 info.kick');
  assert.match(ltr, /上一个 LLBot 进程/, '跨进程那条要标明，否则人会以为"刚刚才发生"');
});

test('★ 已冻结时不再弹通用"需扫码"气泡（与 checkSessionStuck 同一处置）', () => {
  // 专用气泡（含 :3099 扫码地址）在 checkDeadSession 里已经发过；通用那条信息量严格更少。
  const hc = bodyOf(CODE, 'healthCheck');
  assert.match(hc, /else\s+if\s*\(deadSessionProven\)\s*console\.log\('\[watch\] 已冻结/,
    'deadSessionProven 时走静音分支');
  assert.match(hc, /else\s+if\s*\(sessionStuckProven\)\s+console\.log\('\[watch\] 已冻结/,
    '卡死兜底冻结（2026-09-27）同样走静音分支 —— 专用气泡里带 :3099 地址，通用那条严格更少');
  assert.match(hc, /if\s*\(loginKey\s*===\s*'red'\)\s*\{[\s\S]{0,900}else\s+alertNeedScan\(loginTroubleReason/,
    '其余情形照旧喊人（静音 ≠ 静默）');
});

test('★ 进程不在时不弹"需扫码"气泡（这一档拉起即自动登录，不用扫码）', () => {
  const hc = bodyOf(CODE, 'healthCheck');
  // 红色告警门上必须有 llbotGone 的排除：alertNeedScan 的文案写死了"→ 需人工扫码"。
  // ⚠️ 窗口中量的是**去注释后**的代码（bodyOf 里 stripComments 过），限额 = 代码字节数。
  //   2026-09-27 加进第二条静音分支后，实测距离 167 → 250 ⇒ 放宽到 400。
  //   （这条注释的第一版我写的是"改前就已经超了 204、红了一天"—— 量一下才发现是错的：167 没超。
  //    凡断言必经实测，本仓在这上面栽过不止一次。）
  //   同时补两条「链条形状」断言 —— 让本用例检的是**分支顺序**，不是那个字节数。
  assert.match(hc, /if\s*\(llbotGone\)[\s\S]{0,400}else\s+alertNeedScan\(loginTroubleReason/,
    '转红那一刻：llbotGone 走静音分支，其余照旧喊人');
  assert.match(hc, /if\s*\(llbotGone\)[\s\S]{0,200}else\s+if\s*\(deadSessionProven\)/,
    'llbotGone 之后紧跟的必须是静音分支（不是直接落到喊人的 else）');
  assert.match(hc, /else\s+if\s*\(sessionStuckProven\)[\s\S]{0,200}else\s+alertNeedScan\(loginTroubleReason/,
    '两面冻结旗都在喊人之前被摘掉 —— 顺序反了等于没静音（先喊了通用那条，专用那条会被 30 分钟节流吞掉）');
});

test('★ 自动拉起失败时另有出口（静音 ≠ 静默）', () => {
  const rlb = bodyOf(CODE, 'restartLLBot');
  assert.ok(rlb, '取到 restartLLBot 函数体');
  assert.match(rlb, /!loginOk\s*&&\s*reason\s*===\s*'process-gone'[\s\S]{0,200}alertNeedScan/,
    '拉起后仍登不上 → 喊人（且不许把话说死成"必须扫码"）');
});

test('restartLLBot 的日志文案认得 process-gone（why + headline 各一支）', () => {
  const rlb = bodyOf(CODE, 'restartLLBot');
  const why = (rlb.match(/const why =[\s\S]*?;/) || [''])[0];
  const headline = (rlb.match(/const headline =[\s\S]*?;/) || [''])[0];
  assert.match(why, /reason === 'process-gone'/, 'why 有 process-gone 分支');
  assert.match(headline, /reason === 'process-gone'/, 'headline 有 process-gone 分支');
  assert.match(headline, /不需要扫码/, 'headline 要明说不需要扫码');
});

test('killLLBotAll 与 findLLBotPids 共用同一个过滤式（不再各自内联 PS 串）', () => {
  const kill = bodyOf(CODE, 'killLLBotAll');
  assert.ok(kill, '取到 killLLBotAll 函数体');
  assert.match(kill, /PS_KILL_LLBOT/, '"杀"用共用命令');
  assert.doesNotMatch(kill, /Get-CimInstance/, '"杀"不再自己内联 PS 串（否则与"查"会各自漂移）');
  assert.match(CODE, /const\s*\{[^}]*PS_KILL_LLBOT[^}]*findLLBotPids[^}]*\}\s*=\s*require\('\.\/llbot-process'\)/,
    'watch.js 从 llbot-process.js 引入这三样');
});
