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
    '__typoraDisableProbeClassCache', '__typoraDisableMeasureProbeBatch', '__typoraMeasureProfiler', '__typoraDisablePrefixWidthCache',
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

function a2CountedStyle(counter, stretchValue, extra = {}) {
  const style = { ...FAKE_TEXT_BASE_STYLE, fontSize: '14px', lineHeight: '20px', ...extra };
  Object.defineProperty(style, 'fontStretch', {
    enumerable: false,
    configurable: true,
    get() {
      counter.reads += 1;
      return typeof stretchValue === 'function' ? stretchValue() : stretchValue;
    },
  });
  return style;
}
function a2PlainStyle(stretchValue = '100%', extra = {}) {
  return { ...FAKE_TEXT_BASE_STYLE, fontSize: '14px', lineHeight: '20px', fontStretch: stretchValue, ...extra };
}
function a2RunBatch(measure, requests) {
  const phase1 = measure.beginMeasureBatch(requests);
  const phase2 = measure.prefetchMeasureBatch(phase1.misses);
  const phase3 = measure.finalizeMeasureBatch(phase1.misses);
  return { phase1, phase2, phase3 };
}

test('A2：批内签名复用计数与直接测宽等价（单请求/同对象多请求/不同签名）', () => {
  const counter = { reads: 0 };
  const styleA = a2CountedStyle(counter, '100%');

  const measure1 = createTextMeasure();
  const ref1 = createTextMeasure();
  const ref1Metrics = ref1.measure(a2PlainStyle('100%'), '2:58', null, {});
  const ref1Adv = ref1.advances(a2PlainStyle('100%'), '2:58', null, {});
  counter.reads = 0;
  const single = a2RunBatch(measure1, [{ requestId: 't1', style: styleA, text: '2:58', node: null, options: {} }]);
  assert.equal(counter.reads, 1, '单请求批内签名应只算 1 次（基线 7→1）');
  assert.equal(single.phase3.length, 1);
  assert.equal(JSON.stringify(single.phase3[0].metrics), JSON.stringify(ref1Metrics));
  assert.deepEqual(single.phase3[0].advances, ref1Adv);

  const measure2 = createTextMeasure();
  const ref2 = createTextMeasure();
  const texts = ['2:58', '12:59'];
  const refs2 = texts.map((text) => ({
    metrics: ref2.measure(a2PlainStyle('100%'), text, null, {}),
    advances: ref2.advances(a2PlainStyle('100%'), text, null, {}),
  }));
  counter.reads = 0;
  const dual = a2RunBatch(measure2, texts.map((text, index) => ({
    requestId: 'd' + index, style: styleA, text, node: null, options: {},
  })));
  assert.equal(counter.reads, 1, '同一 style 对象多请求批内只应算 1 次签名（基线 15→1）');
  assert.equal(dual.phase3.length, 2);
  assert.equal(dual.phase3[0].fontSigId, dual.phase3[1].fontSigId);
  for (let index = 0; index < texts.length; index += 1) {
    assert.equal(JSON.stringify(dual.phase3[index].metrics), JSON.stringify(refs2[index].metrics), 'metrics ' + texts[index]);
    assert.deepEqual(dual.phase3[index].advances, refs2[index].advances, 'advances ' + texts[index]);
  }

  const counterB = { reads: 0 };
  const styleB = a2CountedStyle(counterB, '125%', { fontSize: '20px' });
  const measure3 = createTextMeasure();
  const ref3 = createTextMeasure();
  const ref3MetricsA = ref3.measure(a2PlainStyle('100%'), 'same', null, {});
  const ref3MetricsB = ref3.measure(a2PlainStyle('125%', { fontSize: '20px' }), 'same', null, {});
  counter.reads = 0;
  counterB.reads = 0;
  const mixed = a2RunBatch(measure3, [
    { requestId: 'm1', style: styleA, text: 'same', node: null, options: {} },
    { requestId: 'm2', style: styleB, text: 'same', node: null, options: {} },
  ]);
  assert.equal(counter.reads + counterB.reads, 2, '两个不同签名各算 1 次，不得串扰复用');
  assert.equal(mixed.phase3.length, 2);
  assert.notEqual(mixed.phase3[0].fontSigId, mixed.phase3[1].fontSigId);
  assert.equal(JSON.stringify(mixed.phase3[0].metrics), JSON.stringify(ref3MetricsA));
  assert.equal(JSON.stringify(mixed.phase3[1].metrics), JSON.stringify(ref3MetricsB));
});

