import test from "node:test";
import assert from "node:assert/strict";
import { parseCssFilterChain, parseCssClipPath, createRectRenderer, clipStencilShapes, computeBackdropWorldBounds, computeBackdropCropSample } from "../src/gl/renderer.js";
import { boot } from "../compat/src/boot.js";
import { compileCSS } from "../compat/src/css/compile.js";
import { layoutStyleOf, syncPseudoElements } from "../compat/src/ui/tree.js";
import { cssStyleOf } from "../src/page/css.js";
import { isRangeInput, normalizeRangeValue, rangeStateKey, rangeVisualFor } from "../src/page/range.js";

const applySteps = (rgb, steps) => {
  let color = [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255];
  for (const step of steps) {
    const next = step.matrix.map((row, index) => (
      row[0] * color[0] + row[1] * color[1] + row[2] * color[2] + step.offset[index]
    ));
    color = next.map((value) => Math.min(1, Math.max(0, value)));
  }
  return color.map((value) => Math.round(value * 255));
};

const near = (actual, expected, tolerance = 1) => {
  expected.forEach((value, index) => assert.ok(Math.abs(actual[index] - value) <= tolerance, actual + " != " + expected));
};

test("filter 链：fixture ⑥ 颜色与顺序（函数间 clamp）", () => {
  const cases = [
    ["grayscale(1) brightness(1.25)", [255, 159, 67], [216, 216, 216]],
    ["brightness(1.8)", [45, 108, 223], [81, 194, 255]],
    ["contrast(1.8)", [47, 191, 113], [0, 242, 101]],
    ["hue-rotate(120deg)", [224, 67, 67], [10, 137, 10]],
    ["hue-rotate(120deg) saturate(1.5)", [47, 191, 113], [182, 130, 255]],
    ["saturate(2.2) brightness(0.65)", [47, 191, 113], [0, 152, 41]]
  ];
  for (const [filter, source, expected] of cases) {
    const parsed = parseCssFilterChain(filter);
    assert.ok(parsed && parsed.active, filter);
    near(applySteps(source, parsed.steps), expected, 1);
  }
});

test("filter 链：百分比/角度单位/opacity/未支持函数", () => {
  assert.equal(parseCssFilterChain("none"), null);
  assert.equal(parseCssFilterChain(""), null);
  const half = parseCssFilterChain("brightness(150%) opacity(50%)");
  assert.equal(half.steps.length, 1);
  assert.ok(Math.abs(half.steps[0].matrix[0][0] - 1.5) < 1e-9);
  assert.ok(Math.abs(half.alpha - 0.5) < 1e-9);
  const rad = parseCssFilterChain("hue-rotate(3.141592653589793rad)");
  const deg = parseCssFilterChain("hue-rotate(180deg)");
  near(applySteps([224, 67, 67], rad.steps), applySteps([224, 67, 67], deg.steps), 0);
  const shadow = parseCssFilterChain("drop-shadow(0 4px 0 rgba(0, 0, 0, .22))");
  assert.equal(shadow.active, false);
  assert.deepEqual(shadow.unsupported, ["drop-shadow"]);
  const mixed = parseCssFilterChain("drop-shadow(0 0 2px #000) grayscale(100%)");
  assert.equal(mixed.active, true);
  assert.equal(mixed.steps.length, 1);
  assert.deepEqual(mixed.unsupported, ["drop-shadow"]);
});

test("clip-path：circle/inset/ellipse 解析与默认值", () => {
  const circle = parseCssClipPath("circle(50% at 50% 50%)", 176, 180);
  assert.equal(circle.type, 1);
  assert.ok(Math.abs(circle.a[0] - 88) < 1e-9);
  assert.ok(Math.abs(circle.a[1] - 90) < 1e-9);
  assert.ok(Math.abs(circle.a[2] - Math.hypot(176, 180) / Math.SQRT2 * 0.5) < 1e-9);
  const circle42 = parseCssClipPath("circle(42% at 50% 50%)", 176, 180);
  assert.ok(Math.abs(circle42.a[2] - Math.hypot(176, 180) / Math.SQRT2 * 0.42) < 1e-9);
  const inset = parseCssClipPath("inset(20px 28px round 36px)", 176, 180);
  assert.equal(inset.type, 2);
  assert.deepEqual(inset.a, [28, 20, 28, 20]);
  assert.equal(inset.b[0], 36);
  const insetTwo = parseCssClipPath("inset(12px 20px)", 100, 50);
  assert.deepEqual(insetTwo.a, [20, 12, 20, 12]);
  const ellipse = parseCssClipPath("ellipse(30% 40% at 50% 50%)", 200, 100);
  assert.equal(ellipse.type, 3);
  assert.deepEqual(ellipse.a, [100, 50, 60, 40]);
  const keyword = parseCssClipPath("circle(closest-side at left top)", 176, 180);
  assert.deepEqual(keyword.a, [0, 0, 0, 0]);
  assert.equal(parseCssClipPath("none", 100, 100), null);
  assert.deepEqual(parseCssClipPath("path(\"M0 0 L10 10\")", 100, 100), { type: 0, unsupported: "path" });
});
function createFakeGl() {
  const events = [];
  const state = { program: null, drawFb: null };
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
    getUniformLocation(program, name) { return { program, name }; },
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
      if (kind === target.FRAMEBUFFER) state.drawFb = fb;
      events.push({ type: "bindFramebuffer", kind, fb });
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
            args: args.map((arg) => (arg && typeof arg === "object" && typeof arg.length === "number" ? Array.from(arg) : arg))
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

test("clip-path polygon：进入元素级效果合成并上传边表 uniform", () => {
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  gl.__events.length = 0;
  const style = {
    backgroundColor: "#123",
    color: "#fff",
    clipPath: "polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)"
  };
  const painted = renderer.draw([10, 10, 100, 50], style, null, null, { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] }, null, { groupChain: [], ancestorOpacity: 1, skipOwnOpacity: true });
  assert.equal(painted, true);
  // 修复前 polygon 解析返回 type 0，cssEffectOf 为 null，整条效果路径不启用。
  const typeEvent = gl.__events.find((event) => event.type === "uniform" && event.name === "u_clipType");
  assert.ok(typeEvent, "polygon clip-path 应触发元素级 FBO 效果合成");
  assert.equal(typeEvent.args[0], 4);
  const effectEvents = gl.__events.filter((event) => event.type === "uniform" && event.program === typeEvent.program);
  const edgeCount = effectEvents.filter((event) => event.name === "u_clipEdgeCount").pop();
  assert.equal(edgeCount.args[0], 6);
  const edges = effectEvents.filter((event) => event.name === "u_clipEdges[0]").pop();
  assert.deepEqual(edges.args[0].slice(0, 24), [
    8, 0, 100, 0,
    100, 0, 100, 42,
    100, 42, 92, 50,
    92, 50, 0, 50,
    0, 50, 0, 8,
    0, 8, 8, 0
  ]);
});


test("clip-path：polygon 解析（px/%/calc/填充规则/上限）", () => {
  // clash-royale .btn：8px 切角 + 右下 calc() 切角（100x50 盒）
  const poly = parseCssClipPath("polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)", 100, 50);
  assert.equal(poly.type, 4);
  assert.equal(poly.edgeCount, 6);
  assert.deepEqual(poly.edges, [
    8, 0, 100, 0,
    100, 0, 100, 42,
    100, 42, 92, 50,
    92, 50, 0, 50,
    0, 50, 0, 8,
    0, 8, 8, 0
  ]);
  const evenodd = parseCssClipPath("polygon(evenodd, 0 0, 100% 0, 50% 100%)", 100, 100);
  assert.equal(evenodd.type, 4);
  assert.deepEqual(evenodd.edges, [0, 0, 100, 0, 100, 0, 50, 100, 50, 100, 0, 0]);
  const nonzero = parseCssClipPath("polygon(nonzero, 0 0, 100% 0, 100% 100%)", 40, 20);
  assert.equal(nonzero.edgeCount, 3);
  assert.deepEqual(nonzero.edges, [0, 0, 40, 0, 40, 0, 40, 20, 40, 20, 0, 0]);
  const calcPlus = parseCssClipPath("polygon(0 0, calc(50% + 4px) 0, 100% 100%)", 100, 100);
  assert.deepEqual(calcPlus.edges.slice(2, 4), [54, 0]);
  // 不支持的形态保留 type 0，不静默画错
  assert.deepEqual(parseCssClipPath("polygon(0 0, 1em 0, 0 1em)", 100, 100), { type: 0, unsupported: "polygon-length" });
  assert.deepEqual(parseCssClipPath("polygon(0 0, 100% 0)", 100, 100), { type: 0, unsupported: "polygon-invalid" });
  const many = "polygon(" + Array.from({ length: 17 }, (_, i) => i + "px 0").join(", ") + ")";
  assert.deepEqual(parseCssClipPath(many, 100, 100), { type: 0, unsupported: "polygon>16" });
});

function fakePlatform() {
  const noop = () => {};
  return {
    name: "fake",
    strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}),
    getStorageSync: () => "",
    setStorageSync: noop,
    removeStorageSync: noop,
    onTouchStart: noop,
    onTouchMove: noop,
    onTouchEnd: noop,
    onShow: noop,
    onHide: noop,
    now: () => 0,
    raf: () => 1,
    caf: noop
  };
}

