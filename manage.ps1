param([string]$Action = '')

$Root = $PSScriptRoot
$PluginDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\codex-bridge'
$CodexDir = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$EnvFile = Join-Path $Root 'dingtalk\.env'
$IsPluginDir = $Root.TrimEnd('\') -ieq $PluginDir.TrimEnd('\')
$global:LASTEXITCODE = 0

# setup.ps1 / remote.ps1 call exit, so run them as child processes to keep the menu alive.
function Invoke-Script([string]$Script, [string[]]$Arguments) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root $Script) @Arguments
}

function Confirm-Yes([string]$Prompt) { (Read-Host "$Prompt [y/N]") -match '^[yY]$' }

function Invoke-Doctor { & node (Join-Path $Root 'dist\doctor.mjs') }

function Invoke-Repair {
    if (-not $IsPluginDir) {
        Write-Host '[注意] 当前目录不是 Antigravity 插件目录，继续会把 Codex 的 agy_bridge 指向：'
        Write-Host "       $Root\dist\agy-run.cmd"
        if (-not (Confirm-Yes '确认继续？')) { $global:LASTEXITCODE = 1; return }
    }
    $a = @('-RegisterAgyBridge', '-Force')
    if (Test-Path -LiteralPath $EnvFile) { $a += '-SetupDingTalk' }
    if (Test-Path -LiteralPath (Join-Path $CodexDir 'bin\codex.exe')) { $a += '-CopyCodexExe' }
    Invoke-Script 'setup.ps1' $a
}

function Invoke-DingTalk {
    Invoke-Script 'setup.ps1' @('-SetupDingTalk')
    if (-not (Test-Path -LiteralPath $EnvFile)) { Write-Host '生成 dingtalk\.env 失败，请查看上方错误。'; $global:LASTEXITCODE = 1; return }
    Write-Host ''
    Write-Host '即将用记事本打开 dingtalk\.env，请填写：'
    Write-Host '  DINGTALK_CLIENT_ID / DINGTALK_CLIENT_SECRET：钉钉开放平台应用凭证'
    Write-Host '  ALLOWED_SENDER_STAFF_IDS：你的 staffId，多个用英文逗号分隔'
    Write-Host '    不清楚可先留空：启动网关后给机器人发一条消息，控制台会打印 staffId'
    Write-Host '保存并关闭记事本后自动复查。'
    Start-Process notepad.exe -ArgumentList "`"$EnvFile`"" -Wait
    Invoke-Doctor
}

function Start-Gateway {
    if (-not (Test-Path -LiteralPath $EnvFile)) { Write-Host '还没有 dingtalk\.env，请先选择“3. 配置钉钉”。'; $global:LASTEXITCODE = 1; return }
    Start-Process (Join-Path $Root 'dingtalk\start.cmd')
    Write-Host '已在新窗口启动钉钉网关，关闭那个窗口即停止。'
}

function Invoke-Update {
    if (-not (Get-Command git.exe -ErrorAction SilentlyContinue)) { Write-Host '未找到 git，请先安装 Git for Windows。'; $global:LASTEXITCODE = 1; return }
    if (-not (Test-Path -LiteralPath (Join-Path $Root '.git'))) { Write-Host '当前目录不是 git 仓库，无法更新。'; $global:LASTEXITCODE = 1; return }
    Write-Host '正在从 GitHub 拉取最新版……'
    & git -C $Root pull --ff-only
    if ($LASTEXITCODE -ne 0) { return }
    # Run the freshly pulled manager so the repair step uses the new code.
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'manage.ps1') repair
}

function Invoke-Uninstall {
    Write-Host '卸载将会：'
    Write-Host '  - 请先在 Antigravity 禁用 Sidecar。卸载会停止从本目录启动的 Codex 等待和钉钉网关进程'
    Write-Host '  - 从 Codex 的 config.toml 移除 agy_bridge 注册，修改前自动备份'
    Write-Host ''
    if (-not (Confirm-Yes '确认卸载？')) { $global:LASTEXITCODE = 1; return }
    $a = @('-Uninstall')
    if (Confirm-Yes '同时清除状态？包括项目绑定、收件箱队列、上传的图片') { $a += '-PurgeState' }
    Invoke-Script 'setup.ps1' $a
    if ($LASTEXITCODE -ne 0) { return }
    Write-Host ''
    if (-not (Confirm-Yes "删除插件目录 $Root ？请先完全退出 Antigravity 和 Codex")) { return }
    # This script lives in the directory being removed, so a temp script deletes it after we exit.
    $bat = Join-Path $env:TEMP "codex-bridge-remove-$(Get-Random).cmd"
    $lines = @(
        '@echo off',
        'timeout /t 3 /nobreak >nul',
        "rmdir /s /q `"$Root`"",
        "if exist `"$Root`" echo Failed to remove `"$Root`". Close programs using it, then delete it manually. & pause",
        'del "%~f0"'
    )
    [IO.File]::WriteAllLines($bat, $lines, [Text.Encoding]::Default)
    Set-Location -LiteralPath $env:TEMP
    Start-Process $bat
    Write-Host '插件目录将在几秒后删除。'
    exit 0
}

