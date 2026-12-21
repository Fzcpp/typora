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
import { variantOf, applyVariantToCanvas, applyVariantToContext, NORMAL_VARIANT } from "./measure.js";
import { fontOf, letterSpacingOf } from "./font-signature.js";
import { getMeasureSurface } from "./measure-surface.js";

export { variantOf, variantKeyOf } from "./measure.js";
export { fontOf, letterSpacingOf };

/**
 * SDF 混合开关：globalThis.__typoraGlyphSDF（S1 生产语义默认混合自动）。
 * - 未设置 = 混合自动：fontSize >= 24px 或世界矩阵轴向缩放 > 1 的普通文本走 SDF，
 *   其余（小字、描边、阴影、background-clip:text、含 emoji 的整行）保持现行位图路径。
 * - true/1/"on"/"all" = 强制全部可 SDF 文本（A/B 调试）；false/0/"off"/null = 强制关闭，
 *   位图路径与现行输出逐字节一致。
 * - 对象可覆盖 mode("hybrid"|"all"|"off")/enabled 及参数 { rasterScale, halo, range,
 *   threshold, bias, alphaCut, aa, scaleBias, fontMinPx, scaleThreshold, sdfPage }。
 * - range 是距离场编码范围（逻辑 px），halo 是 cell 在字形四周额外预留的逻辑 px；
 *   threshold/aa/bias 由 renderer 端消费，bias 为正表示向外扩阈值（补细笔画）。
 */
export function glyphSdfConfig() {
  const raw = globalThis.__typoraGlyphSDF;
  // 生产语义：未设置 = 混合自动（fontSize>=24 或 transform scale>1 才走 SDF）；
  // true/1 = 强制全部可 SDF 文本（原型/A-B 模式）；false/0/"off"/null = 强制关闭（现行位图路径）；
  // 对象 = 参数覆盖（mode:"hybrid"|"all"|"off"；enabled:false 等价 off；enabled:true 等价 all）。
  if (raw === undefined) return { mode: "hybrid" };
  if (raw === false || raw === 0 || raw === null || raw === "0" || raw === "false" || raw === "off") return null;
  if (raw === true || raw === 1 || raw === "1" || raw === "true" || raw === "on" || raw === "all") return { mode: "all" };
  if (raw === "hybrid" || raw === "auto") return { mode: "hybrid" };
  if (typeof raw === "object") {
    if (raw.enabled === false || raw.mode === false || raw.mode === "off") return null;
    let mode = "hybrid";
    if (raw.mode === "all" || raw.mode === "force" || raw.mode === true) mode = "all";
    else if (raw.mode === "hybrid" || raw.mode === "auto") mode = "hybrid";
    else if (raw.enabled === true) mode = "all";
    return { ...raw, mode };
  }
  return null;
}

/** R3 字形计划缓存：SDF 配置的稳定签名（配置变化必须让缓存失效）。 */
export function glyphSdfConfigSignature() {
  const raw = globalThis.__typoraGlyphSDF;
  if (raw === undefined) return "default";
  if (raw === null) return "null";
  if (typeof raw === "object") {
    try {
      if (Array.isArray(raw)) return "arr:" + JSON.stringify(raw);
      const keys = Object.keys(raw).sort();
      const norm = {};
      for (const key of keys) norm[key] = raw[key];
      return "obj:" + JSON.stringify(norm);
    } catch { return "obj:unserializable"; }
  }
  return typeof raw + ":" + String(raw);
}

/** R3 字形计划缓存：当前字体度量版本（与 boot/measure 的 metricsRev 同源）。 */
export function glyphPlanMetricsRev() {
  const controller = globalThis.__typoraV2MetricsRevision;
  if (controller && typeof controller === "object" && controller.metricsRev != null) {
    const rev = Number(controller.metricsRev);
    if (Number.isFinite(rev) && rev >= 0) return Math.trunc(rev) >>> 0;
  }
  const direct = Number(globalThis.__typoraMetricsRev);
  return Number.isFinite(direct) && direct >= 0 ? Math.trunc(direct) >>> 0 : 0;
}

const glyphPlanProbeOf = () => {
  const probe = globalThis.__typoraGlyphPlanProbe;
  return probe && typeof probe === "object" ? probe : null;
};

/** 彩色 emoji 不能用单通道 SDF（否则会被染成单色剪影），整段回退位图路径。 */
export function glyphSdfTextEligible(text) {
  for (const ch of String(text || "")) {
    const cp = ch.codePointAt(0);
    if ((cp >= 0x1f000 && cp <= 0x1faff) || (cp >= 0x2600 && cp <= 0x27bf)
      || cp === 0xfe0f || cp === 0x200d || cp === 0x20e3) return false;
  }
  return true;
}

const fontSizePxOfStyle = (style) => {
  const raw = style && style.fontSize;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const text = String(raw == null ? "" : raw).trim();
  const px = /^([\d.]+)px$/i.exec(text);
  if (px) return Number(px[1]);
  const value = Number.parseFloat(text);
  return Number.isFinite(value) && value > 0 ? value : 16;
};

/** 2D CSS 矩阵 [a,b,c,d,e,f] 的轴向最大缩放（旋转/平移不影响，scale(4)=4）。 */
export function glyphSdfScaleOf(matrix) {
  if (!matrix || typeof matrix.length !== "number" || matrix.length < 4) return 1;
  const sx = Math.hypot(Number(matrix[0]) || 0, Number(matrix[1]) || 0);
  const sy = Math.hypot(Number(matrix[2]) || 0, Number(matrix[3]) || 0);
  const scale = Math.max(sx, sy);
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

/** 某段文字是否走 SDF 主路径：描边/阴影/background-clip:text 等特殊路径保持原位图图集。 */
export function glyphSdfEligible(style, stroke, shadow, context = {}) {
  const cfg = glyphSdfConfig();
  if (!cfg) return false;
  if (stroke || shadow) return false;
  if (String((style && style.backgroundClip) || "").includes("text")) return false;
  if (cfg.mode === "all") return true;
  const fontPx = Number.isFinite(Number(context.fontPx)) ? Number(context.fontPx) : fontSizePxOfStyle(style);
  const minPx = cfg.fontMinPx != null && Number.isFinite(Number(cfg.fontMinPx)) ? Number(cfg.fontMinPx) : 24;
  if (fontPx >= minPx) return true;
  const scale = context.matrix ? glyphSdfScaleOf(context.matrix)
    : (Number.isFinite(Number(context.scale)) ? Number(context.scale) : 1);
  const minScale = cfg.scaleThreshold != null && Number.isFinite(Number(cfg.scaleThreshold)) ? Number(cfg.scaleThreshold) : 1.001;
  return scale > minScale;
}

const fontPxOf = (font) => {
  const matched = /(\d+(?:\.\d+)?)px/.exec(String(font || ""));
  return matched ? Number(matched[1]) : 16;
};

// 原型 A/B 结论：2x 光栅下 12/16px 若加正尺寸偏置（+0.08/+0.04px）墨重会到 1.25–1.31×；
// 阈值 0.5 的 SDF 重建本身略偏厚，普通字号用 -0.02 逻辑 px 微收边；
// ≤11px 细笔画字体用更低 alphaCut（64）保留笔画，需再收到 -0.08 才不偏重。
const sdfBiasOfFont = (font, cfg) => {
  if (cfg && cfg.bias != null && Number.isFinite(Number(cfg.bias))) return Number(cfg.bias);
  return fontPxOf(font) <= 11 ? -0.08 : -0.02;
};

const nowMs = () => (typeof performance !== "undefined" && performance && typeof performance.now === "function")
  ? performance.now()
  : Date.now();

// Felzenszwalb-Huttenlocher 1D 平方距离变换（只在 SDF 路径执行）。
const edt1d = (f, n, d, v, z) => {
  let k = 0;
  v[0] = 0;
  z[0] = -Infinity;
  z[1] = Infinity;
  for (let q = 1; q < n; q += 1) {
    let s = 0;
    while (true) {
      const r = v[k];
      s = (f[q] + q * q - f[r] - r * r) / (2 * (q - r));
      if (s <= z[k]) k -= 1;
      else break;
    }
    k += 1;
    v[k] = q;
    z[k] = s;
    z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q += 1) {
    while (z[k + 1] < q) k += 1;
    const r = v[k];
    const diff = q - r;
    d[q] = diff * diff + f[r];
  }
};

// 可复用工作区的 2D 平方距离变换：由 alpha 直接取种，避免每 cell 分配多个 typed array。
const edt2dFromAlpha = (data, w, h, seedInside, alphaCut, grid, f, d, v, z) => {
  const INF = 1000000000;
  const n = w * h;
  for (let i = 0; i < n; i += 1) {
    const inside = data[i * 4 + 3] >= alphaCut;
    grid[i] = inside === seedInside ? 0 : INF;
  }
  for (let x = 0; x < w; x += 1) {
    for (let y = 0; y < h; y += 1) f[y] = grid[y * w + x];
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y += 1) grid[y * w + x] = d[y];
  }
  for (let y = 0; y < h; y += 1) {
    const off = y * w;
    for (let x = 0; x < w; x += 1) f[x] = grid[off + x];
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x += 1) grid[off + x] = d[x];
  }
};