test("真实页面路径：编译 .btn 的 polygon + ::before inherit + 边框进入效果裁剪", () => {
  // 走真实链路：compileCSS → boot 计算样式 → cssStyleOf → renderer.draw，
  // 不再是手写 style 对象。修复前 polygon 解析返回 type 0，effect 被跳过。
  const css = compileCSS([
    ".btn { display: block; width: 100px; height: 40px; border: 1px solid rgba(244, 196, 77, .16); background: #f4c44d;",
    "  clip-path: polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px); }",
    ".btn::before { content: \"\"; position: absolute; inset: 1px; clip-path: inherit; background: #123456; }"
  ].join(" "));
  const compiled = {
    version: 1, game: "clip-path-page", viewport: { width: 800, height: 600 },
    html: { lang: "zh-CN", title: "Fixture", bodyClass: "" },
    root: {
      tag: "body", id: "", classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: "div", id: "btn", classes: ["btn"], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules, pseudoRules: css.pseudoRules,
    variables: {}, dynamicVariables: {}, keyframes: {},
    unsupported: [], scripts: [], assets: []
  };
  const { root } = boot({ platform: fakePlatform(), compiled, installGlobals: false });
  syncPseudoElements(root);
  const btn = root.querySelector("#btn");
  const before = (btn._children || []).find((child) => child._pseudo === "::before");
  assert.ok(before, "::before 生成盒应已物化");
  const btnStyle = cssStyleOf(layoutStyleOf(btn));
  const beforeStyle = cssStyleOf(layoutStyleOf(before));
  assert.equal(btnStyle.clipPath, "polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)");
  assert.equal(beforeStyle.clipPath, btnStyle.clipPath, "::before 的 clip-path: inherit 应解析为宿主 polygon");
  assert.ok(btnStyle.borderTopColor && btnStyle.borderTopWidth, "边框字段应随样式进入绘制");

  for (const [label, style] of [["btn", btnStyle], ["before", beforeStyle]]) {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    renderer.clear([0, 0, 0, 1]);
    gl.__events.length = 0;
    renderer.draw([10, 10, 100, 40], style, null, null, { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] }, null, { groupChain: [], ancestorOpacity: 1, skipOwnOpacity: true });
    const typeEvent = gl.__events.find((event) => event.type === "uniform" && event.name === "u_clipType");
    assert.ok(typeEvent, label + " 应进入元素级效果合成");
    assert.equal(typeEvent.args[0], 4);
    const effectEvents = gl.__events.filter((event) => event.type === "uniform" && event.program === typeEvent.program);
    assert.equal(effectEvents.filter((event) => event.name === "u_clipEdgeCount").pop().args[0], 6);
    const edges = effectEvents.filter((event) => event.name === "u_clipEdges[0]").pop().args[0];
    assert.deepEqual(edges.slice(0, 8), [8, 0, 100, 0, 100, 0, 100, 32]);
    assert.deepEqual(edges.slice(20, 24), [0, 8, 8, 0]);
  }
});

test("clip-path 复合裁剪：overflow 条目与 clip-path inset(round) 展开为两形状交集", () => {
  const style = { borderRadius: "48px", clipPath: "inset(24px 32px round 40px)" };
  const clips = [{ rect: [16, 16, 208, 220], style, world: [1, 0, 0, 1, 0, 0] }];
  const shapes = clipStencilShapes(clips);
  assert.equal(shapes.length, 2);
  assert.deepEqual(shapes[0].rect, [16, 16, 208, 220]);
  assert.deepEqual(shapes[0].radii.map((radius) => radius[0]), [48, 48, 48, 48]);
  assert.deepEqual(shapes[1].rect, [48, 40, 144, 172]);
  assert.deepEqual(shapes[1].radii.map((radius) => radius[0]), [40, 40, 40, 40]);
  assert.deepEqual(shapes[1].world, [1, 0, 0, 1, 0, 0]);

  // 无 clipPath 的 overflow 条目仍单形状；非 inset 形状不额外进链；自身样式不重复进链。
  assert.equal(clipStencilShapes([{ rect: [0, 0, 10, 10], style: { borderRadius: "4px" } }]).length, 1);
  assert.equal(clipStencilShapes([{ rect: [0, 0, 100, 100], style: { clipPath: "circle(50%)" } }]).length, 1);
  assert.equal(clipStencilShapes(clips, style).length, 1);
  assert.deepEqual(clipStencilShapes([]), []);
});

test("clip-path 复合裁剪：回退开关恢复旧 stencil（仅 overflow 圆角）", () => {
  const style = { borderRadius: "48px", clipPath: "inset(24px 32px round 40px)" };
  const clips = [{ rect: [16, 16, 208, 220], style }];
  for (const flag of ["__typoraDisableClipPathChain", "__typoraDisableCssEffects"]) {
    globalThis[flag] = true;
    try {
      assert.equal(clipStencilShapes(clips).length, 1, flag);
    } finally {
      delete globalThis[flag];
    }
  }
  assert.equal(clipStencilShapes(clips).length, 2);
});

test("clip-path 进链：无 overflow 的祖先 clipPathOnly 只展开 inset 形状，不夹带圆角", () => {
  const style = { borderRadius: "48px", clipPath: "inset(24px 32px round 40px)" };
  const clips = [{ rect: [16, 16, 320, 220], style, world: [1, 0, 0, 1, 0, 0], clipPathOnly: true }];
  const shapes = clipStencilShapes(clips);
  assert.equal(shapes.length, 1);
  assert.deepEqual(shapes[0].rect, [48, 40, 256, 172]);
  assert.deepEqual(shapes[0].radii.map((radius) => radius[0]), [40, 40, 40, 40]);
  // 自身样式不重复进链（元素级 effect shader 已应用）；不支持形状保持旧行为（无额外形状）。
  assert.equal(clipStencilShapes(clips, style).length, 0);
  assert.equal(clipStencilShapes([{ rect: [0, 0, 100, 100], style: { clipPath: "circle(50%)" }, clipPathOnly: true }]).length, 0);
});

test("clip-path 进链：DisableClipPathChain 一并回退 clipPathOnly 形状", () => {
  const style = { clipPath: "inset(24px 32px round 40px)" };
  const clips = [{ rect: [16, 16, 320, 220], style, clipPathOnly: true }];
  globalThis.__typoraDisableClipPathChain = true;
  try {
    assert.equal(clipStencilShapes(clips).length, 0);
  } finally {
    delete globalThis.__typoraDisableClipPathChain;
  }
  assert.equal(clipStencilShapes(clips).length, 1);
});

