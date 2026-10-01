'use strict';

// 分片上传的哈希与 prepare 解析。三条哈希是官方 upload_prepare 的契约字段，
// 算错会被服务端直接拒，所以钉住已知值。

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const { fileHashes, parsePrepareResponse, MD5_10M_SIZE } = require('./upload');

test('三个哈希与 node:crypto 一致，小文件 md5_10m 退化为全量 md5', () => {
  const buf = Buffer.from('hello cyx');
  const h = fileHashes(buf);
  assert.strictEqual(h.md5, crypto.createHash('md5').update(buf).digest('hex'));
  assert.strictEqual(h.sha1, crypto.createHash('sha1').update(buf).digest('hex'));
  assert.strictEqual(h.md5_10m, h.md5);
});

test('已知向量：md5("hello") 与 sha1("hello")', () => {
  const h = fileHashes(Buffer.from('hello'));
  assert.strictEqual(h.md5, '5d41402abc4b2a76b9719d911017c592');
  assert.strictEqual(h.sha1, 'aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d');
});

test('大文件 md5_10m 只取前 10002432 字节', () => {
  const big = Buffer.alloc(MD5_10M_SIZE + 1024, 7);
  const h = fileHashes(big);
  const expect = crypto.createHash('md5').update(big.subarray(0, MD5_10M_SIZE)).digest('hex');
  assert.strictEqual(h.md5_10m, expect);
  assert.notStrictEqual(h.md5_10m, h.md5, '超过阈值时两者必须不同');
});

test('prepare 响应解析：裸响应与 {data:{}} 包装都认，part_list/index/url 别名都认', () => {
  const bare = parsePrepareResponse({
    upload_id: 'u1', block_size: 100,
    parts: [{ part_index: 1, presigned_url: 'http://x/1', block_size: 100 }],
  });
  assert.deepStrictEqual(bare, {
    uploadId: 'u1', blockSize: 100, concurrency: 1, retryTimeoutMs: 120000,
    parts: [{ index: 1, url: 'http://x/1', blockSize: 100 }],
  });

  const wrapped = parsePrepareResponse({
    data: {
      upload_id: 'u2', block_size: 50, concurrency: 4, retry_timeout: 60,
      part_list: [{ index: 1, url: 'http://x/1', block_size: 50 }, { index: 2, url: 'http://x/2', block_size: 50 }],
    },
  });
  assert.strictEqual(wrapped.uploadId, 'u2');
  assert.strictEqual(wrapped.concurrency, 4);
  assert.strictEqual(wrapped.retryTimeoutMs, 60000);
  assert.strictEqual(wrapped.parts.length, 2);
  assert.strictEqual(wrapped.parts[1].index, 2);
});

test('prepare 响应缺 upload_id / parts → 抛错（不静默发坏消息）', () => {
  assert.throws(() => parsePrepareResponse({ block_size: 1, parts: [] }), /upload_id/);
  assert.throws(() => parsePrepareResponse({ upload_id: 'u', parts: [] }), /parts/);
});
