import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRectRenderer } from "../src/gl/renderer.js";
import { createScenePainter } from "../src/page/scene.js";

// 纯 Node 假 WebGL2：记录 bindFramebuffer / useProgram / uniform* / drawArrays / clear 的事件顺序。
// 锁住 U7（空技能槽 backdrop-filter 缩略图）的三处共享渲染层修复：
// 1) backdrop 在元素自己的 opacity 组内、背景之前绘制（opacity .32 组契约）；
// 2) 模糊快照按片元屏幕坐标（gl_FragCoord/u_canvas）取样（不再把整屏压进 46×46 元素矩形）；
// 3) 贴回按元素世界变换定位/裁剪（.skill-bar translateX(-50%) 不再把模糊贴到布局坐标）。
function createFakeGl() {
  const events = [];
  const state = { program: null, drawFb: null, readFb: null };
  let sequence = 0x1000;
  const target = {
    __events: events,
    __state: state,
    SRC_ALPHA: 0x0302,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    ZERO: 0,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
    SAMPLES: 0x80a9,
    MAX_SAMPLES: 0x8d57,
    MAX_TEXTURE_SIZE: 0x0d33,
    drawingBufferWidth: 120,
    drawingBufferHeight: 80,
    getShaderParameter() { return true; },
    getProgramParameter() { return true; },
    getShaderInfoLog() { return ""; },
    getProgramInfoLog() { return ""; },
    getAttribLocation() { return 0; },
    getUniformLocation(program, name) { return { __uniform: true, program, name }; },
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
    },
    useProgram(program) { state.program = program; events.push({ type: "useProgram", program }); },
    bindFramebuffer(kind, fb) {
      if (kind === target.FRAMEBUFFER) { state.drawFb = fb; state.readFb = fb; }
      else if (kind === target.DRAW_FRAMEBUFFER) state.drawFb = fb;
      else if (kind === target.READ_FRAMEBUFFER) state.readFb = fb;
      events.push({ type: "bindFramebuffer", kind, fb });
    },
    clear(mask) { events.push({ type: "clear", mask, fb: state.drawFb }); },
    copyTexSubImage2D(...args) {
      events.push({ type: "copyTexSubImage2D", args, fb: state.readFb || state.drawFb });
    },
    drawArrays(mode, first, count) {
      events.push({ type: "drawArrays", mode, first, count, program: state.program, fb: state.drawFb });
    }
  };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (typeof prop === "string" && /^[A-Z][A-Z0-9_]*$/.test(prop)) {
        sequence += 1;
        obj[prop] = sequence;
        return obj[prop];
      }
      if (typeof prop === "string" && prop.startsWith("create")) {
        let created = 0;
        obj[prop] = () => ({ __kind: prop, id: (created += 1) });
        return obj[prop];
      }
      if (typeof prop === "string" && prop.startsWith("uniform")) {
        obj[prop] = (loc, ...args) => {
          events.push({
            type: "uniform", fn: prop, name: loc && loc.name, program: loc && loc.program,
            // 浮点矩阵/向量数组常复用同一块 scratch，事件里拷贝快照避免被后续调用改写
            args: args.map((arg) => (arg && typeof arg === "object" && typeof arg.length === "number" ? Array.from(arg) : arg)),
            fb: state.drawFb
          });
        };
        return obj[prop];
      }
      if (typeof prop === "string") {
        obj[prop] = () => undefined;
        return obj[prop];
      }
      return undefined;
    }
  });
}

const uniformOn = (gl, program, name) => gl.__events
  .filter((event) => event.type === "uniform" && event.program === program && event.name === name).pop();
const shadowBlitProgramOf = (gl) => {
  const event = gl.__events.find((entry) => entry.type === "uniform" && entry.name === "u_screenUv");
  return event ? event.program : null;
};
const lastBlitDraw = (gl, program) => {
  const events = gl.__events;
  const index = events.map((event) => event.type === "drawArrays" && event.program === program).lastIndexOf(true);
  return index >= 0 ? events[index] : null;
};
const approx = (actual, expected, message) => {
  assert.equal(actual.length, expected.length, message);
  for (let index = 0; index < expected.length; index += 1) {
    assert.ok(Math.abs(actual[index] - expected[index]) < 1e-6, (message || "value") + "[" + index + "] " + actual[index] + " != " + expected[index]);
  }
};

