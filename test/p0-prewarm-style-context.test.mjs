import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createPrewarm, PREWARM_MANIFEST_SCHEMA } from '../src/page/prewarm.js';
import { styleCompactKeyOf, viewportBitsOf, f32BitsOf } from '../src/layout/text-registry.js';

const CLASH_MANIFEST_RAW = readFileSync(new URL('../tools/warm-manifests/clash-royale.json', import.meta.url), 'utf8');

const CLEAN_GLOBALS = [
  '__typoraDisablePrewarm', '__typoraPrewarmBudgetMs', '__typoraPrewarmChunkMs',
  '__typoraPrewarmDisabledStages', '__typoraPrewarmMaxGlyphCells', '__typoraPrewarmMaxAtlasFill',
  '__typoraPrewarmProgress', '__typoraPrewarmWarmAdvances', '__typoraPrewarmUseIdleCallback',
  '__typoraDisableMeasureProbeBatch', '__typoraPrewarmState', '__typoraDisableFlexBaselineAlign',
];
function cleanGlobals() {
  for (const key of CLEAN_GLOBALS) {
    try { delete globalThis[key]; } catch { /* ignore */ }
  }
}
const waitFor = (fn, timeoutMs = 6000) => new Promise((resolve, reject) => {
  const start = Date.now();
  const tick = () => {
    try { if (fn()) { resolve(); return; } } catch (e) { reject(e); return; }
    if (Date.now() - start > timeoutMs) { reject(new Error('waitFor timeout')); return; }
    setTimeout(tick, 5);
  };
  tick();
});

function makeWin() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    fire(type) { for (const fn of [...listeners.values()]) fn({ type }); },
  };
}

function makeBaseHooks(overrides = {}) {
  const calls = { measure: [], advances: [], warmGlyphs: [], layout: [], kick: 0, v2Metric: [] };
  const usage = { page: 1024, usedHeight: 200, size: 100, overflow: 0 };
  const measure = {
    measure(css, text) {
      calls.measure.push({ css, text, width: css && css.width });
      return { width: 10, ascent: 8, descent: 2, strutAscent: 8, normalLineHeight: 10, xHeight: 5, trimWidth: 10, spaceWidth: 3, lineAscent: 8, lineBoxHeight: 10 };
    },
    advances() { return [1, 1]; },
  };
  const scene = {
    warmGlyphs(reqs) { calls.warmGlyphs.push(reqs); return reqs.length; },
    atlasUsage() { return { ...usage }; },
  };
  const kernel = {
    layout(req) { calls.layout.push(req); return { nodes: [] }; },
  };
  const kickPrograms = () => { calls.kick += 1; return { programs: [1, 2] }; };
  const v2Adapter = overrides.v2Adapter;
  return { calls, measure, scene, kernel, kickPrograms, v2Adapter };
}

async function runPrewarmToDone(options) {
  const controller = createPrewarm(options);
  await controller.start();
  await waitFor(() => controller.state.status !== 'running');
  return controller;
}

function makeStyleManifest() {
  return {
    schema: PREWARM_MANIFEST_SCHEMA,
    game: 'p0-prewarm-context',
    generatedAt: '2026-12-22T00:00:00.000Z',
    seed: 1,
    viewports: [[400, 800]],
    paths: [],
    styles: {
      combo: {
        fontFamily: 'Arial', fontSize: '2rem', width: '10vw', height: '20vh',
        marginTop: '1em', alignItems: 'baseline', alignSelf: 'baseline', parentFontPx: 16, color: '#fff',
      },
      simple: { fontFamily: 'Arial', fontSize: '16px', parentFontPx: 16 },
      emRef: { fontFamily: 'Arial', fontSize: '1.25em', parentFontPx: 16 },
    },
    states: [
      { id: 'deck', viewport: [400, 800], texts: [{ sample: 'T', styleRef: 'combo', role: 'text', onScreen: true }] },
      { id: 'battle', viewport: [400, 800], texts: [{ sample: 'B', styleRef: 'simple', role: 'text', onScreen: true }] },
    ],
    charsets: { digits: '0-9', symbols: [], cjk: [], latin: [] },
    dynamicStyles: [],
    assets: { icons: [], images: [], backgrounds: [] },
    programs: ['rect'],
  };
}

