import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { UINode, layoutStyleOf, setActiveRules } from '../src/ui/tree.js';
import {
  cancelAllAnimations, cancelAnimationsFor,
  interpolateBoxShadow, interpolateColor,
  setActiveKeyframes, setReducedMotion, tickAnimations
} from '../src/ui/animation.js';

const created = [];

function makeNode(tag = 'div') {
  const node = new UINode(tag);
  created.push(node);
  return node;
}

function rules(style, selector = '.subject') {
  setActiveRules([{ selector, specificity: [0, 1, 0], order: 1, style }]);
}

/** Resolve the cascade for a node carrying .subject, registering CSS animations. */
function attach(node, style) {
  node.className = 'subject';
  rules(style);
  return layoutStyleOf(node);
}

function tick(now) { return tickAnimations(now); }

afterEach(() => {
  for (const node of created) cancelAnimationsFor(node);
  created.length = 0;
  cancelAllAnimations();
  setActiveKeyframes({});
  setActiveRules([]);
  setReducedMotion(false);
});

test('setActiveKeyframes：@keyframes 注册并按时间轴推进', () => {
  setActiveKeyframes({
    'fade-in': [
      { offset: '0%', style: { opacity: 0, transform: 'translateY(10px)' } },
      { offset: '100%', style: { opacity: 1, transform: 'translateY(0px)' } }
    ]
  });
  const node = makeNode();
  attach(node, {
    animationName: 'fade-in',
    animationDuration: '200ms',
    animationTimingFunction: 'linear'
  });

  assert.equal(node._cssAnimations.length, 1);
  assert.equal(node.getAnimations().length, 1);
  tick(1000); // 首帧建立时间基线
  assert.equal(node._animatedStyle.opacity, 0);
  assert.match(node._animatedStyle.transform, /translatey\(10px\)/i);

  tick(1100); // 100ms / 200ms = 0.5
  assert.ok(Math.abs(node._animatedStyle.opacity - 0.5) < 1e-9, `opacity=${node._animatedStyle.opacity}`);
  assert.match(node._animatedStyle.transform, /translatey\(5px\)/i);

  tick(1300); // 结束，fill:none 撤销覆盖层
  assert.equal(node._cssAnimations[0].playState, 'finished');
  assert.equal(node._animatedStyle, undefined);
  assert.equal(layoutStyleOf(node).opacity, 1);
});

test('负 delay 从中途开始（首帧即落在该进度）', () => {
  setActiveKeyframes({
    fade: [
      { offset: '0%', style: { opacity: 0 } },
      { offset: '100%', style: { opacity: 1 } }
    ]
  });
  const node = makeNode();
  attach(node, {
    animationName: 'fade',
    animationDuration: '1s',
    animationDelay: '-500ms',
    animationTimingFunction: 'linear'
  });

  assert.ok(Math.abs(node._animatedStyle.opacity - 0.5) < 1e-9, `首帧 opacity=${node._animatedStyle.opacity}`);
  tick(2000);
  assert.ok(Math.abs(node._animatedStyle.opacity - 0.5) < 1e-9);
});

test('animation-play-state: paused 不推进时间轴', () => {
  setActiveKeyframes({
    fade: [
      { offset: '0%', style: { opacity: 0 } },
      { offset: '100%', style: { opacity: 1 } }
    ]
  });
  const node = makeNode();
  attach(node, {
    animationName: 'fade',
    animationDuration: '1s',
    animationDelay: '-500ms',
    animationTimingFunction: 'linear',
    animationPlayState: 'paused'
  });

  assert.ok(Math.abs(node._animatedStyle.opacity - 0.5) < 1e-9);
  assert.equal(node.getAnimations().length, 1); // paused 仍是活跃动画
  tick(3000);
  assert.ok(Math.abs(node._animatedStyle.opacity - 0.5) < 1e-9);
});

test('动画结束撤销覆盖层；animation 列表变化取消旧动画', () => {
  setActiveKeyframes({
    fade: [
      { offset: '0%', style: { opacity: 0 } },
      { offset: '100%', style: { opacity: 1 } }
    ]
  });
  const node = makeNode();
  attach(node, { animationName: 'fade', animationDuration: '100ms', animationTimingFunction: 'linear' });
  tick(4000);
  tick(4050);
  assert.ok(node._animatedStyle.opacity > 0 && node._animatedStyle.opacity < 1);
  tick(4200);
  assert.equal(node._animatedStyle, undefined); // 不再有覆盖层

  // 运行中改列表（等价于切类名让规则不再匹配）：必须取消旧动画、清覆盖层
  attach(node, { animationName: 'fade', animationDuration: '1s', animationTimingFunction: 'linear' });
  tick(5000);
  tick(5100);
  assert.ok(node._animatedStyle);
  rules({});
  node.invalidateComputed();
  layoutStyleOf(node);
  assert.equal(node._cssAnimations.length, 0);
  assert.equal(node._animatedStyle, undefined);
});

