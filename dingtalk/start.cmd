@echo off
cd /d "%~dp0"
if not exist "%~dp0node_modules" (
  echo [dingtalk-bridge] Installing dependencies...
  call npm install
  if errorlevel 1 (
    echo [dingtalk-bridge] npm install failed.
    pause
    exit /b 1
  )
)
node "%~dp0src\index.mjs"
if errorlevel 1 (
  echo.
  echo [dingtalk-bridge] exited with error.
  pause
)
