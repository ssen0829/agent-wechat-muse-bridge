@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$ws = New-Object -ComObject WScript.Shell; $startup = [Environment]::GetFolderPath('Startup'); $lnk = Join-Path $startup 'AgentWechatMuseBridge.lnk'; $s = $ws.CreateShortcut($lnk); $s.TargetPath = Join-Path '%~dp0' 'Start-Tray.vbs'; $s.WorkingDirectory = '%~dp0'; $s.Save(); Write-Host '[OK] 已添加到开机自启:' $lnk -ForegroundColor Green"
pause