const slotRect = [210, 24, 46, 46];
const slotStyle = {
  opacity: 0.32,
  backgroundColor: "rgba(6, 12, 20, 0.82)",
  borderRadius: "10px",
  color: "#fff",
  backdropFilter: "blur(8px)"
};
const identityTransform = { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] };
const translatedTransform = { matrix: [1, 0, 0, 1, -77, 0], origin: [0, 0] };
const slotGroupChain = [{ kind: "opacity", key: "slot", value: 0.32 }];
const slotDrawOptions = () => ({ groupChain: slotGroupChain, ancestorOpacity: 0.32, skipOwnOpacity: true, backdrop: 8 });

test("backdrop 在 opacity 组内、按片元屏幕坐标取样，并先于背景绘制", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const mainFb = gl.__state.drawFb;
  gl.__events.length = 0;

  const painted = renderer.draw(slotRect, slotStyle, null, null, identityTransform, null, slotDrawOptions());
  assert.equal(painted, true);

  const blitProgram = shadowBlitProgramOf(gl);
  assert.ok(blitProgram, "backdrop blit 应设置 u_screenUv");
  const screenUv = uniformOn(gl, blitProgram, "u_screenUv");
  assert.equal(screenUv.args[0], 1, "backdrop 必须用屏幕坐标取快照");
  const canvas = uniformOn(gl, blitProgram, "u_canvas");
  assert.deepEqual(canvas.args, [120, 80], "u_canvas 供 gl_FragCoord / u_canvas 归一化");
  approx(uniformOn(gl, blitProgram, "u_uv").args, [0, 1, 1, 0], "u_uv 默认整张纹理");
  assert.deepEqual(uniformOn(gl, blitProgram, "u_rect").args, [slotRect[0], slotRect[1], slotRect[0] + slotRect[2], slotRect[1] + slotRect[3]]);
  approx(uniformOn(gl, blitProgram, "u_matrix").args[1], [1, 0, 0, 0, 1, 0, 0, 0, 1], "无变换时 identity");

  const groupFb = gl.__state.drawFb;
  assert.ok(groupFb && groupFb !== mainFb, "opacity 元素应切进独立组 FBO");
  const blitDraw = lastBlitDraw(gl, blitProgram);
  assert.equal(blitDraw.fb, groupFb, "backdrop 必须画进元素自身的 opacity 组 FBO");
  const groupDraws = gl.__events.filter((event) => event.type === "drawArrays" && event.fb === groupFb);
  assert.ok(groupDraws.indexOf(blitDraw) >= 0 && groupDraws.indexOf(blitDraw) < groupDraws.length - 1, "背景/边框应画在 backdrop 模糊层之后");

  renderer.present();
  const alphaUniforms = gl.__events.filter((event) => event.type === "uniform" && event.name === "u_opacity");
  assert.ok(alphaUniforms.some((event) => Math.abs(event.args[0] - 0.32) < 1e-6), "组合成应乘 0.32");
});

test("连续 backdrop 元素各自刷新快照，不再复用首块之前的旧画面", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  gl.__events.length = 0;
  const panelStyle = { backgroundColor: "rgb(45, 108, 223)" };
  const glassStyle = { backgroundColor: "rgba(255, 255, 255, 0.22)", backdropFilter: "blur(8px)" };
  const opts = { skipOwnOpacity: true, groupChain: [] };
  renderer.draw([10, 10, 30, 20], panelStyle, null, null, identityTransform, null, opts);
  renderer.draw([14, 14, 22, 12], glassStyle, null, null, identityTransform, null, { ...opts, backdrop: 8 });
  renderer.draw([60, 40, 30, 20], panelStyle, null, null, identityTransform, null, opts);
  renderer.draw([64, 44, 22, 12], glassStyle, null, null, identityTransform, null, { ...opts, backdrop: 8 });
  const copies = gl.__events.filter((event) => event.type === "copyTexSubImage2D");
  assert.equal(copies.length, 2, "每个 backdrop 绘制都应基于当下画面重新取快照");
});

