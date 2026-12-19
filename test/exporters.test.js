"use strict";

/**
 * 导出器 & .ordo 文件格式单元测试（不需要 Electron）
 *   node test/exporters.test.js
 */

const zlib = require("node:zlib");
const { buildHtml, buildMarkdown, buildDocx, buildPptx, buildXlsx, zip } = require("../src/exporters");
const { serializeDoc, parseDoc, ensureExt, MAX_FILE_BYTES } = require("../src/docfile");

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name); }
}
function throws(fn, re, name) {
  try { fn(); ok(false, name + "（没有抛错）"); }
  catch (e) { ok(re.test(e.message), name); }
}

/* 最小 zip 读取器：走 EOCD → 中央目录 → 本地文件头 → inflateRaw */
function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error("找不到 EOCD");
  const count = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("中央目录损坏");
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nlen);
    if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error("本地文件头损坏: " + name);
    const ln = buf.readUInt16LE(off + 26), le = buf.readUInt16LE(off + 28);
    const start = off + 30 + ln + le;
    const raw = buf.subarray(start, start + csize);
    out[name] = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    p += 46 + nlen + elen + clen;
  }
  return out;
}

/* ── 测试用样例模型 ── */
const model = {
  title: "样例",
  page: { w: 794, h: 1123, margin: { x: 74, y: 74, r: 74, b: 66 } },
  pages: [
    {
      foot: ["ORDO / 样例", "01"],
      html: '<h1>封面标题</h1><p>正文 <b>加粗</b> 与 <code>code</code></p><ul><li data-step>步进一</li><li data-step>步进二</li></ul><table><tr><th>名称</th><th>数值</th></tr><tr><td>A</td><td>12</td></tr><tr><td>B</td><td>34</td></tr></table>',
      blocks: [
        { tag: "h", level: 1, text: "封面标题" },
        { tag: "p", text: "正文 加粗 与 code" },
        { tag: "list", ordered: false, items: ["步进一", "步进二"] },
        { tag: "table", rows: [["名称", "数值"], ["A", "12"], ["B", "34"]] },
      ],
    },
    {
      foot: ["ORDO / 样例", "02"],
      html: "<h2>第二页</h2><p>第二页正文</p>",
      blocks: [
        { tag: "h", level: 2, text: "第二页" },
        { tag: "p", text: "第二页正文" },
        { tag: "quote", text: "引用一段" },
        { tag: "pre", text: "const a = 1;\nconsole.log(a);" },
        { tag: "media", rect: { x: 100, y: 400, w: 320, h: 190 } },
        { tag: "p", text: "最后一段" },
      ],
    },
  ],
};

console.log("\n[1] .ordo 文件格式 docfile");
{
  const doc = { title: "我的文档", page: model.page, pages: model.pages.map((p) => ({ foot: p.foot, html: p.html })) };
  const text = serializeDoc(doc);
  const obj = JSON.parse(text);
  ok(obj.format === "ordo" && obj.version === 1 && obj.title === "我的文档", "serialize：format/version/title");
  ok(obj.page.w === 794 && obj.page.h === 1123 && obj.page.margin.b === 66, "serialize：页面尺寸与边距");
  ok(obj.pages.length === 2 && obj.pages[0].foot[1] === "01" && obj.pages[0].html.includes("封面标题"), "serialize：页内容与页脚");
  const back = parseDoc(text);
  ok(back.title === "我的文档" && back.pages.length === 2 && back.pages[1].html.includes("第二页正文"), "parse：往返一致");
  ok(back.page.margin.x === 74 && back.page.margin.b === 66, "parse：边距往返一致");

  const wild = JSON.parse(serializeDoc({ title: "x", page: { w: 99999, h: -5, margin: { x: 9999, y: "a" } }, pages: [{ html: "hi" }] }));
  ok(wild.page.w === 4000 && wild.page.h === 240 && wild.page.margin.x === 600 && wild.page.margin.y === 74, "serialize：越界数值被夹取");
  const p2 = parseDoc(JSON.stringify({ format: "ordo", pages: [{}] }));
  ok(p2.title === "未命名" && p2.pages[0].foot[0] === "ORDO / 文档" && p2.pages[0].foot[1] === "" && p2.pages[0].html.length > 0, "parse：缺省字段补齐");
  const p3 = parseDoc(JSON.stringify({ format: "ordo", pages: Array.from({ length: 600 }, () => ({ html: "<p>x</p>" })) }));
  ok(p3.pages.length === 500, "parse：页数上限 500");

  throws(() => parseDoc("not json"), /合法 JSON/, "parse：非法 JSON 报错");
  throws(() => parseDoc("{}"), /不是 ORDO 文档/, "parse：缺 format 报错");
  throws(() => parseDoc(JSON.stringify({ format: "ordo", pages: [] })), /没有任何页面/, "parse：空页面报错");
  throws(() => parseDoc(123), /文件为空或过大/, "parse：非字符串报错");
  ok(MAX_FILE_BYTES === 320 * 1024 * 1024, "MAX_FILE_BYTES = 320MB（可容纳内嵌视频）");

  ok(ensureExt("报告", ".ordo") === "报告.ordo", "ensureExt：补后缀");
  ok(ensureExt("报告.ORDO", ".ordo") === "报告.ORDO", "ensureExt：已有后缀不重复");
  ok(ensureExt("报告.txt", ".ordo") === "报告.ordo", "ensureExt：替换其他后缀");
  ok(ensureExt("", ".ordo") === "未命名.ordo", "ensureExt：空名兜底");
}

