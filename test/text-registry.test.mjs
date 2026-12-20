import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createTextRegistry, styleCompactKeyOf, viewportBitsOf, f32BitsOf,
} from '../src/layout/text-registry.js';
import { createWasmKernel, encodeTextBundleBytes } from '../src/layout/wasm-kernel.js';
import { buildRequest } from '../src/layout/rust-backend.js';
import {
  TreeMutationObserver, takeInvalidations, bumpMetricsRev, peekMetricsRev,
} from '../compat/src/ui/tree.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const api = instance.exports;

const VP = { width: 320, height: 240 };
const VP_BITS = viewportBitsOf(VP);
const STYLE = { fontSize: '14px', lineHeight: '20px', fontFamily: 'Arial' };
const METRICS = {
  width: 20, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20,
  xHeight: 7, trimWidth: 20, chWidth: 8, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
};

function baseEntry(overrides = {}) {
  return {
    fontKey: 'font-key-a',
    styleCompactKey: styleCompactKeyOf(STYLE),
    text: 'AB',
    variant: { numeric: '', features: '', kerning: '', key: '' },
    viewportBits: VP_BITS,
    metricsRev: 0,
    metrics: METRICS,
    advances: [10, 10],
    ...overrides,
  };
}

test('TextRegistry.preload：校验 metricsRev/viewport/fontKey/metrics/advances/textId 与容量', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS });
  const first = registry.preload([baseEntry({ textId: 7 })]);
  assert.equal(first.accepted, 1);
  assert.equal(first.rejected, 0);
  assert.equal(first.entries, 1);
  assert.ok(first.bytes > 0);

  const rejected = registry.preload([
    baseEntry({ metricsRev: 1 }),
    baseEntry({ viewportBits: viewportBitsOf({ width: 321, height: 240 }) }),
    baseEntry({ fontKey: '' }),
    baseEntry({ styleCompactKey: '' }),
    baseEntry({ metrics: { width: Infinity, ascent: 14 } }),
    baseEntry({ advances: [10, NaN] }),
    baseEntry({ textId: 7, text: 'other' }),
  ]);
  assert.equal(rejected.accepted, 0);
  assert.equal(rejected.rejected, 7);
  const stats = registry.stats();
  assert.equal(stats.preloadRejectedByReason['stale-metrics-rev'], 1);
  assert.equal(stats.preloadRejectedByReason['viewport-mismatch'], 1);
  assert.equal(stats.preloadRejectedByReason['missing-font-key'], 1);
  assert.equal(stats.preloadRejectedByReason['missing-style-key'], 1);
  assert.equal(stats.preloadRejectedByReason['invalid-metrics'], 1);
  assert.equal(stats.preloadRejectedByReason['invalid-advances'], 1);
  assert.equal(stats.preloadRejectedByReason['text-id-mismatch'], 1);

  const tiny = createTextRegistry({ viewportBits: VP_BITS, maxPreloadEntries: 1 });
  assert.equal(tiny.preload([baseEntry({ text: 'A' })]).accepted, 1);
  const full = tiny.preload([baseEntry({ text: 'B' })]);
  assert.equal(full.accepted, 0);
  assert.equal(full.rejected, 1);
  assert.equal(tiny.stats().preloadRejectedByReason['capacity-entries'], 1);

  const byteLimited = createTextRegistry({ viewportBits: VP_BITS, maxPreloadBytes: 100 });
  const noRoom = byteLimited.preload([baseEntry()]);
  assert.equal(noRoom.accepted, 0);
  assert.equal(noRoom.rejected, 1);
  assert.equal(byteLimited.stats().preloadRejectedByReason['capacity-bytes'], 1);
});

