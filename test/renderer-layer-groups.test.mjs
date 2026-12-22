import test from "node:test";
import assert from "node:assert/strict";
import { createRectRenderer } from "../src/gl/renderer.js";

// 组栈/图层隔离回归：带 opacity（如 .mode-card::after opacity:.5）的 live 项结束后
// renderer.draw 会故意保留组栈开口；随后 drawLayer（缓存段命中）或 beginLayer（段重建）
// 若不先冲刷组栈，会把段纹理画进仍旧开着的组 FBO / 采到空图层，造成整块 UI 单帧变暗。
function createFakeGl(options = {}) {
  let sequence = 0x2000;
  const sampleCount = Number(options.samples) || 1;
  const state = { read: null, draw: null, program: null, draws: [], binds: [], clearStencil: 0, clears: [], blits: 0 };
  const target = {
    __state: state,
    SRC_ALPHA: 0x0302, ONE: 1, ONE_MINUS_SRC_ALPHA: 0x0303, ZERO: 0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d, SAMPLES: 0x80a9, MAX_SAMPLES: 0x8d57, MAX_TEXTURE_SIZE: 0x0d33,
    drawingBufferWidth: 120, drawingBufferHeight: 80,
    blendFunc() {}, blendFuncSeparate() {},
    useProgram(program) { state.program = program; },
    bindFramebuffer(kind, fb) {
      state.binds.push([kind, fb]);
      if (kind === target.FRAMEBUFFER) { state.read = fb; state.draw = fb; }
      else if (kind === target.READ_FRAMEBUFFER) state.read = fb;
      else if (kind === target.DRAW_FRAMEBUFFER) state.draw = fb;
    },
    drawArrays() { state.draws.push({ fb: state.draw, program: state.program }); },
    clearStencil() { state.clearStencil += 1; },
    clear(mask) { state.clears.push(mask); },
    blitFramebuffer() { state.blits += 1; },
    getShaderParameter() { return true; },
    getProgramParameter() { return true; },
    getShaderInfoLog() { return ""; },
    getProgramInfoLog() { return ""; },
    getUniformLocation() { return {}; },
    getAttribLocation() { return 0; },
    getExtension() { return null; },
    getContextAttributes() { return { alpha: true, antialias: true, depth: true, stencil: true }; },
    isContextLost() { return false; },
    getError() { return 0; },
    checkFramebufferStatus() { return target.FRAMEBUFFER_COMPLETE; },
    getParameter(pname) {
      if (pname === target.MAX_COMBINED_TEXTURE_IMAGE_UNITS) return 16;
      if (pname === target.SAMPLES || pname === target.MAX_SAMPLES) return sampleCount;
      if (pname === target.MAX_TEXTURE_SIZE) return 4096;
      return 1;
    }
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (typeof prop === "string" && /^[A-Z][A-Z0-9_]*$/.test(prop)) { sequence += 1; obj[prop] = sequence; return obj[prop]; }
      if (typeof prop === "string" && prop.startsWith("create")) { let n = 0; obj[prop] = () => ({ __kind: prop, id: (n += 1) }); return obj[prop]; }
      if (typeof prop === "string") { obj[prop] = () => undefined; return obj[prop]; }
      return undefined;
    }
  });
}

const IDENTITY = { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] };
const GROUP_CHAIN = [{ kind: "opacity", key: "mode-card-after", value: 0.5 }];
const GROUPED_STYLE = { backgroundColor: "rgb(10, 20, 30)", opacity: "1" };
const PLAIN_STYLE = { backgroundColor: "rgb(1, 2, 3)", opacity: "1" };

function drawGroupedItem(renderer) {
  return renderer.draw([10, 10, 20, 20], GROUPED_STYLE, null, null, IDENTITY, null, { groupChain: GROUP_CHAIN, ancestorOpacity: 0.5, skipOwnOpacity: true });
}

