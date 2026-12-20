import { createHash } from "node:crypto";
import { createScenePainter } from "../../src/page/scene.js";
import { createGlyphAtlas } from "../../src/text/glyphs.js";
import { createRectRenderer, clipStencilShapes } from "../../src/gl/renderer.js";
import { deriveV2DeltaLayoutScopes, planV2DeltaLayoutScopes } from "../../src/page/boot.js";

// Stage V V3b：渲染侧开关矩阵（R1/R2/R3 + Active-A/B/C）。
// 只做测试与只读探针：每个组合实际置位全局开关，跑同一确定性场景序列，
// 输出规范化绘制字节流与计数；不修改任何产品逻辑。

function fakeCanvas() {
  const ctx = {
    textAlign: "left", textBaseline: "alphabetic", fillStyle: "#ffffff", font: "10px sans-serif",
    letterSpacing: "0px", lineWidth: 1, strokeStyle: "#000000", lineJoin: "miter",
    fontKerning: "auto", fontVariantNumeric: "normal",
    setTransform() {}, clearRect() {}, fillText() {}, strokeText() {},
    measureText(text) {
      const width = Array.from(String(text)).reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 16 : 8), 0);
      return { width, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width };
    },
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4), width: w, height: h };
    }
  };
  return { width: 0, height: 0, style: {}, getContext(kind) { return kind === "2d" ? ctx : null; } };
}

const previousDocument = globalThis.document;
globalThis.document = {
  documentElement: { appendChild() {} },
  createElement(tag) {
    if (String(tag).toLowerCase() === "canvas") return fakeCanvas();
    throw new Error("unexpected createElement: " + tag);
  }
};
export function restoreFakeDocument() {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
}

export const SWITCHES = [
  { key: "v2DeltaScoped", bit: 0, flag: "__typoraDisableV2DeltaScopedRefresh" },
  { key: "scopedIncremental", bit: 1, flag: "__typoraDisableScopedIncrementalRefresh" },
  { key: "drawStyleCache", bit: 2, flag: "__typoraDisableDrawStyleCache" },
  { key: "glyphPlanCache", bit: 3, flag: "__typoraDisableGlyphPlanCache" },
  { key: "overlayLocal", bit: 4, flag: "__typoraDisableOverlayLocalRefresh" },
  { key: "scopedMissingBatch", bit: 5, flag: "__typoraDisableScopedMissingVisibleBatch" },
  { key: "handComposite", bit: 6, flag: "__typoraDisableHandCompositeRefresh" }
];

const BASE = { display: "block", position: "static", color: "#000", opacity: "1", overflow: "visible", backgroundColor: "rgba(0, 0, 0, 0)" };
const FONT_STYLE = { fontSize: "16px", fontFamily: "Arial", fontWeight: "400", fontStyle: "normal" };

export function decodeMask(mask) {
  const flags = {};
  for (const sw of SWITCHES) flags[sw.key] = (mask & (1 << sw.bit)) !== 0;
  return flags;
}

function stableStringify(value) {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "number") return Number.isFinite(value) ? JSON.stringify(Object.is(value, -0) ? 0 : value) : JSON.stringify(String(value));
  if (type === "string" || type === "boolean") return JSON.stringify(value);
  if (type === "undefined") return "null";
  if (Array.isArray(value)) return "[" + value.map((entry) => stableStringify(entry === undefined ? null : entry)).join(",") + "]";
  if (type === "object") {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined && typeof value[key] !== "function").sort();
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + stableStringify(value[key])).join(",") + "}";
  }
  return JSON.stringify(String(value));
}

function plainStyle(style) {
  if (!style || typeof style !== "object") return style === undefined ? null : style;
  const out = {};
  for (const key of Object.keys(style).sort()) {
    const value = style[key];
    if (value === undefined || typeof value === "function") continue;
    if (value && typeof value === "object") {
      try { out[key] = JSON.parse(JSON.stringify(value)); } catch (error) { out[key] = String(value); }
    } else out[key] = value;
  }
  return out;
}

