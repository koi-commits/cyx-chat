// distill 拆分（M4.1）— API 层：deepseek 调用封装。
// 依赖 fetch-timeout（外部模块）。settings.json 在模块加载时读一次。
//
// ⚠️ 预算与 thinking 共用（2026-09-19 RC4）：deepseek-v4-flash **强制输出 thinking**，
// 思考与正文**共享同一个 max_tokens 额度**。思考一旦吃光预算，响应就 stop_reason='max_tokens'
// 且**只剩 thinking 块、没有 text 块** —— 旧代码的 `content.find(b => b.type === 'text')`
// 返回 undefined，callClaude 返回 ''，与"模型没话说"**完全同形**：上层合理地判成
// "无新事实，跳过"，distill 退出码仍是 0 ⇒ 记忆静默冻结。
// 实证：memory-index.json 停在 09-11、8 天没更新，期间退出码一直是 0、watch 从没报警；
// 同预算 4000 连打 6 次有 1 次静默返回空（`.scratch/probe-thinking-budget.js`）。
//
// 现在的三条防线：
//   ① 默认预算 32000 —— 数值来自实测，不是拍的：同一份提取 prompt（日志末尾 300 行 / 10805 字符）
//      连打三次，out_tok = 2399 / 6828 / 4055，**同一输入波动近 3 倍**；而 2026-09-19 缺口补提炼里
//      出现过 `响应被 max_tokens=16000 截断`（= 8000 起手 → 翻倍仍不够）⇒ 有的运行 >16000。
//      8000 那条"实测 0/6 截断、是安全值"的旧结论就是被这条长尾打穿的（旧注释已按证据推翻）。
//      上限本身不花钱（max_tokens 是**上限不是计费量**，短响应按实际生成量计），且实测服务端
//      连 128000 都接受（`.scratch/probe-budget-ceiling.js`）⇒ 余量给足远比再被截断一次划算。
//   ② 认出截断（stop_reason==='max_tokens'）→ 预算翻倍**重试一次**（32000 → 64000）；
//   ③ 仍截断就**抛错** —— 让 distill 退出码非零。watch.js 的 `code === 0` 判据
//      （RC2 修的）只有在"失败会响"的前提下才有意义；watch 侧还有失败退避兜住重试节奏。

const fs = require('fs');
const { fetchWithTimeout } = require('../fetch-timeout');
const { paths } = require('../../config/identity');

const settings = JSON.parse(fs.readFileSync(
  paths.claudeSettings, 'utf8'
));
const BASE_URL = settings.env.ANTHROPIC_BASE_URL || 'https://api.deepseek.com/anthropic';
const API_KEY = settings.env.ANTHROPIC_AUTH_TOKEN;
const MODEL = 'deepseek-v4-flash';

