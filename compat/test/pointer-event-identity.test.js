import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

// ---------------- HFLUSH-1 点击后 hover 延迟到 rAF（开关 __typoraEnableDeferHoverFlush，默认 off） ----------------

const HFLUSH_BLOCK = {
  display: 'block', visibility: 'visible', pointerEvents: 'auto',
  position: 'static', zIndex: 'auto'
};

function hflushButton(id, x, y, w, h) {
  const b = new UINode('button');
  b._id = id;
  b.attrs.id = id;
  b.layout = { x, y, w, h };
  b._computed = { ...HFLUSH_BLOCK };
  b._wantBox = { x, y, w, h };
  return b;
}

function normalizeRect(rect) {
  if (Array.isArray(rect)) return { x: rect[0], y: rect[1], w: rect[2], h: rect[3] };
  return { x: rect.left ?? rect.x, y: rect.top ?? rect.y, w: rect.width ?? rect.w, h: rect.height ?? rect.h };
}

function makeHflushScenario({ hoverWidth = 0, readGeomInClick = false, rebuildWidth = 120 } = {}) {
  const handlers = {};
  const platform = {
    getSystemInfoSync: () => ({ pointerCoarse: false }),
    onTouchStart: (cb) => { handlers.start = cb; },
    onTouchMove: (cb) => { handlers.move = cb; },
    onTouchEnd: (cb) => { handlers.end = cb; },
    now: () => 0, raf: () => 1, caf: () => {}
  };
  const root = new UINode('div');
  root.layout = { x: 0, y: 0, w: 320, h: 240 };
  root._computed = { ...HFLUSH_BLOCK };
  const btnA = hflushButton('btnA', 20, 20, 120, 60);
  root.appendChild(btnA);
  const state = {
    layoutRuns: 0, inputLayoutRuns: 0, needsLayout: false,
    newBtn: null, geomInHandler: null, geomAfterEnd: null
  };

  const layoutAll = () => {
    state.layoutRuns += 1;
    const walk = (node) => {
      if (node._wantBox) {
        const w = node !== btnA && hoverWidth > 0 && node.classList.contains('hover') ? hoverWidth : node._wantBox.w;
        node.layout = { x: node._wantBox.x, y: node._wantBox.y, w, h: node._wantBox.h };
      }
      if (node.dirty) { node.dirty.layout = false; node.dirty.paint = false; node.dirty.style = false; }
      node._paintSource = false;
      for (const child of node._children || []) walk(child);
    };
    walk(root);
    root.dirty.layout = false; root.dirty.paint = false;
    tree.takeInvalidations(root);
  };

  // 登记与 boot.js 相同形态的 layout host：只有 flushLayout() 被调时才会同步跑 pass
  setLayoutHost(() => { layoutAll(); return true; });

  btnA.addEventListener('click', () => {
    root.removeChild(btnA);
    const btnB = hflushButton('btnB', 20, 20, rebuildWidth, 60);
    btnB.addEventListener('click', () => {});
    root.appendChild(btnB);
    state.newBtn = btnB;
    state.needsLayout = true;
    if (readGeomInClick) {
      state.geomInHandler = {
        rect: normalizeRect(btnB.getBoundingClientRect()),
        offsetWidth: btnB.offsetWidth,
        offsetHeight: btnB.offsetHeight
      };
    }
  });

  layoutAll();
  state.layoutRuns = 0;
  tree.takePaintSources();
  tree.takeInvalidations();

  const input = createInput(platform, () => root, () => null);
  const tapOnce = () => {
    handlers.start(touchEvent(50, 50));
    handlers.move(touchEvent(50, 50)); // 让旧按钮先持有 .hover，验证 click 拆树后 detached hover 引用被安全清理
    const before = state.layoutRuns;
    handlers.end(touchEvent(50, 50));
    state.inputLayoutRuns = state.layoutRuns - before;
    if (state.newBtn) {
      state.geomAfterEnd = {
        rect: normalizeRect(state.newBtn.getBoundingClientRect()),
        offsetWidth: state.newBtn.offsetWidth
      };
    }
  };
  // 模拟 boot.js paintFrame 顺序：本帧 layoutDirty 布局 → 开关 on 时 consumePendingHoverRefresh → 必要时补排 → scene.paint
  const rafFrame = () => {
    const on = globalThis.__typoraEnableDeferHoverFlush === true
      && globalThis.__typoraDisableDeferHoverFlush !== true;
    if (state.needsLayout) { layoutAll(); state.needsLayout = false; }
    if (on) {
      const hoverLayoutDirty = input.consumePendingHoverRefresh();
      if (hoverLayoutDirty) layoutAll();
    }
  };
  const cleanup = () => {
    setLayoutHost(null);
    tree.setActiveRules([]);
    tree.takeInvalidations();
    tree.takePaintSources();
  };
  return { root, btnA, input, handlers, state, tapOnce, rafFrame, cleanup };
}

