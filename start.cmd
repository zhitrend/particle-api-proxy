@echo off
chcp 65001 >nul
title Particle API Proxy
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [x] 未找到 Node.js，请先安装：https://nodejs.org
  pause
  exit /b 1
)

if not exist .env if not defined OPENROUTER_API_KEY (
  echo [x] 缺少 OPENROUTER_API_KEY，请在 .env 文件里写入：
  echo     OPENROUTER_API_KEY=sk-or-v1-...
  pause
  exit /b 1
)

curl -s -m 2 http://127.0.0.1:8787/health >nul 2>nul
if not errorlevel 1 (
  echo 代理已经在运行了！
  echo   Base URL : http://127.0.0.1:8787/v1
  echo   模型名   : particle-1
  pause
  exit /b 0
)

echo 正在启动 Particle 模型反向代理...
echo   Base URL : http://127.0.0.1:8787/v1
echo   模型名   : particle-1
echo   按 Ctrl+C 可以停止
echo.
node server.mjs
pause
