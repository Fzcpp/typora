import test from 'node:test';
import assert from 'node:assert/strict';
import { createV2TemplateWarmController, createV2MetricsRevisionController } from '../src/page/boot.js';
import { createPrewarm } from '../src/page/prewarm.js';
import { createTextRegistry, viewportBitsOf } from '../src/layout/text-registry.js';

function makeFakeMeasure() {
  const m = {
    rev: 0,
    calls: 0,
    getMetricsRev() { return this.rev; },
    fontSignatureOf() {
      return { id: 1, key: 'font-key', variant: { numeric: '', features: '', kerning: '', key: '' }, metricsRev: this.rev };
    },
    measure(style, text) {
      this.calls += 1;
      const width = Array.from(String(text == null ? '' : text)).length * 10;
      return {
        width, ascent: 10, descent: 4, strutAscent: 10, normalLineHeight: 20,
        xHeight: 7, trimWidth: width, chWidth: 8, spaceWidth: 5, lineAscent: 10, lineBoxHeight: 20,
      };
    },
    advances(style, text) {
      return Array.from(String(text == null ? '' : text)).map(() => 10);
    },
  };
  return m;
}

function makeFakeKernel(overrides = {}) {
  const calls = { layout: 0, layoutDelta: 0, warm: [], reset: [] };
  const kernel = {
    kernelV2Available: true,
    layout() { calls.layout += 1; throw new Error('live layout must not be called by P3'); },
    layoutDelta() { calls.layoutDelta += 1; throw new Error('live layoutDelta must not be called by P3'); },
    warmTemplateFrame(req) {
      calls.warm.push(req);
      if (overrides.warm) return overrides.warm(req);
      return {
        ok: true, status: 0, templateHits: 0, templateMisses: 0,
        templateEntries: 2, templateBytes: 2048, cacheHits: 0, cacheMisses: 2,
      };
    },
    resetWarmTree(key, vp) {
      calls.reset.push({ key, vp });
      if (overrides.reset) return overrides.reset(key, vp);
      return { ok: true, status: 0, templateHits: 0, templateMisses: 0, templateEntries: 2, templateBytes: 2048 };
    },
    getTemplateStats() { return { last: { hits: 0, misses: 0, entries: 2, bytes: 2048 } }; },
  };
  return { kernel, calls };
}

const STYLES = {
  s1: { display: 'block', width: '200px', height: 'auto', fontSize: '14px', lineHeight: '20px', marginTop: '0px', marginLeft: '0px' },
  s2: { display: 'block', width: '100px', height: '20px', fontSize: '14px', lineHeight: '20px', overflow: 'hidden' },
  s3: { display: 'none', width: '50px', height: '10px', fontSize: '14px', lineHeight: '20px' },
};
const stylesFor = (ref) => ({ raw: STYLES[ref] || {}, compact: {}, css: {}, glyph: {} });

function makeTemplate() {
  return {
    version: 1,
    root: {
      kind: 'element', tag: 'section', styleRef: 's1', flags: { colSpan: 1, rowSpan: 1, transformCB: false, intrinsic: null }, dynamic: false,
      content: [
        { kind: 'text', text: 'Hi ' },
        {
          kind: 'element',
          node: {
            kind: 'element', tag: 'div', styleRef: 's2', flags: { colSpan: 1, rowSpan: 1, transformCB: false, intrinsic: null }, dynamic: false,
            content: [
              { kind: 'text', text: 'AB' },
              {
                kind: 'element',
                node: { kind: 'element', tag: 'div', styleRef: 's3', flags: {}, dynamic: false, content: [{ kind: 'text', text: 'hide' }] },
              },
            ],
          },
        },
        {
          kind: 'element',
          node: { kind: 'element', tag: 'div', styleRef: 's2', flags: {}, dynamic: false, content: [{ kind: 'text', text: 'CD' }] },
        },
      ],
    },
    // 元素 preorder：0 root, 1 inner div, 2 hidden div, 3 sibling div
    marks: [0, 2, 3],
  };
}

