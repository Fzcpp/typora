import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createV2TemplateWarmController, createV2MetricsRevisionController } from '../src/page/boot.js';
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

const STYLES = {
  s1: { display: 'block', width: '200px', height: 'auto', fontSize: '14px', lineHeight: '20px' },
  s2: { display: 'block', width: '100px', height: '20px', fontSize: '14px', lineHeight: '20px' },
};
const stylesFor = (ref) => ({ raw: STYLES[ref] || {}, compact: {}, css: {}, glyph: {} });

function makeTemplate() {
  return {
    version: 1,
    root: {
      kind: 'element', tag: 'section', styleRef: 's1', flags: {},
      content: [
        { kind: 'element', node: { kind: 'element', tag: 'div', styleRef: 's2', flags: {}, content: [{ kind: 'text', text: 'AB' }] } },
        { kind: 'element', node: { kind: 'element', tag: 'div', styleRef: 's2', flags: {}, content: [{ kind: 'text', text: 'CD' }] } },
      ],
    },
    marks: [0, 1],
  };
}

function makeVariantState() {
  const template = {
    version: 1,
    root: {
      kind: 'element', tag: 'section', styleRef: 's1', flags: {},
      content: [
        { kind: 'element', node: { kind: 'element', tag: 'div', styleRef: 's2', flags: {}, content: [{ kind: 'text', text: 'AB' }] } },
      ],
    },
    marks: [0],
  };
  const inner = template.root.content[0].node;
  return {
    id: 'deck', viewport: [390, 844], templateId: 1, stateIndex: 0, template, hasTemplate: true, markCount: 1,
    templateVariants: {
      version: 1,
      classes: [
        {
          id: 'inner', rootIndex: 1, marks: [0], base: inner,
          variants: [{ overrides: { 0: 'V1' } }, { overrides: { 0: 'V2' } }, { overrides: { 0: 'V3' } }],
        },
      ],
    },
  };
}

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

function makeFakeKernel() {
  const calls = { warm: [], reset: [] };
  const kernel = {
    kernelV2Available: true,
    layout() { throw new Error('live layout must not be called'); },
    warmTemplateFrame(req) {
      calls.warm.push(req);
      return { ok: true, status: 0, templateHits: 0, templateMisses: 0, templateEntries: 2, templateBytes: 1024, cacheHits: 0, cacheMisses: 1 };
    },
    resetWarmTree(key, vp) { calls.reset.push({ key, vp }); return { ok: true, status: 0, templateEntries: 2, templateBytes: 1024 }; },
    getTemplateStats() { return { last: { hits: 0, misses: 0, entries: 2, bytes: 1024 } }; },
  };
  return { kernel, calls };
}

function makeController(overrides = {}) {
  const measure = overrides.measure || makeFakeMeasure();
  const { kernel, calls } = overrides.kernel ? overrides.kernel : makeFakeKernel();
  const viewport = overrides.viewport || { width: 390, height: 844 };
  let fontsReadyFlag = overrides.fontsReady ?? true;
  let prewarmDisabled = false;
  let templateDisabled = false;
  const controller = createV2TemplateWarmController({
    measure,
    kernel,
    viewport,
    getRootFontSize: () => 16,
    platformName: 'web',
    getFontsReady: overrides.getFontsReady || (() => fontsReadyFlag),
    getPrewarmDisabled: () => prewarmDisabled || globalThis.__typoraDisablePrewarm === true,
    getTemplateDisabled: () => templateDisabled || globalThis.__typoraDisableTemplateCache === true,
    getTextBatchDisabled: () => true,
    ...(overrides.extraOptions || {}),
  });
  return {
    controller, calls, kernel, measure, viewport,
    setFontsReady(v) { fontsReadyFlag = v; },
    setPrewarmDisabled(v) { prewarmDisabled = v; },
    setTemplateDisabled(v) { templateDisabled = v; },
  };
}

