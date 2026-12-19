# ORDO 启动器与文件关联（开发态）

这些脚本都直接加载项目目录里的最新代码，**不是编译/打包好的旧版本**。

- macOS： `~/Desktop/ORDO.app`（已装好，Electron 外壳 + `Resources/app/launcher.js` → 指向本项目 `main.js`），双击 `.ordo` 即用。
- Windows：双击 `launchers/ORDO.bat` 启动；在 PowerShell 运行 `powershell -ExecutionPolicy Bypass -File launchers/install-windows-fileassoc.ps1` 把 `.ordo` 关联到 ORDO（当前用户，无需管理员）。
- Linux：`./launchers/ORDO.sh` 启动；运行 `./launchers/install-linux.sh` 安装应用菜单项并把 `.ordo` 默认打开方式设为 ORDO（生成 `~/.local/share/applications/ordo.desktop`）。
