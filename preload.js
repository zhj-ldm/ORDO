"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const chatListeners = new Set();
ipcRenderer.on("ordo:chat:event", (_event, payload) => {
  for (const fn of chatListeners) {
    try { fn(payload); } catch (e) { console.error("[ordo] chat listener error", e); }
  }
});

function subscribe(channel, fn) {
  const wrapped = (_event, payload) => {
    try { fn(payload); } catch (e) { console.error("[ordo] listener error", channel, e); }
  };
  ipcRenderer.on(channel, wrapped);
  return () => ipcRenderer.removeListener(channel, wrapped);
}

contextBridge.exposeInMainWorld("ordo", {
  platform: process.platform,
  connection: {
    list: () => ipcRenderer.invoke("ordo:conn:list"),
    save: (connection) => ipcRenderer.invoke("ordo:conn:save", connection),
    remove: (id) => ipcRenderer.invoke("ordo:conn:remove", id),
    activate: (id) => ipcRenderer.invoke("ordo:conn:activate", id),
    test: (connection) => ipcRenderer.invoke("ordo:conn:test", connection),
    models: (connection) => ipcRenderer.invoke("ordo:conn:models", connection),
  },
  chat: {
    start: (payload) => ipcRenderer.invoke("ordo:chat:start", payload),
    abort: (requestId) => ipcRenderer.invoke("ordo:chat:abort", requestId),
    onEvent: (fn) => {
      chatListeners.add(fn);
      return () => chatListeners.delete(fn);
    },
  },
  app: {
    info: () => ipcRenderer.invoke("ordo:app:info"),
    openExternal: (url) => ipcRenderer.invoke("ordo:shell:open-external", url),
  },
  sys: {
    shell: (payload) => ipcRenderer.invoke("ordo:sys:shell", payload),
    open: (target) => ipcRenderer.invoke("ordo:sys:open", target),
    readImage: (p) => ipcRenderer.invoke("ordo:sys:readImage", p),
  },
  file: {
    open: () => ipcRenderer.invoke("ordo:file:open"),
    read: (p) => ipcRenderer.invoke("ordo:file:read", p),
    save: (path, content) => ipcRenderer.invoke("ordo:file:save", { path, content }),
    saveAs: (defaultName, content) => ipcRenderer.invoke("ordo:file:saveAs", { defaultName, content }),
    exportAs: (payload) => ipcRenderer.invoke("ordo:file:export", payload),
    setDoc: (state) => ipcRenderer.invoke("ordo:file:setDoc", state),
    recents: () => ipcRenderer.invoke("ordo:file:recents"),
    removeRecent: (p) => ipcRenderer.invoke("ordo:file:removeRecent", p),
    clearRecents: () => ipcRenderer.invoke("ordo:file:clearRecents"),
    serialize: (doc) => ipcRenderer.invoke("ordo:file:serialize", doc),
    parse: (text) => ipcRenderer.invoke("ordo:file:parse", text),
    chatLoad: (key) => ipcRenderer.invoke("ordo:file:chatLoad", key),
    chatSave: (key, history, id) => ipcRenderer.invoke("ordo:file:chatSave", { key, history, id }),
    chatList: (key) => ipcRenderer.invoke("ordo:file:chatList", key),
    chatNew: (key) => ipcRenderer.invoke("ordo:file:chatNew", key),
    chatSwitch: (key, id) => ipcRenderer.invoke("ordo:file:chatSwitch", { key, id }),
    chatReset: (key) => ipcRenderer.invoke("ordo:file:chatReset", key),
    chatMove: (from, to, clearFrom) => ipcRenderer.invoke("ordo:file:chatMove", { from, to, clearFrom }),
    mediaSrc: (p) => ipcRenderer.invoke("ordo:file:mediaSrc", p),
    readText: (p) => ipcRenderer.invoke("ordo:file:readText", p),
    onMenu: (fn) => subscribe("ordo:menu", fn),
    onOpenPath: (fn) => subscribe("ordo:open-path", fn),
    onCloseAsk: (fn) => subscribe("ordo:close-ask", fn),
    replyClose: (canClose) => ipcRenderer.send("ordo:close-reply", !!canClose),
  },
});