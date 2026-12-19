"use strict";

/**
 * 独立应用导出（轻量运行器，不带整份 Electron）
 *
 * 模板（由 scripts/build-viewers.mjs 或 GitHub Actions 生成，放在 viewers/，不进 git）：
 *   viewers/darwin-<arch>/ORDO Viewer.app   macOS 原生 Swift + WKWebView 只读运行器（约 0.5 MB）
 *   viewers/win32-x64/launcher.exe          Windows C# 小启动器（约 20 KB，运行时用系统 Edge/Chrome 的 --app 模式）
 *
 * 导出结果（文件名用两个点区分：文档名.ordo.app / 文档名.ordo.exe）：
 *   app（macOS 原生导出） → <名>.ordo.app        app 包：模板 + renderer + doc.ordo，双击即放映
 *   app（其他系统导出）   → <名>.ordo.app.zip    同上，zip 里保留可执行权限，拷到 Mac 解压后双击
 *   exe（任意系统导出）   → <名>.ordo.exe        单文件 = launcher.exe + 追加的 zip（renderer + doc.ordo）+ 16 字节尾标记
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const zlib = require("zlib");
const { spawnSync } = require("child_process");

const DOC_NAME = "doc.ordo";
const MAC_APP = "ORDO Viewer.app";
const WIN_LAUNCHER = "launcher.exe";
const PAYLOAD_MAGIC = "ORDOPAY1";

function safeBase(name) {
  return String(name || "未命名").replace(/\.ordo$/i, "").replace(/[\\/:*?"<>|]/g, " ").trim() || "未命名";
}

function viewerRoot(appRoot) {
  return path.join(appRoot, "viewers");
}

function macDir(root, arch) {
  return path.join(root, `darwin-${arch}`, MAC_APP);
}

function winLauncher(root) {
  return path.join(root, "win32-x64", WIN_LAUNCHER);
}

/** 当前机器上有哪些可用模板 */
function standaloneAvailability(root, arch = process.arch) {
  const r = root || viewerRoot(path.join(__dirname, ".."));
  let appDir = macDir(r, arch);
  if (!fs.existsSync(appDir)) {
    for (const a of ["arm64", "x64"]) {
      if (fs.existsSync(macDir(r, a))) { appDir = macDir(r, a); break; }
    }
  }
  const app = fs.existsSync(appDir);
  const exe = fs.existsSync(winLauncher(r));
  const appNative = process.platform === "darwin" && fs.existsSync(macDir(r, arch));
  return { app, appNative, appCross: app && !appNative, exe };
}

function pickMacTemplate(root, arch) {
  const own = macDir(root, arch);
  if (fs.existsSync(own)) return own;
  for (const a of ["arm64", "x64"]) {
    const p = macDir(root, a);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
}

function copyTree(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dst, name));
    try { fs.chmodSync(dst, st.mode); } catch {}
    return;
  }
  fs.copyFileSync(src, dst);
  try { fs.chmodSync(dst, st.mode); fs.utimesSync(dst, st.atime, st.mtime); } catch {}
}

/* ───────────── zip：纯 JS 写（UTF-8 文件名 + 保留可执行权限位），不依赖系统 zip ───────────── */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/**
 * 把目录写成 zip。dirName 非空时 zip 内顶层带该目录名（如 "文档.ordo.app/..."）；
 * dirName 为空字符串时直接以 srcDir 为根（条目为 "renderer/index.html" 等）。
 */