test("beginLayer 前冲刷未闭合 opacity 组，段内绘制落在图层目标", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const mainFb = gl.__state.draw;
  drawGroupedItem(renderer);
  const groupFb = gl.__state.draw;
  assert.notEqual(groupFb, mainFb, "opacity 组应把绘制目标切到组 FBO");

  const beforeBegin = gl.__state.draws.length;
  renderer.beginLayer(0);
  const flushDraws = gl.__state.draws.slice(beforeBegin);
  assert.ok(flushDraws.some((entry) => entry.fb === mainFb), "beginLayer 必须先把挂起的组合回主目标");
  const layerFb = gl.__state.draw;
  assert.notEqual(layerFb, mainFb, "beginLayer 后绑定图层 FBO");

  const beforeItem = gl.__state.draws.length;
  renderer.draw([4, 4, 10, 10], PLAIN_STYLE, null, null, IDENTITY, null, { groupChain: [], skipOwnOpacity: true });
  const itemDraws = gl.__state.draws.slice(beforeItem);
  assert.ok(itemDraws.length >= 1);
  assert.ok(itemDraws.every((entry) => entry.fb === layerFb), "组已提前合回，段内图元必须画在图层 FBO 而不是被弹回主目标");
  renderer.endLayer();
});

test("drawLayer 前冲刷未闭合 opacity 组，缓存段贴回主目标", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const mainFb = gl.__state.draw;
  drawGroupedItem(renderer);
  const groupFb = gl.__state.draw;
  assert.notEqual(groupFb, mainFb);

  const texture = gl.createTexture();
  const before = gl.__state.draws.length;
  renderer.drawLayer(texture, [0, 0, 120, 80]);
  const draws = gl.__state.draws.slice(before);
  assert.ok(draws.length >= 1);
  assert.ok(draws.some((entry) => entry.fb === mainFb), "drawLayer 必须先把挂起的组合回主目标");
  assert.equal(draws[draws.length - 1].fb, mainFb, "缓存段纹理应贴到主目标而不是仍打开的组 FBO");
});

test("R2b 探针：beginLayer/captureLayer/endLayer 分段字段只在 __typoraRunLayerProbe 存在时采集", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  globalThis.__typoraRunLayerProbe = {};
  try {
    renderer.beginLayer(0);
    const texture = renderer.captureLayer([4, 6, 40, 20]);
    renderer.endLayer();
    assert.ok(texture);
    const probe = globalThis.__typoraRunLayerProbe;
    assert.equal(probe.beginCalls, 1);
    assert.equal(probe.captureCalls, 1);
    assert.equal(probe.endCalls, 1);
    assert.ok(probe.beginMs >= 0 && probe.beginClearMs >= 0 && probe.beginSetupMs >= 0);
    assert.equal(probe.beginPixels, 120 * 80);
    assert.ok(probe.captureFlushMs >= 0 && probe.captureResolveMs >= 0 && probe.captureCopyMs >= 0);
    assert.equal(probe.captureRegionPixels, 40 * 20);
    assert.equal(probe.captureFullPixels, 120 * 80);
    assert.ok(probe.endMs >= 0 && probe.endResolveMs >= 0);
  } finally {
    delete globalThis.__typoraRunLayerProbe;
  }
  // 探针不存在时同样可调用（零输出路径）
  renderer.beginLayer(0);
  renderer.captureLayer([0, 0, 10, 10]);
  renderer.endLayer();
});

// ---- B5c：setClip 同引用快路径 + endLayer 冗余 MSAA resolve 去重 ----
const B5C_IDENTITY = [1, 0, 0, 1, 0, 0];
const makeClipChain = () => [{ rect: [0, 0, 110, 70], style: { borderRadius: "8px" }, world: B5C_IDENTITY }];
const B5C_BOX_STYLE = { backgroundColor: "rgb(40, 80, 120)", borderRadius: "4px", opacity: "1" };

