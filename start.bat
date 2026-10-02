@echo off
chcp 65001 >nul
cd /d "D:\Claude code\cyx-chat"

:: 创建日志目录
if not exist "logs" mkdir logs
set LOG=logs\startup.log
echo ================================ >%LOG%
echo   cyx-chat 启动 %date% %time% >>%LOG%
echo ================================ >>%LOG%

echo ========================================
echo   cyx QQ 数字分身 — 一键启动
echo ========================================
echo.

:: 0. 清理旧进程
echo [0/6] 清理旧进程...

:: 防重锁（2026-08-24 根因：双击两次 start.bat → :3002 探测时 filter 未起 → 双 LLBot → EADDRINUSE :3001）
:: 锁文件 pids\_startup.lock 存最近一次启动的 Unix 秒时间戳；120s 内重复 start.bat 视为双击冲突直接拦截。
:: stop.bat 会删此锁（stop 后立即 start 不受影响）；锁 120s 自动过期，不挡正常重启。
if not exist "pids" mkdir pids
powershell -NoProfile -Command "$l='D:\Claude code\cyx-chat\pids\_startup.lock';$n=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds();$b=0;if(Test-Path $l){try{$a=$n-[long](Get-Content $l -Raw);if($a -lt 120){$b=1}}catch{}};if($b){exit 1}else{$n|Out-File $l -Encoding ascii;exit 0}"
if errorlevel 1 (
    echo        ⚠️ start.bat 已在运行中（120 秒内启动过），请勿重复双击！如需重启：先双击 stop.bat，或删除 pids\_startup.lock 后重试
    timeout /t 5 /nobreak >nul
    exit /b 1
)

:: 防止双击多次启动（端口探测 — 旧锁文件把时间戳当 PID，永远匹配不上，拦截已失效）
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3002.*LISTENING"') do (
    echo        ⚠️ 管道已在运行中（端口 3002 已被 filter.js 占用）！如需重启，先关闭已有进程
    timeout /t 5 /nobreak >nul
    exit /b 1
)

:: 杀旧 filter.js / watch.js（PID 文件）
if exist "proxy\filter.pid" (
    for /f "tokens=*" %%a in ('type "proxy\filter.pid"') do taskkill /f /pid %%a >nul 2>&1
    del /f "proxy\filter.pid" >nul 2>&1
)
if exist "memory\watch.pid" (
    for /f "tokens=*" %%a in ('type "memory\watch.pid"') do taskkill /f /pid %%a >nul 2>&1
    del /f "memory\watch.pid" >nul 2>&1
)
if exist "memory\sticker-collector.pid" (
    for /f "tokens=*" %%a in ('type "memory\sticker-collector.pid"') do taskkill /f /pid %%a >nul 2>&1
    del /f "memory\sticker-collector.pid" >nul 2>&1
)

:: 杀旧 Desktop / cc-connect / claude
:: 只杀 cyx 专用 claude（cc-connect 的子进程），不杀用户自己的交互会话（2026-08-10 修复 LF + 全杀）
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'claude.exe' -and $_.CommandLine -like '*cc-connect-system.md*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
taskkill /f /im cc-connect.exe >nul 2>&1
taskkill /f /im llbot.exe >nul 2>&1
taskkill /f /im pmhq-win-x64.exe >nul 2>&1
taskkill /f /im QQ.exe >nul 2>&1
taskkill /f /im QQEX.exe >nul 2>&1

:: 释放 :3001 和 :3002 端口
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3001.*LISTENING"') do taskkill /f /pid %%a >nul 2>&1
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3002.*LISTENING"') do taskkill /f /pid %%a >nul 2>&1
:: 兜底：按命令行杀所有 LLBot 实例（llbot 跑的是 node.exe，taskkill /im llbot.exe 杀不到；
:: 只按 :3001 端口杀会漏掉"OneBot 未绑上、只挂 webui"的半死实例 → 2026-08-24 双实例事故）
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -like '*llbot.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1

:: 清理锁文件
if exist "%USERPROFILE%\.cc-connect\.config.toml.lock" del /f "%USERPROFILE%\.cc-connect\.config.toml.lock" >nul 2>&1

:: 清理 cc-connect 陈旧 api.sock（2026-08-23 根因：旧实例崩溃遗留 run/api.sock，
:: 新实例把它当"已有实例在跑"启动即退出——只清 .config.toml.lock 不够，必须一并删）
if exist "%USERPROFILE%\.cc-connect\run\api.sock" del /f "%USERPROFILE%\.cc-connect\run\api.sock" >nul 2>&1

