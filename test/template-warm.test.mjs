import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createV2TemplateWarmController, createV2MetricsRevisionController, applyTemplateVariantOverrides } from '../src/page/boot.js';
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

function makeVariantState() {
  const template = makeTemplate();
  const inner = template.root.content[1].node;
  return {
    id: 'deck', viewport: [390, 844], templateId: 2, stateIndex: 1, template, hasTemplate: true, markCount: 3,
    templateVariants: {
      version: 1,
      classes: [
        {
          id: 'inner', rootIndex: 1, marks: [0], base: inner,
          variants: [{ overrides: { 0: 'ZZ' } }, { overrides: { 0: 'AB' } }],
        },
      ],
    },
  };
}

test('A0 变体：applyTemplateVariantOverrides 仅替换非空白文本槽且不修改原树', () => {
  const tpl = makeTemplate().root;
  const out = applyTemplateVariantOverrides(tpl, 1, { 0: 'ZZ' });
  assert.notEqual(out, tpl);
  assert.equal(out.content[1].node.content[0].text, 'ZZ');
  assert.equal(out.content[1].node.content[1].node.content[0].text, 'hide');
  assert.equal(out.content[2].node.content[0].text, 'CD');
  assert.equal(tpl.content[1].node.content[0].text, 'AB', '原模板不得被修改');
  const withWs = JSON.parse(JSON.stringify(tpl));
  withWs.content.unshift({ kind: 'text', text: '   ' });
  const out2 = applyTemplateVariantOverrides(withWs, 1, { 0: 'YX' });
  assert.equal(out2.content[2].node.content[0].text, 'YX');
  assert.equal(out2.content[0].text, '   ', '空白文本不占槽位且保留');
});

test('A0 变体展开：全根上下文、新 templateId 命名空间、预算截止与关闭回基线', () => {
  const state = makeVariantState();
  const { controller, calls } = baseControllerOptions();
  const res = controller.warmTemplateState(state, [], stylesFor);
  assert.equal(res.ok, true);
  assert.equal(res.variantsTotal, 2);
  assert.equal(res.variantsWarmed, 2);
  assert.equal(res.variantsSkipped, 0);
  assert.equal(calls.warm.length, 3);
  assert.equal(calls.reset.length, 3);
  assert.equal(calls.layout, 0);
  assert.equal(calls.layoutDelta, 0);
  const baseReq = calls.warm[0];
  const v0 = calls.warm[1];
  const v1 = calls.warm[2];
  assert.equal(baseReq.treeKey, 'warm:1:deck:2');
  assert.equal(v0.treeKey, 'warm:1:deck:2:variant:0:0');
  assert.equal(v1.treeKey, 'warm:1:deck:2:variant:0:1');
  assert.deepEqual(baseReq.templateMarks.map((m) => m.templateId), [65, 66, 67], '基础静态模板 ID 不变');
  assert.deepEqual(v0.templateMarks.map((m) => m.templateId), [8193]);
  assert.deepEqual(v1.templateMarks.map((m) => m.templateId), [8257]);
  assert.equal(v0.templateMarks[0].path, v0.entries[1].path);
  assert.equal(v0.entries.length, baseReq.entries.length, '变体沿用完整模板根上下文');
  assert.notEqual(v0.entries[1].path, undefined);

  const b = baseControllerOptions();
  const rBudget = b.controller.warmTemplateState({ ...state, budgetRemainingMs: 0 }, [], stylesFor);
  assert.equal(rBudget.ok, true);
  assert.equal(rBudget.variantsWarmed, 0);
  assert.equal(rBudget.variantsSkipped, 2);
  assert.equal(rBudget.variantsSkippedReason, 'budget');
  assert.equal(b.calls.warm.length, 1, '预算耗尽只剩基础 warm');

  const legacy = baseControllerOptions();
  const legacyState = { ...state };
  delete legacyState.templateVariants;
  const legacyRes = legacy.controller.warmTemplateState(legacyState, [], stylesFor);
  const off = baseControllerOptions({ options: { getHudTemplateVariantsDisabled: () => true } });
  const offRes = off.controller.warmTemplateState(state, [], stylesFor);
  assert.deepEqual(offRes, legacyRes, '关闭变体开关时结果回基线');
  assert.deepEqual(off.calls.warm, legacy.calls.warm, '关闭变体开关时 warm 请求逐字节回基线');

  const dis = baseControllerOptions({ options: { getTemplateDisabled: () => true } });
  const disRes = dis.controller.warmTemplateState(state, [], stylesFor);
  assert.equal(disRes.ok, false);
  assert.equal(disRes.skipped, 'disabled-template-cache');
  assert.equal(dis.calls.warm.length, 0, '禁用模板缓存时不写');
  assert.equal(dis.calls.reset.length, 0);
  assert.equal(dis.calls.layout, 0);
  assert.equal(dis.calls.layoutDelta, 0);
});

