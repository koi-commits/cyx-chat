// qr-serve.js — 把 LLBot 的登录码以**手机扫得动**的分辨率递到人手里
//
// 为什么需要它（2026-09-19 逐层排查得出）：LLBot 落盘的 `login-qrcode.png` 只有 **147×147**，
//   而码内容是 68 字符 ≈ version 4（33×33 模块）⇒ 每模块只有 **~4.4 像素**（非整数倍，
//   所以源图边缘本身就是被重采样糊过的）。手机相机读这种码容易判成无效 —— lzt 反复
//   "没弹框、直接过期"里，码侧唯一站得住的硬伤就是分辨率（token 本身经交叉验证没问题）。
//   本模块把**同一个 token** 重新编码成 900×900（~27px/模块）再发出去，内容一个字不改。
//
// 与 .scratch/qr-server.js 的关系：那个是 09-19 手搓的临时版，本文件是它的转正版。两处不同：
//   ① **不再解 PNG**。临时版靠 pngjs + jsQR 从 PNG 里解回 token，多一层会失败的环节
//      （解码失败就得退回原图 = 正好退回那张扫不动的图）。而 token 其实**明文写在 LLBot 日志里**：
//        `[I] qq-protocol 或浏览器打开二维码网址: https://api.2dcode.biz/v1/create-qr-code?data=<urlencoded>`
//      实测「网址行」与「二维码文件已保存」**逐条 1:1 对应**（46:46，近 10 份日志），格式稳定。
//      于是 jsQR 那一档整个不需要了，失败面小一圈。
//      仍保留「读不到 token 就退回镜像 LLBot 原图」这条兜底 —— 宁可给糊的，也不给空白。
//   ② **不打印 token**。临时版打了 `token=<明文>`；QR token 是**等同于登录凭据**的东西
//      （谁先扫谁就能登进 cyx 号），按本仓对 auth_token / webui_token 的同等纪律处理：
//      只许内联使用，永不落日志。本文件只打码龄与像素数。
//
// ⚠️ 取 token 用 `decodeURIComponent` 而**不是** `new URL().searchParams`：实测 token 里会出现
//   未编码的 `*`（如 `...VEYKxA*SWpRWW9ux`），而 searchParams 会把 `+` 解成空格 —— 一旦哪天
//   token 里出现 `+`，那个 token 就被悄悄改坏、码扫了没反应（且极难归因）。decodeURIComponent
//   不做这个转换，更安全。
//
// ── 暴露面（2026-09-28 加"手机那条路"时定的红线）────────────────────────────────
//   除了 127.0.0.1，**只**多绑一张 Tailscale 的地址，**绝不用 0.0.0.0**。
//   理由：这个页面上挂着的 QR token 等同于登录凭据 —— 谁先扫谁就登进 cyx 号。
//   绑 0.0.0.0 = 宿舍 WiFi / 校园网上任何一台设备都能打开这张码 ⇒ 等于把 cyx 的号挂在网上
//   等人扫。Tailscale 是点对点私有网、里面只有 lzt 自己的设备，是"码能到他手机上"的最低暴露面。
//   同理，配套的防火墙规则（scripts/open-qr-port.ps1）**只放 100.64.0.0/10、不放 LocalSubnet**
//   —— 这一点与 cyx-physio 的 8090 刻意不同：那边放进来最多读个心率，这边放进来等于给出账号。
//
// 谁拉起它：watch.js 的**两档判决**各自调用 startScanPage()（内部就是 startQrServe），并把 URL
//   放进气泡/邮件文案 —— ①「会话已被顶号作废」（deadSessionProven）；②「卡死兜底」
//   （sessionStuckProven，2026-09-27 接上）。
//   **不常驻**：只在真的需要人扫码时才开，免得平时挂着一个指向陈旧码的页面
//   （LLBot 登着的时候 login-qrcode.png 是上一轮的残骸）；登录成功那一刻 healthCheck 绿档
//   会 stopQrServe() 把它收起来。
//
// ── 按钮语义：清死会话 + 重出码（2026-09-28 订正）──────────────────────────────
//   上一版这个按钮做的是"重启 LLBot 换一张新码"，**在它唯一被需要的那一档里是白按的**。
//   触发它的场景是两个判决（被顶号 / 卡死兜底），而这两个场景的共同点是
//   **一份已经死掉但仍在盘上的 `qq-session-<uin>.json`**。那份文件在场时，LLBot 会把登录循环
//   整个耗在"恢复它"上：09-28 实测 14:31:23 那个进程，2.5 分钟里 `attempting restore` 23 次、
//   出码 2 次、**扫进去的授权一次都没被收**（人扫了、QQ 也弹框确认了，就是登不上）。
//   而 12:36 那次 47 秒就成功的登录，日志里 `attempting restore` = **0** —— 因为它当时
//   没有可恢复的会话文件，走的是纯扫码路。
//   ⇒ 该做的是"**先清掉死会话，再重启**"，重启本身从来不是那一档的解法。
//   （当天人也按了 3 次旧按钮，3 次全白按，还每次都把他正在扫的那张码换掉了。）
//
//   ⚠️ 这个改动**必须**落在这里、不能搬进 watch.js：那条 `quarantineSession` 调用会被
//   watch-no-auto-quarantine.test.js 的 ① 号不变量判红（watch 永不自动隔离会话文件）。
//   放在这里也正好——它是**请求驱动**的：唯一的调用点是下面 `/requeue` 里那处、排在控制口令
//   校验**之后**，而口令只存在于人正看着的那张页面上（别的网页同源策略读不到）。
//   所以"改名"这件事仍然只可能由**人按了一下按钮**发起，不变量要保的东西一点没丢。

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

