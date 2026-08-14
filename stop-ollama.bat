@echo off
chcp 65001 >nul
cd /d "D:\Claude code\cyx-chat"

echo ========================================
echo   cyx 本地视觉（Ollama）— 关闭 / 腾显存
echo ========================================
echo.

:: 杀 serve + 子进程（自管 serve 无重生；顺带杀托盘 app 防冲突，用户手动起的也一并关）
:: 2026-08-11 补杀 llama-server.exe：ollama 0.32.5 的子进程叫 llama-server.exe（不是旧版
:: ollama_llama_server.exe），漏杀会让子进程在杀 ollama.exe 后成孤儿残留占 ~7GB 显存，
:: 重启后 32B 一加载就 CUDA_Host OOM。此坑已写死在本脚本，固定生效。
taskkill /f /im "ollama app.exe" >nul 2>&1
taskkill /f /im "ollama.exe" >nul 2>&1
taskkill /f /im "llama-server.exe" >nul 2>&1
taskkill /f /im "ollama_llama_server.exe" >nul 2>&1

timeout /t 1 /nobreak >nul

echo.
echo   验证...
netstat -ano | findstr ":11434.*LISTENING" >nul 2>&1
if errorlevel 1 (
    echo   ✅ Ollama 已关闭，显存已释放
) else (
    echo   ⚠️ :11434 仍在监听，可稍后再运行一次
)

echo.
echo ========================================
echo   关闭完成。平时聊天 / 打游戏用不上本地
echo   视觉时保持关闭即可；需要时双击
echo   start-ollama.bat 一键拉起。
echo ========================================
timeout /t 6 /nobreak >nul
exit
