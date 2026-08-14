'use strict';
// fetch 超时包装（issue 05）—— distill 调 deepseek API 必须有时限，API 挂起不能永久冻结记忆演化。
// AbortSignal.timeout 到期自动 abort → 真实 fetch 抛 AbortError → 上层 main().catch 捕获 → 进程退出（exit 1）。
// 超时后 watch.js 的 child.on('exit') 重置 distilling 标记（但不重置 unDistilled），下次五重触发重跑；
// distill 无中间态写盘（API 全在写盘前，写盘走 tmp→rename 原子写），失败即干净退出。
// fetchImpl 可注入——测试传假 fetch，不真发网络请求。

const FETCH_TIMEOUT_MS = 120_000; // 2 分钟，对齐 cc-connect 侧 ANTHROPIC_TIMEOUT=120000

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = fetch) {
  return fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

module.exports = { fetchWithTimeout };
