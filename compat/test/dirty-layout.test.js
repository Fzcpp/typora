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
      { selector: '.wide', specificity: [0, 1, 0], order: 2, style: { width: '200px' } },
      // 字体/行高也改变度量与几何（旧手写集合漏掉的 B-P1-3 类型）。
      { selector: '.fonty', specificity: [0, 1, 0], order: 3, style: { fontSize: '23px', lineHeight: '31px' } }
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

test('字体/行高类切换标 layout', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const el = root.querySelector('#plain');
  root.clearDirty();
  el.classList.add('fonty');
  assert.equal(root.dirty.layout, true);
});

test('内联字体/网格属性写标 layout', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const el = root.querySelector('#plain');
  for (const [key, value] of [['fontSize', '21px'], ['lineHeight', '1.4'], ['flexBasis', '40px'], ['gridTemplateColumns', '1fr 2fr'], ['rowGap', '8px']]) {
    root.clearDirty();
    el.style[key] = value;
    assert.equal(root.dirty.layout, true, key + ' 应标 layout');
  }
});

test('removeProperty 布局属性标 layout、绘制属性只标 paint', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const el = root.querySelector('#plain');
  el.style.width = '100px';
  root.clearDirty();
  el.style.removeProperty('width');
  assert.equal(root.dirty.layout, true);
  assert.equal(root.dirty.paint, true);
  el.style.color = 'red';
  root.clearDirty();
  el.style.removeProperty('color');
  assert.equal(root.dirty.layout, false);
  assert.equal(root.dirty.paint, true);
});

test('removeAttribute 与 setAttribute 一样标 layout', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const el = root.querySelector('#plain');
  el.setAttribute('title', 'x');
  root.clearDirty();
  el.removeAttribute('title');
  assert.equal(root.dirty.layout, true);
});

test('简单选择器缓存随 class/id/结构变化失效', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const el = root.querySelector('#plain');
  assert.equal(root.querySelectorAll('.btn').length, 1);
  assert.equal(root.querySelectorAll('.btn')[0], el);
  el.classList.add('extra');
  assert.equal(root.querySelectorAll('.extra')[0], el);
  el.id = 'renamed';
  assert.equal(root.querySelector('#plain'), null);
  assert.equal(root.querySelector('#renamed'), el);
  root.textContent = 'gone';
  assert.equal(root.querySelector('#renamed'), null);
  root.appendChild(el);
  assert.equal(root.querySelector('#renamed'), el);
});

test('querySelectorAll 不向调用方暴露缓存数组', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const first = root.querySelectorAll('.btn');
  assert.equal(first.length, 1);
  first.length = 0;
  assert.equal(root.querySelectorAll('.btn').length, 1);
});
