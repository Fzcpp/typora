import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createScenePainter } from "../src/page/scene.js";
import { createGlyphAtlas } from "../src/text/glyphs.js";

// 场景刷新单测：不依赖浏览器。假 2D 画布供字形图集光栅化（只量宽/记账），
// 假 renderer 记录 draw() 收到的 glyphs（quads / decorations / 缓存对象引用）。
function fakeCanvas() {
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
    },
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4), width: w, height: h };
    }
  };
  return { width: 0, height: 0, style: {}, getContext: (kind) => (kind === "2d" ? ctx : null) };
}

const previousDocument = globalThis.document;
globalThis.document = {
  documentElement: { appendChild() {} },
  createElement(tag) {
    if (String(tag).toLowerCase() === "canvas") return fakeCanvas();
    throw new Error("unexpected createElement: " + tag);
  }
};

after(() => {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
});

function createFakeRenderer() {
  const draws = [];
  const snapshot = (glyphs) => {
    if (!glyphs) return null;
    return {
      quads: (glyphs.quads || []).map((quad) => ({ ...quad, rect: [...quad.rect], uv: [...quad.uv] })),
      shadows: (glyphs.shadows || []).map((quad) => ({ ...quad, rect: [...quad.rect], uv: [...quad.uv] })),
      decorations: (glyphs.decorations || []).map((mark) => ({ ...mark, rect: [...mark.rect], color: [...mark.color] }))
    };
  };
  return {
    draws,
    clear() {},
    present() {},
    setClip() {},
    updateTexture() {},
    updateTextureRegion() {},
    deleteTexture() {},
    setBackgroundImages() {},
    createTexture() { return { fakeTexture: true }; },
    createSdfTexture() { return { fakeSdfTexture: true }; },
    updateTexture() {},
    updateTextureRegion() {},
    updateSdfTexture() {},
    updateSdfTextureRegion() {},
    backdropBlur() { return false; },
    beginLayer() {},
    captureLayer() { return null; },
    endLayer() {},
    drawLayer() {},
    draw(rect, style, bitmap, content, transform, glyphs) {
      draws.push({ rect: [...rect], style, glyphsRef: glyphs || null, glyphs: snapshot(glyphs) });
      return true;
    }
  };
}

const BASE_STYLE = { display: "block", position: "static", color: "#000", opacity: "1", overflow: "visible" };

function makeHarness() {
  const styles = new Map();
  const textNode = { nodeType: 3, textContent: "AB" };
  const label = {
    nodeType: 1,
    tagName: "DIV",
    className: "label",
    layout: { x: 40, y: 30, w: 120, h: 24 },
    childNodes: [textNode],
    _children: [],
    lines: [{ start: 0, end: 2, text: "AB", x: 40, baseline: 46, width: 32 }]
  };
  const scope = {
    nodeType: 1,
    tagName: "DIV",
    className: "hud",
    layout: { x: 0, y: 0, w: 200, h: 100 },
    childNodes: [],
    _children: [label]
  };
  const root = {
    nodeType: 1,
    tagName: "BODY",
    className: "",
    layout: { x: 0, y: 0, w: 200, h: 200 },
    childNodes: [],
    _children: [scope]
  };
  label.parentElement = scope;
  scope.parentElement = root;
  textNode.parentElement = label;
  const rootStyle = { ...BASE_STYLE };
  const scopeStyle = { ...BASE_STYLE, position: "fixed" };
  const labelStyle = {
    ...BASE_STYLE,
    fontSize: "16px",
    fontFamily: "Arial",
    fontWeight: "400",
    fontStyle: "normal"
  };
  styles.set(root, rootStyle);
  styles.set(scope, scopeStyle);
  styles.set(label, labelStyle);
  for (const node of [root, scope, label]) node._computed = styles.get(node);
  const renderer = createFakeRenderer();
  const painter = createScenePainter({
    renderer,
    viewport: { width: 200, height: 200 },
    renderStyleOf: (node) => styles.get(node) || BASE_STYLE
  });
  return { root, scope, label, textNode, styles, renderer, painter };
}

const lastGlyphDraw = (renderer, from = 0) => renderer.draws.slice(from).filter((entry) => entry.glyphs).pop();

