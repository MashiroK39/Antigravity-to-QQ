$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
& node.exe (Join-Path $projectRoot 'scripts/snowcat/configure.mjs') --root $projectRoot
if ($LASTEXITCODE -ne 0) { throw 'SnowCat configuration failed. Existing credentials were not printed.' }
