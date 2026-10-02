'use strict';
// 单测：断线注记（③「不白等」，2026-09-28）。
// 跑法：node --test memory/watch-outage-note.test.js
//
// 要解决的问题：cyx 掉线时 lzt 那边是**悬着**的 —— 他发消息没人回，不知道是"我不在"还是"我不理"。
//   登回来之后 cyx 自己也不知情（他的上下文里那段是空白），于是装作无事发生。
//   做法：登回来的那一刻往**对话日志**插一行 `**系统**:` 注记（⚠️ 光写日志**到不了当场醒着的他** ——
//   被 resume 的 session 不重读日志，见本文件 ③' 那几节），**并同时经 `/replay` 把它投进他的会话**。
//
// ⚠️ 为什么走对话日志、**不走 filter 的 :3003 inject**（这条是设计红线，不是实现细节）：
//   inject 落的是 cc-connect 的 `qq:0` 系统会话（s56），与 lzt 那条通道（s58）**不是同一个
//   Claude 会话** —— 注到那儿 cyx 根本读不到，反而会把 s56 撑成"用户消息堆积"（2026-09 那次
//   watch 误报卡死循环就是这么来的）。守卫「五」静态钉住这条。
//
// 两层（沿用 watch-stuck-freeze.test.js 的写法）：
//   ① 行为 —— 把三个写函数从 watch.js 里**抽出来真跑**（桩 fs/原子写），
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
const NOTE_SRC = bodyOf(SRC, 'appendOutageNote');
// ③ 的文案住在 outageTail 里（2026-09-28 抽出，日志注记与 ③' 的投递共用同一份）⇒ 凡是抽
//   appendOutageNote 的沙箱都必须把它一起抽进去，否则 ReferenceError 炸在沙箱里、读着像判据坏了。
const TAIL_SRC = bodyOf(SRC, 'outageTail');
const NOTE_ALL_SRC = TAIL_SRC + NL + NOTE_SRC;
// ③'：把同一句注记经 /replay 当场递给 cyx（只写日志他读不到，理由见 watch.js 里那个函数头）
const NOTE_REPLAY_SRC = bodyOf(SRC, 'outageNoteReplay');
const RECOVER_SRC = bodyOf(SRC, 'recoverMissed');
// ④ 拉历史要重试（2026-09-28 收口时加的）：登录后那几秒 OneBot 还没就绪 ⇒ retcode=1200。
//   recoverMissed 现在调它 ⇒ 凡是抽 recoverMissed 的沙箱都必须把它一起抽进去（否则 ReferenceError）。
const RETRY_SRC = bodyOf(SRC, 'fetchHistoryWithRetry');
// downText 是**纯函数**、又是文案的唯一来源，连它一起抽进沙箱真跑。
const DOWN_SRC = bodyOf(fs.readFileSync(path.join(__dirname, 'notify-mail.js'), 'utf8'), 'downText');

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
  // ⚠️ `(?:async )?` 是为 ③' 加的：recoverMissed 是 `async function`，旧正则只认 `^function`，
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