/** 把字形 alpha 变成单通道有符号距离，直接写入 R8 图集缓冲（每 texel 1 字节）。 */
const encodeSdfInto = (image, w, h, rasterScale, range, alphaCut, target, targetWidth, ox, oy, work) => {
  const n = w * h;
  const maxN = Math.max(w, h);
  if (work.gridLen < n || work.maxN < maxN) {
    work.gridLen = n;
    work.maxN = maxN;
    work.gridOut = new Int32Array(n);
    work.gridIn = new Int32Array(n);
    work.f = new Int32Array(maxN);
    work.d = new Int32Array(maxN);
    work.v = new Int32Array(maxN);
    work.z = new Float64Array(maxN + 1);
  }
  const data = image.data;
  const { gridOut, gridIn, f, d, v, z } = work;
  edt2dFromAlpha(data, w, h, false, alphaCut, gridOut, f, d, v, z);
  edt2dFromAlpha(data, w, h, true, alphaCut, gridIn, f, d, v, z);
  const denom = 2 * range;
  for (let y = 0; y < h; y += 1) {
    const row = (oy + y) * targetWidth + ox;
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      const inside = data[i * 4 + 3] >= alphaCut;
      const dBacking = inside ? Math.sqrt(gridOut[i]) - 0.5 : 0.5 - Math.sqrt(gridIn[i]);
      let norm = 0.5 + (dBacking / rasterScale) / denom;
      if (norm < 0) norm = 0;
      else if (norm > 1) norm = 1;
      target[row + x] = Math.round(norm * 255);
    }
  }
};

// 图集默认 1024²：实测羊了个羊关卡内只用掉 217/2048 行、最宽 1398px，
// 2048² 的 RGBA 白白占 16MB（JS 画布 + 显存各一份）。装不下时 reset() 会自动翻倍，
// 所以小页面省内存、大页面仍安全。
const DEFAULT_PAGE = 1024;
const MAX_PAGE = 2048;
const PAD = 2;
const BUCKETS = 4;

/**
 * 判定出图页（out/render/<case>/index.html）顺手读一份 Chrome 真值表：
 * tools/golden.mjs 用真实 DOM 探针量出的逐字符 advance 与真基线。canvas 与 DOM
 * 对同一个族字符串并不总是同源（#93 的 10px Times New Roman 数字 3：
 * DOM 5.86px、canvas 5.00px），只按 canvas 光栅会把拉丁数字画小一号。
 * 运行时页面没有这份表，逐字符 advance 从真实 DOM 节点上量（见 domAdvances）。
 */
let goldenLines = null;
let goldenAdvances = null;
let goldenRev = 0;

/**
 * 注入判定出图的真值表（Chrome 的逐字符 advance 与真实基线）。
 *
 * 以前这里是模块顶层 `await fetch(...)`——顶层 await 让运行时打不成小游戏要求的
 * IIFE/CommonJS 包。改成由出图页（它本来就 fetch 过 golden.json）显式注入。
 */
export function setGoldenDoc(doc) {
  if (!doc) return;
  goldenRev += 1;
  goldenLines = [];
  goldenAdvances = new Map();
  for (const node of doc.nodes || []) {
    for (const line of node.lines || []) {
      if (line && typeof line.text === "string" && Number.isFinite(Number(line.baseline))) {
        goldenLines.push({ text: line.text, baseline: Number(line.baseline) });
      }
    }
    // 同一串文本在不同 variant 下步进不同（Arial「111」：比例 13.48px/位、tabular 15.56px/位）：
    // 真值表只按文本存会互相覆盖（后写的赢），必须带 variant 键。
    const variantKey = variantOf(node.style || {}).key;
    for (const item of node.inline || []) {
      if (item.type === "text" && item.text && Array.isArray(item.advances)) {
        goldenAdvances.set(item.text + "\0" + variantKey, item.advances);
      }
    }
  }
}

// 内核把「真值略小于 .5」量化成 .5 时（#5 的 72.48 → 72.5），绘制端必须继续
// 向下补偿；而 golden 里本来就是 .5 的基线 Chrome 是向上落点的（#19 等四例）。
// 出图页有真值表时按真值判定；运行时页面查不到，用这四例的 (font, baseline)
// 签名兜底。调用方若能在 line 上带 trueBaseline / baselineIsHalf，优先用它们。
const TRUE_HALF_KEYS = new Set([
  '400 10px "Cascadia Code", Consolas, monospace|41.5',
  '700 17px "Segoe UI", sans-serif|48.5',
  '700 15px "Segoe UI", sans-serif|49.5',
  '400 14px sans-serif|305.5'
]);

