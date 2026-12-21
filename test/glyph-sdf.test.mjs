import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphAtlas, glyphSdfConfig, glyphSdfEligible, glyphSdfTextEligible, glyphSdfScaleOf } from '../src/text/glyphs.js';

const withSdf = (value, fn) => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, '__typoraGlyphSDF');
  const prev = globalThis.__typoraGlyphSDF;
  if (value === undefined) delete globalThis.__typoraGlyphSDF;
  else globalThis.__typoraGlyphSDF = value;
  try {
    fn();
  } finally {
    if (had) globalThis.__typoraGlyphSDF = prev;
    else delete globalThis.__typoraGlyphSDF;
  }
};

test('glyphSdfConfig：未设置=混合自动，true/false 强制，对象可覆盖', () => {
  withSdf(undefined, () => assert.deepEqual(glyphSdfConfig(), { mode: 'hybrid' }));
  for (const raw of [true, 1, '1', 'true', 'on', 'all']) {
    withSdf(raw, () => assert.equal(glyphSdfConfig().mode, 'all', String(raw)));
  }
  for (const raw of [false, 0, null, '0', 'false', 'off']) {
    withSdf(raw, () => assert.equal(glyphSdfConfig(), null, String(raw)));
  }
  for (const raw of ['hybrid', 'auto']) {
    withSdf(raw, () => assert.equal(glyphSdfConfig().mode, 'hybrid', raw));
  }
  withSdf({ mode: 'off' }, () => assert.equal(glyphSdfConfig(), null));
  withSdf({ enabled: false }, () => assert.equal(glyphSdfConfig(), null));
  withSdf({ enabled: true }, () => assert.equal(glyphSdfConfig().mode, 'all'));
  withSdf({ mode: 'all', threshold: 0.4 }, () => {
    const cfg = glyphSdfConfig();
    assert.equal(cfg.mode, 'all');
    assert.equal(cfg.threshold, 0.4);
  });
  withSdf({ threshold: 0.3 }, () => {
    const cfg = glyphSdfConfig();
    assert.equal(cfg.mode, 'hybrid');
    assert.equal(cfg.threshold, 0.3);
  });
  withSdf({ mode: 'hybrid', enabled: true }, () => assert.equal(glyphSdfConfig().mode, 'hybrid'));
});

test('glyphSdfScaleOf：scale/rotate/平移的最大轴向缩放', () => {
  assert.equal(glyphSdfScaleOf([1, 0, 0, 1, 0, 0]), 1);
  assert.equal(glyphSdfScaleOf([4, 0, 0, 4, 12, -8]), 4);
  assert.equal(glyphSdfScaleOf([2, 0, 0, 3, 0, 0]), 3);
  assert.ok(Math.abs(glyphSdfScaleOf([Math.cos(0.5) * 2, Math.sin(0.5) * 2, -Math.sin(0.5) * 2, Math.cos(0.5) * 2, 5, 6]) - 2) < 1e-9);
  assert.equal(glyphSdfScaleOf(new Float32Array([2, 0, 0, 2, 0, 0])), 2);
  assert.equal(glyphSdfScaleOf(null), 1);
  assert.equal(glyphSdfScaleOf([]), 1);
});

test('glyphSdfEligible：默认混合按字号 >= 24px 或缩放 > 1 选 SDF', () => {
  withSdf(undefined, () => {
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, {}), false);
    assert.equal(glyphSdfEligible({ fontSize: '23.99px' }, null, null, {}), false);
    assert.equal(glyphSdfEligible({ fontSize: '24px' }, null, null, {}), true);
    assert.equal(glyphSdfEligible({ fontSize: 24 }, null, null, {}), true);
    assert.equal(glyphSdfEligible({ fontSize: '48px' }, null, null, {}), true);
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, { matrix: [1.5, 0, 0, 1.5, 0, 0] }), true);
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, { matrix: [1, 0, 0, 1, 0, 0] }), false);
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, { matrix: [0.866, 0.5, -0.5, 0.866, 0, 0] }), false);
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, { matrix: [1.732, 1, -1, 1.732, 0, 0] }), true);
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, { scale: 1.2 }), true);
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, { scale: 1 }), false);
    assert.equal(glyphSdfEligible({ fontSize: '16px' }, null, null, { fontPx: 30 }), true);
  });
});

test('glyphSdfEligible：描边/阴影/background-clip:text 保持位图', () => {
  withSdf(undefined, () => {
    assert.equal(glyphSdfEligible({ fontSize: '48px' }, null, null, {}), true);
    assert.equal(glyphSdfEligible({ fontSize: '48px' }, { width: 2, color: '#000' }, null, {}), false);
    assert.equal(glyphSdfEligible({ fontSize: '48px' }, null, { fill: '#000', x: 1, y: 1, blur: 0 }, {}), false);
    assert.equal(glyphSdfEligible({ fontSize: '48px', backgroundClip: 'text' }, null, null, {}), false);
    assert.equal(glyphSdfEligible({ fontSize: '48px', WebkitBackgroundClip: 'text' }, null, null, {}), true);
  });
});