// ---- input[type=range] 可视投影（轨道/滑块/值位置）----
{
  function mockInput(overrides = {}) {
    const attrs = { type: 'range', ...(overrides.attrs || {}) };
    const node = {
      nodeType: 1,
      tagName: 'INPUT',
      attrs,
      _classes: new Set(),
      _children: [],
      parentElement: null,
      _pseudo: null,
      _focused: false,
      _computed: { _vars: {} },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      ...overrides
    };
    if (overrides.attrs) node.attrs = attrs;
    return node;
  }
  
  const boxheadRules = [
    { selector: 'input[type="range"]', specificity: [0, 1, 1], order: 158, important: false, style: { width: '12rem', height: '1.5rem', margin: { top: 0, right: 0, bottom: 0, left: 0 }, marginTop: 0, background: 'transparent', cursor: 'pointer' } },
    { selector: 'input[type="range"]::-webkit-slider-runnable-track', specificity: [0, 1, 2], order: 159, important: false, style: { height: '0.3rem', background: 'var(--line-2)' } },
    { selector: 'input[type="range"]::-webkit-slider-thumb', specificity: [0, 1, 2], order: 160, important: false, style: { width: '0.8rem', height: '1.3rem', marginTop: '-0.5rem', background: 'var(--accent)', borderWidth: 0, borderColor: 'currentColor', borderStyle: 'none', borderTopWidth: 0, borderTopColor: 'currentColor', borderTopStyle: 'none', borderRightWidth: 0, borderRightColor: 'currentColor', borderRightStyle: 'none', borderBottomWidth: 0, borderBottomColor: 'currentColor', borderBottomStyle: 'none', borderLeftWidth: 0, borderLeftColor: 'currentColor', borderLeftStyle: 'none', borderRadius: 0 } },
    { selector: 'input[type="range"]:focus::-webkit-slider-thumb', specificity: [0, 2, 2], order: 163, important: false, style: { background: '#fff', boxShadow: '0 0 0 0.15rem var(--accent)' } }
  ];
  const compiled = {
    variables: { '--line-2': '#3d4653', '--accent': '#ffc629' },
    dynamicVariables: {},
    rules: boxheadRules
  };
  const inputStyle = { fontSize: '13.3333px', color: 'rgb(16, 16, 16)', direction: 'ltr' };
  const geometry = [146.4375, 311.734375, 162.046875, 20.25];
  
  test('range value follows min/max/step/defaults', () => {
    const start = normalizeRangeValue('1', '0.8', '1.3', '0.05');
    assert.equal(start.value, 1);
    assert.equal(start.min, 0.8);
    assert.equal(start.max, 1.3);
    assert.equal(start.step, 0.05);
    assert.ok(Math.abs(start.ratio - 0.4) < 1e-9);
    assert.equal(normalizeRangeValue('0.82', '0.8', '1.3', '0.05').value, 0.8);
    assert.equal(normalizeRangeValue('0.83', '0.8', '1.3', '0.05').value, 0.85);
    assert.equal(normalizeRangeValue('9', '0', '100', '5').value, 10);
    assert.equal(normalizeRangeValue('999', '0', '100', '5').value, 100);
    assert.equal(normalizeRangeValue('-9', '0', '100', '5').value, 0);
    assert.deepEqual(normalizeRangeValue(undefined, undefined, undefined, undefined), { value: 50, min: 0, max: 100, step: 1, ratio: 0.5 });
    assert.equal(normalizeRangeValue('37', '0', '100', 'any').ratio, 0.37);
    assert.equal(normalizeRangeValue('', '0.8', '1.3', '0.05').value, 1.05);
  });
  
  test('range input detection uses attrs and runtime type fallback', () => {
    assert.equal(isRangeInput(mockInput()), true);
    assert.equal(isRangeInput({ nodeType: 1, tagName: 'INPUT', attrs: {}, type: 'range' }), true);
    assert.equal(isRangeInput(mockInput({ attrs: { type: 'checkbox' } })), false);
    assert.equal(isRangeInput({ nodeType: 1, tagName: 'DIV', attrs: { type: 'range' } }), false);
  });
  
  test('range visuals resolve slider pseudo rules, rem sizes, vars and thumb position', () => {
    const node = mockInput({ value: 1, min: 0.8, max: 1.3, step: 0.05 });
    const visual = rangeVisualFor(node, geometry, inputStyle, { compiled, rootFontSize: 13.504, viewportWidth: 390, viewportHeight: 844 });
    assert.ok(visual);
    const trackH = 0.3 * 13.504;
    const trackTop = geometry[1] + (geometry[3] - trackH) / 2;
    assert.ok(Math.abs(visual.track.rect[0] - geometry[0]) < 1e-6);
    assert.ok(Math.abs(visual.track.rect[1] - trackTop) < 1e-6);
    assert.ok(Math.abs(visual.track.rect[2] - geometry[2]) < 1e-6);
    assert.ok(Math.abs(visual.track.rect[3] - trackH) < 1e-6);
    assert.equal(visual.track.style.backgroundColor, '#3d4653');
    const thumbW = 0.8 * 13.504;
    const thumbH = 1.3 * 13.504;
    const thumbX = geometry[0] + (geometry[2] - thumbW) * 0.4;
    const thumbY = trackTop - 0.5 * 13.504;
    assert.ok(Math.abs(visual.thumb.rect[0] - thumbX) < 1e-6);
    assert.ok(Math.abs(visual.thumb.rect[1] - thumbY) < 1e-6);
    assert.ok(Math.abs(visual.thumb.rect[2] - thumbW) < 1e-6);
    assert.ok(Math.abs(visual.thumb.rect[3] - thumbH) < 1e-6);
    assert.equal(visual.thumb.style.backgroundColor, '#ffc629');
    assert.equal(visual.thumb.style.borderTopLeftRadius, '0px');
    assert.equal(rangeStateKey(node, geometry, inputStyle, { compiled, rootFontSize: 13.504, viewportWidth: 390, viewportHeight: 844 }), visual.key);
    node.value = 1.05;
    assert.notEqual(rangeStateKey(node, geometry, inputStyle, { compiled, rootFontSize: 13.504, viewportWidth: 390, viewportHeight: 844 }), visual.key);
  });
  
  test('range fallback matches Chrome UA appearance when no pseudo rules authored', () => {
    const node = mockInput({ attrs: { type: 'range', min: '0', max: '100', value: '50' } });
    const visual = rangeVisualFor(node, [100, 50, 200, 20], inputStyle, {
      compiled: { rules: [], variables: {}, dynamicVariables: {} },
      rootFontSize: 13.504, viewportWidth: 390, viewportHeight: 844
    });
    assert.ok(visual);
    assert.equal(visual.track.style.backgroundColor, 'transparent');
    assert.equal(visual.thumb.style.backgroundColor, '#0075ff');
    assert.equal(visual.thumb.rect[2], 15);
    assert.equal(visual.thumb.rect[3], 15);
    assert.ok(Math.abs(visual.thumb.rect[0] - (100 + (200 - 15) / 2)) < 1e-6);
    assert.ok(Math.abs(visual.thumb.rect[1] - (50 + (20 - 15) / 2)) < 1e-6);
    assert.equal(visual.thumb.style.borderTopLeftRadius, '50%');
  });

  test('range focus pseudo cascades onto thumb and disable switch restores fallback', () => {
    const node = mockInput({ value: 1, min: 0.8, max: 1.3, step: 0.05 });
    node._focused = true;
    const focused = rangeVisualFor(node, geometry, inputStyle, { compiled, rootFontSize: 13.504, viewportWidth: 390, viewportHeight: 844 });
    assert.equal(focused.thumb.style.backgroundColor, '#fff');
    assert.match(String(focused.thumb.style.boxShadow), /2\.0256px/);
    assert.match(String(focused.thumb.style.boxShadow), /#ffc629/);
    globalThis.__typoraDisableRangePaint = true;
    try {
      assert.equal(rangeVisualFor(node, geometry, inputStyle, { compiled, rootFontSize: 13.504, viewportWidth: 390, viewportHeight: 844 }), null);
    } finally {
      delete globalThis.__typoraDisableRangePaint;
    }
  });
}

// ---------------------------------------------------------------------------
// R2a：renderer 绘制样式解析缓存（__typoraDisableDrawStyleCache 回退）
// ---------------------------------------------------------------------------
function r2UniformSnapshot(renderer, gl, style, rect = [10, 10, 100, 50], extra = {}) {
  gl.__events.length = 0;
  renderer.draw(rect, style, null, null, { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] }, null, {
    groupChain: [], ancestorOpacity: 1, skipOwnOpacity: true, ...extra
  });
  return gl.__events.filter((event) => event.type === "uniform").map((event) => ({ fn: event.fn, name: event.name, args: event.args }));
}

test("R2a 样式缓存：同 style 对象二次绘制命中 radii/shadows/background/tint/effect，不重复解析", () => {
  delete globalThis.__typoraDisableDrawStyleCache;
  globalThis.__typoraDrawStyleCacheProbe = {};
  try {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    renderer.clear([0, 0, 0, 1]);
    const style = {
      backgroundColor: "rgba(10, 20, 30, 0.5)",
      color: "rgb(255, 255, 255)",
      borderRadius: "8px",
      borderTopLeftRadius: "8px", borderTopRightRadius: "8px", borderBottomRightRadius: "8px", borderBottomLeftRadius: "8px",
      borderTopWidth: "1px", borderRightWidth: "1px", borderBottomWidth: "1px", borderLeftWidth: "1px",
      borderTopColor: "#ffffff", borderRightColor: "#ffffff", borderBottomColor: "#ffffff", borderLeftColor: "#ffffff",
      borderTopStyle: "solid", borderRightStyle: "solid", borderBottomStyle: "solid", borderLeftStyle: "solid",
      boxShadow: "rgba(0, 0, 0, 0.5) 2px 3px 4px 1px",
      backgroundImage: "linear-gradient(180deg, rgb(255, 0, 0), rgb(0, 0, 255))",
      filter: "brightness(1.2)",
      clipPath: "inset(4px 6px round 2px)"
    };
    r2UniformSnapshot(renderer, gl, style);
    const first = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.ok(first.styleMisses >= 1, "首次必须建立缓存");
    assert.ok(first.radiiMisses >= 1 && first.shadowsMisses >= 1 && first.tintMisses >= 1 && first.backgroundMisses >= 1 && first.effectMisses >= 1);
    r2UniformSnapshot(renderer, gl, style);
    const second = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.equal(second.styleMisses, first.styleMisses, "同对象未变不应重建 entry");
    assert.equal(second.radiiMisses, first.radiiMisses, "radii 不应重新解析");
    assert.equal(second.shadowsMisses, first.shadowsMisses, "shadows 不应重新解析");
    assert.equal(second.tintMisses, first.tintMisses, "tint 不应重新解析");
    assert.equal(second.backgroundMisses, first.backgroundMisses, "background 不应重新解析");
    assert.equal(second.effectMisses, first.effectMisses, "effect 不应重新解析");
    assert.ok((second.styleHits || 0) > (first.styleHits || 0) && (second.radiiHits || 0) > (first.radiiHits || 0));
    assert.ok((second.shadowsHits || 0) > (first.shadowsHits || 0) && (second.tintHits || 0) > (first.tintHits || 0));
    assert.ok((second.backgroundHits || 0) > (first.backgroundHits || 0) && (second.effectHits || 0) > (first.effectHits || 0));
  } finally {
    delete globalThis.__typoraDrawStyleCacheProbe;
    delete globalThis.__typoraDisableDrawStyleCache;
  }
});

