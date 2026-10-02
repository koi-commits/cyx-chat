// 思考过滤器 — 坐在 cc-connect 和 LLOneBot 之间
// cc-connect → :3002 → :3001 → LLOneBot → QQ
const { WebSocket, WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const stickerUtil = require('./sticker-util');
const os = require('os');
const { execFile } = require('child_process');
const { qq, ports } = require('../config/identity');

// PID 文件（供 start.bat 精准杀进程，不伤及其他 node 进程）。测试必须显式覆盖到临时路径。
const PID_FILE = process.env.FILTER_PID_FILE || path.join(__dirname, 'filter.pid');
try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch {}
process.on('exit', () => { try { fs.unlinkSync(PID_FILE); } catch {} });

// 加载 QQ 小黄脸 face ID → 名称映射
const FACE_MAP_PATH = path.join(__dirname, 'face-map.json');
let FACE_MAP = new Map();
let FACE_NAME_TO_ID = new Map();
try {
  const faceData = JSON.parse(fs.readFileSync(FACE_MAP_PATH, 'utf8'));
  for (const [id, name] of Object.entries(faceData)) {
    if (id.startsWith('_')) continue;
    FACE_MAP.set(id, name);
  }
  console.log(`[filter] loaded ${FACE_MAP.size} face mappings`);
} catch (e) {
  console.log('[filter] face-map.json not found, faces will pass through as CQ codes');
}

// 加载配置（DashScope API Key）
const CONFIG_PATH = path.join(__dirname, 'config.json');
const secrets = require('./secrets');
const {
  sanitizeOutboundText, sanitizeOutboundMessage,
  isMachineOutbound, stripNoReplyFromMessage, messageTextOf
} = require('./sanitize');
let CONFIG = {};
try {
  CONFIG = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  console.log('[filter] config loaded');
} catch (e) {
  console.log('[filter] config.json not found, image/sticker recognition disabled');
}
// DashScope key 统一从 secrets 加载器取（env 优先，其次 secrets.json）；config.json 仅作最后兜底，不再存明文 key。
const dashscopeKey = secrets.get('dashscopeApiKey');
if (dashscopeKey) {
  CONFIG.dashscopeApiKey = dashscopeKey;
}

// 加载贴纸库（用于描述缓存）
// issue 07：库路径统一走共享模块（collector 与 filter 读写同一文件）
const STICKER_LIB_PATH = stickerUtil.LIBRARY_PATH;
let STICKER_LIB = [];
try {
  STICKER_LIB = JSON.parse(fs.readFileSync(STICKER_LIB_PATH, 'utf8'));
  console.log(`[filter] sticker library loaded (${STICKER_LIB.length} stickers)`);
} catch (e) {
  console.log('[filter] sticker-library.json not found');
}
// 贴纸索引：key = "packId:emojiId"
const STICKER_INDEX = new Map();
// issue 07：collector 运行时追加 lzt 贴纸，索引须能重载——否则新贴纸要等 filter 重启才识别。
function rebuildStickerIndex(lib) {
  STICKER_INDEX.clear();
  for (const s of lib) {
    if (s.packId && s.id) STICKER_INDEX.set(`${s.packId}:${s.id}`, s);
  }
}
function reloadStickerLibrary() {
  try {
    const fresh = JSON.parse(fs.readFileSync(STICKER_LIB_PATH, 'utf8'));
    if (!Array.isArray(fresh)) return;
    STICKER_LIB = fresh;
    rebuildStickerIndex(fresh);
  } catch (e) { /* 读失败保留旧索引 */ }
}
rebuildStickerIndex(STICKER_LIB);
// 贴纸别名映射：key = "packName-name" → "file:///绝对路径"（出站替换用，直接注入 image segment）
// 磁盘实际文件名格式: (packName) name.png
const STICKER_ALIAS_MAP = new Map();
const STICKER_FAV_DIR = path.join(__dirname, '..', 'stickers', 'favorites');
for (const s of STICKER_LIB) {
  if (s.from === 'lzt') continue; // issue 07：lzt 贴纸无 favorites 文件，不进出站别名
  if (s.packName && s.name) {
    const diskName = stickerUtil.favoritesDiskName(s.packName, s.name);
    const absPath = path.join(STICKER_FAV_DIR, diskName);
    if (fs.existsSync(absPath)) {
      STICKER_ALIAS_MAP.set(`${s.packName}-${s.name}`,
        `file:///${absPath.replace(/\\/g, '/')}`);
    }
  }
}
const found = STICKER_ALIAS_MAP.size;
const total = STICKER_LIB.length;
console.log(`[filter] sticker alias map: ${found}/${total} aliases (image fallback, ${total - found} files missing)`);

// 自然语言贴纸匹配 v2 — 要求"自然"：cyx 说情绪词，贴纸自动跟上
// 规则：
//   1. 贴纸名完整匹配（"委屈"→猫恋-委屈，"晚安"→猫恋-晚安）
//   2. 核心情绪词补充映射（贴纸名覆盖不到的常见表达）
//   3. 评分：关键词越长越优先，平局随机选
//   4. 自然语言每次只发一个贴纸（多贴纸用 [贴纸:xxx] 别名）
//
// 核心情绪词 → 贴纸别名（仅覆盖贴纸名匹配不到的日常表达）
const CORE_EMOTION = [
  [['爱', '喜欢'],               '奶鼠1-奶鼠表白'],
  [['生气', '气死', '火大', '发火'], '猫恋-气气'],
  [['害羞', '不好意思'],           '喵羽雪-蒸汽'],
  [['算了', '放弃', '就这样'],      '猫恋-涮了涮了'],
  [['睡觉', '睡了', '困了', '好困'], '猫恋-晚安'],
  [['开心', '高兴'],              '猫恋-耶'],
  [['难过', '伤心'],              '猫恋-哭哭'],
  [['打你', '揍你'],              '喵羽雪-暴打'],
  [['馋了', '想吃'],              '奶鼠1-奶鼠馋馋'],
  [['好烦', '烦人', '烦死了'],      '猫恋-无语'],
  [['撒娇'],                    '猫恋-卖萌'],
  [['起床', '起来了'],            '猫恋-早上好'],
  [['好怕'],                    '喵羽雪-害怕'],
  [['走了', '溜了'],              '猫恋-润'],
];

// 贴纸名子串索引 — 从贴纸名提取所有 len≥2 子串
// "奶鼠失落" → "奶鼠""失落""奶鼠失""鼠失落""奶鼠失落" 都能匹配
// 这样 cyx 说"失落"→奶鼠失落，"表白"→奶鼠表白，"慌张"→慌张奶鼠
const NAME_SUBSTR_INDEX = new Map(); // substring → [{alias, imgPath, score}]
// 已知会误匹配的通用子串（在普通聊天中出现频率高，但跟贴纸含义无关）
const SUBSTR_BLACKLIST = new Set([
  '好了',   // "啊我好了"的子串，"好了我知道了"太常见
]);
for (const s of STICKER_LIB) {
  const alias = `${s.packName}-${s.name}`;
  const imgPath = STICKER_ALIAS_MAP.get(alias);
  if (!imgPath) continue;
  const seen = new Set();
  for (let len = 2; len <= s.name.length; len++) {
    for (let i = 0; i <= s.name.length - len; i++) {
      const sub = s.name.slice(i, i + len);
      if (seen.has(sub) || SUBSTR_BLACKLIST.has(sub)) continue;
      seen.add(sub);
      if (!NAME_SUBSTR_INDEX.has(sub)) NAME_SUBSTR_INDEX.set(sub, []);
      NAME_SUBSTR_INDEX.get(sub).push({ alias, imgPath, score: len });
    }
  }
}
console.log(`[filter] NL sticker index: ${CORE_EMOTION.length} core emotions + ${NAME_SUBSTR_INDEX.size} name substrings`);

function matchStickerNL(text) {
  const candidates = []; // { alias, imgPath, score }
  const seenAliases = new Set();

  function addCandidate(entry) {
    const key = entry.alias;
    if (seenAliases.has(key)) return;
    seenAliases.add(key);
    candidates.push(entry);
  }

  // 1. 贴纸名完整匹配（最高优先级：完整名称的分数 = 名称长度）
  for (const s of STICKER_LIB) {
    const alias = `${s.packName}-${s.name}`;
    const imgPath = STICKER_ALIAS_MAP.get(alias);
    if (!imgPath) continue;
    if (text.includes(s.name)) {
      addCandidate({ alias, imgPath, score: s.name.length + 10 }); // +10 溢价：完整匹配优先
    }
  }

  // 2. 贴纸名子串匹配
  for (const [sub, entries] of NAME_SUBSTR_INDEX) {
    if (text.includes(sub)) {
      for (const e of entries) addCandidate(e);
    }
  }

  // 3. 核心情绪词映射
  for (const [words, alias] of CORE_EMOTION) {
    const imgPath = STICKER_ALIAS_MAP.get(alias);
    if (!imgPath) continue;
    for (const w of words) {
      if (text.includes(w)) {
        addCandidate({ alias, imgPath, score: w.length });
        break;
      }
    }
  }

  if (candidates.length === 0) return [];

  // 按分数降序排列，取最高分
  candidates.sort((a, b) => b.score - a.score);
  const bestScore = candidates[0].score;
  const best = candidates.filter(c => c.score === bestScore);

  // 平局随机选
  const pick = best[Math.floor(Math.random() * best.length)];
  console.log(`[filter] NL sticker: "${pick.alias}" (score=${pick.score}, among ${candidates.length} candidates)`);
  return [pick.imgPath];
}

// 端口可被 env 覆盖（隔离测试/半真实 harness 用；生产默认值不变）
const UPSTREAM = process.env.FILTER_UPSTREAM || `ws://127.0.0.1:${ports.llbot}`;
const LISTEN = Number(process.env.FILTER_LISTEN) || ports.filter;
const RECONNECT_DELAYS = [1, 2, 4, 8, 16, 30]; // seconds, exponential backoff

// === 切片 10：主动注入传输（服务侧出站 → 驱动 cyx 实时回应 → 改写送达主人）===
const INJECT_PORT = Number(process.env.FILTER_INJECT_PORT) || ports.inject;
const INJECT_REPLY_TIMEOUT_MS = Number(process.env.FILTER_INJECT_REPLY_TIMEOUT_MS) || 45_000; // 等 cyx 回复的窗口（真实 cyx 带画像上下文，deepseek 首 token 可达 30s+；20s 实测会误超时）
const ACTIVE_WINDOW_MS = Number(process.env.FILTER_ACTIVE_WINDOW_MS) || 15 * 60_000;          // 对话活跃判定窗口
const KOI_QQ = qq.lzt; // 主人 QQ（physio 关怀消息送达目标，来源 config/identity.json）

// 对话活跃追踪：主人与 cyx 最近 ACTIVE_WINDOW_MS 内有来往 → 主动关怀不单独插播（聊天中不插播）
// 初始化 0（启动即"非活跃"）——重启/LLBot 重连后不误判为活跃，否则主动关怀通道重启后要瘫 15 分钟
let lastActivityAt = 0;
function noteActivity() { lastActivityAt = Date.now(); }
function isConversationActive() { return Date.now() - lastActivityAt < ACTIVE_WINDOW_MS; }

// === 亲密场景「（）」动作放行（2026-08-15）===
// 根因：cyx 出站「（）」动作描写被 sanitize 的 BRACKET_RE 全剥，lzt 只收到她的「说话」，
// 亲密场景变成 lzt 单向描述动作（"一直是我在描述动作，好累"）。方案：关键词检测 → 命中进「亲密模式」→ 出站保留「（）」。
// 只放开动作括号这一条；状态栏（FOOTER_RE）/ 工具 JSON（TOOL_JSON_RE）仍照剥（机器噪音绝不放行）。
// 词表：明确性爱词（误报低），不含 抱/亲/摸/舒服/老公/老婆 等日常高频词，也不含单字「操」（会误命中 操作/操场/体操）。
// 单字 舔/逼 有歧义（舔狗/逼我），但两人聊天里几乎只在亲密场景出现——误触发只是普通聊天短暂冒「（）」，软失败。
const INTIMATE_KEYWORDS = ['做爱', '舔', '逼', '鸡巴', '阴唇', '阴道', '龟头', '阴茎', '高潮', '呻吟', '淫叫', '淫', '骚', '裸', '内射', '精液', '抽插', '性交', '口交', '发情', '自慰'];
const INTIMATE_COOLDOWN_MS = Number(process.env.FILTER_INTIMATE_COOLDOWN_MS) || 5 * 60_000; // 亲密模式冷却（可调，默认 5min）
let lastIntimateAt = 0;
function noteIntimate() { lastIntimateAt = Date.now(); }
function isIntimateMode() { return Date.now() - lastIntimateAt < INTIMATE_COOLDOWN_MS; }
function detectIntimate(text) {
  if (typeof text !== 'string' || !text) return false;
  return INTIMATE_KEYWORDS.some((k) => text.includes(k));
}

// === M4.3 可观测性：结构化指标（纯内存计数，零 IO，不阻塞消息路径）===
// 出站三态（4.3.2 audit）：attempt = ll.send 发出 / delivered = 收到 LLBot 回执 message_id 非 0 / error = 报错或断线缓存
const metrics = {
  startMs: Date.now(),
  drops: {
    byRule: {},               // 出站前缀规则丢弃（key = 前缀字符）
    userId0: 0,               // user_id:0 出站拦截（cyx 回复系统消息）
    internalContent: 0,       // BAD_CONTENT 内部路径/命令拦截
    mfaceUnresolvable: 0,     // 出站 mface 无法转本地贴纸丢弃
    encodeError: 0,           // 出站构造异常（CQ 编码/贴纸注入）→ fail-closed 丢弃（评价书 P0 #3）
  },
  queue: { outboundDepthHighWater: 0, inboundDepthHighWater: 0 },
  outbound: { attempts: 0, delivered: 0, errors: 0 },
  inject: { realtime: 0, library: 0, suppressed: 0 },
};
function markDrop(rule) { metrics.drops.byRule[rule] = (metrics.drops.byRule[rule] || 0) + 1; }
function markQueueDepth(kind, n) { if (n > metrics.queue[kind]) metrics.queue[kind] = n; }

// 出站事件时间戳环（M4.3.2 分级，2026-08-16）：累计计数会随进程重启归零、且看不出时间分布，
// 记录最近事件的 kind+hop 供 status 算「最近 1h/24h」与「错误在哪一跳」。
//   kind: attempt（发出）/ delivered（LLBot 回执确认）/ error
//   hop:  ok（成功路径） / upstream_offline（上游不在线→排队） / send_failed（LLBot 回执 retcode≠0 或 message_id 无效）
//         / encode_failed（构造异常 fail-closed） / no_ack（已发出但回执超时）
const OUTBOUND_EVENTS_CAP = 200;
const outboundEvents = [];
function pushOutboundEvent(kind, hop) {
  outboundEvents.push({ ts: Date.now(), kind, hop });
  if (outboundEvents.length > OUTBOUND_EVENTS_CAP) outboundEvents.shift();
}

// 出站回执成功判定：retcode===0 且 message_id 为非零 number。
// qqnt 模式 message_id 是 signed int32（实测负值如 -1880515608），负值同样是有效 ID，> 0 会把真实成功误判 send_failed；
// message_id=0/缺失/非 number → 不算送达（filter 本地合成 ack 约定 message_id:0 走 cc.send 不经此路径）。
function isReceiptDelivered(m) {
  return m.retcode === 0 && typeof m.data?.message_id === 'number' && m.data.message_id !== 0;
}

// pendingInject：一次进行中的 physio 注入往返（cyx 回复到达时改写目标送达主人；超时/结束后清空 → 迟到回复走原 drop）
let pendingInject = null; // {active, targetUser, resolve, timer}

// pendingReplay：卡死恢复后待回投的真实用户消息（watch.js 卡死重启 → POST /replay；cc-connect 未连时缓存这里，重连后投递）
let pendingReplay = null; // {text, userId}

// 机器内部前缀 + 💭 思考链一律丢弃（issue 03 回滚：💭 不再放行给 lzt 看）。
const DROP_PREFIXES = ['💭', '🔧', '🧾', '⚠️', '---', '📬', '⏰', '⏳', '❌'];
// BAD_PREFIXES 含 💭：用于注入回复的「分析段」检测（pendingInject 等关怀段，💭 与 DROP_PREFIXES 一致）。
const BAD_PREFIXES = ['💭', ...DROP_PREFIXES];
// 禁止泄露到 QQ 的内容模式（日志/笔记/PowerShell命令/内部路径）
const BAD_CONTENT = [
  /\[claude-code:[^\]]*\]/,                      // claude-code 错误标签（unrecognized_model 等，2026-08-15）
  /\*\*lzt\*\*:/, /\*\*cyx\*\*:/,               // 对话日志格式
  /cyx-conversation-log\.md/,                     // 日志文件路径
  /persona-supplements\.md/,                      // 人设补充路径
  /形象改进笔记/,                                    // 笔记标题
  /Add-Content/, /Write-Output/,                  // PowerShell 命令
  /C:\\\\Users\\\\ko'i\\\\.claude/,               // 内部路径（JSON转义版）
  /\{\\n  "command":/,                            // JSON包裹的Bash命令
  // === 2026-08-05 思考泄露拦截：deepseek 干活时输出不带 💭 前缀的内部推理 ===
  /我可以动工具/,                                  // "我可以动工具查…"
  /lzt 这是在/,                                    // 自述式观察 lzt（真实对话称"你/老公"）
  /先定位/,                                        // "先定位游戏目录…"
  /关键发现[:：]/,                                  // "关键发现：onigiri/…"
  /给出真实进度/,                                   // "给出真实进度"
  /现在看看.*(现状|日志|结构)/,                     // "现在看看 dlclist 现状…"
  /先看.*(目录|配置|日志|结构)/,                    // "先看 onigiri 目录结构…"
  /去翻.*(mods|NVE|配置)/,                          // "去翻 mods 和 NVE 的配置…"
  /搞清楚.*到底/,                                   // "搞清楚上次到底挪了什么…"
  /dlclist.*(现状|还在|条目|看看|到底|被)/,         // "dlclist 里 NVE 的条目还在…"
  /onigiri\//,                                      // mods 目录路径引用
];
// 状态栏/动作括号/工具 JSON 的剥除逻辑已抽到 sanitize.js（BRACKET_RE / FOOTER_RE / TOOL_JSON_RE 定义与净化都在那里，可独立测试）。
const CQ_RE = /\[CQ:(face|image|mface),([^\]]+)\]/g;
const STICKER_ALIAS_RE = /\[贴纸[:：]([^\]]+)\]/g;

