param([switch]$NoBrowser)
$ErrorActionPreference='Stop'
& (Join-Path $PSScriptRoot 'start.ps1') -NoBrowser
$projectRoot=Split-Path -Parent $PSScriptRoot
$qqStart=Join-Path $projectRoot 'runtime/snowcat/start.ps1'
if(Test-Path -LiteralPath $qqStart) {
    # The adapter launcher verifies the recorded process and executable path.
    # An HTTP response on the port alone does not identify our isolated QQ.
    & $qqStart
}
. (Join-Path $PSScriptRoot 'runtime-config.ps1')
$settings = Get-BridgeRuntimeConfig -ProjectRoot $projectRoot
$cdpAvailable = $false
foreach ($endpoint in $settings.endpoints) {
    try {
        $version = Invoke-RestMethod -Uri "$endpoint/json/version" -TimeoutSec 2
        if ($version.Browser -and $version.webSocketDebuggerUrl) { $cdpAvailable = $true; break }
    } catch { }
}
if (-not $cdpAvailable) { Write-Output 'No configured Antigravity CDP endpoint is available. Save and quit the app, then run scripts/start-antigravity.ps1 and leave it idle. QQ bridging can find the window automatically; manually select a conversation only for local testing or to choose a preferred window.' }
if(-not $NoBrowser) { & (Join-Path $PSScriptRoot 'open-dashboard.ps1') }