function normalizeVisualDraw(draw) {
  const extra = draw.extra || null;
  const glyphs = draw.glyphs || null;
  const clip = Array.isArray(draw.clip) ? draw.clip.map((entry) => (entry ? {
    rect: entry.rect ? Array.from(entry.rect) : null,
    clipPathOnly: entry.clipPathOnly === true,
    world: entry.world ? Array.from(entry.world) : null,
    style: plainStyle(entry.style)
  } : null)) : [];
  return {
    rect: draw.rect ? Array.from(draw.rect) : null,
    content: draw.content ? Array.from(draw.content) : null,
    transform: draw.transform ? {
      matrix: Array.from(draw.transform.matrix || draw.transform),
      origin: draw.transform.origin ? Array.from(draw.transform.origin) : null
    } : null,
    style: plainStyle(draw.style),
    extra: extra ? {
      skipBox: !!extra.skipBox,
      skipText: !!extra.skipText,
      ancestorOpacity: extra.ancestorOpacity,
      skipOwnOpacity: !!extra.skipOwnOpacity,
      backdrop: extra.backdrop || 0,
      groupChain: Array.isArray(extra.groupChain) ? extra.groupChain.map((level) => ({ kind: level && level.kind, value: level && level.value })) : null,
      range: extra.range ? plainStyle(extra.range) : null
    } : null,
    clip,
    bitmap: draw.bitmap ? "bitmap" : null,
    glyphs: glyphs ? {
      hasTexture: !!glyphs.texture,
      quads: (glyphs.quads || []).map((quad) => ({
        rect: Array.from(quad.rect), uv: Array.from(quad.uv), color: Array.from(quad.color), sdf: quad.sdf === true,
        ...(quad.sdf === true ? { sdfRange: quad.sdfRange, sdfBias: quad.sdfBias, sdfScale: quad.sdfScale } : {})
      })),
      shadows: (glyphs.shadows || []).map((quad) => ({
        rect: Array.from(quad.rect), uv: Array.from(quad.uv), color: Array.from(quad.color), sdf: quad.sdf === true
      })),
      decorations: (glyphs.decorations || []).map((mark) => ({
        rect: Array.from(mark.rect), color: Array.from(mark.color), alpha: mark.alpha
      }))
    } : null
  };
}

function createTraceRenderer() {
  let textureSeq = 0;
  let currentClip = null;
  let currentDraws = [];
  let currentRawExtras = [];
  const layerStack = [];
  const layerBuffers = new Map();
  const calls = { draws: 0, begin: 0, capture: 0, end: 0, layers: 0, deleted: 0 };
  const pushEntry = (entry) => {
    if (layerStack.length) layerStack[layerStack.length - 1].push(entry);
    else {
      currentDraws.push(entry.norm);
      currentRawExtras.push(entry.rawExtra);
    }
  };
  const renderer = {
    calls,
    beginFrame() { currentDraws = []; currentRawExtras = []; },
    endFrame() { return { draws: currentDraws.slice(), rawExtras: currentRawExtras.slice() }; },
    clear() {}, present() {},
    setClip(clips) { currentClip = clips || null; },
    updateTexture() {}, updateTextureRegion() {}, updateSdfTexture() {}, updateSdfTextureRegion() {},
    setBackgroundImages() {},
    createTexture() { textureSeq += 1; return { id: textureSeq, kind: "texture" }; },
    createSdfTexture() { textureSeq += 1; return { id: textureSeq, kind: "sdf" }; },
    deleteTexture() { calls.deleted += 1; },
    backdropBlur() { return false; },
    beginLayer() { calls.begin += 1; layerStack.push([]); },
    captureLayer() {
      calls.capture += 1;
      textureSeq += 1;
      const id = textureSeq;
      const buffer = layerStack[layerStack.length - 1] || [];
      layerBuffers.set(id, buffer.slice());
      return { id, kind: "layer" };
    },
    endLayer() { calls.end += 1; layerStack.pop(); },
    drawLayer(texture) {
      calls.layers += 1;
      const buffer = texture ? layerBuffers.get(texture.id) : null;
      if (!buffer) return;
      for (const entry of buffer) {
        currentDraws.push(entry.norm);
        currentRawExtras.push(entry.rawExtra);
      }
    },
    draw(rect, style, bitmap, content, transform, glyphs, extra) {
      calls.draws += 1;
      const raw = {
        rect, style, bitmap, content,
        transform: transform ? { matrix: transform.matrix || transform, origin: transform.origin || null } : null,
        glyphs, extra, clip: currentClip
      };
      pushEntry({ norm: normalizeVisualDraw(raw), rawExtra: extra || null });
      return true;
    }
  };
  return renderer;
}

