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
 *
 * 图集烘焙**文字自己的颜色**（不是白字 + 着色器染色）：Skia 的字形覆盖率按填充色分档，
 * 一律用白字会让非白文字的墨迹偏重 5%～30%，实测表见 cssFillOf。
 */

import { parseColorAlpha } from "../background.js";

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

// 颜色烘进图集后，贴块在着色器里只能按白色 tint：再乘一次文字色会把 rgb 与 alpha 都平方。
const WHITE_TINT = [1, 1, 1, 1];

/**
 * 计算样式里的颜色 → 图集填充色（规范化的 rgba() 串）。
 *
 * 必须用文字自己的颜色光栅化：Skia 的字形覆盖率按填充色分档（实测 15px 同一行文字，
 * 白字填充 / 文字色填充 的覆盖率比）：白与浅灰 1.000 · 黄青绿 1.053 · 薄荷橙紫 1.116 ·
 * 蓝灰 1.175 · 红 1.232 · 深绿近黑 1.296。羊了个羊标语（薄荷 #a8bdb2）因此偏重 11.6%，
 * 与页面实测 +13.4% 吻合。规范化成同一个串，缓存键与 fillStyle 共用它，
 * `rgb(168,189,178)` 与 `#a8bdb2` 也能共用一块 cell。
 */
export function cssFillOf(value) {
  const [r, g, b, a] = parseColorAlpha(value == null || value === "" ? "#000000" : value);
  const byte = (v) => Math.max(0, Math.min(255, Math.round((Number.isFinite(v) ? v : 0) * 255)));
  const alpha = Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1;
  return "rgba(" + byte(r) + "," + byte(g) + "," + byte(b) + "," + (alpha >= 1 ? "1" : String(Math.round(alpha * 1000) / 1000)) + ")";
}

const fillCache = new Map();
const fillOf = (value) => {
  const raw = value == null ? "" : String(value);
  const cached = fillCache.get(raw);
  if (cached) return cached;
  const fill = cssFillOf(raw);
  fillCache.set(raw, fill);
  return fill;
};

/**
 * 元素样式 → 描边参数（-webkit-text-stroke）。
 *
 * 描边必须烘进图集：canvas 的 strokeText 与 DOM 的 text-stroke 是同一套字形管线，
 * 实测同宽度覆盖率吻合（6px：DOM 5178 / canvas 5183；2px：2472 / 2479）。
 * 顺序是**先描边后填充**：Chrome 的填充盖在描边的内侧一半之上，反过来边缘会厚一圈。
 */
export function textStrokeOf(style = {}) {
  // Chrome 的计算样式只有长属性；编译产物里则是结构化的 textStroke 简写。
  // 两条路都认：判定链路吃黄金快照（长属性），生产页面吃编译规则（简写对象）。
  const longWidth = style.webkitTextStrokeWidth != null ? style.webkitTextStrokeWidth : style.WebkitTextStrokeWidth;
  if (longWidth != null && longWidth !== "" && longWidth !== "none") {
    const width = Number.parseFloat(String(longWidth));
    if (!(width > 0)) return null;
    const longColor = style.webkitTextStrokeColor != null ? style.webkitTextStrokeColor : style.WebkitTextStrokeColor;
    return { width, color: longColor ? String(longColor) : (style.color || "#000") };
  }
  const raw = style.textStroke != null ? style.textStroke : style.WebkitTextStroke;
  if (!raw) return null;
  if (typeof raw === "object") {
    const width = Number(raw.width);
    if (!(width > 0)) return null;
    return { width, color: raw.color == null ? (style.color || "#000") : String(raw.color) };
  }
  const width = Number.parseFloat(String(raw));
  if (!(width > 0)) return null;
  return { width, color: style.color || "#000" };
}

/**
 * 元素样式 → 图集填充色。
 * background-clip:text 的字形只当遮罩用（着色器取图集 alpha），文字色是 transparent，
 * 必须用不透明色光栅化，否则遮罩全空、渐变字整条消失。
 */
