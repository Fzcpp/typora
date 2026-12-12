/**
 * CSS mask 解析与光栅化（场景绘制端用）。
 *
 * v1 支持：mask-image / -webkit-mask-image 的 linear-gradient、radial-gradient 与 url()，
 * alpha 模式（mask-mode 的默认匹配源：渐变/图片都按 alpha），mask-size（auto/px/%/cover/contain）、
 * mask-position（关键字与长度/百分比）、mask-repeat（repeat 与 no-repeat，其余按 repeat 近似）、
 * mask-origin（border-box 默认 / padding-box / content-box）。多层 mask 只取第一层。
 * repeating-* 渐变按普通渐变处理（已知简化）。
 */

const splitTop = (text) => {
  const out = [];
  let depth = 0;
  let buffer = "";
  for (const ch of String(text)) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (buffer) out.push(buffer);
      buffer = "";
    } else buffer += ch;
  }
  if (buffer) out.push(buffer);
  return out;
};

const firstLayer = (value) => {
  const text = String(value || "").trim();
  if (!text || text === "none") return "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    else if (text[i] === "," && depth === 0) return text.slice(0, i).trim();
  }
  return text;
};

const unquote = (value) => {
  const text = String(value || "").trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
};

/** 取第一层 mask-image 并分类。 */
export function maskImageOf(style = {}) {
  const candidates = [style.maskImage, style.WebkitMaskImage, style.mask, style.WebkitMask];
  for (const candidate of candidates) {
    if (candidate == null || String(candidate).trim() === "") continue;
    const layer = firstLayer(candidate);
    if (!layer || layer === "none") continue;
    const url = /^url\(([\s\S]*)\)$/i.exec(layer);
    if (url) return { kind: "url", url: unquote(url[1]) };
    if (/gradient\(/i.test(layer)) return { kind: "gradient", css: layer };
    // 简写里可能混着 position/size/repeat：从 token 里找梯度或 url
    const grad = /(?:repeating-)?(?:linear|radial)-gradient\([\s\S]*\)/i.exec(layer);
    if (grad) return { kind: "gradient", css: grad[0] };
    const urlAny = /url\(([^)]*)\)/i.exec(layer);
    if (urlAny) return { kind: "url", url: unquote(urlAny[1]) };
  }
  return null;
}

const DIRECTIONS = { top: 0, right: 90, bottom: 180, left: 270 };

/**
 * 渐变 CSS → 光栅化所需的解析结果。
 * stops: [{offset: 0..1|null, color: cssColor}]；未给位置的由调用方按 CSS 规则补齐。
 */
export function parseMaskGradient(css) {
  const match = /^(repeating-linear-gradient|linear-gradient|radial-gradient)\(([\s\S]*)\)$/i.exec(String(css || "").trim());
  if (!match) return null;
  const parts = [];
  let depth = 0;
  let buffer = "";
  for (const ch of match[2]) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(buffer.trim()); buffer = ""; }
    else buffer += ch;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  if (parts.length < 2) return null;

  const stops = [];
  let center = null;
  let angle = 180; // 默认 to bottom
  let shape = "circle";
  let first = parts[0];
  const lower = first.toLowerCase();
  if (!match[1].toLowerCase().startsWith("radial")) {
    if (/^-?[\d.]+deg$/i.test(first)) {
      angle = Number.parseFloat(first);
    } else if (/^-?[\d.]+rad$/i.test(first)) {
      angle = (Number.parseFloat(first) * 180) / Math.PI;
    } else if (lower.startsWith("to ")) {
      const words = lower.slice(3).trim().split(/\s+/);
      if (words.length === 1 && DIRECTIONS[words[0]] != null) angle = DIRECTIONS[words[0]];
      else if (words.length === 2) {
        // 角向：按所在边框比例算魔角（magic corner），这里近似为对角方向。
        const dx = words.includes("right") ? 1 : words.includes("left") ? -1 : 0;
        const dy = words.includes("bottom") ? 1 : words.includes("top") ? -1 : 0;
        angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
      } else return null;
    } else {
      stops.push(first);
    }
  } else {
    // radial：首段可能是形状/尺寸/位置描述（circle at 50% 50% 等），也可能直接是色标。
    if (/^[\d.%a-z-]+(\s+at\s+[\s\S]+)?$/i.test(first) && !/#|rgb|hsl|black|white|red|green|blue|transparent|currentcolor/i.test(first)) {
      const atAt = lower.split(/\s+at\s+/);
      const headWords = atAt[0].trim().split(/\s+/);
      if (headWords.includes("ellipse")) shape = "ellipse";
      if (atAt[1]) center = atAt[1].trim();
    } else {
      stops.push(first);
    }
  }
  for (let i = 1; i < parts.length; i++) stops.push(parts[i]);
  if (!stops.length) return null;
  const parsed = stops.map((stop) => {
    const tokens = splitTop(stop);
    // 色标 = 颜色 + 可选位置；颜色可能是 rgb(...) 函数（含空格）。
    const text = String(stop).trim();
    const colorMatch = /^#[0-9a-fA-F]{3,8}|^rgba?\([^)]*\)|^hsla?\([^)]*\)|^[a-zA-Z]+/.exec(text);
    if (!colorMatch) return null;
    const color = colorMatch[0];
    const rest = text.slice(color.length).trim();
    const posToken = rest.split(/\s+/)[0];
    let offset = null;
    if (posToken && /^-?[\d.]+%$/.test(posToken)) offset = Number.parseFloat(posToken) / 100;
    else if (posToken && /^-?[\d.]+(?:px|em)?$/.test(posToken)) offset = { px: Number.parseFloat(posToken) };
    void tokens;
    return { offset, color };
  }).filter(Boolean);
  if (!parsed.length) return null;
  return {
    type: match[1].toLowerCase().startsWith("radial") ? "radial" : "linear",
    angle,
    shape,
    center,
    stops: parsed
  };
}