test('A0 变体开关：默认读取全局 __typoraDisableHudTemplateVariants，关闭时回基线', () => {
  const state = makeVariantState();
  const legacy = baseControllerOptions();
  const legacyState = { ...state };
  delete legacyState.templateVariants;
  const legacyRes = legacy.controller.warmTemplateState(legacyState, [], stylesFor);
  const prev = globalThis.__typoraDisableHudTemplateVariants;
  try {
    globalThis.__typoraDisableHudTemplateVariants = true;
    const off = baseControllerOptions();
    const offRes = off.controller.warmTemplateState(state, [], stylesFor);
    assert.deepEqual(offRes, legacyRes, '全局开关打开时结果回基线');
    assert.deepEqual(off.calls.warm, legacy.calls.warm, '全局开关打开时 warm 请求逐字节回基线');
    assert.equal(offRes.variantsWarmed, undefined);
    globalThis.__typoraDisableHudTemplateVariants = false;
    const on = baseControllerOptions();
    const onRes = on.controller.warmTemplateState(state, [], stylesFor);
    assert.equal(onRes.variantsTotal, 2);
    assert.equal(onRes.variantsWarmed, 2);
    assert.equal(on.calls.warm.length, 3);
  } finally {
    if (prev === undefined) delete globalThis.__typoraDisableHudTemplateVariants;
    else globalThis.__typoraDisableHudTemplateVariants = prev;
  }
});

