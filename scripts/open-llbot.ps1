$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$llbotDir = Join-Path $projectRoot 'runtime/llbot/bin/llbot'
$configPath = Join-Path $llbotDir 'default_config.json'
$passwordPath = Join-Path $llbotDir 'data/webui_token.txt'
if (-not (Test-Path -LiteralPath $configPath)) { throw 'Run scripts/llbot-configure.ps1 first.' }
try {
    $config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json -ErrorAction Stop
} catch {
    throw 'Cannot read the LLBot configuration as UTF-8 JSON. Check that the file exists and contains valid JSON. Configuration contents are omitted.'
}
$port = [int]$config.webui.port
if ($port -lt 1024 -or $port -gt 65535) { throw 'Invalid LLBot WebUI port.' }
$url = "http://127.0.0.1:$port"
# This LLBot frontend accepts the password through its own prompt/cookie, not a URL token.
# Open the page for the user; do not paste credentials or put them in browser history.
Start-Process -FilePath $url
Write-Output "Opened LLBot WebUI: $url"
Write-Output "Enter the local WebUI password yourself from: $passwordPath"
Write-Output 'The LLBot service Auth Token is separate; enter it in the WebUI when prompted, then scan the QQ login QR yourself.'
