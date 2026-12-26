@echo off
chcp 65001 >nul
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8787" ^| findstr LISTENING') do taskkill /PID %%a /F
echo 已停止代理（端口 8787）。
pause