:: 清理残留 shutdown.flag（2026-08-23：stop.bat 写的 flag 若未被旧 watch 消费掉，新 watch 5 秒内扫到就优雅退出，
:: 记忆管道静默全停。start.bat 必须先清，否则自己起的 watch 会中招）
if exist "logs\shutdown.flag" del /f "logs\shutdown.flag" >nul 2>&1

:: 启动锁已由步骤 0 防重锁统一写入（Unix 秒时间戳），stop.bat 会删除（2026-08-24 双实例根治）
echo        清理完成
echo.

:: 1. LLBot qq-protocol（直接跑 node，不经过 Desktop → 无 PMHQ 注入）
::    ⚠️ 本地视觉（Ollama）已从一键启动拆出（2026-08-12）：敏感内容精看 / 视频精读
::    需要时单独双击 start-ollama.bat 拉起（用完 stop-ollama.bat 释放显存），平时不背 9GB
echo [1/6] 启动 LLBot qq-protocol...

:: 同步 auth_token 到两个 data 目录（防止 CWD 解析不一致）
if exist "D:\LLBot\bin\llbot\data\auth_token.txt" (
    copy /y "D:\LLBot\bin\llbot\data\auth_token.txt" "D:\LLBot\data\auth_token.txt" >nul 2>&1
)
if exist "D:\LLBot\data\auth_token.txt" (
    copy /y "D:\LLBot\data\auth_token.txt" "D:\LLBot\bin\llbot\data\auth_token.txt" >nul 2>&1
)

:: 从 bin/llbot 目录启动（DATA_DIR = path.resolve("data") 依赖 CWD）
:: 2026-08-25 历史：sign/登录账号曾走本地代理 :7892（FlyingBird 系统代理），QQ 协议直连不被 TUN 劫持。
:: 飞鸟晚高峰挂时 sign 全被拒（08:00-13:39 全天登录失败循环根因）——晚高峰不稳，已弃用。
:: 只对 llbot 生效，起完立即恢复，不影响后面 filter/cc-connect/watch。
set "LLBOT_OLD_HTTP_PROXY=%HTTP_PROXY%"
set "LLBOT_OLD_HTTPS_PROXY=%HTTPS_PROXY%"
set "LLBOT_OLD_NO_PROXY=%NO_PROXY%"
set "HTTP_PROXY=http://127.0.0.1:7897"
set "HTTPS_PROXY=http://127.0.0.1:7897"
:: 09-04 晚：llbot 代理切到 Flybit/Clash Verge :7897（飞鸟 :7892 晚高峰 TLS schannel 握手故障已弃用；7897 实测 sign HTTP 404 通）
:: 09-04 曾把 sign 域名 api-auth.luckylillia.com 加进 NO_PROXY 走直连（当晚顶住飞鸟挂掉的 load-bearing 路径）。
:: 09-19 实测推翻：那条直连路本身坏了（6 次里 3 次超时），真根子在 Clash 分流规则，已改成 Script.js 里
:: DOMAIN-SUFFIX,luckylillia.com,Final 组（改后 sign 3/3 200 @0.47s）。2026-09-27 把该域名从 NO_PROXY 删掉：
:: **TUN 开着时它本来就不生效**（09-27 实测 --noproxy 直连仍落到 fake-IP 198.18.0.63，被 Clash 接管，
:: 与走 :7897 同样 405 / 0.55s ⇒ 路由由 Clash 规则决定）；删它是为了将来若关掉 TUN，不会再被钉回那条
:: 已证伪的直连路。本地三项 localhost/127.0.0.1/::1 **必须保留**（本地服务不该送进代理）。
:: ⚠️ 这一行与 watch.js restartLLBot 的 env.NO_PROXY 是同一份配置的**两份拷贝** —— 改一份不改另一份＝没改。
set "NO_PROXY=localhost,127.0.0.1,::1"
:: --qq 指定 uin → getSpecifiedUin(argv) 恢复 qq-session-3981196346.json（2026-08-23：
:: 不带 --qq 会走"全新扫码登录"，自动登录 quick-login 因 session 未加载报"请输入密码"）
start "cyx-llbot" /min /d "D:\LLBot\bin\llbot" "D:\nodejs\node.exe" "D:\LLBot\bin\llbot\llbot.js" --qq 3981196346
set "HTTP_PROXY=%LLBOT_OLD_HTTP_PROXY%"
set "HTTPS_PROXY=%LLBOT_OLD_HTTPS_PROXY%"
set "NO_PROXY=%LLBOT_OLD_NO_PROXY%"
echo        cyx-llbot 已启动（qq-protocol 直连，auth_token 登录）

