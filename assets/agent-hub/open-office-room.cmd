@echo off
rem Agent Room quick start. Option: --no-browser
setlocal
set "APP_DIR=%~dp0"
if not defined HUB_HOME set "HUB_HOME=%USERPROFILE%\.agent-hub"
if not defined HUB_HOST set "HUB_HOST=127.0.0.1"
if not defined HUB_PORT set "HUB_PORT=8793"
set "HUB_URL=http://%HUB_HOST%:%HUB_PORT%"
if not defined AGENT_ROOM_DATA set "AGENT_ROOM_DATA=%HUB_HOME%"

set "ROOM_NODE="
if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "ROOM_NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if exist "%APP_DIR%runtime\node.exe" set "ROOM_NODE=%APP_DIR%runtime\node.exe"
if exist "%HUB_HOME%\runtime\node.exe" set "ROOM_NODE=%HUB_HOME%\runtime\node.exe"
if defined AGENT_ROOM_NODE if exist "%AGENT_ROOM_NODE%" set "ROOM_NODE=%AGENT_ROOM_NODE%"
if not defined ROOM_NODE for /f "delims=" %%I in ('where node.exe 2^>nul') do if not defined ROOM_NODE set "ROOM_NODE=%%I"
if not defined ROOM_NODE goto no_node

"%ROOM_NODE%" "%APP_DIR%hub.mjs" start
if errorlevel 1 goto failed

"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference = 'Stop'; $base = $env:HUB_URL; $ready = $false; for ($i = 0; $i -lt 20; $i++) { try { $null = Invoke-RestMethod -Uri ($base + '/health') -TimeoutSec 2; $ready = $true; break } catch { Start-Sleep -Milliseconds 500 } }; if (-not $ready) { throw 'Health check failed.' }; if ('%~1' -ne '--no-browser') { $roomToken = (Get-Content -LiteralPath (Join-Path $env:HUB_HOME 'token') -Raw).Trim(); if ($roomToken -notmatch '^[a-f0-9]{48}$') { throw 'Invalid local room token.' }; Start-Process -FilePath ($base + '/?token=' + $roomToken) }"
if errorlevel 1 goto failed

echo [Agent Room] Running at %HUB_URL%
exit /b 0

:no_node
echo [Agent Room] Node.js 22.5+ was not found.
echo Run scripts\Install-AgentRoom.ps1 from the Skill package first.
pause
exit /b 1

:failed
echo [Agent Room] Startup failed. Check the error above.
if not "%~1"=="--no-browser" pause
exit /b 1
