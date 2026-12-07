/**
 * 黄金盒树 → gl2 像素。
 * 不跑布局：坐标直接来自 golden/<case>.json。
 */
import { createRectRenderer } from "./gl/renderer.js";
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
  bitmaps.set(node.path, {
    texture: renderer.createTexture(image),
    natural: node.natural && node.natural[0] ? node.natural : [image.naturalWidth, image.naturalHeight]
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
const isPositioned = (node) => {
  const position = String((node.style || {}).position || "static");
  return position === "relative" || position === "absolute" || position === "fixed" || position === "sticky";
};
const zValue = (node) => {
  const value = Number.parseFloat(String((node.style || {}).zIndex ?? "auto"));
  return Number.isFinite(value) ? value : 0;
};

let drawn = 0;
const paint = (node, clips) => {
  renderer.setClip(clips);
  const style = node.style || {};
  if (node.painted) {
    const geometry = node.layout || node.rect;
    const content = node.contentLayout || node.content;
    const [x, y, w, h] = geometry || [];
    // transform-origin 是相对 border box 的，着色器要视口坐标。
    const transform = node.matrix
      ? { matrix: node.matrix, origin: [geometry[0] + node.origin[0], geometry[1] + node.origin[1]] }
      : null;
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0 && renderer.draw(geometry, style, bitmaps.get(node.path), content, transform)) drawn += 1;
  }
  const overflow = String(style.overflow || "visible");
  const next = /^(hidden|clip|auto|scroll)$/.test(overflow)
    ? clips.concat([{ rect: node.rect, style }])
    : clips;
  const kids = children.get(node.path) || [];
  const flow = kids.filter((child) => !isPositioned(child));
  const positioned = kids.filter((child) => isPositioned(child));
  for (const child of flow) paint(child, next);
  // CSS 2.1 附录 E：定位盒在普通流之后，按 z-index 升序（auto 视作 0，同值保持 DOM 顺序）。
  positioned.sort((left, right) => (zValue(left) - zValue(right)) || (order.get(left.path) - order.get(right.path)));
  for (const child of positioned) paint(child, next);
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
