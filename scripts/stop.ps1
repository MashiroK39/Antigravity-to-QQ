$ErrorActionPreference = 'Stop'
function ConvertTo-ProcessStartUtcTicks($Value) {
    if ($null -eq $Value) { throw 'Process record is missing its start time.' }
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().Ticks }
    if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime.Ticks }
    return [DateTime]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime().Ticks
}
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'runtime-config.ps1')
# Stopping must remain possible even if the user is fixing an invalid config.
$settings = Get-BridgeRuntimeConfig -ProjectRoot $projectRoot -DataDirectoryOnly
$pidFile = Join-Path $settings.dataDir 'bridge-process.json'
if (-not (Test-Path -LiteralPath $pidFile)) { Write-Output 'Bridge process record not found.'; exit 0 }
$saved = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
$process = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
if ($process -and $process.Path -eq [IO.Path]::GetFullPath($saved.executable) -and $process.StartTime.ToUniversalTime().Ticks -eq (ConvertTo-ProcessStartUtcTicks $saved.startedAt)) {
    Stop-Process -Id $process.Id
    Write-Output 'Bridge stopped. Any interrupted task will require review on restart.'
} else { Write-Output 'Recorded bridge process is no longer running.' }
