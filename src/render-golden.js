/**
 * 黄金盒树 → gl2 像素。
 * 不跑布局：坐标直接来自 golden/<case>.json。
 */
import { createRectRenderer, objectBox } from "./gl/renderer.js";
import { parseColor, parseColorAlpha } from "./background.js";
import { createGlyphAtlas, fontOf, letterSpacingOf, applyTextTransform } from "./text/glyphs.js";

const response = await fetch(new URL("./golden.json", document.baseURI));
if (!response.ok) throw new Error("[typora] 读取 golden.json 失败: HTTP " + response.status);
const golden = await response.json();
const viewport = golden.viewport || { width: 800, height: 600 };

const canvas = document.createElement("canvas");
canvas.width = viewport.width;
canvas.height = viewport.height;
canvas.style.width = viewport.width + "px";
canvas.style.height = viewport.height + "px";
canvas.style.display = "block";
document.body.appendChild(canvas);

const gl = canvas.getContext("webgl2", {
  alpha: false,
  // 旋转/变换过的内容要靠 MSAA 才有边缘覆盖（canvas-in-frame 整块 rotate(-4deg)，
  // 关掉抗锯齿就是硬台阶）。形状的圆角另有 SDF 覆盖率，两者不冲突。
  antialias: true,
  depth: false,
  stencil: true,
  preserveDrawingBuffer: true
});
if (!gl) throw new Error("[typora] WebGL2 不可用");

const renderer = createRectRenderer(gl, viewport.width, viewport.height);

// 图片 / canvas：先把 data URL 解码成纹理，再按节点路径索引。
const bitmaps = new Map();
for (const node of golden.nodes) {
  if (!node.bitmap) continue;
  const image = new Image();
  image.src = node.bitmap;
  try { await image.decode(); } catch { /* 解码失败就跳过，diff 会暴露 */ }
  if (!image.naturalWidth) continue;
  const natural = node.natural && node.natural[0] ? node.natural : [image.naturalWidth, image.naturalHeight];
  bitmaps.set(node.path, {
    texture: renderer.createTexture(image),
    natural
  });
}
// 文字：先按所有行把字形光栅化进图集、一次上传，再逐行算贴块。
// 贴块坐标是页面坐标，画的时候叠在节点的 world matrix 里，所以变换/裁剪/opacity 都自动生效。
const atlas = createGlyphAtlas();
const textQuads = new Map();
const textPlan = [];

/**
 * 行计划：text-transform 后的行文本，加上两种截断——
 * line-clamp 只留前 N 行，nowrap + text-overflow:ellipsis 在行尾补省略号。
 * 断行本身仍由黄金（Chrome）给，T3 之后改由布局内核算。
 */
const planLines = (node, style, font, spacing, lines) => {
  const box = node.contentLayout || node.layout || node.rect || [0, 0, 0, 0];
  const limit = box[2];
  const clampRaw = Number.parseInt(String(style.webkitLineClamp ?? "none"), 10);
  const clamp = Number.isFinite(clampRaw) && clampRaw > 0 ? clampRaw : 0;
  const ellipsis = String(style.textOverflow || "") === "ellipsis";
  const nowrap = String(style.whiteSpace || "").endsWith("nowrap");
  const clipped = /^(hidden|clip)$/.test(String(style.overflow || "visible"));
  const out = lines.slice();
  const clamped = clamp > 0 && out.length > clamp;
  if (clamped) out.length = clamp;
  const last = out.length - 1;
  if (last < 0) return out;
  const width = atlas.measure(font, spacing, out[last].text);
  const overflowed = nowrap && ellipsis && clipped && width > limit;
  if (!clamped && !overflowed) return out;
  // 截断后字符序列变了，逐字符偏移不能再用（省略号没有对应的 Chrome 位置）。
  // 截断后字符序列变了：逐字符偏移与整行宽度都不能再用（都对应未截断的整行）。
  out[last] = { ...out[last], text: atlas.fit(font, spacing, out[last].text, limit, "…").text, starts: null, width: 0 };
  return out;
};

for (const node of golden.nodes) {
  if (!node.painted || !node.lines || !node.lines.length) continue;
  const style = node.style || {};
  const font = fontOf(style);
  const spacing = letterSpacingOf(style);
  // text-transform 改的是真正排版的文本，不是源文本。
  const transformed = node.lines.map((line) => ({ ...line, text: applyTextTransform(line.text, style.textTransform) }));
  const lines = planLines(node, style, font, spacing, transformed);
  textPlan.push({ node, font, spacing, lines });
  for (const line of lines) atlas.prepare(font, spacing, line.text);
}
const textTexture = textPlan.length ? renderer.createTexture(atlas.canvas) : null;
const shape = [];
for (const entry of textPlan) {
  const style = entry.node.style || {};
  const color = parseColorAlpha(style.color || "#000");
  const quads = [];
  for (const line of entry.lines) {
    const run = atlas.lineQuads(entry.font, entry.spacing, line, color);
    for (const quad of run.quads) quads.push(quad);
    // 量出来的整行宽 vs Chrome 的整行宽：这是 shaping 的偏差，也是差距归因的第三级（行）。
    if (Number(line.width) > 0) shape.push({ path: entry.node.path, text: line.text, want: line.width, got: Math.round(run.measured * 100) / 100, scale: Math.round(run.scale * 1000) / 1000 });
  }
  textQuads.set(entry.node.path, { texture: textTexture, quads });
}
if (atlas.overflow) console.warn("[typora] 字形图集溢出 " + atlas.overflow + " 块");
const body = golden.nodes.find((node) => node.path === "body");
renderer.clear(parseColor(body && body.style ? body.style.backgroundColor : "#000"));

