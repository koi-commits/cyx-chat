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
echo [0/5] 清理旧进程...

:: 防止双击多次启动
if exist "pids\_startup.lock" (
    for /f "tokens=2 delims=," %%a in ('type "pids\_startup.lock"') do (
        tasklist /fi "PID eq %%a" /fo csv /nh 2>nul | findstr "%%a" >nul 2>&1
        if not errorlevel 1 (
            echo        ⚠️ 管道已在运行中！如需重启，先关闭已有进程
            timeout /t 5 /nobreak >nul
            exit /b 1
        )
    )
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
taskkill /f /im cc-connect.exe >nul 2>&1
taskkill /f /im claude.exe >nul 2>&1
taskkill /f /im llbot.exe >nul 2>&1
taskkill /f /im pmhq-win-x64.exe >nul 2>&1
taskkill /f /im QQ.exe >nul 2>&1
taskkill /f /im QQEX.exe >nul 2>&1

:: 释放 :3001 和 :3002 端口
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3001.*LISTENING"') do taskkill /f /pid %%a >nul 2>&1
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3002.*LISTENING"') do taskkill /f /pid %%a >nul 2>&1

:: 清理锁文件
if exist "%USERPROFILE%\.cc-connect\.config.toml.lock" del /f "%USERPROFILE%\.cc-connect\.config.toml.lock" >nul 2>&1

:: 写启动 lock
if not exist "pids" mkdir pids
echo started,%date% %time% > "pids\_startup.lock"
echo        清理完成
echo.

:: 1. LLBot qq-protocol（直接跑 node，不经过 Desktop → 无 PMHQ 注入）
echo [1/5] 启动 LLBot qq-protocol...

:: 同步 auth_token 到两个 data 目录（防止 CWD 解析不一致）
if exist "D:\LLBot\bin\llbot\data\auth_token.txt" (
    copy /y "D:\LLBot\bin\llbot\data\auth_token.txt" "D:\LLBot\data\auth_token.txt" >nul 2>&1
)
if exist "D:\LLBot\data\auth_token.txt" (
    copy /y "D:\LLBot\data\auth_token.txt" "D:\LLBot\bin\llbot\data\auth_token.txt" >nul 2>&1
)

:: 从 bin/llbot 目录启动（DATA_DIR = path.resolve("data") 依赖 CWD）
start "cyx-llbot" /min /d "D:\LLBot\bin\llbot" "D:\nodejs\node.exe" "D:\LLBot\bin\llbot\llbot.js"
echo        cyx-llbot 已启动（qq-protocol 直连，auth_token 登录）

:: 等 llbot.js 初始化
timeout /t 10 /nobreak >nul

:: 2. 过滤器代理（去思考/工具/括号/状态栏）
echo [2/5] 启动过滤器代理 :3002...
start "cyx-filter" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\proxy\filter.js"
echo        cyx-filter 已启动（端口 3002）

timeout /t 3 /nobreak >nul

:: 3. cc-connect（消息桥接 → Claude Code）
echo [3/5] 启动 cc-connect...
:: 模型由 config.toml 的 model 字段决定（当前 deepseek-v4-flash），此处不设 ANTHROPIC_MODEL
start "cyx-cc" /min "D:\nodejs\cc-connect.cmd" -config "C:\Users\ko'i\.cc-connect\config.toml"
echo        cyx-cc 已启动

:: 4. 对话监听（自动记忆进化）
echo [4/5] 启动对话监听 watch.js...
start "cyx-watch" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\memory\watch.js"
echo        cyx-watch 已启动

:: 5. 贴纸自动收集器
echo [5/5] 启动贴纸收集器...
start "cyx-sticker" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\memory\sticker-collector.js"
echo        sticker-collector 已启动

echo.
echo ========================================
echo   全部 5 个进程已拉起！
echo ========================================
echo.
echo 窗口说明：
echo   cyx-llbot       — LLBot qq-protocol 直连（auth_token 登录，无 PMHQ）
echo   cyx-filter      — 过滤器代理 :3002
echo   cyx-cc          — cc-connect 消息桥接
echo   cyx-watch       — 对话监听 + 健康监控 + 自动记忆提炼
echo   cyx-sticker     — 贴纸自动收集
echo.
echo 💡 提示：
echo   - 关闭此窗口不影响运行（各进程独立最小化窗口）
echo   - LLBot 自动登录由 watch.js 在 1 分钟内完成，无需手动操作
echo   - 想要彻底关闭所有进程 → 双击 stop.bat
echo   - 不小心关了窗口 → 再双击 start.bat 即可，管道自动恢复
echo ========================================
echo. >>%LOG%
echo 全部 5 个进程已拉起 >>%LOG%

timeout /t 10 /nobreak >nul
exit
