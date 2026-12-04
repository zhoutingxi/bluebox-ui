# ============================================================
#  Stops a stale thumbnail proxy holding the given port.
#
#  WHY: an old proxy process may keep running after the script is
#  edited. The page would then talk to outdated code, showing
#  symptoms like requests hanging until timeout.
#
#  USAGE: powershell -NoProfile -ExecutionPolicy Bypass -File
#           stop-proxy.ps1 8192
# ============================================================

param(
    [int]$Port = 8192
)

$ErrorActionPreference = 'SilentlyContinue'

$conns = Get-NetTCPConnection -State Listen -LocalPort $Port
if (-not $conns) {
    Write-Host "  port $Port is free"
    exit 0
}

foreach ($c in $conns) {
    $procId = $c.OwningProcess
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if ($proc) {
        try {
            Stop-Process -Id $procId -Force -ErrorAction Stop
            Write-Host "  stopped stale process PID $procId ($($proc.ProcessName))"
        } catch {
            Write-Host "  could not stop PID $procId : $($_.Exception.Message)"
        }
    }
}

Start-Sleep -Milliseconds 600
$left = Get-NetTCPConnection -State Listen -LocalPort $Port
if (-not $left) {
    Write-Host "  port $Port released"
    exit 0
}

# A listener entry can linger briefly after the process is gone (TIME_WAIT).
# Only warn when a real process still holds the port.
$stillAlive = $false
foreach ($c in $left) {
    if (Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue) {
        $stillAlive = $true
    }
}

if ($stillAlive) {
    Write-Host "  [WARN] port $Port is still held by a running process"
    exit 1
} else {
    Write-Host "  port $Port released (stale socket entry only)"
    exit 0
}