function makeHarness() {
  const styles = new Map();
  const make = (tag, style, parent) => {
    const node = {
      nodeType: 1, tagName: tag, className: "",
      layout: { x: 0, y: 0, w: 100, h: 40 },
      childNodes: [], _children: [], _computed: style
    };
    if (parent) {
      parent._children.push(node);
      parent.childNodes.push(node);
      node.parentElement = parent;
    }
    styles.set(node, style);
    return node;
  };
  const root = make("BODY", { ...BASE }, null);
  root.layout = { x: 0, y: 0, w: 320, h: 300 };
  const scope = make("DIV", { ...BASE, position: "fixed", backgroundColor: "rgb(1, 2, 3)" }, root);
  scope.layout = { x: 0, y: 0, w: 300, h: 200 };
  const label = make("DIV", {
    ...BASE, ...FONT_STYLE, color: "#ffffff", textShadow: "1px 1px 0 #000000",
    textDecorationLine: "underline", backdropFilter: "blur(4px)"
  }, scope);
  label.layout = { x: 10, y: 10, w: 80, h: 24 };
  const labelText = { nodeType: 3, textContent: "AB", parentElement: label };
  label.childNodes = [labelText];
  label.lines = [{ start: 0, end: 2, text: "AB", x: 10, baseline: 26, width: 32 }];
  const label2 = make("DIV", { ...BASE, ...FONT_STYLE, color: "#ffcc00", letterSpacing: "1px" }, scope);
  label2.layout = { x: 10, y: 40, w: 80, h: 24 };
  const label2Text = { nodeType: 3, textContent: "CD", parentElement: label2 };
  label2.childNodes = [label2Text];
  label2.lines = [{ start: 0, end: 2, text: "CD", x: 10, baseline: 56, width: 24 }];
  const s1 = make("DIV", {
    ...BASE, backgroundColor: "rgb(11, 22, 33)", borderRadius: "6px",
    clipPath: "inset(2px)", boxShadow: "rgba(0, 0, 0, 0.5) 2px 3px 4px 1px"
  }, scope);
  s1.layout = { x: 100, y: 10, w: 40, h: 20 };
  const s2 = make("DIV", { ...BASE, backgroundColor: "rgb(22, 33, 44)" }, scope);
  s2.layout = { x: 150, y: 10, w: 40, h: 20 };
  const s3 = make("DIV", {
    ...BASE, backgroundColor: "rgba(50, 60, 70, 0.5)", backdropFilter: "blur(4px)",
    borderTopWidth: "1px", borderTopStyle: "solid", borderTopColor: "#ffffff"
  }, scope);
  s3.layout = { x: 100, y: 40, w: 40, h: 20 };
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
  const renderer = createTraceRenderer();
  const painter = createScenePainter({ renderer, viewport: { width: 320, height: 300 }, renderStyleOf: (node) => styles.get(node) || { ...BASE } });
  const markPaintSource = (node) => {
    node._paintSource = true;
    node.dirty = { ...(node.dirty || {}), paint: true };
  };
  return { root, scope, label, labelText, label2, label2Text, s1, s2, s3, active, extra1, extra2, extra3, extra4, extra5, styles, renderer, painter, markPaintSource };
}

function setNodeStyle(h, node, patch) {
  const next = { ...h.styles.get(node), ...patch };
  h.styles.set(node, next);
  node._computed = next;
  return next;
}

