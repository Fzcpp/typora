#!/usr/bin/env node
/**
 * 动态布局/失效对拍：同一份夹具在 Chrome 原版与 Typora 适配页中执行相同的
 * DOM 变更序列，逐步比较截图、区域像素、盒与可选状态。
 *
 * 只添加测试，不修复引擎。失败时留下 out/dynamic-check/ 下的截图和 JSON。
 */
import { parseDynamicArgs, runDynamicSuite, pageHelpers } from './lib/dynamic-harness.mjs';

const { only, verbose } = parseDynamicArgs();
const { setText, setClass, toggleClass, setAttr, setStyle } = pageHelpers;

const docEval = (page, fn, arg) => page.evaluate(fn, arg);

const scenarios = [
  {
    id: 'text-same-width',
    regions: ['#same-width'],
    rects: ['#same-width'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableTextContentFastPath', '__typoraDisableTextOnlySceneRefresh'] }
    ],
    async before({ page }) {
      await page.evaluate(() => { globalThis.__typoraTextUpdateProbe = {}; });
    },
    steps: [
      { name: 'same-width-glyph-swap', run: async ({ page }) => { await setText(page, '#same-width', '8888'); } },
      { name: 'same-width-color-swap', run: async ({ page }) => { await setStyle(page, '#same-width', 'color', '#fbbf24'); } }
    ],
    async verify({ page }) {
      const probe = await page.evaluate(() => globalThis.__typoraTextUpdateProbe || {});
      return (probe.fastUpdates || 0) > 0 ? [] : ['文本同宽快路径没有命中: ' + JSON.stringify(probe)];
    },
  },
  {
    id: 'text-width-empty',
    regions: ['#width-change', '#empty-host'],
    rects: ['#width-change', '#empty-host'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableTextContentFastPath', '__typoraDisableTextReplaceNoInvalidate'] }
    ],
    steps: [
      { name: 'width-change', run: async ({ page }) => { await setText(page, '#width-change', '88888888'); } },
      { name: 'empty-fill', run: async ({ page }) => { await setText(page, '#empty-host', 'Filled'); } },
      { name: 'width-back', run: async ({ page }) => { await setText(page, '#width-change', '1'); } },
      { name: 'empty-back', run: async ({ page }) => { await setText(page, '#empty-host', ''); } }
    ],
  },
  {
    id: 'hidden-reveal',
    regions: ['#hidden-wrap', '#hidden-card'],
    rects: ['#hidden-wrap'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableHiddenSubtreePrune'] }
    ],
    steps: [
      { name: 'hide', run: async ({ page }) => { await setStyle(page, '#hidden-wrap', 'display', 'none'); } },
      { name: 'mutate-hidden', run: async ({ page }) => {
        await setText(page, '#hidden-card', 'Changed');
      } },
      { name: 'show', run: async ({ page }) => {
        await setStyle(page, '#hidden-wrap', 'display', 'block');
        await setText(page, '#hidden-card', 'Shown');
      } },
      { name: 'hide-again', run: async ({ page }) => { await setStyle(page, '#hidden-wrap', 'display', 'none'); } },
      { name: 'show-again', run: async ({ page }) => { await setStyle(page, '#hidden-wrap', 'display', 'block'); } }
    ],
  },
  // Stage X：v1 门控删除后恒走 v2 observer delta（原 localRoot 局部布局仅 v1 路径），
  // HUD 定时器文本变更断言改为 v2 delta 命中；像素/盒对拍保持不变。
  {
    id: 'local-scope-hud',
    regions: ['#hud', '#hud-timer'],
    rects: ['#hud', '#hud-timer'],
    maxRegionRatio: 0.06,
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableLocalScopedLayout'] }
    ],
    async before({ page }) {
      await page.evaluate(() => { globalThis.__typoraLayoutTrace = []; });
    },
    steps: [
      { name: 'timer-widen', run: async ({ page }) => { await setText(page, '#hud-timer', '10:00'); } },
      { name: 'timer-change', run: async ({ page }) => { await setText(page, '#hud-timer', '9:41'); } }
    ],
    async verify({ page }) {
      const trace = await page.evaluate(() => Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : []);
      return trace.some((entry) => entry && entry.delta === true) ? [] : ['无门控恒 v2：HUD 定时器文本变更未走 v2 observer delta: ' + JSON.stringify(trace)];
    },
  },
  {
    id: 'local-scope-fallback',
    regions: ['#hud-bad', '#hud-bad-timer'],
    rects: ['#hud-bad', '#hud-bad-timer'],
    maxRegionRatio: 0.06,
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableLocalScopedLayout'] }
    ],
    async before({ page }) {
      await page.evaluate(() => { globalThis.__typoraLayoutTrace = []; });
    },
    steps: [
      { name: 'bad-timer-widen', run: async ({ page }) => { await setText(page, '#hud-bad-timer', '10:00'); } },
      { name: 'bad-timer-change', run: async ({ page }) => { await setText(page, '#hud-bad-timer', '9:41'); } }
    ],
    async verify({ page }) {
      const trace = await page.evaluate(() => Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : []);
      if (!trace.length) return ['回退 HUD 没有产生 layout trace'];
      return trace.some((entry) => entry && entry.local === true) ? ['回退 HUD 不应命中局部布局: ' + JSON.stringify(trace)] : [];
    },
  },
  {
    id: 'class-attr-selector',
    regions: ['#class-target', '#attr-target'],
    rects: ['#class-target', '#attr-target'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableLayoutPropClassification'] }
    ],
    steps: [
      { name: 'class-on', run: async ({ page }) => { await toggleClass(page, '#class-target', 'on', true); } },
      { name: 'class-hot', run: async ({ page }) => { await toggleClass(page, '#class-target', 'hot', true); } },
      { name: 'attr-state', run: async ({ page }) => { await setAttr(page, '#attr-host', 'data-state', 'on'); } },
      { name: 'class-off', run: async ({ page }) => { await setClass(page, '#class-target', 'class-target'); } },
      { name: 'attr-off', run: async ({ page }) => { await setAttr(page, '#attr-host', 'data-state', 'off'); } }
    ],
  },
  {
    id: 'pseudo-content-dynamic',
    regions: ['#pseudo-target'],
    rects: ['#pseudo-target'],
    steps: [
      { name: 'pseudo-on', run: async ({ page }) => { await toggleClass(page, '#pseudo-target', 'on', true); } },
      { name: 'pseudo-off', run: async ({ page }) => { await toggleClass(page, '#pseudo-target', 'on', false); } }
    ],
  },
  {
    id: 'structure-list',
    regions: ['#list'],
    rects: ['#list'],
    steps: [
      { name: 'append-hot', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const list = doc.querySelector('#list'); const li = doc.createElement('li');
          li.className = 'item hot'; li.textContent = 'HOT'; list.appendChild(li);
        });
      } },
      { name: 'remove-first', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const list = doc.querySelector('#list'); list.removeChild(list.children[0]);
        });
      } },
      { name: 'insert-first', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const list = doc.querySelector('#list'); const li = doc.createElement('li');
          li.className = 'item'; li.textContent = 'NEW'; list.insertBefore(li, list.children[0]);
        });
      } },
      { name: 'toggle-hot', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const list = doc.querySelector('#list'); const hot = list.querySelector('.hot');
          if (hot) hot.classList.remove('hot');
        });
      } }
    ],
  },
  {
    id: 'query-cache',
    regions: ['#query-target-1', '#query-target-2', '#query-list'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableSimpleSelectorCache'] }
    ],
    async before({ page }) {
      await page.evaluate(() => { globalThis.__typoraQueryProbe = {}; });
    },
    steps: [
      { name: 'seed-queries', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.querySelector('#query-target-1');
          doc.querySelectorAll('.q-hot');
        });
      } },
      { name: 'id-change', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const el = doc.querySelector('#query-target-1'); el.id = 'query-target-2';
          for (const node of doc.querySelectorAll('#query-target-2')) node.classList.add('query-found');
          if (doc.querySelector('#query-target-1')) throw new Error('旧 id 查询不应命中');
        });
      } },
      { name: 'append-hot-query', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const list = doc.querySelector('#query-list'); const s = doc.createElement('span');
          s.className = 'q-hot'; s.textContent = 'q2'; list.appendChild(s);
          for (const node of doc.querySelectorAll('.q-hot')) node.classList.add('query-found');
        });
      } },
      { name: 'class-remove-query', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const list = doc.querySelector('#query-list'); const first = list.querySelector('.q-hot');
          if (first) first.classList.remove('q-hot');
          const count = doc.querySelectorAll('.q-hot').length;
          list.setAttribute('data-last-count', String(count));
        });
      } }
    ],
    async verify({ page }) {
      const out = await page.evaluate(() => {
        const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
        const probe = globalThis.__typoraQueryProbe || {};
        const list = doc.querySelector('#query-list');
        return { hits: probe.cacheHits || 0, misses: probe.cacheMisses || 0, count: list.getAttribute('data-last-count'), text: list.textContent };
      });
      const errors = [];
      if (!(out.hits > 0)) errors.push('简单选择器缓存没有命中: ' + JSON.stringify(out));
      if (out.count !== '1') errors.push('移除类后 querySelectorAll 数不对: ' + JSON.stringify(out));
      return errors;
    },
  },
  {
    id: 'style-vars-background',
    regions: ['#bg-target', '#var-child', '#class-target'],
    rects: ['#bg-target', '#var-child', '#class-target'],
    steps: [
      { name: 'bg-class', run: async ({ page }) => { await toggleClass(page, '#bg-target', 'alt', true); } },
      { name: 'var-inherit', run: async ({ page }) => { await setStyle(page, '#var-host', '--accent', '#22c55e'); } },
      { name: 'inline-shadow', run: async ({ page }) => { await setStyle(page, '#class-target', 'box-shadow', '0 0 16px #f43f5e'); } },
      { name: 'bg-class-back', run: async ({ page }) => { await toggleClass(page, '#bg-target', 'alt', false); } }
    ],
  },
  {
    id: 'remove-reattach-source',
    regions: ['#reattach-box'],
    rects: ['#reattach-box'],
    steps: [
      { name: 'remove', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const el = doc.querySelector('#reattach-box'); globalThis.__dynDetached = el; doc.querySelector('.stage').removeChild(el);
        });
      } },
      { name: 'mutate-detached', run: async ({ page }) => {
        await page.evaluate(() => {
          const el = globalThis.__dynDetached; el.textContent = 'Detached'; el.style.setProperty('background', '#7c3aed');
        });
      } },
      { name: 'reattach', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.querySelector('.stage').appendChild(globalThis.__dynDetached);
        });
      } }
    ],
  },
  {
    id: 'id-property-selector-style',
    regions: ['#query-target-2'],
    rects: ['#query-target-2'],
    steps: [
      { name: 'id-to-2', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.querySelector('#query-target-1').id = 'query-target-2';
        });
      } },
      { name: 'id-back-1', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.querySelector('#query-target-2').id = 'query-target-1';
        });
      } }
    ],
  },
  {
    id: 'resize-reflow',
    regions: ['#hud', '#hud-clock', '#same-width', '#list'],
    rects: ['#hud', '#hud-clock', '#same-width', '#list'],
    settleMs: 300,
    steps: [
      { name: 'shrink', run: async ({ page }) => { await page.setViewportSize({ width: 640, height: 480 }); } },
      { name: 'restore', run: async ({ page }) => { await page.setViewportSize({ width: 800, height: 600 }); } }
    ],
  },
  {
    id: 'prune-nested-hide-mutate-show',
    fixture: 'dynamic-prune',
    regions: ['#prune-main', '#prune-outer', '#prune-inner', '#prune-abs', '#prune-side', '#side-hidden', '#side-inner'],
    rects: ['#prune-main', '#prune-outer', '#prune-inner', '#prune-abs', '#side-hidden', '#side-inner'],
    maxRegionRatio: 0.06,
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableHiddenSubtreePrune'] }
    ],
    steps: [
      { name: 'hide-inner', run: async ({ page }) => { await toggleClass(page, '#prune-inner', 'is-hidden', true); } },
      { name: 'mutate-hidden-inner', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const inner = doc.querySelector('#prune-inner');
          doc.querySelector('#prune-leaf-1').textContent = 'HIDDEN EDIT';
          const extra = doc.createElement('div');
          extra.id = 'prune-leaf-3'; extra.className = 'row leaf added'; extra.textContent = 'NEW LEAF';
          inner.appendChild(extra);
          inner.removeChild(doc.querySelector('#prune-leaf-2'));
        });
      } },
      { name: 'hide-outer', run: async ({ page }) => { await toggleClass(page, '#prune-outer', 'is-hidden', true); } },
      { name: 'mutate-hidden-outer', run: async ({ page }) => {
        await toggleClass(page, '#prune-inner', 'is-hidden', false);
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.querySelector('#prune-outer-label').textContent = 'OUTER EDIT';
        });
      } },
      { name: 'show-outer', run: async ({ page }) => { await toggleClass(page, '#prune-outer', 'is-hidden', false); } },
      { name: 'hide-side', run: async ({ page }) => { await toggleClass(page, '#side-hidden', 'is-hidden', true); } },
      { name: 'mutate-side-hidden', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.querySelector('#side-leaf').textContent = 'SIDE EDIT';
          const extra = doc.createElement('div');
          extra.className = 'row leaf added'; extra.textContent = 'SIDE NEW';
          doc.querySelector('#side-inner').appendChild(extra);
        });
      } },
      { name: 'show-side', run: async ({ page }) => { await toggleClass(page, '#side-hidden', 'is-hidden', false); } },
      { name: 'hide-all-again', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          for (const selector of ['#prune-outer', '#side-hidden']) doc.querySelector(selector).classList.add('is-hidden');
        });
      } },
      { name: 'show-all-again', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          for (const selector of ['#prune-outer', '#side-hidden']) doc.querySelector(selector).classList.remove('is-hidden');
        });
      } }
    ],
  },
  {
    id: 'prune-detach-reattach-while-hidden',
    fixture: 'dynamic-prune',
    regions: ['#prune-main', '#prune-outer', '#prune-inner'],
    rects: ['#prune-main', '#prune-outer', '#prune-inner'],
    maxRegionRatio: 0.06,
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableHiddenSubtreePrune'] }
    ],
    steps: [
      { name: 'hide-outer', run: async ({ page }) => { await toggleClass(page, '#prune-outer', 'is-hidden', true); } },
      { name: 'detach-inner', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          const outer = doc.querySelector('#prune-outer'); const inner = doc.querySelector('#prune-inner');
          globalThis.__pruneDetached = inner; outer.removeChild(inner);
          inner.querySelector('#prune-leaf-1').textContent = 'DETACHED EDIT';
          const extra = doc.createElement('div');
          extra.className = 'row leaf added'; extra.textContent = 'DETACHED NEW';
          inner.appendChild(extra);
        });
      } },
      { name: 'reattach-inner', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.querySelector('#prune-outer').appendChild(globalThis.__pruneDetached);
        });
      } },
      { name: 'show-outer', run: async ({ page }) => { await toggleClass(page, '#prune-outer', 'is-hidden', false); } }
    ],
  },
  {
    id: 'prune-hidden-glyph-skip',
    fixture: 'dynamic-prune',
    regions: ['#prune-glyph-wrap'],
    maxRegionRatio: 0.12,
    steps: [
      { name: 'hide-glyph', run: async ({ page }) => { await setStyle(page, '#prune-glyph-wrap', 'display', 'none'); } },
      { name: 'hidden-glyph-change', run: async ({ page, adapted }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          globalThis.__typoraGlyphUploadProbe = {};
          globalThis.__typoraGlyphBatchProbe = {};
          doc.querySelector('#prune-glyph').textContent = 'ZZZ 9999';
        });
        await page.waitForTimeout(260);
        if (adapted) {
          const upload = await page.evaluate(() => globalThis.__typoraGlyphUploadProbe || {});
          if ((upload.full || 0) > 0 || (upload.region || 0) > 0) throw new Error('隐藏文本仍触发了字形上传: ' + JSON.stringify(upload));
        }
      } },
      { name: 'show-glyph', run: async ({ page }) => { await setStyle(page, '#prune-glyph-wrap', 'display', 'block'); } }
    ],
    async verify({ page }) {
      const upload = await page.evaluate(() => globalThis.__typoraGlyphUploadProbe || {});
      return (upload.region || 0) > 0 || (upload.full || 0) > 0 ? [] : ['显示后没有为隐藏期间改写的字形上传: ' + JSON.stringify(upload)];
    },
  },
  {
    id: 'paint-source-list-fast-path',
    fixture: 'dynamic-layout',
    regions: ['#same-width', '#class-target', '#bg-target'],
    rects: ['#same-width', '#class-target', '#bg-target'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisablePaintSourceList', '__typoraDisableBackgroundSourceScan', '__typoraDisableTrackedDirtyClear'] }
    ],
    steps: [
      { name: 'paint-batch', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          globalThis.__typoraPaintSourceProbe = {};
          globalThis.__typoraBackgroundScanProbe = {};
          globalThis.__typoraDirtyClearProbe = {};
          doc.querySelector('#same-width').style.color = '#fbbf24';
          doc.querySelector('#class-target').style.backgroundColor = '#22c55e';
          doc.querySelector('#bg-target').style.backgroundColor = '#f43f5e';
        });
      } }
    ],
    async verify({ page }) {
      const out = await page.evaluate(() => ({
        paint: globalThis.__typoraPaintSourceProbe || {},
        background: globalThis.__typoraBackgroundScanProbe || {},
        dirty: globalThis.__typoraDirtyClearProbe || {}
      }));
      const errors = [];
      if (!(out.paint.trackedFrames > 0)) errors.push('绘制源集合没有命中: ' + JSON.stringify(out.paint));
      if ((out.paint.scanFrames || 0) > 0) errors.push('纯绘制帧仍回退整树扫描: ' + JSON.stringify(out.paint));
      if (!(out.background.sourceFrames > 0)) errors.push('背景扫描没有走源集合: ' + JSON.stringify(out.background));
      if ((out.background.rootFullFrames || 0) > 0) errors.push('背景扫描不应整树重扫: ' + JSON.stringify(out.background));
      if (!(out.dirty.trackedFrames > 0)) errors.push('清脏没有走源集合: ' + JSON.stringify(out.dirty));
      if ((out.dirty.fullFrames || 0) > 0) errors.push('清脏不应回退整树: ' + JSON.stringify(out.dirty));
      return errors;
    },
  },
  {
    id: 'layout-source-plan-fast-path',
    fixture: 'dynamic-layout',
    regions: ['#width-change'],
    rects: ['#width-change'],
    arms: [
      { name: 'fast' },
      { name: 'legacy', flags: ['__typoraDisableSourceLayoutPlan', '__typoraDisableLayoutSourceClear'] }
    ],
    steps: [
      { name: 'layout-batch', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          globalThis.__typoraLayoutPlanProbe = {};
          globalThis.__typoraLayoutClearProbe = {};
          doc.querySelector('#width-change').style.width = '180px';
        });
      } }
    ],
    async verify({ page }) {
      const out = await page.evaluate(() => ({
        plan: globalThis.__typoraLayoutPlanProbe || {},
        clear: globalThis.__typoraLayoutClearProbe || {}
      }));
      const errors = [];
      if (!(out.plan.sourcePlans > 0)) errors.push('layoutPlan 没有走源集合: ' + JSON.stringify(out.plan));
      if ((out.plan.scanPlans || 0) > 0) errors.push('layoutPlan 回退了整树 DFS: ' + JSON.stringify(out.plan));
      if (!(out.clear.sourceCalls > 0)) errors.push('布局后清源没有走源列表: ' + JSON.stringify(out.clear));
      if ((out.clear.fullCalls || 0) > 0) errors.push('布局后清源回退了整树递归: ' + JSON.stringify(out.clear));
      return errors;
    },
  },
];

const failed = await runDynamicSuite({ toolName: 'dynamic-layout', fixture: 'dynamic-layout', scenarios, only, verbose });
process.exit(failed ? 1 : 0);