test('P0④ fonts-pending：metricsRev 过期重放返回 skipped、不写 kernel、不叠加', () => {
  withCleanGlobals(() => {
    const h = makeController({ fontsReady: false });
    const st1 = { id: 'deck', viewport: [390, 844], templateId: 1, stateIndex: 0, template: makeTemplate() };
    const st2 = { ...st1, id: 'battle', templateId: 2 };
    const r1 = h.controller.warmTemplateState(st1, [], stylesFor);
    const r2 = h.controller.warmTemplateState(st2, [], stylesFor);
    assert.equal(r1.skipped, 'fonts-not-ready');
    assert.equal(r2.pending, true);
    assert.equal(h.controller.pendingTemplateWarm, 2);
    assert.deepEqual(h.controller.replayPendingTemplateWarm(), [], 'fonts 未 ready 不重放');
    assert.equal(h.controller.pendingTemplateWarm, 2);

    h.measure.rev = 1;
    h.setFontsReady(true);
    const replayed = h.controller.replayPendingTemplateWarm(1, { metricsRev: 1, reason: 'fonts-ready' }, 'fonts-ready');
    assert.equal(replayed.length, 2);
    assert.ok(replayed.every((r) => r.ok === false && r.skipped === 'metrics-rev-mismatch' && r.stale === true));
    assert.equal(h.calls.warm.length, 0, '过期 pending 不得写 kernel warmTemplateFrame');
    assert.equal(h.controller.pendingTemplateWarm, 0, '不匹配条目丢弃而非留存');

    assert.deepEqual(h.controller.replayPendingTemplateWarm(1), []);
    assert.equal(h.calls.warm.length, 0);

    h.setFontsReady(false);
    const r3 = h.controller.warmTemplateState(st1, [], stylesFor);
    assert.equal(r3.pending, true);
    h.setFontsReady(true);
    const okReplay = h.controller.replayPendingTemplateWarm(1, { metricsRev: 1 }, 'fonts-ready');
    assert.equal(okReplay.length, 1);
    assert.equal(okReplay[0].ok, true);
    assert.equal(h.calls.warm.length, 1, '同代次新 pending 正常重放一次');
    assert.deepEqual(h.controller.replayPendingTemplateWarm(1), [], '重复 replay 不再重放已消费批次');
    assert.equal(h.calls.warm.length, 1);
  });
});

