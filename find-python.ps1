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
#  ALSO: the video editor needs numpy + av. A Python that has Pillow
#  but lacks those would start the proxy successfully while the
#  /video-sequence endpoint fails at request time. So we rank
#  candidates: a FULL match (PIL+numpy+av) wins over a basic one.
#
#  MULTIPLE COMFY PACKS
#  --------------------
#  Same-machine setups often carry several repacks (Aki, etc.).
#  Their folder names are NOT always "ComfyUI_windows_portable",
#  so name-based scanning alone would miss them or pick the wrong
#  interpreter. Two mechanisms handle this:
#
#    1. -ComfyRoot <path>   explicit override (the launcher pass;
#                           users already picked a pack there, so the
#                           proxy must use THAT pack's Python).
#    2. comfy-root.txt      remembers the last choice, so running
#                           "start proxy only" stays consistent.
#
#  When several DIFFERENT packs are still found and none was given,
#  we print them for the caller to show a menu. With exactly one,
#  there is nothing to ask - it is used silently.
#
#  NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads
#  .ps1 as ANSI, so non-ASCII characters can break parsing.
# ============================================================

param(
    [string]$ComfyRoot = ''
)

$ErrorActionPreference = 'SilentlyContinue'

$here = $PSScriptRoot
if (-not $here) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }

# ------------------------------------------------------------------
#  Probe helpers
# ------------------------------------------------------------------
$markerFull  = 'PYFULL_7F3A9C'
$markerBasic = 'PYBASIC_7F3A9C'
$probeFull   = "import PIL, numpy, av, sys; sys.stdout.write('${markerFull}')"
$probeBasic  = "import PIL, sys; sys.stdout.write('${markerBasic}')"

# Returns 'full' | 'basic' | ''
function Test-Python([string]$exe) {
    if (-not $exe) { return '' }
    if (-not (Test-Path -LiteralPath $exe)) {
        $cmd = Get-Command $exe -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) { $exe = $cmd.Source } else { return '' }
    }

    $out = & $exe -c $probeFull 2>$null
    if ($LASTEXITCODE -eq 0 -and $out -and ("$out" -like "*${markerFull}*")) { return 'full' }

    $out2 = & $exe -c $probeBasic 2>$null
    if ($LASTEXITCODE -eq 0 -and $out2 -and ("$out2" -like "*${markerBasic}*")) { return 'basic' }

    return ''
}

# Given a ComfyUI pack root, return its bundled python.exe if it works.
function Get-PythonFromRoot([string]$root) {
    if (-not $root) { return $null }
    $exe = Join-Path $root 'python_embeded\python.exe'
    if (-not (Test-Path -LiteralPath $exe)) { return $null }
    $level = Test-Python $exe
    if ($level -eq 'full') {
        return [pscustomobject]@{ Path = $exe; Level = 'full' }
    }
    if ($level -eq 'basic') {
        return [pscustomobject]@{ Path = $exe; Level = 'basic' }
    }
    return $null
}

# ------------------------------------------------------------------
#  1) Explicit root passed by the caller
# ------------------------------------------------------------------
if ($ComfyRoot) {
    $hit = Get-PythonFromRoot $ComfyRoot
    if ($hit) {
        Write-Output $hit.Path
        exit 0
    }
    # Fall through: the chosen pack had no usable python, keep looking.
}

# ------------------------------------------------------------------
#  2) Remembered root (written by the caller after a pick)
# ------------------------------------------------------------------
$memo = Join-Path $here 'comfy-root.txt'
if (Test-Path -LiteralPath $memo) {
    $saved = (Get-Content -LiteralPath $memo -TotalCount 1)
    if ($saved) {
        $hit = Get-PythonFromRoot $saved.Trim()
        if ($hit) {
            Write-Output $hit.Path
            exit 0
        }
    }
}

# ------------------------------------------------------------------
#  3) Scan for ComfyUI packs (reuse find-comfyui.ps1 so both scripts
#     agree on what counts as a pack)
# ------------------------------------------------------------------
$comfyRoots = @()
$finder = Join-Path $here 'find-comfyui.ps1'
if (Test-Path -LiteralPath $finder) {
    $comfyRoots = @(& powershell -NoProfile -ExecutionPolicy Bypass -File $finder 2>$null |
                   Where-Object { $_ -and $_.Trim() } | ForEach-Object { $_.Trim() })
}

$fullHits  = New-Object System.Collections.Generic.List[string]
$basicHits = New-Object System.Collections.Generic.List[string]

foreach ($root in $comfyRoots) {
    $hit = Get-PythonFromRoot $root
    if (-not $hit) { continue }
    if ($hit.Level -eq 'full') { [void]$fullHits.Add($hit.Path) }
    else { [void]$basicHits.Add($hit.Path) }
}

# A usable interpreter inside a real ComfyUI pack is exactly what we
# want. If every found pack yields the same python, there is no
# ambiguity to resolve - just use it.
$allHits = @($fullHits) + @($basicHits)
$distinct = $allHits | Select-Object -Unique

if ($fullHits.Count -gt 0) {
    Write-Output $fullHits[0]
    exit 0
}
if ($basicHits.Count -gt 0) {
    Write-Output $basicHits[0]
    exit 0
}

# ------------------------------------------------------------------
#  4) Last resort: loose python.exe locations, but ONLY when no pack
#     provided a usable interpreter (keeps behaviour predictable).
# ------------------------------------------------------------------
$loose = New-Object System.Collections.Generic.List[string]

$bundled = Join-Path $here 'python\python.exe'
if (Test-Path -LiteralPath $bundled) { [void]$loose.Add($bundled) }

foreach ($name in @('python', 'python3')) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { [void]$loose.Add($cmd.Source) }
}

$localApp = $env:LOCALAPPDATA
if ($localApp) {
    $pyRoot = Join-Path $localApp 'Programs\Python'
    if (Test-Path -LiteralPath $pyRoot) {
        Get-ChildItem -LiteralPath $pyRoot -Filter 'python.exe' -Recurse -Depth 2 -ErrorAction SilentlyContinue |
            ForEach-Object { [void]$loose.Add($_.FullName) }
    }
}

Get-ChildItem -Path 'C:\' -Filter 'python.exe' -Depth 1 -ErrorAction SilentlyContinue |
    Where-Object { $_.FullName -notmatch 'ComfyUI' } |
    ForEach-Object { [void]$loose.Add($_.FullName) }

$looseFull  = $null
$looseBasic = $null
$seen = @{}
foreach ($py in $loose) {
    $key = $py.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { continue }
    $seen[$key] = $true

    $level = Test-Python $py
    if ($level -eq 'full') { $looseFull = $py; break }
    if ($level -eq 'basic' -and -not $looseBasic) { $looseBasic = $py }
}

if ($looseFull)  { Write-Output $looseFull;  exit 0 }
if ($looseBasic) { Write-Output $looseBasic; exit 0 }

exit 0
