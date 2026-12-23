/**
 * 内联 SVG → 可当图片解码的独立 SVG 文档。
 *
 * 两条输入形态：
 *  - 编译期建树把 <svg> 整棵留成原始字符串（attrs.svg），无子节点；
 *  - 运行时 innerHTML 建的 svg 子树是真 UINode（带 attrs 与子节点）。
 * 统一在这里产出一段自包含 markup：补 xmlns、按目标像素改写 width/height、
 * 把 currentColor 换成本元素计算出的 color；子树形态额外把计算出的
 * fill/stroke 等表现属性注回元素（页面 CSS 的规则不会进独立文档）。
 *
 * 独立 SVG 文档有两条硬规矩：必须带 xmlns（缺了 Chrome 当图片解码为空白），
 * 且 <img> 式解码只认 width/height 定的栅格尺寸，所以要按绘制尺寸改写。
 */

const CAMEL_TAGS = {
  altglyph: "altGlyph", altglyphdef: "altGlyphDef", altglyphitem: "altGlyphItem",
  animatecolor: "animateColor", animatemotion: "animateMotion", animatetransform: "animateTransform",
  clippath: "clipPath", feblend: "feBlend", fecolormatrix: "feColorMatrix", fecomponenttransfer: "feComponentTransfer",
  fecomposite: "feComposite", feconvolvematrix: "feConvolveMatrix", fediffuselighting: "feDiffuseLighting",
  fedisplacementmap: "feDisplacementMap", fedistantlight: "feDistantLight", fedropshadow: "feDropShadow",
  feflood: "feFlood", fefunca: "feFuncA", fefuncb: "feFuncB", fefuncg: "feFuncG", fefuncr: "feFuncR",
  fegaussianblur: "feGaussianBlur", feimage: "feImage", femerge: "feMerge", femergenode: "feMergeNode",
  femorphology: "feMorphology", feoffset: "feOffset", fepointlight: "fePointLight",
  fespecularlighting: "feSpecularLighting", fespotlight: "feSpotLight", fetile: "feTile",
  feturbulence: "feTurbulence", foreignobject: "foreignObject", glyphref: "glyphRef",
  lineargradient: "linearGradient", radialgradient: "radialGradient",
  textness: "text", textarea: "textArea", textpath: "textPath"
};

const CAMEL_ATTRS = {
  viewbox: "viewBox", preserveaspectratio: "preserveAspectRatio",
  gradientunits: "gradientUnits", gradienttransform: "gradientTransform",
  patternunits: "patternUnits", patterntransform: "patternTransform",
  clippathunits: "clipPathUnits", maskunits: "maskUnits", maskcontentunits: "maskContentUnits",
  refx: "refX", refy: "refY", textlength: "textLength", lengthadjust: "lengthAdjust",
  startoffset: "startOffset", attributename: "attributeName", attributetype: "attributeType",
  calcmode: "calcMode", keypoints: "keyPoints", keysplines: "keySplines", keytimes: "keyTimes",
  repeatcount: "repeatCount", repeatdur: "repeatDur", requiredfeatures: "requiredFeatures",
  basefrequency: "baseFrequency", numoctaves: "numOctaves", stddeviation: "stdDeviation",
  pointsatx: "pointsAtX", pointsaty: "pointsAtY", pointsatz: "pointsAtZ",
  xchannelselector: "xChannelSelector", ychannelselector: "yChannelSelector",
  surfacescale: "surfaceScale", specularconstant: "specularConstant", specularexponent: "specularExponent",
  limitingangle: "limitingAngle", kernelmatrix: "kernelMatrix", kernelunitlength: "kernelUnitLength",
  preservealpha: "preserveAlpha", stitchtiles: "stitchTiles", edgemode: "edgeMode",
  diffuseconstant: "diffuseConstant", xlinkhref: "xlink:href"
};

// 计算样式里值得注回 SVG 元素的表现属性（键 → 属性名）。
const PRESENTATION = [
  ["fill", "fill"], ["stroke", "stroke"], ["strokeWidth", "stroke-width"],
  ["strokeOpacity", "stroke-opacity"], ["fillOpacity", "fill-opacity"],
  ["strokeLinecap", "stroke-linecap"], ["strokeLinejoin", "stroke-linejoin"],
  ["strokeDasharray", "stroke-dasharray"], ["opacity", "opacity"],
  ["fontFamily", "font-family"], ["fontSize", "font-size"],
  ["fontWeight", "font-weight"], ["fontStyle", "font-style"], ["textAnchor", "text-anchor"]
];

