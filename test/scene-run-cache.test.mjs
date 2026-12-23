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

// ---- R-IMG：图片 ready 按版本快照局部失效段纹理（__typoraEnableImageAwareRunInvalidation） ----
const clearRImgFlags = (previousImage) => {
  clearB5aFlags();
  delete globalThis.__typoraEnableImageAwareRunInvalidation;
  delete globalThis.__typoraDisableImageAwareRunInvalidation;
  delete globalThis.__typoraImageAwareRunProbe;
  if (previousImage === undefined) delete globalThis.Image;
  else globalThis.Image = previousImage;
};

const installRImgFakeImages = () => {
  const instances = [];
  globalThis.Image = class FakeImage {
    constructor() {
      this.complete = false; this.naturalWidth = 0; this.naturalHeight = 0;
      this.onload = null; this.onerror = null; this.__tint = null; this._src = "";
      instances.push(this);
    }
    set src(v) { this._src = String(v); }
    get src() { return this._src; }
  };
  return {
    instances,
    find(srcPart) {
      const found = instances.find((im) => im.src.includes(srcPart));
      assert.ok(found, "已为图片创建 Image 实例: " + srcPart);
      return found;
    },
    load(srcPart, tint = [0.95, 0.25, 0.35]) {
      const im = this.find(srcPart);
      im.complete = true; im.naturalWidth = 64; im.naturalHeight = 64;
      im.__tint = tint;
      if (im.onload) im.onload();
      return im;
    }
  };
};

function makeRImgDom({ aImgSrcs = ["icon-a1.png"], cImgSrcs = [] } = {}) {
  const W = 200, H = 200;
  const base = (extra = {}) => ({
    display: "block", position: "static", color: "rgb(230, 230, 230)", opacity: "1",
    overflow: "visible", backgroundColor: "rgba(0, 0, 0, 0)", ...extra
  });
  const mkEl = (tag, style, box, text = "") => {
    const el = {
      nodeType: 1, tagName: tag, className: "", attrs: {}, _computed: style, style: {},
      layout: { x: box[0], y: box[1], w: box[2], h: box[3] },
      childNodes: [], _children: [], dirty: { layout: false, paint: false }
    };
    if (text) {
      el.textContent = text;
      const t = { nodeType: 3, textContent: text, nodeValue: text, parentElement: el };
      el.childNodes.push(t);
      el.lines = [{ start: 0, end: text.length, text, x: box[0] + 2, baseline: box[1] + 11, width: text.length * 6 }];
    }
    return el;
  };
  const setKids = (parent, kids) => {
    parent._children = kids.slice();
    parent.childNodes = kids.slice();
    for (const k of kids) k.parentElement = parent;
  };
  const mkImg = (src, x, y) => {
    const el = mkEl("IMG", base({ backgroundColor: "rgba(0,0,0,0)" }), [x, y, 32, 32]);
    el.attrs.src = src;
    return el;
  };

  const root = mkEl("BODY", base({ overflow: "hidden", backgroundColor: "rgb(12, 14, 16)" }), [0, 0, W, H]);
  const secA = mkEl("DIV", base({ backgroundColor: "rgb(30, 40, 50)" }), [6, 6, 188, 66]);
  const aKids = [];
  for (let i = 0; i < 4; i += 1) {
    aKids.push(mkEl("DIV", base({ backgroundColor: "rgb(" + (60 + i * 20) + ", 90, 120)" }), [10 + i * 24, 12, 20, 24], "A" + i));
  }
  const aImgs = aImgSrcs.map((src, i) => mkImg(src, 112 + i * 38, 12));
  setKids(secA, [...aKids, ...aImgs]);

  const live1 = mkEl("CANVAS", base(), [6, 76, 20, 10]);
  live1.attrs.canvasRef = { width: 20, height: 10, __drawVersion: () => 1 };

  const secB = mkEl("DIV", base({ backgroundColor: "rgb(28, 34, 44)" }), [6, 90, 188, 40]);
  const bKids = [];
  for (let i = 0; i < 5; i += 1) {
    bKids.push(mkEl("DIV", base({ backgroundColor: "rgb(90, " + (50 + i * 25) + ", 70)" }), [10 + i * 35, 96, 30, 26], "B" + i));
  }
  setKids(secB, bKids);

  const topKids = [secA, live1, secB];
  let secC = null, cImgs = [], cKids = [], live2 = null;
  if (cImgSrcs.length) {
    live2 = mkEl("CANVAS", base(), [6, 134, 20, 10]);
    live2.attrs.canvasRef = { width: 20, height: 10, __drawVersion: () => 1 };
    secC = mkEl("DIV", base({ backgroundColor: "rgb(44, 30, 40)" }), [6, 148, 188, 44]);
    cKids = [];
    for (let i = 0; i < 4; i += 1) {
      cKids.push(mkEl("DIV", base({ backgroundColor: "rgb(120, 80, " + (60 + i * 25) + ")" }), [10 + i * 24, 154, 20, 26], "C" + i));
    }
    cImgs = cImgSrcs.map((src, i) => mkImg(src, 112 + i * 38, 152));
    setKids(secC, [...cKids, ...cImgs]);
    topKids.push(live2, secC);
  }
  setKids(root, topKids);
  return { root, secA, secB, secC, aKids, bKids, cKids, aImgs, cImgs, live1, live2, imgA: aImgs[0], imgA2: aImgs[1] || null, imgC: cImgs[0] || null };
}

const RIMG_BG = "rgb(12, 14, 16)";
const makeRImgPainter = (dom, renderer, onImageReady) => createScenePainter({
  renderer, viewport: { width: 200, height: 200 },
  renderStyleOf: (node) => node._computed || {},
  transformOrigin: () => ({ x: 0, y: 0 }),
  transformMatrix: () => null,
  onImageReady
});
const countIn = (arr, value) => arr.reduce((n, v) => n + (v === value ? 1 : 0), 0);

