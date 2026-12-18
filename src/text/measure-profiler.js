/**
 * MeasureProfiler（B18 Step2b L2b S2）。
 *
 * 常开计数：hit 路径只做整数自增，不取时钟；冷路径才累加耗时。
 * snapshot() 返回纯数值 JSON 可序列化快照；reset() 清计数；delta(prev) 返回窗口增量。
 */

export const MEASURE_PROFILER_SCHEMA = 1;
export const MEASURE_SCHEMA_REV = 2;

function emptyState() {
  return {
    schema: MEASURE_PROFILER_SCHEMA,
    metricsRev: 0,
    fontMetricsRev: 0,
    measureSchemaRev: MEASURE_SCHEMA_REV,
    fontSignatures: 0,
    node: { hits: 0, misses: 0, evictions: 0, assemblyMisses: 0, maxMissMs: 0 },
    advances: { hits: 0, misses: 0, evictions: 0 },
    run: {
      hits: 0, misses: 0, evictions: 0, bytes: 0,
      splitFallback: 0, calibrationDisabled: 0, assemblyFallback: 0,
    },
    glyphAdvance: { hits: 0, misses: 0, evictions: 0, bytes: 0 },
    probe: {
      hits: 0, misses: 0, batchCalls: 0, batchItems: 0, batchLayouts: 0,
      fallbacks: 0, classHits: 0, classMisses: 0, classRejected: 0,
    },
    ctx: { measureTextCalls: 0, fontSwitches: 0, measureTextMs: 0 },
    preload: { runs: 0, glyphs: 0, entries: 0 },
    cacheBytes: { glyphAdvance: 0, run: 0, node: 0, advances: 0, probes: 0, fontMetrics: 0, total: 0 },
    coldShapingMisses: 0,
    nodeAssemblyMisses: 0,
  };
}

const GAUGE_KEYS = new Set(['schema', 'metricsRev', 'fontMetricsRev', 'measureSchemaRev', 'fontSignatures']);

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
    return out;
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function syncTotal(state) {
  const bytes = state.cacheBytes;
  bytes.total = bytes.glyphAdvance + bytes.run + bytes.node + bytes.advances + bytes.probes + bytes.fontMetrics;
  return state;
}

function deltaValue(current, previous, key) {
  if (key === 'metricsRev' || key === 'fontMetricsRev' || key === 'measureSchemaRev' || key === 'fontSignatures' || key === 'schema') {
    return current;
  }
  if (key === 'maxMissMs' || key === 'bytes' || key === 'total') return current;
  return current - previous;
}

function deltaInto(current, previous, key) {
  if (Array.isArray(current)) return current.map((value, index) => deltaInto(value, Array.isArray(previous) ? (previous[index] || 0) : 0, key));
  if (current && typeof current === 'object') {
    const prevObj = previous && typeof previous === 'object' ? previous : {};
    const out = {};
    for (const name of Object.keys(current)) out[name] = deltaInto(current[name], prevObj[name], name);
    return out;
  }
  if (typeof current === 'number') {
    const prev = typeof previous === 'number' && Number.isFinite(previous) ? previous : 0;
    return deltaValue(current, prev, key);
  }
  return current;
}

export function createMeasureProfiler() {
  let state = emptyState();

  const profiler = {
    schema: MEASURE_PROFILER_SCHEMA,
    get data() { return state; },
    bump(section, key, delta = 1) {
      const bucket = state[section];
      if (!bucket || typeof bucket[key] !== 'number') return;
      const add = Number.isFinite(Number(delta)) ? Number(delta) : 0;
      bucket[key] += add;
    },
    setMax(section, key, value) {
      const bucket = state[section];
      if (!bucket || typeof bucket[key] !== 'number') return;
      const number = Number(value);
      if (Number.isFinite(number) && number > bucket[key]) bucket[key] = number;
    },
    setMeta(meta) {
      if (!meta || typeof meta !== 'object') return;
      for (const key of ['metricsRev', 'fontMetricsRev', 'fontSignatures']) {
        if (meta[key] != null && Number.isFinite(Number(meta[key]))) state[key] = Number(meta[key]);
      }
    },
    setBytes(name, bytes) {
      if (!Object.prototype.hasOwnProperty.call(state.cacheBytes, name)) return;
      const value = Math.max(0, Math.round(Number(bytes) || 0));
      state.cacheBytes[name] = value;
      if (state[name] && typeof state[name].bytes === 'number') state[name].bytes = value;
      syncTotal(state);
    },
    setSectionBytes(section, bytes) {
      if (state[section] && typeof state[section].bytes === 'number') {
        state[section].bytes = Math.max(0, Math.round(Number(bytes) || 0));
      }
    },
    noteColdShapingMiss() { state.coldShapingMisses += 1; },
    noteNodeAssemblyMiss() {
      state.node.assemblyMisses += 1;
      state.nodeAssemblyMisses += 1;
    },
    snapshot() {
      syncTotal(state);
      return cloneValue(state);
    },
    reset() {
      const keep = {
        metricsRev: state.metricsRev,
        fontMetricsRev: state.fontMetricsRev,
        fontSignatures: state.fontSignatures,
      };
      state = emptyState();
      state.metricsRev = keep.metricsRev;
      state.fontMetricsRev = keep.fontMetricsRev;
      state.fontSignatures = keep.fontSignatures;
      return profiler;
    },
    delta(previous) {
      const current = profiler.snapshot();
      if (!previous || typeof previous !== 'object') return current;
      return deltaInto(current, previous, '');
    },
  };
  globalThis.__typoraMeasureProfiler = profiler;
  return profiler;
}

export default createMeasureProfiler;
