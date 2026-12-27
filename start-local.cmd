@echo off
setlocal
cd /d "%~dp0"
if exist ".local\node_modules\node\bin\node.exe" set "PATH=%CD%\.local\node_modules\node\bin;%PATH%"
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)"
if errorlevel 1 (
  echo Install Node.js 22 or later and try again.
  pause
  exit /b 1
)
if not exist "node_modules\tsx" (
  call npm.cmd ci
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
node --import tsx scripts/local.ts
if errorlevel 1 pause
