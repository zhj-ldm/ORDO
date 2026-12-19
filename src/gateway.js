"use strict";

/**
 * ORDO gateway —— 与 Electron 解耦的连接层（纯 Node，可单测）。
 *
 * 连接模型：
 *   { id, name, protocol: "openai" | "anthropic", baseUrl, apiKey, model,
 *     temperature, maxTokens, headers, createdAt, updatedAt }
 *
 * 对外（渲染进程）只暴露脱敏后的视图：apiKey 永远不出主进程。
 */

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PROTOCOLS = ["openai", "anthropic"];

class GatewayError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
    Object.assign(this, extra); // status, url, body, retryable
  }
  toJSON() {
    return {
      code: this.code,
      message: this.message,
      status: this.status || 0,
      url: this.url || "",
      body: (this.body || "").slice(0, 600),
      retryable: !!this.retryable,
    };
  }
}

/* ═══════════════ URL 规范化与端点 ═══════════════ */

function trimSlash(u) {
  return String(u || "").trim().replace(/\/+$/, "");
}

function normalizeBase(protocol, raw) {
  let u = trimSlash(raw);
  if (!u) return "";
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  // 用户可能把完整端点粘进来，去掉尾巴
  u = u.replace(/\/chat\/completions$/i, "").replace(/\/messages$/i, "").replace(/\/models$/i, "");
  if (protocol === "anthropic") {
    u = u.replace(/\/v1$/i, "");
  }
  return u;
}

/** 把 baseUrl 解析成真实请求地址。返回 { messages, models, base } */
function endpoints(protocol, rawBase) {
  const base = normalizeBase(protocol, rawBase);
  if (!base) return { base: "", messages: "", models: "" };
  if (protocol === "anthropic") {
    return { base, messages: base + "/v1/messages", models: base + "/v1/models" };
  }
  // OpenAI 兼容：base 已经以版本段结尾（/v1、/v4、/v1beta、/api/v3、/compatible-mode/v1 …）就不再补 /v1
  const hasVersion = /\/v\d+[a-z]*$/i.test(base) || /\/(api|compatible-mode)\/v\d+[a-z]*$/i.test(base);
  const b = hasVersion ? base : base + "/v1";
  return { base: b, messages: b + "/chat/completions", models: b + "/models" };
}

function isLocalHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]" || hostname.endsWith(".local");
}

function validateBaseUrl(protocol, rawBase) {
  const base = normalizeBase(protocol, rawBase);
  if (!base) throw new GatewayError("bad_request", "请填写 API 地址（Base URL）。");
  let u;
  try {
    u = new URL(base);
  } catch {
    throw new GatewayError("bad_request", "API 地址不是合法的 URL：" + rawBase);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new GatewayError("bad_request", "API 地址只支持 http / https。");
  }
  if (u.protocol === "http:" && !isLocalHost(u.hostname)) {
    throw new GatewayError("bad_request", "非本机地址必须使用 https，明文 http 会把 API Key 暴露在网络上。");
  }
  return base;
}

/* ═══════════════ 连接存储 ═══════════════ */

const DEFAULT_CONN = {
  protocol: "openai",
  temperature: 0.3,
  maxTokens: 2048,
  headers: {},
};

/** 根据模型名猜它是否支持图片/视觉理解（用户可在连接设置里手动改） */
function looksVisionModel(model) {
  const m = String(model || "").toLowerCase();
  if (!m) return false;
  return /(gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|chatgpt-4o|o4-mini|o3\b|claude-3|claude-4|claude-sonnet|claude-opus|claude-haiku|gemini|qwen.*vl|qwen-vl|qvq|glm-4v|glm-4\.1v|glm-4\.5v|deepseek-vl|deepseek-janus|internvl|llava|minicpm-v|moonshot.*vision|kimi.*vision|pixtral|grok.*vision|vision|omni)/i.test(m);
}