test("祖先 opacity 组内 backdrop 从组目标取快照，而不是主缓冲", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const mainFb = gl.__state.drawFb;
  const chain = [{ kind: "opacity", key: "wrap", value: 0.55 }];
  const panelStyle = { backgroundColor: "rgb(45, 108, 223)" };
  const glassStyle = { backgroundColor: "rgba(255, 255, 255, 0.22)", backdropFilter: "blur(8px)" };
  renderer.draw([10, 10, 60, 40], panelStyle, null, null, identityTransform, null, { skipOwnOpacity: true, groupChain: chain });
  const groupFb = gl.__state.drawFb;
  assert.ok(groupFb && groupFb !== mainFb, "祖先 opacity 应切进组目标");
  gl.__events.length = 0;
  renderer.draw([14, 24, 48, 20], glassStyle, null, null, identityTransform, null, { skipOwnOpacity: true, groupChain: chain, backdrop: 8 });
  const copy = gl.__events.find((event) => event.type === "copyTexSubImage2D");
  assert.ok(copy, "backdrop 应拷贝当前组目标画面");
  assert.equal(copy.fb, groupFb, "opacity 组的 backdrop root 只含组内已绘内容，应从组目标取快照");
  const blitProgram = shadowBlitProgramOf(gl);
  assert.equal(lastBlitDraw(gl, blitProgram).fb, groupFb, "模糊层仍贴回组目标");
});

test("元素自身 opacity 的 ownGroup 使用外层 baseTarget 取快照，避免采到空的 ownGroup", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  const mainFb = gl.__state.drawFb;
  gl.__events.length = 0;
  renderer.draw(slotRect, slotStyle, null, null, identityTransform, null, { backdrop: 8 });
  const copy = gl.__events.find((event) => event.type === "copyTexSubImage2D");
  assert.ok(copy, "backdrop 应取快照");
  assert.equal(copy.fb, mainFb, "自身 opacity 的 backdrop 应采样外层 baseTarget");
  const blitProgram = shadowBlitProgramOf(gl);
  const blitDraw = lastBlitDraw(gl, blitProgram);
  assert.ok(blitDraw && blitDraw.fb !== mainFb, "模糊层应画进元素 ownGroup，再整体乘 opacity");
});

test("backdrop 遵循元素世界变换：translateX(-50%) 不再把模糊贴到未变换布局坐标", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  gl.__events.length = 0;
  renderer.draw(slotRect, slotStyle, null, null, translatedTransform, null, slotDrawOptions());
  const blitProgram = shadowBlitProgramOf(gl);
  approx(uniformOn(gl, blitProgram, "u_matrix").args[1],
    [1, 0, 0, 0, 1, 0, -77, 0, 1], "平移应写入 u_matrix");
  approx(uniformOn(gl, blitProgram, "u_origin").args, [0, 0], "u_origin");
  // 裁剪模板也跟随元素变换：blit 之前的圆角 stencil fill 已用平移 -77 的矩阵
  const blitIndex = gl.__events.indexOf(lastBlitDraw(gl, blitProgram));
  const beforeBlitTranslated = gl.__events.slice(0, blitIndex).filter((event) => event.type === "uniform"
    && event.name === "u_matrix" && Array.isArray(event.args[1]) && event.args[1][6] === -77);
  assert.ok(beforeBlitTranslated.length > 0, "backdrop 圆角 stencil 应随元素平移");
});

test("backdrop 世界变换在物理像素倍率下同步缩放平移", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false, scale: 2 });
  renderer.clear([0, 0, 0, 1]);
  gl.__events.length = 0;
  renderer.draw(slotRect, slotStyle, null, null, translatedTransform, null, slotDrawOptions());
  const blitProgram = shadowBlitProgramOf(gl);
  assert.deepEqual(uniformOn(gl, blitProgram, "u_rect").args, [420, 48, 512, 140], "u_rect 按 PS=2 放大");
  assert.deepEqual(uniformOn(gl, blitProgram, "u_canvas").args, [240, 160], "u_canvas 物理尺寸");
  approx(uniformOn(gl, blitProgram, "u_matrix").args[1],
    [1, 0, 0, 0, 1, 0, -154, 0, 1], "平移按 PS 放大");
});

test("回退开关 __typoraDisableBackdropRectUv=true 恢复整张纹理 a_pos 映射（仍按变换定位）", () => {
  globalThis.__typoraDisableBackdropRectUv = true;
  try {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    renderer.clear([0, 0, 0, 1]);
    gl.__events.length = 0;
    renderer.draw(slotRect, slotStyle, null, null, translatedTransform, null, slotDrawOptions());
    const blitProgram = shadowBlitProgramOf(gl);
    assert.equal(uniformOn(gl, blitProgram, "u_screenUv").args[0], 0);
    assert.deepEqual(uniformOn(gl, blitProgram, "u_uv").args, [0, 1, 1, 0]);
    approx(uniformOn(gl, blitProgram, "u_matrix").args[1], [1, 0, 0, 0, 1, 0, -77, 0, 1], "UV 回退不影响变换定位");
  } finally {
    delete globalThis.__typoraDisableBackdropRectUv;
  }
});

