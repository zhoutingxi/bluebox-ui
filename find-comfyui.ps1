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
#  NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads
#  .ps1 as ANSI, so non-ASCII characters can break parsing.
# ============================================================

$ErrorActionPreference = 'SilentlyContinue'

$here = $PSScriptRoot
if (-not $here) { $here = Split-Path -Parent $MyInvocation.MyCommand.Path }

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

    $bat = Join-Path $path 'run_nvidia_gpu.bat'
    if (-not $bat) { return }
    if (-not (Test-Path -LiteralPath $bat)) { return }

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

foreach ($f in $found) {
    Write-Output $f
}
exit 0
