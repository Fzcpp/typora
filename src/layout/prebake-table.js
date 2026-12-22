// B1（PREBAKE-1）：text-batch meta 的预烘只读加载器与查表索引。
// 纯 JS、零 Node 内置模块、零 DOM 专有接口（仅用 fetch / Map / JSON / Uint8Array），可被打进 runtime 与微信端复用。
// 只预烘 styleKey 与 fontStylePrefix 字符串（不存量测像素值、不存含会话 fontRegistry id 的 sig），
// sig 由调用方实时计算保证当前会话 fontSigId/metricsRev 精确；命中前复核 sig.key === 预烘 fontKey。
import { styleCompactKeyOf } from "./text-registry.js";

// 对应 src/text/font-signature.js 的 FONT_SIGNATURE_SCHEMA_REV（=1）；内联常量避免为 off 用户额外打进 font-signature 模块
const FONT_SIG_SCHEMA_REV = 1;

export const PREBAKE_SCHEMA_VERSION = "prebake-b1-meta-v1";
export const PREBAKE_MEMORY_LIMIT_BYTES = 16 * 1024 * 1024; // 运行期驻留估算硬顶 16MiB

// 引擎源码哈希覆盖文件：CLI/build-game 用 Node crypto 对这些文件内容算 SHA-256 写入表头，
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

// ACTIVE_RULES / compiled.rules 摘要：纯函数、顺序无关（排序规范条目后双 FNV-1a 流式哈希），
// 只在表加载校验时算一次（不在每次 metaOf 查表时调用）；规则内容原地改也会反映到结果。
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

// 顺序无关 64 位双哈希（两组独立乘子 sum/xor 混合）+ 轻复核三元组 (keyCount, lenSum)。
// 流式扫 cssStyle 自有可枚举非 undefined 字段，不排序、不拼长字符串、不调用 styleCompactKeyOf。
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
  // usedFontFamily 影响 fontSignatureOf 的 family（即使非枚举）也混入 h2 侧防漏维
  let extra = 0;
  const uff = obj.usedFontFamily;
  if (typeof uff === "string") {
    for (let i = 0; i < uff.length; i += 1) extra = Math.imul(extra ^ uff.charCodeAt(i), 0x01000193) >>> 0;
  }
  out.h1 = (s1 ^ x1) >>> 0;
  out.h2 = ((s2 ^ x2 ^ extra) >>> 0);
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