test("R2a 样式缓存失效：style 原地变异 / metricsRev / class 切换均重算且输出与基线一致", () => {
  delete globalThis.__typoraDisableDrawStyleCache;
  globalThis.__typoraDrawStyleCacheProbe = {};
  try {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    renderer.clear([0, 0, 0, 1]);
    const style = {
      backgroundColor: "rgb(10, 20, 30)",
      color: "rgb(255, 255, 255)",
      borderRadius: "8px",
      borderTopLeftRadius: "8px", borderTopRightRadius: "8px", borderBottomRightRadius: "8px", borderBottomLeftRadius: "8px",
      borderTopWidth: "1px", borderRightWidth: "1px", borderBottomWidth: "1px", borderLeftWidth: "1px",
      borderTopColor: "#ffffff", borderRightColor: "#ffffff", borderBottomColor: "#ffffff", borderLeftColor: "#ffffff",
      borderTopStyle: "solid", borderRightStyle: "solid", borderBottomStyle: "solid", borderLeftStyle: "solid",
      boxShadow: "rgba(0, 0, 0, 0.5) 2px 3px 4px 1px",
      backgroundImage: "linear-gradient(180deg, rgb(255, 0, 0), rgb(0, 0, 255))",
      filter: "brightness(1.2)",
      clipPath: "inset(4px 6px round 2px)"
    };
    r2UniformSnapshot(renderer, gl, style);
    const before = { ...globalThis.__typoraDrawStyleCacheProbe };
    // 原地变异所有缓存相关字段
    style.backgroundColor = "rgb(200, 10, 10)";
    style.boxShadow = "rgba(0, 0, 0, 0.8) 9px 9px 2px 0px";
    style.borderRadius = "16px";
    style.borderTopLeftRadius = "16px"; style.borderTopRightRadius = "16px"; style.borderBottomRightRadius = "16px"; style.borderBottomLeftRadius = "16px";
    style.backgroundImage = "linear-gradient(90deg, rgb(0, 255, 0), rgb(0, 0, 255))";
    style.filter = "brightness(0.5)";
    style.clipPath = "inset(10px 12px round 4px)";
    const cachedUniforms = r2UniformSnapshot(renderer, gl, style);
    const mutated = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.ok(mutated.styleMisses > before.styleMisses, "原地变异必须重建 style entry");
    assert.ok(mutated.radiiMisses > before.radiiMisses && mutated.shadowsMisses > before.shadowsMisses);
    assert.ok(mutated.tintMisses > before.tintMisses && mutated.backgroundMisses > before.backgroundMisses && mutated.effectMisses > before.effectMisses);
    // 与回退开关的原始解析路径逐 uniform 等价
    globalThis.__typoraDisableDrawStyleCache = true;
    const glBase = createFakeGl();
    const base = createRectRenderer(glBase, 120, 80, { directPresent: false });
    base.clear([0, 0, 0, 1]);
    const baselineUniforms = r2UniformSnapshot(base, glBase, { ...style });
    delete globalThis.__typoraDisableDrawStyleCache;
    assert.deepEqual(cachedUniforms, baselineUniforms, "变异后缓存结果必须与原始解析逐 uniform 一致");
    // metricsRev 变化：同 style 对象也必须不命中
    const beforeRev = { ...globalThis.__typoraDrawStyleCacheProbe };
    globalThis.__typoraV2MetricsRevision = { metricsRev: 7 };
    try {
      r2UniformSnapshot(renderer, gl, style);
      const afterRev = { ...globalThis.__typoraDrawStyleCacheProbe };
      assert.ok(afterRev.styleMisses > beforeRev.styleMisses, "metricsRev 变化必须重建 entry");
      assert.ok(afterRev.radiiMisses > beforeRev.radiiMisses && afterRev.shadowsMisses > beforeRev.shadowsMisses);
    } finally {
      delete globalThis.__typoraV2MetricsRevision;
    }
    // 新 style 对象（class 切换语义）：不命中并按新对象结果绘制
    const switched = { ...style, backgroundColor: "rgb(1, 2, 3)" };
    const beforeSwitch = { ...globalThis.__typoraDrawStyleCacheProbe };
    r2UniformSnapshot(renderer, gl, switched);
    const afterSwitch = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.ok(afterSwitch.styleMisses > beforeSwitch.styleMisses, "新 style 对象必须 miss");
  } finally {
    delete globalThis.__typoraDisableDrawStyleCache;
    delete globalThis.__typoraDrawStyleCacheProbe;
    delete globalThis.__typoraV2MetricsRevision;
  }
});

test("R2a 回退开关 __typoraDisableDrawStyleCache=true：绕过全部样式缓存、逐次原始解析且结果等价", () => {
  globalThis.__typoraDisableDrawStyleCache = true;
  globalThis.__typoraDrawStyleCacheProbe = {};
  try {
    const gl = createFakeGl();
    const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
    renderer.clear([0, 0, 0, 1]);
    const style = {
      backgroundColor: "rgb(10, 20, 30)",
      color: "rgb(255, 255, 255)",
      borderRadius: "8px",
      borderTopLeftRadius: "8px", borderTopRightRadius: "8px", borderBottomRightRadius: "8px", borderBottomLeftRadius: "8px",
      boxShadow: "rgba(0, 0, 0, 0.5) 2px 3px 4px 1px",
      backgroundImage: "linear-gradient(180deg, rgb(255, 0, 0), rgb(0, 0, 255))",
      filter: "brightness(1.2)",
      clipPath: "inset(4px 6px round 2px)"
    };
    const first = r2UniformSnapshot(renderer, gl, style);
    const p1 = { ...globalThis.__typoraDrawStyleCacheProbe };
    r2UniformSnapshot(renderer, gl, style);
    const p2 = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.equal(p2.styleHits || 0, 0, "开关置位不得命中样式缓存");
    assert.equal(p2.styleMisses || 0, 0, "开关置位不得建立新缓存项");
    assert.equal(p2.radiiHits || 0, 0);
    assert.equal(p2.shadowsHits || 0, 0);
    assert.equal(p2.backgroundHits || 0, 0);
    assert.equal(p2.effectHits || 0, 0);
    assert.ok((p1.bypass || 0) > 0 && (p2.bypass || 0) > p1.bypass, "每次均应走原始解析绕行路径");
    // 原地改 backgroundColor 仍立即反映（旧路径按字符串颜色缓存）
    style.backgroundColor = "rgb(200, 10, 10)";
    const changed = r2UniformSnapshot(renderer, gl, style);
    assert.notDeepEqual(changed, first);
  } finally {
    delete globalThis.__typoraDisableDrawStyleCache;
    delete globalThis.__typoraDrawStyleCacheProbe;
  }
});

