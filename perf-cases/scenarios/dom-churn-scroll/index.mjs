const MIN_TRAVEL_PX = 300;
const INITIAL_CARDS = 30;
const CARD_HEIGHT_PX = 72;
const CARD_STYLE = 'height: 72px; width: 100%; margin-top: 0px; margin-bottom: 12px; padding-top: 10px; padding-bottom: 10px; padding-left: 12px; padding-right: 12px; box-sizing: border-box; border-radius: 6px; color: #f8fafc; font-size: 15px; line-height: 20px; flex-shrink: 0;';
const PALETTE = ['#1d4ed8', '#7c3aed', '#be185d', '#b45309', '#047857', '#0e7490', '#4338ca', '#9f1239'];

function readList(page, isT) {
  return page.evaluate(({ isT }) => {
    const t = globalThis.__typora;
    const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
    const list = d.getElementById('dc-list');
    if (!list) return { found: false, scrollTop: 0, cards: 0 };
    return {
      found: true,
      scrollTop: Number(list.scrollTop) || 0,
      scrollHeight: Number(list.scrollHeight) || 0,
      clientHeight: Number(list.clientHeight) || 0,
      cards: d.querySelectorAll('.dc-card').length
    };
  }, { isT }).catch(() => ({ found: false, scrollTop: 0, cards: 0 }));
}