test("refreshItem: text-decoration 变化失效字形缓存并更新装饰线", () => {
  const h = makeHarness();
  h.painter.paint(h.root, { treeDirty: false });
  const first = lastGlyphDraw(h.renderer);
  assert.ok(first, "首帧应绘制 label 字形");
  assert.equal(first.glyphs.decorations.length, 0);
  assert.ok(first.glyphs.quads.length >= 2);

  const nextStyle = { ...h.styles.get(h.label), textDecorationLine: "underline" };
  h.styles.set(h.label, nextStyle);
  h.label._computed = nextStyle;
  h.label._paintSource = true;
  let from = h.renderer.draws.length;
  h.painter.paint(h.root, { treeDirty: true, paintSources: [h.label] });
  const refreshed = lastGlyphDraw(h.renderer, from);
  assert.ok(refreshed, "增量刷新应重绘 label");
  assert.notEqual(refreshed.glyphsRef, first.glyphsRef, "装饰变化必须重建字形计划");
  assert.equal(refreshed.glyphs.decorations.length, 1);
  assert.deepEqual(refreshed.glyphs.decorations[0].rect, [40, 49, 32, 1]);

  // 同 key 的刷新不应无谓重建字形计划。
  h.label._paintSource = true;
  from = h.renderer.draws.length;
  h.painter.paint(h.root, { treeDirty: true, paintSources: [h.label] });
  const same = lastGlyphDraw(h.renderer, from);
  assert.equal(same.glyphsRef, refreshed.glyphsRef);
});

test("refreshItem (scoped recollect): 行坐标/基线变化刷新字形贴块", () => {
  const h = makeHarness();
  h.painter.paint(h.root, { treeDirty: false });
  const first = lastGlyphDraw(h.renderer);
  const oldQuad = first.glyphs.quads[0];

  h.label.layout = { x: 70, y: 42, w: 120, h: 24 };
  h.label.lines = [{ start: 0, end: 2, text: "AB", x: 70, baseline: 58, width: 32 }];
  const from = h.renderer.draws.length;
  h.painter.paint(h.root, { layoutDirty: true, layoutScopes: [h.scope], treeDirty: false });
  const second = lastGlyphDraw(h.renderer, from);
  assert.ok(second, "局部重收应重绘 label");
  assert.notEqual(second.glyphsRef, first.glyphsRef, "行几何变化必须重建字形计划");
  assert.equal(second.glyphs.quads[0].rect[0] - oldQuad.rect[0], 30);
  assert.equal(second.glyphs.quads[0].rect[1] - oldQuad.rect[1], 12);
});

test("refreshTextPlan: line.width 变化刷新步进缩放", () => {
  const h = makeHarness();
  h.painter.paint(h.root, { treeDirty: false });
  const first = lastGlyphDraw(h.renderer);
  const oldSecondX = first.glyphs.quads[1].rect[0];

  h.label.lines = [{ ...h.label.lines[0], width: 16 }];
  const from = h.renderer.draws.length;
  h.painter.paint(h.root, { layoutDirty: true, layoutScopes: [h.scope], treeDirty: false });
  const second = lastGlyphDraw(h.renderer, from);
  assert.notEqual(second.glyphsRef, first.glyphsRef);
  // 假画布 "AB" 量宽 16：width 32 → 步进 16；width 16 → 步进 8。
  assert.equal(second.glyphs.quads[1].rect[0] - oldSecondX, -8);
});

