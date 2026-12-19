"use strict";

/**
 * ORDO Viewer —— 极简只读运行器（随「导出独立应用」打包进 .app / .exe）
 * 只做一件事：读取 resources/doc.ordo，用与 ORDO 编辑模式完全相同的渲染器进入运行模式放映。
 * 没有编辑、没有 AI、没有文件写入。
 */

const { app, BrowserWindow, ipcMain, Menu, shell } = require("electron");
const path = require("path");
const fs = require("fs");

const DOC_NAME = "doc.ordo";
const DOC_PATH = path.join(process.resourcesPath || __dirname, DOC_NAME);

function readDoc() {
  try {
    return { ok: true, content: fs.readFileSync(DOC_PATH, "utf8") };
  } catch (e) {
    return { ok: false, content: "", error: String((e && e.message) || e) };
  }
}

function docTitle(text) {
  try {
    const o = JSON.parse(text);
    return String((o && o.title) || "未命名").slice(0, 80) || "未命名";
  } catch {
    return "未命名";
  }
}

ipcMain.on("ordo:viewer:doc", (event) => {
  const r = readDoc();
  const title = docTitle(r.content);
  event.returnValue = {
    ok: r.ok,
    error: r.error || "",
    content: r.content || "",
    path: DOC_PATH,
    name: title + ".ordo",
    title,
  };
});

ipcMain.handle("ordo:viewer:open-external", (_e, url) => {
  try {
    const u = new URL(String(url || ""));
    if (u.protocol === "https:" || u.protocol === "http:") return shell.openExternal(u.toString()).then(() => true);
  } catch {}
  return false;
});

let mainWindow = null;

function createWindow() {
  const r = readDoc();
  const title = docTitle(r.content);
  const isMac = process.platform === "darwin";
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 640,
    minHeight: 460,
    backgroundColor: "#EFEEEA",
    title: title + " — ORDO",
    show: false,
    autoHideMenuBar: true,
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
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));

  mainWindow.webContents.on("did-finish-load", () => {
    mainWindow.webContents.send("ordo:open-path", DOC_PATH);
  });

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
  mainWindow.on("closed", () => { mainWindow = null; });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    if (process.platform === "darwin") {
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        {
          label: "ORDO Viewer",
          submenu: [
            { role: "about", label: "关于 ORDO Viewer" },
            { type: "separator" },
            { role: "hide", label: "隐藏" },
            { role: "hideOthers", label: "隐藏其他" },
            { type: "separator" },
            { role: "quit", label: "退出" },
          ],
        },
        { label: "视图", submenu: [{ role: "togglefullscreen", label: "系统全屏" }] },
        { label: "窗口", submenu: [{ role: "minimize", label: "最小化" }, { role: "close", label: "关闭" }] },
      ]));
    } else {
      Menu.setApplicationMenu(null);
    }
    createWindow();
    app.on("activate", () => { if (!mainWindow) createWindow(); });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}