test('前置：三个函数 + downText 都真的抽到了（不是空壳）', () => {
  assert.ok(SHARED_SRC && SHARED_SRC.includes('atomicWriteSync(active, content + newContent)'),
    '抽到 appendEntryToConvLog 本尊（含那次唯一的原子写）');
  assert.ok(PAIR_SRC && PAIR_SRC.includes('checkpoint.unDistilled++'), '抽到 appendToLog');
  assert.ok(NOTE_SRC && NOTE_SRC.includes('**系统**'), '抽到 appendOutageNote');
  assert.ok(DOWN_SRC && DOWN_SRC.includes('断了不到 1 分钟'), '抽到 downText（文案唯一来源）');
  // 抽错函数时沙箱会以 ReferenceError 炸、报错点看着像判据坏了 —— 这里当场说清是抽取失败。
  assert.ok(!PAIR_SRC.includes('function appendOutageNote'),
    'appendToLog 应在下一个顶层声明处截断，别把注记函数一起吃进来');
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

test('① 注记真的进了对话日志，且说得出断了多久', () => {
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  assert.equal(h.api.appendOutageNote(44 * 60000), true);
  assert.equal(h.calls.writes.length, 1);
  const got = h.calls.writes[0].content;
  assert.match(got, /^\n\n## \d{4}-\d{2}-\d{2}\n\n\[/, '走的是同一个写口（日期头照插）');
  assert.match(got, /\[[\d-]+ [\d:]+\] \*\*系统\*\*: /, '★ 注记是一行带时间戳的系统行');
  assert.match(got, /断了 44 分钟/, '★ 说得出断了多久 —— 这正是"不白等"的那句话');
  assert.match(got, /问问 lzt/, '★ 要留一个动作：主动开口问，别装作无事发生');
});

test('① 注记**不冒充** lzt/cyx —— 它要进 cyx 的上下文，冒充谁说话都是伪造对话', () => {
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(44 * 60000);
  const got = h.calls.writes[0].content;
  assert.ok(!got.includes('**lzt**:'), '注记不是 lzt 说的');
  assert.ok(!got.includes('**cyx**:'), '★ 更不是 cyx 说的 —— 写成 **cyx** 等于替他伪造一句他没说过的话');
  assert.ok(got.includes('**系统**:'));
});

test('① 注记不许断言"消息丢了"（⑤ 调查后定的措辞红线，与邮件同一条）', () => {
  // ⑤：395 份日志里一次登录瞬间补投都没有，但也证明不了消息真丢了（那几个窗口里 lzt 压根没发）；
  //   而本仓 CLAUDE.md 写的还是相反的"上线后会收到" ⇒ 真答案未知。
  //   ★ 这条比邮件更要紧：注记进的是 cyx 的上下文，他读了会**用自己的嘴**转述给 lzt ——
  //     一句没证据的断言经他的口说出来，就从"我们的猜测"变成"cyx 亲口说收不到"。
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(44 * 60000);
  const got = h.calls.writes[0].content;
  assert.doesNotMatch(got, /收不到/, '★ 不许断言收不到');
  assert.doesNotMatch(got, /看不到/, '★ 换词也不行');
  assert.match(got, /不在线上/, '只说确定的那半句：他不在线上');
  assert.match(got, /回不了消息/, '回不了是确定的（没有人替他回）');
});

test('① 起点不可知：注记照写，但**不编时长**', () => {
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(null);
  const got = h.calls.writes[0].content;
  assert.match(got, /报不出/, '不知道就说不知道');
  assert.doesNotMatch(got, /断了\s*0\s*分钟/, '"断了 0 分钟"是假精确，比不说更坏');
  assert.doesNotMatch(got, /不到\s*1\s*分钟/);
  assert.doesNotMatch(got, /undefined|NaN|\bnull\b/);
});

test('① 注记**不计入** checkpoint.unDistilled（否则会白烧一轮提炼配额）', () => {
  // unDistilled 是"有多少轮对话待提炼"的触发量（watch 的 ①50 轮兜底就吃它）；注记不是对话。
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(44 * 60000);
  assert.equal(h.calls.writes.length, 1, '它确实写了');
  assert.equal(h.api.checkpoint.unDistilled, 0,
    '★ 注记不涨 unDistilled —— 涨了的话每断一次线就白烧一轮 distill 配额');
  // 反面对照：同一沙箱里 appendToLog 是**要**计数的 —— 证明上面那条不是恒真
  const h2 = makeHarness({ src: PAIR_SRC + NL + SHARED_SRC });
  h2.api.appendToLog({ lzt: 'x' });
  assert.equal(h2.api.checkpoint.unDistilled, 1, '对照组：真消息照涨（否则是沙箱坏了，不是注记对）');
});

test('② 共享写口只有一个：三个函数加起来只出现一次 atomicWriteSync', () => {
  // 单一写口不是为了好看：EPERM 那条老坑（同文件连写两次第 2 次必炸）正是靠"每轮只落一次盘"守住的，
  //   而日期头判据写两份必然漂（本仓被两份 OK_RE 害过一整天）。
  const all = [SHARED_SRC, PAIR_SRC, NOTE_SRC].join(NL);
  assert.equal(all.split('atomicWriteSync(').length - 1, 1,
    '★ 写盘只许有一处（在 appendEntryToConvLog 里）；谁再在 appendToLog/appendOutageNote 里写一次就红');
  assert.ok(PAIR_SRC.includes('appendEntryToConvLog('), 'appendToLog 走共享写口');
  assert.ok(NOTE_SRC.includes('appendEntryToConvLog('), 'appendOutageNote 走同一个共享写口');
});

test('③ 阈值单一来源：OUTAGE_NOTABLE_MS 只定义一次，且恢复块里没有裸字面量', () => {
  // ⚠️ 锚点用整行代码/常量名，不用裸字面量：`3 * 60 * 1000` 在 watch.js 里另有三个用途
  //   （PENDING_FLUSH_MS / STUCK_TIMEOUT_MS / PROCESS_GONE_COOLDOWN），拿它当锚必恒真。
  assert.equal(CODE.split('const OUTAGE_NOTABLE_MS').length - 1, 1,
    '★ 定义恰好一处 —— 消费方共用一个名字（曾是两个：回执邮件 + 注记；邮件已删，只剩注记）');
  const hc = bodyOf(SRC, 'healthCheck');
  assert.ok(hc, '取到 healthCheck 函数体');
  assert.ok(hc.includes('gateMs >= OUTAGE_NOTABLE_MS'), '★ 闸门走的是这个名字');
  assert.equal(hc.split('3 * 60 * 1000').length - 1, 0,
    '★ 恢复块里不许再有裸字面量（改一处忘一处 = 阈值提了、注记还按旧值走）');
});

test('③\' 起点不可知时用**下界**判闸门，不再一律照提（否则每次开机都投一条）', () => {
  // 2026-09-28 改。旧写法 `ms === null || ms >= OUTAGE_NOTABLE_MS` 在**每次开机**都成立：
  //   firstLook + 'booting'（LLBot 还没起完）⇒ outageSeen=true、downSince=0 ⇒ ms=null ⇒ 判 notable。
  //   只写日志时这只是日志里一行杂音；③' 把它**投成一条 QQ 消息**之后，就成了"每次开机 cyx 都说
  //   自己断线了"——他嘴里说出来的话，不能是这种判据推出来的。
  //   新写法退回 llbotBootAgeMs()（LLBot 起了多久）当下界：开机那一档只有几十秒 ⇒ 不响；
  //   而"watch 死在窗口里、人扫完码才把它拉起来"那一档，LLBot 已经跑了几十分钟 ⇒ 照样响。
  const hc = bodyOf(SRC, 'healthCheck');
  assert.ok(hc.includes('const gateMs = ms !== null ? ms : llbotBootAgeMs();'),
    '★ 起点不可知时闸门退回 LLBot 的存活时长（下界）');
  assert.ok(hc.includes('const notable = gateMs >= OUTAGE_NOTABLE_MS;'),
    '★ 判 notable 用的必须是 gateMs，不是 ms（用 ms 会把 null 那档判成"一律照提"）');
  assert.ok(hc.indexOf('const gateMs') < hc.indexOf('const notable'),
    '★ 先算下界再判闸门');
  // 下界只判"够不够格"，**不许**拿去当断线时长写进注记（把下限说成实测 = 假精确）。
  assert.ok(hc.includes('recoverMissed({ ms, notable })'),
    '★ 传给回收的仍是 ms（可能是 null）⇒ 注记照旧说"起点没看到、报不出多久"');
});

test('③④ 接线：恢复块顺序 = 判闸门 → 漏话回收 → 清旗', () => {
  const hc = bodyOf(SRC, 'healthCheck');
  const iGate = hc.indexOf('const notable = gateMs >= OUTAGE_NOTABLE_MS;');
  const iRecover = hc.indexOf('recoverMissed({ ms, notable })');
  const iReset = hc.indexOf('outageSeen = false;');
  assert.ok(iGate > 0 && iRecover > 0 && iReset > 0, '三个锚点都在（改名了就更新这里）');
  assert.ok(iGate < iRecover && iRecover < iReset,
    '★ 顺序：判闸门 → 回收 → 清旗。回收跑到清旗之后 ⇒ outageSeen 已复位、ms 也重置，' +
    '写进去的时长是错的；跑到判闸门之前 ⇒ 该不该留痕还没判');
  // ③ 的注记**不再**在恢复块里单独写：它与 ④ 的回补共处**同一次原子写**（同文件连写两次第 2 次必 EPERM）。
  assert.ok(!hc.includes('appendOutageNote('),
    '★ 注记不许在恢复块里单独写 —— 它归 recoverMissed 统一落盘');
  // 阈值只决定"一条没漏时要不要留痕"：漏了消息就必须留痕（判据在 recoverMissed 里）。
  assert.ok(hc.slice(iGate, iReset).includes('recoverMissed({ ms, notable })'), '回收在同一个 outageSeen 分支里');
  // ⑥ 恢复邮件已删（lzt 2026-09-28 定）：cyx 一登回来就会在 QQ 上开口，那封信纯属重复的第二条路。
  assert.ok(!hc.includes('notifyRecovered'), '★ 恢复块里不该再有邮件回执 —— 恢复只落在注记上');
});

test('③ 接线：cyx 真的读得到它 —— 注记写的是对话日志，不是 :3003 inject', () => {
  // 这是本功能的**前提**：cyx 醒来只读对话日志末尾 200 行（L2 常驻）。注到别处等于没注。
  const rm = bodyOf(SRC, 'recoverMissed');
  assert.ok(rm && rm.includes('appendOutageNote(ms, missed'), '注记由漏话回收统一写（带 N）');
  assert.ok(!NOTE_SRC.includes('inject'),
    '★ 注记不许走 filter 的 :3003 inject —— 那落的是 cc-connect 的 qq:0 系统会话（s56），' +
    '与 lzt 的通道（s58）不是同一个 Claude 会话，cyx 读不到；还会把 s56 撑成"用户消息堆积"');
  assert.ok(CODE.includes("require('./notify-mail')") && CODE.includes('downText'),
    'downText 从 notify-mail 引进来（文案唯一来源，不许在这里再写一份）');
});

// ── ④「不丢话」：注记与回补共处**同一次**原子写 ──────────────────────────

test('④ 注记带 N，并把那几行**按原始时刻**补在同一次写里', () => {
  // 演练里 lzt 选定的措辞是「这期间 lzt 发过 N 条，已经补在下面了，直接回」——
  //   "补在下面了"要求注记在前、回补在后，且**必须是同一份日志的同一段落**
  //   （分两次写 ⇒ 同文件连写两次、第 2 次 rename 必 EPERM，本仓老坑）。
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  const mk = (hm) => ({ sec: Math.floor(new Date(`${todayCN()}T${hm}`).getTime() / 1000), userId: '2677900455', text: 'm' + hm });
  assert.equal(h.api.appendOutageNote(44 * 60000, [mk('15:37'), mk('15:38')], { truncated: false }), true);
  assert.equal(h.calls.writes.length, 1, '★ 注记 + 回补只落**一次**盘');
  const got = h.calls.writes[0].content;
  assert.match(got, /发过 2 条，已经补在下面了，直接回/, '★ lzt 2026-09-28 定的措辞');
  assert.match(got, new RegExp(`\\[${todayCN()} 15:37\\] \\*\\*lzt\\*\\*: m15:37`), '★ 按原始时刻补回原位');
  assert.match(got, new RegExp(`\\[${todayCN()} 15:38\\] \\*\\*lzt\\*\\*: m15:38`));
  assert.ok(got.indexOf('**系统**') < got.indexOf('**lzt**'), '★ 注记在前、补的在后 —— 文案说的"下面"就是它');
  assert.doesNotMatch(got, /问问 lzt/, '漏了几条就别再说"去问问他发过没有" —— 已经补在下面了');
  assert.doesNotMatch(got, /没拉到/, '拉全了就不提这茬');
});

test('④ 一条没漏：明说"没发过"，不留一句没有答案的追问', () => {
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(44 * 60000, [], {});
  const got = h.calls.writes[0].content;
  assert.match(got, /没发过消息/);
  assert.doesNotMatch(got, /问问 lzt/, '他已经没发过东西了，让他去问只是凭空造一句话');
  assert.doesNotMatch(got, /\*\*lzt\*\*/, '一条都没有就别写 lzt 行');
});

test('④ 拉历史失败（missed=null）退回老话术 —— 不知道就别装作知道', () => {
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(44 * 60000, null, {});
  const got = h.calls.writes[0].content;
  assert.match(got, /问问 lzt/);
  assert.doesNotMatch(got, /没发过消息/, '★ 拉不到历史时**不能说**"他没发过" —— 那是把未知说成已知');
  assert.doesNotMatch(got, /已经补在下面了/, '★ 更不能说补了 —— 一句假安慰经 cyx 的口就说给 lzt 听了');
});

test('④ 被截断时注记也带一句实话（与回放文本同一件事）', () => {
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(44 * 60000, [{ sec: 60, userId: '2', text: 'x' }], { truncated: true });
  assert.match(h.calls.writes[0].content, /没拉全/);
});

test('④ 接线：recoverMissed 的四条判据', () => {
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
  assert.ok(rm.includes('if (!notable && !hasMissed) return;'),
    '★ 短抖动**且**没漏才什么都不做 —— 这是"每次 watch 重启都跑一遍"能成立的前提；' +
    '漏了消息不受阈值约束（那说明 lzt 白等了）');
  assert.ok(rm.includes('let missed = null;') && rm.includes('if (h.ok) {'),
    '★ 拉历史失败要停在"不知道"（null），不是空数组 —— 空数组会被写成"他没发过消息"');
  assert.ok(rm.indexOf('missed = pickMissed(') > rm.indexOf('if (h.ok) {'),
    '★ 只有在 h.ok 里才去判"漏了哪些"（失败时连判都不判，见行为用例）');
  assert.ok(rm.includes('appendOutageNote(ms, missed'),
    '★ 注记拿到的就是那个可能为 null 的 missed —— 不许 `|| []` 兜成空数组');
  assert.equal(rm.split('postReplay(').length - 1, 1,
    '★ 一次恢复**只投一条**：③\' 的注记与 ④ 的合并回放共用同一个调用点' +
    '（filter 的 pendingReplay 只有一槽，投两次会把前一条挤掉）');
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
  assert.ok(RETRY_SRC.includes('await fetchHistory('), '重试包着的是真拉取，不是另写一条路');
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
  // 分 N 条投会把 filter 的 pendingReplay 单槽位挤掉前面的（只剩最后一条能活到重连）
  assert.ok(bodyOf(SRC, 'recoverMissed').includes('buildReplayText({'),
    '回放文本由 msg-history 构造（措辞唯一来源，不许在 watch.js 里再写一份）');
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
  assert.ok(seg.includes('recoverMissed({ ms: null, notable: false })'),
    '★ 起点不可知 ⇒ ms:null；notable:false ⇒ 不发邮件（"他回来了"在 watch 重启时未必成立）');
  assert.ok(!seg.includes('notifyRecovered'),
    '★ 这一支不许发恢复邮件 —— 那不是"刚恢复"，是 watch 刚起来');
});

// ── ③'「不白等」的**投递**（2026-09-28 lzt 定）：注记不能只写日志 ─────────────────
// 前提被现场推翻：09-28 16:38 —— ④ 明明把注记写进了日志，cyx 却像什么都没发生。
//   机制：cc-connect 的 session 是**续接**的（`reset_on_idle_mins = 360`），**续接的会话不重读
//   L2 常驻**（那 200 行日志只在会话**启动**时加载一次）⇒ 注记躺在那儿他看不见。
//   证据：session 文件 16:01→16:38 只涨 599 字节（一次对话回合，不是重载）；而 16:01 那次他说了
//   「刚才是真掉了一会儿」——那次有漏话、④-B 把回放**直接投进了会话**。
//   ⇒ **回放能到他那，日志注记到不了。** 于是"一条没漏"那一档（没有回放可搭车）得自己投一条。

// recoverMissed 的调用面（模块级依赖在沙箱里用桩顶上；文案相关的都是**真身**）
const RECOVER_DECL = 'const { fetchHistory, pickMissed, isTruncated, parseLztWatermarkMs, pendingLztMs, ' +
  'postReplay, buildReplayText, ports, qq, HISTORY_COUNT } = deps;';

// 把 recoverMissed **连注记一起真跑**：只桩掉网络与水位线，文案/落盘全走真函数。
//   histSeq：按次序喂给 fetchHistory 的返回值（用完停最后一个）—— 用来演"前几次失败、最后一次成功"。
//   retryDelays：沙箱里的退避表。**默认空数组** = 只试一次，测试因此不会真等 60 秒；
//     生产值 [5000,15000,40000] 由本文件那条静态用例钉住（机制在这里真跑、策略在那里钉死）。
function runRecover({ hist = { ok: true, msgs: [] }, histSeq = null, missed = [], retryDelays = [] }) {
  const replays = [];
  const calls = { picked: 0, fetch: 0 };
  const seq = histSeq || [hist];
  const h = makeHarness({
    src: [TAIL_SRC, NOTE_REPLAY_SRC, NOTE_SRC, RETRY_SRC, RECOVER_SRC, SHARED_SRC].join(NL),
    extraDecls: RECOVER_DECL + NL + 'const HISTORY_RETRY_DELAYS_MS = ' + JSON.stringify(retryDelays) + ';',
    extraDeps: {
      fetchHistory: async () => seq[Math.min(calls.fetch++, seq.length - 1)],
      pickMissed: () => { calls.picked++; return missed; },
      isTruncated: () => false,
      parseLztWatermarkMs: () => 0,
      pendingLztMs: () => 0,
      postReplay: async (t) => { replays.push(t); return 'delivered'; },
      buildReplayText: ({ missed: m }) => `REPLAY:${m.length}`,
      ports: { llbot: 3001, inject: 3003 },
      qq: { lzt: '2677900455', cyx: '3981196346' },
      HISTORY_COUNT: 50,
    },
  });
  return { api: h.api, files: h.files, calls: h.calls, replays, picked: () => calls.picked, fetches: () => calls.fetch };
}

test('③\' 够格 + 一条没漏 ⇒ **投一条注记**，日志里同时留痕', async () => {
  const r = runRecover({ missed: [] });
  await r.api.recoverMissed({ ms: 44 * 60000, notable: true });
  assert.equal(r.replays.length, 1, '★ 一条没漏也必须投 —— 否则 cyx 永远不知道自己断过');
  assert.match(r.replays[0], /^（系统：/, '★ 开头就点明这是系统说的');
  assert.match(r.replays[0], /断了 44 分钟/);
  assert.match(r.replays[0], /没发过消息/);
  assert.match(r.replays[0], /主动跟 lzt 提一句/, '★ ③ 要的就是"他开口"：给他一句可执行的话');
  assert.equal(r.calls.writes.length, 1, '日志那一路照旧（它是长期上下文，与投递不是二选一）');
  assert.match(r.calls.logs.join('\n'), /这期间没漏话/,
    '★ 日志那行要能区分"真没漏"与"拉失败不知道"（二者走的是同一个分支）');
});

test('③\' 短抖动（不够格）+ 一条没漏 ⇒ **什么都不做**（不投、也不写日志）', async () => {
  const r = runRecover({ missed: [] });
  await r.api.recoverMissed({ ms: 40 * 1000, notable: false });
  assert.equal(r.replays.length, 0, '★ 几十秒抖动就往他会话里插一条，是纯噪音');
  assert.equal(r.calls.writes.length, 0);
});

test('③\' 不够格但**漏了消息** ⇒ 照投（阈值管不着"lzt 白等了"）', async () => {
  const r = runRecover({ missed: [{ sec: 1, userId: '2', text: 'x' }, { sec: 2, userId: '2', text: 'y' }] });
  await r.api.recoverMissed({ ms: 40 * 1000, notable: false });
  assert.equal(r.replays.length, 1, '★ 漏了话就走 ④ 的合并回放');
  assert.equal(r.replays[0], 'REPLAY:2', '漏了话投的是回放（带消息），不是那句空注记');
  assert.equal(r.calls.writes.length, 1, '注记也写（文案会说"已经补在下面了"）');
});

test('③\' 拉历史失败 = **不知道**：投"去问问他"，且绝不退化成"没发过"', async () => {
  const r = runRecover({ hist: { ok: false, reason: 'timeout' } });
  await r.api.recoverMissed({ ms: 44 * 60000, notable: true });
  assert.equal(r.picked(), 0,
    '★ 拉失败时连"漏了哪些"都不判（判了就会拿空数组当结论 ⇒ 把未知说成已知）');
  assert.equal(r.replays.length, 1);
  assert.match(r.replays[0], /问问 lzt/, '不知道就让他自己开口问');
  assert.doesNotMatch(r.replays[0], /没发过消息/, '★ 这是把未知说成已知');
  assert.doesNotMatch(r.replays[0], /已经补在下面了/, '★ 更不能说补了 —— 一句假安慰经他的口就说给 lzt 听了');
  const joined = r.calls.logs.join('\n');
  assert.match(joined, /不知道/, '★ 日志那行也必须说"不知道"（它同样是一句会被当真的断言）');
  assert.doesNotMatch(joined, /这期间没漏话/, '★ 日志里把未知写成"没漏话" = 同一个病的第二个出口');
});

test('③\' 拉历史失败 + 不够格 ⇒ 什么都不做（失败不该变成一条消息）', async () => {
  const r = runRecover({ hist: { ok: false, reason: 'timeout' } });
  await r.api.recoverMissed({ ms: 40 * 1000, notable: false });
  assert.equal(r.replays.length, 0);
  assert.equal(r.calls.writes.length, 0);
});

test('④ 行为：拉失败会重试，第 3 次拉到 ⇒ 走的仍是"有答案"那条路（不是"不知道"）', async () => {
  const fail = { ok: false, reason: 'retcode=1200 Direct client not logged in' };
  const r = runRecover({ histSeq: [fail, fail, { ok: true, msgs: [] }], retryDelays: [0, 0], missed: [] });
  await r.api.recoverMissed({ ms: 44 * 60000, notable: true });
  assert.equal(r.fetches(), 3, '★ 失败两次、第 3 次才成 —— 重试真的发生了（生产上就是登录后那几秒）');
  assert.equal(r.replays.length, 1, '仍然只投一条（filter 的 pendingReplay 只有一个槽位）');
  assert.match(r.replays[0], /没发过消息/, '★ 恢复成"拉到了、一条没漏" —— 加重试之前这一档只会是"问问 lzt"');
  assert.doesNotMatch(r.replays[0], /问问 lzt/);
  assert.match(r.calls.logs.join('\n'), /重试/, '重试要留痕 —— 否则"这条注记为什么晚了一分钟"在日志里无从解释');
});

test('④ 行为：一直拉不到 ⇒ 试满就收（1 + 退避表长度），退回"不知道"', async () => {
  const r = runRecover({
    histSeq: [{ ok: false, reason: 'retcode=1200 Direct client not logged in' }],
    retryDelays: [0, 0, 0],
  });
  await r.api.recoverMissed({ ms: 44 * 60000, notable: true });
  assert.equal(r.fetches(), 4, '★ 尝试次数 = 1 + 退避表长度，有界 —— 健康检查每分钟还在轮，不许无限重试');
  assert.equal(r.replays.length, 1);
  assert.match(r.replays[0], /问问 lzt/, '仍旧诚实地"不知道"，绝不退化成"没发过消息"');
  assert.equal(r.picked(), 0, '失败时连"漏了哪些"都不判（老判据不因为加重试而松口）');
});

test('③\' 文案只有一份：outageTail 是日志注记与投递的**唯一**来源', () => {
  // 两份拷贝只改一份 = 没改（本仓被两份 OK_RE 害过一整天）。这里静态钉住"写口与投递口都不许
  //   自带文案"，再行为上钉住"两者确实共用同一个函数"。
  assert.ok(TAIL_SRC && TAIL_SRC.includes('问问 lzt'), '抽到 outageTail 本尊');
  assert.ok(!NOTE_SRC.includes('没发过消息') && !NOTE_SRC.includes('问问 lzt'),
    '★ 日志写口里不许再有文案 —— 全归 outageTail');
  assert.ok(!NOTE_REPLAY_SRC.includes('没发过消息') && !NOTE_REPLAY_SRC.includes('问问 lzt'),
    '★ 投递口同理');
  assert.ok(NOTE_SRC.includes('outageTail(missed, opts)') && NOTE_REPLAY_SRC.includes('outageTail(missed, opts)'),
    '两边都调那一个函数');
});

test('③\' 投出去的那条自带「系统」框 —— 它填在 lzt 的消息槽里，不许冒充他说话', () => {
  // filter 的 buildUserMessage 用 `userId=lzt` 造一条**入站**（不然 cc-connect 会把它当系统消息
  //   路由进 default 会话，cyx 根本收不到）⇒ 这条文本在 cyx 眼里就是"lzt 发来的"。
  //   所以框必须写在文本里：这是**系统**在讲他掉线了，不是 lzt 在讲。
  const h = makeHarness({ src: TAIL_SRC + NL + NOTE_REPLAY_SRC });
  const got = h.api.outageNoteReplay(null, [], {});
  assert.match(got, /^（系统：/, '★ 第一个词就得是"系统"');
  assert.match(got, /报不出多久/, '起点没看到就说看不到 —— 别编时长');
  assert.doesNotMatch(got, /\*\*lzt\*\*|\*\*cyx\*\*/, '也不许写成对话里的哪一方');
  assert.doesNotMatch(got, /收不到|看不到/, '措辞红线与日志注记同一条');
  assert.match(got, /^（系统：[\s\S]*）$/, '整条是一个括号里的系统说明');
});

test('③ 接线：注记**不进 distill 的提炼输入**（拿真文本喂真判据）', () => {
  // 这条把两个文件的判据接起来跑，而不是比字符串：
  //   "注记长什么样"这个谓词现在住在**两个**文件里（watch.js 写 `**系统**`，health-check.js 认它）。
  //   两份拷贝只改一份 = 没改 —— 本仓的经典形状。所以这里拿**真函数写出的真文本**去喂**真判据**：
  //   谁改了说话人名字而没改另一边，这条立刻红。
  const { filterHealthCheckExchanges } = require('./distill/health-check');
  const h = makeHarness({ src: NOTE_ALL_SRC + NL + SHARED_SRC });
  h.api.appendOutageNote(44 * 60000);
  const noteLine = h.calls.writes[0].content.split(NL).find((l) => l.includes('**系统**'));
  assert.ok(noteLine, '从写出的内容里取到注记那一行');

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

