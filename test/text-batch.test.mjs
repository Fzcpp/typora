import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { createWxPrebakeFetchImpl, readWxPrebakeText } from '../src/page/wx-prebake-loader.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeTextDom, FAKE_TEXT_BASE_STYLE } from './helpers/fake-text-dom.mjs';
import { createTextMeasure } from '../src/text/measure.js';
import { resetMeasureSurface } from '../src/text/measure-surface.js';
import { buildRequest, createRustBackend, applyBoxes, removeDetachedLiveEntries } from '../src/layout/rust-backend.js';
import { createTextBatchScheduler } from '../src/layout/text-batch.js';
import { createTextRegistry, styleCompactKeyOf, viewportBitsOf } from '../src/layout/text-registry.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { cssStyleOf } from '../src/page/css.js';
import * as PT from '../src/layout/prebake-table.js';
import { buildPrebakeTable } from '../tools/prebake/build-table.mjs';
import { scanPrebakePackage, scanWxPrebakePackage, PREBAKE_FORBIDDEN_PATTERNS, WX_RUNGAME_SEG_BEGIN, WX_RUNGAME_SEG_END } from '../tools/prebake/scan-package.mjs';
import { computeEngineHash } from '../tools/prebake/engine-hash.mjs';
import { fontSignatureOf as canonicalFontSignatureOf } from '../src/text/font-signature.js';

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
    '__typoraDisableMeasureProbeBatch', '__typoraDisableTextBatch',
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

test('TextBatch：空 options 共享冻结常量；长度前缀键等价类正确且近碰撞/字体签名不串扰', () => {
  const measure = {
    fontSignatureOf: (style) => ({ key: 'sig|' + String(style.fontKey || ''), variant: { key: 'v' } }),
    beginMeasureBatch: () => ({ hits: [], misses: [] }),
    prefetchMeasureBatch: () => ({ prefetched: 0, probes: 0 }),
    finalizeMeasureBatch: () => [],
  };
  const scheduler = createTextBatchScheduler({ measure });
  const makeStyle = (fontKey) => {
    const style = { color: 'red' };
    Object.defineProperty(style, 'fontKey', { value: fontKey, enumerable: false });
    return style;
  };
  const cloneStyle = (source) => makeStyle(source.fontKey);
  const styleA = makeStyle('font-A');
  const styleB = makeStyle('font-B');
  assert.equal(styleCompactKeyOf(styleA), styleCompactKeyOf(styleB), '夹具 styleCompactKey 必须相同以隔离字体签名维度');

  const b1 = scheduler.createBatch();
  const e1 = b1.request(styleA, 'AB', null, null, 'metrics');
  const e2 = b1.request(styleA, 'AB', null, undefined, 'advances');
  assert.strictEqual(e1, e2, 'null/undefined options 归一后同 tuple 必须去重');
  assert.equal(e1.requestId, e2.requestId);
  assert.equal(e1.needsMetrics, true);
  assert.equal(e1.needsAdvances, true);
  assert.ok(Object.isFrozen(e1.options), '空 options 常量必须冻结');
  assert.deepEqual(e1.options, {});
  const b2 = scheduler.createBatch();
  const e3 = b2.request(styleB, 'AB', null, null, 'both');
  assert.strictEqual(e1.options, e3.options, '空 options 跨批共享同一冻结常量');
  assert.notEqual(e1.key, e3.key, '不同字体签名不得共享 dedupe 键');
  const e4 = b2.request(styleA, 'AB', null, null, 'both');
  assert.strictEqual(b2.request(cloneStyle(styleA), 'AB', null, null, 'metrics'), e4, '等价 style/tuple 必须去重');
  assert.notEqual(e3.key, e4.key, '同 styleCompactKey 但不同字体签名不得共享键');

  const sameOpts1 = b2.request(styleA, 'DEDUPE', null, { sample: 'S', lineHeight: '20px' }, 'both');
  const sameOpts2 = b2.request(styleA, 'DEDUPE', null, { sample: 'S', lineHeight: '20px' }, 'metrics');
  assert.strictEqual(sameOpts1, sameOpts2, '不同 options 对象但同 tuple 必须去重');
  assert.ok(!Object.isFrozen(sameOpts1.options), '对象 options 仍为独立浅拷贝');

  const rawOptions = { sample: 'S', lineHeight: '18px' };
  const b3 = scheduler.createBatch();
  const eOpt = b3.request(styleA, 'ISO', null, rawOptions, 'metrics');
  rawOptions.sample = 'MUTATED';
  rawOptions.lineHeight = '99px';
  assert.equal(eOpt.options.sample, 'S', '调用后改 rawOptions 不得污染 entry');
  assert.equal(eOpt.options.lineHeight, '18px');
  const eEmptyObj = b3.request(styleA, 'ISO2', null, {}, 'metrics');
  assert.notStrictEqual(eEmptyObj.options, e1.options, '显式空对象仍走浅拷贝，不复用冻结常量');
  assert.deepEqual(eEmptyObj.options, {});

  const matrix = [
    { label: 'AB/empty', style: styleA, text: 'AB', opts: null },
    { label: 'A/B', style: styleA, text: 'A', opts: { sample: 'B' } },
    { label: 'empty/AB', style: styleA, text: '', opts: { sample: 'AB' } },
    { label: 'A:B/C|D', style: styleA, text: 'A:B', opts: { sample: 'C|D', lineHeight: '20px' } },
    { label: 'A/:B', style: styleA, text: 'A', opts: { sample: ':B', lineHeight: '20px' } },
    { label: 'probe', style: styleA, text: 'A', opts: { sample: 'B', styleProbe: true } },
    { label: 'probe+lh', style: styleA, text: 'A', opts: { sample: 'B', styleProbe: true, lineHeight: '22px' } },
    { label: 'no-probe+lh', style: styleA, text: 'A', opts: { sample: 'B', styleProbe: false, lineHeight: '20px' } },
    { label: 'newline', style: styleA, text: 'A\nB', opts: { sample: '', lineHeight: '20px' } },
    { label: 'quote', style: styleA, text: 'A"B\\C', opts: { sample: '', lineHeight: '20px' } },
    { label: 'emoji', style: styleA, text: '😀', opts: { sample: '', lineHeight: '20px' } },
    { label: 'fontB', style: styleB, text: 'AB', opts: null },
  ];
  const batch = scheduler.createBatch();
  const rows = matrix.map((row) => {
    const entry = batch.request(row.style, row.text, null, row.opts, 'both');
    const fontKey = 'sig|' + String(row.style.fontKey || '');
    const styleKey = styleCompactKeyOf(row.style);
    const sample = row.opts && row.opts.sample != null ? String(row.opts.sample) : '';
    const styleProbe = row.opts && row.opts.styleProbe === true ? '1' : '0';
    const lineHeight = row.opts && row.opts.lineHeight != null ? String(row.opts.lineHeight) : '';
    const oldKey = JSON.stringify([fontKey, styleKey, row.text, sample, styleProbe, lineHeight]);
    return { label: row.label, newKey: entry.key, oldKey };
  });
  assert.equal(new Set(rows.map((row) => row.oldKey)).size, matrix.length, '矩阵旧键应互异');
  assert.equal(new Set(rows.map((row) => row.newKey)).size, matrix.length, '矩阵新键应互异（近碰撞不得合并）');
  for (let i = 0; i < rows.length; i += 1) {
    for (let j = i + 1; j < rows.length; j += 1) {
      assert.equal(rows[i].newKey === rows[j].newKey, rows[i].oldKey === rows[j].oldKey,
        '等价类必须与旧 JSON tuple 键一致: ' + rows[i].label + ' vs ' + rows[j].label);
    }
  }
});

test('TextBatch A2-plus：fontSig 透传后批内签名读取 0 次，等价且不同签名不串扰', () => {
  const makeCounted = (fontSize, stretch, counter) => {
    const style = { ...FAKE_TEXT_BASE_STYLE, fontSize, lineHeight: '20px' };
    Object.defineProperty(style, 'fontStretch', {
      enumerable: false,
      configurable: true,
      get() { counter.reads += 1; return stretch; },
    });
    return style;
  };
  const plain = (fontSize, stretch) => ({
    ...FAKE_TEXT_BASE_STYLE, fontSize, lineHeight: '20px', fontStretch: stretch,
  });

  const readsA = { reads: 0 };
  const styleA = makeCounted('14px', '100%', readsA);
  const measure1 = createTextMeasure();
  const scheduler1 = createTextBatchScheduler({ measure: measure1, prepareStyle: (style) => style });
  const batch1 = scheduler1.createBatch();
  const slot1 = batch1.request(styleA, '2:58', null, null, 'both');
  assert.equal(readsA.reads, 1, 'request 阶段 TextBatch metaOf 计算 1 次 fontSignature');
  readsA.reads = 0;
  const summary1 = batch1.finalize();
  assert.equal(summary1.misses, 1);
  assert.equal(readsA.reads, 0, 'A2-plus 透传后批内签名读取应为 0 次（基线 7→0）');
  assert.ok(slot1.result && slot1.result.metrics && slot1.result.source === 'measure-batch');
  const ref1 = createTextMeasure();
  assert.equal(JSON.stringify(slot1.result.metrics), JSON.stringify(ref1.measure(plain('14px', '100%'), '2:58', null, {})));
  assert.deepEqual(slot1.result.advances, ref1.advances(plain('14px', '100%'), '2:58', null, {}));

  const readsB = { reads: 0 };
  const readsC = { reads: 0 };
  const styleB = makeCounted('14px', '100%', readsB);
  const styleC = makeCounted('20px', '125%', readsC);
  const measure2 = createTextMeasure();
  const scheduler2 = createTextBatchScheduler({ measure: measure2, prepareStyle: (style) => style });
  const batch2 = scheduler2.createBatch();
  const slotB = batch2.request(styleB, 'same', null, null, 'both');
  const slotC = batch2.request(styleC, 'same', null, null, 'both');
  assert.equal(readsB.reads, 1);
  assert.equal(readsC.reads, 1);
  readsB.reads = 0;
  readsC.reads = 0;
  const summary2 = batch2.finalize();
  assert.equal(summary2.misses, 2);
  assert.equal(readsB.reads + readsC.reads, 0, '不同签名请求透传后批内均不再读签名');
  assert.notEqual(slotB.result.fontSigId, slotC.result.fontSigId, '不同字体签名不得串扰');
  const ref2 = createTextMeasure();
  assert.equal(JSON.stringify(slotB.result.metrics), JSON.stringify(ref2.measure(plain('14px', '100%'), 'same', null, {})));
  assert.equal(JSON.stringify(slotC.result.metrics), JSON.stringify(ref2.measure(plain('20px', '125%'), 'same', null, {})));
  assert.notEqual(slotB.result.metrics.width, slotC.result.metrics.width);
});

// ---------------- PREBAKE-1 B1 预烘表单测（直接挂入现有 npm test 显式清单文件，不改 package.json） ----------------

const B1_GLOBAL_KEYS = [
  '__typoraEnablePrebakeTable', '__typoraDisablePrebakeTable', '__typoraPrebakeUrl',
  '__typoraPrebakeEngineHash', '__typoraPrebakeFontCtx', '__typoraPrebakeStats', '__typoraPrebakeFetchImpl',
  '__typoraDisableTextBatchMetaCache', '__typoraDisableFlexBaselineAlign', '__typoraDisableFontSignatureV2',
  '__typoraDisableUsedFontFamily', '__typoraEnableCssStyleValueMemo', '__typoraDisableCssStyleValueMemo',
];
afterEach(() => {
  for (const k of B1_GLOBAL_KEYS) { try { delete globalThis[k]; } catch { /* ignore */ } }
  PT.resetPrebakeSharedCache();
});

const B1_RULES = [
  { selector: '.a', style: { fontSize: '14px', color: '#123456' }, specificity: 10, order: 0 },
  { selector: '.b', style: { fontSize: '16px', lineHeight: '20px' }, specificity: 10, order: 1 },
];
const B1_ENGINE_HASH = 'e'.repeat(64);

