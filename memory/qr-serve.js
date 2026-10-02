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
// ── 暴露面（2026-10-02 收窄回"只绑回环"）──────────────────────────────────────
//   **只绑 `127.0.0.1`**。`hosts` 参数留着，但它**只是测试的注入点** —— 生产的两处调用
//   （watch.js 的 startScanPage / .scratch/qr-now.js）都不传它 ⇒ 实际就绑这一张。
//   理由：这个页面上挂着的 QR token 等同于登录凭据 —— 谁先扫谁就登进 cyx 号。
//   这也是本文件**永不**用 0.0.0.0 的原因：绑它 = 宿舍 WiFi / 校园网上任何一台设备都能
//   打开这张码 ⇒ 等于把 cyx 的号挂在网上等人扫。
//   ⚠️ **2026-09-28 曾额外绑上 Tailscale 地址**（②「随手救」：让 lzt 人不在 PC 前也能扫），
//      **2026-10-02 由 lzt 叫停并拆除** ⇒ 扫码页回到"只能在 PC 上打开、对着屏幕扫"。
//      始末见 docs/cyx-chat-pitfalls.md 的 `## 2026-10-02 ★ 拆掉 ②` —— 别照着旧记录把网卡绑回来。
//   ⚠️ 当年配套的 Windows 防火墙规则 `cyx-chat-qr-3099` 与 `scripts/open-qr-port.ps1` 也在
//      这次拆除里处理掉了（脚本已删；规则见该文档那一节——**它撤不撤都不影响暴露面**，
//      因为这里已经不再监听那个地址了）。
//
// 谁拉起它（2026-10-02 起**常驻**）：由 watch.js 托管，watch 一启动就 startScanPage() 把它摆上，
//   一直挂到 watch 退出（退出路径显式 stopQrServe()）。那两档判决（①「会话已被顶号作废」；
//   ②「卡死兜底」，2026-09-27 接上）**照旧**调 startScanPage()，但只是幂等的"确保在跑"+ 取 URL
//   放进喊人的文案。
//
//   **为什么从惰性改常驻**：惰性那版假设"需要人扫码的只有那两档"，2026-10-02 被推翻 ——
//   当天 LLBot 陷在**死会话恢复循环**里（`attempting restore` → `Saved session expired:
//   retCode=-10003`），它**根本不进扫码路、一张码都不产生**，而 watch 判的是"有歧义"档
//   （不是那两档冻结）⇒ 页面没起、**页面上唯一能救它的那个按钮也按不到**。也就是说：
//   最需要这个页面的时刻，恰恰是它按旧规则不会出现的时刻。
//
//   ⚠️ 常驻换来的两件新麻烦，都已处理，别拆：
//     ① **页面会在"一切正常"时开着**，而日志里那张码是上一轮登录的残骸。若照旧按码龄判，
//        页面会对着一个好端端的系统喊"已经 N 分钟没换过码、八成卡住了"——**假警报，且把人
//        往那个不可逆的按钮上推**。⇒ 登录态优先：绿档结论一律 `idle`（见 verdictOf），
//        页面顶部改挂绿色横幅并把码**藏起来**（摆着一张扫了没用的残骸只会招人真去扫）。
//     ② **按钮从此一直挂在页面上**（从前它只出现在"反正已经坏了"的时刻），而它背后是
//        不可逆地替掉免扫码凭据。⇒ 加**登录态闸门**：只有 red/yellow（登不上）才可点，
//        green / booting / 读不到 一律灰掉**并把原因写在按钮旁**（见 pressVerdict）。
//        这也是控制口令**不再随登录成功轮换**之后的兜底（常驻 ⇒ 口令一个 watch 生命周期内不变，
//        一个久开着的旧标签页一直持有它）；口令 + 二次确认框 + 3 分钟冷却三层照旧在。
//
//   ⚠️ **停 watch = 本页一起没**（页面托在 watch 进程里，这是 2026-10-02 三个选项里选 A 的代价）。
//      那种场景继续用 `.scratch/qr-now.js` 手动起一个 —— 但那个页面的按钮是灰的（没人能重启 LLBot）。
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
const HOST = '127.0.0.1';   // 唯一会绑的地址（2026-10-02 起；见文件头「暴露面」）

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

