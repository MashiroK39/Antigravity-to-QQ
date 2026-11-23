$ErrorActionPreference='Stop'
& (Join-Path $PSScriptRoot 'stop.ps1')
$projectRoot=Split-Path -Parent $PSScriptRoot
$qqStop=Join-Path $projectRoot 'runtime/snowcat/stop.ps1'
if(Test-Path -LiteralPath $qqStop) { & $qqStop }
Write-Output 'Bridge and its isolated QQ adapter stopped. Antigravity remains under your control.'
