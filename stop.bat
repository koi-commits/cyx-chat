@echo off
chcp 65001 >nul
cd /d "D:\Claude code\cyx-chat"

echo ========================================
echo   cyx QQ 数字分身 — 彻底关闭
echo ========================================
echo.

:: 1. 贴纸收集器
echo [1/5] 关闭贴纸收集器...
if exist "memory\sticker-collector.pid" (
    for /f "tokens=*" %%a in ('type "memory\sticker-collector.pid"') do (
        taskkill /f /pid %%a >nul 2>&1
    )
    del /f "memory\sticker-collector.pid" >nul 2>&1
)
echo        已关闭

:: 2. 对话监听 watch.js
echo [2/5] 关闭对话监听 watch.js...
if exist "memory\watch.pid" (
    for /f "tokens=*" %%a in ('type "memory\watch.pid"') do (
        taskkill /f /pid %%a >nul 2>&1
    )
    del /f "memory\watch.pid" >nul 2>&1
)
echo        已关闭

:: 3. cc-connect + claude
echo [3/5] 关闭 cc-connect + claude...
taskkill /f /im cc-connect.exe >nul 2>&1
taskkill /f /im claude.exe >nul 2>&1
echo        已关闭

:: 4. 过滤器 filter.js
echo [4/5] 关闭过滤器 filter.js...
if exist "proxy\filter.pid" (
    for /f "tokens=*" %%a in ('type "proxy\filter.pid"') do (
        taskkill /f /pid %%a >nul 2>&1
    )
    del /f "proxy\filter.pid" >nul 2>&1
)
echo        已关闭

:: 5. LLBot（通过端口定位，精准杀）
echo [5/5] 关闭 LLBot...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3001.*LISTENING"') do (
    taskkill /f /pid %%a >nul 2>&1
)
:: 备用：按 exe 名杀
taskkill /f /im llbot.exe >nul 2>&1
echo        已关闭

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
