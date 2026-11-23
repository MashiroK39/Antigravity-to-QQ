param(
    [string]$Executable = "$env:LOCALAPPDATA\Programs\antigravity\Antigravity.exe",
    [int]$Port,
    [switch]$UseDefaultBackgroundThrottling
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'runtime-config.ps1')
$settings = Get-BridgeRuntimeConfig -ProjectRoot $projectRoot
if (-not $PSBoundParameters.ContainsKey('Port')) {
    if (-not $settings.defaultDebugPort) { throw 'Configure an Antigravity endpoint before launching debug mode.' }
    $Port = [int]$settings.defaultDebugPort
} elseif ($Port -notin @($settings.endpoints | ForEach-Object { ([Uri]$_).Port })) {
    Write-Warning 'This -Port override is not in configured endpoints. Add its loopback address in the dashboard before using the bridge.'
}
if ($Port -in @($settings.port, $settings.onebotPort, $settings.qqAdapter.webuiPort)) { throw 'The debug port conflicts with a configured bridge or QQ service port.' }
if (-not (Test-Path -LiteralPath $Executable -PathType Leaf)) { throw 'Antigravity executable not found. Supply -Executable with its full path.' }
$Executable = (Resolve-Path -LiteralPath $Executable).ProviderPath
if ($Port -lt 1024 -or $Port -gt 65535) { throw 'Invalid port.' }
try {
    $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
    Write-Output "A CDP endpoint is already listening on port $Port. Check the target in the dashboard."
    Write-Output 'Startup options were not changed. To apply debug or background-throttling options, save your work, fully quit Antigravity, then run this script again.'
    exit 0
} catch { }
$running = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $Executable -and $_.CommandLine -notmatch '--type=|sidecar_sdk|mcp_entry' }
if ($running) { throw 'Save your work and fully quit Antigravity first, then rerun this script. It will not terminate an existing session.' }
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$launcher = Join-Path $PSScriptRoot 'launch-detached.mjs'
$launchArguments = @('--remote-debugging-address=127.0.0.1', "--remote-debugging-port=$Port")
if (-not $UseDefaultBackgroundThrottling) {
    $launchArguments += '--disable-background-timer-throttling'
    $launchArguments += '--disable-renderer-backgrounding'
}
& $nodeExe $launcher $Executable @launchArguments | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Failed to start detached Antigravity. Check the executable and Node.js installation.' }
# A second normal app launch reveals the singleton window without changing its debug flags.
Start-Sleep -Seconds 2
& $nodeExe $launcher $Executable | Out-Null
if ($LASTEXITCODE -ne 0) { Write-Warning 'Antigravity was launched, but the window could not be revealed. Open it from the taskbar.' }
Write-Output "Antigravity launched independently with local CDP on port $Port. You can close this PowerShell window. Open the app from the taskbar if needed."
if ($UseDefaultBackgroundThrottling) {
    Write-Output 'Using the application default background-throttling behavior.'
} else {
    Write-Output 'Background timer throttling and renderer backgrounding are disabled for this launch.'
}