// Unicode emoji → QQ 小黄脸 face ID 对照表
// 模型（deepseek）经常忽略"只用 CQ 码"的规则输出 Unicode emoji——这里做安全网转换
const UNICODE_TO_FACE = new Map([
  // 开心/笑
  ['😂', '182'], ['🤣', '182'], // 笑哭
  ['😊', '113'], ['😄', '113'], ['😆', '113'], ['😁', '113'], // 呲牙
  ['😋', '120'], // 偷笑
  ['😜', '144'], ['😝', '144'], ['😛', '144'], // 坏笑
  // 傲娇/嫌弃（cyx 高频）
  ['🙄', '122'], ['😒', '122'], // 白眼
  ['😏', '123'], // 傲慢
  ['😤', '102'], // 左哼哼
  ['💢', '111'], // 发怒
  // 害羞/撒娇
  ['😳', '106'], ['🫣', '264'], // 害羞/捂脸
  ['🥺', '149'], ['😣', '149'], ['😢', '149'], // 委屈
  ['😭', '150'], // 快哭了
  ['😘', '109'], ['😚', '305'], // 亲亲
  ['🤗', '222'], // 抱抱
  // 生气/难过
  ['😡', '111'], ['🤬', '111'], ['😠', '111'], // 发怒
  ['😰', '117'], // 冷汗
  ['😅', '140'], ['😓', '140'], // 擦汗
  ['😬', '110'], // 尴尬
  // 鼓励/暖心
  ['❤️', '66'], ['💕', '66'], ['💗', '66'], ['♥', '66'], // 爱心
  ['👍', '76'], // 赞
  ['💪', '130'], // 奋斗
  ['🫡', '118'], // 抱拳
  // 日常
  ['😮', '114'], ['😲', '114'], // 惊讶
  ['😴', '125'], ['😪', '125'], // 困
  ['👌', '124'], // 好的
  ['👀', '269'], // 暗中观察
]);

// 构建名称 → face ID 反向映射（出站兜底用，容忍模型写成 [表情:名称] 格式）
// face-map.json 里同名存在新旧两套编号（撇嘴=1/101、爱心=66/166…），
// 以 SKILL 对照表（references/qq-expressions.md）+ UNICODE_TO_FACE 已验证 id 为准，
// 冲突时优先覆盖为验证 id。face-map.json 是入站 id→名称，出站反过来用会踩到旧编号。
const VERIFIED_FACE_IDS = new Set([
  // 开心/笑
  113, 182, 120, 144, 128,
  // 傲娇/嫌弃
  122, 102, 103, 123, 101,
  // 害羞/撒娇
  106, 264, 149, 222, 109, 305,
  // 生气/难过
  111, 150, 117, 110,
  // 鼓励/暖心
  66, 76, 130, 319, 118,
  // 日常
  124, 132, 114, 140, 125, 108, 271, 269, 299,
]);
FACE_NAME_TO_ID = new Map();
for (const [id, name] of FACE_MAP) {
  if (!FACE_NAME_TO_ID.has(name) || VERIFIED_FACE_IDS.has(Number(id))) {
    FACE_NAME_TO_ID.set(name, id);
  }
}
// 名称别名：face-map 里"亲亲"是旧编号 52，SKILL 规定用 109（左亲亲）
FACE_NAME_TO_ID.set('亲亲', '109');
// 常见口语名称补全——face-map.json 没有收录但模型/入站描述可能出现的词
// （咧嘴笑/大笑 = 呲牙 113，翻白眼 = 白眼 122）
const FACE_NAME_ALIASES = {
  '咧嘴笑': '113',   // 呲牙
  '大笑': '113',     // 呲牙
  '翻白眼': '122',   // 白眼
};
for (const [name, id] of Object.entries(FACE_NAME_ALIASES)) {
  FACE_NAME_TO_ID.set(name, id);
}

// 把消息中的 Unicode emoji 替换为 [CQ:face,id=N] 格式
function convertUnicodeEmoji(text) {
  let converted = text;
  let count = 0;
  for (const [emoji, faceId] of UNICODE_TO_FACE) {
    if (converted.includes(emoji)) {
      converted = converted.split(emoji).join(`[CQ:face,id=${faceId}]`);
      count++;
    }
  }
  if (count > 0) {
    console.log(`[filter] unicode→CQ: ${count} emoji types converted`);
  }
  return converted;
}

// 把 [表情:名称] 格式替换为 [CQ:face,id=N]（模型偶尔用入站描述格式说出站表情，兜底转换）
const EXPRESSION_NAME_RE = /\[表情[:：]([^\]]+)\]/g;
function convertExpressionNames(text) {
  let converted = text;
  let count = 0;
  EXPRESSION_NAME_RE.lastIndex = 0;
  converted = converted.replace(EXPRESSION_NAME_RE, (match, name) => {
    const nameTrimmed = name.trim();
    const faceId = FACE_NAME_TO_ID.get(nameTrimmed);
    if (faceId) {
      count++;
      return `[CQ:face,id=${faceId}]`;
    }
    return match;
  });
  if (count > 0) {
    console.log(`[filter] expression-name→CQ: ${count} faces converted`);
  }
  return converted;
}

// 时间戳格式化
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
function formatTimestamp(unixTime) {
  const d = new Date(unixTime * 1000);
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const wd = WEEKDAYS[d.getDay()];
  return `[${y}-${mo}-${day} ${wd} ${h}:${mi}]`;
}
function formatTimeShort(date) {
  const h = String(date.getHours()).padStart(2, '0');
  const mi = String(date.getMinutes()).padStart(2, '0');
  return `${h}:${mi}`;
}

// 报时注入（cc-connect session 启动 + 定时刷新）
let timeUpdateTimer = null;
const TIME_UPDATE_INTERVAL = 30 * 60 * 1000; // 30 分钟

function formatNow() {
  return `⏰ 现在时间：${formatTimestamp(Date.now() / 1000)}`;
}

function sendTimeUpdate() {
  if (!ccAlive || !cc || cc.readyState !== WebSocket.OPEN) return;
  const text = formatNow();
  const msg = JSON.stringify({
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    user_id: 0,
    sender: { user_id: 0, nickname: '系统' },
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
    time: Math.floor(Date.now() / 1000),
    self_id: qq.cyx
  });
  try { cc.send(msg); } catch {}
}

// === 照片 & 贴纸识别（Qwen-VL） ===

// 通过 OneBot HTTP API 获取图片 base64
function getImageFromOneBot(fileId, selfId) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ file: fileId, self_id: selfId || qq.cyx });
    const req = http.request({
      hostname: '127.0.0.1', port: ports.llbot, path: '/get_image',
      method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (result.data?.file) resolve(result.data.file); // base64 or URL
          else reject(new Error('get_image returned no file'));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('get_image timeout')); });
    req.write(body);
    req.end();
  });
}

// HTTP 下载 URL → base64 data URL
function downloadUrl(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: 15000 }, (res) => {
      if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}`));
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const mime = res.headers['content-type'] || 'image/jpeg';
        resolve(`data:${mime};base64,${buf.toString('base64')}`);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('download timeout')); });
  });
}

// === 视觉识别：敏感门卫 + 本地/云端路由（2026-08-11，ADR-0001） ===
// 路由：入站媒体 → 本地 8B 门卫判敏感 → 敏感留本地 32B（零出门）/ 普通走云端（质量优先）
// 双向兜底：本地挂 → 云端（cloudFallback）；云端挂 → 本地 8B（cloudDownLocalFallback）。
// 详见 cyx-chat/docs/adr/0001-vision-routing.md

const VISION_LOCAL = CONFIG.visionLocal || {};

// 本地视觉门卫调试日志（管道外 tail 用；filter 最小化窗口的 console 不可读）
const VISION_DEBUG_LOG = path.join(__dirname, '..', 'logs', 'vision-debug.log');
const VISION_DEBUG_MAX = 1 * 1024 * 1024; // M4.3.3：1MB 轮转，防止 vision-debug.log 无限增长
function visionLog(line) {
  try {
    const ts = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    try {
      if (fs.existsSync(VISION_DEBUG_LOG) && fs.statSync(VISION_DEBUG_LOG).size > VISION_DEBUG_MAX) {
        try { fs.renameSync(VISION_DEBUG_LOG, VISION_DEBUG_LOG + '.bak'); } catch {}
      }
    } catch {}
    fs.appendFileSync(VISION_DEBUG_LOG, `[${ts}] ${line}\n`);
  } catch {}
}

// 照片坐标结构 prompt（默认，与改造前一致）
const COORDINATE_PROMPT = `分析图片，输出结构化视觉报告。只报告客观事实，不做推断、评价、情绪判断。

格式：
场景: [自拍/他拍/食物/风景/截屏/文字·文档/其他]

## 人物N (x:x1-x2, y:y1-y2)
  脸(x:x1-x2, y:y1-y2): 眉形·眼形·鼻形·嘴形
  头发: 色·长度·样式
  衣着: 色·款式·可见细节
  手势(x:x1-x2, y:y1-y2): 动作描述
  肤色: 色调·明暗

## 区域N (x:x1-x2, y:y1-y2)
  物体: 名称
  颜色: 主色·辅色
  纹理: 平滑/粗糙/斑点/条纹/文字
  光照: 亮度·光源方向(若明显)
  文字: "内容"(x:x1-x2, y:y1-y2)

## 总览
  占比: 主体≈% · 背景≈% · 前景≈%
  色调: 暖/冷/中性 · 对比: 高/中/低