test('A2：styleProbe/textTransform/host 非空/禁用路径等价，invalidate/clear/样式变更后重算', () => {
  const runCompare = (label, style, counter, text, options, node, refStyle) => {
    const measure = createTextMeasure();
    const ref = createTextMeasure();
    const before = counter ? counter.reads : 0;
    const out = a2RunBatch(measure, [{ requestId: label, style, text, node, options }]);
    const reads = counter ? counter.reads - before : null;
    const expectedMetrics = ref.measure(refStyle, text, node, options);
    const expectedAdvances = ref.advances(refStyle, text, node, options);
    assert.equal(JSON.stringify(out.phase3[0].metrics), JSON.stringify(expectedMetrics), label + ' metrics');
    assert.deepEqual(out.phase3[0].advances, expectedAdvances, label + ' advances');
    return reads;
  };

  // styleProbe 的 probeStyleKey 本身会读取所有 font 长属性（含 fontStretch），
  // 因此该分支只断言等价，不把 getter 次数冒充签名计数。
  const styleProbeStyle = a2CountedStyle({ reads: 0 }, '100%');
  runCompare('styleProbe', styleProbeStyle, null, 'Hello', { styleProbe: true }, null, a2PlainStyle('100%'));

  const c2 = { reads: 0 };
  const transformStyle = a2CountedStyle(c2, '100%', { textTransform: 'uppercase' });
  assert.equal(runCompare('textTransform', transformStyle, c2, 'abc', {}, null, a2PlainStyle('100%', { textTransform: 'uppercase' })), 1);

  const host = document.createElement('div');
  document.body.appendChild(host);
  try {
    const c3 = { reads: 0 };
    const hostStyle = a2CountedStyle(c3, '100%');
    assert.equal(runCompare('host', hostStyle, c3, 'Hello', {}, { host }, a2PlainStyle('100%')), 1);
  } finally {
    try { host.remove(); } catch { /* ignore */ }
  }

  globalThis.__typoraDisableShapingCache = true;
  try {
    const c4 = { reads: 0 };
    const disabledCacheStyle = a2CountedStyle(c4, '100%');
    assert.equal(runCompare('disableShapingCache', disabledCacheStyle, c4, '2:58', {}, null, a2PlainStyle('100%')), 1);
  } finally {
    delete globalThis.__typoraDisableShapingCache;
  }

  globalThis.__typoraDisableFontSignatureV2 = true;
  try {
    const c5 = { reads: 0 };
    const disabledSigStyle = a2CountedStyle(c5, '100%');
    runCompare('disableFontSignatureV2', disabledSigStyle, c5, 'Hello', {}, null, a2PlainStyle('100%'));
  } finally {
    delete globalThis.__typoraDisableFontSignatureV2;
  }

  const invCounter = { reads: 0 };
  let stretchValue = '100%';
  const mutableStyle = a2CountedStyle(invCounter, () => stretchValue);
  const measure = createTextMeasure();
  const req = { requestId: 'inv', style: mutableStyle, text: '2:58', node: null, options: {} };
  invCounter.reads = 0;
  const first = a2RunBatch(measure, [req]);
  assert.equal(invCounter.reads, 1);
  assert.equal(first.phase3[0].metricsRev, 0);
  const firstMetrics = JSON.stringify(first.phase3[0].metrics);
  const firstAdvances = first.phase3[0].advances.slice();
  const firstSigId = first.phase3[0].fontSigId;

  const inv = measure.invalidateFontMetrics('a2-invalidate');
  assert.equal(inv.metricsRev, 1);
  assert.equal(measure.getMetricsRev(), 1);
  invCounter.reads = 0;
  const second = a2RunBatch(measure, [req]);
  assert.equal(invCounter.reads, 1, 'invalidateFontMetrics 后新批必须重算 meta');
  assert.equal(second.phase3[0].metricsRev, 1);
  assert.equal(second.phase3[0].fontSigId, firstSigId);
  assert.equal(JSON.stringify(second.phase3[0].metrics), firstMetrics, 'invalidate 后数值等价');
  assert.deepEqual(second.phase3[0].advances, firstAdvances);

  stretchValue = '125%';
  invCounter.reads = 0;
  const third = a2RunBatch(measure, [req]);
  assert.equal(invCounter.reads, 1, '跨批样式变更后必须重新计算 meta');
  assert.notEqual(third.phase3[0].fontSigId, second.phase3[0].fontSigId, 'fontStretch 变化必须得到不同 fontSigId');
  const refAfter = createTextMeasure();
  assert.equal(JSON.stringify(third.phase3[0].metrics), JSON.stringify(refAfter.measure(a2PlainStyle('125%'), '2:58', null, {})));

  measure.clear();
  assert.equal(measure.getMetricsRev(), 2);
  invCounter.reads = 0;
  const fourth = a2RunBatch(measure, [req]);
  assert.equal(invCounter.reads, 1, 'clear 后新批必须重算 meta');
  assert.equal(fourth.phase3[0].metricsRev, 2);
  assert.deepEqual(fourth.phase3[0].advances, third.phase3[0].advances);
});

