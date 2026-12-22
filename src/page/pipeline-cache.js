/**
 * Phase 1 子树级全管线内容寻址缓存（CPU 侧不可变相对模板/布局盒/collect 计划）。
 *
 * 设计契约（Chief Phase 1 恢复单 + perf 方案第 9 节）：
 * - 实验期默认 off：仅当 __typoraEnablePipelineReuse === true 且 __typoraDisablePipelineReuse !== true 时启用。
 *   所有读写、NodeId 对账、统计增量都只在 pipelineReuseEnabled() === true 时发生；off 臂 stores/hits/misses 恒 0。
 * - 共享同一底层状态：compat 与运行时若各自内联一份本模块，通过 globalThis.__typoraPipelineState 共享
 *   cacheState（schema 不同则不共用旧结构），因此 __typoraPipelineCache.stats() 看到的是全局合并统计。
 * - 预算硬顶（CPU 字节，GPU runCache 纹理字节绝不计入）：
 *   prep <= 512 条 / 8MiB，layout <= 128 条 / 16MiB，collect（含 L3/L4 CPU 计划）<= 64 条 / 24MiB，
 *   总 CPU bytes = 各层 bytes 之和 <= 48MiB（8+16+24 恰等于 48MiB，另设全局 LRU 兜底）。
 * - 字节估算口径：不可变模板 canonical 串（UTF-16，2 × canonical.length）+ 容器/对象固定摊销 256B，
 *   若调用方另给 bytesHint（例如 collect plan JSON 字节估算）取较大者；绝不按 0 入账。
 *   淘汰按 lastUsed LRU 同步扣减 bytes/entries，并重新核算 totalBytes 闭合。
 * - 键与命中复核：键为 pipelineHash(digest/contextKey) 索引，命中必须再做完整 canonical/contextKey 串 ===
 *   及条目 canonical 字节自复核（pipelineCanonical(value) === record.canonical），任一不过即按 miss/reject 走原路径。
 */
import { viewportDprOf } from '../layout/text-registry.js';

const PIPELINE_SCHEMA = 'pipeline-reuse-v2';
export const PIPELINE_SCHEMA_VERSION = PIPELINE_SCHEMA;

export const PIPELINE_LIMITS = Object.freeze({
  prep: Object.freeze({ entries: 512, bytes: 8388608 }),
  layout: Object.freeze({ entries: 128, bytes: 16777216 }),
  collect: Object.freeze({ entries: 64, bytes: 25165824 }),
  totalBytes: 50331648,
});

function createLayerStats() {
  return { hits: 0, misses: 0, stores: 0, evictions: 0, entries: 0, bytes: 0, rejects: 0 };
}

function createExtraStats() {
  return {
    styleSigReused: 0,
    nodeIdReused: 0,
    nodeIdRejected: 0,
    layoutApplied: 0,
    collectItemsReused: 0,
    canonicalByteVerifyChecks: 0,
    canonicalByteVerifyRejects: 0,
    hashCollisions: 0,
    epochAborts: 0,
    generationAborts: 0,
    commitRejects: 0,
  };
}

function createCacheState() {
  return {
    schema: PIPELINE_SCHEMA,
    tick: 0,
    generation: 0,
    layers: {
      prep: new Map(),
      layout: new Map(),
      collect: new Map(),
    },
    stats: {
      layers: {
        prep: createLayerStats(),
        layout: createLayerStats(),
        collect: createLayerStats(),
      },
      extra: createExtraStats(),
      totalBytes: 0,
      totalEntries: 0,
    },
    rejectReasons: Object.create(null),
  };
}

// 跨 bundle 共享同一 state：避免 compat 内副本与页面 window.__typoraPipelineCache 统计脱节。
const cacheState = (() => {
  try {
    const existing = globalThis.__typoraPipelineState;
    if (existing && existing.schema === PIPELINE_SCHEMA && existing.layers && existing.stats
      && existing.stats.layers && existing.stats.extra && existing.rejectReasons) {
      return existing;
    }
  } catch { /* ignore */ }
  const created = createCacheState();
  try { globalThis.__typoraPipelineState = created; } catch { /* ignore */ }
  return created;
})();