test('TextRegistry.lookupPreload：命中返回纯数值拷贝，变体/rev/viewport 不匹配拒绝', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS });
  const input = baseEntry();
  assert.equal(registry.preload([input]).accepted, 1);
  input.metrics.width = 999;
  input.advances[0] = 999;

  const hit = registry.lookupPreload({
    fontKey: 'font-key-a',
    styleCompactKey: styleCompactKeyOf(STYLE),
    text: 'AB',
    variant: { key: '' },
    viewportBits: VP_BITS,
    metricsRev: 0,
  });
  assert.ok(hit);
  assert.equal(hit.source, 'preload');
  assert.equal(hit.metrics.width, 20);
  assert.deepEqual(hit.advances, [10, 10]);
  assert.equal(hit.metricsRev, 0);
  hit.metrics.width = 1;
  hit.advances[0] = 1;
  const again = registry.lookupPreload({ ...baseEntry() });
  assert.equal(again.metrics.width, 20, 'lookup 不保留调用方引用');
  assert.deepEqual(again.advances, [10, 10]);

  assert.equal(registry.lookupPreload(baseEntry({ variant: { key: 'tnum' } })), null);
  assert.equal(registry.lookupPreload(baseEntry({ text: 'CD' })), null);
  assert.equal(registry.lookupPreload(baseEntry({ styleCompactKey: styleCompactKeyOf({ fontSize: '16px' }) })), null);

  assert.equal(registry.setMetricsRev(1, 'fonts-ready').clearedPreload, 1);
  assert.equal(registry.lookupPreload(baseEntry({ metricsRev: 1 })), null, '旧 preload 被清空');
  assert.equal(registry.preload([baseEntry({ metricsRev: 0 })]).accepted, 0);

  assert.equal(registry.preload([baseEntry({ metricsRev: 1 })]).accepted, 1);
  const vpChanged = registry.setViewportBits(viewportBitsOf({ width: 640, height: 480 }));
  assert.equal(vpChanged.changed, true);
  assert.equal(vpChanged.clearedPreload, 1);
});

test('TextRegistry.internBundle：内容寻址包含 metricsRev/f32 bits/inline NodeId，不保留对象引用', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS });
  const bundle = {
    text: 'AB',
    inline: [{ kind: 'text', width: 20, ascent: 14, descent: 4, strutAscent: 14, text: 'AB', textOffset: 0, advances: [10, 10], lineAscent: 14, lineBoxHeight: 20 }],
    textMetrics: { width: 20, ascent: 14, descent: 4, strutAscent: 14, xHeight: 7, lineAscent: 14, lineBoxHeight: 20 },
    fontMetrics: { ascent: 14, descent: 4, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 },
    metricsRev: 0,
  };
  const a = registry.internBundle(bundle);
  const b = registry.internBundle({ ...bundle });
  assert.equal(a.textId, b.textId);
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.ok(a.key.length > 0);
  assert.ok(a.canonicalBytes instanceof Uint8Array);

  bundle.text = 'CHANGED';
  const looked = registry.lookupBundle(a.textId);
  assert.equal(looked.bundle.text, 'AB', 'registry 不保留原对象引用');
  looked.bundle.text = 'MUTATED';
  assert.equal(registry.lookupBundle(a.textId).bundle.text, 'AB');

  const rev1 = registry.internBundle({ ...looked.bundle, metricsRev: 1 });
  assert.notEqual(rev1.textId, a.textId, 'metrics_rev 变化必须新 TextId');
  const inlineEl = registry.internBundle({
    ...looked.bundle,
    inline: [{ kind: 'element', nodeId: 1 }],
  });
  assert.notEqual(inlineEl.textId, a.textId, 'inline element NodeId 改变须新 id');
  const inlineEl2 = registry.internBundle({
    ...looked.bundle,
    inline: [{ kind: 'element', nodeId: 2 }],
  });
  assert.notEqual(inlineEl2.textId, inlineEl.textId);
  const negZero = registry.internBundle({
    ...looked.bundle,
    textMetrics: { ...looked.bundle.textMetrics, width: -0 },
  });
  const posZero = registry.internBundle({
    ...looked.bundle,
    textMetrics: { ...looked.bundle.textMetrics, width: 0 },
  });
  assert.notEqual(negZero.textId, posZero.textId, 'TextBundle 规范字节保留 f32 原始 bits（-0.0 不静默改写）');

  // bytes 编码含 bundle 末尾 metrics_rev（u32 LE）
  const bytes0 = encodeTextBundleBytes({ text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 });
  const bytes9 = encodeTextBundleBytes({ text: '', inline: null, textMetrics: null, fontMetrics: null, metricsRev: 9 });
  assert.equal(bytes0.length, bytes9.length);
  assert.equal(bytes0[bytes0.length - 4], 0);
  assert.equal(bytes9[bytes9.length - 4], 9);
});

