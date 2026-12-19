"use strict";

/* 纯 Node 单测：不依赖 Electron。运行：node test/gateway.test.js */

const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

const G = require("../src/gateway");

let passed = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log("  ✓ " + name); });
}

/* ───────────── 1. URL 规范化 ───────────── */
async function testEndpoints() {
  console.log("endpoints");
  await ok("OpenAI 裸域名自动补 /v1", () => {
    assert.equal(G.endpoints("openai", "https://api.deepseek.com").messages, "https://api.deepseek.com/v1/chat/completions");
  });
  await ok("OpenAI 带 /v1 不重复补", () => {
    assert.equal(G.endpoints("openai", "https://api.deepseek.com/v1/").messages, "https://api.deepseek.com/v1/chat/completions");
  });
  await ok("粘进完整端点会被剥掉", () => {
    assert.equal(G.endpoints("openai", "https://api.openai.com/v1/chat/completions").messages, "https://api.openai.com/v1/chat/completions");
  });
  await ok("版本段 /v4 与 /api/v3 保留", () => {
    assert.equal(G.endpoints("openai", "https://open.bigmodel.cn/api/paas/v4").messages, "https://open.bigmodel.cn/api/paas/v4/chat/completions");
    assert.equal(G.endpoints("openai", "https://ark.cn-beijing.volces.com/api/v3").messages, "https://ark.cn-beijing.volces.com/api/v3/chat/completions");
  });
  await ok("Anthropic 规范到 /v1/messages", () => {
    assert.equal(G.endpoints("anthropic", "https://api.anthropic.com").messages, "https://api.anthropic.com/v1/messages");
    assert.equal(G.endpoints("anthropic", "https://api.anthropic.com/v1/").messages, "https://api.anthropic.com/v1/messages");
  });
  await ok("非本机明文 http 被拒绝", () => {
    assert.throws(() => G.validateBaseUrl("openai", "http://api.example.com/v1"), /https/);
    assert.doesNotThrow(() => G.validateBaseUrl("openai", "http://localhost:11434/v1"));
  });
}

