// 从 QQ 本地缓存导入 cyx 的贴纸 → stickers/favorites/
// 缩略图可用（PNG），主文件被 QQ 加密暂不可用
const fs = require('fs');
const path = require('path');
const { qq } = require('../config/identity');

const MARKET_DIR = path.join('D:/Users/koi/Tencent Files', qq.cyx, 'nt_qq', 'nt_data', 'Emoji', 'marketface');
const OUT_DIR = path.join(__dirname, '..', 'stickers', 'favorites');
const LIBRARY_FILE = path.join(__dirname, '..', 'stickers', 'sticker-library.json');

if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

const library = [];

const jtmpDir = path.join(MARKET_DIR, 'json');
const files = fs.readdirSync(jtmpDir).filter(f => f.endsWith('.jtmp'));

for (const f of files) {
  const packId = f.replace('.jtmp', '');
  const jtmp = JSON.parse(fs.readFileSync(path.join(jtmpDir, f), 'utf8'));
  const packName = jtmp.name || jtmp.mark || packId;
  const packDir = path.join(MARKET_DIR, packId);

  console.log(`\n📦 ${packName} (${packId}) — ${jtmp.imgs.length} 张贴纸`);

  if (!fs.existsSync(packDir)) {
    console.log(`  ⚠️ 目录不存在，跳过`);
    continue;
  }

  for (const img of jtmp.imgs) {
    const id = img.id;
    const name = img.name;
    const keywords = (img.keywords || []).join('/');

    // 优先找主文件（加密的gif），否则用缩略图
    const mainFile = path.join(packDir, id);
    const thumbFile = path.join(packDir, id + '_thu.png');

    const outName = `[${packName}] ${name}.png`;
    const safeName = outName.replace(/[<>:"/\\|?*]/g, '_');
    const destPath = path.join(OUT_DIR, safeName);

    // 试用缩略图
    if (fs.existsSync(thumbFile)) {
      fs.copyFileSync(thumbFile, destPath);
      const size = fs.statSync(destPath).size;
      console.log(`  ✅ ${name} (缩略图, ${(size/1024).toFixed(1)}KB)`);

      library.push({
        id,
        packId,
        packName,
        name,
        keywords: img.keywords || [],
        filename: safeName,
        source: 'thumbnail',
        hasEncryptedMain: fs.existsSync(mainFile)
      });
    } else if (fs.existsSync(mainFile)) {
      // 尝试复制加密文件（可能无法直接使用）
      const ext = destPath.replace('.png', '.enc');
      fs.copyFileSync(mainFile, ext);
      console.log(`  ⚠️ ${name} (加密文件, 需解密)`);
      library.push({
        id, packId, packName, name,
        keywords: img.keywords || [],
        filename: path.basename(ext),
        source: 'encrypted',
        encrypted: true
      });
    } else {
      console.log(`  ❌ ${name} — 文件缺失`);
    }
  }
}

// 写库文件
fs.writeFileSync(LIBRARY_FILE, JSON.stringify(library, null, 2));
console.log(`\n📋 入库 ${library.length} 张 → ${LIBRARY_FILE}`);
console.log(`📁 文件目录: ${OUT_DIR}`);
