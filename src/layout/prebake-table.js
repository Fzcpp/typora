// PREBAKE-1 B1 / B1b：text-batch meta 的预烘只读加载器与查表索引（v2 紧凑字符串表）。
// 纯 JS、零 Node 内置模块、零 DOM 专有接口（仅用 fetch / Map / JSON），可被打进 runtime 与微信端复用。
// 只预烘 styleKey 与预拼 fontStylePrefix（不存量测像素值、不存含会话 fontRegistry id 的 sig），
// sig 由调用方实时计算保证当前会话 fontSigId/metricsRev 精确；命中前复核 sig.key === 预烘 fontKey。
import { styleCompactKeyOf } from "./text-registry.js";

// 对应 src/text/font-signature.js 的 FONT_SIGNATURE_SCHEMA_REV（=1）；内联常量避免为 off 用户额外打进 font-signature 模块
const FONT_SIG_SCHEMA_REV = 1;

export const PREBAKE_SCHEMA_VERSION = "prebake-b1-meta-v2";
export const PREBAKE_MEMORY_LIMIT_BYTES = 16 * 1024 * 1024; // 运行期驻留估算硬顶 16MiB

// 引擎源码哈希覆盖文件：CLI/build-game/wx 构建用 Node crypto 对这些文件内容算 SHA-256 写入表头，
// 运行时通过 esbuild define 或 globalThis.__typoraPrebakeEngineHash / options.prebakeEngineHash 提供同值比对。
export const PREBAKE_ENGINE_FILES = Object.freeze([
  "src/layout/prebake-table.js",
  "src/layout/text-batch.js",
  "src/layout/text-registry.js",
  "src/page/css.js",
  "src/text/font-signature.js",
  "src/layout/rust-backend.js",
  "src/page/boot.js",
]);

// v2 行格式：[h1, h2, keyCount, lenSum, fontIdx, styleIdx]（小整数索引指向外置 fontKeys/styleKeys）
export const PREBAKE_ROW_WIDTH = 6;

export function keyPartOf(value) {
  const text = String(value);
  return text.length + ":" + text;
}

export function fontStylePrefixOf(fontKey, styleKey) {
  return keyPartOf(fontKey) + keyPartOf(styleKey);
}

export function isPrebakeEnabled() {
  try {
    return globalThis.__typoraEnablePrebakeTable === true && globalThis.__typoraDisablePrebakeTable !== true;
  } catch {
    return false;
  }
}

export function fontSigVersionToken() {
  const v2Disabled = globalThis.__typoraDisableFontSignatureV2 === true ? 1 : 0;
  const usedFamilyDisabled = globalThis.__typoraDisableUsedFontFamily === true ? 1 : 0;
  return FONT_SIG_SCHEMA_REV + ":" + v2Disabled + ":" + usedFamilyDisabled;
}

export function baselineOffFlag() {
  return globalThis.__typoraDisableFlexBaselineAlign === true;
}

export function computeRulesDigest(rules) {
  const list = Array.isArray(rules) ? rules : [];
  const parts = new Array(list.length);
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i] || {};
    parts[i] = String(r.selector || "") + "\u0001" + String(r.specificity || 0) + "\u0001"
      + (r.important ? "1" : "0") + "\u0001" + styleCompactKeyOf(r.style || {})
      + "\u0001" + (r.media ? JSON.stringify(r.media) : "")
      + "\u0001" + (r.vars ? JSON.stringify(r.vars) : "")
      + "\u0001" + (r.container ? JSON.stringify(r.container) : "");
  }
  parts.sort();
  let h1 = 0x811c9dc5 >>> 0, h2 = 0x9e3779b9 >>> 0;
  for (let i = 0; i < parts.length; i += 1) {
    const s = parts[i];
    for (let j = 0; j < s.length; j += 1) {
      const c = s.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + j), 0x85ebca6b) >>> 0;
    }
    h1 = Math.imul(h1 ^ 0x7c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ 0x5a, 0x85ebca6b) >>> 0;
  }
  return parts.length.toString(16) + "-" + h1.toString(16) + h2.toString(16);
}

