import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  fontSignatureOf,
  fontSignatureKey,
  fnv1a32Bytes,
  canonicalPx,
  shortestF32Text,
  f32BitsOf,
  normalizeFamilyList,
  normalizeVariant,
  normalizeFeatures,
  normalizeVariantNumeric,
  createFontSignatureRegistry,
  legacyFontOf,
  fontOf,
  letterSpacingOf,
  FONT_SIGNATURE_SCHEMA_REV,
  MEASURE_SCHEMA_REV,
} from '../src/text/font-signature.js';
import { createTextMeasure, fontOf as measureFontOf, variantOf, variantKeyOf, NORMAL_VARIANT } from '../src/text/measure.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vectorsDoc = JSON.parse(readFileSync(path.join(__dirname, 'font-signature-vectors.json'), 'utf8'));

test('font-signature vectors：JS 规范 key 字节与向量逐项一致（无 | 拼接）', () => {
  assert.equal(vectorsDoc.schema, 1);
  assert.equal(vectorsDoc.version, 'L2FS1');
  assert.ok(vectorsDoc.vectors.length >= 40);
  for (const vector of vectorsDoc.vectors) {
    const signature = fontSignatureOf(vector.style);
    assert.equal(signature.key, vector.key, 'key mismatch for ' + vector.name);
    assert.deepEqual(Array.from(signature.keyBytes), Array.from(Buffer.from(vector.key, 'utf8')), 'keyBytes mismatch for ' + vector.name);
    assert.equal(fontSignatureKey(vector.style), vector.key);
    assert.equal(typeof signature.hash32, 'number');
    assert.equal(signature.hash32, vector.hash32, 'hash32 mismatch for ' + vector.name);
    assert.equal(fnv1a32Bytes(Buffer.from(vector.key, 'utf8')), vector.hash32, 'fnv1a32Bytes mismatch for ' + vector.name);
    assert.equal(Object.prototype.hasOwnProperty.call(signature, 'key'), true);
    assert.ok(!signature.key.includes('||'), 'key must not contain legacy concatenation markers');

    const fields = signature.fields;
    const expect = vector.expect;
    assert.deepEqual(fields.family, expect.family, 'family ' + vector.name);
    assert.equal(fields.size, expect.size, 'size ' + vector.name);
    assert.equal(fields.sizeResolved, expect.sizeResolved, 'sizeResolved ' + vector.name);
    assert.equal(fields.weight, expect.weight, 'weight ' + vector.name);
    assert.equal(fields.weightResolved, expect.weightResolved, 'weightResolved ' + vector.name);
    assert.equal(fields.style, expect.style, 'style ' + vector.name);
    assert.equal(fields.stretch, expect.stretch, 'stretch ' + vector.name);
    assert.equal(fields.stretchResolved, expect.stretchResolved, 'stretchResolved ' + vector.name);
    assert.equal(fields.letterSpacing, expect.letterSpacing, 'letterSpacing ' + vector.name);
    assert.equal(fields.letterSpacingResolved, expect.letterSpacingResolved, 'letterSpacingResolved ' + vector.name);
    assert.equal(fields.wordSpacing, expect.wordSpacing, 'wordSpacing ' + vector.name);
    assert.equal(fields.wordSpacingResolved, expect.wordSpacingResolved, 'wordSpacingResolved ' + vector.name);
    assert.equal(fields.textTransform, expect.textTransform, 'textTransform ' + vector.name);
    assert.deepEqual(fields.variantNumeric, expect.variantNumeric, 'variantNumeric ' + vector.name);
    assert.deepEqual(fields.featureSettings, expect.featureSettings, 'featureSettings ' + vector.name);
    assert.equal(fields.kerning, expect.kerning, 'kerning ' + vector.name);
    assert.equal(fields.direction, expect.direction, 'direction ' + vector.name);
    assert.deepEqual(fields.extra, expect.extra, 'extra ' + vector.name);
    assert.deepEqual(fields.optional, expect.optional, 'optional ' + vector.name);
    assert.deepEqual(signature.tags.unresolved, expect.unresolved, 'unresolved tags ' + vector.name);
    assert.deepEqual(signature.tags.unsupported, expect.unsupported, 'unsupported tags ' + vector.name);
  }
});

