"use strict";

/**
 * 独立应用导出（.app / Windows .exe 包）
 *
 * 原理：
 *   1. 预先准备「只读运行器」模板（Electron 运行时 + viewer/ + renderer/），放在 appRoot/viewers/：
 *        viewers/darwin-arm64/ORDO Viewer.app    （macOS 原生模板）
 *        viewers/darwin-arm64.zip                （跨平台用：zip 里也是 ORDO Viewer.app）
 *        viewers/win32-x64/                      （Windows 模板：ORDO Viewer.exe + resources/app）
 *   2. 导出时把模板复制到目标位置，把当前文档写成 resources/doc.ordo，改名成文档名：
 *        macOS 原生 → <文档名>.app（双击即放映，无需安装 ORDO）
 *        其他系统导出 macOS → <文档名>.app.zip（拷到 Mac 解压后双击）
 *        Windows（任何系统导出）→ <文档名>-Windows.zip，解压后双击 <文档名>.exe
 *
 * 不依赖第三方 zip 库：压缩用系统自带命令（ditto / tar / zip），
 * 给 macOS 模板 zip 塞 doc.ordo 用这里自带的最小 zip 追加器（只复制原始压缩条目，不重新压缩）。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawnSync } = require("child_process");
const zlib = require("zlib");

const DOC_NAME = "doc.ordo";
const WIN_EXE = "ORDO Viewer.exe";
const MAC_APP = "ORDO Viewer.app";

function safeBase(name) {
  return String(name || "未命名").replace(/\.ordo$/i, "").replace(/[\\/:*?"<>|]/g, " ").trim() || "未命名";
}

function viewerRoot(appRoot) {
  return path.join(appRoot, "viewers");
}

function macDir(root, arch) {
  return path.join(root, `darwin-${arch}`, MAC_APP);
}

function macZip(root, arch) {
  return path.join(root, `darwin-${arch}.zip`);
}

function winDir(root) {
  return path.join(root, "win32-x64");
}

/** 当前机器上有哪些可用模板 */
function standaloneAvailability(root, arch = process.arch) {
  const r = root || viewerRoot(path.join(__dirname, ".."));
  let app = false;
  let appCross = false;
  if (process.platform === "darwin" && fs.existsSync(macDir(r, arch))) app = true;
  if (!app && (fs.existsSync(macZip(r, arch)) || fs.existsSync(macZip(r, "arm64")) || fs.existsSync(macZip(r, "x64")))) appCross = true;
  const exe = fs.existsSync(path.join(winDir(r), WIN_EXE));
  return { app: app || appCross, appNative: app, appCross, exe };
}

function pickMacTemplate(root, arch) {
  const native = macDir(root, arch);
  if (process.platform === "darwin" && fs.existsSync(native)) return { kind: "dir", path: native, arch };
  const zips = [macZip(root, arch), macZip(root, "arm64"), macZip(root, "x64")];
  for (let i = 0; i < zips.length; i++) {
    if (fs.existsSync(zips[i])) return { kind: "zip", path: zips[i] };
  }
  if (fs.existsSync(native)) return { kind: "dir", path: native, arch };
  return null;
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
}

/** 递归复制目录并原样保留符号链接（Electron.app 的 Framework 链接是相对的，不能用 fs.cpSync，它会改成绝对路径） */
function copyTree(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) {
    try { fs.unlinkSync(dst); } catch {}
    fs.symlinkSync(fs.readlinkSync(src), dst);
    return;
  }
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dst, name));
    try { fs.chmodSync(dst, st.mode); } catch {}
    return;
  }
  fs.copyFileSync(src, dst);
  try { fs.chmodSync(dst, st.mode); fs.utimesSync(dst, st.atime, st.mtime); } catch {}
}

function copyAppDir(src, dst) {
  rmrf(dst);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  copyTree(src, dst);
}

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, Object.assign({ encoding: "utf8" }, opts || {}));
  if (r.error) throw new Error("执行 " + cmd + " 失败：" + r.error.message);
  if (r.status !== 0) throw new Error(cmd + " 失败：" + String((r.stderr || r.stdout || "").trim()).slice(0, 400));
  return r;
}

