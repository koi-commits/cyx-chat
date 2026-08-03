// 一键 dump cyx QQ 收藏贴纸 → stickers/favorites/
// 用法：流水线启动后执行 node dump-favorites.js
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const API = 'http://127.0.0.1:3000/fetch_custom_face';
const OUT_DIR = path.join(__dirname, '..', 'stickers', 'favorites');
const COUNT = 48;

function apiCall(count) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ count });
    const url = new URL(API);
    const opts = {
      hostname: url.hostname, port: url.port, path: url.pathname,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 30000
    };
    const req = http.request(opts, (res) => {
      let body = '';
      res.on('data', c => body += c);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('JSON parse: ' + body.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(data);
    req.end();
  });
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    proto.get(url, { timeout: 30000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return download(res.headers.location, dest).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => { file.close(); resolve(); });
      file.on('error', reject);
    }).on('error', reject);
  });
}

(async () => {
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  console.log('[dump] 调用 fetch_custom_face...');
  let result;
  try {
    result = await apiCall(COUNT);
  } catch (e) {
    console.error('[dump] API 调用失败:', e.message);
    console.error('[dump] 确保 LLBot 正在运行且 QQ 已登录');
    process.exit(1);
  }

  if (result.status !== 'ok' || !result.data) {
    console.error('[dump] API 返回失败:', JSON.stringify(result));
    process.exit(1);
  }

  const faces = Array.isArray(result.data) ? result.data : (result.data.faces || result.data.list || []);
  console.log(`[dump] 获取到 ${faces.length} 个收藏`);

  if (faces.length === 0) {
    console.log('[dump] cyx 没有收藏任何贴纸');
    process.exit(0);
  }

  let downloaded = 0;
  for (const face of faces) {
    const url = face.url || face.face_url || face.thumb_url || '';
    if (!url) { console.log('  [skip] 无 URL:', JSON.stringify(face).slice(0, 100)); continue; }

    const hash = crypto.createHash('md5').update(url).digest('hex').slice(0, 12);
    const extMatch = url.match(/\.(gif|png|jpg|jpeg|apng|webp)/i);
    const ext = extMatch ? extMatch[1] : 'gif';
    const fname = `${hash}.${ext}`;
    const dest = path.join(OUT_DIR, fname);

    if (fs.existsSync(dest)) {
      console.log(`  [skip] ${fname} 已存在`);
      downloaded++;
      continue;
    }

    try {
      console.log(`  [下载] ${fname} ← ${url.slice(0, 80)}...`);
      await download(url, dest);
      const size = fs.statSync(dest).size;
      console.log(`  [OK] ${fname} (${(size/1024).toFixed(1)}KB)`);
      downloaded++;
    } catch (e) {
      console.error(`  [失败] ${fname}: ${e.message}`);
    }
  }

  console.log(`\n[dump] 完成！成功 ${downloaded}/${faces.length} → ${OUT_DIR}`);
})();
