param([switch]$NoBrowser)
$ErrorActionPreference = 'Stop'
function ConvertTo-ProcessStartUtcTicks($Value) {
    if ($null -eq $Value) { throw 'Process record is missing its start time.' }
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().Ticks }
    if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime.Ticks }
    return [DateTime]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime().Ticks
}
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'runtime-config.ps1')
$nodeExe = [IO.Path]::GetFullPath((Get-BridgeNodeExecutable -ProjectRoot $projectRoot))
$settings = Get-BridgeRuntimeConfig -ProjectRoot $projectRoot
$dataDir = $settings.dataDir
$pidFile = Join-Path $dataDir 'bridge-process.json'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$alreadyRunning = $false
if (Test-Path -LiteralPath $pidFile) {
    if ((Get-Item -LiteralPath $pidFile -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing a linked Bridge process record.' }
    $saved = Get-Content -LiteralPath $pidFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $existing = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
    $alreadyRunning = $existing -and $existing.Path -eq $nodeExe -and $existing.StartTime.ToUniversalTime().Ticks -eq (ConvertTo-ProcessStartUtcTicks $saved.startedAt)
}
if (-not $alreadyRunning) {
    function Assert-BridgePortsFree {
        $occupied = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.LocalPort -in @($settings.port, $settings.onebotPort) })
        if ($occupied.Count) {
            $portsText = ($occupied | ForEach-Object { $_.LocalPort } | Sort-Object -Unique) -join ', '
            $ownersText = ($occupied | ForEach-Object { $_.OwningProcess } | Sort-Object -Unique) -join ', '
            throw "Bridge ports are already occupied (ports: $portsText; PIDs: $ownersText). Verify and stop the old instance first. Existing process record was not changed."
        }
    }
    Assert-BridgePortsFree
    Push-Location $projectRoot
    try { & npm.cmd run build; if ($LASTEXITCODE -ne 0) { throw 'Build failed.' } } finally { Pop-Location }
    Assert-BridgePortsFree
    $process = Start-Process -FilePath $nodeExe -ArgumentList 'dist/main.js' -WorkingDirectory $projectRoot -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $dataDir 'bridge.stdout.log') -RedirectStandardError (Join-Path $dataDir 'bridge.stderr.log')
    $startedTicks = $null
    $temporaryRecord = $null
    try {
        $process.Refresh()
        if ($process.HasExited) { throw 'Bridge exited. Check data/bridge.stderr.log. Previous process record was retained.' }
        $startedTicks = $process.StartTime.ToUniversalTime().Ticks
        $portsReady = $false
        for ($attempt = 0; $attempt -lt 40; $attempt++) {
            $process.Refresh()
            if ($process.HasExited) { throw 'Bridge exited. Check data/bridge.stderr.log. Previous process record was retained.' }
            $ownedPorts = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object {
                $_.OwningProcess -eq $process.Id -and $_.LocalPort -in @($settings.port, $settings.onebotPort)
            } | Select-Object -ExpandProperty LocalPort -Unique)
            if ($ownedPorts.Count -eq 2) { $portsReady = $true; break }
            Start-Sleep -Milliseconds 200
        }
        $process.Refresh()
        if (-not $portsReady -or $process.HasExited) { throw 'Bridge did not bind both configured ports. Previous process record was retained; check its startup logs.' }
        $current = Get-Process -Id $process.Id -ErrorAction SilentlyContinue
        if (-not $current -or $current.Path -ne $nodeExe -or $current.StartTime.ToUniversalTime().Ticks -ne $startedTicks) {
            throw 'Bridge startup process identity changed. Previous process record was retained.'
        }
        # Publish only after this process owns both ports; a failed attempt must
        # not overwrite the record that stop.ps1 relies on for the older service.
        $temporaryRecord = $pidFile + '.' + [Guid]::NewGuid().ToString('N') + '.tmp'
        $record = @{pid=$process.Id;startedAt=$process.StartTime.ToUniversalTime().ToString('o');executable=$nodeExe} | ConvertTo-Json
        [IO.File]::WriteAllText($temporaryRecord, $record, (New-Object Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $temporaryRecord -Destination $pidFile -Force
    } catch {
        # Clean up only the process this invocation created and still verifies.
        if ($null -ne $startedTicks) {
            $current = Get-Process -Id $process.Id -ErrorAction SilentlyContinue
            if ($current -and $current.Path -eq $nodeExe -and $current.StartTime.ToUniversalTime().Ticks -eq $startedTicks) {
                Stop-Process -Id $current.Id -ErrorAction Stop
            }
        }
        throw
    } finally {
        if ($temporaryRecord -and (Test-Path -LiteralPath $temporaryRecord)) { Remove-Item -LiteralPath $temporaryRecord -Force }
    }
}
Write-Output 'Bridge started on loopback. Use scripts/open-dashboard.ps1 to manage it.'
if (-not $NoBrowser) { & (Join-Path $PSScriptRoot 'open-dashboard.ps1') }
