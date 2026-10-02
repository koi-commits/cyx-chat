'use strict';
// 出站净化（可独立测试）—— 从 filter.js 抽出，供单测直接 require（不启动服务器）。
// 硬规则：状态栏 + 工具调用 JSON 一律剥；全角动作括号默认剥、preserveBrackets=true 时保留（亲密场景放行）；
// 💭 思考链保留；字符串处理异常向上抛，由 filter.js processOutbound 外层 fail-closed 丢弃（评价书 P0 #3：宁可丢也不裸奔）。
// 非字符串输入原样透传（类型守卫，非泄露路径）。

// 状态栏：*deepseek-v4-flash · out N · in M cw C cr R · ctx P%\n<工作目录>*（Claude Code 内置多行格式）
// 或旧版 **hash · out N · in M**。判定：行首 `*` 且该行含 ·/out/ctx/cw/cr/hash → 从该行剥到串尾。
const FOOTER_RE = /\n\*{1,2}[^\n]*(?:·|\b(?:out|ctx|cw|cr|hash)\b)[^\n]*[\s\S]*$/;

// 全角括号动作描写（模型把动作夹进回复）
const BRACKET_RE = /（[^）]*）/g;

// 工具调用 JSON：模型偶尔把工具调用写成 JSON 串进回复（如 {\n  "command": ...}）。
// 剥掉单层 JSON 对象块（无嵌套大括号、不跨真实换行），保留前后正文；非贪婪避免误吞正文。
const TOOL_JSON_RE = /\{[^{}\r\n]*"(?:command|tool|tool_name|tool_use|input|args|file_path|path)"[^{}\r\n]*\}/g;

// 剥单段文本：工具 JSON → 动作括号（preserveBrackets 时保留）→ 状态栏，trim。非字符串原样返回（类型守卫）；
// 字符串处理异常不吞——向上抛，由 filter.js 外层 fail-closed 丢弃（P0 #3，不返回未净化原文）。
// preserveBrackets=true：亲密场景放行「（）」动作（cyx 的动作回应不该被剥）；状态栏/工具 JSON 仍照剥（机器噪音绝不放行）。
function sanitizeOutboundText(text, opts = {}) {
  if (typeof text !== 'string') return text;
  let out = text.replace(TOOL_JSON_RE, '');
  if (!opts.preserveBrackets) out = out.replace(BRACKET_RE, '');
  out = out.replace(FOOTER_RE, '').trim();
  // 2026-08-16：Windows 反斜杠路径 → 正斜杠。cc-connect v1.4.1 遇到含 `\` 的文本会静默丢消息
  // （cyx 回复含 `女娲\output\...` 被吞、lzt 收不到）。主防线是 cyx 出站规则（CLAUDE.md：出站禁用反斜杠路径），
  // 这里作为纵深防御把能到 filter 的出站里的 `\` 统一改写成 `/`——QQ 对话中 `\` 只可能出现在本地路径分隔符，
  // 语义等价替换安全（CQ 码/贴纸 file:/// 本就正斜杠，不受影响）。
  return out.replace(/\\/g, '/');
}

// 剥整条出站 message（string 或 OneBot array）。array 逐 text 段剥 + 剥空段移除（空文本段发 QQ 会报错）。opts 透传给 sanitizeOutboundText。
function sanitizeOutboundMessage(message, opts = {}) {
  if (typeof message === 'string') return sanitizeOutboundText(message, opts);
  if (Array.isArray(message)) {
    return message
      .map((s) => {
        if (s && s.type === 'text' && typeof s.data?.text === 'string') {
          return { ...s, data: { ...s.data, text: sanitizeOutboundText(s.data.text, opts) } };
        }
        return s;
      })
      .filter((s) => !(s && s.type === 'text' && !String(s.data?.text ?? '').trim()));
  }
  return message;
}

// ── 2026-09-19 机器文本闸门（成因与实证见 docs/cyx-chat-pitfalls.md）────────────────
// 背景：filter 原先只按「前缀枚举」拦机器文本（DROP_PREFIXES）+ BAD_CONTENT，没被枚举的直穿。
// 当晚 lzt 在 QQ 里收到一串机器文本：`API Error: 402 Insufficient Balance`（7 条）、`NO_REPLY`
// （哨兵原文）、以及 40 多条英文施工旁白（`Now let me crop…` / `All 16 pages read…`）。
// 这批不只是发给 lzt —— 它们同样进了 LLBot 日志，被 watch.js 当"cyx 出站"写进对话日志，
// 而对话日志是 distill 的原料 ⇒ 污染记忆。丢弃发生在此处（不进 LLBot）即两头都堵住。

