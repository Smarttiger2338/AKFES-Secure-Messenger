param([Parameter(Mandatory=$true)][string]$Stage, [Parameter(Mandatory=$true)][ipaddress]$Gateway)
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'Programs\AKFES Windows Local'
$state = Join-Path $root 'Mac Link'
$exe = Join-Path $state 'AKFES-Mac-Link.exe'
$app = Join-Path $root 'AKFES-Secure-Messenger.exe'
$peer = Join-Path $state 'peer.crt'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$arguments = '-role windows -state "' + $state + '" -gateway ' + $Gateway.IPAddressToString
$tag = [IO.Path]::GetFileName([IO.Path]::GetDirectoryName($Stage))
$newExe = Join-Path $state "$tag.new.exe"
$backup = Join-Path $state "$tag.previous.exe"
$icon = Join-Path $state 'AKFES.ico'
$newIcon = Join-Path $state "$tag.new.ico"
$oldIcon = Join-Path $state "$tag.previous.ico"
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'AKFES Mac Link.lnk'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'AKFES Secure Messenger.lnk'
$newLink = Join-Path ([Environment]::GetFolderPath('Programs')) "$tag.new.lnk"
$previousLink = Join-Path ([Environment]::GetFolderPath('Programs')) "$tag.previous.lnk"
$mutex = New-Object Threading.Mutex($false, "Local\AKFES-MacLink-Install-$sid")
$locked = $false
$stopped = $false
$replaced = $false
$iconPublished = $false
$linkPublished = $false
$ready = $false
function Test-SameFile([string]$installed,[string]$staged) {
    $current = Get-Item -LiteralPath $installed -ErrorAction SilentlyContinue
    return $current -and !$current.PSIsContainer -and $current.Length -eq (Get-Item -LiteralPath $staged).Length -and
        (Get-FileHash -LiteralPath $installed).Hash -eq (Get-FileHash -LiteralPath $staged).Hash
}
function Test-LocalProfileFolder([string]$path,[string]$defaultPath) {
    if ($path -ine $defaultPath -or $path -notmatch '^[A-Za-z]:\\') { return $false }
    $folder = [IO.DirectoryInfo]$path
    if (([IO.DriveInfo]$folder.Root.FullName).DriveType -ne [IO.DriveType]::Fixed) { return $false }
    while ($folder) {
        if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { return $false }
        $folder = $folder.Parent
    }
    return $true
}
function Test-ShortcutFields([string]$path) {
    $entry = $shell.CreateShortcut($path)
    try {
        # WScript can insert whitespace before the icon index.
        $location = $entry.IconLocation -replace ',\s*0$', ',0'
        return $entry.TargetPath -ieq $exe -and $entry.Arguments -ceq ($arguments + ' -launch') -and
            $entry.WorkingDirectory -ieq $root -and $location -ieq "$icon,0" -and $entry.WindowStyle -eq 1
    } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($entry) }
}
function Test-CurrentShortcut([string]$path) {
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) { return $false }
    try {
        $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($path))
        try { $header = $reader.ReadBytes(76) } finally { $reader.Dispose() }
        if ($header.Length -ne 76 -or [BitConverter]::ToUInt32($header,0) -ne 76) { return $false }
        $flags = [BitConverter]::ToUInt32($header,20)
        # This entry starts an ordinary executable. A link that requests an MSI
        # installation, elevation, or a compatibility shim must be regenerated.
        if ($flags -band (0x1000 -bor 0x2000 -bor 0x20000)) { return $false }
        if (!(Test-ShortcutFields $path) -or ![AKFES.InstallerShellLink]::HasAppId($path)) { return $false }
        if (!$localLink) { return $true }
        $target = Get-Item -LiteralPath $exe
        # Verify both documented alias flags, the full target IDList and local LinkInfo.
        return ($flags -band 0x01400003) -eq 0x01400003 -and
            [BitConverter]::ToUInt32($header,52) -eq $target.Length -and
            [BitConverter]::ToInt64($header,44) -eq $target.LastWriteTimeUtc.ToFileTimeUtc()
    } catch { return $false }
}
function Initialize-ShellLinkInterop {
    if ('AKFES.InstallerShellLink' -as [type]) { return }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
namespace AKFES {
    [ComImport, Guid("45E2B4AE-B1C3-11D0-B92F-00A0C90312E1"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellLinkDataList {
        void AddDataBlock(IntPtr block);
        void CopyDataBlock(uint signature, out IntPtr block);
        void RemoveDataBlock(uint signature);
        void GetFlags(out uint flags);
        void SetFlags(uint flags);
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PropertyKey {
        public Guid format;
        public uint id;
    }
    // PROPVARIANT's union begins at offset 8 and spans two pointers on both supported architectures.
    [StructLayout(LayoutKind.Sequential)]
    struct PropertyValue {
        public ushort type, reserved1, reserved2, reserved3;
        public IntPtr pointer, unionTail;
    }
    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {
        void GetCount(out uint count);
        void GetAt(uint index, out PropertyKey key);
        void GetValue([In] ref PropertyKey key, out PropertyValue value);
        void SetValue([In] ref PropertyKey key, [In] ref PropertyValue value);
        void Commit();
    }
    public static class InstallerShellLink {
        const string AppId = "io.github.smarttiger2338.akfes.messenger.windows.local";
        const ushort WideString = 31; // VT_LPWSTR
        static readonly Type ShellLink = Type.GetTypeFromCLSID(new Guid("00021401-0000-0000-C000-000000000046"));
        static readonly PropertyKey AppIdKey = new PropertyKey {
            format = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), id = 5 // PKEY_AppUserModel_ID
        };
        [DllImport("ole32.dll", ExactSpelling=true)]
        static extern int PropVariantClear(ref PropertyValue value);
        public static bool HasAppId(string path) {
            var shellLink = Activator.CreateInstance(ShellLink);
            var value = new PropertyValue();
            try {
                ((IPersistFile)shellLink).Load(path, 0); // STGM_READ
                var key = AppIdKey;
                ((IPropertyStore)shellLink).GetValue(ref key, out value);
                return value.type == WideString && String.Equals(Marshal.PtrToStringUni(value.pointer), AppId, StringComparison.Ordinal);
            } finally {
                PropVariantClear(ref value);
                Marshal.FinalReleaseComObject(shellLink);
            }
        }
        public static void SaveProperties(string path, bool unalias) {
            var shellLink = Activator.CreateInstance(ShellLink);
            try {
                var file = (IPersistFile)shellLink;
                file.Load(path, 2); // STGM_READWRITE, staged file only
                if (unalias) {
                    var data = (IShellLinkDataList)shellLink;
                    uint flags;
                    data.GetFlags(out flags);
                    data.SetFlags(flags | 0x01000000u | 0x00400000u); // SLDF_UNALIAS_ON_SAVE | SLDF_NO_KF_ALIAS
                }
                var store = (IPropertyStore)shellLink;
                var key = AppIdKey;
                var value = new PropertyValue { type = WideString, pointer = Marshal.StringToCoTaskMemUni(AppId) };
                try {
                    store.SetValue(ref key, ref value);
                    store.Commit();
                } finally { PropVariantClear(ref value); }
                file.Save(path, true);
            } finally { Marshal.FinalReleaseComObject(shellLink); }
        }
        [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
        static extern void SHChangeNotify(int change, uint flags, string item, IntPtr unused);
        public static void Notify(string path, bool created) {
            SHChangeNotify(created ? 2 : 0x2000, 5, path, IntPtr.Zero); // CREATE/UPDATEITEM, SHCNF_PATHW
        }
    }
}
'@
}
function Get-LinkListener {
    Get-NetTCPConnection -State Listen -LocalPort 1420 -ErrorAction SilentlyContinue
}
function Test-OwnedListener($socket) {
    $process = Get-Process -Id $socket.OwningProcess -ErrorAction SilentlyContinue
    return $socket.LocalAddress -eq '127.0.0.1' -and $process -and $process.Path -eq $exe
}
function Report([string]$suffix,[string]$message) {
    $message | Set-Content -LiteralPath "$Stage.$suffix.tmp" -Encoding UTF8
    [IO.File]::Move("$Stage.$suffix.tmp","$Stage.$suffix")
}
try {
    try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another installation is already in progress for this user.' }
    if (!(Test-Path -LiteralPath $app -PathType Leaf)) { throw 'Install the AKFES Windows local application first.' }
    [void][IO.Directory]::CreateDirectory($state)
    if ((Test-Path -LiteralPath $peer) -and (Get-FileHash -LiteralPath $peer).Hash -ne (Get-FileHash -LiteralPath "$Stage.crt").Hash) {
        throw 'This Windows user is already paired with a different Mac identity.'
    }
    foreach ($socket in @(Get-LinkListener)) {
        if (!(Test-OwnedListener $socket)) { throw 'Port 1420 is already in use by a different Windows program.' }
    }
    $sameExe = Test-SameFile $exe "$Stage.exe"
    $initExe = $exe
    if (!$sameExe) {
        Copy-Item -LiteralPath "$Stage.exe" -Destination $newExe
        $initExe = $newExe
    }
    $init = Start-Process -FilePath $initExe -ArgumentList ($arguments + ' -init') -Wait -PassThru
    if ($init.ExitCode -ne 0) { throw 'Could not initialize the Windows link identity.' }
    $self = Join-Path $state 'self.crt'
    if ((Test-Path -LiteralPath "$Stage.expected.crt") -and (Get-FileHash -LiteralPath $self).Hash -ne (Get-FileHash -LiteralPath "$Stage.expected.crt").Hash) {
        throw 'The Mac is already paired with a different Windows identity.'
    }
    if (!(Test-Path -LiteralPath $peer)) { [IO.File]::Copy("$Stage.crt",$peer,$false) }
    Copy-Item -LiteralPath $self -Destination "$Stage.windows.crt"
    $shell = New-Object -ComObject WScript.Shell
    $oldArguments = $arguments
    if (Test-Path -LiteralPath $startup) {
        $legacy = $shell.CreateShortcut($startup)
        if ($legacy.TargetPath -eq $exe -and $legacy.Arguments) { $oldArguments = $legacy.Arguments }
    }
    $old = @(Get-Process -Name 'AKFES-Mac-Link' -ErrorAction SilentlyContinue | Where-Object Path -eq $exe)
    $keepRunning = $false
    if ($sameExe -and $old.Count -eq 1) {
        $running = Get-CimInstance Win32_Process -Filter "ProcessId=$($old[0].Id)" -ErrorAction SilentlyContinue
        $keepRunning = $running.CommandLine -and $running.CommandLine.EndsWith(' ' + $arguments,[StringComparison]::Ordinal)
    }
    if ($old.Count -and !$keepRunning) {
        $stopped = $true
        $old | Stop-Process
        $old | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue
    }
    if (!$sameExe) {
        if (Test-Path -LiteralPath $exe) { [IO.File]::Replace($newExe,$exe,$backup) }
        else { [IO.File]::Move($newExe,$exe) }
        $replaced = $true
    }
    Report 'task' (@{sid=$sid;state=$state} | ConvertTo-Json -Compress)
    $deadline = [DateTime]::UtcNow.AddSeconds(50)
    $started = $false
    do {
        if (Test-Path -LiteralPath "$Stage.task-error") { throw (Get-Content -LiteralPath "$Stage.task-error" -Raw) }
        if (!$started -and (Test-Path -LiteralPath "$Stage.registered")) {
            & "$env:SystemRoot\System32\schtasks.exe" /Run /TN "\AKFES Mac Link - $sid" | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'The signed-in Windows user could not start the logon task.' }
            $started = $true
        }
        $owned = @(Get-LinkListener | Where-Object { Test-OwnedListener $_ })
        if ($started -and $owned.Count) { $ready = $true; break }
        Start-Sleep -Milliseconds 300
    } while ([DateTime]::UtcNow -lt $deadline)
    if (!$ready) { throw 'The logon task did not open the Windows loopback listener.' }
    if (!(Test-SameFile $icon "$Stage.ico")) {
        Copy-Item -LiteralPath "$Stage.ico" -Destination $newIcon
        if (Test-Path -LiteralPath $icon) { [IO.File]::Replace($newIcon,$icon,$oldIcon) }
        else { [IO.File]::Move($newIcon,$icon) }
        $iconPublished = $true
    }
    $profileHome = [Environment]::GetFolderPath('UserProfile')
    $programs = [IO.Path]::GetDirectoryName($shortcut)
    $localLink = (Test-LocalProfileFolder $state (Join-Path $profileHome 'AppData\Local\Programs\AKFES Windows Local\Mac Link')) -and
        (Test-LocalProfileFolder $programs (Join-Path $profileHome 'AppData\Roaming\Microsoft\Windows\Start Menu\Programs'))
    Initialize-ShellLinkInterop
    # Build only after publishing the final target so the persisted file metadata is current.
    if ($replaced -or !(Test-CurrentShortcut $shortcut)) {
        $link = $shell.CreateShortcut($newLink)
        try {
            $link.TargetPath = $exe
            $link.Arguments = $arguments + ' -launch'
            $link.WorkingDirectory = $root
            $link.IconLocation = "$icon,0"
            $link.Save()
        } finally { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($link) }
        if (!(Test-ShortcutFields $newLink)) { throw 'The staged Start menu shortcut does not match the installed application.' }
        [AKFES.InstallerShellLink]::SaveProperties($newLink,$localLink)
        if (!(Test-CurrentShortcut $newLink)) { throw 'Windows could not verify the saved Start menu shortcut.' }
        $created = !(Test-Path -LiteralPath $shortcut)
        if ($created) { [IO.File]::Move($newLink,$shortcut) }
        else { [IO.File]::Replace($newLink,$shortcut,$previousLink) }
        $linkPublished = $true
        if (!(Test-CurrentShortcut $shortcut)) { throw 'Windows could not reopen the published Start menu shortcut.' }
        [AKFES.InstallerShellLink]::Notify($shortcut,$created)
    } elseif ($iconPublished) {
        # The shortcut still points at the same icon path. Refresh Explorer's
        # entry when those bytes change, once during installation.
        [AKFES.InstallerShellLink]::Notify($icon,$false)
        [AKFES.InstallerShellLink]::Notify($shortcut,$false)
    }
    if ($legacy -and $legacy.TargetPath -eq $exe) { Remove-Item -LiteralPath $startup -ErrorAction SilentlyContinue }
    Report 'installed' 'ready'
    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -ErrorAction SilentlyContinue }
} catch {
    $reason = $_.Exception.Message
    try {
        if ($linkPublished) {
            if (Test-Path -LiteralPath $previousLink) { [IO.File]::Replace($previousLink,$shortcut,$newLink) }
            else { [IO.File]::Delete($shortcut) }
        }
        if ($iconPublished) {
            if (Test-Path -LiteralPath $oldIcon) { [IO.File]::Replace($oldIcon,$icon,$newIcon) }
            else { [IO.File]::Delete($icon) }
        }
        if ($replaced -and (Test-Path -LiteralPath $backup)) {
            $updated = @(Get-Process -Name 'AKFES-Mac-Link' -ErrorAction SilentlyContinue | Where-Object Path -eq $exe)
            if ($updated.Count) { $updated | Stop-Process; $updated | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue }
            [IO.File]::Replace($backup,$exe,$newExe)
        }
        if ($stopped -and !(Get-LinkListener)) { Start-Process -FilePath $exe -ArgumentList $oldArguments }
    } catch { $reason += " Previous helper recovery: " + $_.Exception.Message }
    Report 'installed' $reason
    exit 1
} finally {
    foreach ($file in @($newExe,$newIcon,$oldIcon,$newLink,$previousLink)) {
        if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -ErrorAction SilentlyContinue }
    }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
