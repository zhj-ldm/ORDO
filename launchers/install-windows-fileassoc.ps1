# Windows：为当前用户注册 ORDO 与 .ordo 文件关联（不需要管理员权限，始终运行项目最新代码）
$ErrorActionPreference = "Stop"
$AppDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Electron = Join-Path $AppDir "node_modules\electron\dist\electron.exe"
$Main = Join-Path $AppDir "main.js"
if (-not (Test-Path $Electron)) { Write-Host "找不到 $Electron，请先在 $AppDir 运行 npm install"; exit 1 }

$ProgId = "ORDO.Document"
$Classes = "HKCU:\Software\Classes"
New-Item -Path "$Classes\$ProgId" -Force | Out-Null
Set-ItemProperty -Path "$Classes\$ProgId" -Name "(Default)" -Value "ORDO 文档"
New-Item -Path "$Classes\$ProgId\DefaultIcon" -Force | Out-Null
Set-ItemProperty -Path "$Classes\$ProgId\DefaultIcon" -Name "(Default)" -Value "$Electron,0"
New-Item -Path "$Classes\$ProgId\shell\open\command" -Force | Out-Null
Set-ItemProperty -Path "$Classes\$ProgId\shell\open\command" -Name "(Default)" -Value "`"$Electron`" `"$Main`" `"%1`""

New-Item -Path "$Classes\.ordo" -Force | Out-Null
Set-ItemProperty -Path "$Classes\.ordo" -Name "(Default)" -Value $ProgId

# 通知资源管理器刷新文件关联
Add-Type -Namespace Win32 -Name Shell -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int e, int f, IntPtr a, IntPtr b);'
[Win32.Shell]::SHChangeNotify(0x08000000, 0x0000, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Host "已关联 .ordo → ORDO（当前用户）：$Electron `"$Main`""
Write-Host "右键任意 .ordo 文件 → 打开方式 → 选择其他应用 → ORDO / electron.exe，也可手动指定一次。"
