'use strict';

// 纯翻译层：两侧线格式之间的映射，无 IO、无状态，方便钉住契约。
//
// 入站：C2C_MESSAGE_CREATE 等 → OneBot-11 message 事件
// 出站：OneBot action → 一串 QQ 侧的发送意图
//
// 未知类型一律留可见标记（规格用户故事 39：不静默丢弃，丢失可归因）。

const C2C = 'C2C_MESSAGE_CREATE';
const GROUP_AT = 'GROUP_AT_MESSAGE_CREATE';
const GUILD_AT = 'GUILD_AT_MESSAGE_CREATE';
const GUILD_MSG = 'GUILD_MESSAGE_CREATE';
const DIRECT_MSG = 'DIRECT_MESSAGE_CREATE';

const MESSAGE_EVENTS = new Set([C2C, GROUP_AT, GUILD_AT, GUILD_MSG, DIRECT_MSG]);

// QQ 正文里的 @ 标记：<@!1234> / <@1234>
const MENTION_RE = /<@!?\d+>/g;

function stripMentions(text) {
  return String(text || '').replace(MENTION_RE, '').trim();
}

function isImageAttachment(ct) {
  return typeof ct === 'string' && ct.startsWith('image/');
}

function isVoiceAttachment(a) {
  const ct = String(a.content_type || '');
  if (ct === 'voice' || ct.startsWith('audio/')) return true;
  return /\.(silk|amr|mp3|wav|m4a)$/i.test(String(a.filename || ''));
}

function isVideoAttachment(ct) {
  return typeof ct === 'string' && ct.startsWith('video/');
}

// 附件 → OneBot 段。无法翻译的类型返回可见占位文本，而不是丢掉。
function attachmentToSegments(att) {
  const ct = String(att.content_type || '');
  const url = att.url && String(att.url).startsWith('//') ? `https:${att.url}` : att.url;

  if (isImageAttachment(ct)) {
    return [{ type: 'image', data: { file: url || att.filename || '', url: url || '' } }];
  }
  if (isVoiceAttachment(att)) {
    // 官方免费给语音转文字；没有就诚实说没听懂，别让 cyx 对着空气猜
    const asr = att.asr_refer_text || att.asr_text || '';
    return [{ type: 'text', data: { text: asr ? `[语音] ${asr}` : '[语音]（未能识别内容）' } }];
  }
  if (isVideoAttachment(ct)) {
    return [{ type: 'video', data: { file: url || '', url: url || '' } }];
  }
  if (att.filename) {
    return [{ type: 'text', data: { text: `[文件] ${att.filename}` } }];
  }
  return [{ type: 'text', data: { text: `[未识别的附件类型: ${ct || 'unknown'}]` } }];
}

function segmentsFromContent(d) {
  const segs = [];
  const text = stripMentions(d.content);
  if (text) segs.push({ type: 'text', data: { text } });

  // 引用消息：把被引用的正文一并带过去，cyx 才知道 lzt 在回哪句
  if (Number(d.message_type) === 103 && Array.isArray(d.msg_elements)) {
    for (const el of d.msg_elements) {
      const q = stripMentions(el.content);
      if (q) segs.unshift({ type: 'text', data: { text: `[引用] ${q}` } });
    }
  }

  for (const att of Array.isArray(d.attachments) ? d.attachments : []) {
    segs.push(...attachmentToSegments(att));
  }

  if (segs.length === 0) segs.push({ type: 'text', data: { text: '[空消息]' } });
  return segs;
}

function rawFromSegments(segs) {
  return segs.map((s) => (s.type === 'text' ? s.data.text : `[${s.type}]`)).join('');
}

/**
 * 官方事件 → OneBot message 事件。非消息事件返回 null。
 * openidToQq: 已绑定的 openid → QQ 号（未绑定的入站由 bridge 决定拒绝还是绑定）
 */
function eventToOneBot(evt, { lztQq, cyxQq, openidToQq, nextMessageId }) {
  const { t, d } = evt;
  if (!MESSAGE_EVENTS.has(t) || !d) return null;

  const segs = segmentsFromContent(d);
  const raw = rawFromSegments(segs);
  const time = Math.floor(Date.now() / 1000);
  const messageId = nextMessageId();

  if (t === C2C || t === DIRECT_MSG) {
    const openid = (d.author && (d.author.user_openid || d.author.id)) || d.user_openid || '';
    const qq = openidToQq(openid);
    if (!qq) return { rejected: true, openid, t };
    return {
      event: {
        post_type: 'message',
        message_type: 'private',
        sub_type: 'friend',
        message_id: messageId,
        user_id: Number(qq),
        self_id: Number(cyxQq),
        raw_message: raw,
        message: segs,
        sender: { user_id: Number(qq), nickname: 'lzt' },
        time,
      },
      openid,
      platformMessageId: String(d.id || ''),
    };
  }

  // 群 / 频道：自用形态下不拉群，官方侧只推被 @ 的消息。
  // 仍然翻译出来并打标记（用户故事 26：降级要明确，不要悄悄失效）。
  const groupOpenid = d.group_openid || d.channel_id || d.guild_id || '';
  const memberOpenid = (d.author && (d.author.member_openid || d.author.id)) || '';
  const memberQq = openidToQq(memberOpenid) || 0;
  return {
    event: {
      post_type: 'message',
      message_type: 'group',
      sub_type: 'normal',
      message_id: messageId,
      user_id: Number(memberQq),
      group_id: Number(groupNumericId(groupOpenid)),
      self_id: Number(cyxQq),
      raw_message: raw,
      message: segs,
      sender: { user_id: Number(memberQq), nickname: 'lzt' },
      time,
    },
    openid: memberOpenid,
    groupOpenid,
    platformMessageId: String(d.id || ''),
  };
}

// 群 openid 是字符串，而下游字段要数字——用稳定哈希映射，同一个群恒定同一个号。
function groupNumericId(groupOpenid) {
  let h = 0;
  for (const ch of String(groupOpenid || '')) h = (h * 31 + ch.charCodeAt(0)) % 1e9;
  return h;
}

// OneBot 的 message 字段可能是字符串，也可能是段数组
function normalizeMessage(message) {
  if (typeof message === 'string') {
    return message ? [{ type: 'text', data: { text: message } }] : [];
  }
  if (Array.isArray(message)) return message;
  return [];
}

/**
 * OneBot action → 发送意图。不碰网络。
 * 返回 { kind: 'private'|'group'|'login'|'unknown', ... }
 */
function actionToIntent(action, params = {}) {
  switch (action) {
    case 'send_private_msg':
      return { kind: 'private', userId: String(params.user_id), segments: normalizeMessage(params.message) };
    case 'send_group_msg':
      return { kind: 'group', groupId: String(params.group_id), segments: normalizeMessage(params.message) };
    case 'get_login_info':
      return { kind: 'login' };
    default:
      return { kind: 'unknown', action };
  }
}

module.exports = {
  eventToOneBot, actionToIntent, normalizeMessage, stripMentions, segmentsFromContent,
  rawFromSegments, groupNumericId,
  C2C, GROUP_AT, GUILD_AT, GUILD_MSG, DIRECT_MSG, MESSAGE_EVENTS,
};
