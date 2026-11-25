@echo off
rem Agent Room CLI launcher with portable Node.js resolution.
setlocal
set "HUB_DIR=%~dp0"
if not defined HUB_HOME set "HUB_HOME=%USERPROFILE%\.agent-hub"
set "NODE=%AGENT_ROOM_NODE%"
if not defined NODE set "NODE=%HUB_HOME%\runtime\node.exe"
if not exist "%NODE%" set "NODE=%USERPROFILE%\.agent-hub\runtime\node.exe"
if not exist "%NODE%" set "NODE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" "%HUB_DIR%hub.mjs" %*