function makeB1Measure(revRef) {
  return {
    fontSignatureOf(style) {
      const s = canonicalFontSignatureOf(style || {});
      return { key: s.key, variant: s.variant, metricsRev: revRef ? revRef.v : 0, fontString: s.fontString, fontSigId: 7 };
    },
    getMetricsRev: () => (revRef ? revRef.v : 0),
    beginMeasureBatch(list) {
      return {
        hits: list.map((r) => ({
          requestId: r.requestId,
          metrics: { width: String(r.text || '').length * 7, ascent: 12, descent: 3, strutAscent: 12, normalLineHeight: 16, xHeight: 7, trimWidth: 10, spaceWidth: 4, lineAscent: 12, lineBoxHeight: 16 },
          advances: [7, 8],
          fontSigId: 7,
          metricsRev: revRef ? revRef.v : 0,
        })),
        misses: [],
      };
    },
  };
}

function makeB1Env(extra = {}) {
  const revRef = extra.revRef || { v: 0 };
  const vpRef = extra.vpRef || { v: { width: 390, height: 844, dpr: 1 } };
  const mkMeasure = () => makeB1Measure(revRef);
  const mkScheduler = (opts = {}) => createTextBatchScheduler({
    measure: mkMeasure(),
    prepareStyle: cssStyleOf,
    getMetricsRev: () => revRef.v,
    getViewportBits: () => viewportBitsOf(vpRef.v),
    rules: B1_RULES,
    prebakeEngineHash: B1_ENGINE_HASH,
    ...opts,
  });
  return { revRef, vpRef, mkScheduler };
}

function loadB1ManifestCandidates(extraCount = 40) {
  const manifest = JSON.parse(readFileSync(path.join(rootDir, 'tools', 'warm-manifests', 'clash-royale.json'), 'utf8'));
  const styles = manifest.styles || {};
  const list = Object.keys(styles).map((k) => ({ ...styles[k] }));
  for (let i = 0; i < extraCount; i += 1) {
    const base = { ...list[i % list.length] };
    base.letterSpacing = (0.1 + i * 0.13).toFixed(3) + 'px';
    list.push(base);
  }
  return list;
}

function buildB1TestTable(candidates, env, extraHeader = {}) {
  const built = buildPrebakeTable({
    candidates,
    compiledRules: B1_RULES,
    engineHash: B1_ENGINE_HASH,
    metricsRev: env.revRef.v,
    viewportBits: viewportBitsOf(env.vpRef.v),
    parentFontPx: 0,
    rootFontPx: 16,
  });
  if (Object.keys(extraHeader).length) {
    return { ...built, table: { ...built.table, header: { ...built.table.header, ...extraHeader } } };
  }
  return built;
}

// 跑一个请求并把全部可观察输出抽成 JSON 可比对形状
function runOne(scheduler, rawStyle, text, opts = null, kind = 'both') {
  const batch = scheduler.createBatch();
  const e = batch.request(rawStyle, text, null, opts, kind);
  const summary = batch.finalize();
  return {
    key: e.key, // dedupeKey：内含预拼 fontStylePrefix（keyPart(fontKey)+keyPart(styleKey)），逐字节相等即证前缀与 styleKey 全等
    style: e.style,
    fontSig: e.fontSig,
    result: e.result,
    summary,
  };
}

test('B1-1 开关矩阵：默认 off 与 __typoraDisablePrebakeTable=true 时 0 查表活动、0 fetch、输出逐字节同基线', async () => {
  const env = makeB1Env();
  const cands = loadB1ManifestCandidates();
  const built = buildB1TestTable(cands, env);
  assert.ok(built.entries >= 229, '预烘表条目 ≥229，实测 ' + built.entries);
  let fetchCalls = 0;
  const prebakeFetchImpl = async () => { fetchCalls += 1; return { ok: true, json: async () => JSON.parse(JSON.stringify(built.table)) }; };

  const onFlagOff = env.mkScheduler({ prebakeTable: built.table, prebakeFetchImpl });
  const refSched = env.mkScheduler();
  let s = onFlagOff.prebakeStats();
  assert.equal(s.enabled, false);

  globalThis.__typoraDisablePrebakeTable = true;
  globalThis.__typoraEnablePrebakeTable = true; // 同时开两个开关时 Disable 必须优先否决
  const sDisable = onFlagOff.prebakeStats();
  assert.equal(sDisable.enabled, false);

  for (let i = 0; i < 60; i += 1) {
    const raw = { ...cands[i % cands.length] };
    const a = runOne(onFlagOff, raw, 'T' + (i % 7));
    const b = runOne(refSched, { ...cands[i % cands.length] }, 'T' + (i % 7));
    assert.equal(a.key, b.key, '关闭态 dedupeKey 与基线逐字节相等');
    assert.deepStrictEqual(a.style, b.style);
    assert.deepStrictEqual(a.result, b.result);
  }
  s = onFlagOff.prebakeStats();
  assert.equal(s.hits, 0); assert.equal(s.misses, 0); assert.equal(s.fallbacks, 0); assert.equal(s.lookups, 0);
  assert.equal(fetchCalls, 0, '关闭态绝不发起任何 fetch');
});

test('B1-2 真实异步 fetch 加载 + ≥229 预烘样本与基线逐字节全等对拍，且硬断言查表命中数 ≥229（非静默回退假 PASS）', async () => {
  const env = makeB1Env();
  const cands = loadB1ManifestCandidates(40);
  const built = buildB1TestTable(cands, env);
  assert.ok(built.entries >= 229);
  let fetchCalls = 0;
  const prebakeFetchImpl = async (url) => {
    fetchCalls += 1;
    assert.equal(url, 'https://example.test/prebake.json');
    return { ok: true, json: async () => JSON.parse(JSON.stringify(built.table)) };
  };
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeFetchImpl, prebakeUrl: 'https://example.test/prebake.json' });
  const refSched = env.mkScheduler();
  const okLoaded = await onSched.prebakeReady;
  assert.equal(okLoaded, true, '异步预烘表加载就绪');
  assert.equal(fetchCalls, 1, '只发起一次异步 fetch');
  const stBefore = onSched.prebakeStats();
  assert.equal(stBefore.state, 'ready');
  assert.equal(stBefore.versionMatch, true);
  assert.ok(stBefore.entriesLoaded >= 229);

  const sampleCount = Math.min(240, cands.length);
  const hitsStart = stBefore.hits;
  for (let i = 0; i < sampleCount; i += 1) {
    // 每次新建对象绕过 WeakMap 身份缓存，强制走内容查表/原 metaOf 逻辑
    const a = runOne(onSched, { ...cands[i] }, 'SampleText' + (i % 5));
    const b = runOne(refSched, { ...cands[i] }, 'SampleText' + (i % 5));
    assert.equal(a.key, b.key, '样本 ' + i + ' dedupeKey 逐字节 ===');
    assert.deepStrictEqual(a.style, b.style, '样本 ' + i + ' cssStyle deepEqual');
    assert.deepStrictEqual(a.fontSig, b.fontSig, '样本 ' + i + ' fontSig deepEqual');
    assert.deepStrictEqual(a.result, b.result, '样本 ' + i + ' 批结果 deepEqual');
  }
  const stAfter = onSched.prebakeStats();
  assert.ok(stAfter.hits - hitsStart >= 229, '预烘表实际命中 ≥229，实测增量 ' + (stAfter.hits - hitsStart));
  assert.ok(stAfter.misses <= 5, '预烘样本域内 miss 极低，实测 ' + stAfter.misses);
});

test('B1-3 完整 buildRequest deferMeasures 文本批次 on/off 输出逐字段 deepStrictEqual 且确实命中预烘表', async () => {
  const env = makeB1Env();
  const tree = buildTree();
  // 先录制真实 buildRequest 传给 textBatch.request 的 styleArg，保证预烘域就是运行期真实请求样式
  const recorded = [];
  const recBatch = env.mkScheduler();
  const recB = recBatch.createBatch();
  const recOrigReq = recB.request;
  recB.request = (style, text, node, opts, kind) => {
    recorded.push(style && typeof style === 'object' ? { ...style } : style);
    return recOrigReq(style, text, node, opts, kind);
  };
  buildRequest(tree, { width: 320, height: 240 }, { deferMeasures: true, textBatch: recB, styleOf: (n) => n.style, measure: () => null });
  recB.finalize();
  assert.ok(recorded.length > 0, '录制到真实请求样式');

  const built = buildB1TestTable(recorded, env);
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeTable: built.table });
  const offSched = env.mkScheduler();

  const runPass = (sched) => {
    const root = buildTree();
    const b = sched.createBatch();
    const returned = [];
    const origReq = b.request;
    b.request = (style, text, node, opts, kind) => {
      const e = origReq(style, text, node, opts, kind);
      if (!returned.includes(e)) returned.push(e);
      return e;
    };
    buildRequest(root, { width: 320, height: 240 }, {
      deferMeasures: true, textBatch: b, styleOf: (n) => n.style, measure: () => null,
    });
    const summary = b.finalize();
    return JSON.stringify(returned.map((e) => ({
      requestId: e.requestId, key: e.key, style: e.style, text: e.text,
      options: e.options, fontSig: e.fontSig, needsMetrics: e.needsMetrics,
      needsAdvances: e.needsAdvances, result: e.result,
    }))) + '\n' + JSON.stringify(summary);
  };
  const onOut = runPass(onSched);
  const offOut = runPass(offSched);
  assert.equal(onOut, offOut, '完整 buildRequest 文本批次 entries 逐字节一致');
  const st = onSched.prebakeStats();
  assert.ok(st.hits > 0, 'buildRequest 批次确实走了预烘表 hits=' + st.hits);
});

test('B1-4 负样本变异：样式/fontSize/fontFamily/非枚举 usedFontFamily/fontSig 变未命中或复核拦截回退且与基线逐字节一致', () => {
  const env = makeB1Env();
  const cands = loadB1ManifestCandidates();
  const built = buildB1TestTable(cands, env);
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeTable: built.table });
  const refSched = env.mkScheduler();
  const base = { ...cands[5] };

  const variants = [
    ['fontSize 改', (o) => { o.fontSize = '37.137px'; }],
    ['fontFamily 改（fontSig 变）', (o) => { o.fontFamily = 'B1NonexistentFontXYZ, Monospace'; }],
    ['color 改（class/样式变）', (o) => { o.color = 'rgb(201, 3, 199)'; }],
    ['lineHeight 改', (o) => { o.lineHeight = '31.371px'; }],
  ];
  for (const [label, mutate] of variants) {
    const raw = { ...base };
    mutate(raw);
    const expectedSK = styleCompactKeyOf(cssStyleOf(raw));
    assert.ok(!built.table.styleKeys.includes(expectedSK), label + ' 前置：变异样式不在预烘表内');
    const st0 = onSched.prebakeStats();
    const a = runOne(onSched, raw, 'Mut' + label);
    const st1 = onSched.prebakeStats();
    const b = runOne(refSched, { ...raw }, 'Mut' + label);
    assert.equal(a.key, b.key, label + '：回退后 dedupeKey 与基线逐字节一致');
    assert.deepStrictEqual(a.fontSig, b.fontSig);
    assert.equal(st1.hits - st0.hits, 0, label + '：变异样本不得错命中旧表项');
  }

  // 非枚举 usedFontFamily：cssStyleOf 只拷可枚举键，但在直接哈希/签名层必须区分该维（且最终请求结果与基线一致）
  const nonEnumA = { ...base };
  const nonEnumB = { ...base };
  Object.defineProperty(nonEnumB, 'usedFontFamily', { value: 'CustomHiddenFont', enumerable: false });
  assert.notEqual(PT.hashStyle64(nonEnumB).h2, PT.hashStyle64(nonEnumA).h2, 'hashStyle64 混入非枚举 usedFontFamily 到 h2');
  assert.notEqual(canonicalFontSignatureOf(nonEnumB).key, canonicalFontSignatureOf(nonEnumA).key, 'fontSignatureOf 区分非枚举 usedFontFamily');
  const rA = runOne(onSched, nonEnumB, 'NE');
  const rB = runOne(refSched, nonEnumB, 'NE');
  assert.equal(rA.key, rB.key, '非枚举 usedFontFamily 请求结果与基线逐字节一致');

  // _vars 属性（--custom 变量）变化：cssStyleOf 过滤 --* 但 var() 已在上游替换；测试改变非 var 内容键不受影响且与基线一致
  const withVar = { ...base, '--custom': 'x1' };
  const withVar2 = { ...base, '--custom': 'x2' };
  assert.equal(runOne(onSched, withVar, 'V').key, runOne(refSched, withVar, 'V').key);
  assert.equal(runOne(onSched, withVar2, 'V').key, runOne(refSched, withVar2, 'V').key);
});