:: 等 llbot.js 初始化
timeout /t 10 /nobreak >nul

:: 3. 过滤器代理（去思考/工具/括号/状态栏）
echo [2/6] 启动过滤器代理 :3002...
start "cyx-filter" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\proxy\filter.js"
echo        cyx-filter 已启动（端口 3002）

timeout /t 3 /nobreak >nul

:: 4. cc-connect（消息桥接 → Claude Code）
echo [3/6] 启动 cc-connect...
:: 模型由 config.toml 的 model 字段决定（当前 deepseek-v4-flash），此处不设 ANTHROPIC_MODEL
:: 补 deepseek 端点 + token 环境变量（2026-08-15）：cc-connect 内部 sdk/标题生成查询只读环境变量，
:: 而 settings.json（cc-switch 管）只管 claude.exe、管不到 cc-connect 进程，故从 settings.json 读出来显式注入
for /f "delims=" %%a in ('"D:\nodejs\node.exe" scripts\export-env.js ANTHROPIC_BASE_URL') do set "ANTHROPIC_BASE_URL=%%a"
for /f "delims=" %%a in ('"D:\nodejs\node.exe" scripts\export-env.js ANTHROPIC_AUTH_TOKEN') do set "ANTHROPIC_AUTH_TOKEN=%%a"
start "cyx-cc" /min "D:\nodejs\cc-connect.cmd" -config "C:\Users\ko'i\.cc-connect\config.toml"
echo        cyx-cc 已启动

:: 5. 对话监听（自动记忆进化）
echo [4/6] 启动对话监听 watch.js...
:: --use-system-ca：本机卡巴斯基对 api 域名做 HTTPS 中间人，其根证书只在 Windows
::   证书库里、不在 Node 自带的 Mozilla CA 列表里 → 裸跑 node 会 SELF_SIGNED_CERT_IN_CHAIN。
::   加这个开关让 node 也读系统证书库（curl/浏览器/Claude Code 本来就这样）。
::   只用命令行参数、不用 NODE_OPTIONS —— 后者会被子进程继承到 claude.exe 上。
start "cyx-watch" /min "D:\nodejs\node.exe" --use-system-ca "D:\Claude code\cyx-chat\memory\watch.js"
echo        cyx-watch 已启动

:: 6. 贴纸自动收集器
echo [5/6] 启动贴纸收集器...
start "cyx-sticker" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\memory\sticker-collector.js"
echo        sticker-collector 已启动

:: 7. cyx-physio（生理感知 + 主动关怀）— filter :3003 已就绪后才拉起；core 注入/直达依赖 filter
echo [6/6] 启动 cyx-physio...
call "D:\Claude code\cyx-physio\start.bat"
echo        cyx-physio 已启动（core :8090/:15801 + forwarder）

echo.
echo ========================================
echo   全部 6 个进程已拉起！
echo ========================================
echo.
echo 窗口说明：
echo   cyx-llbot       — LLBot qq-protocol 直连（auth_token 登录，无 PMHQ）
echo   cyx-filter      — 过滤器代理 :3002 / :3003
echo   cyx-cc          — cc-connect 消息桥接
echo   cyx-watch       — 对话监听 + 健康监控 + 自动记忆提炼
echo   cyx-sticker     — 贴纸自动收集
echo   cyx-physio      — 身体感知 core :8090 + 小米健康云 forwarder
echo.
echo 💡 提示：
echo   - 关闭此窗口不影响运行（各进程独立最小化窗口）
echo   - LLBot 自动登录由 watch.js 在 1 分钟内完成，无需手动操作
echo   - 想要彻底关闭所有进程 → 双击 stop.bat（含 cyx-physio）
echo   - 本地视觉（Ollama）已独立 → 需要敏感内容精看时双击 start-ollama.bat / 用完 stop-ollama.bat
echo   - 不小心关了窗口 → 再双击 start.bat 即可，管道自动恢复
echo ========================================
echo. >>%LOG%
echo 全部 6 个进程已拉起 >>%LOG%

timeout /t 10 /nobreak >nul
exit
