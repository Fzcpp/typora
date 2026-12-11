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
export function prepareSvgMarkup(markup, { width, height, color, styleText } = {}) {
  let out = String(markup || "").trim();
  if (!out) return "";
  if (styleText) {
    const css = String(styleText).replace(/</g, "");
    if (css) out = out.replace(/<svg\b[^>]*>/i, (whole) => whole + "<style>" + css + "</style>");
  }
  const ink = color && !/^currentcolor$/i.test(String(color).trim()) ? String(color) : "#000";
  out = out.replace(/currentcolor/gi, ink);
  const w = Math.max(1, Math.round(Number(width) || 0) || 300);
  const h = Math.max(1, Math.round(Number(height) || 0) || 150);
  out = out.replace(/<svg\b([^>]*)>/i, (whole, attrs) => {
    let a = attrs;
    if (!/\bxmlns\s*=/.test(a)) a += ' xmlns="http://www.w3.org/2000/svg"';
    a = /\bwidth\s*=/.test(a)
      ? a.replace(/\bwidth\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/, 'width="' + w + '"')
      : a + ' width="' + w + '"';
    a = /\bheight\s*=/.test(a)
      ? a.replace(/\bheight\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/, 'height="' + h + '"')
      : a + ' height="' + h + '"';
    return "<svg" + a + ">";
  });
  return out;
}

const serializeNode = (node, styleOf, isRoot) => {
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
  if (!isRoot && typeof styleOf === "function") {
    let computed = null;
    try { computed = styleOf(node); } catch { computed = null; }
    if (computed) {
      for (const [key, attr] of PRESENTATION) {
        if (attrs.has(attr)) continue;
        const value = computed[key];
        if (value == null || value === "") continue;
        attrs.set(attr, String(value));
      }
    }
  }
  const attrText = [...attrs.entries()].map(([k, v]) => " " + k + '="' + escapeAttr(v) + '"').join("");
  const kids = (node.children && node.children.length ? node.children : node.childNodes) || [];
  const inner = [...kids].map((kid) => serializeNode(kid, styleOf, false)).join("")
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

export default svgMarkupOf;