test("R2a clipStencilShapes 缓存：clip 对象复用命中、style/rect 原地变异重算、开关回退等价", () => {
  delete globalThis.__typoraDisableDrawStyleCache;
  globalThis.__typoraDrawStyleCacheProbe = {};
  try {
    const style = { borderRadius: "12px", clipPath: "inset(24px 32px round 40px)" };
    const clips = [{ rect: [16, 16, 208, 220], style, world: [1, 0, 0, 1, 0, 0] }];
    const a = clipStencilShapes(clips);
    const p1 = { ...globalThis.__typoraDrawStyleCacheProbe };
    const b = clipStencilShapes(clips);
    const p2 = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.deepEqual(b, a);
    assert.equal(p2.clipMisses, p1.clipMisses, "同 clip 对象不应重算");
    assert.ok((p2.clipHits || 0) > (p1.clipHits || 0));
    // style 原地变异
    style.clipPath = "inset(8px 10px round 6px)";
    const c = clipStencilShapes(clips);
    const p3 = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.ok(p3.clipMisses > p2.clipMisses, "style 原地变异必须重算 clip shape");
    assert.deepEqual(c[1].rect, [16 + 10, 16 + 8, 208 - 20, 220 - 16]);
    assert.deepEqual(c[1].radii[0], [6, 6]);
    // rect 原地变异
    clips[0].rect[2] = 320;
    const d = clipStencilShapes(clips);
    const p4 = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.ok(p4.clipMisses > p3.clipMisses, "clip.rect 原地变异必须重算");
    assert.equal(d[1].rect[2], 320 - 20);
    // 回退开关：原始路径输出集合等价，且不触碰缓存命中计数
    globalThis.__typoraDisableDrawStyleCache = true;
    const legacy = clipStencilShapes(clips);
    const legacy2 = clipStencilShapes(clips, style);
    delete globalThis.__typoraDisableDrawStyleCache;
    assert.deepEqual(legacy, d);
    assert.equal(legacy2.length, 1, "activeStyle 自身 clipPath 不重复进链");
    const p5 = { ...globalThis.__typoraDrawStyleCacheProbe };
    assert.equal(p5.clipHits, p4.clipHits, "开关置位不得命中 clip 缓存");
  } finally {
    delete globalThis.__typoraDisableDrawStyleCache;
    delete globalThis.__typoraDrawStyleCacheProbe;
  }
});
test("R2a 关态同对象圆角原地变异：radiusOf 逐次解析，开/关 uniform 逐项一致且关态仅 bypass", () => {
  const makeStyle = () => ({
    backgroundColor: "rgb(10, 20, 30)", color: "#ffffff",
    borderRadius: "8px",
    borderTopLeftRadius: "8px", borderTopRightRadius: "8px", borderBottomRightRadius: "8px", borderBottomLeftRadius: "8px"
  });
  const run = (disabled) => {
    if (disabled) globalThis.__typoraDisableDrawStyleCache = true;
    else delete globalThis.__typoraDisableDrawStyleCache;
    globalThis.__typoraDrawStyleCacheProbe = {};
    try {
      const gl = createFakeGl();
      const renderer = createRectRenderer(gl, 120, 80, { directPresent: false });
      renderer.clear([0, 0, 0, 1]);
      const style = makeStyle();
      const first = r2UniformSnapshot(renderer, gl, style);
      const second = r2UniformSnapshot(renderer, gl, style);
      const beforeProbe = { ...globalThis.__typoraDrawStyleCacheProbe };
      style.borderRadius = "16px";
      style.borderTopLeftRadius = "16px"; style.borderTopRightRadius = "16px";
      style.borderBottomRightRadius = "16px"; style.borderBottomLeftRadius = "16px";
      const after = r2UniformSnapshot(renderer, gl, style);
      const afterProbe = { ...globalThis.__typoraDrawStyleCacheProbe };
      const radiusArgs = (events) => events.filter((event) => /^u_r[0-3]$/.test(event.name)).map((event) => event.args);
      return { first, second, after, beforeProbe, afterProbe, firstRadii: radiusArgs(first), afterRadii: radiusArgs(after) };
    } finally {
      delete globalThis.__typoraDisableDrawStyleCache;
      delete globalThis.__typoraDrawStyleCacheProbe;
    }
  };
  const on = run(false);
  const off = run(true);
  assert.deepEqual(on.firstRadii, [[8, 8], [8, 8], [8, 8], [8, 8]], "开态首次半径应为 8px");
  assert.deepEqual(on.afterRadii, [[16, 16], [16, 16], [16, 16], [16, 16]], "开态原地变异后半径应失效为 16px");
  assert.deepEqual(off.firstRadii, on.firstRadii, "关态初始半径应与开态一致");
  assert.deepEqual(off.afterRadii, on.afterRadii, "关态同对象原地变异半径必须与开态同为 16px");
  assert.deepEqual(off.first, on.first, "初始 draw uniform 逐项一致");
  assert.deepEqual(off.second, on.second, "二次 draw uniform 逐项一致");
  assert.deepEqual(off.after, on.after, "变异后 draw uniform 逐项一致");
  assert.notDeepEqual(on.first, on.after, "原地变异必须改变开态输出");
  assert.ok(on.beforeProbe.radiiHits >= 1, "开态第二次应命中 radii 缓存");
  assert.ok(on.afterProbe.radiiMisses > on.beforeProbe.radiiMisses, "开态原地变异必须失效重算 radii");
  assert.equal(on.afterProbe.bypass || 0, 0, "开态不得走 bypass");
  assert.ok(off.afterProbe.bypass > off.beforeProbe.bypass, "关态每次 radiusOf 都应走 bypass 逐次解析");
  for (const key of ["styleHits", "styleMisses", "radiiHits", "radiiMisses", "shadowsHits", "shadowsMisses", "tintHits", "tintMisses", "backgroundHits", "backgroundMisses", "effectHits", "effectMisses", "borderHits", "borderMisses", "clipHits", "clipMisses"]) {
    assert.equal(off.afterProbe[key] || 0, 0, "关态不得产生缓存计数 " + key);
  }
});
test("R2a 关态 clipStencilShapes 同对象原地圆角变异逐次解析且与开态一致", () => {
  const run = (disabled) => {
    if (disabled) globalThis.__typoraDisableDrawStyleCache = true;
    else delete globalThis.__typoraDisableDrawStyleCache;
    globalThis.__typoraDrawStyleCacheProbe = {};
    try {
      const style = {
        borderRadius: "12px",
        borderTopLeftRadius: "12px", borderTopRightRadius: "12px", borderBottomRightRadius: "12px", borderBottomLeftRadius: "12px",
        clipPath: "inset(24px 32px round 40px)"
      };
      const clips = [{ rect: [16, 16, 208, 220], style, world: [1, 0, 0, 1, 0, 0] }];
      const snap = (shapes) => shapes.map((shape) => ({
        rect: [...shape.rect],
        radii: shape.radii.map((radius) => [...radius]),
        world: [...shape.world]
      }));
      const first = snap(clipStencilShapes(clips));
      const second = snap(clipStencilShapes(clips));
      const beforeProbe = { ...globalThis.__typoraDrawStyleCacheProbe };
      style.borderRadius = "20px";
      style.borderTopLeftRadius = "20px"; style.borderTopRightRadius = "20px";
      style.borderBottomRightRadius = "20px"; style.borderBottomLeftRadius = "20px";
      const after = snap(clipStencilShapes(clips));
      const afterProbe = { ...globalThis.__typoraDrawStyleCacheProbe };
      return { first, second, after, beforeProbe, afterProbe };
    } finally {
      delete globalThis.__typoraDisableDrawStyleCache;
      delete globalThis.__typoraDrawStyleCacheProbe;
    }
  };
  const on = run(false);
  const off = run(true);
  assert.deepEqual(on.first[0].radii[0], [12, 12], "开态初始圆角 12px");
  assert.deepEqual(on.after[0].radii[0], [20, 20], "开态原地变异后圆角 20px");
  assert.deepEqual(off.first, on.first, "初始 clipStencilShapes 应与开态一致");
  assert.deepEqual(off.second, on.second, "二次 clipStencilShapes 应与开态一致");
  assert.deepEqual(off.after, on.after, "同对象原地变异后 clipStencilShapes 必须与开态一致");
  assert.notDeepEqual(on.first, on.after, "原地变异必须改变裁剪形状");
  assert.ok(on.beforeProbe.clipHits >= 1, "开态第二次应命中 clip 缓存");
  assert.ok(on.afterProbe.clipMisses > on.beforeProbe.clipMisses, "开态原地变异必须重算 clip shape");
  assert.ok(off.afterProbe.bypass > off.beforeProbe.bypass, "关态 radiusOf 走 bypass 逐次解析");
  for (const key of ["styleHits", "styleMisses", "radiiHits", "radiiMisses", "clipHits", "clipMisses"]) {
    assert.equal(off.afterProbe[key] || 0, 0, "关态不得产生缓存计数 " + key);
  }
});

// ---- backdrop-filter 边缘采样 clamp 范围与 UV 映射（纯函数，无 GL 依赖）----
test("backdrop 世界包围盒：identity/平移/origin/旋转与 blitShadow 矩阵变换口径一致", () => {
  assert.deepEqual(computeBackdropWorldBounds([28, 28, 240, 132], null), [28, 28, 268, 160]);
  const tr = { matrix: [1, 0, 0, 1, 48, 32], origin: [0, 0] };
  assert.deepEqual(computeBackdropWorldBounds([28, 28, 240, 132], tr), [76, 60, 316, 192]);
  // 带非零 origin 的变换：与 CSS/Blit 的 p' = o + M*(p - o) 定义逐点比对
  const m = [0, 1, -1, 0, 12, -5];
  const origin = [35, 20];
  const rect = [10, 15, 40, 30];
  const b = computeBackdropWorldBounds(rect, { matrix: m, origin });
  const refPts = [[10, 15], [50, 15], [10, 45], [50, 45]].map(([px, py]) => {
    const qx = px - origin[0], qy = py - origin[1];
    return [origin[0] + m[0] * qx + m[2] * qy + m[4], origin[1] + m[1] * qx + m[3] * qy + m[5]];
  });
  const xs = refPts.map((p) => p[0]), ys = refPts.map((p) => p[1]);
  const exp = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  for (let i = 0; i < 4; i += 1) assert.ok(Math.abs(b[i] - exp[i]) < 1e-9, "包围盒分量 " + i + " 不一致: " + b + " vs " + exp);
});

