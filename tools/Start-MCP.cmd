@echo off
setlocal
cd /d "%~dp0.."
if not exist node_modules (
  echo Installing required packages...
  call npm install
  if errorlevel 1 goto failed
)
echo Starting Unified Local AI MCP...
echo This window must remain open only when running the MCP directly for testing.
call npm run mcp
goto end
:failed
echo Setup failed. Check the messages above.
pause
:end
