const MIN_TRAVEL_PX = 400;

async function readHelp(page, isT) {
  return page.evaluate(({ isT }) => {
    const t = window.__typora;
    const d = isT && t ? t.dom.document : document;
    const p = d ? d.getElementById('screen-help') : null;
    if (!p) return { found: false, scrollTop: null };
    const sh = p.scrollHeight;
    const ch = p.clientHeight;
    const active = Array.from(d.querySelectorAll('.screen')).filter(s => !s.hidden).map(s => s.id || s.className);
    return {
      found: true, id: p.id, hidden: !!p.hidden, scrollTop: p.scrollTop,
      scrollHeight: sh, clientHeight: ch, maxScroll: Math.max(0, sh - ch),
      cards: p.querySelectorAll('.help-card').length, activeScreens: active
    };
  }, { isT }).catch(() => ({ found: false, scrollTop: null }));
}

export default {
  id: 'cr-help-scroll',
  title: 'Clash help/settings scroll',
  game: 'clash-royale',
  viewports: [{ width: 390, height: 844 }],
  minTravelPx: MIN_TRAVEL_PX,
  async setup(page, ctx, helpers) {
    helpers.isT = helpers.arm !== 'native';
    helpers.entryName = helpers.arm === 'native' ? 'game.html' : 'index.html';
    const isT = helpers.isT;
    const url = helpers.base + '/' + (helpers.wtName || 'typora-wt-perfv2') + (isT ? '/build/' : '/site/') + helpers.entryName;
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    // The title screen only appears once the 3D models finish loading; on Typora
    // at 390x844 that took ~6s in practice, so poll instead of a fixed sleep.
    let titleReady = false;
    for (let i = 0; i < 160; i++) {
      titleReady = await page.evaluate(({ isT }) => {
        const t = window.__typora;
        const d = isT && t ? t.dom.document : document;
        const s = d ? d.getElementById('screen-title') : null;
        return !!(s && !s.hidden);
      }, { isT }).catch(() => false);
      if (titleReady) break;
      await page.waitForTimeout(150);
    }
    helpers.titleReady = titleReady;
    const opened = await page.evaluate(({ isT }) => {
      const t = window.__typora;
      const d = isT && t ? t.dom.document : document;
      const byAction = d.querySelector('[data-action="help"]');
      const byText = byAction || Array.from(d.querySelectorAll('button')).find(x => /帮助|玩法说明|玩法|设置/.test(x.textContent || ''));
      if (!byText) return { clicked: false, text: '', action: '' };
      byText.click();
      return { clicked: true, text: (byText.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 40), action: (byText.dataset && byText.dataset.action) || '' };
    }, { isT }).catch(() => ({ clicked: false }));
    helpers.opened = opened;
    let panel = null;
    for (let i = 0; i < 80; i++) {
      panel = await readHelp(page, isT);
      if (panel && panel.found && !panel.hidden && panel.cards > 0) break;
      await page.waitForTimeout(100);
    }
    helpers.panel = panel;
  },
  async runTrace(page, ctx, helpers) {
    const isT = helpers.isT;
    const start = await readHelp(page, isT);
    const scrolled = await page.evaluate(({ isT }) => {
      const t = window.__typora;
      const d = isT && t ? t.dom.document : document;
      const p = d ? d.getElementById('screen-help') : null;
      if (!p) return { found: false };
      p.scrollTop = p.scrollHeight;
      return { found: true, scrollTop: p.scrollTop, scrollHeight: p.scrollHeight };
    }, { isT }).catch(() => ({ found: false }));
    await page.waitForTimeout(600);
    const mid = await readHelp(page, isT);
    const backed = await page.evaluate(({ isT }) => {
      const t = window.__typora;
      const d = isT && t ? t.dom.document : document;
      const p = d ? d.getElementById('screen-help') : null;
      if (!p) return { found: false };
      p.scrollTop = 0;
      return { found: true, scrollTop: p.scrollTop };
    }, { isT }).catch(() => ({ found: false }));
    await page.waitForTimeout(600);
    const end = await readHelp(page, isT);
    const s0 = start && typeof start.scrollTop === 'number' ? start.scrollTop : 0;
    const s1 = mid && typeof mid.scrollTop === 'number' ? mid.scrollTop : 0;
    const s2 = end && typeof end.scrollTop === 'number' ? end.scrollTop : 0;
    helpers.traceTravelPx = Math.round(Math.abs(s1 - s0) + Math.abs(s2 - s1));
    helpers.traceMaxScroll = Math.max(s0, s1, s2);
    return { start, mid, end, scrolled, backed, opened: helpers.opened, panel: helpers.panel, traceTravelPx: helpers.traceTravelPx, traceMaxScroll: helpers.traceMaxScroll };
  },
  async assertState(page, ctx, helpers) {
    const st = await readHelp(page, helpers.isT);
    const travel = Number(helpers.traceTravelPx) || 0;
    const maxScroll = Number(helpers.traceMaxScroll) || 0;
    const realOverflow = !!(st && st.found && !st.hidden && st.scrollHeight > st.clientHeight + 40 && st.maxScroll > 40);
    const travelOk = travel >= MIN_TRAVEL_PX && maxScroll >= Math.floor(MIN_TRAVEL_PX / 2);
    const ok = !!(helpers.opened && helpers.opened.clicked && realOverflow && st.cards >= 6 && travelOk);
    return {
      ok,
      detail: 'panel=' + JSON.stringify(st) + ' opened=' + JSON.stringify(helpers.opened)
        + ' titleReady=' + helpers.titleReady + ' traceTravelPx=' + travel + ' traceMaxScroll=' + maxScroll
        + ' minTravelPx=' + MIN_TRAVEL_PX + ' realOverflow=' + realOverflow + ' travelOk=' + travelOk
    };
  }
};