export default {
  id: 'dom-churn-scroll',
  title: 'DOM child churn plus list scroll',
  game: 'clash-royale',
  viewports: [{ width: 390, height: 844 }],
  minTravelPx: MIN_TRAVEL_PX,
  nativeArm: true,
  nativeParityStrict: false,
  renderRectSelectors: ['#dc-list', '.dc-card'],
  variants: [
    { name: 'baseline' },
    {
      name: 'no-churn',
      apply: async (page) => {
        await page.evaluate(() => {
          globalThis.__dcNoChurn = true;
          globalThis.__dcChurnEnabled = false;
        });
      },
      verify: async (page) => page.evaluate(() => {
        const churnEnabled = globalThis.__dcChurnEnabled;
        const noChurn = globalThis.__dcNoChurn;
        const engaged = churnEnabled === false && noChurn === true;
        return {
          engaged,
          engagementKind: 'readback',
          readback: {
            churnEnabledFlag: typeof churnEnabled === 'boolean' ? churnEnabled : null,
            noChurnFlag: noChurn === true,
            engagementKind: 'readback',
            note: 'window flag __dcChurnEnabled read back as false (and __dcNoChurn true); runTrace skips churn batches while keeping scroll'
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
          const els = Array.from(d.querySelectorAll('.dc-card')).slice(0, 60);
          const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
          const before = els.map(rectOf);
          globalThis.__dcRenderBreak = true;
          for (const el of els) {
            try { el.style.setProperty('transition', 'none'); } catch (e) {}
            try { el.style.setProperty('transform', 'translateY(10px)'); } catch (e) {}
          }
          globalThis.__dcRenderBreakBefore = before;
        });
      },
      verify: async (page) => page.evaluate(() => {
        const t = globalThis.__typora;
        const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
        const els = Array.from(d.querySelectorAll('.dc-card')).slice(0, 60);
        const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
        const after = els.map(rectOf);
        const before = Array.isArray(globalThis.__dcRenderBreakBefore) ? globalThis.__dcRenderBreakBefore : [];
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
        const engaged = n > 0 && maxYShiftPx >= 8;
        return {
          engaged,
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
    helpers.mounted = await page.evaluate(({ isT, cardStyle, palette, count }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const prev = d.getElementById('dc-root');
      if (prev && prev.parentElement) prev.parentElement.removeChild(prev);
      globalThis.__dcNoChurn = false;
      globalThis.__dcChurnEnabled = true;
      globalThis.__dcRenderBreak = false;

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
      root.id = 'dc-root';
      root.setAttribute('class', 'dc-root');
      setCss(root, 'position: fixed; left: 0px; top: 0px; width: 100%; height: 100%; z-index: 2147483000; background-color: #0f172a; overflow: hidden; box-sizing: border-box;');

      const header = d.createElement('div');
      header.id = 'dc-header';
      setCss(header, 'height: 44px; line-height: 44px; padding-left: 16px; box-sizing: border-box; background-color: #1e3a8a; color: #ffffff; font-size: 16px;');
      header.textContent = 'DOM churn scroll panel';
      root.appendChild(header);

      const list = d.createElement('div');
      list.id = 'dc-list';
      list.setAttribute('class', 'dc-list');
      setCss(list, 'position: relative; height: 740px; width: 358px; margin-left: 16px; margin-top: 8px; padding-top: 8px; padding-bottom: 8px; padding-left: 8px; padding-right: 8px; box-sizing: border-box; overflow-y: auto; overflow-x: hidden; background-color: #1e293b;');

      for (let i = 0; i < count; i++) {
        const card = d.createElement('div');
        card.setAttribute('class', 'dc-card');
        setCss(card, cardStyle + ' background-color: ' + palette[i % palette.length] + ';');
        card.textContent = 'Card #' + (i + 1) + ' initial slot';
        list.appendChild(card);
      }
      root.appendChild(list);
      d.body.appendChild(root);
      return {
        mounted: true,
        cardCount: d.querySelectorAll('.dc-card').length,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight
      };
    }, { isT, cardStyle: CARD_STYLE, palette: PALETTE, count: INITIAL_CARDS }).catch(() => ({ mounted: false, cardCount: 0 }));
    await page.waitForTimeout(150);
  },
  async runTrace(page, ctx, helpers) {
    const isT = helpers.isT;
    const cardStyle = CARD_STYLE;
    const palette = PALETTE;
    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const list = d.getElementById('dc-list');
      if (list) list.scrollTop = 0;
    }, { isT });
    await page.waitForTimeout(80);
    const start = await readList(page, isT);
    const s0 = Number(start.scrollTop) || 0;

    let added = 0;
    let removed = 0;
    let churnRounds = 0;
    let skippedChurnRounds = 0;

    const runRound = async (round, frac) => {
      const r = await page.evaluate(({ isT, round, frac, cardStyle, palette }) => {
        const t = globalThis.__typora;
        const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
        const list = d.getElementById('dc-list');
        if (!list) return { found: false, added: 0, removed: 0, churnRan: false, scrollTop: 0 };
        const setCss = (el, text) => {
          for (const part of String(text).split(';')) {
            const idx = part.indexOf(':');
            if (idx < 0) continue;
            const k = part.slice(0, idx).trim();
            const v = part.slice(idx + 1).trim();
            if (k && v) el.style.setProperty(k, v);
          }
        };
        const churnAllowed = globalThis.__dcNoChurn !== true && globalThis.__dcChurnEnabled !== false;
        let addN = 0;
        let remN = 0;
        if (churnAllowed) {
          for (let k = 0; k < 3; k++) {
            const kids = Array.from(list.children || []);
            if (kids.length > 24 && kids[0]) { list.removeChild(kids[0]); remN++; }
          }
          for (let k = 0; k < remN; k++) {
            const card = d.createElement('div');
            card.setAttribute('class', 'dc-card');
            const serial = round * 10 + k;
            setCss(card, cardStyle + ' background-color: ' + palette[serial % palette.length] + ';');
            card.textContent = 'Card churn r' + round + ' #' + serial;
            list.appendChild(card);
            addN++;
          }
          if (globalThis.__dcRenderBreak === true) {
            for (const el of Array.from(list.children || [])) {
              try { el.style.setProperty('transition', 'none'); } catch (e) {}
              try { el.style.setProperty('transform', 'translateY(10px)'); } catch (e) {}
            }
          }
        }
        const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
        list.scrollTop = Math.round(Math.min(maxScroll, 1100) * frac);
        return { found: true, added: addN, removed: remN, churnRan: churnAllowed, scrollTop: Number(list.scrollTop) || 0 };
      }, { isT, round, frac, cardStyle, palette }).catch(() => ({ found: false, added: 0, removed: 0, churnRan: false, scrollTop: 0 }));
      if (r.churnRan) churnRounds++; else skippedChurnRounds++;
      added += r.added || 0;
      removed += r.removed || 0;
      await page.waitForTimeout(40);
    };

    const downFracs = [0.15, 0.32, 0.5, 0.68, 0.85, 1.0];
    for (let i = 0; i < downFracs.length; i++) await runRound(i, downFracs[i]);

    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const list = d.getElementById('dc-list');
      if (list) {
        const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
        list.scrollTop = Math.min(900, maxScroll);
      }
    }, { isT });
    await page.waitForTimeout(110);
    const mid = await readList(page, isT);
    const s1 = Number(mid.scrollTop) || 0;

    const upFracs = [0.8, 0.62, 0.44, 0.25];
    for (let i = 0; i < upFracs.length; i++) await runRound(downFracs.length + i, upFracs[i]);

    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const list = d.getElementById('dc-list');
      if (!list) return;
      list.scrollTop = 0;
      if (globalThis.__dcRenderBreak === true) {
        for (const el of Array.from(d.querySelectorAll('.dc-card'))) {
          try { el.style.setProperty('transition', 'none'); } catch (e) {}
          try { el.style.setProperty('transform', 'translateY(10px)'); } catch (e) {}
        }
      }
    }, { isT });
    await page.waitForTimeout(150);
    const end = await readList(page, isT);
    const s2 = Number(end.scrollTop) || 0;
    const traceTravelPx = Math.round(Math.abs(s1 - s0) + Math.abs(s2 - s1));

    helpers.traceDone = true;
    helpers.traceTravelPx = traceTravelPx;
    helpers.traceCounts = { added, removed, churnRounds, skippedChurnRounds };
    return {
      start: { ...start, scrollTop: s0 },
      mid: { ...mid, scrollTop: s1 },
      end: { ...end, scrollTop: s2 },
      added,
      removed,
      churnRounds,
      skippedChurnRounds,
      traceTravelPx
    };
  },
  async assertState(page, ctx, helpers) {
    const isT = helpers.isT;
    const st = await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const root = d.getElementById('dc-root');
      const list = d.getElementById('dc-list');
      const cards = Array.from(d.querySelectorAll('.dc-card'));
      const sample = cards.slice(0, 8);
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
        cards: cards.length,
        rectsOk: !!(root && list && finiteRect(list) && sample.length > 0 && sample.every(finiteRect)),
        scrollHeight,
        clientHeight,
        overflowOk: scrollHeight > clientHeight + 100
      };
    }, { isT }).catch(() => ({ hasRoot: false, hasList: false, cards: 0, rectsOk: false, overflowOk: false }));

    const travel = Number(helpers.traceTravelPx) || 0;
    const ok = !!(st.hasRoot && st.hasList && st.cards >= 30 && st.rectsOk && st.overflowOk
      && helpers.traceDone === true && travel >= MIN_TRAVEL_PX);
    return {
      ok,
      detail: 'state=' + JSON.stringify(st) + ' travel=' + travel + ' minTravelPx=' + MIN_TRAVEL_PX
        + ' traceCounts=' + JSON.stringify(helpers.traceCounts || null) + ' (churn count intentionally not required so no-churn passes)'
    };
  }
};
