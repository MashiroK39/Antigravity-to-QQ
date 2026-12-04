[CmdletBinding()]
param([switch]$Preview, [string]$HooksPath = '')
$ErrorActionPreference = 'Stop'
$projectCleanupRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..')).TrimEnd('\')
$projectCleanupPrefix = $projectCleanupRoot + '\'
$rootItem = Get-Item -LiteralPath $projectCleanupRoot -Force
if ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'The project root must not be a symbolic link or junction.' }
if (-not (Test-Path -LiteralPath (Join-Path $projectCleanupRoot 'src/main.ts')) -or
    -not (Test-Path -LiteralPath (Join-Path $projectCleanupRoot 'package.json'))) { throw 'This is not the expected project root.' }

# Everything in runtime is generated. Reinstallable templates, version pins and
# dependency locks now live in scripts/snowcat, not in the ignored runtime tree.
foreach ($relative in @('scripts/install-snowcat.ps1', 'scripts/snowcat/install.mjs', 'scripts/snowcat/lib.mjs',
    'scripts/snowcat/configure.mjs', 'scripts/snowcat/manifest.json', 'scripts/snowcat/package-lock.json',
    'scripts/snowcat/package.json', 'scripts/snowcat/windows.ps1', 'scripts/snowcat/npm.ps1',
    'scripts/snowcat/clear-code-cache.ps1', 'scripts/patch-snowcat-local-images.mjs', 'scripts/cleanup-file-locks.ps1',
    'scripts/snowcat/start.ps1', 'scripts/snowcat/stop.ps1', 'scripts/snowcat/configure.ps1')) {
    if (-not (Test-Path -LiteralPath (Join-Path $projectCleanupRoot $relative) -PathType Leaf)) {
        throw "Reinstallation source is missing; nothing was cleaned: $relative"
    }
}
$relativeCleanupTargets = @(
    'data', 'dist', 'node_modules', '.reference', 'review', 'runtime'
)
function Get-CheckedCleanupTarget([string]$relative) {
    $absolute = [IO.Path]::GetFullPath((Join-Path $projectCleanupRoot $relative))
    if (-not $absolute.StartsWith($projectCleanupPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw "Target escapes the project: $relative" }
    if (-not (Test-Path -LiteralPath $absolute)) { return }
    $item = Get-Item -LiteralPath $absolute -Force
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Refusing linked cleanup target: $relative" }
    $resolved = (Resolve-Path -LiteralPath $absolute).ProviderPath
    if (-not $resolved.StartsWith($projectCleanupPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw "Resolved target escapes the project: $relative" }
    if ($item.PSIsContainer -and @(Get-ChildItem -LiteralPath $resolved -Force -Recurse -Attributes ReparsePoint).Count) {
        throw "Cleanup target contains links; review them manually: $relative"
    }
    [PSCustomObject]@{ Relative = $relative; Absolute = $resolved; Directory = $item.PSIsContainer }
}
$checkedCleanupTargets = @($relativeCleanupTargets | ForEach-Object { Get-CheckedCleanupTarget $_ })

Write-Output "Project: $projectCleanupRoot"
foreach ($target in $checkedCleanupTargets) { Write-Output ('Delete: ' + $target.Relative) }
Write-Output 'Keep: src, public, scripts (including SnowCat installer/templates), tests, docs, root manifests/docs and Git history.'
Write-Output 'Runtime removal includes installation receipts, QQ login/chat data, media, downloads, portable tools and repair backups.'
if ($Preview) { Write-Output 'Preview only: no processes, hooks or files were changed.'; return }

# Load ports before removing data or portable Node. Never infer service identity
# from an occupied port or kill an unrecorded process to make cleanup proceed.
. (Join-Path $PSScriptRoot 'runtime-config.ps1')
$cleanupSettings = Get-BridgeRuntimeConfig -ProjectRoot $projectCleanupRoot
$runtimeCleanupPrefix = [IO.Path]::GetFullPath((Join-Path $projectCleanupRoot 'runtime')).TrimEnd('\') + '\'
$cleanupServicePorts = @([int]$cleanupSettings.port, [int]$cleanupSettings.onebotPort, [int]$cleanupSettings.qqAdapter.webuiPort)
$installLock = Join-Path $projectCleanupRoot 'runtime/.snowcat-install.lock'
if (Test-Path -LiteralPath $installLock) {
    try { $installOwner = Get-Content -LiteralPath $installLock -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { throw 'Cannot verify the SnowCat install lock. Inspect it before cleanup; no services or files were changed.' }
    if ((-not ($installOwner.pid -is [int]) -and -not ($installOwner.pid -is [long])) -or $installOwner.pid -lt 1 -or $installOwner.pid -gt [int]::MaxValue) {
        throw 'Invalid SnowCat install lock. Inspect it before cleanup; no services or files were changed.'
    }
    if (Get-Process -Id ([int]$installOwner.pid) -ErrorAction SilentlyContinue) {
        throw 'The SnowCat installer may still be running. Wait for it to exit before cleanup; no services or files were changed.'
    }
}

$protectedCleanupFiles = @()
foreach ($directory in @('src', 'public', 'scripts', 'tests', 'docs')) {
    $protectedCleanupFiles += Get-ChildItem -LiteralPath (Join-Path $projectCleanupRoot $directory) -Force -Recurse -File
}
foreach ($relative in @(
    'README.md', 'THIRD_PARTY_NOTICES.md', 'package.json', 'package-lock.json', 'tsconfig.json', '.gitignore'
)) {
    $path = Join-Path $projectCleanupRoot $relative
    if (Test-Path -LiteralPath $path) { $protectedCleanupFiles += Get-Item -LiteralPath $path -Force }
}
$protectedCleanupHashes = @{}
foreach ($file in $protectedCleanupFiles) { $protectedCleanupHashes[$file.FullName] = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash }

# Stop only the recorded bridge and its isolated adapter. Ordinary QQ and
# Antigravity are not stopped by this project's stop-all script.
& (Join-Path $PSScriptRoot 'stop-all.ps1')

# Check the actual OS state too: a missing/stale PID record does not establish
# that the old Bridge is stopped. This also guards all tools under runtime.
$remainingPorts = @()
$remainingProcesses = @()
for ($attempt = 0; $attempt -lt 6; $attempt++) {
    $remainingPorts = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $cleanupServicePorts -contains [int]$_.LocalPort })
    $remainingProcesses = @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        $_.ExecutablePath -and ([string]$_.ExecutablePath).StartsWith($runtimeCleanupPrefix, [StringComparison]::OrdinalIgnoreCase)
    })
    if (-not $remainingPorts.Count -and -not $remainingProcesses.Count) { break }
    if ($attempt -lt 5) { Start-Sleep -Milliseconds 200 }
}
if ($remainingPorts.Count -or $remainingProcesses.Count) {
    $portsText = ($remainingPorts | ForEach-Object { [string]$_.LocalPort } | Sort-Object -Unique) -join ', '
    $processText = (@($remainingPorts | ForEach-Object { $_.OwningProcess }) + @($remainingProcesses | ForEach-Object { $_.ProcessId }) | Sort-Object -Unique) -join ', '
    throw "Cleanup refused: configured ports or runtime executables remain active (ports: $portsText; PIDs: $processText). Verify and stop those instances manually; nothing was deleted."
}
# Stop helpers may create/remove files. Validate every whole target again before
# altering hooks or deleting any directory, and once more at each deletion.
$checkedCleanupTargets = @($relativeCleanupTargets | ForEach-Object { Get-CheckedCleanupTarget $_ })

