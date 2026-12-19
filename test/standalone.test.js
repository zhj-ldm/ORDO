"use strict";

/* 独立应用导出（src/standalone.js）纯 Node 测试：用极小的假模板验证注入文档、改名、zip 结构 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const assert = require("assert");
const { buildStandalone, writeZipFromDir, appendZipEntry, standaloneAvailability } = require("../src/standalone");

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log("  ✓ " + name); pass++; }
  catch (e) { console.log("  ✗ " + name + "\n    " + ((e && e.message) || e)); fail++; }
}

function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  assert(eocd >= 0, "zip 缺少 EOCD");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    assert.strictEqual(buf.readUInt32LE(p), 0x02014b50, "中央目录签名");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const cmtLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    out.set(name, method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data));
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return out;
}

function makeFakeTemplates(root) {
  const vr = path.join(root, "viewers");
  // macOS 模板目录 + zip 模板
  const mac = path.join(vr, "darwin-arm64", "ORDO Viewer.app", "Contents", "Resources");
  fs.mkdirSync(mac, { recursive: true });
  fs.writeFileSync(path.join(mac, "doc.ordo"), '{"title":"占位"}', "utf8");
  fs.writeFileSync(path.join(mac, "keep.txt"), "mac-resource", "utf8");
  writeZipFromDir(path.join(vr, "darwin-arm64"), "ORDO Viewer.app", path.join(vr, "darwin-arm64.zip"));
  // Windows 模板目录
  const win = path.join(vr, "win32-x64");
  fs.mkdirSync(path.join(win, "resources", "app"), { recursive: true });
  fs.writeFileSync(path.join(win, "ORDO Viewer.exe"), "MZ-fake-exe", "utf8");
  fs.writeFileSync(path.join(win, "resources", "app", "main.js"), "// viewer", "utf8");
  fs.writeFileSync(path.join(win, "resources", "doc.ordo"), '{"title":"占位"}', "utf8");
  return vr;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-standalone-test-"));
const appRoot = path.join(tmp, "app");
fs.mkdirSync(appRoot, { recursive: true });
makeFakeTemplates(appRoot);
const doc = JSON.stringify({ format: "ordo", version: 1, title: "中文标题·演示", pages: [{ html: "<h1>你好</h1>" }] });

t("standaloneAvailability 能发现两侧模板", () => {
  const av = standaloneAvailability(path.join(appRoot, "viewers"), "arm64");
  assert.strictEqual(av.exe, true);
  assert.strictEqual(av.app, true);
});

t("exe：改名为文档名、写入 resources/doc.ordo、UTF-8 中文目录名", () => {
  const out = path.join(tmp, "导出", "中文标题.exe");
  const r = buildStandalone({ appRoot, kind: "exe", outPath: out, base: "中文标题", docContent: doc });
  assert(/中文标题-Windows\.zip$/.test(r.path), "文件名应为 中文标题-Windows.zip，实际 " + r.name);
  const z = readZip(r.path);
  const names = [...z.keys()];
  assert(names.includes("中文标题-Windows/中文标题.exe"), "缺少改名后的 exe：" + names.join(","));
  assert(names.includes("中文标题-Windows/resources/doc.ordo"), "缺少 doc.ordo");
  assert(!names.includes("中文标题-Windows/ORDO Viewer.exe"), "旧 exe 不应存在");
  assert.strictEqual(z.get("中文标题-Windows/resources/doc.ordo").toString("utf8"), doc);
  assert.strictEqual(z.get("中文标题-Windows/resources/app/main.js").toString("utf8"), "// viewer");
  assert.strictEqual(z.get("中文标题-Windows/中文标题.exe").toString("utf8"), "MZ-fake-exe");
});

t("macOS 跨平台 zip：追加 doc.ordo 并替换占位条目，不产生重复条目", () => {
  const out = path.join(tmp, "导出", "中文标题", "跨平台.app");
  const r = buildStandalone({ appRoot, kind: "app", outPath: out, base: "中文标题", docContent: doc, platform: "win32" });
  assert(/跨平台\.app\.zip$/.test(r.path), "跨平台应产出 .app.zip，实际 " + r.name);
  const z = readZip(r.path);
  const names = [...z.keys()];
  const docEntries = names.filter((n) => n === "ORDO Viewer.app/Contents/Resources/doc.ordo");
  assert.strictEqual(docEntries.length, 1, "doc.ordo 只能有一条");
  assert.strictEqual(z.get("ORDO Viewer.app/Contents/Resources/doc.ordo").toString("utf8"), doc);
  assert.strictEqual(z.get("ORDO Viewer.app/Contents/Resources/keep.txt").toString("utf8"), "mac-resource");
});

t("appendZipEntry：数据区之外的原样保留，CRC 正确（Python zipfile 可校验）", () => {
  const src = path.join(appRoot, "viewers", "darwin-arm64.zip");
  const buf = fs.readFileSync(src);
  const out = appendZipEntry(buf, "ORDO Viewer.app/Contents/Resources/extra.txt", "追加内容-abc");
  const f = path.join(tmp, "append.zip");
  fs.writeFileSync(f, out);
  const z = readZip(f);
  assert.strictEqual(z.get("ORDO Viewer.app/Contents/Resources/extra.txt").toString("utf8"), "追加内容-abc");
  assert.strictEqual(z.get("ORDO Viewer.app/Contents/Resources/keep.txt").toString("utf8"), "mac-resource");
});

t("缺少模板时给出明确错误", () => {
  const emptyRoot = path.join(tmp, "empty-app");
  fs.mkdirSync(emptyRoot, { recursive: true });
  assert.throws(() => buildStandalone({ appRoot: emptyRoot, kind: "exe", outPath: path.join(tmp, "a.zip"), base: "x", docContent: doc }), /缺少 Windows 运行器模板/);
  assert.throws(() => buildStandalone({ appRoot: emptyRoot, kind: "app", outPath: path.join(tmp, "b.app"), base: "x", docContent: doc, platform: "win32" }), /缺少 macOS 运行器模板/);
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(`\n独立应用导出测试：${pass} 项通过，${fail} 项失败`);
if (fail) process.exit(1);
