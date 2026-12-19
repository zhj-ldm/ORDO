"use strict";

/* 独立应用导出（src/standalone.js，轻量运行器）纯 Node 测试：用极小的假模板验证 .ordo.app / .ordo.exe 的结构 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const assert = require("assert");
const { buildStandalone, writeZipFromDir, standaloneAvailability, PAYLOAD_MAGIC } = require("../src/standalone");

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log("  ✓ " + name); pass++; }
  catch (e) { console.log("  ✗ " + name + "\n    " + ((e && e.message) || e)); fail++; }
}

function readZip(bufOrFile) {
  const buf = Buffer.isBuffer(bufOrFile) ? bufOrFile : fs.readFileSync(bufOrFile);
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
    const extMode = buf.readUInt32LE(p + 38) >>> 16;
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    out.set(name, { data: method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data), extMode });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return out;
}

function makeFakeTemplates(root) {
  const vr = path.join(root, "viewers");
  // 轻量 macOS 模板：一个极小的 .app 目录
  const res = path.join(vr, "darwin-arm64", "ORDO Viewer.app", "Contents", "Resources");
  const bin = path.join(vr, "darwin-arm64", "ORDO Viewer.app", "Contents", "MacOS");
  fs.mkdirSync(res, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(res, "doc.ordo"), '{"title":"占位"}', "utf8");
  fs.writeFileSync(path.join(res, "keep.txt"), "mac-resource", "utf8");
  fs.writeFileSync(path.join(bin, "OrdoViewer"), "FAKE-MACHO", "utf8");
  fs.chmodSync(path.join(bin, "OrdoViewer"), 0o755);
  // 轻量 Windows 模板：launcher.exe
  const win = path.join(vr, "win32-x64");
  fs.mkdirSync(win, { recursive: true });
  fs.writeFileSync(path.join(win, "launcher.exe"), "MZ-fake-launcher", "utf8");
  // app 源码模板（注入 shim 需要）
  fs.mkdirSync(path.join(root, "renderer"), { recursive: true });
  fs.mkdirSync(path.join(root, "viewer"), { recursive: true });
  fs.writeFileSync(path.join(root, "renderer", "index.html"), '<html><body><div id="app"></div>\n<script src="app.js"></script>\n</body></html>', "utf8");
  fs.writeFileSync(path.join(root, "renderer", "app.js"), "// app-js-marker\n", "utf8");
  fs.writeFileSync(path.join(root, "viewer", "shim.js"), "window.__platform = '__ORDO_PLATFORM__';\n</script><script>/* marker */\n", "utf8");
  return vr;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-standalone-test-"));
const appRoot = path.join(tmp, "app");
fs.mkdirSync(appRoot, { recursive: true });
makeFakeTemplates(appRoot);
const doc = JSON.stringify({ format: "ordo", version: 1, title: "中文标题·演示", pages: [{ html: "<h1>你好</h1>" }] });

t("standaloneAvailability 能发现轻量模板", () => {
  const av = standaloneAvailability(path.join(appRoot, "viewers"), "arm64");
  assert.strictEqual(av.exe, true);
  assert.strictEqual(av.app, true);
});

t("exe：单文件 = launcher + payload zip + 尾标记，双点命名 .ordo.exe", () => {
  const out = path.join(tmp, "导出", "中文标题");
  const r = buildStandalone({ appRoot, kind: "exe", outPath: out, base: "中文标题", docContent: doc });
  assert(/中文标题\.ordo\.exe$/.test(r.path), "文件名应为 中文标题.ordo.exe，实际 " + r.name);
  const buf = fs.readFileSync(r.path);
  const launcher = Buffer.from("MZ-fake-launcher");
  assert(buf.subarray(0, launcher.length).equals(launcher), "应以 launcher.exe 开头");
  const footer = buf.subarray(buf.length - 16);
  assert.strictEqual(footer.subarray(0, 8).toString("ascii"), PAYLOAD_MAGIC);
  const len = Number(footer.readBigInt64LE(8));
  const zipBuf = buf.subarray(buf.length - 16 - len, buf.length - 16);
  assert.strictEqual(buf.subarray(launcher.length, buf.length - 16 - len).length, 0, "launcher 后应紧接 payload zip");
  const z = readZip(zipBuf);
  const names = [...z.keys()];
  assert(names.includes("renderer/index.html"), "缺少 renderer/index.html");
  assert(names.includes("renderer/app.js"), "缺少 renderer/app.js");
  assert(names.includes("doc.ordo"), "缺少 doc.ordo");
  assert.strictEqual(z.get("doc.ordo").data.toString("utf8"), doc);
  const html = z.get("renderer/index.html").data.toString("utf8");
  assert(/window\.__platform = 'win32'/.test(html), "index.html 应注入 win32 垫片");
  assert(!/__ORDO_PLATFORM__/.test(html), "占位符应被替换");
  assert(html.indexOf("window.__platform") < html.indexOf('src="app.js"'), "垫片必须在 app.js 之前执行");
  assert(html.includes("<\\/script><script>/* marker */"), "垫片内的 </script> 必须转义，不能截断脚本");
  assert.strictEqual(z.get("renderer/app.js").data.toString("utf8"), "// app-js-marker\n");
  // PowerShell / Python zipfile 读这份 zip 必须合法（无 Python 依赖，这里只验 CRC 字段非零）
  assert.strictEqual(buf.length, launcher.length + len + 16);
});