# Programs outside runtime (editors, viewers, scanners) may still hold QQ files.
# Probe DELETE sharing without deleting anything, then query Windows for owners.
# This runs over ALL targets before hooks or any target directory are removed.
. (Join-Path $PSScriptRoot 'cleanup-file-locks.ps1')
function Get-CleanupTargetLocks($Targets) {
    $paths = @($Targets | ForEach-Object {
        if ($_.Directory) { Get-ChildItem -LiteralPath $_.Absolute -Recurse -Force -File | ForEach-Object { $_.FullName } }
        else { $_.Absolute }
    })
    if ($paths.Count) { Get-CleanupFileLocks -LiteralPath ([string[]]$paths) }
}
function Format-CleanupFileLocks($Locks) {
    $filesText = (@($Locks | Select-Object -First 5 | ForEach-Object { $_.Path }) -join '; ')
    $ownersText = (@($Locks | ForEach-Object { $_.Owners } | ForEach-Object { 'PID ' + $_.Pid + ' (' + $_.Application + ')' } | Sort-Object -Unique) -join ', ')
    $errorsText = (@($Locks | ForEach-Object { $_.Error } | Sort-Object -Unique) -join ', ')
    if (-not $ownersText) { $ownersText = 'owner unavailable' }
    return "Files: $filesText. Owners: $ownersText. Windows errors: $errorsText."
}
$fileLocks = @()
for ($attempt = 0; $attempt -lt 3; $attempt++) {
    $fileLocks = @(Get-CleanupTargetLocks $checkedCleanupTargets)
    if (-not $fileLocks.Count) { break }
    if ($attempt -lt 2) { Start-Sleep -Milliseconds 200 }
}
if ($fileLocks.Count) {
    throw ('Cleanup refused before deletion: files are in use or cannot be opened for deletion. ' + (Format-CleanupFileLocks $fileLocks) + ' Close the named application/file and rerun. No files or hooks were removed in this run.')
}