const HASH_OUT = { h1: 0, h2: 0, keyCount: 0, lenSum: 0 };
export function hashStyle64Into(style, out = HASH_OUT) {
  const obj = style && typeof style === "object" ? style : {};
  let s1 = 0, x1 = 0, s2 = 0, x2 = 0, count = 0, lenSum = 0;
  for (const key in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
    const v = obj[key];
    if (v === undefined) continue;
    count += 1;
    let kh = 0x811c9dc5 >>> 0;
    for (let i = 0; i < key.length; i += 1) kh = Math.imul(kh ^ key.charCodeAt(i), 0x01000193) >>> 0;
    let vh = 0x9e3779b9 >>> 0;
    let len = key.length;
    if (typeof v === "string") {
      for (let i = 0; i < v.length; i += 1) vh = Math.imul(vh ^ (v.charCodeAt(i) ^ 0x5a), 0x01000193) >>> 0;
      len += v.length;
    } else {
      const s = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);
      const tag = typeof v === "number" ? 0x6e : (typeof v === "boolean" ? 0x62 : 0x6f);
      vh = Math.imul(vh ^ tag, 0x01000193) >>> 0;
      for (let i = 0; i < s.length; i += 1) vh = Math.imul(vh ^ s.charCodeAt(i), 0x01000193) >>> 0;
      len += s.length + 1;
    }
    lenSum += len;
    const p = ((Math.imul(kh ^ 0x27d4eb2d, 0x01000193) >>> 0) ^ vh) >>> 0;
    s1 = (s1 + p) >>> 0;
    x1 = (x1 ^ Math.imul(p ^ (p >>> 15), 0x85ebca6b)) >>> 0;
    const p2 = Math.imul(p + 0x165667b1, 0x9e3779b1) >>> 0;
    s2 = (s2 + p2) >>> 0;
    x2 = (x2 ^ Math.imul(p2, 0xc2b2ae35)) >>> 0;
  }
  let extra = 0;
  const uff = obj.usedFontFamily;
  if (typeof uff === "string") {
    for (let i = 0; i < uff.length; i += 1) extra = Math.imul(extra ^ uff.charCodeAt(i), 0x01000193) >>> 0;
  }
  out.h1 = (s1 ^ x1) >>> 0;
  out.h2 = (s2 ^ x2 ^ extra) >>> 0;
  out.keyCount = count;
  out.lenSum = lenSum >>> 0;
  return out;
}

export function hashStyle64(style) {
  return { ...hashStyle64Into(style, { h1: 0, h2: 0, keyCount: 0, lenSum: 0 }) };
}

export function fontCtxValues(ctx) {
  const c = ctx && typeof ctx === "object" ? ctx : {};
  return {
    parentFontPx: Number.isFinite(Number(c.parentFontPx)) ? Number(c.parentFontPx) : 0,
    rootFontPx: Number.isFinite(Number(c.rootFontPx)) ? Number(c.rootFontPx) : 16,
  };
}

export function validatePrebakeHeader(table, ctx = {}) {
  if (!table || typeof table !== "object") return { ok: false, reason: "malformed" };
  const h = table.header;
  if (!h || typeof h !== "object" || !Array.isArray(table.entries)) return { ok: false, reason: "malformed" };
  // v2 直接按 schemaVersion 拒旧版（v1 表即使含 entries 也在此被拒，不做 v1 兼容层）
  if (h.schemaVersion !== PREBAKE_SCHEMA_VERSION) return { ok: false, reason: "schemaVersion" };
  if (!Array.isArray(table.fontKeys) || !Array.isArray(table.styleKeys)) return { ok: false, reason: "malformed" };
  if (!ctx.engineHash || h.engineHash !== ctx.engineHash) return { ok: false, reason: "engineHash" };
  if (!ctx.rulesDigest || h.rulesDigest !== ctx.rulesDigest) return { ok: false, reason: "rulesDigest" };
  if (typeof h.baselineOff !== "boolean" || h.baselineOff !== ctx.baselineOff) return { ok: false, reason: "baselineOff" };
  if (!h.fontSig || h.fontSig !== ctx.fontSig) return { ok: false, reason: "fontSig" };
  if (!Number.isFinite(Number(h.metricsRev)) || Number(h.metricsRev) !== Number(ctx.metricsRev)) return { ok: false, reason: "metricsRev" };
  const p = h.partition;
  if (!p || p.viewportBits !== ctx.viewportBits
    || Number(p.parentFontPx) !== Number(ctx.parentFontPx)
    || Number(p.rootFontPx) !== Number(ctx.rootFontPx)) return { ok: false, reason: "partition" };
  return { ok: true, reason: null };
}

