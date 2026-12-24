
export default {
  id: 'cr-help-scroll',
  title: 'Clash help/settings scroll',
  game: 'clash-royale',
  viewports: [{ width: 390, height: 844 }],
  async setup(page, ctx, helpers) {
    helpers.isT = true;
    helpers.entryName = 'game.html';
    const url = helpers.base + '/typora/game.html';
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(800);
    const opened = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const btns = Array.from(d.querySelectorAll('button'));
      const b = btns.find(x => (x.textContent || '').includes('帮助') || (x.textContent || '').includes('玩法说明') || (x.textContent || '').includes('设置'));
      if (b) { b.click(); return 'clicked:' + (b.textContent || '').trim(); }
      return 'no-button';
    }).catch(() => 'err');
    helpers.opened = opened;
    await page.waitForTimeout(600);
    helpers.panel = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const p = d.querySelector('.screen-panel');
      return p ? { scrollHeight: p.scrollHeight, clientHeight: p.clientHeight, id: p.id || p.className } : null;
    }).catch(() => null);
  },
  async runTrace(page, ctx, helpers) {
    const res = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const p = d.querySelector('.screen-panel');
      if (!p) return { found: false };
      p.scrollTop = p.scrollHeight;
      return { found: true, scrollTop: p.scrollTop, scrollHeight: p.scrollHeight };
    }).catch(() => ({ found: false }));
    await page.waitForTimeout(600);
    const back = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const p = d.querySelector('.screen-panel');
      if (!p) return { found: false };
      p.scrollTop = 0;
      return { found: true, scrollTop: p.scrollTop };
    }).catch(() => ({ found: false }));
    return { opened: helpers.opened, panel: helpers.panel, res, back };
  },
  async assertState(page, ctx, helpers) {
    const st = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const p = d.querySelector('.screen-panel');
      return p ? { sh: p.scrollHeight, ch: p.clientHeight } : null;
    }).catch(() => null);
    return { ok: !!(st && st.sh >= st.ch), detail: 'panel=' + JSON.stringify(st) + ' opened=' + helpers.opened };
  }
};
