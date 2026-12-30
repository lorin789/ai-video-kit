#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
PORT="${PORT:-3080}"
URL="http://127.0.0.1:${PORT}"

if ! command -v node >/dev/null 2>&1; then
  echo "未检测到 Node.js。"
  echo "请先安装 Node.js（推荐 LTS 版本）：https://nodejs.org/"
  read -r -p "按回车键退出..." _
  exit 1
fi

if ! command -v ffprobe >/dev/null 2>&1; then
  echo "提示：未检测到 ffprobe。审片台仍可正常使用，载入视频后手动填写帧率基准即可。"
fi

echo "正在启动本地视频审片台：${URL}"
echo "关闭此窗口或按 Ctrl+C 即可停止服务。"
echo

# 延迟约 1 秒后自动在默认浏览器打开审片台
(
  sleep 1
  if command -v open >/dev/null 2>&1; then
    open "${URL}" >/dev/null 2>&1 || true
  fi
) &

if [ "$#" -ge 1 ] && [ -n "$1" ]; then
  exec node server.mjs --video "$1" --port "${PORT}"
else
  exec node server.mjs --port "${PORT}"
fi