const glyphSnapshot = (draw) => {
  const glyphs = draw && draw.glyphs;
  if (!glyphs) return null;
  return {
    quads: (glyphs.quads || []).map((quad) => ({
      rect: [...quad.rect],
      uv: [...quad.uv],
      color: [...quad.color],
      sdf: quad.sdf === true,
      ...(quad.sdf ? { sdfRange: quad.sdfRange, sdfBias: quad.sdfBias, sdfScale: quad.sdfScale } : {})
    })),
    shadows: (glyphs.shadows || []).map((quad) => ({ rect: [...quad.rect], uv: [...quad.uv], color: [...quad.color] })),
    decorations: (glyphs.decorations || []).map((mark) => ({ rect: [...mark.rect], color: [...mark.color], alpha: mark.alpha }))
  };
};
const paintFull = (harness) => {
  const from = harness.renderer.draws.length;
  harness.painter.paint(harness.root, { layoutDirty: true });
  return lastGlyphDraw(harness.renderer, from);
};
const paintSourceRefresh = (harness) => {
  harness.label._paintSource = true;
  const from = harness.renderer.draws.length;
  harness.painter.paint(harness.root, { treeDirty: true, paintSources: [harness.label] });
  return lastGlyphDraw(harness.renderer, from);
};
const withGlyphPlanGlobals = (kind, fn) => {
  const prevSwitch = globalThis.__typoraDisableGlyphPlanCache;
  const prevRev = globalThis.__typoraV2MetricsRevision;
  const prevProbe = globalThis.__typoraGlyphPlanProbe;
  const prevSdf = globalThis.__typoraGlyphSDF;
  if (kind === "on") {
    delete globalThis.__typoraDisableGlyphPlanCache;
    delete globalThis.__typoraV2MetricsRevision;
    delete globalThis.__typoraGlyphSDF;
  }
  const probe = {};
  globalThis.__typoraGlyphPlanProbe = probe;
  try {
    return fn(probe);
  } finally {
    if (prevSwitch === undefined) delete globalThis.__typoraDisableGlyphPlanCache; else globalThis.__typoraDisableGlyphPlanCache = prevSwitch;
    if (prevRev === undefined) delete globalThis.__typoraV2MetricsRevision; else globalThis.__typoraV2MetricsRevision = prevRev;
    if (prevProbe === undefined) delete globalThis.__typoraGlyphPlanProbe; else globalThis.__typoraGlyphPlanProbe = prevProbe;
    if (prevSdf === undefined) delete globalThis.__typoraGlyphSDF; else globalThis.__typoraGlyphSDF = prevSdf;
  }
};

test("R3 textKey 缓存：样式/行串命中、样式原地变异与 metricsRev 失效，且与关闭态逐字形一致", () => {
  withGlyphPlanGlobals("on", (probe) => {
    const h = makeHarness();
    h.painter.paint(h.root, { treeDirty: false });
    const first = lastGlyphDraw(h.renderer);
    const firstSnap = glyphSnapshot(first);
    assert.ok(first);
    assert.ok((probe.textKeyStyleMisses || 0) >= 1);
    assert.ok((probe.textKeyLinesMisses || 0) >= 1);
    assert.ok((probe.prepareCalls || 0) >= 1);
    const prepAfterFirst = probe.prepareCalls || 0;
    const styleHits0 = probe.textKeyStyleHits || 0;
    const lineHits0 = probe.textKeyLinesHits || 0;
    const planHits0 = probe.planCacheHits || 0;
    const glyphPlanHits0 = probe.glyphsForPlanHits || 0;

    const second = paintFull(h);
    assert.ok((probe.textKeyStyleHits || 0) > styleHits0, "同 style 对象第二次成功应命中样式键缓存");
    assert.ok((probe.textKeyLinesHits || 0) > lineHits0, "同内容 lines 第二次成功应命中行串缓存");
    assert.ok((probe.planCacheHits || 0) > planHits0, "结构重收集应复用文本计划");
    assert.ok((probe.glyphsForPlanHits || 0) > glyphPlanHits0, "结构重收集应复用字形计划");
    assert.equal(probe.prepareCalls || 0, prepAfterFirst, "计划命中不得重复 atlas.prepare");
    assert.deepEqual(glyphSnapshot(second), firstSnap);

    // 结构变化触发 fullCollect 时，未变节点的旧计划仍可复用。
    const badge = {
      nodeType: 1, tagName: "DIV", className: "badge",
      layout: { x: 0, y: 0, w: 12, h: 12 }, childNodes: [], _children: [], parentElement: h.scope
    };
    h.scope._children.push(badge);
    const planHitsBeforeBadge = probe.planCacheHits || 0;
    const glyphHitsBeforeBadge = probe.glyphsForPlanHits || 0;
    const withBadge = paintFull(h);
    assert.ok((probe.planCacheHits || 0) > planHitsBeforeBadge, "结构变化帧应复用未变节点的文本计划");
    assert.ok((probe.glyphsForPlanHits || 0) > glyphHitsBeforeBadge, "结构变化帧应复用未变节点的字形计划");
    assert.equal(probe.prepareCalls || 0, prepAfterFirst, "结构变化帧不应为未变节点重跑 prepare");
    assert.deepEqual(glyphSnapshot(withBadge), firstSnap);

    const style = h.styles.get(h.label);
    const styleMisses0 = probe.textKeyStyleMisses || 0;
    style.color = "#ff0000";
    const mutated = paintFull(h);
    assert.ok((probe.textKeyStyleMisses || 0) > styleMisses0, "style 原地变异必须让样式缓存失效");
    assert.ok((probe.prepareCalls || 0) > prepAfterFirst, "样式变化必须重跑 prepare");
    assert.notDeepEqual(glyphSnapshot(mutated), firstSnap);
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offMutated = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(mutated), glyphSnapshot(offMutated), "样式变异后开启态与关闭态输出一致");

    globalThis.__typoraV2MetricsRevision = { metricsRev: 7 };
    const styleMissesRev = probe.textKeyStyleMisses || 0;
    const planMissesRev = probe.planCacheMisses || 0;
    const withRev = paintFull(h);
    assert.ok((probe.textKeyStyleMisses || 0) > styleMissesRev, "metricsRev 变化必须使样式键失效");
    assert.ok((probe.planCacheMisses || 0) > planMissesRev, "metricsRev 变化必须使计划缓存失效");
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offRev = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(withRev), glyphSnapshot(offRev), "metricsRev 变化后开启态与关闭态输出一致");
  });
});

