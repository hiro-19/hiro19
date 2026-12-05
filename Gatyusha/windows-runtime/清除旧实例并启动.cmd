@echo off
cd /d "%~dp0"
if not exist "Gatyusha.Windows.exe" (
  echo Gatyusha.Windows.exe is missing. Extract ALL files from the ZIP before running.
  pause
  exit /b 1
)
Gatyusha.Windows.exe repair
set "repair_exit=%errorlevel%"
pause
exit /b %repair_exit%
