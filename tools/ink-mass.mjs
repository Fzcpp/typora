// 墨重背景口径（PAT-34 裁决 a + #179 tabs 订正）：行带背景由外扩环带估计，两边同函数同定义。
// 纯函数、无浏览器依赖，供 tools/render-golden.mjs 与单测共用。
//
// 口径分层：
// 1) 环带背景取环带最大连通域的众数色（4-邻域连通域；环带经带外扩散后被文字/边框
//    切成多片时，最大片即真实底色，碎片的同色像素不再与底色跨片合并误判）。
//    纯色环带退化为单域众数，与旧带内众数一致；抖动渐变仍由最大域估计（#169）。
// 2) 行带须用同一坐标系：render 配对须用黄金（原版）行带，两边同 rect 同 bg 函数；
//    适配运行时行带偏移（tabs dx −11∼−24px）属布局位移，另由 rects/位移门判，
//    不由墨重错位带放大。纯函数不感知表源，行带配对在 render-golden 侧对齐。
// 环带宽度 = max(2, min(8, round(min(rw,rh)/4)))；环带像素 < 8 时回退带内众数。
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
  const W = png.width;
  const inRing = (x, y) => x >= ox0 && x < ox1 && y >= oy0 && y < oy1 && !(x >= x0 && x < x1 && y >= y0 && y < y1);
  let ringPixels = 0;
  for (let y = oy0; y < oy1; y += 1) for (let x = ox0; x < ox1; x += 1) if (inRing(x, y)) ringPixels += 1;
  if (ringPixels < 8) {
    const tally = new Map();
    for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) {
      const at = (y * W + x) * 4;
      const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
      tally.set(key, (tally.get(key) || 0) + 1);
    }
    let bgKey = 0, bgCount = -1;
    for (const [key, count] of tally) if (count > bgCount) { bgCount = count; bgKey = key; }
    return [(bgKey >> 16) & 255, (bgKey >> 8) & 255, bgKey & 255];
  }
  // 环带最大 4-连通域：按域在域内取众数色，域间不合并计数。
  const seen = new Uint8Array(W * png.height);
  const stack = [];
  let bestKey = 0, bestDom = -1, bestSize = -1;
  for (let sy = oy0; sy < oy1; sy += 1) for (let sx = ox0; sx < ox1; sx += 1) {
    const sIdx = sy * W + sx;
    if (!inRing(sx, sy) || seen[sIdx]) continue;
    const tally = new Map();
    let size = 0;
    stack.length = 0; stack.push(sIdx); seen[sIdx] = 1;
    while (stack.length) {
      const cur = stack.pop();
      const cx = cur % W, cy = Math.floor(cur / W);
      size += 1;
      const at = cur * 4;
      const key = (png.data[at] << 16) | (png.data[at + 1] << 8) | png.data[at + 2];
      tally.set(key, (tally.get(key) || 0) + 1);
      for (const [nx, ny] of [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]]) {
        if (!inRing(nx, ny)) continue;
        const ni = ny * W + nx;
        if (!seen[ni]) { seen[ni] = 1; stack.push(ni); }
      }
    }
    let domKey = 0, domCount = -1;
    for (const [key, count] of tally) if (count > domCount) { domCount = count; domKey = key; }
    // 同尺寸取域内众数多者（纯色单域时即其色）；避免扫描序偶然性。
    if (size > bestSize || (size === bestSize && domCount > bestDom)) { bestSize = size; bestDom = domCount; bestKey = domKey; }
  }
  return [(bestKey >> 16) & 255, (bestKey >> 8) & 255, bestKey & 255];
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