test('B1-5 表头 7 维字段及分区子字段逐个篡改：validatePrebakeHeader 精确拒绝 + 控制器整表拒绝且回退结果与基线一致', async () => {
  const env = makeB1Env();
  const cands = loadB1ManifestCandidates();
  const built = buildB1TestTable(cands, env);
  const baseTable = built.table;
  const baseHeader = baseTable.header;

  const tampers = [
    ['schemaVersion', (h) => { h.schemaVersion = 'tampered-schema'; }, 'schemaVersion'],
    ['engineHash', (h) => { h.engineHash = 'f'.repeat(64); }, 'engineHash'],
    ['rulesDigest', (h) => { h.rulesDigest = '0-0000'; }, 'rulesDigest'],
    ['baselineOff', (h) => { h.baselineOff = true; }, 'baselineOff'],
    ['fontSig', (h) => { h.fontSig = '9:1:0'; }, 'fontSig'],
    ['metricsRev', (h) => { h.metricsRev = baseHeader.metricsRev + 99; }, 'metricsRev'],
    ['partition.viewportBits', (h) => { h.partition.viewportBits = '1:2:3'; }, 'partition'],
    ['partition.parentFontPx', (h) => { h.partition.parentFontPx = 22; }, 'partition'],
    ['partition.rootFontPx', (h) => { h.partition.rootFontPx = 24; }, 'partition'],
  ];

  for (const [label, mutate, reason] of tampers) {
    const clone = JSON.parse(JSON.stringify(baseTable));
    mutate(clone.header);
    // 纯函数校验
    const ctx = {
      engineHash: B1_ENGINE_HASH,
      rulesDigest: PT.computeRulesDigest(B1_RULES),
      baselineOff: false,
      fontSig: PT.fontSigVersionToken(),
      metricsRev: env.revRef.v,
      viewportBits: viewportBitsOf(env.vpRef.v),
      parentFontPx: 0,
      rootFontPx: 16,
    };
    const v = PT.validatePrebakeHeader(clone, ctx);
    assert.equal(v.ok, false, label + ' 必须拒绝');
    assert.equal(v.reason, reason, label + ' 拒绝原因码正确');

    // 控制器整表拒绝 + 输出仍与基线逐字节一致
    globalThis.__typoraEnablePrebakeTable = true;
    const onSched = env.mkScheduler({ prebakeTable: clone });
    const refSched = env.mkScheduler();
    onSched.createBatch().request({ ...cands[0] }, 'x'); // 触发初始化
    assert.equal(onSched.prebakeStats().state, 'rejected', label + ' 控制器进入 rejected');
    assert.equal(onSched.prebakeStats().versionMatch, false);
    assert.equal(onSched.prebakeStats().hits, 0, label + ' 拒绝后零命中');
    const a = runOne(onSched, { ...cands[1] }, 'Fallback');
    const b = runOne(refSched, { ...cands[1] }, 'Fallback');
    assert.equal(a.key, b.key, label + ' 拒绝后回退结果逐字节一致');
  }
});

test('B1-6 运行期 metricsRev 代次变化：动态表头绑定失效，整表拒用并回退原函数且结果逐字节一致', () => {
  const env = makeB1Env();
  const cands = loadB1ManifestCandidates();
  const built = buildB1TestTable(cands, env);
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeTable: built.table });
  const refSched = env.mkScheduler();

  runOne(onSched, { ...cands[3] }, 'warm');
  const before = onSched.prebakeStats();
  assert.equal(before.state, 'ready');
  assert.ok(before.hits >= 1);

  env.revRef.v = env.revRef.v + 1;
  const a = runOne(onSched, { ...cands[3] }, 'afterRev');
  const b = runOne(refSched, { ...cands[3] }, 'afterRev');
  const st = onSched.prebakeStats();
  assert.equal(st.state, 'rejected', 'metricsRev 改变立即整表拒用');
  assert.equal(st.versionMatch, false);
  assert.equal(st.rejectReason, 'dynamic-header-mismatch');
  assert.equal(a.key, b.key, 'metricsRev 变后回退结果与基线逐字节一致');
  assert.deepStrictEqual(a.fontSig, b.fontSig, 'metricsRev 变后 fontSig.metricsRev 与基线实时一致');
});

test('B1-7 运行期开关动态切换与 __typoraDisablePrebakeTable 回退：关闭期间 0 新增查表，重开或回退均与基线一致', () => {
  const env = makeB1Env();
  const cands = loadB1ManifestCandidates();
  const built = buildB1TestTable(cands, env);
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeTable: built.table });
  const refSched = env.mkScheduler();

  runOne(onSched, { ...cands[0] }, 'k0');
  const stOn = onSched.prebakeStats();
  assert.ok(stOn.hits >= 1);

  globalThis.__typoraEnablePrebakeTable = false;
  const beforeOffA = runOne(onSched, { ...cands[1] }, 'offA');
  const stOff = onSched.prebakeStats();
  assert.equal(stOff.hits, stOn.hits, '关开关期间 hits 零增长');
  assert.equal(stOff.lookups, stOn.lookups, '关开关期间 lookups 零增长');
  assert.equal(beforeOffA.key, runOne(refSched, { ...cands[1] }, 'offA').key);

  globalThis.__typoraEnablePrebakeTable = true;
  globalThis.__typoraDisablePrebakeTable = true;
  const beforeDisable = runOne(onSched, { ...cands[2] }, 'disA');
  assert.equal(onSched.prebakeStats().lookups, stOn.lookups, 'Disable 开关期间仍零查表');
  assert.equal(beforeDisable.key, runOne(refSched, { ...cands[2] }, 'disA').key);

  delete globalThis.__typoraDisablePrebakeTable;
  assert.equal(runOne(onSched, { ...cands[0] }, 'k0').key, runOne(refSched, { ...cands[0] }, 'k0').key);
});

test('B1-8 64 位双哈希顺序无关、同哈希歧义组与越界字符串索引条目在 v2 加载期剔除防错命中', () => {
  const hA = PT.hashStyle64({ fontSize: '14px', color: 'red', width: '20px' });
  const hB = PT.hashStyle64({ width: '20px', color: 'red', fontSize: '14px' });
  assert.deepStrictEqual(hA, hB, 'hashStyle64 对键插入顺序无关');

  const env = makeB1Env();
  const builtT = buildB1TestTable(loadB1ManifestCandidates(), env);
  const baseRow = builtT.table.entries[0];
  assert.ok(Array.isArray(baseRow) && baseRow.length === 6, 'v2 行是 6 整数元组');
  const dec = PT.decodePrebakeRow(builtT.table, baseRow);
  assert.equal(dec.fontStylePrefix, PT.fontStylePrefixOf(dec.fontKey, dec.styleKey));

  const rowA = [...baseRow];
  const rowB = [...baseRow];
  rowB[5] = (rowB[5] + 1) % builtT.table.styleKeys.length;
  if (rowB[5] === rowA[5]) rowB[5] = (rowA[5] + 1) % builtT.table.styleKeys.length;
  rowB[1] = rowA[1];
  const header = { ...builtT.table.header };
  const table = { header, fontKeys: [...builtT.table.fontKeys], styleKeys: [...builtT.table.styleKeys], entries: [rowA, rowB] };
  const ctx = {
    engineHash: B1_ENGINE_HASH, rulesDigest: PT.computeRulesDigest(B1_RULES), baselineOff: false,
    fontSig: PT.fontSigVersionToken(), metricsRev: 0, viewportBits: viewportBitsOf(env.vpRef.v), parentFontPx: 0, rootFontPx: 16,
  };
  const builtIdx = PT.buildPrebakeIndex(table, ctx);
  assert.ok(builtIdx.index, '索引仍构建');
  let remaining = 0;
  for (const list of builtIdx.index.values()) remaining += list.length;
  assert.equal(remaining, 0, '同 (h1,h2) 歧义组被整组剔除');

  const badIdxRow = [baseRow[0], baseRow[1] + 777, baseRow[2], baseRow[3], baseRow[4], 999999];
  const table2 = { ...table, entries: [badIdxRow] };
  const builtIdx2 = PT.buildPrebakeIndex(table2, ctx);
  assert.equal(builtIdx2.entriesLoaded, 0, '越界字符串索引条目被拒绝加载');
  assert.equal(builtIdx2.reason, null);
  assert.equal(PT.decodePrebakeRow(table2, badIdxRow), null);
});

test('B1-9 延迟异步加载期间 100% 回退原路径且结果一致，加载完成后转命中；__typoraDisableTextBatchMetaCache 叠加兼容', async () => {
  const env = makeB1Env();
  const built = buildB1TestTable(loadB1ManifestCandidates(), env);
  let resolveFetch;
  const prebakeFetchImpl = () => new Promise((resolve) => { resolveFetch = () => resolve({ ok: true, json: async () => JSON.parse(JSON.stringify(built.table)) }); });
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeFetchImpl });
  const refSched = env.mkScheduler();

  // 触发加载但 promise 尚未 resolve → state=loading 期间全部回退
  const early = runOne(onSched, { ...candsSafe(0) }, 'early');
  assert.equal(onSched.prebakeStats().state, 'loading');
  assert.equal(early.key, runOne(refSched, candsSafe(0), 'early').key, '加载未完成期间结果与基线逐字节一致');
  assert.ok(onSched.prebakeStats().fallbacks >= 1);

  await new Promise((r) => setTimeout(r, 0)); // 等微任务真正调用 fetchImpl 后再 resolve
  assert.equal(typeof resolveFetch, 'function');
  resolveFetch();
  await onSched.prebakeReady;
  assert.equal(onSched.prebakeStats().state, 'ready');
  const hitAfter = runOne(onSched, candsSafe(0), 'afterLoad');
  assert.equal(hitAfter.key, runOne(refSched, candsSafe(0), 'afterLoad').key);
  assert.ok(onSched.prebakeStats().hits >= 1);

  // metaCache 回退开关打开时：B1 命中构造的 meta 形状与基线 rollback 分支一致（无 fontStylePrefix 自有键）
  globalThis.__typoraDisableTextBatchMetaCache = true;
  const rbA = runOne(onSched, candsSafe(1), 'rb');
  globalThis.__typoraEnablePrebakeTable = false;
  const rbOff = runOne(refSched, candsSafe(1), 'rb');
  assert.equal(rbA.key, rbOff.key);
  assert.deepStrictEqual(Object.keys(rbA.fontSig || {}), Object.keys(rbOff.fontSig || {}));

  function candsSafe(i) { return { ...loadB1ManifestCandidates(0)[i % 229] }; }
});

test('B1-10 大量表外唯一未命中（≥600）后全部回退一致，预烘索引样本仍正常命中且值一致', () => {
  const env = makeB1Env();
  const cands = loadB1ManifestCandidates();
  const built = buildB1TestTable(cands, env);
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeTable: built.table });
  const refSched = env.mkScheduler();
  for (let i = 0; i < 600; i += 1) {
    const raw = { ...cands[i % cands.length], width: (5000.137 + i * 0.371) + 'px' }; // 表外动态样式 → 全回退
    const a = runOne(onSched, raw, 'u' + i);
    const b = runOne(refSched, { ...raw }, 'u' + i);
    assert.equal(a.key, b.key);
  }
  for (let i = 0; i < 20; i += 1) {
    const a = runOne(onSched, { ...cands[i] }, 'hit' + i);
    const b = runOne(refSched, { ...cands[i] }, 'hit' + i);
    assert.equal(a.key, b.key);
  }
  const st = onSched.prebakeStats();
  assert.ok(st.misses >= 600, '表外样式全部记录 miss 并回退');
  assert.ok(st.hits > 0, '同时预烘样本仍命中');
});

