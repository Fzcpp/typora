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

// ---------------- FSM-1 纯函数 fontSignatureOf 记忆化测试（开关 __typoraEnableFontSigMemo 默认 off） ----------------

const FSM_MEMO_GLOBALS = ['__typoraEnableFontSigMemo', '__typoraDisableFontSigMemo', '__typoraDisableUsedFontFamily'];
after(() => {
  for (const k of FSM_MEMO_GLOBALS) { try { delete globalThis[k]; } catch { /* ignore */ } }
});

function withMemoFlags(enable, disable, fn) {
  const prevE = globalThis.__typoraEnableFontSigMemo;
  const prevD = globalThis.__typoraDisableFontSigMemo;
  if (enable === undefined) delete globalThis.__typoraEnableFontSigMemo; else globalThis.__typoraEnableFontSigMemo = enable;
  if (disable === undefined) delete globalThis.__typoraDisableFontSigMemo; else globalThis.__typoraDisableFontSigMemo = disable;
  try { return fn(); } finally {
    if (prevE === undefined) delete globalThis.__typoraEnableFontSigMemo; else globalThis.__typoraEnableFontSigMemo = prevE;
    if (prevD === undefined) delete globalThis.__typoraDisableFontSigMemo; else globalThis.__typoraDisableFontSigMemo = prevD;
  }
}
const baselineSig = (s) => withMemoFlags(false, undefined, () => fontSignatureOf(s));
const baselineSigDisable = (s) => withMemoFlags(true, true, () => fontSignatureOf(s));

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildFsmRandomStyles(count) {
  const rand = mulberry32(0x51a3c9e7);
  const pick = (arr) => arr[Math.floor(rand() * arr.length) % arr.length];
  const families = [
    'sans-serif', 'SERIF', 'Monospace', '"Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
    "'Noto Sans SC', 思源黑体, PingFang SC, sans-serif", '  Arial   ,   "Helvetica Neue"  , monospace  ',
    '"A\\"B Font", fallback-serif', "'Single Quoted Font', Georgia", '"CJK 字体 名", system-ui', '"inherit", serif',
    '', '   ', null, undefined, 'Times New Roman', 'Bahnschrift, "DIN Alternate", sans-serif',
  ];
  const usedFamilies = [undefined, null, '', '   ', 'Used Custom CJK 字体', '  Microsoft YaHei  ', 'SimSun, serif', 123];
  const sizes = [14, 16, 11.5456, 0, -0, -3, 100.25, NaN, Infinity, -Infinity, '14px', '14.0px', ' 12.5px ', '.75rem', '1.2em', '120%', 'clamp(12px, 2vw, 20px)', 'calc(1em + 2px)', '16', '', 'normal', null, undefined, 14.0000001];
  const weights = [400, 700, 350.6, 1, 1000, 1500, -10, 'normal', 'bold', 'BOLD', 'lighter', ' 650 ', '400', 400, NaN, '', null, undefined];
  const styles = ['normal', 'italic', 'oblique', 'oblique 10deg', 'oblique -12.5deg', 'oblique 0.25turn', 'oblique 1.5708rad', 'oblique 100grad', 'oblique  bad ', 'ITALIC', '', null, undefined, 12, NaN];
  const stretches = ['normal', 'condensed', 'ultra-condensed', 'extra-expanded', '75%', '112.5%', '100', 100, 75, 200.5, 'CONDENSED', 'weird', NaN, null, undefined];
  const spacings = ['normal', '0px', '2px', '-1.5px', '0.05em', '3px', 0, 1.5, ' 2.50px ', '', null, undefined, 'var(--ls)', NaN];
  const variants = ['normal', 'tabular-nums', 'tnum lining-nums', 'lnum tnum', 'tnum tnum', 'unknown-x tabular-nums', 'normal tabular-nums', '  TNUM   ZERO  ', '', null, undefined];
  const features = ['normal', '"kern" 1, "liga" 0', '"tnum", "onum" on', '"kern" off', '"a" 2, "b" 3, "a" 1', '"kern 1', '"unclosed', 'kern 0', '', null, undefined, ['x']];
  const kernings = ['auto', 'normal', 'none', 'AUTO', ' weird-kern ', '', null, undefined];
  const dirs = ['ltr', 'rtl', 'LTR', 'initial', '', null, undefined];
  const transforms = ['none', 'uppercase', 'lowercase', 'capitalize', 'NONE', 'weird-tf', '', null, undefined];
  const wms = ['horizontal-tb', 'vertical-rl', 'vertical-lr', 'sideways-lr', 'HORIZONTAL-TB', '', null, undefined];
  const tos = ['mixed', 'upright', 'sideways', 'MIXED', '', null, undefined];
  const bidi = ['normal', 'embed', 'isolate', 'NORMAL', '', null, undefined];
  const langs = ['zh-CN', 'en-US', 'ZH-cn', '  en  ', '', null, undefined];
  const opt = ['auto', 'none', 'AUTO', '', null, undefined];
  const vars = ['"wght" 650', '"wdth" 80, "wght" 500', '"WGHT"  700', 'normal', '', null, undefined];
  const synth = ['weight style', 'none', 'WEIGHT STYLE', 'weight', '', null, undefined];
  const ALL_FIELDS = [
    'fontFamily', 'usedFontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'fontStretch', 'letterSpacing', 'wordSpacing',
    'textTransform', 'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning', 'direction', 'writingMode',
    'textOrientation', 'unicodeBidi', 'lang', 'opticalSizing', 'variationSettings', 'synthesis',
  ];
  const pools = [families, usedFamilies, sizes, weights, styles, stretches, spacings, spacings, transforms, variants, features, kernings, dirs, wms, tos, bidi, langs, opt, vars, synth];
  const out = [];
  for (let i = 0; i < count; i += 1) {
    // 随机打乱字段写入顺序（证明 memo 不依赖 style 自有键插入顺序）
    const order = ALL_FIELDS.slice();
    for (let j = order.length - 1; j > 0; j -= 1) {
      const k = Math.floor(rand() * (j + 1));
      const tmp = order[j]; order[j] = order[k]; order[k] = tmp;
    }
    const obj = {};
    for (const key of order) {
      const poolIdx = ALL_FIELDS.indexOf(key);
      if (rand() < 0.32) continue; // 模拟字段缺省
      obj[key] = pick(pools[poolIdx]);
    }
    // 30% 样式倾向落在有限热点模板域以制造真实缓存命中（覆盖 二见准入/命中 路径）
    if (i % 10 < 3) {
      obj.fontFamily = pick(families.slice(0, 6));
      obj.fontSize = pick(['12px', '14px', '16px', '18px', 14]);
      obj.fontWeight = pick([400, 700, 'bold']);
    }
    out.push(obj);
  }
  return out;
}

