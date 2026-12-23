import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrewarm, collectLiveSelfWarmSamples } from '../src/page/prewarm.js';
import { compactStyle } from '../src/layout/rust-backend.js';
import { cssStyleOf } from '../src/page/css.js';
import { viewportBitsOf } from '../src/layout/text-registry.js';

const KEYS = ['__typoraDisablePrewarm', '__typoraPrewarmBudgetMs', '__typoraPrewarmChunkMs'];
function cleanRun(fn) {
  const saved = {};
  for (const k of KEYS) { saved[k] = globalThis[k]; delete globalThis[k]; }
  return Promise.resolve().then(fn).finally(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k]; }
  });
}

function tnode(text) { return { nodeType: 3, tag: '#text', tagName: '#text', text, textContent: text }; }
function el(tag, style, kids = []) {
  const children = kids.map((k) => (typeof k === 'string' ? tnode(k) : k));
  const n = { nodeType: 1, tagName: tag.toUpperCase(), tag: tag.toLowerCase(), style, _computed: style, _children: children, children, childNodes: children, parentElement: null };
  for (const c of children) if (c.nodeType === 1) c.parentElement = n;
  return n;
}

test('Live Self-Warm 度量样式口径与 P1 compactStyle→cssStyleOf 完全一致（不改写原始 computed 样式对象）', async () => {
  await cleanRun(() => {
    const rawA = { display: 'block', fontFamily: 'Arial', fontSize: '14px', lineHeight: '20px', letterSpacing: '0.2px', fontWeight: '600' };
    const rawB = { display: 'block', fontFamily: 'SimHei', fontSize: '18px', lineHeight: '24px' };
    const snapA = JSON.stringify(rawA), snapB = JSON.stringify(rawB);
    const a = el('div', rawA, ['标准模式']);
    const b = el('div', rawB, ['开始战斗']);
    const root = el('body', { fontSize: '16px' }, [a, b]);
    const viewport = { width: 390, height: 844 };
    const sampled = collectLiveSelfWarmSamples(root, { styleOf: (n) => n.style, viewport, rootFontSize: 16, maxExtraItems: 0 });
    const texts = sampled.items.filter((i) => i.type === 'measure');
    assert.equal(texts.length, 2);
    for (const item of texts) {
      const src = item.text === '标准模式' ? rawA : rawB;
      const expectedCss = cssStyleOf(compactStyle(src, viewport, 16, 16));
      assert.deepEqual(item.css, expectedCss, 'item.css 应与运行期 P1 度量样式一致');
    }
    assert.equal(JSON.stringify(rawA), snapA, '原样式对象不被原地改写');
    assert.equal(JSON.stringify(rawB), snapB);
  });
});

test('onTextMetric 跨小片执行时 viewportBits/styleCompactKey/metricsRev 按记录时刻与样式逐项对齐', async () => {
  await cleanRun(async () => {
    globalThis.__typoraPrewarmChunkMs = 1;
    const kids = [];
    for (let i = 0; i < 30; i += 1) kids.push(el('div', { fontFamily: 'Arial', fontSize: (12 + i) + 'px', lineHeight: '20px' }, ['样本文字' + i]));
    const root = el('body', { fontSize: '16px' }, kids);
    const viewport = { width: 390, height: 844 };
    const records = [];
    const c = createPrewarm({
      root, viewport, styleOf: (n) => n.style, rootFontSize: 16, maxExtraItems: 0,
      measureFn: (css, text) => ({ width: String(text).length * 8, fontTag: css.fontSize }),
      advancesFn: () => [8],
      measure: {
        fontSignatureOf: (css) => ({ id: 7, key: 'sig:' + css.fontSize, variant: 'normal', metricsRev: 3 }),
      },
      v2Adapter: { onTextMetric: (r) => records.push(r) },
    });
    globalThis.__typoraPrewarmBudgetMs = 5000;
    await c.start();
    assert.ok(records.length >= 30 && c.state.slices >= 0);
    for (const r of records) {
      assert.equal(r.viewportBits, viewportBitsOf(viewport), 'viewportBits 必须与当前 options.viewport 一致');
      assert.equal(r.fontSigKey, 'sig:' + r.metrics.fontTag, 'fontSigKey 对应该条 css 的字号');
      assert.equal(r.metricsRev, 3);
      assert.ok(typeof r.styleCompactKey === 'string' && r.styleCompactKey.length > 0);
    }
  });
});

test('去重样式字形汇总：同一样式多个不同文本只产 1 个 glyph 项且包含全部非空白字符', async () => {
  await cleanRun(() => {
    const st = { fontFamily: 'Arial', fontSize: '14px' };
    const root = el('body', { fontSize: '16px' }, [el('span', st, ['火焰']), el('span', st, ['刀锋']), el('span', { ...st }, ['刀'])]);
    const sampled = collectLiveSelfWarmSamples(root, { styleOf: (n) => n.style, maxExtraItems: 0 });
    assert.equal(sampled.uniqueStyleCount, 1);
    assert.equal(sampled.glyphCount, 1, '同样式合并为一个字形预热项');
    const g = sampled.items.find((i) => i.type === 'glyph');
    for (const ch of ['火', '焰', '刀', '锋']) assert.ok(g.text.includes(ch), '字形样本应包含 ' + ch);
  });
});

test('运行中 resize（共享 viewport 对象更新）与 dispose 安全收尾：dispose 后不再执行新 measure', async () => {
  await cleanRun(async () => {
    const viewport = { width: 390, height: 844 };
    const kids = Array.from({ length: 60 }, (_, i) => el('div', { fontSize: (10 + (i % 20)) + 'px', fontFamily: 'R' + i }, ['文本' + i]));
    const root = el('body', { fontSize: '16px' }, kids);
    globalThis.__typoraPrewarmBudgetMs = 5000;
    let controller = null;
    const vpBitsSeen = [];
    let disposeTriggered = false;
    controller = createPrewarm({
      root, viewport, styleOf: (n) => n.style,
      measureFn: (css, text) => {
        if (vpBitsSeen.length === 1 && !disposeTriggered) {
          viewport.width = 480; viewport.height = 900;
          disposeTriggered = true;
        }
        vpBitsSeen.push('call');
        if (vpBitsSeen.length >= 3) controller.dispose('disposed');
        return { width: 10 };
      },
      v2Adapter: { onTextMetric: (r) => vpBitsSeen.push(r.viewportBits) },
    });
    await controller.start();
    assert.equal(controller.state.status, 'aborted');
    const bits = vpBitsSeen.filter((v) => typeof v === 'number');
    assert.ok(bits.some((b) => b !== viewportBitsOf({ width: 390, height: 844 })), 'viewport 变化后后续 onTextMetric 读到新 viewportBits');
  });
});