let QRCode = null;
let QRCodeErr = '';
try {
  QRCode = require('qrcode');
} catch (e) {
  QRCodeErr = e.message;
}

const { DEFAULT_LOG_DIRS, DEFAULT_DATA_DIR, quarantineSession } = require('./dead-session-detect');

const PORT = 3099;
const HOST = '127.0.0.1';   // 本机回环：PC 上看的那条

// 扫码页标题里的号 + 「清死会话」要清的那份 `qq-session-<uin>.json` 的号。
//   默认 cyx；watch 拉起时会把 `qq.cyx` 显式传进来（换号只改那一处，不靠改这个默认值）。
let uin = '3981196346';

// ── 换码周期（2026-09-28 二次订正）───────────────────────────────────────────
// ⚠️ 这是**参考值，不是承诺**。
//   码是 LLBot 那边换的：`directLoginLoop` **每 1 秒**问一次 getLoginQrCode()，拿到与上次相同的
//   sig 就本地去重跳过（`if (!sig || sig === this.lastPrintedQrSig) return;`）。也就是说**我们这边
//   没有任何定时器**能让它准时 —— 服务端什么时候发新 sig，码就什么时候换。
//   上一版把这个常数当成承诺写在页面上（"下一张 Ns 后"），于是 09-28 卡住那次，页面一边显示
//   "还有 59 秒换码"一边永远不换：**页面在撒谎**。现在它只剩两个用途：
//   ① 判断"这张比平时旧了，八成卡住了"（verdict）；② 给操作说明一个量级。
//
// 实测样本（逐条数 LLBot 日志里"二维码文件已保存"的时刻，2026-09-28）：
//     121 / 123 / 122 / 123 秒    —— 12:31–12:36 那个进程（健康，无会话文件）
//     123 / 123 秒                —— 11:46 那个进程（健康，无会话文件）
//     181 / 182 秒                —— **被顶号那一档**（14:25:25→14:28:27 / 14:31:26→14:34:27）
//   ⇒ 健康时 ~122 秒；被顶号后 ~180 秒（恢复会话的重试循环把出码挤慢了）。
//   ⚠️ 本文件曾断言"历史值 181 是错的、来源不可考"——当天实测又量到 181/182，那条断言被推翻：
//      181 不是错的，它是**另一档状态**的正常值。
const REFRESH_S = 200;
// 超出这个余量还没换 ⇒ 判定"卡住了"。
//   **必须盖住上表最大值 182**。上一版取 122+40=162s、盖不住 182 ⇒ 健康（只是慢）被误报成
//   "八成卡住了"，而误报的代价不是白等 —— 是页面把人往那个**会动手**的按钮上推
//   （09-28：3 次白按，每次都作废了人正在扫的码）。
//   现在 200+160=360 秒才说"卡住"，比实测最慢的一档还宽一倍。晚说无害（页面照旧如实显示码龄，
//   人自己看得见"这张码 300 秒前生成"），误报则有人拿着码白扫。
const STALE_EXTRA_S = 160;

