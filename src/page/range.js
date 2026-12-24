/**
 * input[type=range] 的可视投影。
 *
 * 布局内核只排 input 外盒；轨道/滑块来自 ::-webkit-slider-runnable-track /
 * ::-webkit-slider-thumb 伪元素。它们没有 UINode 子盒，兼容层的 matches()
 * 也不让含 :: 的选择器命中真实节点，所以绘制端在这里按 compiled 规则解析
 * 伪元素样式，并根据 value/min/max/step 算出轨道与滑块矩形，交给 renderer.draw
 * 跟随 input 自身的外盒变换/裁剪/透明度一起画。
 *
 * 回退开关：__typoraDisableRangePaint=true 时不生成 range 部件（恢复旧绘制）。
 */
import { matches } from "../../compat/src/ui/tree.js";
import { parseColor, parseColorAlpha } from "../background.js";
import { cssStyleOf } from "./css.js";

const TRACK_PSEUDO = "::-webkit-slider-runnable-track";
const THUMB_PSEUDO = "::-webkit-slider-thumb";
const RANGE_RULE_CACHE = new WeakMap();

function isElement(node) {
  return !!(node && (node.nodeType === undefined || node.nodeType === 1));
}

export function isRangeInput(node) {
  if (!isElement(node)) return false;
  const tag = String(node.tagName || node.tag || "").toLowerCase();
  if (tag !== "input") return false;
  const attrs = node.attrs || {};
  let raw = attrs.type;
  if (raw == null && typeof node.getAttribute === "function") raw = node.getAttribute("type");
  if (raw == null) raw = node.type;
  return String(raw == null ? "" : raw).trim().toLowerCase() === "range";
}

function clampNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function parseStep(raw) {
  const text = String(raw == null ? "" : raw).trim().toLowerCase();
  if (text === "any") return "any";
  const number = Number(text);
  return Number.isFinite(number) && number > 0 ? number : 1;
}

/** Clamp + step-quantize a range value like Chrome does for input[type=range]. */
export function normalizeRangeValue(rawValue, rawMin, rawMax, rawStep) {
  let min = clampNumber(rawMin, 0);
  let max = clampNumber(rawMax, 100);
  if (max < min) { const swap = min; min = max; max = swap; }
  const step = parseStep(rawStep);
  const fallback = min + (max - min) / 2;
  let value = rawValue == null || String(rawValue).trim() === ""
    ? fallback
    : clampNumber(rawValue, fallback);
  if (value < min) value = min;
  else if (value > max) value = max;
  if (step !== "any") {
    const steps = Math.round((value - min) / step);
    let snapped = min + steps * step;
    if (snapped > max + 1e-9) snapped -= step;
    if (snapped < min - 1e-9) snapped = min;
    if (Number.isFinite(snapped)) snapped = Number(snapped.toPrecision(12));
    value = Math.min(max, Math.max(min, snapped));
  }
  const span = max - min;
  const ratio = span > 0 ? Math.min(1, Math.max(0, (value - min) / span)) : 0;
  return { value, min, max, step, ratio };
}

function propertyValue(node, prop, attr) {
  const attrs = node && node.attrs ? node.attrs : null;
  if (node && Object.prototype.hasOwnProperty.call(node, prop) && node[prop] != null) return node[prop];
  if (attrs && attrs[attr] != null) return attrs[attr];
  if (attrs && attr !== prop && attrs[prop] != null) return attrs[prop];
  if (node && typeof node.getAttribute === "function") {
    const value = node.getAttribute(attr);
    if (value != null) return value;
  }
  return undefined;
}

export function rangeStateOf(node) {
  return normalizeRangeValue(
    propertyValue(node, "value", "value"),
    propertyValue(node, "min", "min"),
    propertyValue(node, "max", "max"),
    propertyValue(node, "step", "step")
  );
}

const VAR_RE = /var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/g;

function lookupVar(vars, name, depth) {
  if (!vars || !Object.prototype.hasOwnProperty.call(vars, name)) return null;
  const raw = vars[name];
  if (raw == null) return null;
  const text = String(raw);
  return depth < 8 ? substituteVars(text, vars, depth + 1) : text;
}

function substituteVars(value, vars, depth = 0) {
  if (typeof value !== "string" || !value.includes("var(")) return value;
  let text = value;
  for (let pass = 0; pass < 6 && text.includes("var("); pass += 1) {
    let changed = false;
    text = text.replace(VAR_RE, (whole, name, fallback) => {
      const resolved = lookupVar(vars, name, depth);
      if (resolved != null) { changed = true; return resolved; }
      if (fallback != null) { changed = true; return fallback.trim(); }
      return whole;
    });
    if (!changed) break;
  }
  return text;
}

function convertLengths(value, context) {
  if (typeof value !== "string" || !/[\d.](?:rem|em|vw|vh|vmin|vmax)\b/i.test(value)) return value;
  return value.replace(/(-?(?:\d+\.?\d*|\.\d+))(rem|em|vw|vh|vmin|vmax)\b/gi, (_whole, digits, unit) => {
    const number = Number(digits);
    if (!Number.isFinite(number)) return _whole;
    let px;
    switch (String(unit).toLowerCase()) {
      case "rem": px = number * context.rootFontSize; break;
      case "em": px = number * context.fontSize; break;
      case "vw": px = (number * context.viewportWidth) / 100; break;
      case "vh": px = (number * context.viewportHeight) / 100; break;
      case "vmin": px = (number * Math.min(context.viewportWidth, context.viewportHeight)) / 100; break;
      default: px = (number * Math.max(context.viewportWidth, context.viewportHeight)) / 100; break;
    }
    const rounded = Math.round(px * 10000) / 10000;
    return rounded + "px";
  });
}

