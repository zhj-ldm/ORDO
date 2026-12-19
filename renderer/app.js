"use strict";

/* ══════════════════════════════════════════════════════════════════
   ORDO · 连接层与真实模型（Electron 主进程通过 preload 暴露 window.ordo）
   - 没有 window.ordo（浏览器直接打开）时自动退化为纯离线原型
   - 所有 API Key 只存在主进程，渲染进程只拿 hasKey / keyHint
   ══════════════════════════════════════════════════════════════════ */

const ORDO = window.ordo || null;
const CONN = { list: [], activeId: null, editingId: null, models: [], delArm: false, visionTouched: false };
const CHAT = {
  busy: false, history: [], reqId: null, aborted: false, key: "untitled", rounds: 0, convs: [], activeId: null,
  refs: [], attachments: [], pendingImages: [],
};

if (ORDO) document.body.classList.add("electron", ORDO.platform === "darwin" ? "mac" : "win");
else document.body.classList.add("browser");
if (ORDO && ORDO.viewer) document.body.classList.add("viewer");

/* ═══════════════ 连接列表与顶栏状态 ═══════════════ */

function activeConn() {
  return CONN.list.find((c) => c.id === CONN.activeId) || null;
}

/* 模型名猜测是否支持图片理解（与主进程 gateway 的规则保持一致；用户可在连接设置里手动改） */
function looksVisionModel(model) {
  const m = String(model || "").toLowerCase();
  if (!m) return false;
  return /(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|chatgpt-4o|o4-mini|o3\b|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|gemini|qwen.*vl|qwen-vl|qvq|glm-4v|glm-4\.1v|glm-4\.5v|deepseek-vl|deepseek-janus|internvl|llava|minicpm-v|moonshot.*vision|kimi.*vision|pixtral|grok.*vision|vision|omni)/i.test(m);
}
function visionEnabled() {
  const c = activeConn();
  return !!(c && c.vision);
}

async function refreshConn() {
  if (!ORDO) { $("#connLabel").textContent = "浏览器预览"; return; }
  const r = await ORDO.connection.list();
  if (!r || !r.ok) { toast("读取连接失败：" + ((r && r.error && r.error.message) || "未知错误")); return; }
  CONN.list = r.data.connections;
  CONN.activeId = r.data.activeId;
  const a = activeConn();
  const btn = $("#btnConn");
  btn.classList.toggle("is-live", !!a);
  $("#connLabel").textContent = a ? (a.model.length > 18 ? a.model.slice(0, 17) + "…" : a.model) : "未连接";
  btn.title = a ? a.name + " · " + a.endpoint.messages : "模型连接（API 地址 / API Key / 模型）";
  const live = document.querySelector(".phead .live");
  if (live) live.style.background = a ? "#3E8E5A" : "";
}

/* ═══════════════ 连接设置弹层 ═══════════════ */

function setConnStatus(text, kind) {
  const el = $("#connStatus");
  el.textContent = text || "";
  el.className = "cstatus" + (kind ? " " + kind : "");
}

function updateEndpointPreview() {
  const protocol = $("#fProtocol").value;
  const raw = $("#fBase").value.trim();
  const hint = $("#endpointHint");
  if (!raw) { hint.textContent = "实际请求：填写 API 地址后显示"; return; }
  let base = raw.replace(/\/+$/, "").replace(/\/chat\/completions$/i, "").replace(/\/messages$/i, "").replace(/\/models$/i, "");
  if (protocol === "anthropic") {
    base = base.replace(/\/v1$/i, "");
    hint.textContent = "实际请求：" + base + "/v1/messages　·　鉴权：x-api-key + anthropic-version: 2023-06-01";
    return;
  }
  const b = /\/v\d+[a-z]*$/i.test(base) ? base : base + "/v1";
  hint.textContent = "实际请求：" + b + "/chat/completions　·　鉴权：Authorization: Bearer <API Key>";
}

function renderConnItems() {
  const box = $("#connItems");
  box.innerHTML = "";
  if (!CONN.list.length) {
    const empty = document.createElement("div");
    empty.className = "cempty";
    empty.textContent = "还没有保存的连接。";
    box.appendChild(empty);
    return;
  }
  for (const c of CONN.list) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "citem" + (c.id === CONN.editingId ? " on" : "") + (c.id === CONN.activeId ? " active" : "");
    const title = document.createElement("b");
    title.innerHTML = "<i></i>";
    title.appendChild(document.createTextNode(c.name));
    const sub = document.createElement("span");
    sub.textContent = (c.model || "（无模型）") + " · " + (c.host || c.baseUrl);
    b.appendChild(title);
    b.appendChild(sub);
    b.addEventListener("click", () => {
      const item = CONN.list.find((x) => x.id === c.id);
      if (item) fillConnForm(item);
    });
    box.appendChild(b);
  }
}

function fillConnForm(c) {
  CONN.editingId = c ? c.id : null;
  CONN.delArm = false;
  $("#fName").value = c ? c.name : "";
  $("#fProtocol").value = c ? c.protocol : "openai";
  $("#fBase").value = c ? c.baseUrl : "";
  $("#fModel").value = c ? c.model : "";
  $("#fKey").value = "";
  $("#fKey").type = "password";
  $("#keyEye").textContent = "显示";
  $("#fKey").placeholder = c && c.hasKey
    ? "已保存 " + c.keyHint + "，留空表示不修改"
    : c && c.keyLocked ? "已保存的 Key 未解锁：请重新填写" : "sk-…（本地模型可留空）";
  $("#keyHint").textContent = c && c.hasKey
    ? "API Key 已保存在本机（AES-256-GCM 加密，密钥文件 storage.key 权限 600），这里不会回显明文。"
    : c && c.keyLocked
      ? "已保存的 API Key 暂时无法解密（可能是旧版钥匙串密文）。地址和模型名都还在；请重新填写 API Key 并保存。"
      : "只保存在本机用户目录，用本机密钥 AES-256-GCM 加密。API Key 不会离开这台电脑（只发给上面的 API 地址）。";
  $("#fTemp").value = c ? c.temperature : 0.3;
  $("#fMax").value = c ? c.maxTokens : 2048;
  $("#fVision").checked = c ? !!c.vision : false;
  CONN.visionTouched = false;
  $("#btnDelete").style.display = c ? "" : "none";
  $("#btnDelete").textContent = "删除";
  setConnStatus("", "");
  renderConnItems();
  updateEndpointPreview();
}

async function openConnModal(id) {
  if (!ORDO) {
    toast("连接设置需要在 Electron 里使用：在 ordo-app 目录运行 npm start");
    return;
  }
  await refreshConn();
  $("#connModal").classList.add("on");
  const target = id || CONN.activeId || (CONN.list[0] && CONN.list[0].id) || null;
  const item = target ? CONN.list.find((c) => c.id === target) : null;
  fillConnForm(item || null);
  setTimeout(() => { (item ? $("#fModel") : $("#fBase")).focus(); }, 60);
}

function closeConnModal() {
  $("#connModal").classList.remove("on");
}

function collectConn() {
  const o = {
    id: CONN.editingId || undefined,
    name: $("#fName").value.trim(),
    protocol: $("#fProtocol").value,
    baseUrl: $("#fBase").value.trim(),
    model: $("#fModel").value.trim(),
    temperature: parseFloat($("#fTemp").value),
    maxTokens: parseInt($("#fMax").value, 10),
    vision: !!$("#fVision").checked,
    activate: true,
  };
  if (!Number.isFinite(o.temperature)) o.temperature = 0.3;
  if (!Number.isFinite(o.maxTokens)) o.maxTokens = 2048;
  const k = $("#fKey").value.trim();
  if (k) o.apiKey = k;
  return o;
}

function pickDefaultModel(ids) {
  const bad = /embed|whisper|tts|dall-?e|image|rerank|moderation|audio|transcribe|realtime|search-preview/i;
  const good = ids.filter((x) => !bad.test(x));
  const pref = good.find((x) => /chat|claude|gpt-4o$|gpt-4\.1$|deepseek-chat|glm-4|qwen/i.test(x));
  return pref || good[0] || ids[0] || "";
}

function renderModelOptions(models) {
  const dl = $("#modelList");
  dl.innerHTML = "";
  for (const m of models.slice(0, 400)) {
    const o = document.createElement("option");
    o.value = m;
    dl.appendChild(o);
  }
}

async function fetchModels() {
  const input = collectConn();
  if (!input.baseUrl) { setConnStatus("先填 API 地址。", "err"); return; }
  setConnStatus("正在拉取模型列表…", "busy");
  $("#btnModels").disabled = true;
  try {
    const r = await ORDO.connection.models(input);
    if (!r.ok) { setConnStatus("✕ " + r.error.message, "err"); return; }
    const list = r.data.models || [];
    CONN.models = list;
    renderModelOptions(list);
    if (!list.length) { setConnStatus("接口可达，但没有返回任何模型。可以手动填模型名。", ""); return; }
    const cur = $("#fModel").value.trim();
    if (!cur) $("#fModel").value = pickDefaultModel(list);
    setConnStatus("✓ 拿到 " + list.length + " 个模型，可在「模型」里下拉选择。", "ok");
  } catch (e) {
    setConnStatus("✕ " + ((e && e.message) || e), "err");
  } finally {
    $("#btnModels").disabled = false;
  }
}

async function testConn() {
  const input = collectConn();
  if (!input.baseUrl) { setConnStatus("先填 API 地址。", "err"); return; }
  setConnStatus("正在请求 " + (input.baseUrl || "") + " …", "busy");
  $("#btnTest").disabled = true;
  const t0 = Date.now();
  try {
    const r = await ORDO.connection.test(input);
    if (!r.ok) { setConnStatus("✕ " + r.error.message, "err"); return; }
    const d = r.data;
    const ep = (d.endpoint && d.endpoint.messages) || "";
    if (d.models && d.models.length) {
      CONN.models = d.models;
      renderModelOptions(d.models);
      if (!$("#fModel").value.trim()) $("#fModel").value = pickDefaultModel(d.models);
      setConnStatus("✓ 连接成功 · " + d.latency + "ms · " + d.modelCount + " 个模型 · " + ep, "ok");
    } else {
      setConnStatus("✓ 连接成功 · " + d.latency + "ms · " + (d.note || "对话接口可达") + " · " + ep, "ok");
    }
  } catch (e) {
    setConnStatus("✕ " + ((e && e.message) || e), "err");
  } finally {
    $("#btnTest").disabled = false;
    void t0;
  }
}

async function saveConn(e) {
  if (e) e.preventDefault();
  const input = collectConn();
  if (!input.baseUrl) { setConnStatus("先填 API 地址。", "err"); $("#fBase").focus(); return; }
  if (!input.model) { setConnStatus("先填模型名（可点「获取列表」或「测试连接」自动带出）。", "err"); $("#fModel").focus(); return; }
  setConnStatus("保存中…", "busy");
  const r = await ORDO.connection.save(input);
  if (!r.ok) { setConnStatus("✕ " + r.error.message, "err"); return; }
  await refreshConn();
  closeConnModal();
  toast("已连接 · " + r.data.connection.model);
}

async function deleteConn() {
  if (!CONN.editingId) return;
  if (!CONN.delArm) {
    CONN.delArm = true;
    $("#btnDelete").textContent = "再点一次确认删除";
    return;
  }
  const r = await ORDO.connection.remove(CONN.editingId);
  if (!r || !r.ok) { setConnStatus("✕ " + ((r && r.error && r.error.message) || "删除失败"), "err"); return; }
  await refreshConn();
  const item = activeConn();
  fillConnForm(item || null);
  toast("连接已删除");
}

/* 事件绑定（弹层） */
$("#btnConn").addEventListener("click", () => openConnModal());
$("#btnConn").addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openConnModal(); } });
$("#connClose").addEventListener("click", closeConnModal);
$("#connNew").addEventListener("click", () => { fillConnForm(null); $("#fBase").focus(); });
$("#connModal").addEventListener("mousedown", (e) => { if (e.target === $("#connModal")) closeConnModal(); });
$("#fProtocol").addEventListener("change", () => {
  const p = $("#fProtocol").value;
  $("#fBase").placeholder = p === "anthropic" ? "https://api.anthropic.com" : "https://api.deepseek.com/v1";
  $("#fModel").placeholder = p === "anthropic" ? "claude-sonnet-4-5" : "deepseek-chat";
  updateEndpointPreview();
});
$("#fBase").addEventListener("input", updateEndpointPreview);
$("#fModel").addEventListener("input", () => { if (!CONN.visionTouched) $("#fVision").checked = looksVisionModel($("#fModel").value); });
$("#fVision").addEventListener("change", () => { CONN.visionTouched = true; });
$("#keyEye").addEventListener("click", () => {
  const f = $("#fKey");
  const show = f.type === "password";
  f.type = show ? "text" : "password";
  $("#keyEye").textContent = show ? "隐藏" : "显示";
});
$("#btnModels").addEventListener("click", fetchModels);
$("#btnTest").addEventListener("click", testConn);
$("#btnDelete").addEventListener("click", deleteConn);
$("#connForm").addEventListener("submit", saveConn);

/* ═══════════════ 工具集（暴露给模型的 JSON Schema） ═══════════════ */

/* 读取媒体尺寸 / 时长，并给视频截一张首帧当封面（返回 { w, h, dur, poster }） */
function inspectMedia(src, kind, atSec) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (o) => { if (done) return; done = true; resolve(o || {}); };
    if (kind === "image") {
      const im = new Image();
      im.onload = () => fin({ w: im.naturalWidth, h: im.naturalHeight });
      im.onerror = () => fin({});
      im.src = src;
      return;
    }
    if (kind === "audio") {
      const a = document.createElement("audio");
      a.preload = "metadata";
      a.onloadedmetadata = () => fin({ dur: a.duration || 0 });
      a.onerror = () => fin({});
      toPlayableUrl(src).then((u) => { a.src = u; });
      return;
    }
    if (kind !== "video") { fin({}); return; }
    const v = document.createElement("video");
    v.preload = "auto";
    v.muted = true;
    v.playsInline = true;
    let gotMeta = false;
    const to = setTimeout(() => fin(gotMeta ? { w: v.videoWidth || 0, h: v.videoHeight || 0, dur: v.duration || 0 } : {}), 5000);
    const grab = () => {
      let poster = "";
      try {
        if (v.videoWidth && v.videoHeight) {
          const W = 480, H = Math.max(1, Math.round(W * v.videoHeight / v.videoWidth));
          const c = document.createElement("canvas");
          c.width = W; c.height = H;
          c.getContext("2d").drawImage(v, 0, 0, W, H);
          poster = c.toDataURL("image/jpeg", 0.72);
        }
      } catch {}
      clearTimeout(to);
      fin({ w: v.videoWidth || 0, h: v.videoHeight || 0, dur: v.duration || 0, poster });
    };
    v.onloadedmetadata = () => {
      gotMeta = true;
      const seekTo = (typeof atSec === "number" && isFinite(atSec))
        ? Math.max(0, Math.min(atSec, Math.max(0, (v.duration || 1) - 0.05)))
        : Math.min(0.15, Math.max(0, (v.duration || 1) * 0.1));
      try { v.currentTime = seekTo; } catch { grab(); }
    };
    v.onseeked = grab;
    v.onerror = () => { clearTimeout(to); fin({}); };
    toPlayableUrl(src).then((u) => { v.src = u; try { v.load(); } catch {} });
  });
}

