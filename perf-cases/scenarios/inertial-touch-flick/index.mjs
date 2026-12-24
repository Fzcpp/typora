const MIN_TRAVEL_PX = 600;

function inlineTransformVariant(selector, transformValue, options = {}) {
  const minShiftPx = Number(options.minShiftPx) || 8;
  const maxEls = Math.max(1, Math.min(60, Number(options.maxEls) || 30));
  const stateKey = options.stateKey || '__pilotTouchInlineTransformState';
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

async function enterDeck(page, ctx, helpers) {
  const isT = !!(helpers && helpers.isT);
  const wtName = (helpers && helpers.wtName) || 'typora-wt-perfv2';
  const url = helpers.base + '/' + wtName + (isT ? '/build/index.html' : '/site/game.html');
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  let entered = { ready: false, collKids: 0, deckVisible: false, titleVisible: false };
  for (let i = 0; i < 160; i++) {
    const st = await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      if (!d) return { ready: false, collKids: 0, deckVisible: false, titleVisible: false };
      const coll = d.getElementById('card-collection');
      const deckScreen = d.getElementById('screen-deck');
      const titleScreen = d.getElementById('screen-title');
      return {
        ready: !!coll,
        collKids: coll ? coll.children.length : 0,
        deckVisible: !!(deckScreen && !deckScreen.hidden),
        titleVisible: !!(titleScreen && !titleScreen.hidden)
      };
    }, { isT }).catch(() => ({ ready: false, collKids: 0, deckVisible: false, titleVisible: false }));
    entered = st;
    if (st.ready && st.collKids >= 20 && st.deckVisible) break;
    if (st.ready && (st.titleVisible || i % 20 === 0)) {
      await page.evaluate(({ isT }) => {
        const t = globalThis.__typora;
        const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
        if (!d) return false;
        const deckScreen = d.getElementById('screen-deck');
        if (deckScreen && !deckScreen.hidden) return false;
        const b = d.querySelector('[data-action="deck"], .deck-preview');
        if (!b) return false;
        b.click();
        return true;
      }, { isT }).catch(() => false);
    }
    await page.waitForTimeout(120);
  }
  await page.evaluate(({ isT }) => {
    const t = globalThis.__typora;
    const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
    if (!d) return;
    const panel = d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck');
    if (panel) panel.scrollTop = 0;
  }, { isT }).catch(() => {});
  await page.waitForTimeout(250);
  return readDeckPanel(page, isT).then((r) => ({ ...r, enteredState: entered }));
}

async function readDeckPanel(page, isT) {
  return page.evaluate(({ isT }) => {
    const t = globalThis.__typora;
    const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
    const coll = d ? d.getElementById('card-collection') : null;
    const deckScreen = d ? d.getElementById('screen-deck') : null;
    const panel = d ? (d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck')) : null;
    if (!panel) return { found: false, collKids: 0, scrollTop: 0, scrollHeight: 0, clientHeight: 0, finiteRects: false };
    const cards = d ? Array.from(d.querySelectorAll('#card-collection > *')) : [];
    const rects = cards.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) };
    });
    const finiteRects = rects.length > 0 && rects.every((r) => Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.w) && Number.isFinite(r.h));
    return {
      found: true,
      collKids: coll ? coll.children.length : cards.length,
      childCards: cards.length,
      deckHidden: !!(deckScreen && deckScreen.hidden),
      scrollTop: Number(panel.scrollTop) || 0,
      scrollHeight: Number(panel.scrollHeight) || 0,
      clientHeight: Number(panel.clientHeight) || 0,
      maxScroll: Math.max(0, (Number(panel.scrollHeight) || 0) - (Number(panel.clientHeight) || 0)),
      finiteRects,
      sampleRects: rects.slice(0, 3)
    };
  }, { isT }).catch(() => ({ found: false, collKids: 0, scrollTop: 0, scrollHeight: 0, clientHeight: 0, finiteRects: false }));
}

async function flickBurst(cdp, page, opts) {
  const x = opts.x;
  const startY = opts.startY;
  const stepDy = opts.stepDy;
  const steps = opts.steps;
  const stepDelayMs = opts.stepDelayMs || 16;
  const touchId = opts.touchId || 1;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: startY, id: touchId }] });
  for (let i = 1; i <= steps; i++) {
    await page.waitForTimeout(stepDelayMs);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: startY + stepDy * i, id: touchId }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

