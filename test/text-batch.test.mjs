import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeTextDom, FAKE_TEXT_BASE_STYLE } from './helpers/fake-text-dom.mjs';
import { createTextMeasure } from '../src/text/measure.js';
import { resetMeasureSurface } from '../src/text/measure-surface.js';
import { buildRequest, createRustBackend, applyBoxes } from '../src/layout/rust-backend.js';
import { createTextBatchScheduler } from '../src/layout/text-batch.js';
import { createTextRegistry, styleCompactKeyOf, viewportBitsOf } from '../src/layout/text-registry.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { cssStyleOf } from '../src/page/css.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const api = instance.exports;

let dom = null;
function freshDom() {
  if (dom) dom.restore();
  resetMeasureSurface();
  dom = createFakeTextDom();
  globalThis.__typoraMeasureProbe = {};
  for (const key of [
    '__typoraDisableShapingCache', '__typoraDisableFontSignatureV2', '__typoraDisableProbeClassCache',
    '__typoraDisableMeasureProbeBatch', '__typoraDisableTextBatch', '__typoraKernelV2',
    '__typoraDisableKernelV2', '__typoraKernelV2Probe',
  ]) { try { delete globalThis[key]; } catch { /* ignore */ } }
}
beforeEach(() => freshDom());
after(() => {
  if (dom) dom.restore();
  resetMeasureSurface();
});

const VP = { width: 320, height: 240 };
const textNode = (text) => ({ nodeType: 3, tagName: '#text', tag: '#text', text, textContent: text, nodeValue: text, style: {}, children: [], childNodes: [] });
const el = (tag, style, children = []) => ({
  nodeType: 1,
  tagName: tag, tag, style,
  childNodes: children, children, _children: children, text: '',
});
function buildTree() {
  const p1 = el('div', { fontSize: '12px', lineHeight: '18px' }, [textNode('repeat')]);
  const p2 = el('div', { fontSize: '12px', lineHeight: '18px' }, [textNode('repeat')]);
  const span = el('span', {
    display: 'inline-block', fontSize: '16px', lineHeight: 'normal',
    firstLineStyle: { fontSize: '18px', lineHeight: 'normal' },
  }, [textNode('world ')]);
  const hidden = el('div', { display: 'none', fontSize: '14px' }, [textNode('hidden')]);
  const root = el('body', { width: '320px', height: '200px', fontSize: '14px', lineHeight: '20px' }, [
    textNode('Hi '), span, textNode('   '), p1, p2, hidden,
  ]);
  return root;
}

function wrapMeasure(measure, calls) {
  return {
    measure: (...args) => measure.measure(...args),
    advances: (...args) => measure.advances(...args),
    fontSignatureOf: (...args) => measure.fontSignatureOf(...args),
    getMetricsRev: () => measure.getMetricsRev(),
    beginMeasureBatch(requests) {
      calls.begin += 1;
      calls.beginArgs.push(JSON.parse(JSON.stringify(requests.map((r) => ({
        keys: Object.keys(r).sort(),
        text: r.text,
        styleProbe: r.options && r.options.styleProbe === true,
        sample: r.options && r.options.sample,
        requestId: r.requestId,
      })))));
      return measure.beginMeasureBatch(requests);
    },
    prefetchMeasureBatch(misses) {
      calls.prefetch += 1;
      return measure.prefetchMeasureBatch(misses);
    },
    finalizeMeasureBatch(misses) {
      calls.finalize += 1;
      return measure.finalizeMeasureBatch(misses);
    },
  };
}

function baseOptions(measure, extra = {}) {
  return {
    rootFontSize: 16,
    styleOf: (node) => node.style || {},
    firstLineStyleOf: (node) => (node && node.firstLineStyle) || null,
    measure: (style, text, node, opts) => measure.measure(cssStyleOf(style), text, node, opts),
    advances: (style, text, node, opts) => measure.advances(cssStyleOf(style), text, node, opts),
    ...extra,
  };
}

