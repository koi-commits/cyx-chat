// 回归测试：死会话 / 停在扫码页的判据（memory/dead-session-detect.js）
//
// 2026-09-13 事故：QQ 服务端作废了 cyx 的保存会话（restore 被回 retCode=-10003），LLBot 掉进 QR 分支
//   一直重出二维码等人扫，:3001 全程不开。watch.js 的 checkDeadSession 有两处洞，实测**迟了 27 分钟**
//   才动手（22:52:32 就该处理的那次，拖到 23:19:34）：
//     ① 阈值 3 —— 而 LLBot 一个进程可能只写 **1 条** -10003 就转 QR 页等着了（实测 22:50:31 那个进程
//        就只写了 1 条），永远凑不够 → 那 27 分钟里没人知道要扫码。
//     ② 没有「只看当前这个 LLBot 进程」的门 —— 重启后旧进程那几条会被再消费一次 → 白改名、白重启
//        （llbot-login-state.js 的 scanLoginLoop 早就有这道门，这里当初漏抄）。
//   判据现已外置到 dead-session-detect.js，本测试**直接 require 那份真模块**（不抄一份逻辑进来）——
//   抄一份就是下一个漂移点：线上改了、测试还按旧的跑（09-12 的教训）。
//
// 四组场景：
//   A. 阈值 / 进程门（读真实 LLBot 日志，只读，不碰线上文件）
//   B. 停在扫码页的证据（真实日志：出过码、且之后没有 Login successful!）
//   C. 改名（临时目录伪造会话文件 —— **只改名不删除**、文件不在时不误报成功）
//   D. 迟到也不漏（早就过了旧 10 分钟窗口、但属于当前进程的报错，仍须命中）
//
// 用法（在 cyx-chat/ 下）：
//   node memory/watch-dead-session.test.js              # 跑全部场景
//   node memory/watch-dead-session.test.js <epochMs>    # 只探指定时刻的死会话判据（ad-hoc 排查）
// 注意：A/B/D 组依赖日志仍在盘上；LLBot 日志轮转/清理后旧场景会自然失效。

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  scanDeadSession, scanQrWait, quarantineSession, DEFAULT_LOG_DIRS, DEFAULT_DATA_DIR,
} = require('./dead-session-detect');

const CYX_UIN = '3981196346';       // cyx（应为）
const t = s => new Date(s).getTime();   // 'YYYY-MM-DD HH:mm:ss' 按本机时区解析
const fmt = ms => new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

// 还原「now 当时磁盘上已存在的日志文件集」——回看历史时刻必须这样挑，否则模块会挑到 **今天** 那个
// LLBot 进程的日志当门限，历史日志被整片挡掉（同 watch-login-wedge.test.js 的注释，踩过一次）。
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

// === A/D. 阈值与进程门（真实日志）===
function partA() {
  console.log('════ A/D. 阈值与进程门（真实 LLBot 日志，只读）════\n');
  const cases = [
    {
      label: 'D 报错 23 分钟后再判，仍须命中（旧 10 分钟窗口会漏）',
      now: t('2026-09-13 23:16:00'), wantHits: 1, wantDead: true,
    },
    {
      label: 'A① 22:52:34 —— 那个进程只写了 1 条，旧阈值 3 漏掉的正是这一次',
      now: t('2026-09-13 22:52:34'), wantHits: 1, wantDead: true,
    },
    {
      label: 'A 报错前一刻不许提前喊',
      now: t('2026-09-13 22:52:00'), wantHits: 0, wantDead: false,
    },
    {
      label: 'A 23:19:34 —— 动手那一刻（watch 当时在这里才反应）',
      now: t('2026-09-13 23:19:34'), wantHits: 4, wantDead: true,
    },
    {
      label: 'A② 改名重启之后不许再触发（旧进程那 4 条不得被再消费一次）',
      now: t('2026-09-13 23:24:50'), wantHits: 0, wantDead: false,
    },
  ];

  for (const c of cases) {
    const logFiles = logsAt(c.now);
    const r = scanDeadSession({ now: c.now, logFiles });
    console.log(`   now=${fmt(c.now)}  门限(LLBot 进程启动)=${r.llbotStartMs ? fmt(r.llbotStartMs) : '—'}`);
    console.log(`   扫描: ${r.logs.join(' | ') || '（无日志）'}`);
    console.log(`   命中=${r.hits}${r.hitAt ? `（最早 ${fmt(r.hitAt)}）` : ''}  →  ${r.dead ? '🔴 判死会话' : '不判'}` +
      `   ｜ 旧判据 hits>=3 会${r.hits >= 3 ? '触发' : '漏掉'}`);
    check(`   ${c.label}`, r.dead, c.wantDead);
    check('   └ 命中条数', r.hits, c.wantHits);
    console.log('');
  }

  // 早期那条必须归到「当前进程」，不许把上一个进程 22:52:32 的那条算进来
  const r2 = scanDeadSession({ now: t('2026-09-13 23:19:34'), logFiles: logsAt(t('2026-09-13 23:19:34')) });
  check('   最早一条属于当前进程（23:16:35，不是上一进程的 22:52:32）', r2.hitAt, t('2026-09-13 23:16:35'));
  console.log(`     → 门限 ${fmt(r2.llbotStartMs)} · 最早命中 ${fmt(r2.hitAt)} · ${r2.lines[0].line.slice(0, 60)}…`);
  console.log('');

  // 没有日志也不许崩（返回"不判"）
  const rEmpty = scanDeadSession({ now: Date.now(), logFiles: [] });
  check('   日志一个都没有时返回"不判"', rEmpty.dead, false);
  console.log('');
}