function resolveDeclaration(key, value, vars, context) {
  if (typeof value === "string") {
    const substituted = substituteVars(value, vars);
    return convertLengths(substituted, context);
  }
  if (Array.isArray(value)) return value.map((entry) => resolveDeclaration(key, entry, vars, context));
  if (value && typeof value === "object") {
    const out = {};
    for (const [innerKey, innerValue] of Object.entries(value)) {
      out[innerKey] = resolveDeclaration(key, innerValue, vars, context);
    }
    return out;
  }
  return value;
}

function compareSpecificity(a, b) {
  const left = Array.isArray(a) ? a : [0, 0, 0];
  const right = Array.isArray(b) ? b : [0, 0, 0];
  for (let index = 0; index < 3; index += 1) {
    const delta = (Number(left[index]) || 0) - (Number(right[index]) || 0);
    if (delta) return delta;
  }
  return 0;
}

function compareRuleCascade(a, b) {
  const important = (a.important ? 1 : 0) - (b.important ? 1 : 0);
  if (important) return important;
  const spec = compareSpecificity(a.specificity, b.specificity);
  if (spec) return spec;
  return (Number(a.order) || 0) - (Number(b.order) || 0);
}

function sliderRulesOf(compiled) {
  if (!compiled || !Array.isArray(compiled.rules)) return null;
  let entry = RANGE_RULE_CACHE.get(compiled);
  if (entry) return entry;
  const track = [];
  const thumb = [];
  for (const rule of compiled.rules) {
    if (!rule || typeof rule.selector !== "string" || !rule.style) continue;
    const selector = rule.selector.trim();
    const index = selector.lastIndexOf("::");
    if (index < 0) continue;
    const pseudo = selector.slice(index).trim().toLowerCase();
    let bucket = null;
    if (pseudo === TRACK_PSEUDO) bucket = track;
    else if (pseudo === THUMB_PSEUDO) bucket = thumb;
    if (!bucket) continue;
    const base = selector.slice(0, index).trim();
    if (!base) continue;
    bucket.push({ rule, base });
  }
  entry = { track, thumb };
  RANGE_RULE_CACHE.set(compiled, entry);
  return entry;
}

function mergePseudoStyle(node, entries, vars, context) {
  const matched = [];
  for (const entry of entries) {
    if (!entry || !entry.base) continue;
    try {
      if (!matches(node, entry.base)) continue;
    } catch { continue; }
    matched.push(entry.rule);
  }
  if (!matched.length) return null;
  matched.sort(compareRuleCascade);
  const merged = {};
  for (const rule of matched) {
    for (const [key, value] of Object.entries(rule.style || {})) {
      merged[key] = resolveDeclaration(key, value, vars, context);
    }
  }
  return merged;
}

function cssStyleFromRaw(raw, baseStyle) {
  const input = { ...raw };
  if (input.color == null) input.color = baseStyle && baseStyle.color ? baseStyle.color : "#000";
  return cssStyleOf(input);
}

function pxOf(value, reference, fallback) {
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  const text = String(value == null ? "" : value).trim();
  if (!text || text === "auto" || text === "none") return fallback;
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(px|%)$/.exec(text);
  if (match) {
    const number = Number(match[1]);
    return Number.isFinite(number) ? (match[2] === "%" ? (number / 100) * reference : number) : fallback;
  }
  const number = Number.parseFloat(text);
  return Number.isFinite(number) ? number : fallback;
}

function visualKey(node, state, style, geometry, context) {
  const attrs = node && node.attrs ? node.attrs : {};
  const g = (geometry || []).map((value) => Math.round(Number(value || 0) * 1000) / 1000).join(",");
  return [
    state.value, state.min, state.max, state.step, node && node._focused ? 1 : 0,
    attrs.disabled ? 1 : 0, context.rootFontSize, context.fontSize,
    context.viewportWidth, context.viewportHeight,
    style && style.direction ? style.direction : "", g
  ].join("|");
}

/** Cheap per-frame change detector; does not merge pseudo rules or build styles. */
export function rangeStateKey(node, geometry, style, context = {}) {
  if (globalThis.__typoraDisableRangePaint === true) return "none";
  if (!isRangeInput(node) || !geometry) return "none";
  const w = Number(geometry[2]) || 0;
  const h = Number(geometry[3]) || 0;
  if (!(w > 0) || !(h > 0)) return "none";
  const rootFontSize = Number(context.rootFontSize) > 0 ? Number(context.rootFontSize) : 16;
  const fontSize = Number.parseFloat(String(style && style.fontSize)) > 0
    ? Number.parseFloat(String(style.fontSize))
    : rootFontSize;
  return visualKey(node, rangeStateOf(node), style, geometry, {
    rootFontSize,
    fontSize,
    viewportWidth: Number(context.viewportWidth) || 0,
    viewportHeight: Number(context.viewportHeight) || 0
  });
}

/**
 * Resolve range track/thumb styles and rects in input layout coordinates.
 * @returns {null | { track: {rect:number[], style:object}, thumb: {rect:number[], style:object}, key:string }}
 */