test('FSM1-1 ≥55,000 组随机样式三轮 memo on vs 强制基线 deepStrictEqual / key / fontString / 序列化字段序与 keyBytes 一致', () => {
  const N = 55000;
  const styles = buildFsmRandomStyles(N);
  assert.ok(styles.length >= 50000);
  const savedUff = globalThis.__typoraDisableUsedFontFamily;
  let compared = 0;
  try {
    // 后半程切换 __typoraDisableUsedFontFamily 验证两个缓存桶各自与对应基线一致
    for (let round = 0; round < 3; round += 1) {
      for (let start = 0; start < N; start += 1000) {
        globalThis.__typoraDisableUsedFontFamily = (round === 2 && start >= 20000 && start < 40000) ? true : undefined;
        const end = Math.min(N, start + 1000);
        const ref = [];
        for (let i = start; i < end; i += 1) ref.push(baselineSigDisable(styles[i]));
        const got = withMemoFlags(true, undefined, () => {
          const arr = [];
          for (let i = start; i < end; i += 1) arr.push(fontSignatureOf(styles[i]));
          return arr;
        });
        for (let k = 0; k < got.length; k += 1) {
          const g = got[k];
          const b = ref[k];
          assert.equal(g.key, b.key, 'key 相等 round=' + round + ' i=' + (start + k));
          assert.equal(g.fontString, b.fontString, 'fontString 相等 i=' + (start + k));
          if (round === 1) assert.deepStrictEqual(g, b, 'deepStrictEqual i=' + (start + k));
          assert.equal(JSON.stringify(g), JSON.stringify(b), '字段顺序/JSON 序列化逐字节一致 i=' + (start + k));
          compared += 1;
        }
      }
    }
  } finally {
    if (savedUff === undefined) delete globalThis.__typoraDisableUsedFontFamily;
    else globalThis.__typoraDisableUsedFontFamily = savedUff;
  }
  assert.ok(compared >= 165000, '累计逐项对拍次数 ≥16.5 万，实测 ' + compared);
});

