'use strict';
// token-binding.js — 「auth_token 到底有没有绑上 cyx 的 QQ 号」的判据
//（watch.js 与回归测试共用同一份；**只读**，绝不写/复制/打印 token）
//
// 背景（2026-09-15 定位；这一条坏了 5 天，监控全程报"正常"）：
//   签名服务按 token 的 allowed_uins 放行。列表为空时 /api/sign/* 一律 403
//   （server body：`uin <uin> not in your allowed list; bot must wtlogin.login first`），
//   LLBot 的 acquireSignToken 把这个 403 **静默降级成空 sign token** → 包不带签名 → QQ 回
//   `retCode=-10003 身份验证失败，请你重新登录` → LLBot **误报成「Saved session expired，请扫码」**。
//   ⚠️ "会话过期"这个假象把 会话被作废 / guid / 被顶号 / 网络 四条路全带偏过一遍，
//      唯独没人想到去看**服务端的一个配置字段**。判据就一个：allowed_uins 是不是空的。
//   绑定的唯一入口是「用这个 token 登录一次 Bot」（manager 端只有 list + unbind，**没有 bind**），
//   所以空列表 = 死锁：不绑就登不上，登不上就绑不了 —— 只能扫一次码破局，绑上后一劳永逸。
//
// 这个模块的用处：**赶在它死之前**去问服务端一句，而不是等 LLBot 把 403 翻译成"会话过期"。
//   它是唯一一条**主动**判据 —— watch.js 里另外三套（sign 过期 / 死会话 / 登录态）都是
//   "看日志里出了什么"，只在故障已经发生后才响；这一条是"直接问服务端现在什么状态"。
//
// ⚠️ 三档要喊人、三档不许喊：
//   bound          绑定正常 —— 唯一静默的一档
//   empty          allowed_uins 是空数组 —— 本次事故本体，唯一出路是扫码
//   other          列表非空但没有 cyx —— 这个 token 是别的号的（换 token 时可能撞上）
//   token-invalid  401/403 —— token 本身失效/被吊销（**旧 token 被判死刑就长这样**）
//   no-token       文件不在或为空
//   unknown        超时/断网/Clash 没开/响应不是 JSON —— **绝不许升级成故障**
//   （unknown 单独成一档是刻意的：这个检查要在开机、断网、Clash 重启的各种时刻活下来，
//    一旦把"问不到"当成"没绑"，它自己就会变成新的假警报源。）

const fs = require('fs');

const SIGN_INFO_URL = 'https://api-auth.luckylillia.com/api/sign/info';
const DEFAULT_TOKEN_PATH = 'D:/LLBot/bin/llbot/data/auth_token.txt';
const DEFAULT_TIMEOUT_MS = 10_000;

// 「下次什么时候再问」—— 单列出来是因为它不是判据，是**策略**，而且踩过坑（2026-09-15 冷启动实测）：
//   开机那一刻网络还没起来（LLBot 自己同屏也在报 `[Sign] auth_token 校验网络失败, 15s 后重试`），
//   守卫问了个 unknown。当时的写法是「距上次问超过一小时才问」，而额度在**发请求前**就扣掉了——
//   于是冷启动那一枪必然落空，守卫瞎整整一小时。而冷启动恰好是最需要它的场景：绑定坏了，
//   你双击完 start.bat 正等着它提醒，它却要到 07:50 才开口。
//   所以：**额度在拿到结果之后才定**，unknown 档只短退避重问，绝不占整点。
const BINDING_INTERVAL_MS = 60 * 60 * 1000;   // 正常档：一小时一问（外网请求，再密没必要）
const BINDING_RETRY_MS = 5 * 60 * 1000;       // unknown 档：5 分钟后再问（开机网络几十秒就绪，5 分钟绰绰有余）

// now 时刻拿到 state 这一档的结果 → 下次允许问的时刻。纯函数，测试直接打这里。
function nextAskAt(now, state, { intervalMs = BINDING_INTERVAL_MS, retryMs = BINDING_RETRY_MS } = {}) {
  return now + (state === 'unknown' ? retryMs : intervalMs);
}

// 纯判据：响应 JSON + 期望的 QQ 号 → { state, uins, detail }。不碰网络、不碰磁盘，测试直接打这里。
function judgeBinding(payload, expectedUin) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.allowed_uins)) {
    return { state: 'unknown', uins: null, detail: '响应里没有 allowed_uins 字段' };
  }
  const uins = payload.allowed_uins;
  const want = Number(expectedUin);

  if (uins.length === 0) {
    return { state: 'empty', uins, detail: 'allowed_uins 是空数组（没绑任何 QQ 号）' };
  }
  if (!uins.map(Number).includes(want)) {
    return { state: 'other', uins, detail: `allowed_uins = [${uins.join(', ')}]，不含 ${want}` };
  }
  return { state: 'bound', uins, detail: `allowed_uins = [${uins.join(', ')}]，已含 ${want}` };
}

// 读 token 文件（只读原址，不复制）→ 问 /api/sign/info → 判据。任何一步失败都归到上面那六档之一，
// 绝不 throw：调用方是 watch.js 的健康检查循环，这里抛出去会把整轮体检带崩。
async function checkTokenBinding({
  tokenPath = DEFAULT_TOKEN_PATH,
  expectedUin,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
} = {}) {
  let token;
  try {
    token = fs.readFileSync(tokenPath, 'utf8').trim();
  } catch (e) {
    return { state: 'no-token', uins: null, detail: `${tokenPath} 读不到（${e.code || e.message}）` };
  }
  if (!token) {
    return { state: 'no-token', uins: null, detail: `${tokenPath} 是空的` };
  }

  let res;
  try {
    res = await fetchImpl(SIGN_INFO_URL, {
      headers: { Authorization: `Bearer ${token}` },   // token 只进这一行请求头，不落盘、不进日志
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const code = e && e.cause && e.cause.code ? ` ${e.cause.code}` : '';
    return { state: 'unknown', uins: null, detail: `请求失败（${e.name || 'Error'}${code}）— 断网/Clash 没开都会到这，按未知处理` };
  }

  if (res.status === 401 || res.status === 403) {
    return { state: 'token-invalid', uins: null, detail: `HTTP ${res.status} — token 本身失效或被吊销` };
  }
  if (!res.ok) {
    return { state: 'unknown', uins: null, detail: `HTTP ${res.status}` };
  }

  let payload;
  try {
    payload = await res.json();
  } catch (e) {
    return { state: 'unknown', uins: null, detail: '响应不是 JSON' };
  }
  return judgeBinding(payload, expectedUin);
}

module.exports = {
  judgeBinding, checkTokenBinding, nextAskAt,
  SIGN_INFO_URL, DEFAULT_TOKEN_PATH,
  BINDING_INTERVAL_MS, BINDING_RETRY_MS,
};
