param(
    [Parameter(Mandatory)][string]$CodexHome,
    [Parameter(Mandatory)][string]$ThreadIds
)

$ErrorActionPreference = 'Stop'
$directory = Get-Item -LiteralPath (Join-Path $CodexHome 'thread-writer-locks') -Force -ErrorAction SilentlyContinue
if (!$directory -or !$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    '[]'
    return
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class CodexThreadLockProbe {
    [StructLayout(LayoutKind.Sequential)]
    private struct Overlapped {
        public UIntPtr Internal;
        public UIntPtr InternalHigh;
        public uint Offset;
        public uint OffsetHigh;
        public IntPtr Event;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool LockFileEx(SafeFileHandle handle, uint flags, uint reserved,
        uint lengthLow, uint lengthHigh, ref Overlapped position);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool UnlockFileEx(SafeFileHandle handle, uint reserved,
        uint lengthLow, uint lengthHigh, ref Overlapped position);

    public static bool HasWriter(SafeFileHandle handle) {
        const uint FailImmediately = 1;
        const int LockViolation = 33;
        var position = new Overlapped();
        if (!LockFileEx(handle, FailImmediately, 0, 1, 0, ref position))
            return Marshal.GetLastWin32Error() == LockViolation;

        UnlockFileEx(handle, 0, 1, 0, ref position);
        return false;
    }
}
'@

$locked = foreach ($id in ($ThreadIds.Split(',') | Select-Object -First 50)) {
    if ($id -notmatch '^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { continue }
    $item = Get-Item -LiteralPath (Join-Path $directory.FullName "$id.lock") -Force -ErrorAction SilentlyContinue
    if (!$item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    try {
        $file = [IO.File]::Open($item.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read,
            [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete)
        try {
            if ([CodexThreadLockProbe]::HasWriter($file.SafeFileHandle)) { $id }
        } finally {
            $file.Dispose()
        }
    } catch [IO.IOException], [UnauthorizedAccessException] {
        # The file may disappear or become inaccessible between discovery and opening it.
    }
}
ConvertTo-Json -InputObject @($locked | Where-Object { $_ }) -Compress