export function rangeVisualFor(node, geometry, style, context = {}) {
  if (globalThis.__typoraDisableRangePaint === true) return null;
  if (!isRangeInput(node) || !geometry) return null;
  const x = Number(geometry[0]) || 0;
  const y = Number(geometry[1]) || 0;
  const w = Number(geometry[2]) || 0;
  const h = Number(geometry[3]) || 0;
  if (!(w > 0) || !(h > 0)) return null;
  const compiled = context.compiled || null;
  const rootFontSize = Number(context.rootFontSize) > 0 ? Number(context.rootFontSize) : 16;
  const fontSize = Number.parseFloat(String(style && style.fontSize)) > 0
    ? Number.parseFloat(String(style.fontSize))
    : rootFontSize;
  const viewportWidth = Number(context.viewportWidth) || 0;
  const viewportHeight = Number(context.viewportHeight) || 0;
  const lengthContext = { rootFontSize, fontSize, viewportWidth, viewportHeight };
  const vars = {
    ...(compiled && compiled.variables ? compiled.variables : {}),
    ...(compiled && compiled.dynamicVariables ? compiled.dynamicVariables : {}),
    ...(node && node._computed && node._computed._vars ? node._computed._vars : {})
  };
  const slider = sliderRulesOf(compiled);
  // 无作者伪元素规则时对齐 Chrome UA 默认：轨道不可见，拇指 15×15 #0075ff。
  const rawTrack = mergePseudoStyle(node, slider ? slider.track : [], vars, lengthContext)
    || { height: "4px", background: "transparent", borderRadius: "0" };
  const rawThumb = mergePseudoStyle(node, slider ? slider.thumb : [], vars, lengthContext)
    || { width: "15px", height: "15px", background: "#0075ff", borderRadius: "50%" };
  const trackStyle = cssStyleFromRaw(rawTrack, style);
  const thumbStyle = cssStyleFromRaw(rawThumb, style);
  const state = rangeStateOf(node);

  const trackHeight = Math.max(0, pxOf(trackStyle.height, h, Math.min(4, h)));
  const trackTop = y + (h - trackHeight) / 2;
  const thumbWidth = Math.max(0, pxOf(thumbStyle.width, w, Math.min(14, w)));
  const thumbHeight = Math.max(0, pxOf(thumbStyle.height, h, Math.min(14, h)));
  const declaredMarginTop = rawThumb && rawThumb.marginTop != null && String(rawThumb.marginTop).trim() !== "";
  const marginTop = declaredMarginTop ? pxOf(thumbStyle.marginTop, h, 0) : (trackHeight - thumbHeight) / 2;
  const travel = Math.max(0, w - thumbWidth);
  let thumbX = x + travel * state.ratio;
  if (String(style && style.direction || "").trim().toLowerCase() === "rtl") {
    thumbX = x + w - thumbWidth - travel * state.ratio;
  }
  const thumbTop = trackTop + marginTop;
  const key = visualKey(node, state, style, geometry, { ...context, rootFontSize, fontSize, viewportWidth, viewportHeight });
  return {
    track: { rect: [x, trackTop, w, trackHeight], style: trackStyle },
    thumb: { rect: [thumbX, thumbTop, thumbWidth, thumbHeight], style: thumbStyle },
    key
  };
}

const DEFAULT_ACCENT_RGB = "rgb(0, 117, 255)";
const NATIVE_TRACK_REST_RGB = "rgb(239, 239, 239)";
// Chrome 实测 UA range 轨道内芯色：浅轨 #efefef（rgb(239,239,239)）与深轨 #3b3b3b（rgb(59,59,59)）。
const DARK_TRACK_REST_RGB = "rgb(59, 59, 59)";
// Chrome color-scheme:dark 且 accent-color:auto 实测滑块/进度色 rgb(153,200,255)。
const DARK_AUTO_ACCENT_RGB = "rgb(153, 200, 255)";
// Chrome 非 auto accent 的轨道明暗阈值（sRGB 相对亮度）：实测浅色 scheme 在 #8a8a8a(L≈0.25415)→239
// 与 #8c8c8c(L≈0.26225)→59 之间翻转，深色 scheme 在 #848484(L≈0.23074)→239 与 #868686(L≈0.23840)→59
// 之间翻转；取两个翻转区间中点作通用阈值，与具体游戏或游戏色值无关。
const TRACK_LUM_THRESHOLD_LIGHT = 0.2582;
const TRACK_LUM_THRESHOLD_DARK = 0.23457;
const AUTHOR_CONTROL_PAINT_KEYS = [
  "background", "backgroundColor", "backgroundImage",
  "border", "borderWidth", "borderStyle", "borderColor",
  "borderTopWidth", "borderTopStyle", "borderTopColor", "boxShadow"
];

export function isCheckboxInput(node) {
  if (!isElement(node)) return false;
  const tag = String(node.tagName || node.tag || "").toLowerCase();
  if (tag !== "input") return false;
  const attrs = node.attrs || {};
  let raw = attrs.type;
  if (raw == null && typeof node.getAttribute === "function") raw = node.getAttribute("type");
  if (raw == null && typeof node.type === "string") raw = node.type;
  return String(raw == null ? "" : raw).trim().toLowerCase() === "checkbox";
}

function nativeInputKindOf(node, context = {}) {
  const tag = String((node && (node.tagName || node.tag)) || (context.inputType ? "input" : "")).toLowerCase();
  if (tag !== "input") return null;
  let raw = context.inputType;
  if (raw == null) raw = node && node.attrs ? node.attrs.type : null;
  if (raw == null && node) raw = node.type;
  if (raw == null && node && typeof node.getAttribute === "function") raw = node.getAttribute("type");
  const type = String(raw == null ? "text" : raw).trim().toLowerCase();
  return type === "range" || type === "checkbox" || type === "radio" ? type : null;
}

function nativeAppearanceOf(style, context = {}) {
  const raw = context.appearance != null
    ? context.appearance
    : (style && (style.appearance ?? style.webkitAppearance ?? style.WebkitAppearance));
  return raw == null ? null : String(raw).trim().toLowerCase();
}