function writeZipFromDir(parentDir, dirName, outZip) {
  const entries = [];
  const baseDir = dirName ? path.join(parentDir, dirName) : parentDir;
  const walk = (abs, rel) => {
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      if (rel) entries.push({ rel: rel + "/", dir: true, mode: st.mode, mtime: st.mtime });
      for (const name of fs.readdirSync(abs).sort()) walk(path.join(abs, name), rel ? rel + "/" + name : name);
    } else if (st.isFile()) {
      entries.push({ rel, abs, dir: false, mode: st.mode, mtime: st.mtime });
    }
  };
  walk(baseDir, dirName);

  const parts = [];
  const central = [];
  let offset = 0;
  const dosDateTime = (d) => {
    const dt = new Date(d || Date.now());
    const time = ((dt.getHours() & 31) << 11) | ((dt.getMinutes() & 63) << 5) | ((Math.floor(dt.getSeconds() / 2)) & 31);
    const date = (((Math.max(1980, dt.getFullYear()) - 1980) & 127) << 9) | (((dt.getMonth() + 1) & 15) << 5) | (dt.getDate() & 31);
    return { time, date };
  };
  for (const e of entries) {
    const nameBuf = Buffer.from(e.rel, "utf8");
    const raw = e.dir ? Buffer.alloc(0) : fs.readFileSync(e.abs);
    const data = e.dir ? raw : zlib.deflateRawSync(raw, { level: 1 });
    const method = e.dir ? 0 : 8;
    const crc = e.dir ? 0 : crc32(raw);
    const { time, date } = dosDateTime(e.mtime);
    const perm = (e.mode & 0o7777) || (e.dir ? 0o755 : 0o644);
    const unixMode = (e.dir ? 0o040000 : 0o100000) | perm;
    const lh = Buffer.alloc(30 + nameBuf.length);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    nameBuf.copy(lh, 30);
    parts.push(lh, data);
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((((e.dir ? 0x10 : 0) | 0) + ((unixMode << 16) >>> 0)) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    central.push(cd);
    offset += lh.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  fs.mkdirSync(path.dirname(outZip), { recursive: true });
  fs.writeFileSync(outZip, Buffer.concat([...parts, cdBuf, eocd]));
}

/* ───────────── 渲染器 shim 注入 ───────────── */

function shimSource(appRoot, platform) {
  const s = fs.readFileSync(path.join(appRoot, "viewer", "shim.js"), "utf8");
  return s.replace(/__ORDO_PLATFORM__/g, platform);
}

function rendererIndexWithShim(appRoot, platform) {
  let html = fs.readFileSync(path.join(appRoot, "renderer", "index.html"), "utf8");
  const tag = '<script src="app.js"></script>';
  const shim = "<script>\n" + shimSource(appRoot, platform).replace(/<\/script/gi, "<\\/script") + "\n</script>\n" + tag;
  if (html.includes(tag)) html = html.replace(tag, shim);
  else html = html.replace("</body>", "<script>\n" + shimSource(appRoot, platform) + "\n</script>\n</body>");
  return html;
}

/** 渲染器 + doc.ordo 的 zip（Windows exe 的内嵌负载，也可直接解压用浏览器打开） */
function buildPayloadZip(appRoot, docContent, outZip) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-payload-"));
  try {
    fs.mkdirSync(path.join(tmp, "renderer"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "renderer", "index.html"), rendererIndexWithShim(appRoot, "win32"), "utf8");
    fs.copyFileSync(path.join(appRoot, "renderer", "app.js"), path.join(tmp, "renderer", "app.js"));
    fs.writeFileSync(path.join(tmp, DOC_NAME), docContent, "utf8");
    writeZipFromDir(tmp, "", outZip);
  } finally {
    rmrf(tmp);
  }
}

function setMacDisplayName(appDir, base) {
  if (process.platform !== "darwin") return;
  const pb = "/usr/libexec/PlistBuddy";
  const plist = path.join(appDir, "Contents", "Info.plist");
  for (const key of ["CFBundleDisplayName", "CFBundleName"]) {
    spawnSync(pb, ["-c", `Set :${key} ${base}`, plist], { encoding: "utf8" });
  }
  spawnSync("codesign", ["--force", "--deep", "-s", "-", appDir], { encoding: "utf8" });
}

/**
 * @param {object} opts kind: "app"|"exe"; appRoot; outPath; base; docContent; platform; arch
 */
