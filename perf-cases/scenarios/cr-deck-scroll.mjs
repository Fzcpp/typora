export async function textButton(page, isT, needle) {
  return page.evaluate(({ isT, needle }) => {
    const t = window.__typora;
    const d = isT && t ? t.dom.document : document;
    const btns = Array.from(d.querySelectorAll('button, a, [role=button]'));
    const b = btns.find(x => (x.textContent || '').includes(needle));
    if (!b) return { found: false };
    const r = b.getBoundingClientRect();
    return { found: true, x: r.x, y: r.y, w: r.width, h: r.height, text: (b.textContent || '').trim().slice(0, 40) };
  }, { isT, needle }).catch(() => ({ found: false }));
}
async function enterDeck(page, ctx, helpers) {
  const isT = helpers && helpers.isT;
  const entry = helpers && helpers.entryName ? helpers.entryName : 'game.html';
  const url = helpers.base + (isT ? '/' + (helpers.wtName || 'typora-wt-perfv2') + '/build/' + entry : '/' + (helpers.wtName || 'typora-wt-perfv2') + '/site/' + entry);
  await page.goto(url, { waitUntil: 'load', timeout: 60000 });
  for (let i = 0; i < 160; i++) {
    const st = await page.evaluate(({ isT }) => {
      const t = window.__typora;
      const d = isT && t ? t.dom.document : document;
      if (!d) return { ready: false };
      const coll = d.getElementById('card-collection');
      const deckScreen = d.getElementById('screen-deck');
      const titleScreen = d.getElementById('screen-title');
      return { ready: !!coll, collKids: coll ? coll.children.length : 0, deckVisible: !!(deckScreen && !deckScreen.hidden), titleVisible: !!(titleScreen && !titleScreen.hidden) };
    }, { isT }).catch(() => ({ ready: false }));
    if (st.ready && st.collKids >= 20 && st.deckVisible) return st;
    if (st.ready && (st.titleVisible || i % 20 === 0)) {
      await page.evaluate(({ isT }) => {
        const t = window.__typora;
        const d = isT && t ? t.dom.document : document;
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
  return page.evaluate(({ isT }) => {
    const t = window.__typora;
    const d = isT && t ? t.dom.document : document;
    const coll = d && d.getElementById('card-collection');
    return { ready: !!coll, collKids: coll ? coll.children.length : 0 };
  }, { isT }).catch(() => ({ ready: false, collKids: 0 }));
}
async function readDeck(page, isT) {
  return page.evaluate(({ isT }) => {
    const t = window.__typora;
    const d = isT && t ? t.dom.document : document;
    const coll = d.getElementById('card-collection');
    const panel = d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck');
    if (!coll || !panel) return { collKids: 0 };
    const cards = Array.from(coll.children);
    const vis = cards.filter(el => { const r = el.getBoundingClientRect(); return r.bottom > 0 && r.top < window.innerHeight; }).length;
    return { collKids: cards.length, visibleCards: vis, scrollTop: panel.scrollTop, scrollHeight: panel.scrollHeight, clientHeight: panel.clientHeight };
  }, { isT }).catch(() => ({ collKids: 0 }));
}

async function makeScrollRun(kind) {
  const { cssAblation, flagAblation, pauseGameRafVariant, fakeVariant, inlineTransformVariant } = await import('../lib/ablation.mjs');
  const variants = [
    { name: 'baseline' },
    { name: 'no-backdrop', ...cssAblation('#screen-deck, .screen-panel, .panel { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }') },
    { name: 'no-layer', ...flagAblation('__typoraNoLayer') },
    { name: 'pause-game-raf', ...pauseGameRafVariant() },
    { name: 'fake-noop', ...fakeVariant() },
    { name: 'fake-render-break', expectRenderRegression: true, ...inlineTransformVariant('#card-collection > *', 'translateY(10px)', { minShiftPx: 8 }) }
  ];
  return {
    id: 'cr-deck-scroll-' + kind,
    title: 'Clash deck scroll (' + kind + ')',
    game: 'clash-royale',
    viewports: [{ width: 390, height: 844 }, { width: 1280, height: 800 }],
    minTravelPx: 400,
    nativeArm: true,
    nativeParityStrict: false,
    renderRectSelectors: ['#screen-deck', '#card-collection', '#card-collection > *'],
    variants,
    async setup(page, ctx, helpers) {
      helpers.isT = helpers.arm !== 'native';
      helpers.entryName = helpers.arm === 'native' ? 'game.html' : 'index.html';
      helpers.entered = await enterDeck(page, ctx, helpers);
    },
    async runTrace(page, ctx, helpers) {
      const isT = helpers.isT;
      const start = await readDeck(page, isT);
      if (kind === 'js') {
        await page.evaluate(({ isT }) => {
          const t = window.__typora;
          const d = isT && t ? t.dom.document : document;
          const panel = d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck');
          panel.scrollTop = panel.scrollHeight;
        }, { isT });
        await page.waitForTimeout(500);
        const mid = await readDeck(page, isT);
        await page.evaluate(({ isT }) => {
          const t = window.__typora;
          const d = isT && t ? t.dom.document : document;
          const panel = d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck');
          panel.scrollTop = 0;
        }, { isT });
        await page.waitForTimeout(500);
        return { start, mid, end: await readDeck(page, isT) };
      }
      if (kind === 'wheel') {
        const vp = helpers.viewport;
        await page.mouse.move(Math.floor(vp.width / 2), Math.floor(vp.height / 2));
        await page.mouse.wheel(0, 2400);
        await page.waitForTimeout(500);
        const mid = await readDeck(page, isT);
        await page.mouse.wheel(0, -2400);
        await page.waitForTimeout(500);
        return { start, mid, end: await readDeck(page, isT) };
      }
      const vp = helpers.viewport;
      const cx = Math.floor(vp.width / 2), cy = Math.floor(vp.height / 2);
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy, id: 1 }] });
      for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx, y: cy - i * 30, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(700);
      const mid = await readDeck(page, isT);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx, y: cy, id: 1 }] });
      for (let i = 1; i <= 10; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx, y: cy + i * 30, id: 1 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await page.waitForTimeout(700);
      // Touch inertia leaves a run-dependent residual scrollTop (0-11px in practice),
      // which shifts end-state rects between arms and fakes render diffs. Snap back
      // to the same origin the other trajectories end on before reading the end state.
      await page.evaluate(({ isT }) => {
        const t = window.__typora;
        const d = isT && t ? t.dom.document : document;
        const panel = d.querySelector('#screen-deck .screen-panel') || d.getElementById('screen-deck');
        if (panel) panel.scrollTop = 0;
      }, { isT }).catch(() => {});
      await page.waitForTimeout(150);
      return { start, mid, end: await readDeck(page, isT) };
    },
    async assertState(page, ctx, helpers) {
      const st = await readDeck(page, helpers.isT);
      const ok = !!(helpers.entered && helpers.entered.collKids >= 20 && st.collKids >= 20);
      return { ok, detail: 'entered=' + JSON.stringify(helpers.entered) + ' current=' + JSON.stringify(st) };
    }
  };
}
export default [await makeScrollRun('js'), await makeScrollRun('wheel'), await makeScrollRun('touch')];