test("R-IMG 开关约定：默认 off、Enable=false 与 Disable=true 完全一致（redrawUi 全清、不写探针）", () => {
  const previousImage = globalThis.Image;
  const runSequence = () => {
    const images = installRImgFakeImages();
    const dom = makeRImgDom();
    const renderer = createRasterRenderer(200, 200);
    let readyCount = 0;
    const painter = makeRImgPainter(dom, renderer, () => { readyCount += 1; });
    const r1 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: true });
    const r2 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: true });
    images.load("icon-a1.png");
    const r3 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: true });
    const r4 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    return {
      builds: [r1.runBuilds, r2.runBuilds, r3.runBuilds, r4.runBuilds],
      layers: renderer.calls.layers.slice(),
      deleted: renderer.calls.deleted.slice(),
      captures: renderer.calls.capture,
      readyCount,
      probe: globalThis.__typoraImageAwareRunProbe || null
    };
  };
  try {
    const baseline = runSequence();
    assert.deepEqual(baseline.builds, [2, 2, 2, 0], "off 时 redrawUi:true 全清重建两段，redrawUi:false 全命中");
    assert.equal(baseline.readyCount, 1);
    assert.equal(baseline.probe, null, "off 时不写 R-IMG 探针");

    globalThis.__typoraEnableImageAwareRunInvalidation = false;
    assert.deepEqual(runSequence(), baseline, "Enable=false 与默认 off 一致");

    globalThis.__typoraEnableImageAwareRunInvalidation = true;
    globalThis.__typoraDisableImageAwareRunInvalidation = true;
    assert.deepEqual(runSequence(), baseline, "Disable=true 优先于 Enable=true，完全恢复基线路径");
  } finally {
    clearRImgFlags(previousImage);
  }
});

test("R-IMG 开关 on：redrawUi:false 下仅含图段 A 重画新图，无图底栏段 B 纹理保留，稳态零扫描收敛", () => {
  const previousImage = globalThis.Image;
  globalThis.__typoraEnableImageAwareRunInvalidation = true;
  globalThis.__typoraImageAwareRunProbe = { scans: 0, droppedSegments: 0 };
  try {
    const images = installRImgFakeImages();
    const dom = makeRImgDom();
    const renderer = createRasterRenderer(200, 200);
    let readyArgs = -1;
    const painter = makeRImgPainter(dom, renderer, (...args) => { readyArgs = args.length; });

    const r1 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r1.runBuilds, 2, "首帧建立 A、B 两个静态段");
    const layers1 = renderer.calls.layers.slice();
    assert.equal(layers1.length, 2);
    const [TA0, TB0] = layers1;
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 0, "无图片通知时首帧也不扫段");
    const blankPixel = pixelChannelSum(renderer, 124, 24);

    images.load("icon-a1.png", [0.95, 0.2, 0.3]);
    assert.equal(readyArgs, 0, "onImageReady 回调签名不变（无参数调用）");

    const capBefore = renderer.calls.capture;
    const r2 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r2.runBuilds, 1, "redrawUi:false 下仅含图段 A 重建");
    assert.equal(r2.runHits, 1, "无图段 B 直接命中缓存");
    assert.equal(renderer.calls.capture, capBefore + 1);
    assert.equal(countIn(renderer.calls.deleted, TA0), 1, "段 A 旧纹理恰好删除一次");
    assert.ok(!renderer.calls.deleted.includes(TB0), "段 B 纹理 TB0 未被删除");
    const layers2 = renderer.calls.layers.slice(2);
    assert.notEqual(layers2[0], TA0, "段 A 贴了新烘焙纹理");
    assert.equal(layers2[1], TB0, "段 B 贴回的仍是原纹理 TB0");
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 1, "图片版本变化触发 1 次扫描");
    assert.equal(globalThis.__typoraImageAwareRunProbe.droppedSegments, 1, "局部失效只 drop 1 个段");
    const loadedPixel = pixelChannelSum(renderer, 124, 24);
    assert.ok(Math.abs(loadedPixel[0] - 0.95 * 255) < 2, "新图 tint 已画到屏幕像素上，实际 " + loadedPixel);
    assert.notDeepEqual(loadedPixel, blankPixel);

    // 稳态收敛：连续 3 帧无新 onload → 0 扫描、0 重建、0 删除。
    for (let k = 0; k < 3; k += 1) {
      const rk = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
      assert.equal(rk.runBuilds, 0);
      assert.equal(rk.runHits, 2);
    }
    assert.equal(renderer.calls.capture, capBefore + 1, "稳态不再新建段纹理");
    assert.equal(countIn(renderer.calls.deleted, TA0), 1);
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 1, "无 epoch 变化帧扫描次数不再增加");
    assert.equal(globalThis.__typoraImageAwareRunProbe.droppedSegments, 1);
    assert.equal(renderer.calls.doubleDeletes, 0);
    assert.equal(renderer.calls.useDeleted, 0);
    assert.equal(painter.runCacheStats().entries, 2);
  } finally {
    clearRImgFlags(previousImage);
  }
});

function pixelChannelSum(renderer, x, y) {
  const at = (y * renderer.main.w + x) * 4;
  return [renderer.main.data[at], renderer.main.data[at + 1], renderer.main.data[at + 2]].map((v) => +(v * 255).toFixed(3));
}

