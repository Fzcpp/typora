const MIN_TRAVEL_PX = 300;
const SCROLL_CARDS = 24;
const CARD_STYLE = 'height: 84px; width: 330px; margin-left: 6px; margin-top: 0px; margin-bottom: 14px; padding-top: 12px; padding-left: 14px; box-sizing: border-box; border-radius: 8px; color: #0f172a; font-size: 16px; font-weight: bold; line-height: 24px; flex-shrink: 0;';
const PALETTE = ['#f43f5e', '#f59e0b', '#10b981', '#06b6d4', '#6366f1', '#ec4899', '#84cc16', '#38bdf8'];
const GLASS_CONFIGS = [
  { left: 26, top: 96, width: 320, height: 172, blur: 4, bg: 'rgba(255, 255, 255, 0.22)', z: 21, label: 'Glass A blur 4px' },
  { left: 42, top: 226, width: 310, height: 172, blur: 8, bg: 'rgba(16, 185, 129, 0.20)', z: 22, label: 'Glass B blur 8px' },
  { left: 24, top: 356, width: 322, height: 172, blur: 4, bg: 'rgba(99, 102, 241, 0.22)', z: 23, label: 'Glass C blur 4px' }
];

function readScroll(page, isT) {
  return page.evaluate(({ isT }) => {
    const t = globalThis.__typora;
    const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
    const list = d.getElementById('bf-scroll');
    if (!list) return { found: false, scrollTop: 0 };
    return {
      found: true,
      scrollTop: Number(list.scrollTop) || 0,
      scrollHeight: Number(list.scrollHeight) || 0,
      clientHeight: Number(list.clientHeight) || 0,
      cards: d.querySelectorAll('.bf-card').length
    };
  }, { isT }).catch(() => ({ found: false, scrollTop: 0 }));
}

