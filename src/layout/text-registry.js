/**
 * B18 Step2c C1：TextRegistry（布局编码层共享注册表，不是内核缓存）。
 *
 * 职责：
 *  - 跨 live/warm tree 的内容寻址 TextBundle → TextId（含 metricsRev，复用 wasm-kernel 的确定性 LK2 编码）；
 *  - P1 预热的 (fontKey, styleCompactKey, text, variant, viewportBits, metricsRev, options) 预载索引；
 *  - metricsRev / viewport 变化时隔离旧 preload；bundle 上限 4096 条 / 8 MiB，preload 上限 2048 条 / 2 MiB；
 *  - 只存纯数值拷贝，不保留 TextMetrics/DOM 对象引用。
 */
import { encodeTextBundleBytes } from "./wasm-kernel.js";
import { createLazyTextEncoder } from "../page/wx-globals.js";

const MAX_TEXT_ID = 0xFFFFFFFE;
const DEFAULT_MAX_PRELOAD_ENTRIES = 2048;
const DEFAULT_MAX_PRELOAD_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_BUNDLES = 4096;
const DEFAULT_MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const textEncoder = createLazyTextEncoder();
const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);

export function f32BitsOf(value) {
  F32[0] = Number(value);
  return U32[0] >>> 0;
}

// P0① DPR-only：DPR 纳入 canonical viewport bits。缺省 dpr 与内核
// writeHeader/normalizeViewport 同源：显式 dpr/pixelRatio 优先，否则退回
// globalThis.devicePixelRatio，最后 1（Node/单测无全局时为 1，旧字节不变）。
export function viewportDprOf(viewport) {
  const source = viewport && typeof viewport === "object" ? viewport : {};
  const raw = source.dpr != null ? source.dpr : (source.pixelRatio != null ? source.pixelRatio : null);
  if (raw != null) {
    const explicit = Number(raw);
    if (Number.isFinite(explicit) && explicit > 0) return explicit;
  }
  try {
    const globalDpr = Number(globalThis.devicePixelRatio);
    if (Number.isFinite(globalDpr) && globalDpr > 0) return globalDpr;
  } catch { /* 无全局 DPR 时按 1 */ }
  return 1;
}

/** 当前视口 f32 bits 三元组（规范字符串 "wbits:hbits:dprbits"）。 */
export function viewportBitsOf(viewport) {
  const source = viewport || {};
  return f32BitsOf(source.width) + ":" + f32BitsOf(source.height) + ":" + f32BitsOf(viewportDprOf(source));
}

function normalizeViewportBits(bits) {
  if (Array.isArray(bits) && bits.length >= 2) {
    const dprBits = bits.length >= 3 ? (Number(bits[2]) >>> 0) : f32BitsOf(1);
    return (Number(bits[0]) >>> 0) + ":" + (Number(bits[1]) >>> 0) + ":" + dprBits;
  }
  if (bits && typeof bits === "object" && bits.width != null && bits.height != null) return viewportBitsOf(bits);
  if (typeof bits === "string") {
    // 旧版两位串按 dpr=1 归一，避免新旧键混用。
    const legacy = /^(\d+):(\d+)$/.exec(bits);
    if (legacy) return legacy[1] + ":" + legacy[2] + ":" + f32BitsOf(1);
    return bits;
  }
  return "";
}

function normalizeVariantKey(variant) {
  if (variant == null) return "";
  if (typeof variant === "string") return variant;
  if (typeof variant === "object") {
    if (variant.key != null) return String(variant.key);
    return [variant.numeric || "", variant.features || "", variant.kerning || ""].filter(Boolean).join("|");
  }
  return String(variant);
}

