
export default {
  id: 'composed-scroll-layers',
  title: 'Composed scroll layers (synthetic)',
  game: 'composed-scroll-layers',
  viewports: [{ width: 390, height: 844 }],
  async setup(page, ctx, helpers) {
    helpers.isT = false;
    const bd = new URLSearchParams(helpers.search || '').get('backdrop');
    const q = bd === '0' ? '?backdrop=0' : '?backdrop=1';
    await page.goto(helpers.base + '/pages/composed-scroll-layers/' + q, { waitUntil: 'load', timeout: 30000 });
    await page.waitForTimeout(600);
    helpers.panel = await page.evaluate(() => {
      const p = document.getElementById('list');
      return p ? { sh: p.scrollHeight, ch: p.clientHeight, cards: document.querySelectorAll('.card').length } : null;
    }).catch(() => null);
  },
  async runTrace(page, ctx, helpers) {
    const vp = helpers.viewport;
    await page.mouse.move(Math.floor(vp.width / 2), Math.floor(vp.height / 2));
    await page.mouse.wheel(0, 1800);
    await page.waitForTimeout(600);
    const mid = await page.evaluate(() => { const p = document.getElementById('list'); return p ? p.scrollTop : null; }).catch(() => null);
    await page.mouse.wheel(0, -1800);
    await page.waitForTimeout(600);
    const end = await page.evaluate(() => { const p = document.getElementById('list'); return p ? { st: p.scrollTop, sh: p.scrollHeight } : null; }).catch(() => null);
    return { panel: helpers.panel, mid, end };
  },
  async assertState(page, ctx, helpers) {
    const st = await page.evaluate(() => {
      const p = document.getElementById('list');
      return p ? { cards: document.querySelectorAll('.card').length, sh: p.scrollHeight, ch: p.clientHeight } : null;
    }).catch(() => null);
    return { ok: !!(st && st.cards >= 40), detail: 'panel=' + JSON.stringify(helpers.panel) + ' now=' + JSON.stringify(st) };
  }
};
