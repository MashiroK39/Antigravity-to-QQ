param(
    [ValidateSet('inspect','restore','reminimize')][string]$Action = 'inspect',
    [Parameter(Mandatory=$true)][string]$Title,
    [Parameter(Mandatory=$true)][ValidateRange(1024,65535)][int]$Port,
    [string]$Handle, [int]$OwnerProcessId, [string]$StartedAt
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class AgyRecoveryWindow {
 public delegate bool Callback(IntPtr h, IntPtr p);
 [DllImport("user32.dll")] public static extern bool EnumWindows(Callback callback, IntPtr p);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int command);
 [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
$matchesFound = New-Object 'Collections.Generic.List[object]'
[AgyRecoveryWindow]::EnumWindows({ param($candidate,$unused)
    if (-not [AgyRecoveryWindow]::IsWindowVisible($candidate)) { return $true }
    $caption = New-Object Text.StringBuilder 2048
    [void][AgyRecoveryWindow]::GetWindowText($candidate,$caption,2048)
    if ($Action -ne 'inspect' -and $candidate.ToInt64().ToString() -cne $Handle) { return $true }
    [uint32]$owner = 0
    [void][AgyRecoveryWindow]::GetWindowThreadProcessId($candidate,[ref]$owner)
    try {
        $process = Get-Process -Id $owner -ErrorAction Stop
        if ([IO.Path]::GetFileName($process.Path) -ine 'Antigravity.exe') { return $true }
        $record = Get-CimInstance Win32_Process -Filter "ProcessId=$owner"
        if ($record.CommandLine -notmatch ('--remote-debugging-port(?:=|\s+)' + $Port + '(?:\s|$)')) { return $true }
        $matchesFound.Add(@{handle=$candidate.ToInt64().ToString();pid=[int]$owner;startedAt=$process.StartTime.ToUniversalTime().Ticks.ToString();minimized=[AgyRecoveryWindow]::IsIconic($candidate);title=$caption.ToString()})
    } catch { }
    return $true
},[IntPtr]::Zero) | Out-Null
if ($Action -eq 'inspect') {
    $exact = @($matchesFound | Where-Object { $_.title -ceq $Title })
    if ($exact.Count -eq 1) { $selected = $exact[0] }
    elseif ($matchesFound.Count -eq 1) { $selected = $matchesFound[0] }
    else { throw 'Cannot uniquely verify the Antigravity window.' }
} else {
    if ($matchesFound.Count -ne 1) { throw 'Cannot uniquely verify the Antigravity window.' }
    $selected = $matchesFound[0]
}
if ($Action -eq 'inspect') { $selected | ConvertTo-Json -Compress; exit 0 }
if ($selected.handle -cne $Handle -or $selected.pid -ne $OwnerProcessId -or $selected.startedAt -cne $StartedAt) { throw 'Window ownership changed.' }
$window = [IntPtr]([long]$Handle)
if ($Action -eq 'restore') {
    if (-not $selected.minimized) { throw 'Window state changed before restore.' }
    # Restore without requesting keyboard focus.
    [void][AgyRecoveryWindow]::ShowWindowAsync($window,4)
    $until = [DateTime]::UtcNow.AddSeconds(2)
    while ([AgyRecoveryWindow]::IsIconic($window) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 50 }
    if ([AgyRecoveryWindow]::IsIconic($window)) { throw 'Window did not restore.' }
    @{restored=$true} | ConvertTo-Json -Compress
} else {
    if ([AgyRecoveryWindow]::IsIconic($window)) {
        @{reminimized=$true} | ConvertTo-Json -Compress
    } elseif ([AgyRecoveryWindow]::GetForegroundWindow() -eq $window) {
        @{reminimized=$false;reason='Window is now in foreground; preserved.'} | ConvertTo-Json -Compress
    } else {
        [void][AgyRecoveryWindow]::ShowWindowAsync($window,6)
        $until = [DateTime]::UtcNow.AddSeconds(2)
        while (-not [AgyRecoveryWindow]::IsIconic($window) -and [DateTime]::UtcNow -lt $until) { Start-Sleep -Milliseconds 50 }
        if (-not [AgyRecoveryWindow]::IsIconic($window)) { throw 'Window did not reminimize.' }
        @{reminimized=$true} | ConvertTo-Json -Compress
    }
}