const children = new Map();
for (const node of golden.nodes) {
  const pseudoAt = node.path.indexOf("::");
  const parent = pseudoAt >= 0
    ? node.path.slice(0, pseudoAt)
    : (node.path.includes("/") ? node.path.slice(0, node.path.lastIndexOf("/")) : null);
  if (!children.has(parent)) children.set(parent, []);
  children.get(parent).push(node);
}

const order = new Map(golden.nodes.map((node, index) => [node.path, index]));
const IDENTITY = [1, 0, 0, 1, 0, 0];
const compose = (a, b) => [
  a[0] * b[0] + a[2] * b[1],
  a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4],
  a[1] * b[4] + a[3] * b[5] + a[5]
];
const aboutOrigin = (matrix, origin, layout) => {
  const ox = layout[0] + origin[0];
  const oy = layout[1] + origin[1];
  return [
    matrix[0], matrix[1], matrix[2], matrix[3],
    matrix[4] + ox - matrix[0] * ox - matrix[2] * oy,
    matrix[5] + oy - matrix[1] * ox - matrix[3] * oy
  ];
};
const isPositioned = (node) => {
  const position = String((node.style || {}).position || "static");
  return position === "relative" || position === "absolute" || position === "fixed" || position === "sticky";
};
const zValue = (node) => {
  const value = Number.parseFloat(String((node.style || {}).zIndex ?? "auto"));
  return Number.isFinite(value) ? value : 0;
};

let drawn = 0;
// CSS 2.1 附录 E：同一层叠上下文里，**所有块级后代的背景/边框**先画，行内层（含文字）后画。
// 溢出父盒的行内盒如果按 DOM 顺序画，会被后面兄弟的块背景盖掉（inline-linebox 的 .tall
// 大字号背景溢出到下一行，蓝框底部就少了 3 行）。这里把「溢出的行内盒」延后到整棵树画完再补。
const deferredInline = [];
let deferring = true;
const overflows = (child, parentRect) => {
  const rect = child.layout || child.rect;
  if (!rect || !parentRect) return false;
  return rect[0] < parentRect[0] - 0.5 || rect[1] < parentRect[1] - 0.5
    || rect[0] + rect[2] > parentRect[0] + parentRect[2] + 0.5
    || rect[1] + rect[3] > parentRect[1] + parentRect[3] + 0.5;
};
const paint = (node, clips, parentWorld = IDENTITY) => {
  const style = node.style || {};
  const geometry = node.layout || node.rect;
  const own = node.matrix ? aboutOrigin(node.matrix, node.origin, geometry) : IDENTITY;
  const world = compose(parentWorld, own);
  renderer.setClip(clips);
  // 元素自己的 overflow 也裁自己的文字与图片（子节点继承同一份裁剪），但背景与边框不受影响。
  const overflow = String(style.overflow || "visible");
  const ownClip = /^(hidden|clip|auto|scroll)$/.test(overflow) ? { rect: geometry, style, world } : null;
  const next = ownClip ? clips.concat([ownClip]) : clips;
  if (node.painted) {
    const content = node.contentLayout || node.content;
    const [x, y, w, h] = geometry || [];
    const transform = { matrix: world, origin: [0, 0] };
    const text = textQuads.get(node.path);
    const glyphs = text ? { ...text, clips: next } : null;
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 && renderer.draw(geometry, style, bitmaps.get(node.path), content, transform, glyphs)) drawn += 1;
  }
  const kids = children.get(node.path) || [];
  const flow = kids.filter((child) => !isPositioned(child));
  const positioned = kids.filter((child) => isPositioned(child));
  for (const child of flow) {
    const childStyle = child.style || {};
    const inlineLevel = String(childStyle.display || "").includes("inline");
    if (deferring && inlineLevel && overflows(child, geometry)) {
      deferredInline.push({ node: child, clips: next, world });
      continue;
    }
    paint(child, next, world);
  }
  // CSS 2.1 附录 E：定位盒在普通流之后，按 z-index 升序（auto 视作 0，同值保持 DOM 顺序）。
  positioned.sort((left, right) => (zValue(left) - zValue(right)) || (order.get(left.path) - order.get(right.path)));
  for (const child of positioned) paint(child, next, world);
};
paint(golden.nodes.find((node) => node.path === "body") || golden.nodes[0], []);
// 延后补画：此时块背景都在下面了；按延后顺序（DOM 顺序）补上，且不再二次延后。
deferring = false;
for (const item of deferredInline) paint(item.node, item.clips, item.world);
deferredInline.length = 0;

globalThis.__typoraRender = {
  engine: "typora",
  mode: "gl2-rect",
  golden,
  canvas,
  gl,
  renderer,
  drawn,
  shape
};
