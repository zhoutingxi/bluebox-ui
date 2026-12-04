# ============================================================
#  Local HTTP Server for the Graph Tool
#
#  WHY THIS IS NEEDED:
#    Opening the HTML files directly via file:// gives the page an
#    origin of "null", which breaks several Web APIs:
#      - createImageBitmap refuses to decode blobs (InvalidStateError)
#      - cross-origin images taint the canvas, so toBlob/getImageData
#        throw SecurityError
#      - fetch is restricted
#    Symptom: preview images are cut off / garbled.
#
#    Serving over http://127.0.0.1 gives the page a real origin and
#    all of the above work normally.
#
#  NOTE: This file is intentionally ASCII-only. Windows PowerShell 5.1
#  reads .ps1 files as ANSI (GBK on zh-CN systems), so non-ASCII text
#  would be mis-parsed and break the script.
#
#  USAGE: Double-click "start-server.bat".
#         Close the console window to stop the server.
# ============================================================

param(
    [int]$Port = 8080
)

$ErrorActionPreference = 'Stop'

$Root = $PSScriptRoot
if (-not $Root) { $Root = Split-Path -Parent $MyInvocation.MyCommand.Path }

Write-Host ""
Write-Host "  ==========================================" -ForegroundColor Cyan
Write-Host "   Graph Tool - Local Server" -ForegroundColor Cyan
Write-Host "  ==========================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "  Root: $Root"
Write-Host ""

# Pick entry file. index.html is preferred; index4.html kept for compatibility.
# NOTE: keep this file ASCII-only. Windows PowerShell 5.1 reads .ps1 as ANSI,
# so non-ASCII characters can break parsing on zh-CN systems.
$entry = Join-Path $Root 'index.html'
if (-not (Test-Path $entry)) {
    $alt = Join-Path $Root 'index4.html'
    if (Test-Path $alt) {
        $entry = $alt
    } else {
        Write-Host "  [ERROR] index.html / index4.html not found" -ForegroundColor Red
        Read-Host "  Press Enter to exit"
        exit 1
    }
}
$entryName = Split-Path -Leaf $entry

# Find a free port
function Test-PortFree([int]$p) {
    try {
        $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $p)
        $l.Start()
        $l.Stop()
        return $true
    } catch {
        return $false
    }
}

$startPort = $Port
while (-not (Test-PortFree $Port)) {
    Write-Host "  Port $Port busy, trying $($Port + 1) ..." -ForegroundColor Yellow
    $Port++
    if ($Port -gt $startPort + 20) {
        Write-Host "  [ERROR] Too many ports in use." -ForegroundColor Red
        Read-Host "  Press Enter to exit"
        exit 1
    }
}

# MIME types
$mime = @{
    '.html'  = 'text/html; charset=utf-8'
    '.htm'   = 'text/html; charset=utf-8'
    '.js'    = 'application/javascript; charset=utf-8'
    '.mjs'   = 'application/javascript; charset=utf-8'
    '.css'   = 'text/css; charset=utf-8'
    '.json'  = 'application/json; charset=utf-8'
    '.png'   = 'image/png'
    '.jpg'   = 'image/jpeg'
    '.jpeg'  = 'image/jpeg'
    '.gif'   = 'image/gif'
    '.webp'  = 'image/webp'
    '.svg'   = 'image/svg+xml'
    '.ico'   = 'image/x-icon'
    '.woff'  = 'font/woff'
    '.woff2' = 'font/woff2'
    '.ttf'   = 'font/ttf'
    '.txt'   = 'text/plain; charset=utf-8'
    '.wasm'  = 'application/wasm'
}

$server = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
try {
    $server.Start()
} catch {
    Write-Host "  [ERROR] Cannot listen on port $Port" -ForegroundColor Red
    Write-Host "  $($_.Exception.Message)" -ForegroundColor Red
    Read-Host "  Press Enter to exit"
    exit 1
}

$url = "http://127.0.0.1:$Port/$entryName"
Write-Host "  Server started: http://127.0.0.1:$Port/" -ForegroundColor Green
Write-Host "  Home page    : $url" -ForegroundColor Green
Write-Host ""
Write-Host "  Press Ctrl+C or close this window to stop." -ForegroundColor DarkGray
Write-Host ""

try {
    Start-Process $url
} catch {
    Write-Host "  (Could not open browser automatically; visit the URL above)" -ForegroundColor Yellow
}

