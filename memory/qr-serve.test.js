// 回归测试：扫码页（memory/qr-serve.js）
//
// 这个模块存在的唯一理由是 2026-09-20 那次掉线：LLBot 落盘的 login-qrcode.png 只有 147×147
//   （68 字符 ≈ version 4 ⇒ ~4.4 px/模块），手机相机读不出，人扫了十几分钟扫不上。
//   qr-serve 把**同一个 token**重编码成 900×900 再递出去。所以本测试钉的是这几件事：
//     ① token 抽得对（语义不能被悄悄改坏）
//     ② **页面/接口一个字都不泄 token**（它等同登录凭据，见文件头 ②）
//     ③ 真的重渲染成了 900×900（不是"我以为渲染了"）
//     ④ 【2026-09-28 加】页面本身读得顺（viewport / 尺寸 / 不承诺换码时间）
//        —— ② 拆除后这页**只在 PC 上打开**，"手机打开它"那条路没了（见文件头「暴露面」与
//        docs/cyx-chat-pitfalls.md 的 `## 2026-10-02 ★ 拆掉 ②`）；但"手机相机照着屏幕扫"
//        仍然要求码大、字大、别承诺换码时间，所以这几条断言照旧成立、留着不撤。
//     ⑤ 【2026-09-28 加】「清死会话 + 重出码」这个**会动手**的口子：口令、只 POST、冷却、没回调时不给按
//        —— 按钮改成这个语义之后，"能不能按"就**得两件事都齐**：能重启 **且** 能清死会话。
//        只齐一半 = 一个点下去稳定报错的钮（本页原则就是"不给点了没反应的钮"），C⑤' 钉这一档。
//     ⑥ 【2026-09-28 加】绑两张网卡时，掉一张不能把另一张也带走
//     ⑦ 【2026-09-28 加】**「清死会话」这个不可逆动作必须真的只在拿到 dataDir 时才接上**
//        —— 默认是拒绝执行的闸门。这条不是洁癖：那个默认值指向
//        `D:/LLBot/bin/llbot/data/qq-session-3981196346.json`，即"重启免扫码"的唯一凭据，
//        一次误清 = 一次人工扫码（写这条时正撞上：本测试跑一遍就会把它改掉）。
//
// 用法（在 cyx-chat/ 下）：node memory/qr-serve.test.js
// 注意：partB~D 会真起 HTTP 服务，**一律显式传 hosts**（都落在回环段）。生产上 startQrServe
//   现在**只绑 127.0.0.1**（②「随手救」那条 Tailscale 绑定 2026-10-02 已拆，见 qr-serve.js 文件头
//   「暴露面」），所以传 hosts 不再是"为了别把页面挂上 tailnet"，而是为了走**多地址 / 掉一张网卡**
//   那两条分支：机制还在（一个地址一个 server，坏的那张只清自己那一份），只是生产上恒为单元素、
//   只有测试会走到。多出来的那张用 203.0.113.7（TEST-NET-3，实测 EADDRNOTAVAIL）—— 它是
//   **确定性**的绑不上，用来注入"掉一张网卡"。

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const {
  latestQrContent, startQrServe, stopQrServe,
  verdictOf, REFRESH_S, STALE_EXTRA_S, REQUEUE_COOLDOWN_MS,
} = require('./qr-serve');
const { DEFAULT_DATA_DIR: LLBOT_DATA_DIR } = require('./dead-session-detect');

// 线上会话文件的**陪跑哨兵**：整个测试跑完，那个目录里 `.dead-` 的数量一个都不许变。
//   比"记得别写错"可靠 —— 把"测试绝不碰线上凭据"变成一条会红的断言（见文件头 ⑦）。
function deadFiles() {
  try { return fs.readdirSync(LLBOT_DATA_DIR).filter(f => f.includes('.dead-')).sort(); }
  catch { return null; }   // 目录不在（不是本机）⇒ 哨兵自动失效，不误报
}

let failed = 0;
function check(label, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? '✅' : '❌'}    ${label}`);
  if (!ok) console.log(`      期望 ${JSON.stringify(want)} / 实得 ${JSON.stringify(got)}`);
}

const LOOP = ['127.0.0.1'];
const TEST_PORT = 3097;
const PAGE_WAIT_MS = 4000;

// 造一份合成日志。内容行放后面，前面垫够 1024 字节（模块要求 size ≥ 64，真实日志也都很长）。
function mkLog(dir, name, lines) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'x'.repeat(2048) + '\n' + lines.join('\n') + '\n');
  return p;
}
const line = (ts, content) =>
  `${ts} [I] qq-protocol 或浏览器打开二维码网址: https://api.2dcode.biz/v1/create-qr-code?data=${content}`;

async function waitUp(url) {
  for (let i = 0; i < PAGE_WAIT_MS / 100; i++) {
    try { await fetch(`${url}/state`); return true; } catch { await new Promise(s => setTimeout(s, 100)); }
  }
  return false;
}

// 把页面里那段 verdictText **真抽出来跑** —— 用户看到的是它跑出来的字，不是模板源码。
//   这张页面是纯字符串模板、没有 DOM，所以能跑的只有这个纯函数（它只依赖两个常量）。
//   抽不出来就返回 null，由调用方**报红**而不是静默跳过 —— 静默跳过正是空断言的温床。
function extractVerdictText(page) {
  const consts = page.match(/const REFRESH_S=\d+, STALE_EXTRA_S=\d+, LOGIN_CHECK_S=\d+;/);
  const fn = page.match(/function verdictText\(s\)\{[\s\S]*?\n\}/);
  if (!consts || !fn) return null;
  try {
    return new Function(`${consts[0]}\n${fn[0]}\nreturn verdictText;`)();
  } catch { return null; }
}

