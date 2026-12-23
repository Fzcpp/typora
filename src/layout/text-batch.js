/**
 * B18 Step2c C2：TextBatch 调度器。
 *
 * 每个 v2 observer kernel 发送 pass 建一个 batch；buildRequest 以 deferMeasures 模式
 * 收集文本量测请求与 entry 回填闭包，batch.finalize() 统一执行：
 *   phase0 去重 + TextRegistry.lookupPreload
 *   phase1 measure.beginMeasureBatch(requests) -> hits / misses
 *   phase2 measure.prefetchMeasureBatch(misses)（仅 miss 非空）
 *   phase3 measure.finalizeMeasureBatch(misses)（仅 miss 非空）
 *   phase4 回填 entry（严格按 buildRequest 同步路径字段公式）
 * 无文本请求 / 全 preload 命中时零 measure 调用。
 */
import { styleCompactKeyOf } from "./text-registry.js";
import { createPrebakeController, isPrebakeEnabled } from "./prebake-table.js";

const EMPTY_OPTIONS = Object.freeze({});

function keyPart(value) {
  const text = String(value);
  return text.length + ":" + text;
}

function normalizeOptions(options) {
  return options && typeof options === "object" ? { ...options } : EMPTY_OPTIONS;
}


export function createTextBatchScheduler(options = {}) {
  const measure = options.measure || null;
  const textRegistry = options.textRegistry || null;
  const prepareStyle = typeof options.prepareStyle === "function" ? options.prepareStyle : (style) => style || {};
  const getMetricsRev = typeof options.getMetricsRev === "function"
    ? options.getMetricsRev
    : () => (measure && typeof measure.getMetricsRev === "function" ? measure.getMetricsRev() : 0);
  const getViewportBits = typeof options.getViewportBits === "function"
    ? options.getViewportBits
    : () => (textRegistry && typeof textRegistry.getViewportBits === "function" ? textRegistry.getViewportBits() : "");

  const totals = {
    batches: 0,
    requests: 0,
    uniqueRequests: 0,
    preloadHits: 0,
    beginCalls: 0,
    beginHits: 0,
    misses: 0,
    prefetchCalls: 0,
    finalizeCalls: 0,
    errors: 0,
  };

  // Cross-batch meta cache: computed styles are immutable snapshots keyed by object
  // identity, so cssStyle/fontSignature/styleCompactKey can be reused across passes.
  const styleMetaCache = new WeakMap();
  // 内容寻址小 LRU（上限 512）：innerHTML 新建 rawStyle 对象导致 WeakMap 身份 miss 时，
  // 若 styleKey/metricsRev 完全相同仍复用 sig 与预拼 fontStylePrefix；键为纯内容串，
  // 不含 rawStyle 身份引用。回退开关 __typoraDisableTextBatchMetaCache=true 完全走上方原逻辑。
  const metaContentCache = new Map();
  const META_CONTENT_CACHE_LIMIT = 512;
  // B1 预烘表控制器（默认 off；仅 __typoraEnablePrebakeTable=true 且未设 __typoraDisablePrebakeTable 时查表/异步加载）
  const prebakeController = createPrebakeController({
    getMetricsRev,
    getViewportBits,
    rules: options.rules,
    prebakeUrl: options.prebakeUrl,
    prebakeFetchImpl: options.prebakeFetchImpl,
    prebakeTable: options.prebakeTable,
    prebakeEngineHash: options.prebakeEngineHash,
    prebakeRulesDigest: options.prebakeRulesDigest,
    getFontCtx: options.getPrebakeFontCtx,
    prebakeRetryCooldownMs: options.prebakeRetryCooldownMs,
  });

  function createBatch() {
    const prepFast = globalThis.__typoraDisableLayoutPrepFastpath !== true;
    const requests = [];
    const byKey = new Map();
    // P-ENTRY：批内 styleKey 双射整数 sid（仅作 byKey 查找短键；entry.key 保留原拼法以兼容外部断言）
    const styleKeyIds = new Map();
    let nextStyleId = 0;
    const applies = [];
    let finalized = false;
    let summary = null;

    function computeSig(cssStyle) {
      let sig = null;
      if (measure && typeof measure.fontSignatureOf === "function") {
        try { sig = measure.fontSignatureOf(cssStyle); } catch { sig = null; }
      }
      return sig;
    }

    function metaOf(rawStyle) {
      const rollback = globalThis.__typoraDisableTextBatchMetaCache === true;
      if (rawStyle && typeof rawStyle === "object") {
        const cached = styleMetaCache.get(rawStyle);
        if (cached) return cached;
      }
      const cssStyle = prepareStyle(rawStyle || {}) || {};
      const sig = computeSig(cssStyle);
      // B1 预烘表命中：省掉 styleCompactKeyOf 长串序列化与 fontStylePrefix 拼串；sig 实时算保证会话 id/metricsRev 精确
      if (isPrebakeEnabled()) {
        const prebakeEntry = prebakeController.lookup(cssStyle, sig);
        if (prebakeEntry) {
          const prebakedStyleKey = prebakeEntry.styleKey;
          const meta = rollback
            ? { cssStyle, styleKey: prebakedStyleKey, sig }
            : { cssStyle, styleKey: prebakedStyleKey, sig, fontStylePrefix: prebakeEntry.fontStylePrefix };
          if (rawStyle && typeof rawStyle === "object") styleMetaCache.set(rawStyle, meta);
          return meta;
        }
      }
      const styleKey = styleCompactKeyOf(cssStyle);
      if (rollback) {
        const meta = { cssStyle, styleKey, sig };
        if (rawStyle && typeof rawStyle === "object") styleMetaCache.set(rawStyle, meta);
        return meta;
      }
      // 键必须含 sig.key：fontSignatureOf 可能依赖 cssStyle 的非枚举字段（styleCompactKeyOf 只覆盖可枚举键）。
      const fontKey = sig && sig.key != null ? String(sig.key) : "";
      const metricsRev = Number(getMetricsRev()) || 0;
      const fmRevRaw = measure && typeof measure.getFontMetricsRev === "function" ? measure.getFontMetricsRev() : null;
      const fmRev = fmRevRaw == null ? "" : (Number(fmRevRaw) || 0);
      const contentKey = metricsRev + "|" + fmRev + "|" + keyPart(fontKey) + keyPart(styleKey);
      let meta = metaContentCache.get(contentKey);
      if (meta) {
        // 命中刷新 LRU 顺序
        metaContentCache.delete(contentKey);
        metaContentCache.set(contentKey, meta);
      } else {
        const fontStylePrefix = keyPart(fontKey) + keyPart(styleKey);
        meta = { cssStyle, styleKey, sig, fontStylePrefix };
        if (metaContentCache.size >= META_CONTENT_CACHE_LIMIT) {
          const oldest = metaContentCache.keys().next();
          if (!oldest.done) metaContentCache.delete(oldest.value);
        }
        metaContentCache.set(contentKey, meta);
      }
      if (rawStyle && typeof rawStyle === "object") styleMetaCache.set(rawStyle, meta);
      return meta;
    }

    function request(rawStyle, rawText, node, rawOptions, kind = "both") {
      if (finalized) throw new Error("[typora-text-batch] request after finalize");
      const meta = metaOf(rawStyle);
      const text = rawText == null ? "" : String(rawText);
      const opts = normalizeOptions(rawOptions);
      const fontKey = meta.sig && meta.sig.key != null ? String(meta.sig.key) : "";
      const sample = opts.sample != null ? String(opts.sample) : "";
      const styleProbe = opts.styleProbe === true ? "1" : "0";
      const lineHeight = opts.lineHeight != null ? String(opts.lineHeight) : "";
      const fontStylePrefix = globalThis.__typoraDisableTextBatchMetaCache === true
        ? (keyPart(fontKey) + keyPart(meta.styleKey))
        : (meta.fontStylePrefix || (keyPart(fontKey) + keyPart(meta.styleKey)));
      const dedupeKey = fontStylePrefix + keyPart(text) + keyPart(sample) + keyPart(styleProbe) + keyPart(lineHeight);
      let lookupKey = dedupeKey;
      if (prepFast) {
        let sid = styleKeyIds.get(meta.styleKey);
        if (sid === undefined) { sid = nextStyleId; nextStyleId += 1; styleKeyIds.set(meta.styleKey, sid); }
        lookupKey = 'i' + sid + ':' + keyPart(fontKey) + keyPart(text) + keyPart(sample) + keyPart(styleProbe) + keyPart(lineHeight);
      }
      let entry = byKey.get(lookupKey);
      const wantsMetrics = kind !== "advances";
      const wantsAdvances = kind !== "metrics";
      if (entry) {
        entry.needsMetrics = entry.needsMetrics || wantsMetrics;
        entry.needsAdvances = entry.needsAdvances || wantsAdvances;
        return entry;
      }
      entry = {
        requestId: requests.length + 1,
        key: dedupeKey,
        style: meta.cssStyle,
        text,
        node: node || null,
        options: opts,
        fontSig: meta.sig,
        needsMetrics: wantsMetrics,
        needsAdvances: wantsAdvances,
        preload: null,
        result: null,
      };
      // phase0：预载索引查询（仅 hostless；boot 运行期 UINode host 为空）。
      if (textRegistry && typeof textRegistry.lookupPreload === "function" && !(node && node.host)) {
        try {
          const metricsRev = Number(getMetricsRev()) || 0;
          const viewportBits = typeof getViewportBits === "function" ? getViewportBits() : "";
          entry.preload = textRegistry.lookupPreload({
            fontKey,
            styleCompactKey: meta.styleKey,
            text,
            variant: meta.sig ? meta.sig.variant : undefined,
            viewportBits,
            metricsRev,
            options: opts,
          });
        } catch { entry.preload = null; }
      }
      byKey.set(lookupKey, entry);
      requests.push(entry);
      return entry;
    }

    function addApply(fn) {
      if (finalized) throw new Error("[typora-text-batch] addApply after finalize");
      if (typeof fn === "function") applies.push(fn);
    }

    function finalize() {
      if (finalized) return summary;
      finalized = true;
      const nonPreload = [];
      let preloadHits = 0;
      for (const entry of requests) {
        const hit = entry.preload;
        const preloadUsable = hit && hit.metrics && typeof hit.metrics === "object"
          && (!entry.needsAdvances || Array.isArray(hit.advances));
        if (preloadUsable) {
          entry.result = {
            metrics: hit.metrics,
            advances: Array.isArray(hit.advances) ? hit.advances : null,
            fontSigId: Number(hit.fontSigId) || 0,
            metricsRev: Number(hit.metricsRev) || 0,
            source: "preload",
          };
          preloadHits += 1;
        } else {
          nonPreload.push(entry);
        }
      }
      const result = {
        requests: requests.length,
        uniqueRequests: requests.length,
        preloadHits,
        beginCalls: 0,
        beginHits: 0,
        misses: 0,
        prefetchCalls: 0,
        finalizeCalls: 0,
        source: "text-batch",
      };
      if (nonPreload.length) {
        if (!measure || typeof measure.beginMeasureBatch !== "function") {
          throw new Error("[typora-text-batch] measure.beginMeasureBatch unavailable");
        }
        const measureRequests = nonPreload.map((entry) => {
          const request = {
            requestId: entry.requestId,
            style: entry.style,
            text: entry.text,
            node: entry.node,
            options: entry.options,
          };
          if (entry.fontSig) {
            Object.defineProperty(request, "fontSig", {
              value: entry.fontSig,
              enumerable: false,
              configurable: true,
            });
          }
          return request;
        });
        const phase1 = measure.beginMeasureBatch(measureRequests);
        result.beginCalls = 1;
        if (!phase1 || !Array.isArray(phase1.hits) || !Array.isArray(phase1.misses)) {
          throw new Error("[typora-text-batch] beginMeasureBatch returned malformed result");
        }
        const byId = new Map();
        for (const hit of phase1.hits) {
          if (!hit || hit.requestId == null) throw new Error("[typora-text-batch] malformed begin hit");
          byId.set(hit.requestId, {
            metrics: hit.metrics,
            advances: hit.advances,
            fontSigId: Number(hit.fontSigId) || 0,
            metricsRev: Number(hit.metricsRev) || 0,
            source: "measure-batch-hit",
          });
        }
        result.beginHits = phase1.hits.length;
        result.misses = phase1.misses.length;
        if (phase1.misses.length) {
          if (typeof measure.prefetchMeasureBatch === "function") {
            try { measure.prefetchMeasureBatch(phase1.misses); } catch (error) {
              totals.errors += 1;
              throw error;
            }
            result.prefetchCalls = 1;
          }
          if (typeof measure.finalizeMeasureBatch !== "function") {
            throw new Error("[typora-text-batch] measure.finalizeMeasureBatch unavailable");
          }
          const phase3 = measure.finalizeMeasureBatch(phase1.misses);
          result.finalizeCalls = 1;
          if (!Array.isArray(phase3)) throw new Error("[typora-text-batch] finalizeMeasureBatch returned malformed result");
          for (const item of phase3) {
            if (!item || item.requestId == null) throw new Error("[typora-text-batch] malformed finalize result");
            byId.set(item.requestId, {
              metrics: item.metrics,
              advances: item.advances,
              fontSigId: Number(item.fontSigId) || 0,
              metricsRev: Number(item.metricsRev) || 0,
              cold: item.cold === true,
              source: "measure-batch",
            });
          }
        }
        for (const entry of nonPreload) {
          const found = byId.get(entry.requestId);
          if (!found || !found.metrics || typeof found.metrics !== "object") {
            totals.errors += 1;
            throw new Error("[typora-text-batch] missing batch result for request " + entry.requestId);
          }
          entry.result = found;
        }
      }
      for (const entry of requests) {
        if (!entry.result) {
          totals.errors += 1;
          throw new Error("[typora-text-batch] unresolved text request " + entry.requestId);
        }
      }
      try {
        for (const fn of applies) fn();
      } catch (error) {
        totals.errors += 1;
        throw error;
      }
      applies.length = 0;
      summary = result;
      if (requests.length > 0) {
        totals.batches += 1;
        totals.requests += requests.length;
        totals.uniqueRequests += requests.length;
        totals.preloadHits += result.preloadHits;
        totals.beginCalls += result.beginCalls;
        totals.beginHits += result.beginHits;
        totals.misses += result.misses;
        totals.prefetchCalls += result.prefetchCalls;
        totals.finalizeCalls += result.finalizeCalls;

      }
      return result;
    }

    return {
      request,
      addApply,
      finalize,
      resolve: finalize,
      get finalized() { return finalized; },
      get summary() { return summary; },
    };
  }

  function stats() {
    return { ...totals };
  }
  function resetStats() {
    for (const key of Object.keys(totals)) totals[key] = 0;
    return { ...totals };
  }

  return {
    createBatch,
    stats,
    resetStats,
    prebakeStats: () => prebakeController.stats(),
    get prebakeReady() { return prebakeController.readyPromise; },
  };
}

export const createTextBatch = createTextBatchScheduler;
export default createTextBatchScheduler;