function baseControllerOptions(overrides = {}) {
  const measure = overrides.measure || makeFakeMeasure();
  const { kernel, calls } = overrides.kernel ? overrides.kernel : makeFakeKernel();
  const opts = {
    measure,
    kernel,
    viewport: { width: 390, height: 844 },
    getRootFontSize: () => 16,
    platformName: 'web',
    isKernelV2Enabled: () => true,
    getFontsReady: () => true,
    getPrewarmDisabled: () => false,
    getTemplateDisabled: () => false,
    getTextBatchDisabled: () => true,
    ...overrides.options,
  };
  return { controller: createV2TemplateWarmController(opts), kernel, calls, measure };
}

test('warmTemplateState 五条件/模板树构造/marks 映射/独立 warm tree_key/Reset/不触碰 live', () => {
  const { controller, calls } = baseControllerOptions();
  assert.equal(typeof controller.warmTemplateState, 'function');
  const state = { id: 'deck', viewport: [390, 844], templateId: 2, stateIndex: 1, template: makeTemplate(), hasTemplate: true, markCount: 3 };
  const res = controller.warmTemplateState(state, [], stylesFor);
  assert.equal(res.ok, true);
  assert.match(res.warmKey, /^warm:1:deck:2$/);
  assert.equal(res.warmNodes, 4, 'root + inner + hidden + sibling 元素均进入 entries（fullHiddenWalk）');
  assert.equal(res.marks, 3);
  assert.equal(res.templateEntries, 2);
  assert.equal(res.templateBytes, 2048);
  assert.equal(res.resetOk, true);
  assert.equal(calls.layout, 0, '不得触碰 live layout');
  assert.equal(calls.layoutDelta, 0, '不得触碰 live layoutDelta');
  assert.equal(calls.warm.length, 1);
  const req = calls.warm[0];
  assert.equal(req.treeKey, res.warmKey);
  assert.equal(req.viewport.width, 390);
  assert.equal(req.viewport.height, 844);
  assert.equal(req.disableTemplate, false);
  assert.equal(req.templateMarks.length, 3);
  // stateIndex=1 → templateId base 64 + ordinal
  assert.deepEqual(req.templateMarks.map((m) => m.templateId), [65, 66, 67]);
  const paths = req.entries.map((e) => e.path);
  assert.deepEqual(req.templateMarks.map((m) => m.path), [paths[0], paths[2], paths[3]], 'marks 元素 preorder 映射到 entries');
  // Reset 使用同一 warm tree_key
  assert.equal(calls.reset.length, 1);
  assert.equal(calls.reset[0].key, res.warmKey);
  // 第二次 warm 使用独立 warmKey
  const res2 = controller.warmTemplateState({ ...state, id: 'battle', templateId: 3, stateIndex: 2 }, [], stylesFor);
  assert.equal(res2.ok, true);
  assert.match(res2.warmKey, /^warm:2:battle:3$/);
  assert.notEqual(res2.warmKey, res.warmKey);
  assert.deepEqual(calls.warm[1].templateMarks.map((m) => m.templateId), [129, 130, 131]);
});

test('warmTemplateState 跳过条件：缺模板/无 marks/禁用/非 v2/wx/视口失配', () => {
  const template = makeTemplate();
  const state = { id: 'deck', viewport: [390, 844], templateId: 1, stateIndex: 0, template };
  const cases = [
    [{ ...state, template: null }, {}, 'no-template'],
    [{ ...state, template: { ...template, marks: [] } }, {}, 'no-template-marks'],
    [state, { platformName: 'wx' }, 'wx'],
    [state, { getPrewarmDisabled: () => true }, 'disabled-prewarm'],
    [state, { getTemplateDisabled: () => true }, 'disabled-template-cache'],
    [state, { isKernelV2Enabled: () => false }, 'no-v2-kernel'],
    [{ ...state, viewport: [400, 844] }, {}, 'viewport-mismatch'],
  ];
  for (const [st, opts, reason] of cases) {
    const { controller, calls } = baseControllerOptions({ options: opts });
    const res = controller.warmTemplateState(st, [], stylesFor);
    assert.equal(res.ok, false, reason);
    assert.equal(res.skipped, reason, reason);
    assert.equal(calls.warm.length, 0, reason + ' 不应发 warm 帧');
  }
  // 旧 layoutWarm 回退保持：adapter 缺 warmTemplateState 由 prewarm 检测（见下）
});