// ══ A. token 抽取语义 ══════════════════════════════════════════════════
function partA() {
  console.log('════ A. token 抽取（合成日志，不碰线上）════\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-a-'));
  try {
    // A① 核心一条：编码值里**同时**出现裸 `+` 与 `*`。
    //   裸 `+` 是关键 —— `new URL().searchParams` 会把它解成**空格**（query 串的 legacy 规则），
    //   decodeURIComponent 不会。token 一旦被改成空格，码就永远扫不动、且极难归因。
    mkLog(dir, 'llbot-2026-9-20 06-00-00.log', [
      line('2026-09-20 06:00:00', 'https%3A%2F%2Fq.qq.com%2Fqrcode%3Fk%3Dabc+def*ghi'),
    ]);
    const r = latestQrContent({ logDirs: [dir], now: new Date('2026-09-20 06:01:00').getTime() });
    check('   A① 裸 `+` 保持为 `+`（**不是空格**）、`*` 保持为 `*`',
      r.content, 'https://q.qq.com/qrcode?k=abc+def*ghi');
    check('   A① 顺势：%2B 也解成 `+`',
      latestQrContent({ logDirs: [dir], now: new Date('2026-09-20 06:01:00').getTime() }).content.includes('+'), true);

    // A② 多份日志取**最新**那条（不是最新那个文件里的第一条）
    mkLog(dir, 'llbot-2026-9-20 05-00-00.log', [
      line('2026-09-20 05:00:00', 'https%3A%2F%2Fold-aaa'),
      line('2026-09-20 05:30:00', 'https%3A%2F%2Fold-bbb'),
    ]);
    mkLog(dir, 'llbot-2026-9-20 06-00-00.log', [
      line('2026-09-20 06:10:00', 'https%3A%2F%2Fnew-ccc'),
    ]);
    check('   A② 跨日志取时刻最新的一条', latestQrContent({ logDirs: [dir], now: Date.now() }).content, 'https://new-ccc');

    // A③ 解出来不像链接就当没看见（防日志里出现别的 data= 行）
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-a2-'));
    mkLog(dir2, 'llbot-x.log', [line('2026-09-20 06:00:00', 'not-a-url-just-text')]);
    check('   A③ 解出来不是 https:// 的 ⇒ 当没看见', latestQrContent({ logDirs: [dir2], now: Date.now() }).content, null);
    fs.rmSync(dir2, { recursive: true, force: true });

    // A④ 目录不存在 ⇒ 给出**理由**而不是崩（watch 在健康检查主循环里调它）
    const r4 = latestQrContent({ logDirs: ['D:/definitely/not/here'], now: Date.now() });
    check('   A④ 目录不存在 ⇒ content=null 且有 reason，不抛',
      { content: r4.content, hasReason: !!r4.reason }, { content: null, hasReason: true });
    console.log('');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// ══ A'. 纯函数：码龄结论 ═══════════════════════════════════════════════
function partAp() {
  console.log('════ A\'. 码龄结论（纯函数）════\n');

  // —— 换码周期这条线：REFRESH_S 走过两次错。
  //    第一次取 181（"实测稳定 181s"，来源不可考，后被改成 122）；第二次取 122+40=162 ——
  //    后者**盖不住被顶号那一档实测的 181/182 秒**，于是"只是慢"被判成"八成卡住了"，
  //    而页面会把人推向那个**会动手**的按钮（09-28：3 次白按，每次都作废了人正在扫的码）。
  //    这条断言把**实测样本**钉在源码里：谁把 REFRESH_S 收回 182 以下，它立刻红。
  const SAMPLES = [121, 123, 122, 123, 123, 123, 181, 182];   // 2026-09-28 逐条数 LLBot 日志得来
  check("   A'① 实测样本（最慢 182s）一个都不该判 overdue/stale —— 阈值必须盖住真实最慢档",
    SAMPLES.filter(s => verdictOf(s) !== 'fresh'), []);
  check("   A'① 真卡住要等够久才喊（≥5 分钟；晚说无害，误报会让人拿着码白扫）",
    REFRESH_S + STALE_EXTRA_S >= 300, true);
  check('   A\'① 正好 ' + REFRESH_S + ' 秒仍是 fresh（边界含在内）', verdictOf(REFRESH_S), 'fresh');
  check('   A\'① ' + (REFRESH_S + 1) + ' 秒起 overdue', verdictOf(REFRESH_S + 1), 'overdue');
  check('   A\'① ' + (REFRESH_S + STALE_EXTRA_S) + ' 秒仍是 overdue（还在余量内）',
    verdictOf(REFRESH_S + STALE_EXTRA_S), 'overdue');
  check('   A\'① ' + (REFRESH_S + STALE_EXTRA_S + 1) + ' 秒起 stale（该按按钮了）',
    verdictOf(REFRESH_S + STALE_EXTRA_S + 1), 'stale');
  check('   A\'① 没有码可判时是 unknown，不是 fresh（不许把"没拿到码"说成"码很新"）',
    [verdictOf(-1), verdictOf(null), verdictOf(undefined)], ['unknown', 'unknown', 'unknown']);

  // ⚠️ 这里原本有一整组 A'② —— 测 `tailscaleIPv4()` 按**网段**（100.64.0.0/10）认 Tailscale 网卡，
  //   那是 ②「随手救」的底座。**2026-10-02 随 ② 一起删了**：函数本身已不在 qr-serve.js 里，
  //   断言跟着走是必然的（留着会连 require 都过不去）。
  //   ⚠️ 别以为"删测试 = 少了一层保护"而把它加回来：它保护的那条路（把扫码页挂上 tailnet）
  //   现在**不该存在**。谁要恢复，先看 docs/cyx-chat-pitfalls.md 的 `## 2026-10-02 ★ 拆掉 ②`。
  console.log('');
}

// ══ B. HTTP 面（真起服务）══════════════════════════════════════════════
async function partB() {
  console.log('════ B. HTTP 面（真起服务，端口 ' + TEST_PORT + '）════\n');
  const r1 = startQrServe({ port: TEST_PORT, hosts: LOOP });
  check('   B① startQrServe 返回 url（回环，向后兼容）', r1.url, `http://127.0.0.1:${TEST_PORT}`);
  // B② 幂等 —— **这条抓出过一个真 bug**：判据原先是 `server.listening`，而 listen() 是异步的，
  //   同步紧接着的第二次调用看到 listening 仍是 false ⇒ 再建一个 server 抢同端口 ⇒ EADDRINUSE
  //   ⇒ on('error') 把引用置空（连第一个好着的那个一起丢）。所以这里**必须同步**紧接着调，
  //   把"尚未 listen 完"这个窗口也测到 —— 只在服务起来之后再调就漏掉了那个窗口。
  const r2 = startQrServe({ port: TEST_PORT, hosts: LOOP });
  check('   B② 幂等（listen 完成前就再调）：不重开', r2.started, false);
  check('   B② 此时如实说"正在监听中"（还没 listen 完，不能说已在运行）', r2.note, '正在监听中');

  if (!await waitUp(r1.url)) {
    console.log('❌    B③ 服务在 4 秒内没起来（端口被占？）—— 后面几项跳过');
    failed++; stopQrServe(); return;
  }

  // B②' 起来之后再调：此时才该说"已在运行"
  const r2b = startQrServe({ port: TEST_PORT, hosts: LOOP });
  check("   B②' 幂等（listen 完成后）：started=false + note=已在运行",
    { started: r2b.started, note: r2b.note }, { started: false, note: '已在运行' });

  // B③ 页面：200 + html，且**不含 QR token**
  const page = await (await fetch(r1.url + '/')).text();
  check('   B③ 首页 200 且是 html', /^<!doctype html>/i.test(page.trim()), true);
  check('   B③ 首页**不含** token（无 api.2dcode.biz、无 data= 键）',
    { a: page.includes('api.2dcode.biz'), b: /\bdata=/.test(page) }, { a: false, b: false });
  // ⚠️ 这条原来是 `page.includes('127.0.0.1') && page.includes('扫码')`，而那个 `127.0.0.1` 是
  //   **被"手机上打开：<a href=…>"那一行捎带印出来的**（没绑 Tailscale 时 phoneUrl 就退回回环）。
  //   ⇒ 老断言一直在为一个副产物背书，根本不是它自己说的"人话操作指引"。② 拆掉之后那行没了，
  //   `127.0.0.1` 随之消失 —— 红的不是页面变差了，是**断言写错了对象**。
  //   现在改钉真正的指引：怎么说扫码 + 那个会动手的钮叫什么名字（这两样才是页面上要读到的东西）。
  check('   B③ 首页给的是**人话操作指引**（怎么扫 + 按钮叫什么）',
    page.includes('手机 QQ 扫') && page.includes('清死会话 + 重出码'), true);
  // B③ 反向，也是 ② 拆除的**正面证据**：页面上不该再出现任何 Tailscale 段地址。
  //   （正向断言"含 127.0.0.1"管不住这个 —— 它只能证明有个地址，证不了"没有第二个"。）
  check('   B③ 页面上不再出现 Tailscale 段地址（② 拆干净了的正面证据）',
    /100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(page), false);

  // B③' 【手机可用性】—— 这张页面主要是**在手机上看**的，两条硬要求：
  //   ① 没有 viewport meta 时，手机按 ~980px 虚拟宽度排版再整体缩小，码只占屏宽 ~40%，扫不动；
  //   ② 尺寸写死 520px 会在 390px 宽的手机上溢出。
  //   首版两条都漏了（页面原是为 PC 写的），所以这条不是美化，是功能。
  check('   B③\' 有 viewport meta（没有它手机把码缩到扫不动）',
    /<meta\s+name="viewport"\s+content="width=device-width/.test(page), true);
  check('   B③\' 二维码宽度用 vw 自适应（不是写死 520px 那种在手机上会溢出的）',
    /img\{width:min\(\d+px,\d+vw\)/.test(page), true);

  // B③'' 【不承诺换码时间】—— 码是服务端驱动换的，本地没有任何定时器能让它准时。
  //   旧版页面上写"下一张 Ns 后"，卡住时它一边数到 0 一边永远不换 ⇒ 页面在撒谎。
  //   ⚠️ 这条**不能只查静态 HTML**：旧版的倒计时是 JS 拼出来的（'下一张 '+s.nextIn+'s 后'），
  //      静态字符串里根本找不到"下一张"三个字后面跟着数字 ⇒ 那种断言恒真。
  //      （第一版就是这么写的，变异测试里"把谎话加回去"竟然不红，才发现是摆设。）
  //   所以这里把页面里那段 verdictText 抽出来**真跑**，看用户实际会看到什么字
  //   （另一条行为断言 —— /state 不许再给 nextIn —— 在 B④，因为它要用到 st）。
  const vt = extractVerdictText(page);
  if (!vt) {
    console.log('❌    B③\'\' 抽不出页面里的 verdictText —— 下面的行为断言做不了（页面结构变了？）');
    failed++;
  } else {
    check('   B③\'\' 正常态渲染出的是"这张码 N 秒前生成"（陈述事实，不预测）',
      /这张码 10 秒前生成/.test(vt({ verdict: 'fresh', age: 10 }).t), true);
    check('   B③\'\' 正常态**不出现**任何"下一张 Ns 后"式倒计时（真跑出来的字，不是静态找串）',
      /下一张\s*\d+\s*s?\s*后/.test(vt({ verdict: 'fresh', age: 10 }).t), false);
    check('   B③\'\' 卡住态明说要人点「清死会话 + 重出码」—— 且说清按了就作废当前这张',
      /清死会话 \+ 重出码/.test(vt({ verdict: 'stale', age: REFRESH_S + STALE_EXTRA_S + 1 }).t) &&
      /作废/.test(vt({ verdict: 'stale', age: REFRESH_S + STALE_EXTRA_S + 1 }).t), true);
    check('   B③\'\' 拿不到码时染红并说出门道（不许把"没码"显示成正常）',
      vt({ verdict: 'unknown', age: -1, msg: '日志里还没有二维码行' }).c, 'bad');
    // 【2026-10-02 常驻新增】idle = 登录态是绿的。这时日志里那张码是**上一轮登录的残骸**，
    //   按码龄判会得到"已经 N 分钟没换过码、八成卡住了"——**对着一份登着的好系统喊故障**，
    //   而它指向的是那个**不可逆**的按钮。所以 idle 档一个字都不许说（顶部横幅会讲登录态）。
    //   变异检验：把 verdictOf 里 `if (loggedIn) return 'idle'` 删掉 ⇒ B④ 的 idle 那条与这里的
    //   C⑧（green ⇒ verdict idle）一起变红。
    check('   B③\'\' idle（登录着）⇒ 不拿码龄下结论、更不许出现"卡住了"那类词',
      { t: vt({ verdict: 'idle' }).t, c: vt({ verdict: 'idle' }).c, alarm: /卡住|八成|作废/.test(vt({ verdict: 'idle' }).t) },
      { t: '', c: '', alarm: false });
  }
  // B③'' innermost：idle 时把那张残骸码**藏起来** —— 摆着一张扫了没用的码只会招人真去扫。
  //   这条只能静态钉（tick 要 DOM 才跑得起来），所以锚点用**整行代码**、且当场做变异：
  //   把 'none':'block' 换成 'block':'none' ⇒ 这里必须红（片面的"含某串"断言挡不住方向写反）。
  check('   B③\'\'\' idle 时页面把码藏起来（wrap 的 display 由 idle 决定，方向不许反）',
    page.includes("document.getElementById('wrap').style.display=idle?'none':'block';"), true);

  // B③''' 【发出去的页面脚本必须真的能跑】—— 2026-09-28 现场：lzt 在手机上打开 100.76.205.5:3099
  //   **不出码**，页面永远停在"连接中…"、二维码位置是个裂图。根因不是网络（手机到 :3099 的 TCP
  //   实测是通的，netstat 里看得见那条连接），而是**递出去的 <script> 本身就是坏代码**：
  //   这页由模板字面量拼出，而「清死会话」那个 confirm() 的文案是单引号字符串、里面写了 \n
  //   ⇒ 模板字面量当场把它变成**真换行** ⇒ 浏览器 SyntaxError ⇒ 整段脚本一行都不执行
  //   （既不轮询 /state，也不给 <img> 赋 src —— 所以症状是"没码 + 一直连接中"）。
  //   ⚠️ 当时守卫全绿，因为它们查的都是**源码里的字符串**，没有一条把**递出去的页面**当代码编译过。
  //   这条就是补那一刀：从真服务取回的 HTML 里抽出 <script>，用 vm 真编译一次。
  let pageJsErr = null;
  try { new vm.Script(page.match(/<script>([\s\S]*?)<\/script>/)[1]); }
  catch (e) { pageJsErr = e.message; }
  check('   B③\'\'\' 递出去的页面脚本能过语法检查（模板里写 \\n 会变真换行，把整段 JS 毒哑）',
    pageJsErr, null);

  // B④ /state：JSON，且**只给长度不给 token**
  const st = await (await fetch(r1.url + '/state')).json();
  check('   B④ /state 有 ok/age/hiRes/verdict/canRequeue 必需键（+常驻新增的 login/requeueWhy）',
    ['ok', 'age', 'hiRes', 'verdict', 'canRequeue', 'login', 'requeueWhy'].every(k => k in st), true);
  const stRaw = JSON.stringify(st);
  check('   B④ /state **不含** token 明文（无 api.2dcode.biz / 无 k=）',
    { a: stRaw.includes('api.2dcode.biz'), b: /[?&]k=/.test(stRaw) }, { a: false, b: false });
  check('   B④ urlHint 至多说"token N 字符"，不给值',
    st.urlHint === '' || /^ · token \d+ 字符$/.test(st.urlHint), true);
  check('   B④ hiRes=true（qrcode 依赖在 cyx-chat/node_modules 里）', st.hiRes, true);
  check('   B④ 没注入回调 ⇒ canRequeue=false（按钮该是灰的，不能给个点了没反应的钮）',
    st.canRequeue, false);
  // B④' 倒计时的**唯一数据来源**就是它。只要 /state 不给"还有多少秒换下一张"，
  //   页面就算想承诺也没得承诺（B③'' 那条行为断言是它的下游）。
  check('   B④\' /state 不再给 nextIn（那个字段就是"下一张 Ns 后"的唯一来源）', 'nextIn' in st, false);

  // B⑤ /qr.png：真的是 PNG，且真的 900×900（读 IHDR 的宽高，不做"我以为"）
  const png = Buffer.from(await (await fetch(r1.url + '/qr.png')).arrayBuffer());
  const isPng = png.length > 24 && png.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  check('   B⑤ /qr.png 返回 PNG 魔数', isPng, true);
  if (isPng) {
    const w = png.readUInt32BE(16), h = png.readUInt32BE(20);
    // 900 是"手机扫得动"的那条线（147 原图 = 4.4px/模块，会糊）；若退回镜像原图，宽高不会是 900。
    check('   B⑤ 尺寸 900×900（不是退回的 147×147 原图）', { w, h }, { w: 900, h: 900 });
  } else {
    const why = await (await fetch(r1.url + '/qr.png')).text().catch(() => '');
    console.log('      实际返回：' + why.slice(0, 120));
  }

  // B⑥ 未知路径 404（别把 watch 的别的路由吃进来）
  check('   B⑥ 未知路径 404', (await fetch(r1.url + '/nope')).status, 404);

  // B⑦ 【会动手的口子】没回调时：任何请求都不许把"重启"这件事碰响
  const noTok = await fetch(r1.url + '/requeue', { method: 'POST' });
  check('   B⑦ 无口令 POST /requeue ⇒ 403（防别的网页盲发）', noTok.status, 403);
  const badTok = await fetch(r1.url + '/requeue?t=deadbeef', { method: 'POST' });
  check('   B⑦ 错口令 ⇒ 403', badTok.status, 403);
  const got = await fetch(r1.url + '/requeue?t=x');
  check('   B⑦ GET 不受理（只能 POST）⇒ 405', got.status, 405);

  stopQrServe();
  console.log('');
}

// ══ C. 「清死会话 + 重出码」口子（注入替身）══════════════════════════════
// 这个按钮背后是**两件事、有严格先后**：先清死会话（不可逆改名），再重启 LLBot。
//   顺序反了没用（死会话还在，重启回到同一条死循环）；只做后者更是 09-28 那 3 次白按的形状。
async function partC() {
  console.log('════ C. 清死会话 + 重出码（注入替身）════\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-c-'));
  const order = [];
  const r1 = startQrServe({
    port: TEST_PORT, hosts: LOOP,
    uin: '3981196346', dataDir: dir,
    // ⚠️ 2026-10-02 起「能不能按」多了**第三件事**：此刻确实登不上（pressVerdict 认 red/yellow）。
    //   不给它，这一档再齐也只是"按钮灰着"——所以下面每条要断言 canRequeue=true 的用例都得注入它。
    //   真实来源是 watch 的 lastLoginInfo（判据 owner 是 llbot-login-state.js），这里给个红的替身。
    getLoginState: () => ({ state: 'red', text: '⚠ 测试替身：LLBot 登不上', at: Date.now() }),
    onQuarantine: ({ dataDir: d, uin: u }) => {
      order.push(['q', d, u]);
      return { ok: true, existed: true, src: 's', dst: 'd', note: '已改名 qq-session-3981196346.json.dead-20260928（替身）' };
    },
    onRequeue: async () => { order.push(['r']); return '已开始重启 LLBot（测试）'; },
  });
  if (!await waitUp(r1.url)) { console.log('❌    C 服务没起来，跳过'); failed++; stopQrServe(); return; }

  // 口令从**页面里**取 —— 就是浏览器拿它的方式（不是从模块内部偷，否则测不出"页面真带着它"）
  const page = await (await fetch(r1.url + '/')).text();
  const m = page.match(/const CTRL=("[0-9a-f]{32}");/);
  check('   C① 页面里带着一枚 32 位十六进制控制口令（浏览器就是从这里拿的）', !!m, true);
  const tok = m ? JSON.parse(m[1]) : '';

  check('   C② 注入回调后 /state 说 canRequeue=true', (await (await fetch(r1.url + '/state')).json()).canRequeue, true);

  // C③ 顺序：清死会话**必须排在重启之前**，且两个参数要的是 watch 传进来的那两个
  //    （uin 写错 ⇒ 改名改的是别的号；dataDir 写错 ⇒ 改了个寂寞还说"已清掉"）
  const ok = await fetch(`${r1.url}/requeue?t=${tok}`, { method: 'POST' });
  const okBody = await ok.json();
  check('   C③ 带对口令 ⇒ 200', { status: ok.status, ok: okBody.ok }, { status: 200, ok: true });
  check('   C③ 先清死会话、后重启（顺序钉死），参数就是传进来的 dataDir + uin',
    order, [['q', dir, '3981196346'], ['r']]);
  check('   C③ 两句话都带给页面（人要知道清没清、重启有没有开始）',
    okBody.msg.includes('已清掉死会话') && okBody.msg.includes('已开始重启 LLBot（测试）'), true);

  const again = await fetch(`${r1.url}/requeue?t=${tok}`, { method: 'POST' });
  check('   C④ 冷却期内再点 ⇒ 429，且**两件事都不再跑**（连点＝再毁一次会话）',
    { status: again.status, order: order.length }, { status: 429, order: 2 });
  check('   C④ 429 里说清了还要等多久',
    new RegExp(`等 \\d+ 秒`).test((await again.json()).msg), true);
  check('   C④ 冷却是个**分钟级**的数（重启本身要一分钟，太短等于没冷却）',
    REQUEUE_COOLDOWN_MS >= 60 * 1000, true);

  // C⑤ 【结构性保险】没给 dataDir ⇒ 默认是**拒绝执行**的闸门 ⇒ 500，且**不许重启**。
  //   这条是整组里最要紧的一条：线上那份会话文件就在默认目录里，任何"忘了注入替身"的调用
  //   （测试、临时脚本、.scratch/qr-now.js）只要走到这里不改名成功就绝不能往下走 ——
  //   重启会换掉人正在扫的码，而改名会毁掉免扫码凭据。
  stopQrServe();
  let restarts2 = 0;
  const r2 = startQrServe({
    port: TEST_PORT, hosts: LOOP,
    onRequeue: () => { restarts2++; return '不该被调用'; },
    // onQuarantine 刻意不给；dataDir 也刻意不给
  });
  if (!await waitUp(r2.url)) { console.log('❌    C⑤ 服务没起来，跳过'); failed++; stopQrServe(); return; }
  const tok2 = JSON.parse((await (await fetch(r2.url + '/')).text()).match(/const CTRL=("[0-9a-f]{32}");/)[1]);
  const denied = await fetch(`${r2.url}/requeue?t=${tok2}`, { method: 'POST' });
  const deniedBody = await denied.json();
  check('   C⑤ 没给 dataDir ⇒ 500（不是 200 假报"已清掉"）', denied.status, 500);
  check('   C⑤ **没有继续重启**（这是要点：那一档重启只会白换一张码）', restarts2, 0);
  check('   C⑤ 话里点明是"没被告知目录"，不是含糊的失败',
    /没被告知/.test(deniedBody.msg), true);
  // C⑤' 按钮语义改为「清死会话 + 重出码」之后，"能不能按"就**得两件事都齐**：
  //   能重启（watch 注入的回调）**且**能清死会话（拿到了 dataDir）。只齐一半 = 一个点了必报错的钮，
  //   而本页的原则正是"不给点了没反应的钮"（startQrServe 注释）。这一档正是"只齐一半"的实例。
  //   （此前 canRequeue 只看 requeueFn ⇒ 这个钮会亮着，点下去稳定 500。）
  const st5 = await (await fetch(r2.url + '/state')).json();
  check('   C⑤\' 只给回调没给 dataDir ⇒ 按钮是灰的（半齐 = 亮一个点了必报错的钮）',
    { canRequeue: st5.canRequeue, restarts: restarts2 }, { canRequeue: false, restarts: 0 });
  // C⑤'' 「能不能按」这份判据**只许有一处定义**。第一版写了两份（qrResult 与 /state 各一份），
  //   改了一份 ⇒ 上面那条当场红。这条静态钉的是**形状**（只留一个 `quarantineFn !== noDataDir`），
  //   因为两处调用点在两个函数里，行为断言只跑得住其中一条路。
  {
    const src = fs.readFileSync(path.join(__dirname, 'qr-serve.js'), 'utf8');
    const n = src.split('quarantineFn === noDataDir').length - 1;
    check('   C⑤\'\' 「能不能按」的判据在 qr-serve.js 里只出现一次（两份拷贝必然漂）', n, 1);
    // 2026-10-02 /simplify：这条从前钉的是 `canRequeue: canPress()` 出现两次。现在「能不能按」与
    //   「不能按时为什么」收进同一个 pressVerdict()（一次给出 {ok, why}），两处出口读同一份结果 ——
    //   从前 canPress 判树、requeueWhy 把同一棵树重写一遍，给"能按"加一条就会让页面上那句
    //   "为什么"**静默说错**（而它是唯一的解释）。老的三个函数名一律不许再冒出来。
    check('   C⑤\'\' 判据只有 pressVerdict 一处定义，老的那几个判据函数不许回来',
      { defs: (src.match(/function pressVerdict\(/g) || []).length,
        stale: (src.match(/function (canPress|loginIsBad|requeueWhy)\(/g) || []).length },
      { defs: 1, stale: 0 });
    check('   C⑤\'\' 两处出口都**读它的结果**：qrResult 读 `.ok`，/state 的两条返回路径共用同一份快照',
      { qr: (src.match(/canRequeue: pressVerdict\(\)\.ok/g) || []).length,
        // "能不能按"与"为什么不能按"必须**成对**从同一次调用里出来：
        //   这正是收掉 requeueWhy 的目的 —— 分成两次判，就可能一个说亮、一个说"因为登着"。
        state: (src.match(/canRequeue, requeueWhy,/g) || []).length },
      { qr: 1, state: 2 });
  }

  // C⑥ 给了 dataDir 就真的接上真货 —— 用**临时目录里一份真文件**验，替身测不出这个。
  //   （否则整个功能可能是个只会说"已清掉死会话"的空壳。）
  stopQrServe();
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'qr-c2-'));
  const bogus = path.join(dir2, 'qq-session-3981196346.json');
  fs.writeFileSync(bogus, '{"uin":"3981196346"}');
  const r3 = startQrServe({ port: TEST_PORT, hosts: LOOP, uin: '3981196346', dataDir: dir2, onRequeue: () => '重启（测试）' });
  if (!await waitUp(r3.url)) { console.log('❌    C⑥ 服务没起来，跳过'); failed++; stopQrServe(); return; }
  const tok3 = JSON.parse((await (await fetch(r3.url + '/')).text()).match(/const CTRL=("[0-9a-f]{32}");/)[1]);
  const real = await fetch(`${r3.url}/requeue?t=${tok3}`, { method: 'POST' });
  check('   C⑥ 给了 dataDir ⇒ 真货上岗，文件**真的被改名了**',
    { status: real.status, gone: fs.existsSync(bogus), dead: fs.readdirSync(dir2).filter(f => f.includes('.dead-')).length },
    { status: 200, gone: false, dead: 1 });
  fs.rmSync(dir2, { recursive: true, force: true });

  // C⑦ 口令随 stop 作废：扫码页收摊之后，还开着的旧标签页不该再能驱动 watch
  stopQrServe();
  let restarts3 = 0;
  const r4 = startQrServe({ port: TEST_PORT, hosts: LOOP, dataDir: dir, onQuarantine: () => ({ ok: true, existed: false, note: 'x' }),
    onRequeue: () => { restarts3++; return 'x'; } });
  if (!await waitUp(r4.url)) { console.log('❌    C⑦ 服务没起来，跳过'); failed++; stopQrServe(); fs.rmSync(dir, { recursive: true, force: true }); return; }
  const stale = await fetch(`${r4.url}/requeue?t=${tok}`, { method: 'POST' });
  check('   C⑦ 重启扫码页后，**上一轮的口令作废** ⇒ 403', stale.status, 403);
  check('   C⑦ 旧口令只被拒、没有触发任何动作', restarts3, 0);

  // C⑧ 【2026-10-02 常驻新增】登录态闸门。
  //   为什么非有不可：从前这个按钮只出现在"反正已经坏了"的那两档，现在**常驻** ⇒ 它一直挂在页面上，
  //   而它背后是不可逆地替掉免扫码凭据。所以"能不能按"多了一条判据：此刻**确实登不上**。
  //   两个方向都要钉：绿档**不许**按（按了毁掉一份好凭据），红/黄**必须**能按（那一档正是要清死会话的档）。
  //   ⚠️ 判据只有一份（qr-serve 的 pressVerdict → loginKind，读 watch 递进来的快照）—— 注入的替身就是那条接口。
  //   变异检验：把 loginKind 的 bad 那一档去掉 ⇒ 下面 red 那条变红；把 green 那一档去掉 ⇒ green/verdict 两条变红。
  stopQrServe();
  let loginNow = { state: 'red', text: '⚠ 测试：:3001 端口不通', at: Date.now() };
  let restarts4 = 0;
  const r5 = startQrServe({
    port: TEST_PORT, hosts: LOOP, uin: '3981196346', dataDir: dir,
    onQuarantine: () => ({ ok: true, existed: false, note: '没有会话文件要清' }),
    onRequeue: () => { restarts4++; return '重启（测试）'; },
    getLoginState: () => loginNow,
  });
  if (!await waitUp(r5.url)) {
    console.log('❌    C⑧ 服务没起来，跳过'); failed++; stopQrServe(); fs.rmSync(dir, { recursive: true, force: true }); return;
  }
  const gate = async () => (await (await fetch(`${r5.url}/state`)).json());
  {
    const red = await gate();
    check('   C⑧ red（登不上：端口不通）⇒ 按钮**亮着**（这一档正是要清死会话的档）',
      red.canRequeue, true);
    check('   C⑧ red ⇒ requeueWhy 为空（亮着就不该有"为什么不能按"）', red.requeueWhy, null);
    check('   C⑧ /state 把登录态原样递给页面（state + 人话 + 判了多久）',
      { s: red.login && red.login.state, t: red.login && red.login.text,
        age: typeof (red.login && red.login.ageS) },
      { s: 'red', t: '⚠ 测试：:3001 端口不通', age: 'number' });

    loginNow = { state: 'green', text: '已登录（qq-session-3981196346.json）', at: Date.now() };
    const green = await gate();
    check('   C⑧ ★ green（登着）⇒ 按钮**灰掉** —— 常驻之后它一直挂在页面上，不能靠"手别抖"',
      green.canRequeue, false);
    check('   C⑧ ★ green ⇒ 灰的原因写在页面能读到的地方（不给一个不解释的灰钮）',
      /登着|不需要扫码/.test(green.requeueWhy || ''), true);
    check('   C⑧ ★ green ⇒ 结论是 idle（不再拿"这张码 N 分钟没换"去吓人 —— 那是上一轮的残留）',
      green.verdict, 'idle');
    // 绿档还要**快返**：常驻之后"页面开着 + 系统好着"是常态，而这一档下码是藏起来的 ⇒ 扫日志
    //   那 15ms / 1.5MB 全白烧（页面 2 秒一拉）。mtime=0/ok=false 就是"没去扫"的可观测痕迹。
    check('   C⑧ ★ green ⇒ /state 快返、不扫日志（mtime=0、ok=false）',
      { mtime: green.mtime, ok: green.ok }, { mtime: 0, ok: false });

    loginNow = { state: 'yellow', text: '⚠ 登录态未知', at: Date.now() };
    check('   C⑧ yellow（:3001 在听但没有 cyx 会话文件）⇒ 亮着 —— 被顶号后适配器仍占端口正是这一档',
      (await gate()).canRequeue, true);

    loginNow = { state: 'booting', text: '刚启动，宽限期内', at: Date.now() };
    check('   C⑧ booting（watch 刚拉起 llbot，宽限期内）⇒ 灰着（这一档还没判完，不许清会话）',
      (await gate()).canRequeue, false);

    // ★ 最要紧的一条：**还没判出来**（watch 刚起 / 刚重启）也必须灰着。
    //   松成"不是绿就放行"⇒ 那一刻按下去清的可能是**一份完好的会话**（免扫码凭据就这么没了）。
    loginNow = null;
    const unknown = await gate();
    check('   C⑧ ★ 登录态还没判出来（watch 刚起）⇒ 灰着（不许"不明就放行"）',
      unknown.canRequeue, false);
    check('   C⑧ ★ 这一档要如实说"还没判出来"，而不是含糊其辞',
      /还没判出来/.test(unknown.requeueWhy || ''), true);
  }
  // C⑧' 注入器抛错不许把 /state 一起带走（页面每 2 秒拉一次，一次抛错 = 整页停在"服务断开"）
  stopQrServe();
  const r6 = startQrServe({
    port: TEST_PORT, hosts: LOOP, uin: '3981196346', dataDir: dir,
    onQuarantine: () => ({ ok: true, existed: false, note: 'x' }), onRequeue: () => 'x',
    getLoginState: () => { throw new Error('替身炸了'); },
  });
  if (!await waitUp(r6.url)) { console.log('❌    C⑧\' 服务没起来，跳过'); failed++; }
  else {
    const boom = await (await fetch(`${r6.url}/state`)).json();
    check('   C⑧\' 登录态读取器抛错 ⇒ 当"读不到"处理（灰着），但 /state 照常 200',
      { can: boom.canRequeue, verdict: typeof boom.verdict }, { can: false, verdict: 'string' });
  }
  // C⑧'' 完全没注入（.scratch/qr-now.js 手动起页面那条路）⇒ 读不到 ⇒ 灰着，且原因不是"登着"
  stopQrServe();
  const r7 = startQrServe({
    port: TEST_PORT, hosts: LOOP, uin: '3981196346', dataDir: dir,
    onQuarantine: () => ({ ok: true, existed: false, note: 'x' }), onRequeue: () => 'x',
    // getLoginState 刻意不给
  });
  if (!await waitUp(r7.url)) { console.log('❌    C⑧\'\' 服务没起来，跳过'); failed++; }
  else {
    const noInj = await (await fetch(`${r7.url}/state`)).json();
    check('   C⑧\'\' 没注入登录态 ⇒ 灰着（手动起的页面同样不许按那个不可逆的钮）', noInj.canRequeue, false);
  }

  stopQrServe();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('');
}

// ══ D. 绑两张网卡：掉一张不能把另一张带走 ═══════════════════════════════
async function partD() {
  console.log('════ D. 双网卡降级（203.0.113.7 是确定绑不上的）════\n');
  const r = startQrServe({ port: TEST_PORT, hosts: ['127.0.0.1', '203.0.113.7'] });
  check('   D① 起手就返回（listen 是异步的，坏消息是异步来的）', r.started, true);
  // 关键回归：on('error') 必须**只清自己那一份**。写成 `server = null` 会把回环那条好的也丢掉，
  //   于是模块从此以为"没在跑"、每次都重来一遍（这正是 09-20 那个 EADDRINUSE bug 的形状）。
  const up = await waitUp(r.url);
  check('   D② 坏的那张绑不上，回环这条**照常服务**', up, true);
  if (up) {
    const st = await (await fetch(`${r.url}/state`)).json();
    check('   D② 接口仍然完整（不是"半死"）', typeof st.verdict, 'string');
  }
  const r2 = startQrServe({ port: TEST_PORT, hosts: ['127.0.0.1', '203.0.113.7'] });
  check('   D③ 降级之后幂等判据仍然成立（引用没被清空）', r2.started, false);
  stopQrServe();
  console.log('');
}

// ══ E. watch.js 的接线（静态）══════════════════════════════════════════
// ⚠️ 锚点一律用**整行代码**，不用裸标识符：裸标识符会被注释里的提及提前命中，断言就恒真了（本仓栽过）。
function partE() {
  console.log('════ E. watch.js 接线（静态钉）════\n');
  const W = fs.readFileSync(path.join(__dirname, 'watch.js'), 'utf8');

  // E① 两档判决都必须走收口函数 —— 直接调 startQrServe 就绕过了「清死会话 + 重出码」，
  //    按钮在那一档会**静默变灰**（和 09-28 手机通道那次"一份拷贝没改"是同一个形状）。
  const direct = [...W.matchAll(/(?<!function )startQrServe\(/g)]
    .map(m => W.slice(0, m.index).split('\n').length)
    .filter(ln => !W.split('\n')[ln - 1].trim().startsWith('//'));
  // 2026-10-02：收口函数里那次 startQrServe 由**单行**变多行（多了 getLoginState / onBindError），
  //   所以锚点不能再用"整行 从 return 到 });"那一串 —— 现在钉**这一行**（它是多行调用的第一行，
  //   且只此一处）。⚠️ 仍是整行代码、不是裸标识符（注释里提一句 startQrServe 不该让断言变真）。
  const HELPER_LINE = '  return startQrServe({';
  // ⚠️ watch.js 是 **CRLF**：不剥行尾的 `\r`，`===` 永远不等，锚点会静默变成 -1
  //    （第一版就这么红的；本仓"锚点写歪 ⇒ 断言恒真"的坑正是这一类，所以这里连"找着了几个"
  //    一起断言 —— direct 为空时下面那条 filter 会**恒真**，不能只靠它）。
  const inHelper = W.split('\n').findIndex(l => l.replace(/\r$/, '') === HELPER_LINE) + 1;
  check('   E① 锚点找着了（没找着就是锚点写歪了，不是代码错了）', inHelper > 0, true);
  check('   E① 这一行只出现一次（否则下面那条"只有一处调用"的断言是假的）',
    W.split('\n').filter(l => l.replace(/\r$/, '') === HELPER_LINE).length, 1);
  check('   E① startQrServe 只有 startScanPage 里那一处调用（其他都得走 startScanPage）',
    direct.filter(ln => ln !== inHelper), []);
  check('   E① startScanPage 确实把 manualRequeue 注了进去',
    /return startQrServe\(\{\s*\n\s*onRequeue: manualRequeue,/.test(W), true);

  // E①'' 【2026-10-02 常驻新增】常驻 = 页面从启动那一刻就挂着，而它上面有个**不可逆**的按钮。
  //   所以那两样注入**缺一不可**，且都只在 startScanPage 这一处：
  //     · getLoginState ⇒ 页面才知道现在登得上登不上（绿档灰按钮、红档才亮）；
  //     · onBindError   ⇒ :3099 绑不上时能在 health.log 留一行（从前只有控制台一行，等于无声）。
  //   变异检验：删掉 getLoginState 那一行 ⇒ 第一条红；删掉 onBindError 的写日志体 ⇒ 第二条红。
  check('   E①\'\' startScanPage 把 lastLoginInfo 作为登录态递给页面（缺 ⇒ 按钮永远灰，功能等于没有）',
    W.includes('getLoginState: () => lastLoginInfo,'), true);
  //   ⚠️ 锚点用 `state: loginKey,`（healthCheck 那一份**独有**的形状），不用裸的 `lastLoginInfo = {`
  //     —— 后者在 restartLLBot 里又长出一份（见 E⑤），两处都命中 ⇒ 这条断言对"到底谁在写"失去分辨力。
  check('   E①\'\' lastLoginInfo 由 healthCheck 每轮写（不是别处造的第二份判据）',
    /lastLoginInfo = \{\r?\n    state: loginKey,/.test(W), true);
  check('   E①\'\' 绑不上端口会在 health.log 留痕（"扫码页等于没有"不许只落控制台）',
    W.includes('onBindError: (note) => {') && /onBindError[\s\S]{0,600}writeHealthLog\(/.test(W), true);
  // E⑤ 【2026-10-02 常驻当天补】重启一开始就把那份缓存置成 'booting'。
  //   为什么是安全要件而不是锦上添花：缓存每 60 秒才由 healthCheck 写一次，而"人正站在页面前按按钮"
  //   的时刻恰恰落在窗口里 —— 22:11 实测：22:11:29 按下「清死会话 + 重出码」→ 22:11:42 扫码登录成功，
  //   可缓存要到 22:12:22 才翻绿，中间 40 秒页面是"⚠ 现在登不上 + 那个**不可逆**的钮亮着"。
  //   'booting' 不算"登不上"（canPress 只认 red/yellow）⇒ 按钮立刻灰。
  //   位置断言（在 killLLBotAll 之前）+ 形状断言（state: 'booting'）一起用：
  //     · 只查形状 ⇒ 谁把它挪到 kill 之后（等于没置）也照样绿；
  //     · 只查位置 ⇒ 置成 'red' 也能过，而那正是要防的那件事。
  {
    const iFn = W.indexOf('async function restartLLBot(');
    const iMark = W.indexOf("    state: 'booting',", iFn);
    const iKill = W.indexOf('killLLBotAll();', iFn);
    check('   E⑤ restartLLBot 在杀掉旧实例**之前**就把登录态置成 booting（60 秒缓存窗内按钮必须灰）',
      iFn > 0 && iMark > iFn && iKill > iMark, true);
  }
  // E①''' 常驻的两个端点：启动段真拉、退出路径真收。**走收口函数**（不许裸调 startQrServe）。
  //   ⚠️「启动段」那一条**只在 watch-stuck-freeze.test.js 里钉**（用 loadCheckpoint()→首轮
  //     healthCheck() 的**区间锚点**）。本文件里 `const qr = startScanPage();` 这串字样在那两档
  //     判决分支里也出现（缩进不同、更靠前）⇒ 用 indexOf/正则在**全文件**里找，删掉启动段那次
  //     调用照样绿（写这条时当场栽过：变异 M10 没变红才发现）。同一判据不在这里再抄一份 ——
  //     两份拷贝只改一份 = 没改，本仓为这个栽过一整天。
  {
    // 三条退出路径收在**两处调用**：checkShutdownFlag 一处 + SIGINT/SIGTERM 共用的 shutdown() 一处。
    //   ⚠️ 这条计数断言**同时**管着"绿档里不许再收摊"：常驻的要点就是"登录成功也照挂着"，
    //   谁把 stopQrServe() 塞回绿档，计数立刻变大 ⇒ 红。（比写一条"绿档区间内不含 X"的正则可靠 ——
    //   那种写法一旦区间长度估错就恒真，本仓为"恒真断言"栽过。）
    // ⚠️ 只数**代码行**：注释里提一句 `stopQrServe();`（带分号）不该被算进去，否则会以
    //   "有人把绿档收摊塞回来了"的名义误报。判据 = 该行去掉缩进后不以 `//` 开头。
    const n = W.split('\n').filter(l => l.includes('stopQrServe();') && !l.trim().startsWith('//')).length;
    check('   E①\'\'\' stopQrServe() 只在 2 处退出路径上（绿档那条收摊已删，塞回去 ⇒ 这里变大）', n, 2);
  }

  // E①' **dataDir 必须显式传**：qr-serve 的「清死会话」只在收到它时才接上真货，漏传 ⇒
  //    按钮变成"点了报没被告知目录"（安全，但功能等于没有）。这一行是那条接线的唯一锚点。
  check('   E①\' startScanPage 把 uin 与 dataDir 一起传下去了（漏传 ⇒ 按钮点了没用）',
    /return startQrServe\(\{[^}]*dataDir: LLBOT_DATA_DIR[^}]*\}\);/.test(W), true);
  check('   E①\' 那个 LLBOT_DATA_DIR 是真从 dead-session-detect 取的（不是别的同名常量）',
    /DEFAULT_DATA_DIR: LLBOT_DATA_DIR\s*\}\s*=\s*require\('\.\/dead-session-detect'\)/.test(W), true);

  // E② 文案只有**一个**来源：alertNeedScan 里的 `scanHint(startScanPage())`。
  //   2026-09-28 16:07 之后从"两处调用点各传一份"改成"告警函数自己注入" —— 因为原来那两处**都**
  //   只服务"专用告警"，而通用那条（不带 URL）照样能把 30 分钟冷却用掉、把带 URL 的挤掉，
  //   于是手机收到的邮件里一个链接都没有。收口到告警函数之后，"漏给 URL"这个错误在结构上消失。
  //   ⚠️ 锚点用**完整调用表达式**（不是裸的 scanHint）—— 注释里提一句就会让计数变成恒真。
  check('   E② 全文件只有 alertNeedScan 里那一处 scanHint(startScanPage())',
    (W.match(/scanHint\(startScanPage\(\)\)/g) || []).length, 1);
  check('   E② 不再有手写的"打开 ${qr.url} 用手机 QQ 扫"（拷贝漂移的源头）',
    W.includes('打开 ${qr.url} 用手机 QQ 扫'), false);

  // E②' scanHint 是纯函数（只吃 qr），所以能抽出来**真跑** —— 看它说给人的那句话对不对。
  //   ⚠️ **2026-10-02（② 拆除）之后它只剩一支**：扫码页只绑回环 ⇒ 只有"在 PC 上打开"这一条路，
  //   原来另一支（手机上的 Tailscale 地址）连同它的兜底话"手机上打不开"一起删了。
  //   所以这里断言的形状也变了：不再是"两支各点名一次按钮"，而是**一支，且不许再冒出手机那条路**。
  //   （原来那种"两支都要点名"的写法是为了防 OK_RE 式拷贝漂移；单支之后那份风险在结构上消失，
  //    取而代之下面第三条 —— 防的是有人照旧记录把它抄回来。）
  const mh = W.match(/function scanHint\(qr\) \{[\s\S]*?\n\}/);
  const hint = mh ? new Function(`${mh[0]}\nreturn scanHint;`)() : null;
  if (!hint) {
    console.log('❌    E②\' 抽不出 scanHint —— 行为断言做不了（函数结构变了？）');
    failed++;
  } else {
    const h = hint({ url: 'http://127.0.0.1:3099', urls: ['http://127.0.0.1:3099'] });
    check('   E②\' 说给人的地址就是 `qr.url` 那张（唯一还绑着的那张）',
      h.includes('http://127.0.0.1:3099'), true);
    check('   E②\' 点名当前的按钮「清死会话 + 重出码」（页面上按钮一改名，这里就红）',
      h.includes('清死会话 + 重出码'), true);
    // "用手机 QQ 扫"是**照屏幕扫**，留着；被拆掉的是"手机上**打开**这个页面"那条路 ——
    //   它给的是个手机必然打不开的链接，比不给更坏（人会在手机上反复试）。
    check('   E②\' 不再出现"手机上打开 / 打不开"那条路（② 已拆，给不出去的链接不如不给）',
      /手机上(打开|打不开)/.test(h), false);
  }

  // E③ 人工那档必须**绕过冷却闸门**，否则"15 分钟内刚自动重启过"这个窗口里按钮点了没反应
  check('   E③ 冷却闸门被 isManual 门住',
    W.includes('  if (!isManual && waited < cooldownMs) {'), true);
  check('   E③ isManual 认的就是 manual-requeue',
    W.includes("  const isManual = reason === 'manual-requeue';"), true);

  // E④ 人工覆盖必须留痕（事后看到"冻结期间重启过 llbot"不至于当成判据坏了）
  const mr = W.indexOf('function manualRequeue()');
  check('   E④ manualRequeue 会写 health.log 留痕',
    mr >= 0 && W.slice(mr, mr + 900).includes('writeHealthLog('), true);
  console.log('');
}

(async () => {
  // 线上会话文件的陪跑哨兵：跑之前先记下 `.dead-` 那批，跑完必须一模一样。
  //   本仓栽过"断言恒真"的跟头，所以这条走的是**外部事实**（磁盘），不是我对代码的复述。
  const deadBefore = deadFiles();
  partA();
  partAp();
  await partB();
  await partC();
  await partD();
  partE();
  if (deadBefore !== null) {
    check('   ★ 陪跑哨兵：整个测试没碰过线上会话文件（' + LLBOT_DATA_DIR + ' 里 .dead- 一个没多）',
      deadFiles(), deadBefore);
  } else {
    console.log(`ℹ️    跳过线上哨兵（${LLBOT_DATA_DIR} 不在本机）`);
  }
  console.log(failed === 0 ? '—— 全部符合预期 ——' : `—— ${failed} 项不符预期 ——`);
  process.exit(failed === 0 ? 0 : 1);
})();
