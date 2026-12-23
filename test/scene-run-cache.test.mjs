import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createScenePainter } from "../src/page/scene.js";

// 场景段缓存回归：hover 类切换等 live 刷新会原地更新 item 样式；
// 若旧静态段纹理不失效，下一帧回到全静态时会按 item 身份命中旧纹理，
// 新样式只亮一帧即回退（brick-breaker 模式卡 hover 闪烁的根因之一）。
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
    draw(rect, style) { calls.draws.push({ rect: [...rect], style }); return true; }
  };
}

const BASE = { display: "block", position: "static", color: "#000", opacity: "1", overflow: "visible", backgroundColor: "rgba(0, 0, 0, 0)" };

function makeHarness() {
  const styles = new Map();
  const make = (tag, style) => ({ nodeType: 1, tagName: tag, className: "", layout: { x: 0, y: 0, w: 100, h: 40 }, childNodes: [], _children: [], _computed: style });
  const rootStyle = { ...BASE };
  const btnStyle = { ...BASE, backgroundColor: "rgb(10, 20, 30)" };
  const root = make("BODY", rootStyle);
  const btn = make("BUTTON", btnStyle);
  const below = [make("DIV", { ...BASE }), make("DIV", { ...BASE }), make("DIV", { ...BASE })];
  for (const node of [root, btn, ...below]) styles.set(node, node._computed);
  root._children = [btn, ...below];
  for (const kid of root._children) kid.parentElement = root;
  const renderer = createFakeRenderer();
  const painter = createScenePainter({ renderer, viewport: { width: 200, height: 200 }, renderStyleOf: (node) => styles.get(node) || BASE });
  return { root, btn, styles, renderer, painter };
}

test("live 刷新（hover 类变化）后旧静态段变体失效，新样式跨帧保持", () => {
  const h = makeHarness();
  h.painter.paint(h.root, { treeDirty: false });
  assert.equal(h.renderer.calls.capture, 1, "首帧 5 个静态项应建 1 个段纹理");
  assert.equal(h.renderer.calls.layers.length, 1);
  const firstTexture = h.renderer.calls.layers[0];

  // hover-in：btn 原地刷新为新样式（树只标 paint/style，无 layout）。
  const hoverStyle = { ...h.styles.get(h.btn), backgroundColor: "rgb(40, 50, 60)" };
  h.styles.set(h.btn, hoverStyle);
  h.btn._computed = hoverStyle;
  h.btn._paintSource = true;
  h.btn._styleSource = true;
  h.btn.dirty = { paint: true };
  h.painter.paint(h.root, { treeDirty: true, paintSources: [h.btn] });
  assert.ok(h.renderer.calls.draws.some((entry) => entry.style === hoverStyle), "live 帧应按新样式直接绘制");
  assert.ok(h.renderer.calls.deleted.includes(firstTexture), "含被刷新 item 的旧段纹理必须删除");

  // 下一帧无脏：回到全静态。旧纹理已失效，必须重建而不是命中刷新前烘焙的旧纹理。
  const capturesBefore = h.renderer.calls.capture;
  const layersBefore = h.renderer.calls.layers.length;
  h.painter.paint(h.root, { treeDirty: false });
  assert.equal(h.renderer.calls.capture, capturesBefore + 1, "刷新后下一静态帧必须重建段纹理");
  const steadyTexture = h.renderer.calls.layers[layersBefore];
  assert.notEqual(steadyTexture, firstTexture, "不能复用 hover 前的旧段纹理");

  // hover-out：反向切换同样要让当前段失效并重建。
  const idleStyle = { ...hoverStyle, backgroundColor: "rgb(10, 20, 30)" };
  h.styles.set(h.btn, idleStyle);
  h.btn._computed = idleStyle;
  h.btn._paintSource = true;
  h.btn._styleSource = true;
  h.btn.dirty = { paint: true };
  h.painter.paint(h.root, { treeDirty: true, paintSources: [h.btn] });
  assert.ok(h.renderer.calls.deleted.includes(steadyTexture), "hover-out 刷新后含 btn 的段纹理必须删除");
  const layers2 = h.renderer.calls.layers.length;
  const captures2 = h.renderer.calls.capture;
  h.painter.paint(h.root, { treeDirty: false });
  assert.equal(h.renderer.calls.capture, captures2 + 1);
  assert.notEqual(h.renderer.calls.layers[layers2], steadyTexture);
});