// 单源解码一行 v2 数据：加载建索引时拼一次 fontStylePrefix 存入内存 entry，运行期查表零拼串。
export function decodePrebakeRow(table, row) {
  if (!Array.isArray(row) || row.length !== PREBAKE_ROW_WIDTH) return null;
  for (let i = 0; i < PREBAKE_ROW_WIDTH; i += 1) if (!Number.isInteger(row[i]) || row[i] < 0) return null;
  const fontKeys = table.fontKeys;
  const styleKeys = table.styleKeys;
  if (row[4] >= fontKeys.length || row[5] >= styleKeys.length) return null;
  const fontKey = fontKeys[row[4]];
  const styleKey = styleKeys[row[5]];
  if (typeof fontKey !== "string" || !fontKey || typeof styleKey !== "string" || !styleKey) return null;
  return {
    h1: row[0] >>> 0,
    h2: row[1] >>> 0,
    keyCount: row[2],
    lenSum: row[3] >>> 0,
    fontKey,
    styleKey,
    fontStylePrefix: fontStylePrefixOf(fontKey, styleKey),
  };
}

function estimateTableBytes(table) {
  try { return JSON.stringify(table).length; } catch { return 0; }
}

export function buildPrebakeIndex(table, ctx) {
  const check = validatePrebakeHeader(table, ctx);
  if (!check.ok) return { index: null, reason: check.reason, bytes: estimateTableBytes(table), entriesLoaded: 0 };
  const rawBytes = estimateTableBytes(table);
  if (rawBytes > PREBAKE_MEMORY_LIMIT_BYTES) return { index: null, reason: "memory-budget", bytes: rawBytes, entriesLoaded: 0 };
  const map = new Map();
  const badPairs = new Set();
  const seenRows = new Set();
  let droppedInconsistent = 0;
  for (const row of table.entries) {
    const e = decodePrebakeRow(table, row);
    if (!e) { droppedInconsistent += 1; continue; }
    const rowId = row[4] + ":" + row[5];
    if (seenRows.has(rowId)) continue;
    seenRows.add(rowId);
    const pairKey = e.h1 + ":" + e.h2;
    let bucket = map.get(e.h1);
    if (bucket && badPairs.has(pairKey)) continue;
    if (bucket) {
      let clash = false;
      for (const prev of bucket) {
        if (prev.h2 === e.h2 && (prev.styleKey !== e.styleKey || prev.fontKey !== e.fontKey)) { clash = true; break; }
      }
      if (clash) {
        map.set(e.h1, bucket.filter((prev) => prev.h2 !== e.h2));
        badPairs.add(pairKey);
        continue;
      }
      if (bucket.some((prev) => prev.h2 === e.h2 && prev.keyCount === e.keyCount && prev.lenSum === e.lenSum)) continue;
      bucket.push(e);
    } else {
      map.set(e.h1, [e]);
    }
  }
  let entriesLoaded = 0;
  for (const list of map.values()) entriesLoaded += list.length;
  return {
    index: map,
    reason: null,
    bytes: rawBytes,
    entriesLoaded,
    droppedInconsistent,
    header: table.header,
    bound: {
      metricsRev: Number(table.header.metricsRev),
      baselineOff: table.header.baselineOff,
      v2Disabled: globalThis.__typoraDisableFontSignatureV2 === true,
      usedFamilyDisabled: globalThis.__typoraDisableUsedFontFamily === true,
      fontSigToken: table.header.fontSig,
      viewportBits: table.header.partition.viewportBits,
      parentFontPx: Number(table.header.partition.parentFontPx),
      rootFontPx: Number(table.header.partition.rootFontPx),
    },
  };
}

