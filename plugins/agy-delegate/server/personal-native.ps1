param([switch]$Stream)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false, $true)

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class PersonalFiles {
    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfo {
        public uint Attributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME Created, Accessed, Written;
        public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
    private static extern SafeFileHandle CreateFileW(string filename, uint access, uint share,
        IntPtr security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfo info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder name, int capacity, uint flags);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
    private static extern uint GetDriveTypeW(string root);

    private const uint Directory = 0x10;
    // Reparse point, EFS, offline, and recall-on-open/access objects are outside this service.
    private const uint NonOrdinary = 0x400 | 0x4000 | 0x1000 | 0x40000 | 0x400000;
    private const int MaxBytes = 2 * 1024 * 1024;

    private static string DriveSpelling(string name) {
        return char.ToUpperInvariant(name[0]) + name.Substring(1);
    }

    private static FileInfo Inspect(SafeFileHandle handle, string path, bool directory) {
        FileInfo info;
        if (handle.IsInvalid || !GetFileInformationByHandle(handle, out info) ||
            (info.Attributes & NonOrdinary) != 0 || ((info.Attributes & Directory) != 0) != directory ||
            (!directory && (info.Links != 1 || (info.IndexHigh == 0 && info.IndexLow == 0))))
            throw new IOException();

        var name = new StringBuilder(1100);
        uint length = GetFinalPathNameByHandleW(handle, name, name.Capacity, 0);
        string actual = name.ToString();
        if (length == 0 || length >= name.Capacity || !actual.StartsWith(@"\\?\", StringComparison.Ordinal) ||
            !String.Equals(DriveSpelling(actual.Substring(4)), DriveSpelling(path), StringComparison.Ordinal))
            throw new IOException();
        return info;
    }

    public static string Query(string path, string kind) {
        var pinned = new List<SafeFileHandle>();
        try {
            string drive = Path.GetPathRoot(path);
            if (path.Length < 3 || path.Length > 1024 || drive.Length != 3 || drive[1] != ':' ||
                GetDriveTypeW(drive) != 3 || !String.Equals(Path.GetFullPath(path), path, StringComparison.Ordinal)) return null;
            var pieces = path.Substring(3).Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
            string current = drive;
            using (var volume = CreateFileW(drive, 0x80, 3, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero))
                Inspect(volume, drive, true);
            if (pieces.Length == 0) return kind == "directory" ? "ok" : null;
            for (int index = 0; index < pieces.Length; index++) {
                bool last = index == pieces.Length - 1;
                bool directory = !last || kind == "directory";
                bool digest = last && kind == "digest";
                current = Path.Combine(current, pieces[index]);
                var handle = CreateFileW(current, digest ? 0x80000000u : 0x80u, digest ? 1u : 3u,
                    IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
                pinned.Add(handle);
                FileInfo before = Inspect(handle, current, directory);
                if (!digest) continue;
                if (before.SizeHigh != 0 || before.SizeLow > MaxBytes) return null;
                using (var stream = new FileStream(handle, FileAccess.Read))
                using (var sha = SHA256.Create()) {
                    byte[] bytes = sha.ComputeHash(stream);
                    FileInfo after = Inspect(handle, current, false);
                    if (stream.Position != before.SizeLow || before.SizeLow != after.SizeLow || after.SizeHigh != 0 ||
                        before.Written.dwHighDateTime != after.Written.dwHighDateTime ||
                        before.Written.dwLowDateTime != after.Written.dwLowDateTime) return null;
                    return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
                }
            }
            return "ok";
        } catch (Exception) { return null; }
        finally { foreach (var handle in pinned) handle.Dispose(); }
    }
}
'@

while ($null -ne ($line = [Console]::In.ReadLine())) {
    $items = ConvertFrom-Json -InputObject $line
    if (!$items.Count -or $items.Count -gt 1024) { throw 'Invalid path batch' }
    $results = @(
        foreach ($item in $items) {
            if ($item.kind -notin @('file', 'directory', 'digest')) { throw 'Invalid path query' }
            $result = [PersonalFiles]::Query($item.path, $item.kind)
            if ($null -eq $result) { '-' } else { $result }
        }
    )
    [Console]::Out.WriteLine([string]::Join(' ', $results))
    [Console]::Out.Flush()
    if (!$Stream) { break }
}
