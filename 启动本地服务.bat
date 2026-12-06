@echo off
chcp 65001 >nul
title Graph Tool - Local Server

rem ============================================================
rem  Starts BOTH services, then opens the browser:
rem    1) Thumbnail proxy (thumbnail-proxy.py)  port 8192
rem    2) Static web server (launch-server.ps1) port 8080
rem
rem  Close this window to stop both services.
rem
rem  PORTABLE: nothing here is tied to a fixed drive or folder.
rem  Multiple Python installations may coexist on one machine.
rem  We collect every candidate, then pick the FIRST ONE THAT CAN
rem  ACTUALLY import Pillow. Merely finding a python is not enough.
rem ============================================================

cd /d "%~dp0"

rem ------------------------------------------------------------
rem  Free BOTH ports before starting anything.
rem
rem  WHY BOTH: a leftover static server on 8080 serves old HTML,
rem  and a leftover proxy on 8192 serves old thumbnail logic.
rem  Either one makes edits appear to "not take effect".
rem
rem  free-port.ps1 reports failure honestly (exit 1) instead of
rem  silently pretending the port was released.
rem ------------------------------------------------------------
echo   Releasing ports 8192 and 8080 ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0free-port.ps1" 8192 8080
if errorlevel 1 (
    echo.
    echo   [WARN] Some ports are still occupied by processes Windows
    echo          will not let this script terminate.
    echo          Recommended: restart the PC, then start again.
    echo          Continuing anyway - the new services may fail to bind.
    echo.
    ping -n 4 127.0.0.1 >nul
)

rem ------------------------------------------------------------
rem  Fast path: is ComfyUI ALREADY running on 8188?
rem
rem  If yes we can skip the drive scan entirely - and borrow the
rem  python_embeded that ComfyUI itself is using, which is by
rem  definition the right interpreter for the proxy.
rem
rem  WHY this is safe: detect-comfyui.ps1 only REPORTS. It never
rem  starts or stops ComfyUI.
rem ------------------------------------------------------------
set "COMFY_RUNNING="
for /f "usebackq delims=" %%R in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0detect-comfyui.ps1"`) do (
    if not defined COMFY_RUNNING set "COMFY_RUNNING=%%R"
)

set "PY="
if defined COMFY_RUNNING (
    if /i not "%COMFY_RUNNING%"=="RUNNING_NO_PYDIR" (
        rem Got the exact python_embeded from the live process.
        if exist "%COMFY_RUNNING%\python.exe" (
            set "PY=%COMFY_RUNNING%\python.exe"
            echo   ComfyUI is already running - reusing its Python.
        )
    ) else (
        echo   ComfyUI is already running, but its Python could not be located.
    )
)

rem ------------------------------------------------------------
rem  Normal path: no running ComfyUI (or Python not resolvable).
rem  find-python.ps1 reads comfy-root.txt / comfy-cache.txt on its
rem  own, so a pack remembered by the one-click launcher is honoured.
rem ------------------------------------------------------------
if not defined PY call :find_python
goto :python_ready

:find_python
echo   Looking for Python with Pillow ...
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0find-python.ps1"`) do (
    if not defined PY set "PY=%%P"
)
goto :eof

:python_ready

rem Prefer pythonw.exe so the proxy runs without a console window
set "PYW="
if defined PY (
    for %%F in ("%PY%") do set "PYW=%%~dpnFw.exe"
    if not exist "%PYW%" set "PYW=%PY%"
)

if not defined PY (
    echo   [WARN] No Python with Pillow found - thumbnail proxy skipped.
    echo          Large images may truncate.
    echo          Fix by installing into any Python:  pip install Pillow
    goto :start_web
)

echo   Using Python: %PY%
echo   Starting thumbnail proxy on port 8192 ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%PYW%' -ArgumentList 'thumbnail-proxy.py','8192' -WorkingDirectory '%~dp0' -WindowStyle Hidden"
ping -n 4 127.0.0.1 >nul

:start_web
echo   Starting web server on port 8080 ...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-server.ps1" 8080

taskkill /FI "WINDOWTITLE eq Thumb Proxy*" /F >nul 2>nul

if errorlevel 1 (
    echo.
    echo   Web server exited with an error.
    pause
)
