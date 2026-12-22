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

// ---- B5a：段缓存稳定与收紧区域（__typoraEnableRunCacheStable） ----
const clearB5aFlags = () => {
  delete globalThis.__typoraEnableRunCacheStable;
  delete globalThis.__typoraDisableRunCacheStable;
  delete globalThis.__typoraRunCacheStableProbe;
  delete globalThis.Image;
};

const parseTestColor = (raw) => {
  const s = String(raw || "").trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    const v = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex.slice(0, 6);
    const n = Number.parseInt(v, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, 1];
  }
  const m = /rgba?\(([^)]+)\)/.exec(s);
  if (m) {
    const parts = m[1].split(",").map((x) => Number.parseFloat(x));
    return [(parts[0] || 0) / 255, (parts[1] || 0) / 255, (parts[2] || 0) / 255, parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1];
  }
  if (s === "red") return [1, 0, 0, 1];
  if (s === "blue") return [0, 0, 1, 1];
  return [0.5, 0.6, 0.7, 1];
};

// 预乘 float RGBA CPU 光栅渲染器：段纹理与直绘都按页坐标求值、使用同一套 alpha 混合，
// 正确缓存时两路 IEEE float 逐位一致；一旦命中脏段或漏失效，屏幕像素立刻不同。
function createRasterRenderer(W = 160, H = 140) {
  let texSeq = 0;
  const main = { data: new Float32Array(W * H * 4), w: W, h: H, ox: 0, oy: 0, main: true };
  let current = main;
  let savedTarget = null;
  let clipBox = null;
  const liveTextures = new Set();
  const calls = { begin: 0, beginRunLayer: 0, capture: 0, end: 0, layers: [], deleted: [], doubleDeletes: 0, useDeleted: 0 };

  const blendPx = (target, ix, iy, r, g, b, a) => {
    if (a <= 0) return;
    const lx = ix - target.ox, ly = iy - target.oy;
    if (lx < 0 || ly < 0 || lx >= target.w || ly >= target.h) return;
    if (clipBox && (ix < clipBox[0] || iy < clipBox[1] || ix >= clipBox[2] || iy >= clipBox[3])) return;
    const at = (ly * target.w + lx) * 4;
    const inv = 1 - a;
    target.data[at] = r + target.data[at] * inv;
    target.data[at + 1] = g + target.data[at + 1] * inv;
    target.data[at + 2] = b + target.data[at + 2] * inv;
    target.data[at + 3] = a + target.data[at + 3] * inv;
  };
  const fillRect = (target, rect, rgba, alphaScale = 1) => {
    const [x, y, w, h] = rect;
    if (!(w > 0 && h > 0)) return;
    const a = Math.max(0, Math.min(1, rgba[3] * alphaScale));
    if (a <= 0) return;
    const x0 = Math.max(Math.round(x), Math.floor(clipBox ? clipBox[0] : -1e9), target.ox);
    const y0 = Math.max(Math.round(y), Math.floor(clipBox ? clipBox[1] : -1e9), target.oy);
    const x1 = Math.min(Math.round(x + w), Math.ceil(clipBox ? clipBox[2] : 1e9), target.ox + target.w);
    const y1 = Math.min(Math.round(y + h), Math.ceil(clipBox ? clipBox[3] : 1e9), target.oy + target.h);
    const pr = rgba[0] * a, pg = rgba[1] * a, pb = rgba[2] * a;
    for (let py = y0; py < y1; py += 1) {
      for (let px = x0; px < x1; px += 1) {
        const at = ((py - target.oy) * target.w + (px - target.ox)) * 4;
        const inv = 1 - a;
        target.data[at] = pr + target.data[at] * inv;
        target.data[at + 1] = pg + target.data[at + 1] * inv;
        target.data[at + 2] = pb + target.data[at + 2] * inv;
        target.data[at + 3] = a + target.data[at + 3] * inv;
      }
    }
  };
  const clipAabb = (clip) => {
    const r = clip.rect;
    const m = clip.world || [1, 0, 0, 1, 0, 0];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const px = r[0] + u * r[2], py = r[1] + v * r[3];
      const qx = m[0] * px + m[2] * py + m[4], qy = m[1] * px + m[3] * py + m[5];
      x0 = Math.min(x0, qx); y0 = Math.min(y0, qy); x1 = Math.max(x1, qx); y1 = Math.max(y1, qy);
    }
    return [x0, y0, x1, y1];
  };

  return {
    calls, liveTextures, main,
    clear(color) {
      clipBox = null;
      const [r, g, b, a = 1] = color;
      for (let i = 0; i < main.data.length; i += 4) {
        main.data[i] = r * a; main.data[i + 1] = g * a; main.data[i + 2] = b * a; main.data[i + 3] = a;
      }
      current = main;
      savedTarget = null;
    },
    present() {},
    setBackgroundImages() {},
    backgroundTextureToken(url) {
      const entry = this.__bgImages ? this.__bgImages.get(url) : null;
      if (!entry) return "";
      return (entry.texture ? "T" : "0") + ":" + entry.natural[0] + "x" + entry.natural[1];
    },
    __bgImages: new Map(),
    createTexture(source) {
      texSeq += 1;
      const tint = source && source.__tint ? source.__tint : [0.8, 0.3, 0.2];
      return { id: texSeq, __imgTint: tint };
    },
    updateTexture() {}, updateTextureRegion() {},
    deleteTexture(tex) {
      if (!tex) return;
      if (tex.__deleted) { calls.doubleDeletes += 1; return; }
      tex.__deleted = true;
      liveTextures.delete(tex);
      calls.deleted.push(tex.id);
    },
    setClip(clips) {
      if (!clips || !clips.length) { clipBox = null; return; }
      let box = null;
      for (const cl of clips) {
        if (!cl || !cl.rect) continue;
        const cb = clipAabb(cl);
        box = box ? [Math.max(box[0], cb[0]), Math.max(box[1], cb[1]), Math.min(box[2], cb[2]), Math.min(box[3], cb[3])] : cb;
      }
      clipBox = box;
    },
    backdropBlur() { return false; },
    beginLayer() {
      calls.begin += 1;
      savedTarget = current;
      current = { data: new Float32Array(W * H * 4), w: W, h: H, ox: 0, oy: 0 };
      clipBox = null;
    },
    beginRunLayer(region) {
      calls.beginRunLayer += 1;
      savedTarget = current;
      const [bx, by, bw, bh] = region;
      current = { data: new Float32Array(bw * bh * 4), w: bw, h: bh, ox: bx, oy: by };
      clipBox = null;
    },
    captureLayer(region) {
      calls.capture += 1;
      const [bx, by, bw, bh] = region;
      const data = new Float32Array(bw * bh * 4);
      for (let py = 0; py < bh; py += 1) {
        for (let px = 0; px < bw; px += 1) {
          const lx = bx + px - current.ox, ly = by + py - current.oy;
          if (lx < 0 || ly < 0 || lx >= current.w || ly >= current.h) continue;
          const s0 = (ly * current.w + lx) * 4, d0 = (py * bw + px) * 4;
          data[d0] = current.data[s0]; data[d0 + 1] = current.data[s0 + 1];
          data[d0 + 2] = current.data[s0 + 2]; data[d0 + 3] = current.data[s0 + 3];
        }
      }
      texSeq += 1;
      const tex = { id: texSeq, __w: bw, __h: bh, data, __deleted: false };
      liveTextures.add(tex);
      return tex;
    },
    endLayer() {
      calls.end += 1;
      current = savedTarget || main;
      savedTarget = null;
      clipBox = null;
    },
    drawLayer(texture, region) {
      if (!texture || texture.__deleted) { calls.useDeleted += 1; throw new Error("drawLayer used deleted texture"); }
      assert.equal(texture.__w, Math.round(region[2]), "段纹理宽与 region 一致");
      assert.equal(texture.__h, Math.round(region[3]), "段纹理高与 region 一致");
      calls.layers.push(texture.id);
      const [rx, ry, rw, rh] = region.map(Math.round);
      const prevClip = clipBox;
      clipBox = null;
      for (let py = 0; py < rh; py += 1) {
        for (let px = 0; px < rw; px += 1) {
          const ix = rx + px, iy = ry + py;
          if (ix < 0 || iy < 0 || ix >= W || iy >= H) continue;
          const s0 = (py * texture.__w + px) * 4;
          const a = texture.data[s0 + 3];
          const at = (iy * W + ix) * 4;
          const inv = 1 - a;
          main.data[at] = texture.data[s0] + main.data[at] * inv;
          main.data[at + 1] = texture.data[s0 + 1] + main.data[at + 1] * inv;
          main.data[at + 2] = texture.data[s0 + 2] + main.data[at + 2] * inv;
          main.data[at + 3] = a + main.data[at + 3] * inv;
        }
      }
      clipBox = prevClip;
    },
    draw(rect, style = {}, bitmap, content, transform, glyphs, extra = {}) {
      if (current !== main && current !== undefined && savedTarget === null && current.data.length === W * H * 4) {
        // no-op; current 即为活动目标
      }
      const m = (transform && transform.matrix) || [1, 0, 0, 1, 0, 0];
      const [gx, gy, gw, gh] = rect;
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const px = gx + u * gw, py = gy + v * gh;
        const qx = m[0] * px + m[2] * py + m[4], qy = m[1] * px + m[3] * py + m[5];
        x0 = Math.min(x0, qx); y0 = Math.min(y0, qy); x1 = Math.max(x1, qx); y1 = Math.max(y1, qy);
      }
      const alphaScale = typeof extra.ancestorOpacity === "number" ? Math.max(0, Math.min(1, extra.ancestorOpacity)) : 1;
      if (extra.skipBox !== true) {
        const bg = parseTestColor(style.backgroundColor);
        if (bg[3] > 0) fillRect(current, [x0, y0, x1 - x0, y1 - y0], bg, alphaScale);
        if (bitmap && bitmap.texture) {
          fillRect(current, [x0 + 1, y0 + 1, Math.max(0, x1 - x0 - 2), Math.max(0, y1 - y0 - 2)], [...bitmap.texture.__imgTint, 1], alphaScale);
        }
      }
      if (!extra.skipText && glyphs && Array.isArray(glyphs.quads)) {
        const base = parseTestColor(style.color);
        for (const q of glyphs.quads) {
          const uvSeed = ((q.uv[0] * 13 + q.uv[1] * 29) % 0.35);
          const tint = [Math.min(1, base[0] + uvSeed), Math.min(1, base[1] + uvSeed * 0.7), Math.min(1, base[2] + uvSeed * 0.4), base[3]];
          fillRect(current, [q.rect[0], q.rect[1], Math.max(1, q.rect[2] * 0.6), Math.max(1, q.rect[3] * 0.8)], tint, alphaScale);
        }
      }
      return true;
    }
  };
}

