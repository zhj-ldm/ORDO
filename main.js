"use strict";

const { app, BrowserWindow, ipcMain, Menu, safeStorage, shell, nativeTheme, dialog } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { serializeDoc, parseDoc, ensureExt, MAX_FILE_BYTES } = require("./src/docfile");
const { buildHtml, buildMarkdown, buildDocx, buildPptx, buildXlsx } = require("./src/exporters");
const { buildStandalone, standaloneAvailability, safeBase } = require("./src/standalone");
const {
  ConnectionStore,
  GatewayError,
  chatStream,
  listModels,
  probe,
  validateBaseUrl,
  endpoints,
} = require("./src/gateway");

/* 测试时允许把 userData 指到临时目录，避免污染真实配置 */
if (process.env.ORDO_USER_DATA) {
  app.setPath("userData", process.env.ORDO_USER_DATA);
}
app.setName("ORDO");

let store = null;
let mainWindow = null;
let rendererReady = false;
let pendingOpen = null;      // 启动 / 双击 .ordo 时，先记下来，等渲染进程就绪再发过去
let recents = [];            // 最近打开的 .ordo 文件（绝对路径）
const running = new Map(); // requestId -> AbortController
const abortedChats = new Set(); // 已被用户暂停的 requestId（命令稍后才启动时立即杀掉）

/* ═══════════════ 连接存储（API Key 用本机 AES-256-GCM 加密） ═══════════════ */
/*
 * 不依赖系统钥匙串：桌面 ORDO.app 是从 Electron.app 复制并重新签名的外壳，
 * 与最初写入钥匙串的 Electron 签名不同，macOS 会每次索要登录密码，
 * 甚至在启动阶段卡住窗口。这里改成本机密钥文件（storage.key，0600）+ AES-256-GCM，
 * 同样不把明文写进 connections.json，且在开发态 `npm start` 与桌面外壳下行为一致。
 */

const LOCAL_KEY_LEN = 32;

function localKey() {
  const keyFile = path.join(app.getPath("userData"), "storage.key");
  try {
    const buf = fs.readFileSync(keyFile);
    if (buf.length === LOCAL_KEY_LEN) return buf;
  } catch {}
  const buf = crypto.randomBytes(LOCAL_KEY_LEN);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, buf, { mode: 0o600 });
  try { fs.chmodSync(keyFile, 0o600); } catch {}
  return buf;
}

function localEncrypt(plain) {
  const key = localKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return "local:" + Buffer.concat([iv, tag, ct]).toString("base64");
}

