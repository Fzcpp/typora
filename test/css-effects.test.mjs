import test from "node:test";
import assert from "node:assert/strict";
import { parseCssFilterChain, parseCssClipPath, createRectRenderer, clipStencilShapes } from "../src/gl/renderer.js";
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
