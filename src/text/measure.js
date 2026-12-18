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

import {
  fontSignatureOf as canonicalFontSignatureOf,
  createFontSignatureRegistry,
  legacyFontOf,
  FONT_SIGNATURE_SCHEMA_REV,
  MEASURE_SCHEMA_REV,
} from "./font-signature.js";
import { createMeasureProfiler } from "./measure-profiler.js";
import { createShapingCache, runRecordBytes } from "./shaping-cache.js";
import { getMeasureSurface } from "./measure-surface.js";
import { segmentShapingRuns, calibrateSplitSafety, scriptClassOfText } from "./run-segment.js";

const nowMs = () => (typeof performance !== "undefined" && performance && typeof performance.now === "function"
  ? performance.now()
  : Date.now());

// text-transform 改的是真正排版的文本：uppercase 比源文本宽（21 字符差 37px）。
const transformText = (text, mode) => {
  const value = String(text == null ? "" : text);
  if (!mode || mode === "none") return value;
  if (mode === "uppercase") return value.toUpperCase();
  if (mode === "lowercase") return value.toLowerCase();
  if (mode === "capitalize") {
    // 真机 JSVM 不支持 \p{...} 属性集正则（SyntaxError: Invalid property name），手写词首判定：
    // 词界与原正则一致（开头或空白之后），大小写字母用 toUpper/Lower 不等判定。
    let out = "";
    let wordStart = true;
    for (const ch of value) {
      const upper = ch.toUpperCase();
      out += wordStart && upper !== ch.toLowerCase() ? upper : ch;
      wordStart = /\s/.test(ch);
    }
    return out;
  }
  return value;
};
/**
 * font-variant-numeric / font-feature-settings / font-kerning 三条长属性归一成一个小对象。
 * Chrome 的 canvas 没有 fontVariantNumeric setter，但 **canvas 元素**的 CSS 会在
 * 重新设置 ctx.font 时被吃进去（实测 Arial 40px：「111」60.8 → tabular 66.74，
 * "tnum" 1 同理，slashed-zero / oldstyle 墨迹也变）。所以三条属性统一从这里分发：
 * numeric/features 走元素样式（量宽前重设 ctx.font），kerning 走 ctx.fontKerning。
 */
export const NORMAL_VARIANT = Object.freeze({ numeric: "", features: "", kerning: "", key: "" });

export function variantOf(style = {}) {
  const source = style || {};
  const numericRaw = source.fontVariantNumeric;
  const featuresRaw = source.fontFeatureSettings;
  const kerningRaw = source.fontKerning;
  const numeric = numericRaw && numericRaw !== "normal" ? String(numericRaw) : "";
  const features = featuresRaw && featuresRaw !== "normal" ? String(featuresRaw) : "";
  const kerning = kerningRaw && kerningRaw !== "auto" ? String(kerningRaw) : "";
  if (!numeric && !features && !kerning) return NORMAL_VARIANT;
  return { numeric, features, kerning, key: [numeric, features, kerning].filter(Boolean).join("|") };
}

export const variantKeyOf = (style = {}) => variantOf(style).key;

/** 把 variant 应用到一个画布的 2D 上下文。调用方必须随后（重新）设置 ctx.font 才会生效。 */
export function applyVariantToCanvas(canvas, ctx, variant) {
  const v = variant || NORMAL_VARIANT;
  if (canvas && canvas.style) {
    try {
      if ("fontVariantNumeric" in canvas.style) canvas.style.fontVariantNumeric = v.numeric;
      if ("fontFeatureSettings" in canvas.style) canvas.style.fontFeatureSettings = v.features;
    } catch { /* shim 画布的 style 可能是普通对象属性袋，写了也无妨 */ }
  }
  applyVariantToContext(ctx, v);
}

/**
 * ctx 侧属性必须在 ctx.font 之后设：font 简写会把 font-kerning 等长属性重置回 auto，
 * 先设后被冲掉（实测 kern-none 对 AV 无效）。元素样式则相反，要在设 font 之前写。
 */
export function applyVariantToContext(ctx, variant) {
  const v = variant || NORMAL_VARIANT;
  if (!ctx) return;
  if ("fontKerning" in ctx) {
    try { ctx.fontKerning = v.kerning || "auto"; } catch { /* 老引擎没有该枚举值 */ }
  }
  if ("fontVariantNumeric" in ctx) {
    try { ctx.fontVariantNumeric = v.numeric || "normal"; } catch { /* 同上 */ }
  }
}

export function fontOf(style = {}) {
  if (globalThis.__typoraDisableFontSignatureV2 === true) return legacyFontOf(style);
  return canonicalFontSignatureOf(style || {}).fontString;
}

// S1 字体签名规范化：旧缓存仍保留 Map 形态，但键里的字体部分改由规范签名提供；
// __typoraDisableFontSignatureV2=true 时逐字回退旧的 font/spacing/variant 拼接语义。
const styleMetaOf = (style) => {
  const source = style && typeof style === "object" ? style : {};
  if (globalThis.__typoraDisableFontSignatureV2 === true) {
    const font = legacyFontOf(source);
    const spacing = source.letterSpacing && source.letterSpacing !== "normal" ? String(source.letterSpacing) : "0px";
    const variant = variantOf(source);
    const wordSpacing = source.wordSpacing && source.wordSpacing !== "normal" ? String(source.wordSpacing) : "0px";
    return { enabled: false, font, spacing, variant, wordSpacing, key: "" };
  }
  const sig = canonicalFontSignatureOf(source);
  return {
    enabled: true,
    font: sig.fontString,
    spacing: sig.letterSpacingCss,
    variant: sig.variant,
    wordSpacing: sig.wordSpacingCss,
    key: sig.key,
    sig,
  };
};

// A2-plus：只接受 measure.fontSignatureOf / TextBatch meta 透传的完整规范签名，
// 字段不全或关闭 V2 签名时返回 null，调用方回退 styleMetaOf。
const metaFromPrecomputedSignature = (fontSig) => {
  if (globalThis.__typoraDisableFontSignatureV2 === true) return null;
  if (!fontSig || typeof fontSig !== "object") return null;
  if (typeof fontSig.key !== "string" || typeof fontSig.fontString !== "string"
    || typeof fontSig.letterSpacingCss !== "string" || typeof fontSig.wordSpacingCss !== "string"
    || !fontSig.variant || typeof fontSig.variant !== "object"
    || !fontSig.fields || typeof fontSig.fields !== "object"
    || !fontSig.tags || typeof fontSig.tags !== "object") return null;
  return {
    enabled: true,
    font: fontSig.fontString,
    spacing: fontSig.letterSpacingCss,
    variant: fontSig.variant,
    wordSpacing: fontSig.wordSpacingCss,
    key: fontSig.key,
    sig: fontSig,
  };
};

/**
 * @param {{ sample?: string }} [options] 探针文本（默认带一个 CJK 字）
 */