function localDecrypt(blob) {
  const raw = Buffer.from(blob.slice(6), "base64");
  if (raw.length < 28) throw new Error("bad local key blob");
  const iv = raw.subarray(0, 12), tag = raw.subarray(12, 28), ct = raw.subarray(28);
  const d = crypto.createDecipheriv("aes-256-gcm", localKey(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
}

function createStore() {
  const file = path.join(app.getPath("userData"), "connections.json");
  const encrypt = (s) => {
    try { return localEncrypt(s); } catch {
      return "plain:" + Buffer.from(s, "utf8").toString("base64");
    }
  };
  const decrypt = (s) => {
    if (!s) return "";
    if (s.startsWith("local:")) return localDecrypt(s);
    if (s.startsWith("plain:")) return Buffer.from(s.slice(6), "base64").toString("utf8");
    if (s.startsWith("safe:")) {
      /* 旧版钥匙串密文：只有在该条目已被本应用信任时才能读（否则在弹窗里点一次「始终允许」） */
      try {
        return safeStorage.decryptString(Buffer.from(s.slice(5), "base64"));
      } catch {
        throw new GatewayError("decrypt", "旧版钥匙串密文无法解密，请重新填写 API Key 并保存。");
      }
    }
    return s;
  };
  return new ConnectionStore({ file, encrypt, decrypt });
}

/** 把表单值 + 已存连接合成一个带明文 key 的运行时连接（key 只在主进程内存里） */
function resolveRuntimeConnection(input) {
  const base = input && input.id ? store.getInternal(input.id) : null;
  const protocol = (input && input.protocol) || (base && base.protocol) || "openai";
  const baseUrl = (input && input.baseUrl) || (base && base.baseUrl) || "";
  const formKey = input && typeof input.apiKey === "string" && input.apiKey.trim() ? input.apiKey.trim() : "";
  const key = formKey || (base && base.apiKey) || "";
  return {
    id: (base && base.id) || null,
    name: (input && input.name) || (base && base.name) || "",
    protocol,
    baseUrl,
    apiKey: key,
    model: (input && input.model) || (base && base.model) || "",
    temperature: input && input.temperature != null ? Number(input.temperature) : (base ? base.temperature : 0.3),
    maxTokens: input && input.maxTokens != null ? Number(input.maxTokens) : (base ? base.maxTokens : 2048),
    headers: (input && input.headers) || (base && base.headers) || {},
  };
}

/* ═══════════════ 最近打开的文档 ═══════════════ */

function recentsPath() { return path.join(app.getPath("userData"), "recents.json"); }
function loadRecents() {
  try {
    const a = JSON.parse(fs.readFileSync(recentsPath(), "utf8"));
    recents = Array.isArray(a) ? a.filter((x) => typeof x === "string" && path.isAbsolute(x)) : [];
  } catch { recents = []; }
}
function saveRecents() {
  try {
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    fs.writeFileSync(recentsPath(), JSON.stringify(recents.slice(0, 10), null, 2));
  } catch {}
}
function addRecent(p) {
  if (!p) return;
  recents = [p, ...recents.filter((x) => x !== p)].slice(0, 10);
  saveRecents();
  if (mainWindow) buildMenu();
}
function removeRecent(p) {
  recents = recents.filter((x) => x !== p);
  saveRecents();
  if (mainWindow) buildMenu();
}

function sendRenderer(channel, payload) {
  if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, payload);
}
function focusMain() {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}
/** 打开一个 .ordo 文件（来自双击文件、open-file 事件、第二实例或命令行参数） */
function queueOpen(p) {
  if (!p) return;
  if (rendererReady && mainWindow) sendRenderer("ordo:open-path", p);
  else pendingOpen = p;
}
function extractFileArg(argv) {
  for (const a of argv || []) {
    if (typeof a !== "string" || a.startsWith("-")) continue;
    if (/\.ordo$/i.test(a)) {
      try { const abs = path.resolve(a); if (fs.existsSync(abs)) return abs; } catch {}
    }
  }
  return null;
}

/* ═══════════════ 文件读写（打开 / 保存 / 另存为 / 导出） ═══════════════ */

/* ── 每个文档一个对话库（存在 userData/chats/ 下，不写进 .ordo，也不随导出带走） ──
   一个文件可以有多份互不共享记忆的对话：{key, activeId, conversations:[{id,title,createdAt,updatedAt,history}]}
   旧格式 {key, savedAt, history} 会在读取时自动迁移成该文件的第 1 份对话（id: c1）。 */

const CHAT_MAX_BYTES = 12 * 1024 * 1024;
const CHAT_MAX_CONVS = 200;
const MEDIA_INLINE_LIMIT = 200 * 1024 * 1024;

function chatDir() { return path.join(app.getPath("userData"), "chats"); }
function chatPath(key) {
  const h = crypto.createHash("sha1").update(String(key || "untitled")).digest("hex");
  return path.join(chatDir(), h + ".json");
}
function filterChatHistory(history) {
  return Array.isArray(history) ? history.filter((m) => m && typeof m === "object" && typeof m.role === "string").slice(-4000) : [];
}
function chatTitleFrom(history) {
  const list = Array.isArray(history) ? history : [];
  for (const m of list) {
    if (m && m.role === "user" && typeof m.content === "string" && m.content.trim()) {
      return m.content.replace(/\s+/g, " ").trim().slice(0, 28);
    }
  }
  return "";
}
function loadChatStore(key) {
  const k = String(key || "untitled");
  const now = new Date().toISOString();
  const store = { key: k, activeId: null, conversations: [] };
  try {
    const p = chatPath(k);
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j && Array.isArray(j.conversations)) {
        const seen = new Set();
        j.conversations.forEach((c, i) => {
          if (!c || typeof c !== "object") return;
          let id = String(c.id || ("c" + (i + 1)));
          while (seen.has(id)) id += "_" + i;
          seen.add(id);
          store.conversations.push({
            id,
            title: String(c.title || "").slice(0, 80),
            createdAt: c.createdAt || now,
            updatedAt: c.updatedAt || c.createdAt || now,
            history: filterChatHistory(c.history),
          });
        });
        if (j.activeId && store.conversations.some((c) => c.id === j.activeId)) store.activeId = j.activeId;
      } else if (j && Array.isArray(j.history)) {
        // 旧版单对话文件 → 迁移为该文件的第 1 份对话（不丢历史）
        const ts = j.savedAt || now;
        store.conversations.push({ id: "c1", title: chatTitleFrom(j.history), createdAt: ts, updatedAt: ts, history: filterChatHistory(j.history) });
        store.activeId = "c1";
      }
    }
  } catch {}
  if (!store.conversations.length) {
    store.conversations.push({ id: "c1", title: "", createdAt: now, updatedAt: now, history: [] });
  }
  if (!store.activeId || !store.conversations.some((c) => c.id === store.activeId)) store.activeId = store.conversations[0].id;
  return store;
}
function activeConvOf(store) {
  return store.conversations.find((c) => c.id === store.activeId) || store.conversations[0];
}
function chatSummaries(store) {
  return store.conversations.map((c) => {
    const firstUser = (c.history.find((m) => m && m.role === "user" && typeof m.content === "string" && m.content.trim()) || {}).content || "";
    return {
      id: c.id,
      title: c.title || chatTitleFrom(c.history),
      count: c.history.length,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      preview: String(firstUser).replace(/\s+/g, " ").trim().slice(0, 60),
    };
  });
}
function chatStateOf(store) {
  const c = activeConvOf(store);
  return { key: store.key, activeId: c.id, history: c.history, conversations: chatSummaries(store), count: store.conversations.length };
}
function saveChatStore(store) {
  // 按字节预算裁剪：优先裁最旧的对话历史，保留对话条目本身（用户的对话列表不消失）
  let text = JSON.stringify({ format: "ordo-chats", version: 1, key: store.key, savedAt: new Date().toISOString(), activeId: store.activeId, conversations: store.conversations });
  if (Buffer.byteLength(text, "utf8") > CHAT_MAX_BYTES) {
    const ordered = [...store.conversations].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
    for (let i = ordered.length - 1; i >= 0 && Buffer.byteLength(text, "utf8") > CHAT_MAX_BYTES; i--) {
      const c = ordered[i];
      while (Buffer.byteLength(text, "utf8") > CHAT_MAX_BYTES && c.history.length > 2) {
        c.history.splice(0, Math.max(1, Math.ceil(c.history.length / 4)));
        text = JSON.stringify({ format: "ordo-chats", version: 1, key: store.key, savedAt: new Date().toISOString(), activeId: store.activeId, conversations: store.conversations });
      }
    }
  }
  fs.mkdirSync(chatDir(), { recursive: true });
  const tmp = chatPath(store.key) + ".tmp";
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, chatPath(store.key));
  return { bytes: Buffer.byteLength(text, "utf8") };
}

/* 旧接口：读取当前对话（兼容已有调用/测试） */
function readChat(key) {
  try {
    const store = loadChatStore(key);
    return { key: store.key, history: activeConvOf(store).history };
  } catch {
    return { key: String(key || "untitled"), history: [] };
  }
}

/* 保存某份对话（不传 id 时保存当前活跃对话） */
function writeChat(key, history, id) {
  const store = loadChatStore(key);
  let conv = id ? store.conversations.find((c) => c.id === String(id)) : null;
  if (!conv && id) {
    const now = new Date().toISOString();
    conv = { id: String(id), title: "", createdAt: now, updatedAt: now, history: [] };
    store.conversations.push(conv);
  }
  if (!conv) conv = activeConvOf(store);
  conv.history = filterChatHistory(history);
  if (!conv.title) conv.title = chatTitleFrom(conv.history);
  conv.updatedAt = new Date().toISOString();
  if (id) store.activeId = conv.id;
  const r = saveChatStore(store);
  return { saved: conv.history.length, convId: conv.id, activeId: store.activeId, conversations: chatSummaries(store), bytes: r.bytes };
}

/* 列出这个文件的全部对话与当前对话内容 */
function chatList(key) {
  return chatStateOf(loadChatStore(key));
}

/* 在这个文件里新建一份对话（空、不带之前的记忆）；如果当前对话本来就是空的，就直接复用它 */
function chatNew(key) {
  const store = loadChatStore(key);
  const cur = activeConvOf(store);
  if (cur && cur.history.length === 0) return chatStateOf(store);
  if (store.conversations.length >= CHAT_MAX_CONVS) throw new GatewayError("bad_request", "这份文件的对话已经有 " + CHAT_MAX_CONVS + " 个上限了，先删掉一些旧对话（在对话下拉框里可管理）再新建。");
  const now = new Date().toISOString();
  const id = "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  store.conversations.push({ id, title: "", createdAt: now, updatedAt: now, history: [] });
  store.activeId = id;
  saveChatStore(store);
  return chatStateOf(store);
}

