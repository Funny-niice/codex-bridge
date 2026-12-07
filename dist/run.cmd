@echo off
if exist "%ProgramFiles%\nodejs\node.exe" (
  "%ProgramFiles%\nodejs\node.exe" "%~dp0mcp-server.mjs" %*
) else (
  node "%~dp0mcp-server.mjs" %*
)
