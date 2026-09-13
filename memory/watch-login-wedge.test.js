// 回归测试：LLBot 登录态三态判据（memory/llbot-login-state.js）
//
// 2026-09-12 事故：被顶号后 watch.js 与 status.js **各自**的判据同时失效、同时报假绿
//（:3001 端口通、meta_event 照推），监控全程没发现。修法是两边共用同一份判据。
// 这个测试**直接 require 那份真模块**（不再抄一份逻辑进来）——抄一份就是下一个漂移点：
// 线上改了、测试还按旧的过，等于没有回归网。故本文件只负责造场景 + 断言。
//
// 两组场景：
//   A. 重试循环（读真实 LLBot 日志，只读，不碰线上文件）—— 被顶号当刻 / 之前 / 之后
//   B. 三态判定（用临时目录伪造会话文件 + 真实 TCP 监听端口，不碰真实 LLBot 数据目录）
//
// 用法（在 cyx-chat/ 下）：
//   node memory/watch-login-wedge.test.js                # 跑全部场景
//   node memory/watch-login-wedge.test.js <epochMs>      # 只探指定时刻的重试循环（ad-hoc 排查）
// 注意：A 组依赖日志文件仍在盘上；LLBot 日志轮转/清理后旧场景会自然失效。
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const {
  judgeLoginState, scanLoginLoop, readSessionUins, LOOP_THRESHOLD, DEFAULT_LOG_DIRS,
} = require('./llbot-login-state');

const CYX_UIN = '3981196346';       // cyx（应为）
const OTHER_UIN = '2677900455';     // 主人自己的号（2026-09-11 扫错的那个）
const t = s => new Date(s).getTime();   // 'YYYY-MM-DD HH:mm:ss' 按本机时区解析
const fmt = ms => new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

// 还原「now 当时磁盘上已存在的日志文件集」——回看历史时刻必须这样挑，否则模块会挑到
// **今天**那个 LLBot 进程的日志当门限，历史日志被整片挡掉（实测重试数会假成 0）。
function logsAt(now, count = 3) {
  let cands = [];
  for (const dir of DEFAULT_LOG_DIRS) {
    try {
      cands = cands.concat(fs.readdirSync(dir)
        .filter(f => f.startsWith('llbot-') && f.endsWith('.log'))
        .map(f => path.join(dir, f)));
    } catch { /* 目录不在：跳过 */ }
  }
  return cands
    .map(p => ({ p, st: fs.statSync(p) }))
    .filter(c => c.st.birthtimeMs <= now)
    .sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
    .slice(0, count)
    .map(c => c.p);
}