test('P0② styleCache 复合键：viewport/rootPx/parentFontPx/baselineOff 各维变化与回退命中分离', async (t) => {
  t.after(cleanGlobals);
  cleanGlobals();
  const manifest = makeStyleManifest();
  const viewport = { width: 400, height: 800 };
  let rootPx = 16;
  let capturedStylesFor = null;
  const v2Adapter = {
    enabled: true,
    warmTemplateState() { return { ok: true }; },
    createWarmTemplateCursor(stateArg, entries, stylesFor) {
      capturedStylesFor = stylesFor;
      return {
        done: false,
        step() { return { done: true, result: { ok: true } }; },
      };
    },
  };
  const hooks = makeBaseHooks({ v2Adapter });
  const c = await runPrewarmToDone({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport, rootFontSize: () => rootPx,
    measure: hooks.measure, measureFn: () => ({ width: 10 }), advancesFn: () => [1],
    scene: hooks.scene, kernel: hooks.kernel, kickPrograms: hooks.kickPrograms, v2Adapter, win: makeWin(),
  });
  assert.equal(c.state.status, 'done');
  assert.ok(typeof capturedStylesFor === 'function');
  const stylesFor = capturedStylesFor;
  const internalManifest = c.manifest;

  const base = stylesFor('combo');
  assert.equal(base.raw, internalManifest.styles.combo, 'raw 引用保持内部 manifest 同一对象');
  assert.equal(base.compact.width, '40px', '10vw × 400');
  assert.equal(base.compact.height, '160px', '20vh × 800');
  assert.equal(base.compact.fontSize, '32px', '2rem × 16');
  assert.equal(base.compact.alignItems, 'baseline');
  assert.equal(base.compact.alignSelf, 'baseline');

  // viewport width/height 变化 → 新缓存对象、不同 compact/css 与像素值
  viewport.width = 800;
  viewport.height = 1200;
  const afterVp = stylesFor('combo');
  assert.notStrictEqual(afterVp, base);
  assert.notStrictEqual(afterVp.compact, base.compact);
  assert.notStrictEqual(afterVp.css, base.css);
  assert.equal(afterVp.raw, base.raw, '跨上下文仍复用同一 raw 引用');
  assert.equal(afterVp.compact.width, '80px');
  assert.equal(afterVp.compact.height, '240px');
  assert.notDeepEqual(afterVp.css, base.css);
  assert.ok(String(afterVp.css.width) !== String(base.css.width));

  // rootFontPx 函数返回值改变 → rem compact/css/glyph 更新
  rootPx = 20;
  const afterRoot = stylesFor('combo');
  assert.notStrictEqual(afterRoot, afterVp);
  assert.equal(afterRoot.compact.fontSize, '40px', '2rem × 20');
  assert.notEqual(String(afterRoot.css.fontSize), String(afterVp.css.fontSize));
  assert.equal(afterRoot.glyph.fontSize, '40px', 'glyph 侧 sceneFontPx rem 同步根字号');

  // parentFontPx 改变 → em 相关字号（compact 与 glyph）更新
  const emBefore = stylesFor('emRef');
  assert.equal(emBefore.compact.fontSize, '20px', '1.25em × parentFontPx 16');
  assert.equal(emBefore.glyph.fontSize, '20px');
  internalManifest.styles.emRef.parentFontPx = 24;
  const emAfter = stylesFor('emRef');
  assert.notStrictEqual(emAfter, emBefore);
  assert.equal(emAfter.compact.fontSize, '30px', '1.25em × parentFontPx 24');
  assert.equal(emAfter.glyph.fontSize, '30px');
  assert.equal(afterRoot.compact.marginTop, '1em', '非字号 em 由内核解析，保留原字符串');

  // __typoraDisableFlexBaselineAlign 切换 → alignItems/alignSelf 更新
  globalThis.__typoraDisableFlexBaselineAlign = true;
  const afterBaselineOff = stylesFor('combo');
  assert.notStrictEqual(afterBaselineOff, afterRoot);
  assert.equal(afterBaselineOff.compact.alignItems, 'flex-start');
  assert.equal(afterBaselineOff.compact.alignSelf, 'flex-start');
  assert.equal(afterBaselineOff.css.alignItems, 'flex-start');

  // 回退上下文 → 精确回到对应旧缓存条目（跨上下文条目保留，支持 pending replay）
  globalThis.__typoraDisableFlexBaselineAlign = false;
  delete globalThis.__typoraDisableFlexBaselineAlign;
  assert.strictEqual(stylesFor('combo'), afterRoot);
  internalManifest.styles.emRef.parentFontPx = 16;
  assert.strictEqual(stylesFor('emRef'), emBefore);
  rootPx = 16;
  assert.strictEqual(stylesFor('combo'), afterVp);
  viewport.width = 400;
  viewport.height = 800;
  assert.strictEqual(stylesFor('combo'), base, '视口回到旧值后精确命中原缓存条目');
});