test('TextRegistry.internBundle：LRU 上限 4096 条/8MiB 与 invalidateMetrics', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS, maxBundles: 2, maxBundleBytes: 4096 });
  const mk = (text, rev = 0) => ({ text, inline: null, textMetrics: null, fontMetrics: null, metricsRev: rev });
  const first = registry.internBundle(mk('one'));
  const second = registry.internBundle(mk('two'));
  registry.lookupBundle(first.textId); // touch first
  const third = registry.internBundle(mk('three'));
  assert.equal(registry.lookupBundle(second.textId), null, '最久未使用条目被淘汰');
  assert.equal(registry.lookupBundle(first.textId).bundle.text, 'one');
  assert.equal(registry.lookupBundle(third.textId).bundle.text, 'three');
  assert.ok(registry.stats().bundleBytes <= 4096);

  const before = registry.stats();
  const inv = registry.invalidateMetrics('fonts-ready');
  assert.equal(inv.clearedBundles, before.bundles);
  assert.equal(registry.lookupBundle(first.textId), null);
  assert.equal(registry.stats().bundles, 0);

  const oversized = createTextRegistry({ viewportBits: VP_BITS, maxBundleBytes: 32 });
  assert.throws(() => oversized.internBundle(mk('too-large')));
});

test('TextRegistry 压测：5000 条 bundle 不超 4096 条上限', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS });
  for (let index = 0; index < 5000; index += 1) {
    registry.internBundle({ text: 'item-' + index, inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 });
  }
  const stats = registry.stats();
  assert.ok(stats.bundles <= 4096);
  assert.ok(stats.bundleBytes <= 8 * 1024 * 1024);
});

test('wasm-kernel 注入 TextRegistry：TextBundle 携带当前 metricsRev 并走内容寻址', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS });
  const captured = [];
  const original = registry.internBundle;
  registry.internBundle = (bundle) => {
    captured.push(JSON.parse(JSON.stringify(bundle)));
    return original(bundle);
  };
  const prev = {
    v2: globalThis.__typoraKernelV2,
    disable: globalThis.__typoraDisableKernelV2,
    probe: globalThis.__typoraKernelV2Probe,
  };
  globalThis.__typoraKernelV2 = true;
  delete globalThis.__typoraDisableKernelV2;
  try {
    const kernel = createWasmKernel(api, { textRegistry: registry, getMetricsRev: () => 7 });
    assert.equal(kernel.kernelV2Available, true);
    const text = { tagName: '#text', tag: '#text', nodeType: 3, text: 'AB', textContent: 'AB', children: [], childNodes: [], style: {} };
    const root = {
      tagName: 'body', tag: 'body', nodeType: 1,
      style: { width: '320px', height: '240px', fontSize: '14px', lineHeight: '20px' },
      _children: [text], children: [], childNodes: [text], text: '',
    };
    const request = buildRequest(root, VP, {
      measure: (style, value) => ({ ...METRICS, width: String(value || '').length * 10 }),
      advances: (style, value) => Array.from(String(value || '')).map(() => 10),
    });
    const response = kernel.layout(request);
    assert.ok(response && Array.isArray(response.nodes) && response.nodes.length >= 1);
    assert.ok(captured.length >= 1);
    assert.ok(captured.every((bundle) => bundle.metricsRev === 7), '空/非空 TextBundle 均带当前 metricsRev');
  } finally {
    if (prev.v2 === undefined) delete globalThis.__typoraKernelV2; else globalThis.__typoraKernelV2 = prev.v2;
    if (prev.disable === undefined) delete globalThis.__typoraDisableKernelV2; else globalThis.__typoraDisableKernelV2 = prev.disable;
    if (prev.probe === undefined) delete globalThis.__typoraKernelV2Probe; else globalThis.__typoraKernelV2Probe = prev.probe;
  }
});

test('tree observer metricsRev：bumpMetricsRev 同步到 takeInvalidations 与对象属性', () => {
  bumpMetricsRev(5);
  assert.equal(peekMetricsRev(), 5);
  assert.equal(TreeMutationObserver.metricsRev, 5);
  const batch = takeInvalidations();
  assert.equal(batch.metricsRev, 5);
  assert.equal(TreeMutationObserver.getMetricsRev(), 5);
  TreeMutationObserver.bumpMetricsRev(9);
  assert.equal(TreeMutationObserver.getMetricsRev(), 9);
  assert.equal(takeInvalidations().metricsRev, 9);
});

