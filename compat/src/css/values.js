/**
 * CSS value parsing/coercion shared by the build-time compiler and the
 * runtime computed-style layer.
 *
 * Everything here is pure: no DOM, no platform access. Lengths become numbers
 * (px), percentages stay strings ("12.5%"), "auto" stays "auto".
 */

const MATH_FUNCTION_RE = /^(calc|min|max|clamp)\(/i;
/** 表达式里出现这些单位就说明它依赖运行时，构建期不能求值。 */
const RUNTIME_UNIT_RE = /(?:\d|\.)(?:vw|vh|vmin|vmax|rem|em|%)/i;
const LENGTH_UNITS = new Set(['px', '%', 'em', 'rem', 'vw', 'vh', 'vmin', 'vmax']);

/** Split on a separator while ignoring separators inside (), [] and strings. */
export function splitTopLevel(text, separator = ',') {
  const parts = [];
  let depth = 0;
  let quote = '';
  let buffer = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote) {
      buffer += char;
      if (char === quote && text[index - 1] !== '\\') quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
    if (char === separator && depth === 0) {
      parts.push(buffer.trim());
      buffer = '';
      continue;
    }
    buffer += char;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts;
}

/** Split a selector list on top level commas. */
export function splitSelectorList(text) {
  return splitTopLevel(text, ',').filter(Boolean);
}

function tokenizeMath(source) {
  const tokens = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) { index++; continue; }
    if (char === '(') { tokens.push({ type: 'open' }); index++; continue; }
    if (char === ')') { tokens.push({ type: 'close' }); index++; continue; }
    if (char === ',') { tokens.push({ type: 'comma' }); index++; continue; }
    if (char === '+' || char === '-' || char === '*' || char === '/') {
      tokens.push({ type: 'op', value: char });
      index++;
      continue;
    }
    const number = /^(?:\d+\.?\d*|\.\d+)/.exec(source.slice(index));
    if (number) {
      let cursor = index + number[0].length;
      const unit = /^(px|%|em|rem|vw|vh|vmin|vmax|deg|rad|turn|s|ms)/i.exec(source.slice(cursor));
      const suffix = unit ? unit[1].toLowerCase() : '';
      if (unit) cursor += unit[1].length;
      tokens.push({ type: 'number', value: parseFloat(number[0]), unit: suffix });
      index = cursor;
      continue;
    }
    const fn = /^([a-z-]+)\s*\(/i.exec(source.slice(index));
    if (fn) {
      tokens.push({ type: 'func', name: fn[1].toLowerCase() });
      index += fn[0].length - 1; // leave the "(" for the next iteration
      continue;
    }
    tokens.push({ type: 'unknown', value: char });
    index++;
  }
  return tokens;
}

function unitToPx(value, unit, context) {
  switch (unit) {
    case '':
    case 'px':
      return value;
    case '%':
      return null; // depends on layout, cannot be resolved at build time
    case 'vw':
      return context.width != null ? (value * context.width) / 100 : null;
    case 'vh':
      return context.height != null ? (value * context.height) / 100 : null;
    case 'vmin':
      return context.min != null ? (value * context.min) / 100 : null;
    case 'vmax':
      return context.max != null ? (value * context.max) / 100 : null;
    case 'rem':
      return value * (context.rootFontSize ?? 16);
    case 'em':
      return context.fontSize != null ? value * context.fontSize : null;
    default:
      return null; // angles/time are not lengths
  }
}

function parseSum(tokens, state, context) {
  let left = parseProduct(tokens, state, context);
  while (left != null && state.index < tokens.length) {
    const token = tokens[state.index];
    if (token.type !== 'op' || (token.value !== '+' && token.value !== '-')) break;
    state.index++;
    const right = parseProduct(tokens, state, context);
    if (right == null) return null;
    left = token.value === '+' ? left + right : left - right;
  }
  return left;
}