function normalizedAccentRgb(style, context = {}) {
  const raw = context.accentColor != null ? context.accentColor : (style && style.accentColor);
  const text = String(raw == null ? "" : raw).trim().toLowerCase();
  if (!text || text === "auto" || text === "none" || text === "initial" || text === "inherit" || text === "unset" || text === "normal") {
    return DEFAULT_ACCENT_RGB;
  }
  const rgb = parseColor(text);
  return "rgb(" + Math.round(rgb[0] * 255) + ", " + Math.round(rgb[1] * 255) + ", " + Math.round(rgb[2] * 255) + ")";
}

const AUTO_ACCENT_TOKENS = new Set(["", "auto", "none", "initial", "inherit", "unset", "revert", "normal"]);
const NON_COLOR_WORDS = new Set(["auto", "normal", "none", "inherit", "initial", "unset", "revert", "thin", "medium", "thick", "currentcolor"]);

function inlineDeclMap(text) {
  const map = new Map();
  if (text == null) return map;
  for (const part of String(text).split(";")) {
    const idx = part.indexOf(":");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim().toLowerCase();
    const v = part.slice(idx + 1).trim().replace(/\s*!important\s*$/i, "").trim();
    if (k && v) map.set(k, v);
  }
  return map;
}

function nodeInlineStyleText(node) {
  if (!node) return "";
  const attrs = node.attrs || null;
  if (attrs && attrs.style != null) return String(attrs.style);
  if (typeof node.getAttribute === "function") {
    const s = node.getAttribute("style");
    if (s != null) return String(s);
  }
  return "";
}

function rangeInlineAccessor(node) {
  const map = inlineDeclMap(nodeInlineStyleText(node));
  const styleObj = node && node.style;
  return (prop, camelProp) => {
    if (styleObj && typeof styleObj.getPropertyValue === "function") {
      try {
        const v = styleObj.getPropertyValue(prop);
        if (v != null && String(v).trim() !== "") return String(v).trim();
      } catch { /* 非 DOM CSSStyleDeclaration 时继续 */ }
    }
    if (styleObj && camelProp && styleObj[camelProp] != null && String(styleObj[camelProp]).trim() !== "") {
      return String(styleObj[camelProp]).trim();
    }
    return map.has(prop) ? map.get(prop) : null;
  };
}

