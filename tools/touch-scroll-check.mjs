#!/usr/bin/env node
/**
 * 触摸拖动滚动门（移动端 390×844，hasTouch）：原版 Chrome 与 Typora 适配页对比
 * 按住列表拖动的滚动距离、点击抑制与像素；覆盖纵向/横向滚动容器和轻点。
 * 开关 __typoraDisableTouchDragScroll=true 可复现旧行为（拖动不滚动）。
 */
import { parseDynamicArgs, runDynamicSuite } from './lib/dynamic-harness.mjs';

const { only, verbose } = parseDynamicArgs();
const breakDrag = process.argv.includes('--break');
const disableDrag = breakDrag
  ? ({ page }) => page.evaluate(() => { globalThis.__typoraDisableTouchDragScroll = true; })
  : undefined;

const readState = ({ page }) => page.evaluate(() => {
  const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
  const list = doc.getElementById('list');
  const hlist = doc.getElementById('hlist');
  const status = doc.getElementById('status');
  return {
    scrollTop: Math.round(list ? list.scrollTop : -1),
    scrollLeft: Math.round(hlist ? hlist.scrollLeft : -1),
    clicks: Number(status ? status.getAttribute('data-clicks') : -1)
  };
});

async function touchDrag(page, { from, to, steps = 6 }) {
  const client = await page.context().newCDPSession(page);
  const point = (x, y) => ({ x, y, id: 1, radiusX: 5, radiusY: 5, force: 1 });
  try {
    await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(from.x, from.y)] });
    for (let index = 1; index <= steps; index += 1) {
      const t = index / steps;
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [point(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t)]
      });
      await page.waitForTimeout(16);
    }
    // 停住再松手：两侧都不触发惯性，可直接比较滚动距离。Chrome 触摸 slop 为 15px。
    await page.waitForTimeout(220);
    await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await client.detach();
  }
}

const scenarios = [
  {
    id: 'vertical-drag',
    fixture: 'touch-scroll',
    regions: ['#list', '#status'],
    state: readState,
    before: disableDrag,
    steps: [
      { name: 'drag-up', run: ({ page }) => touchDrag(page, { from: { x: 170, y: 220 }, to: { x: 170, y: 100 } }) }
    ]
  },
  {
    id: 'horizontal-drag',
    fixture: 'touch-scroll',
    regions: ['#hlist', '#status'],
    state: readState,
    before: disableDrag,
    steps: [
      { name: 'drag-left', run: ({ page }) => touchDrag(page, { from: { x: 280, y: 350 }, to: { x: 160, y: 350 } }) }
    ]
  },
  {
    id: 'tap-row',
    fixture: 'touch-scroll',
    regions: ['#list', '#status'],
    state: readState,
    steps: [
      { name: 'tap', run: async ({ page }) => { await page.touchscreen.tap(170, 100); } }
    ]
  }
];

const failed = await runDynamicSuite({
  toolName: 'touch-scroll',
  fixture: 'touch-scroll',
  viewport: { width: 390, height: 844 },
  contextOptions: { hasTouch: true, isMobile: true },
  scenarios,
  only,
  verbose
});
process.exit(failed ? 1 : 0);