const escapeAttr = (value) => String(value)
  .replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escapeText = (value) => String(value)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const tagNameOf = (node) => {
  const raw = String((node && (node.tagName || node.tag)) || "").toLowerCase();
  return CAMEL_TAGS[raw] || raw;
};

const attrNameOf = (name) => {
  const key = String(name).toLowerCase();
  return CAMEL_ATTRS[key] || name;
};

/**
 * svg 元素的固有尺寸：width/height 属性（纯数字，百分比当缺省），
 * 再退回 viewBox 的宽高，都没有时按替换元素默认 300×150。
 */
export function svgIntrinsicOf(attrs = {}) {
  const num = (value) => {
    if (value == null) return null;
    const text = String(value).trim();
    if (!text || text.endsWith("%") || text === "auto") return null;
    const n = Number.parseFloat(text);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  let width = num(attrs.width);
  let height = num(attrs.height);
  const viewBox = attrs.viewBox != null ? attrs.viewBox : attrs.viewbox;
  if (viewBox != null) {
    const parts = String(viewBox).trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && parts.every(Number.isFinite)) {
      if (width == null && parts[2] > 0) width = parts[2];
      if (height == null && parts[3] > 0) height = parts[3];
    }
  }
  return { width: width != null ? width : 300, height: height != null ? height : 150 };
}

/**
 * 把一段 SVG markup 变成可独立解码的文档：注入页面样式、换 currentColor、补 xmlns、
 * width/height 改写成栅格像素（保 viewBox 由浏览器缩放）。
 * styleText 里的 currentColor 一并替换，所以注入必须在换色之前。
 */
// <svg 开标签边界：标签名后的 \b 保证 <svg 后是非单词字符（空白、> 或 /），不会误中 <svgfoo>；同时跳过引号值里的 >。
const SVG_OPEN_TAG_RE = /<svg\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;

// 完整「属性名 [= 值]」记号：引号内值随整个记号一次消费，不会在引号内二次匹配属性名。
const SVG_ATTR_TOKEN_RE = /([A-Za-z_:][A-Za-z0-9:._-]*)(\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>]+))?/g;

/**
 * 改写根 <svg> 开标签内部的裸 width/height 与 xmlns。
 * 只认完整属性名（token 的 name 精确等于 width/height/xmlns，忽略大小写）：
 *  - stroke-width 等带连字符前缀的属性名绝不会被当成 width；
 *  - data-note="width=9" 这类引号属性值里的字符串也不会被误改；
 *  - 有裸属性时原位替换其值（保持原有属性顺序），没有时在根开标签末尾补属性；
 *  - 自闭合 <svg .../> 保持自闭合，且只处理根开标签、不动子图形的 width/height。
 */
function rewriteSvgRootOpenTag(whole, w, h) {
  let body = whole.slice(4, -1); // 去掉 "<svg" 与末尾 ">"
  let selfClose = false;
  if (/\/\s*$/.test(body)) {
    selfClose = true;
    body = body.replace(/\/\s*$/, "");
  }
  let hasXmlns = false;
  let widthDone = false;
  let heightDone = false;
  const edits = [];
  SVG_ATTR_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = SVG_ATTR_TOKEN_RE.exec(body)) !== null) {
    const lower = m[1].toLowerCase();
    const start = m.index;
    const end = start + m[0].length;
    if (lower === "xmlns") {
      hasXmlns = true;
    } else if (lower === "width" && !widthDone) {
      widthDone = true;
      edits.push({ start, end, text: 'width="' + w + '"' });
    } else if (lower === "height" && !heightDone) {
      heightDone = true;
      edits.push({ start, end, text: 'height="' + h + '"' });
    }
  }
  // 倒序拼接原位替换，前面的下标不受后续长度变化影响
  for (let i = edits.length - 1; i >= 0; i -= 1) {
    const e = edits[i];
    body = body.slice(0, e.start) + e.text + body.slice(e.end);
  }
  if (!hasXmlns) body += ' xmlns="http://www.w3.org/2000/svg"';
  if (!widthDone) body += ' width="' + w + '"';
  if (!heightDone) body += ' height="' + h + '"';
  return "<svg" + body + (selfClose ? "/" : "") + ">";
}

