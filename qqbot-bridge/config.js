'use strict';

// 桥的配置装载。
//
// 两条原则：
// ① 凭据独立 —— AppID/AppSecret 放 cyx-chat 自己的配置区（qqbot-bridge/credentials.json），
//    不读 Hermes 的 .env，两条链路不共享配置。
// ② 两个外部地址可被环境变量覆盖 —— 腾讯 API base 与腾讯 WS URL。这既是测试的立足点
//    （e2e 用假腾讯），也是切沙箱/正式环境的开关。

const fs = require('fs');
const path = require('path');
const identity = require('../config/identity');

const BRIDGE_DIR = __dirname;

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

function loadCredentials(credPath, env) {
  let file = {};
  if (credPath && fs.existsSync(credPath)) {
    try {
      file = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    } catch (e) {
      throw new Error(`[config] credentials.json 解析失败 ${credPath}: ${e.message}`);
    }
  }
  const appId = String(env.QQ_APP_ID || file.appId || file.app_id || '').trim();
  const clientSecret = String(env.QQ_CLIENT_SECRET || file.clientSecret || file.client_secret || '').trim();
  return { appId, clientSecret };
}

function loadConfig(env = process.env) {
  const dataDir = env.QQBOT_DATA_DIR || path.join(BRIDGE_DIR, 'data');
  const credPath = env.QQBOT_CREDENTIALS || path.join(BRIDGE_DIR, 'credentials.json');
  const { appId, clientSecret } = loadCredentials(credPath, env);

  return {
    appId,
    clientSecret,
    credentialsPath: credPath,

    // 腾讯侧外部地址（规格要求这两个必须可覆盖）
    tokenUrl: env.QQBOT_TOKEN_URL || 'https://bots.qq.com/app/getAppAccessToken',
    apiBase: env.QQBOT_API_BASE || 'https://api.sgroup.qq.com',
    wsUrl: env.QQBOT_WS_URL || '', // 留空 → 用 apiBase + /gateway 发现

    // OneBot 侧（filter.js 是客户端，桥是服务端；方向不能弄反）
    onebotHost: env.QQBOT_ONEBOT_HOST || '127.0.0.1',
    onebotPort: num(env.QQBOT_ONEBOT_PORT, identity.ports.llbot),

    // 被动/主动状态机
    passiveWindowMs: num(env.QQBOT_PASSIVE_WINDOW_MS, 60 * 60 * 1000),
    passiveMaxReplies: num(env.QQBOT_PASSIVE_MAX_REPLIES, 4),

    // 身份
    lztQq: String(identity.qq.lzt),
    cyxQq: String(identity.qq.cyx),
    identityMapPath: env.QQBOT_IDENTITY_MAP || path.join(dataDir, 'identity-map.json'),
    lztOpenid: env.QQBOT_LZT_OPENID || '',

    dataDir,
    logFile: env.QQBOT_LOG_FILE || path.join(BRIDGE_DIR, 'logs', 'bridge.log'),
    mediaDir: env.QQBOT_MEDIA_DIR || path.join(dataDir, 'media'),

    apiTimeoutMs: num(env.QQBOT_API_TIMEOUT_MS, 30000),
    uploadTimeoutMs: num(env.QQBOT_UPLOAD_TIMEOUT_MS, 120000),
    reconnectBackoffMs: [2, 5, 10, 30, 60].map((s) => s * 1000),
    maxReconnectAttempts: num(env.QQBOT_MAX_RECONNECT, 100),
  };
}

module.exports = { loadConfig, loadCredentials, BRIDGE_DIR };
