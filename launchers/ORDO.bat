@echo off
rem ORDO 启动器（Windows 开发态）：双击运行，加载当前目录上一级项目里的最新代码
chcp 65001 >nul
set "APP_DIR=%~dp0.."
cd /d "%APP_DIR%"
if exist "node_modules\electron\dist\electron.exe" (
  start "" "node_modules\electron\dist\electron.exe" . %*
) else (
  call npm start -- %*
)