test('font-signature equivalence：浮点噪声/默认值归一后共享同一 key', () => {
  const key = (style) => fontSignatureOf(style).key;
  assert.equal(key({ fontSize: '11.545599999999999px' }), key({ fontSize: '11.5456px' }));
  assert.equal(key({ letterSpacing: '0.49920000000000003px' }), key({ letterSpacing: '0.4992px' }));
  assert.equal(key({ fontWeight: 'normal' }), key({}));
  assert.equal(key({ fontWeight: 'bold' }), key({ fontWeight: 700 }));
  assert.equal(key({ letterSpacing: 'normal', wordSpacing: 'normal' }), key({}));
  assert.equal(key({ letterSpacing: '0px', wordSpacing: '0px' }), key({}));
  assert.equal(key({ fontFamily: '"Segoe   UI", SANS-SERIF' }), key({ fontFamily: "'Segoe UI', sans-serif" }));
  assert.equal(key({ fontFeatureSettings: '"liga" off, "tnum" 1' }), key({ fontFeatureSettings: '"tnum" on, "liga" 0' }));
  assert.notEqual(key({ fontSize: '1.2rem' }), key({ fontSize: '19.2px' }));
  assert.notEqual(key({ fontKerning: 'normal' }), key({ fontKerning: 'auto' }));
  assert.notEqual(key({ direction: 'rtl' }), key({ direction: 'ltr' }));
});

test('canonicalPx / 归一纯函数：f32 bits、最短回写、family/variant/features', () => {
  const noisy = canonicalPx('11.545599999999999px');
  const clean = canonicalPx('11.5456px');
  assert.equal(noisy.resolved, true);
  assert.equal(clean.resolved, true);
  assert.equal(noisy.bits, clean.bits);
  assert.equal(noisy.text, '11.5456');
  assert.equal(shortestF32Text(Math.fround(0.49920000000000003)), '0.4992');
  assert.equal(f32BitsOf(-0), 0);
  assert.equal(canonicalPx('-0px').bits, 0);
  assert.equal(canonicalPx('calc(10px + 1em)').resolved, false);
  assert.equal(canonicalPx('normal').resolved, false);

  assert.deepEqual(normalizeFamilyList('  "Cascadia   Code" ,Consolas,  SANS-SERIF '), ['Cascadia Code', 'Consolas', 'sans-serif']);
  assert.deepEqual(normalizeFamilyList(''), ['sans-serif']);
  assert.deepEqual(normalizeFamilyList('"Times New Roman", serif'), ['Times New Roman', 'serif']);

  const numeric = normalizeVariantNumeric('onum tnum onum');
  assert.deepEqual(numeric.tokens, ['oldstyle-nums', 'tabular-nums']);
  assert.equal(numeric.unresolved, false);
  const features = normalizeFeatures('"liga" off, "tnum" on, "liga" 1');
  assert.equal(features.unresolved, false);
  assert.deepEqual(features.entries, [['liga', '1'], ['tnum', '1']]);
  assert.equal(features.css, '"liga" 1, "tnum" 1');
  const badFeatures = normalizeFeatures('"liga" 1, "broken');
  assert.equal(badFeatures.unresolved, true);
  assert.equal(badFeatures.raw, '"liga" 1, "broken');

  const variant = normalizeVariant({ fontVariantNumeric: 'tnum', fontFeatureSettings: '"liga" 0', fontKerning: 'none' });
  assert.equal(variant.numeric, 'tabular-nums');
  assert.equal(variant.features, '"liga" 0');
  assert.equal(variant.kerning, 'none');
  assert.ok(!variant.key.includes('|'), 'canonical variant key must not use pipe concatenation');

  // 旧 variantOf / variantKeyOf 行为保持兼容（measure-cache/probe 旧路径与既有测试依赖）。
  assert.equal(variantKeyOf({ fontVariantNumeric: 'normal', fontFeatureSettings: 'normal', fontKerning: 'auto' }), '');
  assert.equal(variantOf({}), NORMAL_VARIANT);
  assert.equal(variantOf({ fontVariantNumeric: 'tabular-nums' }).numeric, 'tabular-nums');
  assert.equal(variantOf({ fontVariantNumeric: 'tabular-nums' }).key, 'tabular-nums');
  assert.equal(legacyFontOf({ fontFamily: 'TestFont', fontSize: '10px', fontWeight: '400', fontStyle: 'normal' }), '400 10px TestFont');
});