function computeStyleCompactKeyOf(style) {
  const source = style && typeof style === "object" ? style : {};
  // 单趟键收集（免 .filter 闭包与中间数组）+ 预分配 pair 数组，保留 V8 C++ JSON.stringify 原生序列化器。
  // 微基准实测逐键 JSON.stringify 再 JS 拼串比一次原生 JSON.stringify(parts) 慢 ~1.75x，故不手拼字符串。
  const allKeys = Object.keys(source);
  const keys = [];
  for (let i = 0; i < allKeys.length; i += 1) {
    const key = allKeys[i];
    if (source[key] !== undefined) keys.push(key);
  }
  keys.sort();
  const n = keys.length;
  const prepFast = globalThis.__typoraDisableLayoutPrepFastpath !== true;
  if (prepFast) {
    // P-ENTRY：encoded 恒为 string，直接拼序列化后的 pair 片段，避免分配 n 个二元子数组。
    // '[' + JSON.stringify(key) + ',' + JSON.stringify(encoded) + ']' 与 JSON.stringify([key, encoded]) 逐字符相同。
    const segs = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const key = keys[i];
      const value = source[key];
      let encoded;
      if (value === null) encoded = "null";
      else if (typeof value === "string") encoded = "s:" + value;
      else if (typeof value === "number") {
        encoded = "n:" + (Number.isFinite(value) ? String(Object.is(value, -0) ? 0 : Math.fround(value)) : "null");
      } else if (typeof value === "boolean") encoded = "b:" + (value ? "1" : "0");
      else {
        try { encoded = "j:" + JSON.stringify(value); } catch { encoded = "o:" + String(value); }
      }
      segs[i] = '[' + JSON.stringify(key) + ',' + JSON.stringify(encoded) + ']';
    }
    return '[' + segs.join(',') + ']';
  }
  const parts = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const key = keys[i];
    const value = source[key];
    let encoded;
    if (value === null) encoded = "null";
    else if (typeof value === "string") encoded = "s:" + value;
    else if (typeof value === "number") {
      encoded = "n:" + (Number.isFinite(value) ? String(Object.is(value, -0) ? 0 : Math.fround(value)) : "null");
    } else if (typeof value === "boolean") encoded = "b:" + (value ? "1" : "0");
    else {
      try { encoded = "j:" + JSON.stringify(value); } catch { encoded = "o:" + String(value); }
    }
    parts[i] = [key, encoded];
  }
  return JSON.stringify(parts);
}

// CSM-1：只挂在 cssStyleOf 值缓存确认共享的结果对象上的白名单与结果串缓存。
// 外部传入的可变对象不在 SHARED_CSS_STYLE_OBJECTS 中，永不读写 STYLE_COMPACT_KEY_MEMO。
const SHARED_CSS_STYLE_OBJECTS = new WeakSet();
const STYLE_COMPACT_KEY_MEMO = new WeakMap();

/** 内部：由 cssStyleOf 值级共享缓存登记已被复用的共享结果对象。 */
export function markSharedCssStyleObject(obj) {
  SHARED_CSS_STYLE_OBJECTS.add(obj);
  return obj;
}

/** 规范化样式键：排序后的纯数据序列化，供 preload / TextBatch 批次键复用。 */
export function styleCompactKeyOf(style) {
  if (globalThis.__typoraEnableCssStyleValueMemo === true
    && globalThis.__typoraDisableCssStyleValueMemo !== true
    && style !== null && typeof style === "object") {
    if (SHARED_CSS_STYLE_OBJECTS.has(style)) {
      const cached = STYLE_COMPACT_KEY_MEMO.get(style);
      if (cached !== undefined) return cached;
      const computed = computeStyleCompactKeyOf(style);
      STYLE_COMPACT_KEY_MEMO.set(style, computed);
      return computed;
    }
  }
  return computeStyleCompactKeyOf(style);
}

function normalizeRev(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.trunc(number) >>> 0;
}

function cloneMetrics(metrics) {
  if (!metrics || typeof metrics !== "object" || Array.isArray(metrics)) return null;
  const out = {};
  for (const key of Object.keys(metrics)) {
    const value = metrics[key];
    if (value == null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    out[key] = value;
  }
  return out;
}

function cloneAdvances(advances) {
  if (advances == null) return null;
  if (!Array.isArray(advances)) return null;
  const out = new Array(advances.length);
  for (let index = 0; index < advances.length; index += 1) {
    const value = advances[index];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    out[index] = value;
  }
  return out;
}

function clonePlain(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(clonePlain);
  const out = {};
  for (const key of Object.keys(value)) out[key] = clonePlain(value[key]);
  return out;
}

function utf8Length(text) {
  return textEncoder.encode(String(text)).length;
}

function binaryKeyOf(bytes) {
  const chunk = 0x8000;
  if (bytes.length <= chunk) return String.fromCharCode.apply(null, bytes);
  let out = "";
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    out += String.fromCharCode.apply(null, bytes.subarray(offset, Math.min(bytes.length, offset + chunk)));
  }
  return out;
}

