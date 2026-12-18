import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  createShapingCache,
  createBoundedCacheMap,
  runRecordBytes,
  SHAPING_CACHE_LIMITS,
} from '../src/text/shaping-cache.js';
import { createTextMeasure } from '../src/text/measure.js';

test('shaping-cache：默认预算符合冻结值，嵌套 LRU touch/淘汰语义正确', () => {
  assert.deepEqual(SHAPING_CACHE_LIMITS.glyphAdvance, { entries: 4096, bytes: 256 * 1024 });
  assert.deepEqual(SHAPING_CACHE_LIMITS.run, { entries: 2048, bytes: 1024 * 1024 });
  assert.deepEqual(SHAPING_CACHE_LIMITS.node, { entries: 2048, bytes: 512 * 1024 });
  assert.deepEqual(SHAPING_CACHE_LIMITS.advances, { entries: 2048, bytes: 512 * 1024 });
  assert.deepEqual(SHAPING_CACHE_LIMITS.probes, { entries: 2048, bytes: 256 * 1024 });
  assert.deepEqual(SHAPING_CACHE_LIMITS.fontMetrics, { entries: 256, bytes: 64 * 1024 });

  const cache = createShapingCache({
    glyphAdvance: { entries: 2, bytes: 1024 },
    run: { entries: 2, bytes: 1024 },
    node: { entries: 2, bytes: 1024 },
    advances: { entries: 2, bytes: 1024 },
    probes: { entries: 2, bytes: 1024 },
    fontMetrics: { entries: 2, bytes: 1024 },
  });
  assert.equal(cache.glyphAdvance.set(1, 10, 1.5), true);
  assert.equal(cache.glyphAdvance.set(1, 20, 2.5), true);
  assert.equal(cache.glyphAdvance.get(1, 10), 1.5, 'get 命中并 touch');
  assert.equal(cache.glyphAdvance.set(1, 30, 3.5), true);
  assert.equal(cache.glyphAdvance.has(1, 10), true);
  assert.equal(cache.glyphAdvance.has(1, 20), false, '最久未用 20 被淘汰');
  assert.equal(cache.glyphAdvance.has(1, 30), true);
  assert.equal(cache.glyphAdvance.evictions, 1);
  assert.equal(cache.glyphAdvance.entries, 2);

  // 单条超限不缓存且不驱逐旧条目
  const before = cache.run.entries;
  assert.equal(cache.run.set(1, 'huge', { text: 'x'.repeat(100), advances: new Float64Array(100) }, 2048), false);
  assert.equal(cache.run.entries, before);
  assert.equal(runRecordBytes({ text: 'abc', advances: new Float64Array(3) }), 48 + 6 + 24);

  // 标定状态与 clear
  cache.markCalibrated(7, false);
  assert.equal(cache.isCalibrated(7), true);
  assert.equal(cache.isSplitDisabled(7), true);
  cache.markCalibrated(8, true);
  assert.equal(cache.isSplitDisabled(8), false);
  cache.clear();
  assert.equal(cache.isCalibrated(7), false);
  assert.equal(cache.run.entries, 0);
  assert.equal(cache.glyphAdvance.entries, 0);
  assert.equal(cache.cacheBytes().total, 0);
});

test('shaping-cache：默认上限压测（L0/L1/L2/advances/probes）触发 LRU 且总预算 <=3 MiB', () => {
  const cache = createShapingCache();
  for (let i = 0; i < 5000; i += 1) cache.glyphAdvance.set(1, i, i * 0.5);
  for (let i = 0; i < 2300; i += 1) {
    cache.run.set(1, 'r' + i, { text: 'r' + i, width: 10, advances: new Float64Array(2), scalars: 2, kind: 'safe', source: 'canvas' });
  }
  for (let i = 0; i < 2300; i += 1) {
    cache.node.set(1, 'n' + i, { width: i }, 200);
    cache.advances.set(1, 'a' + i, [i], 200);
    cache.probes.set('p' + i, { strutAscent: 1, natural: 2 }, 100);
  }
  for (let i = 0; i < 300; i += 1) cache.fontMetrics.set(i, { xHeight: 1, spaceWidth: 2, chWidth: 3 }, 300);
  const bytes = cache.cacheBytes();
  assert.ok(cache.glyphAdvance.entries <= 4096 && cache.glyphAdvance.bytes <= 256 * 1024);
  assert.ok(cache.run.entries <= 2048 && cache.run.bytes <= 1024 * 1024);
  assert.ok(cache.node.entries <= 2048 && cache.node.bytes <= 512 * 1024);
  assert.ok(cache.advances.entries <= 2048 && cache.advances.bytes <= 512 * 1024);
  assert.ok(cache.probes.entries <= 2048 && cache.probes.bytes <= 256 * 1024);
  assert.ok(cache.fontMetrics.entries <= 256 && cache.fontMetrics.bytes <= 64 * 1024);
  assert.ok(bytes.total <= 3 * 1024 * 1024, 'total bytes ' + bytes.total);
  assert.equal(bytes.total, bytes.glyphAdvance + bytes.run + bytes.node + bytes.advances + bytes.probes + bytes.fontMetrics);
  assert.ok(cache.glyphAdvance.evictions > 0);
  assert.ok(cache.run.evictions > 0);
  assert.ok(cache.node.evictions > 0);
  assert.ok(cache.advances.evictions > 0);
  assert.ok(cache.probes.evictions > 0);

  const map = createBoundedCacheMap({ name: 'm', maxEntries: 2, maxBytes: 256, sizeOf: () => 100 });
  map.set('a', 1); map.set('b', 2); map.set('c', 3);
  assert.equal(map.has('a'), false);
  assert.equal(map.size, 2);
  map.clear();
  assert.equal(map.entries, 0);
});

