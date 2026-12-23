import fs from 'node:fs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { layoutStyleOf, matches, setActiveRules, candidateRulesForNode, resolveComputedStyle, UINode } from '../src/ui/tree.js';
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

// ---------------- CASC-1 级联静态规则域三快路径测试（默认关，仅 __typoraDisableCascadeRuleFastpath === false 显式开启） ----------------

function withCascFast(on, fn) {
  const prev = globalThis.__typoraDisableCascadeRuleFastpath;
  if (on === undefined || on === 'defaultUnset') delete globalThis.__typoraDisableCascadeRuleFastpath;
  else if (on === 'forceTrue') globalThis.__typoraDisableCascadeRuleFastpath = true;
  else if (on === 'explicitFalse') globalThis.__typoraDisableCascadeRuleFastpath = false;
  else globalThis.__typoraDisableCascadeRuleFastpath = on ? false : true;
  try { return fn(); } finally {
    if (prev === undefined) delete globalThis.__typoraDisableCascadeRuleFastpath;
    else globalThis.__typoraDisableCascadeRuleFastpath = prev;
  }
}
after(() => {
  delete globalThis.__typoraDisableCascadeRuleFastpath;
  try { setActiveRules([]); } catch { /* ignore */ }
});

function cascRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cascNode(tag, id, classes, style = {}) {
  const attrs = id ? { id } : {};
  return { nodeType: 1, tagName: tag, id: id || '', _classes: new Set(classes || []), attrs, style: { ...style }, getAttribute(name) { return attrs[name] != null ? attrs[name] : null; } };
}

function snapshotCascadeComputed(c) {
  return {
    json: JSON.stringify(c),
    keys: Object.keys(c).sort(),
    values: Object.fromEntries(Object.keys(c).map((k) => [k, c[k]])),
    important: [...(c.important || [])].sort(),
  };
}

test('CASC-1-0 开关三态：四处判断统一走唯一 helper（仅 === false 开），默认未设与 =true 走基线、=false 显式开且结果与基线全等，测试后恢复原全局值', () => {
  const src = fs.readFileSync(new URL('../src/ui/tree.js', import.meta.url), 'utf8');
  // 结构核验：全模块 __typoraDisableCascadeRuleFastpath 只出现在唯一 helper 中（注释不计，代码引用仅 1 次），4 处业务门全部调用 cascadeRuleFastpathEnabled()
  const codeLines = src.split(/\r?\n/).filter((l) => !l.trim().startsWith('//'));
  const flagReads = codeLines.filter((l) => l.includes('globalThis.__typoraDisableCascadeRuleFastpath'));
  assert.equal(flagReads.length, 1, 'tree.js 代码中只允许 helper 内读取一次 __typoraDisableCascadeRuleFastpath，实际: ' + JSON.stringify(flagReads));
  assert.match(flagReads[0], /return globalThis\.__typoraDisableCascadeRuleFastpath === false;/);
  assert.match(src, /function cascadeRuleFastpathEnabled\(\) \{\s*return globalThis\.__typoraDisableCascadeRuleFastpath === false;\s*\}/);
  const helperCalls = (src.match(/cascadeRuleFastpathEnabled\(\)/g) || []).length - 1; // 减去函数声明那一次
  assert.equal(helperCalls, 4, '4 处快路径门（splitSelectorList / candidateRulesForNode / cascadeFastStatic / applyEntries staticRuleStyle）必须统一调用 cascadeRuleFastpathEnabled()');
  assert.ok(src.includes('if (!cascadeRuleFastpathEnabled()) return computeSplitSelectorList(text);'));
  assert.ok(src.includes('if (!cascadeRuleFastpathEnabled()) return candidateRulesForNodeBaseline(node);'));
  assert.ok(src.includes('const cascadeFastStatic = cascadeRuleFastpathEnabled() && rules === ACTIVE_RULES;'));
  assert.ok(src.includes('if (staticRuleStyle && cascadeRuleFastpathEnabled())'));

  const hadPrev = Object.prototype.hasOwnProperty.call(globalThis, '__typoraDisableCascadeRuleFastpath');
  const prevVal = globalThis.__typoraDisableCascadeRuleFastpath;
  const rules = [
    { selector: '.box, .card', order: 1, style: { color: 'rgb(10, 20, 30)', fontSize: '14px' } },
    { selector: '.box:hover', order: 2, important: true, style: { backgroundColor: 'var(--bg, rgb(9,9,9))', border: '1px solid #112233' } },
    { selector: 'div > span', order: 3, style: { margin: 'inherit', width: 'initial' } },
    { selector: '#main .item:not(.skip)', order: 4, style: { color: 'unset', padding: '2px 4px' } },
  ];
  const vars = { '--bg': 'rgb(40, 50, 60)' };
  const runAll = (flagState) => withCascFast(flagState, () => {
    setActiveRules(rules);
    const n1 = cascNode('DIV', 'main', ['box', 'card']);
    const n2 = cascNode('SPAN', '', ['item']);
    const cand1 = candidateRulesForNode(n1).map((r) => r.order);
    const cand = candidateRulesForNode(n2).map((r) => r.order);
    const m = ['.box, .card', 'span.item', '#main', '.missing'].map((sel) => matches(n2, sel));
    assert.ok(cand1.length > 0 && cand.length > 0 && m.length === 4);
    const cs1 = snapshotCascadeComputed(resolveComputedStyle(n1, rules, vars));
    const cs2 = snapshotCascadeComputed(resolveComputedStyle(n2, rules, vars));
    const custom = [{ selector: '.box', order: 9, style: { color: 'var(--bg)', outline: 'inherit' } }];
    const cs3 = snapshotCascadeComputed(resolveComputedStyle(n1, custom, vars));
    return { cand, m, cs1, cs2, cs3 };
  });
  try {
    delete globalThis.__typoraDisableCascadeRuleFastpath;
    assert.equal(globalThis.__typoraDisableCascadeRuleFastpath, undefined);
    const baselineDefault = runAll(undefined);
    assert.ok(!Object.prototype.hasOwnProperty.call(globalThis, '__typoraDisableCascadeRuleFastpath'), '默认未设调用后仍保持未设（未泄漏写回）');
    const forcedTrue = runAll('forceTrue');
    const explicitFalse = runAll('explicitFalse');
    assert.deepStrictEqual(forcedTrue, baselineDefault, '强制关（=true）结果与默认未设基线完全一致');
    assert.deepStrictEqual(explicitFalse, baselineDefault, '显式开（=false）结果与默认未设基线完全一致');
    assert.ok(baselineDefault.m.length === 4 && baselineDefault.m.every((v) => typeof v === 'boolean'));
    assert.ok(baselineDefault.cand.length >= 2);
  } finally {
    setActiveRules([]);
    if (hadPrev) globalThis.__typoraDisableCascadeRuleFastpath = prevVal;
    else delete globalThis.__typoraDisableCascadeRuleFastpath;
  }
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, '__typoraDisableCascadeRuleFastpath'), hadPrev, '测试结束后恢复原全局存在性');
  assert.equal(globalThis.__typoraDisableCascadeRuleFastpath, prevVal, '测试结束后恢复原全局值');
});