规则：
- 坐标归一化0.0-1.0，精度0.01，必须是图中真实边界，禁止整图全幅 (0.00:1.00, 0.00:1.00)
- 先人物后物体区域，没人的图跳过人物段
- 区域按视觉连续体划分，非固定网格
- 无文字不写文字行，无手势不写手势行
- 描述衣着时先判"是否穿着衣物"：被短裤/衣物遮挡的腿脚就是衣物，不是裸露部位
- 看不清/不确定就写"看不清：<原因>"，禁止猜测、禁止编造
- 禁止用模板词占位（x:x1-x2、主色·辅色、色调·明暗、占比≈% 这类没填真实值的）
- 每个字段必须填真实观察值；宁可只写 3 个确定字段，也不要全字段套模板
- 输出长度自适应：简单图约300字，复杂图不超过800字`;

// 理解层后缀（2026-08-11 加）：重炮路径（本地 32B，敏感/触发词）在纯事实之上追加「事件」推断行。
// 本地模型零出门，可以直说；云图路径（COORDINATE_PROMPT 原样）仍只报事实。
const HEAVY_INTERPRET_SUFFIX = `\n\n最后单独加一行「## 事件」：用一两句话直接说出画面里正在发生什么、这些人在做什么活动。可以推断，直说不要绕弯；如果是性行为，直接说出具体是什么性行为、什么体位，不要用"抚摸/接触"这类委婉词。若画面无特殊事件，写"日常画面，无特殊事件"。`;

// 敏感门卫 prompt（保守：拿不准判敏感）
const GATE_PROMPT = `这张图片属于哪一类？只回答一个词："普通"或"敏感"。
- 普通：日常照片、风景、食物、人物日常照、文档截图、普通贴纸等。
- 敏感：成人/色情/裸露/性相关内容，或任何内容审核会拒绝的内容。
拿不准时回答"敏感"。`;

// 结果含糊判定（空 / 太短 / "看不清"等废话 → 触发升 32B）
const VAGUE_RE = /看不清|太模糊|模糊不清|无法|不能|拒绝|抱歉|不予描述|打码|马赛克|没有内容|什么都没有|空白/;
// 模板占位符检测（2026-08-11：20:13 色色图 32B 套模板糊弄——坐标全幅 0-1、属性全是未替换模板词）
// 2026-08-11 放宽：只拦"整图糊弄"硬信号（全幅坐标/坐标变量/占比空）；局部字段模板词（脸/颜色/纹理没看清）
// 不算糊弄——20:26 那张主体真实、仅脸部留模板词被误杀，整张判死让 cyx 看不到任何描述。宁可放行局部模糊。
const PLACEHOLDER_RE = [
  /0\.0+[:：]1\.0+/,       // 全幅坐标（真实区域坐标几乎不可能正好 0→1 满幅）
  /x1-x2|y1-y2/,           // 未替换的坐标变量
  /主体≈%|背景≈%|前景≈%/,   // 未填的占比
];
function countPlaceholders(text) {
  let n = 0;
  for (const re of PLACEHOLDER_RE) if (re.test(text)) n++;
  return n;
}
function isVagueResult(text) {
  if (!text) return true;
  const t = text.trim();
  if (t.length < 8) return true;
  if (VAGUE_RE.test(t)) return true;
  if (countPlaceholders(t) >= 2) return true; // ≥2 类模板词 → 没细看图，判含糊
  return false;
}

// 触发词 → 直接升 32B（双保险，sanitizeInbound 判）
const HEAVY_TRIGGER_RE = /仔细看看|看清楚点|看仔细|再仔细|仔细看|这个是啥|这是啥|别传上去|成人/;

// 本地 Ollama 请求（原生 /api/chat，无 auth；支持多图序列）
//   images 字段收裸 base64（data:...;base64, 前缀已剥）；num_ctx 经 options 传（重炮 32B 视频关键帧用）
//   2026-08-11 从 /v1/chat/completions 改为 /api/chat：ollama 0.32.5 的 OpenAI 兼容端点无视 options.num_ctx，
//   32B 冷加载停在 4096，40 帧请求 4209 tokens 超上下文直接报错。原生端点实测 num_ctx=32768 生效（见 docs/local-vision-plan）
function visionLocalChat(dataUrls, prompt, model, timeoutMs, opts) {
  const cfg = VISION_LOCAL;
  // baseUrl 兼容旧值（可能带 /v1 后缀，OpenAI 兼容路径），剥掉后用根路径调 /api/chat
  const baseUrl = new URL((cfg.baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/v1\/?$/, ''));
  const images = dataUrls.map(u => {
    const i = u.indexOf(';base64,');
    return i >= 0 ? u.slice(i + 8) : u;
  });
  const body = {
    model: model || cfg.mainModel,
    messages: [{ role: 'user', content: prompt, images }],
    max_tokens: 1200,
    stream: false
  };
  // 温度 0.3 降编造（2026-08-11：32B 套模板糊弄，温度越低越不爱编）
  body.options = { temperature: 0.3 };
  if (opts && opts.numCtx) body.options.num_ctx = opts.numCtx;
  const payload = JSON.stringify(body);
  const mod = baseUrl.protocol === 'https:' ? https : http;
  const apiPath = (baseUrl.pathname === '/' ? '' : baseUrl.pathname) + '/api/chat';
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: baseUrl.hostname, port: baseUrl.port, path: apiPath,
      method: 'POST', timeout: timeoutMs || 30000,
      headers: { 'Content-Type': 'application/json' }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          resolve(result.message?.content || '');
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('vision local timeout')); });
    req.write(payload);
    req.end();
  });
}

// 云端请求（DashScope OpenAI 兼容，原 describeImage 逻辑；2026-08-12 支持多图数组，供云端关键帧序列用）
function visionCloudRequest(dataUrls, prompt, timeoutMs, maxTokens) {
  if (!CONFIG.dashscopeApiKey) return Promise.reject(new Error('no dashscope api key'));
  const urls = Array.isArray(dataUrls) ? dataUrls : [dataUrls];
  const content = urls.map(u => ({ type: 'image_url', image_url: { url: u } }));
  content.push({ type: 'text', text: prompt });
  const body = JSON.stringify({
    model: VISION_LOCAL.cloudModel || 'qwen-vl-plus',
    messages: [{ role: 'user', content }],
    max_tokens: maxTokens || 1200
  });
  const url = new URL(CONFIG.dashscopeBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: url.hostname, port: url.port, path: url.pathname + '/chat/completions',
      method: 'POST', timeout: timeoutMs || 30000,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${CONFIG.dashscopeApiKey}`
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          resolve(result.choices?.[0]?.message?.content || '');
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('vision timeout')); });
    req.write(body);
    req.end();
  });
}

// 敏感门卫：本地 8B 判"普通/敏感"，偏保守；本地不可用 → 'local_down'
// 2026-08-12 起调用方把 local_down 放行云端（lzt 生物介导门卫）——敏感由 lzt 人肉拉起 Ollama 兜底
async function visionGate(dataUrls) {
  const cfg = VISION_LOCAL;
  if (!cfg.baseUrl) return 'local_down';
  try {
    const r = await withTimeout(visionLocalChat(dataUrls, GATE_PROMPT, cfg.mainModel, 15000), 20000);
    if (r.timedOut || r.error || !r.result) return 'local_down';
    const t = r.result.trim();
    if (/敏感/.test(t)) return 'sensitive';
    if (/普通/.test(t)) return 'normal';
    return 'sensitive'; // 拿不准 → 保守
  } catch {
    return 'local_down';
  }
}

// 秒 → HH:MM:SS（视频帧时间戳）
function fmtSec(sec) {
  const h = String(Math.floor(sec / 3600)).padStart(2, '0');
  const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return h === '00' ? `${m}:${s}` : `${h}:${m}:${s}`;
}

// 按间隔抽帧（ffmpeg fps 采样），返回 [{file, sec}]
function extractFramesByInterval(videoPath, workDir, ffmpegPath, intervalSec, maxFrames) {
  return new Promise((resolve, reject) => {
    const outPat = path.join(workDir, 'f-%03d.jpg');
    execFile(ffmpegPath, [
      '-i', videoPath,
      '-vf', `fps=1/${intervalSec},scale=480:-2:flags=lanczos`,
      '-frames:v', String(maxFrames || 40),
      '-q:v', '4',
      '-y', outPat
    ], { timeout: 60000 }, (err) => {
      if (err) return reject(err);
      try {
        const files = fs.readdirSync(workDir).filter(f => /^f-\d+\.jpg$/.test(f)).sort();
        if (files.length === 0) return reject(new Error('no frames extracted'));
        resolve(files.map((f, i) => ({ file: path.join(workDir, f), sec: i * intervalSec })));
      } catch (e) { reject(e); }
    });
  });
}

// 关键帧序列 → 本地 32B 多图时间轴描述（真·看视频，敏感路径用）
// 2026-08-11 分段模式：>30min 长视频切成 ≤5min 段，每段单独 32B 描述后拼成完整时间轴——单遍 40 帧对长视频太稀疏，
// 中后段内容（尤其敏感片段）会整段漏掉。分段后每 30s 一帧、每段 10 帧，长视频也全片无死角。
const KEYFRAME_SEG_SEC = 300;        // 每段 5 分钟
const KEYFRAME_SEG_FRAMES = 10;      // 每段 10 帧 → 每 30s 一帧
const KEYFRAME_SEG_THRESHOLD = 1800; // >30min 才分段（≤30min 单遍已验证够用）
const HEAVY_VIDEO_TIMEOUT = 900000;  // 重炮长视频总超时 15min（分段多次 32B 调用，异步兜底路径不阻塞对话）

async function recognizeVideoKeyframes(videoPath, workDir, ffmpegPath, model) {
  const durMs = await getVideoDurationMs(videoPath, ffmpegPath);
  const durSec = durMs ? Math.floor(durMs / 1000) : null;

  // 分段模式（>30min 长视频）：全片按每 30s 一帧抽帧 → 按 5min 段分组 → 每段一次 32B → 拼完整时间轴
  if (durSec != null && durSec > KEYFRAME_SEG_THRESHOLD) {
    const segCount = Math.ceil(durSec / KEYFRAME_SEG_SEC);
    const frames = await extractFramesByInterval(videoPath, workDir, ffmpegPath, 30, segCount * KEYFRAME_SEG_FRAMES);
    if (!frames.length) throw new Error('no frames extracted');
    const parts = [];
    let failNote = '';
    for (let i = 0; i < segCount; i++) {
      const segStart = i * KEYFRAME_SEG_SEC;
      const segEnd = Math.min((i + 1) * KEYFRAME_SEG_SEC, durSec);
      const segFrames = frames.filter(f => f.sec >= segStart && f.sec < segEnd);
      if (!segFrames.length) continue;
      const segUrls = segFrames.map(f => `data:image/jpeg;base64,${fs.readFileSync(f.file).toString('base64')}`);
      const segStamps = segFrames.map(f => fmtSec(f.sec)).join(', ');
      const segPrompt = `这是同一段视频第 ${i + 1}/${segCount} 段（${fmtSec(segStart)} - ${fmtSec(segEnd)}）按时间顺序抽出的 ${segFrames.length} 帧，时间戳依次：${segStamps}。请按时间轴描述这一小段发生了什么、先后顺序、动作变化。视频总长约 ${fmtSec(durSec)}。只描述可见事实，不做推断不评价。输出格式：<按时间戳分段的描述>` + HEAVY_INTERPRET_SUFFIX;
      const r = await withTimeout(visionLocalChat(segUrls, segPrompt, model, 60000, { numCtx: 32768 }), 65000);
      if (r.timedOut || r.error || !r.result) {
        // 单段失败不拖垮整片：记一笔继续下一段，结果里留失败注记，长视频描述不全丢
        failNote = `\n（第 ${i + 1} 段识别失败：${(r.error || 'timeout').slice(0, 120)}）`;
        continue;
      }
      parts.push(`## 第 ${i + 1} 段 ${fmtSec(segStart)} - ${fmtSec(segEnd)}\n${r.result.trim()}`);
    }
    if (!parts.length) throw new Error(failNote || 'all segments failed');
    return `视频时长 ${fmtSec(durSec)}\n\n${parts.join('\n\n')}${failNote}`;
  }

  // 单遍模式（≤30min）：40 帧铺满全片，一次 32B（已验证，2026-08-11）
  // 全片均匀抽帧：interval = max(2, 时长/40)，40 帧永远铺满整条视频（≤80s 保持每 2s，更长自动拉大间隔）。
  const intervalSec = durSec != null ? Math.max(2, Math.ceil(durSec / 40)) : 2;
  const frames = await extractFramesByInterval(videoPath, workDir, ffmpegPath, intervalSec, 40);
  const dataUrls = frames.map(f => `data:image/jpeg;base64,${fs.readFileSync(f.file).toString('base64')}`);
  const stamps = frames.map(f => fmtSec(f.sec)).join(', ');
  const prompt = `这是同一段视频按时间顺序抽出的 ${frames.length} 帧画面，时间戳依次：${stamps}。请按时间轴描述这段视频：发生了什么、先后顺序、动作变化。${durSec ? `视频时长约 ${fmtSec(durSec)}。` : ''}只描述可见事实，不做推断不评价。输出格式：<视频时长>\n<按时间戳分段的描述>` + HEAVY_INTERPRET_SUFFIX;
  const r = await withTimeout(visionLocalChat(dataUrls, prompt, model, 120000, { numCtx: 32768 }), 125000);
  if (r.timedOut || r.error || !r.result) throw new Error(r.error || 'keyframe vision failed');
  return r.result;
}

// === 云端关键帧序列（2026-08-12，lzt 拍板：普通/网课视频密度抽帧替代 6 帧拼图） ===
// 对标本地 32B recognizeVideoKeyframes，但走云端 qwen-vl-plus 多图时间轴：
//   ≤30min 单遍：短片每 2s 一帧、其余每 30s 一帧（帧数上限放宽，不再卡 40）
//   >30min 分段：复用 KEYFRAME_SEG_* 规则（每 5min 段、每段每 30s 一帧）
//   多帧按批分组（CLOUD_KF_BATCH=10）多次云端请求防超长单请求，拼完整时间轴
const CLOUD_KF_BATCH = 10;       // 单次云端多图请求最多帧数（token 控制）
const CLOUD_KF_TIMEOUT = 600000; // 云端关键帧序列总超时 10min（async 兜底路径不阻塞对话）

