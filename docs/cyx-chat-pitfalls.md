# cyx-chat 踩坑记录（全集）

> 2026-09-13 从 `D:\Claude code\CLAUDE.md` 抽出，原文照搬未改写。
> 原因：根 CLAUDE.md 每会话全量加载，49k 字符中此处独占 18.9k。
> 根文件只留 5 条最高频摘要 + 本文件索引。

## 踩坑记录


- **换 QQ 号要删 cc-connect session** — `C:\Users\ko'i\.cc-connect\sessions\` 下有旧 QQ 的缓存，不删会导致消息路由到错误会话
- **filter /replay 回投 user_id 必须数字** — 卡死恢复回投（watch.js → POST /replay）构造入站消息时，`user_id`/`self_id`/`message_id` 必须与真实 OneBot 一样是 **number**。用字符串会被 cc-connect 当系统消息路由进 default 会话（s1/s18），cyx 回复归 `user_id:0` → filter 丢弃，lzt 永远收不到（2026-08-10 根因）
- **watch.js 孤儿出站会丢 cyx 回复** — `/replay` 回投和 physio 注入都绕过 LLBot，LLBot 日志里没有对应 lzt 入站 → `pendingLzt` 为 null → parseLine 第 242 行旧逻辑直接 `return null` 丢弃 cyx 回复（记忆断档）。2026-08-10 已改为孤儿出站也单独记一条 cyx（不编造 lzt 时间），对话日志只读真相不受影响
- **cc-connect 重启后不会自动重连 filter** — filter 死了，cc-connect 的 :3002 连接不会自己回来（cc-connect 是 client）。重启 filter 后必须确认 `filter :3003/inject/health` 的 `ccAlive:true`，否则要重启 cc-connect（watch.js 1min 内拉起）
- **PMHQ 重装会覆盖 OneBot 配置**（PMHQ 已停用，此坑不再触发）— 历史问题：重装 PMHQ 会把 `ob11.connect[0].enable` 重置为 `false`，需重新设 `true`
- **cc-connect config.toml 不生效** — 如果一直走 feishu 默认值，删掉 `C:\Users\ko'i\.cc-connect\` 整个目录重建
- **cc-connect lock 文件** — 重启前如果报 lock 错误，删 `.config.toml.lock` 或用 `--force`
- **LLBot 重启后 cyx 不回消息** — 旧 filter.js 会把上游断开事件级联给 cc-connect（`ll.on('close') → cc.close()`），cc-connect 重连后 Claude Code 子进程已死。2026-07-24 改为 filter.js 独立重连 + 消息缓冲，不再级联关闭 cc-connect
- **start.bat 二次运行失败** — 旧 filter.js 占 :3002 导致新实例启不来。已在 start.bat 开头加清理逻辑（杀旧 cc-connect + 释放 :3002）
- **LLOneBot 入站贴纸 type 是 `mface`** — 不是 `market_face`。sanitizeInbound 原来只处理 `market_face`，mface segment 穿透到 Claude Code → cyx 看到空消息。已加 `mface` 分支
- **LLBot 报错 "请指定 group_id 或 user_id"** — cyx 回复了 filter.js 的送达确认系统消息（`user_id: 0`）→ LLOneBot 拒绝。filter.js 已拦截 `user_id: 0` 出站
- **贴纸文件路径不一致** — `sticker-library.json` 记的是 `[包名] 贴纸名.gif`，磁盘实际文件是 `(包名) 贴纸名.png`。`STICKER_ALIAS_MAP` 按磁盘实际扫文件，但 `recognizeSticker` 旧代码用库路径会找不到文件
- **LLOneBot 不支持发送 mface** — 只能收不能发。贴纸出站改用本地 GIF/PNG 文件以普通图片方式注入
- **LLBot 退登后按端口杀不掉 → 多实例泄漏 + quick-login 打错实例**（2026-08-17 事故）— sign 服务 `api-auth.luckylillia.com` 网络故障（tls handshake eof）→ auth_token 校验失败登不上；watch 每 15min 自动重启但 `killByPort(:3001)` 在退登态是空操作（:3001 未监听）→ 每次重启泄漏一个进程，堆到 6 个实例抢 webui 端口（3080→3085）；`autoLoginLLBot` 写死 :3080 全打在最早卡死的实例上，且 LLBot quick-login 的 `success:true` 是"发起即返回"不代表真登录 → health.log 连续"自动登录成功"但心跳 `OneBot:❌`。已修（watch.js）：`killLLBotAll()` 按命令行匹配杀全部 `llbot.js` + `findWebuiPort()` 从最新日志解析真实 webui 端口
- **LLBot 继承 HTTPS_PROXY → FlyingBird 代理挂时 sign 全天登录失败循环**（2026-08-23 全天事故）— llbot 的 Rust reqwest 走环境变量 `HTTPS_PROXY=http://127.0.0.1:7892`（FlyingBird 监听端口）。代理 08:00-13:39 下线 → sign 请求 `api-auth.luckylillia.com` 全被拒（tunnel error connection refused）→ sign 初始化 5 次重试后永久失败 → 登录失败 → watch 每 15min 重启循环 + quick-login 假阳性。已修：**llbot 启动时清空代理 env 直连 sign**（start.bat + watch.js restartLLBot 的 spawn `env:{...process.env, HTTP_PROXY:'', HTTPS_PROXY:''}`）+ 加固可加 hosts pin（见下）。另外 **spawn llbot 必须带 `--qq 3981196346`**（`getSpecifiedUin(argv)` 恢复 qq-session，不带会走全新扫码登录、quick-login 报"请输入密码"）
- **llbot 扫码"过期"真因是死会话，不是 sign**（2026-08-25）— 现象：登录总显示"已失效/过期"，WebUI :3080 在但 :3001 不开。日志链：加载保存会话 → `retCode=-10003 身份验证失败` → `SsoInfoSync timed out after 10000ms` → 扫码确认走不通 → 手机判过期。**根因 = 保存会话服务器端已作废**，非代理、非时钟（时钟正常）。⚠️ **`[SignToken] acquired ""` 纯良性**——成功登录也照常打印，别误判为病根。修复 = **死会话改名 `.dead` 强制干净扫码**（`qq-session-3981196346.json`→`.dead`），重启后直走全新 QR，握手能过 → `:3001` 开。另：**2026-08-23 的"清空 env 直连 sign"已改回走 `:7892`**（start.bat / watch.js restartLLBot 设 `HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:7892`）——此网络下 sign 直连实测 TLS 失败（`CRYPT_E_REVOCATION_OFFLINE`）、走代理健康；前置为飞鸟系统代理 + 关 TUN。判据：**先看日志有无 `-10003`/`SsoInfoSync timed out`**（有=死会话，改名强制扫码），再谈代理。
- **cc-connect 陈旧 run/api.sock 挡住重启**（2026-08-23）— 旧实例崩溃会遗留 `%USERPROFILE%\.cc-connect\run\api.sock`（0 字节），新实例把它当"已有实例在跑"启动即退出（日志只见 cmd /K 窗口、无 cc-connect.exe 进程、filter `ccAlive:false`）。start.bat/watch.js restartCCConnect **只清 `.config.toml.lock` 不够，必须一并删 api.sock**（已修）。症状判断：`Get-Process cc-connect | ? {$_.Name -eq 'cc-connect.exe'}` 为空但 cmd /K 窗口还开着
- **sign 服务加固（可选）**：Windows hosts 加 `104.21.75.32 api-auth.luckylillia.com`（Cloudflare 真实 IP，0.6s TLS 直达验证过），sign 完全绕开 FlyingBird 假 IP DNS（198.18.0.2）。加后若 Cloudflare IP 变更导致 sign 失败，删掉这两行即可
- **残留 shutdown.flag 毒杀新 watch.js**（2026-08-23）— stop.bat 写 `logs\shutdown.flag` 等 watch 优雅退出；若旧 watch 已被 taskkill（来不及消费 flag），flag 残留 → **下一个 start.bat 起的 watch.js 5 秒内扫到 flag 就优雅退出**，记忆管道静默全停（watch 死了 = 自动记忆/健康监控/自动重启全没）。已修：start.bat 步骤 0 清 `logs\shutdown.flag`。症状：watch.js 进程没了、watch.pid 空、health.log 停更。排查先 `ls logs/shutdown.flag`
- **start.bat 在 Git Bash 后台/管道下跑会错乱**（2026-08-23 观察）— `timeout /t N` 被 GNU timeout 顶掉（`timeout: invalid time interval '/t'`，不等待直接继续）、含 em-dash `—` 的中文 echo 行被 cmd 按 GBK 解析错乱（`'ot' is not recognized`）→ 流程顺序/时机不可靠（今天 13:52 起的一次卡到 14:10 才走到 cc-connect/watch 步骤）。**start.bat 请双击运行，别用 cmd //c 后台跑**
- **双击 start.bat → 双 LLBot → EADDRINUSE :3001**（2026-08-24 事故）— 开机后 19:05:21 双击 start.bat，防重锁靠 `netstat :3002.*LISTENING` 探测，但 filter 在 llbot 启动 +10s timeout 之后才起 → 双击窗口内 :3002 无人监听 → 拦截失效 → 两个 start.bat 各起一个 llbot.js（LLBot 日志同秒两遍 `LLBot 8.0.14` + WebUI 分裂 3080/3081）→ 争抢 :3001，后到者 `listen EADDRINUSE`；两个实例各绑一半端口（一个 OneBot 正常被 filter 连、一个只挂 webui 半残），半残实例长期占资源（`killByPort(:3001)` 还杀不掉它）。已修（start.bat，UTF-8+CRLF）：① 步骤 0 开头加**真实防重锁** — `pids\_startup.lock` 存 Unix 秒时间戳，120s 内重复 start.bat 直接拦截（一行 PowerShell，stop.bat 已删此锁、锁自动过期不挡正常重启）；② 移除旧的 `echo started,... > pids\_startup.lock` 写入（与防重锁锁文件冲突）；③ 清理阶段加**按命令行杀所有 `llbot.js`** 兜底（`taskkill /im llbot.exe` 杀不到 node.exe；只按 :3001 端口杀会漏掉 OneBot 未绑上、只挂 webui 的半死实例）。**start.bat 是 UTF-8 不是 GBK**（PowerShell 5.1 按 ANSI 读才显乱码），改 .bat 保持 UTF-8 + CRLF

- **watch.js 死锁回放旧消息 → 无限"卡死重启"循环**（2026-09-03 事故，已修）— 症状：cyx 接"查很多家/全网对比"的开放研究（本次是几十家机场/跑路黑名单）时连发多个 WebFetch/WebSearch，最后一个工具调用 `tool_result` 没返回 → 该 turn 永不闭合 → cyx 说不出下一句。watch 读 cc-connect 台账时发现最后一条仍是 `user`（`last.content` = lzt 最早那句"好的，查吧"，因坏 turn 未闭合而永停在最早批准句）→ 误判"死锁"，每 5min 杀 claude+cc-connect 并 `/replay` **旧的"好的，查吧"** → 把同一个坏 turn 反复重新触发 → 无限重启空转，cyx 持续麻醉（本次 12:56–13:36 卡 40+ 分钟、重复 9 次）。**排查**：`logs/health.log` 连续多条 `🔴 卡死重启 — "......"` 且 preview 恒定 = 回放的是旧消息；`~/.claude/projects/D--Claude-code-cyx-chat/<agent_session_id>.jsonl` 里 `tool_use` 数 ≫ `tool_result`（本次 60/19）且最后若干条 tool_use 无配对 = turn 未闭合。**已修（watch.js）**：① 回放改用 `readNewestLztMsg()` 从对话日志取**最新真实 lzt 消息**（不再回放台账里卡住的旧消息）；② 加**死锁熔断** `STUCK_RESTART_LIMIT=3`——同一消息连卡 3 次即**停止回放**并写健康日志，等 lzt 下一条新消息自然驱动，不再无限重启。**行为侧**：cyx 的开放型研究最多抓 2–3 次就收口给结论（见 cyx-chat/CLAUDE.md 关键规则）。**手动恢复**：`stop.bat` → 双击 `start.bat`；若 resume 仍回放坏 turn，把该 `<agent_session_id>.jsonl` 转录改名备份让其起新会话

- **LLBot sign 走 FlyingBird 代理 → :3001 起不来卡登出循环**（2026-09-04 事故，已修）— 症状：`:3001` 不监听、watch 健康日志 `OneBot:❌` 但 llbot 进程活着，LLBot 日志反复 `sign 未初始化 (auth_token 未配?)` / `Saved session expired` / `[SignToken] acquire failed`。**真根因**：sign 域名 `api-auth.luckylillia.com` 的 sign 调用走 env `HTTP_PROXY=:7892`（FlyingBird），该代理 TLS 上游**间歇性 schannel 握手失败**（实测走代理 0/3，直连 3/3），sign 引擎初始化失败 → LLBot 掉二维码重登 → 二维码也要签名 → 死循环卡登出。**两个易误判点**：① 那句"auth_token 未配?"是**连环表象不是病根**（auth_token.txt 存在且日志 `auth_token 校验通过`），病根是 sign 初始化失败；② sign 服务本身可达（直连返回 400/405，说明服务器活着），故障全在代理这一跳。**修复（watch.js spawn env）**：加 `NO_PROXY:'localhost,127.0.0.1,::1,api-auth.luckylillia.com'` → sign 直连绕开代理（hosts pin `104.21.75.32 api-auth.luckylillia.com` 是可选的更彻底加固但需管理员写 hosts；09-04 实测本地 DNS 已解析到真实 Cloudflare IP，只加 NO_PROXY 即可修）。**watch 加固**：`checkSignExpiry` 原来只认"sign 过期"三 pattern，卡登出循环的 `sign 未初始化`/`获取登录二维码失败`/`sign failed for wtlogin` 都不匹配 → 已加 `SIGN_WEDGE_PATTERNS` + 阈值（5min 内 ≥5 条才算真卡死，避免正常暖机误触发），让卡死登出也能触发整进程重启。**判据**：`curl -x http://127.0.0.1:7892 --noproxy ... api-auth.luckylillia.com`（schannel 失败 0/3）+ `curl --noproxy '*' ...`（200/400 成功）= 代理 TLS 坏，走 NO_PROXY

- **status.js「出站」24h 窗口误报警**（2026-09-04，已修）— 症状：`node status.js` 输出 `❌ 异常组件: 出站`，但管道其实健康（LLBot 已登录、cyx 近几分钟正常送达、lzt 无未答消息）。**根因**：status.js `出站` 行的 ok 规则是「`outboundWindows().err24h === 0`」——只要 24h 窗口内出现过任意一次出站失败就标红；而 LLBot 短暂登出恢复期（本次 19:44-19:45）filter 送不出的失败会一直挂在窗口里，哪怕过后 LLBot 恢复、出站已通也持续误报。**已修**：换成 `outboundHealthOk()`，只看「最新出站结局」——无错误→健康；有错误但最近一次成功送达晚于上次错误→已恢复→健康；仅错误且其后无任何成功→真的发不出去→异常。**判据**：filter `GET :3003/metrics` 的 `outboundEvents` 里最近一条 delivered 晚于最后一条 error = 健康；`累计 25/25/2`（25 请求全 25 送达、2 错误已过时）是「通」不是「坏」。**区分**：顶部「最近错误」那行是**信息行（历史）**，不属于组件判定，别被 `❌ 异常组件` 吓到先看这条。

- **死会话（保存会话被 QQ 服务端作废）→ :3001 不监听**（2026-09-10 复发，已自动化）— ⛔ **本条尾部的「已自动化：自动改名 `.dead-<日期>`」处置已于 2026-09-19 被推翻并删除**，见本文件末尾 09-19 那条；本条余下的**症状描述与判据仍然有效**，只有"改名"这个动作不再存在。⚠️ 另注意 09-19 查明：`-10003` 有歧义（同一回码同时是"会话真作废"与"签名没签上"），本条把它当"死会话判据"是**过宽**的。 症状：`:3001` 不监听、`OneBot:❌` 但 llbot 进程活着，WebUI :3080 在；LLBot 日志反复 `Found saved session … attempting restore` → `Saved session expired, will need QR login: SSO trpc.msg.register_proxy.RegisterProxy.SsoInfoSync failed: retCode=-10003, extraMsg=身份验证失败，请你重新登录。(w21)` → 掉进 QR 分支 → watch 每 15min 重启 → 无限循环。**与「sign 过期」「sign 卡登出循环」是三件不同的事**——死会话 **quick-login 无源可恢复，只能人工扫码**，重启一百次也没用。**判据（先看这个再谈代理）**：日志有 `retCode=-10003` + `身份验证失败，请你重新登录` 且同行带 `Saved session expired` = 死会话；只有 `sign 未初始化 (auth_token 未配?)` 而后面紧跟 `auth_token 校验通过` = **良性暖机表象，别被带偏**（08-25 与 09-04 两次都栽在这个误判上）。**本次排查证据**：LLBot 日志在关机前 meta_event 每 3s 稳定跳动、无任何报错，最后一行是 `有一个 Websocket 连接断开` → 会话是**在离线窗口里被服务端作废的，不是被踢下线**；session 文件时间戳 08-25 22:39（稳定跑了 16 天），死于 09-10 00:23→23:23 那段关机时间。**修复（人工，本次）**：`qq-session-3981196346.json` → `.dead-20260910`（只改名不删，可回滚）→ 重启 llbot 直走干净 QR → 扫码 → `Login successful` + `OneBot V11 WebSocket server started 127.0.0.1:3001`；对照：修复前每次都夹 `Saved session expired … -10003` 卡住不放，改名后一路无 -10003 直接出码。**已自动化（watch.js `checkDeadSession`，2026-09-10）**：判据 = 10min 窗口内 ≥3 条**同时**含三条 pattern（同现才算，避暖机噪声）〔⚠️ 这两条 2026-09-13 被实测证伪并重写——阈值 3→1、补「只看当前 LLBot 进程」的门、取消时间窗口，见下方 09-13 条〕→ 自动改名 `.dead-<日期>` + 重启 llbot；健康日志写明 `🔴 会话已被服务器作废 → 需手动扫码登录（quick-login 无法恢复）`，不再是含糊的"自动登录超时需手动"；15min 冷却防重复改名。实测：死会话日志 63 条命中、健康/正常运行日志 0 条误触发。`restartLLBot(reason)` 新增 reason 参数区分 sign / dead-session 两种结局。**为什么会发生**：① 第三方协议客户端（qq-protocol 逆协议）被 QQ 风控周期性清理——**不可控**，是该生态固有代价；② cyx 号在别处（手机/其他客户端）登录会把 bot 会话挤掉——**可控**，别处别登。频率 07-28 → 08-25 → 09-10，约 **2~4 周一次**。**恢复成本**：改前「发现→翻日志诊断→人工改名→重启→扫码」，改后只剩「发现→扫码」。

- **sign 直连（NO_PROXY 那一跳）间歇 `tls handshake eof`**（2026-09-10/11 观察到，**结论：不动配置**）— 现象：LLBot 日志 `[Sign/warn] [Sign] /api/sign/compute: network error (attempt N/6), will retry: error sending request for url (https://api-auth.luckylillia.com/api/sign/compute): client error (Connect): tls handshake eof`，成串出现（重试间隔 ~5s），随后自愈。**本次时刻**：09-10 23:51:56 / 23:52:01 / 23:52:07（三连）→ 23:59:40 → 09-11 00:05:26 / 00:05:31。**期间消息全部正常送达**（00:00:15、00:01:45、00:02:32、00:03:07、00:03:21 的 `send_private_msg` 逐条确认），status.js 全绿。**判据（最重要）**：**重试预算从未被耗尽**——全历史 LLBot 日志 `attempt 6/6` 出现 **0 次**，每串都在 1~3 次内自愈 → 这是"抖"不是"坏"，**别看到就动手**。**不是新问题，是复发**：`tls handshake eof` 计数 09-02 ×10、09-04 ×45、09-10 ×6（09-04 峰值正是 sign 事故当天）。**⚠️ 当前线路与 08-23/09-04 记录不同**：watch.js:1331 spawn env 现为 `HTTP_PROXY/HTTPS_PROXY=http://127.0.0.1:7897`（Flybit/Clash Verge）+ `NO_PROXY=localhost,127.0.0.1,::1,api-auth.luckylillia.com`；**`:7892`（飞鸟）现已不监听**（`netstat` 只剩 :7897）——上述两条历史记录里的 :7892 是当时的端口，不是今天的事实。**⚠️ 方向与 09-04 相反**：09-04 是"走代理坏、直连好"→ 加 NO_PROXY 修好；**这次抖的是直连这一跳**（被 NO_PROXY 豁免的 sign 域名本身）。照搬 09-04 的结论去删/改 NO_PROXY 会踩反。**处置=不动**：① 重试预算从未耗尽，代价只是数百 ms 延迟；② 半夜改一条在工作中的链路，风险大于收益；③ :7892 前车之鉴说明代理侧 TLS 同样会坏，反向切换不是"更安全"只是"换一条会坏的"。**若日后加密到可见**（真出现 `attempt 6/6`，或消息延迟肉眼可感）：**白天**实测两条路再定——`curl --noproxy '*' https://api-auth.luckylillia.com/`（直连）vs `curl -x http://127.0.0.1:7897 https://api-auth.luckylillia.com/`（走 :7897），哪条稳走哪条，改 `watch.js:1331` 的 spawn env。**顺手更正一条旧记录**：09-04 那条写着 hosts pin `104.21.75.32 api-auth.luckylillia.com` 是"可选的更彻底加固"，但 **watch.js 注释已自陈该 hosts 条目实际并不存在**（直连靠正常 DNS 解析）——别再以为已 pin。**⚠️ 2026-09-27 更新**：本条描述的 `NO_PROXY` 里那个 `api-auth.luckylillia.com` 已删除（TUN 下本就不生效，理由见本文件末条），现为 `localhost,127.0.0.1,::1`；上面引的 `watch.js:1331` 是当时的行号，此后已漂移，改这块请按符号名定位。

- **残留 WebUI 标签页 / 错 token 会把 LLBot 账户锁 1 小时**（2026-09-11，已加固）— 症状：watch.js 自动 quick-login 全部 403、健康日志"自动登录超时需手动"，但 llbot 进程活着、`:3080` 也在。**根因**：LLBot `authMiddleware`（`llbot.js` ~55578）对**所有** `/api/*` 生效，`X-Webui-Token` 一错就累加**模块级** `globalLoginAttempt.consecutiveFailures`，满 4 次 → `lockedUntil = Date.now() + 1h`；锁定期间 quick-login 一律 403。工作区无任何代码请求 `/api/config` → 触发源是**浏览器里残留的 WebUI 标签页**拿旧 token 定时连打。**判据（关键）**：只认**响应体**的 `{"success":false,…,"locked":true,"remainingMinutes":N}`；日志里的「账户锁定中，剩余N分钟」是 `logAccess()` 的**文案**，**不在**响应体里，别拿日志当判据。`globalLoginAttempt` 是**进程级**，重启 llbot 即清零（本次就是这么解开的）。**已加固（watch.js `autoLoginLLBot`）**：解析到 `data.locked` 即放弃本轮并如实上报需人工，不再空转重试（原逻辑实测会刷满 20 次约 60s 且解不开锁）。**预防**：别长期挂着 LLBot WebUI 标签页，改过密码后关掉所有旧标签页。

