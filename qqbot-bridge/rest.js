'use strict';

// 腾讯官方 REST 侧：鉴权头、发消息、上传媒体、发现 gateway 地址。
// 每一步都留可验证的日志（规格用户故事 14）。

class QQApiError extends Error {
  constructor(message, { httpStatus, code, path, raw } = {}) {
    super(message);
    this.name = 'QQApiError';
    this.httpStatus = httpStatus;
    this.code = code;
    this.path = path;
    this.raw = raw;
  }
}

const MSG_TYPE_TEXT = 0;
const MSG_TYPE_MEDIA = 7;
const MEDIA_TYPE_IMAGE = 1;

class QQRest {
  constructor({ apiBase, tokens, timeoutMs = 30000, fetchImpl, log } = {}) {
    this.apiBase = apiBase;
    this.tokens = tokens;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.log = log || { hop() {} };
  }

  async headers() {
    const token = await this.tokens.get();
    return {
      Authorization: `QQBot ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async request(method, path, body, { timeoutMs, rawBody, rawHeaders } = {}) {
    const res = await this.fetchImpl(`${this.apiBase}${path}`, {
      method,
      headers: rawHeaders || (await this.headers()),
      body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs || this.timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* 非 JSON 响应 */ }
    if (res.status >= 400) {
      throw new QQApiError(
        `[qq-api] HTTP ${res.status} ${method} ${path}: ${(data && (data.message || data.msg)) || text.slice(0, 200)}`,
        { httpStatus: res.status, code: data && data.code, path, raw: data || text }
      );
    }
    if (data && typeof data.code === 'number' && data.code !== 0 && res.status < 400 && method !== 'GET') {
      // 少数情况 HTTP 200 但业务码非 0
      throw new QQApiError(
        `[qq-api] code ${data.code} ${method} ${path}: ${data.message || ''}`,
        { httpStatus: res.status, code: data.code, path, raw: data }
      );
    }
    return data;
  }

  // ---- 路径 ----
  static kind(chatType) { return chatType === 'group' ? 'groups' : 'users'; }
  messagesPath(chatType, targetId) { return `/v2/${QQRest.kind(chatType)}/${targetId}/messages`; }
  filesPath(chatType, targetId) { return `/v2/${QQRest.kind(chatType)}/${targetId}/files`; }
  preparePath(chatType, targetId) { return `/v2/${QQRest.kind(chatType)}/${targetId}/upload_prepare`; }
  partFinishPath(chatType, targetId) { return `/v2/${QQRest.kind(chatType)}/${targetId}/upload_part_finish`; }

  async getGatewayUrl() {
    const data = await this.request('GET', '/gateway');
    if (!data || !data.url) throw new QQApiError('[qq-api] /gateway 响应缺 url', { path: '/gateway', raw: data });
    return data.url;
  }

  // ---- 发消息 ----
  // reply: { msgId, msgSeq } —— 被动回复携带，主动消息不携带。降级对调用方透明。
  async sendText({ chatType, targetId, content, reply }) {
    const body = { content, msg_type: MSG_TYPE_TEXT };
    if (reply) { body.msg_id = reply.msgId; body.msg_seq = reply.msgSeq; }
    const data = await this.request('POST', this.messagesPath(chatType, targetId), body);
    this.log.hop('outbound', `text → ${chatType}:${targetId} mode=${reply ? 'passive' : 'active'} len=${content.length} id=${data && data.id}`);
    return data;
  }

  async sendMedia({ chatType, targetId, fileInfo, caption, reply }) {
    const body = { msg_type: MSG_TYPE_MEDIA, media: { file_info: fileInfo } };
    if (caption) body.content = caption;
    if (reply) { body.msg_id = reply.msgId; body.msg_seq = reply.msgSeq; }
    const data = await this.request('POST', this.messagesPath(chatType, targetId), body, { timeoutMs: 120000 });
    this.log.hop('outbound', `media → ${chatType}:${targetId} mode=${reply ? 'passive' : 'active'} id=${data && data.id}`);
    return data;
  }

  // 简单上传（url / base64 来源），返回 file_info
  async uploadByUrl({ chatType, targetId, url, fileType = MEDIA_TYPE_IMAGE }) {
    const data = await this.request('POST', this.filesPath(chatType, targetId),
      { file_type: fileType, srv_send_msg: false, url }, { timeoutMs: 120000 });
    return data && data.file_info;
  }

  async uploadByBase64({ chatType, targetId, fileData, fileType = MEDIA_TYPE_IMAGE, fileName }) {
    const body = { file_type: fileType, srv_send_msg: false, file_data: fileData };
    if (fileName) body.file_name = fileName;
    const data = await this.request('POST', this.filesPath(chatType, targetId), body, { timeoutMs: 120000 });
    return data && data.file_info;
  }
}

module.exports = { QQRest, QQApiError, MSG_TYPE_TEXT, MSG_TYPE_MEDIA, MEDIA_TYPE_IMAGE };
