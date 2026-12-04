# ============================================================
#  Frees TCP ports by terminating whatever processes hold them.
#
#  WHY THIS EXISTS
#  ---------------
#  Stop scripts used to call Get-Process first and skip the kill when
#  the lookup returned nothing.  Some listeners cannot be resolved
#  that way (exited-and-rehosted, or running as another user), so
#  "could not find process" was silently treated as "nothing to do"
#  and the stale server kept serving OLD code on the port.
#
#  STRATEGY
#  --------
#  1. Ask Windows which PID owns the listening socket (netstat -ano).
#  2. Try Stop-Process, then taskkill /T /F as a fallback.
#  3. Report honestly: if a port is STILL held, exit non-zero so the
#     caller can warn the user instead of pretending success.
#
#  USAGE
#    powershell ... -File free-port.ps1 8192 8080
#
#  NOTE ON ARGUMENTS
#  -----------------
#  Ports are read positionally from the remaining arguments, NOT as
#  "-Port 8192,8080".  Passing a comma list through cmd.exe collapses
#  into a single huge integer (8192,8080 -> 81928080), which silently
#  matched nothing and made the script claim every port was free.
# ============================================================

$ErrorActionPreference = 'SilentlyContinue'

$Ports = @()
foreach ($a in $args) {
    foreach ($piece in ([string]$a).Split(',')) {
        $t = $piece.Trim()
        if ($t -match '^\d+$') {
            $Ports += [int]$t
        }
    }
}
if ($Ports.Count -eq 0) {
    $Ports = @(8192, 8080)
}
$Ports = $Ports | Select-Object -Unique

function Get-ListeningPids {
    param([int]$P)

    # netstat is the primary source: it still reports the PID even when
    # Get-Process cannot resolve the process.
    $found = @()
    $pattern = '^\s*TCP\s+\S+:' + $P + '\s+\S+\s+LISTENING\s+(\d+)\s*$'
    $lines = & netstat -ano -p TCP 2>$null
    foreach ($line in $lines) {
        if ($line -match $pattern) {
            $found += [int]$Matches[1]
        }
    }
    return @($found | Select-Object -Unique)
}

$failures = @()

foreach ($p in $Ports) {
    Write-Host "  [port $p] checking ..."

    $pids = @(Get-ListeningPids -P $p)
    if ($pids.Count -eq 0) {
        Write-Host "  [port $p] free"
        continue
    }

    Write-Host "  [port $p] held by PID(s): $($pids -join ', ')"

    foreach ($procId in $pids) {
        $procName = 'unresolved'
        try {
            $pr = Get-Process -Id $procId -ErrorAction Stop
            $procName = $pr.ProcessName
        } catch {
            $procName = 'unresolved'
        }

        $killed = $false

        try {
            Stop-Process -Id $procId -Force -ErrorAction Stop
            $killed = $true
        } catch {
            $killed = $false
        }

        if (-not $killed) {
            $null = & taskkill /T /F /PID $procId 2>&1
            if ($LASTEXITCODE -eq 0) { $killed = $true }
        }

        if ($killed) {
            Write-Host "  [port $p] stopped PID $procId ($procName)"
        } else {
            Write-Host "  [port $p] FAILED to stop PID $procId ($procName)"
        }
    }

    Start-Sleep -Milliseconds 700

    $left = @(Get-ListeningPids -P $p)
    if ($left.Count -gt 0) {
        Write-Host "  [port $p] STILL HELD by PID(s): $($left -join ', ')"
        Write-Host "  [port $p] Restart the PC or kill it manually (as Administrator)."
        $failures += $p
    } else {
        Write-Host "  [port $p] released"
    }
}

Write-Host ""
if ($failures.Count -gt 0) {
    Write-Host "  [WARN] still occupied: $($failures -join ', ')"
    exit 1
}

Write-Host "  all ports are free"
exit 0