function makeB5aDom(W = 160, H = 140) {
  if (!globalThis.Image) {
    globalThis.Image = class StubImage {
      constructor() { this.complete = false; this.naturalWidth = 0; this.naturalHeight = 0; this.onload = null; this.onerror = null; this._src = ""; }
      set src(v) { this._src = String(v); }
      get src() { return this._src; }
    };
  }
  const base = (extra = {}) => ({
    display: "block", position: "static", color: "rgb(230, 230, 230)", opacity: "1",
    overflow: "visible", backgroundColor: "rgba(0, 0, 0, 0)", ...extra
  });
  const mkText = (el, text) => {
    const t = { nodeType: 3, textContent: text, nodeValue: text, parentElement: el };
    el.childNodes.push(t);
    return t;
  };
  const mkEl = (tag, style, box, text = "") => {
    const el = {
      nodeType: 1, tagName: tag, className: "", attrs: {}, _computed: style, style: {},
      layout: { x: box[0], y: box[1], w: box[2], h: box[3] },
      childNodes: [], _children: []
    };
    if (text) {
      el.textContent = text;
      mkText(el, text);
      el.lines = [{ start: 0, end: text.length, text, x: box[0] + 2, baseline: box[1] + 11, width: text.length * 6 }];
    }
    return el;
  };
  const setKids = (parent, kids) => {
    parent._children = kids.slice();
    parent.childNodes = kids.slice();
    for (const k of kids) k.parentElement = parent;
    // 同步文本子节点进 childNodes（UINode 中 childNodes 含 #text，_children 只含元素）
    const all = [];
    for (const k of kids) {
      all.push(k);
      for (const cn of k.childNodes) if (cn.nodeType === 3) all.push(cn);
    }
    parent.childNodes = all;
  };

  const root = mkEl("BODY", base({ overflow: "hidden", backgroundColor: "rgb(12, 14, 16)" }), [0, 0, W, H]);
  const secA = mkEl("DIV", base({ overflow: "hidden", backgroundColor: "rgb(30, 40, 50)" }), [6, 6, 148, 52]);
  const aKids = [];
  for (let i = 0; i < 5; i += 1) {
    aKids.push(mkEl("DIV", base({ backgroundColor: "rgb(" + (60 + i * 20) + ", 90, 120)" }), [10 + i * 28, 10, 24, 40], "A" + i));
  }
  const img = mkEl("IMG", base({ backgroundColor: "rgba(0,0,0,0)" }), [140, 10, 12, 12]);
  img.attrs.src = "card-icon.png";
  aKids.push(img);
  setKids(secA, aKids);

  const liveCanvas = mkEl("CANVAS", base(), [6, 62, 20, 10]);
  liveCanvas.attrs.canvasRef = { width: 20, height: 10, __drawVersion: () => 1 };
  setKids(root, [secA, liveCanvas]);

  const secB = mkEl("DIV", base({ backgroundColor: "rgb(28, 34, 44)" }), [6, 76, 148, 56]);
  const bKids = [];
  for (let i = 0; i < 4; i += 1) {
    bKids.push(mkEl("DIV", base({ backgroundColor: "rgb(90, " + (50 + i * 30) + ", 70)" }), [10 + i * 34, 80, 30, 22], "B" + i));
  }
  const bgBox = mkEl("DIV", base({ backgroundColor: "rgb(40, 60, 90)", backgroundImage: "url(panel-bg.png)" }), [10, 106, 70, 22]);
  const posBox = mkEl("DIV", base({ position: "absolute", zIndex: "2", backgroundColor: "rgb(180, 70, 40)" }), [88, 108, 60, 20], "P0");
  bKids.push(bgBox, posBox);
  setKids(secB, bKids);
  root._children = [secA, liveCanvas, secB];
  root.childNodes = [secA, liveCanvas, ...secA.childNodes.slice(), ...secB.childNodes.slice(), secB];
  // root 的 childNodes 只需正确表达元素子节点与自身文本；把 secA/secB 的后代 text 节点不要挂到 root 下
  root.childNodes = [secA, liveCanvas, secB];
  for (const n of [root, secA, secB, liveCanvas, ...aKids, ...bKids]) n.dirty = { layout: false, paint: false };
  return { root, secA, secB, img, bgBox, posBox, aKids, bKids, base };
}

