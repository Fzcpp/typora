import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  segmentShapingRuns,
  isUnsafeWholeRun,
  canSplitBetween,
  calibrateSplitSafety,
  mapRunsToScalarOffsets,
  transformDrawText,
  scriptClassOfText,
  SPLIT_CANARIES,
} from '../src/text/run-segment.js';
import { createTextMeasure } from '../src/text/measure.js';
import { fontSignatureOf } from '../src/text/font-signature.js';

test('run-segment：安全空白/脚本/标点边界可切，同脚本词内不切', () => {
  const splitTexts = (style, text) => segmentShapingRuns(style, text).map((run) => run.text);
  assert.deepEqual(splitTexts({}, 'Hello world'), ['Hello', ' ', 'world']);
  assert.deepEqual(splitTexts({}, 'Hello世界'), ['Hello', '世界']);
  assert.deepEqual(splitTexts({}, '骑士 巨人'), ['骑士', ' ', '巨人']);
  assert.deepEqual(splitTexts({}, '你好，世界'), ['你好', '，', '世界']);
  assert.deepEqual(splitTexts({}, '12:59'), ['12:59'], '时间内部不切');
  assert.deepEqual(splitTexts({}, '3.14'), ['3.14'], '小数内部不切');
  assert.deepEqual(splitTexts({}, 'v1.2.3'), ['v1.2.3'], '版本号内部不切');
  assert.deepEqual(splitTexts({}, '   '), ['   '], '空白整串单 run 不拆字符');
  const runs = segmentShapingRuns({}, 'Hello世界');
  assert.ok(runs.every((run) => run.kind === 'safe'));
  assert.deepEqual(mapRunsToScalarOffsets(runs), [{ start: 0, end: 5 }, { start: 5, end: 7 }]);
  assert.equal(runs.map((run) => run.text).join(''), 'Hello世界');
  assert.equal(scriptClassOfText('Hello世界'), 'latin+cjk');
  assert.equal(scriptClassOfText('abc123'), 'latin+digits');
  assert.equal(scriptClassOfText('骑士'), 'cjk');
});

test('run-segment：复杂/不安全文本与样式 → single whole-run fallback', () => {
  const complex = [
    ['combining', {}, 'e\u0301'],
    ['zwj-emoji', {}, '👨‍👩‍👧‍👦'],
    ['flag', {}, '🇨🇳'],
    ['keycap', {}, '1\uFE0F\u20E3'],
    ['skin-tone', {}, '👍🏽'],
    ['arabic', {}, 'مرحبا'],
    ['hebrew', {}, 'שלום'],
    ['indic', {}, 'नमस्ते'],
    ['hangul', {}, '한글'],
    ['newline', {}, 'a\nb'],
    ['rtl-style', { direction: 'rtl' }, 'Hello world'],
    ['ligature-feature', { fontFeatureSettings: '"liga" 1' }, 'fi fi'],
    ['unsafe-numeric', { fontVariantNumeric: 'small-caps' }, 'Hello 12'],
    ['unknown-transform', { textTransform: 'full-size-kana' }, 'Hello'],
    ['transform-expand', { textTransform: 'uppercase' }, 'ß'],
  ];
  for (const [name, style, text] of complex) {
    const runs = segmentShapingRuns(style, text);
    assert.equal(runs.length, 1, name + ' 应整文本 single whole-run');
    assert.equal(runs[0].kind, 'fallback', name + ' kind=fallback');
    assert.equal(isUnsafeWholeRun(style, text) || ['newline', 'unknown-transform', 'transform-expand', 'rtl-style', 'ligature-feature', 'unsafe-numeric'].includes(name), true, name);
  }
  const empty = segmentShapingRuns({}, '');
  assert.equal(empty.length, 1);
  assert.equal(empty[0].reason, 'empty');
  const safeFeature = segmentShapingRuns({ fontFeatureSettings: '"tnum" 1' }, '12 34');
  assert.ok(safeFeature.length >= 1);
  assert.ok(safeFeature.every((run) => run.kind === 'safe'));
});

