/**
 * 平台文字度量（运行时版）。
 *
 * 内核不碰字体：宽度、上下沿、normal 行高、x-height、折叠空格宽都由这里量。
 * 与 tools/golden.mjs 里的算法同源（canvas metrics + DOM 探针）：
 *  - canvas `measureText` 给主字体的度量；
 *  - DOM 探针（块里放零高 inline-block）给**布局真正用的**行盒上沿与自然行高，
 *    CJK 走回退字体时只有它量得对（40px Cascadia 里的「打砖块」：canvas 46，布局 52）。
 *
 * 同一 (font, text) 只量一次。
 */

// text-transform 改的是真正排版的文本：uppercase 比源文本宽（21 字符差 37px）。
const transformText = (text, mode) => {
  const value = String(text == null ? "" : text);
  if (!mode || mode === "none") return value;
  if (mode === "uppercase") return value.toUpperCase();
  if (mode === "lowercase") return value.toLowerCase();
  if (mode === "capitalize") return value.replace(/(^|\s)(\p{L})/gu, (all, lead, ch) => lead + ch.toUpperCase());
  return value;
};
const CANVAS = () => {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  return canvas.getContext("2d");
};

export function fontOf(style = {}) {
  const family = style.fontFamily ? String(style.fontFamily) : "sans-serif";
  const size = style.fontSize ? String(style.fontSize) : "16px";
  const weight = style.fontWeight ? String(style.fontWeight) : "400";
  const italic = style.fontStyle && style.fontStyle !== "normal" ? String(style.fontStyle) + " " : "";
  return italic + weight + " " + size + " " + family;
}

/**
 * @param {{ sample?: string }} [options] 探针文本（默认带一个 CJK 字）
 */
export function createTextMeasure(options = {}) {
  const ctx = CANVAS();
  const cache = new Map();
  const probes = new Map();

  const apply = (font, letterSpacing) => {
    if (ctx.font !== font) ctx.font = font;
    if ("letterSpacing" in ctx) ctx.letterSpacing = letterSpacing || "0px";
  };

  // DOM 探针：返回 { strutAscent, natural }，用给定文本量布局真正用的行盒。
  // 无 DOM 宿主（小游戏运行时不带 document）没有探针：返回 0，调用方退回 canvas 度量。
  const probe = (font, text) => {
    if (typeof document === "undefined" || !document.body) return { strutAscent: 0, natural: 0 };
    const key = font + "|" + text;
    const cached = probes.get(key);
    if (cached) return cached;
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre";
    host.style.font = font;
    host.style.lineHeight = "normal";
    // 探针只量**一行**：pre 文本里的换行会把探针撑成多行（12px 的 3 行给出 45/48）。
    host.textContent = String(text).replace(/[\r\n]+/g, " ");
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
    host.appendChild(marker);
    document.body.appendChild(host);
    const rect = host.getBoundingClientRect();
    const value = {
      strutAscent: marker.getBoundingClientRect().top - rect.top,
      natural: rect.height
    };
    host.remove();
    probes.set(key, value);
    return value;
  };

  // 按**实际 line-height** 量行盒：半行距由平台分，内核直用这两个数。
  const probeLine = (font, lineHeight, text) => {
    if (typeof document === "undefined" || !document.body) return { ascent: 0, box: 0 };
    const key = "line|" + font + "|" + lineHeight + "|" + text;
    const cached = probes.get(key);
    if (cached) return cached;
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre";
    host.style.font = font;
    host.style.lineHeight = lineHeight || "normal";
    host.textContent = String(text).replace(/[\r\n]+/g, " ");
    document.body.appendChild(host);
    // 先把宿主盒量下来，再插标记：marker 会参与行盒计算，先插会把盒撑高、
    // 读数整体偏移（96px 字号能差 6.8px）。
    const rect = host.getBoundingClientRect();
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
    host.appendChild(marker);
    const value = { ascent: marker.getBoundingClientRect().top - rect.top, box: rect.height };
    host.remove();
    probes.set(key, value);
    return value;
  };
  /**
   * 量一段文本（text 为空时只给字体度量）。
   * @returns {{width:number, ascent:number, descent:number, strutAscent:number, normalLineHeight:number, xHeight:number, trimWidth:number, spaceWidth:number}}
   */
  const measure = (style, text) => {
    const font = fontOf(style || {});
    const spacing = style && style.letterSpacing && style.letterSpacing !== "normal" ? String(style.letterSpacing) : "0px";
    const value = text == null ? "" : String(text);
    const key = font + "|" + spacing + "|" + value;
    const cached = cache.get(key);
    if (cached) return cached;
    // text-transform 改的是真正排版的文本（uppercase 更宽）：量与步进都用变换后的字符。
    const layoutText = transformText(value, style && style.textTransform);
    apply(font, spacing);
    const m = ctx.measureText(layoutText || (options.sample || "中Hg"));
    const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    const xHeight = Number(ctx.measureText("x").actualBoundingBoxAscent) || 0;
    const sample = value.trim() ? value : (options.sample || "中Hg");
    const layoutProbe = probe(font, sample);
    // 行盒上下沿：按该样式自己的 line-height 量（style.lineHeight 可能缺省为 normal）。
    const lineProbe = probeLine(font, (style && style.lineHeight) || "normal", sample);
    // 没有探针（无 DOM）时退回 canvas 的字体盒：上下沿与自然行高都由它给。
    const trimmed = value.trim();
    const trimWidth = trimmed && trimmed !== value ? ctx.measureText(trimmed).width : m.width;
    const result = {
      width: value ? m.width : 0,
      ascent,
      descent,
      strutAscent: layoutProbe.strutAscent > 0 ? layoutProbe.strutAscent : ascent,
      normalLineHeight: layoutProbe.natural > 0 ? layoutProbe.natural : ascent + descent,
      xHeight,
      trimWidth,
      spaceWidth: ctx.measureText(" ").width,
      lineAscent: lineProbe.ascent,
      lineBoxHeight: lineProbe.box
    };
    cache.set(key, result);
    return result;
  };

  /**
   * 逐字符步进（每个码点一个数）：断行只要它，内核不碰字体。
   * 按码点算前缀宽再取差，各行加回去就是整段宽，不会一路上累积误差。
   */
  const advances = (style, text) => {
    const font = fontOf(style || {});
    const spacing = style && style.letterSpacing && style.letterSpacing !== "normal" ? String(style.letterSpacing) : "0px";
    const value = text == null ? "" : String(text);
    const key = "adv|" + font + "|" + spacing + "|" + value;
    const cached = cache.get(key);
    if (cached) return cached;
    apply(font, spacing);
    const out = [];
    let previous = 0;
    let consumed = 0;
    for (const ch of Array.from(value)) {
      consumed += ch.length;
      const width = ctx.measureText(value.slice(0, consumed)).width;
      out.push(width - previous);
      previous = width;
    }
    cache.set(key, out);
    return out;
  };

  return { measure, advances, fontOf, clear() { cache.clear(); probes.clear(); } };
}

export default createTextMeasure;
