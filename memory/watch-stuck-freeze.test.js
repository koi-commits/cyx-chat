'use strict';
// 回归测试：卡死兜底「判决 → 冻结自动重启」（2026-09-27）
// 跑法：node --test memory/watch-stuck-freeze.test.js
//
// 为什么有它：那条 30 分钟判决在四天里**判对了 5 次**（09-20 两次 / 09-25 / 09-26 / 09-27 04:58），
//   却只弹了个气泡、什么都没停 —— 与此同时 -10003 那一档照旧每 15 分钟重启一次，把正跑去扫码的
//   人手里的码一换再换（health.log 实证：04:58 判决之后 06:10 / 06:25 / … / 07:40 重启照跑）。
//   本次把判决接上冻结。**判据本体一个字没改**，改的是"判决之后有没有动作"。
//
// 两层（沿用 llbot-process.test.js 的写法）：
//   ① 行为 —— 把 checkSessionStuck 从 watch.js 里**抽出来真跑**（注入桩 + 本地状态）。
//      ⚠️ 不是复写一份判据：那样测的是副本、不是线上那份（本仓被两份 OK_RE 的漂移害过一整天）。
//   ② 接线 —— 只做源码静态检查，**绝不 require watch.js**（一加载就抢锁 + 起定时器，会把线上 watch 顶掉）。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const NL = String.fromCharCode(10);
const SRC = fs.readFileSync(path.join(__dirname, 'watch.js'), 'utf8');

// 去掉整行注释。**不用正则**（本仓的 Edit/Write 通道对反斜杠不稳，能躲就躲）。
function stripComments(src) {
  return src.split(NL).filter((l) => {
    const t = l.trim();
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
  }).join(NL);
}
const CODE = stripComments(SRC);

// 取出一个顶层函数（到下一个顶层声明为止）。也不用正则。
function bodyOf(src, name) {
  const lines = src.split(NL);
  const heads = ['function ' + name + '(', 'async function ' + name + '('];
  let s = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (heads.some((h) => t.startsWith(h))) { s = i; break; }
  }
  if (s < 0) return null;
  const tops = ['function ', 'async function ', 'const ', 'let ', 'class ', 'module.exports'];
  let e = lines.length;
  for (let i = s + 1; i < lines.length; i++) {
    if (tops.some((h) => lines[i].startsWith(h))) { e = i; break; }
  }
  return stripComments(lines.slice(s, e).join(NL));
}

const STUCK_SRC = bodyOf(SRC, 'checkSessionStuck');
// ⚠️ **不再抽 scanHint 进沙箱**（2026-09-28 收口）：这一档从前自己拼扫码文案（`${why} → ${scanHint(qr)}`），
//   现在只把"为什么"交给 alertNeedScan，地址由它统一追加 ⇒ 本函数碰不到 scanHint 了。
//   而 scanHint **两个分支的按钮名**在 qr-serve.test.js 的 E②' 已经真跑着钉着 —— 那一条别在这里再抄一份
//   （同一判据两份拷贝只改一份 = 没改，本仓为这种漂移栽过一整天；抽进来还会让人以为本文件管着它）。
const ISO = 30 * 60 * 1000;