class ConnectionStore {
  /**
   * @param {{file:string, encrypt?:(s:string)=>string, decrypt?:(s:string)=>string}} opts
   */
  constructor({ file, encrypt, decrypt }) {
    this.file = file;
    this.encrypt = encrypt || ((s) => "plain:" + Buffer.from(s, "utf8").toString("base64"));
    this.decrypt = decrypt || ((s) => {
      if (s.startsWith("plain:")) return Buffer.from(s.slice(6), "base64").toString("utf8");
      if (s.startsWith("safe:")) throw new GatewayError("decrypt", "这条连接是用系统钥匙串加密的，当前环境无法解密。");
      return s || "";
    });
    this.data = { version: 1, activeId: null, connections: [] };
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.file)) return;
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (raw && Array.isArray(raw.connections)) {
        this.data = {
          version: 1,
          activeId: raw.activeId || null,
          connections: raw.connections.filter((c) => c && typeof c.id === "string"),
        };
      }
    } catch (e) {
      // 文件损坏：备份后从空开始，不让应用起不来
      try { fs.copyFileSync(this.file, this.file + ".broken-" + Date.now()); } catch {}
      this.data = { version: 1, activeId: null, connections: [] };
    }
  }

  _persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  _toPublic(c) {
    const ep = endpoints(c.protocol, c.baseUrl);
    let host = "";
    try { host = new URL(ep.base).host; } catch {}
    let key = "";
    let keyLocked = false;
    if (c.apiKeyEnc) {
      try { key = this.decrypt(c.apiKeyEnc); } catch { key = ""; keyLocked = true; }
    }
    return {
      id: c.id,
      name: c.name,
      protocol: c.protocol,
      baseUrl: c.baseUrl,
      model: c.model,
      temperature: c.temperature,
      maxTokens: c.maxTokens,
      headers: c.headers || {},
      vision: c.vision === true || (c.vision == null && looksVisionModel(c.model)),
      host,
      endpoint: { messages: ep.messages, models: ep.models },
      hasKey: !!key,
      keyHint: key ? "••••" + key.slice(-4) : "",
      keyLocked,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  }

  /** 给渲染进程的列表（脱敏） */
  list() {
    const active = this.data.connections.find((c) => c.id === this.data.activeId) || null;
    return {
      activeId: active ? active.id : null,
      connections: this.data.connections.map((c) => this._toPublic(c)),
    };
  }

  /** 主进程内部用：带明文 key */
  getInternal(id) {
    const c = this.data.connections.find((x) => x.id === id);
    if (!c) return null;
    let apiKey = "";
    try { apiKey = c.apiKeyEnc ? this.decrypt(c.apiKeyEnc) : ""; } catch { apiKey = ""; }
    return {
      id: c.id,
      name: c.name,
      protocol: c.protocol,
      baseUrl: c.baseUrl,
      apiKey,
      model: c.model,
      temperature: c.temperature,
      maxTokens: c.maxTokens,
      headers: c.headers || {},
      vision: c.vision === true || (c.vision == null && looksVisionModel(c.model)),
    };
  }

  activeInternal() {
    return this.data.activeId ? this.getInternal(this.data.activeId) : null;
  }

  /**
   * 新建或更新。apiKey 字段：undefined = 不改；"" = 显式清空（仅本地模型）；非空 = 覆盖。
   */
  save(input) {
    if (!input || typeof input !== "object") throw new GatewayError("bad_request", "无效的连接数据。");
    const existing = input.id ? this.data.connections.find((c) => c.id === input.id) : null;
    const protocol = PROTOCOLS.includes(input.protocol) ? input.protocol : DEFAULT_CONN.protocol;
    const baseUrl = validateBaseUrl(protocol, input.baseUrl);
    const model = String(input.model || "").trim();
    if (!model) throw new GatewayError("bad_request", "请填写模型名（例如 deepseek-chat / gpt-4o）。");

    const temperature = clampNum(input.temperature, 0, 2, DEFAULT_CONN.temperature);
    const maxTokens = Math.round(clampNum(input.maxTokens, 64, 128000, DEFAULT_CONN.maxTokens));

    let apiKeyEnc = existing ? existing.apiKeyEnc || "" : "";
    if (typeof input.apiKey === "string" && input.apiKey.trim() !== "") {
      apiKeyEnc = this.encrypt(input.apiKey.trim());
    } else if (input.clearKey === true) {
      apiKeyEnc = "";
    }

    // 非本机地址且没有 Key：允许保存（有些网关不需要 Key），但不强制
    let host = "";
    try { host = new URL(baseUrl).host; } catch {}
    const name = String(input.name || "").trim() || host || "未命名连接";

    const now = Date.now();
    const headers = sanitizeHeaders(input.headers);
    // 视觉理解能力：显式传布尔值就听用户的；否则沿用旧值 / 按模型名自动判断
    const vision = typeof input.vision === "boolean"
      ? input.vision
      : (existing && typeof existing.vision === "boolean" ? existing.vision : looksVisionModel(model));
    let rec;
    if (existing) {
      rec = { ...existing, name, protocol, baseUrl, model, temperature, maxTokens, headers, vision, apiKeyEnc, updatedAt: now };
      const i = this.data.connections.indexOf(existing);
      this.data.connections[i] = rec;
    } else {
      rec = {
        id: "conn_" + crypto.randomBytes(6).toString("hex"),
        name, protocol, baseUrl, apiKeyEnc, model, temperature, maxTokens, headers, vision,
        createdAt: now, updatedAt: now,
      };
      this.data.connections.push(rec);
    }
    if (!this.data.activeId || input.activate !== false) this.data.activeId = rec.id;
    if (this.data.connections.length === 1) this.data.activeId = rec.id;
    this._persist();
    return this._toPublic(rec);
  }

  remove(id) {
    const before = this.data.connections.length;
    this.data.connections = this.data.connections.filter((c) => c.id !== id);
    if (this.data.activeId === id) this.data.activeId = this.data.connections[0] ? this.data.connections[0].id : null;
    if (this.data.connections.length !== before) this._persist();
    return { activeId: this.data.activeId };
  }

  activate(id) {
    if (!this.data.connections.some((c) => c.id === id)) throw new GatewayError("not_found", "连接不存在。");
    this.data.activeId = id;
    this._persist();
    return this.list();
  }
}

