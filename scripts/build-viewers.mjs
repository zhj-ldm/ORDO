import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * 构建「独立应用运行器」模板到 viewers/ 目录。
 *
 * 用法：
 *   node scripts/build-viewers.mjs               # 按当前系统构建（macOS 构建 darwin-<arch>；Windows 构建 win32-x64）
 *   node scripts/build-viewers.mjs --only win    # 只构建 Windows 模板（需要 .cache/electron/electron-v<ver>-win32-x64.zip 或联网下载）
 *   node scripts/build-viewers.mjs --only mac    # 只构建 macOS 模板
 *
 * 产物（均不提交 GitHub，体积很大，用 .gitignore 忽略）：
 *   viewers/darwin-<arch>/ORDO Viewer.app       macOS 原生模板
 *   viewers/darwin-<arch>.zip                   上面这个 .app 的 zip（跨平台导出 macOS 包用）
 *   viewers/win32-x64/                          Windows 模板（内含 ORDO Viewer.exe、resources/app）
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const electronVer = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(root, "node_modules/electron/package.json"), "utf8")).version; }
  catch { return pkg.devDependencies && String(pkg.devDependencies.electron || "").replace(/[^0-9.]/g, "") || "33.4.11"; }
})();

const args = process.argv.slice(2);
const onlyArg = (() => { const i = args.indexOf("--only"); return i >= 0 ? args[i + 1] : ""; })();

function run(cmd, cmdArgs, opts) {
  const r = spawnSync(cmd, cmdArgs, Object.assign({ encoding: "utf8", stdio: "inherit" }, opts || {}));
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} 退出码 ${r.status}`);
}

function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }

/** 把 viewer 源码 + 渲染器放进目标 resources/app */
function stageViewerApp(resourcesDir) {
  const appDir = path.join(resourcesDir, "app");
  rmrf(appDir);
  fs.mkdirSync(appDir, { recursive: true });
  for (const f of ["main.js", "preload.js", "package.json"]) {
    fs.copyFileSync(path.join(root, "viewer", f), path.join(appDir, f));
  }
  fs.mkdirSync(path.join(appDir, "renderer"), { recursive: true });
  for (const f of ["index.html", "app.js"]) {
    fs.copyFileSync(path.join(root, "renderer", f), path.join(appDir, "renderer", f));
  }
  // 模板里放一份占位 doc.ordo（导出时会覆盖）；同时让直接打开模板也能验证运行器
  const placeholder = JSON.stringify({
    format: "ordo", version: 1, title: "ORDO Viewer",
    page: { w: 1280, h: 720, margin: { x: 74, y: 74, r: 74, b: 66 } },
    pages: [{ foot: ["", ""], html: "<h1 data-text>ORDO Viewer 模板</h1><p data-text>导出独立应用时会写入真正的文档。</p>" }],
  }, null, 2);
  fs.writeFileSync(path.join(resourcesDir, "doc.ordo"), placeholder, "utf8");
  // 删掉 Electron 自带的欢迎页应用，否则会优先加载 default_app.asar
  rmrf(path.join(resourcesDir, "default_app.asar"));
}

function buildMac() {
  const arch = process.arch;
  const distApp = path.join(root, "node_modules/electron/dist/Electron.app");
  if (!fs.existsSync(distApp)) throw new Error("找不到本机 Electron.app：请先 npm install（或在 macOS runner 上运行）。");
  const outDir = path.join(root, "viewers", `darwin-${arch}`);
  rmrf(outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const appDir = path.join(outDir, "ORDO Viewer.app");
  // 必须原样保留符号链接（fs.cpSync 会把相对链接改成绝对路径，拷贝出来的 .app 会因为找不到 icudtl.dat 崩溃）
  const copyTree = (src, dst) => {
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dst); return; }
    if (st.isDirectory()) { fs.mkdirSync(dst, { recursive: true }); for (const n of fs.readdirSync(src)) copyTree(path.join(src, n), path.join(dst, n)); return; }
    fs.copyFileSync(src, dst); try { fs.chmodSync(dst, st.mode); } catch {}
  };
  copyTree(distApp, appDir);
  stageViewerApp(path.join(appDir, "Contents", "Resources"));

  // 改显示名（不改可执行文件名，避免破坏签名结构）
  const plist = path.join(appDir, "Contents", "Info.plist");
  const pb = "/usr/libexec/PlistBuddy";
  for (const key of ["CFBundleDisplayName", "CFBundleName"]) {
    spawnSync(pb, ["-c", `Set :${key} ORDO Viewer`, plist], { encoding: "utf8" });
  }
  spawnSync(pb, ["-c", "Set :CFBundleIdentifier com.ordo.viewer", plist], { encoding: "utf8" });
  // 去隔离属性，避免本地生成后双击报「已损坏」
  spawnSync("xattr", ["-cr", appDir], { encoding: "utf8" });

  const zipPath = path.join(root, "viewers", `darwin-${arch}.zip`);
  rmrf(zipPath);
  run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", "ORDO Viewer.app", zipPath], { cwd: outDir });
  console.log("[viewers] macOS 模板完成：", path.relative(root, appDir), "与", path.relative(root, zipPath));
}

function ensureWinZip() {
  const cacheDir = path.join(root, ".cache", "electron");
  const cacheZip = path.join(cacheDir, `electron-v${electronVer}-win32-x64.zip`);
  if (fs.existsSync(cacheZip) && fs.statSync(cacheZip).size > 50 * 1024 * 1024) return cacheZip;
  fs.mkdirSync(cacheDir, { recursive: true });
  const urls = [
    `https://npmmirror.com/mirrors/electron/${electronVer}/electron-v${electronVer}-win32-x64.zip`,
    `https://github.com/electron/electron/releases/download/v${electronVer}/electron-v${electronVer}-win32-x64.zip`,
  ];
  for (const u of urls) {
    console.log("[viewers] 下载 Windows 运行时：", u);
    const r = spawnSync("curl", ["-sSL", "--retry", "3", "--max-time", "900", "-o", cacheZip, u], { stdio: "inherit" });
    if (r.status === 0 && fs.existsSync(cacheZip) && fs.statSync(cacheZip).size > 50 * 1024 * 1024) return cacheZip;
  }
  throw new Error("下载 Windows 版 Electron 运行时失败");
}