test("R-IMG 模拟 boot.js onImageReady 协议多帧状态机：on 零 redrawUi 全清且最终像素与 off 逐像素相等", () => {
  const previousImage = globalThis.Image;
  try {
    const runBootSim = (enableRImg) => {
      clearRImgFlags(previousImage);
      if (enableRImg) globalThis.__typoraEnableImageAwareRunInvalidation = true;
      const images = installRImgFakeImages();
      const dom = makeRImgDom();
      const renderer = createRasterRenderer(200, 200);
      let forcePaint = true;
      let forceUi = true;
      // 与 boot.js onImageReady 完全同构的表达式：
      const bootOnImageReady = () => {
        forcePaint = true;
        if (!(globalThis.__typoraEnableImageAwareRunInvalidation === true
          && globalThis.__typoraDisableImageAwareRunInvalidation !== true)) forceUi = true;
      };
      const painter = makeRImgPainter(dom, renderer, bootOnImageReady);
      const stats = { frames: 0, initialRedrawUi: 0, afterReadyRedrawUi: 0, afterReadyBuilds: 0, deletedAfterReady: [] };
      let inAfterReady = false;
      const tick = () => {
        if (!forcePaint) return;
        const r = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: forceUi });
        stats.frames += 1;
        if (forceUi) {
          if (inAfterReady) stats.afterReadyRedrawUi += 1;
          else stats.initialRedrawUi += 1;
        }
        if (inAfterReady) {
          stats.afterReadyBuilds += r.runBuilds;
          stats.deletedAfterReady.push(...renderer.calls.deleted);
        }
        forceUi = false;
        forcePaint = false;
      };
      for (let i = 0; i < 3; i += 1) tick();
      const layersInit = renderer.calls.layers.slice(-2);
      renderer.calls.deleted.length = 0;
      inAfterReady = true;
      images.load("icon-a1.png", [0.15, 0.85, 0.55]);
      for (let i = 0; i < 5; i += 1) tick();
      return { ...stats, pixels: renderer.main.data.slice(), tb0: layersInit[1] };
    };

    const off = runBootSim(false);
    const on = runBootSim(true);
    assert.ok(off.initialRedrawUi >= 1 && off.afterReadyRedrawUi >= 1, "off 时图片 onload 触发 forceUi → redrawUi 全清");
    assert.equal(on.afterReadyRedrawUi, 0, "R-IMG on 时 onImageReady 不置 forceUi，redrawUi 全清为 0");
    assert.equal(off.afterReadyBuilds, 2, "off 全清重建 2 个缓存段");
    assert.equal(on.afterReadyBuilds, 1, "R-IMG on 只重建 1 个含图段");
    assert.ok(!on.deletedAfterReady.includes(on.tb0), "R-IMG on 未删除无图底栏段纹理");
    const d = diffBuffers(on.pixels, off.pixels);
    assert.equal(d.diffPixels, 0, "on 与 off 最终屏幕像素 diffPixels=" + d.diffPixels);
    assert.equal(d.maxDelta, 0, "maxDelta 必须为 0");
  } finally {
    clearRImgFlags(previousImage);
  }
});

test("R-IMG 多图部分就绪隔离：onerror 不空 bump、两次部分就绪各重画一次含图段、不误伤其它图段与底栏", () => {
  const previousImage = globalThis.Image;
  globalThis.__typoraEnableImageAwareRunInvalidation = true;
  globalThis.__typoraImageAwareRunProbe = { scans: 0, droppedSegments: 0 };
  try {
    const images = installRImgFakeImages();
    const dom = makeRImgDom({ aImgSrcs: ["icon-a1.png", "icon-a2.png"], cImgSrcs: ["icon-c1.png"] });
    const renderer = createRasterRenderer(200, 200);
    let readyCount = 0;
    const painter = makeRImgPainter(dom, renderer, () => { readyCount += 1; });
    const r1 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r1.runBuilds, 3, "A、B、C 三个静态段首帧烘焙");
    const [TA0, TB0, TC0] = renderer.calls.layers.slice();
    assert.ok(TA0 && TB0 && TC0);

    // 1) onerror：complete=true 但 naturalWidth=0 → 回调照旧触发，但 version/epoch 不 bump、不扫段不重建。
    const badImg = images.find("icon-a1.png");
    badImg.complete = true; badImg.naturalWidth = 0; badImg.naturalHeight = 0;
    if (badImg.onerror) badImg.onerror();
    assert.equal(readyCount, 1, "onerror 仍走原 onImageReady 通知");
    const rErr = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(rErr.runBuilds, 0, "onerror 空状态不引起含图段重建");
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 0, "onerror 不 bump imageNotifyEpoch");

    // 2) 图 1 真出图：只重画段 A，B/C 原纹理保留。
    images.load("icon-a1.png", [0.9, 0.15, 0.2]);
    const r2 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r2.runBuilds, 1);
    const [TA1, TB1, TC1] = renderer.calls.layers.slice(-3);
    assert.notEqual(TA1, TA0);
    assert.equal(TB1, TB0);
    assert.equal(TC1, TC0);
    assert.deepEqual(globalThis.__typoraImageAwareRunProbe, { scans: 1, droppedSegments: 1 });

    // 3) 另一段的图 C1 出图：只重画段 C，段 A（已重画过图 1）与底栏 B 均不再重建。
    images.load("icon-c1.png", [0.2, 0.9, 0.25]);
    const r3 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r3.runBuilds, 1);
    const [TA2, TB2, TC2] = renderer.calls.layers.slice(-3);
    assert.equal(TA2, TA1, "引用图 1 的段不引用图 C1，不重画");
    assert.equal(TB2, TB0, "底栏 B 依旧原纹理");
    assert.notEqual(TC2, TC0);

    // 4) 同段的第二张图 A2 后出图：段 A 再重画一次并同时带上两张图（建段后版本快照不漏后续图）。
    images.load("icon-a2.png", [0.2, 0.45, 0.98]);
    const r4 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r4.runBuilds, 1);
    const [TA3, TB3, TC3] = renderer.calls.layers.slice(-3);
    assert.notEqual(TA3, TA1);
    assert.equal(TB3, TB0);
    assert.equal(TC3, TC2);
    assert.deepEqual(globalThis.__typoraImageAwareRunProbe, { scans: 3, droppedSegments: 3 });

    // 与「所有图一开始全部就绪」的一次性基线对拍：像素必须完全一致。
    const prevRImg = globalThis.__typoraEnableImageAwareRunInvalidation;
    globalThis.__typoraEnableImageAwareRunInvalidation = false;
    clearB5aFlags();
    const imagesRef = installRImgFakeImages();
    const domRef = makeRImgDom({ aImgSrcs: ["icon-a1.png", "icon-a2.png"], cImgSrcs: ["icon-c1.png"] });
    const rendererRef = createRasterRenderer(200, 200);
    const painterRef = makeRImgPainter(domRef, rendererRef, null);
    // 先触发一次 textureForImage 创建 Image（首帧 collect 后即创建），用首帧未画完前设置不可行；
    // 改为先在 reference painter 首帧后把 3 张图设为就绪，再用 redrawUi:true 画基线完整图：
    painterRef.paint(domRef.root, { background: RIMG_BG, treeDirty: false });
    imagesRef.load("icon-a1.png", [0.9, 0.15, 0.2]);
    imagesRef.load("icon-a2.png", [0.2, 0.45, 0.98]);
    imagesRef.load("icon-c1.png", [0.2, 0.9, 0.25]);
    painterRef.paint(domRef.root, { background: RIMG_BG, treeDirty: false, redrawUi: true });
    globalThis.__typoraEnableImageAwareRunInvalidation = prevRImg;
    const d = diffBuffers(renderer.main.data, rendererRef.main.data);
    assert.equal(d.diffPixels, 0, "分步局部失效收敛后与全部就绪基线像素一致 diffPixels=" + d.diffPixels);
    assert.equal(d.maxDelta, 0);

    // 稳态不再重画。
    for (let i = 0; i < 3; i += 1) {
      assert.equal(painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false }).runBuilds, 0);
    }
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 3);
    assert.equal(renderer.calls.doubleDeletes, 0);
    assert.equal(renderer.calls.useDeleted, 0);
  } finally {
    clearRImgFlags(previousImage);
  }
});

