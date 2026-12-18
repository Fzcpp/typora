import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeTextDom } from './helpers/fake-text-dom.mjs';
import { createMeasureProfiler } from '../src/text/measure-profiler.js';
import {
  getMeasureSurface,
  resetMeasureSurface,
  applyFontSignature,
  measureWidth,
  measureMetrics,
  measurePrefixWidths,
  currentState,
  reset,
} from '../src/text/measure-surface.js';

let dom = createFakeTextDom();
after(() => {
  resetMeasureSurface();
  dom.restore();
  try { delete globalThis.__typoraMeasureProfiler; } catch { /* ignore */ }
});

test('MeasureSurface：单例共享、applyFontSignature 只切换变化项、数值 API 不保留 TextMetrics', () => {
  resetMeasureSurface();
  const surface = getMeasureSurface();
  assert.equal(getMeasureSurface(), surface);
  assert.equal(surface.canvas.width, 1);
  assert.equal(surface.canvas.height, 1);
  assert.ok(dom.document.documentElement.children.includes(surface.canvas));

  const profiler = createMeasureProfiler();
  const variantNormal = { numeric: '', features: '', kerning: '', key: '' };
  const variantTab = { numeric: 'tabular-nums', features: '', kerning: 'auto', key: 'tabular-nums' };
  const sigA = { id: 11, key: 'A', fontString: '400 10px TestFont', letterSpacingCss: '0px', variant: variantNormal };
  const sigA2 = { id: 11, key: 'A', fontString: '400 10px TestFont', letterSpacingCss: '0px', variant: variantNormal };
  const sigB = { id: 12, key: 'B', fontString: '400 10px TestFont', letterSpacingCss: '1px', variant: variantNormal };
  const sigC = { id: 13, key: 'C', fontString: '700 12px TestFont', letterSpacingCss: '0px', variant: variantTab };

  applyFontSignature(sigA, profiler);
  assert.equal(profiler.snapshot().ctx.fontSwitches, 1);
  assert.equal(currentState().font, '400 10px TestFont');
  assert.equal(surface.currentState().the, undefined);
  surface.applyFontSignature(sigA2, profiler);
  assert.equal(profiler.snapshot().ctx.fontSwitches, 1, '同 font/variant 不重复切换');
  surface.applyFontSignature(sigB, profiler);
  assert.equal(profiler.snapshot().ctx.fontSwitches, 1, '只改 letterSpacing 不算 font switch');
  assert.equal(surface.currentState().letterSpacing, '1px');
  assert.equal(surface.ctx.letterSpacing, '1px');
  surface.applyFontSignature(sigC, profiler);
  assert.equal(profiler.snapshot().ctx.fontSwitches, 2);
  assert.equal(surface.ctx.font, '700 12px TestFont');
  assert.equal(surface.ctx.fontVariantNumeric, 'tabular-nums');
  assert.equal(surface.currentState().fontSigId, 13);

  surface.applyFontSignature(sigA, profiler);
  const width = measureWidth('abcd', profiler);
  assert.equal(typeof width, 'number');
  assert.equal(width, 40);
  const metrics = measureMetrics('abcd', profiler);
  assert.equal(metrics.width, 40);
  assert.ok(metrics.ascent > 0 && metrics.descent >= 0);
  for (const value of Object.values(metrics)) assert.equal(typeof value, 'number');
  assert.deepEqual(JSON.parse(JSON.stringify(metrics)), metrics, 'metrics 必须纯数值可序列化');
  assert.equal(Object.prototype.hasOwnProperty.call(metrics, 'actualBoundingBoxAscent'), true);
  assert.equal(metrics.constructor, Object);
  const widths = measurePrefixWidths('abc', ['a', 'b', 'c'], profiler);
  assert.deepEqual(widths, [0, 10, 20, 30]);
  assert.equal(profiler.snapshot().ctx.measureTextCalls, 5);
  assert.ok(profiler.snapshot().ctx.measureTextMs >= 0);
  const state = currentState();
  for (const value of Object.values(state)) {
    assert.ok(value === null || typeof value === 'string' || typeof value === 'number');
  }

  reset();
  const next = getMeasureSurface();
  assert.notEqual(next, surface, 'reset 后重建单例');
  resetMeasureSurface();
});
