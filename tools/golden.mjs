#!/usr/bin/env node
/**
 * 从原版 Chrome 抽取黄金盒树。
 *
 *   node tools/golden.mjs --case absolute-inset --case box-sizing
 *   node tools/golden.mjs --all
 *
 * 依赖 ../switch/node_modules 里的 playwright；CHROME 可指定浏览器。
 * 黄金样本只能由原版 Chrome 生成，任何实现都不能自己产出期望值。
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const switchDir = path.resolve(process.env.SWITCH_DIR || path.join(root, "..", "switch"));
const casesDir = path.join(switchDir, "conformance", "cases");
const requireFromSwitch = createRequire(path.join(switchDir, "package.json"));
const { chromium } = requireFromSwitch("playwright");

function parseArgs(argv) {
  const out = { cases: [], width: 800, height: 600, wait: 500, outDir: path.join(root, "golden") };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--case") out.cases.push(argv[++i]);
    else if (key === "--all") out.all = true;
    else if (key === "--width") out.width = Number(argv[++i]);
    else if (key === "--height") out.height = Number(argv[++i]);
    else if (key === "--out") out.outDir = path.resolve(argv[++i]);
    else if (key === "--wait") out.wait = Number(argv[++i]);
  }
  return out;
}

const config = parseArgs(process.argv.slice(2));
if (config.all) {
  config.cases = readdirSync(casesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("_") && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}
if (!config.cases.length) {
  console.error("[golden] 用法: node tools/golden.mjs --case <id> [--case <id>] | --all");
  process.exit(2);
}
mkdirSync(config.outDir, { recursive: true });

// 与判定集同一份点击序列：参考截图是点击后的状态，黄金也必须是。
const indexFile = path.join(switchDir, "conformance", "cases.json");
const caseIndex = existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : { cases: [] };
const clicksById = new Map(
  (caseIndex.cases || []).filter((entry) => Array.isArray(entry.clicks) && entry.clicks.length)
    .map((entry) => [entry.id, entry.clicks])
);

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {})
});
const version = browser.version();

/** 在页面里执行：抽取可见元素与文本片段。 */
function collect() {
  const SKIP = new Set(["SCRIPT", "LINK", "STYLE", "META", "NOSCRIPT", "TEMPLATE"]);
  const STYLE_KEYS = [
    "display", "position", "boxSizing", "boxShadow", "overflow", "visibility", "opacity", "zIndex",
    "marginTop", "marginRight", "marginBottom", "marginLeft",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
    "borderTopColor", "borderRightColor", "borderBottomColor", "borderLeftColor",
    "borderTopStyle", "borderRightStyle", "borderBottomStyle", "borderLeftStyle",
    "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
    "backgroundClip", "backgroundOrigin", "backgroundSize", "backgroundPosition", "backgroundRepeat",
    "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight",
    "color", "backgroundColor", "backgroundImage", "borderRadius",
    "transform", "transformOrigin", "flexDirection", "flexWrap", "justifyContent",
    "alignItems", "alignSelf", "flexGrow", "flexShrink", "flexBasis",
    "gridTemplateColumns", "gridTemplateRows", "gridAutoFlow", "gap",
    "textAlign", "whiteSpace", "direction", "verticalAlign", "float", "clear",
    "objectFit", "objectPosition", "listStyleType"
  ];
  const snapshot = (cs) => {
    const style = {};
    for (const key of STYLE_KEYS) style[key] = cs[key];
    return style;
  };
  const num = (value) => {
    const n = Number.parseFloat(String(value || "0"));
    return Number.isFinite(n) ? n : 0;
  };
  const rectOf = (r) => [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 100) / 100);
  const ownText = (el) => Array.from(el.childNodes)
    .filter((node) => node.nodeType === 3)
    .map((node) => node.nodeValue || "")
    .join("");
  const textRects = (el) => {
    const out = [];
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType !== 3 || !String(node.nodeValue || "").trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) out.push(rectOf(r));
    }
    return out;
  };
  // 量文字伪元素时先把真实伪元素藏掉，否则插入的 span 会被伪元素推到它后面。
  // 参考截图取的是合成器当前帧；paused 动画的主线程样式可能已经前进。
  // 抽取时禁用 animation/transition，保证与参考同一状态。
  const animStyle = document.createElement("style");
  animStyle.textContent = "*{animation:none!important;transition:none!important}";
  document.head.appendChild(animStyle);

  const probeStyle = document.createElement("style");
  probeStyle.textContent = "[data-typora-probe]::before{content:none!important}[data-typora-probe]::after{content:none!important}";
  document.head.appendChild(probeStyle);

  const nodes = [];
  const walk = (el, nodePath) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const style = {};
    for (const key of STYLE_KEYS) style[key] = cs[key];
    const border = {
      left: num(cs.borderLeftWidth),
      top: num(cs.borderTopWidth),
      right: num(cs.borderRightWidth),
      bottom: num(cs.borderBottomWidth)
    };
    const pad = {
      left: num(cs.paddingLeft),
      top: num(cs.paddingTop),
      right: num(cs.paddingRight),
      bottom: num(cs.paddingBottom)
    };
    const content = [
      rect.left + border.left + pad.left,
      rect.top + border.top + pad.top,
      Math.max(0, rect.width - border.left - border.right - pad.left - pad.right),
      Math.max(0, rect.height - border.top - border.bottom - pad.top - pad.bottom)
    ];
    const area = rect.width * rect.height;
    const transform = String(cs.transform || "none");
    // 所有节点都量一份未变换布局盒：祖先的 transform 也临时摘掉，children 才能拿到根坐标。
    // 动画/过渡已被全局禁用，临时摘掉祖先链的 transform 就能得到真正的未变换布局盒。
    const chain = [];
    let cursor = el;
    while (cursor && cursor !== document.documentElement) { chain.push(cursor); cursor = cursor.parentElement; }
    const savedTransforms = chain.map((node) => node.style.transform);
    chain.forEach((node) => { node.style.transform = "none"; });
    const plain = el.getBoundingClientRect();
    chain.forEach((node, index) => { node.style.transform = savedTransforms[index]; });
    const layout = [plain.left, plain.top, plain.width, plain.height];
    const contentLayout = [
      plain.left + border.left + pad.left,
      plain.top + border.top + pad.top,
      Math.max(0, plain.width - border.left - border.right - pad.left - pad.right),
      Math.max(0, plain.height - border.top - border.bottom - pad.top - pad.bottom)
    ];
    let matrix = null;
    let origin = null;
    if (transform !== "none") {
      const matrix2d = /^matrix\(([^)]+)\)$/.exec(transform);
      const matrix3d = /^matrix3d\(([^)]+)\)$/.exec(transform);
      if (matrix2d) matrix = matrix2d[1].split(",").map(Number);
      else if (matrix3d) {
        const v = matrix3d[1].split(",").map(Number);
        matrix = [v[0], v[1], v[4], v[5], v[12], v[13]];
      }
      const originMatch = /^([\d.]+)px\s+([\d.]+)px$/.exec(String(cs.transformOrigin || ""));
      origin = originMatch ? [Number(originMatch[1]), Number(originMatch[2])] : [0, 0];
    }
    const tagName = String(el.tagName || "").toLowerCase();
    if (tagName === "li") {
      style.markerColor = getComputedStyle(el, "::marker").color;
    }
    let bitmap = "";
    let natural = null;
    if (tagName === "canvas") {
      try { bitmap = el.toDataURL("image/png"); natural = [el.width, el.height]; } catch { bitmap = ""; }
    } else if (tagName === "img") {
      bitmap = el.currentSrc || el.src || "";
      natural = [el.naturalWidth, el.naturalHeight];
    }
    nodes.push({
      path: nodePath,
      tag: String(el.tagName || "").toLowerCase(),
      id: el.id || "",
      classes: Array.from(el.classList || []),
      rect: rectOf(rect),
      content,
      text: ownText(el),
      textRects: textRects(el),
      painted: cs.display !== "none" && cs.visibility !== "hidden" && num(cs.opacity) > 0 && area > 0,
      ...(bitmap ? { bitmap, natural } : {}),
      layout, contentLayout,
      ...(matrix ? { matrix, origin } : {}),
      style
    });
    // ::before / ::after：绝对定位按父盒算矩形；带文字的临时插 span 量行内盒。
    for (const pseudo of ["::before", "::after"]) {
      const pcs = getComputedStyle(el, pseudo);
      const content = String(pcs.content || "none");
      if (content === "none" || content === "normal") continue;
      const background = String(pcs.backgroundColor || "");
      const borderWidth = Number.parseFloat(pcs.borderTopWidth) || 0;
      const visible = (background && background !== "rgba(0, 0, 0, 0)") || borderWidth > 0;
      if (pcs.position === "absolute" || pcs.position === "fixed") {
        const width = Number.parseFloat(pcs.width) || 0;
        const height = Number.parseFloat(pcs.height) || 0;
        const left = Number.parseFloat(pcs.left);
        const right = Number.parseFloat(pcs.right);
        const top = Number.parseFloat(pcs.top);
        const bottom = Number.parseFloat(pcs.bottom);
        const px = Number.isFinite(left) ? rect.left + left
          : Number.isFinite(right) ? rect.left + rect.width - right - width
          : rect.left;
        const py = Number.isFinite(top) ? rect.top + top
          : Number.isFinite(bottom) ? rect.top + rect.height - bottom - height
          : rect.top;
        nodes.push({
          path: nodePath + pseudo, tag: pseudo, id: "", classes: [],
          rect: [px, py, width, height], content: [px, py, width, height],
          text: "", textRects: [], painted: visible && width > 0 && height > 0,
          pseudo: true, style: snapshot(pcs)
        });
      } else if (content !== "\"\"" && content !== "''") {
        const text = content.replace(/^["']|["']$/g, "");
        const span = document.createElement("span");
        span.textContent = text;
        span.style.fontFamily = pcs.fontFamily;
        span.style.fontSize = pcs.fontSize;
        span.style.fontWeight = pcs.fontWeight;
        span.style.fontStyle = pcs.fontStyle;
        span.style.color = pcs.color;
        span.style.marginLeft = pcs.marginLeft;
        span.style.marginRight = pcs.marginRight;
        span.style.whiteSpace = "pre";
        el.setAttribute("data-typora-probe", "");
        if (pseudo === "::before") el.insertBefore(span, el.firstChild); else el.appendChild(span);
        const sr = span.getBoundingClientRect();
        span.remove();
        el.removeAttribute("data-typora-probe");
        nodes.push({
          path: nodePath + pseudo, tag: pseudo, id: "", classes: [],
          rect: [sr.left, sr.top, sr.width, sr.height],
          content: [sr.left, sr.top, sr.width, sr.height],
          text, textRects: [[sr.left - 1, sr.top - 1, sr.width + 2, sr.height + 2]], painted: false,
          pseudo: true, style: snapshot(pcs)
        });
      }
    }

    const counters = new Map();
    for (const child of Array.from(el.children)) {
      if (SKIP.has(String(child.tagName || "").toUpperCase())) continue;
      const tag = String(child.tagName || "").toLowerCase();
      const index = (counters.get(tag) || 0) + 1;
      counters.set(tag, index);
      walk(child, nodePath + "/" + tag + "[" + index + "]");
    }
  };
  walk(document.body, "body");
  probeStyle.remove();
  animStyle.remove();
  return nodes;
}

