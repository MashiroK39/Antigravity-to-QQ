param(
    [string]$BridgeConfig,
    [ValidateRange(1024,65535)][int]$WebUiPort = 18302,
    [ValidatePattern('^$|^[0-9]{5,20}$')][string]$BotQQ = ''
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $BridgeConfig) {
    . (Join-Path $PSScriptRoot 'runtime-config.ps1')
    $BridgeConfig = (Get-BridgeRuntimeConfig -ProjectRoot $projectRoot).configPath
}
$llbotDir = Join-Path $projectRoot 'runtime/llbot/bin/llbot'
$defaultPath = Join-Path $llbotDir 'default_config.json'
if (-not (Test-Path -LiteralPath $defaultPath)) { throw 'LLBot is not installed in runtime/llbot.' }
if (-not (Test-Path -LiteralPath $BridgeConfig)) { throw 'Start the bridge once to create data/config.json, then rerun this script.' }
try {
    $bridge = Get-Content -LiteralPath $BridgeConfig -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
} catch {
    throw 'Cannot read the bridge configuration as UTF-8 JSON. Check that the file exists and contains valid JSON. Configuration contents are omitted.'
}
if ([string]::IsNullOrWhiteSpace($bridge.onebotToken)) { throw 'Bridge config must contain a nonempty onebotToken.' }
try {
    $config = Get-Content -LiteralPath $defaultPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
} catch {
    throw 'Cannot read the LLBot configuration as UTF-8 JSON. Check that the file exists and contains valid JSON. Configuration contents are omitted.'
}
$config.webui = [pscustomobject]@{ enable = $true; host = '127.0.0.1'; port = $WebUiPort }
$config.milky.enable = $false
$config.satori.enable = $false
$onebotPort = [int]$bridge.onebotPort
if ($onebotPort -lt 1024 -or $onebotPort -gt 65535) { throw 'Invalid onebotPort.' }
$config.ob11 = [pscustomobject]@{
    enable = $true
    connect = @([pscustomobject]@{
        type = 'ws-reverse'; enable = $true
        url = "ws://127.0.0.1:$onebotPort/onebot"
        heartInterval = 30000; token = [string]$bridge.onebotToken
        reportSelfMessage = $false; reportOfflineMessage = $false
        messageFormat = 'array'; debug = $false
    })
}
$dataDir = Join-Path $llbotDir 'data'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
$json = $config | ConvertTo-Json -Depth 20
if (-not (Test-Path -LiteralPath "$defaultPath.original")) { Copy-Item -LiteralPath $defaultPath -Destination "$defaultPath.original" }
[System.IO.File]::WriteAllText($defaultPath, $json, $utf8)
if ($BotQQ) {
    $accountConfig = Join-Path $dataDir "config_$BotQQ.json"
    if (Test-Path -LiteralPath $accountConfig) {
        Copy-Item -LiteralPath $accountConfig -Destination "$accountConfig.backup-$(Get-Date -Format 'yyyyMMddHHmmss')"
    }
    [System.IO.File]::WriteAllText($accountConfig, $json, $utf8)
}
$webTokenFile = Join-Path $dataDir 'webui_token.txt'
if (-not (Test-Path -LiteralPath $webTokenFile)) {
    $randomBytes = New-Object byte[] 24
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($randomBytes) } finally { $rng.Dispose() }
    [System.IO.File]::WriteAllText($webTokenFile, [Convert]::ToBase64String($randomBytes), $utf8)
}
Write-Output "LLBot configured: OneBot reverse WebSocket on loopback port $onebotPort; WebUI http://127.0.0.1:$WebUiPort"
Write-Output 'WebUI password is stored locally at runtime/llbot/bin/llbot/data/webui_token.txt. No credential was printed.'
Write-Output 'LLBot service Auth Token is separate from the OneBot token; enter it yourself in the WebUI before scanning the QQ login QR.'
