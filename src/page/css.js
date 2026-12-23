/**
 * 计算样式 → GL 渲染器认的 CSS 文本。
 *
 * 兼容层的 layoutStyleOf 给的是数字长度与结构化渐变（{type:'linear', stops, raw}），
 * 而 gl/renderer.js 直接在 CSS 文本上做解析（splitTopLevel / parseLinear）。这一层只做
 * 形状转换：数字 → px、结构化图层 → 原文（raw）、其余原样。
 */

import { markSharedCssStyleObject } from "../layout/text-registry.js";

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

const CURRENT_COLOR_RE = /\bcurrentcolor\b/gi;

/**
 * `currentColor` 是「元素继承来的 color」，不是颜色字面量。渲染器只读 CSS 文本，
 * 所以必须在计算样式 → 文本的边界上换成真实颜色，否则 GL 拿不到 token 就按黑画。
 */
function resolveCurrentColor(value, style) {
  if (typeof value !== 'string' || !/\bcurrentcolor\b/i.test(value)) return value;
  const raw = style && typeof style.color === 'string' ? style.color.trim() : '';
  const color = raw && !/^currentcolor$/i.test(raw) ? raw : '#000';
  return value.replace(CURRENT_COLOR_RE, color);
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

const STYLE_CACHE = new WeakMap();

/** Cache renderer-ready styles by computed-style identity and viewport. */
export function createViewportStyleCache() {
  const cache = new WeakMap();
  return {
    get(source, width, height, create, probe = null, extra = null) {
      if (source && typeof source === "object") {
        const cached = cache.get(source);
        if (cached && cached.width === width && cached.height === height && cached.extra === extra) {
          if (probe) probe.hits = (probe.hits || 0) + 1;
          return cached.value;
        }
      }
      const value = create();
      if (source && typeof source === "object") cache.set(source, { width, height, extra, value });
      if (probe) probe.misses = (probe.misses || 0) + 1;
      return value;
    },
    clear(source) {
      if (source && typeof source === "object") cache.delete(source);
    }
  };
}

/**
 * @param {object} style 兼容层的计算样式
 * @returns {object} 渲染器可直接读的样式
 */
// 原 cssStyleOf 纯计算体（逻辑与原函数逐行一致；entriesArg 仅用于 on miss 复用已读属性对，避免二次枚举）。
function computeCssStyleOf(style, entriesArg) {
  const entries = entriesArg === undefined ? Object.entries(style || {}) : entriesArg;
  const out = {};
  // 背景缺省必须是 transparent：渲染器拿不到 backgroundColor 时会按黑色兜底，
  // 于是每个盒都被刷成一块黑（试过整页变黑的版本）。
  for (const [key, value] of entries) {
    if (key.startsWith("--")) continue;
    const text = textOf(key, value);
    if (text == null) continue;
    out[key] = text;
    // 兼容层里行高常存数字（px），渲染器/字体串要 "20px"；无单位倍数保持原样。
    if (key === "lineHeight" && typeof value === "number" && value >= 4) out[key] = value + "px";
  }
  // 阴影：编译器给的是结构化对象（或 boxShadowLayers 数组），渲染器按 CSS 文本解析。
  // 不还原成文本阴影整层丢失——菜单卡下方那一大片差异就是它。
  const shadowText = (shadow) => {
    if (!shadow) return null;
    if (typeof shadow === "string") return shadow;
    if (Array.isArray(shadow)) {
      const parts = shadow.map(shadowText).filter(Boolean);
      return parts.length ? parts.join(", ") : null;
    }
    const px = (value) => (Number.isFinite(Number(value)) ? Number(value) + "px" : "0px");
    return (shadow.inset ? "inset " : "") + px(shadow.x) + " " + px(shadow.y) + " " + px(shadow.blur) + " " + px(shadow.spread) + " " + String(shadow.color || "rgba(0,0,0,.3)");
  };
  if (out.boxShadow == null || typeof out.boxShadow === "object") {
    const source = out.boxShadow != null ? out.boxShadow : style.boxShadowLayers;
    const text = shadowText(source);
    if (text) out.boxShadow = text;
  }
  // text-shadow 的编译值也是结构对象；textOf 不接受对象，直接透传会把阴影整条丢掉。
  if (style && style.textShadow && (out.textShadow == null || typeof out.textShadow === "object")) {
    const raw = style.textShadow;
    if (typeof raw === "string") out.textShadow = raw;
    else if (raw && typeof raw === "object") {
      const px = (value) => (Number.isFinite(Number(value)) ? Number(value) + "px" : "0px");
      out.textShadow = px(raw.x) + " " + px(raw.y) + " " + px(raw.blur) + " " + String(raw.color || "rgba(0,0,0,0.35)");
    }
  }
  // 边框简写：编译器给的是 borderWidth / borderColor / borderStyle（一个值或四值对象），
  // 渲染器按四条边读。不展开就没有边框——关卡卡的卡片因此是空的。
  const SIDES = ["Top", "Right", "Bottom", "Left"];
  for (const [shorthand, suffix] of [["borderWidth", "Width"], ["borderColor", "Color"], ["borderStyle", "Style"]]) {
    const value = out[shorthand];
    if (value == null) continue;
    for (const side of SIDES) {
      const key = "border" + side + suffix;
      if (out[key] != null) continue;
      if (typeof value === "object" && value[side.toLowerCase()] != null) {
        const one = value[side.toLowerCase()];
        out[key] = suffix === "Width" && typeof one === "number" ? one + "px" : String(one);
      } else {
        out[key] = value;
      }
    }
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
    const background = style.background;
    // 只有渐变/图片层才写 backgroundImage；纯色背景的 raw 就是颜色本身，
    // 塞进 backgroundImage 渲染器解析不了，等于背景整个丢失。
    const layers = Array.isArray(background.layers) ? background.layers : [];
    const hasImageLayer = layers.some((layer) => layer && (layer.type === "image" || layer.type === "linear" || layer.type === "radial"));
    if (hasImageLayer) {
      const text = imageTextOf(background);
      if (text !== "none") out.backgroundImage = text;
    }
    // 计算样式里 backgroundColor 默认是 transparent（INITIAL_STYLE），别让它挡住
    // background 简写里的真颜色——`.screen{background:rgba(5,14,12,.38)}` 的蒙版就靠这条。
    if (background.color && (out.backgroundColor == null || out.backgroundColor === "transparent")) {
      out.backgroundColor = background.color;
    }
  }
  // 字符串形态的 background（编译期保留 var() 原串、运行时替换完才成为具体值）：
  // 纯色进 backgroundColor，含渐变/图片函数进 backgroundImage 交渲染器解析。
  // 对象分支只覆盖编译期结构化简写，这条补运行时字符串路径（如 background: var(--blade)）。
  if (style && typeof style.background === "string") {
    const text = style.background.trim();
    if (text && text !== "none") {
      if (/gradient\(|url\(/i.test(text)) {
        if (out.backgroundImage == null) out.backgroundImage = text;
      } else if (out.backgroundColor == null || out.backgroundColor === "transparent") {
        out.backgroundColor = text;
      }
    }
  }
  // letter-spacing 的 em 必须换成 px：canvas 的 ctx.letterSpacing 只认长度单位，
  // 传 ".02em" 会被静默忽略——文本因此每个字符窄 0.34px（按钮宽 129 而非 131）。
  if (typeof out.letterSpacing === "string") {
    const em = /^(-?[\d.]+)em$/.exec(out.letterSpacing.trim());
    if (em) {
      const size = Number.parseFloat(String(out.fontSize));
      if (Number.isFinite(size)) out.letterSpacing = Number(em[1]) * size + "px";
    }
  }
  // -webkit-text-stroke 在编译产物里是结构化对象（{width, color}）：textOf 对没有 raw
  // 的对象返回 null，整条描边被丢掉——空心标题（color: transparent）于是整段消失
  // （水果忍者的标题「水果」二字）。这里原样透传，绘制端按 {width, color} 读。
  const stroke = style && (style.textStroke || style.WebkitTextStroke);
  if (stroke) {
    if (typeof stroke === "object") {
      const width = Number.parseFloat(String(stroke.width));
      if (Number.isFinite(width) && width > 0) {
        out.textStroke = { width, color: resolveCurrentColor(String(stroke.color == null ? "currentColor" : stroke.color), style) };
      }
    } else {
      out.textStroke = String(stroke);
    }
  }
  if (out.backgroundColor == null) out.backgroundColor = "transparent";
  // `inherit` 不是颜色值：留给上层解析（沿树继承），别当黑色画。
  for (const key of ["color", "backgroundColor", "backgroundImage"]) {
    if (out[key] === "inherit") delete out[key];
  }
  // 颜色 token（`currentColor`）可能藏在任何颜色型文本里：阴影、边框、渐变、文字描边。
  for (const key of Object.keys(out)) {
    if (typeof out[key] === "string") out[key] = resolveCurrentColor(out[key], style);
  }
  return out;
}

// 原 cssStyleOf 按输入对象引用缓存的路径：off 时完全走此函数（逻辑与基线逐行一致）。
function cssStyleOfBaseline(style = {}) {
  // 一次布局里同一个节点的样式会被 measure / advances / 字体度量读 3–4 次；
  // 计算样式对象本身是缓存的，按对象身份复用转换结果。
  const cached = STYLE_CACHE.get(style);
  if (cached) return cached;
  const out = computeCssStyleOf(style);
  STYLE_CACHE.set(style, out);
  return out;
}

// CSM-1：值级共享缓存——按「当次 Object.entries 读到的键值」共享同一个结果对象引用。
// 正确性铁律：
//  1) 每次调用实时扫当前属性值（绝不按输入引用缓存值），原地修改输入后哈希/键值随之改变不会拿旧值；
//  2) 哈希只用于定位固定槽位（总数硬上限 2048 条），命中前必须做桶内原始键值精确全等复核（区分 string/number/null/undefined，=== 严格等）；
//  3) cssStyleOf 循环外按名直读的 7 个属性若为非普通 getter/setter/非自身可枚举/继承属性，在任何值读取前直接旁路基线；
//  4) 普通可枚举键全程只被 Object.entries 读一次：桶内比对与 miss 计算全部复用该 entries，绝不二次读取 style[k]；
//  5) 非原始值对象/数组、NaN/±Infinity 不写入值槽（复用 entries 纯计算返回），避免引用比较与 NaN 语义歧义。
const CSS_VALUE_MEMO_NAMED_KEYS = ["boxShadowLayers", "textShadow", "backgroundImage", "background", "textStroke", "WebkitTextStroke", "color"];
const CSS_VALUE_MEMO_MAX_ENTRIES = 2048;
const CSS_VALUE_MEMO_ADMISSION_MASK = CSS_VALUE_MEMO_MAX_ENTRIES - 1;
// 整数哈希 → 候选条目数组（桶链）：不同哈希永不互相驱逐，同哈希/不同哈希碰撞均由精确复核区分。
const cssValueBuckets = new Map();
let cssValueEntryCount = 0;
// 二次出现准入整数标签表（不持对象引用）：全唯一 miss 流只写整数、不插入对象桶，避免纯 miss 的桶分配与 GC 尖峰。
const cssValueSeenTags = new Int32Array(CSS_VALUE_MEMO_MAX_ENTRIES).fill(-1);
const cssValueF64 = new Float64Array(1);
const cssValueU32 = new Uint32Array(cssValueF64.buffer);

function cssValueStringHash(value) {
  const len = value.length;
  if (len === 0) return 0x811c9dc5;
  return ((len * 0x01000193) ^ (value.charCodeAt(0) << 7) ^ (value.charCodeAt(len >>> 1) << 13) ^ (value.charCodeAt(len - 1) << 19)) >>> 0;
}

function cssStyleOfValueMemo(style) {
  if (!style || typeof style !== "object" || Array.isArray(style)) return cssStyleOfBaseline(style);
  // 先守卫循环外按名直读的 7 个属性（尚未读任何值，回退基线时 getter 次数与基线逐字一致）。
  for (let i = 0; i < CSS_VALUE_MEMO_NAMED_KEYS.length; i += 1) {
    const namedKey = CSS_VALUE_MEMO_NAMED_KEYS[i];
    if (namedKey in style) {
      const d = Object.getOwnPropertyDescriptor(style, namedKey);
      if (!d || !d.enumerable || d.get || d.set) return cssStyleOfBaseline(style);
    }
  }
  const entries = Object.entries(style);
  const n = entries.length;
  let sum = 0;
  let xo = 0;
  for (let i = 0; i < n; i += 1) {
    const key = entries[i][0];
    const value = entries[i][1];
    let valueHash;
    if (typeof value === "string") {
      valueHash = cssValueStringHash(value);
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) return computeCssStyleOf(style, entries);
      cssValueF64[0] = value === 0 ? 0 : value;
      valueHash = (cssValueU32[0] ^ Math.imul(cssValueU32[1], 0x9e3779b1)) >>> 0;
    } else if (value === null) {
      valueHash = 11;
    } else if (value === undefined) {
      valueHash = 23;
    } else if (typeof value === "boolean") {
      valueHash = value ? 0x5bd1e995 : 0x1b873593;
    } else {
      return computeCssStyleOf(style, entries);
    }
    const kh = (cssValueStringHash(key) ^ Math.imul(valueHash, 0x85ebca6b)) >>> 0;
    sum = (sum + kh) >>> 0;
    xo = (xo ^ (kh + 0x9e3779b9)) >>> 0;
  }
  let hash = (sum ^ Math.imul(xo, 0x27d4eb2d) ^ Math.imul(n, 0x165667b1)) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d) >>> 0;
  hash = (hash ^ (hash >>> 15)) >>> 0;
  const bucket = cssValueBuckets.get(hash);
  if (bucket !== undefined) {
    for (let b = 0; b < bucket.length; b += 1) {
      const entry = bucket[b];
      if (entry.count !== n) continue;
      const stored = entry.entries;
      let same = true;
      // 键序一致快路径：原始键 === 且原始值 === 逐位复核（桶内精确全等，绝不靠哈希不碰撞洗白）。
      for (let i = 0; i < n; i += 1) {
        if (stored[i][0] !== entries[i][0] || stored[i][1] !== entries[i][1]) { same = false; break; }
      }
      if (!same) {
        // 同内容不同键序：惰性建一次 Map 按 key 查原始 value 做无序精确复核。
        let map = entry.map;
        if (map === null) {
          map = new Map(stored);
          entry.map = map;
        }
        same = map.size === n;
        if (same) {
          for (let i = 0; i < n; i += 1) {
            const k = entries[i][0];
            const v = entries[i][1];
            if (map.get(k) !== v || (v === undefined && !map.has(k))) { same = false; break; }
          }
        }
      }
      if (same) {
        if (!entry.marked) { markSharedCssStyleObject(entry.out); entry.marked = true; }
        return entry.out;
      }
    }
  }
  // 纯计算：复用已读的 entries，且不读不写按输入引用索引的 STYLE_CACHE。
  const out = computeCssStyleOf(style, entries);
  const tagIdx = hash & CSS_VALUE_MEMO_ADMISSION_MASK;
  if (cssValueSeenTags[tagIdx] !== (hash | 0)) {
    cssValueSeenTags[tagIdx] = hash | 0;
    return out;
  }
  const entry = { count: n, entries, map: null, marked: false, out };
  // 容量硬上限 2048 条：满时整表清空重建（spec 允许 clear 整表），始终有界。
  if (cssValueEntryCount >= CSS_VALUE_MEMO_MAX_ENTRIES) {
    cssValueBuckets.clear();
    cssValueEntryCount = 0;
  }
  if (bucket !== undefined) bucket.push(entry);
  else cssValueBuckets.set(hash, [entry]);
  cssValueEntryCount += 1;
  return out;
}

/**
 * @param {object} style 兼容层的计算样式
 * @returns {object} 渲染器可直接读的样式
 */
export function cssStyleOf(style = {}) {
  if (globalThis.__typoraEnableCssStyleValueMemo === true
    && globalThis.__typoraDisableCssStyleValueMemo !== true) {
    return cssStyleOfValueMemo(style);
  }
  return cssStyleOfBaseline(style);
}

export default cssStyleOf;