test("R3 行串缓存：lines 原地坐标/starts 变化必须失效并与关闭态一致", () => {
  withGlyphPlanGlobals("on", (probe) => {
    const h = makeHarness();
    h.painter.paint(h.root, { treeDirty: false });
    const first = lastGlyphDraw(h.renderer);
    const firstSnap = glyphSnapshot(first);
    const line = h.label.lines[0];
    const misses0 = probe.textKeyLinesMisses || 0;
    const prep0 = probe.prepareCalls || 0;

    line.x += 10;
    const moved = paintFull(h);
    assert.ok((probe.textKeyLinesMisses || 0) > misses0, "line.x 原地变化必须使行串缓存失效");
    assert.ok((probe.prepareCalls || 0) > prep0);
    assert.notDeepEqual(glyphSnapshot(moved), firstSnap);
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offMoved = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(moved), glyphSnapshot(offMoved));

    line.starts = [40, 44, 50];
    const withStarts = paintFull(h);
    const missesStarts = probe.textKeyLinesMisses || 0;
    assert.ok(missesStarts > misses0);
    const baselineSnap = glyphSnapshot(withStarts);
    line.starts[1] = 42;
    const startMutated = paintFull(h);
    assert.ok((probe.textKeyLinesMisses || 0) > missesStarts, "line.starts 元素原地变异必须使行串缓存失效");
    assert.notDeepEqual(glyphSnapshot(startMutated), baselineSnap);
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offStarts = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(startMutated), glyphSnapshot(offStarts));
  });
});

test("R3 refreshTextPlan 命中跳过 planned/atlas.prepare；字段变化重建并与关闭态一致", () => {
  withGlyphPlanGlobals("on", (probe) => {
    const h = makeHarness();
    h.painter.paint(h.root, { treeDirty: false });
    const first = lastGlyphDraw(h.renderer);
    const prep0 = probe.prepareCalls || 0;
    const refreshed = paintSourceRefresh(h);
    assert.ok((probe.refreshTextPlanCalls || 0) >= 1);
    assert.ok((probe.refreshTextPlanHits || 0) >= 1, "同键 refreshTextPlan 应命中");
    assert.equal(probe.prepareCalls || 0, prep0, "refreshTextPlan 命中不得重跑 planned/atlas.prepare");
    assert.equal(refreshed.glyphsRef, first.glyphsRef, "命中时复用 item._glyphs");

    h.label.lines = [{ ...h.label.lines[0], width: 16 }];
    const changed = paintSourceRefresh(h);
    assert.ok((probe.refreshTextPlanMisses || 0) >= 1, "行宽变化必须使 refreshTextPlan 失效");
    assert.ok((probe.prepareCalls || 0) > prep0, "失效后必须重跑 planned/atlas.prepare");
    assert.notEqual(changed.glyphsRef, first.glyphsRef, "失效后必须重建 item._glyphs");
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offChanged = paintSourceRefresh(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(changed), glyphSnapshot(offChanged));
  });
});