async function recognizeVideoKeyframesCloud(videoPath, workDir, ffmpegPath) {
  const durMs = await getVideoDurationMs(videoPath, ffmpegPath);
  const durSec = durMs ? Math.floor(durMs / 1000) : null;

  // 抽帧密度：>30min 分段（每 5min 段、每段每 30s 一帧）；≤30min 单遍（短片 2s/帧，其余 30s/帧）
  let frames;
  if (durSec != null && durSec > KEYFRAME_SEG_THRESHOLD) {
    const segCount = Math.ceil(durSec / KEYFRAME_SEG_SEC);
    frames = await extractFramesByInterval(videoPath, workDir, ffmpegPath, 30, segCount * KEYFRAME_SEG_FRAMES);
  } else {
    const intervalSec = durSec != null ? (durSec <= 90 ? 2 : 30) : 2;
    const maxFrames = durSec != null ? (durSec <= 90 ? Math.ceil(durSec / 2) + 1 : 60) : 30;
    frames = await extractFramesByInterval(videoPath, workDir, ffmpegPath, intervalSec, maxFrames);
  }
  if (!frames.length) throw new Error('no frames extracted');

  // 按批分组 → 每批一次云端多图请求 → 拼完整时间轴
  const parts = [];
  let failNote = '';
  const batchCount = Math.ceil(frames.length / CLOUD_KF_BATCH);
  for (let i = 0; i < frames.length; i += CLOUD_KF_BATCH) {
    const batch = frames.slice(i, i + CLOUD_KF_BATCH);
    const urls = batch.map(f => `data:image/jpeg;base64,${fs.readFileSync(f.file).toString('base64')}`);
    const stamps = batch.map(f => fmtSec(f.sec)).join(', ');
    const bIdx = i / CLOUD_KF_BATCH + 1;
    const prompt = `这是同一段视频第 ${bIdx}/${batchCount} 批（共 ${frames.length} 帧）按时间顺序抽出的 ${batch.length} 帧画面，时间戳依次：${stamps}。请按时间轴描述这批画面：发生了什么、先后顺序、动作变化。${durSec ? `视频总长约 ${fmtSec(durSec)}。` : ''}只描述可见事实，不做推断不评价。输出格式：<按时间戳分段的描述>`;
    const r = await withTimeout(visionCloudRequest(urls, prompt, 45000), 50000);
    if (r.timedOut || r.error || !r.result) {
      // 单批失败不拖垮整片：记一笔继续下一批，时间轴留失败注记，长视频描述不全丢
      failNote = `\n（第 ${bIdx} 批识别失败：${(r.error || 'timeout').slice(0, 120)}）`;
      continue;
    }
    parts.push(`## 第 ${bIdx}/${batchCount} 批 ${fmtSec(batch[0].sec)} - ${fmtSec(batch[batch.length - 1].sec)}\n${r.result.trim()}`);
  }
  if (!parts.length) throw new Error(failNote || 'all batches failed');
  return `视频时长 ${durSec ? fmtSec(durSec) : '未知'}\n\n${parts.join('\n\n')}${failNote}`;
}

// 云端 6 帧拼图降级（老路径；云端关键帧序列失败时兜底，保证普通视频至少出个大概）
async function recognizeVideoMontageFallback(videoPath, workDir, ffmpegPath) {
  const extractResult = await withTimeout(extractVideoMontage(videoPath, workDir, ffmpegPath), 20000);
  if (extractResult.timedOut || extractResult.error || !extractResult.result) {
    return { desc: null, error: extractResult.error, timedOut: extractResult.timedOut, needsFallback: true };
  }
  const montage = fs.readFileSync(extractResult.result);
  const dataUrl = `data:image/jpeg;base64,${montage.toString('base64')}`;
  const prompt = `这是同一段视频的 6 帧画面拼图（按时间从左到右、从上到下排列）。请描述这段视频：拍摄场景、出现的人物/物体、在发生的事、画面是否有变化。只描述可见事实，不做推断、不评价。输出 200-400 字中文描述。`;
  const visionResult = await withTimeout(visionCloudRequest(dataUrl, prompt), 20000);
  if (visionResult.timedOut || visionResult.error) {
    // 云端挂 → 本地 8B 兜底
    const local = await withTimeout(visionLocalChat([dataUrl], prompt, VISION_LOCAL.mainModel, 30000), 35000);
    if (local.result && !isVagueResult(local.result)) {
      const ts = formatTimeShort(new Date());
      console.log(`[filter] cloud down → local 8B video fallback`);
      return { desc: `[视频 ${ts}]\n${local.result}`, error: null, timedOut: false, needsFallback: false };
    }
    return { desc: null, error: visionResult.error, timedOut: visionResult.timedOut, needsFallback: true };
  }
  const desc = visionResult.result;
  if (desc && !isVagueResult(desc)) {
    const ts = formatTimeShort(new Date());
    return { desc: `[视频 ${ts}]\n${desc}`, error: null, timedOut: false, needsFallback: false };
  }
  // 云端含糊/被拒 → 32B 序列异步（门卫漏判兜底）
  console.log(`[filter] cloud video vague/refused → 32B keyframes async`);
  return { desc: null, error: null, timedOut: false, needsFallback: true, _heavy: true };
}

// 注入异步系统消息到 cc-connect（照片识别/贴纸识别补发）
function injectAsyncMessage(text, targetId, selfId) {
  if (!cc || cc.readyState !== WebSocket.OPEN) { visionLog(`injectAsyncMessage SKIP cc not open`); return; }
  try {
    // 媒体识别异步补发（startAsyncFallback 传 targetId=lzt QQ）→ 用 lzt 的 user_id，
    // 与同步路径（描述随原消息）一致，cyx 会正常回应；physio 注入（无 targetId）保持 user_id:0。
    // 2026-08-11 修复：cyx 曾把 user_id:0 的异步识别结果当系统回声 NO_REPLY（19:45 敏感图 + 20:03 自拍均如此）
    const uid = targetId ? Number(targetId) : 0;
    // message_id 必须数字唯一——cc-connect 会对无/重复 message_id 的入站消息去重丢弃（对齐 /replay 回投 2026-08-10）
    const msg = JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      user_id: uid,
      sender: { user_id: uid, nickname: uid ? 'lzt' : '系统' },
      message: [{ type: 'text', data: { text } }],
      raw_message: text,
      time: Math.floor(Date.now() / 1000),
      self_id: selfId ? Number(selfId) : Number(qq.cyx),
      message_id: Date.now() + Math.floor(Math.random() * 1e6),
    });
    cc.send(msg);
    visionLog(`injectAsyncMessage SENT len=${text.length} uid=${uid}`);
  } catch (e) { visionLog(`injectAsyncMessage ERR ${e.message}`); }
}

// 通用超时包装：promise + timeout → { result, error, timedOut }
async function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('TIMEOUT')), timeoutMs);
  });
  try {
    const result = await Promise.race([promise, timeout]);
    clearTimeout(timer);
    return { result, error: null, timedOut: false };
  } catch (e) {
    clearTimeout(timer);
    return { result: null, error: e.message, timedOut: e.message === 'TIMEOUT' };
  }
}

// 获取图片 dataUrl（URL 下载 → 回退 OneBot API），15s 超时
async function fetchImageDataUrl(imageInfo, selfId) {
  let dataUrl;
  if (imageInfo.url) {
    try {
      dataUrl = await downloadUrl(imageInfo.url);
      return { dataUrl, error: null };
    } catch (e) {
      console.log(`[filter] image url download failed: ${e.message}, trying get_image...`);
    }
  }
  try {
    const result = await getImageFromOneBot(imageInfo.file, selfId);
    if (result.startsWith('http')) {
      dataUrl = await downloadUrl(result);
    } else {
      dataUrl = result.startsWith('data:') ? result : `data:image/jpeg;base64,${result}`;
    }
    return { dataUrl, error: null };
  } catch (e) {
    return { dataUrl: null, error: e.message };
  }
}

// 同步识别单张照片（15s 超时）
async function recognizeImage(task, selfId) {
  const fetchResult = await withTimeout(fetchImageDataUrl(task, selfId), 15000);
  if (fetchResult.timedOut || fetchResult.error || !fetchResult.result || fetchResult.result.error) {
    return { desc: null, error: fetchResult.error || fetchResult.result?.error || 'image fetch timeout', timedOut: fetchResult.timedOut, needsFallback: true };
  }
  const dataUrl = fetchResult.result.dataUrl;

  // 触发词 / 敏感 / 含糊升级 → 直接本地 32B（异步重炮路径）
  if (task._heavy) {
    const heavy = await withTimeout(visionLocalChat([dataUrl], COORDINATE_PROMPT + HEAVY_INTERPRET_SUFFIX, VISION_LOCAL.heavyModel, 60000, { numCtx: 32768 }), 65000);
    if (heavy.timedOut || heavy.error || !heavy.result || isVagueResult(heavy.result)) {
      // 红线（2026-08-11）：heavy 路径（敏感图/触发词）32B 失败 → 绝不落云端兜底。
      // 敏感内容零出门：宁可识别不出，也不允许把图发给 dashscope。
      // 诊断（2026-08-11）：失败时把 32B 原始输出（截 150 字）落盘，判断是套模板还是诚实认怂。
      const raw = (heavy.result || heavy.error || '').replace(/\s+/g, ' ').slice(0, 400);
      visionLog(`heavy(32B) FAILED → NO cloud fallback | err=${heavy.error || (heavy.timedOut ? 'timeout' : 'vague/empty')} | raw=${raw}`);
      console.log(`[filter] heavy(32B) failed → NO cloud fallback (zero-leak)`);
      return { desc: null, error: heavy.error || 'empty heavy description', timedOut: heavy.timedOut, needsFallback: true };
    }
    const ts = formatTimeShort(new Date());
    visionLog(`heavy(32B) OK → desc len=${heavy.result.length}`);
    // 投递保险（2026-08-11）：完整 desc 落盘，注入若被 cc-connect 偶发吞掉也能从日志找回
    try {
      const descFile = path.join(__dirname, '..', 'logs', 'vision-heavy-desc.log');
      fs.appendFileSync(descFile, `\n[${ts}] [照片 ${ts}]\n${heavy.result}\n`);
    } catch {}
    console.log(`[filter] heavy(32B) image described (sensitive/trigger)`);
    return { desc: `[照片 ${ts}]\n${heavy.result}`, error: null, timedOut: false, needsFallback: false };
  }

  // 门卫：敏感 → 留本地 32B（异步补发）；本地不可用 → 直接云端
  // 2026-08-12（lzt 生物介导门卫）：local_down（Ollama 离线）不再保守当敏感，直接放行云端——
  // lzt 人肉担保"没拉 Ollama = 内容可上云"；敏感内容他发前自行拉起 Ollama → 8B 判敏感 → 32B 零出门。
  const gate = await visionGate([dataUrl]);
  visionLog(`gate=${gate} (image)`);
  if (gate === 'sensitive') {
    // 红线（2026-08-11）：8B 判敏感 → 32B 精看，绝不落云端。敏感内容零出门。
    console.log(`[filter] gate=${gate} → heavy 32B async (sensitive)`);
    return { desc: null, error: null, timedOut: false, needsFallback: true, _heavy: true };
  }
  console.log(`[filter] gate=${gate} → cloud`);

  // 普通 → 云端（质量优先，坐标结构）
  const visionResult = await withTimeout(visionCloudRequest(dataUrl, COORDINATE_PROMPT), 20000);
  if (visionResult.timedOut || visionResult.error) {
    // 云端挂/断网 → 本地 8B 兜底（cloudDownLocalFallback）
    const local = await withTimeout(visionLocalChat([dataUrl], COORDINATE_PROMPT, VISION_LOCAL.mainModel, 30000), 35000);
    if (local.result && !isVagueResult(local.result)) {
      const ts = formatTimeShort(new Date());
      console.log(`[filter] cloud down → local 8B fallback`);
      return { desc: `[照片 ${ts}]\n${local.result}`, error: null, timedOut: false, needsFallback: false };
    }
    return { desc: null, error: visionResult.error, timedOut: visionResult.timedOut, needsFallback: true };
  }
  const desc = visionResult.result;
  if (desc && !isVagueResult(desc)) {
    const ts = formatTimeShort(new Date());
    return { desc: `[照片 ${ts}]\n${desc}`, error: null, timedOut: false, needsFallback: false };
  }
  // 云端含糊/被拒（门卫漏判）→ 32B 异步
  console.log(`[filter] cloud vague/refused → heavy 32B async`);
  return { desc: null, error: null, timedOut: false, needsFallback: true, _heavy: true };
}

// === 视频识别（ffmpeg 抽帧拼图 → Qwen-VL） ===

// 通过 OneBot HTTP API 获取文件本地路径（视频等）
function getFileFromOneBot(fileId, selfId) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ file: fileId, self_id: selfId || qq.cyx });
    const req = http.request({
      hostname: '127.0.0.1', port: ports.llbot, path: '/get_file',
      method: 'POST', timeout: 15000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
    }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (result.data) resolve(result.data); // {file, url, filename}
          else reject(new Error('get_file returned no data'));
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('get_file timeout')); });
    req.write(body);
    req.end();
  });
}

// 下载 URL → 本地临时文件
function downloadToFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: 15000 }, (res) => {
      if (res.statusCode >= 400) return reject(new Error(`HTTP ${res.statusCode}`));
      const out = fs.createWriteStream(destPath);
      res.pipe(out);
      out.on('finish', () => out.close(() => resolve(destPath)));
      out.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('download timeout')); });
  });
}

// 获取视频本地文件路径：data.file 绝对路径 → OneBot get_file → data.url 下载临时文件
async function fetchVideoFile(task, selfId) {
  // 1. data.file 已是本地绝对路径
  if (task.file && path.isAbsolute(task.file) && fs.existsSync(task.file)) {
    return task.file;
  }
  // 2. 尝试 OneBot /get_file 拿本地路径（或 URL）
  try {
    const result = await getFileFromOneBot(task.file, selfId);
    if (result.file && fs.existsSync(result.file)) return result.file;
    if (result.url) {
      const temp = path.join(os.tmpdir(), `cyx-video-${Date.now()}.mp4`);
      return await downloadToFile(result.url, temp);
    }
  } catch (e) {
    console.log(`[filter] video get_file failed: ${e.message}`);
  }
  // 3. data.url 直接下载
  if (task.url) {
    const temp = path.join(os.tmpdir(), `cyx-video-${Date.now()}.mp4`);
    return await downloadToFile(task.url, temp);
  }
  // 4. data.file 是相对路径 → 常见 LLBot 数据目录兜底
  if (task.file) {
    for (const base of ['D:\\LLBot\\bin\\llbot\\data', 'D:\\LLBot\\data']) {
      const c = path.join(base, task.file);
      if (fs.existsSync(c)) return c;
    }
  }
  throw new Error('video file not found');
}

