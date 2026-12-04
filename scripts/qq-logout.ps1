param([Parameter(Mandatory = $true)][string]$ProjectRoot, [switch]$CheckOnly)
$ErrorActionPreference = 'Stop'

# Called only after the local WebUI has disabled and confirmed automatic login.
# Never use a global taskkill: this deployment is separate from the user's QQ.
function ConvertTo-ProcessStartUtcTicks($Value) {
    if ($null -eq $Value) { throw 'Missing process creation time.' }
    if ($Value -is [DateTime]) { return $Value.ToUniversalTime().Ticks }
    if ($Value -is [DateTimeOffset]) { return $Value.UtcDateTime.Ticks }
    return [DateTime]::Parse([string]$Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime().Ticks
}

$rootPath = [IO.Path]::GetFullPath($ProjectRoot)
. (Join-Path $rootPath 'scripts/runtime-config.ps1')
$settings = Get-BridgeRuntimeConfig -ProjectRoot $rootPath
$runtimePath = [IO.Path]::GetFullPath((Join-Path $rootPath 'runtime\snowcat'))
$targetExe = [IO.Path]::GetFullPath((Join-Path $runtimePath 'qq\QQ.exe'))
$saved = Get-Content -LiteralPath (Join-Path $runtimePath 'process.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ([IO.Path]::GetFullPath([string]$saved.exe) -ne $targetExe) { throw 'Unexpected isolated QQ executable record.' }
$rootProcess = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
if (-not $rootProcess -or $rootProcess.Path -ne $targetExe -or $rootProcess.StartTime.ToUniversalTime().Ticks -ne (ConvertTo-ProcessStartUtcTicks $saved.started)) {
    throw 'Cannot verify the recorded isolated QQ process identity.'
}

# Record only descendants of the verified root whose executable is also the
# isolated QQ.exe. Capture creation time and check it again immediately before stop.
$rootStartedTicks = $rootProcess.StartTime.ToUniversalTime().Ticks
$targets = @(@{ Id = [int]$rootProcess.Id; StartedTicks = $rootStartedTicks })
$descendantIds = @([int]$rootProcess.Id)
$allQQ = @(Get-CimInstance Win32_Process -Filter "Name='QQ.exe'")
# Other installations can run alongside this deployment. They are neither
# candidates for stopping nor a reason to reject the isolated restart.
do {
    $added = $false
    foreach ($entry in $allQQ) {
        if ($entry.ExecutablePath -eq $targetExe -and $descendantIds -contains [int]$entry.ParentProcessId -and $descendantIds -notcontains [int]$entry.ProcessId) {
            $candidate = Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
            if ($candidate -and $candidate.Path -eq $targetExe) {
                $startedTicks = $candidate.StartTime.ToUniversalTime().Ticks
                $cimStartedTicks = ConvertTo-ProcessStartUtcTicks $entry.CreationDate
                # WMI creation timestamps have microsecond precision, whereas
                # Process.StartTime retains 100 ns ticks. Compare within one us.
                if ([math]::Abs($startedTicks - $cimStartedTicks) -ge 10 -or $startedTicks -lt $rootStartedTicks) {
                    throw 'A QQ child process changed during identity verification.'
                }
                $targets += @{ Id = [int]$candidate.Id; StartedTicks = $startedTicks }
                $descendantIds += [int]$candidate.Id
                $added = $true
            }
        }
    }
} while ($added)
$rootRecheck = Get-Process -Id $rootProcess.Id -ErrorAction SilentlyContinue
if (-not $rootRecheck -or $rootRecheck.Path -ne $targetExe -or $rootRecheck.StartTime.ToUniversalTime().Ticks -ne $rootStartedTicks) {
    throw 'The isolated QQ process changed during identity verification.'
}
if ($allQQ | Where-Object { $_.ExecutablePath -eq $targetExe -and $descendantIds -notcontains [int]$_.ProcessId }) {
    throw 'Another instance of the isolated QQ executable is running; refusing to stop it.'
}
if ($CheckOnly) {
    Write-Output 'Verified the isolated QQ process identities. No processes or settings were changed.'
    return
}

# Stop the parent first so that it cannot create replacement child processes.
foreach ($target in $targets) {
    $current = Get-Process -Id $target.Id -ErrorAction SilentlyContinue
    if ($current -and $current.Path -eq $targetExe -and $current.StartTime.ToUniversalTime().Ticks -eq $target.StartedTicks) {
        Stop-Process -Id $current.Id -ErrorAction Stop
        Wait-Process -Id $current.Id -Timeout 10 -ErrorAction SilentlyContinue
    }
}
if (Get-Process QQ -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $targetExe }) {
    throw 'An isolated QQ process remains; refusing to start another instance.'
}

# No account/password inherited from the bridge may select a remembered login.
Remove-Item Env:NAPCAT_QUICK_ACCOUNT -ErrorAction SilentlyContinue
Remove-Item Env:NAPCAT_QUICK_PASSWORD -ErrorAction SilentlyContinue
Remove-Item Env:NAPCAT_QUICK_PASSWORD_MD5 -ErrorAction SilentlyContinue
# Start the same isolated deployment directly. Do not run configure.ps1 or
# overwrite any WebUI/OneBot settings as a side effect of logging out.
$qqDir = Join-Path $runtimePath 'qq'
& (Join-Path $rootPath 'scripts/snowcat/clear-code-cache.ps1') -ProjectRoot $rootPath
$env:NAPCAT_WORKDIR = Join-Path $runtimePath 'data'
$env:NAPCAT_QQ_DATA_PATH = $settings.qqDataDir
$env:AGY_QQ_EVENT_LOCAL_IMAGES = '1'
$env:NAPCAT_DISABLE_FFMPEG_DOWNLOAD = '1'
$env:NAPCAT_DISABLE_MULTI_PROCESS = '1'
$env:NAPCAT_DISABLE_PIPE = '1'
$env:NAPCAT_DISABLE_TIME_SYNC = '1'
$env:NAPCAT_DISABLE_BYPASS = '1'
$env:SC_V8_DUMP = '0'
$env:SC_V8_DIR = Join-Path $runtimePath 'logs'
$env:SC_V8_PATCH = Join-Path $qqDir 'snowcat-boot.js'
$env:SC_V8_MATCH = 'internal_index'
$process = Start-Process -FilePath $targetExe -ArgumentList @('--enable-logging', ('--user-data-dir="' + (Join-Path $runtimePath 'qq-profile') + '"')) -WorkingDirectory $qqDir -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $runtimePath 'logs\stdout.log') -RedirectStandardError (Join-Path $runtimePath 'logs\stderr.log')
@{ pid = $process.Id; started = $process.StartTime.ToUniversalTime().ToString('o'); exe = $targetExe } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runtimePath 'process.json') -Encoding utf8
Write-Output 'Isolated QQ restarted without automatic login.'
