' ollama-serve.vbs - hidden window start of Ollama for local vision gate
' Env vars (OLLAMA_MODELS / OLLAMA_KEEP_ALIVE) are inherited from start.bat.
Set ws = CreateObject("WScript.Shell")
ws.Run """D:\ollama\ollama.exe"" serve", 0, False
