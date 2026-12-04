# QQ's cached internal_index can bypass the V8 source hook on a warm start.
# Only remove the isolated Electron *compiled code cache*, never account data.
param([Parameter(Mandatory=$true)][string]$ProjectRoot)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($ProjectRoot)
$runtime = [IO.Path]::GetFullPath((Join-Path $root 'runtime/snowcat'))
$target = [IO.Path]::GetFullPath((Join-Path $runtime 'qq-profile/Code Cache'))
$prefix = $runtime.TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar
if (-not $target.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) -or $target -eq [IO.Path]::GetPathRoot($target)) {
    throw 'Refusing an invalid isolated QQ code cache path.'
}
$cursor = $target
while ($cursor) {
    if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Refusing a reparse point in the isolated QQ code cache path.'
    }
    $parent = Split-Path -Parent $cursor
    if ($parent -eq $cursor) { break }
    $cursor = $parent
}
if (Test-Path -LiteralPath $target) {
    Get-ChildItem -LiteralPath $target -Recurse -Force | ForEach-Object {
        if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing a linked entry in the isolated QQ code cache.' }
    }
    Remove-Item -LiteralPath $target -Recurse -Force
}
