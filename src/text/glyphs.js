/**
 * 字形图集与行内度量。
 *
 * 分工：光栅化留在平台（canvas2d 的 fillText，和 Chrome 自己画 DOM 文字同一套 Skia 字形管线），
 * GL 只负责把字形块按 uv 贴上去并按颜色着色。布局内核以后换成 Rust，这条边界不变。
 *
 * 定位：Windows 版 Chrome 的 DOM 文字**不做水平亚像素**，每个字形原点取整（笔位仍按分数累加），
 * 所以这里也把字形原点四舍五入到整数再用 0 号桶光栅化。CJK 的步进本来就是整数，两种策略重合，
 * 拉丁字母一旦按分数落点就会比 Chrome 糊一圈抗锯齿（实测 ink +15%）。
 * 如果以后要在别的平台跑，把 SUBPIXEL_BUCKETS 打开即可（已留好桶的实现）。
 */

const DEFAULT_PAGE = 2048;
const PAD = 2;
const BUCKETS = 4;

/** 计算样式 → canvas font 字符串。 */
export function fontOf(style = {}) {
  const family = style.fontFamily ? String(style.fontFamily) : "sans-serif";
  const size = style.fontSize ? String(style.fontSize) : "16px";
  const weight = style.fontWeight ? String(style.fontWeight) : "400";
  const italic = style.fontStyle && style.fontStyle !== "normal" ? String(style.fontStyle) + " " : "";
  return italic + weight + " " + size + " " + family;
}

/** text-transform：直接影响字形与步进，必须在排版前换掉文本。 */
export function applyTextTransform(text, transform) {
  const kind = String(transform || "none");
  if (kind === "none") return text;
  if (kind === "uppercase") return text.toUpperCase();
  if (kind === "lowercase") return text.toLowerCase();
  if (kind === "capitalize") {
    return text.replace(/(^|[\s\p{P}])(\p{L})/gu, (whole, lead, ch) => lead + ch.toUpperCase());
  }
  return text;
}

export function letterSpacingOf(style = {}) {
  const raw = style.letterSpacing;
  if (!raw || raw === "normal") return "0px";
  return String(raw);
}