function keyPart(value) {
  const text = String(value);
  return text.length + ":" + text;
}

function preloadKeyOf(fields) {
  return keyPart(fields.fontKey)
    + keyPart(fields.styleCompactKey)
    + keyPart(fields.text)
    + keyPart(fields.variant)
    + keyPart(fields.viewportBits)
    + keyPart(fields.metricsRev)
    + keyPart(fields.sample)
    + keyPart(fields.styleProbe ? 1 : 0)
    + keyPart(fields.lineHeight);
}

function normalizePreloadFields(source) {
  const input = source && typeof source === "object" ? source : {};
  const options = input.options && typeof input.options === "object" ? input.options : {};
  const metricsRevRaw = input.metricsRev != null ? input.metricsRev : input.metrics_rev;
  return {
    fontKey: String(input.fontKey != null ? input.fontKey : (input.fontSigKey != null ? input.fontSigKey : "")),
    styleCompactKey: String(input.styleCompactKey != null ? input.styleCompactKey : (input.styleKey != null ? input.styleKey : "")),
    text: input.text == null ? "" : String(input.text),
    variant: normalizeVariantKey(input.variant),
    viewportBits: normalizeViewportBits(input.viewportBits),
    metricsRev: normalizeRev(metricsRevRaw),
    metricsRevSupplied: metricsRevRaw != null,
    sample: String(input.sample != null ? input.sample : (options.sample != null ? options.sample : "")),
    styleProbe: input.styleProbe === true || options.styleProbe === true,
    lineHeight: String(input.lineHeight != null ? input.lineHeight : (options.lineHeight != null ? options.lineHeight : "")),
    fontSigId: input.fontSigId != null ? normalizeRev(input.fontSigId) : 0,
    textId: input.textId != null ? input.textId : null,
  };
}