function clampNum(v, min, max, dflt) {
  const n = typeof v === "number" ? v : parseFloat(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function sanitizeHeaders(h) {
  if (!h || typeof h !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(h)) {
    if (!k || typeof v !== "string" || v.length > 4096) continue;
    if (/^(host|content-length|content-type|connection|transfer-encoding)$/i.test(k)) continue; // 保留头不允许被覆盖
    out[k] = v;
  }
  return out;
}

/* ═══════════════ 请求构造 ═══════════════ */

function buildHeaders(conn) {
  const h = { "content-type": "application/json", accept: "text/event-stream, application/json" };
  if (conn.protocol === "anthropic") {
    if (conn.apiKey) h["x-api-key"] = conn.apiKey;
    h["anthropic-version"] = "2023-06-01";
  } else if (conn.apiKey) {
    h["authorization"] = "Bearer " + conn.apiKey;
  }
  Object.assign(h, sanitizeHeaders(conn.headers));
  return h;
}

/** 内部消息：{role:"system"|"user"|"assistant"|"tool", content, toolCalls?:[{id,name,args,argumentsJson}], toolCallId?, name?} */

function parseImageDataUrl(dataUrl) {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(String(dataUrl || ""));
  if (!m) return null;
  return { mime: /^image\//i.test(m[1]) ? m[1].toLowerCase() : "image/jpeg", data: m[2] };
}

/** 内部 user 消息 content 既可以是字符串，也可以是 [{type:"text",text}|{type:"image",dataUrl,name}] 多模态数组 */
function toOpenAIBody(conn, messages, tools) {
  const out = [];
  for (const m of messages) {
    if (m.role === "system") {
      out.push({ role: "system", content: String(m.content || "") });
    } else if (m.role === "user") {
      if (Array.isArray(m.content)) {
        const parts = [];
        for (const p of m.content) {
          if (!p || typeof p !== "object") continue;
          if (p.type === "text") parts.push({ type: "text", text: String(p.text == null ? "" : p.text) });
          else if (p.type === "image" && p.dataUrl) parts.push({ type: "image_url", image_url: { url: String(p.dataUrl) } });
        }
        const hasImage = parts.some((p) => p.type === "image_url");
        out.push({ role: "user", content: hasImage ? parts : parts.map((p) => p.text || "").join("\n") });
      } else {
        out.push({ role: "user", content: String(m.content || "") });
      }
    } else if (m.role === "assistant") {
      const msg = { role: "assistant", content: m.content ? String(m.content) : "" };
      if (Array.isArray(m.toolCalls) && m.toolCalls.length) {
        msg.tool_calls = m.toolCalls.map((t) => ({
          id: t.id,
          type: "function",
          function: { name: t.name, arguments: t.argumentsJson || JSON.stringify(t.args || {}) },
        }));
      }
      out.push(msg);
    } else if (m.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: m.toolCallId,
        content: typeof m.content === "string" ? m.content : JSON.stringify(m.content),
      });
    }
  }
  const body = {
    model: conn.model,
    messages: out,
    stream: true,
    temperature: conn.temperature,
    max_tokens: conn.maxTokens,
  };
  if (tools && tools.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    }));
    body.tool_choice = "auto";
  }
  return body;
}