console.log("\n[2] 自实现 ZIP");
{
  const z = zip([{ name: "a.txt", data: Buffer.from("hello 世界") }, { name: "dir/b.bin", data: Buffer.from([0, 1, 2, 3, 255]) }]);
  const files = unzip(z);
  ok(files["a.txt"].toString("utf8") === "hello 世界", "zip：文本往返（UTF-8 中文）");
  ok(Buffer.compare(files["dir/b.bin"], Buffer.from([0, 1, 2, 3, 255])) === 0, "zip：二进制往返");
}

console.log("\n[3] HTML 导出");
{
  const html = buildHtml(model);
  ok(/^<!DOCTYPE html>/i.test(html.trim()), "含 DOCTYPE");
  ok(html.includes("@page") && html.includes("794px 1123px"), "@page 尺寸 = 页面像素");
  ok(html.includes("封面标题") && html.includes("第二页正文"), "两页正文都在");
  ok(html.includes('class="pg"') && (html.match(/class="pg"/g) || []).length === 2, "每页一个 .pg");
  ok(html.includes("<table") && html.includes(">B<") && html.includes(">34<"), "表格内容输出");
  ok(!html.includes("pfoot") && !html.includes("ORDO / 样例"), "不输出页脚（底行 ORDO / 文档名 已移除）");
  ok(!/<script[^>]+src=/i.test(html), "不引用外部脚本");
  ok(html.includes("__ORDO_READY") && html.includes("hydrateMedia") && html.includes("hydrateComponents"), "内嵌导出运行时（水合媒体与 HTML 交互组件）");
  ok(html.includes(".component") && html.includes(".ciframe"), "包含 HTML 组件样式");
}

console.log("\n[3b] HTML 交互组件 / 媒体导出");
{
  const m = {
    title: "组件测试",
    page: { w: 794, h: 1123, margin: { x: 74, y: 74, r: 74, b: 66 } },
    pages: [{
      foot: ["ORDO / 组件", "01"],
      html: '<div class="component" data-component="1" data-kind="html" data-comp-id="c_test" data-block-id="b_test" data-html="&lt;b id=&quot;hi&quot;&gt;你好组件&lt;/b&gt;" data-title="演示组件" data-frame="none" data-scroll="inner" data-interactive="1" style="left:100px;top:200px;width:300px;height:180px"></div><div class="media" data-media="1" data-media-id="m_test" data-kind="image" data-name="a.png" data-src="data:image/png;base64,iVBORw0KGgo=" style="left:100px;top:500px;width:200px;height:120px"></div>',
      blocks: [
        { tag: "component", compId: "c_test", title: "演示组件", rect: { x: 100, y: 200, w: 300, h: 180 }, frame: "none", scroll: "inner", interactive: true, text: "你好组件", html: '<b id="hi">你好组件</b>' },
      ],
    }],
  };
  const html = buildHtml(m);
  ok(html.includes("data-comp-id=\"c_test\"") && html.includes("data-html="), "组件以 data-* 保留在导出 HTML");
  ok(html.includes("data-media=\"1\"") && html.includes("data-src="), "内嵌媒体保留 data-src");
  const md = buildMarkdown(m);
  ok(md.includes("演示组件") && md.includes("```html") && md.includes("你好组件"), "Markdown 保留组件内容与源码");
  const docxXml = unzip(buildDocx(m))["word/document.xml"].toString("utf8");
  ok(docxXml.includes("演示组件") && docxXml.includes("你好组件"), "Word 导出含组件标题与文字");
  const pptxXml = unzip(buildPptx(m))["ppt/slides/slide1.xml"].toString("utf8");
  ok(pptxXml.includes("演示组件") && pptxXml.includes("HTML"), "PPT 导出含组件占位");
  const xlsxXml = unzip(buildXlsx(m))["xl/worksheets/sheet1.xml"].toString("utf8");
  ok(xlsxXml.includes("演示组件") && xlsxXml.includes("HTML"), "Excel 导出含组件行");
}

