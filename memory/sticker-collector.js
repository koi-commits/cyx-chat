// 贴纸自动收集器 — 监听 OneBot，抓取 lzt 发来的贴纸自动入库
// WebSocket 连接 :3001 作为第二个客户端
const { WebSocket } = require('../proxy/node_modules/ws');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const stickerUtil = require('../proxy/sticker-util');
const { qq, ports } = require('../config/identity');

// === 配置 ===
// 测试必须把四个可写/可连接边界全部显式覆盖到临时资源；生产默认值保持不变。
const ONEBOT_WS = process.env.STICKER_COLLECTOR_WS || `ws://127.0.0.1:${ports.llbot}`;
const STICKER_DIR = process.env.STICKER_COLLECTOR_DIR || path.join(__dirname, '..', 'stickers', 'from-lzt');
// issue 07：库文件统一走共享 LIBRARY_PATH（旧代码写成 memory/sticker-library.json，
// 与 filter 读的 stickers/sticker-library.json 不是同一文件，收集了却从不入库）。
const LIBRARY_FILE = process.env.STICKER_COLLECTOR_LIBRARY || stickerUtil.LIBRARY_PATH;
const LZT_QQ = qq.lzt;

// === 单实例锁 ===
const PID_FILE = process.env.STICKER_COLLECTOR_PID_FILE || path.join(__dirname, 'sticker-collector.pid');
function acquireLock() {
  try {
    if (fs.existsSync(PID_FILE)) {
      const oldPid = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
      try { process.kill(oldPid, 0); console.log(`[collector] 已有实例 (PID ${oldPid})，退出`); process.exit(0); }
      catch (e) { console.log(`[collector] 清理僵尸 PID (${oldPid})`); }
    }
  } catch (e) { /* ignore */ }
  fs.writeFileSync(PID_FILE, String(process.pid));
}
function releaseLock() {
  try { if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE); } catch (e) { /* ignore */ }
}

// === 贴纸库 ===
function loadLibrary() {
  try {
    if (fs.existsSync(LIBRARY_FILE)) return JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
  } catch (e) { /* ignore */ }
  return [];
}
function saveLibrary(lib) {
  try { stickerUtil.atomicWriteJson(LIBRARY_FILE, lib); } catch (e) { console.error(`[collector] 写库失败: ${e.message}`); }
}

// === 下载贴纸 ===
function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const protocol = url.startsWith('https') ? https : http;
    protocol.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadFile(res.headers.location, destPath).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      const file = fs.createWriteStream(destPath);
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(); });
      file.on('error', reject);
    }).on('error', reject);
  });
}

function urlHash(url) {
  return crypto.createHash('md5').update(url).digest('hex').slice(0, 12);
}

// === 处理消息 ===
function handleMessage(event) {
  if (!event.message || !Array.isArray(event.message)) return;
  if (String(event.user_id) !== LZT_QQ) return;

  for (const seg of event.message) {
    // LLOneBot 入站贴纸 type 可能是 market_face 或 mface；无 url 无法下载，跳过
    if ((seg.type !== 'market_face' && seg.type !== 'mface') || !seg.data?.url) continue;

    const url = seg.data.url;
    const hash = urlHash(url);
    const ids = stickerUtil.extractStickerIds(seg);

    // 检查是否已收集
    const lib = loadLibrary();
    if (lib.some(e => e.hash === hash)) return;

    // 确定文件名和扩展名
    const ext = url.match(/\.(gif|png|jpg|jpeg|apng)/i)?.[1] || 'gif';
    const filename = `${hash}.${ext}`;
    const destPath = path.join(STICKER_DIR, filename);

    // 确保目录存在
    if (!fs.existsSync(STICKER_DIR)) fs.mkdirSync(STICKER_DIR, { recursive: true });

    console.log(`[collector] 新贴纸: ${url.slice(0, 80)}...`);

    downloadFile(url, destPath)
      .then(() => {
        const entry = {
          hash,
          filename,
          url,
          // 识别 key（packId:id）+ 出站名 + 磁盘路径：让 STICKER_INDEX 收录、recognizeSticker 能查到读文件
          packId: ids.packId,
          id: ids.emojiId,
          packName: 'lzt',               // 来源标记（from-lzt 贴纸无官方包名）
          name: ids.name || '贴纸',
          path: `stickers/from-lzt/${filename}`,
          from: 'lzt',
          time: new Date().toISOString(),
          size: fs.statSync(destPath).size
        };
        lib.push(entry);
        saveLibrary(lib);
        console.log(`[collector] 已入库: ${filename} (${entry.size} bytes)`);
      })
      .catch((e) => console.error(`[collector] 下载失败: ${e.message}`));

    return; // 每条消息只处理第一个贴纸
  }
}

// === 连接 OneBot ===
let reconnectAttempts = 0;
const RECONNECT_DELAYS = [1, 2, 4, 8, 16, 30];

function connect() {
  console.log(`[collector] 连接 OneBot ${ONEBOT_WS}...`);
  const ws = new WebSocket(ONEBOT_WS);

  ws.on('open', () => {
    console.log('[collector] 已连接 OneBot');
    reconnectAttempts = 0;
  });

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      // OneBot 事件：message.private
      if (msg.post_type === 'message' && msg.message_type === 'private') {
        handleMessage(msg);
      }
    } catch (e) { /* ignore non-JSON */ }
  });

  ws.on('error', (e) => console.error('[collector] WS error:', e.message));
  ws.on('close', () => {
    const delay = RECONNECT_DELAYS[Math.min(reconnectAttempts, RECONNECT_DELAYS.length - 1)];
    console.log(`[collector] 断开，${delay}s 后重连...`);
    setTimeout(() => { reconnectAttempts++; connect(); }, delay * 1000);
  });
}

// === 启动 ===
acquireLock();
process.on('exit', releaseLock);
process.on('SIGINT', () => { releaseLock(); process.exit(0); });
process.on('SIGTERM', () => { releaseLock(); process.exit(0); });

console.log(`[collector] 贴纸自动收集器启动`);
console.log(`[collector] 监听: ${ONEBOT_WS}`);
console.log(`[collector] 入库: ${STICKER_DIR}`);
console.log(`[collector] 元数据: ${LIBRARY_FILE}`);

connect();