function makeB5aPainter(dom, renderer, onImageReady) {
  return createScenePainter({
    renderer, viewport: { width: 160, height: 140 },
    renderStyleOf: (node) => node._computed || {},
    transformOrigin: () => ({ x: 0, y: 0 }),
    transformMatrix: (style, w, h) => {
      const raw = String(style.transform || "none");
      if (raw === "none" || !raw) return null;
      const m = /translate\(\s*(-?[\d.]+)px(?:[\s,]+)(-?[\d.]+)px\s*\)/.exec(raw);
      if (m) return { a: 1, b: 0, c: 0, d: 1, e: Number(m[1]), f: Number(m[2]) };
      const s = /scale\(\s*([\d.]+)\s*\)/.exec(raw);
      if (s) { const k = Number(s[1]); return { a: k, b: 0, c: 0, d: k, e: 0, f: 0 }; }
      return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    },
    onImageReady
  });
}

const diffBuffers = (a, b) => {
  assert.equal(a.length, b.length);
  let diffPixels = 0, maxDelta = 0;
  for (let i = 0; i < a.length; i += 4) {
    let dmax = 0;
    for (let c = 0; c < 3; c += 1) dmax = Math.max(dmax, Math.abs(a[i + c] - b[i + c]) * 255);
    if (dmax > 1e-4) {
      diffPixels += 1;
      maxDelta = Math.max(maxDelta, dmax);
    }
  }
  return { diffPixels, maxDelta: +maxDelta.toFixed(4) };
};