export function createTextRegistry(options = {}) {
  const maxPreloadEntries = Number.isFinite(Number(options.maxPreloadEntries)) && Number(options.maxPreloadEntries) > 0
    ? Math.trunc(Number(options.maxPreloadEntries)) : DEFAULT_MAX_PRELOAD_ENTRIES;
  const maxPreloadBytes = Number.isFinite(Number(options.maxPreloadBytes)) && Number(options.maxPreloadBytes) > 0
    ? Math.trunc(Number(options.maxPreloadBytes)) : DEFAULT_MAX_PRELOAD_BYTES;
  const maxBundles = Number.isFinite(Number(options.maxBundles)) && Number(options.maxBundles) > 0
    ? Math.trunc(Number(options.maxBundles)) : DEFAULT_MAX_BUNDLES;
  const maxBundleBytes = Number.isFinite(Number(options.maxBundleBytes)) && Number(options.maxBundleBytes) > 0
    ? Math.trunc(Number(options.maxBundleBytes)) : DEFAULT_MAX_BUNDLE_BYTES;

  let currentViewportBits = options.viewportBits != null ? normalizeViewportBits(options.viewportBits) : "";
  let currentMetricsRev = normalizeRev(options.metricsRev != null ? options.metricsRev : 0);
  let nextTextId = 1;
  let preloadBytes = 0;
  let bundleBytes = 0;
  let preloadHits = 0;
  let preloadBytesRequests = 0;
  const preloadEntries = new Map();
  const preloadRejectedByReason = Object.create(null);
  const bundleEntries = new Map();
  const bundleById = new Map();
  const reservedTextIds = new Map();
  let bundleHead = null;
  let bundleTail = null;
  let bundleEpoch = 0;

  function rejectPreload(reason) {
    preloadRejectedByReason[reason] = (preloadRejectedByReason[reason] || 0) + 1;
    return { ok: false, reason };
  }

  function linkBundleTail(entry) {
    entry.lruPrev = bundleTail;
    entry.lruNext = null;
    if (bundleTail !== null) bundleTail.lruNext = entry;
    else bundleHead = entry;
    bundleTail = entry;
  }

  function unlinkBundleEntry(entry) {
    const prev = entry.lruPrev;
    const next = entry.lruNext;
    if (prev !== null && prev !== undefined) prev.lruNext = next;
    else if (bundleHead === entry) bundleHead = next;
    if (next !== null && next !== undefined) next.lruPrev = prev;
    else if (bundleTail === entry) bundleTail = prev;
    entry.lruPrev = null;
    entry.lruNext = null;
  }

  function touchBundleEntry(entry) {
    if (entry === bundleTail) return;
    unlinkBundleEntry(entry);
    linkBundleTail(entry);
  }

  function clearPreload() {
    const cleared = preloadEntries.size;
    preloadEntries.clear();
    preloadBytes = 0;
    return cleared;
  }

  function clearBundles() {
    const cleared = bundleEntries.size;
    bundleEntries.clear();
    bundleById.clear();
    bundleBytes = 0;
    reservedTextIds.clear();
    bundleHead = null;
    bundleTail = null;
    bundleEpoch = (bundleEpoch + 1) >>> 0;
    return cleared;
  }

  function pruneBundleEntry(entry) {
    if (!entry) return;
    unlinkBundleEntry(entry);
    bundleEntries.delete(entry.key);
    if (bundleById.get(entry.textId) === entry) bundleById.delete(entry.textId);
    bundleBytes = Math.max(0, bundleBytes - entry.accountedBytes);
    bundleEpoch = (bundleEpoch + 1) >>> 0;
  }

  function getBundleEpoch() {
    return bundleEpoch;
  }

  function touchBundleById(textId) {
    const entry = bundleById.get(textId);
    if (!entry) return false;
    touchBundleEntry(entry);
    return true;
  }

  function touchBundleByIdAtEpoch(textId, epoch) {
    if (epoch !== bundleEpoch) return false;
    const entry = bundleById.get(textId);
    if (!entry) return false;
    touchBundleEntry(entry);
    return true;
  }

  function allocateTextId(text) {
    if (reservedTextIds.size > 0) {
      for (const [id, reservedText] of reservedTextIds) {
        if (reservedText === text && !bundleById.has(id)) {
          reservedTextIds.delete(id);
          return id;
        }
      }
    }
    while (nextTextId <= MAX_TEXT_ID) {
      const id = nextTextId;
      nextTextId += 1;
      if (!bundleById.has(id) && !reservedTextIds.has(id)) return id;
    }
    throw new Error("[typora-text-registry] TextId exhausted");
  }

  function preload(entries) {
    const list = Array.isArray(entries) ? entries : (entries && typeof entries === "object" ? [entries] : []);
    let accepted = 0;
    let rejected = 0;
    for (const raw of list) {
      preloadBytesRequests += 1;
      if (!raw || typeof raw !== "object") { rejectPreload("invalid-entry"); rejected += 1; continue; }
      const fields = normalizePreloadFields(raw);
      if (!fields.metricsRevSupplied || fields.metricsRev !== currentMetricsRev) {
        rejectPreload("stale-metrics-rev"); rejected += 1; continue;
      }
      if (!fields.viewportBits || fields.viewportBits !== currentViewportBits) {
        rejectPreload("viewport-mismatch"); rejected += 1; continue;
      }
      if (!fields.fontKey) { rejectPreload("missing-font-key"); rejected += 1; continue; }
      if (!fields.styleCompactKey) { rejectPreload("missing-style-key"); rejected += 1; continue; }
      const metrics = cloneMetrics(raw.metrics);
      if (!metrics || Object.keys(metrics).length === 0) { rejectPreload("invalid-metrics"); rejected += 1; continue; }
      let advances = null;
      if (raw.advances != null) {
        advances = cloneAdvances(raw.advances);
        if (!advances) { rejectPreload("invalid-advances"); rejected += 1; continue; }
      }
      if (fields.textId != null) {
        const id = Number(fields.textId);
        if (!Number.isInteger(id) || id <= 0 || id > MAX_TEXT_ID) {
          rejectPreload("text-id-mismatch"); rejected += 1; continue;
        }
        const existing = bundleById.get(id);
        if (existing && existing.bundle && existing.bundle.text !== fields.text) {
          rejectPreload("text-id-mismatch"); rejected += 1; continue;
        }
        const reserved = reservedTextIds.get(id);
        if (reserved != null && reserved !== fields.text) {
          rejectPreload("text-id-mismatch"); rejected += 1; continue;
        }
        if (reserved == null && !existing) reservedTextIds.set(id, fields.text);
        if (id >= nextTextId) nextTextId = Math.min(MAX_TEXT_ID + 1, id + 1);
      }
      const key = preloadKeyOf(fields);
      const existing = preloadEntries.get(key);
      let accounted = 128 + utf8Length(fields.text) + utf8Length(fields.fontKey) + utf8Length(fields.styleCompactKey)
        + utf8Length(fields.variant) + utf8Length(fields.sample) + utf8Length(fields.lineHeight)
        + (advances ? advances.length * 4 : 0);
      for (const name of Object.keys(metrics)) accounted += utf8Length(name) + 12;
      if (!existing && preloadEntries.size >= maxPreloadEntries) {
        rejectPreload("capacity-entries"); rejected += 1; continue;
      }
      const nextBytes = preloadBytes - (existing ? existing.accountedBytes : 0) + accounted;
      if (nextBytes > maxPreloadBytes) {
        rejectPreload("capacity-bytes"); rejected += 1; continue;
      }
      if (existing) {
        preloadEntries.delete(key);
        preloadBytes = Math.max(0, preloadBytes - existing.accountedBytes);
      }
      const entry = {
        key,
        fontKey: fields.fontKey,
        styleCompactKey: fields.styleCompactKey,
        text: fields.text,
        variant: fields.variant,
        viewportBits: fields.viewportBits,
        metricsRev: fields.metricsRev,
        sample: fields.sample,
        styleProbe: fields.styleProbe ? 1 : 0,
        lineHeight: fields.lineHeight,
        fontSigId: fields.fontSigId,
        metrics,
        advances,
        accountedBytes: accounted,
      };
      preloadEntries.set(key, entry);
      preloadBytes += accounted;
      accepted += 1;
    }
    return { accepted, rejected, entries: preloadEntries.size, bytes: preloadBytes };
  }

  function lookupPreload(key) {
    const fields = normalizePreloadFields(key);
    if (fields.metricsRev !== currentMetricsRev) return null;
    if (!currentViewportBits || fields.viewportBits !== currentViewportBits) return null;
    if (!fields.fontKey) return null;
    const entry = preloadEntries.get(preloadKeyOf(fields));
    if (!entry) return null;
    if (entry.metricsRev !== currentMetricsRev || entry.viewportBits !== currentViewportBits) return null;
    preloadHits += 1;
    return {
      metrics: cloneMetrics(entry.metrics),
      advances: entry.advances ? entry.advances.slice() : null,
      fontSigId: entry.fontSigId || 0,
      metricsRev: entry.metricsRev,
      source: "preload",
    };
  }

  function internBundle(bundle, options = null) {
    if (!bundle || typeof bundle !== "object") throw new Error("[typora-text-registry] bundle must be an object");
    const fastPath = options != null && options.fastPath === true;
    const reuseAllowed = fastPath || !(typeof globalThis !== "undefined" && globalThis.__typoraDisableBundleEncodeReuse === true);
    const preNormalized = reuseAllowed && options != null && options.preNormalized === true;
    const precomputed = reuseAllowed && options != null && options.precomputed != null ? options.precomputed : null;
    const trustBundle = reuseAllowed && options != null && options.trustBundle === true;
    let canonicalBytes;
    let key;
    if (precomputed && precomputed.canonicalBytes instanceof Uint8Array && typeof precomputed.key === "string") {
      canonicalBytes = precomputed.canonicalBytes;
      key = precomputed.key;
    } else {
      canonicalBytes = encodeTextBundleBytes(bundle, preNormalized);
      key = binaryKeyOf(canonicalBytes);
    }
    const existing = bundleEntries.get(key);
    if (existing) {
      touchBundleEntry(existing);
      return { textId: existing.textId, key, canonicalBytes: existing.canonicalBytes, created: false };
    }
    const text = bundle.text == null ? "" : String(bundle.text);
    const textId = allocateTextId(text);
    const accounted = canonicalBytes.byteLength + 128 + key.length * 2;
    if (accounted > maxBundleBytes) throw new Error("[typora-text-registry] TextBundle exceeds max bundle bytes");
    while (bundleEntries.size >= maxBundles || bundleBytes + accounted > maxBundleBytes) {
      if (bundleHead === null) break;
      pruneBundleEntry(bundleHead);
    }
    const entry = {
      key,
      textId,
      bundle: trustBundle ? bundle : clonePlain(bundle),
      canonicalBytes,
      accountedBytes: accounted,
      metricsRev: normalizeRev(bundle.metricsRev != null ? bundle.metricsRev : 0),
    };
    bundleEntries.set(key, entry);
    bundleById.set(textId, entry);
    linkBundleTail(entry);
    bundleBytes += accounted;
    return { textId, key, canonicalBytes, created: true };
  }

  function lookupBundle(textId) {
    const id = normalizeRev(textId);
    const entry = bundleById.get(id);
    if (!entry) return null;
    touchBundleEntry(entry);
    return { bundle: clonePlain(entry.bundle), canonicalBytes: entry.canonicalBytes };
  }

  function setMetricsRev(rev, reason) {
    const next = normalizeRev(rev);
    if (next === currentMetricsRev) return { changed: false, clearedPreload: 0, metricsRev: currentMetricsRev, reason: reason == null ? "" : String(reason) };
    currentMetricsRev = next;
    const clearedPreload = clearPreload();
    return { changed: true, clearedPreload, metricsRev: currentMetricsRev, reason: reason == null ? "" : String(reason) };
  }

  function invalidateMetrics(reason) {
    const clearedPreload = clearPreload();
    const clearedBundles = clearBundles();
    return { clearedPreload, clearedBundles, reason: reason == null ? "" : String(reason), metricsRev: currentMetricsRev };
  }

  function setViewportBits(bits) {
    const next = normalizeViewportBits(bits);
    if (next === currentViewportBits) return { changed: false, clearedPreload: 0, viewportBits: currentViewportBits };
    currentViewportBits = next;
    let cleared = 0;
    for (const [key, entry] of [...preloadEntries.entries()]) {
      if (entry.viewportBits !== currentViewportBits) {
        preloadEntries.delete(key);
        preloadBytes = Math.max(0, preloadBytes - entry.accountedBytes);
        cleared += 1;
      }
    }
    return { changed: true, clearedPreload: cleared, viewportBits: currentViewportBits };
  }

  function clear() {
    clearPreload();
    clearBundles();
    nextTextId = 1;
  }

  function stats() {
    return {
      bundles: bundleEntries.size,
      bundleBytes,
      maxBundles,
      maxBundleBytes,
      preloadEntries: preloadEntries.size,
      preloadBytes,
      maxPreloadEntries,
      maxPreloadBytes,
      metricsRev: currentMetricsRev,
      viewportBits: currentViewportBits,
      preloadHits,
      preloadRequests: preloadBytesRequests,
      preloadRejected: Object.values(preloadRejectedByReason).reduce((sum, n) => sum + Number(n || 0), 0),
      preloadRejectedByReason: { ...preloadRejectedByReason },
      reservedTextIds: reservedTextIds.size,
    };
  }

  return {
    preload,
    lookupPreload,
    lookupMetricsKey: lookupPreload,
    internBundle,
    lookupBundle,
    getBundleEpoch,
    touchBundleById,
    touchBundleByIdAtEpoch,
    setMetricsRev,
    getMetricsRev() { return currentMetricsRev; },
    setViewportBits,
    getViewportBits() { return currentViewportBits; },
    invalidateMetrics,
    clear,
    stats,
  };
}

export default createTextRegistry;
