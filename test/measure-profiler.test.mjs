import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createMeasureProfiler, MEASURE_PROFILER_SCHEMA, MEASURE_SCHEMA_REV } from '../src/text/measure-profiler.js';
import { createTextMeasure } from '../src/text/measure.js';

test('profiler：常开字段/snapshot 纯数值可序列化/reset/delta', () => {
  const profiler = createMeasureProfiler();
  assert.equal(globalThis.__typoraMeasureProfiler, profiler);
  const snap0 = profiler.snapshot();
  assert.equal(snap0.schema, MEASURE_PROFILER_SCHEMA);
  assert.equal(snap0.measureSchemaRev, MEASURE_SCHEMA_REV);
  assert.equal(snap0.node.hits, 0);
  assert.equal(snap0.run.splitFallback, 0);
  assert.equal(snap0.probe.classRejected, 0);
  assert.equal(snap0.ctx.measureTextCalls, 0);
  assert.equal(snap0.preload.runs, 0);
  assert.equal(snap0.cacheBytes.total, 0);
  for (const section of ['node', 'advances', 'run', 'glyphAdvance', 'probe', 'ctx', 'preload', 'cacheBytes']) {
    assert.equal(typeof snap0[section], 'object');
    for (const value of Object.values(snap0[section])) assert.equal(typeof value, 'number', section + ' numeric');
  }
  profiler.bump('node', 'hits', 2);
  profiler.bump('node', 'misses', 1);
  profiler.bump('run', 'bytes', 128);
  profiler.bump('ctx', 'measureTextCalls', 3);
  profiler.bump('ctx', 'measureTextMs', 0.25);
  profiler.setMax('node', 'maxMissMs', 0.5);
  profiler.setMax('node', 'maxMissMs', 0.25);
  profiler.setBytes('glyphAdvance', 64);
  profiler.setBytes('run', 128);
  profiler.noteColdShapingMiss();
  profiler.noteNodeAssemblyMiss();
  profiler.setMeta({ metricsRev: 2, fontMetricsRev: 2, fontSignatures: 3 });
  const snap1 = profiler.snapshot();
  assert.equal(snap1.node.hits, 2);
  assert.equal(snap1.node.misses, 1);
  assert.equal(snap1.node.maxMissMs, 0.5);
  assert.equal(snap1.node.assemblyMisses, 1);
  assert.equal(snap1.nodeAssemblyMisses, 1);
  assert.equal(snap1.coldShapingMisses, 1);
  assert.equal(snap1.cacheBytes.glyphAdvance, 64);
  assert.equal(snap1.cacheBytes.run, 128);
  assert.equal(snap1.cacheBytes.total, 192);
  assert.equal(snap1.run.bytes, 128);
  assert.equal(snap1.metricsRev, 2);
  assert.equal(snap1.fontMetricsRev, 2);
  assert.equal(snap1.fontSignatures, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(snap1)), snap1, 'snapshot 必须纯数值 JSON 可序列化');

  profiler.bump('node', 'hits', 5);
  profiler.bump('run', 'misses', 2);
  const delta = profiler.delta(snap1);
  assert.equal(delta.node.hits, 5);
  assert.equal(delta.run.misses, 2);
  assert.equal(delta.node.misses, 0);
  assert.equal(delta.cacheBytes.total, 192, 'cacheBytes 是 gauge，delta 返回当前值');
  assert.equal(delta.ctx.measureTextCalls, 0);

  profiler.reset();
  const reset = profiler.snapshot();
  assert.equal(reset.node.hits, 0);
  assert.equal(reset.run.misses, 0);
  assert.equal(reset.coldShapingMisses, 0);
  assert.equal(reset.cacheBytes.total, 0);
  assert.equal(reset.metricsRev, 2, 'reset 保留版本号');
});

