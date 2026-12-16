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
    version: 1, game: 'style-noop-skip', viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        el('div', 'bar', [], [el('i', 'seg1'), el('i', 'seg2')]),
        el('div', 'box', ['base']),
        el('div', 'bg', [])
      ]
    },
    rules: [
      { selector: '.base', specificity: [0, 1, 0], order: 1, style: { color: 'rgb(1, 1, 1)', width: '100px' } },
      { selector: '.active', specificity: [0, 1, 0], order: 2, style: { color: 'rgb(2, 2, 2)', width: '140px' } }
    ],
    unsupported: [], scripts: [], assets: []
  };
}

function booted() { return boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false }); }
const clean = (node) => { node.dirty.paint = false; node.dirty.layout = false; node._paintSource = false; };

test('自定义属性同值重复写不标脏、不丢计算样式缓存；值变化后仍失效', () => {
  const { root } = booted();
  const seg = root.querySelector('#seg1');
  seg.style.setProperty('--p', '0.5');
  assert.equal(seg.dirty.paint, true);
  assert.equal(layoutStyleOf(seg)['--p'], '0.5');
  clean(seg);
  const cached = seg._computed;
  assert.ok(cached);
  // 同值重复写：空操作（不标脏、不失效 _computed）。
  seg.style.setProperty('--p', '0.5');
  assert.equal(seg.dirty.paint, false);
  assert.equal(seg._paintSource, false);
  assert.equal(seg._computed, cached);
  // 不同值：仍正常标脏并失效缓存。
  seg.style.setProperty('--p', '0.75');
  assert.equal(seg.dirty.paint, true);
  assert.equal(seg._computed, null);
  assert.equal(layoutStyleOf(seg)['--p'], '0.75');
});

test('非过渡普通键同值重复写不标脏；值变化仍触发 layout', () => {
  const { root } = booted();
  const box = root.querySelector('#box');
  assert.equal(layoutStyleOf(box).width, '100px');
  box.style.width = '140px';
  assert.equal(box.dirty.layout, true);
  assert.equal(layoutStyleOf(box).width, '140px');
  clean(box);
  const cached = box._computed;
  box.style.width = '140px';
  assert.equal(box.dirty.layout, false);
  assert.equal(box.dirty.paint, false);
  assert.equal(box._computed, cached);
  box.style.width = '160px';
  assert.equal(box.dirty.layout, true);
  assert.equal(box._computed, null);
  assert.equal(layoutStyleOf(box).width, '160px');
});

test('boot 期规则拍平键写同值仍转为真内联（与浏览器一致）', () => {
  const { root } = booted();
  const box = root.querySelector('#box');
  assert.equal(box._bootRuleKeys?.has('color'), true);
  assert.equal(layoutStyleOf(box).color, 'rgb(1, 1, 1)');
  // 写入与拍平值相同的字符串：仍是作者内联，之后 .active 规则压不过它。
  box.style.color = 'rgb(1, 1, 1)';
  assert.equal(box._bootRuleKeys.has('color'), false);
  box.className = 'base active';
  assert.equal(layoutStyleOf(box).color, 'rgb(1, 1, 1)');
});

test('background/backgroundImage 同值重写仍刷新 _inlineBackground 标记', () => {
  const { root } = booted();
  const bg = root.querySelector('#bg');
  bg.style.background = 'url(a.png)';
  assert.equal(bg._inlineBackground, true);
  // 另一个键最后写入非 url 值，标记被覆盖为 false；旧实现靠下一次同值写的 setter 重新置 true。
  bg.style.backgroundImage = 'none';
  assert.equal(bg._inlineBackground, false);
  clean(bg);
  // 同名 background 值未变，但不能因为跳过而把 _inlineBackground 留在 false。
  bg.style.background = 'url(a.png)';
  assert.equal(bg._inlineBackground, true);
  assert.equal(bg.dirty.paint, false);
});

test('过渡键（opacity/transform）同值仍走旧路径，不跳过标脏', () => {
  const { root } = booted();
  const box = root.querySelector('#box');
  box.style.opacity = '0.5';
  layoutStyleOf(box);
  clean(box);
  box.style.opacity = '0.5';
  assert.equal(box.dirty.paint, true);
  assert.equal(box._computed, null);
});

test('开关 __typoraDisableStyleNoopSkip 回退旧行为', () => {
  const { root } = booted();
  const seg = root.querySelector('#seg2');
  seg.style.setProperty('--p', '0.25');
  layoutStyleOf(seg);
  clean(seg);
  globalThis.__typoraDisableStyleNoopSkip = true;
  try {
    seg.style.setProperty('--p', '0.25');
    assert.equal(seg.dirty.paint, true);
    assert.equal(seg._computed, null);
  } finally {
    delete globalThis.__typoraDisableStyleNoopSkip;
  }
});
