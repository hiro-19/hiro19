@echo off
cd /d "%~dp0"
if not exist "Gatyusha.Windows.exe" (
  echo Gatyusha.Windows.exe is missing. Extract ALL files from the ZIP before running.
  echo If the EXE is still missing, check Windows Security protection history.
  pause
  exit /b 1
)
Gatyusha.Windows.exe run
if errorlevel 1 pause