export function textFillOf(style = {}) {
  return String(style.backgroundClip || "").includes("text") ? "#ffffff" : (style.color || "#000");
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
  // 图集内容的版本号：新增 cell 或清空重来都 +1。绘制端靠它决定要不要重传纹理
  // （2048² 的 RGBA 是 16MB，每次重绘都传一遍比画一遍还贵）。
  let version = 0;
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

  const cellFor = (font, letterSpacing, ch, bucket, fillRaw, strokeRaw) => {
    const fill = fillOf(fillRaw);
    const stroke = strokeRaw ? { width: Number(strokeRaw.width), color: fillOf(strokeRaw.color) } : null;
    // 描边以字形轮廓为中线向外扩 width/2：cell 要留出这一圈，否则会被裁掉半条边。
    const grow = stroke && stroke.width > 0 ? Math.ceil(stroke.width / 2) : 0;
    const key = font + "|" + (letterSpacing || "") + "|" + fill + "|"
      + (stroke ? "s" + stroke.width + "|" + stroke.color : "") + "|" + ch + "|" + bucket;
    const cached = cells.get(key);
    if (cached) return cached;
    if (overflow) return null;
    useFont(font, letterSpacing);
    const { ascent, descent } = metrics(font, letterSpacing);
    const m = ctx.measureText(ch);
    const advance = m.width;
    const ink = (m.actualBoundingBoxRight || 0) + (m.actualBoundingBoxLeft || 0);
    const width = Math.ceil(Math.max(advance, ink) + grow * 2) + PAD * 2;
    const height = Math.ceil(ascent + descent + grow * 2) + PAD * 2;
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
    const atX = penX + PAD + grow + offset;
    const atY = penY + PAD + grow + ascent;
    // 顺序：先填充、后描边。Chrome 的 -webkit-text-stroke 把描边画在填充**之上**
    // （内侧一半压住字形边缘）：反过来的话亮色区域会整整宽出一个描边宽度
    // （实测蓝色 #ff5a6e + 2px 深描边：原版亮区 3-4px，画反了是 5-7px，墨迹 +55%）。
    // 空心字（color: transparent）两种顺序看不出差别，实心描边字一眼就能看出来。
    ctx.fillStyle = fill;
    ctx.fillText(ch, atX, atY);
    if (stroke) {
      ctx.lineWidth = stroke.width;
      ctx.strokeStyle = stroke.color;
      // Chrome（Skia）的文字描边用**圆角连接**：默认的 miter 会在笔画折角甩出尖刺，
      // 把原版本来就有的小缺口填满（实测最大差异块 19×12、22px；换 round 后 11px 通过）。
      ctx.lineJoin = "round";
      ctx.strokeText(ch, atX, atY);
    }
    const cell = {
      x: penX, y: penY, w: width, h: height,
      u0: penX / page, v0: penY / page,
      advance, grow
    };
    cells.set(key, cell);
    version += 1;
    penX += width;
    rowHeight = Math.max(rowHeight, height);
    return cell;
  };

  const prepare = (font, letterSpacing, text, fill, stroke) => {
    for (const ch of Array.from(String(text))) {
      if (!ch.trim()) continue;
      for (let bucket = 0; bucket < BUCKETS; bucket += 1) cellFor(font, letterSpacing, ch, bucket, fill, stroke);
    }
  };

  /**
   * 一行文本 → 贴图块。坐标为页面坐标；颜色已烘进图集（fill），贴块按白色 tint 贴上去。
   *
   * 落点优先级：Chrome 给的逐字符偏移（line.starts）→ 我们自己量的步进。
   * 自己量的时候用 Chrome 的整行宽度做残差重分配，行尾不会越走越偏。
   */
  const lineQuads = (font, letterSpacing, line, fill, stroke) => {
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
        const cell = cellFor(font, letterSpacing, ch, bucket, fill, stroke);
        if (cell) quads.push({ rect: [originX - PAD - cell.grow, top - cell.grow, cell.w, cell.h], uv: [cell.u0, cell.v0, cell.w / page, cell.h / page], color: WHITE_TINT });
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

  /** 清空图集重来：颜色进缓存键后 cell 数会成倍增长，溢出后要有一次重新光栅化的机会。 */
  const reset = () => {
    cells.clear();
    ctx.clearRect(0, 0, page, page);
    penX = 0;
    penY = 0;
    rowHeight = 0;
    overflow = 0;
    version += 1;
  };

  return {
    canvas,
    page,
    metrics,
    prepare,
    lineQuads,
    fit,
    reset,
    measure: (font, letterSpacing, text) => {
      const widths = cumulative(font, letterSpacing, text);
      return widths[widths.length - 1];
    },
    get overflow() { return overflow; },
    get size() { return cells.size; },
    get version() { return version; }
  };
}
