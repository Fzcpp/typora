import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { UINode, layoutStyleOf } from '../src/ui/tree.js';
import {
  cancelAllAnimations,
  cancelAnimationsFor,
  interpolateTransform,
  resolveEasing,
  setReducedMotion,
  tickAnimations
} from '../src/ui/animation.js';

const createdNodes = [];

function makeNode(base = {}) {
  const node = new UINode('img');
  node.style.transform = base.transform ?? 'translate(0px, 0px)';
  node.style.opacity = base.opacity ?? 1;
  createdNodes.push(node);
  return node;
}

afterEach(() => {
  setReducedMotion(false);
  for (const node of createdNodes) cancelAnimationsFor(node);
  createdNodes.length = 0;
  cancelAllAnimations();
});

test('reduced-motion 不禁用 Element.animate（飞牌弧线仍要可见）', () => {
  setReducedMotion(true);
  const node = makeNode();
  const anim = node.animate([
    { transform: 'translate(0px, 0px) scale(1) rotate(0deg)', opacity: 1 },
    { transform: 'translate(50px, -15px) scale(1.08) rotate(10deg)', opacity: 1, offset: 0.52 },
    { transform: 'translate(100px, -30px) scale(0.64) rotate(0deg)', opacity: 0.95 }
  ], { duration: 340, easing: 'cubic-bezier(.3,.72,.26,1)', fill: 'forwards' });

  tick(1000);
  tick(1170);
  assert.equal(anim.playState, 'running', 'WAAPI 不应被压缩成即时动画');
  assert.ok(node._animatedStyle && node._animatedStyle.transform.includes('translate('));
  tick(1400);
  assert.equal(anim.playState, 'finished');
});

test('reduced-motion 仍会压缩 CSS animation / transition', () => {
  setReducedMotion(true);
  const node = makeNode();
  // createAnimation 的 CSS 标记在 tree.js 里设置；这里模拟同样的内部标记。
  const anim = node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
  anim._cssAnimation = true;
  tick(2000);
  assert.equal(anim.playState, 'finished');
  assert.equal(node._animatedStyle, undefined);
});

test('飞牌数组关键帧：逐函数插值 + onfinish + fill:forwards', async () => {
  const node = makeNode();
  const anim = node.animate([
    { transform: 'translate(0px,0px) scale(1) rotate(0deg)', opacity: 1 },
    { transform: 'translate(50px,-15px) scale(1.08) rotate(10deg)', opacity: 1, offset: 0.52 },
    { transform: 'translate(100px,-30px) scale(0.64) rotate(0deg)', opacity: 0.95 }
  ], { duration: 340, easing: 'cubic-bezier(.3,.72,.26,1)', fill: 'forwards' });

  let finishes = 0;
  anim.onfinish = () => { finishes++; };

  tick(1000); // 首帧只建立时间基线
  tick(1170); // 170ms / 340ms = 0.5（经 cubic-bezier 加速）
  const mid = node._animatedStyle;
  assert.ok(mid && mid.transform.includes('translate('));
  const midX = parseFloat(/translate\(\s*([+-]?[\d.]+)px/.exec(mid.transform)[1]);
  assert.ok(midX > 0 && midX < 100, `中途 x=${midX}`);
  assert.ok(mid.opacity < 1 && mid.opacity > 0.95, `中途 opacity=${mid.opacity}`);
  assert.equal(anim.playState, 'running');
  assert.equal(finishes, 0);

  tick(1400);
  assert.equal(anim.playState, 'finished');
  assert.equal(finishes, 1);
  assert.match(node._animatedStyle.transform, /translate\(100px, -30px\)/);
  assert.equal(node._animatedStyle.opacity, 0.95);
  await anim.finished;
});

test('对象形式关键帧与 offset', () => {
  const node = makeNode();
  const anim = node.animate({
    transform: ['translate(0px,0px)', 'translate(200px,0px)'],
    opacity: [1, 0],
    offset: [0, 1]
  }, { duration: 200 });

  tick(2000);
  tick(2100);
  assert.match(node._animatedStyle.transform, /translate\(100px, 0px\)/);
  assert.equal(node._animatedStyle.opacity, 0.5);
  anim.cancel();
});

test('cubic-bezier(.3,.72,.26,1) 不退化成 linear', () => {
  const custom = resolveEasing('cubic-bezier(.3,.72,.26,1)');
  const middle = custom(0.5);
  assert.ok(middle > 0.65 && middle < 0.95, `ease(0.5)=${middle}`);
  assert.equal(custom(0), 0);
  assert.equal(custom(1), 1);
  assert.ok(resolveEasing('ease-in')(0.5) < 0.5);
  assert.ok(resolveEasing('ease-out')(0.5) > 0.5);
  assert.equal(resolveEasing('linear')(0.37), 0.37);
});

test('负 delay 从时间轴中段开始', () => {
  const node = makeNode();
  const anim = node.animate([
    { transform: 'translate(0px,0px)', opacity: 0 },
    { transform: 'translate(100px,0px)', opacity: 1 }
  ], { duration: 1000, delay: -500 });

  tick(3000);
  assert.match(node._animatedStyle.transform, /translate\(50px, 0px\)/);
  assert.equal(node._animatedStyle.opacity, 0.5);
  assert.equal(anim.currentTime, 0);
  anim.cancel();
});

test('paused 不推进，play() 后从原进度继续', () => {
  const node = makeNode();
  const anim = node.animate([
    { transform: 'translate(0px,0px)' },
    { transform: 'translate(100px,0px)' }
  ], { duration: 1000 });

  tick(4000);
  tick(4100);
  assert.match(node._animatedStyle.transform, /translate\(10px, 0px\)/);
  anim.pause();
  assert.equal(anim.playState, 'paused');
  assert.equal(node.getAnimations().length, 1);

  tick(5000);
  assert.match(node._animatedStyle.transform, /translate\(10px, 0px\)/);
  anim.play();
  tick(6000); // 重新对时，不跳帧
  assert.match(node._animatedStyle.transform, /translate\(10px, 0px\)/);
  tick(6100);
  assert.match(node._animatedStyle.transform, /translate\(20px, 0px\)/);
  anim.cancel();
});

test('cancel 撤销覆盖层、触发 oncancel，且不污染 _computed', () => {
  const node = makeNode();
  const base = layoutStyleOf(node).transform;
  let cancels = 0;
  const anim = node.animate([
    { transform: 'translate(0px,0px)' },
    { transform: 'translate(100px,0px)' }
  ], { duration: 1000 });
  anim.oncancel = () => { cancels++; };

  tick(7000);
  tick(7100);
  assert.notEqual(node._animatedStyle.transform, base);
  assert.equal(node._computed.transform, base); // 级联缓存没被动画写脏

  anim.cancel();
  assert.equal(node._animatedStyle, undefined);
  assert.equal(layoutStyleOf(node).transform, base);
  assert.equal(cancels, 1);
  assert.equal(anim.playState, 'idle');
});

test('fill:forwards 的末帧在 finish 后保留，在 remove() 时撤销', () => {
  const node = makeNode();
  const parent = new UINode('div');
  parent.appendChild(node);
  const anim = node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, fill: 'forwards' });

  tick(8000);
  tick(8200);
  assert.equal(anim.playState, 'finished');
  assert.equal(node._animatedStyle.opacity, 0);
  assert.equal(node.getAnimations().length, 0); // 已结束的不算活跃

  node.remove(); // Lit 式 teardown：remove() 必须取消动画
  assert.equal(node._animatedStyle, undefined);
  assert.equal(layoutStyleOf(node).opacity, 1);
});

