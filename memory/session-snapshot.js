'use strict';
/**
 * session-snapshot.js — `qq-session-<uin>.json` 的存档/还原。
 *
 * 目标：把「每次 LLBot 掉线 = 一次人工扫码」压成「只有会话真被服务端作废才需要扫码」。
 *
 * ## 为什么必须存档（2026-09-19，读了 llbot.js 源码坐实）
 *
 * `qq-session-<uin>.json` 是**重启免扫码的唯一凭据**（`loadSession()` 认它，
 * `quickLogin(uin)` 的前置条件就是它非空）。而 LLBot 在收到 `KickNT` 推送时会**无条件硬删**它：
 *
 * ```js
 * // llbot.js  src/main/qqProtocol/direct-lib/session.ts
 * /** 删除 qq-session-<uin>.json. 异地登录顶号后清掉失效凭证, 强制重新扫码. *\/
 * function deleteSession(uin) { try { unlinkSync(getSessionFilePathForUin(uin)); } catch {} }
 * ```
 *
 * 全 bundle 里 `deleteSession` **只有唯一一个调用点** —— `nt/kicked-offline` 监听器，而且
 * **不备份、不改名、连 `.dead` 都不写**（`.dead-*` 全是我们自己 `quarantineSession()` 的产物）：
 *
 * ```js
 * this.ctx.on("nt/kicked-offline", () => {
 *   ...
 *   if (kickedUin) deleteSession(kickedUin);
 *   deleteMachineGuid();
 *   ...
 * });
 * ```
 *
 * 问题是 **kick 不都是"会话真死了"**。实证 2026-09-19 20:35:12 那次是
 * `[Kick] code=0 (未知) title="" desc=""` —— 真顶号是 `code=1001 (异地登录顶号)` 且带 tips 文案
 * （09-11 两次都是那样）。code=0 是**未知原因的空踢**，会话未必失效，但凭据已经被删了。
 * 那一刻除了扫码没有第二条路。**存档就是为这一类准备的。**
 *
 * ## 为什么只存 json、不存 machine_guid.bin
 *
 * 三条独立证据：
 * 1. `enc` 的加密 key 来自 **注册表 `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`**
 *    （win32 分支；`COMPUTERNAME` 只是读不到时的兜底）—— 那是**操作系统装机时生成、终身跟随
 *    这台机器**的东西，与 LLBot 自己那个 `data/machine_guid.bin`（QQ 协议设备指纹）**是两回事**。
 *    ⇒ 设备指纹怎么轮换，都不影响存档解得开。
 *    ⚠️ 这里原本写的是"key = sha256(…+ COMPUTERNAME)，跟 machine_guid.bin 无关"——
 *    结论对、依据错（见 `getMachineKey()` 注释里那次翻车）。
 * 2. 反过来说，json 里**自带** `guid` 字段：恢复时 `doInitDirectClient` 会执行
 *    `overwriteMachineGuid(Buffer.from(persisted.guid, "hex"))`，LLBot **自己**把设备指纹同步回去。
 * 3. kick 那一刻 LLBot 自己就 `deleteMachineGuid()` + 重新随机生成，再写回文件。
 *    我们若再存一份 guid，只会在恢复时和 json 内自带的那份打架。
 *
 * ## 红线
 *
 * 会话文件是**活凭据**。本模块**永不打印、永不返回** `enc` / `d2` / `d2Key` 的内容，
 * 只回明文元数据（uin / nick / savedAt / 字节数 / 短哈希前缀）。`listSnapshots()` 同理。
 *
 * 回归测试：`memory/session-snapshot.test.js`（require 同一份本文件）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_SNAPSHOT_DIR = path.join(__dirname, '..', 'logs', 'session-snapshots');
const DEFAULT_KEEP = 5;

/** `qq-session-<uin>.json` —— 与 llbot.js 的 `getSessionFilePathForUin()` 一致。 */
function sessionFilename(uin) {
  return `qq-session-${uin}.json`;
}

function livePath(dataDir, uin) {
  return path.join(dataDir, sessionFilename(uin));
}