test('TextRegistry.preload/lookupPreload：长度前缀键近碰撞不串扰，容量拒绝/覆盖/失效语义不变', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS });
  const cases = [
    { name: 'AB-empty', width: 11, entry: baseEntry({ text: 'AB', sample: '', styleCompactKey: 'style-A', fontKey: 'font-A', variant: { key: 'v' }, metrics: { ...METRICS, width: 11 } }) },
    { name: 'A-B', width: 22, entry: baseEntry({ text: 'A', sample: 'B', styleCompactKey: 'style-A', fontKey: 'font-A', variant: { key: 'v' }, metrics: { ...METRICS, width: 22 } }) },
    { name: 'colon', width: 33, entry: baseEntry({ text: 'A:B', sample: '', lineHeight: '20px', styleProbe: true, styleCompactKey: 'style:A', fontKey: 'font:A', variant: { key: 'v:x' }, metrics: { ...METRICS, width: 33 } }) },
    { name: 'quote-nul', width: 44, entry: baseEntry({ text: 'A"B\nC\0D', sample: 'S', lineHeight: '18px', styleCompactKey: '风格|A', fontKey: 'font|A', variant: { key: 'v' }, metrics: { ...METRICS, width: 44 } }) },
    { name: 'emoji', width: 55, entry: baseEntry({ text: '😀', sample: '', styleCompactKey: '风格😀', fontKey: 'font😀', variant: { key: 'v' }, metrics: { ...METRICS, width: 55 } }) },
  ];
  const lookupOf = (entry, overrides = {}) => ({
    fontKey: entry.fontKey,
    styleCompactKey: entry.styleCompactKey,
    text: entry.text,
    variant: entry.variant,
    viewportBits: entry.viewportBits,
    metricsRev: entry.metricsRev,
    sample: entry.sample != null ? entry.sample : (entry.options && entry.options.sample != null ? entry.options.sample : ''),
    styleProbe: entry.styleProbe === true || !!(entry.options && entry.options.styleProbe === true),
    lineHeight: entry.lineHeight != null ? entry.lineHeight : (entry.options && entry.options.lineHeight != null ? entry.options.lineHeight : ''),
    ...overrides,
  });
  for (const item of cases) {
    const res = registry.preload([item.entry]);
    assert.equal(res.accepted, 1, item.name + ' preload accepted');
    assert.equal(res.rejected, 0, item.name + ' preload rejected');
  }
  assert.equal(registry.stats().preloadEntries, cases.length);

  for (const item of cases) {
    const hit = registry.lookupPreload(lookupOf(item.entry));
    assert.ok(hit, item.name + ' exact lookup must hit');
    assert.equal(hit.metrics.width, item.width, item.name + ' must return its own metrics');
  }
  // text/sample 边界近碰撞：A+B 与 AB 共享全部其他字段，但不能互相命中/覆盖。
  assert.equal(registry.lookupPreload(lookupOf(cases[1].entry)).metrics.width, 22);
  assert.equal(registry.lookupPreload(lookupOf(cases[0].entry)).metrics.width, 11);
  assert.equal(registry.lookupPreload(lookupOf(cases[0].entry, { sample: 'B' })), null, 'AB+B 不得命中 A+B');
  assert.equal(registry.lookupPreload(lookupOf(cases[1].entry, { text: 'AB', sample: '' })).metrics.width, 11, 'A+B 改 text/sample 应落回 AB 条目');
  assert.equal(registry.lookupPreload(lookupOf(cases[0].entry, { fontKey: 'font-B' })), null, '不同字体签名不得命中');
  assert.equal(registry.lookupPreload(lookupOf(cases[0].entry, { styleCompactKey: 'style-B' })), null, '不同 styleCompactKey 不得命中');
  assert.equal(registry.lookupPreload(lookupOf(cases[0].entry, { variant: { key: 'v2' } })), null, '不同 variant 不得命中');
  assert.equal(registry.lookupPreload(lookupOf(cases[2].entry, { variant: { key: 'v' } })), null, '标点/冒号字段不得串扰');
  assert.equal(registry.lookupPreload(lookupOf(cases[2].entry, { styleCompactKey: 'style-A' })), null);
  assert.equal(registry.lookupPreload(lookupOf(cases[3].entry, { sample: 'S2' })), null);

  // preload 容量为拒绝新键而非 LRU 淘汰；同键覆盖不占新容量；invalidate 清理后不再命中。
  const tiny = createTextRegistry({ viewportBits: VP_BITS, maxPreloadEntries: 2 });
  const t1 = baseEntry({ text: 'X', sample: 'Y', styleCompactKey: 's', fontKey: 'f', variant: { key: 'v' }, metrics: { ...METRICS, width: 61 } });
  const t2 = baseEntry({ text: 'XY', sample: '', styleCompactKey: 's', fontKey: 'f', variant: { key: 'v' }, metrics: { ...METRICS, width: 62 } });
  const t3 = baseEntry({ text: 'X', sample: '', styleCompactKey: 's', fontKey: 'f', variant: { key: 'v' }, metrics: { ...METRICS, width: 63 } });
  assert.equal(tiny.preload([t1]).accepted, 1);
  assert.equal(tiny.preload([t2]).accepted, 1);
  const rejected = tiny.preload([t3]);
  assert.equal(rejected.accepted, 0);
  assert.equal(rejected.rejected, 1);
  assert.equal(tiny.stats().preloadRejectedByReason['capacity-entries'], 1);
  assert.equal(tiny.lookupPreload(lookupOf(t1)).metrics.width, 61);
  assert.equal(tiny.lookupPreload(lookupOf(t2)).metrics.width, 62);
  assert.equal(tiny.lookupPreload(lookupOf(t3)), null);
  const overwrite = tiny.preload([{ ...t1, metrics: { ...METRICS, width: 77 } }]);
  assert.equal(overwrite.accepted, 1, '满容量时同键覆盖仍应接受');
  assert.equal(tiny.stats().preloadEntries, 2);
  assert.equal(tiny.lookupPreload(lookupOf(t1)).metrics.width, 77);
  assert.equal(tiny.invalidateMetrics('a4-test').clearedPreload, 2);
  assert.equal(tiny.lookupPreload(lookupOf(t1)), null);
  assert.equal(tiny.stats().preloadEntries, 0);
});

