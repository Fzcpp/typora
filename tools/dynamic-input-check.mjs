#!/usr/bin/env node
/**
 * 动态输入语义对拍：命中顺序 vs 绘制顺序、class pointer-events、overflow 裁剪、
 * 仅用 onclick 属性注册的 handler。真实鼠标点击原版 Chrome 与适配页，比较
 * 结果文本、被点击元素 class 与截图。只添加测试，不修复引擎。
 */
import { parseDynamicArgs, runDynamicSuite, pageHelpers } from './lib/dynamic-harness.mjs';

const { only, verbose } = parseDynamicArgs();
const { clickPoint } = pageHelpers;

const readInputState = ({ page }) => page.evaluate(() => {
  const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
  const result = doc.getElementById('result');
  return {
    result: result ? result.textContent : null,
    clicked: [...doc.querySelectorAll('.clicked')].map((el) => el.id).sort()
  };
});

const scenarios = [
  {
    id: 'hit-order-paint-vs-dom',
    fixture: 'dynamic-input',
    regions: ['#hit-order-wrap', '#result'],
    state: readInputState,
    steps: [
      { name: 'click-overlap', run: async ({ page }) => { await clickPoint(page, 110, 70); } }
    ],
  },
  {
    id: 'pointer-events-from-class',
    fixture: 'dynamic-input',
    regions: ['#pe-wrap', '#result'],
    state: readInputState,
    steps: [
      { name: 'click-through', run: async ({ page }) => { await clickPoint(page, 350, 70); } }
    ],
  },
  {
    id: 'pointer-events-class-toggle',
    fixture: 'dynamic-input',
    regions: ['#pe-wrap', '#result'],
    state: readInputState,
    steps: [
      { name: 'remove-blocked-click', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.getElementById('pe-top').classList.remove('blocked');
        });
        await clickPoint(page, 350, 70);
      } },
      { name: 'add-blocked-click', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.getElementById('pe-top').classList.add('blocked');
        });
        await clickPoint(page, 350, 70);
      } }
    ],
  },
  {
    id: 'clip-overflow-hit',
    fixture: 'dynamic-input',
    regions: ['#clip-wrap', '#result'],
    state: readInputState,
    steps: [
      { name: 'click-clipped-outside', run: async ({ page }) => { await clickPoint(page, 660, 70); } }
    ],
  },
  {
    id: 'onclick-property-target',
    fixture: 'dynamic-input',
    regions: ['#on-wrap', '#result'],
    state: readInputState,
    steps: [
      { name: 'click-on-prop', run: async ({ page }) => { await clickPoint(page, 390, 270); } }
    ],
  },
  {
    id: 'hidden-overlay-click',
    fixture: 'dynamic-input',
    regions: ['#hide-wrap', '#result'],
    state: readInputState,
    steps: [
      { name: 'click-visible-over', run: async ({ page }) => { await clickPoint(page, 650, 270); } },
      { name: 'hide-over', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.getElementById('hide-over').style.display = 'none';
        });
      } },
      { name: 'click-through-hidden', run: async ({ page }) => { await clickPoint(page, 650, 270); } },
      { name: 'show-over', run: async ({ page }) => {
        await page.evaluate(() => {
          const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
          doc.getElementById('hide-over').style.display = 'block';
        });
      } },
      { name: 'click-visible-again', run: async ({ page }) => { await clickPoint(page, 650, 270); } }
    ],
  },
  {
    id: 'click-class-repaint',
    fixture: 'dynamic-input',
    regions: ['#stamp-wrap', '#result'],
    state: readInputState,
    steps: [
      { name: 'click-stamp', run: async ({ page }) => { await clickPoint(page, 110, 270); } }
    ],
  },
];

const failed = await runDynamicSuite({ toolName: 'dynamic-input', scenarios, only, verbose });
process.exit(failed ? 1 : 0);