function buildWin() {
  const zip = ensureWinZip();
  const outDir = path.join(root, "viewers", "win32-x64");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-win-tpl-"));
  try {
    if (process.platform === "win32") {
      // Windows 10+ 自带 bsdtar，能直接解 zip；比 PowerShell Expand-Archive 更稳（后者在 pwsh 7 上对大 zip 会报 ExtractToDirectory 重载错误）
      run("tar.exe", ["-xf", zip, "-C", tmp]);
    } else {
      run("unzip", ["-q", zip, "-d", tmp]);
    }
    if (!fs.existsSync(path.join(tmp, "electron.exe"))) throw new Error("解压 Windows 运行时失败：没有找到 electron.exe");
    rmrf(outDir);
    fs.mkdirSync(path.dirname(outDir), { recursive: true });
    fs.cpSync(tmp, outDir, { recursive: true, force: true });
    // 重命名主程序
    const oldExe = path.join(outDir, "electron.exe");
    const newExe = path.join(outDir, "ORDO Viewer.exe");
    if (fs.existsSync(oldExe)) fs.renameSync(oldExe, newExe);
    stageViewerApp(path.join(outDir, "resources"));
    console.log("[viewers] Windows 模板完成：", path.relative(root, outDir));
  } finally {
    rmrf(tmp);
  }
}

const only = onlyArg || (process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "all");
if (only === "mac" || only === "all") {
  if (process.platform !== "darwin") console.log("[viewers] 非 macOS 系统，跳过 macOS 模板（由 GitHub Actions macOS runner 构建）");
  else buildMac();
}
if (only === "win" || only === "all") buildWin();