test("回退开关 __typoraDisableBackdropTransform=true 忽略元素变换（恢复未变换布局矩形）", () => {
  globalThis.__typoraDisableBackdropTransform = true;
  try {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    renderer.clear([0, 0, 0, 1]);
    gl.__events.length = 0;
    renderer.draw(slotRect, slotStyle, null, null, translatedTransform, null, slotDrawOptions());
    const blitProgram = shadowBlitProgramOf(gl);
    assert.equal(uniformOn(gl, blitProgram, "u_screenUv").args[0], 1);
    approx(uniformOn(gl, blitProgram, "u_matrix").args[1], [1, 0, 0, 0, 1, 0, 0, 0, 1]);
    approx(uniformOn(gl, blitProgram, "u_origin").args, [0, 0]);
    const blitIndex = gl.__events.indexOf(lastBlitDraw(gl, blitProgram));
    const beforeBlitTranslated = gl.__events.slice(0, blitIndex).filter((event) => event.type === "uniform"
      && event.name === "u_matrix" && Array.isArray(event.args[1]) && event.args[1][6] === -77);
    assert.equal(beforeBlitTranslated.length, 0, "变换回退时 backdrop 定位/裁剪都用未变换几何");
  } finally {
    delete globalThis.__typoraDisableBackdropTransform;
  }
});

test("回退开关 __typoraDisableBackdropGroupOrder=true 恢复组外预贴 backdrop", () => {
  globalThis.__typoraDisableBackdropGroupOrder = true;
  try {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    renderer.clear([0, 0, 0, 1]);
    const mainFb = gl.__state.drawFb;
    gl.__events.length = 0;
    renderer.draw(slotRect, slotStyle, null, null, translatedTransform, null, slotDrawOptions());
    const blitProgram = shadowBlitProgramOf(gl);
    assert.equal(lastBlitDraw(gl, blitProgram).fb, mainFb, "旧路径在组切换前把 backdrop 贴到主目标");
    const groupFb = gl.__state.drawFb;
    assert.ok(groupFb && groupFb !== mainFb);
    const shadowBlitsInGroup = gl.__events.filter((event) => event.type === "drawArrays"
      && event.fb === groupFb && event.program === blitProgram);
    assert.equal(shadowBlitsInGroup.length, 0, "回退时组内不再重复贴 backdrop");
  } finally {
    delete globalThis.__typoraDisableBackdropGroupOrder;
  }
});

test("图层/阴影缓存贴回默认仍用整张纹理 UV 与 identity 变换（修复不改变既有语义）", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  gl.__events.length = 0;
  renderer.beginLayer(0);
  renderer.drawLayer({ __layer: true }, [10, 20, 30, 40]);
  const blitProgram = shadowBlitProgramOf(gl);
  assert.ok(blitProgram, "drawLayer 通过 blitShadow 贴回");
  assert.equal(uniformOn(gl, blitProgram, "u_screenUv").args[0], 0);
  assert.deepEqual(uniformOn(gl, blitProgram, "u_uv").args, [0, 1, 1, 0]);
  approx(uniformOn(gl, blitProgram, "u_matrix").args[1], [1, 0, 0, 0, 1, 0, 0, 0, 1]);
});

// ---- 场景层：drawItem 把 backdrop 半径交给 renderer.draw（而不是直接组外预调用） ----
function fake2dCanvas() {
  const ctx = {
    textAlign: "left",
    textBaseline: "alphabetic",
    fillStyle: "#ffffff",
    font: "10px sans-serif",
    letterSpacing: "0px",
    lineWidth: 1,
    strokeStyle: "#000000",
    lineJoin: "miter",
    fontKerning: "auto",
    fontVariantNumeric: "normal",
    setTransform() {},
    clearRect() {},
    fillText() {},
    strokeText() {},
    measureText(text) {
      const width = Array.from(String(text)).reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 16 : 8), 0);
      return {
        width,
        fontBoundingBoxAscent: 12,
        fontBoundingBoxDescent: 4,
        actualBoundingBoxAscent: 12,
        actualBoundingBoxDescent: 4,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width
      };
    }
  };
  return { width: 0, height: 0, style: {}, getContext: (kind) => (kind === "2d" ? ctx : null) };
}

