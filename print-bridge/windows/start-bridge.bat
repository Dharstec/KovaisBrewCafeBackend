@echo off
rem Runs the print bridge in this window (close the window to stop it).
cd /d "%~dp0.."
where node >nul 2>nul || (echo Node.js is not installed. Install the LTS version from https://nodejs.org and try again. & pause & exit /b 1)
node bridge.js
pause