export default {
  id: 'backdrop-stack',
  title: 'Overlapping backdrop-filter panels over scrolling list',
  game: 'clash-royale',
  viewports: [{ width: 390, height: 844 }],
  minTravelPx: MIN_TRAVEL_PX,
  nativeArm: true,
  nativeParityStrict: false,
  renderRectSelectors: ['#bf-scroll', '.bf-card', '.bf-glass'],
  variants: [
    { name: 'baseline' },
    {
      name: 'no-backdrop',
      apply: async (page) => {
        await page.evaluate(() => {
          const t = globalThis.__typora;
          const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
          const els = Array.from(d.querySelectorAll('.bf-glass'));
          for (const el of els) {
            try { el.style.setProperty('backdrop-filter', 'none'); } catch (e) {}
            try { el.style.setProperty('-webkit-backdrop-filter', 'none'); } catch (e) {}
          }
          globalThis.__bfNoBackdropCount = els.length;
        });
      },
      verify: async (page) => page.evaluate(() => {
        const t = globalThis.__typora;
        const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
        const els = Array.from(d.querySelectorAll('.bf-glass'));
        const hasNone = (v) => String(v || '').indexOf('none') >= 0;
        const styleValues = [];
        const webkitStyleValues = [];
        const computedValues = [];
        const attrHasNone = [];
        for (const el of els) {
          let sv = '';
          let wsv = '';
          let cv = '';
          let attrNone = false;
          try { sv = String(el.style.getPropertyValue('backdrop-filter') || el.style.backdropFilter || ''); } catch (e) { sv = ''; }
          try { wsv = String(el.style.getPropertyValue('-webkit-backdrop-filter') || ''); } catch (e) { wsv = ''; }
          try {
            const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
            if (cs) cv = String(cs.backdropFilter || cs.getPropertyValue('backdrop-filter') || '');
          } catch (e) { cv = ''; }
          try { attrNone = hasNone(el.getAttribute('style')); } catch (e) { attrNone = false; }
          styleValues.push(sv);
          webkitStyleValues.push(wsv);
          computedValues.push(cv);
          attrHasNone.push(attrNone);
        }
        const allNone = els.length === 3 && els.every((el, i) => hasNone(styleValues[i]) || hasNone(webkitStyleValues[i]) || hasNone(computedValues[i]) || attrHasNone[i]);
        return {
          engaged: allNone,
          readback: {
            matched: els.length,
            styleValues,
            webkitStyleValues,
            computedValues,
            attrHasNone,
            engagementKind: 'readback'
          }
        };
      }).catch(() => ({ engaged: false, readback: { reason: 'verify-error' } }))
    },
    {
      name: 'render-break',
      expectRenderRegression: true,
      apply: async (page) => {
        await page.evaluate(() => {
          const t = globalThis.__typora;
          const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
          const els = Array.from(d.querySelectorAll('.bf-glass'));
          const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
          const before = els.map(rectOf);
          for (const el of els) {
            try { el.style.setProperty('transition', 'none'); } catch (e) {}
            try { el.style.setProperty('transform', 'translateY(10px)'); } catch (e) {}
          }
          globalThis.__bfRenderBreakBefore = before;
        });
      },
      verify: async (page) => page.evaluate(() => {
        const t = globalThis.__typora;
        const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
        const els = Array.from(d.querySelectorAll('.bf-glass'));
        const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
        const after = els.map(rectOf);
        const before = Array.isArray(globalThis.__bfRenderBreakBefore) ? globalThis.__bfRenderBreakBefore : [];
        let maxShiftPx = 0;
        let maxYShiftPx = 0;
        const n = Math.min(before.length, after.length);
        for (let i = 0; i < n; i++) {
          maxShiftPx = Math.max(maxShiftPx, Math.abs(after[i].x - before[i].x), Math.abs(after[i].y - before[i].y));
          maxYShiftPx = Math.max(maxYShiftPx, Math.abs(after[i].y - before[i].y));
        }
        const computedTransform = [];
        for (const el of els.slice(0, 3)) {
          let ct = '';
          try { const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null; ct = cs ? String(cs.transform || cs.getPropertyValue('transform') || '') : ''; } catch (e) { ct = ''; }
          if (!ct) { try { ct = String(el.style.getPropertyValue('transform') || ''); } catch (e) { ct = ''; } }
          computedTransform.push(ct);
        }
        return {
          engaged: n > 0 && maxYShiftPx >= 8,
          readback: {
            maxShiftPx: +maxShiftPx.toFixed(2),
            maxYShiftPx: +maxYShiftPx.toFixed(2),
            minShiftPx: 8,
            matched: els.length,
            compared: n,
            before,
            after,
            computedTransform
          }
        };
      }).catch(() => ({ engaged: false, readback: {} }))
    }
  ],
  async setup(page, ctx, helpers) {
    helpers.isT = helpers.arm !== 'native';
    const isT = helpers.isT;
    const url = helpers.base + '/' + helpers.wtName + (isT ? '/build/index.html' : '/site/game.html');
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(800);
    helpers.mounted = await page.evaluate(({ isT, cardStyle, palette, count, glassConfigs }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const prev = d.getElementById('bf-root');
      if (prev && prev.parentElement) prev.parentElement.removeChild(prev);

      const setCss = (el, text) => {
        for (const part of String(text).split(';')) {
          const idx = part.indexOf(':');
          if (idx < 0) continue;
          const k = part.slice(0, idx).trim();
          const v = part.slice(idx + 1).trim();
          if (k && v) el.style.setProperty(k, v);
        }
      };

      const root = d.createElement('div');
      root.id = 'bf-root';
      root.setAttribute('class', 'bf-root');
      setCss(root, 'position: fixed; left: 0px; top: 0px; width: 100%; height: 100%; z-index: 2147482999; background-color: #0f172a; overflow: hidden; box-sizing: border-box;');

      const header = d.createElement('div');
      header.id = 'bf-header';
      setCss(header, 'position: relative; height: 40px; line-height: 40px; padding-left: 16px; box-sizing: border-box; background-color: #312e81; color: #ffffff; font-size: 15px;');
      header.textContent = 'Backdrop stack panel';
      root.appendChild(header);

      const strip = d.createElement('div');
      strip.id = 'bf-strip';
      setCss(strip, 'position: relative; height: 8px; width: 100%; background-color: #f43f5e;');
      root.appendChild(strip);

      const list = d.createElement('div');
      list.id = 'bf-scroll';
      list.setAttribute('class', 'bf-scroll');
      setCss(list, 'position: relative; height: 780px; width: 358px; margin-left: 16px; margin-top: 8px; padding-top: 8px; padding-bottom: 8px; box-sizing: border-box; overflow-y: auto; overflow-x: hidden; background-color: #1e1b4b;');

      for (let i = 0; i < count; i++) {
        const card = d.createElement('div');
        card.setAttribute('class', 'bf-card');
        setCss(card, cardStyle + ' background-color: ' + palette[i % palette.length] + ';');
        card.textContent = 'Backdrop tile ' + (i + 1) + ' / ' + ((i * 37) % 101);
        list.appendChild(card);
      }
      root.appendChild(list);

      for (let i = 0; i < glassConfigs.length; i++) {
        const cfg = glassConfigs[i];
        const panel = d.createElement('div');
        panel.setAttribute('class', 'bf-glass');
        panel.setAttribute('data-glass-index', String(i));
        setCss(panel, 'position: absolute; left: ' + cfg.left + 'px; top: ' + cfg.top + 'px; width: ' + cfg.width + 'px; height: ' + cfg.height + 'px; z-index: ' + cfg.z + '; box-sizing: border-box; border-radius: 14px; border-width: 2px; border-style: solid; border-color: rgba(255, 255, 255, 0.45); background-color: ' + cfg.bg + '; color: #ffffff; font-size: 16px; padding-top: 12px; padding-left: 14px;');
        panel.style.setProperty('backdrop-filter', 'blur(' + cfg.blur + 'px)');
        panel.style.setProperty('-webkit-backdrop-filter', 'blur(' + cfg.blur + 'px)');
        panel.textContent = cfg.label;
        root.appendChild(panel);
      }

      d.body.appendChild(root);
      return {
        mounted: true,
        cards: d.querySelectorAll('.bf-card').length,
        glasses: d.querySelectorAll('.bf-glass').length,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight
      };
    }, { isT, cardStyle: CARD_STYLE, palette: PALETTE, count: SCROLL_CARDS, glassConfigs: GLASS_CONFIGS }).catch(() => ({ mounted: false }));

    await page.waitForTimeout(150);
  },
  async runTrace(page, ctx, helpers) {
    const isT = helpers.isT;
    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const list = d.getElementById('bf-scroll');
      if (list) list.scrollTop = 0;
    }, { isT });
    await page.waitForTimeout(80);
    const start = await readScroll(page, isT);
    const s0 = Number(start.scrollTop) || 0;

    let scrollSteps = 0;
    const setStep = async (frac) => {
      await page.evaluate(({ isT, frac }) => {
        const t = globalThis.__typora;
        const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
        const list = d.getElementById('bf-scroll');
        if (!list) return;
        const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
        list.scrollTop = Math.round(Math.min(maxScroll, 1000) * frac);
      }, { isT, frac }).catch(() => {});
      scrollSteps++;
      await page.waitForTimeout(50);
    };

    const down = [0.16, 0.33, 0.5, 0.67, 0.84, 1.0];
    for (const f of down) await setStep(f);
    await page.waitForTimeout(100);
    const mid = await readScroll(page, isT);
    const s1 = Number(mid.scrollTop) || 0;

    const up = [0.82, 0.64, 0.46, 0.28, 0.12, 0.0];
    for (const f of up) await setStep(f);
    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const list = d.getElementById('bf-scroll');
      if (list) list.scrollTop = 0;
    }, { isT });
    await page.waitForTimeout(150);
    const end = await readScroll(page, isT);
    const s2 = Number(end.scrollTop) || 0;
    const traceTravelPx = Math.round(Math.abs(s1 - s0) + Math.abs(s2 - s1));

    helpers.traceDone = true;
    helpers.traceTravelPx = traceTravelPx;
    return {
      start: { ...start, scrollTop: s0 },
      mid: { ...mid, scrollTop: s1 },
      end: { ...end, scrollTop: s2 },
      scrollSteps,
      traceTravelPx
    };
  },
  async assertState(page, ctx, helpers) {
    const isT = helpers.isT;
    const st = await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const root = d.getElementById('bf-root');
      const list = d.getElementById('bf-scroll');
      const glasses = Array.from(d.querySelectorAll('.bf-glass'));
      const cards = Array.from(d.querySelectorAll('.bf-card'));
      const finiteRect = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0;
      };
      const scrollHeight = list ? Number(list.scrollHeight) || 0 : 0;
      const clientHeight = list ? Number(list.clientHeight) || 0 : 0;
      return {
        hasRoot: !!root,
        hasList: !!list,
        glasses: glasses.length,
        cards: cards.length,
        rectsOk: !!(root && list && finiteRect(list) && glasses.length > 0 && glasses.every(finiteRect) && cards.slice(0, 6).every(finiteRect)),
        scrollHeight,
        clientHeight,
        overflowOk: scrollHeight > clientHeight + 100
      };
    }, { isT }).catch(() => ({ hasRoot: false, hasList: false, glasses: 0, cards: 0, rectsOk: false, overflowOk: false }));

    const travel = Number(helpers.traceTravelPx) || 0;
    const ok = !!(st.hasRoot && st.hasList && st.glasses === 3 && st.cards >= 20 && st.rectsOk && st.overflowOk
      && helpers.traceDone === true && travel >= MIN_TRAVEL_PX);
    return {
      ok,
      detail: 'state=' + JSON.stringify(st) + ' travel=' + travel + ' minTravelPx=' + MIN_TRAVEL_PX + ' mounted=' + JSON.stringify(helpers.mounted || null)
    };
  }
};
