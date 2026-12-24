const GR_ROOT_BASE_CSS = 'position: fixed; top: 20px; max-width: 420px; box-sizing: border-box; padding-top: 12px; padding-right: 12px; padding-bottom: 12px; padding-left: 12px; background-color: #162033; z-index: 99999;';
const GR_GRID_CSS = 'display: grid; grid-template-columns: repeat(auto-fill, minmax(110px, 1fr)); row-gap: 10px; column-gap: 10px; width: 100%; box-sizing: border-box;';
const GR_CARD_CSS = 'display: flex; align-items: center; justify-content: center; aspect-ratio: 1; box-sizing: border-box; margin-top: 0px; margin-right: 0px; margin-bottom: 0px; margin-left: 0px; overflow: hidden; background-color: #2d4a7a; border-radius: 8px;';
const GR_LABEL_CSS = 'font-size: 13px; line-height: 16px; color: #ffffff; text-align: center; pointer-events: none;';
const GR_REQUESTED_WIDTHS = [100, 72, 88, 100];

function grRootCssForPct(pct) {
  const leftPct = +(((100 - pct) / 2).toFixed(4));
  return GR_ROOT_BASE_CSS + ' left: ' + leftPct + '%; width: ' + pct + '%;';
}

function inlineTransformVariant(selector, transformValue, options = {}) {
  const minShiftPx = Number(options.minShiftPx) || 8;
  const maxEls = Math.max(1, Math.min(60, Number(options.maxEls) || 24));
  const stateKey = options.stateKey || '__pilotInlineTransformState';
  return {
    apply: async (page) => {
      await page.evaluate(({ selector, transformValue, stateKey, maxEls }) => {
        const t = globalThis.__typora;
        const doc = (t && t.dom && t.dom.document) ? t.dom.document : document;
        const els = Array.from(doc.querySelectorAll(selector)).slice(0, maxEls);
        const rectOf = (el) => {
          const r = el.getBoundingClientRect();
          return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) };
        };
        const before = els.map(rectOf);
        for (const el of els) {
          try { el.style.setProperty('transition', 'none'); } catch (e) {}
          try { el.style.setProperty('transform', transformValue); } catch (e) { try { el.style.transform = transformValue; } catch (e2) {} }
        }
        globalThis[stateKey] = { selector, transformValue, before, afterApply: els.map(rectOf), matched: els.length };
      }, { selector, transformValue, stateKey, maxEls });
    },
    verify: async (page) => page.evaluate(({ stateKey, minShiftPx, maxEls }) => {
      const st = globalThis[stateKey];
      if (!st) return { engaged: false, readback: { reason: 'not-applied' } };
      const t = globalThis.__typora;
      const doc = (t && t.dom && t.dom.document) ? t.dom.document : document;
      const els = Array.from(doc.querySelectorAll(st.selector)).slice(0, maxEls);
      const after = els.map((el) => {
        const r = el.getBoundingClientRect();
        return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) };
      });
      let maxShiftPx = 0;
      let maxYShiftPx = 0;
      let maxBoxDelta = 0;
      const n = Math.min(st.before.length, after.length);
      for (let i = 0; i < n; i++) {
        const dx = Math.abs(after[i].x - st.before[i].x);
        const dy = Math.abs(after[i].y - st.before[i].y);
        maxShiftPx = Math.max(maxShiftPx, dx, dy);
        maxYShiftPx = Math.max(maxYShiftPx, dy);
        maxBoxDelta = Math.max(maxBoxDelta, dx, dy, Math.abs(after[i].w - st.before[i].w), Math.abs(after[i].h - st.before[i].h));
      }
      const computedTransform = [];
      for (const el of els.slice(0, 3)) {
        let tr = '';
        try {
          const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
          tr = cs ? String(cs.transform || (cs.getPropertyValue ? cs.getPropertyValue('transform') : '') || '') : '';
        } catch (e) { tr = ''; }
        if (!tr) { try { tr = String((el.style && el.style.transform) || ''); } catch (e) { tr = ''; } }
        computedTransform.push(tr);
      }
      const engaged = n > 0 && maxYShiftPx >= minShiftPx;
      return {
        engaged,
        readback: {
          selector: st.selector,
          transformValue: st.transformValue,
          matched: st.matched,
          compared: n,
          maxShiftPx: +maxShiftPx.toFixed(2),
          maxYShiftPx: +maxYShiftPx.toFixed(2),
          maxBoxDelta: +maxBoxDelta.toFixed(2),
          minShiftPx,
          computedTransform,
          before: st.before,
          after
        }
      };
    }, { stateKey, minShiftPx, maxEls }).catch(() => ({ engaged: false, readback: { reason: 'verify-error' } }))
  };
}

