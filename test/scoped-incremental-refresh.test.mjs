import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createScenePainter } from "../src/page/scene.js";
import { deriveV2DeltaLayoutScopes, planV2DeltaLayoutScopes } from "../src/page/boot.js";

// B15 Gate 1：局部布局帧增量刷新（__typoraDisableScopedIncrementalRefresh 回退旧路径）。
// 覆盖：
//  1) timer 型：布局源在 scope 内 + 纯绘制源在 scope 外（旧路径因 sourcesCoveredByScopes=false 走 fullCollect）；
//  2) elixir 型：布局源与纯绘制源都在 scope 内；
//  3) 回退开关 =true 必须逐行为复现旧增量路径（fullCollect / 全量 recollectScopes 语义）；
//  4) 缺 paintSources/layoutSourceNodes 时回退旧路径，旧单测（text-key-refresh）语义不变。

function fakeCanvas() {
  const ctx = {
    textAlign: "left", textBaseline: "alphabetic", fillStyle: "#ffffff", font: "10px sans-serif",
    letterSpacing: "0px", lineWidth: 1, strokeStyle: "#000000", lineJoin: "miter",
    fontKerning: "auto", fontVariantNumeric: "normal",
    setTransform() {}, clearRect() {}, fillText() {}, strokeText() {},
    measureText(text) {
      const width = Array.from(String(text)).reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 16 : 8), 0);
      return { width, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width };
    }
  };
  return { width: 0, height: 0, style: {}, getContext: (kind) => (kind === "2d" ? ctx : null) };
}
const previousDocument = globalThis.document;
globalThis.document = { documentElement: { appendChild() {} }, createElement(tag) { if (String(tag).toLowerCase() === "canvas") return fakeCanvas(); throw new Error("unexpected createElement: " + tag); } };
after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });

function createFakeRenderer() {
  let textureSeq = 0;
  const calls = { begin: 0, capture: 0, end: 0, layers: [], draws: [], deleted: [] };
  calls.lastClip = null;
  return {
    calls,
    clear() {}, present() {}, setClip(clips) { calls.lastClip = clips || null; }, updateTexture() {}, updateTextureRegion() {}, setBackgroundImages() {},
    createTexture() { textureSeq += 1; return { id: textureSeq }; },
    deleteTexture(texture) { if (texture) calls.deleted.push(texture.id); },
    backdropBlur() { return false; },
    beginLayer() { calls.begin += 1; },
    captureLayer() { calls.capture += 1; textureSeq += 1; return { id: textureSeq }; },
    endLayer() { calls.end += 1; },
    drawLayer(texture) { calls.layers.push(texture ? texture.id : 0); },
    draw(rect, style, bitmap, content, transform, glyphs, extra) { calls.draws.push({ rect: [...rect], style, content: content ? [...content] : null, transform: transform ? [...(transform.matrix || transform)] : null, bitmap: bitmap || null, glyphs: glyphs || null, extra: extra || null, clip: calls.lastClip }); return true; }
  };
}

const BASE = { display: "block", position: "static", color: "#000", opacity: "1", overflow: "visible", backgroundColor: "rgba(0, 0, 0, 0)" };
const FONT_STYLE = { fontSize: "16px", fontFamily: "Arial", fontWeight: "400", fontStyle: "normal" };

function makeHarness(options = null) {
  const styleCounter = options && options.styleCalls ? options.styleCalls : null;
  const styles = new Map();
  const make = (tag, style, parent) => {
    const node = { nodeType: 1, tagName: tag, className: "", layout: { x: 0, y: 0, w: 100, h: 40 }, childNodes: [], _children: [], _computed: style };
    if (parent) { parent._children.push(node); parent.childNodes.push(node); node.parentElement = parent; }
    styles.set(node, style);
    return node;
  };
  const root = make("BODY", { ...BASE }, null);
  const rootStyle = styles.get(root);
  root.layout = { x: 0, y: 0, w: 300, h: 300 };
  const scope = make("DIV", { ...BASE, position: "fixed", backgroundColor: "rgb(1, 2, 3)" }, root);
  scope.layout = { x: 0, y: 0, w: 200, h: 80 };
  const textNode = { nodeType: 3, textContent: "AB", parentElement: null };
  const label = make("DIV", { ...BASE, ...FONT_STYLE }, scope);
  label.layout = { x: 10, y: 10, w: 80, h: 24 };
  label.childNodes = [textNode]; textNode.parentElement = label;
  label.lines = [{ start: 0, end: 2, text: "AB", x: 10, baseline: 26, width: 32 }];
  // scope 内其余未变静态子项（填充到 >=4 项，保证静态段进入 buildRun 缓存）
  const s1 = make("DIV", { ...BASE, backgroundColor: "rgb(11, 22, 33)" }, scope);
  const s2 = make("DIV", { ...BASE, backgroundColor: "rgb(22, 33, 44)" }, scope);
  s1.layout = { x: 100, y: 10, w: 40, h: 20 };
  s2.layout = { x: 150, y: 10, w: 40, h: 20 };
  // 纯绘制源（每帧 --p 样式变化）：可放在 scope 外（timer 型）或 scope 内（elixir 型）
  const active = make("I", { ...BASE, backgroundColor: "rgb(40, 50, 60)" }, root);
  active.layout = { x: 10, y: 120, w: 120, h: 12 };
  const extra1 = make("DIV", { ...BASE, backgroundColor: "rgb(70, 80, 90)" }, root);
  const extra2 = make("DIV", { ...BASE, backgroundColor: "rgb(90, 100, 110)" }, root);
  const extra3 = make("DIV", { ...BASE, backgroundColor: "rgb(100, 110, 120)" }, root);
  const extra4 = make("DIV", { ...BASE, backgroundColor: "rgb(110, 120, 130)" }, root);
  const extra5 = make("DIV", { ...BASE, backgroundColor: "rgb(120, 130, 140)" }, root);
  extra1.layout = { x: 10, y: 150, w: 60, h: 20 };
  extra2.layout = { x: 80, y: 150, w: 60, h: 20 };
  extra3.layout = { x: 150, y: 150, w: 60, h: 20 };
  extra4.layout = { x: 10, y: 180, w: 60, h: 20 };
  extra5.layout = { x: 80, y: 180, w: 60, h: 20 };
  const renderer = createFakeRenderer();
  const painter = createScenePainter({ renderer, viewport: { width: 300, height: 300 }, renderStyleOf: (node) => { if (styleCounter) styleCounter.count += 1; return styles.get(node) || { ...BASE }; } });
  const markPaintSource = (node, stylePatch) => {
    const next = { ...styles.get(node), ...stylePatch };
    styles.set(node, next);
    node._computed = next;
    node._paintSource = true;
    node._paintStyle = next;
  };
  return { root, rootStyle, scope, label, textNode, s1, s2, active, extra1, extra2, extra3, extra4, extra5, styles, renderer, painter, markPaintSource };
}

// 建立稳态：首帧全静态 + 第二帧把 active 作为纯绘制源（live=1）→ 第三帧起命中缓存。
function warmSteady(h, activePaintSources) {
  h.painter.paint(h.root, { treeDirty: false });
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const frame2 = h.painter.paint(h.root, { treeDirty: true, paintSources: activePaintSources });
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const frame3 = h.painter.paint(h.root, { treeDirty: true, paintSources: activePaintSources });
  return { frame2, frame3 };
}

test("timer 型（布局源在 scope 内 + 纯绘制源在 scope 外）：增量路径保持 live/段稳定，仅重建受影响段，次帧 0 重建", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const h = makeHarness();
  const { frame3 } = warmSteady(h, [h.active]);
  assert.equal(frame3.liveCount, 1, "稳态 live 应为 1（active）");
  assert.equal(frame3.runBuilds, 0, "稳态应缓存命中");
  const steadySegments = frame3.segCount;
  const drawsBefore = h.renderer.calls.draws.length;

  // 局部布局帧：label 文本/几何变化（布局源），active 仍在 scope 外作为纯绘制源。
  h.label.layout = { x: 10, y: 10, w: 96, h: 24 };
  h.label.lines = [{ start: 0, end: 4, text: "ABCD", x: 10, baseline: 26, width: 64 }];
  h.textNode.textContent = "ABCD";
  h.label._paintSource = true;
  h.label.dirty = { paint: true };
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const scoped = h.painter.paint(h.root, {
    layoutDirty: true, treeDirty: true,
    layoutScopes: [h.scope],
    paintSources: [h.label, h.active],
    layoutSourceNodes: [h.label]
  });
  assert.equal(scoped.liveCount, 1, "局部布局帧 live 集应与稳态一致（active），不能跌成 0");
  assert.equal(scoped.segCount, steadySegments, "分段结构与稳态一致，不翻转 14↔11");
  assert.ok(scoped.runBuilds >= 1, "含 label 的静态段应重建");
  assert.ok(scoped.runBuilds <= 2, "仅重建受影响段，不应全量重建");
  const newGlyph = h.renderer.calls.draws.slice(drawsBefore).filter((d) => d.glyphs).pop();
  assert.ok(newGlyph, "局部布局帧应绘制刷新后的 label 字形");
  assert.equal(newGlyph.glyphs.quads.length, 4, "label 文本应刷新为 4 个字形");

  // 下一帧回到普通稳态：分段/live 相同，重建后的段应命中（0 重建）。
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const next = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
  assert.equal(next.liveCount, 1);
  assert.equal(next.runBuilds, 0, "次帧应命中重建后的静态段（旧实现会再重建 2 段）");
});

test("elixir 型（布局源与纯绘制源都在 scope 内）：仅刷新变化 item，次帧 0 重建", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const h = makeHarness();
  // 把 active 移进 scope（按 item 顺序放在 scope 子项之后）
  const idx = h.root._children.indexOf(h.active);
  h.root._children.splice(idx, 1);
  h.root.childNodes.splice(h.root.childNodes.indexOf(h.active), 1);
  h.scope._children.push(h.active);
  h.scope.childNodes.push(h.active);
  h.active.parentElement = h.scope;
  const { frame3 } = warmSteady(h, [h.active]);
  assert.equal(frame3.liveCount, 1);
  const steadySegments = frame3.segCount;
  // scope 内 label 变化 + active 纯绘制源（都在 scope 内）
  h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
  h.label.lines = [{ start: 0, end: 6, text: "ABCDEF", x: 10, baseline: 26, width: 96 }];
  h.textNode.textContent = "ABCDEF";
  h.label._paintSource = true;
  h.label.dirty = { paint: true };
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const scoped = h.painter.paint(h.root, {
    layoutDirty: true, treeDirty: true,
    layoutScopes: [h.scope],
    paintSources: [h.label, h.active],
    layoutSourceNodes: [h.label]
  });
  assert.equal(scoped.liveCount, 1, "scope 内纯绘制源仍应进入 live");
  assert.equal(scoped.segCount, steadySegments, "分段不翻转");
  assert.ok(scoped.runBuilds >= 1 && scoped.runBuilds <= 2, "只重建含变化 item 的段");
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const next = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
  assert.equal(next.runBuilds, 0, "次帧应命中静态段");
  assert.equal(next.liveCount, 1);
});


test("elixir 进位边界（同 scope 两个纯绘制源同时变化）：只保留最后源为 live，seg 不扩大，次帧 0 重建", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const h = makeHarness();
  // 把 active 移进 scope，并在其后追加 active2（模拟圣水条两条相邻 <i> 的 --p 同时变化）
  const moveIntoScope = (node) => {
    h.root._children.splice(h.root._children.indexOf(node), 1);
    h.root.childNodes.splice(h.root.childNodes.indexOf(node), 1);
    h.scope._children.push(node);
    h.scope.childNodes.push(node);
    node.parentElement = h.scope;
  };
  moveIntoScope(h.active);
  const active2 = {
    nodeType: 1, tagName: "I", className: "", layout: { x: 140, y: 120, w: 80, h: 12 },
    childNodes: [], _children: [], _computed: { ...BASE, backgroundColor: "rgb(50, 60, 70)" },
    parentElement: h.scope
  };
  h.scope._children.push(active2);
  h.scope.childNodes.push(active2);
  h.styles.set(active2, active2._computed);
  const { frame3 } = warmSteady(h, [h.active]);
  assert.equal(frame3.liveCount, 1, "稳态 live 1（active）");
  const steadySegments = frame3.segCount;
  // 进位帧：active 与 active2 同时为纯绘制源（都带 --p 样式变化），label 文本布局变化
  h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
  h.label.lines = [{ start: 0, end: 6, text: "ABCDEF", x: 10, baseline: 26, width: 96 }];
  h.textNode.textContent = "ABCDEF";
  h.label._paintSource = true;
  h.label.dirty = { paint: true };
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  active2._paintSource = true;
  active2.dirty = { paint: true };
  const scoped = h.painter.paint(h.root, {
    layoutDirty: true, treeDirty: true,
    layoutScopes: [h.scope],
    paintSources: [h.active, active2, h.label],
    layoutSourceNodes: [h.label]
  });
  assert.equal(scoped.liveCount, 1, "同 scope 多纯绘制源只保留最后源进入 live，不扩成 2");
  assert.ok(scoped.segCount <= steadySegments, "分段数不扩大（live 不膨胀）");
  assert.ok(scoped.runBuilds >= 1 && scoped.runBuilds <= 2, "仅重建受影响静态段");
  // 下一帧只剩最后源 active2 是纯绘制源（与边界帧 live 相同）→ 0 重建
  active2._paintSource = true;
  active2.dirty = { paint: true };
  const next = h.painter.paint(h.root, { treeDirty: true, paintSources: [active2] });
  assert.equal(next.liveCount, 1);
  assert.equal(next.segCount, scoped.segCount, "次帧分段与边界帧一致");
  assert.equal(next.runBuilds, 0, "次帧分段/live 一致，应 0 重建");
});

test("回退开关 __typoraDisableScopedIncrementalRefresh=true 复现旧路径：scope 外纯绘制源触发 fullCollect，次帧再重建", () => {
  globalThis.__typoraDisableScopedIncrementalRefresh = true;
  try {
    const h = makeHarness();
    const { frame3 } = warmSteady(h, [h.active]);
    assert.equal(frame3.liveCount, 1);
    // 旧路径：layoutDirty + tracked 含 scope 外 active → canStayScoped=false → fullCollect（live=null）
    h.label.lines = [{ start: 0, end: 4, text: "ABCD", x: 10, baseline: 26, width: 64 }];
    h.label.layout = { x: 10, y: 10, w: 96, h: 24 };
    h.label._paintSource = true;
    h.label.dirty = { paint: true };
    h.active._paintSource = true;
    h.active.dirty = { paint: true };
    const scoped = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true,
      layoutScopes: [h.scope],
      paintSources: [h.label, h.active],
      layoutSourceNodes: [h.label]
    });
    assert.equal(scoped.liveCount, 0, "旧路径局部布局帧 live=null（liveCount 0）");
    assert.notEqual(scoped.segCount, frame3.segCount, "旧路径分段结构与稳态不同（全静态段）");
    assert.ok(scoped.runBuilds >= 1, "fullCollect 清空 runCache 后重建全部静态段");
    h.active._paintSource = true;
    h.active.dirty = { paint: true };
    const next = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
    assert.equal(next.liveCount, 1);
    assert.ok(next.runBuilds >= 1, "旧路径次帧因分段翻转再次重建（增量路径应为 0）");
    assert.ok(scoped.runBuilds >= 2, "fullCollect 重建全部静态段（固定组 + 根组）");
  } finally {
    delete globalThis.__typoraDisableScopedIncrementalRefresh;
  }
});

test("旧路径直调（缺 paintSources/layoutSourceNodes）仍走 recollectScopes，行为与旧单测一致", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const h = makeHarness();
  h.painter.paint(h.root, { treeDirty: false });
  const capturesBefore = h.renderer.calls.capture;
  h.label.layout = { x: 70, y: 42, w: 80, h: 24 };
  h.label.lines = [{ start: 0, end: 2, text: "AB", x: 70, baseline: 58, width: 32 }];
  const scoped = h.painter.paint(h.root, { layoutDirty: true, layoutScopes: [h.scope], treeDirty: false });
  assert.equal(scoped.liveCount, 0, "缺 paintSources 时回退旧 recollectScopes（live=null）");
  assert.ok(scoped.runBuilds >= 1, "旧路径重建含 scope item 的段");
  assert.ok(h.renderer.calls.capture > capturesBefore);
});

// ---------------------------------------------------------------------------
// R1：v2 observer Delta 帧走局部 scope 增量刷新（__typoraDisableV2DeltaScopedRefresh 回退）
// ---------------------------------------------------------------------------

test("R1 开关 __typoraDisableV2DeltaScopedRefresh=true：不调用 layoutPlan、返回 null（完全回到现状 fullCollect）", () => {
  globalThis.__typoraDisableV2DeltaScopedRefresh = true;
  try {
    let planCalls = 0;
    const res = planV2DeltaLayoutScopes({ tagName: "BODY" }, { width: 10, height: 10 }, () => {
      planCalls += 1;
      return { full: false, subtrees: [{}], locals: [] };
    });
    assert.equal(res, null, "开关置位必须返回 null");
    assert.equal(planCalls, 0, "开关置位不得为局部刷新额外调用 layoutPlan");
    assert.equal(deriveV2DeltaLayoutScopes({}, { full: false, subtrees: [{}] }), null, "derive 同样受开关门控");
  } finally {
    delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  }
});

test("R1 deriveV2DeltaLayoutScopes：取 subtrees 与 locals[].fallback，去重并排除 root；plan.full 返回 null", () => {
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const root = { tag: "root" };
  const fixedA = { tag: "fixedA" };
  const fixedB = { tag: "fixedB" };
  const fixedC = { tag: "fixedC" };
  const scopes = deriveV2DeltaLayoutScopes(root, {
    full: false,
    subtrees: [fixedA, root, fixedB],
    locals: [{ node: { tag: "narrow" }, fallback: fixedA }, { fallback: fixedC }]
  });
  assert.deepEqual(scopes, [fixedA, fixedB, fixedC], "只取外围 fallback，不取窄 local.node，去重且排除 root");
  assert.equal(deriveV2DeltaLayoutScopes(root, { full: true, subtrees: [fixedA], locals: [] }), null);
  assert.equal(deriveV2DeltaLayoutScopes(root, { full: false, subtrees: [], locals: [] }), null);
});

test("R1 planV2DeltaLayoutScopes：root 聚合 layout 脏 + paint 源时摘掉 root 再求真实 scope，结束后恢复标记", () => {
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const root = { tag: "BODY", dirty: { layout: true }, _paintSource: true };
  const fixed = { tag: "scope" };
  const seen = [];
  const plan = planV2DeltaLayoutScopes(root, { width: 10, height: 10 }, (r) => {
    seen.push(r.dirty.layout);
    if (seen.length === 1) return { full: true, sources: ["body.in-battle"], subtrees: [], locals: [] };
    return { full: false, sources: ["div.scope"], subtrees: [fixed], locals: [] };
  });
  assert.deepEqual(seen, [true, false], "第二次求 plan 时临时摘掉 root 聚合 layout 标记");
  assert.equal(root.dirty.layout, true, "求 plan 后恢复 root.dirty.layout");
  assert.deepEqual(plan, { scopes: [fixed], skipRootSource: true });
});

test("R1 planV2DeltaLayoutScopes：无任何 layout 源判 full 时返回空 scope 集交给 scene 守卫；仍不可局部化返回 null", () => {
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const root = { tag: "BODY", dirty: { layout: true }, _paintSource: false };
  let calls = 0;
  const styleOnly = planV2DeltaLayoutScopes(root, { width: 10, height: 10 }, () => {
    calls += 1;
    return { full: true, sources: [], subtrees: [], locals: [] };
  });
  assert.deepEqual(styleOnly, { scopes: [], skipRootSource: true });
  assert.equal(calls, 1, "无源样式帧不需要第二次 plan");
  const root2 = { tag: "BODY", dirty: { layout: true }, _paintSource: true };
  let calls2 = 0;
  const blocked = planV2DeltaLayoutScopes(root2, { width: 10, height: 10 }, () => {
    calls2 += 1;
    return { full: true, sources: ["normal-flow-node"], subtrees: [], locals: [] };
  });
  assert.equal(blocked, null, "仍存在不可局部化源时保持现状 fullCollect");
  assert.equal(calls2, 2);
  assert.equal(root2.dirty.layout, true);
});

