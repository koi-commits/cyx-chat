'use strict';
// msg-history.js — ④「不丢话」的数据层：向 LLBot 要 cyx↔lzt 的服务端历史，捞出掉线窗口里漏掉的。
//
// 为什么需要它（2026-09-28 ⑤ 实测结论）：QQ 服务端**存着**停机期间 lzt 发的离线消息，
//   但**从不在重连时推给我们** —— 4 次受控观测（间隔 18s / 2m11s / 3m58s / 4m55s），
//   LLBot 日志里 0 次 `[收-`，而服务端历史一次不落地全在。⇒「存着」那一半能捞，
//   「不推」那一半只能我们自己补。本模块只负责**捞**；补日志/回放给 cyx 在 watch.js。
//
// 只读：get_friend_msg_history 不改任何服务端状态、不写任何本地文件。
//   ⚠️ 绝不打印 token —— 这条连接用的是 OneBot 正向 WS，不带 token 参数。
//
// 分层：本文件里**所有判据都是纯函数**（不碰网络、不碰磁盘）⇒ 可以脱离真实管道单测；
//   只有 `fetchHistory` 碰网络，且它**永不抛**（一切失败都归到 `{ok:false, reason}`）。
//   理由同本仓的老规矩：判据和 I/O 混在一起就没法把边界跑遍。

const path = require('path');

// 一页拉多少条。50 条覆盖绝大多数掉线窗口；真更长就**往回翻页**（见 fetchHistoryPaged），
//   翻到上限还没到底才由 `isTruncated` 兜底说实话。
const HISTORY_COUNT = 50;
// 一次登录最多往回翻几页（4 页 = 200 条）。有界是硬要求：这是个登录时跑的旁路，
//   不许因为"服务端还有更早的"就一直翻下去。200 条已远超正常掉线窗口。
const HISTORY_MAX_PAGES = 4;
const DEFAULT_TIMEOUT_MS = 5000;

// ⚠️ ws 用 **LLBot 自带的那一份**（`D:\LLBot\bin\llbot\node_modules\ws`）—— watch 的依赖树里没有 ws，
//   而自己再装一份会在两条路径上都留下"哪个是当前版本"的问题。按 data 目录的相对位置推，
//   路径变了也跟着走；实在找不到才退回字面量。
const DEFAULT_DATA_DIR = process.env.CYX_LLBOT_DATA || 'D:/LLBot/bin/llbot/data';

function resolveWs() {
  const cands = [
    path.join(DEFAULT_DATA_DIR, '..', 'node_modules', 'ws'),
    'D:/LLBot/bin/llbot/node_modules/ws',
  ];
  let lastErr = null;
  for (const c of cands) {
    try { return require(c); } catch (e) { lastErr = e; }
  }
  throw new Error(`找不到 ws 模块（试过 ${cands.join(' / ')}）：${lastErr && lastErr.message}`);
}

// === 纯判据 ===

// 对话日志里 **lzt** 那一行的前缀。注意说话人两侧的 `**` 与冒号后的空格都要写死 ——
//   全库写口（watch 的 appendEntryToConvLog）产出就是这个形状，松一点会匹配到别的行。
const LZT_LINE_RE = /^\[(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})\]\s+\*\*lzt\*\*:\s?/;

