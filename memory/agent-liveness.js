'use strict';
/**
 * agent-liveness.js — 「cyx 的 claude 到底是在干活，还是在真卡死」的**唯一判据**。
 *
 * ## 为什么要有这个文件（2026-09-19 事故）
 *
 * watch.js 原先的判据只有一句：**cc-connect 会话最后一条是 lzt 的消息、且超过 3 分钟没回复，
 * 即判死锁 → 杀 claude + cc-connect → 回放那条消息**。
 *
 * 但一个 Claude Code 的 turn 经常**就是一整次长工具调用**。当时 cyx 正在跑
 * `New-Object -ComObject Word.Application` 批量转 PDF，`timeout: 600000`（10 分钟）。
 * 于是：3 分钟到 → 判死 → 杀 → 回放 → 同一段转换从头再来 → 3 分钟又到 → 再杀……
 * 8 轮空转，任务零进度（`pdf/mid/` 至今是空的），还积了 8 对孤儿 WINWORD/powershell。
 * transcript 实证：12:22:25Z / 12:27:23Z / 12:33:24Z / 12:38:24Z 四条一模一样的 PowerShell，
 * 间隔精确 5 分钟 = 冷却 + 判定。
 *
 * **判据错在"用时间猜状态"，而不是"看状态判状态"。** 真正的状态就写在 Claude Code 自己的
 * transcript 里：最后一条是 `assistant` 带 `tool_use` ⇒ 工具正在飞；带 `text` ⇒ 这一轮已说完。
 * 本模块把那个状态读出来，并按**阶段**给出该阶段的合理预算。
 *
 * ## 阶段预算表
 *
 * | 最后一条 transcript 记录                       | 阶段   | 预算                          |
 * |-----------------------------------------------|--------|-------------------------------|
 * | assistant 带 tool_use（取该工具的 timeout）    | tool   | timeout + 3min 余量（默认 2min→5min） |
 * | user 带 tool_result / user 是纯文本消息        | model  | 6min（ANTHROPIC_TIMEOUT 2min + 余量） |
 * | assistant 只有 text（这一轮说完了）            | idle   | 3min（沿用旧判据）            |
 * | 找不到 / 读不出 transcript                     | unknown| ok=false，交调用方兜底        |
 *
 * ## 约定
 *
 * - **本模块是纯函数式判据，不做任何写入、不杀任何进程**——杀不杀由 watch.js 决定。
 * - `ok === false` 表示**判不出**，不是"活着"。调用方对"判不出"必须保守（见 watch.js 注释）。
 * - 读取 transcript 只读**尾部 256KB**（实测那个 session 已 6.4MB，整读会拖慢 1 分钟一次的心跳）。
 *
 * 回归测试：`memory/agent-liveness.test.js`（require 同一份本文件）。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const PROJECTS_DIR_DEFAULT = path.join(os.homedir(), '.claude', 'projects');
const TAIL_BYTES = 256 * 1024;

const PHASE = {
  TOOL: 'tool',       // 工具调用在飞
  MODEL: 'model',     // 轮到模型说话（刚收到 tool_result 或用户消息）
  IDLE: 'idle',       // 这一轮已经说完，等新输入
  UNKNOWN: 'unknown', // 判不出
};

const TOOL_DEFAULT_TIMEOUT_MS = 120 * 1000; // Claude Code 的 Bash/PowerShell 默认 120s
const TOOL_MARGIN_MS = 180 * 1000;          // 工具返回后模型还要读结果、再想、再发下一条
const MODEL_BUDGET_MS = 6 * 60 * 1000;      // ANTHROPIC_TIMEOUT=120s + 余量
const IDLE_BUDGET_MS = 3 * 60 * 1000;       // 沿用旧判据：说完了却还没被 cc-connect 记上

// ── transcript 定位 ────────────────────────────────────────────────────────

/**
 * 在 ~/.claude/projects/ * /<id>.jsonl 里找这个 agent session 的 transcript。
 * Claude Code 按 cwd 分目录，我们不猜 slug（cyx-chat 的 slug 是 D--Claude-code-cyx-chat），
 * 直接扫所有子目录按文件名匹配——换目录/换机器都不会失效。
 * @returns {string|null} 绝对路径；多个命中取 mtime 最新的
 */
function findTranscript(agentSessionId, projectsDir = PROJECTS_DIR_DEFAULT) {
  if (!agentSessionId) return null;
  const name = `${agentSessionId}.jsonl`;
  let best = null;
  let bestM = -1;
  let subs = [];
  try { subs = fs.readdirSync(projectsDir); } catch { return null; }
  for (const sub of subs) {
    const p = path.join(projectsDir, sub, name);
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs > bestM) { bestM = st.mtimeMs; best = p; }
    } catch { /* 不在这个子目录 */ }
  }
  return best;
}

/**
 * 读文件尾部 maxBytes 字节，切成完整行。
 * - 首行若落在窗口边界上会被截断 → 丢掉；但若能解析成 JSON 就说明它是完整的，别误丢。
 * - 若整个窗口连一条完整的行都没装下（超大单行），**自动把窗口翻倍重读**，而不是返回空。
 *   返回空会让上层判成「判不出」，进而保守不处理 —— 那是把一次能判的机会白白丢掉。
 */
