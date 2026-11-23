param([ValidatePattern('^$|^[0-9]{5,20}$')][string]$BotQQ = '')
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$runtimeDir = Join-Path $projectRoot 'runtime/llbot'
$llbotDir = Join-Path $runtimeDir 'bin/llbot'
$nodeExe = Join-Path $llbotDir 'node.exe'
$scriptPath = Join-Path $llbotDir 'llbot.js'
$pidFile = Join-Path $runtimeDir 'process.json'
if (-not (Test-Path -LiteralPath $nodeExe)) { throw 'LLBot runtime is missing.' }
if (-not (Test-Path -LiteralPath (Join-Path $llbotDir 'data/webui_token.txt'))) {
    throw 'Run scripts/llbot-configure.ps1 before starting LLBot.'
}
if (Test-Path -LiteralPath $pidFile) {
    $saved = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $existing = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
    if ($existing -and $existing.Path -eq $nodeExe -and $existing.StartTime.ToUniversalTime().ToString('o') -eq $saved.startedAt) {
        Write-Output "LLBot is already running (PID $($existing.Id))."
        exit 0
    }
}
$logDir = Join-Path $runtimeDir 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$arguments = @('llbot.js')
if ($BotQQ) { $arguments += @('--qq', $BotQQ) }
# Omitting --pmhq-port deliberately selects the shipped Direct protocol implementation.
$process = Start-Process -FilePath $nodeExe -ArgumentList $arguments -WorkingDirectory $llbotDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'stdout.log') -RedirectStandardError (Join-Path $logDir 'stderr.log')
$record = @{ pid = $process.Id; startedAt = $process.StartTime.ToUniversalTime().ToString('o'); executable = $nodeExe; script = $scriptPath }
$record | ConvertTo-Json | Set-Content -LiteralPath $pidFile -Encoding UTF8
Write-Output "LLBot started in Direct mode (PID $($process.Id)). Open http://127.0.0.1:18302 to complete service authorization and QQ login."