function toAnthropicBody(conn, messages, tools) {
  const system = messages.filter((m) => m.role === "system").map((m) => String(m.content || "")).join("\n\n");
  const out = [];
  const pushMerged = (role, blocks) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") {
      if (Array.isArray(m.content)) {
        const blocks = [];
        for (const p of m.content) {
          if (!p || typeof p !== "object") continue;
          if (p.type === "text") { if (p.text != null && String(p.text) !== "") blocks.push({ type: "text", text: String(p.text) }); }
          else if (p.type === "image" && p.dataUrl) {
            const img = parseImageDataUrl(p.dataUrl);
            if (img) blocks.push({ type: "image", source: { type: "base64", media_type: img.mime, data: img.data } });
          }
        }
        if (!blocks.length) blocks.push({ type: "text", text: " " });
        pushMerged("user", blocks);
      } else {
        pushMerged("user", [{ type: "text", text: String(m.content || "") || " " }]);
      }
    } else if (m.role === "assistant") {
      const blocks = [];
      if (m.content) blocks.push({ type: "text", text: String(m.content) });
      for (const t of m.toolCalls || []) {
        blocks.push({ type: "tool_use", id: t.id, name: t.name, input: t.args || parseArgs(t.argumentsJson).args });
      }
      if (blocks.length) pushMerged("assistant", blocks);
    } else if (m.role === "tool") {
      const content = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      pushMerged("user", [{ type: "tool_result", tool_use_id: m.toolCallId, content: content || "(empty)" }]);
    }
  }
  const body = {
    model: conn.model,
    max_tokens: conn.maxTokens,
    temperature: conn.temperature,
    messages: out,
    stream: true,
  };
  if (system) body.system = system;
  if (tools && tools.length) {
    body.tools = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  }
  return body;
}

function parseArgs(raw) {
  if (raw == null) return { args: {} };
  if (typeof raw === "object") return { args: raw };
  const s = String(raw).trim();
  if (!s) return { args: {} };
  try {
    const v = JSON.parse(s);
    return { args: v && typeof v === "object" ? v : {} };
  } catch {
    return { args: {}, error: "模型给出的参数不是合法 JSON：" + s.slice(0, 120) };
  }
}

/* ═══════════════ HTTP 与错误 ═══════════════ */

async function doFetch(url, opts, timeoutMs, outerSignal) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = timeoutMs ? setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs) : null;
  const onOuter = () => ctrl.abort();
  if (outerSignal) {
    if (outerSignal.aborted) ctrl.abort();
    else outerSignal.addEventListener("abort", onOuter, { once: true });
  }
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (e) {
    if (timedOut) throw new GatewayError("timeout", "请求超时（" + Math.round(timeoutMs / 1000) + " 秒没有响应）：" + hostOf(url), { url });
    if (outerSignal && outerSignal.aborted) throw new GatewayError("aborted", "已停止。", { url });
    const cause = e && e.cause;
    const detail = (cause && (cause.code || cause.message)) || (e && e.message) || String(e);
    throw new GatewayError("network", "连不上 " + hostOf(url) + "（" + detail + "）。检查地址、网络或代理。", { url, retryable: true });
  } finally {
    if (timer) clearTimeout(timer);
    if (outerSignal) outerSignal.removeEventListener("abort", onOuter);
  }
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return url; }
}

