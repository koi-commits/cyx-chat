'use strict';

// 本地图片的三步分片上传（官方 API 对本地文件的正路）：
//   ① upload_prepare  → upload_id + 预签名分片地址
//   ② 每个分片 PUT 到预签名地址，再 upload_part_finish 报账
//   ③ /files { upload_id } 完成 → file_info，供 msg_type:7 的媒体消息引用
//
// 出站贴纸复用同一条路径：filter.js 交出来的本来就是图片段（本地 PNG），产物与今天完全一致。

const fs = require('fs');
const crypto = require('crypto');
const { MEDIA_TYPE_IMAGE } = require('./rest');

const MD5_10M_SIZE = 10002432; // 前 10MB 的 md5，官方 upload_prepare 要求的第三个哈希

// 一次读入算三个哈希。文件不大（贴纸/照片），内存路径足够且简单。
function fileHashes(buf) {
  const md5 = crypto.createHash('md5').update(buf).digest('hex');
  const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
  const md5_10m = buf.length > MD5_10M_SIZE
    ? crypto.createHash('md5').update(buf.subarray(0, MD5_10M_SIZE)).digest('hex')
    : md5;
  return { md5, sha1, md5_10m };
}

function parsePrepareResponse(data) {
  const d = data && data.data ? data.data : data;
  const parts = d.parts || d.part_list;
  if (!d.upload_id) throw new Error(`[upload] upload_prepare 缺 upload_id: ${JSON.stringify(data)}`);
  if (!Array.isArray(parts) || parts.length === 0) {
    throw new Error(`[upload] upload_prepare 缺 parts: ${JSON.stringify(data)}`);
  }
  return {
    uploadId: d.upload_id,
    blockSize: d.block_size,
    concurrency: d.concurrency || 1,
    retryTimeoutMs: (d.retry_timeout || 120) * 1000,
    parts: parts.map((p, i) => ({
      index: p.part_index !== undefined ? p.part_index : (p.index !== undefined ? p.index : i + 1),
      url: p.presigned_url || p.url,
      blockSize: p.block_size,
    })),
  };
}

function normalizeUploadError(e) {
  // 40093001 分片可重试；40093002 当日额度用尽（重试无意义）
  const raw = e && (e.raw || {});
  const code = (raw && raw.code) || e.code;
  return code;
}

const PART_FINISH_RETRYABLE = 40093001;
const DAILY_LIMIT = 40093002;
const PART_FINISH_RETRY_INTERVAL_MS = 1000;

class UploadDailyLimitExceededError extends Error {
  constructor(msg) { super(msg); this.name = 'UploadDailyLimitExceededError'; }
}

// 分片上传一个本地文件，返回 file_info。
async function chunkedUpload({
  rest, chatType, targetId, filePath, fileName, fileType = MEDIA_TYPE_IMAGE,
  fetchImpl, log, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  const buf = fs.readFileSync(filePath);
  const name = fileName || filePath.split(/[\\/]/).pop() || 'file';
  const hashes = fileHashes(buf);
  const doFetch = fetchImpl || globalThis.fetch;

  let prepared;
  try {
    const data = await rest.request('POST', rest.preparePath(chatType, targetId), {
      file_type: fileType,
      file_name: name,
      file_size: buf.length,
      md5: hashes.md5,
      sha1: hashes.sha1,
      md5_10m: hashes.md5_10m,
    });
    prepared = parsePrepareResponse(data);
  } catch (e) {
    const code = normalizeUploadError(e);
    if (code === DAILY_LIMIT) throw new UploadDailyLimitExceededError(`[upload] 当日上传额度用尽: ${e.message}`);
    throw e;
  }

  log && log.hop('upload', `prepare ok upload_id=${prepared.uploadId} parts=${prepared.parts.length} size=${buf.length}`);

  for (const part of prepared.parts) {
    const offset = (part.index - 1) * prepared.blockSize;
    const length = Math.min(part.blockSize || prepared.blockSize, buf.length - offset);
    const chunk = buf.subarray(offset, offset + length);

    const put = await doFetch(part.url, {
      method: 'PUT',
      headers: { 'Content-Length': String(chunk.length) },
      body: chunk,
      signal: AbortSignal.timeout(300000),
    });
    if (put.status < 200 || put.status >= 300) {
      throw new Error(`[upload] 分片 PUT 失败 part=${part.index} status=${put.status}`);
    }

    const partMd5 = crypto.createHash('md5').update(chunk).digest('hex');
    const deadline = Date.now() + prepared.retryTimeoutMs;
    for (;;) {
      try {
        await rest.request('POST', rest.partFinishPath(chatType, targetId), {
          upload_id: prepared.uploadId,
          part_index: part.index,
          block_size: chunk.length,
          md5: partMd5,
        });
        break;
      } catch (e) {
        if (normalizeUploadError(e) === PART_FINISH_RETRYABLE && Date.now() < deadline) {
          await sleep(PART_FINISH_RETRY_INTERVAL_MS);
          continue;
        }
        throw e;
      }
    }
    log && log.hop('upload', `part ok ${part.index}/${prepared.parts.length}`);
  }

  const done = await rest.request('POST', rest.filesPath(chatType, targetId), { upload_id: prepared.uploadId }, { timeoutMs: 120000 });
  const fileInfo = done && (done.file_info || (done.data && done.data.file_info));
  if (!fileInfo) throw new Error(`[upload] 完成响应缺 file_info: ${JSON.stringify(done)}`);
  log && log.hop('upload', `complete file_info=${String(fileInfo).slice(0, 24)}…`);
  return fileInfo;
}

module.exports = {
  fileHashes, chunkedUpload, parsePrepareResponse,
  UploadDailyLimitExceededError, MD5_10M_SIZE,
  PART_FINISH_RETRYABLE, DAILY_LIMIT,
};