export default {
  id: 'grid-autofill-resize',
  title: 'Grid repeat(auto-fill, minmax(110px, 1fr)) + aspect-ratio resize reflow',
  game: 'clash-royale',
  viewports: [{ width: 390, height: 844 }],
  nativeArm: true,
  nativeParityStrict: false,
  renderRectSelectors: ['#gr-grid', '.gr-card'],
  variants: [
    { name: 'baseline' },
    {
      name: 'no-resize',
      apply: async (page) => {
        await page.evaluate(() => { globalThis.__grNoResize = true; });
      },
      verify: async (page) => page.evaluate(() => ({
        engaged: globalThis.__grNoResize === true,
        readback: { flag: '__grNoResize', flagValue: globalThis.__grNoResize === true, holdsWidthPct: 100 }
      })).catch(() => ({ engaged: false, readback: { flag: '__grNoResize', error: 'verify-failed' } }))
    },
    {
      name: 'render-break',
      expectRenderRegression: true,
      ...inlineTransformVariant('.gr-card', 'translateY(10px)', { minShiftPx: 8, maxEls: 18, stateKey: '__grRenderBreakState' })
    }
  ],
  async setup(page, ctx, helpers) {
    helpers.isT = helpers.arm !== 'native';
    helpers.traceDone = false;
    const isT = helpers.isT;
    const wtName = helpers.wtName || 'typora-wt-perfv2';
    const url = helpers.base + '/' + wtName + (isT ? '/build/index.html' : '/site/game.html');
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    let domReady = false;
    for (let i = 0; i < 80; i++) {
      domReady = await page.evaluate(({ isT }) => {
        const t = globalThis.__typora;
        const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
        return !!(d && d.body && (!isT || !!t));
      }, { isT }).catch(() => false);
      if (domReady) break;
      await page.waitForTimeout(100);
    }
    await page.waitForTimeout(300);
    helpers.gridMounted = await page.evaluate(({ isT, rootCss, gridCss, cardCss, labelCss }) => {
      const applyInlineCss = (el, css) => {
        for (const part of String(css || '').split(';')) {
          const idx = part.indexOf(':');
          if (idx < 0) continue;
          const k = part.slice(0, idx).trim();
          const v = part.slice(idx + 1).trim();
          if (k && v) el.style.setProperty(k, v);
        }
      };
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const setCss = (el, css) => { el.setAttribute('style', css); applyInlineCss(el, css); };
      const old = d.getElementById('gr-root');
      if (old && old.parentElement) old.parentElement.removeChild(old);
      const root = d.createElement('div');
      root.setAttribute('id', 'gr-root');
      setCss(root, rootCss);
      const grid = d.createElement('div');
      grid.setAttribute('id', 'gr-grid');
      setCss(grid, gridCss);
      for (let i = 0; i < 18; i++) {
        const card = d.createElement('div');
        card.setAttribute('class', 'gr-card');
        setCss(card, cardCss);
        const label = d.createElement('div');
        label.setAttribute('class', 'gr-label');
        setCss(label, labelCss);
        label.textContent = 'C' + (i + 1);
        card.appendChild(label);
        grid.appendChild(card);
      }
      root.appendChild(grid);
      d.body.appendChild(root);
      return { mounted: !!d.getElementById('gr-root'), cards: d.querySelectorAll('.gr-card').length, domReady: !!(d && d.body) };
    }, {
      isT,
      rootCss: grRootCssForPct(100),
      gridCss: GR_GRID_CSS,
      cardCss: GR_CARD_CSS,
      labelCss: GR_LABEL_CSS
    }).catch(() => ({ mounted: false, cards: 0, domReady: false }));
    await page.waitForTimeout(200);
  },
  async runTrace(page, ctx, helpers) {
    const isT = helpers.isT;
    const requestedWidthsPct = GR_REQUESTED_WIDTHS.slice();
    const flagAtStart = await page.evaluate(() => ({ noResize: globalThis.__grNoResize === true })).catch(() => ({ noResize: false }));
    const samples = [];
    let prevAppliedPct = 100;
    for (let idx = 0; idx < requestedWidthsPct.length; idx++) {
      const reqPct = requestedWidthsPct[idx];
      const sample = await page.evaluate(({ isT, idx, reqPct, prevAppliedPct, baseCss, settleMs }) => {
        const applyInlineCss = (el, css) => {
          for (const part of String(css || '').split(';')) {
            const idx2 = part.indexOf(':');
            if (idx2 < 0) continue;
            const k = part.slice(0, idx2).trim();
            const v = part.slice(idx2 + 1).trim();
            if (k && v) el.style.setProperty(k, v);
          }
        };
        const t = globalThis.__typora;
        const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
        const noResizeFlag = globalThis.__grNoResize === true;
        const appliedWidthPct = noResizeFlag ? 100 : reqPct;
        let wroteStyle = false;
        const root = d.getElementById('gr-root');
        if (root && appliedWidthPct !== prevAppliedPct) {
          const leftPct = +(((100 - appliedWidthPct) / 2).toFixed(4));
          const css = baseCss + ' left: ' + leftPct + '%; width: ' + appliedWidthPct + '%;';
          root.setAttribute('style', css);
          applyInlineCss(root, css);
          wroteStyle = true;
        }
        return new Promise((resolve) => {
          const seen = typeof WeakSet === 'function' ? new WeakSet() : null;
          const frames = [];
          const startTs = Date.now();
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            try {
              const d2 = (isT && globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.document) ? globalThis.__typora.dom.document : document;
              const rootEl = d2.getElementById('gr-root');
              const gridEl = d2.getElementById('gr-grid');
              const cards = Array.from(d2.querySelectorAll('.gr-card'));
              const rects = cards.map((el) => {
                const r = el.getBoundingClientRect();
                return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2), top: +r.top.toFixed(2) };
              });
              const firstTop = rects.length ? rects[0].top : 0;
              const sameRowCount = rects.filter((r) => Math.abs(r.top - firstTop) <= 2).length;
              const distinctRowTops = Array.from(new Set(rects.map((r) => Math.round(r.top)))).length;
              let maxAspectDelta = 0;
              for (const r of rects) maxAspectDelta = Math.max(maxAspectDelta, Math.abs(r.w - r.h));
              const rootRect = rootEl ? rootEl.getBoundingClientRect() : { width: 0, height: 0, x: 0, y: 0 };
              const gridRect = gridEl ? gridEl.getBoundingClientRect() : { width: 0, height: 0, x: 0, y: 0 };
              const layoutKindCounts = {};
              let nonNoneLayoutFrames = 0;
              let sumLayoutMs = 0;
              let maxLayoutMs = 0;
              for (const f of frames) {
                layoutKindCounts[f.layoutKind] = (layoutKindCounts[f.layoutKind] || 0) + 1;
                if (f.layoutKind !== 'none') nonNoneLayoutFrames++;
                sumLayoutMs += f.layoutMs;
                if (f.layoutMs > maxLayoutMs) maxLayoutMs = f.layoutMs;
              }
              resolve({
                step: idx,
                requestedWidthPct: reqPct,
                appliedWidthPct,
                wroteStyle,
                noResizeFlag,
                rootRect: { x: +rootRect.x.toFixed(2), y: +rootRect.y.toFixed(2), w: +rootRect.width.toFixed(2), h: +rootRect.height.toFixed(2) },
                gridRect: { x: +gridRect.x.toFixed(2), y: +gridRect.y.toFixed(2), w: +gridRect.width.toFixed(2), h: +gridRect.height.toFixed(2) },
                cardCount: cards.length,
                colCount: sameRowCount,
                sameRowCount,
                distinctRowTops,
                maxAspectDelta: +maxAspectDelta.toFixed(2),
                sampleCardRects: rects.slice(0, 4),
                frameStats: {
                  frameCount: frames.length,
                  layoutKindCounts,
                  nonNoneLayoutFrames,
                  sumLayoutMs: +sumLayoutMs.toFixed(2),
                  maxLayoutMs: +maxLayoutMs.toFixed(2)
                }
              });
            } catch (e) {
              resolve({ step: idx, error: String(e && e.message || e), colCount: 0, wroteStyle, noResizeFlag, frameStats: { frameCount: frames.length } });
            }
          };
          const timer = setTimeout(finish, settleMs + 120);
          const tick = () => {
            if (done) return;
            try {
              const app = globalThis.__typora;
              const f = app && app.lastFrame;
              if (f && (!seen || !seen.has(f))) {
                if (seen) seen.add(f);
                frames.push({ layoutKind: String(f.layoutKind || 'none'), layoutMs: Number(f.layoutMs) || 0 });
              }
            } catch (e) {}
            if (Date.now() - startTs >= settleMs) {
              clearTimeout(timer);
              finish();
              return;
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        });
      }, { isT, idx, reqPct, prevAppliedPct, baseCss: GR_ROOT_BASE_CSS, settleMs: 150 }).catch((e) => ({
        step: idx,
        error: String(e && e.message || e),
        requestedWidthPct: reqPct,
        appliedWidthPct: prevAppliedPct,
        colCount: 0,
        wroteStyle: false,
        noResizeFlag: false,
        frameStats: { frameCount: 0, nonNoneLayoutFrames: 0, sumLayoutMs: 0, maxLayoutMs: 0 }
      }));
      prevAppliedPct = sample.appliedWidthPct;
      samples.push(sample);
    }
    const colCounts = samples.map((s) => Number(s.colCount) || 0);
    const appliedWidthsPct = samples.map((s) => Number(s.appliedWidthPct) || 0);
    const wideColCount = colCounts.length ? colCounts[0] : 0;
    const narrowColCount = colCounts.length > 1 ? colCounts[1] : wideColCount;
    const restoredColCount = colCounts.length ? colCounts[colCounts.length - 1] : 0;
    const colCountChanged = colCounts.length > 1 && Math.min(...colCounts) !== Math.max(...colCounts);
    const widthWrites = samples.filter((s) => s.wroteStyle).length;
    const totalNonNoneLayoutFrames = samples.reduce((acc, s) => acc + ((s.frameStats && Number(s.frameStats.nonNoneLayoutFrames)) || 0), 0);
    const totalLayoutMs = +samples.reduce((acc, s) => acc + ((s.frameStats && Number(s.frameStats.sumLayoutMs)) || 0), 0).toFixed(2);
    const noResizeEngagedInTrace = samples.every((s) => s.noResizeFlag === true);
    helpers.traceDone = true;
    helpers.gridTraceSummary = { wideColCount, narrowColCount, colCounts, widthWrites, noResizeEngagedInTrace };
    return {
      wideColCount,
      narrowColCount,
      restoredColCount,
      colCounts,
      colCountChanged,
      requestedWidthsPct,
      appliedWidthsPct,
      widthWrites,
      noResizeFlagAtStart: flagAtStart.noResize === true,
      noResizeEngagedInTrace,
      totalNonNoneLayoutFrames,
      totalLayoutMs,
      samples
    };
  },
  async assertState(page, ctx, helpers) {
    const st = await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const root = d ? d.getElementById('gr-root') : null;
      const grid = d ? d.getElementById('gr-grid') : null;
      const cards = d ? Array.from(d.querySelectorAll('.gr-card')) : [];
      let finitePositive = 0;
      let aspectNearOne = 0;
      let maxAspectDelta = 0;
      for (const el of cards) {
        const r = el.getBoundingClientRect();
        const fin = Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height);
        const delta = Math.abs(r.width - r.height);
        if (delta > maxAspectDelta) maxAspectDelta = delta;
        if (fin && r.width > 0 && r.height > 0) finitePositive++;
        if (fin && Math.abs(r.width - r.height) < 3) aspectNearOne++;
      }
      return {
        hasRoot: !!root,
        hasGrid: !!grid,
        cardCount: cards.length,
        finitePositive,
        aspectNearOne,
        maxAspectDelta: +maxAspectDelta.toFixed(2)
      };
    }, { isT: helpers.isT }).catch(() => ({ hasRoot: false, hasGrid: false, cardCount: 0, finitePositive: 0, aspectNearOne: 0, maxAspectDelta: -1 }));
    const ok = !!(
      st.hasRoot && st.hasGrid &&
      st.cardCount === 18 &&
      st.finitePositive === 18 &&
      st.aspectNearOne === 18 &&
      helpers.traceDone === true &&
      helpers.gridMounted && helpers.gridMounted.mounted && helpers.gridMounted.cards === 18
    );
    return {
      ok,
      detail: 'grid=' + JSON.stringify(st) + ' mounted=' + JSON.stringify(helpers.gridMounted) + ' traceDone=' + String(helpers.traceDone) + ' summary=' + JSON.stringify(helpers.gridTraceSummary || null)
    };
  }
};