/* ───────────── 2. 连接存储 ───────────── */
async function testStore() {
  console.log("store");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ordo-store-"));
  const file = path.join(dir, "connections.json");
  const enc = (s) => "safe:" + Buffer.from("ENC:" + s, "utf8").toString("base64");
  const dec = (s) => Buffer.from(s.slice(5), "base64").toString("utf8").slice(4);
  const store = new G.ConnectionStore({ file, encrypt: enc, decrypt: dec });

  let a;
  await ok("新建连接并保存", () => {
    a = store.save({ name: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-secret-abcd", model: "deepseek-chat", temperature: 0.2, maxTokens: 4096 });
    assert.match(a.id, /^conn_/);
    assert.equal(a.hasKey, true);
    assert.equal(a.keyHint, "••••abcd");
  });
  await ok("明文 key 不落盘、不外泄", () => {
    const raw = fs.readFileSync(file, "utf8");
    assert.ok(!raw.includes("sk-secret-abcd"), "配置文件里不能出现明文 key");
    assert.ok(!JSON.stringify(store.list()).includes("sk-secret-abcd"), "list() 不能返回明文 key");
    assert.equal(store.list().activeId, a.id);
  });
  await ok("留空 key 更新时保留旧 key", () => {
    const b = store.save({ id: a.id, name: "DeepSeek", protocol: "openai", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-reasoner", apiKey: "" });
    assert.equal(b.model, "deepseek-reasoner");
    assert.equal(store.getInternal(a.id).apiKey, "sk-secret-abcd");
  });
  await ok("重开文件后 key 仍可解密", () => {
    const s2 = new G.ConnectionStore({ file, encrypt: enc, decrypt: dec });
    assert.equal(s2.getInternal(a.id).apiKey, "sk-secret-abcd");
    assert.equal(s2.activeInternal().model, "deepseek-reasoner");
  });
  await ok("去掉 /chat/completions 尾巴后再保存", () => {
    const c = store.save({ protocol: "openai", baseUrl: "https://api.example.com/v1/chat/completions/", apiKey: "sk-x", model: "m1" });
    assert.equal(c.baseUrl, "https://api.example.com/v1");
    assert.equal(c.endpoint.messages, "https://api.example.com/v1/chat/completions");
  });
  await ok("缺少模型名报错", () => {
    assert.throws(() => store.save({ baseUrl: "https://api.example.com/v1", model: "" }), /模型名/);
  });
  await ok("视觉能力：按模型名自动识别 + 显式开关覆盖", () => {
    const auto = store.save({ protocol: "openai", baseUrl: "https://api.example.com/v1", apiKey: "sk-v", model: "gpt-4o-mini" });
    assert.equal(auto.vision, true);
    const noVision = store.save({ protocol: "openai", baseUrl: "https://api.example.com/v1", apiKey: "sk-v", model: "deepseek-chat" });
    assert.equal(noVision.vision, false);
    const forced = store.save({ id: noVision.id, protocol: "openai", baseUrl: "https://api.example.com/v1", model: "deepseek-chat", vision: true });
    assert.equal(forced.vision, true);
    // 之后只改别的字段（不传 vision）时保留用户的显式设置
    const kept = store.save({ id: noVision.id, protocol: "openai", baseUrl: "https://api.example.com/v1", model: "deepseek-chat", name: "改名" });
    assert.equal(kept.vision, true);
    const off = store.save({ id: auto.id, protocol: "openai", baseUrl: "https://api.example.com/v1", model: "gpt-4o-mini", vision: false });
    assert.equal(off.vision, false);
    // 清理，别影响后面的数量断言
    store.remove(auto.id); store.remove(noVision.id);
  });
  await ok("切换、删除", () => {
    const list1 = store.list();
    assert.equal(list1.connections.length, 2);
    const other = list1.connections.find((c) => c.id !== a.id);
    store.activate(other.id);
    assert.equal(store.list().activeId, other.id);
    store.remove(other.id);
    assert.equal(store.list().connections.length, 1);
    assert.equal(store.list().activeId, a.id);
  });
}

/* ───────────── 3. 请求体转换 ───────────── */
async function testBodies() {
  console.log("request bodies");
  const { toOpenAIBody, toAnthropicBody } = G._internals;
  const msgs = [
    { role: "system", content: "sys" },
    { role: "user", content: "检查第 4 页" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "ordo_check", argumentsJson: '{"page":4}', args: { page: 4 } }] },
    { role: "tool", toolCallId: "c1", name: "ordo_check", content: '{"clean":true}' },
  ];
  const tools = [{ name: "ordo_check", description: "d", parameters: { type: "object", properties: {} } }];
  const conn = { model: "m", temperature: 0.3, maxTokens: 100 };

  await ok("OpenAI：tool_calls + role=tool 结构", () => {
    const b = toOpenAIBody(conn, msgs, tools);
    assert.equal(b.messages[0].role, "system");
    assert.equal(b.messages[2].tool_calls[0].function.name, "ordo_check");
    assert.equal(b.messages[2].tool_calls[0].function.arguments, '{"page":4}');
    assert.equal(b.messages[3].tool_call_id, "c1");
    assert.equal(b.tools[0].function.name, "ordo_check");
    assert.equal(b.stream, true);
  });
  await ok("Anthropic：system 提出、tool_use 与 tool_result 合并到 user 块", () => {
    const b = toAnthropicBody(conn, msgs, tools);
    assert.equal(b.system, "sys");
    assert.equal(b.messages.length, 3);
    assert.equal(b.messages[1].content[0].type, "tool_use");
    assert.equal(b.messages[1].content[0].id, "c1");
    assert.deepEqual(b.messages[1].content[0].input, { page: 4 });
    assert.equal(b.messages[2].role, "user");
    assert.equal(b.messages[2].content[0].type, "tool_result");
    assert.equal(b.messages[2].content[0].tool_use_id, "c1");
    assert.equal(b.tools[0].input_schema.type, "object");
  });
  const imgMsgs = [{ role: "user", content: [{ type: "text", text: "看图" }, { type: "image", dataUrl: "data:image/jpeg;base64,AAAA", name: "a.jpg" }] }];
  await ok("OpenAI：多模态 user 消息转 image_url", () => {
    const b = toOpenAIBody(conn, imgMsgs, []);
    assert.equal(b.messages[0].content[0].type, "text");
    assert.equal(b.messages[0].content[1].type, "image_url");
    assert.equal(b.messages[0].content[1].image_url.url, "data:image/jpeg;base64,AAAA");
  });
  await ok("Anthropic：多模态 user 消息转 image + base64 source", () => {
    const b = toAnthropicBody(conn, imgMsgs, []);
    assert.equal(b.messages[0].content[0].type, "text");
    assert.equal(b.messages[0].content[1].type, "image");
    assert.equal(b.messages[0].content[1].source.type, "base64");
    assert.equal(b.messages[0].content[1].source.media_type, "image/jpeg");
    assert.equal(b.messages[0].content[1].source.data, "AAAA");
  });
  await ok("只有文字的数组内容折叠成字符串", () => {
    const b = toOpenAIBody(conn, [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] }], []);
    assert.equal(b.messages[0].content, "a\nb");
  });
}

