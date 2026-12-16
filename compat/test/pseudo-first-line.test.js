import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';
import { firstLineStyleOf, layoutStyleOf } from '../src/ui/tree.js';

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

const CSS = `
  .lead { color: #8fa3b8; font-size: 22px; line-height: 32px; }
  .lead::first-line { color: #ff9f43; font-size: 36px; line-height: 46px; font-weight: 700; }
`;

function compiled() {
  const css = compileCSS(CSS);
  return {
    version: 1,
    game: 'pseudo-first-line',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'p', id: 'lead', classes: ['lead'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'plain', classes: [], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: {}, dynamicVariables: {}, keyframes: {},
    unsupported: [], scripts: [], assets: []
  };
}

test('::first-line 规则进入编译产物且不再报 @pseudo', () => {
  const css = compileCSS(CSS);
  const firstLine = css.pseudoRules.filter((rule) => rule.pseudo === '::first-line');
  assert.equal(firstLine.length, 1);
  assert.equal(firstLine[0].selector, '.lead');
  assert.deepEqual(firstLine[0].specificity, [0, 1, 1], '::first-line 计入标签级优先级');
  assert.equal(firstLine[0].style.fontSize, 36);
  assert.equal(firstLine[0].style.fontWeight, '700');
  assert.equal(firstLine[0].style.lineHeight, 46);
  assert.equal(firstLine[0].style.color, '#ff9f43');
  assert.ok(!css.diagnostics.some((entry) => entry.category === 'at-rule' && /first-line/.test(String(entry.selector || '') + String(entry.message || ''))));
});

test('运行时 ::first-line 计算样式继承宿主并叠加首行规则', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: compiled(), installGlobals: false });
  const lead = root.querySelector('#lead');
  const plain = root.querySelector('#plain');

  const base = layoutStyleOf(lead);
  assert.equal(String(base.fontSize), '22');
  assert.equal(String(base.lineHeight), '32');

  const first = firstLineStyleOf(lead);
  assert.ok(first, '命中 ::first-line 规则时应返回首行计算样式');
  assert.equal(first.color, '#ff9f43');
  assert.equal(String(first.fontSize), '36');
  assert.equal(String(first.lineHeight), '46');
  assert.equal(String(first.fontWeight), '700');
  assert.equal(first.fontFamily, base.fontFamily, '未覆盖的属性继承宿主计算值');

  assert.equal(firstLineStyleOf(plain), null, '没有规则的节点走快路径');

  const shimFirst = dom.getComputedStyle(lead, '::first-line');
  assert.equal(shimFirst.fontSize, '36px');
  assert.equal(shimFirst.fontWeight, '700');
  assert.equal(shimFirst.color, '#ff9f43');
  const shimPlain = dom.getComputedStyle(plain, '::first-line');
  assert.equal(shimPlain.fontSize, dom.getComputedStyle(plain).fontSize, '无规则时与宿主一致');
});
