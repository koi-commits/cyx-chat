'use strict';
/**
 * session-snapshot.test.js — `session-snapshot.js` 的回归测试。
 *
 * 对应 2026-09-19 事故的 LLBot 侧：`[Kick] code=0 (未知)` 让 llbot.js 无条件
 * `deleteSession()` 硬删掉免扫码凭据，之后除了人工扫码没有第二条路。
 * 本模块存在的意义就是：**只要还有一份存档，这一步就不用扫码。**
 *
 * 红线断言：返回的元数据里**绝不能**出现 enc / d2 / d2Key 的内容。
 *
 * 只碰临时目录。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  snapshotIfChanged, restoreNewest, listSnapshots, inspectLive, safeMeta, livePath, DEFAULT_KEEP,
  structurallyValid, canDecryptHere,
} = require('./session-snapshot');

let failed = 0;
const ok = (cond, label, extra) => {
  if (cond) { console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${extra !== undefined ? '  → ' + JSON.stringify(extra) : ''}`); }
};

const UIN = '3981196346';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'cyx-snap-'));
let round = 0;
const freshCase = () => {
  const base = path.join(TMP, `case-${++round}`);
  const dataDir = path.join(base, 'data');
  const snapshotDir = path.join(base, 'snaps');
  fs.mkdirSync(dataDir, { recursive: true });
  return { dataDir, snapshotDir };
};

// 形状与 llbot.js **磁盘上**的 saveSession() 一致：{uin, uid, guid, nick, savedAt, enc}。
// ⚠️ 刻意**不**放顶层 d2 / d2Key —— 那两个是解密 enc 之后才注入内存的，磁盘上没有。
//    本测试第一版就是造了带 d2/d2Key 的假样本，于是"验证"了一个**错的**结构性判据
//    （假样本按假判据通过，真文件按假判据全被拒）。用假样本测判据，样本必须照源码抄。
const SECRET_ENC = 'SUPER-SECRET-CIPHERTEXT-DO-NOT-LEAK';
const SECRET_D2 = 'SECRET-D2-VALUE';
const sessionObj = (over = {}) => ({
  uin: Number(UIN), uid: 'u_abc', nick: '绘梨衣', savedAt: 1758297312000,
  enc: SECRET_ENC, guid: 'bdef2bfc'.repeat(4), ...over,
});
const seed = (dataDir, over) => fs.writeFileSync(livePath(dataDir, UIN), JSON.stringify(sessionObj(over)));

console.log('\n【存档】');
{
  const { dataDir, snapshotDir } = freshCase();
  const r0 = snapshotIfChanged({ dataDir, uin: UIN, snapshotDir });
  ok(r0.taken === false && r0.reason === 'live-missing', '没有活文件 → 不存（live-missing）', r0);

  seed(dataDir);
  const r1 = snapshotIfChanged({ dataDir, uin: UIN, snapshotDir });
  ok(r1.taken === true, '首次存下', r1);
  ok(fs.existsSync(r1.path), '存档文件真实存在');
  ok(fs.readFileSync(r1.path, 'utf8') === fs.readFileSync(livePath(dataDir, UIN), 'utf8'), '存档内容与活文件逐字节一致');
  ok(!fs.existsSync(r1.path + '.tmp'), '不留 .tmp 残骸（原子写）');

  const r2 = snapshotIfChanged({ dataDir, uin: UIN, snapshotDir });
  ok(r2.taken === false && r2.reason === 'unchanged', '内容没变 → 不重复存（心跳不刷屏）', r2);
  ok(listSnapshots({ snapshotDir, uin: UIN }).length === 1, '快照数仍为 1');

  seed(dataDir, { savedAt: 1758297999000 });
  const r3 = snapshotIfChanged({ dataDir, uin: UIN, snapshotDir });
  ok(r3.taken === true, '内容变了 → 再存一份', r3);
  ok(listSnapshots({ snapshotDir, uin: UIN }).length === 2, '快照数为 2');

  // 结构不合法的活文件不存
  fs.writeFileSync(livePath(dataDir, UIN), JSON.stringify({ uin: Number(UIN), nick: 'x' }));
  const r4 = snapshotIfChanged({ dataDir, uin: UIN, snapshotDir });
  ok(r4.taken === false && r4.reason === 'live-invalid', '缺 enc → 拒绝存档（live-invalid）', r4);

  // ★ 事故回归（2026-09-19）：**磁盘上没有 d2/d2Key** 的真形状必须被接受。
  //   旧判据要求顶层 d2/d2Key ⇒ LLBot 写的每一份真文件都被判 live-invalid ⇒ 永不存档。
  const REAL_SHAPE = { uin: Number(UIN), uid: 'u_abc', nick: '绘梨衣', savedAt: 1758297312000, enc: SECRET_ENC, guid: 'bdef2bfc'.repeat(4) };
  ok(structurallyValid(JSON.stringify(REAL_SHAPE)) === true,
    '★ 事故回归：真文件形状（只有 enc、无顶层 d2/d2Key）判为**有效**', Object.keys(REAL_SHAPE));
  ok(structurallyValid(JSON.stringify({ enc: SECRET_ENC })) === false, '只有 enc、没有 uin → 仍判无效（uin 是源码要求的第二道门）');
  ok(structurallyValid(JSON.stringify({ uin: Number(UIN), enc: '' })) === false, 'enc 空串 → 判无效（`if (!data.enc)` 会拦掉）');
}

console.log('\n【保留份数】');
{
  const { dataDir, snapshotDir } = freshCase();
  for (let i = 0; i < DEFAULT_KEEP + 3; i++) {
    seed(dataDir, { savedAt: 1000 + i });
    snapshotIfChanged({ dataDir, uin: UIN, snapshotDir, now: Date.now() + i * 1000 });
  }
  const all = listSnapshots({ snapshotDir, uin: UIN });
  ok(all.length === DEFAULT_KEEP, `只留最近 ${DEFAULT_KEEP} 份`, all.length);
  ok(all[0].mtimeMs >= all[all.length - 1].mtimeMs, 'listSnapshots 新的在前');
}

console.log('\n【还原】');
{
  const { dataDir, snapshotDir } = freshCase();
  seed(dataDir);
  snapshotIfChanged({ dataDir, uin: UIN, snapshotDir });
  const before = fs.readFileSync(livePath(dataDir, UIN), 'utf8');

  const rExist = restoreNewest({ dataDir, uin: UIN, snapshotDir });
  ok(rExist.restored === false && rExist.reason === 'live-exists', '活文件在 → 绝不覆盖（它可能比存档新）', rExist);

  fs.unlinkSync(livePath(dataDir, UIN)); // ← 模拟 llbot.js deleteSession()
  const r = restoreNewest({ dataDir, uin: UIN, snapshotDir });
  ok(r.restored === true, '★ 文件被删后还原成功（= 免掉一次人工扫码）', r);
  ok(fs.readFileSync(livePath(dataDir, UIN), 'utf8') === before, '还原后与存档逐字节一致');
  ok(inspectLive({ dataDir, uin: UIN }).valid === true, '还原出来的文件结构合法（loadSession 会认）');

  const rAgain = restoreNewest({ dataDir, uin: UIN, snapshotDir });
  ok(rAgain.restored === false && rAgain.reason === 'live-exists', '还原后不再重复还原');
}

{
  const { dataDir, snapshotDir } = freshCase();
  const r = restoreNewest({ dataDir, uin: UIN, snapshotDir });
  ok(r.restored === false && r.reason === 'no-snapshot', '没有存档 → 如实说 no-snapshot（只能人工扫码）', r);
}

{
  // 最新一份是坏的 → 跳到下一份有效的
  const { dataDir, snapshotDir } = freshCase();
  seed(dataDir);
  snapshotIfChanged({ dataDir, uin: UIN, snapshotDir, now: Date.now() - 60000 });
  const good = listSnapshots({ snapshotDir, uin: UIN })[0];
  const dir = path.dirname(good.path);
  fs.writeFileSync(path.join(dir, '20990101-000000-deadbeef.json'), JSON.stringify({ uin: Number(UIN), nick: 'truncated' }));
  fs.unlinkSync(livePath(dataDir, UIN));
  const r = restoreNewest({ dataDir, uin: UIN, snapshotDir });
  ok(r.restored === true, '跳过结构不合法的存档，用下一份有效的', r);
  ok(inspectLive({ dataDir, uin: UIN }).valid === true, '还原出来的是有效会话');
}

console.log('\n【强判据：本机解不解得开（复刻 llbot.js 的密钥推导）】');
{
  // ★ 事故回归（2026-09-19）：第一版只用了 COMPUTERNAME，而 llbot.js 的 **win32 分支取的是
  //   注册表 MachineGuid**。于是 9 份完好会话全被判"解不开"，差一点据此让 lzt 白扫一次码。
  //   这里按 llbot.js 的 encryptSensitive() 原样造一份密文，再由被测函数去解 ——
  //   造不出来/解不开就说明密钥推导和 LLBot 对不上。
  const machineKey = () => {
    let id = '';
    try {
      const out = require('child_process').execSync(
        'reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
        { encoding: 'utf-8', windowsHide: true });
      const m = out.match(/MachineGuid\s+REG_SZ\s+([^\s]+)/);
      id = m ? m[1].trim() : '';
    } catch {}
    if (!id) id = process.env.COMPUTERNAME || process.env.HOSTNAME || 'luckylillia-fallback';
    return crypto.createHash('sha256').update('luckylillia-session-v1|' + id).digest();
  };
  const encryptLikeLlmBot = (fields) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', machineKey(), iv);
    const body = Buffer.concat([c.update(JSON.stringify(fields), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  };

  const good = { uin: UIN, uid: 'u', nick: 'x', savedAt: 1, enc: encryptLikeLlmBot({ d2: 'aa'.repeat(20), d2Key: 'bb'.repeat(16), tgt: 'cc', tempPassword: 'dd', tgtgtKey: 'ee' }) };
  ok(canDecryptHere(JSON.stringify(good)) === true, '★ 本机加密的凭据 → 判「解得开」');
  ok(structurallyValid(JSON.stringify(good)) === true, '同时形状也有效');

  // COMPUTERNAME 那条错路（若判据退回旧实现，这里会红）
  const wrongKey = crypto.createHash('sha256').update('luckylillia-session-v1|' + (process.env.COMPUTERNAME || '')).digest();
  const iv = crypto.randomBytes(12);
  const c2 = crypto.createCipheriv('aes-256-gcm', wrongKey, iv);
  const b2 = Buffer.concat([c2.update(JSON.stringify({ d2: 'aa', d2Key: 'bb' }), 'utf8'), c2.final()]);
  const wrongEnc = Buffer.concat([iv, c2.getAuthTag(), b2]).toString('base64');
  ok(canDecryptHere(JSON.stringify({ uin: UIN, enc: wrongEnc })) === false,
    '★ 用 COMPUTERNAME 当密钥造的密文 → 判「解不开」（旧实现的错路，现在必须判否）');

  ok(canDecryptHere(JSON.stringify({ uin: UIN, enc: 'bm90LXJlYWwtY2lwaGVy' })) === false, '乱码密文 → 判否（GCM 认证标签会拦下）');
  ok(canDecryptHere(JSON.stringify({ uin: UIN, enc: Buffer.from('short').toString('base64') })) === false, '字节数 ≤28 的短密文 → 判否（不越界读）');

  // 篡改一位 → GCM 认证失败
  const buf = Buffer.from(good.enc, 'base64');
  buf[buf.length - 1] ^= 0xff;
  ok(canDecryptHere(JSON.stringify({ uin: UIN, enc: buf.toString('base64') })) === false, '密文被改一位 → 判否（认证标签起作用）');
}

console.log('\n【红线：不泄露凭据】');
{
  const { dataDir, snapshotDir } = freshCase();
  seed(dataDir);
  const r = snapshotIfChanged({ dataDir, uin: UIN, snapshotDir });
  const meta = inspectLive({ dataDir, uin: UIN }).meta;
  const flat = JSON.stringify([r, meta, safeMeta(JSON.stringify(sessionObj())), listSnapshots({ snapshotDir, uin: UIN })]);
  ok(!flat.includes(SECRET_ENC), 'enc 密文不出现在任何返回值里');
  ok(!flat.includes(SECRET_D2), 'd2 不出现在任何返回值里');
  ok(!flat.includes('d2Key'), '连 d2Key 这个键名都不出现');
  ok(!flat.includes('guid'), 'guid 也不外传');
  ok(meta.uin === UIN && meta.nick === '绘梨衣', '元数据只给安全字段（uin/nick/savedAt）', meta);
  ok(r.path.includes(UIN), '存档按 uin 分目录');
  ok(fs.statSync(r.path).size > 0, '存档非空');
}

console.log(`\n${failed === 0 ? '✅ 全部通过' : `❌ ${failed} 项失败`}  (session-snapshot)\n`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
process.exit(failed === 0 ? 0 : 1);
