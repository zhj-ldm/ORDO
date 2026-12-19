"use strict";

/**
 * Electron 端到端冒烟测试（由 main.js 在 ORDO_SMOKE=1 时调用）
 *   ORDO_SMOKE=1 ORDO_USER_DATA=/tmp/ordo-smoke-data npx electron .
 *
 * 流程：本地 mock 模型 → 预置一条连接 → 打开设置弹层截图 → 发送一句中文
 *       → 模型 4 轮工具调用（插入媒体 → 检查 → 自动落位 → 汇报）→ 截图 → 退出
 */

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

function startMock() {
  const log = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/v1/models") {
        if (req.headers.authorization !== "Bearer sk-smoke-1234") {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "bad key" } }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ data: [{ id: "mock-embed" }, { id: "mock-ordo-chat" }] }));
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        if (req.headers.authorization !== "Bearer sk-smoke-1234") {
          res.writeHead(401, { "content-type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
        }
        const j = JSON.parse(body || "{}");
        log.push(j);
        const toolCount = j.messages.filter((m) => m.role === "tool").length;
        const lastUser = [...j.messages].reverse().find((m) => m.role === "user");
        const slowMode = !!(lastUser && /慢速测试/.test(String(lastUser.content || "")));
        if (slowMode) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
          let closed = false, i = 0;
          res.on("close", () => { closed = true; });
          const t = setInterval(() => {
            if (closed) { clearInterval(t); return; }
            i++;
            res.write("data: " + JSON.stringify({ choices: [{ delta: { content: "慢" + i + " " } }] }) + "\n\n");
            if (i >= 40) { clearInterval(t); res.write("data: [DONE]\n\n"); res.end(); }
          }, 200);
          return;
        }
        const loopMode = !!(lastUser && /循环测试/.test(String(lastUser.content || "")));
        let text = "", tc = null;
        if (loopMode) {
          if (toolCount < 10) tc = { id: "call_loop_" + (toolCount + 1), name: "ordo_check", args: {} };
          else text = "循环完成：连续 " + toolCount + " 轮工具调用后正常收尾。";
        } else if (toolCount === 0) {
          tc = { id: "call_s1", name: "ordo_insert_media", args: { page: 4, x: 200, y: 210, w: 320, h: 190 } };
        } else if (toolCount === 1) {
          tc = { id: "call_s2", name: "ordo_check", args: { page: 4 } };
        } else if (toolCount === 2) {
          tc = { id: "call_s3", name: "ordo_place_media", args: { page: 4 } };
        } else if (toolCount === 3) {
          tc = { id: "call_s4", name: "ordo_check", args: { page: 4 } };
        } else {
          text = "已在第 4 页插入媒体块，并自动挪到不压字的位置；检查器确认这一页无问题。";
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        const send = (o) => res.write("data: " + JSON.stringify(o) + "\n\n");
        if (text) {
          for (const ch of text.match(/.{1,12}/g) || []) send({ choices: [{ delta: { content: ch } }] });
          send({ choices: [{ delta: {}, finish_reason: "stop" }] });
        } else {
          send({ choices: [{ delta: { content: "好的，" } }] });
          send({ choices: [{ delta: { tool_calls: [{ index: 0, id: tc.id, type: "function", function: { name: tc.name, arguments: JSON.stringify(tc.args) } }] } }] });
          send({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
        }
        res.write("data: [DONE]\n\n");
        return res.end();
      }
      res.writeHead(404); res.end("not found");
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, log })));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(win, file) {
  const img = await win.webContents.capturePage();
  fs.writeFileSync(file, img.toPNG());
}