// 只把合法 CSS 颜色交给 parseColorAlpha（parseColorAlpha 对 "auto" 等非颜色字会兜底成不透明黑）。
function solidColorAlpha(value, currentColor) {
  const text = String(value == null ? "" : value).trim().toLowerCase();
  if (!text || text === "transparent") return null;
  if (NON_COLOR_WORDS.has(text)) return null;
  const isFn = /^(?:rgb|rgba|hsl|hsla|color)\s*\(/.test(text);
  const isHex = text[0] === "#" && /^#[0-9a-f]{3,8}$/.test(text);
  const isNamed = /^[a-z]{3,20}$/.test(text);
  if (!isFn && !isHex && !isNamed) return null;
  const out = parseColorAlpha(text, currentColor || "");
  if (!Array.isArray(out) || out.length !== 4 || out.some((n) => !Number.isFinite(n))) return null;
  return out[3] > 0 ? out : null;
}

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function relLuminance01(r, g, b) {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function colorSchemeMode(value) {
  if (value == null || String(value).trim() === "") return null;
  const text = String(value).trim().toLowerCase();
  if (text === "normal" || text === "light" || text.startsWith("light ")) return "light";
  if (text === "dark" || text.startsWith("dark ")) return "dark";
  return null;
}

function nodeBgLayer(node, styleArg, isSelf) {
  const comp = node && (node._computed || node.computedStyle) ? (node._computed || node.computedStyle) : null;
  const currentColor = (isSelf && styleArg && styleArg.color) || (comp && comp.color) || (styleArg && styleArg.color) || "";
  const candidates = [];
  if (isSelf && styleArg) {
    candidates.push(styleArg.backgroundColor, styleArg.background);
  }
  if (comp) {
    // UINode 的 _computed.background 常是 { color, layers } 对象而 backgroundColor 留 "transparent"。
    candidates.push(comp.backgroundColor, comp.background);
  }
  if (comp && comp.background && typeof comp.background === "object" && comp.background.color != null) {
    candidates.unshift(comp.background.color);
  }
  for (const cand of candidates) {
    if (cand == null || typeof cand === "object") continue;
    const rgba = solidColorAlpha(cand, currentColor);
    if (rgba) return rgba;
  }
  const inline = inlineDeclMap(nodeInlineStyleText(node));
  for (const prop of ["background-color", "background"]) {
    if (!inline.has(prop)) continue;
    const rgba = solidColorAlpha(inline.get(prop), currentColor);
    if (rgba) return rgba;
  }
  return null;
}

// 沿祖先链把半透明实色背景从外层（接近根）向内层叠到默认白底画布上，得到输入控件周围的有效表面色。
function effectiveSurfaceRgb(node, style) {
  const layers = [];
  const first = nodeBgLayer(node, style, true);
  if (first) layers.push(first);
  let cur = node ? node.parentElement || null : null;
  let guard = 0;
  while (cur && guard++ < 24) {
    if (cur.nodeType != null && cur.nodeType !== 1) break;
    const layer = nodeBgLayer(cur, null, false);
    if (layer) layers.push(layer);
    cur = cur.parentElement || null;
  }
  let r = 1, g = 1, b = 1;
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const [lr, lg, lb, a] = layers[i];
    r = r * (1 - a) + lr * a;
    g = g * (1 - a) + lg * a;
    b = b * (1 - a) + lb * a;
  }
  return [r, g, b];
}

/**
 * 原生 range 的 UA 配色（accent 与未填充轨道底色）纯解析。
 * 优先级与来源：
 *  - accent：context.accentColor（采样端给 Chrome 真值）> style.accentColor > 内联 style accent-color（含 var() 解析）。
 *    accent 为已知非 auto 色时，按 Chrome 实测亮度阈值选深轨 rgb(59,59,59) 或浅轨 rgb(239,239,239)；
 *    accent 为已知 auto 时，按已知 color-scheme（dark 深轨、其余浅轨 rgb(239,239,239)，未给 color-scheme 按默认 normal）。
 *  - color-scheme：context.colorScheme > style.colorScheme > 内联 style color-scheme（含显式 normal=light）。
 *  - 生产编译器 IGNORED 丢弃 accent-color 导致 accent 不可读时：优先信显式 color-scheme；两者皆不可读再用稳妥的
 *    「祖先合成深色表面（相对亮度<0.18）且浅文字」判定深轨，且此时不改动进度/滑块色（保持默认蓝，accent 青色属另案 P2）。
 */
function nativeRangeSkinOf(node, style = {}, context = {}) {
  const readInline = rangeInlineAccessor(node);
  const rawVars = {
    ...((context.compiled && context.compiled.variables) || {}),
    ...((context.compiled && context.compiled.dynamicVariables) || {}),
    ...((node && node._computed && node._computed._vars) || {})
  };

  let accentRaw = context.accentColor != null ? context.accentColor : (style && style.accentColor);
  if (accentRaw == null || String(accentRaw).trim() === "") accentRaw = readInline("accent-color", "accentColor");
  const hasKnownAccent = accentRaw != null && String(accentRaw).trim() !== "";
  const accentText = hasKnownAccent ? substituteVars(String(accentRaw).trim(), rawVars, 0).trim() : "";
  const isAutoAccent = !hasKnownAccent || AUTO_ACCENT_TOKENS.has(accentText.toLowerCase());

  let schemeRaw = context.colorScheme != null ? context.colorScheme : (style && style.colorScheme);
  if (schemeRaw == null || String(schemeRaw).trim() === "") schemeRaw = readInline("color-scheme", "colorScheme");
  const scheme = colorSchemeMode(schemeRaw);

  let accent = normalizedAccentRgb(style, context);
  if (!isAutoAccent) {
    const rgb = parseColor(accentText, (style && style.color) || "");
    accent = "rgb(" + Math.round(rgb[0] * 255) + ", " + Math.round(rgb[1] * 255) + ", " + Math.round(rgb[2] * 255) + ")";
  } else if (scheme === "dark" && context.accentColor == null && (style == null || style.accentColor == null)) {
    accent = DARK_AUTO_ACCENT_RGB;
  } else if (hasKnownAccent && scheme === "dark") {
    // accent 显式为 auto 且 color-scheme 明确为 dark：Chrome dark auto 滑块色也是 rgb(153,200,255)。
    accent = DARK_AUTO_ACCENT_RGB;
  }

  let inactiveTrack = NATIVE_TRACK_REST_RGB;
  if (hasKnownAccent) {
    if (isAutoAccent) {
      inactiveTrack = scheme === "dark" ? DARK_TRACK_REST_RGB : NATIVE_TRACK_REST_RGB;
    } else {
      const rgb = parseColor(accent, style && style.color || "");
      const lum = relLuminance01(rgb[0], rgb[1], rgb[2]);
      const threshold = scheme === "dark" ? TRACK_LUM_THRESHOLD_DARK : TRACK_LUM_THRESHOLD_LIGHT;
      inactiveTrack = lum >= threshold ? DARK_TRACK_REST_RGB : NATIVE_TRACK_REST_RGB;
    }
  } else if (scheme === "dark" || scheme === "light") {
    inactiveTrack = scheme === "dark" ? DARK_TRACK_REST_RGB : NATIVE_TRACK_REST_RGB;
  } else {
    const [r, g, b] = effectiveSurfaceRgb(node, style);
    const bgLum = relLuminance01(r, g, b);
    const fgRgb = parseColor((style && style.color) || (node && node._computed && node._computed.color) || "#000000", "#000000");
    const fgLum = relLuminance01(fgRgb[0], fgRgb[1], fgRgb[2]);
    if (bgLum < 0.18 && fgLum > bgLum) inactiveTrack = DARK_TRACK_REST_RGB;
  }
  return { accent, inactiveTrack };
}

function checkboxCheckedOf(node, context = {}) {
  if (typeof context.checked === "boolean") return context.checked;
  const attrs = node && node.attrs;
  if (attrs && attrs.checked != null) return attrs.checked !== "false";
  if (node && typeof node.checked === "boolean") return node.checked;
  return false;
}

function nativeDisabledOf(node, context = {}) {
  if (typeof context.disabled === "boolean") return context.disabled;
  const attrs = node && node.attrs;
  if (attrs && attrs.disabled != null) return true;
  return Boolean(node && node.disabled);
}

function nativeRangeStateOf(node, context = {}) {
  if (context.value != null || context.min != null || context.max != null || context.step != null) {
    const fallback = normalizeRangeValue(propertyValue(node, "value", "value"), propertyValue(node, "min", "min"), propertyValue(node, "max", "max"), propertyValue(node, "step", "step"));
    return normalizeRangeValue(
      context.value != null ? context.value : fallback.value,
      context.min != null ? context.min : fallback.min,
      context.max != null ? context.max : fallback.max,
      context.step != null ? context.step : fallback.step
    );
  }
  return rangeStateOf(node || {});
}

function hasAuthorSliderPseudo(node, context = {}) {
  const compiled = context.compiled || null;
  const slider = sliderRulesOf(compiled);
  if (!slider) return false;
  for (const bucket of [slider.track, slider.thumb]) {
    for (const entry of bucket) {
      if (!entry || !entry.base) continue;
      try {
        if (matches(node, entry.base)) return true;
      } catch { /* 选择器无法匹配时按未命中处理 */ }
    }
  }
  return false;
}

function hasCustomControlRadius(value) {
  if (value == null) return false;
  const text = String(value).trim().toLowerCase();
  return Boolean(text) && text !== "0" && text !== "0px";
}

function hasAuthorBaseControlRules(node, kind, style, context = {}) {
  const compiled = context.compiled || null;
  const rules = compiled && Array.isArray(compiled.rules) ? compiled.rules : null;
  if (rules) {
    for (const rule of rules) {
      if (!rule || typeof rule.selector !== "string" || !rule.style) continue;
      const selector = rule.selector.trim();
      if (!selector || selector.includes("::")) continue;
      const hit = AUTHOR_CONTROL_PAINT_KEYS.some((key) => rule.style[key] != null && String(rule.style[key]).trim() !== "")
        || (kind === "radio" && (hasCustomControlRadius(rule.style.borderRadius) || hasCustomControlRadius(rule.style.borderTopLeftRadius)));
      if (!hit) continue;
      try {
        if (matches(node, selector)) return true;
      } catch { /* 忽略不支持的选择器 */ }
    }
  }
  // 计算样式层面的自定义背景/边框兜底（无 compiled 规则上下文时也守住 appearance:none 自定义盒）。
  const bg = String((style && style.backgroundColor) || "").trim().toLowerCase();
  const opaqueBg = bg && bg !== "transparent" && bg !== "rgba(0, 0, 0, 0)";
  const borderW = Number.parseFloat(String((style && style.borderTopWidth) || "0")) || 0;
  const borderStyled = borderW > 0 && String((style && style.borderTopStyle) || "none") !== "none";
  if (kind === "checkbox") return Boolean(opaqueBg || borderStyled);
  if (kind === "radio") {
    const customRadius = hasCustomControlRadius(style && style.borderRadius) || hasCustomControlRadius(style && style.borderTopLeftRadius);
    return Boolean(opaqueBg || borderStyled || customRadius);
  }
  const bgImage = String((style && style.backgroundImage) || "").trim();
  // Chrome 原生 range 的 UA 计算背景是白色 rgb(255,255,255)，不能把 UA 白底误判成作者自定义。
  const uaWhite = bg === "rgb(255, 255, 255)" || bg === "rgba(255, 255, 255, 1)";
  return Boolean((opaqueBg && !uaWhite) || borderStyled || (bgImage && bgImage !== "none"));
}

/**
 * 原生 range / checkbox 默认外观守卫：appearance:none 或作者自定义背景/边框/轨道伪规则时不启用。
 * context.authorCustomized 若由调用方（如采样端按真实 CSSOM element.matches）显式给出则直接采信。
 */
export function isNativeControlAppearance(node, style = {}, context = {}) {
  if (globalThis.__typoraDisableNativeControlPaint === true) return false;
  const kind = nativeInputKindOf(node, context);
  if (!kind) return false;
  if (kind === "range" && (context.disableRange === true || globalThis.__typoraDisableRangePaint === true)) return false;
  if (nativeAppearanceOf(style, context) === "none") return false;
  if (typeof context.authorCustomized === "boolean") return !context.authorCustomized;
  if (kind === "range" && hasAuthorSliderPseudo(node, context)) return false;
  if (hasAuthorBaseControlRules(node, kind, style, context)) return false;
  return true;
}

function nativeStateKeyOf(kind, node, geometry, style, context) {
  const g = (geometry || []).map((v) => Math.round(Number(v || 0) * 1000) / 1000).join(",");
  const accent = normalizedAccentRgb(style, context);
  const direction = String((style && style.direction) || "ltr").trim().toLowerCase();
  const disabled = nativeDisabledOf(node, context) ? 1 : 0;
  if (kind === "checkbox") {
    return ["native-cb", checkboxCheckedOf(node, context) ? 1 : 0, disabled, accent, direction, g].join("|");
  }
  if (kind === "radio") {
    return ["native-rd", checkboxCheckedOf(node, context) ? 1 : 0, disabled, accent, direction, g].join("|");
  }
  const st = nativeRangeStateOf(node, context);
  const skin = nativeRangeSkinOf(node, style, context);
  return ["native-rg", st.value, st.min, st.max, st.step, disabled, skin.accent, skin.inactiveTrack, direction, g].join("|");
}

/** 原生控件状态键（供 scene 的 rangeWatch 每帧廉价比对；勾选/数值/几何/强调色变化都会改变它）。 */
export function nativeControlStateKey(node, geometry, style = {}, context = {}) {
  if (globalThis.__typoraDisableNativeControlPaint === true) return "none";
  const kind = nativeInputKindOf(node, context);
  if (!kind || !geometry) return "none";
  const w = Number(geometry[2]) || 0;
  const h = Number(geometry[3]) || 0;
  if (!(w > 0) || !(h > 0)) return "none";
  return nativeStateKeyOf(kind, node, geometry, style, context);
}

function barPartRaw(rect, bg, radiusPx) {
  return {
    rect,
    style: {
      width: rect[2] + "px",
      height: rect[3] + "px",
      backgroundColor: bg,
      borderRadius: radiusPx + "px",
      borderWidth: "0px",
      borderStyle: "none"
    }
  };
}

function makeCheckStroke(x1, y1, x2, y2, thickness, baseStyle) {
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy) + thickness * 0.4;
  const angle = Math.atan2(dy, dx);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const raw = barPartRaw([cx - len / 2, cy - thickness / 2, len, thickness], "#ffffff", thickness / 2).style;
  return {
    rect: [cx - len / 2, cy - thickness / 2, len, thickness],
    style: cssStyleFromRaw(raw, baseStyle),
    matrix: [cos, sin, -sin, cos, 0, 0],
    origin: [cx, cy]
  };
}