test("R-IMG 有牙自检：坏实现只 forcePaint 不失效段必留空白旧图，R-IMG on 仅 forcePaint 即精确贴出新图", () => {
  const previousImage = globalThis.Image;
  try {
    // 参考基线：图片首帧前已就绪。
    globalThis.__typoraEnableImageAwareRunInvalidation = true;
    const refImages = installRImgFakeImages();
    const domRef = makeRImgDom();
    const rRef = createRasterRenderer(200, 200);
    const pRef = makeRImgPainter(domRef, rRef, null);
    pRef.paint(domRef.root, { background: RIMG_BG, treeDirty: false });
    refImages.load("icon-a1.png", [0.92, 0.35, 0.12]);
    pRef.paint(domRef.root, { background: RIMG_BG, treeDirty: false, redrawUi: true });
    const refPixels = rRef.main.data.slice();

    // 坏实现：开关 off，只给 forcePaint（redrawUi:false），不触发段失效。
    clearB5aFlags();
    globalThis.__typoraDisableImageAwareRunInvalidation = true;
    const badImages = installRImgFakeImages();
    const domBad = makeRImgDom();
    const rBad = createRasterRenderer(200, 200);
    const pBad = makeRImgPainter(domBad, rBad, null);
    pBad.paint(domBad.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    const blankBad = rBad.main.data.slice();
    badImages.load("icon-a1.png", [0.92, 0.35, 0.12]);
    pBad.paint(domBad.root, { background: RIMG_BG, treeDirty: false, redrawUi: false }); // 只有 forcePaint
    assert.equal(diffBuffers(rBad.main.data, blankBad).diffPixels, 0, "坏实现屏幕仍停在首帧空白图（完全没变化）");
    assert.ok(diffBuffers(rBad.main.data, refPixels).diffPixels > 50, "坏实现与正确基线差异显著（测试断言有牙能抓假加速）");

    // R-IMG on：同样图片未就绪先建段，onload 后仅 redrawUi:false（forcePaint）即画出新图。
    globalThis.__typoraDisableImageAwareRunInvalidation = false;
    const onImages = installRImgFakeImages();
    const domOn = makeRImgDom();
    const rOn = createRasterRenderer(200, 200);
    const pOn = makeRImgPainter(domOn, rOn, null);
    pOn.paint(domOn.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    const blankOn = rOn.main.data.slice();
    assert.ok(diffBuffers(blankOn, refPixels).diffPixels > 50);
    onImages.load("icon-a1.png", [0.92, 0.35, 0.12]);
    const rOn2 = pOn.paint(domOn.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(rOn2.runBuilds, 1, "仅局部重建 1 个含图段");
    assert.ok(diffBuffers(rOn.main.data, blankOn).diffPixels > 50, "R-IMG 确实改变了屏幕像素（不是空操作）");
    const d = diffBuffers(rOn.main.data, refPixels);
    assert.equal(d.diffPixels, 0, "R-IMG 最终像素与完整图基线一致 diffPixels=" + d.diffPixels);
    assert.equal(d.maxDelta, 0);
  } finally {
    clearRImgFlags(previousImage);
  }
});

test("R-IMG 老 entry 无 imageRefs 中途开启兜底：首次保守重画补齐快照，随后恢复精准局部失效", () => {
  const previousImage = globalThis.Image;
  try {
    const images = installRImgFakeImages();
    const dom = makeRImgDom({ aImgSrcs: ["icon-a1.png"], cImgSrcs: ["icon-c1.png"] });
    const renderer = createRasterRenderer(200, 200);
    const painter = makeRImgPainter(dom, renderer, null);

    // 开关 off 建段：所有缓存 entry 均无 imageRefs。
    globalThis.__typoraEnableImageAwareRunInvalidation = false;
    globalThis.__typoraImageAwareRunProbe = { scans: 0, droppedSegments: 0 };
    painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    const layers1 = renderer.calls.layers.slice();
    assert.equal(layers1.length, 3);

    // 中途开启开关，图片 A1 随后 decode → 老 entry 保守重画一次并带图。
    globalThis.__typoraEnableImageAwareRunInvalidation = true;
    images.load("icon-a1.png", [0.88, 0.2, 0.7]);
    const r2 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r2.runBuilds, 3, "无 imageRefs 的老 entry 首次扫描保守失效一次");
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 1);
    const layers2 = renderer.calls.layers.slice(-3);

    // 随后另一张图 C1 decode：所有 entry 已补齐 imageRefs，只精准失效引用 C1 的段 C，段 A 与段 B 保持。
    images.load("icon-c1.png", [0.25, 0.85, 0.3]);
    const r3 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(r3.runBuilds, 1, "补齐快照后恢复只失效含新图段");
    const layers3 = renderer.calls.layers.slice(-3);
    assert.equal(layers3[0], layers2[0], "段 A 未引用 C1，保持上一帧纹理");
    assert.equal(layers3[1], layers2[1], "底栏段 B 保持纹理");
    assert.notEqual(layers3[2], layers2[2], "含 C1 的段 C 换新纹理");
    assert.ok(!renderer.calls.deleted.includes(layers2[0]));
    assert.ok(!renderer.calls.deleted.includes(layers2[1]));
    assert.equal(renderer.calls.doubleDeletes, 0);
    assert.equal(renderer.calls.useDeleted, 0);
  } finally {
    clearRImgFlags(previousImage);
  }
});

test("R-IMG 图片 ready 与 fullCollect / redrawUi 同帧：只重建一轮、不重复重画、下帧零自触发", () => {
  const previousImage = globalThis.Image;
  globalThis.__typoraEnableImageAwareRunInvalidation = true;
  try {
    // Case A：图片 onload 后紧接 fullCollect（非 B5a 下 fullCollect 自身已 clearRuns）。
    globalThis.__typoraImageAwareRunProbe = { scans: 0, droppedSegments: 0 };
    const imagesA = installRImgFakeImages();
    const domA = makeRImgDom();
    const rA = createRasterRenderer(200, 200);
    const pA = makeRImgPainter(domA, rA, null);
    pA.paint(domA.root, { background: RIMG_BG, treeDirty: false });
    imagesA.load("icon-a1.png", [0.3, 0.8, 0.9]);
    const rFull = pA.paint(domA.root, { background: RIMG_BG, treeDirty: true, layoutDirty: true, layoutScopes: null, redrawUi: false });
    assert.equal(rFull.runBuilds, 2, "fullCollect 当帧只重建一轮 2 个段，不额外多重画");
    assert.equal(globalThis.__typoraImageAwareRunProbe.droppedSegments, 0, "扫描时 runCache 已被 fullCollect 清空，无额外 drop");
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 1, "epoch 水位线已消费");
    const rNextA = pA.paint(domA.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
    assert.equal(rNextA.runBuilds, 0, "下一帧零重建（不自触发循环）");
    assert.equal(globalThis.__typoraImageAwareRunProbe.scans, 1);

    // Case B：图片 onload 后同帧外部显式 redrawUi:true（如 onTextureReady 兜底）。
    globalThis.__typoraImageAwareRunProbe = { scans: 0, droppedSegments: 0 };
    const imagesB = installRImgFakeImages();
    const domB = makeRImgDom();
    const rB = createRasterRenderer(200, 200);
    const pB = makeRImgPainter(domB, rB, null);
    pB.paint(domB.root, { background: RIMG_BG, treeDirty: false });
    imagesB.load("icon-a1.png", [0.3, 0.8, 0.9]);
    const rRedraw = pB.paint(domB.root, { background: RIMG_BG, treeDirty: false, redrawUi: true });
    assert.equal(rRedraw.runBuilds, 2, "显式 redrawUi 全清后只建一轮");
    assert.equal(globalThis.__typoraImageAwareRunProbe.droppedSegments, 0);
    assert.equal(pB.paint(domB.root, { background: RIMG_BG, treeDirty: false, redrawUi: false }).runBuilds, 0);

    // 两条路径最终像素一致且都带上了新图。
    const d = diffBuffers(rA.main.data, rB.main.data);
    assert.equal(d.diffPixels, 0);
    assert.equal(d.maxDelta, 0);
  } finally {
    clearRImgFlags(previousImage);
  }
});

test("R-IMG 与 B5a 互斥：runStableEnabled 开启时 rImgActive 旁路（0 扫描），scene 层行为与纯 B5a 完全一致", () => {
  const previousImage = globalThis.Image;
  try {
    const runSeq = (rImgOn) => {
      clearRImgFlags(previousImage);
      globalThis.__typoraEnableRunCacheStable = true;
      if (rImgOn) globalThis.__typoraEnableImageAwareRunInvalidation = true;
      globalThis.__typoraImageAwareRunProbe = { scans: 0, droppedSegments: 0 };
      const images = installRImgFakeImages();
      const dom = makeRImgDom();
      const renderer = createRasterRenderer(200, 200);
      const painter = makeRImgPainter(dom, renderer, null);
      const r1 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
      images.load("icon-a1.png", [0.75, 0.3, 0.9]);
      const r2 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: true });
      const r3 = painter.paint(dom.root, { background: RIMG_BG, treeDirty: false, redrawUi: false });
      return {
        builds: [r1.runBuilds, r2.runBuilds, r3.runBuilds],
        layers: renderer.calls.layers.slice(),
        deleted: renderer.calls.deleted.slice(),
        beginRunLayer: renderer.calls.beginRunLayer,
        probe: { ...globalThis.__typoraImageAwareRunProbe },
        pixels: renderer.main.data.slice()
      };
    };

    const b5aOnly = runSeq(false);
    const bothOn = runSeq(true);
    assert.ok(b5aOnly.beginRunLayer > 0, "B5a 尺寸化 beginRunLayer 生效（确认走的是 B5a 分支）");
    assert.deepEqual(b5aOnly.builds, [2, 1, 0], "B5a 自身 sig 校验已只重画含图段");
    assert.deepEqual(bothOn.probe, { scans: 0, droppedSegments: 0 }, "B5a 开启时 R-IMG 扫描完全旁路");
    assert.deepEqual(bothOn.builds, b5aOnly.builds);
    assert.deepEqual(bothOn.layers, b5aOnly.layers);
    assert.deepEqual(bothOn.deleted, b5aOnly.deleted);
    assert.equal(bothOn.beginRunLayer, b5aOnly.beginRunLayer);
    const d = diffBuffers(bothOn.pixels, b5aOnly.pixels);
    assert.equal(d.diffPixels, 0);
    assert.equal(d.maxDelta, 0);
  } finally {
    clearRImgFlags(previousImage);
  }
});

