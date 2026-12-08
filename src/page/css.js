/**
 * 计算样式 → GL 渲染器认的 CSS 文本。
 *
 * switch 的 layoutStyleOf 给的是数字长度与结构化渐变（{type:'linear', stops, raw}），
 * 而 gl/renderer.js 直接在 CSS 文本上做解析（splitTopLevel / parseLinear）。这一层只做
 * 形状转换：数字 → px、结构化图层 → 原文（raw）、其余原样。
 */

// 无单位的值：补 px 会造出非法 CSS（fontWeight 变 "700px"）。
const UNITLESS = new Set([
  "fontWeight", "opacity", "zIndex", "flexGrow", "flexShrink", "order", "lineHeightMultiplier",
  "gridColumn", "gridRow", "columnCount", "aspectRatio"
]);

// 渲染器真正读的键：其余键原样带过去也不影响，但少转一部分能省掉无意义的字符串化。
const LENGTH_KEYS = new Set([
  "marginTop", "marginRight", "marginBottom", "marginLeft",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius",
  "width", "height", "minWidth", "minHeight", "maxWidth", "maxHeight",
  "top", "right", "bottom", "left", "fontSize", "letterSpacing", "textIndent"
]);

/** 结构化背景层 → 可被 parseGradients 认出的文本。 */
function imageTextOf(value) {
  if (value == null) return "none";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value;
  // 编译器把 background 的原文留在 raw 里；结构化图层（direction/stops/size）自己
  // 还原不完整，能拿到原文就直用（渐变有几十种写法，反序列化必漏）。
  if (typeof value.raw === "string" && value.raw.trim()) return value.raw;
  const layers = Array.isArray(value.layers) ? value.layers : [];
  const parts = [];
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.type === "image") { parts.push('url("' + layer.url + '")'); continue; }
    if (layer.raw) { parts.push(layer.raw); continue; }
  }
  return parts.length ? parts.join(", ") : "none";
}

/** 一个键的计算值 → CSS 文本。 */
function textOf(key, value) {
  if (value == null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    return UNITLESS.has(key) ? String(value) : value + "px";
  }
  if (typeof value === "object") {
    if (key === "backgroundImage" || key === "background") return imageTextOf(value);
    if (typeof value.raw === "string") return value.raw;
    return null;
  }
  return String(value);
}

/**
 * @param {object} style switch 的计算样式
 * @returns {object} 渲染器可直接读的样式
 */
export function cssStyleOf(style = {}) {
  const out = {};
  for (const [key, value] of Object.entries(style || {})) {
    if (key.startsWith("--")) continue;
    const text = textOf(key, value);
    if (text == null) continue;
    out[key] = text;
    // switch 里行高常存数字（px），渲染器/字体串要 "20px"；无单位倍数保持原样。
    if (key === "lineHeight" && typeof value === "number" && value >= 4) out[key] = value + "px";
  }
  // 圆角：编译器可能给简写 borderRadius，渲染器读四个角与 borderRadius 两种。
  if (out.borderRadius != null) {
    if (out.borderTopLeftRadius == null) out.borderTopLeftRadius = out.borderRadius;
    if (out.borderTopRightRadius == null) out.borderTopRightRadius = out.borderRadius;
    if (out.borderBottomRightRadius == null) out.borderBottomRightRadius = out.borderRadius;
    if (out.borderBottomLeftRadius == null) out.borderBottomLeftRadius = out.borderRadius;
  }
  // 背景图层：结构化值必须转文本，否则渲染器读不到渐变/图片。
  if (style && style.backgroundImage != null && typeof style.backgroundImage === "object") {
    out.backgroundImage = imageTextOf(style.backgroundImage);
  }
  if (style && style.background != null && typeof style.background === "object") {
    const text = imageTextOf(style.background);
    if (text !== "none") out.backgroundImage = text;
    if (style.background.color && !out.backgroundColor) out.backgroundColor = style.background.color;
  }
  return out;
}

export default cssStyleOf;