test('A2：非法 fontSig 被拒绝并回退 styleMetaOf，输出与直接测宽一致', () => {
  const counter = { reads: 0 };
  const style = a2CountedStyle(counter, '100%');
  const measure = createTextMeasure();
  const req = { requestId: 'bad-sig', style, text: '2:58', node: null, options: {} };
  Object.defineProperty(req, 'fontSig', {
    value: { key: 'bogus' },
    enumerable: false,
    configurable: true,
  });
  counter.reads = 0;
  const out = a2RunBatch(measure, [req]);
  assert.equal(counter.reads, 1, '非法 fontSig 应回退 styleMetaOf 且批内只算 1 次');
  const ref = createTextMeasure();
  const plain = a2PlainStyle('100%');
  assert.equal(JSON.stringify(out.phase3[0].metrics), JSON.stringify(ref.measure(plain, '2:58', null, {})));
  assert.deepEqual(out.phase3[0].advances, ref.advances(plain, '2:58', null, {}));
});
test('A3：批处理 timer 序列共享前缀宽（3 事件 ctx 6 vs 15），与开关关闭逐字段等价', () => {
  delete globalThis.__typoraDisablePrefixWidthCache;
  const reqs = ['2:58', '2:57', '2:56'].map((text, index) => ({
    requestId: 'a3-t' + index, style: STYLE_A, text, node: null, options: {},
  }));
  const measure = createTextMeasure({ domProbes: false });
  measure.measure(STYLE_A, 'seed', { host: null });
  measure.advances(STYLE_A, 'seed', { host: null });
  const before = measure.profiler.snapshot();
  const phase1 = measure.beginMeasureBatch(reqs);
  assert.equal(phase1.misses.length, 3);
  const phase2 = measure.prefetchMeasureBatch(phase1.misses);
  assert.equal(phase2.prefetched, 3);
  const results = measure.finalizeMeasureBatch(phase1.misses);
  const after = measure.profiler.snapshot();
  assert.equal(after.ctx.measureTextCalls - before.ctx.measureTextCalls, 6, '首项 4 + 后续每项 1');
  assert.ok(measure.shapingCache.prefixWidth.entries >= 4, '批处理写入前缀宽缓存');

  globalThis.__typoraDisablePrefixWidthCache = true;
  try {
    const legacy = createTextMeasure({ domProbes: false });
    legacy.measure(STYLE_A, 'seed', { host: null });
    legacy.advances(STYLE_A, 'seed', { host: null });
    const legacyBefore = legacy.profiler.snapshot();
    const lp1 = legacy.beginMeasureBatch(reqs);
    legacy.prefetchMeasureBatch(lp1.misses);
    const legacyResults = legacy.finalizeMeasureBatch(lp1.misses);
    const legacyAfter = legacy.profiler.snapshot();
    assert.equal(legacyAfter.ctx.measureTextCalls - legacyBefore.ctx.measureTextCalls, 15, '关闭前缀缓存回退 3×5');
    assert.equal(legacy.shapingCache.prefixWidth.entries, 0, '开关关闭不写前缀缓存');
    for (let index = 0; index < reqs.length; index += 1) {
      assert.equal(JSON.stringify(results[index].metrics), JSON.stringify(legacyResults[index].metrics), 'metrics ' + reqs[index].text);
      assert.deepEqual(results[index].advances, legacyResults[index].advances, 'advances ' + reqs[index].text);
    }
  } finally {
    delete globalThis.__typoraDisablePrefixWidthCache;
  }
});
