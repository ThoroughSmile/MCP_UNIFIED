@echo off
setlocal
cd /d "%~dp0.."
if not exist node_modules (
  echo Installing required packages...
  call npm install
  if errorlevel 1 goto failed
)
call npm run dashboard
goto end
:failed
echo Setup failed. Check the messages above.
pause
:end