# A surviving native hook would refer to the database about to be removed.
# Remove only this workspace's registration, preserving all unrelated hooks.
$cleanupHooksPath = if ($HooksPath) { [IO.Path]::GetFullPath($HooksPath) } else {
    Join-Path ([Environment]::GetFolderPath('UserProfile')) '.gemini/config/hooks.json'
}
if (Test-Path -LiteralPath $cleanupHooksPath) {
    $hookItem = Get-Item -LiteralPath $cleanupHooksPath -Force
    if ($hookItem.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Refusing linked native hook configuration.' }
    $hooksBefore = Get-Content -LiteralPath $cleanupHooksPath -Raw -Encoding UTF8
    try { $hooksValue = $hooksBefore | ConvertFrom-Json } catch { throw 'Cannot parse native hook configuration; nothing was deleted.' }
    $ownHook = $hooksValue.'agy-qq-group-chat-only'
    if ($ownHook) {
        $commands = @($ownHook.PreInvocation | ForEach-Object { $_.command }) +
            @($ownHook.PreToolUse | ForEach-Object { $_.hooks } | ForEach-Object { $_.command })
        $decodedCommands = @($commands | ForEach-Object {
            $command = $_
            if ($command -match '-EncodedCommand\s+([A-Za-z0-9+/=]+)') {
                [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($Matches[1]))
            } else { [string]$command }
        })
        $ownScriptPath = Join-Path $projectCleanupRoot 'scripts/group-guard.mjs'
        $refersToProject = @($decodedCommands | Where-Object { $_.IndexOf($ownScriptPath, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count
        if ($refersToProject) {
            if ($decodedCommands.Count -ne 2) { throw 'Unexpected project hook format; nothing was deleted.' }
            foreach ($decoded in $decodedCommands) {
                if ($decoded.IndexOf($ownScriptPath, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or
                    $decoded.IndexOf((Join-Path $cleanupSettings.dataDir 'bridge.sqlite'), [StringComparison]::OrdinalIgnoreCase) -lt 0) {
                    throw 'The native hook has mixed workspace/data paths; nothing was deleted.'
                }
            }
            $backup = Join-Path (Split-Path -Parent $cleanupHooksPath) ('hooks.before-agy-qq-cleanup-' + [Guid]::NewGuid().ToString('N') + '.json')
            Copy-Item -LiteralPath $cleanupHooksPath -Destination $backup
            $hooksValue.PSObject.Properties.Remove('agy-qq-group-chat-only')
            if ((Get-Content -LiteralPath $cleanupHooksPath -Raw -Encoding UTF8) -cne $hooksBefore) { throw 'Native hooks changed concurrently; nothing was deleted.' }
            [IO.File]::WriteAllText($cleanupHooksPath, ($hooksValue | ConvertTo-Json -Depth 100) + [Environment]::NewLine, (New-Object Text.UTF8Encoding($false)))
            $hooksCheck = Get-Content -LiteralPath $cleanupHooksPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if (($hooksCheck | ConvertTo-Json -Depth 100 -Compress) -cne ($hooksValue | ConvertTo-Json -Depth 100 -Compress)) { throw 'Native hook verification failed.' }
            Write-Output "Project hook removed. Original configuration backup: $backup"
        } else { Write-Output 'Native hook belongs to another workspace; kept unchanged.' }
    }
}

$removedCleanupTargets = @()
foreach ($target in $checkedCleanupTargets) {
    $target = Get-CheckedCleanupTarget $target.Relative
    if (-not $target) { continue }
    try {
        if ($target.Directory) { Remove-Item -LiteralPath $target.Absolute -Recurse -Force }
        else { Remove-Item -LiteralPath $target.Absolute -Force }
    } catch {
        $removalError = $_.Exception.Message
        $lockDetails = ''
        try {
            $remainingTarget = Get-CheckedCleanupTarget $target.Relative
            if ($remainingTarget) {
                $lateLocks = @(Get-CleanupTargetLocks @($remainingTarget))
                if ($lateLocks.Count) { $lockDetails = Format-CleanupFileLocks $lateLocks }
            }
        } catch { }
        $completed = if ($removedCleanupTargets.Count) { $removedCleanupTargets -join ', ' } else { 'none' }
        throw "Cleanup interrupted at '$($target.Relative)'. Completed targets: $completed. Some files in the current target may already be removed. $removalError $lockDetails Release the file and rerun; already-removed directories are skipped."
    }
    if (Test-Path -LiteralPath $target.Absolute) { throw "Cleanup target remains: $($target.Relative)" }
    Write-Output ('Removed: ' + $target.Relative)
    $removedCleanupTargets += $target.Relative
}
foreach ($path in $protectedCleanupHashes.Keys) {
    if (-not (Test-Path -LiteralPath $path) -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $protectedCleanupHashes[$path]) {
        throw "Protected source changed: $path"
    }
}
Write-Output "Cleanup completed. Verified $($protectedCleanupHashes.Count) retained source/deployment files."
Write-Output 'Follow the README new-environment instructions to install dependencies and prepare a new QQ adapter.'
