import test from "node:test";
import assert from "node:assert/strict";
import { createRectRenderer } from "../src/gl/renderer.js";

// 组栈/图层隔离回归：带 opacity（如 .mode-card::after opacity:.5）的 live 项结束后
// renderer.draw 会故意保留组栈开口；随后 drawLayer（缓存段命中）或 beginLayer（段重建）
// 若不先冲刷组栈，会把段纹理画进仍旧开着的组 FBO / 采到空图层，造成整块 UI 单帧变暗。
function createFakeGl() {
  let sequence = 0x2000;
  const state = { read: null, draw: null, program: null, draws: [], binds: [] };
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
      if (pname === target.SAMPLES || pname === target.MAX_SAMPLES) return 1;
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
