function Get-BridgeNodeExecutable {
    param([Parameter(Mandatory=$true)][string]$ProjectRoot)
    $found = Get-Command node.exe -ErrorAction SilentlyContinue
    $candidates = @()
    if ($found) { $candidates += $found.Source }
    $candidates += (Join-Path $ProjectRoot 'runtime/tools/node-v24.11.1-win-x64/node.exe')
    foreach ($candidate in $candidates) {
        if (-not (Test-Path -LiteralPath $candidate)) { continue }
        $major = & $candidate -p 'parseInt(process.versions.node)'
        if ($LASTEXITCODE -eq 0 -and [int]$major -ge 24) {
            $env:PATH = (Split-Path -Parent $candidate) + [IO.Path]::PathSeparator + $env:PATH
            return $candidate
        }
    }
    throw 'Node.js 24+ is required. Install it or run scripts/install-snowcat.ps1 to obtain the project portable copy.'
}
function Get-BridgeRuntimeConfig {
    param([Parameter(Mandatory=$true)][string]$ProjectRoot, [switch]$DataDirectoryOnly)
    $nodeExe = Get-BridgeNodeExecutable -ProjectRoot $ProjectRoot
    $previousEncoding = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
        $helperArgs = @($ProjectRoot)
        if ($DataDirectoryOnly) { $helperArgs += '--data-dir-only' }
        $output = & $nodeExe (Join-Path $ProjectRoot 'scripts/runtime-config.mjs') @helperArgs
    } finally { [Console]::OutputEncoding = $previousEncoding }
    if ($LASTEXITCODE -ne 0) { throw 'Cannot load runtime configuration. Configuration contents are omitted.' }
    try { return (($output -join "`n") | ConvertFrom-Json -ErrorAction Stop) }
    catch { throw 'Invalid runtime helper response. Configuration contents are omitted.' }
}