test("R3 完整键失效矩阵：font/spacing/fill/shadow/stroke/variant/decoration/background-clip/textTransform/行字段", () => {
  const cases = [
    { name: "font", apply: (h) => { h.styles.get(h.label).fontFamily = "Georgia"; }, expectChange: true },
    { name: "spacing", apply: (h) => { h.styles.get(h.label).letterSpacing = "2px"; } },
    { name: "fill", apply: (h) => { h.styles.get(h.label).color = "#00ff00"; }, expectChange: true },
    { name: "shadow", apply: (h) => { h.styles.get(h.label).textShadow = "2px 3px 1px #ff0000"; }, expectChange: true },
    {
      name: "shadow object in-place",
      setup: (h) => { h.styles.get(h.label).textShadow = { x: 1, y: 1, blur: 0, color: "#000" }; },
      apply: (h) => { h.styles.get(h.label).textShadow.x = 4; },
      expectChange: true
    },
    { name: "stroke", apply: (h) => { const s = h.styles.get(h.label); s.webkitTextStrokeWidth = "1px"; s.webkitTextStrokeColor = "#0000ff"; }, expectChange: true },
    { name: "variant", apply: (h) => { h.styles.get(h.label).fontVariantNumeric = "tabular-nums"; } },
    { name: "decoration", apply: (h) => { h.styles.get(h.label).textDecorationLine = "underline"; }, expectChange: true },
    {
      name: "background-clip (same fill)",
      setup: (h) => { const s = h.styles.get(h.label); s.color = "#ff0000"; s.backgroundColor = "#ff0000"; },
      apply: (h) => { h.styles.get(h.label).backgroundClip = "text"; }
    },
    {
      name: "background-clip (gradient fill)",
      apply: (h) => {
        const s = h.styles.get(h.label);
        s.backgroundClip = "text";
        s.backgroundColor = "";
        s.backgroundImage = "linear-gradient(#ff0000,#0000ff)";
        s.WebkitTextFillColor = "transparent";
      },
      expectChange: true
    },
    {
      name: "textTransform",
      setup: (h) => { h.textNode.textContent = "ab"; h.label.lines = [{ ...h.label.lines[0], text: "ab" }]; },
      apply: (h) => { h.styles.get(h.label).textTransform = "uppercase"; },
      expectChange: true
    },
    { name: "line.x", apply: (h) => { h.label.lines[0].x += 10; }, expectChange: true },
    { name: "line.baseline", apply: (h) => { h.label.lines[0].baseline += 2; }, expectChange: true },
    { name: "line.width", apply: (h) => { h.label.lines[0].width = 16; }, expectChange: true },
    { name: "line.text", apply: (h) => { h.label.lines[0].text = "CD"; }, expectChange: true },
    { name: "line.starts", apply: (h) => { h.label.lines[0].starts = [40, 44, 50]; }, expectChange: true },
    {
      name: "line.quantizedBaseline",
      setup: (h) => { h.label.lines[0].baseline = 46.5; h.label.lines[0].quantizedBaseline = true; },
      apply: (h) => { h.label.lines[0].quantizedBaseline = false; },
      expectChange: true
    }
  ];
  for (const item of cases) {
    withGlyphPlanGlobals("on", (probe) => {
      const h = makeHarness();
      if (item.setup) item.setup(h);
      h.painter.paint(h.root, { treeDirty: false });
      const first = lastGlyphDraw(h.renderer);
      const firstSnap = glyphSnapshot(first);
      const prep0 = probe.prepareCalls || 0;
      const planMiss0 = probe.planCacheMisses || 0;
      const glyphMiss0 = probe.glyphsForMisses || 0;
      item.apply(h);
      const after = paintFull(h);
      assert.ok((probe.planCacheMisses || 0) > planMiss0, item.name + " 必须使文本计划缓存失效");
      assert.ok((probe.prepareCalls || 0) > prep0, item.name + " 必须重跑 atlas.prepare");
      assert.ok((probe.glyphsForMisses || 0) > glyphMiss0, item.name + " 必须重建字形计划");
      if (item.expectChange) assert.notDeepEqual(glyphSnapshot(after), firstSnap, item.name + " 应改变输出");
      globalThis.__typoraDisableGlyphPlanCache = true;
      const off = paintFull(h);
      delete globalThis.__typoraDisableGlyphPlanCache;
      assert.deepEqual(glyphSnapshot(after), glyphSnapshot(off), item.name + " 开启态与关闭态输出必须一致");
    });
  }
});