test('transition 在样式写入时触发，只标 paint 不标 layout', () => {
  const root = makeNode('body');
  const node = makeNode();
  root.appendChild(node);
  attach(node, {
    transitionProperty: 'background-color',
    transitionDuration: '200ms',
    transitionTimingFunction: 'linear'
  });
  root.clearDirty();
  node.clearDirty();

  node.style.backgroundColor = 'rgb(255, 0, 0)';

  assert.equal(node._transitions.length, 1);
  assert.equal(node.style.backgroundColor, 'rgb(255, 0, 0)'); // 内联确实已更新
  assert.equal(node._computed, null); // 内联写入让缓存失效
  assert.equal(root.dirty.layout, false);
  assert.equal(root.dirty.paint, true);
  assert.match(node._animatedStyle.backgroundColor, /^rgba\(/); // 从旧值开始

  tick(6000); // 基线
  tick(6100); // 100ms / 200ms = 0.5
  assert.match(node._animatedStyle.backgroundColor, /rgba\(127\.5, 0, 0, 0\.5\)/);

  tick(6300); // 结束，fill:backwards 撤销覆盖层，回落到新内联值
  assert.equal(node._animatedStyle, undefined);
  assert.equal(layoutStyleOf(node).backgroundColor, 'rgb(255, 0, 0)');
});

test('transition:all 与具体属性列表都能匹配', () => {
  const node = makeNode();
  attach(node, {
    transitionProperty: 'all',
    transitionDuration: '100ms'
  });
  node.style.opacity = 0.25;
  assert.equal(node._transitions.length, 1);
  assert.equal(node._transitions[0]._transitionKey, 'opacity');

  const other = makeNode();
  attach(other, {
    transitionProperty: 'opacity, transform',
    transitionDuration: '50ms, 200ms'
  });
  other.style.opacity = 0.5;
  assert.equal(other._transitions.length, 1);
  assert.equal(other._transitions[0]._transitionKey, 'opacity');
  assert.equal(other._transitions[0].duration, 50);
  assert.equal(other._transitions[0].delay, 0);
});

test('颜色与 box-shadow 插值：incoming-glow / land 可用', () => {
  assert.equal(interpolateColor('#000000', '#ffffff', 0.5), 'rgba(127.5, 127.5, 127.5, 1)');
  assert.equal(interpolateColor('rgb(255, 0, 0)', 'rgb(0, 0, 255)', 0.5), 'rgba(127.5, 0, 127.5, 1)');
  const shadow = interpolateBoxShadow('0 0 0 rgba(0,0,0,0)', '0 0 10px rgba(255,255,255,1)', 0.5);
  assert.match(shadow, /5px/);
  assert.match(shadow, /rgba\(127\.5, 127\.5, 127\.5, 0\.5\)/);

  setActiveKeyframes({
    'incoming-glow': [
      { offset: '0%', style: { boxShadow: '0 0 0 rgba(0,0,0,0)' } },
      { offset: '100%', style: { boxShadow: '0 0 12px rgba(255,255,255,0.8)' } }
    ],
    land: [
      { offset: '0%', style: { transform: 'scale(0.6)', opacity: 0 } },
      { offset: '100%', style: { transform: 'scale(1)', opacity: 1 } }
    ]
  });

  const glow = makeNode();
  attach(glow, { animationName: 'incoming-glow', animationDuration: '200ms', animationTimingFunction: 'linear' });
  tick(7000);
  tick(7100);
  assert.match(glow._animatedStyle.boxShadow, /6px/);
  assert.match(glow._animatedStyle.boxShadow, /rgba\(127\.5/);

  const landed = makeNode();
  attach(landed, { animationName: 'land', animationDuration: '200ms', animationTimingFunction: 'linear' });
  tick(8000);
  tick(8100);
  assert.match(landed._animatedStyle.transform, /scale\(0\.8\)/);
  assert.ok(Math.abs(landed._animatedStyle.opacity - 0.5) < 1e-9);
});

test('prefers-reduced-motion：动画一帧内结束，不留永久覆盖层', () => {
  setReducedMotion(true);
  setActiveKeyframes({
    fade: [
      { offset: '0%', style: { opacity: 0 } },
      { offset: '100%', style: { opacity: 1 } }
    ]
  });
  const node = makeNode();
  attach(node, {
    animationName: 'fade',
    animationDuration: '2s',
    animationIterationCount: 'infinite'
  });

  tick(9000);
  assert.equal(node._cssAnimations[0].playState, 'finished');
  assert.equal(node._animatedStyle, undefined);
  assert.equal(node.getAnimations().length, 0);
});

test('.01ms !important 降级块不会变成永久动画', () => {
  setActiveKeyframes({
    fade: [
      { offset: '0%', style: { opacity: 0 } },
      { offset: '100%', style: { opacity: 1 } }
    ]
  });
  const node = makeNode();
  attach(node, {
    animationName: 'fade',
    animationDuration: '.01ms',
    animationIterationCount: 'infinite'
  });

  tick(10000);
  assert.equal(node._cssAnimations[0].playState, 'finished');
  assert.equal(node._animatedStyle, undefined);
  assert.equal(node.getAnimations().length, 0);
});