test('fonts-ready pending → replay，且 warm 失败返回 error', () => {
  let ready = false;
  const opts = baseControllerOptions({ options: { getFontsReady: () => ready } });
  const state = { id: 'deck', viewport: [390, 844], templateId: 1, stateIndex: 0, template: makeTemplate() };
  const pending = opts.controller.warmTemplateState(state, [], stylesFor);
  assert.equal(pending.ok, false);
  assert.equal(pending.skipped, 'fonts-not-ready');
  assert.equal(pending.pending, true);
  assert.equal(opts.controller.pendingTemplateWarm, 1);
  assert.equal(opts.calls.warm.length, 0);
  assert.deepEqual(opts.controller.replayPendingTemplateWarm(), [], 'fonts 未 ready 不重放');
  ready = true;
  const replayed = opts.controller.replayPendingTemplateWarm();
  assert.equal(replayed.length, 1);
  assert.equal(replayed[0].ok, true);
  assert.equal(opts.controller.pendingTemplateWarm, 0);
  assert.equal(opts.calls.warm.length, 1);
  assert.equal(opts.calls.layout, 0);

  const failing = makeFakeKernel({ warm: () => ({ ok: false, status: 2, error: 'kernel status 2' }) });
  const failCtrl = baseControllerOptions({ kernel: failing }).controller;
  const failed = failCtrl.warmTemplateState({ ...state, id: 'bad' }, [], stylesFor);
  assert.equal(failed.ok, false);
  assert.match(failed.error, /kernel status 2/);
  assert.equal(failing.calls.reset.length, 1, '失败后仍释放 warm session');
});

test('warmTemplateState：执行期间 metricsRev 变化 → skipped metrics-rev-changed', () => {
  const measure = makeFakeMeasure();
  let rev = 0;
  measure.getMetricsRev = () => rev;
  const origMeasure = measure.measure.bind(measure);
  let bumped = false;
  measure.measure = (...args) => {
    if (!bumped) { bumped = true; rev += 1; }
    return origMeasure(...args);
  };
  const { controller, calls } = baseControllerOptions({ measure });
  const res = controller.warmTemplateState({ id: 'deck', viewport: [390, 844], templateId: 1, stateIndex: 0, template: makeTemplate() }, [], stylesFor);
  assert.equal(res.ok, false);
  assert.equal(res.skipped, 'metrics-rev-changed');
  assert.equal(calls.warm.length, 1);
});

test('prewarm P3 v2：传 snapshot.template/marks，统计模板 warmed/skipped 且不回退 layoutWarm', async () => {
  const { controller, calls } = baseControllerOptions();
  const adapter = {
    enabled: true,
    onTextMetric() {},
    warmTemplateState: (...args) => controller.warmTemplateState(...args),
  };
  const template = makeTemplate();
  const manifest = {
    schema: 'b17-warm-manifest-v1', game: 'test', seed: 1, viewports: [[390, 844]],
    styles: STYLES, dynamicStyles: [], charsets: {},
    states: [
      { id: 'deck', viewport: [390, 844], snapshot: { rootSelector: '#screen-deck', dom: [], template }, texts: [{ sample: 'AB', styleRef: 's2', role: 'name', onScreen: true }] },
      { id: 'battle', viewport: [390, 844], snapshot: { rootSelector: '#screen-battle', dom: [] }, texts: [{ sample: 'CD', styleRef: 's2', role: 'name', onScreen: true }] },
    ],
  };
  const measure = makeFakeMeasure();
  const kernel = { layout() { calls.layout += 1; throw new Error('v1 P3 fallback must not run'); } };
  const pc = createPrewarm({
    manifestPromise: Promise.resolve(JSON.stringify(manifest)),
    viewport: { width: 390, height: 844 }, platformName: 'web',
    measure, measureFn: (s, t, n, o) => measure.measure(s, t, n, o),
    advancesFn: (s, t, n, o) => measure.advances(s, t, n, o),
    kernel, v2Adapter: adapter, win: null,
  });
  await pc.start();
  await new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (pc.state.status === 'done' || pc.state.status === 'aborted' || pc.state.status === 'skipped') resolve();
      else if (Date.now() - start > 5000) reject(new Error('prewarm timeout'));
      else setTimeout(tick, 10);
    };
    tick();
  });
  assert.equal(pc.state.status, 'done');
  assert.equal(pc.state.layoutStatesWarmed, 1, '仅带模板的 state warmed');
  assert.equal(pc.state.v2.templateWarmed, 1);
  assert.equal(pc.state.v2.templateSkipped, 1);
  assert.equal(pc.state.v2.skippedReasons['no-template'], 1);
  assert.equal(pc.state.v2.templateEntries, 2);
  assert.equal(pc.state.v2.templateBytes, 2048);
  assert.equal(calls.layout, 0, 'warmTemplateState 存在时缺模板也不回退 layoutWarm');
  assert.equal(calls.warm.length, 1);
  const tp = pc.v2.buildTemplatePlan();
  assert.equal(tp[0].hasTemplate, true);
  assert.equal(tp[0].templateMarkCount, 3);
  assert.equal(tp[1].hasTemplate, false);
  assert.equal(tp[1].templateMarkCount, 0);
});