// 表头 7 维校验（任一不匹配整表拒绝，绝不部分混用）。ctx 字段：
// engineHash, rulesDigest, baselineOff, fontSig, metricsRev, viewportBits, parentFontPx, rootFontPx
export function validatePrebakeHeader(table, ctx = {}) {
  if (!table || typeof table !== "object") return { ok: false, reason: "malformed" };
  const h = table.header;
  if (!h || typeof h !== "object" || !Array.isArray(table.entries)) return { ok: false, reason: "malformed" };
  if (h.schemaVersion !== PREBAKE_SCHEMA_VERSION) return { ok: false, reason: "schemaVersion" };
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

function estimateTableBytes(table) {
  try { return JSON.stringify(table).length; } catch { return 0; }
}

// 从校验通过的 table 构建运行期只读索引：Map<h1:int, entries[]>。
// 加载期一次性自校 fontStylePrefix 公式并剔除同 (h1,h2) 多值歧义桶，保证运行时命中唯一且无需重拼 prefix。
export function buildPrebakeIndex(table, ctx) {
  const check = validatePrebakeHeader(table, ctx);
  if (!check.ok) return { index: null, reason: check.reason, bytes: estimateTableBytes(table), entriesLoaded: 0 };
  const rawBytes = estimateTableBytes(table);
  if (rawBytes > PREBAKE_MEMORY_LIMIT_BYTES) return { index: null, reason: "memory-budget", bytes: rawBytes, entriesLoaded: 0 };
  const map = new Map();
  const badPairs = new Set();
  let droppedInconsistent = 0;
  for (const e of table.entries) {
    if (!e || typeof e.styleKey !== "string" || typeof e.fontKey !== "string" || typeof e.fontStylePrefix !== "string") {
      droppedInconsistent += 1; continue;
    }
    if (e.fontStylePrefix !== fontStylePrefixOf(e.fontKey, e.styleKey)) { droppedInconsistent += 1; continue; }
    if (!Number.isInteger(e.h1) || !Number.isInteger(e.h2)) { droppedInconsistent += 1; continue; }
    const pairKey = e.h1 + ":" + e.h2;
    let bucket = map.get(e.h1);
    if (bucket && badPairs.has(pairKey)) continue;
    if (bucket) {
      let clash = false;
      for (const prev of bucket) {
        if (prev.h2 === e.h2 && (prev.styleKey !== e.styleKey || prev.fontKey !== e.fontKey)) { clash = true; break; }
      }
      if (clash) {
        // 剔除整个同 (h1,h2) 歧义组（只保留不歧义桶，宁可 miss 回退绝不错命中）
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
    // esbuild define 注入；未打包 Node/测试环境下 typeof 未声明标识符安全返回 'undefined'
    if (typeof __TYPORA_PREBAKE_ENGINE_HASH__ !== "undefined" && __TYPORA_PREBAKE_ENGINE_HASH__) return String(__TYPORA_PREBAKE_ENGINE_HASH__);
  } catch { /* ignore */ }
  return "";
}

// 控制器：供 createTextBatchScheduler 持有一个实例。off 时 lookup 零副作用、零 fetch、零统计变化。
export function createPrebakeController(options = {}) {
  const getMetricsRev = typeof options.getMetricsRev === "function" ? options.getMetricsRev : () => 0;
  const getViewportBits = typeof options.getViewportBits === "function" ? options.getViewportBits : () => "";
  const statsObj = { hits: 0, misses: 0, fallbacks: 0, lookups: 0 };
  let state = "idle"; // idle | loading | ready | rejected
  let reason = null;
  let versionMatch = false;
  let entriesLoaded = 0;
  let bytes = 0;
  let loadMs = 0;
  let loadedIndex = null; // Map 或 buildPrebakeIndex 返回值中的 index
  let bound = null;
  let initStarted = false;
  let loadPromise = null;
  const hScratch = { h1: 0, h2: 0, keyCount: 0, lenSum: 0 };

  function buildRuntimeCtx() {
    const fc = typeof options.getFontCtx === "function" ? fontCtxValues(options.getFontCtx()) : fontCtxValues(options.fontCtx || globalThis.__typoraPrebakeFontCtx);
    return {
      engineHash: resolvePrebakeEngineHash(options.prebakeEngineHash),
      rulesDigest: typeof options.prebakeRulesDigest === "string" && options.prebakeRulesDigest
        ? options.prebakeRulesDigest
        : computeRulesDigest(options.rules),
      baselineOff: baselineOffFlag(),
      fontSig: fontSigVersionToken(),
      metricsRev: Number(getMetricsRev()) || 0,
      viewportBits: String(getViewportBits() || ""),
      parentFontPx: fc.parentFontPx,
      rootFontPx: fc.rootFontPx,
    };
  }

  function acceptTable(table, elapsedMs) {
    const built = buildPrebakeIndex(table, buildRuntimeCtx());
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

  function ensureStarted() {
    if (initStarted) return;
    initStarted = true;
    const t0 = performance.now();
    if (options.prebakeTable && typeof options.prebakeTable === "object") {
      acceptTable(options.prebakeTable, 0);
      loadPromise = Promise.resolve(state === "ready");
      return;
    }
    const url = options.prebakeUrl
      || (globalThis.__typoraPrebakeUrl ? globalThis.__typoraPrebakeUrl : "./prebake.json");
    const fetchImpl = options.prebakeFetchImpl
      || (typeof globalThis.__typoraPrebakeFetchImpl === "function" ? globalThis.__typoraPrebakeFetchImpl : null)
      || (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
    if (!url || typeof fetchImpl !== "function") {
      state = "rejected";
      reason = "fetch-unavailable";
      loadPromise = Promise.resolve(false);
      return;
    }
    state = "loading";
    // 纯异步 fetch（绝不使用同步 XHR），Promise 永不 reject（所有异常捕获后静默回退）
    loadPromise = Promise.resolve()
      .then(() => fetchImpl(url, { cache: "default" }))
      .then((res) => {
        if (!res || res.ok === false) return null;
        return typeof res.json === "function" ? res.json() : JSON.parse(String(res));
      })
      .then((table) => {
        if (!table) {
          state = "rejected"; reason = "http-missing"; versionMatch = false; loadMs = performance.now() - t0;
          return false;
        }
        acceptTable(table, performance.now() - t0);
        return state === "ready";
      })
      .catch(() => {
        state = "rejected"; reason = "fetch-error"; versionMatch = false; loadMs = performance.now() - t0;
        return false;
      });
  }

  function lookup(cssStyle, sig) {
    // 硬纪律：开关关闭时零查表活动（不读 stats 增量、不启动加载、不碰缓存）
    if (!isPrebakeEnabled()) return null;
    try { globalThis.__typoraPrebakeStats = stats; } catch { /* ignore */ }
    if (state === "idle") ensureStarted();
    if (state !== "ready" || !loadedIndex || !bound) {
      statsObj.fallbacks += 1;
      return null;
    }
    statsObj.lookups += 1;
    // 动态表头绑定字段实时核对：metricsRev/fontSig 版本/baselineOff/viewportBits/分区任一变化整表拒用回退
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
    if (vpNow !== bound.viewportBits) {
      // 分区不匹配：当前分区不共用旧表（拒绝整张单分区表并回退）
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
        return e; // 直接返回条目（零分配）
      }
    }
    statsObj.misses += 1;
    statsObj.fallbacks += 1;
    return null;
  }

  function stats() {
    return {
      enabled: isPrebakeEnabled(),
      state,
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
      if (!initStarted && isPrebakeEnabled()) ensureStarted();
      return loadPromise || Promise.resolve(false);
    },
  };
}

function __typoraFlagV2Disabled() { return globalThis.__typoraDisableFontSignatureV2 === true; }
function __typoraFlagUsedFamilyDisabled() { return globalThis.__typoraDisableUsedFontFamily === true; }
