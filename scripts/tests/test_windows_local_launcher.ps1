# Run with PowerShell. Exercise the launcher in a disposable copy without a Docker engine.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$work = Join-Path ([IO.Path]::GetTempPath()) ("akfes-windows-launch-" + [Guid]::NewGuid().ToString('N'))
$state = Join-Path $work '.local-test'
$oldLocalAppData = $env:LOCALAPPDATA
$urls = [System.Collections.Generic.List[string]]::new()
function docker { $global:LASTEXITCODE = 0 }
function node { $global:LASTEXITCODE = 0 }
function npm { $global:LASTEXITCODE = 0 }
function python { throw 'fixture stops before creating a Python environment' }
function Invoke-WebRequest([switch]$UseBasicParsing, [string]$Uri, [int]$TimeoutSec) {
    if ($Uri -ne 'http://127.0.0.1:1420/health/ready') { throw 'Unexpected health target' }
    [pscustomobject]@{ StatusCode = 200 }
}
function Start-Process([string]$FilePath, [string]$WorkingDirectory) { $urls.Add($FilePath) }
function Start-Sleep([int]$Milliseconds, [int]$Seconds) {}
try {
    foreach ($dir in @('client-source/client/node_modules', 'server-source/deploy/windows-local', 'Windows-app')) {
        New-Item -ItemType Directory -Path (Join-Path $work $dir) -Force | Out-Null
    }
    $launcher = Join-Path $work 'START_LOCAL_TEST.ps1'
    Copy-Item -LiteralPath (Join-Path $repo 'START_LOCAL_TEST.ps1') -Destination $launcher
    New-Item -ItemType File -Path (Join-Path $work 'server-source/deploy/windows-local/compose.yaml') | Out-Null
    $exe = Join-Path $work 'Windows-app/AKFES-Secure-Messenger.exe'
    Set-Content -LiteralPath (Join-Path $work 'BUILD_WINDOWS_APP.ps1') -Value 'New-Item -ItemType File -Path (Join-Path $PSScriptRoot "Windows-app/AKFES-Secure-Messenger.exe") | Out-Null'
    & $launcher -NativeApp *> $null
    if ($urls.Count -ne 1 -or $urls[0] -ne $exe -or -not (Test-Path -LiteralPath $exe)) { throw 'Native first launch failed' }

    $shared = Join-Path $state 'invite-code.txt'
    $dedicated = Join-Path $state 'windows-docker-invite.txt'
    $original = [IO.File]::ReadAllText($dedicated)
    if ($original.Length -lt 24 -or [IO.File]::ReadAllText($shared) -ne $original) { throw 'First invite mismatch' }
    Remove-Item -LiteralPath $dedicated
    & $launcher -NoBrowser *> $null
    if ([IO.File]::ReadAllText($dedicated) -ne $original -or $urls.Count -ne 1) { throw 'Legacy invite migration failed' }
    Remove-Item -LiteralPath $dedicated
    [IO.File]::WriteAllText($shared, 'separate-standalone-invite')
    & $launcher *> $null
    if ([IO.File]::ReadAllText($shared) -ne $original -or [IO.File]::ReadAllText($dedicated) -ne $original) { throw 'Recovery from the original Docker startup note failed' }
    if ($urls.Count -ne 3 -or $urls[1] -ne 'http://127.0.0.1:1420/?test-client=alice' -or $urls[2] -ne 'http://127.0.0.1:1420/?test-client=bob') { throw 'Browser launch changed' }
    Remove-Item -LiteralPath (Join-Path $state 'TEST-INFO.txt')
    [IO.File]::WriteAllText($shared, 'another-standalone-invite')
    & $launcher -NativeApp *> $null
    if ([IO.File]::ReadAllText($shared) -ne $original -or $urls.Count -ne 4) { throw 'Restart accepted the wrong invite' }

    # Simulate upgrading a user who next opens the standalone launcher first.
    Remove-Item -LiteralPath $dedicated
    Remove-Item -LiteralPath (Join-Path $state 'TEST-INFO.txt')
    $env:LOCALAPPDATA = Join-Path $work 'local-app-data'
    $standalone = Join-Path $work 'START_LOCAL_TEST_NO_DOCKER.ps1'
    Copy-Item -LiteralPath (Join-Path $repo 'START_LOCAL_TEST_NO_DOCKER.ps1') -Destination $standalone
    try {
        & $standalone -NoBrowser *> $null
        throw 'Standalone launcher missed the dependency fixture'
    } catch {
        if ($_.Exception.Message -ne 'fixture stops before creating a Python environment') { throw }
    }
    if ([IO.File]::ReadAllText($dedicated) -ne $original -or [IO.File]::ReadAllText($shared) -eq $original) { throw 'Standalone startup lost the legacy Docker invite' }
    & $launcher -NoBrowser *> $null
    if ([IO.File]::ReadAllText($shared) -ne $original) { throw 'Switching back to Docker restored the wrong invite' }
    Write-Output 'PASS native and browser launch, first native build, legacy invite migration, recovery, standalone switch and restart.'
} finally {
    $env:LOCALAPPDATA = $oldLocalAppData
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
}