function withDeferSwitch(enable, disable, fn) {
  const prevEn = globalThis.__typoraEnableDeferHoverFlush;
  const prevDis = globalThis.__typoraDisableDeferHoverFlush;
  try {
    if (enable === undefined) delete globalThis.__typoraEnableDeferHoverFlush;
    else globalThis.__typoraEnableDeferHoverFlush = enable;
    if (disable === undefined) delete globalThis.__typoraDisableDeferHoverFlush;
    else globalThis.__typoraDisableDeferHoverFlush = disable;
    return fn();
  } finally {
    if (prevEn === undefined) delete globalThis.__typoraEnableDeferHoverFlush; else globalThis.__typoraEnableDeferHoverFlush = prevEn;
    if (prevDis === undefined) delete globalThis.__typoraDisableDeferHoverFlush; else globalThis.__typoraDisableDeferHoverFlush = prevDis;
  }
}

test('HFLUSH-1-① 默认 off（未设 / =false / disable 优先）输入内同步 flush 与基线完全一致，off 时无 pending 残留', () => {
  try {
    for (const mode of [[undefined, undefined], [false, undefined], [true, true], [true, false]]) {
      // [true,false] 放最后单独跑 on；前三种全是 off 语义
      if (mode[0] === true && mode[1] === false) continue;
      withDeferSwitch(mode[0], mode[1], () => {
        const s = makeHflushScenario();
        try {
          s.tapOnce();
          assert.equal(s.state.inputLayoutRuns, 1, 'off 下 onTouchEnd 内 refreshHover 同步 flush 跑 1 次 layout');
          const runsBeforeEnd = s.state.layoutRuns - s.state.inputLayoutRuns; // 排除 end 前 press/move focus 可见性读取的正常 getter flush
          assert.ok(s.state.newBtn.classList.contains('hover'), 'off 下 pointerup 返回前新按钮已拿 hover');
          assert.equal(s.input.getHovered(), s.state.newBtn);
          assert.equal(s.btnA.classList.contains('hover'), false, '旧 detached 按钮的 hover 已清');
          assert.equal(s.input.consumePendingHoverRefresh(), false, 'off 下不产生 pending');
          s.rafFrame();
          assert.equal(s.state.layoutRuns - runsBeforeEnd, 2, 'off 下 end + rAF 合计 2 次 layout（与基线 2 pass 一致）');
          assert.equal(s.input.consumePendingHoverRefresh(), false);
        } finally { s.cleanup(); }
      });
    }
  } finally {
    delete globalThis.__typoraEnableDeferHoverFlush;
    delete globalThis.__typoraDisableDeferHoverFlush;
  }
});

test('HFLUSH-1-② 开关 on 纯 paint hover 输入回调 0 次 layout，合并 rAF 后总 layout 从 2 降为 1 且 hover 命中正确', () => {
  const bootSrc = readFileSync(new URL('../../src/page/boot.js', import.meta.url), 'utf8');
  const pfStart = bootSrc.indexOf('const paintFrame = (now) => {');
  const pfEnd = bootSrc.indexOf('const frame = (now) => {', pfStart);
  assert.ok(pfStart > 0 && pfEnd > pfStart);
  const pf = bootSrc.slice(pfStart, pfEnd);
  const iLayout = pf.indexOf('runPendingLayout(forceLayout);');
  const iConsume = pf.indexOf('input.consumePendingHoverRefresh()');
  const iPaint = pf.indexOf('scene.paint(');
  assert.ok(iLayout > 0 && iConsume > iLayout && iPaint > iConsume, 'boot.js consumePendingHoverRefresh 必须位于本帧 runPendingLayout 之后、scene.paint 之前');

  try {
    withDeferSwitch(true, undefined, () => {
      const s = makeHflushScenario(); // ACTIVE_RULES 无几何 .hover 规则 → 纯 paint hover
      try {
        s.tapOnce();
        assert.equal(s.state.inputLayoutRuns, 0, 'on 下输入回调内不再做同步 flushLayout');
        const runsBeforeEnd = s.state.layoutRuns - s.state.inputLayoutRuns;
        assert.equal(s.btnA.classList.contains('hover'), false, 'detached 旧节点 hover 在事件内已安全清理');
        assert.equal(s.input.getHovered(), null);
        s.rafFrame();
        assert.equal(s.state.layoutRuns - runsBeforeEnd, 1, '纯 paint hover 合并后 click→paint 周期 layout pass 由 2 降为 1');
        assert.equal(s.state.newBtn.classList.contains('hover'), true, 'rAF consume 后光标下新按钮拿到 .hover');
        assert.equal(s.input.getHovered(), s.state.newBtn);
        // 幂等：再次消费返回 false
        assert.equal(s.input.consumePendingHoverRefresh(), false);
        // 非交互区（远离按钮盒）移动后 hover 清空
        s.handlers.move(touchEvent(280, 200));
        assert.equal(s.input.getHovered(), null, '移到非交互区后 hover 清空为 null');
      } finally { s.cleanup(); }
    });
  } finally {
    delete globalThis.__typoraEnableDeferHoverFlush;
    delete globalThis.__typoraDisableDeferHoverFlush;
  }
});