// CJK（含全角标点）。判"这是中文正文"用——只要有一个中文字符就不可能是英文旁白。
const CJK_RE = /[　-〿㐀-䶿一-鿿豈-﫿＀-￯]/;

// API / 传输层报错体：整条就是报错原文，不该当 cyx 的回复发出去。
const MACHINE_ERROR_RE = [
  /^\s*API Error:/i,          // "API Error: 402 Insufficient Balance"
  /Insufficient Balance/i,    // deepseek 余额耗尽
  /no subscription quota/i,   // "the API key has no subscription quota or balance available…"（403）
  /Connection refused/i,      // "API Error: Connection refused — a firewall or proxy may be blocking it"
  /ECONNREFUSED/,
];

// 英文施工旁白：cyx 干活时的不带 💭 前缀的进度叙述（"Now let me crop…"）。
// 判据 = 无 CJK + 含字母 + 至少两个英文词 + 不含 CQ 码/贴纸标记。
// 依据（实测，非推断）：cyx-conversation-log.md 944 条 cyx 出站里无 CJK 的 52 条，**逐条都是机器文本，
//   没有一条是"跟 lzt 说英文"**。所以这道判据在全部历史样本上误伤率为 0。
// "至少两个英文词"这道下限专门保住会话体：233 / 88 / www / ok / 😂 / [CQ:face,id=122] / mua😘 都不会被丢。
// ⚠️ 代价是**静默丢弃**：将来若真让 cyx 用英文回整句，会被吃掉。丢弃处有 console.log + metrics.drops.byRule
//   记名（`machine-text`），需要时可在 filter 日志里审。
function isEnglishNarration(text) {
  if (CJK_RE.test(text)) return false;
  if (/\[CQ:|\[贴纸/.test(text)) return false;
  if (!/[A-Za-z]/.test(text)) return false;
  return (text.match(/[A-Za-z][A-Za-z'’-]*/g) || []).length >= 2;
}

// 该不该丢：整条是报错体，或整条是英文旁白。空串不算（图片/贴纸纯 segment 消息抽不出文本，不能因此丢）。
function isMachineOutbound(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return MACHINE_ERROR_RE.some((re) => re.test(text)) || isEnglishNarration(text);
}

// NO_REPLY 哨兵：cc-connect 契约（agent-prompts/cc-connect-system-*.md）写明"尾部标记由 cc-connect 剥掉
// 再投递；整条只剩标记则不投递"。实测它没剥干净——2026-09-19 23:17 一条长正文 + 尾部标记原样发给了 lzt。
// 这里兜底再剥一次。**只认"自己一行"的标记**（行首或串首）：句中出现的 NO_REPLY 是正文，不是标记。
const NO_REPLY_LINE_RE = /(?:^|\n)[ \t]*NO_REPLY[ \t]*\s*$/i;

function stripNoReplyMarker(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (let i = 0; i < 3; i++) { // 模型偶尔连写两遍；限次防病态输入
    const next = out.replace(NO_REPLY_LINE_RE, '');
    if (next === out) break;
    out = next;
  }
  return out;
}

// 剥整条 message 的哨兵（string 或 OneBot array）。array 要逐 text 段剥——实测 cyx 会把标记写在
// 一个 text 段末尾、后面还跟着 image 段（2026-09-19 23:17 那条），整串尾部匹配是够不着的。
// 返回 {message, empty}：empty=true 表示剥完什么也没剩（整条只有哨兵）→ 由调用方丢弃。
function stripNoReplyFromMessage(message) {
  if (typeof message === 'string') {
    const out = stripNoReplyMarker(message);
    return { message: out, empty: out.trim() === '' };
  }
  if (Array.isArray(message)) {
    const out = message
      .map((s) => (s && s.type === 'text' && typeof s.data?.text === 'string')
        ? { ...s, data: { ...s.data, text: stripNoReplyMarker(s.data.text) } }
        : s)
      .filter((s) => !(s && s.type === 'text' && !String(s.data?.text ?? '').trim()));
    return { message: out, empty: out.length === 0 };
  }
  return { message, empty: false };
}

// 抽出一条 message 里的**正文**（string 原样 / array 取 text 段拼接）。给"按内容判机器文本"用：
// 判据绝不能喂 JSON 序列化后的形态——`[{"type":"image",…}]` 那种纯图片消息会被当成一串英文词误杀。
function messageTextOf(message) {
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) {
    return message
      .filter((s) => s && s.type === 'text')
      .map((s) => String(s.data?.text ?? ''))
      .join('\n');
  }
  return '';
}

module.exports = {
  sanitizeOutboundText, sanitizeOutboundMessage,
  isMachineOutbound, isEnglishNarration, MACHINE_ERROR_RE,
  stripNoReplyMarker, stripNoReplyFromMessage, messageTextOf
};
