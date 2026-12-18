/**
 * ShapingCache（B18 Step2b L2b S2）。
 *
 * 三级有界 LRU：
 *  - L0 glyphAdvance：(fontSigId, cp) -> advance，4096 条 / 256 KiB
 *  - L1 run：(fontSigId, runText) -> { width, advances, scalars, kind, source, text }，2048 条 / 1 MiB
 *  - L2 node / advances：整节点纯数值记录，各 2048 条 / 512 KiB
 *  - probes：2048 条 / 256 KiB；fontMetrics：256 条 / 64 KiB
 * 所有层用 Map 插入序 LRU（get 命中 move-to-tail），暴露 entries/bytes/evictions，总预算 <=2.5~3 MiB。
 * 另含内部辅助层 prefixWidth（2048 条 / 256 KiB，非枚举暴露、不计入固定 SHAPING_CACHE_LIMITS/profiler 字节口径，
 * 由 clear()/invalidateFontMetrics 一并清空）；仅存字体签名前缀宽度数值，不改变既有层预算与 stats schema。
 * 纯数值对象；不保存 TextMetrics / DOMRect / Range / Canvas 引用。
 */

export const SHAPING_CACHE_LIMITS = Object.freeze({
  glyphAdvance: Object.freeze({ entries: 4096, bytes: 256 * 1024 }),
  run: Object.freeze({ entries: 2048, bytes: 1024 * 1024 }),
  node: Object.freeze({ entries: 2048, bytes: 512 * 1024 }),
  advances: Object.freeze({ entries: 2048, bytes: 512 * 1024 }),
  probes: Object.freeze({ entries: 2048, bytes: 256 * 1024 }),
  fontMetrics: Object.freeze({ entries: 256, bytes: 64 * 1024 }),
});

function createNestedLru(options = {}) {
  const name = String(options.name || 'cache');
  const maxEntries = Math.max(0, Math.trunc(Number(options.maxEntries) || 0));
  const maxBytes = Math.max(0, Math.trunc(Number(options.maxBytes) || 0));
  const sizeOf = typeof options.sizeOf === 'function' ? options.sizeOf : () => 64;
  const onBytesChange = typeof options.onBytesChange === 'function' ? options.onBytesChange : null;
  const onEvict = typeof options.onEvict === 'function' ? options.onEvict : null;
  const outer = new Map();
  const order = new Map();
  let bytes = 0;
  let evictions = 0;

  const notify = () => { if (onBytesChange) onBytesChange(name, bytes); };
  const touch = (entry) => {
    if (order.has(entry)) order.delete(entry);
    order.set(entry, true);
  };
  const removeEntry = (entry, countEviction) => {
    const map = outer.get(entry.outerKey);
    if (map && map.get(entry.innerKey) === entry) {
      map.delete(entry.innerKey);
      if (!map.size) outer.delete(entry.outerKey);
    }
    order.delete(entry);
    bytes -= entry.bytes;
    if (bytes < 0) bytes = 0;
    if (countEviction) {
      evictions += 1;
      if (onEvict) onEvict(name, entry.value);
    }
  };
  const evictOne = () => {
    const first = order.keys().next();
    if (first.done) return false;
    removeEntry(first.value, true);
    return true;
  };
  const layer = {
    name,
    get maxEntries() { return maxEntries; },
    get maxBytes() { return maxBytes; },
    get entries() { return order.size; },
    get size() { return order.size; },
    get bytes() { return bytes; },
    get evictions() { return evictions; },
    get(outerKey, innerKey) {
      const map = outer.get(outerKey);
      if (!map) return undefined;
      const entry = map.get(innerKey);
      if (!entry) return undefined;
      touch(entry);
      return entry.value;
    },
    peek(outerKey, innerKey) {
      const map = outer.get(outerKey);
      const entry = map ? map.get(innerKey) : null;
      return entry ? entry.value : undefined;
    },
    has(outerKey, innerKey) {
      const map = outer.get(outerKey);
      return !!(map && map.has(innerKey));
    },
    set(outerKey, innerKey, value, explicitBytes) {
      if (maxEntries <= 0 || maxBytes <= 0) return false;
      let entryBytes = explicitBytes != null ? Number(explicitBytes) : Number(sizeOf(value, outerKey, innerKey));
      if (!Number.isFinite(entryBytes) || entryBytes < 1) entryBytes = 1;
      entryBytes = Math.ceil(entryBytes);
      let map = outer.get(outerKey);
      const existing = map ? map.get(innerKey) : null;
      if (entryBytes > maxBytes) {
        if (existing) { removeEntry(existing, false); notify(); }
        return false;
      }
      if (existing) {
        if (existing.bytes === entryBytes) {
          existing.value = value;
          touch(existing);
          return true;
        }
        removeEntry(existing, false);
      }
      if (!map) { map = new Map(); outer.set(outerKey, map); }
      const entry = { outerKey, innerKey, value, bytes: entryBytes };
      map.set(innerKey, entry);
      order.set(entry, true);
      bytes += entryBytes;
      while (order.size > maxEntries || bytes > maxBytes) {
        if (!evictOne()) break;
      }
      notify();
      return true;
    },
    delete(outerKey, innerKey) {
      const map = outer.get(outerKey);
      const entry = map ? map.get(innerKey) : null;
      if (!entry) return false;
      removeEntry(entry, false);
      notify();
      return true;
    },
    clear() {
      outer.clear();
      order.clear();
      bytes = 0;
      evictions = 0;
      notify();
    },
    keys() {
      const out = [];
      for (const entry of order.keys()) out.push([entry.outerKey, entry.innerKey]);
      return out;
    },
    stats() {
      return { entries: order.size, bytes, evictions, maxEntries, maxBytes };
    },
  };
  return layer;
}

