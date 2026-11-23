function Get-BridgeRuntimeConfig {
    param([Parameter(Mandatory=$true)][string]$ProjectRoot, [switch]$DataDirectoryOnly)
    $nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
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
