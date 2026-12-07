/**
 * 黄金盒树 → gl2 像素。
 * 不跑布局：坐标直接来自 golden/<case>.json。
 */
import { createRectRenderer, objectBox } from "./gl/renderer.js";
import { parseColor } from "./background.js";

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
  antialias: false,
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
const paint = (node, clips, parentWorld = IDENTITY) => {
  const style = node.style || {};
  const geometry = node.layout || node.rect;
  const own = node.matrix ? aboutOrigin(node.matrix, node.origin, geometry) : IDENTITY;
  const world = compose(parentWorld, own);
  renderer.setClip(clips);
  if (node.painted) {
    const content = node.contentLayout || node.content;
    const [x, y, w, h] = geometry || [];
    const transform = { matrix: world, origin: [0, 0] };
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 && renderer.draw(geometry, style, bitmaps.get(node.path), content, transform)) drawn += 1;
  }
  const overflow = String(style.overflow || "visible");
  const next = /^(hidden|clip|auto|scroll)$/.test(overflow)
    ? clips.concat([{ rect: geometry, style, world }])
    : clips;
  const kids = children.get(node.path) || [];
  const flow = kids.filter((child) => !isPositioned(child));
  const positioned = kids.filter((child) => isPositioned(child));
  for (const child of flow) paint(child, next, world);
  // CSS 2.1 附录 E：定位盒在普通流之后，按 z-index 升序（auto 视作 0，同值保持 DOM 顺序）。
  positioned.sort((left, right) => (zValue(left) - zValue(right)) || (order.get(left.path) - order.get(right.path)));
  for (const child of positioned) paint(child, next, world);
};
paint(golden.nodes.find((node) => node.path === "body") || golden.nodes[0], []);

globalThis.__typoraRender = {
  engine: "typora",
  mode: "gl2-rect",
  golden,
  canvas,
  gl,
  renderer,
  drawn
};
