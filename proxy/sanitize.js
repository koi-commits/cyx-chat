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

module.exports = { sanitizeOutboundText, sanitizeOutboundMessage };
