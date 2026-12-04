# A small, non-evaluating interface for operations that need native Windows APIs.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidateSet('ExpandZip','InspectQQ','QQProcesses')][string]$Action,
    [string]$Path = '',
    [string]$Destination = ''
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)
if ($Action -eq 'QQProcesses') {
    $entries = @(Get-CimInstance Win32_Process -Filter "Name='QQ.exe'" | ForEach-Object {
        @{ pid = [int]$_.ProcessId; exe = [string]$_.ExecutablePath }
    })
    ConvertTo-Json -InputObject $entries -Compress
    return
}
if ($Action -eq 'InspectQQ') {
    $exe = [IO.Path]::GetFullPath($Path)
    $signature = Get-AuthenticodeSignature -LiteralPath $exe
    $stream = [IO.File]::OpenRead($exe)
    try {
        $reader = New-Object IO.BinaryReader($stream)
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw 'QQ executable is not a PE file.' }
        $stream.Position = 0x3c
        $offset = $reader.ReadInt32()
        $stream.Position = $offset
        if ($reader.ReadUInt32() -ne 0x00004550) { throw 'QQ executable has no PE signature.' }
        $machine = $reader.ReadUInt16()
    } finally { $stream.Dispose() }
    @{ status = [string]$signature.Status; signer = [string]$signature.SignerCertificate.Subject; machine = [int]$machine } | ConvertTo-Json -Compress
    return
}

# Validate the complete archive before extracting any entry. Expand-Archive alone
# is insufficient for enforcing our entry count, size and symlink boundaries.
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$root = [IO.Path]::GetFullPath($Destination).TrimEnd('\','/') + [IO.Path]::DirectorySeparatorChar
$archive = [IO.Compression.ZipFile]::OpenRead([IO.Path]::GetFullPath($Path))
try {
    if ($archive.Entries.Count -gt 40000) { throw 'Too many archive entries.' }
    $total = [long]0
    foreach ($entry in $archive.Entries) {
        $name = $entry.FullName.Replace('/', '\')
        if ($name -match '(^[\/]|:|(^|[\/])\.\.([\/]|$))' -or (($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000) { throw 'Unsafe archive entry.' }
        $target = [IO.Path]::GetFullPath((Join-Path $root $name))
        if (-not $target.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { throw 'Archive entry escapes its destination.' }
        $cursor = Split-Path -Parent $target
        while ($cursor.Length -ge $root.TrimEnd('\').Length) {
            if ((Test-Path -LiteralPath $cursor) -and ((Get-Item -LiteralPath $cursor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Archive destination contains a reparse point.' }
            $cursor = Split-Path -Parent $cursor
        }
        $total += $entry.Length
        if ($total -gt 4GB) { throw 'Archive exceeds the extraction limit.' }
    }
    foreach ($entry in $archive.Entries) {
        $target = [IO.Path]::GetFullPath((Join-Path $root $entry.FullName.Replace('/', '\')))
        if ($entry.FullName.EndsWith('/')) { New-Item -ItemType Directory -Path $target -Force | Out-Null; continue }
        New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
    }
} finally { $archive.Dispose() }