test('createV2MetricsRevisionController：rev 0→1 同步 registry/observer/fullRemeasure/pending replay', () => {
  let rev = 0;
  const listeners = new Set();
  const measure = {
    getMetricsRev() { return rev; },
    onMetricsRevChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    invalidateFontMetrics(reason) {
      rev += 1;
      const meta = { metricsRev: rev, fontMetricsRev: rev, reason };
      for (const cb of [...listeners]) cb(rev, meta);
      return meta;
    },
  };
  const viewport = { width: 390, height: 844 };
  const registry = createTextRegistry({ viewportBits: viewportBitsOf(viewport) });
  const entry = {
    fontKey: 'font-key', styleCompactKey: 'style-key', text: 'A', variant: '',
    viewportBits: viewportBitsOf(viewport), metricsRev: 0, metrics: { width: 10, ascent: 10, descent: 4 },
  };
  assert.equal(registry.preload([entry]).accepted, 1);
  const bumps = [];
  const replays = [];
  const controller = createV2MetricsRevisionController({
    measure, textRegistry: registry,
    treeObserver: { bumpMetricsRev(value) { bumps.push(value); } },
    replayPendingTemplateWarm: (nextRev, meta, reason) => replays.push({ nextRev, reason, metaRev: meta.metricsRev }),
  });
  assert.equal(controller.pendingFullRemeasure, false, '订阅本身不置 fullRemeasure（readyAtBoot 无需重测）');
  assert.equal(controller.consumeFullRemeasure(), false);
  assert.equal(controller.metricsRev, 0);
  const meta = measure.invalidateFontMetrics('fonts-ready');
  assert.equal(meta.metricsRev, 1);
  assert.equal(controller.pendingFullRemeasure, true);
  assert.equal(controller.metricsRev, 1);
  assert.equal(controller.lastReason, 'fonts-ready');
  assert.equal(controller.changes, 1);
  assert.equal(registry.stats().metricsRev, 1);
  assert.equal(registry.stats().preloadEntries, 0, 'setMetricsRev 清理旧 preload');
  const stale = registry.preload([entry]);
  assert.equal(stale.accepted, 0);
  assert.equal(stale.rejected, 1);
  assert.equal(registry.stats().preloadRejectedByReason['stale-metrics-rev'], 1, '旧 revision preload 拒绝');
  assert.deepEqual(bumps, [1]);
  assert.deepEqual(replays, [{ nextRev: 1, reason: 'fonts-ready', metaRev: 1 }]);
  assert.equal(controller.consumeFullRemeasure(), true);
  assert.equal(controller.pendingFullRemeasure, false);
  assert.equal(controller.consumeFullRemeasure(), false, 'fullRemeasure 一次性消费');
  measure.invalidateFontMetrics('fonts-loadingdone');
  assert.equal(controller.pendingFullRemeasure, true);
  assert.equal(controller.metricsRev, 2);
  assert.deepEqual(bumps, [1, 2]);
  assert.equal(replays.length, 2);
  controller.dispose();
  measure.invalidateFontMetrics('after-dispose');
  assert.equal(controller.changes, 2, 'dispose 后不再收到失效');
  assert.equal(registry.stats().metricsRev, 2);
});
