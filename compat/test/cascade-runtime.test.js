import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { layoutStyleOf, matches, setActiveRules, resolveComputedStyle, UINode } from '../src/ui/tree.js';
import { compileCSS } from '../src/css/compile.js';
import { createInput } from '../src/ui/events.js';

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

test('var() 的 border-color 长写展开到四条边，压过先前 border 简写（PAT-15）', () => {
  const compiled = {
    version: 1,
    game: 'border-longhand-var',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'card', classes: ['help-card'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: [
      { selector: '.help-card', specificity: [0, 1, 0], order: 1, style: { border: '1px solid var(--line)' } },
      { selector: '.help-card', specificity: [0, 1, 0], order: 2, style: { borderColor: 'var(--royal-line-soft)' } },
      { selector: '.help-card', specificity: [0, 1, 0], order: 3, style: { borderWidth: 'var(--bw)' } },
      { selector: '.help-card', specificity: [0, 1, 0], order: 4, style: { borderStyle: 'var(--bs)' } }
    ],
    variables: {
      '--line': 'rgba(174, 208, 235, .14)',
      '--royal-line-soft': 'rgba(244, 196, 77, .16)',
      '--bw': '2px 4px',
      '--bs': 'dashed'
    },
    unsupported: [], scripts: [], assets: []
  };
  const { root } = boot({ platform: fakePlatform(), compiled, installGlobals: false });
  const el = root.querySelector('#card');
  const style = layoutStyleOf(el);
  assert.equal(style.borderColor, 'rgba(244, 196, 77, .16)');
  assert.equal(style.borderTopColor, 'rgba(244, 196, 77, .16)');
  assert.equal(style.borderRightColor, 'rgba(244, 196, 77, .16)');
  assert.equal(style.borderBottomColor, 'rgba(244, 196, 77, .16)');
  assert.equal(style.borderLeftColor, 'rgba(244, 196, 77, .16)');
  assert.equal(style.borderTopWidth, 2);
  assert.equal(style.borderRightWidth, 4);
  assert.equal(style.borderBottomWidth, 2);
  assert.equal(style.borderLeftWidth, 4);
  assert.equal(style.borderTopStyle, 'dashed');
  assert.equal(style.borderLeftStyle, 'dashed');
  // 运行时改元素变量：新颜色仍需覆盖四条边
  el.style.setProperty('--royal-line-soft', 'rgba(1, 2, 3, .5)');
  const updated = layoutStyleOf(el);
  assert.equal(updated.borderTopColor, 'rgba(1, 2, 3, .5)');
  assert.equal(updated.borderLeftColor, 'rgba(1, 2, 3, .5)');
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

// ---- :focus-visible 输入模态 / :focus-within / 卡牌取消选中回归 ----

const FOCUS_BASE_TRANSFORM = 'translateY(2px) rotate(-3deg) scale(1)';
const FOCUS_SELECTED_TRANSFORM = 'translateY(-16px) rotate(0deg) scale(1.05)';
const FOCUS_VISIBLE_TRANSFORM = 'translateY(-8px) rotate(0deg) scale(1.035)';

function focusPlatform(options = {}) {
  const noop = () => {};
  const handlers = { touchstart: [], touchmove: [], touchend: [], keydown: [] };
  const pointerCoarse = options.pointerCoarse !== false;
  return {
    platform: {
      name: 'fake-focus',
      strict: false,
      createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
      getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1, pointerCoarse }),
      getLaunchQuery: () => ({}),
      getStorageSync: () => '',
      setStorageSync: noop,
      removeStorageSync: noop,
      onTouchStart: (cb) => handlers.touchstart.push(cb),
      onTouchMove: (cb) => handlers.touchmove.push(cb),
      onTouchEnd: (cb) => handlers.touchend.push(cb),
      onKeyDown: (cb) => handlers.keydown.push(cb),
      onShow: noop,
      onHide: noop,
      now: () => 0,
      raf: () => 1,
      caf: noop
    },
    handlers
  };
}

function focusFixture() {
  return {
    version: 1,
    game: 'focus-visible',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        {
          tag: 'div', id: 'hand', classes: ['hand'], attrs: {}, text: null, style: {}, children: [
            {
              tag: 'div', id: 'panel', classes: ['panel'], attrs: {}, text: null, style: {}, children: [
                { tag: 'button', id: 'card1', classes: ['card'], attrs: {}, text: null, style: {}, children: [] },
                { tag: 'button', id: 'card2', classes: ['card'], attrs: {}, text: null, style: {}, children: [] }
              ]
            },
            {
              tag: 'div', id: 'panel2', classes: ['panel'], attrs: {}, text: null, style: {}, children: [
                { tag: 'button', id: 'card3', classes: ['card'], attrs: {}, text: null, style: {}, children: [] }
              ]
            }
          ]
        },
        { tag: 'button', id: 'outside', classes: ['outside'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'input', id: 'name', classes: [], attrs: { type: 'text' }, text: null, style: {}, children: [] }
      ]
    },
    rules: [
      { selector: '.hand .card', specificity: [0, 2, 0], order: 1, style: { transform: FOCUS_BASE_TRANSFORM, zIndex: '1', boxShadow: 'card-base' } },
      { selector: '.hand .card:focus-visible', specificity: [0, 3, 0], order: 2, style: { transform: FOCUS_VISIBLE_TRANSFORM, zIndex: '4', boxShadow: 'card-focus-visible' } },
      { selector: '.hand .card.hover', specificity: [0, 3, 0], order: 3, style: { transform: FOCUS_VISIBLE_TRANSFORM, zIndex: '4', boxShadow: 'card-hover' } },
      { selector: '.hand .card.is-selected', specificity: [0, 3, 0], order: 4, style: { transform: FOCUS_SELECTED_TRANSFORM, zIndex: '2', boxShadow: 'card-selected' } },
      { selector: '.hand .card:focus', specificity: [0, 3, 0], order: 5, style: { outline: '2px solid rgb(53, 224, 255)' } },
      { selector: '.panel', specificity: [0, 1, 0], order: 1, style: { boxShadow: 'panel-base' } },
      { selector: '.panel:focus-within', specificity: [0, 2, 0], order: 2, style: { boxShadow: 'panel-focus-within' } }
    ],
    unsupported: [], scripts: [], assets: []
  };
}

