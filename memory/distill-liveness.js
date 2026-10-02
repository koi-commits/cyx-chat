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

// 移除 distill.pid —— **只删自己写着的那份**（2026-09-19 修）。
//
// 为什么必须比对内容：文件名是固定的，两个 distill 并排跑时**后来的会覆盖先来的 PID**。
// 此时先来的那个退出、若还无条件 unlink，删掉的是**后来者的** PID 文件 ⇒ watch 判活拿到 false
// ⇒ 复位 distilling ⇒ 再拉一个 distill —— 两个并排变三个。
// 这正是当晚 22:57 那对并发（43680 / 29572）的机制候选之一，另两个见 watch.js 的
// isDistillRunning（子进程句柄）与 checkDistillOnStartup（启动宽限）。当晚没有带时间戳的
// PID 文件证据，**无法事后断定是哪一条先响**，所以三条一起堵。
//
// ⚠️ releasePid 被 `process.on('exit', releasePid)` 直接引用，因此**不能给它加带默认值的参数**：
// exit 事件会把退出码当第一个实参传进来，而默认值只在实参为 undefined 时生效 —— 届时 pidFile
// 会变成数字，比对永远不等，PID 文件反而永远删不掉（清理倒退）。要注入路径请用 releasePidFor。
function releasePid() {
  return releasePidFor(DISTILL_PID_FILE, process.pid);
}

// 可测的实现：只有当文件内容仍是 `pid` 时才删。返回是否真的删了。
function releasePidFor(pidFile, pid) {
  try {
    if (!fs.existsSync(pidFile)) return false;
    const cur = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    if (cur !== pid) return false;   // 已被后来者接管：不是我的，别删
    fs.unlinkSync(pidFile);
    return true;
  } catch (e) { return false; }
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

module.exports = { DISTILL_PID_FILE, writePid, releasePid, releasePidFor, isDistillRunning };