export function prepareSvgMarkup(markup, { width, height, color, styleText } = {}) {
  let out = String(markup || "").trim();
  if (!out) return "";
  if (styleText) {
    const css = String(styleText).replace(/</g, "");
    if (css) out = out.replace(SVG_OPEN_TAG_RE, (whole) => whole + "<style>" + css + "</style>");
  }
  const ink = color && !/^currentcolor$/i.test(String(color).trim()) ? String(color) : "#000";
  out = out.replace(/currentcolor/gi, ink);
  const w = Math.max(1, Math.round(Number(width) || 0) || 300);
  const h = Math.max(1, Math.round(Number(height) || 0) || 150);
  out = out.replace(SVG_OPEN_TAG_RE, (whole) => rewriteSvgRootOpenTag(whole, w, h));
  return out;
}

/**
 * 判定出图（render-golden）用：把 runtime 表采集的 svg outerHTML 变成独立 SVG 文档，
 * 按布局框 × rasterScale 生成位图尺寸（同生产 scene 的 2× 栅格口径，保 viewBox 缩放）。
 */
export function svgRasterMarkup(markup, style = {}, box = [0, 0, 0, 0], rasterScale = 2) {
  const scale = Number(rasterScale) > 0 ? Number(rasterScale) : 2;
  const width = Math.max(1, Math.min(2048, Math.round((Number(box && box[2]) || 0) * scale) || 1));
  const height = Math.max(1, Math.min(2048, Math.round((Number(box && box[3]) || 0) * scale) || 1));
  const doc = prepareSvgMarkup(markup, {
    width,
    height,
    color: style && style.color
  });
  return doc ? { markup: doc, width, height } : null;
}

// PRESENTATION 中除 opacity（组透明度，不继承）外均为可继承的 SVG 表现属性。
const INHERITABLE_PRESENTATION = new Set(
  PRESENTATION.map(([, attr]) => attr).filter((attr) => attr !== "opacity")
);

