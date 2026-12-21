import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prefetchWarmManifest } from '../src/page/boot.js';
import { createPrewarm, PREWARM_V2, PREWARM_MANIFEST_SCHEMA } from '../src/page/prewarm.js';

const waitFor = (fn, timeoutMs = 5000) => new Promise((resolve, reject) => {
  const start = Date.now();
  const tick = () => {
    let ok = false;
    try { ok = !!fn(); } catch (e) { reject(e); return; }
    if (ok) { resolve(); return; }
    if (Date.now() - start > timeoutMs) { reject(new Error('waitFor timeout')); return; }
    setTimeout(tick, 5);
  };
  tick();
});

const makeManifest = (overrides = {}) => ({
  schema: PREWARM_MANIFEST_SCHEMA,
  game: 'test-game',
  generatedAt: '2026-12-17T00:00:00.000Z',
  seed: 1,
  viewports: [[390, 844]],
  paths: [],
  styles: {
    s1: { fontFamily: 'sans-serif', fontSize: '.72rem', fontWeight: '400', color: '#fff', letterSpacing: '.26em', parentFontPx: 16 },
    s2: { fontFamily: 'sans-serif', fontSize: '16px', fontWeight: '700', color: '#000', textShadow: { color: 'rgba(0,0,0,0.5)', x: 0, y: 1, blur: 0, spread: 0, inset: false }, parentFontPx: 16 },
  },
  states: [
    {
      id: 'title', viewport: [390, 844],
      texts: [{ sample: 'T', styleRef: 's1', role: 'text', onScreen: true }],
    },
    {
      id: 'deck', viewport: [390, 844],
      texts: [
        { sample: '骑士', styleRef: 's2', role: 'name', onScreen: true },
        { sample: '隐藏', styleRef: 's2', role: 'name', onScreen: false },
        { sample: '合并', styleRef: 's2', role: 'combined:joined', onScreen: true },
      ],
    },
  ],
  charsets: { digits: '0-9', symbols: [], cjk: [], latin: [] },
  formats: [],
  dynamicStyles: [],
  assets: { icons: [], images: [], backgrounds: [] },
  programs: ['rect', 'glyph'],
  ...overrides,
});

const cleanupGlobals = () => {
  for (const key of [
    '__typoraDisablePrewarm', '__typoraPrewarmBudgetMs', '__typoraPrewarmChunkMs',
    '__typoraPrewarmDisabledStages', '__typoraPrewarmMaxGlyphCells', '__typoraPrewarmMaxAtlasFill',
    '__typoraPrewarmProgress', '__typoraPrewarmWarmAdvances', '__typoraPrewarmUseIdleCallback',
    '__typoraDisableMeasureProbeBatch', '__typoraPrewarmState',
  ]) { try { delete globalThis[key]; } catch { /* ignore */ } }
};

function makeHooks(options = {}) {
  const calls = { measure: [], advances: [], prefetch: [], warmGlyphs: [], layout: [], kick: 0, v2Metric: [], v2Warm: [] };
  const usage = { page: 1024, usedHeight: options.usedStart == null ? 300 : options.usedStart, penX: 0, rowHeight: 20, size: options.sizeStart == null ? 100 : options.sizeStart, overflow: 0 };
  const measure = {
    measure(css, text, node, opts) {
      calls.measure.push({ css, text, node, opts });
      if (options.onMeasure) options.onMeasure(calls.measure.length, text);
      if (options.throwMeasure && calls.measure.length === 1) throw new Error('measure boom');
      return { width: 10, ascent: 8, descent: 2, strutAscent: 8, normalLineHeight: 10, xHeight: 5, trimWidth: 10, spaceWidth: 3, lineAscent: 8, lineBoxHeight: 10 };
    },
    advances(css, text) {
      calls.advances.push({ css, text });
      return [1, 1];
    },
    prefetchProbes(reqs) {
      calls.prefetch.push(reqs);
      if (options.onPrefetch) options.onPrefetch(reqs);
      return reqs.length;
    },
  };
  const scene = {
    warmGlyphs(reqs) {
      calls.warmGlyphs.push(reqs);
      if (options.throwGlyph) throw new Error('glyph boom');
      for (const req of reqs) {
        const chars = Array.from(String(req && req.text || '')).filter((ch) => ch.trim()).length;
        const add = chars * 4 * (req && req.style && req.style.textShadow ? 2 : 1);
        usage.size += add;
        usage.usedHeight += Math.ceil(add / 40);
      }
      return reqs.length;
    },
    atlasUsage() { return { ...usage }; },
  };
  const kernel = {
    layout(request) {
      calls.layout.push(request);
      if (options.throwLayout) throw new Error('layout boom');
      return { error: null };
    },
  };
  const kickPrograms = () => {
    calls.kick += 1;
    if (options.throwKick) throw new Error('kick boom');
    return { programs: [1, 2, 3] };
  };
  const v2Adapter = options.v2 ? {
    enabled: true,
    onTextMetric(rec) { calls.v2Metric.push(rec); },
    warmTemplateState(state, entries, stylesFor) { calls.v2Warm.push({ state, entries, stylesFor }); },
  } : undefined;
  return { calls, usage, measure, scene, kernel, kickPrograms, v2Adapter };
}

const makeWin = () => {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
};

