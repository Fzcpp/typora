import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createPrewarm, collectLiveSelfWarmSamples, PREWARM_SAMPLE_LIMITS } from '../src/page/prewarm.js';
import { createLoadingRevealGate } from '../src/page/boot.js';
import { styleCompactKeyOf } from '../src/layout/text-registry.js';

const FLAGS = [
  '__typoraDisablePrewarm', '__typoraPrewarmBudgetMs', '__typoraPrewarmChunkMs',
  '__typoraPrewarmMaxGlyphCells', '__typoraPrewarmMaxAtlasFill', '__typoraPrewarmWarmAdvances',
  '__typoraPrewarmProgress',
];

function restoreFlags(saved) {
  for (const k of FLAGS) { if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k]; }
}
function withCleanFlags(fn) {
  const saved = {};
  for (const k of FLAGS) { saved[k] = globalThis[k]; delete globalThis[k]; }
  try {
    const out = fn();
    if (out && typeof out.then === 'function') return out.finally(() => restoreFlags(saved));
    restoreFlags(saved);
    return out;
  } catch (e) { restoreFlags(saved); throw e; }
}

function textNode(text) {
  return { nodeType: 3, tag: '#text', tagName: '#text', text, textContent: text, nodeValue: text };
}
function el(tag, style, kids = []) {
  const kidsCopy = kids.map((k) => typeof k === 'string' ? textNode(k) : k);
  const node = {
    nodeType: 1, tagName: tag.toUpperCase(), tag: tag.toLowerCase(),
    style, _computed: style, _children: kidsCopy, children: kidsCopy, childNodes: kidsCopy, parentElement: null,
  };
  for (const k of kidsCopy) if (k.nodeType === 1) k.parentElement = node;
  return node;
}

function makeHooks(overrides = {}) {
  const calls = { measure: [], advances: [], glyphs: [], kick: 0, metricRecords: [] };
  const viewport = overrides.viewport || { width: 390, height: 844 };
  const options = {
    viewport,
    platformName: overrides.platformName || 'web',
    measure: {
      measure: (css, text) => ({ width: String(text).length * 10, ascent: 10, descent: 3 }),
      advances: (css, text) => Array.from(String(text)).map(() => 10),
      preloadRuns: () => ({ runWarmed: 1, runHits: 0 }),
      preloadGlyphAdvances: ({ text }) => ({ chars: Array.from(String(text || '')).length }),
      fontSignatureOf: () => ({ id: 1, key: 'font-sig-1', variant: 'normal', metricsRev: 0 }),
    },
    measureFn: (css, text) => { calls.measure.push([styleCompactKeyOf(css), text]); return { width: String(text).length * 10, ascent: 10, descent: 3 }; },
    advancesFn: (css, text) => { calls.advances.push(text); return Array.from(String(text)).map(() => 10); },
    scene: {
      warmGlyphs: (reqs) => { calls.glyphs.push(...reqs); return reqs.length; },
      atlasUsage: () => ({ page: 1024, usedHeight: 20, size: 10, overflow: 0 }),
    },
    kickPrograms: () => { calls.kick += 1; return { programs: [1, 2] }; },
    v2Adapter: { enabled: true, onTextMetric: (rec) => { calls.metricRecords.push(rec); } },
  };
  return { calls, options, viewport };
}