test('A0+A1-78+完整303 clash-royale manifest：323 个 HUD 文本变体（A0 20 + battle-clock 303），旧字段保留且仅 battle 新增', () => {
  const raw = readFileSync(new URL('../tools/warm-manifests/clash-royale.json', import.meta.url), 'utf8');
  const manifest = JSON.parse(raw);
  assert.equal(manifest.schema, 'b17-warm-manifest-v1');
  assert.equal(manifest.states.length, 7);
  const battle = manifest.states.find((s) => s.id === 'battle');
  assert.equal(battle.snapshot.template.marks.length, 25);
  const tv = battle.snapshot.templateVariants;
  assert.equal(tv.version, 1);
  assert.deepEqual(tv.classes.map((c) => [c.id, c.variants.length]), [['elixir-row', 11], ['phase-label', 6], ['elixir-rate', 3], ['battle-clock', 303]]);
  const elixir = tv.classes[0];
  // 变体根必须取无伪元素/无 out-of-flow 后代子树：elixir-row 改指 .elixir-orb（idx37，s193），槽位仍 1=count
  assert.equal(elixir.rootIndex, 37);
  assert.equal(elixir.base.styleRef, 's193');
  assert.equal(elixir.marks.length, 1);
  assert.deepEqual(elixir.variants.map((v) => v.overrides['1']), ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  const phase = tv.classes[1];
  assert.equal(phase.rootIndex, 14);
  assert.equal(phase.base.styleRef, 's178');
  assert.deepEqual(phase.variants.map((v) => v.overrides['0']), ['准备', '常规时间', '双倍圣水', '加时赛', '三倍圣水', '对战结束']);
  const rate = tv.classes[2];
  assert.equal(rate.rootIndex, 17);
  assert.equal(rate.base.styleRef, 's181');
  assert.deepEqual(rate.variants.map((v) => v.overrides['0']), ['×1', '×2', '×3']);
  const clock = tv.classes[3];
  assert.equal(clock.id, 'battle-clock');
  assert.equal(clock.rootIndex, 13);
  assert.equal(clock.base.styleRef, 's177');
  assert.deepEqual(clock.marks, [0]);
  assert.equal(clock.variants.length, 303);
  assert.deepEqual(clock.variants[0].overrides, { 0: '准备', 1: '3:00', 2: '×1' });
  assert.deepEqual(clock.variants[1].overrides, { 0: '对战结束', 1: '0:00', 2: '×2' });
  const timerFmt = (s) => String(Math.floor(s / 60)) + ':' + String(s % 60).padStart(2, '0');
  const openRegular = clock.variants.slice(2, 78);
  assert.equal(openRegular.length, 76, 'A1-78 前 78 条保留：常规 3:00..1:45');
  assert.ok(openRegular.every((v) => v.overrides['0'] === '常规时间' && v.overrides['2'] === '×1'));
  const openTimers = [];
  for (let s = 180; s >= 105; s -= 1) openTimers.push(timerFmt(s));
  assert.deepEqual(openRegular.map((v) => v.overrides['1']), openTimers);
  const rest = clock.variants.slice(78);
  assert.equal(rest.length, 225);
  const restRegular = rest.slice(0, 44);
  assert.ok(restRegular.every((v) => v.overrides['0'] === '常规时间' && v.overrides['2'] === '×1'));
  const restRegularTimers = [];
  for (let s = 104; s >= 61; s -= 1) restRegularTimers.push(timerFmt(s));
  assert.deepEqual(restRegular.map((v) => v.overrides['1']), restRegularTimers, '常规 1:44..1:01 共 44 条');
  const double = rest.slice(44, 105);
  assert.equal(double.length, 61);
  assert.ok(double.every((v) => v.overrides['0'] === '双倍圣水' && v.overrides['2'] === '×2'));
  const doubleTimers = [];
  for (let s = 60; s >= 0; s -= 1) doubleTimers.push(timerFmt(s));
  assert.deepEqual(double.map((v) => v.overrides['1']), doubleTimers, '双倍圣水 1:00..0:00 共 61 条');
  const overtime = rest.slice(105, 165);
  assert.equal(overtime.length, 60);
  assert.ok(overtime.every((v) => v.overrides['0'] === '加时赛' && v.overrides['2'] === '×2'));
  const overtimeTimers = [];
  for (let s = 120; s >= 61; s -= 1) overtimeTimers.push(timerFmt(s));
  assert.deepEqual(overtime.map((v) => v.overrides['1']), overtimeTimers, '加时赛 2:00..1:01 共 60 条');
  const triple = rest.slice(165);
  assert.equal(triple.length, 60);
  assert.ok(triple.every((v) => v.overrides['0'] === '三倍圣水' && v.overrides['2'] === '×3'));
  const tripleTimers = [];
  for (let s = 60; s >= 1; s -= 1) tripleTimers.push(timerFmt(s));
  assert.deepEqual(triple.map((v) => v.overrides['1']), tripleTimers, '三倍圣水 1:00..0:01 共 60 条');
  assert.equal(new Set(clock.variants.map((v) => JSON.stringify(v.overrides))).size, 303);
  assert.equal(tv.classes.reduce((n, c) => n + c.variants.length, 0), 323);
  for (const st of manifest.states) if (st.id !== 'battle') assert.equal(st.snapshot.templateVariants, undefined);
});

test('A1 battle-clock：applyTemplateVariantOverrides 同变体替换 phase/timer/rate 三文本槽且不改原树', () => {
  const raw = readFileSync(new URL('../tools/warm-manifests/clash-royale.json', import.meta.url), 'utf8');
  const manifest = JSON.parse(raw);
  const battle = manifest.states.find((s) => s.id === 'battle');
  const root = battle.snapshot.template.root;
  const elementByPreorder = (node, target) => {
    let idx = 0;
    const walk = (n) => {
      if (!n || typeof n !== 'object') return null;
      if (n.kind === 'text') return null;
      if (n.kind === 'element' && n.node && Array.isArray(n.content) === false) return walk(n.node);
      const cur = idx;
      idx += 1;
      if (cur === target) return n;
      for (const part of n.content || []) {
        const found = walk(part);
        if (found) return found;
      }
      return null;
    };
    return walk(node);
  };
  const nonWsTexts = (node) => {
    const out = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (n.kind === 'text') {
        const text = String(n.text == null ? '' : n.text);
        if (text.trim() !== '') out.push(text);
        return;
      }
      if (n.kind === 'element' && n.node && Array.isArray(n.content) === false) { walk(n.node); return; }
      for (const part of n.content || []) walk(part);
    };
    walk(node);
    return out;
  };
  const baseClock = elementByPreorder(root, 13);
  assert.equal(baseClock.tag, 'div');
  assert.equal(baseClock.styleRef, 's177');
  assert.deepEqual(nonWsTexts(baseClock), ['准备', '3:00', '×1']);
  const changed = applyTemplateVariantOverrides(root, 13, { 0: '常规时间', 1: '1:45', 2: '×1' });
  assert.deepEqual(nonWsTexts(elementByPreorder(changed, 13)), ['常规时间', '1:45', '×1']);
  assert.deepEqual(nonWsTexts(baseClock), ['准备', '3:00', '×1'], '原模板不得被修改');
  const untargeted = elementByPreorder(changed, 36);
  assert.deepEqual(nonWsTexts(untargeted), nonWsTexts(elementByPreorder(root, 36)), '目标子树外不变');
});

