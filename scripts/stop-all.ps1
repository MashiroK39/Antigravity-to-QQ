$ErrorActionPreference='Stop'
& (Join-Path $PSScriptRoot 'stop.ps1')
$projectRoot=Split-Path -Parent $PSScriptRoot
$qqStop=Join-Path $projectRoot 'runtime/snowcat/stop.ps1'
if(Test-Path -LiteralPath $qqStop) { & $qqStop }
Write-Output 'Stop checks completed for recorded project processes. Unrecorded instances still need verification. Antigravity remains under your control.'