test('TextBatch：defer 模式与同步 buildRequest 逐 bit 等价，每 pass 一次 begin/prefetch/finalize', () => {
  const tree = buildTree();
  const syncMeasure = createTextMeasure();
  const syncReq = buildRequest(tree, VP, baseOptions(syncMeasure));

  const rawMeasure = createTextMeasure();
  const calls = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
  const measure = wrapMeasure(rawMeasure, calls);
  const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP) });
  const scheduler = createTextBatchScheduler({
    measure, textRegistry: registry, prepareStyle: cssStyleOf,
    getMetricsRev: () => rawMeasure.getMetricsRev(),
    getViewportBits: () => viewportBitsOf(VP),
  });
  const batch = scheduler.createBatch();
  const deferReq = buildRequest(tree, VP, baseOptions(measure, { textBatch: batch, deferMeasures: true }));
  const summary = batch.finalize();

  assert.deepEqual(deferReq, syncReq, 'defer 与同步 buildRequest 输出必须完全一致');
  assert.equal(calls.begin, 1);
  assert.equal(calls.prefetch, 1);
  assert.equal(calls.finalize, 1);
  assert.equal(summary.beginCalls, 1);
  assert.equal(summary.prefetchCalls, 1);
  assert.equal(summary.finalizeCalls, 1);
  assert.ok(summary.misses > 0);
  assert.equal(summary.misses, summary.requests);
  for (const req of calls.beginArgs[0]) {
    assert.deepEqual(req.keys, ['node', 'options', 'requestId', 'style', 'text'], '请求对象形状冻结');
  }
  // 重复节点（两个 repeat）在批内去重
  assert.ok(summary.requests < 40, '批内去重应减少唯一请求数');
  const stats = scheduler.stats();
  assert.equal(stats.batches, 1);
  assert.equal(stats.beginCalls, 1);
  assert.equal(stats.prefetchCalls, 1);
  assert.equal(stats.finalizeCalls, 1);
});

test('TextBatch：L2 命中短路（misses=0 不调 prefetch/finalize），输出仍等价', () => {
  const tree = buildTree();
  const rawMeasure = createTextMeasure();
  const calls = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
  const measure = wrapMeasure(rawMeasure, calls);
  const scheduler = createTextBatchScheduler({ measure, prepareStyle: cssStyleOf });
  const firstBatch = scheduler.createBatch();
  const syncMeasure = createTextMeasure();
  const syncReq = buildRequest(tree, VP, baseOptions(syncMeasure));
  const first = buildRequest(tree, VP, baseOptions(measure, { textBatch: firstBatch, deferMeasures: true }));
  firstBatch.finalize();
  assert.deepEqual(first, syncReq);
  assert.equal(calls.prefetch, 1);
  assert.equal(calls.finalize, 1);

  const secondBatch = scheduler.createBatch();
  const second = buildRequest(tree, VP, baseOptions(measure, { textBatch: secondBatch, deferMeasures: true }));
  const secondSummary = secondBatch.finalize();
  assert.deepEqual(second, syncReq);
  assert.equal(calls.begin, 2);
  assert.equal(calls.prefetch, 1, 'L2 全命中不得再调 prefetch');
  assert.equal(calls.finalize, 1, 'L2 全命中不得再调 finalize');
  assert.equal(secondSummary.misses, 0);
  assert.ok(secondSummary.beginHits > 0);
  assert.equal(secondSummary.prefetchCalls, 0);
  assert.equal(secondSummary.finalizeCalls, 0);
});

test('TextBatch：preload 命中短路（零 measure 调用）并返回 preload 结果', () => {
  const rawMeasure = createTextMeasure();
  const style = { ...FAKE_TEXT_BASE_STYLE, fontSize: '16px', lineHeight: '20px' };
  const css = cssStyleOf(style);
  const sig = rawMeasure.fontSignatureOf(css);
  const metrics = rawMeasure.measure(css, 'AB', null);
  const advances = rawMeasure.advances(css, 'AB', null);
  const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP) });
  const pre = registry.preload([{
    fontKey: sig.key,
    styleCompactKey: styleCompactKeyOf(css),
    text: 'AB',
    variant: sig.variant,
    viewportBits: viewportBitsOf(VP),
    metricsRev: rawMeasure.getMetricsRev(),
    metrics,
    advances,
  }]);
  assert.equal(pre.accepted, 1);
  const calls = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
  const measure = wrapMeasure(rawMeasure, calls);
  const scheduler = createTextBatchScheduler({
    measure, textRegistry: registry, prepareStyle: cssStyleOf,
    getMetricsRev: () => rawMeasure.getMetricsRev(),
    getViewportBits: () => viewportBitsOf(VP),
  });
  const batch = scheduler.createBatch();
  const slotM = batch.request(style, 'AB', null, {}, 'metrics');
  const slotA = batch.request(style, 'AB', null, {}, 'advances');
  const summary = batch.finalize();
  assert.equal(summary.preloadHits, 1);
  assert.equal(summary.beginCalls, 0);
  assert.equal(calls.begin, 0);
  assert.equal(calls.prefetch, 0);
  assert.equal(calls.finalize, 0);
  assert.equal(slotM.result.source, 'preload');
  assert.equal(slotA.result.source, 'preload');
  assert.deepEqual(slotM.result.metrics, metrics);
  assert.deepEqual(slotM.result.advances, advances);
});