// 探测视频时长（ms），失败返回 null
function getVideoDurationMs(videoPath, ffmpegPath) {
  return new Promise((resolve) => {
    execFile(ffmpegPath, ['-i', videoPath], { timeout: 15000 }, (err, stdout, stderr) => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr || '');
      if (!m) return resolve(null);
      resolve((+m[1]) * 3600 * 1000 + (+m[2]) * 60 * 1000 + (+m[3]) * 1000);
    });
  });
}

// ffmpeg 抽帧 → 3x2 拼图（单命令，等间隔采样最多 6 帧）
function extractVideoMontage(videoPath, workDir, ffmpegPath) {
  return new Promise(async (resolve, reject) => {
    try {
      const durMs = await getVideoDurationMs(videoPath, ffmpegPath);
      const interval = durMs ? Math.max(1, Math.floor(durMs / 6000)) : 3; // 秒/帧，6 秒以上视频取 ~6 帧
      const montagePath = path.join(workDir, 'montage.jpg');
      execFile(ffmpegPath, [
        '-i', videoPath,
        '-vf', `fps=1/${interval},scale=480:-2:flags=lanczos,tile=3x2`,
        '-frames:v', '1',
        '-q:v', '4',
        '-update', '1', // 单帧输出，避免 image2 序列警告
        '-y', montagePath
      ], { timeout: 30000 }, (err) => {
        if (err) return reject(err);
        if (!fs.existsSync(montagePath)) return reject(new Error('montage not produced'));
        resolve(montagePath);
      });
    } catch (e) { reject(e); }
  });
}

