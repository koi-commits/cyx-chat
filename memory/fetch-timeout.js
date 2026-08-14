'use strict';
// fetch 超时包装（issue 05）—— distill 调 deepseek API 必须有时限，API 挂起不能永久冻结记忆演化。
// AbortSignal.timeout 到期自动 abort → 真实 fetch 抛 AbortError → 上层 main().catch 捕获 → 进程退出（exit 1）。
// 超时后 watch.js 的 child.on('exit') 重置 distilling 标记（但不重置 unDistilled），下次五重触发重跑；
// distill 无中间态写盘（API 全在写盘前，写盘走 tmp→rename 原子写），失败即干净退出。
// fetchImpl 可注入——测试传假 fetch，不真发网络请求。

const FETCH_TIMEOUT_MS = 120_000; // 2 分钟，对齐 cc-connect 侧 ANTHROPIC_TIMEOUT=120000

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = fetch) {
  // 若调用方已传 signal，则与超时 signal 合并（任一 abort 即中止），而非静默覆盖丢掉外部取消。
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  return fetchImpl(url, { ...options, signal });
}

module.exports = { fetchWithTimeout };
