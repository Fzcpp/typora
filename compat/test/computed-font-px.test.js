import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';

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
  :root { --ui-scale: 1; }
  html { font-size: calc(clamp(12px, 1.6vh, 36px) * var(--ui-scale)); }
  body { font-size: 1rem; line-height: 1.5; }
  .px { font-size: 22px; line-height: 32px; }
`;

function fixture(viewport) {
  const css = compileCSS(CSS);
  return {
    version: 1,
    game: 'computed-font-px',
    viewport,
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'px', classes: ['px'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: css.variables || {},
    dynamicVariables: css.dynamicVariables || {},
    keyframes: {},
    unsupported: [],
    scripts: [],
    assets: []
  };
}

test('getComputedStyle fontSize/lineHeight report used px without mutating raw computed style', () => {
  for (const [viewport, expectedPx] of [
    [{ width: 1000, height: 900 }, 14.4],
    [{ width: 390, height: 844 }, 13.504]
  ]) {
    const { root, dom } = boot({
      platform: fakePlatform(),
      compiled: fixture(viewport),
      installGlobals: false,
      viewport
    });
    const html = dom.document.documentElement;
    const htmlStyle = dom.getComputedStyle(html);
    assert.equal(htmlStyle.fontSize, expectedPx + 'px');
    assert.equal(htmlStyle.getPropertyValue('font-size'), expectedPx + 'px');
    assert.match(String(html._computed.fontSize), /^calc\(clamp\(12px, 1\.6vh, 36px\)/);
    assert.ok(Math.abs(Number.parseFloat(htmlStyle.lineHeight) - expectedPx * 1.2) < 1e-9);
    assert.equal(htmlStyle.getPropertyValue('line-height'), htmlStyle.lineHeight);

    const bodyStyle = dom.getComputedStyle(dom.document.body);
    assert.equal(bodyStyle.fontSize, expectedPx + 'px');
    assert.ok(Math.abs(Number.parseFloat(bodyStyle.lineHeight) - expectedPx * 1.5) < 1e-9);

    const pxStyle = dom.getComputedStyle(root.querySelector('#px'));
    assert.equal(pxStyle.fontSize, '22px');
    assert.equal(pxStyle.lineHeight, '32px');

    globalThis.__typoraDisableComputedFontPx = true;
    try {
      assert.match(dom.getComputedStyle(html).fontSize, /^calc\(/);
      assert.equal(dom.getComputedStyle(html).lineHeight, '19.2px');
      assert.equal(dom.getComputedStyle(dom.document.body).fontSize, '1rem');
      assert.equal(dom.getComputedStyle(root.querySelector('#px')).fontSize, '22px');
    } finally {
      delete globalThis.__typoraDisableComputedFontPx;
    }
  }
});

// ---- F7: getComputedStyle 门面盒尺寸长度折 px（不改 _computed） ----
const F7_CSS = `
  :root { --pad: 12px; --h: 40vh; }
  .wrap { width: 390px; height: 820px; }
  .b-vh { height: 900px; max-height: 94vh; }
  .b-em { height: 900px; max-height: 40em; font-size: 20px; }
  .b-pct { height: 900px; max-height: 50%; }
  .b-calc { max-height: calc(94vh - 10px); }
  .b-mix { min-height: calc(10vw + 1rem); }
  .b-var { max-height: var(--h); min-height: calc(var(--pad) + 20px); }
  .b-kw { max-height: fit-content; min-height: auto; max-width: none; }
  .b-w { width: 20vw; max-width: calc(30vw - 10px); min-width: 5vw; }
  .b-vminmax { max-height: 10vmin; min-width: 10vmax; }
  .b-pctcalc { max-height: calc(100% - 20px); min-height: calc(50% + 10px); }