// 视频识别主流程：门卫分流 → 普通云端拼图（现状）/ 敏感·触发 32B 关键帧序列
async function _recognizeVideo(task, selfId) {
  const ffmpegPath = CONFIG.ffmpegPath || 'ffmpeg';
  const fetchResult = await withTimeout(fetchVideoFile(task, selfId), 15000);
  if (fetchResult.timedOut || fetchResult.error || !fetchResult.result) {
    return { desc: null, error: fetchResult.error || 'video fetch timeout', timedOut: fetchResult.timedOut, needsFallback: true };
  }
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyx-video-'));
  try {
    // 触发词 / 敏感升级 → 32B 关键帧序列（async 路径）
    if (task._heavy) {
      const kf = await withTimeout(recognizeVideoKeyframes(fetchResult.result, workDir, ffmpegPath, VISION_LOCAL.heavyModel), HEAVY_VIDEO_TIMEOUT);
      if (kf.timedOut || kf.error || !kf.result) {
        return { desc: null, error: kf.error || 'keyframe failed', timedOut: false, needsFallback: true };
      }
      const ts = formatTimeShort(new Date());
      visionLog(`video heavy(32B) OK → desc len=${kf.result.length}`);
      // 投递保险（2026-08-11）：完整 desc 落盘，注入若被 cc-connect 偶发吞掉也能从日志找回（对齐图片路径）
      try {
        const descFile = path.join(__dirname, '..', 'logs', 'vision-heavy-desc.log');
        fs.appendFileSync(descFile, `\n[${ts}] [视频 ${ts}]\n${kf.result}\n`);
      } catch {}
      console.log(`[filter] video keyframes(32B) described (sensitive/trigger)`);
      return { desc: `[视频 ${ts}]\n${kf.result}`, error: null, timedOut: false, needsFallback: false };
    }

    // 门卫：抽 3 帧判敏感/普通（跨整段采样，防敏感片段在视频后段漏判）
    const durMsGate = await getVideoDurationMs(fetchResult.result, ffmpegPath);
    const spreadInterval = durMsGate ? Math.max(1, Math.floor(durMsGate / 3000)) : 2; // ~3 帧均匀跨全片
    const gateFrames = await withTimeout(extractFramesByInterval(fetchResult.result, workDir, ffmpegPath, spreadInterval, 3), 30000);
    let gate = 'local_down';
    if (!gateFrames.timedOut && gateFrames.result && gateFrames.result.length > 0) {
      const gateUrls = gateFrames.result.map(f => `data:image/jpeg;base64,${fs.readFileSync(f.file).toString('base64')}`);
      gate = await visionGate(gateUrls);
    }
    if (gate === 'sensitive') {
      // 红线（2026-08-11）：8B 判敏感 → 32B 关键帧序列精看，绝不落云端。敏感内容零出门。
      // 2026-08-12（lzt 生物介导门卫）：local_down（Ollama 离线）→ 放行云端 montage，lzt 人肉担保内容可上云。
      visionLog(`video gate=${gate} → 32B keyframes async (sensitive)`);
      console.log(`[filter] video gate=${gate} → 32B keyframes async (sensitive)`);
      return { desc: null, error: null, timedOut: false, needsFallback: true, _heavy: true };
    }
    // 2026-08-12（lzt 生物介导门卫）：local_down 放行云端；普通视频走云端关键帧序列（密度抽帧替代 6 帧拼图）
    visionLog(`video gate=${gate} → cloud keyframes`);
    console.log(`[filter] video gate=${gate} → cloud keyframes`);

    // 普通 → 云端关键帧序列（2026-08-12，lzt 拍板：密度抽帧，30s/帧，不再 6 帧拼图）
    try {
      const kf = await withTimeout(recognizeVideoKeyframesCloud(fetchResult.result, workDir, ffmpegPath), 60000);
      if (!kf.timedOut && !kf.error && kf.result) {
        const ts = formatTimeShort(new Date());
        visionLog(`video cloud keyframes OK → desc len=${kf.result.length}`);
        try {
          const descFile = path.join(__dirname, '..', 'logs', 'vision-heavy-desc.log');
          fs.appendFileSync(descFile, `\n[${ts}] [视频 ${ts}]\n${kf.result}\n`);
        } catch {}
        console.log(`[filter] video cloud keyframes described (normal)`);
        return { desc: `[视频 ${ts}]\n${kf.result}`, error: null, timedOut: false, needsFallback: false };
      }
      // 关键帧序列失败/超时 → 降级老 montage 路径（保底能出描述）
      visionLog(`video cloud keyframes fail → montage fallback: ${(kf.error || 'timeout').slice(0, 80)}`);
      console.log(`[filter] video cloud keyframes fail → montage fallback`);
    } catch (e) {
      visionLog(`video cloud keyframes ERR → montage fallback: ${e.message.slice(0, 80)}`);
      console.log(`[filter] video cloud keyframes ERR → montage fallback`);
    }
    return await recognizeVideoMontageFallback(fetchResult.result, workDir, ffmpegPath);
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

// 同步识别视频（普通 180s——云端关键帧序列多批；重炮 15min，返回形状与照片一致）
async function recognizeVideo(task, selfId) {
  const overall = await withTimeout(_recognizeVideo(task, selfId), task._heavy ? HEAVY_VIDEO_TIMEOUT + 30000 : 180000);
  if (overall.timedOut) {
    return { desc: null, error: 'video recognition timeout', timedOut: true, needsFallback: true };
  }
  if (overall.error) {
    return { desc: null, error: overall.error, timedOut: false, needsFallback: true };
  }
  return overall.result;
}

// 同步识别贴纸（15s 超时）
async function recognizeSticker(task) {
  const { seg } = task;
  const ids = stickerUtil.extractStickerIds(seg);
  const key = `${ids.packId}:${ids.emojiId}`;

  const libEntry = STICKER_INDEX.get(key);
  if (!libEntry) {
    console.log(`[filter] unknown sticker: ${key}`);
    return { desc: null, error: 'unknown sticker', timedOut: false, needsFallback: false };
  }

  // 已有缓存描述
  if (libEntry.description) {
    return { desc: `[贴纸画面] ${libEntry.packName}-${libEntry.name}：${libEntry.description}`, error: null, timedOut: false, needsFallback: false };
  }

  // 无缓存 → 读本地 GIF → Qwen-VL
  const stickerPath = stickerUtil.resolveStickerFile(libEntry);
  let dataUrl;
  try {
    if (!fs.existsSync(stickerPath)) {
      console.log(`[filter] sticker file not found: ${stickerPath}`);
      return { desc: null, error: 'file not found', timedOut: false, needsFallback: false };
    }
    const buf = fs.readFileSync(stickerPath);
    const ext = path.extname(stickerPath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.jpg' ? 'image/jpeg' : 'image/gif';
    dataUrl = `data:${mime};base64,${buf.toString('base64')}`;
  } catch (e) {
    console.log(`[filter] sticker read failed: ${e.message}`);
    return { desc: null, error: e.message, timedOut: false, needsFallback: false };
  }

  // 无缓存 → 读本地图 → 门卫分流：触发词/敏感 → 32B；普通 → 云端 qwen-vl-plus
  const descPrompt = '用一两句简短的话描述这张贴纸的图案内容';

  if (task._heavy) {
    // 触发词直接 32B（async 路径）
    const heavy = await withTimeout(visionLocalChat([dataUrl], descPrompt, VISION_LOCAL.heavyModel, 60000, { numCtx: 32768 }), 65000);
    if (!heavy.timedOut && heavy.result && !isVagueResult(heavy.result)) {
      libEntry.description = heavy.result;
      try { fs.writeFileSync(STICKER_LIB_PATH, JSON.stringify(STICKER_LIB, null, 2)); } catch {}
      console.log(`[filter] sticker described (heavy): ${libEntry.packName}-${libEntry.name} → ${heavy.result.slice(0, 40)}...`);
      return { desc: `[贴纸画面] ${libEntry.packName}-${libEntry.name}：${heavy.result}`, error: null, timedOut: false, needsFallback: false };
    }
    return { desc: null, error: heavy.error || 'heavy sticker failed', timedOut: false, needsFallback: true };
  }

  const gate = await visionGate([dataUrl]);
  if (gate === 'sensitive') {
    // 红线（2026-08-11）：8B 判敏感 → 32B 精看，绝不落云端。敏感内容零出门。
    // 2026-08-12（lzt 生物介导门卫）：local_down（Ollama 离线）→ 放行云端，lzt 人肉担保内容可上云。
    console.log(`[filter] sticker gate=${gate} → 32B async (sensitive)`);
    return { desc: null, error: null, timedOut: false, needsFallback: true, _heavy: true };
  }
  console.log(`[filter] sticker gate=${gate} → cloud`);

  const result = await withTimeout(visionCloudRequest(dataUrl, descPrompt), 15000);
  if (result.timedOut || result.error) {
    // 云端挂 → 本地 8B 兜底
    const local = await withTimeout(visionLocalChat([dataUrl], descPrompt, VISION_LOCAL.mainModel, 20000), 25000);
    if (local.result && !isVagueResult(local.result)) {
      libEntry.description = local.result;
      try { fs.writeFileSync(STICKER_LIB_PATH, JSON.stringify(STICKER_LIB, null, 2)); } catch {}
      console.log(`[filter] sticker described (cloud down → local 8B): ${local.result.slice(0, 40)}...`);
      return { desc: `[贴纸画面] ${libEntry.packName}-${libEntry.name}：${local.result}`, error: null, timedOut: false, needsFallback: false };
    }
    return { desc: null, error: result.error, timedOut: result.timedOut, needsFallback: true };
  }
  const desc = result.result;
  if (desc && !isVagueResult(desc)) {
    try {
      // 并发保护：重新读盘回写描述，避免 clobber collector 刚追加的 lzt 贴纸（filter/collector 双进程写同一库）
      const fresh = JSON.parse(fs.readFileSync(STICKER_LIB_PATH, 'utf8'));
      if (Array.isArray(fresh)) {
        const target = fresh.find(e => `${e.packId}:${e.id}` === key);
        if (target) target.description = desc;
        stickerUtil.atomicWriteJson(STICKER_LIB_PATH, fresh);
        STICKER_LIB = fresh;
        rebuildStickerIndex(fresh);
      }
    } catch {}
    console.log(`[filter] sticker described: ${libEntry.packName}-${libEntry.name} → ${desc.slice(0, 40)}...`);
    return { desc: `[贴纸画面] ${libEntry.packName}-${libEntry.name}：${desc}`, error: null, timedOut: false, needsFallback: false };
  }
  // 云端含糊 → 32B 异步（门卫漏判兜底）
  console.log(`[filter] cloud sticker vague → 32B async`);
  return { desc: null, error: null, timedOut: false, needsFallback: true, _heavy: true };
}

// 把含 CQ 码的字符串转成 OneBot array 格式
function cqToArray(text) {
  const segments = [];
  let lastIndex = 0;
  let match;
  CQ_RE.lastIndex = 0;

  while ((match = CQ_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', data: { text: text.slice(lastIndex, match.index) } });
    }
    const cqType = match[1];
    const params = match[2];

    if (cqType === 'face') {
      const idMatch = params.match(/id=(\d+)/);
      if (idMatch) segments.push({ type: 'face', data: { id: String(idMatch[1]) } });
    } else if (cqType === 'image') {
      const fileMatch = params.match(/file=([^,\]]+)/);
      if (fileMatch) {
        let file = fileMatch[1].trim();
        // 校验本地文件存在性——正文里的 `[CQ:image,file=file:///D:/...]` 示例不是真实文件，
        // 照转 image segment 会让 LLBot 报「路径不存在」整条 send 失败被吞（2026-08-16 事故）。
        // file:/// 前缀 + 文件不存在 → 保留原始 CQ 码文本（lzt 能看到示例内容，消息不吞）；
        // base64:// / 相对路径等照转（非 file:/// 不做存在性判断，保持旧行为）。
        const localPath = file.startsWith('file:///') ? file.slice('file:///'.length) : null;
        if (localPath !== null && !fs.existsSync(localPath)) {
          segments.push({ type: 'text', data: { text: match[0] } });
        } else {
          // 保留 file:/// 前缀——LLOneBot 需要它识别绝对路径
          segments.push({ type: 'image', data: { file } });
        }
      }
    } else if (cqType === 'mface') {
      // LLOneBot 不支持发送 mface（只能收不能发）——出站遇到一律转本地贴纸图或丢弃。
      // 反查链路: pack_id:emoji_id → STICKER_INDEX 贴纸库条目 → packName-name → STICKER_ALIAS_MAP → 本地图片
      const packMatch = params.match(/pack_id=(\d+)/);
      const emojiMatch = params.match(/emoji_id=([a-f0-9]+)/i);
      const summaryMatch = params.match(/summary=([^,\]]+)/);
      const packId = packMatch ? packMatch[1] : null;
      const emojiId = emojiMatch ? emojiMatch[1] : null;
      let converted = false;
      if (packId && emojiId) {
        const libEntry = STICKER_INDEX.get(`${packId}:${emojiId}`);
        if (libEntry && libEntry.packName && libEntry.name) {
          const imgPath = STICKER_ALIAS_MAP.get(`${libEntry.packName}-${libEntry.name}`);
          if (imgPath) {
            segments.push({ type: 'image', data: { file: imgPath } });
            console.log(`[filter] outbound mface → 本地贴纸图: ${libEntry.packName}-${libEntry.name}`);
            converted = true;
          }
        }
      }
      if (!converted) {
        const summary = summaryMatch ? summaryMatch[1] : '';
        metrics.drops.mfaceUnresolvable++;
        console.log(`[filter] outbound mface 无法转本地贴纸, 已丢弃 (pack_id=${packId || '?'}, emoji_id=${emojiId || '?'}, summary=${summary.slice(0, 20)})`);
      }
    }

    lastIndex = CQ_RE.lastIndex;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', data: { text: text.slice(lastIndex) } });
  }

  return segments;
}

// 入站消息清洗：图片/贴纸/表情 → 文字描述
// 返回 { msg, tasks } — msg 是解析后的对象，tasks 带 _placeholderIndex 标记占位位置
function sanitizeInbound(raw) {
  try {
    const msg = JSON.parse(raw);
    if (msg.post_type !== 'message') return { msg, tasks: [] };
    if (!msg.message || !Array.isArray(msg.message)) return { msg, tasks: [] };

    // 触发词检测 → 本条所有媒体任务直接 32B（双保险，配合 32B 升级四触发）
    const heavyMsg = HEAVY_TRIGGER_RE.test(msg.raw_message || '');

    const converted = [];
    const tasks = [];

    // issue 07：lzt 贴纸入库后需即时可识别——发现贴纸 segment 先重载库（避免等 filter 重启）
    if (msg.message.some(s => s.type === 'market_face' || s.type === 'mface')) {
      reloadStickerLibrary();
    }

    for (const seg of msg.message) {
      if (seg.type === 'image') {
        const idx = converted.length;
        converted.push({ type: 'text', data: { text: '[照片]' } });
        tasks.push({
          type: 'image',
          _placeholderIndex: idx,
          file: seg.data?.file || '图片',
          url: seg.data?.url || '',
          _heavy: heavyMsg
        });
      } else if (seg.type === 'market_face' || seg.type === 'mface') {
        // LLOneBot 入站贴纸 type 可能是 market_face 或 mface，字段两套（emoji_package_id/emoji_id vs pack_id/id）。
        // extractStickerIds 统一兜底提取，识别 key = packId:emojiId。
        const ids = stickerUtil.extractStickerIds(seg);
        const name = ids.name || '贴纸';
        const key = `${ids.packId}:${ids.emojiId}`;
        const libEntry = STICKER_INDEX.get(key);
        if (libEntry?.description) {
          // 已有画面描述缓存 → 无需识别
          converted.push({ type: 'text', data: { text: `[贴纸画面] ${libEntry.packName}-${libEntry.name}：${libEntry.description}` } });
        } else if (libEntry) {
          // 库里有但无描述 → 需要识别
          const idx = converted.length;
          converted.push({ type: 'text', data: { text: `[贴纸:${libEntry.packName}-${libEntry.name}]` } });
          tasks.push({ type: 'sticker', _placeholderIndex: idx, seg, packId: ids.packId, emojiId: ids.emojiId, name, _heavy: heavyMsg });
        } else {
          // 未入库贴纸
          converted.push({ type: 'text', data: { text: `[贴纸:${name}]` } });
        }
      } else if (seg.type === 'face') {
        const faceId = String(seg.data?.id || '');
        const faceName = FACE_MAP.get(faceId);
        if (faceName) {
          converted.push({ type: 'text', data: { text: `[表情:${faceName}]` } });
        } else {
          converted.push(seg);
        }
      } else if (seg.type === 'video') {
        // 视频 → [视频] 占位 + 识别任务（ffmpeg 抽帧 → Qwen-VL 描述）
        const idx = converted.length;
        converted.push({ type: 'text', data: { text: '[视频]' } });
        tasks.push({
          type: 'video',
          _placeholderIndex: idx,
          file: seg.data?.file || '',
          url: seg.data?.url || '',
          _heavy: heavyMsg
        });
      } else {
        converted.push(seg);
      }
    }

    msg.message = converted;

    // 注入时间戳（unshift → 占位索引全部 +1）
    if (msg.time) {
      const tsPrefix = formatTimestamp(msg.time);
      msg.message.unshift({ type: 'text', data: { text: tsPrefix + ' ' } });
      for (const t of tasks) t._placeholderIndex++;
    }

    return { msg, tasks };
  } catch {
    try { return { msg: JSON.parse(raw), tasks: [] }; } catch { return { msg: {}, tasks: [] }; }
  }
}

// === 同步媒体识别 + FIFO 队列 ===

// Per-sender FIFO promise 链（同一 sender 的消息严格按序处理）
const senderChains = new Map();

function enqueueInbound(userId, fn) {
  const prev = senderChains.get(userId) || Promise.resolve();
  const next = prev.then(() => {
    // 检查 cc 是否还在——可能排队期间断连了
    if (!ccAlive || !cc || cc.readyState !== WebSocket.OPEN) return;
    return fn();
  }).catch(e => {
    console.error(`[filter] inbound error for ${userId}: ${e.message}`);
  });
  senderChains.set(userId, next);
  // 完成后清理（避免 Map 无限增长）
  next.finally(() => {
    if (senderChains.get(userId) === next) senderChains.delete(userId);
  });
}

// 媒体识别占位/失败提示文案（cyx 视角：与 [照片]/[视频]/[贴纸] 占位 marker 同族）
// 2026-08-15：同步拿不到描述的任务显示「识别中」占位，异步 32B 失败时补「识别失败」提示——
// 让 cyx 有话可回，而不是对着裸 [照片] 空占位发 NO_REPLY 静默。
const RECOGNIZING_HINT = {
  image: '[照片：本地识别中…]',
  sticker: '[贴纸：识别中…]',
  video: '[视频：本地识别中…]',
};
const RECOGNIZE_FAIL_HINT = {
  image: '[照片：本地识别失败，画面未解析]',
  sticker: '[贴纸：识别失败]',
  video: '[视频：本地识别失败，画面未解析]',
};

// 同步解析所有媒体任务（15s 总超时保护）
// 返回 fallbackTasks — 超时/失败的任务，需要异步兜底补发
async function resolveMediaSync(tasks, selfId, targetId) {
  const fallbackTasks = [];
  for (const task of tasks) {
    // 触发词标记的 _heavy 任务 → 不同步跑门卫/识别，直接异步 32B（主链路不受影响）
    if (task._heavy) {
      console.log(`[filter] task._heavy → async 32B directly (trigger word)`);
      task._desc = RECOGNIZING_HINT[task.type];
      fallbackTasks.push({ ...task, _desc: null });
      continue;
    }
    let result;
    if (task.type === 'image') {
      result = await recognizeImage(task, selfId);
    } else if (task.type === 'sticker') {
      result = await recognizeSticker(task);
    } else if (task.type === 'video') {
      result = await recognizeVideo(task, selfId);
    } else {
      continue;
    }

    if (result.desc) {
      task._desc = result.desc;
    }
    if (result.needsFallback) {
      // 升级重炮标记（门卫判敏感/含糊升级）必须传给异步任务，否则 async 重跑会再次门卫死循环
      // 同步拿不到描述（desc 为 null）→ 占位换成「识别中」，cyx 第一反应不是对空 [照片] 瞎猜
      if (!task._desc) task._desc = RECOGNIZING_HINT[task.type];
      fallbackTasks.push({ ...task, _desc: null, _heavy: result._heavy || task._heavy });
    }
  }
  return fallbackTasks;
}

// 异步兜底：超时的媒体任务后台继续识别，完成后补发
function startAsyncFallback(task, targetId, selfId) {
  (async () => {
    let result;
    if (task.type === 'image') {
      result = await recognizeImage(task, selfId);
    } else if (task.type === 'sticker') {
      result = await recognizeSticker(task);
    } else if (task.type === 'video') {
      result = await recognizeVideo(task, selfId);
    }
    if (result && result.desc && ccAlive && cc && cc.readyState === WebSocket.OPEN) {
      injectAsyncMessage(result.desc, targetId, selfId);
      visionLog(`inject delivered: ${result.desc.slice(0, 40).replace(/\n/g, ' ')}`);
      console.log(`[filter] async fallback delivered: ${result.desc.slice(0, 40)}...`);
    } else {
      visionLog(`inject SKIPPED | desc=${!!result?.desc} ccAlive=${ccAlive} ccOpen=${cc ? cc.readyState === WebSocket.OPEN : false}${result?.error ? ' err=' + result.error : ''}`);
      // 2026-08-15：识别失败兜底——注入「识别失败」提示（lzt uid），让 cyx 回"没看清/再发一次"
      // 而不是静默 NO_REPLY。敏感内容仍零出门（这里绝不落云端，只发本地失败提示）。
      if (ccAlive && cc && cc.readyState === WebSocket.OPEN) {
        const failHint = RECOGNIZE_FAIL_HINT[task.type] || '[图片：识别失败]';
        injectAsyncMessage(failHint, targetId, selfId);
        visionLog(`inject FAILED-fallback: ${failHint}`);
        console.log(`[filter] async recognition failed → fallback hint injected (${task.type})`);
      }
    }
  })();
}

// === 消息过滤与转换（出站方向：cc-connect → QQ）===
// 切片 12 Bug A 修复：从出站帧提取 action 类型，仅用于判定"是否真实消息出站"。
// 非法 JSON / 无 action 返回 null（不是消息）。
function safeParseAction(raw) {
  try {
    const m = JSON.parse(raw.toString());
    return m && typeof m.action === 'string' ? m.action : null;
  } catch {
    return null;
  }
}

function processOutbound(raw, cc) {
  try {
    const msg = JSON.parse(raw.toString());
    if (msg.action === 'send_private_msg' || msg.action === 'send_group_msg') {
      // user_id=0 出站：cyx 回复系统消息。送达确认/报时 → 丢弃；physio 注入的回复 → 改写目标送达主人
      if (msg.params?.user_id === 0 || msg.params?.user_id === '0') {
        if (pendingInject && pendingInject.active) {
          // 切片 10：cyx 回应了 [💌 身体信号] 注入 → 提取文本 + 改写目标为主人 QQ，继续走正常管道送达
          const replyText = extractText(msg.params.message);
          // ⚠️ cyx 对注入的回复常拆成两条出站：第一条是 💭 开头的分析段（思考泄露），
          // 第二条才是真正的关怀段。分析段不是真回复——不 resolve、不改写，
          // 保持 pendingInject 等待关怀段，本条直接 ack+丢弃（落原 user_id:0 drop）。
          const isAnalysisSeg = BAD_PREFIXES.some((p) => replyText.trim().startsWith(p));
          if (isAnalysisSeg) {
            console.log(`[filter] inject analysis seg (waiting care text): ${replyText.slice(0, 40)}`);
            cc.send(JSON.stringify({
              status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
            }));
            return null;
          }
          const { targetUser, resolve, timer } = pendingInject;
          pendingInject = null;
          clearTimeout(timer);
          msg.params.user_id = targetUser;
          // 归一化 message 为纯字符串（后续管线只接受 string，数组会 throw）：
          // cleanCareText 再剥离关怀段前面的英文分析前缀（如 "Seventh test trigger.\n\n老公，快睡吧"）。
          msg.params.message = cleanCareText(replyText);
          // 2026-09-19：整条都是英文分析段（无关怀文本）→ 不投递。原先 cleanCareText 对单行输入直接
          // 原样返回，会把 "Seventh test trigger." 这种分析段当成关怀文本发给主人。
          if (!msg.params.message) {
            markDrop('inject-analysis-only');
            console.log('[filter] inject reply 全是英文分析段，无关怀文本 → 不投递');
            cc.send(JSON.stringify({
              status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
            }));
            try { resolve({ status: 'failed', reason: 'analysis_only' }); } catch {}
            return null;
          }
          console.log(`[filter] physio inject reply → ko'i(${targetUser}): ${String(msg.params.message).slice(0, 40)}`);
          metrics.inject.realtime++;
          try { resolve({ status: 'delivered', via: 'realtime', text: msg.params.message }); } catch {}
          // 继续正常出站管道（贴纸/CQ 转换等，见下方）
        } else {
          metrics.drops.userId0++;
          console.log('[filter] dropped: user_id=0 (reply to system message)');
          cc.send(JSON.stringify({
            status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
          }));
          return null;
        }
      }
      // 2026-09-19 机器文本闸门①：NO_REPLY 哨兵兜底剥离。cc-connect 契约写明尾部标记由它剥掉再投递
      // （agent-prompts/cc-connect-system-*.md），实测没剥干净（23:17 一条长正文 + 尾部标记原样发到 lzt）。
      // 剥完什么也不剩 → 整条只有哨兵，按契约不投递；剥完还有正文 → 正文照发（**不整条丢**，那会丢真消息）。
      const noreply = stripNoReplyFromMessage(msg.params?.message);
      if (noreply.empty) {
        markDrop('NO_REPLY');
        console.log('[filter] dropped: NO_REPLY 哨兵（无正文）');
        cc.send(JSON.stringify({
          status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
        }));
        return null;
      }
      msg.params.message = noreply.message;

      const text = msg.params.message || '';
      const textStr = typeof text === 'string' ? text : JSON.stringify(text);
      const dropPrefix = DROP_PREFIXES.find(p => textStr.startsWith(p));
      if (dropPrefix) {
        markDrop(dropPrefix);
        console.log(`[filter] dropped prefix: ${textStr.slice(0, 40)}...`);
        cc.send(JSON.stringify({
          status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
        }));
        return null;
      }
      if (BAD_CONTENT.some(re => re.test(textStr))) {
        metrics.drops.internalContent++;
        console.log(`[filter] dropped internal content: ${textStr.slice(0, 60)}...`);
        cc.send(JSON.stringify({
          status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
        }));
        return null;
      }
      // 2026-09-19 机器文本闸门②：API 报错体 / 英文施工旁白。
      // ⚠️ 判据喂的是**抽出来的正文**（messageTextOf），不是 textStr——textStr 是 JSON 序列化形态，
      //    纯图片段 `[{"type":"image",…}]` 会被当成"一长串英文词"误杀。判据细节见 sanitize.js。
      // 这批机器文本同时也会被 watch.js 写进对话日志当"cyx 出站"（= distill 原料），
      // 在这里丢掉就进不了 LLBot 日志，QQ 与记忆两头都堵住。
      const plainText = messageTextOf(msg.params.message);
      if (isMachineOutbound(plainText)) {
        markDrop('machine-text');
        console.log(`[filter] dropped machine text: ${plainText.replace(/\n/g, ' ').slice(0, 60)}...`);
        cc.send(JSON.stringify({
          status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
        }));
        return null;
      }
      // 清洗状态栏/动作括号/工具 JSON：抽到 sanitize.js（可独立测试）。硬规则——状态栏 + 工具 JSON
      // 异常路径也剥（TOOL_JSON_RE 加入净化链）；💭 思考链放行；sanitize 字符串处理异常向上抛，
      // 由本函数外层 catch fail-closed 丢弃（P0 #3：宁可丢也不裸奔）。处理 string 与 array（逐 text 段剥 + 空段移除）。
      // 亲密模式（isIntimateMode）下 preserveBrackets=true → 保留「（）」动作，状态栏/工具 JSON 仍剥。
      msg.params.message = sanitizeOutboundMessage(text, { preserveBrackets: isIntimateMode() });

      // Unicode emoji → CQ face 安全网（模型经常忽略 CQ 码规则，输出 Unicode emoji）
      if (typeof msg.params.message === 'string' && msg.params.message.length > 0) {
        msg.params.message = convertUnicodeEmoji(msg.params.message);
        // [表情:名称] → [CQ:face,id=N] 兜底（模型偶尔用入站描述格式说出站表情）
        msg.params.message = convertExpressionNames(msg.params.message);
      }

      // 贴纸处理：收集 image file 路径（别名 + 自然语言），直接从文本中移除标记
      let stickerImages = [];
      if (typeof msg.params.message === 'string') {
        // 别名：[贴纸:猫恋-晚安] → 收集路径，移除标记
        STICKER_ALIAS_RE.lastIndex = 0;
        msg.params.message = msg.params.message.replace(STICKER_ALIAS_RE, (match, alias) => {
          const imgPath = STICKER_ALIAS_MAP.get(alias);
          if (imgPath) {
            stickerImages.push(imgPath);
            console.log(`[filter] sticker alias: ${alias} → image`);
            return ''; // 移除标记文字
          }
          console.log(`[filter] sticker alias not found: ${alias}`);
          return match;
        });

        // 自然语言安全网（只在没有别名命中时触发）
        if (stickerImages.length === 0) {
          const nlImages = matchStickerNL(msg.params.message);
          if (nlImages.length > 0) {
            stickerImages.push(...nlImages);
            console.log(`[filter] NL sticker matched: ${nlImages.length} sticker(s)`);
          }
        }
      }

      const finalText = typeof msg.params.message === 'string' ? msg.params.message : '';
      if (finalText && CQ_RE.test(finalText)) {
        msg.params.message = cqToArray(finalText);
      }

      // 直接注入贴纸 image segment（绕过 CQ_RE 的括号解析问题）
      if (stickerImages.length > 0) {
        if (!Array.isArray(msg.params.message)) {
          msg.params.message = [{ type: 'text', data: { text: msg.params.message || '' } }];
        }
        // 去重：cqToArray 里 mface→image 可能已注入同一张图，避免同一贴纸发两次
        const existingFiles = new Set(
          msg.params.message.filter(s => s.type === 'image' && s.data.file).map(s => s.data.file)
        );
        for (const img of stickerImages) {
          if (existingFiles.has(img)) {
            console.log(`[filter] 贴纸去重跳过: ${img}`);
            continue;
          }
          msg.params.message.push({ type: 'image', data: { file: img } });
          existingFiles.add(img);
        }
      }
    }
    return JSON.stringify(msg);
  } catch (e) {
    // 评价书 P0 #3：fail-open → fail-closed。出站消息构造（CQ 编码/贴纸注入等）抛异常时，
    // 绝不返回 raw 原文裸奔——工具调用/状态栏/内部内容会漏到 QQ。宁可丢这一条也不泄露。
    metrics.drops.encodeError++;
    pushOutboundEvent('error', 'encode_failed'); // CQ 编码/贴纸构造异常 → 编码失败跳
    console.error(`[filter] 出站构造异常，fail-closed 丢弃: ${e?.message || e}`);
    return null;
  }
}

// === 主逻辑 ===
const wss = new WebSocketServer({ port: LISTEN, host: '127.0.0.1' });
console.log(`[filter] listening on :${LISTEN} → ${UPSTREAM}`);

let ll = null;              // 上游连接（LLOneBot）—— 持久化，不随 cc-connect 断开
let cc = null;              // 下游连接（cc-connect）
let ccAlive = false;
let llReconnectAttempts = 0;
let llReconnectTimer = null;
const outboundQueue = [];   // cc-connect → QQ 等待队列（LLOneBot 断线时缓存）
const inboundQueue = [];    // QQ → cc-connect 等待队列（cc-connect 断线时缓存）
const recentInbound = [];   // 最近 5 条已转发消息（cc-connect 在线但 Claude Code 卡死后重连时回放）
const MAX_QUEUE = 200;      // 防止内存泄漏
const MAX_RECENT = 5;

// === 调试镜像（:3004）—— shelter-gateway 被动监听 cyx 发出的真实回复 ===
const MIRROR_PORT = Number(process.env.FILTER_MIRROR_PORT) || ports.mirror;
let mirror = null;
const mirrorWss = new WebSocketServer({ port: MIRROR_PORT, host: '127.0.0.1' });
mirrorWss.on('connection', (ws) => {
  console.log(`[filter] mirror client connected on :${MIRROR_PORT}`);
  mirror = ws;
  ws.on('close', () => {
    console.log('[filter] mirror client disconnected');
    mirror = null;
  });
  ws.on('error', () => { mirror = null; });
});
console.log(`[filter] mirror on :${MIRROR_PORT} (cyx outbound broadcast)`);

// === 切片 10：主动注入端点（:3003）— core → filter.js → 驱动 cyx 回应 → 改写送达主人 ===
function readJsonBody(req) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

// 从 cyx 回复中提取纯文本（string / OneBot array 拼 text 段）
function extractText(message) {
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) {
    return message
      .filter((s) => s && s.type === 'text' && s.data && typeof s.data.text === 'string')
      .map((s) => s.data.text)
      .join('');
  }
  return '';
}