/** 只提取可安全外传的元数据；**绝不碰 enc / d2 / d2Key**。 */
function safeMeta(raw) {
  let d;
  try { d = JSON.parse(raw); } catch { return null; }
  if (!d || typeof d !== 'object') return null;
  return {
    uin: d.uin ? String(d.uin) : '',
    nick: typeof d.nick === 'string' ? d.nick : '',
    savedAt: Number(d.savedAt) || 0,
  };
}

/**
 * 结构性校验 —— **磁盘上**要长成什么样，llbot.js 的 `loadSession()` 才认。
 *
 * ⚠️ 本函数第一版写的是 `!!(d.enc && d.uin && d.d2 && d.d2Key)`，**是错的**，
 * 会把 LLBot 写出来的**每一份**合法会话都判成无效（2026-09-19 读源码后改正）：
 *
 * ```js
 * // llbot.js  loadSession()
 * if (!data.enc) return null;
 * try { const s = decryptSensitive(data.enc); data.d2 = s.d2; data.d2Key = s.d2Key; ... } catch { return null; }
 * if (!data.uin || !data.d2 || !data.d2Key) return null;
 * ```
 *
 * `d2` / `d2Key` 是**解密 `enc` 之后才注入内存**的，**磁盘上根本没有这两个顶层字段**——
 * `saveSession()` 只写 `{uin, uid, guid, nick, savedAt, enc}`（实测 9 份历史文件顶层键完全一致）。
 * 拿"磁盘上有没有 d2"当判据，等于要求一个永远为假的命题。
 *
 * 危害是**静默**的：`snapshotIfChanged` 会对每一份真文件返回 `live-invalid`（永不存档），
 * `restoreNewest` 永远 `no-valid-snapshot` —— 看起来像"还没攒下存档"，实际是整条自愈链
 * 从第一行就是死的。**这正是"写进代码的断言必须当场验证"那条教训的实例。**
 *
 * 所以这里只查**源码确实要求的两个门**：`enc` 非空字符串 + `uin` 非空。
 * 刻意**不**在这里解密验签——见 `canDecryptHere` 的注释（那是"取快照"和"挑还原候选"
 * 两件事的分工，判据松的那一侧才是安全的）。
 */
function structurallyValid(raw) {
  let d;
  try { d = JSON.parse(raw); } catch { return false; }
  return !!(d && typeof d.enc === 'string' && d.enc.length > 0 && d.uin);
}

/**
 * 复刻 llbot.js 的 `getMachineKey()` —— **win32 分支取的是注册表 MachineGuid**，
 * `COMPUTERNAME` 只是注册表读不到时的兜底。
 *
 * ⚠️ 2026-09-19 实翻过的车：本函数第一版只写了 `COMPUTERNAME`，于是**9 份完好的会话
 * 全部报"解不开"**，差一点就据此让 lzt 去扫码。根因是我读源码时从 `getMachineKey()`
 * 的**中段**开始截的，win32 分支正好被截掉：
 *
 * ```js
 * if (isDockerEnvironment()) machineId = loadMachineGuidSync().toString("hex");
 * else if (process.platform === "win32") {
 *   const m = execSync('reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid', ...)
 *     .match(/MachineGuid\s+REG_SZ\s+([^\s]+)/);
 *   machineId = m ? m[1].trim() : "";
 * } else if (process.platform === "linux") machineId = readFileSync("/etc/machine-id", ...);
 * else if (process.platform === "darwin") { ... }
 * ...
 * if (!machineId) machineId = process.env.COMPUTERNAME || process.env.HOSTNAME || "luckylillia-fallback";
 * ```
 *
 * 教训与「写进代码的断言必须当场验证」同源：**截源码要截完整函数**，半个函数比不读更危险——
 * 它能拼出一个自洽但错误的故事（我当时还据此在模块头写了"key 跟 COMPUTERNAME 有关"的错结论）。
 * 幂等缓存：MachineGuid 装机后不变，每次还原都去 shell 一趟没必要。
 */