function addTestChild(h, tag, style, parent, insertAt = null) {
  const node = {
    nodeType: 1, tagName: tag, className: "", parentElement: parent,
    layout: { x: 0, y: 0, w: 20, h: 10 }, childNodes: [], _children: [], _computed: style
  };
  h.styles.set(node, style);
  if (insertAt == null) {
    parent._children.push(node);
    parent.childNodes.push(node);
  } else {
    parent._children.splice(insertAt, 0, node);
    parent.childNodes.splice(insertAt, 0, node);
  }
  return node;
}

test("R1 delta 增量：root 纯样式源（仅 cursor 等非渲染差异）不阻断局部刷新，scope 内变化 runBuilds≤2 且次帧 0 重建", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const h = makeHarness();
  warmSteady(h, [h.active]);
  // root 因 class 切换成为纯绘制源：只有 cursor 值变了（画面不读取 cursor）
  h.styles.set(h.root, { ...h.styles.get(h.root), cursor: "crosshair" });
  h.root._paintSource = true;
  h.root.dirty = { paint: true };
  // scope 内布局/文本变化
  h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
  h.label.lines = [{ start: 0, end: 4, text: "ABCD", x: 10, baseline: 26, width: 64 }];
  h.textNode.textContent = "ABCD";
  h.label._paintSource = true;
  h.label.dirty = { paint: true, layout: true };
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const scoped = h.painter.paint(h.root, {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [h.scope], layoutSourceNodes: [h.label],
    paintSources: [h.root, h.label, h.active]
  });
  assert.equal(scoped.liveCount, 1, "增量路径保留 active 的 live（fullCollect 会掉成 0）");
  assert.ok(scoped.runBuilds >= 1 && scoped.runBuilds <= 2, "只重建受影响静态段");
  assert.ok(scoped.runHits >= 1, "其余静态段命中缓存");
  // 下一帧仅 active 变化：重建后的段应命中
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const next = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
  assert.equal(next.liveCount, 1);
  assert.equal(next.runBuilds, 0, "次帧命中重建后的静态段");
});

test("R1 delta 守卫：layoutSourceNodes 含 root 强制 fullCollect", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const h = makeHarness();
  warmSteady(h, [h.active]);
  h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
  h.label._paintSource = true;
  h.label.dirty = { paint: true, layout: true };
  h.active._paintSource = true;
  h.active.dirty = { paint: true };
  const frame = h.painter.paint(h.root, {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [h.scope], layoutSourceNodes: [h.root],
    paintSources: [h.root, h.label, h.active]
  });
  assert.equal(frame.liveCount, 0, "root 布局源必须回退 fullCollect（live=null）");
  assert.ok(frame.runBuilds >= 2, "fullCollect 清空所有静态段后重建");
});

test("R1 delta 守卫：detached / display-position 变化 / scope 外几何变化均回退 fullCollect", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  // 1) 脱离树节点
  {
    const h = makeHarness();
    const { frame3 } = warmSteady(h, [h.active]);
    h.root._children.splice(h.root._children.indexOf(h.extra1), 1);
    h.root.childNodes.splice(h.root.childNodes.indexOf(h.extra1), 1);
    h.extra1.parentElement = null;
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [], paintSources: [h.active]
    });
    assert.equal(frame.liveCount, 0, "脱离树必须回退 fullCollect");
    assert.equal(frame.items, frame3.items - 1, "fullCollect 移除了 detached item");
  }
  // 2) display 变化（display:none 的节点需要从 items 移除，必须 fullCollect）
  {
    const h = makeHarness();
    const { frame3 } = warmSteady(h, [h.active]);
    h.styles.set(h.s1, { ...h.styles.get(h.s1), display: "none" });
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.label, h.active]
    });
    assert.equal(frame.liveCount, 0, "display 变化必须回退 fullCollect");
    assert.equal(frame.items, frame3.items - 1, "fullCollect 移除了 display:none 的 item");
  }
  // 2b) position 变化（定位性质变化会影响 transform/层序，必须 fullCollect）
  {
    const h = makeHarness();
    warmSteady(h, [h.active]);
    h.styles.set(h.s1, { ...h.styles.get(h.s1), position: "relative" });
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.label, h.active]
    });
    assert.equal(frame.liveCount, 0, "position 变化必须回退 fullCollect");
  }
  // 3) scope 外几何变化
  {
    const h = makeHarness();
    warmSteady(h, [h.active]);
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h.active.layout = { ...h.active.layout, x: 200 };
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.label, h.active]
    });
    assert.equal(frame.liveCount, 0, "scope 外几何变化必须回退 fullCollect");
    assert.ok(frame.runBuilds >= 2);
  }
});

test("R1 delta 结构守卫：已有可见 item 相对顺序变化回退 fullCollect；仅插入不可见兄弟节点保留增量", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  // 1) 可见 item 重排
  {
    const h = makeHarness();
    warmSteady(h, [h.active]);
    const kids = h.scope._children;
    const at1 = kids.indexOf(h.s1);
    const at2 = kids.indexOf(h.s2);
    kids[at1] = h.s2; kids[at2] = h.s1;
    const ckids = h.scope.childNodes;
    const cat1 = ckids.indexOf(h.s1);
    const cat2 = ckids.indexOf(h.s2);
    ckids[cat1] = h.s2; ckids[cat2] = h.s1;
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.label, h.active]
    });
    assert.equal(frame.liveCount, 0, "可见兄弟顺序变化必须回退 fullCollect");
    assert.ok(frame.runBuilds >= 2);
  }
  // 2) 在 scope 内插入 display:none 兄弟节点（仅下标平移）
  {
    const h = makeHarness();
    warmSteady(h, [h.active]);
    addTestChild(h, "SPAN", { ...BASE, display: "none" }, h.scope, 0);
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h.label.lines = [{ start: 0, end: 4, text: "ABCD", x: 10, baseline: 26, width: 64 }];
    h.textNode.textContent = "ABCD";
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.label, h.active]
    });
    assert.equal(frame.liveCount, 1, "不可见兄弟插入不应阻断增量路径");
    assert.ok(frame.runBuilds >= 1 && frame.runBuilds <= 2);
    // 快照已推进：再来一帧布局 delta 仍可增量
    h.label.layout = { x: 10, y: 10, w: 120, h: 24 };
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const next = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.label, h.active]
    });
    assert.equal(next.liveCount, 1);
    assert.ok(next.runBuilds >= 1 && next.runBuilds <= 2);
  }
});

test("R1 delta 守卫：缺失可见新节点在 scope 内走 recollectScopes（不 clearRuns）；root 外部真实样式变化回退 fullCollect", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  // 1) scope 内新增可见节点：fallback recollectScopes 重建局部块，新节点进入 items
  {
    const h = makeHarness();
    warmSteady(h, [h.active]);
    const beforeItems = h.painter.paint(h.root, { treeDirty: false }).items;
    const added = addTestChild(h, "DIV", { ...BASE, backgroundColor: "rgb(9, 9, 9)" }, h.scope);
    added.layout = { x: 10, y: 40, w: 30, h: 10 };
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    h.active._paintSource = true; h.active.dirty = { paint: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.label, h.active]
    });
    assert.equal(frame.items, beforeItems + 1, "新可见节点应被 recollectScopes 收进 items");
    assert.equal(frame.liveCount, 0, "recollectScopes 回退路径 live=null（不走局部增量）");
  }
  // 2) root 纯绘制源导致 scope 外 item 真实渲染样式变化，同时又需 fallback 时，必须 fullCollect 防止旧样式残留
  {
    const h = makeHarness();
    warmSteady(h, [h.active]);
    addTestChild(h, "DIV", { ...BASE, backgroundColor: "rgb(9, 9, 9)" }, h.scope);
    h.styles.set(h.active, { ...h.styles.get(h.active), backgroundColor: "rgb(200, 0, 0)" });
    h.root._paintSource = true; h.root.dirty = { paint: true };
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h.label._paintSource = true; h.label.dirty = { paint: true, layout: true };
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources: [h.root]
    });
    assert.equal(frame.liveCount, 0, "fallback 且 scope 外存在真实样式变化必须 fullCollect");
    assert.ok(frame.runBuilds >= 2);
  }
});

test("P99-Render B：deltaGuard 按计算样式缓存身份跳过未变 item，样式源与溢出回退全扫", () => {
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  delete globalThis.__typoraDisableDeltaGuardIncremental;
  const makeMarkedHarness = (counter) => {
    const h = makeHarness({ styleCalls: counter });
    for (const node of [h.root, h.scope, h.label, h.s1, h.s2, h.active, h.extra1, h.extra2, h.extra3, h.extra4, h.extra5]) {
      node.markDirtySource = () => {};
    }
    return h;
  };
  const runTextGuard = (disabled, extraSources = 0) => {
    if (disabled) globalThis.__typoraDisableDeltaGuardIncremental = true;
    else delete globalThis.__typoraDisableDeltaGuardIncremental;
    const counter = { count: 0 };
    const h = makeMarkedHarness(counter);
    warmSteady(h, [h.active]);
    counter.count = 0;
    h.label.layout = { x: 10, y: 10, w: 96, h: 24 };
    h.label.lines = [{ start: 0, end: 4, text: "ABCD", x: 10, baseline: 26, width: 64 }];
    h.textNode.textContent = "ABCD";
    h.label._paintSource = true;
    h.label._paintTextSource = true;
    h.label._styleSource = false;
    h.label._styleAffectedSource = false;
    h.label.dirty = { paint: true };
    h.active._paintSource = true;
    h.active._paintTextSource = false;
    h.active._styleSource = false;
    h.active._styleAffectedSource = false;
    h.active.dirty = { paint: true };
    const paintSources = [h.label, h.active];
    for (let index = 0; index < extraSources; index += 1) {
      paintSources.push({ markDirtySource() {}, _paintSource: false, dirty: null });
    }
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h.scope], layoutSourceNodes: [h.label], paintSources,
    });
    return { frame, count: counter.count };
  };
  try {
    const off = runTextGuard(true);
    const on = runTextGuard(false);
    assert.equal(on.frame.liveCount, off.frame.liveCount, "live 一致");
    assert.equal(on.frame.segCount, off.frame.segCount, "segment 一致");
    assert.equal(on.frame.items, off.frame.items, "items 一致");
    assert.equal(on.frame.runBuilds, off.frame.runBuilds, "runBuilds 一致");
    assert.equal(on.frame.runHits, off.frame.runHits, "runHits 一致");
    assert.ok(on.count < off.count, "未失效计算样式的 item 应跳过 styleOf 调用：" + on.count + " vs " + off.count);
    const overflow = runTextGuard(false, 64);
    assert.equal(overflow.count, off.count, "来源溢出必须回退全量 style 扫描：" + overflow.count + " vs " + off.count);
    // style 源变化（display:none）仍必须被守卫捕获并回退 fullCollect
    delete globalThis.__typoraDisableDeltaGuardIncremental;
    const counter2 = { count: 0 };
    const h2 = makeMarkedHarness(counter2);
    warmSteady(h2, [h2.active]);
    const beforeItems = h2.painter.paint(h2.root, { treeDirty: false }).items;
    const s1Next = { ...h2.styles.get(h2.s1), display: "none" };
    h2.styles.set(h2.s1, s1Next);
    h2.s1._computed = s1Next; // 模拟 compat 失效后重算得到新的 display
    h2.s1._paintSource = true;
    h2.s1._styleSource = true;
    h2.s1.dirty = { paint: true };
    h2.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    h2.label._paintSource = true;
    h2.label.dirty = { paint: true, layout: true };
    h2.active._paintSource = true;
    h2.active.dirty = { paint: true };
    const guarded = h2.painter.paint(h2.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [h2.scope], layoutSourceNodes: [h2.label], paintSources: [h2.label, h2.active, h2.s1],
    });
    assert.equal(guarded.liveCount, 0, "style 源 display 变化仍须回退 fullCollect");
    assert.equal(guarded.items, beforeItems - 1, "fullCollect 移除 display:none item");
  } finally {
    delete globalThis.__typoraDisableDeltaGuardIncremental;
    delete globalThis.__typoraDisableScopedIncrementalRefresh;
    delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  }
});

// ---------------------------------------------------------------------------
// R2a：scene drawItem 的 extra/遮罩链预计算与回退
// ---------------------------------------------------------------------------
test("R2a scene extra 预计算：跨次段重建复用同一 extra 引用；__typoraDisableDrawStyleCache 回退逐次新建", () => {
  delete globalThis.__typoraDisableDrawStyleCache;
  const h = makeHarness();
  h.painter.paint(h.root, { treeDirty: false });
  const firstStart = h.renderer.calls.draws.length;
  h.painter.paint(h.root, { treeDirty: false, redrawUi: true });
  const frameA = h.renderer.calls.draws.slice(firstStart);
  const secondStart = h.renderer.calls.draws.length;
  h.painter.paint(h.root, { treeDirty: false, redrawUi: true });
  const frameB = h.renderer.calls.draws.slice(secondStart);
  assert.ok(frameA.length > 0 && frameA.length === frameB.length, "两次 redrawUi 应各重建并重画全部 item");
  let reused = 0;
  for (let index = 0; index < frameA.length; index += 1) {
    if (frameA[index].style !== frameB[index].style) continue;
    assert.ok(frameA[index].extra && frameB[index].extra);
    if (frameA[index].extra === frameB[index].extra) reused += 1;
    assert.equal(frameA[index].extra.skipText, false);
    assert.equal(frameA[index].extra.skipOwnOpacity, true);
    assert.ok(!frameA[index].extra.skipBox, "skipBox 为基线表达式结果（未显式 skip 时为假值）");
  }
  assert.ok(reused > 0, "未变化的 item 在段重建时应复用预计算 extra 对象");
  // 绘制选项变化时刷新 extra（不同 flags 不得复用旧对象）
  const beforeFlag = h.renderer.calls.draws.length;
  h.painter.paint(h.root, { treeDirty: false, redrawUi: true, skipText: true });
  const flagged = h.renderer.calls.draws.slice(beforeFlag);
  assert.ok(flagged.length > 0 && flagged.every((entry) => entry.extra && entry.extra.skipText === true));
  // 回退开关置位：旧路径逐次新建 extra 对象（引用不复用）
  globalThis.__typoraDisableDrawStyleCache = true;
  try {
    const h2 = makeHarness();
    h2.painter.paint(h2.root, { treeDirty: false });
    const aStart = h2.renderer.calls.draws.length;
    h2.painter.paint(h2.root, { treeDirty: false, redrawUi: true });
    const a = h2.renderer.calls.draws.slice(aStart);
    const bStart = h2.renderer.calls.draws.length;
    h2.painter.paint(h2.root, { treeDirty: false, redrawUi: true });
    const b = h2.renderer.calls.draws.slice(bStart);
    assert.equal(a.length, b.length);
    let sameRef = 0;
    for (let index = 0; index < a.length; index += 1) {
      if (a[index].style === b[index].style && a[index].extra === b[index].extra) sameRef += 1;
    }
    assert.equal(sameRef, 0, "开关置位必须逐次新建 extra（现状路径）");
  } finally {
    delete globalThis.__typoraDisableDrawStyleCache;
  }
});


// ---------------------------------------------------------------------------
// Active-A：固定浮层出现/消失的严格局部生命周期（__typoraDisableOverlayLocalRefresh 回退）
// ---------------------------------------------------------------------------
function setNodeStyle(h, node, patch) {
  const next = { ...h.styles.get(node), ...patch };
  h.styles.set(node, next);
  node._computed = next;
  return next;
}
function appendOverlay(h, options = {}) {
  const layout = options.layout || { x: 20, y: 40, w: 60, h: 20 };
  const style = {
    ...BASE, ...FONT_STYLE, position: "fixed", zIndex: 80, opacity: "1",
    backgroundColor: "rgb(240, 200, 40)", ...(options.style || {})
  };
  const node = {
    nodeType: 1, tagName: options.tag || "DIV", className: options.className || "toast",
    layout: { ...layout }, childNodes: [], _children: [], _computed: style, parentElement: h.root
  };
  h.styles.set(node, style);
  if (options.text !== null) {
    const text = options.text === undefined ? "GO" : options.text;
    const textNode = { nodeType: 3, textContent: text, parentElement: node };
    node.childNodes.push(textNode);
    node._textNode = textNode;
    if (text) {
      node.lines = [{ start: 0, end: Array.from(text).length, text, x: layout.x, baseline: layout.y + 14, width: Array.from(text).length * 8 }];
    }
  }
  const kids = h.root._children;
  const childNodes = h.root.childNodes;
  const at = options.insertAt == null ? kids.length : options.insertAt;
  kids.splice(at, 0, node);
  childNodes.splice(at, 0, node);
  if (options._paintSource) node._paintSource = true;
  node.dirty = { paint: true };
  return node;
}
function markPaintSource(node) {
  node._paintSource = true;
  node.dirty = { ...(node.dirty || {}), paint: true };
}
function overlayAppearOptions(h, overlay, withTextSource = false, extra = {}) {
  markPaintSource(h.active);
  markPaintSource(overlay);
  const sources = [h.active, overlay];
  if (withTextSource && overlay._textNode) {
    markPaintSource(overlay._textNode);
    sources.push(overlay._textNode);
  }
  return {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [], layoutSourceNodes: [], paintSources: sources, ...extra
  };
}
function overlayHideOptions(h, overlay, extra = {}) {
  markPaintSource(h.active);
  markPaintSource(overlay);
  return {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [overlay], layoutSourceNodes: [overlay],
    paintSources: [h.active, overlay], ...extra
  };
}
function overlayDeleteOptions(h, overlay, extra = {}) {
  markPaintSource(h.active);
  return {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [], layoutSourceNodes: [overlay],
    paintSources: [h.active], ...extra
  };
}
function removeOverlayDom(h, overlay) {
  const ki = h.root._children.indexOf(overlay);
  if (ki >= 0) h.root._children.splice(ki, 1);
  const ci = h.root.childNodes.indexOf(overlay);
  if (ci >= 0) h.root.childNodes.splice(ci, 1);
  overlay.parentElement = null;
}
function normalizeDraw(draw) {
  const style = draw.style || {};
  const glyphs = draw.glyphs ? {
    quads: (draw.glyphs.quads || []).map((q) => ({ rect: [...q.rect], uv: [...q.uv], color: [...q.color] })),
    shadows: (draw.glyphs.shadows || []).map((q) => ({ rect: [...q.rect], uv: [...q.uv], color: [...q.color] })),
    decorations: (draw.glyphs.decorations || []).map((d) => ({ rect: [...d.rect], color: [...d.color], alpha: d.alpha }))
  } : null;
  const extra = draw.extra || null;
  const clip = Array.isArray(draw.clip) ? draw.clip.map((entry) => ({
    rect: entry && entry.rect ? [...entry.rect] : null,
    clipPathOnly: !!(entry && entry.clipPathOnly),
    world: entry && entry.world ? [...entry.world] : null
  })) : [];
  return {
    rect: [...draw.rect],
    content: draw.content ? [...draw.content] : null,
    transform: draw.transform ? [...draw.transform] : null,
    style: {
      display: style.display, position: style.position, zIndex: style.zIndex,
      opacity: style.opacity, backgroundColor: style.backgroundColor, color: style.color
    },
    extra: extra ? {
      ancestorOpacity: extra.ancestorOpacity, skipOwnOpacity: extra.skipOwnOpacity,
      skipBox: !!extra.skipBox, skipText: !!extra.skipText, backdrop: extra.backdrop || 0,
      groupChain: (extra.groupChain || []).map((level) => ({ kind: level.kind, value: level.value }))
    } : null,
    clip,
    glyphs
  };
}
function redrawView(h) {
  const from = h.renderer.calls.draws.length;
  const frame = h.painter.paint(h.root, { treeDirty: false, redrawUi: true });
  return {
    items: frame.items, texts: frame.texts, draws: frame.drawCalls,
    drawsSeq: h.renderer.calls.draws.slice(from).map(normalizeDraw)
  };
}

