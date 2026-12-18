#!/usr/bin/env node
/**
 * 运行时请求回路：真页面（真字体）→ 兼容层形状的树 → 真实 measure/advances →
 * buildRequest → wasm 内核 → applyBoxes，再与黄金的 layout 逐节点比。
 *
 *   node tools/runtime-layout.mjs --case text-wrap
 *   node tools/runtime-layout.mjs --all
 *   node tools/runtime-layout.mjs --all --kernel-v2   # 额外逐盒 bit 对拍 v1/v2（页面内置 __typoraKernelV2=true；等价门）
 *
 * 与 layout-rust.mjs 的区别：那条路吃的是黄金给的 textMetrics/inline（harness 口径），
 * 这条路一个度量都不从黄金拿——文字宽度、逐字符步进、行盒上沿全由 src/text/measure.js
 * 在浏览器里现量。两条路的差就是「harness 与运行时的漂移」。
 *
 * 退出码：0 全过，1 有偏移，2 用法/环境错误。
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");

const args = { cases: [], all: false, tolerance: 0.5, verbose: false, kernelV2: process.env.TYPORA_KERNEL_V2 === "1" };
for (let i = 2; i < process.argv.length; i += 1) {
  const key = process.argv[i];
  if (key === "--case") args.cases.push(process.argv[++i]);
  else if (key === "--all") args.all = true;
  else if (key === "--tolerance") args.tolerance = Number(process.argv[++i]);
  else if (key === "--verbose") args.verbose = true;
  else if (key === "--kernel-v2") args.kernelV2 = true;
  else if (key === "--emit") args.emit = process.argv[++i];
  else if (key === "--emit-dir") args.emitDir = process.argv[++i];
}
if (!args.cases.length && !args.all) {
  console.error("[runtime] 用法: node tools/runtime-layout.mjs --case <id> | --all");
  process.exit(2);
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".wasm": "application/wasm", ".png": "image/png" };
const serve = (base) => (request, response) => {
  const url = decodeURIComponent(String(request.url || "/").split("?")[0]);
  const file = path.join(base, url);
  if (!file.startsWith(base) || !existsSync(file) || statSync(file).isDirectory()) {
    response.statusCode = 404;
    response.end("not found");
    return;
  }
  response.setHeader("content-type", MIME[path.extname(file)] || "application/octet-stream");
  response.setHeader("access-control-allow-origin", "*");
  response.end(readFileSync(file));
};

const typoraServer = createServer(serve(root));
await new Promise((resolve) => typoraServer.listen(0, "127.0.0.1", resolve));
const typoraPort = typoraServer.address().port;
const caseServer = createServer(serve(path.join(root, "conformance", "cases")));
await new Promise((resolve) => caseServer.listen(0, "127.0.0.1", resolve));
const casePort = caseServer.address().port;

// 交互用例：判定集在 conformance/cases.json 里声明 clicks，对拍会用
// 相同的坐标点一遍。这里必须同样点，否则抽出的运行时表是「没点过」的状态。
const CASE_CLICKS = (() => {
  const file = path.join(root, 'conformance', 'cases.json');
  if (!existsSync(file)) return new Map();
  const index = JSON.parse(readFileSync(file, 'utf8'));
  return new Map((index.cases || [])
    .filter((entry) => Array.isArray(entry.clicks) && entry.clicks.length)
    .map((entry) => [entry.id, entry.clicks]));
})();

const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const cases = args.all
  ? readdirSync(path.join(root, "golden")).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).sort()
  : args.cases;

let passed = 0;
let checked = 0;
let equivChecked = 0;
let equivFailed = 0;
let equivProbe = { frames: 0, full: 0, delta: 0, resync: 0, protocol_error: 0 };
const rows = [];
for (const id of cases) {
  const goldenFile = path.join(root, "golden", id + ".json");
  if (!existsSync(goldenFile)) {
    rows.push("ERROR " + id + " · 缺少黄金");
    console.log(rows[rows.length - 1]);
    continue;
  }
  const golden = JSON.parse(readFileSync(goldenFile, "utf8"));
  const page = await browser.newPage({ viewport: { width: golden.viewport.width, height: golden.viewport.height }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error && error.message)));
  await page.goto("http://127.0.0.1:" + casePort + "/" + id + "/index.html", { waitUntil: "load" });
  await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
  for (const [x, y] of CASE_CLICKS.get(id) || []) {
    await page.mouse.click(x, y);
    await page.waitForTimeout(80);
  }
  // 与黄金同一状态：参考图是冻结动画后抽的，采样前也要冻住，否则比的是不同帧。
  await page.addStyleTag({ content: "*{animation:none!important;transition:none!important}" });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  let report;
  try {
    report = await page.evaluate(async ({ base, goldenNodes, viewport, kernelV2, disableRangePaint, disableUsedFontFamily }) => {
      const { createTextMeasure } = await import(base + "/src/text/measure.js");
      const { buildRequest, applyBoxes } = await import(base + "/src/layout/rust-backend.js");
      const measure = createTextMeasure();
      // 干净克隆只有 dist 里预编译好的 wasm；target 只是本机 Rust 开发的回退。
      let wasmResponse = await fetch(base + "/layout-kernel/dist/layout_kernel.wasm");
      if (!wasmResponse.ok) {
        wasmResponse = await fetch(base + "/layout-kernel/target/wasm32-unknown-unknown/release/layout_kernel.wasm");
      }
      if (!wasmResponse.ok) throw new Error("缺内核 wasm（dist 与 target 都取不到）");
      const bytes = await wasmResponse.arrayBuffer();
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
      // 黄金只用来给「哪棵树、什么样式」和真值盒；度量一个都不拿。
      const byPath = new Map(goldenNodes.map((node) => [node.path, node]));
      // Chrome 对继承 UA 默认字体的文本，getComputedStyle 会返回 "Times New Roman"，
      // 但实际平台字体随语言/平台解析（Chrome 159 Windows zh-CN = Microsoft YaHei）。
      // 这里给继承默认节点记录 style.usedFontFamily（不覆盖 computed fontFamily），
      // 渲染/量测优先它；显式声明的族名经宽度探针区分后不记录。
      const { resolveDefaultFontFamily } = await import(base + "/compat/src/ui/text.js");
      const disableUsedFont = disableUsedFontFamily || globalThis.__typoraDisableUsedFontFamily === true;
      const resolvedDefaultFont = disableUsedFont ? null : resolveDefaultFontFamily();
      const defaultFontProbe = document.createElement("span");
      defaultFontProbe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;font-family:initial;";
      document.body.appendChild(defaultFontProbe);
      const intrinsicDefaultFont = getComputedStyle(defaultFontProbe).fontFamily;
      defaultFontProbe.remove();
      const fontProbeCanvas = document.createElement("canvas");
      const fontProbeCtx = fontProbeCanvas.getContext("2d");
      const FONT_PROBE_SAMPLE = "iiiiWWWWmmmm";
      const fontProbeWidth = (fontStyle, fontWeight, fontSize, family) => {
        fontProbeCtx.font = fontStyle + " " + fontWeight + " " + fontSize + " " + family;
        return fontProbeCtx.measureText(FONT_PROBE_SAMPLE).width;
      };
      const usesInheritedDefaultFont = (element, style, golden) => {
        if (!golden || !Array.isArray(golden.lines) || !golden.lines.length) return false;
        if (style.fontFamily !== intrinsicDefaultFont) return false;
        const probe = document.createElement("span");
        probe.textContent = FONT_PROBE_SAMPLE;
        probe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font-family:inherit;font-size:inherit;font-weight:inherit;font-style:inherit;letter-spacing:normal;";
        try {
          element.appendChild(probe);
          const inheritedWidth = probe.getBoundingClientRect().width;
          probe.remove();
          if (!(inheritedWidth > 0)) return true;
          const cs = getComputedStyle(element);
          const explicitWidth = fontProbeWidth(cs.fontStyle, cs.fontWeight, cs.fontSize, style.fontFamily);
          const resolvedWidth = fontProbeWidth(cs.fontStyle, cs.fontWeight, cs.fontSize, resolvedDefaultFont);
          return Math.abs(inheritedWidth - resolvedWidth) < Math.abs(inheritedWidth - explicitWidth);
        } catch { try { probe.remove(); } catch {} return true; }
      };
      const resolve = (nodePath) => {
        const parts = nodePath.split("/");
        let element = document.body;
        for (const part of parts.slice(1)) {
          const match = /^([a-z0-9]+)\[(\d+)\]$/.exec(part);
          if (!match) return null;
          const [, tag, index] = match;
          let seen = 0;
          let found = null;
          for (const child of element.children) {
            if (child.tagName.toLowerCase() !== tag) continue;
            seen += 1;
            if (seen === Number(index)) { found = child; break; }
          }
          if (!found) return null;
          element = found;
        }
        return element;
      };
      // 伪元素要的样式键（宿主计算值）：内核读的 + 绘制端画背景/边框/文字要的。
      const PSEUDO_STYLE_KEYS = ["display", "position", "boxSizing", "color", "backgroundColor", "backgroundImage",
        "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
        "borderTopColor", "borderRightColor", "borderBottomColor", "borderLeftColor",
        "borderTopStyle", "borderRightStyle", "borderBottomStyle", "borderLeftStyle",
        "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
        "top", "right", "bottom", "left", "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight",
        "marginTop", "marginRight", "marginBottom", "marginLeft",
        "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
        "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing",
        "textAlign", "verticalAlign", "whiteSpace", "textTransform", "opacity", "zIndex",
        "transform", "transformOrigin", "float", "clear", "overflow", "visibility", "listStyleType"];

      // range 轨道/拇指不在节点树里：在 original 页按 Chrome CSSOM 伪规则 + 同一条 rangeVisualFor 产出，
      // 随 runtime 表交给 render-golden 的判定出图，避免判定图与生产 scene 两套外观口径。
      // 仅含 range input 的页面才加载 CSS 编译器与 range 模块，避免拖慢普通 runtime-layout 全量。
      let rangeSupport = null;
      if (document.querySelector('input[type="range"]')) {
        try {
          const [{ compileCSS }, { UINode }, rangeModule, cssModule] = await Promise.all([
            import(base + "/compat/src/css/compile.js"),
            import(base + "/compat/src/ui/tree.js"),
            import(base + "/src/page/range.js"),
            import(base + "/src/page/css.js")
          ]);
          const stylesheetTexts = [];
          for (const sheet of Array.from(document.styleSheets || [])) {
            let rules = null;
            try { rules = sheet.cssRules; } catch { continue; }
            if (!rules) continue;
            for (const rule of Array.from(rules)) if (rule && typeof rule.cssText === "string") stylesheetTexts.push(rule.cssText);
          }
          let authoredCss = { rules: [], variables: {}, dynamicVariables: {} };
          try {
            authoredCss = compileCSS(stylesheetTexts.join("\n"), { strict: false, viewport, pointerCoarse: Number(viewport && viewport.width) <= 480 });
          } catch { /* 无样式表/不可读时仍走 rangeVisualFor fallback */ }
          rangeSupport = {
            authoredCss, UINode, cssStyleOf: cssModule.cssStyleOf,
            rangeVisualFor: rangeModule.rangeVisualFor
          };
        } catch { rangeSupport = null; }
      }
      const SLIDER_PSEUDO_RE = /^(.*?)(::(?:-webkit-slider-runnable-track|-webkit-slider-thumb))$/i;
      const rangeOf = (node, box) => {
        const element = node && node.host;
        if (!rangeSupport || !element || element.tagName !== "INPUT" || String(element.type || "").toLowerCase() !== "range") return null;
        if (disableRangePaint || globalThis.__typoraDisableRangePaint === true) return null;
        try {
          const { authoredCss, UINode, cssStyleOf, rangeVisualFor } = rangeSupport;
          const rules = [];
          for (const rule of authoredCss.rules || []) {
            const match = SLIDER_PSEUDO_RE.exec(String(rule && rule.selector || "").trim());
            if (!match) continue;
            const baseSelector = match[1].trim();
            if (!baseSelector) continue;
            let matched = false;
            try { matched = element.matches(baseSelector); } catch { matched = false; }
            if (!matched) continue;
            rules.push({ ...rule, selector: "input" + match[2] });
          }
          const attrs = {};
          for (const attr of element.attributes || []) attrs[attr.name] = attr.value;
          const fakeNode = new UINode("input", { attrs });
          fakeNode.id = element.id || "";
          fakeNode.className = element.className || "";
          fakeNode._focused = document.activeElement === element;
          const cs = getComputedStyle(element);
          const vars = { ...(authoredCss.variables || {}), ...(authoredCss.dynamicVariables || {}) };
          for (let i = 0; i < cs.length; i += 1) {
            const name = cs[i];
            if (name.startsWith("--")) vars[name] = cs.getPropertyValue(name).trim();
          }
          const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
          return rangeVisualFor(fakeNode, [box.x, box.y, box.w, box.h], cssStyleOf(node.style || {}), {
            compiled: { rules, variables: vars, dynamicVariables: {} },
            rootFontSize,
            viewportWidth: Number(viewport && viewport.width) || innerWidth,
            viewportHeight: Number(viewport && viewport.height) || innerHeight
          });
        } catch { return null; }
      };

      const svgMarkupByPath = new Map();
      const build = (element, nodePath) => {
        const golden = byPath.get(nodePath);
        const style = golden ? { ...golden.style } : {};
        if (!disableUsedFont && golden && !style.usedFontFamily && usesInheritedDefaultFont(element, style, golden)) style.usedFontFamily = resolvedDefaultFont;
        // 属性同生产 UINode：SVG 的 viewBox/path d/rect 尺寸等判定盒要读它们。
        const attrs = {};
        if (element.attributes) {
          for (const attr of element.attributes) attrs[attr.name] = attr.value;
        }
        const node = {
          tag: element.tagName.toLowerCase(),
          tagName: element.tagName.toLowerCase(),
          attrs,
          style,
          ...(golden && golden.firstLineStyle ? { firstLineStyle: golden.firstLineStyle } : {}),
          children: []
        };
        // 度量上下文：文字度量要在这个真实元素的字体上下文里量
        // （族「从默认值继承」与「显式写出」在 Chrome 里是两套字体解析）。
        node.host = element;
        // 表格跨格：真实元素的 IDL 属性（golden 快照本身不参与排版，不必采集）。
        if (element.colSpan > 1) node.colSpan = element.colSpan;
        if (element.rowSpan > 1) node.rowSpan = element.rowSpan;
        // replaced 元素的固有尺寸由平台层给（生产里是 dom/canvas.js 维护 intrinsicSize）。
        const tag = node.tag;
        // 判定出图（render-golden）缺生产 scene 的 inline SVG 光栅：把 svg outerHTML 随 emit 带出。
        if (tag === "svg") svgMarkupByPath.set(nodePath, element.outerHTML);
        // 变换：矩阵与原点（生产里由兼容层的 css/transform.js 从 style 算，这里先取计算值）。
        const cs = getComputedStyle(element);
        const setTransform = (target, style) => {
          const transform = String(style.transform || "none");
          if (transform === "none" || transform.indexOf("(") <= 0) return;
          const inside = transform.slice(transform.indexOf("(") + 1, transform.lastIndexOf(")"));
          const nums = inside.split(",").map(Number);
          if (transform.indexOf("matrix3d") === 0) target.matrix = [nums[0], nums[1], nums[4], nums[5], nums[12], nums[13]];
          else target.matrix = nums;
          const parts = String(style.transformOrigin || "").split(" ").map(Number.parseFloat);
          target.origin = [Number.isFinite(parts[0]) ? parts[0] : 0, Number.isFinite(parts[1]) ? parts[1] : 0];
        };
        setTransform(node, cs);
        // 纹理来源：canvas 的绘制缓冲、img 的位图。生产里这是平台层的纹理上传。
        if (tag === "canvas") {
          try { node.bitmap = element.toDataURL(); node.natural = [element.width, element.height]; } catch { /* 跨源或空缓冲 */ }
        } else if (tag === "img" && element.naturalWidth) {
          try {
            const buffer = document.createElement("canvas");
            buffer.width = element.naturalWidth;
            buffer.height = element.naturalHeight;
            buffer.getContext("2d").drawImage(element, 0, 0);
            node.bitmap = buffer.toDataURL();
            node.natural = [element.naturalWidth, element.naturalHeight];
          } catch { /* 图片加载失败就跳过，diff 会暴露 */ }
        }
        if (tag === "canvas") node.intrinsicSize = { width: element.width || 300, height: element.height || 150 };
        else if (tag === "img" && element.naturalWidth) node.intrinsicSize = { width: element.naturalWidth, height: element.naturalHeight };
        else if (tag === "video") node.intrinsicSize = { width: element.videoWidth || 300, height: element.videoHeight || 150 };
        else if (tag === "iframe") node.intrinsicSize = { width: Number(element.getAttribute("width")) || 300, height: Number(element.getAttribute("height")) || 150 };
        const counters = new Map();
        // 伪元素：宿主额外的行内盒 / 绝对定位盒。content 支持字符串与 attr()。
        const makePseudo = (which) => {
          const pcs = getComputedStyle(element, "::" + which);
          const content = String(pcs.content || "none");
          let text = "";
          let present = false;
          if (content.length >= 2 && (content[0] === '"' || content[0] === "'")) {
            present = true;
            text = content.slice(1, -1);
          } else if (content.indexOf("attr(") === 0) {
            present = true;
            text = element.getAttribute(content.slice(5, content.lastIndexOf(")")).trim()) || "";
          }
          if (!present) return null;
          const style = {};
          for (const key of PSEUDO_STYLE_KEYS) style[key] = pcs[key];
          const node = { tag: "#pseudo", tagName: "#pseudo", pseudo: which, style, children: [] };
          node.host = element;
          // 伪元素也可能带 transform（皇战圣水条 ::after 用 scaleX(var(--p)) 充能）；
          // 漏掉矩阵会让判定渲染器按未变换尺寸整条画满。
          setTransform(node, pcs);
          if (text) node.children.push({ tag: "#text", tagName: "#text", text, children: [] });
          return node;
        };
        const beforePseudo = makePseudo("before");
        if (beforePseudo) node.children.push(beforePseudo);
        for (const child of element.childNodes) {
          if (child.nodeType === 3) {
            const text = child.nodeValue || "";
            if (!text) continue;
            node.children.push({ tag: "#text", tagName: "#text", text, children: [] });
            continue;
          }
          if (child.nodeType !== 1) continue;
          const tag = child.tagName.toLowerCase();
          const index = (counters.get(tag) || 0) + 1;
          counters.set(tag, index);
          node.children.push(build(child, nodePath + "/" + tag + "[" + index + "]"));
        }
        const afterPseudo = makePseudo("after");
        if (afterPseudo) node.children.push(afterPseudo);
        return node;
      };
      const rootNode = build(document.body, "body");
      const request = buildRequest(rootNode, viewport, {
        measure: (style, text, node, options) => measure.measure(style, text, node, options),
        advances: (style, text, node, options) => measure.advances(style, text, node, options)
      });
      const v1Response = kernel.layout(request);
      let response = v1Response;
      let equiv = null;
      if (kernelV2) {
        const { createWasmKernel } = await import(base + "/src/layout/wasm-kernel.js");
        globalThis.__typoraKernelV2 = true;
        delete globalThis.__typoraDisableKernelV2;
        globalThis.__typoraKernelV2Probe = { frames: 0, full: 0, delta: 0, resync: 0, protocol_error: 0 };
        const v2Kernel = createWasmKernel(api);
        const v2Response = v2Kernel.layout(request);
        const probe = globalThis.__typoraKernelV2Probe;
        const bit = (() => {
          const f = new Float32Array(1);
          const u = new Uint32Array(f.buffer);
          return (value) => { f[0] = Number(value); return u[0]; };
        })();
        const mapA = new Map((v1Response.nodes || []).map((node) => [node.path, node]));
        const mapB = new Map((v2Response.nodes || []).map((node) => [node.path, node]));
        const problems = [];
        if (mapA.size !== mapB.size) problems.push("节点数 " + mapA.size + " vs " + mapB.size);
        for (const [nodePath, a] of mapA) {
          const b = mapB.get(nodePath);
          if (!b) { problems.push(nodePath + " 缺失"); continue; }
          for (let i = 0; i < 4; i += 1) {
            if (bit(a.rect[i]) !== bit(b.rect[i])) problems.push(nodePath + " rect[" + i + "] " + a.rect[i] + " vs " + b.rect[i]);
            if (bit(a.content[i]) !== bit(b.content[i])) problems.push(nodePath + " content[" + i + "] " + a.content[i] + " vs " + b.content[i]);
          }
          const la = a.lines || [];
          const lb = b.lines || [];
          if (la.length !== lb.length) problems.push(nodePath + " lines " + la.length + " vs " + lb.length);
          else {
            for (let i = 0; i < la.length; i += 1) {
              if (la[i].start !== lb[i].start || la[i].end !== lb[i].end
                || bit(la[i].x) !== bit(lb[i].x) || bit(la[i].width) !== bit(lb[i].width) || bit(la[i].baseline) !== bit(lb[i].baseline)) {
                problems.push(nodePath + " line[" + i + "] 不一致");
                break;
              }
            }
          }
          if (problems.length > 8) break;
        }
        equiv = { checked: mapA.size, problems, probe: { ...probe } };
        response = v2Response;
      }
      applyBoxes(rootNode, response);
      const out = [];
      const walk = (node, nodePath) => {
        out.push({ path: nodePath, layout: node.layout, lines: node.lines });
        const counters = new Map();
        for (const child of node.children) {
          const tag = String(child.tag || "").toLowerCase();
          if (tag === "#text") continue;
          const index = (counters.get(tag) || 0) + 1;
          counters.set(tag, index);
          walk(child, nodePath + "/" + tag + "[" + index + "]");
        }
      };
      walk(rootNode, "body");
      // 黄金形状的节点表：给 render-golden.mjs 用同一条绘制管线出图。
      const emit = [];
      const walkFull = (node, nodePath) => {
        const box = node.layout || { x: 0, y: 0, w: 0, h: 0 };
        const content = node.contentLayout || box;
        const ownText = (node.children || []).filter((child) => String(child.tag || "") === "#text").map((child) => child.text || "").join("");
        const style = node.style || {};
        const range = rangeOf(node, box);
        // 逐字符偏移**不**在这里补：内核给的是行盒（x/width/baseline），绘制端按字形宽
        // 缩放拟合到 line.width 反而更准（试过用 advances 累加喂 starts：text-mechanics
        // 0.01% → 0.02%，连通块 33 → 40px，已回退）。
        const lines = (node.lines || []).map((line) => ({
          // 码点下标 → 文本：emoji 是代理对，不能再按 UTF-16 下标切。
          text: Array.from(ownText).slice(line.start, line.end).join(""),
          x: line.x,
          width: line.width,
          baseline: line.baseline,
          starts: null
        }));
        emit.push({
          path: nodePath,
          tag: node.tag,
          style,
          text: ownText,
          rect: [box.x, box.y, box.w, box.h],
          layout: [box.x, box.y, box.w, box.h],
          contentLayout: [content.x, content.y, content.w, content.h],
          content: [content.x, content.y, content.w, content.h],
          lines,
          ...(range ? { range } : {}),
          painted: style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity ?? 1) > 0 && box.w * box.h > 0,
          ...(node.firstLineStyle ? { firstLineStyle: node.firstLineStyle } : {}),
          ...(node.bitmap ? { bitmap: node.bitmap, natural: node.natural } : {}),
          ...(svgMarkupByPath.has(nodePath) ? { svgMarkup: svgMarkupByPath.get(nodePath) } : {}),
          ...(node.matrix ? { matrix: node.matrix, origin: node.origin } : {})
        });
        const counters = new Map();
        for (const child of node.children) {
          const tag = String(child.tag || "").toLowerCase();
          if (tag === "#text") continue;
          if (child.pseudo) {
            walkFull(child, nodePath + "::" + child.pseudo);
            continue;
          }
          const index = (counters.get(tag) || 0) + 1;
          counters.set(tag, index);
          walkFull(child, nodePath + "/" + tag + "[" + index + "]");
        }
      };
      walkFull(rootNode, "body");
      return { nodes: out, emit, request, requestBytes: JSON.stringify(request).length, ...(equiv ? { equiv } : {}) };
    }, { base: "http://127.0.0.1:" + typoraPort, goldenNodes: golden.nodes.filter((node) => !node.path.includes("::")), viewport: golden.viewport, kernelV2: args.kernelV2, disableRangePaint: process.env.TYPORA_DISABLE_RANGE_PAINT === "1", disableUsedFontFamily: process.env.TYPORA_DISABLE_USED_FONT_FAMILY === "1" });
  } catch (error) {
    rows.push("ERROR " + id + " · " + String(error && error.message).slice(0, 160));
    console.log(rows[rows.length - 1]);
    await page.close();
    continue;
  }
  const emitFile = args.emitDir ? path.join(path.resolve(args.emitDir), id + ".json") : (args.emit ? path.resolve(args.emit) : null);
  if (emitFile) {
    // 列表标记：::marker 的盒是平台事实，用 CDP 直接取（与 golden.mjs 同一段逻辑），
    // 生产里这一步由平台层（浏览器 CDP / 小程序排版）提供。
    try {
      const client = await page.context().newCDPSession(page);
      const document = await client.send("DOM.getDocument", { depth: -1 });
      const { nodeIds } = await client.send("DOM.querySelectorAll", { nodeId: document.root.nodeId, selector: "li" });
      const items = report.emit.filter((node) => node.tag === "li");
      for (let index = 0; index < nodeIds.length && index < items.length; index += 1) {
        const { node } = await client.send("DOM.describeNode", { nodeId: nodeIds[index] });
        const marker = (node.pseudoElements || []).find((entry) => entry.pseudoType === "marker");
        if (!marker) continue;
        const { model } = await client.send("DOM.getBoxModel", { nodeId: marker.nodeId });
        const quad = model.content;
        const xs = [quad[0], quad[2], quad[4], quad[6]];
        const ys = [quad[1], quad[3], quad[5], quad[7]];
        const raw = [Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)];
        const box = raw.map((value) => Math.round(value * 100) / 100);
        const item = items[index];
        const disc = !/decimal|number/i.test(String(item.style.listStyleType || ""));
        let rect = box;
        if (disc) {
          const fontSize = Number.parseFloat(item.style.fontSize) || 16;
          const diameter = 0.3533 * fontSize;
          const cx = Math.floor(box[0] + box[2] / 2);
          const cy = Math.floor(box[1] + 0.34 * fontSize);
          rect = [cx - diameter / 2, cy - diameter / 2, diameter, diameter];
        }
        report.emit.push({
          path: item.path + "::marker", tag: "::marker", id: "", classes: [],
          rect, content: rect, layout: rect, contentLayout: rect, text: "", textRects: disc ? [] : [rect], lines: [],
          painted: disc, pseudo: true,
          style: {
            ...item.style,
            backgroundColor: item.style.markerColor || item.style.color,
            backgroundImage: "none",
            borderTopLeftRadius: "50%",
            borderTopRightRadius: "50%",
            borderBottomRightRadius: "50%",
            borderBottomLeftRadius: "50%"
          }
        });
      }
      client.detach().catch(() => {});
    } catch {
      // 取不到 marker 盒就跳过；diff 会暴露。
    }
    const { writeFileSync, mkdirSync } = await import("node:fs");
    mkdirSync(path.dirname(emitFile), { recursive: true });
    writeFileSync(emitFile, JSON.stringify({ version: 0, case: id, viewport: golden.viewport, nodes: report.emit }, null, 1));
    writeFileSync(emitFile.replace(/\.json$/, ".request.json"), JSON.stringify(report.request, null, 1));
  }
  const got = new Map(report.nodes.map((node) => [node.path, node.layout]));
  const problems = [];
  if (report.equiv) {
    equivChecked += 1;
    if (report.equiv.probe) {
      for (const key of Object.keys(equivProbe)) equivProbe[key] += Number(report.equiv.probe[key]) || 0;
    }
    if (report.equiv.problems.length) {
      equivFailed += 1;
      problems.push("v1/v2 不一致: " + report.equiv.problems.slice(0, 3).join(" · "));
    }
  }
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
  if (errors.length) problems.push("页面报错: " + errors[0].slice(0, 120));
  if (!problems.length) {
    passed += 1;
    if (args.verbose) console.log("PASS " + id);
    await page.close();
    continue;
  }
  rows.push("FAIL " + id + " · " + problems.slice(0, args.verbose ? 6 : 2).join(" · "));
  console.log(rows[rows.length - 1]);
  await page.close();
}

await browser.close();
await new Promise((resolve) => typoraServer.close(resolve));
await new Promise((resolve) => caseServer.close(resolve));
if (args.kernelV2) {
  console.log("[runtime-v2] 等价 " + (equivChecked - equivFailed) + "/" + equivChecked + " · 帧 " + equivProbe.frames + " (full " + equivProbe.full + ", delta " + equivProbe.delta + ", resync " + equivProbe.resync + ", protocol_error " + equivProbe.protocol_error + ")");
}
console.log("[runtime] " + passed + "/" + cases.length + " 通过 · 节点 " + checked);
process.exit(passed === cases.length ? 0 : 1);
