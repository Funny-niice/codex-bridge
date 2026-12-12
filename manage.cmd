@echo off
setlocal EnableExtensions
chcp 65001 >nul
title Codex Desktop Bridge

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"
set "PLUGIN_DIR=%USERPROFILE%\.gemini\config\plugins\codex-bridge"
set "REPO_URL=https://github.com/Funny-niice/codex-bridge.git"
set "PS=powershell.exe -NoProfile -ExecutionPolicy Bypass -File"
set "CODEX_DIR=%USERPROFILE%\.codex"
if defined CODEX_HOME set "CODEX_DIR=%CODEX_HOME%"

rem Downloaded on its own (no plugin files next to it): install first.
if not exist "%ROOT%\dist\mcp-server.mjs" goto bootstrap

set "DEVDIR="
if /i not "%ROOT%"=="%PLUGIN_DIR%" set "DEVDIR=1"

if not "%~1"=="" goto cli

:menu
cls
echo ==================================================
echo   Codex Desktop Bridge 管理工具
echo   目录：%ROOT%
if defined DEVDIR echo   [注意] 当前不是 Antigravity 插件目录：%PLUGIN_DIR%
echo ==================================================
echo   1. 检查        运行自检 doctor
echo   2. 安装/修复   注册 agy_bridge、修复失效路径、更新依赖
echo   3. 配置钉钉    生成 dingtalk\.env 并安装依赖
echo   4. 启动钉钉    在新窗口启动钉钉网关
echo   5. 更新        拉取 GitHub 最新版并自动修复
echo   6. 卸载        停止进程、移除注册，可选清除状态和删除目录
echo   7. 远程机器    添加/移除通过 SSH 连接的另一台电脑
echo   0. 退出
echo.
set "CHOICE="
set /p "CHOICE=请输入编号："
if "%CHOICE%"=="1" call :doctor & goto done
if "%CHOICE%"=="2" call :repair & goto done
if "%CHOICE%"=="3" call :dingtalk & goto done
if "%CHOICE%"=="4" call :start_gateway & goto done
if "%CHOICE%"=="5" call :update & goto done
if "%CHOICE%"=="6" call :uninstall & goto done
if "%CHOICE%"=="7" call :remote & goto done
if "%CHOICE%"=="0" exit /b 0
goto menu

:done
echo.
pause
goto menu

:cli
set "LABEL="
for %%A in (doctor repair dingtalk update uninstall remote) do if /i "%~1"=="%%A" set "LABEL=%%A"
if /i "%~1"=="install" set "LABEL=repair"
if /i "%~1"=="start" set "LABEL=start_gateway"
if not defined LABEL goto usage
rem update may replace this file, so jump instead of returning here.
if "%LABEL%"=="update" goto update
call :%LABEL%
exit /b %errorlevel%

:usage
echo 用法：manage.cmd [doctor^|install^|repair^|dingtalk^|start^|update^|uninstall^|remote]
echo 不带参数运行则显示菜单。
exit /b 1

:doctor
node "%ROOT%\dist\doctor.mjs"
exit /b

:repair
if not defined DEVDIR goto repair_run
echo [注意] 当前目录不是 Antigravity 插件目录，继续会把 Codex 的 agy_bridge 指向：
echo        %ROOT%\dist\agy-run.cmd
set "OK="
set /p "OK=确认继续？[y/N]："
if /i not "%OK%"=="y" exit /b 1
:repair_run
set "ARGS=-RegisterAgyBridge -Force"
if exist "%ROOT%\dingtalk\.env" set "ARGS=%ARGS% -SetupDingTalk"
if exist "%CODEX_DIR%\bin\codex.exe" set "ARGS=%ARGS% -CopyCodexExe"
%PS% "%ROOT%\setup.ps1" %ARGS%
exit /b

:dingtalk
%PS% "%ROOT%\setup.ps1" -SetupDingTalk
if not exist "%ROOT%\dingtalk\.env" (echo 生成 dingtalk\.env 失败，请查看上方错误。& exit /b 1)
echo.
echo 即将用记事本打开 dingtalk\.env，请填写：
echo   DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET：钉钉开放平台应用凭证
echo   ALLOWED_SENDER_STAFF_IDS：你的 staffId，多个用英文逗号分隔
echo     不清楚可先留空：启动网关后给机器人发一条消息，控制台会打印 staffId
echo 保存并关闭记事本后自动复查。
start "" /wait notepad.exe "%ROOT%\dingtalk\.env"
node "%ROOT%\dist\doctor.mjs"
exit /b