test("R3 SDF/位图与 emoji 回退：SDF 配置/字号/组合字形失效并与关闭态一致", () => {
  withGlyphPlanGlobals("on", (probe) => {
    const h = makeHarness();
    const style = h.styles.get(h.label);
    style.fontSize = "32px";
    h.painter.paint(h.root, { treeDirty: false });
    const sdfDraw = lastGlyphDraw(h.renderer);
    assert.ok(sdfDraw && sdfDraw.glyphs.quads.some((quad) => quad.sdf === true), "32px 普通文本应走 SDF 路径");
    const prepSdf = probe.prepareCalls || 0;
    const sdfSnap = glyphSnapshot(sdfDraw);

    globalThis.__typoraGlyphSDF = false;
    const bitmapDraw = paintFull(h);
    assert.ok((probe.prepareCalls || 0) > prepSdf, "SDF 开关变化必须重跑 prepare");
    assert.ok(bitmapDraw.glyphs.quads.every((quad) => !quad.sdf), "关闭 SDF 后走位图图集");
    assert.notDeepEqual(glyphSnapshot(bitmapDraw), sdfSnap);
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offBitmap = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(bitmapDraw), glyphSnapshot(offBitmap));

    globalThis.__typoraGlyphSDF = { mode: "hybrid" };
    const hybridDraw = paintFull(h);
    assert.ok(hybridDraw.glyphs.quads.some((quad) => quad.sdf === true));
    const cfgMiss0 = probe.planCacheMisses || 0;
    globalThis.__typoraGlyphSDF = { mode: "hybrid", bias: 0.15 };
    const cfgDraw = paintFull(h);
    assert.ok((probe.planCacheMisses || 0) > cfgMiss0, "SDF 配置变化必须使计划缓存失效");
    assert.ok(cfgDraw.glyphs.quads.some((quad) => quad.sdf === true));
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offCfg = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(cfgDraw), glyphSnapshot(offCfg));

    delete globalThis.__typoraGlyphSDF;
    h.textNode.textContent = "🔒";
    h.label.lines = [{ ...h.label.lines[0], text: "🔒" }];
    const emojiDraw = paintFull(h);
    assert.ok(emojiDraw.glyphs.quads.length > 0);
    assert.ok(emojiDraw.glyphs.quads.every((quad) => !quad.sdf), "emoji 整行回退位图路径");
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offEmoji = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(emojiDraw), glyphSnapshot(offEmoji));

    style.fontSize = "12px";
    const smallDraw = paintFull(h);
    assert.ok(smallDraw.glyphs.quads.every((quad) => !quad.sdf), "小字保持位图路径");
    globalThis.__typoraDisableGlyphPlanCache = true;
    const offSmall = paintFull(h);
    delete globalThis.__typoraDisableGlyphPlanCache;
    assert.deepEqual(glyphSnapshot(smallDraw), glyphSnapshot(offSmall));
  });
});