// ---- R-COL-1：collect/draw 严格逐字段等价快路径（回退开关 __typoraDisableCollectEquivFastpath） ----
const clearRcol1Flags = (previousImage) => {
  clearRImgFlags(previousImage);
  delete globalThis.__typoraDisableCollectEquivFastpath;
  delete globalThis.__typoraCollectEquivProbe;
};

function makeRcol1Dom({ withEdgeLayouts = false } = {}) {
  const W = 240, H = 220;
  const base = (extra = {}) => ({
    display: "block", position: "static", color: "rgb(230, 230, 230)", opacity: "1",
    overflow: "visible", backgroundColor: "rgba(0, 0, 0, 0)", fontSize: "12px", fontFamily: "sans-serif", ...extra
  });
  const mkEl = (tag, style, box, text = "") => {
    const el = {
      nodeType: 1, tagName: tag, className: "", attrs: {}, _computed: style, style: {},
      layout: box ? { x: box[0], y: box[1], w: box[2], h: box[3] } : null,
      childNodes: [], _children: [], dirty: { layout: false, paint: false }
    };
    if (text) {
      el.textContent = text;
      const t = { nodeType: 3, textContent: text, nodeValue: text, parentElement: el };
      el.childNodes.push(t);
      el.lines = [{ start: 0, end: text.length, text, x: (box ? box[0] : 0) + 2, baseline: (box ? box[1] : 0) + 14, width: text.length * 6 }];
    }
    return el;
  };
  const setKids = (parent, kids) => {
    parent._children = kids.slice();
    parent.childNodes = parent.childNodes.filter((n) => n.nodeType === 3).concat(kids);
    for (const k of kids) k.parentElement = parent;
  };

  const root = mkEl("BODY", base({ overflow: "hidden", backgroundColor: "rgb(12, 14, 16)" }), [0, 0, W, H]);
  // secA：自身带文字且含多个负 z（含 display:none 负 z）→ 必触发 textPass。
  const secA = mkEl("DIV", base({ position: "relative", backgroundColor: "rgb(30, 40, 50)" }), [8, 8, 224, 92], "SecA");
  const kNegA = mkEl("DIV", base({ position: "absolute", zIndex: "-3", backgroundColor: "rgb(200, 60, 40)" }), [14, 26, 30, 30]);
  const kNegHidden = mkEl("DIV", base({ position: "absolute", zIndex: "-9", display: "none" }), [16, 28, 20, 20]);
  const kNegB = mkEl("DIV", base({ position: "absolute", zIndex: "-1", backgroundColor: "rgb(40, 180, 90)" }), [50, 26, 26, 26]);
  const kFlow0 = mkEl("DIV", base({ backgroundColor: "rgb(70, 90, 120)" }), [82, 26, 24, 30], "F0");
  const kRel1 = mkEl("DIV", base({ position: "relative", backgroundColor: "rgb(90, 110, 130)" }), [110, 26, 24, 30], "F1");
  const kPos2 = mkEl("DIV", base({ position: "absolute", zIndex: "2", backgroundColor: "rgb(90, 90, 210)" }), [140, 24, 28, 28]);
  const kPos1 = mkEl("DIV", base({ position: "absolute", zIndex: "1", backgroundColor: "rgb(180, 120, 30)" }), [174, 24, 28, 28]); // DOM 顺序与 zIndex 相反
  const kEmptyDisp = mkEl("DIV", base({ display: "", backgroundColor: "rgb(60, 140, 100)" }), [140, 62, 22, 24]);
  const kSpacedHidden = mkEl("DIV", base({ display: " none ", backgroundColor: "rgb(255, 0, 0)" }), [170, 62, 22, 24]);
  const imgNode = mkEl("IMG", base({ backgroundColor: "rgba(0,0,0,0)" }), [196, 26, 28, 28]);
  imgNode.attrs.src = "rcol-card.png";
  setKids(secA, [kNegA, kNegHidden, kNegB, kFlow0, kRel1, kPos2, kPos1, kEmptyDisp, kSpacedHidden, imgNode]);

  const liveLower = mkEl("canvas", base(), [8, 103, 20, 8]); // 小写 tagName
  liveLower.attrs.canvasRef = { width: 20, height: 8, __drawVersion: () => 1 };

  const secB = mkEl("DIV", base({ backgroundColor: "rgb(28, 34, 44)", opacity: "0.85" }), [8, 114, 224, 40]);
  const bKids = [];
  for (let i = 0; i < 5; i += 1) {
    bKids.push(mkEl("DIV", base({ backgroundColor: "rgb(90, " + (50 + i * 25) + ", 70)" }), [12 + i * 40, 120, 32, 24], "B" + i));
  }
  setKids(secB, bKids);

  const liveUpper = mkEl("CANVAS", base(), [8, 157, 20, 8]); // 大写 tagName
  liveUpper.attrs.canvasRef = { width: 20, height: 8, __drawVersion: () => 1 };

  // fixedGroup 段（position:fixed）+ 只有 display:none 负 z 子节点也触发 textPass 的容器。
  const secFixed = mkEl("DIV", base({ position: "fixed", zIndex: "4", backgroundColor: "rgb(50, 44, 30)" }), [130, 168, 104, 44]);
  const fKids = [];
  for (let i = 0; i < 4; i += 1) {
    fKids.push(mkEl("DIV", base({ backgroundColor: "rgb(140, " + (80 + i * 20) + ", 60)" }), [134 + i * 24, 176, 20, 28], "T" + i));
  }
  setKids(secFixed, fKids);

  const hiddenNegOnly = mkEl("DIV", base({ position: "relative", backgroundColor: "rgb(44, 36, 52)" }), [8, 168, 114, 44], "OnlyHiddenNeg");
  const onlyHiddenNegKid = mkEl("DIV", base({ position: "absolute", zIndex: "-5", display: "none" }), [12, 172, 20, 20]);
  const hKidFlow = mkEl("DIV", base({ backgroundColor: "rgb(120, 80, 160)" }), [34, 174, 40, 26], "HK");
  setKids(hiddenNegOnly, [onlyHiddenNegKid, hKidFlow]);

  const kidsRoot = [secA, liveLower, secB, liveUpper, hiddenNegOnly, secFixed];
  if (withEdgeLayouts) {
    const mkEdge = (layout) => { const e = mkEl("DIV", base({ backgroundColor: "rgb(200, 200, 40)" }), null); e.layout = layout; return e; };
    const nNaN = mkEdge({ x: NaN, y: 10, w: 30, h: 30 });
    const nInf = mkEdge({ x: 10, y: 10, w: Infinity, h: 30 });
    const nStrW = mkEdge({ x: 10, y: 10, w: "30", h: 30 });
    const nNull = mkEdge(null);
    const nNegZero = mkEdge({ x: -0, y: 62, w: 14, h: 14 });
    for (const e of [nNaN, nInf, nStrW, nNull, nNegZero]) { kidsRoot.push(e); e.parentElement = root; }
  }
  setKids(root, kidsRoot);
  return { root, secA, secB, secFixed, hiddenNegOnly };
}

