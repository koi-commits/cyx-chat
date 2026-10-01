'use strict';

// 桥的翻译核心：把两侧的线格式对接起来，并在中间管住身份映射与被动/主动状态机。
//
// 唯一职责是"翻译"。它不认识 cyx，也不碰记忆库——那是 filter.js 下游的事。

const path = require('path');
const { eventToOneBot, actionToIntent } = require('./translate');
const { chunkedUpload, UploadDailyLimitExceededError } = require('./upload');

let localMsgIdSeq = Date.now() % 1000000000;
function nextLocalMessageId() { localMsgIdSeq += 1; return localMsgIdSeq; }

function basenameFromFileUri(file) {
  let p = String(file || '');
  if (p.startsWith('file:///')) p = p.slice(8);
  else if (p.startsWith('file://')) p = p.slice(7);
  try { p = decodeURIComponent(p); } catch { /* 保留原文 */ }
  return { path: p, name: path.basename(p) };
}

class Bridge {
  constructor({ config, rest, identity, passive, log, now, fetchImpl } = {}) {
    this.config = config;
    this.rest = rest;
    this.identity = identity;
    this.passive = passive;
    this.log = log || { hop() {}, error() {}, info() {} };
    this.now = now || (() => Date.now());
    this.fetchImpl = fetchImpl;
    this.activeSendFailures = [];
  }

  // ---- 入站 ----
  handleInbound(evt) {
    const openidToQq = (openid) => this.identity.qqForOpenid(openid);
    const translateOpts = {
      lztQq: this.config.lztQq,
      cyxQq: this.config.cyxQq,
      openidToQq,
      nextMessageId: nextLocalMessageId,
    };
    let out = eventToOneBot(evt, translateOpts);
    if (!out) return null; // 非消息事件（网关只推 DISPATCH，READY/RESUMED 已被它吃掉）

    if (out.rejected) {
      // 未知 openid：自用形态下第一次见到即绑定给 lzt；已绑定过别人则拒绝。
      const learned = this.identity.learn(out.openid);
      if (!learned.bound) {
        this.log.hop('inbound', `拒绝非白名单 openid=${out.openid} type=${out.t} reason=${learned.reason}`);
        return null;
      }
      this.log.hop('inbound', `${learned.reason} openid=${out.openid} → qq=${learned.qq}`);
      // 第一次翻译是"探路"（未绑定时只回 rejected，不建事件），绑定后重译一次拿真事件
      out = eventToOneBot(evt, translateOpts);
      if (!out || out.event === undefined) return null;
    }

    const onebot = out.event;
    // 被动窗口按**平台身份**（openid）记账——官方侧的 msg_id 是绑在 (bot, 这个用户) 上的；
    // 出站那边 targetId 也是 openid，两侧必须同键，否则永远领不到额度。
    if (onebot.message_type === 'private' && out.platformMessageId) {
      this.passive.noteInbound(String(out.openid), out.platformMessageId, this.now());
    }
    this.log.hop('inbound', `${evt.t} openid=${out.openid} → qq=${onebot.user_id} text=${onebot.raw_message.slice(0, 60)}`);
    return onebot;
  }