// 剥离 cyx 关怀回复前面的英文分析前缀。deepseek 会把思考/复述写进出站文本，
// 如 "Seventh test trigger. Continuing with a fresh short line.\n\n老公，都十一点了，快睡吧"。
// 规则：从末尾向前收集含中文的行（关怀段，可含 [CQ:...] 码），遇到纯 ASCII 分析行即停；
// 状态栏行（*model · out ... ctx P%）直接剥掉（· 不在纯 ASCII 范围会骗过分析判定）；
// 全是英文/单行 → 原样返回（不误伤正常回复）。
const STATUSLINE_LINE = /^\*{1,2}[^\n]*(?:·|out|ctx|cw|cr|hash)[^\n]*$/i;
function cleanCareText(raw) {
  if (!raw || typeof raw !== 'string') return raw;
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length <= 1) {
    // 2026-09-19 补：单行也要判。原来这里直接 `return raw`，于是"整条就是一个英文分析段"
    // （如 "Seventh test trigger."）被当成关怀文本原样发给主人。单行纯 ASCII 且含字母 = 分析段
    // → 返回空串，由调用方（注入支路）丢弃不投递。单行中文照旧放行。
    const only = lines[0] || '';
    return (/^[\x20-\x7E\s]*$/.test(only) && /[A-Za-z]/.test(only)) ? '' : raw;
  }
  const care = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (STATUSLINE_LINE.test(lines[i])) continue; // 状态栏直接剥掉
    const isAnalysis = /^[\x20-\x7E\s]+$/.test(lines[i]); // 纯 ASCII → 英文分析
    if (isAnalysis && care.length > 0) break;
    if (!isAnalysis) care.unshift(lines[i]);
  }
  return care.length > 0 ? care.join('\n') : raw;
}

// 直接给目标用户发送文本（走 ll → LLOneBot；ll 断线 → 缓存 outboundQueue 等重连回放）
// M4.3.2 audit：返回真实送达回执——delivered = LLBot 回执 message_id 非 0 / attempt = 已发但回执超时 / error = 断线缓存
let echoSeq = 0;
const pendingEchoes = new Map(); // echo -> { resolve, timer }
const ECHO_TIMEOUT_MS = Number(process.env.FILTER_ECHO_TIMEOUT_MS) || 5000; // 等 LLBot 回执的窗口（正常毫秒级返回；E2E 压小测 no_ack）

function deliverToUser(text, userId) {
  return new Promise((resolve) => {
    const msgObj = { action: 'send_private_msg', params: { user_id: userId, message: text } };
    if (ll && ll.readyState === WebSocket.OPEN) {
      const echo = `f${++echoSeq}_${Date.now()}`;
      msgObj.echo = echo;
      pendingEchoes.set(echo, {
        resolve,
        timer: setTimeout(() => {
          pendingEchoes.delete(echo);
          metrics.outbound.errors++; // 与环一致（累计 与 事件 同源，2026-08-16）
          pushOutboundEvent('error', 'no_ack'); // 已发出但回执超时 → 归 no_ack 跳
          resolve({ status: 'attempt', phase: 'attempt' });
        }, ECHO_TIMEOUT_MS),
      });
      metrics.outbound.attempts++;
      pushOutboundEvent('attempt', 'ok');
      ll.send(JSON.stringify(msgObj));
    } else {
      if (outboundQueue.length < MAX_QUEUE) outboundQueue.push(JSON.stringify(msgObj));
      markQueueDepth('outboundDepthHighWater', outboundQueue.length);
      metrics.outbound.errors++;
      pushOutboundEvent('error', 'upstream_offline'); // 上游 LLBot 不在线 → 进队列缓存
      resolve({ status: 'error', phase: 'error' });
    }
  });
}

// 注入 user_id:0 prompt 并等待 cyx 回复；超时 → failed:timeout（pending 已清，迟到回复走原 drop，无双送）
function injectAndWaitReply(scene, prompt, targetUser) {
  return new Promise((resolve) => {
    pendingInject = {
      active: true,
      targetUser,
      resolve,
      timer: setTimeout(() => {
        if (!pendingInject) return;
        console.log(`[filter] inject ${scene}: cyx 回复超时 (${INJECT_REPLY_TIMEOUT_MS}ms)`);
        pendingInject = null;
        resolve({ status: 'failed', reason: 'timeout', scene });
      }, INJECT_REPLY_TIMEOUT_MS),
    };
    injectAsyncMessage(prompt); // 复用 :474 注入模板（user_id:0 系统消息）
  });
}

async function handleInject(body) {
  const { scene, prompt, targetUser = KOI_QQ, safety = false } = body;
  if (pendingInject && pendingInject.active) { metrics.inject.suppressed++; return { status: 'suppressed', reason: 'busy', scene }; }
  if (!safety && isConversationActive()) { metrics.inject.suppressed++; return { status: 'suppressed', reason: 'conversation_active', scene }; }
  if (!ccAlive || !cc || cc.readyState !== WebSocket.OPEN) {
    console.log('[filter] inject: cyx 不可达（cc-connect 离线）');
    return { status: 'failed', reason: 'no_cyx', scene };
  }
  if (!prompt) return { status: 'failed', reason: 'no_prompt', scene };
  return injectAndWaitReply(scene, prompt, targetUser);
}

async function handleSend(body) {
  const { text, safety = false } = body;
  if (!text) return { status: 'failed', reason: 'no_text' };
  if (!safety && isConversationActive()) return { status: 'suppressed', reason: 'conversation_active' };
  metrics.inject.library++;
  const result = await deliverToUser(text, KOI_QQ);
  console.log(`[filter] /send ${result.status}${safety ? ' (safety)' : ''}: ${String(text).slice(0, 40)}`);
  return result; // {status:'delivered'|'attempt'|'error', phase, messageId?}
}

// === 卡死恢复回投（watch.js → POST /replay）：把 lzt 未收到回复的消息重新作为真实入站投给 cyx ===
// 背景：watch.js 卡死恢复杀 claude+cc-connect 后重启，filter 的 recentInbound 在第一次回放时已被 splice 清空，
// 新会话连上时 totalPending=0 → 不回放 → 未回复消息丢失（cyx 只收到 ⏰ 帧 → NO_REPLY）。2026-08-10 修复。
function buildUserMessage(text, userId) {
  // ⚠️ user_id/self_id/message_id 必须与真实 OneBot 消息一样是 number——
  // cc-connect 按 typeof user_id === 'number' 判断真实用户消息，字符串会被当系统消息路由进 default 会话
  // → 回复归 user_id:0 → filter 丢弃，lzt 收不到。2026-08-10 修复（根因：卡死恢复回投进了系统会话）。
  const uid = Number(userId);
  return {
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    user_id: uid,
    sender: { user_id: uid, nickname: 'lzt', sex: 'male', age: 18 },
    message: [{ type: 'text', data: { text } }],
    raw_message: text,
    time: Math.floor(Date.now() / 1000),
    self_id: Number(qq.cyx),
    message_id: Date.now() + Math.floor(Math.random() * 1e6), // 数字唯一，防 cc-connect 去重
  };
}
function deliverReplay(rep) {
  if (!ccAlive || !cc || cc.readyState !== WebSocket.OPEN) return { status: 'failed', reason: 'no_cyx' };
  cc.send(JSON.stringify(buildUserMessage(rep.text, rep.userId)));
  noteActivity(); // 回投的是 lzt 真实消息 → 计对话活跃
  console.log(`[filter] /replay delivered to cyx: ${String(rep.text).slice(0, 40)}`);
  return { status: 'delivered' };
}
function handleReplay(body) {
  const { text, userId = KOI_QQ } = body;
  if (!text) return { status: 'failed', reason: 'no_text' };
  const rep = { text: String(text), userId: String(userId) };
  const res = deliverReplay(rep);
  if (res.status === 'failed') {
    pendingReplay = rep; // cc 未连 → 缓存，等 cc-connect 重连后投递
    console.log('[filter] /replay queued (cc-connect down, will deliver on reconnect)');
    return { status: 'queued', reason: 'no_cyx' };
  }
  return res;
}

