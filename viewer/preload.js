"use strict";

/**
 * ORDO Viewer preload：给渲染器一个只读版 window.ordo。
 * 和编辑器版 preload.js 保持同一套接口形状，只是所有写操作都被拒绝，
 * file.read 永远返回内嵌的 doc.ordo。
 */

const { contextBridge, ipcRenderer } = require("electron");

let snap = { ok: false, content: "", path: "doc.ordo", name: "文档.ordo", title: "文档" };
try {
  snap = ipcRenderer.sendSync("ordo:viewer:doc") || snap;
} catch (e) {
  snap = { ok: false, content: "", path: "doc.ordo", name: "文档.ordo", title: "文档", error: String(e) };
}

const DOC = { path: snap.path || "doc.ordo", name: snap.name || "文档.ordo", content: snap.content || "" };
const READONLY = { ok: false, error: { code: "readonly", message: "这是只读的 ORDO 独立应用，不能修改或导出。", status: 0 } };
const ok = (data) => Promise.resolve({ ok: true, data });
const ro = () => Promise.resolve(Object.assign({ ok: false }, READONLY));

contextBridge.exposeInMainWorld("ordo", {
  platform: process.platform,
  viewer: true,
  connection: {
    list: () => ok({ connections: [], activeId: null }),
    save: ro,
    remove: ro,
    activate: ro,
    test: ro,
    models: ro,
  },
  chat: {
    start: ro,
    abort: () => ok(true),
    onEvent: () => () => {},
  },
  app: {
    info: () => ok({ version: "viewer", platform: process.platform, viewer: true, encrypted: false }),
    openExternal: (url) => {
      try { ipcRenderer.invoke("ordo:viewer:open-external", String(url || "")); } catch {}
      return ok(true);
    },
  },
  sys: {
    shell: ro,
    open: ro,
    readImage: ro,
  },
  file: {
    open: () => Promise.resolve(null),
    read: () => Promise.resolve({ ok: true, data: DOC }),
    save: ro,
    saveAs: ro,
    exportAs: ro,
    setDoc: () => ok(true),
    recents: () => ok([]),
    removeRecent: () => ok(0),
    clearRecents: () => ok(true),
    serialize: () => ok(""),
    parse: (text) => {
      try { return ok(JSON.parse(String(text || ""))); }
      catch (e) { return Promise.resolve({ ok: false, error: { message: String((e && e.message) || e) } }); }
    },
    chatLoad: () => ok({ history: [] }),
    chatSave: () => ok(true),
    chatList: () => ok({ conversations: [], activeId: null }),
    chatNew: () => ok(null),
    chatSwitch: () => ok(null),
    chatReset: () => ok(true),
    chatMove: () => ok(null),
    mediaSrc: ro,
    readText: ro,
    onMenu: (fn) => { ipcRenderer.on("ordo:menu", (_e, cmd) => { try { fn(cmd); } catch {} }); },
    onOpenPath: (fn) => { ipcRenderer.on("ordo:open-path", (_e, p) => { try { fn(p || DOC.path); } catch {} }); },
    onCloseAsk: () => {},
    replyClose: () => { try { ipcRenderer.send("ordo:close-reply", true); } catch {} },
  },
});