function parseProduct(tokens, state, context) {
  let left = parseUnary(tokens, state, context);
  while (left != null && state.index < tokens.length) {
    const token = tokens[state.index];
    if (token.type !== 'op' || (token.value !== '*' && token.value !== '/')) break;
    state.index++;
    const right = parseUnary(tokens, state, context);
    if (right == null) return null;
    if (token.value === '*' ) left *= right;
    else if (right === 0) return null;
    else left /= right;
  }
  return left;
}

function parseUnary(tokens, state, context) {
  const token = tokens[state.index];
  if (token && token.type === 'op' && (token.value === '+' || token.value === '-')) {
    state.index++;
    const value = parseUnary(tokens, state, context);
    if (value == null) return null;
    return token.value === '-' ? -value : value;
  }
  return parsePrimary(tokens, state, context);
}

function parseArguments(tokens, state, context) {
  const args = [];
  if (tokens[state.index]?.type === 'open') state.index++; // the function name left its "(" behind
  if (tokens[state.index]?.type === 'close') { state.index++; return args; }
  for (;;) {
    const value = parseSum(tokens, state, context);
    args.push(value);
    const token = tokens[state.index];
    if (token?.type === 'comma') { state.index++; continue; }
    if (token?.type === 'close') { state.index++; break; }
    // Unexpected token: signal failure through a null argument.
    args.push(null);
    while (state.index < tokens.length && tokens[state.index].type !== 'close') state.index++;
    if (state.index < tokens.length) state.index++;
    break;
  }
  return args;
}

function parsePrimary(tokens, state, context) {
  const token = tokens[state.index];
  if (!token) return null;
  if (token.type === 'number') {
    state.index++;
    if (token.unit && !LENGTH_UNITS.has(token.unit) && token.unit !== '') return null;
    return unitToPx(token.value, token.unit, context);
  }
  if (token.type === 'open') {
    state.index++;
    const value = parseSum(tokens, state, context);
    if (tokens[state.index]?.type === 'close') state.index++;
    return value;
  }
  if (token.type === 'func') {
    const name = token.name;
    state.index++;
    const args = parseArguments(tokens, state, context);
    if (!args.length || args.some((value) => value == null)) return null;
    if (name === 'calc') return args[0];
    if (name === 'min') return Math.min(...args);
    if (name === 'max') return Math.max(...args);
    if (name === 'clamp') {
      if (args.length < 3) return null;
      return Math.min(Math.max(args[1], args[0]), args[2]);
    }
    return null;
  }
  return null;
}

/**
 * Evaluate a single calc()/min()/max()/clamp() length expression to px.
 * Returns null when the value cannot be resolved at build time (percentages,
 * unknown units, missing viewport).
 */
export function evaluateMath(expression, context = {}) {
  const text = String(expression ?? '').trim();
  if (!MATH_FUNCTION_RE.test(text)) return null;
  const tokens = tokenizeMath(text);
  const state = { index: 0 };
  const value = parseSum(tokens, state, context);
  if (value == null || !Number.isFinite(value) || state.index !== tokens.length) return null;
  return Math.round(value * 1000) / 1000;
}

/** True when the value is a math expression that still needs evaluation. */
export function isMathExpression(value) {
  return MATH_FUNCTION_RE.test(String(value ?? '').trim());
}

/** Coerce a single length token. px -> number, % / auto / other -> string. */
export function coerceLength(value, context = {}) {
  if (value == null) return value;
  if (typeof value === 'number') return value;
  const text = String(value).trim();
  if (!text) return text;
  if (isMathExpression(text)) {
    // 含 vw/vh/rem/em/% 的表达式依赖运行时（视口、根字号、父字号）。构建期求值会把
    // clamp(38px,6vw,62px) 钉成 48px —— 羊了个羊的标题就是这么被算小的。原样保留，
    // 由运行时按真实视口/字号解析。
    if (RUNTIME_UNIT_RE.test(text)) return text;
    const resolved = evaluateMath(text, context);
    return resolved == null ? text : resolved;
  }
  if (/^-?(?:\d+\.?\d*|\.\d+)px$/i.test(text)) return parseFloat(text);
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) return parseFloat(text);
  return text;
}