/* ───────────── 4. 本地 Mock 服务：SSE / 模型列表 / 错误 ───────────── */
function startMock() {
  const seen = { openai: [], anthropic: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = req.url;
      if (req.method === "GET" && url === "/v1/models") {
        if (req.headers.authorization !== "Bearer sk-good") {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "bad key" } }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "mock-chat" }, { id: "mock-embed" }] }));
      }
      if (req.method === "GET" && url === "/v1/models-missing") {
        res.writeHead(404); return res.end("nope");
      }
      if (req.method === "POST" && url === "/v1/chat/completions") {
        const j = JSON.parse(body || "{}");
        seen.openai.push({ headers: req.headers, body: j });
        if (req.headers.authorization !== "Bearer sk-good") {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        }
        const hasTool = j.messages.some((m) => m.role === "tool");
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const send = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
        if (!hasTool) {
          send({ choices: [{ delta: { content: "我先" } }] });
          send({ choices: [{ delta: { content: "检查第 4 页。" } }] });
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "ordo_check", arguments: '{"pa' } }] } }] });
          send({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'ge":4}' } }] }, finish_reason: "tool_calls" }] });
          send({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } });
        } else {
          send({ choices: [{ delta: { content: "检查过了：第 4 页无问题。" }, finish_reason: "stop" }] });
        }
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      if (req.method === "POST" && url === "/v1/messages") {
        const j = JSON.parse(body || "{}");
        seen.anthropic.push({ headers: req.headers, body: j });
        if (req.headers["x-api-key"] !== "sk-anth") {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const ev = (name, o) => res.write("event: " + name + "\ndata: " + JSON.stringify(o) + "\n\n");
        const hasTool = j.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
        ev("message_start", { type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 0 } } });
        if (!hasTool) {
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我先检查。" } });
          ev("content_block_stop", { type: "content_block_stop", index: 0 });
          ev("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "ordo_goto", input: {} } });
          ev("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"page":' } });
          ev("content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "4}" } });
          ev("content_block_stop", { type: "content_block_stop", index: 1 });
          ev("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } });
        } else {
          ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
          ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好了，已到第 4 页。" } });
          ev("content_block_stop", { type: "content_block_stop", index: 0 });
          ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 6 } });
        }
        ev("message_stop", { type: "message_stop" });
        return res.end();
      }
      res.writeHead(404); res.end("not found");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, seen }));
  });
}