function insertElementAt(parent, node, at) {
  const kids = parent._children;
  const index = at == null ? kids.length : at;
  kids.splice(index, 0, node);
  const childNodes = parent.childNodes;
  if (Array.isArray(childNodes)) {
    let seen = 0;
    let target = childNodes.length;
    for (let i = 0; i < childNodes.length; i += 1) {
      if (childNodes[i] && childNodes[i].nodeType === 1) {
        if (seen === index) { target = i; break; }
        seen += 1;
      }
    }
    childNodes.splice(target, 0, node);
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

function captureFrame(h, label, options) {
  h.renderer.beginFrame();
  const frame = h.painter.paint(h.root, options);
  const capture = h.renderer.endFrame();
  return { label, frame, draws: capture.draws, rawExtras: capture.rawExtras };
}

function warmCapture(h, frames, prefix) {
  frames.push(captureFrame(h, prefix + "-warm0", { treeDirty: false }));
  h.markPaintSource(h.active);
  frames.push(captureFrame(h, prefix + "-warm1", { treeDirty: true, paintSources: [h.active] }));
  h.markPaintSource(h.active);
  frames.push(captureFrame(h, prefix + "-warm2", { treeDirty: true, paintSources: [h.active] }));
}

function cleanCounts(probe) {
  const out = {};
  if (!probe || typeof probe !== "object") return out;
  for (const key of Object.keys(probe).sort()) {
    const value = probe[key];
    if (typeof value === "number" && Number.isFinite(value) && !key.endsWith("Ms")) out[key] = value;
  }
  return out;
}

function runR1Scenario(flags) {
  const frames = [];
  const h = makeHarness();
  warmCapture(h, frames, "r1");
  const scopedProbe = {};
  globalThis.__typoraScopedRefreshProbe = scopedProbe;
  const planCalls = { value: 0 };
  const layoutPlan = () => {
    planCalls.value += 1;
    return { full: false, subtrees: [h.scope], locals: [] };
  };
  const planInfo = planV2DeltaLayoutScopes(h.root, { width: 320, height: 300 }, layoutPlan);
  const derived = deriveV2DeltaLayoutScopes(h.root, { full: false, subtrees: [h.scope], locals: [] });
  h.label.layout = { x: 10, y: 10, w: 96, h: 24 };
  h.label.lines = [{ start: 0, end: 4, text: "ABCD", x: 10, baseline: 26, width: 64 }];
  h.labelText.textContent = "ABCD";
  h.markPaintSource(h.label);
  h.markPaintSource(h.active);
  const options = planInfo ? {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: planInfo.scopes, layoutSourceNodes: [h.label],
    paintSources: [h.label, h.active]
  } : {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: false,
    layoutScopes: null, layoutSourceNodes: null,
    paintSources: [h.label, h.active]
  };
  const delta = captureFrame(h, "r1-delta", options);
  frames.push(delta);
  delete globalThis.__typoraScopedRefreshProbe;
  frames.push(captureFrame(h, "r1-final-redraw", { treeDirty: false, redrawUi: true }));
  return {
    frames,
    counters: {
      planCalls: planCalls.value,
      planReturned: !!planInfo,
      planScopeCount: planInfo ? planInfo.scopes.length : 0,
      planScopeIsHarnessScope: planInfo ? planInfo.scopes.every((scope) => scope === h.scope) : false,
      deriveCount: derived ? derived.length : 0,
      scopedCalls: scopedProbe.calls || 0,
      live: delta.frame.liveCount,
      runBuilds: delta.frame.runBuilds,
      runHits: delta.frame.runHits,
      segCount: delta.frame.segCount,
      items: delta.frame.items,
      texts: delta.frame.texts
    }
  };
}

function runR2SceneScenario(flags) {
  const frames = [];
  const h = makeHarness();
  warmCapture(h, frames, "r2s");
  const redraw1 = captureFrame(h, "r2s-redraw1", { treeDirty: false, redrawUi: true });
  const redraw2 = captureFrame(h, "r2s-redraw2", { treeDirty: false, redrawUi: true });
  frames.push(redraw1, redraw2);
  const length = Math.min(redraw1.rawExtras.length, redraw2.rawExtras.length);
  let extraReuse = 0;
  for (let i = 0; i < length; i += 1) {
    if (redraw1.rawExtras[i] && redraw1.rawExtras[i] === redraw2.rawExtras[i]) extraReuse += 1;
  }
  return {
    frames,
    counters: {
      drawCount1: redraw1.rawExtras.length,
      drawCount2: redraw2.rawExtras.length,
      extraReuse,
      items: redraw2.frame.items,
      texts: redraw2.frame.texts
    }
  };
}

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
    drawingBufferWidth: 300,
    drawingBufferHeight: 220,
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

function uniformSnapshot(renderer, gl, style, rect) {
  gl.__events.length = 0;
  renderer.draw(rect, style, null, null, { matrix: [1, 0, 0, 1, 0, 0], origin: [0, 0] }, null, {
    groupChain: [], ancestorOpacity: 1, skipOwnOpacity: true
  });
  return gl.__events.filter((event) => event.type === "uniform").map((event) => ({ fn: event.fn, name: event.name, args: event.args }));
}

function runR2RendererScenario(flags) {
  const probe = {};
  globalThis.__typoraDrawStyleCacheProbe = probe;
  const gl = createFakeGl();
  const renderer = createRectRenderer(gl, 300, 220, { directPresent: false });
  renderer.clear([0, 0, 0, 1]);
  let styleA = {
    backgroundColor: "rgba(10, 20, 30, 0.5)",
    color: "rgb(255, 255, 255)",
    borderRadius: "8px",
    borderTopLeftRadius: "8px", borderTopRightRadius: "8px", borderBottomRightRadius: "8px", borderBottomLeftRadius: "8px",
    borderTopWidth: "1px", borderRightWidth: "1px", borderBottomWidth: "1px", borderLeftWidth: "1px",
    borderTopColor: "#ffffff", borderRightColor: "#ffffff", borderBottomColor: "#ffffff", borderLeftColor: "#ffffff",
    borderTopStyle: "solid", borderRightStyle: "solid", borderBottomStyle: "solid", borderLeftStyle: "solid",
    boxShadow: "rgba(0, 0, 0, 0.5) 2px 3px 4px 1px",
    backgroundImage: "linear-gradient(180deg, rgb(255, 0, 0), rgb(0, 0, 255))",
    backgroundSize: "cover", backgroundPosition: "center", backgroundRepeat: "no-repeat",
    backgroundClip: "border-box", backgroundOrigin: "padding-box",
    paddingTop: "2px", paddingRight: "3px", paddingBottom: "4px", paddingLeft: "5px",
    filter: "brightness(1.2)",
    clipPath: "inset(4px 6px round 2px)"
  };
  let styleB = {
    backgroundColor: "rgb(30, 40, 50)", color: "#abcdef", borderRadius: "5px",
    borderTopWidth: "2px", borderRightWidth: "2px", borderBottomWidth: "2px", borderLeftWidth: "2px",
    borderTopColor: "#123456", borderRightColor: "#123456", borderBottomColor: "#123456", borderLeftColor: "#123456",
    borderTopStyle: "dashed", borderRightStyle: "dashed", borderBottomStyle: "dashed", borderLeftStyle: "dashed",
    boxShadow: "rgba(10, 20, 30, 0.4) -1px 2px 3px 0px"
  };
  const snaps = [];
  snaps.push(uniformSnapshot(renderer, gl, styleA, [10, 10, 100, 50]));
  snaps.push(uniformSnapshot(renderer, gl, styleA, [10, 10, 100, 50]));
  // 新 style 对象（class 切换形态）：开/关两条路径都必须按新值解析。
  styleA = {
    ...styleA,
    backgroundColor: "rgb(200, 10, 10)",
    boxShadow: "rgba(0, 0, 0, 0.8) 9px 9px 2px 0px",
    borderRadius: "16px",
    borderTopLeftRadius: "16px", borderTopRightRadius: "16px", borderBottomRightRadius: "16px", borderBottomLeftRadius: "16px",
    backgroundImage: "linear-gradient(90deg, rgb(0, 255, 0), rgb(0, 0, 255))",
    filter: "brightness(0.5)",
    clipPath: "inset(10px 12px round 4px)"
  };
  snaps.push(uniformSnapshot(renderer, gl, styleA, [10, 10, 100, 50]));
  snaps.push(uniformSnapshot(renderer, gl, styleB, [140, 20, 80, 40]));
  styleB = { ...styleB, backgroundColor: "rgb(60, 70, 80)", borderTopWidth: "4px" };
  snaps.push(uniformSnapshot(renderer, gl, styleB, [140, 20, 80, 40]));
  const clipStyle = { borderRadius: "12px", clipPath: "inset(24px 32px round 40px)" };
  const clips = [{ rect: [16, 16, 208, 220], style: clipStyle, world: [1, 0, 0, 1, 0, 0] }];
  const clipSnaps = [];
  clipSnaps.push(clipStencilShapes(clips));
  clipSnaps.push(clipStencilShapes(clips));
  clipStyle.clipPath = "inset(8px 10px round 6px)";
  clipSnaps.push(clipStencilShapes(clips));
  clipSnaps.push(clipStencilShapes(clips));
  const rendererCounts = cleanCounts(probe);
  delete globalThis.__typoraDrawStyleCacheProbe;
  return {
    output: { uniformSnapshots: snaps, clipSnapshots: clipSnaps },
    counters: { renderer: rendererCounts }
  };
}

function normalizeLineQuads(result) {
  return {
    measured: result.measured,
    target: result.target,
    scale: result.scale,
    quads: (result.quads || []).map((quad) => ({
      rect: Array.from(quad.rect), uv: Array.from(quad.uv), color: Array.from(quad.color), sdf: quad.sdf === true,
      ...(quad.sdf === true ? { sdfRange: quad.sdfRange, sdfBias: quad.sdfBias, sdfScale: quad.sdfScale } : {})
    }))
  };
}

const GLYPH_COUNTER_KEYS = [
  "collectPlanCalls", "collectPlanHits", "collectPlanMisses", "collectPlanBypass",
  "planCacheHits", "planCacheMisses", "textKeyCalls", "textKeyBypass", "textKeyStyleHits", "textKeyStyleMisses",
  "textKeyLinesHits", "textKeyLinesMisses", "glyphsForCalls", "glyphsForPlanHits", "glyphsForMisses", "glyphsForBypass",
  "glyphsForItemHits", "glyphsForNoEntry", "prepareCalls", "refreshTextPlanCalls", "refreshTextPlanHits", "refreshTextPlanMisses",
  "refreshTextPlanBypass", "lineQuadsCalls", "lineQuadsHits", "lineQuadsMisses", "lineQuadsBypass"
];
function pickGlyphCounts(counts) {
  const out = {};
  for (const key of GLYPH_COUNTER_KEYS) out[key] = counts[key] || 0;
  return out;
}

function runR3Scenario(flags) {
  const frames = [];
  const h = makeHarness();
  warmCapture(h, frames, "r3");
  const fullProbe = {};
  globalThis.__typoraGlyphPlanProbe = fullProbe;
  const full = captureFrame(h, "r3-full", { layoutDirty: true });
  frames.push(full);
  const fullCounts = pickGlyphCounts(cleanCounts(fullProbe));
  const refreshProbe = {};
  globalThis.__typoraGlyphPlanProbe = refreshProbe;
  const labelStyle = { ...h.styles.get(h.label), color: "#00ff00", textShadow: "0px 0px 0 #000000" };
  h.styles.set(h.label, labelStyle);
  h.label._computed = labelStyle;
  h.label.lines = [{ ...h.label.lines[0], width: 48, text: "WIDE" }];
  h.labelText.textContent = "WIDE";
  h.markPaintSource(h.label);
  const refresh = captureFrame(h, "r3-refresh", { treeDirty: true, paintSources: [h.label] });
  frames.push(refresh);
  const refreshCounts = pickGlyphCounts(cleanCounts(refreshProbe));
  delete globalThis.__typoraGlyphPlanProbe;
  frames.push(captureFrame(h, "r3-final-redraw", { treeDirty: false, redrawUi: true }));
  const atlasProbe = {};
  globalThis.__typoraGlyphPlanProbe = atlasProbe;
  const atlas = createGlyphAtlas({ rasterScale: 1 });
  const font = "400 16px Arial";
  const line = { start: 0, end: 2, text: "AB", x: 10, baseline: 20, width: 16, starts: [10, 18] };
  const a = atlas.lineQuads(font, "0px", line, "#000", null);
  const b = atlas.lineQuads(font, "0px", line, "#000", null);
  const atlasCounts = pickGlyphCounts(cleanCounts(atlasProbe));
  delete globalThis.__typoraGlyphPlanProbe;
  return {
    frames,
    outputExtra: { atlas: { a: normalizeLineQuads(a), b: normalizeLineQuads(b) } },
    counters: {
      full: fullCounts,
      refresh: refreshCounts,
      atlas: atlasCounts,
      fullItems: full.frame.items,
      fullTexts: full.frame.texts,
      refreshItems: refresh.frame.items,
      refreshTexts: refresh.frame.texts
    }
  };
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
    if (text) node.lines = [{ start: 0, end: Array.from(text).length, text, x: layout.x, baseline: layout.y + 14, width: Array.from(text).length * 8 }];
  }
  const kids = h.root._children;
  const childNodes = h.root.childNodes;
  const at = options.insertAt == null ? kids.length : options.insertAt;
  kids.splice(at, 0, node);
  childNodes.splice(at, 0, node);
  node.dirty = { paint: true };
  return node;
}

function runOverlayScenario(flags) {
  const frames = [];
  const h = makeHarness();
  warmCapture(h, frames, "ov");
  const overlay = appendOverlay(h, { text: "GO" });
  h.markPaintSource(h.active);
  h.markPaintSource(overlay);
  const appearOptions = !flags.v2DeltaScoped ? {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [], layoutSourceNodes: [],
    paintSources: [h.active, overlay]
  } : {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: false,
    layoutScopes: null, layoutSourceNodes: null,
    paintSources: [h.active, overlay]
  };
  const appear = captureFrame(h, "ov-appear", appearOptions);
  frames.push(appear);
  setNodeStyle(h, overlay, { display: "none" });
  h.markPaintSource(h.active);
  h.markPaintSource(overlay);
  const hideOptions = !flags.v2DeltaScoped ? {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [overlay], layoutSourceNodes: [overlay],
    paintSources: [h.active, overlay]
  } : {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: false,
    layoutScopes: null, layoutSourceNodes: null,
    paintSources: [h.active, overlay]
  };
  const hide = captureFrame(h, "ov-hide", hideOptions);
  frames.push(hide);
  frames.push(captureFrame(h, "ov-final-redraw", { treeDirty: false, redrawUi: true }));
  return {
    frames,
    counters: {
      appearLive: appear.frame.liveCount,
      appearRunBuilds: appear.frame.runBuilds,
      appearRunHits: appear.frame.runHits,
      appearItems: appear.frame.items,
      appearTexts: appear.frame.texts,
      hideLive: hide.frame.liveCount,
      hideRunBuilds: hide.frame.runBuilds,
      hideRunHits: hide.frame.runHits,
      hideItems: hide.frame.items,
      hideTexts: hide.frame.texts
    }
  };
}

function makeBatchThing(h) {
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
  h.bottom = bottom;
  h.bottomExisting = existing;
  h.elixir = elixir;
  h.elixirSpan = elixirSpan;
}

function appendDeployHint(h) {
  const hint = addBatchElement(h, h.bottom, {
    tag: "DIV", className: "deploy-hint",
    layout: { x: 100, y: 20, w: 80, h: 22 },
    style: { position: "absolute", zIndex: 0, transform: "translateX(-50%)", backgroundColor: "rgb(240, 200, 40)" }
  });
  const span = addBatchElement(h, hint, {
    tag: "SPAN", text: "GO",
    layout: { x: 100, y: 20, w: 30, h: 22 },
    style: { backgroundColor: "rgb(200, 200, 200)" }
  });
  const b = addBatchElement(h, hint, {
    tag: "B", text: "NOW",
    layout: { x: 130, y: 20, w: 40, h: 22 },
    style: { backgroundColor: "rgb(210, 210, 210)" }
  });
  return { hint, span, b };
}

function runBatchScenario(flags) {
  const frames = [];
  const h = makeHarness();
  makeBatchThing(h);
  frames.push(captureFrame(h, "bt-init", { treeDirty: false }));
  h.markPaintSource(h.elixir);
  frames.push(captureFrame(h, "bt-warm1", { treeDirty: true, paintSources: [h.elixir] }));
  h.markPaintSource(h.elixir);
  frames.push(captureFrame(h, "bt-warm2", { treeDirty: true, paintSources: [h.elixir] }));
  const added = appendDeployHint(h);
  setNodeStyle(h, h.elixirSpan, { backgroundColor: "rgb(60, 70, 80)" });
  h.markPaintSource(h.elixir);
  h.markPaintSource(h.root);
  h.markPaintSource(added.hint);
  const options = !flags.v2DeltaScoped ? {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: true,
    layoutScopes: [h.scope], layoutSourceNodes: [added.hint],
    paintSources: [h.elixir, h.root, added.hint]
  } : {
    layoutDirty: true, treeDirty: true, layoutDeltaScoped: false,
    layoutScopes: null, layoutSourceNodes: null,
    paintSources: [h.elixir, h.root, added.hint]
  };
  const insert = captureFrame(h, "bt-insert", options);
  frames.push(insert);
  frames.push(captureFrame(h, "bt-final-redraw", { treeDirty: false, redrawUi: true }));
  return {
    frames,
    counters: {
      live: insert.frame.liveCount,
      runBuilds: insert.frame.runBuilds,
      runHits: insert.frame.runHits,
      items: insert.frame.items,
      texts: insert.frame.texts,
      segCount: insert.frame.segCount
    }
  };
}

function detachDomChild(parent, child) {
  const kidIndex = parent._children ? parent._children.indexOf(child) : -1;
  if (kidIndex >= 0) parent._children.splice(kidIndex, 1);
  const childIndex = parent.childNodes ? parent.childNodes.indexOf(child) : -1;
  if (childIndex >= 0) parent.childNodes.splice(childIndex, 1);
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
  addBatchElement(h, card, {
    tag: "SPAN", className: "cost", text: options.cost || "1",
    layout: { x: cardLayout.x + 1, y: cardLayout.y + 1, w: 7, h: 7 },
    style: { position: "absolute", backgroundColor: "rgb(70, 80, 90)" }
  });
  const art = addBatchElement(h, card, {
    tag: "SPAN", className: "art",
    layout: { x: cardLayout.x + 2, y: cardLayout.y + 8, w: 9, h: 5 },
    style: { position: "absolute", backgroundColor: "rgb(80, 90, 100)" }
  });
  addBatchElement(h, art, {
    tag: "IMG", layout: { x: cardLayout.x + 2, y: cardLayout.y + 8, w: 9, h: 5 },
    style: { backgroundColor: "rgb(90, 100, 110)" }
  });
  addBatchElement(h, card, {
    tag: "SPAN", className: "name", text: options.name || "CARD",
    layout: { x: cardLayout.x + 10, y: cardLayout.y + 1, w: 18, h: 7 },
    style: { position: "absolute", backgroundColor: "rgb(100, 110, 120)" }
  });
  return card;
}

function makeHandScene() {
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
    style: { position: "absolute", transform: "translateX(-50%)", backgroundColor: "rgb(220, 180, 50)" }
  });
  h.hintB = addBatchElement(h, h.deployHint, { tag: "B", text: "GO", layout: { x: 52, y: 68, w: 30, h: 6 }, style: { backgroundColor: "rgb(200, 200, 200)" } });
  h.hintSpan = addBatchElement(h, h.deployHint, { tag: "SPAN", text: "HERE", layout: { x: 86, y: 68, w: 40, h: 6 }, style: { backgroundColor: "rgb(210, 210, 210)" } });
  addCardSubtree(h, h.nextCard, { layout: { x: 23, y: 57, w: 22, h: 10 }, name: "NEXT", cost: "2" });
  addCardSubtree(h, h.hand, { layout: { x: 58, y: 56, w: 40, h: 14 }, name: "ONE", cost: "3" });
  addCardSubtree(h, h.hand, { layout: { x: 100, y: 56, w: 40, h: 14 }, name: "TWO", cost: "4" });
  return h;
}