`;

function f7Fixture(viewport) {
  const css = compileCSS(F7_CSS);
  const mk = (id, cls) => ({ tag: 'div', id, classes: [cls], attrs: {}, text: null, style: {}, children: [] });
  const wrap = { tag: 'div', id: 'wrap', classes: ['wrap'], attrs: {}, text: null, style: {}, children: [
    mk('b-vh', 'b-vh'), mk('b-em', 'b-em'), mk('b-pct', 'b-pct'), mk('b-calc', 'b-calc'),
    mk('b-mix', 'b-mix'), mk('b-var', 'b-var'), mk('b-kw', 'b-kw'), mk('b-w', 'b-w'),
    mk('b-vminmax', 'b-vminmax'), mk('b-pctcalc', 'b-pctcalc')
  ] };
  return {
    version: 1, game: 'computed-length-px', viewport,
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [wrap] },
    rules: css.rules, pseudoRules: css.pseudoRules,
    variables: css.variables || {}, dynamicVariables: css.dynamicVariables || {},
    keyframes: {}, unsupported: [], scripts: [], assets: []
  };
}

test('getComputedStyle F7 盒尺寸长度（vh/em/rem/vw/vmin/vmax/calc/var）折 px，% 与关键字保留且不改 _computed', () => {
  const viewport = { width: 390, height: 844 };
  const { root, dom } = boot({ platform: fakePlatform(), compiled: f7Fixture(viewport), installGlobals: false, viewport });
  const cs = (id) => dom.getComputedStyle(root.querySelector('#' + id));
  assert.equal(cs('b-vh').maxHeight, '793.36px');
  assert.equal(cs('b-vh').getPropertyValue('max-height'), '793.36px');
  assert.equal(cs('b-em').maxHeight, '800px'); // 40em 按自身字号 20px（非父级 16px）
  assert.equal(cs('b-pct').maxHeight, '50%');
  assert.equal(cs('b-calc').maxHeight, '783.36px');
  assert.equal(cs('b-mix').minHeight, '55px'); // 10vw=39 + 1rem=16
  assert.equal(cs('b-var').maxHeight, '337.6px'); // var(--h)=40vh
  assert.equal(cs('b-var').minHeight, '32px');
  assert.equal(cs('b-kw').maxHeight, 'fit-content');
  assert.equal(cs('b-kw').minHeight, 'auto');
  assert.equal(cs('b-kw').maxWidth, 'none');
  assert.equal(cs('b-w').width, '78px');
  assert.equal(cs('b-w').maxWidth, '107px');
  assert.equal(cs('b-w').minWidth, '19.5px');
  assert.equal(cs('b-vminmax').maxHeight, '39px');
  assert.equal(cs('b-vminmax').minWidth, '84.4px');
  assert.equal(cs('b-pctcalc').maxHeight, 'calc(100% - 20px)');
  assert.equal(cs('b-pctcalc').minHeight, 'calc(50% + 10px)');
  // 共享 _computed 缓存零污染：仍是排版请求使用的原文串/值。
  assert.equal(root.querySelector('#b-vh')._computed.maxHeight, '94vh');
  assert.equal(root.querySelector('#b-em')._computed.maxHeight, '40em');
});

test('getComputedStyle F7 随视口尺寸变化用实时 vw/vh 折算并保留回退开关', () => {
  const viewport = { width: 1000, height: 900 };
  const { root, dom } = boot({ platform: fakePlatform(), compiled: f7Fixture(viewport), installGlobals: false, viewport });
  assert.equal(dom.getComputedStyle(root.querySelector('#b-vh')).maxHeight, '846px'); // 0.94*900
  globalThis.__typoraDisableComputedLengthPx = true;
  try {
    assert.equal(dom.getComputedStyle(root.querySelector('#b-vh')).maxHeight, '94vh');
  } finally {
    delete globalThis.__typoraDisableComputedLengthPx;
  }
  assert.equal(dom.getComputedStyle(root.querySelector('#b-vh')).maxHeight, '846px');
});


test('getComputedStyle F7 对 px 数值/字符串与 height/minWidth/maxWidth 同样规范，伪元素读回不受影响', () => {
  const viewport = { width: 390, height: 844 };
  const { root, dom } = boot({ platform: fakePlatform(), compiled: f7Fixture(viewport), installGlobals: false, viewport });
  const b = root.querySelector('#b-vh');
  const c = dom.getComputedStyle(b);
  assert.equal(c.height, '900px'); // 数值 900 经 PIXEL_PROPS 折 '900px'
  b.style.height = '2rem';
  b.invalidateComputed?.();
  b._computed = null;
  assert.equal(dom.getComputedStyle(b).height, '32px');
  // 伪元素门面不走本盒元素长度折算路径（::before 无规则时 maxHeight 为初始 auto/none）。
  assert.equal(typeof dom.getComputedStyle(b, '::before').maxHeight, 'string');
});

test('getComputedStyle F7 含 % 的数学函数保留原式，纯长度 max() 折 px', () => {
  const viewport = { width: 390, height: 844 };
  const css = compileCSS('.m { max-height: min(50%, 20px); min-height: max(10vw, 30px); }');
  const compiled = { ...f7Fixture(viewport), rules: css.rules, root: { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [{ tag: 'div', id: 'm', classes: ['m'], attrs: {}, text: null, style: {}, children: [] }] } };
  const { root, dom } = boot({ platform: fakePlatform(), compiled, installGlobals: false, viewport });
  const m = dom.getComputedStyle(root.querySelector('#m'));
  assert.equal(m.minHeight, '39px'); // 纯长度 max(10vw, 30px) 无 % 可折 px：max(39, 30) = 39px
  assert.ok(String(m.maxHeight).includes('50%'));
});

// ---- 未声明 min/max 尺寸 computed 初值（Chrome 口径）与声明值/稀疏缓存保护 ----
function minMaxFixture(viewport) {
  const css = compileCSS(`
    .ab { position: absolute; }
    .fx { display: flex; }
    .gr { display: grid; }
    .d1 { max-height: 94vh; min-width: 50%; max-width: 30vw; min-height: 12px; }
    .d2 { max-height: none; min-width: auto; }
  `);
  const leaf = (tag, id, cls = []) => ({ tag, id, classes: cls, attrs: {}, text: null, style: {}, children: [] });
  return {
    version: 1, game: 'minmax-init', viewport,
    html: { lang: 'zh-CN', title: 'mm', bodyClass: '' },
    root: { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
      leaf('div', 'blk'), leaf('div', 'ab', ['ab']), leaf('span', 'inl'),
      { ...leaf('div', 'fxp', ['fx']), children: [leaf('div', 'fi')] },
      { ...leaf('div', 'gcp', ['gr']), children: [leaf('div', 'gi')] },
      leaf('div', 'd1', ['d1']), leaf('div', 'd2', ['d2'])
    ] },
    rules: css.rules, pseudoRules: css.pseudoRules,
    variables: {}, dynamicVariables: {}, keyframes: {}, unsupported: [], scripts: [], assets: []
  };
}

test('未声明 min/max 在 getComputedStyle 门面读 Chrome 初值：block/abs/inline min 0px、flex/grid item min auto、max 恒 none', () => {
  const viewport = { width: 390, height: 844 };
  const { root, dom } = boot({ platform: fakePlatform(), compiled: minMaxFixture(viewport), installGlobals: false, viewport });
  for (const id of ['blk', 'ab', 'inl']) {
    const cs = dom.getComputedStyle(root.querySelector('#' + id));
    assert.deepEqual([cs.minHeight, cs.minWidth, cs.maxHeight, cs.maxWidth], ['0px', '0px', 'none', 'none'], id + ' 初值');
  }
  for (const id of ['fi', 'gi']) {
    const cs = dom.getComputedStyle(root.querySelector('#' + id));
    assert.deepEqual([cs.minHeight, cs.minWidth, cs.maxHeight, cs.maxWidth], ['auto', 'auto', 'none', 'none'], id + ' flex/grid item min 为 auto');
    assert.equal(cs.getPropertyValue('min-height'), 'auto');
    assert.equal(cs.getPropertyValue('max-height'), 'none');
  }
});

test('声明了的 min/max 与混合初值互不影响（94vh 折 px、% 保留、none/auto 原样），_computed 稀疏不被污染', () => {
  const viewport = { width: 390, height: 844 };
  const { root, dom } = boot({ platform: fakePlatform(), compiled: minMaxFixture(viewport), installGlobals: false, viewport });
  const d1 = root.querySelector('#d1'), c1 = dom.getComputedStyle(d1);
  assert.equal(c1.maxHeight, '793.36px');
  assert.equal(c1.minWidth, '50%');
  assert.equal(c1.maxWidth, '117px'); // 30vw = 117px（沿用 #264 折 px 规则）
  assert.equal(c1.minHeight, '12px');
  const d2 = root.querySelector('#d2'), c2 = dom.getComputedStyle(d2);
  assert.equal(c2.maxHeight, 'none');
  assert.equal(c2.minWidth, 'auto');
  assert.equal(c2.minHeight, '0px'); // 未声明那一项仍取初值
  assert.equal(c2.maxWidth, 'none');
  // _computed 共享缓存不被补值污染
  const blk = root.querySelector('#blk');
  dom.getComputedStyle(blk).minHeight;
  assert.equal(Object.prototype.hasOwnProperty.call(blk._computed, 'minHeight'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(blk._computed, 'maxHeight'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(d2._computed, 'minHeight'), false);
});

test('flex item 显式声明 min-height/min-width 时长手值优先于 item 默认 auto 初值', () => {
  const viewport = { width: 390, height: 844 };
  const base = minMaxFixture(viewport);
  const css = compileCSS('.fxi-m { display:flex; } .fxi-m > div { min-height: 20px; min-width: 30px; max-height: 60px; }');
  base.rules = css.rules;
  base.root = { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [{ tag: 'div', id: 'p', classes: ['fxi-m'], attrs: {}, text: null, style: {}, children: [{ tag: 'div', id: 'c', classes: [], attrs: {}, text: null, style: {}, children: [] }] }] };
  const { root, dom } = boot({ platform: fakePlatform(), compiled: base, installGlobals: false, viewport });
  const c = dom.getComputedStyle(root.querySelector('#c'));
  assert.deepEqual([c.minHeight, c.minWidth, c.maxHeight, c.maxWidth], ['20px', '30px', '60px', 'none']);
});