test("backdrop UV clamp：区间精确对应边框盒半分辨率 texel 中心，外侧采样夹到边界 texel（不采框外橙色像素）", () => {
  // 玻璃 [28,28,240,132]，视口 800x600（blurW=400, blurH=300），scale=1
  const c = computeBackdropCropSample([28, 28, 240, 132], null, 800, 600, 1);
  assert.deepEqual({ sx: c.sx, syTop: c.syTop, sw: c.sw, sh: c.sh }, { sx: 28, syTop: 28, sw: 240, sh: 132 });
  assert.deepEqual({ L: c.L, R: c.R, Lb: c.Lb, Rb: c.Rb }, { L: 14, R: 133, Lb: 220, Rb: 285 });
  const blurW = 400, blurH = 300;
  const expUv = [(c.L + 0.5) / blurW, (c.Lb + 0.5) / blurH, (c.R + 0.5) / blurW, (c.Rb + 0.5) / blurH];
  assert.deepEqual(c.clampUv, expUv);

  // 模拟核内 clamp(uv, uLo, uHi) 在 snapTexture（LINEAR）/backdropA（texel 中心）上的连续采样位置：
  // 区间 [L..R] 内采样点恰为 texel 中心；越界采样点精确等于边界 texel L / R 的中心（s = index）。
  for (const offset of [-20, -1, 0, 1, 50, 119, 120, 140]) {
    const i = c.L + offset;
    const uv = (i + 0.5) / blurW;
    const uClamped = Math.min(c.clampUv[2], Math.max(c.clampUv[0], uv));
    const halfIdx = uClamped * blurW - 0.5; // 以半分辨率纹素中心为整数坐标
    const expIdx = Math.min(c.R, Math.max(c.L, i));
    assert.ok(Math.abs(halfIdx - expIdx) < 1e-9, "夹取后半分辨率索引应精确为 " + expIdx + "，实得 " + halfIdx);
    // 半分辨率纹素 expIdx 在物理像素中对应的中心位于 [28, 268) 内（右端 expIdx=133 → 物理中心 267.0 < 268）
    const physCenter = ((expIdx + 0.5) / blurW) * 800 - 0.5;
    assert.ok(physCenter >= 28 - 0.5 && physCenter < 268, "边界 texel 覆盖的物理采样中心不得越过玻璃右缘 268: " + physCenter);
  }
  // 纵向 Lb=220, Rb=285 对应 GL 行 [440, 572)，即屏幕顶起行 [600-572, 600-440) = [28, 160) = [syTop, syTop+sh)
  assert.equal(600 - (c.Rb + 1) * 2, c.syTop);
  assert.equal(600 - c.Lb * 2, c.syTop + c.sh);
});

test("backdrop UV clamp：随元素屏幕变换平移且物理区间比例与超采样倍率 scale 无关", () => {
  const base1 = computeBackdropCropSample([28, 28, 240, 132], null, 800, 600, 1);
  const base2 = computeBackdropCropSample([28, 28, 240, 132], null, 800, 600, 2);
  assert.equal(base2.sx, base1.sx * 2);
  assert.equal(base2.sw, base1.sw * 2);
  assert.equal(base2.syTop, base1.syTop * 2);
  assert.equal(base2.sh, base1.sh * 2);
  assert.deepEqual(base2.clampUv, base1.clampUv, "scale=2 时物理像素与视口同步翻倍，半分辨率 UV clamp 区间不变");

  // wrap-transform 情形：布局矩形 [28,28,240,132] 加 translate(344,228) 后世界玻璃框为 [372,256,240,132]（右缘 612）
  const tr = computeBackdropCropSample([28, 28, 240, 132], { matrix: [1, 0, 0, 1, 344, 228], origin: [0, 0] }, 800, 600, 1);
  assert.equal(tr.sx, 372);
  assert.equal(tr.sx + tr.sw, 612, "transform 后右边界应精确为 612，不采外侧 x=612 起的像素");
  assert.equal(tr.syTop, 256);
  assert.equal(tr.syTop + tr.sh, 388);
  assert.equal(tr.L, 186);
  assert.equal(tr.R, 305, "右端最后一个框内半分辨率 texel 为 305（覆盖物理列 610..611），不含 x=612");
});

test("backdrop UV clamp 边界：部分/完全越出屏幕及零尺寸时下标有序、UV 在 (0,1) 内且单调不减", () => {
  const cases = [
    [[-10, -5, 40, 30], null],
    [[790, 595, 40, 30], null],
    [[900, 900, 20, 20], null],
    [[-100, -100, 20, 20], null],
    [[10, 10, 0, 0], null],
    [[10, 10, 0.4, 0.4], null],
    [[0, 0, 800, 600], { matrix: [1, 0, 0, 1, -800, 0], origin: [0, 0] }],
    [[0, 0, 800, 600], null]
  ];
  for (const [rect, tr] of cases) {
    const c = computeBackdropCropSample(rect, tr, 800, 600, 1);
    assert.ok(c.sx >= 0 && c.sw >= 1 && c.sx + c.sw <= 800, "水平边界越界: " + JSON.stringify(c));
    assert.ok(c.syTop >= 0 && c.sh >= 1 && c.syTop + c.sh <= 600, "垂直边界越界: " + JSON.stringify(c));
    assert.ok(c.L >= 0 && c.R >= c.L && c.R < 400, "水平半分辨率下标必须 0<=L<=R<blurW: " + JSON.stringify(c));
    assert.ok(c.Lb >= 0 && c.Rb >= c.Lb && c.Rb < 300, "垂直半分辨率下标必须 0<=Lb<=Rb<blurH: " + JSON.stringify(c));
    const [uLo, vLo, uHi, vHi] = c.clampUv;
    assert.ok(Number.isFinite(uLo) && Number.isFinite(vLo) && Number.isFinite(uHi) && Number.isFinite(vHi), "UV 必须有限");
    assert.ok(uLo > 0 && uHi < 1 && vLo > 0 && vHi < 1, "texel 中心 UV 必须严格落在 (0,1) 内");
    assert.ok(uLo <= uHi && vLo <= vHi, "UV clamp 区间必须单调不减");
  }
  const part = computeBackdropCropSample([-10, 20, 40, 30], null, 800, 600, 1);
  assert.equal(part.sx, 0);
  assert.equal(part.sw, 30, "左越界时 sw 应为与屏幕的交集宽 30，而不是原始宽 40");
  assert.equal(part.L, 0);
  assert.equal(part.R, 14, "交集 [0,30) 对应半分辨率 texel [0..14]");
});

// ---- #219 UA margin/padding 简写展开成四长手送达布局且 _computed 非 input 不污染 ----
import { uaStyleFor, resolveComputedStyle, setActiveRules, UINode } from "../compat/src/ui/tree.js";
import { buildRequest } from "../src/layout/rust-backend.js";

function ua219Node(tag, type, inline = {}, attrs = {}) {
  const n = new UINode(tag);
  n.tag = tag; n.tagName = tag.toUpperCase();
  n.attrs = { ...attrs, ...(type ? { type } : {}) };
  n.style = { ...inline };
  const body = new UINode('body'); body.appendChild(n);
  return n;
}

test('#219 uaStyleFor 分类型精确 margin（checkbox/radio/range）且缓存对象不被补丁改动、_computed 保留简写', () => {
  assert.equal(uaStyleFor('input', { type: 'checkbox' }).margin, '3px 3px 3px 4px');
  assert.equal(uaStyleFor('input', { type: 'radio' }).margin, '3px 3px 0px 5px');
  assert.equal(uaStyleFor('input', { type: 'range' }).margin, '2px');
  const beforeKeys = Object.keys(uaStyleFor('input', { type: 'radio' })).join(',');
  const radio = ua219Node('input', 'radio');
  const rc = resolveComputedStyle(radio, [], {});
  assert.equal(rc.margin, '3px 3px 0px 5px', 'margin 简写串保留');
  assert.deepEqual([rc.marginTop, rc.marginRight, rc.marginBottom, rc.marginLeft], ['3px', '3px', '0px', '5px'], 'radio 四长手精确 3/3/0/5');
  const cb = resolveComputedStyle(ua219Node('input', 'checkbox'), [], {});
  assert.deepEqual([cb.marginTop, cb.marginRight, cb.marginBottom, cb.marginLeft], ['3px', '3px', '3px', '4px']);
  const rg = resolveComputedStyle(ua219Node('input', 'range'), [], {});
  assert.deepEqual([rg.marginTop, rg.marginRight, rg.marginBottom, rg.marginLeft], ['2px', '2px', '2px', '2px']);
  assert.equal(Object.keys(uaStyleFor('input', { type: 'radio' })).join(','), beforeKeys, 'uaStyleFor 缓存对象键未被写长手');
});

test('#219 通用 UA 简写（ul margin/paddingLeft、button padding、p margin）长手送达 layoutStyleOf 与请求，非 input _computed 键不变', () => {
  setActiveRules([]);
  const ul = ua219Node('ul');
  const uc = resolveComputedStyle(ul, [], {});
  ul._computed = uc;
  assert.equal(Object.prototype.hasOwnProperty.call(uc, 'marginTop'), false, 'ul _computed 不新增 UA marginTop 键（prep-equivalent 保护）');
  assert.equal(uc.margin, '1em 0', 'ul margin 简写串保留');
  const ulLayout = layoutStyleOf(ul);
  assert.equal(ulLayout.marginTop, '1em');
  assert.equal(ulLayout.marginBottom, '1em');
  assert.equal(ulLayout.marginLeft, '0px');
  assert.equal(ulLayout.marginRight, '0px');
  assert.equal(ulLayout.paddingLeft, '40px', 'ul 原 UA paddingLeft 长手保留不被覆盖');

  const btn = ua219Node('button');
  btn._computed = resolveComputedStyle(btn, [], {});
  assert.equal(Object.prototype.hasOwnProperty.call(btn._computed, 'paddingTop'), false, 'button _computed 不塞 UA paddingTop');
  const bl = layoutStyleOf(btn);
  assert.equal(bl.paddingTop, '1px');
  assert.equal(bl.paddingBottom, '1px');
  assert.equal(bl.paddingLeft, '6px');
  assert.equal(bl.paddingRight, '6px');

  // 请求层 styleFor/compactStyle 收到长手
  const wrap = new UINode('div'); wrap.tag = 'div'; wrap.tagName = 'DIV'; wrap.attrs = {}; wrap.style = {};
  const wb = new UINode('body'); wb.tag = 'body'; wb.tagName = 'BODY'; wb.style = {}; wb.appendChild(wrap); wrap.appendChild(btn);
  const req = buildRequest(wb, { width: 800, height: 600 }, { styleOf: (n) => layoutStyleOf(n), measure: () => null });
  const btnEntry = req.nodes.find((n) => n.tag === 'button');
  assert.ok(btnEntry, 'button 进请求');
  assert.equal(btnEntry.style.paddingTop, '1px');
  assert.equal(btnEntry.style.paddingLeft, '6px');
});

