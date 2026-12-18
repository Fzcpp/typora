#!/usr/bin/env node
/**
 * 从原版 Chrome 抽取黄金盒树。
 *
 *   node tools/golden.mjs --case absolute-inset --case box-sizing
 *   node tools/golden.mjs --all
 *
 * 依赖本仓库 node_modules 里的 playwright；CHROME 可指定浏览器。
 * 黄金样本只能由原版 Chrome 生成，任何实现都不能自己产出期望值。
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveDefaultFontFamily } from "../compat/src/ui/text.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const conformanceDir = path.join(root, "conformance");
const casesDir = path.join(conformanceDir, "cases");
const requireFromTypora = createRequire(path.join(root, "package.json"));
const { chromium } = requireFromTypora("playwright");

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
const indexFile = path.join(conformanceDir, "cases.json");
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
function collect(options = {}) {
  const { resolvedDefaultFont = "", recordUsedFontFamily = true } = options || {};
  const SKIP = new Set(["SCRIPT", "LINK", "STYLE", "META", "NOSCRIPT", "TEMPLATE"]);
  const STYLE_KEYS = [
    "display", "position", "boxSizing", "boxShadow", "overflow", "visibility", "opacity", "zIndex",
    "marginTop", "marginRight", "marginBottom", "marginLeft",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
    "borderTopColor", "borderRightColor", "borderBottomColor", "borderLeftColor",
    "borderTopStyle", "borderRightStyle", "borderBottomStyle", "borderLeftStyle",
    "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
    // -webkit-text-stroke：Chrome 不暴露简写，只有两个长属性。快照缺了它，
    // 空心描边字（color: transparent）在判定链路里就是整段消失。
    "webkitTextStrokeWidth", "webkitTextStrokeColor",
    "backgroundClip", "backgroundOrigin", "backgroundSize", "backgroundPosition", "backgroundRepeat",
    // 判定路径的 backdropRadiusOf 依赖该键；漏采会让 backdrop-filter 在判定出图里恒为 0（#153 缺陷 A）。
    "backdropFilter",
    // CSS filter 函数链与 clip-path 基础形状（GL 路径渲染消费；golden 只能由原版 Chrome 生成）。
    "filter", "clipPath",
    "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight",
    "color", "backgroundColor", "backgroundImage", "borderRadius",
    "transform", "transformOrigin", "flexDirection", "flexWrap", "justifyContent",
    "alignItems", "alignSelf", "flexGrow", "flexShrink", "flexBasis",
    "gridTemplateColumns", "gridTemplateRows", "gridAutoFlow", "gap",
    "textAlign", "whiteSpace", "direction", "verticalAlign", "float", "clear",
    "textTransform", "letterSpacing", "wordSpacing", "textIndent", "wordBreak", "overflowWrap",
    "textOverflow", "textDecorationLine", "textDecorationColor", "textDecorationThickness", "textUnderlineOffset",
    "textShadow",
    "fontVariantNumeric", "fontFeatureSettings", "fontKerning", "webkitTextFillColor", "containerType", "containerName",
    "maskImage", "WebkitMaskImage", "mask", "WebkitMask", "maskSize", "WebkitMaskSize",
    "maskPosition", "WebkitMaskPosition", "maskRepeat", "WebkitMaskRepeat",
    "maskMode", "WebkitMaskMode", "maskComposite", "WebkitMaskComposite", "maskOrigin", "WebkitMaskOrigin",
    "webkitLineClamp", "webkitBoxOrient",
    // 布局内核（T3）要的：尺寸、定位偏移、间距、行内对齐。
    "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight",
    "top", "right", "bottom", "left", "aspectRatio", "order",
    "rowGap", "columnGap", "alignContent", "justifyItems",
    "columnCount", "columnWidth", "columns", "columnFill",
    "borderCollapse", "borderSpacing", "tableLayout", "captionSide",
    "gridColumnStart", "gridColumnEnd", "gridRowStart", "gridRowEnd",
    "objectFit", "objectPosition", "listStyleType"
  ];
  // 尺寸类属性：getComputedStyle 报的是**用过的值**（auto 也被算成 px），
  // 直接喂给布局内核等于把答案塞进题目——自动高度的段落因此永远"对"。
  // 这几个键改成读作者写的值：没写就是 auto/auto 语义。
  const SIZING_KEYS = {
    width: "width", height: "height",
    minWidth: "min-width", minHeight: "min-height",
    maxWidth: "max-width", maxHeight: "max-height"
  };
  // 用例页是 file:// 打开的，跨源样式表的 cssRules 读不到；
  // Typed OM 的 computedStyleMap 给的是**计算值**，auto 会原样保留。
  const specifiedOf = (el, key) => {
    const prop = SIZING_KEYS[key];
    try {
      const value = el.computedStyleMap().get(prop);
      if (value != null) {
        const text = String(value);
        if (text) return text;
      }
    } catch { /* 老浏览器没有 Typed OM，退回 inline/computed */ }
    const inline = el.style ? el.style.getPropertyValue(prop) : "";
    if (inline) return inline;
    return "auto";
  };
  const snapshot = (cs) => {
    const style = {};
    for (const key of STYLE_KEYS) style[key] = cs[key];
    return style;
  };
  // 只有文本/字体类属性与宿主不同才认为该节点有 ::first-line 样式：
  // getComputedStyle(el, '::first-line') 对没有规则的节点也会返回 display:inline、
  // width/height:auto、backgroundColor 透明等伪盒差异，不能拿整份样式比。
  const FIRST_LINE_TEXT_KEYS = [
    "color", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "lineHeight",
    "letterSpacing", "wordSpacing", "textTransform", "textDecorationLine", "textDecorationColor",
    "textDecorationThickness", "textUnderlineOffset", "textShadow", "fontVariantNumeric",
    "fontFeatureSettings", "fontKerning", "webkitTextFillColor", "webkitTextStrokeWidth",
    "webkitTextStrokeColor", "verticalAlign"
  ];
  const num = (value) => {
    const n = Number.parseFloat(String(value || "0"));
    return Number.isFinite(n) ? n : 0;
  };
  const rectOf = (r) => [r.left, r.top, r.width, r.height].map((n) => Math.round(n * 100) / 100);
  // 把 computed transform 摘成 render-golden 需要的 2D matrix + 相对原点的 origin。
  // 伪元素同样可能带 transform（如圣水条 ::after 的 scaleX(var(--p))），不能只给真元素。
  const transformOf = (cs) => {
    const transform = String(cs.transform || "none");
    if (transform === "none") return null;
    let matrix = null;
    const matrix2d = /^matrix\(([^)]+)\)$/.exec(transform);
    const matrix3d = /^matrix3d\(([^)]+)\)$/.exec(transform);
    if (matrix2d) matrix = matrix2d[1].split(",").map(Number);
    else if (matrix3d) {
      const v = matrix3d[1].split(",").map(Number);
      matrix = [v[0], v[1], v[4], v[5], v[12], v[13]];
    }
    if (!matrix) return null;
    const originMatch = /^([\d.-]+)px\s+([\d.-]+)px$/.exec(String(cs.transformOrigin || ""));
    const origin = originMatch ? [Number(originMatch[1]), Number(originMatch[2])] : [0, 0];
    return { matrix, origin };
  };
  // replaced 元素的固有尺寸：CSS 没给尺寸时它就是内容盒尺寸（canvas 的 width/height 属性、
  // img 的 natural 尺寸、iframe 的默认 300x150）。少了它，内核只能把 canvas 当普通块。
  const intrinsicOf = (el) => {
    const tag = String(el.tagName || "").toLowerCase();
    if (tag === "canvas") return [el.width || 300, el.height || 150];
    if (tag === "img") {
      const width = el.naturalWidth || el.width || 0;
      const height = el.naturalHeight || el.height || 0;
      return width > 0 && height > 0 ? [width, height] : null;
    }
    if (tag === "video") {
      const width = el.videoWidth || Number(el.getAttribute("width")) || 300;
      const height = el.videoHeight || Number(el.getAttribute("height")) || 150;
      return [width, height];
    }
    if (tag === "iframe") {
      return [Number(el.getAttribute("width")) || 300, Number(el.getAttribute("height")) || 150];
    }
    return null;
  };
  // text-transform 改的是**真正排版的文本**：Chrome 的量与排版都按变换后的字符算
  // （uppercase 的 "text transform sample" 比源文本宽 37px）。索引仍是 1:1，
  // 所以行盒切片继续用源文本。
  const transformText = (text, mode) => {
    const value = String(text == null ? "" : text);
    if (!mode || mode === "none") return value;
    if (mode === "uppercase") return value.toUpperCase();
    if (mode === "lowercase") return value.toLowerCase();
    if (mode === "capitalize") return value.replace(/(^|\s)(\p{L})/gu, (all, lead, ch) => lead + ch.toUpperCase());
    return value;
  };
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
  // 度量宿主：字体度量必须在**元素自己的字体上下文**里量。
  // 用 font 简写合成一份看着一样的字体是错的：同一份 computed 字符串，
  // 「族从默认值继承」和「族显式写出来」在 Chrome 里挑的回退字体不同——
  // transform-units 的 96px 汉字：继承时字体盒 127、基线在行盒顶下 78；
  // 显式写 "Times New Roman" 时字体盒 107、基线 72，整整差 6px。
  // 所以宿主挂在元素父级下，只覆盖元素自己相对父级改过的字体长属性。
  // 字距/词距也属于「这段文字怎么排」：少了它们，text-mechanics 的 .06em 字距每字差 0.84px。
  const FONT_LONGHANDS = ["fontSize", "fontFamily", "fontWeight", "fontStyle", "fontStretch", "letterSpacing", "wordSpacing", "fontVariantNumeric", "fontFeatureSettings", "fontKerning"];
  const metricHost = (el, cs) => {
    let container = (el && el.parentElement) || document.body;
    let inherited = true;
    const containerTag = String(container.tagName || "").toLowerCase();
    if (containerTag === "select" || containerTag === "optgroup" || containerTag === "datalist" || containerTag === "head") {
      // 表单/元数据容器里放不进能布局的块，退回 body，并把字体全写成显式值。
      container = document.body;
      inherited = false;
    }
    // 隐藏子树里放不进能布局的宿主（宿主盒高会是 0）：退回 body，并把字体全写成显式。
    if (inherited && container !== document.body) {
      let laidOut = true;
      try { laidOut = container.getClientRects().length > 0; } catch { /* 老浏览器没有 */ }
      if (!laidOut) { container = document.body; inherited = false; }
    }
    const ccs = getComputedStyle(container);
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;text-transform:none";
    for (const key of FONT_LONGHANDS) {
      const value = String(cs[key] == null ? "" : cs[key]);
      if (!value) continue;
      if (!inherited || value !== String(ccs[key])) host.style[key] = value;
    }
    container.appendChild(host);
    return host;
  };
  const round2 = (v) => Math.round(v * 100) / 100;
  // 一段文字的布局度量：宽度、逐字符步进、行盒上下沿都从**同一字体上下文**里的真布局来。
  // canvas 的 measureText 只能吃显式字体串，而字体族从默认值继承的元素在 Chrome 里
  // 走另一套字体解析：line-height-normal 的 13px 默认族段落 canvas 整行 177.67、
  // 布局 185.11（大写 M：11.56 对 12.7）。所以步进不能按 canvas 量。
  // 多行文本（含换行）量不出一行，返回 null，调用端退回 canvas。
  const runLayout = (el, cs, text) => {
    const value = String(text == null ? "" : text);
    if (!value.trim() || /[\r\n]/.test(value)) return null;
    const host = metricHost(el, cs);
    // 先量盒再插标记：零尺寸 marker 也参与行盒计算（96px 字号差 6.8px）。
    const probe = () => {
      const rect = host.getBoundingClientRect();
      const marker = document.createElement("span");
      marker.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
      host.appendChild(marker);
      const ascent = marker.getBoundingClientRect().top - rect.top;
      marker.remove();
      return { height: rect.height, ascent };
    };
    host.style.lineHeight = "normal";
    host.textContent = value;
    const normalLine = probe();
    host.style.lineHeight = cs.lineHeight || "normal";
    const actualLine = probe();
    const chars = [];
    let offset = 0;
    for (const ch of Array.from(value)) {
      const start = offset;
      offset += ch.length;
      const range = document.createRange();
      range.setStart(host.firstChild, start);
      range.setEnd(host.firstChild, offset);
      const rects = range.getClientRects();
      const rect = rects.length ? rects[rects.length - 1] : null;
      chars.push(rect ? { left: rect.left } : null);
    }
    const width = host.getBoundingClientRect().width;
    host.remove();
    // 宿主在 -9999px 处：把左沿平移到 0，最后一段步进才等于「整段宽 - 它自己的左沿」。
    const origin = (chars.find((c) => c) || { left: 0 }).left;
    for (const c of chars) if (c) c.left -= origin;
    // 步进用相邻字符的左沿差：整段宽加回去就是布局宽，逐字累积不会漂。
    const advances = chars.map((c, i) => {
      if (!c) return null;
      const next = chars[i + 1];
      return next ? next.left - c.left : width - c.left;
    });
    return {
      width,
      advances,
      naturalLineHeight: normalLine.height,
      strutAscent: normalLine.ascent,
      lineAscent: actualLine.ascent,
      lineBoxHeight: actualLine.height
    };
  };
  // 每行可画的文字：从首个可见字符起算（前导空格不进 x），并给出基线。
  // 基线 = 行片段顶 + 字体 ascent；片段矩形和 canvas 度量来自同一个 Chrome。
  const measureCanvas = document.createElement("canvas");
  // 画布必须挂进文档才吃元素上的 font-variant-numeric / font-feature-settings（实测脱离画布恒为比例宽）。
  // 挂 <html>：本工具从 body 起走真 DOM 建树，挂 body 会被当成一个 canvas 元素量进黄金里。
  measureCanvas.style.cssText = "position:absolute;left:-9999px;top:0;width:0;height:0;visibility:hidden";
  (document.documentElement || document.body).appendChild(measureCanvas);
  const measureCtx = measureCanvas.getContext("2d");
  let lastMeasureVariant = "";
  let measureKerning = "auto";
  const applyMeasureVariant = (cs) => {
    const numeric = cs.fontVariantNumeric && cs.fontVariantNumeric !== "normal" ? cs.fontVariantNumeric : "";
    const features = cs.fontFeatureSettings && cs.fontFeatureSettings !== "normal" ? cs.fontFeatureSettings : "";
    const kerning = cs.fontKerning && cs.fontKerning !== "auto" ? cs.fontKerning : "auto";
    const key = numeric + "|" + features + "|" + kerning;
    if (key === lastMeasureVariant) return;
    lastMeasureVariant = key;
    measureKerning = kerning;
    measureCanvas.style.fontVariantNumeric = numeric;
    measureCanvas.style.fontFeatureSettings = features;
    // fontKerning 不能在这里设：紧接着的 ctx.font 简写会把它重置回 auto，量宽点在设完 font 后再设。
  };
  const ascentOf = (cs) => {
    const font = (cs.fontStyle && cs.fontStyle !== "normal" ? cs.fontStyle + " " : "")
      + (cs.fontWeight || "400") + " " + (cs.fontSize || "16px") + " " + (cs.fontFamily || "sans-serif");
    applyMeasureVariant(cs);
    measureCtx.font = font;
    if ("fontKerning" in measureCtx) measureCtx.fontKerning = measureKerning;
    if ("letterSpacing" in measureCtx) {
      measureCtx.letterSpacing = cs.letterSpacing && cs.letterSpacing !== "normal" ? cs.letterSpacing : "0px";
    }
    const m = measureCtx.measureText("Hg中");
    return Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
  };
  // 真实基线：在文本后面插一个零高 inline-block，它的 top 就是行盒的基线。
  // 「行片段顶 + canvas ascent」在 line-height 小于字身时会整整差一截（实测 96px 差 16px），
  // 因为片段矩形不是字身盒。探针和墨迹底边逐像素对得上，所以以它为准。
  const probeBaseline = (node) => {
    const parent = node.parentElement;
    if (!parent) return null;
    const display = String(getComputedStyle(parent).display || "");
    if (display.includes("flex") || display.includes("grid")) return null;
    const probe = document.createElement("span");
    probe.style.cssText = "display:inline-block;width:0;height:0;margin:0;padding:0;border:0;line-height:0;font-size:0;vertical-align:baseline";
    node.parentNode.insertBefore(probe, node.nextSibling);
    const rect = probe.getBoundingClientRect();
    probe.remove();
    return rect.height === 0 ? rect.top : null;
  };
  // 指定字符偏移处的真实基线：把零高 marker 插进文本节点边界，量完合并回原文本节点。
  // 混合字号/行高时 range 片段顶的间距不再等于行盒高，锚点公式失效；首行必须直接量。
  const probeBaselineAt = (node, offset) => {
    const parent = node.parentNode;
    if (!parent) return null;
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;margin:0;padding:0;border:0;line-height:0;font-size:0;vertical-align:baseline";
    let right = null;
    try {
      const value = String(node.nodeValue || "");
      if (offset >= value.length) {
        parent.insertBefore(marker, node.nextSibling);
      } else {
        const range = document.createRange();
        range.setStart(node, Math.max(0, offset));
        range.collapse(true);
        range.insertNode(marker);
        if (marker.nextSibling && marker.nextSibling.nodeType === 3) right = marker.nextSibling;
      }
      const rect = marker.getBoundingClientRect();
      const top = rect.height === 0 ? rect.top : null;
      marker.remove();
      if (right && right.parentNode === parent && node.nextSibling === right) {
        node.nodeValue = String(node.nodeValue || "") + String(right.nodeValue || "");
        right.remove();
      }
      return top;
    } catch {
      try { marker.remove(); } catch { /* 清理失败忽略 */ }
      return null;
    }
  };
  // 平台度量：内核不碰字体，文本宽度与「normal 行高」这类数字只能从这里给。
  // 字体与行高都由同一个 Chrome 算，和片段矩形同源，避免两套度量互相打架。
  const metricsOf = (cs, text, el) => {
    if (!text.trim()) return null;
    const font = (cs.fontStyle && cs.fontStyle !== "normal" ? cs.fontStyle + " " : "")
      + (cs.fontWeight || "400") + " " + (cs.fontSize || "16px") + " " + (cs.fontFamily || "sans-serif");
    applyMeasureVariant(cs);
    measureCtx.font = font;
    if ("fontKerning" in measureCtx) measureCtx.fontKerning = measureKerning;
    if ("letterSpacing" in measureCtx) {
      measureCtx.letterSpacing = cs.letterSpacing && cs.letterSpacing !== "normal" ? cs.letterSpacing : "0px";
    }
    const m = measureCtx.measureText(text);
    const xHeight = Number(measureCtx.measureText("x").actualBoundingBoxAscent) || 0;
    const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    // canvas 报的是**主字体**的度量；CJK 走回退字体时 Chrome 的行盒按回退字体算
    // （40px Cascadia 里「打砖块」行盒 52，canvas 给 46）。所以再用 DOM 探针按这段文本量一次。
    const host = metricHost(el, cs);
    host.style.lineHeight = "normal";
    // 探针只量一行：pre 文本里的换行会把探针撑成多行（12px 的 3 行给了 45/48）。
    host.textContent = text.replace(/[\r\n]+/g, " ");
    // 先量盒再插标记：零尺寸 marker 也参与行盒计算（96px 字号差 6.8px）。
    const hostRect = host.getBoundingClientRect();
    const probe = document.createElement("span");
    probe.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
    host.appendChild(probe);
    const strutAscent = probe.getBoundingClientRect().top - hostRect.top;
    const textLineHeight = hostRect.height;
    host.remove();
    return {
      width: Math.round(m.width * 100) / 100,
      ascent: Math.round(ascent * 100) / 100,
      descent: Math.round(descent * 100) / 100,
      xHeight: Math.round(xHeight * 100) / 100,
      strutAscent: Math.round(strutAscent * 100) / 100,
      normalLineHeight: Math.round(textLineHeight * 100) / 100
    };
  };
  // 字体度量（与文本无关时用 "Hg"，有文本时用文本本身，CJK 回退字体才量得对）。
  const fontMetricsOf = (cs, sample, el) => {
    const font = (cs.fontStyle && cs.fontStyle !== "normal" ? cs.fontStyle + " " : "")
      + (cs.fontWeight || "400") + " " + (cs.fontSize || "16px") + " " + (cs.fontFamily || "sans-serif");
    applyMeasureVariant(cs);
    measureCtx.font = font;
    if ("fontKerning" in measureCtx) measureCtx.fontKerning = measureKerning;
    if ("letterSpacing" in measureCtx) {
      measureCtx.letterSpacing = cs.letterSpacing && cs.letterSpacing !== "normal" ? cs.letterSpacing : "0px";
    }
    // 没有自身文本的元素，样本里要带一个 CJK 字：body 这类元素的行盒在含 CJK 的行里
    // 用的是回退字体的度量（16px 的 Times + 汉字：拉丁 14，回退 17）。
    const text = sample && sample.trim() ? transformText(sample, cs.textTransform) : "中Hg";
    const m = measureCtx.measureText(text);
    const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    const host = metricHost(el, cs);
    host.style.lineHeight = "normal";
    // 探针只量一行：pre 文本里的换行会把探针撑成多行（12px 的 3 行给了 45/48）。
    host.textContent = text.replace(/[\r\n]+/g, " ");
    // 先量盒再插标记：零尺寸 marker 也参与行盒计算（96px 字号差 6.8px）。
    const hostRect = host.getBoundingClientRect();
    const probe = document.createElement("span");
    probe.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
    host.appendChild(probe);
    const strutAscent = probe.getBoundingClientRect().top - hostRect.top;
    const normal = hostRect.height;
    host.remove();
    // 按实际 line-height 再量一遍：容器的 strut 行盒直接用它（内核不再拟合半行距）。
    let lineAscent = 0;
    let lineBoxHeight = 0;
    {
      const lh = metricHost(el, cs);
      lh.style.lineHeight = cs.lineHeight || "normal";
      lh.textContent = text.replace(/[\r\n]+/g, " ");
      // 先量盒再插标记：marker 参与行盒计算，先插会把盒撑高、基线读数整体偏移
      // （96px 字号差 6.8px、13px 差 1px）。
      const lrect = lh.getBoundingClientRect();
      const lp = document.createElement("span");
      lp.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
      lh.appendChild(lp);
      lineAscent = Math.round((lp.getBoundingClientRect().top - lrect.top) * 100) / 100;
      lineBoxHeight = Math.round(lrect.height * 100) / 100;
      lh.remove();
    }
    return {
      ascent: Math.round(ascent * 100) / 100,
      descent: Math.round(descent * 100) / 100,
      strutAscent: Math.round(strutAscent * 100) / 100,
      normalLineHeight: Math.round(normal * 100) / 100,
      lineAscent,
      lineBoxHeight
    };
  };
  const textLines = (el, cs, firstLineStyle = null) => {
    const out = [];
    const ascent = ascentOf(cs);
    const firstAscent = firstLineStyle ? ascentOf(firstLineStyle) : ascent;
    let firstLinePending = !!firstLineStyle;
    for (const node of Array.from(el.childNodes)) {
      if (node.nodeType !== 3) continue;
      const value = String(node.nodeValue || "");
      if (!value.trim()) continue;
      const range = document.createRange();
      const chars = [];
      let offset = 0;
      for (const ch of Array.from(value)) {
        const start = offset;
        offset += ch.length;
        if (!ch.trim()) continue;
        range.setStart(node, start);
        range.setEnd(node, offset);
        const rects = range.getClientRects();
        if (!rects.length) continue;
        const rect = rects[rects.length - 1];
        chars.push({ start, end: offset, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
      }
      if (!chars.length) continue;
      range.selectNodeContents(node);
      // 省略号文本的 Range 会给出同一行的两个矩形（整段与可见段）：同行且横向重叠的算一个，留宽的那个；
      // 多列时同行两列的矩形横向不相交，各自成行（按行顶去重会把第二列吞掉、再把两列字符串成一段）。
      const lineRects = [];
      for (const r of Array.from(range.getClientRects())) {
        const dup = lineRects.find((l) => Math.abs(l.top - r.top) < 1
          && Math.min(l.right, r.right) - Math.max(l.left, r.left) > 0.5 * Math.min(l.width, r.width));
        if (dup) {
          if (r.width > dup.width) lineRects[lineRects.indexOf(dup)] = r;
        } else {
          lineRects.push(r);
        }
      }
      lineRects.sort((l, r) => l.top - r.top || l.left - r.left);
      const containsChar = (rect, c) => c.bottom > rect.top + 0.5 && c.top < rect.bottom - 0.5
        && c.left >= rect.left - 0.5 && c.right <= rect.right + 0.5;
      // 探针落在文本末尾所在行（多列时是最后一列的末行），锚点取包含最后一个字符的行矩形。
      const probeTop = probeBaseline(node);
      const lastChar = chars[chars.length - 1];
      const anchorRect = lastChar ? lineRects.find((r) => containsChar(r, lastChar)) : null;
      const anchor = probeTop == null || !anchorRect ? null : anchorRect.top;
      const pending = [];
      for (const lineRect of lineRects) {
        const inside = chars.filter((c) => containsChar(lineRect, c));
        if (!inside.length) continue;
        const first = inside[0];
        const last = inside[inside.length - 1];
        let baseline;
        if (firstLinePending) {
          // 首行混用 ::first-line 的字号/行高：在首行末尾边界插 marker 直接量基线。
          const probeFirst = probeBaselineAt(node, last.end);
          baseline = probeFirst != null ? probeFirst : lineRect.top + firstAscent;
          firstLinePending = false;
        } else {
          baseline = anchor == null ? lineRect.top + ascent : probeTop + (lineRect.top - anchor);
        }
        pending.push({
          order: first.start,
          entry: {
            text: value.slice(first.start, last.end),
            x: Math.round(first.left * 100) / 100,
            width: Math.round((last.right - first.left) * 100) / 100,
            baseline: Math.round(baseline * 100) / 100,
            // 每个可见字符相对行首的偏移：Chrome 的真实步进，T3 之前先用它落点，
            // 免得平台 shaping 与 canvas 度量的差异一路上累积。
            starts: inside.map((c) => Math.round((c.left - first.left) * 100) / 100)
          }
        });
      }
      // 阅读序 = 字符偏移序（多列时先排完第一列再第二列；单列时与按行顶排序一致）。
      pending.sort((a, b) => a.order - b.order);
      for (const p of pending) out.push(p.entry);
    }
    return out;
  };  // 量文字伪元素时先把真实伪元素藏掉，否则插入的 span 会被伪元素推到它后面。
  // 参考截图取的是合成器当前帧；paused 动画的主线程样式可能已经前进。
  // 抽取时禁用 animation/transition，保证与参考同一状态。
  const animStyle = document.createElement("style");
  animStyle.textContent = "*{animation:none!important;transition:none!important}";
  document.head.appendChild(animStyle);

  const probeStyle = document.createElement("style");
  probeStyle.textContent = "[data-typora-probe]::before{content:none!important}[data-typora-probe]::after{content:none!important}";
  document.head.appendChild(probeStyle);

  // 继承 UA 默认字体时 Chrome computed 返回默认族名（Windows 为 "Times New Roman"），
  // 实际光栅平台字体随语言/平台解析。记录 usedFontFamily 仅在继承默认且与 computed
  // 不同时写入；显式声明同族经宽度探针区分后不写。回退开关由调用方控制。
  const usedFontCanvas = document.createElement("canvas");
  const usedFontCtx = usedFontCanvas.getContext("2d");
  const FONT_PROBE_SAMPLE = "iiiiWWWWmmmm";
  const intrinsicFontProbe = document.createElement("span");
  intrinsicFontProbe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;font-family:initial;";
  document.body.appendChild(intrinsicFontProbe);
  const intrinsicDefaultFont = getComputedStyle(intrinsicFontProbe).fontFamily;
  intrinsicFontProbe.remove();
  const probeWidthOf = (cs, family) => {
    usedFontCtx.font = (cs.fontStyle && cs.fontStyle !== "normal" ? cs.fontStyle + " " : "")
      + (cs.fontWeight || "400") + " " + (cs.fontSize || "16px") + " " + family;
    return usedFontCtx.measureText(FONT_PROBE_SAMPLE).width;
  };
  const usedFontFamilyOf = (el, cs) => {
    if (!recordUsedFontFamily || !resolvedDefaultFont) return "";
    if (cs.fontFamily !== intrinsicDefaultFont || resolvedDefaultFont === cs.fontFamily) return "";
    const probe = document.createElement("span");
    probe.textContent = FONT_PROBE_SAMPLE;
    probe.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;font-family:inherit;font-size:inherit;font-weight:inherit;font-style:inherit;letter-spacing:normal;";
    try {
      el.appendChild(probe);
      const inheritedWidth = probe.getBoundingClientRect().width;
      probe.remove();
      if (!(inheritedWidth > 0)) return resolvedDefaultFont;
      const explicitWidth = probeWidthOf(cs, cs.fontFamily);
      const resolvedWidth = probeWidthOf(cs, resolvedDefaultFont);
      return Math.abs(inheritedWidth - resolvedWidth) < Math.abs(inheritedWidth - explicitWidth) ? resolvedDefaultFont : "";
    } catch { try { probe.remove(); } catch {} return resolvedDefaultFont; }
  };

  const nodes = [];
  const walk = (el, nodePath) => {
    const cs = getComputedStyle(el);
    let firstLineStyle = null;
    {
      const firstCs = getComputedStyle(el, "::first-line");
      for (const key of FIRST_LINE_TEXT_KEYS) {
        if (String(firstCs[key] == null ? "" : firstCs[key]) !== String(cs[key] == null ? "" : cs[key])) {
          firstLineStyle = snapshot(firstCs);
          break;
        }
      }
    }
    const rect = el.getBoundingClientRect();
    const style = {};
    for (const key of STYLE_KEYS) style[key] = SIZING_KEYS[key] ? specifiedOf(el, key) : cs[key];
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
    // 所有节点都量一份未变换布局盒：把祖先链与自身的 transform 临时换成**恒等变换**，
    // 而不是 `none`。`none` 会同时取消 transform 建立的包含块，fixed 后代被迫退回 ICB，
    // 采到错误的未变换坐标；恒等变换保留包含块（fixed 仍以最近 transform 祖先的 padding box
    // 定位）又去掉视觉平移/旋转/缩放，得到渲染器叠 world matrix 前的真实 layout。
    const chain = [];
    let cursor = el;
    while (cursor && cursor !== document.documentElement) { chain.push(cursor); cursor = cursor.parentElement; }
    const chainTransforms = chain.map((node) => {
      const computed = getComputedStyle(node).transform;
      return { node, saved: node.style.transform, hadTransform: !!computed && computed !== "none" };
    });
    for (const entry of chainTransforms) {
      if (entry.hadTransform) entry.node.style.transform = "translate(0px, 0px)";
    }
    const plain = el.getBoundingClientRect();
    // 文字行也在这个「恒等 transform」窗口里量：渲染器会自己叠 world matrix，
    // 这里给视觉坐标会被变换两次。
    const lines = textLines(el, cs, firstLineStyle);
    for (const entry of chainTransforms) entry.node.style.transform = entry.saved;
    const layout = [plain.left, plain.top, plain.width, plain.height];
    const contentLayout = [
      plain.left + border.left + pad.left,
      plain.top + border.top + pad.top,
      Math.max(0, plain.width - border.left - border.right - pad.left - pad.right),
      Math.max(0, plain.height - border.top - border.bottom - pad.top - pad.bottom)
    ];
    const transformInfo = transformOf(cs);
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
    // 子路径编号只算一次：递归要用，抽行内序列时也要用同一套 path。
    const childPaths = new Map();
    const counters = new Map();
    for (const child of Array.from(el.children)) {
      if (SKIP.has(String(child.tagName || "").toUpperCase())) continue;
      const tag = String(child.tagName || "").toLowerCase();
      const index = (counters.get(tag) || 0) + 1;
      counters.set(tag, index);
      childPaths.set(child, nodePath + "/" + tag + "[" + index + "]");
    }

    // 行内流要按「文本段 / 元素」的真实顺序排，光有合并后的 text 不够。
    const inlineOf = () => {
      const entries = [];
      const font = (cs.fontStyle && cs.fontStyle !== "normal" ? cs.fontStyle + " " : "")
        + (cs.fontWeight || "400") + " " + (cs.fontSize || "16px") + " " + (cs.fontFamily || "sans-serif");
      measureCtx.font = font;
      if ("letterSpacing" in measureCtx) {
        measureCtx.letterSpacing = cs.letterSpacing && cs.letterSpacing !== "normal" ? cs.letterSpacing : "0px";
      }
      const collapsing = !/^(pre|pre-wrap|pre-line|break-spaces)$/.test(String(cs.whiteSpace || "normal"));
      // 逐字符步进：断行要用它，而内核不碰字体。按码点算前缀宽再取差，
      // 这样每行的宽加回去就是 Chrome 的整段宽，不会一路上累积。
      const advancesOf = (text) => {
        const out = [];
        let previous = 0;
        let consumed = 0;
        for (const ch of Array.from(text)) {
          consumed += ch.length;
          const width = measureCtx.measureText(text.slice(0, consumed)).width;
          out.push(Math.round((width - previous) * 100) / 100);
          previous = width;
        }
        return out;
      };
      // 生成内容（::before / ::after）在父级行内流里占位：内核不建伪元素盒，
      // 但它的宽度必须算上，否则宿主自己的文字会整体左移（pseudo-content：12 vs 34.25）。
      // 只给宽度与行盒度量；内核按 advanceOnly 处理，不发行盒。
      const pushGenerated = (which) => {
        const pcs = getComputedStyle(el, which);
        const content = String(pcs.content || "none");
        if (content === "none" || content === "normal") return;
        if (content === '"' + '"' || content === "''") return;
        // 绝对/固定定位的生成盒不占行内位置。
        if (pcs.position === "absolute" || pcs.position === "fixed") return;
        if (!String(pcs.display || "").includes("inline")) return;
        const attrMatch = /^attr\(\s*([\w-]+)\s*\)$/.exec(content);
        const text = attrMatch ? String(el.getAttribute(attrMatch[1]) || "") : content.replace(/^['"]|['"]$/g, "");
        if (!text.trim()) return;
        const run = runLayout(el, pcs, text);
        if (!run || !(run.width > 0)) return;
        const margin = (Number.parseFloat(pcs.marginLeft) || 0) + (Number.parseFloat(pcs.marginRight) || 0);
        entries.push({
          type: "text",
          width: round2(run.width + margin),
          trimWidth: round2(run.width),
          ascent: 0,
          descent: 0,
          strutAscent: round2(run.strutAscent),
          naturalLineHeight: round2(run.naturalLineHeight),
          lineAscent: round2(run.lineAscent),
          lineBoxHeight: round2(run.lineBoxHeight),
          text: "",
          textOffset: 0,
          advances: [],
          advanceOnly: true
        });
      };
      // 文本段在 node.text 里的起点：node.text 是各文本节点按顺序拼的。
      let textOffset = 0;
      pushGenerated("::before");
      for (const child of Array.from(el.childNodes)) {
        if (child.nodeType === 3) {
          const value = String(child.nodeValue || "");
          const ownOffset = textOffset;
          textOffset += value.length;
          if (!value.trim()) {
            // 纯空白文本节点在行内流里是「一个空格」：inline 元素之间的空隙就是它。
            // 折叠规则下量一个空格；flex 的匿名 item 会把它裁掉（trimWidth = 0）。
            if (!collapsing) continue;
            // 折叠空格的宽度问布局要（Range 的片段宽），canvas 量的和 Chrome 排的会差：
            // 16px Times 里 canvas 是 4.0，布局给的是 4.73。
            let spaceWidth = null;
            const spaceRange = document.createRange();
            spaceRange.selectNodeContents(child);
            for (const rect of spaceRange.getClientRects()) {
              if (rect.width > 0) {
                spaceWidth = Math.round(rect.width * 100) / 100;
                break;
              }
            }
            if (spaceWidth == null) spaceWidth = Math.round(measureCtx.measureText(" ").width * 100) / 100;
            entries.push({
              type: "text",
              width: spaceWidth,
              trimWidth: 0,
              ascent: Math.round((measureCtx.measureText("x").fontBoundingBoxAscent || 0) * 100) / 100,
              descent: Math.round((measureCtx.measureText("x").fontBoundingBoxDescent || 0) * 100) / 100
            });
            continue;
          }
          const layoutText = transformText(value, cs.textTransform);
          const m = measureCtx.measureText(layoutText);
          const ascent = m.fontBoundingBoxAscent || 0;
          const descent = m.fontBoundingBoxDescent || 0;
          // 一次宿主测量给出：整段宽、逐字符步进、自然行高、行盒上下沿。
          // 行盒高度用布局算的 normal 行高（含 line gap），不是 canvas 的 ascent+descent；
          // 字体自然行高按**这段真实文本量**（10px Cascadia 里 "Hg" 是 11，含汉字是 14）。
          const run = runLayout(el, cs, layoutText);
          const normalLineHeight = cs.lineHeight === "normal" && run ? round2(run.naturalLineHeight) : null;
          const naturalLineHeight = run ? round2(run.naturalLineHeight) : null;
          // flex 的匿名 item 会裁掉首尾空白（含 letter-spacing 的一档），
          // 行内流则保留——两种容器要的宽度不一样，都量出来。
          // 行盒上沿（DOM 探针，CJK 回退字体才对）：**只**用于 flex 容器基线的取值，
          // 不要拿它替换 normalLineHeight —— 交叉尺寸用那个会整行高度漂移（试过，Δ12）。
          const segStrutAscent = run ? round2(run.strutAscent) : 0;
          // 行盒上下沿：按**实际 line-height** 量一遍（半行距由 Chrome 自己分，
          // 内核直用这两个数，不再用「自然行高 + 半行距」去拟合）。
          const lineAscent = run ? round2(run.lineAscent) : 0;
          const lineBoxHeight = run ? round2(run.lineBoxHeight) : 0;
          const trimmed = value.trim();
          // 宽度也按布局：canvas 的字体解析在继承族的元素上和布局不是同一套。
          const layoutWidth = run && run.width > 0 ? run.width : m.width;
          let trimWidth = Math.round(layoutWidth * 100) / 100;
          if (trimmed && trimmed !== value) {
            const trimRun = runLayout(el, cs, transformText(trimmed, cs.textTransform));
            trimWidth = Math.round(((trimRun && trimRun.width > 0) ? trimRun.width : measureCtx.measureText(trimmed).width) * 100) / 100;
          }
          const advances = advancesOf(layoutText).map((fallback, i) => {
            const measured = run ? run.advances[i] : null;
            return round2(Number.isFinite(measured) ? measured : fallback);
          });
          entries.push({
            type: "text",
            width: round2(layoutWidth),
            trimWidth,
            ascent: Math.round(ascent * 100) / 100,
            descent: Math.round(descent * 100) / 100,
            strutAscent: segStrutAscent,
            ...(normalLineHeight == null ? {} : { normalLineHeight }),
            naturalLineHeight,
            lineAscent,
            lineBoxHeight,
            text: value,
            textOffset: ownOffset,
            advances
          });
        } else if (child.nodeType === 1) {
          const path2 = childPaths.get(child);
          if (path2) entries.push({ type: "element", path: path2 });
        }
      }
      pushGenerated("::after");
      return entries;
    };
    const ownTextValue = ownText(el);
    if (lines && lines.length) {
      const usedFontFamily = usedFontFamilyOf(el, cs);
      if (usedFontFamily) style.usedFontFamily = usedFontFamily;
    }

    nodes.push({
      path: nodePath,
      tag: String(el.tagName || "").toLowerCase(),
      id: el.id || "",
      classes: Array.from(el.classList || []),
      rect: rectOf(rect),
      content,
      text: ownTextValue,
      ...(intrinsicOf(el) ? { intrinsic: intrinsicOf(el) } : {}),
      textRects: textRects(el),
      lines,
      ...(metricsOf(cs, ownTextValue, el) ? { textMetrics: metricsOf(cs, ownTextValue, el) } : {}),
      inline: inlineOf(),
      fontMetrics: fontMetricsOf(cs, ownTextValue, el),
      painted: cs.display !== "none" && cs.visibility !== "hidden" && num(cs.opacity) > 0 && area > 0,
      ...(bitmap ? { bitmap, natural } : {}),
      layout, contentLayout,
      ...(transformInfo || {}),
      ...(firstLineStyle ? { firstLineStyle } : {}),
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
          ...(transformOf(pcs) || {}),
          pseudo: true, style: snapshot(pcs)
        });
      } else if (content !== "\"\"" && content !== "''") {
        // attr(...) 要取宿主属性；counter()/url() 暂不处理。
        const attrMatch = /^attr\(\s*([\w-]+)\s*\)$/.exec(content);
        const text = attrMatch
          ? String(el.getAttribute(attrMatch[1]) || "")
          : content.replace(/^["']|["']$/g, "");
        const span = document.createElement("span");
        span.textContent = text;
        // 伪元素的字体若与宿主一致就别显式写：写出来会换掉回退字体（见 metricHost）。
        for (const key of FONT_LONGHANDS) {
          const value = String(pcs[key] == null ? "" : pcs[key]);
          if (value && value !== String(cs[key])) span.style[key] = value;
        }
        span.style.color = pcs.color;
        span.style.marginLeft = pcs.marginLeft;
        span.style.marginRight = pcs.marginRight;
        span.style.whiteSpace = "pre";
        el.setAttribute("data-typora-probe", "");
        if (pseudo === "::before") el.insertBefore(span, el.firstChild); else el.appendChild(span);
        const sr = span.getBoundingClientRect();
        // 探针紧跟 span：它的 top 就是这个伪元素文字所在的基线。
        const probe = document.createElement("span");
        probe.style.cssText = "display:inline-block;width:0;height:0;margin:0;padding:0;border:0;line-height:0;font-size:0;vertical-align:baseline";
        if (span.nextSibling) span.parentNode.insertBefore(probe, span.nextSibling); else span.parentNode.appendChild(probe);
        const pr = probe.getBoundingClientRect();
        const baseline = pr.height === 0 ? pr.top : sr.top + (Number.parseFloat(pcs.fontSize) || 13) * 0.8;
        probe.remove();
        span.remove();
        el.removeAttribute("data-typora-probe");
        nodes.push({
          path: nodePath + pseudo, tag: pseudo, id: "", classes: [],
          rect: [sr.left, sr.top, sr.width, sr.height],
          content: [sr.left, sr.top, sr.width, sr.height],
          text, textRects: [[sr.left, sr.top, sr.width, sr.height]], painted: true,
          lines: text ? [{ text, x: Math.round(sr.left * 100) / 100, width: Math.round(sr.width * 100) / 100, baseline: Math.round(baseline * 100) / 100 }] : [],
          ...(transformOf(pcs) || {}),
          pseudo: true, style: snapshot(pcs)
        });
      }
    }

    for (const [child, childPath] of childPaths) {
      walk(child, childPath);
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
  const disableUsedFontFamily = process.env.TYPORA_DISABLE_USED_FONT_FAMILY === "1"
    || globalThis.__typoraDisableUsedFontFamily === true;
  const pageEnv = await page.evaluate(() => ({
    lang: document.documentElement?.getAttribute?.("lang") || document.documentElement?.lang || "",
    language: navigator.language || "",
    platform: navigator.userAgentData?.platform || navigator.platform || ""
  }));
  const resolvedDefaultFont = disableUsedFontFamily ? "" : resolveDefaultFontFamily({
    document: { documentElement: { lang: pageEnv.lang } },
    navigator: { language: pageEnv.language, platform: pageEnv.platform }
  });
  const nodes = await page.evaluate(collect, { resolvedDefaultFont, recordUsedFontFamily: !disableUsedFontFamily });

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
