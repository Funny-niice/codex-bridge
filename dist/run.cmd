@echo off
if exist "%~dp0node.exe" (
  "%~dp0node.exe" "%~dp0mcp-server.mjs" %*
) else if exist "%ProgramFiles%\nodejs\node.exe" (
  "%ProgramFiles%\nodejs\node.exe" "%~dp0mcp-server.mjs" %*
) else (
  node "%~dp0mcp-server.mjs" %*
)