test('TextBatch：无请求/全空批零调用；finalize 异常不静默填 0；开关回退', () => {
  const rawMeasure = createTextMeasure();
  const calls = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
  const measure = wrapMeasure(rawMeasure, calls);
  const scheduler = createTextBatchScheduler({ measure, prepareStyle: cssStyleOf });
  const empty = scheduler.createBatch();
  const emptySummary = empty.finalize();
  assert.equal(emptySummary.requests, 0);
  assert.equal(calls.begin + calls.prefetch + calls.finalize, 0);
  assert.equal(scheduler.stats().batches, 0);

  const brokenMeasure = {
    ...measure,
    beginMeasureBatch() { return { hits: [], misses: [{ requestId: 1, style: {}, text: 'x', node: null, options: {} }] }; },
    prefetchMeasureBatch() { return { prefetched: 0, probes: 0 }; },
    finalizeMeasureBatch() { return []; },
  };
  const broken = createTextBatchScheduler({ measure: brokenMeasure, prepareStyle: cssStyleOf });
  const b = broken.createBatch();
  b.request(FAKE_TEXT_BASE_STYLE, 'x', null, {}, 'metrics');
  assert.throws(() => b.finalize(), /missing batch result/);

  // __typoraDisableTextBatch=true 时 rust-backend observer 不走 batch（stats 保持 0），输出与启用时逐盒一致
  const treeA = buildTree();
  const treeB = buildTree();
  const runBackend = (tree, disabled) => {
    const m = createTextMeasure();
    const schedCalls = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
    const mw = wrapMeasure(m, schedCalls);
    const reg = createTextRegistry({ viewportBits: viewportBitsOf(VP) });
    const kernel = createWasmKernel(api, { textRegistry: reg, getMetricsRev: () => m.getMetricsRev() });
    const scheduler = createTextBatchScheduler({
      measure: mw, textRegistry: reg, prepareStyle: cssStyleOf,
      getMetricsRev: () => m.getMetricsRev(), getViewportBits: () => viewportBitsOf(VP),
    });
    globalThis.__typoraKernelV2 = true;
    globalThis.__typoraDisableTextBatch = disabled;
    const backend = createRustBackend({
      kernel,
      measure: (style, text, node, opts) => mw.measure(cssStyleOf(style), text, node, opts),
      advances: (style, text, node, opts) => mw.advances(cssStyleOf(style), text, node, opts),
      styleOf: (node) => node.style || {},
      firstLineStyleOf: (node) => (node && node.firstLineStyle) || null,
      rootFontSize: 16,
      treeObserver: { takeInvalidations: () => [] },
      textBatch: scheduler,
    });
    backend.mount(tree);
    assert.equal(backend.compute(VP), true);
    const layouts = [];
    const walk = (node) => {
      if (!node) return;
      if (node.layout) layouts.push([node.layout.x, node.layout.y, node.layout.w, node.layout.h]);
      for (const child of node.childNodes || []) if (child.nodeType === 1) walk(child);
    };
    walk(tree);
    return { layouts, stats: scheduler.stats(), calls: schedCalls };
  };
  const enabled = runBackend(treeA, false);
  delete globalThis.__typoraDisableTextBatch;
  const disabled = runBackend(treeB, true);
  delete globalThis.__typoraDisableTextBatch;
  delete globalThis.__typoraKernelV2;
  assert.ok(enabled.stats.batches >= 1, '默认 observer 走 TextBatch');
  assert.ok(enabled.calls.begin >= 1);
  assert.equal(disabled.stats.batches, 0, '回退开关下不建 batch');
  assert.equal(disabled.calls.begin, 0, '回退开关下零 begin 调用');
  assert.deepEqual(disabled.layouts, enabled.layouts, '开关回退与默认输出逐盒一致');
});


