import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';
import { layoutStyleOf } from '../src/ui/tree.js';

function fakePlatform(width = 1000, height = 900) {
  const noop = () => {};
  return {
    name: 'fake',
    strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: width, windowHeight: height, pixelRatio: 1, pointerCoarse: false }),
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
  body { margin: 0; }
  .box { width: 200px; height: 80px; background: #2a6; padding: 8px; }
  .aside { width: 200px; height: 80px; background: #c33; padding: 8px; }
  .mid { width: 10px; height: 10px; }
  @media (max-width: 980px) {
    .aside { display: none; }
    .box { background: #f80; }
  }
  @media (max-width: 500px) {
    .narrow-only { color: #ff9f43; }
  }
  @media (min-width: 600px) {
    @media (max-width: 1200px) {
      .mid { height: 40px; }
    }
  }
`;

function compiledFixture() {
  const css = compileCSS(CSS, { strict: false, viewport: { width: 800, height: 997 } });
  return {
    version: 1,
    game: 'media-runtime',
    viewport: { width: 800, height: 997 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'box', classes: ['box'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'aside', classes: ['aside'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'mid', classes: ['mid'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'narrow', classes: ['narrow-only'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: css.variables || {},
    dynamicVariables: css.dynamicVariables || {},
    keyframes: {}, animations: [],
    unsupported: [], scripts: [], assets: []
  };
}

const bgColorOf = (style) => (style && style.background && style.background.color) || style.backgroundColor || '';

test('@media 编译保留条件元数据，不按构建视口丢弃规则', () => {
  const css = compileCSS(`
    .box { width: 200px; background: #2a6; }
    @media (max-width: 980px) { .box { background: #f80; } }
    @media (max-width: 500px) { .narrow { color: #ff9f43; } }
    @media (min-width: 600px) { @media (max-width: 1200px) { .mid { height: 40px; } } }
    .lead::before { content: "a"; color: red; }
    @media (max-width: 600px) { .lead::before { content: "b"; } }
  `, { strict: false, viewport: { width: 800, height: 997 } });

  const mediaRules = css.rules.filter((rule) => rule.media);
  assert.equal(mediaRules.length, 3);
  const narrowRule = mediaRules.find((rule) => rule.selector === '.narrow');
  assert.ok(narrowRule, 'max-width:500px 在 800 构建视口下原本会被丢弃，现在必须保留');
  assert.equal(narrowRule.media, '(max-width: 500px)');
  const midRule = mediaRules.find((rule) => rule.selector === '.mid');
  assert.deepEqual(midRule.media, ['(min-width: 600px)', '(max-width: 1200px)']);
  assert.equal(css.rules.filter((rule) => rule.selector === '.box' && rule.media)[0].media, '(max-width: 980px)');
  const baseBox = css.rules.find((rule) => rule.selector === '.box' && !rule.media);
  assert.ok(baseBox && baseBox.order < css.rules.find((rule) => rule.selector === '.box' && rule.media).order, '媒体规则保持源码顺序');
  const mediaPseudo = css.pseudoRules.find((rule) => rule.media);
  assert.ok(mediaPseudo && mediaPseudo.pseudo === '::before' && mediaPseudo.media === '(max-width: 600px)');
});

test('@media 在运行时按实时视口匹配，setViewport 后失效重算', () => {
  const { root, dom } = boot({ platform: fakePlatform(1000, 900), compiled: compiledFixture(), installGlobals: false });
  const box = root.querySelector('#box');
  const aside = root.querySelector('#aside');
  const mid = root.querySelector('#mid');
  const narrow = root.querySelector('#narrow');

  const visibleDisplay = (node) => String(layoutStyleOf(node).display || 'block');

  // 实时视口 1000x900：max-width:980 不命中，基础绿色样式生效。
  assert.equal(bgColorOf(layoutStyleOf(box)), '#2a6');
  assert.notEqual(visibleDisplay(aside), 'none');
  assert.equal(String(layoutStyleOf(mid).height), '40');
  assert.notEqual(layoutStyleOf(narrow).color, '#ff9f43');
  assert.equal(dom.window.matchMedia('(max-width: 980px)').matches, false);

  // 缩到 800：max-width:980 命中，盒子变橙、aside 隐藏；窗口媒体查询同步。
  dom.setViewport({ width: 800, height: 900 });
  assert.equal(bgColorOf(layoutStyleOf(box)), '#f80');
  assert.equal(visibleDisplay(aside), 'none');
  assert.equal(dom.getComputedStyle(aside).display, 'none');
  assert.equal(String(layoutStyleOf(mid).height), '40');
  assert.equal(dom.window.matchMedia('(max-width: 980px)').matches, true);
  assert.ok(root.dirty && root.dirty.layout, '媒体命中变化后要标布局源');

  // 480：再叠加 max-width:500 的规则，嵌套媒体 (min-width:600) 不再命中。
  dom.setViewport({ width: 480, height: 900 });
  assert.equal(bgColorOf(layoutStyleOf(box)), '#f80');
  assert.equal(visibleDisplay(aside), 'none');
  assert.equal(layoutStyleOf(narrow).color, '#ff9f43');
  assert.equal(String(layoutStyleOf(mid).height), '10');

  // 1400x900：所有 max-width 规则失效，基础样式恢复且 aside 显示。
  dom.setViewport({ width: 1400, height: 900 });
  assert.equal(bgColorOf(layoutStyleOf(box)), '#2a6');
  assert.notEqual(visibleDisplay(aside), 'none');
  assert.notEqual(layoutStyleOf(narrow).color, '#ff9f43');
  assert.equal(String(layoutStyleOf(mid).height), '10');
  assert.equal(dom.window.matchMedia('(max-width: 980px)').matches, false);
});