// 水位线：日志里最新一条 **lzt** 消息的时刻（epoch ms，**按分钟对齐**）。没有则返回 0。
//
// ⚠️ 为什么只认 lzt 行、不认"最后一行"：我们要捞的是**入站**。cyx 自己的出站（含孤儿出站）
//   是本地生成的、一定已经记下了，拿它们的时刻当水位线会把真实漏掉的入站挡在外面
//   （比如 cyx 15:52 回过一句、lzt 15:55 发的消息没收到 ⇒ 拿 15:52 当线就漏了它，拿
//   "最新 lzt 行"当线才对）。
//
// ⚠️ 时间戳按**本地时区**解析（`new Date('YYYY-MM-DDTHH:MM')` 走进程本地时区）。日志写的就是
//   本地时间，本机在 Asia/Shanghai ⇒ 对得上。
function parseLztWatermarkMs(logText) {
  let max = 0;
  for (const line of String(logText || '').split('\n')) {
    const m = LZT_LINE_RE.exec(line);
    if (!m) continue;
    const t = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`).getTime();
    if (Number.isFinite(t) && t > max) max = t;
  }
  return max;
}

// 消息落到**分钟**：日志只有分钟精度，比水位线必须降到同一格，否则必然重复回补。
//   代价是同分钟内"收到过一条、另一条漏了"分辨不出来 —— 那是分钟精度本身的下限，认了：
//   宁可偶尔漏补一条（他下次开新会话还能从日志里读到），也绝不往日志里写重复的对话。
function floorMinute(sec) {
  return Math.floor(Number(sec) / 60) * 60;
}

// 漏掉的入站：历史里**不是 cyx 发的**、且**分钟**严格晚于水位线的，按时间升序返回。
function pickMissed(msgs, watermarkMs, cyxUserId) {
  const self = String(cyxUserId);
  const wm = Number(watermarkMs) || 0;
  return (msgs || [])
    .filter((m) => m && String(m.userId) !== self && floorMinute(m.sec) * 1000 > wm)
    .sort((a, b) => a.sec - b.sec);
}

// 拉回来的历史有没有可能被条数上限截断：拉满了 `count` 条、而其中**最老的一条**仍比水位线新
//   ⇒ 水位线到它之间可能还有没取到的。
//   这不是洁癖：截断时若不说，cyx 会照着框架句对 lzt 讲"一条没少"（演练里他真这么说了），
//   那是对人的一句**假安慰**。
//   ⚠️ 调用方（watch.js）必须把它与分页器的 `capped` **取与**：服务端已经翻到底时
//     （`capped:false`）"更早的"根本不存在，只剩这个判据会说出那句假安慰（2026-10-02）。
function isTruncated(msgs, watermarkMs, count) {
  const list = msgs || [];
  if (list.length < Number(count || 0)) return false;
  const oldest = list.reduce((a, m) => (a === null || m.sec < a ? m.sec : a), null);
  return oldest !== null && floorMinute(oldest) * 1000 > (Number(watermarkMs) || 0);
}

// 回放文本：一句框架句（让他知道这是**旧**的、且时间不用回）+ 每条带 `[HH:MM]`。
//
// ⚠️ 两条红线（2026-09-28 演练验证过，见 docs/cyx-chat-pitfalls.md）：
//   ① **必须说时间不用回**。不说的话他会去回"你 15:37 问我在不在"这类话 —— 而那是几小时前的事。
//      括号里的 `不用专门回时间，直接看内容回就行` 就是压这个的（演练里压住了，他没回时间）。
//   ② **不许顺着"消息丢了/收不到"说**。我们只知道"没接到"，不知道服务端到底留没留 ——
//      同一份措辞红线在 notify-mail.js 里也有一条（`downText` 的措辞）。
function buildReplayText({ downMs, missed, truncated, downText }) {
  const dur = (typeof downText === 'function' ? downText(downMs) : null) ||
    '掉线了一段（起点没看到，所以报不出多久）';
  const caveat = truncated ? '（更早的可能还有没拉到的）' : '';
  // ⚠️ 抬头只交代"这几条为什么晚到"和"方括号里是什么"，**不许邀请他交代自己**（2026-10-02）：
  //   旧写法是「cyx 掉线了一段，刚刚才登回来」—— 那正好是③ 那句套话（"我刚才断了会儿线，才刚回来"）
  //   的种子。lzt 拆 ③ 要的是**接着内容回**，不是听一句解释，所以这里把话问死。
  const head = [
    `（系统：cyx ${dur}，这些是 lzt 在那期间发的消息，刚补到你这儿。`,
    '  方括号里是**每条发出来的时刻** —— 给你感知那会儿几点用的，',
    `  不用专门回时间，直接看内容回就行。${caveat}`,
    '  别解释断线、也别道歉 —— 他要的不是解释，是你的回话。）',
  ].join('\n');
  const body = (missed || []).map((m) => `[${hhmm(m.sec)}] ${m.text}`).join('\n');
  return `${head}\n\n${body}`;
}

// 本地时间 HH:MM（与日志同一种本地时区口径）
function hhmm(sec) {
  const d = new Date(Number(sec) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

// === 网络层 ===

// OneBot 消息段 → 一行文本。text 原样；图片/贴纸留个标记（不然回放里会出现空条目）；
//   face（QQ 小黄脸）**丢掉** —— 它在历史里只有 id，翻成 `[face]` 是施工味，翻成表情又不准。
function segText(seg) {
  if (!seg || typeof seg !== 'object') return '';
  const d = seg.data || {};
  switch (seg.type) {
    case 'text': return d.text || '';
    case 'image': return '[图片]';
    case 'mface':
    case 'market_face': return '[贴纸]';
    default: return '';
  }
}

// OneBot 消息 → {sec, userId, text}。任何一项拿不到就返回 null（宁可不回放，也不回放一条空的）。
function normalize(m) {
  if (!m || typeof m !== 'object') return null;
  const sec = Number(m.time || m.timestamp || 0);
  const userId = String((m.sender && m.sender.user_id) || m.user_id || '');
  let text = '';
  if (typeof m.message === 'string') text = m.message;
  else if (Array.isArray(m.message)) text = m.message.map(segText).join('');
  else if (m.raw_message) text = m.raw_message;
  text = String(text).trim();
  if (!sec || !userId || !text) return null;
  return { sec, userId, text };
}

// 原始列表里最小的 `message_seq`（= 这页最老那条）。拿不到就 null（⇒ 调用方认定"翻不动了"，
//   宁可停在原地，也不拿一个瞎猜的游标去翻 —— 翻错就是死循环或者重复一整页）。
function minSeq(list) {
  let min = null;
  for (const m of list || []) {
    const s = Number(m && (m.message_seq != null ? m.message_seq : m.real_seq));
    if (!Number.isFinite(s) || s <= 0) continue;
    if (min === null || s < min) min = s;
  }
  return min;
}

// 打一页。**永不抛** —— 一切失败都变成 {ok:false, reason}。
//   超时是硬上限：watch 的健康检查每分钟一轮，卡住的连接会一轮压一轮地叠起来。
//
// `beforeSeq` = 往回翻的游标（`fetchHistoryPaged` 用）。语义依据是 2026-10-02 的只读探针
//   （`.scratch/probe-history-paging.js`）：`message_seq=N, count=C` ⇒ 返回**序号 ≤ N 的最近 C 条**。
//   不给 `message_seq` 就是"最新 C 条"。所以往回翻要传「上一页最老那条的 seq − 1」。
//   ⚠️ 三样都实测过才敢写：给 `message_id` 当游标**不翻**（返回的还是最新一页，不报错 ——
//     最坏的那种失败：看着像成功）；不给游标当然是原地不动。
//
// `oldestSeq` 按**原始**列表算，不是按 normalize 之后的 —— normalize 会丢掉没有正文的消息
//   （纯小黄脸等），拿"清洗后最老那条"当游标会**指错**、翻出一页重复的。
async function fetchHistory({ userId, count = HISTORY_COUNT, timeoutMs = DEFAULT_TIMEOUT_MS, port, beforeSeq = null }) {
  let WebSocket;
  try { WebSocket = resolveWs(); } catch (e) { return { ok: false, reason: e.message }; }

  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws && ws.close(); } catch { /* 关不掉就算了 */ }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: `超时（${timeoutMs}ms）` }), timeoutMs);

    const echo = 'mh' + Date.now();
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}`);
    } catch (e) {
      return finish({ ok: false, reason: e.message });
    }
    const params = { user_id: Number(userId), count };
    if (Number(beforeSeq) > 0) params.message_seq = Number(beforeSeq);
    ws.on('open', () => {
      ws.send(JSON.stringify({ action: 'get_friend_msg_history', params, echo }));
    });
    // ⚠️ 只认回显 —— 同一条 WS 上还会有 meta_event / 心跳帧，不筛就会拿错包。
    ws.on('message', (data) => {
      const s = data.toString();
      if (!s.includes(echo)) return;
      let j;
      try { j = JSON.parse(s); } catch { return finish({ ok: false, reason: '响应不是 JSON' }); }
      if (j.status !== 'ok' && j.retcode !== 0) {
        return finish({ ok: false, reason: `retcode=${j.retcode} ${j.message || j.msg || ''}`.trim() });
      }
      const list = (j.data && (j.data.messages || j.data)) || [];
      if (!Array.isArray(list)) return finish({ ok: false, reason: '响应里没有消息数组' });
      finish({
        ok: true,
        msgs: list.map(normalize).filter(Boolean),
        got: list.length,
        oldestSeq: minSeq(list),
      });
    });
    ws.on('error', (e) => finish({ ok: false, reason: e.message }));
  });
}