test('#219 作者覆盖优先级：margin:0、margin:5px、margin-left:2px 与 padding 覆盖 UA 后剩余缺口仍取 UA', () => {
  const ulRules = [
    { selector: 'ul', specificity: [0, 0, 1], order: 1, style: { marginTop: '2px', marginRight: '2px', marginBottom: '2px', marginLeft: '2px' } },
    { selector: 'ul', specificity: [0, 0, 1], order: 2, style: { marginLeft: '20px' } }
  ];
  const ul = ua219Node('ul');
  ul._computed = resolveComputedStyle(ul, ulRules, {});
  const ulL = layoutStyleOf(ul);
  assert.equal(ulL.marginLeft, '20px', '作者 margin-left:20px 不被 UA marginLeft 覆盖');
  assert.equal(ulL.marginTop, '2px');

  // 只给部分长手时：其余缺长手仍补 UA（规则 margin-left 单边，p 只有左右 marginTop 缺失）
  const p = ua219Node('p');
  p._computed = resolveComputedStyle(p, [{ selector: 'p', specificity: [0, 0, 1], order: 1, style: { marginLeft: '2px' } }], {});
  const pL = layoutStyleOf(p);
  assert.equal(pL.marginLeft, '2px');
  assert.equal(pL.marginTop, '1em', '作者只写 margin-left 时其余三边仍取 UA margin 值');
  assert.equal(pL.marginBottom, '1em');
  assert.equal(pL.marginRight, '0px');

  // 作者 padding 覆盖 button UA padding
  const btn = ua219Node('button');
  btn._computed = resolveComputedStyle(btn, [{ selector: 'button', specificity: [0, 0, 1], order: 1, style: { paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px' } }], {});
  assert.equal(layoutStyleOf(btn).paddingTop, '0px');
});

test('#219 回退开关：总开关 __typoraDisableUaMarginShorthandLonghands 全回修前，input 开关只回 input 且 hr auto 保留', () => {
  globalThis.__typoraDisableUaMarginShorthandLonghands = true;
  try {
    const cb = ua219Node('input', 'checkbox');
    assert.equal(resolveComputedStyle(cb, [], {}).marginTop, undefined, '总开关置位连 input 补丁一起回退');
    const ul = ua219Node('ul'); ul._computed = resolveComputedStyle(ul, [], {});
    assert.equal(layoutStyleOf(ul).marginTop, undefined, '总开关置位 ul 布局层 UA margin 长手不补');
  } finally {
    delete globalThis.__typoraDisableUaMarginShorthandLonghands;
  }

  globalThis.__typoraDisableUaInputMarginLonghand = true;
  try {
    const rg = ua219Node('input', 'range');
    assert.equal(resolveComputedStyle(rg, [], {}).marginLeft, undefined);
    const rgL = layoutStyleOf(rg);
    assert.equal(rgL.marginLeft == null || rgL.marginLeft === '', true, 'input 开关置位后布局层也不补 input UA margin 长手');
    // 非 input 通用 UA 展开不受 input 开关影响
    const p = ua219Node('p'); p._computed = resolveComputedStyle(p, [], {});
    assert.equal(layoutStyleOf(p).marginTop, '1em');
  } finally {
    delete globalThis.__typoraDisableUaInputMarginLonghand;
  }

  // hr UA margin '.5em auto' 的 auto 原样保留字符串
  const hr = ua219Node('hr'); hr._computed = resolveComputedStyle(hr, [], {});
  const hrL = layoutStyleOf(hr);
  assert.equal(hrL.marginLeft, 'auto');
  assert.equal(hrL.marginRight, 'auto');
  assert.equal(hrL.marginTop, '.5em');
});

test('#219 六行 grid 最小复现真实 wasm 行高与左间距五格几何全达 Chrome 牙值（回退总开关后丢失）', async () => {
  const { readFileSync } = await import('node:fs');
  const { createWasmKernel } = await import("../src/layout/wasm-kernel.js");
  const { applyBoxes } = await import("../src/layout/rust-backend.js");
  const css = compileCSS('body { margin: 0; font: 15px/1.5 sans-serif; } .wrap { width: 360px; } .row { display: grid; grid-template-columns: 120px 1fr 48px; align-items: center; gap: 12px; } .row input[type="range"] { width: 100%; } .row input[type="checkbox"], .row input[type="radio"] { width: 20px; height: 20px; } .row.m0 input { margin: 0; } .row.mtop input { margin-top: 0; }');
  setActiveRules(css.rules);
  try {
    const wasmBytes = readFileSync(new URL("../layout-kernel/dist/layout_kernel.wasm", import.meta.url));
    const kernel = createWasmKernel((await WebAssembly.instantiate(wasmBytes, {})).instance.exports);
    const mk = () => {
      const body = new UINode('body'); body.tag = 'body'; body.tagName = 'BODY'; body.attrs = {};
      const wrap = new UINode('div'); wrap.attrs = {}; wrap.className = 'wrap'; wrap.tagName = 'DIV';
      body.appendChild(wrap);
      const specs = [
        ['rowRg', '', 'range'], ['rowCb', '', 'checkbox'], ['rowRadio', '', 'radio'],
        ['rowCb0', 'm0', 'checkbox'], ['rowRg0', 'm0', 'range'], ['rowCbTop', 'mtop', 'checkbox']
      ];
      const byId = {};
      for (const [id, cls, type] of specs) {
        const row = new UINode('label'); row.id = id; row.attrs = { id, class: 'row ' + cls }; row.className = 'row ' + cls; row.tagName = 'LABEL';
        const span1 = new UINode('span'); span1.tagName = 'SPAN'; span1.textContent = '标签';
        const inp = new UINode('input'); inp.id = id + '-in'; inp.attrs = { type, class: '' }; inp.className = ''; inp.tagName = 'INPUT';
        const span2 = new UINode('span'); span2.tagName = 'SPAN'; span2.textContent = 'v';
        row.appendChild(span1); row.appendChild(inp); row.appendChild(span2); wrap.appendChild(row);
        byId[id] = { row, inp };
      }
      return { body, byId };
    };
    const runOnce = () => {
      const { body, byId } = mk();
      const req = buildRequest(body, { width: 800, height: 600 }, { styleOf: (n) => layoutStyleOf(n), measure: () => null });
      applyBoxes(body, kernel.layout(req));
      return byId;
    };
    const r = runOnce();
    const rowH = r.rowCb.row.layout.h;
    const cbGap = r.rowCb.inp.layout.x - r.rowCb0.inp.layout.x;
    const radioGap = r.rowRadio.inp.layout.x - r.rowCb0.inp.layout.x;
    const rgGap = r.rowRg.inp.layout.x - r.rowRg0.inp.layout.x;
    assert.ok(rowH >= 25.5, 'cb-row-height >= 25.5，实际 ' + rowH);
    assert.ok(cbGap >= 2.5, 'cb-left-gap >= 2.5，实际 ' + cbGap);
    assert.ok(radioGap >= 4.5, 'radio-left-gap >= 4.5，实际 ' + radioGap);
    assert.ok(rgGap >= 1.5, 'range-left-gap >= 1.5，实际 ' + rgGap);
    globalThis.__typoraDisableUaMarginShorthandLonghands = true;
    try {
      // 同时关掉 input 补丁模拟完全修前
      globalThis.__typoraDisableUaInputMarginLonghand = true;
      const rb = runOnce();
      assert.ok(rb.rowCb.row.layout.h < 25, '修前开关组合下行高 < 25（红态复现），实际 ' + rb.rowCb.row.layout.h);
    } finally {
      delete globalThis.__typoraDisableUaMarginShorthandLonghands;
      delete globalThis.__typoraDisableUaInputMarginLonghand;
    }
  } finally {
    setActiveRules([]);
  }
});



import { nativeControlVisualFor, isNativeControlAppearance, nativeControlStateKey, nativeControlAuthorCustomized } from "../src/page/range.js";

test('#219 radio 原生外观：unchecked 灰环白芯、checked accent 外环+白环+内蓝点，几何与 Chrome 20x20 实测一致', () => {
  const node = { tagName: 'input', type: 'radio', attrs: { type: 'radio' } };
  const geom = [137, 51.5, 20, 20];
  const un = nativeControlVisualFor(node, geom, {}, { inputType: 'radio', checked: false, accentColor: 'auto' });
  assert.ok(un && un.kind === 'radio');
  assert.equal(un.stylePatch.backgroundColor, 'rgba(0, 0, 0, 0)');
  assert.equal(un.parts.length, 2);
  assert.deepEqual(un.parts.map((p) => p.rect), [[137, 51.5, 20, 20], [138, 52.5, 18, 18]]);
  assert.equal(un.parts[0].style.backgroundColor, 'rgb(118, 118, 118)', 'unchecked 外环是 Chrome 中性灰 rgb(118,118,118)，不是 accent 蓝');
  assert.equal(un.parts[1].style.backgroundColor, '#ffffff');
  assert.equal(un.parts[0].style.borderRadius, '50%');

  const ck = nativeControlVisualFor(node, geom, {}, { inputType: 'radio', checked: true, accentColor: 'auto' });
  assert.ok(ck && ck.kind === 'radio');
  assert.equal(ck.parts.length, 3);
  assert.deepEqual(ck.parts.map((p) => p.rect), [[137, 51.5, 20, 20], [138, 52.5, 18, 18], [141, 55.5, 12, 12]]);
  assert.equal(ck.parts[0].style.backgroundColor, 'rgb(0, 117, 255)');
  assert.equal(ck.parts[1].style.backgroundColor, '#ffffff');
  assert.equal(ck.parts[2].style.backgroundColor, 'rgb(0, 117, 255)', '内圆点直径 12px 用 accent 色');

  // 13x13 默认原生尺寸同样外环 1px、内点等比
  const ck13 = nativeControlVisualFor(node, [0, 0, 13, 13], {}, { inputType: 'radio', checked: true });
  assert.deepEqual(ck13.parts.map((p) => p.rect), [[0, 0, 13, 13], [1, 1, 11, 11], [2.6, 2.6, 7.8, 7.8]]);
});

test('#219 radio nativeStateKey 使用独立 native-rd 前缀并随 checked/disabled/accent/direction/geometry 变化且不与 checkbox 串键', () => {
  const rNode = { tagName: 'input', type: 'radio', attrs: { type: 'radio' } };
  const cNode = { tagName: 'input', type: 'checkbox', attrs: { type: 'checkbox' } };
  const g = [10, 20, 20, 20];
  const k0 = nativeControlStateKey(rNode, g, {}, { checked: false });
  assert.ok(k0.startsWith('native-rd|'));
  const kCb = nativeControlStateKey(cNode, g, {}, { checked: false });
  assert.ok(kCb.startsWith('native-cb|') && k0 !== kCb);
  const keys = new Set([
    k0,
    nativeControlStateKey(rNode, g, {}, { checked: true }),
    nativeControlStateKey(rNode, g, {}, { checked: false, disabled: true }),
    nativeControlStateKey(rNode, g, {}, { checked: false, accentColor: 'rgb(10, 180, 90)' }),
    nativeControlStateKey(rNode, g, { direction: 'rtl' }, { checked: false }),
    nativeControlStateKey(rNode, [11, 20, 20, 20], {}, { checked: false })
  ]);
  assert.equal(keys.size, 6, 'checked/disabled/accent/direction/geometry 任一变化都应改变 key');
  assert.notEqual(nativeControlStateKey(rNode, g, {}, { checked: true }), nativeControlStateKey(rNode, g, {}, { checked: false }));
});

test('#219 radio accent 复用 normalizedAccentRgb（checked 外环与内点随 accent 变色，unchecked 外环保持中性灰）', () => {
  const node = { tagName: 'input', type: 'radio', attrs: { type: 'radio' } };
  const g = [0, 0, 20, 20];
  const ck = nativeControlVisualFor(node, g, {}, { checked: true, accentColor: 'rgb(10, 180, 90)' });
  assert.equal(ck.parts[0].style.backgroundColor, 'rgb(10, 180, 90)');
  assert.equal(ck.parts[1].style.backgroundColor, '#ffffff');
  assert.equal(ck.parts[2].style.backgroundColor, 'rgb(10, 180, 90)');
  const ckHex = nativeControlVisualFor(node, g, { accentColor: '#0ab45a' }, { checked: true });
  assert.equal(ckHex.parts[0].style.backgroundColor, 'rgb(10, 180, 90)');
  const un = nativeControlVisualFor(node, g, {}, { checked: false, accentColor: 'rgb(10, 180, 90)' });
  assert.equal(un.parts[0].style.backgroundColor, 'rgb(118, 118, 118)', '即使自定义 accent，未选中外环仍是 Chrome 灰环');
});

test('#219 radio 作者守卫：appearance:none、自定义背景/边框/圆角（含 input[type=radio] 选择器）不套原生，且 range/checkbox 守卫不变', () => {
  const mk = (attrs = { type: 'radio' }) => {
    const n = new UINode('input', { attrs: { ...attrs } });
    n.tag = 'input'; n.tagName = 'INPUT';
    return n;
  };
  const clean = mk();
  assert.equal(isNativeControlAppearance(clean, {}, {}), true);
  assert.equal(isNativeControlAppearance(clean, { appearance: 'none' }, {}), false);
  assert.equal(isNativeControlAppearance(clean, {}, { appearance: 'none' }), false);
  assert.equal(isNativeControlAppearance(clean, { backgroundColor: 'rgb(200, 10, 10)' }, {}), false);
  assert.equal(isNativeControlAppearance(clean, { borderTopWidth: '2px', borderTopStyle: 'solid' }, {}), false);
  assert.equal(isNativeControlAppearance(clean, { borderRadius: '4px' }, {}), false);

  const cssRadius = compileCSS('input[type="radio"] { border-radius: 3px; }');
  assert.equal(isNativeControlAppearance(mk(), {}, { compiled: cssRadius }), false, '选择器 input[type="radio"] 命中 borderRadius 规则时守卫生效');
  const cssRadiusBare = compileCSS('input[type=radio] { border-radius: 3px; }');
  assert.equal(isNativeControlAppearance(mk(), {}, { compiled: cssRadiusBare }), false, '不带引号的 input[type=radio] 选择器同样覆盖');
  const cssBg = compileCSS('input[type="radio"] { background-color: #c02020; }');
  assert.equal(isNativeControlAppearance(mk(), {}, { compiled: cssBg }), false);
  const cssOther = compileCSS('input[type="checkbox"] { border-radius: 3px; background-color: #c02020; }');
  assert.equal(isNativeControlAppearance(mk(), {}, { compiled: cssOther }), true, 'checkbox 选择器不误伤 radio');

  // 采样端 nativeControlAuthorCustomized 同口径
  const rRules = compileCSS('input[type="radio"] { border-radius: 4px; }').rules;
  const matchRadio = (s) => /radio/.test(s) && /input/.test(s);
  assert.equal(nativeControlAuthorCustomized(rRules, matchRadio, 'radio', {}), true);
  assert.equal(nativeControlAuthorCustomized(rRules, matchRadio, 'checkbox', {}), false, '仅圆角的规则不改变 checkbox 既有采样判定');
  assert.equal(nativeControlAuthorCustomized([], matchRadio, 'radio', { borderRadius: '4px' }), true);
  assert.equal(nativeControlAuthorCustomized([], matchRadio, 'radio', { borderRadius: '0px' }), false);
  assert.equal(nativeControlAuthorCustomized(compileCSS('input[type="radio"] { width: 20px; }').rules, matchRadio, 'radio', {}), false, '纯尺寸作者规则不视为外观自定义');

  // range / checkbox 既有绘制分支数值不变
  const cb = nativeControlVisualFor({ tagName: 'input', type: 'checkbox', attrs: { type: 'checkbox' } }, [0, 0, 20, 20], {}, { checked: true });
  assert.equal(cb.kind, 'checkbox');
  const rg = nativeControlVisualFor({ tagName: 'input', type: 'range', attrs: { type: 'range' } }, [0, 0, 168, 16], {}, { value: 30, min: 0, max: 100 });
  assert.equal(rg.kind, 'range');
});

test('#219 radio 原生外观回退开关 __typoraDisableNativeControlPaint 与生产/采样同一函数口径一致', () => {
  const geom = [137, 51.5, 20, 20];
  const prodNode = { tagName: 'input', type: 'radio', attrs: { type: 'radio', checked: '' } };
  const prodStyle = { accentColor: 'auto' };
  const prod = nativeControlVisualFor(prodNode, geom, prodStyle, {});
  const sample = nativeControlVisualFor({ tagName: 'input', type: 'radio', attrs: { type: 'radio' } }, geom, {}, {
    inputType: 'radio', appearance: 'auto', accentColor: 'auto', checked: true, disabled: false, authorCustomized: false
  });
  assert.deepEqual(sample.parts, prod.parts, '采样 emit 与生产 scene 调同一纯函数产出相同 parts');
  assert.equal(sample.key, prod.key);

  globalThis.__typoraDisableNativeControlPaint = true;
  try {
    assert.equal(isNativeControlAppearance(prodNode, prodStyle, {}), false);
    assert.equal(nativeControlVisualFor(prodNode, geom, prodStyle, {}), null);
    assert.equal(nativeControlStateKey(prodNode, geom, prodStyle, {}), 'none');
  } finally {
    delete globalThis.__typoraDisableNativeControlPaint;
  }
});
