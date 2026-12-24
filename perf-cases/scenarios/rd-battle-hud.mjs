
export default {
  id: 'rd-battle-hud',
  title: 'Random-dice battle HUD',
  game: 'random-dice',
  viewports: [{ width: 390, height: 844 }],
  async setup(page, ctx, helpers) {
    helpers.isT = helpers.arm !== 'native';
    await page.goto(helpers.base + '/' + (helpers.wtName || 'typora-wt-perfv2') + (helpers.isT ? '/build/index.html' : '/site/game.html'), { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(1200);
    const clickText = async (needle) => {
      const info = await page.evaluate(({ needle }) => {
        const t = window.__typora;
        const d = t ? t.dom.document : document;
        const btns = Array.from(d.querySelectorAll('button'));
        const b = btns.find(x => (x.textContent || '').includes(needle));
        if (!b) return { found: false };
        const r = b.getBoundingClientRect();
        return { found: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, { needle }).catch(() => ({ found: false }));
      if (info.found) await page.mouse.click(info.x, info.y);
      return info.found;
    };
    helpers.enteredBattle = false;
    if (await clickText('开始对战')) await page.waitForTimeout(800);
    if (await clickText('简单')) await page.waitForTimeout(800);
    if (await clickText('出战')) { await page.waitForTimeout(1500); helpers.enteredBattle = true; }
    helpers.battleState = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      const txt = (d.body && d.body.textContent || '').slice(0, 200);
      return { hasSummon: txt.includes('召唤'), hud: !!d.querySelector('.hud') || txt.length > 0 };
    }).catch(() => ({ hasSummon: false }));
  },
  async runTrace(page, ctx, helpers) {
    let clicks = 0;
    for (let i = 0; i < 12; i++) {
      const info = await page.evaluate(() => {
        const t = window.__typora;
        const d = t ? t.dom.document : document;
        const btns = Array.from(d.querySelectorAll('button'));
        const b = btns.find(x => (x.textContent || '').includes('召唤'));
        if (!b) return { found: false };
        const r = b.getBoundingClientRect();
        return { found: true, x: r.x + r.width / 2, y: r.y + r.height / 2, text: (b.textContent || '').trim().slice(0, 30) };
      }).catch(() => ({ found: false }));
      if (info.found) { await page.mouse.click(info.x, info.y); clicks++; }
      await page.waitForTimeout(650);
    }
    const end = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      return { nodes: d.querySelectorAll('*').length, summonText: ((Array.from(d.querySelectorAll('button')).find(x => (x.textContent || '').includes('召唤')) || {}).textContent || '').trim().slice(0, 40) };
    }).catch(() => ({ nodes: 0 }));
    return { clicks, end };
  },
  async assertState(page, ctx, helpers) {
    const st = await page.evaluate(() => {
      const t = window.__typora;
      const d = t ? t.dom.document : document;
      return { hasSummonText: (d.body.textContent || '').includes('召唤') };
    }).catch(() => ({ hasSummonText: false }));
    return { ok: !!(helpers.enteredBattle && st.hasSummonText), detail: 'enteredBattle=' + helpers.enteredBattle + ' state=' + JSON.stringify(helpers.battleState) + ' now=' + JSON.stringify(st) };
  }
};