test('CASC-1-A 2,000 张不同模拟 ACTIVE_RULES 规则表 × 10 节点 = 20,000 组 candidateRulesForNode 显式开（=false）与默认未设/强制关（=true）逐项引用 === 且顺序全等', () => {
  const rnd = cascRng(0xCA5C0001);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length) % arr.length];
  const tags = ['div', 'span', 'section', 'button', 'p', 'ul', 'li'];
  const clsNames = Array.from({ length: 40 }, (_, i) => 'c' + i);
  const extraSel = ['*', '[data-k="x,y"]', ':not(.off, .skip)', 'div.c1 > span', '.a .b', '.a:hover', '.a, .b', '[class]', 'unknown-tag-x'];
  const stylePool = [
    { color: 'rgb(10,20,30)', fontSize: '14px' },
    { color: 'var(--main-color)', padding: '4px' },
    { margin: 'inherit', backgroundColor: 'initial' },
    { color: 'unset', border: '1px solid #223344' },
    { borderTopColor: 'revert', fontWeight: 700 },
    { display: 'flex', gap: '8px' },
  ];

  let groups = 0;
  let sameRefArrays = 0;
  let computedChecks = 0;
  try {
    for (let t = 0; t < 2000; t += 1) {
      const count = 30 + (t % 110);
      const table = [];
      for (let i = 0; i < count; i += 1) {
        let sel;
        const kind = i % 7;
        const c = pick(clsNames);
        if (kind === 0) sel = '*';
        else if (kind === 1) sel = '#id' + (i % 30);
        else if (kind === 2) sel = '.' + c;
        else if (kind === 3) sel = pick(tags) + '.' + c;
        else if (kind === 4) sel = pick(tags);
        else sel = pick(extraSel).replace('c1', c);
        const r = {
          selector: sel,
          order: Math.floor(rnd() * 10000),
          specificity: rnd() < 0.85 ? [0, (i % 4), i % 10] : undefined,
          important: rnd() < 0.18 ? true : false,
          style: { ...pick(stylePool) },
        };
        table.push(r);
        if (rnd() < 0.15) table.push(r);
      }
      setActiveRules(table);
      const activeRef = table;
      for (let k = 0; k < 10; k += 1) {
        const tag = pick(tags).toUpperCase();
        const classes = [pick(clsNames), pick(clsNames), pick(clsNames)];
        const id = rnd() < 0.5 ? 'id' + Math.floor(rnd() * 30) : '';
        const baseStyle = { fontSize: '12px' };
        const makeN = () => cascNode(tag, id, classes, baseStyle);
        const offArr = withCascFast(false, () => candidateRulesForNode(makeN()));
        const defArr = withCascFast('defaultUnset', () => candidateRulesForNode(makeN()));
        const onArr = withCascFast(true, () => candidateRulesForNode(makeN()));
        assert.equal(defArr.length, offArr.length, '默认未设候选数量与强制关一致 t=' + t + ' k=' + k);
        assert.equal(onArr.length, offArr.length, 't=' + t + ' k=' + k + ' 候选数量一致');
        for (let j = 0; j < onArr.length; j += 1) {
          assert.equal(defArr[j], offArr[j], '默认未设与强制关逐项规则对象引用 === 且顺序一致');
          assert.equal(onArr[j], offArr[j], '逐项规则对象引用 === 且顺序一致 t=' + t + ' k=' + k + ' j=' + j);
        }
        groups += 1;
        const nSame = makeN();
        const a1 = withCascFast(true, () => candidateRulesForNode(nSame));
        const a2 = withCascFast(true, () => candidateRulesForNode(nSame));
        if (a1 === a2) sameRefArrays += 1;

        if (k === 0) {
          const nA = makeN();
          const nB = makeN();
          const cOff = withCascFast(false, () => resolveComputedStyle(nA, activeRef, {}));
          const cOn = withCascFast(true, () => resolveComputedStyle(nB, activeRef, {}));
          assert.deepStrictEqual(snapshotCascadeComputed(cOn), snapshotCascadeComputed(cOff), 'resolveComputedStyle on/off 全属性与 important 一致');
          computedChecks += 1;
        }
      }
    }
  } finally {
    setActiveRules([]);
    delete globalThis.__typoraDisableCascadeRuleFastpath;
  }
  assert.ok(groups >= 20000, '累计 candidate 对拍组数 ≥20000，实测 ' + groups);
  assert.ok(computedChecks >= 2000);
  assert.equal(sameRefArrays, 20000, '显式开启（=false）下同一节点 WeakMap 候选缓存仍返回同一数组引用');
});