test('canSplitBetween / mapRunsToScalarOffsets 边界语义', () => {
  assert.equal(canSplitBetween({ kind: 'latin' }, { kind: 'space' }), true);
  assert.equal(canSplitBetween({ kind: 'space' }, { kind: 'latin' }), true);
  assert.equal(canSplitBetween({ kind: 'latin' }, { kind: 'latin' }), false, '同脚本词内不切');
  assert.equal(canSplitBetween({ kind: 'digits' }, { kind: 'latin' }), false);
  assert.equal(canSplitBetween({ kind: 'latin' }, { kind: 'han' }), true, '安全脚本边界');
  assert.equal(canSplitBetween({ kind: 'punct' }, { kind: 'han' }), true);
  assert.equal(canSplitBetween({ kind: 'space' }, { kind: 'space' }), false);
  assert.equal(canSplitBetween({ kind: 'latin' }, { kind: 'punct' }, { protected: true }), false, '受保护 token 不切');
  assert.equal(canSplitBetween({ kind: 'other' }, { kind: 'space' }), false);
});

test('calibrateSplitSafety：canary 逐 run 宽度和必须等于整串宽度，失败即不安全', () => {
  let wholeCalls = 0;
  const linearWidth = (text) => {
    wholeCalls += 1;
    return Array.from(String(text)).length * 10;
  };
  assert.equal(calibrateSplitSafety({ key: 'linear' }, linearWidth), true);
  assert.ok(wholeCalls >= SPLIT_CANARIES.length);

  const kernedWidth = (text) => {
    const value = String(text);
    let width = Array.from(value).length * 10;
    if (value.includes('AV AV')) width -= 3;
    return width;
  };
  assert.equal(calibrateSplitSafety({ key: 'kerned' }, kernedWidth), false);
  assert.equal(calibrateSplitSafety({ key: 'missing-fn' }), false);
  assert.equal(calibrateSplitSafety({ key: 'obj', tags: { unsupported: ['lang'], unresolved: [] } }, linearWidth), false);
  assert.equal(transformDrawText('abc', 'uppercase'), 'ABC');
});

// ---- 纯 Node canvas 桩：新 host-null 缓存路径与旧路径数值逐位等价 ----
const originalDocument = globalThis.document;
const originalSwitch = globalThis.__typoraDisableShapingCache;
const fakeContexts = [];
function installFakeDocument() {
  const makeCtx = () => {
    const ctx = {
      font: '', letterSpacing: '0px',
      measureText(text) {
        const value = String(text == null ? '' : text);
        const sizeMatch = /(\d+(?:\.\d+)?)px/.exec(String(this.font || ''));
        const size = sizeMatch ? Number(sizeMatch[1]) : 16;
        const spacing = parseFloat(String(this.letterSpacing || '0')) || 0;
        let width = 0;
        for (const ch of Array.from(value)) {
          if (ch === ' ') width += (5 + spacing) * (size / 10);
          else if (ch >= 'A' && ch <= 'Z') width += (12 + spacing) * (size / 10);
          else if (ch.codePointAt(0) > 0x2e80) width += (16 + spacing) * (size / 10);
          else width += (10 + spacing) * (size / 10);
        }
        return {
          width,
          fontBoundingBoxAscent: size * 0.8,
          fontBoundingBoxDescent: size * 0.2,
          actualBoundingBoxAscent: size * 0.8,
          actualBoundingBoxDescent: size * 0.2,
        };
      },
    };
    fakeContexts.push(ctx);
    return ctx;
  };
  globalThis.document = {
    documentElement: { appendChild() {} },
    body: { appendChild() {}, children: [] },
    createElement(tag) {
      const element = { style: {}, width: 0, height: 0, appendChild() {}, remove() {} };
      if (String(tag).toLowerCase() === 'canvas') element.getContext = () => makeCtx();
      return element;
    },
  };
}
installFakeDocument();
after(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  if (originalSwitch === undefined) delete globalThis.__typoraDisableShapingCache;
  else globalThis.__typoraDisableShapingCache = originalSwitch;
});

