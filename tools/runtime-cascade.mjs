#!/usr/bin/env node
/**
 * 运行时级联回路：页面 HTML + CSS → switch 的兼容层自己解样式 → wasm 内核 → 盒。
 *
 *   node tools/runtime-cascade.mjs --case text-wrap
 *   node tools/runtime-cascade.mjs --all
 *
 * 与 runtime-layout.mjs 的区别：那边样式直接取 Chrome 的计算值（样式仍是平台给的），
 * 这里样式由 switch 的 parseFragment + compileCSS + resolveComputedStyle 解出来——
 * 也就是说除文字度量与绘制外，全链路都是我们自己的代码。
 *
 * 退出码：0 全过，1 有偏移，2 用法/环境错误。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const switchDir = path.resolve(process.env.SWITCH_DIR || path.join(root, "..", "switch"));
const { chromium } = createRequire(path.join(switchDir, "package.json"))("playwright");

const args = { cases: [], all: false, tolerance: 1.5, verbose: false };
for (let i = 2; i < process.argv.length; i += 1) {
  const key = process.argv[i];
  if (key === "--case") args.cases.push(process.argv[++i]);
  else if (key === "--all") args.all = true;
  else if (key === "--tolerance") args.tolerance = Number(process.argv[++i]);
  else if (key === "--verbose") args.verbose = true;
  else if (key === "--dump") args.dump = process.argv[++i];
  else if (key === "--emit-dir") args.emitDir = process.argv[++i];
  else if (key === "--shapes") args.shapes = true;
}
if (!args.cases.length && !args.all) {
  console.error("[cascade] 用法: node tools/runtime-cascade.mjs --case <id> | --all");
  process.exit(2);
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".png": "image/png" };
const serve = (base) => (request, response) => {
  const url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  const file = path.join(base, url);
  if (!file.startsWith(base) || !existsSync(file) || statSync(file).isDirectory()) { response.statusCode = 404; response.end("not found"); return; }
  response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  response.setHeader("access-control-allow-origin", "*");
  response.end(readFileSync(file));
};
const servers = [
  createServer(serve(root)),
  createServer(serve(path.join(switchDir, "conformance", "cases"))),
  createServer(serve(switchDir))
];
const ports = [];
for (const server of servers) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  ports.push(server.address().port);
}
const [typoraPort, casePort, switchPort] = ports;

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const cases = args.all
  ? readdirSync(path.join(root, "golden")).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort()
  : args.cases;

let passed = 0;
let checked = 0;
const shapeCount = new Map();
const rows = [];
for (const id of cases) {
  const goldenFile = path.join(root, "golden", id + ".json");
  if (!existsSync(goldenFile)) { rows.push("ERROR " + id + " · 缺少黄金"); continue; }
  const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
  const page = await browser.newPage({ viewport: { width: golden.viewport.width, height: golden.viewport.height }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error && error.message)));
  await page.goto("http://127.0.0.1:" + casePort + "/" + id + "/index.html", { waitUntil: "load" });
  await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
  let report;
  try {
    await page.evaluate((dumpPath) => { window.__dumpPath = dumpPath; }, args.dump ? "body/" + args.dump : "");
    report = await page.evaluate(async ({ typoraBase, switchBase, viewport, caseId }) => {
      const treeApi = await import(switchBase + "/src/ui/tree.js");
      const { compileCSS } = await import(switchBase + "/src/css/compile.js");
      const { createTextMeasure } = await import(typoraBase + "/src/text/measure.js");
      const { buildRequest, applyBoxes } = await import(typoraBase + "/src/layout/rust-backend.js");
      // 生产路径：构建产物 compiled.json（规则已编译）→ UINode 树。
      // 不重新解析 HTML：正则解析器遇到嵌套同名标签会丢节点（290 vs 466）。
      const compiled = await fetch(typoraBase + "/out/" + caseId + "/compiled.json").then((response) => response.json());
      const makeNode = (definition) => {
        if (!definition) return null;
        if (definition.tag === "#text") {
          const text = new treeApi.UINode("#text");
          text.textContent = definition.text || "";
          return text;
        }
        const node = new treeApi.UINode(definition.tag || "div", { id: definition.id || undefined, attrs: definition.attrs || {} });
        for (const name of definition.classes || []) node.classList.add(name);
        node.__def = definition;
        for (const child of definition.children || []) {
          const kid = makeNode(child);
          if (kid) node.appendChild(kid);
        }
        return node;
      };
      const rootNode = makeNode(compiled.root);
      treeApi.setActiveRules(compiled.rules || []);
      if (compiled.pseudoRules && treeApi.setActivePseudoRules) treeApi.setActivePseudoRules(compiled.pseudoRules);
      if (compiled.variables && treeApi.setActiveVariables) treeApi.setActiveVariables(compiled.variables);
      const shapes = [];
      const applyStyle = (node) => {
        if (!node || node.nodeType !== 1) return;
        node.style = treeApi.resolveComputedStyle(node, compiled.rules || [], compiled.variables || {});
        for (const [key, value] of Object.entries(node.style)) {
          if (value != null && typeof value === "object") {
            shapes.push(key + ":" + (Array.isArray(value) ? "array" : (value.type || Object.keys(value).slice(0, 4).join("|"))));
          }
        }
        for (const child of node.childNodes || []) applyStyle(child);
      };
      applyStyle(rootNode);
      const measure = createTextMeasure();
      const bytes = await fetch(typoraBase + "/layout-kernel/target/wasm32-unknown-unknown/release/layout_kernel.wasm").then((response) => response.arrayBuffer());
      const { instance } = await WebAssembly.instantiate(bytes, {});
      const api = instance.exports;
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const kernel = {
        layout(request) {
          const input = encoder.encode(JSON.stringify(request));
          const pointer = api.alloc(input.length);
          new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
          const length = api.layout_len(pointer, input.length);
          return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
        }
      };
      const request = buildRequest(rootNode, viewport, {
        measure: (style, text) => measure.measure(style, text),
        advances: (style, text) => measure.advances(style, text)
      });
      const response = kernel.layout(request);
      applyBoxes(rootNode, response);
      const out = [];
      const walk = (node, nodePath) => {
        out.push({ path: nodePath, layout: node.layout });
        const counters = new Map();
        for (const child of node.children || []) {
          const tag = String(child.tagName || child.tag || "").toLowerCase();
          if (tag === "#text") continue;
          const index = (counters.get(tag) || 0) + 1;
          counters.set(tag, index);
          walk(child, nodePath + "/" + tag + "[" + index + "]");
        }
      };
      walk(rootNode, "body");
      // 黄金形状节点表：给同一条绘制管线出图（黄金只当参考图）。
      const emit = [];
      const walkFull = (node, nodePath, source) => {
        const box = node.layout || { x: 0, y: 0, w: 0, h: 0 };
        const content = node.contentLayout || box;
        const ownText = (node.childNodes || []).filter((child) => child.nodeType === 3).map((child) => child.textContent || "").join("");
        const style = node.__def ? node.__def.style || {} : {};
        const resolved = node.style || {};
        const lines = (node.lines || []).map((line) => ({ text: ownText.slice(line.start, line.end), x: line.x, width: line.width, baseline: line.baseline, starts: null }));
        // 绘制端的样式词汇与 switch 的内部结构不同，这里做序列化：
        // - background 是 {type,layers,color,raw}：颜色给 backgroundColor，
        //   有图层时把 raw 交给绘制端自己的 parseBackground 再解一遍；
        // - boxShadow 是结构体，拼回 CSS 字符串。
        const plain = {};
        for (const [key, value] of Object.entries(resolved)) {
          if (value == null) continue;
          if (typeof value !== "object") { plain[key] = value; continue; }
          if (key === "background") {
            if (value.color) plain.backgroundColor = value.color;
            if (value.layers && value.layers.length) {
              // 绘制端按顶层逗号切 backgroundImage，每一项都得是图像函数：
              // 把 raw 里前导的颜色 token 摘掉（"#111a24 linear-gradient(...)"）。
              // raw 是源码原文，带换行与缩进：夹在逗号之间的片段会以空白开头，
              // 绘制端按逗号切完若不 trim 就匹配不到渐变函数。规范成单行更稳。
              const raw = String(value.raw || "").replace(/\s+/g, " ").trim();
              const stripped = raw.replace(/^\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent)\s+/i, "");
              plain.backgroundImage = stripped || "none";
            }
            continue;
          }
          if (key === "backgroundImage" && value.raw) { plain.backgroundImage = value.raw; continue; }
          if (key === "boxShadow" && typeof value.x === "number") {
            plain.boxShadow = (value.inset ? "inset " : "") + [value.x, value.y, value.blur, value.spread || 0].map((n) => (Number(n) || 0) + "px").join(" ") + " " + (value.color || "#000");
            continue;
          }
          if (key === "boxShadowLayers" && Array.isArray(value) && value.length) {
            plain.boxShadow = value.map((layer) => (layer.inset ? "inset " : "") + [layer.x, layer.y, layer.blur, layer.spread || 0].map((n) => (Number(n) || 0) + "px").join(" ") + " " + (layer.color || "#000")).join(", ");
            continue;
          }
        }
        emit.push({
          path: nodePath, tag: node.tagName, style: plain, text: ownText,
          rect: [box.x, box.y, box.w, box.h], layout: [box.x, box.y, box.w, box.h],
          contentLayout: [content.x, content.y, content.w, content.h], content: [content.x, content.y, content.w, content.h],
          lines, painted: plain.display !== "none" && plain.visibility !== "hidden" && Number(plain.opacity ?? 1) > 0 && box.w * box.h > 0,
          ...(source && source.bitmap ? { bitmap: source.bitmap, natural: source.natural } : {})
        });
        const counters = new Map();
        for (const child of node.childNodes || []) {
          const tag = String(child.tagName || child.tag || "").toLowerCase();
          if (tag === "#text" || child.nodeType === 3) continue;
          const index = (counters.get(tag) || 0) + 1;
          counters.set(tag, index);
          const def = child.__def || {};
          walkFull(child, nodePath + "/" + tag + "[" + index + "]", def);
        }
      };
      walkFull(rootNode, "body", compiled.root);
      const dumpNode = request.nodes.find((node) => node.path === (window.__dumpPath || "")) || null;
      return { nodes: out, emit, shapes, request, rules: (compiled.rules || []).length, nodesInRequest: request.nodes.length, dump: dumpNode };
    }, { typoraBase: "http://127.0.0.1:" + typoraPort, switchBase: "http://127.0.0.1:" + switchPort, viewport: golden.viewport, caseId: id });
  } catch (error) {
    rows.push("ERROR " + id + " · " + String(error && error.message).slice(0, 140));
    console.log(rows[rows.length - 1]);
    await page.close();
    continue;
  }
  const emitFile = args.emitDir ? path.join(path.resolve(args.emitDir), id + ".json") : null;
  if (emitFile) {
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(path.dirname(emitFile), { recursive: true });
    writeFileSync(emitFile, JSON.stringify({ version: 0, case: id, viewport: golden.viewport, nodes: report.emit }, null, 1));
    writeFileSync(emitFile.replace(/\.json$/, ".request.json"), JSON.stringify(report.nodesInRequest ? report.request : {}, null, 1));
  }
  if (args.shapes) {
    for (const entry of report.shapes) shapeCount.set(entry, (shapeCount.get(entry) || 0) + 1);
  }
  if (args.dump && report.dump) console.log("dump " + report.dump.path + " = " + JSON.stringify(report.dump.style));
  const got = new Map(report.nodes.map((node) => [node.path, node.layout]));
  const problems = [];
  for (const node of golden.nodes) {
    if (node.path.includes("::")) continue;
    const want = Array.isArray(node.layout) ? node.layout : node.rect;
    const have = got.get(node.path);
    if (!have) { problems.push(node.path + " 缺盒"); continue; }
    const values = [have.x, have.y, have.w, have.h];
    const delta = Math.max(...want.map((value, index) => Math.abs(value - values[index])));
    checked += 1;
    if (delta > args.tolerance) {
      problems.push(node.path + " Δ" + Math.round(delta * 100) / 100 + " want " + want.map((v) => Math.round(v)).join(",") + " got " + values.map((v) => Math.round(v)).join(","));
    }
  }
  if (errors.length) problems.push("页面报错: " + errors[0].slice(0, 100));
  if (!problems.length) {
    passed += 1;
    if (args.verbose) console.log("PASS " + id + " · rules " + report.rules + " · 节点 " + report.nodesInRequest);
    await page.close();
    continue;
  }
  rows.push("FAIL " + id + " · " + problems.slice(0, args.verbose ? 5 : 2).join(" · "));
  console.log(rows[rows.length - 1]);
  await page.close();
}

await browser.close();
for (const server of servers) await new Promise((resolve) => server.close(resolve));
if (args.shapes) {
  const rows = [...shapeCount.entries()].sort((a, b) => b[1] - a[1]);
  console.log("[shapes] " + rows.map(([key, count]) => key + " × " + count).join(" · "));
}
console.log("[cascade] " + passed + "/" + cases.length + " 通过 · 节点 " + checked);
process.exit(passed === cases.length ? 0 : 1);
