# Installed verbatim as runtime/snowcat/start.ps1. Keep the template in source.
$ErrorActionPreference = 'Stop'
function ConvertTo-ProcessStartUtcTicks($Value) {
    if ($null -eq $Value) { throw 'Process record is missing its start time.' }
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().Ticks }
    return [DateTime]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime().Ticks
}
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$portableNode = Join-Path $projectRoot 'runtime/tools/node-v24.11.1-win-x64'
if (-not (Get-Command node.exe -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath (Join-Path $portableNode 'node.exe'))) {
    $env:PATH = $portableNode + [IO.Path]::PathSeparator + $env:PATH
}
. (Join-Path $projectRoot 'scripts/runtime-config.ps1')
$settings = Get-BridgeRuntimeConfig -ProjectRoot $projectRoot
$targetExe = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'qq/QQ.exe'))
$recordPath = Join-Path $PSScriptRoot 'process.json'
if (Test-Path -LiteralPath $recordPath) {
    try {
        $saved = Get-Content -LiteralPath $recordPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $existing = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
        if ($existing -and $existing.Path -eq $targetExe -and [IO.Path]::GetFullPath([string]$saved.exe) -eq $targetExe -and $existing.StartTime.ToUniversalTime().Ticks -eq (ConvertTo-ProcessStartUtcTicks $saved.started)) {
            Write-Output 'Isolated QQ is already running; verified its process identity.'
            return
        }
    } catch { }
}
if (Get-Process QQ -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $targetExe }) {
    throw 'An unverified instance of the project QQ is already running. Inspect runtime/snowcat/process.json before retrying.'
}
& (Join-Path $PSScriptRoot 'configure.ps1')
if (-not (Test-Path -LiteralPath $targetExe)) { throw 'Isolated QQ.exe is missing. Run scripts/install-snowcat.ps1.' }
New-Item -ItemType Directory -Path (Join-Path $PSScriptRoot 'logs') -Force | Out-Null
& (Join-Path $projectRoot 'scripts/snowcat/clear-code-cache.ps1') -ProjectRoot $projectRoot
Remove-Item Env:NAPCAT_QUICK_ACCOUNT -ErrorAction SilentlyContinue
Remove-Item Env:NAPCAT_QUICK_PASSWORD -ErrorAction SilentlyContinue
Remove-Item Env:NAPCAT_QUICK_PASSWORD_MD5 -ErrorAction SilentlyContinue
$qqDir = Join-Path $PSScriptRoot 'qq'
$env:NAPCAT_WORKDIR = Join-Path $PSScriptRoot 'data'
$env:NAPCAT_QQ_DATA_PATH = $settings.qqDataDir
$env:AGY_QQ_EVENT_LOCAL_IMAGES = '1'
$env:NAPCAT_DISABLE_FFMPEG_DOWNLOAD = '1'
$env:NAPCAT_DISABLE_MULTI_PROCESS = '1'
$env:NAPCAT_DISABLE_PIPE = '1'
$env:NAPCAT_DISABLE_TIME_SYNC = '1'
$env:NAPCAT_DISABLE_BYPASS = '1'
$env:SC_V8_DUMP = '0'
$env:SC_V8_DIR = Join-Path $PSScriptRoot 'logs'
$env:SC_V8_PATCH = Join-Path $qqDir 'snowcat-boot.js'
$env:SC_V8_MATCH = 'internal_index'
$process = Start-Process -FilePath $targetExe -ArgumentList @('--enable-logging', ('--user-data-dir="' + (Join-Path $PSScriptRoot 'qq-profile') + '"')) -WorkingDirectory $qqDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $PSScriptRoot 'logs/stdout.log') -RedirectStandardError (Join-Path $PSScriptRoot 'logs/stderr.log')
@{ pid = $process.Id; started = $process.StartTime.ToUniversalTime().ToString('o'); exe = $targetExe } | ConvertTo-Json | Set-Content -LiteralPath $recordPath -Encoding utf8
Write-Output 'Isolated QQ started. Complete QQ login in the local dashboard.'
Write-Output ('SnowCat WebUI: http://127.0.0.1:' + $settings.qqAdapter.webuiPort + '/webui/')