function drawB5cBox(renderer, i, clips) {
  renderer.setClip(clips);
  renderer.draw([8 + i * 9, 10, 16, 16], B5C_BOX_STYLE, null, null, IDENTITY, null, { groupChain: [], skipOwnOpacity: true });
}

test("B5c 连续 drawItem 相同 clips 引用：clearStencil 显著下降且开关回退精确回基线", () => {
  const run = (off) => {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    if (off) globalThis.__typoraDisableSetClipFastpath = true;
    try {
      renderer.clear([0, 0, 0, 1]);
      const clips = makeClipChain();
      const clear0 = gl.__state.clearStencil;
      globalThis.__typoraSetClipProbe = {};
      for (let i = 0; i < 8; i += 1) drawB5cBox(renderer, i, clips);
      return {
        clearDelta: gl.__state.clearStencil - clear0,
        probe: { ...globalThis.__typoraSetClipProbe },
      };
    } finally {
      delete globalThis.__typoraDisableSetClipFastpath;
      delete globalThis.__typoraSetClipProbe;
    }
  };
  const on = run(false);
  const off = run(true);
  assert.equal(on.probe.calls, 8);
  assert.equal(on.probe.hits, 7, "后 7 次同引用连续 setClip 必须走快路径命中");
  assert.equal(on.clearDelta, 1, "8 次连续同引用 setClip 只 clearStencil 1 次");
  assert.equal(off.probe.hits || 0, 0);
  assert.equal(off.clearDelta, 8, "回退开关打开时必须每次 setClip 都 clearStencil");
});

test("B5c 安全性：clips 变空/变引用再变回必须重画 stencil，不盲目跳过快路径", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const A = makeClipChain();
  const B = [{ rect: [5, 5, 80, 50], style: { borderRadius: "12px" }, world: B5C_IDENTITY }];
  const c0 = gl.__state.clearStencil;
  renderer.setClip(A);
  renderer.setClip(A);
  assert.equal(gl.__state.clearStencil - c0, 1);
  renderer.setClip([]);
  renderer.setClip(A);
  assert.equal(gl.__state.clearStencil - c0, 2, "clips 变空再变回同引用必须重画 stencil");
  renderer.setClip(B);
  assert.equal(gl.__state.clearStencil - c0, 3);
  renderer.setClip(A);
  assert.equal(gl.__state.clearStencil - c0, 4, "变引用再变回同引用 A 必须重画 stencil");
  renderer.setClip(A);
  assert.equal(gl.__state.clearStencil - c0, 4);
});

test("B5c 安全性：同一 clips 引用原地改 rect/world 数值时不误判命中", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const sharedWorld = [1, 0, 0, 1, 0, 0];
  const clips = [{ rect: [0, 0, 110, 70], style: { borderRadius: "8px" }, world: sharedWorld }];
  const c0 = gl.__state.clearStencil;
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 1);
  clips[0].rect[0] = 25;
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 2, "原地改 rect 数值必须触发重画");
  sharedWorld[4] = 40;
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 3, "原地改 world 矩阵数值必须触发重画");
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 3, "改后重画完成，下次同内容才命中");
});

test("B5c 安全性：渲染目标切换（beginLayer/endLayer/opacity 组）与 present 后切回同 clips 不误用旧目标模板", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const clips = makeClipChain();
  const c0 = gl.__state.clearStencil;
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 1);
  renderer.beginLayer(0);
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 2, "切到 layerTarget 后必须重画，不能复用 mainTarget 的 lastClips");
  renderer.endLayer();
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 3, "endLayer 切回主目标后第一次 setClip 必须重画");
  renderer.setClip(clips);
  assert.equal(gl.__state.clearStencil - c0, 3);

  renderer.draw([12, 12, 20, 20], { ...B5C_BOX_STYLE, opacity: "0.5" }, null, null, IDENTITY, null, { groupChain: [{ kind: "opacity", key: "g1", value: 0.5 }], ancestorOpacity: 0.5, skipOwnOpacity: true });
  renderer.setClip(clips);
  renderer.drawLayer(gl.createTexture(), [0, 0, 120, 80]);
  renderer.setClip(clips);
  assert.ok(gl.__state.clearStencil - c0 >= 5, "组合成/drawLayer 关闭 stencil 后必须重画");

  renderer.setClip(clips);
  const beforePresentAgain = gl.__state.clearStencil;
  renderer.present();
  renderer.setClip(clips);
  assert.ok(gl.__state.clearStencil > beforePresentAgain, "present 后第一次 setClip 必须重画（不能跨 present 跳过重设绑定）");
});