async function httpError(res, url, bodyText) {
  let msg = "";
  try {
    const j = JSON.parse(bodyText);
    msg = (j.error && (j.error.message || j.error.msg || j.error)) || j.message || j.msg || "";
    if (typeof msg === "object") msg = JSON.stringify(msg);
  } catch {
    msg = bodyText.replace(/\s+/g, " ").slice(0, 240);
  }
  const s = res.status;
  let code = "http";
  let text = "请求失败（HTTP " + s + "）：" + (msg || res.statusText || "无详情");
  if (s === 401 || s === 403) { code = "auth"; text = "API Key 无效或没有权限（HTTP " + s + "）。" + (msg ? " " + msg : ""); }
  else if (s === 404) { code = "not_found"; text = "接口不存在（404）：" + url + "。请检查 API 地址是否需要带 /v1，或模型名是否正确。" + (msg ? " " + msg : ""); }
  else if (s === 429) { code = "rate_limit"; text = "被限流或额度不足（429）。" + (msg ? " " + msg : ""); }
  else if (s === 400 || s === 422) { code = "bad_request"; }
  else if (s >= 500) { code = "server"; text = "服务端错误（HTTP " + s + "）。" + (msg ? " " + msg : ""); }
  return new GatewayError(code, text, { status: s, url, body: bodyText, retryable: s === 429 || s >= 500 });
}

/* ═══════════════ SSE 解析 ═══════════════ */

/** 把 fetch 的响应体解析成 {event, data} 序列 */
async function* sseStream(body, signal) {
  const reader = body.getReader();
  const dec = new TextDecoder("utf-8");
  let buf = "";
  let evName = "";
  let dataLines = [];
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try { reader.cancel().catch(() => {}); } catch {}
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  const flush = () => {
    if (!dataLines.length) { evName = ""; return null; }
    const out = { event: evName, data: dataLines.join("\n") };
    evName = ""; dataLines = [];
    return out;
  };
  try {
    while (true) {
      if (aborted || (signal && signal.aborted)) throw new GatewayError("aborted", "已停止。");
      const { done, value } = await reader.read();
      if (aborted || (signal && signal.aborted)) throw new GatewayError("aborted", "已停止。");
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        let line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          const ev = flush();
          if (ev) yield ev;
        } else if (line.startsWith(":")) {
          // 注释 / 心跳
        } else if (line.startsWith("event:")) {
          evName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }
      }
    }
    buf += dec.decode();
    if (buf.trim()) {
      const line = buf.replace(/\r$/, "");
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (aborted || (signal && signal.aborted)) throw new GatewayError("aborted", "已停止。");
    const ev = flush();
    if (ev) yield ev;
  } finally {
    if (signal) { try { signal.removeEventListener("abort", onAbort); } catch {} }
    try { reader.releaseLock(); } catch {}
  }
}

/* ═══════════════ 模型列表 / 测试连接 ═══════════════ */

async function listModels(conn, { timeoutMs = 12000 } = {}) {
  const ep = endpoints(conn.protocol, conn.baseUrl);
  if (!ep.models) throw new GatewayError("bad_request", "请先填写 API 地址。");
  const headers = buildHeaders(conn);
  delete headers.accept;
  const res = await doFetch(ep.models, { method: "GET", headers }, timeoutMs);
  const bodyText = await res.text();
  if (!res.ok) throw await httpError(res, ep.models, bodyText);
  let ids = [];
  try {
    const j = JSON.parse(bodyText);
    const arr = Array.isArray(j) ? j : Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : [];
    ids = arr.map((m) => (typeof m === "string" ? m : m.id || m.name || m.model)).filter(Boolean);
    // 去重、排序
    ids = [...new Set(ids)].sort((a, b) => String(a).localeCompare(String(b)));
  } catch {
    throw new GatewayError("protocol", "模型列表返回的不是 JSON。", { url: ep.models, body: bodyText });
  }
  return ids;
}

/** 测试连接：先 GET /models；若无该接口再退回一次最小对话请求 */
async function probe(conn, { timeoutMs = 15000 } = {}) {
  const ep = endpoints(conn.protocol, conn.baseUrl);
  validateBaseUrl(conn.protocol, conn.baseUrl);
  if (!ep.messages) throw new GatewayError("bad_request", "请先填写 API 地址。");
  const t0 = Date.now();
  try {
    const models = await listModels(conn, { timeoutMs });
    return { ok: true, latency: Date.now() - t0, models: models.slice(0, 300), modelCount: models.length, via: "models" };
  } catch (e) {
    if (!(e instanceof GatewayError) || !["not_found", "http", "bad_request"].includes(e.code)) throw e;
    // /models 不可用：试一次非流式最小请求
    const body = conn.protocol === "anthropic"
      ? { model: conn.model || "claude-3-5-haiku-latest", max_tokens: 1, messages: [{ role: "user", content: "ping" }] }
      : { model: conn.model || "gpt-4o-mini", max_tokens: 1, messages: [{ role: "user", content: "ping" }], stream: false };
    const headers = buildHeaders(conn);
    headers.accept = "application/json";
    const res = await doFetch(ep.messages, { method: "POST", headers, body: JSON.stringify(body) }, timeoutMs);
    const text = await res.text();
    if (!res.ok) throw await httpError(res, ep.messages, text);
    return { ok: true, latency: Date.now() - t0, models: [], modelCount: 0, via: "chat", note: "模型列表接口不可用，但对话接口可达。" };
  }
}