- **用看图程序直接打开 `login-qrcode.png` 会锁死 LLBot 出码**（2026-09-11，自查教训）— 扫码时用 `Start-Process` 把 `D:\LLBot\bin\llbot\data\temp\login-qrcode.png` 交给 Windows 照片查看器 → 照片应用对 PNG 持**排他锁** → LLBot 反复 `获取登录二维码失败 { Error: UNKNOWN: unknown error, open '…login-qrcode.png', errno: -4094, syscall: 'open' }`，二维码再也刷不出来（表现为扫码流程卡死，易误判成"死会话又来了"）。**判据**：出码失败带 `errno: -4094` + `syscall: 'open'` = **文件被占**，不是网络/账号问题。**处置**：杀掉看图进程（本次 `Photos` PID 8804 + 372xx + `ApplicationFrameHost`），用 `[System.IO.File]::Open($p,'Open','ReadWrite','None')` 验证可写 → LLBot 约 40s 内自愈重新出码。**规矩**：**先 `Copy-Item` 到别处（如 `D:\Downloads\`）再打开副本**，永远不要直接打开 `data\temp\` 下的原图。

- **扫码登错号 → 管道全绿却在用错账号收发**（2026-09-11 事故，已加固）— 症状：死会话后人工扫码，扫的是主人自己的 QQ（2677900455）而非 cyx（3981196346），但 `:3001` 正常、心跳正常、`status.js` 照样全绿——管道一路以错号跑下去。**判据（唯一可信信号）**：LLBot 按**登录成功**的账号写下 `data\qq-session-<uin>.json` / `config_<uin>.json`——有 `qq-session-2677900455.json` 而没有 `qq-session-3981196346.json` = 登错号。⚠️ **别拿日志里的 `Specified login uin: 3981196346` 判定**——那是**请求**的号（`--qq` 参数值），登错号时它照样写着请求值，拿它判会正好漏掉这类事故。**修复**：杀 llbot → 错号 session 改名隔离 → 带 `--qq 3981196346` 重启 → 明确扫 cyx 的号（对照：登对时 `Login successful` 后 `nick: 绘梨衣`，登错时 `nick: koi`）。**已加固（status.js）**：新增 `EXPECTED_UIN`（读 `config/identity.json` 的 `qq.cyx`）+ 扫活跃 `qq-session-<uin>.json` 得实际 uin，`LLBot` 行 `uinOk === false` 直接判异常（`❌ 登录账号不对：…（应为 …）`）；无活动会话文件时保持「未知」不误报。**登错号唯一副作用**：cyx 分身在错号上自动回了一条身体关怀（自发自收，无第三方）。**红线**：cyx 号在别处（手机/其他客户端）登过会把 bot 挤掉——别处别登。

- **sign 报错只认「当前这个 LLBot 进程」写下的——旧进程日志会被重复消费**（2026-09-11，已修）— 症状：watch.js 重启后紧跟着一条 `🔴 Sign过期自动重启`，看着像又出了新的 sign 故障，**实际是凭空多出来的一次白重启**（LLBot 本来好好的，重启前后 llbot PID 就该不变）。**根因**：`checkSignExpiry()` 扫的是 `getRecentLogs(3)`——会把**已被替换掉的旧 LLBot 进程**留下的日志一并扫进来；那上面的 sign 报错多半早已被消费、进程也已重启恢复，再拿它判定就是**重复触发**。**实证**：`llbot-2026-9-11 21-57-36.log` 里 22:01:18 那行 `[E] sign [Sign/error]` 触发了 22:01:36 的重启（该进程 22:01:41 被杀）；22:04:19 新起的 watch.js 又扫到这**同一行**——距 now 3 分 01 秒，仍在 `SIGN_ERROR_WINDOW_MS`（5 分钟）窗口内 → 白重启一次。**已修（watch.js `checkSignExpiry`）**：加门限 `logTime >= llbotStartMs`，`llbotStartMs = recentLogs[0].stat.birthtimeMs`（最新那份日志的创建时刻）。**NTFS 上 `birthtimeMs` 实测可用，且 == 日志文件名里的进程启动时刻**（`llbot-YYYY-M-D H-M-M-S.log`）；取不到时退化为 0 = 不做门限，**绝不会误吞当前进程的真证据**。**判据（运维一眼识别）**：健康日志里 `🔴 Sign过期自动重启` **紧挨着**一条启动横幅（`📋 模型配置: cc模型=…`）= 就是这条，**不是**新的 sign 事故，别去翻 sign/代理/死会话。**回归验证**：`cyx-chat/memory/watch-sign-gate.test.js`（只读日志，不碰线上文件；`node memory/watch-sign-gate.test.js <epochMs>`）双场景对照——场景A（now=22:04:19，报错属旧进程）改动前 7 命中 → 改动后 0 命中（不触发）；场景B（now=22:01:20，报错属当时活着的进程）改动前后均 7 命中（触发）= **既堵住误报又没削弱真检测**。**线上实测**：09-11 22:12 重启 watch.js，watch PID 17428→45152 而 **llbot PID 保持 30780 不变**，health.log 无 `Sign过期自动重启` 行。⚠️ **只改了 `SIGN_ERROR_PATTERNS` 这一条路径，`SIGN_WEDGE_PATTERNS`（sign 卡登出循环）没加门限**——结构上同样吃 `getRecentLogs(3)`、同样有被旧日志重复消费的可能，只是那边靠「5min 内 ≥5 条」阈值压制，暂未观察到实际误触发；日后若见 `🔴 sign 卡死重启` 也是紧贴启动横幅出现，按同一门限补。

- **被顶号（`[Kick] code=1001 异地登录顶号`）→ 两个监控全报假绿，只能人工扫码**（2026-09-12 事故，已修）— 症状：cyx 突然不回消息，可 `status.js` 全绿、`logs/health.log` 照写「心跳 #N — 正常」、`:3001` 在、心跳照跳——**手上所有现成判据都指向"健康"**。**根因**：cyx 号在**手机端**登录 → QQ 服务端下发 `[W] core [Kick] code=1001 (异地登录顶号) title="下线通知" desc="你的账号当前登录已失效，请重新登录。"` → 协议层会话被服务端作废，此后 LLBot 每 5 秒重试 `Specified login uin: 3981196346, will try qq-session-3981196346.json` **永远失败**（会话已死，quick-login 无源可恢复），只能人工扫码。**⚠️ 与死会话（`-10003`）是两件事**：顶号**不产生** `-10003` / `Saved session expired`，所以 `checkDeadSession` 一条都不匹配、不会自动改名重启。**⚠️ 假绿是怎么来的（三条判据同时失效）**：① `watch.js` 的 `checkPort(ports.llbot)` 是**裸 TCP 探测**——被顶号后 OneBot WS 适配器**仍占着 :3001**，端口照样通；② `status.js` 的 `// 心跳近（≤5min）→ adapter 在推送 meta_event → QQ 已登录` —— 被顶号后 `meta_event` **照常每 3s 推**（适配器活着 ≠ QQ 登录着），该注释自陈的心跳前提在此不成立；③ `status.js` 的 `ok: llbot.up && llbot.uinOk !== false` —— 会话文件没了时 `uinOk` 是 `null`，`null !== false` → 判绿。**实证（最重要的一条）**：顶号发生在 23:28:34，而 `health.log` 在 **23:31:07**（2 分 33 秒后）仍写 `心跳 #80 — 正常`；它到 23:36:07 才翻红，**而那不是监控发现的——是人手动杀了 llbot 进程**。另：`healthCheck()` 的 `if (ok !== lastHealthOk)` **只在状态变化时才写健康日志**，持续假绿连一行异常都不会留。**判据（运维一眼识别）**：日志有 `[Kick] code=1001` + 其后 `Specified login uin: …` 每 5 秒一条**且不再出现 `Login successful!`** = 被顶号。**已修（2026-09-12 分两轮：先加检测、再收判据）**：**① 判据收进共用模块 `cyx-chat/memory/llbot-login-state.js`** —— 原先 watch.js（裸 TCP 探 `:3001`）与 status.js（看心跳）各写各的，被顶号时同时失效；**判据存两份就一定漂移**，现在两边 `require` 同一份，`judgeLoginState()` 返回**三态**：**绿** = 存在 `qq-session-<cyx>.json` 且不在重试循环（**唯一有证据的一档**）、**黄** = `:3001` 在却没有 cyx 的会话文件（**未知，不是"正常"**：可能暖机中、可能停在扫码页、也可能已被顶号但 LLBot 不再重试）、**红** = 端口不通 / 重试循环火热 / 登错号。**⚠️ 判定优先级：端口 → 重试循环 → 会话文件 → 登错号 → 黄**——重试循环**必须排在会话文件之前**：被顶号时会话文件**可能还在**（LLBot 未必删），先看文件就会把死会话判成绿，而循环是"此刻正在失败"的直接证据。**⚠️ 黄这一档是本次事故的正面教训**：绿色从此必须有证据，"没看见毛病"不再等于健康——否则 LLBot 哪天不再重试、停在扫码页，旧判据会**再次**报假绿。**② 重试循环判据**：窗口内「最后一条 `Login successful!` **之后**」的重试行 ≥ `LOOP_THRESHOLD`（6 条 ≈ 循环跑了 30 秒）即判红——用"成功之后再数"把正常暖机（实测只打 1~2 条）与真卡死分开。**③ 处置：只告警、不重启、不改名**（quick-login 对已被顶掉的会话无源可恢复，而 session 文件本身可能还有救，改名会把它毁掉）；告警走 `console.log` + 写健康日志 + 桌面气泡（`NotifyIcon`，失败只记日志不抛），30 分钟冷却防刷屏。**④ watch.js**：`ok` 从 `onebot && …`（其实只是"端口通"）收紧为 `login.state === 'green' && …`；**登录态变化单独写一行健康日志，且必须挂在 `if (ok !== lastHealthOk)` 门之外**——挂进去等于不写（假绿时 `ok` 恒真、门永不打开，这正是监控全程失明的机制）；心跳改三值（`正常` / `正常（LLBot 登录态未知 ⚠️）` / `异常`）——一个字之差决定人要不要半夜爬起来；**黄不触发任何重启**（避免 09-11 那类白重启）。**⑤ status.js**：`LLBot` 行 `ok` 改三态（`null` = 黄）；**删掉**两条会产生假绿的判据——判绿规则 `ok: llbot.up && llbot.uinOk !== false`（`uinOk` 为 `null` 时 `null !== false` → 判绿）与 `lastMetaAgeS <= 300 → '已登录'` 的推断（适配器活着 ≠ QQ 登录着），心跳与启动标记**降级为纯展示**；`printTable` 三态收口——只有**全部为 `true`** 才打「✅ 全部正常」，有真异常打「❌ 异常组件: …」，**只有未知**打「⚠️ 全部在线，但 … 状态未知」（旧式 `rows.every(r => r.ok)` 里 `null` 是 falsy，会同时掉进 `down` 列表被写成"异常组件"，把"不知道"说成"坏了"）。**⚠️ 一个易错点**：status.js 的「启动标记」（需扫码/会话恢复/auth 已校验）是 head 里 last-wins 的**陈旧**值——今早扫码登成功后 `需扫码` 仍留在日志头部，挂在绿线上就是说反话，故只在红/黄时显示。**⚠️ 归因窗口必须比重试窗口宽**：`[Kick]` 只发生一次、在循环开头，若与重试共用 60 秒窗口，被顶号 3 分钟后才看就只剩「原因未知」——现在 kick 搜索只受 `t >= llbotStartMs` 门限（扫 512KB），只有重试计数用 60 秒窗口。**⚠️ 顺手堵掉一个真隐患**：`if (now - t > 窗口) continue` 只挡"太旧"、不挡"在未来"，`now - t` 为负数时恒假 → **系统时钟被 NTP 往回拨一次，已写下的行就全成"未来"、全被计入 → 立刻假告警**；已加 `if (t > now) continue`（是写回归测试时才暴露的：回看历史时刻，日志里**后来才写**的 86 条重试行被算进了"被顶号之前"）。**回归验证**：`cyx-chat/memory/watch-login-wedge.test.js`（**直接 `require` 真模块**，不再抄一份逻辑进去——抄一份就是下一个漂移点；临时目录伪造会话文件 + 真开一个 TCP 监听端口，只读日志、不碰线上文件；`node memory/watch-login-wedge.test.js [epochMs]`）三组共 15 项断言全过——**A 重试循环**（真实日志）：now=23:31:00（被顶号后 3 分钟）13 重试 → 判红且归因 `[Kick] code=1001（异地登录顶号）`；now=23:28:00（顶号前 34 秒）0 重试 → 不判红；now=09-12 07:21:30（今早登成功后）0 重试 → 不判红；**B 三态**：绿 / 登错号红 / 端口不通红 / 无会话文件黄 / **会话目录读不到黄**（读不到 ≠ 没有，不能塌成红）；**C 优先级**：会话文件在位但重试循环火热 → 必须判红 = **既堵住长期假绿，又没变成狼来了**。**⚠️ 回看历史时刻要传 `logFiles`**：`scanLoginLoop` 默认挑**最新**日志当进程门限，回看历史时会挑到"今天那个进程"、历史日志被整片挡掉（实测重试数假成 0）——`logFiles` 就是为此加的回看入口，生产一律不传。**⚠️ 生效条件**：`watch.js` 改的是源码，**要重启 watch.js 才加载**（09-12 的改动落在 07:17:52 起的 PID 27164 之后，**当前跑的还是旧代码**）；`status.js` 每次现跑，改完即刻生效。**红线（唯一预防手段）**：**cyx 号在别处（手机/其他客户端）登过就会把 bot 挤掉——别处别登**；扫码登成功后**立刻把手机 QQ 切回自己的号（2677900455）**。**顺带复核**：本次三条到 `api-auth.luckylillia.com` 的网络路径同样地抖，重试预算从未耗尽 → **`NO_PROXY` 依旧不动**（见上一条 sign 直连记录）。
- **死会话判据两处洞 → 迟 27 分钟才动手；quick-login 风暴还把待扫的码换掉**（2026-09-13 事故，已修）— 症状：`22:50` 起 cyx 不回消息，`:3001` 始终不监听，llbot 进程活着、WebUI :3080 在；`logs/health.log` 拖到 `23:18:34` 才写第一条 `🔴 LLBot 登录态: LLBot :3001 端口不通`，而 LLBot 日志里 `22:52:32` **就已经有**了 `Saved session expired, will need QR login: SSO trpc.msg.register_proxy.RegisterProxy.SsoInfoSync failed: retCode=-10003 … 身份验证失败，请你重新登录`——**判据迟了 27 分钟**。**根因**（`watch.js` 的 `checkDeadSession`，两处都是"判据与事实不符"）：① **阈值 3** —— 要求 10 分钟窗口内 ≥3 条 -10003，而 LLBot **一次启动只写 1 条**（一次 restore 失败即转 QR 分支等人扫），实测 `22:50:31` 那个进程从头到尾就写了 1 条，于是**永远凑不够**，除非 watch 自己先把它重启三次——而那 27 分钟里没有任何人知道要扫码；② **缺「只看当前这个 LLBot 进程」的门** —— `llbot-login-state.js` 的 `scanLoginLoop` 早用「最新日志的 birthtime = 进程启动时刻」把旧进程的行挡在外面，这里当初漏抄，于是改名重启后**旧进程那 4 条会被再消费一次** → 白改名、白重启（当时只因冷却才没炸）。**同一事故里被日志坐实的并发缺陷**：`autoLoginLLBot(20, 3000)`（20 次 quick-login、间隔 3s，每 2 分钟冷却再一轮 ≈ **600 次/小时**）在**没有会话文件可恢复**时纯属空转，而它每轮都会让 LLBot **重出一张二维码**——人手正在扫的那张**当场被换掉**（`D:\LLBot\bin\llbot\data\logs\webui_access.log` 15:28–15:32Z 每 3s 一条请求为证；"扫了没用"是强相关、未证因果，但那 600 次本身就该修）。**修复**：判据外置为 `memory/dead-session-detect.js`（`scanDeadSession` / `scanQrWait` / `quarantineSession`），watch.js **require 同一份**（判据存两份就一定漂移，09-12 的教训）；**阈值 3→1**（一行里三条 pattern 同现本身就是会话被服务端作废的权威签名，不需要凑数）；补上**进程门**与**时钟回拨门**（`t > now` 跳过——NTP 往回拨一次，已写下的行会全成"未来"，靠"距今多久"的窗口一条都挡不住）；**取消时间窗口**（同一进程写下的 -10003 不会"过期"，窗口只会在 watch 迟到时变成"永远不处理"）；新增 `alertNeedScan()`——**桌面气泡 + 健康日志**，此前"死会话"和"停在扫码页"两条路**都不报警**（只在健康日志留一句含糊的话）；新增 `hasRestorableSession()`——无 cyx 会话文件时**不调** quick-login，改写 `⏭ 跳过 quick-login…`（两个调用点都加了闸）；告警文案带上**扫码页证据**（`scanQrWait`：出过码、且其后没有 `Login successful!` → "停在扫码页等着"），并重申**扫码确认框须显示绘梨衣（3981196346）**、扫完**立刻把手机切回 2677900455**。**顺带修的误报**：重启窗口（杀旧进程 → 新日志出现，约 4–6s）内端口本就必然不通，会误喊"端口不通"（约占重启的 7%），已把 `restarting` 并入 `booting` 宽限一并压住。**验证**：`node memory/watch-dead-session.test.js`（**直接 require 真模块，不抄逻辑**；线上日志只读 + 临时目录做改名）**15/15 ✅** —— 两处洞各自的**反例**都在里面：`22:52:34` 只 1 条命中必须判死（旧阈值 3 会漏的正是这一次）、`23:16:00` 过了旧 10 分钟窗口仍须命中、`23:24:50`（改名重启后）**不得**再被旧进程那 4 条命中、`23:19:34` 的最早命中须归当前进程（`23:16:35`，不是上一进程的 `22:52:32`）、改名**只改不删**且内容原样、文件本就不在时不误报成功。**⚠️ 生效条件**：改的是源码，**要重启 watch.js 才加载**（已重启为 PID 22372，首轮健康检查 `LLBot 登录态 启动 → green: 已登录（qq-session-3981196346.json）`）。**红线不变**：死会话与被顶号都**只能人工扫码**——`quick-login` 无源可恢复（LLBot 的 `quickLogin → loadSession` 找不到会话文件**直接 throw**："session 已失效…请扫码重新登录"），此刻重启/重试一百次都没用。
- **"会话过期"大多是误报——真判据是 auth_token 的 `allowed_uins` 是否为空**（2026-09-15 定位）— 症状：9/11 起连续 5 天每天 LLBot 死一次，日志 `Saved session expired, will need QR login: SSO trpc.msg.register_proxy.RegisterProxy.SsoInfoSync failed: retCode=-10003, extraMsg=身份验证失败，请你重新登录。(w21)` —— 看上去就是"会话被服务端作废、只能扫码"，和上面两条 09-13/09-12 记录长得一模一样。**实际跟会话无关**：会话文件完好、guid 没变、没有 Kick、`:3001` 是重启后自己起的。**根因链（五步）**：① 新生成/换发的 auth_token **没有绑定 QQ 号**（`curl …/api/sign/info` → `"allowed_uins": []`，`max_uins: 3`）；② LLBot 拿它去签名 → 服务端 **403**（`uin 3981196346 not in your allowed list; bot must wtlogin.login first`，只在 `/api/sign/e` 这条路径上大声报错）；③ LLBot 的 `acquireSignToken` 把 403 **静默降级成空字符串**（源码注释原话："空 token (403 软降级) -> 不刷, 免得 403 情况每次发包都去重试 acquire"，且**整轮进程生命周期内不再重试**）；④ 空 token 签的包被 QQ 拒 → `-10003 (w21)`；⑤ LLBot 把 w21 **误报成"会话过期，请扫码"**。**判据（一眼识别，别再盯 w21 和 `Saved session expired`）**：`curl -H "Authorization: Bearer $(cat D:/LLBot/bin/llbot/data/auth_token.txt)" https://api-auth.luckylillia.com/api/sign/info` → 看 `allowed_uins`，**空数组 = 就是这个**（正常应为 `[3981196346]`）。**⚠️ `[SignToken] acquired ""` 是红鲱鱼，别拿它当判据**：定位到之后实测它**仍然空着**（2026-09-15 01:13 重启那次照样 `acquired ""`），而登录与会话恢复**完全成功**（`acquired ""` 的下一秒就是 `Online registered!`，只读探针 `get_friend_list` 返回 `retcode:0`）——空 token 是 403 的**下游症状**，不是病因。**历史佐证（最有说服力）**：`auth_token.txt` 从 7/28 到 9/14 **一个字节都没变**，却跨越了"能用"（8/27–9/10，日志里有真 sign token，会话活了 16 天）和"不能用"（其余时间全是 `acquired ""`）两个时期 → **变的不是本地 token 文件，是服务端的绑定状态**。**⚠️ 排除项**：LLBot 自身没升级（`llbot.js`/`sign-proxy.win-x64.node` 全是 7月18 23:27，v8.0.14）；网络也不是主因（`/api/bu` 上报通道**整个历史从没成功过**，全是 `tls handshake eof` / `500 replay protection unavailable`，但日志里写明失败后 "token-acquire 继续"、不阻断）。**修复**：见下条（扫码）。**已加自动守卫（2026-09-15）**：判据 `memory/token-binding.js` + watch.js 的 `checkTokenBindingGuard()` —— **每小时**直接问一次 `/api/sign/info`，`allowed_uins` 一旦不是"绑好"的状态就**弹桌面气泡 + 写健康日志**，且只在**状态变化**时喊一次。这是 watch 里**唯一一条主动判据**：另外四套（sign 过期 / 死会话 / 被顶号 / 登录态）全是被动的——从 LLBot 写的日志里读"已经出事了"，而 LLBot 把原因翻译成了"会话过期"，于是四套读到的都是同一个假象，**没有一套会去看服务端那个字段**。本次真正的教训不是"403 怎么来的"，是**它静默坏了 5 天没人知道**——守卫的价值全在赶在 LLBot 死之前响。**两档绝不喊**：`bound`（正常）与 `unknown`（断网 / Clash 没开 / 超时，绝不升级成故障，否则它自己就成了新的假警报源）。**分两种喊法**：空列表 / 错号 → 出路是**扫码**（复用 `alertNeedScan`）；token 失效 / 文件没了 → **扫码救不了、要换新 token**，别让人对着扫码页干等。**⚠️ 重问策略的坑（2026-09-15 冷启动实测）**：第一版把"一小时额度"写在**发请求之前**扣 —— 而冷启动那一刻网络还没起来（LLBot 同屏也在报 `[Sign] auth_token 校验网络失败, 15s 后重试`），守卫问出来的只能是 `unknown`，那一枪却已经把额度用光 → **守卫在你双击完 start.bat 最需要它的场景里沉默整整一小时**（06:50 那次冷启动后 health.log 里一条"绑定"都没有，要等到 07:50 才开口）。已改为**拿到结果之后才定额度**：`unknown` 只退 5 分钟重问、不占整点；并且 `unknown` 档**记一行**（不喊人）—— 否则事后读 health.log 分不清"守卫没跑"和"守卫跑了、网络没起来、在重试"，而"分不清守卫死没死"正是这次事故的教训。策略本体是 `token-binding.js` 的 `nextAskAt()`（纯函数，可测）。**回归测试**：`node memory/token-binding.test.js`（28/28 全过，纯本地假 fetch，钉住"问不到 ≠ 没绑"、"没绑 ≠ 正常"、以及这次这条"unknown 不许占掉整点额度"）；线上实证：首检 `[2026/9/15 01:26:15] ✅ auth_token 绑定: allowed_uins = [3981196346]，已含 3981196346`，修复后重启立即开口 `[2026/9/15 06:54:21]` 同样一行。
- **扫码是"修复 uin 绑定"的手段，不是登录方式**（2026-09-15）— 上条的 uin 绑定**只能靠扫码破局**：管理端 https://auth.luckylillia.com 的「绑定的 QQ 号」卡片**没有"绑定"按钮**（把前端包拉下来实测：用户侧跟 uin 有关的接口只有 `GET /v1/me/uins` 列出 + `DELETE /v1/me/uins/{uin}` 解绑两个，`enroll.ok/conflict/limit` 是**服务端返回码**不是界面操作），绑定由服务端在 **Bot 登录时自动完成**（界面原话："还没绑定 QQ. 用 token 启动 Bot 登一次就会自动绑." / "使用上方 Token 登录 QQ 后自动绑定"）。于是形成**死锁**：`uin 不在 allowed_uins` → `签名 403` → `登不上 QQ` → `无法触发自动绑定` → `uin 永远进不去`。**扫码是唯一出口**（QR 登录走的签名路径不同，实测空 sign token 也能扫成功）。**扫完即一劳永逸**：uin 挂上后 token 流程恢复、会话文件重建，**之后重启电脑走 start.bat 即可，不用再扫**——2026-09-15 实测闭环：扫码登录 → 杀 LLBot 重启 → `Found saved session for UIN 3981196346 … attempting restore` → `[QQ Server] Online registered!` **恢复成功、无需扫码**。**操作要点**：① 用 **cyx 的号（3981196346）** 扫，确认框须显示**绘梨衣**（登错号见上一条 09-11 记录）；② 扫完**立刻把手机 QQ 切回 lzt 自己的号（2677900455）**；③ **扫码期间先停 watch.js** —— 它的 90s 宽限到点会判 `:3001 端口不通` → 重启 LLBot → **把人正在扫的那张码换掉**（09-13 那条 quick-login 风暴的同一个机制），扫完再拉回来。
- **扫码页每约 2 分钟换码，看图器里打开的那张是死图** — LLBot 把二维码写到 `D:\LLBot\bin\llbot\data\temp\login-qrcode.png` 并**每约 2 分钟重写一次**（旧码过期自动换新），但**用看图器打开的那个文件不会自动刷新** —— 看到的是打开那一刻的旧码，于是反复"扫了说过期"，而 WebUI :3080 那张才是活的。**解法**：⛔ **这条的工具已作废 —— `qr-server.js` 2026-09-20 起停用**（它自己文件头就写着"不要再拉起这个文件"）。现在两档入口：watch 判 proven 时**它自己**惰性拉起 `memory/qr-serve.js`；watch 停着时手动 `node .scratch/qr-now.js`。下面是当时的原记录：用 `cyx-chat/.scratch/qr-server.js`（`node .scratch/qr-server.js` → http://127.0.0.1:3099 ），它实时跟随那个 PNG、**自动刷新**，并把 147×147 的原码**放大到 420×420**（`image-rendering: pixelated`，放大不糊），页脚显示码龄、变黄提示即将换新。**注意**：这个是临时排障工具，不是常驻服务。
- **PowerShell 启动带空格的路径，不加引号会被劈开** — `Start-Process -ArgumentList "D:\Claude code\cyx-chat\memory\watch.js"` → 路径从空格处截断，node 报 `Error: Cannot find module 'D:\Claude'` 且**进程静默退出（exit 1）**，表面看只是"没起来"。**解法**：把引号**写进参数字符串里** —— `-ArgumentList '"D:\Claude code\cyx-chat\memory\watch.js"'`。**⚠️ 别被误导**：`llbot.js` 一直这么起都没事，是因为 `D:\LLBot\bin\llbot\` **路径里没有空格**，不是写法对。同类坑见 auto-memory 的 `gitbash-cmd-start-quoting`（Git Bash 侧，`cmd start` 的引号会被 MSYS 啃坏）。

- **⚠️ watch.js 自动改名隔离会话文件 = "每次重启都要扫码"的真正成因（2026-09-19 定位并**推翻**）** — **本条推翻上面 09-10 那条的处置**（那条的"自动改名"已被删除），请以本条为准。

  **需求本体**：`llbot` 每次失效后都要能被 watch 拉起，**且重启不需要扫码**（lzt 2026-09-19 原话："就像 9 月 1 号之前那样"）。

  **根因**：`checkDeadSession()` 命中 `-10003` 就 `quarantineSession()` 把 `qq-session-<uin>.json` 改名成 `.dead-<日期>`。改名是**单向不可逆**的：改完 `quick-login` 就没了源，除人工扫码没有第二条路。而**触发它的判据 `-10003` 本身有歧义** —— 它同时是 ① 会话真被服务端作废 和 ② 签名没签上（sign 通路坏 → LLBot 把 403 静默降级成空 sign token → 包被 QQ 拒）**两件事的同一个回码**；任何"读 LLBot 日志"的判据都只能在 LLBot 已经把它翻译成「会话过期，请扫码」之后被动阅读，**原理上分不开这两者**。

  **代价完全不对称** → 判错 = 毁掉一份**完好**会话 = 一次人工扫码；判对 = 什么也没多得到（会话真死时 quick-login 本就无源可用，扫码是唯一出路，早 15 分钟改名只是早点失败）。**收益为零、风险毁灭性 ⇒ 自动改名这件事根本不该存在**。

  **实证**：09-12~09-17 **六天内连积 5 个 `.dead`**（`bdef2bfc` 下 09-13/14/15/16/17），逐个反解 `savedAt`/`guid` 后确认**每一个里面都是一份真登录成功过的会话**；09-19 18:17:48 它又吃掉了当天刚恢复的那份（`.dead-20260919` 的 **ctime = 18:17:48**，mtime 仍是会话自己的 savedAt —— `renameSync` 不改 mtime，**反查隔离时刻要看 ctime**）。

  **⚠️ 还有一个独立发现：LLBot 用同一句 `Saved session expired` 报两种完全不同的故障。**
  - `… SsoInfoSync failed: sign failed for trpc.msg.register_proxy.RegisterProxy.SsoInfoSync; see [Sign] log above` → **签名失败，会话未必死**
  - `… SsoInfoSync failed: retCode=-10003, extraMsg=身份验证失败，请你重新登录。(w21)` → 包签好了、送到 QQ、QQ 拒绝

  **决定性证据**：09-17 07:51:54 那次是 `sign failed`，**22 秒后（07:52:16）就 `Online registered!`** —— LLBot 喊"会话过期"时，**会话活得好好的**。这正是喂给自动改名的假阳性源。**判据**：看到 `Saved session expired` 先看冒号后面那半句是 `sign failed for …` 还是 `retCode=-10003`，**别只看前半句就断定会话死了**。

  **已改成**（`memory/watch.js`）：
  1. **永不自动隔离** —— `quarantineSession` 从 watch.js 的 require 里**移除**，`checkDeadSession` 只重启、不改名，reason 由 `dead-session` 改为 **`dead-session-suspect`**（措辞也不再写"需手动扫码"，否则会把人误导去扫一次不需要的码）。
  2. **卡死兜底 `checkSessionStuck()`** 接住"永不隔离"留下的那一档：**会话文件在 + sign 通路干净 + 连续 30 分钟登不上** → 弹气泡喊人（**仍然不改名**，判断权交回人手里）。三个清零条件缺一不可（已登录 / 没有会话文件 / sign 有网络错误）—— 少一个就会把"一次网络故障"升级成"一次误判"。**宽限期内跳过判定但不清零**：反复重启却始终登不上恰好是本兜底要抓的病，每次重启都清零它会永远攒不满 30 分钟。
  3. **手动出口**：`.scratch/quarantine-session.js`（默认预演，加 `--yes` 才动，只改名不删）。
  4. **守卫测试** `memory/watch-no-auto-quarantine.test.js`（15 项断言，`node memory/watch-no-auto-quarantine.test.js`）—— 断言「**去掉注释后**的代码不含 `quarantineSession`」。**⚠️ 不要用裸 grep 当判据**：`grep quarantineSession memory/watch.js` **永远有命中**（讲这件事的注释本身就带着这个词，包括被推翻的那条注释）—— 自指陷阱，写下"这里不该出现 X"这句断言就已经让 X 出现了一次。判据必须落在代码上，这正是守卫测试要先 `stripComments` 的唯一原因。

  **同时修掉的第二条根因（sign 通路）**：Clash 全局扩展脚本 `profiles/Script.js` 把 `luckylillia.com` 钉成 `DIRECT`（09-15 的结论，理由"LLBot 默认无代理、签服务必须国内直连"）—— 但 09-19 实测那条路**本身坏掉了**：直连 6 次里 3 次成功但慢（2.4s/5.6s/5.1s）、3 次超时（10~16s）；同一时刻对照 `gstatic` 走 `✈️Final`（美国节点）**204 / 0.42s / 3-3 稳定**。**09-15 的"直连 3/3、走代理 0/3"是在当时那个美国节点（FlyBit）上测的** —— 根子在**那个节点**，不在"走节点"这个策略。已改为 `DOMAIN-SUFFIX,luckylillia.com,✈️Final`（带类型守卫：组不存在则退回 DIRECT，脚本抛异常会整份配置生成失败 = 断网）。改后 sign **3/3 200 / 0.47s**，LLBot 从死循环 `auth_token 校验网络失败` 变成 `auth_token 校验通过`。**⚠️ 改完必须在 Clash Verge 点「重新载入」**，否则生成的配置里还是旧规则。

  **仍未解的第三条（RC3）**：**这份会话确实被 QQ 作了废，没有软件解**。09-19 18:32 那次：sign 健康（`auth_token 校验通过`）、会话文件在、`[SignToken] acquired "" ttl=86400s` —— 与 09-17 **恢复成功那次逐字节相同** —— QQ 仍回 `-10003`。同一份文件 09-17 07:37 和 07:52 都 `Online registered!` 成功过，09-18 07:11 起才失效 ⇒ **服务端作废，不是本地问题**，只能扫一次码。**扫完的验收**（09-19 18:36 实测通过）：`Found saved session … attempting restore` → `Online registered!` → `OneBot V11 WebSocket server started 127.0.0.1:3001`，**全程无二维码**，`.dead` 计数停在 9 不动。

  **顺带排掉的两个假线索**（省下一次重复排查）：① `machine_guid.bin` 的 mtime 每次启动都在变，看着像"设备指纹漂了"—— 实际是 `overwriteMachineGuid()` 在**会话恢复时把 persisted.guid 同步过来**（llbot.js:50873），是**结果不是原因**；② sign 服务 `permissions.cmds` 白名单里没有字面的 `trpc.msg.register_proxy.RegisterProxy.SsoInfoSync`，看着像权限不足 —— 实际被 `trpc.*` 通配覆盖，不是问题。

- **卡巴斯基对 `api.deepseek.com` 做 HTTPS 中间人 → 只有 Node 报 `SELF_SIGNED_CERT_IN_CHAIN`**（2026-09-19 定位，已修）— 症状：`watch.js` 的 distill 子进程间歇性 `fetch failed`，`e.cause.code = SELF_SIGNED_CERT_IN_CHAIN`；**同一个域名同一时刻 curl 却好好的**，看着像"Clash 某个节点做中间人"。**真根因不在 Clash、不在节点、不在代理 env** —— 是**本机卡巴斯基**（`avp.exe`，服务 `AVP21.24`）开着「扫描加密连接」，对 `api.deepseek.com` 做 HTTPS 中间人，用自家根证书重签。抓证书 `tls.connect({rejectUnauthorized:false})` 一看即明：`subject: CN=api.deepseek.com` / **`issuer: O=AO Kaspersky Lab, CN=Kaspersky Anti-Virus Personal Root Certificate`**，远端 `198.18.0.18`（Clash fake-IP）。**为什么只有 Node 挂**：信任库不同 —— curl(Windows) 走 Schannel → **Windows 证书库**（卡巴斯基根在里面）、浏览器/`claude.exe` 同理；而 **Node 自带 `fetch` 只认内置的 Mozilla CA 列表**（没有卡巴斯基根）→ 只有它报 self-signed。**关键判别特征**：① 只有 Node 挂、curl 正常 —— **别拿 curl 的结论去判 Node 的健康**；② **间歇性**：实测 18 次请求 **15 失败 / 3 成功（约 83%）**，而失败耗时只有 **37–102ms** —— **快，所以不是超时**，是"这一条连接有没有被抓去中间人"（成功那 3 次 77–121ms，两者耗时同级）。**炸伤范围实测**：`api.deepseek.com` 中招；`dashscope.aliyuncs.com` / `api-auth.luckylillia.com` / `baidu` / `gstatic` 同期全部正常（卡巴斯基按域名选择性拦截）。**已修**：给会打外网 HTTPS 的 node 进程加 `--use-system-ca`（让它也读 Windows 证书库）—— `start.bat` 里 watch 的启动行加该参数、`memory/watch.js` 里 distill / chapter-card 的 spawn 用常量 `NODE_SYS_CA` 显式带上；实测 **0/18 失败**（TLS 通过、拿到 HTTP 401）。**⚠️ 刻意不用 `NODE_OPTIONS` 环境变量**：它会被子进程继承，watch 拉起 cc-connect 时会把 env 一路传给 `claude.exe` —— 等于在一个会传染给 cyx 大脑的开关上赌它认不认这个 flag；命令行参数只作用于那一个进程。**探针**：`.scratch/probe-deepseek-tls.js`（可复跑，改前改后对比用）。

- **watch.js「停歇触发提炼」缺一条判断 → distill 一失败就每 tick 重触发（空转）**（2026-09-19，已修）— 症状：`watch.js` 三分钟内刷 18 次 `🧠 触发记忆提炼 (停歇 86 分钟)` + 17 次 `fetch failed`，看着像记忆系统坏了。**机制**：三档触发里 ②「自然停歇」**只看 `idleMins`，不看"这段停歇提炼过没有"**；而 `idleMins` 只涨不落、能让循环停下的**只有 distill 成功**（`code===0` → `unDistilled` 归零、`checkpoint.distilling=false`）⇒ **distill 失败一次，条件照旧成立，每个 tick 重触发一次，永不停止**。**上游**：distill 失败本身是上一条（卡巴斯基中间人）导致的 —— 两条互相放大，表象完全一致，**排查时先分清是哪一条**（看蒸馏日志里有没有 `SELF_SIGNED_CERT_IN_CHAIN`）。**已修（watch.js）**：② 加 `distilledSince = checkpoint.lastDistill && new Date(checkpoint.lastDistill).getTime() >= lastMsgTime`，判据变成「**够久 且 这段停歇还没提炼过**」两个条件同时成立。`lastDistill` 是**触发时**就写的（在 `spawn` 之前），所以 distill 失败也算"这段停歇已提炼过"、**不会被立刻重试** —— 这是刻意的：比无限重试好，兜底交给 ①轮数 与 ③2 小时天花板。**守卫测试**：`memory/watch-distill-trigger.test.js`（12 项断言，`node memory/watch-distill-trigger.test.js`）—— 断言去注释后 ② 带 `distilledSince` 且**先定义后使用**、`lastDistill` 写在 `spawn` 之前、①③ 两档没被带走。**⚠️ 又是自指陷阱**：判据必须先 `stripComments`（按行剥），并且测试里专门有一条自检 `ok(!CODE.includes('这段停歇已提炼过'))` 来证明确实剥干净了。
- **思考吃光 `max_tokens` → distill 静默丢结果，记忆冻结 8 天无人报警**（2026-09-19 定位，已修）— 症状：`memory-index.json` / `memory-now.md` 的 mtime 停在 09-11 22:14、**8 天没更新**，而 distill **退出码一直是 0**、watch 从没报警；**同一时段 `cyx-persona-supplements.md` 却在涨**（09-19 21:57 还正常写了改进笔记）—— 看上去像"索引管线单独坏了"。**真根因**：`deepseek-v4-flash` **强制输出 thinking**，而**思考与正文共用 `max_tokens` 这一个预算**；思考一超预算，响应就 `stop_reason='max_tokens'` 且**只剩 thinking 块、根本没有 text 块** ⇒ `api.js` 的 `content.find(b => b.type === 'text')` 返回 `undefined` ⇒ `callClaude` 返回 `''` —— 与"模型没话说"**完全同形**，上层合理地判成"无新事实，跳过"（`main.js` 里那句 `if (!facts …) return`），**索引更新整段被跳过**。而改进笔记走的是另一个变量 `notes`，那一步偶尔没被截断 ⇒ supplements 照涨 —— **表象分裂正是这条最有欺骗性的地方**（"记忆看起来在长，只是索引没动"，会把人往索引/去重/lifecycle 上带）。**决定性实测**（`.scratch/probe-thinking-budget.js`，同一 prompt 连打 6 次）：`max_tokens=4000` 时 **1/6 次静默返回空**（`stop=max_tokens out_tok=4001 thinking=6116 text=0`），成功的 5 次 `out_tok` 已在 2252–3953 —— **贴着天花板飞**；`max_tokens=8000` 时 **0/6 空**，峰值 `out_tok=3798`（余量约 2.1×）。**为什么 8 天没人发现**：`api.js` **从不检查 `stop_reason`** —— `max_tokens` 截断在它眼里和"模型没话说"长得一模一样，**失败不产生任何异常、不留任何日志**。**已修（`memory/distill/api.js`）**：① 默认预算 4000 → **8000**，**当晚再抬到 32000**（订正见下条）；② 认出 `stop_reason==='max_tokens'` → 预算**翻倍重试一次**（8000→16000，现为 32000→64000）；③ 仍截断就**抛错** —— 让 distill 退出码非零，**watch 的 `code === 0` 判据（同批修的「停歇触发空转」）只有在这种"失败会响"的前提下才有意义**。**同类调用点一并抬**：`callClaudeSmall` 的调用方原先传 1000 / 1500 / 2000 / 3000 —— **全部低于思考峰值（约 4500 token）= 抛硬币**，已全部改为不传、统一走 8000 默认（`classify` / `dedupe` / `saga` / `lifecycle` / `langhabits`）。**⚠️ 历史痕迹**：`langhabits.js` 里原有一句注释「max_tokens 必须 ≥ thinking + text（deepseek 强制思考，800 会被思考吃光返回空）」—— **这条规律 8 月就被发现过一次，但只就地修了那一个调用点（800→2000），没意识到它是全家族的问题**，于是同一颗雷在 `callClaude` 上又埋了几个月。**守卫测试**：`memory/distill-api.test.js`（8 项，注入假 fetch 不真发网络请求）—— 断言截断必翻倍重试、两次都截断必抛错（**不许返回空串**）、默认预算 ≥ 8000。**探针**：`.scratch/probe-thinking-budget.js <次数> <预算>`（可复跑，改前改后对比）。
- **同一文件连写两次，第 2 次 `rename` 必 EPERM → 整次 distill 中止，索引不更新**（2026-09-19 定位，已修）— 症状：`[distill] 改进笔记已写入 → …supplements.md` 紧跟着 `[distill] 错误: EPERM: operation not permitted, rename '…supplements.md.tmp' -> '…supplements.md'`，然后本轮再无输出，`memory-index.json` 不动。**判据形状**：第 1 次写**必成功**、第 2 次写**必失败**，同日 3 次运行 **3/3**（21:57:56 / 22:19:11 / 22:21:39）——是确定性，不是"偶尔被占用"。**为什么致命**：`main.js` 里 supplements 写（步骤 3）排在 tech-log(2.5) / lang-habits(2.7) / 早退 / 分类 / 去重 / saga / **写索引**之前，这一步抛错 ⇒ 后面**全都不跑**。**与 RC4 的关系**：两个**互相独立**的 bug，且都**卡在写索引之前**，任一个不修索引都冻结——RC4 是 facts 被截断成 `''` → 走 `无新事实，跳过索引更新` **早退**；本条是 facts 非空、但**根本写不进去** → 抛错**中止**。09-19 先修了 RC4，本条才浮出水面（此前 facts 为空，压根走不到第 2 次写）。**追溯归因（别过度断言）**：`watch.js` spawn distill 用 `stdio:'inherit'`，**不留文件日志**，所以 09-12~09-18 逐日到底是哪一条，**事后无法判定**。唯一能定死的是 **09-15**：那天 tech-log 有节（说明步骤 2.5 跑过了）⇒ 那次**不是**本条（本条会在步骤 3 就抛）⇒ 那天是 RC4。**谁抓的句柄：未取证**。候选 Obsidian（记忆库正是它的 vault，而 `C:\Users\ko'i\.claude` 是 junction → `D:\Claude code\.claude` ⇒ 它盯的就是 distill 正在写的那个目录）/ 卡巴斯基 avp.exe / OneDrive.Sync.Service；"第 1 次改动文件、把观察者唤醒、第 2 次撞上"与这个形状吻合，但**本地 3 个探针全没复现**（逐字节相同内容 0/20、0/15；改成内容每次变化、且放真实 vault 目录里仍 0/20）——探针写的是**新文件**，观察者理不理它本身存疑 ⇒ **探针阴性既不构成反证，也不构成确证**（.scratch/probe-rename-*.js）。**修复**：① supplements 的两次写**合并成一次**原子写——落盘内容**逐字节不变**（仍是两个 `---` 小节、同一个时间戳，去重基线也照旧取"含改进笔记的中间态"），但**不再有"第 2 次"可撞**，且变成**全有或全无**，顺带杜绝了"笔记进了一半、事实全丢"这种分裂；② 新增 `memory/atomic-write.js`（`atomicWriteSync` / `renameWithRetrySync`）：撞 `EPERM/EBUSY/EACCES/EEXIST` 按 20/60/150/320/1000ms（约 1.55s）退避重试，**只重试锁类错误**（磁盘满/路径不存在这类立刻抛），重试耗尽才抛且错误里写明候选占用者；③ 全链路 tmp→rename 站点统一改走它（`distill/{main,index,markdown,langhabits,techlog,persona-check,review}`、`chapter-card`、`index-backup`、`watch` 的 checkpoint + 对话日志、`roll-log`）。守卫 `memory/atomic-write.test.js`（9 项）。④ **原料写失败不再拖垮索引提交**（同一晚追加，lzt 批）：本条暴露的是一个**设计缺陷**——只有 `index.json` 是**提交点**、必须致命，而 supplements / tech-log / lang-habits 都是**幂等的 append 原料**（写前先读现行文件 + 内容级去重：supplements 按条目行、tech-log 按"日期 · 任务"节头、lang-habits 按习惯行 + 同日合并），它们的写失败**没理由把索引一起带走** —— "一份改进笔记写不进去 ⇒ 记忆条目全丢"正是本条最荒唐的地方。现在三个站点统一走 `runOrDefer(label, fn)`：捕获 → 告警 → 把**重试闭包**（**不是内容快照**，这样补写时重新执行、看得见文件最新态，不会把陈旧内容盖回去）挂进队列；索引提交结束后在 `finally` 里 `flushDeferred()` 再补一次。若仍有残留失败 ⇒ 以**非零码退出**（`index.json` 已提交，记忆条目不受影响），交给 watch 重放同一段日志补齐 —— 原料都是内容级去重的幂等 append，重放正好把丢掉的那份补回来。守卫 `memory/distill-main-isolation.test.js`（10 项）。⚠️ **诚实标注未覆盖面**：在**真实** `runDistill` 里"supplements 抛 EPERM 后 index.json 照样提交"**没有端到端验证过** —— 那需要把 memoryDir 沙箱化，而 `config/identity.json` 是硬编码、**无 env 覆盖**，临时改写它会把整个 cyx 管道的写入重定向到沙箱（本会话无人值守，风险远大于收益）。该段目前靠两点支撑：顺序（`runOrDefer` 排在写索引之前，且它**绝不抛**）+ 薄壳测试（`main(runner)` 可注入桩，覆盖正常返回 / 提前 return / 抛错三条出口，断言 flush 必达）。⚠️ **别把退出码 0 当成功**：distill 失败时 `main().catch` 会 `process.exit(1)`（`[distill] 错误: …` 就是它打的），但 watch 的 `child.on('exit')` **只在 `code===0` 时把 `unDistilled` 归零** ⇒ 失败的真正可观测信号是 **`logs/watch-checkpoint.json` 的 `unDistilled` 一直不归零**，而没有任何东西把它报给人。⚠️ 也别把 `[exited with code 0]` 当判据——那是管道里 `tail` 的退出码，不是 distill 的。
  **🆕 现场确认（2026-09-20 00:11，本条修复后第一次完整真实运行）**：`[distill] supplements 已写入（一次原子写）` —— **合并写在线上成功了**（旧形状是第 2 次写 3/3 必失败），落盘后**无 `.tmp` 残留**，且全链路走完：分类 12 条 → LLM 语义去重并 1 → 新条目 11/12 → 🔴 saga 更新（剪枝 107→37）→ `memory-index.md`(33346 字) / `memory-now.md`(7.5KB) 重新生成 → `完成。runCount=266, 总条目=226`；三件套 mtime 齐变 **00:11:28**、`unDistilled` 归零 ⇒ **提交点确实落地**（同一次运行顺带验了 RC4 那侧的修法：全程没出现"只剩 thinking 块"的截断）。
  ⚠️ **但上面那句"未覆盖面"依然成立，别拿这次当它的证明**：本次**压根没触发 EPERM**，所以走通的只是"合并写一次成功"这条**主路径**；`runOrDefer` 的**延期补写**分支（真的抛错 → 挂重试闭包 → 索引提交后在 `finally` 里 `flushDeferred`）**仍然一次都没被执行过**。主路径本来就该成功，EPERM 修复的价值恰恰在没人走过的那条岔路上。

- **长材料合并的预算是独立问题：碎片合并 8000 下 9/9 全截断**（2026-09-19 实测，已修）— 09-19 缺口补提炼的碎片合并阶段，**每一次调用**都在 `max_tokens=8000` 被截断（**9/9**），放大到 16000 后**多数恢复、但不全** —— 同一次运行 8 次合并里 **6 次成功、2 次连 16000 也不够**（日志原文 `[distill] 合并 "cyx" 失败: 响应被 max_tokens=16000 截断（thinking 吃光预算），重试 2 次仍截断`；另一次是 `"lzt"`）。**碎片条数不是唯一预测因子**：`"cyx" 219 条`那次**成功**了，而有的更小反而失败 —— 真正的变量是**思考长度**，它随材料的"难不难"涨、不只看条数。⚠️ 更正记录：本节初稿写的"9/9 全部恢复"是**错的**，那个数是"数了 8000 截断的日志行"推出来的，**不是**逐个确认恢复 —— 看到的日志形状 ≠ 已验证的结论（auto-memory `dont-assert-unrun-invariants`）。原因**不是输出长**（prompt 要求 1-2 条 60-200 字叙事 ≈ 几百 token），而是**输入大 ⇒ 思考长**：碎片动辄两三百条（`"cyx" 219 条` / `"cyx↔lzt" 194 条`），而 thinking 是强制的、与正文**共用同一个预算** ⇒ 8000 全被思考吃光，正文一个 token 都没轮到。**关键认知：`max_tokens` 是上限、不是计费量** —— 短响应按实际生成量计费，抬高上限本身**不花钱**，白花的只有那次被丢弃的截断调用。**修复**：`distill/api.js` 新增 `CONSOLIDATE_MAX_TOKENS`（初值 16000，**当晚再抬到 48000**，见下条订正），`distill/lifecycle.js` 的碎片合并调用显式要它；其余轻量调用走 `DEFAULT_MAX_TOKENS`。翻倍重试兜底仍在，真超长照样抛错而不是无上限加码。**台阶现为 48000 → 96000**（16000 → 32000 在当晚被证伪，见下条）。更根本的一点：抬上限只是抬天花板，思考长度随材料量增长的**根子没动**；真要根治得把大实体**分批合并**（把 219 条切成几批各合并一次），那会改变合并语义 ⇒ **未做，待 lzt 定**。另注意碎片合并的失败**本来就不会中止本轮** —— `lifecycle.js` 把它包在 try/catch 里，只打 `合并 "X" 失败: …` 然后继续。**判别特征**：日志里成串的 `[api] 响应被 max_tokens=8000 截断（仅剩 thinking 块），放大到 16000 重试...`。⚠️ 这条**不是** RC4 的复发：RC4 是"截断被当成空串、静默跳过"，本条是"截断被正确认出、但每次都要重打一次"——前者丢数据，后者只烧钱和时间。