// ── 抽取器：把真函数放进一个有桩的沙箱里跑 ──────────────────────────────
// 模块级的四个状态在沙箱里**同名**重声明，所以抽出来的源码一个字都不用改就能跑。
function makeHarness({ src = STUCK_SRC, hasSession = true } = {}) {
  const flags = { netErr: false };
  const calls = { qr: 0, directQr: 0, alerts: [], health: [], logs: [] };
  const deps = {
    scanSignNetworkError: () => (flags.netErr
      ? { netErr: true, hits: 3, lastAt: Date.now() }
      : { netErr: false, hits: 0, lastAt: 0 }),
    readSessionUins: () => (hasSession ? [{ uin: '3981196346' }] : []),
    LLBOT_DATA_DIR: 'X:/nonexistent-data-dir',
    qq: { cyx: 3981196346 },
    SESSION_STUCK_MS: ISO,
    // 收口函数（2026-09-28 起 checkSessionStuck 走它，见 watch.js 的 startScanPage 注释）：
    //   两档判决（被顶号 / 卡死兜底）共用同一份参数与文案，所以沙箱里只给这一个。
    startScanPage: () => {
      calls.qr++;
      // ⚠️ 2026-10-02：`urlTailscale` / `phoneUrl` / `phoneIsTailscale` 随 ② 一起没了，
      //   桩里也别再摆着 —— 摆着就等于替一个不存在的接口背书（真返回形状见 qr-serve.js 的 qrResult）。
      return { started: true, url: 'http://127.0.0.1:3099', urls: ['http://127.0.0.1:3099'], note: 'ok' };
    },
    // ⚠️ 绊线：本函数**必须**走收口函数。谁把它改回裸的 startQrServe(…)，这里立刻有记号
    //   —— 那正是 09-28 手机通道"两处各写一份、只改一份"的形状（本仓反复栽）。
    startQrServe: () => { calls.directQr++; return { started: true, url: 'http://127.0.0.1:3099', note: 'ok' }; },
    writeHealthLog: (s) => calls.health.push(s),
    // 收口后的签名是**一个参数**（why）。地址由 alertNeedScan 自己拉扫码页并追加 ——
    //   所以沙箱里看不见 URL，那一条不变量在下面的静态钉里（本函数不再自带文案）。
    alertNeedScan: (why) => { calls.alerts.push({ why }); return true; },
    __log: (s) => calls.logs.push(s),
  };
  const sandbox = `let sessionStuckSince = 0, sessionStuckAlerted = false;
let sessionStuckProven = false, sessionStuckProvenAt = 0;
let healthCheckCount = 1;
const { scanSignNetworkError, readSessionUins, LLBOT_DATA_DIR, qq, SESSION_STUCK_MS,
        startScanPage, startQrServe, writeHealthLog, alertNeedScan } = deps;
const console = { log: (...a) => deps.__log(a.join(' ')) };
${src}
return {
  checkSessionStuck,
  state: () => ({ since: sessionStuckSince, alerted: sessionStuckAlerted,
                  proven: sessionStuckProven, provenAt: sessionStuckProvenAt }),
  backdate: (ms) => { sessionStuckSince = Date.now() - ms; },
};`;
  const h = new Function('deps', sandbox)(deps);
  h.calls = calls;
  h.flags = flags;
  return h;
}

test('前置：真的从 watch.js 里抽到了那个函数（不是空壳）', () => {
  assert.ok(STUCK_SRC, '抽到 checkSessionStuck');
  assert.ok(STUCK_SRC.includes('session-stuck'), '抽到的是本尊（结尾那个 return 里有 reason）');
  assert.ok(!STUCK_SRC.includes('LOGIN_ALERT_COOLDOWN'), '切到下一个顶层声明就停');
});

test('① 起计时：会话文件在 + sign 干净 + 登不上 ⇒ 只起表，不冻结', () => {
  const h = makeHarness();
  assert.equal(h.checkSessionStuck('red'), false);
  assert.ok(h.state().since > 0, '开始计时');
  assert.equal(h.state().proven, false, '刚起表不冻结');
  assert.equal(h.calls.qr, 0, '还没到判决，不拉扫码页');
  assert.equal(h.calls.alerts.length, 0);
});

test('① 到点：置冻结旗 + 拉扫码页 + 喊一次', () => {
  const h = makeHarness();
  h.checkSessionStuck('red');
  h.backdate(ISO + 60 * 1000);
  const r = h.checkSessionStuck('red');
  assert.equal(r.reason, 'session-stuck');
  const st = h.state();
  assert.equal(st.proven, true, '★ 冻结旗置位 —— 这条就是过去 5 次判决缺的那一步');
  assert.ok(st.provenAt > 0, '记下置位时刻（排查"什么时候冻的"）');
  assert.equal(h.calls.qr, 1, '★ 拉起扫码页（过去说了"需人工扫码"却不知道去哪扫）');
  assert.equal(h.calls.directQr, 0,
    '★ 走的是收口函数 startScanPage，不是裸调 startQrServe（两档判决共用一份参数与文案）');
  assert.equal(h.calls.alerts.length, 1);
  assert.ok(h.calls.alerts[0].why.includes('登不上'),
    '喊人时要说清"为什么"（连续 N 分钟登不上）—— 地址由 alertNeedScan 统一追加，见下一条静态钉');
  assert.ok(h.calls.health[0].includes('已冻结自动重启'),
    '健康日志要说清"这次为什么不再重启"（否则读的人会以为判据坏了）');
});

