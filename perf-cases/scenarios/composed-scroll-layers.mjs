
const _abl = await import('../lib/ablation.mjs');
export default {
  id: 'composed-scroll-layers',
  title: 'Composed scroll layers (synthetic)',
  game: 'composed-scroll-layers',
  viewports: [{ width: 390, height: 844 }],
  minTravelPx: 200,
  nativeArm: true,
  nativeParityStrict: true,
  renderRectSelectors: ['#list', '.card'],
  variants: [
    { name: 'baseline' },
    { name: 'no-backdrop', ..._abl.cssAblation('#list { backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }') },
    { name: 'no-hover', ..._abl.cssAblation('.card:hover { transform: none !important; box-shadow: none !important; } .card { transition: none !important; }') },
    { name: 'render-break', expectRenderRegression: true, ..._abl.cssAblation('.card { transform: translateY(10px) !important; transition: none !important; }', { rectSelector: '.card', minShiftPx: 8, settleMs: 120 }) }
  ],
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
    const read = () => page.evaluate(() => {
      const p = document.getElementById('list');
      return p ? { scrollTop: p.scrollTop, scrollHeight: p.scrollHeight, clientHeight: p.clientHeight } : { scrollTop: null };
    }).catch(() => ({ scrollTop: null }));
    const start = await read();
    await page.mouse.move(Math.floor(vp.width / 2), Math.floor(vp.height / 2));
    await page.mouse.wheel(0, 1800);
    await page.waitForTimeout(600);
    const mid = await read();
    await page.mouse.wheel(0, -1800);
    await page.waitForTimeout(600);
    const end = await read();
    return { panel: helpers.panel, start, mid, end };
  },
  async assertState(page, ctx, helpers) {
    const st = await page.evaluate(() => {
      const p = document.getElementById('list');
      return p ? { cards: document.querySelectorAll('.card').length, sh: p.scrollHeight, ch: p.clientHeight } : null;
    }).catch(() => null);
    return { ok: !!(st && st.cards >= 40), detail: 'panel=' + JSON.stringify(helpers.panel) + ' now=' + JSON.stringify(st) };
  }
};
