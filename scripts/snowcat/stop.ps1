# Installed as runtime/snowcat/stop.ps1. Only stop this deployment's verified tree.
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$recordPath = Join-Path $PSScriptRoot 'process.json'
if (-not (Test-Path -LiteralPath $recordPath)) { Write-Output 'No isolated QQ process record; no process was stopped.'; return }
$saved = Get-Content -LiteralPath $recordPath -Raw -Encoding UTF8 | ConvertFrom-Json
$exe = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'qq/QQ.exe'))
if ([IO.Path]::GetFullPath([string]$saved.exe) -ne $exe) { throw 'Unexpected isolated QQ executable record.' }
function ConvertTo-StopStartTicks($Value) {
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().Ticks }
    return [DateTime]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime().Ticks
}
$stamp = ConvertTo-StopStartTicks $saved.started
$parent = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
if ((-not $parent -or $parent.Path -ne $exe -or $parent.StartTime.ToUniversalTime().Ticks -ne $stamp) -and -not (Get-Process QQ -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })) {
    Remove-Item -LiteralPath $recordPath
    Write-Output 'Isolated QQ is already stopped. Removed only its stale process record.'
    return
}
& (Join-Path $projectRoot 'scripts/qq-logout.ps1') -ProjectRoot $projectRoot -CheckOnly | Out-Null
$parent = Get-Process -Id $saved.pid -ErrorAction Stop
if ($parent.Path -ne $exe -or $parent.StartTime.ToUniversalTime().Ticks -ne $stamp) { throw 'Isolated QQ identity changed; nothing was stopped.' }
$targets = @(@{Id=[int]$parent.Id;Ticks=$stamp})
$ids = @([int]$parent.Id)
$all = @(Get-CimInstance Win32_Process -Filter "Name='QQ.exe'")
do {
    $added = $false
    foreach ($entry in $all) {
        if ($entry.ExecutablePath -eq $exe -and $ids -contains [int]$entry.ParentProcessId -and $ids -notcontains [int]$entry.ProcessId) {
            $child = Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
            if ($child -and $child.Path -eq $exe -and $child.StartTime.ToUniversalTime().Ticks -ge $stamp -and [math]::Abs($child.StartTime.ToUniversalTime().Ticks - (ConvertTo-StopStartTicks $entry.CreationDate)) -lt 10) {
                $targets += @{Id=[int]$child.Id;Ticks=$child.StartTime.ToUniversalTime().Ticks}
                $ids += [int]$child.Id
                $added = $true
            } else { throw 'An isolated child process changed during verification; nothing was stopped.' }
        }
    }
} while ($added)
if ($all | Where-Object { $_.ExecutablePath -eq $exe -and $ids -notcontains [int]$_.ProcessId }) { throw 'An unverified project QQ instance is running; nothing was stopped.' }
foreach ($target in $targets) {
    $current = Get-Process -Id $target.Id -ErrorAction SilentlyContinue
    if ($current -and $current.Path -eq $exe -and $current.StartTime.ToUniversalTime().Ticks -eq $target.Ticks) {
        Stop-Process -Id $current.Id -ErrorAction Stop
        Wait-Process -Id $current.Id -Timeout 10 -ErrorAction SilentlyContinue
    }
}
if (Get-Process QQ -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe }) { throw 'An isolated QQ process remains. Inspect it before restarting.' }
Remove-Item -LiteralPath $recordPath
Write-Output 'Isolated QQ stopped. Other QQ installations were not stopped.'
