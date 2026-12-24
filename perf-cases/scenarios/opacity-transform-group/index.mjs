const MIN_TRAVEL_PX = 300;
const CARD_STYLE = 'height: 62px; width: 100%; margin-top: 0px; margin-bottom: 10px; padding-top: 10px; padding-left: 10px; box-sizing: border-box; border-radius: 6px; background-color: #334155; color: #e2e8f0; font-size: 14px; line-height: 20px; flex-shrink: 0;';

function readList(page, isT) {
  return page.evaluate(({ isT }) => {
    const t = globalThis.__typora;
    const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
    const list = d.getElementById('op-scroll');
    if (!list) return { found: false, scrollTop: 0 };
    return {
      found: true,
      scrollTop: Number(list.scrollTop) || 0,
      scrollHeight: Number(list.scrollHeight) || 0,
      clientHeight: Number(list.clientHeight) || 0,
      groups: d.querySelectorAll('.op-group').length,
      cards: d.querySelectorAll('.op-card').length
    };
  }, { isT }).catch(() => ({ found: false, scrollTop: 0 }));
}

export default {
  id: 'opacity-transform-group',
  title: 'Nested opacity and transform group toggles',
  game: 'boxhead',
  viewports: [{ width: 390, height: 844 }],
  minTravelPx: MIN_TRAVEL_PX,
  nativeArm: true,
  nativeParityStrict: false,
  renderRectSelectors: ['#op-scroll', '.op-group', '.op-card'],
  variants: [
    { name: 'baseline' },
    {
      name: 'no-group-transform',
      apply: async (page) => {
        await page.evaluate(() => {
          const t = globalThis.__typora;
          const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
          const els = Array.from(d.querySelectorAll('.op-group'));
          globalThis.__otLockGroupTransform = true;
          for (const el of els) {
            try { el.style.setProperty('transition', 'none'); } catch (e) {}
            try { el.style.setProperty('transform', 'none'); } catch (e) {}
          }
        });
      },
      verify: async (page) => page.evaluate(() => {
        const t = globalThis.__typora;
        const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
        const els = Array.from(d.querySelectorAll('.op-group'));
        const inlineTransforms = [];
        const computedTransforms = [];
        for (const el of els) {
          let iv = '';
          let cv = '';
          try { iv = String(el.style.getPropertyValue('transform') || ''); } catch (e) { iv = ''; }
          try { const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null; cv = cs ? String(cs.transform || cs.getPropertyValue('transform') || '') : ''; } catch (e) { cv = ''; }
          inlineTransforms.push(iv);
          computedTransforms.push(cv);
        }
        const allNone = inlineTransforms.every(v => v === 'none' || v === '');
        const engaged = els.length === 4 && globalThis.__otLockGroupTransform === true && allNone;
        return {
          engaged,
          readback: {
            lockedFlag: globalThis.__otLockGroupTransform === true,
            matched: els.length,
            inlineTransforms,
            computedTransforms,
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
          const els = Array.from(d.querySelectorAll('.op-card')).slice(0, 60);
          const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
          const before = els.map(rectOf);
          globalThis.__otRenderBreak = true;
          for (const el of els) {
            try { el.style.setProperty('transition', 'none'); } catch (e) {}
            try { el.style.setProperty('transform', 'translateY(10px)'); } catch (e) {}
          }
          globalThis.__otRenderBreakBefore = before;
        });
      },
      verify: async (page) => page.evaluate(() => {
        const t = globalThis.__typora;
        const d = (t && t.dom && t.dom.document) ? t.dom.document : document;
        const els = Array.from(d.querySelectorAll('.op-card')).slice(0, 60);
        const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }; };
        const after = els.map(rectOf);
        const before = Array.isArray(globalThis.__otRenderBreakBefore) ? globalThis.__otRenderBreakBefore : [];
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
    helpers.mounted = await page.evaluate(({ isT, cardStyle }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const prev = d.getElementById('ot-root');
      if (prev && prev.parentElement) prev.parentElement.removeChild(prev);
      globalThis.__otLockGroupTransform = false;
      globalThis.__otRenderBreak = false;

      const setCss = (el, text) => {
        for (const part of String(text).split(';')) {
          const idx = part.indexOf(':');
          if (idx < 0) continue;
          const k = part.slice(0, idx).trim();
          const v = part.slice(idx + 1).trim();
          if (k && v) el.style.setProperty(k, v);
        }
      };
      const makeCard = (label) => {
        const card = d.createElement('div');
        card.setAttribute('class', 'op-card');
        setCss(card, cardStyle);
        card.textContent = label;
        return card;
      };

      const root = d.createElement('div');
      root.id = 'ot-root';
      root.setAttribute('class', 'ot-root');
      setCss(root, 'position: fixed; left: 0px; top: 0px; width: 100%; height: 100%; z-index: 2147482998; background-color: #111827; overflow: hidden; box-sizing: border-box;');

      const header = d.createElement('div');
      header.id = 'ot-header';
      setCss(header, 'height: 42px; line-height: 42px; padding-left: 16px; box-sizing: border-box; background-color: #374151; color: #ffffff; font-size: 15px;');
      header.textContent = 'Opacity / transform groups';
      root.appendChild(header);

      const list = d.createElement('div');
      list.id = 'op-scroll';
      list.setAttribute('class', 'op-scroll');
      setCss(list, 'position: relative; height: 760px; width: 358px; margin-left: 16px; margin-top: 8px; padding-top: 6px; padding-bottom: 6px; box-sizing: border-box; overflow-y: auto; overflow-x: hidden; background-color: #1f2937;');

      const groups = [];
      const groupBgs = ['rgba(59, 130, 246, 0.10)', 'rgba(16, 185, 129, 0.10)', 'rgba(245, 158, 11, 0.10)', 'rgba(236, 72, 153, 0.10)'];
      let parent = list;
      for (let g = 0; g < 4; g++) {
        const grp = d.createElement('div');
        grp.setAttribute('class', 'op-group');
        grp.setAttribute('data-group-index', String(g));
        setCss(grp, 'display: block; opacity: 0.92; transform: translateY(0px); transition: none; margin-top: 6px; margin-bottom: 12px; padding-top: 8px; padding-bottom: 8px; padding-left: 8px; padding-right: 8px; box-sizing: border-box; border-radius: 8px; border-width: 1px; border-style: solid; border-color: rgba(255,255,255,0.2); background-color: ' + groupBgs[g] + ';');
        const directCards = g === 3 ? 12 : 3;
        for (let c = 0; c < directCards; c++) {
          grp.appendChild(makeCard('Group ' + (g + 1) + ' card ' + (c + 1)));
        }
        parent.appendChild(grp);
        groups.push(grp);
        parent = grp;
      }

      const tail = d.createElement('div');
      tail.id = 'op-tail';
      setCss(tail, 'height: 420px; margin-top: 12px; background-color: #4c1d95; color: #ffffff; padding-top: 12px; padding-left: 12px; box-sizing: border-box; font-size: 14px;');
      tail.textContent = 'Scroll tail spacer';
      list.appendChild(tail);

      root.appendChild(list);
      d.body.appendChild(root);
      return {
        mounted: true,
        groups: d.querySelectorAll('.op-group').length,
        cards: d.querySelectorAll('.op-card').length,
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight
      };
    }, { isT, cardStyle: CARD_STYLE }).catch(() => ({ mounted: false }));

    await page.waitForTimeout(150);
  },
  async runTrace(page, ctx, helpers) {
    const isT = helpers.isT;
    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const list = d.getElementById('op-scroll');
      if (list) list.scrollTop = 0;
    }, { isT });
    await page.waitForTimeout(60);
    const start = await readList(page, isT);
    const s0 = Number(start.scrollTop) || 0;

    let opacityWrites = 0;
    let transformWrites = 0;
    const stepCount = 8;
    const scrollFractions = [0.18, 0.36, 0.56, 0.76, 1.0, 0.82, 0.62, 0.42];

    let mid = null;
    for (let step = 0; step < stepCount; step++) {
      const r = await page.evaluate(({ isT, step, frac }) => {
        const t = globalThis.__typora;
        const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
        const ops = [0.45, 0.7, 1, 0.55, 0.85, 0.4, 0.95, 0.62];
        const tfs = ['translateY(8px)', 'translateX(6px)', 'none', 'translateY(-6px)', 'translateX(-8px)', 'translateY(5px)', 'translateY(-4px)', 'translateX(5px)'];
        const groups = Array.from(d.querySelectorAll('.op-group'));
        const lockT = globalThis.__otLockGroupTransform === true;
        let opN = 0;
        let tfN = 0;
        for (let i = 0; i < groups.length; i++) {
          const el = groups[i];
          try { el.style.setProperty('transition', 'none'); } catch (e) {}
          try { el.style.setProperty('opacity', String(ops[(step + i) % ops.length])); opN++; } catch (e) {}
          if (!lockT) {
            try { el.style.setProperty('transform', tfs[(step + i) % tfs.length]); tfN++; } catch (e) {}
          } else {
            try { el.style.setProperty('transform', 'none'); } catch (e) {}
          }
        }
        const list = d.getElementById('op-scroll');
        if (list) {
          const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
          list.scrollTop = Math.round(Math.min(maxScroll, 900) * frac);
        }
        return { opN, tfN, scrollTop: list ? Number(list.scrollTop) || 0 : 0 };
      }, { isT, step, frac: scrollFractions[step] }).catch(() => ({ opN: 0, tfN: 0, scrollTop: 0 }));
      opacityWrites += r.opN || 0;
      transformWrites += r.tfN || 0;
      await page.waitForTimeout(40);
      if (step === 3) {
        await page.waitForTimeout(30);
        mid = await readList(page, isT);
      }
    }

    if (!mid) mid = await readList(page, isT);
    const s1 = Number(mid.scrollTop) || 0;

    await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const groups = Array.from(d.querySelectorAll('.op-group'));
      for (const el of groups) {
        try { el.style.setProperty('transition', 'none'); } catch (e) {}
        try { el.style.setProperty('opacity', '1'); } catch (e) {}
        try { el.style.setProperty('transform', 'none'); } catch (e) {}
      }
      const list = d.getElementById('op-scroll');
      if (list) list.scrollTop = 0;
    }, { isT });
    await page.waitForTimeout(140);
    const end = await readList(page, isT);
    const s2 = Number(end.scrollTop) || 0;
    const traceTravelPx = Math.round(Math.abs(s1 - s0) + Math.abs(s2 - s1));

    helpers.traceDone = true;
    helpers.traceTravelPx = traceTravelPx;
    helpers.traceStats = { groupSteps: stepCount, opacityWrites, transformWrites };
    return {
      start: { ...start, scrollTop: s0 },
      mid: { ...mid, scrollTop: s1 },
      end: { ...end, scrollTop: s2 },
      groupSteps: stepCount,
      opacityWrites,
      transformWrites,
      traceTravelPx
    };
  },
  async assertState(page, ctx, helpers) {
    const isT = helpers.isT;
    const st = await page.evaluate(({ isT }) => {
      const t = globalThis.__typora;
      const d = (isT && t && t.dom && t.dom.document) ? t.dom.document : document;
      const root = d.getElementById('ot-root');
      const list = d.getElementById('op-scroll');
      const groups = Array.from(d.querySelectorAll('.op-group'));
      const cards = Array.from(d.querySelectorAll('.op-card'));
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
        groups: groups.length,
        cards: cards.length,
        rectsOk: !!(root && list && finiteRect(list) && groups.every(finiteRect) && cards.length > 0 && cards.every(finiteRect)),
        scrollHeight,
        clientHeight,
        overflowOk: scrollHeight > clientHeight + 100
      };
    }, { isT }).catch(() => ({ hasRoot: false, hasList: false, groups: 0, cards: 0, rectsOk: false, overflowOk: false }));

    const travel = Number(helpers.traceTravelPx) || 0;
    const opWrites = helpers.traceStats ? Number(helpers.traceStats.opacityWrites) || 0 : 0;
    const ok = !!(st.hasRoot && st.hasList && st.groups === 4 && st.cards >= 12 && st.rectsOk && st.overflowOk
      && helpers.traceDone === true && travel >= MIN_TRAVEL_PX && opWrites > 0);
    return {
      ok,
      detail: 'state=' + JSON.stringify(st) + ' travel=' + travel + ' minTravelPx=' + MIN_TRAVEL_PX
        + ' traceStats=' + JSON.stringify(helpers.traceStats || null) + ' (transformWrites not required so no-group-transform passes)'
    };
  }
};