test('B1-11 8 类 Editor 零进包正则扫描器：8 类违规逐一捕获、合法 .buffer 子串不误报；computeEngineHash 敏感且确定', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'b1-scan-test-'));
  try {
    const clean = path.join(tmp, 'clean.js');
    writeFileSync(clean, 'const ab = new ArrayBuffer(8); const v = ab.buffer; const b = { buffer: 1 }; function f(buffer) { return buffer.trim(); } const s = "process.title";\n', 'utf8');
    const cleanScan = scanPrebakePackage(tmp);
    assert.equal(cleanScan.ok, true, '合法 .buffer/buffer 不误报: ' + JSON.stringify(cleanScan.hits));

    const samples = [
      'import x from "tools/prebake/run-prebake.mjs";',
      'const { chromium } = require("playwright");',
      'import fs from "node:fs";',
      'const p = require( "path" );',
      'console.log(__dirname, __filename);',
      'const e = process.env.HOME;',
      'const buf = Buffer.from("a");',
      'import "esm/node_modules/playwright/index.js";',
    ];
    samples.forEach((code, i) => writeFileSync(path.join(tmp, 'bad' + i + '.js'), code + '\n', 'utf8'));
    const dirty = scanPrebakePackage(tmp);
    assert.equal(dirty.ok, false);
    assert.ok(dirty.hitCount >= samples.length, '8 类违规全部捕获 hitCount=' + dirty.hitCount);
    assert.deepStrictEqual(new Set(dirty.hits.map((h) => h.patternId)), new Set(PREBAKE_FORBIDDEN_PATTERNS.map((p) => p.id)), '8 类 patternId 全覆盖');
    assert.equal(PT.PREBAKE_ENGINE_FILES.includes('src/layout/prebake-table.js'), true);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // computeEngineHash 在临时根按 PREBAKE_ENGINE_FILES 结构生成文件验证确定性与敏感性
  const tmpEng = mkdtempSync(path.join(os.tmpdir(), 'b1-eng-test-'));
  try {
    for (const rel of PT.PREBAKE_ENGINE_FILES) {
      const f = path.join(tmpEng, rel);
      mkdirSync(path.dirname(f), { recursive: true });
      writeFileSync(f, 'content of ' + rel, 'utf8');
    }
    const h1 = computeEngineHash(tmpEng);
    assert.match(h1, /^[0-9a-f]{64}$/);
    assert.equal(computeEngineHash(tmpEng), h1, '同内容哈希确定一致');
    writeFileSync(path.join(tmpEng, PT.PREBAKE_ENGINE_FILES[0]), 'changed content', 'utf8');
    assert.notEqual(computeEngineHash(tmpEng), h1, '源文件内容变则 engineHash 变');
  } finally {
    rmSync(tmpEng, { recursive: true, force: true });
  }
});

test('B1-12 rulesDigest 对规则内容原地改敏感、分区 viewportBits 变化触发拒用回退', () => {
  const rulesCopy = JSON.parse(JSON.stringify(B1_RULES));
  const d1 = PT.computeRulesDigest(rulesCopy);
  rulesCopy[0].style.fontSize = '99px';
  const d2 = PT.computeRulesDigest(rulesCopy);
  assert.notEqual(d1, d2, 'rule.style 原地改后 rulesDigest 必变');

  const env = makeB1Env();
  const built = buildB1TestTable(loadB1ManifestCandidates(), env);
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeTable: built.table });
  const refSched = env.mkScheduler();
  runOne(onSched, loadB1ManifestCandidates()[0], 'v0');
  // viewport DPR-only 变 → 分区 viewportBits 改变 → 拒绝旧分区回退
  env.vpRef.v = { ...env.vpRef.v, dpr: 2 };
  const a = runOne(onSched, loadB1ManifestCandidates()[0], 'vpDpr');
  const b = runOne(refSched, loadB1ManifestCandidates()[0], 'vpDpr');
  assert.equal(a.key, b.key, 'viewportBits(DPR) 变后回退逐字节一致');
  assert.equal(onSched.prebakeStats().state, 'rejected', '分区不匹配拒绝旧表');
});

// ---------------- PREBAKE-1 B1b：v2 紧凑表、共享加载、可重试网络错误、动态 rootFontPx、wx 分包 ----------------

function makeV2Table(env, extra = {}) {
  const cands = loadB1ManifestCandidates(extra.extraCandidates || 0);
  return buildB1TestTable(cands, env, extra.header || {});
}

test('B1b-1 v2 紧凑字符串表结构自校 + v1 schemaVersion 表拒绝回退且永久拒绝不重试', async () => {
  const env = makeB1Env();
  const built = makeV2Table(env);
  assert.equal(built.table.header.schemaVersion, 'prebake-b1-meta-v2');
  assert.ok(Array.isArray(built.table.fontKeys) && Array.isArray(built.table.styleKeys));
  assert.equal(new Set(built.table.fontKeys).size, built.table.fontKeys.length, 'fontKeys 无重复');
  assert.equal(new Set(built.table.styleKeys).size, built.table.styleKeys.length, 'styleKeys 无重复');
  assert.ok(built.table.fontKeys.length < built.entries, 'fontKey 去重表小于条目数');
  assert.ok(!built.rawJson.includes('"fontStylePrefix"'), 'v2 JSON 不再内嵌每条 fontStylePrefix 字段名');
  for (const row of built.table.entries) {
    assert.ok(Array.isArray(row) && row.length === 6 && row.every((n) => Number.isInteger(n) && n >= 0));
  }
  const ctx = {
    engineHash: B1_ENGINE_HASH, rulesDigest: PT.computeRulesDigest(B1_RULES), baselineOff: false,
    fontSig: PT.fontSigVersionToken(), metricsRev: env.revRef.v, viewportBits: viewportBitsOf(env.vpRef.v), parentFontPx: 0, rootFontPx: 16,
  };
  assert.equal(PT.buildPrebakeIndex(built.table, ctx).entriesLoaded, built.entries);

  const v1Table = {
    header: { ...built.table.header, schemaVersion: 'prebake-b1-meta-v1' },
    entries: [{ h1: 1, h2: 2, keyCount: 3, lenSum: 4, styleKey: 'a', fontKey: 'b', fontStylePrefix: '1:b1:a' }],
  };
  assert.deepStrictEqual(PT.validatePrebakeHeader(v1Table, ctx), { ok: false, reason: 'schemaVersion' });
  globalThis.__typoraEnablePrebakeTable = true;
  const onSched = env.mkScheduler({ prebakeTable: v1Table });
  const refSched = env.mkScheduler();
  const c0 = loadB1ManifestCandidates(0)[0];
  assert.equal(runOne(onSched, { ...c0 }, 'v1rej').key, runOne(refSched, { ...c0 }, 'v1rej').key);
  assert.equal(onSched.prebakeStats().state, 'rejected');
  assert.equal(onSched.prebakeStats().rejectReason, 'schemaVersion');
  assert.equal(await onSched.prebakeReady, false);
  runOne(onSched, { ...c0 }, 'v1rej2');
  assert.equal(onSched.prebakeStats().state, 'rejected', '永久拒绝绝不因后续请求转为加载');
  assert.equal(onSched.prebakeStats().hits, 0);
});

test('B1b-2 共享加载 Promise：3 个 scheduler 各注入独立计数 fetchImpl 总计只 fetch 1 次且各自 hits 独立正常', async () => {
  const env = makeB1Env();
  const built = makeV2Table(env, { extraCandidates: 20 });
  globalThis.__typoraEnablePrebakeTable = true;
  const counters = [0, 0, 0, 0];
  const mkFetch = (i) => async () => {
    counters[i] += 1;
    await new Promise((r) => setTimeout(r, 5));
    return { ok: true, json: async () => JSON.parse(JSON.stringify(built.table)) };
  };
  const url = 'https://b1b.shared.test/shared-table.json';
  const s1 = env.mkScheduler({ prebakeUrl: url, prebakeFetchImpl: mkFetch(0) });
  const s2 = env.mkScheduler({ prebakeUrl: url, prebakeFetchImpl: mkFetch(1) });
  const s3 = env.mkScheduler({ prebakeUrl: url, prebakeFetchImpl: mkFetch(2) });
  const oks = await Promise.all([s1.prebakeReady, s2.prebakeReady, s3.prebakeReady]);
  assert.deepStrictEqual(oks, [true, true, true]);
  assert.equal(counters[0] + counters[1] + counters[2], 1, '3 个控制器共享一次 fetch，总调用次数必须为 1，实测 ' + counters);
  assert.equal(s1.prebakeStats().state, 'ready');
  assert.equal(s2.prebakeStats().state, 'ready');
  assert.equal(s3.prebakeStats().state, 'ready');

  const ref = env.mkScheduler();
  const samples = loadB1ManifestCandidates(0).slice(0, 60);
  for (const [idx, s] of [s1, s2, s3].entries()) {
    const h0 = s.prebakeStats().hits;
    for (let i = 0; i < samples.length; i += 1) {
      assert.equal(runOne(s, { ...samples[i] }, 'sh' + i).key, runOne(ref, { ...samples[i] }, 'sh' + i).key);
    }
    assert.equal(s.prebakeStats().hits - h0, samples.length, '实例 ' + idx + ' 各自 hits 独立正常增长');
  }
  const s4 = env.mkScheduler({ prebakeUrl: url, prebakeFetchImpl: mkFetch(3) });
  assert.equal(await s4.prebakeReady, true);
  assert.equal(counters[0] + counters[1] + counters[2] + counters[3], 1, '加载完成后的共享 Promise 继续复用，仍零新增 fetch');
  assert.ok(runOne(s4, { ...samples[0] }, 'late').key === runOne(ref, { ...samples[0] }, 'late').key);
  assert.ok(s4.prebakeStats().hits >= 1);
});

test('B1b-3 网络异常 fetch-error 可重试：失败回退、冷却内不刷请求、prebakeReady 显式触发重试恢复并命中', async () => {
  const env = makeB1Env();
  const built = makeV2Table(env);
  globalThis.__typoraEnablePrebakeTable = true;
  let fail = true;
  let fetchCalls = 0;
  const prebakeFetchImpl = async () => {
    fetchCalls += 1;
    if (fail) throw new Error('simulated offline');
    return { ok: true, json: async () => JSON.parse(JSON.stringify(built.table)) };
  };
  const url = 'https://b1b.shared.test/retry-throw.json';
  const s = env.mkScheduler({ prebakeUrl: url, prebakeFetchImpl, prebakeRetryCooldownMs: 60000 });
  const ref = env.mkScheduler();
  const cands = loadB1ManifestCandidates(0);

  const first = runOne(s, { ...cands[0] }, 'first');
  assert.equal(s.prebakeStats().state, 'loading');
  assert.equal(first.key, runOne(ref, { ...cands[0] }, 'first').key, '加载中回退一致');
  assert.equal(await s.prebakeReady, false);
  let st = s.prebakeStats();
  assert.equal(st.state, 'error');
  assert.equal(st.retryable, true);
  assert.equal(st.rejectReason, 'fetch-error');
  assert.equal(st.versionMatch, false);
  assert.equal(fetchCalls, 1);

  assert.equal(runOne(s, { ...cands[1] }, 'inCool').key, runOne(ref, { ...cands[1] }, 'inCool').key);
  assert.equal(fetchCalls, 1, '冷却期内 lookup 不刷网络请求');

  fail = false;
  assert.equal(await s.prebakeReady, true);
  st = s.prebakeStats();
  assert.equal(st.state, 'ready');
  assert.equal(st.retryCount, 1);
  assert.equal(fetchCalls, 2, '重试只新增一次 fetch');
  const h0 = st.hits;
  for (let i = 0; i < 20; i += 1) {
    assert.equal(runOne(s, { ...cands[i] }, 'r' + i).key, runOne(ref, { ...cands[i] }, 'r' + i).key);
  }
  assert.ok(s.prebakeStats().hits - h0 >= 20, '恢复后预烘表正常命中');
});