/** Coerce a unitless number (opacity, z-index, flex factors). */
export function coerceNumber(value) {
  if (value == null) return value;
  const text = String(value).trim();
  if (isMathExpression(text)) {
    const resolved = evaluateMath(text);
    return resolved == null ? text : resolved;
  }
  if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) return parseFloat(text);
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) && /^[-\d.]/.test(text) ? parsed : text;
}

/** Split a box shorthand into 1-4 tokens in CSS order. */
export function boxTokens(value) {
  return splitTopLevel(String(value ?? '').replace(/\s+/g, ' '), ' ').filter(Boolean);
}

/**
 * Expand a 1-4 value box shorthand into { top, right, bottom, left }.
 * `convert` receives each token.
 */
export function parseBox(value, convert = coerceLength, context = {}) {
  const tokens = boxTokens(value);
  if (!tokens.length) return undefined;
  const values = tokens.map((token) => convert(token, context));
  const [top] = values;
  if (values.length === 1) return { top, right: top, bottom: top, left: top, all: top };
  if (values.length === 2) return { top, right: values[1], bottom: top, left: values[1], all: null };
  if (values.length === 3) return { top, right: values[1], bottom: values[2], left: values[1], all: null };
  return { top, right: values[1], bottom: values[2], left: values[3], all: null };
}


/**
 * Replace every `currentColor` token in a value with the colour inherited by
 * the node that owns it. `currentColor` is not a build-time constant: it means
 * "whatever `color` this element computed to", so the caller has to supply the
 * resolved colour. The substitution is deliberately textual so it works for
 * colours nested inside shadow/gradient strings as well as for plain values.
 */
const CURRENT_COLOR_RE = /\bcurrentcolor\b/gi;

export function resolveCurrentColor(value, inheritedColor) {
  const color = typeof inheritedColor === 'string' ? inheritedColor.trim() : '';
  if (!color || color.toLowerCase() === 'currentcolor') return value;
  if (value == null) return value;
  if (typeof value === 'string') {
    if (!/\bcurrentcolor\b/i.test(value)) return value;
    return value.replace(CURRENT_COLOR_RE, color);
  }
  if (Array.isArray(value)) return value.map((item) => resolveCurrentColor(item, color));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, inner] of Object.entries(value)) out[key] = resolveCurrentColor(inner, color);
    return out;
  }
  return value;
}

/** A CSS color token as {r,g,b,a} in 0..1, or null when it is not a color. */
export function parseColorToken(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text) return null;
  if (text === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const hex = /^#([0-9a-f]{3,8})$/.exec(text);
  if (hex) {
    const digits = hex[1];
    const pair = (index) => parseInt(digits.slice(index, index + 2), 16) / 255;
    if (digits.length === 3 || digits.length === 4) {
      const single = (index) => parseInt(digits[index] + digits[index], 16) / 255;
      return { r: single(0), g: single(1), b: single(2), a: digits.length === 4 ? single(3) : 1 };
    }
    if (digits.length === 6 || digits.length === 8) {
      return { r: pair(0), g: pair(2), b: pair(4), a: digits.length === 8 ? pair(6) : 1 };
    }
    return null;
  }
  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(text);
  if (fn) {
    const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
    const number = (token, scale = 255) => {
      if (token == null) return 0;
      const parsed = parseFloat(token);
      if (!Number.isFinite(parsed)) return 0;
      return token.endsWith('%') ? parsed / 100 : parsed / scale;
    };
    if (fn[1].startsWith('rgb')) {
      return { r: number(parts[0]), g: number(parts[1]), b: number(parts[2]), a: parts[3] == null ? 1 : number(parts[3], 1) };
    }
    const hue = ((parseFloat(parts[0]) || 0) % 360 + 360) % 360;
    const sat = Math.max(0, Math.min(1, number(parts[1], 100)));
    const light = Math.max(0, Math.min(1, number(parts[2], 100)));
    const chroma = (1 - Math.abs(2 * light - 1)) * sat;
    const sector = hue / 60;
    const second = chroma * (1 - Math.abs((sector % 2) - 1));
    const table = [[chroma, second, 0], [second, chroma, 0], [0, chroma, second], [0, second, chroma], [second, 0, chroma], [chroma, 0, second]];
    const [r, g, b] = table[Math.floor(sector) % 6];
    const offset = light - chroma / 2;
    return { r: r + offset, g: g + offset, b: b + offset, a: parts[3] == null ? 1 : number(parts[3], 1) };
  }
  const named = NAMED_COLORS[text];
  return named ? { ...named } : null;
}