test('P0④ fonts-pending：normalized 参数与当前 rev 不一致也拒绝重放；视口/DPR 失配丢弃', () => {
  withCleanGlobals(() => {
    const h1 = makeController({ fontsReady: false });
    h1.controller.warmTemplateState({ id: 'deck', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    h1.setFontsReady(true);
    const badParam = h1.controller.replayPendingTemplateWarm(9, { metricsRev: 9 }, 'manual');
    assert.equal(badParam[0].skipped, 'metrics-rev-mismatch');
    assert.equal(h1.calls.warm.length, 0);

    let vpKey = '390x844:dpr1';
    const h2 = makeController({ fontsReady: false, extraOptions: { getViewportKey: () => vpKey } });
    h2.controller.warmTemplateState({ id: 'deck', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    h2.setFontsReady(true);
    vpKey = '390x844:dpr2';
    const vpReplay = h2.controller.replayPendingTemplateWarm();
    assert.equal(vpReplay[0].skipped, 'viewport-mismatch');
    assert.equal(h2.calls.warm.length, 0);
    assert.equal(h2.controller.pendingTemplateWarm, 0);

    const h3 = makeController({ fontsReady: false });
    h3.controller.warmTemplateState({ id: 'deck', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    h3.setFontsReady(true);
    h3.viewport.width = 414;
    const wReplay = h3.controller.replayPendingTemplateWarm();
    assert.equal(wReplay[0].skipped, 'viewport-mismatch');
    assert.equal(h3.calls.warm.length, 0);
  });
});

test('P0④ cancelPendingTemplateWarm / dispose / 开关态在 replay 时同样阻断旧 pending', () => {
  withCleanGlobals(() => {
    const h1 = makeController({ fontsReady: false });
    h1.controller.warmTemplateState({ id: 'a', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    const genBefore = h1.controller.generation;
    const c = h1.controller.cancelPendingTemplateWarm('abort');
    assert.equal(c.cancelled, 1);
    assert.equal(h1.controller.pendingTemplateWarm, 0);
    assert.ok(h1.controller.generation > genBefore);
    h1.setFontsReady(true);
    assert.deepEqual(h1.controller.replayPendingTemplateWarm(), []);
    assert.equal(h1.calls.warm.length, 0);

    const h2 = makeController({ fontsReady: false });
    h2.controller.warmTemplateState({ id: 'b', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    h2.controller.dispose('disposed');
    h2.setFontsReady(true);
    assert.equal(h2.controller.pendingTemplateWarm, 0);
    assert.deepEqual(h2.controller.replayPendingTemplateWarm(), []);
    const afterDispose = h2.controller.warmTemplateState({ id: 'c', viewport: [390, 844], templateId: 2, template: makeTemplate() }, [], stylesFor);
    assert.equal(afterDispose.skipped, 'disposed');
    assert.equal(h2.calls.warm.length, 0);

    const h3 = makeController({ fontsReady: false });
    h3.controller.warmTemplateState({ id: 'd', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    h3.setFontsReady(true);
    h3.setPrewarmDisabled(true);
    assert.equal(h3.controller.replayPendingTemplateWarm()[0].skipped, 'disabled-prewarm');
    assert.equal(h3.calls.warm.length, 0);

    const h4 = makeController({ fontsReady: false });
    h4.controller.warmTemplateState({ id: 'e', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    h4.setFontsReady(true);
    h4.setTemplateDisabled(true);
    assert.equal(h4.controller.replayPendingTemplateWarm()[0].skipped, 'disabled-template-cache');
    assert.equal(h4.calls.warm.length, 0);
  });
});

test('P0④ cursor.cancel 与 controller 级取消：游标立即 done、释放进度、后续 step 不再写 kernel', () => {
  withCleanGlobals(() => {
    const h = makeController();
    const cursor = h.controller.createWarmTemplateCursor(makeVariantState(), [], stylesFor);
    assert.equal(cursor.done, false);
    assert.equal(typeof cursor.cancel, 'function');
    assert.equal(h.controller.activeCursorCount, 1);
    const s1 = cursor.step({ maxVariants: 1 });
    assert.equal(s1.done, false);
    const warmCountAtCancel = h.calls.warm.length;
    assert.equal(warmCountAtCancel, 2);
    const cr = cursor.cancel('input');
    assert.equal(cursor.done, true);
    assert.equal(cursor.cancelled, true);
    assert.equal(cr.result.ok, false);
    assert.equal(cr.result.skipped, 'input');
    assert.equal(h.controller.activeCursorCount, 0);
    const sAfter = cursor.step({});
    assert.equal(sAfter.done, true);
    assert.equal(sAfter.processed, 0);
    assert.equal(h.calls.warm.length, warmCountAtCancel, 'cancel 后 step 不得再调用 warmTemplateFrame');

    const h2 = makeController();
    const c2 = h2.controller.createWarmTemplateCursor(makeVariantState(), [], stylesFor);
    assert.equal(h2.controller.activeCursorCount, 1);
    h2.controller.cancelPendingTemplateWarm('abort');
    assert.equal(c2.done, true);
    assert.equal(c2.result.skipped, 'abort');
    assert.equal(h2.controller.activeCursorCount, 0);
    const warmAt = h2.calls.warm.length;
    c2.step({});
    assert.equal(h2.calls.warm.length, warmAt);

    let prewarmStatus = 'running';
    const h3 = makeController({ extraOptions: { getPrewarmStatus: () => prewarmStatus } });
    const c3 = h3.controller.createWarmTemplateCursor(makeVariantState(), [], stylesFor);
    c3.step({ maxVariants: 1 });
    const warmBeforeBump = h3.calls.warm.length;
    h3.measure.rev = 1;
    const stoppedByRev = c3.step({});
    assert.equal(stoppedByRev.done, true);
    assert.equal(stoppedByRev.result.skipped, 'metrics-rev-changed');
    assert.equal(h3.calls.warm.length, warmBeforeBump);

    const h4 = makeController({ extraOptions: { getPrewarmStatus: () => prewarmStatus } });
    prewarmStatus = 'aborted';
    const c4 = h4.controller.createWarmTemplateCursor(makeVariantState(), [], stylesFor);
    const warmBeforeC4 = h4.calls.warm.length;
    const s4 = c4.step({});
    assert.equal(s4.done, true);
    assert.equal(h4.calls.warm.length, warmBeforeC4, 'prewarm aborted 后游标不再推进变体');
  });
});

test('P0④ createV2MetricsRevisionController：handle 清 compat measureCache、透传参数、dispose 取消 pending', () => {
  withCleanGlobals(() => {
    const measure = makeFakeMeasure();
    let compatCleared = 0;
    const warmH = makeController({ measure, fontsReady: false });
    warmH.controller.warmTemplateState({ id: 'deck', viewport: [390, 844], templateId: 1, template: makeTemplate() }, [], stylesFor);
    assert.equal(warmH.controller.pendingTemplateWarm, 1);

    const replays = [];
    const metricsCtrl = createV2MetricsRevisionController({
      measure,
      clearMeasureCache: () => { compatCleared += 1; clearMeasureCache(); },
      cancelPendingTemplateWarm: (reason) => warmH.controller.cancelPendingTemplateWarm(reason),
      replayPendingTemplateWarm: (rev, meta, reason) => { replays.push({ rev, meta, reason }); return warmH.controller.replayPendingTemplateWarm(rev, meta, reason); },
    });
    const ctx = makeCtx(() => 1);
    clearMeasureCache();
    measureTextCached(ctx, 'M', { fontSize: 16 }, 0);
    assert.ok(measureCacheSize() > 0);
    const meta = measure.invalidateFontMetrics('fonts-loadingdone');
    assert.equal(compatCleared >= 1, true);
    assert.equal(measureCacheSize(), 0, 'metricsRev 变化清掉 compat measureCache');
    assert.equal(replays.length, 1);
    assert.deepEqual(replays[0], { rev: 1, meta, reason: 'fonts-loadingdone' });

    // 字体尚未 ready 时 metricsRev 变化保留 pending（等字体 ready 再判代次）
    assert.equal(warmH.controller.pendingTemplateWarm, 1);
    // 字体 ready 后 replay：metricsRev 已变（0→1），丢弃旧 pending 而不写 kernel
    warmH.setFontsReady(true);
    const staleRes = warmH.controller.replayPendingTemplateWarm(1, meta, 'fonts-loadingdone');
    assert.equal(staleRes[0].ok, false);
    assert.equal(staleRes[0].skipped, 'metrics-rev-mismatch');
    assert.equal(warmH.calls.warm.length, 0);
    assert.equal(warmH.controller.pendingTemplateWarm, 0);

    // dispose 取消 pending
    warmH.setFontsReady(false);
    warmH.controller.warmTemplateState({ id: 'battle', viewport: [390, 844], templateId: 2, template: makeTemplate() }, [], stylesFor);
    assert.equal(warmH.controller.pendingTemplateWarm, 1);
    metricsCtrl.dispose();
    assert.equal(warmH.controller.pendingTemplateWarm, 0, 'metrics controller dispose 取消 pending');
  });
});

test('P0④ 回退开关 __typoraDisableWarmGenerationCancel=true 逐字节回基线', () => {
  withCleanGlobals(() => {
    globalThis.__typoraDisableWarmGenerationCancel = true;
    const h1 = makeController({ fontsReady: false });
    const st = { id: 'deck', viewport: [390, 844], templateId: 1, stateIndex: 0, template: makeTemplate() };
    h1.controller.warmTemplateState(st, [], stylesFor);
    h1.measure.rev = 7;
    h1.setFontsReady(true);
    const replayed = h1.controller.replayPendingTemplateWarm(7, { metricsRev: 7 }, 'fonts-ready');
    assert.equal(replayed.length, 1);
    assert.equal(replayed[0].ok, true, '回退开关关闭 generation 校验，回基线只判 fontsReady');
    assert.equal(h1.calls.warm.length, 1);

    const h2 = makeController();
    const direct = h2.controller.warmTemplateState(st, [], stylesFor);
    assert.deepEqual(replayed[0], direct, '重放结果结构与基线直 warm 一致');
    assert.deepEqual(h1.calls.warm[0], h2.calls.warm[0], 'warm 请求逐字段回基线');

    const h3 = makeController({ fontsReady: false });
    h3.controller.warmTemplateState(st, [], stylesFor);
    h3.setFontsReady(true);
    assert.equal(h3.controller.replayPendingTemplateWarm().length, 1);
  });
});