// ---- 纯 Node canvas 桩 ----
const originalDocument = globalThis.document;
const fakeContexts = [];
function installFakeDocument() {
  const makeCtx = () => {
    const ctx = {
      font: '', letterSpacing: '0px',
      measureText(text) {
        const value = String(text == null ? '' : text);
        const match = /(\d+(?:\.\d+)?)px/.exec(String(this.font || ''));
        const size = match ? Number(match[1]) : 16;
        let width = 0;
        for (const ch of Array.from(value)) {
          if (ch === ' ') width += (5 * size) / 10;
          else if (ch >= 'A' && ch <= 'Z') width += (12 * size) / 10;
          else if (ch.codePointAt(0) > 0x2e80) width += (16 * size) / 10;
          else width += 10 * (size / 10);
        }
        return {
          width,
          fontBoundingBoxAscent: size * 0.8,
          fontBoundingBoxDescent: size * 0.2,
          actualBoundingBoxAscent: size * 0.8,
          actualBoundingBoxDescent: size * 0.2,
        };
      },
    };
    fakeContexts.push(ctx);
    return ctx;
  };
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
  for (const key of ['__typoraDisableShapingCache', '__typoraDisableFontSignatureV2', '__typoraMeasureProfiler']) {
    try { delete globalThis[key]; } catch { /* ignore */ }
  }
});

const BASE_STYLE = {
  fontFamily: 'TestFont', fontSize: '10px', fontWeight: '400', fontStyle: 'normal',
  fontStretch: 'normal', letterSpacing: 'normal', wordSpacing: 'normal',
  fontVariantNumeric: 'normal', fontFeatureSettings: 'normal', fontKerning: 'auto',
  lineHeight: 'normal', textTransform: 'none',
};

test('measure 接入 shaping-cache：preloadGlyphAdvances/preloadRuns 喂入与命中计数', () => {
  delete globalThis.__typoraDisableShapingCache;
  delete globalThis.__typoraDisableFontSignatureV2;
  const measure = createTextMeasure({ domProbes: false });
  const g1 = measure.preloadGlyphAdvances([{ styleCss: BASE_STYLE, text: 'abc 123' }]);
  assert.deepEqual(g1, { chars: 6, cached: 0, measured: 6 });
  const snapAfterG1 = measure.profiler.snapshot();
  assert.equal(measure.shapingCache.glyphAdvance.entries, 6);
  assert.equal(snapAfterG1.cacheBytes.glyphAdvance, 6 * 64);
  assert.equal(snapAfterG1.cacheBytes.total, 6 * 64);
  const g2 = measure.preloadGlyphAdvances([{ styleCss: BASE_STYLE, text: 'abc 123' }]);
  assert.deepEqual(g2, { chars: 6, cached: 6, measured: 0 });
  assert.equal(measure.profiler.snapshot().ctx.measureTextCalls, snapAfterG1.ctx.measureTextCalls, '第二次预载零 measureText');

  const r1 = measure.preloadRuns([{ style: BASE_STYLE, text: 'hello world', kind: 'text', role: '' }]);
  assert.ok(r1.runWarmed >= 2);
  assert.ok(r1.runHits === 0);
  assert.equal(r1.runCacheEntries, measure.shapingCache.run.entries);
  const r2 = measure.preloadRuns([{ style: BASE_STYLE, text: 'hello world', kind: 'text', role: '' }]);
  assert.equal(r2.runWarmed, 0);
  assert.ok(r2.runHits >= 3);
  const blank = measure.preloadRuns([{ style: BASE_STYLE, text: '   ', kind: 'text', role: '' }]);
  assert.equal(blank.runWarmed, 0);
  const snap = measure.profiler.snapshot();
  assert.ok(snap.preload.glyphs >= 6);
  assert.ok(snap.preload.runs >= 2);
  assert.ok(snap.preload.entries >= 4);
  assert.ok(snap.run.misses >= 2);
  assert.ok(snap.run.hits >= 3);
});

