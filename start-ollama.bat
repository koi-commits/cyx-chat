@echo off
chcp 65001 >nul
cd /d "D:\Claude code\cyx-chat"

echo ========================================
echo   cyx 本地视觉（Ollama）— 单独拉起
echo ========================================
echo.

:: 幂等：:11434 已监听则跳过（不重复拉起 serve）
netstat -ano | findstr ":11434.*LISTENING" >nul 2>&1
if not errorlevel 1 goto check

echo   端口 11434 未监听，拉起 ollama serve（VBS 隐藏窗口）...
:: 自管 serve：显式设 OLLAMA_MODELS=D:\ollama\models + OLLAMA_KEEP_ALIVE=-1，经 VBS 隐藏窗口拉起
:: 上下文不在此设：ollama 0.32.5 的 OLLAMA_CONTEXT_LENGTH 对加载无效（实测模型仍按 4096 加载），
:: 重炮 32B 由 filter.js 在 /api/chat 请求里显式传 options.num_ctx=32768（40 帧关键帧序列需大上下文；
:: OpenAI 兼容端点会无视 num_ctx，故 filter.js 走原生 /api/chat，2026-08-11）
:: 8B+32B 共需 ~14.5GB 显存塞不进 12GB，ollama 按需自动逐出对方（敏感分析后 8B 重载 ~6s，可接受）
:: 崩溃的 llama-server 会残留占显存，若 32B 报 CUDA_Host OOM，先杀光 ollama 进程再拉起
:: （托盘 app 已弃用 2026-08-11——它无视 env 指向 C: 盘模型，已禁其开机自启）
set OLLAMA_MODELS=D:\ollama\models
set OLLAMA_KEEP_ALIVE=-1
start "cyx-ollama" wscript.exe "D:\Claude code\cyx-chat\ollama-serve.vbs"
timeout /t 4 /nobreak >nul

:check
:: 预加载 8B 门卫（KEEP_ALIVE=-1 → 加载后常驻不卸载；filter 敏感判定 / 视频精看秒回）
echo   检查 8B 门卫驻留状态...
ollama ps | findstr "qwen3-vl-abliterated:8b" >nul 2>&1
if errorlevel 1 (
    echo   8B 未驻留，预加载（约 6-10s，首载可能更久）...
    ollama run huihui_ai/qwen3-vl-abliterated:8b "hi" >nul 2>&1
)

echo.
echo   当前显存占用：
ollama ps

echo.
echo ========================================
echo   Ollama 就绪！8B 常驻显存（约 9GB）。
echo   敏感内容识别 / 视频精看现在可用。
echo   用完想腾显存 → 双击 stop-ollama.bat
echo ========================================
timeout /t 6 /nobreak >nul
exit
