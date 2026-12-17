// 墨重背景口径（PAT-34 裁决 a）：行带背景由外扩环带估计，两边同函数同定义。
// 纯函数、无浏览器依赖，供 tools/render-golden.mjs 与单测共用。
//
// 旧口径（带内众数）在渐变抖动下会被打散、误把文字色当背景
// （#169 小行带 17x38：want 虚高到 62837）。环带宽度 =
// max(2, min(8, round(min(rw,rh)/4)))；环带像素 < 8 时回退带内众数。
export function inkBackgroundOf(png, rect) {
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return [0, 0, 0];
  const ring = Math.max(2, Math.min(8, Math.round(Math.min(rw, rh) / 4)));
  const ox0 = Math.max(0, x0 - ring);
  const oy0 = Math.max(0, y0 - ring);
  const ox1 = Math.min(png.width, x1 + ring);
  const oy1 = Math.min(png.height, y1 + ring);
  const tally = new Map();
  const add = (x, y) => {
    const at = (y * png.width + x) * 4;
    const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
    tally.set(key, (tally.get(key) || 0) + 1);
  };
  let ringPixels = 0;
  for (let y = oy0; y < oy1; y += 1) {
    for (let x = ox0; x < ox1; x += 1) {
      if (x >= x0 && x < x1 && y >= y0 && y < y1) continue;
      add(x, y);
      ringPixels += 1;
    }
  }
  if (ringPixels < 8) {
    tally.clear();
    for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) add(x, y);
  }
  let bgKey = 0;
  let bgCount = -1;
  for (const [key, count] of tally) if (count > bgCount) { bgCount = count; bgKey = key; }
  return [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
}

export function inkMassOf(png, rect) {
  const [rx, ry, rw, rh] = rect.map((value) => Math.round(value));
  const x0 = Math.max(0, rx);
  const y0 = Math.max(0, ry);
  const x1 = Math.min(png.width, rx + rw);
  const y1 = Math.min(png.height, ry + rh);
  if (x1 <= x0 || y1 <= y0) return 0;
  const bg = inkBackgroundOf(png, rect);
  let mass = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const at = (y * png.width + x) * 4;
      const delta = (Math.abs(png.data[at] - bg[0]) + Math.abs(png.data[at + 1] - bg[1]) + Math.abs(png.data[at + 2] - bg[2])) / 3;
      if (delta > 8) mass += delta;
    }
  }
  return mass;
}
