import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';

function fakePlatform() {
  const noop = () => {};
  return {
    name: 'fake', strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}), getStorageSync: () => '', setStorageSync: noop, removeStorageSync: noop,
    onTouchStart: noop, onTouchMove: noop, onTouchEnd: noop, onShow: noop, onHide: noop,
    now: () => 0, raf: () => 1, caf: noop
  };
}

function fixture() {
  return {
    version: 1, game: 'dirty-layout', viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
      { tag: 'button', id: 'plain', classes: ['btn'], attrs: {}, text: null, style: {}, children: [] }
    ] },
    rules: [
      // 只改绘制属性：hover 不该触发整树重排。
      { selector: '.btn.hover', specificity: [0, 2, 0], order: 1, style: { backgroundColor: 'rgb(2,2,2)' } },
      // 改几何：必须标脏 layout。
      { selector: '.wide', specificity: [0, 1, 0], order: 2, style: { width: '200px' } }
    ],
    unsupported: [], scripts: [], assets: []
  };
}

test('纯绘制类的切换不标 layout', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const el = root.querySelector('#plain');
  root.clearDirty();
  el.classList.add('hover');
  assert.equal(root.dirty.layout, false);
  assert.equal(root.dirty.paint, true);
});

test('布局类的切换仍标 layout', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const el = root.querySelector('#plain');
  root.clearDirty();
  el.classList.add('wide');
  assert.equal(root.dirty.layout, true);
});
