@echo off
rem ASCII-only launcher: cmd mis-parses UTF-8 batch files, so the menu lives in manage.ps1.
setlocal
if not exist "%~dp0dist\mcp-server.mjs" goto bootstrap
if not exist "%~dp0manage.ps1" goto bootstrap
rem Leave the plugin folder so uninstall can delete it.
cd /d "%TEMP%"
rem Exit on the same line: "update" may replace this file while PowerShell runs.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0manage.ps1" %* && exit /b 0 || exit /b 1

:bootstrap
rem Downloaded on its own: install into the Antigravity plugin folder first.
set "PLUGIN_DIR=%USERPROFILE%\.gemini\config\plugins\codex-bridge"
echo codex-bridge will be installed to:
echo   %PLUGIN_DIR%
echo.
where git >nul 2>nul || (echo Git not found. Install Git for Windows: https://git-scm.com/download/win & pause & exit /b 1)
where node >nul 2>nul || (echo Node.js not found. Install Node.js 20 or later: https://nodejs.org & pause & exit /b 1)
if exist "%PLUGIN_DIR%\dist\mcp-server.mjs" goto bootstrap_existing
if exist "%PLUGIN_DIR%" (echo Folder exists but is incomplete. Delete it and retry: %PLUGIN_DIR% & pause & exit /b 1)
git clone https://github.com/Funny-niice/codex-bridge.git "%PLUGIN_DIR%" || (echo Clone failed. Check your network. & pause & exit /b 1)
call "%PLUGIN_DIR%\manage.cmd" install
pause
goto bootstrap_open
:bootstrap_existing
if exist "%PLUGIN_DIR%\manage.ps1" goto bootstrap_open
echo Updating the existing installation...
rem One line on purpose: checkout/pull may rewrite this very file while it runs.
git -C "%PLUGIN_DIR%" checkout -- manage.cmd & git -C "%PLUGIN_DIR%" pull --ff-only & if exist "%PLUGIN_DIR%\manage.ps1" ("%PLUGIN_DIR%\manage.cmd" & exit /b) else (echo Update failed. Check: git -C "%PLUGIN_DIR%" status & pause & exit /b 1)
:bootstrap_open
"%PLUGIN_DIR%\manage.cmd"
