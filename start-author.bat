@echo off
cd /d "%~dp0"
rem close any older copy of the server that is still holding port 8080, so this one is always the fresh one
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8080" ^| findstr LISTENING') do taskkill /F /PID %%p >nul 2>&1
start "" http://localhost:8080/?author
node serve.mjs
echo.
echo The server stopped. Read the message above, then press a key to close.
pause >nul
