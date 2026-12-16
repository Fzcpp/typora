import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';
import { layoutTree } from '../src/layout/js.js';

function fakePlatform() {
  const noop = () => {};
  return {
    name: 'fake', strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}),
    getStorageSync: () => '', setStorageSync: noop, removeStorageSync: noop,
    onTouchStart: noop, onTouchMove: noop, onTouchEnd: noop, onShow: noop, onHide: noop,
    now: () => 0, raf: () => 1, caf: noop
  };
}

const CSS = `
  body { margin: 0; background: #0b0f14; }
  .card-a { position: relative; margin: 24px; width: 300px; height: 160px; background: #123a3a; }
  .pin-a { position: fixed; right: 20px; bottom: 20px; width: 120px; height: 64px; background: #b18cff; }
  .card-b { position: static; margin: 24px; width: 360px; height: 200px; background: #162820; transform: translate(60px, 40px); }
  .pin-b { position: fixed; right: 24px; bottom: 24px; width: 120px; height: 64px; background: #2d6cdf; }
`;

function fixture() {
  const css = compileCSS(CSS, { strict: false, viewport: { width: 800, height: 600 } });
  return {
    version: 1, game: 'fixed-js', viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: '', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'card-a', classes: ['card-a'], attrs: {}, text: null, style: {}, children: [
          { tag: 'div', id: 'pin-a', classes: ['pin-a'], attrs: {}, text: null, style: {}, children: [] }
        ] },
        { tag: 'div', id: 'card-b', classes: ['card-b'], attrs: {}, text: null, style: {}, children: [
          { tag: 'div', id: 'pin-b', classes: ['pin-b'], attrs: {}, text: null, style: {}, children: [] }
        ] }
      ]
    },
    rules: css.rules, pseudoRules: css.pseudoRules,
    variables: css.variables || {}, dynamicVariables: css.dynamicVariables || {},
    keyframes: {}, animations: [], unsupported: [], scripts: [], assets: []
  };
}

test('JS 布局回退：fixed 忽略 positioned 祖先、视口右下定位；transform 祖先作为包含块', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  layoutTree(root, { width: 800, height: 600 });
  const pinA = root.querySelector('#pin-a');
  const cardB = root.querySelector('#card-b');
  const pinB = root.querySelector('#pin-b');
  assert.deepEqual([pinA.layout.x, pinA.layout.y, pinA.layout.w, pinA.layout.h], [660, 516, 120, 64]);
  assert.deepEqual([cardB.layout.x, cardB.layout.y, cardB.layout.w, cardB.layout.h], [24, 208, 360, 200]);
  assert.deepEqual([pinB.layout.x, pinB.layout.y, pinB.layout.w, pinB.layout.h], [240, 320, 120, 64]);
});
