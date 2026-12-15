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
        },
        { tag: 'div', id: 'shorthand', classes: ['shorthand'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: [
      { selector: '.btn', specificity: [0, 1, 0], order: 1, style: { backgroundColor: 'rgb(1, 1, 1)', boxShadow: 'base', border: '1px solid var(--line)' } },
      { selector: '.btn.hover', specificity: [0, 2, 0], order: 2, style: { backgroundColor: 'rgb(2, 2, 2)', boxShadow: 'hover', borderTopColor: 'rgb(2, 2, 3)' } },
      { selector: '.btn.hover', specificity: [0, 2, 0], order: 3, important: true, style: { color: 'rgb(3, 3, 3)' } },
      { selector: '.shorthand', specificity: [0, 1, 0], order: 4, style: { padding: 'var(--pad)', margin: 'var(--margin)', gap: 'var(--gap)', font: 'var(--font)' } }
    ],
    variables: {
      '--line': 'rgb(1, 2, 3)',
      '--pad': '4px 6px',
      '--margin': '1px 2px 3px 4px',
      '--gap': '3px 5px',
      '--font': '700 12px/18px Arial'
    },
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

test('var() 的 border 简写在运行时展开，且按规则顺序被长属性覆盖', () => {
  const { root } = booted();
  const el = root.querySelector('#plain');

  let style = layoutStyleOf(el);
  assert.equal(style.borderTopWidth, 1);
  assert.equal(style.borderTopStyle, 'solid');
  assert.equal(style.borderTopColor, 'rgb(1, 2, 3)');

  // 后面的 .btn.hover 长属性必须压过 base 里 border 简写展开出的颜色。
  el.classList.add('hover');
  style = layoutStyleOf(el);
  assert.equal(style.borderTopWidth, 1, 'hover 只改颜色，宽度仍来自 base 的 border 简写');
  assert.equal(style.borderTopColor, 'rgb(2, 2, 3)');
  el.classList.remove('hover');

  // 运行时改自定义属性后，raw var() 简写要重新展开。
  el.style.setProperty('--line', 'rgb(8, 9, 10)');
  style = layoutStyleOf(el);
  assert.equal(style.borderTopWidth, 1);
  assert.equal(style.borderTopColor, 'rgb(8, 9, 10)');

  // 运行时直接写 border 简写也要展开成布局读的长属性。
  el.style.border = '2px dashed rgb(5, 6, 7)';
  style = layoutStyleOf(el);
  assert.equal(style.borderTopWidth, 2);
  assert.equal(style.borderTopStyle, 'dashed');
  assert.equal(style.borderTopColor, 'rgb(5, 6, 7)');
});

test('var() 的 box / gap / font 简写在运行时展开', () => {
  const { root } = booted();
  const el = root.querySelector('#shorthand');
  let style = layoutStyleOf(el);

  assert.equal(style.paddingTop, 4);
  assert.equal(style.paddingRight, 6);
  assert.equal(style.paddingBottom, 4);
  assert.equal(style.paddingLeft, 6);
  assert.equal(style.marginTop, 1);
  assert.equal(style.marginRight, 2);
  assert.equal(style.marginBottom, 3);
  assert.equal(style.marginLeft, 4);
  assert.equal(style.rowGap, 3);
  assert.equal(style.columnGap, 5);
  assert.equal(style.fontWeight, 700);
  assert.equal(style.fontSize, 12);
  assert.equal(style.fontFamily, 'Arial');
  assert.equal(style.lineHeight, '18px');

  el.style.setProperty('--pad', '8px 10px');
  style = layoutStyleOf(el);
  assert.equal(style.paddingTop, 8);
  assert.equal(style.paddingRight, 10);
});

test('!important 规则压过内联', () => {
  const { root } = booted();
  const el = root.querySelector('#plain');

  el.classList.add('hover');
  el.style.color = 'rgb(4, 4, 4)';

  assert.equal(layoutStyleOf(el).color, 'rgb(3, 3, 3)');
});