const TOOLS = [
  { name: "ordo_get_state", description: "读取当前文档状态：总页数、当前页、模式（编辑/运行）、是否编辑、面板是否展开、页面尺寸与版心、当前页步进进度、各页媒体块的位置尺寸、每页摘要，以及当前页的文字。", parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "ordo_goto", description: "跳到指定页（页码从 1 开始）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 } }, required: ["page"] } },
  { name: "ordo_next", description: "翻到下一页（整页跳转；运行模式下想先步进请用 ordo_step）。", parameters: { type: "object", properties: {} } },
  { name: "ordo_prev", description: "翻到上一页。", parameters: { type: "object", properties: {} } },
  { name: "ordo_set_mode", description: "切换界面模式：edit = 编辑模式；run = 纯运行模式（隐藏所有编辑界面，只留页面、页码栏与翻页）。", parameters: { type: "object", properties: { mode: { type: "string", enum: ["edit", "run"] } }, required: ["mode"] } },
  { name: "ordo_set_edit", description: "开启或关闭「编辑」：开启后用户可以手动改文字，媒体块可拖动、拉角改尺寸。", parameters: { type: "object", properties: { on: { type: "boolean" } }, required: ["on"] } },
  { name: "ordo_set_panel", description: "展开或收起右侧 AI 面板。", parameters: { type: "object", properties: { open: { type: "boolean" } }, required: ["open"] } },
  { name: "ordo_insert_media", description: "在指定页插入媒体块。① 传 src（本机图片/视频/音频的绝对路径，或 http(s) 链接）= 真正插入可播放的图片/视频：文件会被内嵌进 .ordo（单文件自带，不依赖原路径）；视频自动截首帧做封面，运行/预览时可播放、拖进度条、全屏。② 不传 src = 概念占位块。坐标与尺寸单位是页面像素；页面默认 794×1123（以 ordo_get_state.pageSize 为准），版心见 contentBox。不传 w/h 时按媒体原始比例自动定尺寸（默认宽 320~420）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, src: { type: "string", description: "本机媒体文件绝对路径（如 /Users/xxx/Desktop/demo.mp4 或 photo.png），或 http(s) 地址" }, kind: { type: "string", enum: ["video", "image", "audio", "placeholder"], description: "可选；默认按 src 扩展名自动判断" }, name: { type: "string" }, x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" } } } },
  { name: "ordo_move_media", description: "把指定页（默认当前页）的媒体块移动到页面坐标 (x, y)。", parameters: { type: "object", properties: { page: { type: "integer" }, x: { type: "number" }, y: { type: "number" } }, required: ["x", "y"] } },
  { name: "ordo_resize_media", description: "把指定页（默认当前页）的媒体块改成宽 w、高 h（页面像素）。", parameters: { type: "object", properties: { page: { type: "integer" }, w: { type: "number" }, h: { type: "number" } }, required: ["w", "h"] } },
  { name: "ordo_place_media", description: "自动为指定页的媒体块找一个不压字、不越出版心的位置（按移动距离从近到远搜索）。", parameters: { type: "object", properties: { page: { type: "integer" } } } },
  { name: "ordo_check", description: "用几何检查器测量指定页（默认当前页）：媒体块溢出、遮挡文字行、内容被裁切、图片被放大。返回问题列表。", parameters: { type: "object", properties: { page: { type: "integer" } } } },
  { name: "ordo_get_page", description: "读取指定页（默认当前页）的纯文本、步进数量，以及 blocks（正文里每个顶格块的 index、稳定 blockId、kind、标签、预览文字、是否步进项、mediaId / compId）。做局部修改前先用它拿到 blockId。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 } } } },
  { name: "ordo_get_selection", description: "读取用户当前在文档里选中的内容：页码、选中的块 blockId 列表、选中的文字、或选中的媒体 mediaId / 组件 compId。用户说「这一块 / 选中的 / 这个图 / 这个组件」时先调用它。", parameters: { type: "object", properties: {}, additionalProperties: false } },
  { name: "ordo_read_block", description: "读取某一页某个块的完整信息与文字（可带 html）。定位方式：blockId、index（从 1 开始）或 mediaId / compId；不传时若用户有选中块则读选中块。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 }, mediaId: { type: "string" }, compId: { type: "string" }, includeHtml: { type: "boolean" } } } },
  { name: "ordo_update_block", description: "局部替换单个文字块（h1-h4 / p / li / quote / pre / 整个列表 / 表格）：传 markdown 或 html，只动这一块，其余块和媒体完全不动，保留原步进属性（不传 step 时）。优先用它而不是 ordo_set_page_content 重写整页。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 }, markdown: { type: "string" }, html: { type: "string" }, step: { type: "boolean", description: "可选：更新后是否作为步进项（省略则保留原状态）" } }, required: [] } },
  { name: "ordo_patch_block_text", description: "在不重写整块的前提下改块里的文字：传 find + replace（只替换第一处；all:true 替换全部），或传 append / prepend 在块末尾/开头追加文字。适合改错别字、改一个数字、在段落末尾补一句。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 }, find: { type: "string" }, replace: { type: "string" }, all: { type: "boolean" }, append: { type: "string" }, prepend: { type: "string" } } } },
  { name: "ordo_insert_block", description: "在页面里插入新的文字块（不影响已有块和媒体）：传 markdown / html / text。默认追加到页面末尾；传 afterBlockId 或 afterIndex 插在指定块后面；step:true 让新块成为步进项。返回新块的 blockId / index。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, markdown: { type: "string" }, html: { type: "string" }, text: { type: "string" }, afterBlockId: { type: "string" }, afterIndex: { type: "integer", minimum: 1 }, step: { type: "boolean" } } } },
  { name: "ordo_delete_block", description: "删除单个文字块（按 blockId 或 index）。不传时删除用户当前选中的块；不会整页重写。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 } } } },
  { name: "ordo_move_block", description: "移动块的顺序：传 dir: \"up\"/\"down\" 上移/下移一位，或传 to（移动后的新位置，从 1 开始）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 }, dir: { type: "string", enum: ["up", "down"] }, to: { type: "integer", minimum: 1 } } } },
  { name: "ordo_duplicate_block", description: "复制一个块并插在它后面（保留文字、步进、表格；媒体/组件会生成新的 mediaId/compId）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 } } } },
  { name: "ordo_set_block_step", description: "把某一页的单个块设为/取消步进项（运行模式下点一下才出现）。传 blockId 或 index，on: true/false。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 }, on: { type: "boolean" } }, required: ["on"] } },
  { name: "ordo_set_table_cell", description: "改表格块里的一个单元格（row / col 从 1 开始），其余单元格不变。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, blockId: { type: "string" }, index: { type: "integer", minimum: 1 }, row: { type: "integer", minimum: 1 }, col: { type: "integer", minimum: 1 }, text: { type: "string" } }, required: ["row", "col", "text"] } },
  { name: "ordo_list_media", description: "列出媒体块：页码、mediaId、blockId、kind（image/video/audio/placeholder）、文件名 name、坐标尺寸、时长、是否有封面、是否被选中。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 } } } },
  { name: "ordo_delete_media", description: "删除媒体块（只删媒体，文字不动，不需要整页重写）。目标：mediaId，或 name 匹配文件名，或 index（该页第几个媒体，从 1 开始），或 all:true 删该页全部；都不传时删用户选中的媒体 / 当前页最后一个媒体。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, mediaId: { type: "string" }, name: { type: "string" }, index: { type: "integer", minimum: 1 }, all: { type: "boolean" } } } },
  { name: "ordo_update_media", description: "改媒体块的坐标/尺寸/显示名（不重新读文件）。传 mediaId（或 index / 选中的媒体）和要改的 x/y/w/h/name。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, mediaId: { type: "string" }, index: { type: "integer", minimum: 1 }, x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" }, name: { type: "string" } } } },
  { name: "ordo_replace_media", description: "把已有媒体块换成另一个文件（保持位置和尺寸；fit:true 时按新文件比例重算高度）。传 src（本机绝对路径或 http 地址）和 mediaId（或 index / 选中的媒体）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, mediaId: { type: "string" }, index: { type: "integer", minimum: 1 }, src: { type: "string" }, fit: { type: "boolean" } }, required: ["src"] } },
  { name: "ordo_set_media_poster", description: "给视频媒体块重新截取封面帧：time 为秒数（默认 0.15，避开黑场可传 1 或 2）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, mediaId: { type: "string" }, index: { type: "integer", minimum: 1 }, time: { type: "number", minimum: 0 } } } },
  { name: "ordo_insert_html", description: "在页面上插入一个 HTML 原生交互组件（沙盒 iframe 小窗，透明底、无边框、默认无缝贴底板，可滚动、可点击/输入操作，像页面里的一个小网页/控件）。传 html（片段或完整 HTML，可带 <style>/<script>）。默认 480×320、居中；x/y/w/h/frame(\"none\"|\"card\")/scroll(\"inner\"|\"none\")/interactive(true|false)/title。滚动区域可以在里面放可拖动内容、图表、小游戏、表单等。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, html: { type: "string" }, title: { type: "string" }, x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" }, frame: { type: "string", enum: ["none", "card"] }, scroll: { type: "string", enum: ["inner", "none"] }, interactive: { type: "boolean" } }, required: ["html"] } },
  { name: "ordo_insert_html_page", description: "读取本机一个 .html 文件并作为 HTML 交互组件插入页面（样式/脚本一起渲染在沙盒小窗里）。参数同 ordo_insert_html，只是用 path 指定文件。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, path: { type: "string", description: "本机 .html 文件绝对路径" }, title: { type: "string" }, x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" }, frame: { type: "string", enum: ["none", "card"] }, scroll: { type: "string", enum: ["inner", "none"] }, interactive: { type: "boolean" } }, required: ["path"] } },
  { name: "ordo_set_html", description: "替换某个 HTML 交互组件的内部 HTML（compId；不传时用用户选中的组件 / 当前页最后一个组件），保留位置尺寸。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, compId: { type: "string" }, html: { type: "string" } }, required: ["html"] } },
  { name: "ordo_get_html", description: "读取某个 HTML 交互组件的当前 HTML 与属性（compId；不传时用选中的组件）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, compId: { type: "string" } } } },
  { name: "ordo_list_components", description: "列出页面里的 HTML 交互组件：页码、compId、blockId、标题、坐标尺寸、frame、scroll、是否交互、HTML 字数。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 } } } },
  { name: "ordo_update_component", description: "改 HTML 组件的位置/尺寸/标题/边框样式/滚动/是否可交互（x/y/w/h/title/frame/scroll/interactive），不重写内部 HTML。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, compId: { type: "string" }, x: { type: "number" }, y: { type: "number" }, w: { type: "number" }, h: { type: "number" }, title: { type: "string" }, frame: { type: "string", enum: ["none", "card"] }, scroll: { type: "string", enum: ["inner", "none"] }, interactive: { type: "boolean" } } } },
  { name: "ordo_delete_component", description: "删除 HTML 交互组件（compId；不传时删用户选中的组件 / 当前页最后一个组件；all:true 删该页全部组件）。只删组件，不动其他块。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, compId: { type: "string" }, all: { type: "boolean" } } } },
  { name: "ordo_reload_component", description: "重新加载 HTML 交互组件（重跑内部脚本；不传 compId 时重载当前页全部组件）。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, compId: { type: "string" } } } },
  { name: "ordo_export", description: "直接把当前文档导出成文件（不弹保存对话框），导出完返回文件的绝对路径。format 可用 ordo（默认，独立 .ordo 文档）/ app（macOS 独立应用）/ exe（Windows 独立应用压缩包）/ pdf / html / markdown(md) / docx / pptx / xlsx，或用 formats 数组一次导出多种（如 [\"pdf\",\"docx\"]）。path 可传目标文件绝对路径（如 /Users/xxx/Desktop/报告.pdf）或已存在的目录（如 ~/Desktop）；也可用 dir + filename；都不传时导出到当前 .ordo 文件所在目录，未保存的文档导出到桌面。PDF / HTML 保留内嵌媒体与 HTML 交互组件。", parameters: { type: "object", properties: { format: { type: "string", description: "ordo（默认）/ app / exe / pdf / html / markdown(md) / docx / pptx / xlsx" }, formats: { type: "array", items: { type: "string" }, description: "一次导出多种格式，如 [\"pdf\",\"docx\"]" }, path: { type: "string", description: "目标文件绝对路径，或已存在的目录绝对路径（支持 ~ 开头）" }, dir: { type: "string", description: "目标目录绝对路径（支持 ~ 开头）" }, filename: { type: "string", description: "导出文件名（可带或不带扩展名）" } } } },
  { name: "ordo_new_document", description: "新建文档：在当前窗口里把整份文档清空重来（不是新窗口）。默认得到一个空白页；也可传 pages（每项是一段 Markdown）直接生成多页。", parameters: { type: "object", properties: { title: { type: "string", description: "文件名，例如 项目周报（带不带 .ordo 都行）" }, pages: { type: "array", items: { type: "string" }, description: "每一页的 Markdown 内容" } } } },
  { name: "ordo_add_page", description: "新增一页或多页（可批量，一次调用建多页，不用一页一页反复调）。单页：传 markdown（支持 # 标题、- 列表、「++ 」开头的步进项）。批量：传 pages 数组（每项是一页 Markdown 字符串，或 {markdown, html} 对象），或传 count: N 直接批量加 N 张空白页（上限 200）。默认插在当前页之后，用 index 指定从第几页开始插入（从 1 开始）；默认跳到第一张新页（goto:false 留在原页）。返回新增页数、页码范围与当前页。", parameters: { type: "object", properties: { index: { type: "integer", minimum: 1 }, markdown: { type: "string" }, pages: { type: "array", items: { oneOf: [{ type: "string" }, { type: "object", properties: { markdown: { type: "string" }, html: { type: "string" } } }] }, description: "批量新增：每一项是一页的 Markdown（或 {markdown, html}）" }, count: { type: "integer", minimum: 1, maximum: 200, description: "批量新增 count 张空白页" }, goto: { type: "boolean", description: "是否跳到第一张新增页，默认 true" } } } },
  { name: "ordo_delete_page", description: "删除指定页（页码从 1 开始，默认当前页）。如果只剩最后一页，则把它清空成空白页。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 } } } },
  { name: "ordo_set_page_content", description: "重写指定页（默认当前页）的全部正文：传 markdown（支持 # 标题、- 列表、> 引用、``` 代码块、**粗体**、`代码`）或 html。行首写「++ 」的段落/列表项/标题会变成页内步进项（运行模式下点一下才出现一项，像 PPT 动画）；也可以直接在 HTML 元素上加 data-step 属性。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, markdown: { type: "string" }, html: { type: "string" } } } },
  { name: "ordo_set_page_size", description: "改页面尺寸 / 比例（整份文档统一）。preset 可用：a4（794×1123）、a4landscape（横版 1123×794）、a3、a5、16:9（1280×720）、4:3（1024×768）、1:1（1000×1000）、9:16（720×1280）；或者直接传 width 和 height（像素）。margin 可传版心边距（像素，省略则按比例自动算）。", parameters: { type: "object", properties: { preset: { type: "string" }, width: { type: "number" }, height: { type: "number" }, margin: { type: "number" } } } },
  { name: "ordo_set_steps", description: "设置某页（默认当前页）哪些块是页内步进项（运行模式下点一下出现一项）。steps 是数组：正文顶格块序号，从 1 开始（先 ordo_get_page 看 blocks 的 index）；\"all\" = 所有正文块；\"none\" = 全部取消。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, steps: { oneOf: [{ type: "array", items: { type: "integer", minimum: 1 } }, { type: "string", enum: ["all", "none"] }] } }, required: ["steps"] } },
  { name: "ordo_step", description: "控制当前页的步进显示（运行模式点一下的那种）。action：next = 显示下一项，prev = 收回一项，reset = 全部隐藏，all = 全部显示。可先传 page 跳到那页再操作。", parameters: { type: "object", properties: { action: { type: "string", enum: ["next", "prev", "reset", "all"] }, page: { type: "integer", minimum: 1 } }, required: ["action"] } },
  { name: "sys_shell", description: "在这台电脑（" + (ORDO && ORDO.platform === "win32" ? "Windows，用 PowerShell" : ORDO && ORDO.platform === "linux" ? "Linux，用 /bin/bash" : "macOS，用 zsh -lc") + "）上执行一条命令行，返回 exitCode、stdout、stderr。可用来列目录、读写文件、调用系统命令、装包、跑脚本。默认工作目录是用户主目录，可用 cwd 指定绝对路径；默认 60 秒超时。", parameters: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" }, timeout_ms: { type: "integer" } }, required: ["command"] } },
  { name: "sys_open", description: "用系统默认方式打开一个网址（http/https）或本机文件 / 文件夹 / 应用（绝对路径或 ~ 开头）。", parameters: { type: "object", properties: { target: { type: "string" } }, required: ["target"] } },
  { name: "sys_view_image", description: "让 AI 亲眼查看本机的一张图片文件（png/jpg/webp/gif/bmp，按绝对路径，上限 40MB）。图片会自动压缩后附在下一步给你的视觉输入里（调用后直接继续回答/操作，不要重复调用同一张）。需要当前模型支持图片理解（连接设置里勾选「支持图片理解（视觉）」）。可传 note 说明你想看什么。", parameters: { type: "object", properties: { path: { type: "string", description: "图片文件绝对路径（支持 ~ 开头）" }, note: { type: "string", description: "可选：说明你想从图里看什么" } }, required: ["path"] } },
  { name: "ordo_view_media", description: "让 AI 亲眼看当前文档里嵌入的一张图片媒体块（不需要原文件路径；按 mediaId 或 index，不传时用用户选中的媒体 / 当前页第一个图片媒体）。需要当前模型支持图片理解。", parameters: { type: "object", properties: { page: { type: "integer", minimum: 1 }, mediaId: { type: "string" }, index: { type: "integer", minimum: 1 } } } },
];

function clampN(v, min, max, dflt) {
  const n = typeof v === "number" ? v : parseFloat(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}
function clampI(v, min, max, dflt) {
  const n = clampN(v, min, max, dflt);
  return Math.round(n);
}
function lastMedia(pageIndex) {
  const els = S.pages[pageIndex].querySelectorAll("[data-media]");
  return els[els.length - 1] || null;
}
function mediaPos(el) {
  return { x: Math.round(parseFloat(el.style.left)), y: Math.round(parseFloat(el.style.top)), w: Math.round(parseFloat(el.style.width)), h: Math.round(parseFloat(el.style.height)) };
}
function focusPage(a) {
  const idx = clampI(a && a.page, 1, S.pages.length, S.page + 1) - 1;
  if (idx !== S.page) goto(idx);
  return idx;
}

/* ═══════════════ Markdown → 页面 HTML（新建/写入页面用） ═══════════════ */

function mdToHtml(src) {
  const raw = String(src == null ? "" : src).replace(/\r\n?/g, "\n");
  if (/^\s*<[a-zA-Z]/.test(raw)) return raw;          // 已经是 HTML 就直接用
  const esc = escapeHtml(raw);
  const codes = [];
  const t = esc.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_m, code) => {
    codes.push("<pre data-text><code>" + code.replace(/\n$/, "") + "</code></pre>");
    return "\u0000" + (codes.length - 1) + "\u0000";
  });
  const inline = (s) => s
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  const lines = t.split("\n");
  let out = "", list = null, quote = null, para = [];
  const flushPara = () => { if (para.length) { out += '<p data-text>' + para.map(inline).join("<br>") + "</p>"; para = []; } };
  const flushList = () => { if (list) { out += '<ul class="plain" data-text>' + list.map((x) => "<li" + (x.step ? " data-step" : "") + ">" + inline(x.text) + "</li>").join("") + "</ul>"; list = null; } };
  const flushQuote = () => { if (quote) { out += '<blockquote data-text>' + quote.map(inline).join("<br>") + "</blockquote>"; quote = null; } };
  const isTableSep = (ln) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(ln || "");
  const splitRow = (ln, step) => {
    let r = ln.trim();
    if (r.startsWith("|")) r = r.slice(1);
    if (r.endsWith("|")) r = r.slice(0, -1);
    return r.split("|").map((c) => inline(c.trim()));
  };
  for (let lnIdx = 0; lnIdx < lines.length; lnIdx++) {
    let rawLine = lines[lnIdx];
    let line = rawLine.replace(/\s+$/, "");
    // Markdown 表格：| a | b | 紧跟 |---|---|
    if (line.indexOf("|") >= 0 && lnIdx + 1 < lines.length && isTableSep(lines[lnIdx + 1])) {
      flushPara(); flushList(); flushQuote();
      const head = splitRow(line);
      const rows = [];
      let k = lnIdx + 2;
      while (k < lines.length && lines[k].indexOf("|") >= 0 && lines[k].trim()) { rows.push(splitRow(lines[k])); k++; }
      let tstep = false;
      const smt = line.match(/^\s*\+\+\s+/);
      if (smt) tstep = true;
      out += "<table" + (tstep ? " data-step" : "") + " data-text><thead><tr>" + head.map((c) => "<th>" + c + "</th>").join("") + "</tr></thead><tbody>" +
        rows.map((r) => "<tr>" + r.map((c) => "<td>" + c + "</td>").join("") + "</tr>").join("") + "</tbody></table>";
      lnIdx = k - 1;
      continue;
    }
    let step = false;
    const sm = line.match(/^\s*\+\+\s+(.*)$/);   // 「++ 」开头 = 运行模式里点一下才出现的步进项
    if (sm) { step = true; line = sm[1]; }
    const ph = line.match(/^\u0000(\d+)\u0000$/);
    if (ph) { flushPara(); flushList(); flushQuote(); out += codes[+ph[1]]; continue; }
    if (!line.trim()) { flushPara(); flushList(); flushQuote(); continue; }
    const h = line.match(/^(#{1,4})\s+(.+)$/);
    if (h) { flushPara(); flushList(); flushQuote(); const lv = h[1].length; out += "<h" + lv + ' data-text' + (step ? " data-step" : "") + ">" + inline(h[2]) + "</h" + lv + ">"; continue; }
    const q = line.match(/^>\s?(.*)$/);
    if (q) {
      flushPara(); flushList();
      if (step) { flushQuote(); out += '<blockquote data-text data-step>' + inline(q[1]) + "</blockquote>"; }
      else { if (!quote) quote = []; quote.push(q[1]); }
      continue;
    }
    const li = line.match(/^\s*(?:[-*•]|\d+[.、)])\s+(.*)$/);
    if (li) { flushPara(); flushQuote(); if (step && list) flushList(); if (!list) list = []; list.push({ text: li[1], step }); continue; }
    flushList(); flushQuote();
    if (step) { flushPara(); out += '<p data-text data-step>' + inline(line) + "</p>"; continue; }
    para.push(line);
  }
  flushPara(); flushList(); flushQuote();
  return out || BLANK_PAGE_HTML;
}

/* ═══════════════ 块级定位 / 局部编辑 辅助 ═══════════════ */
function pageIdxOf(a) {
  return clampI(a && a.page, 1, S.pages.length, S.page + 1) - 1;
}
function bodyOf(idx) {
  return S.pages[idx] ? S.pages[idx].querySelector(".pbody") : null;
}
function blockKindOf(el) {
  if (!el) return "";
  if (el.hasAttribute("data-media")) return el.dataset.kind || "media";
  if (el.hasAttribute("data-component")) return "component";
  const tag = el.tagName.toLowerCase();
  if (tag === "ul" || tag === "ol") return "list";
  if (tag === "table") return "table";
  if (tag === "pre") return "pre";
  if (tag === "blockquote") return "quote";
  if (/^h[1-4]$/.test(tag)) return "heading";
  if (el.classList && (el.classList.contains("rule") || el.classList.contains("dot-rule"))) return "rule";
  return "paragraph";
}
function findBlockInPage(idx, a) {
  const pbody = bodyOf(idx);
  if (!pbody) return null;
  if (a && a.blockId) {
    const el = [...pbody.children].find((e) => e.dataset.blockId === a.blockId);
    if (el) return el;
  }
  if (a && a.mediaId) {
    const el = [...pbody.querySelectorAll("[data-media]")].find((e) => e.dataset.mediaId === a.mediaId);
    if (el) return el;
  }
  if (a && a.compId) {
    const el = [...pbody.querySelectorAll("[data-component]")].find((e) => e.dataset.compId === a.compId);
    if (el) return el;
  }
  if (a && a.index != null && Number.isFinite(Number(a.index))) {
    return pbody.children[Number(a.index) - 1] || null;
  }
  return null;
}
/* 找块：先按明确参数，都没有就用用户选中的块（同一页时） */
function resolveBlock(a, opts) {
  opts = opts || {};
  const idx = pageIdxOf(a);
  let el = findBlockInPage(idx, a);
  if (!el && !(a && (a.blockId || a.mediaId || a.compId || a.index != null))) {
    const sel = typeof getSelectionInfo === "function" ? getSelectionInfo() : null;
    if (sel && sel.page === idx + 1 && sel.blockIds && sel.blockIds.length) el = findBlockInPage(idx, { blockId: sel.blockIds[0] });
  }
  if (!el && !opts.noFallback) {
    const sel = typeof getSelectionInfo === "function" ? getSelectionInfo() : null;
    if (sel && sel.page === idx + 1 && sel.blockIds && sel.blockIds.length) el = findBlockInPage(idx, { blockId: sel.blockIds[0] });
  }
  return { idx, el };
}
function rectOf(el) {
  const n = (v) => Math.round(parseFloat(v) || 0);
  return { x: n(el.style.left), y: n(el.style.top), w: n(el.style.width), h: n(el.style.height) };
}
function blockSummary(el, idx) {
  const pbody = bodyOf(idx);
  const kids = pbody ? [...pbody.children] : [];
  const i = kids.indexOf(el);
  const steps = pageSteps(S.pages[idx]);
  const isMedia = el.hasAttribute("data-media");
  const isComp = el.hasAttribute("data-component");
  const kind = blockKindOf(el);
  const out = {
    page: idx + 1, index: i + 1, blockId: el.dataset.blockId || "", kind,
    tag: el.tagName.toLowerCase(),
    isMedia, isComponent: isComp,
    preview: isComp ? String(el.dataset.title || "HTML 组件") : (isMedia ? String(el.dataset.name || el.dataset.kind || "媒体") : (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60)),
    step: steps.indexOf(el) >= 0 ? steps.indexOf(el) + 1 : 0,
  };
  if (isMedia) {
    out.mediaId = el.dataset.mediaId || "";
    out.mediaKind = el.dataset.kind || "";
    out.name = el.dataset.name || "";
    out.rect = rectOf(el);
  } else if (isComp) {
    out.compId = el.dataset.compId || "";
    out.title = el.dataset.title || "HTML 组件";
    out.rect = rectOf(el);
  }
  return out;
}
function afterBlockChange(idx) {
  const pageEl = S.pages[idx];
  if (!pageEl) return;
  ensureBlockIds(pageEl);
  normalizeSteps(pageEl);
  applyReveal(pageEl, idx === S.page ? S.reveal : 0);
  buildRail();
  refreshDiag(true);
  markDirty();
}
function compRectClamp(el, x, y, w, h) {
  const cb = contentBox();
  w = clampN(w, 60, cb.w, Math.min(480, cb.w));
  h = clampN(h, 40, cb.h, Math.min(320, cb.h));
  x = clampN(x, S.m.x, Math.max(S.m.x, S.pw - S.m.r - w), Math.round((S.pw - w) / 2));
  y = clampN(y, S.m.y, Math.max(S.m.y, S.ph - S.m.b - h), Math.round(S.m.y + (cb.h - h) * 0.45));
  return { x, y, w, h };
}
function allCompEls(idx) {
  const pbody = bodyOf(idx);
  return pbody ? [...pbody.querySelectorAll("[data-component]")] : [];
}
function resolveComp(a) {
  const idx = pageIdxOf(a);
  const els = allCompEls(idx);
  let el = null;
  if (a && a.compId) {
    el = els.find((e) => e.dataset.compId === a.compId) || null;
    if (!el) {
      for (let i = 0; i < S.pages.length && !el; i++) el = allCompEls(i).find((e) => e.dataset.compId === a.compId) || null;
      if (el) return { idx: S.pages.indexOf(el.closest(".page")), el };
    }
  }
  if (!el) {
    const sel = typeof getSelectionInfo === "function" ? getSelectionInfo() : null;
    if (sel && sel.page === idx + 1 && sel.compId) el = els.find((e) => e.dataset.compId === sel.compId) || null;
  }
  if (!el) el = els[els.length - 1] || null;
  return { idx, el };
}
function mediaElsOf(idx) {
  const pbody = bodyOf(idx);
  return pbody ? [...pbody.querySelectorAll("[data-media]")] : [];
}
function resolveMediaTarget(a, needOne) {
  const idx = pageIdxOf(a);
  if (a && a.mediaId) {
    for (let i = 0; i < S.pages.length; i++) {
      const el = mediaElsOf(i).find((e) => e.dataset.mediaId === a.mediaId);
      if (el) return { idx: i, el };
    }
  }
  const els = mediaElsOf(idx);
  if (a && a.name) {
    const el = els.find((e) => (e.dataset.name || "") === a.name) || els.find((e) => (e.dataset.name || "").includes(a.name));
    if (el) return { idx, el };
  }
  if (a && a.index != null && Number.isFinite(Number(a.index))) {
    return { idx, el: els[Number(a.index) - 1] || null };
  }
  const sel = typeof getSelectionInfo === "function" ? getSelectionInfo() : null;
  if (sel && sel.page === idx + 1 && sel.mediaId) {
    const el = els.find((e) => e.dataset.mediaId === sel.mediaId);
    if (el) return { idx, el };
  }
  return { idx, el: els[els.length - 1] || null };
}
function insertNodesAt(pbody, nodes, ref, appendAtEnd) {
  nodes.forEach((n) => {
    if (n.nodeType !== 1) return;
    if (appendAtEnd || !ref) pbody.appendChild(n);
    else pbody.insertBefore(n, ref);
  });
}

const EXEC = {
  ordo_get_state: () => ({
    pages: S.pages.length,
    page: S.page + 1,
    mode: S.mode,
    editing: S.editing,
    panelOpen: !document.body.classList.contains("panel-off"),
    pageSize: { w: S.pw, h: S.ph, preset: pagePresetName(), margin: S.m },
    contentBox: (() => { const c = contentBox(); return { x: c.x, y: c.y, w: c.w, h: c.h }; })(),
    revealed: S.reveal,
    media: S.pages.map((p, i) => ({
      page: i + 1,
      blocks: [...p.querySelectorAll("[data-media]")].map((el) => ({
        ...mediaPos(el),
        mediaId: el.dataset.mediaId || "",
        blockId: el.dataset.blockId || "",
        kind: el.dataset.kind || "",
        name: el.dataset.name || "",
        durSec: Number(el.dataset.durSec || 0) || undefined,
        poster: !!el.dataset.poster,
      })),
    })).filter((x) => x.blocks.length),
    components: S.pages.map((p, i) => ({
      page: i + 1,
      blocks: [...p.querySelectorAll("[data-component]")].map((el) => ({
        ...mediaPos(el),
        compId: el.dataset.compId || "",
        blockId: el.dataset.blockId || "",
        title: el.dataset.title || "HTML 组件",
        frame: el.dataset.frame || "none",
        scroll: el.dataset.scroll || "inner",
        interactive: el.dataset.interactive !== "0",
        chars: (el.dataset.html || "").length,
      })),
    })).filter((x) => x.blocks.length),
    selection: (() => { try { return getSelectionInfo(); } catch { return { page: S.page + 1, blockIds: [] }; } })(),
    pageList: S.pages.map((p, i) => {
      const t = (p.querySelector(".pbody").innerText || "").replace(/\s+/g, " ").trim();
      return { page: i + 1, chars: t.length, preview: t.slice(0, 50), media: p.querySelectorAll("[data-media]").length, components: p.querySelectorAll("[data-component]").length, steps: pageSteps(p).length };
    }),
    pageText: (S.pages[S.page].querySelector(".pbody").innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 1500),
  }),

  ordo_goto: (a) => { T.goto(clampI(a.page, 1, S.pages.length, 1)); return { page: S.page + 1 }; },

  ordo_next: () => { T.next(); return { page: S.page + 1 }; },
  ordo_prev: () => { T.prev(); return { page: S.page + 1 }; },
  ordo_set_mode: (a) => { T.setMode(a.mode === "run" ? "run" : "edit"); return { mode: S.mode }; },
  ordo_set_edit: (a) => { T.edit(!!a.on); return { editing: S.editing }; },
  ordo_set_panel: (a) => { T.panel(!!a.open); return { panelOpen: !!a.open }; },

  ordo_insert_media: async (a) => {
    const page = clampI(a.page, 1, S.pages.length, S.page + 1) - 1;
    const cb = contentBox();
    let src = "", kind = "", name = "", poster = "", durSec = 0, mw = 0, mh = 0, embedded = false, bytes = 0;
    if (a.src) {
      if (!ORDO || !ORDO.file || !ORDO.file.mediaSrc) return { error: "当前不在 Electron 环境里，无法读取本机媒体。" };
      const r = await ORDO.file.mediaSrc(String(a.src));
      if (!r || !r.ok) return { error: (r && r.error && r.error.message) || "读取媒体失败" };
      src = r.data.src; kind = a.kind || r.data.kind; name = a.name || r.data.name || ""; embedded = !!r.data.embedded; bytes = r.data.bytes || 0;
      const info = await inspectMedia(src, kind);
      mw = info.w || 0; mh = info.h || 0; poster = info.poster || ""; durSec = info.dur || 0;
      if (kind === "audio") kind = "audio";
    } else {
      kind = a.kind || "placeholder";
      if (kind === "placeholder") name = a.name || "";
    }
    let w = a.w != null ? Number(a.w) : NaN;
    let h = a.h != null ? Number(a.h) : NaN;
    if (!Number.isFinite(w) && !Number.isFinite(h)) {
      w = Math.min(kind === "image" ? 380 : 360, cb.w);
      h = (mw && mh) ? Math.round(w * mh / mw) : Math.min(kind === "placeholder" ? 190 : 210, cb.h);
    } else if (!Number.isFinite(h) && mw && mh) {
      h = Math.round(w * mh / mw);
    } else if (!Number.isFinite(w) && mw && mh) {
      w = Math.round(h * mw / mh);
    }
    w = clampN(w, 60, cb.w, Math.min(320, cb.w));
    h = clampN(h, 40, cb.h, Math.min(190, cb.h));
    const x = clampN(a.x, S.m.x, Math.max(S.m.x, S.pw - S.m.r - w), Math.round((S.pw - w) / 2));
    const y = clampN(a.y, S.m.y, Math.max(S.m.y, S.ph - S.m.b - h), Math.round(S.m.y + (cb.h - h) * 0.55));
    const el = insertMedia({ page, x, y, w, h, kind, src, name, poster, dur: durSec ? fmtDur(durSec) : "" }, true);
    if (el) el.dataset.durSec = String(durSec || "");
    refreshDiag(false);
    return {
      page: page + 1, kind, name: name || undefined, x, y, w, h,
      mediaId: el ? el.dataset.mediaId : undefined, blockId: el ? el.dataset.blockId : undefined,
      embedded: a.src ? embedded : undefined, bytes: bytes || undefined,
      poster: poster ? "已截取首帧封面" : undefined,
      duration: durSec ? fmtDur(durSec) : undefined,
      count: S.pages[page].querySelectorAll("[data-media]").length,
    };
  },

  ordo_move_media: (a) => {
    const idx = focusPage(a);
    const el = (a.mediaId ? mediaElsOf(idx).find((e) => e.dataset.mediaId === a.mediaId) : null) || lastMedia(idx);
    if (!el) return { error: "第 " + (idx + 1) + " 页没有媒体块。" };
    const w = parseFloat(el.style.width), h = parseFloat(el.style.height);
    const x = clampN(a.x, S.m.x, Math.max(S.m.x, S.pw - S.m.r - w), S.m.x);
    const y = clampN(a.y, S.m.y, Math.max(S.m.y, S.ph - S.m.b - h), S.m.y);
    el.style.left = x + "px";
    el.style.top = y + "px";
    refreshDiag(false);
    return { page: idx + 1, ...mediaPos(el) };
  },

  ordo_resize_media: (a) => {
    const idx = focusPage(a);
    const el = (a.mediaId ? mediaElsOf(idx).find((e) => e.dataset.mediaId === a.mediaId) : null) || lastMedia(idx);
    if (!el) return { error: "第 " + (idx + 1) + " 页没有媒体块。" };
    const cb = contentBox();
    const w = clampN(a.w, 60, cb.w, Math.min(320, cb.w));
    const h = clampN(a.h, 40, cb.h, Math.min(190, cb.h));
    el.style.width = w + "px";
    el.style.height = h + "px";
    const x = parseFloat(el.style.left), y = parseFloat(el.style.top);
    el.style.left = Math.min(x, Math.max(S.m.x, S.pw - S.m.r - w)) + "px";
    el.style.top = Math.min(y, Math.max(S.m.y, S.ph - S.m.b - h)) + "px";
    refreshDiag(false);
    return { page: idx + 1, ...mediaPos(el) };
  },

  ordo_place_media: (a) => {
    const idx = focusPage(a);
    const el = lastMedia(idx);
    if (!el) return { error: "第 " + (idx + 1) + " 页没有媒体块。" };
    const r = autoPlace(el);
    refreshDiag(false);
    return r.ok ? { page: idx + 1, ok: true, tries: r.tries, x: Math.round(r.x), y: Math.round(r.y) } : { page: idx + 1, ok: false, tries: r.tries, error: "版心内找不到不压字的位置，需要先缩小。" };
  },

  ordo_check: (a) => {
    const idx = focusPage(a);
    const f = check();
    return {
      page: idx + 1,
      clean: f.length === 0,
      findings: f.map((x) => ({ rule: x.rule, message: x.msg, detail: x.detail })),
    };
  },

  ordo_get_page: (a) => {
    const idx = clampI(a.page, 1, S.pages.length, S.page + 1) - 1;
    ensureBlockIds(S.pages[idx]);
    const body = S.pages[idx].querySelector(".pbody");
    const text = (body.innerText || "").trim();
    const steps = pageSteps(S.pages[idx]);
    const blocks = [...body.children].map((el, i) => {
      const sm = blockSummary(el, idx);
      sm.preview = sm.preview.slice(0, 44);
      sm.media = el.hasAttribute("data-media");
      sm.component = el.hasAttribute("data-component");
      return sm;
    });
    return { page: idx + 1, pages: S.pages.length, chars: text.length, steps: steps.length, revealed: idx === S.page ? S.reveal : 0, blocks, selection: getSelectionInfo(), text: text.slice(0, 4000) };
  },

  ordo_set_page_size: (a) => {
    let w, h;
    if (a.preset) {
      const ps = pagePresetSize(a.preset);
      if (!ps) return { error: "未知 preset。可用：a4 / a4landscape（横版）/ a3 / a5 / 16:9 / 4:3 / 1:1 / 9:16，或直接传 width 和 height（像素）。" };
      w = ps[0]; h = ps[1];
    } else {
      w = Number(a.width); h = Number(a.height);
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return { error: "需要 preset，或者同时传 width 和 height（像素，240–4000）。" };
    }
    const r = setPageSize(w, h, { margin: a.margin });
    refreshDiag(false);
    return { pageSize: r.w + "×" + r.h, preset: pagePresetName(), margin: r.margin };
  },

  ordo_set_steps: (a) => {
    const idx = clampI(a.page, 1, S.pages.length, S.page + 1) - 1;
    const pbody = S.pages[idx].querySelector(".pbody");
    pbody.querySelectorAll("[data-step]").forEach((n) => n.removeAttribute("data-step"));
    ensureBlockIds(S.pages[idx]);
    const blocks = [...pbody.children].filter((el) => !el.hasAttribute("data-media") && !el.hasAttribute("data-component"));
    let picked = [];
    if (a.steps === "none") picked = [];
    else if (a.steps === "all") picked = blocks;
    else if (Array.isArray(a.steps)) {
      for (const n of a.steps) { const el = blocks[Number(n) - 1]; if (el && !picked.includes(el)) picked.push(el); }
    } else {
      return { error: "steps 需要是数组（顶格块序号，从 1 开始）、\"all\" 或 \"none\"。先用 ordo_get_page 看 blocks 的 index。" };
    }
    picked.forEach((el) => el.setAttribute("data-step", "1"));
    normalizeSteps(S.pages[idx]);
    applyReveal(S.pages[idx], idx === S.page ? S.reveal : 0);
    return { page: idx + 1, steps: pageSteps(S.pages[idx]).length, indices: picked.map((el) => [...pbody.children].indexOf(el) + 1) };
  },

  ordo_step: (a) => {
    if (a.page != null) {
      const idx = clampI(a.page, 1, S.pages.length, S.page + 1) - 1;
      if (idx !== S.page) goto(idx);
    }
    const pageEl = S.pages[S.page];
    const els = pageSteps(pageEl);
    if (!els.length) return { page: S.page + 1, steps: 0, revealed: 0, note: "这一页没有步进项。用 ordo_set_steps，或在 Markdown 里给行首加「++ 」。" };
    const act = String(a.action || "next");
    if (act === "next") applyReveal(pageEl, S.reveal + 1);
    else if (act === "prev") applyReveal(pageEl, S.reveal - 1);
    else if (act === "reset") applyReveal(pageEl, 0);
    else if (act === "all") applyReveal(pageEl, els.length);
    else return { error: "action 只能是 next / prev / reset / all。" };
    return { page: S.page + 1, steps: els.length, revealed: S.reveal };
  },

  ordo_export: async (a) => {
    if (!ORDO || !ORDO.file || !ORDO.file.exportAs) return { error: "当前不在 Electron 环境里，无法导出。" };
    const norm = (x) => {
      let s = String(x || "").trim().toLowerCase().replace(/^\./, "");
      if (s === "md" || s === "markdown") return "markdown";
      if (s === "word" || s === "doc" || s === "docx") return "docx";
      if (s === "ppt" || s === "powerpoint" || s === "pptx") return "pptx";
      if (s === "excel" || s === "xls" || s === "xlsx") return "xlsx";
      if (s === "htm" || s === "html") return "html";
      if (s === "pdf") return "pdf";
      if (s === "mac" || s === "macos" || s === "osx" || s === "dmg") return "app";
      if (s === "windows" || s === "win" || s === "win32") return "exe";
      return s;
    };
    const raw = Array.isArray(a.formats) && a.formats.length ? a.formats : [a.format || "ordo"];
    const fmts = [...new Set(raw.map(norm).filter(Boolean))];
    const VALID = ["ordo", "app", "exe", "pdf", "html", "markdown", "docx", "pptx", "xlsx"];
    const bad = fmts.filter((f) => !VALID.includes(f));
    if (!fmts.length) return { error: "缺少导出格式：format 可用 ordo（默认）/ app / exe / pdf / html / markdown / docx / pptx / xlsx。" };
    if (bad.length) return { error: "不支持的导出格式：" + bad.join("、") + "。可用：ordo（默认）/ app（macOS 独立应用）/ exe（Windows 独立应用）/ pdf / html / markdown(md) / docx / pptx / xlsx。" };
    const model = docModel();
    const done = [];
    for (const format of fmts) {
      const payload = { model };
      if (format === "ordo" || format === "app" || format === "exe") payload.ordo = serializeDoc();
      const req = { format, defaultName: baseName(), payload, silent: true, sourcePath: FILE.path || "" };
      if (a.path) req.target = String(a.path);
      else if (a.dir) req.dir = String(a.dir);
      if (a.filename) req.filename = String(a.filename);
      const r = await ORDO.file.exportAs(req);
      if (!r || !r.ok) return { error: ((r && r.error && r.error.message) || "导出失败"), done };
      if (!r.data) return { error: "导出未完成", done };
      done.push(r.data);
    }
    const last = done[done.length - 1];
    try { toast("已导出 · " + done.map((x) => x.name).join("、") + " → " + (last.dir || "")); } catch {}
    return { exported: done, count: done.length };
  },

  ordo_new_document: (a) => {
    S.pages.slice().forEach((p) => p.remove());
    S.pages.length = 0;
    const base = (String(a.title || "未命名").trim().replace(/\.ordo$/i, "") || "未命名");
    const title = base + ".ordo";
    FILE.path = null;
    FILE.name = title;
    FILE.dirty = true;
    const list = Array.isArray(a.pages) && a.pages.length ? a.pages : [null];
    for (const item of list) {
      const html = typeof item === "string" && item.trim() ? mdToHtml(item) : BLANK_PAGE_HTML;
      const el = makePageEl({ html, foot: ["ORDO / " + base, ""] });
      wrap.appendChild(el);
      S.pages.push(el);
    }
    rebuildAfterDocChange(0);
    updateDocTitle();
    return { title, pages: S.pages.length, page: S.page + 1 };
  },

  ordo_add_page: (a) => {
    const base = ($("#fname").textContent || "未命名.ordo").replace(/\.ordo$/i, "");
    const items = [];
    const pushMd = (md) => { items.push({ html: md.trim() ? mdToHtml(md) : BLANK_PAGE_HTML }); };
    if (Array.isArray(a.pages) && a.pages.length) {
      for (const it of a.pages) {
        if (it && typeof it === "object") {
          if (it.html) items.push({ html: String(it.html) });
          else pushMd(typeof it.markdown === "string" ? it.markdown : "");
        } else pushMd(String(it == null ? "" : it));
      }
    } else if (a.count != null && Number.isFinite(Number(a.count)) && Number(a.count) > 1) {
      const n = Math.max(1, Math.min(200, Math.floor(Number(a.count))));
      for (let i = 0; i < n; i++) items.push({ html: BLANK_PAGE_HTML });
    } else {
      pushMd(typeof a.markdown === "string" ? a.markdown : "");
    }
    if (items.length > 200) return { error: "一次最多批量新增 200 页（收到 " + items.length + " 页），请分批调用。" };
    let at;
    if (a.index != null && Number.isFinite(Number(a.index))) at = clampI(a.index, 1, S.pages.length + 1, S.page + 2) - 1;
    else at = S.page + 1;
    const prevPage = S.page;
    const els = items.map((it) => makePageEl({ html: it.html, foot: ["ORDO / " + base, ""] }));
    const ref = at < S.pages.length ? S.pages[at] : null;
    els.forEach((el) => { if (ref) wrap.insertBefore(el, ref); else wrap.appendChild(el); });
    S.pages.splice(at, 0, ...els);
    // 默认跳到第一张新增页；goto:false 留在原来的那一页（考虑插入位置造成的页号偏移）
    const target = a.goto === false ? (prevPage >= at ? prevPage + els.length : prevPage) : at;
    rebuildAfterDocChange(target);
    return { pages: S.pages.length, added: els.length, firstPage: at + 1, lastPage: at + els.length, current: S.page + 1 };
  },

  ordo_delete_page: (a) => {
    const idx = clampI(a.page, 1, S.pages.length, S.page + 1) - 1;
    if (S.pages.length === 1) {
      S.pages[0].querySelector(".pbody").innerHTML = BLANK_PAGE_HTML;
      rebuildAfterDocChange(0);
      return { pages: 1, page: 1, cleared: true };
    }
    S.pages[idx].remove();
    S.pages.splice(idx, 1);
    const target = Math.min(idx, S.pages.length - 1);
    rebuildAfterDocChange(target);
    return { pages: S.pages.length, page: S.page + 1, deleted: idx + 1 };
  },

  ordo_set_page_content: (a) => {
    const idx = clampI(a.page, 1, S.pages.length, S.page + 1) - 1;
    const html = typeof a.html === "string" && a.html.trim() ? a.html : (typeof a.markdown === "string" ? mdToHtml(a.markdown) : "");
    if (!html) return { error: "需要传 markdown 或 html。" };
    const pbody = S.pages[idx].querySelector(".pbody");
    pbody.innerHTML = html;
    pbody.querySelectorAll("[data-text]").forEach((n) => n.setAttribute("spellcheck", "false"));
    normalizeSteps(S.pages[idx]);
    rebuildAfterDocChange(idx);
    const text = (S.pages[idx].querySelector(".pbody").innerText || "").trim();
    return { page: idx + 1, chars: text.length };
  },

  /* ── 选区与块级局部编辑 ── */
  ordo_get_selection: () => {
    const sel = getSelectionInfo();
    const out = { ...sel };
    const pageEl = S.pages[(sel.page || 1) - 1];
    if (pageEl) {
      out.blocks = (sel.blockIds || []).map((id) => {
        const el = pageEl.querySelector('[data-block-id="' + id + '"]');
        return el ? blockSummary(el, sel.page - 1) : { blockId: id, missing: true };
      });
      if (sel.mediaId) {
        const el = [...pageEl.querySelectorAll("[data-media]")].find((e) => e.dataset.mediaId === sel.mediaId);
        if (el) out.media = blockSummary(el, sel.page - 1);
      }
      if (sel.compId) {
        const el = allCompEls(sel.page - 1).find((e) => e.dataset.compId === sel.compId);
        if (el) out.component = blockSummary(el, sel.page - 1);
      }
    }
    return out;
  },

  ordo_read_block: (a) => {
    const { idx, el } = resolveBlock(a);
    if (!el) return { error: "没找到这个块。可以先用 ordo_get_page 看 blocks 的 blockId 和 index。" };
    const sm = blockSummary(el, idx);
    if (sm.isMedia) {
      sm.srcChars = (el.dataset.src || "").length;
      sm.durSec = Number(el.dataset.durSec || 0) || 0;
      sm.poster = !!el.dataset.poster;
      return sm;
    }
    if (sm.isComponent) {
      sm.frame = el.dataset.frame || "none";
      sm.scroll = el.dataset.scroll || "inner";
      sm.interactive = el.dataset.interactive !== "0";
      sm.htmlChars = (el.dataset.html || "").length;
      if (a.includeHtml) sm.html = String(el.dataset.html || "").slice(0, 20000);
      return sm;
    }
    const clone = el.cloneNode(true);
    clone.querySelectorAll(".shown").forEach((n) => n.classList.remove("shown"));
    sm.text = (el.innerText || "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 4000);
    if (a.includeHtml) sm.html = clone.outerHTML.slice(0, 12000);
    return sm;
  },

  ordo_update_block: (a) => {
    const { idx, el } = resolveBlock(a);
    if (!el) return { error: "没找到要修改的块。先用 ordo_get_page 拿到 blockId。" };
    ensureBlockIds(S.pages[idx]);
    if (el.hasAttribute("data-media") || el.hasAttribute("data-component")) {
      return { error: el.hasAttribute("data-media") ? "这是媒体块：请用 ordo_update_media / ordo_replace_media，或 ordo_delete_media 删除。" : "这是 HTML 组件：请用 ordo_set_html / ordo_update_component，或 ordo_delete_component 删除。" };
    }
    let html = "";
    if (typeof a.html === "string" && a.html.trim()) html = a.html;
    else if (typeof a.markdown === "string" && a.markdown.trim()) html = mdToHtml(a.markdown);
    else return { error: "需要传 markdown 或 html（新的块内容）。" };
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    const nodes = [...tmp.children];
    if (!nodes.length) return { error: "新内容里没有块元素。" };
    const pbody = el.parentElement;
    const oldId = el.dataset.blockId;
    const oldStep = el.hasAttribute("data-step");
    const ref = el.nextSibling;
    pbody.removeChild(el);
    nodes.forEach((n, i) => {
      n.dataset.blockId = i === 0 && oldId ? oldId : genId("b");
      if (i === 0) {
        if (a.step === true || (a.step === undefined && oldStep)) n.setAttribute("data-step", "1");
        else n.removeAttribute("data-step");
      }
      if (n.hasAttribute("data-text") || !/^(table|pre|blockquote)$/i.test(n.tagName)) n.setAttribute("spellcheck", "false");
      pbody.insertBefore(n, ref);
    });
    afterBlockChange(idx);
    return { page: idx + 1, blockId: nodes[0].dataset.blockId, blocks: nodes.map((n) => blockSummary(n, idx)), replacedOne: true };
  },

  ordo_patch_block_text: (a) => {
    const { idx, el } = resolveBlock(a);
    if (!el) return { error: "没找到要修改的块。先用 ordo_get_page 拿到 blockId。" };
    if (el.hasAttribute("data-media") || el.hasAttribute("data-component")) return { error: "媒体块 / HTML 组件没有可改的文字。" };
    if (blockKindOf(el) === "table") return { error: "表格块请用 ordo_set_table_cell 改单元格。" };
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);
    const hasFind = typeof a.find === "string" && a.find.length > 0;
    const replacement = a.replace == null ? "" : String(a.replace);
    let changed = 0;
    if (hasFind) {
      for (const tn of textNodes) {
        if (!tn.nodeValue.includes(a.find)) continue;
        if (a.all) { const parts = tn.nodeValue.split(a.find); changed += parts.length - 1; tn.nodeValue = parts.join(replacement); }
        else { const at = tn.nodeValue.indexOf(a.find); tn.nodeValue = tn.nodeValue.slice(0, at) + replacement + tn.nodeValue.slice(at + a.find.length); changed = 1; break; }
      }
      if (!changed) return { error: "块里没有找到文字：" + a.find };
    }
    if (typeof a.append === "string" && a.append) {
      if (textNodes.length) textNodes[textNodes.length - 1].nodeValue += a.append;
      else { el.appendChild(document.createTextNode(a.append)); }
      changed++;
    }
    if (typeof a.prepend === "string" && a.prepend) {
      if (textNodes.length) textNodes[0].nodeValue = a.prepend + textNodes[0].nodeValue;
      else { el.insertBefore(document.createTextNode(a.prepend), el.firstChild); }
      changed++;
    }
    if (!changed) return { error: "没有改动：需要 find+replace，或 append / prepend。" };
    if (el.hasAttribute("data-text")) el.setAttribute("spellcheck", "false");
    afterBlockChange(idx);
    return { page: idx + 1, blockId: el.dataset.blockId, changed, text: (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 300) };
  },

  ordo_insert_block: (a) => {
    const idx = pageIdxOf(a);
    const pbody = bodyOf(idx);
    if (!pbody) return { error: "页码超出范围。" };
    let html = "";
    if (typeof a.html === "string" && a.html.trim()) html = a.html;
    else if (typeof a.markdown === "string" && a.markdown.trim()) html = mdToHtml(a.markdown);
    else if (typeof a.text === "string" && a.text.trim()) html = "<p data-text>" + escapeHtml(a.text).replace(/\n/g, "<br>") + "</p>";
    else return { error: "需要传 markdown / html / text。" };
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    const nodes = [...tmp.children];
    if (!nodes.length) return { error: "没有可插入的块。" };
    let ref = null;
    if (a.afterBlockId) {
      const after = findBlockInPage(idx, { blockId: a.afterBlockId });
      if (!after) return { error: "没有找到 afterBlockId 对应的块。" };
      ref = after.nextSibling;
    } else if (a.afterIndex != null && Number.isFinite(Number(a.afterIndex))) {
      const after = pbody.children[Number(a.afterIndex) - 1];
      if (!after) return { error: "afterIndex 超出范围（该页共 " + pbody.children.length + " 块）。" };
      ref = after.nextSibling;
    }
    nodes.forEach((n) => {
      n.dataset.blockId = genId("b");
      if (a.step === true) n.setAttribute("data-step", "1");
      n.setAttribute("spellcheck", "false");
    });
    insertNodesAt(pbody, nodes, ref, !ref);
    afterBlockChange(idx);
    const kids = [...pbody.children];
    return { page: idx + 1, inserted: nodes.map((n) => ({ blockId: n.dataset.blockId, index: kids.indexOf(n) + 1, kind: blockKindOf(n), preview: (n.innerText || "").replace(/\s+/g, " ").trim().slice(0, 50) })) };
  },

  ordo_delete_block: (a) => {
    const { idx, el } = resolveBlock(a);
    if (!el) return { error: "没找到要删除的块。先用 ordo_get_page 拿到 blockId。" };
    if (el.hasAttribute("data-media")) return { error: "这是媒体块：请用 ordo_delete_media。" };
    if (el.hasAttribute("data-component")) return { error: "这是 HTML 组件：请用 ordo_delete_component。" };
    const sm = blockSummary(el, idx);
    el.remove();
    if (S.sel) S.sel = null;
    afterBlockChange(idx);
    return { page: idx + 1, deleted: sm, remaining: bodyOf(idx).children.length };
  },

  ordo_move_block: (a) => {
    const { idx, el } = resolveBlock(a);
    const pbody = bodyOf(idx);
    if (!el || !pbody) return { error: "没找到要移动的块。" };
    const kids = [...pbody.children];
    const from = kids.indexOf(el);
    let to = from;
    if (a.dir === "up") to = Math.max(0, from - 1);
    else if (a.dir === "down") to = Math.min(kids.length - 1, from + 1);
    else if (a.to != null && Number.isFinite(Number(a.to))) to = clampI(a.to, 1, kids.length, from + 1) - 1;
    else return { error: "需要传 dir: \"up\" / \"down\"，或 to（新位置，从 1 开始）。" };
    const rest = kids.filter((k) => k !== el);
    const ref = rest[to] || null;
    if (ref === el) return { page: idx + 1, index: from + 1, unchanged: true };
    pbody.insertBefore(el, ref);
    afterBlockChange(idx);
    return { page: idx + 1, blockId: el.dataset.blockId, index: [...pbody.children].indexOf(el) + 1, from: from + 1 };
  },

  ordo_duplicate_block: (a) => {
    const { idx, el } = resolveBlock(a);
    const pbody = bodyOf(idx);
    if (!el || !pbody) return { error: "没找到要复制的块。" };
    const copy = el.cloneNode(true);
    copy.dataset.blockId = genId("b");
    if (copy.hasAttribute("data-media")) copy.dataset.mediaId = genId("m");
    if (copy.hasAttribute("data-component")) copy.dataset.compId = genId("c");
    copy.querySelectorAll("[data-block-id]").forEach((n) => { n.dataset.blockId = genId("b"); });
    pbody.insertBefore(copy, el.nextSibling);
    afterBlockChange(idx);
    return { page: idx + 1, source: el.dataset.blockId, copy: blockSummary(copy, idx) };
  },

  ordo_set_block_step: (a) => {
    const { idx, el } = resolveBlock(a);
    if (!el) return { error: "没找到这个块。" };
    if (el.hasAttribute("data-media") || el.hasAttribute("data-component")) return { error: "媒体块 / HTML 组件不能设为步进项。" };
    if (a.on) el.setAttribute("data-step", "1"); else el.removeAttribute("data-step");
    afterBlockChange(idx);
    const steps = pageSteps(S.pages[idx]);
    return { page: idx + 1, blockId: el.dataset.blockId, step: a.on ? steps.indexOf(el) + 1 : 0, steps: steps.length };
  },

  ordo_set_table_cell: (a) => {
    const { idx, el } = resolveBlock(a);
    if (!el) return { error: "没找到表格块。" };
    if (el.tagName.toLowerCase() !== "table") return { error: "这个块不是表格（当前是 " + blockKindOf(el) + "）。" };
    const tr = el.querySelectorAll("tr")[Number(a.row) - 1];
    const td = tr ? tr.children[Number(a.col) - 1] : null;
    if (!td) return { error: "单元格不存在：row=" + a.row + " col=" + a.col + "。" };
    td.textContent = String(a.text == null ? "" : a.text);
    afterBlockChange(idx);
    return { page: idx + 1, blockId: el.dataset.blockId, row: a.row, col: a.col, text: td.textContent };
  },

  /* ── 媒体管理 ── */
  ordo_list_media: (a) => {
    const only = a.page != null ? pageIdxOf(a) : -1;
    const out = [];
    S.pages.forEach((p, i) => {
      if (only >= 0 && i !== only) return;
      mediaElsOf(i).forEach((el, k) => {
        const sm = blockSummary(el, i);
        out.push({ ...sm, indexOnPage: k + 1, durSec: Number(el.dataset.durSec || 0) || undefined, poster: !!el.dataset.poster });
      });
    });
    return { count: out.length, media: out };
  },

  ordo_delete_media: (a) => {
    const idx = pageIdxOf(a);
    const pbody = bodyOf(idx);
    if (!pbody) return { error: "页码超出范围。" };
    if (a.all) {
      const els = mediaElsOf(idx);
      if (!els.length) return { error: "第 " + (idx + 1) + " 页没有媒体块。" };
      els.forEach((el) => el.remove());
      S.sel = null;
      afterBlockChange(idx);
      return { page: idx + 1, deleted: els.length, remaining: mediaElsOf(idx).length };
    }
    const { idx: ti, el } = resolveMediaTarget(a);
    if (!el) return { error: "没有找到要删除的媒体块。可先用 ordo_list_media 查看 mediaId。" };
    const sm = blockSummary(el, ti);
    el.remove();
    S.sel = null;
    afterBlockChange(ti);
    return { page: ti + 1, deleted: sm, remaining: mediaElsOf(ti).length, remainingIds: mediaElsOf(ti).map((e) => e.dataset.mediaId) };
  },

  ordo_update_media: (a) => {
    const { idx, el } = resolveMediaTarget(a);
    if (!el) return { error: "没有找到媒体块。可先用 ordo_list_media 查看 mediaId。" };
    const cb = contentBox();
    const cur = rectOf(el);
    const w = clampN(a.w, 60, cb.w, cur.w);
    const h = clampN(a.h, 40, cb.h, cur.h);
    const x = clampN(a.x, S.m.x, Math.max(S.m.x, S.pw - S.m.r - w), cur.x);
    const y = clampN(a.y, S.m.y, Math.max(S.m.y, S.ph - S.m.b - h), cur.y);
    el.style.left = x + "px"; el.style.top = y + "px"; el.style.width = w + "px"; el.style.height = h + "px";
    if (typeof a.name === "string") el.dataset.name = a.name;
    afterBlockChange(idx);
    return { page: idx + 1, mediaId: el.dataset.mediaId, name: el.dataset.name || "", ...rectOf(el) };
  },

  ordo_replace_media: async (a) => {
    if (!a.src) return { error: "需要传 src（新的本机媒体绝对路径或 http 地址）。" };
    if (!ORDO || !ORDO.file || !ORDO.file.mediaSrc) return { error: "当前不在 Electron 环境里，无法读取本机媒体。" };
    const { idx, el } = resolveMediaTarget(a);
    if (!el) return { error: "没有找到要替换的媒体块。可先用 ordo_list_media 查看 mediaId。" };
    const r = await ORDO.file.mediaSrc(String(a.src));
    if (!r || !r.ok) return { error: (r && r.error && r.error.message) || "读取新媒体失败" };
    const kind = r.data.kind;
    const info = await inspectMedia(r.data.src, kind);
    el.dataset.kind = kind;
    el.dataset.src = r.data.src;
    el.dataset.name = a.name || r.data.name || "";
    if (info.poster) el.dataset.poster = info.poster; else el.removeAttribute("data-poster");
    el.dataset.durSec = String(info.dur || 0);
    el.dataset.dur = info.dur ? fmtDur(info.dur) : "";
    if (a.fit && info.w && info.h) {
      const cb = contentBox();
      const w = clampN(parseFloat(el.style.width), 60, cb.w, 320);
      const h = clampN(Math.round(w * info.h / info.w), 40, cb.h, 200);
      el.style.width = w + "px"; el.style.height = h + "px";
    }
    const pos = rectOf(el);
    el.style.left = clampN(pos.x, S.m.x, Math.max(S.m.x, S.pw - S.m.r - pos.w), pos.x) + "px";
    el.style.top = clampN(pos.y, S.m.y, Math.max(S.m.y, S.ph - S.m.b - pos.h), pos.y) + "px";
    fillMedia(el);
    afterBlockChange(idx);
    return { page: idx + 1, mediaId: el.dataset.mediaId, kind, name: el.dataset.name, ...rectOf(el), poster: !!el.dataset.poster, duration: info.dur ? fmtDur(info.dur) : undefined };
  },

  ordo_set_media_poster: async (a) => {
    const { idx, el } = resolveMediaTarget(a);
    if (!el) return { error: "没有找到媒体块。可先用 ordo_list_media 查看 mediaId。" };
    if (el.dataset.kind !== "video") return { error: "只有视频媒体块可以重新截取封面。" };
    const src = el.dataset.src || "";
    if (!src) return { error: "这个视频块没有内嵌视频源（占位块）。" };
    const info = await inspectMedia(src, "video", a.time != null ? Number(a.time) : 0.15);
    if (!info.poster) return { error: "截取封面失败（视频可能尚未加载或在所给时间点没有画面）。" };
    el.dataset.poster = info.poster;
    fillMedia(el);
    afterBlockChange(idx);
    return { page: idx + 1, mediaId: el.dataset.mediaId, poster: true, time: a.time != null ? Number(a.time) : 0.15 };
  },

  /* ── HTML 原生交互组件 ── */
  ordo_insert_html: (a) => {
    if (typeof a.html !== "string" || !a.html.trim()) return { error: "需要传 html（HTML 片段或完整页面）。" };
    const idx = pageIdxOf(a);
    if (!S.pages[idx]) return { error: "页码超出范围。" };
    const cb = contentBox();
    const w = a.w != null ? Number(a.w) : Math.min(480, cb.w);
    const h = a.h != null ? Number(a.h) : Math.min(320, cb.h);
    const rc = compRectClamp(null, a.x, a.y, w, h);
    const el = insertComponent({
      page: idx, html: a.html, title: a.title || "HTML 组件",
      x: rc.x, y: rc.y, w: rc.w, h: rc.h,
      frame: a.frame === "card" ? "card" : "none",
      scroll: a.scroll === "none" ? "none" : "inner",
      interactive: a.interactive === false ? false : true,
    }, true);
    if (!el) return { error: "插入组件失败。" };
    afterBlockChange(idx);
    return {
      page: idx + 1, compId: el.dataset.compId, blockId: el.dataset.blockId, title: el.dataset.title,
      ...rectOf(el), frame: el.dataset.frame, scroll: el.dataset.scroll, interactive: el.dataset.interactive !== "0",
      count: allCompEls(idx).length,
    };
  },

  ordo_insert_html_page: async (a) => {
    if (!a.path) return { error: "需要传 path（本机 .html 文件绝对路径）。" };
    if (!ORDO || !ORDO.file || !ORDO.file.readText) return { error: "当前不在 Electron 环境里，无法读取本机文件。" };
    const r = await ORDO.file.readText(String(a.path));
    if (!r || !r.ok) return { error: (r && r.error && r.error.message) || "读取 HTML 文件失败" };
    const res = EXEC.ordo_insert_html({ ...a, html: r.data.html, title: a.title || r.data.name.replace(/\.html?$/i, "") });
    if (res && !res.error) { res.source = r.data.name; res.bytes = r.data.bytes; }
    return res;
  },

  ordo_set_html: (a) => {
    if (typeof a.html !== "string") return { error: "需要传 html。" };
    const { idx, el } = resolveComp(a);
    if (!el) return { error: "没有找到 HTML 组件。可先用 ordo_list_components 查看 compId。" };
    el.dataset.html = a.html;
    fillComponent(el);
    afterBlockChange(idx);
    return { page: idx + 1, compId: el.dataset.compId, title: el.dataset.title, chars: a.html.length };
  },

  ordo_get_html: (a) => {
    const { idx, el } = resolveComp(a);
    if (!el) return { error: "没有找到 HTML 组件。可先用 ordo_list_components 查看 compId。" };
    return {
      page: idx + 1, compId: el.dataset.compId, blockId: el.dataset.blockId, title: el.dataset.title,
      ...rectOf(el), frame: el.dataset.frame, scroll: el.dataset.scroll, interactive: el.dataset.interactive !== "0",
      html: String(el.dataset.html || ""),
    };
  },

  ordo_list_components: (a) => {
    const only = a.page != null ? pageIdxOf(a) : -1;
    const out = [];
    S.pages.forEach((p, i) => {
      if (only >= 0 && i !== only) return;
      allCompEls(i).forEach((el, k) => {
        out.push({ page: i + 1, indexOnPage: k + 1, compId: el.dataset.compId, blockId: el.dataset.blockId, title: el.dataset.title, ...rectOf(el), frame: el.dataset.frame, scroll: el.dataset.scroll, interactive: el.dataset.interactive !== "0", chars: (el.dataset.html || "").length });
      });
    });
    return { count: out.length, components: out };
  },

  ordo_update_component: (a) => {
    const { idx, el } = resolveComp(a);
    if (!el) return { error: "没有找到 HTML 组件。可先用 ordo_list_components 查看 compId。" };
    const cur = rectOf(el);
    const rc = compRectClamp(el, a.x != null ? Number(a.x) : cur.x, a.y != null ? Number(a.y) : cur.y, a.w != null ? Number(a.w) : cur.w, a.h != null ? Number(a.h) : cur.h);
    el.style.left = rc.x + "px"; el.style.top = rc.y + "px"; el.style.width = rc.w + "px"; el.style.height = rc.h + "px";
    let refill = false;
    if (typeof a.title === "string") el.dataset.title = a.title;
    if (a.frame === "none" || a.frame === "card") { el.dataset.frame = a.frame; }
    if (a.scroll === "inner" || a.scroll === "none") { el.dataset.scroll = a.scroll; refill = true; }
    if (typeof a.interactive === "boolean") { el.dataset.interactive = a.interactive ? "1" : "0"; refill = true; }
    if (refill) fillComponent(el);
    afterBlockChange(idx);
    return { page: idx + 1, compId: el.dataset.compId, title: el.dataset.title, ...rectOf(el), frame: el.dataset.frame, scroll: el.dataset.scroll, interactive: el.dataset.interactive !== "0" };
  },

  ordo_delete_component: (a) => {
    const idx = pageIdxOf(a);
    if (a.all) {
      const els = allCompEls(idx);
      if (!els.length) return { error: "第 " + (idx + 1) + " 页没有 HTML 组件。" };
      els.forEach((el) => el.remove());
      S.sel = null;
      afterBlockChange(idx);
      return { page: idx + 1, deleted: els.length, remaining: allCompEls(idx).length };
    }
    const { idx: ti, el } = resolveComp(a);
    if (!el) return { error: "没有找到要删除的 HTML 组件。可先用 ordo_list_components 查看 compId。" };
    const sm = blockSummary(el, ti);
    el.remove();
    S.sel = null;
    afterBlockChange(ti);
    return { page: ti + 1, deleted: sm, remaining: allCompEls(ti).length, remainingIds: allCompEls(ti).map((e) => e.dataset.compId) };
  },

  ordo_reload_component: (a) => {
    const idx = pageIdxOf(a);
    let els = [];
    if (a.compId) {
      const { el } = resolveComp(a);
      if (el) els = [el];
    } else els = allCompEls(idx);
    if (!els.length) return { error: "没有找到 HTML 组件。" };
    els.forEach((el) => fillComponent(el));
    return { page: idx + 1, reloaded: els.length, ids: els.map((e) => e.dataset.compId) };
  },

  sys_shell: async (a) => {
    if (!ORDO || !ORDO.sys) return { error: "当前不在 Electron 环境里，不能执行命令。" };
    if (!a.command) return { error: "command 不能为空。" };
    const r = await ORDO.sys.shell({
      command: String(a.command),
      cwd: a.cwd != null ? String(a.cwd) : undefined,
      timeoutMs: a.timeout_ms != null ? Number(a.timeout_ms) : undefined,
      cancelId: CHAT.reqId || undefined,
    });
    if (!r || !r.ok) return { error: (r && r.error && r.error.message) || "命令执行失败" };
    return r.data;
  },

  sys_open: async (a) => {
    if (!ORDO || !ORDO.sys) return { error: "当前不在 Electron 环境里，不能打开本机应用。" };
    const r = await ORDO.sys.open(String(a.target || ""));
    if (!r || !r.ok) return { error: (r && r.error && r.error.message) || "打开失败" };
    return r.data;
  },

  sys_view_image: async (a) => {
    if (!visionEnabled()) return { error: "当前模型没有开启图片理解（视觉）。请让用户点右上角模型连接 → 勾选「支持图片理解（视觉）」→ 保存后再调用。" };
    if (!ORDO || !ORDO.sys || !ORDO.sys.readImage) return { error: "当前环境不支持读取图片文件。" };
    if (!a.path) return { error: "path 不能为空（传图片文件的绝对路径）。" };
    const r = await ORDO.sys.readImage(String(a.path));
    if (!r || !r.ok) return { error: (r && r.error && r.error.message) || "读取图片失败" };
    const d = r.data || {};
    if (!d.src) return { error: "读取图片失败：" + (d.error || d.path || "") };
    const comp = await compressImageData(d.src, 1600, 0.85);
    if (!comp) return { error: "图片解码失败：" + (d.name || d.path || "") };
    const note = a.note ? String(a.note) : "";
    CHAT.pendingImages.push({ dataUrl: comp.dataUrl, name: d.name || "image", label: "AI 查看了图片 · " + (d.name || "image") + (note ? "（" + note + "）" : "") });
    return { ok: true, name: d.name, path: d.path, mime: d.mime, bytes: d.bytes, size: [comp.w, comp.h], note: "图片已附在上方（作为下一条视觉消息），你马上就能看到它，直接继续回答即可。" + (note ? "你想看的重点：" + note : "") };
  },

  ordo_view_media: async (a) => {
    if (!visionEnabled()) return { error: "当前模型没有开启图片理解（视觉）。请让用户点右上角模型连接 → 勾选「支持图片理解（视觉）」→ 保存后再调用。" };
    const idx = a.page != null ? Math.max(0, Math.min(S.pages.length - 1, Number(a.page) - 1)) : S.page;
    const pg = S.pages[idx];
    if (!pg) return { error: "页码超出范围。" };
    const medias = [...pg.querySelectorAll(".media")];
    if (!medias.length) return { error: "第 " + (idx + 1) + " 页没有媒体块。" };
    let el = null;
    if (a.mediaId) el = medias.find((m) => m.dataset.mediaId === String(a.mediaId)) || null;
    else if (a.index != null) el = medias[Number(a.index) - 1] || null;
    else el = medias.find((m) => m.classList.contains("selected") && m.dataset.kind === "image") || medias.find((m) => m.dataset.kind === "image") || null;
    if (!el) return { error: "没有找到指定的媒体块。" };
    if (el.dataset.kind !== "image") return { error: "只能查看图片类型的媒体块（这个是 " + (el.dataset.kind || "media") + "）。视频可以先用 ordo_set_media_poster 截一帧封面，但它不是图片媒体。" };
    let src = el.dataset.src || "";
    if (!src) { const im = el.querySelector("img"); if (im) src = im.getAttribute("src") || im.src || ""; }
    if (!src) return { error: "这个图片媒体块里没有拿到图片数据。" };
    const comp = await compressImageData(src, 1600, 0.85);
    if (!comp) return { error: "图片解码失败。" };
    const name = el.dataset.name || el.dataset.mediaId || "image";
    CHAT.pendingImages.push({ dataUrl: comp.dataUrl, name, label: "AI 查看了文档图片 · " + name + "（第 " + (idx + 1) + " 页）" });
    return { ok: true, page: idx + 1, mediaId: el.dataset.mediaId || "", name, size: [comp.w, comp.h], note: "图片已附在上方（作为下一条视觉消息），你马上就能看到它，直接继续回答即可。" };
  },
};

const READ_ONLY_TOOLS = new Set([
  "ordo_get_state", "ordo_get_page", "ordo_check", "ordo_goto", "ordo_next", "ordo_prev",
  "ordo_set_mode", "ordo_set_edit", "ordo_set_panel", "ordo_step", "sys_shell", "sys_open",
  "ordo_get_selection", "ordo_read_block", "ordo_list_media", "ordo_list_components", "ordo_get_html",
  "ordo_export", "sys_view_image", "ordo_view_media",
]);

async function execTool(name, args) {
  const fn = EXEC[name];
  if (!fn) return { error: "未知工具：" + name };
  const r = await fn(args || {});
  if (!READ_ONLY_TOOLS.has(name)) markDirty();
  refreshDiag(false);
  return r;
}

/* ═══════════════ 富文本轻渲染（流式输出用） ═══════════════ */

function renderRich(src) {
  let t = escapeHtml(String(src || ""));
  const blocks = [];
  t = t.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_m, code) => {
    blocks.push("<pre><code>" + code.replace(/\n$/, "") + "</code></pre>");
    return "\u0000" + (blocks.length - 1) + "\u0000";
  });
  t = t.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  t = t.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  t = t.replace(/^#{1,6}\s+(.+)$/gm, "<strong>$1</strong>");
  const lines = t.split("\n");
  let out = "", inList = false, para = [];
  const flushPara = () => { if (para.length) { out += "<p>" + para.join("<br>") + "</p>"; para = []; } };
  const closeList = () => { if (inList) { out += "</ul>"; inList = false; } };
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const ph = line.match(/^\u0000(\d+)\u0000$/);
    if (ph) { flushPara(); closeList(); out += blocks[+ph[1]]; continue; }
    if (!line.trim()) { flushPara(); closeList(); continue; }
    const li = line.match(/^\s*(?:[-*•]|\d+[.、)])\s+(.*)$/);
    if (li) { flushPara(); if (!inList) { out += "<ul>"; inList = true; } out += "<li>" + li[1] + "</li>"; continue; }
    para.push(line);
  }
  flushPara(); closeList();
  return out;
}

/* ═══════════════ 系统提示与请求 ═══════════════ */

function systemPrompt() {
  const st = EXEC.ordo_get_state();
  const plat = (ORDO && ORDO.platform) || "darwin";
  const platformName = plat === "win32" ? "Windows" : plat === "linux" ? "Linux" : "macOS";
  const shellName = plat === "win32" ? "PowerShell" : plat === "linux" ? "bash" : "zsh";
  const mediaDesc = st.media.length
    ? st.media.map((p) => "第 " + p.page + " 页 " + p.blocks.map((b) => "[" + (b.mediaId || "") + " " + b.name + " " + b.kind + " " + b.x + "," + b.y + " " + b.w + "×" + b.h + "]").join("、")).join("；")
    : "无";
  const compDesc = st.components.length
    ? st.components.map((p) => "第 " + p.page + " 页 " + p.blocks.map((b) => "[" + b.compId + " " + b.title + " " + b.x + "," + b.y + " " + b.w + "×" + b.h + " frame=" + b.frame + " scroll=" + b.scroll + "]").join("、")).join("；")
    : "无";
  const pageDesc = st.pageList.map((p) => "第" + p.page + "页(" + p.chars + "字" + (p.media ? "，媒体块" + p.media : "") + (p.components ? "，组件" + p.components : "") + (p.steps ? "，步进" + p.steps : "") + ")").join("、");
  let selDesc = "无";
  try {
    const sel = getSelectionInfo();
    if (sel && (sel.blockIds.length || sel.mediaId || sel.compId || sel.text)) {
      const parts = ["第 " + sel.page + " 页"];
      if (sel.blockIds.length) parts.push("blockIds=" + sel.blockIds.join(","));
      if (sel.mediaId) parts.push("mediaId=" + sel.mediaId);
      if (sel.compId) parts.push("compId=" + sel.compId);
      if (sel.text) parts.push("文字=\"" + sel.text.slice(0, 200) + "\"");
      selDesc = parts.join(" ");
    }
  } catch {}
  return [
    "你是 ORDO 的 AI 编辑与操作代理：住在文档界面右侧，通过工具操控这份文档、这个界面，以及用户这台 " + platformName + " 电脑。只做确实调用工具做到的事，不要假装。",
    "",
    "行为规范：",
    "01 忠实于意图：执行用户想要的结果，不是字面措辞；歧义先问，不要猜着改。",
    "02 可归因：说明改了哪里、为什么。",
    "03 不静默覆盖：用户手改过的内容不要擅自重写。",
    "04 声明不确定：不知道就说不知道，不编数据。",
    "05 人保留最终决定权：破坏性操作先提案（用户已明确要求的清空/删除除外）。",
    "06 说明做了什么：操作后用一两句中文说结果，不复述过程。",
    "07 权限逐级申请：读 → 编辑 → 改结构 → 导出 → 操作本机。",
    "",
    "文档工具（ordo_*）：ordo_get_state / ordo_get_page 读状态和页面文字（blocks 带稳定 blockId）；ordo_get_selection 读用户当前选中的块/文字/媒体/组件；ordo_goto / ordo_next / ordo_prev 翻页；ordo_set_mode 切换编辑/运行；ordo_set_edit 开关编辑；ordo_set_panel 开关面板；ordo_check 做几何检查。",
    "局部修改优先块级工具（不要动辄重写整页）：ordo_read_block 读一块；ordo_update_block 整块替换（单个标题/段落/列表/表格）；ordo_patch_block_text 只改块里个别文字（find+replace / append / prepend）；ordo_insert_block 插入新块（afterBlockId/afterIndex 定位）；ordo_delete_block 删单块；ordo_move_block / ordo_duplicate_block 移动复制；ordo_set_block_step 设/取消步进；ordo_set_table_cell 改单元格。只有用户明确要求整页重写时才用 ordo_set_page_content。",
    "媒体：ordo_insert_media({page, src:\"/绝对路径/xx.mp4\"}) 插入真实图片/视频/音频（文件内嵌进 .ordo，视频自动截首帧做封面，不传 w/h 按比例定尺寸）；ordo_list_media 列出媒体（拿 mediaId）；ordo_delete_media 只删指定媒体（mediaId / name / index / all）；ordo_update_media 改位置尺寸；ordo_replace_media 换文件；ordo_set_media_poster 重新截封面（time 秒）。AI 不知道路径时先用 sys_shell 的 find / mdfind（或 Windows 的 dir /s、Linux 的 find）找。",
    "HTML 原生交互组件：ordo_insert_html({page, html, x,y,w,h,title,frame:\"none\"|\"card\",scroll:\"inner\"|\"none\",interactive}) 在页面上放一个沙盒 iframe 小窗——透明底、默认无边框无阴影、无缝贴底板，可滚动、可点击/输入/拖动（HTML 片段或完整页面，可带 style/script；不能访问本机文件与 Electron）；ordo_insert_html_page({path}) 从本机 .html 文件插入；ordo_list_components / ordo_get_html 查看；ordo_set_html 改内部 HTML；ordo_update_component 改位置尺寸/边框/滚动/交互；ordo_delete_component 删除；ordo_reload_component 重载。用户要「HTML 渲染进来 / 交互小窗 / 可滑动操作的区域」就用它，不要整页重写。",
    "新建与改结构：ordo_new_document 在当前窗口把整份文档清空重来（不是新窗口）——用户说「新建文档 / 全部清掉 / 重开一份」就调用它，可以直接带 title 和 pages（每页一段 Markdown）；ordo_add_page 加页——要建多页时用批量：pages:['第1页Markdown','第2页Markdown',…] 一次建好，或 count:N 批量加 N 张空白页（一次最多 200 页），不要一页一页反复调用；ordo_delete_page 删页（默认当前页）；ordo_set_page_content 才会重写整页正文。被清掉的旧文档不可恢复，除非用户明确要求。",
    "页内步进动画（像 PPT，单页里点一下出一项，不必换页）：Markdown 里行首写「++ 」的段落/列表项/标题 = 步进项，例如 pages:[\"# 标题\\n总在这一行的说明\\n++ 第一次点击出现\\n++ 第二次点击出现\"]；已有页面用 ordo_set_steps({page, steps:[2,3]}) 按 ordo_get_page 的 blocks index 标记，或 \"all\" / \"none\"；运行模式下按 → / 空格 / 点页面 = 先逐步揭示本页步进项、全显示完再翻下一页，← = 先收一步、没有则回上一页；ordo_step({action:\"next|prev|reset|all\"}) 也能控制；进入运行模式后步进归零。",
    "页面尺寸 / 比例：ordo_set_page_size({preset:\"16:9\"}) 等——a4 / a4landscape / a3 / a5 / 16:9 / 4:3 / 1:1 / 9:16，或 width+height 任意像素，可带 margin；用户说「改成 16:9 / 横版 / 幻灯片比例 / 改页面大小」就直接调用，不用问。改尺寸后版心、检查器、媒体落位都会按新尺寸计算；改完若检查器报裁切/溢出，用 ordo_check 看结果并处理（例如拆页或缩小媒体）。",
    "导出文件：ordo_export({format:\"ordo\"|\"app\"|\"exe\"|\"pdf\"|\"html\"|\"markdown\"|\"docx\"|\"pptx\"|\"xlsx\", path?, dir?, filename?, formats?}) 直接把当前文档导出成文件（不弹保存对话框），默认 format 是 ordo（独立 .ordo 文档）——用户说「导出 / 导出到桌面 / 给我一份文件 / 发给我」就直接调用，不要只描述步骤；用户要「双击就能打开、不用装 ORDO / 发给别人看 / 独立应用」时：macOS 用 app（生成 .app，非 Mac 环境生成 .app.zip），Windows 用 exe（生成 xxx-Windows.zip，解压双击 exe）；不传路径时导出到当前 .ordo 同目录（未保存的文档导出到桌面），传 path 可指定绝对路径文件或已存在目录（支持 ~/Desktop），也可 dir+filename；formats 数组可一次导出多种；返回里带文件绝对路径，可直接告诉用户或再 sys_open 打开。",
    "电脑工具（sys_*）：sys_shell 在这台 " + platformName + " 上执行命令行（" + shellName + "，默认 cwd 是主目录，返回 exitCode / stdout / stderr），可读写文件、装包、跑脚本、调用系统命令；sys_open 用系统默认方式打开网址或本机文件/文件夹。需要本机操作就直接调用，不要只描述步骤。",
    "视觉能力：当前模型" + (visionEnabled() ? "已开启图片理解。" : "未开启图片理解（仍可用 sys_view_image / ordo_view_media，但会报错提示用户去连接设置勾选「支持图片理解（视觉）」）。") + "用户说「看这张图 / 这个文件里的图 / 截图里是什么 / 帮我按图里内容做」时：给的是本机文件路径就用 sys_view_image({path})；说的是文档里的图片媒体就 ordo_view_media({page, mediaId|index})；没有现成文件时可用 sys_shell 截图（如 macOS:screencapture -x /tmp/ordo-shot.png、Windows/Linux 用对应截图命令）再 sys_view_image 查看。调用后工具会把图片附成下一条视觉消息，你随后就能直接看到图片内容并回答/操作。用户发来的消息里也可能直接带图片（多模态），直接看图作答即可。不要假装看过没看过的图片。",
    "",
    "工作约束：修改已有内容时优先用块级/媒体/组件工具做局部修改，不要用 ordo_set_page_content 整页重写；任何几何变化（插入、移动、缩放媒体块或组件、改页面尺寸）之后必须调用 ordo_check 验证，有问题就修复。回答简洁，中文，不超过 120 字。",
    "",
    "当前状态：共 " + st.pages + " 页，当前在第 " + st.page + " 页，模式 " + st.mode + "，编辑" + (st.editing ? "开" : "关") + "。页面尺寸 " + st.pageSize.preset + " " + st.pageSize.w + "×" + st.pageSize.h + "，版心 [" + st.contentBox.x + ", " + st.contentBox.y + ", " + st.contentBox.w + "×" + st.contentBox.h + "]。当前页步进已显示 " + st.revealed + " 项。页面：" + pageDesc + "（括号里的步进=本页步进项数）。媒体块：" + mediaDesc + "。HTML 组件：" + compDesc + "。用户当前选区/选中：" + selDesc + "。",
  ].join("\n");
}

function previewArgs(args) {
  try {
    const s = JSON.stringify(args || {});
    return s === "{}" ? "" : s.length > 110 ? s.slice(0, 108) + "…" : s;
  } catch { return ""; }
}
function previewResult(r) {
  try {
    const s = typeof r === "string" ? r : JSON.stringify(r);
    return s.length > 260 ? s.slice(0, 258) + "…" : s;
  } catch { return String(r); }
}

function appendTool(toolsEl, name, args, result) {
  const d = document.createElement("div");
  d.className = "tool";
  const raw = String(name || "");
  const ns = raw.startsWith("sys_") ? "sys" : "ordo";
  const short = raw.replace(/^(ordo|sys)_/, "");
  d.innerHTML = "<b>▸</b> " + ns + "." + escapeHtml(short) + "(" + escapeHtml(previewArgs(args)) + ")\n  " + escapeHtml(previewResult(result));
  toolsEl.appendChild(d);
}

function streamOnce(m, ctx) {
  return new Promise((resolve) => {
    const rid = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : "req_" + Date.now() + "_" + Math.random().toString(36).slice(2);
    CHAT.reqId = rid;
    let text = "", reasoning = "", finished = false;
    const bodyEl = m.querySelector(".body");
    const reasonEl = m.querySelector(".reason");
    const finish = (payload) => {
      if (finished) return;
      finished = true;
      off();
      if (CHAT.cancelStream === cancel) CHAT.cancelStream = null;
      resolve(payload);
    };
    // 点暂停时立即结束这一轮流式等待（不等网络层慢慢超时），底层请求同时通过 IPC 中止
    const cancel = () => finish({ text, reasoning, toolCalls: [], error: { code: "aborted", message: "已停止。" } });
    CHAT.cancelStream = cancel;
    const off = ORDO.chat.onEvent((msg) => {
      if (!msg || msg.requestId !== rid) return;
      const ev = msg.event || {};
      if (ev.type === "text") {
        text += ev.delta;
        bodyEl.style.display = "";
        bodyEl.innerHTML = renderRich(text) + '<span class="cursor"></span>';
        scrollFeed();
      } else if (ev.type === "reasoning") {
        reasoning += ev.delta;
        reasonEl.style.display = "";
        reasonEl.textContent = reasoning;
        reasonEl.scrollTop = reasonEl.scrollHeight;
        scrollFeed();
      } else if (ev.type === "done") {
        finish({ text, reasoning, toolCalls: ev.toolCalls || [], error: null });
      } else if (ev.type === "error") {
        finish({ text, reasoning, toolCalls: [], error: ev.error || { message: "未知错误" } });
      }
    });
    ORDO.chat.start({
      requestId: rid,
      messages: [{ role: "system", content: systemPrompt() }, ...(ctx || CHAT.history)],
      tools: TOOLS,
    }).then((r) => {
      if (r && r.ok === false) finish({ text, reasoning, toolCalls: [], error: r.error || { message: "请求没有发起" } });
    }).catch((e) => {
      finish({ text, reasoning, toolCalls: [], error: { code: "internal", message: String((e && e.message) || e) } });
    });
  });
}

const ICON_SEND = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V3.2"/><path d="M3.6 7.4 8 3l4.4 4.4"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="4" y="3" width="3" height="10" rx="1.2"/><rect x="9" y="3" width="3" height="10" rx="1.2"/></svg>';

function setBusy(b) {
  const btn = $("#btnSend");
  btn.innerHTML = b ? ICON_PAUSE : ICON_SEND;
  btn.classList.toggle("stop", b);
  btn.title = b ? "暂停 / 打断 AI" : "发送（⏎）";
  btn.setAttribute("aria-label", b ? "暂停 / 打断 AI" : "发送");
}

/* ═══════════════ 上下文管理 & 每个文档一份对话 ═══════════════
   - CHAT.history 保存完整对话（API 消息格式），随文档持久化到 userData/chats/（不进 .ordo，不随导出带走）
   - buildContext() 每次请求前按字符预算折叠较早轮次，并保证 assistant(tool_calls) 与 tool 结果成对，避免接口报错
   ═══════════════════════════════════════════════════════════════════ */
const CONTEXT_BUDGET_CHARS = 48000;   // 每次请求带给模型的历史字符预算（约 2 万 token 量级，中文可放宽）
const TOOL_RESULT_CLAMP = 4000;       // 单条工具结果在上下文里的最大字符数（完整结果仍保存在本地历史里）
let chatSeq = 0;

function convLabel(c, all) {
  let t = String(c.title || "").replace(/\s+/g, " ").trim();
  if (!t) {
    const empties = (all || CHAT.convs || []).filter((x) => !String(x.title || "").trim());
    const idx = empties.findIndex((x) => x.id === c.id);
    t = empties.length > 1 && idx >= 0 ? "新对话 " + (idx + 1) : "新对话";
  }
  return t.length > 24 ? t.slice(0, 23) + "…" : t;
}

/* 顶部「对话下拉框 + 新对话」：一个文件里可有多份互相独立的对话 */
function renderConvBar() {
  const sel = document.getElementById("convSel");
  if (!sel) return;
  const list = [...(CHAT.convs || [])].sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  sel.innerHTML = "";
  if (!list.length) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = "新对话";
    sel.appendChild(o);
    return;
  }
  for (const c of list) {
    const o = document.createElement("option");
    o.value = c.id;
    o.textContent = convLabel(c, list);
    if (c.id === CHAT.activeId) o.selected = true;
    sel.appendChild(o);
  }
  sel.value = CHAT.activeId || list[0].id;
  sel.title = "切换这个文件里的对话（共 " + list.length + " 个，互不共享记忆）";
}

function applyChatState(d) {
  if (!d) return;
  if (Array.isArray(d.conversations)) CHAT.convs = d.conversations;
  if (d.activeId) CHAT.activeId = d.activeId;
  CHAT.history = Array.isArray(d.history) ? d.history : [];
  renderConvBar();
  renderChatHistory();
}

function persistChat() {
  if (!ORDO || !ORDO.file || !ORDO.file.chatSave) return Promise.resolve();
  return ORDO.file.chatSave(CHAT.key, CHAT.history, CHAT.activeId).then((r) => {
    if (r && r.ok && r.data) {
      if (Array.isArray(r.data.conversations)) { CHAT.convs = r.data.conversations; renderConvBar(); }
      if (r.data.activeId) CHAT.activeId = r.data.activeId;
    }
  }).catch(() => {});
}

/* 让正在跑的 AI 停下来（为切换/新建对话腾出安全的时机） */
async function stopBusyForSwitch() {
  if (!CHAT.busy) return;
  CHAT.aborted = true;
  if (ORDO && CHAT.reqId) ORDO.chat.abort(CHAT.reqId);
  if (typeof CHAT.cancelStream === "function") CHAT.cancelStream();
  const t0 = Date.now();
  while (CHAT.busy && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 30));
}

/* ═══════════════ 引用元素 / 拖图进对话 / 视觉理解 ═══════════════ */

function refToPromptLine(r) {
  const p = ["第" + r.page + "页"];
  if (r.kind === "media") p.push("媒体块" + (r.mediaId ? " mediaId=" + r.mediaId : "") + "（" + (r.kindLabel || "媒体") + (r.name ? "，" + r.name : "") + "）");
  else if (r.kind === "component") p.push("HTML 组件" + (r.compId ? " compId=" + r.compId : "") + "（" + (r.name || "HTML 组件") + "）");
  else p.push("正文块（" + (r.kindLabel || "段落") + "）");
  if (r.blockId) p.push("blockId=" + r.blockId);
  if (r.rect && (r.kind === "media" || r.kind === "component")) p.push("位置 [" + r.rect.x + "," + r.rect.y + " " + r.rect.w + "×" + r.rect.h + "]");
  if (r.text) p.push("文字=\"" + String(r.text).slice(0, 120) + "\"");
  return p.join(" ");
}

/* 把鼠标右键 / 选中的元素加进对话框引用区；发送时会一起带给模型 */
function addChatRef(ref, el) {
  if (!ref) return;
  const key = [ref.page, ref.kind, ref.blockId || "", ref.mediaId || "", ref.compId || ""].join("|");
  if (!CHAT.refs.some((r) => r.key === key)) CHAT.refs.push({ ...ref, key });
  if (el && typeof selectElementForAI === "function") {
    document.querySelectorAll("#wrap .selected").forEach((n) => n.classList.remove("selected"));
    el.classList.add("selected");
  }
  renderRefBar();
  try { input.focus(); } catch {}
  toast("已引用到对话：" + (ref.label || "元素"));
}

function removeChatRefsFor(ref) {
  if (!ref) return;
  const before = CHAT.refs.length;
  CHAT.refs = CHAT.refs.filter((r) => !(r.page === ref.page && ((ref.blockId && r.blockId === ref.blockId) || (ref.mediaId && r.mediaId === ref.mediaId) || (ref.compId && r.compId === ref.compId))));
  if (CHAT.refs.length !== before) renderRefBar();
}

function renderRefBar() {
  const bar = document.getElementById("refBar");
  if (!bar) return;
  bar.innerHTML = "";
  (CHAT.refs || []).forEach((r, i) => {
    const chip = document.createElement("span");
    chip.className = "refchip";
    chip.innerHTML = "<span>引用：" + escapeHtml(r.label || ("第 " + r.page + " 页元素")) + "</span>" +
      '<button type="button" title="移除引用">×</button>';
    chip.querySelector("button").addEventListener("click", () => { CHAT.refs.splice(i, 1); renderRefBar(); });
    bar.appendChild(chip);
  });
}

function clearComposerRefs() {
  CHAT.refs = [];
  renderRefBar();
}

function readFileAsDataURL(file) {
  return new Promise((resolve) => {
    try {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ""));
      fr.onerror = () => resolve("");
      fr.readAsDataURL(file);
    } catch { resolve(""); }
  });
}

/* 把图片压成适合视觉模型的 JPEG：最长边 ≤ maxSide，白底（透明 PNG 不会变黑） */
function compressImageData(dataUrl, maxSide, quality) {
  return new Promise((resolve) => {
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
          if (!w || !h) return resolve(null);
          const s = Math.min(1, (maxSide || 1600) / Math.max(w, h));
          const cw = Math.max(1, Math.round(w * s)), ch = Math.max(1, Math.round(h * s));
          const c = document.createElement("canvas");
          c.width = cw; c.height = ch;
          const ctx = c.getContext("2d");
          ctx.fillStyle = "#fff";
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          resolve({ dataUrl: c.toDataURL("image/jpeg", quality || 0.85), w: cw, h: ch });
        } catch { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    } catch { resolve(null); }
  });
}

async function addChatImageFile(file) {
  if (!file) return false;
  const isImg = /^image\//i.test(file.type || "") || /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(file.name || "");
  if (!isImg) { toast("只能拖图片进对话（png / jpg / webp / gif 等）"); return false; }
  if (!visionEnabled()) {
    toast("当前模型未开启图片理解：点右上角模型连接，勾选「支持图片理解（视觉）」后再拖图。");
    return false;
  }
  if ((CHAT.attachments || []).length >= 6) { toast("一次最多附 6 张图片。"); return false; }
  if (file.size && file.size > 20 * 1024 * 1024) { toast("图片太大（" + Math.round(file.size / 1024 / 1024) + " MB，上限 20MB）：" + (file.name || "")); return false; }
  const raw = await readFileAsDataURL(file);
  if (!raw) { toast("读不了这张图片：" + (file.name || "")); return false; }
  const comp = await compressImageData(raw, 1600, 0.85);
  if (!comp) { toast("这张图片格式无法解码：" + (file.name || "")); return false; }
  CHAT.attachments.push({ dataUrl: comp.dataUrl, name: file.name || ("图片 " + (CHAT.attachments.length + 1)), w: comp.w, h: comp.h });
  renderAttachBar();
  return true;
}

async function addChatImageFiles(files) {
  const list = [...(files || [])];
  let n = 0;
  for (const f of list) { if (await addChatImageFile(f)) n++; }
  if (n) toast("已附加 " + n + " 张图片，直接发送就能让我看到。");
  return n;
}

function renderAttachBar() {
  const bar = document.getElementById("attachBar");
  if (!bar) return;
  bar.innerHTML = "";
  (CHAT.attachments || []).forEach((im, i) => {
    const c = document.createElement("div");
    c.className = "attchip";
    c.title = im.name || "图片";
    c.innerHTML = '<img src="' + escapeHtml(im.dataUrl) + '" alt="' + escapeHtml(im.name || "图片") + '"><button type="button" title="移除图片">×</button>';
    c.querySelector("button").addEventListener("click", () => { CHAT.attachments.splice(i, 1); renderAttachBar(); });
    bar.appendChild(c);
  });
}

function clearComposerAttachments() {
  CHAT.attachments = [];
  renderAttachBar();
}

function renderChatHistory() {
  if (!feed) return;
  feed.innerHTML = "";
  if (!CHAT.history.length) {
    if (typeof renderWelcome === "function") renderWelcome();
    return;
  }
  let toolsEl = null, argsById = {};
  for (const m of CHAT.history) {
    if (!m || typeof m !== "object") continue;
    if (m.role === "user") {
      if (m.meta && m.meta.vision) pushVisionMsg(m.content, m.meta.label || "AI 查看了图片");
      else pushMsg("user", userMessageHtml(m.content, m.refs));
      toolsEl = null; argsById = {};
    } else if (m.role === "assistant") {
      const hasText = !!(m.content && String(m.content).trim());
      const hasT = Array.isArray(m.toolCalls) && m.toolCalls.length > 0;
      if (!hasText && !hasT) continue;
      const d = document.createElement("div");
      d.className = "msg ai";
      d.innerHTML = '<div class="reason" style="display:none"></div>' +
        '<div class="body"' + (hasText ? "" : ' style="display:none"') + ">" + (hasText ? renderRich(m.content) : "") + "</div>" +
        '<div class="tools"></div>';
      feed.appendChild(d);
      toolsEl = d.querySelector(".tools");
      for (const t of (m.toolCalls || [])) { if (t && t.id) argsById[t.id] = t.args || {}; }
    } else if (m.role === "tool") {
      if (!toolsEl) continue;
      let result;
      try { result = JSON.parse(m.content); } catch { result = m.content; }
      appendTool(toolsEl, m.name, argsById[m.toolCallId] || {}, result);
    }
  }
  scrollFeed(true);
}

async function switchChat(key) {
  const seq = ++chatSeq;
  if (CHAT.busy) {
    CHAT.aborted = true;
    if (ORDO && CHAT.reqId) ORDO.chat.abort(CHAT.reqId);
    if (typeof CHAT.cancelStream === "function") CHAT.cancelStream();
  }
  CHAT.key = key || "untitled";
  CHAT.history = [];
  CHAT.convs = [];
  CHAT.activeId = null;
  renderConvBar();
  if (ORDO && ORDO.file && ORDO.file.chatList) {
    try {
      const r = await ORDO.file.chatList(CHAT.key);
      if (seq !== chatSeq) return;
      if (r && r.ok && r.data) { applyChatState(r.data); return; }
    } catch {}
  }
  if (ORDO && ORDO.file && ORDO.file.chatLoad) {
    try {
      const r = await ORDO.file.chatLoad(CHAT.key);
      if (seq !== chatSeq) return;
      if (r && r.ok && r.data && Array.isArray(r.data.history)) CHAT.history = r.data.history;
    } catch {}
  }
  if (seq !== chatSeq) return;
  renderConvBar();
  renderChatHistory();
}

/* 在这个文件里切到另一份旧对话 */
async function switchConversation(id) {
  if (!id || id === CHAT.activeId) { renderConvBar(); return; }
  await stopBusyForSwitch();
  if (CHAT.busy) { toast("AI 还在收尾，稍等一下再切换对话。"); renderConvBar(); return; }
  const seq = chatSeq;
  try {
    const r = await ORDO.file.chatSwitch(CHAT.key, id);
    if (seq !== chatSeq) return;
    if (r && r.ok && r.data) applyChatState(r.data);
    else if (r && r.error) toast(r.error.message || "切换对话失败");
  } catch {}
  renderConvBar();
}

/* 在这个文件里新建一份对话：空白、不带之前对话的任何记忆；旧对话保留，可在下拉框切回 */
async function newConversation() {
  await stopBusyForSwitch();
  if (CHAT.busy) { toast("AI 还在收尾，稍等一下再新建对话。"); return; }
  const seq = chatSeq;
  if (ORDO && ORDO.file && ORDO.file.chatNew) {
    try {
      const r = await ORDO.file.chatNew(CHAT.key);
      if (seq !== chatSeq) return;
      if (r && r.ok && r.data) {
        const countBefore = (CHAT.convs || []).length;
        applyChatState(r.data);
        if (r.data.count > countBefore && countBefore > 0) toast("已新建对话（不带之前的记忆，旧对话可在上方下拉框切回）");
        if (input && input.focus) try { input.focus(); } catch {}
        return;
      }
      if (r && r.error) toast(r.error.message || "新建对话失败");
    } catch {}
    return;
  }
  // 离线兜底：只在内存里新建
  const now = new Date().toISOString();
  if (!CHAT.convs.length) CHAT.convs = [{ id: CHAT.activeId || "c1", title: "", updatedAt: now, count: CHAT.history.length }];
  if (CHAT.history.length) {
    const id = "c_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    CHAT.convs.push({ id, title: "", updatedAt: now, count: 0 });
    CHAT.activeId = id;
  }
  CHAT.history = [];
  renderConvBar();
  renderChatHistory();
}

function resetChat() {
  chatSeq++;
  CHAT.key = "untitled";
  CHAT.history = [];
  CHAT.convs = [];
  CHAT.activeId = null;
  renderConvBar();
  renderChatHistory();
  if (ORDO && ORDO.file && ORDO.file.chatReset) {
    ORDO.file.chatReset("untitled").then(() => ORDO.file.chatList && ORDO.file.chatList("untitled")).then((r) => {
      if (r && r.ok && r.data) {
        CHAT.convs = r.data.conversations || [];
        CHAT.activeId = r.data.activeId || null;
        renderConvBar();
      }
    }).catch(() => {});
  } else persistChat();
}

/* 把历史整理成一次请求可用的上下文：
   1) 单条工具结果过长就截断；
   2) 丢弃不成对的 tool 消息 / 没有结果的 tool_calls，保证协议合法；
   3) 超出预算时，从最早的用户轮次开始折叠成一段摘要（最近一轮永远原样保留）。 */
function normalizeContentForCtx(raw) {
  const c = raw == null ? "" : raw;
  if (!Array.isArray(c)) return String(c);
  const parts = [];
  for (const p of c) {
    if (!p || typeof p !== "object") continue;
    if (p.type === "text") parts.push({ type: "text", text: String(p.text == null ? "" : p.text) });
    else if (p.type === "image" && p.dataUrl) parts.push({ type: "image", dataUrl: String(p.dataUrl), name: p.name || "" });
  }
  if (!parts.some((p) => p.type === "image")) return parts.map((p) => p.text || "").join("\n");
  return parts;
}
function contentCharLen(c) {
  if (!Array.isArray(c)) return String(c || "").length;
  let n = 0;
  for (const p of c) n += p.type === "image" ? 1200 : String(p.text || "").length;
  return n;
}
function contentHasText(c) {
  if (!Array.isArray(c)) return !!String(c || "").trim();
  return c.some((p) => p.type === "text" && String(p.text || "").trim());
}

function buildContext() {
  const src = Array.isArray(CHAT.history) ? CHAT.history : [];
  const msgs = [];
  for (const raw of src) {
    let content = normalizeContentForCtx(raw.content);
    // 用户引用/选中的元素：拼进发给模型的这条用户消息里（不污染界面上的原始文字）
    if (raw.role === "user" && Array.isArray(raw.refs) && raw.refs.length) {
      const refText = "【用户明确引用了下面这些元素（他说的就是这个，请优先针对它们操作/回答）】\n" +
        raw.refs.map((r) => "- " + refToPromptLine(r)).join("\n") + "\n\n";
      if (Array.isArray(content)) {
        const firstText = content.find((p) => p.type === "text");
        if (firstText) firstText.text = refText + firstText.text;
        else content = [{ type: "text", text: refText.trim() }, ...content];
      } else content = refText + content;
    }
    const m = { role: raw.role, content };
    if (raw.role === "assistant" && Array.isArray(raw.toolCalls) && raw.toolCalls.length) {
      m.toolCalls = raw.toolCalls.map((t) => ({ id: t.id, name: t.name, args: t.args || {}, argumentsJson: t.argumentsJson || JSON.stringify(t.args || {}) }));
    }
    if (raw.role === "tool") {
      m.toolCallId = raw.toolCallId; m.name = raw.name;
      if (m.content.length > TOOL_RESULT_CLAMP) m.content = m.content.slice(0, TOOL_RESULT_CLAMP) + "…（结果过长已截断）";
    }
    msgs.push(m);
  }
  // 协议整理：丢弃不成对的 tool 消息 / 没有结果的 tool_calls
  const clean = [];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === "assistant" && m.toolCalls) {
      const need = m.toolCalls.map((t) => t.id);
      const got = [];
      let j = i + 1;
      while (j < msgs.length && msgs[j].role === "tool") { got.push(msgs[j].toolCallId); j++; }
      if (need.every((id) => got.includes(id))) {
        clean.push(m);
        for (let k = i + 1; k < j; k++) clean.push(msgs[k]);
        i = j - 1;
      } else if (contentHasText(m.content)) {
        clean.push({ role: "assistant", content: contentPlain(m.content) });
        i = j - 1;
      } else {
        i = j - 1;
      }
      continue;
    }
    if (m.role === "tool") continue;
    clean.push(m);
  }
  // 按 user 消息切分组
  const groups = [];
  let cur = null;
  for (const m of clean) {
    if (m.role === "user") { if (cur) groups.push(cur); cur = [m]; }
    else { if (!cur) { cur = []; groups.push(cur); } cur.push(m); }
  }
  if (cur) groups.push(cur);
  const sizeOf = (g) => g.reduce((n, m) => n + contentCharLen(m.content) + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0), 0);
  const flat = (g) => g.flat();
  let total = groups.reduce((n, g) => n + sizeOf(g), 0);
  const summary = [];
  let idx = 0;
  let summaryCost = 200;   // 摘要本身也占预算：标题 + 提示语 + 每轮约 300 字
  const clip = (t, n) => { t = String(t || "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };
  while (idx < groups.length - 1 && total + summaryCost > CONTEXT_BUDGET_CHARS) {
    const g = groups[idx];
    const u = g.find((m) => m.role === "user");
    const ai = g.filter((m) => m.role === "assistant" && contentHasText(m.content)).map((m) => clip(contentPlain(m.content), 100));
    const tools = g.filter((m) => m.role === "assistant" && m.toolCalls).flatMap((m) => m.toolCalls.map((t) => t.name));
    let line = "· 用户：" + clip(contentPlain(u ? u.content : ""), 120);
    if (tools.length) line += " ｜ AI 调用：" + [...new Set(tools)].join("、");
    if (ai.length) line += " ｜ AI 回复：" + clip(ai[ai.length - 1], 120);
    summary.push(line);
    total -= sizeOf(g);
    summaryCost += line.length + 60;
    idx++;
  }
  const kept = groups.slice(idx).flatMap(flat);
  if (!summary.length) return kept;
  const summaryMsg = {
    role: "user",
    content: "【较早对话摘要（" + summary.length + " 轮，原文已折叠以节省上下文）】\n" + summary.slice(-40).join("\n") +
      "\n（以上为摘要，若需要细节请以当前文档和最近几轮为准。）",
  };
  return [summaryMsg, ...kept];
}

async function sendAI(q, refs, attachments) {
  CHAT.busy = true;
  CHAT.aborted = false;
  CHAT.rounds = 0;
  CHAT.pendingImages.length = 0;
  setBusy(true);
  const refList = Array.isArray(refs) ? refs : [];
  const attList = Array.isArray(attachments) ? attachments : [];
  const content = attList.length
    ? [{ type: "text", text: q || "请看这张图片。" }, ...attList.map((im) => ({ type: "image", dataUrl: im.dataUrl, name: im.name || "image" }))]
    : q;
  const userMsg = { role: "user", content };
  if (refList.length) userMsg.refs = refList;
  pushMsg("user", userMessageHtml(content, refList));
  CHAT.history.push(userMsg);
  persistChat();
  try {
    // 不限制工具调用轮数：模型不调用工具（或用户暂停 / 连接出错）时结束
    while (true) {
      if (CHAT.aborted) break;
      CHAT.rounds++;
      const m = document.createElement("div");
      m.className = "msg ai streaming";
      m.innerHTML = '<div class="reason" style="display:none"></div><div class="body"></div><div class="tools"></div>';
      feed.appendChild(m);
      scrollFeed();
      const { text, reasoning, toolCalls, error } = await streamOnce(m, buildContext());
      m.classList.remove("streaming");
      const reasonEl = m.querySelector(".reason");
      const bodyEl = m.querySelector(".body");
      const toolsEl = m.querySelector(".tools");
      if (reasoning) { reasonEl.style.display = ""; reasonEl.textContent = reasoning; }
      if (error) {
        if (error.code === "aborted" || CHAT.aborted) {
          bodyEl.innerHTML = text ? renderRich(text) : "<p>已停止。</p>";
          if (text) CHAT.history.push({ role: "assistant", content: text });
        } else {
          m.classList.add("err");
          bodyEl.innerHTML = "<p><strong>连接出错</strong>：" + escapeHtml(error.message || "未知错误") + "</p>";
          if (["no_connection", "auth", "not_found", "network", "decrypt"].includes(error.code)) {
            const b = document.createElement("button");
            b.className = "act";
            b.style.marginTop = "8px";
            b.textContent = error.code === "no_connection" ? "打开连接设置" : "检查连接设置";
            b.addEventListener("click", () => openConnModal());
            bodyEl.appendChild(b);
          }
        }
        persistChat();
        scrollFeed();
        break;
      }
      bodyEl.innerHTML = text ? renderRich(text) : "";
      bodyEl.style.display = text ? "" : "none";
      if (!toolCalls.length) {
        CHAT.history.push({ role: "assistant", content: text });
        persistChat();
        break;
      }
      CHAT.history.push({ role: "assistant", content: text, toolCalls });
      persistChat();
      CHAT.pendingImages.length = 0;
      for (const tc of toolCalls) {
        if (CHAT.aborted) {
          CHAT.history.push({ role: "tool", toolCallId: tc.id, name: tc.name, content: JSON.stringify({ error: "用户已暂停，未执行" }) });
          continue;
        }
        const args = tc.args || {};
        let result;
        try { result = await execTool(tc.name, args); } catch (e) { result = { error: String((e && e.message) || e) }; }
        appendTool(toolsEl, tc.name, args, result);
        CHAT.history.push({ role: "tool", toolCallId: tc.id, name: tc.name, content: JSON.stringify(result) });
        persistChat();
        scrollFeed();
      }
      if (CHAT.aborted) { CHAT.pendingImages.length = 0; break; }
      // 工具刚查看的图片：这一轮全部 tool 结果入队后，再以多模态 user 消息附给模型（保持 tool_calls/tool 协议完整）
      if (CHAT.pendingImages.length) {
        const pics = CHAT.pendingImages.splice(0);
        for (const vi of pics) {
          const vContent = [
            { type: "text", text: "（这是你刚查看的图片" + (vi.name ? "：" + vi.name : "") + "，你可以直接看到它；结合用户问题回答或操作。）" },
            { type: "image", dataUrl: vi.dataUrl, name: vi.name || "image" },
          ];
          const vm = { role: "user", content: vContent, meta: { vision: true, label: vi.label || ("AI 查看了图片 · " + (vi.name || "图片")) } };
          CHAT.history.push(vm);
          pushVisionMsg(vContent, vm.meta.label);
        }
        persistChat();
        scrollFeed();
      }
      scrollFeed();
    }
  } finally {
    CHAT.busy = false;
    CHAT.reqId = null;
    CHAT.cancelStream = null;
    setBusy(false);
  }
}

/* 统一入口：有连接走真实模型，没有则走离线演示 */
function send(text) {
  const q = (text || "").trim();
  const refs = (CHAT.refs || []).slice();
  const atts = (CHAT.attachments || []).slice();
  if (!q && !atts.length) return;
  if (CHAT.busy) { toast("AI 正在处理这一条，等它说完或点输入框右侧的暂停按钮。"); return; }
  if (ORDO && CONN.activeId) {
    if (atts.length && !visionEnabled()) {
      toast("当前模型未开启图片理解：点右上角模型连接，勾选「支持图片理解（视觉）」后再发图片。");
      return;
    }
    input.value = "";
    clearComposerRefs();
    clearComposerAttachments();
    sendAI(q, refs, atts);
    return;
  }
  if (ORDO) {
    // 已装 Electron 但还没配置连接：提示一次
    toast("还没连接模型——先填 API 地址和 API Key");
    openConnModal();
  }
  clearComposerRefs();
  clearComposerAttachments();
  sendOffline(q);
}

/* 发送 / 停止 按钮改接真实对话 */
$("#btnSend").addEventListener("click", () => {
  if (CHAT.busy) {
    CHAT.aborted = true;
    if (ORDO && CHAT.reqId) ORDO.chat.abort(CHAT.reqId);
    if (typeof CHAT.cancelStream === "function") CHAT.cancelStream();
    return;
  }
  send(input.value);
});

/* 右侧对话面板顶部：切换这个文件里的旧对话 / 新建一份空白对话 */
{
  const convSel = $("#convSel");
  if (convSel) convSel.addEventListener("change", () => switchConversation(convSel.value));
  const btnNewChat = $("#btnNewChat");
  if (btnNewChat) btnNewChat.addEventListener("click", () => newConversation());
}

/* 全局快捷键：连接弹层打开时 ESC 先关它；AI 正在跑时 ESC 暂停 */
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && $("#connModal").classList.contains("on")) {
    e.preventDefault();
    e.stopImmediatePropagation();
    closeConnModal();
    return;
  }
  if (e.key === "Escape" && CHAT.busy && !document.querySelector(".modal.on, #connModal.on")) {
    e.preventDefault();
    CHAT.aborted = true;
    if (ORDO && CHAT.reqId) ORDO.chat.abort(CHAT.reqId);
    if (typeof CHAT.cancelStream === "function") CHAT.cancelStream();
    toast("已暂停 AI");
  }
}, true);

/* ═══════════════ 文档文件：新建 / 打开 / 保存 / 另存为 / 导出 ═══════════════ */

const FILE = { path: null, name: "未命名.ordo", dirty: false };
const EXPORT_LABEL = { ordo: "ORDO 文档", app: "macOS 独立应用", exe: "Windows 独立应用", pdf: "PDF", docx: "Word", pptx: "PowerPoint", xlsx: "Excel", html: "HTML", markdown: "Markdown" };

function baseName() { return String(FILE.name || "未命名.ordo").replace(/\.ordo$/i, ""); }

function updateDocTitle() {
  const fn = $("#fname");
  if (fn) fn.textContent = FILE.name;
  document.title = (FILE.dirty ? "● " : "") + FILE.name + " — ORDO";
  if (ORDO && ORDO.file) ORDO.file.setDoc({ path: FILE.path || "", dirty: FILE.dirty, title: FILE.name + " — ORDO" }).catch(() => {});
}

function markDirty() {
  if (S.loading) return;
  if (FILE.dirty) return;
  FILE.dirty = true;
  updateDocTitle();
}

function cleanPbodyHtml(pageEl) {
  const clone = pageEl.querySelector(".pbody").cloneNode(true);
  clone.querySelectorAll(".shown").forEach((n) => n.classList.remove("shown"));
  clone.querySelectorAll("[contenteditable]").forEach((n) => n.removeAttribute("contenteditable"));
  // 媒体块只存 data-*（含内嵌的 data-src / data-poster），内部 DOM 打开时按需重建，避免把 data URL 存两份
  clone.querySelectorAll("[data-media]").forEach((m) => {
    m.innerHTML = "";
    m.classList.remove("is-playing", "broken", "playing", "selected");
  });
  // HTML 组件只存 data-html（内容）与属性，内部 iframe 不落盘（里面还有运行时注入的脚本）
  clone.querySelectorAll("[data-component]").forEach((c) => {
    c.innerHTML = "";
    c.classList.remove("selected");
  });
  clone.querySelectorAll(".selected").forEach((n) => n.classList.remove("selected"));
  // 去掉编辑时临时属性
  clone.querySelectorAll("[spellcheck]").forEach((n) => n.removeAttribute("spellcheck"));
  return clone.innerHTML;
}

// 页脚行（ORDO / 文档名）已移除：不再从 .pfoot 读，序列化保留空字段兼容旧格式
function _footOf() { return ["", ""]; }

function serializeDoc() {
  if (typeof FS_MEDIA !== "undefined" && FS_MEDIA && typeof exitAppFullscreen === "function") exitAppFullscreen(true); // 全屏时媒体块临时挂在遮罩里，先放回页面再序列化
  return JSON.stringify({
    format: "ordo",
    version: 1,
    title: baseName(),
    savedAt: new Date().toISOString(),
    page: { w: S.pw, h: S.ph, margin: { x: S.m.x, y: S.m.y, r: S.m.r, b: S.m.b } },
    pages: S.pages.map((p) => ({ foot: _footOf(), html: cleanPbodyHtml(p) })),
  }, null, 2) + "\n";
}

function parseDocText(text) {
  let obj;
  try { obj = JSON.parse(String(text || "")); } catch { throw new Error("不是有效的 .ordo 文件（内容不是合法 JSON）。"); }
  if (!obj || obj.format !== "ordo" || !Array.isArray(obj.pages) || !obj.pages.length) throw new Error("不是 ORDO 文档（缺少 format: \"ordo\" 或 pages）。");
  const cl = (v, mn, mx, d) => { const n = Number(v); return Number.isFinite(n) ? Math.round(Math.min(mx, Math.max(mn, n))) : d; };
  const pg = obj.page && typeof obj.page === "object" ? obj.page : {};
  const mg = pg.margin && typeof pg.margin === "object" ? pg.margin : {};
  return {
    title: String(obj.title || "未命名").slice(0, 120) || "未命名",
    page: {
      w: cl(pg.w, 240, 4000, 794), h: cl(pg.h, 240, 4000, 1123),
      margin: { x: cl(mg.x, 0, 600, 74), y: cl(mg.y, 0, 600, 74), r: cl(mg.r, 0, 600, 74), b: cl(mg.b, 0, 600, 66) },
    },
    pages: obj.pages.slice(0, 500).map((p) => {
      const foot = Array.isArray(p && p.foot) ? p.foot : [];
      return {
        foot: [String(foot[0] == null ? "ORDO / 文档" : foot[0]), String(foot[1] == null ? "" : foot[1])],
        html: String((p && typeof p.html === "string" && p.html) || BLANK_PAGE_HTML),
      };
    }),
  };
}

function loadDocModel(doc, path) {
  S.loading = true;
  try {
    FILE.path = path || null;
    FILE.name = path ? String(path).split(/[\\/]/).pop() : ((doc.title || "未命名").replace(/\.ordo$/i, "") + ".ordo");
    S.pages.slice().forEach((p) => p.remove());
    S.pages.length = 0;
    setPageSize(doc.page.w, doc.page.h, { margin: doc.page.margin });
    for (const pg of doc.pages) {
      const el = makePageEl({ html: pg.html, foot: [pg.foot[0], pg.foot[1]] });
      wrap.appendChild(el);
      S.pages.push(el);
    }
    rebuildAfterDocChange(0);
    requestAnimationFrame(fit);
    setTimeout(fit, 60);
  } finally {
    S.loading = false;
  }
  FILE.dirty = false;
  updateDocTitle();
  switchChat(path || "untitled");
}

function confirmDiscard(action) {
  return window.confirm("「" + FILE.name + "」有未保存的更改。\n确定要放弃更改" + (action ? "并" + action : "") + "吗？");
}

async function newDocument(title) {
  if (FILE.dirty && !confirmDiscard("新建空白文档")) return false;
  S.loading = true;
  try {
    const base = (String(title || "未命名").trim().replace(/\.ordo$/i, "")) || "未命名";
    FILE.path = null;
    FILE.name = base + ".ordo";
    S.pages.slice().forEach((p) => p.remove());
    S.pages.length = 0;
    setPageSize(794, 1123);
    const el = makePageEl({ html: BLANK_PAGE_HTML, foot: ["ORDO / " + base, ""] });
    wrap.appendChild(el);
    S.pages.push(el);
    rebuildAfterDocChange(0);
    requestAnimationFrame(fit);
    setTimeout(fit, 60);
  } finally {
    S.loading = false;
  }
  FILE.dirty = false;
  updateDocTitle();
  resetChat();
  toast("已新建文档");
  return true;
}

function applyOpenedData(d) {
  try {
    const doc = parseDocText(d.content);
    loadDocModel(doc, d.path);
    if (ORDO && ORDO.viewer) { setMode("run"); document.title = (doc.title || "文档") + " — ORDO"; return; }
    toast("已打开 · " + d.name);
  } catch (e) {
    toast("打不开：" + ((e && e.message) || e));
  }
}

async function openDocument() {
  if (!ORDO || !ORDO.file) { toast("打开文件需要在 Electron 里使用。"); return; }
  if (FILE.dirty && !confirmDiscard("打开其他文件")) return;
  const r = await ORDO.file.open();
  if (!r) return;
  if (!r.ok) { toast("打开失败：" + ((r.error && r.error.message) || "未知错误")); return; }
  if (!r.data) return;
  applyOpenedData(r.data);
}

async function openPath(p) {
  if (!ORDO || !ORDO.file) return;
  if (FILE.dirty && !confirmDiscard("打开其他文件")) return;
  const r = await ORDO.file.read(p);
  if (!r || !r.ok) { toast("打开失败：" + ((r && r.error && r.error.message) || "文件不存在")); return; }
  applyOpenedData(r.data);
}

async function saveDocument(asNew) {
  if (!ORDO || !ORDO.file) { toast("保存需要在 Electron 里使用。"); return false; }
  const content = serializeDoc();
  let r;
  if (!asNew && FILE.path) r = await ORDO.file.save(FILE.path, content);
  else r = await ORDO.file.saveAs(FILE.name, content);
  if (!r) return false;
  if (!r.ok) { toast("保存失败：" + ((r.error && r.error.message) || "未知错误")); return false; }
  if (!r.data) return false; // 用户取消
  const prevKey = CHAT.key;
  FILE.path = r.data.path;
  FILE.name = r.data.name;
  FILE.dirty = false;
  updateDocTitle();
  // 对话跟着文件走：另存为后把整个对话库挂到新文件路径下（旧的 untitled 库清掉）
  if (CHAT.key !== FILE.path) {
    const from = prevKey, to = FILE.path;
    CHAT.key = to;
    if (ORDO.file.chatMove) {
      ORDO.file.chatMove(from, to, from === "untitled").then((mr) => {
        if (CHAT.key !== to) return;
        if (mr && mr.ok && mr.data) {
          CHAT.convs = mr.data.conversations || [];
          CHAT.activeId = mr.data.activeId || CHAT.activeId;
          renderConvBar();
        }
      }).catch(() => {});
    } else persistChat();
  }
  toast("已保存 · " + FILE.name);
  return true;
}

/* ── 导出：把当前 DOM 抽成结构化模型，交给主进程生成各格式 ── */

function textOf(el) { return (el.innerText || el.textContent || "").replace(/\u00a0/g, " ").trim(); }

function blockOf(el) {
  const tag = el.tagName.toLowerCase();
  const n = (v) => Math.round(parseFloat(v) || 0);
  if (el.hasAttribute && el.hasAttribute("data-media")) {
    return { tag: "media", mediaId: el.dataset.mediaId || "", kind: el.dataset.kind || "", name: el.dataset.name || "", rect: { x: n(el.style.left), y: n(el.style.top), w: n(el.style.width), h: n(el.style.height) } };
  }
  if (el.hasAttribute && el.hasAttribute("data-component")) {
    const html = String(el.dataset.html || "");
    let plain = "";
    try { const tmp = document.createElement("div"); tmp.innerHTML = html; tmp.querySelectorAll("script,style").forEach((x) => x.remove()); plain = (tmp.innerText || tmp.textContent || "").replace(/\s+/g, " ").trim().slice(0, 2000); } catch {}
    return {
      tag: "component", compId: el.dataset.compId || "", title: el.dataset.title || "HTML 组件",
      rect: { x: n(el.style.left), y: n(el.style.top), w: n(el.style.width), h: n(el.style.height) },
      frame: el.dataset.frame || "none", scroll: el.dataset.scroll || "inner",
      interactive: el.dataset.interactive !== "0", text: plain, html,
    };
  }
  if (tag === "ul" || tag === "ol") {
    return { tag: "list", ordered: tag === "ol", items: [...el.querySelectorAll(":scope > li")].map(textOf) };
  }
  if (tag === "table") return { tag: "table", rows: [...el.querySelectorAll("tr")].map((tr) => [...tr.children].map(textOf)) };
  if (tag === "pre") return { tag: "pre", text: (el.innerText || "").replace(/\n+$/, "") };
  if (tag === "blockquote") {
    const c = el.cloneNode(true);
    c.querySelectorAll("cite").forEach((n) => n.remove());
    return { tag: "quote", text: textOf(c) };
  }
  if (/^h[1-4]$/.test(tag)) return { tag: "h", level: Number(tag[1]), text: textOf(el) };
  if (el.classList && (el.classList.contains("rule") || el.classList.contains("dot-rule"))) return null;
  if (el.classList && (el.classList.contains("eyebrow") || el.classList.contains("meta"))) return { tag: "p", text: textOf(el) };
  const t = textOf(el);
  if (tag === "div" && !t) return null;
  return { tag: "p", text: t };
}

function docModel() {
  if (typeof FS_MEDIA !== "undefined" && FS_MEDIA && typeof exitAppFullscreen === "function") exitAppFullscreen(true); // 同上：先退出应用内全屏再取模型
  return {
    title: baseName(),
    page: { w: S.pw, h: S.ph, margin: { x: S.m.x, y: S.m.y, r: S.m.r, b: S.m.b } },
    pages: S.pages.map((p) => ({
      foot: _footOf(),
      html: cleanPbodyHtml(p),
      blocks: [...p.querySelector(".pbody").children].map(blockOf).filter(Boolean),
    })),
  };
}

async function exportDocument(format) {
  if (!ORDO || !ORDO.file) { toast("导出需要在 Electron 里使用。"); return; }
  try {
    toast("正在生成 " + (EXPORT_LABEL[format] || format) + "…");
    const payload = { model: docModel() };
    if (format === "ordo" || format === "app" || format === "exe") payload.ordo = serializeDoc();
    const r = await ORDO.file.exportAs({ format, defaultName: baseName(), payload });
    if (!r) return;
    if (!r.ok) { toast("导出失败：" + ((r.error && r.error.message) || "未知错误")); return; }
    if (r.data) toast("已导出 · " + r.data.name + "（" + (EXPORT_LABEL[format] || format) + "）");
  } catch (e) {
    toast("导出失败：" + ((e && e.message) || e));
  }
}

/* ── 菜单命令 & 打开文件事件 ── */

function handleMenuCommand(c) {
  if (c === "new") newDocument();
  else if (c === "open") openDocument();
  else if (c === "save") saveDocument(false);
  else if (c === "save-as") saveDocument(true);
  else if (typeof c === "string" && c.startsWith("export:")) exportDocument(c.slice(7));
  else if (c === "toggle-mode") setMode(S.mode === "run" ? "edit" : "run");
  else if (c === "toggle-rail") {
    S.railOn = !S.railOn;
    document.body.classList.toggle("rail-off", !S.railOn);
    requestAnimationFrame(fit);
    setTimeout(fit, 300);
  } else if (c === "toggle-panel") togglePanel();
  else if (c === "add-page") { if (typeof addBlankPageAfterCurrent === "function") addBlankPageAfterCurrent(); }
  else if (c === "zoom-in") { if (typeof zoomBy === "function") zoomBy(1.15); }
  else if (c === "zoom-out") { if (typeof zoomBy === "function") zoomBy(1 / 1.15); }
  else if (c === "zoom-reset") { if (typeof zoomReset === "function") zoomReset(); }
  else if (c === "connection") openConnModal();
}

if (ORDO && ORDO.file) {
  ORDO.file.onMenu((cmd) => handleMenuCommand(cmd));
  ORDO.file.onOpenPath((p) => { openPath(p); });
  ORDO.file.onCloseAsk(async () => {
    if (!FILE.dirty) { ORDO.file.replyClose(true); return; }
    const save = window.confirm("「" + FILE.name + "」有未保存的更改。\n\n点「确定」保存并关闭；点「取消」再决定是否放弃更改。");
    if (save) {
      const ok = await saveDocument(false);
      ORDO.file.replyClose(!!ok);
    } else {
      const discard = window.confirm("不保存更改，直接关闭吗？");
      ORDO.file.replyClose(!!discard);
    }
  });
}

/* ── 把图片拖进右侧对话框 / 在输入框粘贴图片 / 把本机图片文件直接拖进窗口 ── */

function hasDraggedFiles(e) {
  try { return !!(e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files")); } catch { return false; }
}

const _panelEl = document.getElementById("panel");
if (_panelEl) {
  let dragDepth = 0;
  _panelEl.addEventListener("dragenter", (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepth++;
    _panelEl.classList.add("dropping");
  });
  _panelEl.addEventListener("dragover", (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = "copy"; } catch {}
    _panelEl.classList.add("dropping");
  });
  _panelEl.addEventListener("dragleave", (e) => {
    if (!hasDraggedFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) _panelEl.classList.remove("dropping");
  });
  _panelEl.addEventListener("drop", async (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    _panelEl.classList.remove("dropping");
    const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
    if (!files.length) return;
    await addChatImageFiles(files);
  });
}
// 拖到窗口其他位置：不让 Electron 直接打开文件，提示拖到对话框
document.addEventListener("dragover", (e) => { if (hasDraggedFiles(e)) { e.preventDefault(); try { e.dataTransfer.dropEffect = "none"; } catch {} } });
document.addEventListener("drop", (e) => {
  if (!hasDraggedFiles(e)) return;
  e.preventDefault();
  if (_panelEl && _panelEl.contains(e.target)) return;
  toast("想让我看图：把图片拖到右侧对话框（输入框上方）。要插入页面请用「插入媒体」。");
});

if (input) {
  input.addEventListener("paste", async (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [];
    try {
      for (const it of (cd.items || [])) {
        if (it && it.kind === "file" && /^image\//i.test(it.type || "")) {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (!files.length && cd.files && cd.files.length) for (const f of cd.files) if (/^image\//i.test(f.type || "")) files.push(f);
    } catch {}
    if (!files.length) return;
    e.preventDefault();
    await addChatImageFiles(files);
  });
}

/* ── 编辑视图缩放：状态栏 − / + / 百分比（点百分比恢复适应），⌘/Ctrl + 滚轮以光标为中心缩放 ── */
(function () {
  const zi = document.getElementById("zoomIn"), zo = document.getElementById("zoomOut"), zv = document.getElementById("zoomVal");
  if (zi) zi.addEventListener("click", (e) => { e.stopPropagation(); zoomBy(1.15); });
  if (zo) zo.addEventListener("click", (e) => { e.stopPropagation(); zoomBy(1 / 1.15); });
  if (zv) zv.addEventListener("click", (e) => { e.stopPropagation(); zoomReset(); });
  stage.addEventListener("wheel", (e) => {
    if (S.mode === "run") return;
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    const px = (e.clientX - r.left + stage.scrollLeft) / Math.max(1, stage.scrollWidth);
    const py = (e.clientY - r.top + stage.scrollTop) / Math.max(1, stage.scrollHeight);
    const f = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    if (e.deltaY > 0 && (Number(S.zoom) || 1) <= 1) return;
    S.zoom = Math.max(1, Math.min(4, (Number(S.zoom) || 1) * f));
    fit();
    stage.scrollLeft = Math.max(0, px * stage.scrollWidth - (e.clientX - r.left));
    stage.scrollTop = Math.max(0, py * stage.scrollHeight - (e.clientY - r.top));
  }, { passive: false });
})();

/* 手动编辑文字时也算未保存 */
if (typeof stage !== "undefined") stage.addEventListener("input", () => markDirty());

/* ═══════════════ 启动 ═══════════════ */
refreshConn();
updateDocTitle();
switchChat("untitled");