/**
 * 原生 range / checkbox 外观纯函数：生产 scene.js 与采样 emit 共用。
 * 返回 { kind, key, stylePatch, parts } 或 null（非原生或作者已自定义）。
 * parts 的 rect 为外盒所在坐标系（页面坐标），matrix 为绕 origin 的局部 2D 旋转矩阵。
 */
export function nativeControlVisualFor(node, geometry, style = {}, context = {}) {
  if (!isNativeControlAppearance(node, style, context) || !geometry) return null;
  const x = Number(geometry[0]) || 0;
  const y = Number(geometry[1]) || 0;
  const w = Number(geometry[2]) || 0;
  const h = Number(geometry[3]) || 0;
  if (!(w > 0) || !(h > 0)) return null;
  const kind = nativeInputKindOf(node, context);
  const key = nativeStateKeyOf(kind, node, geometry, style, context);
  const stylePatch = {
    backgroundColor: "rgba(0, 0, 0, 0)",
    backgroundImage: "none",
    borderTopWidth: "0px",
    borderRightWidth: "0px",
    borderBottomWidth: "0px",
    borderLeftWidth: "0px",
    borderTopStyle: "none",
    borderRightStyle: "none",
    borderBottomStyle: "none",
    borderLeftStyle: "none"
  };

  if (kind === "range") {
    const st = nativeRangeStateOf(node, context);
    const disabled = nativeDisabledOf(node, context);
    const skin = nativeRangeSkinOf(node, style, context);
    const accent = disabled ? "rgb(150, 150, 150)" : skin.accent;
    const inactiveTrack = disabled ? "rgb(210, 210, 210)" : skin.inactiveTrack;
    const rtl = String((style && style.direction) || "").trim().toLowerCase() === "rtl";

    // 与 Chrome 原生 range 对齐：轨道约 6.5px 高居中于 16px 外盒，左蓝右浅灰硬停点，滑块 15×15 圆。
    const trackHeight = Math.min(6.5, h);
    const trackTop = y + (h - trackHeight) / 2;
    const trackX = x + 1;
    const trackW = Math.max(1, w - 2.5);
    const thumbSize = Math.max(4, Math.min(15, h));
    const thumbX = rtl
      ? x + w - thumbSize - (w - thumbSize) * st.ratio
      : x + (w - thumbSize) * st.ratio;
    const thumbTop = y + (h - thumbSize) / 2;
    const thumbCenterX = thumbX + thumbSize / 2;
    const fillPx = Math.max(0, Math.min(trackW, rtl ? (trackX + trackW - thumbCenterX) : (thumbCenterX - trackX)));
    const deg = rtl ? "270" : "90";
    const grad = "linear-gradient(" + deg + "deg, " + accent + " 0px, " + accent + " " + fillPx.toFixed(3) + "px, "
      + inactiveTrack + " " + fillPx.toFixed(3) + "px, " + inactiveTrack + " " + trackW.toFixed(3) + "px)";

    const trackRaw = {
      height: trackHeight + "px",
      backgroundColor: inactiveTrack,
      backgroundImage: grad,
      borderRadius: (trackHeight / 2) + "px",
      borderWidth: "0px",
      borderStyle: "none"
    };
    const thumbRaw = {
      width: thumbSize + "px",
      height: thumbSize + "px",
      backgroundColor: accent,
      borderRadius: "50%",
      borderWidth: "0px",
      borderStyle: "none"
    };
    return {
      kind: "range",
      key,
      stylePatch,
      parts: [
        { rect: [trackX, trackTop, trackW, trackHeight], style: cssStyleFromRaw(trackRaw, style) },
        { rect: [thumbX, thumbTop, thumbSize, thumbSize], style: cssStyleFromRaw(thumbRaw, style) }
      ]
    };
  }

  if (kind === "radio") {
    const checked = checkboxCheckedOf(node, context);
    const disabled = nativeDisabledOf(node, context);
    const accent = disabled ? "rgb(150, 150, 150)" : normalizedAccentRgb(style, context);
    // Chrome 20×20 实测：未选中是 1px 中性灰外环 rgb(118,118,118) + 纯白内芯（非 accent 蓝环）；
    // 选中是 1px accent 外环 + 白环 + 直径 0.6*min(w,h) 的内圆点（20×20 时内点 12px，inset 4px）。
    const ringWidth = Math.min(1, Math.min(w, h) / 2);
    const disc = (inset, bg) => ({
      rect: [x + inset, y + inset, w - 2 * inset, h - 2 * inset],
      style: cssStyleFromRaw({ backgroundColor: bg, borderRadius: "50%", borderWidth: "0px", borderStyle: "none" }, style)
    });
    const parts = checked
      ? [disc(0, accent), disc(ringWidth, "#ffffff"), disc(Math.min(w, h) * 0.2, accent)]
      : [disc(0, disabled ? "rgb(150, 150, 150)" : "rgb(118, 118, 118)"), disc(ringWidth, "#ffffff")];
    return { kind: "radio", key, stylePatch, parts };
  }

  // checkbox：整盒圆角底 + checked 时两段白色旋转笔画组成勾（读当前 checked）。
  const checked = checkboxCheckedOf(node, context);
  const disabled = nativeDisabledOf(node, context);
  const radius = Math.max(1.5, Math.min(w, h) * 0.19);
  const accent = disabled ? "rgb(150, 150, 150)" : normalizedAccentRgb(style, context);
  const boxRaw = checked
    ? { backgroundColor: accent, borderRadius: radius + "px", borderWidth: "0px", borderStyle: "none" }
    : { backgroundColor: disabled ? "rgb(235, 235, 235)" : "#ffffff", borderRadius: radius + "px", borderWidth: "1px", borderStyle: "solid", borderColor: disabled ? "#999999" : "#767676" };
  const boxPart = { rect: [x, y, w, h], style: cssStyleFromRaw(boxRaw, style) };
  const parts = [boxPart];
  if (checked) {
    const sx = w / 13;
    const sy = h / 13;
    const thickness = Math.max(1.2, 1.75 * sx);
    // 锚点按 Chrome 13×13 默认复选框白勾实测像素标定，随外盒尺寸等比缩放。
    const ax = x + 3.05 * sx, ay = y + 6.25 * sy;
    const vx = x + 5.05 * sx, vy = y + 8.45 * sy;
    const bx = x + 9.45 * sx, by = y + 3.35 * sy;
    parts.push(makeCheckStroke(ax, ay, vx, vy, thickness, style));
    parts.push(makeCheckStroke(vx, vy, bx, by, thickness, style));
  }
  return { kind: "checkbox", key, stylePatch, parts };
}