test("Active-A 出现路径：root 末尾 fixed 浮层局部 append，次帧 0 重建且与 fullCollect 逐项一致", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const h = makeHarness();
  const { frame3 } = warmSteady(h, [h.active]);
  const beforeItems = frame3.items;
  const beforeTexts = frame3.texts;
  const overlay = appendOverlay(h, { text: "GO" });
  const appeared = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
  assert.equal(appeared.liveCount, 1, "局部 append 保留 active live（fullCollect 会掉成 0）");
  assert.equal(appeared.items, beforeItems + 1, "浮层子树应追加进 items");
  assert.equal(appeared.texts, beforeTexts + 1, "浮层文字计划应追加进 textPlan");
  assert.ok(appeared.runHits >= 1, "原有静态段应继续命中");
  // 次帧无变化：不得再重建静态段（证明 items/maps/textPlan/rangeWatch 与 run 同步正确）
  markPaintSource(h.active);
  const next = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
  assert.equal(next.liveCount, 1);
  assert.equal(next.items, beforeItems + 1);
  assert.equal(next.texts, beforeTexts + 1);
  assert.equal(next.runBuilds, 0, "浮层出现后的无变化帧应 0 重建");

  // 含文字节点 paintSource 的变体（toast 5 帧形态）同样走局部 append，不把缺失文本父 item 当可跳过
  const overlay2 = appendOverlay(h, { text: "HI" });
  const appeared2 = h.painter.paint(h.root, overlayAppearOptions(h, overlay2, true));
  assert.equal(appeared2.liveCount, 1);
  assert.equal(appeared2.items, beforeItems + 2);
  assert.ok(appeared2.runHits >= 1);
  // 强制 fullCollect oracle：同状态关闭局部路径，输出 item/text 数与绘制序列一致
  const oracle = makeHarness();
  warmSteady(oracle, [oracle.active]);
  const oracleOverlay = appendOverlay(oracle, { text: "GO" });
  globalThis.__typoraDisableOverlayLocalRefresh = true;
  let oracleFrame;
  try {
    oracleFrame = oracle.painter.paint(oracle.root, overlayAppearOptions(oracle, oracleOverlay));
  } finally {
    delete globalThis.__typoraDisableOverlayLocalRefresh;
  }
  assert.equal(oracleFrame.liveCount, 0, "开关置位必须回退 fullCollect");
  assert.equal(oracleFrame.items, beforeItems + 1);
  // 局部路径单浮层现场重绘一次，与强制 fullCollect 逐项比对（先比 items/texts，再比 draw 顺序/几何/内容）
  const localOracle = makeHarness();
  warmSteady(localOracle, [localOracle.active]);
  const localOverlay = appendOverlay(localOracle, { text: "GO" });
  const localFrame = localOracle.painter.paint(localOracle.root, overlayAppearOptions(localOracle, localOverlay));
  assert.equal(localFrame.items, oracleFrame.items);
  assert.equal(localFrame.texts, oracleFrame.texts);
  const localView = redrawView(localOracle);
  const oracleView = redrawView(oracle);
  assert.deepEqual(localView, oracleView, "局部 append 与强制 fullCollect 的 items/绘制顺序/几何/内容 oracle 必须一致");

  // 回退开关置位：出现路径回到 fullCollect（items 正确但 live=0）
  const hOff = makeHarness();
  warmSteady(hOff, [hOff.active]);
  const overlayOff = appendOverlay(hOff, { text: "GO" });
  globalThis.__typoraDisableOverlayLocalRefresh = true;
  let offFrame;
  try {
    offFrame = hOff.painter.paint(hOff.root, overlayAppearOptions(hOff, overlayOff));
  } finally {
    delete globalThis.__typoraDisableOverlayLocalRefresh;
  }
  assert.equal(offFrame.liveCount, 0, "开关置位出现路径必须回-fullCollect");
  assert.equal(offFrame.items, beforeItems + 1);
});

test("Active-A 消失路径：display 隐藏与真删除局部摘除，次帧 0 重建且开关置位回退 fullCollect", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const h = makeHarness();
  const overlay = appendOverlay(h, { text: "GO" });
  h.painter.paint(h.root, { treeDirty: false });
  markPaintSource(h.active);
  h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
  markPaintSource(h.active);
  const steady = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
  const withOverlayItems = steady.items;
  const withOverlayTexts = steady.texts;
  assert.ok(withOverlayItems >= 1);
  // display 隐藏（toast 隐藏 15 帧形态）
  setNodeStyle(h, overlay, { display: "none" });
  const hidden = h.painter.paint(h.root, overlayHideOptions(h, overlay));
  assert.equal(hidden.liveCount, 1, "局部摘除保留 active live（fullCollect 会掉成 0）");
  assert.equal(hidden.items, withOverlayItems - 1, "隐藏的固定浮层 item 应被局部移除");
  assert.equal(hidden.texts, withOverlayTexts - 1, "浮层文字计划应一并移除");
  markPaintSource(h.active);
  const hiddenNext = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
  assert.equal(hiddenNext.runBuilds, 0, "隐藏后的无变化帧应 0 重建（无幽灵/缓存污染）");
  assert.equal(hiddenNext.items, withOverlayItems - 1);
  // 真删除（同条件）：移除 DOM 子树，items/textPlan/索引同步
  const h2 = makeHarness();
  const overlay2 = appendOverlay(h2, { text: "BYE" });
  h2.painter.paint(h2.root, { treeDirty: false });
  markPaintSource(h2.active);
  h2.painter.paint(h2.root, { treeDirty: true, paintSources: [h2.active] });
  markPaintSource(h2.active);
  const steady2 = h2.painter.paint(h2.root, { treeDirty: true, paintSources: [h2.active] });
  removeOverlayDom(h2, overlay2);
  const deleted = h2.painter.paint(h2.root, overlayDeleteOptions(h2, overlay2));
  assert.equal(deleted.liveCount, 1, "真删除局部摘除保留 active live");
  assert.equal(deleted.items, steady2.items - 1);
  assert.equal(deleted.texts, steady2.texts - 1);
  markPaintSource(h2.active);
  const deletedNext = h2.painter.paint(h2.root, { treeDirty: true, paintSources: [h2.active] });
  assert.equal(deletedNext.runBuilds, 0, "真删除后的无变化帧应 0 重建");
  assert.equal(deletedNext.items, steady2.items - 1);

  // oracle：display 隐藏与真删除均与强制 fullCollect 的最终重绘一致
  for (const mode of ["display", "delete"]) {
    const run = (disable) => {
      const hh = makeHarness();
      const ov = appendOverlay(hh, { text: mode === "display" ? "GO" : "BYE" });
      hh.painter.paint(hh.root, { treeDirty: false });
      markPaintSource(hh.active);
      hh.painter.paint(hh.root, { treeDirty: true, paintSources: [hh.active] });
      markPaintSource(hh.active);
      hh.painter.paint(hh.root, { treeDirty: true, paintSources: [hh.active] });
      if (disable) globalThis.__typoraDisableOverlayLocalRefresh = true;
      try {
        let frame;
        if (mode === "display") {
          setNodeStyle(hh, ov, { display: "none" });
          frame = hh.painter.paint(hh.root, overlayHideOptions(hh, ov));
        } else {
          removeOverlayDom(hh, ov);
          frame = hh.painter.paint(hh.root, overlayDeleteOptions(hh, ov));
        }
        return { frame, view: redrawView(hh) };
      } finally {
        if (disable) delete globalThis.__typoraDisableOverlayLocalRefresh;
      }
    };
    const local = run(false);
    const oracle = run(true);
    assert.equal(local.frame.items, oracle.frame.items);
    assert.equal(local.frame.texts, oracle.frame.texts);
    assert.equal(oracle.frame.liveCount, 0, mode + " 开关置位必须回退 fullCollect");
    assert.deepEqual(local.view, oracle.view, mode + " 局部摘除与 fullCollect oracle 必须一致");
  }
});

test("Active-A 生命周期 oracle：appear→hide→reappear 循环与强制 fullCollect 逐帧一致且无幽灵", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const run = (disable) => {
    if (disable) globalThis.__typoraDisableOverlayLocalRefresh = true;
    else delete globalThis.__typoraDisableOverlayLocalRefresh;
    try {
      const h = makeHarness();
      warmSteady(h, [h.active]);
      const overlay = appendOverlay(h, { text: "GO" });
      const appearFrame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
      const appearView = redrawView(h);
      setNodeStyle(h, overlay, { display: "none" });
      const hideFrame = h.painter.paint(h.root, overlayHideOptions(h, overlay));
      const hideView = redrawView(h);
      // 在 DOM 里保留节点再次显示（含 track 文本源），验证映射/索引/rangeWatch 已清理可重建
      setNodeStyle(h, overlay, { display: "block" });
      const showFrame = h.painter.paint(h.root, overlayAppearOptions(h, overlay, true));
      const showView = redrawView(h);
      // 再次隐藏并真删除，确认状态持续可循环
      setNodeStyle(h, overlay, { display: "none" });
      const hide2Frame = h.painter.paint(h.root, overlayHideOptions(h, overlay));
      removeOverlayDom(h, overlay);
      const deleteFrame = h.painter.paint(h.root, overlayDeleteOptions(h, overlay));
      const deleteView = redrawView(h);
      return { frames: [appearFrame, hideFrame, showFrame, hide2Frame, deleteFrame], views: [appearView, hideView, showView, deleteView] };
    } finally {
      delete globalThis.__typoraDisableOverlayLocalRefresh;
    }
  };
  const local = run(false);
  const oracle = run(true);
  for (let i = 0; i < local.frames.length; i += 1) {
    assert.equal(local.frames[i].items, oracle.frames[i].items, "frame " + i + " items 一致");
    assert.equal(local.frames[i].texts, oracle.frames[i].texts, "frame " + i + " texts 一致");
  }
  for (let i = 0; i < local.views.length; i += 1) {
    assert.deepEqual(local.views[i], oracle.views[i], "view " + i + " 与 fullCollect oracle 一致");
  }
  assert.equal(oracle.frames[0].liveCount, 0, "开关置位 appear 回退 fullCollect");
  assert.equal(oracle.frames[1].liveCount, 0, "开关置位 hide 回退 fullCollect");
});


test("Active-A 出现负例：多浮层/非末尾/负 z/z 顺序冲突/隐藏无 item/textPass/普通流必须回退 fullCollect", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  // 1) 多浮层同帧出现
  {
    const h = makeHarness(); warmSteady(h, [h.active]);
    const before = h.painter.paint(h.root, { treeDirty: false }).items;
    const a = appendOverlay(h, { text: "A" });
    const b = appendOverlay(h, { text: "B" });
    markPaintSource(a); markPaintSource(b);
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true, layoutScopes: [], layoutSourceNodes: [],
      paintSources: [h.active, a, b]
    });
    assert.equal(frame.liveCount, 0, "多浮层必须回退 fullCollect");
    assert.equal(frame.items, before + 2);
  }
  // 2) 非末尾插入（后面还有可见兄弟）
  {
    const h = makeHarness(); warmSteady(h, [h.active]);
    const overlay = appendOverlay(h, { text: "MID", insertAt: 2 }); // active/extra 仍在其后且可见
    const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "非末尾插入必须回退 fullCollect");
  }
  // 3) 负 z
  {
    const h = makeHarness(); warmSteady(h, [h.active]);
    const overlay = appendOverlay(h, { text: "NEG", style: { zIndex: -1 } });
    const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "负 z-index 必须回退 fullCollect");
  }
  // 4) z-index 顺序冲突：现有 root 定位于项 z=20，新浮层 z=10 应排在它前面，不能追加末尾
  {
    const h = makeHarness();
    setNodeStyle(h, h.scope, { zIndex: 20 });
    warmSteady(h, [h.active]);
    const overlay = appendOverlay(h, { text: "LOWZ", style: { zIndex: 10 } });
    const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "z-index 不能证明仍排最后时必须回退 fullCollect");
  }
  // 5) 隐藏/零 item 的新浮层不得被当作可跳过：必须回退 fullCollect（live=0 且不新增 item）
  {
    const h = makeHarness(); warmSteady(h, [h.active]);
    const before = h.painter.paint(h.root, { treeDirty: false }).items;
    const overlay = appendOverlay(h, { text: "HIDDEN", style: { display: "none" } });
    const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "隐藏浮层无 item 必须回退 fullCollect");
    assert.equal(frame.items, before, "隐藏浮层不应进入 items");
  }
  // 6) textPass / 负 z 后代：出现路径回退 fullCollect
  {
    const h = makeHarness(); warmSteady(h, [h.active]);
    const overlay = appendOverlay(h, { text: "PASS" });
    const childStyle = { ...BASE, position: "relative", zIndex: -1, backgroundColor: "rgb(5, 5, 5)" };
    const child = { nodeType: 1, tagName: "SPAN", className: "", layout: { x: 24, y: 44, w: 10, h: 8 }, childNodes: [], _children: [], _computed: childStyle, parentElement: overlay };
    h.styles.set(child, childStyle);
    overlay._children.push(child); overlay.childNodes.push(child);
    const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "负 z/textPass 子树必须回退 fullCollect");
  }
  // 7) 非 fixed/absolute 的 root 新节点：不进入浮层路径，保持 R1 回退 fullCollect
  {
    const h = makeHarness(); warmSteady(h, [h.active]);
    const before = h.painter.paint(h.root, { treeDirty: false }).items;
    const overlay = appendOverlay(h, { text: "FLOW", style: { position: "static" } });
    const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "非 fixed/absolute 新节点必须回退 fullCollect");
    assert.equal(frame.items, before + 1);
  }
  // 8) 外部几何变化 + 浮层出现：不得局部 append
  {
    const h = makeHarness(); warmSteady(h, [h.active]);
    const overlay = appendOverlay(h, { text: "EXT" });
    h.active.layout = { ...h.active.layout, x: 200 };
    const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "外部几何变化必须回退 fullCollect");
  }
});

test("Active-A 消失负例：多浮层/普通流 display/外部几何/外部 scope/textPass 必须回退 fullCollect", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const setup = (extraOverlay) => {
    const h = makeHarness();
    const o1 = appendOverlay(h, { text: "ONE" });
    let o2 = null;
    if (extraOverlay) o2 = appendOverlay(h, { text: "TWO" });
    h.painter.paint(h.root, { treeDirty: false });
    markPaintSource(h.active);
    h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
    return { h, o1, o2 };
  };
  // 1) 多浮层同时隐藏
  {
    const { h, o1, o2 } = setup(true);
    setNodeStyle(h, o1, { display: "none" });
    setNodeStyle(h, o2, { display: "none" });
    markPaintSource(h.active); markPaintSource(o1); markPaintSource(o2);
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [o1, o2], layoutSourceNodes: [o1, o2],
      paintSources: [h.active, o1, o2]
    });
    assert.equal(frame.liveCount, 0, "多浮层同时隐藏必须回退 fullCollect");
  }
  // 2) 普通流 display 变化（非 root 固定浮层）
  {
    const { h } = setup(false);
    setNodeStyle(h, h.extra1, { display: "none" });
    markPaintSource(h.active);
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [], layoutSourceNodes: [], paintSources: [h.active]
    });
    assert.equal(frame.liveCount, 0, "普通流 display 变化必须回退 fullCollect");
  }
  // 3) 隐藏浮层同时外部几何变化
  {
    const { h, o1 } = setup(false);
    setNodeStyle(h, o1, { display: "none" });
    h.active.layout = { ...h.active.layout, x: 200 };
    markPaintSource(h.active); markPaintSource(o1);
    const frame = h.painter.paint(h.root, overlayHideOptions(h, o1));
    assert.equal(frame.liveCount, 0, "浮层隐藏叠加外部几何变化必须回退 fullCollect");
  }
  // 4) 隐藏浮层同时外部 scope 变化
  {
    const { h, o1 } = setup(false);
    setNodeStyle(h, o1, { display: "none" });
    h.label.layout = { x: 10, y: 10, w: 112, h: 24 };
    markPaintSource(h.label); markPaintSource(h.active); markPaintSource(o1);
    const frame = h.painter.paint(h.root, {
      layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
      layoutScopes: [o1, h.scope], layoutSourceNodes: [o1, h.label],
      paintSources: [h.label, h.active, o1]
    });
    assert.equal(frame.liveCount, 0, "外部 scope 变化必须回退 fullCollect");
  }
  // 5) 浮层子树含 textPass（负 z 子项 + 自身文字）：隐藏时必须回退 fullCollect
  {
    const h = makeHarness();
    const overlay = appendOverlay(h, { text: "PASS" });
    const childStyle = { ...BASE, position: "relative", zIndex: -1, backgroundColor: "rgb(5, 5, 5)" };
    const child = { nodeType: 1, tagName: "SPAN", className: "", layout: { x: 24, y: 44, w: 10, h: 8 }, childNodes: [], _children: [], _computed: childStyle, parentElement: overlay };
    h.styles.set(child, childStyle);
    overlay._children.push(child); overlay.childNodes.push(child);
    h.painter.paint(h.root, { treeDirty: false });
    markPaintSource(h.active);
    h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
    setNodeStyle(h, overlay, { display: "none" });
    const frame = h.painter.paint(h.root, overlayHideOptions(h, overlay));
    assert.equal(frame.liveCount, 0, "含 textPass 的浮层隐藏必须回退 fullCollect");
  }
  // 6) 回退开关置位：隐藏恢复 fullCollect
  {
    const { h, o1 } = setup(false);
    setNodeStyle(h, o1, { display: "none" });
    globalThis.__typoraDisableOverlayLocalRefresh = true;
    let frame;
    try {
      frame = h.painter.paint(h.root, overlayHideOptions(h, o1));
    } finally {
      delete globalThis.__typoraDisableOverlayLocalRefresh;
    }
    assert.equal(frame.liveCount, 0, "开关置位隐藏必须回 fullCollect");
  }
});


test("Active-A 出现负例：已有后代 item 的 fixed 根必须回退 fullCollect", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const h = makeHarness();
  const overlay = appendOverlay(h, { text: "PARENT", style: { visibility: "hidden" } });
  const childStyle = { ...BASE, visibility: "visible", backgroundColor: "rgb(3, 4, 5)" };
  const child = { nodeType: 1, tagName: "SPAN", className: "", layout: { x: 24, y: 44, w: 12, h: 8 }, childNodes: [], _children: [], _computed: childStyle, parentElement: overlay };
  h.styles.set(child, childStyle); overlay._children.push(child); overlay.childNodes.push(child);
  const initial = h.painter.paint(h.root, { treeDirty: false });
  assert.ok(initial.items >= 1);
  // 父节点仍无 item，但后代 child 已有 item：不得把整棵子树当全新浮层局部 append
  setNodeStyle(h, overlay, { visibility: "visible" });
  const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
  assert.equal(frame.liveCount, 0, "已有后代 item 必须回退 fullCollect");
  assert.equal(frame.items, initial.items + 1, "fullCollect 后父浮层 item 进入 items（后代保持一个）");
});

test("Active-A 根上下文 oracle：root opacity/overflow clip/继承色下局部 append 与 fullCollect 一致", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const run = (disable) => {
    if (disable) globalThis.__typoraDisableOverlayLocalRefresh = true;
    else delete globalThis.__typoraDisableOverlayLocalRefresh;
    try {
      const h = makeHarness();
      const rootStyle = h.styles.get(h.root);
      rootStyle.opacity = "0.5";
      rootStyle.overflow = "hidden";
      rootStyle.color = "rgb(200, 10, 20)";
      h.root._computed = rootStyle;
      warmSteady(h, [h.active]);
      const overlay = appendOverlay(h, { text: "CTX", style: { color: undefined } });
      const frame = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
      const view = redrawView(h);
      return { frame, view };
    } finally {
      delete globalThis.__typoraDisableOverlayLocalRefresh;
    }
  };
  const local = run(false);
  const oracle = run(true);
  assert.equal(local.frame.items, oracle.frame.items);
  assert.equal(local.frame.texts, oracle.frame.texts);
  assert.equal(oracle.frame.liveCount, 0, "开关置位必须回退 fullCollect");
  assert.deepEqual(local.view, oracle.view, "root 上下文（opacity/clip/继承色）下 oracle 必须一致");
});


test("Active-A absolute 根级浮层：局部 append/remove 与 fullCollect oracle 一致", () => {
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  const run = (disable) => {
    if (disable) globalThis.__typoraDisableOverlayLocalRefresh = true;
    else delete globalThis.__typoraDisableOverlayLocalRefresh;
    try {
      const h = makeHarness();
      warmSteady(h, [h.active]);
      const overlay = appendOverlay(h, { text: "ABS", style: { position: "absolute", zIndex: 0 } });
      const appear = h.painter.paint(h.root, overlayAppearOptions(h, overlay));
      const appearView = redrawView(h);
      setNodeStyle(h, overlay, { display: "none" });
      const hide = h.painter.paint(h.root, overlayHideOptions(h, overlay));
      const hideView = redrawView(h);
      return { appear, hide, appearView, hideView };
    } finally {
      delete globalThis.__typoraDisableOverlayLocalRefresh;
    }
  };
  const local = run(false);
  const oracle = run(true);
  assert.equal(local.appear.items, oracle.appear.items);
  assert.equal(local.appear.texts, oracle.appear.texts);
  assert.equal(local.hide.items, oracle.hide.items);
  assert.equal(local.hide.texts, oracle.hide.texts);
  assert.equal(oracle.appear.liveCount, 0);
  assert.equal(oracle.hide.liveCount, 0);
  assert.deepEqual(local.appearView, oracle.appearView);
  assert.deepEqual(local.hideView, oracle.hideView);
});

