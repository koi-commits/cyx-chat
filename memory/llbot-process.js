'use strict';
// LLBot 进程表判据（2026-09-19）—— 补 watch.js 漏掉的那一整类故障：**llbot.js 进程整个消失**
//（崩溃 / 被 OOM 杀 / 任务管理器结束 / 那个 cyx-llbot 命令行窗口被关掉）。
//
// 为什么以前接不住：watch 判 LLBot 死活**全靠端口与日志**。spawn 只发生在 restartLLBot，而它的三个
//   触发条件（死会话 / sign 过期 / 协议层重试循环）读的**全是 LLBot 自己写的日志行** —— 进程死了
//   不写日志 ⇒ 三条件恒假 ⇒ 永不拉起。实证：进程没了它只判红，再弹一个文案写死"需人工扫码"的
//   气泡（而这一档拉起即自动登录、根本不用扫码），然后红着等人。
//   判据必须落在**进程表**上 —— 这是唯一不依赖 LLBot 合作的信号。
//
// 与 killLLBotAll 共用同一个过滤式：**「杀」与「查」必须认同一件事**。两边各写各的判据，
//   正是 llbot-login-state.js 那次"假绿与假红同时发生"的成因（watch 与 status 各写一份）。

// 按命令行认身份，不按端口：退登态 :3001 未监听，按端口找是空操作（多实例泄漏那次的坑）。
const PS_LLBOT_FILTER = "$_.Name -eq 'node.exe' -and $_.CommandLine -like '*llbot.js*'";

const PS_KILL_LLBOT = `Get-CimInstance Win32_Process | Where-Object { ${PS_LLBOT_FILTER} } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
const PS_LIST_LLBOT_PIDS = `Get-CimInstance Win32_Process | Where-Object { ${PS_LLBOT_FILTER} } | Select-Object -ExpandProperty ProcessId`;

// PowerShell 输出 → PID 数组。纯函数（不碰进程表），测试直接喂字符串。
// 空输出 = 没有匹配进程（PowerShell 对空结果**不打印任何东西**，不会打一行空白），所以空数组是对的。
function parsePids(stdout) {
  return String(stdout == null ? '' : stdout)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
}

// 查活着的 LLBot 进程。`exec` 是注入点：(psCmd) => stdout；生产里是 watch 的 psRun（execSync 包一层）。
// ⚠️ 查询**失败返回 null，不是 []**：「查不到」与「没有」必须分开 —— 把查询失败当成"进程不在"
//    会凭空拉起一个，而 llbot 正在跑时多拉一个正是多实例抢 3080/3085 的成因。
//    代价也不对称：漏拉一次 = 晚一分钟恢复（下一轮还会查）；错拉一次 = 杀掉正在登录的那个进程。
function findLLBotPids(exec) {
  try {
    return parsePids(exec(PS_LIST_LLBOT_PIDS));
  } catch (e) {
    return null;
  }
}

// 该不该判「进程不在」—— 纯判据。与查进程分开：查是副作用（起 PowerShell），判是纯函数，可穷举测试。
// 四个前提缺一不可：
//   booting     → 刚起 / 刚被 watch 拉起的 120 秒内，端口本来就不通，此刻拉起就是无限重启
//   onebotPort  → :3001 通 = 有实例在跑，轮不到我们插手
//   webui       → WebUI 也在 = 有活着的实例（哪怕没登上去，也该走 quick-login 那条路）
//   pids 为空数组 → 进程表**确证**没有。null（查询失败）不算，理由见 findLLBotPids。
function isLLBotProcessGone({ booting, onebotPort, webui, pids }) {
  if (booting || onebotPort || webui) return false;
  return Array.isArray(pids) && pids.length === 0;
}

module.exports = {
  PS_LLBOT_FILTER, PS_KILL_LLBOT, PS_LIST_LLBOT_PIDS,
  parsePids, findLLBotPids, isLLBotProcessGone
};