- **上面两条的预算数字当晚被推翻：8000 是"贴着天花板飞"，不是"够用"**（2026-09-19 二次订正，已修）— 上面 RC4 那条拿"8000 下 0/6 空"当依据，**这个依据不足**：那 6 次成功的 `out_tok` 已经是 **2252–3953**（逼近 8000 的一半以上，且思考与正文共用一个预算），是**运气好**而不是有余量。当晚实证它不够：一次真实运行里 `合并 "cyx" 失败: 响应被 max_tokens=16000 截断（thinking 吃光预算），重试 2 次仍截断` —— **从 8000 起、翻倍到 16000、两次都栽**。**另测**：同一份提取 prompt 连打三次，`out_tok` 是 **2399 / 6828 / 4055**（同一输入，**约 3 倍方差**），而 `max_tokens` 上限服务端**连 128000 都接受**（`.scratch/probe-budget-ceiling.js`）。**已改**：`DEFAULT_MAX_TOKENS` 8000 → **32000**（台阶 32000 → 64000）、`CONSOLIDATE_MAX_TOKENS` 16000 → **48000**（台阶 48000 → 96000）；`callClaudeSmall` 的签名本来就是 `maxTokens = DEFAULT_MAX_TOKENS`，改常量即全链路生效（**没有**散落的 8000 字面量，唯一一处是 `dedupe.js` 的注释，已一并订正）。**关键认知**：`max_tokens` 是**上限、不是计费量** —— 短响应按实际生成量计费，抬高上限本身不花钱，白花的只有那次被丢弃的截断调用；余量要按**长尾**给，不能按"上一次跑通了"给。⚠️ **教训**：初稿写下的"8000 有实测依据（0/6）"当时听着很硬，其实是**把一次采样当成了分布**（auto-memory `dont-assert-unrun-invariants` / `reason-from-first-principles`）。
- **①轮数那条触发没有退避 ⇒ distill 一失败就循环重拉**（2026-09-19 定位，已修）— 与上面 ②「自然停歇」那条是**同一家族的第二个洞**：② 修好了（加 `distilledSince`），但 ①「`unDistilled >= DISTILL_MAX_EXCHANGES`」**至今没有任何去重**——唯一的闸门是内存里的 `distilling` 标志，而它在**子进程一退出就复位**（`checkDistill` 开头那段），`unDistilled` 又**只在 `code===0` 时归零** ⇒ **失败一次 = 下一 tick 再拉一次**，节奏由「distill 自身耗时 + tick 间隔」决定。当晚 21:56–21:59 那 18 次是 ② 打出来的；① 这一条**没有单独的次数取证**（两个洞症状同形、日志里分不出是哪个 reason 在刷），但机制在代码上是必然的。**已修**：`checkpoint.distillFailStreak` + `checkpoint.nextDistillAt`，失败按 **2→4→8→16→30 分钟**指数退避（封顶 30 分钟），成功清零；退避闸门放在 `checkDistill` 里**触发日志之前**（先判退避再动手），**不重写 `lastDistill`**（退避不等于"提炼过"）。**为什么敢退避**：失败的损失只是"晚一点提炼"，`unDistilled` 从不在失败时清零 ⇒ **一条都不会丢**，只是延后；而每 tick 重拉会真的把 API 配额烧光（余额耗尽那晚就是这么撞上去的，见下条）。**守卫**：`memory/watch-distill-trigger.test.js` 第 ⑤ 节（退避闸门位置、指数封顶、成功清零、**两个** spawn 点的 exit 处理器都接了失败记账）。⚠️ 写这条守卫时踩了自己的坑：`/noteDistillFailure\(code\)/g` 会把**函数定义行**也数进去（3 而不是 2）——**断言用正则匹配调用点，必须匹配整条调用语句**，别只匹配函数名。
- **distill 的判活会说谎 → 两个 distill 并排跑**（2026-09-19 实证，已修）— 当晚 22:57:51 拉起 distill **43680**，5 秒后又拉起 **29572**，两个同时写同一批记忆文件。**机制**：判活**只有** `memory/distill.pid` 一个来源，而它是**固定文件名**，两个 distill 会**后写覆盖先写**（实证：`cat memory/distill.pid` 是 `29572`，而 43680 也活着）；更糟的是任一方退出都 `unlink` 它（`releasePid` 原来无条件删）⇒ **先退出的那个会把后来者的 PID 文件删掉** ⇒ watch 判活 false ⇒ 复位 `distilling` ⇒ 再拉一个，两个变三个。**触发路径**（按当晚日志顺序复原）：`🧠 触发记忆提炼`（① 走的，此时内存 `distilling` 还是 false、没查 PID）→ 5 秒后 `启动检测：上次 distill 标记残留，进程已不在，重置`（启动检查看到 `checkpoint.distilling===true` 但判活 false）→ 下一 tick ① 又触发。**三条一起堵**（当晚没有带时间戳的证据，**无法事后断定是哪一条先响**）：① `releasePidFor(pidFile, pid)` —— **只删自己写着的那份**（内容比对不等就不删）；② `isDistillRunning` 改为**先看本进程亲手 spawn 的子进程句柄**（`distillChild.exitCode === null`），PID 文件退为**跨进程兜底**（watch 自己被重启后没有句柄可用）；③ `checkDistillOnStartup` 加 **60 秒宽限**（`lastDistill` 在 60 秒内就先别复位——复位的直接后果就是下一个 tick 再拉一个），真死路径仍会复位（宽限只推迟一轮）。**⚠️ 一个必须记住的副作用**：`releasePid` 被 `process.on('exit', releasePid)` **直接引用**，所以它**不能加带默认值的参数** —— exit 事件会把**退出码**当第一个实参塞进来，而默认值只在实参为 `undefined` 时生效 ⇒ 届时 `pidFile` 变成数字、比对永远不等、**PID 文件反而永远删不掉**（清理静默倒退，比误删更难发现）。要注入路径请用 `releasePidFor`；守卫测试里有一条**静态断言**钉住 `releasePid` 保持零参数（`assert.doesNotMatch(src, /function releasePid\s*\([^)]+\)/)` —— ⚠️ 必须是 `[^)]+` 不能是 `[^)]*`，`*` 允许空匹配，那连 `function releasePid()` 本身都算命中、断言永远为红；写它的当天就踩了）。**守卫**：`memory/distill-liveness.test.js`（8 项）+ `watch-distill-trigger.test.js` 第 ⑥ 节。
- **`-10003` 陈旧证据不认"之后已经登录成功" → 把刚自愈的 LLBot 又重启一次**（2026-09-19 实证，已修）— 当晚现场：会话确实坏过（22:47 `[Kick] code=1001 异地登录顶号`），22:48 watch 读到 `-10003` 触发重启；22:55 扫码登录成功（`Login successful! UID: …`）、22:57:58 免扫码恢复也成功（`Online registered!`）；**watch 在 22:57:52 又读到 22:54:37 那条陈旧的 `-10003`，把刚恢复好的 LLBot 再重启了一次**。**为什么进程门控没挡住**：`dead-session-detect` 的 `eachLine` 有一条"只认**当前 LLBot 进程**写下的行"的门（按最新日志文件的 `birthtime` 卡），当晚那条命中落在 `llbot-…-22-54-35.log`（birthtime 22:54:35）**之后**，所以它**是**当次进程的真命中 —— 门控挡不住"同一个进程里先报错、后自愈"这种形状（09-17 那次 `sign failed` → **22 秒后** `Online registered!` 正是这个形状）。**已修**：`scanDeadSession` 同时扫登录成功标记并返回 `lastOkAt`，`checkDeadSession` 加**恢复子句** —— `r.lastOkAt > r.lastHitAt` 即判"会话已自愈，不重启"。**两个细节**：① 子句必须放在 `lastDeadSessionHandledAt = Date.now()` **之前**返回 —— 没动作就不该吃掉那 15 分钟冷却额度，否则紧接着来的**真死会话**会因为"15 分钟内处理过"被静默吞掉；② `OK_RE` 必须含 **`Online registered!`** —— 免扫码恢复路径**只打这一句、不打 `Login successful!`**（当晚实测），只认后者就会在**唯一能自愈的那条路径上**看不见恢复信号（等于没修）。**⚠️ 09-20 发现：那次只改了 `dead-session-detect.js` 那一份 —— 同一个 `OK_RE` 在 `llbot-login-state.js` 里还有第二份拷贝，没跟着改，两份漂移了整整一天**（"判据存两份就一定漂移"的字面重演）。它在那边的用途不同（算「最后一次登录成功之后还有多少次重试」），漏判的后果是：免扫码恢复之后 `lastOkT` 仍停在 -1 ⇒ 60s 窗口内的旧重试全被算成"当前正在失败" ⇒ `retries >= LOOP_THRESHOLD` 误报红 ⇒ healthCheck 弹一张多余的"需扫码"（约 60s 后自愈，但"喊了人去扫码"这件事已经发生）。**已补齐**，守卫 `memory/llbot-login-state.test.js`（4 项，含一条**静态钉**：同时读两份源码、断言两份都不许漏 `Online registered!`，与 `llbot-process.test.js` 读 watch.js 源码同一手法），**该守卫验过它会红**（把宽版改回窄版复跑 ⇒ 正好那两条语义相关的红、两条对照仍绿）。**守卫**：`memory/watch-dead-session.test.js` partF（5 个时序用例）+ `watch-no-auto-quarantine.test.js` 第 ⑤ 节（含"恢复子句在冷却戳之前"的顺序断言）。⚠️ **诚实标注**：修复后**没有**在线上再复现一次（当晚那次 `-10003` 已早于新日志文件的出生时间、根本没进扫描窗口）⇒ **这条只有单元测试覆盖，没有现场验收**。
- **deepseek 余额耗尽（402）→ filter 把报错原文当 cyx 回复原样发给 lzt**（2026-09-19 事故，**当日深夜已修 —— 但本条的两处说法已被推翻，见文件末条**）— 症状：lzt 在 QQ 里**连收 7 条 `API Error: 402 Insufficient Balance`**（23:05:16–23:05:48，LLBot 日志里是 7 行 `send_private_msg` 实发记录）。**根因两层**：① 账户余额在那一刻见底（deepseek 原生错误体 `{"error":{"message":"Insufficient Balance","type":"unknown_error",…}}`）—— 23:07 同 key 的最小 curl 探针 **HTTP 200**，说明**不是** key 坏、**不是**端点坏、**不是**卡巴斯基中间人（那会报 `SELF_SIGNED_CERT_IN_CHAIN`），就是**那一刻余额为 0**（后续恢复，疑似充值）；② **filter.js 没有拦它** —— `DROP_PREFIXES = ['💭','🔧','🧾','⚠️','---','📬','⏰','⏳','❌']` 靠**前缀**丢弃，`BAD_CONTENT` 靠**模式**匹配内部路径/命令/日志格式，而 `API Error: 402 …` 两者都不沾。（⚠️ **此处原写"`cleanCareText` 的单行早退放行了它"——经核实是错的**：`cleanCareText` 只在注入通路被调用，与普通出站的 402 根本不相遇。真正的成因就是上面那句"两表都不沾"。详见文件末条。）**同一段里还有两条同族泄漏**：`23:01:13 → lzt: "Let me systematically locate the content with strip crop…"`（**英文思考原文**，单行 → 同样直穿）、`23:01:15 → lzt: "NO_REPLY"`（**哨兵值原文**，SKILL 约定它表示"不要发"，filter 却没把它当丢弃词）。**为什么这条最恶劣**：cyx 的"安静"本来就靠 filter 兜底（💭/🔧/状态栏/内部路径都拦得住），但**凡是没被枚举进去的机器文本都会原样送达** —— 而余额耗尽、模型报错这类文本**注定会重复出现**（一失败就连发），于是 lzt 收到的是**同一条报错刷屏**，看上去像 cyx 疯了。**当时建议的修法**（**已于 2026-09-19 深夜实施，见文件末条**）：`DROP_PREFIXES` 加 `'NO_REPLY'` 与 `/^API Error:/`，`BAD_CONTENT` 加 `/Insufficient Balance/`、`/^\{?"?error"?:\{"message"/`；⚠️ **绝对不要**把"整条纯 ASCII 就丢"加进去 —— 那会误伤正常的英文回复（现有 `cleanCareText` 只在"英文前缀 + 后面有中文"时才剥，正是为了不误伤）。**判据**：`grep -c "API Error" D:/LLBot/bin/llbot/data/logs/llbot-*.log`。
- **登录码那两条：倒计时是假的、LLBot 一次流程只发一次码**（2026-09-19 实测，已修脚本）— ① `127.0.0.1:3099` 那个扫码页上的 **181 秒倒计时是页面自己数的**，LLBot **不会**跟着换码（它不动，倒计时走完也只是页面归零）⇒ 照着倒计时等，**必然扫到过期码**（当晚就是这么"过期了"的）。② LLBot 一次登录流程**只发一次**二维码，没有"下一张"。**解法**：**按需现造** —— `share256(webui_token)` 算出鉴权头 → `GET /api/login-qrcode` → 把返回的图落成 PNG（`.scratch/qr-server.js` 已改为按需 + 150 秒轮换；⛔ **该文件 2026-09-20 废弃**，现用 `memory/qr-serve.js`，watch 停着时用 `.scratch/qr-now.js`）。**⚠️ 安全约定**：`webui_token.txt` 与 `auth_token.txt` **同级待遇** —— 只许内联进命令（`TOK="$(cat …)"`），**永不打印、永不回显**；同理 `quarantine-session.js` 只打明文元数据、**绝不打印会话文件的 `enc`**。**⚠️ 另一个坑**：扫码期间**必须先停 watch.js**，否则它判 `:3001` 不通会去重启 LLBot、把人正在扫的那张码换掉。

- **watch 接不住「llbot.js 进程整个没了」—— 只判红 + 弹一个写着"需扫码"的气泡，然后红着等人**（2026-09-19 定位，已修；**判据半已线上验证，拉起半只有单测**）— 问题不是"拉不起来"（`restartLLBot` 那套机制好好的），而是**没有任何东西去触发它**：全项目 `spawn` llbot.js **只有一处**（`watch.js:1803`，`restartLLBot` 内部），而 `restartLLBot` **只有 3 个调用点** —— 死会话 / sign 过期 / 协议层登录重试循环，**三个的触发条件读的全是 LLBot 自己写的日志行**。进程死了不写日志 ⇒ **三条件恒假**。最典型的是"重试循环"那一档：`login.retries` 数的是 `Specified login uin: …, will try qq-session-` 这行，**只有活进程会写** ⇒ 死进程恒为 0，那一档**永远不触发**。另一个佐证：`webui` 这个变量在 watch 里**只出现在两处**（探测它、"webui 在线但没登录"时戳 quick-login），**没有任何一处对 `!webui` 做动作**；`start.bat` 那段 `start "cyx-llbot" /min "D:\nodejs\node.exe" …llbot.js` 是**甩手就走、没有重启循环**。**后果**（进程被任务管理器结束 / 崩溃 / OOM 杀之后）：判红（`LLBot :3001 端口不通`）→ **弹一个桌面气泡，而 `alertNeedScan` 的文案写死了"→ 需人工扫码（手机 QQ 用 cyx …）"**，可这一档**拉起即自动登录、根本不用扫码**（会话文件完好）→ 30 分钟后 `checkSessionStuck` 再弹一次（它只喊不改名）→ **然后一直红着等人**。唯一算"撞上"的例外：进程恰好死在 sign 报错或 `-10003` 之后 **5 分钟内**（`SIGN_WEDGE_WINDOW_MS`），那几行痕迹还在判据窗口里 ⇒ watch 可能顺带把它重启 —— **这是运气，不是设计**。**已修**：新增 `memory/llbot-process.js`（纯判据模块，可直接单测）—— ① `PS_LLBOT_FILTER` 按**命令行**认身份（`node.exe` + `*llbot.js*`，**不按端口**：退登态 :3001 未监听）；② `findLLBotPids(exec)` **查询失败返回 `null` 而不是 `[]`**（「查不到」与「没有」必须分开 —— 代价不对称：漏拉只是晚一分钟，**错拉是杀掉正在登录的那个进程**，多实例抢 3080/3085 就是这么来的）；③ `isLLBotProcessGone({booting,onebotPort,webui,pids})` 四前提纯判据。`watch.js` 侧：只在端口**已经全不通**时才去查进程表（健康时每分钟起一个 PowerShell 是白花）→ `llbotGone` **优先于全部日志类判据**重启（进程不在时日志里那些痕迹是**临死前**写的，拿它当病因就把一次崩溃记成"sign 网络错误"）→ `llbotGone` 时**不查 `checkDeadSession`**（它一命中就吃掉 15 分钟冷却额度，会把这之后的**真死会话**静默吞掉）→ 转红那一刻**不弹"需扫码"气泡**（`llbotGone` 走静音日志；**静音≠静默**：拉起失败时 `restartLLBot` 末尾另有 `process-gone` 告警出口）→ `killLLBotAll` 与 `findLLBotPids` **共用同一个过滤式**（"杀"与"查"各写各的判据，正是 `llbot-login-state.js` 那次假绿假红同时发生的成因）。**验证状态（诚实）**：**判据半当场线上验过** —— `findLLBotPids` 报 `["53092"]`，`netstat` 显示 `:3001` 的 LISTENING 持有者**也是 53092**（同一把 PID），且 `isLLBotProcessGone` 拿着它正确地拒绝重启；**拉起半**当晚已做现场复现 —— 结果失败了**（2026-09-19 23:39:18 真把 llbot 杀掉，23:40 / 23:41 两轮健康检查**没有任何动作**，QQ 通路一直断着、最后靠人工拉起）。⚠️ **真因不在判据、而在被调用方** —— `restartLLBot` **第一行**的冷却闸门对**所有** reason 生效，把 `process-gone` 无声吃掉了（不写 health.log、不写 stdout、不弹气泡 ⇒ 现场零证据）；**已修，详见本文件末尾那条**。这一条正是"单测全绿 ≠ 线上能用"的样本：`memory/llbot-process.test.js` 24 项一直是绿的，而铁轨下面的道岔根本没人扳。⚠️ **附带影响**：扫码前**必须停 watch** 这条约定现在更硬了 —— 以前杀掉 llbot 它不动，现在它会**自动拉起来**（把正在扫的码换掉）。⚠️ **写守卫时第三次栽在自己写的正则上**：`/(!booting\s*&&\s*!onebotPort\s*&&\s*!webui)\s*\?\s*findLLBotPids/` 里的括号**没转义** —— `(` 开的是**捕获组**、`)` 提前闭合，模式于是变成"`!webui` 后面紧跟 `?`"，而实际字符串里隔着一个 `)` ⇒ **断言永远为红**（前两次：匹配函数名把**定义行**也数进去、`[^)]*` 允许空匹配）。**写判据本身也得当场跑过**（auto-memory `dont-assert-unrun-invariants`）。
- **filter 只按「前缀枚举」拦机器文本 → API 报错体 / 英文施工旁白 / 哨兵原文直穿给 lzt，并顺带污染记忆原料**（2026-09-19 事故，当日深夜**已修**；单测 27/27 + e2e 全绿，**但线上 filter **当时**尚未重启** —— ⚠️ **本句已订正：当晚稍后 filter 已重启（PID 14324 → 5176），闸门现已在线**；这一轮泄漏的 10 条机器文本也随之进了 `cyx-conversation-log.md`（distill 的原料），已于当晚**逐条摘除**（先验证后删：末尾连续 10 条同前缀 + ≥5 条 402 原文 + 界外行不是同时刻条目，四条全过才动；备份 `.scratch/cyx-conversation-log.bak-*.md`，可逐字节重建）— **三类泄漏**（当晚实测，LLBot 日志有实发记录）：① `API Error: 402 Insufficient Balance` **连发 7 条**（23:05:16–23:05:48）；② **40 多条英文施工旁白**（`Now let me crop…` / `All 16 pages read…` / `Bug in my assign function. Let me fix it.`）—— **不是**思考块、**不是** API 报错，是 cyx 多步干活时**每一步的进度叙述被 cc-connect 逐条转发**（一个长 agentic turn 会把 lzt 刷屏）；③ `NO_REPLY` **哨兵原文**（契约里它表示"不要发"）。**为什么原代码拦不住**：`DROP_PREFIXES` 是**前缀枚举**（💭🔧🧾⚠️---📬⏰⏳❌），`BAD_CONTENT` 是**模式匹配**（内部路径/命令/日志格式），三类新文本**两表都不沾** ⇒ 直穿。
  **⚠️ 归因订正（本条推翻了上面 402 那条里的说法）**：402 条目把成因写成"`cleanCareText` 的单行早退 `if (lines.length <= 1) return raw` 放行了它" —— **错的**。核实（grep 全项目调用点）：`cleanCareText` **只在注入通路上被调用**（`user_id:0` + `pendingInject` 活跃时），而当晚那 7 条 402 走的是**普通出站通路**，两者根本不相遇；真正的成因就是上面那句"两表都不沾"，与单行早退无关（单行早退是**同族的另一个窄洞**，已一并补，但它不是 402 的原因）。教训照旧：**已落进文档的结论也会错，排障得回代码里核**（auto-memory `reason-from-first-principles`）。
  **为什么丢在 filter 而不是别处（一处丢弃、两头都堵）**：filter 丢弃 = 给 cc-connect 回 `message_id:0` 并 `return null` ⇒ ① **lzt 收不到**；② 这条消息**根本不进 LLBot 日志** ⇒ watch.js 不会把它当"cyx 出站"写进 `cyx-conversation-log.md` ⇒ **distill 的原料不被污染**。若只在发送端清理，记忆里仍会留下这批机器文本。
  **修法（已实施）**：`proxy/sanitize.js` 新增两道纯判据 + `filter.js` 接线。① **哨兵**：`stripNoReplyFromMessage()` —— **剥，不是丢**。依据是 cc-connect 自己的契约（`agent-prompts/cc-connect-system-*.md`）：标记在回复尾部、**由 cc-connect 剥掉再投递**；整条只剩标记 ⇒ 不投递；**标记之前若写了推理，剥完仍投递**。所以正确处置是"剥掉标记、把正文发出去"，直接整条丢会**吃掉正文**。实测它没剥干净（23:17 一条长正文 + 尾部标记原样发了出去）⇒ 这里兜底再剥；**只认"自己单独一行"的标记**（行首/串首），**句中出现的 `NO_REPLY` 是正文**（有测试钉住）；剥完为空才丢。② **机器文本**：`isMachineOutbound(text)` = 报错体正则表（`/^\s*API Error:/i`、`Insufficient Balance`、`no subscription quota`、`Connection refused`、`ECONNREFUSED`）**或**英文旁白判据（**无 CJK + 含字母 + ≥2 个英文词 + 不含 `[CQ:` / `[贴纸:` 标记**）。**注意这没有违反旧条目那句警告** —— 旧条目说"绝不要加'整条纯 ASCII 就丢'"，本判据**不是**那个：它另加了"≥2 个英文词"下限，正好放过 `ok` / `www` 这类。
  **判据依据是实测不是推断**：扒了 `cyx-conversation-log.md` 全部 **944 条 cyx 出站**，**无 CJK 的 52 条（5.5%）逐条都是机器文本，零条是"跟 lzt 说英文"** ⇒ 该判据在**全部历史样本**上误伤率为 0。"≥2 个英文词"这道下限专门保住会话体：`233` / `88` / `www` / `ok` / `😂` / `mua😘` / 纯 CQ 码都过不了下限、不被丢。⚠️ **代价是静默丢弃**（lzt 知情后选的就是"按证据丢"）：将来真让 cyx 用英文回整句会被吃；丢弃处有 `console.log` + `metrics.drops.byRule` 记名（`machine-text` / `NO_REPLY`），需要时可审。
  **两个实现细节（都是当场踩出来的）**：① 判据**必须喂抽出来的正文**（`messageTextOf`）而**不能喂 JSON 序列化后的 message** —— 纯图片消息 `[{"type":"image","data":{"file":"cat-goodnight.png"}}]` 在序列化形态下是**一串英文词**，会被误杀（有测试钉住）。⚠️ 写这条测试时起初拿 `(猫恋) 晚安.png` 做样本，**中文文件名自带 CJK 反而让判据放行**，用例因此失去证明力 ⇒ 换 ASCII 文件名才钉得住。② **闸门顺序**：哨兵闸门在机器文本闸门**之前**。起初以为 `NO_REPLY` 是"1 个英文词、够不着两词下限"，**实测错**：词正则 `[A-Za-z'’-]` 不含下划线，`NO_REPLY` 被切成 `NO`+`REPLY` **两个词**，机器文本闸门**也**能抓它 —— 所以分工不是"够不着"而是"谁先"：哨兵闸门在前、判得更准、日志语义更对（`Done. NO_REPLY` 这类剥剩仍是英文旁白的，才轮到第二道）。
  **配套**：`cleanCareText` 的单行早退也顺手补了（**单行 + 全 ASCII + 含字母**才返回空串 —— 堵住"纯英文单行"这一族窄洞，同时不动中文单行）。守卫 `sanitize.test.js`（27 项，新增 15）+ `filter.e2e.test.mjs`（新增 9h/9i/9j/9k 四段，**真起 filter 跑 `processOutbound`**：6 种机器文本**一条没进 LLBot**、5 种会话语体**一条没误伤**、array 哨兵正文照发标记剥净图片段保住、纯图片段不被误杀）。
  **⚠️ 验证状态（诚实分层，2026-09-20 00:05 补验）**：① **代码路径**已当场跑过（`sanitize.test.js` 27/27 + `filter.e2e.test.mjs` 真起进程跑 `processOutbound`）；② **线上已生效** —— `filter.js` 已重启，旧 **14324** → 新 **5176**（起于 23:49:39）；须确认 `:3003/inject/health` 的 `ccAlive:true` —— **cc-connect 自己重连上了**（55756 全程未动），那条"重启 filter 后 cc-connect 不会自己回来"的老坑**本次未复现**；③ **线上已实证**（这层是新补的，比单测强）：写 `.scratch/audit-outbound-gate.js`，把 LLBot 日志里**全部真实 `send_private_msg`** 逐条喂给**真实判据** `isMachineOutbound()` / `stripNoReplyFromMessage()` —— 闸门上岗后 **3 条出站，漏网 0 条**，且 3 条都是正常中文回复（含 23:58 那条给 lzt 的活儿汇报）⇒ **也没误伤**。**关键对照**：当前日志里仅有的 5 行 402（6 处）**全部落在 23:48:48**，比 filter 启动早 **51 秒** ⇒ 属**修复前**、不是漏网；这 5 行正是"那 10 条"里已摘除的一部分。
  ⚠️ **但别把这三条样本当充分证明**：判据"零误伤"的底气来自**历史样本统计**（944 条 cyx 出站里 52 条无 CJK 的**逐条都是机器文本**），线上才过了 3 条 —— 样本量小，只够说"没当场打脸"。
  ⚠️ **同类残留盘点（诚实订正）**：早先口头报"还剩 9 条"是**按 402 口径扫的，漏了数**。按 `API Error` 原文全量扫，`cyx-conversation-log.md` 里其实有 **13 行、跨 9 个时间点**：`2026-08-26 23:40`(402)、`2026-09-03 12:26`(Connection refused)、`2026-09-06 19:21` / `19:29`(Connection refused)、`2026-09-07 00:08`(403 no subscription)、`2026-09-14 00:07`(402)、`2026-09-19 23:05` ×7(402)。**这 13 行都还没动**（清理授权只覆盖"那 10 条"），其中 09-03/09-06×2/09-07 这 4 条是我先前漏报的。
- **`restartLLBot` 的冷却闸门写在**第一行**、且对**所有** reason 生效 → 「llbot 进程整个没了」这一档被**无声吃掉**，QQ 通路一直断着没人管**（2026-09-19 深夜定位，已修；根因靠**代码 + 算术**推定，**未做现场复现**）— 症状：23:39:18 手动杀掉 llbot 进程（就是上一批那条"拉起半现场验证"），23:40 / 23:41 两轮健康检查**什么都没发生**，QQ 通路一直断着，最后靠人工拉起。真因在**被调用方**，不在判据里：`restartLLBot` 的**第一行**是 `if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return;` —— 冷却闸门对**所有** reason 生效，`process-gone` 也不例外。而 23:33:17 一次 `-10003` 重启刚把 `lastSignRestart` 设成 23:33:17，`SIGN_CHECK_COOLDOWN = 15 * 60 * 1000` ⇒ 解禁要等到 **23:48:17**；23:39:18 / 23:40:17 / 23:41:17 三个时点**全在这道窗内**（实测距 23:33:17 分别 361s / 420s / 480s，都 < 900s）⇒ 三次 `restartLLBot('process-gone')` **全被那一行无声 return 吃掉**：不写 health.log、不写 stdout、不弹气泡 ⇒ **现场零证据**，事后只能手算冷却窗反推。
  **为什么这是判据错配、而不是"冷却调短一点"**：15 分钟这道额度是给「登录反复失败」设计的 —— 那种情况**进程还活着**，重启只是白费力气；而「进程整个没了」是**零服务**（QQ 通路全断），等 15 分钟纯属白等。两条不同的病共用一个闸门，结果就是**最该立刻救的那一种被挡得最死**。
  **已修**：闸门按 reason 分流 —— `process-gone` 走**专属短冷却** `PROCESS_GONE_COOLDOWN = 3 分钟`（自己的 `lastProcessGoneRestart` 计时戳，与 sign 那条时间线互不干扰），其余仍走 15 分钟；且**被判冷不再无声**（冷却分支里先 `console.log` 再 return，写明已等多少秒）。两类重启都仍压 `lastSignRestart`（刚拉起/重启的进程若立刻再报 `-10003`，不该下一个 tick 马上又重启一次 —— 风暴防护不能丢）。
  **为什么短冷却不能更短**：单次重启要**阻塞 healthCheck 约 63 秒**（kill + 3s + 最多 20×3s autoLogin），而 `setInterval(healthCheck, HEALTH_CHECK_MS)` 的回调是 **async** ⇒ 单次长于间隔就会**叠起来跑**。3 分钟 = 3 个心跳间隔：崩溃循环下最多每 3 分钟拉一次，而一次性死亡仍能在一个 tick 内恢复（`lastProcessGoneRestart` 初值 0 ⇒ 首次进程消失必然立刻拉起）。**可形式化的判据：短冷却必须 ≥ 一个心跳间隔** —— 守卫里有这条算术断言。
  **⚠️ 归因教训（当晚绕了远路，值得单列）**：先在**调用方**（healthCheck 里 `llbotGone` 那一段）找了很久 —— 怀疑过 `booting` 短路、怀疑过 healthCheck 根本没走到那行、怀疑过 PowerShell 查询超时（实测 5 次 454~505ms，被排除），还专门加了一段打印四个前提的诊断。**真因却在被调用方**：判据本身是对的、四个前提也都算对了，唯独**没读调用链的下一层**就把"没拉起"记成"判据没命中"。**下次遇到"某个分支明明该触发却没动"——先读调用链往下一层，别先怀疑判据被输入挡住。**
  **守卫**：`memory/watch-restart-cooldown.test.js`（16 项，纯静态断言，不 require watch.js —— 那个模块一被 require 就会 acquireLock + 起定时器）—— ① `restartLLBot` 内不再有无条件闸门 ② 冷却时长 / 计时戳按 reason 二选一 ③ `PROCESS_GONE_COOLDOWN` **严格短于** sign 冷却**且 ≥ 一个心跳间隔**（从源码里把 `15 * 60 * 1000` 这类乘式**解析出来真算**，不是只查"常量存在"）④ 冷却分支必须先打日志再 return ⑤ 冷却戳写在闸门**之后**（写在之前 = 每轮被拒也刷新时间戳 = 永远解不了禁）。⚠️ 写这条守卫时**第一版又栽在"断言范围太宽"**：全文件范围找那句 `if (Date.now() - lastSignRestart < SIGN_CHECK_COOLDOWN) return` 会把 `checkSignExpiry()` 开头那句**谓词**（冷却期内判"没到期"，是有意设计，且它在 `else if` 链里排在 `llbotGone` **之后**、不挡拉起）一并误报 ⇒ 断言必须**收窄到函数体内**。**守卫测试的误报比漏报更坏 —— 它会训练人忽略这条测试**（这是本仓第三次栽在"自己写的正则/断言范围"上）。
  **验证状态（诚实分层）**：根因是**代码 + 算术**推定的（三处时点与冷却窗的数值关系已逐条核对），**没有再做现场复现**（那要再杀掉一次 llbot、断掉 lzt 的 QQ 通路约一分钟；lzt 选的是"先加诊断、不冒险复现"）；修复**只有静态测试覆盖，线上未验证**。同时加的那段诊断（判红且端口全不通时打印 `booting / onebotPort / webui / pids` 四个前提）**已随 watch 重启上线**，下次真掉线一眼能看到是谁挡的。

