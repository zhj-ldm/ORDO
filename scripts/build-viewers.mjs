import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 构建「轻量独立运行器」模板到 viewers/（只有几 MB，不再塞整份 Electron 运行时）：
 *
 *   macOS   → viewers/darwin-<arch>/ORDO Viewer.app   （原生 Swift + WKWebView，约 1 MB；用系统 WebKit 渲染同一套界面）
 *   Windows → viewers/win32-x64/launcher.exe          （.NET Framework 小启动器，约 20 KB；运行时用系统自带 Edge/Chrome 的 --app 模式打开）
 *
 * 用法：
 *   node scripts/build-viewers.mjs --only mac   # 需要 macOS + Xcode Command Line Tools（swiftc）
 *   node scripts/build-viewers.mjs --only win   # 需要 Windows（csc.exe）；非 Windows 上请用 GitHub Actions 产物
 *   node scripts/build-viewers.mjs --only all
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const onlyArg = (() => { const i = args.indexOf("--only"); return i >= 0 ? args[i + 1] : ""; })();

function run(cmd, cmdArgs, opts) {
  const r = spawnSync(cmd, cmdArgs, Object.assign({ encoding: "utf8", stdio: "inherit" }, opts || {}));
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} 退出码 ${r.status}`);
}
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }

/** 把渲染器 + 垫片放进运行器资源目录 */
function stageRenderer(resourcesDir) {
  const rdir = path.join(resourcesDir, "renderer");
  rmrf(rdir);
  fs.mkdirSync(rdir, { recursive: true });
  for (const f of ["index.html", "app.js"]) fs.copyFileSync(path.join(root, "renderer", f), path.join(rdir, f));
  fs.copyFileSync(path.join(root, "viewer", "shim.js"), path.join(resourcesDir, "shim.js"));
  const placeholder = JSON.stringify({
    format: "ordo", version: 1, title: "ORDO Viewer",
    page: { w: 1280, h: 720, margin: { x: 74, y: 74, r: 74, b: 66 } },
    pages: [{ foot: ["", ""], html: "<h1 data-text>ORDO Viewer 模板</h1><p data-text>导出独立应用时会写入真正的文档。</p>" }],
  }, null, 2);
  fs.writeFileSync(path.join(resourcesDir, "doc.ordo"), placeholder, "utf8");
}

function buildMac() {
  const arch = process.arch;
  const outDir = path.join(root, "viewers", `darwin-${arch}`);
  rmrf(outDir);
  const appDir = path.join(outDir, "ORDO Viewer.app");
  const resDir = path.join(appDir, "Contents", "Resources");
  fs.mkdirSync(path.join(appDir, "Contents", "MacOS"), { recursive: true });
  fs.mkdirSync(resDir, { recursive: true });
  stageRenderer(resDir);

  const bin = path.join(appDir, "Contents", "MacOS", "OrdoViewer");
  run("swiftc", ["-O", "-framework", "Cocoa", "-framework", "WebKit", path.join(root, "viewer/mac/main.swift"), "-o", bin]);
  fs.writeFileSync(path.join(appDir, "Contents", "PkgInfo"), "APPL????");
  const ver = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key><string>zh_CN</string>
  <key>CFBundleExecutable</key><string>OrdoViewer</string>
  <key>CFBundleIdentifier</key><string>com.ordo.viewer</string>
  <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
  <key>CFBundleName</key><string>ORDO Viewer</string>
  <key>CFBundleDisplayName</key><string>ORDO Viewer</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${ver}</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(appDir, "Contents", "Info.plist"), plist, "utf8");
  run("codesign", ["--force", "--deep", "-s", "-", appDir]);
  console.log("[viewers] macOS 轻量运行器完成：", path.relative(root, appDir));
}

function buildWin() {
  if (process.platform !== "win32") {
    console.log("[viewers] 非 Windows 系统：viewer/win/Launcher.cs 由 GitHub Actions（windows runner）编译成 launcher.exe，下载后放到 viewers/win32-x64/launcher.exe");
    return;
  }
  const outDir = path.join(root, "viewers", "win32-x64");
  fs.mkdirSync(outDir, { recursive: true });
  const csc = fs.existsSync("C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe")
    ? "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe"
    : "C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe";
  const outExe = path.join(outDir, "launcher.exe");
  const fw = path.dirname(csc);
  run(csc, [
    "/nologo", "/target:winexe", "/optimize+",
    "/r:" + path.join(fw, "System.IO.Compression.dll"),
    "/r:" + path.join(fw, "System.IO.Compression.FileSystem.dll"),
    "/out:" + outExe,
    path.join(root, "viewer", "win", "Launcher.cs"),
  ]);
  console.log("[viewers] Windows 轻量启动器完成：", path.relative(root, outExe), fs.statSync(outExe).size + " bytes");
}

const only = onlyArg || (process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "all");
if (only === "mac" || only === "all") {
  if (process.platform !== "darwin") console.log("[viewers] 非 macOS 系统，跳过 macOS 模板（由 GitHub Actions macos runner 构建）");
  else buildMac();
}
if (only === "win" || only === "all") buildWin();