// 登录态那份结论多久刷新一次（秒）—— **就是 watch 的健康检查周期**，由 watch 在 startQrServe 时注入。
//   只用来跟人说实话两处：横幅上的"每 N 秒自动刷一次"、以及按钮灰掉时那句"最多等 N 秒"。
//   ⚠️ 别在这里写死 60：watch 那个周期一改而这里不改，页面就会拿一个错的刷新间隔去解释
//   "这份结论还算不算数" —— 而人正是照它决定按不按那个**不可逆**的钮。（本仓对"同一个常量的
//   第二份拷贝"栽过：OK_RE 漂移栽了一整天。）不注入（手动起的页面）时用同一个默认值。
let loginCheckS = 60;

// 码龄 → 结论。**只有这一个函数下结论**，页面只负责把结论翻译成人话 ——
//   免得"旧了/卡住了"这类的线在服务端和页面里各画一条，改一条忘一条。
//   fresh（正常）/ overdue（比平时旧，还能扫）/ stale（八成卡住，该按按钮了）/ unknown（没码可判）
//
//   ⚠️ **`idle`（2026-10-02 常驻后新增）**：LLBot **登着**的时候，日志里那张码是上一轮的残留。
//   只按码龄判的话，它会显示"N 分钟没换过码、八成卡住了"——**假警报**，而代价不是白等：
//   它会把人往那个**不可逆**的按钮上推。登录态优先于码龄，绿档一律 idle。
function verdictOf(age, loggedIn = false) {
  if (loggedIn) return 'idle';
  if (age == null || age < 0) return 'unknown';
  if (age > REFRESH_S + STALE_EXTRA_S) return 'stale';
  if (age > REFRESH_S) return 'overdue';
  return 'fresh';
}

// ⚠️ 这里原本有一段 `tailscaleIPv4()`（按 100.64.0.0/10 网段认 Tailscale 网卡，供 ② 那条
//   "手机也能打开扫码页"的路用）—— 2026-10-02 随 ② 一起删除。别再把它加回来。
//   （要查为什么删、当初为什么加，看 docs/cyx-chat-pitfalls.md 的 `## 2026-10-02 ★ 拆掉 ②`。）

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
// servers：**一个地址一个 server**（http 的 listen 一次只绑一个地址）。
//   数组而不是单引用，是为了"只清自己那一份" —— 见下面的 on('error')。
//   ⚠️ 生产上它**恒为一个元素**（只绑回环）；多地址那一档只有测试会走（显式传 `hosts`）。
let servers = [];

// 控制口令：「清死会话 + 重出码」那个 POST 要带上它。**防的不是 tailnet 上的人**（那本来就能
//   打开本页），防的是**别的网页盲发** —— 一个简单 POST 不触发 CORS 预检，lzt 浏览器里随便哪个站
//   都能悄悄 `fetch('http://100.x.x.x:3099/requeue',{method:'POST',mode:'no-cors'})`。带上口令之后，
//   那个站读不到本页内容（同源策略）⇒ 拿不到口令 ⇒ 发不动。顺带强制了一次真实点击。
//   ⚠️ 这道口令**同时**是"清死会话"那个不可逆动作的人工闸门（见文件头「按钮语义」）。
//   每轮 startQrServe 新发一枚、stopQrServe 作废。
//   ⚠️ **2026-10-02 常驻之后**：口令跟着 watch 的寿命走，不再"登录成功即轮换" ⇒ 一个久开着的
//      旧标签页在 watch 活着的整段时间里都持有口令。**这不再是靠口令兜住的**，靠的是下面那条
//      按钮闸门（只在登不上时能按）—— 两者缺一不可，别把任何一条当成"另一条还在所以能省"。
let ctrlToken = null;
let requeueFn = null;              // watch 注入的"重启 LLBot 换码"回调；没有它按钮就是灰的
let dataDir = DEFAULT_DATA_DIR;    // 「清死会话」去哪个目录改名（与 watch 拉起 LLBot 用的那个一致）
// watch 注入的"当前登录态"读取器 —— **判据 owner 是 llbot-login-state.js**，这里只读 watch 递进来的缓存
//   （同 manualRequeue 读 lastProxyState 的理由：同一判据两份拷贝只改一份＝没改，09-20 的 OK_RE 栽过一整天）。
//   没注入（手动起的 qr-now.js）时恒为 null ⇒ 按钮灰，与"没人能重启 LLBot"那条是同一种如实。
let loginStateFn = null;
// 端口绑不上时的留痕回调（watch 注进来写 health.log）。不注入就只落 console（= 手动起页面那两条路）。
let bindErrorFn = null;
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

