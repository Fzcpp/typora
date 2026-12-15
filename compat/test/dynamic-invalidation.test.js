import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { layoutStyleOf } from '../src/ui/tree.js';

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

const el = (tag, id, classes = [], children = []) => ({ tag, id, classes, attrs: {}, text: null, style: {}, children });

function fixture() {
  return {
    version: 1, game: 'dynamic-invalidation', viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        el('div', 'box', ['base']),
        el('div', 'wrap', ['wrap'], [el('span', '', ['child'])]),
        el('ul', 'list', ['list'], [el('li', 'first', ['first']), el('li', 'second', ['second'])]),
        el('div', 'attrHost', ['attrHost'], [el('span', 'attrTarget', ['target'])]),
        el('div', 'specialBox', ['base'])
      ]
    },
    rules: [
      { selector: '.base', specificity: [0, 1, 0], order: 1, style: { color: 'rgb(1, 1, 1)', width: '100px' } },
      { selector: '.active', specificity: [0, 1, 0], order: 2, style: { color: 'rgb(2, 2, 2)', width: '140px' } },
      { selector: '#specialBox', specificity: [1, 0, 0], order: 3, style: { backgroundColor: 'rgb(3, 3, 3)' } },
      { selector: '[data-mode="on"]', specificity: [0, 1, 0], order: 4, style: { color: 'rgb(4, 4, 4)' } },
      { selector: '.wrap:has(.child)', specificity: [0, 2, 0], order: 5, style: { borderColor: 'rgb(5, 5, 5)' } },
      { selector: '.list > li:first-child', specificity: [0, 2, 1], order: 6, style: { color: 'rgb(6, 6, 6)' } },
      { selector: '.attrHost[data-state="on"] .target', specificity: [0, 3, 0], order: 7, style: { width: '160px' } },
      { selector: '.list > li + li', specificity: [0, 1, 1], order: 8, style: { backgroundColor: 'rgb(7, 7, 7)' } },
      { selector: '.hide', specificity: [0, 1, 0], order: 9, style: { display: 'none' } }
    ],
    unsupported: [], scripts: [], assets: []
  };
}

function booted() { return boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false }); }
const widthOf = (node) => Number.parseFloat(String(layoutStyleOf(node).width || ''));

test('class API 变化后计算样式失效：className / classList / setAttribute', () => {
  const { root } = booted();
  const box = root.querySelector('#box');
  assert.equal(layoutStyleOf(box).color, 'rgb(1, 1, 1)');
  box.className = 'base active';
  assert.equal(layoutStyleOf(box).color, 'rgb(2, 2, 2)');
  assert.equal(widthOf(box), 140);
  box.classList.remove('active');
  assert.equal(layoutStyleOf(box).color, 'rgb(1, 1, 1)');
  box.classList.add('active');
  assert.equal(layoutStyleOf(box).color, 'rgb(2, 2, 2)');
  box.classList.toggle('active', false);
  assert.equal(layoutStyleOf(box).color, 'rgb(1, 1, 1)');
  box.classList.replace('base', 'active');
  assert.equal(layoutStyleOf(box).color, 'rgb(2, 2, 2)');
  box.setAttribute('class', 'base');
  assert.equal(layoutStyleOf(box).color, 'rgb(1, 1, 1)');
  box.removeAttribute('class');
  assert.notEqual(layoutStyleOf(box).color, 'rgb(2, 2, 2)');
});

test('id / data 属性变化后计算样式失效', () => {
  const { root } = booted();
  const box = root.querySelector('#box');
  // 直接 `el.id = ...` 的样式失效由动态门的 id-property-selector-style 用例负责：
  // 当前 id setter 只打了选择器缓存，计算样式缓存仍是旧的，已单独暴露给后续修复。
  box.setAttribute('id', 'specialBox');
  assert.equal(layoutStyleOf(box).backgroundColor, 'rgb(3, 3, 3)');
  box.setAttribute('id', 'box');
  assert.notEqual(layoutStyleOf(box).backgroundColor, 'rgb(3, 3, 3)');
  box.removeAttribute('id');
  assert.notEqual(layoutStyleOf(box).backgroundColor, 'rgb(3, 3, 3)');
  box.setAttribute('data-mode', 'on');
  assert.equal(layoutStyleOf(box).color, 'rgb(4, 4, 4)');
  box.removeAttribute('data-mode');
  assert.notEqual(layoutStyleOf(box).color, 'rgb(4, 4, 4)');
});

test('祖先属性与后代类变化都触发后代计算样式失效', () => {
  const { root } = booted();
  const host = root.querySelector('#attrHost');
  const target = root.querySelector('#attrTarget');
  host.setAttribute('data-state', 'on');
  assert.equal(widthOf(target), 160);
  host.setAttribute('data-state', 'off');
  assert.notEqual(widthOf(target), 160);
  const wrap = root.querySelector('#wrap');
  assert.equal(layoutStyleOf(wrap).borderColor, 'rgb(5, 5, 5)');
  const child = wrap.querySelector('.child');
  child.classList.add('late');
  child.classList.remove('child');
  assert.notEqual(layoutStyleOf(wrap).borderColor, 'rgb(5, 5, 5)');
  child.classList.add('child');
  assert.equal(layoutStyleOf(wrap).borderColor, 'rgb(5, 5, 5)');
});

test('结构变化后 :first-child / 相邻兄弟样式失效', () => {
  const dom = booted();
  const root = dom.root;
  const list = root.querySelector('#list');
  const second = root.querySelector('#second');
  assert.notEqual(layoutStyleOf(second).color, 'rgb(6, 6, 6)');
  const newFirst = dom.dom.document.createElement('li');
  newFirst.className = 'newFirst'; newFirst.textContent = 'new';
  list.insertBefore(newFirst, list.firstChild);
  assert.equal(layoutStyleOf(newFirst).color, 'rgb(6, 6, 6)', '新节点成为 :first-child');
  assert.notEqual(layoutStyleOf(second).color, 'rgb(6, 6, 6)', '原第二个节点不再命中 first-child');
  list.removeChild(newFirst);
  assert.equal(layoutStyleOf(root.querySelector('#first')).color, 'rgb(6, 6, 6)');
});

test('内联 layout 属性与隐藏类切换触发对应样式更新', () => {
  const { root } = booted();
  const box = root.querySelector('#box');
  box.style.setProperty('width', '222px');
  assert.equal(widthOf(box), 222);
  box.style.setProperty('color', 'rgb(9, 9, 9)');
  assert.equal(layoutStyleOf(box).color, 'rgb(9, 9, 9)');
  box.style.removeProperty('width');
  assert.equal(widthOf(box), 100);
  box.classList.add('hide');
  assert.equal(layoutStyleOf(box).display, 'none');
  box.classList.remove('hide');
  assert.notEqual(layoutStyleOf(box).display, 'none');
});
