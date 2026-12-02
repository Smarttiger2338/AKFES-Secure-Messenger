param(
    [Parameter(Mandatory=$true)][string]$ApplicationExe,
    [switch]$RequireLoader
)

$ErrorActionPreference = 'Stop'
$exe = Get-Item -LiteralPath $ApplicationExe
if ($PSBoundParameters.ContainsKey('RequireLoader') -and -not $RequireLoader) { return }
$loader = Join-Path $exe.DirectoryName 'WebView2Loader.dll'
if (-not (Test-Path -LiteralPath $loader -PathType Leaf)) {
    if ($RequireLoader) { throw 'The GNU Windows build is missing WebView2Loader.dll.' }
    return # MSVC links the WebView2 loader into the executable.
}

$inspect = Get-Command -Name llvm-objdump,x86_64-w64-mingw32-objdump,aarch64-w64-mingw32-objdump,i686-w64-mingw32-objdump,objdump -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $inspect) { throw 'The GNU Windows compiler objdump is required to package runtime DLLs.' }
$toolDir = Split-Path -Parent $inspect.Source
$machine = (& $inspect.Source -f $exe.FullName | Select-String 'file format (\S+)').Matches.Groups[1].Value
$arch = switch -Regex ($machine) {
    '(x86-64|x86_64|pei-x86-64)$' { 'x86_64' }
    '(arm64|aarch64).*' { 'aarch64' }
    '(i386|i686)$' { 'i686' }
    default { throw "Unrecognized Windows executable architecture: $machine" }
}
$runtimeDirs = @($exe.DirectoryName, $toolDir, (Join-Path (Split-Path -Parent $toolDir) "$arch-w64-mingw32/bin"))
$pending = [System.Collections.Generic.Queue[System.IO.FileInfo]]::new()
$pending.Enqueue($exe)
$included = @{}
while ($pending.Count) {
    $imports = & $inspect.Source -p $pending.Dequeue().FullName
    if ($LASTEXITCODE) { throw 'Could not inspect the executable or a Windows runtime DLL.' }
    foreach ($line in $imports) {
        if ($line -notmatch '^\s*DLL Name:\s*(WebView2Loader|libunwind|libgcc_s_(?:seh|sjlj|dw2)-1|libwinpthread-1|libstdc\+\+-6|libc\+\+)\.dll\s*$') { continue }
        $name = $Matches[1] + '.dll'
        if ($included.ContainsKey($name)) { continue }
        if ($name -ieq 'WebView2Loader.dll') {
            $file = Get-Item -LiteralPath $loader
        } else {
            $file = $runtimeDirs | ForEach-Object { Get-Item -LiteralPath (Join-Path $_ $name) -ErrorAction SilentlyContinue } | Select-Object -First 1
            if (-not $file) { throw "Cannot package required $name. Put the matching compiler runtime beside $ApplicationExe." }
        }
        $header = & $inspect.Source -f $file.FullName
        if ($LASTEXITCODE -or -not ($header -match ('file format ' + [regex]::Escape($machine) + '$'))) {
            throw "Wrong architecture for $name (expected $machine)."
        }
        $included[$name] = $true
        $pending.Enqueue($file)
        $file
    }
}