// 码龄 → 结论。**只有这一个函数下结论**，页面只负责把结论翻译成人话 ——
//   免得"旧了/卡住了"这类的线在服务端和页面里各画一条，改一条忘一条。
//   fresh（正常）/ overdue（比平时旧，还能扫）/ stale（八成卡住，该按按钮了）/ unknown（没码可判）
function verdictOf(age) {
  if (age == null || age < 0) return 'unknown';
  if (age > REFRESH_S + STALE_EXTRA_S) return 'stale';
  if (age > REFRESH_S) return 'overdue';
  return 'fresh';
}

// ── Tailscale 地址识别 ────────────────────────────────────────────────────────
// Tailscale 给自己发的是 100.64.0.0/10（CGNAT 段；刻意避开 10/8、172.16/12、192.168/16）。
// 按**网段**认，不按网卡名认 —— 网卡名跟系统语言/版本走（这台机上叫 "Tailscale"，别处可能带后缀），
//   网段是协议规定的。internal 的排除掉了（回环那类）。
const TAILSCALE_RE = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./;
function tailscaleIPv4(ifaces = os.networkInterfaces()) {
  for (const name of Object.keys(ifaces)) {
    for (const a of ifaces[name] || []) {
      if (a.family === 'IPv4' && !a.internal && TAILSCALE_RE.test(a.address)) return a.address;
    }
  }
  return null;
}

// LLBot 写下的那一行。`data=` 之后到行尾是一串不带空格的 URL-encoded 值。
const QR_URL_LINE_RE = /或浏览器打开二维码网址:\s*\S*[?&]data=(\S+)/;
const TIME_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/;
const SRC_PNG = path.join(DEFAULT_DATA_DIR, 'temp', 'login-qrcode.png');

// 从最近的 LLBot 日志里取**最新**一条二维码内容。
// 返回 { content, at, ageS, logs } 或 { content: null, reason }
// 不给时间窗口：要的就是"当前这一张"，旧的自然被 max(t) 淘汰。
function latestQrContent({ logDirs = DEFAULT_LOG_DIRS, now = Date.now(), maxLogs = 3, scanBytes = 512 * 1024 } = {}) {
  const cands = [];
  for (const dir of logDirs) {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (!f.startsWith('llbot-') || !f.endsWith('.log')) continue;
        const p = path.join(dir, f);
        cands.push({ p, st: fs.statSync(p) });
      }
    } catch { /* 目录不在/读不到：跳过 */ }
  }
  if (!cands.length) return { content: null, reason: '找不到 LLBot 日志目录', logs: [] };
  cands.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
  const recent = cands.slice(0, maxLogs);

  let best = null;
  for (const { p, st } of recent) {
    try {
      if (st.size < 64) continue;
      const readSize = Math.min(st.size, scanBytes);
      const buf = Buffer.alloc(readSize);
      const fd = fs.openSync(p, 'r');
      fs.readSync(fd, buf, 0, readSize, st.size - readSize);
      fs.closeSync(fd);
      for (const line of buf.toString('utf8').split('\n')) {
        const m = line.match(QR_URL_LINE_RE);
        if (!m) continue;
        let content;
        try { content = decodeURIComponent(m[1]); } catch { continue; }
        if (!/^https:\/\//.test(content)) continue;   // 解出来不像链接就当没看见
        const tm = line.match(TIME_RE);
        const at = tm ? new Date(tm[1]).getTime() : st.mtimeMs;
        if (at > now) continue;                       // 挡时钟回拨（同 dead-session-detect 的理由）
        if (!best || at >= best.at) best = { content, at };
      }
    } catch { /* 文件被轮转/锁：跳过 */ }
  }
  if (!best) return { content: null, reason: '日志里还没有二维码行', logs: recent.map(r => path.basename(r.p)) };
  return { content: best.content, at: best.at, ageS: Math.round((now - best.at) / 1000), logs: recent.map(r => path.basename(r.p)) };
}

// 渲染缓存：内容不变就不重编码（页面每 2 秒拉一次 /qr.png，不缓存会把 CPU 打满）。
let cache = { content: null, buf: null };
let inflight = null;

async function renderHiRes(content) {
  if (!QRCode) return null;
  if (cache.content === content && cache.buf) return cache.buf;
  if (inflight && inflight.content === content) return inflight.p;
  const p = (async () => {
    try {
      // toBuffer 不传 callback 时返回 Promise，必须 await
      const buf = await QRCode.toBuffer(content, { type: 'png', width: 900, margin: 3, errorCorrectionLevel: 'M' });
      cache = { content, buf };
      return buf;
    } catch (e) {
      console.log(`[qr] 渲染失败: ${e.message}`);
      return null;
    } finally {
      inflight = null;
    }
  })();
  inflight = { content, p };
  return p;
}

