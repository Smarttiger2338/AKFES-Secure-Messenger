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
$fullRelease = Join-Path $root 'BUILD_AND_DEPLOY_AKFES_VULTR.ps1'

foreach ($path in @($fullRelease)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required file is missing: $path" }
}

$releaseArgs = @{
    Server = $Server
    User = $User
    IdentityFile = $IdentityFile
    ExpectedFingerprint = $ExpectedFingerprint
    KeepReleaseCount = $KeepReleaseCount
}
if($ServerOnly){$releaseArgs.ServerOnly=$true}
if($BuildOnly){$releaseArgs.BuildOnly=$true}
& $fullRelease @releaseArgs
if ($LASTEXITCODE -ne 0) { throw "AKFES release failed (exit $LASTEXITCODE)." }