function makeRcol1TracedRaster(W = 240, H = 220) {
  const r = createRasterRenderer(W, H);
  const trace = { draws: [], layers: [], runLayerRegions: [] };
  let lastClipLen = 0;
  const origDraw = r.draw.bind(r);
  const origDrawLayer = r.drawLayer.bind(r);
  const origSetClip = r.setClip.bind(r);
  const origBeginRunLayer = r.beginRunLayer.bind(r);
  r.setClip = (clips) => { lastClipLen = clips ? clips.length : 0; return origSetClip(clips); };
  r.draw = (rect, style, bitmap, content, transform, glyphs, extra = {}) => {
    trace.draws.push({
      rect: [...rect],
      content: Array.isArray(content) ? [...content] : content,
      style,
      transform: transform ? { matrix: [...transform.matrix], origin: Array.isArray(transform.origin) ? [...transform.origin] : transform.origin } : null,
      extra: {
        skipBox: extra.skipBox === true, skipText: extra.skipText === true,
        ancestorOpacity: extra.ancestorOpacity, backdrop: extra.backdrop,
        groupChainLen: extra.groupChain ? extra.groupChain.length : 0
      },
      clipLen: lastClipLen,
      bitmapNatural: bitmap ? [...bitmap.natural] : null,
      glyphRects: glyphs && Array.isArray(glyphs.quads) ? glyphs.quads.map((q) => [...q.rect]) : null
    });
    return origDraw(rect, style, bitmap, content, transform, glyphs, extra);
  };
  r.drawLayer = (tex, region) => {
    trace.layers.push({ id: tex ? tex.id : 0, region: [...region] });
    return origDrawLayer(tex, region);
  };
  r.beginRunLayer = (region) => {
    trace.runLayerRegions.push([...region]);
    return origBeginRunLayer(region);
  };
  return { r, trace };
}

