#!/bin/sh
# ORDO 通用启动器（Linux / macOS 开发态）：双击或命令行运行都会加载项目里最新的代码
DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR" || exit 1
if [ -x "node_modules/electron/dist/electron" ]; then
  exec "node_modules/electron/dist/electron" . "$@"
else
  exec npm start -- "$@"
fi