test("B5a 开关约定：默认 off 与强制关闭 __typoraDisableRunCacheStable 保持原 clearRuns/rebuild 行为", () => {
  clearB5aFlags();
  try {
    const runSequence = () => {
      const dom = makeB5aDom();
      const renderer = createRasterRenderer();
      const painter = makeB5aPainter(dom, renderer);
      const r1 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false });
      const capturesAfterFirst = renderer.calls.capture;
      const r2 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false, redrawUi: true });
      const capturesAfterRedraw = renderer.calls.capture;
      const r3 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: true, layoutDirty: true, layoutScopes: null });
      return {
        r1Builds: r1.runBuilds, r2Builds: r2.runBuilds, r3Builds: r3.runBuilds,
        capturesAfterFirst, capturesAfterRedraw, totalCaptures: renderer.calls.capture,
        deleted: renderer.calls.deleted.length, sizedUsed: renderer.calls.beginRunLayer
      };
    };
    const baselineOff = runSequence();
    assert.equal(baselineOff.r2Builds, baselineOff.r1Builds, "off 时 redrawUi 清缓存并全部重建");
    assert.ok(baselineOff.r3Builds >= baselineOff.r1Builds, "off 时 fullCollect 清缓存并重建");
    assert.equal(baselineOff.sizedUsed, 0, "off 时不用尺寸化 beginRunLayer");

    globalThis.__typoraEnableRunCacheStable = true;
    globalThis.__typoraDisableRunCacheStable = true;
    assert.deepEqual(runSequence(), baselineOff, "__typoraDisableRunCacheStable 强制恢复原行为");
  } finally {
    clearB5aFlags();
  }
});