function applyHandFrame(h) {
  for (const kid of [...h.hand._children]) detachDomChild(h.hand, kid);
  for (const kid of [...h.nextCard._children]) detachDomChild(h.nextCard, kid);
  const cards = [];
  for (let i = 0; i < 2; i += 1) {
    cards.push(addCardSubtree(h, h.hand, {
      layout: { x: 58 + i * 42, y: 56, w: 40, h: 14 },
      name: "NEW" + (i + 1), cost: String(i + 1)
    }));
  }
  cards.push(addCardSubtree(h, h.nextCard, { layout: { x: 23, y: 57, w: 22, h: 10 }, name: "NXT", cost: "5" }));
  h.elixirCount.layout = { x: 24, y: 44, w: 14, h: 8 };
  if (h.elixirCount._textNode) h.elixirCount._textNode.textContent = "10";
  h.elixirCount.lines = [{ start: 0, end: 2, text: "10", x: 24, baseline: 52, width: 16 }];
  setNodeStyle(h, h.barSpan, { backgroundColor: "rgb(55, 65, 75)" });
  setNodeStyle(h, h.deployHint, { display: "none" });
  for (const el of [h.deployHint, h.hintB, h.hintSpan]) el.layout = { x: 0, y: 0, w: 0, h: 0 };
  h.markPaintSource(h.active);
  return cards;
}