// ── 状态 ──────────────────────────────────────────────────────────────────────
// servers：**一台机器一个 server**（http 的 listen 一次只绑一个地址，没法一个 server 绑两张网卡）。
//   数组而不是单引用，是为了"只清自己那一份" —— 见下面的 on('error')。
let servers = [];

// 控制口令：「清死会话 + 重出码」那个 POST 要带上它。**防的不是 tailnet 上的人**（那本来就能
//   打开本页），防的是**别的网页盲发** —— 一个简单 POST 不触发 CORS 预检，lzt 浏览器里随便哪个站
//   都能悄悄 `fetch('http://100.x.x.x:3099/requeue',{method:'POST',mode:'no-cors'})`。带上口令之后，
//   那个站读不到本页内容（同源策略）⇒ 拿不到口令 ⇒ 发不动。顺带强制了一次真实点击。
//   ⚠️ 这道口令**同时**是"清死会话"那个不可逆动作的人工闸门（见文件头「按钮语义」）。
//   每轮 startQrServe 新发一枚、stopQrServe 作废 —— 收回扫码页之后旧标签页自然失效。
let ctrlToken = null;
let requeueFn = null;              // watch 注入的"重启 LLBot 换码"回调；没有它按钮就是灰的
let dataDir = DEFAULT_DATA_DIR;    // 「清死会话」去哪个目录改名（与 watch 拉起 LLBot 用的那个一致）
// 「清死会话」的执行者。**默认是上面那个拒绝执行的闸门，不是真货** —— 只有 startQrServe
//   显式收到 `dataDir` 时才会被换成 `quarantineSession`。
//   ⚠️ 这是**结构性保险，不是小心**：生产上该清的那份文件是
//   `D:/LLBot/bin/llbot/data/qq-session-<cyx>.json`，它是"重启免扫码"的唯一凭据，
//   一次误清 = 一次人工扫码。测试或临时脚本起这张页时若忘了注入替身，默认值就会指向那份真文件
//   （写本条时正撞上这个风险：守卫测试跑一次就会把线上会话改掉）。默认拒绝之后，
//   "忘了注入"的后果从"毁一份好会话"降级成"按钮报一句'没被告知数据目录'"。
function noDataDir() {
  return { ok: false, existed: true, src: null, dst: null, note: '没被告知会话文件在哪个目录（startQrServe 没收到 dataDir）' };
}
let quarantineFn = noDataDir;

let lastRequeueAt = 0;
// 点一次要等一分钟才出新码 + **会改名**，连点纯添乱：改成 3 分钟。
//   2026-09-28 当天人在 3 分钟里按了 3 次，每次都把他正要扫的那张码换掉。
const REQUEUE_COOLDOWN_MS = 3 * 60 * 1000;
let ctrlPort = PORT;

// 按钮能不能按 —— **两件事都得齐**：它能重启（watch 注入的回调），也能清死会话（拿到了 dataDir）。
//   只齐一半就是给一个"点了报错"的钮，而本页的原则正是"不给点了没反应的钮"（见 startQrServe 注释）。
//   生产上这两样由 startScanPage 一起给；测试里刻意只给一半，正是为了走那条 500 分支。
//   ⚠️ **只能有一处定义**：页面那份（/state）与 qrResult 那份各写一遍就会漂 —— 第一版就是这么写的，
//   改了 qrResult 忘了 /state，结果"按钮该灰"那条断言当场变红（本仓被两份 OK_RE 漂移害过一整天）。
function canPress() { return !!requeueFn && quarantineFn !== noDataDir; }

// 当前这套（活着的）server 对应的对外形状。**每次现算**，这样某一张网卡中途掉了
//   （Tailscale 退出登录是最常见的），返回给人的 URL 不会指向一个已经不听的地址。
//   ⚠️ 返回里的 `url` 永远是回环那条（向后兼容：watch 的日志文案与既有测试都用它）。
function qrResult(started) {
  const hosts = servers.map(s => s.host);
  const listening = servers.length > 0 && servers.every(s => s.srv.listening);
  const url = `http://${HOST}:${ctrlPort}`;
  const tsHost = hosts.find(h => h !== HOST) || null;
  const urlTailscale = tsHost ? `http://${tsHost}:${ctrlPort}` : null;
  return {
    started,
    url,
    urlTailscale,
    // 给人（尤其给手机）用的那一条：优先 Tailscale，没有就退回回环。
    //   退回时 URL 是**在本机才打得开**的 —— 调用方若要把它发到手机上，先看 phoneIsTailscale。
    phoneUrl: urlTailscale || url,
    phoneIsTailscale: !!urlTailscale,
    urls: hosts.map(h => `http://${h}:${ctrlPort}`),
    note: started
      ? (QRCode ? 'ok' : '缺 qrcode 依赖，只能给原图')
      : (listening ? '已在运行' : '正在监听中'),
    // 按钮能不能按 —— 判据见 canPress（只有那一处定义，别在这里再写一遍）
    canRequeue: canPress(),
  };
}