// 当前登录态：watch 经 `getLoginState` 注入，返回 `{ state, text, at }`；没注入或还没判出来时是 null。
function currentLogin() {
  if (typeof loginStateFn !== 'function') return null;
  try { return loginStateFn() || null; } catch { return null; }   // 注入方抛错不许把 /state 一起带走
}

// 登录态 → 该拿它怎么办。**全模块只在这里认 state 的字面值**（green / red / yellow / booting）：
//   加减一档只改这一处。此前这段词表在四处各判一遍（loginIsBad / requeueWhy / /state 的 verdict
//   参数 / 页面那张 LOGIN_STYLE 表），漏改一处就是"横幅说登着、按钮却亮着"。
//   red（端口不通 / 重试循环 / 登错号）与 yellow（:3001 在听但没有 cyx 会话文件 = 未知）都算"登不上"，
//   两个方向都不许松：
//     松成"不是绿就放行" ⇒ watch 刚起那 1 分钟（登录态还没判出来）按钮就能按，而那一刻按下去清的
//       可能是**一份完好的会话**；
//     松成"只有 red" ⇒ 被顶号后 OneBot 适配器还占着 :3001 的那一档（yellow）反而按不动，
//       而那一档恰恰是要清死会话的档。
//   绿 = 有 cyx 会话文件（唯一有证据的一档）⇒ 不许动；认不出的 state 归 other ⇒ 同样不许动。
function loginKind(s) {
  if (!s) return 'unknown';                                  // 没注入 / 还没判出来（watch 刚起那一分钟）
  if (s.state === 'green') return 'green';
  if (s.state === 'red' || s.state === 'yellow') return 'bad';
  if (s.state === 'booting') return 'booting';
  return 'other';                                            // 将来加了新档，默认也是"不许动手"
}

// 按钮能不能按 + 不能按时**为什么** —— 同一个函数给出这两样，因为它们本来就是同一棵判断树。
//   ⚠️ 2026-10-02 /simplify：此前是 canPress() 判树、requeueWhy() 把同一棵树重写一遍。这正是本仓
//      "两份拷贝只改一份＝没改"的老坑（OK_RE 漂移栽了一整天）：以后给"能按"加一条，requeueWhy
//      会**静默给出错的"为什么"**，而它是页面上唯一的解释 —— 人正是照它决定按不按。
//   三件事得齐：能重启（watch 注入的回调）、能清死会话（拿到了 dataDir）、**此刻确实登不上**。
//   只齐一半就是给一个"点了报错"的钮，而本页的原则正是"不给点了没反应的钮"（见 startQrServe 注释）。
//   生产上这三样由 startScanPage 一起给；测试里刻意只给一半，正是为了走那条 500 分支。
//   `ls` 可以由调用方传进来：一次请求里只读一遍注入的登录态（读取器要穿过 try/catch，页面 2 秒一拉）。
function pressVerdict(ls = currentLogin()) {
  if (!requeueFn) return { ok: false, why: '本页不是 watch 托起来的，重启不了 LLBot；请在 PC 上重启 watch' };
  if (quarantineFn === noDataDir) return { ok: false, why: '没被告知数据目录，清不了死会话；请在 PC 上重启 watch' };
  switch (loginKind(ls)) {
    case 'bad':
      return { ok: true, why: null };
    case 'green':
      return { ok: false, why: 'LLBot 当前登着（cyx 会话文件在）—— 不需要扫码；清死会话会毁掉这份免扫码凭据，所以按不动' };
    case 'booting':
      return { ok: false, why: 'LLBot 正在启动（宽限期内），等这一轮判完再说' };
    case 'unknown':
      return { ok: false, why: `登录态还没判出来（watch 刚起或刚重启，最多等 ${loginCheckS} 秒）` };
    default:
      return { ok: false, why: '登录态不明（' + ls.state + '）—— 不明就不许清会话' };
  }
}

