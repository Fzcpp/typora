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

  // 探针宿主：探针必须在**元素自己的字体上下文**里量。
  // 同一份 computed 字体串，「族从默认值继承」与「族显式写出来」在 Chrome 里走两套
  // 字体解析（96px 汉字：字体盒 127/基线 78 对 107/72）。有真实元素时挂到它父级下，
  // 只覆盖它自己相对父级改过的字体长属性；没有元素才退回 font 简写。
  const hostIds = new WeakMap();
  let nextHostId = 0;
  const hostKey = (host) => {
    if (!host) return "-";
    let id = hostIds.get(host);
    if (!id) { id = (nextHostId += 1); hostIds.set(host, id); }
    return "@" + id;
  };
  const METRIC_LONGHANDS = ["fontSize", "fontFamily", "fontWeight", "fontStyle", "fontStretch", "letterSpacing", "wordSpacing"];
  const probeHost = (font, host) => {
    let inherited = !!(host && host.parentElement && typeof getComputedStyle === "function");
    let container = inherited ? host.parentElement : document.body;
    // 隐藏子树里放不进能布局的宿主（宿主盒高会是 0）：退回 body，并把字体全写成显式。
    if (inherited && container !== document.body) {
      let laidOut = true;
      try { laidOut = container.getClientRects().length > 0; } catch { /* 老浏览器没有 */ }
      if (!laidOut) { container = document.body; inherited = false; }
    }
    const wrapper = document.createElement("div");
    wrapper.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;text-transform:none";
    if (inherited) {
      const cs = getComputedStyle(host);
      const pcs = getComputedStyle(container);
      for (const key of METRIC_LONGHANDS) {
        const value = String(cs[key] == null ? "" : cs[key]);
        if (value && value !== String(pcs[key])) wrapper.style[key] = value;
      }
    } else {
      wrapper.style.font = font;
    }
    container.appendChild(wrapper);
    return wrapper;
  };
  // DOM 探针：返回 { strutAscent, natural }，用给定文本量布局真正用的行盒。
  // 无 DOM 宿主（小游戏运行时不带 document）没有探针：返回 0，调用方退回 canvas 度量。
  const probe = (font, text, host) => {
    if (typeof document === "undefined" || !document.body) return { strutAscent: 0, natural: 0 };
    const key = "p|" + font + "|" + hostKey(host) + "|" + text;
    const cached = probes.get(key);
    if (cached) return cached;
    const wrapper = probeHost(font, host);
    wrapper.style.lineHeight = "normal";
    // 探针只量**一行**：pre 文本里的换行会把探针撑成多行（12px 的 3 行给出 45/48）。
    wrapper.textContent = String(text).replace(/[\r\n]+/g, " ");
    // 先量盒再插标记：零尺寸 marker 也参与行盒计算。
    const rect = wrapper.getBoundingClientRect();
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
    wrapper.appendChild(marker);
    const value = {
      strutAscent: marker.getBoundingClientRect().top - rect.top,
      natural: rect.height
    };
    wrapper.remove();
    probes.set(key, value);
    return value;
  };

  // 按**实际 line-height** 量行盒：半行距由平台分，内核直用这两个数。
  const probeLine = (font, lineHeight, text, host) => {
    if (typeof document === "undefined" || !document.body) return { ascent: 0, box: 0 };
    const key = "line|" + font + "|" + hostKey(host) + "|" + lineHeight + "|" + text;
    const cached = probes.get(key);
    if (cached) return cached;
    const wrapper = probeHost(font, host);
    wrapper.style.lineHeight = lineHeight || "normal";
    wrapper.textContent = String(text).replace(/[\r\n]+/g, " ");
    // 先把宿主盒量下来，再插标记：marker 会参与行盒计算，先插会把盒撑高、
    // 读数整体偏移（96px 字号能差 6.8px）。
    const rect = wrapper.getBoundingClientRect();
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;line-height:0;font-size:0;vertical-align:baseline";
    wrapper.appendChild(marker);
    const value = { ascent: marker.getBoundingClientRect().top - rect.top, box: rect.height };
    wrapper.remove();
    probes.set(key, value);
    return value;
  };
  /**
   * 量一段文本（text 为空时只给字体度量）。
   * @returns {{width:number, ascent:number, descent:number, strutAscent:number, normalLineHeight:number, xHeight:number, trimWidth:number, spaceWidth:number}}
   */
  const measure = (style, text, node) => {
    const host = node && node.host ? node.host : null;
    const font = fontOf(style || {});
    const spacing = style && style.letterSpacing && style.letterSpacing !== "normal" ? String(style.letterSpacing) : "0px";
    const value = text == null ? "" : String(text);
    const key = font + "|" + spacing + "|" + hostKey(host) + "|" + value;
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
    const layoutProbe = probe(font, sample, host);
    // 行盒上下沿：按该样式自己的 line-height 量（style.lineHeight 可能缺省为 normal）。
    const lineProbe = probeLine(font, (style && style.lineHeight) || "normal", sample, host);
    // 没有探针（无 DOM）时退回 canvas 的字体盒：上下沿与自然行高都由它给。
    const trimmed = value.trim();
    // 宽度也按**布局**量（有元素上下文时）：canvas 只吃显式字体串，与布局不同源
    // （默认族段落整行 177.67 对 185.11；inline-flex-trim 的行宽差 0.74px）。
    const run = value ? layoutRun(font, spacing, host, layoutText) : null;
    const layoutWidth = run ? run.width : 0;
    const trimRun = trimmed && trimmed !== value
      ? layoutRun(font, spacing, host, transformText(trimmed, style && style.textTransform))
      : null;
    const trimWidth = trimRun ? trimRun.width : (layoutWidth > 0 ? layoutWidth : m.width);
    const result = {
      width: value ? (layoutWidth > 0 ? layoutWidth : m.width) : 0,
      ascent,
      descent,
      strutAscent: layoutProbe.strutAscent > 0 ? layoutProbe.strutAscent : ascent,
      normalLineHeight: layoutProbe.natural > 0 ? layoutProbe.natural : ascent + descent,
      xHeight,
      trimWidth,
      // 折叠空格的宽度也按布局量：16px Times 里 canvas 给 4.0、布局给 4.73，
      // 差的那 0.73px 会一路累积成整行偏移（inline-flex-trim 的第二行）。
      spaceWidth: (layoutRun(font, spacing, host, " ") || { width: ctx.measureText(" ").width }).width,
      lineAscent: lineProbe.ascent,
      lineBoxHeight: lineProbe.box
    };
    cache.set(key, result);
    return result;
  };

  /**
   * 按布局量一段文字：宽度 + 逐字符步进（同一宿主、同一字体上下文）。
   * 没有元素上下文（或容器放不进可布局块）时返回 null，调用方退回 canvas。
   */
  const layoutRun = (font, spacing, host, text) => {
    const value = text == null ? "" : String(text);
    const key = "run|" + font + "|" + spacing + "|" + hostKey(host) + "|" + value;
    const cached = cache.get(key);
    if (cached) return cached;
    if (typeof document === "undefined" || !document.body || typeof document.createRange !== "function"
      || !host || /[\r\n]/.test(value)) {
      return null;
    }
    const wrapper = probeHost(font, host);
    wrapper.style.lineHeight = "normal";
    wrapper.textContent = value;
    const lefts = [];
    let offset = 0;
    for (const ch of Array.from(value)) {
      const start = offset;
      offset += ch.length;
      const range = document.createRange();
      range.setStart(wrapper.firstChild, start);
      range.setEnd(wrapper.firstChild, offset);
      const list = range.getClientRects();
      lefts.push(list && list.length ? list[list.length - 1].left : null);
    }
    const width = wrapper.getBoundingClientRect().width;
    wrapper.remove();
    if (width <= 0) return null;
    const first = lefts.find((left) => left != null);
    const base = first == null ? 0 : first;
    const measured = lefts.map((left, index) => {
      if (left == null) return null;
      const next = lefts[index + 1];
      return next == null ? width - (left - base) : next - left;
    });
    if (!measured.every((step) => step != null)) return null;
    const result = { width, advances: measured };
    cache.set(key, result);
    return result;
  };

  /**
   * 逐字符步进（每个码点一个数）：断行只要它，内核不碰字体。
   * 按码点算前缀宽再取差，各行加回去就是整段宽，不会一路上累积误差。
   */
  const advances = (style, text, node) => {
    const host = node && node.host ? node.host : null;
    const font = fontOf(style || {});
    const spacing = style && style.letterSpacing && style.letterSpacing !== "normal" ? String(style.letterSpacing) : "0px";
    const value = text == null ? "" : String(text);
    const key = "adv|" + font + "|" + spacing + "|" + hostKey(host) + "|" + value;
    const cached = cache.get(key);
    if (cached) return cached;
    // 有真实元素时按**布局**量（与 measure 的宽度共用同一个 layoutRun）。
    // text-transform 改的是真正排版的文本：advances 必须量变换后的字符
    // （text-mechanics 的 .upper 漏了这一步，整行宽 164.83 而非 202.22，字形被压到 0.815 倍）。
    const drawn = transformText(value, style && style.textTransform);
    const run = layoutRun(font, spacing, host, drawn);
    if (run) {
      cache.set(key, run.advances);
      return run.advances;
    }
    apply(font, spacing);
    const out = [];
    let previous = 0;
    let consumed = 0;
    for (const ch of Array.from(drawn)) {
      consumed += ch.length;
      const width = ctx.measureText(drawn.slice(0, consumed)).width;
      out.push(width - previous);
      previous = width;
    }
    cache.set(key, out);
    return out;
  };

  return { measure, advances, fontOf, clear() { cache.clear(); probes.clear(); } };
}

export default createTextMeasure;