test('P0② 稳定上下文命中同一引用，DPR/viewportBits 与 composite key 口径一致', async (t) => {
  t.after(cleanGlobals);
  cleanGlobals();
  const manifest = makeStyleManifest();
  const viewport = { width: 400, height: 800 };
  let capturedStylesFor = null;
  const v2Adapter = {
    enabled: true,
    warmTemplateState() { return { ok: true }; },
    createWarmTemplateCursor(stateArg, entries, stylesFor) {
      capturedStylesFor = stylesFor;
      return { done: false, step() { return { done: true, result: { ok: true } }; } };
    },
  };
  const hooks = makeBaseHooks({ v2Adapter });
  await runPrewarmToDone({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport, rootFontSize: 16,
    measure: hooks.measure, measureFn: () => ({ width: 10 }), advancesFn: () => [1],
    scene: hooks.scene, kernel: hooks.kernel, kickPrograms: hooks.kickPrograms, v2Adapter, win: makeWin(),
  });
  const stylesFor = capturedStylesFor;
  const a = stylesFor('combo');
  const b = stylesFor('combo');
  assert.strictEqual(a, b, '同上下文返回同一缓存对象引用');
  assert.strictEqual(a.compact, b.compact);
  assert.strictEqual(a.css, b.css);
  assert.strictEqual(a.glyph, b.glyph);

  // key 的 viewportBits 部分直接跟随 text-registry.viewportBitsOf（P0① 合入前后都成立）
  const bitsA = viewportBitsOf(viewport);
  assert.ok(viewportBitsOf({ ...viewport }) === bitsA);
  assert.ok(typeof f32BitsOf(16) === 'number' && f32BitsOf(16) > 0);
  viewport.dpr = 2;
  const bitsWithDpr = viewportBitsOf(viewport);
  const afterDpr = stylesFor('combo');
  if (bitsWithDpr !== bitsA) {
    // P0① 已合入：dpr 进入 viewportBits，stylesFor 自动换键重建。
    assert.notStrictEqual(afterDpr, a, 'viewportBitsOf 含 DPR 后 DPR-only 必须换键');
  } else {
    // 基线（viewportBitsOf 两位）下 key 随 viewportBitsOf 返回值保持一致。
    assert.strictEqual(afterDpr, a);
  }
  viewport.dpr = undefined;
  delete viewport.dpr;
  assert.strictEqual(stylesFor('combo'), a);
});