const runRcol1Seq = ({ disableFast, rImg = false, b5a = false, withEdgeLayouts = false } = {}) => {
  clearB5aFlags();
  delete globalThis.__typoraEnableImageAwareRunInvalidation;
  delete globalThis.__typoraDisableImageAwareRunInvalidation;
  delete globalThis.__typoraImageAwareRunProbe;
  if (disableFast === undefined) delete globalThis.__typoraDisableCollectEquivFastpath;
  else globalThis.__typoraDisableCollectEquivFastpath = disableFast;
  const probe = { paintCalls: 0, preStyleReused: 0 };
  globalThis.__typoraCollectEquivProbe = probe;
  if (rImg) {
    globalThis.__typoraEnableImageAwareRunInvalidation = true;
    globalThis.__typoraImageAwareRunProbe = { scans: 0, droppedSegments: 0 };
  }
  if (b5a) globalThis.__typoraEnableRunCacheStable = true;
  const images = installRImgFakeImages();

  const dom = makeRcol1Dom({ withEdgeLayouts });
  const { r, trace } = makeRcol1TracedRaster(240, 220);
  let rsCalls = 0;
  const painter = createScenePainter({
    renderer: r, viewport: { width: 240, height: 220 },
    renderStyleOf: (node) => { rsCalls += 1; return node._computed || {}; },
    transformOrigin: () => ({ x: 0, y: 0 }),
    transformMatrix: (style) => {
      const raw = String(style.transform || "none");
      if (raw === "none" || !raw) return null;
      const m = /translate\(\s*(-?[\d.]+)px(?:[\s,]+)(-?[\d.]+)px\s*\)/.exec(raw);
      if (m) return { a: 1, b: 0, c: 0, d: 1, e: Number(m[1]), f: Number(m[2]) };
      const s = /scale\(\s*([\d.]+)\s*\)/.exec(raw);
      if (s) { const k = Number(s[1]); return { a: k, b: 0, c: 0, d: k, e: 0, f: 0 }; }
      return null;
    },
    onImageReady: null
  });

  const frames = [];
  const step = (opts) => {
    const d0 = trace.draws.length, l0 = trace.layers.length, r0 = trace.runLayerRegions.length;
    const ret = painter.paint(dom.root, { background: "rgb(12,14,16)", ...opts });
    frames.push({
      ret: { drawn: ret.drawn, items: ret.items, texts: ret.texts, drawCalls: ret.drawCalls, segCount: ret.segCount, runBuilds: ret.runBuilds, runHits: ret.runHits, liveCount: ret.liveCount },
      draws: trace.draws.slice(d0),
      layers: trace.layers.slice(l0),
      runLayerRegions: trace.runLayerRegions.slice(r0)
    });
  };

  const rs0 = rsCalls;
  step({ treeDirty: false, uiLayer: false, redrawUi: false }); // F1：无层直绘全部 items（含 textPass 项）
  const firstCollectRsCalls = rsCalls - rs0;
  step({ treeDirty: true, layoutDirty: true, layoutScopes: null, uiLayer: true, redrawUi: false }); // F2：fullCollect 建段
  step({ treeDirty: false, uiLayer: true, redrawUi: false }); // F3：稳态命中
  if (rImg) images.load("rcol-card.png", [0.95, 0.3, 0.2]);
  step({ treeDirty: false, uiLayer: true, redrawUi: false }); // F4：图片 ready 后（R-IMG 局部失效或直绘）
  step({ treeDirty: false, uiLayer: true, redrawUi: true }); // F5：redrawUi 分支
  const runCache = painter.runCacheStats();
  return {
    frames, firstCollectRsCalls, runCache,
    pixels: r.main.data.slice(),
    probe: { paintCalls: probe.paintCalls, preStyleReused: probe.preStyleReused },
    doubleDeletes: r.calls.doubleDeletes,
    useDeleted: r.calls.useDeleted
  };
};

