/**
 * 从编译产物里取文档背景色。
 * T0 空壳只需要这一条；T1 起由级联与绘制接管，这里保留为兜底。
 */

export function parseColorAlpha(input) {
  const text = String(input || "").trim().toLowerCase();
  if (!text) return [0, 0, 0, 0];
  // `transparent` 是不透明黑的**反面**：解析不到就会落到函数末尾的 [0,0,0,1]，
  // 于是每个透明背景的盒子都被刷成一块黑（整页黑条就是这么来的）。
  if (text === "transparent") return [0, 0, 0, 0];
  const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/.exec(text);
  if (srgb) {
    const alpha = srgb[4] === undefined ? 1 : Math.max(0, Math.min(1, Number(srgb[4])));
    return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3]), alpha];
  }
  const rgb = parseColor(text);
  const match = /^rgba\(([^)]+)\)$/.exec(text);
  if (match) {
    const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    const alpha = Number.isFinite(parts[3]) ? Math.max(0, Math.min(1, parts[3])) : 1;
    return [rgb[0], rgb[1], rgb[2], alpha];
  }
  return [rgb[0], rgb[1], rgb[2], 1];
}

export function parseColor(input) {
  const text = String(input || "").trim().toLowerCase();
  if (!text) return [0, 0, 0];
  const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*[\d.]+)?\)$/.exec(text);
  if (srgb) return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3])];
  if (text[0] === "#") {
    const hex = text.slice(1);
    if (hex.length === 3) {
      return [0, 1, 2].map((i) => Number.parseInt(hex[i] + hex[i], 16) / 255);
    }
    if (hex.length === 6 || hex.length === 8) {
      return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255);
    }
  }
  const match = /^rgba?\(([^)]+)\)$/.exec(text);
  if (match) {
    const parts = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every(Number.isFinite)) {
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
    }
  }
  return [0, 0, 0];
}

export function bodyBackground(doc) {
  let raw = "#000000";
  for (const rule of (doc && doc.rules) || []) {
    if (!rule || !/^(html|body)$/.test(String(rule.selector || "").trim())) continue;
    const style = rule.style || {};
    if (style.background && typeof style.background.color === "string") raw = style.background.color;
    else if (typeof style.backgroundColor === "string") raw = style.backgroundColor;
  }
  const rootStyle = doc && doc.root && doc.root.style;
  if (rootStyle) {
    if (rootStyle.background && typeof rootStyle.background.color === "string") raw = rootStyle.background.color;
    else if (typeof rootStyle.backgroundColor === "string") raw = rootStyle.backgroundColor;
  }
  return raw;
}