test('TextRegistry：touchBundleByIdAtEpoch 与双向链表 LRU 顺序/淘汰语义保持', () => {
  const registry = createTextRegistry({ viewportBits: VP_BITS, maxBundles: 3, maxBundleBytes: 65536 });
  const mk = (text) => ({ text, inline: null, textMetrics: null, fontMetrics: null, metricsRev: 0 });
  const a = registry.internBundle(mk('lru-a'));
  const b = registry.internBundle(mk('lru-b'));
  const c = registry.internBundle(mk('lru-c'));
  const epoch = registry.getBundleEpoch();
  assert.equal(registry.touchBundleByIdAtEpoch(a.textId, epoch), true, 'epoch 匹配 touch 成功');
  assert.equal(registry.touchBundleByIdAtEpoch(a.textId, epoch - 1), false, 'epoch 不匹配拒绝');
  assert.equal(registry.touchBundleByIdAtEpoch(999999, epoch), false, '未知 id 拒绝');
  const d = registry.internBundle(mk('lru-d'));
  assert.equal(registry.lookupBundle(b.textId), null, '最久未使用 b 被淘汰');
  assert.equal(registry.lookupBundle(a.textId).bundle.text, 'lru-a', 'a 因 touch 保留');
  assert.equal(registry.lookupBundle(c.textId).bundle.text, 'lru-c');
  assert.equal(registry.lookupBundle(d.textId).bundle.text, 'lru-d');
  registry.internBundle(mk('lru-c'));
  const e = registry.internBundle(mk('lru-e'));
  assert.equal(registry.lookupBundle(a.textId), null, 'internBundle 命中 touch 后 a 被淘汰');
  assert.equal(registry.lookupBundle(c.textId).bundle.text, 'lru-c');
  assert.equal(registry.lookupBundle(e.textId).bundle.text, 'lru-e');
  const epochAfter = registry.getBundleEpoch();
  assert.notEqual(epochAfter, epoch, '淘汰推进 bundleEpoch');
  assert.equal(registry.touchBundleByIdAtEpoch(c.textId, epoch), false, 'epoch 变化后旧 epoch 快路径拒绝');
  assert.equal(registry.touchBundleByIdAtEpoch(c.textId, epochAfter), true, '新 epoch touch 成功');
  assert.equal(registry.stats().bundles, 3);
  registry.clear();
  assert.equal(registry.stats().bundles, 0, 'clear 清空条目');
  const f = registry.internBundle(mk('lru-f'));
  const g = registry.internBundle(mk('lru-g'));
  assert.equal(registry.touchBundleByIdAtEpoch(f.textId, registry.getBundleEpoch()), true);
  assert.equal(registry.lookupBundle(g.textId).bundle.text, 'lru-g');
  assert.equal(registry.stats().bundles, 2, 'clear 后链表重建正常');
});