test("B5c 切口 B：MSAA 下 captureLayer 已 resolve 且后续零绘制时，endLayer 跳过重复 resolve", () => {
  const run = (dedupOff) => {
    const gl = createFakeGl({ samples: 4 });
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    if (dedupOff) globalThis.__typoraDisableEndLayerResolveDedup = true;
    try {
      renderer.clear([0, 0, 0, 1]);
      globalThis.__typoraRunLayerProbe = {};
      renderer.beginLayer(0);
      renderer.draw([10, 10, 30, 30], B5C_BOX_STYLE, null, null, IDENTITY, null, { groupChain: [], skipOwnOpacity: true });
      const cap = renderer.captureLayer([4, 4, 60, 50]);
      assert.ok(cap);
      const blitsBeforeEnd = gl.__state.blits;
      const layerTex = renderer.endLayer();
      const endBlits = gl.__state.blits - blitsBeforeEnd;
      const probe = { ...globalThis.__typoraRunLayerProbe };
      return { endBlits, layerTex, probe, boundAfterEnd: gl.__state.draw };
    } finally {
      delete globalThis.__typoraDisableEndLayerResolveDedup;
      delete globalThis.__typoraRunLayerProbe;
    }
  };
  const on = run(false);
  const off = run(true);
  assert.ok(on.layerTex, "endLayer 仍返回图层纹理对象");
  assert.equal(on.endBlits, 0, "captureLayer 已 resolve 且未再绘制，endLayer 不得再全屏 blit");
  assert.equal(off.endBlits, 1, "回退开关关闭去重时 endLayer 恢复原 resolve");
  assert.equal(on.probe.endResolveSkipped, 1);
  assert.equal(on.probe.endCalls, off.probe.endCalls, "endCalls 计数不变");
  assert.equal(on.boundAfterEnd, off.boundAfterEnd, "跳过后 FRAMEBUFFER 绑定状态与 resolveGroupTarget 尾部一致（null）");
});

test("B5c 切口 B 安全边界：未 capture 消费 endLayer 返回纹理、或 capture 后又绘制时不跳过 resolve", () => {
  const gl = createFakeGl({ samples: 4 });
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);

  renderer.beginLayer(0);
  renderer.draw([10, 10, 30, 30], B5C_BOX_STYLE, null, null, IDENTITY, null, { groupChain: [], skipOwnOpacity: true });
  let b0 = gl.__state.blits;
  const t1 = renderer.endLayer();
  assert.ok(t1);
  assert.equal(gl.__state.blits - b0, 1, "未经 captureLayer 时 endLayer 必须照常 resolve，保证返回纹理有效");

  renderer.beginLayer(0);
  renderer.draw([10, 10, 20, 20], B5C_BOX_STYLE, null, null, IDENTITY, null, { groupChain: [], skipOwnOpacity: true });
  renderer.captureLayer([0, 0, 40, 40]);
  renderer.draw([50, 10, 20, 20], B5C_BOX_STYLE, null, null, IDENTITY, null, { groupChain: [], skipOwnOpacity: true });
  b0 = gl.__state.blits;
  renderer.endLayer();
  assert.equal(gl.__state.blits - b0, 1, "captureLayer 之后又有新绘制，endLayer 必须重新 resolve");
});