const parseInlineStyle = (text) => {
  const map = new Map();
  if (text == null) return map;
  for (const decl of String(text).split(";")) {
    const idx = decl.indexOf(":");
    if (idx < 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const value = decl.slice(idx + 1).trim().replace(/\s*!important\s*$/i, "").trim();
    if (prop && value) map.set(prop, value);
  }
  return map;
};

const findAttrKey = (attrs, attr) => {
  if (attrs.has(attr)) return attr;
  const lower = attr.toLowerCase();
  for (const key of attrs.keys()) if (key.toLowerCase() === lower) return key;
  return null;
};

const serializeNode = (node, styleOf, isRoot, inherited = Object.create(null)) => {
  if (!node) return "";
  const tag = tagNameOf(node);
  if (!tag || tag === "#text") {
    const text = node && node.nodeType === 3
      ? String(node.textContent != null ? node.textContent : node.text || "")
      : String((node && node.text) || "");
    return text ? escapeText(text) : "";
  }
  const attrs = new Map();
  for (const [key, value] of Object.entries(node.attrs || {})) {
    if (key === "svg" || value == null) continue;
    attrs.set(attrNameOf(key), String(value));
  }
  const styleKey = findAttrKey(attrs, "style");
  const inlineStyle = parseInlineStyle(styleKey != null ? attrs.get(styleKey) : null);
  let computed = null;
  if (!isRoot && typeof styleOf === "function") {
    try { computed = styleOf(node); } catch { computed = null; }
  }
  for (const [key, attr] of PRESENTATION) {
    // 节点自身表现属性优先，不被 computed 或继承回退覆盖（保留既有契约）。
    if (findAttrKey(attrs, attr) != null) continue;
    // 节点内联 style 已声明该 CSS 属性时，style 属性原样输出且优先级高于表现属性，无需重复注入。
    if (inlineStyle.has(attr)) continue;
    if (!isRoot) {
      const value = computed ? computed[key] : null;
      if (value != null && value !== "") {
        // computed 非空：页面 CSS 明确作用于该子图形（覆盖从父级继承的表现值）。
        attrs.set(attr, String(value));
        continue;
      }
      // computed 读回空串/null（兼容层对 SVG 表现属性存在空串读回）：
      // 回退保留从祖先表现属性/内联 style 传下来的有效继承值；opacity 不继承故不在 inherited 中。
      const fallback = inherited[attr];
      if (INHERITABLE_PRESENTATION.has(attr) && fallback != null && fallback !== "") {
        attrs.set(attr, String(fallback));
      }
    }
  }
  // 传给子树的继承上下文：祖先继承值 → 本节点最终表现属性/内联 style（内联 style 优先级最高，不含 opacity）。
  const nextInherited = Object.create(null);
  for (const attr of INHERITABLE_PRESENTATION) {
    if (inherited[attr] != null && inherited[attr] !== "") nextInherited[attr] = inherited[attr];
  }
  for (const [, attr] of PRESENTATION) {
    if (!INHERITABLE_PRESENTATION.has(attr)) continue;
    const inlineVal = inlineStyle.get(attr);
    if (inlineVal != null && inlineVal !== "") {
      nextInherited[attr] = inlineVal;
      continue;
    }
    const k = findAttrKey(attrs, attr);
    if (k != null) {
      const v = attrs.get(k);
      if (v != null && v !== "") nextInherited[attr] = String(v);
    }
  }
  const attrText = [...attrs.entries()].map(([k, v]) => " " + k + '="' + escapeAttr(v) + '"').join("");
  const kids = (node.children && node.children.length ? node.children : null)
    || (node._children && node._children.length ? node._children : null)
    || node.childNodes || [];
  const inner = [...kids].map((kid) => serializeNode(kid, styleOf, false, nextInherited)).join("")
    || escapeText(node.textContent && node.children && node.children.length === 0 ? "" : "");
  return inner
    ? "<" + tag + attrText + ">" + inner + "</" + tag + ">"
    : "<" + tag + attrText + "/>";
};

/**
 * 一个 svg 节点 → 独立文档字符串。
 * @param {object} node svg 元素（UINode 或带 attrs 的兼容层节点）
 * @param {object} rootStyle 元素计算样式（取 color 替换 currentColor）
 * @param {(node) => object} [styleOf] 子树节点的计算样式（运行时子树的表现属性）
 * @param {{width:number, height:number, styleText?:string}} size 栅格像素与要注入的页面样式
 */
export function svgMarkupOf(node, rootStyle = {}, styleOf = null, size = {}) {
  if (!node) return "";
  const color = rootStyle && rootStyle.color ? String(rootStyle.color) : "#000";
  let markup = "";
  const raw = node.attrs && typeof node.attrs.svg === "string" ? node.attrs.svg : "";
  if (raw) {
    markup = raw;
  } else {
    markup = serializeNode(node, styleOf, true);
  }
  return prepareSvgMarkup(markup, { width: size.width, height: size.height, color, styleText: size.styleText });
}

// 编译规则里值得注进独立 SVG 文档的表现属性（style 键 → CSS 属性名）。
const PRESENTATION_CSS = {
  fill: "fill", stroke: "stroke", strokeWidth: "stroke-width",
  strokeOpacity: "stroke-opacity", fillOpacity: "fill-opacity",
  strokeLinecap: "stroke-linecap", strokeLinejoin: "stroke-linejoin",
  strokeDasharray: "stroke-dasharray", strokeDashoffset: "stroke-dashoffset",
  fillRule: "fill-rule", clipRule: "clip-rule", opacity: "opacity"
};

/**
 * 编译规则 → 注入独立 SVG 文档的 <style> 文本。
 * 只收简单选择器（类/id/标签/标签+类，无组合器与伪类）；独立文档里没有页面祖先，
 * 带组合器的规则在里面本来就不匹配。输出按规则顺序，浏览器按 specificity+顺序级联。
 */
export function svgStyleTextOf(rules = []) {
  const parts = [];
  for (const rule of rules || []) {
    const selector = String((rule && rule.selector) || "").trim();
    if (!selector || /[\s>+~:\[\],]/.test(selector)) continue;
    const style = rule.style || {};
    const decls = [];
    for (const [key, css] of Object.entries(PRESENTATION_CSS)) {
      const value = style[key];
      if (value == null || value === "") continue;
      decls.push(css + ":" + String(value).replace(/</g, ""));
    }
    if (decls.length) parts.push(selector + "{" + decls.join(";") + "}");
  }
  return parts.join("");
}

// ---------------------------------------------------------------------------
// 内联 SVG 子元素的几何盒（判定/布局回填用）
//
// Chrome 里 <svg> 是替换元素，内部 path/rect 等图形元素仍有 getBoundingClientRect
// （几何包围盒经 viewBox 变换到 CSS 像素）。版式请求把 <svg> 整棵当叶子发送，子元素
// 不进内核；这里在盒子落定后按 SVG 几何属性回填它们的 layout，供判定表逐节点对照。
// 支持 path/rect/circle/ellipse/line/polyline/polygon；cubic/quadratic 取精确极值，
// 弧线暂按端点近似，暂不处理 transform 属性（当前全站仅直线 path/rect 需要）。
// ---------------------------------------------------------------------------
const SVG_CHILD_GEOMETRY = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);