test('A1 变体开关：真实 manifest 323 变体展开，关闭时结果与 warm 请求逐字节回基线，模板缓存禁用时不写不查', () => {
  const manifest = JSON.parse(readFileSync(new URL('../tools/warm-manifests/clash-royale.json', import.meta.url), 'utf8'));
  const battle = manifest.states.find((s) => s.id === 'battle');
  const measure = makeFakeMeasure();
  const stylesFor = (ref) => ({ raw: manifest.styles[ref] || {}, compact: {}, css: {}, glyph: {} });
  const state = {
    id: 'battle', viewport: battle.viewport, templateId: 5, stateIndex: 4,
    template: battle.snapshot.template, hasTemplate: true, markCount: 25,
    templateVariants: battle.snapshot.templateVariants,
  };
  const runCase = (options, stateArg, captureReq = false) => {
    const calls = { warmKeys: [], markIds: [], resets: 0, full: [] };
    const kernel = {
      kernelV2Available: true,
      warmTemplateFrame(req) {
        calls.warmKeys.push(req.treeKey);
        calls.markIds.push(req.templateMarks.map((m) => m.templateId));
        if (captureReq) calls.full.push(JSON.parse(JSON.stringify(req)));
        return { ok: true, status: 0, templateHits: 0, templateMisses: 0, templateEntries: 754, templateBytes: 5364923 };
      },
      resetWarmTree() { calls.resets += 1; return { ok: true, templateEntries: 754, templateBytes: 5364923 }; },
    };
    const controller = createV2TemplateWarmController({
      measure, kernel, viewport: { width: 390, height: 844 }, getRootFontSize: () => 16, platformName: 'web',
      isKernelV2Enabled: () => true, getFontsReady: () => true, getPrewarmDisabled: () => false,
      getTemplateDisabled: () => false, getTextBatchDisabled: () => true, ...options,
    });
    return { res: controller.warmTemplateState(stateArg, [], stylesFor), calls };
  };
  const on = runCase({ getHudTemplateVariantsDisabled: () => false }, state);
  assert.equal(on.res.ok, true);
  assert.equal(on.res.variantsTotal, 323);
  assert.equal(on.res.variantsWarmed, 323);
  assert.equal(on.res.variantsSkipped, 0);
  assert.equal(on.calls.warmKeys.length, 324, '1 基础 warm + 323 变体 warm');
  assert.equal(on.calls.resets, 324);
  assert.equal(on.calls.warmKeys[0], 'warm:1:battle:5');
  assert.equal(on.calls.warmKeys[323], 'warm:1:battle:5:variant:3:302');
  assert.deepEqual(on.calls.markIds[0].slice(0, 3), [257, 258, 259], '基础静态模板 ID 不变');
  assert.deepEqual(on.calls.markIds[323], [42881], 'battle-clock 末变体 ID 在 classIndex=3 命名空间');

  const prev = globalThis.__typoraDisableHudTemplateVariants;
  let off, legacy;
  try {
    globalThis.__typoraDisableHudTemplateVariants = true;
    off = runCase({}, state, true);
    const legacyState = { ...state };
    delete legacyState.templateVariants;
    legacy = runCase({}, legacyState, true);
  } finally {
    if (prev === undefined) delete globalThis.__typoraDisableHudTemplateVariants;
    else globalThis.__typoraDisableHudTemplateVariants = prev;
  }
  assert.deepEqual(off.res, legacy.res, '关闭变体开关时结果回基线');
  assert.equal(JSON.stringify(off.calls.full), JSON.stringify(legacy.calls.full), '关闭变体开关时 warm 请求逐字节回基线');
  assert.equal(off.calls.warmKeys.length, 1, '关闭变体开关只剩基础 warm');

  const dis = runCase({ getTemplateDisabled: () => true, getHudTemplateVariantsDisabled: () => false }, state);
  assert.equal(dis.res.ok, false);
  assert.equal(dis.res.skipped, 'disabled-template-cache');
  assert.equal(dis.calls.warmKeys.length, 0, '禁用模板缓存时不写');
  assert.equal(dis.calls.resets, 0, '禁用模板缓存时不 Reset');
});

