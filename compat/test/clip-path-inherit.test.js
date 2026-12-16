import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';
import { layoutStyleOf, syncPseudoElements } from '../src/ui/tree.js';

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

// clash-royale .btn / .btn::before 的真实写法：宿主写 polygon，伪元素写 clip-path: inherit。
const POLYGON = 'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)';
const CSS = `
  .btn { clip-path: ${POLYGON}; }
  .btn::before { content: ""; clip-path: inherit; }
`;

function compiled() {
  const css = compileCSS(CSS);
  return {
    version: 1,
    game: 'clip-path-inherit',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'button', id: 'btn', classes: ['btn'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: {}, dynamicVariables: {}, keyframes: {},
    unsupported: [], scripts: [], assets: []
  };
}

test('::before 的 clip-path: inherit 解析为宿主 polygon，不留字面 keyword', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: compiled(), installGlobals: false });
  syncPseudoElements(root);
  const btn = root.querySelector('#btn');
  const before = (btn._children || []).find((child) => child._pseudo === '::before');
  assert.ok(before, '::before 生成盒应已物化');
  assert.equal(layoutStyleOf(btn).clipPath, POLYGON);
  assert.equal(layoutStyleOf(before).clipPath, POLYGON);
});
