[CmdletBinding()]
param(
    [switch]$Add,
    [switch]$Remove,
    [switch]$List,
    [string]$Target,
    [string]$Name,
    [switch]$WithCodexInbox,
    [string]$PluginsDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins'),
    [string]$SshExe = 'ssh.exe'
)

$ErrorActionPreference = 'Stop'
$codexHome = if ($env:CODEX_HOME) { [IO.Path]::GetFullPath($env:CODEX_HOME) } else { Join-Path $env:USERPROFILE '.codex' }
$config = Join-Path $codexHome 'config.toml'
$utf8 = New-Object Text.UTF8Encoding($false)

function Invoke-Ssh([string]$Command) {
    $psi = New-Object Diagnostics.ProcessStartInfo $SshExe
    # Raw argument string: Windows PowerShell 5.1 drops embedded quotes when calling native commands.
    $psi.Arguments = "-o BatchMode=yes -o ConnectTimeout=10 $Target `"$($Command.Replace('"', '\"'))`""
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = $utf8
    $p = [Diagnostics.Process]::Start($psi)
    $out = $p.StandardOutput.ReadToEnd()
    $err = $p.StandardError.ReadToEnd()
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { throw "ssh $Target failed ($($p.ExitCode)): $($err.Trim())" }
    # Windows sshd runs commands via cmd /c, which leaks the outer quote into echo output (e.g. C:\Users\x").
    return $out.Trim().TrimEnd('"').Trim()
}

function Get-SectionMatch([string]$Text, [string]$Key) {
    [regex]::Match($Text, '(?ms)^[ \t]*\[[ \t]*mcp_servers\.' + [regex]::Escape($Key) + '[ \t]*\][^\r\n]*(?:\r?\n|\z).*?(?=^[ \t]*\[{1,2}[^\r\n]+\][ \t]*(?:#.*)?\r?$|\z)')
}

function Save-Config([string]$Text) {
    [IO.Directory]::CreateDirectory($codexHome) | Out-Null
    if (Test-Path -LiteralPath $config) {
        $backup = "$config.$(Get-Date -Format 'yyyyMMdd-HHmmss-fffffff').bak"
        [IO.File]::Copy($config, $backup, $false)
        Write-Host "Backup: $backup"
    }
    [IO.File]::WriteAllText($config, $Text, $utf8)
}

function Assert-Name {
    if ($Name -notmatch '^[a-z0-9][a-z0-9-]{0,30}$') { throw '名称只能用小写字母、数字和连字符，如 serena。' }
}

if (-not ($Add -or $Remove -or $List)) { $List = $true }
$configText = if (Test-Path -LiteralPath $config) { [IO.File]::ReadAllText($config) } else { '' }

if ($List) {
    $found = $false
    foreach ($dir in Get-ChildItem -LiteralPath $PluginsDir -Directory -Filter 'codex-bridge-*' -ErrorAction SilentlyContinue) {
        $mcpFile = Join-Path $dir.FullName 'mcp_config.json'
        if (-not (Test-Path -LiteralPath $mcpFile)) { continue }
        $server = ((Get-Content -LiteralPath $mcpFile -Raw -Encoding UTF8 | ConvertFrom-Json).mcpServers.PSObject.Properties | Select-Object -First 1).Value
        if ($server.command -ne 'ssh') { continue }
        $found = $true
        $remoteName = $dir.Name.Substring('codex-bridge-'.Length)
        $remoteTarget = @($server.args | Where-Object { $_ -match '^[^-\s][^\s]*@' })[0]
        $inbox = if ((Get-SectionMatch $configText "agy_bridge_$($remoteName.Replace('-', '_'))").Success) { '，本机 Codex 可发消息给对方 Antigravity' } else { '' }
        Write-Host "  $remoteName -> $remoteTarget$inbox"
    }
    if (-not $found) { Write-Host '  （还没有远程机器）' }
}

if ($Add) {
    Assert-Name
    if ($Target -notmatch '^[A-Za-z0-9._-]+@[A-Za-z0-9.:_-]+$') { throw '地址格式应为 用户名@IP，如 wudiz@100.108.53.86。' }
    $id = $Name.Replace('-', '_')

    Write-Host "测试 ssh 免密登录 $Target ..."
    $remoteHome = @((Invoke-Ssh 'cmd /c echo %USERPROFILE%') -split "`r?`n")[-1].Trim()
    $remotePlugin = "$remoteHome\.gemini\config\plugins\codex-bridge"
    # shortcut: remote paths with spaces are rejected; quoting through ssh + cmd /c is unreliable. Upgrade if such hosts appear.
    if ($remotePlugin -match '\s') { throw "对方插件路径含空格，暂不支持：$remotePlugin" }

    try { $remoteJson = Invoke-Ssh "cmd /c type $remotePlugin\plugin.json" }
    catch { throw "对方未安装 codex-bridge（$remotePlugin）。请先在对方电脑运行 manage.cmd 安装。" }
    $remoteVersion = [regex]::Match($remoteJson, '"version"\s*:\s*"([^"]+)"').Groups[1].Value
    if (-not $remoteVersion) { $remoteVersion = '0.0.0' }
    $localVersion = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'plugin.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    Write-Host "对方 codex-bridge 版本 $remoteVersion，本机 $localVersion"
    if ([version]$remoteVersion -lt [version]$localVersion) { Write-Warning '对方版本较旧，建议在对方电脑运行 manage.cmd 选择“更新”。' }

    $dir = Join-Path $PluginsDir "codex-bridge-$Name"
    [IO.Directory]::CreateDirectory($dir) | Out-Null
    $tools = [ordered]@{}
    foreach ($tool in 'codex_ask', 'codex_wait', 'codex_list_threads', 'codex_bind_thread', 'codex_unbind_thread') { $tools[$tool] = @{ eager = $true } }
    $mcp = [ordered]@{ mcpServers = [ordered]@{ "codex_bridge_$id" = [ordered]@{
        command = 'ssh'
        args = @('-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', $Target, "$remotePlugin\dist\run.cmd --ssh-target $Target")
        tools = $tools
    } } }
    $plugin = [ordered]@{
        name = "codex-bridge-$Name"
        displayName = "Codex Bridge ($Name)"
        version = $localVersion
        description = "Remote SSH bridge to Codex Desktop on $Target. Generated by codex-bridge remote.ps1."
    }
    [IO.File]::WriteAllText((Join-Path $dir 'mcp_config.json'), ($mcp | ConvertTo-Json -Depth 8), $utf8)
    [IO.File]::WriteAllText((Join-Path $dir 'plugin.json'), ($plugin | ConvertTo-Json), $utf8)
    Write-Host "已生成 Antigravity 插件：$dir"

    if ($WithCodexInbox) {
        $remoteRun = Invoke-Ssh "cmd /c if exist $remotePlugin\dist\agy-run.cmd echo yes"
        if ($remoteRun -ne 'yes') { throw "对方缺少 $remotePlugin\dist\agy-run.cmd" }
        $key = "agy_bridge_$id"
        if ((Get-SectionMatch $configText $key).Success) {
            Write-Host "config.toml 已有 [mcp_servers.$key]，保持不变。"
        } else {
            $section = "`r`n[mcp_servers.$key]`r`ncommand = `"ssh`"`r`nargs = [`"-o`", `"BatchMode=yes`", `"-o`", `"ServerAliveInterval=30`", `"$Target`", '$remotePlugin\dist\agy-run.cmd']`r`nstartup_timeout_sec = 30`r`ntool_timeout_sec = 300`r`n"
            Save-Config ($configText + $section)
            Write-Host "已在 $config 添加 [mcp_servers.$key]"
        }
    }
    Write-Host '完成。请重启 Antigravity（新开对话）；若添加了 Codex 收件箱，也请重启 Codex。'
}

if ($Remove) {
    Assert-Name
    $dir = Join-Path $PluginsDir "codex-bridge-$Name"
    if (Test-Path -LiteralPath $dir) {
        Get-ChildItem -LiteralPath $dir -Force | Remove-Item -Recurse -Force
        Remove-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $dir) { Write-Warning "插件文件已删除，空目录被 Antigravity 占用，重启后可手动删除：$dir" } else { Write-Host "已删除 $dir" }
    } else {
        Write-Host "没有找到插件目录 $dir"
    }
    $key = "agy_bridge_$($Name.Replace('-', '_'))"
    $section = Get-SectionMatch $configText $key
    if ($section.Success) {
        Save-Config ($configText.Remove($section.Index, $section.Length))
        Write-Host "已从 $config 移除 [mcp_servers.$key]"
    }
    Write-Host '完成。请重启 Antigravity 和 Codex。'
}