test('TextBatch 版本失效闭环：rev 0→1 preload 失效拒绝、批结果新 rev、旧缓存不命中', () => {
  const rawMeasure = createTextMeasure();
  const style = { ...FAKE_TEXT_BASE_STYLE, fontSize: '16px', lineHeight: '20px' };
  const css = cssStyleOf(style);
  const sig = rawMeasure.fontSignatureOf(css);
  const metrics = rawMeasure.measure(css, 'AB', null);
  const advances = rawMeasure.advances(css, 'AB', null);
  const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP) });
  const events = [];
  rawMeasure.onMetricsRevChange((rev, meta) => {
    events.push({ rev, reason: meta.reason });
    registry.setMetricsRev(rev, meta.reason);
  });
  const preloadEntry = {
    fontKey: sig.key, styleCompactKey: styleCompactKeyOf(css), text: 'AB',
    variant: sig.variant, viewportBits: viewportBitsOf(VP),
    metricsRev: rawMeasure.getMetricsRev(), metrics, advances,
  };
  assert.equal(registry.preload([preloadEntry]).accepted, 1);
  const calls = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
  const wrapped = wrapMeasure(rawMeasure, calls);
  const scheduler = createTextBatchScheduler({
    measure: wrapped, textRegistry: registry, prepareStyle: cssStyleOf,
    getMetricsRev: () => rawMeasure.getMetricsRev(),
    getViewportBits: () => viewportBitsOf(VP),
  });
  const first = scheduler.createBatch();
  const firstSlot = first.request(style, 'AB', null, {}, 'both');
  const firstSummary = first.finalize();
  assert.equal(firstSummary.preloadHits, 1, 'rev0 preload 命中');
  assert.equal(firstSummary.beginCalls, 0);
  assert.equal(firstSlot.result.source, 'preload');
  assert.equal(firstSlot.result.metricsRev, 0);

  rawMeasure.invalidateFontMetrics('fonts-ready');
  assert.deepEqual(events, [{ rev: 1, reason: 'fonts-ready' }]);
  assert.equal(registry.stats().metricsRev, 1);
  assert.equal(registry.stats().preloadEntries, 0, 'setMetricsRev 清理旧 revision preload');
  const stale = registry.preload([preloadEntry]);
  assert.equal(stale.accepted, 0);
  assert.equal(stale.rejected, 1);
  assert.equal(registry.stats().preloadRejectedByReason['stale-metrics-rev'], 1, '旧 revision preload 必须拒绝');
  assert.equal(registry.lookupPreload({ ...preloadEntry, metricsRev: 0 }), null);

  const second = scheduler.createBatch();
  const secondSlot = second.request(style, 'AB', null, {}, 'both');
  const secondSummary = second.finalize();
  assert.equal(secondSummary.preloadHits, 0);
  assert.equal(secondSummary.beginCalls, 1, 'preload 拒绝后回退 measure.beginMeasureBatch');
  assert.ok(secondSummary.misses >= 1);
  assert.equal(secondSlot.result.source, 'measure-batch');
  assert.equal(secondSlot.result.metricsRev, 1);
  assert.equal(calls.begin, 1);
  assert.equal(calls.finalize, 1);

  // 同 payload + 新 rev 的 TextBundle 分配新 TextId
  const bundle0 = { text: 'AB', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 };
  const bundle1 = { text: 'AB', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 1 };
  const id0 = registry.internBundle(bundle0);
  const id1 = registry.internBundle(bundle1);
  assert.notEqual(id0.textId, id1.textId, 'metrics_rev 变化必须分配新 TextId');
  // 旧 revision 再 preload 仍拒绝；新 revision 才接受
  assert.equal(registry.preload([{ ...preloadEntry, metricsRev: 1, metrics: { ...metrics }, advances: [...advances] }]).accepted, 1);
});

test('TextBatch：跨批复用 style/font meta 缓存，同一 style 对象不再重复 fontSignatureOf', () => {
  const tree = buildTree();
  const rawMeasure = createTextMeasure();
  let sigCalls = 0;
  const measure = {
    measure: (...args) => rawMeasure.measure(...args),
    advances: (...args) => rawMeasure.advances(...args),
    fontSignatureOf: (...args) => { sigCalls += 1; return rawMeasure.fontSignatureOf(...args); },
    getMetricsRev: () => rawMeasure.getMetricsRev(),
    beginMeasureBatch: (...args) => rawMeasure.beginMeasureBatch(...args),
    prefetchMeasureBatch: (...args) => rawMeasure.prefetchMeasureBatch(...args),
    finalizeMeasureBatch: (...args) => rawMeasure.finalizeMeasureBatch(...args),
  };
  const scheduler = createTextBatchScheduler({ measure, prepareStyle: cssStyleOf });
  const first = scheduler.createBatch();
  buildRequest(tree, VP, baseOptions(measure, { textBatch: first, deferMeasures: true }));
  first.finalize();
  const afterFirst = sigCalls;
  assert.ok(afterFirst > 0, '首对应为每个 style 对象计算 fontSignature');
  const second = scheduler.createBatch();
  buildRequest(tree, VP, baseOptions(measure, { textBatch: second, deferMeasures: true }));
  second.finalize();
  assert.equal(sigCalls, afterFirst, '跨批 meta 缓存命中不得重复计算 fontSignature');
});