test('开关关闭时零调用、状态 disabled', async () => {
  cleanupGlobals();
  globalThis.__typoraDisablePrewarm = true;
  const h = makeHooks();
  let fetched = 0;
  const controller = createPrewarm({
    manifestUrl: 'http://x/warm-manifest.json', manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  assert.equal(controller.state.status, 'disabled');
  assert.equal(h.calls.measure.length, 0);
  assert.equal(h.calls.warmGlyphs.length, 0);
  assert.equal(h.calls.layout.length, 0);
  assert.equal(h.calls.kick, 0);
  assert.equal(h.calls.prefetch.length, 0);
  cleanupGlobals();
});

test('manifest 唯一输入：P0–P4 全流程、P1 全文本、P2 仅 onScreen 非 joined、P3/P4 调用与状态', async () => {
  cleanupGlobals();
  const h = makeHooks();
  const controller = createPrewarm({
    manifestUrl: './warm-manifest.json', manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, platformName: 'web',
    measure: h.measure, measureFn: () => ({ width: 10 }),
    advancesFn: () => [1], scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  const st = controller.state;
  assert.equal(st.status, 'done');
  assert.equal(st.budgetExceeded, false);
  assert.equal(st.completed, st.total);
  assert.equal(st.total, st.textEntries + st.dynamicSamples + st.emptySamples + st.glyphEntries + 2 + 1);
  // P1：4 个 manifest (style,text) + 2 个全 style 空样本（s1/s2）
  assert.equal(st.emptySamples, 2);
  assert.equal(h.calls.measure.length, 6);
  assert.deepEqual(h.calls.measure.map((c) => c.text).sort(), ['', '', 'T', '合并', '隐藏', '骑士'].sort());
  // advances 默认预热非空白文本 4 条；空样本不调用 advances
  assert.equal(h.calls.advances.length, 4);
  assert.deepEqual(h.calls.advances.map((c) => c.text).sort(), ['T', '合并', '隐藏', '骑士'].sort());
  // P1 探针批量预取按窗调用
  assert.ok(h.calls.prefetch.length >= 1);
  // P2：只预热 onScreen 且非 joined 的字形字符
  const glyphTexts = h.calls.warmGlyphs.flat().map((r) => r.text).join('');
  assert.ok(glyphTexts.includes('T'));
  assert.ok(glyphTexts.includes('骑') && glyphTexts.includes('士'));
  assert.ok(!glyphTexts.includes('隐') && !glyphTexts.includes('藏'));
  assert.ok(!glyphTexts.includes('合') && !glyphTexts.includes('并'));
  // P3/P4
  assert.equal(h.calls.layout.length, 2);
  assert.equal(h.calls.kick, 1);
  assert.equal(st.layoutStatesWarmed, 2);
  assert.equal(st.glProgramsWarmed, 3);
  assert.equal(st.textMeasured, 6);
  assert.equal(st.advancesWarmed, 4);
  assert.equal(st.manifestSchema, PREWARM_MANIFEST_SCHEMA);
  assert.equal(st.manifestGame, 'test-game');
  assert.ok(st.p0ParseMs >= 0 && st.p0PlanMs >= 0);
  assert.equal(st.errors.length, 0);
  cleanupGlobals();
});

test('字形样式按运行期顺序：先按真实根字号把 fontSize 解成 px，再按它换算 letterSpacing em 并合并绘制键', async () => {
  cleanupGlobals();
  const h = makeHooks();
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  const reqs = h.calls.warmGlyphs.flat();
  const s1 = reqs.find((r) => r.text.includes('T'));
  assert.ok(s1);
  assert.equal(s1.style.fontSize, '11.52px');
  assert.equal(s1.style.letterSpacing, '2.9952px');
  assert.equal(s1.style.color, '#fff');
  const s2 = reqs.find((r) => r.text.includes('骑'));
  assert.ok(s2);
  assert.equal(s2.style.fontSize, '16px');
  assert.ok(typeof s2.style.textShadow === 'string' && s2.style.textShadow.includes('rgba'));
  assert.equal(s2.style.color, '#000');
  cleanupGlobals();
});

test('分片调度：chunkMs 约束下多片完成，maxSliceMs/activeMs 有值', async () => {
  cleanupGlobals();
  globalThis.__typoraPrewarmChunkMs = 1;
  const texts = Array.from({ length: 24 }, (_, i) => ({ sample: '文本' + i, styleRef: 's2', role: 'text', onScreen: true }));
  const manifest = makeManifest({ states: [{ id: 'deck', viewport: [390, 844], texts }] });
  const h = makeHooks();
  h.measure.measure = (css, text) => {
    const t0 = Date.now(); while (Date.now() - t0 < 0.25) { /* spin */ }
    h.calls.measure.push({ css, text });
    return { width: 10 };
  };
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done', 8000);
  const st = controller.state;
  assert.equal(st.status, 'done');
  assert.ok(st.slices >= 2, 'expected multiple slices, got ' + st.slices);
  assert.ok(st.maxSliceMs > 0);
  assert.ok(st.activeMs > 0);
  assert.equal(st.completed, st.total);
  cleanupGlobals();
});

test('预算超限：status done + budgetExceeded + 剩余阶段 skipped/budget', async () => {
  cleanupGlobals();
  globalThis.__typoraPrewarmBudgetMs = 100;
  globalThis.__typoraPrewarmChunkMs = 1;
  const texts = Array.from({ length: 40 }, (_, i) => ({ sample: '超时' + i, styleRef: 's2', role: 'text', onScreen: true }));
  const manifest = makeManifest({ states: [{ id: 'deck', viewport: [390, 844], texts }] });
  const h = makeHooks();
  let first = true;
  h.measure.measure = (css, text) => {
    if (first) { first = false; const t0 = Date.now(); while (Date.now() - t0 < 130) { /* spin */ } }
    h.calls.measure.push({ css, text });
    return { width: 10 };
  };
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done', 5000);
  const st = controller.state;
  assert.equal(st.status, 'done');
  assert.equal(st.budgetExceeded, true);
  assert.equal(st.skipReasons.P1, 'budget');
  assert.ok(st.completed < st.total);
  cleanupGlobals();
});

test('用户首次输入立即中止剩余分片（abortedByInput）', async () => {
  cleanupGlobals();
  globalThis.__typoraPrewarmChunkMs = 1;
  const win = makeWin();
  const texts = Array.from({ length: 40 }, (_, i) => ({ sample: '输入' + i, styleRef: 's2', role: 'text', onScreen: true }));
  const manifest = makeManifest({ states: [{ id: 'deck', viewport: [390, 844], texts }] });
  const h = makeHooks();
  h.measure.measure = (css, text) => {
    h.calls.measure.push({ css, text });
    if (h.calls.measure.length === 1) {
      const fn = win.listeners.get('pointerdown');
      assert.equal(typeof fn, 'function');
      fn();
    }
    return { width: 10 };
  };
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win,
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'aborted');
  const st = controller.state;
  assert.equal(st.status, 'aborted');
  assert.equal(st.abortedByInput, true);
  assert.equal(st.abortedReason, 'input');
  assert.ok(st.completed < st.total);
  assert.ok(st.skipped.includes('P2') || st.skipped.includes('P1'));
  assert.equal(win.listeners.size, 0);
  cleanupGlobals();
});

test('启动前取消（cancelBeforeStart）：不再启动、skip 全阶段、abortedByInput', async () => {
  cleanupGlobals();
  const h = makeHooks();
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  controller.cancelBeforeStart('input');
  assert.equal(controller.state.status, 'aborted');
  assert.equal(controller.state.abortedByInput, true);
  assert.deepEqual(controller.state.skipped, ['P0', 'P1', 'P2', 'P3', 'P4']);
  await controller.start();
  assert.equal(controller.state.status, 'aborted');
  assert.equal(h.calls.measure.length, 0);
  cleanupGlobals();
});

test('失败隔离：单项 measure/glyph/layout 抛错不阻断后续阶段；坏 manifest skipped', async () => {
  cleanupGlobals();
  const h = makeHooks({ throwMeasure: true, throwGlyph: true, throwLayout: true });
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  const st = controller.state;
  assert.equal(st.status, 'done');
  assert.ok(st.errors.length >= 1);
  assert.ok(st.errors.some((e) => e.includes('measure boom')));
  assert.ok(st.errors.some((e) => e.includes('glyph boom')));
  assert.ok(st.errors.some((e) => e.includes('layout boom')));
  assert.equal(h.calls.kick, 1);
  assert.equal(st.glProgramsWarmed, 3);
  // 坏 JSON / 错误 schema
  for (const bad of ['{bad json', JSON.stringify({ schema: 'wrong', states: [] })]) {
    const c2 = createPrewarm({
      manifestPromise: Promise.resolve(bad),
      viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
      scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
    });
    await c2.start();
    assert.equal(c2.state.status, 'skipped');
    assert.equal(c2.state.skipReasons.P0, 'manifest-error');
  }
  // manifest 不可用
  const c3 = createPrewarm({
    manifestPromise: Promise.resolve(null),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await c3.start();
  assert.equal(c3.state.status, 'skipped');
  assert.equal(c3.state.skipReasons.P0, 'manifest-unavailable');
  cleanupGlobals();
});

test('prefetchWarmManifest：falsy 不发请求、404 静默 null、200 返回文本、5xx/网络/同步异常返回 manifestError', async () => {
  let calls = 0;
  const fetchOk = () => {
    calls += 1;
    return Promise.resolve({ ok: true, status: 200, text: async () => '{"schema":"b17-warm-manifest-v1"}' });
  };
  assert.equal(await prefetchWarmManifest(null, fetchOk), null);
  assert.equal(await prefetchWarmManifest('', fetchOk), null);
  assert.equal(await prefetchWarmManifest(undefined, fetchOk), null);
  assert.equal(calls, 0, 'falsy warmManifestUrl 不得触发 fetch');
  assert.equal(await prefetchWarmManifest('http://x/warm-manifest.json', fetchOk), '{"schema":"b17-warm-manifest-v1"}');
  assert.equal(calls, 1);
  assert.equal(await prefetchWarmManifest('http://x/warm-manifest.json', () => Promise.resolve({ ok: false, status: 404, text: async () => '' })), null);
  assert.deepEqual(await prefetchWarmManifest('http://x/warm-manifest.json', () => Promise.resolve({ ok: false, status: 500, text: async () => '' })), { manifestError: 'warm-manifest HTTP 500' });
  assert.deepEqual(await prefetchWarmManifest('http://x/warm-manifest.json', () => Promise.reject(new Error('network down'))), { manifestError: 'network down' });
  assert.deepEqual(await prefetchWarmManifest('http://x/warm-manifest.json', () => { throw new Error('sync boom'); }), { manifestError: 'sync boom' });
  assert.equal(await prefetchWarmManifest('http://x/warm-manifest.json', null), null, '无 fetch 时返回 null 供预热器走 no-fetch');
});

test('manifestPromise 分流：null 静默 unavailable、错误标记/Error 记 manifest-error 且不阻断', async () => {
  cleanupGlobals();
  const h = makeHooks();
  const makeController = (manifestPromise) => createPrewarm({
    manifestPromise,
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  const c404 = makeController(Promise.resolve(null));
  await c404.start();
  assert.equal(c404.state.status, 'skipped');
  assert.equal(c404.state.skipReasons.P0, 'manifest-unavailable');
  assert.equal(c404.state.errors.length, 0);
  assert.equal(h.calls.measure.length, 0);

  const c500 = makeController(Promise.resolve({ manifestError: 'warm-manifest HTTP 500' }));
  await c500.start();
  assert.equal(c500.state.status, 'skipped');
  assert.equal(c500.state.skipReasons.P0, 'manifest-error');
  assert.ok(c500.state.errors.some((e) => e.includes('warm-manifest HTTP 500')));
  assert.equal(h.calls.measure.length, 0);

  const cNet = makeController(Promise.resolve().then(() => { throw new Error('network down'); }));
  await cNet.start();
  assert.equal(cNet.state.status, 'skipped');
  assert.equal(cNet.state.skipReasons.P0, 'manifest-error');
  assert.ok(cNet.state.errors.some((e) => e.includes('network down')));

  const cErr = makeController(Promise.resolve(new Error('promise error')));
  await cErr.start();
  assert.equal(cErr.state.status, 'skipped');
  assert.equal(cErr.state.skipReasons.P0, 'manifest-error');
  assert.ok(cErr.state.errors.some((e) => e.includes('promise error')));
  cleanupGlobals();
});

test('自 fetch 分支：404 静默 unavailable、5xx/网络错误记 manifest-error，200 正常 done', async () => {
  const originalFetch = globalThis.fetch;
  const run = async (fetchImpl, manifestUrl = 'http://x/warm-manifest.json') => {
    cleanupGlobals();
    globalThis.fetch = fetchImpl;
    const h = makeHooks();
    const controller = createPrewarm({
      manifestUrl,
      viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
      scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
    });
    await controller.start();
    return { controller, h };
  };
  try {
    const calls = [];
    const c404 = await run(async (url) => { calls.push(url); return { ok: false, status: 404, text: async () => '' }; });
    assert.deepEqual(calls, ['http://x/warm-manifest.json']);
    assert.equal(c404.controller.state.status, 'skipped');
    assert.equal(c404.controller.state.skipReasons.P0, 'manifest-unavailable');
    assert.equal(c404.controller.state.errors.length, 0);
    assert.equal(c404.h.calls.measure.length, 0);

    const c500 = await run(async () => ({ ok: false, status: 500, text: async () => '' }));
    assert.equal(c500.controller.state.status, 'skipped');
    assert.equal(c500.controller.state.skipReasons.P0, 'manifest-error');
    assert.ok(c500.controller.state.errors.some((e) => e.includes('warm-manifest HTTP 500')));

    const cNet = await run(async () => { throw new Error('fetch failed'); });
    assert.equal(cNet.controller.state.status, 'skipped');
    assert.equal(cNet.controller.state.skipReasons.P0, 'manifest-error');
    assert.ok(cNet.controller.state.errors.some((e) => e.includes('fetch failed')));

    const cOk = await run(async () => ({ ok: true, status: 200, text: async () => JSON.stringify(makeManifest()) }));
    await waitFor(() => cOk.controller.state.status === 'done');
    assert.equal(cOk.controller.state.skipReasons.P0, undefined);
    assert.equal(cOk.controller.state.manifestSchema, PREWARM_MANIFEST_SCHEMA);
  } finally {
    globalThis.fetch = originalFetch;
    cleanupGlobals();
  }
});

test('build-game 产物：清单存在则复制并显式传 URL；无清单无文件且显式传 null', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const buildScript = path.join(repoRoot, 'tools', 'build-game.mjs');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'typora-warm-manifest-build-'));
  try {
    const srcDir = path.join(tmp, 'src');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(path.join(srcDir, 'index.html'), [
      '<!doctype html>',
      '<html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="styles.css"></head>',
      '<body><div id="app">warm manifest fixture</div><script src="game.js"></script></body></html>',
      ''
    ].join('\n'));
    writeFileSync(path.join(srcDir, 'styles.css'), 'body { margin: 0; color: #fff; }\n');
    writeFileSync(path.join(srcDir, 'game.js'), 'console.log("warm manifest fixture");\n');
    const build = (game) => {
      const outDir = path.join(tmp, 'out-' + game);
      const result = spawnSync(process.execPath, [
        buildScript, game,
        '--src', srcDir,
        '--out', outDir,
        '--runtime-prefix', '../src',
        '--compat-prefix', '../compat/src',
        '--wasm', '../layout_kernel.wasm'
      ], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
      assert.equal(result.status, 0, 'build-game 失败：' + (result.stderr || result.stdout));
      return { outDir, boot: readFileSync(path.join(outDir, 'typora-boot.js'), 'utf8') };
    };
    const manifestSrc = path.join(repoRoot, 'tools', 'warm-manifests', 'clash-royale.json');
    assert.ok(existsSync(manifestSrc), '测试夹具清单必须存在');
    const withManifest = build('clash-royale');
    assert.equal(readFileSync(path.join(withManifest.outDir, 'warm-manifest.json'), 'utf8'), readFileSync(manifestSrc, 'utf8'));
    assert.match(withManifest.boot, /warmManifestUrl: "\.\/warm-manifest\.json"/);

    const withoutManifest = build('warm-manifest-absent-fixture');
    assert.equal(existsSync(path.join(withoutManifest.outDir, 'warm-manifest.json')), false);
    assert.match(withoutManifest.boot, /warmManifestUrl: null/);

    const buildSource = readFileSync(buildScript, 'utf8');
    assert.equal((buildSource.match(/warmManifestUrl: " \+ JSON\.stringify\(warmManifestUrl\)/g) || []).length, 2, 'bundled/unbundled 两条 boot 路径均须显式传 warmManifestUrl');
    assert.ok(!/clash-royale/.test(buildSource), 'build-game 不得硬编码游戏白名单');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('图集水位线：达到 usedHeight≥page*ratio 停止剩余 P2（atlas-fill）；overflow 记 atlas-overflow', async () => {
  cleanupGlobals();
  globalThis.__typoraPrewarmMaxAtlasFill = 0.3;
  const h = makeHooks({ usedStart: 307, sizeStart: 10 });
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  assert.equal(controller.state.status, 'done');
  assert.equal(controller.state.atlasFillStopped, true);
  assert.equal(controller.state.skipReasons.P2, 'atlas-fill');
  assert.ok(controller.state.cellsAfter > 10);

  const h2 = makeHooks();
  h2.scene.atlasUsage = () => ({ page: 1024, usedHeight: 400, size: 100, overflow: 1 });
  const c2 = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h2.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h2.scene, kernel: h2.kernel, kickPrograms: h2.kickPrograms, win: makeWin(),
  });
  await c2.start();
  await waitFor(() => c2.state.status === 'done');
  assert.equal(c2.state.atlasOverflowSeen, true);
  assert.equal(c2.state.skipReasons.P2, 'atlas-overflow');
  cleanupGlobals();
});

test('v2 钩子：onTextMetric/warmTemplateState/buildTemplatePlan 与常量', async () => {
  cleanupGlobals();
  const h = makeHooks({ v2: true });
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, v2Adapter: h.v2Adapter, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  assert.equal(PREWARM_V2.FRAME_WARM_TEMPLATE, 0x01);
  assert.equal(PREWARM_V2.FRAME_DISABLE_TEMPLATE, 0x02);
  assert.equal(PREWARM_V2.TEMPLATE_MARK_OP, 0x0D);
  assert.equal(PREWARM_V2.RESERVED_OP, 0x0E);
  assert.equal(h.calls.v2Metric.length, 6);
  assert.equal(h.calls.v2Metric.filter((rec) => Array.isArray(rec.advances)).length, 4);
  assert.equal(h.calls.v2Metric.filter((rec) => rec.text === '' && rec.advances == null).length, 2);
  assert.equal(h.calls.layout.length, 0, 'v2 enabled should use warmTemplateState instead of v1 layout');
  assert.equal(h.calls.v2Warm.length, 2);
  assert.equal(controller.state.v2.frameFlags.FRAME_WARM_TEMPLATE, 0x01);
  const tp = controller.v2.buildTemplatePlan();
  assert.equal(tp.length, 2);
  assert.equal(tp[0].templateId, 1);
  assert.equal(tp[0].frameFlags, 0x01);
  assert.equal(tp[0].templateMarkOp, 0x0D);
  assert.equal(tp[0].textCount, 1);
  assert.equal(tp[1].textCount, 3);
  cleanupGlobals();
});

test('advances 默认预热非空白文本；__typoraPrewarmWarmAdvances=false 显式关闭', async () => {
  cleanupGlobals();
  const h1 = makeHooks();
  const c1 = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h1.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h1.scene, kernel: h1.kernel, kickPrograms: h1.kickPrograms, win: makeWin(),
  });
  await c1.start();
  await waitFor(() => c1.state.status === 'done');
  assert.equal(h1.calls.advances.length, 4);
  assert.deepEqual(h1.calls.advances.map((c) => c.text).sort(), ['T', '合并', '隐藏', '骑士'].sort());
  assert.equal(c1.state.advancesWarmed, 4);
  globalThis.__typoraPrewarmWarmAdvances = false;
  const h2 = makeHooks();
  const c2 = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h2.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h2.scene, kernel: h2.kernel, kickPrograms: h2.kickPrograms, win: makeWin(),
  });
  await c2.start();
  await waitFor(() => c2.state.status === 'done');
  assert.equal(h2.calls.advances.length, 0);
  assert.equal(c2.state.advancesWarmed, 0);
  assert.equal(h2.calls.measure.length, 6, '关闭 advances 不影响 P1 measure（含空样本）');
  cleanupGlobals();
});

test('P1/P3 扩展：空白与合并空白进入 P1/P3、全 style 空样本、P3 超过 48 条并含动态样本', async () => {
  cleanupGlobals();
  const texts = Array.from({ length: 64 }, (_, i) => ({ sample: '字' + i, styleRef: 's2', role: i === 0 ? 'timer' : 'name', onScreen: true }));
  texts.push({ sample: '   ', styleRef: 's2', role: 'text', onScreen: true });
  texts.push({ sample: '\n    \n    \n  ', styleRef: 's2', role: 'combined:joined', onScreen: true });
  texts.push({ sample: '  ', styleRef: 's1', role: 'spacer', onScreen: true });
  const manifest = makeManifest({
    states: [{ id: 'deck', viewport: [390, 844], texts }],
    dynamicStyles: ['s2'],
  });
  const h = makeHooks();
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, platformName: 'web',
    measure: h.measure, measureFn: () => ({ width: 10 }), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  const st = controller.state;
  assert.equal(st.status, 'done');
  // 64 文本 + 3 个空白/合并空白 + 2 个 style 空样本 + 4 条动态 timer 样本
  assert.equal(st.textEntries, 67);
  assert.equal(st.emptySamples, 2);
  assert.equal(st.dynamicSamples, 4);
  assert.ok(h.calls.measure.some((c) => c.text === '   '), '空白文本应进入 P1 measure');
  assert.ok(h.calls.measure.some((c) => c.text === '\n    \n    \n  '), '合并空白文本应进入 P1 measure');
  assert.equal(h.calls.measure.filter((c) => c.text === '').length, 2, '每个 style 一条空样本（s1/s2）');
  assert.equal(h.calls.measure.filter((c) => c.text === '1:30').length, 1, '动态样本进入 P1');
  // advances：只预热非空白文本（64 文本 + 动态 4 条 = 68；空白/空样本跳过）
  assert.equal(h.calls.advances.length, 68);
  assert.ok(h.calls.advances.some((c) => c.text === '1:30'), '动态样本 advances 进入 P1');
  assert.ok(!h.calls.advances.some((c) => c.text === '' || !c.text.trim()), '空白/空样本不预热 advances');
  // P3 合成树：解除 48 条上限，且并入动态样本与合并空白
  assert.equal(h.calls.layout.length, 1);
  const req = h.calls.layout[0];
  assert.ok(Array.isArray(req.nodes) && req.nodes.length > 49, 'P3 synthetic tree should exceed old 48 cap, nodes=' + req.nodes.length);
  const inlineTexts = req.nodes.flatMap((n) => Array.isArray(n.inline) ? n.inline.filter((it) => it && it.type === 'text').map((it) => it.text) : []);
  assert.ok(inlineTexts.includes('\n    \n    \n  '), 'P3 synthetic tree should include merged whitespace text');
  assert.ok(inlineTexts.includes('1:30'), 'P3 synthetic tree should include dynamic sample');
  assert.ok(inlineTexts.filter((t) => t === '字0').length === 1, 'state text should appear exactly once in synthetic tree');
  // v2 warmTemplateState 同样承接动态样本
  const hv = makeHooks({ v2: true });
  const cv = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, platformName: 'web',
    measure: hv.measure, measureFn: () => ({ width: 10 }), advancesFn: () => [1],
    scene: hv.scene, kernel: hv.kernel, kickPrograms: hv.kickPrograms, v2Adapter: hv.v2Adapter, win: makeWin(),
  });
  await cv.start();
  await waitFor(() => cv.state.status === 'done');
  assert.equal(hv.calls.v2Warm.length, 1);
  const warmTexts = hv.calls.v2Warm[0].entries.map((e) => e.text);
  assert.ok(warmTexts.includes('\n    \n    \n  ') && warmTexts.includes('1:30'), 'v2 warmTemplateState should include merged whitespace and dynamic samples');
  cleanupGlobals();
});

test('wx：默认预算 1200ms 并跳过 P3；web 默认 2500ms', async () => {
  cleanupGlobals();
  const h = makeHooks();
  const cWx = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, platformName: 'wx',
    measure: h.measure, measureFn: () => ({}), advancesFn: () => [1], scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await cWx.start();
  await waitFor(() => cWx.state.status === 'done');
  assert.equal(cWx.state.budgetMs, 1200);
  assert.equal(cWx.state.skipReasons.P3, 'disabled');
  assert.equal(h.calls.layout.length, 0);
  const cWeb = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, platformName: 'web',
    measure: h.measure, measureFn: () => ({}), advancesFn: () => [1], scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await cWeb.start();
  await waitFor(() => cWeb.state.status === 'done');
  assert.equal(cWeb.state.budgetMs, 2500);
  cleanupGlobals();
});

test('stopBoot / dispose：运行中 dispose 记 aborted/disposed 并解绑输入', async () => {
  cleanupGlobals();
  const win = makeWin();
  const h = makeHooks();
  const texts = Array.from({ length: 30 }, (_, i) => ({ sample: '释放' + i, styleRef: 's2', role: 'text', onScreen: true }));
  const manifest = makeManifest({ states: [{ id: 'deck', viewport: [390, 844], texts }] });
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win,
  });
  await controller.start();
  controller.dispose();
  await waitFor(() => controller.state.status === 'aborted');
  assert.equal(controller.state.abortedReason, 'disposed');
  assert.equal(win.listeners.size, 0);
  cleanupGlobals();
});

test('S2 预热喂入：P1 调 preloadRuns/preloadGlyphAdvances（含 charsets），更新状态且不增 plan total', async () => {
  cleanupGlobals();
  const h = makeHooks();
  const preloadCalls = { runs: [], glyphs: [] };
  h.measure.preloadRuns = (entries) => {
    preloadCalls.runs.push(entries);
    return { runWarmed: 1, runHits: 0, glyphAdvanceWarmed: 0, splitFallbacks: 0, runCacheEntries: preloadCalls.runs.length };
  };
  h.measure.preloadGlyphAdvances = (entries) => {
    preloadCalls.glyphs.push(entries);
    const chars = entries.reduce((sum, entry) => sum + Array.from(new Set(Array.from(String(entry.text || '')).filter((ch) => !/\s/.test(ch)))).length, 0);
    return { chars, cached: 0, measured: chars };
  };
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 },
    measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  const st = controller.state;
  assert.equal(st.status, 'done');
  assert.equal(preloadCalls.runs.length, 4, '仅非空白 P1 条目调用 preloadRuns（空样本/空白跳过）');
  const flatRuns = preloadCalls.runs.flat();
  assert.deepEqual(flatRuns.map((entry) => entry.text).sort(), ['T', '合并', '隐藏', '骑士'].sort());
  for (const entry of flatRuns) {
    assert.deepEqual(Object.keys(entry).sort(), ['kind', 'role', 'style', 'text'].sort());
    assert.equal(typeof entry.style, 'object');
    assert.equal(entry.kind, 'text');
  }
  assert.equal(preloadCalls.glyphs.length, 2, '每个 style 首次遇到时喂入一次字符集合');
  for (const call of preloadCalls.glyphs) {
    assert.equal(call.length, 1);
    assert.equal(typeof call[0].styleCss, 'object');
    assert.ok(call[0].text.includes('0') && call[0].text.includes('9'), 'charsets digits 0-9 应展开并入预载文本');
  }
  assert.equal(st.runPreloaded, 4);
  assert.equal(st.runHitsOnPreload, 0);
  assert.equal(st.runCacheEntries, 4);
  assert.ok(st.glyphAdvancesPreloaded > 0);
  assert.ok(st.preloadAdvanceMs >= 0);
  assert.equal(st.total, st.textEntries + st.dynamicSamples + st.emptySamples + st.glyphEntries + 2 + 1);
  cleanupGlobals();
});

