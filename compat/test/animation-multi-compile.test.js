import test from 'node:test';
import assert from 'node:assert/strict';
import { compileCSS, animationShorthand, transitionShorthand } from '../src/css/compile.js';
import { ANIMATION_LONGHANDS, TRANSITION_LONGHANDS, MOTION_PROPS } from '../src/css/properties.js';
import { splitCssList } from '../src/ui/animation.js';
import { boot } from '../src/boot.js';
import { layoutStyleOf, resolveComputedStyle } from '../src/ui/tree.js';

const ruleOf = (css, selector = '.multi') => {
  const compiled = compileCSS(css);
  const rule = compiled.rules.find((entry) => entry.selector === selector);
  assert.ok(rule, `compiled.rules should contain ${selector}`);
  return { compiled, rule };
};

/** The runtime pairs lists by index; every longhand must have `count` items. */
function assertAligned(style, names, count) {
  for (const name of names) {
    assert.ok(style[name] != null, `missing longhand ${name}`);
    assert.equal(
      splitCssList(style[name]).length, count,
      `${name} = ${JSON.stringify(style[name])} should carry ${count} items`
    );
  }
}

test('animation: a 1s, b 2s ease-in 拆成按索引对齐的列表型长写', () => {
  const fields = animationShorthand('a 1s, b 2s ease-in');
  // 原始简写保留；缺失项用 CSS 初始值补齐，保证每条长写恰好两项。
  assert.equal(fields.animation, 'a 1s, b 2s ease-in');
  assert.equal(fields.animationName, 'a, b');
  assert.equal(fields.animationDuration, '1s, 2s');
  assert.equal(fields.animationDelay, '0s, 0s');
  assert.equal(fields.animationTimingFunction, 'ease, ease-in');
  assert.equal(fields.animationIterationCount, '1, 1');
  assert.equal(fields.animationDirection, 'normal, normal');
  assert.equal(fields.animationFillMode, 'none, none');
  assert.equal(fields.animationPlayState, 'running, running');

  const { rule } = ruleOf('.multi { animation: a 1s, b 2s ease-in; }');
  assert.equal(rule.style.animationName, 'a, b');
  assert.deepEqual(rule.motion.animationName, 'a, b');
  assertAligned(rule.style, ANIMATION_LONGHANDS, 2);
});

test('单动画仍保持原来的最小长写集合，不被默认填充污染', () => {
  const fields = animationShorthand('fade .3s ease');
  assert.equal(fields.animationName, 'fade');
  assert.equal(fields.animationDuration, '.3s');
  assert.equal(fields.animationTimingFunction, 'ease');
  assert.equal(fields.animationDelay, undefined);
  assert.equal(fields.animationIterationCount, undefined);
  assert.equal(fields.animationPlayState, undefined);
});

test('cubic-bezier(...) 内的逗号不参与拆分，仍是一条缓动函数', () => {
  const css = '.multi { animation: alpha .3s cubic-bezier(.3,.72,.26,1), beta .5s cubic-bezier(1, 0, 0, 1); }';
  const { rule } = ruleOf(css);
  assert.equal(
    rule.style.animationTimingFunction,
    'cubic-bezier(.3,.72,.26,1), cubic-bezier(1, 0, 0, 1)'
  );
  assert.deepEqual(splitCssList(rule.style.animationTimingFunction), [
    'cubic-bezier(.3,.72,.26,1)', 'cubic-bezier(1, 0, 0, 1)'
  ]);
  assert.deepEqual(splitCssList(rule.style.animationName), ['alpha', 'beta']);
  assertAligned(rule.style, ANIMATION_LONGHANDS, 2);
});

test('三项动画：显式值与补齐值都按顶层逗号逐项对齐', () => {
  const css = '.multi { animation: a 1s .05s 2 alternate both running, b .4s ease-out, c 3s infinite; }';
  const { rule } = ruleOf(css);
  assert.equal(rule.style.animationName, 'a, b, c');
  assert.equal(rule.style.animationDuration, '1s, .4s, 3s');
  assert.equal(rule.style.animationDelay, '.05s, 0s, 0s');
  assert.equal(rule.style.animationTimingFunction, 'ease, ease-out, ease');
  assert.equal(rule.style.animationIterationCount, '2, 1, infinite');
  assert.equal(rule.style.animationDirection, 'alternate, normal, normal');
  assert.equal(rule.style.animationFillMode, 'both, none, none');
  assert.equal(rule.style.animationPlayState, 'running, running, running');

  // 每一项都能被运行时的 splitCssList 还原，且数量与动画名一一对应。
  assertAligned(rule.style, ANIMATION_LONGHANDS, 3);
  assert.deepEqual(splitCssList(rule.style.animationName), ['a', 'b', 'c']);
  assert.deepEqual(splitCssList(rule.style.animationDuration), ['1s', '.4s', '3s']);
});

test('compiled.animations 索引保留全部动画名，rule.motion 保留列表信息', () => {
  const { compiled, rule } = ruleOf('.multi { animation: a 1s, b 2s ease-in; }');
  assert.deepEqual(compiled.animations[0].names, ['a', 'b']);
  assert.equal(compiled.animations[0].motion.animationName, 'a, b');
  assert.equal(compiled.animations[0].motion.animationDuration, '1s, 2s');
  assert.equal(compiled.animations[0].motion.animationTimingFunction, 'ease, ease-in');
  assert.equal(rule.motion.animationName, 'a, b');
});