test('P0② 真实 clash-royale manifest：稳定视口 763/763 计划与 323/323 变体覆盖硬口径不变', async (t) => {
  t.after(cleanGlobals);
  cleanGlobals();
  globalThis.__typoraPrewarmChunkMs = 6;
  const manifest = JSON.parse(CLASH_MANIFEST_RAW);
  let cursorCreates = 0;
  const v2Adapter = {
    enabled: true,
    warmTemplateState() { return { ok: true }; },
    createWarmTemplateCursor(stateArg, entries, stylesFor) {
      cursorCreates += 1;
      // 通过 stylesFor 实际走一遍 styleCache，模拟真实 P3 模板消费样式
      for (const ref of new Set(entries.map((e) => e.styleRef))) stylesFor(ref);
      const classes = stateArg.templateVariants && stateArg.templateVariants.classes ? stateArg.templateVariants.classes : [];
      const totalVariants = classes.reduce((sum, cls) => sum + (Array.isArray(cls.variants) ? cls.variants.length : 0), 0);
      let warmed = 0;
      return {
        get done() { return warmed >= totalVariants; },
        step(opts) {
          assert.equal(opts.maxVariants, 32, 'maxVariants 口径保持 32');
          assert.equal(opts.maxMs, 100, 'V2_P3_CURSOR_MAX_MS 保持 100 原行为');
          const n = Math.min(opts.maxVariants, totalVariants - warmed);
          warmed += n;
          const done = warmed >= totalVariants;
          return {
            done,
            processed: n,
            result: done ? { ok: true, variantsTotal: totalVariants, variantsWarmed: warmed, variantsSkipped: 0 } : null,
          };
        },
      };
    },
  };
  const hooks = makeBaseHooks({ v2Adapter });
  const c = await runPrewarmToDone({
    manifestPromise: Promise.resolve(CLASH_MANIFEST_RAW),
    viewport: { width: 390, height: 844 }, platformName: 'web',
    measure: hooks.measure, measureFn: () => ({ width: 20 }), advancesFn: () => [1],
    scene: hooks.scene, kernel: hooks.kernel, kickPrograms: hooks.kickPrograms, v2Adapter, win: makeWin(),
  });
  const st = c.state;
  assert.equal(st.status, 'done');
  assert.equal(st.total, 763, 'clash-royale 完整303 plan.total 硬口径 763');
  assert.equal(st.completed, 763, 'completed 763/763');
  assert.equal(st.budgetExceeded, false);
  assert.equal(st.layoutStatesWarmed, 7);
  assert.equal(st.v2.templateWarmed, 7);
  assert.equal(st.v2.templateVariantsWarmed, 323, 'A0 20 + battle-clock 303 变体全部预热');
  assert.equal(st.v2.templateVariantsSkipped, 0);
  assert.equal(st.v2.templateCursorSteps, cursorCreates > 0 ? st.v2.templateCursorSteps : 0);
  assert.ok(st.v2.templateCursorSteps >= cursorCreates && cursorCreates >= 7);
  assert.equal(st.errors.length, 0);
});