test('① 喊人只交"为什么"，扫码地址一律由 alertNeedScan 注入（2026-09-28 收口）', () => {
  // 教训现场：09-28 16:07 lzt 手机上收到的那封「cyx 掉线了，需要扫码」**正文里一个链接都没有**。
  //   成因是当时这两档判决各自把地址拼进第二个参数（`${why} → ${scanHint(qr)}`），而"通用"那条
  //   不带 URL 的告警先把 30 分钟冷却用掉了 ⇒ 紧随其后带 URL 的专用告警被静默吞掉。
  //   收口之后：这两档只说**为什么**，地址由 alertNeedScan 生成 —— "漏给 URL"这个错误在结构上消失。
  // ⚠️ 这里只钉"本函数不该自带文案"。"alertNeedScan 的正文必须带能点开的地址"在
  //   notify-mail.test.js 接线⑤ 钉着；**同一判据不写两遍**（本仓为两份拷贝漂移栽过一整天）。
  //   STUCK_SRC 已去注释 ⇒ 不会踩"裸标识符被注释命中"那个自指坑。
  assert.ok(STUCK_SRC.includes('alertNeedScan('), '★ 两档判决都走统一出口');
  assert.ok(!STUCK_SRC.includes('scanHint('),
    '★ checkSessionStuck 不该自己拼扫码文案 —— 那样"这一支忘了给地址"就能再发生一次');
});

test('① 只喊一次：之后的每一轮都不再弹、不再拉、不再写', () => {
  const h = makeHarness();
  h.checkSessionStuck('red');
  h.backdate(ISO + 60 * 1000);
  h.checkSessionStuck('red');
  for (let i = 0; i < 5; i++) assert.equal(h.checkSessionStuck('red'), false);
  assert.equal(h.calls.alerts.length, 1, '★ 冻结那一刻已经喊过人了');
  assert.equal(h.calls.qr, 1, '扫码页是幂等的，不许一轮拉一个');
  assert.equal(h.calls.health.length, 1);
});

test('① 反噬对照：抹掉顶部那句守卫，冻结期间会"清零 → 再攒满 → 再喊一次"', () => {
  // 坏性质长这样：冻结期间 sign 抖一下（或会话文件被 KickNT 删掉）⇒ 清零分支把 sessionStuckAlerted
  //   抹回 false（而冻结旗还立着）⇒ 30 分钟后再弹一次。冻结那一刻已经喊过人，重复喊只稀释它。
  const guardLine = 'if (sessionStuckProven) return false;';
  const noGuard = STUCK_SRC.split(NL).filter((l) => l.trim() !== guardLine).join(NL);
  assert.notEqual(noGuard, STUCK_SRC, '★ 那句话没被抹掉 ⇒ 本对照什么都没测（改名前先修这里）');

  const walk = (src) => {
    const h = makeHarness({ src });
    h.checkSessionStuck('red');
    h.backdate(ISO + 60 * 1000);
    h.checkSessionStuck('red');     // 冻结 + 喊一次
    h.flags.netErr = true;
    h.checkSessionStuck('red');     // 清零分支：把 alerted 抹掉
    h.flags.netErr = false;
    h.backdate(ISO + 60 * 1000);
    h.checkSessionStuck('red');     // 又攒满 ⇒ ?
    return h.calls.alerts.length;
  };

  assert.equal(walk(noGuard), 2, '抹掉守卫 ⇒ 第二次喊（这就是原来那个坏性质）');
  assert.equal(walk(STUCK_SRC), 1, '★ 有守卫 ⇒ 仍只喊一次');
});