test('CASC-1-B 静态规则 style 粗筛与 inline/baseStyle/自定义 rules 严格区分：内联与自定义规则原地改后不失效、var/wide/border/important 等价', () => {
  const rules = [
    { selector: '.box', order: 1, style: { color: 'rgb(10, 20, 30)', fontSize: '14px', lineHeight: '20px' } },
    { selector: '.box', order: 2, style: { backgroundColor: 'var(--bg, rgb(9,9,9))' } },
    { selector: '.wide', order: 3, style: { color: 'inherit', marginTop: 'initial' } },
    { selector: '.wide2', order: 4, style: { color: 'unset', marginLeft: 'revert' } },
    { selector: '.bdr', order: 5, style: { border: '2px solid #112233', borderTopWidth: '3px' } },
    { selector: '.imp', order: 6, important: true, style: { color: 'rgb(200, 10, 10)', padding: '5px' } },
  ];
  const vars = { '--bg': 'rgb(44, 55, 66)' };
  const runResolve = (node, ruleArg, onFlag) => withCascFast(onFlag, () => resolveComputedStyle(node, ruleArg, vars));
  try {
    setActiveRules(rules);
    const activeRef = rules;
    const sharedInline = { color: 'rgb(1, 1, 1)' };
    for (const cls of [['box'], ['wide'], ['wide2'], ['bdr'], ['imp'], ['box', 'imp'], ['box', 'wide', 'bdr']]) {
      const inlineBag = { ...sharedInline };
      const nOff = cascNode('DIV', '', cls, inlineBag);
      const nOn = cascNode('DIV', '', cls, inlineBag);
      const cOff = runResolve(nOff, activeRef, false);
      const cOn = runResolve(nOn, activeRef, true);
      assert.deepStrictEqual(snapshotCascadeComputed(cOn), snapshotCascadeComputed(cOff), 'ACTIVE_RULES 下类组合 ' + cls.join(',') + ' on/off 计算样式一致');

      inlineBag.color = 'var(--bg)';
      inlineBag.width = 'inherit';
      const nOn2 = cascNode('DIV', '', cls, inlineBag);
      const nOff2 = cascNode('DIV', '', cls, inlineBag);
      assert.deepStrictEqual(snapshotCascadeComputed(runResolve(nOn2, activeRef, true)), snapshotCascadeComputed(runResolve(nOff2, activeRef, false)), '原地改内联加 var()/inherit 后 on/off 仍一致');
    }

    const sharedRuleStyle = { color: 'rgb(50, 60, 70)', padding: '3px' };
    const customRules = [{ selector: '.dyn', order: 1, style: sharedRuleStyle }];
    assert.notEqual(customRules, activeRef);
    const stepVals = ['rgb(50, 60, 70)', 'inherit', 'initial', 'unset', 'var(--bg)', 'rgb(1, 2, 3)'];
    for (const v of stepVals) {
      sharedRuleStyle.color = v;
      const nOn = cascNode('DIV', '', ['dyn'], {});
      const nOff = cascNode('DIV', '', ['dyn'], {});
      const onC = runResolve(nOn, customRules, true);
      const offC = runResolve(nOff, customRules, false);
      assert.deepStrictEqual(snapshotCascadeComputed(onC), snapshotCascadeComputed(offC), '自定义 rules style 原地改为 ' + v + ' 后 on/off 一致');
      assert.equal(onC.color, offC.color);
    }
  } finally {
    delete globalThis.__typoraDisableCascadeRuleFastpath;
    setActiveRules([]);
  }
});