export function resolvePrebakeEngineHash(explicit) {
  if (typeof explicit === "string" && explicit) return explicit;
  try {
    if (typeof globalThis.__typoraPrebakeEngineHash === "string" && globalThis.__typoraPrebakeEngineHash) return globalThis.__typoraPrebakeEngineHash;
  } catch { /* ignore */ }
  try {
    if (typeof __TYPORA_PREBAKE_ENGINE_HASH__ !== "undefined" && __TYPORA_PREBAKE_ENGINE_HASH__) return String(__TYPORA_PREBAKE_ENGINE_HASH__);
  } catch { /* ignore */ }
  return "";
}

// ---- 模块级共享加载/索引缓存（B1b QA P2）：同页同 URL+表头预期键只 fetch/parse/建索引一次 ----
const SHARED_CACHE_LIMIT = 32;
const sharedFetchMap = new Map(); // shareKey -> Promise<outcome>
const sharedDirectIndexMap = new Map(); // shareKey -> builtIndex（同步注入 prebakeTable 对象共享索引）
const tableObjIds = new WeakMap();
let tableObjSeq = 0;

export function resetPrebakeSharedCache() {
  sharedFetchMap.clear();
  sharedDirectIndexMap.clear();
}

function cachePutBounded(map, key, value) {
  if (map.size >= SHARED_CACHE_LIMIT && !map.has(key)) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

function objectIdOf(obj) {
  let id = tableObjIds.get(obj);
  if (!id) { id = ++tableObjSeq; tableObjIds.set(obj, id); }
  return id;
}

// 网络类（可重试）reason 集合：http-missing（404/非 2xx/文件未就绪）与 fetch-error（网络异常/解压或 JSON 解析失败）。
// 其余（schemaVersion/engineHash/rulesDigest/baselineOff/fontSig/metricsRev/partition/memory-budget/malformed/empty-table）一律永久拒绝。
export const PREBAKE_RETRYABLE_REASONS = Object.freeze(["http-missing", "fetch-error"]);

// 控制器：供 createTextBatchScheduler 持有一个实例。off 时 lookup 零副作用、零 fetch、零统计变化。
// 状态机：idle → loading → ready | rejected(永久) | error(网络/分包未就绪，可重试)
// 可重试触发：① 后续 lookup 超过 retryCooldownMs 自动重试；② 开关 false→true 再开启立即重试；
//             ③ 显式读取 scheduler.prebakeReady 立即重试。永久 rejected 在本实例内绝不重试。
export function createPrebakeController(options = {}) {
  const getMetricsRev = typeof options.getMetricsRev === "function" ? options.getMetricsRev : () => 0;
  const getViewportBits = typeof options.getViewportBits === "function" ? options.getViewportBits : () => "";
  const retryCooldownMs = Number.isFinite(Number(options.prebakeRetryCooldownMs)) ? Math.max(0, Number(options.prebakeRetryCooldownMs)) : 300;
  const statsObj = { hits: 0, misses: 0, fallbacks: 0, lookups: 0 };
  let state = "idle"; // idle | loading | ready | rejected | error
  let reason = null;
  let versionMatch = false;
  let entriesLoaded = 0;
  let bytes = 0;
  let loadMs = 0;
  let retryCount = 0;
  let lastErrorAt = -Infinity;
  let lastEnabled = false;
  let loadedIndex = null;
  let bound = null;
  let loadPromise = null;
  let rulesDigestCache = null;
  const hScratch = { h1: 0, h2: 0, keyCount: 0, lenSum: 0 };

  function currentFontCtx() {
    if (typeof options.getFontCtx === "function") {
      try { return fontCtxValues(options.getFontCtx()); } catch { return fontCtxValues(null); }
    }
    return fontCtxValues(options.fontCtx || globalThis.__typoraPrebakeFontCtx);
  }

  function buildRuntimeCtx() {
    if (!rulesDigestCache) {
      rulesDigestCache = typeof options.prebakeRulesDigest === "string" && options.prebakeRulesDigest
        ? options.prebakeRulesDigest
        : computeRulesDigest(options.rules);
    }
    const fc = currentFontCtx();
    return {
      engineHash: resolvePrebakeEngineHash(options.prebakeEngineHash),
      rulesDigest: rulesDigestCache,
      baselineOff: baselineOffFlag(),
      fontSig: fontSigVersionToken(),
      metricsRev: Number(getMetricsRev()) || 0,
      viewportBits: String(getViewportBits() || ""),
      parentFontPx: fc.parentFontPx,
      rootFontPx: fc.rootFontPx,
    };
  }

  function ctxKeyOf(url, ctx) {
    return [
      url, ctx.engineHash, ctx.rulesDigest, String(ctx.baselineOff), ctx.fontSig,
      String(ctx.metricsRev), ctx.viewportBits, String(ctx.parentFontPx), String(ctx.rootFontPx),
    ].join("\u0001");
  }

  function applyBuilt(built, elapsedMs) {
    loadMs = elapsedMs;
    bytes = built.bytes || 0;
    if (!built.index || built.entriesLoaded === 0) {
      state = "rejected";
      reason = built.reason || "empty-table";
      versionMatch = false;
      loadedIndex = null;
      bound = null;
      entriesLoaded = 0;
    } else {
      state = "ready";
      reason = null;
      versionMatch = true;
      loadedIndex = built.index;
      bound = built.bound;
      entriesLoaded = built.entriesLoaded;
    }
  }

  function applyNetworkError(reasonCode, elapsedMs) {
    state = "error";
    reason = reasonCode || "fetch-error";
    versionMatch = false;
    loadMs = elapsedMs;
    loadedIndex = null;
    bound = null;
    entriesLoaded = 0;
    lastErrorAt = performance.now();
  }

  function ensureStarted(isRetry = false) {
    if (state === "loading") return;
    if (state === "rejected") return; // 永久拒绝绝不重试
    if (isRetry) retryCount += 1;
    const t0 = performance.now();
    const directTable = options.prebakeTable && typeof options.prebakeTable === "object" ? options.prebakeTable : null;
    if (directTable) {
      const key = "obj:" + objectIdOf(directTable) + "\u0001" + ctxKeyOf("obj", buildRuntimeCtx());
      let built = sharedDirectIndexMap.get(key);
      if (!built) {
        built = buildPrebakeIndex(directTable, buildRuntimeCtx());
        cachePutBounded(sharedDirectIndexMap, key, built);
      }
      applyBuilt(built, performance.now() - t0);
      loadPromise = Promise.resolve(state === "ready");
      return;
    }
    const url = options.prebakeUrl
      || (globalThis.__typoraPrebakeUrl ? globalThis.__typoraPrebakeUrl : "./prebake.json");
    const fetchImpl = options.prebakeFetchImpl
      || (typeof globalThis.__typoraPrebakeFetchImpl === "function" ? globalThis.__typoraPrebakeFetchImpl : null)
      || (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
    if (!url || typeof fetchImpl !== "function") {
      applyNetworkError("http-missing", 0);
      loadPromise = Promise.resolve(false);
      return;
    }
    const ctx = buildRuntimeCtx();
    const shareKey = "url:" + ctxKeyOf(String(url), ctx);
    let sharedPromise = sharedFetchMap.get(shareKey);
    if (!sharedPromise) {
      sharedPromise = Promise.resolve()
        .then(() => fetchImpl(url, { cache: "default" }))
        .then((res) => {
          if (!res || res.ok === false) return { network: true, reason: "http-missing" };
          if (typeof res.json === "function") {
            return Promise.resolve().then(() => res.json()).then((table) => ({ table }), () => ({ network: true, reason: "fetch-error" }));
          }
          try { return { table: JSON.parse(String(res)) }; } catch { return { network: true, reason: "fetch-error" }; }
        })
        .then((step) => {
          if (step.network) return { ok: false, network: true, reason: step.reason };
          if (!step.table || typeof step.table !== "object") return { ok: false, network: true, reason: "http-missing" };
          const built = buildPrebakeIndex(step.table, ctx);
          if (!built.index || built.entriesLoaded === 0) {
            return { ok: false, network: false, reason: built.reason || "empty-table", built };
          }
          return { ok: true, network: false, reason: null, built };
        })
        .catch(() => ({ ok: false, network: true, reason: "fetch-error" }));
      cachePutBounded(sharedFetchMap, shareKey, sharedPromise);
      // 网络类失败结果不留在共享缓存：任何后续重试都会重新发起 fetch（分包未就绪后重试可恢复）
      sharedPromise.then((out) => {
        if (out.network && sharedFetchMap.get(shareKey) === sharedPromise) sharedFetchMap.delete(shareKey);
      }).catch(() => {});
    }
    state = "loading";
    versionMatch = false;
    loadPromise = sharedPromise
      .then((out) => {
        if (out.network) applyNetworkError(out.reason, performance.now() - t0);
        else applyBuilt(out.built, performance.now() - t0);
        return state === "ready";
      })
      .catch(() => { applyNetworkError("fetch-error", performance.now() - t0); return false; });
  }

  function lookup(cssStyle, sig) {
    if (!isPrebakeEnabled()) { lastEnabled = false; return null; }
    try { globalThis.__typoraPrebakeStats = stats; } catch { /* ignore */ }
    if (state === "idle") ensureStarted(false);
    else if (state === "error") {
      const reEnabledEdge = !lastEnabled;
      const cooldownElapsed = (performance.now() - lastErrorAt) >= retryCooldownMs;
      if (reEnabledEdge || cooldownElapsed) ensureStarted(true);
    }
    lastEnabled = true;
    if (state !== "ready" || !loadedIndex || !bound) {
      statsObj.fallbacks += 1;
      return null;
    }
    statsObj.lookups += 1;
    if ((Number(getMetricsRev()) || 0) !== bound.metricsRev
      || baselineOffFlag() !== bound.baselineOff
      || (__typoraFlagV2Disabled() !== bound.v2Disabled)
      || (__typoraFlagUsedFamilyDisabled() !== bound.usedFamilyDisabled)) {
      state = "rejected";
      versionMatch = false;
      reason = "dynamic-header-mismatch";
      loadedIndex = null;
      statsObj.fallbacks += 1;
      return null;
    }
    const vpNow = String(getViewportBits() || "");
    const fcNow = currentFontCtx();
    if (vpNow !== bound.viewportBits || Math.abs(fcNow.rootFontPx - bound.rootFontPx) > 1e-6) {
      // 分区不匹配（viewportBits 或真实 rootFontPx 变化）：单分区表拒用回退（parentFontPx 由逐样式 hash+fontKey 覆盖）
      state = "rejected";
      versionMatch = false;
      reason = "partition-mismatch";
      loadedIndex = null;
      statsObj.fallbacks += 1;
      return null;
    }
    const h = hashStyle64Into(cssStyle, hScratch);
    const bucket = loadedIndex.get(h.h1);
    if (!bucket || bucket.length === 0) {
      statsObj.misses += 1;
      statsObj.fallbacks += 1;
      return null;
    }
    const fontKey = sig && sig.key != null ? String(sig.key) : "";
    for (let i = 0; i < bucket.length; i += 1) {
      const e = bucket[i];
      if (e.h2 === h.h2 && e.keyCount === h.keyCount && e.lenSum === h.lenSum && e.fontKey === fontKey) {
        statsObj.hits += 1;
        return e;
      }
    }
    statsObj.misses += 1;
    statsObj.fallbacks += 1;
    return null;
  }

  function stats() {
    const enabledNow = isPrebakeEnabled();
    if (!enabledNow) lastEnabled = false; // off 期零查表：在被观测/访问时记录关闭态，供开关重开边沿立即重试
    return {
      enabled: enabledNow,
      state,
      retryable: state === "error",
      retryCount,
      versionMatch,
      rejectReason: reason,
      metricsRev: bound ? bound.metricsRev : null,
      entriesLoaded,
      bytes,
      hits: statsObj.hits,
      misses: statsObj.misses,
      fallbacks: statsObj.fallbacks,
      lookups: statsObj.lookups,
      loadMs,
    };
  }

  return {
    lookup,
    stats,
    get readyPromise() {
      if (!isPrebakeEnabled()) lastEnabled = false;
      else {
        if (state === "idle") ensureStarted(false);
        else if (state === "error") ensureStarted(true); // 显式读取 prebakeReady 作为立即重试触发器
      }
      return loadPromise || Promise.resolve(false);
    },
  };
}

function __typoraFlagV2Disabled() { return globalThis.__typoraDisableFontSignatureV2 === true; }
function __typoraFlagUsedFamilyDisabled() { return globalThis.__typoraDisableUsedFontFamily === true; }
