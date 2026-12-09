import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { layoutStyleOf } from '../src/ui/tree.js';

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

// 编译产物把 `:hover` 改写成 `.hover`（见 src/css/compile.js），所以运行时「悬浮」
// 就是给节点加一个类。规则派生值在 boot 期会被拍平进 node.style；这里考的是
// **运行时级联能不能压过那份拍平值**。
function fixture() {
  return {
    version: 1,
    game: 'cascade-runtime',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'button', id: 'plain', classes: ['btn'], attrs: {}, text: null, style: {}, children: [] },
        {
          tag: 'button', id: 'authored', classes: ['btn'], attrs: {}, text: null,
          style: { backgroundColor: 'rgb(9, 9, 9)' }, children: []
        }
      ]
    },
    rules: [
      { selector: '.btn', specificity: [0, 1, 0], order: 1, style: { backgroundColor: 'rgb(1, 1, 1)', boxShadow: 'base' } },
      { selector: '.btn.hover', specificity: [0, 2, 0], order: 2, style: { backgroundColor: 'rgb(2, 2, 2)', boxShadow: 'hover' } },
      { selector: '.btn.hover', specificity: [0, 2, 0], order: 3, important: true, style: { color: 'rgb(3, 3, 3)' } }
    ],
    unsupported: [],
    scripts: [],
    assets: []
  };
}

function booted() {
  return boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
}

test('运行时加类能压过 boot 期规则派生的值（hover 变色/换阴影）', () => {
  const { root } = booted();
  const el = root.querySelector('#plain');

  assert.equal(layoutStyleOf(el).backgroundColor, 'rgb(1, 1, 1)');
  assert.equal(layoutStyleOf(el).boxShadow, 'base');

  el.classList.add('hover');

  assert.equal(layoutStyleOf(el).backgroundColor, 'rgb(2, 2, 2)', '悬浮后的背景来自 .btn.hover');
  assert.equal(layoutStyleOf(el).boxShadow, 'hover', '悬浮后的阴影来自 .btn.hover');

  el.classList.remove('hover');
  assert.equal(layoutStyleOf(el).backgroundColor, 'rgb(1, 1, 1)', '移开后回到基础规则');
});

test('作者内联仍然压过运行时级联', () => {
  const { root } = booted();
  const el = root.querySelector('#authored');

  el.classList.add('hover');

  assert.equal(layoutStyleOf(el).backgroundColor, 'rgb(9, 9, 9)', 'HTML 上的 style 属性不该被 hover 规则改掉');
});

test('运行时写的内联仍然压过级联', () => {
  const { root } = booted();
  const el = root.querySelector('#plain');

  el.classList.add('hover');
  el.style.backgroundColor = 'rgb(7, 7, 7)';

  assert.equal(layoutStyleOf(el).backgroundColor, 'rgb(7, 7, 7)');
});

test('!important 规则压过内联', () => {
  const { root } = booted();
  const el = root.querySelector('#plain');

  el.classList.add('hover');
  el.style.color = 'rgb(4, 4, 4)';

  assert.equal(layoutStyleOf(el).color, 'rgb(3, 3, 3)');
});