test('多动画独立叠加，finished Promise 与事件监听可用', async () => {
  const node = makeNode();
  const transformAnim = node.animate([
    { transform: 'translate(0px,0px)' },
    { transform: 'translate(60px,0px)' }
  ], { duration: 100 });
  const opacityAnim = node.animate([{ opacity: 1 }, { opacity: 0.2 }], { duration: 200 });
  assert.equal(node.getAnimations().length, 2);

  let finishEvents = 0;
  opacityAnim.addEventListener('finish', () => { finishEvents++; });

  tick(9000);
  tick(9050);
  assert.match(node._animatedStyle.transform, /translate\(30px, 0px\)/);
  assert.equal(node._animatedStyle.opacity, 0.8);

  tick(9150); // transform 动画结束（无 fill，撤销自己的覆盖）；opacity 仍在跑
  assert.equal(transformAnim.playState, 'finished');
  assert.equal(node._animatedStyle.transform, undefined); // 已撤销，回落到级联值
  assert.equal(layoutStyleOf(node).transform, 'translate(0px, 0px)');
  assert.ok(Math.abs(node._animatedStyle.opacity - 0.4) < 1e-9);

  tick(9200); // opacity 也结束
  assert.equal(opacityAnim.playState, 'finished');
  assert.equal(finishEvents, 1);
  await opacityAnim.finished;
});

test('动画帧只标 paint，绝不标 layout，也不写 node.style', () => {
  const root = new UINode('body');
  const node = new UINode('img');
  root.appendChild(node);
  node.style.transform = 'none';
  node.style.opacity = 1;
  root.clearDirty();
  node.clearDirty();
  const before = node.style.cssText;

  const anim = node.animate([
    { transform: 'translate(0px,0px)' },
    { transform: 'translate(10px,0px)' }
  ], { duration: 1000 });

  tick(10000);
  tick(10100);
  assert.equal(root.dirty.layout, false);
  assert.equal(root.dirty.paint, true);
  assert.equal(node.style.cssText, before);
  anim.cancel();
});

test('iterations 与 alternate 方向', () => {
  const node = makeNode();
  const anim = node.animate([
    { transform: 'translate(0px,0px)' },
    { transform: 'translate(100px,0px)' }
  ], { duration: 100, iterations: 2, direction: 'alternate' });

  tick(11000);
  tick(11050); // 第一轮 50% -> 50px
  assert.match(node._animatedStyle.transform, /translate\(50px, 0px\)/);
  tick(11125); // 第二轮 25%，反向 -> 75px
  assert.match(node._animatedStyle.transform, /translate\(75px, 0px\)/);
  tick(11200);
  assert.equal(anim.playState, 'finished');
  anim.cancel();
});

test('transform 按函数类型分别插值，不退化成矩阵', () => {
  const middle = interpolateTransform(
    'translate(0px,0px) scale(1) rotate(0deg)',
    'translate(100px,50px) scale(2) rotate(90deg)',
    0.5
  );
  assert.match(middle, /translate\(50px, 25px\)/);
  assert.match(middle, /scale\(1\.5/);
  assert.match(middle, /rotate\(45deg\)/);

  // 两侧函数类型不同也不崩：按恒等函数补齐。
  const odd = interpolateTransform('rotate(10deg)', 'translate(10px,10px)', 0.5);
  assert.ok(odd.includes('rotate(') && odd.includes('translate('));
});

function tick(now) {
  // 直接调宿主会调用的入口，不依赖 boot/rAF。
  return tickAnimations(now);
}