  // ---- 出站 ----
  async handleAction({ action, params }) {
    const intent = actionToIntent(action, params);

    if (intent.kind === 'login') {
      return { status: 'ok', retcode: 0, data: { user_id: Number(this.config.cyxQq), nickname: 'cyx' } };
    }
    if (intent.kind === 'unknown') {
      this.log.error(`[action] 未实现的动作 ${intent.action}（不静默吞掉）`);
      return { status: 'failed', retcode: 1404, data: null, message: `unsupported action: ${intent.action}` };
    }

    const chatType = intent.kind === 'group' ? 'group' : 'c2c';
    const targetId = intent.kind === 'group'
      ? null // 群号在官方侧也是 openid，本桥自用形态不拉群，见下方明确失败
      : this.identity.openidForQq(intent.userId);

    if (intent.kind === 'group') {
      this.log.error('[action] send_group_msg：自用形态不拉群，官方侧无可用 group_openid → 明确失败');
      return { status: 'failed', retcode: 1404, data: null, message: 'group chat disabled in self-use mode' };
    }
    if (!targetId) {
      this.log.error(`[action] 出站目标 qq=${intent.userId} 没有 openid 映射 → 无法投递`);
      return { status: 'failed', retcode: 1400, data: null, message: `no openid bound for qq=${intent.userId}` };
    }

    let firstId = null;
    let lastWasPassive = false;
    try {
      for (const send of this._planSends(intent.segments)) {
        const reply = this._claimPassive(targetId);
        lastWasPassive = Boolean(reply);
        if (send.kind === 'text') {
          const data = await this.rest.sendText({ chatType, targetId, content: send.text, reply });
          if (firstId === null) firstId = data && data.id;
        } else if (send.kind === 'media') {
          const fileInfo = await this._uploadSegment(send.seg, chatType, targetId);
          const data = await this.rest.sendMedia({ chatType, targetId, fileInfo, reply });
          if (firstId === null) firstId = data && data.id;
        }
      }
    } catch (e) {
      const isDaily = e instanceof UploadDailyLimitExceededError;
      if (!lastWasPassive) this._noteActiveFailure(e);
      this.log.error(`[action] 出站失败: ${e.message}`);
      return { status: 'failed', retcode: isDaily ? 1401 : 1400, data: null, message: e.message };
    }

    this.log.hop('action', `${action} → ${chatType}:${targetId} platform_id=${firstId}`);
    return { status: 'ok', retcode: 0, data: { message_id: nextLocalMessageId(), platform_id: String(firstId || '') } };
  }

  _claimPassive(targetId) {
    const reply = this.passive.claim(targetId, this.now());
    if (!reply) this.log.hop('passive', `无可用被动额度 → 降级为主动消息 target=${targetId}`);
    return reply;
  }

  _noteActiveFailure(e) {
    // 用户故事 21/22：主动关怀被平台限制挡下时必须被看见，而不是静默失败
    const entry = { at: new Date(this.now()).toISOString(), message: e.message, code: e.code };
    this.activeSendFailures.push(entry);
    if (this.activeSendFailures.length > 20) this.activeSendFailures.shift();
    this.log.error(`[active-send-failed] ${e.message}（lzt 可能关了「允许主动发送」或超出主动配额）`);
  }

  // 段数组 → 发送计划：连续文本合成一条，图片各发一条（保持原顺序）
  _planSends(segments) {
    const plan = [];
    for (const seg of segments) {
      if (!seg || !seg.type) continue;
      if (seg.type === 'text') {
        const text = String(seg.data && seg.data.text || '');
        if (!text) continue;
        const last = plan[plan.length - 1];
        if (last && last.kind === 'text') last.text += text;
        else plan.push({ kind: 'text', text });
      } else if (seg.type === 'image') {
        plan.push({ kind: 'media', seg });
      } else {
        // 官方 API 没有 face / at / mface 段类型。降级要可见（用户故事 39），不能悄悄丢。
        this.log.hop('action', `丢弃不支持的段 type=${seg.type}（官方 API 无此段类型）`);
      }
    }
    return plan;
  }

  async _uploadSegment(seg, chatType, targetId) {
    const data = (seg.data) || {};
    const raw = data.file || data.url || '';
    const { path: localPath, name } = basenameFromFileUri(raw);

    if (raw.startsWith('base64://')) {
      return this.rest.uploadByBase64({ chatType, targetId, fileData: raw.slice(9), fileName: name });
    }
    if (/^https?:\/\//i.test(raw)) {
      return this.rest.uploadByUrl({ chatType, targetId, url: raw });
    }
    if (localPath && require('fs').existsSync(localPath)) {
      return chunkedUpload({
        rest: this.rest, chatType, targetId, filePath: localPath, fileName: name,
        fetchImpl: this.fetchImpl, log: this.log,
      });
    }
    if (data.url && /^https?:\/\//i.test(data.url)) {
      return this.rest.uploadByUrl({ chatType, targetId, url: data.url });
    }
    throw new Error(`[action] 图片段无可用的本地文件或 URL: ${raw}`);
  }
}

module.exports = { Bridge, nextLocalMessageId };