// === B. 停在扫码页（真实日志）===
function partB() {
  console.log('════ B. 停在扫码页的证据（真实 LLBot 日志，只读）════\n');
  const cases = [
    {
      label: 'B 23:30:00 —— 出着码、没有任何登录成功 → 正等着人扫',
      now: t('2026-09-13 23:30:00'), want: true,
    },
    {
      label: 'B 23:36:30 —— 人扫完了（Login successful! 在最后一张码之后）→ 不再算等人',
      now: t('2026-09-13 23:36:30'), want: false,
    },
  ];
  for (const c of cases) {
    const r = scanQrWait({ now: c.now, logFiles: logsAt(c.now) });
    console.log(`   now=${fmt(c.now)}  最后一张码=${r.qrAt ? `${fmt(r.qrAt)}（${r.qrAgeS}s 前）` : '—'}  →  ${r.waiting ? '🔴 停在扫码页' : '不判'}`);
    check(`   ${c.label}`, r.waiting, c.want);
    console.log('');
  }
}

// === C. 改名（临时目录）===
// 只改名不删除：万一判错、或日后那个会话还能复用，人都能改回来（08-25 人工修复时就定的规矩）。
function partC() {
  console.log('════ C. 死会话改名（临时目录，不碰真实数据目录）════\n');
  const dirs = [];
  const makeDir = (uins) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-session-'));
    dirs.push(d);
    for (const u of uins) fs.writeFileSync(path.join(d, `qq-session-${u}.json`), '{"marker":"会话内容"}');
    return d;
  };

  try {
    const d = makeDir([CYX_UIN]);
    const r1 = quarantineSession({ dataDir: d, uin: CYX_UIN, stamp: '20260913' });
    check('   改名成功', r1.ok, true);
    check('   └ 文件确实存在过', r1.existed, true);
    check('   └ 落在 .dead-<日期>', path.basename(r1.dst), `qq-session-${CYX_UIN}.json.dead-20260913`);
    check('   └ 原名文件已不在', fs.existsSync(r1.src), false);
    check('   └ 内容原样保留（改名不是删除，可回滚）',
      fs.readFileSync(r1.dst, 'utf8'), '{"marker":"会话内容"}');
    console.log(`     → ${r1.note}`);

    const r2 = quarantineSession({ dataDir: d, uin: CYX_UIN, stamp: '20260913' });
    check('   再来一次：文件本就不在 → 如实上报，不误报成功', r2.ok, false);
    check('   └ existed=false', r2.existed, false);
    console.log(`     → ${r2.note}`);

    const dEmpty = makeDir([]);
    const r3 = quarantineSession({ dataDir: dEmpty, uin: CYX_UIN, stamp: '20260913' });
    check('   空目录同样不误报', r3.ok, false);
    console.log('');

    // 真实数据目录只读检查：默认 dataDir 必须指向真正放会话文件的地方
    check('   默认 dataDir 与实际一致', DEFAULT_DATA_DIR, 'D:/LLBot/bin/llbot/data');
    const live = fs.existsSync(path.join(DEFAULT_DATA_DIR, `qq-session-${CYX_UIN}.json`));
    console.log(`   （当前线上会话文件 qq-session-${CYX_UIN}.json ${live ? '在位' : '不在'} —— 本测试不碰它）`);
    console.log('');
  } finally {
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

// === ad-hoc：只探一个时刻 ===
function adhoc(arg) {
  const now = Number(arg) || Date.now();
  const logs = logsAt(now);
  const r = scanDeadSession({ now, logFiles: logs });
  const q = scanQrWait({ now, logFiles: logs });
  console.log(`now = ${fmt(now)}`);
  console.log(`扫描: ${r.logs.join(' | ') || '（无日志）'}`);
  console.log(`门限(LLBot 进程启动) = ${r.llbotStartMs ? fmt(r.llbotStartMs) : '—'}`);
  console.log(`死会话: ${r.dead ? '🔴 命中' : '不判'}（${r.hits} 条${r.hitAt ? `，最早 ${fmt(r.hitAt)}` : ''}）`);
  for (const h of r.lines) console.log(`   · ${fmt(h.t)}  ${h.line.slice(0, 70)}`);
  console.log(`停在扫码页: ${q.waiting ? '🔴 是' : '否'}（最后一张码 ${q.qrAt ? fmt(q.qrAt) : '—'}）`);
}

const arg = process.argv[2];
if (arg) {
  adhoc(arg);
} else {
  partA();
  partB();
  partC();
  console.log(failed === 0 ? '—— 全部符合预期 ——' : `—— ${failed} 项不符预期 ——`);
}
process.exit(failed === 0 ? 0 : 1);
