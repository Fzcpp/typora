/**
 * Reference LayoutBackend: dependency-free flex, block and grid layout plus
 * intrinsic sizing.
 *
 * Supported surface (kept explicit because this backend is the semantic
 * baseline every other backend is diffed against):
 *
 * - display: block (default), flex, grid; block stacks children vertically,
 *   flex keeps the previous row/column behaviour, grid reads real templates;
 * - flexWrap: nowrap | wrap | wrap-reverse, align-content, align-self;
 * - grid-template-columns/rows: repeat(), minmax(), fr, auto, fixed lengths;
 *   grid-row/grid-column spans and auto placement; place-items/justify-items;
 * - padding/margin/inset shorthands (1-4 values, percentages, auto);
 * - width/height/min/max with intrinsic content sizing when a size is auto;
 * - text measurement through src/ui/text.js (font, line-height, wrapping);
 * - aspect-ratio, absolute positioning inside the nearest positioned ancestor;
 * - overflow: hidden | clip sets node._clip for the painter.
 *
 * Length values may arrive as numbers, percentages ("12.5%"), px strings or
 * min()/max()/clamp()/calc() expressions: the CSS compiler keeps the raw text
 * for values it cannot reduce, and layout is the last place that can resolve
 * them against a containing block.
 *
 * Not modelled: flexShrink, inline flow, row-reverse, block margin collapsing,
 * text overflows/ellipsis and grid line names.
 */

import { fontString, lineHeightOf, measureTextCached, wrapLines } from '../ui/text.js';
import { declaresProperty, defaultDisplay, layoutStyleOf } from '../ui/tree.js';

const EDGE_ORDER = ['top', 'right', 'bottom', 'left'];
const POSITIONED = new Set(['relative', 'absolute', 'fixed', 'sticky']);
// transform 非 none 的元素为 fixed 后代建立包含块（CSS Transforms L1）。
function hasTransformContainingBlock(style) {
  const raw = style && style.transform;
  if (raw == null) return false;
  if (typeof raw === 'string') {
    const text = raw.trim().toLowerCase();
    return !!text && text !== 'none';
  }
  return Boolean(raw);
}
const EMPTY_SIZE = Object.freeze({ width: 0, minWidth: 0, height: 0 });
const TEXT_INHERIT = [
  'fontStyle', 'fontWeight', 'fontSize', 'fontFamily', 'lineHeight',
  'letterSpacing', 'whiteSpace', 'textTransform', 'textAlign', 'direction'
];

/* ------------------------------------------------------------------ */
/* Lengths                                                             */
/* ------------------------------------------------------------------ */

