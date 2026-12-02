[CmdletBinding()]
param(
    [ValidatePattern('^(x86_64|aarch64|i686)-pc-windows-(msvc|gnu|gnullvm)$')]
    [string]$Target
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$client = Join-Path $root 'client-source/client'
$previousCargoTarget = $env:CARGO_TARGET_DIR
$previousConfig = $env:TAURI_CONFIG

if (-not $Target) {
    $version = & rustc -vV
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the Rust host toolchain.' }
    $hostLine = $version | Where-Object { $_ -match '^host: ' } | Select-Object -First 1
    if ($hostLine -notmatch '^host: (\S+-pc-windows-(msvc|gnu|gnullvm))$') {
        throw 'Run on Windows or pass -Target with a configured Windows cross compiler.'
    }
    $Target = $Matches[1]
}
$targetDirectory = if ($previousCargoTarget) {
    [IO.Path]::GetFullPath($previousCargoTarget)
} else {
    Join-Path $root '.local-test/windows-target'
}
$outputDirectory = Join-Path $root 'Windows-app'

Push-Location $client
try {
    if (-not (Test-Path -LiteralPath 'node_modules/.bin/vite')) {
        & npm ci
        if ($LASTEXITCODE -ne 0) { throw "npm ci failed (exit $LASTEXITCODE)." }
    }
    & npm run build:windows:local
    if ($LASTEXITCODE -ne 0) { throw "Windows frontend build failed (exit $LASTEXITCODE)." }
    $env:CARGO_TARGET_DIR = $targetDirectory
    $env:TAURI_CONFIG = Get-Content -LiteralPath 'src-tauri/tauri.local-windows.conf.json' -Raw
    & cargo build --manifest-path src-tauri/Cargo.toml --locked --release --target $Target --features tauri/custom-protocol
    if ($LASTEXITCODE -ne 0) { throw "Windows native build failed (exit $LASTEXITCODE)." }

    $exe = Join-Path $targetDirectory "$Target/release/akfes-messenger-client.exe"
    $runtimeFiles = @(& (Join-Path $root 'client-source/scripts/Get-AkfesWindowsRuntime.ps1') -ApplicationExe $exe -RequireLoader:($Target -match '-gnu(llvm)?$'))
    New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null
    foreach ($file in $runtimeFiles) {
        Copy-Item -LiteralPath $file.FullName -Destination $outputDirectory -Force
    }
    $destination = Join-Path $outputDirectory 'AKFES-Secure-Messenger.exe'
    Copy-Item -LiteralPath $exe -Destination $destination -Force
    Write-Host "Windows local app: $destination"
} finally {
    $env:CARGO_TARGET_DIR = $previousCargoTarget
    $env:TAURI_CONFIG = $previousConfig
    Pop-Location
}