test('FSM1-2 memo on 命中时同内容新对象连续两次 Object.is 为 true，且纯缓存对象不被 intern 写入 id/fontSigId', () => {
  const templates = Array.from({ length: 200 }, (_, i) => ({
    fontFamily: 'CleanHotFont' + (i % 8) + ', sans-serif', fontSize: (12 + (i % 25)) + 'px',
    fontWeight: [400, 600, 700, 800][i % 4], letterSpacing: ((i % 5) * 0.1) + 'px',
  }));
  withMemoFlags(true, undefined, () => {
    for (let r = 0; r < 5; r += 1) for (const t of templates) fontSignatureOf({ ...t });
    let sharedCount = 0;
    for (let i = 0; i < templates.length; i += 1) {
      const a = fontSignatureOf({ ...templates[i] });
      const b = fontSignatureOf({ ...templates[i] });
      assert.deepStrictEqual(a, baselineSig(templates[i]));
      if (Object.is(a, b)) sharedCount += 1;
    }
    assert.equal(sharedCount, 200, '纯字符串热点模板在容量内应 200/200 复用同一引用，实测 ' + sharedCount);

    const reg = createFontSignatureRegistry();
    const sig = fontSignatureOf({ fontFamily: 'PureRefFont', fontSize: '15px', fontWeight: 600 });
    const rec1 = reg.intern(sig);
    assert.notEqual(rec1, sig, 'intern 新建展开 record 而非改写传入对象');
    assert.equal(rec1.id, 1);
    assert.equal(rec1.fontSigId, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(sig, 'id'), false, '纯缓存签名对象不被写入会话 id');
    assert.equal(Object.prototype.hasOwnProperty.call(sig, 'fontSigId'), false);
    const rec2 = reg.intern({ fontFamily: 'PureRefFont', fontSize: '15px', fontWeight: 600 });
    assert.equal(rec2, rec1, '同 registry 内 intern 仍按自身 byKey 幂等返回同一 record');
    assert.equal(rec2.id, 1);
    assert.equal(fontSignatureOf({ fontFamily: 'PureRefFont', fontSize: '15px', fontWeight: 600 }).key, sig.key);
  });
});

test('FSM1-3 createFontSignatureRegistry 在 memo on/off 下 id/fontSigId 序列与多实例独立性 100% 一致', () => {
  const seq = buildFsmRandomStyles(1800).concat(buildFsmRandomStyles(400).slice(0, 300));
  const runTrace = (memoOn) => withMemoFlags(memoOn, undefined, () => {
    const reg = createFontSignatureRegistry();
    const trace = [];
    for (let i = 0; i < seq.length; i += 1) {
      const s = seq[i];
      if (i % 3 === 0) trace.push(['sig', reg.signatureOf(s).id, reg.signatureOf(s).fontSigId]);
      else if (i % 3 === 1) trace.push(['id', reg.idOf(s)]);
      else {
        const pre = baselineSig(s);
        const r = reg.intern(pre);
        trace.push(['internPre', r.id, r.fontSigId, r.key]);
      }
      if (i % 250 === 249) reg.clear();
      trace.push(['size', reg.size]);
    }
    return trace;
  });
  const offTrace = runTrace(false);
  const onTrace = runTrace(true);
  const onTrace2 = runTrace(true);
  assert.deepStrictEqual(onTrace, offTrace, 'memo on/off 的 id、fontSigId 与 size 轨迹完全一致');
  assert.deepStrictEqual(onTrace2, onTrace);

  // memo 已缓存其他 50 个字体后，新建独立 registry 仍从 id=1 独立分配且 record 不跨实例共享
  withMemoFlags(true, undefined, () => {
    const regA = createFontSignatureRegistry();
    for (let i = 0; i < 50; i += 1) regA.idOf({ fontFamily: 'F' + i });
    const regB = createFontSignatureRegistry();
    const aRec = regA.intern({ fontFamily: 'SharedFont' });
    const bRec = regB.intern({ fontFamily: 'SharedFont' });
    assert.equal(bRec.id, 1);
    assert.equal(regB.idOf({ fontFamily: 'F0' }), 2, '另一实例的 id 序列不受纯函数 memo 共享影响');
    assert.notEqual(aRec, bRec, '不同 registry 的 record 对象各自独立');
  });
});

