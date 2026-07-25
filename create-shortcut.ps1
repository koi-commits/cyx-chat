$desktop = [Environment]::GetFolderPath("Desktop")
$ws = New-Object -ComObject WScript.Shell
$sc = $ws.CreateShortcut("$desktop\cyx-start.lnk")
$sc.TargetPath = "D:\Claude code\cyx-chat\start-en.bat"
$sc.WorkingDirectory = "D:\Claude code\cyx-chat"
$sc.WindowStyle = 7
$sc.Description = "cyx-chat restart"
$sc.Save()
Write-Host "Shortcut created: $desktop\cyx-start.lnk"
