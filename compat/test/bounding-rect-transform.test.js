import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode } from '../src/ui/tree.js';
import { transformMatrix } from '../src/css/transform.js';

/**
 * getBoundingClientRect() is the geometry games use to aim effects. Layout
 * x/y are pre-transform, so the returned rect must accumulate ancestor
 * transforms exactly like hit testing does. The sheep-sheep tray is centred
 * with `left: 50%; transform: translateX(-50%)`; ignoring the ancestor
 * transform put every slot half a panel to the right, so the flying tile
 * landed outside the tray.
 */

function makeNode({ tag = 'div', x = 0, y = 0, w = 100, h = 50, style = {}, parent } = {}) {
  const node = new UINode(tag);
  node.layout = { x, y, w, h };
  Object.assign(node.style, style);
  if (parent) parent.appendChild(node);
  return node;
}

test('getBoundingClientRect 累积祖先 translateX(-50%)（羊了个羊卡槽）', () => {
  const body = makeNode({ tag: 'body', w: 1000, h: 900, style: { position: 'relative' } });
  const panel = makeNode({
    x: 500, y: 780, w: 450, h: 102,
    style: { position: 'absolute', left: '50%', bottom: '18px', transform: 'translateX(-50%)' },
    parent: body
  });
  const slot = makeNode({ x: 515, y: 814, w: 54, h: 54, parent: panel });

  const panelRect = panel.getBoundingClientRect();
  assert.equal(panelRect.x, 275, '面板自身 transform 后应从 275 开始');
  assert.equal(panelRect.width, 450);

  const rect = slot.getBoundingClientRect();
  assert.equal(rect.x, 290, '卡槽必须跟着面板左移 225px');
  assert.equal(rect.y, 814);
  assert.equal(rect.width, 54);
  assert.equal(rect.height, 54);
});

test('getBoundingClientRect 按根到叶顺序累积多层 transform', () => {
  const body = makeNode({ tag: 'body', w: 600, h: 600 });
  const root = makeNode({
    x: 0, y: 0, w: 600, h: 600,
    style: { transform: 'translate(10px, 20px)' }, parent: body
  });
  const wrapper = makeNode({
    x: 100, y: 100, w: 200, h: 200,
    style: { transform: 'translate(50px, 0px)' }, parent: root
  });
  const card = makeNode({
    x: 150, y: 130, w: 80, h: 40,
    style: { transform: 'translate(200px, 150px) scale(2)' }, parent: wrapper
  });

  // 布局中心 (190,150)；祖先 +10/+20、+50/+0，自身 +200/+150 → 中心 (450,320)。
  // scale(2) 围绕中心放大到 160×80，左上角因此是 (370,280)。
  const rect = card.getBoundingClientRect();
  assert.equal(rect.x, 370);
  assert.equal(rect.y, 280);
  assert.equal(rect.width, 160);
  assert.equal(rect.height, 80);
});

test('无 transform 时 getBoundingClientRect 保持布局盒', () => {
  const body = makeNode({ tag: 'body', w: 500, h: 500 });
  const card = makeNode({ x: 100, y: 120, w: 80, h: 40, parent: body });

  assert.deepEqual(card.getBoundingClientRect(), {
    x: 100, y: 120, left: 100, top: 120,
    width: 80, height: 40, right: 180, bottom: 160
  });
});

test('transformMatrix 保留合法的 0 缩放（scaleX(0)/scale(0) 不能退化成 1）', () => {
  const sx = transformMatrix({ transform: 'scaleX(0)' }, 30, 13, {});
  assert.equal(sx.a, 0);
  assert.equal(sx.d, 1);
  const all = transformMatrix({ transform: 'scale(0)' }, 30, 13, {});
  assert.equal(all.a, 0);
  assert.equal(all.d, 0);
  const half = transformMatrix({ transform: 'scaleX(0.5)' }, 30, 13, {});
  assert.equal(half.a, 0.5);
});
