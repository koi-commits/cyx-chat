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
  scanDeadSession, classifyDeadSession, scanSignNetworkError, scanQrWait, quarantineSession,
  DEFAULT_LOG_DIRS, DEFAULT_DATA_DIR,
} = require('./dead-session-detect');
// G 组要**端到端**验证 kick 判据：kick 由 watch 从 scanLoginLoop 取（同一条路），
//   这里也走真模块，不手搓 kick 对象（手搓测的是我的构造，不是线上那条路）。
const { scanLoginLoop, KICK_LOOKBACK_MS, KICK_DEEP_FILES } = require('./llbot-login-state');

const CYX_UIN = '3981196346';       // cyx（应为）
const t = s => new Date(s).getTime();   // 'YYYY-MM-DD HH:mm:ss' 按本机时区解析
const fmt = ms => new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });

// 本地时间 'YYYY-MM-DD HH:mm:ss' —— TIME_RE 按**本地**时区解析，不能用 toISOString 的 UTC。
// 合成日志的时间戳必须用它、且相对文件自己的 birthtime 写（见 partE/partF 的 mk）。
function fmtLine(ms) {
  const d = new Date(ms);
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ` +
    `${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
}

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

// === E. sign 网络错误不改名（2026-09-17 加固）===
// 09-16 22:56 与 09-17 00:29 两次 restore 都是 `tls handshake eof` 断掉的——会话没被送去验证就断了，
//   00:39 那次真送达拿回 -10003，watch 随即改名 .dead-20260916。同一 machine_id 下 09-12~09-16
//   连积 5 个 .dead，说明"死会话"里混着网络抖动误杀的**可用**会话。
// 本组断言两件事：① 那两段真日志确实被认成 sign 网络错误；② 干净那段（00:39，同期无网络错误）不认。
function partE() {
  console.log('════ E. sign 网络错误不改名（真实日志 + 合成行，只读不写）════\n');

  // E① 真日志：09-17 00:30 那次 restore，握手中途被切断（`tls handshake eof` ×6）
  const netAt = t('2026-09-17 00:30:20');
  const net = scanSignNetworkError({ now: netAt, logFiles: logsAt(netAt) });
  console.log(`   now=${fmt(netAt)}  扫描: ${net.logs.join(' | ') || '（无日志）'}`);
  console.log(`   sign 网络错误 ${net.hits} 条，最后 ${net.lastAt ? fmt(net.lastAt) : '—'}`);
  check('   E① 09-17 00:30 那次 restore 的 tls handshake eof 被认作 sign 网络错误', net.netErr, true);
  check('   └ 确有命中', net.hits > 0, true);
  if (net.lines.length) console.log(`     样本：${net.lines[0].line.slice(0, 78)}…`);
  console.log('');

  // E② 对照：09-17 00:39 那次真送达、拿回 -10003，同期**没有**网络错误 → 必须放行改名
  //   这正是 .dead-20260916 诞生的那一刻，也是本加固唯一允许改名的那种情形。
  const cleanAt = t('2026-09-17 00:39:56');
  const cleanNet = scanSignNetworkError({ now: cleanAt, logFiles: logsAt(cleanAt) });
  const cleanDead = scanDeadSession({ now: cleanAt, logFiles: logsAt(cleanAt) });
  console.log(`   now=${fmt(cleanAt)}  sign 网络错误 ${cleanNet.hits} 条 · -10003 ${cleanDead.hits} 条`);
  check('   E② 真死会话那次没有 sign 网络错误（不拦，改名照常）', cleanNet.netErr, false);
  check('   └ 且确实判死（拦了就等于漏判）', cleanDead.dead, true);
  console.log('');

  // E③ 边界：判定只看**尾部 512KB**（SCAN_BYTES）。09-16 那份日志 3.4MB，22:57 那些 eof
  //   落在窗口之外，扫描根本看不到 —— 这不是 bug，是成本取舍，但要知道它的后果：
  //   日志刷得太快时，"网络错误在先"可能看不见 → 拦不住 → 退回改名的老行为（漏判，不误杀）。
  //   真正兜底的是 checkSignExpiry 的 sign 噪声判据（同一类故障也在它的 pattern 里）。
  const bigAt = t('2026-09-16 22:57:10');
  const big = scanSignNetworkError({ now: bigAt, logFiles: logsAt(bigAt) });
  console.log(`   now=${fmt(bigAt)}（09-16 那份 3.4MB 日志，eof 在窗口外）  sign 网络错误 ${big.hits} 条`);
  check('   E③ 超出尾部 512KB 窗口的旧错误扫不到 —— 已知边界，退回改名（漏判不误杀）', big.netErr, false);
  console.log('');

  // E④ 合成行：判据认哪几种、不认哪几种（不依赖日志留存，轮转后仍有效）
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sign-net-'));
  try {
    const mk = (name, lines) => {
      const p = path.join(dir, name);
      // 每行都要带时间戳前缀 —— eachLine 只认这种行；且要够 1024 字节才不被跳过。
      // 时间戳必须**相对文件自己的 birthtime** 写死：eachLine 的门限是"最新日志的 birthtime"
      //   （= 该进程启动时刻），而 fixture 是此刻刚创建的 —— 写死成任何过去时刻，
      //   行都会落在门限之前被整片挡掉（试过 2026-09-17 00:30，全 0 命中，就是这个原因）。
      // 填充块**必须自带换行**：TIME_RE 锚 `^`，时间戳接在填充字符后面就整行不匹配（踩过一次）
      fs.writeFileSync(p, 'x'.repeat(1200) + '\n');
      const base = fs.statSync(p).birthtimeMs;
      // +5s 起步：TIME_RE 只到**秒**，秒级截断会把 t 落到 birthtime 之前（子秒精度）→ 被门限挡掉
      const body = lines.map((l, i) =>
        `${fmtLine(base + 5000 + i * 1000)} [W] sign ${l}`).join('\n');
      fs.appendFileSync(p, body + '\n');
      return { p, base };
    };
    const cases = [
      { label: 'E④a tls handshake eof', line: '[Sign/warn] [Sign] /api/bu: network error (attempt 1/6), will retry: error sending request: client error (Connect): tls handshake eof', want: true },
      { label: 'E④b peer closed without close_notify', line: '[Sign/warn] [Sign] /api/bu: peer closed connection without sending TLS close_notify', want: true },
      { label: 'E④c network error after N retries（放弃那次）', line: '[Sign/error] [Sign] /api/bu: network error after 5 retries: tls handshake eof', want: true },
      { label: 'E④d auth_token 校验网络失败', line: '[Sign/warn] [Sign] auth_token 校验网络失败, 15s 后重试', want: true },
      { label: 'E④e 401 无效 token —— 明确答复，不算网络错误（要让 -10003 去判）', line: '[Sign/warn] auth_token 校验失败: 401 invalid or revoked authToken', want: false },
      { label: 'E④f 正常暖机行 —— 不许误报', line: '[Sign/warn] [Sign] init device.machine_id=bdef2bfc... source=override', want: false },
      { label: 'E④g sign 未初始化（卡死噪声）—— 不算网络错误', line: '[Sign] sign 未初始化', want: false },
    ];
    for (const [i, c] of cases.entries()) {
      const { p, base } = mk(`t-${i}.log`, [c.line]);
      // now 取 birthtime + 120s：保证合成行（+1s）在窗口内，且不越界到"未来"
      const r = scanSignNetworkError({ now: base + 120000, logFiles: [p] });
      check(`   ${c.label}`, r.netErr, c.want);
    }
    console.log('');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// === F. 「命中之后又登录成功」= 已自愈，不许拿旧账重启（2026-09-19 实测补）===
// 当晚现场：watch 起来读到 22:54:37 那条 -10003（当时会话确实是坏的），完全不知道 22:55:49
//   已扫码登录成功、22:57:5x 免扫码恢复也成功 —— 于是把刚恢复好的 LLBot 又重启了一次。
//   根因是判据只有"有没有命中"，没有"命中之后有没有恢复"。
// 合成日志把三种排列钉死：hit→OK（自愈）/ OK→hit（真死）/ hit→OK→hit（真死，
//   必须拿**最后**一条命中比 —— 拿最早的比会把"恢复后又坏掉"误判成"已恢复"）。
// ⚠️ 恢复信号必须认 `Online registered!`：免扫码的会话恢复路径**不打** `Login successful!`（实测）。
function partF() {
  console.log('════ F. -10003 之后的恢复信号（合成日志，不碰线上）════\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-recover-'));
  const HIT = 'Saved session expired, will need QR login: SSO trpc.msg.register_proxy.RegisterProxy.SsoInfoSync failed: retCode=-10003, extraMsg=身份验证失败，请你重新登录。(w21)';
  const OK_SCAN = 'Login successful! UID: u_hpvZUFqAxav1pQreYjtLrA, nick: "绘梨衣"';
  const OK_RESTORE = 'qq-protocol [QQ Server] Online registered!';

  // 与 partE 的 mk 同一套手法：先写填充块把文件撑过 1024 字节（eachLine 会跳过更小的文件），
  // 时间戳一律相对**文件自己的 birthtime** 写 —— 门限就是最新日志的 birthtime，
  // 写成任何过去时刻都会被整片挡掉（partE 的注释里记着这次踩坑）。
  const mk = (name, lines) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x'.repeat(1200) + '\n');
    const base = fs.statSync(p).birthtimeMs;
    fs.appendFileSync(p, lines.map((l, i) => `${fmtLine(base + 5000 + i * 1000)} [W] ${l}`).join('\n') + '\n');
    return { p, base };
  };

  try {
    const cases = [
      { label: 'F① hit → 扫码登录成功 ⇒ 已自愈（当晚 22:54→22:55 就是这个形状）',
        lines: [HIT, OK_SCAN], wantRecovered: true },
      { label: 'F② hit → 免扫码恢复（只有 Online registered!）⇒ 也算自愈',
        lines: [HIT, OK_RESTORE], wantRecovered: true },
      { label: 'F③ 登录成功 → 之后又 hit ⇒ 真死，必须动手',
        lines: [OK_SCAN, HIT], wantRecovered: false },
      { label: 'F④ hit → OK → hit ⇒ 真死（比的是**最后**一条命中）',
        lines: [HIT, OK_SCAN, HIT], wantRecovered: false },
      { label: 'F⑤ 只有 hit ⇒ 真死',
        lines: [HIT], wantRecovered: false },
    ];
    for (const [i, c] of cases.entries()) {
      const { p, base } = mk(`f-${i}.log`, c.lines);
      const r = scanDeadSession({ now: base + 120000, logFiles: [p] });
      const recovered = r.lastOkAt > r.lastHitAt;
      check(`   ${c.label}`, recovered, c.wantRecovered);
      check('   └ 判死本身不受影响（命中 ≥1 仍为真）', r.dead, true);
      console.log(`      hits=${r.hits} 最后命中=${r.lastHitAt ? fmt(r.lastHitAt) : '—'}` +
        ` 最后登录成功=${r.lastOkAt ? fmt(r.lastOkAt) : '—'} → ${recovered ? '✅ 不重启' : '🔴 该重启'}`);
    }
    console.log('');

    // F⑥ 反向：暖机噪声不许凑数（三条 pattern 必须同现于一行）
    const { p, base } = mk('f-noise.log', ['Saved session expired (warmup, 无 retCode)']);
    const r = scanDeadSession({ now: base + 120000, logFiles: [p] });
    check('   F⑥ 只有 "Saved session expired" 的暖机行不算命中（三 pattern 同现才作数）', r.dead, false);
    console.log('');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// === G. [Kick] 佐证 ⇒ 「已证伪」（2026-09-20 新增）===
// 事故：00:42:21 `[Kick] code=1001 异地登录顶号` → 服务端作废会话 → LLBot 同进程每 5 秒重试 restore
//   被回 -10003（15 分钟 130+ 条）。旧代码一律按"有歧义"处理 ⇒ 每 15 分钟重启一次，**空转 5.5 小时**。
// 本组钉死 classifyDeadSession 的四种排列，并**端到端**用 llbot-login-state.js 的真实 kick 解析
//   （不手搓一个 kick 对象喂进去 —— 那样测的是我的构造，不是线上那条路）。
function partG() {
  console.log('════ G. [Kick] ⇒ 已证伪 vs 有歧义（合成日志，不碰线上）════\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dead-kick-'));
  const HIT = 'Saved session expired, will need QR login: SSO trpc.msg.register_proxy.RegisterProxy.SsoInfoSync failed: retCode=-10003, extraMsg=身份验证失败，请你重新登录。(w21)';
  const KICK = 'core [Kick] code=1001 (异地登录顶号) title="下线通知" desc="你的账号当前登录已失效，请重新登录。"';
  const OK = 'qq-protocol [QQ Server] Online registered!';

  const mk = (name, lines) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, 'x'.repeat(1200) + '\n');
    const base = fs.statSync(p).birthtimeMs;
    fs.appendFileSync(p, lines.map((l, i) => `${fmtLine(base + 5000 + i * 1000)} [W] ${l}`).join('\n') + '\n');
    return { p, base };
  };

  try {
    const cases = [
      { label: 'G① 只有 -10003、日志里没有 [Kick] ⇒ suspect（保持原行为：重启重试）',
        lines: [HIT], want: 'suspect' },
      { label: 'G② -10003 + [Kick]（kick 在最后）⇒ proven（**冻结重启**，不是"有歧义"）',
        lines: [HIT, KICK], want: 'proven' },
      { label: 'G③ [Kick] → 登录成功 → -10003 ⇒ suspect（kick 早于最后登录成功，不连坐）',
        lines: [KICK, OK, HIT], want: 'suspect' },
      { label: 'G④ 先 -10003 再 [Kick] ⇒ proven（顺序无关，只看 kick 是否晚于最后登录成功）',
        lines: [HIT, HIT, KICK], want: 'proven' },
      { label: 'G⑤ 没有 -10003（哪怕有 kick）⇒ none（判死这一档根本没成立）',
        lines: [KICK], want: 'none' },
    ];
    for (const [i, c] of cases.entries()) {
      const { p, base } = mk(`g-${i}.log`, c.lines);
      const now = base + 120000;
      const scan = scanDeadSession({ now, logFiles: [p] });
      // 走**真实**的 kick 解析（与 watch 取 login.kick 是同一条路）
      const loop = scanLoginLoop({ now, logFiles: [p] });
      const got = classifyDeadSession(scan, loop.kick);
      check(`   ${c.label}`, got, c.want);
      const k = loop.kick;
      console.log(`      dead=${scan.dead}(${scan.hits} 条) 最后登录成功=${scan.lastOkAt ? fmt(scan.lastOkAt) : '—'}` +
        ` kick=${k ? `${fmt(k.t)} code=${k.code}(${k.reason})` : '无'} → ${got}`);
    }
    console.log('');

    // G⑥ 边界：kick 与最后登录成功**同一秒**。此时 kick.t > lastOkAt 不成立 ⇒ 落回 suspect。
    //   这是**有意**的：时间戳只到秒，同一秒内谁先谁后无法分辨，而两边的代价不对称 ——
    //   误判 proven = 冻结重启（真需要重启时白等），误判 suspect = 多重启一次（代价小得多）。
    //   宁可多重启一次，也不在没有把握时冻结。
    {
      const p2 = path.join(dir, 'g-same-sec.log');
      fs.writeFileSync(p2, 'x'.repeat(1200) + '\n');
      const b2 = fs.statSync(p2).birthtimeMs;
      const ts = fmtLine(b2 + 5000);          // OK 与 KICK 刻意写**同一秒**
      fs.appendFileSync(p2, `${ts} [W] ${OK}\n${ts} [W] ${KICK}\n${ts} [W] ${HIT}\n`);
      const now = b2 + 120000;
      const scan = scanDeadSession({ now, logFiles: [p2] });
      const loop = scanLoginLoop({ now, logFiles: [p2] });
      check('   G⑥ kick 与最后登录成功同一秒 ⇒ suspect（拿不准就不冻结）',
        classifyDeadSession(scan, loop.kick), 'suspect');
      console.log(`      lastOkAt=${fmt(scan.lastOkAt)} kick.t=${fmt(loop.kick.t)}（同秒 ⇒ 不算"晚于"）`);
    }
    console.log('');

    // G⑦ 反向：kick 对象缺失/形状不对时不许崩，也不许误判成 proven
    check('   G⑦ kick 为 null ⇒ suspect', classifyDeadSession({ dead: true, lastOkAt: 0 }, null), 'suspect');
    check('   G⑦ kick 无 t 字段 ⇒ suspect', classifyDeadSession({ dead: true, lastOkAt: 0 }, { code: '1001' }), 'suspect');
    check('   G⑦ scan 为 null ⇒ none', classifyDeadSession(null, { t: 1 }), 'none');
    console.log('');
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// 造一份"某个进程"的日志：内容行按给定时刻写，mtime 也压到那一刻（pickLogs 按 mtime 新→旧排）。
// ⚠️ 时间戳**整秒对齐**（floor 到秒）：日志行只精确到秒，fmtLine 会把毫秒截掉 ⇒ 拿这个时刻去算
//   `now - t <= 回看窗口` 这类边界，边界值不对齐就会凭空多出最多 999ms。H② 第一次就是栽在这里：
//   测试传 `now - tooOld + 1`（以为留了 1ms 余量），实际差 679ms ⇒ 断言为红，看着像模块写错了。
function mkLogAt(dir, name, lines) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, 'x'.repeat(1200) + '\n');
  const base = fs.statSync(p).birthtimeMs;
  const at = lines.map(l => ({ ...l, at: Math.floor(l.at / 1000) * 1000 }));
  fs.appendFileSync(p, at.map(l => `${fmtLine(l.at)} [W] ${l.text}`).join('\n') + '\n');
  const last = at[at.length - 1].at;
  fs.utimesSync(p, new Date(last), new Date(last));
  return base;
}