export default {
  id: 'inertial-touch-flick',
  title: 'Clash deck 60Hz inertial touch flick reversal and abrupt stop',
  game: 'clash-royale',
  viewports: [{ width: 390, height: 844 }],
  minTravelPx: MIN_TRAVEL_PX,
  nativeArm: true,
  nativeParityStrict: false,
  renderRectSelectors: ['#screen-deck', '#card-collection > *'],
  variants: [
    { name: 'baseline' },
    {
      name: 'fake-noop',
      expectInvalid: true,
      invalidNote: 'negative-control: fake touch-flick guard switch never engages',
      apply: async () => {},
      verify: async () => ({ engaged: false, readback: { claimed: 'inertial-flick-guard', actual: 'not-applied' } })
    },
    {
      name: 'render-break',
      expectRenderRegression: true,
      ...inlineTransformVariant('#card-collection > *', 'translateY(10px)', { minShiftPx: 8, maxEls: 30, stateKey: '__flickRenderBreakState' })
    }
  ],
  async setup(page, ctx, helpers) {
    helpers.isT = helpers.arm !== 'native';
    helpers.entryName = helpers.arm === 'native' ? 'game.html' : 'index.html';
    helpers.traceDone = false;
    helpers.entered = await enterDeck(page, ctx, helpers);
  },
  async runTrace(page, ctx, helpers) {
    const isT = helpers.isT;
    const vp = helpers.viewport || { width: 390, height: 844 };
    const cx = Math.floor(vp.width / 2);
    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      if (!d) return;
      const panel = d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck');
      if (panel) panel.scrollTop = 0;
    }, { isT }).catch(() => {});
    await page.waitForTimeout(150);
    const start = await readDeckPanel(page, isT);
    const s0 = typeof start.scrollTop === 'number' ? start.scrollTop : 0;
    const cdp = await ctx.newCDPSession(page);
    let traceOut = null;
    try {
      await flickBurst(cdp, page, { x: cx, startY: 560, stepDy: -40, steps: 12, stepDelayMs: 16, touchId: 1 });
      await page.waitForTimeout(150);
      const b1 = await readDeckPanel(page, isT);
      await flickBurst(cdp, page, { x: cx, startY: 560, stepDy: -40, steps: 12, stepDelayMs: 16, touchId: 2 });
      await page.waitForTimeout(150);
      const b2 = await readDeckPanel(page, isT);
      await flickBurst(cdp, page, { x: cx, startY: 240, stepDy: 34, steps: 12, stepDelayMs: 16, touchId: 3 });
      await page.waitForTimeout(150);
      const b3 = await readDeckPanel(page, isT);
      await flickBurst(cdp, page, { x: cx, startY: 520, stepDy: -30, steps: 8, stepDelayMs: 16, touchId: 4 });
      await page.waitForTimeout(500);
      const settled = await readDeckPanel(page, isT);
      const midScrollTop = Math.max(
        s0,
        Number(b1.scrollTop) || 0,
        Number(b2.scrollTop) || 0,
        Number(b3.scrollTop) || 0
      );
      const settledScrollTop = Number(settled.scrollTop) || 0;
      // Touch inertia leaves a run-dependent residual scrollTop (see cr-deck-scroll.mjs),
      // which would shift end-state card rects between arms and mask the 10px render-break
      // shift. Snap back to scrollTop 0 before reading `end`, exactly like cr-deck-scroll,
      // while reporting the real pre-snap settledScrollTop alongside for auditability.
      await page.evaluate(({ isT }) => {
        const t = globalThis.__typora;
        const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
        if (!d) return;
        const panel = d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck');
        if (panel) panel.scrollTop = 0;
      }, { isT }).catch(() => {});
      await page.waitForTimeout(150);
      const end = await readDeckPanel(page, isT);
      const s2 = typeof end.scrollTop === 'number' ? end.scrollTop : 0;
      const computedTravelPx = Math.round(Math.abs(midScrollTop - s0) + Math.abs(s2 - midScrollTop));
      traceOut = {
        start,
        mid: {
          scrollTop: midScrollTop,
          source: 'highest-observed-scrollTop-during-flick-bursts',
          collKids: b2.collKids,
          scrollHeight: b2.scrollHeight,
          clientHeight: b2.clientHeight
        },
        end,
        startScrollTop: s0,
        midPeakScrollTop: midScrollTop,
        settledScrollTop,
        settledState: settled,
        endSnappedToOrigin: true,
        burstScrollTops: [s0, b1.scrollTop, b2.scrollTop, b3.scrollTop, settledScrollTop, s2],
        burstPlan: [
          { phase: 'down-1', dir: 'finger-up', startY: 560, endY: 80, steps: 12, stepDelayMs: 16 },
          { phase: 'down-2', dir: 'finger-up', startY: 560, endY: 80, steps: 12, stepDelayMs: 16 },
          { phase: 'reverse-up', dir: 'finger-down', startY: 240, endY: 648, steps: 12, stepDelayMs: 16 },
          { phase: 'reversal-down-short', dir: 'finger-up', startY: 520, endY: 280, steps: 8, stepDelayMs: 16, settleMs: 500 }
        ],
        computedTravelPx
      };
    } finally {
      await cdp.detach().catch(() => {});
    }
    helpers.traceDone = true;
    helpers.flickTraceSummary = {
      startScrollTop: traceOut ? traceOut.startScrollTop : null,
      midPeakScrollTop: traceOut ? traceOut.midPeakScrollTop : null,
      settledScrollTop: traceOut ? traceOut.settledScrollTop : null,
      computedTravelPx: traceOut ? traceOut.computedTravelPx : null
    };
    return traceOut;
  },
  async assertState(page, ctx, helpers) {
    const st = await readDeckPanel(page, helpers.isT);
    const maxScroll = Math.max(0, (Number(st.scrollHeight) || 0) - (Number(st.clientHeight) || 0));
    const scrollInRange = typeof st.scrollTop === 'number' && Number.isFinite(st.scrollTop) && st.scrollTop >= -1 && st.scrollTop <= maxScroll + 1;
    const ok = !!(
      st &&
      st.found &&
      st.collKids >= 20 &&
      st.scrollHeight > st.clientHeight &&
      st.clientHeight > 0 &&
      scrollInRange &&
      st.finiteRects &&
      helpers.entered && helpers.entered.collKids >= 20 &&
      helpers.traceDone === true
    );
    return {
      ok,
      detail: 'panel=' + JSON.stringify({ found: st.found, collKids: st.collKids, deckHidden: st.deckHidden, scrollTop: st.scrollTop, scrollHeight: st.scrollHeight, clientHeight: st.clientHeight, finiteRects: st.finiteRects, scrollInRange }) + ' enteredCollKids=' + String(helpers.entered && helpers.entered.collKids) + ' traceSummary=' + JSON.stringify(helpers.flickTraceSummary || null)
    };
  }
};
