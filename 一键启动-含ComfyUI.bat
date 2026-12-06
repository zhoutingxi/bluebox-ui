@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title Graph Tool - One-Click Launch (ComfyUI + Web)

rem ============================================================
rem  ONE-CLICK LAUNCHER
rem
rem  Starts everything in the right order:
rem    1) ComfyUI            (port 8188)  -- reused if already running
rem    2) Thumbnail proxy    (port 8192)
rem    3) Static web server  (port 8080)  -- this window
rem
rem  Then opens the browser.
rem
rem  If SEVERAL ComfyUI folders are found on this machine, you are
rem  asked which one to start. Picking the wrong one silently would
rem  load a different set of models and plugins while the page still
rem  connects normally, so the mistake would be easy to miss.
rem
rem  Close this window to stop the web server and the proxy.
rem  ComfyUI is left running (closing it would kill an in-progress job).
rem ============================================================

cd /d "%~dp0"

set "COMFY_ROOT="
set "COMFY_COUNT=0"

rem ------------------------------------------------------------
rem  Is ComfyUI already listening on 8188?
rem ------------------------------------------------------------
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { $c=New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',8188); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 (
    echo   ComfyUI is already running on port 8188 - reusing it.
    goto :start_proxy
)

rem ------------------------------------------------------------
rem  Collect every ComfyUI install found on this machine.
rem  Note: the counting loop runs inside a for-loop, so we need
rem  delayed expansion (!VAR!) to read values set in the same pass.
rem ------------------------------------------------------------
echo   Looking for ComfyUI ...
set "COMFY_LIST=%TEMP%\graph_tool_comfy_%RANDOM%.txt"
del "%COMFY_LIST%" >nul 2>nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0find-comfyui.ps1" > "%COMFY_LIST%"

for /f "usebackq delims=" %%P in ("%COMFY_LIST%") do (
    set /a COMFY_COUNT+=1
    set "COMFY_!COMFY_COUNT!=%%P"
)

if %COMFY_COUNT% EQU 0 (
    echo.
    echo   [WARN] ComfyUI not found.
    echo          Looked for run_nvidia_gpu.bat in:
    echo            - .\ComfyUI_windows_portable
    echo            - ..\ComfyUI_windows_portable
    echo            - X:\ComfyUI_windows_portable and X:\ComfyUI*  ^(X = C..Z^)
    echo.
    echo   Please start ComfyUI manually, then open the page and refresh.
    echo   Continuing with the web server only...
    echo.
    del "%COMFY_LIST%" >nul 2>nul
    goto :start_proxy
)

if %COMFY_COUNT% EQU 1 (
    set "COMFY_ROOT=!COMFY_1!"
    del "%COMFY_LIST%" >nul 2>nul
    goto :launch_comfy
)

rem ------------------------------------------------------------
rem  More than one - let the user choose.
rem ------------------------------------------------------------
echo.
echo   Found %COMFY_COUNT% ComfyUI installations:
echo.
for /l %%N in (1,1,%COMFY_COUNT%) do (
    echo     [%%N] !COMFY_%%N!
)
echo.
echo   Which one should be started?
echo     - Enter a number 1-%COMFY_COUNT%
echo     - Press Enter alone to use [1]
echo     - Type 0 to skip starting ComfyUI
echo.

:ask_choice
set "CHOICE="
set /p "CHOICE=  Your choice: "
if not defined CHOICE set "CHOICE=1"

if "!CHOICE!"=="0" (
    echo   Skipping ComfyUI startup. Start it manually, then refresh the page.
    del "%COMFY_LIST%" >nul 2>nul
    goto :start_proxy
)

rem Validate: must be a number within range
set "VALID="
for /l %%N in (1,1,%COMFY_COUNT%) do (
    if "!CHOICE!"=="%%N" set "VALID=1"
)
if not defined VALID (
    echo   [ERROR] Please enter a number between 0 and %COMFY_COUNT%.
    goto :ask_choice
)

set "COMFY_ROOT=!COMFY_%CHOICE%!"
del "%COMFY_LIST%" >nul 2>nul

:launch_comfy
if not defined COMFY_ROOT goto :start_proxy

echo.
echo   Starting ComfyUI from: %COMFY_ROOT%
echo   ^(its own console window will open; first load can take a while^)
start "ComfyUI" /d "%COMFY_ROOT%" cmd /c "run_nvidia_gpu.bat"

rem ------------------------------------------------------------
rem  Wait for port 8188 to accept connections (up to ~180s).
rem ------------------------------------------------------------
echo   Waiting for ComfyUI to be ready ...
set /a WAIT_COUNT=0

:wait_comfy
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "try { $c=New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',8188); $c.Close(); exit 0 } catch { exit 1 }"
if not errorlevel 1 goto :comfy_ready

set /a WAIT_COUNT+=1
if %WAIT_COUNT% GEQ 60 (
    echo.
    echo   [WARN] ComfyUI is taking unusually long to start.
    echo          The page will open anyway; refresh it once ComfyUI is up.
    echo          If several instances exist, make sure the one you chose
    echo          is not already running elsewhere on another port.
    echo.
    goto :start_proxy
)

rem Delay without relying on "timeout", which misbehaves when stdin is
rem redirected or the console is not interactive. ping works everywhere.
ping -n 4 127.0.0.1 >nul
goto :wait_comfy

:comfy_ready
echo   ComfyUI is ready.
goto :start_proxy

rem ============================================================
rem  Thumbnail proxy (optional; skipped if no Python with Pillow)
rem ============================================================
:start_proxy
rem ============================================================
rem  Free BOTH ports before starting.
rem  A leftover 8080 serves old HTML; a leftover 8192 serves old
rem  thumbnail logic. Either makes edits look like they did not apply.
rem ============================================================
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

echo   Looking for Python with Pillow ...
set "PY="
rem
rem  Pass the picked ComfyUI pack so the proxy uses ITS python_embeded.
rem  Rationale: with several repacks installed, name-based scanning
rem  could select a DIFFERENT pack than the user just chose above.
rem  When COMFY_ROOT is empty (ComfyUI skipped / not found), the
rem  finder falls back to scanning + comfy-root.txt on its own.
set "PYFIND_ARGS="
if defined COMFY_ROOT set "PYFIND_ARGS=-ComfyRoot ""%COMFY_ROOT%"""
for /f "usebackq delims=" %%P in (`powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0find-python.ps1" !PYFIND_ARGS!`) do (
    if not defined PY set "PY=%%P"
)

rem Remember the pack so "start proxy only" stays consistent.
if defined COMFY_ROOT (
    >"%~dp0comfy-root.txt" echo !COMFY_ROOT!
)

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
