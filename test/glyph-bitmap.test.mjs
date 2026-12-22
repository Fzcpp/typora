import test from 'node:test';
import assert from 'node:assert/strict';
import * as glyphs from '../src/text/glyphs.js';
import { createGlyphAtlas } from '../src/text/glyphs.js';

const previousDocument = globalThis.document;
let fillCalls = 0;
let transformCalls = [];
const makeCanvas = () => {
  const ctx = {
    textAlign: 'left', textBaseline: 'alphabetic', fillStyle: '#ffffff', font: '10px sans-serif',
    letterSpacing: '0px', lineWidth: 1, strokeStyle: '#000000', lineJoin: 'miter',
    fontKerning: 'auto', fontVariantNumeric: 'normal', fontFeatureSettings: 'normal',
    setTransform(a, b, c, d, e, f) { transformCalls.push([a, b, c, d, e, f]); },
    clearRect() {}, strokeText() {},
    fillText() { fillCalls += 1; },
    measureText(text) {
      const width = Array.from(String(text)).reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 16 : 8), 0);
      return {
        width,
        fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4,
        actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4,
        actualBoundingBoxLeft: 0, actualBoundingBoxRight: width
      };
    },
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4), width: w, height: h };
    }
  };
  return { width: 0, height: 0, style: {}, getContext: (kind) => (kind === '2d' ? ctx : null) };
};
globalThis.document = {
  documentElement: { appendChild() {} },
  createElement(tag) {
    if (String(tag).toLowerCase() === 'canvas') return makeCanvas();
    throw new Error('unexpected createElement: ' + tag);
  }
};

test('glyphs.js 导出面不再含任何 SDF 符号，图集只有位图单通道', () => {
  assert.deepEqual(Object.keys(glyphs).filter((name) => /sdf/i.test(name)), []);
  const atlas = createGlyphAtlas({ rasterScale: 1 });
  assert.equal('sdf' in atlas, false, '图集对象不得暴露 sdf 通道');
  assert.equal(Object.keys(atlas).filter((name) => /sdf/i.test(name)).length, 0);
  assert.equal('data' in atlas, false);
});

test('rasterScaleOf：scale>1 按向上取整 boost(1..4)，旋转/平移不放大，绝对上限 768px/em', () => {
  const atlas = createGlyphAtlas({ rasterScale: 1 });
  const scaleOf = atlas.rasterScaleOf;
  assert.equal(scaleOf('400 16px Arial', [1, 0, 0, 1, 0, 0]), 1);
  assert.equal(scaleOf('400 16px Arial', null), 1);
  assert.equal(scaleOf('400 16px Arial', []), 1);
  assert.equal(scaleOf('400 16px Arial', [1, 0, 0, 1, 20, -30]), 1);
  assert.equal(scaleOf('400 16px Arial', [1.0005, 0, 0, 1.0005, 0, 0]), 1);
  assert.equal(scaleOf('400 16px Arial', [1.5, 0, 0, 1.5, 0, 0]), 2);
  assert.equal(scaleOf('400 16px Arial', [2, 0, 0, 2, 12, -8]), 2);
  assert.equal(scaleOf('400 16px Arial', [2.3, 0, 0, 1, 0, 0]), 3);
  assert.equal(scaleOf('400 16px Arial', [4, 0, 0, 4, 0, 0]), 4);
  assert.equal(scaleOf('400 16px Arial', [8, 0, 0, 8, 0, 0]), 4);
  const rotated = [Math.cos(0.5) * 2, Math.sin(0.5) * 2, -Math.sin(0.5) * 2, Math.cos(0.5) * 2, 5, 6];
  assert.equal(scaleOf('400 16px Arial', rotated), 2);
  assert.equal(scaleOf('400 16px Arial', 1.2), 2);
  assert.equal(scaleOf('400 16px Arial', new Float32Array([3, 0, 0, 3, 0, 0])), 3);
  // 绝对上限 768 物理像素/em：fontPx × baseRAS × boost ≤ 768；baseRAS=1 时 400px 已超 768 封顶 1。
  assert.equal(scaleOf('400 400px Arial', [4, 0, 0, 4, 0, 0]), 1);
  assert.equal(scaleOf('400 200px Arial', [4, 0, 0, 4, 0, 0]), 3);
  assert.equal(scaleOf('400 100px Arial', [4, 0, 0, 4, 0, 0]), 4);
  const atlas2 = createGlyphAtlas({ rasterScale: 2 });
  assert.equal(atlas2.width, 2048, 'baseRAS 2 时画布 backing 为 page×2');
  assert.equal(atlas2.rasterScaleOf('400 16px Arial', [3, 0, 0, 3, 0, 0]), 3);
  assert.equal(atlas2.rasterScaleOf('400 200px Arial', [4, 0, 0, 4, 0, 0]), 1, 'baseRAS 计入绝对上限');
  assert.equal(atlas2.rasterScaleOf('400 100px Arial', [4, 0, 0, 4, 0, 0]), 3);
});