/** 有效启用判定（实验期默认 off，Disable 优先级高于 Enable）。 */
export function pipelineReuseEnabled() {
  try {
    return globalThis.__typoraEnablePipelineReuse === true
      && globalThis.__typoraDisablePipelineReuse !== true;
  } catch {
    return false;
  }
}

/** 兼容保留：与 pipelineReuseEnabled 严格互反（不再是默认 true）。 */
export function pipelineReuseDisabled() {
  return !pipelineReuseEnabled();
}

/** 字体就绪真实状态：document.fonts.status 存在且非 'loaded' 时视为未就绪。 */
export function pipelineFontsReady() {
  if (globalThis.__typoraPipelineFontsReady === false) return false;
  if (globalThis.__typoraPipelineFontsReady === true) return true;
  try {
    const doc = globalThis.document;
    const fonts = doc && doc.fonts;
    if (fonts && typeof fonts.status === 'string' && fonts.status !== '' && fonts.status !== 'loaded') {
      return false;
    }
  } catch { /* non-browser or restricted global; fall through */ }
  return true;
}

/** 字体代次/版本（若环境提供全局字体代次；常规代次由 metricsRev 覆盖，此处补可得的全局代次）。 */
export function pipelineFontsGeneration() {
  const raw = globalThis.__typoraFontGeneration != null ? globalThis.__typoraFontGeneration : globalThis.__typoraFontsGeneration;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * 统一 DPR 源：与 P0① text-registry.viewportDprOf 同语义。
 * 主链路优先传已归一 viewport（含 viewport.dpr），不再优先读私有 __typoraPipelineDpr。
 */
export function pipelineDpr(viewport) {
  return viewportDprOf(viewport || null);
}

const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);
export function pipelineFloatBits(value) {
  const n = Number(value);
  _f32[0] = Number.isFinite(n) ? n : 0;
  return _u32[0];
}

export function pipelineNumbersKey(values) {
  const out = [];
  for (const value of values || []) out.push(String(pipelineFloatBits(value)));
  return out.join(',');
}

function canonicalInternal(value, seen) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    if (!Number.isFinite(value)) return 'num:NaN';
    if (Object.is(value, -0)) return 'num:-0';
    return 'num:' + String(value);
  }
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'undefined') return 'undefined';
  if (type === 'bigint') return 'bigint:' + String(value);
  if (type === 'function' || type === 'symbol') return 'skip';
  if (Array.isArray(value)) {
    if (seen.has(value)) return 'cycle';
    seen.add(value);
    const parts = [];
    for (const item of value) parts.push(canonicalInternal(item, seen));
    seen.delete(value);
    return '[' + parts.join(',') + ']';
  }
  if (type === 'object') {
    if (seen.has(value)) return 'cycle';
    seen.add(value);
    let keys;
    try { keys = Object.keys(value).sort(); } catch { keys = []; }
    const parts = [];
    for (const key of keys) {
      let child;
      try { child = value[key]; } catch { continue; }
      if (child === undefined || typeof child === 'function' || typeof child === 'symbol') continue;
      const encoded = canonicalInternal(child, seen);
      if (encoded === 'skip') continue;
      parts.push(JSON.stringify(key) + ':' + encoded);
    }
    seen.delete(value);
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(String(value));
}

export function pipelineCanonical(value) {
  return canonicalInternal(value, new Set());
}

export function pipelineContextKey(fields) {
  return PIPELINE_SCHEMA + '|ctx|' + pipelineCanonical(fields || {});
}