/* ═══════════════ 流式对话 ═══════════════ */

/**
 * 发起一次流式对话。onEvent 收到：
 *   {type:"text", delta} | {type:"reasoning", delta}
 * 返回 { text, reasoning, toolCalls:[{id,name,argumentsJson,args,parseError?}], finishReason, usage }
 */
async function chatStream(conn, messages, { tools = [], signal, onEvent = () => {}, timeoutMs = 120000 } = {}) {
  validateBaseUrl(conn.protocol, conn.baseUrl);
  if (!conn.model) throw new GatewayError("bad_request", "还没有选择模型。");
  const ep = endpoints(conn.protocol, conn.baseUrl);
  const headers = buildHeaders(conn);
  const body = conn.protocol === "anthropic" ? toAnthropicBody(conn, messages, tools) : toOpenAIBody(conn, messages, tools);
  const res = await doFetch(ep.messages, { method: "POST", headers, body: JSON.stringify(body) }, timeoutMs, signal);
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw await httpError(res, ep.messages, bodyText);
  }
  const ctype = (res.headers.get("content-type") || "").toLowerCase();
  if (!ctype.includes("text/event-stream")) {
    // 有些兼容网关无视 stream:true，直接回完整 JSON —— 兼容处理
    const text = await res.text();
    if (signal && signal.aborted) throw new GatewayError("aborted", "已停止。");
    const full = parseFullResponse(conn.protocol, text, ep.messages);
    if (full.text) onEvent({ type: "text", delta: full.text });
    return full;
  }
  if (conn.protocol === "anthropic") return readAnthropicStream(res.body, onEvent, signal);
  return readOpenAIStream(res.body, onEvent, signal);
}

function readOpenAIStream(body, onEvent, signal) {
  return (async () => {
    let text = "";
    let reasoning = "";
    let finishReason = null;
    let usage = null;
    const slots = new Map(); // index -> {id,name,args}
    for await (const ev of sseStream(body, signal)) {
      if (signal && signal.aborted) throw new GatewayError("aborted", "已停止。");
      const data = ev.data;
      if (data === "[DONE]") break;
      if (!data || data === "{") continue;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      if (j.error) {
        const m = typeof j.error === "string" ? j.error : j.error.message || JSON.stringify(j.error);
        throw new GatewayError("server", "模型返回错误：" + m, { body: data });
      }
      if (j.usage) usage = j.usage;
      const ch = j.choices && j.choices[0];
      if (!ch) continue;
      const d = ch.delta || ch.message || {};
      if (typeof d.content === "string" && d.content) {
        text += d.content;
        onEvent({ type: "text", delta: d.content });
      }
      if (typeof d.reasoning_content === "string" && d.reasoning_content) {
        reasoning += d.reasoning_content;
        onEvent({ type: "reasoning", delta: d.reasoning_content });
      } else if (typeof d.reasoning === "string" && d.reasoning && !d.content) {
        reasoning += d.reasoning;
        onEvent({ type: "reasoning", delta: d.reasoning });
      }
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const idx = Number.isInteger(tc.index) ? tc.index : 0;
          const slot = slots.get(idx) || { id: "", name: "", args: "" };
          if (tc.id) slot.id = tc.id;
          if (tc.function) {
            if (tc.function.name) slot.name += tc.function.name;
            if (typeof tc.function.arguments === "string") slot.args += tc.function.arguments;
          }
          slots.set(idx, slot);
        }
      }
      if (ch.finish_reason) finishReason = ch.finish_reason;
    }
    if (signal && signal.aborted) throw new GatewayError("aborted", "已停止。");
    const toolCalls = [...slots.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => finalizeToolCall(s)).filter((t) => t.name);
    return { text, reasoning, toolCalls, finishReason, usage };
  })();
}