// ── 页面 ──────────────────────────────────────────────────────────────────────
// 这张页面**主要在手机上看**（人要拿另一台设备扫，或者存图后用 QQ 从相册扫）。
//   ⚠️ 所以两件事是硬要求，不是美化：
//   ① `<meta name="viewport">` —— 没有它，手机浏览器按 ~980px 的虚拟宽度排版再整体缩小，
//      二维码实际只占屏宽的 ~40%，糊到扫不动。首版就漏了它（本页原是为 PC 写的）。
//   ② 尺寸用 vw 而不是固定 px —— 原来写死 520px，在 390px 宽的手机上直接溢出。
//   码本身要越大越好：截图后走「QQ → 扫一扫 → 从相册选取」时，屏上像素就是最终分辨率。
function pageHtml() {
  const hosts = servers.map(s => s.host);
  const tsHost = hosts.find(h => h !== HOST) || null;
  const loopUrl = `http://${HOST}:${ctrlPort}`;
  const phoneUrl = tsHost ? `http://${tsHost}:${ctrlPort}` : loopUrl;
  const noTailscale = tsHost ? '' :
    `<div class="warnbox">这个页面<b>没绑上 Tailscale 地址</b>（网卡不在？Tailscale 退了？）——
      手机打不开。只能在 PC 上看这一屏，用手机扫（一样能扫）。</div>`;
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>cyx 扫码登录</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;padding:14px;background:#111;color:#eee;
       font:15px/1.6 "Microsoft YaHei",system-ui,sans-serif;
       display:flex;flex-direction:column;align-items:center;min-height:100vh}
  h1{font-size:17px;font-weight:400;margin:6px 0 2px;color:#9be}
  .sub{color:#888;font-size:12px;text-align:center;max-width:92vw;margin-bottom:10px}
  #wrap{background:#fff;padding:10px;border-radius:8px;line-height:0}
  img{width:min(560px,88vw);height:auto;display:block;image-rendering:pixelated}
  #st{margin-top:12px;font-size:14px;text-align:center;max-width:92vw}
  .ok{color:#5d5} .warn{color:#fc6} .bad{color:#f66}
  #rq{margin-top:14px;padding:13px 26px;font-size:16px;border:0;border-radius:8px;
      background:#2a6;color:#fff;font-family:inherit}
  #rq:disabled{background:#3a3a3a;color:#888}
  #rqmsg{margin-top:8px;font-size:13px;color:#9be;max-width:92vw;text-align:center;min-height:1.2em}
  #help{margin-top:18px;font-size:12px;color:#8a8a8a;max-width:92vw;line-height:1.7}
  a{color:#9be;word-break:break-all}
  .warnbox{margin-top:12px;font-size:12px;color:#fc6;max-width:92vw;line-height:1.6;
           border:1px solid #553;border-radius:6px;padding:8px}
</style></head><body>
<h1>cyx (${uin}) 扫码登录</h1>
<div class="sub">手机 QQ 扫（确认框须显示<b>绘梨衣</b>；扫完切回 lzt 2677900455）<br>
手机上打开：<a href="${phoneUrl}">${phoneUrl}</a></div>
${noTailscale}
<div id="wrap"><img id="qr" alt="等待二维码..."></div>
<div id="st">连接中…</div>
<button id="rq">清死会话 + 重出码</button>
<div id="rqmsg"></div>
<div id="help">
  <b>什么时候按它：</b>本页是被「会话被顶号 / 卡死兜底」托起来的时候（也就是 cyx 掉线那两档）——
  按一次，把那份**已经死掉的登录会话**清掉（改名成 .dead-今天，不可逆），再重启 LLBot 出张新码，
  约 1 分钟。<b>这一档里光重启是没用的</b>：死会话在，LLBot 会把登录循环整个耗在"恢复它"上，
  你扫进去的授权没人收 —— 2026-09-28 实测就是这么卡了一上午。<br>
  ⚠️ <b>按下去旧码立刻作废</b>：正在扫 / 刚扫完还没弹结果的时候别按。按了就等新码出来再扫（页面会自己换）。<br>
  ⚠️ 清掉之后 quick-login 就没了源，<b>只能靠扫码回来</b> —— 所以这个按钮是留给人按的，watch 自己永远不按。<br>
  <b>扫码前先分清是谁在出码：</b><br>
  · <b>本页是 watch 停摆时托起的</b>（会话被顶号 / 卡死兜底）⇒ <b>别停 watch</b>，停了本页一起没；
  它停摆期间不重启 llbot、不会把你正在扫的码换掉。<br>
  · <b>watch 没停摆、页面是手动起的</b>（.scratch/qr-now.js）⇒ 先停 watch 再扫，
  否则它每 15 分钟重启 llbot 会换掉你的码。
</div>
<script>
const REFRESH_S=${REFRESH_S}, STALE_EXTRA_S=${STALE_EXTRA_S};
const CTRL=${JSON.stringify(ctrlToken)};
let last='';
function verdictText(s){
  if(s.verdict==='unknown') return {t:'还没拿到码（'+ (s.msg||'日志里没有二维码行') +'）',c:'bad'};
  const age='这张码 '+s.age+' 秒前生成';
  if(s.verdict==='fresh')   return {t:age+' · 平时两三分钟换一张',c:'ok'};
  if(s.verdict==='overdue') return {t:age+' · 比平时旧了，可能快换了，先别急着点下面的按钮',c:'warn'};
  return {t:age+' · ⚠ 已经 '+Math.round((REFRESH_S+STALE_EXTRA_S)/60)+' 分钟没换过码，八成卡住了 —— '
          +'真扫不动再点「清死会话 + 重出码」（按了就作废当前这张）',c:'bad'};
}
async function tick(){
  const st=document.getElementById('st'), btn=document.getElementById('rq');
  try{
    const s=await (await fetch('/state?t='+Date.now())).json();
    const v=verdictText(s);
    st.textContent=v.t+(s.hiRes?'':' · ⚠ 未重渲染，给的是 LLBot 原图（147px，可能扫不动）')+(s.urlHint||'');
    st.className=v.c;
    if(s.mtime!==last){ last=s.mtime; document.getElementById('qr').src='/qr.png?t='+Date.now(); }
    btn.disabled=!s.canRequeue;
    if(!s.canRequeue) btn.textContent='清死会话 + 重出码（本页不归 watch 管，用不了）';
  }catch(e){ st.textContent='⚠ 服务断开（'+e.message+'）'; st.className='bad'; }
}
document.getElementById('rq').onclick=async()=>{
  const m=document.getElementById('rqmsg'), btn=document.getElementById('rq');
  // 二次确认是**硬要求**：这个按钮背后是不可逆的改名，而它就挂在手机上一屏里，误触代价是一次扫码。
  const sure=confirm('清死会话 + 重出码\\n\\n'
    +'· 把 cyx 的登录会话文件改名成 .dead-今天（不可逆，之后只能靠扫码回来）\\n'
    +'· 然后重启 LLBot，约 1 分钟出新码\\n'
    +'· 当前这张码立刻作废 —— 正在扫的话先停下\\n\\n'
    +'只在「被顶号 / 扫码也登不上」时按。确定？');
  if(!sure) return;
  btn.disabled=true; m.className=''; m.textContent='正在清死会话并重启 LLBot…（约 1 分钟出新码，旧码立刻失效）';
  try{
    const r=await (await fetch('/requeue?t='+encodeURIComponent(CTRL),{method:'POST'})).json();
    m.textContent=r.msg; m.className=r.ok?'ok':'bad';
  }catch(e){ m.textContent='请求失败：'+e.message; m.className='bad'; }
  setTimeout(tick,1500);
};
setInterval(tick,2000); tick();
</script></body></html>`;
}

function makeHandler() {
  return async (req, res) => {
    const u = req.url.split('?')[0];
    const json = (obj, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };

    if (u === '/' || u === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(pageHtml());
    }
    if (u === '/qr.png') {
      const q = latestQrContent();
      let buf = null, hiRes = false;
      if (q.content) { buf = await renderHiRes(q.content); hiRes = !!buf; }
      if (!buf) {
        // 兜底：镜像 LLBot 的原图（糊，但至少是当前那张）
        try { buf = fs.readFileSync(SRC_PNG); } catch { /* 也没有就 404 */ }
      }
      if (!buf) { res.writeHead(404); return res.end('no qr: ' + (q.reason || QRCodeErr || 'unavailable')); }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
      return res.end(buf);
    }
    if (u === '/state') {
      const q = latestQrContent();
      let srcMtime = 0;
      try { srcMtime = fs.statSync(SRC_PNG).mtimeMs; } catch { /* 没有就算了 */ }
      // mtime 给页面做"变了就换图"的判断：以**内容时刻**为准（重渲染是幂等的）
      const mtime = q.at || srcMtime;
      const age = q.ageS != null ? q.ageS : -1;
      return json({
        ok: !!q.content,
        msg: q.content ? null : q.reason,
        mtime,
        age,
        verdict: verdictOf(age),      // 'fresh' | 'overdue' | 'stale' | 'unknown' —— 结论只在这边下
        refreshS: REFRESH_S,
        canRequeue: canPress(),
        hiRes: !!QRCode,
        // 只给长度，不给 token 本身（见文件头 ②）
        urlHint: q.content ? ` · token ${q.content.length} 字符` : '',
      });
    }
    if (u === '/requeue') {
      if (req.method !== 'POST') return json({ ok: false, msg: '这个口子只收 POST' }, 405);
      const t = new URL(req.url, 'http://127.0.0.1').searchParams.get('t');
      if (!ctrlToken || t !== ctrlToken) {
        return json({ ok: false, msg: '口令不对 —— 刷新一下本页再点（页面是旧的，或者这不是本页发出来的请求）' }, 403);
      }
      if (!requeueFn) {
        return json({ ok: false, msg: '本页不是 watch 托起来的，重启不了 LLBot；请在 PC 上重启 watch' }, 409);
      }
      const left = REQUEUE_COOLDOWN_MS - (Date.now() - lastRequeueAt);
      if (left > 0) return json({ ok: false, msg: `刚动过，等 ${Math.ceil(left / 1000)} 秒再来（上一次已经把码换掉了）` }, 429);
      // 先占坑再动手：两件事都是"已开始"性质的，失败也不该被连点重来一遍（改名尤其）。
      lastRequeueAt = Date.now();

      // ① 清死会话 —— **必须在重启之前**。死会话文件在场时 LLBot 会把登录循环整个耗在
      //    "恢复它"上，人扫进去的授权永远没人收（见文件头「按钮语义」）。
      //    "本来就没有文件"是**正常**的一种（人清过、或人刚扫完码），照旧往下走；
      //    只有"文件在、但改名失败"才停下 —— 那种状态下重启还是回到同一条死循环，白换一张码。
      let qNote = '';
      try {
        const q = quarantineFn({ dataDir, uin });
        if (q.existed && !q.ok) {
          return json({ ok: false, msg: `⚠ 清死会话失败：${q.note} —— 没有继续重启（死会话还在，重启也还是同一条死循环）。请看 PC 上的 watch 日志` }, 500);
        }
        qNote = q.existed ? `已清掉死会话（${q.note}）` : '没有会话文件要清（本来就没有）';
      } catch (e) {
        return json({ ok: false, msg: `⚠ 清死会话抛错：${e.message} —— 没有继续重启` }, 500);
      }

      // ② 再让 watch 重启 LLBot（换一张新码）
      try {
        const note = await requeueFn();
        return json({ ok: true, msg: `${qNote}；${note || '已请求重启 LLBot'}` });
      } catch (e) {
        return json({ ok: false, msg: `${qNote}；但重启请求失败：${e.message}` }, 500);
      }
    }
    res.writeHead(404); res.end('nope');
  };
}

/**
 * 起扫码页（幂等：已在跑就直接返回），同时绑**回环 + Tailscale**两张地址。
 * 同步返回 { started, url, urlTailscale, phoneUrl, urls, note, canRequeue }；
 * 监听失败只记一行 console，绝不 throw（调用方在健康检查主循环里）。
 *
 * ⚠️ 返回 `started:true` **不代表端口已经听上了**（listen 的回调还没跑）。端口被别人占着时
 *   这里照样返回 true，而 error 是异步来的。调用方若要把 URL 交给人，用的是"URL 能打开"这个
 *   事实、不是这个布尔值 —— 别拿它当成功凭据。
 *
 * `onRequeue`：watch 注入的回调（返回一句给人看的话）。**不注入时按钮自动变灰** ——
 *   手动起页面（.scratch/qr-now.js）那条路上没人能重启 LLBot，得如实说，不能给个点了没反应的钮。
 *
 * `uin` / `dataDir`：「清死会话」那两个参数。watch 拉起时传 `qq.cyx` 与它拉起 LLBot 用的同一个
 *   数据目录（默认值就是 cyx 与 LLBot 的默认目录）。`onQuarantine` 是执行者，**只给测试注入**
 *   —— 生产路径上它必须是真货，没有"跳过改名"的开关（能给测试关掉就等于能被人关掉）。
 */
function startQrServe({ port = PORT, onRequeue = null, hosts = null, uin: uinOpt = null, dataDir: dirOpt = null, onQuarantine = null } = {}) {
  // 判「已在跑」用 **`servers.length`**，不是 `server.listening`。
  //   listen() 是**异步**的：同步紧接着的第二次调用看到的 `listening` 仍是 false，
  //   于是再建一个 server 去抢同一个端口 → EADDRINUSE → `on('error')` 把引用置空
  //   ⇒ **连第一个好着的那个也一起丢了**（模块从此以为"没在跑"，每次都重来一遍）。
  //   2026-09-20 由 qr-serve.test.js 的幂等断言抓出来 —— 写守卫的价值就在这。
  if (servers.length) return { ...qrResult(false), started: false };

  ctrlPort = port;
  ctrlToken = crypto.randomBytes(16).toString('hex');
  requeueFn = typeof onRequeue === 'function' ? onRequeue : null;
  // 真货只在**显式给了 dataDir** 时才接上；否则留那个拒绝执行的闸门（见 quarantineFn 处的注释）。
  quarantineFn = typeof onQuarantine === 'function' ? onQuarantine
    : (dirOpt ? quarantineSession : noDataDir);
  if (uinOpt) uin = String(uinOpt);
  if (dirOpt) dataDir = dirOpt;
  lastRequeueAt = 0;

  // 绑定地址：回环 + Tailscale（有才绑）。**永远不会有 0.0.0.0**（见文件头「暴露面」）。
  const ts = tailscaleIPv4();
  const bindHosts = hosts || [HOST, ts].filter(Boolean);
  const handler = makeHandler();

  const made = [];
  for (const h of bindHosts) {
    const srv = http.createServer(handler);
    srv.on('error', (e) => {
      console.log(`[qr] ⚠️ 监听 ${h}:${port} 起不来：${e.message}` +
        (h === HOST ? '（连本机回环都起不来，扫码页等于没有）' : '（手机那条路不通，PC 上仍可用）'));
      // **只清自己那一份**（同 distill 的 releasePidFor 教训）：一张网卡绑不上
      //   （Tailscale 退登时最常见的 EADDRNOTAVAIL）不该把回环那条好的也一起丢掉。
      servers = servers.filter(x => x.srv !== srv);
      if (!servers.length) ctrlToken = null;
    });
    srv.listen(port, h);
    made.push({ srv, host: h });
  }
  servers = made;

  const r = qrResult(true);
  console.log(`[qr] 扫码页已就绪 ${r.urls.join(' + ')}（900×900 重渲染` +
    `${QRCode ? '' : ' ⚠ 缺 qrcode，只能给原图'}）` +
    (r.urlTailscale ? '' : ' ⚠ 没找到 Tailscale 地址 —— 手机那条路没开'));
  return r;
}

function stopQrServe() {
  for (const { srv } of servers) { try { srv.close(); } catch { /* ignore */ } }
  servers = [];
  // 口令与回调一起作废：页面收摊之后，还开着的旧标签页不该再能驱动 watch。
  ctrlToken = null;
  requeueFn = null;
  // 清死会话的执行者与参数**也要复位**：它是模块级状态，测试注入的替身若留在这里，
  //   下一次真跑就会"以为清过了"而什么都没清（本仓对模块级状态的教训不止一次）。
  //   复位到那个**拒绝执行**的闸门（不是真货）—— 与 startQrServe 的默认一致。
  quarantineFn = noDataDir;
  uin = '3981196346';
  dataDir = DEFAULT_DATA_DIR;
  lastRequeueAt = 0;
}

module.exports = {
  startQrServe, stopQrServe, latestQrContent,
  verdictOf, tailscaleIPv4, pageHtml,
  PORT, REFRESH_S, STALE_EXTRA_S, REQUEUE_COOLDOWN_MS, QR_URL_LINE_RE,
};
