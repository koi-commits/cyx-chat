'use strict';

// 被动/主动状态机 —— 桥里最需要被测试的一块。
//
// QQ 官方机器人只允许在"用户刚说过话"的窗口内免额度回复（被动消息，出站携带 msg_id + msg_seq），
// 超出次数或超出窗口后必须走主动消息（不带 msg_id，消耗主动配额）。
// 对 filter.js 完全透明：cyx 想说几句就说几句，降级是静默且自动的。
//
// windowMs / maxReplies 由 config 注入（可被环境变量覆盖），e2e 用它把小窗口调出来。

class PassiveGuard {
  constructor({ windowMs, maxReplies } = {}) {
    this.windowMs = Number.isFinite(windowMs) ? windowMs : 60 * 60 * 1000;
    this.maxReplies = Number.isFinite(maxReplies) ? maxReplies : 4;
    this.byUser = new Map(); // userKey -> { msgId, at, used }
  }

  // 记录最近一条入站：被动上下文以它为锚点。空 msg_id 不建立上下文（无锚点可回）。
  noteInbound(userKey, msgId, atMs) {
    if (!msgId) return;
    this.byUser.set(userKey, { msgId, at: atMs, used: 0 });
  }

  // 领取一个被动回复位；领不到返回 null（调用方按主动消息发）。
  claim(userKey, atMs) {
    const st = this.byUser.get(userKey);
    if (!st) return null;
    if (atMs - st.at >= this.windowMs) return null;
    if (st.used >= this.maxReplies) return null;
    st.used += 1;
    return { msgId: st.msgId, msgSeq: st.used };
  }

  // 只读观测（/health 与排障用）
  state(userKey, atMs) {
    const st = this.byUser.get(userKey);
    if (!st) return null;
    return {
      msgId: st.msgId,
      used: st.used,
      remaining: Math.max(0, this.maxReplies - st.used),
      windowOpen: atMs - st.at < this.windowMs,
    };
  }
}

module.exports = { PassiveGuard };