function buildStandalone(opts) {
  const o = opts || {};
  const kind = String(o.kind || "");
  const appRoot = o.appRoot || path.join(__dirname, "..");
  const root = o.viewersRoot || viewerRoot(appRoot);
  const base = safeBase(o.base);
  const docContent = String(o.docContent || "");
  const platform = o.platform || process.platform;
  const arch = o.arch || process.arch;
  let outPath = String(o.outPath || "");
  if (!outPath) throw new Error("缺少导出路径");
  if (!docContent) throw new Error("文档内容为空，无法生成独立应用");

  if (kind === "app") {
    const tpl = pickMacTemplate(root, arch);
    if (!tpl) throw new Error("缺少 macOS 运行器模板（viewers/darwin-<arch>/ORDO Viewer.app），请先运行 npm run viewers 或下载 GitHub Actions 产物。");
    const asZip = platform !== "darwin" || /\.zip$/i.test(outPath);
    if (asZip) {
      if (!/\.zip$/i.test(outPath)) {
        if (/\.app$/i.test(outPath)) outPath += ".zip";
        else if (/\.ordo$/i.test(outPath)) outPath += ".app.zip";
        else outPath += ".ordo.app.zip";
      }
    } else {
      if (!/\.app$/i.test(outPath)) {
        if (/\.ordo$/i.test(outPath)) outPath += ".app";
        else outPath += ".ordo.app";
      }
    }
    const appName = path.basename(outPath).replace(/\.zip$/i, "");
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-app-"));
    try {
      const appDir = path.join(stage, appName);
      copyTree(tpl, appDir);
      const resDir = path.join(appDir, "Contents", "Resources");
      fs.mkdirSync(resDir, { recursive: true });
      fs.writeFileSync(path.join(resDir, DOC_NAME), docContent, "utf8");
      if (platform === "darwin") setMacDisplayName(appDir, base);
      if (!asZip) {
        rmrf(outPath);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        copyTree(appDir, outPath);
        if (platform === "darwin") spawnSync("codesign", ["--force", "--deep", "-s", "-", outPath], { encoding: "utf8" });
        return { path: outPath, name: path.basename(outPath) };
      }
      writeZipFromDir(stage, appName, outPath);
      return { path: outPath, name: path.basename(outPath) };
    } finally {
      rmrf(stage);
    }
  }

  if (kind === "exe") {
    const launcher = winLauncher(root);
    if (!fs.existsSync(launcher)) throw new Error("缺少 Windows 运行器启动器（viewers/win32-x64/launcher.exe），请先运行 GitHub Actions（Build ORDO Viewer runtimes）并下载产物，或运行 npm run viewers。");
    if (/\.zip$/i.test(outPath)) outPath = outPath.replace(/\.zip$/i, "");
    if (!/\.exe$/i.test(outPath)) {
      if (/\.ordo$/i.test(outPath)) outPath += ".exe";
      else outPath += ".ordo.exe";
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-exe-"));
    try {
      const payloadZip = path.join(tmp, "payload.zip");
      buildPayloadZip(appRoot, docContent, payloadZip);
      const zipBuf = fs.readFileSync(payloadZip);
      const launcherBuf = fs.readFileSync(launcher);
      const footer = Buffer.alloc(16);
      footer.write(PAYLOAD_MAGIC, 0, "ascii");
      footer.writeBigInt64LE(BigInt(zipBuf.length), 8);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.concat([launcherBuf, zipBuf, footer]));
      return { path: outPath, name: path.basename(outPath) };
    } finally {
      rmrf(tmp);
    }
  }

  throw new Error("不支持的独立应用类型：" + kind);
}

module.exports = {
  DOC_NAME,
  MAC_APP,
  WIN_LAUNCHER,
  PAYLOAD_MAGIC,
  safeBase,
  standaloneAvailability,
  viewerRoot,
  macDir,
  winLauncher,
  writeZipFromDir,
  buildPayloadZip,
  buildStandalone,
  copyTree,
};