$fullRoot = [System.IO.Path]::GetFullPath($Root)

function Send-Response($stream, [int]$status, [string]$statusText, [string]$contentType, [byte[]]$body, [bool]$headOnly) {
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append("HTTP/1.1 $status $statusText" + "`r`n")
    [void]$sb.Append("Content-Type: $contentType" + "`r`n")
    [void]$sb.Append("Content-Length: $($body.Length)" + "`r`n")
    [void]$sb.Append("Cache-Control: no-store, no-cache, must-revalidate" + "`r`n")
    [void]$sb.Append("Pragma: no-cache" + "`r`n")
    [void]$sb.Append("Connection: close" + "`r`n")
    [void]$sb.Append("`r`n")
    $header = [System.Text.Encoding]::ASCII.GetBytes($sb.ToString())
    $stream.Write($header, 0, $header.Length)
    if (-not $headOnly -and $body.Length -gt 0) {
        $stream.Write($body, 0, $body.Length)
    }
    $stream.Flush()
}

try {
    while ($true) {
        $client = $server.AcceptTcpClient()
        try {
            $stream = $client.GetStream()
            $stream.ReadTimeout = 5000

            $buffer = New-Object byte[] 8192
            $read = $stream.Read($buffer, 0, $buffer.Length)
            if ($read -le 0) {
                $client.Close()
                continue
            }

            $requestText = [System.Text.Encoding]::ASCII.GetString($buffer, 0, $read)
            $firstLine = ($requestText -split "`r`n")[0]
            $parts = $firstLine -split ' '
            if ($parts.Length -lt 2) {
                $b = [System.Text.Encoding]::UTF8.GetBytes('Bad Request')
                Send-Response $stream 400 'Bad Request' 'text/plain; charset=utf-8' $b $false
                $client.Close()
                continue
            }

            $method = $parts[0].ToUpper()
            $rawPath = $parts[1]
            $headOnly = ($method -eq 'HEAD')

            if ($method -ne 'GET' -and $method -ne 'HEAD') {
                $b = [System.Text.Encoding]::UTF8.GetBytes('Method Not Allowed')
                Send-Response $stream 405 'Method Not Allowed' 'text/plain; charset=utf-8' $b $false
                $client.Close()
                continue
            }

            $q = $rawPath.IndexOf('?')
            if ($q -ge 0) {
                $rawPath = $rawPath.Substring(0, $q)
            }

            $rawPath = [System.Uri]::UnescapeDataString($rawPath)
            if ($rawPath -eq '/' -or $rawPath -eq '') {
                $rawPath = "/$entryName"
            }

            $rel = $rawPath.TrimStart('/') -replace '/', '\'
            $fullPath = [System.IO.Path]::GetFullPath((Join-Path $Root $rel))

            if (-not $fullPath.StartsWith($fullRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
                $b = [System.Text.Encoding]::UTF8.GetBytes('Forbidden')
                Send-Response $stream 403 'Forbidden' 'text/plain; charset=utf-8' $b $false
                $client.Close()
                continue
            }

            if (Test-Path $fullPath -PathType Container) {
                $fullPath = Join-Path $fullPath $entryName
            }

            if (-not (Test-Path $fullPath -PathType Leaf)) {
                $b = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found: $rawPath")
                Send-Response $stream 404 'Not Found' 'text/plain; charset=utf-8' $b $false
                $client.Close()
                Write-Host "  404  $rawPath" -ForegroundColor DarkYellow
                continue
            }

            $bytes = [System.IO.File]::ReadAllBytes($fullPath)
            $ext = [System.IO.Path]::GetExtension($fullPath).ToLower()
            $ct = $mime[$ext]
            if (-not $ct) {
                $ct = 'application/octet-stream'
            }

            Send-Response $stream 200 'OK' $ct $bytes $headOnly
            $client.Close()

            if ($ext -eq '.html') {
                $lenText = $bytes.Length
                Write-Host "  200  $rawPath  ($lenText bytes)" -ForegroundColor DarkGreen
            }
        } catch {
            try { $client.Close() } catch {}
        }
    }
} catch {
    # Ctrl+C lands here
} finally {
    try { $server.Stop() } catch {}
    Write-Host ""
    Write-Host "  Server stopped." -ForegroundColor DarkGray
}