/* 切换到这个文件的另一份对话 */
function chatSwitch(key, id) {
  const store = loadChatStore(key);
  const conv = store.conversations.find((c) => c.id === String(id || ""));
  if (!conv) throw new GatewayError("not_found", "对话不存在（可能已被删除）：" + String(id || ""));
  store.activeId = conv.id;
  saveChatStore(store);
  return chatStateOf(store);
}

/* 清空一个 key 下的全部对话（新建未保存文档时用） */
function chatReset(key) {
  try { fs.unlinkSync(chatPath(key)); } catch {}
  return true;
}

/* 另存为时把对话库挂到新文件路径；从 untitled 另存时清掉 untitled */
function chatMove(from, to, clearFrom) {
  const f = String(from || "untitled"), t = String(to || "");
  const store = loadChatStore(f);
  if (t && t !== f) {
    store.key = t;
    saveChatStore(store);
    if (clearFrom) chatReset(f);
    return chatStateOf(loadChatStore(t));
  }
  if (clearFrom && f !== t) chatReset(f);
  return chatStateOf(store);
}

/* ── 媒体文件 → 可播放的 URL；小文件直接内嵌 data URL，让 .ordo 单文件可携带 ── */

const MEDIA_MIME = {
  ".mp4": "video/mp4", ".m4v": "video/x-m4v", ".mov": "video/quicktime", ".webm": "video/webm", ".ogv": "video/ogg", ".ogg": "video/ogg",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".aac": "audio/aac", ".flac": "audio/flac",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".bmp": "image/bmp", ".avif": "image/avif",
};

function resolveMedia(p) {
  const raw = String(p || "").trim();
  if (!raw) return { error: "缺少媒体路径 src。" };
  if (/^(data:|https?:|file:)/i.test(raw)) {
    const kind = /^data:image\//i.test(raw) ? "image" : /^data:audio\//i.test(raw) ? "audio" : "video";
    return { src: raw, embedded: raw.startsWith("data:"), kind, name: kind === "image" ? "图片" : "媒体" };
  }
  let abs = raw;
  if (abs.startsWith("~/")) abs = path.join(os.homedir(), abs.slice(2));
  abs = path.resolve(abs);
  let st;
  try { st = fs.statSync(abs); } catch { return { error: "找不到媒体文件：" + abs + "。可以先用 sys_shell 里的 find / mdfind 定位文件路径。" }; }
  if (!st.isFile()) return { error: "不是文件：" + abs };
  const mime = MEDIA_MIME[path.extname(abs).toLowerCase()] || "application/octet-stream";
  const kind = mime.startsWith("image/") ? "image" : mime.startsWith("audio/") ? "audio" : "video";
  const name = path.basename(abs);
  // 图片 / 视频 / 音频一律内嵌为 data URL，直接融进 .ordo，不依赖外部文件
  if (st.size > MEDIA_INLINE_LIMIT) {
    return { error: "文件太大（" + Math.round(st.size / 1024 / 1024) + " MB），超过单文件内嵌上限 " + Math.round(MEDIA_INLINE_LIMIT / 1024 / 1024) + " MB。可以先用 ffmpeg 压缩后再插入。" };
  }
  const b64 = fs.readFileSync(abs).toString("base64");
  return { src: "data:" + mime + ";base64," + b64, embedded: true, kind, name, path: abs, bytes: st.size, mime };
}

/* 给模型「看图」用：读取本机图片文件 → data URL（只接受图片，最大 40MB） */
const IMAGE_READ_LIMIT = 40 * 1024 * 1024;
function resolveImageFile(p) {
  const raw = String(p || "").trim();
  if (!raw) return { error: "缺少图片路径。", code: "bad_request" };
  let abs = raw;
  if (abs.startsWith("~/")) abs = path.join(os.homedir(), abs.slice(2));
  if (!path.isAbsolute(abs)) return { error: "图片路径必须是绝对路径（可用 ~ 开头）：" + raw, code: "bad_request" };
  abs = path.resolve(abs);
  let st;
  try { st = fs.statSync(abs); } catch { return { error: "找不到图片文件：" + abs, code: "not_found" }; }
  if (!st.isFile()) return { error: "不是文件：" + abs, code: "bad_request" };
  const mime = MEDIA_MIME[path.extname(abs).toLowerCase()] || "";
  if (!mime.startsWith("image/")) return { error: "不是图片文件（只支持 png / jpg / webp / gif / bmp / svg / avif）：" + abs, code: "bad_request" };
  if (st.size > IMAGE_READ_LIMIT) return { error: "图片太大（" + Math.round(st.size / 1024 / 1024) + " MB），超过 40MB 上限，请先压缩或用截图工具裁小。", code: "bad_request" };
  const b64 = fs.readFileSync(abs).toString("base64");
  return { path: abs, name: path.basename(abs), mime, bytes: st.size, src: "data:" + mime + ";base64," + b64 };
}

/* ── 文件读写 ── */

function readDocFile(p) {
  const abs = path.resolve(String(p || "").replace(/^~(?=\/|$)/, os.homedir()));
  let st;
  try { st = fs.statSync(abs); } catch { throw new GatewayError("not_found", "文件不存在：" + abs); }
  if (!st.isFile()) throw new GatewayError("bad_request", "不是文件：" + abs);
  if (st.size > MAX_FILE_BYTES) throw new GatewayError("bad_request", "文件太大（超过 30MB），无法打开。");
  return { path: abs, name: path.basename(abs), content: fs.readFileSync(abs, "utf8") };
}

function writeDocFile(p, content) {
  const abs = path.resolve(String(p || ""));
  try {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, String(content), "utf8");
  } catch (e) {
    throw new GatewayError("internal", "写入失败：" + ((e && e.message) || e));
  }
  return { path: abs, name: path.basename(abs) };
}

const EXPORT_FORMATS = {
  pdf: { ext: ".pdf", name: "PDF 文档" },
  html: { ext: ".html", name: "HTML 网页" },
  markdown: { ext: ".md", name: "Markdown 文本" },
  docx: { ext: ".docx", name: "Word 文档" },
  pptx: { ext: ".pptx", name: "PowerPoint 演示文稿" },
  xlsx: { ext: ".xlsx", name: "Excel 工作簿" },
};