/** 补齐色标位置：首尾默认 0/1，中间均分（CSS 规则简化版）。offset 为 px 的先归一到线长。 */
export function fillStopOffsets(stops, lineLength) {
  const out = stops.map((stop) => ({
    offset: stop.offset != null && typeof stop.offset === "object"
      ? (lineLength > 0 ? stop.offset.px / lineLength : 0)
      : stop.offset,
    color: stop.color
  }));
  if (!out.length) return out;
  if (out[0].offset == null) out[0].offset = 0;
  if (out[out.length - 1].offset == null) out[out.length - 1].offset = 1;
  for (let i = 1; i < out.length - 1; i++) {
    if (out[i].offset != null) continue;
    let j = i + 1;
    while (out[j].offset == null) j++;
    const from = out[i - 1].offset;
    const to = out[j].offset;
    const span = j - (i - 1);
    for (let k = i; k < j; k++) out[k].offset = from + ((to - from) * (k - (i - 1))) / span;
  }
  for (let i = 1; i < out.length; i++) out[i].offset = Math.max(out[i].offset, out[i - 1].offset);
  return out;
}

const lengthOf = (token, base) => {
  if (token == null) return null;
  const text = String(token).trim();
  if (text === "auto") return null;
  if (text.endsWith("%")) return (Number.parseFloat(text) / 100) * base;
  const n = Number.parseFloat(text);
  return Number.isFinite(n) ? n : null;
};

const positionOf = (value, originSize, tileSize) => {
  const tokens = String(value || "0% 0%").trim().split(/\s+/).filter(Boolean);
  let x = null;
  let y = null;
  const axis = (token) => {
    if (token === "left") return ["x", 0];
    if (token === "right") return ["x", 1];
    if (token === "top") return ["y", 0];
    if (token === "bottom") return ["y", 1];
    if (token === "center") return ["any", 0.5];
    return null;
  };
  const pending = [];
  for (const token of tokens) {
    const kw = axis(token.toLowerCase());
    if (kw) {
      if (kw[0] === "x" && x == null) x = { pct: kw[1] };
      else if (kw[0] === "y" && y == null) y = { pct: kw[1] };
      else pending.push(kw[1]);
    } else if (x == null) x = { raw: token };
    else if (y == null) y = { raw: token };
  }
  if (x == null && pending.length) x = { pct: pending.shift() };
  if (y == null && pending.length) y = { pct: pending.shift() };
  if (x == null) x = { pct: 0 };
  if (y == null) y = { pct: 0.5 };
  const resolve = (v, origin, tile) => {
    const free = origin - tile;
    if (v.pct != null) return free * v.pct;
    if (v.raw != null && String(v.raw).endsWith("%")) return free * (Number.parseFloat(v.raw) / 100);
    return Number.parseFloat(v.raw) || 0;
  };
  return [resolve(x, originSize[0], tileSize[0]), resolve(y, originSize[1], tileSize[1])];
};

/**
 * 解析 mask-size/position/repeat，落到原点盒内的 tile 矩形（相对原点盒左上角）。
 * @param {object} style 计算样式（文本形态）
 * @param {[number,number]} originSize 原点盒宽高（mask-origin 盒）
 * @param {[number,number]|null} natural 图片固有尺寸（渐变传 null = 原点盒尺寸）
 */