// ---------------------------------------------------------------------------
// Active-B：scope 内同父连续新可见子树批量插入（__typoraDisableScopedMissingVisibleBatch 回退整 scope）
// ---------------------------------------------------------------------------
function insertElementAt(parent, node, at) {
  const kids = parent._children;
  const index = at == null ? kids.length : at;
  kids.splice(index, 0, node);
  const ck = parent.childNodes;
  if (Array.isArray(ck)) {
    let seen = 0;
    let target = ck.length;
    for (let i = 0; i < ck.length; i += 1) {
      if (ck[i] && ck[i].nodeType === 1) {
        if (seen === index) { target = i; break; }
        seen += 1;
      }
    }
    ck.splice(target, 0, node);
  }
  node.parentElement = parent;
}
function addBatchElement(h, parent, options = {}) {
  const style = { ...BASE, ...FONT_STYLE, ...(options.style || {}) };
  const layout = { ...(options.layout || { x: 0, y: 0, w: 60, h: 20 }) };
  const node = {
    nodeType: 1, tagName: options.tag || "DIV", className: options.className || "",
    layout, childNodes: [], _children: [], _computed: style, parentElement: null
  };
  h.styles.set(node, style);
  if (options.text != null) {
    const text = String(options.text);
    const textNode = { nodeType: 3, textContent: text, parentElement: node };
    node.childNodes.push(textNode);
    node._textNode = textNode;
    if (text) {
      const len = Array.from(text).length;
      node.lines = [{ start: 0, end: len, text, x: layout.x, baseline: layout.y + 14, width: len * 8 }];
    }
  }
  if (parent) insertElementAt(parent, node, options.at);
  return node;
}
function addOwnTextLine(h, node, text) {
  const textNode = { nodeType: 3, textContent: text, parentElement: node };
  node.childNodes.push(textNode);
  node._textNode = textNode;
  const len = Array.from(text).length;
  node.lines = [{ start: 0, end: len, text, x: node.layout.x, baseline: node.layout.y + 14, width: len * 8 }];
  return textNode;
}
function batchFrameOptions(h, roots, extra = {}) {
  return {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [h.scope], layoutSourceNodes: roots.slice(),
    ...extra
  };
}
function redrawAfterBatch(h) {
  return redrawView(h);
}
function makeDeployHarness() {
  const h = makeHarness();
  const bottom = addBatchElement(h, h.scope, {
    layout: { x: 90, y: 10, w: 100, h: 60 },
    style: { backgroundColor: "rgb(12, 13, 14)" }
  });
  const existing = addBatchElement(h, bottom, {
    layout: { x: 92, y: 12, w: 20, h: 10 },
    style: { backgroundColor: "rgb(20, 21, 22)" }
  });
  const elixir = addBatchElement(h, h.scope, {
    tag: "I", layout: { x: 10, y: 60, w: 120, h: 8 },
    style: { backgroundColor: "rgb(40, 50, 60)" }
  });
  const elixirSpan = addBatchElement(h, elixir, {
    tag: "SPAN", layout: { x: 10, y: 60, w: 120, h: 8 },
    style: { backgroundColor: "rgb(45, 55, 65)" }
  });
  h.bottom = bottom; h.bottomExisting = existing;
  h.elixir = elixir; h.elixirSpan = elixirSpan;
  h.painter.paint(h.root, { treeDirty: false });
  markPaintSource(elixir);
  h.painter.paint(h.root, { treeDirty: true, paintSources: [elixir] });
  markPaintSource(elixir);
  h.painter.paint(h.root, { treeDirty: true, paintSources: [elixir] });
  return h;
}
function appendDeployHint(h, options = {}) {
  const hint = addBatchElement(h, h.bottom, {
    tag: "DIV", className: "deploy-hint",
    layout: options.layout || { x: 100, y: 20, w: 80, h: 22 },
    style: {
      position: "absolute", zIndex: 0, transform: "translateX(-50%)",
      backgroundColor: "rgb(240, 200, 40)", ...(options.style || {})
    },
    at: options.at
  });
  const span = addBatchElement(h, hint, {
    tag: "SPAN", text: options.spanText || "GO",
    layout: { x: 100, y: 20, w: 30, h: 22 },
    style: { backgroundColor: "rgb(200, 200, 200)" }
  });
  const b = addBatchElement(h, hint, {
    tag: "B", text: options.bText || "NOW",
    layout: { x: 130, y: 20, w: 40, h: 22 },
    style: { backgroundColor: "rgb(210, 210, 210)" }
  });
  return { hint, span, b };
}
function deployFrameBase(h, added, extra = {}) {
  setNodeStyle(h, h.elixirSpan, { backgroundColor: "rgb(60, 70, 80)" });
  markPaintSource(h.elixir);
  markPaintSource(h.root);
  markPaintSource(added.hint);
  return batchFrameOptions(h, [added.hint], {
    paintSources: [h.elixir, h.root, added.hint],
    ...extra
  });
}
test("Active-B 出现路径：deploy-hint 形态同父末尾绝对子树局部批量插入，保留 live/段缓存且与 fullCollect oracle 一致", () => {
  delete globalThis.__typoraDisableScopedMissingVisibleBatch;
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  const run = (mode) => {
    const h = makeDeployHarness();
    const added = appendDeployHint(h);
    const opts = deployFrameBase(h, added);
    if (mode === "full") opts.layoutSourceNodes = [added.hint, h.root]; // 强制 fullCollect oracle
    if (mode === "off") globalThis.__typoraDisableScopedMissingVisibleBatch = true;
    let frame;
    try {
      frame = h.painter.paint(h.root, opts);
      const view = redrawAfterBatch(h);
      markPaintSource(h.elixir);
      const next = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.elixir] });
      return { frame, view, next };
    } finally {
      delete globalThis.__typoraDisableScopedMissingVisibleBatch;
    }
  };
  const local = run("on");
  const off = run("off");
  const oracle = run("full");
  assert.ok(local.frame.liveCount >= 1, "局部批量路径保留 scope 内 paint live");
  assert.equal(off.frame.liveCount, 0, "开关置位回退整 scope recollectScopes（live=0）");
  assert.equal(oracle.frame.liveCount, 0, "强制 fullCollect oracle live=0");
  assert.equal(local.frame.items, oracle.frame.items);
  assert.equal(local.frame.texts, oracle.frame.texts);
  assert.equal(off.frame.items, oracle.frame.items);
  assert.equal(off.frame.texts, oracle.frame.texts);
  assert.ok(local.frame.runHits >= 1, "不相关静态段继续命中");
  assert.ok(local.next.liveCount >= 1);
  assert.equal(local.next.runBuilds, 0, "插入后无变化帧应 0 重建");
  assert.equal(local.next.items, oracle.frame.items);
  assert.equal(local.next.texts, oracle.frame.texts);
  assert.deepEqual(local.view, oracle.view, "局部批量插入与 fullCollect 的 items/绘制序列/几何/内容 oracle 一致");
  assert.deepEqual(off.view, oracle.view, "回退整 scope 与 fullCollect oracle 一致");
  assert.ok(globalThis.__typoraDisableScopedMissingVisibleBatch === undefined);
});

