import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { UINode, layoutStyleOf, setActiveRules, visualRectOf } from '../src/ui/tree.js';
import {
  cancelAllAnimations,
  cancelAnimationsFor,
  interpolateBoxShadow,
  interpolateClipPath,
  interpolateFilter,
  setActiveKeyframes,
  setReducedMotion,
  splitCssList,
  tickAnimations
} from '../src/ui/animation.js';

const created = [];

function makeNode(tag = 'div') {
  const node = new UINode(tag);
  created.push(node);
  return node;
}

function rules(style) {
  setActiveRules([{ selector: '.subject', specificity: [0, 1, 0], order: 1, style }]);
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

test('多重 animation：长写列表按索引配对，签名变化取消旧的一组', () => {
  setActiveKeyframes({
    fade: [
      { offset: '0%', style: { opacity: 0 } },
      { offset: '100%', style: { opacity: 1 } }
    ],
    slide: [
      { offset: '0%', style: { transform: 'translateX(0px)' } },
      { offset: '100%', style: { transform: 'translateX(100px)' } }
    ]
  });
  const node = makeNode();
  attach(node, {
    animationName: 'fade, slide',
    animationDuration: '200ms, 400ms',
    animationDelay: '0ms, -200ms',
    animationTimingFunction: 'linear, linear',
    animationIterationCount: '1, 1',
    animationDirection: 'normal, normal',
    animationFillMode: 'none, none',
    animationPlayState: 'running, running'
  });

  assert.equal(node._cssAnimations.length, 2);
  assert.equal(node.getAnimations().length, 2);
  assert.deepEqual(node._cssAnimations.map((a) => a.animationName), ['fade', 'slide']);
  assert.equal(node._cssAnimations[0].duration, 200);
  assert.equal(node._cssAnimations[1].duration, 400);

  // 负 delay:slide 首帧就落在时间轴中段（50% -> 50px）。
  assert.match(node._animatedStyle.transform, /translatex\(50px\)/i);
  tick(1000); // 建立基线
  tick(1100); // fade 50%，slide (100+200)/400 = 75%
  assert.ok(Math.abs(node._animatedStyle.opacity - 0.5) < 1e-9, `opacity=${node._animatedStyle.opacity}`);
  assert.match(node._animatedStyle.transform, /translatex\(75px\)/i);

  // 列表变成单个动画：旧的那一组（两个）全部取消，只保留新的 fade。
  attach(node, {
    animationName: 'fade',
    animationDuration: '200ms',
    animationTimingFunction: 'linear'
  });
  assert.equal(node._cssAnimations.length, 1);
  assert.equal(node.getAnimations().length, 1);
  assert.equal(node._animatedStyle.transform, undefined);
});

test('box-shadow 多阴影 + spread + inset，按索引配对；不支持的结构取末帧', () => {
  const value = interpolateBoxShadow(
    '0px 0px 0px rgba(0,0,0,0), inset 0 0 0px 0px #000',
    '0px 0px 10px 4px rgba(255,255,255,1), inset 0 0 20px 6px #fff',
    0.5
  );
  const shadows = splitCssList(value);
  assert.equal(shadows.length, 2);
  assert.match(shadows[0], /5px/); // blur
  assert.match(shadows[0], /2px/); // spread
  assert.match(shadows[0], /rgba\(127\.5, 127\.5, 127\.5, 0\.5\)/);
  assert.doesNotMatch(shadows[0], /inset/);
  assert.match(shadows[1], /inset/);
  assert.match(shadows[1], /10px/); // blur
  assert.match(shadows[1], /3px/); // spread

  // 单位不兼容不会崩，直接取末帧。
  assert.equal(
    interpolateBoxShadow('0 0 10em red', '0 0 20px blue', 0.25),
    '0 0 20px blue'
  );
  // inset 结构变化也取末帧。
  assert.equal(
    interpolateBoxShadow('0 0 5px red', 'inset 0 0 5px blue', 0.5),
    'inset 0 0 5px blue'
  );
  // 完全无法解析的结构不抛异常。
  assert.equal(typeof interpolateBoxShadow('drop-shadow(1px 1px red)', '0 0 4px red', 0.3), 'string');
});

test('filter / clip-path：函数逐项插值，结构不符取末帧且不崩', () => {
  assert.equal(
    interpolateFilter('blur(0px) opacity(1)', 'blur(10px) opacity(0)', 0.5),
    'blur(5px) opacity(0.5)'
  );
  assert.equal(interpolateFilter('none', 'blur(8px)', 0.5), 'blur(4px)');
  assert.equal(interpolateFilter('blur(10px)', 'none', 0.5), 'blur(5px)');
  assert.equal(interpolateFilter('url(#x)', 'blur(4px)', 0.5), 'blur(4px)');

  assert.equal(interpolateClipPath('inset(0px 0px)', 'inset(20px 40px)', 0.5), 'inset(10px 20px)');
  assert.equal(
    interpolateClipPath('circle(0px at 0px 0px)', 'circle(20px at 40px 60px)', 0.5),
    'circle(10px at 20px 30px)'
  );
  const polygon = 'polygon(0px 0px, 10px 0px, 10px 10px)';
  assert.equal(
    interpolateClipPath(polygon, 'polygon(20px 20px, 30px 20px, 30px 30px)', 0.5),
    'polygon(10px 10px, 20px 10px, 20px 20px)'
  );
  // 点数不同 / 形状不同 / 不支持的函数：取末帧。
  assert.equal(
    interpolateClipPath('polygon(0px 0px, 10px 0px)', 'polygon(0px 0px, 10px 0px, 10px 10px)', 0.5),
    'polygon(0px 0px, 10px 0px, 10px 10px)'
  );
  assert.equal(interpolateClipPath('path("M0 0")', 'circle(10px)', 0.5), 'circle(10px)');

  // 经动画时间轴走一遍，确认归一化层把新属性接上了。
  setActiveKeyframes({
    fx: [
      { offset: '0%', style: { filter: 'blur(0px)', clipPath: 'inset(0px)' } },
      { offset: '100%', style: { filter: 'blur(10px)', clipPath: 'inset(20px)' } }
    ]
  });
  const node = makeNode();
  attach(node, { animationName: 'fx', animationDuration: '200ms', animationTimingFunction: 'linear' });
  tick(6000);
  tick(6100);
  assert.match(node._animatedStyle.filter, /blur\(5px\)/);
  assert.match(node._animatedStyle.clipPath, /inset\(10px\)/);
});

test('动画事件：Animation 与节点都派发 start / iteration / end，且不影响 onfinish', () => {
  setActiveKeyframes({});
  const node = makeNode();
  const starts = [];
  const iterations = [];
  const ends = [];
  const nodeOnStart = [];
  const animStarts = [];
  let finishes = 0;

  node.addEventListener('animationstart', (event) => starts.push(event));
  node.addEventListener('animationiteration', (event) => iterations.push(event));
  node.addEventListener('animationend', (event) => ends.push(event));
  node.onanimationstart = (event) => nodeOnStart.push(event);

  const anim = node.animate(
    [{ opacity: 0 }, { opacity: 1 }],
    { duration: 100, iterations: 2, animationName: 'pop', pseudoElement: '::before' }
  );
  anim.addEventListener('animationstart', (event) => animStarts.push(event));
  anim.onanimationend = (event) => ends.push(event);
  anim.onfinish = () => { finishes++; };

  tick(3000); // 基线 + animationstart
  assert.equal(starts.length, 1);
  assert.equal(animStarts.length, 1);
  assert.equal(nodeOnStart.length, 1);
  assert.equal(starts[0].animationName, 'pop');
  assert.equal(starts[0].pseudoElement, '::before');
  assert.equal(starts[0].elapsedTime, 0);
  assert.equal(starts[0].target, node);

  tick(3050);
  tick(3100); // 第二轮开始 -> animationiteration
  assert.equal(iterations.length, 1);
  assert.equal(iterations[0].animationName, 'pop');
  assert.equal(iterations[0].elapsedTime, 0.1);

  tick(3200); // 结束 -> animationend + onfinish
  assert.equal(ends.length, 2); // 节点一次 + Animation.onanimationend 一次
  assert.ok(ends.every((event) => event.animationName === 'pop'));
  assert.ok(ends.every((event) => Math.abs(event.elapsedTime - 0.2) < 1e-9));
  assert.equal(finishes, 1);

  // removeEventListener 生效：play() 重新开始后不再收到被移除的监听。
  let removedCalls = 0;
  const handler = () => { removedCalls++; };
  anim.addEventListener('animationstart', handler);
  anim.removeEventListener('animationstart', handler);
  anim.play();
  tick(4000);
  tick(4050);
  assert.equal(removedCalls, 0);
  assert.equal(animStarts.length, 2); // 其它监听仍正常工作
  assert.equal(finishes, 1); // CSS 事件不会误触 Web Animations 的 finish
});

test('visualRectOf：布局盒经自身与祖先 transform 累积后的视觉包围盒', () => {
  const root = makeNode('div');
  const parent = makeNode('div');
  const child = makeNode('div');
  root.appendChild(parent);
  parent.appendChild(child);
  root.layout = { x: 0, y: 0, w: 400, h: 400 };
  parent.layout = { x: 100, y: 100, w: 100, h: 100 };
  child.layout = { x: 120, y: 120, w: 20, h: 20 };

  // 无 transform 时就是布局盒。
  const plain = visualRectOf(child);
  assert.equal(plain.x, 120);
  assert.equal(plain.width, 20);

  // 父 +50px、子 +10px：父先作用，再作用子，得到 +60px。
  parent.style.transform = 'translate(50px, 0px)';
  child.style.transform = 'translate(10px, 0px)';
  const moved = visualRectOf(child);
  assert.equal(moved.x, 180);
  assert.equal(moved.left, 180);
  assert.equal(moved.width, 20);
  assert.equal(moved.right, 200);

  // 旋转围绕各自 transform-origin，包围盒随动画覆盖层一起变。
  parent.style.transform = 'none';
  child.style.transform = 'none';
  const anim = child.animate(
    [{ transform: 'translate(0px, 0px)' }, { transform: 'translate(100px, 0px)' }],
    { duration: 100 }
  );
  tick(5000);
  tick(5050);
  assert.ok(Math.abs(visualRectOf(child).x - 170) < 1e-9, `x=${visualRectOf(child).x}`);
  anim.cancel();
});