export function resolveMaskTile(style = {}, originSize, natural = null) {
  const [ow, oh] = originSize;
  const sizeRaw = String(style.maskSize || style.WebkitMaskSize || "auto").trim().toLowerCase();
  let tileW = null;
  let tileH = null;
  if (sizeRaw === "cover" && natural) {
    const scale = Math.max(ow / natural[0], oh / natural[1]);
    tileW = natural[0] * scale;
    tileH = natural[1] * scale;
  } else if (sizeRaw === "contain" && natural) {
    const scale = Math.min(ow / natural[0], oh / natural[1]);
    tileW = natural[0] * scale;
    tileH = natural[1] * scale;
  } else {
    const parts = sizeRaw.split(/\s+/);
    tileW = lengthOf(parts[0], ow);
    tileH = lengthOf(parts[1], oh);
    if (tileW == null && tileH == null) {
      tileW = natural ? natural[0] : ow;
      tileH = natural ? natural[1] : oh;
    } else if (tileW == null) {
      tileW = natural && natural[1] > 0 ? (tileH * natural[0]) / natural[1] : ow;
    } else if (tileH == null) {
      tileH = natural && natural[0] > 0 ? (tileW * natural[1]) / natural[0] : oh;
    }
  }
  const [px, py] = positionOf(style.maskPosition || style.WebkitMaskPosition, [ow, oh], [tileW, tileH]);
  const repeatRaw = String(style.maskRepeat || style.WebkitMaskRepeat || "").toLowerCase();
  const repeat = !repeatRaw.includes("no-repeat");
  return { x: px, y: py, w: Math.max(1, Math.round(tileW)), h: Math.max(1, Math.round(tileH)), repeat };
}

/** mask-origin 盒在边框盒内的内缩（供场景侧算原点矩形）。 */
export function maskOriginInsets(style = {}) {
  const mode = String(style.maskOrigin || style.WebkitMaskOrigin || "border-box").trim().toLowerCase();
  const border = (name) => Number.parseFloat(String(style[name] ?? 0)) || 0;
  const pad = (name) => Number.parseFloat(String(style[name] ?? 0)) || 0;
  let l = 0, t = 0, r = 0, b = 0;
  if (mode === "padding-box" || mode === "content-box") {
    l += border("borderLeftWidth"); t += border("borderTopWidth");
    r += border("borderRightWidth"); b += border("borderBottomWidth");
  }
  if (mode === "content-box") {
    l += pad("paddingLeft"); t += pad("paddingTop");
    r += pad("paddingRight"); b += pad("paddingBottom");
  }
  return [l, t, r, b];
}

/**
 * 把渐变光栅化成 tile 尺寸的画布（alpha 模式：只看 alpha 通道，颜色照常填）。
 * 浏览器专用（需要 document）；解析失败返回 null。
 */
export function rasterizeMaskGradient(css, width, height) {
  const parsed = parseMaskGradient(css);
  if (!parsed || typeof document === "undefined") return null;
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (parsed.type === "linear") {
    const rad = (parsed.angle * Math.PI) / 180;
    const dx = Math.sin(rad);
    const dy = -Math.cos(rad);
    const len = Math.abs(w * dx) + Math.abs(h * dy);
    const cx = w / 2;
    const cy = h / 2;
    const grad = ctx.createLinearGradient(cx - (dx * len) / 2, cy - (dy * len) / 2, cx + (dx * len) / 2, cy + (dy * len) / 2);
    for (const stop of fillStopOffsets(parsed.stops, len)) grad.addColorStop(Math.min(1, Math.max(0, stop.offset)), stop.color);
    ctx.fillStyle = grad;
  } else {
    let cf = [0.5, 0.5];
    if (parsed.center) {
      const [px, py] = positionOf(parsed.center, [w, h], [0, 0]);
      cf = [w > 0 ? (px + 0) / w : 0.5, h > 0 ? (py + 0) / h : 0.5];
      // positionOf 按 origin-tile 计算，tile 传 0 时 free=origin，结果即绝对坐标
      cf = [px / Math.max(1, w), py / Math.max(1, h)];
    }
    const cx = cf[0] * w;
    const cy = cf[1] * h;
    const farX = Math.max(cx, w - cx);
    const farY = Math.max(cy, h - cy);
    const grad = parsed.shape === "ellipse"
      ? null
      : ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(farX, farY));
    if (grad) {
      for (const stop of fillStopOffsets(parsed.stops, Math.hypot(farX, farY))) {
        grad.addColorStop(Math.min(1, Math.max(0, stop.offset)), stop.color);
      }
      ctx.fillStyle = grad;
    } else {
      // ellipse：把坐标系按轴比缩放，圆形渐变即成椭圆（farthest-corner 的轴长取角点距离）。
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, farY / Math.max(1, farX));
      const egrad = ctx.createRadialGradient(0, 0, 0, 0, 0, farX);
      for (const stop of fillStopOffsets(parsed.stops, farX)) {
        egrad.addColorStop(Math.min(1, Math.max(0, stop.offset)), stop.color);
      }
      ctx.fillStyle = egrad;
      ctx.fillRect(-cx, -cy, w, h);
      ctx.restore();
      ctx.fillStyle = "rgba(0,0,0,0)";
      return canvas;
    }
  }
  ctx.fillRect(0, 0, w, h);
  return canvas;
}

export default maskImageOf;