// ---- 纯 Node canvas 桩 ----
const originalDocument = globalThis.document;
const originalPerformance = globalThis.performance;
const originalSwitch = globalThis.__typoraDisableShapingCache;
function installFakeDocument() {
  const makeCtx = () => ({
    font: '', letterSpacing: '0px',
    measureText(text) {
      const value = String(text == null ? '' : text);
      return {
        width: Array.from(value).length * 10,
        fontBoundingBoxAscent: 8,
        fontBoundingBoxDescent: 2,
        actualBoundingBoxAscent: 8,
        actualBoundingBoxDescent: 2,
      };
    },
  });
  globalThis.document = {
    documentElement: { appendChild() {} },
    body: { appendChild() {}, children: [] },
    createElement(tag) {
      const element = { style: {}, width: 0, height: 0, appendChild() {}, remove() {} };
      if (String(tag).toLowerCase() === 'canvas') element.getContext = () => makeCtx();
      return element;
    },
  };
}
installFakeDocument();
after(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  if (originalPerformance === undefined) delete globalThis.performance;
  else globalThis.performance = originalPerformance;
  if (originalSwitch === undefined) delete globalThis.__typoraDisableShapingCache;
  else globalThis.__typoraDisableShapingCache = originalSwitch;
  try { delete globalThis.__typoraDisableShapingCache; } catch { /* ignore */ }
  try { delete globalThis.__typoraMeasureProfiler; } catch { /* ignore */ }
});

test('profiler 接入 measure：冷路径计数/耗时累加；缓存命中路径不取时钟', () => {
  delete globalThis.__typoraDisableShapingCache;
  const measure = createTextMeasure({ domProbes: false });
  const style = {
    fontFamily: 'TestFont', fontSize: '10px', fontWeight: '400', fontStyle: 'normal',
    letterSpacing: 'normal', wordSpacing: 'normal', textTransform: 'none',
  };
  measure.measure(style, 'profiler abc', { host: null });
  measure.advances(style, 'profiler abc', { host: null });
  const cold = measure.profiler.snapshot();
  assert.equal(cold.node.misses, 1);
  assert.equal(cold.advances.misses, 1);
  assert.ok(cold.ctx.measureTextCalls > 0);
  assert.ok(cold.ctx.measureTextMs >= 0);
  assert.ok(cold.run.misses > 0 || cold.run.hits > 0);
  assert.ok(cold.glyphAdvance.misses + cold.glyphAdvance.hits >= 0);
  assert.ok(cold.coldShapingMisses > 0);
  assert.equal(cold.cacheBytes.total, measure.shapingCache.cacheBytes().total);
  assert.equal(cold.cacheBytes.total, cold.cacheBytes.glyphAdvance + cold.cacheBytes.run + cold.cacheBytes.node
    + cold.cacheBytes.advances + cold.cacheBytes.probes + cold.cacheBytes.fontMetrics);
  assert.equal(cold.fontSignatures, 1);
  assert.equal(cold.measureSchemaRev, 2);

  const callsBefore = measure.profiler.snapshot();
  let nowCalls = 0;
  const previousPerf = globalThis.performance;
  try {
    globalThis.performance = { now() { nowCalls += 1; return 123.4; } };
    const hitMetrics = measure.measure(style, 'profiler abc', { host: null });
    const hitAdv = measure.advances(style, 'profiler abc', { host: null });
    assert.equal(hitMetrics.width, 120);
    assert.equal(hitAdv.length, 12);
  } finally {
    globalThis.performance = previousPerf;
  }
  assert.equal(nowCalls, 0, 'hit 路径不得取时钟');
});
test('A3：profiler schema/cacheBytes 不包含 prefixWidth 辅助层，快照仍纯数值', () => {
  delete globalThis.__typoraDisableShapingCache;
  delete globalThis.__typoraDisablePrefixWidthCache;
  const measure = createTextMeasure({ domProbes: false });
  const style = {
    fontFamily: 'TestFont', fontSize: '10px', fontWeight: '400', fontStyle: 'normal',
    letterSpacing: 'normal', wordSpacing: 'normal', textTransform: 'none',
  };
  measure.measure(style, '2:58', { host: null });
  measure.advances(style, '2:58', { host: null });
  assert.ok(measure.shapingCache.prefixWidth.entries > 0, '前缀宽度辅助层有数据');
  const snap = measure.profiler.snapshot();
  assert.equal(Object.prototype.hasOwnProperty.call(snap.cacheBytes, 'prefixWidth'), false, 'cacheBytes 固定字段不含 prefixWidth');
  assert.equal(snap.cacheBytes.total, measure.shapingCache.cacheBytes().total);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap, '快照仍纯数值可序列化');
  assert.equal(Object.prototype.hasOwnProperty.call(measure.shapingCache.stats().layers, 'prefixWidth'), false);
});
