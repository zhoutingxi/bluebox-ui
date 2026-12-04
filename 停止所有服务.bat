@echo off
chcp 65001 >nul
title Graph Tool - Stop All
setlocal

rem ============================================================
rem  STOPS EVERYTHING started by this tool:
rem    - Thumbnail proxy    port 8192
rem    - Static web server  port 8080
rem    - ComfyUI            port 8188 (asks first)
rem
rem  Use this instead of hunting for console windows.
rem ============================================================

cd /d "%~dp0"

echo.
echo   ==========================================
echo    Stopping Graph Tool services
echo   ==========================================
echo.

rem ---------- Thumbnail proxy ----------
echo   Thumbnail proxy, port 8192 ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0stop-proxy.ps1" 8192

rem ---------- Web server ----------
echo   Web server, port 8080 ...
set "KILL_WEB=0"
call :find_pid 8080
if defined TARGET_PID (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Stop-Process -Id %TARGET_PID% -Force -ErrorAction SilentlyContinue"
    echo     stopped PID %TARGET_PID%
) else (
    echo     not running
)

rem ---------- ComfyUI ----------
echo.
set "TARGET_PID="
call :find_pid 8188
if not defined TARGET_PID (
    echo   ComfyUI, port 8188 ... not running
    goto :done
)

echo   ComfyUI is running on port 8188.
echo   Stopping it will interrupt any generation in progress.
set "ANS="
set /p "ANS=  Stop ComfyUI? [y/N]: "
if not defined ANS set "ANS=n"

if /i "%ANS%"=="y" goto :kill_comfy
echo     kept running
goto :done

:kill_comfy
powershell -NoProfile -ExecutionPolicy Bypass -Command "Stop-Process -Id %TARGET_PID% -Force -ErrorAction SilentlyContinue"
echo     stopped PID %TARGET_PID%

:done
echo.
echo   ==========================================
echo    Done. You can close this window.
echo   ==========================================
echo.
ping -n 6 127.0.0.1 >nul
exit /b 0

rem ============================================================
rem  Helper: resolve the PID listening on %1 into TARGET_PID
rem ============================================================
:find_pid
set "TARGET_PID="
set "PORT_ARG=%~1"
for /f "tokens=5" %%P in ('netstat -ano ^| findstr /R /C:":%PORT_ARG% .*LISTENING"') do (
    if not defined TARGET_PID set "TARGET_PID=%%P"
)
exit /b 0