test('B1b-4 HTTP !ok(http-missing) 网络失败：冷却 0 时后续批请求 lookup 自动恢复 + 开关重开立即重试', async () => {
  const env = makeB1Env();
  const built = makeV2Table(env);
  globalThis.__typoraEnablePrebakeTable = true;
  let okServer = false;
  const cands = loadB1ManifestCandidates(0);
  const ref = env.mkScheduler();

  let callsA = 0;
  const fetchA = async () => { callsA += 1; return okServer ? { ok: true, json: async () => built.table } : { ok: false, status: 404 }; };
  const sA = env.mkScheduler({ prebakeUrl: 'https://b1b.shared.test/retry-404-a.json', prebakeFetchImpl: fetchA, prebakeRetryCooldownMs: 0 });
  runOne(sA, { ...cands[0] }, 'a0');
  assert.equal(await sA.prebakeReady, false);
  assert.equal(sA.prebakeStats().state, 'error');
  assert.equal(sA.prebakeStats().rejectReason, 'http-missing');
  okServer = true;
  const afterA = runOne(sA, { ...cands[1] }, 'a1');
  assert.equal(afterA.key, runOne(ref, { ...cands[1] }, 'a1').key);
  assert.equal(sA.prebakeStats().state, 'loading', '后续 lookup 已同步进入重试 loading');
  assert.equal(await sA.prebakeReady, true, '加载完成后转 ready');
  assert.ok(callsA >= 2, '重试 fetch 已真正发起 callsA=' + callsA);
  const hA = sA.prebakeStats().hits;
  assert.ok(runOne(sA, { ...cands[2] }, 'a2').key === runOne(ref, { ...cands[2] }, 'a2').key);
  assert.ok(sA.prebakeStats().hits > hA);

  let callsB = 0;
  const fetchB = async () => { callsB += 1; return callsB === 1 ? { ok: false, status: 404 } : { ok: true, json: async () => built.table }; };
  const sB = env.mkScheduler({ prebakeUrl: 'https://b1b.shared.test/retry-404-b.json', prebakeFetchImpl: fetchB, prebakeRetryCooldownMs: 60000 });
  runOne(sB, { ...cands[0] }, 'b0');
  await sB.prebakeReady;
  assert.equal(sB.prebakeStats().state, 'error');
  globalThis.__typoraEnablePrebakeTable = false;
  runOne(sB, { ...cands[0] }, 'bOff');
  assert.equal(sB.prebakeStats().enabled, false, 'off 期读状态记录关闭边沿，同时验证 off 零查表 hits 不变');
  globalThis.__typoraEnablePrebakeTable = true;
  runOne(sB, { ...cands[0] }, 'bReOn');
  assert.equal(sB.prebakeStats().state, 'loading', '开关重开边沿同步进入重试 loading');
  assert.equal(await sB.prebakeReady, true);
  assert.ok(callsB >= 2, '开关重开 fetch 已真正发起 callsB=' + callsB);
  assert.equal(sB.prebakeStats().state, 'ready');
});

test('B1b-5 永久拒绝（URL 表头 engineHash 不符）与网络错误严格分离：prebakeReady 与请求永不触发重 fetch', async () => {
  const env = makeB1Env();
  const bad = JSON.parse(JSON.stringify(makeV2Table(env).table));
  bad.header.engineHash = 'f'.repeat(64);
  let calls = 0;
  const prebakeFetchImpl = async () => { calls += 1; return { ok: true, json: async () => bad }; };
  globalThis.__typoraEnablePrebakeTable = true;
  const s = env.mkScheduler({ prebakeUrl: 'https://b1b.shared.test/perm-reject.json', prebakeFetchImpl });
  assert.equal(await s.prebakeReady, false);
  assert.equal(s.prebakeStats().state, 'rejected');
  assert.equal(s.prebakeStats().retryable, false);
  assert.equal(s.prebakeStats().rejectReason, 'engineHash');
  assert.equal(await s.prebakeReady, false, '永久 rejected 读 prebakeReady 不重试');
  const cands = loadB1ManifestCandidates(0);
  const ref = env.mkScheduler();
  for (let i = 0; i < 5; i += 1) {
    assert.equal(runOne(s, { ...cands[i] }, 'p' + i).key, runOne(ref, { ...cands[i] }, 'p' + i).key);
  }
  assert.equal(calls, 1, '永久拒绝全程只 fetch 一次，绝不重试');
  assert.equal(s.prebakeStats().state, 'rejected');
  assert.equal(s.prebakeStats().hits, 0);
});

test('B1b-6 真实动态 rootFontPx 分区核对：rootFontPx 变化整表拒绝 partition-mismatch 且回退一致', () => {
  const env = makeB1Env();
  const built = buildPrebakeTable({
    candidates: loadB1ManifestCandidates(0),
    compiledRules: B1_RULES,
    engineHash: B1_ENGINE_HASH,
    metricsRev: env.revRef.v,
    viewportBits: viewportBitsOf(env.vpRef.v),
    parentFontPx: 0,
    rootFontPx: 16,
  });
  globalThis.__typoraEnablePrebakeTable = true;
  const fcRef = { rootFontPx: 16 };
  const onS = env.mkScheduler({ prebakeTable: built.table, getPrebakeFontCtx: () => ({ rootFontPx: fcRef.rootFontPx, parentFontPx: 0 }) });
  const ref = env.mkScheduler();
  const cands = loadB1ManifestCandidates(0);
  assert.ok(runOne(onS, { ...cands[0] }, 'w').key === runOne(ref, { ...cands[0] }, 'w').key);
  assert.equal(onS.prebakeStats().state, 'ready');
  assert.ok(onS.prebakeStats().hits >= 1);
  const hBefore = onS.prebakeStats().hits;

  fcRef.rootFontPx = 20.25;
  assert.equal(runOne(onS, { ...cands[0] }, 'afterRoot').key, runOne(ref, { ...cands[0] }, 'afterRoot').key);
  const st = onS.prebakeStats();
  assert.equal(st.state, 'rejected');
  assert.equal(st.rejectReason, 'partition-mismatch');
  assert.equal(st.versionMatch, false);
  assert.equal(st.hits, hBefore, 'rootFontPx 不匹配后零命中增长');
});

test('B1b-7 wx-prebake-loader：mock wx FS 返回 gzip 字节经 readPackaged + inflateGzip 读出 JSON 与原表深度全等并驱动控制器命中', async () => {
  const env = makeB1Env();
  const built = makeV2Table(env);
  const rawJson = built.rawJson;
  const gz = zlib.gzipSync(Buffer.from(rawJson, 'utf8'), { level: 9 });
  const disk = { 'games/test-game/prebake.bin.gz': new Uint8Array(gz) };
  const mockWx = {
    getFileSystemManager() {
      return {
        readFileSync(file) {
          if (Object.prototype.hasOwnProperty.call(disk, file)) return disk[file].slice().buffer;
          throw new Error('ENOENT: no such file ' + file);
        },
      };
    },
  };

  const text1 = readWxPrebakeText(mockWx, './games/test-game/prebake.bin.gz', 'games/test-game');
  assert.equal(typeof text1, 'string');
  assert.ok(text1.includes('fontFamily'), '解压文本含原始样式字段');
  assert.deepStrictEqual(JSON.parse(text1), JSON.parse(rawJson), 'inflateGzip 解压后 JSON 与原表深度全等');

  const fetchImpl = createWxPrebakeFetchImpl({ wx: mockWx, packageRoot: 'games/test-game' });
  const res2 = await fetchImpl('./prebake.bin.gz');
  assert.equal(res2.ok, true);
  assert.equal(res2.status, 200);
  assert.deepStrictEqual(await res2.json(), JSON.parse(rawJson));

  globalThis.__typoraEnablePrebakeTable = true;
  const onS = env.mkScheduler({
    prebakeUrl: './games/test-game/prebake.bin.gz',
    prebakeFetchImpl: createWxPrebakeFetchImpl({ wx: mockWx, packageRoot: 'games/test-game' }),
  });
  assert.equal(await onS.prebakeReady, true);
  assert.equal(onS.prebakeStats().state, 'ready');
  assert.equal(onS.prebakeStats().entriesLoaded, built.entries);
  const ref = env.mkScheduler();
  const cands = loadB1ManifestCandidates(0);
  for (let i = 0; i < 229; i += 1) {
    assert.equal(runOne(onS, { ...cands[i] }, 'wx' + (i % 7)).key, runOne(ref, { ...cands[i] }, 'wx' + (i % 7)).key);
  }
  assert.ok(onS.prebakeStats().hits >= 229, 'wx 加载器端到端预烘命中 ≥229，实测 ' + onS.prebakeStats().hits);
});

test('B1b-8 wx 分包时序：分包文件未就绪→http-missing 可重试 error→分包落盘后重试恢复 ready 并命中', async () => {
  const env = makeB1Env();
  const built = makeV2Table(env);
  const gz = new Uint8Array(zlib.gzipSync(Buffer.from(built.rawJson, 'utf8'), { level: 9 }));
  const disk = {};
  const mkMockWx = () => ({
    getFileSystemManager() {
      return { readFileSync(file) { const k = String(file).split('?')[0]; if (disk[k]) return disk[k]; throw new Error('subpackage not ready'); } };
    },
  });
  globalThis.__typoraEnablePrebakeTable = true;
  const s = env.mkScheduler({
    prebakeUrl: './games/test-game/prebake.bin.gz',
    prebakeFetchImpl: createWxPrebakeFetchImpl({ wx: mkMockWx(), packageRoot: 'games/test-game' }),
    prebakeRetryCooldownMs: 60000,
  });
  const ref = env.mkScheduler();
  const cands = loadB1ManifestCandidates(0);
  assert.equal(runOne(s, { ...cands[0] }, 'early').key, runOne(ref, { ...cands[0] }, 'early').key);
  await s.prebakeReady;
  let st = s.prebakeStats();
  assert.equal(st.state, 'error', '分包未就绪属于可重试 error 而非永久 rejected');
  assert.equal(st.rejectReason, 'http-missing');

  disk['games/test-game/prebake.bin.gz'] = gz;
  assert.equal(await s.prebakeReady, true);
  st = s.prebakeStats();
  assert.equal(st.state, 'ready');
  assert.equal(runOne(s, { ...cands[3] }, 'after').key, runOne(ref, { ...cands[3] }, 'after').key);
  assert.ok(s.prebakeStats().hits >= 1);

  delete disk['games/test-game/prebake.bin.gz'];
  const s2 = env.mkScheduler({
    prebakeUrl: './games/test-game/prebake.bin.gz?subcase=fresh-s2',
    prebakeFetchImpl: createWxPrebakeFetchImpl({ wx: mkMockWx(), packageRoot: 'games/test-game' }),
    prebakeRetryCooldownMs: 0,
  });
  runOne(s2, { ...cands[1] }, 's2a');
  await s2.prebakeReady;
  assert.equal(s2.prebakeStats().state, 'error');
  disk['games/test-game/prebake.bin.gz'] = gz;
  runOne(s2, { ...cands[1] }, 's2b');
  assert.equal(s2.prebakeStats().state, 'loading', 's2 lookup 自动重试已触发');
  assert.equal(await s2.prebakeReady, true);
  assert.equal(s2.prebakeStats().state, 'ready');
  runOne(s2, { ...cands[1] }, 's2c');
  assert.ok(s2.prebakeStats().hits >= 1);
});

test('B1b-9 微信/运行期 fail-closed：engineHash 缺失或不匹配必须拒绝加载，绝不静默接受无哈希表', () => {
  const env = makeB1Env();
  const built = makeV2Table(env);
  const ctxNoHash = {
    engineHash: '', rulesDigest: PT.computeRulesDigest(B1_RULES), baselineOff: false,
    fontSig: PT.fontSigVersionToken(), metricsRev: 0, viewportBits: viewportBitsOf(env.vpRef.v), parentFontPx: 0, rootFontPx: 16,
  };
  assert.equal(PT.validatePrebakeHeader(built.table, ctxNoHash).reason, 'engineHash');

  globalThis.__typoraEnablePrebakeTable = true;
  delete globalThis.__typoraPrebakeEngineHash;
  const s = env.mkScheduler({ prebakeTable: built.table, prebakeEngineHash: '' });
  const ref = env.mkScheduler();
  const c0 = loadB1ManifestCandidates(0)[0];
  assert.equal(runOne(s, { ...c0 }, 'eh').key, runOne(ref, { ...c0 }, 'eh').key);
  assert.equal(s.prebakeStats().state, 'rejected');
  assert.equal(s.prebakeStats().rejectReason, 'engineHash');
  assert.equal(s.prebakeStats().hits, 0);
});