let _machineKeyCache = null;
function getMachineKey() {
  if (_machineKeyCache) return _machineKeyCache;
  let machineId = '';
  try {
    const out = require('child_process').execSync(
      'reg query "HKLM\\SOFTWARE\\Microsoft\\Cryptography" /v MachineGuid',
      { encoding: 'utf-8', windowsHide: true },
    );
    const m = out.match(/MachineGuid\s+REG_SZ\s+([^\s]+)/);
    machineId = m ? m[1].trim() : '';
  } catch { /* 读不到就走下面的兜底，与 llbot.js 同构 */ }
  if (!machineId) machineId = process.env.COMPUTERNAME || process.env.HOSTNAME || 'luckylillia-fallback';
  _machineKeyCache = crypto.createHash('sha256').update('luckylillia-session-v1|' + machineId).digest();
  return _machineKeyCache;
}

/**
 * 强判据：这份凭据**在这台机器上**解得开吗？
 *
 * 密文是 `base64(iv[12] ‖ tag[16] ‖ ciphertext)`，AES-256-GCM。GCM 带认证标签，
 * 密钥不对或内容被改会直接抛异常 —— 所以这是"文件本身能不能用"的**真证明**，而非形状检查。
 *
 * **只在挑还原候选时用，绝不用来拦截存档。** 两种失败方向代价不对称：
 *  - 判松了（存了一份其实解不开的）→ 还原后 LLBot `loadSession()` 返回 null →
 *    照旧落到扫码。**代价为零**（本来就要扫）。
 *  - 判严了（拒绝了一份其实好好的）→ 真被 kick 删文件时**无档可还 → 一次人工扫码**。
 *    **代价是真的**。
 * 所以存档侧一律 fail-open，把严格性留到还原侧（那里判错也只是"换下一个候选"）。
 *
 * ⚠️ 注意这只证明**文件完好**，**不证明服务端还认这个会话**（`-10003` 那套歧义照旧）。
 * 还原后能不能登上，只有 LLBot 真的去登才知道。
 */
