// 思考过滤器 — 坐在 cc-connect 和 LLOneBot 之间
// cc-connect → :3002 → :3001 → LLOneBot → QQ
const { WebSocket, WebSocketServer } = require('ws');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const stickerUtil = require('./sticker-util');

// PID 文件（供 start.bat 精准杀进程，不伤及其他 node 进程）
const PID_FILE = path.join(__dirname, 'filter.pid');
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

const UPSTREAM = 'ws://127.0.0.1:3001';
const LISTEN = 3002;
const RECONNECT_DELAYS = [1, 2, 4, 8, 16, 30]; // seconds, exponential backoff

const BAD_PREFIXES = ['💭', '🔧', '🧾', '⚠️', '---', '📬', '⏰', '⏳'];
// 禁止泄露到 QQ 的内容模式（日志/笔记/PowerShell命令/内部路径）
const BAD_CONTENT = [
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
const BRACKET_RE = /（[^）]*）/g;
const FOOTER_RE = /\n\n\*[^*]+\*$/m;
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
    self_id: '3981196346'
  });
  try { cc.send(msg); } catch {}
}

// === 照片 & 贴纸识别（Qwen-VL） ===

// 通过 OneBot HTTP API 获取图片 base64
function getImageFromOneBot(fileId, selfId) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ file: fileId, self_id: selfId || '3981196346' });
    const req = http.request({
      hostname: '127.0.0.1', port: 3001, path: '/get_image',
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

// Qwen-VL 图片识别
async function describeImage(base64DataUrl, prompt) {
  if (!CONFIG.dashscopeApiKey) throw new Error('no dashscope api key');
  const body = JSON.stringify({
    model: 'qwen-vl-plus',
    messages: [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: base64DataUrl } },
      { type: 'text', text: prompt || `分析图片，输出结构化视觉报告。只报告客观事实，不做推断、评价、情绪判断。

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
- 坐标归一化0.0-1.0，精度0.01
- 先人物后物体区域，没人的图跳过人物段
- 区域按视觉连续体划分，非固定网格
- 无文字不写文字行，无手势不写手势行
- 输出长度自适应：简单图约300字，复杂图不超过800字` }
    ]}],
    max_tokens: 1200
  });
  const url = new URL(CONFIG.dashscopeBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1');
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      hostname: url.hostname, port: url.port, path: url.pathname + '/chat/completions',
      method: 'POST', timeout: 30000,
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
          const text = result.choices?.[0]?.message?.content || '';
          resolve(text);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('vision timeout')); });
    req.write(body);
    req.end();
  });
}

// 注入异步系统消息到 cc-connect（照片识别/贴纸识别补发）
function injectAsyncMessage(text, targetId, selfId) {
  if (!cc || cc.readyState !== WebSocket.OPEN) return;
  try {
    const msg = JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      sub_type: 'friend',
      user_id: 0,
      sender: { user_id: 0, nickname: '系统' },
      message: [{ type: 'text', data: { text } }],
      raw_message: text,
      time: Math.floor(Date.now() / 1000),
      self_id: selfId || '3981196346'
    });
    cc.send(msg);
  } catch (e) { /* best-effort */ }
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
  if (fetchResult.timedOut || fetchResult.error) {
    return { desc: null, error: fetchResult.error, timedOut: fetchResult.timedOut, needsFallback: true };
  }
  const visionResult = await withTimeout(
    describeImage(fetchResult.result.dataUrl),
    20000 // 坐标结构文本更长，给更多时间
  );
  if (visionResult.timedOut || visionResult.error) {
    return { desc: null, error: visionResult.error, timedOut: visionResult.timedOut, needsFallback: true };
  }
  const desc = visionResult.result;
  if (desc) {
    const ts = formatTimeShort(new Date());
    return { desc: `[照片 ${ts}]\n${desc}`, error: null, timedOut: false, needsFallback: false };
  }
  return { desc: null, error: 'empty description', timedOut: false, needsFallback: true };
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

  const result = await withTimeout(
    describeImage(dataUrl, '用一两句简短的话描述这张贴纸的图案内容'),
    15000
  );
  if (result.timedOut || result.error) {
    return { desc: null, error: result.error, timedOut: result.timedOut, needsFallback: true };
  }
  const desc = result.result;
  if (desc) {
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
  return { desc: null, error: 'empty description', timedOut: false, needsFallback: true };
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
        // 保留 file:/// 前缀——LLOneBot 需要它识别绝对路径
        segments.push({ type: 'image', data: { file } });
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
          url: seg.data?.url || ''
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
          tasks.push({ type: 'sticker', _placeholderIndex: idx, seg, packId: ids.packId, emojiId: ids.emojiId, name });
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

// 同步解析所有媒体任务（15s 总超时保护）
// 返回 fallbackTasks — 超时/失败的任务，需要异步兜底补发
async function resolveMediaSync(tasks, selfId, targetId) {
  const fallbackTasks = [];
  for (const task of tasks) {
    let result;
    if (task.type === 'image') {
      result = await recognizeImage(task, selfId);
    } else if (task.type === 'sticker') {
      result = await recognizeSticker(task);
    } else {
      continue;
    }

    if (result.desc) {
      task._desc = result.desc;
    }
    if (result.needsFallback) {
      fallbackTasks.push({ ...task, _desc: null });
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
    }
    if (result && result.desc && ccAlive && cc && cc.readyState === WebSocket.OPEN) {
      injectAsyncMessage(result.desc, targetId, selfId);
      console.log(`[filter] async fallback delivered: ${result.desc.slice(0, 40)}...`);
    }
  })();
}