test('S4 onTextMetric 扩展：附加 fontSigId/fontSigKey/metricsRev/runEntries（空样本不伪造 runEntries）', async () => {
  cleanupGlobals();
  const h = makeHooks({ v2: true });
  h.measure.fontSignatureOf = () => ({ id: 7, key: 'font-sig-key', metricsRev: 3, fontMetricsRev: 3 });
  h.measure.preloadRuns = () => ({ runWarmed: 2, runHits: 1, glyphAdvanceWarmed: 0, splitFallbacks: 0, runCacheEntries: 2 });
  h.measure.preloadGlyphAdvances = () => ({ chars: 5, cached: 2, measured: 3 });
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, v2Adapter: h.v2Adapter, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  assert.equal(h.calls.v2Metric.length, 6);
  for (const rec of h.calls.v2Metric) {
    assert.equal(rec.fontSigId, 7);
    assert.equal(rec.fontSigKey, 'font-sig-key');
    assert.equal(rec.metricsRev, 3);
  }
  const nonEmpty = h.calls.v2Metric.filter((rec) => rec.text && rec.text.trim());
  assert.equal(nonEmpty.length, 4);
  for (const rec of nonEmpty) {
    assert.equal(rec.runEntries, 2);
    assert.ok(Array.isArray(rec.advances));
  }
  const empty = h.calls.v2Metric.filter((rec) => rec.text === '');
  assert.equal(empty.length, 2);
  for (const rec of empty) assert.equal(rec.runEntries, undefined);
  assert.equal(controller.state.runPreloaded, 8, '非空白条目每条 mock runWarmed=2');
  assert.equal(controller.state.runHitsOnPreload, 4);
  assert.equal(controller.state.glyphAdvancesPreloaded, 10, '两个 style 各预载一次 mock chars=5');
  cleanupGlobals();
});