test('高倍率烘焙：footprint 按 boost 放大、UV 随 footW/footH，显示 rect 不变', () => {
  const atlas = createGlyphAtlas({ rasterScale: 1 });
  const font = '400 16px Arial';
  const line = { start: 0, end: 2, text: 'AB', x: 10, baseline: 20, width: 16 };
  fillCalls = 0;
  const base = atlas.lineQuads(font, '0px', line, '#000000', null, undefined, { scale: 1 });
  const callsScale1 = fillCalls;
  const boosted = atlas.lineQuads(font, '0px', line, '#000000', null, undefined, { scale: 2 });
  assert.ok(fillCalls > callsScale1, '新倍率必须重新光栅化 cell（缓存键含倍率）');
  assert.equal(boosted.quads.length, base.quads.length);
  for (let i = 0; i < base.quads.length; i += 1) {
    assert.deepEqual(boosted.quads[i].rect, base.quads[i].rect, 'display rect 不因烘焙倍率放大');
    assert.ok(Math.abs(boosted.quads[i].uv[2] - base.quads[i].uv[2] * 2) < 1e-9, 'UV 宽按 boost 放大');
    assert.ok(Math.abs(boosted.quads[i].uv[3] - base.quads[i].uv[3] * 2) < 1e-9, 'UV 高按 boost 放大');
  }
  assert.deepEqual(base.quads[0].color, [1, 1, 1, 1], '贴块按白色 tint，颜色已烘进图集');
  const usageBeforeReset = atlas.usage;
  assert.ok(usageBeforeReset.usedHeight > 0);
  atlas.reset();
  assert.equal(atlas.usage.penX, 0);
  assert.equal(atlas.size, 0);
});

test('prepare 与 cell 缓存按光栅倍率隔离；fill 变化重新烘焙颜色', () => {
  const atlas = createGlyphAtlas({ rasterScale: 1 });
  const font = '400 16px Arial';
  fillCalls = 0;
  atlas.prepare(font, '0px', 'A', '#000000', null, undefined, { scale: 1 });
  const calls1 = fillCalls;
  atlas.prepare(font, '0px', 'A', '#000000', null, undefined, { scale: 1 });
  assert.equal(fillCalls, calls1, '同倍率重复 prepare 必须命中');
  atlas.prepare(font, '0px', 'A', '#000000', null, undefined, { scale: 3 });
  assert.equal(fillCalls, calls1 * 2, '倍率变化必须重烘焙（同一字 4 桶再烘一遍）');
  const sizeAfter = atlas.size;
  atlas.prepare(font, '0px', 'A', '#ff0000', null, undefined, { scale: 1 });
  assert.ok(atlas.size > sizeAfter, '填充色变化必须另烘 cell');
  const line = { start: 0, end: 1, text: 'A', x: 0, baseline: 16, width: 8 };
  const red = atlas.lineQuads(font, '0px', line, '#ff0000', null, undefined, { scale: 1 });
  const black = atlas.lineQuads(font, '0px', line, '#000000', null, undefined, { scale: 1 });
  assert.notDeepEqual(red.quads[0].uv, black.quads[0].uv, '不同填充色使用不同 cell');
});

test('高倍率绘制变换放大 boost 后恢复 base transform', () => {
  const atlas = createGlyphAtlas({ rasterScale: 1 });
  transformCalls = [];
  atlas.prepare('400 16px Arial', '0px', 'A', '#000000', null, undefined, { scale: 2 });
  assert.ok(transformCalls.some((t) => t[0] === 2 && t[3] === 2), 'boost=2 使用放大后的 setTransform');
  assert.ok(transformCalls.some((t) => t[0] === 1 && t[3] === 1), '每字绘制后恢复 base transform');
});

test.after(() => {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
});
