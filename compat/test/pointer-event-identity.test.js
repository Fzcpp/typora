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

test('#216 left:50%+translateX(-50%) 居中底栏内按钮在视觉中心真实指针点击命中且 click=1，不点中左侧旧布局盒', () => {
  const handlers = {};
  const platform = {
    getSystemInfoSync: () => ({ pointerCoarse: false }),
    onTouchStart: (cb) => { handlers.start = cb; },
    onTouchMove: (cb) => { handlers.move = cb; },
    onTouchEnd: (cb) => { handlers.end = cb; },
    now: () => 0, raf: () => 1, caf: () => {}
  };
  const BLOCK = { display: 'block', visibility: 'visible', pointerEvents: 'auto', position: 'static', zIndex: 'auto' };
  const root = new UINode('body');
  root.layout = { x: 0, y: 0, w: 390, h: 844 };
  root._computed = { ...BLOCK };
  const hud = new UINode('div');
  hud.layout = { x: 0, y: 0, w: 390, h: 844 };
  hud._computed = { ...BLOCK, position: 'absolute', pointerEvents: 'none' };
  root.appendChild(hud);
  const bb = new UINode('div');
  bb.layout = { x: 195, y: 714.8, w: 378, h: 119.2 };
  bb._computed = { ...BLOCK, position: 'absolute', zIndex: '3', transform: 'translateX(-50%)' };
  hud.appendChild(bb);
  const sp = new UINode('div');
  sp.layout = { x: 204, y: 723.8, w: 175, h: 51.2 };
  sp._computed = { ...BLOCK, position: 'relative' };
  bb.appendChild(sp);
  const roll = new UINode('b');
  roll.layout = { x: 272.074, y: 744.8, w: 38.852, h: 25.2 };
  roll._computed = { ...BLOCK };
  sp.appendChild(roll);
  const btn = new UINode('button');
  btn.layout = { x: 385, y: 723.8, w: 179, h: 51.2 };
  btn._computed = { ...BLOCK };
  bb.appendChild(btn);

  const seen = { btnDown: 0, btnClick: 0, btnPd: 0, spDown: 0, rollDown: 0 };
  btn.addEventListener('pointerdown', () => { seen.btnDown += 1; });
  btn.addEventListener('click', () => { seen.btnClick += 1; });
  sp.addEventListener('pointerdown', () => { seen.spDown += 1; });
  roll.addEventListener('pointerdown', () => { seen.rollDown += 1; });

  const input = createInput(platform, () => root, () => null);
  const br = btn.getBoundingClientRect();
  assert.ok(Math.abs(br.x - 196) < 1e-6, 'btn visual x = 196');
  const cx = br.x + br.width / 2, cy = br.y + br.height / 2;
  assert.equal(input.hitTest(cx, cy), btn, 'input.hitTest 在视觉中心命中按钮');

  const ev = (x, y) => ({ touches: [{ x, y }], changedTouches: [{ x, y }] });
  handlers.start(ev(cx, cy));
  handlers.end(ev(cx, cy));

  assert.equal(seen.btnDown, 1, 'pointerdown 到达按钮 1 次');
  assert.equal(seen.btnClick, 1, 'click 到达按钮 1 次');
  assert.equal(seen.spDown, 0, '左侧 .sp-box 不应抢点击');
  assert.equal(seen.rollDown, 0, '<b class=roll> 不应抢点击');
});


test('input 原生行为 #215：真实合成指针点击 checkbox 中心翻转 checked 且 click=1，点击 range 轨道后键盘步进同向合理', () => {
  const handlers = {};
  const platform = {
    getSystemInfoSync: () => ({ pointerCoarse: false }),
    onTouchStart: (cb) => { handlers.start = cb; },
    onTouchMove: (cb) => { handlers.move = cb; },
    onTouchEnd: (cb) => { handlers.end = cb; },
    now: () => 0, raf: () => 1, caf: () => {}
  };
  const BLOCK = { display: 'block', visibility: 'visible', pointerEvents: 'auto', position: 'static', zIndex: 'auto' };
  const root = new UINode('div');
  root.layout = { x: 0, y: 0, w: 390, h: 844 };
  root._computed = { ...BLOCK };
  const cb = new UINode('input');
  cb.attrs.type = 'checkbox';
  cb.setAttribute('checked', '');
  cb.layout = { x: 20, y: 20, w: 20, h: 20 };
  cb._computed = { ...BLOCK };
  root.appendChild(cb);
  const rg = new UINode('input');
  rg.attrs.type = 'range'; rg.attrs.min = '0'; rg.attrs.max = '100'; rg.attrs.step = '5'; rg.attrs.value = '80';
  rg.layout = { x: 50, y: 100, w: 200, h: 16 };
  rg._computed = { ...BLOCK };
  root.appendChild(rg);

  let cbClick = 0;
  cb.addEventListener('click', () => { cbClick += 1; });
  const input = createInput(platform, () => root, () => null);
  const ev = (x, y) => ({ touches: [{ x, y }], changedTouches: [{ x, y }] });

  handlers.start(ev(30, 30));
  handlers.end(ev(30, 30));
  assert.equal(cbClick, 1, '真实指针点击触发 click 1 次');
  assert.equal(cb.checked, false, 'checked true→false');

  handlers.start(ev(30, 30));
  handlers.end(ev(30, 30));
  assert.equal(cb.checked, true, '再次点击 true 翻回 true');

  // 点 range 轨道靠右位置（x=235 在 50..250 内），随后按 ArrowRight
  handlers.start(ev(235, 108));
  handlers.end(ev(235, 108));
  const afterClick = Number(rg.value);
  assert.ok(Number.isFinite(afterClick) && afterClick >= 80, '点轨道右侧后 value 应合理移动或保持 80，实际 ' + rg.value);
  const keyEvt = { type: 'keydown', key: 'ArrowRight' };
  input; // input handle created; keyboard default invoked directly as host keydown default step
  rg._applyNativeKeyDefault(keyEvt);
  assert.ok(Number(rg.value) > afterClick, 'ArrowRight 后 value 大于点轨道后的值，实际 ' + rg.value + ' vs ' + afterClick);
});