test('S4 v2Adapter 缺少 warmTemplateState（Step2c 未实现）：P3 保留 layoutWarm 热身', async () => {
  cleanupGlobals();
  const h = makeHooks();
  const metricCalls = [];
  const adapter = { enabled: true, onTextMetric(rec) { metricCalls.push(rec); } };
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, v2Adapter: adapter, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  assert.equal(metricCalls.length, 6);
  assert.equal(h.calls.layout.length, 2, '无 warmTemplateState 时回退 v1 P3 layoutWarm');
  assert.equal(h.calls.v2Warm.length, 0);
  assert.equal(controller.state.layoutStatesWarmed, 2);
  cleanupGlobals();
});

test('A0 v2 P3：透传 templateVariants/budgetRemainingMs，聚合变体计数且 plan.total 不变', async () => {
  cleanupGlobals();
  const h = makeHooks({ v2: true });
  const seen = [];
  h.v2Adapter.warmTemplateState = (stateArg) => {
    seen.push(stateArg);
    const hasVariants = !!(stateArg.templateVariants && stateArg.templateVariants.classes);
    return {
      ok: true, templateHits: 0, templateMisses: 0, templateEntries: 10, templateBytes: 1000,
      variantsTotal: hasVariants ? 2 : 0, variantsWarmed: hasVariants ? 1 : 0,
      variantsSkipped: hasVariants ? 1 : 0, variantsSkippedReason: hasVariants ? 'budget' : '',
    };
  };
  const manifest = makeManifest();
  manifest.states[1].snapshot = {
    templateVariants: { version: 1, classes: [{ id: 'x', variants: [{ overrides: {} }, { overrides: {} }] }] },
  };
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, v2Adapter: h.v2Adapter, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done');
  assert.equal(controller.state.total, controller.state.textEntries + controller.state.dynamicSamples + controller.state.emptySamples + controller.state.glyphEntries + 2 + 1, 'P3 仍每 state 1 个 item，total 口径不变');
  assert.equal(seen.length, 2);
  const deckArg = seen.find((s) => s.id === 'deck');
  assert.ok(deckArg.templateVariants && deckArg.templateVariants.classes.length === 1);
  assert.ok(Number.isFinite(deckArg.budgetRemainingMs) && deckArg.budgetRemainingMs >= 0);
  assert.equal(controller.state.v2.templateVariantsTotal, 2);
  assert.equal(controller.state.v2.templateVariantsWarmed, 1);
  assert.equal(controller.state.v2.templateVariantsSkipped, 1);
  assert.equal(controller.state.v2.skippedReasons.budget, 1);
  cleanupGlobals();
});