test('glyphSdfEligible：强制关闭/强制全量覆盖混合判定', () => {
  withSdf(false, () => {
    assert.equal(glyphSdfEligible({ fontSize: '48px' }, null, null, { matrix: [4, 0, 0, 4, 0, 0] }), false);
  });
  withSdf(true, () => {
    assert.equal(glyphSdfEligible({ fontSize: '12px' }, null, null, {}), true);
    assert.equal(glyphSdfEligible({ fontSize: '12px' }, { width: 1, color: '#000' }, null, {}), false);
    assert.equal(glyphSdfEligible({ fontSize: '12px' }, null, { fill: '#000', x: 0, y: 1, blur: 0 }, {}), false);
    assert.equal(glyphSdfEligible({ fontSize: '12px', backgroundClip: 'text' }, null, null, {}), false);
  });
  withSdf({ mode: 'off' }, () => {
    assert.equal(glyphSdfEligible({ fontSize: '48px' }, null, null, {}), false);
  });
  withSdf({ mode: 'all' }, () => {
    assert.equal(glyphSdfEligible({ fontSize: '12px' }, null, null, {}), true);
  });
  withSdf({ mode: 'hybrid', fontMinPx: 12 }, () => {
    assert.equal(glyphSdfEligible({ fontSize: '12px' }, null, null, {}), true);
    assert.equal(glyphSdfEligible({ fontSize: '11px' }, null, null, {}), false);
  });
});

test('glyphSdfTextEligible：含 emoji 的整行回退位图', () => {
  assert.equal(glyphSdfTextEligible('hello 你好'), true);
  assert.equal(glyphSdfTextEligible(''), true);
  assert.equal(glyphSdfTextEligible('🔒 未解锁'), false);
  assert.equal(glyphSdfTextEligible('☀️ 晴'), false);
  assert.equal(glyphSdfTextEligible('a\uFE0F'), false);
  assert.equal(glyphSdfTextEligible('a\u200Db'), false);
  assert.equal(glyphSdfTextEligible('1\u20E3'), false);
});

test('P99-Render B：SDF bucket 2/3 复用 bucket 0/1 时跳过一半光栅，图集元数据/贴块一致且开关可回退', () => {
  const previousDocument = globalThis.document;
  let fillCalls = 0;
  const makeCanvas = () => {
    const ctx = {
      textAlign: 'left', textBaseline: 'alphabetic', fillStyle: '#ffffff', font: '10px sans-serif',
      letterSpacing: '0px', lineWidth: 1, strokeStyle: '#000000', lineJoin: 'miter',
      fontKerning: 'auto', fontVariantNumeric: 'normal', fontFeatureSettings: 'normal',
      setTransform() {}, clearRect() {}, strokeText() {},
      fillText() { fillCalls += 1; },
      measureText(text) {
        const width = Array.from(String(text)).reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 16 : 8), 0);
        return {
          width,
          fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4,
          actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4,
          actualBoundingBoxLeft: 0, actualBoundingBoxRight: width,
        };
      },
      getImageData(x, y, w, h) {
        return { data: new Uint8ClampedArray(Math.max(1, w) * Math.max(1, h) * 4), width: w, height: h };
      },
    };
    return { width: 0, height: 0, style: {}, getContext: (kind) => (kind === '2d' ? ctx : null) };
  };
  globalThis.document = {
    documentElement: { appendChild() {} },
    createElement(tag) {
      if (String(tag).toLowerCase() === 'canvas') return makeCanvas();
      throw new Error('unexpected createElement: ' + tag);
    },
  };
  const run = (disabled) => {
    fillCalls = 0;
    if (disabled) globalThis.__typoraDisableSdfBucketReuse = true;
    else delete globalThis.__typoraDisableSdfBucketReuse;
    let result = null;
    withSdf(true, () => {
      const atlas = createGlyphAtlas({ rasterScale: 2 });
      const font = '400 30px Arial';
      atlas.prepare(font, '0px', 'A', '#ffffff', null, undefined, { sdf: true });
      const line = { start: 0, end: 1, text: 'A', x: 10, baseline: 28, width: 24 };
      const runInfo = atlas.lineQuads(font, '0px', line, '#ff8800', null, undefined, { sdf: true });
      result = {
        fillCalls,
        size: atlas.sdf.size,
        usage: JSON.stringify(atlas.sdf.usage),
        version: atlas.version,
        sdfVersion: atlas.sdf.version,
        quads: JSON.stringify(runInfo.quads),
      };
    });
    if (disabled) delete globalThis.__typoraDisableSdfBucketReuse;
    return result;
  };
  try {
    const off = run(true);
    const on = run(false);
    assert.ok(off.fillCalls >= 4, '关闭复用：4 个 bucket 各自光栅');
    assert.equal(on.fillCalls * 2, off.fillCalls, '开启复用：bucket 2/3 跳过光栅，fillText 调用减半');
    assert.equal(on.size, off.size, 'SDF cell 数/元数据一致');
    assert.equal(on.usage, off.usage, 'SDF 图集 usage 逐字段一致');
    assert.equal(on.version, off.version, '图集版本一致');
    assert.equal(on.sdfVersion, off.sdfVersion, 'SDF 图集版本一致');
    assert.equal(on.quads, off.quads, 'lineQuads 贴块逐字段一致');
  } finally {
    delete globalThis.__typoraDisableSdfBucketReuse;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});