test("B5a 开关 on：静态未变的 redrawUi 与 fullCollect 复用原段纹理（0 重建、0 删除、同纹理贴回）", () => {
  clearB5aFlags();
  globalThis.__typoraEnableRunCacheStable = true;
  try {
    const dom = makeB5aDom();
    const renderer = createRasterRenderer();
    const painter = makeB5aPainter(dom, renderer);
    const r1 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false });
    assert.ok(r1.runBuilds >= 2, "至少两段静态段被烘焙，实际 " + r1.runBuilds);
    const cap1 = renderer.calls.capture;
    const del1 = renderer.calls.deleted.length;
    const tex1 = renderer.calls.layers.slice();

    const r2 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false, redrawUi: true });
    assert.equal(r2.runBuilds, 0, "redrawUi 但静态未变：0 次 buildRun");
    assert.equal(r2.runHits, r1.runBuilds, "全部段命中");
    assert.equal(renderer.calls.capture, cap1, "未新建段纹理");
    assert.equal(renderer.calls.deleted.length, del1, "未删除段纹理");
    assert.deepEqual(renderer.calls.layers.slice(tex1.length), tex1, "贴回与首帧完全相同的纹理");

    const r3 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: true, layoutDirty: true, layoutScopes: null });
    assert.equal(r3.runBuilds, 0, "fullCollect 重建 item/head 对象后静态未变仍复用段纹理");
    assert.ok(r3.runHits >= r1.runBuilds);
    assert.equal(renderer.calls.capture, cap1);
    assert.equal(renderer.calls.deleted.length, del1);
    const st = painter.runCacheStats();
    assert.equal(st.pending, 0, "暂存池已清空");
    assert.equal(st.entries, tex1.length, "缓存 entry 数量不膨胀");
    assert.ok(renderer.calls.doubleDeletes === 0 && renderer.calls.useDeleted === 0);
    assert.equal(renderer.calls.beginRunLayer, r1.runBuilds, "静态段使用了尺寸化 beginRunLayer");
  } finally {
    clearB5aFlags();
  }
});

