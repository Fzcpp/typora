import test from 'node:test';
import assert from 'node:assert/strict';
import { inkBackgroundOf, inkMassOf } from '../tools/ink-mass.mjs';

function makePng(width, height, fill) {
  const data = new Uint8Array(width * height * 4);
  const set = (x, y, r, g, b) => { const i = (y * width + x) * 4; data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255; };
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) { const c = fill(x, y); set(x, y, c[0], c[1], c[2]); }
  return { width, height, data };
}

// #169 形态：暗渐变底 + 橙色「0」字形（17x38 行带）。参考图侧渐变带每像素抖动 ±1，
// 带内众数被打散后误把文字橙当背景（want 虚高）；渲染图侧无抖动、背景成片。
// 新口径（环带背景）下 want 不应再虚高，且两边比值应在 1 附近。
test('inkMass：抖动渐变背景下环带取背景、比值归一', () => {
  const W = 60, H = 60;
  const rect = [20, 20, 17, 38];
  const isGlyph = (x, y) => x >= 26 && x < 30 && y >= 28 && y < 50;
  const expected = makePng(W, H, (x, y) => {
    if (isGlyph(x, y)) return [255, 140, 66];
    const jitter = ((x * 31 + y * 17) % 3) - 1;
    const v = 28 + Math.round((y / H) * 10) + jitter;
    return [v, v + 4, v + 9];
  });
  const actual = makePng(W, H, (x, y) => {
    if (isGlyph(x, y)) return [255, 140, 66];
    const v = 28 + Math.round((y / H) * 10);
    return [v, v + 4, v + 9];
  });
  const bgE = inkBackgroundOf(expected, rect);
  assert.ok(Math.abs(bgE[0] - 31) <= 2 && Math.abs(bgE[1] - 35) <= 2, '参考图背景应取环带暗底而非文字橙，实得 ' + bgE.join(','));
  const want = inkMassOf(expected, rect);
  const have = inkMassOf(actual, rect);
  assert.ok(want > 0 && have > 0, '墨量非零');
  const ratio = have / want;
  assert.ok(Math.abs(ratio - 1) < 0.15, '同背景同字形比值应近 1，实得 ' + ratio.toFixed(3));
});

test('inkMass：纯色背景向后兼容（环带=带内众数）', () => {
  const png = makePng(40, 40, (x, y) => (x >= 18 && x < 22 && y >= 15 && y < 25) ? [240, 240, 240] : [30, 34, 39]);
  assert.deepEqual(inkBackgroundOf(png, [10, 10, 20, 20]), [30, 34, 39]);
  assert.ok(inkMassOf(png, [10, 10, 20, 20]) > 0);
});

test('inkMass：贴边小带回退带内众数且不抛错', () => {
  const png = makePng(8, 8, () => [12, 20, 28]);
  assert.deepEqual(inkBackgroundOf(png, [0, 0, 8, 8]), [12, 20, 28]);
  assert.equal(inkMassOf(png, [0, 0, 8, 8]), 0);
});

// #179 tabs 订正：环带被邻带切成两片时，最大连通域众数仍须为底色；
// 碎片域内的异色边框像素不得跨片与底色合并计数误判背景。
test('inkMass：环带被切分时取最大连通域背景（tabs 形态）', () => {
  const W = 80, H = 40;
  const rect = [30, 14, 20, 12];
  // 环带 ring=3：左右各有一竖条把环带切开，右片小且混入边框色，左片为底色大片。
  const png = makePng(W, H, (x, y) => {
    if (x >= 36 && x < 38 && y >= 16 && y < 24) return [200, 200, 200];
    return [22, 27, 34];
  });
  assert.deepEqual(inkBackgroundOf(png, rect), [22, 27, 34]);
});