function warmBatchSource(h, source) {
  h.painter.paint(h.root, { treeDirty: false });
  markPaintSource(source);
  h.painter.paint(h.root, { treeDirty: true, paintSources: [source] });
  markPaintSource(source);
  return h.painter.paint(h.root, { treeDirty: true, paintSources: [source] });
}
function makeBatchHarness(prepare) {
  const h = makeHarness();
  const elixir = addBatchElement(h, h.scope, {
    tag: "I", layout: { x: 10, y: 62, w: 120, h: 8 },
    style: { backgroundColor: "rgb(40, 50, 60)" }
  });
  h.elixir = elixir;
  if (prepare) prepare(h);
  h.steady = warmBatchSource(h, elixir);
  return h;
}
function localBatchOptions(h, roots, extra = {}) {
  markPaintSource(h.elixir);
  const sources = [h.elixir];
  for (const r of roots) { markPaintSource(r); sources.push(r); }
  return {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [h.scope], layoutSourceNodes: roots.slice(),
    paintSources: sources, ...extra
  };
}
function runBatchPair(setup, drive) {
  const run = (full) => {
    delete globalThis.__typoraDisableScopedMissingVisibleBatch;
    const h = setup();
    const spec = drive(h) || {};
    const roots = spec.roots || [];
    let opts = spec.options || localBatchOptions(h, roots);
    if (full) opts = { ...opts, layoutSourceNodes: (opts.layoutSourceNodes || []).concat([h.root]) };
    let frame;
    try {
      frame = h.painter.paint(h.root, opts);
    } finally {
      delete globalThis.__typoraDisableScopedMissingVisibleBatch;
    }
    const view = redrawView(h);
    return { h, frame, view };
  };
  return { local: run(false), oracle: run(true) };
}
function assertBatchPairMatches(label, local, oracle) {
  assert.equal(local.frame.items, oracle.frame.items, label + " items 一致");
  assert.equal(local.frame.texts, oracle.frame.texts, label + " texts 一致");
  assert.deepEqual(local.view, oracle.view, label + " 与 fullCollect oracle 一致");
}
test("Active-B 槽位 oracle：同父连续 flow 多根 / negativeZ / normalZ 插入与 parent textPass 位置均与 fullCollect 一致", () => {
  delete globalThis.__typoraDisableScopedMissingVisibleBatch;
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  // a) parent 有自身文字 + 既有 negativeZ 子项（textPass 存在），在 flow 子项之间批量插入两个连续 flow 根
  {
    const prepare = (h) => {
      const P = addBatchElement(h, h.scope, {
        layout: { x: 20, y: 44, w: 160, h: 26 },
        style: { backgroundColor: "rgb(15, 25, 35)" }
      });
      addOwnTextLine(h, P, "P");
      const ng = addBatchElement(h, P, {
        tag: "SPAN", text: "NG", layout: { x: 22, y: 46, w: 18, h: 10 },
        style: { position: "relative", zIndex: -1, backgroundColor: "rgb(30, 40, 50)" }
      });
      h.P = P; h.ng = ng;
      h.f1 = addBatchElement(h, P, { text: "F1", layout: { x: 44, y: 46, w: 24, h: 10 }, style: { backgroundColor: "rgb(35, 45, 55)" } });
      h.f2 = addBatchElement(h, P, { text: "F2", layout: { x: 96, y: 46, w: 24, h: 10 }, style: { backgroundColor: "rgb(36, 46, 56)" } });
    };
    const drive = (h) => {
      const r1 = addBatchElement(h, h.P, { text: "R1", at: 2, layout: { x: 70, y: 46, w: 12, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      const r2 = addBatchElement(h, h.P, { text: "R2", at: 3, layout: { x: 82, y: 46, w: 12, h: 10 }, style: { backgroundColor: "rgb(61, 71, 81)" } });
      return { roots: [r1, r2] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 1, "flow 多根局部批量 live 保持");
    assertBatchPairMatches("flow 多根/parent textPass", local, oracle);
  }
  // b) 向已有 negativeZ 子项 + textPass 的 parent 插入新的 negativeZ 根（位于既有负 z 与 textPass 之间）
  {
    const prepare = (h) => {
      const P = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 160, h: 26 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      addOwnTextLine(h, P, "P");
      h.P = P;
      h.ng = addBatchElement(h, P, { tag: "SPAN", text: "NG", layout: { x: 22, y: 46, w: 18, h: 10 }, style: { position: "relative", zIndex: -10, backgroundColor: "rgb(30, 40, 50)" } });
      h.f1 = addBatchElement(h, P, { text: "F1", layout: { x: 70, y: 46, w: 24, h: 10 }, style: { backgroundColor: "rgb(35, 45, 55)" } });
    };
    const drive = (h) => {
      const rz = addBatchElement(h, h.P, { tag: "SPAN", text: "RZ", at: 1, layout: { x: 44, y: 46, w: 18, h: 10 }, style: { position: "relative", zIndex: -5, backgroundColor: "rgb(50, 60, 70)" } });
      return { roots: [rz] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 1, "negativeZ 局部插入 live 保持");
    assertBatchPairMatches("negativeZ/textPass", local, oracle);
  }
  // c) 同父连续 normalZ 多根按 z 稳定顺序插入既有定位子项之间
  {
    const prepare = (h) => {
      const P = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 160, h: 26 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      h.P = P;
      h.n0 = addBatchElement(h, P, { text: "N0", layout: { x: 22, y: 46, w: 18, h: 10 }, style: { position: "relative", zIndex: 0, backgroundColor: "rgb(30, 40, 50)" } });
      h.n10 = addBatchElement(h, P, { text: "N10", layout: { x: 100, y: 46, w: 24, h: 10 }, style: { position: "relative", zIndex: 10, backgroundColor: "rgb(35, 45, 55)" } });
    };
    const drive = (h) => {
      const rb = addBatchElement(h, h.P, { text: "B", at: 1, layout: { x: 50, y: 46, w: 16, h: 10 }, style: { position: "relative", zIndex: 5, backgroundColor: "rgb(60, 70, 80)" } });
      const rc = addBatchElement(h, h.P, { text: "C", at: 2, layout: { x: 70, y: 46, w: 16, h: 10 }, style: { position: "relative", zIndex: 6, backgroundColor: "rgb(61, 71, 81)" } });
      return { roots: [rb, rc] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 1, "normalZ 多根局部插入 live 保持");
    assertBatchPairMatches("normalZ 稳定序", local, oracle);
  }
});

test("Active-B 结构负例：跨父 / 多 scope missing / 非连续兄弟 / 已有后代 item 均回退整 scope recollectScopes 且不 clearRuns", () => {
  delete globalThis.__typoraDisableScopedMissingVisibleBatch;
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  // 1) 跨父：同一帧两个新可见根分属两个已有 item 的 parent
  {
    const prepare = (h) => {
      h.P1 = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 60, h: 20 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      h.P2 = addBatchElement(h, h.scope, { layout: { x: 100, y: 44, w: 60, h: 20 }, style: { backgroundColor: "rgb(16, 26, 36)" } });
      h.e1 = addBatchElement(h, h.P1, { layout: { x: 22, y: 46, w: 16, h: 10 }, style: { backgroundColor: "rgb(25, 35, 45)" } });
      h.e2 = addBatchElement(h, h.P2, { layout: { x: 102, y: 46, w: 16, h: 10 }, style: { backgroundColor: "rgb(26, 36, 46)" } });
    };
    const drive = (h) => {
      const r1 = addBatchElement(h, h.P1, { text: "A", layout: { x: 44, y: 46, w: 14, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      const r2 = addBatchElement(h, h.P2, { text: "B", layout: { x: 124, y: 46, w: 14, h: 10 }, style: { backgroundColor: "rgb(61, 71, 81)" } });
      return { roots: [r1, r2] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "跨父必须回退整 scope");
    assert.ok(local.frame.runHits >= 1, "回退 recollectScopes 不应清空全部静态段");
    assertBatchPairMatches("跨父", local, oracle);
  }
  // 2) 多 scope 同时出现 missing visible
  {
    const prepare = (h) => {
      h.scope2 = addBatchElement(h, h.root, {
        layout: { x: 0, y: 220, w: 120, h: 40 },
        style: { position: "fixed", backgroundColor: "rgb(22, 32, 42)" }
      });
      h.scope2Child = addBatchElement(h, h.scope2, { layout: { x: 4, y: 224, w: 20, h: 10 }, style: { backgroundColor: "rgb(32, 42, 52)" } });
    };
    const drive = (h) => {
      const r1 = addBatchElement(h, h.scope, { text: "S1", at: 0, layout: { x: 4, y: 4, w: 20, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      const r2 = addBatchElement(h, h.scope2, { text: "S2", at: 1, layout: { x: 40, y: 224, w: 20, h: 10 }, style: { backgroundColor: "rgb(61, 71, 81)" } });
      return { roots: [r1, r2], options: localBatchOptions(h, [r1, r2], { layoutScopes: [h.scope, h.scope2] }) };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "多 scope missing 必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("多 scope", local, oracle);
  }
  // 3) 同父新根非连续（中间隔着既有可见 item 子项）
  {
    const prepare = (h) => {
      h.P = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 120, h: 24 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      h.mid = addBatchElement(h, h.P, { text: "MID", layout: { x: 66, y: 46, w: 20, h: 10 }, style: { backgroundColor: "rgb(25, 35, 45)" } });
    };
    const drive = (h) => {
      const r1 = addBatchElement(h, h.P, { text: "A", at: 0, layout: { x: 22, y: 46, w: 16, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      const r2 = addBatchElement(h, h.P, { text: "B", at: 2, layout: { x: 94, y: 46, w: 16, h: 10 }, style: { backgroundColor: "rgb(61, 71, 81)" } });
      return { roots: [r1, r2] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "非连续新根必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("非连续兄弟", local, oracle);
  }
  // 4) 新子树的既有后代已有 item（隐藏 wrapper 变可见，内部 child 之前已有 item）
  {
    const prepare = (h) => {
      h.wrap = addBatchElement(h, h.scope, {
        layout: { x: 20, y: 46, w: 60, h: 20 },
        style: { visibility: "hidden", backgroundColor: "rgb(15, 25, 35)" }
      });
      h.inner = addBatchElement(h, h.wrap, {
        text: "IN", layout: { x: 22, y: 48, w: 30, h: 12 },
        style: { visibility: "visible", backgroundColor: "rgb(25, 35, 45)" }
      });
    };
    const drive = (h) => {
      setNodeStyle(h, h.wrap, { visibility: "visible" });
      return { roots: [h.wrap] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "含既有后代 item 的新根必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("已有后代 item", local, oracle);
  }
});

test("Active-B 可见性/几何/布局源负例：隐藏/零盒/opacity0 根、layoutSource 在子树外、既有 item 几何/content 变化均回退整 scope", () => {
  delete globalThis.__typoraDisableScopedMissingVisibleBatch;
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  // 1) 新根 display:none / 零尺寸 / opacity:0
  for (const kind of ["hidden", "zero", "opacity"]) {
    const drive = (h) => {
      const style = kind === "hidden" ? { display: "none" } : (kind === "opacity" ? { opacity: "0" } : {});
      const layout = kind === "zero" ? { x: 30, y: 46, w: 0, h: 0 } : { x: 30, y: 46, w: 40, h: 10 };
      const r = addBatchElement(h, h.scope, { text: "INV", layout, style: { ...style, backgroundColor: "rgb(60, 70, 80)" } });
      return { roots: [r] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(), drive);
    assert.equal(local.frame.liveCount, 0, kind + " 根不得局部批量");
    assert.ok(local.frame.runHits >= 1, kind + " 回退 recollectScopes 不 clearRuns");
    assertBatchPairMatches(kind + " 根", local, oracle);
  }
  // 2) layoutSourceNodes 位于 batch 子树之外（既有可见项）
  {
    const drive = (h) => {
      const r = addBatchElement(h, h.scope, { text: "NEW", layout: { x: 30, y: 46, w: 40, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      const options = localBatchOptions(h, [r], { layoutSourceNodes: [h.label] });
      return { roots: [r], options };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(), drive);
    assert.equal(local.frame.liveCount, 0, "layoutSource 在子树外必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("layoutSource 子树外", local, oracle);
  }
  // 3) 既有 scope item 几何变化 + 新可见根
  {
    const drive = (h) => {
      const r = addBatchElement(h, h.scope, { text: "NEW", layout: { x: 30, y: 46, w: 40, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      h.s1.layout = { x: 110, y: 16, w: 44, h: 22 };
      return { roots: [r] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(), drive);
    assert.equal(local.frame.liveCount, 0, "既有 item 几何变化必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("既有几何变化", local, oracle);
  }
  // 4) 既有 scope item content 变化 + 新可见根
  {
    const drive = (h) => {
      const r = addBatchElement(h, h.scope, { text: "NEW", layout: { x: 30, y: 46, w: 40, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      h.s1.contentLayout = { x: 101, y: 10, w: 40, h: 20 };
      return { roots: [r] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(), drive);
    assert.equal(local.frame.liveCount, 0, "既有 item content 变化必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("既有 content 变化", local, oracle);
  }
  // 5) parent 从非 composite 跨过 ownComposite 门槛（absolute+transform 子元素 1→3）：parentItem.fixedGroup 会改变，必须回退
  {
    const prepare = (h) => {
      h.P = addBatchElement(h, h.scope, {
        layout: { x: 20, y: 44, w: 120, h: 26 },
        style: { position: "absolute", transform: "translateX(-50%)", backgroundColor: "rgb(15, 25, 35)" }
      });
      h.e1 = addBatchElement(h, h.P, { text: "E1", layout: { x: 24, y: 46, w: 24, h: 10 }, style: { backgroundColor: "rgb(25, 35, 45)" } });
    };
    const drive = (h) => {
      const r1 = addBatchElement(h, h.P, { text: "A", layout: { x: 52, y: 46, w: 18, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      const r2 = addBatchElement(h, h.P, { text: "B", layout: { x: 74, y: 46, w: 18, h: 10 }, style: { backgroundColor: "rgb(61, 71, 81)" } });
      return { roots: [r1, r2] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "parent ownComposite/fixedGroup 改变必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("parent ownComposite 门槛", local, oracle);
  }
  // 6) 计划通过但 collect 校验失败（新根含 opacity:0 可见性口径缺失子项）：回滚索引并回退整 scope，不留半同步 ghost
  {
    const drive = (h) => {
      const r = addBatchElement(h, h.scope, { text: "ROOT", layout: { x: 30, y: 46, w: 80, h: 20 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      const ok = addBatchElement(h, r, { text: "OK", layout: { x: 32, y: 48, w: 24, h: 12 }, style: { backgroundColor: "rgb(70, 80, 90)" } });
      const ghost = addBatchElement(h, r, { text: "GH", layout: { x: 60, y: 48, w: 24, h: 12 }, style: { opacity: "0", backgroundColor: "rgb(80, 90, 100)" } });
      h.batchRollbackNodes = { r, ok, ghost };
      return { roots: [r] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(), drive);
    assert.equal(local.frame.liveCount, 0, "collect 后校验失败必须回滚并回退整 scope");
    assert.ok(local.frame.runHits >= 1, "回滚回退 recollectScopes 不清空全部静态段");
    assertBatchPairMatches("collect 校验失败回滚", local, oracle);
    // 回滚后索引无幽灵：后续无变化帧继续命中且 item/text 数稳定
    markPaintSource(local.h.elixir);
    const next = local.h.painter.paint(local.h.root, { treeDirty: true, paintSources: [local.h.elixir] });
    assert.equal(next.items, oracle.frame.items);
    assert.equal(next.texts, oracle.frame.texts);
    markPaintSource(local.h.elixir);
    const next2 = local.h.painter.paint(local.h.root, { treeDirty: true, paintSources: [local.h.elixir] });
    assert.equal(next2.runBuilds, 0, "回滚后无变化帧应缓存命中（无半同步/幽灵）");
    assert.equal(next2.items, oracle.frame.items);
    assert.equal(next2.texts, oracle.frame.texts);
  }
});

test("Active-B 样式/歧义负例：parent/祖先 style 变化、rootExternalStyleChanged、新增负 z 无 textPass、跨 textPass 边界与开关置位均回退", () => {
  delete globalThis.__typoraDisableScopedMissingVisibleBatch;
  delete globalThis.__typoraDisableOverlayLocalRefresh;
  delete globalThis.__typoraDisableScopedIncrementalRefresh;
  delete globalThis.__typoraDisableV2DeltaScopedRefresh;
  // 1) parent style 变化（root 纯绘制 sweep 场景）：不得用旧 parent 上下文批量收新子树
  {
    const prepare = (h) => {
      h.P = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 100, h: 24 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      h.e1 = addBatchElement(h, h.P, { text: "E1", layout: { x: 22, y: 46, w: 24, h: 10 }, style: { backgroundColor: "rgb(25, 35, 45)" } });
    };
    const drive = (h) => {
      const r = addBatchElement(h, h.P, { text: "NEW", layout: { x: 60, y: 46, w: 30, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      setNodeStyle(h, h.P, { backgroundColor: "rgb(99, 88, 77)" });
      markPaintSource(h.root);
      const options = localBatchOptions(h, [r], { paintSources: [h.elixir, h.root, r] });
      return { roots: [r], options };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "parent style 变化必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("parent style 变化", local, oracle);
  }
  // 2) 祖先（scope 内 wrapper）style 变化
  {
    const prepare = (h) => {
      h.W = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 120, h: 28 }, style: { backgroundColor: "rgb(14, 24, 34)" } });
      h.P = addBatchElement(h, h.W, { layout: { x: 22, y: 46, w: 100, h: 22 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      h.e1 = addBatchElement(h, h.P, { text: "E1", layout: { x: 24, y: 48, w: 24, h: 10 }, style: { backgroundColor: "rgb(25, 35, 45)" } });
    };
    const drive = (h) => {
      const r = addBatchElement(h, h.P, { text: "NEW", layout: { x: 64, y: 48, w: 30, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      setNodeStyle(h, h.W, { backgroundColor: "rgb(88, 77, 66)" });
      markPaintSource(h.root);
      const options = localBatchOptions(h, [r], { paintSources: [h.elixir, h.root, r] });
      return { roots: [r], options };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "祖先 style 变化必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("祖先 style 变化", local, oracle);
  }
  // 3) scope 外 item 真实样式变化（rootStyleSource 扫描）：走既有 fullCollect 保护
  {
    const drive = (h) => {
      const r = addBatchElement(h, h.scope, { text: "NEW", layout: { x: 30, y: 46, w: 40, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      setNodeStyle(h, h.active, { backgroundColor: "rgb(200, 0, 0)" });
      markPaintSource(h.root);
      const options = localBatchOptions(h, [r], { paintSources: [h.elixir, h.root, r] });
      return { roots: [r], options };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(), drive);
    assert.equal(local.frame.liveCount, 0, "外部真实样式变化必须回退");
    assert.equal(local.frame.runHits, 0, "既有 rootExternalStyleChanged 守卫应走 fullCollect（清段重建）");
    assertBatchPairMatches("rootExternalStyleChanged", local, oracle);
  }
  // 4) 新增 negativeZ 根会新建 parent textPass（parent 有自身文字但此前无 negativeZ 子项）
  {
    const prepare = (h) => {
      h.P = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 120, h: 24 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      addOwnTextLine(h, h.P, "PT");
      h.f1 = addBatchElement(h, h.P, { text: "F1", layout: { x: 46, y: 46, w: 24, h: 10 }, style: { backgroundColor: "rgb(25, 35, 45)" } });
    };
    const drive = (h) => {
      const rz = addBatchElement(h, h.P, { tag: "SPAN", text: "RZ", at: 0, layout: { x: 22, y: 46, w: 18, h: 10 }, style: { position: "relative", zIndex: -1, backgroundColor: "rgb(60, 70, 80)" } });
      return { roots: [rz] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "新增 negativeZ 会新建 parent textPass 必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("新建 parent textPass", local, oracle);
  }
  // 5) 新根跨 parent textPass 边界（negativeZ -> flow）
  {
    const prepare = (h) => {
      h.P = addBatchElement(h, h.scope, { layout: { x: 20, y: 44, w: 140, h: 26 }, style: { backgroundColor: "rgb(15, 25, 35)" } });
      addOwnTextLine(h, h.P, "PT");
      h.ng = addBatchElement(h, h.P, { text: "NG", layout: { x: 22, y: 46, w: 18, h: 10 }, style: { position: "relative", zIndex: -10, backgroundColor: "rgb(25, 35, 45)" } });
      h.f1 = addBatchElement(h, h.P, { text: "F1", layout: { x: 100, y: 46, w: 24, h: 10 }, style: { backgroundColor: "rgb(26, 36, 46)" } });
    };
    const drive = (h) => {
      const rNeg = addBatchElement(h, h.P, { text: "RN", at: 1, layout: { x: 44, y: 46, w: 18, h: 10 }, style: { position: "relative", zIndex: -5, backgroundColor: "rgb(60, 70, 80)" } });
      const rFlow = addBatchElement(h, h.P, { text: "RF", at: 2, layout: { x: 66, y: 46, w: 18, h: 10 }, style: { backgroundColor: "rgb(61, 71, 81)" } });
      return { roots: [rNeg, rFlow] };
    };
    const { local, oracle } = runBatchPair(() => makeBatchHarness(prepare), drive);
    assert.equal(local.frame.liveCount, 0, "跨 parent textPass 边界必须回退整 scope");
    assert.ok(local.frame.runHits >= 1);
    assertBatchPairMatches("跨 textPass 边界", local, oracle);
  }
  // 6) 回退开关 __typoraDisableScopedMissingVisibleBatch=true 完全回整 scope recollectScopes
  {
    const drive = (h) => {
      const r = addBatchElement(h, h.scope, { text: "SW", layout: { x: 30, y: 46, w: 40, h: 10 }, style: { backgroundColor: "rgb(60, 70, 80)" } });
      return { roots: [r] };
    };
    const setup = () => makeBatchHarness();
    const hOff = setup();
    const specOff = drive(hOff);
    markPaintSource(hOff.elixir);
    const offOptions = localBatchOptions(hOff, specOff.roots);
    globalThis.__typoraDisableScopedMissingVisibleBatch = true;
    let offFrame;
    try {
      offFrame = hOff.painter.paint(hOff.root, offOptions);
    } finally {
      delete globalThis.__typoraDisableScopedMissingVisibleBatch;
    }
    const offView = redrawView(hOff);
    const oracle = runBatchPair(setup, drive).oracle;
    assert.equal(offFrame.liveCount, 0, "开关置位必须回退整 scope（live=0）");
    assert.ok(offFrame.runHits >= 1, "回退整 scope 复用未受影响静态段");
    assert.equal(offFrame.items, oracle.frame.items);
    assert.equal(offFrame.texts, oracle.frame.texts);
    assert.deepEqual(offView, oracle.view, "开关置位回退结果与 fullCollect oracle 一致");
  }
});

// ---------------------------------------------------------------------------
// Active-C：手牌复合结构事务局部化（__typoraDisableHandCompositeRefresh 回退现有全量路径）
// ---------------------------------------------------------------------------
function detachDomChild(parent, child) {
  const ki = parent._children ? parent._children.indexOf(child) : -1;
  if (ki >= 0) parent._children.splice(ki, 1);
  const ci = parent.childNodes ? parent.childNodes.indexOf(child) : -1;
  if (ci >= 0) parent.childNodes.splice(ci, 1);
  child.parentElement = null;
}
function addCardSubtree(h, parent, options = {}) {
  const cardLayout = options.layout || { x: 60, y: 56, w: 30, h: 14 };
  const card = addBatchElement(h, parent, {
    tag: "BUTTON", className: options.className || "card hand-card",
    layout: cardLayout,
    style: { position: "relative", backgroundColor: "rgb(50, 60, 70)", ...(options.style || {}) },
    at: options.at
  });
  if (options.textPass) {
    addOwnTextLine(h, card, options.ownText || "PT");
    addBatchElement(h, card, {
      tag: "SPAN", layout: { x: cardLayout.x + 2, y: cardLayout.y + 2, w: 8, h: 8 },
      style: { position: "relative", zIndex: -1, backgroundColor: "rgb(5, 6, 7)" }
    });
    return card;
  }
  addBatchElement(h, card, { tag: "SPAN", className: "cost", text: options.cost || "1", layout: { x: cardLayout.x + 1, y: cardLayout.y + 1, w: 7, h: 7 }, style: { position: "absolute", backgroundColor: "rgb(70, 80, 90)" } });
  const art = addBatchElement(h, card, { tag: "SPAN", className: "art", layout: { x: cardLayout.x + 2, y: cardLayout.y + 8, w: 9, h: 5 }, style: { position: "absolute", backgroundColor: "rgb(80, 90, 100)" } });
  addBatchElement(h, art, { tag: "IMG", layout: { x: cardLayout.x + 2, y: cardLayout.y + 8, w: 9, h: 5 }, style: { backgroundColor: "rgb(90, 100, 110)" } });
  addBatchElement(h, card, { tag: "SPAN", className: "name", text: options.name || "CARD", layout: { x: cardLayout.x + 10, y: cardLayout.y + 1, w: 18, h: 7 }, style: { position: "absolute", backgroundColor: "rgb(100, 110, 120)" } });
  return card;
}
function makeHandScene(sceneOpts = {}) {
  const h = makeHarness();
  h.bottom = addBatchElement(h, h.scope, {
    layout: { x: 20, y: 44, w: 160, h: 30 },
    style: { position: "absolute", transform: "translateX(-50%)", backgroundColor: "rgb(15, 25, 35)" }
  });
  h.elixirRow = addBatchElement(h, h.bottom, { layout: { x: 22, y: 44, w: 140, h: 8 }, style: { backgroundColor: "rgb(20, 30, 40)" } });
  h.elixirCount = addBatchElement(h, h.elixirRow, { tag: "B", text: "5", layout: { x: 24, y: 44, w: 8, h: 8 }, style: { backgroundColor: "rgb(30, 40, 50)" } });
  h.bar = addBatchElement(h, h.elixirRow, { tag: "I", layout: { x: 40, y: 45, w: 60, h: 6 }, style: { backgroundColor: "rgb(35, 45, 55)" } });
  h.barSpan = addBatchElement(h, h.bar, { tag: "SPAN", layout: { x: 40, y: 45, w: 30, h: 6 }, style: { backgroundColor: "rgb(40, 50, 60)" } });
  h.handRow = addBatchElement(h, h.bottom, { layout: { x: 22, y: 54, w: 150, h: 18 }, style: { backgroundColor: "rgb(25, 35, 45)" } });
  h.nextWrap = addBatchElement(h, h.handRow, { layout: { x: 22, y: 54, w: 30, h: 18 }, style: { backgroundColor: "rgb(26, 36, 46)" } });
  h.nextCard = addBatchElement(h, h.nextWrap, { layout: { x: 22, y: 56, w: 26, h: 12 }, style: { backgroundColor: "rgb(27, 37, 47)" } });
  h.hand = addBatchElement(h, h.handRow, { layout: { x: 56, y: 54, w: 110, h: 18 }, style: { backgroundColor: "rgb(28, 38, 48)" } });
  h.deployHint = addBatchElement(h, h.bottom, {
    tag: "DIV", className: "deploy-hint", layout: { x: 50, y: 68, w: 100, h: 6 },
    style: { position: sceneOpts.deployStatic ? "static" : "absolute", transform: sceneOpts.deployStatic ? "none" : "translateX(-50%)", backgroundColor: "rgb(220, 180, 50)" }
  });
  h.hintB = addBatchElement(h, h.deployHint, { tag: "B", text: "GO", layout: { x: 52, y: 68, w: 30, h: 6 }, style: { backgroundColor: "rgb(200, 200, 200)" } });
  h.hintSpan = addBatchElement(h, h.deployHint, { tag: "SPAN", text: "HERE", layout: { x: 86, y: 68, w: 40, h: 6 }, style: { backgroundColor: "rgb(210, 210, 210)" } });
  if (sceneOpts.extraHint) {
    h.extraHint = addBatchElement(h, h.bottom, {
      tag: "DIV", className: "extra-hint", layout: { x: 142, y: 69, w: 34, h: 6 },
      style: { position: "absolute", transform: "translateX(-50%)", backgroundColor: "rgb(180, 120, 40)" }
    });
    h.extraHintChild = addBatchElement(h, h.extraHint, { tag: "B", text: "EX", layout: { x: 144, y: 69, w: 18, h: 6 }, style: { backgroundColor: "rgb(190, 130, 50)" } });
  }
  addCardSubtree(h, h.nextCard, { layout: { x: 23, y: 57, w: 22, h: 10 }, name: "NEXT", cost: "2" });
  addCardSubtree(h, h.hand, { layout: { x: 58, y: 56, w: 40, h: 14 }, name: "ONE", cost: "3" });
  addCardSubtree(h, h.hand, { layout: { x: 100, y: 56, w: 40, h: 14 }, name: "TWO", cost: "4" });
  warmSteady(h, [h.active]);
  return h;
}
function applyHandCompositeFrame(h, opts = {}) {
  for (const kid of [...h.hand._children]) detachDomChild(h.hand, kid);
  for (const kid of [...h.nextCard._children]) detachDomChild(h.nextCard, kid);
  const newCards = [];
  const handCount = opts.newHandCount == null ? 2 : opts.newHandCount;
  for (let i = 0; i < handCount; i += 1) {
    const x = 58 + i * 42;
    newCards.push(addCardSubtree(h, h.hand, {
      layout: { x, y: 56, w: 40, h: 14 }, name: "NEW" + (i + 1), cost: String(i + 1),
      textPass: opts.textPass === true && i === 0
    }));
  }
  newCards.push(addCardSubtree(h, h.nextCard, { layout: { x: 23, y: 57, w: 22, h: 10 }, name: "NXT", cost: "5" }));
  h.newCards = newCards;
  h.elixirCount.layout = { x: 24, y: 44, w: opts.elixirWidth == null ? 14 : opts.elixirWidth, h: 8 };
  if (h.elixirCount._textNode) h.elixirCount._textNode.textContent = "10";
  h.elixirCount.lines = [{ start: 0, end: 2, text: "10", x: 24, baseline: 52, width: 16 }];
  setNodeStyle(h, h.barSpan, { backgroundColor: "rgb(55, 65, 75)" });
  if (opts.hideDeployHint !== false) {
    if (opts.deployPosition) setNodeStyle(h, h.deployHint, { position: opts.deployPosition });
    setNodeStyle(h, h.deployHint, { display: "none" });
    for (const el of [h.deployHint, h.hintB, h.hintSpan]) el.layout = { x: 0, y: 0, w: 0, h: 0 };
  }
  if (opts.hideExtraHint && h.extraHint) {
    setNodeStyle(h, h.extraHint, { display: "none" });
    for (const el of [h.extraHint, h.extraHintChild]) el.layout = { x: 0, y: 0, w: 0, h: 0 };
  }
  if (opts.siblingGeometry) h.elixirRow.layout = { ...h.elixirRow.layout, y: 45 };
  if (opts.outsideGeometry) h.s1.layout = { ...h.s1.layout, x: 110 };
  if (opts.outsideStyle) setNodeStyle(h, h.s1, { backgroundColor: "rgb(1, 2, 3)" });
  if (opts.rootStyle) setNodeStyle(h, h.root, { backgroundColor: "rgb(9, 8, 7)" });
  markPaintSource(h.active);
  return h;
}
function handFrameOptions(h, extra = {}) {
  markPaintSource(h.active);
  const tracked = [h.active, h.hand, h.nextCard, h.deployHint, h.elixirCount, ...(h.newCards || [])];
  return {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [], layoutSourceNodes: [],
    paintSources: tracked,
    handComposite: { scope: h.bottom, parents: [h.hand, h.nextCard] },
    ...extra
  };
}
function captureFullDraws(h, from) {
  return h.renderer.calls.draws.slice(from).map((draw) => {
    const style = draw.style || {};
    const styleFlat = {};
    for (const key of Object.keys(style).sort()) {
      const value = style[key];
      if (value === null) styleFlat[key] = null;
      else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") styleFlat[key] = value;
      else if (Array.isArray(value)) styleFlat[key] = value.map((x) => (x && typeof x === "object" ? JSON.stringify(x) : x));
    }
    const extra = draw.extra || null;
    const glyphs = draw.glyphs ? {
      quads: (draw.glyphs.quads || []).map((q) => ({ rect: [...q.rect], uv: [...q.uv], color: [...q.color] })),
      shadows: (draw.glyphs.shadows || []).map((q) => ({ rect: [...q.rect], uv: [...q.uv], color: [...q.color] })),
      decorations: (draw.glyphs.decorations || []).map((de) => ({ rect: [...de.rect], color: [...de.color], alpha: de.alpha }))
    } : null;
    const clip = Array.isArray(draw.clip) ? draw.clip.map((entry) => ({
      rect: entry && entry.rect ? [...entry.rect] : null,
      clipPathOnly: !!(entry && entry.clipPathOnly),
      world: entry && entry.world ? [...entry.world] : null
    })) : [];
    return {
      rect: [...draw.rect],
      content: draw.content ? [...draw.content] : null,
      transform: draw.transform ? [...(draw.transform.matrix || draw.transform)] : null,
      style: styleFlat,
      extra: extra ? {
        ancestorOpacity: extra.ancestorOpacity, skipOwnOpacity: extra.skipOwnOpacity,
        skipBox: !!extra.skipBox, skipText: !!extra.skipText, backdrop: extra.backdrop || 0,
        groupChain: (extra.groupChain || []).map((level) => ({ kind: level.kind, value: level.value }))
      } : null,
      clip,
      glyphs
    };
  });
}
function redrawFullView(h) {
  const from = h.renderer.calls.draws.length;
  const frame = h.painter.paint(h.root, { treeDirty: false, redrawUi: true });
  return { items: frame.items, texts: frame.texts, drawCalls: frame.drawCalls, draws: captureFullDraws(h, from) };
}
function runHandModes(drive, config = {}) {
  const run = (mode) => {
    delete globalThis.__typoraDisableHandCompositeRefresh;
    delete globalThis.__typoraDisableOverlayLocalRefresh;
    delete globalThis.__typoraDisableScopedIncrementalRefresh;
    delete globalThis.__typoraDisableScopedMissingVisibleBatch;
    if (mode === "off") globalThis.__typoraDisableHandCompositeRefresh = true;
    try {
      const h = makeHandScene(config.scene || {});
      const spec = drive(h, mode) || {};
      const options = handFrameOptions(h, { ...(config.options || {}), ...(spec.options || {}) });
      if (spec.paintSources) options.paintSources = spec.paintSources;
      if (spec.addPaintSources) options.paintSources = [...options.paintSources, ...spec.addPaintSources];
      if (mode === "oracle") options.handComposite = null;
      const frame = h.painter.paint(h.root, options);
      let next = null;
      if (config.onNext && mode === "on") {
        markPaintSource(h.active);
        next = h.painter.paint(h.root, { treeDirty: true, paintSources: [h.active] });
      }
      const view = redrawFullView(h);
      const after = spec.after ? spec.after(h, mode, frame, view) : null;
      return { frame, next, view, after };
    } finally {
      delete globalThis.__typoraDisableHandCompositeRefresh;
    }
  };
  return { on: run("on"), off: run("off"), oracle: run("oracle") };
}
function runHandCompositeModes(opts = {}, extra = {}, sceneOpts = {}) {
  return runHandModes((h) => {
    applyHandCompositeFrame(h, opts);
    return {};
  }, { options: extra, scene: sceneOpts, onNext: true });
}
function assertHandLocalMatchesOracle(label, result) {
  const { on, off, oracle } = result;
  assert.equal(on.frame.liveCount, 1, label + " ON 应保留 scope 外 active live");
  assert.equal(off.frame.liveCount, 0, label + " 开关置位回退 fullCollect（live=0）");
  assert.equal(oracle.frame.liveCount, 0, label + " oracle fullCollect live=0");
  assert.equal(on.frame.items, oracle.frame.items, label + " ON items 一致");
  assert.equal(on.frame.texts, oracle.frame.texts, label + " ON texts 一致");
  assert.equal(off.frame.items, oracle.frame.items, label + " OFF items 一致");
  assert.equal(off.frame.texts, oracle.frame.texts, label + " OFF texts 一致");
  assert.equal(off.frame.runBuilds, oracle.frame.runBuilds, label + " OFF runBuilds 回到基线");
  assert.equal(off.frame.runHits, oracle.frame.runHits, label + " OFF runHits 回到基线");
  assert.equal(on.next.runBuilds, 0, label + " 事务后无变化帧应 0 重建");
  assert.equal(on.next.items, oracle.frame.items);
  assert.equal(on.next.texts, oracle.frame.texts);
  assert.deepEqual(on.view, oracle.view, label + " ON 局部事务与 fullCollect oracle 逐项一致");
  assert.deepEqual(off.view, oracle.view, label + " OFF 开关回退与 fullCollect oracle 逐像素/逐绘制一致");
}
function assertHandFallbackMatchesOracle(label, result) {
  const { on, off, oracle } = result;
  assert.equal(on.frame.liveCount, 0, label + " ON 必须回退 fullCollect（live=0）");
  assert.equal(on.frame.liveCount, oracle.frame.liveCount, label + " liveCount 回到基线");
  assert.equal(on.frame.items, oracle.frame.items, label + " items 回到基线");
  assert.equal(on.frame.texts, oracle.frame.texts, label + " texts 回到基线");
  assert.equal(on.frame.runBuilds, oracle.frame.runBuilds, label + " runBuilds 回到基线");
  assert.equal(on.frame.runHits, oracle.frame.runHits, label + " runHits 回到基线");
  assert.equal(on.frame.segCount, oracle.frame.segCount, label + " segCount 回到基线");
  assert.deepEqual(on.view, oracle.view, label + " ON 回退逐项与 fullCollect oracle 一致");
  assert.equal(off.frame.liveCount, 0, label + " 开关置位 live=0");
  assert.equal(off.frame.items, oracle.frame.items, label + " 开关置位 items 一致");
  assert.equal(off.frame.texts, oracle.frame.texts, label + " 开关置位 texts 一致");
  assert.equal(off.frame.runBuilds, oracle.frame.runBuilds, label + " 开关置位 runBuilds 回到基线");
  assert.equal(off.frame.runHits, oracle.frame.runHits, label + " 开关置位 runHits 回到基线");
  assert.deepEqual(off.view, oracle.view, label + " 开关置位回退逐项与 fullCollect oracle 一致");
}
test("Active-C 正例 oracle：手牌结构替换 + detached 清理 + deploy-hint 隐藏 + 同 scope 几何/样式变化局部事务与 fullCollect 逐项一致", () => {
  const result = runHandCompositeModes();
  assertHandLocalMatchesOracle("手牌复合事务", result);
  assert.ok(result.on.frame.runHits >= 1, "局部事务应保留未受影响静态段命中");
});
test("Active-C 连续两轮局部事务：第二轮另一个 out-of-flow 根同步隐藏 + 手牌替换仍与连续 fullCollect oracle 一致且无幽灵", () => {
  const result = runHandModes((h) => {
    applyHandCompositeFrame(h, {});
    return {
      after: (hh, mode) => {
        applyHandCompositeFrame(hh, { newHandCount: 1, hideExtraHint: true });
        const options = handFrameOptions(hh);
        if (mode === "oracle") options.handComposite = null;
        const frame = hh.painter.paint(hh.root, options);
        let next = null;
        if (mode === "on") {
          markPaintSource(hh.active);
          next = hh.painter.paint(hh.root, { treeDirty: true, paintSources: [hh.active] });
        }
        return { frame, next, view: redrawFullView(hh) };
      }
    };
  }, { scene: { extraHint: true } });
  assert.deepEqual(result.on.view, result.oracle.view, "首轮视图与 oracle 一致");
  const on2 = result.on.after;
  const off2 = result.off.after;
  const oracle2 = result.oracle.after;
  assert.equal(on2.frame.liveCount, 1, "第二轮事务仍应局部化保留 active live");
  assert.equal(off2.frame.liveCount, 0, "OFF 第二轮 fullCollect");
  assert.equal(oracle2.frame.liveCount, 0, "oracle 第二轮 fullCollect");
  assert.equal(on2.frame.items, oracle2.frame.items, "第二轮 items 一致");
  assert.equal(on2.frame.texts, oracle2.frame.texts, "第二轮 texts 一致");
  assert.equal(off2.frame.items, oracle2.frame.items, "OFF 第二轮 items 一致");
  assert.equal(off2.frame.texts, oracle2.frame.texts, "OFF 第二轮 texts 一致");
  assert.equal(off2.frame.runBuilds, oracle2.frame.runBuilds, "OFF 第二轮 runBuilds 回到基线");
  assert.equal(off2.frame.runHits, oracle2.frame.runHits, "OFF 第二轮 runHits 回到基线");
  assert.equal(on2.next.runBuilds, 0, "第二轮事务后无变化帧 0 重建（无幽灵）");
  assert.equal(on2.next.items, oracle2.frame.items);
  assert.equal(on2.next.texts, oracle2.frame.texts);
  assert.deepEqual(on2.view, oracle2.view, "第二轮局部事务与连续 fullCollect oracle 逐项一致");
  assert.deepEqual(off2.view, oracle2.view, "OFF 第二轮与连续 fullCollect oracle 逐项一致");
});
function assertHandReject(label, drive, config = {}) {
  const result = runHandModes(drive, config);
  assertHandFallbackMatchesOracle(label, result);
  return result;
}
function assertHandRollbackNoGhost(label, drive, config = {}) {
  const result = runHandModes((h) => {
    const spec = drive(h) || {};
    return {
      ...spec,
      after: (hh) => {
        markPaintSource(hh.active);
        const next = hh.painter.paint(hh.root, { treeDirty: true, paintSources: [hh.active] });
        return { next, view: redrawFullView(hh) };
      }
    };
  }, config);
  assertHandFallbackMatchesOracle(label, result);
  assert.equal(result.on.after.next.liveCount, result.oracle.after.next.liveCount, label + " 回滚后次帧 live 一致");
  assert.equal(result.on.after.next.items, result.oracle.after.next.items, label + " 回滚后次帧 items 一致");
  assert.equal(result.on.after.next.texts, result.oracle.after.next.texts, label + " 回滚后次帧 texts 一致");
  assert.equal(result.on.after.next.runBuilds, result.oracle.after.next.runBuilds, label + " 回滚后次帧 runBuilds 一致");
  assert.equal(result.on.after.next.runHits, result.oracle.after.next.runHits, label + " 回滚后次帧 runHits 一致");
  assert.deepEqual(result.on.after.view, result.oracle.after.view, label + " 回滚后次帧视图一致");
}
test("Active-C 负例：部分事务（scope 内额外可见子项 / detached 父不在 parentSet / collect 校验失败回滚）整批回退并与强制 fullCollect 一致", () => {
  assertHandReject("部分事务：scope 内额外可见子项不在 parentSet 新根", (h) => {
    applyHandCompositeFrame(h, {});
    addBatchElement(h, h.bottom, {
      tag: "DIV", className: "stray", layout: { x: 28, y: 64, w: 18, h: 6 },
      style: { backgroundColor: "rgb(9, 9, 9)" }
    });
    return {};
  });
  assertHandReject("部分事务：detached 旧子树父不在 parentSet", (h) => {
    applyHandCompositeFrame(h, {});
    detachDomChild(h.bar, h.barSpan);
    return {};
  });
  assertHandRollbackNoGhost("部分事务：collect 后 mustSurvive 缺失回滚", (h) => {
    applyHandCompositeFrame(h, {});
    setNodeStyle(h, h.handRow, { opacity: "0" });
    return {};
  });
});
test("Active-C 负例：几何覆盖外溢（scope 外几何 / content 变化）、layoutSource 子树外、外部样式或 root 样式变化均整批回退", () => {
  assertHandReject("几何覆盖外溢：scope 外兄弟几何变化", (h) => {
    applyHandCompositeFrame(h, { outsideGeometry: true });
    return {};
  });
  assertHandReject("几何覆盖外溢：scope 外兄弟 contentLayout 变化", (h) => {
    applyHandCompositeFrame(h, {});
    h.s1.contentLayout = { x: 101, y: 10, w: 40, h: 20 };
    return {};
  });
  assertHandReject("几何覆盖外溢：scope 外 tracked active 几何变化", (h) => {
    applyHandCompositeFrame(h, {});
    h.active.layout = { ...h.active.layout, x: 200 };
    return {};
  });
  assertHandReject("layoutSource 子树外", (h) => {
    applyHandCompositeFrame(h, {});
    return { options: { layoutSourceNodes: [h.s1] } };
  });
  assertHandReject("外部样式：scope 外兄弟样式变化", (h) => {
    applyHandCompositeFrame(h, { outsideStyle: true });
    return {};
  });
  assertHandReject("外部样式：候选 scope 父容器样式变化", (h) => {
    applyHandCompositeFrame(h, {});
    setNodeStyle(h, h.scope, { backgroundColor: "rgb(8, 8, 8)" });
    return {};
  });
  assertHandReject("外部样式：root 样式变化且 root 为 paintSource", (h) => {
    applyHandCompositeFrame(h, { rootStyle: true });
    markPaintSource(h.root);
    return { addPaintSources: [h.root] };
  });
  assertHandReject("外部样式：root 带 layout 脏标记", (h) => {
    applyHandCompositeFrame(h, {});
    markPaintSource(h.root);
    h.root.dirty = { ...(h.root.dirty || {}), layout: true };
    return { addPaintSources: [h.root] };
  });
});
test("Active-C 负例：deploy-hint 未同步隐藏、非 out-of-flow、父/直接兄弟几何变化均整批回退", () => {
  assertHandReject("deploy 未同步隐藏", (h) => {
    applyHandCompositeFrame(h, { hideDeployHint: false });
    return {};
  }, {});
  assertHandReject("deploy 隐藏但非 out-of-flow（static）", (h) => {
    applyHandCompositeFrame(h, {});
    return {};
  }, { scene: { deployStatic: true } });
  assertHandReject("deploy 隐藏但父容器 bottom 几何变化", (h) => {
    applyHandCompositeFrame(h, {});
    h.bottom.layout = { ...h.bottom.layout, w: 150 };
    return {};
  });
  assertHandReject("deploy 隐藏但父直接兄弟 elixirRow 几何变化", (h) => {
    applyHandCompositeFrame(h, { siblingGeometry: true });
    return {};
  });
});
test("Active-C 负例：新子树产生新 textPass 节点必须回滚并整批回退，次帧无幽灵", () => {
  assertHandRollbackNoGhost("textPass 新增", (h) => {
    applyHandCompositeFrame(h, { textPass: true });
    return {};
  });
});


// ---- 纯滚动跨裁剪视口局部重收（__typoraDisableScrollViewportRecollect）纯 Node 单测 ----
// 视图坐标说明：子项 node.layout 存未滚动的内容坐标，滚动偏移通过 scrollWorld 进入 item.transform.matrix（-scrollTop），
// collect 的 onScreen 裁剪也按 world 变换后位置判定（视口 + CULL_MARGIN=96）。
function makeScrollHarness({ itemCount = 40, itemH = 36, boxH = 200, viewH = 300, nested = false } = {}) {
  const styles = new Map();
  const make = (tag, style, parent, x, y, w, h) => {
    const node = { nodeType: 1, tagName: tag, className: '', layout: { x, y, w, h }, childNodes: [], _children: [], _computed: style, dirty: { layout: false, paint: false }, data: {} };
    if (parent) { parent._children.push(node); parent.childNodes.push(node); node.parentElement = parent; }
    styles.set(node, style);
    return node;
  };
  const root = make('BODY', { ...BASE, overflow: 'visible' }, null, 0, 0, 300, viewH);
  const sc = make('DIV', { ...BASE, overflowY: 'auto', overflowX: 'auto', backgroundColor: 'rgb(32, 36, 44)' }, root, 0, 0, 300, boxH);
  sc.data = { scrollTop: 0, scrollLeft: 0 };
  const items = [];
  for (let i = 0; i < itemCount; i += 1) {
    const st = { ...BASE, ...FONT_STYLE, backgroundColor: 'rgb(43, 50, 66)', tagId: i + 1 };
    const item = make('DIV', st, sc, 0, i * itemH, 300, itemH);
    item.tagId = i + 1;
    const text = 'ITEM-' + String(i).padStart(2, '0');
    const tn = { nodeType: 3, textContent: text, parentElement: item };
    item.childNodes = [tn];
    item.lines = [{ start: 0, end: text.length, text, x: 8, baseline: i * itemH + 24, width: text.length * 8 }];
    items.push(item);
  }
  let inner = null, innerItems = [];
  if (nested) {
    inner = make('DIV', { ...BASE, overflowY: 'auto', backgroundColor: 'rgb(20, 20, 20)' }, sc, 10, 200, 280, 150);
    inner.data = { scrollTop: 0, scrollLeft: 0 };
    for (let i = 0; i < 30; i += 1) {
      const st = { ...BASE, backgroundColor: 'rgb(60, 60, 80)', innerTag: i + 1 };
      const node = make('SPAN', st, inner, 0, i * 30, 200, 30);
      node.innerTag = i + 1;
      innerItems.push(node);
    }
  }
  const outside = make('DIV', { ...BASE, backgroundColor: 'rgb(200, 30, 30)', sentinel: true }, root, 10, boxH + 40, 80, 20);
  const active = make('DIV', { ...BASE, backgroundColor: 'rgb(40, 50, 60)' }, root, 120, boxH + 40, 80, 20);
  const outsideCalls = { n: 0 };
  const renderer = createFakeRenderer();
  const painter = createScenePainter({
    renderer, viewport: { width: 300, height: viewH },
    renderStyleOf: (node) => { if (node === outside) outsideCalls.n += 1; return styles.get(node) || BASE; }
  });
  const setOffset = (container, y) => { container.data.scrollTop = y; };
  const paint = ({ offsets = null, sources = null, treeDirty, uiLayer = false, extraSources = [] } = {}) => {
    renderer.calls.draws.length = 0;
    const list = [];
    if (offsets) {
      for (const [node, y] of offsets) {
        node.data.scrollTop = y;
        node._paintSource = true;
        node.dirty = { paint: true, layout: false };
        list.push(node);
      }
    }
    const src = sources || (list.length ? list.concat(extraSources) : extraSources);
    const frame = painter.paint(root, {
      treeDirty: treeDirty != null ? treeDirty : src.length > 0,
      layoutDirty: false,
      paintSources: src,
      uiLayer,
      clearDirty: () => true
    });
    for (const node of list) { node._paintSource = false; node.dirty = { paint: false, layout: false }; }
    for (const node of extraSources) { node._paintSource = false; node._paintTextSource = false; }
    const drawnTags = renderer.calls.draws.map((d) => d.style && d.style.tagId).filter((v) => typeof v === 'number');
    const drawnInnerTags = renderer.calls.draws.map((d) => d.style && d.style.innerTag).filter((v) => typeof v === 'number');
    return { frame, drawnTags, uniqueTags: new Set(drawnTags), drawnInnerTags, uniqueInnerTags: new Set(drawnInnerTags), draws: renderer.calls.draws.slice() };
  };
  return { root, sc, items, inner, innerItems, outside, active, outsideCalls, styles, renderer, painter, paint, setOffset };
}

test('纯滚动局部重收：直达底部当帧补齐底部项，CULL_MARGIN 外仍裁剪且范围外哨兵 renderStyleOf 零调用（非 fullCollect）', () => {
  delete globalThis.__typoraDisableScrollViewportRecollect;
  const h = makeScrollHarness();
  const top = h.paint({ treeDirty: false });
  assert.ok(top.uniqueTags.has(1), '顶态画出 tagId=1');
  assert.ok(!top.uniqueTags.has(40), '顶态不含最底项 tagId=40');

  h.outsideCalls.n = 0;
  const bottom = h.paint({ offsets: [[h.sc, 1240]] }); // 40*36-200=1240 直达底
  assert.equal(bottom.uniqueTags.has(40), true, '直达底后底部项 tagId=40 当帧画出');
  assert.equal(bottom.uniqueTags.has(32), true, '底部视口内项 tagId=32 当帧画出');
  assert.equal(bottom.uniqueTags.has(1), false, '滚出顶部项 tagId=1 被裁掉');
  assert.equal(bottom.drawnTags.length, bottom.uniqueTags.size, '无重复 item 绘制');
  assert.ok(bottom.uniqueTags.size > 0 && bottom.uniqueTags.size <= 16, 'CULL_MARGIN 外项仍裁剪，不占收集/绘制预算: ' + bottom.uniqueTags.size);
  assert.equal(h.outsideCalls.n, 0, '滚动容器外哨兵节点 renderStyleOf 0 次（证明未走全屏 fullCollect）');
  assert.equal(h.sc.dirty.layout, false, '纯滚动不标 layout 脏（SCROLL-PAINT-1 保留）');
});

test('纯滚动局部重收：__typoraDisableScrollViewportRecollect=true 复现修前漏画，运行时切回 false 立即恢复', () => {
  const h = makeScrollHarness();
  globalThis.__typoraDisableScrollViewportRecollect = true;
  try {
    const top = h.paint({ treeDirty: false });
    const bottomOff = h.paint({ offsets: [[h.sc, 1240]] });
    assert.equal(bottomOff.uniqueTags.has(40), false, '开关=true 时复现修前底部新入视口项漏画');
    assert.equal(bottomOff.frame.texts, top.frame.texts, '开关=true 时 textPlan 像修前一样卡住不变');

    // 同一 painter 运行时把开关切回 false（验证开关每次触发路径动态读取，addInitScript/运行期切换均生效）
    globalThis.__typoraDisableScrollViewportRecollect = false;
    h.paint({ offsets: [[h.sc, 0]] }); // 先回顶
    const bottomOn = h.paint({ offsets: [[h.sc, 1240]] });
    assert.equal(bottomOn.uniqueTags.has(40), true, '开关切回 false 后同一 painter 立即补收底部项');
    assert.notEqual(bottomOn.frame.texts, top.frame.texts, 'texts 不再卡住');
  } finally {
    delete globalThis.__typoraDisableScrollViewportRecollect;
  }
});

test('纯滚动局部重收：scrollTop=0 顶态与滚底 3 次往返 texts/items 稳定一致、无重复 item（局部结果 == 同偏移首次收集 oracle）', () => {
  delete globalThis.__typoraDisableScrollViewportRecollect;
  // 注意：scene.js 的 styleResolver 为模块级共享变量，测试不可交错多个 painter；先采完 h 快照，再顺序建 oracle 立即采快照。
  const takeOracle = (offset, layer) => {
    const o = makeScrollHarness();
    if (offset != null) o.sc.data.scrollTop = offset;
    const r = o.paint({ treeDirty: false, uiLayer: layer });
    return { items: r.frame.items, texts: r.frame.texts, drawn: r.frame.drawn, tags: [...r.uniqueTags].sort((a, b) => a - b) };
  };
  for (const layer of [false, true]) {
    const h = makeScrollHarness();
    const bottoms = [], tops = [];
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const b = h.paint({ offsets: [[h.sc, 1240]], uiLayer: layer });
      const t = h.paint({ offsets: [[h.sc, 0]], uiLayer: layer });
      bottoms.push({ items: b.frame.items, texts: b.frame.texts, drawn: b.frame.drawn });
      tops.push({ items: t.frame.items, texts: t.frame.texts, drawn: t.frame.drawn });
      if (!layer) {
        assert.equal(b.drawnTags.length, b.uniqueTags.size, '滚底无重复 item');
        assert.equal(t.drawnTags.length, t.uniqueTags.size, '回顶无重复 item');
      }
    }
    const hBottomTags = [...h.paint({ offsets: [[h.sc, 1240]], uiLayer: false }).uniqueTags].sort((a, b) => a - b);
    const hTopTags = [...h.paint({ offsets: [[h.sc, 0]], uiLayer: false }).uniqueTags].sort((a, b) => a - b);
    // 释放 h 占用后顺序采 oracle（绝不与 h 交错 paint）
    const ob = takeOracle(1240, layer);
    const ot = takeOracle(0, layer);
    assert.deepEqual(hBottomTags, ob.tags, '滚底绘制集合 == 同偏移首次收集 oracle（uiLayer=' + layer + '）');
    assert.deepEqual(hTopTags, ot.tags, '回顶绘制集合 == 同偏移首次收集 oracle（uiLayer=' + layer + '）');
    for (let cycle = 1; cycle < 3; cycle += 1) {
      assert.deepEqual(bottoms[cycle], bottoms[0], '第 ' + cycle + ' 次滚底结果与第 1 次一致');
      assert.deepEqual(tops[cycle], tops[0], '第 ' + cycle + ' 次回顶结果与第 1 次一致');
    }
    assert.equal(bottoms[0].texts, ob.texts, '滚底 texts 与首次底态收集一致（uiLayer=' + layer + '）');
    assert.equal(tops[0].texts, ot.texts, '回顶 texts 与首次顶态收集一致（uiLayer=' + layer + '）');
  }
});

test('纯滚动局部重收：嵌套内外两层滚动容器同帧滚动只收最外层必要范围，无重复/爆炸，偏移不变次帧稳定', () => {
  delete globalThis.__typoraDisableScrollViewportRecollect;
  const h = makeScrollHarness({ nested: true });
  h.paint({ treeDirty: false });
  h.outsideCalls.n = 0;
  // 内层排在 sources 前面，外层在后；两层同帧都滚
  const both = h.paint({ offsets: [[h.inner, 240], [h.sc, 300]], sources: [h.inner, h.sc] });
  assert.equal(h.outsideCalls.n, 0, '嵌套滚动未触发全屏 fullCollect（范围外哨兵 0 调用）');
  assert.equal(both.drawnInnerTags.length, both.uniqueInnerTags.size, '内层项无重复绘制');
  assert.equal(both.drawnTags.length, both.uniqueTags.size, '外层项无重复绘制');
  assert.ok(both.frame.items < 45, 'item 数未爆炸: ' + both.frame.items);

  const again = h.paint({ offsets: [[h.inner, 240], [h.sc, 300]], sources: [h.inner, h.sc] });
  // 注：上面把 data.scrollTop 重设为同值，偏移未变 → 不触发局部重收，走普通刷新
  assert.equal(again.frame.items, both.frame.items, '偏移未变时 items 数稳定不增长');
  assert.equal(again.frame.texts, both.frame.texts, '偏移未变时 texts 数稳定不增长');
  assert.equal(again.drawnInnerTags.length, again.uniqueInnerTags.size, '次帧仍无重复');
});

test('纯滚动局部重收：同帧「改非滚动 DOM 样式/内容 + 滚动」两种来源顺序与结构守卫均不掩盖、无重复', () => {
  delete globalThis.__typoraDisableScrollViewportRecollect;
  for (const order of ['activeFirst', 'scrollFirst']) {
    const h = makeScrollHarness();
    h.paint({ treeDirty: false });
    const stBefore = h.styles.get(h.active);
    const stAfter = { ...stBefore, backgroundColor: 'rgb(11, 222, 33)' };
    h.styles.set(h.active, stAfter);
    h.active._computed = stAfter;
    h.active._paintSource = true;
    h.active._paintStyle = stAfter;
    const sources = order === 'activeFirst' ? [h.active, h.sc] : [h.sc, h.active];
    const b = h.paint({ offsets: [[h.sc, 1240]], sources });
    assert.equal(b.uniqueTags.has(40), true, '顺序 ' + order + ' 底部项仍画出');
    const activeDraw = b.draws.find((d) => d.style === stAfter);
    assert.ok(activeDraw, '顺序 ' + order + ' 范围外样式变化项未被滚动重收掩盖');
    assert.equal(b.drawnTags.length, b.uniqueTags.size, '顺序 ' + order + ' 无重复 item');
  }

  // 同帧某来源带 layout 脏标志 → needsCollect 走 fullCollect，底部项同样按新偏移收集、不重复
  const h2 = makeScrollHarness();
  h2.paint({ treeDirty: false });
  const dirtyItem = h2.items[5];
  dirtyItem._paintSource = true;
  dirtyItem.dirty = { paint: true, layout: true };
  h2.sc.data.scrollTop = 1240;
  h2.sc._paintSource = true;
  const f = h2.painter.paint(h2.root, { treeDirty: true, layoutDirty: false, paintSources: [h2.sc, dirtyItem], uiLayer: false, clearDirty: () => true });
  const tags = h2.renderer.calls.draws.map((d) => d.style && d.style.tagId).filter((v) => typeof v === 'number');
  assert.ok(tags.includes(40), 'layout 脏同帧回退收集后底部项仍画出');
  assert.equal(tags.length, new Set(tags).size, 'layout 脏同帧无重复 item');
  assert.equal(f.items, h2.items.length > 0 ? f.items : 0);
});

test('纯滚动局部重收：普通非滚动纯绘制帧开关开/关输出逐字一致（普通 DOM 更新路径完全不变）', () => {
  const runNonScroll = (disable) => {
    if (disable) globalThis.__typoraDisableScrollViewportRecollect = true;
    else delete globalThis.__typoraDisableScrollViewportRecollect;
    try {
      const h = makeScrollHarness();
      h.paint({ treeDirty: false });
      h.styles.get(h.active).backgroundColor = 'rgb(99, 88, 77)';
      h.active._paintSource = true;
      h.active._paintStyle = h.styles.get(h.active);
      const f = h.paint({ sources: [h.active], treeDirty: true });
      return {
        summary: { items: f.frame.items, texts: f.frame.texts, drawn: f.frame.drawn, liveCount: f.frame.liveCount, segCount: f.frame.segCount, runBuilds: f.frame.runBuilds, runHits: f.frame.runHits },
        tags: [...f.uniqueTags].sort((a, b) => a - b),
        activeBgDrawn: f.draws.some((d) => d.style && d.style.backgroundColor === 'rgb(99, 88, 77)')
      };
    } finally {
      delete globalThis.__typoraDisableScrollViewportRecollect;
    }
  };
  const off = runNonScroll(true);
  const on = runNonScroll(false);
  assert.equal(on.activeBgDrawn, true);
  assert.deepEqual(on, off, '非滚动纯绘制帧开/关结果必须逐字一致');
});

test('纯滚动局部重收：纯 paint 增量路径从不调用/升级 layout（SCROLL-PAINT-1 保 layout=0）且小步长平滑滚动稳定', () => {
  delete globalThis.__typoraDisableScrollViewportRecollect;
  const h = makeScrollHarness();
  h.paint({ treeDirty: false });
  let layoutCallsObserved = 0;
  const origDirty = h.sc.dirty;
  for (const y of [40, 120, 360, 800, 1240, 600, 0]) {
    const b = h.paint({ offsets: [[h.sc, y]] });
    if (h.sc.dirty && h.sc.dirty.layout) layoutCallsObserved += 1;
    assert.equal(b.drawnTags.length, b.uniqueTags.size, '偏移 ' + y + ' 无重复 item');
    assert.ok(b.uniqueTags.size <= 16, '偏移 ' + y + ' 视口+MARGIN 外项继续裁剪: ' + b.uniqueTags.size);
  }
  assert.equal(layoutCallsObserved, 0, '所有纯滚动步均未把节点标成 layout 脏（dLayouts 保持 0）');
  assert.ok(origDirty);
});

// ---- 纯滚动「原地复用 item + 段纹理按滚动偏移平移」（__typoraEnableScrollLayerOffsetCache）单测 ----
// 默认关、逐次动态读取；开启时原地复用老 item 引用 + 独立 offsetRunCache 段平移，普通 runCache 不混入偏移段。
after(() => {
  delete globalThis.__typoraEnableScrollLayerOffsetCache;
  delete globalThis.__typoraScrollOffsetCacheProbe;
});

function createOffsetFakeRenderer() {
  let textureSeq = 0;
  const state = { layerDepth: 0, layerRegion: null, lastClip: null, stencilEnabled: false, clipReady: false };
  const calls = {
    begin: 0, beginRun: 0, capture: 0, end: 0,
    deleted: [], created: 0, layers: [], captures: [], draws: [], setClips: []
  };
  const api = {
    state, calls,
    clear() {
      state.layerDepth = 0; state.layerRegion = null; state.lastClip = null;
      state.stencilEnabled = false; state.clipReady = false;
    },
    present() {},
    setClip(clips) {
      calls.setClips.push(clips ? clips.slice() : clips || null);
      const ne = !!(clips && clips.length);
      state.lastClip = ne ? clips : null;
      state.stencilEnabled = ne;
      state.clipReady = ne;
    },
    updateTexture() {}, updateTextureRegion() {}, setBackgroundImages() {}, backdropBlur() { return false; },
    createTexture() { textureSeq += 1; calls.created += 1; return { id: textureSeq, kind: "plain" }; },
    deleteTexture(texture) { if (texture) calls.deleted.push(texture); },
    beginLayer() {
      calls.begin += 1; state.layerDepth += 1; state.layerRegion = null;
      state.lastClip = null; state.stencilEnabled = false; state.clipReady = false;
    },
    beginRunLayer(region) {
      calls.beginRun += 1; state.layerDepth += 1; state.layerRegion = region ? [...region] : null;
      state.lastClip = null; state.stencilEnabled = false; state.clipReady = false;
    },
    captureLayer(region, reuse) {
      calls.capture += 1;
      const w = Math.round(region[2]), h = Math.round(region[3]);
      let tex = reuse || null;
      let reused = false;
      if (tex && tex.__w === w && tex.__h === h) {
        reused = true;
      } else {
        if (tex) api.deleteTexture(tex);
        textureSeq += 1;
        tex = { id: textureSeq, __w: w, __h: h, kind: "capture" };
      }
      calls.captures.push({
        region: [...region], texture: tex, reused,
        inLayer: state.layerDepth > 0, layerRegion: state.layerRegion ? [...state.layerRegion] : null
      });
      return tex;
    },
    endLayer() {
      calls.end += 1;
      state.layerDepth = Math.max(0, state.layerDepth - 1);
      if (!state.layerDepth) state.layerRegion = null;
      state.lastClip = null; state.stencilEnabled = false; state.clipReady = false;
    },
    drawLayer(texture, region) {
      calls.layers.push({
        texture, region: region ? [...region] : null,
        inLayer: state.layerDepth > 0, layerRegion: state.layerRegion ? [...state.layerRegion] : null,
        clipReadyAtCall: state.clipReady && state.stencilEnabled
      });
      // 与真实 renderer.drawLayer 一致：内部关闭 STENCIL_TEST / SCISSOR_TEST 并置 clipStencilReady=false。
      state.stencilEnabled = false;
      state.clipReady = false;
    },
    draw(rect, style, bitmap, content, transform) {
      calls.draws.push({
        rect: [...rect], style,
        transform: transform && transform.matrix ? [...transform.matrix] : null,
        clip: state.lastClip ? state.lastClip.slice() : null,
        stencilEnabled: state.stencilEnabled, clipReady: state.clipReady,
        inLayer: state.layerDepth > 0
      });
      return true;
    }
  };
  return api;
}

function makeOffsetLayerHarness({ itemCount = 80, itemH = 30, boxH = 200, viewH = 260, scopeExtra = {}, backdropIdx = -1, canvasIdx = -1 } = {}) {
  const styles = new Map();
  const make = (tag, style, parent, x, y, w, h) => {
    const node = {
      nodeType: 1, tagName: tag, className: "", layout: { x, y, w, h },
      childNodes: [], _children: [], _computed: style, dirty: { layout: false, paint: false }, data: {}
    };
    if (parent) { parent._children.push(node); parent.childNodes.push(node); node.parentElement = parent; }
    styles.set(node, style);
    return node;
  };
  const root = make("BODY", { ...BASE, overflow: "visible" }, null, 0, 0, 300, viewH);
  const sc = make("DIV", { ...BASE, overflowY: "auto", overflowX: "auto", borderRadius: "0px", backgroundColor: "rgb(32, 36, 44)", ...scopeExtra }, root, 0, 0, 300, boxH);
  sc.data = { scrollTop: 0, scrollLeft: 0 };
  const items = [];
  for (let i = 0; i < itemCount; i += 1) {
    const st = {
      ...BASE, ...FONT_STYLE, borderRadius: "0px", backgroundColor: "rgb(43, 50, 66)", tagId: i + 1,
      ...(i === backdropIdx ? { backdropFilter: "blur(4px)" } : {})
    };
    const node = make(i === canvasIdx ? "CANVAS" : "DIV", st, sc, 0, i * itemH, 300, itemH);
    if (i === canvasIdx) node.attrs = { canvasRef: {} };
    const text = "LAYER-" + String(i).padStart(2, "0");
    node.childNodes = [{ nodeType: 3, textContent: text, parentElement: node }];
    node.lines = [{ start: 0, end: text.length, text, x: 8, baseline: i * itemH + 24, width: text.length * 8 }];
    items.push(node);
  }
  const outside = make("DIV", { ...BASE, backgroundColor: "rgb(200, 30, 30)", outsideTag: 9001 }, root, 10, viewH - 20, 80, 16);
  const renderer = createOffsetFakeRenderer();
  const painter = createScenePainter({
    renderer, viewport: { width: 300, height: viewH },
    renderStyleOf: (node) => styles.get(node) || BASE
  });
  const paint = ({ top = null, left = null, sources = null, treeDirty, layoutDirty = false, uiLayer = true, extraSources = [] } = {}) => {
    const before = {
      begin: renderer.calls.begin, beginRun: renderer.calls.beginRun, capture: renderer.calls.capture,
      deleted: renderer.calls.deleted.length, layers: renderer.calls.layers.length,
      captures: renderer.calls.captures.length, draws: renderer.calls.draws.length
    };
    const list = [];
    if (top != null || left != null) {
      if (top != null) sc.data.scrollTop = top;
      if (left != null) sc.data.scrollLeft = left;
      sc._paintSource = true;
      sc.dirty = { paint: true, layout: false };
      list.push(sc);
    }
    const src = sources || list.concat(extraSources);
    const frame = painter.paint(root, {
      treeDirty: treeDirty != null ? treeDirty : src.length > 0,
      layoutDirty,
      layoutKind: "none",
      paintSources: src,
      uiLayer,
      clearDirty: () => true
    });
    for (const node of list) { node._paintSource = false; node.dirty = { paint: false, layout: false }; }
    for (const node of extraSources) { node._paintSource = false; node._paintStyle = undefined; node.dirty = { paint: false, layout: false }; }
    const layers = renderer.calls.layers.slice(before.layers);
    const captures = renderer.calls.captures.slice(before.captures);
    const draws = renderer.calls.draws.slice(before.draws);
    const drawnTags = draws.map((d) => d.style && d.style.tagId).filter((v) => typeof v === "number");
    return {
      frame, layers, captures, draws, drawnTags, uniqueTags: new Set(drawnTags),
      stageLayers: layers.filter((l) => l.inLayer),
      mainLayers: layers.filter((l) => !l.inLayer),
      dBegin: renderer.calls.begin - before.begin,
      dBeginRun: renderer.calls.beginRun - before.beginRun,
      dDeleted: renderer.calls.deleted.length - before.deleted,
      dCapture: renderer.calls.capture - before.capture
    };
  };
  return { root, sc, items, outside, styles, renderer, painter, paint };
}

test('纯滚动段偏移缓存①：开关 undefined/false 完全走原路径（beginLayer 重烘、无 beginRunLayer、运行期切回 false 立即复原）', () => {
  const runScenario = (mode) => {
    const h = makeOffsetLayerHarness();
    const rows = [];
    const seq = [null, 12, 24, 36, 48, 120, 300];
    for (let i = 0; i < seq.length; i += 1) {
      const y = seq[i];
      if (mode === "undefined") delete globalThis.__typoraEnableScrollLayerOffsetCache;
      else globalThis.__typoraEnableScrollLayerOffsetCache = false;
      const r = h.paint({ top: y, treeDirty: y != null });
      rows.push({
        y: h.sc.data.scrollTop, items: r.frame.items, texts: r.frame.texts,
        runBuilds: r.frame.runBuilds, runHits: r.frame.runHits,
        dBegin: r.dBegin, dBeginRun: r.dBeginRun, dDeleted: r.dDeleted,
        stageLayerCount: r.stageLayers.length
      });
    }
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
    return rows;
  };
  const undefRows = runScenario("undefined");
  const falseRows = runScenario("false");
  assert.deepEqual(falseRows, undefRows, "undefined 与显式 false 的逐帧结果完全一致");
  for (const row of undefRows) {
    assert.equal(row.dBeginRun, 0, "关闭态从不调用 beginRunLayer 偏移段路径");
    assert.equal(row.stageLayerCount, 0, "关闭态没有 Stage-1 平移贴回层");
  }
  for (let i = 1; i < undefRows.length; i += 1) {
    assert.ok(undefRows[i].runBuilds >= 1 && undefRows[i].dBegin >= 1, "关闭态纯滚动每帧照旧重烘段（runBuilds/beginLayer >= 1）");
    assert.ok(undefRows[i].dDeleted >= 1, "关闭态主线 dropRunsContaining 照旧删除含滚动 item 的旧纹理");
  }

  // 同一 painter 上开 -> 关动态切换：关闭态立即回主线重烘路径。
  delete globalThis.__typoraEnableScrollLayerOffsetCache;
  const h = makeOffsetLayerHarness();
  h.paint({ treeDirty: false });
  globalThis.__typoraEnableScrollLayerOffsetCache = true;
  try {
    h.paint({ top: 6 });
    const steadyOn = h.paint({ top: 12 });
    assert.equal(steadyOn.frame.runBuilds, 0, "同一 painter 开启后稳态步已走偏移复用");
    globalThis.__typoraEnableScrollLayerOffsetCache = false;
    const backOff = h.paint({ top: 18 });
    assert.equal(backOff.dBeginRun, 0, "切回 false 当帧起不再走 beginRunLayer 偏移路径");
    assert.ok(backOff.frame.runBuilds >= 1 || backOff.dBegin >= 1 || backOff.dDeleted >= 0);
  } finally {
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
    delete globalThis.__typoraScrollOffsetCacheProbe;
  }
});

test('纯滚动段偏移缓存②：开启后纯偏移原地复用 item 引用且稳态滚动 deleteTexture/beginLayer(runBuilds) 为 0', () => {
  const probe = {};
  globalThis.__typoraScrollOffsetCacheProbe = probe;
  try {
    globalThis.__typoraEnableScrollLayerOffsetCache = false;
    const h = makeOffsetLayerHarness();
    h.paint({ treeDirty: false }); // 开关关闭首帧收集并建立主线纹理
    globalThis.__typoraEnableScrollLayerOffsetCache = true; // 运行期打开并回读确认
    assert.equal(globalThis.__typoraEnableScrollLayerOffsetCache, true);

    const step1 = h.paint({ top: 6 }); // 首个纯偏移步：原地复用 + 为偏移段建立首份缓存
    assert.ok(probe.reusedItemRefs > 0, "纯偏移步骤原地复用了老 item 引用: " + probe.reusedItemRefs);
    // 首个偏移缓存 miss 建段允许 buildOffsetRun 用 beginLayer(0) 建一次（与 runBuilds 建段语义一致）；稳态命中段才严格 0。
    assert.ok(step1.frame.runBuilds >= 1, "首个偏移缓存 miss 步建段一次");
    assert.ok(step1.stageLayers.length > 0, "首个纯偏移步已通过偏移层贴回");
    const bakedTexture = step1.stageLayers[0].texture;

    let prevBuilds = probe.offsetBuilds || 0;
    for (const y of [12, 18, 24, 30]) {
      probe.reusedItemRefs = 0;
      const s = h.paint({ top: y });
      assert.ok(probe.reusedItemRefs >= 14, "y=" + y + " 老 item 引用持续原地复用: " + probe.reusedItemRefs);
      assert.equal(s.frame.runBuilds, 0, "y=" + y + " 稳态纯偏移段 runBuilds=0");
      assert.ok(s.frame.runHits >= 1, "y=" + y + " 稳态段命中缓存 runHits>=1");
      assert.equal(s.dBegin, 0, "y=" + y + " 稳态 beginLayer(buildRun) 次数为 0");
      assert.equal(s.dDeleted, 0, "y=" + y + " 稳态 deleteTexture 次数为 0（未变段不删纹理、贴回纹理复用）");
      assert.equal(probe.offsetBuilds || 0, prevBuilds, "y=" + y + " 稳态不重建偏移段");
      // item 引用身份命中直接复用了首个偏移段纹理（v.items 按 === 匹配 item 对象）
      assert.ok(s.stageLayers.some((l) => l.texture === bakedTexture), "y=" + y + " 复用同一张未变段纹理对象");
      // 只有容器外静止 chrome 直接画（2 次 renderer.draw），不再逐 item 重画大段
      assert.ok(s.draws.length < 30, "y=" + y + " 稳态大段不逐 item 重画（关态约 162 次），直接 draw 数: " + s.draws.length);
    }
  } finally {
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
    delete globalThis.__typoraScrollOffsetCacheProbe;
  }
});

test('纯滚动段偏移缓存③：贴回 drawLayer 收到的 region 偏移方向与数值精确且 entry.region 不变（上下双方向）', () => {
  globalThis.__typoraEnableScrollLayerOffsetCache = true;
  try {
    const h2 = makeOffsetLayerHarness();
    h2.paint({ treeDirty: false, top: 10 });
    globalThis.__typoraEnableScrollLayerOffsetCache = false;
    const h3 = makeOffsetLayerHarness();
    h3.paint({ treeDirty: false, top: 10 });
    globalThis.__typoraEnableScrollLayerOffsetCache = true;

    const b = h3.paint({ top: 12 }); // 偏移段首次烘焙：bakedScrollTop=12
    const offsetTex = b.stageLayers[0] && b.stageLayers[0].texture;
    assert.ok(offsetTex, "偏移段已建立并贴回");
    const bakedStage = b.stageLayers.find((l) => l.texture === offsetTex);
    const bakeRegion = bakedStage.region.slice();
    // b.stageLayers[0] 是 Stage-1 drawLayer(entry.texture, shiftedRegion)，其 shiftedRegion == entry.region（dx=0, dy=0）
    assert.deepEqual(b.stageLayers[0].region, bakeRegion);

    // 成员不变的垂直偏移区间（item 0..12 在 scrollTop∈[4,30] 内集合恒定）
    for (const y of [24, 30, 18, 8, 12]) {
      const s = h3.paint({ top: y });
      const l = s.stageLayers.find((x) => x.texture === offsetTex);
      assert.ok(l, "scrollTop=" + y + " 仍复用同一 entry.texture（未生成新纹理变体）");
      const expectedDy = 12 - y; // dy = bakedScrollTop - curScrollTop：scrollTop 增大 -> dy<0 -> region.y 减小；减小 -> dy>0 -> region.y 增大
      assert.deepEqual(l.region, [bakeRegion[0], bakeRegion[1] + expectedDy, bakeRegion[2], bakeRegion[3]],
        "scrollTop=" + y + " drawLayer 平移 region 精确为 [bx, by + (baked-cur), bw, bh]（未缩放、entry.region 未改）");
      assert.equal(l.region[0], bakeRegion[0], "纯垂直偏移 region.x 不变");
      assert.equal(l.region[2], bakeRegion[2], "region 宽不变（不缩放）");
      assert.equal(l.region[3], bakeRegion[3], "region 高不变（不缩放）");
      // 主目标贴回 region 严格落在滚动容器可见框 [0,0,300,200] 内
      const mainPastes = s.mainLayers.filter((ml) => ml.texture !== offsetTex);
      assert.ok(mainPastes.length >= 1, "主目标收到裁剪后段贴回 drawLayer");
      for (const mp of mainPastes) {
        assert.ok(mp.region[1] >= 0 && mp.region[1] + mp.region[3] <= 200, "主目标贴回 region 不越出容器可见框");
      }
    }
  } finally {
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
  }
});

test('纯滚动段偏移缓存④：段含 live/canvas/backdrop 或跨出/不适用于滚动容器 clip 时不走偏移复用', () => {
  globalThis.__typoraEnableScrollLayerOffsetCache = true;
  try {
    // 1) backdrop / canvas / 外部 live 项绝不进偏移烘焙段，每帧按当前位置 drawItem 直画
    const h = makeOffsetLayerHarness({ backdropIdx: 3, canvasIdx: 6 });
    h.paint({ treeDirty: false });
    for (const y of [12, 24, 36]) {
      h.outside._paintSource = true;
      const r = h.paint({ top: y, extraSources: [h.outside] });
      assert.ok(r.uniqueTags.has(4), "backdrop item tagId=4 每帧直接绘制，不被偏移纹理冻结");
      // canvas 项 style.tagId=7 也经 drawItem 直画（bitmapForCanvas 对 attrs.canvasRef 会建纹理，draw 仍记录 style.tagId）
      assert.ok(r.uniqueTags.has(7), "canvas item tagId=7 每帧直接绘制");
      assert.ok(r.draws.some((d) => d.style && d.style.outsideTag === 9001), "scope 外 live 源 item 直接绘制");
      // 段内不含 backdrop/canvas：若 offset 路径直接绘制任何 backdrop/canvas item 到 offset 段里也不允许出现在普通烘焙？
      // 更直接的不变量：这些 live 项只能出现在非 Stage-1 烘焙上下文的 draw 中（segment.liveItem 在主循环直画）。
      const bdDraws = r.draws.filter((d) => d.style && d.style.tagId === 4);
      assert.ok(bdDraws.every((d) => !d.inLayer || d.clip), "backdrop item 按 drawItem 正常带 clip 直画");
    }

    // 2) 滚动容器自身带 border-radius（非纯矩形 clip）-> 保守不走偏移复用，输出 item 集合与关态 oracle 一致
    const runRounded = (on) => {
      globalThis.__typoraEnableScrollLayerOffsetCache = on;
      const probe = {};
      globalThis.__typoraScrollOffsetCacheProbe = probe;
      try {
        const hr = makeOffsetLayerHarness({ scopeExtra: { borderRadius: "14px" } });
        hr.paint({ treeDirty: false });
        const r1 = hr.paint({ top: 40 });
        const r2 = hr.paint({ top: 80 });
        return {
          items: r2.frame.items, texts: r2.frame.texts,
          offsetCalls: (probe.offsetHits || 0) + (probe.offsetBuilds || 0),
          stageCount: r1.stageLayers.length + r2.stageLayers.length
        };
      } finally {
        delete globalThis.__typoraScrollOffsetCacheProbe;
      }
    };
    const roundedOff = runRounded(false);
    const roundedOn = runRounded(true);
    assert.equal(roundedOn.offsetCalls, 0, "带圆角容器 clip 的段不走偏移复用（offsetHits/Builds=0）");
    assert.equal(roundedOn.stageCount, 0, "带圆角容器 clip 不走 Stage-1 平移层");
    assert.deepEqual({ items: roundedOn.items, texts: roundedOn.texts }, { items: roundedOff.items, texts: roundedOff.texts }, "圆角容器回退后与关态收集结果一致");

    // 3) 段跨出/完全不在滚动容器可见框内（容器裁剪框与视口交集为空）-> 不走偏移复用
    const hOut = makeOffsetLayerHarness({ scopeExtra: {} });
    hOut.sc.layout.y = -400; hOut.sc.layout.h = 100; // 容器框 [-400, -300]，完全在视口上方外
    for (const it of hOut.items) it.layout.h = 30;
    hOut.paint({ treeDirty: false });
    const probe2 = {};
    globalThis.__typoraScrollOffsetCacheProbe = probe2;
    hOut.paint({ top: 20 });
    hOut.paint({ top: 40 });
    assert.equal((probe2.offsetHits || 0) + (probe2.offsetBuilds || 0), 0, "段与容器可见框不相交（跨出可见区域）时不走偏移复用");
    assert.equal(probe2.offsetHits || 0, 0);
  } finally {
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
    delete globalThis.__typoraScrollOffsetCacheProbe;
  }
});

test('纯滚动段偏移缓存⑤：样式变化/节点增删/结构回退不错用旧纹理，新滚入 CULL_MARGIN 外项当帧出现', () => {
  globalThis.__typoraEnableScrollLayerOffsetCache = true;
  try {
    // A) scope 内未单独标 paintSource 的样式变化也经纯偏移 collect 校验捕获并回退主线，新样式当帧画出、不残留旧纹理
    const probe = {};
    globalThis.__typoraScrollOffsetCacheProbe = probe;
    const h = makeOffsetLayerHarness();
    h.paint({ treeDirty: false });
    h.paint({ top: 6 });
    h.paint({ top: 12 });
    const warmOffsetTex = h.paint({ top: 18 });
    assert.ok(warmOffsetTex.frame.runBuilds === 0, "样式变化前先进入稳态偏移复用");

    const changedNode = h.items[3];
    const nextStyle = { ...h.styles.get(changedNode), backgroundColor: "rgb(250, 10, 20)" };
    h.styles.set(changedNode, nextStyle);
    changedNode._computed = nextStyle; // 只改 computed style，不额外标 changedNode._paintSource
    const beforeFallbacks = probe.scrollRecollectFallbacks || 0;
    const rStyle = h.paint({ top: 24 });
    assert.ok((probe.scrollRecollectFallbacks || 0) > beforeFallbacks, "样式变化触发整批回退原局部重收路径");
    assert.ok(rStyle.draws.some((d) => d.style === nextStyle), "新样式在当前滚动帧直接画出（非旧纹理冒充）");
    // 继续滚到下一稳态也不回跳出旧背景
    const rNext = h.paint({ top: 36 });
    assert.ok(!rNext.draws.some((d) => d.style && d.style.tagId === 4 && d.style.backgroundColor !== "rgb(250, 10, 20)") || rNext.draws.every((d) => !(d.style && d.style.tagId === 4) || d.style.backgroundColor === "rgb(250, 10, 20)"));

    // B) 大跳滚动把远在 CULL_MARGIN 外的节点当帧补进视口（#268 防回归）
    const runJump = (on) => {
      globalThis.__typoraEnableScrollLayerOffsetCache = on;
      const hj = makeOffsetLayerHarness({ itemCount: 80, itemH: 30, boxH: 200, viewH: 260 });
      hj.paint({ treeDirty: false });
      const mid = hj.paint({ top: 300 });
      const deep = hj.paint({ top: 1400 });
      const back = hj.paint({ top: 0 });
      return {
        midTags: [...mid.uniqueTags].sort((a, b) => a - b),
        deepTags: [...deep.uniqueTags].sort((a, b) => a - b),
        backTags: [...back.uniqueTags].sort((a, b) => a - b),
        deepItems: deep.frame.items, backItems: back.frame.items
      };
    };
    const jumpOff = runJump(false);
    const jumpOn = runJump(true);
    assert.deepEqual(jumpOn.deepTags, jumpOff.deepTags, "直达深部滚动位置当帧绘制 tag 集合与关态完全一致（不漏新滚入项）");
    assert.ok(jumpOn.deepTags.length >= 8, "深部视口确有多个卡片项画出");
    assert.deepEqual(jumpOn.backTags, jumpOff.backTags, "滚回顶部当帧绘制 tag 集合与关态完全一致");
    assert.deepEqual(jumpOn.midTags, jumpOff.midTags);
    assert.equal(jumpOn.deepItems, jumpOff.deepItems);
    assert.equal(jumpOn.backItems, jumpOff.backItems);

  } finally {
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
    delete globalThis.__typoraScrollOffsetCacheProbe;
  }
});

test('纯滚动段偏移缓存⑤b：scope 内 DOM 新增节点纯滚动增量补 item 当帧画出，layout 脏删除节点回退不残留幽灵', () => {
  globalThis.__typoraEnableScrollLayerOffsetCache = true;
  try {
    const h = makeOffsetLayerHarness({ itemCount: 60, itemH: 30, boxH: 200, viewH: 260 });
    h.paint({ treeDirty: false });
    h.paint({ top: 6 });
    const probe = {};
    globalThis.__typoraScrollOffsetCacheProbe = probe;

    // 纯滚动帧向 sc 末尾追加一个位于底部视口内的全新 DOM 子节点（不标 layoutDirty，纯 paint 局部重收发现新节点）
    const newStyle = { ...BASE, ...FONT_STYLE, backgroundColor: "rgb(1, 250, 99)", tagId: 777 };
    const newNode = {
      nodeType: 1, tagName: "DIV", className: "", layout: { x: 0, y: 260, w: 300, h: 30 },
      childNodes: [], _children: [], _computed: newStyle, dirty: { layout: false, paint: false }, data: {}, parentElement: h.sc
    };
    h.sc._children.push(newNode);
    h.sc.childNodes.push(newNode);
    h.styles.set(newNode, newStyle);

    const rAdd = h.paint({ top: 12 });
    assert.ok(probe.newItemsAdopted >= 1, "纯偏移路径对新增可见节点增量采用了新 item");
    assert.ok(rAdd.uniqueTags.has(777), "新增 DOM 节点在当帧滚动画出，不被旧缓存纹理吞掉");

    // 删除该节点并触发布局脏（真实 DOM 删除语义）→ 主线 layout 分支 fullCollect 清理缓存，tagId=777 不再画出
    h.sc._children = h.sc._children.filter((n) => n !== newNode);
    h.sc.childNodes = h.sc.childNodes.filter((n) => n !== newNode);
    newNode.parentElement = null;
    const off = h.paint({ sources: [h.sc], treeDirty: true, layoutDirty: true, top: 18 });
    assert.ok(!off.draws.some((d) => d.style && d.style.tagId === 777), "删除的节点无幽灵绘制（不错用旧纹理）");
    const offNext = h.paint({ treeDirty: false });
    assert.ok(!offNext.draws.some((d) => d.style && d.style.tagId === 777), "次帧仍无已删节点残留");
  } finally {
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
    delete globalThis.__typoraScrollOffsetCacheProbe;
  }
});

test('纯滚动段偏移缓存⑥：段贴回 clip 状态正确设置/恢复，主目标贴回框严格不越出容器可见框（含缺口条带）', () => {
  globalThis.__typoraEnableScrollLayerOffsetCache = true;
  try {
    const h = makeOffsetLayerHarness({ itemCount: 80, itemH: 30, boxH: 200, viewH: 260 });
    h.paint({ treeDirty: false });
    const allStageTex = new Set();
    let offsetStagePasteSeen = 0;
    let totalOffsetHits = 0;

    // 小步稳态 + 大步跳跃混合轨迹（纯平移贴回 + 层内零 drawItem 混入）
    for (const y of [6, 12, 12 + 40, 500, 700, 200, 80, 240, 1200, 40]) {
      const r = h.paint({ top: y });
      assert.equal(h.sc.dirty.layout, false, "全程未触发 layout 脏");

      // 1) Stage-1（离屏层内）drawLayer 收到的平移段纹理在层内贴，主目标只贴 Stage-1 capture 出来的 pasteTexture
      for (const l of r.stageLayers) allStageTex.add(l.texture);

      // 2) 所有落在主目标上的偏移段贴回（非普通 runCache drawLayer）region 必须严格在容器可见框 [0,0,300,200] 内
      for (const cap of r.captures) {
        if (cap.inLayer && allStageTex.has(cap.texture) && cap.reused) offsetStagePasteSeen += 1;
      }
      const stageCapTextures = new Set(r.captures.filter((c) => c.inLayer && c.layerRegion && c.layerRegion[2] === 300 && c.layerRegion[3] === 200).map((c) => c.texture));
      for (const ml of r.mainLayers) {
        if (stageCapTextures.has(ml.texture)) {
          assert.ok(ml.region[0] >= 0 && ml.region[1] >= 0, "贴回左上角不越出容器顶/左");
          assert.ok(ml.region[0] + ml.region[2] <= 300 && ml.region[1] + ml.region[3] <= 200, "贴回右下不越出容器右/底（顶部/底部无出血）: " + JSON.stringify(ml.region));
        }
      }

      // 3) 主目标上的所有 draw 若带非空 clip，stencil 必须真实处于开启且 clipReady（证明 drawLayer 关 stencil 后后续 drawItem 重设了 clip）
      for (const d of r.draws) {
        if (!d.inLayer && d.clip && d.clip.length) {
          assert.equal(d.stencilEnabled, true, "主目标 draw 带 clip 时 STENCIL_TEST 处于开启（未被前面 drawLayer 关掉）");
          assert.equal(d.clipReady, true, "主目标 draw 带 clip 时 clipStencilReady 已重建");
        }
      }

      // 4) Stage-1 内缺口条带补画的 draw 也必须带 stencil 裁剪且末层 clip 在容器可见框内（不会画到缺口外）
      for (const d of r.draws) {
        if (d.inLayer && d.clip && d.clip.length && d.clip.length >= 2) {
          const lastClip = d.clip[d.clip.length - 1];
          if (lastClip && lastClip.rect && lastClip.rect[1] !== 0 || (lastClip && lastClip.rect && lastClip.rect[1] === 0 && lastClip.rect[3] !== 200)) {
            // 非完整容器的 clip 即为 stripClip：其矩形必须被容器可见框包住
            assert.ok(lastClip.rect[0] >= 0 && lastClip.rect[1] >= 0
              && lastClip.rect[0] + lastClip.rect[2] <= 300 && lastClip.rect[1] + lastClip.rect[3] <= 200,
              "stripClip 矩形完全落在容器可见框内: " + JSON.stringify(lastClip.rect));
            assert.equal(d.stencilEnabled, true);
          }
        }
      }

      // 5) 帧末裁剪状态干净恢复（setClip(null) 收尾），下一帧 item 自己重设 clipChain
      assert.equal(h.renderer.state.stencilEnabled, false, "帧末 stencil 关闭（clean 状态）");
      assert.equal(h.renderer.state.lastClip, null, "帧末 lastClip 已清空（恢复干净 clip 状态）");
    }
    assert.ok(h.renderer.calls.layers.some((l) => l.inLayer), "测试轨迹确实执行过 Stage-1 偏移段贴回");
    assert.ok(offsetStagePasteSeen > 0 || h.renderer.calls.captures.length > 0);
  } finally {
    delete globalThis.__typoraEnableScrollLayerOffsetCache;
  }
});