test('HFLUSH-1-③ 强制 reflow 红线：开关 on 时 click 内重建后立即同步读 getBoundingClientRect/offsetWidth 与 off 完全一致', () => {
  try {
    let offResult = null;
    for (const on of [false, true]) {
      withDeferSwitch(on ? true : undefined, undefined, () => {
        const s = makeHflushScenario({ readGeomInClick: true, rebuildWidth: 140 });
        try {
          s.tapOnce();
          const snapshot = JSON.stringify({ inHandler: s.state.geomInHandler, afterEnd: s.state.geomAfterEnd });
          if (!on) offResult = snapshot;
          else assert.equal(snapshot, offResult, '开关 on/off 同步读几何结果逐字节一致');
        } finally { s.cleanup(); }
      });
    }
    const parsed = JSON.parse(offResult);
    assert.equal(parsed.inHandler.rect.w, 140, 'click handler 内同步 getBoundingClientRect 立即拿到新布局宽度 140（非旧值/0）');
    assert.equal(parsed.inHandler.offsetWidth, 140);
    assert.equal(parsed.afterEnd.rect.w, 140);
    assert.equal(parsed.afterEnd.offsetWidth, 140);
  } finally {
    delete globalThis.__typoraEnableDeferHoverFlush;
    delete globalThis.__typoraDisableDeferHoverFlush;
  }
});

test('HFLUSH-1-④ 几何型 hover（.hover 改 width 进 LAYOUT_CLASSES）consume 返回 true 补排且位置一致；新 touchstart 取消 pending', () => {
  try {
    let offBox = null;
    withDeferSwitch(false, undefined, () => {
      tree.setActiveRules([{ selector: '.hover', order: 1, style: { width: '180px' } }]);
      const s = makeHflushScenario({ hoverWidth: 180 });
      try {
        s.tapOnce();
        s.rafFrame();
        offBox = { ...s.state.newBtn.layout };
        assert.equal(offBox.w, 180, 'off 基线几何型 hover 生效后宽度为 180');
      } finally { s.cleanup(); }
    });
    // cleanup 重置了 setActiveRules([])，重新装几何 hover 规则再测 on
    withDeferSwitch(true, undefined, () => {
      tree.setActiveRules([{ selector: '.hover', order: 1, style: { width: '180px' } }]);
      const s = makeHflushScenario({ hoverWidth: 180 });
      try {
        s.tapOnce();
        assert.equal(s.state.inputLayoutRuns, 0, '几何型 hover 在 on 下输入回调内同样不 flush');
        const runsBeforeRaf = s.state.layoutRuns;
        s.rafFrame();
        const rafRuns = s.state.layoutRuns - runsBeforeRaf;
        assert.equal(rafRuns, 2, 'rAF 内本帧布局 1 次 + 几何 hover 补排 1 次 = 2 次，全部在 rAF 内');
        assert.deepStrictEqual(s.state.newBtn.layout, offBox, '几何 hover 补排后最终盒与 off 基线完全一致');
      } finally { s.cleanup(); }
    });

    // 新 touchstart 取消过期 pending
    withDeferSwitch(true, undefined, () => {
      const s = makeHflushScenario();
      try {
        s.tapOnce(); // 已留下 hoverRefreshPending = true
        assert.equal(s.state.newBtn.classList.contains('hover'), false);
        // 在 rAF 消费前按下新目标（同一坐标即 btnB 上）
        s.handlers.start(touchEvent(50, 50));
        assert.equal(s.input.consumePendingHoverRefresh(), false, '新 touchstart 已取消旧 pending，consume 返回 false 不覆盖新 press 状态');
        assert.equal(s.state.newBtn.classList.contains('hover'), false, '取消后未把旧 pending 的 .hover 补写到新 press 后');
      } finally { s.cleanup(); }
    });
  } finally {
    tree.setActiveRules([]);
    delete globalThis.__typoraEnableDeferHoverFlush;
    delete globalThis.__typoraDisableDeferHoverFlush;
  }
});
