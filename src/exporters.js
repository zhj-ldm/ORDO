"use strict";

/**
 * ORDO 导出器（纯 Node，无第三方依赖）
 *   buildHtml(model)     → 自包含 HTML 字符串
 *   buildMarkdown(model) → Markdown 字符串
 *   buildDocx(model)     → Buffer（Word）
 *   buildPptx(model)     → Buffer（PowerPoint，一页幻灯片 = 一页文档）
 *   buildXlsx(model)     → Buffer（Excel，汇总各页表格；没有表格则导出正文）
 *
 * model 结构（由渲染进程 docModel() 生成）：
 *   { title, page:{w,h,margin:{x,y,r,b}}, pages:[{ foot:[l,r], blocks:[Block] }] }
 *   Block: { tag:"h", level, text } | { tag:"p", text } | { tag:"quote", text }
 *        | { tag:"list", ordered, items:[string] } | { tag:"pre", text }
 *        | { tag:"table", rows:[[cell]] } | { tag:"media", rect:{x,y,w,h} }
 */

const zlib = require("node:zlib");

/* ═══════════════ 小工具 ═══════════════ */

function escXml(s) {
  return String(s == null ? "" : s)
    // 去掉 XML 1.0 不允许的控制字符
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

const PAGE = (model) => {
  const p = (model && model.page) || {};
  const w = Number(p.w) || 794;
  const h = Number(p.h) || 1123;
  const m = p.margin || {};
  return {
    w, h,
    mx: Number.isFinite(Number(m.x)) ? Number(m.x) : 74,
    my: Number.isFinite(Number(m.y)) ? Number(m.y) : 74,
    mr: Number.isFinite(Number(m.r)) ? Number(m.r) : 74,
    mb: Number.isFinite(Number(m.b)) ? Number(m.b) : 66,
  };
};

function flatBlocks(page) {
  // 把 list 展开成逐条，供线性文档（Word / PPT / Markdown）使用
  const out = [];
  for (const b of (page && page.blocks) || []) {
    if (b.tag === "list") {
      (b.items || []).forEach((t, i) => out.push({ tag: "li", text: String(t), ordered: !!b.ordered, index: i + 1 }));
    } else out.push(b);
  }
  return out;
}

/* ═══════════════ ZIP（store / deflate，够用于 OOXML） ═══════════════ */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files) {
  const chunks = [], central = [];
  let offset = 0;
  const DOS_TIME = 0, DOS_DATE = 0x21; // 1980-01-01 00:00，固定值保证可复现
  for (const f of files) {
    const name = Buffer.from(f.name, "utf8");
    const raw = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), "utf8");
    const comp = zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(8, 8);      // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(DOS_TIME, 12);
    cd.writeUInt16LE(DOS_DATE, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += local.length + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

/* ═══════════════ HTML（自包含，用于浏览器 / PDF 打印） ═══════════════ */

const EXPORT_CSS = `
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:#EFEEEA}
body{font-family:"PingFang SC","Hiragino Sans GB",system-ui,-apple-system,"Helvetica Neue",sans-serif;color:#141414;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.pg{position:relative;overflow:hidden;background:#fff;margin:0 auto}
@media screen{.pg{margin:24px auto;box-shadow:0 10px 40px -20px rgba(20,20,20,.35)}}
.pbody{position:absolute;inset:0;padding:var(--my) var(--padx) var(--mb);font-family:"Songti SC","Source Han Serif SC","Noto Serif CJK SC",Georgia,"Times New Roman",serif}
.eyebrow{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:10px;letter-spacing:.28em;color:#9C9C96;text-transform:uppercase;margin-bottom:34px}
h1{font-family:"Songti SC","Source Han Serif SC","Noto Serif CJK SC",Georgia,serif;font-size:46px;line-height:1.32;font-weight:600;letter-spacing:-.01em;margin:0 0 22px}
h2{font-family:"Songti SC","Source Han Serif SC","Noto Serif CJK SC",Georgia,serif;font-size:23px;line-height:1.5;font-weight:600;margin:0 0 20px;letter-spacing:.01em}
h3{font-family:"PingFang SC",system-ui,sans-serif;font-size:13px;font-weight:600;letter-spacing:.06em;margin:0 0 10px;color:#141414}
h4{font-family:"PingFang SC",system-ui,sans-serif;font-size:13px;font-weight:600;margin:0 0 8px}
p{font-size:15.5px;line-height:1.95;margin:0 0 17px;color:#22221F}
.lead{font-size:18px;line-height:1.85;color:#1B1B18}
.sub{font-size:14px;line-height:1.9;color:#5E5E5A;margin-top:8px}
.meta{font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:10px;letter-spacing:.14em;color:#9C9C96;margin-top:46px;display:flex;gap:18px}
.rule{height:1px;background:#E6E4DE;margin:34px 0}
.dot-rule{width:26px;height:2px;background:#C13B2E;margin:0 0 28px}
blockquote{margin:26px 0;padding:2px 0 2px 22px;border-left:2px solid #C13B2E;font-size:19px;line-height:1.8;color:#1B1B18}
blockquote cite{display:block;margin-top:10px;font-style:normal;font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:9.5px;color:#9C9C96;letter-spacing:.12em}
table{width:100%;border-collapse:collapse;margin:8px 0 24px;font-family:"PingFang SC",system-ui,sans-serif}
th,td{text-align:left;padding:11px 0;border-bottom:1px solid #F1EFEA;font-size:12.5px;line-height:1.65;vertical-align:top}
th{font-size:10px;letter-spacing:.14em;color:#9C9C96;font-weight:500;border-bottom:1px solid #E6E4DE}
td:first-child{width:34%;color:#141414;font-weight:500}
td{color:#5E5E5A}
ul.plain{list-style:none;margin:0 0 20px;padding:0}
ul.plain li{font-size:14.5px;line-height:1.9;color:#22221F;padding-left:18px;position:relative;margin-bottom:9px}
ul.plain li::before{content:"";position:absolute;left:0;top:12px;width:6px;height:1px;background:#9C9C96}
ol{padding-left:22px;margin:0 0 20px}
ol li{font-size:14.5px;line-height:1.9;color:#22221F;margin-bottom:9px}
code{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace}
code.i{font-size:12px;background:#FAF9F6;border:1px solid #F1EFEA;padding:1px 5px;border-radius:3px;color:#3A3A36}
pre{font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:12px;line-height:1.7;background:#FAF9F6;border:1px solid #F1EFEA;border-radius:6px;padding:10px 12px;overflow:hidden;white-space:pre-wrap;margin:0 0 18px}
.media{position:absolute;background:#1A1A18;border-radius:7px;overflow:hidden;box-shadow:0 10px 30px -14px rgba(20,20,20,.4)}
.media .poster{position:absolute;inset:0;background:radial-gradient(120% 90% at 18% 12%,#3E4A44 0%,transparent 55%),radial-gradient(90% 80% at 88% 82%,#6B4B3A 0%,transparent 60%),linear-gradient(155deg,#232623 0%,#141514 100%)}
.media .glyph{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:44px;height:44px;border-radius:50%;border:1px solid rgba(255,255,255,.55);display:flex;align-items:center;justify-content:center}
.media .glyph i{width:0;height:0;border-left:10px solid #fff;border-top:6px solid transparent;border-bottom:6px solid transparent;margin-left:3px}
.media .cap{position:absolute;left:14px;right:14px;bottom:11px;display:flex;justify-content:space-between;font-family:ui-monospace,"SF Mono",Menlo,monospace;font-size:9px;letter-spacing:.12em;color:rgba(255,255,255,.72)}
.media .bar{position:absolute;left:0;bottom:0;height:2px;width:0;background:#C13B2E}
.media img.mimg,.media video.mvid{position:absolute;inset:0;width:100%;height:100%;display:block}
.media img.mimg{object-fit:cover}
.media video.mvid{object-fit:contain;background:#000}
.media audio.maud{position:absolute;left:10px;right:10px;bottom:22px;width:calc(100% - 20px)}
.media.embed-broken::after{content:"媒体未内嵌";position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);font-family:ui-monospace,Menlo,monospace;font-size:10px;letter-spacing:.12em;color:rgba(255,255,255,.7)}
.component{position:absolute;overflow:hidden;background:transparent;border:0;border-radius:0;box-shadow:none}
.component iframe.ciframe{position:absolute;inset:0;width:100%;height:100%;border:0;display:block;background:transparent}
.component[data-frame="card"]{border:1px solid #E6E4DE;border-radius:7px;background:#fff;box-shadow:0 6px 22px -16px rgba(20,20,20,.25)}
@media print{.media,.component{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
`;

/* 导出 HTML 的运行时：把 .ordo 里存成 data-* 的媒体与 HTML 组件重新水合成可看/可播/可交互的页面。
   - 图片 → <img>；视频 → <video controls poster>（data: URL 先转 blob: 再播放）；音频 → <audio controls>
   - HTML 组件 → 沙盒 iframe srcdoc（透明底、无边框、可滚动、可交互），与编辑器里表现一致 */
const EXPORT_RUNTIME = `
(function(){
  function toBlob(src){
    if(!/^data:/i.test(src||"")) return Promise.resolve(src);
    try{
      var m = src.match(/^data:([^;,]*)((?:;[^,]*)*?),(.*)$/s);
      if(m && /;base64/i.test(m[2])){
        var bin = atob(m[3].replace(/\\s+/g,""));
        var u8 = new Uint8Array(bin.length);
        for(var i=0;i<bin.length;i++) u8[i] = bin.charCodeAt(i);
        return Promise.resolve(URL.createObjectURL(new Blob([u8], {type: m[1]||"application/octet-stream"})));
      }
    }catch(e){}
    return Promise.resolve(src);
  }
  function hydrateMedia(){
    document.querySelectorAll(".media[data-media]").forEach(function(el){
      var kind = el.dataset.kind || "placeholder";
      var src = el.dataset.src || "";
      var name = el.dataset.name || "";
      if(kind === "image"){
        if(!src){ el.classList.add("embed-broken"); return; }
        el.innerHTML = "";
        var img = new Image();
        img.className = "mimg"; img.alt = name; img.src = src;
        el.appendChild(img);
        return;
      }
      if(kind === "video"){
        el.innerHTML = "";
        var v = document.createElement("video");
        v.className = "mvid"; v.controls = true; v.playsInline = true; v.preload = "metadata";
        if(el.dataset.poster) v.poster = el.dataset.poster;
        if(!src){ el.classList.add("embed-broken"); }
        el.appendChild(v);
        var nb = document.createElement("div"); nb.className = "cap";
        nb.innerHTML = "<span></span><span>" + (name || "视频") + "</span>";
        el.appendChild(nb);
        toBlob(src).then(function(u){ if(u) v.src = u; });
        return;
      }
      if(kind === "audio"){
        el.innerHTML = "";
        var a = document.createElement("audio");
        a.className = "maud"; a.controls = true;
        el.appendChild(a);
        var cap = document.createElement("div"); cap.className = "cap";
        cap.innerHTML = "<span></span><span>" + (name || "音频") + "</span>";
        el.appendChild(cap);
        toBlob(src).then(function(u){ if(u) a.src = u; });
        return;
      }
      // placeholder
      el.innerHTML = '<div class="poster"></div><div class="glyph"><i></i></div><div class="cap"><span></span><span>' + (name || "媒体块") + '</span></div>';
    });
  }
  function hydrateComponents(){
    document.querySelectorAll(".component[data-component]").forEach(function(el){
      if(el.querySelector("iframe.ciframe")) return;
      var html = el.dataset.html || "";
      var interactive = el.dataset.interactive !== "0";
      var frame = document.createElement("iframe");
      frame.className = "ciframe";
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.setAttribute("scrolling", "auto");
      frame.setAttribute("title", el.dataset.title || "HTML 组件");
      frame.setAttribute("sandbox", interactive ? "allow-scripts allow-forms allow-modals allow-popups" : "");
      if(interactive){
        var scroll = el.dataset.scroll || "inner";
        frame.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
          'html,body{margin:0;padding:0;background:transparent;}' +
          'body{font-family:"PingFang SC","Microsoft YaHei UI","Noto Sans CJK SC",system-ui,-apple-system,sans-serif;color:#141414;' + (scroll === "none" ? "overflow:hidden;" : "overflow:auto;") + '}' +
          '::-webkit-scrollbar{width:8px;height:8px}::-webkit-scrollbar-thumb{background:rgba(20,20,20,.18);border-radius:8px}::-webkit-scrollbar-track{background:transparent}' +
          '</style></head><body>' + html + '</body></html>';
      } else {
        frame.setAttribute("src", "about:blank");
      }
      el.appendChild(frame);
    });
  }
  function go(){
    try{ hydrateMedia(); }catch(e){ console.error(e); }
    try{ hydrateComponents(); }catch(e){ console.error(e); }
    window.__ORDO_READY = true;
  }
  if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", go);
  else go();
})();
`;

function buildHtml(model) {
  const P = PAGE(model);
  const pages = (model && model.pages) || [];
  const title = escHtml((model && model.title) || "ORDO");
  const padx = Math.round(Math.max(18, P.mx + 4));
  const pageHtml = pages.map((pg, i) => {
    return (
      '<div class="pg" style="width:' + P.w + "px;height:" + P.h + "px" +
      ';--my:' + P.my + "px;--mb:" + P.mb + "px;--padx:" + padx + 'px' +
      (i < pages.length - 1 ? ";page-break-after:always;break-after:page" : "") + '">' +
      '<div class="pbody">' + ((pg && pg.html) || "") + "</div>" +
      "</div>"
    );
  }).join("\n");
  return (
    "<!DOCTYPE html>\n<html lang=\"zh-CN\">\n<head>\n<meta charset=\"utf-8\">\n<title>" + title + "</title>\n" +
    "<style>\n@page{size:" + P.w + "px " + P.h + "px;margin:0}\n" + EXPORT_CSS + "</style>\n</head>\n" +
    "<body>\n" + pageHtml + "\n<script>" + EXPORT_RUNTIME + "<\/script>\n</body>\n</html>\n"
  );
}

/* ═══════════════ Markdown ═══════════════ */

function buildMarkdown(model) {
  const pages = (model && model.pages) || [];
  const out = [];
  if (model && model.title && model.title !== "未命名") out.push("# " + model.title + "\n");
  pages.forEach((pg, pi) => {
    const blocks = flatBlocks(pg);
    const lines = [];
    for (const b of blocks) {
      const text = String(b.text || "").trim();
      if (b.tag === "h") lines.push("#".repeat(Math.min(4, Math.max(1, b.level || 1))) + " " + text);
      else if (b.tag === "p" || b.tag === "div") { if (text) lines.push(text); }
      else if (b.tag === "quote") lines.push(text.split("\n").map((l) => "> " + l).join("\n"));
      else if (b.tag === "li") lines.push((b.ordered ? b.index + ". " : "- ") + text);
      else if (b.tag === "pre") lines.push("```\n" + String(b.text || "").replace(/\n+$/, "") + "\n```");
      else if (b.tag === "table") {
        const rows = b.rows || [];
        if (rows.length) {
          const cell = (c) => String(c == null ? "" : c).replace(/\|/g, "\\|").replace(/\n/g, " ");
          lines.push("| " + rows[0].map(cell).join(" | ") + " |");
          lines.push("| " + rows[0].map(() => "---").join(" | ") + " |");
          rows.slice(1).forEach((r) => lines.push("| " + r.map(cell).join(" | ") + " |"));
        }
      } else if (b.tag === "media") {
        const r = b.rect || {};
        lines.push("> [媒体块 " + (b.name ? b.name + " · " : "") + (b.kind || "") + " " + (r.x || 0) + ", " + (r.y || 0) + " · " + (r.w || 0) + "×" + (r.h || 0) + "]");
      } else if (b.tag === "component") {
        const r = b.rect || {};
        const title = b.title || "HTML 组件";
        if (text) lines.push("> **[" + title + "]** " + text);
        if (b.html) {
          const code = String(b.html).replace(/```/g, "'''");
          lines.push("<!-- 交互组件（在 HTML / PDF 导出里可交互，尺寸 " + (r.w || 0) + "×" + (r.h || 0) + " @ " + (r.x || 0) + "," + (r.y || 0) + "） -->\n```html\n" + code + "\n```");
        }
      }
    }
    if (pi > 0) out.push("\n---\n");
    out.push(lines.join("\n\n"));
  });
  return out.join("\n") + "\n";
}

/* ═══════════════ Word · .docx ═══════════════ */

function run(text, opt) {
  const o = opt || {};
  const rPr =
    (o.bold ? "<w:b/><w:bCs/>" : "") +
    (o.italic ? "<w:i/>" : "") +
    (o.size ? '<w:sz w:val="' + o.size + '"/><w:szCs w:val="' + o.size + '"/>' : "") +
    (o.color ? '<w:color w:val="' + o.color + '"/>' : "") +
    (o.mono ? '<w:rFonts w:ascii="Menlo" w:hAnsi="Menlo" w:eastAsia="PingFang SC"/>' : "");
  return "<w:r>" + (rPr ? "<w:rPr>" + rPr + "</w:rPr>" : "") + '<w:t xml:space="preserve">' + escXml(text) + "</w:t></w:r>";
}

function para(text, opt) {
  const o = opt || {};
  const pPr =
    (o.style ? '<w:pStyle w:val="' + o.style + '"/>' : "") +
    (o.indent ? '<w:ind w:left="' + o.indent + '"/>' : "") +
    (o.spacing ? '<w:spacing ' + o.spacing + "/>" : "") +
    (o.align ? '<w:jc w:val="' + o.align + '"/>' : "") +
    (o.borderLeft ? '<w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="C13B2E"/></w:pBdr>' : "");
  if (text === "") return "<w:p>" + (pPr ? "<w:pPr>" + pPr + "</w:pPr>" : "") + "</w:p>";
  const lines = String(text).split("\n");
  let runs = "";
  lines.forEach((ln, i) => {
    runs += (i > 0 ? "<w:r><w:br/></w:r>" : "") + run(ln, o);
  });
  return "<w:p>" + (pPr ? "<w:pPr>" + pPr + "</w:pPr>" : "") + runs + "</w:p>";
}

function docxTable(rows) {
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const width = Math.floor(9400 / cols);
  const grid = Array.from({ length: cols }, () => '<w:gridCol w:w="' + width + '"/>').join("");
  const body = rows.map((r, ri) => "<w:tr>" + Array.from({ length: cols }, (_, ci) => {
    const cell = r[ci] == null ? "" : String(r[ci]);
    return "<w:tc><w:tcPr><w:tcW w:w=\"" + width + '" w:type="dxa"/></w:tcPr>' +
      para(cell, { bold: ri === 0, size: ri === 0 ? 18 : 20 }) + "</w:tc>";
  }).join("") + "</w:tr>").join("");
  return '<w:tbl><w:tblPr><w:tblW w:w="9400" w:type="dxa"/>' +
    '<w:tblBorders><w:top w:val="single" w:sz="4" w:color="E6E4DE"/><w:left w:val="single" w:sz="4" w:color="E6E4DE"/>' +
    '<w:bottom w:val="single" w:sz="4" w:color="E6E4DE"/><w:right w:val="single" w:sz="4" w:color="E6E4DE"/>' +
    '<w:insideH w:val="single" w:sz="4" w:color="F1EFEA"/><w:insideV w:val="single" w:sz="4" w:color="F1EFEA"/></w:tblBorders></w:tblPr>' +
    "<w:tblGrid>" + grid + "</w:tblGrid>" + body + "</w:tbl>" + para("", { size: 12 });
}

function buildDocx(model) {
  const P = PAGE(model);
  const pages = (model && model.pages) || [];
  const bodyParts = [];
  pages.forEach((pg, pi) => {
    if (pi > 0) bodyParts.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    const blocks = (pg && pg.blocks) || [];
    for (const b of blocks) {
      const text = String(b.text == null ? "" : b.text);
      if (b.tag === "h") {
        const lv = Math.min(3, Math.max(1, b.level || 1));
        bodyParts.push(para(text, { style: "Heading" + lv, size: lv === 1 ? 52 : lv === 2 ? 36 : 26, bold: true, spacing: 'w:before="240" w:after="160"' }));
      } else if (b.tag === "p" || b.tag === "div") {
        if (text.trim()) bodyParts.push(para(text, { size: 21, spacing: 'w:line="360" w:lineRule="auto" w:after="120"' }));
      } else if (b.tag === "quote") {
        bodyParts.push(para(text, { style: "Quote", size: 22, italic: false, borderLeft: true, indent: 240, color: "3A3A36", spacing: 'w:before="160" w:after="160"' }));
      } else if (b.tag === "list") {
        (b.items || []).forEach((it, i) => {
          bodyParts.push(para((b.ordered ? (i + 1) + ". " : "• ") + String(it), { size: 21, indent: 360, spacing: 'w:after="80"' }));
        });
      } else if (b.tag === "pre") {
        String(text).split("\n").forEach((ln) => bodyParts.push(para(ln || " ", { size: 18, mono: true, style: "CodeBlock" })));
      } else if (b.tag === "table") {
        const rows = b.rows || [];
        if (rows.length) bodyParts.push(docxTable(rows));
      } else if (b.tag === "media") {
        const r = b.rect || {};
        bodyParts.push(para("[媒体块 " + (b.name ? b.name + " · " : "") + (b.kind || "") + " " + (r.x || 0) + ", " + (r.y || 0) + " · " + (r.w || 0) + "×" + (r.h || 0) + "]", { size: 18, color: "9C9C96" }));
      } else if (b.tag === "component") {
        const r = b.rect || {};
        bodyParts.push(para("[" + (b.title || "HTML 交互组件") + " " + (r.w || 0) + "×" + (r.h || 0) + " · 在 ORDO / HTML / PDF 中可交互查看]", { size: 18, color: "9C9C96" }));
        if (text.trim()) bodyParts.push(para(text, { size: 20, color: "5E5E5A", indent: 240, spacing: 'w:after="160"' }));
        if (b.html) {
          const srcLines = String(b.html).split("\n").slice(0, 40);
          srcLines.forEach((ln) => bodyParts.push(para(ln || " ", { size: 16, mono: true, color: "8A8A84", spacing: 'w:after="0"' })));
          if (String(b.html).split("\n").length > 40) bodyParts.push(para("…（HTML 源码在 Markdown / HTML 导出中完整保留）", { size: 16, color: "9C9C96" }));
        }
      }
    }
  });

  const twip = (px) => Math.round(px * 15);
  const sect =
    "<w:sectPr>" +
    '<w:pgSz w:w="' + twip(P.w) + '" w:h="' + twip(P.h) + '"/>' +
    '<w:pgMar w:top="' + twip(P.my) + '" w:right="' + twip(P.mr) + '" w:bottom="' + twip(P.mb) + '" w:left="' + twip(P.mx) + '" w:header="0" w:footer="0" w:gutter="0"/>' +
    "</w:sectPr>";

  const documentXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    "<w:body>" + bodyParts.join("") + sect + "</w:body></w:document>";

  const stylesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    "<w:docDefaults><w:rPrDefault><w:rPr>" +
    '<w:rFonts w:ascii="Georgia" w:hAnsi="Georgia" w:eastAsia="Songti SC" w:cs="Times New Roman"/>' +
    '<w:sz w:val="21"/><w:szCs w:val="21"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/>' +
    "</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after=\"120\" w:line=\"320\" w:lineRule=\"auto\"/></w:pPr></w:pPrDefault></w:docDefaults>" +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:rFonts w:ascii="Songti SC" w:hAnsi="Songti SC" w:eastAsia="Songti SC"/><w:b/><w:sz w:val="52"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:rFonts w:ascii="Songti SC" w:hAnsi="Songti SC" w:eastAsia="Songti SC"/><w:b/><w:sz w:val="36"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/></w:rPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:rPr><w:rFonts w:ascii="Menlo" w:hAnsi="Menlo"/><w:sz w:val="18"/></w:rPr></w:style>' +
    "</w:styles>";

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    "</Types>";

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    "</Relationships>";

  const docRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>";

  const coreXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    "<dc:title>" + escXml((model && model.title) || "ORDO") + "</dc:title><dc:creator>ORDO</dc:creator></cp:coreProperties>";

  return zip([
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "_rels/.rels", data: rootRels },
    { name: "docProps/core.xml", data: coreXml },
    { name: "word/document.xml", data: documentXml },
    { name: "word/_rels/document.xml.rels", data: docRels },
    { name: "word/styles.xml", data: stylesXml },
  ]);
}

/* ═══════════════ PowerPoint · .pptx（一页文档 = 一张空白版式幻灯片） ═══════════════ */

const EMU = 9525; // 1px @96dpi

function pptxTheme() {
  const c = (n, v) => '<a:' + n + '><a:srgbClr val="' + v + '"/></a:' + n + ">";
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ORDO">' +
    "<a:themeElements>" +
    '<a:clrScheme name="ORDO">' +
    '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
    c("dk2", "141414") + c("lt2", "F5F4F1") + c("accent1", "C13B2E") + c("accent2", "5E5E5A") +
    c("accent3", "9C9C96") + c("accent4", "3E8E5A") + c("accent5", "1F3A5F") + c("accent6", "B8860B") +
    c("hlink", "1F3A5F") + c("folHlink", "5E5E5A") +
    "</a:clrScheme>" +
    '<a:fontScheme name="ORDO">' +
    '<a:majorFont><a:latin typeface="Georgia"/><a:ea typeface="Songti SC"/><a:cs typeface=""/></a:majorFont>' +
    '<a:minorFont><a:latin typeface="PingFang SC"/><a:ea typeface="PingFang SC"/><a:cs typeface=""/></a:minorFont>' +
    "</a:fontScheme>" +
    '<a:fmtScheme name="ORDO">' +
    "<a:fillStyleLst>" + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' + "</a:fillStyleLst>" +
    "<a:lnStyleLst>" + '<a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' + '<a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' + '<a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' + "</a:lnStyleLst>" +
    "<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>" +
    "<a:bgFillStyleLst>" + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' + "</a:bgFillStyleLst>" +
    "</a:fmtScheme></a:themeElements></a:theme>"
  );
}

function pptxTextShape(id, name, x, y, cx, cy, paras) {
  const pXml = paras.map((p) => {
    const runs = (p.runs && p.runs.length ? p.runs : [{ text: "" }]).map((r) => {
      const sz = Math.round((r.pt || p.pt || 18) * 100);
      const rPr = 'lang="zh-CN" altLang="en-US" sz="' + sz + '"' + (r.bold || p.bold ? ' b="1"' : "") + ' dirty="0"';
      const fill = '<a:solidFill><a:srgbClr val="' + (r.color || p.color || "22221F") + '"/></a:solidFill>';
      return "<a:r><a:rPr " + rPr + ">" + fill + '<a:latin typeface="' + (r.mono ? "Menlo" : (p.serif ? "Georgia" : "PingFang SC")) + '"/><a:ea typeface="' + (p.serif ? "Songti SC" : "PingFang SC") + '"/></a:rPr><a:t>' + escXml(r.text) + "</a:t></a:r>";
    }).join("");
    const lnSpc = '<a:lnSpc><a:spcPct val="' + (p.linePct || 135000) + '"/></a:lnSpc>';
    const spcBef = '<a:spcBef><a:spcPts val="' + (p.beforePts != null ? Math.round(p.beforePts * 100) : 600) + '"/></a:spcBef>';
    const algn = p.align || "l";
    const bullet = p.bullet ? '<a:buChar char="•"/>' : "<a:buNone/>";
    const pPr = '<a:pPr algn="' + algn + '" marL="' + (p.bullet ? 228600 : 0) + '" indent="' + (p.bullet ? -228600 : 0) + '">' + lnSpc + spcBef + bullet + "</a:pPr>";
    return "<a:p>" + pPr + runs + "</a:p>";
  }).join("");
  return (
    "<p:sp><p:nvSpPr><p:cNvPr id=\"" + id + '" name="' + escXml(name) + '"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="' + Math.round(x) + '" y="' + Math.round(y) + '"/><a:ext cx="' + Math.round(cx) + '" cy="' + Math.round(cy) + '"/></a:xfrm>' +
    '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>' +
    '<p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"><a:normAutofit/></a:bodyPr><a:lstStyle/>' +
    pXml + "</p:txBody></p:sp>"
  );
}

function pptxSlide(blocks, P) {
  const shapes = [];
  let id = 2;
  // 媒体块画成深色矩形占位
  for (const b of blocks) {
    if (b.tag === "media") {
      const r = b.rect || {};
      shapes.push(
        "<p:sp><p:nvSpPr><p:cNvPr id=\"" + id + '" name="Media ' + (id - 1) + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="' + Math.round((r.x || 0) * EMU) + '" y="' + Math.round((r.y || 0) * EMU) + '"/><a:ext cx="' + Math.round((r.w || 100) * EMU) + '" cy="' + Math.round((r.h || 100) * EMU) + '"/></a:xfrm>' +
        '<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="1A1A18"/></a:solidFill></p:spPr>' +
        '<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="zh-CN" sz="1200"><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill></a:rPr><a:t>' +
        escXml("媒体块 " + (r.w || 0) + "×" + (r.h || 0)) + "</a:t></a:r></a:p></p:txBody></p:sp>"
      );
      id++;
    } else if (b.tag === "component") {
      const r = b.rect || {};
      shapes.push(
        "<p:sp><p:nvSpPr><p:cNvPr id=\"" + id + '" name="HTML Component ' + (id - 1) + '"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="' + Math.round((r.x || 0) * EMU) + '" y="' + Math.round((r.y || 0) * EMU) + '"/><a:ext cx="' + Math.round((r.w || 100) * EMU) + '" cy="' + Math.round((r.h || 100) * EMU) + '"/></a:xfrm>' +
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="6350"><a:solidFill><a:srgbClr val="D8D5CE"/></a:solidFill><a:prstDash val="dash"/></a:ln></p:spPr>' +
        '<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="zh-CN" sz="1000"><a:solidFill><a:srgbClr val="9C9C96"/></a:solidFill></a:rPr><a:t>' +
        escXml((b.title || "HTML 交互组件") + " · 在 ORDO / HTML / PDF 中可交互查看") + "</a:t></a:r></a:p></p:txBody></p:sp>"
      );
      id++;
    }
  }
  // 文字：整页放进一个文本框，按页内边距定位
  const paras = [];
  const flat = flatBlocks({ blocks });
  for (const b of flat) {
    const text = String(b.text == null ? "" : b.text);
    if (b.tag === "h") {
      const lv = Math.min(4, Math.max(1, b.level || 1));
      const pt = lv === 1 ? 30 : lv === 2 ? 21 : lv === 3 ? 15 : 13;
      paras.push({ pt, bold: true, serif: lv <= 2, color: "141414", beforePts: paras.length ? 12 : 0, linePct: 120000, runs: [{ text, pt, bold: true, color: "141414" }] });
    } else if (b.tag === "p" || b.tag === "div") {
      if (!text.trim()) continue;
      paras.push({ pt: 12, color: "22221F", beforePts: 6, runs: [{ text, pt: 12, color: "22221F" }] });
    } else if (b.tag === "li") {
      paras.push({ pt: 12, color: "22221F", beforePts: 3, bullet: true, runs: [{ text, pt: 12, color: "22221F" }] });
    } else if (b.tag === "quote") {
      paras.push({ pt: 14, color: "1B1B18", beforePts: 8, runs: [{ text, pt: 14, color: "1B1B18" }] });
    } else if (b.tag === "pre") {
      for (const ln of text.split("\n")) paras.push({ pt: 9, color: "3A3A36", beforePts: 0, linePct: 120000, runs: [{ text: ln || " ", pt: 9, color: "3A3A36", mono: true }] });
    } else if (b.tag === "table") {
      for (const r of b.rows || []) paras.push({ pt: 10, color: "3A3A36", beforePts: 0, linePct: 120000, runs: [{ text: r.join("   |   "), pt: 10, color: "3A3A36" }] });
    } else if (b.tag === "component") {
      if (text.trim()) paras.push({ pt: 11, color: "5E5E5A", beforePts: 6, runs: [{ text: "[" + (b.title || "HTML 组件") + "] " + text, pt: 11, color: "5E5E5A" }] });
    }
  }
  if (paras.length) {
    shapes.push(pptxTextShape(id++, "正文", P.mx * EMU, P.my * EMU, (P.w - P.mx - P.mr) * EMU, (P.h - P.my - P.mb) * EMU, paras));
  }
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    "<p:cSld><p:spTree>" +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    "<p:grpSpPr><a:xfrm><a:off x=\"0\" y=\"0\"/><a:ext cx=\"0\" cy=\"0\"/><a:chOff x=\"0\" y=\"0\"/><a:chExt cx=\"0\" cy=\"0\"/></a:xfrm></p:grpSpPr>" +
    shapes.join("") +
    "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"
  );
}

function buildPptx(model) {
  const P = PAGE(model);
  const pages = (model && model.pages) || [];
  const n = Math.max(1, pages.length);
  const list = pages.length ? pages : [{ blocks: [] }];

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
    list.map((_, i) => '<Override PartName="/ppt/slides/slide' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>').join("") +
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
    '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>' +
    '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>' +
    '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    "</Types>";

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
    "</Relationships>";

  const presentation =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" saveSubsetFonts="1">' +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    "<p:sldIdLst>" + list.map((_, i) => '<p:sldId id="' + (256 + i) + '" r:id="rId' + (i + 2) + '"/>').join("") + "</p:sldIdLst>" +
    '<p:sldSz cx="' + Math.round(P.w * EMU) + '" cy="' + Math.round(P.h * EMU) + '"/>' +
    '<p:notesSz cx="6858000" cy="9144000"/></p:presentation>';

  const presRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>' +
    list.map((_, i) => '<Relationship Id="rId' + (i + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide' + (i + 1) + '.xml"/>').join("") +
    '<Relationship Id="rId' + (n + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps" Target="presProps.xml"/>' +
    '<Relationship Id="rId' + (n + 3) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps" Target="viewProps.xml"/>' +
    '<Relationship Id="rId' + (n + 4) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>' +
    "</Relationships>";

  const spTreeEmpty = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
  const clrMap = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';

  const master =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">' +
    '<p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>' + spTreeEmpty + "</p:spTree></p:cSld>" +
    clrMap +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
    "</p:sldMaster>";

  const masterRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>' +
    "</Relationships>";

  const layout =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">' +
    '<p:cSld name="空白"><p:spTree>' + spTreeEmpty + "</p:spTree></p:cSld>" +
    "<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>";

  const layoutRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
    "</Relationships>";

  const slideRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
    "</Relationships>";

  const presProps = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentationPr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>';
  const viewProps = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:viewPr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="72008" cy="72008"/></p:viewPr>';
  const tableStyles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>';

  const core =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    "<dc:title>" + escXml((model && model.title) || "ORDO") + "</dc:title><dc:creator>ORDO</dc:creator></cp:coreProperties>";
  const app =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>ORDO</Application><Slides>' + n + "</Slides></Properties>";

  const files = [
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "_rels/.rels", data: rootRels },
    { name: "docProps/core.xml", data: core },
    { name: "docProps/app.xml", data: app },
    { name: "ppt/presentation.xml", data: presentation },
    { name: "ppt/_rels/presentation.xml.rels", data: presRels },
    { name: "ppt/presProps.xml", data: presProps },
    { name: "ppt/viewProps.xml", data: viewProps },
    { name: "ppt/tableStyles.xml", data: tableStyles },
    { name: "ppt/slideMasters/slideMaster1.xml", data: master },
    { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: masterRels },
    { name: "ppt/slideLayouts/slideLayout1.xml", data: layout },
    { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: layoutRels },
    { name: "ppt/theme/theme1.xml", data: pptxTheme() },
  ];
  list.forEach((pg, i) => {
    files.push({ name: "ppt/slides/slide" + (i + 1) + ".xml", data: pptxSlide((pg && pg.blocks) || [], P) });
    files.push({ name: "ppt/slides/_rels/slide" + (i + 1) + ".xml.rels", data: slideRels });
  });
  return zip(files);
}

/* ═══════════════ Excel · .xlsx ═══════════════ */

function colName(n) {
  let s = "";
  n += 1;
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function xlsxSheet(rows) {
  const body = rows.map((r, ri) => {
    const cells = r.map((v, ci) => {
      const ref = colName(ci) + (ri + 1);
      const s = v == null ? "" : String(v);
      const style = ri === 0 ? ' s="1"' : "";
      if (s === "") return "";
      const num = /^-?\d+(\.\d+)?$/.test(s) && !/^0\d/.test(s) ? ' t="n"' : ' t="inlineStr"';
      return "<c" + ' r="' + ref + '"' + style + num + ">" + (num === ' t="n"' ? "<v>" + s + "</v>" : "<is><t xml:space=\"preserve\">" + escXml(s) + "</t></is>") + "</c>";
    }).join("");
    return '<row r="' + (ri + 1) + '">' + cells + "</row>";
  }).join("");
  const widths = "<cols><col min=\"1\" max=\"1\" width=\"16\" customWidth=\"1\"/><col min=\"2\" max=\"12\" width=\"22\" customWidth=\"1\"/></cols>";
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
    widths + "<sheetData>" + body + "</sheetData></worksheet>";
}

function safeSheetName(name, used) {
  let s = String(name || "Sheet").replace(/[\\/?*\[\]:]/g, " ").trim() || "Sheet";
  s = s.slice(0, 24);
  let base = s, i = 1;
  while (used.has(s)) { s = base.slice(0, 22) + "_" + ++i; }
  used.add(s);
  return s;
}

function buildXlsx(model) {
  const pages = (model && model.pages) || [];
  const sheets = [];
  pages.forEach((pg, pi) => {
    const tables = ((pg && pg.blocks) || []).filter((b) => b.tag === "table" && (b.rows || []).length);
    if (tables.length) {
      const rows = [];
      tables.forEach((t, ti) => {
        if (ti > 0) rows.push([]);
        t.rows.forEach((r) => rows.push(r));
      });
      sheets.push({ name: "第" + (pi + 1) + "页", rows });
    }
  });
  if (!sheets.length) {
    // 没有表格：把正文按行导出成一张表
    const rows = [["页", "层级", "内容"]];
    pages.forEach((pg, pi) => {
      for (const b of flatBlocks(pg)) {
        if (b.tag === "media") continue;
        if (b.tag === "component") {
          rows.push(["第" + (pi + 1) + "页", "HTML 组件", "[" + (b.title || "HTML 组件") + "]" + (String(b.text || "").trim() ? " " + String(b.text).trim().slice(0, 500) : "（在 ORDO / HTML / PDF 中可交互查看）")]);
          continue;
        }
        const kind = b.tag === "h" ? "标题" + (b.level || 1) : b.tag === "li" ? "列表" : b.tag === "quote" ? "引用" : b.tag === "pre" ? "代码" : "正文";
        String(b.text || "").split("\n").forEach((ln) => { if (ln.trim()) rows.push(["第" + (pi + 1) + "页", kind, ln]); });
      }
    });
    sheets.push({ name: "正文", rows });
  }

  const used = new Set();
  sheets.forEach((s) => { s.name = safeSheetName(s.name, used); });

  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' + sheets.map((s, i) => '<sheet name="' + escXml(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join("") + "</sheets></workbook>";

  const wbRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets.map((_, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join("") +
    '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    "</Relationships>";

  const styles =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/><name val="PingFang SC"/></font><font><b/><sz val="11"/><name val="PingFang SC"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

  const contentTypes =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheets.map((_, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join("") +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    "</Types>";

  const rootRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    "</Relationships>";

  const core =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    "<dc:title>" + escXml((model && model.title) || "ORDO") + "</dc:title><dc:creator>ORDO</dc:creator></cp:coreProperties>";

  const files = [
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "_rels/.rels", data: rootRels },
    { name: "docProps/core.xml", data: core },
    { name: "xl/workbook.xml", data: workbook },
    { name: "xl/_rels/workbook.xml.rels", data: wbRels },
    { name: "xl/styles.xml", data: styles },
  ];
  sheets.forEach((s, i) => files.push({ name: "xl/worksheets/sheet" + (i + 1) + ".xml", data: xlsxSheet(s.rows) }));
  return zip(files);
}

module.exports = { buildHtml, buildMarkdown, buildDocx, buildPptx, buildXlsx, zip, crc32 };