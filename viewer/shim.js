(function () {
  "use strict";
  // ORDO 轻量运行器的 window.ordo 垫片：与 viewer/preload.js 接口一致，只读。
  // macOS：由原生 WKWebView 注入，文档通过 webkit.messageHandlers.ordo 传输。
  // Windows：内联进 index.html，用 Edge/Chrome 的 --app 模式打开，file:// + --allow-file-access-from-files 读取 ../doc.ordo。
  var state = { doc: null, waiters: null, resolve: null, openCb: null, menuCb: null };
  var PLATFORM = "__ORDO_PLATFORM__";
  var ok = function (d) { return Promise.resolve({ ok: true, data: d }); };
  var ro = function () { return Promise.resolve({ ok: false, error: { code: "readonly", message: "这是只读的 ORDO 独立应用，不能修改或导出。", status: 0 } }); };
  var send = function (msg) {
    try { window.webkit.messageHandlers.ordo.postMessage(msg); return true; } catch (e) { return false; }
  };

  function getDoc() {
    if (state.doc) return Promise.resolve({ ok: true, data: state.doc });
    if (state.waiters) return state.waiters;
    if (window.__ORDO_DOC__ && window.__ORDO_DOC__.content) {
      state.doc = { path: "doc.ordo", name: window.__ORDO_DOC__.name || "doc.ordo", content: window.__ORDO_DOC__.content };
      return Promise.resolve({ ok: true, data: state.doc });
    }
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ordo) {
      state.waiters = new Promise(function (resolve) { state.resolve = resolve; send({ cmd: "doc" }); });
      return state.waiters;
    }
    state.waiters = new Promise(function (resolve) {
      try {
        var xhr = new XMLHttpRequest();
        xhr.open("GET", "../doc.ordo", true);
        xhr.onload = function () {
          state.doc = { path: "doc.ordo", name: "doc.ordo", content: xhr.responseText || "" };
          state.waiters = null;
          resolve({ ok: true, data: state.doc });
        };
        xhr.onerror = function () { state.waiters = null; resolve({ ok: false, error: { message: "读取文档失败" } }); };
        xhr.send();
      } catch (e) { state.waiters = null; resolve({ ok: false, error: { message: String(e) } }); }
    });
    return state.waiters;
  }

  window.__ordoDeliverDoc = function (obj) {
    if (!obj || !obj.ok) return;
    state.doc = { path: obj.path || "doc.ordo", name: obj.name || "doc.ordo", content: obj.content || "" };
    var r = state.resolve;
    state.resolve = null;
    state.waiters = null;
    if (r) r({ ok: true, data: state.doc });
  };

  var api = {
    platform: PLATFORM,
    viewer: true,
    connection: {
      list: function () { return ok({ connections: [], activeId: null }); },
      save: ro, remove: ro, activate: ro, test: ro, models: ro,
    },
    chat: {
      start: ro,
      abort: function () { return ok(true); },
      onEvent: function () { return function () {}; },
    },
    app: {
      info: function () { return ok({ version: "viewer", platform: PLATFORM, viewer: true, encrypted: false }); },
      openExternal: function (u) { send({ cmd: "openExternal", url: String(u || "") }); return ok(true); },
    },
    sys: { shell: ro, open: ro, readImage: ro },
    file: {
      open: function () { return Promise.resolve(null); },
      read: function () { return getDoc(); },
      save: ro, saveAs: ro, exportAs: ro,
      setDoc: function () { return ok(true); },
      recents: function () { return ok([]); },
      removeRecent: function () { return ok(0); },
      clearRecents: function () { return ok(true); },
      serialize: function () { return ok(""); },
      parse: function (text) {
        try { return ok(JSON.parse(String(text || ""))); }
        catch (e) { return Promise.resolve({ ok: false, error: { message: String((e && e.message) || e) } }); }
      },
      chatLoad: function () { return ok({ history: [] }); },
      chatSave: function () { return ok(true); },
      chatList: function () { return ok({ conversations: [], activeId: null }); },
      chatNew: function () { return ok(null); },
      chatSwitch: function () { return ok(null); },
      chatReset: function () { return ok(true); },
      chatMove: function () { return ok(null); },
      mediaSrc: ro,
      readText: ro,
      onMenu: function (fn) { state.menuCb = fn; },
      onOpenPath: function (fn) {
        state.openCb = fn;
        setTimeout(function () { try { fn("doc.ordo"); } catch (e) {} }, 0);
      },
      onCloseAsk: function () {},
      replyClose: function () {},
    },
  };
  window.ordo = api;
})();