// 默认输出预算（思考 + 正文共享）。32000 的来历见文件头 ①。
const DEFAULT_MAX_TOKENS = 32000;
// 长材料合并（碎片合并）专用预算（2026-09-19，lzt 批）。
// 实测 09-19 缺口补提炼的碎片合并阶段（该轮共 8 次合并）：8000 下截断 11 次，
// **6 次成功、2 次连 16000 也不够**（`合并 "cyx" 失败: 响应被 max_tokens=16000 截断`，另一次 "lzt"）。
// 碎片条数不是唯一预测因子 —— "cyx" 219 条那次反而成功了，真正的变量是**思考长度**。
// 为什么这个 prompt 特别吃预算：输入动辄两三百条碎片（"cyx" 219 条 / "cyx↔lzt" 194 条），
// 而思考是强制的、思考长度随材料量涨；可输出本身很短（要求 1-2 条 60-200 字叙事 ≈ 几百 token）
// ⇒ 8000 全被思考吃光，正文一个 token 都没轮到。
// 关键：**max_tokens 是上限、不是计费量** —— 短响应按实际生成量计费，抬高上限本身不花钱，
// 白花的只有那次被丢弃的截断调用。所以这里直接把上限给够，省掉每次一次完整空转。
// 仍保留翻倍重试兜底：台阶随默认预算一起抬到 **48000 → 96000**（此前 16000 → 32000）。
// 为什么是 48000：它栽在 16000 上（8 次里 2 次），而同一输入的思考长度实测能差 3 倍
// （`.scratch/probe-budget-ceiling.js`：2399 / 6828 / 4055 out_tok），余量必须按长尾给。
// 服务端连 128000 都接受，抬到 48000 纯是"上限"，不长材料不花钱。
// 那 2 次失败**大概率**能被兜住 —— 但这是推断，**未实测**（没再跑一遍 219 条的合并来复现）。
// 抬上限只是抬天花板；思考随材料量增长的根子没动，真要根治得把大实体**分批合并**（改合并语义，未做）。
const CONSOLIDATE_MAX_TOKENS = 48000;
// 截断后的重试：预算 ×2。仍截断说明输出真的超长，该报错而不是无上限地加码。
const RETRY_MULTIPLIER = 2;
const MAX_ATTEMPTS = 2;

// 单次请求 → 原始 data（fetchImpl 可注入，测试不真发网络请求）。
async function post(prompt, maxTokens, fetchImpl) {
  const res = await fetchWithTimeout(`${BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }]
    })
  }, undefined, fetchImpl);
  const data = await res.json();
  if (!res.ok) throw new Error(`${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// 取正文：content 可能是纯字符串（旧格式）或块数组。截断时**没有** text 块 → 空串。
function extractText(data) {
  if (typeof data.content === 'string') return data.content;
  const textBlock = Array.isArray(data.content) ? data.content.find(b => b.type === 'text') : null;
  return textBlock?.text || '';
}

// 带预算重试的调用：截断 → 翻倍重试一次 → 仍截断抛错（绝不静默返回空串）。
async function callWithBudget(prompt, maxTokens, fetchImpl) {
  let budget = maxTokens;
  for (let attempt = 1; ; attempt++) {
    const data = await post(prompt, budget, fetchImpl);
    if (data.stop_reason !== 'max_tokens') return extractText(data);
    if (attempt >= MAX_ATTEMPTS) {
      throw new Error(
        `响应被 max_tokens=${budget} 截断（thinking 吃光预算），重试 ${MAX_ATTEMPTS} 次仍截断。` +
        `拒绝静默返回空串——旧行为会把"截断"当成"模型没话说"，让记忆无声冻结。`
      );
    }
    const next = budget * RETRY_MULTIPLIER;
    console.warn(`[api] 响应被 max_tokens=${budget} 截断（仅剩 thinking 块），放大到 ${next} 重试...`);
    budget = next;
  }
}

async function callClaude(prompt, fetchImpl) {
  return callWithBudget(prompt, DEFAULT_MAX_TOKENS, fetchImpl);
}

// 小参数版本（分类/saga/生命周期 等轻量调用）——留独立的 maxTokens 入参只为将来能收紧，
// ⚠️ **别往下调**：思考是强制的，预算低于该 prompt 的思考长度就是抛硬币，而截断的表现是
// "空输出 → 静默降级/保留旧文"，正是 RC4 的家族病。旧注释说"实测峰值约 4500 token"，
// 那是**单一 prompt 单次**的量；实测同一份提取 prompt 三次是 2399 / 6828 / 4055，
// 而 09-19 真跑时有的运行连 16000 都不够 ⇒ 默认值（32000）是当前唯一有依据的下限。
async function callClaudeSmall(prompt, maxTokens = DEFAULT_MAX_TOKENS, fetchImpl) {
  return callWithBudget(prompt, maxTokens, fetchImpl);
}

module.exports = { callClaude, callClaudeSmall, DEFAULT_MAX_TOKENS, CONSOLIDATE_MAX_TOKENS };
