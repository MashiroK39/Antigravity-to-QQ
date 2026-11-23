param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
function ConvertTo-ProcessStartUtcTicks($Value) {
    if ($null -eq $Value) { throw 'Process record is missing its start time.' }
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().Ticks }
    if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime.Ticks }
    return [DateTime]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime().Ticks
}
$projectRoot = Split-Path -Parent $PSScriptRoot
$nodeExe = [IO.Path]::GetFullPath((Get-Command node.exe -ErrorAction Stop).Source)
. (Join-Path $PSScriptRoot 'runtime-config.ps1')
$settings = Get-BridgeRuntimeConfig -ProjectRoot $projectRoot
$dataDir = $settings.dataDir
$pidFile = Join-Path $dataDir 'bridge-process.json'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$alreadyRunning = $false
if (Test-Path -LiteralPath $pidFile) {
    $saved = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $existing = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
    $alreadyRunning = $existing -and $existing.Path -eq $nodeExe -and $existing.StartTime.ToUniversalTime().Ticks -eq (ConvertTo-ProcessStartUtcTicks $saved.startedAt)
}
if (-not $alreadyRunning) {
    Push-Location $projectRoot
    try { & npm.cmd run build; if ($LASTEXITCODE -ne 0) { throw 'Build failed.' } } finally { Pop-Location }
    $process = Start-Process -FilePath $nodeExe -ArgumentList 'dist/main.js' -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dataDir 'bridge.stdout.log') -RedirectStandardError (Join-Path $dataDir 'bridge.stderr.log')
    @{pid=$process.Id;startedAt=$process.StartTime.ToUniversalTime().ToString('o');executable=$nodeExe} | ConvertTo-Json | Set-Content -LiteralPath $pidFile -Encoding UTF8
    Start-Sleep -Milliseconds 800
    $process.Refresh()
    if ($process.HasExited) { throw 'Bridge exited. Check data/bridge.stderr.log.' }
}
Write-Output 'Bridge started on loopback. Use scripts/open-dashboard.ps1 to manage it.'
if (-not $NoBrowser) { & (Join-Path $PSScriptRoot 'open-dashboard.ps1') }