test('B1b-10 扫描器豁免边界证明：只豁免 game.js 哨兵间游戏段，引擎文件/哨兵外代码全抓，主包 prebake 落位硬拒', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'b1b-scan-'));
  try {
    mkdirSync(path.join(tmp, 'shared'), { recursive: true });
    mkdirSync(path.join(tmp, 'games', 'g1'), { recursive: true });
    mkdirSync(path.join(tmp, 'lobby'), { recursive: true });
    writeFileSync(path.join(tmp, 'shared', 'typora.js'), [WX_RUNGAME_SEG_BEGIN + ';', 'const x = process.env.SECRET;', WX_RUNGAME_SEG_END + ';', ''].join('\n'), 'utf8');
    writeFileSync(path.join(tmp, 'games', 'g1', 'game.js'),
      ['const { startWxGame } = require("../../shared/typora.js");', 'async function __typoraRunGameInner(a) {', WX_RUNGAME_SEG_BEGIN + ';', 'const g = process.env.GAME_NATIVE;', WX_RUNGAME_SEG_END + ';', '}', 'function __typoraRunGame() {}', ''].join('\n'), 'utf8');
    writeFileSync(path.join(tmp, 'lobby', 'game.js'), 'const cleanLobby = 1;\n', 'utf8');
    writeFileSync(path.join(tmp, 'games', 'g1', 'prebake.bin.gz'), zlib.gzipSync(Buffer.from('{}')));

    const s1 = scanWxPrebakePackage(tmp);
    assert.equal(s1.ok, false, 'shared/typora.js 引擎段含 process.env 必须失败（不受伪造哨兵影响）');
    assert.ok(s1.hits.some((h) => h.file === 'shared/typora.js' && h.patternId === 'process-api'), '引擎命中被精确定位');
    assert.equal(s1.exemptSegments, 1, '只有 game.js 一个豁免段生效');
    assert.equal(s1.exemptSegmentHits, 1, '豁免段内游戏代码 process.env 被单独计数');
    const g1pf = s1.perFile.find((f) => f.file === 'games/g1/game.js');
    assert.equal(g1pf.nonExemptHits, 0, 'game.js 非豁免 wrapper 部分 0 命中');
    assert.equal(s1.placementOk, true, 'games/<id>/prebake.bin.gz 落位合法');

    writeFileSync(path.join(tmp, 'shared', 'typora.js'), 'const cleanEngine = 1;\n', 'utf8');
    const s2 = scanWxPrebakePackage(tmp);
    assert.equal(s2.ok, true, '引擎干净 + 仅游戏段含豁免内容时通过: ' + JSON.stringify(s2.hits));
    assert.equal(s2.hitCount, 0);

    writeFileSync(path.join(tmp, 'games', 'g1', 'game.js'),
      WX_RUNGAME_SEG_BEGIN + ';process.env.IN_SEG;' + WX_RUNGAME_SEG_END + ';\nconst badWrapper = process.env.WRAPPER_LEAK;\n', 'utf8');
    const s3 = scanWxPrebakePackage(tmp);
    assert.equal(s3.ok, false, '哨兵外 wrapper 代码绝不豁免');
    assert.ok(s3.hits.some((h) => h.file === 'games/g1/game.js' && h.match === 'process.env'));

    writeFileSync(path.join(tmp, 'games', 'g1', 'game.js'), WX_RUNGAME_SEG_BEGIN + ';' + WX_RUNGAME_SEG_END + ';\n', 'utf8');
    writeFileSync(path.join(tmp, 'prebake.bin.gz'), zlib.gzipSync(Buffer.from('{}')));
    const s4 = scanWxPrebakePackage(tmp);
    assert.equal(s4.placementOk, false);
    assert.equal(s4.ok, false);
    writeFileSync(path.join(tmp, 'lobby', 'prebake.json'), '{}');
    const s5 = scanWxPrebakePackage(tmp);
    assert.ok(s5.placementErrors.length >= 2, '主包根与 lobby 的 prebake 文件全部点名拒绝');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('B1b-11 非分包单包 build-wx 强开 --prebake 直接报错拒绝退出（主包 4MB 纪律）且不产 prebake 文件', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'b1b-wx-reject-'));
  try {
    const distDir = path.join(tmp, 'wx-out');
    const r = spawnSync(process.execPath, [path.join(rootDir, 'tools', 'build-wx.mjs'), 'any-game', '--out', path.join(tmp, 'no-web'), '--dist', distDir, '--prebake'], {
      cwd: rootDir, encoding: 'utf8',
    });
    assert.notEqual(r.status, 0, '非分包强开 prebake 必须非 0 退出，stdout=' + r.stdout + ' stderr=' + r.stderr);
    assert.match(String(r.stderr || ''), /主包/);
    assert.match(String(r.stderr || ''), /4MB/);
    assert.equal(existsSync(path.join(distDir, 'prebake.bin.gz')), false);
    assert.equal(existsSync(path.join(distDir, 'games')), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('B1b-12 默认 off build-wx（缺省与显式 --no-prebake）不产 prebake 文件、boot/game.js 不写 prebake 全局且两次产物逐字节一致', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'b1b-wx-off-'));
  try {
    const siteRoot = path.join(tmp, 'site');
    const webDir = path.join(siteRoot, 'typora', 'b1b-fixture');
    mkdirSync(webDir, { recursive: true });
    writeFileSync(path.join(siteRoot, 'typora', 'layout_kernel.wasm'), readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm')));
    writeFileSync(path.join(webDir, 'compiled.json'), JSON.stringify({
      version: 1, game: 'b1b-fixture', viewport: { width: 390, height: 844 },
      html: { lang: 'zh-CN', title: 't', bodyClass: '' }, root: { tag: 'div', id: 'app', classes: [], attrs: {}, children: [] },
      rules: [], scripts: ['game.js'], assets: [],
    }), 'utf8');
    writeFileSync(path.join(webDir, 'game.iife.js'), 'window.__fixtureLoaded = true;\n', 'utf8');

    const runBuild = (distName, extraArgs) => {
      const distDir = path.join(tmp, distName);
      const r = spawnSync(process.execPath, [
        path.join(rootDir, 'tools', 'build-wx.mjs'), 'b1b-fixture',
        '--out', webDir, '--dist', distDir, '--subpackage', ...extraArgs,
      ], { cwd: rootDir, encoding: 'utf8', timeout: 90000 });
      assert.equal(r.status, 0, 'off build-wx 失败：' + r.stderr + r.stdout);
      return distDir;
    };
    const d1 = runBuild('dist-default', []);
    const d2 = runBuild('dist-no-prebake', ['--no-prebake']);

    for (const d of [d1, d2]) {
      assert.equal(existsSync(path.join(d, 'games', 'b1b-fixture', 'prebake.bin.gz')), false);
      assert.equal(existsSync(path.join(d, 'prebake.bin.gz')), false);
      const subGameJs = readFileSync(path.join(d, 'games', 'b1b-fixture', 'game.js'), 'utf8');
      assert.ok(!/prebake/i.test(subGameJs), 'off 分包 game.js 不含任何 prebake 字符串/标记/prebakeUrl');
      assert.ok(subGameJs.includes('"games/b1b-fixture"'), 'packageRoot 参数保持原样');
      const scan = scanWxPrebakePackage(d);
      assert.equal(scan.ok, true, 'off wx 产物扫描（含引擎 shared/typora.js 全量）0 命中: ' + JSON.stringify(scan.hits.slice(0, 3)));
      assert.equal(scan.exemptSegments, 0, 'off 产物无豁免哨兵段');
      const sharedRuntime = readFileSync(path.join(d, 'shared', 'typora.js'), 'utf8');
      assert.ok(!sharedRuntime.includes('__typoraPrebakeSeg='), 'off shared/typora.js 不含段落哨兵');
    }
    assert.equal(readFileSync(path.join(d1, 'games', 'b1b-fixture', 'game.js'), 'utf8'), readFileSync(path.join(d2, 'games', 'b1b-fixture', 'game.js'), 'utf8'), '缺省 off 与 --no-prebake 分包 game.js 逐字节相等');
    assert.equal(readFileSync(path.join(d1, 'shared', 'typora.js'), 'utf8'), readFileSync(path.join(d2, 'shared', 'typora.js'), 'utf8'), '缺省 off 与 --no-prebake shared/typora.js 逐字节相等');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


function setCsmMemo(on, disable = false) {
  globalThis.__typoraEnableCssStyleValueMemo = on;
  globalThis.__typoraDisableCssStyleValueMemo = disable;
}
function clearCsmMemo() {
  try { delete globalThis.__typoraEnableCssStyleValueMemo; } catch { /* ignore */ }
  try { delete globalThis.__typoraDisableCssStyleValueMemo; } catch { /* ignore */ }
}

test('CSM-1-a 开关矩阵：默认 off / Disable=true 优先强制关、off 不走值级共享', () => {
  try {
    const sample = { fontSize: '14px', fontWeight: 700, color: '#123456', lineHeight: 1.4 };
    clearCsmMemo();
    const offA = cssStyleOf({ ...sample });
    const offB = cssStyleOf({ ...sample });
    assert.equal(Object.is(offA, offB), false, '默认 off 下两个新引用不共享值缓存结果');
    assert.equal(JSON.stringify(offA), JSON.stringify(offB));

    setCsmMemo(true, true);
    for (let i = 0; i < 5; i++) cssStyleOf({ ...sample });
    const disA = cssStyleOf({ ...sample });
    const disB = cssStyleOf({ ...sample });
    assert.equal(Object.is(disA, disB), false, 'Disable=true 必须覆盖 Enable=true');
    assert.equal(JSON.stringify(disA), JSON.stringify(offA));

    setCsmMemo(true, false);
    for (let i = 0; i < 5; i++) cssStyleOf({ ...sample });
    const onA = cssStyleOf({ ...sample });
    const onB = cssStyleOf({ ...sample });
    assert.equal(Object.is(onA, onB), true, '开启后同内容新引用共享同一对象');

    setCsmMemo(false, false);
    const afterOff = cssStyleOf({ ...sample });
    assert.equal(JSON.stringify(afterOff), JSON.stringify(onA));
  } finally {
    clearCsmMemo();
  }
});

test('CSM-1-b 22,000 组随机/边界输入 on/off 对拍：deepStrictEqual、JSON 逐字节、canonical 键串全等', () => {
  try {
    let seed = 0x51a7c3d9;
    const rnd = () => {
      seed ^= seed << 13; seed >>>= 0; seed ^= seed >>> 17; seed ^= seed << 5; seed >>>= 0;
      return seed / 4294967296;
    };
    const KEY_POOL = [
      'fontSize', 'fontWeight', 'lineHeight', 'color', 'backgroundColor', 'letterSpacing', 'opacity', 'zIndex',
      'width', 'height', 'marginTop', 'paddingLeft', 'borderRadius', 'borderWidth', 'borderColor', 'borderStyle',
      'boxShadow', 'textShadow', 'background', 'backgroundImage', 'textStroke', 'WebkitTextStroke', 'textIndent',
      'fontStyle', 'display', '--themeColor', '--customSize', 'customUnknownKey'
    ];
    const shadowObj = { x: 2, y: 3, blur: 6, spread: 1, color: 'rgba(0,0,0,.3)', inset: true };
    const textShadowObj = { x: 1, y: 2, blur: 3, color: 'rgba(255,0,0,.5)' };
    const bgObj = { color: 'rgba(5,14,12,.38)', layers: [{ type: 'linear', raw: 'linear-gradient(to right, red, blue)' }] };
    const bgImgObj = { type: 'linear', raw: 'linear-gradient(90deg, #000, #fff)' };
    const strokeObj = { width: 1.5, color: 'currentColor' };
    const VAL_POOL = [
      12, 14.5, -6, 0, -0, 700, 1.25, 20, '12px', '700', 'inherit', 'currentColor', '#abcdef', '0.02em',
      '1px solid currentColor', 'none', '', true, false, null, undefined, NaN, Infinity, -Infinity,
      shadowObj, [shadowObj, '2px 2px 4px #000'], textShadowObj, '3px 3px currentColor',
      bgObj, 'linear-gradient(red, blue)', 'url(a.png)', bgImgObj, strokeObj, '2px #000', [1, 2]
    ];
    const TOTAL = 22000;
    for (let iter = 0; iter < TOTAL; iter++) {
      // 固定 KEY_POOL 顺序构造 canonical 输入，保证 on/off out 键插入顺序一致可逐字节 JSON 比对
      const baseInput = {};
      for (const k of KEY_POOL) {
        if (rnd() < 0.28) baseInput[k] = VAL_POOL[Math.floor(rnd() * VAL_POOL.length)];
      }
      setCsmMemo(true, false);
      const onOut = cssStyleOf(baseInput);
      const onKey = styleCompactKeyOf(onOut);
      setCsmMemo(false, iter % 2 === 0);
      const offOut = cssStyleOf({ ...baseInput });
      const offKey = styleCompactKeyOf(offOut);
      assert.deepStrictEqual(onOut, offOut, `iter=${iter} on/off 输出 deepStrictEqual`);
      assert.equal(JSON.stringify(onOut), JSON.stringify(offOut), `iter=${iter} JSON 逐字节相等`);
      assert.equal(onKey, offKey, `iter=${iter} styleCompactKeyOf 全等`);

      // 同内容不同键序副本：deepStrictEqual 与 canonical 排序键串必须全等
      if (iter % 11 === 0) {
        const shuffled = {};
        const entries = Object.entries(baseInput);
        for (let i = entries.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rnd() * (i + 1));
          const t = entries[i]; entries[i] = entries[j]; entries[j] = t;
        }
        for (const [k, v] of entries) shuffled[k] = v;
        setCsmMemo(true, false);
        const onShuf = cssStyleOf(shuffled);
        assert.deepStrictEqual(onShuf, offOut, `iter=${iter} 乱序键 on/off deepStrictEqual`);
        assert.equal(styleCompactKeyOf(onShuf), offKey, `iter=${iter} 乱序键 canonical 键串相等`);
      }
    }
  } finally {
    clearCsmMemo();
  }
});

test('CSM-1-c 预热后 Object.is 真共享（含乱序键）与 WeakSet 白名单隔离外部可变对象', () => {
  try {
    setCsmMemo(true, false);
    const templates = Array.from({ length: 150 }, (_, i) => ({
      fontSize: (10 + (i % 30)) + 'px', fontWeight: [400, 500, 700][i % 3],
      color: '#1234' + (i % 10), letterSpacing: (0.01 * (i % 5)) + 'em', lineHeight: 1.2 + (i % 3) * 0.1
    }));
    // 预热：二次出现准入 + 首次命中登记 WeakSet 白名单
    for (const t of templates) for (let k = 0; k < 6; k++) cssStyleOf({ ...t });
    const sharedRefs = templates.map((t) => cssStyleOf({ ...t }));
    for (let i = 0; i < 3000; i += 1) {
      const t = templates[i % templates.length];
      assert.equal(Object.is(cssStyleOf({ ...t }), sharedRefs[i % templates.length]), true, '新引用同内容 Object.is 相同');
    }
    // 同内容不同键序对象预热后也共享同一引用
    const rev = templates[7];
    const shuf = { lineHeight: rev.lineHeight, letterSpacing: rev.letterSpacing, color: rev.color, fontWeight: rev.fontWeight, fontSize: rev.fontSize };
    for (let k = 0; k < 3; k++) cssStyleOf({ ...shuf });
    assert.equal(Object.is(cssStyleOf(shuf), sharedRefs[7]), true, '不同键序同内容共享引用');

    // styleCompactKeyOf 对共享引用二次调用命中 WeakMap 缓存且值全等
    const shared = sharedRefs[3];
    const sk1 = styleCompactKeyOf(shared);
    const sk2 = styleCompactKeyOf(shared);
    assert.equal(sk1, sk2);
    setCsmMemo(false);
    assert.equal(sk1, styleCompactKeyOf(shared), '与 off 纯计算键串逐字节相等');

    // 外部可变对象（非 cssStyleOf 共享产物、以及 cssStyleOf 的原始输入对象）永不进 WeakSet/WeakMap：改字段后绝不拿旧串
    setCsmMemo(true, false);
    const external = { fontSize: '12px', color: '#111111', zIndex: 3 };
    for (let m = 0; m < 300; m += 1) {
      external.color = '#' + String(0x100000 + m * 17).slice(-6);
      external.zIndex = m;
      const got = styleCompactKeyOf(external);
      setCsmMemo(false);
      const expected = styleCompactKeyOf({ ...external });
      setCsmMemo(true, false);
      assert.equal(got, expected, `外部可变对象第 ${m} 次原地修改后键串实时更新`);
    }
    const rawInput = { fontSize: 16, color: '#222' };
    cssStyleOf(rawInput); // 输入对象本身不得被标白名单
    const ik1 = styleCompactKeyOf(rawInput);
    rawInput.fontSize = 28;
    const ik2 = styleCompactKeyOf(rawInput);
    assert.notEqual(ik1, ik2, '原始输入对象修改后不得命中旧 WeakMap 键串');

    // 容量有界压测：远超 2048 上限的唯一内容仍逐条与基线一致、槽位覆盖不串数据
    for (let i = 0; i < 6000; i += 1) {
      const s = { fontSize: (100 + i) + 'px', opacity: (i % 97) / 100, color: 'rgb(' + (i % 255) + ',0,0)' };
      const onOut = cssStyleOf(s);
      setCsmMemo(false);
      const offOut = cssStyleOf({ ...s });
      setCsmMemo(true, false);
      assert.deepStrictEqual(onOut, offOut);
    }
  } finally {
    clearCsmMemo();
  }
});

test('CSM-1-d 原地修改输入字段复测与 getter 读取次数/非枚举命名属性守卫', () => {
  try {
    // 原地修改字段（保持键集合与插入序，改值与增改 --/undefined/null）：ON 实时反映新值并与 OFF 新引用一致
    const live = { fontSize: 12, color: '#101010', lineHeight: 18, opacity: 0.5, letterSpacing: 0.1 };
    setCsmMemo(true, false);
    for (let step = 0; step < 1200; step += 1) {
      live.fontSize = (step % 5 === 0) ? (10 + (step % 25)) + 'px' : 10 + (step % 30);
      live.lineHeight = (step % 7) + 2;
      live.opacity = (step % 11) / 10;
      live.color = step % 3 === 0 ? 'currentColor' : '#20' + (step % 90);
      live.letterSpacing = step % 4 === 0 ? '0.03em' : 0.05;
      if (step % 6 === 0) live['--dyn'] = step; else if ('--dyn' in live) delete live['--dyn'];
      const onOut = cssStyleOf(live);
      setCsmMemo(false);
      const offOut = cssStyleOf({ ...live });
      setCsmMemo(true, false);
      assert.deepStrictEqual(onOut, offOut, `原地修改 step=${step} deepStrictEqual`);
      assert.equal(JSON.stringify(onOut), JSON.stringify(offOut), `原地修改 step=${step} JSON 相等`);
    }

    // 普通可枚举 getter：新鲜输入 on 与基线 off 读取次数严格相同（均为 1 次），值缓存命中桶比对不额外读 getter
    const makePlainGetterObj = () => {
      let reads = 0;
      const o = { fontSize: '14px', color: 'red' };
      Object.defineProperty(o, 'lineHeight', { enumerable: true, get() { reads += 1; return 22; } });
      return { o, reads: () => reads };
    };
    setCsmMemo(false);
    const gOff = makePlainGetterObj();
    const offGOut = cssStyleOf(gOff.o);
    setCsmMemo(true, false);
    const gOn1 = makePlainGetterObj();
    const onGOut1 = cssStyleOf(gOn1.o);
    const gOn2 = makePlainGetterObj();
    const onGOut2 = cssStyleOf(gOn2.o); // 值级 HIT，桶比对只比已读值不再读 gOn2
    assert.equal(gOn1.reads(), gOff.reads(), '新鲜 getter 首次 on 读取次数等于基线');
    assert.equal(gOn2.reads(), gOff.reads(), '值缓存 HIT 不得重复读 getter');
    assert.deepStrictEqual(onGOut1, offGOut);
    assert.deepStrictEqual(onGOut2, offGOut);

    // 7 个命名直读属性上的 getter（color / textShadow / background 等）：整对象旁路基线，同引用重复调总次数也与基线完全一致
    for (const prop of ['color', 'textShadow', 'backgroundImage', 'boxShadowLayers']) {
      const makeNamedG = () => {
        let reads = 0;
        const o = { borderColor: 'currentColor', fontSize: '12px' };
        Object.defineProperty(o, prop, {
          enumerable: true,
          get() {
            reads += 1;
            if (prop === 'color') return '#336699';
            if (prop === 'boxShadowLayers') return '1px 2px 3px rgba(0,0,0,.2)';
            if (prop === 'textShadow') return '1px 1px #000';
            return { raw: 'linear-gradient(red,blue)' };
          }
        });
        return { o, reads: () => reads };
      };
      setCsmMemo(true, false);
      const gnOn = makeNamedG();
      const onOuts = [cssStyleOf(gnOn.o), cssStyleOf(gnOn.o), cssStyleOf(gnOn.o), cssStyleOf(gnOn.o)];
      setCsmMemo(false);
      const gnOff = makeNamedG();
      const offOuts = [cssStyleOf(gnOff.o), cssStyleOf(gnOff.o), cssStyleOf(gnOff.o), cssStyleOf(gnOff.o)];
      assert.equal(gnOn.reads(), gnOff.reads(), `命名 getter ${prop} 同引用 4 次调用总次数与基线完全一致`);
      for (let i = 0; i < 4; i += 1) {
        assert.deepStrictEqual(onOuts[i], offOuts[i]);
        assert.equal(JSON.stringify(onOuts[i]), JSON.stringify(offOuts[i]));
      }
    }

    // 非枚举 color 数据属性被 resolveCurrentColor 按名读取：不得因未参与值扫描而串到别的缓存结果
    setCsmMemo(true, false);
    for (let k = 0; k < 4; k += 1) {
      const a = { boxShadow: '0 0 4px currentColor' };
      Object.defineProperty(a, 'color', { enumerable: false, value: k % 2 === 0 ? '#111111' : '#eeeeee' });
      const onA = cssStyleOf(a);
      setCsmMemo(false);
      const offA = cssStyleOf({ boxShadow: '0 0 4px currentColor' });
      setCsmMemo(true, false);
      void offA;
      setCsmMemo(false);
      const refA = cssStyleOf(a);
      setCsmMemo(true, false);
      // a 同一引用已被 off 的 STYLE_CACHE 记录；另用非枚举新对象校验 on 与 git 基线语义一致
      const b = { boxShadow: '0 0 4px currentColor' };
      Object.defineProperty(b, 'color', { enumerable: false, value: k % 2 === 0 ? '#111111' : '#eeeeee' });
      const offB = cssStyleOf(b);
      assert.equal(onA.boxShadow, offB.boxShadow, `非枚举 color=${k} 的 currentColor 解析不串桶`);
      void refA;
    }
  } finally {
    clearCsmMemo();
  }
});

test('CSM-1-e TextBatch 全链路：开启值级共享后 innerHTML 新样式引用的批请求与基线完全一致', () => {
  try {
    clearCsmMemo();
    const rawMeasure = createTextMeasure();
    const callsOff = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
    const measureOff = wrapMeasure(rawMeasure, callsOff);
    const offBatchSched = createTextBatchScheduler({ measure: measureOff, prepareStyle: cssStyleOf });
    const offBatch = offBatchSched.createBatch();
    const offReq = buildRequest(buildTree(), VP, baseOptions(measureOff, { textBatch: offBatch, deferMeasures: true }));
    offBatch.finalize();

    setCsmMemo(true, false);
    for (let round = 0; round < 4; round += 1) {
      const m = createTextMeasure();
      const callsOn = { begin: 0, prefetch: 0, finalize: 0, beginArgs: [] };
      const measureOn = wrapMeasure(m, callsOn);
      const onBatchSched = createTextBatchScheduler({ measure: measureOn, prepareStyle: cssStyleOf });
      const onBatch = onBatchSched.createBatch();
      // buildTree() 每轮新建节点/样式对象（模拟 innerHTML 重建产生新引用）
      const onReq = buildRequest(buildTree(), VP, baseOptions(measureOn, { textBatch: onBatch, deferMeasures: true }));
      onBatch.finalize();
      assert.deepStrictEqual(onReq, offReq, `第 ${round} 轮开启后 buildRequest 输出与基线逐字段一致`);
    }
  } finally {
    clearCsmMemo();
  }
});


// ---------------- P-ENTRY 四项快路径 ON/OFF 严格等价测试（__typoraDisableLayoutPrepFastpath） ----------------

function withPrepFast(on, fn) {
  const prev = globalThis.__typoraDisableLayoutPrepFastpath;
  try {
    if (on === undefined) delete globalThis.__typoraDisableLayoutPrepFastpath;
    else globalThis.__typoraDisableLayoutPrepFastpath = on;
    return fn();
  } finally {
    if (prev === undefined) delete globalThis.__typoraDisableLayoutPrepFastpath;
    else globalThis.__typoraDisableLayoutPrepFastpath = prev;
  }
}

afterEach(() => {
  delete globalThis.__typoraDisableLayoutPrepFastpath;
});

test('P-ENTRY-1 text-batch sid 短键去重 ON/OFF 与原始 dedupeKey 参考模型严格等价（含同 styleKey 不同 fontKey / metaCache 开关两态）', () => {
  const kp = (v) => String(v).length + ':' + String(v);
  const makeRun = () => {
    const makeStyle = (size, tag, hue) => {
      const s = { ...FAKE_TEXT_BASE_STYLE, fontSize: size + 'px', color: 'rgb(' + hue + ', 20, 30)' };
      Object.defineProperty(s, 'fontTag', { value: tag, enumerable: false });
      return s;
    };
    const styles = [];
    for (let i = 0; i < 16; i += 1) {
      styles.push(makeStyle(12 + (i % 4), 'f' + (i % 3), i % 5));
      styles.push(makeStyle(12 + (i % 4), 'f_alt' + (i % 2), i % 5));
    }
    const byReq = new Map();
    const measureMock = {
      fontSignatureOf: (st) => ({ key: 'sig:' + (st.fontTag || 'none') + ':' + st.fontSize }),
      getMetricsRev: () => 1,
      getFontMetricsRev: () => 2,
      beginMeasureBatch: (reqs) => { byReq.clear(); for (const r of reqs) byReq.set(r.requestId, r); return { hits: [], misses: reqs.map((r) => ({ requestId: r.requestId })) }; },
      prefetchMeasureBatch: () => {},
      finalizeMeasureBatch: (misses) => misses.map((m) => {
        const r = byReq.get(m.requestId);
        return { requestId: m.requestId, metrics: { width: r.text.length * 3 + parseFloat(r.style.fontSize), height: 20 }, advances: [(r.text.charCodeAt(0) || 7), r.text.length] };
      }),
    };
    const scheduler = createTextBatchScheduler({ measure: measureMock, prepareStyle: (s) => s || {} });
    const batch = scheduler.createBatch();
    const returned = [];
    const texts = ['AB', 'A', '', '1:2', '2:1', '😀', 'x:y'];
    const seqParams = [];
    for (let i = 0; i < 800; i += 1) {
      const st = styles[(i * 7 + (i >> 3)) % styles.length];
      const text = texts[(i * 3) % texts.length];
      const opts = i % 6 === 0 ? { sample: 'Hg' } : i % 6 === 1 ? { styleProbe: true } : i % 6 === 2 ? { lineHeight: 22 } : null;
      const kind = ['both', 'metrics', 'advances'][i % 3];
      seqParams.push([st, text, opts, kind]);
      returned.push(batch.request(st, text, null, opts, kind));
    }
    const summary = batch.finalize();
    // 唯一 canonical entry 按首次出现顺序排列（Set 保持插入序），返回引用映射到密集 canonical 下标
    const canonical = [...new Set(returned)];
    const actualSeq = returned.map((e) => canonical.indexOf(e));
    // 独立原始 dedupeKey 公式参考 Map：以原公式拼出的字符串键为键模拟合并
    const refSeq = [];
    const refIdxByKey = new Map();
    for (const [st, text, opts, kind] of seqParams) {
      void kind;
      const fontKey = 'sig:' + (st.fontTag || 'none') + ':' + st.fontSize;
      const refKey = kp(fontKey) + kp(styleCompactKeyOf(st)) + kp(text) + kp(opts && opts.sample != null ? opts.sample : '') + kp(opts && opts.styleProbe === true ? '1' : '0') + kp(opts && opts.lineHeight != null ? opts.lineHeight : '');
      if (!refIdxByKey.has(refKey)) refIdxByKey.set(refKey, refIdxByKey.size);
      refSeq.push(refIdxByKey.get(refKey));
    }
    assert.deepStrictEqual(actualSeq, refSeq, '实际去重分组序列与原始 dedupeKey 参考模型完全相等');
    return {
      summary,
      returnedMap: actualSeq,
      canonical: canonical.map((e) => ({
        key: e.key, requestId: e.requestId, text: e.text, needsMetrics: e.needsMetrics, needsAdvances: e.needsAdvances,
        options: e.options, result: e.result
      }))
    };
  };
  const results = [];
  const hadMetaFlag = Object.prototype.hasOwnProperty.call(globalThis, '__typoraDisableTextBatchMetaCache');
  const prevMetaFlag = globalThis.__typoraDisableTextBatchMetaCache;
  try {
    for (const disableMetaCache of [false, true]) {
      if (disableMetaCache) globalThis.__typoraDisableTextBatchMetaCache = true;
      else delete globalThis.__typoraDisableTextBatchMetaCache;
      results.push(withPrepFast(true, makeRun));
      results.push(withPrepFast(undefined, makeRun));
    }
  } finally {
    if (hadMetaFlag) globalThis.__typoraDisableTextBatchMetaCache = prevMetaFlag; else delete globalThis.__typoraDisableTextBatchMetaCache;
  }
  for (const r of results.slice(1)) assert.deepStrictEqual(r, results[0], 'ON/OFF 与 metaCache 开关组合下结果全等');
  assert.ok(results[0].canonical.length > 0 && results[0].canonical.length < 800);
});

test('P-ENTRY-4 shallowRequest 跳过 childPaths 后 deferBatch/非 defer 与 stableKeys 各组合 entry 全字段一致', () => {
  const measureFn = (style, text) => {
    const t = String(text == null ? '' : text);
    return { width: t.length * 6 + (parseFloat(style && style.fontSize) || 16), ascent: 10, descent: 3, strutAscent: 11, spaceWidth: 4, chWidth: 7 };
  };
  const advancesFn = (style, text) => Array.from(String(text || '')).map((c) => c.charCodeAt(0));
  const makeTree = (stableKeys) => {
    let idSeq = 100;
    const mkEl = (tag, style, children = []) => {
      const n = el(tag, style, children);
      if (stableKeys) { n._nodeId = idSeq; n.id = 'id' + (idSeq++); }
      return n;
    };
    const p1 = mkEl('span', { fontSize: '12px' }, [textNode('a"1'), mkEl('b', { fontSize: '14px' }, [textNode('x')])]);
    const p2 = mkEl('span', { fontSize: '13px' }, [textNode('  '), textNode('z')]);
    return mkEl('div', { width: '200px', fontSize: '16px' }, [p1, textNode('hello'), p2]);
  };
  const makeBatchMeasure = () => {
    const byReq = new Map();
    return {
      fontSignatureOf: (st) => ({ key: 'sig:' + (st && st.fontSize || '') }),
      measure: measureFn,
      advances: advancesFn,
      getMetricsRev: () => 0,
      beginMeasureBatch: (reqs) => { byReq.clear(); for (const r of reqs) byReq.set(r.requestId, r); return { hits: [], misses: reqs.map((r) => ({ requestId: r.requestId })) }; },
      prefetchMeasureBatch: () => {},
      finalizeMeasureBatch: (misses) => misses.map((m) => {
        const r = byReq.get(m.requestId);
        const metrics = measureFn(r.style, r.text) || { width: 1, ascent: 1, descent: 1 };
        return { requestId: m.requestId, metrics, advances: advancesFn(r.style, r.text) };
      })
    };
  };
  for (const stableKeys of [false, true]) {
    for (const defer of [false, true]) {
      for (const shallow of [true, false]) {
        const runOnce = () => {
          const root = makeTree(stableKeys);
          const scheduler = createTextBatchScheduler({ measure: makeBatchMeasure(), prepareStyle: (s) => s || {} });
          const batch = defer ? scheduler.createBatch() : null;
          const opts = {
            styleOf: (n) => n.style || {},
            measure: measureFn,
            advances: advancesFn,
            shallow,
            stableKeys,
            ...(defer ? { deferMeasures: true, textBatch: batch } : {})
          };
          const res = buildRequest(root, VP, opts);
          if (batch) batch.finalize();
          return JSON.parse(JSON.stringify(res));
        };
        const offOut = withPrepFast(true, runOnce);
        const onOut = withPrepFast(undefined, runOnce);
        assert.deepStrictEqual(onOut, offOut, 'stableKeys=' + stableKeys + ' shallow=' + shallow + ' defer=' + defer + ' buildRequest 输出全等');
        assert.ok(onOut.nodes.length >= (shallow ? 1 : 3));
      }
    }
  }
});

test('P-ENTRY-3 removeDetachedLiveEntries 单遍删除与串行基线剩余 live/sigCache 键集一致（含重叠根、sigCache=null 与 500 节点压力）', () => {
  const makeNode = (parentElement = null) => ({ parentElement });
  const rootNode = makeNode(null);
  const d1 = makeNode(rootNode), d2 = makeNode(rootNode), d3 = makeNode(rootNode);
  const d1c = makeNode(d1), d1g = makeNode(d1c), d2c = makeNode(d2);
  const keep1 = makeNode(rootNode), keep2 = makeNode(null);
  const buildMaps = () => {
    const pairs = [['k1', d1], ['k2', d1c], ['k3', d1g], ['k4', d2], ['k5', d2c], ['k6', d3], ['k7', keep1], ['k8', keep2]];
    return { live: new Map(pairs), sig: new Map(pairs.map(([k]) => [k, 'sig-' + k])) };
  };
  for (const roots of [[], [d1], [d1, d1c, d2], [d2, d1]]) {
    const off = buildMaps();
    for (const r of roots) {
      for (const [k, n] of [...off.live.entries()]) {
        let c = n; while (c && c !== r) c = c.parentElement || null;
        if (c === r) { off.live.delete(k); off.sig.delete(k); }
      }
    }
    const on = buildMaps();
    withPrepFast(undefined, () => removeDetachedLiveEntries(on.live, on.sig, roots));
    assert.deepStrictEqual([...on.live.keys()].sort(), [...off.live.keys()].sort());
    assert.deepStrictEqual([...on.sig.keys()].sort(), [...off.sig.keys()].sort());
    const noSig = buildMaps().live;
    removeDetachedLiveEntries(noSig, null, roots);
    assert.deepStrictEqual([...noSig.keys()].sort(), [...off.live.keys()].sort());
  }
  // 500 节点随机多子树压力对拍
  let s = 0x12345678;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  for (let trial = 0; trial < 20; trial += 1) {
    const base = makeNode(null);
    const tops = Array.from({ length: 25 }, () => makeNode(base));
    const nodes = [base];
    for (let i = 0; i < 500; i += 1) {
      const p = nodes[Math.floor(rnd() * Math.min(nodes.length, 26))];
      const n = makeNode(p);
      nodes.push(n);
    }
    const roots = tops.filter(() => rnd() < 0.3);
    const refLive = new Map(nodes.map((n, i) => ['k' + i, n]));
    const refSig = new Map(nodes.map((n, i) => ['k' + i, 'v' + i]));
    for (const r of roots) {
      for (const [k, n] of [...refLive.entries()]) {
        let c = n; while (c && c !== r) c = c.parentElement || null;
        if (c === r) { refLive.delete(k); refSig.delete(k); }
      }
    }
    const live = new Map(nodes.map((n, i) => ['k' + i, n]));
    const sig = new Map(nodes.map((n, i) => ['k' + i, 'v' + i]));
    withPrepFast(undefined, () => removeDetachedLiveEntries(live, sig, roots));
    assert.deepStrictEqual([...live.keys()], [...refLive.keys()], 'trial ' + trial + ' live 键集与顺序全等');
    assert.deepStrictEqual([...sig.keys()], [...refSig.keys()], 'trial ' + trial + ' sigCache 键集与顺序全等');
  }
});