test('createFontSignatureRegistry：按规范 key intern 稠密 id，等价样式复用 id', () => {
  const registry = createFontSignatureRegistry();
  const a = registry.signatureOf({ fontSize: '11.545599999999999px' });
  const b = registry.signatureOf({ fontSize: '11.5456px' });
  assert.equal(a.id, 1);
  assert.equal(a.fontSigId, 1);
  assert.equal(b.id, 1);
  assert.equal(registry.signatureOf({ fontWeight: 'bold' }).id, 2);
  assert.equal(registry.signatureOf({ fontWeight: 700 }).id, 2);
  assert.equal(registry.keyCount, 2);
  assert.equal(registry.getById(2).key, fontSignatureOf({ fontWeight: 700 }).key);
  registry.clear();
  assert.equal(registry.size, 0);
  assert.equal(registry.signatureOf({}).id, 1);
});

test('回退开关 __typoraDisableFontSignatureV2：fontOf/letterSpacingOf 回退旧串语义', () => {
  const prev = globalThis.__typoraDisableFontSignatureV2;
  const style = { fontWeight: 'bold', fontSize: '11.545599999999999px', fontFamily: 'TestFont', letterSpacing: '0.49920000000000003px' };
  try {
    delete globalThis.__typoraDisableFontSignatureV2;
    assert.equal(fontOf(style), '700 11.5456px TestFont');
    assert.equal(measureFontOf(style), '700 11.5456px TestFont');
    assert.equal(letterSpacingOf(style), '0.4992px');
    globalThis.__typoraDisableFontSignatureV2 = true;
    assert.equal(fontOf(style), 'bold 11.545599999999999px TestFont');
    assert.equal(measureFontOf(style), 'bold 11.545599999999999px TestFont');
    assert.equal(letterSpacingOf(style), '0.49920000000000003px');
  } finally {
    if (prev === undefined) delete globalThis.__typoraDisableFontSignatureV2;
    else globalThis.__typoraDisableFontSignatureV2 = prev;
  }
});

// ---- 纯 Node 最小 canvas 桩：验证 measure 实例的签名接口、版本与 S1 键规范化 ----
const originalDocument = globalThis.document;
let createdContexts = [];
function installFakeDocument() {
  createdContexts = [];
  const fakeDocument = {
    documentElement: { appendChild() {} },
    body: { appendChild() {}, children: [] },
    createElement(tag) {
      const element = {
        tagName: String(tag).toUpperCase(), style: {}, width: 0, height: 0, children: [],
        appendChild() {}, remove() {},
      };
      if (String(tag).toLowerCase() === 'canvas') {
        const ctx = {
          font: '', letterSpacing: '0px',
          measureText(text) {
            const value = String(text == null ? '' : text);
            const match = /(\d+(?:\.\d+)?)px/.exec(String(this.font || ''));
            const size = match ? Number(match[1]) : 16;
            return {
              width: Array.from(value).length * size,
              fontBoundingBoxAscent: size * 0.8,
              fontBoundingBoxDescent: size * 0.2,
              actualBoundingBoxAscent: size * 0.8,
              actualBoundingBoxDescent: size * 0.2,
            };
          },
        };
        createdContexts.push(ctx);
        element.getContext = () => ctx;
      }
      return element;
    },
  };
  globalThis.document = fakeDocument;
  return fakeDocument;
}
installFakeDocument();
after(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  const prev = globalThis.__typoraDisableFontSignatureV2;
  if (prev !== undefined) delete globalThis.__typoraDisableFontSignatureV2;
});

test('fnv1a32Bytes：空字节保留 0，跨语言 hash 与 key 同步', () => {
  assert.equal(fnv1a32Bytes(new Uint8Array(0)), 0);
  assert.equal(fnv1a32Bytes(Buffer.from('abc', 'utf8')), 0x1a47e90b);
});

const totalCanvasCalls = () => createdContexts.reduce((sum, ctx) => sum + (ctx._calls || 0), 0);
const wrapCtxCounters = () => {
  for (const ctx of createdContexts) {
    if (ctx._wrapped) continue;
    ctx._wrapped = true;
    const original = ctx.measureText.bind(ctx);
    ctx._calls = 0;
    ctx.measureText = (text) => { ctx._calls += 1; return original(text); };
  }
};