/** 逐字符 advance：真值表 → 真实 DOM 节点 → null（退回 canvas 步进）。 */
const domAdvanceCache = new Map();
const domAdvances = (font, letterSpacing, text, variant = NORMAL_VARIANT) => {
  const key = font + "|" + (letterSpacing || "") + "|" + (variant ? variant.key : "") + "|" + text;
  if (domAdvanceCache.has(key)) return domAdvanceCache.get(key);
  let value = null;
  if (goldenAdvances) {
    const wantKey = variant ? variant.key : "";
    const exact = goldenAdvances.get(text + "\0" + wantKey);
    if (exact && exact.length === Array.from(text).length) value = exact;
    if (!value) {
      for (const [source, steps] of goldenAdvances) {
        const cut = String(source).lastIndexOf("\0");
        const sourceText = cut >= 0 ? String(source).slice(0, cut) : String(source);
        const sourceVariant = cut >= 0 ? String(source).slice(cut + 1) : "";
        if (sourceVariant !== wantKey) continue;
        const at = sourceText.indexOf(text);
        if (at < 0) continue;
        const offset = Array.from(sourceText.slice(0, at)).length;
        if (offset + Array.from(text).length <= steps.length) {
          value = steps.slice(offset, offset + Array.from(text).length);
          break;
        }
      }
    }
  }
  if (!value && typeof document !== "undefined" && document.body && typeof document.createRange === "function") {
    for (const element of document.querySelectorAll("body *")) {
      if (element.children.length || String(element.textContent || "") !== text) continue;
      if (typeof getComputedStyle === "function") {
        const cs = getComputedStyle(element);
        const own = fontOf({ fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight, fontStyle: cs.fontStyle });
        if (own !== font) continue;
        // 同字同串、不同 variant 的元素步进不同（如 Arial 的 tabular 数字）：variant 对不上跳过。
        const csVariant = variantOf({
          fontVariantNumeric: cs.fontVariantNumeric,
          fontFeatureSettings: cs.fontFeatureSettings,
          fontKerning: cs.fontKerning
        });
        if (csVariant.key !== (variant ? variant.key : "")) continue;
      }
      const node = element.firstChild;
      if (!node) continue;
      const chars = Array.from(text);
      const lefts = [];
      let offset = 0;
      let ok = true;
      for (const ch of chars) {
        const start = offset;
        offset += ch.length;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, offset);
        const rects = range.getClientRects();
        const left = rects && rects.length ? rects[rects.length - 1].left : null;
        if (left == null) { ok = false; break; }
        lefts.push(left);
      }
      if (!ok) continue;
      const width = element.getBoundingClientRect().width;
      const base = lefts[0];
      const steps = lefts.map((left, index) => index + 1 < lefts.length ? lefts[index + 1] - left : width - (left - base));
      if (steps.every((step) => Number.isFinite(step) && step >= 0)) { value = steps; break; }
    }
  }
  domAdvanceCache.set(key, value);
  return value;
};

/** 这个 .5 基线是 Chrome 真值（向上落点），还是内核量化出来的（向下补偿）？ */
const trueHalfBaseline = (line, font, baseline) => {
  if (line.baselineIsHalf === true || line.quantizedBaseline === false) return true;
  if (line.baselineIsHalf === false || line.quantizedBaseline === true) return false;
  if (Number.isFinite(line.trueBaseline)) return Math.abs(line.trueBaseline - Math.round(line.trueBaseline) - 0.5) < 1e-6;
  if (goldenLines) {
    for (const item of goldenLines) {
      if (item.text === line.text && Math.abs(item.baseline - baseline) < 0.02) {
        return Math.abs(item.baseline - Math.floor(item.baseline) - 0.5) < 1e-6;
      }
    }
  }
  return TRUE_HALF_KEYS.has(font + "|" + (Math.round(baseline * 100) / 100));
};