test('P0② P1/preload 跨 runSlice setTimeout 片间 viewport 变化：后续 record 的 style px 与 viewportBits 同代', async (t) => {
  t.after(cleanGlobals);
  cleanGlobals();
  globalThis.__typoraPrewarmChunkMs = 1;
  const viewport = { width: 400, height: 800 };
  // fontSize 5vw：viewport width 400 → 20px，改 800 后 → 40px。
  const style = { fontFamily: 'Arial', fontSize: '5vw', parentFontPx: 16 };
  const texts = Array.from({ length: 36 }, (_, i) => ({ sample: '文本' + i, styleRef: 'sVw', role: 'text', onScreen: true }));
  const manifest = {
    schema: PREWARM_MANIFEST_SCHEMA, game: 'p1-slice', seed: 1, viewports: [[400, 800]], paths: [],
    styles: { sVw: style },
    states: [{ id: 'deck', viewport: [400, 800], texts }],
    charsets: { digits: '0-9', symbols: [], cjk: [], latin: [] },
    dynamicStyles: [], assets: { icons: [], images: [], backgrounds: [] }, programs: ['rect'],
  };
  const measureLog = [];
  let lastMeasure = null;
  const metrics = [];
  let slicesSeen = 0;
  let mutatedAtSlice = -1;
  globalThis.__typoraPrewarmProgress = (state) => {
    slicesSeen += 1;
    // 第一片 P1 有度量产出后、下一 setTimeout 片未开始时改共享 viewport（跨 runSlice 片边界）。
    if (mutatedAtSlice < 0 && slicesSeen >= 1 && measureLog.length > 0 && state && state.status === 'running') {
      mutatedAtSlice = measureLog.length;
      viewport.width = 800;
      viewport.height = 900;
    }
  };
  const measure = {
    measure(css, text) {
      const spin = Date.now();
      while (Date.now() - spin < 0.6) { /* 使每片只处理少量条目 */ }
      const entry = { css, text, vp: { width: viewport.width, height: viewport.height }, fontPx: Number.parseFloat(String(css.fontSize)) };
      measureLog.push(entry);
      lastMeasure = entry;
      return { width: 10, ascent: 8, descent: 2 };
    },
    advances: () => [1],
  };
  const v2Adapter = {
    onTextMetric(rec) {
      metrics.push({ rec, measured: lastMeasure, bitsNow: viewportBitsOf(viewport) });
    },
  };
  const c = await runPrewarmToDone({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport,
    measure, measureFn: () => ({ width: 10 }), advancesFn: () => [1],
    scene: null, kernel: { layout: () => ({ nodes: [] }) }, kickPrograms: () => 1,
    v2Adapter: { ...v2Adapter, enabled: false },
    win: makeWin(),
  });
  // v2Adapter.enabled 未设 true 时 P3 走 layoutWarm；onTextMetric 仍在 P1 调用。
  assert.equal(c.state.status, 'done');
  assert.ok(mutatedAtSlice > 0, '至少在第一片完成后触发了片间 viewport 修改');
  assert.ok(metrics.length > 0, 'onTextMetric 产生了 P1 preload 记录');

  let beforeCount = 0;
  let afterCount = 0;
  for (const item of metrics) {
    assert.equal(item.rec.styleCompactKey, styleCompactKeyOf(item.measured.css), 'record 的 styleCompactKey 与当次 measure 的 css 完全同源');
    assert.equal(item.rec.viewportBits, viewportBitsOf(item.measured.vp), 'record.viewportBits 属于当次 measure 时的 viewport 代次');
    const expectedPx = (item.measured.vp.width * 5) / 100;
    assert.equal(item.measured.fontPx, expectedPx, '5vw 解析 px 与当次 viewport 宽度一致（不残留旧视口 px）');
    if (item.measured.vp.width === 400) beforeCount += 1;
    else if (item.measured.vp.width === 800) afterCount += 1;
    else throw new Error('unexpected viewport width ' + item.measured.vp.width);
  }
  assert.ok(beforeCount > 0 && afterCount > 0, 'viewport 变化前后均有 P1 记录，覆盖跨片切代');
});