test('measure 实例：fontSignatureOf/getMetricsRev/invalidate/onMetricsRevChange 与 schemaRev', () => {
  installFakeDocument();
  const measure = createTextMeasure({ domProbes: false });
  const style = { fontFamily: 'TestFont', fontSize: '10px', fontWeight: '400', fontStyle: 'normal' };
  const sig = measure.fontSignatureOf(style);
  const sig2 = measure.fontSignatureOf({ ...style });
  assert.equal(sig.id, sig.fontSigId);
  assert.equal(sig.id, sig2.id);
  assert.equal(sig.key, fontSignatureOf(style).key);
  assert.equal(sig.hash32, fontSignatureOf(style).hash32, 'measure.fontSignatureOf 透出 hash32');
  assert.equal(sig.hash32, sig2.hash32);
  assert.ok(Number.isInteger(sig.hash32) && sig.hash32 > 0);
  assert.equal(sig.fontString, '400 10px TestFont');
  assert.equal(sig.letterSpacingCss, '0px', 'A2-plus：fontSignatureOf 必须透出规范 letterSpacingCss');
  assert.equal(sig.wordSpacingCss, '0px', 'A2-plus：fontSignatureOf 必须透出规范 wordSpacingCss');
  const spacedRaw = fontSignatureOf({ ...style, letterSpacing: '2px', wordSpacing: '4px' });
  const spaced = measure.fontSignatureOf({ ...style, letterSpacing: '2px', wordSpacing: '4px' });
  assert.equal(spaced.letterSpacingCss, spacedRaw.letterSpacingCss, 'letterSpacingCss 与 raw signature 一致');
  assert.equal(spaced.wordSpacingCss, spacedRaw.wordSpacingCss, 'wordSpacingCss 与 raw signature 一致');
  assert.equal(spaced.letterSpacingCss, '2px');
  assert.equal(spaced.wordSpacingCss, '4px');
  assert.equal(spaced.key, spacedRaw.key);
  assert.equal(sig.schemaRev, MEASURE_SCHEMA_REV);
  assert.equal(sig.schemaRev, 2);
  assert.equal(sig.fontSchemaRev, FONT_SIGNATURE_SCHEMA_REV);
  assert.equal(sig.metricsRev, 0);
  assert.equal(measure.getMeasureSchemaRev(), 2);
  assert.equal(measure.getMetricsRev(), 0);
  assert.equal(measure.getFontMetricsRev(), 0);

  const events = [];
  const unsubscribe = measure.onMetricsRevChange((rev, meta) => events.push({ rev, meta }));
  const first = measure.measure(style, 'abc', { host: null });
  assert.equal(first.width, 30);
  assert.equal(measure.getMetricsRev(), 0);
  const invalidated = measure.invalidateFontMetrics('fonts-ready');
  assert.equal(invalidated.metricsRev, 1);
  assert.equal(invalidated.fontMetricsRev, 1);
  assert.equal(measure.getMetricsRev(), 1);
  assert.equal(measure.getFontMetricsRev(), 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].rev, 1);
  assert.equal(events[0].meta.reason, 'fonts-ready');
  unsubscribe();
  measure.invalidateFontMetrics('after-unsubscribe');
  assert.equal(measure.getMetricsRev(), 2);
  assert.equal(events.length, 1);
  measure.clear();
  assert.equal(measure.getMetricsRev(), 3);
});

test('S1 键规范化：浮点噪声同 key 命中缓存；回退开关保留旧 raw 键行为', () => {
  installFakeDocument();
  const measure = createTextMeasure({ domProbes: false });
  const noisy = { fontFamily: 'TestFont', fontSize: '11.545599999999999px', fontWeight: '400', fontStyle: 'normal' };
  const clean = { fontFamily: 'TestFont', fontSize: '11.5456px', fontWeight: '400', fontStyle: 'normal' };
  measure.measure(noisy, 'abc', { host: null });
  const beforeCalls = measure.profiler.snapshot().ctx.measureTextCalls;
  const hit = measure.measure(clean, 'abc', { host: null });
  assert.equal(hit.width, measure.measure(noisy, 'abc', { host: null }).width);
  assert.equal(measure.profiler.snapshot().ctx.measureTextCalls, beforeCalls, '规范化后 11.545599999999999px 与 11.5456px 应共享缓存命中');

  installFakeDocument();
  const prev = globalThis.__typoraDisableFontSignatureV2;
  globalThis.__typoraDisableFontSignatureV2 = true;
  try {
    const legacyMeasure = createTextMeasure({ domProbes: false });
    legacyMeasure.measure(noisy, 'abc', { host: null });
    const legacyBefore = legacyMeasure.profiler.snapshot().ctx.measureTextCalls;
    legacyMeasure.measure(clean, 'abc', { host: null });
    assert.ok(legacyMeasure.profiler.snapshot().ctx.measureTextCalls > legacyBefore, '回退开关下旧 raw font 键行为保持（不同 raw 串分别量）');
  } finally {
    if (prev === undefined) delete globalThis.__typoraDisableFontSignatureV2;
    else globalThis.__typoraDisableFontSignatureV2 = prev;
  }
});