export function createGlyphAtlas(options = {}) {
  const page = Math.max(256, options.page || DEFAULT_PAGE);
  const canvas = document.createElement("canvas");
  canvas.width = page;
  canvas.height = page;
  const ctx = canvas.getContext("2d", { alpha: true });
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#ffffff";

  const cells = new Map();
  const metricCache = new Map();
  const widthCache = new Map();
  let penX = 0;
  let penY = 0;
  let rowHeight = 0;
  let overflow = 0;

  const useFont = (font, letterSpacing) => {
    if (ctx.font !== font) ctx.font = font;
    if ("letterSpacing" in ctx) ctx.letterSpacing = letterSpacing || "0px";
  };

  const metrics = (font, letterSpacing) => {
    const key = font + "|" + (letterSpacing || "");
    const cached = metricCache.get(key);
    if (cached) return cached;
    useFont(font, letterSpacing);
    const m = ctx.measureText("Hg中");
    const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    const value = { ascent, descent, height: ascent + descent };
    metricCache.set(key, value);
    return value;
  };

  // 前缀测宽：advance_i = W(前 i+1 个字符) - W(前 i 个字符)，这样字距调整也一起进来。
  const cumulative = (font, letterSpacing, text) => {
    const key = font + "|" + (letterSpacing || "") + "|" + text;
    const cached = widthCache.get(key);
    if (cached) return cached;
    useFont(font, letterSpacing);
    const chars = Array.from(text);
    const widths = [0];
    let prefix = "";
    for (const ch of chars) {
      prefix += ch;
      widths.push(ctx.measureText(prefix).width);
    }
    // canvas 的 letterSpacing 在每个字符后面都加一份（含最后一个），
    // 正好等于「第 i 个字符的笔位」，所以 widths 直接就是笔位序列，不用再校正。
    widthCache.set(key, widths);
    return widths;
  };

  const cellFor = (font, letterSpacing, ch, bucket) => {
    const key = font + "|" + (letterSpacing || "") + "|" + ch + "|" + bucket;
    const cached = cells.get(key);
    if (cached) return cached;
    if (overflow) return null;
    useFont(font, letterSpacing);
    const { ascent, descent } = metrics(font, letterSpacing);
    const m = ctx.measureText(ch);
    const advance = m.width;
    const ink = (m.actualBoundingBoxRight || 0) + (m.actualBoundingBoxLeft || 0);
    const width = Math.ceil(Math.max(advance, ink)) + PAD * 2;
    const height = Math.ceil(ascent + descent) + PAD * 2;
    if (penX + width > page) {
      penX = 0;
      penY += rowHeight;
      rowHeight = 0;
    }
    if (penY + height > page) {
      overflow += 1;
      return null;
    }
    const offset = bucket / BUCKETS;
    ctx.fillText(ch, penX + PAD + offset, penY + PAD + ascent);
    const cell = {
      x: penX, y: penY, w: width, h: height,
      u0: penX / page, v0: penY / page,
      advance
    };
    cells.set(key, cell);
    penX += width;
    rowHeight = Math.max(rowHeight, height);
    return cell;
  };

  const prepare = (font, letterSpacing, text) => {
    for (const ch of Array.from(String(text))) {
      if (!ch.trim()) continue;
      for (let bucket = 0; bucket < BUCKETS; bucket += 1) cellFor(font, letterSpacing, ch, bucket);
    }
  };

  /**
   * 一行文本 → 贴图块。坐标为页面坐标，颜色由调用方给。
   *
   * 落点优先级：Chrome 给的逐字符偏移（line.starts）→ 我们自己量的步进。
   * 自己量的时候用 Chrome 的整行宽度做残差重分配，行尾不会越走越偏。
   */
  const lineQuads = (font, letterSpacing, line, color) => {
    const { ascent } = metrics(font, letterSpacing);
    const widths = cumulative(font, letterSpacing, line.text);
    const chars = Array.from(line.text);
    const measured = widths[widths.length - 1] || 0;
    const target = Number(line.width);
    const scale = Number.isFinite(target) && target > 0 && measured > 0 ? target / measured : 1;
    const starts = Array.isArray(line.starts) ? line.starts : null;
    const quads = [];
    let x = line.x;
    let drawn = 0;
    // 基线取整用「四舍五入、.5 向下」：Chrome 的基线是 LayoutUnit 分数（72.484），
    // 内核对齐后可能给到 72.5，round 会进位到 73、整行差 1px（inline-boxes 的 middle）。
    const top = Math.floor(line.baseline + 0.4999) - ascent - PAD;
    for (let index = 0; index < chars.length; index += 1) {
      const ch = chars[index];
      const advance = (widths[index + 1] - widths[index]) * scale;
      if (ch.trim()) {
        const pen = starts && Number.isFinite(starts[drawn]) ? line.x + starts[drawn] : x;
        drawn += 1;
        // BUCKETS = 1：字形原点取整（Windows 的 Chrome 就这么落点）。
        // BUCKETS > 1：按 1/BUCKETS 像素分桶光栅化，笔位继续按分数累加。
        let originX = Math.round(pen);
        let bucket = 0;
        if (BUCKETS > 1) {
          const floor = Math.floor(pen);
          originX = floor;
          bucket = Math.min(BUCKETS - 1, Math.max(0, Math.round((pen - floor) * BUCKETS)));
        }
        const cell = cellFor(font, letterSpacing, ch, bucket);
        if (cell) quads.push({ rect: [originX - PAD, top, cell.w, cell.h], uv: [cell.u0, cell.v0, cell.w / page, cell.h / page], color });
      }
      x += advance;
    }
    return { quads, measured, target, scale };
  };  /**
   * 溢出截断：返回能放进 maxWidth 的最长前缀 + 省略号。
   * 断行是布局内核的事（T3），这里只处理「nowrap + ellipsis」与 line-clamp 这一种截断。
   */
  const fit = (font, letterSpacing, text, maxWidth, tail = "…") => {
    const chars = Array.from(text);
    const widths = cumulative(font, letterSpacing, text);
    const tailWidth = tail ? (cumulative(font, letterSpacing, tail)[1] || 0) : 0;
    let keep = 0;
    for (let index = 1; index <= chars.length; index += 1) {
      if (widths[index] + tailWidth > maxWidth) break;
      keep = index;
    }
    return { text: chars.slice(0, keep).join("") + tail, kept: keep };
  };

  return {
    canvas,
    page,
    metrics,
    prepare,
    lineQuads,
    fit,
    measure: (font, letterSpacing, text) => {
      const widths = cumulative(font, letterSpacing, text);
      return widths[widths.length - 1];
    },
    get overflow() { return overflow; }
  };
}
