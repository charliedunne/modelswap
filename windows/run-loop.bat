@echo off
REM ============================================================
REM  ModelSwap control service - crash-restart wrapper.
REM  Started by the "ModelSwapControlService" scheduled task at log on.
REM ============================================================
setlocal
cd /d "%~dp0"

:loop
python control_service.py
echo [modelswap] control service exited (code %errorlevel%); restarting in 3s...
timeout /t 3 >nul
goto loop