test('CASC-1-C 5 万组随机 selector 文本验证 matches 缓存开关 on/off 输出完全一致与 4096 上限压力', () => {
  const rnd = cascRng(0x5E1EC707);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length) % arr.length];
  const pool = [];
  for (let r = 0; r < 6; r += 1) {
    const root = new UINode('div', { attrs: { class: 'root r' + r, 'data-x': 'a,b' } });
    for (let i = 0; i < 6; i += 1) {
      const tag = pick(['div', 'span', 'button', 'p']);
      const cls = pick(['btn', 'item a', 'card btn', 'x']) + (i % 2 ? ' odd' : ' even');
      const child = new UINode(tag, { attrs: { class: cls, id: 'n' + r + '_' + i, title: 'a,b' } });
      if (i % 3 === 0) child.appendChild(new UINode('span', { attrs: { class: 'leaf a' } }));
      root.appendChild(child);
      pool.push(child, root);
    }
  }
  const atoms = ['*', 'div', 'span', '.btn', '.a', '#n1_2', '[data-x]', '[data-x="a,b"]', '[title=\'a,b\']', ':first-child', ':nth-child(2n+1)', '.item.a', 'div.btn', ':not(.btn, .a)', ':is(.btn, span)', ':where(.a, div)', ':not(:is(.x, .y, span))', ':not([title=\'a,b\'], #nope)'];
  const combs = [' ', ' > ', ' + ', ' ~ '];
  const buildSelector = () => {
    const parts = [];
    const n = 1 + Math.floor(rnd() * 4);
    for (let i = 0; i < n; i += 1) {
      let s = '';
      const len = 1 + Math.floor(rnd() * 3);
      for (let j = 0; j < len; j += 1) s += (j === 0 ? '' : pick(combs)) + pick(atoms);
      parts.push(s);
    }
    return parts.join(', ');
  };

  const extraWeird = [
    ':not("a,b", .btn)', ':is([data-x="a,b"], .odd)', ':not(:not(.a), :is(.b, .c))',
    '[title="a,b"], .btn', ':where(:not(.a, .b), .item)', '', '   ', '.btn,', ',.btn', ',,', 'div, , span',
  ];

  let checked = 0;
  try {
    for (let i = 0; i < 50000; i += 1) {
      const sel = i < extraWeird.length ? extraWeird[i] : buildSelector();
      const node = pool[i % pool.length];
      const offRes = withCascFast(false, () => matches(node, sel));
      const onResDefault = withCascFast(true, () => matches(node, sel));
      const onResExplicitFalse = (() => {
        const prev = globalThis.__typoraDisableCascadeRuleFastpath;
        globalThis.__typoraDisableCascadeRuleFastpath = false;
        try { return matches(node, sel); } finally { globalThis.__typoraDisableCascadeRuleFastpath = prev; }
      })();
      const unsetRes = withCascFast('defaultUnset', () => matches(node, sel));
      assert.equal(unsetRes, offRes, 'matches 默认未设与强制关（=true）一致 i=' + i + ' sel=' + sel);
      assert.equal(onResDefault, offRes, 'matches 显式开（=false）与强制关一致 i=' + i + ' sel=' + sel);
      assert.equal(onResExplicitFalse, offRes);
      checked += 1;
    }
    for (let i = 0; i < 5000; i += 1) {
      const sel = '.c' + i + ', .d' + i + ' > span, [data-v="x,' + i + '"]';
      const node = pool[(i * 7) % pool.length];
      assert.equal(withCascFast(true, () => matches(node, sel)), withCascFast(false, () => matches(node, sel)));
      assert.equal(withCascFast(true, () => matches(node, sel)), withCascFast(false, () => matches(node, sel)));
    }
  } finally {
    delete globalThis.__typoraDisableCascadeRuleFastpath;
  }
  assert.ok(checked >= 50000, 'matches 对拍数量 ≥50,000，实测 ' + checked);
});
