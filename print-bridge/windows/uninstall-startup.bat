@echo off
rem Stops the background print bridge and removes it from Windows start-up.
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\KovaisPrintBridge.vbs" 2>nul
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*bridge.js*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
echo Print bridge stopped and removed from start-up.
pause