- **cyx 每 35~55 分钟被顶一次号：本机"官方客户端登着 cyx"这个假设已被证伪，真凶仍未定位**（2026-09-20，**诚实的未结案**）— 症状：cyx 每次登录成功后**撑不过一小时**就又掉，`[Kick] code=1001 (异地登录顶号) title="下线通知" desc="你的账号当前登录已失效，请重新登录。"`。**实测登录→被顶的间隔**（从全部 LLBot 日志里配对 `Login successful!` / `Online registered!` 与 `[Kick]` 得出）：09-19 21:56:02 → **49m36s**；22:55:49 → **35m36s**；23:48:47 → **53m34s**；09-20 06:23:06 → **44m31s**。另 09-19 20:35:12 那次是 `code=0 (未知)`。**我一度断言这是"本机 QQ 官方客户端登着 cyx"**（依据：7 个 `D:\QQ.exe` 在跑 + 其数据目录 `Partitions\` 下**同时有** `qqnt_2677900455` 与 `qqnt_3981196346`），**写进文档后当场自己推翻** —— 直接查分区内容：`qqnt_3981196346\` 下**最新文件的 mtime 是 07-28 00:04**（`WebStorage/Network/Local Storage` 等全部停在 7 月 28 日，那正是 NapCat-QCE 当初建它的时候），而**在用的那个号 `qqnt_2677900455\` 的 mtime 是 09-19 19:37**（=QQ 进程启动那一刻）。⇒ **官方客户端现在跑的是 lzt 自己的号，不是 cyx**。⚠️ **教训值得单列**：我当时手上只有"分区目录存在 + 进程在跑 + 间隔看着周期"三条**间接**证据就下了"真根因"的结论 —— 而**多走一步（`find` 一下分区里的文件 mtime）就能当场否掉它**。目录级 mtime 只反映**增删条目**、不反映子文件改动，**不能拿它当"最近用过"的判据**；判"某账号还在不在用"要看**分区内文件的最新 mtime**。**当前证据只支持这些**：① 被顶的那一刻**本地全无前兆** —— 07:07:37 与 00:42:21 两次的日志上下文都是**心跳一切正常、然后瞬间 `[Kick]`**（无重启、无 quick-login、无 sign 异常）；② 顶号后 LLBot 顺手重生成 `machine_guid.bin`；③ 间隔是"登录后 35~55 分钟"，**不是**从某个整点起算的固定周期 ⇒ 更像**由一次外部登录事件触发**，而非本地定时器。**"异地登录"字面意思就是另一个设备/地点**，而**本机已被排除** ⇒ 剩下的首要嫌疑是**手机 QQ 登着 cyx 的号**（正是旧文档一直写的那个口径，本次**没有**推翻它，只是**没能在本机取证**）。⚠️ **已问 lzt（2026-09-20）**：手机 QQ 里**确实有** cyx 这个号，但 lzt 明确答 **「有，但和这个无关」** ⇒ **首要嫌疑由 lzt 本人排除，真凶至今仍未定位 —— 本条仍是未结案**。⚠️ **别把"已知"读成"已查清"**：lzt 只回答了"相不相关"，**没有给因果**；而 `35~55 分钟` 这个稳定间隔**至今没有任何机制解释**（不是整点、不是本地定时器、被顶瞬间本地全无前兆）。**在那之前，任何"扫多少次码"都只买到不到一小时。**


- **顶号后 watch 空转 5.5 小时：`[Kick]` 这条决定性证据没有任何判据消费它**（2026-09-20 修，watch 三档判据 + 自动备码）— 事故：09-20 00:42:21 顶号 → 06:23:06 lzt 扫码恢复，**停机 5 小时 41 分**。**故障是两层，必须分开陈述**：① **直接原因（watch 无解）** = 顶号本身，外部来的、不是自杀（`health.log` 在 00:00–00:42 **一片空白**，无重启无告警 ⇒ 排除 quick-login 风暴）；② **真正的缺陷** = watch 侧三件事 —— **(a)** 所有*动作*都由 `checkDeadSession` 的 `-10003` 判据驱动，而它一律按"有歧义"处理 ⇒ 每 15 分钟重启一次、**22 轮空转**；顶号证据 `[Kick]` 虽然早在 `llbot-login-state.js` 的 `scanLoginLoop` 里解析出来（带进程门），却**只被拿来说话、没被拿来决策** —— 于是**喊话与重启循环并行存在、互不影响**（健康日志里 00:42:55 / 00:55:55 / 01:12:55 / 05:01:57 **至少四次诊断是正确的**，重启照跑）；**(b)** 重启在这一档**纯有害** —— 必然失败，且每次都让 LLBot 重出一张码、**把正在扫的码换掉**；**(c)** `-10003 命中…重启重试` 这行**语气误导**，读着像"还在努力、可能自愈"，lzt 早上看到的就是这一行。⚠️ **我先前说过一个不准的版本**（"watch 正确诊断过一次就被覆盖了"）—— 现场记录推翻：**正确诊断过至少四次**，问题从来不是"没诊断出来"。**⚠️ 顺带订正一处已落进文档的错理由**：`dead-session-detect.js` 文件头原写「LLBot 每次启动只写一条 -10003」（据此把阈值从 3 降到 1）—— **顶号这一档不成立**：它**不重启**，就在**同一个进程里按 5 秒周期反复写**（15 分钟 130+ 条）。阈值 1 本身没错，但"条数 ≈ 尝试次数"这个直觉是错的，**别拿 130 条去推"失败了 130 次"**。**已修（lzt 批「查出根因并更新 watch 自动解决」，范围选「再加自动备码」）**：
  **(1) 三档判据** `dead-session-detect.js` 新增纯函数 `classifyDeadSession(scan, kick)` → `'none' | 'suspect'（有歧义，照旧重启）| 'proven'（已证伪，停手喊人）`；判据 = **kick 晚于最后一次登录成功**（`kick.t > scan.lastOkAt`）。为什么 `[Kick]` 能把"有歧义"变成"已证伪"：`-10003` 的歧义在于它同时是 (a) 会话被服务端作废 与 (b) 签名没签上；而 `[Kick] code=1001 异地登录顶号` 是**服务端主动下发**的一句话，明说这份会话已失效 ⇒ (a) 从推测变事实、(b) 被排除 ⇒ 重启/quick-login **必然无效**。**为什么要求"晚于最后一次登录成功"而不是"存在 kick"**：同一进程里完全可能先 kick、之后又登录成功（09-17 实测 `sign failed` 后 **22 秒**就 `Online registered!`），此后新冒的 -10003 与那次 kick 无关、不该连坐；这与自愈子句用的是**同一个参照点**（`lastOkAt`），不是另立一套。**kick 由调用方从 `scanLoginLoop` 取、不另扫一遍**（判据存两份必漂移）。**边界是有意的**：kick 与最后登录成功**同一秒**时算 `suspect`（时间戳只到秒，分不出先后，而两边代价不对称 —— 误判 proven = 冻结重启，误判 suspect = 多重启一次，**宁可多重启一次**）。
  **(2) 冻结重启** `watch.js` 加 episode 标志 `deadSessionProven`：`checkDeadSession` **第一句**就返回 `{noRestart:true}`（必须在 15 分钟冷却**之前** —— 否则冷却窗一开本函数返回 false，healthCheck 就往下走到**会重启的** `login-loop` 那一支，冻结被绕过）；派发处 `else if (dead && dead.noRestart) { }` 是个**空分支**，靠 `else if` 链**短路掉** `checkSignExpiry()` 与登录重试循环；`checkSessionStuck` 另有 `!deadSessionProven` 单独挡（它 30 分钟后会再喊一次"大概率已作废"，与已经说过的"已被顶号作废"重复且更弱）。冻结期间**刻意不写日志**（每分钟再写一行就是刷屏 —— 正是这次事故里"重启重试"每小时写 4 遍、把真相淹掉的形态）。**解除只有一条路**：登录成功（绿档复位），位置放在 `snapshotIfChanged` **之后**。
  **(3) 只喊一次 + 文案直白**：`alertNeedScan(why, tail)` 加可选尾句，proven 的文案直接说「cyx 被异地登录顶号，会话已作废 —— 重启无用，已停止无效重试」+ 扫码地址，不再出现"重启重试"字样。
  **(4) 自动备码** `memory/qr-serve.js`（`.scratch/qr-server.js` 转正，watch 判 proven 时**惰性**拉起 :3099，气泡/健康日志直接给 URL）。**为什么必须有它**：LLBot 落盘的 `login-qrcode.png` 只有 **147×147**（68 字符 ≈ version 4 ⇒ **~4.4 px/模块**，非整数倍 ⇒ 源图边缘本身就是被重采样糊过的），手机相机读不出；必须按**同一个 token** 重编码成 900×900（~27px/模块）。**转正时改了两处**：① **不再解 PNG**（临时版靠 pngjs+jsQR 从 PNG 反解 token，多一层会失败的环节），改为**直接从日志行取** —— `或浏览器打开二维码网址: https://api.2dcode.biz/v1/create-qr-code?data=<urlencoded>`，实测与「二维码文件已保存」**逐条 1:1 对应**（46:46，近 10 份日志），jsQR 那一档整个不需要了；② **不打印 token**（临时版打了 `token=<明文>`；QR token **等同登录凭据**，谁先扫谁就能登进 cyx 号，按 `auth_token` / `webui_token` 的同等纪律处理，只许内联使用、永不落日志；页面 `/state` 只回 `urlHint: ' · token N 字符'`）。**取 token 用 `decodeURIComponent` 而**不是** `searchParams`**：实测 token 里会出现未编码的 `*`，而 `searchParams` 会把 `+` 解成空格 —— 一旦 token 里出现 `+` 就被**悄悄改坏、码扫了没反应且极难归因**。
  **⚠️ 写守卫当场抓出一个真 bug（值得单列）**：`qr-serve.test.js` 的幂等断言红了，**不是我的期望写错、是代码错** —— `startQrServe` 原先判「已在跑」用的是 `server.listening`，而 **`listen()` 是异步的**：同步紧接着的第二次调用看到的 `listening` 仍是 `false` ⇒ **再建一个 server 抢同一端口** ⇒ `EADDRINUSE` ⇒ `on('error')` 把 `server` 置 `null`，**连第一个好着的引用也一起丢了**（模块从此以为"没在跑"，每次都重来一遍），而且它对调用方**仍然返回 `started:true`** ⇒ watch 会把一个**死 URL** 递到人手上。已修：判据改成 `server` 是否存在 + `error` 里**只清自己那一份**（`if (server === srv)`，同 distill 的 `releasePidFor` 教训）。**测试也据此加强**：幂等那两条**必须同步紧接着调**才能覆盖"尚未 listen 完"这个窗口，起来之后再调就漏了；并补 `B②'` 断言 listen 完成后 note 才变成"已在运行"。
  **守卫**：`watch-dead-session.test.js` **partG**（G①~G⑦，合成日志，**端到端**走 `scanLoginLoop` 的真 kick 解析 —— 不手搓 kick 对象，手搓测的是我的构造不是线上那条路）+ `qr-serve.test.js`（A 组 token 抽取语义含**裸 `+` 不被解成空格**；B 组真起 HTTP 服务，断言首页/`/state` **一个字都不泄 token**、`/qr.png` **读 IHDR 真是 900×900**）+ `llbot-process.test.js` 新增一条静态断言钉住 `checkDeadSession(login.kick)` 这个接线（改回无参会**无声复现** 5.5 小时空转）。**动了两条既有断言，两条都改了正确的那一侧**：`llbot-process.test.js` 的 `checkDeadSession\(\)` → `\(`（签名确实变了，并另补一条钉住 kick 真的被传进去）；`watch-selfheal.test.js` 的「green 与 snapshot 紧邻」是我**把解冻块插在中间**撑破的 ⇒ **改代码位置、不改断言**（那条断言的本意是"只在绿档留档"）。
  **✅ 缺口已补（2026-09-20 当天，lzt 批「kick 跨进程回看的缺口补」）**：原缺口 = proven 依赖的 kick 受 `scanLoginLoop` 的**进程门**约束（`t ≥ 最新日志的 birthtime`）⇒ **kick 之后只要 LLBot 被重启过一次，那条 kick 就永远看不见**，判据退回 suspect、重启循环重开（现场即此形状：kick 07:07:37 → 旧 watch 07:09:19 重启 LLBot，102 秒后）。**修法**：`scanLoginLoop` 新增第二个字段 **`kickAny`**（`KICK_LOOKBACK_MS = 24h`），kick 的收集**提到进程门之前** —— `kick` 仍只认当前进程（供**冷却豁免**与文案），`kickAny` 跨进程回看、**只喂 `classifyDeadSession`**。**两字段分开是必须的，不是啰嗦**：`kick` 在 watch.js 里兼任 15 分钟冷却的**豁免**信号，把 kickAny 混进 kick 会让一条陈年 kick 使冷却**永远失效** ⇒ 每分钟白读 ~1.5MB 日志。**⚠️ 回看真正的界是"最新 3 份日志"、不是这个 24h 窗**（LLBot **每次启动换一份日志文件**）—— 24h 只是兜底上限；**残留缺口**：kick 后若 LLBot 又启动 ≥3 次，那条 kick 仍会掉出窗口，**本次未做**补救（别把这条窗口说成"关机也不怕"）。⚠️ **补救的路不止一条，我先前写在这里的"只能落盘写 checkpoint"是错的**（同日自查推翻）：`[Kick]` 只要**被看见**、且其后没有登录成功，判据**当场就是 proven**（不必等 -10003 攒够）⇒ **看见过的那条 kick 本来就无需落盘**（它的证据不缺）；真正缺证据的是**从没被看见**的那种（kick 当时 watch 没在跑，或已被挤出窗口），而**落盘恰恰救不了它** —— 落盘的数据同样出自那次扫描。更对症的是**有界深挖**（仅在"检出 -10003 风暴、却没在最新 3 份里看到 kick"这个歧义点向后多读几份）：字节侧无障碍（那条 kick 距 EOF 仅 **8,737B**，512KB 尾部读本来就够），成本也只在那个点上（健康时零成本）。**✅ 已做（2026-09-20 当天，lzt 批「做有界深挖」）** —— 落地方案见本条目末「有界深挖已落地」。**该缺口已实测到具体深度**：**本条记录的那个 00:42:21 kick 自己就是深的那样** —— 它躺在 `llbot-2026-9-19 23-41-26.log` 里（**日志文件名 = 进程启动时刻**，那个进程 09-19 23:41 起、跨过午夜继续写），按 mtime 排在**第 26 位**，即**深出窗口 23 个文件**；也就是说 24h 时间窗对它无用，**卡住回看的确实是文件数**。⚠️ 但**字节窗口不是障碍**（该文件仅 38KB < 512KB，整份都会被读），所以真要深挖是"多读几份文件"的事，不是"读不到"。**为什么当前够用**：把它推到 26 位深的，正是那 22 轮重启风暴本身（00:44~05:59 每 15 分钟一个日志文件，**25 份全是这么来的**）—— 而风暴已经不存在了（proven 即冻结）。**反向也成立**：LLBot **不删旧日志**（共 292 份，最老到 07-28），所以深挖在物理上做得到；要不要做、做多深，是成本/收益取舍（深挖只在"有 -10003 风暴却没有浅层 kick"时才需要，健康时零成本）。**✅ 已做，实测代价意外地低（30 份 / 8ms / 2.3MB），见本条目末「有界深挖已落地」。**够用的理由是**自稳定**：判成 proven 后冻结重启（`else if (dead && dead.noRestart) {}` 这个空分支**吞掉整条 else-if 链**，含 `canTry` 那条会重启的 login-loop）⇒ 日志文件不再增加 ⇒ 那条 kick 会一直留在最新 3 份里直到有人扫码 —— **"kick 被挤出窗口"本来就是本判据要消灭的重启风暴自己造成的**。**同步取最大值改用 `max(t)`**：原 `kicks[kicks.length-1]` 取的是"最旧那份日志文件里的最后一条 kick"（`recentLogs` 按 mtime **新→旧**排、数组末位最旧），是个潜在取错，已一并改掉。
  **✅ 有界深挖已落地（2026-09-20 当天，lzt 批「做有界深挖」；全集 50→51 条）**：**方案在动手时被我自己改了一次，改的方向比原计划重要**。原计划是"只深挖 kick"，动手前发现那样会**造出一个更坏的洞** —— **两个证据窗的宽度不对称**：`kickAny` 的时间窗是 **24h**，而用来**否证**它的 `lastOkAt` 是**进程门内**的（要求 `t ≥ 最新那份日志的 birthtime`）⇒ **一条陈旧 kick 能活得比它自己的否证证据更久**。而且要命的是不对称**不在第 4 份才出现**：`lastOkAt` 只覆盖"当前这个进程写下的"成功记录，于是**当前进程一次都没登录成功过**时它恒为 **0** —— 哪怕**第 2、3 份**日志里明明躺着一个"比 kick 更晚的 `Online registered!`"（那正是"被顶号后又恢复过"的形状）。⇒ 判 **proven** ⇒ **冻结自动重启 + 喊人扫码**，而那次重启本来可能自愈。**所以正确的修法是"把两个窗一起放宽"**：深挖时**同时**收 kick 与 `Login successful!`/`Online registered!`，让否证证据跟 kick 走同样深（`scanLoginLoop` 新增返回字段 **`okAny`**，`classifyDeadSession(scan, kick, extraOkAt = 0)` 取 `max(lastOkAt, extraOkAt)`）。**只挖 kick 不挖 OK 会把洞挖得更深** —— 这是本次最容易写错的地方。
  **实现三处**：① `llbot-login-state.js` —— `scanLoginLoop({ kickDeepFiles })` 新增**有界深挖段**，范围是 `candidates.slice(1, kickDeepFiles)`（**从 rank 1 起、不是 rank 3**：见上，第 2、3 份的 OK 对浅窗同样不可见），kick 与 OK 同用 `KICK_LOOKBACK_MS` 门（对 OK 用同一道门**安全**：能否证某条 kick 的 OK 必然晚于它 ⇒ 必在窗内）；进程门在深挖区**不适用**（那些文件按定义是更早的进程写的，套门就是全挡）。**默认关**（`kickDeepFiles = 3`）。② `dead-session-detect.js` —— `classifyDeadSession` 加第三参。③ `watch.js` —— 深挖挂在 `checkDeadSession` 的 **`if (!kickAt)`**（**当前进程没有 kick**）支上（**健康时零成本**：`r.dead=false` 早就 return 了），位置在**冷却门之后** ⇒ 最坏约每 15 分钟一次；`kickForVerdict` 由 `const` 改 **`let`**（深挖要再赋值，且"判定"与"文案"必须共用它 —— 写成两个变量就会脱钩）；判 red 的文案多标一个"深挖所得"。⚠️ **这个闸门我第一版写错了（写的 `!kickForVerdict`＝"一条 kick 都没有"），是在真实状态上才看出来的**：线上此刻的 `kickAny`（07:07:37）来自 **rank 2**，而 rank 2 里那条"否证它的 `Online registered!`"对 `lastOkAt` **同样不可见** ⇒ 按"一条都没有"开闸，**这一档根本不会去深挖**，陈旧 kick 照样误判 proven。正确口径：**kick 只要不是当前进程写的，它的否证证据就必须同深**；而 `kickAt ≠ 0` 时深浅窗**同门**（kick 与 lastOkAt 都要求 ≥ 当前进程 birthtime）⇒ 任何晚于该 kick 的 OK 必然也在门内、看得见 ⇒ 那一支挖了没有额外信息，故不付费。回归用例 = partI **I④**（kick 与否证 OK **同在 rank 1**、浅窗看得见 kick，钉住本档）+ `llbot-process.test.js` 对闸门口径的静态钉（已用临时改坏源码证明会红）。
  **实测代价比预估低一个量级**（`.scratch/probe-deep-kick.js`，对**真实日志**跑）：本机候选日志 **293 份 / 尾部合计 29.34MB**，但深挖只读前 30 份 ≈ **2.3MB / 8ms**（浅窗 11ms → 深挖 18ms）。⚠️ 别按"30 份 × 512KB"估 —— **512KB 是单份读的上限，真实单份约 80KB**。所以默认关的理由是**原则**（健康路径一分钱不花），不是省这 8ms。
  **深挖确实够得到那个深度**（真实文件实证）：探针在真日志里读到 **rank 25 那份（mtime 09-20 00:43:51）的 `[Kick] code=1001`** —— 正是本节前面记的"深出窗口 23 个文件"那条 00:42:21 的 kick（它就是本条目的起点）；另有 rank 27（09-19 23:33:16）的 `[Kick] code=1001@23:31:25`。也就是说"多读几份文件"这条路在物理上通、且**当场跑过**。
  **验证分层（诚实标注）**：**合成夹具**（`watch-dead-session.test.js` partI ①②③）覆盖了缺口本体、**误判的复现**（只喂 kick ⇒ proven）与**修好**（带 okAny ⇒ suspect），并配了**对照**（把否证的 OK 放到 kick **之前** ⇒ 仍 proven —— 没有这条，I① 的 suspect 可能只是"extraOkAt 非 0 就 suspect"这个写错也照样绿的性质）；**静态钉**（`llbot-process.test.js` 两条：`classifyDeadSession(r, kickForVerdict, okAny)` 的实参、以及 `okAny = deep.okAny` 不许删），且**用临时改坏源码证明过会红**（两处各跑一次，跑完从 `.bak-proof` 还原、md5 一致）。⚠️ **但深挖那一支在线上还没被跑到过**：本机此刻的浅窗里**已经有** kick（07:07:37）⇒ `kickForVerdict` 非空 ⇒ 深挖整支被跳过；真实判决是**自愈**（`lastOkAt 07:32:26 > lastHitAt 07:30:15`）⇒ 不重启也不冻结。**别把"测试绿了 + 探针够到了深度"说成"线上验过了"。** 全库 **22 个测试文件逐文件 rc=0**。
  ⚠️ **写这段时踩的一个坑（测试抓到了我自己的实现洞）**：默认关闭的闸门起初写成 `kickDeepFiles > recentLogs.length`，而**盘上只有 1~2 份日志时后者恒小于 3**（日志目录刚起步、或刚清过）⇒ **默认就算"开启深挖"** ⇒ judgeLoginState 每分钟白读一遍。是我自己的 I③ 用例（"默认 ⇒ okAny 恒 0"）把它照出来的 —— **修法是引入常量 `SHALLOW_FILES = 3` 与它比，而不是与实际文件数比**。这类"看起来恒等的比较"是默认关闭类开关的常见漏洞：**开关的参照量必须是常量，不能是会被环境改变的同一个量**。
  **配套修掉的两个衍生缺陷**（同一族：watch 手里明明有证据、却写着"没有证据"）：① `loginTroubleReason` 原只用 `info.kick` ⇒ 跨进程时写成「**原因未知（日志里没有 [Kick]）**」，与同一分钟 `checkDeadSession` 喊的「被顶号、会话已作废」**互相矛盾**（07:23:51 现场实测两条气泡同分钟出去）—— 已改为 `kickAny || kick` 并标注"（上一个 LLBot 进程）"；② 已冻结时**不再弹**那条通用"需扫码"气泡（专用气泡信息量严格更大），与 `checkSessionStuck` 的 `!deadSessionProven` 同一处置。
  **验证状态（分层，2026-09-20 07:23 / 07:25 现场实测）**：**线上真触发过，不再是"只有单测"** —— 新 watch **第一次**健康检查就把现场从"重启重试"判成 **proven**：`🔴 会话已被服务端作废（[Kick] code=1001（异地登录顶号）（2026/9/20 07:07:37，**上一个 LLBot 进程**），-10003 80 条，最早 07:10:45）→ **已冻结自动重启**；扫码页 http://127.0.0.1:3099`，此时 `kick` 为 **null**（进程门照旧生效）而 `kickAny` 带出 07:07:37 那条 —— 正是旧口径判 suspect 的那个形状。**冻结确实守住了**：LLBot 进程 51764 跨**两轮** watch 重启未被碰过、watch 输出里重启调用数 = 0、kick 所在的 `llbot-2026-9-20 07-09-19.log` 仍在最新 3 份内。**证据文件**：`logs/watch-run.out.20260920-0723.log`（旧口径那份，含那条自相矛盾的"原因未知"）与 `logs/watch-run.out.log`（新口径）可直接对照。**守卫**：`watch-dead-session.test.js` partH（H① 跨进程 proven：旧口径 suspect / 新口径 proven 同场对照；H② 回看窗口含 `<=` 边界与"再小 1ms 就出窗"；H③ 多文件取最新 kick）+ `llbot-process.test.js` 两条静态接线钉（判红文案必须走 kickAny、冻结时不弹通用气泡）+ `qr-serve.test.js`。全库 **21 个测试文件逐个 rc=0**。
  ⚠️ **写这组测试时自己踩的两个坑（都是"判据没喂对"同一族，记一笔）**：① 合成日志文件名必须**以 `llbot-` 开头** —— `pickLogs` 按前缀筛，随手写 `h1-old.log` 会让整组**一个文件都没读到**，而断言**照样"通过"**（`kickAny` 为 null 恰是期望值）⇒ **假绿**（真绿是改名之后才出现的：`1001` / `proven`）；② **日志行时间戳只精确到秒**，拿它算 `now - t <= 窗口` 这类边界必须先把边界值 **floor 到秒**，否则凭空多出最多 999ms，断言为红时**看着像模块写错了**（第一次就栽在这里，留了 1ms 余量而实际差 679ms）。
  **验证状态（诚实分层）**：**判据与页面已当场跑过** —— `watch-dead-session.test.js` partG 7 条全绿、`qr-serve.test.js` 全绿（含真 900×900 与不泄 token 的实测）、**全库 24 个测试文件逐个跑 rc=0**（跑法是**逐文件**、绝不传目录参数；其中 `watch-sign-gate` / `watch-sign-wedge-selfheal` 是恒退出 0 的情景模拟脚本，不构成断言）；`node --check` 全过；watch 已重启带全部修复（**PID 54752**，命令行 `--use-system-ca`，stdout 落 `logs/watch-run.out.log`，上一份已存证为 `logs/watch-run.out.20260920-0710.log`）。**⚠️ 但"proven → 冻结 + 弹码"这一整条链没有一次真实触发过**（现场那次被上面的进程门缺口绕开了），**别把"测试绿了"说成"线上验过了"**。**实证判据**：下次真顶号时，`health.log` 应出现「会话已被顶号作废…已冻结自动重启」且**之后 15 分钟内不再有重启行**，气泡里带 `http://127.0.0.1:3099`。
- **同一行日志每分钟重打一遍（「去重的是日志，不是判定」）：键必须取判据自己的输入，不能用会忘记复位的布尔旗标**（2026-09-20 修；另附一个我自己踩的"截断活文件"自伤坑）— 症状：`logs/watch-run.out.log` 里 `✅ -10003 命中（最后一条 …）之后已登录成功（…）—— 会话已自愈，不重启` **逐字相同地重复**（同一段停歇里数到 **8 行**）；`⏳ LLBot 启动暖机噪声 … 已自愈 — 不重启` 同病。**根因**：这两支「已自愈」分支都**不更新各自的冷却变量**（`lastDeadSessionHandledAt` / `lastSignRestart`）—— 这本身是**对的**（没动作就不该占用冷却额度，见 `checkDeadSession` 里"先于 `lastDeadSessionHandledAt` 返回"那条注释），代价就是冷却对它们无效：每 1 分钟的健康检查都走完整扫描，把同一行再打一遍。⚠️ **同一份 watch.js 的健康日志早就是"仅在状态变化时写"（`if (ok !== lastHealthOk)`）—— 这两行只是漏了同样的处理，不是新设计。**
  **修法（为什么用"键"而不是旗标）**：新建纯模块 `memory/log-once.js`（`makeLogOnce()` → `shouldLog(key)`），两处各持一个实例，键取**判据自己的两个输入**：`${r.lastHitAt}|${r.lastOkAt}` 与 `${lastWedgeT}|${lastProgressT}`。**关键是别用"手工复位的布尔旗标"** —— 旗标一旦在某个 return 分支上忘了复位，就会把**之后真正的自愈静默吞掉**，而"日志安静"与"确实没事"事后分不开（本仓同族教训：把"没报警"当成"没问题"）。键比对天然满足"状态变了就再写一行"：新的 -10003 会推后 hitAt、新的一次登录成功会推后 okAt，**两者任一变化 ⇒ 键变 ⇒ 重新写**。⚠️ **所以键里必须两个时间戳都放** —— 只放 hitAt 会漏掉"又成功登录了一次"，只放 okAt 会漏掉"来了新的 -10003 但还没恢复"，而这两种漏法**都不报错、只是变安静**。**为什么做成模块而不是两处各写三行**：同一个判据存两份就一定漂移（09-12 教训），而这里的"约定"恰恰是**键的成分** —— 抄漏一个字段就退化成"下一轮不再写行"。收成一份 + 真单测才钉得住。
  **验证（分层）**：`memory/log-once.test.js` **11/11** —— 跑的是**真代码**（本模块纯状态、不 require watch.js，所以不必像 watch.js 胶水层那样只做静态钉），覆盖：基本语义 / **空串键的第一次必须放行**（我第一版想拿"未设置"当哨兵值，那会把空串的第一次调用当场吞掉）/ ★ **反静默：两轮自愈必须都写**（含"只有 hitAt 推后"与"只有 okAt 推后"两条对照）/ 多实例互不干扰。**接线**由 `watch-selfheal.test.js` 第⑩节静态钉住（恰好两个独立实例、两个键都必须含**两个**时间戳、去重只包住 `console.log` 而判据照跑）。**两处都当场用变异证明会红**：① 键抄漏 `okAt` ⇒ ⑩ 红 1 项；② 把 sign 那档抄回一份自写比较 ⇒ ⑩ 红 2 项（`makeLogOnce()` 实例数 2→1）；`log-once.js` 侧变异"哨兵改回空串" ⇒ ②红、变异"两实例共用状态" ⇒ ①+④红。改完一律还原并核对 md5 一致。全库 **23 个测试文件逐文件 rc=0**；watch 已带新代码重启（PID **32368**，`:3003/inject/health` → `ccAlive:true`）。
  **⚠️ 顺带记一个我自己踩的自伤坑**：停 watch 的标准流程是"归档 stdout 日志 → **清空** `logs/watch-run.out.log` → 写 `shutdown.flag`"。我照做了，于是**截断了一个活进程正在写**的重定向文件 —— 进程的 fd 偏移还停在旧位置，它下一次写就落在那之后，文件被 NUL 填到那个偏移（`head -c 16 \| od -c` 全是 `\0`）。后果不是数据丢失，而是**我第一次 `grep 退出`扑空**（我 grep 的是刚归档的那份，而退出行写在截断之后的新文件里），差点据此报出"没写退出行"的错误结论。**读法改用 `grep -a`**（当文本读）；**更省事的做法是先停进程、再清空**。判"干净退出"仍看三条：进程表里没了 + **副作用已回滚**（flag 被消费、pid 文件被删）+ **日志里写了那句退出信息**。
- **卡死兜底「只喊不停」：那条唯一不依赖 `[Kick]` 的判据每次都判对了，却什么都没停 —— 判决与 15 分钟一轮的重启循环各跑各的**（2026-09-27 定位并修）— 症状：lzt 每次点 `start.bat` 都要扫码、且"码还没扫完就变了"。`logs/health.log` 实证：`🔴 卡死兜底：连续 30 分钟登不上（会话文件在、sign 干净）` 在 09-20（两次）/ 09-25 / 09-26 / 09-27 04:58 **共判对 5 次**，每次只弹一个气泡；与此同时 `checkDeadSession` 的 -10003 那一档照旧每 15 分钟重启一次 LLBot（04:58 判决之后 06:10 / 06:25 / … / 07:40 重启照跑）—— **重启在这两档纯有害**：必然失败，且每次都把正跑去扫码的人手里的码换掉（09-20 那次空转 5.5 小时是这个形态，只不过当时还没人把它接起来）。
  **为什么 `-10003` 那一档冻不住**：它只在 `classifyDeadSession` 判到 `proven` 时才冻结，而 `proven` 要求「`[Kick]` **晚于**最后一次成功登录」。线上最后三条 kick（09-19 23:31:25 / 09-20 00:42:21 / 09-20 07:07:37）**都早于** 09-20 07:32:26 那次成功登录 ⇒ 永远停在 `suspect` ⇒ 每 15 分钟"重启重试"。而**卡死兜底那条判据与 kick 无关**（会话文件在 + sign 通路干净 + 连续 30 分钟登不上），它判对了 5 次 —— 缺的从来不是判据，是**判决之后的动作**。
  **修法**：新增第二面冻结旗 `sessionStuckProven`，与 `deadSessionProven` **并列而不复用**（证据不同源：一个靠 kick 晚于最后成功登录、一个靠"sign 干净却连不上"；共用一面旗会让"冻结的依据"与"气泡里的说明"脱钩）。三处要点：① 守卫写在 `checkDeadSession` 的**冷却门之前**（`if (sessionStuckProven) return {reason:'session-stuck-proven', noRestart:true}`）—— 写在冷却之后等于没写，冷却窗一开本函数返回 false，`healthCheck` 就往下走到**会重启的** `login-loop` 那一支，冻结被绕过；② 判决那一刻置旗 + `startQrServe()` 拉起 `:3099` 扫码页 + **只喊一次**（气泡里带可点开的地址，而不是"需人工扫码"四个字）；③ 复位点**唯一**（`healthCheck` 绿档 = 登录成功），并同时 `stopQrServe()` —— 刻意**不**跟着 `checkSessionStuck` 的清零一起解冻：清零说的是"这 30 分钟的证据没了"（sign 抖一下、或会话文件被 KickNT 硬删），**不是**"会话活了"，解冻会立刻把换码循环放回来。冻结期间也不弹通用"需扫码"气泡（专用那条信息严格更多）。
  **验证（分层，另附变异测试）**：新增 `memory/watch-stuck-freeze.test.js` **9/9** —— ① 行为层把 `checkSessionStuck` **从 watch.js 里抽出来真跑**（`new Function` + 注入桩），不require watch.js（一加载就抢锁、起定时器）；② 接线层只做源码静态钉（守卫位置 / 复位点 / `stopQrServe` 引入）。随后在临时副本上做 **9 处变异**，逐个确认断言真的会红：抹掉置旗 / 抹掉复位 / 抹掉 `stopQrServe()` / `noRestart:true→false` / 抹掉顶部守卫 / 抹掉 `startQrServe()` / 把守卫**挪到冷却门之后**（期望且实际：② 那条挂）。全仓守卫测试 25 个文件全过。
  **⚠️ 我自己在本次栽的一跤（写进测试注释了）**：② 的锚点第一版用的是**裸标识符**（`indexOf('SIGN_CHECK_COOLDOWN')`）—— 于是"把守卫挪到冷却门之后"这个变异**居然照样绿**：注释里/别处一出现这个名字就会提前命中，断言恒真。改成**代码行**锚点（`lastDeadSessionHandledAt < SIGN_CHECK_COOLDOWN) return false`）后才真正生效。**凡 indexOf 距离类断言，锚点必须是被测的那行代码本身**，否则它会静默变成摆设。
  **顺带纠正三处已过期的说明**（"动作与说明脱钩"正是本仓反复栽的形态）：`checkDeadSession` 头部那句「05:01 卡死兜底其实已经正确喊过…但喊话与重启循环互不影响」加了"★ 09-27 已接上冻结"的收口；-10003 那段「真死会话由卡死兜底**喊人**来接」改成「喊人 **+ 冻结自动重启**」；卡死兜底头部原本写着「所以这里只弹气泡 + 写健康日志」—— 照旧读会让人以为判决仍然只喊人。
  **⚠️ 一条会咬人的操作交互（务必记住）**：常驻规则「扫码前必须先停 `watch.js`」在**这一档是反的** —— `:3099` 扫码页是 **watch.js 进程**托管的（`startQrServe()` 就在它的健康检查里），停掉 watch 就把它一起带走了。而"必须停 watch"的原始理由（watch 每 15 分钟重启 llbot、把正在扫的码换掉）在冻结期间**恰好不成立**：重启已经被冻住。⇒ **卡死兜底给出的那条 `:3099` 链接，要带着 watch 一起扫，不要先停它。** 停 watch 再扫只适用于其它档（那时用 `.scratch/qr-now.js` 手动起页面）。
  **⚠️ 另一条易误用的知识（09-19 实测，09-27 据此清理）**：`NO_PROXY` 在 Clash TUN 下**不生效** —— 路由由 Clash 的全局扩展脚本 `profiles/Script.js` 决定，改 `NO_PROXY` 不会改变 sign 走不走节点（09-27 复测确认：`curl --noproxy '*'` 打 sign 域名仍落到 **fake-IP 198.18.0.63**、被 Clash 接管，与走 `:7897` 同样 **405 @0.55s**）。修 sign 通路只能改 `Script.js` 并点「重新载入」。**据此，09-27 已把 `api-auth.luckylillia.com` 从两处 `NO_PROXY` 删掉**（`start.bat` 的 `set "NO_PROXY=..."` + `watch.js` 在 `restartLLBot` 的 spawn env，**两份拷贝一起改**），只留 `localhost,127.0.0.1,::1`：TUN 开着时删它**中性**（那条直连本就不生效），TUN 若关掉则**不会再被钉回 09-19 已证伪的那条直连路**。
  **现场验证（2026-09-27 20:05，全量 stop→start 重启）**：`Found saved session for UIN 3981196346 … attempting restore...` → **2 秒**后 `[QQ Server] Online registered!`，**免扫码**（这正是 lzt 报的那条症状的直接否证）。重启前后 `qq-session-3981196346.json` 与 `auth_token.txt` 的 md5 **逐字节一致**（`b5cfb630…` / `71581758…`），data 目录下也没有任何被改名的会话文件 ⇒ 凭据没被动过。`logs/health.log` 20:05:38 `✅ LLBot 登录态: 已登录` → 20:06:37 `✅ 全部正常`；`status.js` 全绿，`:3099` **未监听**（冻结未触发，符合预期）。
  ⚠️ 同一次重启里出现过一条 `协议层断开，等待重连…`（20:06:01）→ **5 秒后**自动 restore 成功（20:06:06 `Online registered!`）。全程**无 `[Kick]`、无 `-10003`、无新日志文件**（LLBot 进程没重启过）⇒ 这是 LLBot **自身的内部重连**，**不是顶号** —— 顶号的两种签名（`[Kick] code=1001`；或同进程每 5 秒狂写 `-10003`）这里一个都没有。**仅观察到 1 次、成因未取证**（候选：20:05:39 那次 `get_login_info` 之后的保活抖动），**别当规律用**，下次见到先按"有没有 Kick / 有没有 -10003"分档再下结论。
  **⚠️ 诊断陷阱（09-27 当晚连栽两次）—— 两个"看起来像心跳的东西"其实都是条件写**：① `logs/watch-checkpoint.json` 的 mtime **不是**心跳 —— `watch.js:483` 是 `if (anyNew \|\| checkpoint.pendingLzt) saveCheckpoint()`，**只在有新消息/待回时才写**，空闲期能陈旧好几分钟（实测 369s 不动），拿它推"watch 死了"**必误报**；② `health.log` 的心跳是**每 10 轮才写一行**（= 10 分钟），"90 秒没新行"**什么都不证明**（我两次都据此差点报出错误结论）。**watch 的存活只有两个可靠判据**：① `memory/watch.pid` 里的 PID 在进程表里 —— `MSYS_NO_PATHCONV=1 tasklist /fi "pid eq $PID" /fo csv /nh`（⚠️ **不加 `MSYS_NO_PATHCONV` 时 MSYS 会把 `/fi` 当路径啃成 `D:/Git/fi`**，命令静默失败、输出为空，看起来就像"进程死了"）；② `health.log` **>13 分钟**零新行（必须跨过一个完整心跳周期才算）。**通则：写探针前先问"它在空闲期会不会也写"** —— 条件触发的写不能当周期性心跳用。
- **换设备身份重扫：只删 `machine_guid.bin` 是**无效操作**（会话文件会把它写回来）**（2026-09-27 深夜定位，解释"反复扫码 LLBot 毫无反应"）
  **机制（读源码得出，见下"归因边界"）**：`doInitDirectClient` 里 `const persisted = loadSession(...); if (persisted) overwriteMachineGuid(Buffer.from(persisted.guid, "hex"));` —— **条件只有"会话文件在不在"**，guid 本身来自会话；而 `overwriteMachineGuid` 无条件 `writeFileSync` + 更新进程内 cache（它自己的注释就写着「session 恢复时把 persisted.guid 同步过来」）。⇒ **只要 `qq-session-<uin>.json` 还在，删掉 `data/machine_guid.bin` 后下次 init 就照着会话把旧 guid 原样写回**，设备身份一个字节都没变。LLBot 自带的处置注释也要求两样一起清：「删除 machine_guid.bin -- 异地登录顶号(密码可能泄露)后清掉设备指纹, 下次重新随机生成一个, 换新设备身份重新扫码登录. **同步清 cache**, 否则同进程内仍复用旧 guid」。
  **当晚现场**：死会话里绑着旧 guid `bdef2bfcfa8c7f265f18652143dc77bc`；`:3099` 页上 **15 张码**（每 181s 一换、切换间隔精确 3:01）扫下去 LLBot **零反应**（全程无 `Online registered`）。因为每张码在 `loginWithQrResult` 里都会 `tlv.addTlv(325, client.getGuid())` —— 签的正是**那个已被 QQ 作废的设备身份**。
  **换身份重扫（B 方案，lzt 走通，可复用）**：① 停 LLBot（⚠️ 留意 watch 的 `process-gone` 分支**不在冻结门控之内**、LLBot 一消失它会自己重启 —— 本次是手工用 PowerShell 起的，没让它抢在前面；出码靠 watch 冻结态托管的 `:3099`，它的 `latestQrContent()` 每次请求重读最新日志 ⇒ 手工起的 LLBot 一写新码，页面跟着换，始终是当前那张）；② 备份会话文件并**先记 md5**（本次 `b5cfb630bcefadf7d874f9e49d0eaa0d` → `.scratch/qq-session-3981196346.json.bak-20260927-221350`）；③ **会话文件与 `machine_guid.bin` 一起删**（只删一个 = 没删）；④ 起 LLBot —— 会话文件不在 ⇒ `loadSession` 返回 `null`（**只会 null、从不抛**）⇒ 走全新二维码路径（日志里 `Found saved session` 计数 0）；⑤ 手机扫码 → `22:15:29 Login successful! UID: u_hpvZUFqAxav1pQreYjtLrA, nick: "绘梨衣"`，新会话落在 `data/qq-session-3981196346.json`（新 guid `b95bfeba4090e687bce69ba9f0d947c9`，与新建的 `machine_guid.bin` 一致）；⑥ watch 健康检查转绿（`22:15:38 ✅ LLBot 登录态: 已登录`）⇒ **自动 `stopQrServe()`、`:3099` 自己关掉**；filter 自行重连（`/inject/health` `llAlive:true`、`:3001` 两条 ESTABLISHED）。
  **⚠️ 归因边界（别读成"已修好"）**：这次**同时换了两样**（设备身份 + 全新会话），"之前扫不上"究竟是**设备身份被标记**、还是**那张码压根没被扫上**，**没有分离证据**；且"只删 guid 无效"是**读源码推出来的**、**未做对照实验**（不该在登录态上去动 `machine_guid.bin`）。而真正让 lzt 头疼的**顶号那条线没被证明消失** —— "撑不过 35~80 分钟"的根因仍未定位。⇒ **判据是这次能撑多久**，不是"扫上了"。
  **副产物**：`data/` 下 `qq-session-3981196346.json.dead` / `.dead-20260910..20260919` 是 09-19 **之前**自动隔离期留下的遗物（**09-19 起 watch 已永不自动改名**），与本次无关，**原样不动**。

  **★ 2026-09-27 补正：`machine_guid.bin` 换了到底生不生效？** 当晚日志里出现过
  `[Sign] sign-proxy 未导出 setMachineGuid (老版 .node), GUID 切换不会生效.`，必须读原文才敢下结论。
  bundle 里两处：`setupSign()` 是**在 init 时把 `machineGuidHex` 传进去**的；而那句 warn 只在
  `setSignMachineGuid()` 里打 —— 条件是 `typeof setMachineGuid !== "function"`（**运行中热切换**那条路）。
  ⇒ 结论**分两半，别合并**：**重启后新指纹生效**（B 流程里的"重启"是必需步骤，不是仪式）；
  **进程不重启则热切换无效**。这正好解释了当晚 22:35:39 LLBot **自己**清会话 + 重生成 guid 为什么
  一点没救回来：同一个进程还在拿旧 guid 跑。⚠️ 仍未做对照实验 —— "重启后新指纹确实换掉了设备身份"
  是**推论**；能确证的只有"热切换这条路在旧 .node 上死了"。

  **★ 冻结延迟一轮是设计使然，不是漏判**：`checkDeadSession()` 在 `kick` 之后还有一道
  `if (!r.dead) return false;`（`r.dead` 要求**有 -10003 命中**）⇒ **kick 到了、-10003 还没到**的那一轮
  不冻，下一轮才冻。当晚实测这个滞后恰好 = **60 秒**：kick 22:35:39 → 第一条 -10003 **22:36:39**
  （LLBot 的 restore 起手很快、失败要等 ~60s 才回写，所以"重试次数"涨得比 -10003 早）→ 22:36:39 那轮
  没冻 → **22:37:39 冻结、`:3099` 拉起，-10003 已 12 条**。全程 2 分钟，判据没错。
  📌 可选的收紧（**未做，别当现状**）：进程内 kick + 其后无登录成功 = 已足够定性，可以不等 -10003；
  但收益只有 60 秒，改前先跑守卫测试。