const svgAttrOf = (node, name) => {
  const attrs = (node && node.attrs) || {};
  if (attrs[name] != null) return attrs[name];
  const lower = String(name).toLowerCase();
  for (const key of Object.keys(attrs)) {
    if (key.toLowerCase() === lower) return attrs[key];
  }
  return undefined;
};

const svgNumOf = (node, name, fallback = 0) => {
  const raw = svgAttrOf(node, name);
  if (raw == null || raw === "") return fallback;
  const value = Number.parseFloat(String(raw));
  return Number.isFinite(value) ? value : fallback;
};

function parseSvgViewBox(raw) {
  if (raw == null) return null;
  const parts = String(raw).trim().split(/[\s,]+/).map(Number);
  if (parts.length !== 4 || !parts.every(Number.isFinite) || !(parts[2] > 0) || !(parts[3] > 0)) return null;
  return { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
}

function svgViewBoxTransform(vb, box, preserveRaw) {
  const tokens = String(preserveRaw == null ? "xMidYMid meet" : preserveRaw).trim().split(/\s+/).filter(Boolean);
  let align = tokens[0] || "xMidYMid";
  let mode = (tokens[1] || "meet").toLowerCase();
  if (align.toLowerCase() === "defer") { align = tokens[1] || "xMidYMid"; mode = (tokens[2] || "meet").toLowerCase(); }
  if (/^none$/i.test(align)) {
    const sx = box.w / vb.w;
    const sy = box.h / vb.h;
    return { sx, sy, tx: box.x - vb.x * sx, ty: box.y - vb.y * sy };
  }
  const scale = mode === "slice" ? Math.max(box.w / vb.w, box.h / vb.h) : Math.min(box.w / vb.w, box.h / vb.h);
  const extraX = box.w - vb.w * scale;
  const extraY = box.h - vb.h * scale;
  const ax = /xMin/i.test(align) ? 0 : (/xMax/i.test(align) ? 1 : 0.5);
  const ay = /YMin/i.test(align) ? 0 : (/YMax/i.test(align) ? 1 : 0.5);
  return {
    sx: scale, sy: scale,
    tx: box.x + extraX * ax - vb.x * scale,
    ty: box.y + extraY * ay - vb.y * scale
  };
}

function svgPathBox(d) {
  const tokens = String(d || "").match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
  if (!tokens || !tokens.length) return null;
  let idx = 0;
  let cmd = "";
  let cx = 0, cy = 0, sx = 0, sy = 0;
  let prevCmd = "";
  let cubicCpx = null, cubicCpy = null, quadCpx = null, quadCpy = null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const add = (px, py) => {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  };
  const next = () => {
    const tok = tokens[idx++];
    return tok == null || /^[a-zA-Z]$/.test(tok) ? NaN : Number(tok);
  };
  const cubicAt = (p0, p1, p2, p3, t) => {
    const u = 1 - t;
    return u * u * u * p0 + 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t * p3;
  };
  const quadAt = (p0, p1, p2, t) => {
    const u = 1 - t;
    return u * u * p0 + 2 * u * t * p1 + t * t * p2;
  };
  const addCubic = (x0, y0, x1, y1, x2, y2, x3, y3) => {
    add(x3, y3);
    const roots = (p0, p1, p2, p3) => {
      const a = -p0 + 3 * p1 - 3 * p2 + p3;
      const b = 3 * (p0 - 2 * p1 + p2);
      const c = 3 * (p1 - p0);
      const A = 3 * a, B = 2 * b, C = c;
      if (Math.abs(A) < 1e-9) return Math.abs(B) > 1e-9 ? [-C / B] : [];
      const disc = B * B - 4 * A * C;
      if (disc < 0) return [];
      const sq = Math.sqrt(disc);
      return [(-B + sq) / (2 * A), (-B - sq) / (2 * A)];
    };
    for (const t of roots(x0, x1, x2, x3)) {
      if (t > 0 && t < 1) add(cubicAt(x0, x1, x2, x3, t), cubicAt(y0, y1, y2, y3, t));
    }
    for (const t of roots(y0, y1, y2, y3)) {
      if (t > 0 && t < 1) add(cubicAt(x0, x1, x2, x3, t), cubicAt(y0, y1, y2, y3, t));
    }
  };
  const addQuad = (x0, y0, x1, y1, x2, y2) => {
    add(x2, y2);
    const axisExtrema = (p0, p1, p2) => {
      const den = p0 - 2 * p1 + p2;
      if (Math.abs(den) < 1e-9) return;
      const t = (p0 - p1) / den;
      if (t > 0 && t < 1) add(quadAt(x0, x1, x2, t), quadAt(y0, y1, y2, t));
    };
    axisExtrema(x0, x1, x2);
    axisExtrema(y0, y1, y2);
  };
  while (idx < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[idx])) cmd = tokens[idx++];
    if (!cmd) break;
    const up = cmd.toUpperCase();
    const rel = cmd !== up;
    if (up === "Z") { cx = sx; cy = sy; prevCmd = "Z"; cubicCpx = cubicCpy = quadCpx = quadCpy = null; cmd = ""; continue; }
    const ox = rel ? cx : 0;
    const oy = rel ? cy : 0;
    if (up === "M") {
      const nx = next() + ox, ny = next() + oy;
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) break;
      cx = sx = nx; cy = sy = ny; add(cx, cy);
      prevCmd = "M"; cubicCpx = cubicCpy = quadCpx = quadCpy = null;
      cmd = rel ? "l" : "L";
      continue;
    }
    if (up === "L") {
      const nx = next() + ox, ny = next() + oy;
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) break;
      cx = nx; cy = ny; add(cx, cy); prevCmd = "L"; cubicCpx = cubicCpy = quadCpx = quadCpy = null; continue;
    }
    if (up === "H") {
      const nx = next() + ox;
      if (!Number.isFinite(nx)) break;
      cx = nx; add(cx, cy); prevCmd = "H"; cubicCpx = cubicCpy = quadCpx = quadCpy = null; continue;
    }
    if (up === "V") {
      const ny = next() + oy;
      if (!Number.isFinite(ny)) break;
      cy = ny; add(cx, cy); prevCmd = "V"; cubicCpx = cubicCpy = quadCpx = quadCpy = null; continue;
    }
    if (up === "C" || up === "S") {
      let x1, y1, x2, y2, nx, ny;
      if (up === "C") {
        x1 = next(); y1 = next(); x2 = next(); y2 = next(); nx = next(); ny = next();
        if (![x1, y1, x2, y2, nx, ny].every(Number.isFinite)) break;
        if (rel) { x1 += cx; y1 += cy; x2 += cx; y2 += cy; nx += cx; ny += cy; }
      } else {
        x2 = next(); y2 = next(); nx = next(); ny = next();
        if (![x2, y2, nx, ny].every(Number.isFinite)) break;
        if (rel) { x2 += cx; y2 += cy; nx += cx; ny += cy; }
        const smooth = (prevCmd === "C" || prevCmd === "S") && cubicCpx != null;
        x1 = smooth ? 2 * cx - cubicCpx : cx;
        y1 = smooth ? 2 * cy - cubicCpy : cy;
      }
      addCubic(cx, cy, x1, y1, x2, y2, nx, ny);
      cubicCpx = x2; cubicCpy = y2; quadCpx = quadCpy = null; cx = nx; cy = ny; prevCmd = up; continue;
    }
    if (up === "Q" || up === "T") {
      let x1, y1, nx, ny;
      if (up === "Q") {
        x1 = next(); y1 = next(); nx = next(); ny = next();
        if (![x1, y1, nx, ny].every(Number.isFinite)) break;
        if (rel) { x1 += cx; y1 += cy; nx += cx; ny += cy; }
      } else {
        nx = next(); ny = next();
        if (![nx, ny].every(Number.isFinite)) break;
        if (rel) { nx += cx; ny += cy; }
        const smooth = (prevCmd === "Q" || prevCmd === "T") && quadCpx != null;
        x1 = smooth ? 2 * cx - quadCpx : cx;
        y1 = smooth ? 2 * cy - quadCpy : cy;
      }
      addQuad(cx, cy, x1, y1, nx, ny);
      quadCpx = x1; quadCpy = y1; cubicCpx = cubicCpy = null; cx = nx; cy = ny; prevCmd = up; continue;
    }
    if (up === "A") {
      const rx = next(), ry = next(), rot = next(), large = next(), sweep = next(), nx = next(), ny = next();
      if (![rx, ry, rot, large, sweep, nx, ny].every(Number.isFinite)) break;
      const tx = nx + ox, ty = ny + oy;
      add(tx, ty); cx = tx; cy = ty; prevCmd = "A"; cubicCpx = cubicCpy = quadCpx = quadCpy = null; continue;
    }
    break;
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  return [minX, minY, maxX - minX, maxY - minY];
}