const injectServer = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'POST' && url.pathname === '/inject') {
      res.end(JSON.stringify(await handleInject(await readJsonBody(req))));
    } else if (req.method === 'POST' && url.pathname === '/send') {
      res.end(JSON.stringify(await handleSend(await readJsonBody(req))));
    } else if (req.method === 'POST' && url.pathname === '/replay') {
      res.end(JSON.stringify(handleReplay(await readJsonBody(req))));
    } else if (req.method === 'GET' && url.pathname === '/metrics') {
      res.end(JSON.stringify({
        uptimeMs: Date.now() - metrics.startMs,
        drops: metrics.drops,
        queue: {
          outboundDepth: outboundQueue.length,
          inboundDepth: inboundQueue.length,
          outboundDepthHighWater: metrics.queue.outboundDepthHighWater,
          inboundDepthHighWater: metrics.queue.inboundDepthHighWater,
        },
        outbound: metrics.outbound,
        outboundEvents,
        inject: metrics.inject,
      }));
    } else if (req.method === 'GET' && url.pathname === '/inject/health') {
      res.end(JSON.stringify({
        ccAlive,
        llAlive: !!(ll && ll.readyState === WebSocket.OPEN),
        active: isConversationActive(),
        // 12（F）诊断：暴露对话活跃判定内部状态，定位"聊天中不插播"误抑制
        lastActivityAt,
        lastActivityAgeMs: Date.now() - lastActivityAt,
        activeWindowMs: ACTIVE_WINDOW_MS,
        // M4.3：顺带带 metrics 摘要（outbound 三态 + inject 三通道 + 丢弃总量），供 core 健康轮询顺带观测
        metrics: {
          outbound: metrics.outbound,
          inject: metrics.inject,
          dropsTotal: Object.values(metrics.drops.byRule).reduce((a, b) => a + b, 0)
            + metrics.drops.userId0 + metrics.drops.internalContent + metrics.drops.mfaceUnresolvable
            + metrics.drops.encodeError,
        },
      }));
    } else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    }
  } catch (e) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: 'internal_error', message: e.message }));
  }
});
injectServer.listen(INJECT_PORT, '127.0.0.1', () => console.log(`[filter] inject http on 127.0.0.1:${INJECT_PORT}`));

// === 上游连接管理（filter.js → LLOneBot :3001）===
function connectUpstream() {
  const ws = new WebSocket(UPSTREAM);

  ws.on('open', () => {
    console.log('[filter] connected to LLOneBot');
    llReconnectAttempts = 0;
    // 回放出站队列
    const batch = outboundQueue.splice(0);
    if (batch.length > 0) console.log(`[filter] replaying ${batch.length} outbound messages`);
    for (const d of batch) {
      if (ws.readyState === WebSocket.OPEN) ws.send(d);
    }
  });

  ws.on('message', (data) => {
    const raw = data.toString();
    // 时间戳日志：每条入站消息
    try {
      const ts = new Date().toISOString();
      const msg = JSON.parse(raw);
      if (msg.post_type === 'message') {
        noteActivity(); // 切片 10：真实入站（ko'i 发来）→ 对话活跃
        const preview = (typeof msg.raw_message === 'string' ? msg.raw_message : JSON.stringify(msg.message || '')).slice(0, 60);
        console.log(`[filter] → cc-connect [${ts}] ${preview}`);
      }
    } catch {}

    // M4.3.2 audit：LLBot 动作回执（send_private_msg 送达确认）→ 出站三态计数 + 解 pending echo
    // 外层同时接受 status==='failed'：失败回执实测是 {status:'failed',retcode:1200,data:null}（无 message_id），
    // 只按 message_id 判型会把失败吞掉（pendingEchoes 干等 5s 记 no_ack）；成功判定见 isReceiptDelivered。
    try {
      const m = JSON.parse(raw);
      if (m && typeof m.retcode === 'number' && (m.status === 'failed' || (m.data && typeof m.data.message_id === 'number'))) {
        if (isReceiptDelivered(m)) { metrics.outbound.delivered++; pushOutboundEvent('delivered', 'ok'); }
        else { metrics.outbound.errors++; pushOutboundEvent('error', 'send_failed'); } // retcode≠0 或 message_id 非有效
        if (m.echo && pendingEchoes.has(m.echo)) {
          const p = pendingEchoes.get(m.echo);
          pendingEchoes.delete(m.echo);
          clearTimeout(p.timer);
          p.resolve(isReceiptDelivered(m)
            ? { status: 'delivered', phase: 'delivered', messageId: m.data.message_id }
            : { status: 'error', phase: 'error', retcode: m.retcode });
        }
      }
    } catch {}

    if (ccAlive && cc && cc.readyState === WebSocket.OPEN) {
      const { msg, tasks } = sanitizeInbound(raw);
      if (msg.post_type !== 'message') {
        cc.send(JSON.stringify(msg));
        return;
      }
      const userId = String(msg.sender?.user_id || msg.user_id || '0');

      // 亲密场景检测：lzt 入站命中亲密词（raw_message 含「（）」动作原文）→ 刷新亲密模式时间戳，
      // 使本条入站对应的 cyx 出站保留「（）」动作（感受+动作+话 约定恢复）。
      if (detectIntimate(msg.raw_message)) noteIntimate();

      enqueueInbound(userId, async () => {
        // 1. 同步识别媒体（阻塞管道，每条消息最多等 15s）
        let fallbackTasks = [];
        if (tasks.length > 0) {
          const selfId = msg.self_id || qq.cyx;
          const targetId = userId;
          fallbackTasks = await resolveMediaSync(tasks, selfId, targetId);

          // 用识别结果更新消息 segment
          for (const task of tasks) {
            if (task._desc && task._placeholderIndex != null) {
              msg.message[task._placeholderIndex] = { type: 'text', data: { text: task._desc } };
              console.log(`[filter] sync recognized: ${task._desc.slice(0, 40)}...`);
            }
          }
        }

        // 2. 转发消息给 cc-connect
        if (!ccAlive || !cc || cc.readyState !== WebSocket.OPEN) return;
        const json = JSON.stringify(msg);
        cc.send(json);

        // 3. 记录最近消息（供 Claude Code 卡死重连时回放）
        try {
          recentInbound.push(json);
          if (recentInbound.length > MAX_RECENT) recentInbound.shift();
        } catch {}

        // 4. 异步兜底：超时/失败的任务后台继续 + 补发
        if (fallbackTasks.length > 0) {
          const selfId = msg.self_id || qq.cyx;
          for (const ft of fallbackTasks) {
            startAsyncFallback(ft, userId, selfId);
          }
          console.log(`[filter] ${fallbackTasks.length} fallback task(s) started`);
        }
      });
    } else {
      // cc-connect 不在线 → 缓存入站消息
      if (inboundQueue.length < MAX_QUEUE) {
        inboundQueue.push(raw);
        markQueueDepth('inboundDepthHighWater', inboundQueue.length);
        if (inboundQueue.length === 1) {
          console.log('[filter] cc-connect down, buffering inbound messages...');
        }
      }
    }
  });

  ws.on('error', (e) => {
    console.error('[filter] upstream error:', e.message);
  });

  ws.on('close', () => {
    console.log('[filter] upstream closed');
    const delay = RECONNECT_DELAYS[Math.min(llReconnectAttempts, RECONNECT_DELAYS.length - 1)];
    console.log(`[filter] reconnecting in ${delay}s (attempt ${llReconnectAttempts + 1})...`);
    llReconnectTimer = setTimeout(() => {
      llReconnectAttempts++;
      ll = connectUpstream();
    }, delay * 1000);
  });

  return ws;
}

// 初始化上游连接
ll = connectUpstream();

// === 下游连接管理（cc-connect → filter.js :3002）===
wss.on('connection', (newCC) => {
  console.log('[filter] cc-connect connected');
  cc = newCC;
  ccAlive = true;

  // 延迟回放：inboundQueue（cc-connect 断线时缓存）+ recentInbound（cc-connect 在线但 Claude 卡死时转发过）
  const replayMessages = () => {
    const queued = inboundQueue.splice(0);
    const recent = recentInbound.splice(0);
    // 用 raw JSON 内容去重（同一消息不会回放两次）
    const seen = new Set();
    const batch = [];
    for (const raw of [...recent, ...queued]) {
      const key = raw.slice(0, 200); // 用前 200 字符做去重指纹
      if (!seen.has(key)) { seen.add(key); batch.push(raw); }
    }
    if (batch.length === 0) return;
    console.log(`[filter] replaying ${batch.length} messages (${recent.length} recent + ${queued.length} queued, deduped)`);
    for (const raw of batch) {
      if (cc && cc.readyState === WebSocket.OPEN) {
        cc.send(JSON.stringify(sanitizeInbound(raw).msg));
      }
    }
  };

  const totalPending = inboundQueue.length + recentInbound.length;
  const replayDelay = 15000; // 15 秒——cc-connect 登录(2s) + Claude Code启动(3s) + 读画像卡/skill(10s)
  setTimeout(() => {
    if (!ccAlive || !cc || cc.readyState !== WebSocket.OPEN) {
      console.log('[filter] cc-connect gone, keeping messages in buffer');
      return;
    }
    sendTimeUpdate(); // 启动时注入当前时间
    if (totalPending > 0) replayMessages();
    // 卡死恢复回投：watch.js 在 cc 未连时 POST /replay → 缓存到 pendingReplay，重连后这里补投
    if (pendingReplay) {
      const rep = pendingReplay; pendingReplay = null;
      const r = deliverReplay(rep);
      if (r.status === 'failed') pendingReplay = rep; // 仍不可达 → 保留，等下次重连
    }
  }, replayDelay);

  // 定时报时（30 分钟一次）
  timeUpdateTimer = setInterval(sendTimeUpdate, TIME_UPDATE_INTERVAL);

  cc.on('message', (data) => {
    // 时间戳日志：cc-connect 回复
    try {
      const ts = new Date().toISOString();
      console.log(`[filter] ← cc-connect [${ts}] len=${data.toString().length}`);
    } catch {}
    const processed = processOutbound(data, cc);
    if (processed === null) return; // 被过滤掉了
    // 切片 12 Bug A 修复：只有真实消息出站（send_private_msg/send_group_msg）才算对话活跃。
    // cc-connect 重启后推的 get_login_info 探测/心跳/系统帧回应等非 send 帧会 fall-through 返回非 null，
    // 原先一律 noteActivity() → lastActivityAt 刷新 → 15min 假活跃 → 期间 realtime 注入全被 conversation_active 抑制。
    // 非消息帧仍原样转发给 LLBot（query/set 等 API 不能丢），只是不计入活跃。
    const outAction = safeParseAction(data);
    if (outAction === 'send_private_msg' || outAction === 'send_group_msg') {
      noteActivity(); // 切片 10：真实出站（cyx 回复/主动关怀送达）→ 对话活跃
    }
    if (ll && ll.readyState === WebSocket.OPEN) {
      ll.send(processed);
      if (outAction === 'send_private_msg' || outAction === 'send_group_msg') { metrics.outbound.attempts++; pushOutboundEvent('attempt', 'ok'); }
    } else {
      if (outboundQueue.length < MAX_QUEUE) {
        outboundQueue.push(processed);
        if (outAction === 'send_private_msg' || outAction === 'send_group_msg') { metrics.outbound.errors++; pushOutboundEvent('error', 'upstream_offline'); }
      }
      markQueueDepth('outboundDepthHighWater', outboundQueue.length);
    }
    // Mirror to shelter-gateway (non-blocking, best-effort)
    if (mirror && mirror.readyState === WebSocket.OPEN) {
      try { mirror.send(processed); } catch {}
    }

    // Echo back to cc-connect: 告诉 cyx 回复已发送 + 时间戳
    if (cc && cc.readyState === WebSocket.OPEN) {
      try {
        const outMsg = JSON.parse(data.toString());
        if (outMsg.action === 'send_private_msg') {
          const echoText = `[✔ ${formatTimestamp(Date.now() / 1000)}] 你回复了 lzt`;
          const echoMsg = JSON.stringify({
            post_type: 'message',
            message_type: 'private',
            sub_type: 'friend',
            user_id: 0,
            sender: { user_id: 0, nickname: '系统' },
            message: [{ type: 'text', data: { text: echoText } }],
            raw_message: echoText,
            time: Math.floor(Date.now() / 1000),
            self_id: outMsg.params?.self_id || qq.cyx
          });
          cc.send(echoMsg);
        }
      } catch { /* best-effort */ }
    }
  });

  cc.on('close', () => {
    console.log('[filter] cc-connect disconnected (upstream stays alive, buffering inbound)');
    ccAlive = false;
    cc = null;
    if (timeUpdateTimer) { clearInterval(timeUpdateTimer); timeUpdateTimer = null; }
    // 不关 ll——让上游保持连接，消息缓存到 inboundQueue
  });

  cc.on('error', (e) => {
    console.error('[filter] cc-connect error:', e.message);
    ccAlive = false;
    cc = null;
    if (timeUpdateTimer) { clearInterval(timeUpdateTimer); timeUpdateTimer = null; }
  });
});

console.log('[filter] proxy ready — upstream persistent, inbound buffering enabled');