function splitArguments(source) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < source.length; index++) {
    const char = source[index];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (char === ',' && depth === 0) {
      parts.push(source.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(source.slice(start));
  return parts.map((part) => part.trim()).filter((part) => part !== '');
}

/**
 * Viewport and root-font context for unit resolution. Percentages resolve
 * against the containing block (the reference argument); rem/em/vw/vh need
 * this context, which layoutTree sets from the viewport before computing.
 */
const LENGTH_CONTEXT = { vw: 0, vh: 0, rem: 16, em: 16 };

export function setLengthContext(context = {}) {
  if (context.vw != null) LENGTH_CONTEXT.vw = Number(context.vw) || 0;
  if (context.vh != null) LENGTH_CONTEXT.vh = Number(context.vh) || 0;
  if (context.rem != null) LENGTH_CONTEXT.rem = Number(context.rem) || 16;
  LENGTH_CONTEXT.em = context.em != null ? Number(context.em) || LENGTH_CONTEXT.rem : LENGTH_CONTEXT.rem;
}

/** Convert one length token (px by default) to CSS pixels; NaN when unknown. */
function unitLength(token) {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em|vw|vh|vmin|vmax)?$/i.exec(String(token).trim());
  if (!match) return NaN;
  const value = parseFloat(match[1]);
  switch ((match[2] || 'px').toLowerCase()) {
    case 'px': return value;
    case 'rem': return value * LENGTH_CONTEXT.rem;
    case 'em': return value * LENGTH_CONTEXT.em;
    case 'vw': return (value * LENGTH_CONTEXT.vw) / 100;
    case 'vh': return (value * LENGTH_CONTEXT.vh) / 100;
    case 'vmin': return (value * Math.min(LENGTH_CONTEXT.vw, LENGTH_CONTEXT.vh)) / 100;
    case 'vmax': return (value * Math.max(LENGTH_CONTEXT.vw, LENGTH_CONTEXT.vh)) / 100;
    default: return NaN;
  }
}

function resolveCalc(expression, reference) {
  const source = String(expression).trim();
  let index = 0;
  const skip = () => {
    while (index < source.length && /\s/.test(source[index])) index++;
  };
  const parseFactor = () => {
    skip();
    if (source[index] === '(') {
      index++;
      const value = parseSum();
      skip();
      if (source[index] === ')') index++;
      return value;
    }
    const match = /^[+-]?(?:\d*\.?\d+)(?:px|%|em|rem|vw|vh|vmin|vmax)?/.exec(source.slice(index));
    if (!match) return NaN;
    index += match[0].length;
    const token = match[0];
    if (token.endsWith('%')) return (reference * parseFloat(token)) / 100;
    return unitLength(token);
  };
  const parseProduct = () => {
    let value = parseFactor();
    for (;;) {
      skip();
      const operator = source[index];
      if (operator !== '*' && operator !== '/') return value;
      index++;
      const next = parseFactor();
      value = operator === '*' ? value * next : value / next;
    }
  };
  const parseSum = () => {
    let value = parseProduct();
    for (;;) {
      skip();
      const operator = source[index];
      if (operator !== '+' && operator !== '-') return value;
      index++;
      const next = parseProduct();
      value = operator === '+' ? value + next : value - next;
    }
  };
  const result = parseSum();
  return Number.isFinite(result) ? result : NaN;
}

/** Resolve a CSS length expression against a containing-block size. */
export function resolveLength(value, reference = 0) {
  if (value == null || value === '') return NaN;
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  const source = String(value).trim();
  if (!source || source === 'auto') return NaN;
  const call = /^([a-z-]+)\(([\s\S]*)\)$/i.exec(source);
  if (call) {
    const name = call[1].toLowerCase();
    if (name === 'min' || name === 'max') {
      const values = splitArguments(call[2])
        .map((part) => resolveLength(part, reference))
        .filter((part) => Number.isFinite(part));
      if (!values.length) return NaN;
      return name === 'min' ? Math.min(...values) : Math.max(...values);
    }
    if (name === 'clamp') {
      const [low, preferred, high] = splitArguments(call[2]).map((part) => resolveLength(part, reference));
      if (![low, preferred, high].every((part) => Number.isFinite(part))) return NaN;
      return Math.max(low, Math.min(preferred, high));
    }
    if (name === 'calc') return resolveCalc(call[2], reference);
    // env() has no canvas equivalent (safe areas); var() is expanded by the
    // compiler, so an unresolved one degrades to zero like a missing inset.
    if (name === 'env' || name === 'var') return 0;
    return NaN;
  }
  if (source.endsWith('%')) {
    const percent = parseFloat(source);
    return Number.isFinite(percent) ? (reference * percent) / 100 : NaN;
  }
  return unitLength(source);
}

/** Resolve a CSS length (number px, "12.5%", "10px", clamp(...)) to CSS pixels. */
export function num(value, parentSize = 0, fallback = 0) {
  const resolved = resolveLength(value, parentSize);
  return Number.isFinite(resolved) ? resolved : fallback;
}

function expandSlots(values) {
  const [first, second = first, third = first, fourth = second] = values;
  return [first, second, third, fourth];
}

/**
 * Normalise a box shorthand into CSS order tokens: [top, right, bottom, left].
 * Accepts 1-4 values (number / "10%" / "10px" / "auto"), arrays and
 * {top,right,bottom,left} objects. Missing object sides stay null so callers
 * can tell "declared as 0" from "not declared". Returns null when absent.
 */
export function edgeTokens(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return [value, value, value, value];
  if (typeof value === 'string') {
    const parts = value.trim().split(/\s+/).filter((part) => part !== '');
    if (!parts.length) return null;
    return expandSlots(parts);
  }
  if (Array.isArray(value)) {
    const parts = value.filter((part) => part != null && part !== '');
    if (!parts.length) return null;
    return expandSlots(parts);
  }
  if (typeof value === 'object') {
    if (value.top == null && value.right == null && value.bottom == null && value.left == null) return null;
    return [value.top ?? null, value.right ?? null, value.bottom ?? null, value.left ?? null];
  }
  return null;
}

/**
 * Which sides of a box shorthand are declared auto. CSS auto margins absorb
 * the free space of a definite size, so they must survive number coercion.
 */
export function autoSides(style, name) {
  const flags = { top: false, right: false, bottom: false, left: false };
  const tokens = edgeTokens(style[name]);
  if (tokens) {
    for (let index = 0; index < 4; index++) {
      const token = tokens[index];
      flags[EDGE_ORDER[index]] = typeof token === 'string' && token.trim().toLowerCase() === 'auto';
    }
  }
  for (const side of EDGE_ORDER) {
    const value = style[name + side[0].toUpperCase() + side.slice(1)];
    if (value == null || value === '') continue;
    flags[side] = typeof value === 'string' && value.trim().toLowerCase() === 'auto';
  }
  return flags;
}

/** Resolve an aspect ratio declaration (number or "16 / 9"). */
export function aspectOf(style) {
  const raw = style.aspectRatio;
  if (raw == null || raw === '') return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
  const text = String(raw).trim();
  if (text.includes('/')) {
    const [width, height] = text.split('/').map((part) => parseFloat(part));
    return width > 0 && height > 0 ? width / height : 0;
  }
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function lengthOf(value, reference = 0) {
  const resolved = resolveLength(value, reference);
  return Number.isFinite(resolved) ? resolved : null;
}

/**
 * A length against a reference that may be indefinite.
 *
 * Percentage heights resolve against the containing block height and are auto
 * when that height is indefinite (CSS 2.1 10.5); resolving them against the
 * available width turned every `height: 100%` box into a square.
 */
/**
 * Run fn with `em` resolved against the element's own font size.
 *
 * An em length is relative to the font size of the element that declares it,
 * not to the root font size: `margin: 0 .06em` on a 96px title is 5.76px, and
 * treating it as 0.96px shifted every following inline box.
 */
function withElementEm(style, fn) {
  const size = Number(style && style.fontSize);
  if (!Number.isFinite(size) || size <= 0) return fn();
  const previous = LENGTH_CONTEXT.em;
  LENGTH_CONTEXT.em = size;
  try {
    return fn();
  } finally {
    LENGTH_CONTEXT.em = previous;
  }
}

/** A length whose `em` is relative to the element's own font size. */
function styleLength(style, value, reference = 0) {
  return withElementEm(style, () => lengthOf(value, reference));
}

/**
 * CSS box-sizing. The initial value is content-box: a declared width is the
 * *content* width, and padding plus border grow the border box. This engine used
 * to assume border-box everywhere, which rendered
 * `width:120px; padding:10px; border:5px` 30px too narrow.
 */
function boxSizingOf(style) {
  return String((style && style.boxSizing) || '').trim().toLowerCase() === 'border-box'
    ? 'border-box'
    : 'content-box';
}

/** Padding plus border of a box, in both axes. */
function frameOf(style, reference) {
  const padding = boxOf(style, 'padding', reference);
  const border = borderOf(style, reference);
  return {
    width: padding.left + padding.right + border.left + border.right,
    height: padding.top + padding.bottom + border.top + border.bottom
  };
}

/**
 * A declared width/height as a *border-box* size.
 * content-box declarations are grown by the frame; border-box ones are used as-is.
 */
function declaredBorderBox(style, axis, value, reference, frame) {
  const declared = styleLength(style, value, reference);
  if (declared == null) return null;
  if (boxSizingOf(style) === 'border-box') return declared;
  return declared + (axis === 'w' ? frame.width : frame.height);
}

function lengthAgainst(value, reference) {
  if (value == null || value === '') return null;
  if (reference == null && String(value).includes('%')) return null;
  return lengthOf(value, reference ?? 0);
}

/**
 * Intrinsic dimensions of a replaced element (canvas buffer, image, ...).
 * Ordinary boxes have no intrinsic size of their own and return null.
 */
function intrinsicOf(node) {
  const size = node && node.intrinsicSize;
  if (!size || node.nodeType !== 1) return null;
  const width = Number(size.width);
  const height = Number(size.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  return { width, height, ratio: width / height };
}

function boxOf(style, name, reference) {
  return withElementEm(style, () => {
    const tokens = edgeTokens(style[name]);
    const result = { top: 0, right: 0, bottom: 0, left: 0 };
    if (tokens) {
      for (let index = 0; index < EDGE_ORDER.length; index++) {
        result[EDGE_ORDER[index]] = num(tokens[index], reference);
      }
    }
    for (const side of EDGE_ORDER) {
      const value = style[name + side[0].toUpperCase() + side.slice(1)];
      if (value != null && value !== '') result[side] = num(value, reference);
    }
    return result;
  });
}

/**
 * Border widths of a box (top, right, bottom, left). Only the width matters
 * for layout; the colour and style are painter concerns.
 */
function borderOf(style, reference) {
  return withElementEm(style, () => {
    const result = { top: 0, right: 0, bottom: 0, left: 0 };
    const uniform = Number(style.borderWidth);
    const hasUniform = Number.isFinite(uniform) && uniform > 0;
    const sides = { Top: 'top', Right: 'right', Bottom: 'bottom', Left: 'left' };
    for (const [key, side] of Object.entries(sides)) {
      const specific = style['border' + key + 'Width'];
      if (specific != null && specific !== '') result[side] = num(specific, reference);
      else if (hasUniform) result[side] = uniform;
    }
    return result;
  });
}

function edgeLength(value, reference) {
  if (value == null || value === '' || value === 'auto') return null;
  return lengthOf(value, reference);
}

function insetOf(style, referenceWidth, referenceHeight) {
  return withElementEm(style, () => insetOfUnscoped(style, referenceWidth, referenceHeight));
}

function insetOfUnscoped(style, referenceWidth, referenceHeight) {
  const result = { top: null, right: null, bottom: null, left: null };
  const tokens = edgeTokens(style.inset);
  if (tokens) {
    for (let index = 0; index < EDGE_ORDER.length; index++) {
      const side = EDGE_ORDER[index];
      const reference = side === 'top' || side === 'bottom' ? referenceHeight : referenceWidth;
      result[side] = edgeLength(tokens[index], reference);
    }
  }
  for (const side of EDGE_ORDER) {
    const value = style[side];
    if (value == null || value === '') continue;
    const reference = side === 'top' || side === 'bottom' ? referenceHeight : referenceWidth;
    result[side] = edgeLength(value, reference);
  }
  return result;
}

function clampDim(style, axis, value, reference) {
  return withElementEm(style, () => clampDimUnscoped(style, axis, value, reference));
}

function clampDimUnscoped(style, axis, value, reference) {
  const min = lengthAgainst(axis === 'w' ? style.minWidth : style.minHeight, reference) ?? 0;
  const max = lengthAgainst(axis === 'w' ? style.maxWidth : style.maxHeight, reference);
  let size = value;
  if (max != null && size > max) size = max;
  if (size < min) size = min;
  return Math.max(0, size);
}

function resolveSize(style, width, height, referenceWidth, referenceHeight) {
  let w = Math.max(0, width);
  let h = Math.max(0, height);
  const ratio = aspectOf(style);
  if (ratio > 0) {
    if (w <= 0 && h > 0) w = h * ratio;
    else if (h <= 0 && w > 0) h = w / ratio;
  }
  return {
    w: clampDim(style, 'w', w, referenceWidth),
    h: clampDim(style, 'h', h, referenceHeight)
  };
}

/* ------------------------------------------------------------------ */
/* Text measurement                                                    */
/* ------------------------------------------------------------------ */

let scratchContext = null;
let scratchDocument;

function heuristicWidth(text, size) {
  let width = 0;
  for (const char of String(text)) {
    if (/\s/.test(char)) width += size * 0.28;
    else if (/[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(char)) width += size;
    else width += size * 0.55;
  }
  return width;
}

function textContext() {
  const doc = globalThis.document;
  if (scratchContext && scratchDocument === doc) return scratchContext;
  scratchDocument = doc;
  scratchContext = null;
  try {
    const canvas = doc && typeof doc.createElement === 'function' ? doc.createElement('canvas') : null;
    const context = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (context && typeof context.measureText === 'function') {
      scratchContext = context;
      return scratchContext;
    }
  } catch {
    // fall through to the deterministic fallback below
  }
  scratchContext = {
    font: '400 16px sans-serif',
    measureText(value) {
      const size = parseFloat((/(\d+(?:\.\d+)?)px/.exec(String(this.font)) || [])[1] || '') || 16;
      return {
        width: heuristicWidth(value, size),
        fontBoundingBoxAscent: size * 0.8,
        fontBoundingBoxDescent: size * 0.2,
        actualBoundingBoxAscent: size * 0.8,
        actualBoundingBoxDescent: size * 0.2
      };
    }
  };
  return scratchContext;
}

/** Inheritable font state, resolved by walking the parent chain (no cascade). */
export function inheritedTextStyle(node) {
  const style = {};
  let current = node;
  while (current) {
    const source = current.style || {};
    // Runtime-created nodes carry no declarations; their cascade lives on
    // `_computed` and already includes what they inherit.
    const computed = current._computed || null;
    for (const key of TEXT_INHERIT) {
      if (style[key] !== undefined) continue;
      let value = source[key];
      if ((value == null || value === '') && computed) value = computed[key];
      if (value != null && value !== '') style[key] = value;
    }
    current = current.parentElement;
  }
  return style;
}

function minTokenWidth(context, text, style) {
  const tokens = String(text).match(/[A-Za-z0-9]+(?:['_-][A-Za-z0-9]+)*|\s+|./gu) || [];
  let widest = 0;
  for (const token of tokens) {
    if (/^\s+$/.test(token)) continue;
    widest = Math.max(widest, measureTextCached(context, token, style, 0));
  }
  return widest;
}

/** Measure one text run at an optional wrap width. */
function measureRun(text, style, maxWidth = 0) {
  const context = textContext();
  const content = String(text);
  const width = measureTextCached(context, content, style, 0);
  const primary = runBox(style);
  const explicit = lineHeightPx(style);
  // `normal` follows the fonts the run really uses; an explicit line-height
  // keeps the primary font's strut and adds half-leading around it.
  const box = explicit == null ? runStrut(style, content) : primary;
  const lineHeight = explicit != null ? explicit : box.height;
  const lines = maxWidth > 0 ? wrapLines(context, content, style, maxWidth) : String(content).split('\n');
  return {
    width,
    minWidth: style.whiteSpace === 'nowrap' ? width : minTokenWidth(context, content, style),
    height: lineHeight * Math.max(1, lines.length),
    lineHeight,
    ascent: box.ascent,
    descent: box.descent
  };
}

/* ------------------------------------------------------------------ */
/* Font metrics and line boxes                                        */
/* ------------------------------------------------------------------ */

/** Characters that need a CJK-capable font. */
const CJK_TEXT_RE = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;

const fontBoxCache = new Map();

/** Resolve a font-size declaration to pixels (em/% are relative). */
export function resolveFontSize(value, parentSize = 16) {
  if (value == null || value === '') return parentSize;
  if (typeof value === 'number') return Number.isFinite(value) ? value : parentSize;
  const text = String(value).trim();
  if (!text) return parentSize;
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return parentSize;
  if (text.endsWith('em')) return parentSize * number;
  if (text.endsWith('%')) return (parentSize * number) / 100;
  if (text.endsWith('rem')) return number * 16;
  return number;
}

/** The resolved font size of a node (inherited; em/% resolved). */
export function fontSizeOf(node) {
  // font-size is inherited: read the *declared* value (a relative one must be
  // multiplied against the parent's resolved size exactly once). The computed
  // bag already carries the inherited copy, so using it here would multiply at
  // every level — .68em inside a 15px button became 8px instead of 10.2px.
  const own = (node.style || {}).fontSize;
  const parent = node.parentElement;
  const parentSize = parent ? fontSizeOf(parent) : 16;
  if (own != null && own !== '') return resolveFontSize(own, parentSize);
  // A node created at runtime (innerHTML) has no declared bag at all: the
  // cascade is the only place its own font-size exists. Without this a 10px
  // badge inside a 15px card measured its text at 15px.
  // The computed bag of a node without declarations carries the *inherited
  // declaration*, which may still be relative ('.68em'). Resolving that again
  // against the parent multiplies twice: a 10.2px kbd measured its text at
  // 6.936px and came out 9.6px narrow. Only a resolved px value is safe here.
  const computed = node._computed && node._computed.fontSize;
  if (computed != null && computed !== '' && !/(em|rem|%)$/i.test(String(computed).trim())) {
    return resolveFontSize(computed, parentSize);
  }
  return parentSize;
}

/**
 * Resolve an inherited em-based text length against the font size of the
 * element that declares it: CSS resolves the unit where the declaration
 * applies, and the computed pixel value is what descendants inherit.
 */
function resolveInheritedLength(node, property) {
  let current = node;
  while (current) {
    // A node created at runtime has no declarations; its cascade still holds the
    // inherited value. Without this the letter-spacing of a game-built button
    // label resolved to 0 and the text came out 8px narrow.
    const declared = (current.style || {})[property];
    // Only element nodes own a cascade entry, and a *relative* computed value is
    // only this element's own when it declares it: an inherited '.08em' resolved
    // against the run's font size (10.2) instead of the declaring element's (15)
    // under-measured a <kbd> by 1.9px.
    const raw = current.nodeType === 1 && current._computed ? current._computed[property] : undefined;
    const relative = raw != null && raw !== '' && /(em|rem|%)$/i.test(String(raw).trim());
    const computed = raw != null && raw !== '' && (!relative || declaresProperty(current, property)) ? raw : undefined;
    const value = declared != null && declared !== ''
      ? declared
      : (computed != null && computed !== '' ? computed : undefined);
    if (value != null && value !== '') {
      const text = String(value).trim();
      const number = parseFloat(text);
      if (!Number.isFinite(number)) return 0;
      if (text.endsWith('em')) return number * fontSizeOf(current);
      if (text.endsWith('%')) return (number * fontSizeOf(current)) / 100;
      if (text.endsWith('rem')) return number * 16;
      return number;
    }
    current = current.parentElement;
  }
  return 0;
}

/** Inherited typography with the font size resolved to pixels. */
export function resolvedTextStyle(node) {
  const style = inheritedTextStyle(node);
  style.fontSize = fontSizeOf(node);
  style.letterSpacing = resolveInheritedLength(node, 'letterSpacing') + 'px';
  return style;
}

/** The font content box (ascent + descent) of a resolved text style. */
function fontBox(style) {
  const font = fontString(style);
  const cached = fontBoxCache.get(font);
  if (cached) return cached;
  const context = textContext();
  let ascent = NaN;
  let descent = NaN;
  try {
    context.font = font;
    const metrics = context.measureText('H');
    ascent = Number(metrics.fontBoundingBoxAscent);
    descent = Number(metrics.fontBoundingBoxDescent);
    if (!Number.isFinite(ascent) || !Number.isFinite(descent)) {
      ascent = Number(metrics.actualBoundingBoxAscent);
      descent = Number(metrics.actualBoundingBoxDescent);
    }
  } catch {
    ascent = NaN;
    descent = NaN;
  }
  const size = Number(style.fontSize) || 16;
  if (!Number.isFinite(ascent)) ascent = size * 0.8;
  if (!Number.isFinite(descent)) descent = size * 0.2;
  // Chromium's layout metrics are whole pixels (it rounds the font's ascent and
  // descent), and this box drives every line's baseline. A 16px sans-serif line
  // reports ascent 17 there; the canvas hands back 16.5, which put whole lines
  // half a pixel low.
  ascent = Math.round(ascent);
  descent = Math.round(descent);
  // x-height, measured from the glyphs: `vertical-align: middle` aligns to it.
  let xHeight = NaN;
  try {
    xHeight = Number(context.measureText('x').actualBoundingBoxAscent);
  } catch {
    xHeight = NaN;
  }
  if (!Number.isFinite(xHeight) || xHeight <= 0) xHeight = ascent * 0.5;
  const box = { ascent, descent, height: ascent + descent, xHeight };
  if (fontBoxCache.size > 2000) fontBoxCache.clear();
  fontBoxCache.set(font, box);
  return box;
}

/**
 * How tall a line is with `line-height: normal`.
 *
 * The browser sizes the line from the fonts the run really uses, and a CJK run
 * inside a Latin stack takes the *fallback* font's ascent and descent: a 10px
 * "Cascadia Code" line is 14px in the reference, not the 11px its Latin metrics
 * give. Canvas cannot answer it — measureText always reports the primary font's
 * metrics, whatever glyph is drawn — so the browser host measures a detached
 * span once per font and caches the answer. Without a DOM (WeChat) the primary
 * strut stays the honest approximation.
 */
let fontLineHeightProvider = null;

const fontLineHeightCache = new Map();

/** @param {(font: string, sample: string) => number|null} provider */
export function setFontLineHeightProvider(provider) {
  fontLineHeightProvider = typeof provider === 'function' ? provider : null;
  fontLineHeightCache.clear();
}

function normalMetrics(style, sample) {
  const font = fontString(style);
  const key = font + '|' + sample;
  if (fontLineHeightCache.has(key)) return fontLineHeightCache.get(key);
  let metrics = null;
  try {
    const measured = fontLineHeightProvider ? fontLineHeightProvider(font, sample) : null;
    // Older providers (and the tests) may answer with a bare number.
    if (typeof measured === 'number' && Number.isFinite(measured) && measured > 0) {
      metrics = { height: measured, ascent: null };
    } else if (measured && Number.isFinite(measured.height) && measured.height > 0) {
      const ascent = Number.isFinite(measured.ascent) ? measured.ascent : null;
      metrics = { height: measured.height, ascent };
    }
  } catch {
    metrics = null;
  }
  if (fontLineHeightCache.size > 2000) fontLineHeightCache.clear();
  fontLineHeightCache.set(key, metrics);
  return metrics;
}

/**
 * The strut a text run builds its line box from.
 *
 * Inline box geometry (border, background) still comes from the primary font,
 * so this returns the line box and is not a replacement for fontBox().
 */
function runStrut(style, text) {
  const box = fontBox(style);
  if (!CJK_TEXT_RE.test(String(text == null ? '' : text))) return box;
  const metrics = normalMetrics(style, '\u4e2d');
  if (!metrics || metrics.height <= box.height) return box;
  // The measured baseline is the fallback font's own ascent; without it the
  // half-leading split would centre the primary strut and land 1px off.
  const ascent = metrics.ascent != null ? metrics.ascent : box.ascent + (metrics.height - box.height) / 2;
  return { ascent, descent: metrics.height - ascent, height: metrics.height };
}

/**
 * The content box of a text run.
 *
 * The inline box of a run is sized by the metrics of the element's *first
 * available font*, not by the font each glyph happened to come from: a CJK
 * string inside a Latin stack still gets the Latin font's ascent and descent,
 * and the taller glyphs overflow the line box instead of growing it. Taking the
 * maximum over every candidate font inflated a 96px title from 96 to 127 and
 * pushed every following line down.
 */
function runBox(style) {
  return fontBox(style);
}

/** Explicit line-height in pixels, or null when it is `normal`. */
function lineHeightPx(style) {
  const raw = style.lineHeight;
  if (raw == null || raw === '' || raw === 'normal') return null;
  if (typeof raw === 'number') return raw;
  const text = String(raw).trim();
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return null;
  const size = Number(style.fontSize) || 16;
  if (text.endsWith('%')) return (size * number) / 100;
  if (text.endsWith('em')) return size * number;
  if (/^[-.\d]+$/.test(text)) return size * number;
  return number;
}

/** The strut of a block container: its own font and line-height. */
function strutOf(style) {
  const box = fontBox(style);
  const explicit = lineHeightPx(style);
  if (explicit == null) {
    return { ascent: box.ascent, descent: box.descent, height: box.height, xHeight: box.xHeight };
  }
  const half = (explicit - box.height) / 2;
  return { ascent: box.ascent + half, descent: box.descent + half, height: explicit, xHeight: box.xHeight };
}

/* ------------------------------------------------------------------ */
/* Grid templates                                                      */
/* ------------------------------------------------------------------ */

function tokenizeTracks(source) {
  const text = String(source).trim();
  const tokens = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '(') depth++;
    else if (char === ')') depth--;
    else if (/\s/.test(char) && depth === 0) {
      if (index > start) tokens.push(text.slice(start, index));
      start = index + 1;
    }
  }
  if (text.length > start) tokens.push(text.slice(start));
  return tokens.filter((token) => token !== '');
}

function parseTrack(token) {
  const source = String(token).trim();
  const minmax = /^minmax\(\s*([^,]+),([\s\S]+)\)$/i.exec(source);
  if (minmax) return { min: minmax[1].trim(), max: minmax[2].trim() };
  if (/^[\d.]+fr$/i.test(source)) return { min: 'auto', max: source };
  if (source === 'auto') return { min: 'auto', max: 'auto' };
  if (source === 'min-content' || source === 'max-content') return { min: source, max: source };
  return { min: source, max: source };
}

function expandTrackToken(token) {
  const repeat = /^repeat\(\s*(\d+)\s*,([\s\S]+)\)$/i.exec(String(token).trim());
  if (repeat) {
    const count = Number(repeat[1]);
    const inner = tokenizeTracks(repeat[2]).flatMap(expandTrackToken);
    const out = [];
    for (let index = 0; index < count; index++) {
      for (const track of inner) out.push({ ...track });
    }
    return out;
  }
  return [parseTrack(token)];
}

/**
 * Parse grid-template-columns/rows into [{min, max}] tracks.
 * Accepts the compiled string form, the pre-parsed array form used by
 * validation/layout/fixtures.js and objects that already look like tracks.
 */
export function parseTrackList(value) {
  if (value == null || value === '') return null;
  if (Array.isArray(value)) {
    const tracks = [];
    for (const entry of value) {
      if (entry == null) continue;
      if (typeof entry === 'string') tracks.push(...expandTrackToken(entry));
      else if (typeof entry === 'object') {
        if (entry.min != null || entry.max != null) tracks.push({ min: entry.min ?? 'auto', max: entry.max ?? 'auto' });
        else tracks.push(parseTrack(String(entry)));
      }
    }
    return tracks.length ? tracks : null;
  }
  if (typeof value === 'object') {
    if (value.min != null || value.max != null) return [{ min: value.min ?? 'auto', max: value.max ?? 'auto' }];
    return null;
  }
  const tokens = tokenizeTracks(value);
  const tracks = tokens.flatMap(expandTrackToken);
  return tracks.length ? tracks : null;
}

const isFlexTrack = (track) => String(track.max).endsWith('fr') || String(track.min).endsWith('fr');
const isAutoTrack = (track) => track.min === 'auto' && (track.max === 'auto' || track.max === 'max-content');
const frValue = (track) => parseFloat(String(track.max).endsWith('fr') ? track.max : track.min) || 1;

function trackLength(value, reference, fallback = 0) {
  if (value == null) return fallback;
  const text = String(value).trim();
  if (!text || text === 'auto' || text === 'min-content' || text === 'max-content' || text.endsWith('fr')) {
    return fallback;
  }
  const resolved = resolveLength(text, reference);
  return Number.isFinite(resolved) ? resolved : fallback;
}

function parseGridLine(value) {
  if (value == null || value === '') return { start: null, span: 1 };
  if (typeof value === 'number') return { start: value, span: 1 };
  if (typeof value === 'object') return { start: value.start ?? value.line ?? null, span: 1 };
  const text = String(value).trim();
  if (!text || text === 'auto') return { start: null, span: 1 };
  const parts = text.split('/').map((part) => part.trim());
  const parseSide = (part) => {
    if (!part || part === 'auto') return null;
    const span = /^span\s+(\d+)$/i.exec(part);
    if (span) return { span: Number(span[1]) };
    const numeric = parseFloat(part);
    return Number.isFinite(numeric) ? numeric : null;
  };
  const start = parseSide(parts[0]);
  const end = parts.length > 1 ? parseSide(parts[1]) : null;
  if (start && typeof start === 'object') return { start: null, span: start.span };
  if (typeof start === 'number' && typeof end === 'number') {
    return { start, span: Math.max(1, end - start) };
  }
  if (end && typeof end === 'object') return { start: typeof start === 'number' ? start : null, span: end.span };
  return { start: typeof start === 'number' ? start : null, span: 1 };
}

/**
 * Normalise gap/row-gap/column-gap into raw tokens. "8px 22px" is
 * <row> <column>, matching the CSS gap shorthand.
 */
export function gapPair(style) {
  const raw = style.gap;
  let row = null;
  let column = null;
  if (raw != null && typeof raw === 'object' && !Array.isArray(raw)) {
    row = raw.row ?? raw.height ?? null;
    column = raw.column ?? raw.width ?? null;
  } else if (typeof raw === 'string' && raw.trim().split(/\s+/).length > 1) {
    const parts = raw.trim().split(/\s+/);
    row = parts[0];
    column = parts[1];
  } else if (raw != null) {
    row = raw;
    column = raw;
  }
  if (style.rowGap != null) row = style.rowGap;
  if (style.columnGap != null) column = style.columnGap;
  return { row, column };
}

function gridGap(style, reference) {
  const pair = gapPair(style);
  return {
    row: pair.row == null ? 0 : num(pair.row, reference),
    column: pair.column == null ? 0 : num(pair.column, reference)
  };
}

/** Normalise a display declaration to a layout kind. */
function normalizeDisplay(value) {
  const name = String(value || '').toLowerCase();
  if (name === 'none') return 'none';
  if (name === 'inline') return 'inline';
  if (name === 'inline-block') return 'inline-block';
  if (name === 'inline-flex') return 'inline-flex';
  if (name === 'inline-grid') return 'inline-grid';
  if (name === 'flex') return 'flex';
  if (name === 'grid') return 'grid';
  // The table parts keep their own kind so a table box can find its rows and a
  // row can find its cells; outside a table they behave like block boxes.
  if (name === 'table' || name === 'inline-table') return 'table';
  if (name === 'table-row') return 'table-row';
  if (name === 'table-cell') return 'table-cell';
  if (name === 'table-row-group' || name === 'table-header-group' || name === 'table-footer-group') return 'table-row-group';
  return 'block';
}

/**
 * The display kind of a node. Elements without an explicit declaration fall
 * back to the tag default (span/b/i are inline, div/p are block), which is
 * what decides whether a child joins an inline formatting context.
 */
export function displayKind(node) {
  if (!node) return 'block';
  if (node.nodeType === 3) return 'inline';
  const declared = layoutStyleOf(node).display;
  if (declared != null && declared !== '') return normalizeDisplay(declared);
  return normalizeDisplay(defaultDisplay(node.tagName));
}

/** The outer display kind used by the block/grid/flex algorithms. */
function outerDisplay(node) {
  const kind = displayKind(node);
  if (kind === 'inline') return 'block';
  if (kind === 'inline-block') return 'block';
  if (kind === 'inline-flex') return 'flex';
  if (kind === 'inline-grid') return 'grid';
  if (kind === 'table') return 'table';
  // A stray row or cell outside a table is laid out as an ordinary block box
  // (a browser would build anonymous table boxes around it).
  if (kind === 'table-row' || kind === 'table-cell' || kind === 'table-row-group') return 'block';
  return kind;
}

/** Is the node inline-level for the flow? */
function isInlineLevel(node) {
  if (!node) return false;
  if (node.nodeType === 3) return true;
  const kind = displayKind(node);
  return kind === 'inline' || kind === 'inline-block' || kind === 'inline-flex' || kind === 'inline-grid';
}

/** Is the node a forced line break? */
function isForcedBreak(node) {
  if (!node || node.nodeType === 3) return false;
  return String(node.tagName || '').toUpperCase() === 'BR';
}

const isColumnFlow = (style) => String(style.flexDirection || 'row').startsWith('column');

/* ------------------------------------------------------------------ */
/* Intrinsic sizing                                                    */
/* ------------------------------------------------------------------ */

let measureCache = null;

function contentItems(node) {
  const items = [];
  const own = String(node._text || '');
  const visibleChildren = [];
  for (const child of node._children || []) {
    if (child.nodeType === 3) {
      if (String(child._text || '').trim()) visibleChildren.push(child);
    } else if (child.visible) {
      // An absolutely positioned child is not a grid or flex item.
      const position = String(layoutStyleOf(child).position || 'static');
      if (position === 'absolute' || position === 'fixed') continue;
      visibleChildren.push(child);
    }
  }
  if (own.trim() && !visibleChildren.length) {
    items.push({ node, text: own });
    return items;
  }
  if (own.trim()) items.push({ node, text: own });
  for (const child of visibleChildren) items.push({ node: child, text: child.nodeType === 3 ? String(child._text) : null });
  return items;
}

/** The flex base size of an item: flex-basis wins over width/height. */
function flexBasisRaw(style, sizeProperty) {
  const basis = style.flexBasis;
  if (basis != null && basis !== '' && String(basis).toLowerCase() !== 'auto') return basis;
  return style[sizeProperty];
}

/** The main size of a flex item, honouring flex-basis. */
function flexItemMainSize(item, available, reference, column) {
  const childStyle = layoutStyleOf(item.node);
  const raw = column ? flexBasisRaw(childStyle, 'height') : flexBasisRaw(childStyle, 'width');
  const declared = lengthOf(raw, reference);
  const size = itemSize(item, available);
  if (column) return { width: size.width, height: declared != null ? declared : size.height };
  return { width: declared != null ? declared : size.width, height: size.height };
}

function itemMargin(node, reference) {
  return boxOf(layoutStyleOf(node), 'margin', reference);
}

function itemSize(item, availableWidth) {
  if (item.text != null) {
    // An anonymous flex item drops the white space around its text run. Keeping
    // it charged the container for a space advance plus one letter-spacing
    // step, so a letter-spaced inline-flex eyebrow measured 7.7px too wide
    // while its text run laid out correctly.
    const text = String(item.text).trim();
    if (!text) return EMPTY_SIZE;
    const style = resolvedTextStyle(item.node);
    const run = measureRun(text, style, availableWidth);
    return { width: run.width, minWidth: run.minWidth, height: run.height };
  }
  return measureNode(item.node, availableWidth);
}

function measureTextNode(node, availableWidth) {
  // An anonymous flex or grid item trims the white space around its text.
  const text = String(node._text || '').trim();
  if (!text) return EMPTY_SIZE;
  const style = resolvedTextStyle(node);
  const run = measureRun(text, style, availableWidth);
  return { width: run.width, minWidth: run.minWidth, height: run.height };
}

function contentMaxWidth(node, style, limit, items = contentItems(node)) {
  const display = outerDisplay(node);
  if (display === 'grid') return gridMeasureWidth(node, style, limit, items);
  if (display === 'table') {
    // A table with no declared width is as wide as its columns' max-content
    // widths added up.
    const plan = tablePlan(node, null, 0, limit);
    return {
      width: plan.maxWidths.reduce((sum, value) => sum + value, 0),
      minWidth: plan.minWidths.reduce((sum, value) => sum + value, 0)
    };
  }
  if (display === 'block') {
    // Block children stack; inline runs take the width of their longest line.
    let width = 0;
    let minWidth = 0;
    for (const segment of blockSegments(flowChildren(node))) {
      if (segment.type === 'inline') {
        const run = inlineRunMaxWidth(node, segment._children, resolvedTextStyle(node), limit);
        width = Math.max(width, run.width);
        minWidth = Math.max(minWidth, run.minWidth);
        continue;
      }
      const size = measureNode(segment.node, limit);
      const margin = itemMargin(segment.node, limit);
      width = Math.max(width, size.width + margin.left + margin.right);
      minWidth = Math.max(minWidth, size.minWidth + margin.left + margin.right);
    }
    return { width, minWidth };
  }
  const column = display !== 'flex' || isColumnFlow(style);
  const pair = gapPair(style);
  const gapValue = num(column ? pair.row : pair.column, limit, 0);
  let width = 0;
  let minWidth = 0;
  let seen = 0;
  for (const item of items) {
    const size = itemSize(item, limit);
    const childStyle = layoutStyleOf(item.node);
    const basis = column ? null : lengthOf(flexBasisRaw(childStyle, 'width'), limit);
    const main = basis != null ? basis : size.width;
    const margin = itemMargin(item.node, limit);
    const outer = main + margin.left + margin.right;
    const outerMin = (size.minWidth ?? main) + margin.left + margin.right;
    if (column) {
      width = Math.max(width, outer);
      minWidth = Math.max(minWidth, outerMin);
    } else {
      width += outer + (seen ? gapValue : 0);
      minWidth += outerMin + (seen ? gapValue : 0);
    }
    seen++;
  }
  return { width, minWidth };
}

/**
 * The border-box width a block child actually gets inside `availableWidth`.
 *
 * A block fills its container, but `width`/`min-width`/`max-width` narrow it.
 * Measuring a child at the parent's full content width ignored
 * `max-width: 540px`, so a paragraph that wraps to two lines in layout was
 * measured as one line and its container came out 24.7px short.
 */
/**
 * Form controls shrink to their content even as block boxes: Chrome lays a
 * `display: block` button out at its label width, not at the container width.
 * Without this a runtime-built button filled the whole page.
 */
function shrinkToFitBlock(node) {
  const tag = String((node && node.tagName) || '').toUpperCase();
  return tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
}

function usedBlockWidth(node, availableWidth) {
  const style = layoutStyleOf(node);
  const avail = Math.max(0, availableWidth);
  const padding = boxOf(style, 'padding', avail);
  const border = borderOf(style, avail);
  const frame = { width: padding.left + padding.right + border.left + border.right };
  const declared = declaredBorderBox(style, 'w', style.width, avail, frame);
  const width = clampDim(style, 'w', declared == null ? avail : declared, avail);
  return Math.max(0, width - frame.width);
}

/**
 * Does this box let its children's vertical margins collapse through it?
 *
 * A block with no top/bottom border or padding and no clipping has no edge to
 * stop the margin: the first child's top margin becomes the parent's own, and
 * the last child's bottom margin escapes the same way (CSS 2.1 8.3.1).
 */
function marginsCollapseThrough(node, style) {
  if (!node || node.nodeType !== 1) return false;
  if (outerDisplay(node) !== 'block') return false;
  // An absolutely positioned or floated box establishes its own formatting
  // context, so its margins never collapse with a child's.
  const position = String(style.position || 'static');
  if (position === 'absolute' || position === 'fixed') return false;
  if (String(style.float || 'none') !== 'none') return false;
  const padding = boxOf(style, 'padding', 0);
  const border = borderOf(style, 0);
  if (padding.top || padding.bottom || border.top || border.bottom) return false;
  const overflow = String(style.overflow || 'visible');
  if (overflow !== 'visible') return false;
  return true;
}

/** The margins a box contributes to its parent once escapes are folded in. */
function collapsedMargins(node, reference, depth = 0) {
  const style = layoutStyleOf(node);
  const own = boxOf(style, 'margin', reference);
  if (depth > 8 || !marginsCollapseThrough(node, style)) return { top: own.top, bottom: own.bottom };
  const segments = blockSegments(flowChildren(node));
  const first = segments.find((segment) => segment.type === 'block');
  const last = [...segments].reverse().find((segment) => segment.type === 'block');
  return {
    top: first ? Math.max(own.top, collapsedMargins(first.node, reference, depth + 1).top) : own.top,
    bottom: last ? Math.max(own.bottom, collapsedMargins(last.node, reference, depth + 1).bottom) : own.bottom
  };
}
function contentHeightAt(node, style, contentWidth, items = contentItems(node)) {
  const display = outerDisplay(node);
  if (display === 'grid') return gridMeasureHeight(node, style, contentWidth, items);
  if (display === 'table') {
    const plan = tablePlan(node, null, contentWidth, contentWidth);
    return tableContentHeight(plan.rows, plan.widths);
  }
  if (display === 'block') {
    const pair = gapPair(style);
    const gapValue = num(pair.row, contentWidth, 0);
    const segments = blockSegments(flowChildren(node));
    const blocks = segments.filter((segment) => segment.type === 'block');
    const through = blocks.length > 0 && marginsCollapseThrough(node, style);
    let height = 0;
    let seen = 0;
    // Adjacent vertical margins collapse to their maximum, and the first/last
    // child's margin escapes a container with no edge. Summing every margin made
    // the sibling row 66px tall where Chrome draws 56.
    let previousBottom = null;
    for (const segment of segments) {
      if (segment.type === 'inline') {
        height += inlineRunMetrics(node, segment._children, resolvedTextStyle(node), contentWidth).height + (seen ? gapValue : 0);
        seen++;
        previousBottom = 0;
        continue;
      }
      const size = measureNode(segment.node, contentWidth, usedBlockWidth(segment.node, contentWidth));
      const margin = itemMargin(segment.node, contentWidth);
      const isFirst = through && segment === blocks[0];
      const isLast = through && segment === blocks[blocks.length - 1];
      const top = isFirst ? 0 : margin.top;
      const gap = seen ? gapValue : 0;
      const before = previousBottom == null ? top
        : (gap > 0 ? previousBottom + top : Math.max(previousBottom, top));
      height += before + size.height;
      previousBottom = isLast ? 0 : margin.bottom;
      seen++;
    }
    // A container with an edge (padding, border or clipping) keeps its last
    // child's bottom margin inside; only a collapsible one lets it escape.
    if (!through && previousBottom) height += previousBottom;
    return height;
  }
  const column = display !== 'flex' || isColumnFlow(style);
  const pair = gapPair(style);
  const gapValue = num(column ? pair.row : pair.column, contentWidth, 0);
  const wrapping = display === 'flex' && !column && (style.flexWrap === 'wrap' || style.flexWrap === 'wrap-reverse');
  // Two gaps, two jobs: line breaking walks the main axis with the column gap,
  // but the distance between wrapped *lines* is the row gap. Using one value for
  // both made every wrapped row 5px too tall with `gap: 5px 10px`.
  const lineGap = num(column ? pair.column : pair.row, contentWidth, 0);

  if (wrapping && contentWidth > 0) {
    const lines = [];
    let lineItems = [];
    let used = 0;
    for (const item of items) {
      const size = flexItemMainSize(item, contentWidth, contentWidth, false);
      const margin = itemMargin(item.node, contentWidth);
      const outer = size.width + margin.left + margin.right;
      if (lineItems.length && used + gapValue + outer > contentWidth + 1e-6) {
        lines.push(lineItems);
        lineItems = [];
        used = 0;
      }
      used += (lineItems.length ? gapValue : 0) + outer;
      lineItems.push({ size, margin });
    }
    if (lineItems.length) lines.push(lineItems);
    let height = 0;
    for (let index = 0; index < lines.length; index++) {
      let lineHeight = 0;
      for (const entry of lines[index]) {
        lineHeight = Math.max(lineHeight, entry.size.height + entry.margin.top + entry.margin.bottom);
      }
      height += lineHeight + (index ? lineGap : 0);
    }
    return height;
  }

  if (column) {
    let height = 0;
    let seen = 0;
    for (const item of items) {
      const size = flexItemMainSize(item, contentWidth, contentWidth, true);
      const margin = itemMargin(item.node, contentWidth);
      height += size.height + margin.top + margin.bottom + (seen ? gapValue : 0);
      seen++;
    }
    return height;
  }

  let height = 0;
  for (const item of items) {
    const size = itemSize(item, contentWidth);
    const margin = itemMargin(item.node, contentWidth);
    height = Math.max(height, size.height + margin.top + margin.bottom);
  }
  return height;
}

/**
 * @param {number} availableWidth width of the containing block (always definite)
 * @param {number} [forcedWidth] border-box width chosen by the parent algorithm
 * @param {number} [availableHeight] containing block height, or undefined when
 *   it is indefinite: a percentage height is then auto, never 0.
 */
function computeMeasure(node, availableWidth, forcedWidth, availableHeight) {
  if (!node) return EMPTY_SIZE;
  if (node.nodeType === 3) return measureTextNode(node, availableWidth);
  if (!node.visible) return EMPTY_SIZE;
  const style = layoutStyleOf(node);
  const avail = Math.max(0, availableWidth);
  const availHeight = availableHeight == null ? null : Math.max(0, availableHeight);
  const heightRef = availHeight ?? null;
  const padding = boxOf(style, 'padding', avail);
  const border = borderOf(style, avail);
  const frameWidth = padding.left + padding.right + border.left + border.right;
  const frameHeight = padding.top + padding.bottom + border.top + border.bottom;
  const contentBox = boxSizingOf(style) === 'content-box';
  const declaredWidthRaw = styleLength(style, style.width, avail);
  const declaredHeightRaw = withElementEm(style, () => lengthAgainst(style.height, heightRef));
  const declaredWidth = declaredWidthRaw == null ? null : declaredWidthRaw + (contentBox ? frameWidth : 0);
  const declaredHeight = declaredHeightRaw == null ? null : declaredHeightRaw + (contentBox ? frameHeight : 0);
  const limit = avail > 0 ? Math.max(0, avail - frameWidth) : 0;

  // A replaced element sizes from its intrinsic dimensions: a declared size
  // wins, one declared axis derives the other from the intrinsic ratio, and
  // width:auto keeps the intrinsic box instead of shrinking to the content.
  const replaced = intrinsicOf(node);
  if (replaced) {
    const ratio = aspectOf(style) || replaced.ratio;
    let width;
    if (forcedWidth != null) width = Math.max(0, forcedWidth);
    else if (declaredWidth != null) width = declaredWidth;
    else if (declaredHeight != null) width = Math.max(0, declaredHeight - frameHeight) * ratio + frameWidth;
    else width = replaced.width + frameWidth;

    let height;
    if (declaredHeight != null) height = declaredHeight;
    else if (declaredWidth != null || forcedWidth != null) {
      height = Math.max(0, width - frameWidth) / ratio + frameHeight;
    } else height = replaced.height + frameHeight;

    width = clampDim(style, 'w', width, avail);
    height = clampDim(style, 'h', height, heightRef);
    return { width, minWidth: Math.min(width, replaced.width + frameWidth), height };
  }

  let contentWidth;
  if (forcedWidth != null) contentWidth = Math.max(0, forcedWidth - frameWidth);
  else if (declaredWidth != null) contentWidth = Math.max(0, declaredWidth - frameWidth);
  else {
    const intrinsic = contentMaxWidth(node, style, limit);
    contentWidth = limit > 0 ? Math.min(intrinsic.width, limit) : intrinsic.width;
  }

  let contentHeight;
  if (declaredHeight != null) contentHeight = Math.max(0, declaredHeight - frameHeight);
  else contentHeight = contentHeightAt(node, style, contentWidth);

  let width = forcedWidth != null ? forcedWidth : (declaredWidth != null ? declaredWidth : contentWidth + frameWidth);
  let height = declaredHeight != null ? declaredHeight : contentHeight + frameHeight;

  const ratio = aspectOf(style);
  if (ratio > 0) {
    if (declaredWidth == null && declaredHeight != null) width = height * ratio;
    else if (declaredHeight == null && declaredWidth != null) height = width / ratio;
  }
  width = clampDim(style, 'w', width, avail);
  height = clampDim(style, 'h', height, heightRef);
  return { width, minWidth: Math.min(width, contentWidth + frameWidth), height };
}

/** Measure a node's border box for a slot of at most availableWidth. */
export function measureNode(node, availableWidth = 0, forcedWidth, availableHeight) {
  if (!measureCache) return computeMeasure(node, availableWidth, forcedWidth, availableHeight);
  let perNode = measureCache.get(node);
  if (!perNode) {
    perNode = new Map();
    measureCache.set(node, perNode);
  }
  const key = (Math.round(availableWidth * 64) / 64) + '|'
    + (forcedWidth == null ? '' : Math.round(forcedWidth * 64) / 64) + '|'
    + (availableHeight == null ? '' : Math.round(availableHeight * 64) / 64);
  const cached = perNode.get(key);
  if (cached) return cached;
  const size = computeMeasure(node, availableWidth, forcedWidth, availableHeight);
  perNode.set(key, size);
  return size;
}

/* ------------------------------------------------------------------ */
/* Grid solving                                                        */
/* ------------------------------------------------------------------ */

function placeGridItems(items, columnCount) {
  const occupied = new Set();
  const key = (row, column) => row + ':' + column;
  const fits = (row, column, rowSpan, columnSpan) => {
    for (let r = row; r < row + rowSpan; r++) {
      for (let c = column; c < column + columnSpan; c++) {
        if (c < 0 || c >= columnCount) return false;
        if (occupied.has(key(r, c))) return false;
      }
    }
    return true;
  };
  const occupy = (placedItem) => {
    for (let r = placedItem.row; r < placedItem.row + placedItem.rowSpan; r++) {
      for (let c = placedItem.column; c < placedItem.column + placedItem.columnSpan; c++) {
        occupied.add(key(r, c));
      }
    }
  };
  const pending = items.map((item) => {
    const style = layoutStyleOf(item.node);
    const columnLine = parseGridLine(style.gridColumn ?? style.gridColumnStart);
    const rowLine = parseGridLine(style.gridRow ?? style.gridRowStart);
    const columnSpan = Math.max(1, columnLine.span || 1);
    const rowSpan = Math.max(1, rowLine.span || 1);
    return {
      item,
      columnStart: columnLine.start != null ? columnLine.start - 1 : null,
      rowStart: rowLine.start != null ? rowLine.start - 1 : null,
      columnSpan: Math.min(columnSpan, columnCount),
      rowSpan,
      column: 0,
      row: 0
    };
  });

  const placed = [];
  const settle = (entry) => {
    placed.push(entry);
    occupy(entry);
  };

  // 1. Anything with a definite row goes first (CSS grid auto-placement order),
  //    including items that only pin their row.
  for (const entry of pending) {
    if (entry.rowStart == null) continue;
    if (entry.columnStart != null) {
      let row = entry.rowStart;
      while (!fits(row, entry.columnStart, entry.rowSpan, entry.columnSpan)) row++;
      entry.row = row;
      entry.column = entry.columnStart;
      settle(entry);
      continue;
    }
    let column = 0;
    while (column < columnCount && !fits(entry.rowStart, column, entry.rowSpan, entry.columnSpan)) column++;
    entry.row = entry.rowStart;
    entry.column = column < columnCount ? column : 0;
    settle(entry);
  }
  // 2. Remaining items keep document order so an auto cell before a
  //    column-pinned sibling still wins the cursor position.
  for (const entry of pending) {
    if (entry.rowStart != null) continue;
    if (entry.columnStart != null) {
      let row = 0;
      while (!fits(row, entry.columnStart, entry.rowSpan, entry.columnSpan)) row++;
      entry.row = row;
      entry.column = entry.columnStart;
      settle(entry);
      continue;
    }
    let row = 0;
    let column = 0;
    for (;;) {
      if (column + entry.columnSpan > columnCount) {
        row++;
        column = 0;
        continue;
      }
      if (fits(row, column, entry.rowSpan, entry.columnSpan)) break;
      column++;
    }
    entry.row = row;
    entry.column = column;
    settle(entry);
  }
  return placed;
}

function solveGridColumns(tracks, placed, contentWidth, gap) {
  const sizes = tracks.map((track) => {
    if (isFlexTrack(track) || isAutoTrack(track)) return 0;
    return trackLength(track.max, contentWidth, 0);
  });
  const autoIndexes = [];
  tracks.forEach((track, index) => {
    if (isAutoTrack(track)) autoIndexes.push(index);
  });
  for (const entry of placed) {
    if (entry.columnSpan !== 1) continue;
    if (!autoIndexes.includes(entry.column)) continue;
    const size = measureNode(entry.item.node, contentWidth > 0 ? contentWidth : 0);
    const margin = itemMargin(entry.item.node, contentWidth);
    sizes[entry.column] = Math.max(sizes[entry.column], size.width + margin.left + margin.right);
  }
  const total = () => sizes.reduce((sum, size) => sum + size, 0) + gap * Math.max(0, sizes.length - 1);
  let free = contentWidth > 0 ? contentWidth - total() : 0;
  const frTotal = tracks.reduce((sum, track) => sum + (isFlexTrack(track) ? frValue(track) : 0), 0);
  if (frTotal > 0 && free > 0) {
    tracks.forEach((track, index) => {
      if (!isFlexTrack(track)) return;
      const min = trackLength(track.min, contentWidth, 0);
      sizes[index] = Math.max(min, (free * frValue(track)) / frTotal);
    });
    free = contentWidth > 0 ? contentWidth - total() : 0;
  }
  if (free > 0 && autoIndexes.length) {
    const share = free / autoIndexes.length;
    for (const index of autoIndexes) sizes[index] += share;
  }
  return sizes;
}

/**
 * @param {boolean} stretch whether items fill their column (justify-self:
 *   stretch, the default). A stretched item wraps its text at the column width,
 *   so measuring it shrink-to-fit would compute a taller height: a 232px card
 *   measured at its 62px max-content width folded its caption onto two lines.
 */
function solveGridRows(tracks, placed, columnSizes, contentWidth, gap, stretch = true) {
  const rowCount = placed.reduce((max, entry) => Math.max(max, entry.row + entry.rowSpan), 0);
  const sizes = [];
  for (let index = 0; index < rowCount; index++) {
    const track = tracks && tracks[index];
    sizes.push(track && !isFlexTrack(track) && !isAutoTrack(track) ? trackLength(track.max, contentWidth, 0) : 0);
  }
  for (const entry of placed) {
    if (entry.rowSpan !== 1) continue;
    let width = 0;
    for (let c = entry.column; c < entry.column + entry.columnSpan; c++) {
      width += columnSizes[c] ?? 0;
    }
    width += gap * Math.max(0, entry.columnSpan - 1);
    const size = measureNode(entry.item.node, width, stretch ? width : undefined);
    const margin = itemMargin(entry.item.node, width);
    sizes[entry.row] = Math.max(sizes[entry.row], size.height + margin.top + margin.bottom);
  }
  for (const entry of placed) {
    if (entry.rowSpan === 1) continue;
    let width = 0;
    for (let c = entry.column; c < entry.column + entry.columnSpan; c++) width += columnSizes[c] ?? 0;
    width += gap * Math.max(0, entry.columnSpan - 1);
    const size = measureNode(entry.item.node, width, stretch ? width : undefined);
    const margin = itemMargin(entry.item.node, width);
    const needed = size.height + margin.top + margin.bottom;
    let available = gap * Math.max(0, entry.rowSpan - 1);
    for (let r = entry.row; r < entry.row + entry.rowSpan; r++) available += sizes[r] ?? 0;
    if (needed > available) {
      const extra = (needed - available) / entry.rowSpan;
      for (let r = entry.row; r < entry.row + entry.rowSpan; r++) sizes[r] = (sizes[r] ?? 0) + extra;
    }
  }
  return sizes;
}

function gridMeasureWidth(node, style, limit, items) {
  const columnTracks = parseTrackList(style.gridTemplateColumns) || [{ min: 'auto', max: 'auto' }];
  const placed = placeGridItems(items, columnTracks.length);
  const gap = gridGap(style, limit);
  const columns = solveGridColumns(columnTracks, placed, limit, gap.column);
  return {
    width: columns.reduce((sum, size) => sum + size, 0) + gap.column * Math.max(0, columns.length - 1),
    minWidth: columns.reduce((sum, size) => sum + size, 0)
  };
}

function gridMeasureHeight(node, style, contentWidth, items) {
  const columnTracks = parseTrackList(style.gridTemplateColumns) || [{ min: 'auto', max: 'auto' }];
  const rowTracks = parseTrackList(style.gridTemplateRows);
  const placed = placeGridItems(items, columnTracks.length);
  const gap = gridGap(style, contentWidth);
  const columns = solveGridColumns(columnTracks, placed, contentWidth, gap.column);
  const rows = solveGridRows(rowTracks, placed, columns, contentWidth, gap.row);
  return rows.reduce((sum, size) => sum + size, 0) + gap.row * Math.max(0, rows.length - 1);
}

/* ------------------------------------------------------------------ */
/* Inline formatting context                                          */
/* ------------------------------------------------------------------ */

/** Collapse white space runs (white-space: normal / nowrap). */
function collapseWhiteSpace(text) {
  return String(text || '').replace(/[\t\n\r\f ]+/g, ' ');
}

/** Split a collapsed string into words and single spaces. */
function splitWords(text) {
  return String(text || '').match(/[A-Za-z0-9]+(?:['_-][A-Za-z0-9]+)*| |./gu) || [];
}

/** The resolved horizontal alignment of the line boxes of a container. */
function textAlignOf(style) {
  const raw = String(style.textAlign || 'start').toLowerCase();
  const rtl = String(style.direction || 'ltr').toLowerCase() === 'rtl';
  if (raw === 'center') return 'center';
  if (raw === 'right') return 'right';
  if (raw === 'left') return 'left';
  if (raw === 'justify') return 'justify';
  // `start`/`end` follow the inline direction (CSS Text 3 §2.1); `left`/`right`
  // stay absolute. Treating start as left put an RTL line on the wrong edge.
  if (raw === 'end') return rtl ? 'left' : 'right';
  return rtl ? 'right' : 'left';
}

/** The resolved vertical alignment of an atomic inline box. */
function verticalAlignOf(style) {
  const raw = String(style.verticalAlign || 'baseline').toLowerCase();
  if (raw === 'top' || raw === 'bottom' || raw === 'middle') return raw;
  return 'baseline';
}

/** The in-flow children of a node, in document order. */
function flowChildren(node) {
  const out = [];
  for (const child of node._children || []) {
    if (!child) continue;
    if (child.nodeType === 3) {
      if (String(child._text || '') !== '') out.push(child);
      continue;
    }
    if (!child.visible) continue;
    const position = String(layoutStyleOf(child).position || 'static');
    if (position === 'absolute' || position === 'fixed') continue;
    out.push(child);
  }
  return out;
}

/**
 * Split the flow into inline runs and block-level children. Consecutive
 * inline-level children form an anonymous block box; a block-level child
 * breaks the run (CSS anonymous block rules).
 */
function blockSegments(flow) {
  const segments = [];
  let run = null;
  for (const child of flow) {
    if (isInlineLevel(child)) {
      if (!run) {
        run = { type: 'inline', _children: [] };
        segments.push(run);
      }
      run._children.push(child);
      continue;
    }
    run = null;
    segments.push({ type: 'block', node: child });
  }
  // A run of nothing but source-formatting whitespace is not a box: the whitespace
  // that separates two block siblings collapses away (CSS 2.1 9.2.1.1). Keeping it
  // as an anonymous block reset the collapsing chain, so the next block sat one
  // margin too high.
  return segments.filter((segment) => segment.type !== 'inline'
    || segment._children.some((child) => child.nodeType !== 3 || String(child._text || '').trim()));
}

/** The inline-level children of a container. */
function inlineChildrenOf(node) {
  return flowChildren(node).filter((child) => isInlineLevel(child));
}

/** The baseline of an inline-block: the baseline of its last line box. */
function inlineBaselineOf(node, contentWidth) {
  const children = inlineChildrenOf(node);
  if (!children.length) return null;
  const metrics = inlineRunMetrics(node, children, resolvedTextStyle(node), Math.max(0, contentWidth));
  return metrics.lastBaseline;
}

/** An atomic inline box (inline-block / inline-flex). */
function makeAtomicItem(node, chain, availableWidth, availableHeight, content = null) {
  const style = layoutStyleOf(node);
  const margin = boxOf(style, 'margin', availableWidth);
  const size = measureNode(node, availableWidth, undefined, availableHeight);
  const border = borderOf(style, size.width);
  const padding = boxOf(style, 'padding', size.width);
  const contentWidth = Math.max(0, size.width - border.left - border.right - padding.left - padding.right);
  const frameHeight = border.top + border.bottom + padding.top + padding.bottom;
  // A framed inline box wraps its *content area* (the font box). line-height
  // only positions the line, so it must not inflate the box that the padding
  // and border sit around: a 9px <kbd> is content 11 + frame 4, not a line box
  // taller.
  const autoHeight = content != null && lengthAgainst(style.height, availableHeight) == null;
  const height = autoHeight ? content.area + frameHeight : size.height;
  // A framed inline box puts its baseline on the content area (the font box).
  // Anything else (a real atomic box) keeps the baseline of its own line box.
  const baseline = content != null
    ? content.ascent
    : inlineBaselineOf(node, contentWidth);
  const resolved = resolvedTextStyle(node);
  const offset = baseline != null ? baseline + border.top + padding.top : height;
  // An atomic inline box contributes its *margin* box to the line box
  // (CSS 2.1 10.8): the 16px bottom margin of an inline-flex eyebrow makes the
  // line 32px tall. Only the horizontal margins were counted before, so every
  // line holding one of these boxes came out one margin too short.
  // A framed inline box (a <kbd>, a bordered span) paints an 18px box around a
  // 13px line, but only its *inline box* counts towards the line: borders and
  // padding hang outside and merely overflow (CSS 2.1 10.8). Counting the frame
  // made a 20px paragraph 21.5px tall and pushed every following block down.
  const framed = content != null;
  const ascent = margin.top + (framed ? content.ascent : offset);
  const descent = margin.bottom + Math.max(0, framed ? content.area - content.ascent : height - offset);
  return {
    kind: 'atomic',
    node,
    chain,
    width: size.width + margin.left + margin.right,
    marginLeft: margin.left,
    marginRight: margin.right,
    marginTop: margin.top,
    marginBottom: margin.bottom,
    height,
    // Where the box is *placed* still counts its frame; only the line-box
    // contribution skips it.
    baseline: offset,
    ascent,
    descent,
    align: verticalAlignOf(style),
    xHeight: (Number(resolved.fontSize) || 16) * 0.5
  };
}

/** Append the inline items of a text node (words and collapsed spaces). */
function pushTextItems(textNode, items, chain, styleOverride) {
  const raw = String(textNode._text || '');
  if (!raw) return;
  const style = styleOverride || resolvedTextStyle(textNode);
  const context = textContext();
  const spaceBox = runBox(style);
  // white-space: pre / pre-wrap / break-spaces keep spaces and newlines
  // verbatim; collapsing them dropped whole lines (two newlines = 36px).
  if (/^(pre|pre-wrap|pre-line|break-spaces)$/i.test(String(style.whiteSpace || '').trim())) {
    const box = runBox(style);
    const explicit = lineHeightPx(style);
    const strut = explicit == null ? runStrut(style, raw) : box;
    let ascent = explicit == null ? strut.ascent : box.ascent;
    let descent = explicit == null ? strut.descent : box.descent;
    if (explicit != null) {
      const half = (explicit - box.height) / 2;
      ascent += half;
      descent += half;
    }
    raw.split('\n').forEach((lineText, index) => {
      if (index > 0) items.push({ kind: 'break', node: textNode, chain, width: 0 });
      if (!lineText) return;
      items.push({
        kind: 'word',
        node: textNode,
        chain,
        style,
        text: lineText,
        width: measureTextCached(context, lineText, style, 0),
        ascent,
        descent,
        contentAscent: box.ascent,
        contentHeight: box.height
      });
    });
    return;
  }
  for (const token of splitWords(collapseWhiteSpace(raw))) {
    if (token === ' ') {
      items.push({
        kind: 'space',
        node: textNode,
        chain,
        style,
        text: ' ',
        width: measureTextCached(context, ' ', style, 0),
        contentAscent: spaceBox.ascent,
        contentHeight: spaceBox.height
      });
      continue;
    }
    const box = runBox(style);
    // An explicit line-height adds half-leading around the content area; the
    // line box grows by that, the content area (the painted glyphs) does not.
    // With `normal` the line box is the run's own strut, CJK fallback included.
    const explicit = lineHeightPx(style);
    const strut = explicit == null ? runStrut(style, token) : box;
    let ascent = explicit == null ? strut.ascent : box.ascent;
    let descent = explicit == null ? strut.descent : box.descent;
    if (explicit != null) {
      const half = (explicit - box.height) / 2;
      ascent += half;
      descent += half;
    }
    items.push({
      kind: 'word',
      node: textNode,
      chain,
      style,
      text: token,
      width: measureTextCached(context, token, style, 0),
      ascent,
      descent,
      contentAscent: box.ascent,
      contentHeight: box.height
    });
  }
}

/**
 * The content area of a framed inline box: the tallest font box in its run and
 * that run's ascent.
 *
 * The baseline sits on the *content area*, not on the line box: line-height only
 * positions the line, so measuring the baseline from a line box put a <kbd>
 * 3px above where the browser draws it.
 */
function inlineContentMetrics(node, availableWidth, availableHeight) {
  const inner = [];
  buildInlineItems(
    node._children || [],
    inner,
    [],
    availableWidth,
    String(node._text || ''),
    resolvedTextStyle(node),
    availableHeight
  );
  let area = 0;
  let ascent = 0;
  for (const item of inner) {
    if (item.kind === 'break') continue;
    const boxHeight = item.kind === 'atomic' ? item.height : (item.contentHeight || 0);
    if (boxHeight > area) {
      area = boxHeight;
      ascent = item.kind === 'atomic' ? item.height : (item.contentAscent || 0);
    }
  }
  return { area, ascent };
}

/**
 * Flatten inline content into a stream of leaf items. Inline elements are
 * spliced into the stream (their own items carry them as ancestors); an
 * inline element with a border or padding becomes an atomic box instead.
 */
function buildInlineItems(children, items, chain, availableWidth, ownText, ownStyle, availableHeight) {
  if (ownText) pushTextItems({ _text: ownText }, items, chain, ownStyle);
  for (const child of children) {
    if (!child) continue;
    if (child.nodeType === 3) {
      pushTextItems(child, items, chain);
      continue;
    }
    if (!child.visible) continue;
    if (isForcedBreak(child)) {
      items.push({ kind: 'break', node: child, chain, width: 0 });
      continue;
    }
    const kind = displayKind(child);
    const childStyle = layoutStyleOf(child);
    if (kind === 'inline') {
      const border = borderOf(childStyle, 0);
      const padding = boxOf(childStyle, 'padding', 0);
      const framed = border.top || border.right || border.bottom || border.left
        || padding.top || padding.right || padding.bottom || padding.left;
      if (framed) {
        items.push(makeAtomicItem(
          child,
          chain,
          availableWidth,
          availableHeight,
          inlineContentMetrics(child, availableWidth, availableHeight)
        ));
        continue;
      }
      // A spliced inline box keeps its horizontal margins. Dropping them put a
      // generated `::after` with margin-left: 8px flush against the text before
      // it, while the same margin on a framed inline box was honoured.
      const margin = boxOf(childStyle, 'margin', availableWidth);
      const edge = (width) => {
        if (!(width > 0.01)) return;
        items.push({ kind: 'space', node: child, chain, text: '', width, contentAscent: 0, contentHeight: 0 });
      };
      edge(margin.left);
      buildInlineItems(
        child._children || [],
        items,
        chain.concat([child]),
        availableWidth,
        String(child._text || ''),
        resolvedTextStyle(child),
        availableHeight
      );
      edge(margin.right);
      continue;
    }
    if (kind === 'inline-block' || kind === 'inline-flex' || kind === 'inline-grid') {
      items.push(makeAtomicItem(child, chain, availableWidth, availableHeight));
    }
  }
}

/**
 * `text-indent` of the first line, in pixels. Percentages resolve against the
 * containing block width and em against the element's own font size.
 */
function firstLineIndent(style, referenceWidth) {
  const raw = style && style.textIndent;
  if (raw == null || raw === '' || raw === '0') return 0;
  const resolved = withElementEm(style, () => resolveLength(String(raw), referenceWidth));
  return Number.isFinite(resolved) ? resolved : 0;
}

/**
 * Break the item stream into line boxes. White space collapses, the space at
 * the start of a line is dropped and the space at the end of a line hangs.
 * `firstIndent` narrows the first line, which is how text-indent wraps text one
 * indent earlier.
 */
function buildInlineLines(container, children, style, availableWidth, availableHeight, firstIndent = 0) {
  const items = [];
  buildInlineItems(
    children,
    items,
    [],
    availableWidth,
    String((container && container._text) || ''),
    container ? resolvedTextStyle(container) : null,
    availableHeight
  );
  // `pre` never wraps either; only pre-wrap / break-spaces keep wrapping.
  const nowrap = /^(nowrap|pre)$/i.test(String(style.whiteSpace || 'normal').trim());
  const lines = [];
  let current = [];
  let used = 0;
  let pending = 0;
  let hasSpace = false;
  let lineLimit = Math.max(0, availableWidth - firstIndent);

  const flush = (forced) => {
    if (!current.length && !forced) return;
    lines.push({ items: current, width: used, forced: !!forced });
    current = [];
    used = 0;
    pending = 0;
    hasSpace = false;
    lineLimit = availableWidth;
  };

  for (const item of items) {
    if (item.kind === 'break') {
      flush(current.length ? false : true);
      continue;
    }
    if (item.kind === 'space') {
      if (!current.length) continue;
      current.push(item);
      pending = item.width;
      hasSpace = true;
      continue;
    }
    if (current.length && !nowrap && used + pending + item.width > lineLimit + 0.01) {
      while (current.length && current[current.length - 1].kind === 'space') current.pop();
      flush(false);
    }
    if (hasSpace) {
      used += pending;
      pending = 0;
      hasSpace = false;
    }
    current.push(item);
    used += item.width;
  }
  flush(false);
  return lines;
}

/**
 * -webkit-line-clamp keeps the first N line boxes and drops the rest.
 *
 * It reads the *container's* computed style: the line builder is handed the
 * resolved *text* style (typography only), which never carries the clamp.
 */
function applyLineClamp(lines, container) {
  const clamp = lineClampOf(container ? layoutStyleOf(container) : null);
  if (clamp > 0 && lines.length > clamp) lines.length = clamp;
  return lines;
}

/** -webkit-line-clamp as a positive line count, or 0 when it does not apply. */
function lineClampOf(style) {
  const raw = style && (style.WebkitLineClamp != null ? style.WebkitLineClamp : style.lineClamp);
  const value = Number(String(raw == null ? '' : raw).trim());
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The ascent and descent of a line box, given the strut of its container. */
/**
 * x-height of the line's own font. `strut.xHeight` is measured from the glyphs
 * when the browser host can measure; half the ascent is the fallback.
 */
function lineXHeight(strut) {
  const value = Number(strut && strut.xHeight);
  return Number.isFinite(value) && value > 0 ? value : (Number(strut && strut.ascent) || 0) * 0.5;
}

function lineMetrics(line, strut) {
  let ascent = strut.ascent;
  let descent = strut.descent;
  for (const item of line.items) {
    if (item.kind === 'space') continue;
    if (item.align === 'top') {
      // The box's *top* edge sits on the line top, so it can only extend the
      // line downwards. Raising the ascent instead pushed the baseline down and
      // made a 30px top-aligned badge produce a 35.5px line.
      descent = Math.max(descent, item.height - ascent);
      continue;
    }
    if (item.align === 'bottom') {
      // Mirrored: the bottom edge sits on the line bottom.
      ascent = Math.max(ascent, item.height - descent);
      continue;
    }
    if (item.align === 'middle') {
      // CSS aligns the box to the *line's* baseline plus half the line font's
      // x-height, which is what the reference does with a 48px heading.
      const half = lineXHeight(strut) / 2;
      ascent = Math.max(ascent, half + item.height / 2);
      descent = Math.max(descent, item.height / 2 - half);
      continue;
    }
    ascent = Math.max(ascent, item.ascent);
    descent = Math.max(descent, item.descent);
  }
  // Chromium's line ascent lands on a whole pixel: a 13px/20px strut reports
  // ascent 15, not 15.5, and every glyph on the line follows that baseline. The
  // remainder moves to the descent so the line's height is unchanged.
  const floored = Math.floor(ascent);
  const drop = ascent - floored;
  return { ascent: floored, descent: descent + drop, height: ascent + descent };
}

/** The bounding box of a list of rectangles. */
function unionRects(rects) {
  if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const rect of rects) {
    x0 = Math.min(x0, rect.x);
    y0 = Math.min(y0, rect.y);
    x1 = Math.max(x1, rect.x + rect.w);
    y1 = Math.max(y1, rect.y + rect.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Measure an inline run: the height it takes at a given width and the
 * baseline of its last line box.
 */
function inlineRunMetrics(container, children, style, availableWidth, availableHeight) {
  const lines = applyLineClamp(
    buildInlineLines(container, children, style, availableWidth, availableHeight),
    container
  );
  const strut = strutOf(style);
  let height = 0;
  let lastBaseline = null;
  for (const line of lines) {
    if (!line.items.length) {
      if (line.forced) {
        height += strut.height;
        lastBaseline = height - strut.descent;
      }
      continue;
    }
    const metrics = lineMetrics(line, strut);
    height += metrics.height;
    lastBaseline = height - metrics.descent;
  }
  return { height, lastBaseline, lines };
}

/** The max-content width of an inline run. */
function inlineRunMaxWidth(container, children, style, limit, availableHeight) {
  const items = [];
  buildInlineItems(
    children,
    items,
    [],
    limit,
    String((container && container._text) || ''),
    container ? resolvedTextStyle(container) : null,
    availableHeight
  );
  let width = 0;
  let minWidth = 0;
  for (const item of items) {
    if (item.kind === 'break') continue;
    if (item.kind === 'word') minWidth = Math.max(minWidth, item.width);
    width += item.width;
  }
  // A leading or trailing space hangs and does not count.
  const first = items.find((item) => item.kind !== 'break');
  const last = [...items].reverse().find((item) => item.kind !== 'break');
  if (first && first.kind === 'space') width -= first.width;
  if (last && last.kind === 'space') width -= last.width;
  return { width: Math.max(0, width), minWidth };
}

/**
 * Lay out an inline run inside a block container: build the line boxes, place
 * the items and write the fragment boxes of the text nodes and of the inline
 * elements. Returns the height the run takes.
 */
function layoutInlineRun(container, style, inner, children, context, originX, originY) {
  // The strut and the alignment come from the container's inherited
  // typography, not from its own declarations.
  const textStyle = resolvedTextStyle(container);
  const indent = firstLineIndent(layoutStyleOf(container), inner.w);
  const built = buildInlineLines(container, children, textStyle, inner.w, inner.h, indent);
  const clamp = lineClampOf(layoutStyleOf(container));
  // -webkit-line-clamp keeps N line boxes and ends the last one with '…'.
  // Chrome appends the ellipsis after the line's own text instead of dropping
  // characters to make room (the reference keeps all 16 glyphs and paints the
  // dots past the content edge), so the text run only needs the extra glyph.
  const clamped = clamp > 0 && built.length > clamp;
  const lines = clamped ? built.slice(0, clamp) : built;
  const strut = strutOf(textStyle);
  const align = textAlignOf(textStyle);
  const textParts = new Map();
  const elementFragments = new Map();
  // Baseline of each line box. The painter draws glyphs from it instead of
  // guessing from the line top: canvas `textBaseline: 'top'` is the em box, not
  // the line box, and the difference put a 12px line 4px too high.
  const lineBaselines = new Map();
  let cursorY = originY;

  for (const [lineIndex, line] of lines.entries()) {
    if (!line.items.length) {
      if (line.forced) cursorY += strut.height;
      continue;
    }
    const metrics = lineMetrics(line, strut);
    // text-indent only affects the first line box of the block.
    const lineIndent = lineIndex === 0 ? indent : 0;
    const free = inner.w - line.width - lineIndent;
    let offset = 0;
    if (align === 'center') offset = free / 2;
    else if (align === 'right') offset = free;
    const baseline = cursorY + metrics.ascent;
    lineBaselines.set(lineIndex, baseline);
    let x = originX + offset + lineIndent;
    const lineElements = new Map();
    // `vertical-align: middle` puts an inline box's centre on the baseline plus
    // half the parent's x-height (CSS 2.1 10.8.1). Only atomic boxes honoured it,
    // so a plain <span class=mid> sat on the baseline. The box that gets centred
    // is the whole inline box, so its tallest run sets the area for every item.
    const middleArea = new Map();
    for (const item of line.items) {
      if (item.kind === 'atomic') continue;
      for (const element of item.chain) {
        if (verticalAlignOf(layoutStyleOf(element)) !== 'middle') continue;
        middleArea.set(element, Math.max(middleArea.get(element) || 0, Number(item.contentHeight) || 0));
      }
    }
    const middleY = (chain) => {
      let shifted = null;
      for (const element of chain) {
        const area = middleArea.get(element);
        if (area == null) continue;
        shifted = baseline - lineXHeight(strut) / 2 - area / 2;
      }
      return shifted;
    };

    for (const item of line.items) {
      if (item.kind === 'space') {
        item.x = x;
        item.y = baseline - item.contentAscent;
        const spaceMiddle = middleY(item.chain);
        if (spaceMiddle != null) item.y = spaceMiddle;
        x += item.width;
        continue;
      }
      if (item.kind === 'atomic') {
        const boxWidth = Math.max(0, item.width - item.marginLeft - item.marginRight);
        let y;
        if (item.align === 'top') y = cursorY;
        else if (item.align === 'bottom') y = cursorY + metrics.height - item.height - (item.marginBottom || 0);
        else if (item.align === 'middle') y = baseline - lineXHeight(strut) / 2 - item.height / 2;
        else y = baseline - item.baseline;
        arrange(item.node, x + item.marginLeft, y, boxWidth, item.height, context);
        item.x = x + item.marginLeft;
        item.y = y;
        x += item.width;
        const rect = { x: item.x, y: item.y, w: boxWidth, h: item.height };
        for (const element of item.chain) {
          const list = lineElements.get(element) || [];
          list.push(rect);
          lineElements.set(element, list);
        }
        continue;
      }
      item.x = x;
      item.y = baseline - item.contentAscent;
      const itemMiddle = middleY(item.chain);
      if (itemMiddle != null) item.y = itemMiddle;
      x += item.width;
    }

    for (const item of line.items) {
      if (item.kind === 'break') continue;
      const rect = {
        x: item.x,
        y: item.y,
        w: item.width,
        h: item.kind === 'atomic' ? item.height : item.contentHeight
      };
      if (item.kind === 'word' || item.kind === 'space') {
        const list = textParts.get(item.node) || [];
        list.push({ rect, text: item.text, line: lineIndex });
        textParts.set(item.node, list);
      }
      for (const element of item.chain) {
        const list = lineElements.get(element) || [];
        list.push(rect);
        lineElements.set(element, list);
      }
    }

    for (const [element, rects] of lineElements) {
      const list = elementFragments.get(element) || [];
      list.push(unionRects(rects));
      elementFragments.set(element, list);
    }

    cursorY += metrics.height;
  }

  for (const [node, parts] of textParts) {
    // One fragment per line box: painting a multi-line run as a single fragment
    // drew the whole paragraph as one unwrapped line at the union rect, so any
    // paragraph longer than one line overflowed its box.
    const fragments = [];
    let group = null;
    const flush = () => {
      if (!group) return;
      fragments.push({ ...unionRects(group.rects), text: group.text, line: group.line, baseline: lineBaselines.get(group.line) ?? null });
      group = null;
    };
    for (const part of parts) {
      if (!group || group.line !== part.line) {
        flush();
        group = { line: part.line, rects: [], text: '' };
      }
      group.rects.push(part.rect);
      group.text += part.text;
    }
    flush();
    node._fragments = fragments;
    node.layout = unionRects(fragments);
  }

  if (clamped) {
    // The ellipsis belongs after the last fragment of the last visible line; a
    // line can end a run that a later inline box continues, so the rightmost
    // fragment on that line owns it.
    // textParts holds the per-line *parts*; the fragments the painter reads are
    // the ones just written to `_fragments`.
    let tail = null;
    for (const node of textParts.keys()) {
      const fragments = node._fragments || [];
      const last = fragments[fragments.length - 1];
      if (!last || last.line !== clamp - 1) continue;
      if (!tail || last.x >= tail.x) tail = last;
    }
    if (tail) tail.text += '…';
  }

  for (const [node, fragments] of elementFragments) {
    node._fragments = fragments;
    node.layout = unionRects(fragments);
    const style2 = layoutStyleOf(node);
    node._clip = style2.overflow === 'hidden' || style2.overflow === 'clip';
  }

  return cursorY - originY;
}

/* ------------------------------------------------------------------ */
/* Layout                                                              */
/* ------------------------------------------------------------------ */

function distribute(justify, free, count) {
  if (count <= 0 || free === 0) return { before: 0, between: 0 };
  if (justify === 'center') return { before: free / 2, between: 0 };
  if (justify === 'flex-end' || justify === 'end') return { before: free, between: 0 };
  if (justify === 'space-between') return { before: 0, between: count > 1 ? free / (count - 1) : 0 };
  if (justify === 'space-around') return { before: free / (count * 2), between: free / count };
  return { before: 0, between: 0 };
}

function mirrorAlignment(align) {
  if (align === 'flex-start' || align === 'start') return 'flex-end';
  if (align === 'flex-end' || align === 'end') return 'flex-start';
  return align;
}

function placeAbsolute(node, containing, context = {}) {
  const style = layoutStyleOf(node);
  const margins = boxOf(style, 'margin', containing.w);
  const insets = insetOf(style, containing.w, containing.h);
  const frame = frameOf(style, containing.w);
  const declaredWidth = declaredBorderBox(style, 'w', style.width, containing.w, frame);
  const declaredHeight = declaredBorderBox(style, 'h', style.height, containing.h, frame);
  // An absolutely positioned replaced element sizes from its intrinsic
  // dimensions (CSS 2.1 10.3.8), not from the insets.
  const replaced = intrinsicOf(node);

  let width = declaredWidth ?? 0;
  let height = declaredHeight ?? 0;
  const measuredAbsolute = () => measureNode(node, containing.w, undefined, containing.h);
  // CSS 2.1 10.3.7: with width auto the box fills the containing block only when
  // BOTH insets are set; otherwise it is shrink-to-fit. Filling whenever one side
  // was set stretched a right: 6px badge across the whole card.
  const stretchedWidth = insets.left != null && insets.right != null;
  const stretchedHeight = insets.top != null && insets.bottom != null;
  if (declaredWidth == null) {
    width = replaced || !stretchedWidth
      ? measuredAbsolute().width
      : containing.w - (insets.left ?? 0) - (insets.right ?? 0) - margins.left - margins.right;
  }
  if (declaredHeight == null) {
    height = replaced || !stretchedHeight
      ? measuredAbsolute().height
      : containing.h - (insets.top ?? 0) - (insets.bottom ?? 0) - margins.top - margins.bottom;
  }

  const size = resolveSize(style, width, height, containing.w, containing.h);
  let x;
  if (insets.left != null) x = containing.x + insets.left + margins.left;
  else if (insets.right != null) x = containing.x + containing.w - size.w - insets.right - margins.right;
  else x = containing.x + margins.left;

  let y;
  if (insets.top != null) y = containing.y + insets.top + margins.top;
  else if (insets.bottom != null) y = containing.y + containing.h - size.h - insets.bottom - margins.bottom;
  else y = containing.y + margins.top;

  arrange(node, x, y, size.w, size.h, {
    containing,
    ref: { w: containing.w, h: containing.h },
    isRoot: false,
    availableWidth: size.w || containing.w,
    fixedContaining: context.fixedContaining ?? null,
    viewport: context.viewport ?? { x: 0, y: 0, w: containing.w, h: containing.h }
  });
}

function arrange(node, x, y, width, height, context) {
  const style = layoutStyleOf(node);
  const ref = context.ref;
  const knownWidth = width == null ? null : Math.max(0, width);
  const knownHeight = height == null ? null : Math.max(0, height);

  let size;
  if (knownWidth == null || knownHeight == null) {
    const measured = measureNode(
      node,
      knownWidth == null ? (context.availableWidth ?? 0) : knownWidth,
      knownWidth ?? undefined,
      ref.h
    );
    size = resolveSize(
      style,
      knownWidth == null ? measured.width : knownWidth,
      knownHeight == null ? measured.height : knownHeight,
      ref.w,
      ref.h
    );
  } else {
    size = resolveSize(style, knownWidth, knownHeight, ref.w, ref.h);
  }

  node.layout = { x, y, w: size.w, h: size.h };
  node._clip = style.overflow === 'hidden' || style.overflow === 'clip';

  const padding = boxOf(style, 'padding', size.w);
  const border = borderOf(style, size.w);
  // Exposed to the tree so clientWidth can report the padding box without a
  // second length resolver living in src/ui/tree.js.
  node._frame = {
    paddingTop: padding.top, paddingRight: padding.right,
    paddingBottom: padding.bottom, paddingLeft: padding.left,
    borderTop: border.top, borderRight: border.right,
    borderBottom: border.bottom, borderLeft: border.left
  };

  if (node.nodeType === 3) {
    // A text node can be an anonymous flex or grid item, and then it owns an
    // inline run of its own. Building that run here gives the text line
    // fragments and a real baseline; without them the painter re-wrapped the
    // run against the item width (a 189.2px eyebrow broke into two lines) and
    // drew it from the box top as if that were the baseline, so the whole line
    // painted 9px too high. The holder stands in for the anonymous box and
    // carries the item's resolved typography, so nothing is re-cascaded.
    const parent = node.parentElement;
    const holder = {
      nodeType: 1,
      tagName: 'SPAN',
      style: {},
      _computed: parent ? layoutStyleOf(parent) : {},
      parentElement: parent,
      _children: [node],
      _text: '',
      visible: true,
      // `declaresProperty` resolves the cascade to answer whether this box owns
      // an inherited relative length, and the selector matcher reads these.
      _classes: new Set(),
      id: '',
      className: '',
      attributes: {}
    };
    const box = {
      x: x + border.left + padding.left,
      y: y + border.top + padding.top,
      w: Math.max(0, size.w - border.left - border.right - padding.left - padding.right),
      h: Math.max(0, size.h - border.top - border.bottom - padding.top - padding.bottom)
    };
    layoutInlineRun(holder, null, box, [node], context, box.x, box.y);
    return;
  }
  if (!node.visible) return;
  if (!node._children || !node._children.length) return;
  const inner = {
    x: x + border.left + padding.left,
    y: y + border.top + padding.top,
    w: Math.max(0, size.w - border.left - border.right - padding.left - padding.right),
    h: Math.max(0, size.h - border.top - border.bottom - padding.top - padding.bottom)
  };

  const position = String(style.position || 'static');
  // An absolutely positioned box resolves against the padding box of its
  // containing block, not against the content box.
  const paddingBox = {
    x: x + border.left,
    y: y + border.top,
    w: Math.max(0, size.w - border.left - border.right),
    h: Math.max(0, size.h - border.top - border.bottom)
  };
  const containing = context.isRoot || POSITIONED.has(position) ? paddingBox : context.containing;
  // fixed 忽略 positioned 祖先；只有最近的 transform 祖先（padding box）或视口能当包含块。
  const childFixedContaining = hasTransformContainingBlock(style)
    ? paddingBox
    : (context.fixedContaining ?? null);
  const viewport = context.viewport || {
    x: 0, y: 0,
    w: Math.max(0, Number(context.ref && context.ref.w) || 0),
    h: Math.max(0, Number(context.ref && context.ref.h) || 0)
  };

  const flow = [];
  for (const child of node._children) {
    // Text runs take part in the flow (block rules in a paragraph, flex rules
    // inside a row), so their boxes match where the run is actually painted.
    if (child.nodeType === 3) {
      if (String(child._text || '') !== '') flow.push(child);
      continue;
    }
    if (!child.visible) continue;
    const childPosition = String(layoutStyleOf(child).position || 'static');
    if (childPosition === 'fixed') {
      placeAbsolute(child, childFixedContaining || viewport, {
        fixedContaining: childFixedContaining,
        viewport
      });
    } else if (childPosition === 'absolute') {
      placeAbsolute(child, containing, {
        fixedContaining: childFixedContaining,
        viewport
      });
    } else flow.push(child);
  }

  if (!flow.length) return;

  // `containerIsRoot` lets flex/grid know the viewport is standing in for an
  // auto-height root box, so that height must not be distributed as free space.
  const childContext = {
    containing, ref: { w: inner.w, h: inner.h }, isRoot: false,
    containerIsRoot: context.isRoot === true, availableWidth: inner.w,
    fixedContaining: childFixedContaining, viewport
  };
  const display = outerDisplay(node);
  if (display === 'grid') layoutGrid(node, style, inner, flow, childContext);
  else if (display === 'flex') layoutFlex(node, style, inner, flow, childContext);
  else if (display === 'table') layoutTable(node, style, inner, flow, childContext);
  else layoutBlock(node, style, inner, flow, childContext);
}

function layoutBlock(node, style, inner, flow, context) {
  const gap = num(gapPair(style).row, inner.h, 0);
  // The container's own edges decide whether a child margin can escape it.
  const through = marginsCollapseThrough(node, style);
  let cursor = inner.y;
  let seen = 0;
  let seenBlock = false;
  // Floats stack along the current line and never advance the block cursor;
  // the clear property is what moves later blocks below them (CSS 2.1 9.5).
  let floatLeft = 0;
  let floatRight = 0;
  let floatTop = inner.y;
  let floatBottom = null;
  // Margin of the previous in-flow block. Adjacent vertical margins collapse to
  // their maximum (CSS 2.1 8.3.1); adding them moved every following block down
  // by the smaller margin (a 16px paragraph gap became 32px).
  let previousBottom = null;
  for (const segment of blockSegments(flow)) {
    if (segment.type === 'inline') {
      // An anonymous block box: the inline run forms one line box sequence.
      const height = layoutInlineRun(node, style, inner, segment._children, context, inner.x, cursor);
      cursor += height + (seen ? gap : 0);
      seen++;
      previousBottom = 0;
      continue;
    }
    const child = segment.node;
    const childStyle = layoutStyleOf(child);
    const margin = boxOf(childStyle, 'margin', inner.w);
    const auto = autoSides(childStyle, 'margin');
    const frame = frameOf(childStyle, inner.w);
    const declaredWidth = declaredBorderBox(childStyle, 'w', childStyle.width, inner.w, frame);
    // A block-level replaced element with width:auto uses its intrinsic width
    // instead of filling the container (CSS 2.1 10.3.2).
    const replaced = intrinsicOf(child);
    const width = declaredWidth != null
      ? declaredWidth
      : ((replaced || shrinkToFitBlock(child))
        ? measureNode(child, inner.w, undefined, inner.h).width
        : Math.max(0, inner.w - margin.left - margin.right));
    const measured = measureNode(child, width, width, inner.h);
    // max-width / min-width clamp the used width; the height has to be measured
    // again at that width, or a wrapped paragraph reports a single line.
    const usedWidth = measured.width;
    const atWidth = usedWidth !== width ? measureNode(child, usedWidth, usedWidth, inner.h) : measured;
    const declaredHeight = declaredBorderBox(childStyle, 'h', childStyle.height, inner.h, frame);
    const height = declaredHeight != null ? declaredHeight : atWidth.height;
    // Auto margins absorb the free space left by a used width (CSS 2.1 10.3.3):
    // a max-width box with margin:auto is centred even though width is auto.
    let offsetX = inner.x + margin.left;
    if (auto.left || auto.right) {
      const free = Math.max(0, inner.w - usedWidth - margin.left - margin.right);
      if (auto.left && auto.right) offsetX += free / 2;
      else if (auto.left) offsetX += free;
    }
    const floatSide = String(childStyle.float || 'none').trim().toLowerCase();
    if (floatSide === 'left' || floatSide === 'right') {
      const y = floatBottom == null ? cursor : floatTop;
      const x = floatSide === 'left'
        ? inner.x + floatLeft + margin.left
        : inner.x + inner.w - floatRight - margin.right - usedWidth;
      arrange(child, x, y, usedWidth, height, context);
      if (floatSide === 'left') floatLeft += usedWidth + margin.left + margin.right;
      else floatRight += usedWidth + margin.left + margin.right;
      floatTop = floatBottom == null ? y : Math.min(floatTop, y);
      floatBottom = floatBottom == null ? y + height : Math.max(floatBottom, y + height);
      continue;
    }
    const clearSide = String(childStyle.clear || 'none').trim().toLowerCase();
    if (clearSide !== 'none' && floatBottom != null) {
      cursor = Math.max(cursor, floatBottom);
      floatLeft = 0;
      floatRight = 0;
      floatTop = cursor;
      floatBottom = null;
    }

    // Vertical margins collapse: adjacent siblings share the larger one, and a
    // container with no top edge lets its first child's margin escape, so the
    // gap before this block is the collapsed margin, not the declared one.
    const collapsed = collapsedMargins(child, inner.w);
    // The root's own position does not come from its margin, so an escaped
    // margin would simply vanish there; a positioned or floated box establishes
    // its own formatting context. Both keep the child's margin inside.
    const escapeTop = through && !seenBlock && !context.containerIsRoot;
    const top = escapeTop ? 0 : collapsed.top;
    const collapsing = previousBottom != null && gap === 0;
    const gapBefore = collapsing
      ? Math.max(previousBottom, top)
      : (previousBottom ?? 0) + top;
    arrange(child, offsetX, cursor + gapBefore + (seen ? gap : 0), usedWidth, height, context);
    cursor += gapBefore + height;
    previousBottom = collapsed.bottom;
    seen++;
    seenBlock = true;
  }
}

/* ------------------------------------------------------------------ */
/* Table layout (display: table / table-row / table-cell)              */
/* ------------------------------------------------------------------ */

/**
 * The rows of a table box, each with its cells.
 *
 * CSS 2.1 17.2.1 wraps structure that does not match the table model in
 * anonymous boxes: a `table-row-group` is see-through, a block child of the
 * table becomes a row of one cell. Without that, a table whose rows forgot
 * `display: table-row` would drop its content entirely.
 */
function tableRows(node, flow) {
  const source = flow || (node._children || []);
  const rows = [];
  for (const child of source) {
    if (child.nodeType === 3) continue;
    if (!child.visible) continue;
    const kind = displayKind(child);
    if (kind === 'table-row') {
      rows.push({ node: child, cells: tableCells(child) });
      continue;
    }
    if (kind === 'table-row-group') {
      for (const inner of tableRows(child, null)) rows.push(inner);
      continue;
    }
    // Everything else gets its own anonymous row of one cell. Chrome wraps the
    // child in an anonymous cell too, so it keeps its own width instead of being
    // stretched to the column: two block children of a table stack vertically.
    rows.push({ node: null, cells: [{ node: child, anonymous: kind !== 'table-cell' }] });
  }
  return rows;
}

/** The cells of one row. A non-cell child becomes an anonymous cell. */
function tableCells(rowNode) {
  const cells = [];
  for (const child of rowNode._children || []) {
    if (child.nodeType === 3) continue;
    if (!child.visible) continue;
    cells.push({ node: child, anonymous: displayKind(child) !== 'table-cell' });
  }
  return cells;
}

/**
 * The narrowest a column may get: the cell frame plus the widest block child.
 *
 * Chrome uses min-content here. measureNode().minWidth cannot serve as that
 * floor: when a width is declared it equals the used width, so a 120px cell
 * became immovable and three of them overflowed a 360px table. A declared
 * child size is a hard floor; a text-only cell falls back to its padding.
 */
function tableCellFloor(cellNode, reference) {
  const style = layoutStyleOf(cellNode);
  const padding = boxOf(style, 'padding', reference);
  const border = borderOf(style, reference);
  let inner = 0;
  for (const child of cellNode._children || []) {
    if (child.nodeType !== 1 || !child.visible) continue;
    if (isInlineLevel(child)) continue;
    const margin = itemMargin(child, 0);
    const size = measureNode(child, 0);
    inner = Math.max(inner, Math.min(size.width, size.minWidth) + margin.left + margin.right);
  }
  return padding.left + padding.right + border.left + border.right + inner;
}

/** Max border-box width and the narrowest usable width per column. */
function tableColumnWidths(rows, limit) {
  const count = rows.reduce((max, row) => Math.max(max, row.cells.length), 0);
  const widths = new Array(count).fill(0);
  const mins = new Array(count).fill(0);
  for (const row of rows) {
    row.cells.forEach((cell, index) => {
      const bound = limit > 0 ? limit : 0;
      const size = measureNode(cell.node, bound);
      widths[index] = Math.max(widths[index], size.width);
      mins[index] = Math.max(mins[index], tableCellFloor(cell.node, bound));
    });
  }
  return { widths, mins };
}

/**
 * Auto table layout: when the table content width differs from the sum of the
 * column max widths, the difference is shared in proportion to those widths
 * (CSS 2.1 17.5.2.2), so `width: 300px` on the table still holds.
 */
function tableFittedWidths(widths, contentWidth, mins) {
  const sum = widths.reduce((total, value) => total + value, 0);
  if (!(contentWidth > 0) || sum <= 0) return widths;
  if (Math.abs(sum - contentWidth) < 0.01) return widths;
  const scale = contentWidth / sum;
  // Shrinking never goes under a column's min-content width: a cell may not
  // squeeze past what its content needs.
  if (scale < 1 && mins) return widths.map((value, index) => Math.max(mins[index] || 0, value * scale));
  return widths.map((value) => value * scale);
}

/**
 * The width a cell is laid out at: the column width, except for an anonymous
 * cell, whose child keeps its own width inside the column.
 */
function tableCellWidth(cell, columnWidth) {
  if (!cell.anonymous) return columnWidth;
  return Math.min(columnWidth, measureNode(cell.node, columnWidth).width);
}

/** Row height: the tallest cell, laid out at its column width. */
function tableRowHeight(row, widths) {
  let height = 0;
  for (let index = 0; index < row.cells.length; index++) {
    const cell = row.cells[index];
    const width = tableCellWidth(cell, widths[index] == null ? 0 : widths[index]);
    const size = measureNode(cell.node, width, width);
    height = Math.max(height, size.height);
  }
  return height;
}

function tableContentHeight(rows, widths) {
  let height = 0;
  for (const row of rows) height += tableRowHeight(row, widths);
  return height;
}

/**
 * Columns and rows of one table. `contentWidth` is the width the table was
 * given; passing 0 asks for the max-content columns instead.
 */
function tablePlan(node, flow, contentWidth, limit) {
  const rows = tableRows(node, flow);
  const measured = tableColumnWidths(rows, limit == null ? contentWidth : limit);
  return {
    rows,
    widths: tableFittedWidths(measured.widths, contentWidth, measured.mins),
    maxWidths: measured.widths,
    minWidths: measured.mins
  };
}

/** Distance from a cell's border-box top to the bottom of its content. */
function tableCellAscender(cell, columnWidth) {
  const width = tableCellWidth(cell, columnWidth);
  const style = layoutStyleOf(cell.node);
  const padding = boxOf(style, 'padding', width);
  const border = borderOf(style, width);
  const size = measureNode(cell.node, width, width);
  const content = Math.max(0, size.height - padding.top - padding.bottom - border.top - border.bottom);
  return border.top + padding.top + content;
}

/**
 * Shift a laid-out subtree down by `dy`.
 *
 * A table cell aligns its content, not its box: the box already fills the row,
 * so `vertical-align` moves what is inside it. Text fragments carry their own
 * boxes and move with it.
 */
function shiftSubtree(node, dy) {
  if (!(Math.abs(dy) > 0.001)) return;
  for (const child of node._children || []) {
    if (child.layout) child.layout.y += dy;
    if (Array.isArray(child._fragments)) {
      for (const fragment of child._fragments) fragment.y += dy;
    }
    shiftSubtree(child, dy);
  }
}

/** How far a cell's content sits from the top of its row. */
function tableCellOffset(cell, columnWidth, rowHeight, baseline) {
  const width = tableCellWidth(cell, columnWidth);
  const style = layoutStyleOf(cell.node);
  const align = String(style.verticalAlign || 'baseline');
  const size = measureNode(cell.node, width, width);
  if (align === 'top' || align === 'text-top') return 0;
  if (align === 'middle' || align === 'center') return Math.max(0, (rowHeight - size.height) / 2);
  if (align === 'bottom' || align === 'text-bottom') return Math.max(0, rowHeight - size.height);
  // `baseline` is the initial value for a table cell: the cells of one row share
  // a baseline, so a shorter cell pushes its content down until its last block
  // sits on that baseline.
  return Math.max(0, baseline - tableCellAscender(cell, columnWidth));
}

function layoutTable(node, style, inner, flow, context) {
  const plan = tablePlan(node, flow, inner.w, inner.w);
  const total = plan.widths.reduce((sum, value) => sum + value, 0);
  let cursor = inner.y;
  for (const row of plan.rows) {
    const height = tableRowHeight(row, plan.widths);
    // The row's baseline is the lowest content bottom of its cells.
    let baseline = 0;
    row.cells.forEach((cell, index) => {
      const columnWidth = index < plan.widths.length ? plan.widths[index] : 0;
      baseline = Math.max(baseline, tableCellAscender(cell, columnWidth));
    });
    // The row box itself has a rect the verifier compares, so it is placed
    // before its cells; laying it out first also gives its background a box.
    if (row.node) arrange(row.node, inner.x, cursor, total, height, context);
    let x = inner.x;
    row.cells.forEach((cell, index) => {
      const columnWidth = index < plan.widths.length ? plan.widths[index] : 0;
      arrange(cell.node, x, cursor, tableCellWidth(cell, columnWidth), height, context);
      shiftSubtree(cell.node, tableCellOffset(cell, columnWidth, height, baseline));
      x += columnWidth;
    });
    cursor += height;
  }
}
function layoutFlex(node, style, inner, flow, context) {
  const direction = String(style.flexDirection || 'row');
  const column = direction === 'column' || direction === 'column-reverse';
  const wrap = style.flexWrap === 'wrap' ? 'wrap' : style.flexWrap === 'wrap-reverse' ? 'wrap-reverse' : 'nowrap';
  const mainSize = column ? inner.h : inner.w;
  const crossSize = column ? inner.w : inner.h;
  const pair = gapPair(style);
  const gap = num(column ? pair.row : pair.column, mainSize, 0);
  const gapCross = num(column ? pair.column : pair.row, crossSize, 0);

  const items = [];
  for (const child of flow) {
    // White space alone never becomes an anonymous flex item.
    if (child.nodeType === 3 && !String(child._text || '').trim()) continue;
    const childStyle = layoutStyleOf(child);
    const margins = boxOf(childStyle, 'margin', mainSize);
    const grow = Number(childStyle.flexGrow ?? (typeof childStyle.flex === 'number' ? childStyle.flex : 0)) || 0;
    // flex-shrink defaults to 1: an overflowing item gives space back unless the
    // author opts out with flex-shrink: 0 (CSS Flexbox 7.1).
    const shrink = childStyle.flexShrink != null ? Math.max(0, Number(childStyle.flexShrink) || 0) : 1;
    const frame = frameOf(childStyle, mainSize);
    const mainRaw = column ? flexBasisRaw(childStyle, 'height') : flexBasisRaw(childStyle, 'width');
    let main = declaredBorderBox(childStyle, column ? 'h' : 'w', mainRaw, mainSize, frame);
    if (main == null) {
      // The available width of an item is the cross axis: measuring a column
      // item against the container height wraps its text into extra lines.
      const intrinsic = column
        ? measureNode(child, crossSize, undefined, mainSize)
        : measureNode(child, mainSize, undefined, crossSize);
      main = column ? intrinsic.height : intrinsic.width;
    }
    const crossRaw = column ? childStyle.width : childStyle.height;
    let cross = declaredBorderBox(childStyle, column ? 'w' : 'h', crossRaw, crossSize, frame);
    main = clampDim(childStyle, column ? 'h' : 'w', Math.max(0, main), mainSize);
    if (cross != null) cross = clampDim(childStyle, column ? 'w' : 'h', Math.max(0, cross), crossSize);
    const auto = autoSides(childStyle, 'margin');
    items.push({
      child,
      childStyle,
      margins,
      grow,
      shrink,
      main,
      cross,
      autoMainStart: column ? auto.top : auto.left,
      autoMainEnd: column ? auto.bottom : auto.right,
      autoCrossStart: column ? auto.left : auto.top,
      autoCrossEnd: column ? auto.right : auto.bottom,
      marginMain: column ? margins.top + margins.bottom : margins.left + margins.right,
      marginCross: column ? margins.left + margins.right : margins.top + margins.bottom,
      order: Number(childStyle.order ?? 0) || 0
    });
  }

  // `order` reorders the items inside their line (negatives first) and document
  // order stays the tiebreaker (CSS Flexbox 5.4). Without this a row kept its
  // source order, so `order: -1` painted last instead of first.
  if (items.length > 1) {
    items.forEach((item, index) => { item._index = index; });
    items.sort((a, b) => (a.order - b.order) || (a._index - b._index));
  }

  const intrinsicCross = (item) => {
    const size = column
      ? measureNode(item.child, crossSize, undefined, mainSize)
      : measureNode(item.child, item.main, item.main, crossSize);
    return column ? size.width : size.height;
  };

  const lines = [];
  if (wrap === 'nowrap') {
    lines.push({ items, cross: crossSize, fixed: true });
  } else {
    let current = [];
    let used = 0;
    for (const item of items) {
      const outer = Math.max(0, item.main) + item.marginMain;
      if (current.length && used + gap + outer > mainSize + 1e-6) {
        lines.push({ items: current });
        current = [];
        used = 0;
      }
      used += (current.length ? gap : 0) + outer;
      current.push(item);
    }
    if (current.length) lines.push({ items: current });
    for (const line of lines) {
      let cross = 0;
      for (const item of line.items) {
        const value = item.cross == null ? intrinsicCross(item) : item.cross;
        cross = Math.max(cross, Math.max(0, value) + item.marginCross);
      }
      line.cross = cross;
    }
  }

  const mirrored = wrap === 'wrap-reverse';
  const declaredAlign = String(style.alignContent || 'stretch');
  const alignContent = mirrored ? mirrorAlignment(declaredAlign) : declaredAlign;
  const totalCross = lines.reduce((sum, line) => sum + line.cross, 0) + gapCross * Math.max(0, lines.length - 1);
  // The viewport stands in for an *auto-height* root box (the body of a page that
  // never sets `height`), so that height is not free space to distribute. A root
  // that declares a height is still definite and packs its lines normally.
  // An auto-height root is only as tall as its lines, so it has no free cross space
  // to distribute. The runtime marks the height it pins to the viewport, which is
  // not an author declaration and must not be treated as definite.
  const rootIsIndefinite = context.containerIsRoot === true && node._viewportPinnedHeight === true;
  const freeCross = rootIsIndefinite ? 0 : crossSize - totalCross;
  let crossOffset = 0;
  let crossBetween = 0;
  let crossStretch = 0;
  if (freeCross > 0 && lines.length) {
    if (alignContent === 'center') crossOffset = freeCross / 2;
    else if (alignContent === 'flex-end' || alignContent === 'end') crossOffset = freeCross;
    else if (alignContent === 'space-between') crossBetween = lines.length > 1 ? freeCross / (lines.length - 1) : 0;
    else if (alignContent === 'space-around') {
      crossOffset = freeCross / (2 * lines.length);
      crossBetween = freeCross / lines.length;
    } else if (alignContent === 'space-evenly') {
      crossOffset = freeCross / (lines.length + 1);
      crossBetween = freeCross / (lines.length + 1);
    } else if (alignContent === 'stretch') {
      crossStretch = freeCross / lines.length;
    }
  }

  const ordered = mirrored ? [...lines].reverse() : lines;
  const alignItems = String(style.alignItems || 'stretch');
  const crossStart = column ? inner.x : inner.y;
  const justify = style.justifyContent;
  let lineCursor = crossStart + crossOffset;

  for (const line of ordered) {
    const lineCross = line.fixed ? line.cross : line.cross + crossStretch;
    let growSum = 0;
    let consumed = gap * Math.max(0, line.items.length - 1);
    for (const item of line.items) {
      growSum += item.grow;
      consumed += Math.max(0, item.main) + item.marginMain;
    }
    if (growSum > 0 && mainSize > consumed) {
      const free = mainSize - consumed;
      for (const item of line.items) {
        if (item.grow <= 0) continue;
        item.main = clampDim(item.childStyle, column ? 'h' : 'w', Math.max(0, item.main) + (free * item.grow) / growSum, mainSize);
      }
      consumed = gap * Math.max(0, line.items.length - 1);
      for (const item of line.items) consumed += Math.max(0, item.main) + item.marginMain;
    }

    // Negative free space is distributed over the *scaled* shrink factors
    // (flex-shrink × base size), never below an item's minimum size.
    if (consumed > mainSize) {
      let scaledSum = 0;
      for (const item of line.items) scaledSum += item.shrink * Math.max(0, item.main);
      if (scaledSum > 0) {
        const overflow = consumed - mainSize;
        for (const item of line.items) {
          const scaled = item.shrink * Math.max(0, item.main);
          if (scaled <= 0) continue;
          const floor = lengthAgainst(
            column ? item.childStyle.minHeight : item.childStyle.minWidth,
            column ? mainSize : mainSize
          ) ?? 0;
          const next = Math.max(floor, Math.max(0, item.main) - (overflow * scaled) / scaledSum);
          item.main = clampDim(item.childStyle, column ? 'h' : 'w', next, mainSize);
        }
        consumed = gap * Math.max(0, line.items.length - 1);
        for (const item of line.items) consumed += Math.max(0, item.main) + item.marginMain;
      }
    }

    // Auto margins take the free space before justify-content does (CSS Flexbox 8.1).
    let autoMainCount = 0;
    for (const item of line.items) {
      if (item.autoMainStart) autoMainCount++;
      if (item.autoMainEnd) autoMainCount++;
    }
    const freeMain = Math.max(0, mainSize - consumed);
    const autoMainShare = autoMainCount > 0 ? freeMain / autoMainCount : 0;
    const spacing = autoMainCount > 0
      ? { before: 0, between: 0 }
      : distribute(justify, freeMain, line.items.length);
    let cursor = (column ? inner.y : inner.x) + spacing.before;

    for (const item of line.items) {
      const alignSelf = item.childStyle.alignSelf;
      const align = alignSelf && alignSelf !== 'auto' ? String(alignSelf) : alignItems;
      const hasAutoCross = item.autoCrossStart || item.autoCrossEnd;
      let cross = item.cross;
      if (cross == null) {
        if (align === 'stretch' && !hasAutoCross) cross = Math.max(0, lineCross - item.marginCross);
        else cross = intrinsicCross(item);
      }
      const crossBefore = item.autoCrossStart ? 0 : (column ? item.margins.left : item.margins.top);
      const crossAfter = item.autoCrossEnd ? 0 : (column ? item.margins.right : item.margins.bottom);
      const boxCross = cross + crossBefore + crossAfter;
      let offset = 0;
      if (hasAutoCross) {
        const free = Math.max(0, lineCross - boxCross);
        if (item.autoCrossStart && item.autoCrossEnd) offset = free / 2;
        else if (item.autoCrossEnd) offset = free;
      } else if (align === 'center') offset = (lineCross - boxCross) / 2;
      else if (align === 'flex-end' || align === 'end') offset = lineCross - boxCross;

      const main = Math.max(0, item.main);
      const mainBefore = item.autoMainStart ? autoMainShare : (column ? item.margins.top : item.margins.left);
      const mainAfter = item.autoMainEnd ? autoMainShare : (column ? item.margins.bottom : item.margins.right);
      const crossPosition = lineCursor + offset;
      if (column) {
        arrange(item.child, crossPosition + crossBefore, cursor + mainBefore, cross, main, context);
      } else {
        arrange(item.child, cursor + mainBefore, crossPosition + crossBefore, main, cross, context);
      }
      cursor += mainBefore + main + mainAfter + gap + spacing.between;
    }

    lineCursor += lineCross + gapCross + crossBetween;
  }
}

function resolveItemsAlign(style, axis) {
  const place = style.placeItems != null ? String(style.placeItems).trim().split(/\s+/) : null;
  const direct = axis === 'column' ? style.justifyItems : style.alignItems;
  if (direct != null) return String(direct);
  if (place && place.length) {
    if (place.length > 1) return String(axis === 'column' ? place[1] : place[0]);
    return String(place[0]);
  }
  return 'stretch';
}

function layoutGrid(node, style, inner, flow, context) {
  const columnTracks = parseTrackList(style.gridTemplateColumns) || [{ min: 'auto', max: 'auto' }];
  const rowTracks = parseTrackList(style.gridTemplateRows);
  const gap = gridGap(style, inner.w);
  const items = flow
    .filter((child) => child.nodeType !== 3 || String(child._text || '').trim())
    .map((child) => ({ node: child, text: null }));
  const placed = placeGridItems(items, columnTracks.length);
  const columns = solveGridColumns(columnTracks, placed, inner.w, gap.column);
  const justifyColumns = resolveItemsAlign(style, 'column');
  const rows = solveGridRows(rowTracks, placed, columns, inner.w, gap.row, justifyColumns === 'stretch' || justifyColumns === 'normal');

  // CSS grid treats align-content: normal as stretch: auto rows share the free
  // space left by a definite container height.
  const totalRows = rows.reduce((sum, size) => sum + size, 0) + gap.row * Math.max(0, rows.length - 1);
  const alignContent = String(style.alignContent || 'stretch');
  const freeRows = inner.h - totalRows;
  let rowOffset = 0;
  if (freeRows > 0 && rows.length) {
    const autoRows = [];
    for (let index = 0; index < rows.length; index++) {
      const track = rowTracks && rowTracks[index];
      if (!track || isAutoTrack(track)) autoRows.push(index);
    }
    if ((alignContent === 'stretch' || alignContent === 'normal') && autoRows.length) {
      const extra = freeRows / autoRows.length;
      for (const index of autoRows) rows[index] += extra;
    } else if (alignContent === 'center') rowOffset = freeRows / 2;
    else if (alignContent === 'flex-end' || alignContent === 'end') rowOffset = freeRows;
  }

  const columnStart = [];
  let cursor = inner.x;
  for (let index = 0; index < columns.length; index++) {
    columnStart.push(cursor);
    cursor += columns[index] + gap.column;
  }
  const rowStart = [];
  cursor = inner.y + rowOffset;
  for (let index = 0; index < rows.length; index++) {
    rowStart.push(cursor);
    cursor += rows[index] + gap.row;
  }

  const justifyItems = resolveItemsAlign(style, 'column');
  const alignItems = resolveItemsAlign(style, 'row');

  for (const entry of placed) {
    const child = entry.item.node;
    const childStyle = layoutStyleOf(child);
    const areaX = columnStart[entry.column] ?? inner.x;
    const areaY = rowStart[entry.row] ?? inner.y;
    let areaWidth = 0;
    for (let c = entry.column; c < entry.column + entry.columnSpan; c++) areaWidth += columns[c] ?? 0;
    areaWidth += gap.column * Math.max(0, entry.columnSpan - 1);
    let areaHeight = 0;
    for (let r = entry.row; r < entry.row + entry.rowSpan; r++) areaHeight += rows[r] ?? 0;
    areaHeight += gap.row * Math.max(0, entry.rowSpan - 1);

    const margin = boxOf(childStyle, 'margin', areaWidth);
    const frame = frameOf(childStyle, areaWidth);
    const declaredWidth = declaredBorderBox(childStyle, 'w', childStyle.width, areaWidth, frame);
    const declaredHeight = declaredBorderBox(childStyle, 'h', childStyle.height, areaHeight, frame);
    const justify = justifyItems === 'normal' ? 'stretch' : justifyItems;
    const align = alignItems === 'normal' ? 'stretch' : alignItems;
    const stretchedWidth = Math.max(0, areaWidth - margin.left - margin.right);
    // A stretched item wraps its content at the final width, not at its
    // shrink-to-fit width, so the height has to be measured with that width.
    const forcedWidth = declaredWidth ?? (justify === 'stretch' ? stretchedWidth : undefined);
    const measured = declaredWidth != null && declaredHeight != null
      ? { width: declaredWidth, height: declaredHeight }
      : measureNode(child, areaWidth, forcedWidth, areaHeight);

    let width;
    let height;
    if (declaredWidth != null) width = declaredWidth;
    else if (justify === 'stretch') width = stretchedWidth;
    else width = Math.min(measured.width, stretchedWidth);

    if (declaredHeight != null) height = declaredHeight;
    else if (align === 'stretch') height = Math.max(0, areaHeight - margin.top - margin.bottom);
    else height = measured.height;

    let x = areaX + margin.left;
    if (justify !== 'stretch') {
      const free = areaWidth - margin.left - margin.right - width;
      if (justify === 'center') x = areaX + margin.left + free / 2;
      else if (justify === 'flex-end' || justify === 'end') x = areaX + margin.left + free;
    }
    let y = areaY + margin.top;
    if (align !== 'stretch') {
      const free = areaHeight - margin.top - margin.bottom - height;
      if (align === 'center') y = areaY + margin.top + free / 2;
      else if (align === 'flex-end' || align === 'end') y = areaY + margin.top + free;
    }

    arrange(child, x, y, width, height, context);
  }
}

/**
 * Lay out a node tree in place: writes node.layout = {x, y, w, h} and sets
 * node._clip for overflow: hidden.
 */
export function layoutTree(root, viewport) {
  const width = Math.max(0, Number(viewport && viewport.width) || 0);
  const height = Math.max(0, Number(viewport && viewport.height) || 0);
  const rootFont = resolveFontSize(root ? layoutStyleOf(root).fontSize : 16);
  setLengthContext({ vw: width, vh: height, rem: Number.isFinite(rootFont) && rootFont > 0 ? rootFont : 16 });
  measureCache = new WeakMap();
  try {
    arrange(root, 0, 0, width, height, {
      containing: null,
      ref: { w: width, h: height },
      isRoot: true,
      availableWidth: width,
      fixedContaining: null,
      viewport: { x: 0, y: 0, w: width, h: height }
    });
  } finally {
    measureCache = null;
  }
  // Layout only clears the layout flag: a pending repaint must survive a
  // forced synchronous layout pass.
  if (root.dirty) root.dirty.layout = false;
  return root;
}

/**
 * LayoutBackend implementation (see docs/CONTRACTS.md 2.3).
 * update/insert/remove mutate the tree through the backend so callers do not
 * need a second view of the document.
 */
export function createJsBackend(options = {}) {
  let root = null;
  let index = null;
  const pending = [];

  function ensureIndex() {
    if (index) return index;
    index = new Map();
    const visit = (node) => {
      if (node.id) index.set(String(node.id), node);
      for (const child of node._children || []) visit(child);
    };
    if (root) visit(root);
    return index;
  }

  function find(id) {
    if (id == null || id === '') return null;
    if (root && String(root.id) === String(id)) return root;
    return ensureIndex().get(String(id)) || null;
  }

  function flush() {
    if (!pending.length) return;
    for (const operation of pending.splice(0)) {
      if (operation.type === 'update') {
        const node = find(operation.id);
        if (node && operation.patch) Object.assign(node.style, operation.patch);
      } else if (operation.type === 'insert') {
        const parent = operation.parentId == null ? root : find(operation.parentId);
        if (parent && operation.node) parent.appendChild(operation.node);
        index = null;
      } else if (operation.type === 'remove') {
        const node = find(operation.id);
        if (node && node.parentElement) node.parentElement.removeChild(node);
        index = null;
      }
    }
  }

  return {
    kind: 'js',
    ready: true,
    init() { return Promise.resolve(); },
    mount(node) {
      root = node || null;
      index = null;
    },
    update(id, patch) {
      pending.push({ type: 'update', id, patch });
    },
    insert(parentId, node) {
      pending.push({ type: 'insert', parentId, node });
    },
    remove(id) {
      pending.push({ type: 'remove', id });
    },
    compute(viewport) {
      if (!root) return;
      flush();
      layoutTree(root, viewport);
    },
    rect(id) {
      const node = find(id);
      if (!node) return { x: 0, y: 0, width: 0, height: 0 };
      const { x, y, w, h } = node.layout;
      return { x, y, width: w, height: h };
    },
    dispose() {
      root = null;
      index = null;
      pending.length = 0;
    }
  };
}

export default createJsBackend;