test('P3 游标：createWarmTemplateCursor 分批推进且结果/请求与同步 warmTemplateState 一致', () => {
  const state = makeVariantState();
  const sync = baseControllerOptions();
  const syncRes = sync.controller.warmTemplateState(state, [], stylesFor);
  const cur = baseControllerOptions();
  const cursor = cur.controller.createWarmTemplateCursor(state, [], stylesFor);
  assert.equal(cursor.done, false);
  assert.equal(cursor.result, null);
  const s1 = cursor.step({ maxVariants: 1, maxMs: 10000 });
  assert.equal(s1.done, false);
  assert.equal(s1.processed, 1);
  assert.equal(cursor.done, false);
  assert.equal(cur.calls.warm.length, 2, '基础 warm + 第 1 个变体');
  assert.equal(cur.calls.reset.length, 2);
  const s2 = cursor.step({ maxVariants: 1, maxMs: 10000 });
  assert.equal(s2.done, true);
  assert.equal(cursor.done, true);
  assert.deepEqual(cursor.result, syncRes);
  assert.deepEqual(cur.calls.warm.map((r) => r.treeKey), sync.calls.warm.map((r) => r.treeKey));
  assert.deepEqual(cur.calls.warm.map((r) => r.templateMarks.map((m) => m.templateId)), sync.calls.warm.map((r) => r.templateMarks.map((m) => m.templateId)));
  const s3 = cursor.step({ maxVariants: 1 });
  assert.equal(s3.done, true);
  assert.equal(s3.processed, 0);
});

test('完整303 快路径：变体 entries 仅改目标文本槽、跨类不串扰（base 模板不变）', () => {
  const manifest = JSON.parse(readFileSync(new URL('../tools/warm-manifests/clash-royale.json', import.meta.url), 'utf8'));
  const battle = manifest.states.find((s) => s.id === 'battle');
  const tv = battle.snapshot.templateVariants;
  const trimmed = {
    version: 1,
    classes: [
      { ...tv.classes[0], variants: [tv.classes[0].variants[0]] },
      { ...tv.classes[1], variants: [tv.classes[1].variants[1]] },
      { ...tv.classes[2], variants: [tv.classes[2].variants[2]] },
      { ...tv.classes[3], variants: [tv.classes[3].variants[302]] },
    ],
  };
  const calls = [];
  const kernel = {
    kernelV2Available: true,
    warmTemplateFrame(req) {
      calls.push(req);
      return { ok: true, status: 0, templateHits: 0, templateMisses: 0, templateEntries: 1, templateBytes: 1 };
    },
    resetWarmTree() { return { ok: true, templateEntries: 1, templateBytes: 1 }; },
  };
  const controller = createV2TemplateWarmController({
    measure: makeFakeMeasure(), kernel, viewport: { width: 390, height: 844 }, getRootFontSize: () => 16, platformName: 'web',
    isKernelV2Enabled: () => true, getFontsReady: () => true, getPrewarmDisabled: () => false,
    getTemplateDisabled: () => false, getHudTemplateVariantsDisabled: () => false, getTextBatchDisabled: () => true,
  });
  const state = {
    id: 'battle', viewport: battle.viewport, templateId: 5, stateIndex: 4,
    template: battle.snapshot.template, hasTemplate: true, markCount: 25, templateVariants: trimmed,
  };
  const res = controller.warmTemplateState(state, [], (ref) => ({ raw: manifest.styles[ref] || {}, compact: {}, css: {}, glyph: {} }));
  assert.equal(res.ok, true);
  assert.equal(res.variantsWarmed, 4);
  assert.equal(calls.length, 5, 'base + 4 变体');
  const base = calls[0].entries;
  assert.equal(base[14].text, '准备');
  assert.equal(base[16].text, '3:00');
  assert.equal(base[17].text, '×1');
  assert.equal(base[39].text, '5');
  const checkOnly = (entries, expected) => {
    assert.equal(entries.length, base.length);
    for (let i = 0; i < base.length; i += 1) {
      if (Object.prototype.hasOwnProperty.call(expected, i)) {
        assert.equal(entries[i].text, expected[i], 'idx ' + i + ' 文本');
      } else {
        assert.equal(JSON.stringify(entries[i]), JSON.stringify(base[i]), 'idx ' + i + ' 不应变化');
      }
    }
  };
  checkOnly(calls[1].entries, { 39: '0' });
  checkOnly(calls[2].entries, { 14: '常规时间' });
  checkOnly(calls[3].entries, { 17: '×3' });
  checkOnly(calls[4].entries, { 14: '三倍圣水', 16: '0:01', 17: '×3' });
});
