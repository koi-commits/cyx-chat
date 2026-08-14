'use strict';
// 出站净化（可独立测试）—— 从 filter.js 抽出，供单测直接 require（不启动服务器）。
// 硬规则：状态栏 + 工具调用 JSON + 全角动作括号一律剥；💭 思考链保留；永不 throw（fail-open，不丢消息）。

// 状态栏：*deepseek-v4-flash · out N · in M cw C cr R · ctx P%\n<工作目录>*（Claude Code 内置多行格式）
// 或旧版 **hash · out N · in M**。判定：行首 `*` 且该行含 ·/out/ctx/cw/cr/hash → 从该行剥到串尾。
const FOOTER_RE = /\n\*{1,2}[^\n]*(?:·|\b(?:out|ctx|cw|cr|hash)\b)[^\n]*[\s\S]*$/;

// 全角括号动作描写（模型把动作夹进回复）
const BRACKET_RE = /（[^）]*）/g;

// 工具调用 JSON：模型偶尔把工具调用写成 JSON 串进回复（如 {\n  "command": ...}）。
// 剥掉单层 JSON 对象块（无嵌套大括号、不跨真实换行），保留前后正文；非贪婪避免误吞正文。
const TOOL_JSON_RE = /\{[^{}\r\n]*"(?:command|tool|tool_name|tool_use|input|args|file_path|path)"[^{}\r\n]*\}/g;

// 剥单段文本：工具 JSON → 动作括号 → 状态栏，trim。任何异常 → 原样返回（fail-open）。
function sanitizeOutboundText(text) {
  if (typeof text !== 'string') return text;
  try {
    return text
      .replace(TOOL_JSON_RE, '')
      .replace(BRACKET_RE, '')
      .replace(FOOTER_RE, '')
      .trim();
  } catch {
    return text;
  }
}

// 剥整条出站 message（string 或 OneBot array）。array 逐 text 段剥 + 剥空段移除（空文本段发 QQ 会报错）。
function sanitizeOutboundMessage(message) {
  if (typeof message === 'string') return sanitizeOutboundText(message);
  if (Array.isArray(message)) {
    return message
      .map((s) => {
        if (s && s.type === 'text' && typeof s.data?.text === 'string') {
          return { ...s, data: { ...s.data, text: sanitizeOutboundText(s.data.text) } };
        }
        return s;
      })
      .filter((s) => !(s && s.type === 'text' && !String(s.data?.text ?? '').trim()));
  }
  return message;
}

module.exports = { sanitizeOutboundText, sanitizeOutboundMessage, FOOTER_RE, BRACKET_RE, TOOL_JSON_RE };