test('词级拼装命中路径：0 新增 run/glyph miss，≤1 次整串校验 measureText', () => {
  delete globalThis.__typoraDisableShapingCache;
  const measure = createTextMeasure({ domProbes: false });
  // 先热身 fontMetrics + 预载词表 run / 字符 L0
  measure.measure(BASE_STYLE, 'seed', { host: null });
  measure.preloadRuns([
    { style: BASE_STYLE, text: 'hello', kind: 'text', role: '' },
    { style: BASE_STYLE, text: 'world', kind: 'text', role: '' },
  ]);
  measure.preloadGlyphAdvances([{ styleCss: BASE_STYLE, text: 'abcdefghijklmnopqrstuvwxyz' }]);
  const before = measure.profiler.snapshot();
  const result = measure.advances(BASE_STYLE, 'hello world', { host: null });
  const after = measure.profiler.snapshot();
  assert.equal(result.length, 11);
  assert.equal(after.run.misses, before.run.misses, '词/run 全命中');
  assert.equal(after.glyphAdvance.misses, before.glyphAdvance.misses, 'glyph advance 全命中');
  assert.equal(after.ctx.measureTextCalls - before.ctx.measureTextCalls, 1, '仅 1 次整串 width 校验');
  assert.equal(after.run.assemblyFallback, before.run.assemblyFallback);
  assert.equal(after.advances.misses, before.advances.misses + 1);
});

test('回退开关与 host 非空：走旧路径且不写 shaping-cache；invalidate/clear 清空全部层', () => {
  delete globalThis.__typoraDisableShapingCache;
  delete globalThis.__typoraDisableFontSignatureV2;
  const newMeasure = createTextMeasure({ domProbes: false });
  const newMetrics = newMeasure.measure(BASE_STYLE, 'abc', { host: null });
  const newAdv = newMeasure.advances(BASE_STYLE, 'abc', { host: null });
  assert.ok(newMeasure.shapingCache.node.entries > 0);
  assert.ok(newMeasure.shapingCache.advances.entries > 0);

  globalThis.__typoraDisableShapingCache = true;
  const disabledMeasure = createTextMeasure({ domProbes: false });
  assert.deepEqual(disabledMeasure.measure(BASE_STYLE, 'abc', { host: null }), newMetrics);
  assert.deepEqual(disabledMeasure.advances(BASE_STYLE, 'abc', { host: null }), newAdv);
  assert.equal(disabledMeasure.shapingCache.node.entries, 0);
  assert.equal(disabledMeasure.shapingCache.advances.entries, 0);
  delete globalThis.__typoraDisableShapingCache;

  globalThis.__typoraDisableFontSignatureV2 = true;
  const legacySig = createTextMeasure({ domProbes: false });
  assert.deepEqual(legacySig.measure(BASE_STYLE, 'abc', { host: null }), newMetrics);
  assert.deepEqual(legacySig.advances(BASE_STYLE, 'abc', { host: null }), newAdv);
  assert.equal(legacySig.shapingCache.node.entries, 0);
  delete globalThis.__typoraDisableFontSignatureV2;

  const hostMeasure = createTextMeasure({ domProbes: false });
  assert.deepEqual(hostMeasure.measure(BASE_STYLE, 'abc', { host: {} }), newMetrics);
  assert.equal(hostMeasure.shapingCache.node.entries, 0, 'host 非空保留旧路径');

  newMeasure.invalidateFontMetrics('fonts-ready');
  assert.equal(newMeasure.shapingCache.cacheBytes().total, 0);
  assert.equal(newMeasure.profiler.snapshot().cacheBytes.total, 0);
  assert.equal(newMeasure.shapingCache.node.entries, 0);
  assert.equal(newMeasure.shapingCache.advances.entries, 0);
  newMeasure.measure(BASE_STYLE, 'abc', { host: null });
  newMeasure.clear();
  assert.equal(newMeasure.shapingCache.cacheBytes().total, 0);
});

test('5000 条唯一文本压测：各层不超限、总 bytes<=3MiB、evictions>0、clear 归零', () => {
  delete globalThis.__typoraDisableShapingCache;
  delete globalThis.__typoraDisableFontSignatureV2;
  const measure = createTextMeasure({ domProbes: false });
  for (let i = 0; i < 2300; i += 1) {
    const text = 'txt' + i;
    measure.measure(BASE_STYLE, text, { host: null });
    measure.advances(BASE_STYLE, text, { host: null });
  }
  const stats = measure.cacheStats();
  assert.ok(stats.layers.node.entries <= 2048);
  assert.ok(stats.layers.advances.entries <= 2048);
  assert.ok(stats.layers.run.entries <= 2048);
  assert.ok(stats.layers.glyphAdvance.entries <= 4096);
  assert.ok(stats.bytes.total <= 3 * 1024 * 1024);
  assert.ok(stats.evictions.node > 0);
  assert.ok(stats.evictions.run > 0);
  assert.ok(stats.evictions.advances > 0);
  const snap = measure.profiler.snapshot();
  assert.equal(snap.cacheBytes.total, stats.bytes.total);
  assert.ok(snap.cacheBytes.node <= 512 * 1024);
  assert.ok(snap.cacheBytes.run <= 1024 * 1024);
  assert.ok(snap.cacheBytes.advances <= 512 * 1024);
  measure.clear();
  const cleared = measure.cacheStats();
  assert.equal(cleared.bytes.total, 0);
  assert.equal(cleared.entries.node, 0);
  assert.equal(cleared.entries.advances, 0);
  assert.equal(cleared.entries.run, 0);
  assert.equal(measure.profiler.snapshot().cacheBytes.total, 0);
});
