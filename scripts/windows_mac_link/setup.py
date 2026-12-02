"""Install the per-user AKFES transport for an existing UTM Windows local app."""
import argparse
import base64
import ipaddress
import os
from pathlib import Path
import plistlib
import secrets
import ssl
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
UTM = "/Applications/UTM.app/Contents/MacOS/utmctl"
STATE = Path.home() / "Library/Application Support/AKFES/WindowsLink"
LABEL = "io.akfes.windows-link"
PLIST = Path.home() / "Library/LaunchAgents" / (LABEL + ".plist")


def write_atomic(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp.write(data)
        os.fchmod(tmp.fileno(), mode)
    os.replace(tmp.name, path)


class Guest:
    def __init__(self, vm):
        self.vm = vm
        self.tag = "akfes-link-" + secrets.token_hex(8)
        self.directory = "C:\\Windows\\Temp\\" + self.tag
        self.stage = self.directory + "\\setup"

    def upload(self, suffix, data):
        result = subprocess.run([UTM, "file", "push", self.vm, self.stage + suffix],
                                input=data, capture_output=True, check=True)
        if result.stderr:
            raise RuntimeError(result.stderr.decode(errors="replace"))

    def read(self, suffix):
        result = subprocess.run([UTM, "file", "pull", self.vm, self.stage + suffix], capture_output=True)
        return result.stdout if result.returncode == 0 and not result.stderr else b""

    def powershell(self, script):
        encoded = base64.b64encode(script.encode("utf-16le")).decode("ascii")
        subprocess.run([UTM, "exec", self.vm, "--cmd",
                        r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
                        "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], check=True)

    def install(self, windows_exe, gateway):
        # Only the signed-in user and the guest service exchange installation receipts here.
        self.powershell(r"""
            $ErrorActionPreference='Stop'
            $dir='STAGE_DIR'
            $who=(Get-CimInstance Win32_ComputerSystem).UserName
            if (!$who) {throw 'First sign in to the Windows desktop.'}
            $sid=([Security.Principal.NTAccount]$who).Translate([Security.Principal.SecurityIdentifier])
            $acl=New-Object Security.AccessControl.DirectorySecurity
            $acl.SetAccessRuleProtection($true,$false)
            foreach($id in @($sid.Value,'S-1-5-18','S-1-5-32-544')) {
                $identity=New-Object Security.Principal.SecurityIdentifier($id)
                $rule=New-Object Security.AccessControl.FileSystemAccessRule($identity,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
                $acl.AddAccessRule($rule)
            }
            [void][IO.Directory]::CreateDirectory($dir,$acl)
            $sid.Value | Set-Content -LiteralPath (Join-Path $dir 'setup.user') -Encoding ASCII
        """.replace("STAGE_DIR", self.directory))
        for _ in range(15):
            if self.read(".user").strip().startswith(b"S-1-"):
                break
            time.sleep(1)
        else:
            raise RuntimeError("Could not prepare the Windows installer. Sign in to the desktop and check UTM Guest Tools.")
        self.upload(".exe", windows_exe.read_bytes())
        self.upload(".ico", (HERE.parents[1] / "client-source/client/src-tauri/icons/brand/icon.ico").read_bytes())
        self.upload(".crt", (STATE / "self.crt").read_bytes())
        if (STATE / "peer.crt").exists():
            self.upload(".expected.crt", (STATE / "peer.crt").read_bytes())
        self.upload(".ps1", (HERE / "install-windows.ps1").read_bytes())
        # The guest service registers tasks. The installer and long-lived helper run as the app user.
        action = f'-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "{self.stage}.ps1" -Stage "{self.stage}" -Gateway {gateway}'
        script = r"""
            $ErrorActionPreference='Stop'
            $stage='STAGE_PATH'
            $registered=$false
            $previousXml=$null
            $previousAcl=$null
            try {
                $who=(Get-CimInstance Win32_ComputerSystem).UserName
                if (!$who) {throw 'First sign in to the Windows desktop.'}
                $sid=([Security.Principal.NTAccount]$who).Translate([Security.Principal.SecurityIdentifier]).Value
                if ($sid -ne (Get-Content -LiteralPath "$stage.user" -Raw).Trim()) {throw 'The interactive Windows user changed.'}
                $name="AKFES Mac Link - $sid"
                $user=New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
                $action=New-ScheduledTaskAction -Execute "$PSHOME\powershell.exe" -Argument 'INSTALL_ACTION'
                $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::FromMinutes(3))
                Register-ScheduledTask -TaskName 'TEMP_TASK' -Action $action -Principal $user -Settings $settings | Out-Null
                Start-ScheduledTask -TaskName 'TEMP_TASK'
                $deadline=[DateTime]::UtcNow.AddSeconds(85)
                while (!(Test-Path -LiteralPath "$stage.task")) {
                    if (Test-Path -LiteralPath "$stage.installed") {throw (Get-Content -LiteralPath "$stage.installed" -Raw)}
                    if ([DateTime]::UtcNow -gt $deadline) {throw 'Timed out preparing the Windows helper.'}
                    Start-Sleep -Milliseconds 250
                }
                $request=Get-Content -LiteralPath "$stage.task" -Raw | ConvertFrom-Json
                $state=[string]$request.state
                $profile=(Get-CimInstance Win32_UserProfile -Filter "SID='$sid'").LocalPath
                if (!$profile) {throw 'Cannot resolve the signed-in Windows profile.'}
                $folders="Registry::HKEY_USERS\$sid\Software\Microsoft\Windows\CurrentVersion\Explorer\Shell Folders"
                $local=(Get-ItemProperty -LiteralPath $folders -Name 'Local AppData' -ErrorAction SilentlyContinue).'Local AppData'
                if (!$local) {$local=Join-Path $profile 'AppData\Local'}
                $expected=[IO.Path]::GetFullPath((Join-Path $local 'Programs\AKFES Windows Local\Mac Link'))
                if ($request.sid -ne $sid -or $state -notmatch '^[A-Za-z]:\\' -or $state.Contains('"') -or
                    $state -ne $expected) {
                    throw 'Unexpected installation directory or user.'
                }
                $exe=Join-Path $state 'AKFES-Mac-Link.exe'
                $scheduler=New-Object -ComObject Schedule.Service
                $scheduler.Connect()
                $folder=$scheduler.GetFolder('\')
                $existing=Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction SilentlyContinue
                if ($existing) {
                    $priorUser=$existing.Principal.UserId
                    if ($priorUser -notmatch '^S-1-') {$priorUser=([Security.Principal.NTAccount]$priorUser).Translate([Security.Principal.SecurityIdentifier]).Value}
                    if ($priorUser -ne $sid -or $existing.Actions.Count -ne 1 -or $existing.Actions[0].Execute -ne $exe) {
                        throw 'A different scheduled task already uses the AKFES task name.'
                    }
                    $previousXml=Export-ScheduledTask -TaskName $name -TaskPath '\'
                    $previousAcl=$folder.GetTask($name).GetSecurityDescriptor(4)
                }
                $argsText='-role windows -state "'+$state+'" -gateway GATEWAY_IP'
                $run=New-ScheduledTaskAction -Execute $exe -Argument $argsText -WorkingDirectory $state
                $trigger=New-ScheduledTaskTrigger -AtLogOn -User $sid
                $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable
                Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $run -Trigger $trigger -Principal $user -Settings $settings -Force | Out-Null
                $registered=$true
                $task=$folder.GetTask($name)
                # Set only this application's task DACL. Its default descriptor may contain noncanonical ACEs.
                $taskDacl="D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;$sid)"
                $task.SetSecurityDescriptor($taskDacl,0x10)
                'registered' | Set-Content -LiteralPath "$stage.registered" -Encoding ASCII
                $deadline=[DateTime]::UtcNow.AddSeconds(60)
                while (!(Test-Path -LiteralPath "$stage.installed")) {
                    if ([DateTime]::UtcNow -gt $deadline) {throw 'Timed out activating the Windows logon task.'}
                    Start-Sleep -Milliseconds 250
                }
                $result=(Get-Content -LiteralPath "$stage.installed" -Raw).Trim()
                if ($result -ne 'ready') {throw $result}
            } catch {
                $result=$_.Exception.Message.Trim()
                $result | Set-Content -LiteralPath "$stage.task-error" -Encoding UTF8
                if ($registered) {
                    if ($previousXml) {
                        Register-ScheduledTask -TaskName $name -TaskPath '\' -Xml $previousXml -Force | Out-Null
                        $folder.GetTask($name).SetSecurityDescriptor($previousAcl,0)
                    }
                    else {Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false}
                }
                if ((Test-Path -LiteralPath "$stage.task") -and !(Test-Path -LiteralPath "$stage.installed")) {
                    $deadline=[DateTime]::UtcNow.AddSeconds(15)
                    while (!(Test-Path -LiteralPath "$stage.installed") -and [DateTime]::UtcNow -lt $deadline) {Start-Sleep -Milliseconds 200}
                }
                if (Test-Path -LiteralPath "$stage.installed") {
                    $limitedResult=(Get-Content -LiteralPath "$stage.installed" -Raw).Trim()
                    if ($limitedResult -ne 'ready') {$result=$limitedResult}
                }
            }
            $result | Set-Content -LiteralPath "$stage.status.tmp" -Encoding UTF8
            [IO.File]::Move("$stage.status.tmp","$stage.status")
        """
        self.powershell(script.replace("STAGE_PATH", self.stage).replace("TEMP_TASK", self.tag)
                        .replace("INSTALL_ACTION", action).replace("GATEWAY_IP", str(gateway)))
        for _ in range(165):
            status = self.read(".status").decode("utf-8-sig").strip()
            if status == "ready":
                return self.read(".windows.crt")
            if status:
                raise RuntimeError(status)
            time.sleep(1)
        raise RuntimeError("Windows setup timed out. Check that the desktop is signed in and UTM Guest Tools is running.")

    def cleanup(self):
        suffixes = (".exe",".ico",".crt",".expected.crt",".ps1",".user",".task",".registered",".task-error",".installed",".status",".windows.crt",".health")
        files = ",".join(f"'{self.stage}{suffix}'" for suffix in suffixes)
        self.powershell(f"Unregister-ScheduledTask -TaskName '{self.tag}' -Confirm:$false -ErrorAction SilentlyContinue; "
                        f"Remove-Item -LiteralPath {files} -Force -ErrorAction SilentlyContinue; "
                        f"if (Test-Path -LiteralPath '{self.directory}') {{[IO.Directory]::Delete('{self.directory}', $false)}}")

    def check_server(self):
        self.powershell(f"""
            for ($i=0; $i -lt 12; $i++) {{
                try {{
                    $r=Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 http://127.0.0.1:1420/health/ready
                    if ($r.StatusCode -eq 200) {{
                        'ready' | Set-Content -Encoding ASCII '{self.stage}.health'
                        break
                    }}
                }} catch {{ }}
                Start-Sleep -Milliseconds 700
            }}
        """)
        for _ in range(75):
            if self.read(".health").strip() == b"ready":
                return
            time.sleep(1)
        raise RuntimeError("Pairing is installed. The Windows loopback health check could not reach the Mac Docker server.")


def local_port():
    config = HERE.parents[1] / ".akfes-docker/akfes-mac-local/compose.env"
    for line in config.read_text().splitlines():
        key, _, value = line.partition("=")
        if key == "AKFES_LOCAL_WEB_PORT":
            port = int(value)
            if 0 < port <= 65535:
                return str(port)
    raise ValueError("The Mac Docker server port is missing. Start the Mac Docker server first.")


def build(output, target_os, arch):
    flags = "-s -w" + (" -H windowsgui" if target_os == "windows" else "")
    env = dict(os.environ, CGO_ENABLED="0", GOTOOLCHAIN="local", GO111MODULE="off", GOOS=target_os, GOARCH=arch)
    subprocess.run(["go","build","-trimpath","-ldflags",flags,"-o",str(output),"."],
                   cwd=HERE, env=env, check=True)


def install(args):
    gateway = ipaddress.IPv4Address(args.gateway)
    interfaces = subprocess.check_output(["/sbin/ifconfig",args.interface], text=True)
    if not gateway.is_private or f"inet {gateway} " not in interfaces or not args.interface.startswith("bridge"):
        raise ValueError("Choose the private IPv4 address assigned to the UTM bridge.")
    port = local_port()
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    guest = Guest(args.vm)
    with tempfile.TemporaryDirectory() as scratch:
        host = Path(scratch) / "mac-link"
        windows = Path(scratch) / "AKFES-Mac-Link.exe"
        arch = {"arm64":"arm64","x86_64":"amd64"}[os.uname().machine]
        build(host,"darwin",arch)
        build(windows,"windows",args.windows_arch)
        subprocess.run([str(host),"-role","mac","-state",str(STATE),"-init"], check=True)
        try:
            cert = guest.install(windows, gateway)
            ssl.PEM_cert_to_DER_cert(cert.decode("ascii"))
            peer = STATE / "peer.crt"
            if peer.exists() and peer.read_bytes() != cert:
                raise ValueError("This Mac is paired with a different Windows identity.")
            write_atomic(peer, cert, 0o600)
            write_atomic(STATE / "mac-link", host.read_bytes(), 0o700)
            PLIST.parent.mkdir(exist_ok=True)
            command = [str(STATE / "mac-link"), "-role", "mac", "-state", str(STATE),
                       "-interface", args.interface, "-gateway", str(gateway), "-web-port", port]
            job = dict(Label=LABEL, ProgramArguments=command, RunAtLoad=True, KeepAlive=True, ThrottleInterval=10)
            write_atomic(PLIST, plistlib.dumps(job), 0o600)
            domain = f"gui/{os.getuid()}"
            subprocess.run(["launchctl", "bootout", domain + "/" + LABEL], capture_output=True)
            subprocess.run(["launchctl", "bootstrap", domain, str(PLIST)], check=True)
            guest.check_server()
        finally:
            guest.cleanup()
    print("연결 설정 완료. Windows 시작 메뉴에서 AKFES Secure Messenger를 여세요.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--vm", default="Windows")
    parser.add_argument("--interface", default="bridge100")
    parser.add_argument("--gateway", default="192.168.64.1")
    parser.add_argument("--windows-arch", choices=("arm64","amd64"), default="arm64")
    try:
        install(parser.parse_args())
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