let failed = 0;
function check(label, got, want) {
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? '✅' : '❌ 不符预期'} ${label}`);
  if (!ok) console.log(`     期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(got)}`);
  return ok;
}

// === A. 重试循环（真实日志）===
function partA(arg) {
  console.log('════ A. 重试循环（真实 LLBot 日志，只读）════\n');
  const cases = arg
    ? [{ label: `ad-hoc 探测 now=${fmt(Number(arg) || Date.now())}`, now: Number(arg) || Date.now(), want: null }]
    : [
      { label: '场景A 真故障（被顶号后 3 分钟）', now: t('2026-09-11 23:31:00'), want: true },
      { label: '场景B 被顶号之前', now: t('2026-09-11 23:28:00'), want: false },
      { label: '场景C 健康态（今早扫码登成功之后）', now: t('2026-09-12 07:21:30'), want: false },
    ];

  for (const c of cases) {
    const r = scanLoginLoop({ now: c.now, logFiles: logsAt(c.now) });
    const hit = r.retries >= LOOP_THRESHOLD;
    const why = r.kick ? `[Kick] code=${r.kick.code}${r.kick.reason ? `（${r.kick.reason}）` : ''}` : '原因未知';
    console.log(`   now=${fmt(c.now)}  门限(LLBot 进程启动)=${r.llbotStartMs ? fmt(r.llbotStartMs) : '—'}`);
    console.log(`   扫描: ${r.logs.join(' | ') || '（无日志）'}`);
    console.log(`   重试=${r.retries} (阈值 ${LOOP_THRESHOLD})  →  ${hit ? '🔴 判红' : '不判红'}   归因: ${hit ? why : '—'}`);
    if (c.want === null) { console.log(''); continue; }
    if (check(`   ${c.label}`, hit, c.want)) {
      // 场景 A 顺带验归因：不能只剩"原因未知"（[Kick] 只发生一次，被 60s 重试窗口挤掉就丢了）
      if (c.want === true) check('   └ 归因到 [Kick] code=1001', r.kick && r.kick.code, '1001');
    }
    console.log('');
  }
}

// === B. 三态判定（伪造会话文件 + 真实监听端口）===
function makeDir(sessionUins) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llbot-login-'));
  for (const uin of sessionUins) fs.writeFileSync(path.join(dir, `qq-session-${uin}.json`), '{}');
  return dir;
}

// 真开一个监听端口，让 checkPort 走完整路径（不 stub TCP 探测）
function listen() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => srv.close() }));
  });
}

async function partB() {
  console.log('════ B. 三态判定（临时目录伪造会话文件，不碰真实 LLBot 数据目录）════\n');
  const srv = await listen();
  const tmpDirs = [];
  // logDirs: [] → 完全绕开日志扫描，本组只验「会话文件 + 端口」这条链
  const judge = (dataDir, port) => judgeLoginState({
    port, expectedUin: CYX_UIN, dataDir, logDirs: [], now: Date.now(),
  });

  try {
    const dGreen = makeDir([CYX_UIN]);      tmpDirs.push(dGreen);
    const dWrong = makeDir([OTHER_UIN]);    tmpDirs.push(dWrong);
    const dEmpty = makeDir([]);             tmpDirs.push(dEmpty);
    const dBoth = makeDir([OTHER_UIN, CYX_UIN]); tmpDirs.push(dBoth);

    const cases = [
      ['绿 · 有 cyx 的会话文件', await judge(dGreen, srv.port), 'green'],
      ['红 · 只有别人的会话文件（登错号）', await judge(dWrong, srv.port), 'red'],
      ['红 · 端口不通（哪怕会话文件对）', await judge(dGreen, 1), 'red'],
      ['黄 · 端口在但没有任何会话文件', await judge(dEmpty, srv.port), 'yellow'],
      ['绿 · 别人的+cyx 的都在（cyx 在场即绿）', await judge(dBoth, srv.port), 'green'],
    ];
    for (const [label, r, want] of cases) {
      const ok = check(`${label}`, r.state, want);
      console.log(`     → ${r.state} · ${r.reason}${r.kickText ? ` · ${r.kickText}` : ''}`);
      if (!ok) failed++;
    }

    // 会话目录读不到 ≠ 没有会话：必须是黄（未知），不能塌成红（假故障）
    const rNoDir = await judge('D:/no/such/dir/at/all', srv.port);
    check('黄 · 会话目录读不到（未知，不是坏）', rNoDir.state, 'yellow');
    console.log(`     → ${rNoDir.state} · ${rNoDir.reason}`);
    console.log('');

    // readSessionUins 的三态返回：null=读不到 / []=确实没有
    check('readSessionUins(读不到) === null', readSessionUins('D:/no/such/dir/at/all'), null);
    check('readSessionUins(空目录) 长度 0', readSessionUins(dEmpty).length, 0);
    console.log('');
  } finally {
    srv.close();
    for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  }
}

// === C. 重试循环压过会话文件（优先级）===
// 被顶号时会话文件**可能还在**（LLBot 未必删），若先看文件就会把死会话判成绿。
// 这条用真实日志（now=23:31:00，13 次重试）+ 一个"看起来正确"的会话文件，必须判红。
async function partC() {
  console.log('════ C. 优先级：重试循环压过会话文件 ════\n');
  const srv = await listen();
  const dir = makeDir([CYX_UIN]);
  try {
    const r = await judgeLoginState({
      port: srv.port, expectedUin: CYX_UIN, dataDir: dir,
      now: t('2026-09-11 23:31:00'), logFiles: logsAt(t('2026-09-11 23:31:00')),
    });
    console.log(`   now=${fmt(t('2026-09-11 23:31:00'))} · 会话文件 qq-session-${CYX_UIN}.json 在位 · 重试=${r.retries}`);
    check('   判红（循环是"此刻正在失败"的直接证据）', r.state, 'red');
    console.log(`     → ${r.state} · ${r.reason} · ${r.kickText}`);
  } finally {
    srv.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  console.log('');
}

(async () => {
  const arg = process.argv[2];
  partA(arg);
  if (!arg) { await partB(); await partC(); }
  console.log(failed === 0 ? '—— 全部符合预期 ——' : `—— ${failed} 项不符预期 ——`);
  process.exit(failed === 0 ? 0 : 1);
})();
