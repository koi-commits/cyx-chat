'use strict';
// 单测：④「不丢话」（2026-09-28 建；2026-10-02 拆掉 ③/③' 之后只剩这一半）。
// 跑法：node --test memory/watch-missed-recall.test.js
//
// 要解决的问题：cyx 掉线时 lzt 发的那几条，QQ 服务端**存着**但**从不主动推**（⑤ 的 4 次受控观测，
//   窗口 18s / 2m11s / 3m58s / 4m55s，LLBot 日志里 0 次 `[收-`，而 get_friend_msg_history 一条不落全在）。
//   ⇒ 登录态转绿时按**水位线**自己捞回来，两步缺一不可：
//     A 回补对话日志（appendMissedEntries，按**原始时刻**写回）
//     B 合并成一条 `/replay` 给 cyx —— **光补日志他不会回**：他是"一直醒着"的，session 里已有自己的
//       上下文，不会中途重读日志（那 200 行只在会话**启动**时当 L2 常驻加载一次）。
//
// ⚠️ 为什么走 /replay、**不走 filter 的 :3003 inject**（这条是设计红线，不是实现细节）：
//   inject 落的是 cc-connect 的 `qq:0` 系统会话（s56），与 lzt 那条通道（s58）**不是同一个
//   Claude 会话** —— 补到那儿 cyx 根本读不到，反而会把 s56 撑成"用户消息堆积"（2026-09 那次
//   watch 误报卡死循环就是这么来的）。
//
// ⚠️ 2026-10-02：③「不白等」的断线注记（对话日志里的 `**系统**:` 行 + 同文案的 /replay 投递）已按
//   lzt 要求**整个拆掉**（「把这个断线回复也删了」）—— 登回来不再主动说"我刚断了会儿线"。
//   本文件末尾的反面对照钉住它不会悄悄长回来。
//
// 两层（沿用 watch-stuck-freeze.test.js 的写法）：
//   ① 行为 —— 把写函数从 watch.js 里**抽出来真跑**（桩 fs/原子写），
//      ⚠️ 不是复写一份：测副本等于没测（本仓被两份 OK_RE 的漂移害过一整天）。
//   ② 接线 —— 只做源码静态检查，**绝不 require watch.js**（一加载就抢锁 + 起定时器，会把线上 watch 顶掉）。

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const NL = String.fromCharCode(10);
const SRC = fs.readFileSync(path.join(__dirname, 'watch.js'), 'utf8');

function stripComments(src) {
  return src.split(NL).filter((l) => {
    const t = l.trim();
    return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'));
  }).join(NL);
}
const CODE = stripComments(SRC);

// 取出一个顶层函数（到下一个顶层声明为止）。也不用正则（本仓的 Write 通道对反斜杠不稳）。
function bodyOf(src, name) {
  const lines = src.split(NL);
  const heads = ['function ' + name + '(', 'async function ' + name + '('];
  let s = -1;
  for (let i = 0; i < lines.length; i++) {
    if (heads.some((h) => lines[i].trim().startsWith(h))) { s = i; break; }
  }
  if (s < 0) return null;
  const tops = ['function ', 'async function ', 'const ', 'let ', 'class ', 'module.exports'];
  let e = lines.length;
  for (let i = s + 1; i < lines.length; i++) {
    if (tops.some((h) => lines[i].startsWith(h))) { e = i; break; }
  }
  return stripComments(lines.slice(s, e).join(NL));
}

const SHARED_SRC = bodyOf(SRC, 'appendEntryToConvLog');
const PAIR_SRC = bodyOf(SRC, 'appendToLog');
const MISSED_SRC = bodyOf(SRC, 'appendMissedEntries');
const RECOVER_SRC = bodyOf(SRC, 'recoverMissed');
// ④ 拉历史要重试（2026-09-28 收口时加的）：登录后那几秒 OneBot 还没就绪 ⇒ retcode=1200。
//   recoverMissed 调它 ⇒ 凡是抽 recoverMissed 的沙箱都必须把它一起抽进去（否则 ReferenceError）。
const RETRY_SRC = bodyOf(SRC, 'fetchHistoryWithRetry');
// downText 是**纯函数**、又是掉线时长文案的唯一来源，连它一起抽进沙箱真跑。
const DOWN_SRC = bodyOf(fs.readFileSync(path.join(__dirname, 'notify-mail.js'), 'utf8'), 'downText');
// 洞 1 / 洞 2 的两个出口 + 它们的续跑闸（2026-10-02）：同样**抽出来真跑**，不复写。
const SCHEDULE_SRC = bodyOf(SRC, 'scheduleRecallRetry');
const DELIVER_SRC = bodyOf(SRC, 'deliverReplay');
const DRAIN_SRC = bodyOf(SRC, 'drainMissedRecall');

