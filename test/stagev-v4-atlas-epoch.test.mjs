import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createScenePainter } from "../src/page/scene.js";

// Stage V V4：#8 图集溢出 epoch 端到端断言。
// 用假 2D 画布把字形 cell 度量放大，使默认 1024 图集只容纳 20 个 cell（4 字符×4 桶=16 初始不溢出，长文本 32 桶格溢出）；
// 触发 atlas.overflow -> 下一帧 scene.paint 顶部 atlas.reset() 并把 glyphPlanEpoch+1，
// 验证旧计划不复用、重新 prepare、无幽灵/缺失字形，并对拍 cache 开关、partial upload 开关与强制预溢出 reset。

function fakeCanvas() {
  const ctx = {
    textAlign: "left", textBaseline: "alphabetic", fillStyle: "#ffffff", font: "10px sans-serif",
    letterSpacing: "0px", lineWidth: 1, strokeStyle: "#000000", lineJoin: "miter",
    fontKerning: "auto", fontVariantNumeric: "normal",
    setTransform() {}, clearRect() {}, fillText() {}, strokeText() {},
    measureText(text) {
      const width = 200;
      return {
        width,
        fontBoundingBoxAscent: 200,
        fontBoundingBoxDescent: 50,
        actualBoundingBoxAscent: 200,
        actualBoundingBoxDescent: 50,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width
      };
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
after(() => {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
});

function createFakeRenderer() {
  const draws = [];
  const snapshotGlyphs = (glyphs) => {
    if (!glyphs) return null;
    return {
      hasTexture: !!glyphs.texture,
      quads: (glyphs.quads || []).map((quad) => ({
        rect: [...quad.rect], uv: [...quad.uv], color: [...quad.color], sdf: quad.sdf === true
      })),
      shadows: (glyphs.shadows || []).map((quad) => ({
        rect: [...quad.rect], uv: [...quad.uv], color: [...quad.color]
      })),
      decorations: (glyphs.decorations || []).map((mark) => ({
        rect: [...mark.rect], color: [...mark.color], alpha: mark.alpha
      }))
    };
  };
  return {
    draws,
    clear() {}, present() {}, setClip() {},
    updateTexture() {}, updateTextureRegion() {}, updateSdfTexture() {}, updateSdfTextureRegion() {},
    setBackgroundImages() {}, deleteTexture() {}, backdropBlur() { return false; },
    createTexture() { return { fakeTexture: true }; },
    createSdfTexture() { return { fakeSdfTexture: true }; },
    beginLayer() {}, captureLayer() { return null; }, endLayer() {}, drawLayer() {},
    draw(rect, style, bitmap, content, transform, glyphs, extra) {
      draws.push({
        rect: [...rect],
        content: content ? [...content] : null,
        style: { backgroundColor: style && style.backgroundColor, color: style && style.color },
        glyphs: snapshotGlyphs(glyphs),
        extra: extra ? { backdrop: extra.backdrop || 0, ancestorOpacity: extra.ancestorOpacity } : null
      });
      return true;
    }
  };
}

const BASE = { display: "block", position: "static", color: "#000", opacity: "1", overflow: "visible", backgroundColor: "rgba(0, 0, 0, 0)" };
const FONT = { fontSize: "16px", fontFamily: "Arial", fontWeight: "400", fontStyle: "normal" };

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
  root.layout = { x: 0, y: 0, w: 400, h: 300 };
  const label1 = make("DIV", { ...BASE, ...FONT, color: "#ffffff" }, root);
  label1.layout = { x: 10, y: 10, w: 200, h: 30 };
  const label1Text = { nodeType: 3, textContent: "AB", parentElement: label1 };
  label1.childNodes = [label1Text];
  label1.lines = [{ start: 0, end: 2, text: "AB", x: 10, baseline: 26, width: 600 }];
  const label2 = make("DIV", { ...BASE, ...FONT, color: "#ffffff" }, root);
  label2.layout = { x: 10, y: 50, w: 200, h: 30 };
  const label2Text = { nodeType: 3, textContent: "CD", parentElement: label2 };
  label2.childNodes = [label2Text];
  label2.lines = [{ start: 0, end: 2, text: "CD", x: 10, baseline: 66, width: 600 }];
  const renderer = createFakeRenderer();
  const painter = createScenePainter({ renderer, viewport: { width: 400, height: 300 }, renderStyleOf: (node) => styles.get(node) || { ...BASE } });
  return { root, label1, label1Text, label2, label2Text, renderer, painter };
}

function capturePaint(h, options = {}) {
  h.renderer.draws.length = 0;
  const frame = h.painter.paint(h.root, { uiLayer: false, ...options });
  const glyphDraws = h.renderer.draws
    .filter((draw) => draw.glyphs)
    .map((draw) => ({ rect: draw.rect, style: draw.style, glyphs: draw.glyphs }));
  return { frame, glyphDraws };
}

function setLabelText(h, which, text) {
  const node = which === 1 ? h.label1 : h.label2;
  const textNode = which === 1 ? h.label1Text : h.label2Text;
  textNode.textContent = text;
  const len = Array.from(text).length;
  node.lines = [{ start: 0, end: len, text, x: 10, baseline: which === 1 ? 26 : 66, width: Math.max(16, len * 8) }];
}

function cleanCounts(probe) {
  const out = {};
  for (const key of Object.keys(probe || {}).sort()) {
    if (typeof probe[key] === "number" && !key.endsWith("Ms")) out[key] = probe[key];
  }
  return out;
}

function normalizeGlyphOutput(result) {
  return {
    draws: result.glyphDraws,
    items: result.frame.items,
    texts: result.frame.texts
  };
}

function runScenario(mode) {
  if (mode === "cache-off") globalThis.__typoraDisableGlyphPlanCache = true;
  else delete globalThis.__typoraDisableGlyphPlanCache;
  if (mode === "upload-full") globalThis.__typoraDisableGlyphAtlasPartialUpload = true;
  else delete globalThis.__typoraDisableGlyphAtlasPartialUpload;
  globalThis.__typoraGlyphPlanProbe = {};
  globalThis.__typoraGlyphUploadProbe = {};
  try {
    const h = makeHarness();
    capturePaint(h, { treeDirty: false });
    assert.equal(h.painter.atlasUsage().overflow, 0, mode + " 初始帧不应溢出");
    assert.equal(h.painter.atlasUsage().page, 1024);
    const initial = capturePaint(h, { treeDirty: false });
    assert.ok(initial.glyphDraws.length >= 2);

    // 改长文本：ABCDEFGH(8 个新字形) + CD(2 个已有) 在 1024 页面超过 6-cell 容量。
    setLabelText(h, 1, "ABCDEFGH");

    let finalFrame;
    let finalProbe;
    let triggerFrame = null;
    if (mode === "forced-reset") {
      // 强制预溢出：先通过 warmGlyphs 写满图集溢出，下一帧 paint 顶部 reset 并 epoch+1。
      const warmed = h.painter.warmGlyphs([{ text: "EFGH", style: { ...FONT, color: "#000" } }]);
      assert.equal(warmed, 1);
      assert.ok(h.painter.atlasUsage().overflow > 0, "warmGlyphs 必须触发图集溢出");
      globalThis.__typoraGlyphPlanProbe = {};
      finalFrame = capturePaint(h, { layoutDirty: true, treeDirty: true });
      finalProbe = cleanCounts(globalThis.__typoraGlyphPlanProbe);
    } else {
      globalThis.__typoraGlyphPlanProbe = {};
      triggerFrame = capturePaint(h, { layoutDirty: true, treeDirty: true });
      assert.ok(h.painter.atlasUsage().overflow > 0, mode + " 首次增长帧必须触发图集溢出");
      assert.equal(h.painter.atlasUsage().page, 1024, mode + " 溢出后尚未 reset");
      globalThis.__typoraGlyphPlanProbe = {};
      globalThis.__typoraGlyphUploadProbe = {};
      finalFrame = capturePaint(h, { treeDirty: false });
      finalProbe = cleanCounts(globalThis.__typoraGlyphPlanProbe);
    }

    const usageAfterReset = h.painter.atlasUsage();
    assert.equal(usageAfterReset.page, 2048, mode + " 溢出 reset 后页面必须翻倍到 2048");
    assert.equal(usageAfterReset.overflow, 0, mode + " reset 后本帧不得继续溢出");
    assert.equal(usageAfterReset.size, 32, mode + " reset 后图集 cell 应恰为 8 字符×4 桶=32，无幽灵残留");

    const totalQuads = finalFrame.glyphDraws.reduce((sum, draw) => sum + draw.glyphs.quads.length, 0);
    assert.equal(finalFrame.glyphDraws.length, 2, mode + " 最终帧应只有两条文字 draw");
    assert.equal(totalQuads, 10, mode + " 最终帧应绘制 8+2=10 个字形，无缺失/无幽灵");
    assert.ok(finalFrame.glyphDraws[0].glyphs.quads.length === 8);
    assert.ok(finalFrame.glyphDraws[1].glyphs.quads.length === 2);
    for (const draw of finalFrame.glyphDraws) {
      for (const quad of draw.glyphs.quads) {
        assert.ok(quad.rect[2] > 0 && quad.rect[3] > 0, mode + " 字形 quad 不得是零尺寸幽灵");
        assert.ok(Array.isArray(quad.uv) && quad.uv.length === 4);
      }
    }

    // reset 后的新 epoch：再 fullCollect 应复用新计划，不得重复 prepare。
    globalThis.__typoraGlyphPlanProbe = {};
    const steady = capturePaint(h, { layoutDirty: true, treeDirty: true });
    const steadyProbe = cleanCounts(globalThis.__typoraGlyphPlanProbe);
    const steadyOutput = normalizeGlyphOutput(steady);
    assert.deepEqual(steadyOutput, normalizeGlyphOutput(finalFrame), mode + " 新 epoch 稳态输出与 reset 帧一致");

    // 局部上传开关有牙：新增一个字形 Z；默认走区域上传，开关置位强制全量上传。
    setLabelText(h, 2, "CDZ");
    globalThis.__typoraGlyphUploadProbe = {};
    const mutated = capturePaint(h, { layoutDirty: true, treeDirty: true });
    const uploadProbe = cleanCounts(globalThis.__typoraGlyphUploadProbe);
    const uploadOutput = normalizeGlyphOutput(mutated);

    return {
      mode,
      finalOutput: normalizeGlyphOutput(finalFrame),
      steadyOutput,
      uploadOutput,
      finalProbe,
      steadyProbe,
      uploadProbe,
      firstTriggerOverflow: triggerFrame ? h.painter.atlasUsage().overflow : null,
      resetPage: usageAfterReset.page,
      resetSize: usageAfterReset.size
    };
  } finally {
    delete globalThis.__typoraDisableGlyphPlanCache;
    delete globalThis.__typoraDisableGlyphAtlasPartialUpload;
    delete globalThis.__typoraGlyphPlanProbe;
    delete globalThis.__typoraGlyphUploadProbe;
  }
}

test("Stage V V4 图集溢出 epoch：默认 / 关计划缓存 / 强制预溢出 reset / 全量上传四路输出逐项一致且无幽灵字形", () => {
  const normal = runScenario("normal");
  const cacheOff = runScenario("cache-off");
  const forced = runScenario("forced-reset");
  const uploadFull = runScenario("upload-full");

  // 三/四路图形输出（rect/style/glyph quads/uv）逐项一致，reset 后无错字/缺字/幽灵。
  assert.deepEqual(cacheOff.finalOutput, normal.finalOutput, "关计划缓存最终输出必须与默认一致");
  assert.deepEqual(forced.finalOutput, normal.finalOutput, "强制预溢出 reset 最终输出必须与默认一致");
  assert.deepEqual(uploadFull.finalOutput, normal.finalOutput, "强制全量上传最终输出必须与默认一致");
  assert.deepEqual(cacheOff.uploadOutput, normal.uploadOutput, "关计划缓存 + 新字形输出与默认一致");
  assert.deepEqual(forced.uploadOutput, normal.uploadOutput, "强制 reset + 新字形输出与默认一致");
  assert.deepEqual(uploadFull.uploadOutput, normal.uploadOutput, "全量上传 + 新字形视觉输出与默认一致");

  // 旧计划不得复用：reset 帧 planCacheMisses>0 / prepareCalls>0 / hits=0；新 epoch 稳态才 hits>0、prepare=0。
  assert.equal(normal.finalProbe.planCacheHits || 0, 0, "reset 帧不得复用旧 planCache");
  assert.ok((normal.finalProbe.planCacheMisses || 0) >= 2, "reset 帧所有文字计划必须重新建立");
  assert.ok((normal.finalProbe.prepareCalls || 0) >= 2, "reset 帧必须重新 prepare（含未改的 CD 标记）");
  assert.equal(normal.finalProbe.collectPlanHits || 0, 0);
  assert.ok((normal.finalProbe.collectPlanMisses || 0) >= 2);
  assert.equal(normal.finalProbe.glyphsForPlanHits || 0, 0, "reset 帧旧 glyph 计划不得命中");
  assert.ok((normal.finalProbe.glyphsForMisses || 0) >= 2, "reset 帧必须重算 glyph 计划");
  assert.ok((normal.steadyProbe.planCacheHits || 0) >= 2, "新 epoch 稳态应命中计划缓存");
  assert.equal(normal.steadyProbe.planCacheMisses || 0, 0);
  assert.equal(normal.steadyProbe.prepareCalls || 0, 0, "新 epoch 稳态不得重复 prepare");
  assert.ok((normal.steadyProbe.glyphsForPlanHits || 0) >= 2);
  assert.equal(normal.steadyProbe.glyphsForMisses || 0, 0);

  // 关计划缓存：走 bypass，不触碰 R3 计划缓存计数，但仍需为 reset 后所有文字 prepare。
  assert.ok((cacheOff.finalProbe.collectPlanBypass || 0) >= 2);
  assert.ok((cacheOff.finalProbe.textKeyBypass || 0) >= 2);
  assert.ok((cacheOff.finalProbe.glyphsForBypass || 0) >= 2);
  assert.ok((cacheOff.finalProbe.prepareCalls || 0) >= 2);
  for (const key of ["planCacheHits", "planCacheMisses", "collectPlanHits", "collectPlanMisses", "glyphsForPlanHits", "glyphsForMisses"]) {
    assert.equal(cacheOff.finalProbe[key] || 0, 0, "关计划缓存不得产生 " + key);
  }

  // 强制预溢出 reset：由 warmGlyphs 直接触发，reset 帧同样 epoch 失效并重新 prepare 全部计划。
  assert.equal(forced.finalProbe.planCacheHits || 0, 0);
  assert.ok((forced.finalProbe.planCacheMisses || 0) >= 2, "强制 reset 后旧计划也不得复用");
  assert.ok((forced.finalProbe.prepareCalls || 0) >= 2);
  assert.ok((forced.steadyProbe.planCacheHits || 0) >= 2);
  assert.equal(forced.steadyProbe.prepareCalls || 0, 0);

  // 图集重置后全量上传 vs 默认区域上传：开关置位强制 full，默认走 region；视觉输出一致。
  assert.ok((normal.uploadProbe.region || 0) > 0, "默认应走局部区域上传");
  assert.equal(normal.uploadProbe.full || 0, 0, "默认无全量上传");
  assert.ok((uploadFull.uploadProbe.full || 0) > 0, "__typoraDisableGlyphAtlasPartialUpload=true 必须强制全量上传");
  assert.equal(uploadFull.uploadProbe.region || 0, 0, "强制全量上传不得再走区域上传");
  for (const run of [normal, cacheOff, forced, uploadFull]) {
    assert.equal(run.resetPage, 2048);
    assert.equal(run.resetSize, 32);
  }
});
