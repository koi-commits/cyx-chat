// issue 07 单测 — sticker-util.js（collector 与 filter 共享的贴纸库路径/提取/解析）
// 运行：node --test proxy/sticker-util.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const util = require('./sticker-util');

test('LIBRARY_PATH 指向 stickers/sticker-library.json（不是 memory/）', () => {
  const normalized = util.LIBRARY_PATH.replace(/\\/g, '/');
  assert.ok(normalized.endsWith('stickers/sticker-library.json'), `实际路径: ${util.LIBRARY_PATH}`);
  assert.ok(!normalized.includes('memory/'), '不得落在 memory/ 目录');
});

test('extractStickerIds: market_face 字段（emoji_package_id/emoji_id/summary）', () => {
  const ids = util.extractStickerIds({
    type: 'market_face',
    data: { emoji_package_id: 123, emoji_id: 'abc', summary: '委屈' },
  });
  assert.strictEqual(ids.packId, '123');
  assert.strictEqual(ids.emojiId, 'abc');
  assert.strictEqual(ids.name, '委屈');
});

test('extractStickerIds: mface 字段（pack_id/emoji_id/summary）', () => {
  const ids = util.extractStickerIds({
    type: 'mface',
    data: { pack_id: '456', emoji_id: 'def', summary: '晚安' },
  });
  assert.strictEqual(ids.packId, '456');
  assert.strictEqual(ids.emojiId, 'def');
  assert.strictEqual(ids.name, '晚安');
});

test('extractStickerIds: mface 备选 id 字段', () => {
  const ids = util.extractStickerIds({
    type: 'mface',
    data: { emoji_package_id: 789, id: 'xyz' },
  });
  assert.strictEqual(ids.packId, '789');
  assert.strictEqual(ids.emojiId, 'xyz');
  assert.strictEqual(ids.name, '');
});

test('extractStickerIds: 空/无 data → 全空串', () => {
  assert.deepStrictEqual(util.extractStickerIds(null), { packId: '', emojiId: '', name: '' });
  assert.deepStrictEqual(util.extractStickerIds({ type: 'mface' }), { packId: '', emojiId: '', name: '' });
});

test('favoritesDiskName: (包名) 名.png 与出站别名同源', () => {
  assert.strictEqual(util.favoritesDiskName('猫恋', '晚安'), '(猫恋) 晚安.png');
});

test('resolveStickerFile: from-lzt 贴纸走 entry.path', () => {
  const abs = util.resolveStickerFile({ from: 'lzt', path: 'stickers/from-lzt/abc123.gif' });
  assert.strictEqual(abs, path.join(__dirname, '..', 'stickers', 'from-lzt', 'abc123.gif'));
});

test('resolveStickerFile: favorites 贴纸按 (packName) name.png 重算', () => {
  const abs = util.resolveStickerFile({ packName: '猫恋', name: '晚安', path: '[猫恋] 晚安.gif' });
  assert.strictEqual(abs, path.join(__dirname, '..', 'stickers', 'favorites', '(猫恋) 晚安.png'));
});

test('resolveStickerFile: 空 entry → null', () => {
  assert.strictEqual(util.resolveStickerFile(null), null);
  assert.strictEqual(util.resolveStickerFile(undefined), null);
});

test('resolveStickerFile: 既非 lzt 也无 packName → 兜底 entry.path', () => {
  const abs = util.resolveStickerFile({ path: 'foo/bar.png' });
  assert.strictEqual(abs, path.join(__dirname, '..', 'foo', 'bar.png'));
});

test('atomicWriteJson: 写合法 JSON 且不残留 tmp 文件', () => {
  const file = path.join(os.tmpdir(), `sticker-util-test-${process.pid}.json`);
  try {
    util.atomicWriteJson(file, { a: 1, b: [2, 3] });
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepStrictEqual(parsed, { a: 1, b: [2, 3] });
    // 无 .tmp-<pid> 残留
    const tmp = `${file}.tmp-${process.pid}`;
    assert.ok(!fs.existsSync(tmp), `不应残留临时文件: ${tmp}`);
  } finally {
    try { fs.unlinkSync(file); } catch {}
    try { fs.unlinkSync(`${file}.tmp-${process.pid}`); } catch {}
  }
});