function svgShapeBox(tag, node) {
  if (tag === "rect") {
    const w = svgNumOf(node, "width"), h = svgNumOf(node, "height");
    if (!(w > 0) || !(h > 0)) return null;
    return [svgNumOf(node, "x"), svgNumOf(node, "y"), w, h];
  }
  if (tag === "circle") {
    const r = svgNumOf(node, "r");
    if (!(r > 0)) return null;
    const cx = svgNumOf(node, "cx"), cy = svgNumOf(node, "cy");
    return [cx - r, cy - r, r * 2, r * 2];
  }
  if (tag === "ellipse") {
    const rx = svgNumOf(node, "rx"), ry = svgNumOf(node, "ry");
    if (!(rx > 0) || !(ry > 0)) return null;
    const cx = svgNumOf(node, "cx"), cy = svgNumOf(node, "cy");
    return [cx - rx, cy - ry, rx * 2, ry * 2];
  }
  if (tag === "line") {
    const x1 = svgNumOf(node, "x1"), y1 = svgNumOf(node, "y1"), x2 = svgNumOf(node, "x2"), y2 = svgNumOf(node, "y2");
    return [Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)];
  }
  if (tag === "polyline" || tag === "polygon") {
    const nums = (String(svgAttrOf(node, "points") || "").match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) || []).map(Number);
    if (nums.length < 2) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i + 1 < nums.length; i += 2) {
      x0 = Math.min(x0, nums[i]); x1 = Math.max(x1, nums[i]);
      y0 = Math.min(y0, nums[i + 1]); y1 = Math.max(y1, nums[i + 1]);
    }
    return [x0, y0, x1 - x0, y1 - y0];
  }
  if (tag === "path") return svgPathBox(svgAttrOf(node, "d"));
  return null;
}

