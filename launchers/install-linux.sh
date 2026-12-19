#!/bin/sh
# Linux：把 ORDO 注册到应用菜单 + 关联 .ordo 文件（不需要重新打包，始终运行项目最新代码）
set -e
DIR="$(cd "$(dirname "$0")/.." && pwd)"
APPS="$HOME/.local/share/applications"
mkdir -p "$APPS" "$HOME/.local/share/mime/packages"
cat > "$HOME/.local/share/mime/packages/ordo.xml" <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="application/x-ordo">
    <comment>ORDO 文档</comment>
    <glob pattern="*.ordo"/>
  </mime-type>
</mime-info>
XML
cat > "$APPS/ordo.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=ORDO
Comment=ORDO 文档编辑器
Exec=sh -c 'cd "$DIR" && exec ./launchers/ORDO.sh "%f"'
Terminal=false
Categories=Office;
MimeType=application/x-ordo;
StartupWMClass=ORDO
DESK
update-mime-database "$HOME/.local/share/mime" >/dev/null 2>&1 || true
update-desktop-database "$APPS" >/dev/null 2>&1 || true
xdg-mime default ordo.desktop application/x-ordo >/dev/null 2>&1 || true
echo "已安装：$APPS/ordo.desktop（并把 .ordo 默认打开方式设为 ORDO）"
echo "如果桌面菜单没出现，可把 $APPS/ordo.desktop 复制到 ~/Desktop/ 并允许运行。"
