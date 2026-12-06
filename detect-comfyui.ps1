# ============================================================
#  Detects whether ComfyUI is already running, and if so prints
#  the python_embeded directory that launched it.
#
#  OUTPUT (stdout, one line)
#  -------------------------
#  Empty        -> ComfyUI is NOT listening on 8188.
#  <path>       -> ComfyUI IS running; <path> is its python_embeded dir
#                  (may be empty when the process could not be inspected).
#
#  WHY
#  ---
#  "Start local services" normally has to scan the drives just to find
#  a usable python. When ComfyUI is already up we can skip all of that:
#  it is already running, and its own python_embeded is by definition
#  the right interpreter for the proxy.
#
#  This script NEVER starts or stops anything - it only reports.
#
#  NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads
#  .ps1 as ANSI, so non-ASCII characters can break parsing.
# ============================================================

$ErrorActionPreference = 'SilentlyContinue'

# ------------------------------------------------------------------
#  1) Is anything listening on 8188?
# ------------------------------------------------------------------
$listening = $false
try {
    $c = New-Object Net.Sockets.TcpClient
    $c.Connect('127.0.0.1', 8188)
    $c.Close()
    $listening = $true
} catch {
    $listening = $false
}

if (-not $listening) {
    # Not running -> print nothing, exit 0 so the caller can branch on
    # "empty output" rather than on an error code.
    exit 0
}

# ------------------------------------------------------------------
#  2) Find the process holding 8188 and derive its pack root
# ------------------------------------------------------------------
$pyDir = ''

try {
    $conn = Get-NetTCPConnection -LocalPort 8188 -State Listen -ErrorAction SilentlyContinue |
            Select-Object -First 1

    if ($conn -and $conn.OwningProcess) {
        $proc = Get-CimInstance Win32_Process -Filter ("ProcessId = " + $conn.OwningProcess) -ErrorAction SilentlyContinue

        if ($proc -and $proc.ExecutablePath) {
            # ComfyUI portable runs: <root>\python_embeded\python.exe
            # so the parent of the exe is the python_embeded folder.
            $dir = Split-Path -Parent $proc.ExecutablePath

            # Sanity check: only report it when it really looks like a
            # python_embeded folder produced by the portable build.
            if ($dir -and (Test-Path -LiteralPath (Join-Path $dir 'python.exe'))) {
                $pyDir = $dir
            }
        }
    }
} catch { }

# ------------------------------------------------------------------
#  3) Output: a single line. Empty python dir still means "running".
# ------------------------------------------------------------------
if ($pyDir) {
    Write-Output $pyDir
} else {
    # Signal "running" with a sentinel the caller can recognise.
    Write-Output 'RUNNING_NO_PYDIR'
}

exit 0