// === 消息过滤与转换（出站方向：cc-connect → QQ）===
function processOutbound(raw, cc) {
  try {
    const msg = JSON.parse(raw.toString());
    if (msg.action === 'send_private_msg' || msg.action === 'send_group_msg') {
      // 拦截 user_id=0 的出站消息（cyx 回复系统消息的送达确认）
      if (msg.params?.user_id === 0 || msg.params?.user_id === '0') {
        console.log('[filter] dropped: user_id=0 (reply to system message)');
        cc.send(JSON.stringify({
          status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
        }));
        return null;
      }
      const text = msg.params?.message || '';
      const textStr = typeof text === 'string' ? text : JSON.stringify(text);
      if (BAD_PREFIXES.some(p => textStr.startsWith(p))) {
        console.log(`[filter] dropped prefix: ${textStr.slice(0, 40)}...`);
        cc.send(JSON.stringify({
          status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
        }));
        return null;
      }
      if (BAD_CONTENT.some(re => re.test(textStr))) {
        console.log(`[filter] dropped internal content: ${textStr.slice(0, 60)}...`);
        cc.send(JSON.stringify({
          status: 'ok', retcode: 0, data: { message_id: 0 }, echo: msg.echo
        }));
        return null;
      }
      if (BRACKET_RE.test(text) || FOOTER_RE.test(text)) {
        let cleaned = text.replace(BRACKET_RE, '').replace(FOOTER_RE, '').trim();
        msg.params.message = cleaned;
      }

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
  } catch {
    return raw.toString();
  }
}

// === 主逻辑 ===
const wss = new WebSocketServer({ port: LISTEN });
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
const MIRROR_PORT = 3004;
let mirror = null;
const mirrorWss = new WebSocketServer({ port: MIRROR_PORT });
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
        const preview = (typeof msg.raw_message === 'string' ? msg.raw_message : JSON.stringify(msg.message || '')).slice(0, 60);
        console.log(`[filter] → cc-connect [${ts}] ${preview}`);
      }
    } catch {}

    if (ccAlive && cc && cc.readyState === WebSocket.OPEN) {
      const { msg, tasks } = sanitizeInbound(raw);
      if (msg.post_type !== 'message') {
        cc.send(JSON.stringify(msg));
        return;
      }
      const userId = String(msg.sender?.user_id || msg.user_id || '0');

      enqueueInbound(userId, async () => {
        // 1. 同步识别媒体（阻塞管道，每条消息最多等 15s）
        let fallbackTasks = [];
        if (tasks.length > 0) {
          const selfId = msg.self_id || '3981196346';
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
          const selfId = msg.self_id || '3981196346';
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
    if (ll && ll.readyState === WebSocket.OPEN) {
      ll.send(processed);
    } else {
      if (outboundQueue.length < MAX_QUEUE) {
        outboundQueue.push(processed);
      }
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
            self_id: outMsg.params?.self_id || '3981196346'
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