/**
 * 把 part 的局部变换（绕 part.origin 的 matrix）与宿主外盒变换合成成 renderer.draw 可用的 { matrix, origin }。
 * 宿主变换同样按 origin + M*(p - origin) 解释（与 renderer.js shader applyTransform 一致）。
 */
export function nativePartTransform(itemTransform, part) {
  const itemM = (itemTransform && itemTransform.matrix) || [1, 0, 0, 1, 0, 0];
  const itemO = (itemTransform && itemTransform.origin) || [0, 0];
  if (!part || !part.matrix) return { matrix: itemM, origin: itemO };
  const mp = part.matrix;
  const op = part.origin || [0, 0];
  const ox = Number(op[0]) || 0, oy = Number(op[1]) || 0;
  const io0 = Number(itemO[0]) || 0, io1 = Number(itemO[1]) || 0;
  const itx = Number(itemM[4]) || 0, ity = Number(itemM[5]) || 0;
  const ltx = Number(mp[4]) || 0, lty = Number(mp[5]) || 0;
  const m0 = itemM[0] * mp[0] + itemM[2] * mp[1];
  const m1 = itemM[1] * mp[0] + itemM[3] * mp[1];
  const m2 = itemM[0] * mp[2] + itemM[2] * mp[3];
  const m3 = itemM[1] * mp[2] + itemM[3] * mp[3];
  // 宿主仿射映射 F(q) = itemO + M_item*(q - itemO) + t_item，局部 L(p) = op + M_p*(p - op) + t_local。
  // 复合后在 op 处的像为 F(op + t_local)，再折成 renderer 的 origin=[0,0]、matrix=[m0,m1,m2,m3,tx,ty] 形式。
  const lox = ox + ltx, loy = oy + lty;
  const fox = io0 + itemM[0] * (lox - io0) + itemM[2] * (loy - io1) + itx;
  const foy = io1 + itemM[1] * (lox - io0) + itemM[3] * (loy - io1) + ity;
  const tx = fox - (m0 * ox + m2 * oy);
  const ty = foy - (m1 * ox + m3 * oy);
  return { matrix: [m0, m1, m2, m3, tx, ty], origin: [0, 0] };
}