console.log("\n[4] Markdown 导出");
{
  const md = buildMarkdown(model);
  ok(/# 封面标题/.test(md), "H1 → #");
  ok(/## 第二页/.test(md), "H2 → ##");
  ok(/- 步进一/.test(md) && /- 步进二/.test(md), "列表项");
  ok(/\| 名称 \| 数值 \|/.test(md) && /\| A \| 12 \|/.test(md), "表格转管道表");
  ok(/> 引用一段/.test(md), "引用");
  ok(/```\nconst a = 1;/.test(md), "代码块");
  ok(md.includes("最后一段"), "正文段落");
}

console.log("\n[5] Word (.docx) 导出");
{
  const files = unzip(buildDocx(model));
  const names = Object.keys(files);
  ok(names.includes("[Content_Types].xml") && names.includes("_rels/.rels") && names.includes("word/document.xml"), "包结构齐全");
  const doc = files["word/document.xml"].toString("utf8");
  const ct = files["[Content_Types].xml"].toString("utf8");
  const rels = files["word/_rels/document.xml.rels"].toString("utf8");
  ok(ct.includes("wordprocessingml.document.main+xml") && ct.includes("word/styles.xml"), "Content_Types 含 document + styles");
  const rootRels = files["_rels/.rels"].toString("utf8");
  ok(rootRels.includes("word/document.xml"), "根关系表指向 document.xml");
  ok(rels.includes("styles.xml"), "document.rels 指向 styles.xml");
  ok(doc.includes("封面标题") && doc.includes("第二页正文") && doc.includes("引用一段"), "正文文字进入 document.xml");
  ok(/w:val="Heading1"/.test(doc) && /w:val="Heading2"/.test(doc), "标题样式 Heading1/Heading2");
  ok(doc.includes("<w:tbl>") && doc.includes("名称") && doc.includes("34"), "表格生成 w:tbl");
  ok((doc.match(/<w:br w:type="page"\/>/g) || []).length === 1, "两页之间一个分页符");
  ok(doc.includes("const a = 1;"), "代码块文字");
  ok(doc.includes("w:pgSz") && doc.includes("w:pgMar"), "页面尺寸与页边距");
}

console.log("\n[6] PowerPoint (.pptx) 导出");
{
  const files = unzip(buildPptx(model));
  const names = Object.keys(files);
  ok(names.includes("[Content_Types].xml") && names.includes("ppt/presentation.xml"), "包结构齐全");
  ok(names.includes("ppt/slides/slide1.xml") && names.includes("ppt/slides/slide2.xml"), "两页 → 两张幻灯片");
  ok(names.includes("ppt/slideLayouts/slideLayout1.xml") && names.includes("ppt/slideMasters/slideMaster1.xml") && names.includes("ppt/theme/theme1.xml"), "母版/版式/主题齐全");
  const pres = files["ppt/presentation.xml"].toString("utf8");
  const presRels = files["ppt/_rels/presentation.xml.rels"].toString("utf8");
  ok(/<p:sldId id="256" r:id="rId2"\/>/.test(pres) && /<p:sldId id="257"/.test(pres), "presentation 引用两张 slide");
  const ids = [...presRels.matchAll(/Id="(rId\d+)"[^>]*Target="([^"]+)"/g)].map((m) => m[1] + "→" + m[2]);
  ok(ids.some((s) => /→slides\/slide1\.xml$/.test(s)) && ids.some((s) => /→slides\/slide2\.xml$/.test(s)), "presentation.rels 含两个 slide");
  ok(ids.some((s) => /slideMasters\/slideMaster1\.xml$/.test(s)), "presentation.rels 含母版");
  const mRels = files["ppt/slideMasters/_rels/slideMaster1.xml.rels"].toString("utf8");
  ok(/theme\/theme1\.xml/.test(mRels) && /slideLayouts\/slideLayout1\.xml/.test(mRels), "slideMaster.rels 含主题与版式");
  const s1 = files["ppt/slides/slide1.xml"].toString("utf8");
  const s2 = files["ppt/slides/slide2.xml"].toString("utf8");
  ok(s1.includes("封面标题") && s1.includes("步进一") && s1.includes("数值"), "slide1 含标题/列表/表格文字");
  ok(s2.includes("第二页正文") && s2.includes("引用一段") && s2.includes("最后一段"), "slide2 含正文");
  ok(s1.includes("名称   |   数值") && s1.includes("A   |   12"), "slide1 表格按行输出");
  ok(s2.includes("媒体块 320×190") && /prst="roundRect"/.test(s2), "媒体块以深色圆角矩形占位");
  const r1 = files["ppt/slides/_rels/slide1.xml.rels"].toString("utf8");
  ok(r1.includes("../slideLayouts/slideLayout1.xml"), "slide rels 指向版式");
  // 每个 rels 的 Target 都能在包内找到
  let dangling = [];
  for (const n of names) {
    if (!n.endsWith(".rels")) continue;
    const dir = n.replace(/_rels\/[^/]+$/, "");
    const xml = files[n].toString("utf8");
    for (const m of xml.matchAll(/Target="([^"]+)"/g)) {
      const t = m[1];
      if (/^https?:/.test(t)) continue;
      const resolved = require("node:path").posix.normalize(t.startsWith("/") ? t.slice(1) : dir + t);
      if (!names.includes(resolved)) dangling.push(n + " → " + t);
    }
  }
  ok(dangling.length === 0, "所有关系目标都存在" + (dangling.length ? "：" + dangling.join(", ") : ""));
}

console.log("\n[7] Excel (.xlsx) 导出");
{
  const files = unzip(buildXlsx(model));
  const names = Object.keys(files);
  ok(names.includes("[Content_Types].xml") && names.includes("xl/workbook.xml") && names.includes("xl/worksheets/sheet1.xml"), "包结构齐全");
  const wb = files["xl/workbook.xml"].toString("utf8");
  const s1 = files["xl/worksheets/sheet1.xml"].toString("utf8");
  ok(wb.includes('name="第1页"') && !wb.includes('name="第2页"'), "只有含表格的第 1 页生成 sheet（第 2 页无表格不生成）");
  ok(s1.includes("名称") && s1.includes("数值") && s1.includes("34"), "表格单元格内容");
  ok(/t="inlineStr"/.test(s1) && /<cols>/.test(s1), "inlineStr 与列宽");

  const twoTables = { page: model.page, pages: [model.pages[0], model.pages[0]] };
  const f3 = unzip(buildXlsx(twoTables));
  const wb3 = f3["xl/workbook.xml"].toString("utf8");
  ok(wb3.includes('name="第1页"') && wb3.includes('name="第2页"') && Object.keys(f3).includes("xl/worksheets/sheet2.xml"), "两页各有表格 → 两个 sheet");

  const noTable = { page: model.page, pages: [{ blocks: [{ tag: "h", level: 1, text: "纯文本" }, { tag: "p", text: "一段" }] }] };
  const f2 = unzip(buildXlsx(noTable));
  const wb2 = f2["xl/workbook.xml"].toString("utf8");
  const s2 = f2["xl/worksheets/sheet1.xml"].toString("utf8");
  ok(wb2.includes('name="正文"') && s2.includes("纯文本") && s2.includes("一段"), "无表格时回落为单 sheet「正文」");
}

console.log("\n[8] 空 / 异常模型不崩");
{
  ok(typeof buildHtml({ pages: [] }) === "string", "buildHtml 空模型");
  ok(typeof buildMarkdown({ pages: [] }) === "string", "buildMarkdown 空模型");
  ok(Object.keys(unzip(buildDocx({ pages: [] }))).length >= 4, "buildDocx 空模型");
  ok(Object.keys(unzip(buildPptx({ pages: [] }))).length >= 6, "buildPptx 空模型");
  ok(Object.keys(unzip(buildXlsx({ pages: [] }))).length >= 4, "buildXlsx 空模型");
}

console.log("\n" + (fail ? "✗ " : "✓ ") + pass + " 项通过，" + fail + " 项失败");
process.exit(fail ? 1 : 0);