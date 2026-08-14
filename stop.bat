@echo off
chcp 65001 >nul
cd /d "D:\Claude code\cyx-chat"

echo ========================================
echo   cyx QQ 数字分身 — 彻底关闭
echo ========================================
echo.

:: 1. 贴纸收集器
echo [1/6] 关闭贴纸收集器...
if exist "memory\sticker-collector.pid" (
    for /f "tokens=*" %%a in ('type "memory\sticker-collector.pid"') do (
        taskkill /f /pid %%a >nul 2>&1
    )
    del /f "memory\sticker-collector.pid" >nul 2>&1
)
echo        已关闭

:: 2. 对话监听 watch.js（先优雅 flush pendingLzt 再杀，避免 taskkill /f 硬杀丢收尾）
echo [2/6] 关闭对话监听 watch.js...
if exist "logs\shutdown.flag" del /f "logs\shutdown.flag" >nul 2>&1
echo shutdown > "logs\shutdown.flag"
timeout /t 7 /nobreak >nul
if exist "memory\watch.pid" (
    for /f "tokens=*" %%a in ('type "memory\watch.pid"') do (
        taskkill /f /pid %%a >nul 2>&1
    )
    del /f "memory\watch.pid" >nul 2>&1
)
echo        已关闭

:: 3. cc-connect + claude
echo [3/6] 关闭 cc-connect + claude...
:: 只杀 cyx 专用 claude（cc-connect 的子进程），不杀用户自己的交互会话（2026-08-10 修复 LF + 全杀）
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'claude.exe' -and $_.CommandLine -like '*cc-connect-system.md*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
taskkill /f /im cc-connect.exe >nul 2>&1
echo        已关闭

:: 4. 过滤器 filter.js
echo [4/6] 关闭过滤器 filter.js...
if exist "proxy\filter.pid" (
    for /f "tokens=*" %%a in ('type "proxy\filter.pid"') do (
        taskkill /f /pid %%a >nul 2>&1
    )
    del /f "proxy\filter.pid" >nul 2>&1
)
:: 兜底：按端口定位（pid 文件丢失/过期时仍能杀干净，2026-08-15）
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3002.*LISTENING"') do (
    taskkill /f /pid %%a >nul 2>&1
)
echo        已关闭

:: 5. LLBot（通过端口定位，精准杀）
echo [5/6] 关闭 LLBot...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3001.*LISTENING"') do (
    taskkill /f /pid %%a >nul 2>&1
)
:: 备用：按 exe 名杀
taskkill /f /im llbot.exe >nul 2>&1
echo        已关闭

:: 6. cyx-physio（生理感知 + 主动关怀）— 模块自治：走它自己的 stop.bat
echo [6/6] 关闭 cyx-physio...
call "D:\Claude code\cyx-physio\stop.bat"
echo        已关闭

:: 7. （Ollama 本地视觉已独立管理 2026-08-12：不再由本脚本触碰）
::    关管道不会动它——要关本地视觉 / 腾显存，单独双击 stop-ollama.bat

:: 释放端口（等待操作系统回收）
echo.
echo 等待端口释放...
timeout /t 2 /nobreak >nul

:: 清理锁文件
echo.
echo 清理残留文件...
if exist "%USERPROFILE%\.cc-connect\.config.toml.lock" (
    del /f "%USERPROFILE%\.cc-connect\.config.toml.lock" >nul 2>&1
    echo        cc-connect 锁文件已清理
)
if exist "pids\_startup.lock" (
    del /f "pids\_startup.lock" >nul 2>&1
    echo        启动锁已清理
)

:: 验证所有进程是否已死
echo.
echo ========================================
echo   验证关闭状态...
echo ========================================
echo.

set ALL_DEAD=1

echo LLBot (port 3001):
netstat -ano | findstr ":3001.*LISTENING" >nul 2>&1
if errorlevel 1 (echo    ✅ 已关闭) else (
    echo    ⚠️ 仍在运行
    set ALL_DEAD=0
)

echo filter.js (port 3002):
netstat -ano | findstr ":3002.*LISTENING" >nul 2>&1
if errorlevel 1 (echo    ✅ 已关闭) else (
    echo    ⚠️ 仍在运行
    set ALL_DEAD=0
)

echo cc-connect:
tasklist /fi "IMAGENAME eq cc-connect.exe" /fo csv /nh 2>nul | findstr "cc-connect" >nul 2>&1
if errorlevel 1 (echo    ✅ 已关闭) else (
    echo    ⚠️ 仍在运行
    set ALL_DEAD=0
)

echo watch.js:
tasklist /fi "IMAGENAME eq node.exe" /fo csv /nh 2>nul | findstr "watch.js" >nul 2>&1
if errorlevel 1 (echo    ✅ 已关闭) else (
    echo    ⚠️ 可能仍在运行（无法精确检测）
)

echo.
if "%ALL_DEAD%"=="1" (
    echo ✅ cyx-chat 已彻底关闭，可以安全重启
) else (
    echo ⚠️ 部分进程未完全关闭，可再次运行此脚本
)

echo.
echo 关闭此窗口。
timeout /t 5 /nobreak >nul
exit
