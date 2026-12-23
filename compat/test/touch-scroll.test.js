import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode } from '../src/ui/tree.js';
import { createInput } from '../src/ui/events.js';

const BLOCK = {
  display: 'block', visibility: 'visible', pointerEvents: 'auto',
  position: 'static', zIndex: 'auto'
};

function makeInput() {
  const handlers = {};
  const rafs = new Map();
  let rafId = 0;
  let time = 0;
  const platform = {
    getSystemInfoSync: () => ({ pointerCoarse: true }),
    onTouchStart: (cb) => { handlers.start = cb; },
    onTouchMove: (cb) => { handlers.move = cb; },
    onTouchEnd: (cb) => { handlers.end = cb; },
    now: () => time,
    raf: (cb) => { const id = ++rafId; rafs.set(id, cb); return id; },
    caf: (id) => { rafs.delete(id); }
  };
  return {
    platform, handlers, rafs,
    advance(ms) { time += ms; },
    setTime(ms) { time = ms; },
    runFrames(count, dt = 16) {
      for (let index = 0; index < count; index += 1) {
        time += dt;
        const callbacks = [...rafs.values()];
        rafs.clear();
        for (const callback of callbacks) callback(time);
      }
    }
  };
}

function makeTree({ horizontal = false } = {}) {
  const root = new UINode('div');
  root.layout = { x: 0, y: 0, w: 320, h: 240 };
  root._computed = { ...BLOCK };
  const scroller = new UINode('div');
  scroller.layout = { x: 20, y: 20, w: 200, h: 120 };
  scroller._computed = horizontal
    ? { ...BLOCK, overflowX: 'auto', overflowY: 'visible' }
    : { ...BLOCK, overflowY: 'auto', overflowX: 'visible' };
  root.appendChild(scroller);
  const rows = [];
  for (let index = 0; index < 10; index += 1) {
    const row = new UINode('div');
    row.layout = horizontal
      ? { x: 20 + index * 60, y: 20, w: 60, h: 120 }
      : { x: 20, y: 20 + index * 40, w: 200, h: 40 };
    row._computed = { ...BLOCK };
    scroller.appendChild(row);
    rows.push(row);
  }
  return { root, scroller, rows };
}

function touchEvent(x, y) {
  const point = { x, y };
  return { touches: [point], changedTouches: [point] };
}

function setup({ horizontal = false } = {}) {
  const harness = makeInput();
  const tree = makeTree({ horizontal });
  const stats = { clicks: 0, pointerdowns: 0, pointermoves: 0, pointerups: 0, cancels: 0, scrolls: 0 };
  for (const row of tree.rows) {
    row.addEventListener('click', () => { stats.clicks += 1; });
    row.addEventListener('pointerdown', () => { stats.pointerdowns += 1; });
    row.addEventListener('pointermove', () => { stats.pointermoves += 1; });
    row.addEventListener('pointerup', () => { stats.pointerups += 1; });
    row.addEventListener('pointercancel', () => { stats.cancels += 1; });
  }
  tree.scroller.addEventListener('scroll', () => { stats.scrolls += 1; });
  const input = createInput(harness.platform, () => tree.root, () => null);
  const start = (x, y) => harness.handlers.start(touchEvent(x, y));
  const move = (x, y) => harness.handlers.move(touchEvent(x, y));
  const end = (x, y) => harness.handlers.end(touchEvent(x, y));
  return { ...harness, ...tree, stats, input, start, move, end };
}

test('拖动滚动容器：扣掉 15px slop，取消点击并派发 pointercancel', () => {
  const page = setup();
  page.start(100, 110);
  assert.equal(page.stats.pointerdowns, 1);
  page.move(100, 90);
  assert.equal(page.scroller.scrollTop, 5, '总位移 20px，滚动 5px');
  assert.equal(page.stats.cancels, 1, '原生滚动接管时派发 pointercancel');
  page.move(100, 60);
  assert.equal(page.scroller.scrollTop, 35, '总位移 50px，滚动 35px');
  assert.equal(page.stats.pointermoves, 0, '接管滚动后不再派发 pointermove');
  page.end(100, 60);
  assert.equal(page.stats.clicks, 0, '拖动结束不触发 click');
  assert.equal(page.stats.pointerups, 0, '拖动结束不派发 pointerup');
  assert.equal(page.scroller.scrollTop, 35, '停顿松手后不再惯性滚动');
  assert.ok(page.stats.scrolls >= 2);
});

test('小位移或轻点仍走点击，不滚动', () => {
  const page = setup();
  page.start(100, 40);
  page.move(100, 33);
  page.end(100, 33);
  assert.equal(page.scroller.scrollTop, 0);
  assert.equal(page.stats.clicks, 1);
  assert.equal(page.stats.pointerups, 1);
  assert.equal(page.stats.cancels, 0);
});

