[CmdletBinding()]
param(
    [switch]$CopyCodexExe,
    [switch]$RegisterAgyBridge,
    [switch]$SetupDingTalk,
    [switch]$Force,
    [switch]$Uninstall,
    [switch]$PurgeState
)

$ErrorActionPreference = 'Stop'
if ($PurgeState -and !$Uninstall) { throw '-PurgeState requires -Uninstall.' }
if (!$Uninstall) {
    if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
        throw 'Install Node.js 20 or later and restart PowerShell.'
    }
    $nodeMajor = & node.exe -p "process.versions.node.split('.')[0]"
    if ($LASTEXITCODE -ne 0 -or [int]$nodeMajor -lt 20) {
        throw 'Node.js 20 or later is required.'
    }
}

$codexHome = if ($env:CODEX_HOME) { [IO.Path]::GetFullPath($env:CODEX_HOME) } else { Join-Path $env:USERPROFILE '.codex' }
$localExe = Join-Path $codexHome 'bin\codex.exe'
$config = Join-Path $codexHome 'config.toml'
$exists = Test-Path -LiteralPath $config -PathType Leaf
$text = if ($exists) { [IO.File]::ReadAllText($config) } else { '' }
$section = [regex]::Match($text, '(?ms)^[ \t]*\[[ \t]*mcp_servers\.agy_bridge[ \t]*\][^\r\n]*(?:\r?\n|\z).*?(?=^[ \t]*\[{1,2}[^\r\n]+\][ \t]*(?:#.*)?\r?$|\z)')
$launcher = Join-Path $PSScriptRoot 'dist\agy-run.cmd'
$command = 'command = ' + ($launcher | ConvertTo-Json -Compress)
$newText = $text
if ($Uninstall) {
    if ($section.Success) { $newText = $text.Remove($section.Index, $section.Length) }
} elseif ($section.Success) {
    $line = [regex]::Match($section.Value, '(?m)^[ \t]*command[ \t]*=[ \t]*(?<value>''[^''\r\n]*''|"(?:\\.|[^"\\\r\n])*")')
    $previous = $line.Groups['value'].Value
    if ($previous.StartsWith("'")) {
        $previous = $previous.Trim("'")
    } elseif ($previous) {
        $previous = ConvertFrom-Json -InputObject $previous
    }
    if (!$previous -or $previous.Replace('/', '\') -ne $launcher -or !(Test-Path -LiteralPath $launcher -PathType Leaf)) {
        Write-Warning "agy_bridge command missing or points elsewhere: '$previous'. Expected '$launcher'. Use -RegisterAgyBridge -Force to replace it."
        if ($Force) {
            if ($line.Success) {
                $index = $section.Index + $line.Index
                $newText = $text.Remove($index, $line.Length).Insert($index, $command)
            } elseif ($section.Value -match '(?m)^[ \t]*command\s*=') {
                throw 'Unsupported TOML command. Check config.toml manually.'
            } else {
                $newText = $text.Insert($section.Index + $section.Length, "`r`n$command`r`n")
            }
        }
    } else {
        Write-Host "agy_bridge already registered. Keeping $config unchanged."
    }
} elseif ($RegisterAgyBridge) {
    $newText += @"

[mcp_servers.agy_bridge]
$command
startup_timeout_sec = 30
tool_timeout_sec = 300

"@
}

if ($newText -cne $text) {
    [IO.Directory]::CreateDirectory($codexHome) | Out-Null
    if ($exists) {
        $backup = "$config.$(Get-Date -Format 'yyyyMMdd-HHmmss-fffffff').bak"
        [IO.File]::Copy($config, $backup, $false)
        Write-Host "Backup: $backup"
    }
    [IO.File]::WriteAllText($config, $newText, [Text.UTF8Encoding]::new($false))
    Write-Host "Updated $config"
}

function Stop-BridgeProcesses {
    $root = [regex]::Escape($PSScriptRoot.TrimEnd('\'))
    $prefix = '^\s*(?:"[^"]+"|\S+)\s+"?' + $root + '\\'
    $listener = $prefix + 'dist\\agy-mcp-server\.mjs"?\s+--listen(?:\s|$)'
    $waiter = $prefix + 'dist\\mcp-server\.mjs"?\s+(?:--ssh-target(?:=|\s+)\S+\s+)?--wait(?:\s|$)'
    $gateway = $prefix + 'dingtalk\\src\\index\.mjs"?(?:\s|$)'
    foreach ($proc in Get-CimInstance Win32_Process -Filter "Name = 'node.exe'") {
        $cmd = ([string]$proc.CommandLine).Replace('/', '\')
        if ($cmd -match $listener -or $cmd -match $waiter -or $cmd -match $gateway) {
            Write-Host "Stopping bridge node process $($proc.ProcessId)"
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
}

function Assert-BridgeTree([string]$Directory) {
    $item = Get-Item -LiteralPath $Directory -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Refusing to purge a file or linked directory: $Directory"
    }
    foreach ($child in Get-ChildItem -LiteralPath $Directory -Force) {
        if ($child.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Refusing to purge a linked path: $($child.FullName)"
        }
        if ($child.PSIsContainer) { Assert-BridgeTree $child.FullName }
    }
}

function Remove-BridgeState {
    $gemini = Join-Path $env:USERPROFILE '.gemini'
    $inbox = if ($env:AGY_BRIDGE_DIR) { $env:AGY_BRIDGE_DIR.Trim() } else { Join-Path $gemini 'agy-bridge' }
    $state = if ($env:CODEX_BRIDGE_STATE_DIR) { $env:CODEX_BRIDGE_STATE_DIR.Trim() } else { Join-Path $gemini 'codex-bridge' }
    $targets = @($inbox, $state, (Join-Path $codexHome 'bridge-uploads'))
    $verified = @()
    foreach ($target in $targets) {
        if (!$target -or $target -notmatch '^[a-z]:[\\/]') { throw "Expected a local absolute state path: $target" }
        $full = [IO.Path]::GetFullPath($target).TrimEnd('\')
        if (!(Test-Path -LiteralPath $full)) { continue }
        $actual = (Resolve-Path -LiteralPath $full).ProviderPath.TrimEnd('\')
        if ($actual -ne $full -or $full.Length -le 3) { throw "Unsafe state path: $full" }
        foreach ($protected in @($env:USERPROFILE, $gemini, $codexHome, $PSScriptRoot, $env:TEMP)) {
            if (("$protected\").StartsWith("$full\", [StringComparison]::OrdinalIgnoreCase)) {
                throw "Refusing to remove protected directory: $full"
            }
        }
        # Custom state roots may point at a shared directory by mistake.
        if (($env:CODEX_BRIDGE_STATE_DIR -and $target -eq $state) -or ($env:AGY_BRIDGE_DIR -and $target -eq $inbox)) {
            foreach ($entry in Get-ChildItem -LiteralPath $actual -Force) {
                if ($entry.Name -notmatch '^(sessions|queues|uploads|sessions\.json|threads\.json)(\..*tmp.*)?$') {
                    throw "Unexpected content in state directory: $($entry.FullName)"
                }
            }
        }
        Assert-BridgeTree $actual
        Write-Host "Purge: $actual"
        $verified += $actual
    }
    foreach ($directory in $verified | Select-Object -Unique) {
        Remove-Item -LiteralPath $directory -Recurse -Force
    }
}

if ($Uninstall) {
    Stop-BridgeProcesses
    if ($PurgeState) { Remove-BridgeState }
    Write-Host "Uninstalled. The plugin directory and $localExe are not deleted."
    exit 0
}

if ($CopyCodexExe -and -not (Test-Path -LiteralPath $localExe)) {
    $source = $env:CODEX_EXE
    if (-not $source) {
        $app = Get-AppxPackage OpenAI.Codex | Select-Object -First 1
        if ($app) { $source = Join-Path $app.InstallLocation 'app\resources\codex.exe' }
    }
    if ($source -match '\\WindowsApps\\' -and (Test-Path -LiteralPath $source -PathType Leaf)) {
        [IO.Directory]::CreateDirectory((Split-Path -Parent $localExe)) | Out-Null
        [IO.File]::Copy($source, $localExe, $false)
        Write-Host "Copied codex.exe to $localExe"
    } else {
        Write-Warning 'No WindowsApps copy selected. Skipping copy.'
    }
}

if ($SetupDingTalk) {
    $dt = Join-Path $PSScriptRoot 'dingtalk'
    $target = Join-Path $dt '.env'
    if (-not (Test-Path -LiteralPath $target)) {
        [IO.File]::Copy((Join-Path $dt '.env.example'), $target, $false)
    }
    Push-Location -LiteralPath $dt
    try {
        & npm.cmd install
        if ($LASTEXITCODE -ne 0) { throw 'DingTalk npm install failed.' }
    } finally {
        Pop-Location
    }
}

& node.exe (Join-Path $PSScriptRoot 'dist\doctor.mjs')
exit $LASTEXITCODE
