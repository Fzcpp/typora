import test from 'node:test';
import assert from 'node:assert/strict';
import { glyphSdfConfig, glyphSdfEligible, glyphSdfTextEligible, glyphSdfScaleOf } from '../src/text/glyphs.js';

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