/* ───────────── 最小 zip 追加器：复制原 zip 所有条目，末尾追加一个 stored 条目 ───────────── */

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
 * 把 content 追加为 zip 的一个条目（stored，不压缩）。
 * 原 zip 里的条目按原始字节（含压缩数据）逐条搬运，保留 Unix 权限位。
 * 返回新的 zip Buffer（原 zip 不变，由调用方写盘）。
 */
function appendZipEntry(zipBuf, entryName, content) {
  const buf = Buffer.isBuffer(zipBuf) ? zipBuf : Buffer.from(zipBuf);
  // 找 EOCD（从末尾往前扫，zip 注释最多 65535）
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("模板 zip 损坏：找不到中央目录");
  let cdCount = buf.readUInt16LE(eocd + 10);
  let cdSize = buf.readUInt32LE(eocd + 12);
  let cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff === 0xFFFFFFFF || cdCount === 0xFFFF) throw new Error("模板 zip 为 ZIP64，暂不支持");

  const chunks = [];
  let offset = 0;
  const newCentral = [];
  let p = cdOff;
  for (let n = 0; n < cdCount; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("模板 zip 中央目录损坏");
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const totalCd = 46 + nameLen + extraLen + cmtLen;
    const entryNameInZip = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    // 模板里可能已经有一份占位 doc.ordo：跳过同名旧条目，后面写入真正的那一份
    if (entryNameInZip === entryName) { p += totalCd; continue; }
    const cdRec = Buffer.from(buf.subarray(p, p + totalCd));
    if (localOff === 0xFFFFFFFF) throw new Error("模板 zip 为 ZIP64，暂不支持");

    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error("模板 zip 本地文件头损坏");
    const lFlags = buf.readUInt16LE(localOff + 6);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    let dataEnd = dataStart + compSize;
    if (lFlags & 0x08) {
      // 有 data descriptor：带签名的 16 字节或紧跟的 12 字节
      if (buf.readUInt32LE(dataEnd) === 0x08074b50) dataEnd += 16;
      else dataEnd += 12;
    }
    let localBuf = Buffer.from(buf.subarray(localOff, dataEnd));
    // 清掉 data descriptor 标志不太必要；只要保持原样，偏移重算后依然有效
    if (flags & 0x08) { /* 保持原样 */ }
    if (localOff !== offset) {
      // 本地头 + 数据的拼接，同步中央目录里的本地头偏移
      cdRec.writeUInt32LE(offset, 42);
    }
    chunks.push(localBuf);
    newCentral.push(cdRec);
    offset += localBuf.length;
    p += totalCd;
  }

  // 新条目（stored）
  const nameBuf = Buffer.from(entryName, "utf8");
  const data = Buffer.from(content, "utf8");
  const crc = crc32(data);
  const dosTime = 0;
  const dosDate = 0x21; // 1980-01-01，固定值保证可复现
  const lh = Buffer.alloc(30 + nameBuf.length);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4); // version needed
  lh.writeUInt16LE(0x0800, 6); // UTF-8 文件名
  lh.writeUInt16LE(0, 8); // stored
  lh.writeUInt16LE(dosTime, 10);
  lh.writeUInt16LE(dosDate, 12);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(data.length, 18);
  lh.writeUInt32LE(data.length, 22);
  lh.writeUInt16LE(nameBuf.length, 26);
  lh.writeUInt16LE(0, 28);
  nameBuf.copy(lh, 30);
  const newLocalOff = offset;
  chunks.push(lh, data);
  offset += lh.length + data.length;

  const cdNew = Buffer.alloc(46 + nameBuf.length);
  cdNew.writeUInt32LE(0x02014b50, 0);
  cdNew.writeUInt16LE((3 << 8) | 20, 4); // made by: unix, version 2.0
  cdNew.writeUInt16LE(20, 6);
  cdNew.writeUInt16LE(0x0800, 8);
  cdNew.writeUInt16LE(0, 10);
  cdNew.writeUInt16LE(dosTime, 12);
  cdNew.writeUInt16LE(dosDate, 14);
  cdNew.writeUInt32LE(crc, 16);
  cdNew.writeUInt32LE(data.length, 20);
  cdNew.writeUInt32LE(data.length, 24);
  cdNew.writeUInt16LE(nameBuf.length, 28);
  cdNew.writeUInt16LE(0, 30);
  cdNew.writeUInt16LE(0, 32);
  cdNew.writeUInt16LE(0, 34);
  cdNew.writeUInt16LE(0, 36);
  cdNew.writeUInt32LE((0o100644 << 16) >>> 0, 38); // 普通文件权限
  cdNew.writeUInt32LE(newLocalOff, 42);
  nameBuf.copy(cdNew, 46);
  newCentral.push(cdNew);

  const cdStart = offset;
  const cdBuf = Buffer.concat(newCentral);
  const eocdBuf = Buffer.alloc(22);
  eocdBuf.writeUInt32LE(0x06054b50, 0);
  eocdBuf.writeUInt16LE(0, 4);
  eocdBuf.writeUInt16LE(0, 6);
  eocdBuf.writeUInt16LE(newCentral.length, 8);
  eocdBuf.writeUInt16LE(newCentral.length, 10);
  eocdBuf.writeUInt32LE(cdBuf.length, 12);
  eocdBuf.writeUInt32LE(cdStart, 16);
  eocdBuf.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, eocdBuf]);
}