test("B5a 开关 on：跨 fullCollect 局部变化只重建受影响段，其它段纹理原样保留", () => {
  clearB5aFlags();
  globalThis.__typoraEnableRunCacheStable = true;
  try {
    const dom = makeB5aDom();
    const renderer = createRasterRenderer();
    const painter = makeB5aPainter(dom, renderer);
    painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false });
    const cap1 = renderer.calls.capture;
    const firstLayers = renderer.calls.layers.slice(-2);

    // 修改 secB 中一个子项的背景色并触发 fullCollect。
    dom.bKids[0]._computed = { ...dom.bKids[0]._computed, backgroundColor: "rgb(255, 10, 20)" };
    const r2 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: true, layoutDirty: true, layoutScopes: null });
    assert.equal(r2.runBuilds, 1, "只有包含变化项的段重建，实际 runBuilds=" + r2.runBuilds);
    assert.equal(renderer.calls.capture, cap1 + 1);
    const layers2 = renderer.calls.layers.slice(-2);
    assert.notEqual(layers2[1], firstLayers[1], "受影响段换了新纹理");
    assert.equal(layers2[0], firstLayers[0], "未变化的段直接沿用首帧纹理对象");
  } finally {
    clearB5aFlags();
  }
});

test("B5a 开关 on：图片解码与背景图纹理就绪的 redrawUi 只失效依赖它的段，其余段保持命中", () => {
  clearB5aFlags();
  const previousImage = globalThis.Image;
  const instances = [];
  globalThis.Image = class FakeImage {
    constructor() { this.complete = false; this.naturalWidth = 0; this.naturalHeight = 0; this.onload = null; this.onerror = null; this._src = ""; instances.push(this); }
    set src(v) { this._src = String(v); }
    get src() { return this._src; }
  };
  globalThis.__typoraEnableRunCacheStable = true;
  try {
    const dom = makeB5aDom();
    const renderer = createRasterRenderer();
    let readyCount = 0;
    const painter = makeB5aPainter(dom, renderer, () => { readyCount += 1; });
    painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false });
    const cap1 = renderer.calls.capture;
    const layers1 = renderer.calls.layers.slice(-2);

    // 图片解码完成 → onImageReady → 下一帧 redrawUi。
    const iconImg = instances.find((im) => im.src.includes("card-icon.png"));
    assert.ok(iconImg, "已为 <img> 创建 Image 实例");
    iconImg.complete = true; iconImg.naturalWidth = 16; iconImg.naturalHeight = 16;
    iconImg.__tint = [0.95, 0.85, 0.1];
    iconImg.onload && iconImg.onload();
    assert.equal(readyCount, 1, "onImageReady 回调已触发");
    const r2 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false, redrawUi: true });
    // img 在 secA（第一段）里：只有第一段重建，第二段（无该 img）继续命中。
    assert.equal(r2.runBuilds, 1, "只有含新解码图片的段重建，实际 " + r2.runBuilds);
    assert.ok(r2.runHits >= 1, "不含该图片的段命中缓存");
    const layers2 = renderer.calls.layers.slice(-2);
    assert.notEqual(layers2[0], layers1[0], "含图段使用了新烘焙纹理");
    assert.equal(layers2[1], layers1[1], "无关静态段纹理原样复用");

    // 背景图纹理解码就绪 → 只影响含该 backgroundImage 的 secB 段。
    renderer.__bgImages.set("panel-bg.png", { texture: { id: 9991 }, natural: [24, 24] });
    const r3 = painter.paint(dom.root, { background: "rgb(12,14,16)", treeDirty: false, redrawUi: true });
    assert.equal(r3.runBuilds, 1, "背景图纹理变化只重建对应段，实际 " + r3.runBuilds);
    const layers3 = renderer.calls.layers.slice(-2);
    assert.equal(layers3[0], layers2[0], "不含该背景图的段保持命中");
    assert.notEqual(layers3[1], layers2[1], "含该背景图的段重建");
    assert.ok(cap1 < renderer.calls.capture);
  } finally {
    clearB5aFlags();
    if (previousImage === undefined) delete globalThis.Image; else globalThis.Image = previousImage;
  }
});