function canDecryptHere(raw) {
  let d;
  try { d = JSON.parse(raw); } catch { return false; }
  if (!d || typeof d.enc !== 'string' || !d.enc) return false;
  try {
    const data = Buffer.from(d.enc, 'base64');
    if (data.length <= 28) return false;
    const decipher = crypto.createDecipheriv('aes-256-gcm', getMachineKey(), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
    const s = JSON.parse(plain);
    return !!(s && s.d2 && s.d2Key);
  } catch { return false; }
}

function sha8(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

// ── 存档 ───────────────────────────────────────────────────────────────────

/** 列出某个 uin 的存档，新的在前。 */
function listSnapshots({ snapshotDir = DEFAULT_SNAPSHOT_DIR, uin } = {}) {
  const dir = path.join(snapshotDir, String(uin));
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const n of names) {
    if (!/^\d{8}-\d{6}-[0-9a-f]{8}\.json$/.test(n)) continue;
    const p = path.join(dir, n);
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    out.push({ file: n, path: p, mtimeMs: st.mtimeMs, bytes: st.size });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * 登录态健康时把当前会话存一份。内容没变就不存（避免每分钟的心跳刷出一堆同内容快照）。
 * @returns {{taken:boolean, path:string|null, reason:string, bytes:number, sha8?:string}}
 */
function snapshotIfChanged({ dataDir, uin, snapshotDir = DEFAULT_SNAPSHOT_DIR, keep = DEFAULT_KEEP, now = Date.now() } = {}) {
  const src = livePath(dataDir, uin);
  let buf;
  try {
    if (!fs.existsSync(src)) return { taken: false, path: null, reason: 'live-missing', bytes: 0 };
    buf = fs.readFileSync(src);
  } catch (e) {
    return { taken: false, path: null, reason: `read-failed: ${e.message}`, bytes: 0 };
  }
  if (!structurallyValid(buf.toString('utf8'))) {
    return { taken: false, path: null, reason: 'live-invalid', bytes: buf.length };
  }
  const h = sha8(buf);
  const existing = listSnapshots({ snapshotDir, uin });
  if (existing.length) {
    const newestHash = (existing[0].file.match(/-([0-9a-f]{8})\.json$/) || [])[1];
    if (newestHash === h) return { taken: false, path: existing[0].path, reason: 'unchanged', bytes: buf.length, sha8: h };
  }

  const dir = path.join(snapshotDir, String(uin));
  const d = new Date(now);
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const dst = path.join(dir, `${stamp}-${h}.json`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 原子写：先写临时文件再 rename，避免留下半截存档（与本仓其它写路径同一约定）
    const tmp = `${dst}.tmp`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, dst);
  } catch (e) {
    return { taken: false, path: null, reason: `write-failed: ${e.message}`, bytes: buf.length };
  }

  // 只留最近 keep 份
  const all = listSnapshots({ snapshotDir, uin });
  for (const s of all.slice(keep)) { try { fs.unlinkSync(s.path); } catch { /* 留着无害 */ } }

  return { taken: true, path: dst, reason: 'changed', bytes: buf.length, sha8: h };
}

// ── 还原 ───────────────────────────────────────────────────────────────────

/**
 * 当前会话文件缺失时，用最新存档补回来。
 * **只在缺失时动手**——文件在就绝不覆盖（它可能比存档新）。
 * @returns {{restored:boolean, from:string|null, reason:string, bytes:number, meta:object|null}}
 */
function restoreNewest({ dataDir, uin, snapshotDir = DEFAULT_SNAPSHOT_DIR } = {}) {
  const dst = livePath(dataDir, uin);
  if (fs.existsSync(dst)) return { restored: false, from: null, reason: 'live-exists', bytes: 0, meta: null };

  const snaps = listSnapshots({ snapshotDir, uin });
  if (!snaps.length) return { restored: false, from: null, reason: 'no-snapshot', bytes: 0, meta: null };

  // 从新到旧挑一份：**先要有形状，再优先挑"在这台机器上解得开"的**
  // （存档可能跨机器轮换过，或 COMPUTERNAME 变过；解不开的那份还原出去也是白搭，
  //  但比"什么都不还原"强——LLBot 会 fall-through 到扫码，与不还原同一结局）。
  let shapeOk = null, shapeRaw = null;
  for (const s of snaps) {
    let buf;
    try { buf = fs.readFileSync(s.path); } catch { continue; }
    const raw = buf.toString('utf8');
    if (!structurallyValid(raw)) continue;
    if (!shapeOk) { shapeOk = s; shapeRaw = raw; }
    if (!canDecryptHere(raw)) continue;
    const wrote = writeLive(dst, buf);
    if (wrote) return { restored: true, from: s.path, reason: 'restored', bytes: buf.length, meta: safeMeta(raw) };
    return { restored: false, from: s.path, reason: wrote, bytes: 0, meta: null };
  }
  if (shapeOk) {
    const buf = Buffer.from(shapeRaw, 'utf8');
    const wrote = writeLive(dst, buf);
    if (wrote === null) return { restored: true, from: shapeOk.path, reason: 'restored-undecryptable', bytes: buf.length, meta: safeMeta(shapeRaw) };
    return { restored: false, from: shapeOk.path, reason: wrote, bytes: 0, meta: null };
  }
  return { restored: false, from: null, reason: 'no-valid-snapshot', bytes: 0, meta: null };
}

/** 原子写活文件（tmp → rename，与本仓其它写路径同一约定）。成功返回 null，失败返回 reason。 */
function writeLive(dst, buf) {
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const tmp = `${dst}.tmp`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.renameSync(tmp, dst);
    return null;
  } catch (e) {
    return `write-failed: ${e.message}`;
  }
}

/** 当前活文件的状态（存/还原前的诊断用）。 */
function inspectLive({ dataDir, uin } = {}) {
  const p = livePath(dataDir, uin);
  try {
    if (!fs.existsSync(p)) return { exists: false, path: p, bytes: 0, valid: false, meta: null };
    const raw = fs.readFileSync(p, 'utf8');
    return { exists: true, path: p, bytes: Buffer.byteLength(raw), valid: structurallyValid(raw), meta: safeMeta(raw) };
  } catch (e) {
    return { exists: false, path: p, bytes: 0, valid: false, meta: null, error: e.message };
  }
}

module.exports = {
  sessionFilename,
  livePath,
  listSnapshots,
  snapshotIfChanged,
  restoreNewest,
  inspectLive,
  structurallyValid,
  canDecryptHere,
  safeMeta,
  DEFAULT_SNAPSHOT_DIR,
  DEFAULT_KEEP,
};