test('transition 多属性列表同理由顶层逗号对齐（含 cubic-bezier）', () => {
  const fields = transitionShorthand(
    'transform .2s cubic-bezier(.3,.72,.26,1), opacity .3s .1s'
  );
  assert.equal(fields.transitionProperty, 'transform, opacity');
  assert.equal(fields.transitionDuration, '.2s, .3s');
  assert.equal(fields.transitionTimingFunction, 'cubic-bezier(.3,.72,.26,1), ease');
  assert.equal(fields.transitionDelay, '0s, .1s');

  const { rule } = ruleOf(
    '.multi { transition: transform .2s cubic-bezier(.3,.72,.26,1), opacity .3s .1s; }'
  );
  assert.equal(rule.style.transitionProperty, 'transform, opacity');
  assert.deepEqual(rule.motion.transitionProperty, 'transform, opacity');
  assertAligned(rule.style, TRANSITION_LONGHANDS, 2);
  assert.deepEqual(splitCssList(rule.style.transitionTimingFunction), [
    'cubic-bezier(.3,.72,.26,1)', 'ease'
  ]);
});

test('motion 简写里的 var() 仍按长写归类，变量留在运行时替换', () => {
  // 自定义属性现在全部保留成动态 var()，不能让它们被当成 animation 名 / transition 属性，
  // 否则 animationName 变成 "var(--ease)"，菜单入场动画永远匹配不到 keyframes（按钮停在 opacity:0）。
  const css = `
    :root { --ease: cubic-bezier(.2, .8, .2, 1); }
    .btn {
      animation: slideIn .45s var(--ease) forwards;
      transition: transform .12s var(--ease), filter .12s;
    }
  `;
  const { compiled, rule } = ruleOf(css, '.btn');
  assert.equal(rule.style.animationName, 'slideIn');
  assert.equal(rule.style.animationDuration, '.45s');
  assert.equal(rule.style.animationTimingFunction, 'var(--ease)');
  assert.equal(rule.style.animationFillMode, 'forwards');
  assert.deepEqual(compiled.animations[0].names, ['slideIn']);
  assert.equal(rule.style.transitionProperty, 'transform, filter');
  assert.equal(rule.style.transitionDuration, '.12s, .12s');
  assert.equal(rule.style.transitionTimingFunction, 'var(--ease), ease');
  assert.equal(rule.style.transitionDelay, '0s, 0s');
});

const LAYOUT_CSS = `
  .multi {
    display: flex;
    width: 120px;
    height: 50px;
    padding: 6px;
    margin-top: 3px;
    background-color: rgb(4, 5, 6);
  }
`;

test('motion 仍不进布局白名单：几何值一个都不变，新增键全是 motion 元数据', () => {
  const before = compileCSS(LAYOUT_CSS).rules[0].style;
  const withMotionSource = LAYOUT_CSS.replace(
    '    background-color: rgb(4, 5, 6);',
    `    background-color: rgb(4, 5, 6);\n    animation: a 1s, b 2s ease-in;\n    transition: transform .2s cubic-bezier(.3,.72,.26,1), opacity .3s .1s;`
  );
  const withMotion = compileCSS(withMotionSource).rules[0].style;

  const geometry = Object.keys(before);
  assert.ok(geometry.length > 0);
  for (const key of geometry) assert.deepEqual(withMotion[key], before[key]);

  const added = Object.keys(withMotion).filter((key) => !geometry.includes(key));
  assert.ok(added.length > 0, 'motion 长写应作为新键出现');
  for (const key of added) assert.ok(MOTION_PROPS.has(key), `${key} 必须是 motion 元数据`);
});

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

test('boot 后计算样式给出列表，layoutStyleOf 的几何值不受影响', () => {
  const css = LAYOUT_CSS + `
    .multi {
      animation: a 1s, b 2s ease-in;
      transition: transform .2s cubic-bezier(.3,.72,.26,1), opacity .3s .1s;
    }
  `;
  const compiled = compileCSS(css);
  const fixture = {
    version: 1,
    game: 'animation-multi-compile',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'multi', classes: ['multi'], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: compiled.rules,
    pseudoRules: compiled.pseudoRules,
    variables: compiled.variables,
    dynamicVariables: compiled.dynamicVariables,
    unsupported: [],
    scripts: [],
    assets: []
  };
  const { root } = boot({ platform: fakePlatform(), compiled: fixture, installGlobals: false });
  const el = root.querySelector('#multi');
  assert.ok(el);

  const computed = resolveComputedStyle(el, fixture.rules, fixture.variables);
  assert.equal(computed.animationName, 'a, b');
  assert.equal(computed.animationDuration, '1s, 2s');
  assert.equal(computed.animationTimingFunction, 'ease, ease-in');
  assert.equal(computed.transitionProperty, 'transform, opacity');
  assert.deepEqual(splitCssList(computed.animationName), ['a', 'b']);

  const layout = layoutStyleOf(el);
  assert.equal(layout.width, 120);
  assert.equal(layout.height, 50);
  assert.equal(layout.paddingLeft, 6);
  assert.equal(layout.backgroundColor, 'rgb(4, 5, 6)');
});
