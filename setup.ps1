[CmdletBinding()]
param(
    [switch]$CopyCodexExe,
    [switch]$RegisterAgyBridge,
    [switch]$SetupDingTalk
)

$ErrorActionPreference = 'Stop'
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue)) {
    throw 'Install Node.js 20 or later and restart PowerShell.'
}
$nodeMajor = & node.exe -p "process.versions.node.split('.')[0]"
if ($LASTEXITCODE -ne 0 -or [int]$nodeMajor -lt 20) {
    throw 'Node.js 20 or later is required.'
}

$codexHome = if ($env:CODEX_HOME) { [IO.Path]::GetFullPath($env:CODEX_HOME) } else { Join-Path $HOME '.codex' }
$localExe = Join-Path $codexHome 'bin\codex.exe'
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

if ($RegisterAgyBridge) {
    $config = Join-Path $codexHome 'config.toml'
    $exists = Test-Path -LiteralPath $config -PathType Leaf
    $text = if ($exists) { [IO.File]::ReadAllText($config) } else { '' }
    if ($text -match '(?m)^[ \t]*\[\s*mcp_servers\.agy_bridge\s*\]') {
        Write-Host "agy_bridge already registered. Keeping $config unchanged."
    } else {
        [IO.Directory]::CreateDirectory($codexHome) | Out-Null
        if ($exists) {
            $backup = "$config.$(Get-Date -Format 'yyyyMMdd-HHmmss-fff').bak"
            [IO.File]::Copy($config, $backup, $false)
            Write-Host "Backup: $backup"
        }
        $command = (Join-Path $PSScriptRoot 'dist\agy-run.cmd') | ConvertTo-Json -Compress
        $section = @"

[mcp_servers.agy_bridge]
command = $command
startup_timeout_sec = 30
tool_timeout_sec = 300

"@
        [IO.File]::AppendAllText($config, $section, [Text.UTF8Encoding]::new($false))
        Write-Host "Registered agy_bridge in $config"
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
