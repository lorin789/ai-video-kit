@echo off
chcp 65001 >nul
cd /d "%~dp0"

if "%PORT%"=="" set "PORT=3080"
set "URL=http://127.0.0.1:%PORT%"

where node >nul 2>nul
if errorlevel 1 (
  echo 未检测到 Node.js。
  echo 请先安装 Node.js（推荐 LTS 版本）：https://nodejs.org/
  pause
  exit /b 1
)

where ffprobe >nul 2>nul
if errorlevel 1 (
  echo 提示：未检测到 ffprobe。审片台仍可正常使用，载入视频后手动填写帧率基准即可。
)

echo 正在启动本地视频审片台：%URL%
echo 关闭此窗口或按 Ctrl+C 即可停止服务。
echo.

start /b cmd /c "timeout /t 1 /nobreak >nul & start "" "%URL%""

if "%~1"=="" (
  node server.mjs --port "%PORT%"
) else (
  node server.mjs --video "%~1" --port "%PORT%"
)

pause