function readTailLines(file, maxBytes = TAIL_BYTES) {
  const st = fs.statSync(file);
  let bytes = Math.min(maxBytes, st.size);
  for (;;) {
    const buf = Buffer.alloc(bytes);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buf, 0, bytes, st.size - bytes); } finally { fs.closeSync(fd); }
    const lines = buf.toString('utf8').split('\n').filter(l => l.trim());
    if (st.size > bytes && lines.length) {
      let firstIsWhole = false;
      try { JSON.parse(lines[0]); firstIsWhole = true; } catch { /* 确实被截断了 */ }
      if (!firstIsWhole) lines.shift();
    }
    if (lines.length || bytes >= st.size) return lines;
    bytes = Math.min(st.size, bytes * 4); // 窗口没装下任何完整行 → 扩大重读
  }
}

/** 从后往前找第一条「有意义的」记录：跳过 system/summary 等旁路条目。 */
function lastMeaningfulEntry(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (!e || !e.type) continue;
    if (e.type !== 'assistant' && e.type !== 'user') continue;
    const c = e.message && e.message.content;
    if (c === undefined || c === null) continue;
    return e;
  }
  return null;
}

/** 从一条记录里判断阶段 + 该阶段预算。 */
function classify(entry) {
  const c = entry.message && entry.message.content;
  const blocks = Array.isArray(c) ? c : [{ type: typeof c === 'string' ? 'text' : 'unknown' }];
  const types = blocks.map(b => b && b.type);

  if (entry.type === 'assistant') {
    if (types.includes('tool_use')) {
      // 取该轮所有 tool_use 里最大的 timeout（Claude Code 的 Bash/PowerShell 入参里有 timeout）
      let t = 0;
      for (const b of blocks) {
        if (b && b.type === 'tool_use' && b.input && Number.isFinite(b.input.timeout)) {
          t = Math.max(t, Number(b.input.timeout));
        }
      }
      const budgetMs = (t > 0 ? t : TOOL_DEFAULT_TIMEOUT_MS) + TOOL_MARGIN_MS;
      const names = blocks.filter(b => b && b.type === 'tool_use').map(b => b.name).join(',');
      return { phase: PHASE.TOOL, budgetMs, detail: `工具在飞: ${names || '?'} timeout=${t || TOOL_DEFAULT_TIMEOUT_MS}ms` };
    }
    if (types.includes('text')) {
      return { phase: PHASE.IDLE, budgetMs: IDLE_BUDGET_MS, detail: '这一轮已说完（最后一条是 assistant 文本）' };
    }
    // 只有 thinking：模型还在写
    return { phase: PHASE.MODEL, budgetMs: MODEL_BUDGET_MS, detail: '模型正在生成（最后一条是 thinking）' };
  }

  // entry.type === 'user'
  if (types.includes('tool_result')) {
    return { phase: PHASE.MODEL, budgetMs: MODEL_BUDGET_MS, detail: '工具已返回，轮模型说话' };
  }
  return { phase: PHASE.MODEL, budgetMs: MODEL_BUDGET_MS, detail: '刚收到用户消息，轮模型说话' };
}

function entryTimeMs(entry, fallback) {
  const t = entry && entry.timestamp ? Date.parse(entry.timestamp) : NaN;
  return Number.isFinite(t) ? t : fallback;
}

// ── 主判据 ─────────────────────────────────────────────────────────────────

/**
 * @param {object} o
 * @param {string} o.agentSessionId  cc-connect 会话里的 agent_session_id
 * @param {string} [o.projectsDir]   ~/.claude/projects 覆盖（测试用）
 * @param {string} [o.transcript]    直接指定 transcript 路径（测试用，优先于 agentSessionId）
 * @param {number} [o.now]
 * @returns {{ok:boolean, alive:boolean, phase:string, budgetMs:number, ageMs:number,
 *            remainingMs:number, detail:string, transcript:string|null}}
 *   ok=false ⇒ **判不出**（不是"活着"）。alive 在 ok=false 时恒为 true，调用方须另行兜底。
 */
function judgeAgentLiveness({ agentSessionId, projectsDir, transcript, now = Date.now() } = {}) {
  const miss = (detail) => ({
    ok: false, alive: true, phase: PHASE.UNKNOWN, budgetMs: 0,
    ageMs: -1, remainingMs: -1, detail, transcript: null,
  });

  let file = transcript || null;
  if (!file) file = findTranscript(agentSessionId, projectsDir);
  if (!file || !fs.existsSync(file)) return miss('找不到 transcript（agent_session_id 缺失或文件已清理）');

  let lines, st;
  try {
    st = fs.statSync(file);
    lines = readTailLines(file);
  } catch (e) {
    return miss(`transcript 读取失败: ${e.message}`);
  }
  if (!lines.length) return miss('transcript 为空');

  const entry = lastMeaningfulEntry(lines);
  if (!entry) return miss('transcript 尾部没有可用的 assistant/user 记录');

  const cls = classify(entry);
  const tsMs = entryTimeMs(entry, st.mtimeMs);
  const ageMs = Math.max(0, now - tsMs);
  return {
    ok: true,
    alive: ageMs < cls.budgetMs,
    phase: cls.phase,
    budgetMs: cls.budgetMs,
    ageMs,
    remainingMs: cls.budgetMs - ageMs,
    detail: cls.detail,
    transcript: file,
  };
}

module.exports = {
  judgeAgentLiveness,
  findTranscript,
  readTailLines,
  lastMeaningfulEntry,
  classify,
  PHASE,
  TOOL_DEFAULT_TIMEOUT_MS,
  TOOL_MARGIN_MS,
  MODEL_BUDGET_MS,
  IDLE_BUDGET_MS,
  TAIL_BYTES,
  PROJECTS_DIR_DEFAULT,
};
