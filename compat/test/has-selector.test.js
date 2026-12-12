import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { layoutStyleOf, matches } from '../src/ui/tree.js';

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

const el = (tag, id, classes = [], children = []) => ({ tag, id, classes, attrs: {}, text: null, style: {}, children });

function fixture() {
  return {
    version: 1,
    game: 'has-selector',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        el('div', 'withBadge', ['card'], [el('span', '', ['badge'])]),
        el('div', 'plain', ['card'], []),
        el('div', 'nested', ['card'], [el('div', '', ['inner'], [el('span', '', ['badge'])])]),
        el('p', 'sib', ['sib'], []),
        el('span', '', ['marker']),
        el('div', 'lateHost', ['card'], [el('span', 'lateTarget', [], [])])
      ]
    },
    rules: [
      { selector: '.card:has(.badge)', specificity: [0, 2, 0], order: 1, style: { color: 'rgb(255, 0, 0)' } },
      { selector: 'div:has(> .badge)', specificity: [0, 1, 2], order: 2, style: { backgroundColor: 'rgb(0, 255, 0)' } },
      { selector: '.sib:has(+ .marker)', specificity: [0, 2, 0], order: 3, style: { color: 'rgb(0, 0, 255)' } },
      { selector: '.card:has(.late)', specificity: [0, 2, 0], order: 4, style: { backgroundColor: 'rgb(255, 255, 0)' } }
    ],
    unsupported: [],
    scripts: [],
    assets: []
  };
}

function booted() {
  return boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
}

test(':has(后代) 只命中含目标后代的卡', () => {
  const { root } = booted();
  assert.equal(layoutStyleOf(root.querySelector('#withBadge')).color, 'rgb(255, 0, 0)');
  assert.equal(layoutStyleOf(root.querySelector('#nested')).color, 'rgb(255, 0, 0)', '深层后代也算');
  assert.notEqual(layoutStyleOf(root.querySelector('#plain')).color, 'rgb(255, 0, 0)');
});

test(':has(> 子) 要求直接子级', () => {
  const { root } = booted();
  assert.equal(layoutStyleOf(root.querySelector('#withBadge')).backgroundColor, 'rgb(0, 255, 0)');
  assert.notEqual(layoutStyleOf(root.querySelector('#nested')).backgroundColor, 'rgb(0, 255, 0)', 'badge 在孙级不算子');
});

test(':has(+ 邻接兄弟)', () => {
  const { root } = booted();
  const sib = root.querySelector('#sib');
  assert.equal(layoutStyleOf(sib).color, 'rgb(0, 0, 255)');
  assert.equal(matches(sib, '.sib:has(+ .marker)'), true);
  assert.equal(matches(root.querySelector('#plain'), '.card:has(+ .marker)'), false);
});

test('后代加类后祖先的 :has 结果翻转（祖先失效）', () => {
  const { root } = booted();
  const host = root.querySelector('#lateHost');
  const target = root.querySelector('#lateTarget');
  assert.notEqual(layoutStyleOf(host).backgroundColor, 'rgb(255, 255, 0)', '加类前不匹配');
  target.classList.add('late');
  assert.equal(layoutStyleOf(host).backgroundColor, 'rgb(255, 255, 0)', '后代加类后祖先 :has(.late) 生效');
  target.classList.remove('late');
  assert.notEqual(layoutStyleOf(host).backgroundColor, 'rgb(255, 255, 0)', '移类后回退');
});

test('后代插入子节点后祖先的 :has 结果翻转（结构失效）', () => {
  const dom = booted();
  const root = dom.root;
  const host = root.querySelector('#plain');
  assert.notEqual(layoutStyleOf(host).color, 'rgb(255, 0, 0)');
  const span = dom.dom.document.createElement('span');
  span.classList.add('badge');
  host.appendChild(span);
  assert.equal(layoutStyleOf(host).color, 'rgb(255, 0, 0)', '插入 badge 子节点后 :has(.badge) 生效');
  host.removeChild(span);
  assert.notEqual(layoutStyleOf(host).color, 'rgb(255, 0, 0)', '移除后回退');
});