export function createTextMeasure(options = {}) {
  // domProbes=false（微信真机）：探针读矩形会触发整树同步排版且量不出更准的值，
  // 一次新文本度量要付 2–3 次全量排版（真机实测 ~175ms/个）。关掉后高度类指标
  // 回零，内核省略行盒字段、走 canvas 度量兜底。
  const domProbes = options.domProbes !== false;
  const surface = getMeasureSurface();
  // 旧路径（host 非空 golden/回退开关）保留原 cache；新 host-null 路径使用有界 LRU 三级缓存。
  const cache = new Map();
  const profiler = createMeasureProfiler();
  const shapingCache = createShapingCache({ profiler });
  const baseProfilerReset = profiler.reset.bind(profiler);
  profiler.reset = () => {
    baseProfilerReset();
    shapingCache.syncProfiler();
    return profiler;
  };
  const probes = shapingCache.probes;
  // 字体级度量（xHeight / 空格宽）只跟 font+spacing+variant+host 有关，
  // 之前每遇到一段新文本都重新 measureText("x") 和 measureText(" ")。
  const fontMetricsCache = new Map();
  const fontRegistry = createFontSignatureRegistry();
  const metricsListeners = new Set();
  let metricsRev = 0;
  let fontMetricsRev = 0;
  let lastVariantKey = null;
  // A2：单个同步批内复用 meta/sig（键是本次批的 miss/request 对象，批结束自然回收）。
  let batchMeta = new WeakMap();
  // 所有 canvas 测量统一走共享 MeasureSurface（含 ctx 计数/耗时与 font switch 缓存）。
  const ctx = {
    measureText(value) {
      return surface.measureMetrics(value, profiler);
    },
  };
  const newPathEnabled = (host) => !host
    && globalThis.__typoraDisableShapingCache !== true
    && globalThis.__typoraDisableFontSignatureV2 !== true;

  // A3：前缀宽度辅助缓存（与节点整串宽共享）。键含开关态与长度前缀，避免拼接碰撞；
  // __typoraDisablePrefixWidthCache=true 时读写均禁用并回退逐前缀 ctx.measureText。
  const prefixWidthKey = (fontSigId, text) => {
    const mode = globalThis.__typoraDisablePrefixWidthCache === true ? "d" : "e";
    const id = String(fontSigId);
    const value = String(text);
    return mode + ":" + id.length + ":" + id + ":" + value.length + ":" + value;
  };
  const readPrefixWidth = (fontSigId, text) => {
    if (globalThis.__typoraDisablePrefixWidthCache === true) return undefined;
    if (!(fontSigId > 0) || !text) return undefined;
    const value = shapingCache.prefixWidth.get(prefixWidthKey(fontSigId, text));
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
  };
  const writePrefixWidth = (fontSigId, text, width) => {
    if (globalThis.__typoraDisablePrefixWidthCache === true) return false;
    if (!(fontSigId > 0) || !text || !Number.isFinite(width)) return false;
    return shapingCache.prefixWidth.set(prefixWidthKey(fontSigId, text), width);
  };

  const hostCacheKey = (meta, host, styleTag, value, sampleFallback, lineHeight, textTransform, kind = "") => {
    if (!meta.enabled) {
      return kind + meta.font + "|" + meta.spacing + "|" + meta.variant.key + "|" + hostKey(host) + styleTag + "|" + value + "|" + sampleFallback
        + "|lh|" + lineHeight + "|tt|" + textTransform + "|ws|" + meta.wordSpacing;
    }
    return kind + meta.key + "|" + hostKey(host) + styleTag + "|" + value + "|" + sampleFallback
      + "|lh|" + lineHeight;
  };
  const bumpMetricsRev = (reason) => {
    metricsRev += 1;
    fontMetricsRev = metricsRev;
    const meta = { metricsRev, fontMetricsRev, reason: String(reason == null ? "" : reason) };
    profiler.setMeta({ metricsRev, fontMetricsRev, fontSignatures: fontRegistry.size });
    for (const cb of Array.from(metricsListeners)) {
      try { cb(metricsRev, meta); } catch { /* 监听方失败不影响量测 */ }
    }
    return meta;
  };

  const apply = (font, letterSpacing, variant = NORMAL_VARIANT) => {
    // 共享 MeasureSurface 内部缓存 lastFontSigId/lastVariantKey/lastLetterSpacing，
    // 只在变化时重设 ctx.font / variant / letterSpacing（避免每次调用都赋 letterSpacing）。
    const v = variant || NORMAL_VARIANT;
    surface.applyFontSignature({
      fontString: font,
      letterSpacingCss: letterSpacing || "0px",
      variant: v,
      id: font + "\u0000" + (v && v.key ? v.key : "") + "\u0000" + (letterSpacing || "0px"),
    }, profiler);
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
  const METRIC_LONGHANDS = ["fontSize", "fontFamily", "fontWeight", "fontStyle", "fontStretch", "letterSpacing", "wordSpacing", "fontVariantNumeric", "fontFeatureSettings", "fontKerning"];
  const probeStyleValue = (probeStyle, key) => {
    const raw = probeStyle[key];
    if (raw == null || raw === "") return "";
    if (typeof raw === "number" && (key === "fontSize" || key === "letterSpacing" || key === "wordSpacing")) return raw + "px";
    return String(raw);
  };
  // 探针样式进缓存键：同一宿主上基础样式与 ::first-line 样式必须分开量。
  const probeStyleKey = (probeStyle) => {
    if (!probeStyle) return "";
    let key = "";
    for (const name of METRIC_LONGHANDS) {
      const value = probeStyleValue(probeStyle, name);
      if (value) key += "|" + name + "=" + value;
    }
    return key;
  };
  // ---- S3：probeClass 键（font/variant/style family + script class），带等价校准/失败永久回退 ----
  const PROBE_CLASS_CANARIES = Object.freeze({
    latin: ['Hg', 'Hello world', 'abc'],
    digits: ['123', '12:59'],
    cjk: ['中', '骑士', '巨人'],
    'latin+cjk': ['中Hg', 'Hello 世界'],
    'latin+digits': ['abc123', 'v2'],
    punct: ['，。', ',.'],
    space: ['   ', ' '],
  });
  const probeClassStates = new Map();
  const probeClassDescriptor = (font, text, variant, probeStyle) => {
    const textClass = scriptClassOfText(text == null ? '' : String(text));
    if (!Object.prototype.hasOwnProperty.call(PROBE_CLASS_CANARIES, textClass)) return null;
    const familyKey = font + "\u0000" + ((variant && variant.key) || "") + "\u0000" + (probeStyle ? probeStyleKey(probeStyle) : "");
    return { familyKey, textClass, canaries: PROBE_CLASS_CANARIES[textClass] };
  };
  const sameNormalProbe = (a, b) => !!a && !!b
    && a.strutAscent === b.strutAscent && a.natural === b.natural;
  const sameLineProbe = (a, b) => !!a && !!b
    && a.ascent === b.ascent && a.box === b.box;

  const probeHost = (font, host, probeStyle = null) => {
    const diag = globalThis.__typoraMeasureProbe;
    if (diag) diag.probeWrappers = (diag.probeWrappers || 0) + 1;
    let inherited = !!(host && host.parentElement && typeof getComputedStyle === "function");
    let container = inherited ? host.parentElement : document.body;
    // 隐藏子树里放不进能布局的宿主（宿主盒高会是 0）：退回 body，并把字体全写成显式。
    if (inherited && container !== document.body) {
      let laidOut = true;
      try { laidOut = container.getClientRects().length > 0; } catch { /* 老浏览器没有 */ }
      if (!laidOut) { container = document.body; inherited = false; }
    }
    const wrapper = document.createElement("div");
    wrapper.style.cssText = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;text-transform:none;display:block;width:auto;height:auto;min-width:0;min-height:0;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;box-sizing:content-box";
    if (inherited) {
      const pcs = getComputedStyle(container);
      if (probeStyle) {
        for (const key of METRIC_LONGHANDS) {
          const value = probeStyleValue(probeStyle, key);
          if (value && value !== String(pcs[key])) wrapper.style[key] = value;
        }
      } else {
        const cs = getComputedStyle(host);
        for (const key of METRIC_LONGHANDS) {
          const value = String(cs[key] == null ? "" : cs[key]);
          if (value && value !== String(pcs[key])) wrapper.style[key] = value;
        }
      }
    } else {
      wrapper.style.font = font;
      if (probeStyle) {
        for (const key of METRIC_LONGHANDS) {
          const value = probeStyleValue(probeStyle, key);
          if (value) wrapper.style[key] = value;
        }
      }
    }
    container.appendChild(wrapper);
    return wrapper;
  };
  // DOM 探针：返回 { strutAscent, natural }，用给定文本量布局真正用的行盒。
  // 无 DOM 宿主（小游戏运行时不带 document）没有探针：返回 0，调用方退回 canvas 度量。
  const probe = (font, text, host, variant = NORMAL_VARIANT, probeStyle = null, skipClass = false) => {
    if (!domProbes || typeof document === "undefined" || !document.body) return { strutAscent: 0, natural: 0 };
    if (!skipClass && !host && globalThis.__typoraDisableProbeClassCache !== true) {
      const desc = probeClassDescriptor(font, text, variant, probeStyle);
      if (desc) {
        let state = probeClassStates.get(desc.familyKey);
        if (!state) {
          state = { rejected: false, normal: new Map(), line: new Map(), calibrating: false };
          probeClassStates.set(desc.familyKey, state);
        }
        if (!state.rejected) {
          const entry = state.normal.get(desc.textClass);
          if (entry && entry.verified) {
            profiler.bump("probe", "classHits");
            return entry.result;
          }
          if (!state.calibrating) {
            const exact = probe(font, text, host, variant, probeStyle, true);
            let rejected = false;
            const sampleKey = String(text) + "\u0000" + (probeStyle ? probeStyleKey(probeStyle) : "");
            if (entry) {
              if (!sameNormalProbe(entry.result, exact)) rejected = true;
              else if (entry.sampleKey !== sampleKey) entry.verified = true;
            } else {
              profiler.bump("probe", "classMisses");
              state.normal.set(desc.textClass, { result: exact, sampleKey, verified: false });
            }
            if (rejected) {
              state.rejected = true;
              state.normal.clear();
              state.line.clear();
              profiler.bump("probe", "classRejected");
              return exact;
            }
            return exact;
          }
        }
      }
    }
    const key = "p|" + font + "|" + variant.key + "|" + hostKey(host) + (probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "") + "|" + text;
    const cached = probes.get(key);
    if (cached) { profiler.bump("probe", "hits"); return cached; }
    profiler.bump("probe", "misses");
    if (!host && globalThis.__typoraDisableMeasureProbeBatch !== true) {
      try {
        return pooledNormalProbe(font, text, probeStyle, key);
      } catch { /* 单元素池化失败：回退旧 probeHost */ }
    }
    const wrapper = probeHost(font, host, probeStyle);
    wrapper.style.lineHeight = "normal";
    // 探针只量**一行**：pre 文本里的换行会把探针撑成多行（12px 的 3 行给出 45/48）。
    wrapper.textContent = String(text).replace(/[\r\n]+/g, " ");
    // 先量盒再插标记：零尺寸 marker 也参与行盒计算。
    const rect = wrapper.getBoundingClientRect();
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;min-width:0;min-height:0;max-width:none;max-height:none;line-height:0;font-size:0;vertical-align:baseline;margin:0;padding:0;border:0;background:transparent;border-radius:0;box-sizing:content-box";
    wrapper.appendChild(marker);
    const value = {
      strutAscent: marker.getBoundingClientRect().top - rect.top,
      natural: rect.height
    };
    wrapper.remove();
    probes.set(key, value);
    return value;
  };

  // 同一宿主/文本上，normal 与显式 line-height 只换一行样式：复用同一个 wrapper 与文本节点。
  // 旧路径会建两个 wrapper、两次插入文本；但行盒计算里的字体 shaping 只有一次真正
  // 变化（line-height 不改文字），合并后正常/显式行盒读数与旧路径逐位一致。
  const probePair = (font, lineHeight, text, host, variant = NORMAL_VARIANT, probeStyle = null, skipClass = false) => {
    // 无 DOM/小游戏探针关闭：不要为了取缓存键先做两次字符串拼接和 Map 查找。
    if (!domProbes || typeof document === "undefined" || !document.body) {
      return {
        normal: { strutAscent: 0, natural: 0 },
        line: { ascent: 0, box: 0 }
      };
    }
    if (!skipClass && !host && globalThis.__typoraDisableProbeClassCache !== true) {
      const desc = probeClassDescriptor(font, text, variant, probeStyle);
      if (desc) {
        let state = probeClassStates.get(desc.familyKey);
        if (!state) {
          state = { rejected: false, normal: new Map(), line: new Map(), calibrating: false };
          probeClassStates.set(desc.familyKey, state);
        }
        if (!state.rejected) {
          const lineClassKey = desc.textClass + "\u0000" + lineHeight;
          const nEntry = state.normal.get(desc.textClass);
          const lEntry = state.line.get(lineClassKey);
          if (nEntry && nEntry.verified && lEntry && lEntry.verified) {
            profiler.bump("probe", "classHits");
            return { normal: nEntry.result, line: lEntry.result };
          }
          if (!state.calibrating) {
            const exact = probePair(font, lineHeight, text, host, variant, probeStyle, true);
            let rejected = false;
            const sampleKey = String(text) + "\u0000" + (probeStyle ? probeStyleKey(probeStyle) : "");
            if (nEntry) {
              if (!sameNormalProbe(nEntry.result, exact.normal)) rejected = true;
              else if (nEntry.sampleKey !== sampleKey) nEntry.verified = true;
            } else {
              profiler.bump("probe", "classMisses");
              state.normal.set(desc.textClass, { result: exact.normal, sampleKey, verified: false });
            }
            if (lEntry) {
              if (!sameLineProbe(lEntry.result, exact.line)) rejected = true;
              else if (lEntry.sampleKey !== sampleKey) lEntry.verified = true;
            } else {
              profiler.bump("probe", "classMisses");
              state.line.set(lineClassKey, { result: exact.line, sampleKey, verified: false });
            }
            if (rejected) {
              state.rejected = true;
              state.normal.clear();
              state.line.clear();
              profiler.bump("probe", "classRejected");
              return exact;
            }
            return exact;
          }
        }
      }
    }
    const styleTag = probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "";
    const normalKey = "p|" + font + "|" + variant.key + "|" + hostKey(host) + styleTag + "|" + text;
    const lineKey = "line|" + font + "|" + variant.key + "|" + hostKey(host) + styleTag + "|" + lineHeight + "|" + text;
    const normalCached = probes.get(normalKey);
    const lineCached = probes.get(lineKey);
    if (normalCached && lineCached) { profiler.bump("probe", "hits", 2); return { normal: normalCached, line: lineCached }; }
    if (normalCached) { profiler.bump("probe", "hits"); return { normal: normalCached, line: probeLine(font, lineHeight, text, host, variant, probeStyle) }; }
    if (lineCached) { profiler.bump("probe", "hits"); return { normal: probe(font, text, host, variant, probeStyle), line: lineCached }; }
    profiler.bump("probe", "misses", 2);
    if (!host && globalThis.__typoraDisableMeasureProbeBatch !== true) {
      try {
        return pooledPairProbe(font, lineHeight, text, probeStyle, normalKey, lineKey);
      } catch { /* 单元素池化失败：回退旧 probePair 逐探针路径 */ }
    }
    const wrapper = probeHost(font, host, probeStyle);
    wrapper.style.lineHeight = "normal";
    wrapper.textContent = String(text).replace(/[\r\n]+/g, " ");
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;min-width:0;min-height:0;max-width:none;max-height:none;line-height:0;font-size:0;vertical-align:baseline;margin:0;padding:0;border:0;background:transparent;border-radius:0;box-sizing:content-box";
    // 与旧 probe/probeLine 一样，先量盒再插零尺寸 marker；显式行高量盒前把 marker 取下，
    // 保证空文本时盒高仍为 0（marker 参与行盒会让空文本盒被撑起）。
    const normalRect = wrapper.getBoundingClientRect();
    wrapper.appendChild(marker);
    const normal = { strutAscent: marker.getBoundingClientRect().top - normalRect.top, natural: normalRect.height };
    marker.remove();
    wrapper.style.lineHeight = lineHeight || "normal";
    const lineRect = wrapper.getBoundingClientRect();
    wrapper.appendChild(marker);
    const line = { ascent: marker.getBoundingClientRect().top - lineRect.top, box: lineRect.height };
    wrapper.remove();
    const diag = globalThis.__typoraMeasureProbe;
    if (diag) diag.pairedProbeBuilds = (diag.pairedProbeBuilds || 0) + 1;
    probes.set(normalKey, normal);
    probes.set(lineKey, line);
    return { normal, line };
  };

  // 按**实际 line-height** 量行盒：半行距由平台分，内核直用这两个数。
  const probeLine = (font, lineHeight, text, host, variant = NORMAL_VARIANT, probeStyle = null, skipClass = false) => {
    if (!domProbes || typeof document === "undefined" || !document.body) return { ascent: 0, box: 0 };
    if (!skipClass && !host && globalThis.__typoraDisableProbeClassCache !== true) {
      const desc = probeClassDescriptor(font, text, variant, probeStyle);
      if (desc) {
        let state = probeClassStates.get(desc.familyKey);
        if (!state) {
          state = { rejected: false, normal: new Map(), line: new Map(), calibrating: false };
          probeClassStates.set(desc.familyKey, state);
        }
        if (!state.rejected) {
          const lineClassKey = desc.textClass + "\u0000" + lineHeight;
          const entry = state.line.get(lineClassKey);
          if (entry && entry.verified) {
            profiler.bump("probe", "classHits");
            return entry.result;
          }
          if (!state.calibrating) {
            const exact = probeLine(font, lineHeight, text, host, variant, probeStyle, true);
            let rejected = false;
            const sampleKey = String(text) + "\u0000" + (probeStyle ? probeStyleKey(probeStyle) : "");
            if (entry) {
              if (!sameLineProbe(entry.result, exact)) rejected = true;
              else if (entry.sampleKey !== sampleKey) entry.verified = true;
            } else {
              profiler.bump("probe", "classMisses");
              state.line.set(lineClassKey, { result: exact, sampleKey, verified: false });
            }
            if (rejected) {
              state.rejected = true;
              state.normal.clear();
              state.line.clear();
              profiler.bump("probe", "classRejected");
              return exact;
            }
            return exact;
          }
        }
      }
    }
    const key = "line|" + font + "|" + variant.key + "|" + hostKey(host) + (probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "") + "|" + lineHeight + "|" + text;
    const cached = probes.get(key);
    if (cached) { profiler.bump("probe", "hits"); return cached; }
    profiler.bump("probe", "misses");
    if (!host && globalThis.__typoraDisableMeasureProbeBatch !== true) {
      try {
        return pooledLineProbe(font, lineHeight, text, probeStyle, key);
      } catch { /* 单元素池化失败：回退旧 probeHost */ }
    }
    const wrapper = probeHost(font, host, probeStyle);
    wrapper.style.lineHeight = lineHeight || "normal";
    wrapper.textContent = String(text).replace(/[\r\n]+/g, " ");
    // 先把宿主盒量下来，再插标记：marker 会参与行盒计算，先插会把盒撑高、
    // 读数整体偏移（96px 字号能差 6.8px）。
    const rect = wrapper.getBoundingClientRect();
    const marker = document.createElement("span");
    marker.style.cssText = "display:inline-block;width:0;height:0;min-width:0;min-height:0;max-width:none;max-height:none;line-height:0;font-size:0;vertical-align:baseline;margin:0;padding:0;border:0;background:transparent;border-radius:0;box-sizing:content-box";
    wrapper.appendChild(marker);
    const value = { ascent: marker.getBoundingClientRect().top - rect.top, box: rect.height };
    wrapper.remove();
    probes.set(key, value);
    return value;
  };

  // 字体盒（ascent/descent）DOM 探针：同探针里量一个 span 的元素矩形高（即该字体面下
  // Chrome 版式用的字体盒总高），再按 canvas 的 ascent/descent 比例拆分。
  // 只用 Range 高会把大字号的实际墨迹高当成字体盒（96px Bahnschrift 差 8px）；
  // span 元素矩形则恒为字体盒（两个案例实测吻合两边）。
  // canvas 的 fontBoundingBox 在**显式字体串**下解析字面，与布局里继承来的泛型族可能不是
  // 同一张脸（grid-row-span：继承 serif 的 9px 元素矩形高 12，显式 "Times New Roman" 量出 10）。
  const probeFontBox = (font, text, host, variant = NORMAL_VARIANT, canvasAscent = 0, canvasDescent = 0, probeStyle = null) => {
    if (!domProbes || typeof document === "undefined" || !document.body) return { ascent: 0, descent: 0 };
    const key = "fontbox|" + font + "|" + variant.key + "|" + hostKey(host) + (probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "") + "|" + text;
    const cached = probes.get(key);
    if (cached) { profiler.bump("probe", "hits"); return cached; }
    profiler.bump("probe", "misses");
    const wrapper = probeHost(font, host, probeStyle);
    wrapper.style.lineHeight = "normal";
    const span = document.createElement("span");
    // 页面选择器可能直接命中探针 span（例如 .stat span{display:block;font-size:9px}），
    // 只靠继承会量到被改写后的字体。把 wrapper 计算出的字体长属性以行内样式钉在 span 上，
    // 但**不写 fontFamily**：显式族名与“继承默认族”在 Chrome 走两套字体解析（见 probeHost 注释）。
    const wrapperStyle = getComputedStyle(wrapper);
    span.style.display = "inline";
    span.style.lineHeight = "normal";
    span.style.whiteSpace = "pre";
    span.style.textTransform = "none";
    span.style.margin = "0";
    span.style.padding = "0";
    span.style.border = "0";
    for (const key of METRIC_LONGHANDS) {
      if (key === "fontFamily") continue;
      const value = wrapperStyle[key];
      if (value) span.style[key] = value;
    }
    span.textContent = String(text).replace(/[\r\n]+/g, " ");
    wrapper.appendChild(span);
    const fontBoxH = span.getBoundingClientRect().height;
    wrapper.remove();
    const canvasSum = canvasAscent + canvasDescent;
    if (!(fontBoxH > 0) || !(canvasSum > 0)) {
      const empty = { ascent: 0, descent: 0 };
      probes.set(key, empty);
      return empty;
    }
    const ascent = (canvasAscent * fontBoxH) / canvasSum;
    const value = { ascent, descent: Math.max(0, fontBoxH - ascent) };
    probes.set(key, value);
    return value;
  };
  // ---- S2：host-null 生产路径的三级缓存（L0 glyph advance / L1 run shaping / L2 整节点）----
  const internMeta = (meta) => {
    const reg = fontRegistry.intern(meta.sig);
    profiler.setMeta({ metricsRev, fontMetricsRev, fontSignatures: fontRegistry.size });
    return reg;
  };

  const metaFromRegistryRecord = (record) => ({
    enabled: true,
    font: record.fontString,
    spacing: record.letterSpacingCss,
    variant: record.variant,
    wordSpacing: record.wordSpacingCss,
    key: record.key,
    sig: record,
  });

  const glyphAdvanceOf = (fontSigId, ch, meta) => {
    const cp = ch.codePointAt(0);
    const cached = shapingCache.glyphAdvance.get(fontSigId, cp);
    if (cached !== undefined) {
      profiler.bump("glyphAdvance", "hits");
      return cached;
    }
    profiler.bump("glyphAdvance", "misses");
    apply(meta.font, meta.spacing, meta.variant);
    const advance = ctx.measureText(ch).width;
    shapingCache.glyphAdvance.set(fontSigId, cp, advance);
    return advance;
  };

  const ensureFontMetrics = (fontSigId, meta) => {
    const cached = shapingCache.fontMetrics.get(fontSigId);
    if (cached) return cached;
    const font = meta.font;
    const spacing = meta.spacing;
    const variant = meta.variant;
    apply(font, spacing, variant);
    apply(font, "0px", variant);
    const chWidth = ctx.measureText("0").width;
    apply(font, spacing, variant);
    const fontMetrics = {
      xHeight: Number(ctx.measureText("x").actualBoundingBoxAscent) || 0,
      spaceWidth: ctx.measureText(" ").width,
      chWidth,
    };
    shapingCache.fontMetrics.set(fontSigId, fontMetrics, 256);
    return fontMetrics;
  };

  const prefixAdvancesOf = (drawn, meta, fontSigId = 0) => {
    apply(meta.font, meta.spacing, meta.variant);
    const out = [];
    let previous = 0;
    let consumed = 0;
    const useCache = meta.enabled !== false && fontSigId > 0;
    for (const ch of Array.from(drawn)) {
      consumed += ch.length;
      const prefix = drawn.slice(0, consumed);
      let width;
      if (useCache) width = readPrefixWidth(fontSigId, prefix);
      if (width === undefined) {
        width = ctx.measureText(prefix).width;
        if (useCache) writePrefixWidth(fontSigId, prefix, width);
      }
      out.push(width - previous);
      previous = width;
    }
    return { advances: out, width: previous };
  };

  const ensureCalibration = (fontSigId, reg, meta) => {
    if (shapingCache.isCalibrated(fontSigId)) return !shapingCache.isSplitDisabled(fontSigId);
    const measureWidth = (text) => {
      apply(meta.font, meta.spacing, meta.variant);
      return ctx.measureText(text).width;
    };
    const safe = calibrateSplitSafety(reg, measureWidth);
    shapingCache.markCalibrated(fontSigId, safe);
    if (!safe) profiler.bump("run", "calibrationDisabled", 1);
    return safe;
  };

  const computeRunRecord = (fontSigId, runText, meta, runKind = "safe", allowL0 = true) => {
    const cached = shapingCache.run.get(fontSigId, runText);
    if (cached) {
      profiler.bump("run", "hits");
      return { record: cached, hit: true };
    }
    profiler.bump("run", "misses");
    const scalars = Array.from(runText).length;
    if (scalars === 0) {
      const record = { text: runText, width: 0, advances: new Float64Array(0), scalars: 0, kind: runKind, source: "canvas" };
      shapingCache.run.set(fontSigId, runText, record, runRecordBytes(record));
      return { record, hit: false };
    }
    if (allowL0 && scalars === 1) {
      const advance = glyphAdvanceOf(fontSigId, runText, meta);
      const record = { text: runText, width: advance, advances: new Float64Array([advance]), scalars: 1, kind: runKind, source: "canvas" };
      shapingCache.run.set(fontSigId, runText, record, runRecordBytes(record));
      return { record, hit: false };
    }
    const computed = prefixAdvancesOf(runText, meta, fontSigId);
    const record = {
      text: runText,
      width: computed.width,
      advances: Float64Array.from(computed.advances),
      scalars,
      kind: runKind,
      source: "canvas",
    };
    shapingCache.run.set(fontSigId, runText, record, runRecordBytes(record));
    return { record, hit: false };
  };

  const runsAllCachedForValue = (fontSigId, style, value, precomputedSig = null) => {
    if (!value) return false;
    if (!shapingCache.run.entries && !shapingCache.fontMetrics.entries) return false;
    const runs = segmentShapingRuns(style || {}, value, precomputedSig);
    if (!runs.length) return false;
    if (runs.length === 1 && runs[0].kind === "fallback") return shapingCache.run.has(fontSigId, runs[0].text);
    return runs.every((run) => {
      if (run.text === " " && run.kind === "safe") return shapingCache.fontMetrics.has(fontSigId);
      return shapingCache.run.has(fontSigId, run.text);
    });
  };

  const measureHostlessCached = (style, text, node, options, meta, probeStyle, styleTag) => {
    const sourceStyle = style && typeof style === "object" ? style : {};
    const value = text == null ? "" : String(text);
    const sampleFallback = options.sample || "中Hg";
    const lineHeight = sourceStyle.lineHeight || "normal";
    const reg = internMeta(meta);
    const fontSigId = reg.id;
    const nodeKey = lineHeight + "\u0000" + sampleFallback + "\u0000" + (probeStyle ? "1" : "0")
      + "\u0000" + styleTag + "\u0000" + value;
    const cached = shapingCache.node.get(fontSigId, nodeKey);
    if (cached) {
      profiler.bump("node", "hits");
      return cached;
    }
    profiler.bump("node", "misses");
    const t0 = nowMs();
    const ctxCallsBefore = profiler.data.ctx.measureTextCalls;
    const probeMissBefore = profiler.data.probe.misses;
    let fontMetricsMiss = false;
    let result;
    try {
      const font = meta.font;
      const spacing = meta.spacing;
      const variant = meta.variant;
      const layoutText = transformText(value, sourceStyle.textTransform);
      apply(font, spacing, variant);
      const m = ctx.measureText(layoutText || sampleFallback);
      if (meta.enabled !== false && layoutText) writePrefixWidth(fontSigId, layoutText, m.width);
      const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
      const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
      const hadFontMetrics = shapingCache.fontMetrics.has(fontSigId);
      if (!hadFontMetrics) fontMetricsMiss = true;
      const fontMetrics = ensureFontMetrics(fontSigId, meta);
      const sample = value.trim() ? value : sampleFallback;
      let layoutProbe;
      let lineProbe;
      if (!value || !value.trim()) {
        // S3：空白/空样本不建 DOM wrapper，行盒字段退回 canvas 度量（同 domProbes=false）。
        layoutProbe = { strutAscent: 0, natural: 0 };
        lineProbe = { ascent: 0, box: 0 };
      } else if (globalThis.__typoraDisableCombinedMeasureProbe === true) {
        layoutProbe = probe(font, sample, null, variant, probeStyle);
        lineProbe = probeLine(font, lineHeight, sample, null, variant, probeStyle);
      } else {
        const paired = probePair(font, lineHeight, sample, null, variant, probeStyle);
        layoutProbe = paired.normal;
        lineProbe = paired.line;
      }
      const boxAscent = ascent;
      const boxDescent = descent;
      const trimmed = value.trim();
      const trimmedText = trimmed !== value ? transformText(trimmed, sourceStyle.textTransform) : null;
      let trimWidth;
      if (trimmed === value) trimWidth = m.width;
      else if (globalThis.__typoraDisableTrimWidth === true) trimWidth = m.width;
      else if (!trimmed) trimWidth = 0;
      else {
        apply(font, spacing, variant);
        trimWidth = ctx.measureText(trimmedText).width;
      }
      result = {
        width: value ? m.width : 0,
        ascent: boxAscent,
        descent: boxDescent,
        strutAscent: layoutProbe.strutAscent > 0 ? layoutProbe.strutAscent : boxAscent,
        normalLineHeight: layoutProbe.natural > 0 ? layoutProbe.natural : boxAscent + boxDescent,
        xHeight: fontMetrics.xHeight,
        trimWidth,
        chWidth: fontMetrics.chWidth,
        spaceWidth: fontMetrics.spaceWidth,
        lineAscent: lineProbe.ascent,
        lineBoxHeight: lineProbe.box,
      };
      shapingCache.node.set(fontSigId, nodeKey, result, 96 + 2 * value.length);
    } finally {
      // 冷 miss 才计时；cache hit 在上方直接返回且不取时钟。
      const elapsed = nowMs() - t0;
      profiler.setMax("node", "maxMissMs", elapsed);
    }
    const probeMissDelta = profiler.data.probe.misses - probeMissBefore;
    const ctxCallsDelta = profiler.data.ctx.measureTextCalls - ctxCallsBefore;
    const allRunsCached = probeMissDelta === 0 && !fontMetricsMiss
      && runsAllCachedForValue(fontSigId, sourceStyle, value, meta.sig || null);
    if (probeMissDelta === 0 && !fontMetricsMiss && allRunsCached) {
      profiler.noteNodeAssemblyMiss();
    } else if (probeMissDelta > 0 || fontMetricsMiss || ctxCallsDelta > 0) {
      profiler.noteColdShapingMiss();
    }
    return result;
  };

  const advancesHostlessCached = (style, text, node, options, meta, probeStyle, styleTag) => {
    const sourceStyle = style && typeof style === "object" ? style : {};
    const value = text == null ? "" : String(text);
    const reg = internMeta(meta);
    const fontSigId = reg.id;
    const innerKey = (probeStyle ? styleTag : "") + "\u0000" + value;
    const cached = shapingCache.advances.get(fontSigId, innerKey);
    if (cached) {
      profiler.bump("advances", "hits");
      return cached;
    }
    profiler.bump("advances", "misses");
    const ctxCallsBefore = profiler.data.ctx.measureTextCalls;
    const runMissBefore = profiler.data.run.misses;
    const glyphMissBefore = profiler.data.glyphAdvance.misses;
    const runs = segmentShapingRuns(sourceStyle, value, meta.sig || null);
    const drawn = runs.map((run) => run.text).join("");
    const scalarCount = Array.from(drawn).length;
    const wholeFallback = runs.length === 1 && runs[0].kind === "fallback";
    let out = null;
    let calibrationFailed = false;
    let assemblyFailed = false;
    if (wholeFallback) {
      if (runs[0].reason !== "empty") profiler.bump("run", "splitFallback");
      const computed = computeRunRecord(fontSigId, drawn, meta, "fallback", false);
      out = Array.from(computed.record.advances);
    } else {
      const safe = ensureCalibration(fontSigId, reg, meta);
      if (!safe) {
        calibrationFailed = true;
        const computed = computeRunRecord(fontSigId, drawn, meta, "fallback", false);
        out = Array.from(computed.record.advances);
      } else {
        const parts = [];
        let allHit = true;
        for (const run of runs) {
          if (run.text === " " && run.kind === "safe") {
            const fontMetrics = ensureFontMetrics(fontSigId, meta);
            allHit = allHit && shapingCache.fontMetrics.has(fontSigId);
            parts.push({
              text: run.text,
              width: fontMetrics.spaceWidth,
              advances: new Float64Array([fontMetrics.spaceWidth]),
              scalars: 1,
              kind: "safe",
              source: "canvas",
            });
            continue;
          }
          const computed = computeRunRecord(fontSigId, run.text, meta, "safe", true);
          if (!computed.hit) allHit = false;
          parts.push(computed.record);
        }
        const assembled = [];
        let totalScalars = 0;
        let sumWidth = 0;
        for (const record of parts) {
          totalScalars += record.scalars;
          sumWidth += record.width;
          for (let i = 0; i < record.advances.length; i += 1) assembled.push(record.advances[i]);
        }
        let ok = totalScalars === scalarCount && assembled.length === scalarCount;
        if (ok && parts.length > 1) {
          apply(meta.font, meta.spacing, meta.variant);
          let whole;
          if (meta.enabled !== false && fontSigId > 0) whole = readPrefixWidth(fontSigId, drawn);
          if (whole === undefined) {
            whole = ctx.measureText(drawn).width;
            if (meta.enabled !== false && fontSigId > 0) writePrefixWidth(fontSigId, drawn, whole);
          }
          if (sumWidth !== whole && Math.fround(sumWidth) !== Math.fround(whole)) ok = false;
        }
        if (ok) {
          out = assembled;
        } else {
          assemblyFailed = true;
          profiler.bump("run", "assemblyFallback");
          const computed = prefixAdvancesOf(drawn, meta, fontSigId);
          out = computed.advances;
        }
      }
    }
    shapingCache.advances.set(fontSigId, innerKey, out, 48 + 2 * value.length + 8 * out.length);
    const ctxCallsDelta = profiler.data.ctx.measureTextCalls - ctxCallsBefore;
    const runMissDelta = profiler.data.run.misses - runMissBefore;
    const glyphMissDelta = profiler.data.glyphAdvance.misses - glyphMissBefore;
    if (ctxCallsDelta > 0 && (runMissDelta > 0 || glyphMissDelta > 0 || wholeFallback || calibrationFailed || assemblyFailed)) {
      profiler.noteColdShapingMiss();
    }
    return out;
  };

  const warmRunsForText = (styleObj, text, meta, reg, stats) => {
    const value = text == null ? "" : String(text);
    if (!value || !value.trim()) return;
    const runs = segmentShapingRuns(styleObj, value, meta.sig || null);
    const drawn = runs.map((run) => run.text).join("");
    if (runs.length === 1 && runs[0].kind === "fallback") {
      if (runs[0].reason !== "empty") stats.splitFallbacks += 1;
      const computed = computeRunRecord(reg.id, drawn, meta, "fallback", false);
      if (computed.hit) stats.runHits += 1;
      else stats.runWarmed += 1;
      return;
    }
    const safe = ensureCalibration(reg.id, reg, meta);
    if (!safe) {
      stats.splitFallbacks += 1;
      const computed = computeRunRecord(reg.id, drawn, meta, "fallback", false);
      if (computed.hit) stats.runHits += 1;
      else stats.runWarmed += 1;
      return;
    }
    for (const run of runs) {
      const singleScalar = Array.from(run.text).length === 1;
      const cp = singleScalar ? run.text.codePointAt(0) : null;
      const hadGlyph = !singleScalar || shapingCache.glyphAdvance.has(reg.id, cp);
      const computed = computeRunRecord(reg.id, run.text, meta, "safe", true);
      if (computed.hit) stats.runHits += 1;
      else stats.runWarmed += 1;
      if (singleScalar && !hadGlyph) stats.glyphAdvanceWarmed += 1;
    }
  };

  const entryStyleObject = (entry) => {
    if (!entry || typeof entry !== "object") return null;
    const raw = entry.style != null ? entry.style : entry.styleCss;
    if (raw && typeof raw === "object") return raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed.startsWith("{")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object") return parsed;
        } catch { /* 非 JSON CSS 文本：按默认样式处理 */ }
      }
    }
    return null;
  };

  const preloadRuns = (entries) => {
    const list = Array.isArray(entries) ? entries : [];
    const summary = {
      runWarmed: 0,
      glyphAdvanceWarmed: 0,
      splitFallbacks: 0,
      runHits: 0,
      runCacheEntries: 0,
      texts: 0,
    };
    if (globalThis.__typoraDisableShapingCache === true || globalThis.__typoraDisableFontSignatureV2 === true) {
      summary.runCacheEntries = shapingCache.run.entries;
      return summary;
    }
    for (const entry of list) {
      if (!entry) continue;
      const text = entry.text == null ? "" : String(entry.text);
      if (!text || !text.trim()) continue;
      const styleObj = entryStyleObject(entry) || {};
      const meta = styleMetaOf(styleObj);
      if (!meta.enabled || !meta.sig) continue;
      const reg = internMeta(meta);
      warmRunsForText(styleObj, text, meta, reg, summary);
      summary.texts += 1;
    }
    summary.runCacheEntries = shapingCache.run.entries;
    profiler.bump("preload", "runs", summary.runWarmed);
    profiler.bump("preload", "entries", list.length);
    return summary;
  };

  const preloadGlyphAdvances = (entries) => {
    const list = Array.isArray(entries) ? entries : [];
    const summary = { chars: 0, cached: 0, measured: 0 };
    if (globalThis.__typoraDisableShapingCache === true || globalThis.__typoraDisableFontSignatureV2 === true) {
      return summary;
    }
    const groups = new Map();
    for (const entry of list) {
      if (!entry) continue;
      const text = entry.text == null ? "" : String(entry.text);
      if (!text) continue;
      const styleObj = entryStyleObject(entry);
      let meta = null;
      let reg = null;
      if (styleObj) {
        meta = styleMetaOf(styleObj);
        if (!meta.enabled || !meta.sig) continue;
        reg = internMeta(meta);
      } else if (entry.fontSigId != null) {
        const existing = fontRegistry.getById(Number(entry.fontSigId));
        if (!existing) continue;
        reg = existing;
        meta = metaFromRegistryRecord(existing);
      } else {
        continue;
      }
      let group = groups.get(reg.id);
      if (!group) {
        group = { fontSigId: reg.id, meta, chars: new Set() };
        groups.set(reg.id, group);
      }
      for (const ch of Array.from(text)) {
        if (!ch || /\s/.test(ch)) continue;
        group.chars.add(ch);
      }
    }
    for (const group of groups.values()) {
      for (const ch of group.chars) {
        summary.chars += 1;
        const cp = ch.codePointAt(0);
        const had = shapingCache.glyphAdvance.has(group.fontSigId, cp);
        glyphAdvanceOf(group.fontSigId, ch, group.meta);
        if (had) summary.cached += 1;
        else summary.measured += 1;
      }
    }
    profiler.bump("preload", "glyphs", summary.measured);
    profiler.bump("preload", "entries", list.length);
    return summary;
  };

  /**
   * 量一段文本（text 为空时只给字体度量）。
   * @returns {{width:number, ascent:number, descent:number, strutAscent:number, normalLineHeight:number, xHeight:number, trimWidth:number, spaceWidth:number}}
   */
  const measureWithMeta = (style, text, node, options = {}, metaOverride = null) => {
    const host = node && node.host ? node.host : null;
    const probeStyle = options.styleProbe && style && typeof style === "object" ? style : null;
    const styleTag = probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "";
    const meta = metaOverride || styleMetaOf(style || {});
    if (newPathEnabled(host)) {
      return measureHostlessCached(style, text, node, options, meta, probeStyle, styleTag);
    }
    const font = meta.font;
    const spacing = meta.spacing;
    const variant = meta.variant;
    const value = text == null ? "" : String(text);
    const sampleFallback = options.sample || "中Hg";
    // 影响缓存结果的样式输入：行盒高低、变换后的宽度与词间距都必须进键，
    // 否则同一元素切换 class/动画改这些属性会命中旧度量。
    const lineHeight = (style && style.lineHeight) || "normal";
    const textTransform = style && style.textTransform ? String(style.textTransform) : "none";
    const wordSpacing = meta.wordSpacing;
    const sigKey = meta.enabled ? meta.key : null;
    const key = hostCacheKey(meta, host, styleTag, value, sampleFallback, lineHeight, textTransform);
    const cached = cache.get(key);
    if (cached) { profiler.bump("node", "hits"); return cached; }
    profiler.bump("node", "misses");
    // text-transform 改的是真正排版的文本（uppercase 更宽）：量与步进都用变换后的字符。
    const layoutText = transformText(value, style && style.textTransform);
    apply(font, spacing, variant);
    const m = ctx.measureText(layoutText || sampleFallback);
    const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    const fontKey = meta.enabled
      ? meta.key + "|" + hostKey(host) + styleTag
      : font + "|" + spacing + "|" + variant.key + "|" + hostKey(host) + styleTag + "|ws|" + wordSpacing;
    let fontMetrics = fontMetricsCache.get(fontKey);
    if (!fontMetrics) {
      const runSpace = layoutRun(font, spacing, host, " ", variant, wordSpacing, probeStyle, sigKey);
      // ch 单位 = 当前 computed font 的 "0" glyph advance（CSS Values 4），与 letter-spacing/word-spacing 无关。
      const runZero = layoutRun(font, "0px", host, "0", variant, "0px", probeStyle, sigKey);
      let chWidth = 0;
      if (runZero) {
        chWidth = runZero.width;
      } else {
        apply(font, "0px", variant);
        chWidth = ctx.measureText("0").width;
        apply(font, spacing, variant);
      }
      fontMetrics = {
        xHeight: Number(ctx.measureText("x").actualBoundingBoxAscent) || 0,
        spaceWidth: (runSpace || { width: ctx.measureText(" ").width }).width,
        chWidth
      };
      fontMetricsCache.set(fontKey, fontMetrics);
    }
    const xHeight = fontMetrics.xHeight;
    const sample = value.trim() ? value : sampleFallback;
    let layoutProbe;
    let lineProbe;
    if (globalThis.__typoraDisableCombinedMeasureProbe === true) {
      layoutProbe = probe(font, sample, host, variant, probeStyle);
      // 行盒上下沿：按该样式自己的 line-height 量（style.lineHeight 可能缺省为 normal）。
      lineProbe = probeLine(font, lineHeight, sample, host, variant, probeStyle);
    } else {
      const paired = probePair(font, lineHeight, sample, host, variant, probeStyle);
      layoutProbe = paired.normal;
      lineProbe = paired.line;
    }
    // 字体盒优先用 DOM 探针（同源于布局的字面解析）；无宿主/无 DOM 时保留 canvas 度量。
    let boxAscent = ascent;
    let boxDescent = descent;
    if (host) {
      const fontBox = probeFontBox(font, sample, host, variant, ascent, descent, probeStyle);
      if (fontBox.ascent > 0 && fontBox.ascent + fontBox.descent > 0) {
        boxAscent = fontBox.ascent;
        boxDescent = fontBox.descent;
      }
    }
    // 没有探针（无 DOM）时退回 canvas 的字体盒：上下沿与自然行高都由它给。
    const trimmed = value.trim();
    // 宽度也按**布局**量（有元素上下文时）：canvas 只吃显式字体串，与布局不同源
    // （默认族段落整行 177.67 对 185.11；inline-flex-trim 的行宽差 0.74px）。
    const run = value ? layoutRun(font, spacing, host, layoutText, variant, wordSpacing, probeStyle, sigKey) : null;
    const layoutWidth = run ? run.width : 0;
    const trimmedText = trimmed !== value ? transformText(trimmed, style && style.textTransform) : null;
    const trimRun = trimmedText
      ? layoutRun(font, spacing, host, trimmedText, variant, wordSpacing, probeStyle, sigKey)
      : null;
    let trimWidth;
    if (trimmed === value) {
      trimWidth = layoutWidth > 0 ? layoutWidth : m.width;
    } else if (globalThis.__typoraDisableTrimWidth === true) {
      // 回退开关 __typoraDisableTrimWidth=true：恢复旧行为（trim 探针缺失时回退未裁剪全宽）。
      trimWidth = trimRun ? trimRun.width : (layoutWidth > 0 ? layoutWidth : m.width);
    } else if (!trimmed) {
      trimWidth = 0;
    } else if (trimRun) {
      trimWidth = trimRun.width;
    } else {
      // 生产 UINode 没有 DOM host，layoutRun 会返回 null；裁剪后的文本必须按同字体/字距用 canvas 量，
      // 不能回退到未裁剪的 layoutWidth（否则按钮尾随空格与键位前后空格全部算进宽度）。
      apply(font, spacing, variant);
      trimWidth = ctx.measureText(trimmedText).width;
    }
    const result = {
      width: value ? (layoutWidth > 0 ? layoutWidth : m.width) : 0,
      ascent: boxAscent,
      descent: boxDescent,
      strutAscent: layoutProbe.strutAscent > 0 ? layoutProbe.strutAscent : boxAscent,
      normalLineHeight: layoutProbe.natural > 0 ? layoutProbe.natural : boxAscent + boxDescent,
      xHeight,
      trimWidth,
      chWidth: fontMetrics.chWidth,
      // 折叠空格的宽度也按布局量：16px Times 里 canvas 给 4.0、布局给 4.73，
      // 差的那 0.73px 会一路累积成整行偏移（inline-flex-trim 的第二行）。
      spaceWidth: fontMetrics.spaceWidth,
      lineAscent: lineProbe.ascent,
      lineBoxHeight: lineProbe.box
    };
    cache.set(key, result);
    return result;
  };
  const measure = (style, text, node, options = {}) => measureWithMeta(style, text, node, options, styleMetaOf(style || {}));

  /**
   * 按布局量一段文字：宽度 + 逐字符步进（同一宿主、同一字体上下文）。
   * 没有元素上下文（或容器放不进可布局块）时返回 null，调用方退回 canvas。
   */
  const layoutRun = (font, spacing, host, text, variant = NORMAL_VARIANT, wordSpacing = "0px", probeStyle = null, sigKey = null) => {
    const value = text == null ? "" : String(text);
    const styleTag = probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "";
    const key = sigKey
      ? "run|" + sigKey + "|" + hostKey(host) + styleTag + "|" + value
      : "run|" + font + "|" + spacing + "|" + variant.key + "|" + hostKey(host) + styleTag + "|" + value + "|ws|" + wordSpacing;
    if (cache.has(key)) return cache.get(key);
    if (!domProbes) return null;
    if (typeof document === "undefined" || !document.body || typeof document.createRange !== "function"
      || !host || /[\r\n]/.test(value)) {
      return null;
    }
    // 真机 JSVM 的宿主 document 是严格 DOM 适配层，createRange 存在但调用即抛
    // （实测 "[strict-dom] document.createRange is not mapped"），会连带让 Rust
    // 后端初始化失败回退 JS 后端。探针整体兜底：失败即回退 canvas 量宽并缓存 null，
    // 不再重复抛错。
    let wrapper = null;
    try {
      wrapper = probeHost(font, host, probeStyle);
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
      wrapper = null;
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
    } catch {
      try { if (wrapper) wrapper.remove(); } catch { /* 清理失败忽略 */ }
      cache.set(key, null);
      return null;
    }
  };

  /**
   * 逐字符步进（每个码点一个数）：断行只要它，内核不碰字体。
   * 按码点算前缀宽再取差，各行加回去就是整段宽，不会一路上累积误差。
   */
  const advancesWithMeta = (style, text, node, options = {}, metaOverride = null) => {
    const host = node && node.host ? node.host : null;
    const probeStyle = options.styleProbe && style && typeof style === "object" ? style : null;
    const styleTag = probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "";
    const meta = metaOverride || styleMetaOf(style || {});
    if (newPathEnabled(host)) {
      return advancesHostlessCached(style, text, node, options, meta, probeStyle, styleTag);
    }
    const font = meta.font;
    const spacing = meta.spacing;
    const variant = meta.variant;
    const value = text == null ? "" : String(text);
    const textTransform = style && style.textTransform ? String(style.textTransform) : "none";
    const wordSpacing = meta.wordSpacing;
    const sigKey = meta.enabled ? meta.key : null;
    const key = hostCacheKey(meta, host, styleTag, value, "", "normal", textTransform, "adv|");
    const cached = cache.get(key);
    if (cached) { profiler.bump("advances", "hits"); return cached; }
    profiler.bump("advances", "misses");
    // 有真实元素时按**布局**量（与 measure 的宽度共用同一个 layoutRun）。
    // text-transform 改的是真正排版的文本：advances 必须量变换后的字符
    // （text-mechanics 的 .upper 漏了这一步，整行宽 164.83 而非 202.22，字形被压到 0.815 倍）。
    const drawn = transformText(value, style && style.textTransform);
    const run = layoutRun(font, spacing, host, drawn, variant, wordSpacing, probeStyle, sigKey);
    if (run) {
      cache.set(key, run.advances);
      return run.advances;
    }
    apply(font, spacing, variant);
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
  const advances = (style, text, node, options = {}) => advancesWithMeta(style, text, node, options, styleMetaOf(style || {}));

  // ---- B15 Gate 2 Stage 1：DOM 探针批量化（仅 host 为空的浏览器运行时路径） ----
  // 与 probe/probeLine/probePair 共用同一个 probes Map 与同一套键格式（不改缓存键与数值）；
  // 只把「需要新建 wrapper 的探针」按 chunk 池化后批量挂到真实 document.body 再读回。
  // 任一 chunk 异常时 finally 清理 DOM 且不写半成品键：phase3 的 measure() miss 会回退逐探针旧路径。
  const PROBE_BATCH_CHUNK = Math.max(1, Math.trunc(Number(options.probeBatchChunk)) || 32);
  const PROBE_BATCH_BASE_CSS = "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre;text-transform:none;display:block;width:auto;height:auto;min-width:0;min-height:0;max-width:none;max-height:none;margin:0;padding:0;border:0;background:transparent;box-sizing:content-box";
  const PROBE_BATCH_MARKER_CSS = "display:inline-block;width:0;height:0;min-width:0;min-height:0;max-width:none;max-height:none;line-height:0;font-size:0;vertical-align:baseline;margin:0;padding:0;border:0;background:transparent;border-radius:0;box-sizing:content-box";
  const probeBatchPool = { wrappers: [], markers: [] };
  const borrowProbeBatchEls = (kind, count) => {
    const list = probeBatchPool[kind];
    while (list.length < count) list.push(document.createElement(kind === "wrappers" ? "div" : "span"));
    return list.slice(0, count);
  };
  const batchProbeDiag = (mutate) => {
    const diag = globalThis.__typoraMeasureProbe;
    if (diag && typeof diag === "object") mutate(diag);
  };
  const runProbeBatchChunk = (items) => {
    const bodyEl = document.body;
    const wrappers = borrowProbeBatchEls("wrappers", items.length);
    const markers = borrowProbeBatchEls("markers", items.length);
    let layouts = 0;
    let normalReads = 0;
    let lineReads = 0;
    for (const item of items) { item._normalRect = null; item._normal = null; item._lineRect = null; item._line = null; }
    try {
      // 1) 造 wrapper：cssText 全量重置，再 font / probeStyle longhands（镜像 probeHost 的 host=null 分支）
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const w = wrappers[i];
        w.style.cssText = PROBE_BATCH_BASE_CSS;
        w.style.font = item.font;
        if (item.probeStyle) {
          for (const key of METRIC_LONGHANDS) {
            const value = probeStyleValue(item.probeStyle, key);
            if (value) w.style[key] = value;
          }
        }
        w.style.lineHeight = item.needNormal ? "normal" : (item.lineHeight || "normal");
        w.textContent = String(item.sampleText).replace(/[\r\n]+/g, " ");
        bodyEl.appendChild(w);
      }
      // 2) normal 盒读回（一次布局读）
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item.needNormal) continue;
        item._normalRect = wrappers[i].getBoundingClientRect();
        normalReads += 1;
      }
      if (normalReads) layouts += 1;
      // 3) normal marker 读回（第二次布局读）
      if (normalReads) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (!item.needNormal) continue;
          const m = markers[i];
          m.style.cssText = PROBE_BATCH_MARKER_CSS;
          wrappers[i].appendChild(m);
        }
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (!item.needNormal) continue;
          item._normal = {
            strutAscent: markers[i].getBoundingClientRect().top - item._normalRect.top,
            natural: item._normalRect.height
          };
          markers[i].remove();
        }
        layouts += 1;
      }
      // 4) line 盒读回（pair 项复用 normal wrapper；line-only 项上面已设 lineHeight）
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (!item.needLine) continue;
        if (item.needNormal) wrappers[i].style.lineHeight = item.lineHeight || "normal";
        item._lineRect = wrappers[i].getBoundingClientRect();
        lineReads += 1;
      }
      if (lineReads) layouts += 1;
      // 5) line marker 读回（第四次布局读）
      if (lineReads) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (!item.needLine) continue;
          const m = markers[i];
          m.style.cssText = PROBE_BATCH_MARKER_CSS;
          wrappers[i].appendChild(m);
        }
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (!item.needLine) continue;
          item._line = {
            ascent: markers[i].getBoundingClientRect().top - item._lineRect.top,
            box: item._lineRect.height
          };
          markers[i].remove();
        }
        layouts += 1;
      }
    } finally {
      for (let i = 0; i < markers.length; i += 1) { try { markers[i].remove(); } catch { /* 清理失败忽略 */ } }
      for (let i = 0; i < wrappers.length; i += 1) { try { wrappers[i].remove(); } catch { /* 清理失败忽略 */ } }
    }
    // 6) 整块成功后统一写 probes（异常时不会留下半成品键）
    for (const item of items) {
      if (item.needNormal && item._normal) probes.set(item.normalKey, item._normal);
      if (item.needLine && item._line) probes.set(item.lineKey, item._line);
    }
    return layouts;
  };
  const bumpLogicalProbeWrapper = (paired) => {
    const diag = globalThis.__typoraMeasureProbe;
    if (diag) {
      diag.probeWrappers = (diag.probeWrappers || 0) + 1;
      if (paired) diag.pairedProbeBuilds = (diag.pairedProbeBuilds || 0) + 1;
    }
  };
  const pooledNormalProbe = (font, text, probeStyle, key) => {
    const item = {
      font, probeStyle, lineHeight: "normal", sampleText: String(text),
      normalKey: key, lineKey: "", needNormal: true, needLine: false,
      _normalRect: null, _normal: null, _lineRect: null, _line: null,
    };
    runProbeBatchChunk([item]);
    const value = probes.get(key) || item._normal;
    if (!value) throw new Error("pooled normal probe missing");
    bumpLogicalProbeWrapper(false);
    return value;
  };
  const pooledLineProbe = (font, lineHeight, text, probeStyle, key) => {
    const item = {
      font, probeStyle, lineHeight: lineHeight || "normal", sampleText: String(text),
      normalKey: "", lineKey: key, needNormal: false, needLine: true,
      _normalRect: null, _normal: null, _lineRect: null, _line: null,
    };
    runProbeBatchChunk([item]);
    const value = probes.get(key) || item._line;
    if (!value) throw new Error("pooled line probe missing");
    bumpLogicalProbeWrapper(false);
    return value;
  };
  const pooledPairProbe = (font, lineHeight, text, probeStyle, normalKey, lineKey) => {
    const item = {
      font, probeStyle, lineHeight: lineHeight || "normal", sampleText: String(text),
      normalKey, lineKey, needNormal: true, needLine: true,
      _normalRect: null, _normal: null, _lineRect: null, _line: null,
    };
    runProbeBatchChunk([item]);
    const normal = probes.get(normalKey) || item._normal;
    const line = probes.get(lineKey) || item._line;
    if (!normal || !line) throw new Error("pooled pair probe missing");
    bumpLogicalProbeWrapper(true);
    return { normal, line };
  };
  const prefetchProbes = (requests) => {
    if (!Array.isArray(requests) || !requests.length) return 0;
    if (!domProbes || typeof document === "undefined" || !document.body) return 0;
    if (globalThis.__typoraDisableMeasureProbeBatch === true) return 0;
    // 逐调用 probe/probeLine 调试开关打开时不批处理，保持原分支语义
    if (globalThis.__typoraDisableCombinedMeasureProbe === true) return 0;
    const work = [];
    const seenNormal = new Set();
    const seenLine = new Set();
    for (const request of requests) {
      if (!request) continue;
      const style = request.style && typeof request.style === "object" ? request.style : {};
      const node = request.node || null;
      const host = node && node.host ? node.host : null;
      if (host) continue; // 判定/golden 宿主非空：不批处理，保持原逐探针（继承宿主 wrapper）路径
      const opts = request.options && typeof request.options === "object" ? request.options : {};
      const probeStyle = opts.styleProbe && typeof style === "object" ? style : null;
      const styleTag = probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "";
      let meta = request && typeof request === "object" ? batchMeta.get(request) : null;
      if (!meta) {
        meta = styleMetaOf(style);
        if (request && typeof request === "object") batchMeta.set(request, meta);
      }
      const font = meta.font;
      const spacing = meta.spacing;
      const variant = meta.variant;
      const value = request.text == null ? "" : String(request.text);
      const sampleFallback = opts.sample || "中Hg";
      const lineHeight = style.lineHeight || "normal";
      const textTransform = style.textTransform ? String(style.textTransform) : "none";
      const wordSpacing = meta.wordSpacing;
      // 与 measure() 完全同构的外层缓存键：命中缓存时 measure 不触碰 probes，无需预取。
      const key = hostCacheKey(meta, host, styleTag, value, sampleFallback, lineHeight, textTransform);
      if (newPathEnabled(host) && meta.enabled) {
        const reg = fontRegistry.intern(meta.sig);
        const sampleKey = lineHeight + "\u0000" + sampleFallback + "\u0000" + (probeStyle ? "1" : "0") + "\u0000" + styleTag + "\u0000" + value;
        if (shapingCache.node.has(reg.id, sampleKey)) continue;
      } else if (cache.has(key)) continue;
      if ((!value || !value.trim()) && newPathEnabled(host)) continue;
      const sample = value.trim() ? value : sampleFallback;
      const normalKey = "p|" + font + "|" + variant.key + "|" + hostKey(host) + styleTag + "|" + sample;
      const lineKey = "line|" + font + "|" + variant.key + "|" + hostKey(host) + styleTag + "|" + lineHeight + "|" + sample;
      const needNormal = !probes.has(normalKey) && !seenNormal.has(normalKey);
      const needLine = !probes.has(lineKey) && !seenLine.has(lineKey);
      if (!needNormal && !needLine) continue;
      if (needNormal) seenNormal.add(normalKey);
      if (needLine) seenLine.add(lineKey);
      work.push({
        font, probeStyle, lineHeight, sampleText: sample,
        normalKey, lineKey, needNormal, needLine,
        _normalRect: null, _normal: null, _lineRect: null, _line: null
      });
    }
    if (!work.length) return 0;
    let doneItems = 0;
    let chunks = 0;
    let layouts = 0;
    let fallbacks = 0;
    for (let at = 0; at < work.length; at += PROBE_BATCH_CHUNK) {
      const chunk = work.slice(at, at + PROBE_BATCH_CHUNK);
      try {
        layouts += runProbeBatchChunk(chunk);
        chunks += 1;
        doneItems += chunk.length;
        let pairs = 0;
        for (const item of chunk) if (item.needNormal && item.needLine) pairs += 1;
        batchProbeDiag((diag) => {
          // 逻辑探针口径：每项一个逻辑 wrapper；pair 项计一次 pairedProbeBuilds（与旧路径同口径）
          diag.probeWrappers = (diag.probeWrappers || 0) + chunk.length;
          diag.pairedProbeBuilds = (diag.pairedProbeBuilds || 0) + pairs;
        });
      } catch {
        fallbacks += 1; // 不写键；后续 measure() miss 自动回退 probePair/probeLine 逐探针路径
      }
    }
    batchProbeDiag((diag) => {
      diag.batchCalls = (diag.batchCalls || 0) + 1;
      diag.batchItems = (diag.batchItems || 0) + doneItems;
      diag.batchChunks = (diag.batchChunks || 0) + chunks;
      diag.batchLayouts = (diag.batchLayouts || 0) + layouts;
      diag.batchFallbacks = (diag.batchFallbacks || 0) + fallbacks;
    });
    profiler.bump("probe", "batchCalls", 1);
    profiler.bump("probe", "batchItems", doneItems);
    profiler.bump("probe", "batchLayouts", layouts);
    profiler.bump("probe", "fallbacks", fallbacks);
    profiler.bump("probe", "misses", doneItems);
    return doneItems;
  };

  const batchNormalizeRequest = (req, index) => {
    const source = req && typeof req === "object" ? req : {};
    const requestId = source.requestId != null ? source.requestId : (source.id != null ? source.id : index);
    const style = source.style && typeof source.style === "object" ? source.style : {};
    const text = source.text == null ? "" : String(source.text);
    const node = source.node || null;
    const options = source.options && typeof source.options === "object" ? source.options : {};
    return { requestId, style, text, node, options };
  };
  const batchKeysOf = (style, text, options, meta) => {
    const sourceStyle = style && typeof style === "object" ? style : {};
    const value = text == null ? "" : String(text);
    const sampleFallback = (options && options.sample) || "中Hg";
    const probeStyle = options && options.styleProbe && style && typeof style === "object" ? style : null;
    const styleTag = probeStyle ? "|ps|" + probeStyleKey(probeStyle) : "";
    const lineHeight = sourceStyle.lineHeight || "normal";
    const reg = meta && meta.sig ? fontRegistry.intern(meta.sig) : null;
    const fontSigId = reg ? reg.id : 0;
    const nodeKey = lineHeight + "\u0000" + sampleFallback + "\u0000" + (probeStyle ? "1" : "0") + "\u0000" + styleTag + "\u0000" + value;
    const advKey = (probeStyle ? styleTag : "") + "\u0000" + value;
    return { fontSigId, nodeKey, advKey };
  };
  const beginMeasureBatch = (requests) => {
    const hits = [];
    const misses = [];
    const list = Array.isArray(requests) ? requests : [];
    const styleMeta = new WeakMap();
    for (let index = 0; index < list.length; index += 1) {
      const source = list[index];
      const req = batchNormalizeRequest(source, index);
      const host = req.node && req.node.host ? req.node.host : null;
      let meta = req.style && typeof req.style === "object" ? styleMeta.get(req.style) : null;
      if (!meta) meta = metaFromPrecomputedSignature(source && typeof source === "object" ? source.fontSig : null);
      if (!meta) meta = styleMetaOf(req.style);
      if (req.style && typeof req.style === "object") styleMeta.set(req.style, meta);
      if (newPathEnabled(host) && meta.enabled && meta.sig) {
        const keys = batchKeysOf(req.style, req.text, req.options, meta);
        const nodeHit = shapingCache.node.peek(keys.fontSigId, keys.nodeKey);
        const advHit = shapingCache.advances.peek(keys.fontSigId, keys.advKey);
        if (nodeHit && advHit) {
          const metrics = shapingCache.node.get(keys.fontSigId, keys.nodeKey);
          const advances = shapingCache.advances.get(keys.fontSigId, keys.advKey);
          profiler.bump("node", "hits");
          profiler.bump("advances", "hits");
          hits.push({ requestId: req.requestId, metrics, advances, fontSigId: keys.fontSigId, metricsRev });
          continue;
        }
      }
      const miss = { requestId: req.requestId, style: req.style, text: req.text, node: req.node, options: req.options };
      batchMeta.set(miss, meta);
      misses.push(miss);
    }
    return { hits, misses };
  };
  const prefetchMeasureBatch = (misses) => {
    const list = Array.isArray(misses) ? misses : [];
    if (!list.length) return { prefetched: 0, probes: 0 };
    const prepared = [];
    for (let index = 0; index < list.length; index += 1) {
      const source = list[index];
      if (!source) continue;
      const req = batchNormalizeRequest(source, index);
      let meta = source && typeof source === "object" ? batchMeta.get(source) : null;
      if (!meta) {
        meta = styleMetaOf(req.style);
        if (source && typeof source === "object") batchMeta.set(source, meta);
      }
      let groupKey = 0;
      if (meta.sig) { try { groupKey = fontRegistry.intern(meta.sig).id; } catch { groupKey = 0; } }
      prepared.push({ order: prepared.length, groupKey, style: req.style, text: req.text, node: req.node, options: req.options, meta });
    }
    prepared.sort((a, b) => (a.groupKey - b.groupKey) || (a.order - b.order));
    const requests = prepared.map((item) => {
      const request = { style: item.style, text: item.text, node: item.node, options: item.options };
      batchMeta.set(request, item.meta);
      return request;
    });
    let probes = 0;
    try { probes = prefetchProbes(requests); } catch { probes = 0; }
    return { prefetched: prepared.length, probes };
  };
  const finalizeMeasureBatch = (misses) => {
    const list = Array.isArray(misses) ? misses : [];
    const items = [];
    for (let index = 0; index < list.length; index += 1) {
      const source = list[index];
      if (!source) continue;
      const req = batchNormalizeRequest(source, index);
      let meta = source && typeof source === "object" ? batchMeta.get(source) : null;
      if (!meta) {
        meta = styleMetaOf(req.style);
        if (source && typeof source === "object") batchMeta.set(source, meta);
      }
      let fontSigId = 0;
      if (meta.enabled && meta.sig) {
        fontSigId = fontRegistry.intern(meta.sig).id;
      } else {
        try { fontSigId = fontRegistry.intern(canonicalFontSignatureOf(req.style || {})).id; } catch { fontSigId = 0; }
      }
      items.push({ order: items.length, req, meta, fontSigId });
    }
    // 同 fontSig 连续测量（减少 ctx.font 切换），输出顺序仍与 misses 一致。
    items.sort((a, b) => (a.fontSigId - b.fontSigId) || (a.order - b.order));
    const results = new Array(items.length);
    for (const item of items) {
      const req = item.req;
      const coldBefore = profiler.data.coldShapingMisses;
      const metrics = measureWithMeta(req.style, req.text, req.node, req.options, item.meta);
      const advancesOut = advancesWithMeta(req.style, req.text, req.node, req.options, item.meta);
      results[item.order] = {
        requestId: req.requestId,
        metrics,
        advances: advancesOut,
        fontSigId: item.fontSigId,
        metricsRev,
        cold: profiler.data.coldShapingMisses > coldBefore,
      };
    }
    profiler.setMeta({ metricsRev, fontMetricsRev, fontSignatures: fontRegistry.size });
    return results;
  };

  const fontSignatureOf = (style) => {
    const signature = canonicalFontSignatureOf(style || {});
    const record = fontRegistry.intern(signature);
    profiler.setMeta({ metricsRev, fontMetricsRev, fontSignatures: fontRegistry.size });
    return {
      id: record.id,
      fontSigId: record.id,
      key: record.key,
      fontSigKey: record.key,
      hash32: record.hash32,
      fontString: record.fontString,
      letterSpacingCss: signature.letterSpacingCss,
      wordSpacingCss: signature.wordSpacingCss,
      variant: record.variant,
      direction: record.direction,
      fields: record.fields,
      tags: record.tags,
      metricsRev,
      fontMetricsRev,
      schemaRev: MEASURE_SCHEMA_REV,
      fontSchemaRev: FONT_SIGNATURE_SCHEMA_REV,
    };
  };
  profiler.setMeta({ metricsRev, fontMetricsRev, fontSignatures: fontRegistry.size });
  return {
    measure,
    advances,
    fontOf,
    prefetchProbes,
    beginMeasureBatch,
    prefetchMeasureBatch,
    finalizeMeasureBatch,
    preloadRuns,
    preloadGlyphAdvances,
    fontSignatureOf,
    profiler,
    shapingCache,
    get cache() { return shapingCache; },
    cacheStats() { return shapingCache.stats(); },
    getMetricsRev() { return metricsRev; },
    getFontMetricsRev() { return fontMetricsRev; },
    getMeasureSchemaRev() { return MEASURE_SCHEMA_REV; },
    invalidateFontMetrics(reason) {
      cache.clear();
      shapingCache.clear();
      fontMetricsCache.clear();
      probeClassStates.clear();
      batchMeta = new WeakMap();
      lastVariantKey = null;
      return bumpMetricsRev(reason == null ? "invalidate" : reason);
    },
    onMetricsRevChange(cb) {
      if (typeof cb !== "function") return () => {};
      metricsListeners.add(cb);
      return () => { metricsListeners.delete(cb); };
    },
    clear() {
      cache.clear();
      shapingCache.clear();
      fontMetricsCache.clear();
      probeClassStates.clear();
      batchMeta = new WeakMap();
      lastVariantKey = null;
      bumpMetricsRev("clear");
    },
  };
}

export default createTextMeasure;