- **扫不上 / 登不上时，先验 `auth_token` —— token 无效时 LLBot 连登录流程都不启动 ⇒ 根本不存在可扫的码**（2026-09-27 深夜定位；lzt「每次重启都要扫码」当晚的真根因）
  **症状长这样**：LLBot 进程起得来、WebUI `:3080` 在，但日志**只有四行就停住**，末句是「等待重新录入」——
  `validateAuthToken()` 在 init 阶段就不过，**登录流程整段没跑**。⇒ **码是登录流程的产物**：
  token 坏着时 LLBot 连 QQ 都不联系、`login-qrcode.png` 不会更新，`:3099` 页拉到的只会是**上一轮的残骸**
  （`latestQrContent()` 按内容时刻取最新一条，取不到新的就一直是旧的）。
  ⚠️ 这与上一条「设备身份被作废、码扫了没反应」**是两种不同的病，别混**：那条**有码**（码是好的、
  扫了没人应），这条**出不了码**（没有可扫的东西）。共同点只是**表象都是"反复扫码毫无反应"**。
  **判据（一条 curl，先于任何扫码动作）**：
  `curl -s -H "Authorization: Bearer $(cat D:/LLBot/bin/llbot/data/auth_token.txt)" https://api-auth.luckylillia.com/api/sign/info`
  → HTTP **200** = 有效（再看 `allowed_uins` 里有没有 3981196346）；**401/403** = 已失效。
  **`exp` 不是因素**：token 是 JWT（`sub/jti/kind/iat/exp`），本次那只的 `exp` 落在 **2126 年**
  ⇒ 401 只可能是**被服务端吊销**，不是过期，不必去算有效期。
  **当晚证据（同一台机、guid 全程 `b95bfeba…` 未变）**：22:14:17 `[Sign] auth_token 校验通过, 开始登录流程`
  → 22:15:29 `Login successful! … nick: "绘梨衣"`（那一刻**有效**）；22:35:39 `[Kick] code=1001 (异地登录顶号)
  title="下线通知" **desc="你的QQ密码已修改，请重新登录。"**`；22:39:22 两条 sign **401 FATAL**，此后 token 一直是坏的。
  ⇒ 那个窗口里**唯一的账号级事件就是改 QQ 密码**（lzt 当晚为别的事改的）。**标为推论**：只有时间相关性、
  没有服务端侧证据；但"改密码会顶掉所有协议端会话"本身是 QQ 的正常行为（`[Kick]` 的 desc 就写着这句）。
  **修复**：换一只新 token。**写盘之前先 curl 验一遍**（`allowed_uins` 含 3981196346 才算好）；
  LLBot 有 watcher 盯着 `auth_token.txt`，**写完不用重启** —— 实测 22:56 写盘、**22:56:58** 就出新码、
  22:58:31 `Login successful! UID: u_hpvZUFqAxav1pQreYjtLrA`。旧 token 备份在 `data/auth_token.txt.bak-20260927-2235`
  （旧那只的失效形态是 **401 吊销**，**不是**"allowed_uins 为空"那一档 —— 两档要分开认）。
  ⚠️ **我当晚给过一次不可能成立的扫码建议**：22:35:39 顶号之后、22:39:22 sign 401 之前，我让人去扫
  22:38:46 那张码 —— 那张**落在 kick 与 401 之间、判不准**，但我当时**手里一条证据都没有**能说它有用。
  **教训（顺序不能反）**：**给码之前先验 token**；token 坏了就先换 token，再谈扫码。
  📌 关联（**未结案，别读成已解释**）：若"撑不过 35~80 分钟"那段时间里 cyx 号在别处被反复登录/改密，
  这条能给出一部分解释力；但**本次毫无取证**指向那条线，顶号根因**仍未定位**。

- **LLBot WebUI（`:3080`）的口令机制 + 「4 次锁定」陷阱 —— 别拿 403 当"口令错"的证据**（2026-09-27 深夜，我为找"短密码"连栽两次）
  **机制**（bundle 里 `hashPassword` 只有一处 @54088、中间件 @55610）：`webuiTokenUtil.getToken()` = `data/webui_token.txt` 读出后 `.trim()`（该文件是**无 BOM 的 269 字符 JWT 原文**）；中间件判定 `reqToken !== hashPassword(token)`，而 `hashPassword = sha256 hex`；
  `reqToken = header("X-Webui-Token") || query("token")`。⇒ **前端自己算哈希**（页面有 `PasswordHash`，Web Crypto + 纯 JS 兜底两档）⇒ **人往框里填的是原文那一串**；
  用 curl 才需要填 `sha256(trim(文件内容))`。**没有短密码，也不该去猜短密码。**
  **⚠️ 最坑的一处：锁定闸门排在口令比对**之前**（`if (globalLoginAttempt.lockedUntil) {...403...}` 在 `reqToken` 检查之前）⇒ **锁定期间的 403 不携带任何口令信息，对的也是 403**。我差点据此得出"sha256 那条路是错的"——实际那次请求**根本没走到比对**。
  **触发条件**：**连续 4 次比对失败** → `lockedUntil = now + 1h`（⚠️ 文案写"密码连续错误3次"，代码是 `passwordFailureMax = 4`，**以代码为准**）；**不带 token 的请求不计次**（`if (!reqToken) return` 在计数之前）；到期由 `setInterval` 清 `consecutiveFailures` / `lockedUntil`（**进程内状态**，重启 LLBot 即清零）。
  **观测点**：`data/logs/webui_access.log` —— 每行 `ISO时间 | IP | METHOD path | Status | message`，**剩余分钟数就写在 message 里**，可精确回推 `lockedUntil`。⚠️ **时间是 UTC**（`14:52:38Z` = 本地 `22:52:38`），差 8 小时，别按本地读。
  ⚠️ **试口令之前先关掉所有 WebUI 标签页**：页面打开着会**每 ~20 秒轮询** `/api/get-login-info` + `/api/config`，若它带着**陈旧口令**，解锁后 ~80 秒就能再攒满 4 次 ⇒ **再锁 1 小时**（我那晚就是这么把窗口越试越远的）。
  📌 成本记录：为回答 lzt"WebUI 登入密码是什么"，我大约 22:47 就把它试锁了 1 小时，而给出的结论（"就是那串 JWT"）**当时一点验证都没有** —— 验证动作全被锁挡了。**结论若无法验证，要说明它未经验证。**
  **★ 两条从 `webui_access.log` 里挖出来的实测（2026-09-27 深夜）**：
  ① **`POST /api/quick-login` 绕过锁定闸门，且会把失败计数清零** —— 实测同一窗口里相邻的 `/api/config` 全是 `403 账户锁定中`，而 `14:39:46Z POST /api/quick-login → 200 | 登录成功，重置失败计数`，紧随其后 14:44:01Z 的失败又从 `剩余3次尝试` 起算 ⇒ **被锁时有一条不需要 WebUI 口令的解锁路**（代价：它会**真走一遍 QQ 快速登录** ⇒ **验证"登录能活多久"期间绝对别用它**，会把实验污染掉；平时救急可用）。
  ② 锁定到期的清除有**两条**：中间件的 `else` 分支（**下一个请求就会清**，这是实际生效的那条）+ 一个 `setInterval(…, 3600 * 1e3)`（**周期是一小时、很钝**，别指望它）。⚠️ 反推解锁时刻别直接用 `剩余N分钟`：那是 `Math.ceil`，会把 54.73 分钟报成 55 —— 本次据此差了 16 秒（正确解锁时刻是 4 次失败那一行的 `+1h` 精确值，不是"剩余"反推）。

- **扫码页（`:3099`）三件事：换码周期是服务端的、手机相机得看得清、卡住了得能人工再要一张**（2026-09-28，②「随手救」落地）
  > ⚠️ **2026-10-02 订正两处**：第①件事照旧；第②件里的"**手机上看得清**"如今指的是"**手机相机照着 PC
  > 屏幕扫**"—— 页面本身**只在 PC 上打开**了（② 已拆，见文末 `## 2026-10-02 ★ 拆掉 ②`），
  > 所以后面关于"手机打开这页"的段落讲的都是历史；守卫与阈值（`REFRESH_S`/`STALE_EXTRA_S`、
  > 那个会动手的按钮）**一条都没撤**。
  **① 换码周期是服务端说了算的，而且**分档**：健康档 ≈122 秒、被顶号那一档 ≈181 秒** —— `directLoginLoop` **每秒**调一次
  `printLoginQrCode()`，靠 `if (!sig || sig === this.lastPrintedQrSig) return;` 去重 ⇒ **换不换码由服务端签名说了算，
  本地根本没有定时器**。实测两档样本（2026-09-28 逐条数 LLBot 日志得来）：健康档 `121/123/122/123/123/123`，
  **被顶号档 `181/182`**。⚠️ **旧注释里那句"181 是错的"本身就是错的** —— 181 不是噪声，它是**另一档的真周期**；
  当初只采了健康档就把它判成编的，于是阈值定 122，**在被顶号那一档必然误报 stale**（而那一档恰恰是人最需要这张页的时候）。
  ⇒ 仍**只报"这张码 N 秒前生成"**、**不写"下一张 Ns 后"**（换码时刻无法预知，写出来就是编的）；
  阈值改为 `REFRESH_S = 200` + `STALE_EXTRA_S = 160` ⇒ **超过 360 秒**才判 `stale`（晚说无害，误报会让人拿着好码白扫）。
  判 `stale` 的文案直说"八成卡住了，扫不动就点「清死会话 + 重出码」"。
  **② 页面上那个「清死会话 + 重出码」按钮（2026-09-28 由「重新出码」**改名 + 改语义**）** —— 它现在是**两件事、有先后**：
  **先** `quarantineSession()` 把 `qq-session-<uin>.json` 改名成 `.dead-<YYYYMMDD>`（**不可逆**），**再**
  `restartLLBot('manual-requeue')`。**为什么必须清**：死会话文件在时，LLBot 的登录循环整个扑在 `attempting restore`
  上、**永远不消费一次扫码**（证据表见文末那条）⇒ **只重启 = 白换一张码**，人扫多少张都没反应。
  **顺序钉死**：清失败（`q.existed && !q.ok`）⇒ **500 且不继续重启**（死会话还在，重启还是同一条死循环）。
  重启那半**绕过 15 分钟冷却**（人被顶号/卡住那会儿，冷却挡的恰好是唯一有用的那一下）、自身 **3 分钟**冷却防连点
  （当天人在 3 分钟里按了 3 次，每次都把他正要扫的那张码换掉）。
  **⚠️ 结构性保险（这条最要紧）**：清死会话的**默认执行者是拒绝执行的闸门** `noDataDir()`，真货 `quarantineSession`
  **只在显式传了 `dataDir` 时才接上**。理由不是洁癖：那个默认目录指向
  `D:/LLBot/bin/llbot/data/qq-session-3981196346.json`，即"重启免扫码"的**唯一凭据** —— 默认值若指向它，
  任何"忘了注入替身"的调用（测试、临时脚本）**跑一遍就毁一份会话**（写这条时正撞上：`qr-serve.test.js` 跑一次就会把它改掉）。
  默认拒绝之后，后果从"毁一份好会话"降级成"按钮报一句'没被告知数据目录'"。
  **按钮能不能按 = 两件事都得齐**（能重启 **且** 能清），判据只许有一处 `canPress()`
  —— 第一版在 `qrResult` 与 `/state` 各写一份、只改了一份，"该灰没灰"那条断言当场红（同族：两份 `OK_RE` 漂移一整天）。
  `/requeue` 是 **POST-only + 口令校验**（32 位 hex，每次 `startQrServe` 新生成、嵌在页面里、**永不进任何日志**）
  —— 挡的不是 tailnet 里别的设备（它们本来就能读这张页），而是**lzt 浏览器里别的网页盲发跨站 POST**
  （简单 POST 不触发 CORS 预检）。⚠️ 真按下它 = **立刻作废当前那张码** + **会话文件被改名**（免扫码凭据就此失去；
  扫上之后 LLBot 会写一份新的，所以代价止于"这一次必须扫上" —— **扫不上，旧凭据也回不来了**）。
  按钮文案与 `confirm()` 都把这两件事写明了。
  **③ 手机可读性（原来手机上根本扫不动）**：原页面**没有 viewport meta** ⇒ 手机按 ~980px 视口排版、那张码被缩到屏宽四成；
  另有一处固定 `520px` 宽在 390px 的屏上溢出。已改 `<meta name="viewport" content="width=device-width,initial-scale=1">`
  + `img{width:min(560px,88vw)}` + `image-rendering:pixelated`。
  守卫 `memory/qr-serve.test.js`（A 口令抽取 / A' 纯函数边界**含实测样本 121~182 一条都不许判 overdue** / B HTTP /
  C requeue（C⑤' "半齐不许亮钮"、C⑤'' 判据只许一处定义）/ D 双网卡降级 / E watch 接线），
  **另有一条陪跑哨兵**：整个套件跑完，线上 `data/` 里 `.dead-` 文件的集合**一个都不许变** ——
  把"测试绝不碰线上凭据"从"记得别写错"变成一条会红的断言。
  变异 `.scratch/mutate-qr.js`（8 条**逐条验过会变红**），真起一次的探针 **`.scratch/probe-qr-exposure.js`**
  （⚠️ 2026-10-02 替换掉了原 `probe-qr-phone.js`：那个探针问的是"Tailscale 那张网卡真绑上了吗"，
  ② 拆了之后这个问题**不该再成立**，留着它的问法是错的；新探针反过来量"**除了回环一张都没绑**"）。

- **Windows 防火墙：`LocalSubnet` 盖不住 Tailscale 的 /32**（2026-09-28 发现；连带一条**存疑的旧结论**，别当已实测）
  Tailscale 给每台设备的是 **/32** 地址 ⇒ Windows 防火墙里的 `LocalSubnet` 关键字（= 本地子网）**不覆盖** tailnet 里别的节点。
  实测本机两条 physio 规则 `cyx-physio-http-8090` / `cyx-physio-ws-15801` 都是 `RemoteAddress=[LocalSubnet]`、Profile=Private
  ⇒ 脚本本意要加的 `100.64.0.0/10` **从来没被应用上**。**所以 CLAUDE.md 与本文件里"出门（Tailscale）也能到 PC"那句
  在 physio 这条链路上**可能是错的**（App 出门到底还投不投得进数，**要重测再下结论**）—— 又一条"文档写着 ≠ 实测过"。
  新写的 `scripts/open-qr-port.ps1`（规则名 `cyx-chat-qr-3099`）**刻意不加 LocalSubnet**，只放 `100.64.0.0/10`：
  这张页面上挂的是 **QR 登录 token，等同登录凭据** —— 放进 LocalSubnet = 宿舍/校园 WiFi 上**任何一台设备**都能打开这张码。
  Profile 用 `Any` 而不是 `Private`：**真正收窄暴露面的是 `RemoteAddress` 过滤器**，而 Tailscale 网卡的网络配置文件会随
  系统环境变（用 Any 免得哪天规则悄悄失效 —— "以为开着其实没开"是这类规则**最坏的失败形态**）；伪造源地址也过不了这关：
  **TCP 三次握手要求对方收得到我们的 SYN-ACK**。⚠️ **防火墙没法在本机自测**：本机连自己的 Tailscale 地址走的是
  **回环路径**、根本不经过入站过滤 ⇒ `curl http://100.76.205.5:3099/` 通**不能证明**手机通 —— 那是**假绿**。
  唯一的验收 = **用手机打开 `http://<ts-ip>:3099`**。
  ✅ **2026-09-28 14:27:08 已通过真机验收**（`.scratch/qr-now.js` 手动起页 + 手机 Tailscale 在线），证据取自
  `Get-NetTCPConnection -LocalPort 3099 -State Established`：
  ```
  ✅ 100.120.77.48:44066 → 100.76.205.5:3099    14:27:08
  ```
  （`100.120.77.48` = 手机 `redmi-k90-ultra`）—— 这是**独立见证**，不是"他说打开了"；测完手动实例已关、
  3099 已释放、`cyx-chat-qr-3099` 规则留存。⚠️ 顺带纠正 `qr-now.js` 的一个真缺陷：它原先**只打回环那条地址**，
  而它的主要用途恰恰是"人不在电脑前"时把码递到手机上 ⇒ 已补打 `phoneUrl`。
  > ⚠️ **2026-10-02 更新（② 拆除，lzt 定）**：上面这一整套"把页面递到手机"的做法**已撤**。
  > 具体：`scripts/open-qr-port.ps1` **已删**（上面引它的那两行是历史）；`qr-now.js` 里那句 `phoneUrl`
  > 补打**也撤了**（现在只打一行本机地址）。**规则 `cyx-chat-qr-3099` 本身还在**（删它要管理员），
  > 但它**已经不干活了**：没有进程会去听 `100.76.205.5:3099`（探针
  > `.scratch/probe-qr-exposure.js` 会当场证否）—— 防火墙规则只管"能不能进"，**没人在听就是进不来**。
  > 📌 本节其余结论（`LocalSubnet` 盖不住 Tailscale / 本机自测是假绿）**照旧有效**，且与 ② 无关。

- **对"由 JS 拼出来的文案"做静态负则断言 = 恒真**（2026-09-28，变异测试当场抓到，别重犯）
  「页面**不再承诺**"下一张 Ns 后"」我第一版写成对**静态 HTML** 跑 `/下一张\s*\d+\s*s?\s*后/`、要求不命中 ——
  结果**变异 M2（把倒计时加回去）没让它变红**：那句谎话原本是 `'下一张 '+s.nextIn+'s 后'` **拼接**出来的，
  静态 HTML 里**从来就没有**这个字面量 ⇒ 断言恒真、等于没写。**改法**：从页面源码里抠出 `verdictText` 的函数体
  + 那两个常量，用 `new Function` **当场执行**、断言行为（并补一条"/state **不得再出现 `nextIn`**" —— 那是倒计时
  **唯一的数据来源**，M7 验过会红）。⇒ **旧 bug 是插值产生的，断言就必须执行它**；静态断言只配盯"代码里真的以
  字面量存在的东西"。同族：锚点要用**整行代码**（裸标识符会被注释提前命中）、变异**必须当场跑**、同一判据两份拷贝
  只改一份 = 没改。

- **`email_config.json` 的 `enabled` 不是"邮件总开关"，是"LLBot 内置通知开关"**（2026-09-28，①「早知道」）
  它只认 `nt/kicked-offline`（顶号）一档，而**顶号这一档我们的通道也在发** ⇒ 一旦把它打开，顶号会**重复投递两封**。
  约定：**`enabled` 永远留 `false`**，由 watch 的 `memory/notify-mail.js` 统一发全部档；该文件判"能不能发"**只看 SMTP
  字段填齐没有**（`smtp.host/port/auth.user/auth.pass` + `to`），**一概不看 `enabled`**，真被打开了也不静默（每次发信前
  console 提一句）。完整红线写在 `memory/notify-mail.js` 文件头，**别在这里复述**。
  ⚠️ **2026-10-02 更新（lzt 取消了我们这条通道，见文末那节）：上面这段只剩历史价值。**
  `memory/notify-mail.js` 现在**只剩 `downText`**（发信实现整个删了），watch 的 `alertHuman()` 只发桌面气泡
  ⇒ **`enabled` 必须继续留 `false` 的理由反过来了**：LLBot 内置那个现在是**唯一还会发信的东西**，
  把它打开 = 顶号时邮箱里照样有信，那这条功能就**没取消干净**。

- **死会话文件会让 LLBot 的登录循环「扑在 restore 上」，永远不消费扫码**（2026-09-28 定位；这是当天所有
  "扫了没反应"的总根因，也是「清死会话」这个不可逆动作**唯一**正当的理由）
  **现象**：`:3001` 不监听、日志里 `Saved session expired` + `retCode=-10003 extraMsg=身份验证失败`、扫码页出的码
  **扫多少张都没反应**（历史记录里已有一条"15 张码扫下去 LLBot 零反应、全程无 `Online registered`"，见上文 09-27 那条 B 方案）。
  **机制**：`qq-session-<uin>.json` **在**（文件完好、字节没坏），但**服务端已把它作废**（`[Kick] code=1001 异地登录顶号`）。
  LLBot 的登录循环此时**整个预算扑在 `attempting restore` 上**：每轮都去恢复那份**已被作废**的会话，**永远走不到"出码给别人扫"
  那条分支** ⇒ 人手里的码是**新鲜且正确**的，但**没有任何代码在消费它**。
  **证据表（2026-09-28 逐条数 LLBot 日志得来；三列 = 出码次数 / `attempting restore` 次数 / 登录成功次数）**：
  ```
  12:35 那个进程（会话被顶号之前）    3  /  26  /  1   ← 12:36:44 登录成功
  14:29 进程                          1  /   3  /  0
  14:30 进程                          2  /  23  /  0
  14:31 进程                          2  /  13  /  0
  ```
  **决定性对照**：那次**47 秒**就成功的登录（12:36:44），`attempting restore` 计数 = **0** —— 成功的那条路**一次都没试恢复**。
  被顶号之后的每一轮都是 restore 占满、登录 0 次。
  **为什么"重启"不够**：重启后会话文件**还在**（watch 的立场：改名不可逆、`-10003` 判据有歧义，**永不自动改名**）⇒
  新进程照样扑在 restore 上 ⇒ **只是白换一张码**。所以「清死会话 + 重出码」**必须是一个动作里的两步**，且**清在前**。
  **为什么"清"是安全的（在人工确认的前提下）**：`-10003` 有三种来源，只有第三种（`extraMsg=身份验证失败`）是真作废；
  前两种（`allowed_uins` 为空 / `sign failed`）**会话其实是活的**（09-17 实证：`sign failed` 后 22 秒就 `Online registered!`）。
  ⇒ 这正是 watch **绝不自作主张**、只把它做成**人在页面上按**的按钮的原因。
  ⚠️ **未验证的部分（别读成"已验过"）**：`quarantineSession` 真货上岗、改名、清失败则 500 这两段**有测试覆盖**
  （`qr-serve.test.js` C⑥ 用**临时目录里一份真文件**验的）；但**"清掉死会话之后扫码真的就能登上"这条端到端链路
  还没有一次真实触发过** —— 写这一条时人还没在死会话那一档按过这个按钮。**别把"测试绿了"说成"线上验过了"**。
  **实证判据**：下次真遇上这一档，按下去之后 LLBot 日志里应出现 `Found saved session` 计数 **0**（会话文件已不在）、
  紧接着一次扫码就 `Online registered!`；`health.log` 应有「人工在扫码页点了「清死会话 + 重出码」（死会话已被人工清掉，换一张新码）」。
  守卫：`memory/qr-serve.test.js` C③（顺序钉死）/ C⑤（没给 dataDir ⇒ 500 且**不许重启**）/ C⑥（给了就真改名），
  `memory/watch-stuck-freeze.test.js`（起扫码页必须走收口函数 `startScanPage()`，**不许裸调** —— 那会绕过 `uin`/`dataDir`，
  按钮静默失效），`memory/watch-restart-cooldown.test.js`（人工那一档**只此一位**可绕过冷却）。

- **掉线期间 lzt 发的消息到底丢不丢 —— 至今未定论；而本仓为此写了**两条方向相反**的、都从没跑过的断言**（2026-09-28 ⑤ 调查）
  **为什么查**：cyx 被 QQ 服务器周期性顶号已成定局（活跃日实测一天要人工扫码约 5 次），掉线窗口里 lzt 发的消息会不会丢，
  直接决定要不要做「留言框」（在 `:3099` 页面上给他一个输入框，恢复后按原时间折进对话日志）。**能丢就得做，不丢就不必做**。
  **从代码里读到的机制（可复现）**：
  - **没有登录后补拉**：LLBot bundle 里 10 处 `getMsgsBySeqAndCount` 全是**只读历史 API**（供 `get_friend_msg_history` 用），
    没有任何一处在登录成功后调用；协议分发器对 `RegisterProxy.InfoSyncPush` / `RegisterProxy.PushParams` /
    `ConfigPushSvc.PushReq` 三个同步推送命令**全部是空 `break`**（收到即丢）。
  - **`reportOfflineMessage` 这个开关在本 build 里不可达**：`handleMsg` 只被两处以 `offline=false` / `offline=true` 调用
    （`nt/message-created` / `nt/message-sent`），而 `offline=true` 那条是**自己发出去的**消息。全 bundle 里
    `reportOfflineMessage` 唯一出现的地方是旧配置迁移 `reportOfflineMessage: oldConfig.receiveOfflineMsg || false`
    ⇒ **配置里把它打开也没有任何代码读它**。
  - 本地 DB `data/database/3981196346.v3.db` 的 `message` 表只有 `(shortId, chatType, msgId, peerUid, msgSeq)` —— **索引，没有正文、没有时间戳**，指望不了它回放。
  ⇒ 机制上，掉线期间的消息若还能到，唯一可能是**服务端当成普通 `MsgPush` 重新推一遍**。
  **395 份日志里翻到的经验证据（全部为阴）**：
  - **`[收-私]` 共 7193 条、`[收-临]` 1 条（395 份日志逐条数过）**，按 `(登录成功时刻)` 对齐后：**同秒 ≥3 条的积压签名 0 处**；
    每次登录后 60s 内的到账只有 1–3 条、**间隔 10–60 秒**（活人打字节奏），从没有过一次"倒灌"。
  - **2026-09-28 当天那个干净窗口**（07:22:15 掉线 → 12:36:12 登录；PC 约 11:41 起就没认证过）：
    收信日志登录后第一条是 **12:38:33**，而 `get_friend_msg_history` 确认**没有任何 lzt 消息的时间戳落在这个窗口里**；
    同时 cyx-physio 12:36:28 那条主动关怀是照常发出去的，lzt 12:38/12:39 的两条是在**叙述他上午干了什么**、
    不是在追问"我发的话你怎么没回"。
  - **历史上 3 次"你怎么不理我"（对话日志 L3106 / L4565 / L5319）全部是我们下游的故障**（代理切换打死 LLBot 的 sign；
    `API Error: Connection refused`），**他的消息都在我们自己的日志里** ⇒ **QQ 层面的丢失实例：一次都没有**。
  **结论 = 未知，而且本地不可证伪**：服务端的东西里不会包含从未投递的消息，而每个停机窗口里他**大概率压根没发**
  （他要不是知道 PC 关着，要不是人就在 PC 前调试）。⇒ 决定性的一读只能由 lzt 做：**翻他手机里和 cyx 的聊天记录
  07:22–12:38 那一段**（看有没有我们日志里没有的他发出的消息），或做一次**受控测试**（管道故意停着，他手机发一条，
  再拉起来看收不收得到）。**在那之前 ④ 不做**。
  ✅ **2026-09-28 当天晚些时候：受控测试做了，结论见文末新节**（**存着、但从不主动推** ⇒ ④ 已落地）。
  ⚠️ **本条真正的坑不在"丢不丢"，在本仓为此写过两条互相矛盾、且都没跑过的断言**：
  - `CLAUDE.md` 故障速查：「**cyx 不在线时发的消息，上线后会收到** — filter.js 做了消息缓存，cc-connect 死后消息不丢，
    重连后回放；**QQ 离线消息开机后自动同步**」。前半句（filter 缓存）**只覆盖"cc-connect 死了但 LLBot 活着"**，
    后半句（QQ 离线消息同步）在本 build 里**没有任何实现对应**——两件事被并成了一句"所以不会丢"。
    ✅ **已按受控测试的结论改掉**（`cyx-chat/CLAUDE.md` 操作纪律表那条 →「**不会自动收到，但能捞回来**」）——
    这一条正是"先跑测试再动文档"的样板：**文档里的断言必须当场跑过**，否则它会一路活到被人当依据。
  - `memory/notify-mail.js` 的恢复回执原本写「**你发的消息他收不到**」——同一件事，**方向相反**，同样没跑过。
  ⇒ 回执那条**整个功能已在 2026-09-28 删掉**（lzt 定，见文末新节），所以这条措辞红线现在**只活在注记与回放文本上**：
  守卫 `memory/watch-missed-recall.test.js`（⚠️ **2026-10-02 由 `watch-outage-note.test.js` 改名**；注记 ③ 已拆，
  它现在只钉 ④ 的回放文本不得断言"消息丢了"）+ `memory/msg-history.test.js` +
  `buildReplayText` 的注释（回放文本同理）。**旧的 `notify-mail.test.js` 断言 ⑨ 已随回执一起删除** ——
  别再去那儿找它。
  **顺手记下 ③「不白等」的两条设计红线**（同在 2026-09-28 落地，容易被人"优化"回去）：
  ⚠️ **这两条已在文末新节的 ③ 里正式写下 —— 以下保留的是当时的原始记录，读那一条为准**
  （同一判据两份拷贝只改一份 = 没改，本仓反复栽；这里留一段是为了让"为什么会有这条红线"的现场不丢）。
  - 断线注记（`watch.js` 的 `appendOutageNote`）**必须写进对话日志**（cyx 醒来读末尾 200 行）——
    **绝不能走 `:3003/inject`**：那落的是 cc-connect 的 `qq:0` 系统会话（s56），与 lzt 的通道（s58）**不是同一个
    Claude 会话**，注到那儿 cyx 根本读不到，反而会把 s56 撑成"用户消息堆积"（2026-09 那次 watch 误报卡死循环就是这个形状）。
  - 注记的说话人必须是 `**系统**`、**不许冒充 lzt/cyx**（它是 distill 的原料，冒充谁说话都是伪造对话），
    且 distill 侧要**排除**它（`distill/health-check.js` 的 `OUTAGE_NOTE_RE`，与 `HEALTH_MARKER` 同一个契约：
    **原文永久保留，只是不进提炼输入**）——否则这句写给 cyx 看的脚手架会被事实提取当成 cyx 的行为/能力写进人设。
    两侧判据住在**两个文件**里（watch 写、distill 认），所以有一条**端到端**守卫：拿真函数写出的真文本喂真判据
    （`memory/watch-missed-recall.test.js` ④；⚠️ 文件名 2026-10-02 改过，写侧 `appendOutageNote` 已拆
    —— 此处整段是**当时的原始记录**，只做改名勘误），谁单方面改说话人名字立刻红。

---

## 2026-09-28 访谈「提升日常使用体验」：①→②→⑤→③→④ 全部落地

> 起因（lzt）：「既然 cyx 被 QQ 服务器踢已成定局，是否有其他办法提升我的使用体验」。
> 五次访谈定下五条，按 ①→②→⑤→③→④ 顺序做。⑤ 是**先测一个事实**，它的结论决定 ④ 做不做。

### ① 早知道 —— 手机邮件通道（`memory/notify-mail.js`）

> ⚠️ **2026-10-02：本条已被 lzt 取消**（原话「把之前做的那个 llbot 挂了就发邮件的那个功能取消了吧」）——
> 发信实现整个删除，watch 的 `alertHuman()` 回到只发桌面气泡。**本节作为历史记录原样留存**
> （别照着它把通道加回来），取消的账见文末 `## 2026-10-02 ★ 取消手机邮件通道`。

人不在电脑前时，唯一的告警出口 `notifyDesktop()` 是**桌面气泡** —— 看不见就等于没告警
（当天 07:23 顶号 → 12:31 才处理，中间 **5 小时 08 分** cyx 全程哑着）。走 QQ 邮箱 App 推到手机。

契约四条（都是 09-28 访谈里 lzt 亲自定的）：

- **只在「要你动手」时响**：不发报平安。
- **同故障 30 分钟冷却** —— **不自己实现**，直接复用 `alertNeedScan` 那个 `LOGIN_ALERT_COOLDOWN`。
  两个时钟各算各的必然打架，只留一个。
- **正文必须自带能点开的链接** —— 收件人是**手机**，他看信就是为了去扫码。URL 由 `watch.js` 统一注入。
- **不发恢复回执**（见下）。

⚠️ 配置**复用 LLBot 自己的 `data/email_config.json`**（单一凭据来源），但**判"能不能发"一概不看
`enabled`** —— 那个字段是 LLBot 内置 `EmailNotification` 的开关，它只认顶号一档，而顶号我们也在发
⇒ 一旦它开起来就**重复投递两封**。约定 `enabled` 永远留 false；真被打开了 `sendMail` 会 console 提醒。

### ② 随手救 —— 把 `:3099` 扫码页暴露到 Tailscale

> 🚫 **本节已于 2026-10-02 整体拆除（lzt 叫停）—— 描述的是历史状态，别照着做。**
> 现行状态：`startQrServe` **只绑 `127.0.0.1`**，`tailscaleIPv4()` / `urlTailscale` / `phoneUrl` /
> `phoneIsTailscale` 与页面上的"手机上打开"那行**全没了**；防火墙规则虽还在，但**没有任何进程会去听
> 那个地址**（探针 `.scratch/probe-qr-exposure.js` 会当场证明这一点）。始末见文末
> `## 2026-10-02 ★ 拆掉 ②`。⚠️ 本节下面那些结论里，**只有"绝不绑 `0.0.0.0`"这条继续有效**。

原来扫码页只绑回环，人不在 PC 前就打不开。`startQrServe` 现在同时绑 `127.0.0.1` 与 Tailscale 那条
`100.76.205.5`，**永不 `0.0.0.0`**、防火墙规则**不含 `LocalSubnet`**（页面递出的 token 是凭据等价物，
谁先扫谁就能登 cyx 的号）。

### ⑤ 先测一个事实 —— 停机期间 lzt 发的消息，到底丢不丢？（结论：**存着，但从不主动推**）

4 次受控观测（停机窗口 18s / 2m11s / 3m58s / 4m55s）：**LLBot 日志里 0 次 `[收-`**，
而 `get_friend_msg_history` 里**一条不落地全在**。⇒ 分两半看：
- 「**服务端存着**」那一半能捞（`get_friend_msg_history`，只读 API）；
- 「**从不推**」那一半只能我们自己补（LLBot 的同步推送命令 `RegisterProxy.InfoSyncPush` /
  `PushParams` / `ConfigPushSvc.PushReq` 三个在 bundle 里**全是空 `break`**，配置里那个
  `reportOfflineMessage` 开关**没有任何代码读它**）。

⚠️ **这条推翻了一句写进 `CLAUDE.md` 故障速查的断言**：「cyx 不在线时发的消息，上线后会收到 ——
QQ 离线消息开机后自动同步」。**没有任何实现对应后半句**。准确说法是「**不会自动收到，但能捞回来**」。

### ③ 不白等 —— 登回来时在对话日志留一行 `**系统**` 注记

> ⚠️ **本节描述的功能已于 2026-10-02 由 lzt 叫停并整个拆除**（「把这个断线回复也删了」）。
> 下面提到的 `appendOutageNote` / `outageTail` / `OUTAGE_NOTABLE_MS` **在代码里都已不存在**；
> 原文留着是为了保存"当初为什么这么做"的记录。拆除的始末与理由见文末
> `## 2026-10-02 ★ 拆掉 ③/③'（断线注记 + 补投）` —— **别照着本节把功能加回来**。

