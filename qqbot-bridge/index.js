'use strict';

// qqbot-bridge 入口：把两侧接起来。
//
//   filter.js ──ws──▶ :3001（本进程）  ──▶  腾讯官方 REST / WSS  ──▶  lzt 的 QQ
//
// 它只做翻译：鉴权、长连接、收发、媒体上传、身份映射、被动/主动降级。
// 大脑（cc-connect → Claude Code → deepseek）与记忆库全在 filter.js 下游，不受影响。

const path = require('path');
const { loadConfig } = require('./config');
const { Logger } = require('./log');
const { IdentityMap } = require('./identity-map');
const { PassiveGuard } = require('./passive');
const { TokenManager } = require('./token');
const { QQRest } = require('./rest');
const { Gateway } = require('./gateway');
const { Bridge } = require('./bridge');
const { OneBotServer } = require('./onebot-server');

function createBridge(config, { log, fetchImpl, WebSocketImpl } = {}) {
  const logger = log || new Logger({ file: config.logFile });
  const identity = new IdentityMap({
    path: config.identityMapPath,
    lztQq: config.lztQq,
    cyxQq: config.cyxQq,
    lztOpenid: config.lztOpenid,
  });
  const passive = new PassiveGuard({ windowMs: config.passiveWindowMs, maxReplies: config.passiveMaxReplies });
  const tokens = new TokenManager({
    tokenUrl: config.tokenUrl,
    appId: config.appId,
    clientSecret: config.clientSecret,
    timeoutMs: config.apiTimeoutMs,
    fetchImpl,
  });
  const rest = new QQRest({ apiBase: config.apiBase, tokens, timeoutMs: config.apiTimeoutMs, fetchImpl, log: logger });
  const gateway = new Gateway({ config, tokens, rest, log: logger, WebSocketImpl });
  const bridge = new Bridge({ config, rest, identity, passive, log: logger, fetchImpl });

  const server = new OneBotServer({
    host: config.onebotHost,
    port: config.onebotPort,
    log: logger,
    onAction: (req) => bridge.handleAction(req),
    healthProvider: () => ({
      gateway: { connected: gateway.connected, sessionId: gateway.sessionId, lastSeq: gateway.lastSeq },
      onebotClients: server.clientCount,
      identity: { lztOpenid: identity.lztOpenid, bound: identity.boundCount },
      // 被动额度还剩几条、窗口开着没有 —— "为什么这条降级成主动"要能从这儿直接看出来
      passive: passive.state(identity.lztOpenid, Date.now()),
      activeSendFailures: bridge.activeSendFailures.slice(-3),
    }),
    mediaResolver: {
      image: async (file) => {
        if (/^https?:\/\//i.test(String(file))) return { file };
        throw new Error(`无可用 URL 的图片: ${file}`);
      },
      file: async (file) => ({
        file: String(file),
        url: String(file),
        filename: path.basename(String(file).split('?')[0]),
      }),
    },
  });

  gateway.on('event', (evt) => {
    let event;
    try {
      event = bridge.handleInbound(evt);
    } catch (e) {
      logger.error(`[inbound] 翻译失败 t=${evt && evt.t}: ${e.message}`);
      return;
    }
    if (!event) {
      // 用户故事 39：不静默丢弃。非消息事件（加好友/被拉群/撤回…）现在一律忽略，
      // 但必须留痕——否则腾讯日后新增的消息类事件会无声消失，谁都发现不了。
      logger.hop('inbound', `忽略未处理的事件类型 t=${evt && evt.t}`);
      return;
    }
    const n = server.broadcast(event);
    if (n === 0) logger.hop('inbound', '无 filter 客户端在线 → 事件未投递（桥日志留痕）');
  });
  gateway.on('fatal', (info) => logger.error(`[gateway] fatal: ${JSON.stringify(info)}`));

  return {
    logger, identity, passive, tokens, rest, gateway, bridge, server,
    async start() {
      await server.start();
      await gateway.start();
    },
    stop() {
      gateway.stop();
      server.stop();
    },
  };
}

async function main() {
  const config = loadConfig();
  const app = createBridge(config);
  if (!config.appId || !config.clientSecret) {
    app.logger.error('[config] 缺 AppID / ClientSecret —— 填 qqbot-bridge/credentials.json（或 QQ_APP_ID / QQ_CLIENT_SECRET 环境变量）');
  }
  await app.start();
  app.logger.info(`[bridge] 就绪：OneBot 侧 ws://${config.onebotHost}:${config.onebotPort} → 官方 ${config.apiBase}`);

  const shutdown = () => {
    app.logger.info('[bridge] 收到退出信号，关闭中');
    app.stop();
    setTimeout(() => process.exit(0), 200).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[bridge] 启动失败: ${e.stack || e.message}`);
    process.exit(1);
  });
}

module.exports = { createBridge, main };
