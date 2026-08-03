@echo off
cd /d "D:\Claude code\cyx-chat"
if not exist "logs" mkdir logs

:: Kill old processes
taskkill /f /im cc-connect.exe >nul 2>&1
taskkill /f /im claude.exe >nul 2>&1
taskkill /f /im node.exe >nul 2>&1
taskkill /f /im pmhq-win-x64.exe >nul 2>&1

:: Clear ports
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3001.*LISTENING"') do taskkill /f /pid %%a >nul 2>&1
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":3002.*LISTENING"') do taskkill /f /pid %%a >nul 2>&1

:: Clear cc-connect lock
if exist "%USERPROFILE%\.cc-connect\.config.toml.lock" del /f "%USERPROFILE%\.cc-connect\.config.toml.lock" >nul 2>&1

:: Sync auth_token
if exist "D:\LLBot\bin\llbot\data\auth_token.txt" (
    copy /y "D:\LLBot\bin\llbot\data\auth_token.txt" "D:\LLBot\data\auth_token.txt" >nul 2>&1
)
if exist "D:\LLBot\data\auth_token.txt" (
    copy /y "D:\LLBot\data\auth_token.txt" "D:\LLBot\bin\llbot\data\auth_token.txt" >nul 2>&1
)

echo [1/5] Starting LLBot qq-protocol...
start "cyx-llbot" /min /d "D:\LLBot\bin\llbot" "D:\nodejs\node.exe" "D:\LLBot\bin\llbot\llbot.js"
timeout /t 10 /nobreak >nul

echo [2/5] Starting filter proxy :3002...
start "cyx-filter" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\proxy\filter.js"
timeout /t 3 /nobreak >nul

echo [3/5] Starting cc-connect...
:: Model comes from config.toml `model` field (currently deepseek-v4-flash)
start "cyx-cc" /min "D:\nodejs\cc-connect.cmd" -config "C:\Users\ko'i\.cc-connect\config.toml"

echo [4/5] Starting watch.js...
start "cyx-watch" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\memory\watch.js"

echo [5/5] Starting sticker-collector...
start "cyx-sticker" /min "D:\nodejs\node.exe" "D:\Claude code\cyx-chat\memory\sticker-collector.js"

echo.
echo All 5 processes started.
echo Close this window anytime - bot keeps running.
timeout /t 5 /nobreak >nul
exit