const previousDocument = globalThis.document;
globalThis.document = {
  documentElement: { appendChild() {} },
  createElement(tag) {
    if (String(tag).toLowerCase() === "canvas") return fake2dCanvas();
    throw new Error("unexpected createElement: " + tag);
  }
};
after(() => {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
});

function createFakeSceneRenderer() {
  const draws = [];
  const backdropCalls = [];
  return {
    draws,
    backdropCalls,
    backdropMs: 0,
    clear() {},
    present() {},
    setClip() {},
    updateTexture() {},
    updateTextureRegion() {},
    deleteTexture() {},
    setBackgroundImages() {},
    createTexture() { return { fakeTexture: true }; },
    backdropBlur(rect, radius, style, transform) {
      backdropCalls.push({ rect: [...rect], radius, transform });
      return true;
    },
    beginLayer() {},
    captureLayer() { return null; },
    endLayer() {},
    drawLayer() {},
    draw(rect, style, bitmap, content, transform, glyphs, options = {}) {
      draws.push({ rect: [...rect], options: { ...options } });
      if (options.backdrop > 0) this.backdropMs += 1.5;
      return true;
    }
  };
}

function makeSceneHarness() {
  const rootStyle = { display: "block", position: "static", color: "#000", opacity: "1", overflow: "visible" };
  const slotStyleComputed = {
    ...rootStyle,
    position: "absolute",
    backgroundColor: "rgba(6, 12, 20, 0.82)",
    borderRadius: "10px",
    backdropFilter: "blur(8px)",
    opacity: "0.32"
  };
  const textNode = { nodeType: 3, textContent: "3" };
  const slot = {
    nodeType: 1,
    tagName: "DIV",
    className: "skill-slot is-empty",
    layout: { x: 24, y: 24, w: 46, h: 46 },
    childNodes: [textNode],
    _children: [],
    lines: []
  };
  const root = {
    nodeType: 1,
    tagName: "BODY",
    className: "",
    layout: { x: 0, y: 0, w: 200, h: 200 },
    childNodes: [slot],
    _children: [slot]
  };
  slot.parentElement = root;
  textNode.parentElement = slot;
  root._computed = rootStyle;
  slot._computed = slotStyleComputed;
  const renderer = createFakeSceneRenderer();
  const painter = createScenePainter({
    renderer,
    viewport: { width: 200, height: 200 },
    renderStyleOf: (node) => node._computed || rootStyle
  });
  return { root, slot, renderer, painter };
}

test("scene drawItem：backdrop 半径传给 renderer.draw，并汇总诊断耗时", () => {
  const h = makeSceneHarness();
  const frame = h.painter.paint(h.root, { treeDirty: false });
  const draw = h.renderer.draws.find((entry) => entry.rect[0] === 24 && entry.rect[2] === 46);
  assert.ok(draw, "skill-slot 应被绘制");
  assert.equal(draw.options.backdrop, 8);
  assert.equal(h.renderer.backdropCalls.length, 0, "默认不再由 scene 组外预调用 backdropBlur");
  const opacityLevel = (draw.options.groupChain || []).find((level) => level.kind === "opacity");
  assert.ok(opacityLevel, "空技能槽 opacity .32 应带 opacity 组");
  assert.ok(Math.abs(opacityLevel.value - 0.32) < 1e-9);
  assert.equal(frame.diagBackdropN, 1);
  assert.ok(Math.abs(frame.diagBackdropMs - 1.5) < 1e-6, "renderer.backdropMs 差值应计入 diagBackdropMs");
  assert.match(frame.diagBackdropWho, /skill-slot/);
});

test("scene drawItem：回退开关恢复直接调用 renderer.backdropBlur 且不传 backdrop 选项", () => {
  globalThis.__typoraDisableBackdropGroupOrder = true;
  try {
    const h = makeSceneHarness();
    const frame = h.painter.paint(h.root, { treeDirty: false });
    const draw = h.renderer.draws.find((entry) => entry.rect[0] === 24 && entry.rect[2] === 46);
    assert.ok(draw);
    assert.ok(!draw.options.backdrop, "回退时 renderer.draw 不再收到 backdrop 半径");
    assert.equal(h.renderer.backdropCalls.length, 1);
    assert.equal(h.renderer.backdropCalls[0].radius, 8);
    assert.ok(h.renderer.backdropCalls[0].transform, "回退路径仍把元素变换传给 backdropBlur");
    assert.equal(frame.diagBackdropN, 1);
  } finally {
    delete globalThis.__typoraDisableBackdropGroupOrder;
  }
});