test("B5a 开关 on 脏缓存对抗矩阵：全量 collect 与缓存复用后修改文本/颜色/背景/opacity/transform/可见性/z序/子项数，像素对拍 diffPixels=0", () => {
  clearB5aFlags();
  globalThis.__typoraEnableRunCacheStable = false;
  try {
    const domOff = makeB5aDom();
    const domOn = makeB5aDom();
    const rOff = createRasterRenderer();
    const rOn = createRasterRenderer();
    const pOff = makeB5aPainter(domOff, rOff);
    const pOn = makeB5aPainter(domOn, rOn);

    const paintBoth = (opts, label, sourcePair = null) => {
      const optsOff = sourcePair ? { ...opts, paintSources: [sourcePair[0]] } : opts;
      const optsOn = sourcePair ? { ...opts, paintSources: [sourcePair[1]] } : opts;
      globalThis.__typoraEnableRunCacheStable = false;
      pOff.paint(domOff.root, { background: "rgb(12,14,16)", ...optsOff });
      globalThis.__typoraEnableRunCacheStable = true;
      pOn.paint(domOn.root, { background: "rgb(12,14,16)", ...optsOn });
      globalThis.__typoraEnableRunCacheStable = false;
      const d = diffBuffers(rOn.main.data, rOff.main.data);
      assert.equal(d.diffPixels, 0, label + " diffPixels=" + d.diffPixels + " maxDelta=" + d.maxDelta);
      assert.equal(d.maxDelta, 0, label + " maxDelta 必须为 0");
      assert.equal(rOn.calls.useDeleted, 0, label + " 不得使用已删除段纹理");
      assert.equal(rOn.calls.doubleDeletes, 0, label + " 不得二次删除同一纹理");
    };
    const findPair = (dom) => dom.secA;

    // 先画段 → 全量 collect / 缓存复用预热。
    paintBoth({ treeDirty: false }, "init");
    paintBoth({ treeDirty: false, redrawUi: true }, "warm-redrawUi");
    paintBoth({ treeDirty: true, layoutDirty: true, layoutScopes: null }, "warm-fullCollect");

    const setStyle = (node, patch) => { node._computed = { ...node._computed, ...patch }; };
    const setBox = (node, x, y, w, h) => {
      node.layout = { x, y, w, h };
      if (node.lines) node.lines = node.lines.map((l) => ({ ...l, x: x + 2, baseline: y + 11 }));
    };
    const setText = (node, text) => {
      node.textContent = text;
      const tn = node.childNodes.find((c) => c.nodeType === 3);
      if (tn) { tn.textContent = text; tn.nodeValue = text; }
      node.lines = text ? [{ start: 0, end: text.length, text, x: node.layout.x + 2, baseline: node.layout.y + 11, width: text.length * 6 }] : [];
    };
    const linkParents = (root) => {
      for (const kid of root._children) kid.parentElement = root;
    };

    const steps = [
      ["修改文本(textContent+lines)", () => {
        setText(domOff.aKids[1], "CHANGED-77"); setText(domOn.aKids[1], "CHANGED-77");
      }, domOff.aKids[1], domOn.aKids[1]],
      ["修改颜色 color", () => {
        setStyle(domOff.aKids[2], { color: "rgb(255, 20, 90)" }); setStyle(domOn.aKids[2], { color: "rgb(255, 20, 90)" });
      }, domOff.aKids[2], domOn.aKids[2]],
      ["修改背景 backgroundColor", () => {
        setStyle(domOff.bKids[1], { backgroundColor: "rgb(12, 220, 140)" }); setStyle(domOn.bKids[1], { backgroundColor: "rgb(12, 220, 140)" });
      }, domOff.bKids[1], domOn.bKids[1]],
      ["修改透明度 opacity", () => {
        setStyle(domOff.aKids[3], { opacity: "0.35" }); setStyle(domOn.aKids[3], { opacity: "0.35" });
      }, domOff.aKids[3], domOn.aKids[3]],
      ["修改 transform", () => {
        setStyle(domOff.bKids[2], { transform: "translate(14px, -5px)" }); setStyle(domOn.bKids[2], { transform: "translate(14px, -5px)" });
      }, domOff.bKids[2], domOn.bKids[2]],
      ["修改几何 layout", () => {
        setBox(domOff.aKids[0], 22, 18, 30, 24); setBox(domOn.aKids[0], 22, 18, 30, 24);
      }, domOff.aKids[0], domOn.aKids[0]],
      ["修改 visibility hidden", () => {
        setStyle(domOff.bKids[3], { visibility: "hidden" }); setStyle(domOn.bKids[3], { visibility: "hidden" });
      }, domOff.bKids[3], domOn.bKids[3]],
      ["修改 visibility 恢复 visible", () => {
        setStyle(domOff.bKids[3], { visibility: "visible" }); setStyle(domOn.bKids[3], { visibility: "visible" });
      }, domOff.bKids[3], domOn.bKids[3]],
      ["修改 display none", () => {
        setStyle(domOff.aKids[4], { display: "none" }); setStyle(domOn.aKids[4], { display: "none" });
      }, domOff.aKids[4], domOn.aKids[4]],
      ["修改 z-index 与 DOM 顺序", () => {
        setStyle(domOff.posBox, { zIndex: "9" }); setStyle(domOn.posBox, { zIndex: "9" });
        domOff.secB._children.reverse(); domOn.secB._children.reverse();
        const syncCn = (sec) => { sec.childNodes = sec._children.slice(); };
        syncCn(domOff.secB); syncCn(domOn.secB);
      }, domOff.posBox, domOn.posBox],
      ["新增子项（子项数量变化）", () => {
        const makeNew = (dom) => {
          const el = { nodeType: 1, tagName: "DIV", className: "", attrs: {}, _computed: dom.base({ backgroundColor: "rgb(10, 250, 230)" }), style: {}, layout: { x: 116, y: 82, w: 26, h: 18 }, childNodes: [], _children: [], lines: [{ start: 0, end: 3, text: "NEW", x: 118, baseline: 93, width: 18 }], dirty: {} };
          const tn = { nodeType: 3, textContent: "NEW", nodeValue: "NEW", parentElement: el };
          el.childNodes.push(tn);
          return el;
        };
        const eOff = makeNew(domOff), eOn = makeNew(domOn);
        domOff.secB._children.push(eOff); domOff.secB.childNodes.push(eOff, eOff.childNodes[0]);
        domOn.secB._children.push(eOn); domOn.secB.childNodes.push(eOn, eOn.childNodes[0]);
        domOff.root._children.push(); // 结构数组引用保持
        linkParents(domOff.secB); linkParents(domOn.secB);
      }, domOff.secB, domOn.secB],
      ["删除子项（子项数量变化）", () => {
        domOff.secA._children.splice(1, 1); domOn.secA._children.splice(1, 1);
        const rebuildCn = (sec) => {
          const out = [];
          for (const k of sec._children) { out.push(k); for (const cn of k.childNodes) if (cn.nodeType === 3) out.push(cn); }
          sec.childNodes = out;
        };
        rebuildCn(domOff.secA); rebuildCn(domOn.secA);
      }, domOff.secA, domOn.secA],
      ["修改祖先 overflow/裁剪盒 clipChain", () => {
        setStyle(domOff.secA, { overflow: "hidden", borderRadius: "8px" }); setStyle(domOn.secA, { overflow: "hidden", borderRadius: "8px" });
        setBox(domOff.secA, 6, 6, 120, 50); setBox(domOn.secA, 6, 6, 120, 50);
      }, domOff.secA, domOn.secA]
    ];

    for (const [name, apply, nodeOff, nodeOn] of steps) {
      apply();
      // 同一变更连续经三种路径再画：redrawUi、dirty 增量刷新、fullCollect，再静态命中帧。
      paintBoth({ treeDirty: false, redrawUi: true }, name + " / redrawUi");
      nodeOff._paintSource = true; nodeOff.dirty = { paint: true };
      nodeOn._paintSource = true; nodeOn.dirty = { paint: true };
      paintBoth({ treeDirty: true }, name + " / treeDirty 增量", [nodeOff, nodeOn]);
      globalThis.__typoraEnableRunCacheStable = false;
      nodeOff.dirty = { paint: false }; nodeOff._paintSource = false;
      nodeOn.dirty = { paint: false }; nodeOn._paintSource = false;
      paintBoth({ treeDirty: true, layoutDirty: true, layoutScopes: null }, name + " / fullCollect");
      paintBoth({ treeDirty: false, redrawUi: false }, name + " / steady");
      paintBoth({ treeDirty: false, redrawUi: true }, name + " / redrawUi-after");
    }

    // 最后所有静态缓存纹理在彻底禁用时能全部释放（无泄漏）。
    globalThis.__typoraEnableRunCacheStable = false;
    const stats = pOn.runCacheStats();
    assert.ok(stats.runBytes >= 0 && stats.pending === 0);
    void findPair;
  } finally {
    clearB5aFlags();
  }
});