function Invoke-Remote {
    Write-Host '已添加的远程机器：'
    Invoke-Script 'remote.ps1' @('-List')
    Write-Host ''
    $act = Read-Host 'a. 添加    r. 移除    直接回车. 返回'
    if ($act -ieq 'a') {
        Write-Host '前提：对方电脑已安装 codex-bridge，并且本机能用 ssh 免密登录对方。'
        $target = Read-Host '对方地址 用户名@IP，如 wudiz@100.108.53.86'
        $name = Read-Host '名称，小写字母/数字/连字符，如 serena'
        $a = @('-Add', '-Target', $target, '-Name', $name)
        if (Confirm-Yes '同时让本机 Codex 能给对方的 Antigravity 发消息？') { $a += '-WithCodexInbox' }
        Invoke-Script 'remote.ps1' $a
    } elseif ($act -ieq 'r') {
        $name = Read-Host '要移除的名称'
        Invoke-Script 'remote.ps1' @('-Remove', '-Name', $name)
    }
}

function Show-Menu {
    while ($true) {
        Clear-Host
        Write-Host '=================================================='
        Write-Host '  Codex Desktop Bridge 管理工具'
        Write-Host "  目录：$Root"
        if (-not $IsPluginDir) { Write-Host "  [注意] 当前不是 Antigravity 插件目录：$PluginDir" }
        Write-Host '=================================================='
        Write-Host '  1. 检查        运行自检 doctor'
        Write-Host '  2. 安装/修复   注册 agy_bridge、修复失效路径、更新依赖'
        Write-Host '  3. 配置钉钉    生成 dingtalk\.env 并安装依赖'
        Write-Host '  4. 启动钉钉    在新窗口启动钉钉网关'
        Write-Host '  5. 更新        拉取 GitHub 最新版并自动修复'
        Write-Host '  6. 卸载        停止进程、移除注册，可选清除状态和删除目录'
        Write-Host '  7. 远程机器    添加/移除通过 SSH 连接的另一台电脑'
        Write-Host '  0. 退出'
        Write-Host ''
        $choice = Read-Host '请输入编号'
        if ($null -eq $choice) { return }  # input stream ended
        switch ($choice) {
            '1' { Invoke-Doctor }
            '2' { Invoke-Repair }
            '3' { Invoke-DingTalk }
            '4' { Start-Gateway }
            '5' { Invoke-Update }
            '6' { Invoke-Uninstall }
            '7' { Invoke-Remote }
            '0' { return }
            default { continue }
        }
        Write-Host ''
        [void](Read-Host '按回车返回菜单')
    }
}

if ($Action) {
    switch ($Action.ToLower()) {
        'doctor' { Invoke-Doctor }
        'install' {
            Invoke-Repair
            Write-Host ''
            Write-Host "插件位于 $Root"
            Write-Host '请在 Antigravity 的 Customizations - Installed 确认插件已启用并新开对话，然后重启 Codex。'
        }
        'repair' { Invoke-Repair }
        'dingtalk' { Invoke-DingTalk }
        'start' { Start-Gateway }
        'update' { Invoke-Update }
        'uninstall' { Invoke-Uninstall }
        'remote' { Invoke-Remote }
        default {
            Write-Host '用法：manage.cmd [doctor|install|repair|dingtalk|start|update|uninstall|remote]'
            Write-Host '不带参数运行则显示菜单。'
            exit 1
        }
    }
    exit $LASTEXITCODE
}

Show-Menu