/**
 * 给已落定的 <svg> 子图形元素回填 layout/contentLayout（经 viewBox/preserveAspectRatio
 * 映射到 CSS 像素）。只处理支持的几何标签；未知标签/无 viewBox 时保持原样。
 */
export function layoutSvgChildBoxes(svg, box) {
  if (!svg || !box || !(box.w > 0) || !(box.h > 0)) return;
  const kidsOf = (node) => (node && (node._children || node.children || node.childNodes)) || [];
  if (!kidsOf(svg).length) return;
  const vb = parseSvgViewBox(svgAttrOf(svg, "viewBox"));
  if (!vb) return;
  const content = svg.contentLayout && svg.contentLayout.w > 0 && svg.contentLayout.h > 0 ? svg.contentLayout : box;
  const tf = svgViewBoxTransform(vb, content, svgAttrOf(svg, "preserveAspectRatio"));
  const visit = (node) => {
    if (!node || (node.nodeType != null && node.nodeType !== 1)) return;
    const tag = String(node.tagName || node.tag || "").toLowerCase();
    if (tag === "g") {
      for (const kid of kidsOf(node)) visit(kid);
      return;
    }
    if (!SVG_CHILD_GEOMETRY.has(tag)) return;
    const bbox = svgShapeBox(tag, node);
    if (!bbox) return;
    const x = tf.tx + bbox[0] * tf.sx;
    const y = tf.ty + bbox[1] * tf.sy;
    const w = bbox[2] * tf.sx;
    const h = bbox[3] * tf.sy;
    node.layout = { x, y, w, h };
    node.contentLayout = { x, y, w, h };
    if (!Array.isArray(node.lines)) node.lines = [];
  };
  for (const kid of kidsOf(svg)) visit(kid);
}

export default svgMarkupOf;