cyx 掉线时 lzt 那边是悬着的（发消息没人回，不知道是"我不在"还是"我不理"），而 cyx 自己也不知情
（他的上下文里那段是空白），于是**装作无事发生**。做法：登回来那一刻往**对话日志**插一行。

⚠️ **订正（2026-09-28 当晚，见文末 ③' 一节）**：这里原本写「cyx 醒来读末尾 200 行就看到了，
能自己开口说『我刚才断了 44 分钟』」——**只有"会话重新开始"时才成立**（idle 超时重置 / watch 重启后
新起的 session）。而被 **resume** 的会话（`reset_on_idle_mins=360`，几小时内的掉线基本都落这一档）
**一个字都不会重读**，所以这一行**到不了他那儿**（16:38 干净对照实证）。③ 实际只保住了
「日志里留着真相」（L2/L0 层，下次开新会话才被读到）；要让他**当场**开口，得靠 ③' 的 `/replay` 投递。

两条设计红线（容易被人"优化"回去）：

- **必须写进对话日志，绝不能走 `:3003/inject`** —— inject 落的是 cc-connect 的 `qq:0` 系统会话（s56），
  与 lzt 那条通道（s58）**不是同一个 Claude 会话**，注到那儿 cyx 根本读不到，反而会把 s56 撑成
  "用户消息堆积"（2026-09 那次 watch 误报卡死循环就是这个形状）。
- **说话人必须是 `**系统**`、不许冒充 lzt/cyx**（它是 distill 的原料，冒充谁说话都是伪造对话），
  且 distill 侧要**排除**它（`distill/health-check.js` 的 `OUTAGE_NOTE_RE`）——否则这句写给 cyx 看的
  脚手架会被事实提取当成 cyx 的行为写进人设。两侧判据住在**两个文件**里（watch 写、distill 认），
  所以有一条**端到端**守卫（`memory/watch-missed-recall.test.js` 的「③ 遗物」一节；2026-10-02 起
  退化成**夹具驱动** —— 产生方没了，拿不到"真函数写出的真文本"），谁单方面改说话人名字立刻红。

**措辞红线**：注记**不许写"这期间的消息他看不到 / 收不到 / 丢了"**。这条注记要**进 cyx 的上下文** ——
他读了会用自己的嘴转述给 lzt，一句经他的口说出来的断言就从"我们的猜测"变成"cyx 亲口说的"。
⑤ 的结论是「存着但不推」⇒「没接到」是事实、「丢了」不是；而 ④ 落地后连「没接到」也不是终点。

### ④ 不丢话 —— 登录时回补 + 回放（`memory/msg-history.js` + `watch.js` 的 `recoverMissed`）

**两步，缺一不可**（这是 ④ 最关键的一条发现）：

- **A 回补对话日志**：按**每条被发出来的原始时刻**写回 lzt 那几行（`appendMissedEntries`，
  **一次**原子写 —— 同一文件连写两次、第 2 次 rename 必 EPERM，本仓老坑）。
  > 2026-10-02 前，这几行是和 ③ 的 `**系统**` 注记**合并成同一次写**的；③ 拆掉后回补自己落一次盘。
- **B 回放给 cyx**：**光补日志他不会回** —— 他是"一直醒着"的，session 里已有自己的上下文，
  不会中途重读日志（日志只在会话启动时当 L2 常驻加载一次）。只做 A 的话，那几条要等他下次开新会话
  才被看见，而那个由 `reset_on_idle_mins` 决定，**可能是几小时**。

**判据是水位线、不是时长**：捞的是服务端历史里"比日志中最新一条 **lzt** 消息还新"的入站。于是
与故障类型无关（顶号 / 崩溃 / filter 死 / cc-connect 死）一律自愈，且自限（没漏就什么都不做）。

三条实现上的硬约束（都踩过）：

- ⚠️ **水位线必须在拿到历史之后才算**，且**必须并上 `pendingLzt`**。反了就是拿拉取前的旧水位线判
  ⇒ 拉取那几秒里落盘的消息被重复回补；漏了 `pendingLzt` ⇒ 刚收到、还没等到回复的入站不在日志里
  （在 checkpoint 里等 flush）⇒ 回补一次 + 随后 `flushPendingLzt` 再写一次 = **重复**。
- ⚠️ **时间戳降到"分钟"再比**（`floorMinute`）。日志只有分钟精度，比水位线不同格必然重复回补。
  代价是同分钟内"收到过一条、另一条漏了"分辨不出来 —— 那是分钟精度本身的下限，认了：
  宁可偶尔漏补一条（他下次开新会话还能从日志里读到），**也绝不往日志里写重复的对话**。
- ⚠️ **只投一条合并消息**（`buildReplayText`），不是 N 条分开投：filter 的 `pendingReplay`
  **只有一个槽位**，分开投会把前面的挤掉。合并投还顺带让时间标记只解释一次。
- ⚠️ 回放的框架句里**必须说"时间不用专门回"**，否则他会去回「你 15:37 问我在不在」这类话，
  而那是几小时前的事（演练里这句话压住了，他没回时间）。
- ⚠️ 回放**不经 LLBot**（走 `:3003/replay` 直连 cc-connect）⇒ 回放出去的消息在服务端历史里根本
  不存在，**不会被下一轮自己捞回来**（演练现场验证过）。

**新增的洞（本段发现，已补）**：`outageSeen` 只在"watch 亲眼看见红→绿"时才置位，而
**watch 自己也会死在掉线窗口里**（或人扫完码才把 watch 拉起来）⇒ 那次转移发生在 watch **看不见**
的时候 ⇒ 整段窗口的漏话**永远**捞不回来。故 `healthCheck` 绿档加了 `firstLook` 那一支
（`recoverMissed({ ms: null })`：起点不可知 ⇒ 回放抬头不报时长；捞不捞只看"漏没漏"）。
⚠️ 这个洞是所有旧守卫都绿的原因 —— **它们都在测"watch 在场时"的判据**。

### ★ 本段事故：冷却被"通用"那条吃掉 ⇒ 手机收到的邮件里**一个链接都没有**（16:07）

现场：lzt 手机上收到的邮件写着「cyx 掉线了，需要扫码」，**正文里没有 URL**。
根因是当时告警函数是 `alertNeedScan(why, tail)`，而 `tail` 的**默认值**是
「需人工扫码（手机 QQ 用 cyx 3981196346 确认…）」—— **一个地址都不含**；
只有两处"专用"告警（被顶号 / 卡死兜底）才把带 URL 的 `scanHint(qr)` 当第二个参数传进去。
16:07 先喊的正是那条**通用**的（`loginTroubleReason(login, scanQrWait())`，从不传 tail）
⇒ 走了默认文案，**而它顺手把 30 分钟冷却用掉了** ⇒ 紧随其后那条**带着** URL 的专用告警被静默吞掉。
（16:08:57 那条"会话已被顶号作废"就是被吞掉的那条 —— health.log 里它写着 `扫码页 http://127.0.0.1:3099`，
但那是**桌面/健康日志**的文案，不是邮件正文。）

⚠️ **症状之所以隐蔽，是因为日志与邮件是两份文案**：run log 那行 🔴 读着完全正常，
而它**不是**发出去的那句话 —— 少个 URL 从日志上根本看不出来。实证（`logs/watch-run.out.log`）：

```
38:[mail] 已发出：[cyx] cyx 掉线了，需要扫码
39:[qr] 扫码页已就绪 http://127.0.0.1:3099 + http://100.76.205.5:3099（900×900 重渲染）
```

**邮件（38）排在扫码页（39）之前** ⇒ 那一刻页还没起来，信里不可能有地址。

已收口：`alertNeedScan(why)` **只剩一个参数**，URL 由它自己 `scanHint(startScanPage())` 注入
（"漏给 URL"这个错误在结构上消失），且 **console 打的就是发出去的那一句**（同一份文案 ⇒ 日志即收据）。
守卫 `memory/notify-mail.test.js` 接线⑤ 三条：正文必须含 `scanHint(startScanPage())`、
console 必须打 `${msg}`、**全文件只该有这一处** `scanHint(startScanPage())`。
⚠️ 数调用点时**锚点必须写完整调用表达式**，不能写裸的 `scanHint` —— watch.js 里有一行**注释**
提到了 scanHint，用裸标识符当锚点会让计数恒真（本仓 static-assert-anchor-must-be-code 那条教训）。

### 顺带：恢复回执邮件**已删**（lzt 2026-09-28 定）

「cyx 回来了」是他最不需要的一封 —— cyx 一登回来就会在 QQ 上开口，人从聊天窗口直接知道，
邮件纯属第二条重复的路。恢复这件事只落在**对话日志的注记**上（连同漏话回补），不再占手机。
`notifyRecovered` / `recoveredText` 已从 `notify-mail.js` 整个删除；`downText` 保留，
但它现在的**唯一**消费者是对话日志的断线注记。守卫接线⑥钉的就是"**删掉的功能**不许回来"
（`watch.js` 里不许再出现 `notifyRecovered`，`notify-mail.js` 也不许再导出它）。

### 顺带：本次 16:06 事故的形态（与既有判据对得上，但多一个细节）

`logs/health.log` 实证：**15:22:38 与 15:41:58 LLBot 进程消失过两次**（都被"进程消失自动拉起"
救回、未扫码）；**16:06:57 那天却是 `未知：没有 cyx 的会话文件`** —— 会话文件**当场不见了**；
16:07:57 判「协议层登不上：12 次重试未成功 · `[Kick] code=0`」；16:08:57 冻结。
⇒ 这一档**没有会话文件**，「重启免扫码」本就不存在，扫码是唯一出路；冻结（不重启）是对的，
因为重启只会把正在扫的码换掉。当时 `:3099` 页 `verdict=fresh`、`canRequeue=true`（按钮可用）。

---

## 2026-09-28 ★ 扫码页「不出码」：递出去的 `<script>` 本身是坏代码（模板字面量把 `\n` 变成真换行）

现场（lzt）：`http://100.76.205.5:3099不出码`。页面停在「连接中…」，二维码位置是个**裂图**。
`curl` 那侧**全是绿的**：`/state` 200 且 `verdict=fresh`、`/qr.png` 200 + 6719 字节、
Pillow 验过是**真 QR**（900×900、2 色、`dark_frac=0.3805`、四角有定位图案）——
**"HTTP 200 + 正确的 PNG 字节" 与 "页面能用" 是两件事，只有真浏览器能看见脚本层。**

### 根因

`qr-serve.js` 的页面是**模板字面量**拼出来的，而里面「清死会话」那个 `confirm()` 的文案是
**单引号字符串、里面写了 `\n`**：

```js
const sure=confirm('清死会话 + 重出码\n\n'   // ← 源码里是这样，但它在模板字面量内部
```

模板字面量求值时 `\n` **当场变成真换行** ⇒ 递到浏览器的页面里是一个**跨行的单引号字符串字面量**
⇒ `SyntaxError: Invalid or unexpected token` ⇒ **整段 `<script>` 一行都不执行**：
既不轮询 `/state`（所以永远停在初始文案「连接中…」），也不给 `<img>` 赋 `src`
（无 src 的 img 就渲染成裂图 + alt 文字，看着像"没出码"）。
**PC 上同样是坏的** —— 不是手机/网络问题。手机到 `:3099` 的 TCP 实测通（netstat 里看得见
`100.120.77.48 → 100.76.205.5:3099`），防火墙规则也正确（`RemoteAddress=100.64.0.0/10`）。

### 为什么守卫全绿（真正该记的一条）

`qr-serve.test.js` 当时有 B③/B③'/B③''/E②' 一大票断言，**全部在查"源码里的字符串"**：
`page.includes('127.0.0.1')`、正则匹配 viewport、把源码里的 `verdictText` 抽出来真跑……
没有一条**把递出去的页面当代码编译/执行一遍**。
⇒ 源码里的 `\n` 与浏览器看到的换行，是**两个不同的东西**，而测试全站在前一边。

**已补 B③'''**：从**真服务**取回的 HTML 里抽出 `<script>`，用 `vm.Script` **真编译一次**。
（先 `node --check` 定位到第 28 行 `const sure=confirm('清死会话 + 重出码` —— 一行就认出来了。）
变异验证过不是摆设：把 `\\n` 改回 `\n` 重跑 ⇒ **恰好 1 项不符预期，只有 B③''' 红**。

### 诊断手法（可复用）

决定性工具不是 curl，是**真无头浏览器**：Playwright 打 `:3099`，把
`pageerror` / `requestfailed` / 每条 response 的状态打出来 —— 一眼就是
`PAGEERROR Invalid or unexpected token` + `IMG: {"src":"","w":0,"h":0}`。
`curl` 只能证明"服务器肯给"，只有浏览器能证明"这段 JS 跑得起来"。
⚠️ 用无头浏览器量手机版式时**必须开 `isMobile`（如 `devices['Pixel 7']`）**：
桌面模式**不认 `<meta viewport>`**，页面会按 ~980px 排版再被 412px 的视口裁掉 ——
我第一张截图右侧文字全被切了，那是**无头假象**，不是页面 bug（真机复测：文档宽 412 = 视口 412，无溢出）。

### 部署这段时踩的 PowerShell 三连（两个是本仓老坑复发）

1. **函数返回单元素集合会被 PowerShell 拆包** ⇒ `$t = Watchers` 拿到的不是数组，
   `.Count` 是 `$null` ⇒ `if ($t.Count -gt 0)` **恒假** ⇒ 整段"先优雅停机再拉起"被**静默跳过**。
   我因此**没有停掉旧 watch 就去拉新的**，还顺手把它的 `memory/watch.pid` 删了。
   解法：调用处用 `@(...)` 兜住（`$t = @(Watchers)`）。**"沉默地什么都没做"再次是最贵的形状。**
2. **`Start-Process -ArgumentList` 不替带空格的路径加引号**（老坑复发，`gitbash-cmd-start-quoting`）：
   `D:\Claude code\...\watch.js` 被拆成两个参数 ⇒ node 去 `require 'D:\Claude'` ⇒ `MODULE_NOT_FOUND`。
   解法：**自己把双引号拼进参数串**：`'--use-system-ca "' + $script + '"'`。
3. **`.ps1` 必须 UTF-8 BOM**（老坑复发，`bat-crlf-lf-gotcha`）：Write 工具写的是无 BOM UTF-8，
   PS 5.1 按 GBK 读 ⇒ 中文串把脚本**解析崩掉**（`TerminatorExpectedAtEndOfString`）。

**代价（诚实记一笔）**：`Start-Process -RedirectStandardOutput` 是**截断**写，
我把 `logs/watch-run.out.log` 里 16:07 那两行 `[mail]`/`[qr]` 证据**洗掉了**（先 copy 归档的语句
inside 被跳过的那段里，没跑）。原文已抄进本文件上面 16:07 事故那节，但**原始文件没了**。

### 结构性后果：页面类修复**必然**要求重启 watch

页面住在 watch 进程里（`startScanPage()` → `startQrServe`），**改文件对正在跑的进程无效** ——
所以"修好页面"这个动作本身就意味着**先短暂夺走扫码页**。
这次能无缝接上，靠的是两件事（都不是巧合）：
- `LOGIN_ALERT_COOLDOWN` 是**内存态**，重启即归零 ⇒ 新 watch 第一轮健康检查就重新喊人、页面立刻回来；
- 新 watch 起手就判出「会话已被顶号作废（`-10003` 217 条）→ **冻结自动重启**」⇒
  它**不会**在 lzt 扫码期间把码换掉（这正是冻结存在的理由）。

**④ 的现场结论**：重启后第一轮健康检查就是 `red` 而 `lastLoginState===null`
⇒ 走的是 `else if (wasGreen || firstLook)` 那支 ⇒ `outageSeen=true, downSince=0`（起点不可知）。
⇒ **不是** `firstLook` 那支（那支要求**起来时就是绿的**）。
所以"重启即完成 ④ 的端到端测试"这句话**是错的**：真正的触发点是**红→绿那一刻**（人扫完码登回来），
那时 `ms=null` ⇒ 注记会诚实地写"起点没看到"，并顺带回补漏话。

---

## 2026-09-28 ★ ③ 的补投（③'）：让 cyx **当场**知道自己断过（lzt 定「≥3 分钟就提」）

> ⚠️ **本节描述的功能已于 2026-10-02 由 lzt 叫停并整个拆除**（「把这个断线回复也删了」）——
> `outageNoteReplay()` / `outageTail()` / `OUTAGE_NOTABLE_MS` 在代码里都已不存在。
> 但本节有**一条仍然长期有效**的发现，拆功能**没有**推翻它，别把它一起丢掉：
> **被 resume 的 session 不重读 L2 常驻** ⇒ 写进对话日志的东西**到不了当场醒着的 cyx**，
> 只有经 `/replay` 投进 session 才到得了。④ 的整条设计（B 步）就建在它上面。
> 拆除始末见文末 `## 2026-10-02 ★ 拆掉 ③/③'（断线注记 + 补投）`。

### 现场：③ 的日志注记**到不了** cyx（16:38 干净对照）

16:01 回到线上时 cyx 说了「刚才是真的掉了一会儿」—— 我一度以为那是 ③ 的注记生效了。**不是。**
那次是 **④-B 把漏掉的消息回放进他的 session**（他"看到"的是 lzt 的话，不是注记）。
16:38 才是干净对照：掉线窗口里**一条没漏**（⇒ ④ 什么都不做），他 16:38 的回复**一个字都没提掉线**。

两条独立证据：
- `C:\Users\ko'i\.cc-connect\sessions\cyx-chat_b2fc2b4d.json` 16:01→16:38 **只涨 599 字节** —— 一个回合的量。
  重读 L2 常驻是**几十 KB 级**的涨法（memory-now/persona/environment/lzt-persona/lang-habits + 日志末尾 200 行）。
- `C:\Users\ko'i\.cc-connect\config.toml` 的 `reset_on_idle_mins = 360` ⇒ 几小时内的掉线都落在
  **同一个被 resume 的 session** 上，而 L2 常驻**只在会话启动时读一次**。

⇒ **回放能到他那，日志注记到不了。** ③ 只剩"日志里留着真相"（下次新会话才读到）；要让他当场提，
必须走 ④ 的同一条管道投进去。

### 做法：一个投递调用点、两条分支共用

`watch.js` 的 `recoverMissed` 现在**只有一个 `await postReplay(...)`**：
- 漏了话 ⇒ 走 ④ 原有的 `buildReplayText`（合并一条，含漏话原文）；
- **一条没漏** ⇒ 走新的 `outageNoteReplay(ms, missed, opts)` 投纯注记。

⚠️ **必须是同一个调用点**：filter 的 `pendingReplay` **只有一个槽位**，两个分支各投一条 = 前一条被挤掉。

⚠️ **它填在 lzt 的消息槽里，所以必须自带「（系统：…）」框**。`:3003/replay` 走
`filter.js buildUserMessage()`，造出来的是一条 **`user_id = lzt` 的入站消息** —— 不写框就是
**拿系统的话冒充 lzt 的话**（红线；`**系统**` 这个说话人**只对日志成立、对"投递"不成立**）。
守卫里有一条专钉这个前缀。措辞也**只有一份**（`outageTail()`，日志注记与投递共用，
避免那类"两份拷贝只改一份"的漂移）。

### 顺带堵掉的第二个洞：开机噪声

旧闸门 `ms === null || ms >= OUTAGE_NOTABLE_MS` 在**每次开机**都为真
（`firstLook` + `booting` ⇒ `outageSeen=true, downSince=0` ⇒ `ms=null` ⇒ 照提）。
日志注记时代这行错判**看不见**；一旦它开始**投真消息**，就变成**每次 watch 启动** cyx 都要
开口说一句"我断线了"。修法：起点不可知时**不弃权、也不声称知道**，改用**下界**
`llbotBootAgeMs()`（LLBot 最新日志文件的 birthtime = 进程起点；取不到退 `WATCH_STARTED_AT`）：

```js
const gateMs = ms !== null ? ms : llbotBootAgeMs();
const notable = gateMs >= OUTAGE_NOTABLE_MS;
```

直觉：**正常开机**（watch 与 LLBot 一起起来）下界 ≈ 50–70 秒 ⇒ 不够格 ✓；
**"watch 死在掉线窗口里、人扫码才把它拉起来"** 那档下界是几十分钟 ⇒ 够格 ✓。

⚠️ **下界只用来判闸门，绝不写进注记**（把下限说成实测 = 假精确）—— 传给 `recoverMissed` 的仍是
可能为 `null` 的 `ms`，注记照旧诚实地说"起点 watch 没看到，所以报不出多久"。

### 验证（诚实分层）

- **单测**：`memory/watch-outage-note.test.js` **28 项全绿**（⚠️ 该文件 2026-10-02 退役，改写成
  `memory/watch-missed-recall.test.js` 17 项；**"28 项全绿"是当时的数字，按本节规矩不改**）。全部抽**真函数体**进 `new Function`
  沙箱（`bodyOf()`）、**不测副本**；连 `recoverMissed` 本身也**真跑**（只桩掉网络与水位线）。
- **变异 6/6 都有反应**（副本目录里做，绝不动线上文件）：投递删掉→2 红 / 闸门改回旧式→3 红 /
  去掉「系统」框→2 红 / 文案抄第二份→1 红 / `missed=null` 退化成 `[]`→2 红 / 一次恢复投两条→3 红；
  复原后 `fail 0` 对照。
- **全库**：**31 个测试文件全绿**（`memory/` + `proxy/` + `tools/`，逐文件跑、按**退出码**判，不 grep 成功串）。
- ⚠️ **写这段时"红→绿投一条"那一刻还没被跑到**（部署完 watch 还冻结着等扫码）——
  下一节就是它当晚被真跑到的记录。**别把"测试绿了"说成"线上验过了"**（这次两者只差 ~5 分钟）。

### ✅ 线上已验（就在部署当晚 20:19，全链路一次过）

部署完 watch 还冻着等扫码，20:18:53 **lzt 扫码登回** —— 于是这一档当天就被真跑到了：

```
[watch] LLBot 登录态 red → green: 已登录（qq-session-3981196346.json）
[watch] 健康状态变化: 全部正常
[watch] 断线注记已投给 cyx（这期间没漏话）→ {"status":"delivered"}
```

`{"status":"delivered"}` = filter `:3003` 收下并交给了 cc-connect。**关键对照：这次是"一条没漏"那一档**
（`grep -c "漏话回收：拉服务端历史失败"` = 0，即拉历史成功、`missed` 真的是 `[]`）——
**正是 ③ 时代什么都不做、cyx 永远不知情的那一格。**

**下游证据（这才算真的到了）**：
- 对话日志落的是注记原文：`[2026-09-28 20:19] **系统**: cyx 掉线了一段（起点 watch 没看到，所以报不出多久），刚刚才登回来。…`
  —— 注意它**诚实地不知道时长**（下界只用于判闸门，没被当成长度写出来）✓
- **cyx 当场就开口了**：`[2026-09-28 20:19] **cyx**: 先说一句 —— 我刚才断了会儿线，才刚回来。断了多久我这边没记上，反正有一阵。`
- 而且**真发到了 QQ**：LLBot 日志 20:19:06 `send_private_msg user_id:2677900455`，正文逐字相同 ⇒
  lzt 手机上确实收到了这条。措辞也守住了红线（他说"我断了会儿线"，没说过"你没看到"之类）✓

**顺带验证了防开机噪声那条闸门**：20:20:44 我因为改日志文案又重启了一次 watch，这次**起来就是绿的**
⇒ 那一轮 `断线注记已投给`/`漏话回放` 出现次数 = **0**。若闸门还是旧写法（`ms===null` 就算够格），
这第二次重启就会让 cyx **平白再说一句"我刚断了"** —— 这就是它要防的那件事。

### 部署（把上一版丢证据的坑补上了）

`.scratch/restart-watch-graceful.ps1`（新收口的一版，把四次踩坑都编码进注释：`@()` 兜住拆包、
自己把双引号拼进参数串、**启动前先归档**、UTF-8 BOM）。本次现场：

- 归档 `logs/watch-run.out.20260928-2013.log`（137 KB，**截断前**存的）✓
- 新 watch PID **53792**，起于 20:14:00（`watch.js` mtime **20:09:48** ⇒ 晚于它 ⇒ 读的一定是新代码）
- 冻结守住了：LLBot PID **50920 没被碰**（起于 20:09:35）；`[Kick] 16:06:39` 由**深挖 30 份**判出
  ⇒ 冻结 + 不弹通用气泡；`:3099` 页在冻结判出后自动回来 ✓
- ① 邮件照发：`[mail] 已发出：[cyx] cyx 掉线了，需要扫码`
- **第二次重启（20:20:44，PID 11428）**：只为部署日志文案那处订正（见下）。归档
  `logs/watch-run.out.20260928-2020.log`；这次起来就是绿的 ⇒ 顺带验证了防开机噪声那条闸门。
  ✅ **脚本也顺手修瘦了**：删掉启动后那段 `Get-NetTCPConnection` + 第二次 WMI 查询 —— 第一次重启时
  它们（内存吃紧下）卡到分钟级，把整个脚本的汇报段挂住，我不得不 `TaskStop`（好在启动已经跑完）；
  核对改到 bash 侧（`tasklist`/`netstat`/`tail` 都轻）。第二次 `rc=0` 干净跑完。

### 一处自查出来的漏（同一句话的**第二个出口**）

③' 的**消息**文案会区分「真的没漏」与「拉失败不知道」（`outageTail(null)` ⇒ 让他自己问），
但我**写日志那行时漏了同样的区分**：拉历史失败走的是**同一个分支**，日志里却写死「（这期间没漏话）」
⇒ **在日志里把未知写成了已知**。已修（`missed === null` ⇒ 日志写 `⚠️ 拉历史失败：漏没漏不知道`），
补了断言 + 变异验证（把日志行改回写死的「这期间没漏话」⇒ **恰好 1 项红**，只有那一条）。
套用本仓老话：**"同一句话在日志里也是断言"** —— 改文案时两个出口要一起看。

### 我自己的两个验证陷阱（同一天各踩一次）

1. **BRE 里 `?` 是量词**：核对"闸门真的写进文件了吗"时我 `grep "const gateMs = ms !== null ? llbotBootAgeMs();"`
   —— **扑空**，差点得出"没写进去"的错误结论。真因是 ` ?` 表示"空格可有可无"。
   **核对源码用 `grep -F`**（或 `-E` 并把 `?` 转义），别把正则元字符当字面量。
2. **按命令行匹配进程时，查询自身也会命中**：`Get-CimInstance Win32_Process | Where CommandLine -like '*watch.js*'`
   返回了 **5 个** PID，其中 4 个是**我自己这条 PowerShell 查询**（命令行里就含 `*watch.js*` 这个模式串），
   而且"起于同一秒"看着像进程泄漏。⇒ **必须并上 `-Filter "Name='node.exe'"`** 判活才准。
   （同族：本仓那条"守卫别用裸 grep 判 `quarantineSession`"的自指陷阱 —— **判据要能排除自己**。）

## 2026-09-28 ★ 体验收口总账（①→②→⑤→③→③'→④ 结项）

> ⚠️ **读这张表之前先看这条**（2026-10-02 加，**没有改动表里任何数字** —— 本节自己的规矩：
> 快照不许改，新变化另起一节）：表里的 **①（手机邮件通道）②（随手救）③ ③'** 四项**已于 2026-10-02 拆除**。
> ① 见文末 `## 2026-10-02 ★ 取消手机邮件通道`；③/③' 见 `## 2026-10-02 ★ 拆掉 ③/③'`；
> ② 见 `## 2026-10-02 ★ 拆掉 ②` —— ⚠️ **② 的拆法跟前三项不是一回事**：①③③' 是**拆功能**（代码删掉），
> ② 是**收窄暴露面**（扫码页整条留着，按钮/阈值/口令一样没动，只是**不再绑 Tailscale**、
> 不再把地址递到手机）。**⑤④ 两项照常有效**。表里 ②③③' 那几行的"线上证据"是**历史事实**
> （当时确实发生过），留着是为了记账，不代表现在还是那个状态。

lzt 定的收口范围：**A** ④ 拉历史加退避重试（本轮新增，见第二节）、**B** `.scratch` 清理（第三节）、
**C** 本文这张表。**①-⑤ 各自"做完了没有、凭什么说做完了"，看的就是这一节的表 —— 但它是当天的快照，不是活状态**（口径与规矩见下面那三行）。

> **这一节怎么读**（三行，免得把快照当活状态）：
> ① 它是 **2026-09-28 收口当天的一张快照**，不是活状态 —— 表里的每个「截至 / 0 次」只对写作时刻
>    （2026-09-28 20:39）成立。**下次收口请另起一节，别来改这里的数字**：改了就把旧账和新账糊在一起，
>    而账唯一的价值就是"哪天做的、当时凭什么"。（这条规矩本身也是 2026-09-28 补的 ——
>    初稿写的是"以后只看这一节"，那是给一张会过期的快照发永久授权。）
> ② **表（一）** = 当天 6 项的账；**二** = 本节唯一一条**长期有效**的坑（④ 的 `retcode=1200` 竞态，
>    以后动 ④ 先读它）；**三 / 四 / 五** = 当天的处置与部署现场（`.scratch` 清账 / 明确不做 / 重启实录）。
> ③ 长期有效的坑**不以"总账"的形式存在**，本节只**指**不**抄**：③ 到不了 resume 会话那条在
>    `## 2026-09-28 ★ ③ 的补投（③'）`，扫码页"不常驻"在 `memory/qr-serve.js` 文件头。

### 一、总账

| 项 | 是什么 | 住在哪 | 线上证据（真事故，不是单测） | 残余 |
|---|---|---|---|---|
| ① 早知道 | 判红时**桌面气泡 + 手机邮件一起发**（恢复**不**发信） | `memory/notify-mail.js` + `watch.js alertHuman()` | 2026-09-28 `[mail] 已发出：[cyx] cyx 掉线了，需要扫码`（**两次**：`watch-run.out.20260928-2013.log:21` 与 `…-2020.log:19`，各自与 `health.log` 的 16:27:47 / 20:14:00 红线同刻） | 邮件通道只在**这一档**（需扫码）真发过（截至 2026-09-28 收口）；恢复档**不发信**（实测 `[mail]` 只在判红时出现）；SMTP 抖动没试过 |
| ② 随手救 | 判 proven 时**惰性**拉起 `:3099` 扫码页，气泡/邮件里直接给 URL（给手机的是 Tailscale 那条） | `memory/qr-serve.js` | 20:18:53 lzt 用它扫回来；`…-2013.log:14` 有 `[qr] 扫码页已就绪 http://127.0.0.1:3099 + http://100.76.205.5:3099（900×900 重渲染）`（`[qr]` 行在 `…-2013.log:14`，带 `http://100.76.205.5:3099` 那条 Tailscale 地址）。页**不常驻**：只在"真的需要人扫"的时刻起（顶号作废 / 卡死兜底 / 任何"需扫码"提示），**登录成功即 `stopQrServe()` 收摊**，健康时不占端口（2026-09-28 实测 `:3099` 无 LISTEN）。⚠️ **页托在 watch 进程里 ⇒ 扫描期间别停 watch**（本仓明文规矩）；当晚我随后两次重启 watch 时 lzt 已扫完（20:18:53），无影响 | 无 |
| ⑤ 事实 | QQ 服务端**存着**停机期间的离线消息、但**从不**在重连时推 | 结论写进本文；是 ④ 的设计前提 | 4 次受控观测（18s / 2m11s / 3m58s / 4m55s），LLBot 日志里 0 次 `[收-` | 无（事实认定，不是功能） |
| ③ 不白等 | 恢复时往对话日志插一行 `**系统**:` 注记 | `watch.js appendOutageNote()` | 15:23 / 15:42 / 16:35 / 20:19 四次注记落盘 | ⚠️ **它单独到不了 cyx**（被 resume 的会话不重读日志）⇒ 见 ③' |
| ③' 补投 | 同一句注记**经 `/replay` 当场投给他** | `watch.js outageNoteReplay()` + `postReplay()` | **20:19:06** LLBot `send_private_msg user_id:2677900455`，正文与注记同源 | 闸门 ≥3 分钟；短抖动不投（有意的） |
| ④ 不丢话 | 登录后拉服务端历史 → 按水位线判漏 → **回补日志 + 合并回放** | `watch.js recoverMissed()` + `memory/msg-history.js` | ⚠️ **生产路径 0 次成功捞回**（截至 2026-09-28 收口；见第二节）；把漏话**真送进** cyx 会话的**只有 15:52 那一次演练**（手跑脚本打 `:3003/replay`）—— ⚠️ **那次的归属是演练脚本**（`.scratch/replay-preamble-test.js`，脚本头写明它的合成文本不进对话日志），**不是生产 ④-B** —— 2026-09-28 收口时查实、并已订正 `memory/watch.js` 里原写"④-B 投的"那条注释。两条独立证据：① `health.log` 里 **15:42:57 与 16:35:47 之间没有任何 `red → green`**（④ 只有两个调用点：green 转折、以及 watch 启动时的 firstLook —— 前者在这个窗口里没有；后者若投了必留注记，见 ②），中间是 16:06:57 起、红到 16:35 人工扫码的那次；② 生产投递**必留注记**，而对话日志在 15:42 与 16:35 之间**一条都没有**。⇒ 机制上两者走的是**同一个 `/replay` 端点**，"回放能到 cyx 的 session、日志注记到不了"这个前提**不受影响** | 拉历史失败⇒重试（本轮已加）；仍失败就诚实降级成"不知道" |

### 二、④ 的"捞回来"这一半在生产上还没成立（本轮翻归档日志翻出来的）

**现场**：`logs/watch-run.out.20260928-2013.log:109`（该文件 = watch 实例 PID 22668 于 **16:27:47** 起、
**20:13** 被归档的那一份）—— 原文：

```
[watch] 漏话回收：拉服务端历史失败（retcode=1200 Direct client not logged in）→ 只写注记，消息到没到交给 cyx 自己问
```

**对时间**：同文件 line 99 是 `16:38:23` 的一次追加、line 110 引到 `16:49:03` 的 sign 报错；
`logs/health.log` 里 `16:40:47 red → 16:41:47 green` ⇒ **这次失败发生在 16:41:5x，紧跟在 `red → green` 之后几秒**。
（这是**全局唯一**一条"拉历史失败"记录 —— 今天所有 `watch-run.out*` 都 grep 过了。）

⇒ **机制**：登录态刚转绿那几秒，OneBot 的协议客户端还没就绪，`get_friend_msg_history` 直接回
`retcode=1200 Direct client not logged in`；而**原代码失败不重试** ⇒ 真在长掉线上撞到它，
lzt 那几条**既不进日志、也不回放**，只剩一句"问问 lzt"。**稳定时它毫无问题**：只读探针（客户端稳定
2 小时后跑）`ok=true`、**1.2s**、50 条，水位线挑出 **0** 条（正确）。

**⚠️ 但这一次失败当时的损失是 0 —— 别把这一条读成"修好了一个真事故"。**
（本轮自查时订正过一次：初稿把"问问 lzt"那句注记**张冠李戴**到 16:35 那次，实际 16:35 那次是**成功**的。
写进文档的断言当场对过账才没留下来 —— 见下。）

- 那是一次**只有 1 分钟**的掉线（16:40:47 → 16:41:47）⇒ `notable = false`；而 `missed` 停留在未知，
  `recoverMissed` 里 `if (!notable && !hasMissed) return;` **直接返回，连注记都没写**
  （对话日志 16:40–17:00 之间**一条都没有**，可以对账）。日志里那行"失败"打印在**闸门之前** ⇒
  **有这行 ≠ 有注记**。（2026-09-28 实测：`memory/watch.js` 的失败 `console.log` 在 line 520，
  闸门在 line 527。）
- 真正危险的是「**长掉线** + 登录后**立刻**拉」这个组合 —— 今天的样本里它**一次都没撞上失败**：
  16:35:47 与 20:19:01 两次恢复的注记都写着 `[]` 那一档「lzt 这段没发过消息」，而那一档
  **只有拉成功才到得了**（拉失败会落到 `null` 档）⇒ 这两次是**真·成功**。
- ⇒ **A 这条重试的诚实定性要再降一档**：它不是"解药"，甚至**今天也没有一次"它救回来的现场"**；
  它是给一个**理论上成立、只在短窗口里露过一次头**的竞态买的保险。**买它的理由**：代价有界
  （≤60s，最坏 ~75s），且失败分支天然安全（未知仍是未知，不会退化成"他没发过消息"），而漏话的代价是
  lzt 白等一整晚；**不买的理由**：这段静默期里 cyx 一个字都不说。
- ⚠️ **15:23 / 15:42 那两条注记不算证据**：它们用的是 `null` 档措辞（"问问 lzt 有没有发过什么"），
  但当时那个 watch 实例的日志**已经没了**（只剩 `watch-run.out.log.prev` / `.prev2` 这两份 15:22–15:23 的
  小尾巴），而且那句措辞本身就是 **③ 时代（④ 之前）的默认话术** ⇒ **分不清是"拉失败"还是"那时 ④ 还没接进去"**。
  **别拿它凑样本。**
- ⚠️ **别据此去换 API** —— 失败不是"历史接口不可用"，是登录后那几秒的**竞态**（稳定时它秒回）。
- 🔜 **如果以后真在长掉线上撞到 1200**：下一步**不是把退避表拉长**，而是把判据从"重试到成功"换成
  "**协议客户端就绪**"的正面信号 —— 今天手里没有这个信号（`retcode=1200` 是唯一可见的事实），
  所以要等真现场再定，别提前发明。

**已修（A）**：

- 新增 `HISTORY_RETRY_DELAYS_MS = [5000, 15000, 40000]` + `fetchHistoryWithRetry()`，`recoverMissed` 改调它。
  上限 60s 是**有意**的（见上"不买的理由"）。