// 当前这套（活着的）server 对应的对外形状。**每次现算**，这样地址中途掉了也不会把
//   一个已经不听的 URL 交给人。
//   ⚠️ `url` 恒为回环那条 —— watch 的日志文案与既有测试都用它（生产也只剩这一条）。
//   ⚠️ 2026-10-02 起**没有** `urlTailscale` / `phoneUrl` / `phoneIsTailscale` 了（② 已拆）；
//      调用方若还在读这三个字段，读到的会是 `undefined`，别把它当"没绑上"来判。
function qrResult(started) {
  const hosts = servers.map(s => s.host);
  const listening = servers.length > 0 && servers.every(s => s.srv.listening);
  const url = `http://${HOST}:${ctrlPort}`;
  return {
    started,
    url,
    urls: hosts.map(h => `http://${h}:${ctrlPort}`),
    note: started
      ? (QRCode ? 'ok' : '缺 qrcode 依赖，只能给原图')
      : (listening ? '已在运行' : '正在监听中'),
    // 按钮能不能按 —— 判据见 pressVerdict（只有那一处定义，别在这里再写一遍）
    canRequeue: pressVerdict().ok,
  };
}

// ── 页面 ──────────────────────────────────────────────────────────────────────
// 这张页面**在 PC 上看**（2026-10-02 拆掉 ② 之后就只有这一条路了：人对着屏幕，用手机扫）。
//   ⚠️ 手机那条路没了，但下面两件事**照样是硬要求**，不是美化 —— 码最终还是要被**手机相机**
//   读：对着 PC 屏幕拍。版式糊一点，扫起来就是"扫了没反应"。
//   ① `<meta name="viewport">` —— 没有它，手机浏览器按 ~980px 的虚拟宽度排版再整体缩小，
//   ① `<meta name="viewport">` —— 没有它，手机浏览器按 ~980px 的虚拟宽度排版再整体缩小，
//      二维码实际只占屏宽的 ~40%，糊到扫不动。首版就漏了它（本页原是为 PC 写的）。
//   ② 尺寸用 vw 而不是固定 px —— 原来写死 520px，在 390px 宽的手机上直接溢出。
//   码本身要越大越好：截图后走「QQ → 扫一扫 → 从相册选取」时，屏上像素就是最终分辨率。
function pageHtml() {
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
  #login{margin:4px 0 8px;font-size:14px;text-align:center;max-width:92vw;display:none}
  #rq{margin-top:14px;padding:13px 26px;font-size:16px;border:0;border-radius:8px;
      background:#2a6;color:#fff;font-family:inherit}
  #rq:disabled{background:#3a3a3a;color:#888}
  #why{margin-top:8px;font-size:13px;color:#fc6;max-width:92vw;text-align:center;min-height:1.2em}
  #rqmsg{margin-top:4px;font-size:13px;color:#9be;max-width:92vw;text-align:center;min-height:1.2em}
  #help{margin-top:18px;font-size:12px;color:#8a8a8a;max-width:92vw;line-height:1.7}
  a,code{color:#9be;word-break:break-all}
</style></head><body>
<h1>cyx (${uin}) 扫码登录</h1>
<div id="login"></div>
<div class="sub" id="sub">手机 QQ 扫（确认框须显示<b>绘梨衣</b>；扫完切回 lzt 2677900455）</div>
<div id="wrap"><img id="qr" alt="等待二维码..."></div>
<div id="st">连接中…</div>
<button id="rq">清死会话 + 重出码</button>
<div id="why"></div>
<div id="rqmsg"></div>
<div id="help">
  <b>本页是常驻的</b>（2026-10-02 起）：watch 活着的时候它一直在这儿，需要扫码时直接打开就行，
  不用再等它被某个判决托起来。<br>
  <b>什么时候按「清死会话 + 重出码」：</b>cyx 掉线、LLBot 登不上（顶部会明说）时按一次 ——
  把那份<b>已经死掉的登录会话</b>清掉（改名成 .dead-今天，不可逆），再重启 LLBot 出张新码，约 1 分钟。
  <b>这一档里光重启是没用的</b>：死会话在，LLBot 会把登录循环整个耗在"恢复它"上，你扫进去的授权没人收
  —— 2026-09-28 实测就是这么卡了一上午。<br>
  ⚠️ <b>LLBot 好端端登着的时候这个钮是灰的</b>（清了只会毁掉免扫码凭据），下面会写明为什么。<br>
  ⚠️ <b>按下去旧码立刻作废</b>：正在扫 / 刚扫完还没弹结果的时候别按。按了就等新码出来再扫（页面会自己换）。<br>
  ⚠️ 清掉之后 quick-login 就没了源，<b>只能靠扫码回来</b> —— 所以这个按钮是留给人按的，watch 自己永远不按。<br>
  ⚠️ <b>watch 停着的时候本页也没有</b>（页面托在 watch 进程里）：那种情况用 <code>.scratch/qr-now.js</code>
  手动起一个，但那个页面的按钮是灰的（没人能重启 LLBot）。<br>
  ⚠️ 扫码期间 watch 若重启了 LLBot，你手上那张码会作废 —— 页面几秒内自动换上新码，重扫一次即可。
</div>
<script>
const REFRESH_S=${REFRESH_S}, STALE_EXTRA_S=${STALE_EXTRA_S}, LOGIN_CHECK_S=${loginCheckS};
const CTRL=${JSON.stringify(ctrlToken)};
// 登录态横幅：state → [配色, 前缀]。前四个 state 由 watch 递进来（判据 owner 是 llbot-login-state.js），
//   null（还没判出来）单独处理 —— 不摆一个说不出话的横幅。
const LOGIN_STYLE={green:['ok','✅ 不需要扫码：'],red:['bad','⚠ 现在登不上：'],
                   yellow:['warn','⚠ 登录态不明：'],booting:['warn','⏳ LLBot 正在启动：']};
let last='';
function verdictText(s){
  // idle = 登录态是绿的：日志里那张码是上一轮的残留，按码龄判会得到"N 分钟没换过码、八成卡住了"的
  //   **假警报**，而它指向的是那个不可逆的按钮。所以绿档一律 idle —— 由顶部横幅说，这里不再重复。
  if(s.verdict==='idle') return {t:'',c:''};
  if(s.verdict==='unknown') return {t:'还没拿到码（'+ (s.msg||'日志里没有二维码行') +'）',c:'bad'};
  const age='这张码 '+s.age+' 秒前生成';
  if(s.verdict==='fresh')   return {t:age+' · 平时两三分钟换一张',c:'ok'};
  if(s.verdict==='overdue') return {t:age+' · 比平时旧了，可能快换了，先别急着点下面的按钮',c:'warn'};
  return {t:age+' · ⚠ 已经 '+Math.round((REFRESH_S+STALE_EXTRA_S)/60)+' 分钟没换过码，八成卡住了 —— '
          +'真扫不动再点「清死会话 + 重出码」（按了就作废当前这张）',c:'bad'};
}
async function tick(){
  const st=document.getElementById('st'), btn=document.getElementById('rq');
  const lg=document.getElementById('login'), why=document.getElementById('why');
  try{
    const s=await (await fetch('/state?t='+Date.now())).json();
    const v=verdictText(s);
    // ① 顶部横幅：登录态（那份结论由 watch 每 LOGIN_CHECK_S 秒刷一次 —— 这个间隔**服务端给的**，
    //   不在这里写死：写死就是同一个常量的第二份拷贝，watch 改了周期页面还会接着报旧数字）
    if(s.login && LOGIN_STYLE[s.login.state]){
      const m=LOGIN_STYLE[s.login.state];
      lg.style.display='block'; lg.className=m[0];
      lg.textContent=m[1]+(s.login.text||s.login.state)
        +'　（登录态 '+(s.login.ageS==null?'刚刚':s.login.ageS+' 秒前')+'判的，每 '+LOGIN_CHECK_S+' 秒自动刷一次）';
    }else{
      // 认不出来的 state（或压根没登录态）：**说服务端给出的那一句**，不在这里另写一份 ——
      //   同一句"还没判出来"两处各存一份，改一处漏一处；而且手动起的页面（没人能重启 LLBot）
      //   在这一档的实话是"本页不是 watch 托起来的"，硬写"watch 刚起"就是给对方一个错的归因。
      lg.style.display='block'; lg.className='warn';
      lg.textContent='⏳ '+(s.requeueWhy||'登录态还没判出来');
    }
    // ② 码：登录着就藏起来 —— 现在这张是上一轮的残留，扫了没用，摆着只会招人真去扫
    const idle=(s.verdict==='idle');
    document.getElementById('wrap').style.display=idle?'none':'block';
    document.getElementById('sub').style.display=idle?'none':'block';
    // ③ 码龄（idle 时留空，别在绿档底下再喊一次"八成卡住了"）
    st.textContent=v.t?(v.t+(s.hiRes?'':' · ⚠ 未重渲染，给的是 LLBot 原图（147px，可能扫不动）')+(s.urlHint||'')):'';
    st.className=v.c;
    // 绿档（idle）**不取图**：那张码反正被藏起来了，取回来 = 白扫一遍日志 + 白重编码一次 900×900。
    //   idle→非 idle 时 last 还停在旧值 ⇒ 那一次照样会取，正是想要的那张新码。
    if(!idle&&s.mtime!==last){ last=s.mtime; document.getElementById('qr').src='/qr.png?t='+Date.now(); }
    // ④ 按钮：灰的时候把"为什么"写在旁边 —— 不给"点了没反应"的钮
    btn.disabled=!s.canRequeue;
    why.textContent=s.canRequeue?'':(s.requeueWhy||'（原因未知）');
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
  btn.disabled=true; document.getElementById('why').textContent='';
  m.className=''; m.textContent='正在清死会话并重启 LLBot…（约 1 分钟出新码，旧码立刻失效）';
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
      // 注入的登录态**一次请求只读一遍**（读取器要过一层 try/catch，而页面 2 秒拉一次）；
      //   "能不能按"也只算一遍 —— 两个出口读同一份快照，不会各判一次、判出两个答案。
      const ls = currentLogin();
      const kind = loginKind(ls);
      const { ok: canRequeue, why: requeueWhy } = pressVerdict(ls);
      // 顶部横幅要的：state 给配色、text 给人话（都来自 llbot-login-state.js 的 describeLoginState）
      const login = {
        state: ls ? ls.state : null,
        text: (ls && ls.text) || null,
        ageS: ls && ls.at ? Math.round((Date.now() - ls.at) / 1000) : null,
      };

      // 绿档（LLBot 登着）**不扫日志、也不 stat 原图** —— 常驻之后"页面开着 + 系统好着"是常态，
      //   而这一档下码是被藏起来的（verdict=idle），扫出来的字段当场全丢。实测一轮扫描 = 431 次
      //   stat + 读 1.5MB ≈ 15ms；页面 2 秒一拉 ⇒ 白烧 450ms CPU + 45MB 磁盘读每分钟。
      //   结论仍然由 verdictOf 下（绿档一律 idle），这里只是不去拿它用不上的原料。
      if (kind === 'green') {
        return json({
          ok: false, msg: null, mtime: 0, age: -1,
          verdict: verdictOf(0, true),
          refreshS: REFRESH_S, loginCheckS,
          canRequeue, requeueWhy,
          login, hiRes: !!QRCode, urlHint: '',
        });
      }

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
        // 'fresh' | 'overdue' | 'stale' | 'unknown' | 'idle' —— 结论只在这边下（verdictOf）。
        //   ⚠️ 走到这儿必不是绿档：绿档在上面那条就提前返回了（见它那里的理由）。
        verdict: verdictOf(age),
        refreshS: REFRESH_S, loginCheckS,
        // 「能不能按」与"灰掉的原因"都出自 pressVerdict 的那一次调用（一份快照、一个答案）
        canRequeue, requeueWhy,
        login,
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
        // 这句话只有一处来源（pressVerdict 的第一条）—— 与页面上那个灰按钮旁边写的**同一句**。
        //   走到这儿必是 `!requeueFn`，所以取到的就是它。
        return json({ ok: false, msg: pressVerdict().why }, 409);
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
 * 起扫码页（幂等：已在跑就直接返回），绑**回环**这一张地址（2026-10-02 拆掉 ② 之后）。
 * 同步返回 { started, url, urls, note, canRequeue }；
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
 *
 * `getLoginState`（2026-10-02 常驻起）：读 watch 缓存的**当前登录态** `{state,text,at}`，没判出来时 null。
 *   **本模块不自己判登录态** —— 判据 owner 是 llbot-login-state.js（同 watch 的 manualRequeue 读
 *   lastProxyState 的理由：同一判据两份拷贝必漂移，09-20 的 OK_RE 已经栽过）。它在这里就两个用途：
 *   绿档 ⇒ 结论改 `idle`（否则按码龄判会对着一份登着的好系统喊"八成卡住了"）；红/黄 ⇒ 按钮才可点。
 *   **不注入**（手动起页面、或测试没给）⇒ 读不到 ⇒ 一律按"不许按"处理，页面写明为什么。
 *
 * `onBindError`：端口绑不上时的留痕回调（watch 注进来写 health.log）。只给一行 console 是不够的 ——
 *   ":3099 起不来"意味着**扫码页等于没有**，这种事必须在健康日志里看得见。
 *
 * `loginCheckS`：watch 的健康检查周期（秒），由 watch 注入。页面拿它跟人解释"这份登录态结论有多旧、
 *   多久刷新一次"—— 别在这里写死 60（那会是同一个常量的第二份拷贝，watch 改了周期页面就会报旧数字，
 *   而人正是照它决定按不按那个**不可逆**的钮）。不注入时用同一个默认值。
 */
function startQrServe({ port = PORT, onRequeue = null, hosts = null, uin: uinOpt = null, dataDir: dirOpt = null,
                        onQuarantine = null, getLoginState = null, onBindError = null, loginCheckS: checkSOpt = null } = {}) {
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
  loginStateFn = typeof getLoginState === 'function' ? getLoginState : null;
  bindErrorFn = typeof onBindError === 'function' ? onBindError : null;
  if (checkSOpt) loginCheckS = Number(checkSOpt);
  lastRequeueAt = 0;

  // 绑定地址：**只绑回环**（2026-10-02 拆掉 ②）。`hosts` 只有测试会传；
  //   无论传什么，**永远不会出现 0.0.0.0**（见文件头「暴露面」）。
  const bindHosts = hosts || [HOST];
  const handler = makeHandler();

  const made = [];
  for (const h of bindHosts) {
    const srv = http.createServer(handler);
    srv.on('error', (e) => {
      const note = `监听 ${h}:${port} 起不来：${e.message}` +
        (h === HOST ? '（连本机回环都起不来，扫码页等于没有）' : '（这张地址没绑上，其余仍可用）');
      console.log(`[qr] ⚠️ ${note}`);
      // 留痕给 watch 写 health.log。**回调自己出错不能带走监听逻辑**（错误处理路径里再抛一层
      //   会让下面的 filter/置空全都不执行，本仓在"错误分支里再出事"上栽过）。
      if (bindErrorFn) { try { bindErrorFn(note); } catch { /* ignore */ } }
      // **只清自己那一份**（同 distill 的 releasePidFor 教训）：多地址里某一张绑不上
      //   （EADDRNOTAVAIL 最常见）不该把好的那张也一起丢掉。
      //   生产上只绑回环 ⇒ 这条分支只有测试注入多地址时才会走到。
      servers = servers.filter(x => x.srv !== srv);
      if (!servers.length) ctrlToken = null;
    });
    srv.listen(port, h);
    made.push({ srv, host: h });
  }
  servers = made;

  const r = qrResult(true);
  console.log(`[qr] 扫码页已就绪 ${r.urls.join(' + ')}（900×900 重渲染` +
    `${QRCode ? '' : ' ⚠ 缺 qrcode，只能给原图'}）`);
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
  // 读登录态与留痕这两个注入同理复位：**尤其 loginStateFn** —— 它读的是 watch 的模块级缓存，
  //   测试里注入的替身若留在模块上，下一次真跑就会拿一份陈旧的登录态去判按钮能不能按。
  loginStateFn = null;
  bindErrorFn = null;
  loginCheckS = 60;          // 同上：注入进来的周期也别留在模块上（默认值 = watch 的那个周期）
  lastRequeueAt = 0;
}

module.exports = {
  startQrServe, stopQrServe, latestQrContent,
  verdictOf, pageHtml,
  PORT, REFRESH_S, STALE_EXTRA_S, REQUEUE_COOLDOWN_MS, QR_URL_LINE_RE,
};