test('横向滚动容器也支持拖动', () => {
  const page = setup({ horizontal: true });
  page.start(150, 80);
  page.move(100, 80);
  assert.equal(page.scroller.scrollLeft, 35);
  assert.equal(page.scroller.scrollTop, 0);
  page.end(100, 80);
  assert.equal(page.stats.clicks, 0);
});

test('快速松手触发惯性并在边界/阈值处停下', () => {
  const page = setup();
  page.setTime(0);
  page.start(100, 110);
  page.advance(16);
  page.move(100, 80);
  page.advance(16);
  page.move(100, 70);
  assert.equal(page.scroller.scrollTop, 25);
  page.end(100, 70);
  assert.ok(page.rafs.size > 0, '松手后应启动惯性 rAF');
  page.runFrames(3);
  assert.ok(page.scroller.scrollTop > 25, '惯性继续推动 scrollTop');
  page.runFrames(80);
  assert.equal(page.rafs.size, 0, '惯性结束后不再占用 rAF');
  assert.equal(page.scroller.scrollTop, 280, '停在最大滚动距离');
});

test('停住 100ms 以上再松手不触发惯性', () => {
  const page = setup();
  page.setTime(0);
  page.start(100, 110);
  page.advance(16);
  page.move(100, 80);
  page.advance(16);
  page.move(100, 70);
  page.advance(200);
  page.end(100, 70);
  assert.equal(page.rafs.size, 0);
  assert.equal(page.scroller.scrollTop, 25);
});

test('关闭开关时不接管拖动，仍派发 pointermove', () => {
  const page = setup();
  globalThis.__typoraDisableTouchDragScroll = true;
  try {
    page.start(100, 110);
    page.move(100, 60);
    assert.equal(page.scroller.scrollTop, 0);
    assert.equal(page.stats.pointermoves, 1);
    page.end(100, 60);
    assert.equal(page.stats.cancels, 0);
  } finally {
    delete globalThis.__typoraDisableTouchDragScroll;
  }
});

test('非滚动区域的拖动保持原有指针行为', () => {
  const page = setup();
  const outside = new UINode('div');
  outside.layout = { x: 250, y: 20, w: 50, h: 180 };
  outside._computed = { ...BLOCK };
  page.root.appendChild(outside);
  outside.addEventListener('pointermove', () => { page.stats.pointermoves += 1; });
  page.start(270, 100);
  page.move(270, 40);
  assert.equal(page.scroller.scrollTop, 0);
  assert.equal(page.stats.pointermoves, 1);
  page.end(270, 40);
});

test('滚到边界被钳住后反向拖动立即回滚', () => {
  const page = setup();
  page.start(100, 110);
  page.move(100, -300);
  assert.equal(page.scroller.scrollTop, 280, '超过最大滚动距离被钳住');
  page.move(100, -270);
  assert.equal(page.scroller.scrollTop, 250, '反向拖动从边界立即回滚，不用先退掉超出的位移');
  page.end(100, -270);
});

test('SCROLL-PAINT-1 触摸拖动与惯性写 scrollTop 走 paint 标脏并触发 scroll 事件，落点与 legacy 一致', () => {
  const run = (legacy) => {
    const prev = globalThis.__typoraScrollDirtyLayoutLegacy;
    if (legacy) globalThis.__typoraScrollDirtyLayoutLegacy = true;
    else delete globalThis.__typoraScrollDirtyLayoutLegacy;
    try {
      const page = setup();
      page.scroller.clearDirty();
      page.root.clearDirty();
      let sawLayoutDirtyOnPaintScroll = false;
      const onScroll = () => { if (page.scroller.dirty.layout && !legacy) sawLayoutDirtyOnPaintScroll = true; };
      page.scroller.addEventListener('scroll', onScroll);
      page.setTime(0);
      page.start(100, 110);
      page.advance(16);
      page.move(100, 80);
      page.advance(16);
      page.move(100, 70);
      page.end(100, 70);
      page.runFrames(80);
      return { finalScrollTop: page.scroller.scrollTop, scrolls: page.stats.scrolls, sawLayoutDirtyOnPaintScroll, rafsLeft: page.rafs.size };
    } finally {
      if (prev === undefined) delete globalThis.__typoraScrollDirtyLayoutLegacy;
      else globalThis.__typoraScrollDirtyLayoutLegacy = prev;
    }
  };
  const def = run(false);
  const leg = run(true);
  assert.ok(def.finalScrollTop > 25, '触摸滑动与惯性正常推动 scrollTop');
  assert.equal(def.sawLayoutDirtyOnPaintScroll, false, '默认模式触摸滚动不再标 layout 脏');
  assert.deepEqual(def, leg, '触摸拖动+惯性最终 scrollTop 与 scroll 事件次数与 legacy 完全一致');
});