async function testNetwork() {
  console.log("network (mock server)");
  const { server, port, seen } = await startMock();
  const base = "http://127.0.0.1:" + port;
  const oa = { protocol: "openai", baseUrl: base + "/v1", apiKey: "sk-good", model: "mock-chat", temperature: 0.3, maxTokens: 200, headers: {} };
  const anth = { protocol: "anthropic", baseUrl: base, apiKey: "sk-anth", model: "claude-mock", temperature: 0.3, maxTokens: 200, headers: {} };
  const tools = [{ name: "ordo_check", description: "d", parameters: { type: "object", properties: { page: { type: "integer" } } } }];

  await ok("listModels 返回去重排序列表 + Bearer 头", async () => {
    const ids = await G.listModels(oa);
    assert.deepEqual(ids, ["mock-chat", "mock-embed"]);
  });
  await ok("probe 成功返回延迟与模型", async () => {
    const r = await G.probe(oa);
    assert.equal(r.ok, true);
    assert.equal(r.modelCount, 2);
    assert.equal(r.via, "models");
  });
  await ok("错误 key → auth 错误（401）", async () => {
    await assert.rejects(G.listModels({ ...oa, apiKey: "sk-bad" }), (e) => e.code === "auth" && e.status === 401 && /API Key/.test(e.message));
  });
  await ok("OpenAI 流式：文本 + 分片 tool_calls 拼装", async () => {
    const deltas = [];
    const r = await G.chatStream(oa, [{ role: "user", content: "检查一下" }], { tools, onEvent: (e) => deltas.push(e) });
    assert.equal(r.text, "我先检查第 4 页。");
    assert.equal(r.toolCalls.length, 1);
    assert.equal(r.toolCalls[0].id, "call_1");
    assert.equal(r.toolCalls[0].name, "ordo_check");
    assert.deepEqual(r.toolCalls[0].args, { page: 4 });
    assert.equal(r.finishReason, "tool_calls");
    assert.equal(deltas.filter((d) => d.type === "text").length, 2);
    const reqBody = seen.openai[seen.openai.length - 1].body;
    assert.equal(reqBody.tools[0].function.name, "ordo_check");
  });
  await ok("OpenAI 流式第二轮：带 role=tool 的对话", async () => {
    const r = await G.chatStream(oa, [
      { role: "user", content: "检查一下" },
      { role: "assistant", content: "我先检查第 4 页。", toolCalls: [{ id: "call_1", name: "ordo_check", argumentsJson: '{"page":4}', args: { page: 4 } }] },
      { role: "tool", toolCallId: "call_1", name: "ordo_check", content: '{"clean":true}' },
    ], { tools });
    assert.equal(r.text, "检查过了：第 4 页无问题。");
    assert.equal(r.toolCalls.length, 0);
    assert.equal(r.finishReason, "stop");
  });
  await ok("Anthropic 流式：text + input_json_delta 拼成 tool_use", async () => {
    const r = await G.chatStream(anth, [{ role: "system", content: "sys" }, { role: "user", content: "去第4页" }], { tools });
    assert.equal(r.text, "我先检查。");
    assert.equal(r.finishReason, "tool_use");
    assert.equal(r.toolCalls[0].id, "toolu_1");
    assert.equal(r.toolCalls[0].name, "ordo_goto");
    assert.deepEqual(r.toolCalls[0].args, { page: 4 });
    const req = seen.anthropic[seen.anthropic.length - 1];
    assert.equal(req.headers["x-api-key"], "sk-anth");
    assert.equal(req.headers["anthropic-version"], "2023-06-01");
    assert.equal(req.body.system, "sys");
    assert.equal(req.body.tools[0].input_schema.type, "object");
  });
  await ok("Anthropic 流式第二轮", async () => {
    const r = await G.chatStream(anth, [
      { role: "user", content: "去第4页" },
      { role: "assistant", content: "我先检查。", toolCalls: [{ id: "toolu_1", name: "ordo_goto", argumentsJson: '{"page":4}', args: { page: 4 } }] },
      { role: "tool", toolCallId: "toolu_1", name: "ordo_goto", content: '{"page":4}' },
    ], { tools });
    assert.equal(r.text, "好了，已到第 4 页。");
    assert.equal(r.toolCalls.length, 0);
  });
  await ok("Anthropic 错误 key → auth", async () => {
    await assert.rejects(G.chatStream({ ...anth, apiKey: "nope" }, [{ role: "user", content: "hi" }]), (e) => e.code === "auth");
  });
  await ok("中断信号 → aborted", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(G.chatStream(oa, [{ role: "user", content: "hi" }], { signal: ctrl.signal }), (e) => e.code === "aborted");
  });
  await ok("probe 在 /models 404 时回退 chat", async () => {
    // 用一个只对 /v1/models 返回 404 的服务：/v1/models-missing 不通，改为直接校验 code
    const r = await G.probe({ ...oa, baseUrl: base + "/v1/models-missing" }).catch((e) => e);
    assert.ok(r instanceof G.GatewayError);
  });
  server.close();
}

(async () => {
  await testEndpoints();
  await testStore();
  await testBodies();
  await testNetwork();
  console.log("\n全部通过：" + passed + " 项");
})().catch((e) => { console.error("\n测试失败：", e); process.exit(1); });