function runHandScenario(flags) {
  const frames = [];
  const h = makeHandScene();
  warmCapture(h, frames, "hand");
  const cards = applyHandFrame(h);
  const tracked = [h.active, h.hand, h.nextCard, h.deployHint, h.elixirCount, ...cards];
  const options = {
    layoutDirty: true, treeDirty: true,
    layoutDeltaScoped: !flags.v2DeltaScoped,
    layoutScopes: flags.v2DeltaScoped ? null : [],
    layoutSourceNodes: flags.v2DeltaScoped ? null : [],
    paintSources: tracked,
    handComposite: flags.handComposite ? null : { scope: h.bottom, parents: [h.hand, h.nextCard] }
  };
  const frame = captureFrame(h, "hand-frame", options);
  frames.push(frame);
  frames.push(captureFrame(h, "hand-final-redraw", { treeDirty: false, redrawUi: true }));
  return {
    frames,
    counters: {
      live: frame.frame.liveCount,
      runBuilds: frame.frame.runBuilds,
      runHits: frame.frame.runHits,
      segCount: frame.frame.segCount,
      items: frame.frame.items,
      texts: frame.frame.texts
    }
  };
}

function framesOutput(frames) {
  return frames.map((frame) => ({ label: frame.label, draws: frame.draws }));
}

