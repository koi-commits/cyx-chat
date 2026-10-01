'use strict';

// 平台事实核验探针 —— 规格「第一步：零代码验证」的可执行版。
//
// 它**不是**桥的一部分：只连官方接口，不发事件、不监听 :3001、不碰 filter / 记忆库。
// 跑完把证据块贴回来，事实成立再谈切换。
//
//   node probe.js              # 只验事实①：能不能收到 lzt 的单聊
//   node probe.js --send       # 再验事实②③：被动条数上限 + 主动消息可用性
//   node probe.js --send --count 6 --json
//
// ⚠️ 别和真桥同时跑（同一个 AppID 两条长连接）。

const { loadConfig } = require('./config');
const { Logger } = require('./log');
const { TokenManager } = require('./token');
const { QQRest, QQApiError } = require('./rest');
const { Gateway } = require('./gateway');

function parseArgs(argv) {
  const out = { send: false, count: 5, waitSec: 300, json: false, text: '你好，我在测试新通道。' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--send') out.send = true;
    else if (a === '--json') out.json = true;
    else if (a === '--count') out.count = Number(argv[++i]) || out.count;
    else if (a === '--wait') out.waitSec = Number(argv[++i]) || out.waitSec;
    else if (a === '--text') out.text = String(argv[++i] || out.text);
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
  }
  return out;
}

function printHelp() {
  console.log(`qqbot-bridge 平台事实核验探针

  node probe.js [选项]

  --send          核验事实②③（会给 lzt 真发几条 QQ 消息）
  --count N       被动连发几条，默认 5
  --wait N        等入站消息的秒数，默认 300
  --text S        发送的正文，默认「你好，我在测试新通道。」
  --json          以 JSON 打印证据块（方便整段回贴）
  -h, --help      本帮助

需要 qqbot-bridge/credentials.json（appId / clientSecret）或 QQ_APP_ID / QQ_CLIENT_SECRET。`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtErr = (e) => (e instanceof QQApiError
  ? { ok: false, httpStatus: e.httpStatus, code: e.code, message: e.message }
  : { ok: false, message: e.message });

// 入站缓冲：**必须在 start() 之前挂上**。
// 长连接 READY 到"开始等消息"之间有一个空窗（轮询 READY 的间隔、以及提示文案打印），
// 那段时间到达的事件如果没人接就永久丢了 —— 探针会谎报"收不到单聊"。
function createInboundGate() {
  const queue = [];
  const waiters = [];
  return {
    push(d) { const w = waiters.shift(); if (w) w.fn(d); else queue.push(d); },
    take(timeoutMs, onTick) {
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve) => {
        const ticker = onTick ? setInterval(onTick, 20000) : null;
        const w = { fn: null };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          if (ticker) clearInterval(ticker);
          resolve(null);
        }, timeoutMs);
        w.fn = (d) => { clearTimeout(timer); if (ticker) clearInterval(ticker); resolve(d); };
        waiters.push(w);
      });
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();

  const facts = {
    时间: new Date().toISOString(),
    AppID: config.appId || null,
    API: config.apiBase,
    事实1_能收到单聊: null,
    事实2_被动条数上限: null,
    事实3_主动消息可用: null,
    结论: [],
    原始样本: [],
  };

  const problems = [];
  if (!config.appId || !config.clientSecret) {
    console.error('✗ 缺 AppID / ClientSecret：填 qqbot-bridge/credentials.json 或设 QQ_APP_ID / QQ_CLIENT_SECRET');
    process.exit(2);
  }

  // 刻意不落桥的日志文件：探针证据不该混进桥的运行日志里（只打到控制台）
  const log = new Logger({});
  const tokens = new TokenManager({
    tokenUrl: config.tokenUrl, appId: config.appId, clientSecret: config.clientSecret, timeoutMs: config.apiTimeoutMs,
  });
  const rest = new QQRest({ apiBase: config.apiBase, tokens, timeoutMs: config.apiTimeoutMs, log });

  console.log(`\nqqbot-bridge 平台事实核验  ${facts.时间}`);
  console.log(`AppID=${config.appId}  API=${config.apiBase}`);
  console.log('（本探针不碰 :3001 / filter / 记忆库；跑之前请确认真桥没在跑）\n');

  // token 拿不到 = 凭据问题，直接失败
  try {
    await tokens.get();
    console.log('✓ 凭据可用（已换到 app access token）');
  } catch (e) {
    console.error(`✗ 取 token 失败：${e.message}`);
    facts.结论.push('凭据不可用 —— 事实①②③ 无从验证');
    printFacts(facts, args.json);
    process.exit(1);
  }

  const gateway = new Gateway({ config, tokens, rest, log });
  const inbound = createInboundGate();
  gateway.on('event', (evt) => { if (evt.t === 'C2C_MESSAGE_CREATE') inbound.push(evt.d); });
  let ready = false;
  gateway.on('ready', () => { ready = true; });
  gateway.on('fatal', (info) => {
    console.error(`✗ 长连接致命错误：${JSON.stringify(info)}`);
    problems.push(`fatal ${JSON.stringify(info)}`);
  });
  try {
    await gateway.start();
  } catch (e) {
    console.error(`✗ 连接失败：${e.message}`);
    process.exit(1);
  }

  const readyDeadline = Date.now() + 15000;
  while (!ready && Date.now() < readyDeadline) await sleep(200);
  if (!ready) {
    console.error('✗ 15 秒内没等到 READY（intents 或 AppID 权限可能不对）');
    facts.结论.push('长连接未 READY');
    printFacts(facts, args.json);
    process.exit(1);
  }
  console.log(`✓ 长连接 READY（session=${gateway.sessionId}）`);

  console.log(`\n【事实①】请现在用手机 QQ 给 cyx 发一条私聊（等 ${args.waitSec} 秒）…`);
  const first = await inbound.take(args.waitSec * 1000, () => process.stdout.write('  …还在等\n'));

  if (!first) {
    console.error('✗ 超时没收到任何 C2C 事件');
    facts.结论.push('事实① 不成立：等不到单聊事件 ⇒ C2C 通道不可用，规格作废');
    printFacts(facts, args.json);
    gateway.stop();
    process.exit(1);
  }

  const openid = (first.author && (first.author.user_openid || first.author.id)) || '';
  const msgId = String(first.id || '');
  facts.事实1_能收到单聊 = { ok: true, openid, msgId, 正文: String(first.content || ''), 时间戳: first.timestamp };
  console.log(`✓ 收到单聊：openid=${openid} msg_id=${msgId}`);
  console.log(`  正文="${String(first.content || '').slice(0, 80)}"`);
  console.log('  这一条就是被动回复要带的 msg_id —— 下面测条数上限时就用它。');

  if (!args.send) {
    facts.结论.push(`事实① 成立（openid=${openid}）。事实②③ 未验（加 --send 再跑一次）`);
    printFacts(facts, args.json);
    gateway.stop();
    process.exit(0);
  }

  // ---- 事实②：被动窗口内的回复条数上限 ----
  console.log(`\n【事实②】连发 ${args.count} 条被动回复（都带 msg_id=${msgId}，会给 lzt 真发消息）`);
  const passive = [];
  for (let i = 1; i <= args.count; i++) {
    try {
      const data = await rest.sendText({
        chatType: 'c2c', targetId: openid, content: `${args.text}（被动 ${i}/${args.count}）`,
        reply: { msgId, msgSeq: i },
      });
      passive.push({ msgSeq: i, ok: true, id: data && data.id });
      console.log(`  第 ${i} 条：✓ 接受 id=${data && data.id}`);
    } catch (e) {
      const r = fmtErr(e);
      passive.push({ msgSeq: i, ...r });
      console.log(`  第 ${i} 条：✗ ${r.code !== undefined ? `code=${r.code} ` : ''}${r.message}`);
      facts.原始样本.push({ 事实: 2, msgSeq: i, ...r });
    }
    await sleep(1200); // 别撞频控，否则会把"条数上限"和"限频"混在一起
  }
  const accepted = passive.filter((p) => p.ok).length;
  facts.事实2_被动条数上限 = {
    尝试: args.count,
    接受: accepted,
    前几条被拒的: passive.filter((p) => !p.ok).slice(0, 2),
    备注: '只测了条数上限；窗口时长需 ≥60 分钟另行观测，本次未测',
  };

  // ---- 事实③：主动消息（不带 msg_id）----
  console.log('\n【事实③】发一条主动消息（不带 msg_id）');
  await sleep(2000);
  try {
    const data = await rest.sendText({ chatType: 'c2c', targetId: openid, content: `${args.text}（主动消息核验）` });
    facts.事实3_主动消息可用 = { ok: true, id: data && data.id };
    console.log(`  ✓ 接受 id=${data && data.id}`);
  } catch (e) {
    const r = fmtErr(e);
    facts.事实3_主动消息可用 = r;
    console.log(`  ✗ ${r.code !== undefined ? `code=${r.code} ` : ''}${r.message}`);
    facts.原始样本.push({ 事实: 3, ...r });
  }

  facts.结论.push(
    `事实① 成立：C2C 单聊可达（openid=${openid}）`,
    `事实② 被动窗口内接受 ${accepted}/${args.count} 条`,
    facts.事实3_主动消息可用.ok ? '事实③ 成立：主动消息可发' : '事实③ 不成立：主动消息被拒（降级路径要靠它，需要另行设计）'
  );

  printFacts(facts, args.json);
  gateway.stop();
  process.exit(problems.length ? 1 : 0);
}

