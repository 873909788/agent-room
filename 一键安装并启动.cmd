@echo off
setlocal
set "SKILL_DIR=%~dp0"
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%SKILL_DIR%scripts\Install-AgentRoom.ps1" %*
if errorlevel 1 goto failed
exit /b 0
:failed
echo.
echo [Agent Room] Setup failed. Check the error above.
pause
exit /b 1
