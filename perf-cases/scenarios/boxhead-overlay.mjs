
export default {
  id: 'boxhead-overlay',
  title: 'Boxhead overlay hover',
  game: 'boxhead',
  viewports: [{ width: 390, height: 844 }],
  async setup(page, ctx, helpers) {
    helpers.isT = helpers.arm !== 'native';
    await page.goto(helpers.base + '/' + (helpers.wtName || 'typora-wt-perfv2') + (helpers.isT ? '/build/index.html' : '/site/game.html'), { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(1200);
    helpers.opened = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const btns = Array.from(d.querySelectorAll('button'));
      const b = btns.find(x => (x.textContent || '').includes('帮助') || (x.textContent || '').includes('设置') || (x.textContent || '').includes('玩法说明'));
      if (b) { b.click(); return (b.textContent || '').trim(); }
      return '';
    }).catch(() => '');
    await page.waitForTimeout(700);
  },
  async runTrace(page, ctx, helpers) {
    const vp = helpers.viewport;
    const pts = [[0.3, 0.3], [0.7, 0.35], [0.5, 0.6], [0.2, 0.7], [0.8, 0.6], [0.5, 0.4]];
    for (const [fx, fy] of pts) {
      await page.mouse.move(Math.floor(vp.width * fx), Math.floor(vp.height * fy));
      await page.waitForTimeout(900);
    }
    const end = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      return { nodes: d.querySelectorAll('*').length };
    }).catch(() => ({ nodes: 0 }));
    return { opened: helpers.opened, end };
  },
  async assertState(page, ctx, helpers) {
    const st = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const modal = d.querySelector('.modal, [class*=modal], .sheet');
      return { hasModal: !!modal, bodyLen: (d.body.textContent || '').length };
    }).catch(() => ({ hasModal: false }));
    return { ok: !!(helpers.opened && st.bodyLen > 0), detail: 'opened=' + helpers.opened + ' state=' + JSON.stringify(st) };
  }
};