:start_gateway
if exist "%ROOT%\dingtalk\.env" goto start_run
echo 还没有 dingtalk\.env，请先选择“3. 配置钉钉”。
exit /b 1
:start_run
start "codex-bridge DingTalk" "%ROOT%\dingtalk\start.cmd"
echo 已在新窗口启动钉钉网关，关闭那个窗口即停止。
exit /b 0

:update
where git >nul 2>nul || (echo 未找到 git，请先安装 Git for Windows。& exit /b 1)
if not exist "%ROOT%\.git" (echo 当前目录不是 git 仓库，无法更新。& exit /b 1)
echo 正在从 GitHub 拉取最新版……
rem git pull may replace this file; everything after it must stay on one line.
git -C "%ROOT%" pull --ff-only && call "%ROOT%\manage.cmd" repair & exit /b

:uninstall
echo 卸载将会：
echo   - 停止从本目录启动的收件箱监听、Codex 等待和钉钉网关进程
echo   - 从 Codex 的 config.toml 移除 agy_bridge 注册，修改前自动备份
echo.
set "OK="
set /p "OK=确认卸载？[y/N]："
if /i not "%OK%"=="y" exit /b 1
set "ARGS=-Uninstall"
set "PURGE="
set /p "PURGE=同时清除状态？包括项目绑定、收件箱队列、上传的图片 [y/N]："
if /i "%PURGE%"=="y" set "ARGS=-Uninstall -PurgeState"
%PS% "%ROOT%\setup.ps1" %ARGS%
if errorlevel 1 exit /b 1
echo.
set "DEL="
set /p "DEL=删除插件目录 %ROOT% ？请先完全退出 Antigravity 和 Codex [y/N]："
if /i not "%DEL%"=="y" exit /b 0
rem This script lives in the directory being removed, so a temp script deletes it after we exit.
set "RMBAT=%TEMP%\codex-bridge-remove-%RANDOM%.cmd"
> "%RMBAT%" echo @echo off
>>"%RMBAT%" echo timeout /t 2 /nobreak ^>nul
>>"%RMBAT%" echo rmdir /s /q "%ROOT%"
>>"%RMBAT%" echo if exist "%ROOT%" echo Failed to remove "%ROOT%". Close programs using it, then delete it manually. ^& pause
>>"%RMBAT%" echo del "%%~f0"
cd /d "%TEMP%"
start "codex-bridge uninstall" "%RMBAT%"
exit

:remote
echo 已添加的远程机器：
%PS% "%ROOT%\remote.ps1" -List
echo.
echo   a. 添加    r. 移除    直接回车. 返回
set "RACT="
set /p "RACT=请选择："
if /i "%RACT%"=="a" goto remote_add
if /i "%RACT%"=="r" goto remote_remove
exit /b 0
:remote_add
echo 前提：对方电脑已安装 codex-bridge，并且本机能用 ssh 免密登录对方。
set "RTARGET="
set /p "RTARGET=对方地址 用户名@IP，如 wudiz@100.108.53.86："
set "RNAME="
set /p "RNAME=名称，小写字母/数字/连字符，如 serena："
set "RINBOX="
set /p "RINBOX=同时让本机 Codex 能给对方的 Antigravity 发消息？[y/N]："
set "RFLAG="
if /i "%RINBOX%"=="y" set "RFLAG=-WithCodexInbox"
%PS% "%ROOT%\remote.ps1" -Add -Target "%RTARGET%" -Name "%RNAME%" %RFLAG%
exit /b
:remote_remove
set "RNAME="
set /p "RNAME=要移除的名称："
%PS% "%ROOT%\remote.ps1" -Remove -Name "%RNAME%"
exit /b

:bootstrap
echo 当前目录没有插件文件，将安装到：
echo   %PLUGIN_DIR%
echo.
where git >nul 2>nul || (echo 未找到 git，请先安装 Git for Windows：https://git-scm.com/download/win & pause & exit /b 1)
where node >nul 2>nul || (echo 未找到 Node.js，请先安装 Node.js 20 或更高版本：https://nodejs.org & pause & exit /b 1)
if exist "%PLUGIN_DIR%\dist\mcp-server.mjs" goto bootstrap_open
if exist "%PLUGIN_DIR%" (echo 目录已存在但不完整，请删除后重试：%PLUGIN_DIR% & pause & exit /b 1)
git clone "%REPO_URL%" "%PLUGIN_DIR%" || (echo 克隆失败，请检查网络。& pause & exit /b 1)
call "%PLUGIN_DIR%\manage.cmd" repair
:bootstrap_open
echo.
echo 插件位于 %PLUGIN_DIR%
echo 请在 Antigravity 的 Customizations - Installed 确认插件已启用并新开对话，然后重启 Codex。
pause
"%PLUGIN_DIR%\manage.cmd"
