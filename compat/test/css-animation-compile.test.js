import test from 'node:test';
import assert from 'node:assert/strict';
import { compileCSS } from '../src/css/compile.js';
import { MOTION_PROPS } from '../src/css/properties.js';
import { boot } from '../src/boot.js';
import { layoutStyleOf, resolveComputedStyle } from '../src/ui/tree.js';

const ANIMATION_CSS = `
  @keyframes incoming-glow {
    0% { transform: translateY(6px); opacity: 0; }
    50% { opacity: .5; }
    100% { transform: translateY(0); opacity: 1; }
  }
  .slot.incoming {
    animation: incoming-glow .4s ease-in-out 0s 2 alternate both running;
    transition: transform .2s cubic-bezier(.3,.72,.26,1), opacity .3s .1s;
    animation-name: land;
    transition-delay: 50ms;
  }
`;

test('@keyframes 被编译成 { offset, style } 并留在编译产物里', () => {
  const compiled = compileCSS(ANIMATION_CSS);
  const frames = compiled.keyframes && compiled.keyframes['incoming-glow'];
  assert.ok(frames, 'compiled.keyframes 应包含 incoming-glow');
  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map((frame) => frame.offset), ['0%', '50%', '100%']);
  assert.equal(frames[0].style.transform, 'translateY(6px)');
  assert.equal(frames[0].style.opacity, 0);
  assert.equal(frames[2].style.opacity, 1);
  // 关键帧只收实现的属性，动画元数据不会混进关键帧样式。
  for (const frame of frames) {
    for (const key of Object.keys(frame.style)) assert.ok(!MOTION_PROPS.has(key));
  }
});

test('animation / transition 声明产出为元数据，不再被 DEFERRED 静默丢弃', () => {
  const compiled = compileCSS(ANIMATION_CSS);
  const rule = compiled.rules.find((entry) => entry.selector === '.slot.incoming');
  assert.ok(rule, '只有 motion 声明的规则也必须保留');

  const motion = rule.motion;
  assert.ok(motion, '规则应带独立的 motion 元数据');
  // 简写被拆成运行时要读的长写；后面的长写覆盖简写。
  assert.equal(motion.animationName, 'land');
  assert.equal(motion.animationDuration, '.4s');
  assert.equal(motion.animationDelay, '0s');
  assert.equal(motion.animationTimingFunction, 'ease-in-out');
  assert.equal(motion.animationIterationCount, '2');
  assert.equal(motion.animationDirection, 'alternate');
  assert.equal(motion.animationFillMode, 'both');
  assert.equal(motion.animationPlayState, 'running');
  assert.equal(motion.transitionProperty, 'transform, opacity');
  assert.equal(motion.transitionDuration, '.2s, .3s');
  assert.equal(motion.transitionTimingFunction, 'cubic-bezier(.3,.72,.26,1), ease');
  assert.equal(motion.transitionDelay, '50ms');

  // 顶层 animations 索引也存在，便于构建/诊断查看。
  assert.equal(compiled.animations.length, 1);
  assert.equal(compiled.animations[0].selector, '.slot.incoming');

  // 不再报「known property, not implemented」——它们已进入运行时元数据。
  for (const key of MOTION_PROPS) {
    assert.ok(!compiled.deferredProperties.includes(key), `${key} 不应再是 deferred`);
  }
});

const LAYOUT_CSS = `
  .box {
    display: flex;
    width: 100px;
    height: 40px;
    padding: 4px;
    background-color: rgb(1, 2, 3);
    transform: translateX(2px);
    opacity: .8;
  }
`;

function pick(source, keys) {
  const out = {};
  for (const key of keys) out[key] = source[key];
  return out;
}

test('motion 是元数据：布局相关的 style 键值完全不变', () => {
  const before = compileCSS(LAYOUT_CSS).rules[0].style;
  // 同一条规则里加入 motion 声明，比较规则样式本身。
  const withMotion = LAYOUT_CSS.replace(
    '    opacity: .8;',
    '    opacity: .8;\n    animation: fade .3s ease;\n    transition: opacity .2s;'
  );
  const after = compileCSS(withMotion).rules[0].style;

  const layoutKeys = Object.keys(before);
  assert.ok(layoutKeys.length > 0);
  assert.deepEqual(pick(after, layoutKeys), before, '几何/绘制属性一个都不能被动画声明改动');

  const added = Object.keys(after).filter((key) => !layoutKeys.includes(key));
  assert.ok(added.length > 0, 'motion 字段要作为新键出现，而不是覆盖已有键');
  for (const key of added) assert.ok(MOTION_PROPS.has(key), `新增键 ${key} 必须是 motion 元数据`);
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

test('boot 后计算样式可读到 motion 长写，且几何值不受影响', () => {
  const css = LAYOUT_CSS + `
    .box { animation: fade .3s ease; transition: opacity .2s; }
  `;
  const compiled = compileCSS(css);
  const fixture = {
    version: 1,
    game: 'css-animation-compile',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'div', id: 'box', classes: ['box'], attrs: {}, text: null, style: {}, children: [] }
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
  const el = root.querySelector('#box');
  assert.ok(el);

  const layout = layoutStyleOf(el);
  assert.equal(layout.width, 100, '布局宽度不能被 motion 声明改变');
  assert.equal(layout.height, 40, '布局高度不能被 motion 声明改变');
  assert.equal(layout.backgroundColor, 'rgb(1, 2, 3)');

  const computed = resolveComputedStyle(el, fixture.rules, fixture.variables);
  assert.equal(computed.animationName, 'fade');
  assert.equal(computed.animationDuration, '.3s');
  assert.equal(computed.animationTimingFunction, 'ease');
  assert.equal(computed.transitionProperty, 'opacity');
  assert.equal(computed.transitionDuration, '.2s');
});