test('Live Self-Warm 只读收集真实 mock 树文本与样式：去空白/display:none/排除子树，不改 DOM 不派发事件', () => {
  withCleanFlags(() => {
    const childA = el('span', { display: 'block', fontSize: '14px', fontFamily: 'Arial' }, ['  标准模式  ']);
    const childB = el('span', { display: 'block', fontSize: '14px', fontFamily: 'Arial' }, ['  标准模式  ']);
    const childC = el('div', { display: 'none', fontSize: '14px' }, ['隐藏文案不应收集']);
    const childD = el('div', { display: 'block', fontSize: '18px', fontFamily: 'SimHei' }, ['奖励翻倍']);
    const curEl = el('div', { display: 'block', fontSize: '16px' }, ['品牌加载中']);
    const root = el('body', { display: 'block', fontSize: '16px' }, [
      el('div', {}, ['   ']),
      childA, childB, childC, childD,
    ]);
    const curWrap = el('div', { display: 'block', fontSize: '16px' }, [curEl]);
    root._children.push(curWrap); curWrap.parentElement = root;
    root._children[2].parentElement = root;
    const beforeJson = JSON.stringify(root, (k, v) => (k === 'parentElement' ? undefined : v));
    let eventDispatches = 0;
    root.dispatchEvent = () => { eventDispatches += 1; };

    const sampled = collectLiveSelfWarmSamples(root, { excludeNode: (n) => n === curEl, maxExtraItems: 0 });
    const afterJson = JSON.stringify(root, (k, v) => (k === 'parentElement' ? undefined : v));
    assert.equal(beforeJson, afterJson, '只读采样不得改写树结构/样式/文本');
    assert.equal(eventDispatches, 0);
    assert.equal(sampled.textPairCount, 2, '重复样式文本去重后剩「标准模式」与「奖励翻倍」两项');
    const texts = sampled.items.filter((i) => i.type === 'measure').map((i) => i.text);
    assert.ok(texts.includes('标准模式') && texts.includes('奖励翻倍'), '应收集到真实文本: ' + JSON.stringify(texts));
    assert.ok(!texts.some((t) => t.includes('隐藏') || t.includes('加载') || t.trim() === ''));
  });
});

test('Live Self-Warm 去重与 512 文本 / 256 数值样本硬顶（state 计数与 cap 上限一致）', async () => {
  await withCleanFlags(async () => {
    const kids = [];
    for (let i = 0; i < 620; i += 1) {
      const idx = i < 40 ? i % 8 : i;
      const st = { display: 'block', fontSize: (10 + (idx % 6)) + 'px', fontFamily: 'F' + (idx % 30), lineHeight: '14px', letterSpacing: ((idx % 17) * 0.1).toFixed(1) + 'px' };
      kids.push(el('div', st, ['唯一文本样本' + idx]));
    }
    const root = el('body', {}, kids);
    const collected = collectLiveSelfWarmSamples(root, {});
    assert.ok(collected.textPairCount <= PREWARM_SAMPLE_LIMITS.maxTextItems, '文本计划不超过 512');
    assert.ok(collected.numericCount <= PREWARM_SAMPLE_LIMITS.maxNumericItems, '额外数值样本不超过 256');
    assert.ok(collected.numericCount > 0 && collected.numericCount <= 256);

    const { options } = makeHooks();
    const controller = createPrewarm({ ...options, root, styleOf: (n) => n.style });
    globalThis.__typoraPrewarmBudgetMs = 5000;
    await controller.start();
    assert.equal(controller.state.status, 'done');
    assert.equal(controller.state.manifestSchema, undefined, '不再含 manifestSchema 字段');
    assert.equal(controller.state.manifestBytes, undefined);
    assert.ok(!('manifest' in controller), '控制器不再暴露 manifest getter');
    assert.equal(controller.state.textMeasured, controller.state.textEntries + controller.state.numericSamples);
    assert.ok(controller.state.textMeasured <= 768);
  });
});

test('Live Self-Warm measureFn 实际去重对计数核对（跟踪 styleCompactKey + text 不重复）', async () => {
  await withCleanFlags(async () => {
    const measuredAll = [];
    const kids = [];
    for (let i = 0; i < 700; i += 1) {
      const st = { display: 'block', fontSize: (10 + (i % 5)) + 'px', fontFamily: 'G' + (i % 40), lineHeight: '14px', letterSpacing: ((i % 23) * 0.1).toFixed(1) + 'px' };
      kids.push(el('span', st, ['文本' + (i < 100 ? i % 25 : i)]));
    }
    const root = el('body', {}, kids);
    const { options } = makeHooks();
    options.measureFn = (css, text) => { measuredAll.push(styleCompactKeyOf(css) + '|' + text); return { width: text.length * 10 }; };
    const controller = createPrewarm({ ...options, root, styleOf: (n) => n.style });
    globalThis.__typoraPrewarmBudgetMs = 5000;
    await controller.start();
    const uniq = new Set(measuredAll);
    assert.equal(uniq.size, measuredAll.length, '任何 (样式紧凑键, 文本) 对不得重复调用 measure');
    assert.ok(measuredAll.length > 0 && measuredAll.length <= 512 + 256);
    assert.equal(controller.state.textMeasured, measuredAll.length);
  });
});

