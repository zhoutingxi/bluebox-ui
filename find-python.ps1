# ============================================================
#  Finds a Python interpreter that can import Pillow.
#
#  Prints the chosen interpreter path to stdout (nothing else).
#  Exits quietly when none is usable.
#
#  WHY: a machine may have several Python installations, and
#  "first found" is not the same as "usable". We test every
#  candidate with a real `import PIL` and pick the first that works.
#
#  NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads
#  .ps1 as ANSI, so non-ASCII characters can break parsing.
# ============================================================

$ErrorActionPreference = 'SilentlyContinue'

$here = $PSScriptRoot
if (-not $here) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }

$candidates = New-Object System.Collections.Generic.List[string]

# 1) bundled python next to this script (optional, for portable builds)
$bundled = Join-Path $here 'python\python.exe'
if (Test-Path $bundled) { [void]$candidates.Add($bundled) }

# 2) ComfyUI portable python on any drive (A..Z, covers unusual letters)
foreach ($letter in ([char[]](65..90))) {
    $p = "${letter}:\ComfyUI_windows_portable\python_embeded\python.exe"
    if (Test-Path $p) { [void]$candidates.Add($p) }
}

# 3) python / python3 on PATH
foreach ($name in @('python', 'python3')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { [void]$candidates.Add($cmd.Source) }
}

# 4) common per-user install locations
$localApp = $env:LOCALAPPDATA
if ($localApp) {
    $pyRoot = Join-Path $localApp 'Programs\Python'
    if (Test-Path $pyRoot) {
        Get-ChildItem -Path $pyRoot -Filter 'python.exe' -Recurse -Depth 2 -ErrorAction SilentlyContinue |
            ForEach-Object { [void]$candidates.Add($_.FullName) }
    }
}

# 5) C:\Python3xx style installs
Get-ChildItem -Path 'C:\' -Filter 'python.exe' -Depth 1 -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch 'ComfyUI' } |
    ForEach-Object { [void]$candidates.Add($_.FullName) }

# De-duplicate while keeping order
$seen = @{}
$unique = New-Object System.Collections.Generic.List[string]
foreach ($c in $candidates) {
    $key = $c.ToLowerInvariant()
    if (-not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        [void]$unique.Add($c)
    }
}

# Test each candidate for a working Pillow.
# IMPORTANT: do not trust the exit code alone. A non-Python executable
# (or a broken stub) may also return 0. Ask for a unique marker string
# and require it to appear in stdout.
$marker = 'PILLOW_OK_7F3A9C'
$probe = "import PIL, sys; sys.stdout.write('${marker}' + PIL.__version__)"

foreach ($py in $unique) {
    $exe = $py
    if (-not (Test-Path $exe)) {
        $cmd = Get-Command $exe -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) { $exe = $cmd.Source } else { continue }
    }

    $out = & $exe -c $probe 2>$null
    if ($LASTEXITCODE -eq 0 -and $out -and ("$out" -like "*${marker}*")) {
        Write-Output $exe
        exit 0
    }
}

# Nothing usable found
exit 0
