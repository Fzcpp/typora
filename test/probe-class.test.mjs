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
  delete globalThis.__typoraDisableProbeClassCache;
  delete globalThis.__typoraDisableMeasureProbeBatch;
  delete globalThis.__typoraDisableShapingCache;
  delete globalThis.__typoraDisableFontSignatureV2;
}
beforeEach(() => freshDom());
after(() => {
  if (dom) dom.restore();
  resetMeasureSurface();
  for (const key of ['__typoraMeasureProbe', '__typoraDisableProbeClassCache', '__typoraDisableMeasureProbeBatch', '__typoraDisableShapingCache', '__typoraDisableFontSignatureV2']) {
    try { delete globalThis[key]; } catch { /* ignore */ }
  }
});

const STYLE = { ...FAKE_TEXT_BASE_STYLE, lineHeight: '20px' };

test('probeClass：同类样本校准后新短语命中 class 键，不再新建逻辑 probe wrapper', () => {
  const measure = createTextMeasure();
  measure.measure(STYLE, 'abc', { host: null });
  measure.measure(STYLE, 'Hello world', { host: null });
  const before = measure.profiler.snapshot();
  const wrappersBefore = globalThis.__typoraMeasureProbe.probeWrappers || 0;
  assert.ok(wrappersBefore >= 2, '前两条同类样本各建一次精确 probe');
  const metrics = measure.measure(STYLE, 'New Latin phrase', { host: null });
  const afterSnap = measure.profiler.snapshot();
  assert.equal(globalThis.__typoraMeasureProbe.probeWrappers || 0, wrappersBefore, 'class 命中不再建 probe');
  assert.ok(afterSnap.probe.classHits > before.probe.classHits);
  assert.ok(afterSnap.probe.classMisses > 0);
  assert.equal(afterSnap.probe.classRejected, 0);
  assert.ok(metrics.normalLineHeight > 0 && metrics.lineBoxHeight > 0);
  assert.equal(dom.body.children.length, 0, '池化单探针后 body 无残留');
});

test('__typoraDisableProbeClassCache=true：独立回退 exact probe 键', () => {
  globalThis.__typoraDisableProbeClassCache = true;
  const measure = createTextMeasure();
  measure.measure(STYLE, 'abc', { host: null });
  measure.measure(STYLE, 'Hello world', { host: null });
  const beforeWrappers = globalThis.__typoraMeasureProbe.probeWrappers || 0;
  measure.measure(STYLE, 'New Latin phrase', { host: null });
  const snap = measure.profiler.snapshot();
  assert.equal(snap.probe.classHits, 0);
  assert.equal(snap.probe.classMisses, 0);
  assert.ok((globalThis.__typoraMeasureProbe.probeWrappers || 0) > beforeWrappers, '关闭 class 后按 exact 文本键新建探针');
});

test('probeClass 校准失败：同类样本读数不等 → classRejected，永久回退 exact probe', () => {
  freshDom({
    naturalHeightFor: (text) => (String(text).includes('Hello') ? 18 : 12),
  });
  const measure = createTextMeasure();
  const first = measure.measure(STYLE, 'abc', { host: null });
  assert.equal(first.normalLineHeight, 12);
  const second = measure.measure(STYLE, 'Hello world', { host: null });
  assert.equal(second.normalLineHeight, 18);
  let snap = measure.profiler.snapshot();
  assert.equal(snap.probe.classRejected, 1);
  assert.equal(snap.probe.classHits, 0);
  const beforeWrappers = globalThis.__typoraMeasureProbe.probeWrappers || 0;
  const third = measure.measure(STYLE, 'Hello again', { host: null });
  snap = measure.profiler.snapshot();
  assert.equal(third.normalLineHeight, 18);
  assert.equal(snap.probe.classHits, 0, 'rejected 后永久走 exact');
  assert.ok((globalThis.__typoraMeasureProbe.probeWrappers || 0) > beforeWrappers);
});

test('空白/空样本免 DOM：measure 与 prefetchProbes 都不创建 wrapper，行盒字段退回 canvas 口径', () => {
  const measure = createTextMeasure();
  const empty = measure.measure(STYLE, '', { host: null });
  const blank = measure.measure(STYLE, '   ', { host: null });
  const snap = measure.profiler.snapshot();
  assert.equal(globalThis.__typoraMeasureProbe.probeWrappers || 0, 0, '空白/空不建探针 wrapper');
  assert.equal(dom.body.children.length, 0);
  assert.equal(snap.probe.misses, 0);
  assert.equal(empty.lineAscent, 0);
  assert.equal(empty.lineBoxHeight, 0);
  assert.equal(blank.width, 15);
  assert.equal(blank.trimWidth, 0);
  assert.equal(blank.lineAscent, 0);
  assert.equal(blank.lineBoxHeight, 0);
  const filled = measure.prefetchProbes([
    { style: STYLE, text: '', node: null, options: null },
    { style: STYLE, text: '   ', node: null, options: null },
  ]);
  assert.equal(filled, 0, '空白/空预取不建 DOM');
  assert.equal(globalThis.__typoraMeasureProbe.probeWrappers || 0, 0);
  assert.equal(globalThis.__typoraMeasureProbe.batchCalls, undefined);
});