const written = [];
for (const id of config.cases) {
  const file = path.join(casesDir, id, "index.html");
  if (!existsSync(file)) {
    console.error("[golden] 找不到用例: " + id);
    continue;
  }
  const page = await browser.newPage({ viewport: { width: config.width, height: config.height }, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(file).href, { waitUntil: "load" });
  await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
  // 与 verify-scene 一致：连点完再统一等待，不在每次点击之间插入停顿。
  for (const [x, y] of clicksById.get(id) || []) {
    await page.mouse.click(x, y);
  }
  await page.waitForTimeout(config.wait);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const nodes = await page.evaluate(collect);

  // 列表标记：CDP 能直接给 ::marker 的盒模型，避免按字体公式拟合。
  try {
    const client = await page.context().newCDPSession(page);
    const document = await client.send("DOM.getDocument", { depth: -1 });
    const { nodeIds } = await client.send("DOM.querySelectorAll", { nodeId: document.root.nodeId, selector: "li" });
    const items = nodes.filter((node) => node.tag === "li");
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
        // CDP 给的是 marker 行盒；disc 本身是 0.3533em 的圆，圆心在行盒中心偏下 0.34em。
        const fontSize = Number.parseFloat(item.style.fontSize) || 16;
        const diameter = 0.3533 * fontSize;
        const cx = Math.floor(box[0] + box[2] / 2);
        const cy = Math.floor(box[1] + 0.34 * fontSize);
        rect = [cx - diameter / 2, cy - diameter / 2, diameter, diameter];
      }
      nodes.push({
        path: item.path + "::marker", tag: "::marker", id: "", classes: [],
        rect, content: rect, text: "", textRects: disc ? [] : [rect],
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

  const payload = {
    version: 0,
    case: id,
    viewport: { width: config.width, height: config.height },
    chrome: version,
    capturedAt: new Date().toISOString(),
    nodes
  };
  const out = path.join(config.outDir, id + ".json");
  writeFileSync(out, JSON.stringify(payload, null, 2) + "\n");
  written.push({ id, nodes: nodes.length, out });
  await page.close();
}
await browser.close();
for (const row of written) console.log("[golden] " + row.id + " · " + row.nodes + " 节点 → " + path.relative(root, row.out));
console.log("[golden] Chrome " + version + " · " + written.length + " 个样本");
