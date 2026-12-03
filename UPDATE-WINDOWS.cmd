@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Не найден Node.js. Установите ту же версию Node.js, с которой работает MCP Hub.
  pause
  exit /b 1
)
node scripts\install-update.mjs %*
set result=%errorlevel%
if not "%result%"=="0" echo Обновление не установлено. Причина указана выше.
pause
exit /b %result%
