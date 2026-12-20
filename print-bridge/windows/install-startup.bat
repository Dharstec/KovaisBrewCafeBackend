@echo off
rem Starts the print bridge now and every time this Windows user signs in.
setlocal
where node >nul 2>nul || (echo Node.js is not installed. Install the LTS version from https://nodejs.org and run this again. & pause & exit /b 1)
for /f "delims=" %%N in ('where node') do (set "NODE=%%N" & goto :found)
:found
for %%I in ("%~dp0..\bridge.js") do set "BRIDGE=%%~fI"
set "VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\KovaisPrintBridge.vbs"
> "%VBS%" echo Set sh = CreateObject("WScript.Shell")
>> "%VBS%" echo sh.Run """%NODE%"" ""%BRIDGE%""", 0, False
start "" wscript.exe "%VBS%"
echo.
echo Installed. The print bridge now runs in the background and starts with Windows.
echo Check it: open http://127.0.0.1:9123/health in Chrome.
echo.
pause