test('FSM1-4 默认开真值表（默认未设=开 / Enable=false 强关 / Disable=true 强关优先）与 __typoraDisableUsedFontFamily 分桶', () => {
  const prevU = globalThis.__typoraDisableUsedFontFamily;
  try {
    delete globalThis.__typoraDisableUsedFontFamily;
    withMemoFlags(undefined, undefined, () => {
      const warm = { fontFamily: 'DefaultOnWarmFont', fontSize: '14px', fontWeight: 600 };
      for (let i = 0; i < 6; i += 1) fontSignatureOf({ ...warm });
      const a = fontSignatureOf({ ...warm });
      const b = fontSignatureOf({ ...warm });
      assert.equal(Object.is(a, b), true, '默认未设开关时 memo 默认开启并复用引用');
      assert.deepStrictEqual(a, baselineSig(warm));
      assert.equal(Object.prototype.hasOwnProperty.call(a, 'id'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(a, 'fontSigId'), false);
      assert.equal(fontSignatureKey({ ...warm }), a.key);
      assert.equal(fontOf({ ...warm }), a.fontString);
      const reg = createFontSignatureRegistry();
      const r1 = reg.intern(a);
      assert.equal(r1.id, 1);
      assert.equal(reg.idOf({ fontFamily: 'DefaultOnOtherFont', fontSize: '16px' }), 2, '默认开下 registry id 分配顺序仍按 intern 调用次序');
      assert.equal(Object.prototype.hasOwnProperty.call(a, 'id'), false, '纯缓存对象未被写入会话 id');
    });

    withMemoFlags(false, undefined, () => {
      const warm = { fontFamily: 'ForceOffEnableFalseFont', fontSize: '15px' };
      for (let i = 0; i < 6; i += 1) fontSignatureOf({ ...warm });
      assert.equal(Object.is(fontSignatureOf({ ...warm }), fontSignatureOf({ ...warm })), false, 'Enable=false 强制走原函数不共享引用');
      assert.deepStrictEqual(fontSignatureOf({ ...warm }), baselineSig(warm));
    });

    for (const en of [undefined, true]) {
      withMemoFlags(en, true, () => {
        const warm = { fontFamily: 'ForceOffDisableFont', fontSize: '16px' };
        for (let i = 0; i < 6; i += 1) fontSignatureOf({ ...warm });
        assert.equal(Object.is(fontSignatureOf({ ...warm }), fontSignatureOf({ ...warm })), false, 'Disable=true 在 Enable=' + en + ' 时均强制关闭');
        assert.deepStrictEqual(fontSignatureOf({ ...warm }), baselineSig(warm));
      });
    }
    withMemoFlags(false, true, () => {
      const w = { fontFamily: 'BothOff', fontSize: '12px' };
      for (let i = 0; i < 5; i += 1) fontSignatureOf({ ...w });
      assert.equal(Object.is(fontSignatureOf({ ...w }), fontSignatureOf({ ...w })), false);
    });

    withMemoFlags(undefined, undefined, () => {
      const w = { fontFamily: 'ToggleDefFont', fontSize: '13px' };
      for (let i = 0; i < 5; i += 1) fontSignatureOf({ ...w });
      globalThis.__typoraEnableFontSigMemo = false;
      assert.equal(Object.is(fontSignatureOf({ ...w }), fontSignatureOf({ ...w })), false, '默认开下中途设 Enable=false 立即停缓存');
      globalThis.__typoraEnableFontSigMemo = undefined;
      delete globalThis.__typoraEnableFontSigMemo;
      globalThis.__typoraDisableFontSigMemo = true;
      assert.equal(Object.is(fontSignatureOf({ ...w }), fontSignatureOf({ ...w })), false, '中途设 Disable=true 立即停缓存');
      delete globalThis.__typoraDisableFontSigMemo;
      assert.equal(fontSignatureOf({ ...w }).key, baselineSig(w).key);
    });

    // 非枚举 getter 字段在默认开 hit 与 miss 下每次调用仍只读 1 次（与基线计数完全一致）
    let stretchReads = 0;
    const getterStyle = { fontSize: '14px' };
    Object.defineProperty(getterStyle, 'fontStretch', { enumerable: false, get() { stretchReads += 1; return '100%'; } });
    withMemoFlags(undefined, undefined, () => {
      stretchReads = 0;
      const g1 = fontSignatureOf(getterStyle);
      assert.equal(stretchReads, 1, 'getter 字段首次计算只读 1 次');
      stretchReads = 0;
      const g2 = fontSignatureOf(getterStyle);
      assert.equal(stretchReads, 1, '默认开下同对象再次调用仍只读 1 次（WeakMap/键读取一致）');
      assert.equal(g1.key, baselineSig({ fontSize: '14px', fontStretch: '100%' }).key);
    });

    const both = { fontFamily: 'ComputedFam', usedFontFamily: 'ActualUsedFam', fontSize: '14px' };
    for (const explicitEn of [undefined, true]) {
      withMemoFlags(explicitEn, undefined, () => {
        for (let r = 0; r < 5; r += 1) {
          globalThis.__typoraDisableUsedFontFamily = false;
          assert.equal(fontSignatureOf({ ...both }).key, baselineSig(both).key);
          globalThis.__typoraDisableUsedFontFamily = true;
          assert.equal(fontSignatureOf({ ...both }).key, withMemoFlags(false, undefined, () => fontSignatureOf(both)).key);
        }
        globalThis.__typoraDisableUsedFontFamily = false;
        assert.equal(Object.is(fontSignatureOf({ ...both }), fontSignatureOf({ ...both })), true);
      });
    }
  } finally {
    delete globalThis.__typoraEnableFontSigMemo;
    delete globalThis.__typoraDisableFontSigMemo;
    if (prevU === undefined) delete globalThis.__typoraDisableUsedFontFamily;
    else globalThis.__typoraDisableUsedFontFamily = prevU;
  }
});

test('FSM1-5 碰撞边界专项：number 与 string 区分（fontStretch 100 vs "100"）、控制字符/引号/JSON 串、非原语与非有限数旁路', () => {
  withMemoFlags(true, undefined, () => {
    // fontStretch number 100 与 string '100' 基线语义不同，memo 不得串值
    const numStretch = { fontFamily: 'F', fontSize: '14px', fontStretch: 100 };
    const strStretch = { fontFamily: 'F', fontSize: '14px', fontStretch: '100' };
    for (let i = 0; i < 6; i += 1) {
      const a = fontSignatureOf({ ...numStretch });
      const b = fontSignatureOf({ ...strStretch });
      assert.deepStrictEqual(a, baselineSig(numStretch));
      assert.deepStrictEqual(b, baselineSig(strStretch));
      assert.notEqual(a.key, b.key, 'fontStretch 数值 100 与字符串 100 语义不同不得串键');
    }
    // 非原语数组/对象/布尔与非有限数：旁路原函数也必须与基线逐字节一致
    const weirds = [
      { fontFamily: ['A', 'B'], fontSize: '14px' },
      { fontFamily: { toString() { return 'CustomObj'; } }, fontSize: '14px' },
      { fontFamily: 'A', fontSize: '14px', fontVariantNumeric: ['tnum'] },
      { fontFamily: 'A', fontSize: NaN, fontWeight: 400 },
      { fontFamily: 'A', fontSize: Infinity },
      { fontFamily: 'A', fontSize: -Infinity },
      { fontFamily: 'A', fontSize: '14px', fontStyle: NaN },
      { fontFamily: 'A', fontSize: '14px', fontFeatureSettings: ['a'] },
      { fontFamily: 'A', fontSize: '14px', fontWeight: true },
      { fontFamily: Symbol('symfam'), fontSize: '14px' },
      { fontFamily: 'A' + String.fromCharCode(1) + ':"x"', fontSize: '14px', letterSpacing: '2px' },
      { fontFamily: 'A', fontSize: '14px', letterSpacing: String.fromCharCode(1) + '2' },
      { fontFamily: '["a","b"]', fontStyle: '{"x":1}', textTransform: '14:foo' },
      null, undefined, 123, 'plain-string-style',
    ];
    for (const w of weirds) {
      for (let r = 0; r < 4; r += 1) {
        const got = fontSignatureOf(w);
        const ref = baselineSig(w);
        assert.equal(got.key, ref.key);
        assert.equal(got.fontString, ref.fontString);
        assert.deepStrictEqual(got, ref);
      }
    }
    // null 与 undefined 的等价字段共享命中也安全（fontSize null/undefined 基线同值）
    assert.equal(fontSignatureOf({ fontSize: null }).key, fontSignatureOf({ fontSize: undefined }).key);
  });
});

test('FSM1-6 容量上限淘汰压力：数万唯一族与唯一内层键压力下全部结果正确且淘汰后缓存仍健康复用', () => {
  withMemoFlags(true, undefined, () => {
    for (let i = 0; i < 30000; i += 1) {
      const s = { fontFamily: 'CapFam' + i, fontSize: (10 + (i % 20)) + 'px' };
      const r = fontSignatureOf(s);
      if (i % 1500 === 0) assert.deepStrictEqual(r, baselineSig(s));
    }
    for (let i = 0; i < 20000; i += 1) {
      const s = { fontFamily: 'SameBigFam', fontSize: (8 + i * 0.001).toFixed(4) + 'px' };
      const r = fontSignatureOf(s);
      if (i % 1000 === 0) assert.equal(r.key, baselineSig(s).key);
    }
    const small = { fontFamily: 'PostCapFam', fontSize: '15px', fontWeight: 700 };
    for (let i = 0; i < 5; i += 1) fontSignatureOf({ ...small });
    const a = fontSignatureOf({ ...small });
    const b = fontSignatureOf({ ...small });
    assert.equal(Object.is(a, b), true, '整桶淘汰后新热点数据仍能正常建立缓存并复用引用');
    assert.deepStrictEqual(a, baselineSig(small));
  });
});
