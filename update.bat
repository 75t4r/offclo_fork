@echo off
rem Update the server to the latest version from GitHub (see "Updating" in README.md).
rem Everything runs inside one block, because this file itself may be replaced during the update.
(
  cd /d "%~dp0"
  node tools\update.js
  pause
  exit /b
)