/**
 * 作者是否已自定义原生控件外观（供采样 emit 端把真实 element.matches 作为 matchSelector 传入）。
 * 纯规则/内联样式判定，不读 DOM 全局；与 isNativeControlAppearance 的内部兜底规则同一口径。
 */
export function nativeControlAuthorCustomized(rules, matchSelector, inputType, inlineStyle) {
  if (inlineStyle && (inlineStyle.background || inlineStyle.backgroundColor || inlineStyle.border || inlineStyle.borderWidth || inlineStyle.borderColor || inlineStyle.boxShadow)) return true;
  if (inputType === "radio" && inlineStyle && (hasCustomControlRadius(inlineStyle.borderRadius) || hasCustomControlRadius(inlineStyle.borderTopLeftRadius))) return true;
  for (const rule of rules || []) {
    const selector = String(rule && rule.selector || "").trim();
    if (!selector || !rule.style) continue;
    const pseudoMatch = /^(.*?)::(?:-webkit-slider-runnable-track|-webkit-slider-thumb)$/i.exec(selector);
    if (selector.includes("::") && !(inputType === "range" && pseudoMatch)) continue;
    const guardSel = pseudoMatch ? pseudoMatch[1].trim() : selector;
    if (!guardSel) continue;
    let matched = false;
    try { matched = !!matchSelector(guardSel); } catch { matched = false; }
    if (!matched) continue;
    if (pseudoMatch || AUTHOR_CONTROL_PAINT_KEYS.some((key) => rule.style[key] != null && String(rule.style[key]).trim() !== "") || (inputType === "radio" && (hasCustomControlRadius(rule.style.borderRadius) || hasCustomControlRadius(rule.style.borderTopLeftRadius)))) return true;
  }
  return false;
}

export default { isRangeInput, normalizeRangeValue, rangeStateOf, rangeVisualFor, isCheckboxInput, isNativeControlAppearance, nativeControlVisualFor, nativeControlStateKey, nativePartTransform, nativeControlAuthorCustomized };
