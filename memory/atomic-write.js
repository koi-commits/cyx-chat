'use strict';
// 原子写 + **Windows 文件锁重试**（2026-09-19，EPERM 事故）。
//
// 背景：记忆库那批 `.md`/`.json` 全是 tmp→rename 原子写（崩了不写半截）。但在本机这条
// rename 会**间歇性** EPERM —— 实测 2026-09-19 22:19:11 那次 distill：第 1 次写
// `cyx-persona-supplements.md`（改进笔记）成功，**毫秒后**第 2 次写（新事实）报
// `EPERM: operation not permitted, rename '…supplements.md.tmp' -> '…supplements.md'`。
//
// 为什么是 EPERM 而不是"文件被占用"：Windows 上 Node 把 `MoveFileEx(REPLACE_EXISTING)`
// 的失败一律映射成 EPERM/EBUSY/EACCES，覆盖目标文件时只要有别的进程**开着句柄（且没带
// FILE_SHARE_DELETE）**就失败。
//
// 谁开的句柄：**未做进程级取证，不要当成已确证**。
// 已确证的只有两点：① 失败固定在"**同一个文件连写两次**"的**第 2 次**（两次生产实证：
// 09-19 22:19 与同日再一次，第 1 次写 `supplements.md` 成功、毫秒后第 2 次 EPERM）；
// ② 代价是整次 distill 中止 ⇒ 后面的分类/去重/saga/**写索引（唯一提交点）**全不跑，
// 实测 09-12 起「自动提取」块天天归零而「形象改进笔记」照写，`memory-index.json` 冻结 8 天。
//
// 本机候选占用者（**推测，未验证**）：Obsidian（记忆库登记为它的 vault 且开着，而
// `C:\Users\ko'i\.claude` 是 junction → `D:\Claude code\.claude`，所以它盯的正是这个目录）、
// 卡巴斯基 avp.exe、OneDrive.Sync.Service。"第 1 次成功、第 2 次失败"这个形状与"第 1 次
// 改动了文件、把观察者唤醒"吻合，但**本地三次探针都没复现**（见 .scratch/probe-rename-*.js：
// 逐字节相同内容 0/20、0/15；改成内容每次变化、放在真实 vault 目录里仍 0/20）——探针用的是
// 新文件，观察者是否理它本身存疑，所以**探针阴性不构成反证，也不构成确证**。
//
// 所以：把"瞬时被占用"当**可重试**处理，而不是致命错误。重试耗尽才抛（仍然要响，
// 但要先真的试够）。**只重试锁类错误**——磁盘满、路径不存在这类重试没意义，立刻抛。

const fs = require('fs');
const path = require('path');

// 锁类错误码：Windows 上覆盖被占用目标文件的三种映射（Node 不区分得很细，
// 有的版本同一个原因给 EPERM、有的给 EBUSY/EACCES）。
const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EEXIST']);
// 退避序列（ms）：总计约 1.55s。Obsidian 的索引/读取是毫秒级动作，这个量级足够；
// 再长会把 distill 的整体耗时拖起来，而重试本身不该成为常态。
const BACKOFF_MS = [20, 60, 150, 320, 1000];

function isLockError(e) {
  return !!e && LOCK_CODES.has(e.code);
}

// 把 src rename 成 dst，撞锁就退避重试。同步实现——distill 全链路是同步写，不引入异步。
// opts.fs / opts.sleepSync 只为单测注入；生产一律走真 fs 与真睡。
function renameWithRetrySync(src, dst, opts = {}) {
  const fsImpl = opts.fs || fs;
  const backoff = opts.backoff || BACKOFF_MS;
  const sleepSync = opts.sleepSync || defaultSleepSync;
  let lastErr = null;
  for (let i = 0; i <= backoff.length; i++) {
    try {
      fsImpl.renameSync(src, dst);
      return { ok: true, attempts: i + 1 };
    } catch (e) {
      lastErr = e;
      if (!isLockError(e)) throw e;        // 非锁类错误：重试无意义，立刻抛
      if (i === backoff.length) break;      // 退避序列用尽
      sleepSync(backoff[i]);
    }
  }
  const err = new Error(
    `${dst} 被占用，重试 ${backoff.length + 1} 次仍失败（最后一次 ${lastErr.code}）。` +
    `常见占用者：Obsidian（记忆库是它的 vault）/ 卡巴斯基 / OneDrive。原始错误：${lastErr.message}`
  );
  err.code = lastErr.code;
  err.cause = lastErr;
  throw err;
}

function defaultSleepSync(ms) {
  // Atomics.wait 是同步睡的标准做法；Node 主线程允许（非 worker 亦可）。
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

// 原子写：写 tmp → rename 覆盖。tmp 名沿用调用方原来的约定（默认 `<file>.tmp`）。
function atomicWriteSync(file, content, opts = {}) {
  const fsImpl = opts.fs || fs;
  const tmp = opts.tmp || `${file}.tmp`;
  fsImpl.mkdirSync(path.dirname(tmp), { recursive: true });
  fsImpl.writeFileSync(tmp, content, opts.encoding || 'utf8');
  return renameWithRetrySync(tmp, file, opts);
}

module.exports = { atomicWriteSync, renameWithRetrySync, isLockError, LOCK_CODES, BACKOFF_MS };