test('预热预算分界：完整303档 web 默认 3500ms，基础档仍 2500ms，显式覆盖优先', async () => {
  const tierManifest = (clockVariants) => makeManifest({
    states: [{
      id: 'battle', viewport: [390, 844], texts: [],
      snapshot: {
        rootSelector: '#b', dom: [],
        templateVariants: { version: 1, classes: [{ id: 'battle-clock', rootIndex: 13, marks: [0], variants: clockVariants }] },
      },
    }],
  });
  const runTier = async (clockCount) => {
    cleanupGlobals();
    const h = makeHooks({ v2: true });
    const controller = createPrewarm({
      manifestPromise: Promise.resolve(JSON.stringify(tierManifest(Array.from({ length: clockCount }, () => ({ overrides: {} }))))),
      viewport: { width: 390, height: 844 }, platformName: 'web',
      measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
      scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, v2Adapter: h.v2Adapter, win: makeWin(),
    });
    await controller.start();
    await waitFor(() => controller.state.status === 'done');
    return controller.state;
  };
  const full = await runTier(303);
  assert.equal(full.budgetTier, 'full');
  assert.equal(full.budgetMs, 3500);
  const base302 = await runTier(302);
  assert.equal(base302.budgetTier, 'base');
  assert.equal(base302.budgetMs, 2500);
  const base78 = await runTier(78);
  assert.equal(base78.budgetTier, 'base');
  assert.equal(base78.budgetMs, 2500);
  cleanupGlobals();
  globalThis.__typoraPrewarmBudgetMs = 4321;
  const h2 = makeHooks({ v2: true });
  const override = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(tierManifest(Array.from({ length: 303 }, () => ({ overrides: {} }))))),
    viewport: { width: 390, height: 844 }, platformName: 'web',
    measure: h2.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h2.scene, kernel: h2.kernel, kickPrograms: h2.kickPrograms, v2Adapter: h2.v2Adapter, win: makeWin(),
  });
  await override.start();
  await waitFor(() => override.state.status === 'done');
  assert.equal(override.state.budgetTier, 'override');
  assert.equal(override.state.budgetMs, 4321);
  cleanupGlobals();
});

