import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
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
import * as PT from '../src/layout/prebake-table.js';
import { buildPrebakeTable } from '../tools/prebake/build-table.mjs';
import { scanPrebakePackage, PREBAKE_FORBIDDEN_PATTERNS } from '../tools/prebake/scan-package.mjs';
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
  '__typoraDisableUsedFontFamily',
];
afterEach(() => {
  for (const k of B1_GLOBAL_KEYS) { try { delete globalThis[k]; } catch { /* ignore */ } }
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
    assert.ok(!built.table.entries.some((e) => e.styleKey === expectedSK), label + ' 前置：变异样式不在预烘表内');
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

test('B1-8 64 位双哈希顺序无关、同哈希歧义组与坏 fontStylePrefix 条目在加载期剔除防错命中', () => {
  const hA = PT.hashStyle64({ fontSize: '14px', color: 'red', width: '20px' });
  const hB = PT.hashStyle64({ width: '20px', color: 'red', fontSize: '14px' });
  assert.deepStrictEqual(hA, hB, 'hashStyle64 对键插入顺序无关');

  const env = makeB1Env();
  const baseEntry = buildB1TestTable(loadB1ManifestCandidates(), env).table.entries[0];
  // 人为构造同一 (h1,h2) 下两个不同 styleKey/fontKey 的恶意/碰撞条目
  const evilA = { ...baseEntry };
  const evilB = { ...baseEntry, styleKey: baseEntry.styleKey + '-different', fontKey: baseEntry.fontKey + '-diff' };
  evilB.fontStylePrefix = PT.fontStylePrefixOf(evilB.fontKey, evilB.styleKey);
  const table = {
    header: {
      schemaVersion: PT.PREBAKE_SCHEMA_VERSION,
      engineHash: B1_ENGINE_HASH,
      rulesDigest: PT.computeRulesDigest(B1_RULES),
      baselineOff: false,
      fontSig: PT.fontSigVersionToken(),
      metricsRev: 0,
      partition: { viewportBits: viewportBitsOf(env.vpRef.v), parentFontPx: 0, rootFontPx: 16 },
    },
    entries: [evilA, evilB],
  };
  const builtIdx = PT.buildPrebakeIndex(table, {
    engineHash: B1_ENGINE_HASH,
    rulesDigest: PT.computeRulesDigest(B1_RULES),
    baselineOff: false,
    fontSig: PT.fontSigVersionToken(),
    metricsRev: 0,
    viewportBits: viewportBitsOf(env.vpRef.v),
    parentFontPx: 0,
    rootFontPx: 16,
  });
  assert.ok(builtIdx.index, '索引仍构建');
  let remaining = 0;
  for (const list of builtIdx.index.values()) remaining += list.length;
  assert.equal(remaining, 0, '同 (h1,h2) 歧义组被整组剔除，宁可回退绝不错命中');

  // 坏 fontStylePrefix 条目（与 fontKey/styleKey 公式不一致）加载期剔除
  const badPrefix = { ...baseEntry, fontStylePrefix: 'corrupted-prefix' };
  table.entries = [badPrefix];
  const builtIdx2 = PT.buildPrebakeIndex(table, {
    engineHash: B1_ENGINE_HASH,
    rulesDigest: PT.computeRulesDigest(B1_RULES),
    baselineOff: false,
    fontSig: PT.fontSigVersionToken(),
    metricsRev: 0,
    viewportBits: viewportBitsOf(env.vpRef.v),
    parentFontPx: 0,
    rootFontPx: 16,
  });
  assert.equal(builtIdx2.entriesLoaded, 0, 'fontStylePrefix 与 fontKey/styleKey 不符的条目被拒绝加载');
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