// 2×32-bit FNV-1a 仅作索引哈希；命中时必须对完整 canonical/contextKey 串做 === 复核。
export function pipelineHash(text) {
  const str = String(text == null ? '' : text);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    h1 ^= code; h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code; h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function pipelineLayerKey(layer, digest, contextKey, nodeKey, parentKey, orderIndex) {
  return PIPELINE_SCHEMA + '\u0000' + String(layer) + '\u0000' + pipelineHash(digest)
    + '\u0000' + pipelineHash(contextKey)
    + '\u0000' + pipelineHash(nodeKey == null ? '' : nodeKey)
    + '\u0000' + pipelineHash(parentKey == null ? '' : parentKey)
    + '\u0000' + String(orderIndex == null ? '' : orderIndex);
}

function styleSnapshotOf(node, styleOf) {
  try {
    if (typeof styleOf === 'function') return styleOf(node);
    return node ? node.style : null;
  } catch { return null; }
}

export function pipelineNodeSelfDigest(node, styleOf, firstLineOf) {
  if (!node) return '';
  if (node.nodeType === 3) {
    const text = node._text != null ? node._text : (node.nodeValue != null ? node.nodeValue : (node.textContent != null ? node.textContent : ''));
    return 'T' + JSON.stringify(String(text));
  }
  const parts = [];
  parts.push('E');
  parts.push(String(node.tagName || node.tag || '').toLowerCase());
  parts.push(String(node.pseudo || ''));
  parts.push(JSON.stringify(String(node.id || '')));
  let className = '';
  try { className = String(node.className == null ? '' : node.className); } catch { className = ''; }
  parts.push(JSON.stringify(className));
  const attrs = node.attrs;
  if (attrs && typeof attrs === 'object') {
    const keys = Object.keys(attrs).sort();
    const attrParts = [];
    for (const key of keys) {
      const value = attrs[key];
      if (value === undefined || typeof value === 'function' || typeof value === 'symbol') continue;
      attrParts.push(key + '=' + String(value));
    }
    parts.push(attrParts.join('\u0002'));
  } else {
    parts.push('');
  }
  parts.push(node.hidden === true ? '1' : '0');
  let ownText = node._text != null ? String(node._text) : '';
  const directKids = node._children || node.children || [];
  for (const kid of directKids) {
    if (kid && kid.nodeType === 3) ownText += String(kid._text != null ? kid._text : (kid.textContent != null ? kid.textContent : ''));
  }
  parts.push(JSON.stringify(ownText));
  if (node.intrinsicSize && typeof node.intrinsicSize === 'object') {
    parts.push(Number(node.intrinsicSize.width) + 'x' + Number(node.intrinsicSize.height));
  } else {
    parts.push('');
  }
  parts.push(node.colSpan == null ? '' : String(node.colSpan));
  parts.push(node.rowSpan == null ? '' : String(node.rowSpan));
  if (node.data && typeof node.data === 'object') {
    const data = {};
    for (const key of Object.keys(node.data).sort()) {
      const value = node.data[key];
      if (value == null || typeof value !== 'object' && typeof value !== 'function' && typeof value !== 'symbol') data[key] = value;
    }
    parts.push(pipelineCanonical(data));
  } else {
    parts.push('');
  }
  const style = styleSnapshotOf(node, styleOf);
  parts.push(style && typeof style === 'object' ? pipelineCanonical(style) : '');
  let firstStyle = null;
  try {
    if (typeof firstLineOf === 'function') firstStyle = firstLineOf(node) || null;
    else if (node && node.firstLineStyle && typeof node.firstLineStyle === 'object') firstStyle = node.firstLineStyle;
  } catch { firstStyle = null; }
  parts.push(firstStyle && typeof firstStyle === 'object' ? pipelineCanonical(firstStyle) : '');
  return parts.join('\u0001');
}

export function pipelineSubtreeDigest(node, styleOf, firstLineOf) {
  if (!node) return '';
  if (node.nodeType === 3) return pipelineNodeSelfDigest(node, styleOf, firstLineOf);
  const kids = node._children || node.children || [];
  const childParts = [];
  for (const kid of kids) {
    if (!kid) continue;
    childParts.push(pipelineSubtreeDigest(kid, styleOf, firstLineOf));
  }
  return pipelineNodeSelfDigest(node, styleOf, firstLineOf) + '\u0003[' + childParts.join(',') + ']';
}

function recordRejectReason(reason) {
  const key = String(reason || 'context-mismatch');
  cacheState.rejectReasons[key] = (cacheState.rejectReasons[key] || 0) + 1;
}

function layerLimitOf(layer) {
  return PIPELINE_LIMITS[layer] || PIPELINE_LIMITS.prep;
}

function syncGauges() {
  let totalBytes = 0;
  let totalEntries = 0;
  for (const name of ['prep', 'layout', 'collect']) {
    const map = cacheState.layers[name];
    const ls = cacheState.stats.layers[name];
    ls.entries = map.size;
    totalBytes += ls.bytes;
    totalEntries += map.size;
  }
  // 维持标量实时可读（getTotalBytes 与 __typoraPipelineState.stats.totalBytes 都是 O(1) number）
  cacheState.stats.totalBytes = totalBytes;
  cacheState.stats.totalEntries = totalEntries;
}

function evictRecord(layer, key, record) {
  const map = cacheState.layers[layer];
  if (!map.has(key)) return false;
  map.delete(key);
  const ls = cacheState.stats.layers[layer];
  ls.bytes = Math.max(0, ls.bytes - (record.bytes || 0));
  ls.evictions += 1;
  return true;
}

function evictOldestFromLayer(layer, keepKey) {
  const map = cacheState.layers[layer];
  const limits = layerLimitOf(layer);
  const ls = cacheState.stats.layers[layer];
  let guard = 0;
  while ((map.size > limits.entries || ls.bytes > limits.bytes) && guard++ < 4096) {
    let victimKey = null;
    let victimTick = Infinity;
    for (const [k, record] of map) {
      if (k === keepKey && map.size > 1) continue;
      if (record.lastUsed < victimTick) { victimTick = record.lastUsed; victimKey = k; }
    }
    if (victimKey == null || !evictRecord(layer, victimKey, map.get(victimKey))) break;
  }
  syncGauges();
}

function enforceTotalBudget() {
  let guard = 0;
  while (cacheState.stats.totalBytes > PIPELINE_LIMITS.totalBytes && guard++ < 8192) {
    let victimLayer = null;
    let victimKey = null;
    let victimTick = Infinity;
    for (const layer of ['prep', 'layout', 'collect']) {
      for (const [key, record] of cacheState.layers[layer]) {
        if (record.lastUsed < victimTick) { victimTick = record.lastUsed; victimKey = key; victimLayer = layer; }
      }
    }
    if (!victimLayer || victimKey == null) break;
    evictRecord(victimLayer, victimKey, cacheState.layers[victimLayer].get(victimKey));
    syncGauges();
  }
}

/**
 * 统一查找入口：hash key 命中后做完整 canonical 字节自复核 + 调用方 verifyFn 复核。
 * - 仅 pipelineReuseEnabled() 时统计；off 臂零读写零计数。
 * - 复核通过才记 hits 并更新 LRU；未命中或复核拒绝记 misses（口径稳定：一次查询要么 hit 要么 miss）；
 *   复核拒绝另记 layer.rejects 与 rejectReasons[reason]。
 * - verifyFn(record.value, record) 返回 null/true 通过；返回字符串原因或 false 拒绝。
 */
export function pipelineCacheLookup(layer, key, verifyFn) {
  if (!pipelineReuseEnabled()) return undefined;
  const map = cacheState.layers[layer];
  const stats = cacheState.stats.layers[layer];
  if (!map || !stats) return undefined;
  const record = map.get(key);
  if (!record) {
    stats.misses += 1;
    return undefined;
  }
  let reason = null;
  const extra = cacheState.stats.extra;
  extra.canonicalByteVerifyChecks += 1;
  const canonicalNow = pipelineCanonical(record.value);
  if (canonicalNow !== record.canonical) {
    extra.canonicalByteVerifyRejects += 1;
    reason = 'byte-verify-fail';
  } else if (typeof verifyFn === 'function') {
    try {
      const check = verifyFn(record.value, record);
      if (check !== null && check !== true && check !== undefined) {
        reason = typeof check === 'string' ? check : 'context-mismatch';
      }
    } catch {
      reason = 'context-mismatch';
    }
  }
  if (reason) {
    stats.misses += 1;
    stats.rejects += 1;
    if (reason === 'hash-collision' && extra.hashCollisions != null) extra.hashCollisions += 1;
    recordRejectReason(reason);
    return undefined;
  }
  record.lastUsed = ++cacheState.tick;
  stats.hits += 1;
  return record.value;
}

export function pipelineCacheGet(layer, key) {
  return pipelineCacheLookup(layer, key, null);
}

export function pipelineCacheSet(layer, key, value, bytesHint, meta) {
  if (!pipelineReuseEnabled()) return false;
  const map = cacheState.layers[layer];
  if (!map) return false;
  const limits = layerLimitOf(layer);
  const canonical = pipelineCanonical(value);
  const hint = Number(bytesHint);
  const bytes = Math.max(1, Math.ceil(canonical.length * 2 + 256), Number.isFinite(hint) && hint > 0 ? Math.ceil(hint) : 0);
  if (bytes > limits.bytes || bytes > PIPELINE_LIMITS.totalBytes) {
    recordRejectReason('budget');
    return false;
  }
  const record = {
    value,
    bytes,
    canonical,
    digest: meta && meta.digest != null ? String(meta.digest) : null,
    contextKey: meta && meta.contextKey != null ? String(meta.contextKey) : null,
    lastUsed: ++cacheState.tick,
  };
  const existing = map.get(key);
  const stats = cacheState.stats.layers[layer];
  if (existing) {
    stats.bytes = Math.max(0, stats.bytes - (existing.bytes || 0));
  }
  map.set(key, record);
  stats.bytes += bytes;
  stats.stores += 1;
  syncGauges();
  evictOldestFromLayer(layer, key);
  enforceTotalBudget();
  return map.get(key) === record;
}

export function pipelineRecordMetric(name, count = 1) {
  if (!pipelineReuseEnabled()) return;
  const extra = cacheState.stats.extra;
  if (!Object.prototype.hasOwnProperty.call(extra, name)) return;
  extra[name] += Number(count) || 0;
}

/** 非查找型拒绝计数（如 NodeId 对账前校验、提交前复核拒绝），只记 rejects/rejectReasons 指定 extra。 */
export function pipelineRecordReject(layer, reason, extraField) {
  if (!pipelineReuseEnabled()) return;
  if (layer && cacheState.stats.layers[layer]) {
    cacheState.stats.layers[layer].rejects += 1;
  }
  if (reason) recordRejectReason(reason);
  if (extraField && Object.prototype.hasOwnProperty.call(cacheState.stats.extra, extraField)) {
    cacheState.stats.extra[extraField] += 1;
  }
}

export function pipelineCacheStats() {
  const layers = {};
  for (const layer of ['prep', 'layout', 'collect']) {
    const s = cacheState.stats.layers[layer];
    layers[layer] = {
      hits: s.hits,
      misses: s.misses,
      stores: s.stores,
      evictions: s.evictions,
      entries: cacheState.layers[layer].size,
      bytes: s.bytes,
      rejects: s.rejects,
    };
  }
  const enabled = pipelineReuseEnabled();
  return {
    schema: PIPELINE_SCHEMA,
    enabled,
    disabled: !enabled,
    generation: cacheState.generation,
    totalBytes: cacheState.stats.totalBytes,
    totalEntries: cacheState.stats.totalEntries,
    limits: PIPELINE_LIMITS,
    layers,
    extra: { ...cacheState.stats.extra },
    rejectReasons: { ...cacheState.rejectReasons },
  };
}

export function resetPipelineCache() {
  for (const layer of ['prep', 'layout', 'collect']) {
    cacheState.layers[layer].clear();
    Object.assign(cacheState.stats.layers[layer], createLayerStats());
  }
  Object.assign(cacheState.stats.extra, createExtraStats());
  for (const key of Object.keys(cacheState.rejectReasons)) delete cacheState.rejectReasons[key];
  cacheState.tick = 0;
  cacheState.generation = (cacheState.generation || 0) + 1;
  syncGauges();
}

try {
  globalThis.__typoraPipelineCache = {
    stats: pipelineCacheStats,
    reset: resetPipelineCache,
    limits: PIPELINE_LIMITS,
    enabled: pipelineReuseEnabled,
    disabled: () => !pipelineReuseEnabled(),
    getTotalBytes() { return cacheState.stats.totalBytes; },
  };
} catch { /* ignore read-only global */ }