- **顺带收进一个洞**：水位线用的**日志快照原来读在 `recoverMissed` 函数开头** ⇒ 加重试之后那份快照会旧到
  一分钟（重试窗口里落盘的消息不在快照里 ⇒ 被当成"漏了"**重复回补**）。已把这次读移到**拉成功之后**
  （读 → 算 → 判 → 写之间仍无 await，原子性不变）。
- **验证**：本文件对应单测 **31 项**（+3：策略静态钉 / 第 3 次拉到 / 试满就收）；**变异 4 条全红** ——
  M8 循环只跑一次 → **2 红**、M9 退避表改小 → **1 红**、M10 快照读回开头 → **1 红**、
  M11 绕开重试版 → **3 红**；复原后 **0 红**。全库 **31 个测试文件全绿**（逐文件跑、看**退出码**）。

### 三、B：`.scratch` 清理（删 41 / 留 14 + 2 个目录）

- **删了 41 个**：一次性探针、一次性补丁、演练原型（含 ④ 的 `backfill-append.js`、
  `backfill-replay.js`、`dryrun-recover.js`、`replay-preamble-test.js`、`probe-history.js`、`start-watch.ps1`），
  以及演练留下的 `.log` / `.txt` / `.md` 便签（`sign-info.json` 也在其中 —— 它可能含凭据，删掉更干净）。
- **没删 9 个**（**与 lzt 的原清单有出入，理由在此**）：动手前按文件名反查了一遍引用，发现这 9 个
  **被生产代码或文档当"证据来源"引着**，删了那些引用就成死链：
  - `probe-budget-ceiling.js` / `probe-thinking-budget.js` → `memory/distill/api.js` 与本文那组
    `max_tokens` 数字（8000 → 32000/48000）的出处
  - `probe-deep-kick.js` → `memory/llbot-login-state.js:75` 直接引了它实测的"293 份 / 29.34MB / 8ms"
  - `probe-deepseek-tls.js` → 卡巴斯基 MITM 那一条的定位探针
  - `mutate-qr.js` + `probe-qr-phone.js` → 扫码页那两条的变异与真跑探针
  - `audit-outbound-gate.js` → 机器文本闸门（402 那条）的审计脚本
  - `qr-server.js` → 三处（`qr-serve.js` / `watch.js` / 本文）引它作"转正前的临时版"；
    它同时是个**陷阱**（本文明确写着**别用**），留着只为出处
  - `gap-0912-0918.md` → **记忆索引**（`memory-index.json`）引它作条目来源（不是我的临时文件）
- **保留的 5 个功能件**：`restart-watch-graceful.ps1`（现在部署 watch 的**唯一**手段）、
  `qr-now.js`（watch 停着时的扫码兜底）、`quarantine-session.js`（人工清死会话的唯一入口）、
  `cyx-conversation-log.bak-1789833277740.md`（703 KB 真相备份）、`qq-session-*.json.bak-*`（会话备份）。
- **两个目录没动**：`dbq/`（1.3 MB 的 `cyx.db` 副本）与 `gaoshu-a1/`（高数截图）—— 不确定是不是
  lzt 自己的东西，不替人做主。

### 四、明确**不做**的两件（同批结项）

- **"每日噪音降级"作废**：当初提这个待办时的**前提是错的** —— 查了代码，桌面气泡**只有两档**
  （需扫码 / token 失效），都走 `alertHuman()`（气泡 + 邮件）且共享 30 分钟冷却；**distill 一个气泡都不弹**；
  六个进程窗口都是 `start ... /min`。⇒ **没有噪音可降**。剩下唯一"噪音"是 cyx 会在 QQ 里提一句自己刚断过
  —— 那是 ③' 定「≥3 分钟就提」时lzt 本人接受的代价。
- **16:01 那条孤儿 cyx 回复不补 `**系统**` 标记**：它离日志末尾才 **56 行**，**还在 distill(300) / L2(200) 的
  读取窗口里**（所以"出窗即 inert、不必清"那条判据在这儿**不适用**）；但改它 = 重写 L0 原文，而 watch 正在
  append，风险大于收益，且那条读着是连贯的（「我在 —— 刚才是真掉了一会儿」）。成因（`replay-preamble-test.js`
  那句合成文本不进日志）脚本头里本就写明是"演练的已知代价"。

### 五、本轮部署（第三次重启 watch，LLBot 又一次没被碰）

- 旧 watch PID **11428**（20:20:44）优雅退出 → 新 watch PID **41716**（20:39:37）；归档
  `logs/watch-run.out.20260928-2039.log`；`watch.js` mtime **20:36:28**（早于进程启动 ⇒ 读的一定是新代码）✓
- LLBot PID **50920**（起于 20:09:35）重启前后**一字不变** ✓；`:3001` / `:3002` 在听；
  `:3099` **不拉**（没有 proven 判定就不该有）✓
- 起来即绿：`✅ -10003 命中（20:18:33）之后已登录成功（20:18:53）—— 会话已自愈，不重启` ✓；
  **本轮 0 次投递**（防开机噪声那条闸门继续成立）✓
## 2026-09-28 ★ 扫码页「永远不出码」的真凶：LLBot 的 sign 路径依赖 Clash :7897 在跑

**症状**：`:3099` 页面一直 `{"ok":false,"msg":"日志里还没有二维码行","age":-1,"verdict":"unknown"}`；
人在页面上连点「清死会话 + 重出码」（当晚 21:11:11 / 21:14:11 / 21:17:13 三次）**每次都只是把 LLBot
重启到同一个死局** —— 码永远不出来。最后一次成功出码是 **20:18:43**，21:06 之后四次启动全都没有二维码行。

**⚠️ 误导线（这条最坑）**：LLBot 报的是

```
[E] sign [Sign] sign 未初始化 (auth_token 未配?); set data/auth_token.txt or AUTH_TOKEN env.
[W] qq-protocol 获取登录二维码失败 Error: sign failed for wtlogin.trans_emp; see [Sign] log above
```

「auth_token 未配?」把人往 `auth_token.txt` 上引 —— 而那个文件**好端端在**（269 字节，当天 12:31 才换过，
备份 `.bak-20260928-123140` 在）。**那句是 LLBot 自己的猜测，不是事实**。别去动 auth_token。

**真判据（同一条日志里往上翻几行就有）**：

```
[Sign] /api/bu: network error (attempt 1/6), will retry: … client error (Connect): tunnel error: failed to create underlying connection
[Sign/error] [net-diag] source[3]: 由于目标计算机积极拒绝，无法连接。 (os error 10061)
[Sign/warn]  [net-diag] env HTTPS_PROXY=http://127.0.0.1:7897
```

⇒ sign 域名 `api-auth.luckylillia.com` 走 **`:7897`**，而 `:7897` **没人监听** = **Clash Verge 主程序/kernel 没起**。
**服务在跑不等于代理在跑**：`Get-Service` 里 `clash_verge_service` / `FlClashHelperService` 都是 Running，
但 `Get-Process` 里没有 `clash-verge` 与 `verge-mihomo` ⇒ 端口就是不开。（当晚实测：
经 `:7897` 打 sign 返回 `000`；`--noproxy '*'` 直连返回 `405` / 1.3s。**405 = 通了**（该口子不收 GET），
别把 405 当成"也坏了"。）

**为什么专挑这一刻炸（⚠️ 2026-09-28 深夜订正：本节初稿把因果写错了）**：初稿写的是
"sign init 失败**不影响**'有会话可恢复'的登录（20:09 那个实例同样报 `sign 未初始化`，靠会话照样登上并出码）"。
**去读 20:09 那条日志的上下文就站不住** —— 那句 `sign 未初始化` **只持续了 1 秒**：

```
20:09:38 [E] [Sign] sign 未初始化 (auth_token 未配?); set data/auth_token.txt or AUTH_TOKEN env.
20:09:39 [I] direct [SignToken] acquired "" ttl=86400s      ← sign 一秒后就通了
20:09:41 [I] qq-protocol 二维码文件已保存: …\temp\login-qrcode.png
```

⇒ 那次登录**靠的是 sign 通了**，不是"绕过 sign 登上的"。**订正后的判据（影响面比初稿大，别按初稿估）**：
sign 挂着时**连"有会话可恢复"的登录也保不住** —— 21:26:59 那个实例（会话文件好端端在，21:23 刚写过）
照样卡在 `attempting restore` 上，直到被杀都没出现 `Online registered!`；而且 LLBot 会把 sign 失败
**读成会话过期**：

```
21:06:29 [I] qq-protocol Saved session expired, will need QR login: sign failed for trpc.msg.register_proxy.RegisterProxy.SsoInfoSync
```

**这是第三种误导线**（第一种 `auth_token 未配?`、第二种把 405 当"也坏了"，见上）：
`Saved session expired` 会让人以为"会话废了，该去扫码"，真凶还是 `:7897`。⇒ **`:7897` 一死，
cyx 是整条离线**（不是初稿写的"只是没法重新扫码"），所以它值得一个探针（见下节待定项）。
⚠️ 连带：Clash 这次是**白天就有前科**的 —— 16:50 那批日志里同样的 `/api/bu` 是
`client error (Connect): tls handshake eof`（代理活着但上游 TLS 打不通），21:14 才是 `10061`（代理死了）。

**❗ 致命细节：sign init 失败后 LLBot 不再重试**。Clash 起来之后，**已经在跑的那个实例不会自愈** ——
实测把它晾 40 秒，`/state` 仍 `ok:false`，日志只反复 `sign 未初始化` + 重试登录，**不再打 /api/bu**。
⇒ **修完 Clash 必须重启 LLBot 才生效**（这条决定了修复顺序，别只起 Clash 就等着）。

**修法（当晚 21:19→21:21 实测走通）**：
1. 起 Clash Verge 主程序 `"C:\Program Files\Clash Verge\clash-verge.exe"`（**不是**去点服务重装）；
   确认 `verge-mihomo` 在 `127.0.0.1:7897` LISTENING；
2. 重启 LLBot，**带上生产那套代理环境**（`HTTPS_PROXY=http://127.0.0.1:7897` 等四个）——
   ⚠️ 别"顺手"让它直连：本仓 09-19/09-27 已经证伪过那条路（6 次里 3 次超时），
   sign 走 **Clash 分流规则**是**有意**的设计（见 `memory/watch.js` spawn LLBot 处的注释）；
3. 之后日志立刻是 `[Sign] auth_token 校验通过, 开始登录流程` → `二维码文件已保存`（21:21:24），
   页面 `{"ok":true,"age":16,"verdict":"fresh","hiRes":true}`，图 **900×900 / 6439 字节**。

**★ 测试陷阱**：`memory/qr-serve.test.js` 的 **B⑤（尺寸 900×900 不是退回的 147×147 原图）读的是线上
LLBot 日志里最新的二维码行** ⇒ **这类故障期间它会跟着变红**，看着像二维码渲染回归，其实是"日志里没码"
（页面退回盘上那张 20:18 的旧原图）。当晚修好即自绿（退出码 0）。⇒ **B⑤ 红了先看 `/state` 的 ok/msg，
别先查渲染**。

## 2026-09-28 ★ 收尾：watch 优雅重启 + Clash 二次消失后的恢复（顺序错了会自己造出一段离线）

**本节是 21:19→21:30 的收尾实录**；上一节（"永远不出码"）只写到"修法走通"为止。

### watch 优雅重启：注释落盘成功，但它**自己造出了一段离线**（诚实记录）

- 用 `.scratch/restart-watch-graceful.ps1` 把 watch 41716 优雅换新（写 `shutdown.flag` → 它自己退 →
  Start-Process 拉起 → 校验）⇒ 新 **PID 39692**（21:26:53）；`watch.js` mtime **21:15:25 早于**进程启动
  ⇒ **"盘上 = 跑着"恢复对账** ✓。脚本还专门断言那一刻的 LLBot 一字不变（冻结态不碰它）。
- **但**：新 watch 起跑后**第一次 `scan()`** 读到 LLBot 日志尾巴上 **21:26:34** 的
  `/api/sign/compute: network error after 5 retries` ⇒ 判"sign 过期" ⇒ `restartLLBot()` 杀掉了当时
  **已登录、健康**的 40840，换来 35080；而那一刻 `:7897` 又是死的（见下）⇒ 35080 恢复不了会话
  ⇒ **`:3001` 断线 21:26:57 → 21:28:46，约 110 秒**。查对话日志：该窗口 lzt 一条消息都没发，
  **损失 0**；但这离线是**我自己**造的，记在案。
- ⇒ **重启顺序规则（新，务必照做）**：**`Clash(:7897) → LLBot → watch`，watch 永远最后**。
  watch 的首扫会处置它读到的日志尾部状态，而它处置 LLBot 的手段是"杀掉重起" ——
  sign 通路死着的时候，那个"重起"就是**把一个健康的 cyx 换成一个起不来的 cyx**。

### Clash Verge 是**干净退出**的（不是崩溃），而自启**只在登录时触发一次**

```
[2026-09-28 21:05:18.980] INFO [System] 资源清理完成，退出代码: 0
[2026-09-28 21:05:18.983] INFO [System] Application exited     ← 第一次退出 = 今晚整场故障的起点
[2026-09-28 21:26:10.981] INFO [System] Application exited     ← 第二次（就在 watch 重启前 43 秒）
```

- 两次都是**正常退出**（走完清理、退出码 0）⇒ 是明确的退出动作（关窗/托盘退出），**不是崩溃**。
  别去查驱动/内存/升级，该问的是"谁退的"（当时人在机器前）。
- `verge.yaml` 实况：`enable_auto_launch: true`、`enable_silent_start: true`、`verge_mixed_port: 7897`。
  ⚠️ **订正本仓先前的一个推断**：我因为"HKCU Run 里没有 Clash 条目"就写过"没配开机自启"——**错的**
  （新版 Clash Verge 用**计划任务**实现自启，不写 HKCU Run）。自启**是开着的**，但**只在登录时触发一次**：
  21:05 退出之后到 21:28 无人拉起，`:7897` 就一直死着。⇒ **"中途退出 = 本次会话内它不会自己回来"**。
- 恢复手法（本轮实证）：`([wmiclass]'Win32_Process').Create('C:\Program Files\Clash Verge\clash-verge.exe')`
  —— 父进程是 WmiPrvSE，**不在发起那次工具调用的进程树里**；实测 44836 + 内核 51480，
  **1 秒**后 `:7897` LISTENING（随后 2 分钟复检仍在）。

### healthCheck 的盲区：`:7897` 没有探针

watch 的健康检查只探 `:3001 / :3002 / cc-connect / claude`，**不探 `:7897`** ⇒ `✅ 全部正常` 与
"代理死着"可以并存（21:05–21:26 那半小时正是写照）。后果不是"少一条提示"，而是
**cyx 的重扫码能力在无人察觉中消失**，直到人真需要扫码那一刻才炸。🔜 **待定（未实施）**：
给 watch 加 `:7897` 存活探针（写 health.log 告警，可选自动拉起）——**要不要做，等 lzt 定**。

### 恢复后的实测基线（下次对账照这个比）

- LLBot **48708**（21:28:45 起，带生产代理 env）：`auth_token 校验通过` → `Found saved session … attempting restore`
  → `[SignToken] acquired "" ttl=86400s` → `Online registered!` → `OneBot V11 :3001` ⇒ **6 秒**起来；
  **会话文件仍是 21:23:06** ⇒ **是恢复、不是重扫，lzt 不用再扫** ✓
- `health.log`：`21:28:54 ✅ 全部正常`；filter `/inject/health` = `ccAlive:true, llAlive:true`
- `memory/qr-serve.test.js` **退出码 0**（含"陪跑哨兵：没动过线上会话文件"）✓
- ④-A（`HISTORY_RETRY_DELAYS_MS`）**生产首跑即 3/3 全失败**：`connect ECONNREFUSED 127.0.0.1:3001`
  ×3（5s / 15s / 40s）—— 因为这次 LLBot 起得慢（110s）超过 60s 预算。**正常重启只要 6s，预算绰绰有余**
  ⇒ 与上节定性一致：它是**有界的保险**，不是解药（今晚同样一次都没救回东西）。

## 2026-09-28 ★ 收口 (A)+(B)：sign 通路断着时**不许重启 LLBot** + `:7897` 进健康检查

**上一节那条「🔜 待定（未实施）—— 要不要做，等 lzt 定」现已实施**（当晚 lzt 批「做 (A) + (B)」）。
(C) 懒起 Clash **不做** —— 它要跟人自己的「托盘 → 退出」打架，等于替 lzt 决定他能不能关代理。**lzt 2026-09-28 夜定：「不要动 (C)，就这样」** ⇒ (C) 就此封存、别再提、别顺手做；「把 Clash 加进 `start.bat` 启动序列」同样**没动**（未获采纳），要动得等他重新开口。
前因补一条订正：Clash 那两次消失**不是崩溃**，是 lzt 在托盘点了**退出**（他本人确认，「我忘了」）
⇒ 没有"关窗行为"可设来兜住它，只能让系统自己扛（本轮扛法就是下面两条）。

### (A) 闸门：sign 通路断着 ⇒ **放弃重启，不碰正在跑的实例**

- **位置是有讲究的**：夹在冷却闸门与 `lastSignRestart = Date.now()` **之间**。
  ① 在冷却闸门之后 —— "被判冷却要留痕"那条不变量不受影响；
  ② 在记账**之前** —— 一次**没发生**的重启不该吃掉 15 分钟额度（否则人把 Clash 拉起来之后
  cyx 还要白等最多 15 分钟；这一档的等待不是"等进程自愈"，是纯等一个额度）。
  ⚠️ **第一版就写在了记账之后**，被新守卫的 ② 号当场逮住 —— "写进注释的断言当场跑过"又一次应验。
- **判据现场探**（`signProxyAlive()` = `checkPort(SIGN_PROXY_PORT)`，永不抛、探不到按"不通"处理）：
  宁可这一次什么都不动，也不要因为一次探测异常去杀一个健康的实例。
- **`process-gone` 也拦**：spawn 出来照样登不上（sign init 失败不会自愈），而等 Clash 回来下一轮
  tick 就能拉起来，最多晚 60 秒 —— 少一个登不上的僵尸实例。
- **每轮故障只留一条痕**（`signPathBlockedLogged`，探通即复位）：判定那一刻已经写过 health.log + 气泡，
  之后每分钟再写一行就是刷屏 —— 正是本仓「重启重试每小时 4 遍把真相淹掉」的形态（09-20）。
- **同一份判据只此一处**：`checkPort(SIGN_PROXY_PORT)` 只住在 `signProxyAlive()` 里；spawn LLBot 的
  env 也改成 `SIGN_PROXY_URL`（此前文件内有三处字面量 `7897`，现在是常量派生 —— 只剩
  **start.bat 那一份拷贝**，改这里要顺手看那边）。

### (B) 喊人：`:7897` 进健康检查

- 状态行**每次翻转都写** `health.log`（不节流）；**邮件只在"转不通"时发**（`PROXY_ALERT_COOLDOWN`
  10 分钟节流压抖动）。"转通"不发信 —— cyx 能重登录不是 lzt 需要知道的事（同当晚「他回来了」那封的处置）。
- 文案**不许把"启动 → 通"说成"已恢复"**：那是每次开机的正常态，说成"恢复"等于编一个刚出过的事。
- `manualRequeue` 加了真话闸门：代理死着时**不回**"已开始重启、约 1 分钟后出新码"（那种情况下 (A)
  会放弃重启）—— 否则人就站在扫码页前面等一张永远不会来的码，**与 LLBot 那句
  `Saved session expired` 是同一种罪**（拿一句听着合理的错话把人指错方向）。它读 healthCheck
  每分钟报出的 `lastProxyState` 缓存，**不另探一次**（同一判据两份拷贝必漂移，09-20 的 OK_RE 教训）。

### ⚠️ (A) 拦得住什么、拦不住什么（边界写清楚，免得下次高估它）

- **拦得住**：Clash 整个不在（`:7897` 没人听）——那正是 21:26 断 110 秒的形状。
- **拦不住**：**代理在、上游 TLS 打不通**。当晚 **21:30:56** 又来了一次（`tls handshake eof`，与
  16:50 那批同型）：LLBot 照旧写 `Saved session expired, will need QR login: sign failed …`，
  **11 秒后**（21:31:07）`Online registered!` 自愈。这一档端口探针**恒真**，闸门无从判断 ——
  所幸它通常几十秒内自愈，且 `checkSignExpiry` 的 5 分钟窗口 + "最后一条噪声之后已有进展"那条
  自愈子句本就不为它重启。⇒ **别把 (A) 读成"sign 故障都被兜住了"**。

### 部署与验证（照抄给下次对账）

- 29 个测试文件**逐个跑**、退出码全 0（含新增 `memory/watch-sign-proxy-gate.test.js`，28 项）
- **变异检验 5 条全咬**（M1 杀进程挪到探测前 / M2 记账挪到闸门前 / M3 去掉复位 / M4 转通也发信 /
  M5 env 写回字面 URL ⇒ 各自变红），脚本跑完按 sha256 逐字节还原
- 端口判据分辨力实测：`:7897` → true（3ms）/ `:7898`·`:7899`（Clash 关着的两个口）→ false ⇒
  "探到不通"不是恒真/恒假
- 优雅重启 watch **39692 → 41504**（21:48:37；`watch.js` mtime 21:48:25 **早于**进程启动 ⇒ 盘上=跑着 ✓）；
  **LLBot 48708 一字未动** ✓
- `health.log` 新行 `✅ Clash :7897 在听（sign 通路可用）`（**B 的上线实证**）；`✅ LLBot 登录态: 已登录`；
  `✅ auth_token 绑定: allowed_uins = [3981196346]`
- ✅ **新探针不会拖坏健康检查本身**（当晚 21:57:37 实测）：`healthCheck` 体内，探针在偏移 **2706**、而 `心跳 #N` 那行在偏移 **18618**（接近函数尾）⇒ 新 watch 启后第 10 次调用打出了 `心跳 #10 — 正常`（计数器写在探针之后、发心跳在函数尾）⇒ 那一轮**从探针一路跑到尾**，探针不抛也不挂。（⚠）别拿“每 10 次一行的心跳”当全量证据：`healthCheck` 体内**没有 try/catch**，真抛了是未捕获的 async 拒绝。所以这条证的是“跑得通”，**不是**“跑不通会被发现”。）
- 端口：`:7897` 51480 / `:3001` 48708 / `:3002`·`:3003` 31136 LISTENING；`:3099` **不在** ✓；
  无残留 `logs/shutdown.flag`
- 重启**前**专门核过：LLBot 日志里 21:30:56 那条 sign 报错距重启已 **17 分钟** > `SIGN_ERROR_WINDOW_MS`
  (5min) ⇒ 新 watch 首扫**不会**误触发一次重启（否则又是白杀一次，同 21:26）
- ⚠️ **同日 21:53 订正（上面那条「盘上=跑着」已过期，别照抄）**：收尾时顺手删了 (A) 闸门里一段**重复注释**，
  随即又还原（为一句注释去动运行中的部署件不划算）—— 文件**逐字节回到 21:48:25 那一版**，
  但 **mtime 已变成 21:53:29** ⇒ 今后按「watch.js mtime **早于**进程启动」这个代理判"盘上=跑着"的人
  **会遇到假阳性**。实质未变：本次自始至终只碰 `//` 注释行（`node --check` 过、两条守卫仍绿、
  纯 CRLF 2821 行 / 无 BOM），**也不该为一句注释再重启一次 watch**。
- ⚠️ **诚实局限**：**(A) 的"拒绝"那条支线在生产里一次都没跑到过** —— 要跑到它，得正好在代理死着时
  有一次重启待触发，而那个场景既不可复现、也不该为测试去复现（代价是 cyx 真掉线）。它的保障是
  静态钉 + 变异检验 + 判据分辨力实测，**不是**一次现场实证。

## 2026-10-02 ★ 取消手机邮件通道（①「早知道」撤项，lzt 定）

lzt 原话：「把之前做的那个 llbot 挂了就发邮件的那个功能取消了吧」。2026-09-28 建的 ①「早知道」
（见上文那节，保留作历史）**整条撤掉** —— 它唯一的价值是"人不在电脑前也能知道 cyx 掉了"，
而那是 lzt 权衡之后**不要**的东西。

### 删了什么 / 留了什么

- **删**：`memory/notify-mail.js` 的 `sendMail` / `notifyPhone` / `loadConfig` / 配置路径与 mtime 缓存 /
  对 `data/email_config.json` 的读取；`watch.js` 的 `alertHuman()` 从「气泡 + 手机邮件」**回到只有桌面气泡**；
  `package.json` 的 `nodemailer` 依赖 —— 走 `npm uninstall nodemailer --no-audit --no-fund --offline`
  （node_modules 里没了、package-lock 里 0 处引用）。⚠️ **别只手改 package.json**：lock 与 json 不一致
  会让以后的 `npm ci` 直接报错。
- **留 `downText`**（断线时长文案的**唯一**来源）：它服务的是对话日志断线注记与 ④ 的合并回放，与邮件无关。
  ⚠️ **文件故意不改名**（叫 `notify-mail.js` 却只剩它）—— 旧记录与本文档里的指针还指得到它，
  文件头第一行写着"名字是历史，别按名字猜内容"；改名会把这些指针变成悬空引用。
- **留 `alertNeedScan` 的 30 分钟冷却闸门**（现在管的是气泡，防每轮心跳弹一张）**与 `alertHuman`「喊人只走
  一个出口」的结构**（将来再加通道时，"漏掉某一档"不该靠人记得）。
- ⚠️ **顺带删掉一条守卫**：「watch.js 里不许有**裸的** `notifyDesktop`」—— 它防的是"漏掉手机那一路"，
  通道没了这判据就不再干活（本仓规矩：不做工的规则留着只会训练人忽略测试）。`downText` 边界、
  冷却顺序、日志即收据（地址必须在发出去的那句话里）三条都留着。

### 代价（lzt 知情认下 —— 别把它当 bug"修"回去）

人不在电脑前时，顶号/掉线**没有任何东西会通知他**：桌面气泡只有坐在电脑前才看得见
（这正是 09-28 建它的理由，如今由 lzt 本人撤销）。连带 ②「随手救」的 `:3099` 扫码页地址
**不再有人主动递到手机上** —— 地址本身是固定的（`:3099` + Tailscale `100.76.205.5`），
但"递到手机"这一步原先靠邮件，现在只落在 watch 的控制台里（`start.bat` 那个窗口）。
> ⚠️ **同日晚些时候 ② 也拆了**（见 `## 2026-10-02 ★ 拆掉 ②`）：现在连"手机上**直接开**这一页"也做不到
> —— 页面**只绑回环**，Tailscale 那条地址**根本没有进程在听**。⇒ 这两段合起来是同一个代价：
> **人不在电脑前，既收不到通知、也扫不了码**，只能等回到 PC 前。

⚠️ **盘上还剩一条会发信的路径**：LLBot 内置的 `EmailNotification`（配置 `data/email_config.json`，
判据只看它自己的 `enabled`，只认顶号一档）。**2026-10-02 实测 `enabled = false`** —— 它必须继续是 false，
否则顶号时邮箱里照样有信，这条取消就没取消干净。（上文 §`email_config.json` 那则已按新语义改写。）

### 验证

- `node --test memory/notify-mail.test.js` **7 项全绿**；watch 相关子集（`watch-*.test.js` + `notify-mail` +
  `msg-history` + `qr-serve` + `llbot-login-state` + `llbot-process` + `log-once` + `atomic-write` +
  `token-binding` + `session-snapshot`）**119 项全绿**。
- 三条新钉**做过变异检验**（一次性脚本 `.scratch/mutate-mail-pins.js`，跑完即删 —— 留着会让判据出现
  第二份拷贝）：M1 把 `notifyPhone` 加回 `alertHuman` 体内 / M2 把 `notifyPhone` 加回 import 行 /
  M3 让模块重新导出 `sendMail` ⇒ 三个变异体**当场变红**。
  ⚠️ **第一版差点是假绿**：watch.js 是 **CRLF**，用 `\n` 拼的多行锚点一个字都匹配不到、
  `String.replace` **静默不动** ⇒ "变异体"其实等于原文件，读着像"判据失灵"。改 `\r\n` 后全咬住
  （⇒ 今后在本仓拼多行锚点做变异/静态钉，**先确认行尾**；这也是"变异必须当场跑"的又一例）。
- **live 生效**：`.scratch/restart-watch-graceful.ps1` 优雅重启 watch **54236 → 12088**（14:09:57；
  `watch.js` mtime 14:08:03 **早于**进程启动 ⇒ 盘上=跑着 ✓）；**LLBot 14388 一字未动** ✓；
  新进程 stdout 落 `logs/watch-run.out.log`（上一份归档为 `watch-run.out.20261002-1409.log`），
  内含 `✅ Clash :7897 在听` / `✅ -10003 之后已登录成功，不重启` / `✅ auth_token 绑定 bound`，
  **没有任何 `[mail]` 行**；`:3001` 仍在听、`/inject/health` `ccAlive:true, llAlive:true`。
- ⚠️ **诚实局限**："邮件真的不发了吗"**只由**"代码里已经没有发信那一步 + 新进程加载的是新文件"保证 ——
  **没做**"故意制造一次掉线看邮箱"的实证（代价是一次真掉线，不值当）。

## 2026-10-02 ★ 拆掉 ③/③'（断线注记 + 补投）

**起因**：当天 17:24 管道从一次 49 分钟的顶号掉线里恢复，③' 照例投了一条，cyx 在 QQ 上说：

> 说一句 —— 我刚才断了会儿线，才刚回来。
> 你要是趁这会儿发过什么，跟我说一声，我回头补给你。

lzt 看到之后定：「**把这个断线回复也删了**」。追问过一次范围，他选的是「**拆掉这个功能**」——
不是删掉日志里那一行、也不是清理历史注记，而是**把产生它的整条功能从 watch.js 里拆掉**：
以后 cyx 再断线登回来，**不会主动提**，回到 2026-09-28 之前的样子。

### 拆了什么（代码里已经不存在，别照着前文加回来）

| 拆掉的 | 原本在哪 | 作用 |
|---|---|---|
| `outageTail(missed, opts)` | `watch.js` | ③ 的措辞，日志注记与 ③' 的投递共用同一份 |
| `appendOutageNote(downMs, missed, opts)` | `watch.js` | 往对话日志写 `**系统**:` 注记 + 顺带回补漏话（**一次**原子写） |
| `outageNoteReplay(ms, missed, opts)` | `watch.js` | ③' 经 `/replay` 投给 cyx 的那句「（系统：…）」 |
| `OUTAGE_NOTABLE_MS = 3*60*1000` | `watch.js` | "这次断够不够格提一嘴"的闸门（及恢复块里的 `gateMs`/`notable` 两行） |
| `memory/watch-outage-note.test.js` | `memory/` | 29 项守卫 → 退役，改写成 `memory/watch-missed-recall.test.js`（17 项，只留 ④） |

**新增**：`appendMissedEntries(missed)` —— 原来注记与回补**共用一次原子写**（因为 ③ 的注记行也在那份内容里），
注记没了之后回补得自己落一次盘，所以把它单独拆出来。**判据没变**：仍是"按每条被发出来的原始时刻写回"。

### 特意**没**拆的（拆功能 ≠ 拆所有相关代码）

- **④「不丢话」整条照旧**：`recoverMissed` 只去掉 `notable` 参数与注记那一支，水位线、退避重试、
  `firstLook` 那一支、回补 + 合并回放**一个都没动**。`appendMissedEntries` 取代了原来 `appendOutageNote`
  在 ④ 里的位置。
- **`downText` 留在 `notify-mail.js`**：它的另一个消费方（① 的邮件通道）当天早些时候已删，
  但 ④ 的 `buildReplayText` 还要它报"断了多久"。`notify-mail.test.js` 里有条**静态钉**钉着
  `const { downText } = require('./notify-mail');` 这一整行 —— 动 import 会踩到它。
- **`health-check.js` 的 `OUTAGE_NOTE_RE` 留着**：产生方没了，但**已经写下的注记仍在对话日志里**
  （09-28 五条 + 10-02 两条），而 distill 读的是末尾 300 行 ⇒ 它此刻**还在干活**。
  ⚠️ **这条规则有保质期**：等那几行滑出 300 行窗口，它就一条也拦不到了（既没干活也没断言保护）
  ⇒ 那时它和 `watch-missed-recall.test.js` 的「③ 遗物」一节可以一起删。文件头已写明这一点。
- **历史日志一行没清**：lzt 没让清（他选的是"拆功能"，不是"清历史"）。`cyx-conversation-log.md` 里
  09-28 与 10-02 那几条 `**系统**:` 注记**原样留着** —— 它们是 L0 真相。

### 一条**没被推翻**的发现（拆功能时最容易被一并丢掉的东西）

③' 那节里那条机制**仍然成立**，④ 的整条 B 步就建在它上面：

> **被 resume 的 session 不重读 L2 常驻**（`reset_on_idle_mins=360`，几小时内的掉线基本都落这一档）
> ⇒ 写进对话日志的东西**到不了当场醒着的 cyx**，只有经 `/replay` 投进 session 才到得了。

③' 只是这条发现的一个**用法**；用法撤了，发现还在。

### 守卫

- 新 `memory/watch-missed-recall.test.js` **17 项全绿**（④ 的回补/接线/行为 + ③ 遗物剔除 + 反面对照）。
  全部抽**真函数体**进 `new Function` 沙箱真跑（`bodyOf()` 抽取器），**不测副本**；
  连 `recoverMissed` 本身也**真跑**（只桩掉网络与水位线）。⚠️ 它**不 require watch.js**
  （一加载就抢锁 + 起定时器，会把线上 watch 顶掉）。
- 末条是**反面对照**：`outageTail` / `appendOutageNote` / `outageNoteReplay` / `OUTAGE_NOTABLE_MS`
  用**去注释后的代码**判"一个都不许出现"，且 `healthCheck` 函数体里不许再有 `notable`
  ⇒ 谁把它们加回来（或"顺手修一下"）立刻红。
- 全量：`node --test memory/*.test.js` **176 项全绿**；proxy 侧 `sanitize` + `sticker-util` **38 项**、
  `filter.e2e.test.mjs` **1 项**全绿。

### ⚠️ 部署状态：**盘上已改，跑着的还没换**

`watch.js` mtime **17:27:45**，而在跑的 watch 是 **PID 12088（起于 14:09:57）** ⇒ 它加载的是**旧代码**，
**此刻 ③' 仍然会投**。要真生效得优雅重启一次 watch（`.scratch/restart-watch-graceful.ps1`）——
**没有顺手重启**：这次改动不紧急，而重启窗口本身有代价（watch 一起一落之间漏的话要靠 ④ 自己捞，
且当下 LLBot 是健康的、不该为了代码新鲜度去动它）。下次因为别的原因重启时会自然带上。

## 2026-10-02 ★ 拆掉 ②（扫码页不再暴露到 Tailscale）

**起因**：lzt 说「我前几天不是让你做过一次大改动吗，和发邮件那个功能一起做的，把那次做的改动全回滚吧」。
第一次追问范围，他选的是「体验项批次全拆（②+④）」；随即说「**重问我一遍**」—— 重问之后改口：
「**只拆 2，保留 4 和当天的运维加固**」。⇒ 本次范围就是 **② 一项**。

### 为什么不能"整包回滚"（这次最该记住的一条）

那次"大改动"在 git 里**不是一个独立提交**：09-13 → 10-02 的记忆系统加固被压成了**同一个** commit
`81509a2`（"feat(memory): watch/distill 加固批次 + 29 个守卫测试"，55 文件 / +8179 行）。
整包 `git revert` 会把同批里那些**真修复**一起退掉 —— distill 的 `max_tokens`（thinking 吃光预算 ⇒
记忆冻结 8 天）、token-binding 守卫、`atomic-write` 退避重试、llbot 进程真空档拉起、卡死冻结。
⇒ **只能按项拆，不能按提交回滚。**

### 拆了什么

| 拆掉的 | 原本在哪 | 说明 |
|---|---|---|
| `tailscaleIPv4()` | `qr-serve.js` | 按 `100.64.0.0/10` 认 Tailscale 网卡（连带 `require('os')` 一起删了 —— 只剩它用） |
| 返回字段 `urlTailscale` / `phoneUrl` / `phoneIsTailscale` | `qr-serve.js` `qrResult()` | 现在只回 `{ started, url, urls, note, canRequeue }` |
| 页面那行「手机上打开：\<a href=…\>」+ `.warnbox`（"没绑上 Tailscale"提示框） | `qr-serve.js` `pageHtml()` | 页面回到"只在 PC 上看这一屏" |
| `scanHint` 的**第二支** | `watch.js` | 原来按"有没有 Tailscale 地址"分两句，现在只剩一句（在 PC 上打开 + 怎么扫 + 那个按钮） |
| `scripts/open-qr-port.ps1` | `scripts/` | 配套的防火墙脚本，**已删**（规则本身见下面「残余」） |
| `.scratch/probe-qr-phone.js` | `.scratch/` | ② 的探针 —— 它问的是"Tailscale 那张真绑上了吗"，**这个问题本身已不成立** |
| `qr-serve.test.js` 的 A'② 整组 + E②' 的两支断言 | `memory/` | 测的就是上面那些已删的东西 |

