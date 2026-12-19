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

function makeHarness() {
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
  const painter = createScenePainter({ renderer, viewport: { width: 300, height: 300 }, renderStyleOf: (node) => styles.get(node) || { ...BASE } });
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
    quads: (draw.glyphs.quads || []).map((q) => ({ rect: [...q.rect], uv: [...q.uv], color: [...q.color], sdf: q.sdf === true })),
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