test('Live Self-Warm 钩子签名：measureFn/advancesFn、glyph warm、kickPrograms 与 v2Adapter.onTextMetric（textRegistry.preload 上游）', async () => {
  await withCleanFlags(async () => {
    const root = el('body', { fontSize: '16px' }, [
      el('div', { fontSize: '18px', fontFamily: 'Arial', fontWeight: '700' }, ['标题文字']),
      el('div', { fontSize: '12px', fontFamily: 'Arial' }, ['12:30 计时']),
    ]);
    const { options, calls } = makeHooks();
    const controller = createPrewarm({ ...options, root, styleOf: (n) => n.style });
    await controller.start();
    assert.equal(controller.state.status, 'done');
    assert.ok(controller.state.textMeasured >= 2, 'textMeasured > 0');
    assert.ok(controller.state.advancesWarmed >= 2, '非空白文本 advances 已暖');
    assert.ok(controller.state.glyphCalls > 0 && calls.glyphs.length > 0, 'scene.warmGlyphs 被调用');
    for (const g of calls.glyphs) { assert.ok(g && g.style && typeof g.text === 'string' && g.text.length > 0); }
    assert.equal(calls.kick, 1, 'kickPrograms 调用一次');
    assert.ok(controller.state.glProgramsWarmed >= 1);
    assert.ok(calls.metricRecords.length >= 2, 'onTextMetric 推送度量记录供 textRegistry.preload');
    const r0 = calls.metricRecords[0];
    assert.ok(typeof r0.styleCompactKey === 'string' && r0.styleCompactKey.length > 0);
    assert.equal(r0.fontSigKey, 'font-sig-1');
    assert.ok(Array.isArray(r0.advances), 'onTextMetric 携带 advances');
    assert.ok(controller.state.atlasUsageAfter !== null);
  });
});

test('Live Self-Warm 预算耗尽安全收尾：status=done、budgetExceeded=true、completed<total 且不挂死', async () => {
  await withCleanFlags(async () => {
    const kids = [];
    for (let i = 0; i < 300; i += 1) kids.push(el('div', { fontSize: (10 + (i % 12)) + 'px', fontFamily: 'B' + i }, ['长文本样本' + i]));
    const root = el('body', {}, kids);
    const { options } = makeHooks();
    options.measureFn = (css, text) => {
      const t0 = performance.now();
      while (performance.now() - t0 < 3) { /* 模拟 3ms 慢度量 */ }
      return { width: text.length * 10 };
    };
    globalThis.__typoraPrewarmBudgetMs = 15;
    const controller = createPrewarm({ ...options, root, styleOf: (n) => n.style });
    await controller.start();
    assert.equal(controller.state.status, 'done');
    assert.equal(controller.state.budgetExceeded, true);
    assert.ok(controller.state.completed < controller.state.total, '预算耗尽时未完成全部计划项');
    assert.ok(Object.values(controller.state.skipReasons).includes('budget'));
  });
});

test('__typoraDisablePrewarm=true 完全关闭：零 measure/advances/glyph/kick 调用、status=disabled', async () => {
  await withCleanFlags(async () => {
    globalThis.__typoraDisablePrewarm = true;
    const root = el('body', { fontSize: '16px' }, [el('div', { fontSize: '14px' }, ['不应被预热'])]);
    let styleReads = 0;
    const { options, calls } = makeHooks();
    const controller = createPrewarm({
      ...options, root,
      styleOf: (n) => { styleReads += 1; return n.style; },
      measureFn: () => { throw new Error('disabled 不应调用 measureFn'); },
      advancesFn: () => { throw new Error('disabled 不应调用 advancesFn'); },
      kickPrograms: () => { throw new Error('disabled 不应调用 kickPrograms'); },
    });
    await controller.start();
    assert.equal(controller.state.status, 'disabled');
    assert.equal(controller.state.textMeasured, 0);
    assert.equal(calls.glyphs.length, 0);
    assert.equal(controller.state.glyphCalls, 0);
    assert.equal(calls.kick, 0);
    assert.equal(styleReads, 0, '关闭时连样式采集都不做');
  });
});

