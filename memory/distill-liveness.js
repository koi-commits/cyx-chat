'use strict';
// distill 存活判定（issue 04）—— PID 文件判活，取代旧「系统里有没有 node 进程」的粗判。
// 生产链：distill.js 启动时 writePid() 写自身 PID，退出时 releasePid() unlink；watch.js 用 isDistillRunning(isAlive) 判活。
// 抽成独立模块是为了单测：isDistillRunning 的 aliveCheck 参数可注入假实现，不依赖真实 tasklist / 进程表。

const fs = require('fs');
const path = require('path');

const DISTILL_PID_FILE = path.join(__dirname, 'distill.pid');

// 写自身 PID 到 distill.pid（distill.js 启动时调用）。写失败仅告警不致命——判活是辅助，不是启动前提。
function writePid() {
  try {
    fs.writeFileSync(DISTILL_PID_FILE, String(process.pid), 'utf8');
  } catch (e) {
    console.error('[distill-liveness] 写 PID 文件失败:', e.message);
  }
}

// 移除 distill.pid（distill.js exit 时调用）。失败静默——崩溃/强杀残留的陈旧 PID 文件由 isDistillRunning 查 PID 已死兜底。
function releasePid() {
  try {
    if (fs.existsSync(DISTILL_PID_FILE)) fs.unlinkSync(DISTILL_PID_FILE);
  } catch (e) { /* ignore */ }
}

// 读 PID 文件 → 数字 pid；文件不存在或内容非法 → null。
function readDistillPid(pidFile = DISTILL_PID_FILE) {
  try {
    if (!fs.existsSync(pidFile)) return null;
    const pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// 存活判定：无 PID 文件 → false（即使系统里有别的 node 进程）；有 → 委托 aliveCheck(pid) 查该 PID 是否还活着。
// aliveCheck 由调用方注入——生产是 watch.js 的 isAlive（tasklist /fi "PID eq N"），测试传假实现。
function isDistillRunning(aliveCheck, pidFile = DISTILL_PID_FILE) {
  const pid = readDistillPid(pidFile);
  if (pid === null) return false;
  try {
    return !!aliveCheck(pid);
  } catch {
    return false;
  }
}

module.exports = { DISTILL_PID_FILE, writePid, releasePid, isDistillRunning };
