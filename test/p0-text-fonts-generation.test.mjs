import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createV2MetricsRevisionController } from '../src/page/boot.js';
import * as bundle from '../compat/src/bundle.js';
import {
  measureTextCached, wrapLines, clearMeasureCache, invalidateMeasureCache, measureCacheSize, measureCacheGeneration
} from '../compat/src/ui/text.js';

const savedGlobals = {};
for (const key of ['__typoraV2MetricsRevision', '__typoraMetricsRev', '__typoraDisableTextMeasureCacheRev', '__typoraDisableWarmGenerationCancel']) {
  savedGlobals[key] = Object.prototype.hasOwnProperty.call(globalThis, key) ? globalThis[key] : undefined;
}
const withCleanGlobals = (fn) => {
  const keys = Object.keys(savedGlobals);
  const snap = {};
  for (const k of keys) { snap[k] = globalThis[k]; delete globalThis[k]; }
  try { return fn(); } finally { for (const k of keys) { if (snap[k] === undefined) delete globalThis[k]; else globalThis[k] = snap[k]; } }
};
after(() => {
  for (const key of Object.keys(savedGlobals)) {
    if (savedGlobals[key] === undefined) delete globalThis[key];
    else globalThis[key] = savedGlobals[key];
  }
});

function makeCtx(getScale) {
  let measureCalls = 0;
  const ctx = {
    font: '10px sans-serif', letterSpacing: '0px',
    get calls() { return measureCalls; },
    measureText(text) {
      measureCalls += 1;
      const width = Array.from(String(text)).length * 10 * getScale();
      return { width, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4 };
    },
  };
  return ctx;
}

test('P0④ text.js measureCache：metricsRev 变化后旧键不复用（即使不调 clearMeasureCache）', () => {
  withCleanGlobals(() => {
    let scale = 1;
    const ctx = makeCtx(() => scale);
    globalThis.__typoraV2MetricsRevision = { metricsRev: 0 };
    clearMeasureCache();
    const style = { fontSize: 16, fontFamily: 'DemoFont' };
    const w1 = measureTextCached(ctx, 'Hello', style, 0);
    const afterFirst = ctx.calls;
    const w2 = measureTextCached(ctx, 'Hello', style, 0);
    assert.equal(w2, w1);
    assert.equal(ctx.calls, afterFirst, '同代同键必须命中缓存');

    scale = 1.5;
    globalThis.__typoraV2MetricsRevision = { metricsRev: 1 };
    const w3 = measureTextCached(ctx, 'Hello', style, 0);
    assert.ok(ctx.calls > afterFirst, 'metricsRev 变化必须重新量宽，不得命中旧 measureCache');
    assert.ok(Math.abs(w3 - w1 * 1.5) < 1e-9, '返回新字体字宽');

    scale = 1;
    globalThis.__typoraV2MetricsRevision = { metricsRev: 2 };
    const lines1 = wrapLines(ctx, 'a b c', style, 35);
    assert.deepEqual(lines1, ['a b', 'c']);
    scale = 2;
    globalThis.__typoraV2MetricsRevision = { metricsRev: 3 };
    const lines2 = wrapLines(ctx, 'a b c', style, 35);
    assert.deepEqual(lines2, ['a', 'b', 'c'], '字宽变宽后 wrapLines 必须重新断行');
  });
});

test('P0④ clearMeasureCache/invalidateMeasureCache 递增代次并清表；bundle 导出同源；开关回基线', () => {
  withCleanGlobals(() => {
    assert.equal(bundle.clearMeasureCache, clearMeasureCache, 'bundle.clearMeasureCache 必须与 text.js 同源');
    assert.equal(bundle.invalidateMeasureCache, invalidateMeasureCache);
    let scale = 1;
    const ctx = makeCtx(() => scale);
    globalThis.__typoraV2MetricsRevision = { metricsRev: 5 };
    clearMeasureCache();
    const style = { fontSize: 16, fontFamily: 'DemoFont' };
    const w1 = measureTextCached(ctx, 'AB', style, 0);
    const gen0 = measureCacheGeneration();
    assert.ok(measureCacheSize() > 0);
    invalidateMeasureCache();
    assert.equal(measureCacheGeneration(), gen0 + 1, 'invalidateMeasureCache 必须递增代次');
    assert.equal(measureCacheSize(), 0, '清后缓存为空');
    scale = 1.2;
    const w2 = measureTextCached(ctx, 'AB', style, 0);
    assert.ok(Math.abs(w2 - w1 * 1.2) < 1e-9);

    clearMeasureCache();
    globalThis.__typoraDisableTextMeasureCacheRev = true;
    scale = 1;
    const b1 = measureTextCached(ctx, 'XYZ', style, 0);
    const before = ctx.calls;
    scale = 2;
    globalThis.__typoraV2MetricsRevision = { metricsRev: 9 };
    const b2 = measureTextCached(ctx, 'XYZ', style, 0);
    assert.equal(b2, b1, '回退开关打开时键格式回基线（同 font 串命中旧缓存）');
    assert.equal(ctx.calls, before);
  });
});
function makeFakeMeasure() {
  return {
    rev: 0,
    listeners: new Set(),
    getMetricsRev() { return this.rev; },
    getFontMetricsRev() { return this.rev; },
    onMetricsRevChange(cb) { this.listeners.add(cb); return () => this.listeners.delete(cb); },
    invalidateFontMetrics(reason) {
      this.rev += 1;
      const meta = { metricsRev: this.rev, fontMetricsRev: this.rev, reason: String(reason || '') };
      for (const cb of [...this.listeners]) cb(this.rev, meta);
      return meta;
    },
    measure(style, text) {
      const width = Array.from(String(text == null ? '' : text)).length * 10;
      return { width, ascent: 10, descent: 4, strutAscent: 10, normalLineHeight: 20, xHeight: 7, trimWidth: width, chWidth: 8, spaceWidth: 5, lineAscent: 10, lineBoxHeight: 20 };
    },
    advances(style, text) { return Array.from(String(text == null ? '' : text)).map(() => 10); },
  };
}

test('P0④ createV2MetricsRevisionController：metricsRev 变化清 compat measureCache、透传 replay 回调，dispose 取消回调并退订', () => {
  withCleanGlobals(() => {
    const measure = makeFakeMeasure();
    let compatCleared = 0;
    const replays = [];
    const cancels = [];
    const metricsCtrl = createV2MetricsRevisionController({
      measure,
      clearMeasureCache: () => { compatCleared += 1; clearMeasureCache(); },
      cancelPendingTemplateWarm: (reason) => cancels.push(reason),
      replayPendingTemplateWarm: (rev, meta, reason) => { replays.push({ rev, meta, reason }); return undefined; },
    });
    const ctx = makeCtx(() => 1);
    clearMeasureCache();
    measureTextCached(ctx, 'M', { fontSize: 16 }, 0);
    assert.ok(measureCacheSize() > 0);
    const meta = measure.invalidateFontMetrics('fonts-loadingdone');
    assert.equal(compatCleared >= 1, true, 'metricsRev 变化触发 clearMeasureCache');
    assert.equal(measureCacheSize(), 0, 'metricsRev 变化清掉 compat measureCache');
    assert.equal(replays.length, 1);
    assert.deepEqual(replays[0], { rev: 1, meta, reason: 'fonts-loadingdone' });
    metricsCtrl.dispose();
    assert.deepEqual(cancels, ['metrics-dispose']);
    measure.invalidateFontMetrics('after-dispose');
    assert.equal(replays.length, 1, 'dispose 退订后不再触发 replay 回调');
  });
});