test("R3 glyphs.js lineQuads 完整键缓存：命中、字段/metricsRev 失效、reset 清空与开关回退", () => {
  withGlyphPlanGlobals("on", (probe) => {
    const atlas = createGlyphAtlas({ rasterScale: 1 });
    const font = "400 16px Arial";
    const line = { start: 0, end: 2, text: "AB", x: 10, baseline: 20, width: 16, starts: [10, 18, 26] };
    const first = atlas.lineQuads(font, "0px", line, "#000", null);
    assert.ok((probe.lineQuadsMisses || 0) >= 1);
    const hits0 = probe.lineQuadsHits || 0;
    const second = atlas.lineQuads(font, "0px", line, "#000", null);
    assert.equal(probe.lineQuadsHits || 0, hits0 + 1, "同完整键必须命中 lineQuads 缓存");
    assert.deepEqual(second, first);

    const expectMiss = (mutate, label) => {
      const missesBefore = probe.lineQuadsMisses || 0;
      const hitsBefore = probe.lineQuadsHits || 0;
      if (mutate) mutate();
      atlas.lineQuads(font, "0px", line, "#000", null);
      assert.ok((probe.lineQuadsMisses || 0) > missesBefore, label + " 必须使 lineQuads 失效");
      assert.equal(probe.lineQuadsHits || 0, hitsBefore, label + " 不得误命中");
    };
    expectMiss(() => { line.start = 1; }, "line.start");
    expectMiss(() => { line.end = 3; }, "line.end");
    expectMiss(() => { line.text = "CD"; }, "line.text");
    expectMiss(() => { line.x += 4; }, "line.x");
    expectMiss(() => { line.baseline += 2; }, "line.baseline");
    expectMiss(() => { line.width = 20; }, "line.width");
    expectMiss(() => { line.trueBaseline = 22.5; }, "line.trueBaseline");
    expectMiss(() => { line.baselineIsHalf = false; }, "line.baselineIsHalf");
    expectMiss(() => { line.quantizedBaseline = true; }, "line.quantizedBaseline");
    expectMiss(() => { line.starts[1] = 20; }, "line.starts 元素变异");

    let missesBefore = probe.lineQuadsMisses || 0;
    atlas.lineQuads(font, "0px", line, "#ff0000", null);
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "fill 变化必须失效");
    missesBefore = probe.lineQuadsMisses || 0;
    atlas.lineQuads("400 18px Arial", "0px", line, "#000", null);
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "font 变化必须失效");
    missesBefore = probe.lineQuadsMisses || 0;
    atlas.lineQuads(font, "1px", line, "#000", null);
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "spacing 变化必须失效");
    missesBefore = probe.lineQuadsMisses || 0;
    atlas.lineQuads(font, "0px", line, "#000", { width: 1, color: "#000" });
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "stroke 变化必须失效");
    missesBefore = probe.lineQuadsMisses || 0;
    atlas.lineQuads(font, "0px", line, "#000", null, { numeric: "tabular-nums", features: "", kerning: "", key: "tabular-nums" });
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "variant 变化必须失效");
    missesBefore = probe.lineQuadsMisses || 0;
    globalThis.__typoraV2MetricsRevision = { metricsRev: 2 };
    atlas.lineQuads(font, "0px", line, "#000", null);
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "metricsRev 变化必须失效");

    missesBefore = probe.lineQuadsMisses || 0;
    const resetRun = atlas.lineQuads(font, "0px", line, "#00ff00", null);
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore);
    const resetHits = probe.lineQuadsHits || 0;
    atlas.lineQuads(font, "0px", line, "#00ff00", null);
    assert.equal(probe.lineQuadsHits || 0, resetHits + 1);
    atlas.reset();
    missesBefore = probe.lineQuadsMisses || 0;
    const hitsAfterReset = probe.lineQuadsHits || 0;
    const afterReset = atlas.lineQuads(font, "0px", line, "#00ff00", null);
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "atlas.reset 必须清空 lineQuads 缓存");
    assert.equal(probe.lineQuadsHits || 0, hitsAfterReset);
    const afterResetHit = atlas.lineQuads(font, "0px", line, "#00ff00", null);
    assert.equal(probe.lineQuadsHits || 0, hitsAfterReset + 1);
    assert.deepEqual(afterResetHit, afterReset);

    globalThis.__typoraDisableGlyphPlanCache = true;
    const bypass0 = probe.lineQuadsBypass || 0;
    const hitsOff = probe.lineQuadsHits || 0;
    const offA = atlas.lineQuads(font, "0px", line, "#000", null);
    const offB = atlas.lineQuads(font, "0px", line, "#000", null);
    assert.equal(probe.lineQuadsHits || 0, hitsOff, "开关关闭不得命中 lineQuads 缓存");
    assert.ok((probe.lineQuadsBypass || 0) >= bypass0 + 2, "开关关闭必须记录 bypass");
    assert.deepEqual(offA, offB);
    delete globalThis.__typoraDisableGlyphPlanCache;

    globalThis.__typoraGlyphSDF = { mode: "all" };
    missesBefore = probe.lineQuadsMisses || 0;
    const sdfRun = atlas.lineQuads(font, "0px", line, "#000", null, undefined, { sdf: true });
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "SDF lineQuads 首次必须 miss");
    assert.ok(sdfRun.quads.some((quad) => quad.sdf === true));
    const sdfHits0 = probe.lineQuadsHits || 0;
    atlas.lineQuads(font, "0px", line, "#000", null, undefined, { sdf: true });
    assert.equal(probe.lineQuadsHits || 0, sdfHits0 + 1, "SDF lineQuads 同键必须命中");
    missesBefore = probe.lineQuadsMisses || 0;
    globalThis.__typoraGlyphSDF = { mode: "all", bias: 0.3 };
    atlas.lineQuads(font, "0px", line, "#000", null, undefined, { sdf: true });
    assert.ok((probe.lineQuadsMisses || 0) > missesBefore, "SDF 配置变化必须使 lineQuads 失效");
  });
});