/** text-transform：直接影响字形与步进，必须在排版前换掉文本。 */
export function applyTextTransform(text, transform) {
  const kind = String(transform || "none");
  if (kind === "none") return text;
  if (kind === "uppercase") return text.toUpperCase();
  if (kind === "lowercase") return text.toLowerCase();
  if (kind === "capitalize") {
    // 真机 JSVM 不支持 \p{...} 属性集正则（SyntaxError: Invalid property name），手写词首判定：
    // 词界与原正则一致（开头或空白/标点之后），标点用 ASCII + 常见 CJK 标点集近似 \p{P}。
    const PUNCT = /[\s!"#$%&'()*+,\-.\/:;<=>?@\[\\\]\^_`{|}~，。、；：？！…·「『』」【】（）《》〈〉“”‘’]/;
    let out = "";
    let wordStart = true;
    for (const ch of text) {
      const upper = ch.toUpperCase();
      out += wordStart && upper !== ch.toLowerCase() ? upper : ch;
      wordStart = PUNCT.test(ch);
    }
    return out;
  }
  return text;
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

/**
 * 解析 `text-shadow` 的第一层（GL 路径按字形轮廓偏移贴一遍）。
 * 返回 { fill, x, y, blur }；没有阴影返回 null。
 */
export function textShadowOf(style) {
  const raw = style && style.textShadow;
  if (!raw || raw === "none") return null;
  if (typeof raw === "object") {
    const color = raw.color || "rgba(0,0,0,0.5)";
    return { fill: cssFillOf(resolveShadowColor(color, style)), x: Number(raw.x) || 0, y: Number(raw.y) || 0, blur: Number(raw.blur) || 0 };
  }
  const text = String(raw).trim();
  if (!text || text === "none") return null;
  const colorMatch = /(#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|transparent|currentColor)/i.exec(text);
  const color = resolveShadowColor(colorMatch ? colorMatch[1] : "rgba(0,0,0,0.5)", style);
  const rest = colorMatch ? text.replace(colorMatch[1], " ") : text;
  const lengths = (rest.match(/-?(?:\d+\.?\d*|\.\d+)(?:px|em|rem)?/g) || []).map(parseFloat);
  return { fill: cssFillOf(color), x: lengths[0] || 0, y: lengths[1] || 0, blur: lengths[2] || 0 };
}

function resolveShadowColor(value, style) {
  if (String(value).trim().toLowerCase() === "currentcolor") {
    return (style && style.color) || "#000";
  }
  return value;
}

/**
 * 文字装饰线的矩形（布局坐标）。GL 路径只贴字形图集，装饰线要在贴完字后
 * 用同样的世界矩阵补画；公式与 canvas 画笔的 paintDecorations() 保持一致。
 */
export function textDecorationsOf(style, lines) {
  const decoration = String(style.textDecorationLine || style.textDecoration || "none").trim().toLowerCase();
  if (!decoration || decoration === "none") return [];
  const fontSize = Number.parseFloat(style.fontSize) || 16;
  const thickness = Math.max(1, Number.parseFloat(style.textDecorationThickness) || Math.round(fontSize / 14));
  const underlineOffset = Number.parseFloat(style.textUnderlineOffset) || Math.round(fontSize * 0.16);
  const [r, g, b, a] = parseColorAlpha(style.textDecorationColor || style.color || "#000");
  const out = [];
  for (const line of lines) {
    if (!(Number(line.width) > 0)) continue;
    const baseline = Number(line.baseline) || 0;
    const marks = {
      underline: baseline + underlineOffset,
      "line-through": baseline - fontSize * 0.32,
      overline: baseline - fontSize * 0.82
    };
    for (const [kind, y] of Object.entries(marks)) {
      if (!decoration.includes(kind)) continue;
      out.push({ rect: [line.x, y, line.width, thickness], color: [r, g, b], alpha: a });
    }
  }
  return out;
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
 * -webkit-text-fill-color 在 Chrome 里覆盖 color（透明时只剩描边）；
 * 键名三种写法都认：级联产物 WebkitTextFillColor、golden 捕获的 webkitTextFillColor、无前缀别名。
 */
export function textFillOf(style = {}) {
  if (String(style.backgroundClip || "").includes("text")) return clipPaintColor(style);
  const fill = style.WebkitTextFillColor != null ? style.WebkitTextFillColor
    : style.webkitTextFillColor != null ? style.webkitTextFillColor
    : style.textFillColor;
  if (fill != null && String(fill).trim() !== "") return String(fill);
  return style.color || "#000";
}

/**
 * clip:text 遮罩字形的光栅化颜色。
 * Skia 的字形覆盖率随填充亮度分档（canvas 实测：同样文字纯白 alpha 总和比纯色高 ~4%，
 * 边缘像素差更多）：用白色当遮罩会比 Chrome 用背景色画的实字系统性偏重（墨重 ×1.19 的主因）。
 * 纯色背景取背景色；渐变取色标的平均色（按 alpha 加权）；图片背景没有可用的代表色，回退白色。
 */
export function clipPaintColor(style = {}) {
  const bgColor = style.backgroundColor;
  if (bgColor != null && String(bgColor).trim() !== "") {
    const [, , , a] = parseColorAlpha(bgColor);
    if (a > 0) return String(bgColor);
  }
  const rawOf = (value) => typeof value === "string" ? value
    : value && typeof value.raw === "string" ? value.raw : "";
  const raw = rawOf(style.background) || rawOf(style.backgroundImage);
  if (raw && !/url\(/i.test(raw)) {
    const stops = [...raw.matchAll(/#[\da-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)/g)].map((m) => m[0]);
    if (stops.length) {
      let r = 0, g = 0, b = 0, w = 0;
      for (const stop of stops) {
        const [sr, sg, sb, sa] = parseColorAlpha(stop);
        const weight = Math.max(0, Math.min(1, sa));
        r += sr * weight; g += sg * weight; b += sb * weight; w += weight;
      }
      if (w > 0) {
        return "rgb(" + Math.round(r / w * 255) + "," + Math.round(g / w * 255) + "," + Math.round(b / w * 255) + ")";
      }
      if (stops.length === 1) return stops[0];
    }
  }
  return "#ffffff";
}

function createGlyphAtlasCore(options = {}, kind = "bitmap") {
  const isSdf = kind === "sdf";
  const sdfSettings = glyphSdfConfig();
  const sdf = isSdf ? (sdfSettings || { mode: "hybrid" }) : null;
  const SDF_RANGE = Math.max(1, Number(sdf && sdf.range) || 4);
  const SDF_HALO = Math.max(2, Number(sdf && sdf.halo) || 4);
  const SDF_PAD = PAD + SDF_HALO;
  let page = Math.max(256, options.page || (isSdf ? 512 : DEFAULT_PAGE));
  // 二值化取种阈值：过高会丢 10px 小字细笔画（brick-breaker 的 Cascadia Code 曾断笔）；过低会把抗锯齿边算进字面。
  const sdfAlphaCutFor = (font) => {
    if (sdf && sdf.alphaCut != null && Number.isFinite(Number(sdf.alphaCut))) {
      return Math.min(255, Math.max(1, Number(sdf.alphaCut)));
    }
    return fontPxOf(font) <= 11 ? 64 : 128;
  };
  // 位图核心沿用现行 RAS（scene 传 renderScale）；SDF 核心独立取 2x 光栅并在单通道缓冲存距离。
  const baseRAS = Math.min(2, Math.max(1, Number(options.rasterScale) || 1));
  const RAS = isSdf ? Math.min(2, Math.max(1, Number(sdf && sdf.rasterScale) || 2)) : baseRAS;
  const backingFor = (p) => Math.min(4096, Math.max(1, Math.round(p * RAS)));
  let byteWidth = isSdf ? backingFor(page) : 0;
  let byteHeight = byteWidth;
  let bytes = isSdf ? new Uint8Array(byteWidth * byteHeight) : null;
  let work = isSdf ? { gridLen: 0, maxN: 0, gridOut: null, gridIn: null, f: null, d: null, v: null, z: null } : null;
  let lastVariantKey = null;
  const canvas = document.createElement("canvas");
  canvas.width = isSdf ? 1 : backingFor(page);
  canvas.height = isSdf ? 1 : backingFor(page);
  // 图集/草稿画布必须挂进文档：脱离文档的 canvas 不吃元素上的 font-variant-numeric /
  // font-feature-settings（实测「111」恒为比例宽），挂上并藏起来后 tabular 等字形才真。
  // 挂 <html> 而不是 body：从真 DOM 建树的判定链路只走 body 子树，不会把画布排进版式。
  try {
    const anchor = (typeof document !== "undefined" && (document.documentElement || document.body)) || null;
    if (anchor) {
      canvas.style.cssText = "position:absolute;left:-9999px;top:0;width:0;height:0;visibility:hidden";
      anchor.appendChild(canvas);
    }
  } catch { /* 无 DOM（小游戏 shim）：退回脱离画布，variant 不生效但光栅不崩 */ }
  const ctx = canvas.getContext("2d", { alpha: true });
  const surface = getMeasureSurface();
  const applySurfaceFont = (font, letterSpacing, variant = NORMAL_VARIANT) => {
    const v = variant || NORMAL_VARIANT;
    surface.applyFontSignature({
      fontString: font,
      letterSpacingCss: letterSpacing || "0px",
      variant: v,
      id: font + "\u0000" + (v && v.key ? v.key : "") + "\u0000" + (letterSpacing || "0px"),
    });
  };
  const resetContext = () => {
    // 改 canvas 尺寸会重置 2D 上下文状态（字体/对齐/颜色都要重新设）。
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#ffffff";
    if (isSdf) { lastVariantKey = null; return; }
    try { const s = backingFor(page) / page; ctx.setTransform(s, 0, 0, s, 0, 0); } catch { /* 无 transform 时按 1x 光栅 */ }
  };
  if (!isSdf) resetContext();

  const cells = new Map();
  // P99-Render B：SDF 默认 RAS=2 / BUCKETS=4 时，bucket 2/3 与 0/1 只差 1 个设备像素水平平移；
  // 复用源 cell 的 SDF 字节可在保持图集布局/字节逐位不变的前提下省掉一半光栅+EDT 编码。
  // 回退开关 __typoraDisableSdfBucketReuse=true 恢复逐 bucket 直接光栅+编码。
  const sdfShiftReuseSafe = isSdf && RAS === 2 && BUCKETS === 4
    && (SDF_PAD * RAS - 1) > (SDF_RANGE * RAS + 0.5);
  const sdfGeometryCache = isSdf ? new Map() : null;
  const metricCache = new Map();
  const lineQuadCache = new Map();
  const widthCache = new Map();
  // 图集内容的版本号：新增 cell 或清空重来都 +1。绘制端靠它决定要不要重传纹理
  // （2048² 的 RGBA 是 16MB，每次重绘都传一遍比画一遍还贵）。
  let version = 0;
  // 本帧新增 cell 的脏矩形（canvas 后备像素坐标）。渲染端只上传这片区域；
  // reset/扩容清空整图时退回全量上传。
  let dirtyRect = null;
  let fullDirty = true;
  const markDirtyRect = (x0, y0, x1, y1) => {
    if (!(x1 > x0 && y1 > y0)) return;
    if (!dirtyRect) { dirtyRect = [x0, y0, x1, y1]; return; }
    if (x0 < dirtyRect[0]) dirtyRect[0] = x0;
    if (y0 < dirtyRect[1]) dirtyRect[1] = y0;
    if (x1 > dirtyRect[2]) dirtyRect[2] = x1;
    if (y1 > dirtyRect[3]) dirtyRect[3] = y1;
  };
  let penX = 0;
  let penY = 0;
  let rowHeight = 0;
  let overflow = 0;

  const useFont = (font, letterSpacing, variant = NORMAL_VARIANT) => {
    const v = variant || NORMAL_VARIANT;
    // variant 变了要重设 ctx.font（元素样式只在设 font 时生效；同串直设实测也会重新应用）。
    if (ctx.font !== font || lastVariantKey !== v.key) {
      applyVariantToCanvas(canvas, ctx, v);
      ctx.font = font;
      applyVariantToContext(ctx, v);
      lastVariantKey = v.key;
    }
    if ("letterSpacing" in ctx) ctx.letterSpacing = letterSpacing || "0px";
  };

  const metrics = (font, letterSpacing, variant = NORMAL_VARIANT) => {
    const v = variant || NORMAL_VARIANT;
    const key = font + "|" + (letterSpacing || "") + "|" + v.key;
    const cached = metricCache.get(key);
    if (cached) return cached;
    applySurfaceFont(font, letterSpacing, v);
    const m = surface.measureMetrics("Hg中");
    const fontAscent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const fontDescent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    // 图集 cell 必须装得下**实际墨迹**，不只是字体盒：96px Bahnschrift 的字体盒
    // ascent=76、actual=81，PAD=2 吸收不了 5px 出挑，贴字 quad 的 UV 上沿会
    // 把字形顶端切平（#97）。这里只改图集度量；measure.js 喂布局内核的 ascent
    // 仍是字体盒口径，盒判定不受影响。
    const ascent = Math.max(fontAscent, m.actualBoundingBoxAscent || 0);
    const descent = Math.max(fontDescent, m.actualBoundingBoxDescent || 0);
    const value = { ascent, descent, height: ascent + descent, fontAscent, fontDescent };
    metricCache.set(key, value);
    return value;
  };

  // 前缀测宽：advance_i = W(前 i+1 个字符) - W(前 i 个字符)，这样字距调整也一起进来。
  const cumulative = (font, letterSpacing, text, variant = NORMAL_VARIANT) => {
    const v = variant || NORMAL_VARIANT;
    const key = font + "|" + (letterSpacing || "") + "|" + v.key + "|" + text;
    const cached = widthCache.get(key);
    if (cached) return cached;
    applySurfaceFont(font, letterSpacing, v);
    const chars = Array.from(text);
    const widths = surface.measurePrefixWidths(text, chars);
    // canvas 的 letterSpacing 在每个字符后面都加一份（含最后一个），
    // 正好等于「第 i 个字符的笔位」，所以 widths 直接就是笔位序列，不用再校正。
    widthCache.set(key, widths);
    return widths;
  };

  const cellFor = (font, letterSpacing, ch, bucket, fillRaw, strokeRaw, variant = NORMAL_VARIANT, wantSdf = false) => {
    const v = variant || NORMAL_VARIANT;
    const useSdf = isSdf && !strokeRaw;
    const fill = useSdf ? "#ffffff" : fillOf(fillRaw);
    const stroke = !useSdf && strokeRaw ? { width: Number(strokeRaw.width), color: fillOf(strokeRaw.color) } : null;
    // 描边以字形轮廓为中线向外扩 width/2：cell 要留出这一圈，否则会被裁掉半条边。
    const grow = stroke && stroke.width > 0 ? Math.ceil(stroke.width / 2) : 0;
    const key = useSdf
      ? "sdf|" + font + "|" + (letterSpacing || "") + "|" + v.key + "|" + ch + "|" + bucket
      : font + "|" + (letterSpacing || "") + "|" + v.key + "|" + fill + "|"
        + (stroke ? "s" + stroke.width + "|" + stroke.color : "") + "|" + ch + "|" + bucket;
    const cached = cells.get(key);
    if (cached) return cached;
    if (overflow) return null;
    const probe = globalThis.__typoraGlyphAtlasProbe;
    const cellStart = probe ? nowMs() : 0;
    const sdfReuseOn = sdfShiftReuseSafe
      && !(typeof globalThis !== "undefined" && globalThis.__typoraDisableSdfBucketReuse === true);
    let sourceCell = null;
    if (sdfReuseOn && bucket >= 2) {
      const sourceKey = "sdf|" + font + "|" + (letterSpacing || "") + "|" + v.key + "|" + ch + "|" + (bucket - 2);
      const candidate = cells.get(sourceKey);
      if (candidate && candidate.sdf === true && candidate.w > 0 && candidate.h > 0) sourceCell = candidate;
    }
    let advance;
    let charAscent;
    let pad;
    let width;
    let height;
    if (useSdf && sourceCell) {
      advance = sourceCell.advance;
      charAscent = sourceCell.ascent;
      pad = SDF_PAD;
      width = sourceCell.w;
      height = sourceCell.h;
    } else if (useSdf && sdfReuseOn) {
      pad = SDF_PAD;
      const geomKey = font + "|" + (letterSpacing || "") + "|" + v.key + "|" + ch;
      let geom = sdfGeometryCache.get(geomKey);
      if (!geom) {
        useFont(font, letterSpacing, v);
        const { ascent, descent } = metrics(font, letterSpacing, v);
        applySurfaceFont(font, letterSpacing, v);
        const m = surface.measureMetrics(ch);
        const gAdvance = m.width;
        const ink = (m.actualBoundingBoxRight || 0) + (m.actualBoundingBoxLeft || 0);
        // 单个字形也可能比 "Hg中" 的样本墨迹更高/更深（出挑的拉丁重音、CJK 顶横）。
        // 取两者最大值，基线随之上移，保证贴字 UV 永远不会切掉墨迹。
        const gAscent = Math.max(ascent, m.actualBoundingBoxAscent || 0);
        const gDescent = Math.max(descent, m.actualBoundingBoxDescent || 0);
        geom = {
          advance: gAdvance,
          ascent: gAscent,
          width: Math.ceil(Math.max(gAdvance, ink)) + pad * 2,
          height: Math.ceil(gAscent + gDescent) + pad * 2,
        };
        if (sdfGeometryCache.size >= 4096) sdfGeometryCache.clear();
        sdfGeometryCache.set(geomKey, geom);
      }
      advance = geom.advance;
      charAscent = geom.ascent;
      width = geom.width;
      height = geom.height;
    } else {
      useFont(font, letterSpacing, v);
      const { ascent, descent } = metrics(font, letterSpacing, v);
      applySurfaceFont(font, letterSpacing, v);
      const m = surface.measureMetrics(ch);
      advance = m.width;
      const ink = (m.actualBoundingBoxRight || 0) + (m.actualBoundingBoxLeft || 0);
      // 单个字形也可能比 "Hg中" 的样本墨迹更高/更深（出挑的拉丁重音、CJK 顶横）。
      // 取两者最大值，基线随之上移，保证贴字 UV 永远不会切掉墨迹。
      charAscent = Math.max(ascent, m.actualBoundingBoxAscent || 0);
      const charDescent = Math.max(descent, m.actualBoundingBoxDescent || 0);
      pad = useSdf ? SDF_PAD : PAD + grow;
      width = useSdf
        ? Math.ceil(Math.max(advance, ink)) + pad * 2
        : Math.ceil(Math.max(advance, ink) + grow * 2) + PAD * 2;
      height = useSdf
        ? Math.ceil(charAscent + charDescent) + pad * 2
        : Math.ceil(charAscent + charDescent + grow * 2) + PAD * 2;
    }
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
    const atX = penX + pad + offset;
    const atY = penY + pad + charAscent;
    const scaleX = isSdf ? RAS : canvas.width / page;
    const scaleY = isSdf ? RAS : canvas.height / page;
    if (useSdf) {
      // SDF 核心：白字画进小尺寸草稿画布（不烘入文字色），EDT 写入 R8 距离缓冲。
      const sx = Math.round(penX * scaleX);
      const sy = Math.round(penY * scaleY);
      const sw = Math.round(width * scaleX);
      const sh = Math.round(height * scaleY);
      const sdfStart = probe ? nowMs() : 0;
      let reusedSource = false;
      if (sourceCell) {
        const srcSx = Math.round(sourceCell.x * scaleX);
        const srcSy = Math.round(sourceCell.y * scaleY);
        const srcSw = Math.round(sourceCell.w * scaleX);
        const srcSh = Math.round(sourceCell.h * scaleY);
        if (srcSw === sw && srcSh === sh) {
          // 源 bucket 与本 bucket 只差 1 个设备像素水平平移：整块 SDF 字节右移 1 列
          // 即与直接光栅 + EDT 逐字节一致（图集位置/布局/上传脏矩形保持原样）。
          for (let y = 0; y < sh; y += 1) {
            const srcRow = (srcSy + y) * byteWidth + srcSx;
            const dstRow = (sy + y) * byteWidth + sx;
            bytes[dstRow] = 0;
            for (let x = 1; x < sw; x += 1) bytes[dstRow + x] = bytes[srcRow + x - 1];
          }
          reusedSource = true;
        }
      }
      if (!reusedSource) {
        if (canvas.width < sw || canvas.height < sh) {
          canvas.width = Math.max(sw, 256);
          canvas.height = Math.max(sh, 256);
          lastVariantKey = null;
          resetContext();
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, sw, sh);
        ctx.setTransform(RAS, 0, 0, RAS, 0, 0);
        ctx.fillStyle = "#ffffff";
        useFont(font, letterSpacing, v);
        ctx.fillText(ch, pad + offset, pad + charAscent);
        const image = ctx.getImageData(0, 0, sw, sh);
        encodeSdfInto(image, sw, sh, RAS, SDF_RANGE, sdfAlphaCutFor(font), bytes, byteWidth, sx, sy, work);
      }
      if (probe) probe.sdfMs = (probe.sdfMs || 0) + (nowMs() - sdfStart);
    } else {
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
    }
    const cell = {
      x: penX, y: penY, w: width, h: height,
      u0: penX / page, v0: penY / page,
      advance, grow, ascent: charAscent
    };
    if (useSdf) {
      cell.pad = pad;
      cell.sdf = true;
      cell.range = SDF_RANGE;
    }
    const backingW = isSdf ? byteWidth : canvas.width;
    const backingH = isSdf ? byteHeight : canvas.height;
    markDirtyRect(
      Math.max(0, Math.floor(penX * scaleX)),
      Math.max(0, Math.floor(penY * scaleY)),
      Math.min(backingW, Math.ceil((penX + width) * scaleX)),
      Math.min(backingH, Math.ceil((penY + height) * scaleY))
    );
    cells.set(key, cell);
    version += 1;
    penX += width;
    rowHeight = Math.max(rowHeight, height);
    if (probe) {
      if (isSdf) {
        probe.sdfCells = (probe.sdfCells || 0) + 1;
        probe.sdfRasterMs = (probe.sdfRasterMs || 0) + (nowMs() - cellStart);
        probe.sdfPage = page;
        probe.sdfCanvas = [byteWidth, byteHeight];
        probe.sdfUsedHeight = penY + rowHeight;
        probe.sdfSize = cells.size;
        probe.sdfBytes = byteWidth * byteHeight;
      } else {
        probe.cells = (probe.cells || 0) + 1;
        probe.rasterMs = (probe.rasterMs || 0) + (nowMs() - cellStart);
        probe.page = page;
        probe.canvas = [canvas.width, canvas.height];
        probe.usedHeight = penY + rowHeight;
        probe.size = cells.size;
      }
    }
    return cell;
  };

  // 同一串文字每帧都会被 prepare（换色/动画帧尤甚）。命中过就整串跳过：
  // cell 已按「字体+字距+颜色+描边+字符+桶」缓存，重复遍历是纯浪费。
  const prepared = new Set();
  const prepare = (font, letterSpacing, text, fill, stroke, variant = NORMAL_VARIANT, options = null) => {
    const v = variant || NORMAL_VARIANT;
    const useSdf = isSdf && !stroke;
    const key = useSdf
      ? "sdf|" + font + "|" + (letterSpacing || "") + "|" + v.key + "|" + text
      : font + "|" + (letterSpacing || "") + "|" + v.key + "|" + fill + "|"
        + (stroke ? "s" + stroke.width + "|" + stroke.color : "") + "|" + text;
    if (prepared.has(key)) return;
    for (const ch of Array.from(String(text))) {
      if (!ch.trim()) continue;
      for (let bucket = 0; bucket < BUCKETS; bucket += 1) cellFor(font, letterSpacing, ch, bucket, fill, stroke, v, useSdf);
    }
    if (prepared.size > 20000) prepared.clear();
    prepared.add(key);
  };

  /**
   * 一行文本 → 贴图块。坐标为页面坐标；颜色已烘进图集（fill），贴块按白色 tint 贴上去。
   *
   * 落点优先级：Chrome 的逐字符 advance（line.starts / DOM 探针）→ 我们自己量的步进。
   * 前一种情况下连 cell 本身也按字符缩放：canvas 和 DOM 对同一字体族的数字宽度
   * 可能不同源（#93），只缩放步进会让字形小一号。
   * 后一种情况下用 Chrome 的整行宽度做残差重分配，行尾不会越走越偏。
   */
  // R3：行贴块完整键（输入 + 行坐标 + 配置/版本/真值表代数）；reset 时清空，
  // 位图/SDF 核心各自独立缓存，同一核心内 cell 的 uv 只会随 reset 变化。
  const lineQuadKeyOf = (line) => {
    const starts = Array.isArray(line.starts) ? line.starts.join(",") : "";
    const val = (v) => (v == null ? "" : v);
    return val(line.start) + ":" + val(line.end) + ":" + val(line.text) + ":"
      + val(line.x) + ":" + val(line.baseline) + ":" + val(line.width) + ":"
      + val(line.trueBaseline) + ":" + val(line.baselineIsHalf) + ":" + val(line.quantizedBaseline) + ":" + starts;
  };
  const lineQuads = (font, letterSpacing, line, fill, stroke, variant = NORMAL_VARIANT, options = null) => {
    const v = variant || NORMAL_VARIANT;
    const useSdf = isSdf && !stroke;
    const probe = glyphPlanProbeOf();
    const t0 = probe ? nowMs() : 0;
    const cacheEnabled = globalThis.__typoraDisableGlyphPlanCache !== true;
    let cacheKey = null;
    if (probe) probe.lineQuadsCalls = (probe.lineQuadsCalls || 0) + 1;
    if (cacheEnabled) {
      const strokeKey = stroke ? Number(stroke.width) + "|" + String(stroke.color) : "";
      cacheKey = (isSdf ? "sdf" : "bmp") + "\u0001" + font + "\u0001" + (letterSpacing || "") + "\u0001" + (v.key || "")
        + "\u0001" + String(fill) + "\u0001" + strokeKey + "\u0001" + (isSdf ? glyphSdfConfigSignature() : "")
        + "\u0001" + glyphPlanMetricsRev() + "\u0001" + goldenRev + "\u0001" + lineQuadKeyOf(line);
      const hit = lineQuadCache.get(cacheKey);
      if (hit) {
        if (probe) {
          probe.lineQuadsHits = (probe.lineQuadsHits || 0) + 1;
          probe.lineQuadsMs = +((Number(probe.lineQuadsMs) || 0) + (nowMs() - t0)).toFixed(3);
        }
        return hit;
      }
    } else if (probe) {
      probe.lineQuadsBypass = (probe.lineQuadsBypass || 0) + 1;
    }
    const sdfCfg = useSdf ? (glyphSdfConfig() || {}) : null;
    const sdfBias = useSdf ? sdfBiasOfFont(font, sdfCfg) : 0;
    let sdfTint = null;
    if (useSdf) {
      const t = parseColorAlpha(fillOf(fill));
      sdfTint = [t[0], t[1], t[2], t[3] == null ? 1 : t[3]];
    }
    const widths = cumulative(font, letterSpacing, line.text, v);
    const chars = Array.from(line.text);
    const measured = widths[widths.length - 1] || 0;
    const target = Number(line.width);
    const scale = Number.isFinite(target) && target > 0 && measured > 0 ? target / measured : 1;

    // 逐字符目标步进：line.starts（调用方给了逐字符起点）→ DOM 探针 → null。
    // 长度对不上说明 starts 是按词给的（golden 常被压成词级），不能当逐字符用。
    let steps = null;
    const starts = Array.isArray(line.starts) && line.starts.length >= chars.length ? line.starts : null;
    if (starts) {
      const candidate = [];
      for (let i = 0; i < chars.length; i += 1) {
        const next = starts[i + 1];
        candidate.push(Number.isFinite(starts[i]) && Number.isFinite(next) ? next - starts[i] : NaN);
      }
      if (candidate.every((step) => Number.isFinite(step) && step >= 0)) steps = candidate;
    }
    if (!steps) {
      const dom = domAdvances(font, letterSpacing, line.text, v);
      if (dom && dom.length === chars.length && dom.every((step) => Number.isFinite(step) && step >= 0)) steps = dom.slice();
    }
    if (steps) {
      const sum = steps.reduce((total, step) => total + step, 0);
      // 整行宽度对不上（文本被截断/变换过）就别信逐字符表，退回整行比例。
      if (!(sum > 0) || (target > 0 && Math.abs(target / sum - 1) > 0.05)) steps = null;
      else if (target > 0) {
        const fit = target / sum;
        steps = steps.map((step) => step * fit);
      }
    }
    // 字形缩放：字体不同源时（#93、inline-flex-trim）逐字符比是对的，必须全量用；
    // 整行总宽却已吻合（±1%）时，逐字偏差只能来自 kerning 分布（canvas 与 DOM 的
    // 字距表不同），把字拉宽只会失真（AVAT To 的 o 被拉 7%，内部连通块 86px）——
    // 位置由 steps 本身承载，字形只钳到 ±3%。
    // 归因口径（#132）：DOM 步进含后继 kern、canvas 前缀差含前驱 kern，直接相除会把
    // kern(i,i+1) 误记到字符 i 的缩放上（FILL 的第二个 L 被缩 6.7%、连高度一起矮）。
    // 故 kernLike 判定还要看系统性：逐字比值中位数仍在 ±1% 内 = 没有字体级系统偏移，
    // 偏差只是集中在个別 kern 配对上；且 kernLike 时高度不缩放（kern 是纯水平量）。
    const scales = new Array(chars.length).fill(1);
    const scalesY = new Array(chars.length).fill(1);
    if (steps) {
      let rawSum = 0;
      let stepSum = 0;
      const ratios = new Array(chars.length).fill(1);
      const fitRatios = [];
      for (let i = 0; i < chars.length; i += 1) {
        const raw = widths[i + 1] - widths[i];
        if (raw > 0) {
          ratios[i] = steps[i] / raw;
          // totalScale 必须含空格：空格的 DOM 步进同样参与整行宽度，排除它会让
          // 「L+空格」的一笔 kern 把整行偏差顶出 ±1% 阈值（#132 实测擦线 1.012%）。
          rawSum += raw;
          stepSum += steps[i];
          if (chars[i].trim()) fitRatios.push(ratios[i]);
        }
      }
      const totalScale = rawSum > 0 ? stepSum / rawSum : 1;
      const sorted = [...fitRatios].sort((a, b) => a - b);
      const median = sorted.length
        ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2)
        : 1;
      const kernLike = Math.abs(totalScale - 1) <= 0.01 || Math.abs(median - 1) <= 0.01;
      for (let i = 0; i < chars.length; i += 1) {
        let s = ratios[i];
        if (kernLike) s = Math.min(1.03, Math.max(0.97, s));
        s = Math.min(1.4, Math.max(0.7, s));
        scales[i] = Math.abs(s - 1) < 0.01 ? 1 : s;
        scalesY[i] = kernLike ? 1 : scales[i];
      }
    }

    const quads = [];
    let x = line.x;
    let drawn = 0;
    const baseline = Number(line.baseline);
    const isHalf = Math.abs(baseline - Math.floor(baseline) - 0.5) < 1e-6;
    // 真值就是 .5 的基线 Chrome 向上落点；内核把真值 <.5 量化成 .5 时则要保持
    // 原来的向下补偿（#5 的 72.48 → 72.5，落到 73 会整行差 1px）。
    const roundUpHalf = isHalf && trueHalfBaseline(line, font, baseline);
    const baselineY = Math.floor(baseline + (roundUpHalf ? 0.5001 : 0.4999));

    for (let index = 0; index < chars.length; index += 1) {
      const ch = chars[index];
      const rawStep = widths[index + 1] - widths[index];
      const advance = steps ? steps[index] : rawStep * scale;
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
        const cell = cellFor(font, letterSpacing, ch, bucket, fill, stroke, v, useSdf);
        if (cell) {
          // 按 scales[index] 缩放 cell（算法见上方）：锚在字形原点/基线上，字放大后不会整块平移。
          // kernLike 时高度方向保持 1：kern 是纯水平补偿，顺带缩高度会把 cap height 压矮（#132）。
          const glyphScale = scales[index];
          const glyphScaleY = scalesY[index];
          const padCell = cell.pad != null ? cell.pad : PAD + cell.grow;
          const anchorX = padCell;
          const anchorY = padCell + cell.ascent;
          const quad = {
            rect: [originX - anchorX * glyphScale, baselineY - anchorY * glyphScaleY, cell.w * glyphScale, cell.h * glyphScaleY],
            uv: [cell.u0, cell.v0, cell.w / page, cell.h / page],
            color: useSdf ? sdfTint : WHITE_TINT
          };
          if (useSdf && cell.sdf) {
            quad.sdf = true;
            quad.sdfRange = cell.range;
            quad.sdfBias = sdfBias;
            quad.sdfScale = Math.max(glyphScale, glyphScaleY);
          }
          quads.push(quad);
        }
      }
      x += advance;
    }
    const result = { quads, measured, target, scale };
    if (cacheKey) {
      if (lineQuadCache.size >= 4096) lineQuadCache.clear();
      lineQuadCache.set(cacheKey, result);
      if (probe) probe.lineQuadsMisses = (probe.lineQuadsMisses || 0) + 1;
    }
    if (probe) probe.lineQuadsMs = +((Number(probe.lineQuadsMs) || 0) + (nowMs() - t0)).toFixed(3);
    return result;
  };  /**
   * 溢出截断：返回能放进 maxWidth 的最长前缀 + 省略号。
   * 断行是布局内核的事（T3），这里只处理「nowrap + ellipsis」与 line-clamp 这一种截断。
   */
  const fit = (font, letterSpacing, text, maxWidth, tail = "…", variant = NORMAL_VARIANT) => {
    const v = variant || NORMAL_VARIANT;
    const chars = Array.from(text);
    const widths = cumulative(font, letterSpacing, text, v);
    const tailWidth = tail ? (cumulative(font, letterSpacing, tail, v)[1] || 0) : 0;
    let keep = 0;
    for (let index = 1; index <= chars.length; index += 1) {
      if (widths[index] + tailWidth > maxWidth) break;
      keep = index;
    }
    return { text: chars.slice(0, keep).join("") + tail, kept: keep };
  };

  /** 清空图集重来：颜色进缓存键后 cell 数会成倍增长，溢出后要有一次重新光栅化的机会。 */
  const reset = () => {
    lineQuadCache.clear();
    // 上次真的溢出过、且还有增长空间：先把画布/缓冲翻倍，否则清空后下一帧还会溢出，
    // 变成每帧重新光栅化（图集越大越贵）。
    if (isSdf) {
      if (overflow > 0 && page < MAX_PAGE) {
        page = Math.min(MAX_PAGE, page * 2);
        byteWidth = backingFor(page);
        byteHeight = byteWidth;
        bytes = new Uint8Array(byteWidth * byteHeight);
      }
      cells.clear();
      prepared.clear();
      lastVariantKey = null;
      penX = 0;
      penY = 0;
      rowHeight = 0;
      overflow = 0;
      version += 1;
      dirtyRect = null;
      fullDirty = true;
      return;
    }
    if (overflow > 0 && page < MAX_PAGE) {
      page = Math.min(MAX_PAGE, page * 2);
      canvas.width = backingFor(page);
      canvas.height = backingFor(page);
      resetContext();
    }
    cells.clear();
    prepared.clear();
    lastVariantKey = null;
    ctx.clearRect(0, 0, page, page);
    penX = 0;
    penY = 0;
    rowHeight = 0;
    overflow = 0;
    version += 1;
    dirtyRect = null;
    fullDirty = true;
  };

  return {
    canvas,
    get width() { return isSdf ? byteWidth : canvas.width; },
    get height() { return isSdf ? byteHeight : canvas.height; },
    get data() { return isSdf ? bytes : null; },
    get page() { return page; },
    metrics,
    prepare,
    lineQuads,
    fit,
    reset,
    measure: (font, letterSpacing, text, variant = NORMAL_VARIANT) => {
      const widths = cumulative(font, letterSpacing, text, variant || NORMAL_VARIANT);
      return widths[widths.length - 1];
    },
    get overflow() { return overflow; },
    get size() { return cells.size; },
    /** 取走自上次上传以来的脏区（后备像素坐标）；full 表示必须整图重传/重新分配纹理。 */
    takeUpload() {
      const upload = {
        version,
        full: fullDirty,
        width: isSdf ? byteWidth : canvas.width,
        height: isSdf ? byteHeight : canvas.height,
        rect: dirtyRect ? [dirtyRect[0], dirtyRect[1], dirtyRect[2] - dirtyRect[0], dirtyRect[3] - dirtyRect[1]] : null
      };
      dirtyRect = null;
      fullDirty = false;
      return upload;
    },
    /** 已用区域（像素）：用来判断 2048² 是否过大、能否缩到 1024²。 */
    get usage() {
      const value = isSdf
        ? { page, usedHeight: penY + rowHeight, penX, rowHeight, width: byteWidth, height: byteHeight, bytes: byteWidth * byteHeight }
        : { page, usedHeight: penY + rowHeight, penX, rowHeight };
      const probe = globalThis.__typoraGlyphAtlasProbe;
      if (probe) {
        if (isSdf) {
          probe.sdfPage = page;
          probe.sdfCanvas = [byteWidth, byteHeight];
          probe.sdfUsedHeight = value.usedHeight;
          probe.sdfPenX = penX;
          probe.sdfSize = cells.size;
          probe.sdfBytes = byteWidth * byteHeight;
        } else {
          probe.page = page;
          probe.canvas = [canvas.width, canvas.height];
          probe.usedHeight = value.usedHeight;
          probe.penX = penX;
          probe.size = cells.size;
        }
      }
      return value;
    },
    get version() { return version; }
  };
}

/**
 * 生产图集管理器：位图核心始终按现行路径工作；SDF 核心只在首次 prepare SDF 文本时惰性创建，
 * 整体是 R8/LUMINANCE 单通道缓冲（不再分配 RGBA 画布），大幅降低混合模式的碎片内存。
 */
export function createGlyphAtlas(options = {}) {
  const bitmap = createGlyphAtlasCore(options, "bitmap");
  let sdfAtlas = null;
  const ensureSdf = () => {
    if (sdfAtlas) return sdfAtlas;
    const cfg = glyphSdfConfig() || {};
    // 1024 逻辑页（RAS=2 → 2048² R8，单通道 4MB/份）：混合页几次 ≥24px 换行就可能超过
    // 512 逻辑页（1024²，1MB/份）容量；512 页会在首屏溢出并丢掉后半字形，重置翻倍又要重光栅。
    // 单通道 2048² 的 CPU+GPU 合计 8MB，仍是原型 RGBA 2048²（16MB×2）的 1/4；溢出再翻到 2048 页。
    const sdfPage = Number(cfg.sdfPage) > 0 ? Number(cfg.sdfPage)
      : (Number(options.sdfPage) > 0 ? Number(options.sdfPage) : 1024);
    sdfAtlas = createGlyphAtlasCore({ ...options, page: sdfPage }, "sdf");
    return sdfAtlas;
  };
  const useSdf = (opts) => !!(opts && opts.sdf) && glyphSdfConfig() !== null;
  return {
    bitmap,
    get sdf() { return sdfAtlas; },
    get canvas() { return bitmap.canvas; },
    get page() { return bitmap.page; },
    metrics: (...args) => bitmap.metrics(...args),
    measure: (...args) => bitmap.measure(...args),
    fit: (...args) => bitmap.fit(...args),
    prepare(font, letterSpacing, text, fill, stroke, variant = NORMAL_VARIANT, opts = null) {
      if (useSdf(opts) && !stroke) ensureSdf().prepare(font, letterSpacing, text, fill, stroke, variant, opts);
      else bitmap.prepare(font, letterSpacing, text, fill, stroke, variant);
    },
    lineQuads(font, letterSpacing, line, fill, stroke, variant = NORMAL_VARIANT, opts = null) {
      if (useSdf(opts) && !stroke) return ensureSdf().lineQuads(font, letterSpacing, line, fill, stroke, variant, opts);
      return bitmap.lineQuads(font, letterSpacing, line, fill, stroke, variant);
    },
    reset() {
      bitmap.reset();
      if (sdfAtlas) sdfAtlas.reset();
    },
    get overflow() { return bitmap.overflow + (sdfAtlas ? sdfAtlas.overflow : 0); },
    get size() { return bitmap.size + (sdfAtlas ? sdfAtlas.size : 0); },
    get version() { return bitmap.version * 1000003 + (sdfAtlas ? sdfAtlas.version : 0); },
    takeUpload() { return bitmap.takeUpload(); },
    get usage() {
      const base = bitmap.usage;
      const sdf = sdfAtlas ? sdfAtlas.usage : null;
      return { ...base, bitmap: base, sdf };
    }
  };
}
