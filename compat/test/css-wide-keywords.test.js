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

function fixture(buttonColor) {
  return {
    version: 1,
    game: 'css-wide-keywords',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body',
      id: '',
      classes: [],
      attrs: {},
      text: null,
      style: { color: 'rgb(242, 247, 239)' },
      children: [{
        tag: 'button',
        id: 'level',
        classes: [],
        attrs: {},
        text: null,
        style: {},
        children: [{ tag: 'strong', id: 'title', classes: [], attrs: {}, text: '第一关', style: {}, children: [] }]
      }]
    },
    rules: [{ selector: 'button', specificity: [0, 0, 1], order: 1, style: { color: buttonColor } }],
    unsupported: [],
    scripts: [],
    assets: []
  };
}

function booted(buttonColor = 'inherit') {
  return boot({ platform: fakePlatform(), compiled: fixture(buttonColor), installGlobals: false });
}

// 羊了个羊的 `button { color: inherit }`：选中关卡后 renderMenu() 重建按钮，
// 旧实现把字面量 "inherit" 留在级联里，画笔交给 canvas 后被忽略，文字沿用
// 上一个图形的 fillStyle，浅色牌面文字会随机变黑。
test('color: inherit 解析成父级颜色，不留字面 keyword', () => {
  const { root } = booted('inherit');
  const button = root.querySelector('#level');
  const strong = root.querySelector('#title');

  assert.equal(layoutStyleOf(button).color, 'rgb(242, 247, 239)');
  assert.equal(layoutStyleOf(strong).color, 'rgb(242, 247, 239)');
});

test('color: initial 回到初始颜色', () => {
  const { root } = booted('initial');
  assert.equal(layoutStyleOf(root.querySelector('#level')).color, '#000');
});

test('color: unset 对继承属性等价于 inherit', () => {
  const { root } = booted('unset');
  assert.equal(layoutStyleOf(root.querySelector('#level')).color, 'rgb(242, 247, 239)');
});