test('幕撤除顺序门禁：预热中途请求撤幕被挂起，预热完成并 release 后才真正撤幕', async () => {
  await withCleanFlags(async () => {
    const root = el('body', { fontSize: '16px' }, [el('div', { fontSize: '14px' }, ['首屏模式']), el('div', { fontSize: '12px' }, ['副标题'])]);
    const order = [];
    let removed = false;
    let removedAt = 0;
    let gate = null;
    let requestedEarly = false;
    const { options } = makeHooks();
    options.measureFn = (css, text) => {
      order.push(['measure', performance.now(), text]);
      if (!requestedEarly) {
        requestedEarly = true;
        assert.equal(gate.requestRemove(), false, '预热未完成时撤幕请求不得立即执行');
        assert.equal(gate.requestRemove(), false, '重复请求仍被挂起');
        assert.equal(removed, false);
      }
      return { width: text.length * 10 };
    };
    gate = createLoadingRevealGate(() => { removed = true; removedAt = performance.now(); order.push(['loading-removed', removedAt]); }, false);
    const controller = createPrewarm({ ...options, root, styleOf: (n) => n.style });
    try {
      await controller.start();
      assert.equal(controller.state.status, 'done');
      assert.equal(removed, false, '预热刚完成但未 release 时仍不得提前撤幕');
    } finally {
      gate.release();
    }
    assert.equal(removed, true, 'release 后补执行 pending 撤幕');
    assert.equal(controller.state.endedAt <= removedAt, true, '预热结束时间必须早于或等于撤幕时间');
    assert.equal(gate.released, true);
    assert.equal(order[order.length - 1][0], 'loading-removed', '最后一个事件是撤幕');
  });
});

test('createLoadingRevealGate：默认 release 后即时放行；未 pending 时 release 不多撤一次', () => {
  let count = 0;
  const gate = createLoadingRevealGate(() => { count += 1; }, false);
  gate.release();
  assert.equal(count, 0);
  assert.equal(gate.requestRemove(), true);
  assert.equal(count, 1);
  gate.release();
  assert.equal(count, 1);
});

test('字形图集守卫：atlas usedHeight 超水位线或 size 超 __typoraPrewarmMaxGlyphCells 时停止 P2 暖字形', async () => {
  await withCleanFlags(async () => {
    const root = el('body', { fontSize: '16px' }, [el('div', { fontSize: '14px' }, ['一二三四五'])]);
    const { options, calls } = makeHooks();
    options.scene.atlasUsage = () => ({ page: 1024, usedHeight: 900, size: 50, overflow: 0 });
    const c1 = createPrewarm({ ...options, root, styleOf: (n) => n.style });
    await c1.start();
    assert.equal(c1.state.status, 'done');
    assert.equal(c1.state.atlasFillStopped, true);
    assert.equal(c1.state.glyphCalls, 0);
    assert.equal(c1.state.skipReasons.P2, 'atlas-fill');
    assert.equal(calls.glyphs.length, 0);

    globalThis.__typoraPrewarmMaxGlyphCells = 300;
    const h2 = makeHooks();
    h2.options.scene.atlasUsage = () => ({ page: 1024, usedHeight: 10, size: 350, overflow: 0 });
    const c2 = createPrewarm({ ...h2.options, root, styleOf: (n) => n.style });
    await c2.start();
    assert.equal(c2.state.atlasFillStopped, true);
    assert.equal(c2.state.glyphCalls, 0);
  });
});

