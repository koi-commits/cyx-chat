' cyx-chat 静默启动器 — 开机自启用，不弹窗
CreateObject("Wscript.Shell").Run "cmd /c ""D:\Claude code\cyx-chat\start.bat"" > ""D:\Claude code\cyx-chat\logs\startup.log"" 2>&1", 0, False