// ── 抽取器：把真函数放进一个有桩的沙箱里跑 ──────────────────────────────
// 模块级的状态（MEMORY_DIR/checkpoint/…）在沙箱里**同名**重声明，抽出来的源码一个字都不用改。
function makeHarness({ src, extraDeps = {}, extraDecls = '' } = {}) {
  const files = new Map();
  const calls = { writes: [], logs: [], mkdir: 0 };
  const stubFs = {
    existsSync: (p) => files.has(p),
    mkdirSync: () => { calls.mkdir++; },
    readFileSync: (p) => { if (!files.has(p)) throw new Error('ENOENT'); return files.get(p); },
  };
  const deps = {
    __src: src,
    MEMORY_DIR: 'M:',
    ACTIVE: 'M:/LOG.md',
    getActiveLogPath: () => deps.ACTIVE,
    atomicWriteSync: (p, content) => { calls.writes.push({ path: p, content }); files.set(p, content); },
    checkpoint: { unDistilled: 0 },
    downText: null,   // 下面用真身填上
  };
  // 只交回**这段源码里真的定义了的**那几个 —— 硬写三个名字会让"只抽了一个"的用例
  //   ReferenceError 炸在 return 行上（报错点在沙箱里，读着像判据坏了）。
  //   不用 eval：直接在 Node 侧扫出这段源码定义了哪些顶层 function，静态拼进 return。
  // ⚠️ `(?:async )?` 是为 recoverMissed 加的：它是 `async function`，旧正则只认 `^function`，
  //   它会**静默地不进 return 列表**（沙箱照样建得起来，只有调到那个名字时才 ReferenceError）。
  const defined = (deps.__src.match(/^(?:async )?function (\w+)\(/gm) || [])
    .map((s) => s.replace(/^(?:async )?function /, '').replace(/\($/, ''));
  const sandbox = `const fs = deps.FS, MEMORY_DIR = deps.MEMORY_DIR, checkpoint = deps.checkpoint;
const { getActiveLogPath, atomicWriteSync, downText } = deps;
${extraDecls}
const console = { log: (...a) => deps.__log(a.join(' ')), error: (...a) => deps.__log(a.join(' ')) };
${deps.__src}
return { checkpoint, ${defined.join(', ')} };`;
  // downText 的真身：单独抽出来放进同一个沙箱（同一份源码，不是副本）
  const downSandbox = `return (function(){ ${DOWN_SRC} return downText; })();`;
  deps.downText = new Function(downSandbox)();
  const api = new Function('deps', sandbox)(Object.assign(deps, extraDeps, {
    FS: stubFs,
    __log: (s) => calls.logs.push(s),
  }));
  return { api, files, calls };
}

// 独立的"今天"推导（手动 UTC+8），**不**复用被测代码那句 toLocaleDateString ——
//   用同一句重算就是"测我自己写的拷贝"，日期头写错也照样绿。
function todayCN() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

test('前置：四个函数 + downText 都真的抽到了（不是空壳）', () => {
  assert.ok(SHARED_SRC && SHARED_SRC.includes('atomicWriteSync(active, content + newContent)'),
    '抽到 appendEntryToConvLog 本尊（含那次唯一的原子写）');
  assert.ok(PAIR_SRC && PAIR_SRC.includes('checkpoint.unDistilled++'), '抽到 appendToLog');
  assert.ok(MISSED_SRC && MISSED_SRC.includes('**lzt**'), '抽到 appendMissedEntries');
  assert.ok(RECOVER_SRC && RECOVER_SRC.includes('hasMissed'), '抽到 recoverMissed');
  assert.ok(DOWN_SRC && DOWN_SRC.includes('断了不到 1 分钟'), '抽到 downText（文案唯一来源）');
  // 抽错函数时沙箱会以 ReferenceError 炸、报错点看着像判据坏了 —— 这里当场说清是抽取失败。
  assert.ok(!PAIR_SRC.includes('function appendMissedEntries'),
    'appendToLog 应在下一个顶层声明处截断，别把回补函数一起吃进来');
});

test('① 消息之路没被重构改样：日期头 + 两条 + 空行，字节一致', () => {
  // 这次为了共用写口把 appendToLog 拆成了两截 —— 拆错了是**静默**变形（cyx 的上下文就是这份日志）。
  //   所以按老形状逐字钉一遍。
  const h = makeHarness({ src: PAIR_SRC + NL + SHARED_SRC });
  const ok = h.api.appendToLog({ lzt: '在吗', cyx: '在', lztTime: `${todayCN()} 14:30`, cyxTime: `${todayCN()} 14:31` });
  assert.equal(ok, true);
  assert.equal(h.calls.writes.length, 1, '★ 一次追加只落一次盘（原子写的粒度别被拆细）');
  const got = h.calls.writes[0].content;
  assert.equal(got,
    `${NL}${NL}## ${todayCN()}${NL}${NL}` +
    `[${todayCN()} 14:30] **lzt**: 在吗${NL}[${todayCN()} 14:31] **cyx**: 在${NL}${NL}`,
    '★ 与重构前逐字节相同（日期头缺了⇒cyx 读不到当天；多一个换行⇒distill 分节错位）');
  assert.equal(h.api.appendToLog({ lzt: '嗯' }) && h.calls.writes.length, 2, '第二次也写');
  assert.equal(h.calls.writes[1].content.split(`## ${todayCN()}`).length - 1, 1,
    '★ 日期头只插一次（第二次追加还插的话，日志会被切成两个当天小节）');
  assert.equal(h.api.appendToLog({ lzt: 'x' }) && h.calls.logs.length > 0, true);
});

test('① 孤儿出站（lzt: null）不编造 lzt 那一行', () => {
  const h = makeHarness({ src: PAIR_SRC + NL + SHARED_SRC });
  h.api.appendToLog({ lzt: null, cyx: '自说自话' });
  const got = h.calls.writes[0].content;
  assert.ok(got.includes('**cyx**: 自说自话'));
  assert.ok(!got.includes('**lzt**'), 'lzt 没说话就别替他写一行（那会进 distill 原料）');
});

test('② 共享写口只有一个：三个函数加起来只出现一次 atomicWriteSync', () => {
  // 单一写口不是为了好看：EPERM 那条老坑（同文件连写两次第 2 次必炸）正是靠"每轮只落一次盘"守住的，
  //   而日期头判据写两份必然漂（本仓被两份 OK_RE 害过一整天）。
  const all = [SHARED_SRC, PAIR_SRC, MISSED_SRC].join(NL);
  assert.equal(all.split('atomicWriteSync(').length - 1, 1,
    '★ 写盘只许有一处（在 appendEntryToConvLog 里）；谁再在 appendToLog/appendMissedEntries 里写一次就红');
  assert.ok(PAIR_SRC.includes('appendEntryToConvLog('), 'appendToLog 走共享写口');
  assert.ok(MISSED_SRC.includes('appendEntryToConvLog('), 'appendMissedEntries 走同一个共享写口');
});

// ── ④「不丢话」：A 回补对话日志 ──────────────────────────────────────

test('④ 回补：那几行**按原始时刻**写回，一次原子写', () => {
  // 水位线判出来的是"比日志里最新一条 lzt 消息还新"的入站 —— 它们该出现在**自己原本的时刻**上，
  //   于是日志里会出现"时间倒着走"的一小段。这正是 cyx 下次读 L2 时该看到的样子。
  const h = makeHarness({ src: MISSED_SRC + NL + SHARED_SRC });
  const mk = (hm) => ({ sec: Math.floor(new Date(`${todayCN()}T${hm}`).getTime() / 1000), userId: '2677900455', text: 'm' + hm });
  assert.equal(h.api.appendMissedEntries([mk('15:37'), mk('15:38')]), true);
  assert.equal(h.calls.writes.length, 1, '★ 回补只落**一次**盘（同文件连写两次、第 2 次 rename 必 EPERM）');
  const got = h.calls.writes[0].content;
  assert.match(got, /^\n\n## \d{4}-\d{2}-\d{2}\n\n\[/, '走的是同一个写口（日期头照插）');
  assert.match(got, new RegExp(`\\[${todayCN()} 15:37\\] \\*\\*lzt\\*\\*: m15:37`), '★ 按原始时刻补回原位');
  assert.match(got, new RegExp(`\\[${todayCN()} 15:38\\] \\*\\*lzt\\*\\*: m15:38`));
});

test('④ 回补的说话人是 **lzt** 本人 —— 那是他真说过的话，原样补录', () => {
  const h = makeHarness({ src: MISSED_SRC + NL + SHARED_SRC });
  h.api.appendMissedEntries([{ sec: 60, userId: '2', text: 'x' }]);
  const got = h.calls.writes[0].content;
  assert.match(got, /\*\*lzt\*\*: x/);
  assert.ok(!got.includes('**cyx**'), '★ 不许写成 cyx 说的 —— 那是替他伪造一句他没说过的话（红线）');
  assert.doesNotMatch(got, /\*\*系统\*\*/, '③ 已拆：回补里不再掺系统注记');
  assert.equal(h.api.checkpoint.unDistilled, 0,
    '回补不涨 unDistilled —— 那几条本来就会被 distill 读到（它们就是 lzt 的对话）');
  // 反面对照：同一沙箱里 appendToLog 是**要**计数的 —— 证明上面那条不是恒真
  const h2 = makeHarness({ src: PAIR_SRC + NL + SHARED_SRC });
  h2.api.appendToLog({ lzt: 'x' });
  assert.equal(h2.api.checkpoint.unDistilled, 1, '对照组：真消息照涨（否则是沙箱坏了，不是回补对）');
});

// ── ④ 接线 ──────────────────────────────────────────────────────────

test('④ 接线：recoverMissed 的几条判据', () => {
  const rm = bodyOf(SRC, 'recoverMissed');
  assert.ok(rm, '取到 recoverMissed 函数体');
  assert.ok(rm.includes('Math.max(parseLztWatermarkMs(logText), pendingLztMs())'),
    '★ 水位线在**拿到历史之后**才算，且必须并上 pendingLzt' +
    '（刚收到、还没等到回复的入站只在 checkpoint 里，漏了它 ⇒ 回补 + flushPendingLzt 各写一遍 = 重复）');
  assert.ok(rm.indexOf('await fetchHistoryWithRetry(') < rm.indexOf('parseLztWatermarkMs(logText)'),
    '★ 先拉历史、后算水位线。反了就是拿拉取前的旧水位线判 ⇒ 拉取那几秒里落盘的消息会被重复回补');
  assert.ok(rm.indexOf('await fetchHistoryWithRetry(') < rm.indexOf('fs.readFileSync(getActiveLogPath()'),
    '★ 水位线那份日志快照必须在**拉成功之后**才读 —— 快照读早了，拉取（现在还要算上重试，最长一分钟）' +
    '期间落盘的消息不在快照里 ⇒ 被当成"漏了"重复回补（这行原来在函数开头，加重试时一并收进来的）');
  assert.ok(rm.includes('await fetchHistoryWithRetry('),
    '★ 拉历史必须走重试版：登录后那几秒 OneBot 还没就绪 ⇒ retcode=1200，不重试就整个 ④ 作废');
  assert.ok(rm.includes('if (!hasMissed) return;'),
    '★ 没漏就什么都不做 —— 这是"每次 watch 重启都跑一遍"能成立的前提（水位线自限）；' +
    '短抖动因此天然不响，不需要单独的阈值');
  assert.ok(rm.includes('let missed = null;') && rm.includes('if (h.ok) {'),
    '★ 拉历史失败要停在"不知道"（null），不是空数组 —— 空数组会被写成"他没发过消息"');
  assert.ok(rm.indexOf('missed = pickMissed(') > rm.indexOf('if (h.ok) {'),
    '★ 只有在 h.ok 里才去判"漏了哪些"（失败时连判都不判，见行为用例）');
  assert.ok(rm.includes('appendMissedEntries(missed)'),
    '★ 回补拿到的就是那个可能为 null 的 missed —— 不许 `|| []` 兜成空数组');
  assert.equal(rm.split('deliverReplay(').length - 1, 1,
    '★ 一次恢复**只投一条**：filter 的 pendingReplay 只有一槽，投两次会把前一条挤掉' +
    '（投递走 deliverReplay —— 它自己带重投，见下面洞 2 的用例）');
  assert.equal(rm.split('postReplay(').length - 1, 0,
    '★ recoverMissed 里**不许**直接调 postReplay —— 绕过 deliverReplay 就没有重投：' +
    'A（补日志）成了、B（投递）塌了，那几条就永远停在"日志里有、cyx 没见过"');
  assert.ok(rm.includes('buildReplayText({'),
    '回放文本由 msg-history 构造（措辞唯一来源，不许在 watch.js 里再写一份）');
  assert.ok(rm.includes('scheduleRecallRetry({ ms, attempt, reason: h.reason })'),
    '★ 拉失败必须把 ms/attempt 交给续试出口（洞 1）—— 光 console.log 一行等于"漏了没人知道"：' +
    'console 只活在 watch 那个最小化窗口里');
  assert.ok(rm.includes('h.capped === true && isTruncated('),
    '★ 截断要**两个条件同时**成立：翻到了上限（h.capped）**且**手上最老那条仍比水位线新。' +
    '只看 isTruncated 的话，服务端明明已经被翻到底，也会对 lzt 说"更早的可能还有没拉到的" —— 那是句假安慰');
  assert.ok(!rm.includes('等下次登录态转绿'),
    '★ 旧那句"等下次登录态转绿再试"是句谎：下一个转绿可能**永远不来**（登录态一直绿着），' +
    '而拉失败那一刻正是最该自己再试的时候');
});

test('④ 拉历史重试：策略是常量、机制是一次真跑过的循环', () => {
  // 为什么需要它：归档日志实证 —— 登录态刚转绿那几秒拉历史会回 `retcode=1200 Direct client not
  //   logged in`，而**失败不重试**就意味着 ④ 整个作废（lzt 那几条既不进日志也不回放）。
  //   策略与机制分开钉：**怎么重试**由下面两条行为用例真跑，**退避多久**是这里钉死的策略常量。
  const line = SRC.split(NL).find((l) => l.trim().startsWith('const HISTORY_RETRY_DELAYS_MS ='));
  assert.ok(line, '★ 退避表是本模块的一个顶层常量（不是散在函数体里的字面量）');
  assert.match(line, /\[\s*5000,\s*15000,\s*40000\s*\]/,
    '★ 生产退避 5/15/40s，累计 ~60s。**上限是有意的** —— 这段静默期里 cyx 一个字都没说，' +
    '宁可过了一会儿诚实地说"不知道"，也不要让他沉默几分钟；别随手改大');
  assert.ok(RETRY_SRC && RETRY_SRC.includes('HISTORY_RETRY_DELAYS_MS'),
    '函数读的是那个常量（否则又变成同一判据两份拷贝、只改一份）');
  assert.ok(RETRY_SRC.includes('await fetchHistoryPaged('),
    '重试包着的是真拉取（且是**翻页版**），不是另写一条路');
  assert.ok(RETRY_SRC.includes('if (i > 0)'), '首次尝试不等待 —— 否则每次恢复都白等 5 秒');
});

test('④ 接线：回放走 /replay，user_id 必须是 number，且有硬超时', () => {
  const pr = bodyOf(SRC, 'postReplay');
  assert.ok(pr, '取到 postReplay');
  assert.ok(pr.includes("path: '/replay'"), '走 filter 的回放入口');
  assert.ok(pr.includes('ports.inject'), '端口取共享 identity，不许硬编码 3003');
  assert.ok(pr.includes('userId: Number(qq.lzt)'),
    '★ 必须是 number —— filter buildUserMessage 的注释：字符串会被 cc-connect 当系统消息路由进 ' +
    'default 会话 ⇒ 回复归 user_id:0 ⇒ filter 丢弃 ⇒ lzt 收不到（2026-08-10 那颗雷）');
  assert.ok(pr.includes('timeout: 5000'), '硬超时 —— 健康检查每分钟一轮，卡住的请求会叠起来');
});

test('④ 接线：watch 自己死在掉线窗口里那一档也得扫（firstLook 绿）', () => {
  // 2026-09-28 16:06 现场发现：watch 崩在掉线期间、或人扫完码才把 watch 拉起来 ⇒
  //   "红→绿"那一次转移发生在 watch **看不见**的时候，outageSeen 永远是 false
  //   ⇒ 只挂 outageSeen 那一支的话，整段窗口的漏话**永远**捞不回来。
  //   而这一档恰恰是所有旧守卫都绿的原因：它们都在测"watch 在场时"的判据，
  //   没人想到 watch 自己也会死 —— 于是漏的那段时间，日志里发生了什么它一条也不知道。
  const hc = bodyOf(SRC, 'healthCheck');
  const iFirst = hc.indexOf('} else if (firstLook) {');
  assert.ok(iFirst > 0, '★ 绿档里要有 firstLook 那一支（否则 watch 重启跨过的掉线窗口永远补不回来）');
  const seg = hc.slice(iFirst, iFirst + 900);
  assert.ok(seg.includes('recoverMissed({ ms: null })'),
    '★ 起点不可知 ⇒ ms:null（回放抬头因此不报时长，不编一个假精确的数字）');
  assert.ok(!seg.includes('notifyRecovered'),
    '★ 这一支不许发恢复邮件 —— 那不是"刚恢复"，是 watch 刚起来');
});

// ── ④ 行为：把 recoverMissed **真跑**（只桩掉网络与水位线，文案/落盘全走真函数）────────
// recoverMissed 的调用面（模块级依赖在沙箱里用桩顶上）
const RECOVER_DECL = 'const { fetchHistoryPaged, pickMissed, isTruncated, parseLztWatermarkMs, pendingLztMs, ' +
  'postReplay, buildReplayText, ports, qq, HISTORY_COUNT } = deps;';

//   histSeq：按次序喂给 fetchHistory 的返回值（用完停最后一个）—— 用来演"前几次失败、最后一次成功"。
//   retryDelays：沙箱里的退避表。**默认空数组** = 只试一次，测试因此不会真等 60 秒；
//     生产值 [5000,15000,40000] 由本文件那条静态用例钉住（机制在这里真跑、策略在那里钉死）。
//   postReplaySeq：按次序喂给 postReplay 的**回执**（用完停最后一个）—— 用来演"先投不出去、重投才成"。
//     默认 `{"status":"delivered"}`（真 filter 的成功回执形状）。
//   recallRetryMs / replayRetryMs 默认 **0** = 续试/重投立刻到点，测试不必真等十分钟。
//     生产值（10 分钟 / 60 秒 / 各 3 次）由静态用例钉死，理由同 retryDelays：机制在这里真跑、策略在那里钉死。
function runRecover({
  hist = { ok: true, msgs: [] }, histSeq = null, missed = [], retryDelays = [],
  postReplaySeq = null, recallRetryMs = 0, replayRetryMs = 0,
  recallMax = 3, replayMax = 3, truncFlag = false,
}) {
  const replays = [];
  const health = [];
  const bubbles = [];
  const calls = { picked: 0, fetch: 0, replay: 0 };
  const seq = histSeq || [hist];
  const rseq = postReplaySeq || [];
  // ⚠️ __state 必须**长在 src 里**：沙箱只把"这段源码里定义了的顶层 function"放进 return，
  //   写进 extraDecls 的函数拿不到（api.__state 会是 undefined，报错点还看着像判据坏了）。
  const src = [RETRY_SRC, RECOVER_SRC, SCHEDULE_SRC, DELIVER_SRC, DRAIN_SRC, MISSED_SRC, SHARED_SRC].join(NL) +
    NL + 'function __state() { return { pendingRecall, pendingReplayBatch, missedRecallBusy }; }';
  const h = makeHarness({
    src,
    extraDecls: [
      RECOVER_DECL,
      'const HISTORY_RETRY_DELAYS_MS = ' + JSON.stringify(retryDelays) + ';',
      `const RECALL_RETRY_MS = ${recallRetryMs}, RECALL_MAX_ATTEMPTS = ${recallMax};`,
      `const REPLAY_RETRY_MS = ${replayRetryMs}, REPLAY_MAX_ATTEMPTS = ${replayMax};`,
      'let pendingRecall = null, pendingReplayBatch = null, missedRecallBusy = false;',
      'const { writeHealthLog, notifyDesktop } = deps;',
    ].join(NL),
    extraDeps: {
      fetchHistoryPaged: async () => seq[Math.min(calls.fetch++, seq.length - 1)],
      pickMissed: () => { calls.picked++; return missed; },
      isTruncated: () => truncFlag,
      parseLztWatermarkMs: () => 0,
      pendingLztMs: () => 0,
      postReplay: async (t) => {
        replays.push(t);
        if (!rseq.length) return '{"status":"delivered"}';
        return rseq[Math.min(calls.replay++, rseq.length - 1)];
      },
      buildReplayText: ({ missed: m, truncated }) => `REPLAY:${m.length}${truncated ? ':truncated' : ''}`,
      writeHealthLog: (l) => health.push(l),
      notifyDesktop: (t, b) => bubbles.push({ t, b }),
      ports: { llbot: 3001, inject: 3003 },
      qq: { lzt: '2677900455', cyx: '3981196346' },
      HISTORY_COUNT: 50,
    },
  });
  return {
    api: h.api, files: h.files, calls: h.calls, replays, health, bubbles,
    picked: () => calls.picked, fetches: () => calls.fetch,
  };
}

test('④ 行为：漏了话 ⇒ 回补一次盘 + 投一条合并回放', async () => {
  const r = runRecover({ missed: [{ sec: 1, userId: '2', text: 'x' }, { sec: 2, userId: '2', text: 'y' }] });
  await r.api.recoverMissed({ ms: 44 * 60000 });
  assert.equal(r.replays.length, 1, '★ 一次恢复只投一条（filter 的 pendingReplay 只有一个槽位）');
  assert.equal(r.replays[0], 'REPLAY:2', '投的是带消息的回放，不是一句空话');
  assert.equal(r.calls.writes.length, 1, '★ 日志那一路照走 —— 它是长期上下文，与投递不是二选一');
});

test('④ 行为：一条没漏 ⇒ 什么都不做（不投、也不写日志）', async () => {
  const r = runRecover({ missed: [] });
  await r.api.recoverMissed({ ms: 44 * 60000 });
  assert.equal(r.replays.length, 0,
    '★ 没漏就什么都不做 —— 水位线自限，"每次 watch 重启都跑一遍"靠的就是它（短抖动因此天然不响）');
  assert.equal(r.calls.writes.length, 0);
});

test('④ 行为：拉历史失败 ⇒ 不猜、不给 lzt 塞话（但会给自己排续试）', async () => {
  const r = runRecover({ hist: { ok: false, reason: 'timeout' } });
  await r.api.recoverMissed({ ms: 44 * 60000 });
  assert.equal(r.picked(), 0,
    '★ 拉失败时连"漏了哪些"都不判（判了就会拿空数组当结论 ⇒ 把未知说成已知）');
  assert.equal(r.replays.length, 0, '★ 不投 —— ③ 拆掉后，没人再替他开口说"去问问他发过没有"');
  assert.equal(r.calls.writes.length, 0);
  assert.match(r.calls.logs.join('\n'), /拉服务端历史失败/, '静默是另一种病：失败要留痕');
});

test('④ 行为：拉失败会重试，第 3 次拉到 + 有漏话 ⇒ 照投', async () => {
  const fail = { ok: false, reason: 'retcode=1200 Direct client not logged in' };
  const r = runRecover({ histSeq: [fail, fail, { ok: true, msgs: [] }], retryDelays: [0, 0],
    missed: [{ sec: 1, userId: '2', text: 'x' }] });
  await r.api.recoverMissed({ ms: 44 * 60000 });
  assert.equal(r.fetches(), 3, '★ 失败两次、第 3 次才成 —— 重试真的发生了（生产上就是登录后那几秒）');
  assert.equal(r.replays.length, 1, '仍然只投一条（filter 的 pendingReplay 只有一个槽位）');
  assert.match(r.calls.logs.join('\n'), /重试/, '重试要留痕 —— 否则"这条回放为什么晚了一分钟"在日志里无从解释');
});

test('④ 行为：一直拉不到 ⇒ 试满就收（1 + 退避表长度）', async () => {
  const r = runRecover({
    histSeq: [{ ok: false, reason: 'retcode=1200 Direct client not logged in' }],
    retryDelays: [0, 0, 0],
  });
  await r.api.recoverMissed({ ms: 44 * 60000 });
  assert.equal(r.fetches(), 4, '★ 尝试次数 = 1 + 退避表长度，有界 —— 健康检查每分钟还在轮，不许无限重试');
  assert.equal(r.replays.length, 0);
  assert.equal(r.picked(), 0, '失败时连"漏了哪些"都不判（老判据不因为加重试而松口）');
});

// ── 洞 1：拉失败要留痕、要能自己再试（2026-10-02）────────────────────
// 病根：④ 只挂在「红→绿」和 watch 启动两处，而**下一个转绿可能永远不来**。
//   2026-10-02 16:31 那次四次全挂，是靠 17:20 又被顶号、又造出一次转绿才补上的 —— 那是运气，不是设计。

test('★ 洞 1：拉失败 ⇒ health.log 留痕 + 排一次续试，ms 一路带着', async () => {
  const r = runRecover({
    hist: { ok: false, reason: 'retcode=1200 Direct client not logged in' },
    recallRetryMs: 10 * 60 * 1000,
  });
  await r.api.recoverMissed({ ms: 12 * 60000 });
  const st = r.api.__state();
  assert.ok(st.pendingRecall, '★ 失败必须排上续试（病根见本节标题）');
  assert.equal(st.pendingRecall.attempt, 2, '转绿那一次算第 1 次，续试从第 2 次数起');
  assert.equal(st.pendingRecall.ms, 12 * 60000,
    '掉线起点要跟着待办走 —— 续试真捞到东西时，回放抬头报的时长还得用它（丢了就只能报"不知道"）');
  assert.ok(st.pendingRecall.nextAt > Date.now() + 9 * 60 * 1000, '十分钟后再试，不是立刻（立刻试等于把同样的失败连打三遍）');
  assert.match(r.health.join(''), /拉服务端历史失败/, '★ 留痕进 health.log —— console 关掉就没人知道 ④ 这次没做成');
  assert.match(r.health.join(''), /自动续试/);
  assert.equal(r.bubbles.length, 0, '⚠️ 第 1 次失败**不喊人**：十分钟后可能就自愈了，不值得把 ko\'i 叫过来');
  assert.equal(r.replays.length, 0, '也不给 lzt 塞话');
});

test('★ 洞 1：新的一轮作废旧排程 —— **成功**那一支才是能证伪的地方', async () => {
  // ⚠️ 为什么拿"成功"来证：失败分支自己会再排一次（覆盖旧的），所以失败场景下**撤掉作废那行也看不出来**
  //   —— 变异检验 M8 就是这么照出这条用例原来是个空壳的。成功分支什么都不排 ⇒ 只有那里能看见旧排程。
  const r = runRecover({
    histSeq: [{ ok: false, reason: 'x' }, { ok: true, msgs: [] }],
    recallRetryMs: 10 * 60 * 1000,
  });
  await r.api.recoverMissed({ ms: 111 });             // 拉失败 ⇒ 排上一条（ms=111、下次算第 2 次）
  assert.ok(r.api.__state().pendingRecall, '前提：旧排程确实排上了');
  await r.api.recoverMissed({ ms: 222 });             // 新一轮（转绿/启动）拉到了、且没漏话
  assert.equal(r.api.__state().pendingRecall, null,
    '★ 新一轮已经把这窗口结清了，旧排程必须作废 —— 留着它十分钟后会拿**上一段窗口的 ms** 再拉一次，' +
    '而且 attempt 还接着旧账数（"被顶号重来"和"自动续试"两个来源的计数串味，试满的判定跟着错）');
});

test('★ 洞 1：连着第 3 次还失败 ⇒ 放弃自动续试、喊 ko\'i（对 lzt 仍一个字不说）', async () => {
  const r = runRecover({ hist: { ok: false, reason: 'timeout' } });
  await r.api.recoverMissed({ ms: 60000, attempt: 3 });
  assert.equal(r.api.__state().pendingRecall, null, '试满就不再排 —— 有界，不许无限重试');
  assert.equal(r.bubbles.length, 1, '★ 试满必须喊人：这段窗口的漏话日志里没有、cyx 也没见过，只有 ko\'i 能手动补');
  assert.match(r.bubbles[0].t, /没捞回来/);
  assert.equal(r.replays.length, 0, '★ 但对 lzt 一个字都不说 —— ④ 只在**真有内容**时才对他开口（这是"不要套话"的根）');
  assert.match(r.health.join(''), /放弃自动续试/, '放弃也要留痕，否则"为什么没补上"在日志里无从查起');
});

// ── 洞 2：A 成了、B 没成 ⇒ 原文排队等重投（2026-10-02）────────────────
// 病根：A（补日志）先做、水位线随即前进 ⇒ B 那次 /replay 要是失败，没有任何东西会再捞它们一次。

test('★ 洞 2：回放投不出去 ⇒ A 照走、原文排队等重投', async () => {
  const r = runRecover({
    missed: [{ sec: 1, userId: '2', text: 'x' }],
    postReplaySeq: ['error: connect ECONNREFUSED 127.0.0.1:3003'],
  });
  await r.api.recoverMissed({ ms: 60000 });
  const st = r.api.__state();
  assert.equal(r.calls.writes.length, 1, 'A（补日志）照走 —— 它是长期上下文，与投递不是二选一');
  assert.ok(st.pendingReplayBatch, '★ 投不出去要排队：水位线已经前进，没有东西会再捞它们一次');
  assert.deepEqual(st.pendingReplayBatch.texts, ['REPLAY:1'], '留的是**原文**不是计数（重投要用）');
  assert.equal(st.pendingReplayBatch.count, 1);
  assert.equal(st.pendingReplayBatch.attempt, 2, '下一次算第 2 次');
  assert.equal(r.bubbles.length, 0, '⚠️ 第 1 次投失败不喊人 —— 一分钟后就重投了');
});

test('★ 洞 2：重投真投出去了 ⇒ 清槽、留 ✅ 痕、不再投', async () => {
  const r = runRecover({
    missed: [{ sec: 1, userId: '2', text: 'x' }],
    postReplaySeq: ['error: connect ECONNREFUSED', '{"status":"delivered"}'],
  });
  await r.api.recoverMissed({ ms: 60000 });           // 第 1 投失败 ⇒ 排队
  await r.api.drainMissedRecall();                    // 到点（replayRetryMs=0）⇒ 重投
  const st = r.api.__state();
  assert.equal(st.pendingReplayBatch, null, '投出去了就清槽（否则下轮还会再投一遍）');
  assert.equal(st.missedRecallBusy, false, '★ 投完必须放开闸 —— 忘了放的话之后每一轮健康检查都被挡回去');
  assert.equal(r.replays.length, 2, '★ 重投是真的又投了一次 —— 不是只把待办清掉');
  assert.equal(r.replays[1], 'REPLAY:1', '重投的仍是原文');
  assert.match(r.health.join(''), /✅ 漏话回收：捞回 1 条/,
    '★ 这行是"④ 最近有没有生效"的**唯一凭据**：console 会关，health.log 不会');
});

test('★ 洞 2：判据是**白名单** —— 没见过的回执一律当没投出去', async () => {
  // 宁可多投一次，也不能默认它能到：这条路上"以为送到了"的代价是那几条永远没人再管。
  for (const bad of ['', 'timeout', 'error: connect ECONNREFUSED', '{"status":"throttled"}',
    '{"status":"failed","reason":"no_text"}']) {
    const r = runRecover({
      missed: [{ sec: 1, userId: '2', text: 'x' }],
      postReplaySeq: [bad],
    });
    await r.api.recoverMissed({ ms: 60000 });
    assert.ok(r.api.__state().pendingReplayBatch,
      `★ 回执 ${JSON.stringify(bad)} 不认识 ⇒ 必须排队重投（判据写成白名单的用意就在这条）`);
  }
  // 反面：白名单里的两种都得认（否则上面那条恒真）
  for (const good of ['{"status":"delivered"}', '{"status":"queued","reason":"no_cyx"}']) {
    const r = runRecover({ missed: [{ sec: 1, userId: '2', text: 'x' }], postReplaySeq: [good] });
    await r.api.recoverMissed({ ms: 60000 });
    assert.equal(r.api.__state().pendingReplayBatch, null,
      `★ ${good} 是交接成功：queued = cc-connect 不在、filter 缓存着，它一回来就投 —— 那不是失败`);
  }
});

test('★ 洞 2：手上压着一条时新的并进去，**一次**请求投 —— filter 只有一槽', async () => {
  const r = runRecover({
    missed: [{ sec: 1, userId: '2', text: 'x' }],
    postReplaySeq: ['error: boom', '{"status":"delivered"}'],
  });
  await r.api.recoverMissed({ ms: 60000 });           // 第 1 条：投失败 ⇒ 排队
  await r.api.recoverMissed({ ms: 60000 });           // 第 2 条：再投 ⇒ 合并
  assert.equal(r.replays.length, 2, '两次恢复一共投两次请求（不是三次）');
  assert.equal(r.replays[1], 'REPLAY:1' + NL + NL + 'REPLAY:1',
    '★ 分两次投的话，filter 的 pendingReplay 会把前一条挤掉 —— 而两条都是 cyx 该看见的');
  assert.equal(r.api.__state().pendingReplayBatch, null);
  assert.match(r.health.join(''), /捞回 2 条/, '计数记的是并进去之后的总数');
});

test('★ 洞 2：连投 3 次不成 ⇒ 放弃重投 + 喊 ko\'i', async () => {
  const r = runRecover({
    missed: [{ sec: 1, userId: '2', text: 'x' }],
    postReplaySeq: ['error: boom'],                   // 永远投不出去
    replayMax: 3,
  });
  await r.api.recoverMissed({ ms: 60000 });           // 1
  await r.api.drainMissedRecall();                    // 2
  await r.api.drainMissedRecall();                    // 3 ⇒ 触顶
  assert.equal(r.api.__state().pendingReplayBatch, null, '触顶后不再排队（有界）');
  assert.equal(r.bubbles.length, 1, '★ 喊人 —— 日志里补上了但 cyx 这次没看见，得有人知道');
  assert.match(r.bubbles[0].t, /没送到/);
  assert.match(r.health.join(''), /放弃重投/);
  assert.equal(r.calls.writes.length, 1, 'A 步只写一次（重投走的是 B，不会把日志再补一遍）');
});

// ── 续跑闸：两个待办挂在健康检查那一轮上（不新开定时器）──────────────

test('★ 闸：续试到点才动 —— 每轮健康检查都动就等于把十分钟的耐心抽成千次重试', async () => {
  const r = runRecover({ hist: { ok: false, reason: 'x' }, recallRetryMs: 60 * 60 * 1000 });
  await r.api.recoverMissed({ ms: 60000 });
  const before = r.fetches();
  await r.api.drainMissedRecall();
  assert.equal(r.fetches(), before, '★ 没到点不动');
  assert.ok(r.api.__state().pendingRecall, '排程原样留着');
});

test('★ 闸：续试到点 ⇒ 真去再拉一次（并把闸放开）', async () => {
  const fail = { ok: false, reason: 'retcode=1200 Direct client not logged in' };
  const r = runRecover({ histSeq: [fail, { ok: true, msgs: [] }], recallRetryMs: 0,
    missed: [{ sec: 1, userId: '2', text: 'x' }] });
  await r.api.recoverMissed({ ms: 60000 });
  assert.equal(r.fetches(), 1);
  await r.api.drainMissedRecall();
  await new Promise((res) => setTimeout(res, 0));     // 续试是**故意不 await** 的（见静态用例），等它跑完
  assert.equal(r.fetches(), 2, '★ 续试真的又拉了一次 —— 待办不是"清掉就算做过了"');
  assert.equal(r.replays.length, 1, '这次拉到了 + 有漏话 ⇒ 照投');
  assert.equal(r.api.__state().missedRecallBusy, false, '跑完必须放开闸，否则后面每一轮都被挡回去');
});

test('★ 闸：一件欠着时不许同时动第二件（两件都碰 pendingReplayBatch，并发会互相覆盖）', async () => {
  const r = runRecover({
    histSeq: [{ ok: true, msgs: [] }, { ok: false, reason: 'retcode=1200 Direct client not logged in' }],
    missed: [{ sec: 1, userId: '2', text: 'x' }],
    postReplaySeq: ['error: connect ECONNREFUSED'],
    recallRetryMs: 0, replayRetryMs: 0,
  });
  await r.api.recoverMissed({ ms: 60000 });           // 拉到 + 有漏 ⇒ 投失败 ⇒ 排重投
  await r.api.recoverMissed({ ms: 60000 });           // 拉失败 ⇒ 排续试（两件都欠着、且都到点）
  const st = r.api.__state();
  assert.ok(st.pendingReplayBatch && st.pendingRecall, '两件都欠着（前提没成立的话下面两条是恒真）');
  const before = r.fetches();
  await r.api.drainMissedRecall();
  assert.equal(r.fetches(), before,
    '★ 这一轮只补投回放，**没有**顺手再去拉历史 —— 拉历史最长 ~60s，会把这轮健康检查拖住；' +
    '两件同时动还会互相覆盖待办');
  assert.ok(r.api.__state().pendingRecall, '续试的排程原样留着，等下一轮');
  assert.ok(r.api.__state().pendingReplayBatch, '重投又失败了 ⇒ 排第 3 次');
});

test('④ 接线：两个出口 + 闸的几条判据', () => {
  const sc = bodyOf(SRC, 'scheduleRecallRetry');
  const dv = bodyOf(SRC, 'deliverReplay');
  const dr = bodyOf(SRC, 'drainMissedRecall');
  assert.ok(sc && dv && dr, '三个函数都抽到了（抽不到时下面会以"名字 undefined"炸，看着像判据坏了）');

  assert.ok(sc.includes('attempt >= RECALL_MAX_ATTEMPTS'),
    '★ 试满的判定读常量，不许在函数里再写一个字面量 3（同一判据两份拷贝、只改一份 = 没改）');
  assert.equal(sc.split('notifyDesktop(').length - 1, 1, '放弃那一支才喊人，成功/续试不喊');
  assert.ok(sc.includes('writeHealthLog('), '续试与放弃都要落 health.log');

  assert.ok(dv.includes('pendingReplayBatch ? pendingReplayBatch.texts : []'),
    '★ 合并靠的是"把手上压着的那条并进来"，不是另开一份队列');
  assert.ok(dv.split('/"status":"(delivered|queued)"/').length - 1 === 1,
    '★ 成败**只看 filter 的回执**（postReplay 永不抛，一切失败都归到字符串里）—— 且只此一处判据');
  assert.ok(dv.includes('attempt >= REPLAY_MAX_ATTEMPTS'), '重投也是有界的');

  assert.equal(dr.split('missedRecallBusy').length - 1, 5,
    '★ 闸是三段式：1 处起手判 + 2 处上闸 + 2 处放开（多一处少一处都说明改漏了）');
  assert.ok(!/await recoverMissed\(/.test(dr),
    '★ 续试**不许 await** —— 拉历史最长 ~60s（硬超时 5s + 退避 5/15/40s），' +
    '健康检查每分钟一轮，await 会把整轮拖住（转绿那一刻同样是不 await 的）');
  assert.ok(dr.indexOf('pendingReplayBatch &&') < dr.indexOf('pendingRecall &&'),
    '★ 先补投回放（≤5s）再考虑拉历史（最长 ~60s）—— 顺序反了会让欠着的那条多等一轮');

  // 挂在健康检查那一轮上：不新开定时器（本仓已有"setInterval 的 async 回调会叠起来跑"的坑）
  const hc = bodyOf(SRC, 'healthCheck');
  assert.equal(hc.split('drainMissedRecall()').length - 1, 1,
    '★ healthCheck 里有且只有一处 `await drainMissedRecall()`');
  assert.ok(/\bawait drainMissedRecall\(\);/.test(hc), '要 await（一轮内别并发）');
});

test('④ 接线：续试/重投的策略是常量（10 分钟 / 3 次；60 秒 / 3 次）', () => {
  // 机制在上面真跑，**策略**在这里钉死 —— 两边分开，改策略时不会顺手把机制一起改松。
  const line = (n) => SRC.split(NL).find((l) => l.trim().startsWith('const ' + n + ' ='));
  assert.match(line('RECALL_RETRY_MS'), /10 \* 60 \* 1000/,
    '拉历史续试间隔 10 分钟：健康检查每分钟一轮，这个值决定"顶号自愈"这类短故障要多久才被发现');
  assert.match(line('RECALL_MAX_ATTEMPTS'), /=\s*3;/,
    '★ 含转绿那一次共 3 次 —— 上界是为了"要么补上、要么喊人"，不许无限重试');
  assert.match(line('REPLAY_RETRY_MS'), /60 \* 1000/, '回放重投 60 秒（filter 那侧 cc-connect 重连也差不多这个量级）');
  assert.match(line('REPLAY_MAX_ATTEMPTS'), /=\s*3;/);
});

// ── ③ 的遗物：历史注记仍不进 distill 的提炼输入 ──────────────────────

test('③ 遗物：历史 `**系统**` 注记仍不进 distill 的提炼输入', () => {
  // ③ 已于 2026-10-02 拆掉（不再产生新注记），但 09-28 / 10-02 写下的那几条**仍在对话日志里**
  //   —— lzt 没让清，而 distill 读的是日志**末尾 300 行**，它们此刻还在窗口里。
  //   ⚠️ 这条现在是**夹具驱动**的（产生方没了，拿不到"真函数写出的真文本"）⇒ 证明力弱于从前；
  //     它证明的是"消费端还认这个形状"，不是"生产端还写得出这个形状"。
  //   ⚠️ 有保质期：等那几行滑出 300 行窗口，health-check.js 里那条规则和这条测试可以一起删。
  const { filterHealthCheckExchanges } = require('./distill/health-check');
  const noteLine = `[${todayCN()} 17:24] **系统**: cyx 断了 49 分钟，刚刚才登回来。`;

  const source = [
    '[2026-09-28 07:20] **lzt**: 在吗',
    '',
    noteLine,
    '',
    '[2026-09-28 12:38] **lzt**: 老婆你刚才怎么不理我',
  ].join(NL);
  const r = filterHealthCheckExchanges(source);
  assert.ok(r.raw.includes(noteLine), '原文留着 —— cyx 读的就是它');
  assert.ok(!r.extraction.includes(noteLine),
    '★ 注记必须被 distill 挡掉：它是给 cyx 看的脚手架，不是对话；' +
    '放进提炼输入会被当成 cyx 的行为/能力写进人设（技术描述只进 tech-log）');
  assert.ok(r.extraction.includes('**lzt**: 在吗'), '但停机前那句 lzt 要留着');
});

// ── 反面对照：③/③' 拆干净了 ────────────────────────────────────────

test('★ 反面对照：③/③\' 拆干净了 —— 注记、投递、阈值都不许长回来', () => {
  // lzt 2026-10-02：「把这个断线回复也删了」⇒ 拆的是**功能**，不是一句话：产生它的三个函数、
  //   那个只服务于它的阈值、以及恢复块里"够不够格提一嘴"的闸门，都在同一批删掉。
  //   判据用**去注释后的代码**（注释里提到旧名字不算复活 —— 历史记录本来就该留着）。
  for (const dead of ['outageTail', 'appendOutageNote', 'outageNoteReplay', 'OUTAGE_NOTABLE_MS']) {
    assert.equal(CODE.split(dead).length - 1, 0,
      `★ ${dead} 不许出现在代码里（功能已于 2026-10-02 拆除，见本文件头）`);
  }
  const hc = bodyOf(SRC, 'healthCheck');
  assert.ok(hc, '取到 healthCheck 函数体');
  assert.ok(!hc.includes('notable'),
    '★ 恢复块里不该再有"这次断够不够格提一嘴"的闸门 —— 现在只判"漏没漏"');
});

// ── 翻页：一页 50 条装不下的掉线窗口（2026-10-02，第 ③ 件欠账）────────────
// 病根：`HISTORY_COUNT = 50` 是**一页**的量，被当成了上限 ⇒ 3 小时的掉线里 lzt 要是发了 60 条，
//   后 10 条永远补不回来。探针（.scratch/probe-history-paging.js）证明服务端能翻页
//   （`message_seq=N` = 取序号 ≤ N 的最近 C 条）⇒ 这是个白白留着的洞，不是边界。
//   翻页循环本身在 msg-history.test.js 里跑；这里只管 **watch 拿到结果后怎么判**。

test('★ 翻页：翻到上限且没够到水位线 ⇒ 如实说"更早的可能还有"', async () => {
  const r = runRecover({
    hist: { ok: true, msgs: [{ sec: 1, userId: '2', text: 'x' }], capped: true, pages: 4 },
    missed: [{ sec: 1, userId: '2', text: 'x' }], truncFlag: true,
  });
  await r.api.recoverMissed({ ms: 60000 });
  assert.equal(r.replays[0], 'REPLAY:1:truncated',
    '★ 200 条都拉满了、最老的仍比水位线新 ⇒ 必须说实话（不然 cyx 会照着框架句对 lzt 讲"一条没少"）');
});

test('★ 翻页：服务端已翻到底 ⇒ 不许再说"更早的可能还有"（那是句假安慰）', async () => {
  // ⚠️ 这条才是新判据的牙口：`capped:false` = 服务端拿不出更早的了 ⇒ 没拉到的**根本不存在**。
  //   只按 isTruncated 判（不看 capped）时，这里会多说一句"更早的可能还有没拉到的"。
  const r = runRecover({
    hist: { ok: true, msgs: [{ sec: 1, userId: '2', text: 'x' }], capped: false, pages: 1 },
    missed: [{ sec: 1, userId: '2', text: 'x' }], truncFlag: true,
  });
  await r.api.recoverMissed({ ms: 60000 });
  assert.equal(r.replays[0], 'REPLAY:1',
    '★ 翻到底了（capped:false）⇒ 不许挂"更早的可能还有"—— 对 lzt 说的每一句都得是真的');
});

test('★ 翻页：中途翻页失败 ⇒ 第一页照样作数，且要留痕', async () => {
  const r = runRecover({
    hist: { ok: true, msgs: [{ sec: 1, userId: '2', text: 'x' }], capped: true, pages: 2, degraded: '超时（5000ms）' },
    missed: [{ sec: 1, userId: '2', text: 'x' }],
  });
  await r.api.recoverMissed({ ms: 60000 });
  assert.equal(r.replays.length, 1, '★ 第 2 页翻失败不许把第 1 页（最新 50 条 = 窗口主体）一起丢掉');
  assert.match(r.calls.logs.join('\n'), /往回翻页中途失败/,
    '降级要用已拉到的，但**不许静默** —— 无声重试/无声降级是本仓判过的罪');
});