function readAnthropicStream(body, onEvent, signal) {
  return (async () => {
    let text = "";
    let reasoning = "";
    let finishReason = null;
    let usage = null;
    const blocks = new Map(); // index -> {type,id,name,json, text}
    for await (const ev of sseStream(body, signal)) {
      if (signal && signal.aborted) throw new GatewayError("aborted", "已停止。");
      if (!ev.data) continue;
      let j;
      try { j = JSON.parse(ev.data); } catch { continue; }
      const type = j.type || ev.event;
      if (type === "error") {
        const m = (j.error && (j.error.message || j.error.type)) || "未知错误";
        throw new GatewayError("server", "模型返回错误：" + m, { body: ev.data });
      }
      if (type === "message_start") {
        usage = (j.message && j.message.usage) || usage;
      } else if (type === "content_block_start") {
        const cb = j.content_block || {};
        blocks.set(j.index, { type: cb.type, id: cb.id, name: cb.name, json: "", text: cb.text || "" });
        if (cb.type === "text" && cb.text) { text += cb.text; onEvent({ type: "text", delta: cb.text }); }
      } else if (type === "content_block_delta") {
        const b = blocks.get(j.index);
        const d = j.delta || {};
        if (d.type === "text_delta" && d.text) {
          if (b) b.text += d.text;
          text += d.text;
          onEvent({ type: "text", delta: d.text });
        } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
          if (b) b.json += d.partial_json;
        } else if (d.type === "thinking_delta" && d.thinking) {
          reasoning += d.thinking;
          onEvent({ type: "reasoning", delta: d.thinking });
        }
      } else if (type === "message_delta") {
        if (j.delta && j.delta.stop_reason) finishReason = j.delta.stop_reason;
        if (j.usage) usage = { ...(usage || {}), ...j.usage };
      }
    }
    const toolCalls = [];
    if (signal && signal.aborted) throw new GatewayError("aborted", "已停止。");
    for (const [, b] of [...blocks.entries()].sort((a, c) => a[0] - c[0])) {
      if (b.type === "tool_use") toolCalls.push(finalizeToolCall({ id: b.id || "toolu_" + toolCalls.length, name: b.name, args: b.json }));
    }
    return { text, reasoning, toolCalls, finishReason, usage };
  })();
}

function finalizeToolCall(s) {
  const parsed = parseArgs(s.args);
  return {
    id: s.id || "call_" + crypto.randomBytes(4).toString("hex"),
    name: s.name,
    argumentsJson: typeof s.args === "string" ? s.args : JSON.stringify(s.args || {}),
    args: parsed.args,
    ...(parsed.error ? { parseError: parsed.error } : {}),
  };
}

/** 非流式完整响应（兼容网关不支持 stream 的情况） */
function parseFullResponse(protocol, raw, url) {
  let j;
  try { j = JSON.parse(raw); } catch {
    throw new GatewayError("protocol", "接口返回的不是 JSON 也不是事件流。", { url, body: raw });
  }
  if (j.error) {
    const m = typeof j.error === "string" ? j.error : j.error.message || JSON.stringify(j.error);
    throw new GatewayError("server", "模型返回错误：" + m, { url, body: raw });
  }
  if (protocol === "anthropic") {
    const blocks = Array.isArray(j.content) ? j.content : [];
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
    const toolCalls = blocks.filter((b) => b.type === "tool_use").map((b) => finalizeToolCall({ id: b.id, name: b.name, args: JSON.stringify(b.input || {}) }));
    return { text, reasoning: "", toolCalls, finishReason: j.stop_reason || null, usage: j.usage || null };
  }
  const ch = (j.choices && j.choices[0]) || {};
  const msg = ch.message || {};
  const toolCalls = (msg.tool_calls || []).map((t) => finalizeToolCall({ id: t.id, name: t.function && t.function.name, args: (t.function && t.function.arguments) || "{}" }));
  return { text: msg.content || "", reasoning: msg.reasoning_content || "", toolCalls, finishReason: ch.finish_reason || null, usage: j.usage || null };
}

module.exports = {
  PROTOCOLS,
  GatewayError,
  normalizeBase,
  endpoints,
  validateBaseUrl,
  looksVisionModel,
  ConnectionStore,
  listModels,
  probe,
  chatStream,
  // 仅测试用
  _internals: { toOpenAIBody, toAnthropicBody, sseStream, parseFullResponse, looksVisionModel },
};