test('① 卡死兜底不去碰 deadSessionProven（两面旗证据不同源）', () => {
  // 混用会让"冻结的依据"与"气泡里的说明"脱钩：一个是 [Kick] 晚于最后一次登录成功，
  //   一个是 sign 干净却连不上。本仓为这种漂移栽过（陈旧 kick / 两份 OK_RE 各一次）。
  assert.ok(!STUCK_SRC.includes('deadSessionProven'),
    'checkSessionStuck 里不该出现 deadSessionProven');
});

test('① 起扫码页必须走收口函数（静态钉，沙箱绊线的上游）', () => {
  // 2026-09-28：两档判决（被顶号 / 卡死兜底）都改成调 startScanPage()，因为它要显式传
  //   `uin` 与 `dataDir` —— 那两样是「清死会话」按钮能不能用的前提，漏传 ⇒ 按钮点了报
  //   "没被告知数据目录"（安全，但功能等于没有）。
  //   ⚠️ 这条是**静态**钉（沙箱那条只证明"跑的时候没调 startQrServe"，改不出错误参数它也不响）；
  //   两条一起才既管"走哪条路"又管"拦住裸调"。STUCK_SRC 已去注释，不会踩"裸标识符被注释命中"的坑。
  assert.ok(STUCK_SRC.includes('startScanPage()'),
    '★ checkSessionStuck 里看得见 startScanPage() 这个调用');
  assert.ok(!STUCK_SRC.includes('startQrServe('),
    '★ checkSessionStuck 里没有裸的 startQrServe( —— 那会绕过 uin/dataDir，按钮静默失效');
});

test('② 接线：冻结守卫在冷却门之前（否则会被 login-loop 那一支绕过去）', () => {
  const dead = bodyOf(SRC, 'checkDeadSession');
  assert.ok(dead, '取到 checkDeadSession 函数体');
  const m = dead.indexOf("if (sessionStuckProven) return { reason: 'session-stuck-proven', noRestart: true");
  assert.ok(m >= 0, '★ checkDeadSession 认得卡死兜底冻结，返回 noRestart');
  // ⚠️ 锚点必须是**代码行**，不能是裸标识符：注释里提一句 `SIGN_CHECK_COOLDOWN` 就会让
  //   indexOf 提前命中 ⇒ 断言恒真、变成摆设。本仓有 gate-vacuity-check 那条教训，这里当场栽过一次
  //   （第一版用的裸名字，把守卫搬到冷却门之后居然照样绿）。
  const iCooldown = dead.indexOf('lastDeadSessionHandledAt < SIGN_CHECK_COOLDOWN) return false');
  const iScan = dead.indexOf('const r = scanDeadSession();');
  assert.ok(iCooldown > 0 && iScan > 0, '两个锚点都在（名字改了就更新这里）');
  assert.ok(m < iCooldown, '★ 守卫在冷却门之前 —— 冷却一开本函数就 return false，落到会重启的 login-loop 支');
  assert.ok(m < iScan, '守卫在扫描之前（冻结期间连日志都不必扫）');
});