/* ───────────── 导出 ───────────── */

function setMacDisplayName(appDir, base) {
  if (process.platform !== "darwin") return;
  const pb = "/usr/libexec/PlistBuddy";
  const plist = path.join(appDir, "Contents", "Info.plist");
  for (const key of ["CFBundleDisplayName", "CFBundleName"]) {
    try { spawnSync(pb, ["-c", `Set :${key} ${base}`, plist], { encoding: "utf8" }); } catch {}
  }
}

/** 纯 JS 写 zip：UTF-8 文件名（bit 11），不依赖系统 zip 命令，Windows 解压中文名不乱码 */
function writeZipFromDir(parentDir, dirName, outZip) {
  const entries = [];
  const walk = (abs, rel) => {
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) {
      entries.push({ rel: rel + "/", dir: true, mtime: st.mtime });
      for (const name of fs.readdirSync(abs).sort()) walk(path.join(abs, name), rel + "/" + name);
    } else if (st.isFile()) {
      entries.push({ rel, abs, dir: false, mtime: st.mtime });
    }
  };
  walk(path.join(parentDir, dirName), dirName);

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
    cd.writeUInt32LE(e.dir ? ((0o040755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0, 38);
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

function zipDirectory(parentDir, dirName, outZip, platform = process.platform) {
  rmrf(outZip);
  fs.mkdirSync(path.dirname(outZip), { recursive: true });
  if (platform === "darwin") {
    run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", dirName, outZip], { cwd: parentDir });
  } else if (platform === "win32") {
    // Windows 10+ 自带 bsdtar，-a 按扩展名决定 zip
    run("tar.exe", ["-a", "-c", "-f", outZip, "-C", parentDir, dirName], { cwd: parentDir });
  } else {
    run("zip", ["-r", "-q", outZip, dirName], { cwd: parentDir });
  }
}

/**
 * 导出独立应用
 * @param {object} opts
 *   kind: "app"（macOS）| "exe"（Windows 包）
 *   appRoot: 项目/应用根目录
 *   outPath: 目标路径（app: xxx.app 或 xxx.app.zip；exe: xxx-Windows.zip）
 *   base: 文档名（不带扩展名）
 *   docContent: .ordo 文本
 *   platform / arch: 默认当前进程
 * @returns {{path:string,name:string}}
 */
function buildStandalone(opts) {
  const o = opts || {};
  const kind = String(o.kind || "");
  const appRoot = o.appRoot || path.join(__dirname, "..");
  const root = viewerRoot(appRoot);
  const base = safeBase(o.base);
  const docContent = String(o.docContent || "");
  const platform = o.platform || process.platform;
  const arch = o.arch || process.arch;
  let outPath = String(o.outPath || "");
  if (!outPath) throw new Error("缺少导出路径");
  if (!docContent) throw new Error("文档内容为空，无法生成独立应用");

  if (kind === "app") {
    const tpl = pickMacTemplate(root, arch);
    if (!tpl) throw new Error("缺少 macOS 运行器模板（viewers/darwin-<arch>/ 或 .zip），请先运行 scripts/build-viewers.mjs 或下载 GitHub Actions 产物。");
    const realNative = platform === "darwin" && tpl.kind === "dir";
    const wantZip = platform !== "darwin" || tpl.kind === "zip" || /\.zip$/i.test(outPath);
    if (realNative && !wantZip) {
      if (!/\.app$/i.test(outPath)) outPath += ".app";
      const appDir = outPath;
      copyAppDir(tpl.path, appDir);
      fs.mkdirSync(path.join(appDir, "Contents", "Resources"), { recursive: true });
      fs.writeFileSync(path.join(appDir, "Contents", "Resources", DOC_NAME), docContent, "utf8");
      setMacDisplayName(appDir, base);
      return { path: appDir, name: path.basename(appDir) };
    }
    // 跨平台 / zip 模板：产出 .app.zip，追加 doc.ordo 条目
    if (!/\.zip$/i.test(outPath)) outPath += ".zip";
    let zipBuf;
    if (tpl.kind === "zip") zipBuf = fs.readFileSync(tpl.path);
    else {
      // 原生目录但目标要 zip：先压成 zip，再追加
      const tmpZip = path.join(os.tmpdir(), "ordo-tpl-" + process.pid + "-" + Date.now() + ".zip");
      run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", path.basename(tpl.path), tmpZip], { cwd: path.dirname(tpl.path) });
      zipBuf = fs.readFileSync(tmpZip);
      rmrf(tmpZip);
    }
    const entry = MAC_APP + "/Contents/Resources/" + DOC_NAME;
    const newBuf = appendZipEntry(zipBuf, entry, docContent);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, newBuf);
    return { path: outPath, name: path.basename(outPath) };
  }

  if (kind === "exe") {
    const tplDir = winDir(root);
    const tplExe = path.join(tplDir, WIN_EXE);
    if (!fs.existsSync(tplExe)) throw new Error("缺少 Windows 运行器模板（viewers/win32-x64/），请先运行 scripts/build-viewers.mjs 或下载 GitHub Actions 产物。");
    if (/\.exe$/i.test(outPath)) outPath = outPath.replace(/\.exe$/i, "") + "-Windows.zip";
    else if (!/\.zip$/i.test(outPath)) outPath += "-Windows.zip";
    const folderName = base + "-Windows";
    const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-exe-"));
    try {
      const stageDir = path.join(stageParent, folderName);
      copyAppDir(tplDir, stageDir);
      fs.mkdirSync(path.join(stageDir, "resources"), { recursive: true });
      fs.writeFileSync(path.join(stageDir, "resources", DOC_NAME), docContent, "utf8");
      const ren = path.join(stageDir, base + ".exe");
      try {
        if (fs.existsSync(tplExe)) fs.renameSync(path.join(stageDir, WIN_EXE), ren);
      } catch {}
      writeZipFromDir(stageParent, folderName, outPath);
      return { path: outPath, name: path.basename(outPath) };
    } finally {
      rmrf(stageParent);
    }
  }

  throw new Error("不支持的独立应用类型：" + kind);
}

module.exports = {
  DOC_NAME,
  WIN_EXE,
  MAC_APP,
  safeBase,
  standaloneAvailability,
  viewerRoot,
  macDir,
  macZip,
  winDir,
  appendZipEntry,
  writeZipFromDir,
  buildStandalone,
  zipDirectory,
  copyAppDir,
  copyTree,
};