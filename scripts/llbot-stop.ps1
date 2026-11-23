$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $projectRoot 'runtime/llbot'
$pidFile = Join-Path $runtimeDir 'process.json'
if (-not (Test-Path -LiteralPath $pidFile)) { Write-Output 'No LLBot process record.'; exit 0 }
$saved = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
$process = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
if (-not $process) { Write-Output 'LLBot is already stopped.'; exit 0 }
$expectedExe = [IO.Path]::GetFullPath((Join-Path $runtimeDir 'bin/llbot/node.exe'))
$expectedStart = ([DateTime]$saved.startedAt).ToUniversalTime()
if ($process.Path -ne $expectedExe -or $process.StartTime.ToUniversalTime().Ticks -ne $expectedStart.Ticks) {
    throw 'Process identity changed; refusing to stop an unrelated process.'
}
Stop-Process -Id $process.Id
Write-Output "Stopped LLBot PID $($process.Id)."