export function runSwitchGroup(mask) {
  const flags = decodeMask(mask);
  for (const sw of SWITCHES) {
    if (flags[sw.key]) globalThis[sw.flag] = true;
    else delete globalThis[sw.flag];
  }
  try {
    const r1 = runR1Scenario(flags);
    const r2Scene = runR2SceneScenario(flags);
    const r2Renderer = runR2RendererScenario(flags);
    const r3 = runR3Scenario(flags);
    const overlay = runOverlayScenario(flags);
    const batch = runBatchScenario(flags);
    const hand = runHandScenario(flags);
    const output = {
      r1: framesOutput(r1.frames),
      r2Scene: framesOutput(r2Scene.frames),
      r2Renderer: r2Renderer.output,
      r3: { frames: framesOutput(r3.frames), ...r3.outputExtra },
      activeA: framesOutput(overlay.frames),
      activeB: framesOutput(batch.frames),
      activeC: framesOutput(hand.frames)
    };
    const canonical = stableStringify(output);
    return {
      mask,
      flags,
      outputText: canonical,
      outputSha256: createHash("sha256").update(canonical, "utf8").digest("hex"),
      outputBytes: Buffer.byteLength(canonical, "utf8"),
      counters: {
        r1: r1.counters,
        r2Scene: r2Scene.counters,
        r2Renderer: r2Renderer.counters,
        r3: r3.counters,
        activeA: overlay.counters,
        activeB: batch.counters,
        activeC: hand.counters
      }
    };
  } finally {
    for (const sw of SWITCHES) delete globalThis[sw.flag];
    delete globalThis.__typoraScopedRefreshProbe;
    delete globalThis.__typoraGlyphPlanProbe;
    delete globalThis.__typoraDrawStyleCacheProbe;
    delete globalThis.__typoraScopedRefreshProbe;
  }
}