**新增 `.scratch/probe-qr-exposure.js`** —— 反向探针，量"**除了回环，一张网卡都没绑**"：0.0.0.0 红线 /
Tailscale 段 / 返回值里那三个字段 / **页面里**那条手机路（光改字段不算，模板得真拆）/ `/state`、`stopQrServe` 收摊。
⚠️ 两个自带的假绿护栏（首跑就踩了第一个）：**① 先查 3099 是否已被占用** —— 自己的 `listen` 悄悄
EADDRINUSE 失败时，探针会把**线上旧 watch** 的监听面当成自己的成绩报出来（首跑那条"还绑着 Tailscale ❌"
其实是旧进程还没换代码）；**② 空监听表不许当喜报** —— "没绑 0.0.0.0 ✅ / 没绑 Tailscale ✅"在空表上**恒真**。
端口可传（`node .scratch/probe-qr-exposure.js 3097`），这样能在不动线上进程的前提下验证这份代码。

### 特意**没**拆的（拆一条路 ≠ 拆整页）

- **④「不丢话」整条**（lzt 明说保留）。
- **当天的运维加固**（lzt 明说保留）：`:7897` 探针 + `restartLLBot` 的代理闸门、`qr-serve` 那个坏 `<script>` 修复。
- **按钮 / 阈值 / 口令 / 双网卡降级那套机制**：`hosts` 参数**留着**（⚠️ 现在它**只是测试的注入点**，
  生产两处调用都不传 ⇒ 实际恒绑一张；`servers` "一个地址一个 server、坏的那张只清自己"的语义没动），
  `REFRESH_S=200` / `STALE_EXTRA_S=160`、`canPress()`、`/requeue` 口令校验**一字未动**。
- **`.scratch/qr-now.js` 这个手动入口**：留着（只把打印收成一行本机地址）。

### 代价（lzt 认下，别当 bug "修"回去）

扫码页**只能在 PC 上打开** ⇒ **人不在电脑前就扫不了**。这条与 ① 的代价是**同一条**：09-28 建 ② 的理由
正是"人不在 PC 前也能扫"，如今 ①（邮件把地址递到手机）和 ②（手机上直接开页面）**一起没了**。
⚠️ 反过来看这也是收益：那页面上挂着的 **QR token 等同登录凭据**，暴露面收窄本身是对的。

### 守卫与验证（2026-10-02 17:4x 实测）

- `memory/qr-serve.test.js` **74 项检查全绿**（含**陪跑哨兵**：跑完线上 `data/` 里 `.dead-` 一个没多）。
- `node --test memory/*.test.js` **176 项全绿**。
- `.scratch/mutate-qr.js` **8 条变异全部如期变红**。其中两条锚点顺手订正 —— M2 的 `' · 平时约 '`、
  M3 的 `const REFRESH_S = 122;` 都已**跟着源码漂了**（页面那句改成"平时两三分钟换一张"、阈值改成 200），
  于是它们长期在报"找不到锚点 ⇒ 这条没被验证"；M8 原本的锚点 `if (qr.urlTailscale) {` 随 ② 消失，
  换成**单支之后还会咬人的错法**：scanHint 把按钮名说错。
- `.scratch/probe-qr-exposure.js 3097` 全 ✅（只绑回环 / 没绑 0.0.0.0 / 没有 Tailscale 段 / 页面无手机那条路 /
  `/state` 无 `phoneIsTailscale` / 收摊干净）。
- 🎯 **顺带抓出一条老断言写错了对象**：`qr-serve.test.js` 的 B③ 原来断言页面含 `127.0.0.1` —— 那个地址是
  **被"手机上打开"那一行捎带印出来的**（没绑 Tailscale 时 `phoneUrl` 退回回环），根本不是它所声称的
  "人话操作指引"的证据。② 一拆它当场红。已改成钉真东西（**怎么扫 + 按钮叫什么**），并补一条**反向**断言
  （页面里不许出现 Tailscale 段地址）—— 正向断言只能证明"有个地址"，证不了"没有第二个"。

### ⚠️ 两件残余

1. **防火墙规则 `cyx-chat-qr-3099` 还在**（删它要管理员）。**它已经不干活了**：没有进程会去听
   `100.76.205.5:3099`（`.scratch/probe-qr-exposure.js` 当场证否）—— 规则只管"能不能进"，
   **没人在听就是进不来**。要清干净：管理员 PowerShell 跑
   `Remove-NetFirewallRule -DisplayName cyx-chat-qr-3099`（⚠️ 别和 `D:\` 字面量写在同一条命令里，本仓护栏会整体拒）。
2. **部署状态：盘上已改，跑着的还没换**（与 ③/③' 那节同一个状态）。**2026-10-02 17:47 实测**：在跑的 watch 是
   **PID 12088（起于 14:09:57）**，`netstat` 里它**同时听着** `127.0.0.1:3099` **与** `100.76.205.5:3099`
   ⇒ **② 此刻仍然活着**（那是它加载的旧代码）。⚠️ 而且当时它正因 **17:37 那次"会话被顶号作废"冻结着等人扫码**
   （页上是 fresh 的码）—— **这种时候更不能顺手重启 watch**：页面托在 watch 进程里，重启 = 把正在等的
   那张码一起带走（本仓明文规矩）。要让它生效，**等一个不欠着扫码的窗口**再优雅重启
   （`.scratch/restart-watch-graceful.ps1`）。
   ⇒ **已于 2026-10-02 18:05 结清，见下一节。**

## 2026-10-02 ★ 给 ④「不丢话」补两个洞（拉失败要能自己再试 + 回放塌了不能没人管）

**起因**：lzt 问「4 有啥用来着，最近有生效吗」。查证结论：④ **跑过很多次，但一次都没捞过东西** ——
不是它坏，是**那些窗口里真的没漏**（只读探针复核：服务端历史里最新一条 lzt 消息就是 **15:18:52**
「嗯嗯，拜拜❤️」，其后的行全是 cyx 自己的，含 17:24:05 那条旧 ③ 注记 ⇒ `pickMissed` 判"没漏"）。
他接着定：「我要保留离线不漏话这个功能，该咋补来配合 4」→ 查出下面两个洞 → 「洞 1 + 洞 2 一起做，
效果是 cyx 能在离线后恢复后能重新看到离线期间我发的消息并恢复，**我不要套话**」。

### 两个洞（同一个形状：漏了以后**没人知道、也不会再试**）

| | 病根 | 后果 |
|---|---|---|
| **洞 1** | `recoverMissed` 只挂在**红→绿**和 **watch 启动**两处；拉历史失败只 `console.log` 一行就完了 | 登录态一直绿着 ⇒ **下一个转绿可能永远不来**，那段窗口再也不会被试。实证：当天 16:31 那次四次全挂（`retcode=1200`），是靠 17:20 **又被顶号**、又造出一次转绿才补上的 —— 那是运气，不是设计 |
| **洞 2** | 两步里 A（补日志）先做、水位线**随即前进**；B（`/replay`）要是没投出去 | 那几条永远停在"日志里有、cyx 没见过"，得等他下次开新会话（由 `reset_on_idle_mins` 决定，可能几小时） |

### 补法：两个内存待办，挂在**健康检查那一轮**上（不新开定时器）

> 不新开定时器是有理由的：本仓已有"`setInterval` 的 async 回调会叠起来跑"的坑，多一个定时器就多一处要防的叠。

- **`scheduleRecallRetry`（洞 1 出口）**：失败 → `health.log` 留痕（`⚠️`）+ 排 `nextAt = now + 10min`；
  `attempt` **从转绿那一次算起**（含它共 3 次）；试满 → `🔴` 留痕 + **喊 ko'i**（桌面气泡）。
- **`deliverReplay`（洞 2 出口）**：**成败只看 filter 的回执**（`postReplay` 永不抛，一切失败都归到字符串里），
  且判据写成**白名单** `/"status":"(delivered|queued)"/` —— `queued`（cc-connect 不在、filter 缓存着，它一回来就投）
  **算交接成功**；其余（`error` / `timeout` / 空回执 / filter 以后新加的状态如 `throttled`）**一律当没投出去**，
  排 60s 后重投。⚠️ 白名单是有意的：这条路上"以为送到了"的代价是那几条**永远没人再管**，宁可多投一次。
- 投不出去时把**原文**（不是计数）并进 `pendingReplayBatch`；下一次连新的带旧的一起投**一条**
  （filter 的 `pendingReplay` 只有**一槽**，分两次投会把前一条挤掉）。
- 三条设计约束（代码注释里写了，守卫钉着）：
  ① 待办**只在内存里、重启就没了 —— 故意的**：watch 重启本来就会走 firstLook 那支、水位线没动过，
     同一个窗口重捞一遍即可；落盘反而多一份要跟水位线对账的状态；
  ② **重试天生幂等**：水位线只在消息**真写进日志**时才前进 ⇒ 续试要么捞到新的、要么什么都不做；
  ③ 续试**不许 `await`**：拉历史最长 ~60s（硬超时 5s + 退避 5/15/40s），健康检查每分钟一轮，await 会把整轮拖住。
     一轮**最多动一件**（先补投回放 ≤5s，再考虑拉历史）。

### 「我不要套话」落到代码上

回放抬头（`msg-history.js` 的 `buildReplayText`）原来写的是「cyx 掉线了一段，刚刚才登回来」——
那正是 ③ 那句套话的**种子**。现在抬头只交代"这几条为什么晚到""方括号里是什么（每条发出来的时刻）"，
并把话**当场问死**：「别解释断线、也别道歉 —— 他要的不是解释，是你的回话。」
（`不用专门回时间，直接看内容回就行` 那句是 09-28 演练压住"回时间"的，仍留着、有断言钉着。）
⇒ **④ 只在真有内容时才对他开口**；失败与放弃那两档喊的是 **ko'i**（health.log + 桌面气泡），
**对 lzt 一个字都不说**。

### 守卫（`memory/watch-missed-recall.test.js` **30 项**；`.scratch/mutate-recall-guards.js` **8 条变异**）

- 新增用例：洞 1 三支（留痕+排续试且 `ms` 一路带着 / 新一轮作废旧排程 / 试满喊人且**不给 lzt 塞话**）、
  洞 2 五支（原文排队 / 重投成功清槽并留 `✅` / **白名单**：5 种坏回执全排队 + 2 种好回执都不排队 /
  合并成一条投 / 连投 3 次放弃喊人）、闸三支（没到点不动 / 到点**真**再拉一次 / 一件欠着时不许动第二件）。
- ⚠️ **变异检验当场照出一条空壳用例**：`★ 洞 1：新一轮作废旧排程` 原来只在**失败**场景下断言 ——
  而失败分支自己会再排一次（覆盖旧的），撤掉"作废那行"根本看不出来（M8 首跑 **pass 30 / fail 0**）。
  已改成拿**成功**那一支证伪：成功分支什么都不排，只有那里能看见那条旧排程。
- ⚠️ **变异脚本自己也吃过一次假绿**：`watch.js` 是 **CRLF**，带 `\n` 的锚点匹配不上；M8 更糟 ——
  `indexOf` 回 -1、切片拼出"原文照旧 + 尾巴重复一遍"的怪文件，而测试抽函数体取的是**头一份**，
  拿到的还是没变异的原文 ⇒ 报"没咬住"的其实是**变异没落地**。已修：锚点统一按 LF 归一化，
  且变异体先过 `vm.Script` 语法检查（写坏了直接判"这条不算数"，不再冒充结论）。
- 全量：`node --test memory/*.test.js` **189 项全绿**（上一节记的是 176，差的 13 就是本批新增）；
  proxy `sanitize`+`sticker-util` **38 项**、`filter.e2e.test.mjs` **1 项**全绿；变异 **8/8 全咬住**。

### ✅ 部署：本次**真的重启了**（顺带把前面两条"盘上已改、跑着的还没换"一起结清）

理由是窗口终于空了：17:52 恢复登录后**一直绿着、也不欠扫码**（而两条残留注记要等的正是这个窗口）。
**2026-10-02 18:05:32** 跑 `.scratch/restart-watch-graceful.ps1`：

| 核对项 | 实测 |
|---|---|
| 旧 watch | **PID 12088（起于 14:09:57）** → `GRACEFUL=OK (exited on its own)`（自己退的，没走到硬杀） |
| **LLBot** | **PID 50920（起于 17:51:10）一字未动**（脚本首尾各印一次，前后相同） |
| 新 watch | **PID 55020**，18:05:47 起；日志 `✅ Clash :7897 在听` / `启动 → green: 已登录` / `auth_token 绑定 启动 → bound` |
| 新代码在跑 | `watch.js` mtime **18:01:26** **早于**进程启动 18:05:47 |
| ② 真拆了 | `netstat` 里**没有任何 3099 监听**（页面只在被触发时才起，且只绑回环） |
| ③' 不再投 | 它在 `CODE` 里已被断言"一个都不许出现" |
| ④ 此刻判什么 | 探针复核 = **没漏**（最新 lzt 消息仍是 15:18:52）⇒ 新日志里安静是**预期**，不是没跑 |

⚠️ **① 记得别把"安静"当"没生效"**：④ 只在**真捞到东西**时才写 `✅`（那行是"最近有没有生效"的唯一凭据），
成功且没漏时**故意不留痕** —— 否则每次 watch 重启都要留一条噪声。要复核它到底跑没跑，用只读探针
`.scratch/probe-lzt-history.js` 重现它的判据。

## 2026-10-02 ★ ④ 补齐第 ③ 件欠账：服务端历史**能翻页**，50 条那层皮揭掉了

**欠账是什么**：上一节收尾时留了一条「已知边界（没做）」—— `HISTORY_COUNT = 50` 是**一页**的量，
被当成了上限；一条长掉线里 lzt 要发超过 50 条，多出来的永远补不回来，cyx 只会看到一句「更早的可能还有没拉到的」。
lzt 定「把欠着的做完吧」⇒ 先探能不能翻页，**能就做**。

### 探针：能翻，而且语义与直觉不同（`.scratch/probe-history-paging.js`）

| 调用 | 结果 |
|---|---|
| 不给 `message_seq` | 最新 3 条（18663 / 18664 / 18665） |
| `message_seq=18663, count=3` | **截至** 18663 的 3 条（18661 / 18662 / 18663）⇒ 窗口整段往回挪 |
| `message_seq=18660, count=3` | 18658 / 18659 / 18660 ✅ |
| `message_id=…` 当游标 | **不翻**（返回的还是最新一页，**且不报错**）——最坏的那种失败：看着像成功 |

⇒ 语义是 **`message_seq=N, count=C` = 取序号 ≤ N 的最近 C 条**，所以往回翻要传「上一页最老那条的 `seq − 1`」。

**「不满一页 = 到底了吗」也当场证过**（`.scratch/probe-tail-shape.js`，手打游标）：
`50 / 50 / 20 / **0**` —— 第 4 页是**真空页**，服务端明确回 0 条。所以短页确实等于到底，
`capped:false` 不是猜的。（这条必须验：短页要是句谎，分页器就会**提前停在半路**，比不翻还坏。）

⚠️ 顺带否掉一个我自己起的疑：服务端历史只够到 **13:37:55**，我一度怀疑那是**服务端保留窗口**。
对着对话日志一查就散了 —— **lzt 今天第一句就是 13:38**「老婆，下午好，我回到老家啦」，服务端盖住了今天的整段。

### 实证：单页真的会漏（不是假想）

今天的对话 = 120 条（含双方），**单页 50 条只够到 14:17:53**，而 lzt 13:38 就开口了
⇒ 旧写法在「一整天被吞掉」这种场景下，**会漏掉 13:38–14:17 那一截**。翻页不是在补一个假想边界。

### 改法（`memory/msg-history.js` + `memory/watch.js`）

- `fetchHistory` 长出 `beforeSeq` 游标（原始列表算，见下）与 `oldestSeq` 出口；
  新增 **`fetchHistoryPaged`**：一页一页往回翻，直到 ① 服务端给不满一页（`exhausted`，到底）
  或 ② 翻到 **`HISTORY_MAX_PAGES = 4`**（= 200 条，`capped`）。**有界是硬要求** —— 登录时的旁路不许一直翻。
- `watch.js` 的 `fetchHistoryWithRetry` 改调分页版；**退避重试套在整把翻页上**，不逐页各退各的
  （重试针对的是"登录刚转绿那几秒 OneBot 还没挂上"这个整体状态，逐页退避会把一次拉取拖成一分钟）。
- 截断判据变成**两个条件同时成立**：`h.capped === true && isTruncated(...)`。
  服务端已经翻到底（`capped:false`）时**不许**再挂「更早的可能还有」—— 对 lzt 说的每一句都得是真的。
- ⚠️ **`oldestSeq` 必须按原始列表算**（新增 `minSeq`）：`normalize` 会丢掉没有正文的消息（纯小黄脸等），
  拿"清洗后最老那条"当游标会**指错**、翻出一页重复的。单测专钉了这一条。
- ⚠️ **中途翻页失败不许把第一页一起丢掉**：第一页（最新 50 条）才是掉线窗口的主体；
  失败就带上 `degraded` 原因返回已有部分，并按 `capped`（不知道够没够到底 ⇒ 保守当没够）。**不许静默降级**。
- ⚠️ 拿不到序号（`oldestSeq` 为 null）**不是"到底了"** —— 不编游标去翻，但要按**不知道**处理（`capped:true`）。
  这一条是**写测试时被逮出来的**：初版把它和"序号到 1"合并成同一支，等于**把未知说成"已拉全"**。

### 守卫

- `memory/msg-history.test.js` **+8 项**（假分页器：不满页就收手 / 满页真往回翻且游标 = 最老 seq − 1 /
  翻到上限收手 / 中途失败保住第一页并带原因 / 首页失败仍 `ok:false` / 拿不到序号不瞎翻 / **游标按原始 seq 算**）。
- `memory/watch-missed-recall.test.js` **+3 项**（翻到上限且没够到水位线 ⇒ 如实说"可能还有" /
  **服务端已翻到底 ⇒ 不许再说"可能还有"** / 中途失败 ⇒ 第一页照样作数且留痕）。
- `.scratch/mutate-recall-guards.js` 扩到 **13 条变异，13/13 全咬住**（新增 M9 游标忘了 −1、M10 中途失败丢第一页、
  M11 拿不到序号当"到底"、M12 上限改成 1 页、M13 watch 只看 isTruncated 不看 capped）。
  ⚠️ 变异脚本本身也升级了：**按文件**变异（不再只改 `watch.js`）、每轮先还原两个文件，
  且两个测试文件一起跑（**一个都别漏 —— 只跑一个文件的话，改另一个文件的变异会假绿**）。
- 全量：`node --test memory/*.test.js` **200 项全绿**（上一节记的 189，差的 11 就是本批新增）；
  proxy **38 项**、`filter.e2e.test.mjs` **1 项**全绿。

### 只读彩排（拿**真模块**打**真服务端**，`.scratch/rehearse-paged-recall.js`）

`ok=true 页数=3 条数=120 exhausted=true capped=false 最老 13:37:55 最新 17:24:05 升序=true 有重复=false`

—— 假分页器的单测过了不算数（那验的是"我以为的协议"），这里验的是**真的协议**：游标真能往回翻，
且合并后**升序、零重复**。

### ✅ 部署：`2026-10-02 18:23:15` 重启 watch

| 核对项 | 实测 |
|---|---|
| 旧 watch | PID **55020**（18:05:47 起） |
| **LLBot** | PID **50920（17:51:10 起）一字未动** |
| **filter / cc-connect** | PID **64172 / 66348 一字未动** |
| 新 watch | PID **51644**，18:23:15 起；`✅ Clash :7897 在听` / `启动 → green` / `auth_token 绑定 启动 → bound` |
| 管道 | `:3003/inject/health` → `ccAlive:true, llAlive:true`；:3001/:3002/:3003 全在 LISTENING |
| ④ 此刻判什么 | 启动那轮 `firstLook` 走了分页拉取、**没漏**（最新 lzt 消息 15:18:52 已在日志里）⇒ 安静是**预期** |

⚠️ 重启脚本的副作用记一笔：`.scratch/restart-watch-graceful.ps1` 用 `Start-Process` 拉起 watch 后，
**PowerShell 主机不退**（子进程占着管道）⇒ 从工具侧看到的是"超时"。**这是表象不是故障** ——
watch 是 `Start-Process` 起的独立进程。处置：**只 `Stop-Process` 那个 PowerShell、绝不带 `/T`**
（`/T` 会沿进程树把 watch 一起带走，而 watch 是整条管道的**监管者**，它死了没人拉它）。

## 2026-10-02 ★ 扫码页 `:3099` 改**常驻**（惰性拉起在最需要它的那一刻恰恰不在）

**现场（2026-10-02 21:48~22:11，真事故）**：LLBot 陷在"死会话恢复循环"里 —— 日志每几十秒一轮
`Found saved session ... attempting restore` → `Saved session expired, will need QR login: retCode=-10003 身份验证失败`，
**它压根不进扫码路、不产生二维码**，`:3001` 一直不开（cyx 离线）。watch 判的是"有歧义"那一档（不是冻结档）⇒
**扫码页没被拉起来**，而页面上那个「清死会话 + 重出码」按钮是这一档**唯一的出路**（死会话在场时 LLBot 把登录循环
整个耗在"恢复它"上，人扫进去的授权没人收 —— 09-28 就是这么卡了一上午）。⇒ 惰性拉起的**判据**没错，
错在**判据的覆盖面**：需要扫码的档位不止冻结那两档。

**改法**：页面由 **watch 常驻** —— `startScanPage()` 在启动段（`loadCheckpoint()` 之后、首轮 `healthCheck()` 之前）就调一次，
`checkShutdownFlag` / SIGINT / SIGTERM 三处收摊。
- 代价（认下的）：**停 watch = 页面一起没**（页面托在 watch 进程里）；那种场景继续用 `.scratch/qr-now.js`（那条路上的按钮是灰的，文案已改）。
- `:3099` 常驻占用 ⇒ `qr-now.js` 在 watch 活着时幂等返回 `started=false note=已在运行`（**别当成失败**去折腾端口）。

**常驻同时引入的两个新风险，各配一道闸**：
1. **假警报**：页面一直挂着之后，"这张码 N 分钟没换、八成卡住了"这个判据在**登着的时候**毫无意义 ⇒ 新增
   `verdictOf(age, loggedIn)` 的 `idle` 档：绿档时顶部换成"✅ 不需要扫码：已登录"，并把那张**上一轮的残码藏起来**
   （摆着会招人真去扫）。⚠️ 登录态**不在这里判** —— qr-serve 只读 watch 递进来的缓存（判据 owner 仍是
   `llbot-login-state.js`；同一判据两份拷贝必漂移，本仓 09-20 的 `OK_RE` 已栽过）。
2. **不可逆的钮一直挂在页面上**：`pressVerdict()` 加闸 —— 只认 `red`/`yellow` 才可点，`green`/`booting`/还没判出来一律**灰**，
   并把"为什么灰"写在按钮旁（`/state.requeueWhy`）。配套不变：控制口令 + 二次确认 + 3 分钟冷却。
   ⚠️ 常驻之后控制口令**不再随登录成功轮换**（页面不再"登录成功就收摊重建"）⇒ **闸门成了主要防线**，别省。

**上线当场就撞上的那一档：登录态缓存有 60 秒窗**。22:11:29 人工按下按钮 → 22:11:36 出新码 → **22:11:42 登录成功**
（`Login successful! ... nick: "绘梨衣"`），而那份缓存由 `healthCheck` **每 60 秒**才写一次 ⇒ 直到 22:12:22 那轮之前，
页面一直挂着"⚠ 现在登不上：LLBot :3001 端口不通"**并且那个不可逆的钮是亮的**。修法：`restartLLBot` 一开头
（两道闸门**之后**、`killLLBotAll()` **之前**）就把缓存置成 `booting` —— `booting` 不算"登不上"（`pressVerdict` 只认 red/yellow）⇒ 立刻灰。
位置有讲究：排在冷却 / sign 代理两道闸门**之后**，因为那两档是"这次重启没发生"，页面上的结论必须原样留着。
⚠️ **仍留一档**：**自发**登录成功（watch 自己 quick-login 回来的）没有这个补丁，最长 60 秒页面还是旧结论；
兜底是页面自己那行"（登录态 N 秒前判的，每 60 秒自动刷一次）"。

**部署实证（真实 PID，都是这台机器上跑出来的）**：

| 时刻 | 事件 |
|---|---|
| 22:08:21 | watch `66932` → **`2548`**（第一次部署常驻代码；日志 `[watch] 📱 扫码页常驻: http://127.0.0.1:3099（ok）`） |
| 22:08:26 | LLBot `9764` → `56516`。⚠️ **重启 watch 会清掉进程内的冻结标志** ⇒ 死会话那一档里，新 watch 首轮就顺带重启了一次 LLBot |
| 22:11:29 | 人工在页面上点「清死会话 + 重出码」（health.log 留痕"人工点了…"，对冻结的人工覆盖） |
| 22:11:32 | LLBot → **`67160`**（死会话已清、无可恢复会话 ⇒ 直走全新扫码，quick-login 无源跳过） |
| 22:11:42 | `Login successful!` + `:3001` 起来 —— **cyx 回来了**（页面几分钟内自己翻绿：`verdict=idle`、按钮灰、码藏起来） |
| 22:15:03 | watch `2548` → **`54680`**（第二次部署 E⑤ 那条补丁）；LLBot `67160` / filter `29496` **一字未动** |
| 22:35:21 | watch `54680` → **`60136`**（第三次部署：/simplify 复查后的版本）；LLBot `67160` / filter `29496` **一字未动**；`/state` 实测 `loginCheckS:60` / `canRequeue:false` / `verdict:idle` / `requeueWhy` 齐 |

**守卫**：`qr-serve.test.js` 的 E①''/E⑤ 与 C⑧ 系列（绿档灰按钮、idle 藏码、重启窗内置 booting）；`.scratch/mutate-qr.js`
**15 条变异全部如期变红**（复查后加到 **16 条**，M16 咬绿档快返，见下）（M12 拿掉"确实登不上"、M13 删掉 idle 档、M14 藏反、M15 把 booting 改成 red，各咬一条）；
全量 `node --test memory/*.test.js` **201 通过 / 0 失败**；`.scratch/probe-qr-exposure.js` 换 `:3097` 跑（**不占线上**），
暴露面仍是回环一条、没注入登录态时 `canRequeue=false`。

**复查（`/simplify`，同日 22:35 前后 —— 改法一个字都没改语义，只把上面这几处收干净）**：
- **判据合一**：`canPress()`（判"能不能按"）与 `requeueWhy()`（把同一棵 if 树**再走一遍**拼出那句人话）原先各持一份 ——
  往树里加一条条件、忘了改另一处，页面就会**给人一个错的原因**，而人正是照它决定按不按那个不可逆的钮。已并成
  `pressVerdict()` 返回 `{ok, why}`、`loginKind()` 只做 state 归类；`qrResult` / `/state` / `/requeue` 的 409 三处出口
  都读**它算出的那一份**（`/state` 每轮只算一次）。守卫改成"老判据函数不许回来"（`defs:1, stale:0`）+ 三处出口的计数。
- **写死的 60 秒换成注入**：`loginCheckS` 由 watch 在 `startScanPage()` 里按 `HEALTH_CHECK_MS/1000` 递进来，页面横幅那句
  "每 N 秒自动刷一次"与"最多等 N 秒"都读它（**同一个常量的第二份拷贝**正是 09-20 `OK_RE` 那种漂移的形状）；不注入时
  （手动起的页面）回落 60，`stopQrServe` 复位成 60。
- **绿档 `/state` 快返**：原先每轮都扫 431 份日志、读 ~1.5MB，只为判一个**已知是 `idle`** 的结论 —— 而页面每 2 秒问一次。
  现在绿档直接返回（`mtime:0` / `ok:false`，这两个可观测痕迹同时是 M16 的锚）；且 `idle` 时不再去取 `/qr.png`
  （那张 900×900 ≈200KB，本来就是要藏起来的那张残码）。
- watch 侧：SIGINT/SIGTERM 两份**逐字重复**的 handler 并成一个 `shutdown()`；`require('./qr-serve')` 头上那句
  "**不常驻**"是我自己写旧的话，已订正 —— 它正是这次要根治的那类"文档指向已经死掉的旧行为"。
- 删掉一条**恒真**的守卫：`/const qr = startScanPage\(\);/` 在 watch.js 里三处都命中 ⇒ 启动段那处就算删掉它照样绿。
  启动段真正的锚点在 `watch-stuck-freeze.test.js`（区间锚：`loadCheckpoint()` → 首轮 `healthCheck()` 之间的
  `lastIndexOf('startScanPage();')`），别在这里再抄一份。
- **复查里提过、判为不改的**（免得下次再"发现"一遍）：绿色横幅不在服务端拼（只在页面拼，分支已修成诚实的）；页面 DOM
  元素不做缓存；`/state` 与 `/qr.png` 的双扫不做 memo（快返之后热路径已经不在那儿了）；`lastLoginState` 与
  `lastLoginInfo` **不合并**（读者不同：前者喂冻结闸门与状态迁移日志，后者只喂页面，合并有改冻结行为的风险）。

**还留着的边界（写在明处，别当成新 bug 重新发现）**：
- 页面文案里的登录态最多旧 60 秒（**除**重启窗那一档已堵）。**自发绿灯那一半 lzt 2026-10-02 定了不补** —— 原话「没必要绿灯，能 quick-login 就用不着这个扫码页面了」：那一档本来就轮不到人按按钮，页面旧 60 秒无关紧要。**别当欠账去"补上"**（要补得新增一条"日志里出现 `Login successful`"的判据，代价大于收益）。
- 死会话循环里 LLBot **不产码**，页面会继续显示**上一轮（哪怕上一个实例）的残码**直到判成 stale —— 红档的主线是那个按钮，码只是搭着显示。
- `:3099` 只绑回环（② 拆除后的既成事实）：**手机打不开**，扫码必须在 PC 上、人得在电脑前。

## 2026-10-03 ★ Clash Verge 重启落进 `7900` 兜底：sign 静默死掉，**全链路"看着是绿的"**

**症状**：lzt 问「为啥 status 显示链路是通的，但 cyx 不回我消息」。查下去管道**真的全是通的** —— filter `:3002` ↔ LLBot `:3001` 双端 ESTABLISHED、`/inject/health` 回 `ccAlive:true, llAlive:true`、watch 每 10 分钟照写「心跳 #N — 正常」、`:3001` 在听。而 lzt 那几条消息（21:16 / 21:18）**cyx 每条都答了**，答复就躺在 LLBot 日志里（21:18:20 `echo '45'`）—— **只是从来没离开本机**。

**根因链（三份日志各写一半，缺一段就看不懂）**：
1. `21:12:40` Clash Verge 重启，**它自己的**日志（`%APPDATA%\io.github.clash-verge-rev.clash-verge-rev\logs\latest.log`）写：
   `[Service] Service is NeedsReinstall, so no managed core can hold mixed proxy port 7897` →
   `[Network] mixed cannot claim 127.0.0.1:7897 over TCP: … (os error 10048)` →
   `[Config] Mixed proxy port 7897 is externally occupied; serving on 7900 for this session only`。
   ⇒ 旧内核还占着 7897，新会话**本次只**在 7900 服务。
2. LLBot 的 sign **硬编码走 `127.0.0.1:7897`**（`start.bat` 与 `watch.js restartLLBot` 两处，09-04 起有意为之）⇒ 那边没人听 ⇒ `[net-diag] tcp connect error, 127.0.0.1:7897, Os { code: 10061, kind: ConnectionRefused }`。
3. `[Sign] Network error (cmd=MessageSvc.PbSendMsg)`（21:17:57 / 21:18:38）⇒ **出站全部卡死**。

⚠️ sign 只管 `MessageSvc.PbSendMsg` 这一类协议发包，**不影响 WS 连接、不影响入站、不影响进程存活** —— 所以上面那些"绿灯"没有一个是假的，它们只是**都不覆盖最后一跳**。记住这句：**status 全绿 ≠ 能发出去**。

**判据（别被误导那句带走）**：LLBot 日志里的 `sign 未初始化（auth_token 未配?）` 会把方向指错（`auth_token.txt` 好端端在），**真判据是同一段里的 `[net-diag] … 127.0.0.1:7897 … 10061`**；而 `NeedsReinstall` / `externally occupied` / `serving on 7900` 这三句**只在 Clash 自己的日志里**，LLBot 侧一个字都看不到。查端口一眼定案：`Get-NetTCPConnection -LocalPort 7897,7900` —— **7897 通 + 7900 在听 = 落进兜底了**。

**修复**：**重启 Clash Verge 主程序**（`Stop-Process -Name clash-verge -Force` → 起 `C:\Program Files\Clash Verge\clash-verge.exe`）。⚠️ 别以为点一下「重新安装服务」就够 —— 本次 21:13:15 确实跑过一次服务级 `Reinstall` 并「服务成功启动核心 (session generation 19)」，但 `21:14:12` watch 探针**仍然不通**；真正把 7897 拿回来的是 **21:21 的整程序重启**（generation 20，起来时服务已版本匹配 →「直接使用」）。⚠️ **generation 19 那次为什么没用没有取证，别把它写成结论。**

**闸门这次全部按设计工作了（正面记录）**：`21:14:12` `🔴 Clash :7897 不通`；`21:18:12` `⛔ 放弃重启 LLBot（sign）：Clash :7897 不通 —— 不杀不拉，让现有实例撑着`（09-28 那道闸门**没有把健康的 cyx 换成起不来的**）；`21:21:12` 翻 `✅ 已恢复` 之后才自动重启 LLBot。

### ⚠️ 新发现：`7897 通` ≠ 上游能出网 —— 探针翻通那一秒重启 LLBot，会把它带进**永久的** sign 死档

这是 09-28 记下的已知边界（「探针恒真、闸门无从判断，那一档靠 LLBot 自己几十秒自愈」）**第一次真咬人，而且它没有自愈**：

- watch 在 `21:21:12` 探到 7897 翻通的**同一秒**就自动重启了 LLBot（`🔴 Sign过期自动重启`），新实例 `21:21:17` 起。
- 那一刻 Clash 才起来**两分钟**，上游还在冷启动：`/api/bu` 连打 5 次全是 `tls handshake eof` / `10053` / `10054`（`21:21:25 [E] network error after 5 retries`）→ `[Sign] auth_token 校验网络失败, 15s 后重试`。
- LLBot 的 sign init **重试预算只有 5 次（≈8 秒）、用尽即放弃且不再自己重来**（设计如此）⇒ 这个实例从头到尾没有 sign，`:3001` 永不监听，停在扫码页/死会话循环里（`21:22:12 启动中` → `21:26:12 🔴 端口不通`）。**"靠 LLBot 自己几十秒自愈"在冷启动这一档不成立** —— 它自愈的前提是那 5 次里至少成一次。
- 只好等上游真的热了（`www.gstatic.com → 204`、`cloudflare → 200`、`api-auth…/sign/compute → 405`）再杀 llbot 重启，`21:28:09` 那个实例才 `Login successful!`（`21:29:12 ✅ 已登录`）。**中间白丢约 8 分钟，是这一步次生的。**

⚠️ **操作口径（给 09-28 那句"顺序：Clash → LLBot → watch"补一句）**：Clash 起来后**别只看端口** —— 先拿**真实出网**试一发（`curl -x http://127.0.0.1:7897 https://api-auth.luckylillia.com/api/sign/compute` 之类），**出网通了再让 LLBot 重启**。watch 的 `:7897` 探针天生只能证明「本地有人 accept」，证不了上游，这一档只能靠人。

⚠️ **冷启动还会伪装成"节点死了"**：重启后头 ~2 分钟，代理接受 CONNECT 但上游 `tls handshake eof`（`10054`）、走代理的普通 HTTP 回 **502**、`www.gstatic.com` 掉 —— 我据此判成「节点挂了 / 订阅过期」，**是错的**。几分钟后全好（订阅 `Expire Date：2026/10/17`）。**先等两分钟再下结论**，别去换节点。

**验证落袋（这次怎么做实的）**：管道恢复后 `POST /replay {text:"老婆老婆，你为啥不理我啊", userId:"2677900455"}` 把 lzt 那条没收到回复的原话回投 → cyx 生成 `echo '47'`（`21:29:29 send_private_msg`）→ filter 记账 `attempts 2→3 / delivered 1→2 / errors 3→3`（**零新增失败**，LLBot 回了有效回执）⇒ 最后一跳通了。**注意 `/send` 会被 `isConversationActive()` 抑制**（15 分钟窗口），要验出站得走 `/replay`、`safety:true` 或等下一次真实对话。

---

## 2026-10-22 ★ 订正：`bin\pmhq` 目录仍在，双击 LLBot Desktop 会另起 PMHQ 实例

> 2026-10-22 自根 `CLAUDE.md` 迁移（原始观测时间 2026-09-27 22:30）。

- **旧结论「目录已不存在」是错的**：`D:\LLBot\bin\pmhq\` **目录其实还在** —— `pmhq-win-x64.exe`（14.7 MB）+ `pmhq.dll`。停用的只是**我们的管道不用它**，不是目录不存在。
- **但别去点 Desktop**：`D:\LLBot\llbot.exe` 就是 **LLBot Desktop**，其 `D:\LLBot\app_settings.json` 里 `auto_start_bot: true` + `pmhq_path: bin/pmhq\pmhq-win-x64.exe` ⇒ **双击 Desktop 会另起一个 PMHQ 模式实例**（2026-09-27 22:30:33 实测：WebUI `:3081`、以 QQ.exe 里登着的号为准——那次是 lzt 自己的 2677900455，12 秒后因 QQ.exe 未开而自退）。
- **对 cyx 实例无害**，但会平白多一个进程/端口，排查时容易误判成「多实例泄漏」。
- 历史背景：PMHQ 为 8.0.8 兼容 QQ 9.9.32；旧版 PMHQ 会导致 QQ 崩溃——DLL 注入后 5 秒退出。
- 与本文件开头的「PMHQ 重装会覆盖 OneBot 配置（已停用）」并列：那条讲配置覆盖，本条讲**目录仍存在 + Desktop 实例**。
