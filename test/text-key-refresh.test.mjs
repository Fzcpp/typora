import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createScenePainter } from "../src/page/scene.js";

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
