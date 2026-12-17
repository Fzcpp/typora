import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';

function fakePlatform() {
  const noop = () => {};
  return {
    name: 'fake',
    strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}),
    getStorageSync: () => '',
    setStorageSync: noop,
    removeStorageSync: noop,
    onTouchStart: noop,
    onTouchMove: noop,
    onTouchEnd: noop,
    onShow: noop,
    onHide: noop,
    now: () => 0,
    raf: () => 1,
    caf: noop
  };
}

const CSS = `
  :root { --ui-scale: 1; }
  html { font-size: calc(clamp(12px, 1.6vh, 36px) * var(--ui-scale)); }
  body { font-size: 1rem; line-height: 1.5; }
  .px { font-size: 22px; line-height: 32px; }
`;

function fixture(viewport) {
  const css = compileCSS(CSS);
  return {
    version: 1,
    game: 'computed-font-px',
    viewport,
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'px', classes: ['px'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: css.variables || {},
    dynamicVariables: css.dynamicVariables || {},
    keyframes: {},
    unsupported: [],
    scripts: [],
    assets: []
  };
}

test('getComputedStyle fontSize/lineHeight report used px without mutating raw computed style', () => {
  for (const [viewport, expectedPx] of [
    [{ width: 1000, height: 900 }, 14.4],
    [{ width: 390, height: 844 }, 13.504]
  ]) {
    const { root, dom } = boot({
      platform: fakePlatform(),
      compiled: fixture(viewport),
      installGlobals: false,
      viewport
    });
    const html = dom.document.documentElement;
    const htmlStyle = dom.getComputedStyle(html);
    assert.equal(htmlStyle.fontSize, expectedPx + 'px');
    assert.equal(htmlStyle.getPropertyValue('font-size'), expectedPx + 'px');
    assert.match(String(html._computed.fontSize), /^calc\(clamp\(12px, 1\.6vh, 36px\)/);
    assert.ok(Math.abs(Number.parseFloat(htmlStyle.lineHeight) - expectedPx * 1.2) < 1e-9);
    assert.equal(htmlStyle.getPropertyValue('line-height'), htmlStyle.lineHeight);

    const bodyStyle = dom.getComputedStyle(dom.document.body);
    assert.equal(bodyStyle.fontSize, expectedPx + 'px');
    assert.ok(Math.abs(Number.parseFloat(bodyStyle.lineHeight) - expectedPx * 1.5) < 1e-9);

    const pxStyle = dom.getComputedStyle(root.querySelector('#px'));
    assert.equal(pxStyle.fontSize, '22px');
    assert.equal(pxStyle.lineHeight, '32px');

    globalThis.__typoraDisableComputedFontPx = true;
    try {
      assert.match(dom.getComputedStyle(html).fontSize, /^calc\(/);
      assert.equal(dom.getComputedStyle(html).lineHeight, '19.2px');
      assert.equal(dom.getComputedStyle(dom.document.body).fontSize, '1rem');
      assert.equal(dom.getComputedStyle(root.querySelector('#px')).fontSize, '22px');
    } finally {
      delete globalThis.__typoraDisableComputedFontPx;
    }
  }
});