const NAMED_COLORS = {
  black: { r: 0, g: 0, b: 0, a: 1 }, white: { r: 1, g: 1, b: 1, a: 1 },
  red: { r: 1, g: 0, b: 0, a: 1 }, green: { r: 0, g: 0.5, b: 0, a: 1 }, blue: { r: 0, g: 0, b: 1, a: 1 },
  gray: { r: 0.5, g: 0.5, b: 0.5, a: 1 }, grey: { r: 0.5, g: 0.5, b: 0.5, a: 1 }
};

const ACCENT_WIDE_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);

/**
 * CSS accent-color 计算值规范化：'auto' 原样返回；颜色统一序列化为 Chrome 的 rgb(r, g, b) / rgba(...) 串；
 * CSS 宽关键字留给级联宽关键字阶段处理；非法/未解析值按规范回退 initial 'auto'。
 */
export function normalizeAccentColor(value, currentColor = '') {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text || text === 'auto') return 'auto';
  if (ACCENT_WIDE_KEYWORDS.has(text)) return text;
  let candidate = text === 'currentcolor' ? String(currentColor || '').trim().toLowerCase() : text;
  if (candidate.includes('color-mix(')) candidate = String(resolveColorMix(candidate) || '').trim().toLowerCase();
  const token = parseColorToken(candidate);
  if (!token) return 'auto';
  const channel = (c) => Math.round(Math.max(0, Math.min(1, Number(c) || 0)) * 255);
  const r = channel(token.r), g = channel(token.g), b = channel(token.b);
  const alpha = token.a == null ? 1 : Math.max(0, Math.min(1, token.a));
  if (alpha >= 1) return 'rgb(' + r + ', ' + g + ', ' + b + ')';
  return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + (Math.round(alpha * 1000) / 1000) + ')';
}

/** Mix two colors the way `color-mix(in srgb, ...)` does (premultiplied). */
function mixColorArguments(inner) {
  const parts = splitTopLevel(String(inner), ',');
  if (parts.length < 3) return null;
  const readWeight = (token) => {
    const match = /(-?[\d.]+)%\s*$/.exec(token);
    return match ? Number(match[1]) / 100 : null;
  };
  const stripWeight = (token) => token.replace(/\s*-?[\d.]+%\s*$/, '').trim();
  const left = parts[1].trim();
  const right = parts[2].trim();
  let w1 = readWeight(left);
  let w2 = readWeight(right);
  const c1 = parseColorToken(stripWeight(left));
  const c2 = parseColorToken(stripWeight(right));
  if (!c1 || !c2) return null;
  if (w1 == null && w2 == null) { w1 = 0.5; w2 = 0.5; }
  else if (w1 == null) w1 = 1 - w2;
  else if (w2 == null) w2 = 1 - w1;
  if (!(w1 + w2 > 0)) return null;
  const a1 = c1.a * w1;
  const a2 = c2.a * w2;
  const alpha = a1 + a2;
  if (!(alpha > 0)) return 'rgba(0, 0, 0, 0)';
  const channel = (x, y) => Math.round(((x * a1 + y * a2) / alpha) * 255);
  return 'rgba(' + channel(c1.r, c2.r) + ', ' + channel(c1.g, c2.g) + ', ' + channel(c1.b, c2.b) + ', ' + Number(alpha.toFixed(3)) + ')';
}