async function driveToActiveP3Cursor(t, opts = {}) {
  cleanGlobals();
  globalThis.__typoraPrewarmChunkMs = opts.chunkMs || 6;
  if (opts.budgetMs) globalThis.__typoraPrewarmBudgetMs = opts.budgetMs;
  const manifest = makeStyleManifest();
  const stub = {
    done: false,
    steps: 0,
    cancels: [],
    cancelEnabled: opts.withCancel !== false,
    throwOnCancel: !!opts.throwOnCancel,
    stepFn: opts.stepFn || null,
    onStep: null,
    step(optsArg) {
      this.steps += 1;
      if (this.onStep) this.onStep(this.steps);
      if (this.stepFn) return this.stepFn(optsArg, this);
      return { done: false, processed: 0 };
    },
    stepOptions: [],
  };
  stub.step = function (optsArg) {
    this.stepOptions.push(optsArg);
    this.steps += 1;
    if (opts.triggerInputOnStep) win.fire('pointerdown');
    if (this.stepFn) return this.stepFn(optsArg, this);
    return { done: false, processed: 0 };
  };
  if (opts.withCancel !== false) {
    stub.cancel = function (reason) {
      this.cancels.push(reason);
      if (this.throwOnCancel) throw new Error('cancel boom');
    };
  }
  const v2Adapter = {
    enabled: true,
    warmTemplateState() { return { ok: true }; },
    createWarmTemplateCursor() { return stub; },
  };
  const hooks = makeBaseHooks({ v2Adapter });
  const win = makeWin();
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 400, height: 800 },
    measure: hooks.measure, measureFn: () => ({ width: 10 }), advancesFn: () => [1],
    scene: hooks.scene, kernel: hooks.kernel, kickPrograms: hooks.kickPrograms, v2Adapter, win,
  });
  if (opts.triggerInputOnStep) {
    // start() 在首个 setTimeout 片前返回，确保控制器引用就绪后触发片内同步 abort。
    const origStep = stub.step.bind(stub);
    stub.step = (o) => origStep(o);
  }
  await controller.start();
  await waitFor(() => stub.steps >= 1);
  return { controller, stub, win };
}

test('P0② activeV2Cursor 清理：abort(input)/dispose/finish(budget) 调 cancel、清空引用且后续片不再 step', async (t) => {
  t.after(cleanGlobals);

  // 1) abort('input') 显式入口 + input 事件入口
  {
    const { controller, stub } = await driveToActiveP3Cursor(t);
    controller.abort('input');
    const stepsAtAbort = stub.steps;
    assert.equal(controller.state.status, 'aborted');
    assert.equal(stub.cancels.length, 1);
    assert.equal(stub.cancels[0], 'input');
    assert.equal(controller.state.v2.activeCursorCancelCount, 1);
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(stub.steps, stepsAtAbort, 'abort 后不再调用 cursor.step');
    controller.abort('input'); // 幂等
    assert.equal(stub.cancels.length, 1);
  }

  // 2) input 事件触发 abort('input')
  {
    const { controller, stub, win } = await driveToActiveP3Cursor(t);
    win.fire('pointerdown');
    const stepsAtAbort = stub.steps;
    assert.equal(stub.cancels[0], 'input');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(stub.steps, stepsAtAbort);
  }

  // 3) dispose 清理（含 finished 后重复 dispose）
  {
    const { controller, stub } = await driveToActiveP3Cursor(t);
    controller.dispose();
    const stepsAtDispose = stub.steps;
    assert.equal(controller.state.status, 'aborted');
    assert.equal(controller.state.abortedReason, 'disposed');
    assert.deepEqual(stub.cancels, ['disposed']);
    assert.equal(controller.state.v2.activeCursorCancelCount, 1);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(stub.steps, stepsAtDispose);
    controller.dispose();
    assert.deepEqual(stub.cancels, ['disposed']);
  }

  // 4) finish('done', 'budget') 路径：step 阻塞超预算且未完成 → finish 清理 active cursor
  {
    const { controller, stub } = await driveToActiveP3Cursor(t, {
      budgetMs: 100,
      chunkMs: 6,
      stepFn: () => {
        const s = Date.now();
        while (Date.now() - s < 130) { /* 超出 100ms 预算 */ }
        return { done: false, processed: 0 };
      },
    });
    await waitFor(() => controller.state.status !== 'running', 5000);
    const stepsAfterFinish = stub.steps;
    assert.equal(controller.state.status, 'done');
    assert.equal(controller.state.budgetExceeded, true);
    assert.ok(stub.cancels.includes('budget'), '预算耗尽 finish 也调用 cursor.cancel(budget)');
    assert.equal(controller.state.v2.activeCursorCancelCount, stub.cancels.length);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(stub.steps, stepsAfterFinish);
  }

  // 5) step 内同步触发真实 input 事件 → abort：不继续 step、不回写 stale result/完成计数
  {
    const { controller, stub } = await driveToActiveP3Cursor(t, {
      triggerInputOnStep: true,
      stepFn: () => ({ done: true, result: { ok: true, templateEntries: 999, variantsTotal: 5, variantsWarmed: 5 } }),
    });
    assert.equal(controller.state.status, 'aborted');
    assert.equal(controller.state.abortedByInput, true);
    const stepsAfter = stub.steps;
    const completedAtAbort = controller.state.completed;
    assert.equal(stub.cancels.length, 1);
    assert.equal(stub.cancels[0], 'input');
    assert.equal(controller.state.layoutStatesWarmed, 0, '同步 abort 后 stale result 不被 apply');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(stub.steps, stepsAfter);
    assert.equal(controller.state.completed, completedAtAbort);
  }
});

