# ============================================================
#  Finds ComfyUI portable installations.
#
#  Prints one install root per line to stdout (nothing else).
#  "Root" means a folder containing run_nvidia_gpu.bat.
#
#  WHY a separate script: a machine may have several ComfyUI
#  portable folders. Silently picking the first one found would
#  start the wrong instance (different models, plugins,
#  workflows) while the page still connects normally on 8188,
#  so the user might not notice.
#
#  CACHE (comfy-cache.txt)
#  -----------------------
#  Scanning every drive on every launch is wasteful once the
#  folders are known. Results are cached next to this script:
#
#    1. Read cache -> verify each recorded root still has
#       run_nvidia_gpu.bat. Surviving entries are reused as-is.
#    2. Only when the cache is missing or every entry went
#       stale do we fall back to a full scan.
#
#  We still rescan when the cache is empty because a user may
#  have just installed a new pack. Stale entries are dropped
#  automatically, so moving/deleting a pack self-heals.
#
#  To force a rescan, delete comfy-cache.txt.
#
#  NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads
#  .ps1 as ANSI, so non-ASCII characters can break parsing.
# ============================================================

$ErrorActionPreference = 'SilentlyContinue'

$here = $PSScriptRoot
if (-not $here) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }

$cacheFile = Join-Path $here 'comfy-cache.txt'

# ------------------------------------------------------------------
#  Helper: a root is valid when it still contains run_nvidia_gpu.bat
#  (or run_cpu.bat, for CPU-only packs).
# ------------------------------------------------------------------
function Test-Root([string]$path) {
    if (-not $path) { return $false }

    $drive = $null
    if ($path -match '^([A-Za-z]):') { $drive = $Matches[1] + ':' }
    if ($drive -and -not (Test-Path -LiteralPath ($drive + '\'))) { return $false }

    if (Test-Path -LiteralPath (Join-Path $path 'run_nvidia_gpu.bat')) { return $true }
    if (Test-Path -LiteralPath (Join-Path $path 'run_cpu.bat')) { return $true }
    return $false
}

# ------------------------------------------------------------------
#  1) Try the cache first
# ------------------------------------------------------------------
$cached = New-Object System.Collections.Generic.List[string]
$cacheWasUsed = $false

if (Test-Path -LiteralPath $cacheFile) {
    $lines = Get-Content -LiteralPath $cacheFile -ErrorAction SilentlyContinue
    foreach ($raw in $lines) {
        $path = $raw.Trim()
        if (-not $path) { continue }
        if (Test-Root $path) {
            if (-not $cached.Contains($path)) { [void]$cached.Add($path) }
        }
    }
    if ($cached.Count -gt 0) { $cacheWasUsed = $true }
}

if ($cacheWasUsed) {
    foreach ($p in $cached) { Write-Output $p }
    exit 0
}

# ------------------------------------------------------------------
#  2) Full scan (cache missing, or all cached roots went stale)
# ------------------------------------------------------------------
$found = New-Object System.Collections.Generic.List[string]
$seen = @{}

function Add-Root([string]$path) {
    if (-not $path) { return }

    # Guard: Join-Path returns an EMPTY string when the drive does not exist,
    # and Test-Path on an empty string yields a bogus $true under
    # $ErrorActionPreference='SilentlyContinue'. That made every unused
    # drive letter look like a valid ComfyUI install. Check the drive first.
    $drive = $null
    if ($path -match '^([A-Za-z]):') { $drive = $Matches[1] + ':' }
    if ($drive -and -not (Test-Path -LiteralPath ($drive + '\'))) { return }

    if (-not (Test-Root $path)) { return }

    $full = [System.IO.Path]::GetFullPath($path).TrimEnd('\')
    $key = $full.ToLowerInvariant()
    if ($seen.ContainsKey($key)) { return }
    $seen[$key] = $true
    [void]$found.Add($full)
}

# 1) Package folder itself, and a sibling ComfyUI folder next to it
Add-Root (Join-Path $here 'ComfyUI_windows_portable')
Add-Root (Join-Path (Split-Path -Parent $here) 'ComfyUI_windows_portable')

# 2) The classic layout on every drive: X:\ComfyUI_windows_portable
foreach ($letter in ([char[]](67..90))) {
    Add-Root "${letter}:\ComfyUI_windows_portable"
}

# 3) Any depth-1 folder on each drive whose name STARTS WITH "ComfyUI"
#    (covers ComfyUI_windows_portable_old, ComfyUI_test, ComfyUI-1.2 etc.)
foreach ($letter in ([char[]](67..90))) {
    $driveRoot = "${letter}:\"
    if (-not (Test-Path -LiteralPath $driveRoot)) { continue }
    Get-ChildItem -LiteralPath $driveRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like 'ComfyUI*' } |
        ForEach-Object {
            Add-Root $_.FullName
            # also look one level deeper (e.g. D:\AI\ComfyUI_windows_portable)
            Get-ChildItem -LiteralPath $_.FullName -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -like 'ComfyUI*' } |
                ForEach-Object { Add-Root $_.FullName }
        }
}

# 4) Also pick up repack folders that do NOT start with "ComfyUI"
#    (Aki / 秋叶 and similar bundles use their own names).
#    Detected by the presence of python_embeded\python.exe + a run_*.bat.
foreach ($letter in ([char[]](67..90))) {
    $driveRoot = "${letter}:\"
    if (-not (Test-Path -LiteralPath $driveRoot)) { continue }
    Get-ChildItem -LiteralPath $driveRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike 'ComfyUI*' } |
        ForEach-Object {
            $cand = $_.FullName
            $hasPy = Test-Path -LiteralPath (Join-Path $cand 'python_embeded\python.exe')
            if ($hasPy -and (Test-Root $cand)) { Add-Root $cand }
        }
}

# ------------------------------------------------------------------
#  3) Write cache
# ------------------------------------------------------------------
if ($found.Count -gt 0) {
    try {
        $found | Set-Content -LiteralPath $cacheFile -Encoding UTF8
    } catch { }
}

foreach ($f in $found) {
    Write-Output $f
}
exit 0