test('P3 游标分批让出：单 item 跨片推进，warmTemplateState 不走同步路径且 completed/total 口径不变', async () => {
  cleanupGlobals();
  globalThis.__typoraPrewarmChunkMs = 1;
  const h = makeHooks({ v2: true });
  const calls = { create: 0, steps: 0, sync: 0 };
  h.v2Adapter.warmTemplateState = () => { calls.sync += 1; return { ok: true }; };
  h.v2Adapter.createWarmTemplateCursor = () => {
    calls.create += 1;
    let processed = 0;
    let done = false;
    const total = 6;
    const result = {
      ok: true, templateHits: 0, templateMisses: 0, templateEntries: 754, templateBytes: 5364923,
      variantsTotal: total, variantsWarmed: total, variantsSkipped: 0,
    };
    return {
      get done() { return done; },
      get result() { return done ? result : null; },
      step() {
        calls.steps += 1;
        const n = Math.min(2, total - processed);
        processed += n;
        if (processed >= total) done = true;
        return { done, result: done ? result : null, processed: n };
      },
    };
  };
  const controller = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(makeManifest())),
    viewport: { width: 390, height: 844 }, measure: h.measure, measureFn: () => ({}), advancesFn: () => [1],
    scene: h.scene, kernel: h.kernel, kickPrograms: h.kickPrograms, v2Adapter: h.v2Adapter, win: makeWin(),
  });
  await controller.start();
  await waitFor(() => controller.state.status === 'done', 8000);
  const st = controller.state;
  assert.equal(st.status, 'done');
  assert.equal(st.completed, st.total, '763 类 plan.total 口径不变');
  assert.equal(st.total, st.textEntries + st.dynamicSamples + st.emptySamples + st.glyphEntries + 2 + 1);
  assert.equal(calls.create, 2, '每 state 仍 1 个 P3 item/游标');
  assert.equal(calls.steps, 6, '每 state 6 变体 / 每步 2 个 = 3 步，2 state 共 6 步');
  assert.equal(calls.sync, 0, '有游标接口时不同步调用 warmTemplateState');
  assert.equal(st.layoutStatesWarmed, 2);
  assert.equal(st.v2.templateWarmed, 2);
  assert.equal(st.v2.templateVariantsTotal, 12);
  assert.equal(st.v2.templateVariantsWarmed, 12);
  assert.equal(st.v2.templateVariantsSkipped, 0);
  assert.ok(st.slices >= 3, '游标分批产生多片让出');
  cleanupGlobals();
});
