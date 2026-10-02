'use strict';
// 单测：notify-mail.js —— **邮件通道已于 2026-10-02 取消**（lzt），这个文件现在钉两件事：
//   ① 剩下那件真东西：`downText`（断线时长的**唯一**文案来源）的边界行为。
//   ② 取消**不许被悄悄回滚**：发信那一步不许再出现在 watch.js 的喊人出口里、模块也不许再导出它。
//      —— 这是"删掉的功能连着理由一起钉住"的老做法（同 watch.js 里 notifyRecovered 那条）：
//      谁哪天想"还是发一封吧"，得先看见这里写着为什么删、代价（人不在电脑前就没人知道）由 lzt 认下。
//      判据只用**正向锚点**（整行代码 / 函数体），不做全文件负则扫描 —— 那会撞上"注释一提名字就提前
//      命中"的自指坑（本仓栽过），而 stripComments 那种去注释器在本仓自己就出过洞（见
//      watch-no-auto-quarantine.test.js 的那段教训：守卫的误报比漏报更坏，它会训练人忽略这条测试）。
// 跑法：node --test notify-mail.test.js
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const mail = require('./notify-mail');
const WATCH = fs.readFileSync(path.join(__dirname, 'watch.js'), 'utf8');

// ── ① downText：回执邮件没了，它还在（对话日志断线注记 + ④ 的合并回放共用）────────
test('红线②：起点不可知时**返回 null**，绝不编一个数字', () => {
  assert.equal(mail.downText(null), null,
    '起点不可知 ⇒ 交给调用方自己说"不知道"，绝不编一个数字（假精确比不说更坏）');
  assert.equal(mail.downText(undefined), null);
});

test('红线②：有起点时报出时长（分钟 / 小时+分钟 / 不足 1 分钟）', () => {
  assert.match(mail.downText(12 * 60000), /断了 12 分钟/);
  assert.match(mail.downText(70 * 60000), /断了 1 小时 10 分钟/);
  assert.match(mail.downText(20 * 1000), /断了不到 1 分钟/);
  assert.doesNotMatch(mail.downText(0), /断了\s*0\s*分钟/, '"断了 0 分钟"是假精确');
});

// ── ② 取消不许被悄悄回滚 ─────────────────────────────────────────────────────
test('★ 邮件通道已取消：模块**只**导出 downText（导出着就迟早有人调）', () => {
  assert.deepEqual(Object.keys(mail), ['downText'],
    'sendMail / notifyPhone / loadConfig / CONFIG_PATH 都在 2026-10-02 随通道一起删了；' +
    '要恢复先看 notify-mail.js 文件头写的理由与代价，再问 lzt');
});

test('★ watch.js 的喊人出口里**没有**第二步：import 只取 downText、alertHuman 只发气泡', () => {
  // 锚点用**整行代码**（裸标识符会被注释里的提及提前命中，本仓栽过）。
  const IMPORT = "const { downText } = require('./notify-mail');";
  assert.equal(WATCH.split(IMPORT).length - 1, 1,
    `找不到（或不止一处）「${IMPORT}」—— 这条 import 是 downText 的来路，也是"只引了它"的凭据`);
  const i = WATCH.indexOf('function alertHuman(title, body) {');
  assert.ok(i >= 0, '找不到 alertHuman 的函数体');
  const body = WATCH.slice(i, WATCH.indexOf('\n}', i));
  assert.match(body, /notifyDesktop\(title, body\)/,
    'alertHuman 必须仍然发桌面气泡（喊人这件事本身没取消）');
  // ⚠️ 签名那一行自己也含 `(title, body)` —— 去掉它再数，否则"两步"和"一步"数出来一样是 2（本仓栽过恒真断言）。
  const calls = body.split('\n').slice(1).join('\n').match(/\(title, body\)/g) || [];
  assert.equal(calls.length, 1,
    'alertHuman 体内只该有**一个**调用 —— 2026-10-02 之前这里是"气泡 + 手机邮件"两步，' +
    '多出来的那一步就是发信（通道已取消，见 notify-mail.js 文件头）');
});

// ── watch.js 的接线钉（静态） ────────────────────────────────────────────────
function idxOnce(src, line, label) {
  const i = src.indexOf(line);
  assert.ok(i >= 0, `${label}：找不到锚点行「${line}」——接线被删了还是改了写法？`);
  assert.equal(src.indexOf(line), src.lastIndexOf(line),
    `${label}：锚点行「${line}」出现了不止一次，indexOf 比距离会失去意义`);
  return i;
}

function bodyOf(src, name) {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `找不到 ${name} 的函数体`);
  return src.slice(i, src.indexOf('\n}', i));
}

test('接线④：喊人挂在冷却闸门**之后**（否则每轮心跳弹一张）', () => {
  // 邮件没了，这条闸门**没有**随之作废：它现在管着桌面气泡，作用一模一样（防刷屏）。
  const gate = idxOnce(WATCH, '  if (Date.now() - lastLoginAlertAt < LOGIN_ALERT_COOLDOWN) {', '冷却闸门');
  const send = idxOnce(WATCH, "  alertHuman('cyx 掉线了，需要扫码', msg);", '喊人调用');
  assert.ok(send > gate,
    'alertHuman 必须在冷却 return 之后 —— 挪到前面就会每轮心跳弹一张气泡');
});

test('★ 接线⑤：扫码告警的那句话必须自带地址（09-28 16:07 那封一个链接都没有）', () => {
  // 现场：lzt 收到的告警写着「cyx 掉线了，需要扫码」，正文里**没有 URL** —— 先喊的是"通用"
  //   那条（不带 URL），而它顺手把 30 分钟冷却用掉了 ⇒ 紧随其后那条**带着** URL 的专用告警
  //   被静默吞掉。收件人收到它就是为了去扫码，一句没有地址的"需要扫码"等于什么都没说。
  //   ⚠️ 邮件通道 2026-10-02 取消了，但这条纪律**照旧成立**：地址现在只落在控制台那一行上
  //   （人离开电脑前得自己记得开 :3099），而"日志即收据"是它唯一还能被读到的地方。
  const body = bodyOf(WATCH, 'alertNeedScan');
  assert.ok(body.includes('scanHint(startScanPage())'),
    '★ 地址只能来自 scanHint(startScanPage()) —— 删了它，"需要扫码"就退回四个字');
  assert.ok(body.includes('console.log(`[watch] 🔴 ${msg}`)'),
    '★ console 打的必须是**发出去的那一句**（日志即收据；两份文案时漏 URL 看不出来）');
  // 只该有**一处**调用：别处再各写一份文案 = 本仓反复栽的"两份拷贝漂移"（OK_RE 漂过一整天）。
  assert.equal(WATCH.match(/scanHint\(startScanPage\(\)\)/g).length, 1,
    '★ 全文件只该有 alertNeedScan 里这一处 scanHint(startScanPage())');
});

test('接线⑥：恢复回执已删（lzt 2026-09-28 定）—— 不许再出现在 watch.js 里', () => {
  // "cyx 回来了"是收件人最不需要的一条：cyx 一登回来就会在 QQ 上开口，人从聊天窗口直接知道。
  //   （2026-10-02 通道整个取消了，这条仍然留着 —— 它钉的是"恢复≠喊人"这个判断本身。）
  assert.ok(!WATCH.includes('notifyRecovered'),
    '★ watch.js 里不该再有 notifyRecovered —— 恢复只落在对话日志的注记上（契约④）');
});
