import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeTextDom, FAKE_TEXT_BASE_STYLE } from './helpers/fake-text-dom.mjs';
import { createTextMeasure } from '../src/text/measure.js';
import { resetMeasureSurface } from '../src/text/measure-surface.js';

let dom = null;
function freshDom(options = {}) {
  if (dom) dom.restore();
  resetMeasureSurface();
  dom = createFakeTextDom(options);
  globalThis.__typoraMeasureProbe = {};
  for (const key of [
    '__typoraDisableShapingCache', '__typoraDisableFontSignatureV2',
    '__typoraDisableProbeClassCache', '__typoraDisableMeasureProbeBatch',
  ]) { try { delete globalThis[key]; } catch { /* ignore */ } }
}
beforeEach(() => freshDom());
after(() => {
  if (dom) dom.restore();
  resetMeasureSurface();
  for (const key of [
    '__typoraMeasureProbe', '__typoraDisableShapingCache', '__typoraDisableFontSignatureV2',
    '__typoraDisableProbeClassCache', '__typoraDisableMeasureProbeBatch', '__typoraMeasureProfiler',
  ]) { try { delete globalThis[key]; } catch { /* ignore */ } }
});

const STYLE_A = { ...FAKE_TEXT_BASE_STYLE, lineHeight: '20px' };
const STYLE_B = { ...FAKE_TEXT_BASE_STYLE, fontWeight: '700', lineHeight: '24px' };

const REQUESTS = [
  { requestId: 'r1', style: STYLE_A, text: 'Hello world', node: null, options: {} },
  { requestId: 'r2', style: STYLE_B, text: '骑士 巨人', node: null, options: {} },
  { requestId: 'r3', style: STYLE_A, text: '12:59', node: null, options: {} },
  { requestId: 'r4', style: STYLE_A, text: '   ', node: null, options: {} },
];

test('begin/prefetch/finalize 三阶段：miss/hit 与直接 measure/advances 逐字节等价', () => {
  const measure = createTextMeasure();
  const createdBefore = { ...dom.state.created };
  const phase1 = measure.beginMeasureBatch(REQUESTS);
  assert.equal(phase1.hits.length, 0);
  assert.equal(phase1.misses.length, 4);
  assert.deepEqual(phase1.misses.map((m) => m.requestId), ['r1', 'r2', 'r3', 'r4']);
  assert.equal(measure.profiler.snapshot().ctx.measureTextCalls, 0, 'begin 阶段不得测宽');
  assert.deepEqual(dom.state.created, createdBefore, 'begin 阶段不得建 DOM/探针');
  assert.equal(dom.body.children.length, 0);

  const phase2 = measure.prefetchMeasureBatch(phase1.misses);
  assert.equal(phase2.prefetched, 4);
  assert.ok(phase2.probes > 0, 'prefetch 批量预填非空白探针');
  assert.equal(measure.profiler.snapshot().ctx.measureTextCalls, 0, 'prefetch 阶段不得调用 measureText');
  assert.equal(dom.body.children.length, 0, 'prefetch 池化后 body 无残留');

  const phase3 = measure.finalizeMeasureBatch(phase1.misses);
  assert.equal(phase3.length, 4);
  assert.deepEqual(phase3.map((r) => r.requestId), ['r1', 'r2', 'r3', 'r4']);
  for (const result of phase3) {
    assert.equal(typeof result.fontSigId, 'number');
    assert.ok(result.fontSigId > 0);
    assert.equal(result.metricsRev, measure.getMetricsRev());
    assert.equal(typeof result.cold, 'boolean');
    assert.ok(result.advances.length > 0);
  }

  const direct = createTextMeasure();
  const refs = REQUESTS.map((req) => ({
    metrics: direct.measure(req.style, req.text, req.node, req.options),
    advances: direct.advances(req.style, req.text, req.node, req.options),
  }));
  for (let i = 0; i < REQUESTS.length; i += 1) {
    assert.equal(JSON.stringify(phase3[i].metrics), JSON.stringify(refs[i].metrics), 'metrics ' + REQUESTS[i].requestId);
    assert.deepEqual(phase3[i].advances, refs[i].advances, 'advances ' + REQUESTS[i].requestId);
    for (const value of Object.values(phase3[i].metrics)) assert.equal(typeof value, 'number');
  }

  // 与旧路径（host null / 非空白）数值等价
  globalThis.__typoraDisableShapingCache = true;
  const oldMeasure = createTextMeasure();
  for (let i = 0; i < 3; i += 1) {
    const req = REQUESTS[i];
    assert.equal(JSON.stringify(oldMeasure.measure(req.style, req.text, req.node, req.options)), JSON.stringify(phase3[i].metrics), 'old metrics ' + req.requestId);
    assert.deepEqual(oldMeasure.advances(req.style, req.text, req.node, req.options), phase3[i].advances, 'old advances ' + req.requestId);
  }
  delete globalThis.__typoraDisableShapingCache;

  // 第二轮 begin 全部命中，且不调用 measureText
  const callsBefore = measure.profiler.snapshot().ctx.measureTextCalls;
  const again = measure.beginMeasureBatch(REQUESTS);
  assert.equal(again.misses.length, 0);
  assert.equal(again.hits.length, 4);
  assert.equal(measure.profiler.snapshot().ctx.measureTextCalls, callsBefore, 'L2/advances 命中不调用 measureText');
  for (let i = 0; i < again.hits.length; i += 1) {
    const hit = again.hits[i];
    assert.equal(hit.requestId, REQUESTS[i].requestId);
    assert.equal(JSON.stringify(hit.metrics), JSON.stringify(phase3[i].metrics));
    assert.deepEqual(hit.advances, phase3[i].advances);
    assert.equal(hit.fontSigId, phase3[i].fontSigId);
    assert.equal(hit.metricsRev, phase3[i].metricsRev);
  }
});