test('新 host-null 缓存路径与旧路径 measure/advances 数值逐位等价（语料 × 样式）', () => {
  const base = {
    fontFamily: 'TestFont', fontSize: '10px', fontWeight: '400', fontStyle: 'normal',
    fontStretch: 'normal', letterSpacing: 'normal', wordSpacing: 'normal',
    fontVariantNumeric: 'normal', fontFeatureSettings: 'normal', fontKerning: 'auto',
    lineHeight: 'normal', textTransform: 'none',
  };
  const styles = [
    base,
    { ...base, textTransform: 'uppercase' },
    { ...base, letterSpacing: '0.5px' },
    { ...base, fontWeight: 'bold', fontStyle: 'italic', fontSize: '12px' },
    { ...base, fontVariantNumeric: 'tabular-nums' },
    { ...base, fontFeatureSettings: '"liga" 1' },
    { ...base, direction: 'rtl' },
  ];
  const texts = [
    'abc', 'hello world', 'Hello 世界', '你好，世界', '12:59', '3.14', 'AV AV', 'a  b',
    '  lead', 'trail  ', '   ', '', 'e\u0301', '👨‍👩‍👧‍👦', 'مرحبا', 'foo-bar', 'WAVE', 'fi fi',
  ];
  delete globalThis.__typoraDisableShapingCache;
  const newMeasure = createTextMeasure({ domProbes: false });
  globalThis.__typoraDisableShapingCache = true;
  const oldMeasure = createTextMeasure({ domProbes: false });
  for (const style of styles) {
    for (const text of texts) {
      const oldMetrics = oldMeasure.measure(style, text, { host: null });
      const newMetrics = newMeasure.measure(style, text, { host: null });
      assert.deepEqual(newMetrics, oldMetrics, 'measure mismatch style=' + JSON.stringify(style) + ' text=' + text);
      const oldAdvances = oldMeasure.advances(style, text, { host: null });
      const newAdvances = newMeasure.advances(style, text, { host: null });
      assert.deepEqual(newAdvances, oldAdvances, 'advances mismatch style=' + JSON.stringify(style) + ' text=' + text);
      const expectedScalars = Array.from(transformDrawText(text, style.textTransform)).length;
      assert.equal(newAdvances.length, expectedScalars);
    }
  }
  // 新路径第二次同请求应命中 L2，不再产生 ctx.measureText
  delete globalThis.__typoraDisableShapingCache;
  const style = base;
  newMeasure.measure(style, 'repeat-hit', { host: null });
  newMeasure.advances(style, 'repeat-hit', { host: null });
  const before = newMeasure.profiler.snapshot();
  const hitMetrics = newMeasure.measure(style, 'repeat-hit', { host: null });
  const hitAdvances = newMeasure.advances(style, 'repeat-hit', { host: null });
  const afterSnap = newMeasure.profiler.snapshot();
  assert.equal(afterSnap.ctx.measureTextCalls, before.ctx.measureTextCalls, 'L2/advances 命中不调用 measureText');
  assert.equal(afterSnap.node.hits, before.node.hits + 1);
  assert.equal(afterSnap.advances.hits, before.advances.hits + 1);
  assert.ok(hitMetrics.width > 0);
  assert.ok(hitAdvances.length > 0);
});

test('run-segment：precomputedSig 复用不回读签名、等价并支持非法回退', () => {
  const counter = { reads: 0 };
  const style = { fontSize: '14px', lineHeight: '20px' };
  Object.defineProperty(style, 'fontStretch', {
    enumerable: false,
    configurable: true,
    get() { counter.reads += 1; return '100%'; },
  });
  const sig = fontSignatureOf(style);
  assert.equal(counter.reads, 1, '夹具：fontSignatureOf 每次读一次 fontStretch');
  const baseRuns = segmentShapingRuns(style, 'Hello world');
  const baseUnsafe = isUnsafeWholeRun(style, 'Hello world');
  const readsAfterBase = counter.reads;
  assert.deepEqual(segmentShapingRuns(style, 'Hello world', sig), baseRuns);
  assert.equal(isUnsafeWholeRun(style, 'Hello world', sig), baseUnsafe);
  assert.equal(counter.reads, readsAfterBase, '预计算签名调用不得重新读取 fontStretch');

  const readsBeforeBad = counter.reads;
  assert.deepEqual(segmentShapingRuns(style, 'Hello world', {}), baseRuns, '非法 precomputedSig 必须回退到旧路径');
  assert.ok(counter.reads > readsBeforeBad, '非法 precomputedSig 回退时应重算签名');

  const unsafe = { fontSize: '14px', lineHeight: '20px', direction: 'rtl' };
  const unsafeSig = fontSignatureOf(unsafe);
  assert.equal(isUnsafeWholeRun(unsafe, 'Hello world'), true);
  assert.equal(isUnsafeWholeRun(unsafe, 'Hello world', unsafeSig), true);
  assert.deepEqual(segmentShapingRuns(unsafe, 'Hello world', unsafeSig), segmentShapingRuns(unsafe, 'Hello world'));
});