/** 把导出用的 HTML 放进一个隐藏窗口，用 Chromium 打印成 PDF */
async function renderPdfFromHtml(html) {
  const tmp = path.join(os.tmpdir(), "ordo-export-" + process.pid + "-" + Date.now() + ".html");
  fs.writeFileSync(tmp, String(html || ""), "utf8");
  const win = new BrowserWindow({
    show: false,
    width: 900,
    height: 1200,
    webPreferences: { sandbox: true, javascript: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    await win.loadFile(tmp);
    // 导出 HTML 内嵌了运行时（水合内嵌图片/视频封面、HTML 交互组件），等它执行完再打印
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      let ready = false;
      try { ready = await win.webContents.executeJavaScript("window.__ORDO_READY === true", true); } catch {}
      if (ready) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    await new Promise((r) => setTimeout(r, 350));
    return await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      margins: { marginType: "none", top: 0, bottom: 0, left: 0, right: 0 },
    });
  } finally {
    try { win.destroy(); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function _expandHome(p) {
  return String(p || "").replace(/^~(?=\/|\\|$)/, os.homedir());
}

const STANDALONE_FORMATS = {
  ordo: { name: "ORDO 独立文档" },
  app: { name: "macOS 独立应用" },
  exe: { name: "Windows 独立应用" },
};

/** 导出 .ordo / macOS 独立应用 / Windows 独立应用（模板在 viewers/，导出时把当前文档塞进包） */
async function exportStandaloneDoc(i, format, base) {
  const payload = i.payload || {};
  const docContent = String(payload.ordo || "");
  if (!docContent) throw new GatewayError("bad_request", "缺少文档内容（payload.ordo）");
  const avail = standaloneAvailability(path.join(__dirname, "viewers"));
  const nativeApp = process.platform === "darwin" && avail.appNative;

  let defExt;
  if (format === "ordo") defExt = ".ordo";
  else if (format === "app") {
    if (!avail.app) throw new GatewayError("bad_request", "缺少 macOS 独立应用运行器模板（viewers/darwin-*）。请先构建模板或下载 GitHub Actions 产物。");
    defExt = nativeApp ? ".app" : ".app.zip";
  } else {
    if (!avail.exe) throw new GatewayError("bad_request", "缺少 Windows 独立应用运行器模板（viewers/win32-x64）。请先运行 npm run viewers 或下载 GitHub Actions 产物。");
    defExt = "-Windows.zip";
  }

  const explicitTarget = String(i.target || i.path || i.dir || "").trim();
  const silent = !!i.silent || !!explicitTarget || !!i.filename;
  let out;
  if (silent) {
    let dir = "";
    let file = "";
    if (explicitTarget) {
      let t = _expandHome(explicitTarget);
      if (!path.isAbsolute(t)) throw new GatewayError("bad_request", "导出路径必须是绝对路径（可用 ~ 开头）：" + explicitTarget);
      t = path.resolve(t);
      let st = null;
      try { st = fs.statSync(t); } catch {}
      const dirOnly = !!(i.dir && !i.target && !i.path);
      const looksDir = /[\\/]$/.test(explicitTarget) || !!(st && st.isDirectory()) || !!i.filename || dirOnly;
      if (looksDir) dir = t;
      else if (st && st.isFile()) {
        if (/\.(ordo|zip)$/i.test(t) || (format === "app" && /\.app$/i.test(t))) file = t;
        else dir = t;
      } else file = t;
    }
    if (i.filename) {
      const nm = String(i.filename).replace(/[\\/:*?"<>|]/g, " ").trim();
      if (!nm) throw new GatewayError("bad_request", "文件名无效");
      if (!dir) dir = i.sourcePath ? path.dirname(path.resolve(_expandHome(i.sourcePath))) : (i.dir ? path.resolve(_expandHome(i.dir)) : app.getPath("desktop"));
      file = path.join(dir, nm);
    }
    if (!file) {
      if (!dir) dir = i.sourcePath ? path.dirname(path.resolve(_expandHome(i.sourcePath))) : app.getPath("desktop");
      file = path.join(dir, base + defExt);
    }
    if (format === "ordo") {
      if (!/\.ordo$/i.test(file)) file += ".ordo";
    } else if (format === "app") {
      if (!/\.(app|zip)$/i.test(file)) file += nativeApp ? ".app" : ".app.zip";
    } else {
      if (/\.exe$/i.test(file)) file = file.replace(/\.exe$/i, "") + "-Windows.zip";
      else if (!/\.zip$/i.test(file)) file += "-Windows.zip";
    }
    out = file;
    try { fs.mkdirSync(path.dirname(out), { recursive: true }); }
    catch (e) { throw new GatewayError("internal", "创建导出目录失败：" + ((e && e.message) || e)); }
  } else {
    const defaultPath = path.join(app.getPath("documents"), base + defExt);
    const extFilter = format === "ordo" ? "ordo" : (format === "app" && nativeApp ? "app" : "zip");
    const r = await dialog.showSaveDialog(mainWindow, {
      title: "导出为 " + STANDALONE_FORMATS[format].name,
      defaultPath,
      filters: [{ name: STANDALONE_FORMATS[format].name, extensions: [extFilter] }],
    });
    if (r.canceled || !r.filePath) return null;
    out = r.filePath;
    if (format === "ordo") { if (!/\.ordo$/i.test(out)) out += ".ordo"; }
    else if (format === "app") { if (!/\.(app|zip)$/i.test(out)) out += nativeApp ? ".app" : ".app.zip"; }
    else { if (/\.exe$/i.test(out)) out = out.replace(/\.exe$/i, "") + "-Windows.zip"; else if (!/\.zip$/i.test(out)) out += "-Windows.zip"; }
  }

  if (format === "ordo") {
    fs.writeFileSync(out, docContent, "utf8");
    return { path: out, name: path.basename(out), dir: path.dirname(out), format };
  }
  const built = buildStandalone({
    kind: format,
    appRoot: __dirname,
    outPath: out,
    base,
    docContent,
    platform: process.platform,
    arch: process.arch,
  });
  return { path: built.path, name: built.name, dir: path.dirname(built.path), format };
}

async function exportDocument(input) {
  const i = input || {};
  const format = String(i.format || "");
  const payload = i.payload || {};
  const base = safeBase(i.defaultName || "未命名");
  if (format === "ordo" || format === "app" || format === "exe") return exportStandaloneDoc(i, format, base);
  const f = EXPORT_FORMATS[format];
  if (!f) throw new GatewayError("bad_request", "不支持的导出格式：" + format);

  // AI 直接导出 / 指定了目标路径：不弹保存对话框，直接写到磁盘
  const explicitTarget = String(i.target || i.path || i.dir || "").trim();
  const silent = !!i.silent || !!explicitTarget || !!i.filename;
  let out;
  if (silent) {
    let dir = "";
    let file = "";
    if (explicitTarget) {
      let t = _expandHome(explicitTarget);
      if (!path.isAbsolute(t)) throw new GatewayError("bad_request", "导出路径必须是绝对路径（可用 ~ 开头）：" + explicitTarget);
      t = path.resolve(t);
      let st = null;
      try { st = fs.statSync(t); } catch {}
      const dirOnly = !!(i.dir && !i.target && !i.path);
      const looksDir = /[\\/]$/.test(explicitTarget) || !!(st && st.isDirectory()) || !!i.filename || dirOnly;
      if (looksDir) {
        dir = t;
      } else if (st && st.isFile()) {
        // 目标是一个已存在的文件：只有当扩展名匹配时覆盖它，否则视为目录名（新建目录）以免误覆盖别的文件
        if (t.toLowerCase().endsWith(f.ext)) file = t;
        else dir = t;
      } else {
        // 不存在的路径：带扩展名 = 目标文件；不带扩展名 = 目标文件（补上格式扩展名）
        file = t;
      }
    }
    if (i.filename) {
      const nm = String(i.filename).replace(/[\\/:*?"<>|]/g, " ").trim();
      if (!nm) throw new GatewayError("bad_request", "文件名无效");
      if (!dir) {
        // 给了 filename 但没给目录：当前文档同目录，未保存则在桌面
        dir = i.sourcePath ? path.dirname(path.resolve(_expandHome(i.sourcePath))) : (i.dir ? path.resolve(_expandHome(i.dir)) : app.getPath("desktop"));
      }
      file = path.join(dir, nm.toLowerCase().endsWith(f.ext) ? nm : nm + f.ext);
    }
    if (!file) {
      if (!dir) {
        dir = i.sourcePath ? path.dirname(path.resolve(_expandHome(i.sourcePath))) : app.getPath("desktop");
      }
      file = path.join(dir, base + f.ext);
    }
    if (!file.toLowerCase().endsWith(f.ext)) file += f.ext;
    out = file;
    try { fs.mkdirSync(path.dirname(out), { recursive: true }); }
    catch (e) { throw new GatewayError("internal", "创建导出目录失败：" + ((e && e.message) || e)); }
  } else {
    const defaultPath = path.join(app.getPath("documents"), base + f.ext);
    const r = await dialog.showSaveDialog(mainWindow, {
      title: "导出为 " + f.name,
      defaultPath,
      filters: [{ name: f.name, extensions: [f.ext.slice(1)] }],
    });
    if (r.canceled || !r.filePath) return null;
    out = r.filePath;
    if (!out.toLowerCase().endsWith(f.ext)) out += f.ext;
  }

  const model = (payload && payload.model) || { pages: [] };
  if (format === "pdf") {
    const buf = await renderPdfFromHtml(buildHtml(model));
    fs.writeFileSync(out, buf);
  } else if (format === "html") {
    fs.writeFileSync(out, buildHtml(model), "utf8");
  } else if (format === "markdown") {
    fs.writeFileSync(out, buildMarkdown(model), "utf8");
  } else if (format === "docx") {
    fs.writeFileSync(out, buildDocx(model));
  } else if (format === "pptx") {
    fs.writeFileSync(out, buildPptx(model));
  } else if (format === "xlsx") {
    fs.writeFileSync(out, buildXlsx(model));
  }
  return { path: out, name: path.basename(out), dir: path.dirname(out), format };
}

function wrap(handler) {
  return async (event, ...args) => {
    try {
      return { ok: true, data: await handler(event, ...args) };
    } catch (e) {
      const err = e instanceof GatewayError ? e.toJSON() : { code: "internal", message: String((e && e.message) || e), status: 0 };
      return { ok: false, error: err };
    }
  };
}

/* ═══════════════ IPC ═══════════════ */

function registerIpc() {
  ipcMain.handle("ordo:app:info", wrap(async () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
    encrypted: true,
    encryptedScheme: "local-aes-256-gcm",
    userData: app.getPath("userData"),
  })));

  ipcMain.handle("ordo:conn:list", wrap(async () => store.list()));

  ipcMain.handle("ordo:conn:save", wrap(async (_e, input) => {
    const saved = store.save(input || {});
    return { connection: saved, list: store.list() };
  }));

  ipcMain.handle("ordo:conn:remove", wrap(async (_e, id) => {
    store.remove(String(id || ""));
    return store.list();
  }));

  ipcMain.handle("ordo:conn:activate", wrap(async (_e, id) => {
    store.activate(String(id || ""));
    return store.list();
  }));

  ipcMain.handle("ordo:conn:test", wrap(async (_e, input) => {
    const conn = resolveRuntimeConnection(input || {});
    validateBaseUrl(conn.protocol, conn.baseUrl);
    const r = await probe(conn);
    return { ...r, endpoint: endpoints(conn.protocol, conn.baseUrl) };
  }));

  ipcMain.handle("ordo:conn:models", wrap(async (_e, input) => {
    const conn = resolveRuntimeConnection(input || {});
    validateBaseUrl(conn.protocol, conn.baseUrl);
    const models = await listModels(conn);
    return { models, endpoint: endpoints(conn.protocol, conn.baseUrl) };
  }));

  ipcMain.handle("ordo:chat:start", async (event, payload) => {
    const sender = event.sender;
    const requestId = String((payload && payload.requestId) || "");
    if (!requestId) return { ok: false, error: { code: "bad_request", message: "缺少 requestId。" } };
    if (running.has(requestId)) return { ok: false, error: { code: "bad_request", message: "重复的 requestId。" } };

    const emit = (ev) => {
      if (!sender.isDestroyed()) sender.send("ordo:chat:event", { requestId, event: ev });
    };

    let conn;
    try {
      conn = payload.connectionId ? store.getInternal(payload.connectionId) : store.activeInternal();
      if (!conn) throw new GatewayError("no_connection", "还没有可用的模型连接。点右上角「未连接」，填写 API 地址、API Key 和模型。");
      if (!conn.model) throw new GatewayError("bad_request", "当前连接没有填写模型名。");
    } catch (e) {
      const err = e instanceof GatewayError ? e.toJSON() : { code: "internal", message: String((e && e.message) || e) };
      return { ok: false, error: err };
    }

    const ctrl = new AbortController();
    running.set(requestId, ctrl);
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const tools = Array.isArray(payload.tools) ? payload.tools : [];

    // 异步跑，不阻塞 invoke 返回
    (async () => {
      try {
        const result = await chatStream(conn, messages, {
          tools,
          signal: ctrl.signal,
          onEvent: (ev) => { if (!ctrl.signal.aborted) emit(ev); },
        });
        if (ctrl.signal.aborted) {
          emit({ type: "error", error: { code: "aborted", message: "已停止。" } });
          return;
        }
        emit({
          type: "done",
          text: result.text,
          reasoning: result.reasoning,
          toolCalls: result.toolCalls,
          finishReason: result.finishReason,
          usage: result.usage,
        });
      } catch (e) {
        if (ctrl.signal.aborted) {
          emit({ type: "error", error: { code: "aborted", message: "已停止。" } });
          return;
        }
        const err = e instanceof GatewayError ? e.toJSON() : { code: "internal", message: String((e && e.message) || e) };
        emit({ type: "error", error: err });
      } finally {
        running.delete(requestId);
      }
    })();

    return { ok: true, data: { requestId } };
  });

  ipcMain.handle("ordo:chat:abort", async (_e, requestId) => {
    const rid = String(requestId || "");
    const ctrl = running.get(rid);
    if (ctrl) ctrl.abort();
    // 同时中止这条请求正在执行的命令（sys_shell 的取消键就是 requestId）
    const killed = cancelShell(rid);
    if (rid) {
      abortedChats.add(rid);
      if (abortedChats.size > 100) { const first = abortedChats.values().next().value; abortedChats.delete(first); }
    }
    return { ok: true, data: { aborted: !!ctrl, killedShell: killed } };
  });

  ipcMain.handle("ordo:shell:open-external", async (_e, url) => {
    try {
      const u = new URL(String(url || ""));
      if (u.protocol === "https:" || u.protocol === "http:") await shell.openExternal(u.toString());
    } catch {}
    return { ok: true };
  });

  ipcMain.handle("ordo:sys:shell", wrap(async (_e, input) => runShell(input || {})));
  ipcMain.handle("ordo:sys:open", wrap(async (_e, target) => openTarget(String(target || ""))));
  ipcMain.handle("ordo:sys:readImage", wrap(async (_e, p) => {
    const r = resolveImageFile(p);
    if (r.error) throw new GatewayError(r.code || "not_found", r.error);
    return r;
  }));

  /* ── 文件管理 ── */
  ipcMain.handle("ordo:file:open", wrap(async () => {
    const r = await dialog.showOpenDialog(mainWindow, {
      title: "打开 ORDO 文档",
      properties: ["openFile"],
      filters: [{ name: "ORDO 文档", extensions: ["ordo"] }, { name: "所有文件", extensions: ["*"] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    const d = readDocFile(r.filePaths[0]);
    addRecent(d.path);
    return d;
  }));

  ipcMain.handle("ordo:file:read", wrap(async (_e, p) => {
    const d = readDocFile(p);
    addRecent(d.path);
    return d;
  }));

  ipcMain.handle("ordo:file:save", wrap(async (_e, input) => {
    const p = input && input.path;
    if (!p) throw new GatewayError("bad_request", "缺少保存路径。");
    const r = writeDocFile(p, (input && input.content) || "");
    addRecent(r.path);
    return r;
  }));

  ipcMain.handle("ordo:file:saveAs", wrap(async (_e, input) => {
    const name = ensureExt((input && input.defaultName) || "未命名.ordo", ".ordo");
    const r = await dialog.showSaveDialog(mainWindow, {
      title: "保存 ORDO 文档",
      defaultPath: path.join(app.getPath("documents"), name),
      filters: [{ name: "ORDO 文档", extensions: ["ordo"] }],
    });
    if (r.canceled || !r.filePath) return null;
    const out = /\.ordo$/i.test(r.filePath) ? r.filePath : r.filePath + ".ordo";
    const res = writeDocFile(out, (input && input.content) || "");
    addRecent(res.path);
    return res;
  }));

  ipcMain.handle("ordo:file:export", wrap(async (_e, input) => exportDocument(input || {})));

  ipcMain.handle("ordo:file:setDoc", wrap(async (_e, input) => {
    const i = input || {};
    if (mainWindow) {
      if (process.platform === "darwin") mainWindow.setRepresentedFilename(i.path || "");
      mainWindow.setDocumentEdited(!!i.dirty);
      if (i.title) mainWindow.setTitle(String(i.title));
    }
    return { ok: true };
  }));

  ipcMain.handle("ordo:file:recents", wrap(async () => recents.filter((p) => { try { return fs.existsSync(p); } catch { return false; } }).map((p) => ({ path: p, name: path.basename(p) }))));
  ipcMain.handle("ordo:file:removeRecent", wrap(async (_e, p) => { removeRecent(String(p || "")); return recents.length; }));
  ipcMain.handle("ordo:file:clearRecents", wrap(async () => { recents = []; saveRecents(); buildMenu(); return true; }));

  /* 给离线/无对话框场景（测试、命令行）用的纯数据转换：序列化 / 解析 .ordo */
  ipcMain.handle("ordo:file:serialize", wrap(async (_e, doc) => serializeDoc(doc || {})));
  ipcMain.handle("ordo:file:parse", wrap(async (_e, text) => parseDoc(String(text || ""))));

  /* 每个文档一份对话：按 key（文件绝对路径或 "untitled"）读写，独立于 .ordo 文件 */
  ipcMain.handle("ordo:file:chatLoad", wrap(async (_e, key) => readChat(String(key || "untitled"))));
  ipcMain.handle("ordo:file:chatSave", wrap(async (_e, input) => writeChat((input && input.key) || "untitled", input && input.history, input && input.id)));
  ipcMain.handle("ordo:file:chatList", wrap(async (_e, key) => chatList(String(key || "untitled"))));
  ipcMain.handle("ordo:file:chatNew", wrap(async (_e, key) => chatNew(String(key || "untitled"))));
  ipcMain.handle("ordo:file:chatSwitch", wrap(async (_e, input) => chatSwitch((input && input.key) || "untitled", input && input.id)));
  ipcMain.handle("ordo:file:chatReset", wrap(async (_e, key) => chatReset(String(key || "untitled"))));
  ipcMain.handle("ordo:file:chatMove", wrap(async (_e, input) => chatMove(input && input.from, input && input.to, !!(input && input.clearFrom))));

  /* 媒体解析：本地视频/图片/音频 → 可播放 URL（小文件内嵌为 data URL） */
  ipcMain.handle("ordo:file:mediaSrc", wrap(async (_e, p) => {
    const r = resolveMedia(p);
    if (r.error) throw new GatewayError("not_found", r.error);
    return r;
  }));

  /* 读取本机文本文件（HTML 交互组件 ordo_insert_html_page 用）：UTF-8，最大 2MB */
  ipcMain.handle("ordo:file:readText", wrap(async (_e, p) => {
    const raw = String(p || "").trim();
    if (!raw) throw new GatewayError("bad_request", "缺少文件路径");
    let full = raw;
    if (full.startsWith("~")) full = path.join(os.homedir(), full.slice(1));
    if (!path.isAbsolute(full)) throw new GatewayError("bad_request", "需要绝对路径：" + raw);
    let st;
    try { st = fs.statSync(full); } catch { throw new GatewayError("not_found", "文件不存在：" + raw); }
    if (!st.isFile()) throw new GatewayError("bad_request", "不是文件：" + raw);
    if (st.size > 2 * 1024 * 1024) throw new GatewayError("bad_request", "文件超过 2MB（" + Math.round(st.size / 1024) + "KB），太大，不适合作为交互组件内嵌。");
    const html = fs.readFileSync(full, "utf8");
    return { path: full, name: path.basename(full), bytes: st.size, html };
  }));
}

/* ═══════════════ 电脑控制：命令行走本机 shell ═══════════════ */

const SHELL_DENY = [
  { re: /\brm\s+(-[a-zA-Z]*\s+)*\/(\s|$)/, why: "rm 指向系统根目录 /" },
  { re: /\b(mkfs|newfs)\b/, why: "格式化文件系统" },
  { re: /\bdiskutil\s+(eraseDisk|eraseVolume|partitionDisk|zeroDisk|randomDisk|reformat)\b/i, why: "抹掉磁盘" },
  { re: /\bdd\b[^\n]*\bof=\/dev\/(disk|rdisk)/, why: "直接写裸磁盘设备" },
  { re: /\b(shutdown|reboot|halt)\b/, why: "关机 / 重启" },
  { re: />\s*\/dev\/(disk|rdisk)/, why: "重定向写入裸磁盘设备" },
  { re: /:\(\)\s*\{\s*:\|\s*:\s*&\s*\}\s*;?\s*:/, why: "fork 炸弹" },
];

function trunc(s, n) {
  s = String(s || "");
  return s.length > n ? s.slice(0, n) + "\n…（已截断，共 " + s.length + " 字符）" : s;
}

/* 跨平台 shell：macOS zsh / Linux bash / Windows cmd.exe */
function shellSpec(command) {
  if (process.platform === "win32") {
    return { bin: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
  }
  if (process.platform === "darwin") {
    return { bin: fs.existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash", args: ["-lc", command] };
  }
  const sh = fs.existsSync("/bin/bash") ? "/bin/bash" : (process.env.SHELL || "/bin/sh");
  return { bin: sh, args: ["-lc", command] };
}

const activeShells = new Map(); // cancelId(chat requestId) -> child

function killChildTree(child) {
  if (!child || child.exitCode != null) return false;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGKILL");
    }
    return true;
  } catch { return false; }
}

function cancelShell(cancelId) {
  const child = activeShells.get(String(cancelId || ""));
  if (!child) return false;
  activeShells.delete(String(cancelId));
  return killChildTree(child);
}

function runShell(input) {
  const command = String(input.command || "").trim();
  if (!command) throw new GatewayError("bad_request", "command 不能为空。");
  for (const d of SHELL_DENY) {
    if (d.re.test(command)) {
      throw new GatewayError("blocked", "这条命令被安全规则拦下了（" + d.why + "）。如果确实需要，请用户自己在终端里手动执行。");
    }
  }
  let cwd = input.cwd ? String(input.cwd).replace(/^~(?=\/|$)/, os.homedir()) : os.homedir();
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new GatewayError("bad_request", "工作目录不存在：" + cwd);
  }
  const limit = Math.min(Math.max(Number(input.timeoutMs) || 60000, 1000), 300000);
  const cancelId = input.cancelId != null ? String(input.cancelId) : "";
  const t0 = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      const spec = shellSpec(command);
      child = spawn(spec.bin, spec.args, {
        cwd,
        env: { ...process.env, TERM: "dumb", ORDO_AGENT: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      return resolve({ exitCode: -1, stdout: "", stderr: String((e && e.message) || e), timedOut: false, aborted: false, cwd, durationMs: 0 });
    }
    if (cancelId) activeShells.set(cancelId, child);
    let out = "", err = "", timedOut = false, aborted = false;
    const cap = 400000;
    child.stdout.on("data", (d) => { if (out.length < cap) out += d.toString("utf8"); });
    child.stderr.on("data", (d) => { if (err.length < cap) err += d.toString("utf8"); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { killChildTree(child); } catch {}
    }, limit);
    const cleanup = () => {
      clearTimeout(timer);
      if (cancelId && activeShells.get(cancelId) === child) activeShells.delete(cancelId);
    };
    child.on("error", (e) => {
      cleanup();
      resolve({ exitCode: -1, stdout: "", stderr: String((e && e.message) || e), timedOut: false, aborted, cwd, durationMs: Date.now() - t0 });
    });
    child.on("close", (code) => {
      cleanup();
      resolve({
        exitCode: code == null ? -1 : code,
        stdout: trunc(out, 12000),
        stderr: trunc(err, 6000),
        timedOut,
        aborted,
        cwd,
        durationMs: Date.now() - t0,
      });
    });
    if (cancelId && abortedChats.has(cancelId)) {
      // 暂停点击与命令启动几乎同时发生：立即杀掉，避免「点了暂停还在跑」
      aborted = true;
      try { killChildTree(child); } catch {}
    }
  });
}

async function openTarget(target) {
  const t = target.trim();
  if (!t) throw new GatewayError("bad_request", "target 不能为空。");
  if (/^https?:\/\//i.test(t)) {
    await shell.openExternal(t);
    return { opened: t, via: "browser" };
  }
  const p = t.replace(/^~(?=\/|$)/, os.homedir());
  if (!fs.existsSync(p)) throw new GatewayError("not_found", "路径不存在：" + p);
  const err = await shell.openPath(p);
  if (err) throw new GatewayError("internal", "打不开：" + err);
  return { opened: p, via: "system" };
}

/* ═══════════════ 窗口与菜单 ═══════════════ */

function createWindow() {
  const isMac = process.platform === "darwin";
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1040,
    minHeight: 660,
    backgroundColor: "#F5F4F1",
    title: "ORDO",
    show: false,
    ...(isMac ? { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 16 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
    },
  });

  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  rendererReady = false;
  mainWindow.webContents.on("did-finish-load", () => {
    rendererReady = true;
    if (pendingOpen) { sendRenderer("ordo:open-path", pendingOpen); pendingOpen = null; }
  });
  // 关闭前让渲染进程有机会提示未保存（渲染进程通过 beforeunload 无法阻塞原生关闭，所以用 close 事件询问）
  mainWindow.on("close", (e) => {
    if (mainWindow && mainWindow._ordoForceClose) return;
    if (!mainWindow || mainWindow.webContents.isDestroyed()) return;
    e.preventDefault();
    const win = mainWindow;
    let settled = false;
    const onReply = (_ev, canClose) => {
      if (settled) return;
      settled = true;
      ipcMain.removeListener("ordo:close-reply", onReply);
      if (canClose) { win._ordoForceClose = true; win.close(); }
    };
    ipcMain.on("ordo:close-reply", onReply);
    sendRenderer("ordo:close-ask", null);
    // 渲染进程没回应（卡死 / 尚未加载完）时不阻塞关闭
    setTimeout(() => { if (!settled) { settled = true; ipcMain.removeListener("ordo:close-reply", onReply); win._ordoForceClose = true; try { win.close(); } catch {} } }, 1500);
  });

  // 外部链接一律交给系统浏览器，不在应用里开新窗口
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const u = new URL(url);
      if (u.protocol === "https:" || u.protocol === "http:") shell.openExternal(u.toString());
    } catch {}
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith("file://")) e.preventDefault();
  });

  mainWindow.on("closed", () => { mainWindow = null; rendererReady = false; });
}

function buildMenu() {
  const isMac = process.platform === "darwin";
  const cmd = (c) => () => sendRenderer("ordo:menu", c);
  const avail = standaloneAvailability(path.join(__dirname, "viewers"));
  const recentItems = recents.filter((p) => { try { return fs.existsSync(p); } catch { return false; } }).slice(0, 8)
    .map((p) => ({ label: path.basename(p), click: () => sendRenderer("ordo:open-path", p) }));

  const appMenu = {
    label: "ORDO",
    submenu: [
      { role: "about", label: "关于 ORDO" },
      { type: "separator" },
      { label: "模型连接设置…", accelerator: "CmdOrCtrl+,", click: cmd("connection") },
      { type: "separator" },
      { role: "services", label: "服务" },
      { type: "separator" },
      { role: "hide", label: "隐藏 ORDO" },
      { role: "hideOthers", label: "隐藏其他" },
      { role: "unhide", label: "全部显示" },
      { type: "separator" },
      { role: "quit", label: "退出 ORDO" },
    ],
  };

  const fileMenu = {
    label: "文件",
    submenu: [
      { label: "新建文档", accelerator: "CmdOrCtrl+N", click: cmd("new") },
      { label: "打开…", accelerator: "CmdOrCtrl+O", click: cmd("open") },
      {
        label: "打开最近",
        submenu: recentItems.length
          ? [...recentItems, { type: "separator" }, { label: "清除菜单", click: () => { recents = []; saveRecents(); buildMenu(); } }]
          : [{ label: "（暂无）", enabled: false }],
      },
      { type: "separator" },
      { label: "保存", accelerator: "CmdOrCtrl+S", click: cmd("save") },
      { label: "另存为…", accelerator: "CmdOrCtrl+Shift+S", click: cmd("save-as") },
      { type: "separator" },
      {
        label: "导出",
        submenu: [
          { label: "ORDO 文档（.ordo）…", click: cmd("export:ordo") },
          { label: avail.app ? (process.platform === "darwin" && avail.appNative ? "macOS 独立应用（.app）…" : "macOS 独立应用（.app.zip）…") : "macOS 独立应用（缺少运行器模板）", enabled: !!avail.app, click: cmd("export:app") },
          { label: avail.exe ? "Windows 独立应用（.exe 压缩包）…" : "Windows 独立应用（缺少运行器模板）", enabled: !!avail.exe, click: cmd("export:exe") },
          { type: "separator" },
          { label: "PDF 文档（.pdf）…", click: cmd("export:pdf") },
          { label: "Word 文档（.docx）…", click: cmd("export:docx") },
          { label: "PowerPoint 演示文稿（.pptx）…", click: cmd("export:pptx") },
          { label: "Excel 工作簿（.xlsx）…", click: cmd("export:xlsx") },
          { type: "separator" },
          { label: "HTML 网页（.html）…", click: cmd("export:html") },
          { label: "Markdown（.md）…", click: cmd("export:markdown") },
        ],
      },
      { type: "separator" },
      isMac ? { role: "close", label: "关闭窗口" } : { role: "quit", label: "退出" },
    ],
  };

  const editMenu = {
    label: "编辑",
    submenu: [
      { label: "新建页", accelerator: "CmdOrCtrl+Shift+N", click: cmd("add-page") },
      { type: "separator" },
      { role: "undo", label: "撤销" },
      { role: "redo", label: "重做" },
      { type: "separator" },
      { role: "cut", label: "剪切" },
      { role: "copy", label: "复制" },
      { role: "paste", label: "粘贴" },
      { role: "pasteAndMatchStyle", label: "粘贴并匹配样式" },
      { role: "delete", label: "删除" },
      { role: "selectAll", label: "全选" },
    ],
  };

  const viewMenu = {
    label: "视图",
    submenu: [
      { label: "切换 运行 / 编辑模式", accelerator: "CmdOrCtrl+Enter", click: cmd("toggle-mode") },
      { type: "separator" },
      { label: "放大", accelerator: "CmdOrCtrl+=", click: cmd("zoom-in") },
      { label: "缩小", accelerator: "CmdOrCtrl+-", click: cmd("zoom-out") },
      { label: "适应窗口（重置缩放）", accelerator: "CmdOrCtrl+0", click: cmd("zoom-reset") },
      { type: "separator" },
      { label: "显示 / 隐藏页栏", accelerator: "CmdOrCtrl+\\", click: cmd("toggle-rail") },
      { label: "显示 / 隐藏 AI 面板", accelerator: "Alt+CmdOrCtrl+H", click: cmd("toggle-panel") },
      { type: "separator" },
      { role: "togglefullscreen", label: "全屏" },
      { type: "separator" },
      { role: "toggleDevTools", label: "开发者工具" },
    ],
  };

  const windowMenu = {
    label: "窗口",
    submenu: [
      { role: "minimize", label: "最小化" },
      { role: "zoom", label: "缩放" },
      ...(isMac ? [{ type: "separator" }, { role: "front", label: "前置全部窗口" }] : [{ role: "close", label: "关闭" }]),
    ],
  };

  const helpMenu = {
    role: "help",
    label: "帮助",
    submenu: [
      { label: "ORDO 使用说明", click: () => { shell.openPath(path.join(__dirname, "README.md")); } },
      { label: "查看项目文件夹", click: () => { shell.openPath(__dirname); } },
    ],
  };

  const template = [...(isMac ? [appMenu] : []), fileMenu, editMenu, viewMenu, windowMenu, helpMenu];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ═══════════════ 生命周期 ═══════════════ */

/* 双击 .ordo / 拖到 Dock 图标：macOS 在应用就绪前后都会发 open-file，必须先注册 */
app.on("open-file", (event, filePath) => {
  event.preventDefault();
  if (/\.ordo$/i.test(filePath || "")) queueOpen(path.resolve(filePath));
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    focusMain();
    const f = extractFileArg(argv);
    if (f) queueOpen(f);
  });

  app.whenReady().then(() => {
    nativeTheme.themeSource = "light";
    store = createStore();
    loadRecents();
    registerIpc();
    buildMenu();
    createWindow();

    // 通过命令行参数传入 .ordo（如 `electron . report.ordo` 或 `open -a ORDO report.ordo`）
    const startup = extractFileArg(process.argv.slice(1));
    if (startup) queueOpen(startup);

    if (process.env.ORDO_SMOKE === "1") {
      require("./test/electron-smoke").run({ app, getWindow: () => mainWindow, store });
    }

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}