test('② 接线：复位点只有一处 —— healthCheck 绿档，且在 snapshot 之后', () => {
  const hc = bodyOf(SRC, 'healthCheck');
  assert.ok(hc, '取到 healthCheck 函数体');
  const iRelease = hc.indexOf('sessionStuckProven = false');
  const iGreen = hc.indexOf("if (loginKey === 'green') {");
  const iSnap = hc.indexOf('snapshotIfChanged');
  assert.ok(iGreen > 0 && iSnap > 0, '两个锚点都在（名字改了就更新这里）');
  assert.ok(iRelease >= 0, '★ 绿档里有复位（否则一次误判就永久冻结，只能重启 watch 才解得开）');
  assert.ok(iRelease > iGreen, '复位挂在绿档里');
  assert.ok(iRelease > iSnap,
    '复位点在 snapshotIfChanged **之后**（watch-selfheal.test.js 钉了这个间距，插中间会把那个钉子撑破）');

  // ── 扫码页：**绿档里不许再收摊**（2026-10-02 常驻，本条从前钉的是反过来的那句话）──
  //   从前这里是 `assert.ok(hc.includes('stopQrServe()'))`：登录成功即收摊，免得挂着一张过期的码。
  //   那天之后改了主意，理由是**那条旧规则恰好会在最需要页面的一刻把页面关掉**：2026-10-02 的实事
  //   是 LLBot 陷在死会话恢复循环里、**一张码都不产生**，而 watch 判的是"有歧义"档（不是这两档冻结）
  //   ⇒ 旧规则下页面根本不会出现，而那上面「清死会话 + 重出码」是唯一能救它的东西（见 qr-serve.js 文件头）。
  //   代价（页面上那张早就过期的码）改由页面自己承担：绿档结论是 idle、横幅翻成"✅ 不需要扫码"、
  //   码被藏起来。于是**这两条判据一起才成立** —— 一句"常驻"没配上面那些，就是在挂一张骗人的码。
  //   ⚠️ 区间用**下一条真代码**收尾（`const dead = llbotGone …`），不估长度：估错了区间就恒真、断言变摆设
  //      （本仓 gate-vacuity-check 那条教训）。hc 已去注释 ⇒ 不会踩"裸标识符被注释命中"。
  const iDead = hc.indexOf('const dead = llbotGone ? null : checkDeadSession(');
  assert.ok(iDead > iGreen, '绿档块的结束锚点在（改了就更新这里）');
  assert.ok(!hc.slice(iGreen, iDead).includes('stopQrServe()'),
    '★ 绿档里**不许**收摊 —— 常驻的要点就是"登录成功也照挂着"（谁把 stopQrServe() 塞回来，这条红）');
});

test('② 接线：扫码页在启动段常驻、在退出路径收摊（2026-10-02 常驻）', () => {
  // 常驻的两个端点缺一不可：启动时不拉 = 常驻根本没发生；退出时不收 = 那句 import 变成死引用，
  //   而且"谁在用 :3099"就没有交代（页面托在 watch 进程里，进程一走端口本来也会没，但那是巧合不是设计）。
  // ⚠️ 位置用**区间**判，不用 `indexOf('const qr = startScanPage();')`：本文件里那串字样
  //   在别的判决分支里也出现过（缩进不同、更靠前），indexOf 会命中**它们** ⇒ 断言看着在管"启动段"，
  //   其实管的是别处，删掉启动段那次调用照样绿（写本条时当场栽过：变异 M10 没变红才发现）。
  //   区间两头都是**真代码行**：loadCheckpoint() 之后、首轮 healthCheck() 之前 —— 只有启动段落在这里。
  const iCp = CODE.indexOf('\nloadCheckpoint();');
  const iFirstHealth = CODE.indexOf('\nhealthCheck();');
  const iStart = CODE.lastIndexOf('startScanPage();');
  assert.ok(iCp > 0 && iFirstHealth > iCp, '区间两头的锚点都在（改了就更新这里）');
  assert.ok(iStart > iCp && iStart < iFirstHealth,
    '★ 启动段调了 startScanPage()（走收口函数，不是裸调 startQrServe）：必须在 loadCheckpoint() 之后、'
    + '首轮 healthCheck() 之前 —— 页面不依赖登录态，先摆上比先判登录态有用');
  assert.ok(CODE.includes('stopQrServe();'),
    '★ 退出路径收摊 —— stopQrServe 不是死引用（import 了却没人用就是谎）');
});

test('② qr-serve 两个函数都引进来、且真的导出', () => {
  assert.ok(CODE.includes("const { startQrServe, stopQrServe } = require('./qr-serve')"),
    '只引 startQrServe ⇒ stopQrServe 是 ReferenceError（登录成功那一刻才炸）');
  const qr = require('./qr-serve');
  assert.equal(typeof qr.startQrServe, 'function');
  assert.equal(typeof qr.stopQrServe, 'function');
});

// ⚠️ 不在这里重复"已冻结时不弹通用气泡"那两条 —— 它们在 llbot-process.test.js 里钉着
//   （同一判据两份拷贝只改一份就是没改，本仓栽过；要改一起改）。