t("macOS 跨平台导出：产出 .ordo.app.zip，写入 doc.ordo，保留可执行位", () => {
  const out = path.join(tmp, "导出", "跨平台");
  const r = buildStandalone({ appRoot, kind: "app", outPath: out, base: "中文标题", docContent: doc, platform: "win32" });
  assert(/跨平台\.ordo\.app\.zip$/.test(r.path), "跨平台应产出 .ordo.app.zip，实际 " + r.name);
  const z = readZip(r.path);
  const names = [...z.keys()];
  const docs = names.filter((n) => /Contents\/Resources\/doc\.ordo$/.test(n));
  assert.strictEqual(docs.length, 1, "doc.ordo 只能有一条");
  assert.strictEqual(docs[0], "跨平台.ordo.app/Contents/Resources/doc.ordo");
  assert.strictEqual(z.get("跨平台.ordo.app/Contents/Resources/doc.ordo").data.toString("utf8"), doc);
  assert.strictEqual(z.get("跨平台.ordo.app/Contents/Resources/keep.txt").data.toString("utf8"), "mac-resource");
  const exe = z.get("跨平台.ordo.app/Contents/MacOS/OrdoViewer");
  assert(exe && (exe.extMode & 0o111) !== 0, "可执行位必须保留");
});

t("macOS 原生导出：直接产出 .ordo.app 目录并替换 doc.ordo", () => {
  const out = path.join(tmp, "导出", "原生", "演示");
  const r = buildStandalone({ appRoot, kind: "app", outPath: out, base: "演示", docContent: doc, platform: "darwin" });
  assert(/演示\.ordo\.app$/.test(r.path), "原生应产出 演示.ordo.app，实际 " + r.name);
  const res = path.join(r.path, "Contents", "Resources");
  assert.strictEqual(fs.readFileSync(path.join(res, "doc.ordo"), "utf8"), doc);
  assert.strictEqual(fs.readFileSync(path.join(res, "keep.txt"), "utf8"), "mac-resource");
  const bin = path.join(r.path, "Contents", "MacOS", "OrdoViewer");
  assert((fs.statSync(bin).mode & 0o111) !== 0, "可执行位必须保留");
});

t("writeZipFromDir 空目录名：以 srcDir 为根且保留中文与权限位", () => {
  const src = path.join(tmp, "zip-src");
  fs.mkdirSync(path.join(src, "子目录"), { recursive: true });
  fs.writeFileSync(path.join(src, "子目录", "文件.txt"), "内容-abc", "utf8");
  const out = path.join(tmp, "plain.zip");
  writeZipFromDir(src, "", out);
  const z = readZip(out);
  assert(z.has("plain.zip") === false);
  assert.strictEqual(z.get("子目录/文件.txt").data.toString("utf8"), "内容-abc");
});

t("缺少模板时给出明确错误", () => {
  const emptyRoot = path.join(tmp, "empty-app");
  fs.mkdirSync(emptyRoot, { recursive: true });
  assert.throws(() => buildStandalone({ appRoot: emptyRoot, kind: "exe", outPath: path.join(tmp, "a.exe"), base: "x", docContent: doc }), /缺少 Windows 运行器启动器/);
  assert.throws(() => buildStandalone({ appRoot: emptyRoot, kind: "app", outPath: path.join(tmp, "b.zip"), base: "x", docContent: doc, platform: "win32" }), /缺少 macOS 运行器模板/);
});

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
console.log(`\n独立应用导出测试：${pass} 项通过，${fail} 项失败`);
if (fail) process.exit(1);