function printFacts(facts, asJson) {
  console.log('\n' + '─'.repeat(60));
  if (asJson) {
    console.log(JSON.stringify(facts, null, 2));
  } else {
    console.log('=== 证据块（整段回贴即可） ===');
    console.log(`时间: ${facts.时间}`);
    console.log(`AppID: ${facts.AppID}   API: ${facts.API}`);
    console.log(`① C2C 单聊收事件: ${facts.事实1_能收到单聊 ? `✅ openid=${facts.事实1_能收到单聊.openid} msg_id=${facts.事实1_能收到单聊.msgId}` : '❌ 未验/不成立'}`);
    const p = facts.事实2_被动条数上限;
    console.log(`② 被动回复条数: ${p ? `实测接受 ${p.接受}/${p.尝试} 条（窗口时长未测）` : '未验'}`);
    const a = facts.事实3_主动消息可用;
    console.log(`③ 主动消息: ${a ? (a.ok ? `✅ 可发 id=${a.id}` : `❌ code=${a.code} ${a.message}`) : '未验'}`);
    for (const s of facts.原始样本) console.log(`   样本: ${JSON.stringify(s)}`);
    console.log('结论:');
    for (const c of facts.结论) console.log(`  - ${c}`);
  }
  console.log('─'.repeat(60));
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`[probe] 异常: ${e.stack || e.message}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, createInboundGate };
