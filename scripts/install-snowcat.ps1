#requires -Version 5.1
[CmdletBinding()]
param(
    [string]$QQInstaller = '',
    [string]$QQDirectory = '',
    [string]$SourceArchive = '',
    [string]$SevenZip = '',
    [switch]$Offline,
    [switch]$NoStart,
    [switch]$NoBrowser,
    [switch]$CheckOnly,
    [switch]$Repair
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'snowcat/manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') {
    throw 'The SnowCat installer requires Windows x64 (ARM64 is not supported).'
}

# Prefer the user's Node. A missing/old Node is bootstrapped into this project,
# without an MSI, elevation, registry changes or a permanent PATH change.
$nodeExe = $null
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
$candidates = @()
if ($nodeCommand) { $candidates += $nodeCommand.Source }
$portableDir = Join-Path $projectRoot 'runtime/tools/node-v24.11.1-win-x64'
$candidates += (Join-Path $portableDir 'node.exe')
foreach ($candidate in $candidates) {
    if (-not (Test-Path -LiteralPath $candidate)) { continue }
    $major = & $candidate -p 'parseInt(process.versions.node)'
    if ($LASTEXITCODE -eq 0 -and [int]$major -ge 24) { $nodeExe = $candidate; break }
}
if (-not $nodeExe) {
    if ($CheckOnly) { throw 'Node.js 24+ is missing. CheckOnly did not install anything.' }
    if ($Offline) { throw 'Node.js 24+ is missing. Offline mode cannot download Node.' }
    $toolsDir = Join-Path $projectRoot 'runtime/tools'
    # Refuse junctions before downloading/extracting or recursively cleaning.
    foreach ($dir in @((Join-Path $projectRoot 'runtime'), $toolsDir, $portableDir)) {
        if ((Test-Path -LiteralPath $dir) -and ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Refusing a reparse point in the portable Node directory.'
        }
    }
    New-Item -ItemType Directory -Path $toolsDir -Force | Out-Null
    $archive = Join-Path $toolsDir $manifest.node.name
    if (-not (Test-Path -LiteralPath $archive) -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $manifest.node.sha256) {
        Write-Host 'Downloading portable Node.js from nodejs.org...'
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $partial = $archive + '.part'
        Invoke-WebRequest -Uri $manifest.node.url -OutFile $partial -UseBasicParsing -TimeoutSec 600
        if ((Get-FileHash -LiteralPath $partial -Algorithm SHA256).Hash.ToLowerInvariant() -ne $manifest.node.sha256) {
            throw 'Portable Node SHA-256 verification failed; nothing was executed.'
        }
        Move-Item -LiteralPath $partial -Destination $archive -Force
    }
    if (Test-Path -LiteralPath $portableDir) { throw 'Incomplete portable Node directory. Inspect runtime/tools before retrying.' }
    & (Join-Path $PSScriptRoot 'snowcat/windows.ps1') -Action ExpandZip -Path $archive -Destination $toolsDir
    $nodeExe = Join-Path $portableDir 'node.exe'
}
# Use this Node consistently for npm.cmd and child PowerShell scripts.
$previousPath = $env:PATH
try {
    $env:PATH = (Split-Path -Parent $nodeExe) + [IO.Path]::PathSeparator + $previousPath
    $arguments = @((Join-Path $PSScriptRoot 'snowcat/install.mjs'), '--root', $projectRoot)
    foreach ($pair in @(@('--qq-installer',$QQInstaller), @('--qq-directory',$QQDirectory), @('--source-archive',$SourceArchive), @('--seven-zip',$SevenZip))) {
        if ($pair[1]) { $arguments += @($pair[0], $pair[1]) }
    }
    foreach ($pair in @(@('--offline',$Offline), @('--no-start',$NoStart), @('--no-browser',$NoBrowser), @('--check-only',$CheckOnly), @('--repair',$Repair))) {
        if ($pair[1]) { $arguments += $pair[0] }
    }
    & $nodeExe @arguments
    if ($LASTEXITCODE -ne 0) { throw ('SnowCat installation/check failed (exit ' + $LASTEXITCODE + '). See the message above.') }
} finally { $env:PATH = $previousPath }
