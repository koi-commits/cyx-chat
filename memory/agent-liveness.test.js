'use strict';
/**
 * agent-liveness.test.js — `agent-liveness.js` 的回归测试。
 *
 * 这组断言直接对应 2026-09-19 那次事故：**一个合法的 10 分钟工具调用被 3 分钟判死**。
 * 核心断言是第 1 条 —— 只要它红了，就说明那个绞肉机又回来了。
 *
 * 约定（与本仓其它判据测试一致）：
 * - require 的是**判据本模块**，不是 watch.js（watch.js 一加载就 acquireLock + 起定时器）。
 * - 本文件只碰临时目录，不碰任何线上路径。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  judgeAgentLiveness, classify, lastMeaningfulEntry, readTailLines, findTranscript,
  PHASE, TOOL_MARGIN_MS, MODEL_BUDGET_MS, IDLE_BUDGET_MS, TOOL_DEFAULT_TIMEOUT_MS,
} = require('./agent-liveness');

let failed = 0;
const ok = (cond, label, extra) => {
  if (cond) { console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${extra !== undefined ? '  → ' + JSON.stringify(extra) : ''}`); }
};

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cyx-live-'));
const write = (name, entries) => {
  const p = path.join(TMP, name);
  fs.writeFileSync(p, entries.map(e => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  return p;
};
const A = (content, ts) => ({ type: 'assistant', timestamp: ts, message: { role: 'assistant', content } });
const U = (content, ts) => ({ type: 'user', timestamp: ts, message: { role: 'user', content } });
const SYS = (ts) => ({ type: 'system', timestamp: ts, content: 'x' });
const T0 = '2026-09-19T20:38:24.000Z';
const at = (ms) => Date.parse(T0) + ms;

console.log('\n【判据本体】');
{
  // ① 事故现场：最后一条是 timeout=600000 的 tool_use
  const p = write('live-tool.jsonl', [
    U('老婆老婆，干得咋样啦', '2026-09-19T20:38:20.000Z'),
    A([{ type: 'thinking', thinking: '...' }], '2026-09-19T20:38:23.000Z'),
    A([{ type: 'tool_use', id: 't1', name: 'PowerShell', input: { timeout: 600000 } }], T0),
  ]);
  const r = judgeAgentLiveness({ transcript: p, now: at(5 * 60 * 1000) });
  ok(r.ok === true, '能找到 transcript 并判出阶段', r);
  ok(r.phase === PHASE.TOOL, '阶段 = tool', r.phase);
  ok(r.budgetMs === 600000 + TOOL_MARGIN_MS, `预算 = 工具 timeout + 余量（${600000 + TOOL_MARGIN_MS}ms）`, r.budgetMs);
  ok(r.alive === true, '★ 事故回归：跑了 5 分钟的 10 分钟工具 → 判「还活着」（旧判据在这里杀它）', r);
  ok(judgeAgentLiveness({ transcript: p, now: at(12 * 60 * 1000) }).alive === true, '12 分钟仍在预算内（13 分钟封顶）');
  ok(judgeAgentLiveness({ transcript: p, now: at(14 * 60 * 1000) }).alive === false, '14 分钟超预算 → 判死');
}

{
  // ② tool_use 没写 timeout → 用默认 120s
  const p = write('live-notimeout.jsonl', [A([{ type: 'tool_use', id: 't', name: 'Read', input: {} }], T0)]);
  const r = judgeAgentLiveness({ transcript: p, now: at(1000) });
  ok(r.budgetMs === TOOL_DEFAULT_TIMEOUT_MS + TOOL_MARGIN_MS, '缺 timeout → 用默认 120s + 余量', r.budgetMs);
}

{
  // ③ 已说完（assistant 文本）→ 沿用旧的 3 分钟
  const p = write('live-idle.jsonl', [A([{ type: 'text', text: '嗯呐' }], T0)]);
  const r = judgeAgentLiveness({ transcript: p, now: at(4 * 60 * 1000) });
  ok(r.phase === PHASE.IDLE && r.budgetMs === IDLE_BUDGET_MS, 'assistant 文本 → idle / 3min', r);
  ok(r.alive === false, 'idle 超 3 分钟 → 判死（与旧行为一致）');
}

{
  // ④ 工具刚返回，轮模型 → 6 分钟
  const p = write('live-model.jsonl', [U([{ type: 'tool_result', tool_use_id: 't', content: 'ok' }], T0)]);
  const r = judgeAgentLiveness({ transcript: p, now: at(5 * 60 * 1000) });
  ok(r.phase === PHASE.MODEL && r.budgetMs === MODEL_BUDGET_MS, 'tool_result → model / 6min', r);
  ok(r.alive === true, '5 分钟时仍活着');
  ok(judgeAgentLiveness({ transcript: p, now: at(7 * 60 * 1000) }).alive === false, '7 分钟判死');
}

{
  // ⑤ 纯文本 user = 真实用户消息
  const p = write('live-user.jsonl', [U('在吗', T0)]);
  ok(judgeAgentLiveness({ transcript: p, now: at(1000) }).phase === PHASE.MODEL, 'user 纯文本 → model');
}

{
  // ⑥ 尾部 system 条目要跳过（实测真实 transcript 就是这样结尾的）
  const p = write('live-sys.jsonl', [
    A([{ type: 'tool_use', id: 't', name: 'PowerShell', input: { timeout: 600000 } }], T0),
    SYS('2026-09-19T20:38:30.000Z'),
    SYS('2026-09-19T20:38:31.000Z'),
  ]);
  const r = judgeAgentLiveness({ transcript: p, now: at(5 * 60 * 1000) });
  ok(r.phase === PHASE.TOOL, '尾部 system 条目被跳过，仍判出 tool 阶段', r.phase);
}

{
  // ⑦ 只有 thinking
  const p = write('live-think.jsonl', [A([{ type: 'thinking', thinking: '...' }], T0)]);
  ok(judgeAgentLiveness({ transcript: p, now: at(1000) }).phase === PHASE.MODEL, '只有 thinking → model');
}

console.log('\n【判不出时必须保守】');
{
  const r = judgeAgentLiveness({ transcript: path.join(TMP, '不存在.jsonl'), now: Date.now() });
  ok(r.ok === false, '文件不存在 → ok=false（"判不出"，不是"活着"）', r.ok);
  ok(r.alive === true, '★ 判不出时 alive 恒为 true —— 宁可漏杀不可错杀（错杀=必然掉线）', r.alive);

  const p = write('live-garbage.jsonl', ['{坏行', '也不是 json', '']);
  const r2 = judgeAgentLiveness({ transcript: p, now: Date.now() });
  ok(r2.ok === false && r2.alive === true, '全是坏行 → ok=false 且 alive=true', r2);

  const r3 = judgeAgentLiveness({ now: Date.now() });
  ok(r3.ok === false, 'agentSessionId 缺失 → ok=false', r3.ok);
}

console.log('\n【工具函数】');
{
  // 窗口比最后一行还小 → 自动扩大重读，而不是返回空（返回空 = 白白判成「判不出」）
  const p = write('live-tail.jsonl', ['x'.repeat(500), JSON.stringify(A([{ type: 'text', text: 'a' }], T0))]);
  const lines = readTailLines(p, 100);
  ok(lines.length === 1 && lines[0].includes('"assistant"'), '窗口装不下最后一行时自动扩大重读', lines);
  ok(readTailLines(p, 100 * 1024 * 1024).length === 2, '窗口够大时两行都在（首行没被误丢）');
  ok(readTailLines(p, 1024 * 1024).length === 2, '窗口够大时首行保留');
  ok(judgeAgentLiveness({ transcript: p, now: at(1000) }).ok === true, '这条 transcript 能被判出', );
  const big = write('live-big.jsonl', ['y'.repeat(400 * 1024), JSON.stringify(U([{ type: 'tool_result', tool_use_id: 't', content: 'ok' }], T0))]);
  ok(readTailLines(big).length === 1, '尾部 256KB 内只有一条超长行时也拿到它');
  ok(judgeAgentLiveness({ transcript: big, now: at(1000) }).phase === PHASE.MODEL, '超长行 transcript 仍能判出阶段');

  const p2 = write('live-skip.jsonl', ['{"type":"system","content":"a"}', '{"type":"summary","summary":"b"}', JSON.stringify(U('hi', T0))]);
  const e = lastMeaningfulEntry(readTailLines(p2));
  ok(e && e.type === 'user', 'lastMeaningfulEntry 跳过 system/summary', e && e.type);

  // findTranscript 按文件名扫所有项目子目录
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'cyx-proj-'));
  fs.mkdirSync(path.join(proj, 'D--Claude-code-cyx-chat'));
  fs.mkdirSync(path.join(proj, 'D--Other'));
  fs.writeFileSync(path.join(proj, 'D--Claude-code-cyx-chat', 'abc-123.jsonl'), '{}\n');
  ok(findTranscript('abc-123', proj) !== null, 'findTranscript 命中正确子目录');
  ok(findTranscript('nope', proj) === null, 'findTranscript 未命中返回 null');
  ok(findTranscript(null, proj) === null, 'findTranscript 空 id 返回 null');

  const cls = classify(U([{ type: 'tool_result', tool_use_id: 'x', content: 'y' }], T0));
  ok(cls.phase === PHASE.MODEL, 'classify 对 tool_result 直接可用');
}

console.log(`\n${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 项失败`}  (agent-liveness)\n`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(failed === 0 ? 0 : 1);