test('批处理词级拼装：预热 run/glyph/probeClass 后 finalize 记 nodeAssemblyMiss 且 cold=false', () => {
  const measure = createTextMeasure();
  measure.measure(STYLE_A, 'seed', { host: null });
  measure.measure(STYLE_A, 'abc', { host: null });
  measure.preloadRuns([
    { style: STYLE_A, text: 'hello', kind: 'text', role: '' },
    { style: STYLE_A, text: 'world', kind: 'text', role: '' },
  ]);
  measure.preloadGlyphAdvances([{ styleCss: STYLE_A, text: 'abcdefghijklmnopqrstuvwxyz' }]);
  const request = { requestId: 'p1', style: STYLE_A, text: 'hello world', node: null, options: {} };
  const beforeBegin = measure.profiler.snapshot();
  const phase1 = measure.beginMeasureBatch([request]);
  assert.equal(phase1.hits.length, 0);
  assert.equal(phase1.misses.length, 1);
  const phase2 = measure.prefetchMeasureBatch(phase1.misses);
  assert.equal(phase2.prefetched, 1);
  const beforeFinalize = measure.profiler.snapshot();
  const results = measure.finalizeMeasureBatch(phase1.misses);
  const afterFinalize = measure.profiler.snapshot();
  assert.equal(results.length, 1);
  assert.equal(results[0].cold, false, 'run/glyph/probe 全命中应记 nodeAssemblyMiss 而非 cold shaping');
  assert.ok(afterFinalize.nodeAssemblyMisses > beforeBegin.nodeAssemblyMisses);
  assert.equal(afterFinalize.run.misses, beforeFinalize.run.misses, 'run 无新 miss');
  assert.equal(afterFinalize.glyphAdvance.misses, beforeFinalize.glyphAdvance.misses, 'glyph 无新 miss');
  assert.ok(afterFinalize.run.hits > beforeFinalize.run.hits);
});

test('批处理回退开关与空请求：__typoraDisableShapingCache 全 miss 走旧路径；空 misses 安全返回', () => {
  globalThis.__typoraDisableShapingCache = true;
  const measure = createTextMeasure();
  assert.deepEqual(measure.prefetchMeasureBatch([]), { prefetched: 0, probes: 0 });
  const reqs = [REQUESTS[0], REQUESTS[1]];
  const phase1 = measure.beginMeasureBatch(reqs);
  assert.equal(phase1.hits.length, 0);
  assert.equal(phase1.misses.length, 2);
  const results = measure.finalizeMeasureBatch(phase1.misses);
  const ref = createTextMeasure();
  for (let i = 0; i < reqs.length; i += 1) {
    assert.equal(JSON.stringify(results[i].metrics), JSON.stringify(ref.measure(reqs[i].style, reqs[i].text, reqs[i].node, reqs[i].options)));
    assert.deepEqual(results[i].advances, ref.advances(reqs[i].style, reqs[i].text, reqs[i].node, reqs[i].options));
  }
  delete globalThis.__typoraDisableShapingCache;
});


test('invalidateFontMetrics：metricsRev 0→1 清空 L2 批缓存，事件/reason 与结果 revision 同步', () => {
  const measure = createTextMeasure();
  const events = [];
  const off = measure.onMetricsRevChange((rev, meta) => events.push({ rev, meta }));
  assert.equal(measure.getMetricsRev(), 0);
  const first = measure.beginMeasureBatch(REQUESTS);
  assert.equal(first.misses.length, 4);
  const firstResults = measure.finalizeMeasureBatch(first.misses);
  assert.ok(firstResults.every((r) => r.metricsRev === 0));
  const hitsBefore = measure.beginMeasureBatch(REQUESTS);
  assert.equal(hitsBefore.misses.length, 0, '预热完成第二轮应命中');
  assert.equal(measure.getMetricsRev(), 0);

  const meta = measure.invalidateFontMetrics('fonts-ready');
  assert.equal(meta.metricsRev, 1);
  assert.equal(meta.reason, 'fonts-ready');
  assert.equal(measure.getMetricsRev(), 1);
  assert.equal(measure.getFontMetricsRev(), 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].rev, 1);
  assert.equal(events[0].meta.reason, 'fonts-ready');
  assert.equal(measure.profiler.snapshot().metricsRev, 1);

  const afterInvalidate = measure.beginMeasureBatch(REQUESTS);
  assert.equal(afterInvalidate.hits.length, 0, '失效必须清空 L2，旧 revision 不得命中');
  assert.equal(afterInvalidate.misses.length, 4);
  const secondResults = measure.finalizeMeasureBatch(afterInvalidate.misses);
  assert.ok(secondResults.every((r) => r.metricsRev === 1));
  for (let i = 0; i < REQUESTS.length; i += 1) {
    assert.equal(JSON.stringify(secondResults[i].metrics), JSON.stringify(firstResults[i].metrics), '重新量测数值等价 ' + REQUESTS[i].requestId);
  }
  const hitsAfter = measure.beginMeasureBatch(REQUESTS);
  assert.equal(hitsAfter.misses.length, 0);
  assert.equal(hitsAfter.hits.length, 4);
  assert.ok(hitsAfter.hits.every((h) => h.metricsRev === 1));

  // clear() 同样递增 revision 并通知监听方
  measure.clear();
  assert.equal(measure.getMetricsRev(), 2);
  assert.equal(events.length, 2);
  assert.equal(events[1].meta.reason, 'clear');
  off();
  measure.invalidateFontMetrics('after-unsubscribe');
  assert.equal(events.length, 2, 'unsubscribe 后不再收到通知');
});
