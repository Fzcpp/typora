import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createScenePainter } from "../src/page/scene.js";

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
  return {
    calls,
    clear() {}, present() {}, setClip() {}, updateTexture() {}, updateTextureRegion() {}, setBackgroundImages() {},
    createTexture() { textureSeq += 1; return { id: textureSeq }; },
    deleteTexture(texture) { if (texture) calls.deleted.push(texture.id); },
    backdropBlur() { return false; },
    beginLayer() { calls.begin += 1; },
    captureLayer() { calls.capture += 1; textureSeq += 1; return { id: textureSeq }; },
    endLayer() { calls.end += 1; },
    drawLayer(texture) { calls.layers.push(texture ? texture.id : 0); },
    draw(rect, style, bitmap, content, transform, glyphs) { calls.draws.push({ rect: [...rect], style, glyphs: glyphs || null }); return true; }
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