test("R-COL-1 preStyle 透传与无透传产物 deepStrictEqual（含负 z/display:none/textPass），OFF 探针零触达且默认 ON 走快路径", () => {
  const previousImage = globalThis.Image;
  try {
    const off = runRcol1Seq({ disableFast: true });
    const defOn = runRcol1Seq({ disableFast: undefined }); // 未设开关：默认走快路径
    const expOn = runRcol1Seq({ disableFast: false });     // 显式 false：走快路径

    assert.deepStrictEqual(defOn.frames, off.frames, "默认 ON 与 OFF（原路径）每帧 items/draws/layers/segments 结构逐项 deepStrictEqual");
    assert.deepStrictEqual(expOn.frames, off.frames, "显式 false 与 OFF 逐项 deepStrictEqual");
    assert.deepStrictEqual(defOn.runCache, off.runCache, "runCache entries/heads/runBytes 完全一致");
    const d1 = diffBuffers(defOn.pixels, off.pixels);
    assert.equal(d1.diffPixels, 0, "默认 ON 与 OFF 最终光栅像素 diffPixels=" + d1.diffPixels);
    assert.equal(d1.maxDelta, 0);

    assert.deepStrictEqual(off.probe, { paintCalls: 0, preStyleReused: 0 }, "OFF 路径探针对象零写入（不触达快路径新逻辑）");
    assert.ok(defOn.probe.paintCalls > 0 && defOn.probe.preStyleReused > 0, "默认 ON 确实执行快路径并发生 preStyle 复用：" + JSON.stringify(defOn.probe));
    assert.ok(defOn.probe.preStyleReused >= defOn.frames[0].ret.items / 2, "preStyle 覆盖非根节点主要部分");

    // 非空有牙断言：两个含负 z（其一只有 display:none 负 z）带文本父容器均产生了 textPass（skipBox=true 的第二遍文本项）。
    const textPassDrawsF1 = defOn.frames[0].draws.filter((x) => x.extra.skipBox === true && x.extra.skipText === false);
    assert.ok(textPassDrawsF1.length >= 2, "测试确实覆盖了 textPass 拆分场景（含只有 display:none 负 z 也触发的情况），实际 " + textPassDrawsF1.length);
    assert.equal(defOn.doubleDeletes, 0);
    assert.equal(defOn.useDeleted, 0);
  } finally {
    clearRcol1Flags(previousImage);
  }
});

test("R-COL-1 boxOf 非有限/-0 边界与 buildRun region/order 前后精确一致，preStyle 使首次 collect 样式请求次数下降", () => {
  const previousImage = globalThis.Image;
  try {
    const off = runRcol1Seq({ disableFast: true, withEdgeLayouts: true });
    const on = runRcol1Seq({ disableFast: false, withEdgeLayouts: true });
    assert.deepStrictEqual(on.frames, off.frames, "含 NaN/Infinity/字符串宽/null/-0 布局节点时所有 draw/layer region 与结构 deepStrictEqual");
    assert.deepStrictEqual(on.runCache, off.runCache);
    const d = diffBuffers(on.pixels, off.pixels);
    assert.equal(d.diffPixels, 0);
    assert.equal(d.maxDelta, 0);

    // deepStrictEqual 的 Object.is 语义能区分 -0 与 +0：确认 -0 节点确实进入了绘制 trace。
    assert.ok(on.frames[0].draws.some((x) => Object.is(x.rect[0], -0)), "-0 layout.x 节点被正常收集并原样进入绘制 rect");

    assert.ok(off.firstCollectRsCalls > 20, "测试场景节点数足够，off 首次收集样式请求次数=" + off.firstCollectRsCalls);
    assert.ok(on.firstCollectRsCalls < off.firstCollectRsCalls * 0.8,
      "preStyle 透传显著减少首次收集重复样式请求（ON=" + on.firstCollectRsCalls + " < 80% of OFF=" + off.firstCollectRsCalls + "）");
  } finally {
    clearRcol1Flags(previousImage);
  }
});

test("R-COL-1 交叉开关矩阵（R-IMG × B5a 四组合）下快路径 ON/OFF 每帧 trace/region/runBytes 与像素全等价", () => {
  const previousImage = globalThis.Image;
  try {
    for (const rImg of [false, true]) {
      for (const b5a of [false, true]) {
        const tag = "rImg=" + rImg + ", b5a=" + b5a;
        const off = runRcol1Seq({ disableFast: true, rImg, b5a });
        const on = runRcol1Seq({ disableFast: false, rImg, b5a });
        assert.deepStrictEqual(on.frames, off.frames, tag + " 下每帧 ret/draws/layers(region)/beginRunLayer(region) deepStrictEqual");
        assert.deepStrictEqual(on.runCache, off.runCache, tag + " 下 runCache entries/heads/runBytes 一致");
        const d = diffBuffers(on.pixels, off.pixels);
        assert.equal(d.diffPixels, 0, tag + " 像素 diffPixels=" + d.diffPixels);
        assert.equal(d.maxDelta, 0);
        assert.deepStrictEqual(off.probe, { paintCalls: 0, preStyleReused: 0 }, tag + " OFF 探针零触达");
        assert.ok(on.probe.paintCalls > 0 && on.probe.preStyleReused > 0, tag + " ON 快路径确实生效");
        assert.equal(on.doubleDeletes, 0);
        assert.equal(on.useDeleted, 0);
      }
    }
  } finally {
    clearRcol1Flags(previousImage);
  }
});