export function createBoundedCacheMap(options = {}) {
  const layer = createNestedLru(options);
  return {
    name: layer.name,
    get maxEntries() { return layer.maxEntries; },
    get maxBytes() { return layer.maxBytes; },
    get entries() { return layer.entries; },
    get size() { return layer.entries; },
    get bytes() { return layer.bytes; },
    get evictions() { return layer.evictions; },
    get(key) { return layer.get(0, key); },
    peek(key) { return layer.peek(0, key); },
    has(key) { return layer.has(0, key); },
    set(key, value, explicitBytes) { return layer.set(0, key, value, explicitBytes); },
    delete(key) { return layer.delete(0, key); },
    clear() { layer.clear(); },
    keys() { return layer.keys().map((pair) => pair[1]); },
    stats() { return layer.stats(); },
  };
}

export function runRecordBytes(record) {
  if (!record) return 48;
  const text = String(record.text == null ? '' : record.text);
  const count = record.advances && typeof record.advances.length === 'number' ? record.advances.length : 0;
  return 48 + 2 * text.length + 8 * count;
}

export function createShapingCache(options = {}) {
  let profiler = options.profiler || null;
  const limits = {
    glyphAdvance: { ...SHAPING_CACHE_LIMITS.glyphAdvance, ...(options.glyphAdvance || {}) },
    run: { ...SHAPING_CACHE_LIMITS.run, ...(options.run || {}) },
    node: { ...SHAPING_CACHE_LIMITS.node, ...(options.node || {}) },
    advances: { ...SHAPING_CACHE_LIMITS.advances, ...(options.advances || {}) },
    probes: { ...SHAPING_CACHE_LIMITS.probes, ...(options.probes || {}) },
    fontMetrics: { ...SHAPING_CACHE_LIMITS.fontMetrics, ...(options.fontMetrics || {}) },
  };
  if (options.scale) {
    for (const name of Object.keys(limits)) {
      const factor = Math.max(0.001, Number(options.scale));
      limits[name].entries = Math.max(1, Math.floor(limits[name].entries * factor));
      limits[name].bytes = Math.max(1, Math.floor(limits[name].bytes * factor));
    }
  }

  const notifyBytes = (name, bytes) => {
    if (!profiler) return;
    profiler.setBytes(name, bytes);
  };
  const notifyEvict = (name) => {
    if (!profiler) return;
    profiler.bump(name, 'evictions', 1);
  };

  const glyphAdvance = createNestedLru({
    name: 'glyphAdvance',
    maxEntries: limits.glyphAdvance.entries,
    maxBytes: limits.glyphAdvance.bytes,
    sizeOf: () => 64,
    onBytesChange: notifyBytes,
    onEvict: notifyEvict,
  });
  const run = createNestedLru({
    name: 'run',
    maxEntries: limits.run.entries,
    maxBytes: limits.run.bytes,
    sizeOf: (record) => runRecordBytes(record),
    onBytesChange: notifyBytes,
    onEvict: notifyEvict,
  });
  const node = createNestedLru({
    name: 'node',
    maxEntries: limits.node.entries,
    maxBytes: limits.node.bytes,
    sizeOf: () => 128,
    onBytesChange: notifyBytes,
    onEvict: notifyEvict,
  });
  const advances = createNestedLru({
    name: 'advances',
    maxEntries: limits.advances.entries,
    maxBytes: limits.advances.bytes,
    sizeOf: () => 128,
    onBytesChange: notifyBytes,
    onEvict: notifyEvict,
  });
  const probes = createBoundedCacheMap({
    name: 'probes',
    maxEntries: limits.probes.entries,
    maxBytes: limits.probes.bytes,
    sizeOf: (value, key) => {
      const base = value && typeof value === 'object' ? 32 + Object.keys(value).length * 8 : 24;
      const keyBytes = Math.min(128, String(key == null ? '' : key).length * 2);
      return base + keyBytes;
    },
    onBytesChange: notifyBytes,
    onEvict: notifyEvict,
  });
  const fontMetrics = createBoundedCacheMap({
    name: 'fontMetrics',
    maxEntries: limits.fontMetrics.entries,
    maxBytes: limits.fontMetrics.bytes,
    sizeOf: () => 256,
    onBytesChange: notifyBytes,
    onEvict: notifyEvict,
  });
  // A3 辅助前缀宽度缓存：不进 SHAPING_CACHE_LIMITS / profiler 固定 schema；按 key 估字节并独立 LRU。
  const prefixWidth = createBoundedCacheMap({
    name: 'prefixWidth',
    maxEntries: 2048,
    maxBytes: 256 * 1024,
    sizeOf: (width, _outerKey, key) => 16 + String(key == null ? '' : key).length * 2,
  });

  const calibrated = new Set();
  const splitDisabled = new Set();
  const cache = {
    limits,
    glyphAdvance,
    run,
    node,
    advances,
    probes,
    fontMetrics,
    // 语义别名（L0/L1/L2）
    l0: glyphAdvance,
    l1: run,
    l2: node,
    bindProfiler(nextProfiler) { profiler = nextProfiler || null; cache.syncProfiler(); },
    markCalibrated(fontSigId, safe) {
      calibrated.add(fontSigId);
      if (!safe) splitDisabled.add(fontSigId);
      else splitDisabled.delete(fontSigId);
      return safe;
    },
    isCalibrated(fontSigId) { return calibrated.has(fontSigId); },
    isSplitDisabled(fontSigId) { return splitDisabled.has(fontSigId); },
    clearCalibration() { calibrated.clear(); splitDisabled.clear(); },
    get entries() {
      return {
        glyphAdvance: glyphAdvance.entries,
        run: run.entries,
        node: node.entries,
        advances: advances.entries,
        probes: probes.entries,
        fontMetrics: fontMetrics.entries,
      };
    },
    get evictions() {
      return {
        glyphAdvance: glyphAdvance.evictions,
        run: run.evictions,
        node: node.evictions,
        advances: advances.evictions,
        probes: probes.evictions,
        fontMetrics: fontMetrics.evictions,
      };
    },
    stats() {
      return {
        limits: {
          glyphAdvance: { entries: glyphAdvance.maxEntries, bytes: glyphAdvance.maxBytes },
          run: { entries: run.maxEntries, bytes: run.maxBytes },
          node: { entries: node.maxEntries, bytes: node.maxBytes },
          advances: { entries: advances.maxEntries, bytes: advances.maxBytes },
          probes: { entries: probes.maxEntries, bytes: probes.maxBytes },
          fontMetrics: { entries: fontMetrics.maxEntries, bytes: fontMetrics.maxBytes },
        },
        layers: {
          glyphAdvance: glyphAdvance.stats(),
          run: run.stats(),
          node: node.stats(),
          advances: advances.stats(),
          probes: probes.stats(),
          fontMetrics: fontMetrics.stats(),
        },
        entries: cache.entries,
        bytes: cache.cacheBytes(),
        evictions: cache.evictions,
      };
    },
    cacheBytes() {
      const out = {
        glyphAdvance: glyphAdvance.bytes,
        run: run.bytes,
        node: node.bytes,
        advances: advances.bytes,
        probes: probes.bytes,
        fontMetrics: fontMetrics.bytes,
      };
      out.total = out.glyphAdvance + out.run + out.node + out.advances + out.probes + out.fontMetrics;
      return out;
    },
    syncProfiler() {
      if (!profiler) return;
      for (const [name, layer] of [
        ['glyphAdvance', glyphAdvance], ['run', run], ['node', node],
        ['advances', advances], ['probes', probes], ['fontMetrics', fontMetrics],
      ]) profiler.setBytes(name, layer.bytes);
      for (const [section, layer] of [['glyphAdvance', glyphAdvance], ['run', run]]) {
        if (profiler.data && profiler.data[section]) {
          profiler.setSectionBytes(section, layer.bytes);
        }
      }
    },
    clear() {
      glyphAdvance.clear();
      run.clear();
      node.clear();
      advances.clear();
      probes.clear();
      fontMetrics.clear();
      prefixWidth.clear();
      calibrated.clear();
      splitDisabled.clear();
      cache.syncProfiler();
    },
  };
  Object.defineProperty(cache, 'prefixWidth', {
    value: prefixWidth,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  if (profiler) {
    profiler.setMeta({});
    cache.syncProfiler();
  }
  return cache;
}

export default createShapingCache;