// 只读缺陷探针：同一 style 对象原地变异圆角时，R2 关态 legacy 半径缓存是否失效。
export function probeR2RadiusMutation() {
  const run = (disabled) => {
    if (disabled) globalThis.__typoraDisableDrawStyleCache = true;
    else delete globalThis.__typoraDisableDrawStyleCache;
    try {
      const gl = createFakeGl();
      const renderer = createRectRenderer(gl, 300, 220, { directPresent: false });
      renderer.clear([0, 0, 0, 1]);
      const style = {
        borderRadius: "8px",
        borderTopLeftRadius: "8px", borderTopRightRadius: "8px", borderBottomRightRadius: "8px", borderBottomLeftRadius: "8px",
        backgroundColor: "rgb(10, 20, 30)"
      };
      const before = uniformSnapshot(renderer, gl, style, [10, 10, 100, 50]);
      style.borderRadius = "16px";
      style.borderTopLeftRadius = "16px"; style.borderTopRightRadius = "16px"; style.borderBottomRightRadius = "16px"; style.borderBottomLeftRadius = "16px";
      const after = uniformSnapshot(renderer, gl, style, [10, 10, 100, 50]);
      const radii = after.filter((event) => event.name === "u_r0").map((event) => event.args[0]);
      return { beforeRadii: before.filter((event) => event.name === "u_r0").map((event) => event.args[0]), afterRadii: radii };
    } finally {
      delete globalThis.__typoraDisableDrawStyleCache;
    }
  };
  const on = run(false);
  const off = run(true);
  return { on, off, equal: stableStringify(on) === stableStringify(off) };
}

export function runFullSwitchMatrix() {
  const groups = [];
  let baselineText = null;
  let baselineSha256 = null;
  let baselineBytes = 0;
  for (let mask = 0; mask < 128; mask += 1) {
    const result = runSwitchGroup(mask);
    if (mask === 0) {
      baselineText = result.outputText;
      baselineSha256 = result.outputSha256;
      baselineBytes = result.outputBytes;
    }
    const bytesEqual = result.outputText === baselineText;
    const { outputText, ...rest } = result;
    groups.push({ ...rest, bytesEqual, matchesBaselineSha: result.outputSha256 === baselineSha256 });
  }
  const uniqueHashes = new Set(groups.map((group) => group.outputSha256));
  return {
    totalGroups: groups.length,
    baselineSha256,
    baselineBytes,
    uniqueOutputHashes: uniqueHashes.size,
    bytesEqualGroups: groups.filter((group) => group.bytesEqual).length,
    baselineOutputText: baselineText,
    groups
  };
}
