// 贴纸库共享工具（issue 07）——collector（memory/）与 filter（proxy/）共用，
// 保证「收集与识别读写同一个 sticker-library.json、用同一套路径解析」。
//
// 背景：旧代码里 collector 写 `memory/sticker-library.json`、filter 读 `stickers/sticker-library.json`，
// 是两个不同的文件 → lzt 发的贴纸下载了却从不入库、识别永远查不到。本模块把路径收敛到一处。
const path = require('path');
const fs = require('fs');

// 贴纸库唯一真相源（collector 写、filter 读，都指向这里）。
// 本模块固定在 proxy/，用自身 __dirname 定位，与调用方所在目录无关。
const LIBRARY_PATH = path.join(__dirname, '..', 'stickers', 'sticker-library.json');

// 从 OneBot 贴纸 segment 提取识别 key 与名称。
// LLOneBot 入站贴纸 type 可能是 market_face 或 mface，字段名两套，统一兜底：
//   packId  ← emoji_package_id | pack_id
//   emojiId ← emoji_id         | id
//   name    ← summary（QQ 给的文字名，无则空串）
function extractStickerIds(seg) {
  const d = seg?.data || {};
  return {
    packId: String(d.emoji_package_id || d.pack_id || ''),
    emojiId: String(d.emoji_id || d.id || ''),
    name: typeof d.summary === 'string' ? d.summary : '',
  };
}

// 统一磁盘路径解析：给定库 entry，返回贴纸文件的绝对路径；找不到返回 null。
// - from-lzt 贴纸（entry.from === 'lzt'）：entry.path 就是磁盘真实相对路径（stickers/from-lzt/<hash>.<ext>）。
// - favorites 贴纸：磁盘格式是 (packName) name.png；entry.path 是历史旧格式 [packName] name.gif（已 broken），
//   不再信它，按 packName/name 重算（与出站 STICKER_ALIAS_MAP 同源）。
function resolveStickerFile(entry) {
  if (!entry) return null;
  if (entry.from === 'lzt') {
    return entry.path ? path.join(__dirname, '..', entry.path) : null;
  }
  if (entry.packName && entry.name) {
    return path.join(__dirname, '..', 'stickers', 'favorites', favoritesDiskName(entry.packName, entry.name));
  }
  return entry.path ? path.join(__dirname, '..', entry.path) : null;
}

// favorites 贴纸的磁盘文件名：(packName) name.png。与出站 STICKER_ALIAS_MAP 同源，两处共用避免拼错。
function favoritesDiskName(packName, name) {
  return `(${packName}) ${name}.png`;
}

// 原子写 JSON：先写同目录 tmp 再 rename，进程崩溃不会留下半截文件毁掉整个库。
function atomicWriteJson(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, filePath);
}

module.exports = { LIBRARY_PATH, extractStickerIds, favoritesDiskName, resolveStickerFile, atomicWriteJson };