// === H. 跨进程回看 kick（2026-09-20 补：kick 被一次重启冲掉 ⇒ 判据退化成 suspect）===
// 现场：09-20 07:07:37 kick → 旧 watch 在 **102 秒后**（07:09:19）重启了 LLBot ⇒ 新代码看到的
//   `kick` 是 null（那条 kick 属于**上一个 LLBot 进程**，被进程门挡掉）⇒ 判 suspect ⇒ 重启循环。
//   上午实测：同一份线上日志，旧口径 suspect / 新口径 proven（差异就是这一组要钉死的东西）。
// 为什么可以跨进程回看而不误伤：classifyDeadSession 另有一条 `kick.t > scan.lastOkAt` 的守卫
//   —— kick 之后若又登录成功过（即会话已被换掉），那条旧 kick 自然被否掉（见 G③）。
function partH() {
  console.log('════ H. 跨进程回看 kick（合成日志，不碰线上）════\n');
  const HIT = 'Saved session expired, will need QR login: SSO trpc.msg.register_proxy.RegisterProxy.SsoInfoSync failed: retCode=-10003, extraMsg=身份验证失败，请你重新登录。(w21)';
  const KICK = 'core [Kick] code=1001 (异地登录顶号) title="下线通知" desc="你的账号当前登录已失效，请重新登录。"';
  const mkTmp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `dead-kick-${tag}-`));
  const dirs = [];
  const fresh = (tag) => { const d = mkTmp(tag); dirs.push(d); return d; };

  try {
    // H① 核心：kick 由**上一个进程**写下 ⇒ kick 为 null，但 kickAny 必须看得见，且判成 proven。
    //   这正是 09-20 07:07 那个现场的形状（旧口径会退回 suspect = 重启循环）。
    {
      const d = fresh('h1');
      // 先造"上一个进程"（更早），再造"当前进程"（更新）—— mtime 决定谁是 recentLogs[0]
      const oldBase = mkLogAt(d, 'llbot-h1-old.log', [{ at: 0, text: KICK }]);
      const nowBase = Date.now();
      mkLogAt(d, 'llbot-h1-now.log', [
        { at: oldBase + 300000, text: HIT },          // 当前进程的 -10003（在 kick 之后）
        { at: oldBase + 301000, text: HIT },
      ]);
      // 把老文件的时间戳固定到"当前进程出生之前"，并保证它 mtime 更旧
      const kickAt = nowBase - 600000;
      mkLogAt(d, 'llbot-h1-old.log', [{ at: kickAt, text: KICK }]);
      mkLogAt(d, 'llbot-h1-now.log', [
        { at: nowBase + 5000, text: HIT },
        { at: nowBase + 6000, text: HIT },
      ]);
      const now = nowBase + 120000;
      const scan = scanDeadSession({ now, logDirs: [d] });
      const loop = scanLoginLoop({ now, logDirs: [d] });
      check('   H① kick 属于上一个进程 ⇒ `kick` 为 null（进程门照旧生效）', loop.kick, null);
      check('   H① 但 `kickAny` 必须带出它（否则洞没补上）',
        loop.kickAny && loop.kickAny.code, '1001');
      check('   H① 旧口径（只喂 kick）⇒ suspect —— 这就是那个 5.5 小时空转',
        classifyDeadSession(scan, loop.kick), 'suspect');
      check('   H① 新口径（喂 kickAny）⇒ proven —— 冻结重启、喊人、给码',
        classifyDeadSession(scan, loop.kickAny), 'proven');
      console.log(`      kick=${loop.kick ? fmt(loop.kick.t) : 'null'} kickAny=${fmt(loop.kickAny.t)} ` +
        `lastOkAt=${scan.lastOkAt ? fmt(scan.lastOkAt) : '—'}`);
    }
    console.log('');

    // H② 回看有界：kick 超出 KICK_LOOKBACK_MS 就不算数（别把陈年 kick 拖来当新证据）
    {
      const d = fresh('h2');
      const nowBase = Date.now();
      mkLogAt(d, 'llbot-h2-now.log', [{ at: nowBase + 5000, text: HIT }]);
      const now = nowBase + 120000;
      const tooOld = Math.floor((now - KICK_LOOKBACK_MS - 3600000) / 1000) * 1000;  // 比窗口还早 1 小时
      mkLogAt(d, 'llbot-h2-old.log', [{ at: tooOld, text: KICK }]);
      const scan = (kb) => scanLoginLoop({ now, logDirs: [d], kickLookbackMs: kb });
      check('   H② 超出回看窗口的 kick ⇒ kickAny 不带它', scan(KICK_LOOKBACK_MS).kickAny, null);
      // 边界三条：窗口**刚好等于** now-t 仍在窗内（判据是 <= 不是 <），再小 1ms 就出窗。
      // 配这种"刚好 + 刚好差一点"的一对，是为了证明前一条不是碰巧过的。
      check('   H② 窗口刚好等于 now-t ⇒ 带出（判据是 <=，不是 <）',
        (scan(now - tooOld).kickAny || {}).code, '1001');
      check('   H② 窗口再小 1ms ⇒ 出窗（证明上一条不是碰巧）',
        scan(now - tooOld - 1).kickAny, null);
    }
    console.log('');

    // H③ 多份日志取**时刻最新**那条 kick（不是"最旧那份文件里的最后一条"）
    //   原先 `kicks[kicks.length-1]` 就会犯这个错：recentLogs 按 mtime 新→旧，数组末位是最旧那份。
    {
      const d = fresh('h3');
      const nowBase = Date.now();
      mkLogAt(d, 'llbot-h3-now.log', [{ at: nowBase + 5000, text: HIT }]);
      const now = nowBase + 120000;
      mkLogAt(d, 'llbot-h3-older.log', [{ at: nowBase - 900000, text: KICK.replace('code=1001', 'code=7777') }]);
      mkLogAt(d, 'llbot-h3-newer.log', [{ at: nowBase - 300000, text: KICK.replace('code=1001', 'code=8888') }]);
      const loop = scanLoginLoop({ now, logDirs: [d] });
      check('   H③ 取最新那条 kick（8888 晚于 7777），不是最旧文件里的 7777',
        loop.kickAny && loop.kickAny.code, '8888');
    }
    console.log('');
  } finally {
    for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

// === I. 有界深挖 + 「否证证据必须同深」（2026-09-20 补，lzt 批「kick 跨进程回看的缺口补」）===
// 两个目的，且**必须一起达成**：
//   ① 缺口：kick 之后 LLBot 又启动过 ≥3 次，那条 kick 就掉出"最新 3 份"窗口 ⇒ 判据退回 suspect
//      ⇒ 重启循环重新开始（重启又把文件数推高，kick 更深）—— 死循环。
//   ② 反噬：深挖 kick 而**不同时**深挖 `Online registered!`，会比不挖**更坏**：
//      `scan.lastOkAt` 是**进程门内**的（要 t ≥ 最新文件的 birthtime），于是"当前进程一次都没登录
//      成功过"时它恒为 0 —— 哪怕第 2、3 份日志里明明躺着一个"比 kick 更晚的登录成功"。
//      ⇒ 一条**早已被否证**的旧 kick 被判 proven ⇒ 冻结自动重启 + 喊人扫码，
//        而那次重启本来可能自愈（误判代价 = 一次人工扫码，漏判代价 = 多等 15 分钟）。
// 夹具形状（rank 由 mtime 决定，mkLogAt 把 mtime 设成该文件最后一行的时间）：
//   rank0 当前进程  -10003 ×2      ← 进程门内，r.lastHitAt 来自这里
//   rank1 上一进程  空
//   rank2 上上进程  Online registered!  ← **否证的主力**，却早于 rank0 出生 ⇒ lastOkAt 看不见
//   rank3 更早      空
//   rank4 最早      [Kick] code=1001    ← 比浅窗（最新 3 份）还深
function partI() {
  console.log('════ I. 有界深挖 + 否证证据同深（合成日志，不碰线上）════\n');
  const HIT = 'Saved session expired, will need QR login: SSO trpc.msg.register_proxy.RegisterProxy.SsoInfoSync failed: retCode=-10003, extraMsg=身份验证失败，请你重新登录。(w21)';
  const KICK = 'core [Kick] code=1001 (异地登录顶号) title="下线通知" desc="你的账号当前登录已失效，请重新登录。"';
  const OK = 'core Online registered!';
  const dirs = [];
  const fresh = (tag) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `dead-deep-${tag}-`)); dirs.push(d); return d; };

  try {
    // I① 主场景：kick 深出浅窗，而否证它的那条 OK 也在浅窗之外（进程门把它挡在 lastOkAt 之外）
    {
      const d = fresh('i1');
      const nowBase = Date.now();
      const at = (minAgo) => nowBase - minAgo * 60000;
      // mtime 必须严格递减：rank 由它决定（最新 → 最旧）
      mkLogAt(d, 'llbot-i1-e.log', [{ at: at(60), text: KICK }]);          // rank4 最早
      mkLogAt(d, 'llbot-i1-d.log', [{ at: at(30), text: 'heartbeat' }]);   // rank3
      mkLogAt(d, 'llbot-i1-c.log', [{ at: at(10), text: OK }]);            // rank2 ← 否证
      mkLogAt(d, 'llbot-i1-b.log', [{ at: at(1), text: 'heartbeat' }]);    // rank1
      mkLogAt(d, 'llbot-i1-a.log', [{ at: nowBase + 5000, text: HIT }, { at: nowBase + 6000, text: HIT }]); // rank0
      const now = nowBase + 120000;
      const scan = scanDeadSession({ now, logDirs: [d] });
      const shallow = scanLoginLoop({ now, logDirs: [d] });                        // 默认：不深挖
      const deep = scanLoginLoop({ now, logDirs: [d], kickDeepFiles: KICK_DEEP_FILES });

      check('   I① 场景是活的：当前进程的 -10003 已构成"死会话"', scan.dead, true);
      // ↓ 这条是整组的支点：证明那条 OK **确实**在浅窗判据的视野之外（否则后面测的是别的东西）
      check('   I① `lastOkAt` 看不见第 2 份里的登录成功（进程门的后果）', scan.lastOkAt, 0);
      check('   I① 浅窗（最新 3 份）里没有 kick ⇒ kickAny 为 null —— 这就是那个缺口',
        shallow.kickAny, null);
      check('   I① 深挖后看得见那条 kick', deep.kickAny && deep.kickAny.code, '1001');
      const okAt = Math.floor(at(10) / 1000) * 1000;
      check('   I① 深挖**同时**带出了那条 OK（okAny）', deep.okAny, okAt);
      check('   I① 反噬：只喂深挖的 kick（不带 okAny）⇒ proven ——— 这就是误判',
        classifyDeadSession(scan, deep.kickAny), 'proven');
      check('   I① 修好：带上 okAny ⇒ suspect（kick 已被否证，重启仍可能自愈）',
        classifyDeadSession(scan, deep.kickAny, deep.okAny), 'suspect');
      console.log(`      kick=${fmt(deep.kickAny.t)} · okAny=${fmt(deep.okAny)} · hitAt=${fmt(scan.hitAt)}`);
    }
    console.log('');

    // I② 对照：把否证的那条 OK 放到 **kick 之前** ⇒ 仍须 proven。
    //   没有这一条，I① 的 suspect 可能只是"extraOkAt 非 0 就 suspect"这个写错也照样绿的性质。
    //   注意 mtime 次序：OK 在第 6 份（更旧）、kick 在第 5 份 —— 必须让 OK 比 kick **早**。
    {
      const d = fresh('i2');
      const nowBase = Date.now();
      const at = (minAgo) => nowBase - minAgo * 60000;
      mkLogAt(d, 'llbot-i2-f.log', [{ at: at(120), text: OK }]);           // rank5 最早（OK 在 kick 之前）
      mkLogAt(d, 'llbot-i2-e.log', [{ at: at(60), text: KICK }]);          // rank4
      mkLogAt(d, 'llbot-i2-d.log', [{ at: at(30), text: 'heartbeat' }]);   // rank3
      mkLogAt(d, 'llbot-i2-c.log', [{ at: at(10), text: 'heartbeat' }]);   // rank2
      mkLogAt(d, 'llbot-i2-b.log', [{ at: at(1), text: 'heartbeat' }]);    // rank1
      mkLogAt(d, 'llbot-i2-a.log', [{ at: nowBase + 5000, text: HIT }]);   // rank0
      const now = nowBase + 120000;
      const scan = scanDeadSession({ now, logDirs: [d] });
      const deep = scanLoginLoop({ now, logDirs: [d], kickDeepFiles: KICK_DEEP_FILES });
      check('   I② 对照：okAny 确实带出来了（不是"没挖到所以没否证"）',
        deep.okAny, Math.floor(at(120) / 1000) * 1000);
      check('   I② OK 早于 kick ⇒ 不构成否证，仍判 proven（证明 I① 的 suspect 来自比较、不是来自 extraOkAt 非 0）',
        classifyDeadSession(scan, deep.kickAny, deep.okAny), 'proven');
    }
    console.log('');

    // I④ **今天线上的真实形状**：kick 与"否证它的那条 OK"**同在 rank 2**（同一个更早的进程：
    //   kick 之后它自己恢复成功了）。这时浅窗**看得见** kick（kickAny 非空）⇒ 若深挖闸门写成
    //   "一条 kick 都没有才深挖"，这一档根本不深挖，而 lastOkAt 又看不见 rank 2 的 OK ⇒ 误判 proven。
    //   ⚠️ 这是我在真实状态上才发现的（线上 kickAny=07:07:37 来自 rank 2）—— 夹具钉住它，别退回。
    {
      const d = fresh('i4');
      const nowBase = Date.now();
      const at = (minAgo) => nowBase - minAgo * 60000;
      mkLogAt(d, 'llbot-i4-c.log', [{ at: at(15), text: 'heartbeat' }]);   // rank2（更早）
      // rank1：kick 在前、OK 在后 —— 同一个进程"被顶号 → 又恢复成功"
      mkLogAt(d, 'llbot-i4-b.log', [{ at: at(10), text: KICK }, { at: at(5), text: OK }]);
      mkLogAt(d, 'llbot-i4-a.log', [{ at: nowBase + 5000, text: HIT }]);   // rank0 当前进程
      const now = nowBase + 120000;
      const scan = scanDeadSession({ now, logDirs: [d] });
      const shallow = scanLoginLoop({ now, logDirs: [d] });
      const deep = scanLoginLoop({ now, logDirs: [d], kickDeepFiles: KICK_DEEP_FILES });
      check('   I④ 浅窗**看得见**这条 kick（所以"一条 kick 都没有才深挖"这个闸门会漏掉本档）',
        shallow.kickAny && shallow.kickAny.code, '1001');
      check('   I④ 但 lastOkAt 看不见 rank1/2 里的 OK（进程门）', scan.lastOkAt, 0);
      check('   I④ 深挖把那条 OK 带出来（okAny）', deep.okAny, Math.floor(at(5) / 1000) * 1000);
      check('   I④ 只喂 kickAny ⇒ proven（误判：白冻结 + 白喊人扫码）',
        classifyDeadSession(scan, shallow.kickAny), 'proven');
      check('   I④ 带上同深的 okAny ⇒ suspect（会话其实恢复过）',
        classifyDeadSession(scan, shallow.kickAny, deep.okAny), 'suspect');
    }
    console.log('');

    // I③ 边界：没开深挖时 okAny 恒 0，且**一份文件都不多读**（健康时的常驻成本必须是 0）
    {
      const d = fresh('i3');
      const nowBase = Date.now();
      mkLogAt(d, 'llbot-i3-b.log', [{ at: nowBase - 600000, text: OK }]);
      mkLogAt(d, 'llbot-i3-a.log', [{ at: nowBase + 5000, text: 'heartbeat' }]);
      const loop = scanLoginLoop({ now: nowBase + 120000, logDirs: [d] });
      check('   I③ 默认（不深挖）⇒ okAny 恒 0', loop.okAny, 0);
      check('   I③ 默认下 logs 只含最新 3 份', loop.logs.length <= 3, true);
    }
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
  partE();
  partF();
  partG();
  partH();
  partI();
  console.log(failed === 0 ? '—— 全部符合预期 ——' : `—— ${failed} 项不符预期 ——`);
}
process.exit(failed === 0 ? 0 : 1);
