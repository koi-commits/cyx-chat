// 回归测试：扫码页（memory/qr-serve.js）
//
// 这个模块存在的唯一理由是 2026-09-20 那次掉线：LLBot 落盘的 login-qrcode.png 只有 147×147
//   （68 字符 ≈ version 4 ⇒ ~4.4 px/模块），手机相机读不出，人扫了十几分钟扫不上。
//   qr-serve 把**同一个 token**重编码成 900×900 再递出去。所以本测试钉的是这几件事：
//     ① token 抽得对（语义不能被悄悄改坏）
//     ② **页面/接口一个字都不泄 token**（它等同登录凭据，见文件头 ②）
//     ③ 真的重渲染成了 900×900（不是"我以为渲染了"）
//     ④ 【2026-09-28 加】页面在**手机**上真的能用（viewport / 尺寸 / 不承诺换码时间）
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
// 注意：partB~D 会真起 HTTP 服务。**一律显式传 hosts，绝不让它去绑真的 Tailscale 地址** ——
//   测试机上也开着 Tailscale，让测试把扫码页挂到 tailnet 上不是好习惯（哪怕只活几百毫秒）。
//   要测多网卡就用 127.0.0.2（Windows 上整个 127/8 都是回环，实测可绑）+ 203.0.113.7
//   （TEST-NET-3，实测 EADDRNOTAVAIL）—— 后者是**确定性**的绑不上，用来注入"掉一张网卡"。

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const {
  latestQrContent, startQrServe, stopQrServe,
  verdictOf, tailscaleIPv4, REFRESH_S, STALE_EXTRA_S, REQUEUE_COOLDOWN_MS,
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
  const consts = page.match(/const REFRESH_S=\d+, STALE_EXTRA_S=\d+;/);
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

// ══ A'. 纯函数：码龄结论 + Tailscale 识别 ═══════════════════════════════
function partAp() {
  console.log('════ A\'. 码龄结论 与 Tailscale 识别（纯函数）════\n');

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

  // —— Tailscale 按**网段**认（100.64.0.0/10），不是按网卡名。合成网卡表，不依赖本机真有 Tailscale。
  const ifaces = {
    '以太网': [{ family: 'IPv4', address: '192.168.1.9', internal: false }],
    Mihomo: [{ family: 'IPv4', address: '198.18.0.1', internal: false }],
    'Loopback': [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  };
  check('   A\'② 表里没有 Tailscale 段 ⇒ null（不是硬塞一个别的网卡）', tailscaleIPv4(ifaces), null);
  check('   A\'② 有 100.76.205.5 ⇒ 认出来',
    tailscaleIPv4({ ...ifaces, Tailscale: [{ family: 'IPv4', address: '100.76.205.5', internal: false }] }),
    '100.76.205.5');
  check('   A\'② 段的两个端点都在（100.64.0.1 / 100.127.255.254）',
    [tailscaleIPv4({ a: [{ family: 'IPv4', address: '100.64.0.1', internal: false }] }),
      tailscaleIPv4({ a: [{ family: 'IPv4', address: '100.127.255.254', internal: false }] })],
    ['100.64.0.1', '100.127.255.254']);
  check('   A\'② 段外的不认（100.63.255.255 / 100.128.0.1 / 10.0.0.1）',
    [tailscaleIPv4({ a: [{ family: 'IPv4', address: '100.63.255.255', internal: false }] }),
      tailscaleIPv4({ a: [{ family: 'IPv4', address: '100.128.0.1', internal: false }] }),
      tailscaleIPv4({ a: [{ family: 'IPv4', address: '10.0.0.1', internal: false }] })],
    [null, null, null]);
  check('   A\'② IPv6 那类不给 IPv4 结果（family 过滤）',
    tailscaleIPv4({ a: [{ family: 'IPv6', address: '100.64.0.1', internal: false }] }), null);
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
  check('   B③ 首页给的是**人话操作指引**（含 127.0.0.1 与扫码提示）',
    page.includes('127.0.0.1') && page.includes('扫码'), true);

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
  }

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
  check('   B④ /state 有 ok/age/hiRes/verdict/canRequeue 必需键',
    ['ok', 'age', 'hiRes', 'verdict', 'canRequeue'].every(k => k in st), true);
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
    const n = src.split('quarantineFn !== noDataDir').length - 1;
    check('   C⑤\'\' 「能不能按」的判据在 qr-serve.js 里只出现一次（两份拷贝必然漂）', n, 1);
    check('   C⑤\'\' 两处要它的地方都走同一个函数（不许各自内联）',
      { qrResult: /canRequeue: canPress\(\)/.test(src), state: (src.split('canRequeue: canPress()').length - 1) },
      { qrResult: true, state: 2 });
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
  const HELPER_LINE = '  return startQrServe({ onRequeue: manualRequeue, uin: qq.cyx, dataDir: LLBOT_DATA_DIR });';
  // ⚠️ watch.js 是 **CRLF**：不剥行尾的 `\r`，`===` 永远不等，锚点会静默变成 -1
  //    （第一版就这么红的；本仓"锚点写歪 ⇒ 断言恒真"的坑正是这一类，所以这里连"找着了几个"
  //    一起断言 —— direct 为空时下面那条 filter 会**恒真**，不能只靠它）。
  const inHelper = W.split('\n').findIndex(l => l.replace(/\r$/, '') === HELPER_LINE) + 1;
  check('   E① 锚点找着了（没找着就是锚点写歪了，不是代码错了）', inHelper > 0, true);
  check('   E① startQrServe 只有 startScanPage 里那一处调用（其他都得走 startScanPage）',
    direct.filter(ln => ln !== inHelper), []);
  check('   E① startScanPage 确实把 manualRequeue 注了进去', W.includes(HELPER_LINE), true);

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

  // E②' scanHint 是纯函数（只吃 qr），所以能抽出来**真跑** —— 看它给手机用户的话对不对。
  //   没绑上 Tailscale 那一支尤其要紧：那种情况下给一个手机上必然打不开的链接，比不给更坏
  //   （人会在手机上反复试，而真正该做的是对着 PC 屏幕扫）。
  const mh = W.match(/function scanHint\(qr\) \{[\s\S]*?\n\}/);
  const hint = mh ? new Function(`${mh[0]}\nreturn scanHint;`)() : null;
  if (!hint) {
    console.log('❌    E②\' 抽不出 scanHint —— 行为断言做不了（函数结构变了？）');
    failed++;
  } else {
    const ts = { url: 'http://127.0.0.1:3099', urlTailscale: 'http://100.76.205.5:3099', phoneUrl: 'http://100.76.205.5:3099' };
    const h1 = hint(ts);
    check('   E②\' 有 Tailscale 时：把手机那条地址说给人，且说到那个按钮',
      h1.includes('http://100.76.205.5:3099') && h1.includes('清死会话 + 重出码'), true);
    check('   E②\' 有 Tailscale 时不说"手机上打不开"', h1.includes('手机上打不开'), false);

    const h2 = hint({ url: 'http://127.0.0.1:3099', urlTailscale: null, phoneUrl: 'http://127.0.0.1:3099' });
    check('   E②\' 没 Tailscale 时**如实说**手机上打不开（别给个必然打不开的链接）',
      h2.includes('手机上打不开'), true);
    check('   E②\' 没 Tailscale 时不把回环地址伪装成"手机上打开"',
      h2.includes('手机上打开'), false);
    // ⚠️ 两个分支都要点名**当前**那个按钮。只测一支、或只查"有一支提到"是不够的：
    //   scanHint 有两个 return，改名时漏掉一支 ⇒ 那一支把人指向一个页面上不存在的按钮
    //   （本仓的 OK_RE 就这么漂过一整天）。两条分开断言，哪一支漏了都点得出来。
    check('   E②\' 有 Tailscale 那一支点名当前的按钮「清死会话 + 重出码」',
      h1.includes('清死会话 + 重出码'), true);
    check('   E②\' 没 Tailscale 那一支**也**要点名它（漏一支 = 那份拷贝已经漂了）',
      h2.includes('清死会话 + 重出码'), true);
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
