param([Parameter(Mandatory=$true)][string]$Directory, [switch]$Offline, [switch]$RuntimeOnly)
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $Directory
try {
    $arguments = @('ci','--no-audit','--no-fund')
    if ($RuntimeOnly) { $arguments += @('--omit=dev','--ignore-scripts') }
    if ($Offline) { $arguments += '--offline' }
    & npm.cmd @arguments
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed. Fix the network/npm cache and run the installer again.' }
} finally { Pop-Location }
