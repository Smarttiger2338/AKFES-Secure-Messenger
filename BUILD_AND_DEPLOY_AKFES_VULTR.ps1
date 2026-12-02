param(
    [string]$IdentityFile = $env:AKFES_DEPLOY_IDENTITY_FILE,
    [string]$Server = $env:AKFES_DEPLOY_SERVER,
    [string]$User = $env:AKFES_DEPLOY_USER,
    [string]$ExpectedFingerprint = $env:AKFES_DEPLOY_HOST_FINGERPRINT,
    [switch]$ServerOnly,
    [switch]$BuildOnly,
    [ValidateRange(1, 20)]
    [int]$KeepReleaseCount = 3
)

$ErrorActionPreference = 'Stop'

$root = $PSScriptRoot
$clientSource = Join-Path $root 'client-source'
$clientBuild = Join-Path $clientSource 'scripts\build-vultr-production-client.ps1'
$installerOutput = Join-Path $root 'AKFES-Windows-Client-Installer'
$webDist = Join-Path $clientSource 'client\dist'
$serverSource = Join-Path $root 'server-source'
$archive = Join-Path $root 'AKFES-Server-Release.tar.gz'
$deployScript = Join-Path $root 'DEPLOY_AKFES_VULTR_V10.ps1'

foreach ($required in @($clientBuild, $serverSource, $deployScript)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Required path is missing: $required" }
}
if (-not $BuildOnly) {
    if ($Server -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]*$' -or $User -notmatch '^[a-zA-Z_][a-zA-Z0-9_.-]*[$]?$') {
        throw 'Supply the SSH hostname and user with -Server and -User or the AKFES_DEPLOY_SERVER and AKFES_DEPLOY_USER environment variables.'
    }
    if ($ExpectedFingerprint -cnotmatch '^SHA256:[A-Za-z0-9+/]{43}$') {
        throw 'Supply the verified ED25519 host fingerprint with -ExpectedFingerprint or AKFES_DEPLOY_HOST_FINGERPRINT.'
    }
    if (-not $IdentityFile -or -not (Test-Path -LiteralPath $IdentityFile -PathType Leaf)) {
        throw 'Supply the private-key file path with -IdentityFile or AKFES_DEPLOY_IDENTITY_FILE.'
    }
}

Write-Host '1/3 Building the canonical production client source...' -ForegroundColor Cyan
if ($ServerOnly) { & $clientBuild -WebOnly } else { & $clientBuild -OutputDirectory $installerOutput }
if ($LASTEXITCODE -ne 0) { throw "Client build failed (exit $LASTEXITCODE)." }
if (-not (Test-Path -LiteralPath (Join-Path $webDist 'index.html') -PathType Leaf)) { throw 'The web client was not produced.' }
if (-not $ServerOnly -and -not (Test-Path -LiteralPath (Join-Path $installerOutput 'AKFES-Secure-Messenger-Setup.exe') -PathType Leaf)) {
    throw 'The Windows installer was not produced.'
}

Write-Host '2/3 Packaging the production server and web client...' -ForegroundColor Cyan
& node (Join-Path $serverSource 'release\package-server.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Server archive creation failed.' }
$archiveHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash
Write-Host "Server archive SHA-256: $archiveHash" -ForegroundColor Green

if ($BuildOnly) {
    Write-Host 'Release files are ready.' -ForegroundColor Green
    Write-Host "Server archive: $archive"
    if (-not $ServerOnly) { Write-Host "Windows installer: $(Join-Path $installerOutput 'AKFES-Secure-Messenger-Setup.exe')" }
    return
}

Write-Host '3/3 Uploading and validating the release on Vultr...' -ForegroundColor Cyan
& $deployScript -Server $Server -User $User -IdentityFile $IdentityFile -ExpectedFingerprint $ExpectedFingerprint -ExpectedArchiveHash $archiveHash -KeepReleaseCount $KeepReleaseCount
if ($LASTEXITCODE -ne 0) { throw "Vultr deployment failed (exit $LASTEXITCODE)." }

Write-Host ''
Write-Host 'Deployment complete.' -ForegroundColor Green
if (-not $ServerOnly) { Write-Host "Windows installer: $(Join-Path $installerOutput 'AKFES-Secure-Messenger-Setup.exe')" }
Write-Host 'Web messenger: https://api.akfes.pe.kr/'
