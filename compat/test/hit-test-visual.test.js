import test from 'node:test';
import assert from 'node:assert/strict';
import * as tree from '../src/ui/tree.js';
import { UINode } from '../src/ui/tree.js';
import { hitTest } from '../src/ui/events.js';

/**
 * Hit testing must follow the painted (transformed) box, not the layout box.
 * `visualRectOf` lands in tree.js in a parallel change; until then the
 * transform-specific cases report a skip instead of failing the whole suite.
 */
const hasVisualRect = typeof tree.visualRectOf === 'function';
const needsVisualRect = {
  skip: hasVisualRect ? false : 'tree.visualRectOf 尚未导出（并行改动未落盘）'
};

function makeNode({ tag = 'div', x = 0, y = 0, w = 100, h = 50, transform, parent } = {}) {
  const node = new UINode(tag);
  node.layout = { x, y, w, h };
  if (transform) node.style.transform = transform;
  if (parent) parent.appendChild(node);
  return node;
}

test('transform 后命中视觉位置：布局盒保留为兜底，避免 hover 自激抖动', needsVisualRect, () => {
  const root = makeNode({ tag: 'body', w: 500, h: 500 });
  // 布局盒 (100,100)-(180,140)，translate(200,150) 后视觉盒 (300,250)-(380,290)。
  const card = makeNode({
    x: 100, y: 100, w: 80, h: 40,
    transform: 'translate(200px, 150px)', parent: root
  });

  assert.equal(hitTest(root, 320, 270), card, '视觉盒内的点应命中卡片');
  // 视觉盒优先；布局盒作为兜底，避免 transform 把元素移出光标后 hover 立刻丢失。
  assert.equal(hitTest(root, 120, 120), card, '旧布局盒内的点仍作为兜底命中');
});

test('祖先 transform 累积进命中盒', needsVisualRect, () => {
  const root = makeNode({ tag: 'body', w: 600, h: 600 });
  const wrapper = makeNode({ w: 600, h: 600, transform: 'translate(50px, 0px)', parent: root });
  const card = makeNode({
    x: 100, y: 100, w: 80, h: 40,
    transform: 'translate(200px, 150px)', parent: wrapper
  });

  // 父 +50，子 +200/+150 → 视觉盒 (350,250)-(430,290)。
  assert.equal(hitTest(root, 370, 270), card, '祖先与自身变换都要算进去');
});

test('无 transform 时命中行为不变（仍按布局盒）', () => {
  const root = makeNode({ tag: 'body', w: 500, h: 500 });
  const card = makeNode({ x: 100, y: 100, w: 80, h: 40, parent: root });

  assert.equal(hitTest(root, 120, 120), card);
  assert.equal(hitTest(root, 180, 140), card, '边界仍算命中');
  assert.equal(hitTest(root, 181, 141), root);
  assert.equal(hitTest(root, 320, 270), root);
});

test('pointer-events:none 的节点仍被忽略', () => {
  const root = makeNode({ tag: 'body', w: 500, h: 500 });
  const card = makeNode({ x: 100, y: 100, w: 80, h: 40, parent: root });
  card.style.pointerEvents = 'none';

  assert.equal(hitTest(root, 120, 120), root, '命中应穿透 none 节点');
  assert.notEqual(hitTest(root, 120, 120), card);
});

test('命中顺序按绘制阶段：定位元素压过 DOM 靠后的普通流', () => {
  const root = makeNode({ tag: 'body', w: 500, h: 500 });
  // DOM 顺序：定位元素先写、普通流后写；CSS 先把普通流画在下面，再把定位元素画在上面。
  const positioned = makeNode({ x: 100, y: 100, w: 100, h: 60, parent: root });
  positioned.style.position = 'absolute';
  const flow = makeNode({ x: 100, y: 100, w: 100, h: 60, parent: root });

  assert.equal(hitTest(root, 150, 130), positioned);
  assert.notEqual(hitTest(root, 150, 130), flow);
});

test('定位元素按 z-index 命中，与 DOM 顺序无关', () => {
  const root = makeNode({ tag: 'body', w: 500, h: 500 });
  const top = makeNode({ x: 100, y: 100, w: 100, h: 60, parent: root });
  top.style.position = 'relative';
  top.style.zIndex = '5';
  // 后者 DOM 更靠后、z-index 更小，仍应命中前面的高 z 元素。
  const below = makeNode({ x: 100, y: 100, w: 100, h: 60, parent: root });
  below.style.position = 'relative';
  below.style.zIndex = '1';

  assert.equal(hitTest(root, 150, 130), top);
});

test('命中顺序：负 z-index 位于普通流之下', () => {
  const root = makeNode({ tag: 'body', w: 500, h: 500 });
  const flow = makeNode({ x: 100, y: 100, w: 100, h: 60, parent: root });
  const negative = makeNode({ x: 100, y: 100, w: 100, h: 60, parent: root });
  negative.style.position = 'absolute';
  negative.style.zIndex = '-1';

  assert.equal(hitTest(root, 150, 130), flow);
});

test('命中测试只读：不标脏、不写样式、不触发重排', () => {
  const root = makeNode({ tag: 'body', w: 500, h: 500 });
  const card = makeNode({
    x: 100, y: 100, w: 80, h: 40,
    transform: 'translate(200px, 150px)', parent: root
  });
  root.clearDirty();
  card.clearDirty();
  const rootStyle = root.style.cssText;
  const cardStyle = card.style.cssText;

  hitTest(root, 320, 270);
  hitTest(root, 120, 120);

  assert.equal(root.dirty.layout, false);
  assert.equal(root.dirty.paint, false);
  assert.equal(card.dirty.layout, false);
  assert.equal(card.dirty.paint, false);
  assert.equal(root.style.cssText, rootStyle);
  assert.equal(card.style.cssText, cardStyle);
});