function run({ app, getWindow, store }) {
  const out = { ok: false };
  (async () => {
    try {
      const mock = await startMock();
      const base = "http://127.0.0.1:" + mock.port + "/v1";
      store.save({ name: "Mock 模型", protocol: "openai", baseUrl: base, apiKey: "sk-smoke-1234", model: "mock-ordo-chat", temperature: 0.2, maxTokens: 1024, vision: true, activate: true });

      const win = getWindow();
      if (win.webContents.isLoading()) await new Promise((r) => win.webContents.once("did-finish-load", r));
      await sleep(1400);
      const wc = win.webContents;

      const boot = await wc.executeJavaScript('({hasOrdo: !!window.ordo, cls: document.body.className, label: document.querySelector("#connLabel").textContent, live: document.querySelector("#btnConn").classList.contains("is-live")})');
      out.boot = boot;
      out.chip = await wc.executeJavaScript(`(()=>{const b=document.querySelector("#btnConn"),l=document.querySelector("#connLabel"),e=document.querySelector("#btnEdit");const br=b.getBoundingClientRect(),lr=l.getBoundingClientRect(),er=e.getBoundingClientRect();const cb=getComputedStyle(b);return {bw:Math.round(br.width),bh:Math.round(br.height),lw:Math.round(lr.width),brRight:Math.round(br.right),editLeft:Math.round(er.left),editCenter:Math.round(er.left+er.width/2),overlap:!(br.right<=er.left||br.left>=er.right),text:l.textContent,cw:cb.width,disp:cb.display}})()`);

      // 1) 先用真实鼠标点击连接胶囊：验证它在可拖动顶栏里能收到点击（不是被拖拽区吞掉）
      const hit = await wc.executeJavaScript('(()=>{const r=document.querySelector("#btnConn").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}})()');
      wc.sendInputEvent({ type: "mouseDown", x: hit.x, y: hit.y, button: "left", clickCount: 1 });
      wc.sendInputEvent({ type: "mouseUp", x: hit.x, y: hit.y, button: "left", clickCount: 1 });
      await sleep(700);
      out.clickOpensModal = await wc.executeJavaScript('document.querySelector("#connModal").classList.contains("on")');
      if (out.clickOpensModal) await wc.executeJavaScript("closeConnModal()");
      await sleep(200);

      // 1b) 设置弹层
      await wc.executeJavaScript("openConnModal()");
      await sleep(700);
      await shot(win, "/tmp/ordo-conn.png");
      out.modalOpen = await wc.executeJavaScript('document.querySelector("#connModal").classList.contains("on")');
      out.modalValues = await wc.executeJavaScript('({base: document.querySelector("#fBase").value, model: document.querySelector("#fModel").value, ph: document.querySelector("#fKey").placeholder, endpoint: document.querySelector("#endpointHint").textContent})');

      // 2) 测试连接（真实走 IPC → mock /v1/models）
      await wc.executeJavaScript('document.querySelector("#btnTest").click()');
      await sleep(900);
      out.testStatus = await wc.executeJavaScript('document.querySelector("#connStatus").textContent');
      await shot(win, "/tmp/ordo-conn-tested.png");
      await wc.executeJavaScript("closeConnModal()");
      await sleep(300);

      // 3) 发一句话，走真实模型 + 工具循环
      await wc.executeJavaScript('document.querySelector("#input").value = "在第 4 页插入一个媒体块，别压住文字"; document.querySelector("#btnSend").click()');
      const t0 = Date.now();
      let busy = true;
      while (Date.now() - t0 < 15000) {
        await sleep(300);
        busy = await wc.executeJavaScript("CHAT.busy");
        if (!busy) break;
      }
      await sleep(500);
      out.busy = busy;
      out.feed = await wc.executeJavaScript('document.querySelector("#feed").innerText');
      out.toolLines = await wc.executeJavaScript('document.querySelectorAll("#feed .tool").length');
      out.diag = await wc.executeJavaScript('document.querySelector("#diagTxt").textContent');
      out.mediaOnPage4 = await wc.executeJavaScript('[3].map(i => S.pages[i].querySelectorAll("[data-media]").length)[0]');
      out.lastMedia = await wc.executeJavaScript('(()=>{const els=S.pages[3].querySelectorAll("[data-media]");const el=els[els.length-1];return el?{left:el.style.left,top:el.style.top,w:el.style.width,h:el.style.height}:null})()');
      out.history = await wc.executeJavaScript("CHAT.history.map(m => ({role: m.role, tools: (m.toolCalls||[]).map(t=>t.name), tc: m.toolCallId}))");
      out.mockRequests = mock.log.length;
      out.usedTools = mock.log[0] && mock.log[0].tools ? mock.log[0].tools.map((t) => t.function.name) : [];
      await shot(win, "/tmp/ordo-chat.png");

      // 4) 切到运行模式看是否正常（只是确认按钮与模式没被破坏）
      await wc.executeJavaScript('setMode("run")');
      await sleep(500);
      out.runMode = await wc.executeJavaScript('document.body.classList.contains("run")');
      await wc.executeJavaScript('setMode("edit")');

      // 5) 新能力：新建/清空文档、加页、删页、写页、读页（全在当前窗口）
      out.docOps = await wc.executeJavaScript(`(async()=>{
        const a = await execTool("ordo_new_document",{title:"测试文档",pages:["# 周报\\n本周完成三件事。\\n- 第一件\\n- 第二件","## 第二页\\n> 引用一句"]});
        const b = await execTool("ordo_add_page",{markdown:"## 插入的第三页"});
        const c = await execTool("ordo_delete_page",{page:1});
        const d = await execTool("ordo_set_page_content",{page:2,markdown:"# 改写后\\n这是新的正文。"});
        const e = await execTool("ordo_get_page",{page:2});
        const st = await execTool("ordo_get_state",{});
        return {a,b,c,d,e,pages:st.pages,page:st.page,title:document.querySelector("#fname").textContent,pageList:st.pageList,railCount:document.querySelectorAll("#rail .th").length,runrailCount:document.querySelectorAll("#runrail span").length};
      })()`);
      await sleep(500);

      // 6) 电脑控制：真实跑一条 shell；危险命令被拦
      out.sys = await wc.executeJavaScript(`(async()=>{
        const ok = await execTool("sys_shell",{command:"echo hello-ordo && pwd"});
        const bad = await execTool("sys_shell",{command:"rm -rf /"});
        return {ok,bad};
      })()`);
      await sleep(400);
      await shot(win, "/tmp/ordo-newdoc.png");

      const docOk = out.docOps && out.docOps.pages === 2 && out.docOps.page === 2 && out.docOps.title === "测试文档.ordo" && out.docOps.railCount === 2 && out.docOps.runrailCount === 2 && out.docOps.pageList.length === 2 && out.docOps.pageList[1].preview.includes("改写后") && out.docOps.e.text.includes("这是新的正文");
      const sysOk = out.sys && out.sys.ok && out.sys.ok.exitCode === 0 && /hello-ordo/.test(out.sys.ok.stdout || "") && out.sys.bad && out.sys.bad.error && /拦下/.test(out.sys.bad.error);
      const docSysOk = !!(docOk && sysOk);

      // 7) 新能力：页内步进动画（像 PPT 点一下出一项）+ 页面尺寸/比例 + 圆形发送按钮
      out.feat = await wc.executeJavaScript(`(async()=>{
        await execTool("ordo_new_document",{title:"步进测试",pages:["# 封面\\n说明文字\\n++ 第一条要点\\n++ 第二条要点"]});
        const g1 = await execTool("ordo_get_page",{});
        const st0 = await execTool("ordo_get_state",{});
        const step1 = await execTool("ordo_step",{action:"next"});
        const step2 = await execTool("ordo_step",{action:"next"});
        const step3 = await execTool("ordo_step",{action:"all"});
        await execTool("ordo_add_page",{markdown:"## 普通页面\\n\\n第一段\\n\\n第二段\\n\\n第三段"});
        const ss = await execTool("ordo_set_steps",{steps:[2,3]});
        const g2 = await execTool("ordo_get_page",{});
        const sz = await execTool("ordo_set_page_size",{preset:"16:9"});
        const st16 = await execTool("ordo_get_state",{});
        const cssW = getComputedStyle(document.querySelector("#wrap .page")).width;
        const label16 = document.querySelector("#stSize").textContent;
        const sz2 = await execTool("ordo_set_page_size",{width:900,height:600});
        await execTool("ordo_set_page_size",{preset:"a4"});
        const sza = await execTool("ordo_get_state",{});
        const btn = document.querySelector("#btnSend");
        const br = btn.getBoundingClientRect();
        const box = document.querySelector(".cbox").getBoundingClientRect();
        const sendShape = {w: Math.round(br.width), h: Math.round(br.height), round: getComputedStyle(btn).borderRadius, inside: br.right <= box.right && br.bottom <= box.bottom && br.top >= box.top && br.left >= box.left, rightAligned: (box.right - br.right) < 30, isSvg: !!btn.querySelector("svg")};
        await execTool("ordo_goto",{page:1});
        await execTool("ordo_set_mode",{mode:"run"});
        const r0 = {revealed: S.reveal, steps: pageSteps(S.pages[0]).length};
        advance();
        const r1 = {revealed: S.reveal};
        retreat();
        const r2 = {revealed: S.reveal};
        advance();
        return {g1, st0:{steps:st0.pageList[0].steps, revealed:st0.revealed, pageSize:st0.pageSize}, step1, step2, step3, ss, g2steps:g2.steps, g2blocks:g2.blocks.map(b=>b.step), sz, pageSize16:st16.pageSize, content16:st16.contentBox, cssW, label16, sz2, pageSizeBack:sza.pageSize, r0, r1, r2, sendShape};
      })()`);
      await sleep(600);
      await shot(win, "/tmp/ordo-steps.png");
      await wc.executeJavaScript('execTool("ordo_set_mode",{mode:"edit"}); true');
      await sleep(300);

      out.stage = "busy";
      // 发送中：圆形按钮变暂停（朱红），结束后恢复箭头
      out.busy = await wc.executeJavaScript(`(async()=>{ const w=(ms)=>new Promise(r=>setTimeout(r,ms)); setBusy(true); await w(320); const b=document.querySelector("#btnSend"); const r={stop:b.classList.contains("stop"),pause:b.querySelectorAll("rect").length===2,bg:getComputedStyle(b).backgroundColor}; setBusy(false); await w(320); const r2={send:b.querySelectorAll("path").length===2,bg:getComputedStyle(b).backgroundColor}; return {r,r2}; })()`);
      out.stage = "v08";
      out.v08 = await wc.executeJavaScript(`(async()=>{
        const w=(ms)=>new Promise(r=>setTimeout(r,ms));
        FILE.dirty=false; await newDocument("v08测试"); await w(120);
        const R={};
        // 1) 块级局部编辑
        await execTool("ordo_set_page_content",{page:1, markdown:"# 标题一\\n\\n第一段原文\\n\\n++ 步进段落\\n\\n第二段原文"});
        const pg0 = await execTool("ordo_get_page",{page:1});
        const B = pg0.blocks;
        R.blocks0 = B.length;
        R.idsUnique = new Set(B.map(b=>b.blockId)).size === B.length;
        const b1=B[0].blockId, b2=B[1].blockId, b3=B[2].blockId, b4=B[3].blockId;
        const pr = await execTool("ordo_patch_block_text",{page:1, blockId:b2, find:"原文", replace:"改后"});
        const rd2 = await execTool("ordo_read_block",{page:1, blockId:b2});
        const rd4 = await execTool("ordo_read_block",{page:1, blockId:b4});
        const rd1 = await execTool("ordo_read_block",{page:1, blockId:b1});
        R.patch = {ok: pr.changed===1 && /改后/.test(rd2.text), b4same: /第二段原文/.test(rd4.text), b1same: rd1.text==="标题一", b3step: B[2].step===1};
        const ur = await execTool("ordo_update_block",{page:1, blockId:b4, markdown:"## 替换后的二级标题"});
        const pg1 = await execTool("ordo_get_page",{page:1});
        R.update = {kind: pg1.blocks[3].kind==="heading", text: /替换后的二级标题/.test(pg1.blocks[3].preview), idKept: pg1.blocks[3].blockId===b4, b1: pg1.blocks[0].blockId===b1, count: pg1.blocks.length===4};
        const ib = await execTool("ordo_insert_block",{page:1, afterBlockId:b2, markdown:"- 插入项一\\n- 插入项二", step:true});
        const pg2 = await execTool("ordo_get_page",{page:1});
        R.insert = {n: pg2.blocks.length===5, kind: pg2.blocks[2].kind==="list", idx: pg2.blocks[2].index===3, step: pg2.blocks[2].step===1 && pg2.blocks[3].step===2, after: pg2.blocks[1].blockId===b2};
        const newId = pg2.blocks[2].blockId;
        const db = await execTool("ordo_delete_block",{page:1, blockId:newId});
        R.delBlock = {remaining: db.remaining===4};
        const mv = await execTool("ordo_move_block",{page:1, blockId:b2, dir:"down"});
        const pg3 = await execTool("ordo_get_page",{page:1});
        R.move = {idx: mv.index===3 && pg3.blocks[2].blockId===b2 && pg3.blocks[1].blockId===b3};
        const dup = await execTool("ordo_duplicate_block",{page:1, index:3});
        R.dup = {copied: !!dup.copy && dup.copy.blockId !== b2, count: (await execTool("ordo_get_page",{page:1})).blocks.length===5};
        await execTool("ordo_delete_block",{page:1, index:4});
        const stp = await execTool("ordo_set_block_step",{page:1, blockId:b1, on:true});
        R.stepOne = {steps: stp.steps>=2};
        await execTool("ordo_set_block_step",{page:1, blockId:b1, on:false});
        // 选区
        selectElementForAI(document.querySelector('[data-block-id="'+b2+'"]'));
        const sel = await execTool("ordo_get_selection",{});
        R.sel = {page1: sel.page===1, hasB2: (sel.blockIds||[]).includes(b2), blocks: (sel.blocks||[]).length>=1};
        // 2) 媒体删除
        const m1 = await execTool("ordo_insert_media",{page:1, kind:"placeholder", name:"占位一", x:80, y:420, w:120, h:80});
        const m2 = await execTool("ordo_insert_media",{page:1, kind:"placeholder", name:"占位二", x:220, y:420, w:120, h:80});
        const lm = await execTool("ordo_list_media",{page:1});
        const dm1 = await execTool("ordo_delete_media",{page:1, mediaId:m1.mediaId});
        const lm2 = await execTool("ordo_list_media",{page:1});
        const dmAll = await execTool("ordo_delete_media",{page:1, all:true});
        R.media = {listed: lm.count===2 && lm.media.every(x=>x.mediaId), oneLeft: dm1.remaining===1 && lm2.count===1 && lm2.media[0].mediaId===m2.mediaId, allGone: dmAll.remaining===0, textIntact: (await execTool("ordo_get_page",{page:1})).blocks.length===4};
        // 3) HTML 交互组件
        const html = '<style>body{background:transparent}</style><div id="box"><button id="b">点击 0</button><div style="height:60px;overflow:auto"><div style="height:200px">可滚动内容</div></div></div><script>var n=0;document.getElementById("b").onclick=function(){n++;this.textContent="点击 "+n;};</scr'+'ipt>';
        const c = await execTool("ordo_insert_html",{page:1, title:"计数器", x:80, y:520, w:280, h:140, html});
        await w(400);
        const cel = S.pages[0].querySelector('[data-comp-id="'+c.compId+'"]');
        const cf = cel && cel.querySelector("iframe.ciframe");
        const cs = cel ? getComputedStyle(cel) : null;
        const s0 = cf ? (cf.srcdoc || "") : "";
        const shellOk = !!s0 && s0.indexOf("function send()") >= 0 && s0.indexOf('"*"') >= 0 && s0.indexOf("NaNwindow") < 0;
        R.compInsert = {ok: !!cel && !!cf, sandbox: cf ? cf.getAttribute("sandbox") : "", hasSrcdoc: cf ? /点击 0/.test(s0) && /onclick/.test(s0) : false, shellOk, transparentBg: cs ? (cs.backgroundColor==="rgba(0, 0, 0, 0)" || cs.backgroundColor==="transparent") : false, borderW: cs ? cs.borderTopWidth : "", frame: cel ? cel.dataset.frame : "", scroll: cel ? cel.dataset.scroll : ""};
        const sh = await execTool("ordo_set_html",{page:1, compId:c.compId, html:"<p>新版组件内容</p>"});
        const gh = await execTool("ordo_get_html",{page:1, compId:c.compId});
        R.compSet = {chars: /新版组件内容/.test(gh.html), html: /新版组件内容/.test(gh.html), sameId: gh.compId===c.compId};
        const uc = await execTool("ordo_update_component",{page:1, compId:c.compId, w:320, h:160, frame:"card", title:"改标题"});
        const lc = await execTool("ordo_list_components",{page:1});
        R.compUpdate = {w: uc.w>0, card: uc.frame==="card", title: uc.title==="改标题", listed: lc.count===1 && lc.components[0].compId===c.compId};
        const rl = await execTool("ordo_reload_component",{page:1, compId:c.compId});
        const dc = await execTool("ordo_delete_component",{page:1, compId:c.compId});
        const lc2 = await execTool("ordo_list_components",{page:1});
        R.compDelete = {reloaded: rl.reloaded===1, remaining: dc.remaining===0 && lc2.count===0, blocksAfter: (await execTool("ordo_get_page",{page:1})).blocks.length===4};
        // 4) 暂停 / 打断
        CHAT.history=[]; CHAT.key="untitled"; renderChatHistory();
        sendAI("慢速测试");
        let waited=0; while((!CHAT.busy || !/慢\\d/.test(feed.innerText)) && waited<4000){ await w(80); waited+=80; }
        const sawStream = CHAT.busy && /慢\\d/.test(feed.innerText);
        const t0=Date.now();
        document.querySelector("#btnSend").click();
        let stopWait=0; while(CHAT.busy && stopWait<2500){ await w(40); stopWait+=40; }
        const stopMs=Date.now()-t0;
        const lastAi=[...document.querySelectorAll("#feed .msg.ai")].pop();
        R.abort = {sawStream, stopMs, busy: CHAT.busy, aborted: CHAT.aborted, buttonBack: !document.querySelector("#btnSend").classList.contains("stop"), hasStopped: /已停止|慢\\d/.test((lastAi && lastAi.innerText) || "")};
        // 5) 对话滚动
        CHAT.history=[]; renderChatHistory();
        for(let i=0;i<30;i++){ pushMsg("user", "长消息 "+i+"<br>"+"内容 ".repeat(30)); pushMsg("ai", "回复 "+i+"<br>"+"回答 ".repeat(30)); }
        await w(100);
        feed.scrollTop = 0; feed.dispatchEvent(new Event("scroll")); await w(80);
        pushMsg("ai", "追加一段不应把用户拉到最底");
        await w(80);
        R.scroll = {stayedTop: feed.scrollTop < 80, pinnedFalse: feedPinned===false};
        // 6) 系统提示
        selectElementForAI(document.querySelector('[data-block-id="'+b1+'"]'));
        const sp = systemPrompt();
        R.prompt = {blocks: /ordo_update_block/.test(sp) && /ordo_read_block/.test(sp), media: /ordo_delete_media/.test(sp), comp: /ordo_insert_html/.test(sp), selection: /b_/.test(sp), platform: /macOS|Windows|Linux/.test(sp), exportTool: /ordo_export/.test(sp) && Array.isArray(TOOLS) && TOOLS.some(t => t.name === "ordo_export")};
        const mExp = docModel();
        R.exportHasCompField = !mExp.pages[0].blocks.some(b=>b.tag==="component");
        // 7) 本轮 UI 改动：运行页栏顶部纯文字「退出」、页面无页脚
        setMode("run"); await w(150);
        const rr = document.querySelector("#runrail");
        const exEl = rr && rr.querySelector(".runexit");
        const exCs = exEl ? getComputedStyle(exEl) : {};
        const exR = exEl ? exEl.getBoundingClientRect() : {top:0,bottom:0};
        const firstPg = rr && rr.querySelector(".rpage");
        const pgR = firstPg ? firstPg.getBoundingClientRect() : {top:0};
        R.runExit = {
          isFirst: !!(rr && rr.firstElementChild === exEl), text: exEl && exEl.textContent,
          isBtn: !!(exEl && exEl.tagName === "BUTTON"), plain: !!(exEl && !exEl.querySelector("svg,img,i") && exCs.borderTopWidth === "0px" && exCs.backgroundColor === "rgba(0, 0, 0, 0)" && exCs.boxShadow === "none"),
          above: !!(exEl && firstPg && exR.bottom <= pgR.top + 1),
          pages: rr ? rr.querySelectorAll(".rpage").length : 0,
          onIdx: rr ? [...rr.querySelectorAll(".rpage")].findIndex(s=>s.classList.contains("on")) : -1,
        };
        { const hEl = document.querySelector(".hint"); R.hintRunHidden = !hEl || getComputedStyle(hEl).display === "none"; }
        if (exEl) exEl.click(); await w(120);
        R.runExit.leftRun = !document.body.classList.contains("run") && S.mode === "edit";
        R.noFoot = S.pages.every(p => !p.querySelector(".pfoot")) && !document.querySelector("#wrap .pfoot") && docModel().pages.every(p => p.foot[0] === "" && p.foot[1] === "");
        // 8) AI 直接导出（无对话框）：dir+filename、完整文件路径、多格式一次导出
        FILE.dirty = true;
        const ex1 = await execTool("ordo_export", { format: "ordo", dir: "/tmp", filename: "ordo-ai-export" });
        const exOld = await execTool("ordo_export", { format: "pdf", dir: "/tmp", filename: "ordo-ai-old" });
        const ex2 = await execTool("ordo_export", { format: "app", dir: "/tmp", filename: "ordo-ai-standalone" });
        const ex3 = await execTool("ordo_export", { formats: ["ordo", "app"], dir: "/tmp", filename: "ordo-ai-multi" });
        const exBad = await execTool("ordo_export", { format: "nope" });
        const exOrdo = await execTool("ordo_export", { format: "ordo", dir: "/tmp", filename: "ordo-ai-export" });
        const appOk = !!(ex2 && ex2.count === 1 && ex2.exported && /\.ordo\.app(\.zip)?$/.test(ex2.exported[0].path));
        const appMissing = !!(ex2 && /缺少 macOS/.test(ex2.error || ""));
        R.aiExport = {
          one: !!(ex1 && ex1.count === 1 && ex1.exported && ex1.exported[0].path === "/tmp/ordo-ai-export.ordo" && ex1.exported[0].dir === "/tmp"),
          oldGone: !!(exOld && /不支持/.test(exOld.error || "")),
          two: !!(appOk || appMissing),
          multi: !!(ex3 && ((ex3.count === 2 && ex3.exported[0].path === "/tmp/ordo-ai-multi.ordo" && ex3.exported[1].path === "/tmp/ordo-ai-multi" + ex2.exported[0].path.slice("/tmp/ordo-ai-standalone".length)) || (appMissing && /缺少 macOS/.test(ex3.error || "")))),
          bad: !!(exBad && /不支持/.test(exBad.error || "")),
          ordo: !!(exOrdo && exOrdo.count === 1 && exOrdo.exported && exOrdo.exported[0].path === "/tmp/ordo-ai-export.ordo"),
          dirtyKept: FILE.dirty === true,
        };
        return R;
      })().catch(e=>({err:String((e&&e.message)||e), where:String(e&&e.stack||"")}))`);
      await sleep(150);

      out.stage = "file";
      // 文件管理：新建 → 写内容(表格/步进) → 脏标记 → 序列化 → 保存 → 读回 → 加载 → 模型 → 菜单/最近文件
      out.file = await wc.executeJavaScript(`(async()=>{
        const w=(ms)=>new Promise(r=>setTimeout(r,ms));
        const md = "# 标题一\\n\\n正文一段\\n\\n++ 步进一\\n++ 步进二\\n\\n| 名称 | 数值 |\\n|---|---|\\n| A | 12 |\\n| B | 34 |";
        FILE.dirty = false; updateDocTitle();
        const ndOk = await newDocument("文件测试");
        const nd = {name: FILE.name, path: FILE.path, pages: S.pages.length, dirty: FILE.dirty, title: document.title, fname: document.querySelector("#fname").textContent};
        await execTool("ordo_set_page_content", {page:1, markdown: md});
        await execTool("ordo_add_page", {markdown:"# 第二页\\n\\n后续内容"});
        await w(60);
        const dirty1 = {dirty: FILE.dirty, title: document.title};
        const text = serializeDoc();
        const parsedSerialized = JSON.parse(text);
        const sv = await ORDO.file.save("/tmp/ordo-smoke-file.ordo", text);
        const rd = await ORDO.file.read("/tmp/ordo-smoke-file.ordo");
        const doc = parseDocText(rd.data.content);
        loadDocModel(doc, rd.data.path);
        await w(120);
        const p0 = S.pages[0];
        const loaded = {path: FILE.path, name: FILE.name, dirty: FILE.dirty, pages: S.pages.length, fname: document.querySelector("#fname").textContent, title: document.title, w: S.pw, h: S.ph, hasH1: !!p0.querySelector("h1"), tableRows: p0.querySelectorAll("table tr").length, steps: pageSteps(p0).length, m: S.m};
        const model = docModel();
        const bp = model.pages[0].blocks;
        const hasShown = /class="[^"]*\\bshown\\b/.test(model.pages[0].html);
        const setDoc = await ORDO.file.setDoc({path: rd.data.path, dirty:false, title:"文件测试"});
        const recentsR = await ORDO.file.recents();
        const recents = recentsR && recentsR.ok ? recentsR.data : [];
        handleMenuCommand("toggle-rail"); const railOff = document.body.classList.contains("rail-off"); handleMenuCommand("toggle-rail");
        let badErr = "", badJsonErr = "";
        try { parseDocText("{}"); } catch(e){ badErr = e.message; }
        try { parseDocText("not json"); } catch(e){ badJsonErr = e.message; }
        const rec = {ok: !!sv.ok, name: sv.data && sv.data.name, rdOk: !!rd.ok, rdName: rd.data && rd.data.name, same: rd.data && rd.data.content === text, fmt: parsedSerialized.format, serPages: parsedSerialized.pages.length, serW: parsedSerialized.page.w, serMargin: parsedSerialized.page.margin, modelPages: model.pages.length, modelW: model.page.w, hasTable: bp.some(b=>b.tag==="table" && b.rows.length===3), hasH: bp.some(b=>b.tag==="h" && b.level===1), hasSteps: bp.filter(b=>b.tag==="p").length, htmlInModel: model.pages[0].html.includes("标题一"), hasShown, setDocOk: !!(setDoc && setDoc.ok), inRecents: Array.isArray(recents) && recents.some(r=>String((r&&r.path)||r).includes("ordo-smoke-file.ordo")), railOff, badErr, badJsonErr};
        FILE.dirty = false; await newDocument("收尾");
        return {ndOk, nd, dirty1, loaded, rec};
      })().catch(e=>({err:String((e&&e.message)||e)}))`);
      await sleep(150);

      // 媒体：真实视频（内嵌 data URL + 首帧封面 + 播放/进度条/全屏控件）与图片（不再当视频）
      out.media = await wc.executeJavaScript(`(async()=>{
        const w=(ms)=>new Promise(r=>setTimeout(r,ms));
        FILE.dirty=false; await newDocument("媒体测试");
        const v = await execTool("ordo_insert_media",{page:1, src:"${process.cwd()}/test/fixtures/sample.mp4"});
        await w(900);
        const vEl = S.pages[0].querySelector('[data-media][data-kind="video"]');
        if (!vEl) return {v, dbg: S.pages[0].innerHTML.slice(0, 600)};
        const vid = vEl && vEl.querySelector("video");
        const probeEl = document.createElement("video");
        const codec = {mp4: probeEl.canPlayType('video/mp4; codecs="avc1.42E01E"'), webm: probeEl.canPlayType('video/webm; codecs="vp8"'), mp4generic: probeEl.canPlayType("video/mp4")};
        const vres = {
          toolKind: v && v.kind, embedded: v && v.embedded, posterFlag: v && v.poster,
          kind: vEl && vEl.dataset.kind,
          srcIsData: !!(vEl && /^data:video\\/mp4;base64,/.test(vEl.dataset.src||"")),
          posterIsData: !!(vEl && /^data:image\\/jpeg;base64,/.test(vEl.dataset.poster||"")),
          w: vEl && parseInt(vEl.style.width,10), h: vEl && parseInt(vEl.style.height,10),
          vw: vid && vid.videoWidth, vh: vid && vid.videoHeight,
          hasControls: !!(vEl && vEl.querySelector(".mctrl .mplay") && vEl.querySelector(".mctrl .mseek") && vEl.querySelector(".mctrl .mfs")),
          hasCover: !!(vEl && vEl.querySelector("img.mcover")),
          dur: vEl && vEl.dataset.dur, codec,
          errCode: vid && vid.error && vid.error.code, errMsg: vid && vid.error && vid.error.message,
          readyState: vid && vid.readyState, netState: vid && vid.networkState,
        };
        vEl.querySelector(".mplay").click();
        await w(600);
        vres.playing = !!(vid && !vid.paused && vid.currentTime > 0.02);
        vres.isPlayingClass = vEl.classList.contains("is-playing");
        vres.seekVal = Number(vEl.querySelector(".mseek").value);
        vres.timeText = vEl.querySelector(".mtime").textContent;
        if (vid) vid.pause();
        // 应用内全屏：点击 .mfs → 媒体块挂进 .fs-scrim 铺满窗口（不触发系统全屏），右上角有「退出全屏」按钮，Esc 也能退出
        let fsRequested = false, fsExitOk = false, fsEscOk = false, fsNative = null, fsCover = null;
        try {
          vEl.querySelector(".mfs").click(); await w(200);
          const scrim = document.querySelector(".fs-scrim");
          const exitBtn = scrim && scrim.querySelector(".fs-exit");
          fsNative = !!document.fullscreenElement;
          const cover = vEl.getBoundingClientRect();
          fsCover = { w: Math.round(cover.width), h: Math.round(cover.height), vw: window.innerWidth, vh: window.innerHeight };
          fsRequested = !!(document.body.classList.contains("media-fs") && scrim && vEl.classList.contains("app-fs") && scrim.contains(vEl) && exitBtn && exitBtn.textContent === "退出全屏"
            && fsCover.w === fsCover.vw && fsCover.h === fsCover.vh && fsCover.w > 0);
          if (exitBtn) exitBtn.click();
          await w(260);
          fsExitOk = !document.body.classList.contains("media-fs") && !document.querySelector(".fs-scrim") && S.pages[0].contains(vEl) && !vEl.classList.contains("app-fs");
          // 再进一次全屏，用 Esc 退出
          vEl.querySelector(".mfs").click(); await w(200);
          document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
          await w(260);
          fsEscOk = !document.body.classList.contains("media-fs") && !document.querySelector(".fs-scrim") && S.pages[0].contains(vEl);
        } catch (e) { fsRequested = false; fsExitOk = false; fsEscOk = false; vres.fsErr = String(e); }
        vres.fullscreen = fsRequested && fsExitOk && fsEscOk && fsNative === false;
        vres.fsInfo = { fsRequested, fsExitOk, fsEscOk, fsNative, fsCover };
        await w(150);
        const im = await execTool("ordo_insert_media",{page:1, src:"${process.cwd()}/test/fixtures/sample.png"});
        await w(350);
        const iEl = [...S.pages[0].querySelectorAll('[data-media][data-kind="image"]')].pop();
        const ires = {
          toolKind: im && im.kind, w: im && im.w, h: im && im.h,
          kind: iEl && iEl.dataset.kind,
          srcIsData: !!(iEl && /^data:image\\/png;base64,/.test(iEl.dataset.src||"")),
          nw: iEl && iEl.querySelector("img").naturalWidth,
          noVideo: !!(iEl && !iEl.querySelector("video")),
          controlsHidden: !!(iEl && (!iEl.querySelector(".mctrl") || getComputedStyle(iEl.querySelector(".mctrl")).display === "none")),
        };
        // 保存 → 重开：媒体块仍在（视频/封面/图片都能还原并播放）
        const text = serializeDoc();
        const sv = await ORDO.file.save("/tmp/ordo-smoke-media.ordo", text);
        const rd = await ORDO.file.read("/tmp/ordo-smoke-media.ordo");
        loadDocModel(parseDocText(rd.data.content), rd.data.path);
        await w(700);
        const rEl = S.pages[0].querySelector('[data-media][data-kind="video"]');
        const rimg = S.pages[0].querySelector('[data-media][data-kind="image"]');
        const rvid = rEl && rEl.querySelector("video");
        const re = {
          saved: !!(sv && sv.ok), pageCount: S.pages.length,
          mediaCount: S.pages[0].querySelectorAll("[data-media]").length,
          kind: rEl && rEl.dataset.kind,
          hasVideo: !!rvid, hasPoster: !!(rEl && rEl.querySelector("img.mcover")),
          posterKept: !!(rEl && /^data:image\\/jpeg;base64,/.test(rEl.dataset.poster||"")),
          imgOk: !!(rimg && rimg.querySelector("img") && rimg.querySelector("img").naturalWidth > 0),
          controls: !!(rEl && rEl.querySelector(".mctrl .mseek")),
          vw: rvid && rvid.videoWidth,
          dur: rEl && rEl.dataset.dur,
          bytes: text.length,
        };
        return {v, vres, ires, re};
      })().catch(e=>({err:String((e&&e.message)||e)}))`);
      await sleep(200);

      out.stage = "chat";
      // 对话管理：上下文折叠（不破坏 tool_calls/tool 配对）、无限轮工具循环、每个文档一份对话、.ordo 不携带对话
      out.chat = await wc.executeJavaScript(`(async()=>{
        const w=(ms)=>new Promise(r=>setTimeout(r,ms));
        FILE.dirty=false; await newDocument("对话测试");
        // 1) 折叠：造 60 轮大内容 + 一条没有结果的 tool_calls
        const big=[];
        for(let i=0;i<60;i++){ big.push({role:"user",content:"旧问题"+i+"："+"字".repeat(600)}); big.push({role:"assistant",content:"旧回答"+i+"："+"字".repeat(600)}); }
        big.push({role:"assistant",content:"半截",toolCalls:[{id:"orphan1",name:"ordo_check",args:{}}]});
        CHAT.history = big;
        const folded = buildContext();
        const lastKept = folded[folded.length-1];
        const foldRes = {
          inLen: big.length, outLen: folded.length,
          firstIsSummary: folded[0].role === "user" && /较早对话摘要/.test(folded[0].content),
          orphanDropped: !folded.some(m=>m.role==="assistant"&&m.toolCalls&&m.toolCalls.some(t=>t.id==="orphan1")),
          keepsLatest: folded.some(m=>m.role==="assistant" && /旧回答59/.test(m.content)) && !folded.some(m=>m.role==="assistant" && /旧回答0：/.test(m.content)),
          underBudget: folded.reduce((n,m)=>n+m.content.length+(m.toolCalls?JSON.stringify(m.toolCalls).length:0),0) <= 52000,
          dbgLast: lastKept && (String(lastKept.content).slice(0,30) + " / total=" + folded.reduce((n,m)=>n+m.content.length,0)),
        };
        // 2) 无限轮循环：mock 连续 10 轮工具调用（超过旧的 8 轮上限）
        CHAT.history = []; CHAT.key = "untitled"; renderChatHistory();
        const beforeLoop = {domTools: document.querySelectorAll("#feed .tool").length, feedLen: feed.innerHTML.length, sameFeed: feed === document.querySelector("#feed"), welcomeLen: feed.innerHTML.length};
        sendAI("循环测试");
        let waited=0; while(CHAT.busy && waited<25000){ await w(100); waited+=100; }
        const lastAi=[...CHAT.history].reverse().find(m=>m.role==="assistant"&&String(m.content||"").trim());
        const loopRes = {
          rounds: CHAT.rounds, busy: CHAT.busy, waited,
          toolMsgs: CHAT.history.filter(m=>m.role==="tool").length,
          finalText: lastAi ? lastAi.content : "",
          domTools: document.querySelectorAll("#feed .tool").length,
          histLen: CHAT.history.length,
          domToolsAll: [...document.querySelectorAll("#feed .tool")].slice(0,20).map(e=>e.textContent.replace(/\s+/g," ").slice(0,36)),
          feedKids: document.querySelectorAll("#feed .msg").length, beforeLoop,
        };
        const savedUntitled = await ORDO.file.chatLoad("untitled");
        const savedOk = !!(savedUntitled && savedUntitled.ok && savedUntitled.data.history.length === loopRes.histLen);
        // 3) 一个文件一份对话：给媒体文件路径写一份带标记的对话，打开该文件后自动切到它
        const mediaPath = "/tmp/ordo-smoke-media.ordo";
        await ORDO.file.chatSave(mediaPath, [{role:"user",content:"标记对话：这是属于媒体文件的对话"},{role:"assistant",content:"明白，这是标记回复。"}]);
        const mediaRead = await ORDO.file.read(mediaPath);
        // 把标记也故意写进 .ordo? 不——验证文件本身不含对话
        const rdMedia = parseDocText(mediaRead.data.content);
        loadDocModel(rdMedia, mediaRead.data.path);
        await w(400);
        const chatRes = {
          savedOk,
          key: CHAT.key,
          histLen: CHAT.history.length,
          hasMarker: CHAT.history.some(m=>/标记对话/.test(String(m.content||""))),
          feedHasMarker: /标记对话/.test(document.querySelector("#feed").textContent),
          feedHasReply: /标记回复/.test(document.querySelector("#feed").textContent),
          docHasNoChat: !mediaRead.data.content.includes("标记对话") && !mediaRead.data.content.includes("标记回复"),
          modelHasNoChat: !JSON.stringify(docModel()).includes("标记对话"),
        };
        // 3b) 同一文件多份对话：新建对话（不带旧记忆，旧对话保留）→ 下拉/切换回旧对话
        const oldId = CHAT.activeId;
        const convsBefore = CHAT.convs.length;
        await newConversation();
        await w(250);
        const newId = CHAT.activeId;
        const multiNew = {
          oldId, newId, convsBefore, convsAfter: CHAT.convs.length,
          activeChanged: !!newId && newId !== oldId,
          histEmpty: CHAT.history.length === 0,
          feedNoMarker: !/标记对话/.test(document.querySelector("#feed").textContent),
          selOpts: document.querySelectorAll("#convSel option").length,
          hasBtn: !!document.querySelector("#btnNewChat"),
          selMatches: document.querySelector("#convSel").value === CHAT.activeId,
        };
        await switchConversation(oldId);
        await w(250);
        const multiBack = {
          restoredActive: CHAT.activeId === oldId,
          hasMarker: CHAT.history.some(m=>/标记对话/.test(String(m.content||""))),
          feedHasMarker: /标记对话/.test(document.querySelector("#feed").textContent),
          selMatches: document.querySelector("#convSel").value === CHAT.activeId,
        };
        const lst = await ORDO.file.chatList(mediaPath);
        const persisted = { count: lst && lst.data ? lst.data.count : -1, hasOldConv: !!(lst && lst.data && (lst.data.conversations || []).some(c=>c.id===oldId)) };
        // 4) 新文档重置对话
        FILE.dirty=false; await newDocument("新对话");
        await w(300);
        const resetRes = {key: CHAT.key, histLen: CHAT.history.length, feedBackToWelcome: /ORDO|左边是页|\.ordo/.test(document.querySelector("#feed").textContent), resetCount: CHAT.convs.length};
        return {foldRes, loopRes, chatRes, multiNew, multiBack, persisted, resetRes};
      })().catch(e=>({err:String((e&&e.message)||e), where:String(e&&e.stack||"")}))`);
      await sleep(200);

      out.stage = "169";
      // 16:9 幻灯片比例截图（运行模式，步进全部显示）
      const s169 = await wc.executeJavaScript('(async()=>{ try { await execTool("ordo_set_page_size",{preset:"16:9"}); await execTool("ordo_set_mode",{mode:"run"}); await execTool("ordo_step",{action:"all"}); return "ok"; } catch(e){ return "ERR:" + e.message + " | " + e.stack; } })()');
      if (s169 !== "ok") throw new Error("169a: " + s169);
      await sleep(500);
      await shot(win, "/tmp/ordo-169.png");
      const s169b = await wc.executeJavaScript('(async()=>{ try { await execTool("ordo_set_mode",{mode:"edit"}); await execTool("ordo_set_page_size",{preset:"a4"}); return "ok"; } catch(e){ return "ERR:" + e.message + " | " + e.stack; } })()');
      if (s169b !== "ok") throw new Error("169b: " + s169b);
      await sleep(200);

      out.stage = "v10";
      out.v10 = await wc.executeJavaScript(`(async()=>{
        const w=(ms)=>new Promise(r=>setTimeout(r,ms)); const R={};
        FILE.dirty=false; await newDocument("v10测试"); await w(220);
        const add=document.getElementById("railAdd"); R.addBtn=!!add && add.textContent==="＋" && getComputedStyle(add).backgroundColor==="rgba(0, 0, 0, 0)" && getComputedStyle(add).borderTopWidth==="0px";
        const p0=S.pages.length; add.click(); await w(260); R.manual={from:p0,to:S.pages.length,page:S.page+1};
        const b1=EXEC.ordo_add_page({pages:["# P1","# P2","# P3"]}); await w(260);
        const b2=EXEC.ordo_add_page({count:9,goto:false}); await w(260);
        R.batch={pages:S.pages.length,added1:b1.added,added2:b2.added,current:b2.current,idxOk:S.pages.every((p,i)=>p.dataset.idx===String(i))};
        setMode("run"); await w(480);
        const st=document.getElementById("stage").getBoundingClientRect(), pw=document.getElementById("wrap").getBoundingClientRect();
        R.runFit={top:Math.round(pw.top-st.top),h:Math.round(pw.height),stageH:Math.round(st.height),flush:Math.abs(pw.top-st.top)<=1 && Math.abs(pw.height-st.height)<=1};
        const rr=document.getElementById("runrail"), rp=document.getElementById("runPages"), nb=rr.querySelector(".rnav button");
        R.rail={order:[...rr.children].map(k=>k.className).join(","),arrows:!!rr.querySelector("#runPrev svg")&&!!rr.querySelector("#runNext svg")&&rr.querySelectorAll(".rnav button svg path").length===2,arrowBg:getComputedStyle(nb).backgroundColor,arrowBorder:getComputedStyle(nb).borderTopWidth,hasScroll:getComputedStyle(rp).overflowY==="auto",scrollbar:rp.offsetWidth-rp.clientWidth};
        const pg0=S.page; document.getElementById("runNext").click(); await w(160); const pg1=S.page; document.getElementById("runPrev").click(); await w(160);
        R.navBtn={moved:pg1===pg0+1,back:S.page===pg0};
        setMode("edit"); await w(360);
        const tdiv=document.createElement("div"); feed.appendChild(tdiv);
        appendTool(tdiv,"ordo_get_state",{x:"a".repeat(400)},{long:"b".repeat(4000)}); await w(60);
        const tl=tdiv.querySelector(".tool"), tcs=getComputedStyle(tl);
        R.toolCard={maxH:tcs.maxHeight,overflow:tcs.overflowY,clipped:tl.scrollHeight>tl.clientHeight};
        CONN.list=[{id:"nv",name:"NoVision",model:"deepseek-chat",vision:false}]; CONN.activeId="nv"; R.visionOn=visionEnabled();
        const vm=await EXEC.ordo_view_media({page:2,index:1}); R.noVisionErr=!!(vm&&/视觉/.test(vm.error||""));
        CONN.list=[{id:"fake",name:"Fake",model:"gpt-4o",vision:true}]; CONN.activeId="fake"; R.visionFake=visionEnabled();
        const cv=document.createElement("canvas"); cv.width=40;cv.height=30; cv.getContext("2d").fillRect(0,0,40,30); const blob=await new Promise(r=>cv.toBlob(r,"image/png"));
        const okImg=await addChatImageFile(new File([blob],"t.png",{type:"image/png"})); await w(90);
        R.attach={ok:okImg,n:CHAT.attachments.length,bar:document.getElementById("attachBar").children.length};
        const um=userMessageHtml([{type:"text",text:"看"},{type:"image",dataUrl:CHAT.attachments[0].dataUrl,name:"t.png"}], [{page:1,kind:"media",kindLabel:"图片",name:"t.png",label:"第 1 页 · 图片 · t.png"}]);
        R.umHtml={img:/<img/.test(um),chip:/refchip/.test(um),dup:/［图片/.test(um)};
        clearComposerAttachments(); clearComposerRefs();
        return R;
      })().catch(e=>({err:String((e&&e.message)||e),where:String(e&&e.stack||"")}))`);
      await sleep(150);

      const f = out.feat || {};
      const featOk = !!(f.g1 && f.g1.steps === 2 && f.g1.blocks[2].step === 1 && f.g1.blocks[3].step === 2
        && f.st0 && f.st0.steps === 2 && f.st0.revealed === 0 && f.st0.pageSize.w === 794
        && f.step1.revealed === 1 && f.step2.revealed === 2 && f.step3.revealed === 2
        && f.ss.steps === 2 && f.g2steps === 2 && f.g2blocks.join() === "0,1,2,0"
        && f.sz.pageSize === "1280×720" && f.pageSize16.w === 1280 && f.content16.w === 1186 && f.cssW === "1280px" && /16:9/.test(f.label16 || "")
        && f.sz2.pageSize === "900×600" && f.pageSizeBack.w === 794
        && f.r0.revealed === 0 && f.r0.steps === 2 && f.r1.revealed === 1 && f.r2.revealed === 0
        && f.sendShape.w === 34 && f.sendShape.h === 34 && f.sendShape.round === "50%" && f.sendShape.inside && f.sendShape.rightAligned && f.sendShape.isSvg);

      const fi = out.file || {}, fn = fi.nd || {}, fl = fi.loaded || {}, fr = fi.rec || {};
      const fileOk = !!(fi.ndOk && fn.name === "文件测试.ordo" && fn.path === null && fn.pages === 1 && fn.dirty === false && fn.fname === "文件测试.ordo" && fn.title === "文件测试.ordo — ORDO"
        && fi.dirty1 && fi.dirty1.dirty === true && fi.dirty1.title.startsWith("● ")
        && fr.ok && fr.name === "ordo-smoke-file.ordo" && fr.rdOk && fr.rdName === "ordo-smoke-file.ordo" && fr.same && fr.fmt === "ordo" && fr.serPages === 2 && fr.serW === 794
        && fr.serMargin && fr.serMargin.x === 74 && fr.serMargin.b === 66
        && fl.path === "/tmp/ordo-smoke-file.ordo" && fl.name === "ordo-smoke-file.ordo" && fl.dirty === false && fl.pages === 2 && fl.fname === "ordo-smoke-file.ordo" && fl.title === "ordo-smoke-file.ordo — ORDO"
        && fl.hasH1 && fl.tableRows === 3 && fl.steps === 2 && fl.w === 794 && fl.h === 1123
        && fr.modelPages === 2 && fr.modelW === 794 && fr.hasTable && fr.hasH && fr.htmlInModel && fr.hasShown === false && fr.setDocOk && fr.inRecents && fr.railOff
        && /不是 ORDO 文档/.test(fr.badErr || "") && /合法 JSON/.test(fr.badJsonErr || ""));

      const md = out.media || {}, mv = md.vres || {}, mi = md.ires || {}, mr = md.re || {};
      const mediaOk = !!(md.v && md.v.kind === "video" && md.v.embedded === true && md.v.poster && mv.kind === "video" && mv.srcIsData && mv.posterIsData && mv.hasCover
        && mv.vw > 0 && mv.hasControls && mv.playing && mv.isPlayingClass && mv.seekVal > 0 && /\d\d:\d\d \/ 00:01/.test(mv.timeText || "") && mv.fullscreen
        && mv.w === 360 && mv.h === 203
        && mi.toolKind === "image" && mi.kind === "image" && mi.srcIsData && mi.nw === 120 && mi.noVideo && mi.controlsHidden
        && mr.saved && mr.mediaCount === 2 && mr.kind === "video" && mr.hasVideo && mr.hasPoster && mr.posterKept && mr.imgOk && mr.controls && mr.vw > 0 && mr.dur);
      const ct = out.chat || {}, fc = ct.foldRes || {}, lc = ct.loopRes || {}, cc = ct.chatRes || {}, rc = ct.resetRes || {};
      const mn = ct.multiNew || {}, mb = ct.multiBack || {}, mp = ct.persisted || {};
      const chatOk = !!(fc.firstIsSummary && fc.orphanDropped && fc.keepsLatest && fc.underBudget && fc.outLen < fc.inLen
        && lc.rounds === 11 && lc.toolMsgs === 10 && lc.histLen === 22 && lc.domTools === 10 && /循环完成/.test(lc.finalText || "") && lc.busy === false
        && cc.savedOk && cc.key === "/tmp/ordo-smoke-media.ordo" && cc.hasMarker && cc.feedHasMarker && cc.feedHasReply && cc.docHasNoChat && cc.modelHasNoChat
        && mn.activeChanged && mn.histEmpty && mn.feedNoMarker && mn.convsAfter === mn.convsBefore + 1 && mn.selOpts >= 2 && mn.hasBtn && mn.selMatches
        && mb.restoredActive && mb.hasMarker && mb.feedHasMarker && mb.selMatches
        && mp.count >= 2 && mp.hasOldConv
        && rc.key === "untitled" && rc.histLen === 0 && rc.feedBackToWelcome);

      const v10 = out.v10 || {};
      const v10Ok = !!(v10.addBtn && v10.manual && v10.manual.to === v10.manual.from + 1 && v10.batch && v10.batch.pages === 14 && v10.batch.added1 === 3 && v10.batch.added2 === 9 && v10.batch.idxOk
        && v10.runFit && v10.runFit.flush && v10.rail && v10.rail.order === "runexit,rpages,rnav" && v10.rail.arrows && v10.rail.arrowBg === "rgba(0, 0, 0, 0)" && v10.rail.arrowBorder === "0px" && v10.rail.hasScroll && v10.rail.scrollbar === 0
        && v10.navBtn && v10.navBtn.moved && v10.navBtn.back && v10.toolCard && v10.toolCard.maxH === "104px" && v10.toolCard.overflow === "auto" && v10.toolCard.clipped
        && v10.visionFake && v10.noVisionErr && v10.attach && v10.attach.ok && v10.attach.n === 1 && v10.attach.bar === 1
        && v10.umHtml && v10.umHtml.img && v10.umHtml.chip && !v10.umHtml.dup);

      const v8 = out.v08 || {};
      const v8P = v8.patch || {}, v8U = v8.update || {}, v8I = v8.insert || {}, v8D = v8.delBlock || {}, v8M = v8.move || {}, v8Dup = v8.dup || {};
      const v8S = v8.sel || {}, v8Med = v8.media || {}, v8CI = v8.compInsert || {}, v8CS = v8.compSet || {}, v8CU = v8.compUpdate || {}, v8CD = v8.compDelete || {};
      const v8A = v8.abort || {}, v8Sc = v8.scroll || {}, v8Pr = v8.prompt || {};
      const v8Ok = !!(v8.blocks0 === 4 && v8.idsUnique && v8P.ok && v8P.b4same && v8P.b1same && v8P.b3step
        && v8U.kind && v8U.text && v8U.idKept && v8U.b1 && v8U.count && v8I.n && v8I.kind && v8I.idx && v8I.step && v8I.after
        && v8D.remaining && v8M.idx && v8Dup.copied && v8Dup.count && v8.stepOne && v8.stepOne.steps
        && v8S.page1 && v8S.hasB2 && v8S.blocks
        && v8Med.listed && v8Med.oneLeft && v8Med.allGone && v8Med.textIntact
        && v8CI.ok && /allow-scripts/.test(v8CI.sandbox||"") && !/allow-same-origin/.test(v8CI.sandbox||"") && v8CI.hasSrcdoc && v8CI.shellOk && v8CI.transparentBg && v8CI.borderW === "0px" && v8CI.frame === "none" && v8CI.scroll === "inner"
        && v8CS.html && v8CS.sameId && v8CU.card && v8CU.title && v8CU.listed
        && v8CD.reloaded && v8CD.remaining && v8CD.blocksAfter
        && v8A.sawStream && v8A.stopMs <= 1600 && v8A.busy === false && v8A.aborted === true && v8A.buttonBack && v8A.hasStopped
        && v8Sc.stayedTop && v8Sc.pinnedFalse
        && v8Pr.blocks && v8Pr.media && v8Pr.comp && v8Pr.selection && v8Pr.platform && v8.exportHasCompField && v8Pr.exportTool
        && v8.aiExport && v8.aiExport.one && v8.aiExport.two && v8.aiExport.multi && v8.aiExport.bad && v8.aiExport.ordo && v8.aiExport.oldGone && v8.aiExport.dirtyKept
        && fs.existsSync("/tmp/ordo-ai-export.ordo") && JSON.parse(fs.readFileSync("/tmp/ordo-ai-export.ordo", "utf8")).format === "ordo"
        && fs.statSync("/tmp/ordo-ai-standalone.ordo.app").isDirectory() && /"format":\s*"ordo"/.test(fs.readFileSync("/tmp/ordo-ai-standalone.ordo.app/Contents/Resources/doc.ordo", "utf8"))
        && fs.statSync("/tmp/ordo-ai-multi.ordo.app").isDirectory()
        && v8.hintRunHidden && v8.runExit && v8.runExit.isFirst && v8.runExit.text === "退出" && v8.runExit.isBtn && v8.runExit.plain && v8.runExit.above && v8.runExit.pages >= 1 && v8.runExit.onIdx >= 0 && v8.runExit.leftRun && v8.noFoot);
      out.ok = !!(boot.hasOrdo && out.chip.lw > 40 && !out.chip.overlap && out.clickOpensModal && out.modalOpen && /连接成功/.test(out.testStatus || "") && out.toolLines === 4 && /无问题/.test(out.diag || "") && out.mediaOnPage4 === 2 && out.history.length === 10 && docSysOk && featOk && fileOk && mediaOk && chatOk && v8Ok && v10Ok && out.busy && out.busy.r.stop && out.busy.r.pause && out.busy.r.bg === "rgb(193, 59, 46)" && out.busy.r2.send && out.busy.r2.bg === "rgb(20, 20, 20)");
      mock.server.close();
      console.log("[SMOKE] " + JSON.stringify(out, null, 1));
      app.exit(out.ok ? 0 : 2);
    } catch (e) {
      console.error("[SMOKE] failed@" + out.stage + ":", (e && e.stack) || e);
      app.exit(3);
    }
  })();
}

module.exports = { run };