/**
 * Resolve every `color-mix(...)` in a value to a plain rgba(). Nesting is
 * handled by repeating the innermost-first substitution.
 */
export function resolveColorMix(value) {
  let text = String(value == null ? '' : value);
  if (!/color-mix\(/i.test(text)) return text;
  for (let guard = 0; guard < 8 && /color-mix\(/i.test(text); guard += 1) {
    const next = text.replace(/color-mix\(([^()]*(?:\([^()]*\)[^()]*)*)\)/i, (match, inner) => mixColorArguments(inner) || match);
    if (next === text) break;
    text = next;
  }
  return text;
}

const COLOR_RE = /(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor|[a-z]+)/i;
const BORDER_STYLE_RE = /\b(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)\b/i;

/** Parse a border/border-* shorthand into { width, style, color }. */
export function parseBorderShorthand(value, context = {}) {
  const text = String(value ?? '').trim();
  const widthToken = /(?:^|\s)((?:\d+\.?\d*|\.\d+)(?:px|em|rem)?)(?:\s|$)/.exec(text);
  const keyword = /\b(thin|medium|thick)\b/i.exec(text);
  let width = 0;
  if (keyword) width = keyword[1].toLowerCase() === 'thin' ? 1 : keyword[1].toLowerCase() === 'medium' ? 3 : 5;
  else if (widthToken) {
    // coerceLength 对含运行时单位（rem/em）的值会原样保留字符串；不能退回 parseFloat，
    // 否则 "0.22rem" 被截成 0.22px（盒子头菜单边框/弹层高度差）。保留表达式，由运行时
    // 按真实根字号折算成 px，再按 Chrome 的整数 border-width 量化。
    width = coerceLength(widthToken[1].trim(), context);
  }
  const metricWidth = typeof width === 'number' ? width : (parseFloat(String(width)) || 0);
  const style = BORDER_STYLE_RE.exec(text)?.[1]?.toLowerCase() || (metricWidth > 0 ? 'solid' : 'none');
  const colorMatch = /(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor)/i.exec(text);
  return { width, style, color: colorMatch ? colorMatch[1] : 'currentColor' };
}

/**
 * Parse ONE shadow layer into { color, x, y, blur, spread, inset }.
 *
 * The lengths belong to this layer only: parsing the whole shorthand mixed the
 * offsets of one layer with the blur of another (`0 0 0 4px c1, 0 0 18px c2`
 * produced spread 4 with blur 0 and lost the glow).
 */
export function parseShadowLayer(value) {
  const text = String(value ?? '').trim();
  // `currentColor` must be kept as a token, not replaced by the old shadow
  // default: the real colour comes from the element's inherited `color`.
  const colorMatch = /(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor)/i.exec(text);
  const color = colorMatch?.[1] || 'rgba(0,0,0,0.35)';
  // Remove the colour first, then read the numbers: CSS allows unitless zero
  // offsets (`0 0 0 4px`), so matching only `\d+px` silently dropped them.
  const rest = colorMatch ? text.replace(colorMatch[1], ' ') : text;
  const lengths = (rest.match(/-?(?:\d+\.?\d*|\.\d+)(?:px|em|rem)?/g) || []).map(parseFloat);
  return {
    color,
    x: lengths[0] || 0,
    y: lengths[1] || 0,
    blur: lengths[2] || 0,
    spread: lengths[3] || 0,
    inset: /\binset\b/i.test(text)
  };
}

/** Parse a (possibly multi-layer) shadow into an array of layers, top layer first. */
export function parseShadowLayers(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'none') return [];
  return splitTopLevel(text, ',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map(parseShadowLayer);
}

/** Parse a shadow shorthand into its first layer (text-shadow and callers that need one). */
export function parseShadow(value) {
  return parseShadowLayers(value)[0] || { color: 'rgba(0,0,0,0.35)', x: 0, y: 0, blur: 0, spread: 0, inset: false };
}

/**
 * Parse a `background` / `background-image` value into paintable layers.
 *
 * CSS paints background layers with the first one on top, so the layer order is
 * preserved here and the painter fills them in reverse. Angles, corner
 * directions, radial shapes/sizes/positions, px stops and repeating gradients
 * are all kept; the raw text is retained for getComputedStyle serialisation.
 */
export function parseBackground(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const layers = [];
  const unsupported = [];
  let color = null;
  const takeColor = (piece) => {
    if (color != null || NON_COLOR_KEYWORD_RE.test(piece)) return;
    if (COLOR_TOKEN_RE.test(piece)) color = piece;
  };
  for (const part of splitTopLevel(text, ',')) {
    const piece = part.trim();
    if (!piece) continue;
    let fn = splitLeadingFunction(piece);
    if (!fn) {
      // `#111a24 linear-gradient(...)`: the colour may come before the image, so
      // take it off the front and parse what is left. Reading the whole piece as
      // a colour dropped the gradient entirely.
      const leading = /^((?:#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|[a-zA-Z]+))\s+(.+)$/.exec(piece);
      if (leading) {
        takeColor(leading[1]);
        fn = splitLeadingFunction(leading[2].trim());
      }
    }
    if (fn && UNSUPPORTED_IMAGE_FN_RE.test(fn.name)) {
      unsupported.push(fn.name.toLowerCase());
      continue;
    }
    if (fn && /gradient$/i.test(fn.name)) {
      const layer = parseGradientLayer(fn.name, fn.args);
      if (layer) layers.push(layer);
      if (fn.rest) takeColor(fn.rest);
      continue;
    }
    if (fn && /^url$/i.test(fn.name)) {
      layers.push({ type: 'image', url: fn.args.trim().replace(/^['"]|['"]$/g, '') });
      continue;
    }
    takeColor(piece);
  }
  // Always return the layer model, even when nothing is paintable: a bare
  // string such as none would reach the painter as a fill colour, and canvas
  // ignores an invalid fillStyle and reuses the previous one for the fill.
  return { type: 'background', layers, color, raw: text, unsupported };
}

/** Backwards-compatible alias: the old single-gradient shape is gone. */
export function parseGradient(value) {
  return parseBackground(value);
}

const COLOR_TOKEN_RE = /^(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor|[a-z]+)$/i;
/** Words that appear in a background shorthand but never name a colour. */
const NON_COLOR_KEYWORD_RE = /^(none|initial|inherit|unset|revert|revert-layer|normal|auto|repeat|scroll|fixed|local|cover|contain|center|top|bottom|left|right)$/i;
/** Image functions the painter cannot represent; they are reported, never faked. */
const UNSUPPORTED_IMAGE_FN_RE = /^(repeating-)?conic-gradient$|^(-webkit-)?image-set$|^cross-fade$|^element$|^-webkit-gradient$/i;

/** Split "name(args) rest" on the matching parenthesis, keeping nested groups. */
function splitLeadingFunction(piece) {
  const open = piece.indexOf('(');
  if (open <= 0) return null;
  const name = piece.slice(0, open).trim();
  if (!/^[a-zA-Z-]+$/.test(name)) return null;
  let depth = 0;
  for (let index = open; index < piece.length; index++) {
    const char = piece[index];
    if (char === '(') depth++;
    else if (char === ')') {
      depth--;
      if (depth !== 0) continue;
      return { name, args: piece.slice(open + 1, index), rest: piece.slice(index + 1).trim() };
    }
  }
  return null;
}
const NAMED_COLOR_RE = /^(transparent|currentcolor|white|black|red|green|blue|yellow|orange|purple|gray|grey|pink|cyan|magenta|gold|silver|navy|teal|lime|maroon|olive|aqua|fuchsia)$/i;
const POSITION_RE = /^(-?(?:\d+\.?\d*|\.\d+))(px|%|em|rem|vw|vh)?$/i;
const SIZE_KEYWORD_RE = /^(closest|farthest)-(side|corner)$/i;

/** Split on whitespace while keeping parenthesised groups intact. */
function splitWhitespaceTopLevel(text) {
  const out = [];
  let depth = 0;
  let buffer = '';
  for (const char of String(text ?? '')) {
    if (char === '(') depth++;
    else if (char === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(char) && depth === 0) {
      if (buffer) out.push(buffer);
      buffer = '';
      continue;
    }
    buffer += char;
  }
  if (buffer) out.push(buffer);
  return out;
}

function isColorToken(token) {
  if (!token) return false;
  if (/^#[\da-fA-F]{3,8}$/.test(token)) return true;
  if (/^(rgba?|hsla?)\(/i.test(token)) return true;
  return NAMED_COLOR_RE.test(token);
}

function parseStops(tokens) {
  const stops = [];
  for (const token of tokens) {
    const parts = splitWhitespaceTopLevel(token);
    let color = null;
    const positions = [];
    for (const part of parts) {
      if (color == null && isColorToken(part)) { color = part; continue; }
      const position = POSITION_RE.exec(part);
      if (position) positions.push({ offset: parseFloat(position[1]), unit: (position[2] || '%').toLowerCase() });
    }
    if (color == null) continue;
    if (!positions.length) { stops.push({ color, offset: null, unit: '%' }); continue; }
    for (const position of positions) {
      stops.push({ color, offset: position.offset, unit: position.unit === 'px' ? 'px' : '%' });
    }
  }
  return stops;
}

function parseGradientLayer(name, args) {
  const repeating = /^repeating-/i.test(name);
  const radial = /radial-gradient/i.test(name);
  const tokens = splitTopLevel(args, ',');
  const head = tokens.shift() || '';
  const layer = { type: radial ? 'radial' : 'linear', repeating, stops: [] };
  const headHasColor = splitWhitespaceTopLevel(head).some(isColorToken);

  if (radial) {
    if (headHasColor) {
      tokens.unshift(head);
      layer.shape = 'ellipse';
      layer.size = { keyword: 'farthest-corner' };
      layer.center = { x: '50%', y: '50%' };
    } else {
      const lower = head.toLowerCase();
      const at = lower.indexOf(' at ');
      const shapePart = at >= 0 ? head.slice(0, at) : head;
      const atPart = at >= 0 ? head.slice(at + 4) : '';
      let shape = 'ellipse';
      const lengths = [];
      let keyword = null;
      for (const token of splitWhitespaceTopLevel(shapePart)) {
        const tokenLower = token.toLowerCase();
        if (tokenLower === 'circle' || tokenLower === 'ellipse') { shape = tokenLower; continue; }
        if (SIZE_KEYWORD_RE.test(tokenLower)) { keyword = tokenLower; continue; }
        const position = POSITION_RE.exec(token);
        if (position) lengths.push({ offset: parseFloat(position[1]), unit: (position[2] || 'px').toLowerCase() });
      }
      layer.shape = shape;
      if (lengths.length === 1) layer.size = { rx: lengths[0], ry: shape === 'circle' ? lengths[0] : null };
      else if (lengths.length >= 2) layer.size = { rx: lengths[0], ry: lengths[1] };
      else layer.size = { keyword: keyword || 'farthest-corner' };
      const centerTokens = splitWhitespaceTopLevel(atPart);
      layer.center = { x: centerTokens[0] || '50%', y: centerTokens[1] || '50%' };
    }
  } else {
    const lower = head.trim().toLowerCase();
    const angle = /^(-?(?:\d+\.?\d*|\.\d+))(deg|rad|turn|grad)$/i.exec(lower);
    if (angle) {
      const value = parseFloat(angle[1]);
      const unit = angle[2].toLowerCase();
      layer.angle = unit === 'deg' ? value
        : unit === 'turn' ? value * 360
          : unit === 'rad' ? (value * 180) / Math.PI
            : value * 0.9;
    } else if (/^to(\s|$)/.test(lower)) {
      layer.direction = lower.replace(/^to\s*/, '').trim();
    } else if (head.trim()) {
      tokens.unshift(head);
    }
  }

  layer.stops = parseStops(tokens);
  return layer.stops.length ? layer : null;
}

/** Parse `content` for ::before / ::after rules. */
export function parseContent(value) {
  const text = String(value ?? '').trim();
  if (!text || /^(none|normal|initial|unset|inherit)$/i.test(text)) return { type: 'none', value: '' };
  const quoted = /^["']([\s\S]*)["']$/.exec(text);
  if (quoted) return { type: 'string', value: unescapeCssString(quoted[1]), raw: text };
  const counter = /^counter\(([^)]+)\)$/i.exec(text);
  if (counter) return { type: 'counter', value: counter[1].trim(), raw: text };
  const counters = /^counters\(([^)]+)\)$/i.exec(text);
  if (counters) {
    const [name, style] = splitTopLevel(counters[1], ',').map((part) => part.replace(/^["']|["']$/g, ''));
    return { type: 'counters', value: name, style, raw: text };
  }
  const attr = /^attr\(([^)]+)\)$/i.exec(text);
  if (attr) return { type: 'attr', value: attr[1].trim(), raw: text };
  return { type: 'string', value: text.replace(/^["']|["']$/g, ''), raw: text };
}

function unescapeCssString(text) {
  return String(text).replace(/\\([\da-fA-F]{1,6}\s?|.)/g, (_, code) => {
    const hex = /^[\da-fA-F]+/.exec(code)?.[0];
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (code === 'n') return '\n';
    return code;
  });
}

/** Parse filter chains into [{ name, value }] so the painter can map them. */
export function parseFilter(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'none') return [];
  const filters = [];
  const pattern = /([a-z-]+)\(([^)]*)\)/gi;
  let match;
  while ((match = pattern.exec(text))) {
    filters.push({ name: match[1].toLowerCase(), value: parseFloat(match[2]) || 0, raw: match[2].trim() });
  }
  return filters;
}

/** Parse clip-path: inset()/circle()/ellipse()/none. */
export function parseClipPath(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'none') return null;
  const inset = /^inset\(([^)]+)\)$/i.exec(text);
  if (inset) {
    const [box, radius] = inset[1].split(/\s+round\s+/i);
    const tokens = box.trim().split(/\s+/).filter(Boolean);
    const [top = '0', right = top, bottom = top, left = right] = tokens;
    return { type: 'inset', top, right, bottom, left, radius: radius ? radius.trim() : '0' };
  }
  const circle = /^circle\(([^)]+)\)$/i.exec(text);
  if (circle) {
    const [radius, position] = circle[1].split(/\s+at\s+/i);
    const at = (position || '').trim().split(/\s+/).filter(Boolean);
    return {
      type: 'circle',
      radius: (radius || '50%').trim(),
      at: { x: at[0] || '50%', y: at[1] || '50%' }
    };
  }
  const ellipse = /^ellipse\(([^)]+)\)$/i.exec(text);
  if (ellipse) {
    const [radius, position] = ellipse[1].split(/\s+at\s+/i);
    const parts = (radius || '').trim().split(/\s+/).filter(Boolean);
    const at = (position || '').trim().split(/\s+/).filter(Boolean);
    return {
      type: 'ellipse',
      radiusX: parts[0] || '50%',
      radiusY: parts[1] || '50%',
      at: { x: at[0] || '50%', y: at[1] || '50%' }
    };
  }
  return { type: 'unknown', raw: text };
}

/** Resolve a relative length token against a box edge (used by clip-path). */
export function resolveOffset(token, size) {
  if (token == null) return 0;
  if (typeof token === 'number') return token;
  const text = String(token).trim();
  if (text.endsWith('%')) return (parseFloat(text) / 100) * size;
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

export default {
  splitTopLevel, splitSelectorList, evaluateMath, isMathExpression, coerceLength,
  coerceNumber, parseBox, boxTokens, parseBorderShorthand, parseShadow, parseShadowLayer, parseShadowLayers,
  resolveCurrentColor, parseGradient, parseBackground,
  parseContent, parseFilter, parseClipPath, resolveOffset
};