test('生命周期与代次守卫：cancelBeforeStart 零执行、运行中 bootToken 失效与 dispose 安全中止且不挂起', async () => {
  await withCleanFlags(async () => {
    const root = el('body', { fontSize: '16px' }, Array.from({ length: 40 }, (_, i) => el('div', { fontSize: '13px', fontFamily: 'F' + i }, ['行' + i])));
    const h1 = makeHooks();
    const c1 = createPrewarm({ ...h1.options, root, styleOf: (n) => n.style });
    c1.cancelBeforeStart('input');
    await c1.start();
    assert.equal(c1.state.status, 'aborted');
    assert.equal(h1.calls.measure.length, 0);

    const bootToken = { stopped: false };
    const h2 = makeHooks();
    const baseMeasure = h2.options.measureFn;
    let firstDone = false;
    h2.options.measureFn = (css, text) => { const r = baseMeasure(css, text); if (!firstDone) { firstDone = true; bootToken.stopped = true; } return r; };
    const c2 = createPrewarm({ ...h2.options, root, styleOf: (n) => n.style, bootToken });
    await c2.start();
    assert.equal(c2.state.status, 'aborted', 'bootToken.stopped 置位后中止剩余预热');
    assert.ok(c2.state.textMeasured < c2.state.total);

    const h3 = makeHooks();
    let controllerRef = null;
    let disposedCalled = false;
    h3.options.measureFn = (css, text) => { if (!disposedCalled) { disposedCalled = true; controllerRef.dispose('disposed'); } return { width: 10 }; };
    controllerRef = createPrewarm({ ...h3.options, root, styleOf: (n) => n.style });
    await controllerRef.start();
    assert.equal(controllerRef.state.status, 'aborted');
    assert.equal(controllerRef.state.textMeasured, 1, 'dispose 后不再跑后续 measure');
  });
});

test('默认预算 1200ms（web/wx 一致）、进度诊断与 fonts-not-ready 跳过', async () => {
  await withCleanFlags(async () => {
    const root = el('body', { fontSize: '16px' }, [el('div', { fontSize: '14px' }, ['文本'])]);
    const statuses = [];
    globalThis.__typoraPrewarmProgress = (st) => statuses.push(st.status);
    const hWeb = makeHooks();
    const cWeb = createPrewarm({ ...hWeb.options, root, styleOf: (n) => n.style });
    await cWeb.start();
    assert.equal(cWeb.state.budgetMs, 1200);
    assert.equal(cWeb.state.budgetTier, 'web');
    assert.ok(statuses.includes('running') && statuses.includes('done'));

    globalThis.__typoraPrewarmProgress = null;
    const hWx = makeHooks({ platformName: 'wx' });
    const cWx = createPrewarm({ ...hWx.options, root, styleOf: (n) => n.style });
    await cWx.start();
    assert.equal(cWx.state.budgetMs, 1200);
    assert.equal(cWx.state.budgetTier, 'wx');

    const hFonts = makeHooks();
    const cFonts = createPrewarm({ ...hFonts.options, root, styleOf: (n) => n.style, fontsReady: () => false });
    await cFonts.start();
    assert.equal(cFonts.state.status, 'skipped');
    assert.equal(cFonts.state.skipReasons.P1, 'fonts-not-ready');
    assert.equal(cFonts.state.textMeasured, 0);
  });
});

test('源码契约：prewarm/boot 无 manifest 预热残留，且预热完成在幕撤除定时器设置之前', () => {
  const pwSrc = readFileSync(new URL('../src/page/prewarm.js', import.meta.url), 'utf8');
  const bootSrc = readFileSync(new URL('../src/page/boot.js', import.meta.url), 'utf8');
  for (const token of ['warm-manifest', 'warmManifestUrl', 'prefetchWarmManifest', 'manifestUrl', 'buildSyntheticLayoutTree']) {
    assert.equal(pwSrc.includes(token), false, 'prewarm.js 不得含 ' + token);
  }
  for (const token of ['warm-manifest', 'warmManifestUrl', 'prefetchWarmManifest', 'createV2TemplateWarmController', 'applyTemplateVariantOverrides']) {
    assert.equal(bootSrc.includes(token), false, 'boot.js 不得含 ' + token);
  }
  const warmCallIdx = bootSrc.indexOf('await runLiveSelfWarmInCurtain();');
  const timerIdx = bootSrc.indexOf('LOADING_MIN_MS - elapsed');
  assert.ok(warmCallIdx > 0 && timerIdx > warmCallIdx, '必须先 await 幕内预热完成，再设置 loading 幕移除定时器');
});
