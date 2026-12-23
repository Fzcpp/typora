import test from 'node:test';
import assert from 'node:assert/strict';
import * as tree from '../src/ui/tree.js';
import { UINode } from '../src/ui/tree.js';
import { createInput } from '../src/ui/events.js';
import { setLayoutHost } from '../src/ui/layout-host.js';

const BLOCK = {
  display: 'block', visibility: 'visible', pointerEvents: 'auto',
  position: 'static', zIndex: 'auto'
};

function makeInput() {
  const handlers = {};
  const platform = {
    getSystemInfoSync: () => ({ pointerCoarse: true }),
    onTouchStart: (cb) => { handlers.start = cb; },
    onTouchMove: (cb) => { handlers.move = cb; },
    onTouchEnd: (cb) => { handlers.end = cb; },
    now: () => 0,
    raf: () => 1,
    caf: () => {}
  };
  return { platform, handlers };
}

function touchEvent(x, y) {
  const point = { x, y };
  return { touches: [point], changedTouches: [point] };
}

function makeTree({ scroller = false } = {}) {
  const root = new UINode('div');
  root.layout = { x: 0, y: 0, w: 320, h: 240 };
  root._computed = { ...BLOCK };
  let host = root;
  if (scroller) {
    const scroll = new UINode('div');
    scroll.layout = { x: 20, y: 20, w: 200, h: 120 };
    scroll._computed = { ...BLOCK, overflowY: 'auto', overflowX: 'visible' };
    root.appendChild(scroll);
    host = scroll;
  }
  const target = new UINode('button');
  target.layout = scroller ? { x: 20, y: 20, w: 200, h: 200 } : { x: 20, y: 20, w: 120, h: 60 };
  target._computed = { ...BLOCK };
  host.appendChild(target);
  return { root, target };
}

test('合成 pointer 事件携带一致 pointerId，按住→拖动→松手的释放链不被 id 过滤丢弃（PAT-32）', () => {
  const harness = makeInput();
  const { root, target } = makeTree();
  const seen = { down: null, move: null, up: null, click: 0 };
  target.addEventListener('pointerdown', (event) => {
    seen.down = { pointerId: event.pointerId, button: event.button, buttons: event.buttons, isPrimary: event.isPrimary, pointerType: event.pointerType };
  });
  target.addEventListener('pointermove', (event) => {
    seen.move = { pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY };
  });
  target.addEventListener('pointerup', (event) => {
    seen.up = { pointerId: event.pointerId, isPrimary: event.isPrimary, pointerType: event.pointerType };
  });
  target.addEventListener('click', () => { seen.click += 1; });
  createInput(harness.platform, () => root, () => null);

  harness.handlers.start(touchEvent(50, 50));
  harness.handlers.move(touchEvent(52, 52));
  harness.handlers.end(touchEvent(52, 52));

  assert.ok(seen.down && seen.move && seen.up);
  assert.equal(typeof seen.down.pointerId, 'number');
  assert.notEqual(seen.down.pointerId, -1);
  assert.equal(seen.move.pointerId, seen.down.pointerId, 'pointermove 必须与 pointerdown 同一 pointerId');
  assert.equal(seen.up.pointerId, seen.down.pointerId, 'pointerup 必须与 pointerdown 同一 pointerId');
  assert.equal(seen.down.isPrimary, true);
  assert.equal(seen.up.isPrimary, true);
  assert.equal(seen.down.button, 0);
  assert.equal(seen.down.buttons, 1);
  assert.equal(seen.click, 1);

  // crossy 式释放链：down 记 id，up 按 id 匹配才提交。
  let chargeId = -1;
  let committed = 0;
  const node = new UINode('div');
  node.layout = { x: 0, y: 0, w: 200, h: 200 };
  node._computed = { ...BLOCK };
  node.addEventListener('pointerdown', (event) => { chargeId = event.pointerId ?? -1; });
  node.addEventListener('pointerup', (event) => { if (event.pointerId === chargeId) committed += 1; });
  const root2 = new UINode('div');
  root2.layout = { x: 0, y: 0, w: 320, h: 240 };
  root2._computed = { ...BLOCK };
  root2.appendChild(node);
  const h2 = makeInput();
  createInput(h2.platform, () => root2, () => null);
  h2.handlers.start(touchEvent(80, 80));
  h2.handlers.end(touchEvent(80, 80));
  assert.equal(committed, 1, 'pointerup 的 pointerId 必须命中 pointerdown 记下的 id');
});

test('滚动接管派发的 pointercancel 也带同一 pointerId', () => {
  const harness = makeInput();
  const { root, target } = makeTree({ scroller: true });
  const ids = {};
  target.addEventListener('pointerdown', (event) => { ids.down = event.pointerId; });
  target.addEventListener('pointercancel', (event) => { ids.cancel = event.pointerId; });
  createInput(harness.platform, () => root, () => null);
  harness.handlers.start(touchEvent(100, 110));
  harness.handlers.move(touchEvent(100, 85));
  assert.equal(typeof ids.down, 'number');
  assert.equal(ids.cancel, ids.down, 'pointercancel 必须与 pointerdown 同一 pointerId');
});
