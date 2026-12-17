@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "NODE_BIN="
where node >nul 2>nul && set "NODE_BIN=node"
if not defined NODE_BIN if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_BIN if defined WHALELINK_NODE if exist "%WHALELINK_NODE%" set "NODE_BIN=%WHALELINK_NODE%"

if not defined NODE_BIN (
  echo 未找到 Node.js，请安装 Node.js 24 或更高版本，或设置 WHALELINK_NODE 指向 node.exe。
  pause
  exit /b 1
)

echo 正在启动 WhaleLink，浏览器打开 http://127.0.0.1:8787 （Ctrl+C 停止）
"%NODE_BIN%" src\index.js %*
if errorlevel 1 pause