test('P0② activeV2Cursor 清理：cursor 未实现 cancel 或 cancel 抛错时均不报错并阻断后续 step', async (t) => {
  t.after(cleanGlobals);
  // 未提供 cancel
  {
    const { controller, stub } = await driveToActiveP3Cursor(t, { withCancel: false });
    assert.equal(typeof stub.cancel, 'undefined');
    const stepsBefore = stub.steps;
    assert.doesNotThrow(() => controller.abort('input'));
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(stub.steps, stepsBefore);
    assert.equal(controller.state.v2.activeCursorCancelCount, 1);
    assert.doesNotThrow(() => controller.dispose());
  }
  // cancel 抛异常被吞掉且状态已清空
  {
    const { controller, stub } = await driveToActiveP3Cursor(t, { throwOnCancel: true });
    const stepsBefore = stub.steps;
    assert.doesNotThrow(() => controller.dispose());
    assert.deepEqual(stub.cancels, ['disposed']);
    await new Promise((r) => setTimeout(r, 35));
    assert.equal(stub.steps, stepsBefore);
  }
});

test('P0② 第3点保留原行为：maxMs 保持 100，stats 只读记录 P3 单次 step 超 chunkMs 与 cursor 取消观测计数', async (t) => {
  t.after(cleanGlobals);
  // 快速 step（不超过 chunkMs）：不记 over-chunk
  {
    const { controller, stub } = await driveToActiveP3Cursor(t, {
      chunkMs: 6,
      stepFn: () => ({ done: false, processed: 0 }),
    });
    assert.ok(stub.steps >= 1);
    assert.equal(stub.stepOptions[0].maxMs, 100, '保持 V2_P3_CURSOR_MAX_MS=100 原行为');
    assert.equal(stub.stepOptions[0].maxVariants, 32);
    assert.equal(controller.state.v2.v2P3StepOverChunkCount, 0);
    assert.equal(typeof controller.state.v2.v2P3MaxStepMs, 'number');
    assert.equal(typeof controller.state.v2.activeCursorCancelCount, 'number');
    controller.abort('input');
  }
  // 慢 step（超过 chunkMs）：只观测计数，不改 maxMs 参数
  {
    let callCount = 0;
    const { controller, stub } = await driveToActiveP3Cursor(t, {
      chunkMs: 2,
      stepFn: () => {
        callCount += 1;
        if (callCount === 1) {
          const s = Date.now();
          while (Date.now() - s < 15) { /* 15ms > 2ms chunkMs */ }
        }
        return { done: true, result: { ok: true, templateEntries: 1 } };
      },
    });
    await waitFor(() => callCount >= 1);
    await waitFor(() => controller.state.status === 'done');
    assert.equal(controller.state.v2.v2P3StepOverChunkCount >= 1, true);
    assert.ok(controller.state.v2.v2P3MaxStepMs >= 2);
    assert.equal(stub.stepOptions[0].maxMs, 100, '观测计数开启时 step 入参 maxMs 仍是 100');
    assert.equal(stub.cancels.length, 0, '正常完成且 activeV2Cursor 已置 null 不误调 cancel');
    assert.equal(controller.state.v2.activeCursorCancelCount, 0);
  }
});
