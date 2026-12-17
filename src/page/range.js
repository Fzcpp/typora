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

export default { isRangeInput, normalizeRangeValue, rangeStateOf, rangeVisualFor };
