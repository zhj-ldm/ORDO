"use strict";

/**
 * .ordo 文档文件格式（v1）
 * {
 *   "format": "ordo", "version": 1, "title": "未命名",
 *   "page": { "w": 794, "h": 1123, "margin": { "x": 74, "y": 74, "r": 74, "b": 66 } },
 *   "pages": [ { "foot": ["ORDO / 文档", "01"], "html": "<h1 data-text>…</h1>…" } ]
 * }
 * 纯数据（JSON），不执行任何脚本；打开时只做结构校验与数值夹取。
 */

const MAX_FILE_BYTES = 320 * 1024 * 1024;

function clampNum(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, n));
}

function serializeDoc(doc) {
  const d = doc || {};
  const page = d.page || {};
  const margin = page.margin || {};
  const out = {
    format: "ordo",
    version: 1,
    title: String(d.title || "未命名"),
    savedAt: new Date().toISOString(),
    page: {
      w: Math.round(clampNum(page.w, 240, 4000, 794)),
      h: Math.round(clampNum(page.h, 240, 4000, 1123)),
      margin: {
        x: Math.round(clampNum(margin.x, 0, 600, 74)),
        y: Math.round(clampNum(margin.y, 0, 600, 74)),
        r: Math.round(clampNum(margin.r, 0, 600, 74)),
        b: Math.round(clampNum(margin.b, 0, 600, 66)),
      },
    },
    pages: (Array.isArray(d.pages) ? d.pages : [{ html: '<p data-text><br></p>' }]).map((p) => {
      const foot = Array.isArray(p && p.foot) ? p.foot : [];
      return {
        foot: [String(foot[0] == null ? "ORDO / 文档" : foot[0]), String(foot[1] == null ? "" : foot[1])],
        html: String((p && p.html) || ""),
      };
    }),
  };
  return JSON.stringify(out, null, 2) + "\n";
}

function parseDoc(text) {
  if (typeof text !== "string" || text.length > MAX_FILE_BYTES) throw new Error("文件为空或过大，无法打开。");
  let obj;
  try { obj = JSON.parse(text); } catch { throw new Error("不是有效的 .ordo 文件（内容不是合法 JSON）。"); }
  if (!obj || typeof obj !== "object" || obj.format !== "ordo") throw new Error("不是 ORDO 文档（缺少 format: \"ordo\"）。");
  if (!Array.isArray(obj.pages) || !obj.pages.length) throw new Error("ORDO 文档里没有任何页面。");
  const page = obj.page && typeof obj.page === "object" ? obj.page : {};
  const margin = page.margin && typeof page.margin === "object" ? page.margin : {};
  const pages = obj.pages.slice(0, 500).map((p) => {
    const foot = Array.isArray(p && p.foot) ? p.foot : [];
    return {
      foot: [String(foot[0] == null ? "ORDO / 文档" : foot[0]), String(foot[1] == null ? "" : foot[1])],
      html: String((p && typeof p.html === "string" && p.html) || '<p data-text><br></p>').slice(0, 2 * 1024 * 1024),
    };
  });
  return {
    title: String(obj.title || "未命名").slice(0, 120) || "未命名",
    page: {
      w: Math.round(clampNum(page.w, 240, 4000, 794)),
      h: Math.round(clampNum(page.h, 240, 4000, 1123)),
      margin: {
        x: Math.round(clampNum(margin.x, 0, 600, 74)),
        y: Math.round(clampNum(margin.y, 0, 600, 74)),
        r: Math.round(clampNum(margin.r, 0, 600, 74)),
        b: Math.round(clampNum(margin.b, 0, 600, 66)),
      },
    },
    pages,
  };
}

function ensureExt(name, ext) {
  const s = String(name || "").trim() || "未命名";
  if (s.toLowerCase().endsWith(ext.toLowerCase())) return s;
  // 如果已有别的扩展名（如 报告.txt），替换掉
  const m = s.match(/^(.*)\.[A-Za-z0-9]{1,6}$/);
  return (m && m[1] ? m[1] : s) + ext;
}

module.exports = { serializeDoc, parseDoc, ensureExt, MAX_FILE_BYTES };