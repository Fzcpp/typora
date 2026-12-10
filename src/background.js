/**
 * 从编译产物里取文档背景色。
 * T0 空壳只需要这一条；T1 起由级联与绘制接管，这里保留为兜底。
 */

/**
 * Chrome/Skia quantises alpha to 8-bit premultiplied before compositing:
 * round(alpha * 255) / 255. Using the raw float made `.03` white composite to
 * 18,22,27 where the browser gave 19,23,27 (and `.06` the other way round).
 */
function quantizeAlpha(alpha) {
  if (!(alpha > 0)) return 0;
  if (alpha >= 1) return 1;
  return Math.round(alpha * 255) / 255;
}

/**
 * `currentColor` has no colour of its own: callers that know the element's
 * inherited colour can pass it in. The GL pipeline normally sees the token
 * already substituted by src/page/css.js; this is the last-resort conversion.
 */
// 颜色字符串跨帧重复（同一个样式对象每帧都画）：解析结果按「颜色 + 继承色」缓存。
// 400 张卡片 × 每帧多次取色时，parseColor/parseColorAlpha 曾是 profile 里的前十项。
const colorCache = new Map();
const COLOR_CACHE_MAX = 1024;

export function parseColorAlpha(input, currentColor = "") {
  const text = String(input || "").trim().toLowerCase();
  if (!text) return [0, 0, 0, 0];
  const cacheKey = text + "\u0000" + String(currentColor || "");
  const cached = colorCache.get(cacheKey);
  if (cached && cached.length === 4) return cached;
  const value = parseColorAlphaUncached(text, currentColor);
  if (colorCache.size >= COLOR_CACHE_MAX) colorCache.clear();
  colorCache.set(cacheKey, value);
  return value;
}

function parseColorAlphaUncached(text, currentColor) {
  if (text === "currentcolor") {
    const inherited = String(currentColor || "").trim();
    return inherited && inherited.toLowerCase() !== "currentcolor"
      ? parseColorAlpha(inherited, "#000")
      : [0, 0, 0, 1];
  }
  // `transparent` 是不透明黑的**反面**：解析不到就会落到函数末尾的 [0,0,0,1]，
  // 于是每个透明背景的盒子都被刷成一块黑（整页黑条就是这么来的）。
  if (text === "transparent") return [0, 0, 0, 0];
  const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/.exec(text);
  if (srgb) {
    const alpha = srgb[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(srgb[4])));
    return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3]), quantizeAlpha(alpha)];
  }
  const rgb = parseColor(text);
  const match = /^rgba\(([^)]+)\)$/.exec(text);
  if (match) {
    const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    const alpha = Number.isFinite(parts[3]) ? Math.max(0, Math.min(1, parts[3])) : 1;
    return [rgb[0], rgb[1], rgb[2], quantizeAlpha(alpha)];
  }
  return [rgb[0], rgb[1], rgb[2], 1];
}

export function parseColor(input, currentColor = "") {
  const text = String(input || "").trim().toLowerCase();
  if (!text) return [0, 0, 0];
  const cacheKey = text + "\u0000" + String(currentColor || "");
  const cached = colorCache.get(cacheKey);
  if (cached && cached.length === 3) return cached;
  const value = parseColorUncached(text, currentColor);
  if (colorCache.size >= COLOR_CACHE_MAX) colorCache.clear();
  colorCache.set(cacheKey, value);
  return value;
}

function parseColorUncached(text, currentColor) {
  if (text === "currentcolor") {
    const inherited = String(currentColor || "").trim();
    return inherited && inherited.toLowerCase() !== "currentcolor"
      ? parseColor(inherited, "#000")
      : [0, 0, 0];
  }
  const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*[\d.]+)?\)$/.exec(text);
  if (srgb) return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3])];
  if (text[0] === "#") {
    const hex = text.slice(1);
    if (hex.length === 3) {
      return [0, 1, 2].map((i) => Number.parseInt(hex[i] + hex[i], 16) / 255);
    }
    if (hex.length === 6 || hex.length === 8) {
      return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
    }
  }
  const match = /^rgba?\(([^)]+)\)$/.exec(text);
  if (match) {
    const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
    }
  }
  return [0, 0, 0];
}

export function bodyBackground(doc) {
  let raw = "#000000";
  for (const rule of (doc && doc.rules) || []) {
    if (!rule || !/^(html|body)$/.test(String(rule.selector || "").trim())) continue;
    const style = rule.style || {};
    if (style.background && typeof style.background.color === "string") raw = style.background.color;
    else if (typeof style.backgroundColor === "string") raw = style.backgroundColor;
  }
  const rootStyle = doc && doc.root && doc.root.style;
  if (rootStyle) {
    if (rootStyle.background && typeof rootStyle.background.color === "string") raw = rootStyle.background.color;
    else if (typeof rootStyle.backgroundColor === "string") raw = rootStyle.backgroundColor;
  }
  return raw;
}
