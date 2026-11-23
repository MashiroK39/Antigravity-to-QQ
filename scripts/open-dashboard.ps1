$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'runtime-config.ps1')
$settings = Get-BridgeRuntimeConfig -ProjectRoot $projectRoot
$url = "http://127.0.0.1:$($settings.port)/"
Start-Process -FilePath $url