function focusHarness(options = {}) {
  const { platform, handlers } = focusPlatform(options);
  const { root, dom } = boot({ platform, compiled: focusFixture(), installGlobals: false });
  const select = (id) => root.querySelector('#' + id);
  const setBox = (id, x, y, w, h) => { select(id).layout = { x, y, w, h }; };
  root.layout = { x: 0, y: 0, w: 800, h: 600 };
  setBox('hand', 0, 0, 800, 400);
  setBox('panel', 0, 0, 400, 200);
  setBox('card1', 20, 20, 120, 160);
  setBox('card2', 160, 20, 120, 160);
  setBox('panel2', 400, 0, 300, 200);
  setBox('card3', 420, 20, 120, 160);
  setBox('outside', 600, 450, 120, 60);
  setBox('name', 0, 500, 200, 40);
  const canvas = { getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  const input = createInput(platform, () => root, () => canvas);
  const touch = (type, x, y) => {
    const event = { touches: [{ x, y }], changedTouches: [{ x, y }] };
    for (const cb of handlers[type]) cb(event);
  };
  const tap = (x, y) => { touch('touchstart', x, y); touch('touchend', x, y); };
  const keydown = (key = 'Tab', code = 9) => {
    for (const cb of handlers.keydown) cb({ key, code, keyCode: code });
  };
  return { root, dom, platform, input, tap, touch, keydown, select };
}

test('触摸点击卡牌后 :focus-visible 不匹配；取消选中回到初始样式且 :focus 保留', () => {
  const { select, tap } = focusHarness({ pointerCoarse: true });
  const card = select('card1');
  let selected = false;
  let pressedDuringDown = false;
  let clicks = 0;
  card.addEventListener('pointerdown', () => { pressedDuringDown = card.classList.contains('pressed'); });
  card.addEventListener('click', () => {
    clicks += 1;
    selected = !selected;
    card.classList.toggle('is-selected', selected);
  });

  tap(80, 100);
  assert.equal(clicks, 1);
  assert.equal(pressedDuringDown, true, 'pointerdown 时 .pressed（:active）生效');
  assert.equal(card.classList.contains('pressed'), false, '松手后 .pressed 移除');
  assert.equal(card.classList.contains('hover'), false, '粗指针不残留 .hover');
  assert.equal(card.classList.contains('is-selected'), true);
  assert.equal(matches(card, '.card:focus'), true, ':focus 仍命中');
  assert.equal(matches(card, '.card:focus-visible'), false, '触摸聚焦不应命中 :focus-visible');
  assert.equal(layoutStyleOf(card).transform, FOCUS_SELECTED_TRANSFORM);

  tap(80, 100);
  assert.equal(clicks, 2);
  assert.equal(card.classList.contains('is-selected'), false, '再次点击取消选中');
  assert.equal(matches(card, '.card:focus'), true, ':focus 在取消选中后仍保留');
  assert.equal(matches(card, '.card:focus-visible'), false, '取消选中后仍不匹配 :focus-visible');
  const style = layoutStyleOf(card);
  assert.equal(style.transform, FOCUS_BASE_TRANSFORM, '取消选中后回到初始倾斜/下沉位置');
  assert.equal(style.boxShadow, 'card-base');
  assert.equal(style.zIndex, '1');
  assert.equal(style.outline, '2px solid rgb(53, 224, 255)', ':focus 焦点环不退化');
});

test('键盘输入后聚焦按钮命中 :focus-visible；焦点切换 blur 前一个元素', () => {
  const { select, keydown } = focusHarness({ pointerCoarse: true });
  const card1 = select('card1');
  const card2 = select('card2');
  let blurred = 0;
  card1.addEventListener('blur', () => { blurred += 1; });

  keydown('Tab', 9);
  card1.focus();
  assert.equal(matches(card1, '.card:focus'), true);
  assert.equal(matches(card1, '.card:focus-visible'), true);
  assert.equal(layoutStyleOf(card1).transform, FOCUS_VISIBLE_TRANSFORM);
  assert.equal(layoutStyleOf(card1).zIndex, '4');

  card2.focus();
  assert.equal(blurred, 1, '聚焦新元素应 blur 旧焦点');
  assert.equal(matches(card1, '.card:focus'), false);
  assert.equal(matches(card1, '.card:focus-visible'), false);
  assert.equal(layoutStyleOf(card1).transform, FOCUS_BASE_TRANSFORM);
  assert.equal(layoutStyleOf(card1).zIndex, '1');
  assert.equal(matches(card2, '.card:focus'), true);
  assert.equal(matches(card2, '.card:focus-visible'), true);
  assert.equal(layoutStyleOf(card2).transform, FOCUS_VISIBLE_TRANSFORM);
});

test('键盘聚焦后指针点击同一卡牌，:focus-visible 立即退出', () => {
  const { select, keydown, tap } = focusHarness({ pointerCoarse: true });
  const card = select('card1');
  keydown('Tab', 9);
  card.focus();
  assert.equal(matches(card, '.card:focus-visible'), true);
  tap(80, 100);
  assert.equal(matches(card, '.card:focus'), true);
  assert.equal(matches(card, '.card:focus-visible'), false);
  assert.equal(layoutStyleOf(card).transform, FOCUS_BASE_TRANSFORM);
});

test(':focus-within 匹配聚焦后代的祖先，失焦后回退', () => {
  const { select } = focusHarness({ pointerCoarse: true });
  const panel = select('panel');
  const panel2 = select('panel2');
  const card1 = select('card1');
  const outside = select('outside');
  assert.equal(matches(panel, '.panel:focus-within'), false);
  assert.equal(layoutStyleOf(panel).boxShadow, 'panel-base');

  card1.focus();
  assert.equal(matches(panel, '.panel:focus-within'), true, '祖先应命中 :focus-within');
  assert.equal(matches(card1, '.card:focus-within'), true, '聚焦元素自身也命中 :focus-within');
  assert.equal(matches(panel2, '.panel:focus-within'), false, '兄弟容器不命中');
  assert.equal(layoutStyleOf(panel).boxShadow, 'panel-focus-within');
  assert.equal(layoutStyleOf(panel2).boxShadow, 'panel-base');

  outside.focus();
  assert.equal(matches(panel, '.panel:focus-within'), false);
  assert.equal(layoutStyleOf(panel).boxShadow, 'panel-base');
});

test('文本输入控件被指针聚焦仍命中 :focus-visible；按钮不命中', () => {
  const { select, tap } = focusHarness({ pointerCoarse: true });
  const card = select('card1');
  const input = select('name');
  tap(80, 100);
  input.focus();
  assert.equal(matches(input, '#name:focus'), true);
  assert.equal(matches(input, '#name:focus-visible'), true, '文本输入控件按 Chrome 规则始终匹配 :focus-visible');
  card.focus();
  assert.equal(matches(card, '.card:focus'), true);
  assert.equal(matches(card, '.card:focus-visible'), false);
});

test('回退开关 __typoraDisableFocusVisibleModality 恢复旧映射', () => {
  const { select, tap } = focusHarness({ pointerCoarse: true });
  const card = select('card1');
  globalThis.__typoraDisableFocusVisibleModality = true;
  try {
    tap(80, 100);
    assert.equal(matches(card, '.card:focus'), true);
    assert.equal(matches(card, '.card:focus-visible'), true);
  } finally {
    delete globalThis.__typoraDisableFocusVisibleModality;
  }
});

// ---- E3/E4：var() 替换后重新结构化 background / box-shadow ----

function varPaintFixture() {
  return {
    version: 1,
    game: 'var-paint',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'card', classes: ['card'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'plain', classes: ['plain'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'die', classes: ['die'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'dot', classes: ['dot'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: [
      {
        selector: '.card', specificity: [0, 1, 0], order: 1,
        style: { background: 'radial-gradient(100% 80% at 0 0, rgba(255,255,255,.75), transparent 55%), var(--cream)' }
      },
      { selector: '.plain', specificity: [0, 1, 0], order: 2, style: { background: 'var(--cream)' } },
      {
        selector: '.die', specificity: [0, 1, 0], order: 3,
        style: { boxShadow: '0 0 18px color-mix(in srgb, var(--cyan) 35%, transparent), 0 12px 26px rgba(0,0,0,.65)' }
      },
      { selector: '.dot', specificity: [0, 1, 0], order: 4, style: { boxShadow: '0 0 8px color-mix(in srgb, var(--cyan) 80%, transparent)' } }
    ],
    variables: { '--cream': '#fff3dc', '--cyan': '#3ce6ff' },
    unsupported: [], scripts: [], assets: []
  };
}

test('var() 替换后重新结构化 background / box-shadow（E3/E4）', () => {
  const { root } = boot({ platform: fakePlatform(), compiled: varPaintFixture(), installGlobals: false });

  const cardStyle = layoutStyleOf(root.querySelector('#card'));
  assert.equal(typeof cardStyle.background, 'object');
  assert.equal(cardStyle.background.color, '#fff3dc', '颜色层必须拆回 backgroundColor，渲染器才能画米色底');
  assert.equal(cardStyle.background.layers.length, 1);
  assert.equal(cardStyle.background.layers[0].type, 'radial');
  assert.equal(
    cardStyle.background.raw,
    'radial-gradient(100% 80% at 0 0, rgba(255,255,255,.75), transparent 55%), #fff3dc'
  );

  const plainStyle = layoutStyleOf(root.querySelector('#plain'));
  assert.equal(plainStyle.background.color, '#fff3dc');
  assert.deepEqual(plainStyle.background.layers, []);

  const dieStyle = layoutStyleOf(root.querySelector('#die'));
  assert.equal(dieStyle.boxShadow.color, 'rgba(60, 230, 255, 0.35)', 'color-mix 必须解析成带 alpha 的颜色');
  assert.equal(dieStyle.boxShadow.x, 0);
  assert.equal(dieStyle.boxShadow.y, 0);
  assert.equal(dieStyle.boxShadow.blur, 18);
  assert.equal(dieStyle.boxShadow.spread, 0, '权重 35% 不能落进 spread');
  assert.equal(dieStyle.boxShadowLayers.length, 2);
  assert.equal(dieStyle.boxShadowLayers[1].color, 'rgba(0,0,0,.65)');
  assert.equal(dieStyle.boxShadowLayers[1].y, 12);
  assert.equal(dieStyle.boxShadowLayers[1].blur, 26);

  const dotStyle = layoutStyleOf(root.querySelector('#dot'));
  assert.equal(dotStyle.boxShadow.color, 'rgba(60, 230, 255, 0.8)');
  assert.equal(dotStyle.boxShadow.blur, 8);
  assert.equal(dotStyle.boxShadow.spread, 0);
});

test('回退开关 __typoraDisableRuntimeVarRestructure 保留旧 raw 字符串行为', () => {
  globalThis.__typoraDisableRuntimeVarRestructure = true;
  try {
    const { root } = boot({ platform: fakePlatform(), compiled: varPaintFixture(), installGlobals: false });
    const cardStyle = layoutStyleOf(root.querySelector('#card'));
    assert.equal(
      cardStyle.background,
      'radial-gradient(100% 80% at 0 0, rgba(255,255,255,.75), transparent 55%), #fff3dc'
    );
    const dieStyle = layoutStyleOf(root.querySelector('#die'));
    assert.equal(
      dieStyle.boxShadow,
      '0 0 18px color-mix(in srgb, #3ce6ff 35%, transparent), 0 12px 26px rgba(0,0,0,.65)'
    );
  } finally {
    delete globalThis.__typoraDisableRuntimeVarRestructure;
  }
});

test('运行时 border 简写含 var()+color-mix()：先展开 color-mix 再拆边（.card.slot-card 边框色）', () => {
  const css = compileCSS('\r\n    .card { --rarity: #7fa8c9; border-radius: 10px; border: 2px solid color-mix(in srgb, var(--rarity) 72%, #0b111a); }\r\n    .card.rarity-common { --rarity: #8cb4d4; }\r\n  ');
  const compiled = {
    ...fixture(),
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'card', classes: ['card', 'slot-card', 'rarity-common'], attrs: {}, text: null, style: {}, children: [] }
      ]
    }
  };
  const { root } = boot({ platform: fakePlatform(), compiled, installGlobals: false });
  const style = layoutStyleOf(root.querySelector('#card'));
  // color-mix(in srgb, #8cb4d4 72%, #0b111a) = rgb(104, 134, 160)；修复前 parseBorderShorthand
  // 从原串里抓第一个 #hex，得到 #8cb4d4（typora 亮蓝边框 [140,180,212] vs 原版 [104,134,160]）。
  assert.equal(style.borderTopColor, 'rgba(104, 134, 160, 1)');
  assert.equal(style.borderColor, 'rgba(104, 134, 160, 1)');
  for (const side of ['Right', 'Bottom', 'Left']) {
    assert.equal(style['border' + side + 'Color'], 'rgba(104, 134, 160, 1)', 'border' + side + 'Color');
  }
  assert.equal(style.borderTopWidth, 2);
});

// ---- UA checkbox/radio margin 简写长手展开（grid 行高 26 与回退开关） ----
test('UA checkbox margin 在级联 entry 展开为 marginTop 等长手且保留 margin 简写，作者规则可覆盖，非 input UA 不变', () => {
  const cb = new UINode('input');
  cb.tag = 'input'; cb.tagName = 'INPUT'; cb.attrs = { type: 'checkbox' };
  const cc = resolveComputedStyle(cb, [], {});
  assert.equal(cc.margin, '3px 3px 3px 4px', 'margin 简写原值保留');
  assert.deepEqual([cc.marginTop, cc.marginRight, cc.marginBottom, cc.marginLeft], ['3px', '3px', '3px', '4px'], '四长手就位');
  assert.equal(layoutStyleOf(cb).marginTop, '3px');

  const au = new UINode('input'); au.tag = 'input'; au.tagName = 'INPUT'; au.attrs = { type: 'checkbox' };
  const author = resolveComputedStyle(au, [{ selector: 'input', specificity: [0, 0, 1], order: 1, style: { margin: '0px', marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px' } }], {});
  assert.equal(Number.parseFloat(String(author.marginTop)), 0, '作者 margin 规则覆盖 UA 长手');

  const ul = new UINode('ul'); ul.tag = 'ul'; ul.tagName = 'UL';
  assert.equal(resolveComputedStyle(ul, [], {}).marginTop, undefined, '非 input UA 路径 _computed 键不变');

  globalThis.__typoraDisableUaInputMarginLonghand = true;
  try {
    assert.equal(resolveComputedStyle(cb, [], {}).marginTop, undefined, '回退开关开启后恢复 UA 长手缺失旧行为');
  } finally {
    delete globalThis.__typoraDisableUaInputMarginLonghand;
  }
  assert.equal(resolveComputedStyle(cb, [], {}).marginTop, '3px', '清开关动态恢复');
});

test('最小 grid label 内 20×20 checkbox：buildRequest 长手送达且真实 wasm 行高为 26（回退开关恢复无 margin 行高）', async () => {
  const { readFileSync } = await import('node:fs');
  const { buildRequest, applyBoxes } = await import('../../src/layout/rust-backend.js');
  const { createWasmKernel } = await import('../../src/layout/wasm-kernel.js');
  const wasmBytes = readFileSync(new URL('../../layout-kernel/dist/layout_kernel.wasm', import.meta.url));
  const kernel = createWasmKernel((await WebAssembly.instantiate(wasmBytes, {})).instance.exports);
  setActiveRules([]);

  const makeRow = () => {
    const body = new UINode('body'); body.tag = 'body'; body.tagName = 'BODY'; body.style = { margin: '0px', width: '390px', height: '400px' };
    const label = new UINode('label'); label.tag = 'label'; label.tagName = 'LABEL';
    label.style = { display: 'grid', gridTemplateColumns: '120px 1fr 48px', alignItems: 'center', columnGap: '12px', gap: '12px', fontSize: '15px', width: '366px' };
    const span = new UINode('span'); span.tag = 'span'; span.tagName = 'SPAN'; span.textContent = '屏幕震动'; span.style = { fontSize: '15px' };
    const cb = new UINode('input'); cb.tag = 'input'; cb.tagName = 'INPUT'; cb.attrs = { type: 'checkbox' };
    cb.style = { width: '20px', height: '20px' };
    label.appendChild(span); label.appendChild(cb); body.appendChild(label);
    return { body, label, cb };
  };

  {
    const { body, label, cb } = makeRow();
    const req = buildRequest(body, { width: 390, height: 400 }, { styleOf: (n) => layoutStyleOf(n), measure: () => null });
    applyBoxes(body, kernel.layout(req));
    const entry = req.nodes.find((n) => n.tag === 'input');
    assert.equal(entry.style.marginTop, '3px');
    assert.equal(entry.style.marginBottom, '3px');
    assert.ok(Math.abs(label.layout.h - 26) < 0.05, 'UA 上下 3px margin 进入 grid 行高后行高应 26，实际 ' + label.layout.h);
  }
  globalThis.__typoraDisableUaInputMarginLonghand = true;
  try {
    const { body, label } = makeRow();
    const req = buildRequest(body, { width: 390, height: 400 }, { styleOf: (n) => layoutStyleOf(n), measure: () => null });
    applyBoxes(body, kernel.layout(req));
    assert.ok(label.layout.h < 26 - 2, '回退开关开启后行高回落到无 UA 上下 margin 的较小值，实际 ' + label.layout.h);
  } finally {
    delete globalThis.__typoraDisableUaInputMarginLonghand;
  }
});

test('UA radio 同样补 UA margin 长手而 text 类型 input 不误补', () => {
  const r = new UINode('input'); r.tagName = 'INPUT'; r.tag = 'input'; r.attrs = { type: 'radio' };
  assert.equal(resolveComputedStyle(r, [], {}).marginTop, '3px');
  const t = new UINode('input'); t.tagName = 'INPUT'; t.tag = 'input'; t.attrs = { type: 'text' };
  assert.equal(resolveComputedStyle(t, [], {}).marginTop, undefined, 'text input 不受 checkbox/radio UA 展开影响');
});


// ---- margin / padding / inset 简写运行级联展开（含 auto、顺序、important、非法 padding auto） ----
function expandNode(tag, cssRules, vars = {}, setupInline = null, className = '') {
  const n = new UINode(tag);
  n.tag = tag; n.tagName = tag.toUpperCase();
  if (className) { n.className = className; n.attrs.class = className; }
  if (setupInline) setupInline(n.style, n);
  const body = new UINode('body'); body.appendChild(n);
  const computed = resolveComputedStyle(n, cssRules, vars);
  return { node: n, computed, layout: layoutStyleOf(n) };
}
const numOf = (v) => Number.parseFloat(String(v));

test('margin 简写 1–4 值映射并保留 auto，写入布局读取的 marginTop/Right/Bottom/Left 长手', () => {
  const cases = [
    ['auto', ['auto', 'auto', 'auto', 'auto']],
    ['12px auto', [12, 'auto', 12, 'auto']],
    ['1px auto 3px', [1, 'auto', 3, 'auto']],
    ['1px 2px 3px 4px', [1, 2, 3, 4]],
    ['calc(10px + 5px) auto', [15, 'auto', 15, 'auto']]
  ];
  for (const [text, expected] of cases) {
    const { computed } = expandNode('div', [], {}, (s) => { s.margin = text; });
    const got = [computed.marginTop, computed.marginRight, computed.marginBottom, computed.marginLeft].map((v) => v === 'auto' ? 'auto' : numOf(v));
    assert.deepEqual(got, expected, 'margin: ' + text);
  }
});

test('margin 简写与长手在同一内联声明内按源码顺序覆盖（含 setProperty）', () => {
  const a = expandNode('div', [], {}, (s) => { s.margin = '10px'; s.marginLeft = '20px'; }).computed;
  assert.equal(numOf(a.marginLeft), 20, 'margin:10px; margin-left:20px 左为 20');
  assert.equal(numOf(a.marginTop), 10);
  const b = expandNode('div', [], {}, (s) => { s.marginLeft = '20px'; s.margin = '10px'; }).computed;
  assert.equal(numOf(b.marginLeft), 10, 'margin-left:20px; margin:10px 左为 10');
  const c = expandNode('div', [], {}, (s) => { s.setProperty('margin', '0 auto'); }).computed;
  assert.equal(numOf(c.marginTop), 0);
  assert.equal(c.marginLeft, 'auto');
  assert.equal(c.marginRight, 'auto');
  // HTML 内联构建器会把 margin:10px 单值存成数字 10：数值简写也须展开且参与键顺序覆盖。
  const d1 = expandNode('div', [], {}, (s) => { s.margin = 10; s.marginLeft = 'auto'; }).computed;
  assert.equal(numOf(d1.marginTop), 10);
  assert.equal(d1.marginLeft, 'auto');
  const d2 = expandNode('div', [], {}, (s) => { s.marginLeft = 'auto'; s.margin = 10; }).computed;
  assert.equal(numOf(d2.marginLeft), 10);
});

test('规则与内联的 margin 简写/长手跨 specificity 与 important 级联覆盖正确', () => {
  const css = compileCSS('.m { margin: 10px; } .m.x { margin: 30px; } .m { margin-left: 40px; }');
  const rules = css.rules;
  const cls = 'm x';
  // 高 specificity 规则压过低 specificity；内联非 important 压过普通规则；important 规则最后压过内联展开的长手。
  // 同类 specificity 下比源顺序：单独 .m 时后面 .m { margin-left:40px } 覆盖前面 margin:10px 的左边为 40。
  const sameSpec = expandNode('div', rules, {}, null, 'm').computed;
  assert.equal(numOf(sameSpec.marginTop), 10);
  assert.equal(numOf(sameSpec.marginLeft), 40);
  // 不同 specificity：.m.x（0,2,0）margin:30px 压过 .m（0,1,0）margin-left:40px。
  const ruleOnly = expandNode('div', rules, {}, null, cls).computed;
  assert.equal(numOf(ruleOnly.marginTop), 30);
  assert.equal(numOf(ruleOnly.marginLeft), 30, '高 specificity 简写展开的长手覆盖低 specificity 长手');
  const withInline = expandNode('div', rules, {}, (s) => { s.margin = '5px 6px'; }, cls).computed;
  assert.equal(numOf(withInline.marginLeft), 6, '内联 margin 简写展开后压过规则的 margin-left');
  assert.equal(numOf(withInline.marginTop), 5);
  const impRule = { selector: 'div', specificity: [0, 0, 1], order: 99, important: true, style: { margin: '7px' } };
  const withImportant = expandNode('div', [...rules, impRule], {}, (s) => { s.marginLeft = '50px'; s.margin = '5px'; }, cls).computed;
  assert.equal(numOf(withImportant.marginLeft), 7, '!important 规则 margin:7px 展开后压过内联 marginLeft');
  assert.equal(numOf(withImportant.marginTop), 7);
});

test('padding 简写 1–4 值展开、auto 非法整条不采且保留前序规则值，inset 简写可展开', () => {
  const css = compileCSS('.p { padding: 4px 6px; }');
  const good = expandNode('div', css.rules, {}, (s) => { s.padding = '5px 6px 7px 8px'; }).computed;
  assert.deepEqual([good.paddingTop, good.paddingRight, good.paddingBottom, good.paddingLeft].map(numOf), [5, 6, 7, 8]);
  const bad = expandNode('div', css.rules, {}, (s) => { s.padding = '10px auto'; }, 'p').computed;
  assert.equal(numOf(bad.paddingTop), 4, 'padding:auto 非法时不得覆盖前序规则 padding');
  assert.equal(numOf(bad.paddingRight), 6);
  const bad2 = expandNode('div', [], {}, (s) => { s.padding = 'auto'; }).computed;
  assert.notEqual(bad2.paddingTop, 'auto');
  const tooMany = expandNode('div', css.rules, {}, (s) => { s.padding = '1px 2px 3px 4px 5px'; }, 'p').computed;
  assert.equal(numOf(tooMany.paddingTop), 4, '>4 个值的 padding 简写不采');
  const ins = expandNode('div', [], {}, (s) => { s.inset = 'auto 5px'; }).computed;
  assert.equal(ins.top, 'auto');
  assert.equal(numOf(ins.right), 5);
});

test('含 auto 的 var() margin 简写与兜底值在变量替换后正确展开长手', () => {
  const vars = { '--m': '10px auto', '--pad': '2px 4px' };
  const rules = [{ selector: 'div', specificity: [0, 0, 1], order: 1, vars, style: { margin: 'var(--m)', padding: 'var(--pad, 2px 4px)' } }];
  const c = expandNode('div', rules, vars).computed;
  assert.equal(numOf(c.marginTop), 10);
  assert.equal(c.marginLeft, 'auto');
  assert.equal(numOf(c.marginBottom), 10);
  assert.equal(c.marginRight, 'auto');
  assert.deepEqual([c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft].map(numOf), [2, 4, 2, 4]);
  const fallbackVar = expandNode('div', [], {}, (s) => { s.margin = 'var(--missing, 0 auto)'; }).computed;
  assert.equal(numOf(fallbackVar.marginTop), 0);
  assert.equal(fallbackVar.marginLeft, 'auto');
  // 元素内联定义变量后 var() 替换路径：
  const c4 = expandNode('div', [], {}, (s) => { s.setProperty('--m', '3px auto'); s.margin = 'var(--m)'; }).computed;
  assert.equal(numOf(c4.marginTop), 3);
  assert.equal(c4.marginLeft, 'auto');
});