// 往回翻页，把一页装不下的掉线窗口补全（2026-10-02 新增，第 ③ 件欠账）。
//
// 为什么以前写"50 条上限"却要改：那 50 是**一页**的量，不是服务端的量 —— 一条 3 小时的掉线
//   里 lzt 要是发了 60 条，后 10 条就永远补不回来（cyx 只会看到一句"更早的可能还有没拉到的"）。
//   探针证明能翻页之后，这就是个**白白留着的洞**，不是边界。
//
// 停止条件（两条，取先到者）：
//   (a) 服务端给不满一页 ⇒ `exhausted`，到底了，**不是**截断；
//   (b) 翻到 `maxPages` ⇒ `capped`，可能还有更早的 —— 由调用方决定要不要说这句实话。
//
// ⚠️ **中途翻页失败不许把第一页一起丢掉**：第一页（最新 50 条）才是掉线窗口的主体，
//   第 2~4 页是"顺带往回多够一点"。失败就 `degraded` 带上原因返回已有部分，且按 `capped`
//   处理（不知道够没够到底 ⇒ 保守当没够）；静默吞掉这一条是不行的（本仓"无声失败"的老罪）。
//
// `fetchOne` 是给单测留的接缝：默认就是真网络那一层，测试塞假的分页器进来，判据不用碰网络。
async function fetchHistoryPaged({
  userId, port, count = HISTORY_COUNT, maxPages = HISTORY_MAX_PAGES,
  timeoutMs = DEFAULT_TIMEOUT_MS, fetchOne = fetchHistory,
} = {}) {
  const all = [];
  let beforeSeq = null;
  let pages = 0;
  for (let i = 0; i < maxPages; i++) {
    const p = await fetchOne({ userId, port, count, timeoutMs, beforeSeq });
    if (!p || !p.ok) {
      // 第一页就失败 = 什么都没有，照旧走"这次补不了"那条路（上层会排续试）。
      if (i === 0) return { ok: false, reason: (p && p.reason) || '未知失败', msgs: [], pages: 0 };
      return { ok: true, msgs: all, pages, exhausted: false, capped: true, degraded: p && p.reason };
    }
    pages++;
    all.unshift(...p.msgs); // 更老的一页放到前面 ⇒ 合并后仍是升序
    if (p.got < count) return { ok: true, msgs: all, pages, exhausted: true, capped: false };
    const oldest = Number(p.oldestSeq);
    // 翻到会话第一条了 —— 服务端确实拿不出更早的 ⇒ 真"到底"，不是截断。
    if (Number.isFinite(oldest) && oldest > 0 && oldest <= 1) {
      return { ok: true, msgs: all, pages, exhausted: true, capped: false };
    }
    // ⚠️ 拿不到序号（null/NaN）**不是**"到底了"：编一个游标去翻只会翻出重复页或死循环，
    //   所以停手 —— 但要按**不知道**处理（capped:true），别把未知说成"已拉全"。
    if (!Number.isFinite(oldest) || oldest <= 0) {
      return { ok: true, msgs: all, pages, exhausted: false, capped: true };
    }
    beforeSeq = oldest - 1;
  }
  return { ok: true, msgs: all, pages, exhausted: false, capped: true, degraded: null };
}

module.exports = {
  HISTORY_COUNT,
  HISTORY_MAX_PAGES,
  DEFAULT_TIMEOUT_MS,
  parseLztWatermarkMs,
  pickMissed,
  isTruncated,
  buildReplayText,
  floorMinute,
  hhmm,
  segText,
  normalize,
  minSeq,
  fetchHistory,
  fetchHistoryPaged,
};
