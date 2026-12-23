/**
 * 黄金盒树 → gl2 像素。
 * 不跑布局：坐标直接来自 golden/<case>.json。
 */
import { createRectRenderer, objectBox } from "./gl/renderer.js";
import { createGLContext, wantsGL1 } from "./gl/context.js";
import { parseColor, parseColorAlpha } from "./background.js";
import { createGlyphAtlas, fontOf, letterSpacingOf, applyTextTransform, textFillOf, textStrokeOf, textDecorationsOf, textShadowOf, setGoldenDoc, variantOf } from "./text/glyphs.js";
// opacity 的语义只定义一次：生产绘制器（page/scene.js）与这里的判定出图共用。
import { opacityOf } from "./page/scene.js";
import { nativePartTransform } from "./page/range.js";
import { svgRasterMarkup } from "./page/svg-markup.js";
// mask 描述符口径与 scene.js 一致（helpers 定义一次），组链让判定路径开始覆盖 mask。
import { maskLayersOf, maskCompositeOf, maskModeOf, resolveMaskTile, maskOriginInsets, rasterizeMaskGradient, compositeMaskCanvases } from "./page/mask.js";

const response = await fetch(new URL("./golden.json", document.baseURI));
if (!response.ok) throw new Error("[typora] 读取 golden.json 失败: HTTP " + response.status);
const golden = await response.json();
// 字形层要的是**黄金真值表**（Chrome 的逐字符 advance/真基线），不是运行时表。
// 以前它自己在模块顶层 fetch 这份文件；顶层 await 无法打小游戏包，改由这里注入。
try {
  const caseId = /\/out\/render\/([^/]+)\//.exec(String(document.baseURI || ""))?.[1];
  if (caseId) {
    const truth = await fetch(new URL("../../../golden/" + caseId + ".json", document.baseURI));
    if (truth.ok) setGoldenDoc(await truth.json());
  }
} catch { /* 没有真值表就退回 canvas 口径 */ }
const viewport = golden.viewport || { width: 800, height: 600 };

const canvas = document.createElement("canvas");
canvas.width = viewport.width;
canvas.height = viewport.height;
canvas.style.width = viewport.width + "px";
canvas.style.height = viewport.height + "px";
canvas.style.display = "block";
document.body.appendChild(canvas);

// WebGL2 优先，WebGL1 兜底（`?gl=1` 可强制，用来验证小游戏路径）。
const { gl } = createGLContext(canvas, { forceGL1: wantsGL1() });
if (!gl) throw new Error("[typora] WebGL 不可用");

const renderer = createRectRenderer(gl, viewport.width, viewport.height);

// 图片 / canvas / inline SVG：先把位图来源解码成纹理，再按节点路径索引。
// 回退开关：__typoraDisableInlineSvgRaster=true 恢复旧行为（判定路径不绘制 SVG 子图形）。
const bitmaps = new Map();
const inlineSvgRasterDisabled = globalThis.__typoraDisableInlineSvgRaster === true;
const textToBase64 = (text) => {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
};
for (const node of golden.nodes) {
  let source = node.bitmap || "";
  let natural = node.natural && node.natural[0] ? node.natural : null;
  // 判定出图缺生产 scene 的 SVG 光栅化：runtime 表带 svgMarkup 时按布局框 2× 栅格成纹理。
  if (!source && !inlineSvgRasterDisabled && node.tag === "svg" && node.svgMarkup) {
    const raster = svgRasterMarkup(node.svgMarkup, node.style || {}, node.layout || node.rect, 2);
    if (raster) {
      source = "data:image/svg+xml;base64," + textToBase64(raster.markup);
      natural = [raster.width, raster.height];
    }
  }
  if (!source) continue;
  const image = new Image();
  image.src = source;
  try { await image.decode(); } catch { /* 解码失败就跳过，diff 会暴露 */ }
  if (!image.naturalWidth) continue;
  natural = natural || [image.naturalWidth, image.naturalHeight];
  bitmaps.set(node.path, {
    texture: renderer.createTexture(image),
    natural
  });
}
// background-image: url(...)：渲染是同步的，先把所有 url 解码成纹理再上屏。
const bgImages = new Map();
const urlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]+))\s*\)/g;
for (const node of golden.nodes) {
  const raw = String((node.style || {}).backgroundImage || "");
  if (!raw.includes("url(")) continue;
  for (const match of raw.matchAll(urlPattern)) {
    const url = String(match[1] != null ? match[1] : (match[2] != null ? match[2] : match[3]) || "").trim();
    if (bgImages.has(url)) continue;
    const image = new Image();
    image.src = url;
    try { await image.decode(); } catch { continue; }
    if (!image.naturalWidth) continue;
    bgImages.set(url, { texture: renderer.createTexture(image), natural: [image.naturalWidth, image.naturalHeight] });
  }
}
renderer.setBackgroundImages(bgImages);

// mask 的 url 图层同样先解码（光栅化要 drawImage 同步取像素）。
const maskImages = new Map();
for (const node of golden.nodes) {
  const st = node.style || {};
  const raw = String(st.maskImage || st.WebkitMaskImage || st.mask || st.WebkitMask || "");
  if (!raw.includes("url(")) continue;
  for (const match of raw.matchAll(urlPattern)) {
    const url = String(match[1] != null ? match[1] : (match[2] != null ? match[2] : match[3]) || "").trim();
    if (maskImages.has(url)) continue;
    const image = new Image();
    image.src = url;
    try { await image.decode(); } catch { continue; }
    if (image.naturalWidth) maskImages.set(url, image);
  }
}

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
// 文字计划的混合判定需要节点世界矩阵（祖先 transform 合成，含旋转/缩放）；
// 与下方 paint() 的 world 计算同源同序。
const nodesByPath = new Map(golden.nodes.map((node) => [node.path, node]));
const worldCache = new Map();
const worldOfNode = (node) => {
  const cached = worldCache.get(node.path);
  if (cached) return cached;
  const pseudoAt = node.path.indexOf("::");
  const parentPath = pseudoAt >= 0
    ? node.path.slice(0, pseudoAt)
    : (node.path.includes("/") ? node.path.slice(0, node.path.lastIndexOf("/")) : null);
  const parent = parentPath ? nodesByPath.get(parentPath) : null;
  const parentWorld = parent ? worldOfNode(parent) : IDENTITY;
  const geometry = node.layout || node.rect || [0, 0, 0, 0];
  const own = node.matrix ? aboutOrigin(node.matrix, node.origin || [0, 0], geometry) : IDENTITY;
  const world = compose(parentWorld, own);
  worldCache.set(node.path, world);
  return world;
};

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
  const variant = variantOf(style);
  const width = atlas.measure(font, spacing, out[last].text, variant);
  const overflowed = nowrap && ellipsis && clipped && width > limit;
  if (!clamped && !overflowed) return out;
  // 截断后字符序列变了，逐字符偏移不能再用（省略号没有对应的 Chrome 位置）。
  // 截断后字符序列变了：逐字符偏移与整行宽度都不能再用（都对应未截断的整行）。
  out[last] = { ...out[last], text: atlas.fit(font, spacing, out[last].text, limit, "…", variant).text, starts: null, width: 0 };
  return out;
};

// ::first-line 只覆盖文本/字体类属性；backgroundColor、backgroundClip 等盒属性仍取宿主基础样式。
const FIRST_LINE_STYLE_KEYS = [
  "color", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "lineHeight",
  "letterSpacing", "wordSpacing", "textTransform", "textDecorationLine", "textDecorationColor",
  "textDecorationThickness", "textUnderlineOffset", "textShadow", "fontVariantNumeric",
  "fontFeatureSettings", "fontKerning", "webkitTextFillColor", "webkitTextStrokeWidth",
  "webkitTextStrokeColor"
];
const firstLineTextStyle = (base, first) => {
  const out = { ...base };
  for (const key of FIRST_LINE_STYLE_KEYS) {
    if (first[key] != null && first[key] !== "") out[key] = first[key];
  }
  return out;
};
for (const node of golden.nodes) {
  if (!node.painted || !node.lines || !node.lines.length) continue;
  const baseStyle = node.style || {};
  const firstStyle = node.firstLineStyle ? firstLineTextStyle(baseStyle, node.firstLineStyle) : null;
  const groups = [];
  if (firstStyle) {
    groups.push({ style: firstStyle, lines: node.lines.slice(0, 1) });
    if (node.lines.length > 1) groups.push({ style: baseStyle, lines: node.lines.slice(1) });
  } else {
    groups.push({ style: baseStyle, lines: node.lines });
  }
  const world = worldOfNode(node);
  const plans = [];
  for (const group of groups) {
    const style = group.style;
    const font = fontOf(style);
    const spacing = letterSpacingOf(style);
    // text-transform 改的是真正排版的文本，不是源文本。
    const transformed = group.lines.map((line) => ({ ...line, text: applyTextTransform(line.text, style.textTransform) }));
    const lines = planLines(node, style, font, spacing, transformed);
    const fill = textFillOf(style);
    const stroke = textStrokeOf(style);
    const shadow = textShadowOf(style);
    const shadowStroke = null;
    const variant = variantOf(style);
    const rasterScale = atlas.rasterScaleOf(font, world);
    plans.push({ style, font, spacing, variant, fill, stroke, shadow, shadowStroke, lines, rasterScale });
  }
  for (const plan of plans) {
    const prepareOpts = { scale: plan.rasterScale };
    for (const line of plan.lines) {
      atlas.prepare(plan.font, plan.spacing, line.text, plan.fill, plan.stroke, plan.variant, prepareOpts);
      if (plan.shadow) atlas.prepare(plan.font, plan.spacing, line.text, plan.shadow.fill, plan.shadowStroke, plan.variant, prepareOpts);
    }
    textPlan.push({ node, ...plan });
  }
}
const atlasTexture = atlas.size > 0 ? renderer.createTexture(atlas.canvas) : null;
const shape = [];
for (const entry of textPlan) {
  const quads = [];
  const shadows = [];
  const opts = { scale: entry.rasterScale };
  for (const line of entry.lines) {
    const run = atlas.lineQuads(entry.font, entry.spacing, line, entry.fill, entry.stroke, entry.variant, opts);
    for (const quad of run.quads) quads.push(quad);
    if (entry.shadow) {
      const shadowRun = atlas.lineQuads(entry.font, entry.spacing, line, entry.shadow.fill, entry.shadowStroke, entry.variant, opts);
      for (const quad of shadowRun.quads) {
        shadows.push({ ...quad, rect: [quad.rect[0] + entry.shadow.x, quad.rect[1] + entry.shadow.y, quad.rect[2], quad.rect[3]] });
      }
    }
    // 量出来的整行宽 vs Chrome 的整行宽：这是 shaping 的偏差，也是差距归因的第三级（行）。
    if (Number(line.width) > 0) shape.push({ path: entry.node.path, text: line.text, want: line.width, got: Math.round(run.measured * 100) / 100, scale: Math.round(run.scale * 1000) / 1000 });
  }
  const decorations = textDecorationsOf(entry.style || entry.node.style || {}, entry.lines);
  const existing = textQuads.get(entry.node.path);
  if (existing) {
    existing.quads.push(...quads);
    existing.shadows.push(...shadows);
    existing.decorations.push(...decorations);
  } else {
    textQuads.set(entry.node.path, { texture: atlasTexture, quads, shadows, decorations });
  }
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
// backdrop-filter：判定出图也要走同一套模糊，否则 scene.js 里的 σ / 边沿改动一条都抓不到
// （blur 的 σ 用 r/2 这个错活了很久，就是因为黄金路径根本没处理 backdrop-filter）。
// mask 描述符/纹理解析镜像 scene.js 的 maskDescriptorOf/resolveMaskTexture
// （同一批 mask.js helpers）；判定出图与生产路径从此共用组链口径。
const invertWorld = (m) => {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det || !Number.isFinite(det)) return null;
  const ia = m[3] / det;
  const ib = -m[2] / det;
  const ic = -m[1] / det;
  const id = m[0] / det;
  const ie = -(ia * m[4] + ic * m[5]);
  const if_ = -(ib * m[4] + id * m[5]);
  return new Float32Array([ia, ib, 0, ic, id, 0, ie, if_, 1]);
};
const maskDescriptorOf = (style, geometry, world) => {
  const layers = maskLayersOf(style);
  if (!layers.length) return null;
  const insets = maskOriginInsets(style);
  const origin = [
    geometry[0] + insets[0], geometry[1] + insets[1],
    Math.max(0, geometry[2] - insets[0] - insets[2]), Math.max(0, geometry[3] - insets[1] - insets[3])
  ];
  if (origin[2] <= 0 || origin[3] <= 0) return null;
  const inv = invertWorld(world);
  if (!inv) return null;
  return {
    layers: layers.map((layer) => ({ ...layer, tile: null })),
    composite: maskCompositeOf(style),
    luminance: maskModeOf(style) === "luminance",
    style,
    originSize: [origin[2], origin[3]],
    texture: null,
    inv,
    rect: origin,
    repeat: false
  };
};
const maskTextureCache = new Map();
const resolveMaskTexture = (descriptor) => {
  if (!descriptor || descriptor.texture) return descriptor ? descriptor.texture : null;
  const layerCanvases = [];
  for (const layer of descriptor.layers) {
    let natural = null;
    if (layer.kind === "url") {
      const image = maskImages.get(layer.url);
      if (image && image.naturalWidth) natural = [image.naturalWidth, image.naturalHeight];
    }
    const tile = layer.tile || (layer.tile = resolveMaskTile(descriptor.style, descriptor.originSize, natural));
    if (layer.kind === "gradient") {
      const key = "g|" + layer.css + "|" + tile.w + "x" + tile.h;
      let canvas = maskTextureCache.get(key);
      if (!canvas) {
        canvas = rasterizeMaskGradient(layer.css, tile.w, tile.h);
        if (!canvas) return null;
        if (maskTextureCache.size > 128) maskTextureCache.clear();
        maskTextureCache.set(key, canvas);
      }
      layerCanvases.push({ canvas, x: tile.x, y: tile.y, repeat: tile.repeat });
    } else {
      const image = maskImages.get(layer.url);
      if (!image || !image.naturalWidth) return null;
      const key = "u|" + layer.url + "|" + tile.w + "x" + tile.h;
      let canvas = maskTextureCache.get(key);
      if (!canvas) {
        canvas = document.createElement("canvas");
        canvas.width = tile.w;
        canvas.height = tile.h;
        canvas.getContext("2d").drawImage(image, 0, 0, tile.w, tile.h);
        if (maskTextureCache.size > 128) maskTextureCache.clear();
        maskTextureCache.set(key, canvas);
      }
      layerCanvases.push({ canvas, x: tile.x, y: tile.y, repeat: tile.repeat });
    }
  }
  const combined = compositeMaskCanvases(layerCanvases, descriptor.composite, descriptor.originSize[0], descriptor.originSize[1]);
  if (!combined) return null;
  descriptor.texture = renderer.createTexture(combined);
  return descriptor.texture;
};

// backdrop-filter 半径（0=无）：交给 renderer.draw 在元素组内、背景之前绘制。
const backdropRadiusOf = (item) => {
  const raw = item.style.backdropFilter || item.style.WebkitBackdropFilter;
  if (!raw || !/blur\(/i.test(String(raw))) return 0;
  const radius = Number.parseFloat(String(raw).replace(/^[^(]*\(/, ""));
  return Number.isFinite(radius) && radius > 0 ? radius : 0;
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
// CSS 2.1 附录 E 的绘制顺序：同一层叠上下文里，**块级后代的背景/边框**先全部画掉，
// 行内层（行内盒的背景 + 所有文字）再按树序画一遍。两点都要满足：
//  - 溢出父盒的行内背景要盖在后面的块背景上（inline-linebox 的 .tall 蓝框底部）；
//  - 行内层内部仍按树序，后面的 inline-block 要盖住前面的行内背景（同例的绿方块盖蓝）。
// 所以不能「把某个行内盒延后到全树之后」——那是把两件事都做错了。
const items = [];
const paint = (node, clips, parentWorld = IDENTITY, insideInline = false, insidePositioned = false, parentOpacity = 1, parentChain = []) => {
  const style = node.style || {};
  // 祖先的 group opacity 一路乘下来；本元素自己的 opacity 由 renderer.draw 乘一次。
  const groupOpacity = parentOpacity * opacityOf(style);
  // 嵌套 opacity 组要按节点身份压栈（与 scene.js 同口径）：只传累计值时 syncGroups
  // 会把累计下降误判成退组、弹掉父组（#128 蓝块偏色）。value 存累计绝对值，
  // 渲染器按 value/父级 value 算相对 alpha。
  const ownOpacity = opacityOf(style);
  const chain = ownOpacity < 1 - 1e-6
    ? [...parentChain, { kind: "opacity", key: node.path, value: groupOpacity }]
    : parentChain;
  // 行内盒**内部**的一切都属于行内阶段（inline-block 里的块级子盒也在其父背景之上）。
  const ownInline = String(style.display || "").includes("inline");
  const geometry = node.layout || node.rect;
  const own = node.matrix ? aboutOrigin(node.matrix, node.origin, geometry) : IDENTITY;
  const world = compose(parentWorld, own);
  // mask 级别压在 opacity 级别之上（与 scene collect 同序）。
  const maskDesc = maskDescriptorOf(style, geometry, world);
  const fullChain = maskDesc ? [...chain, { kind: "mask", key: node.path, mask: maskDesc }] : chain;
  renderer.setClip(clips);
  // 元素自己的 overflow 也裁自己的文字与图片（子节点继承同一份裁剪），但背景与边框不受影响。
  const overflow = String(style.overflow || "visible");
  // 祖先 clip-path 对子树无条件生效（不依赖 overflow）；无 overflow 时带 clipPathOnly。
  const clipPathChain = !!style.clipPath && style.clipPath !== "none"
    && globalThis.__typoraDisableClipPathChain !== true
    && globalThis.__typoraDisableCssEffects !== true;
  const ownClip = /^(hidden|clip|auto|scroll)$/.test(overflow)
    ? { rect: geometry, style, world }
    : (clipPathChain ? { rect: geometry, style, world, clipPathOnly: true } : null);
  const next = ownClip ? clips.concat([ownClip]) : clips;
  // Classify children before emitting this element's item: negative-z child
  // stacking contexts paint after this box but before its own inline content.
  // `.btn::before { z-index:-1 }` is the common fill pattern and must not cover
  // the label, so collect those children first and split direct text into a
  // second pass item when needed.
  const kids = children.get(node.path) || [];
  const flow = kids.filter((child) => !isPositioned(child));
  const positioned = kids.filter((child) => isPositioned(child));
  positioned.sort((left, right) => (zValue(left) - zValue(right)) || (order.get(left.path) - order.get(right.path)));
  const negativeZ = positioned.filter((child) => zValue(child) < 0);
  const normalZ = positioned.filter((child) => zValue(child) >= 0);
  let textPass = null;
  if (node.painted && groupOpacity > 0) {
    const content = node.contentLayout || node.content;
    const [x, y, w, h] = geometry || [];
    const transform = { matrix: world, origin: [0, 0] };
    const text = textQuads.get(node.path);
    const glyphs = text ? { ...text, clips: next } : null;
    if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) {
      const itemPositioned = insidePositioned || isPositioned(node);
      const atomic = String(style.backgroundClip || "").includes("text") || groupOpacity < 1 - 1e-6 || fullChain.some((level) => level.kind === "mask");
      // Positioned items are drawn as one box+text pass; a negative-z child
      // between them needs the text hoisted into its own later item.
      const splitText = !!glyphs && itemPositioned && !atomic && negativeZ.length > 0;
      const item = {
        geometry, style, content, transform, glyphs, bitmap: bitmaps.get(node.path), clipChain: clips, range: node.range || null,
        ancestorOpacity: groupOpacity,
        groupChain: fullChain,
        nativeControl: node.nativeControl || null,
        // 行内层 = display 含 inline（inline / inline-block / inline-flex / inline-table）
        inlineLevel: ownInline || insideInline,
        // 定位盒（及它内部的一切）属于阶段 8，压在普通流与文字之上。
        positioned: itemPositioned,
        // background-clip:text 需要「背景 + 字形」在同一趟里合成，不拆。
        // opacity 组同理：判定出图分阶段绘制，若把组根的背景和文字拆到不同阶段，
        // 祖先组会在阶段之间被合成掉，子元素再乘一次 alpha（#65 的 98,117,147）。
        atomic
      };
      if (splitText) {
        item.glyphs = null;
        textPass = {
          geometry, style, content, transform, glyphs, bitmap: null, clipChain: clips,
          ancestorOpacity: groupOpacity, groupChain: fullChain,
          inlineLevel: ownInline || insideInline, positioned: true, atomic: false, textOnly: true
        };
      }
      items.push(item);
    }
  }
  // CSS 2.1 附录 E：负 z-index 子层叠上下文在本盒背景之后、普通流内容之前；
  // 其余定位盒在普通流之后，按 z-index 升序（auto 视作 0，同值保持 DOM 顺序）。
  for (const child of negativeZ) paint(child, next, world, insideInline, true, groupOpacity, fullChain);
  if (textPass) items.push(textPass);
  for (const child of flow) paint(child, next, world, insideInline || ownInline, insidePositioned, groupOpacity, fullChain);
  for (const child of normalZ) paint(child, next, world, insideInline, true, groupOpacity, fullChain);
};
paint(golden.nodes.find((node) => node.path === "body") || golden.nodes[0], []);
// mask 纹理在开画前解析（渐变同步光栅、url 已预解码）。
for (const item of items) {
  for (const level of item.groupChain || []) {
    if (level.kind === "mask") resolveMaskTexture(level.mask);
  }
}
// range 部件由 runtime 表从 original 页伪规则/数值产出；回退开关与生产 scene 共用。
const rangeOfItem = (item) => (globalThis.__typoraDisableRangePaint === true ? null : (item && item.range ? item.range : null));
// 原生 range / checkbox 的默认外观部件由 runtime 表通过同一个 range.js 纯函数投影（nativeControl）。
const nativeBoxStyleOf = (item) => item.nativeControl && item.nativeControl.stylePatch ? { ...item.style, ...item.nativeControl.stylePatch } : item.style;
const drawNativeControlParts = (item) => {
  const nc = item.nativeControl;
  if (!nc || !Array.isArray(nc.parts) || globalThis.__typoraDisableNativeControlPaint === true) return false;
  let hit = false;
  for (const p of nc.parts) if (p && p.rect && p.style && renderer.draw(p.rect, p.style, null, p.rect, nativePartTransform(item.transform, p), null, { skipText: true, ancestorOpacity: item.ancestorOpacity, groupChain: item.groupChain, skipOwnOpacity: true, backdrop: 0 })) hit = true;
  return hit;
};
// 阶段 3/4：**非定位**块级后代的背景与边框（含图片、阴影），不含文字。
for (const item of items) {
  if (item.positioned || item.inlineLevel || item.atomic) continue;
  renderer.setClip(item.clipChain);
  if (renderer.draw(item.geometry, nativeBoxStyleOf(item), item.bitmap, item.content, item.transform, null, { skipText: true, ancestorOpacity: item.ancestorOpacity, groupChain: item.groupChain, skipOwnOpacity: true, backdrop: backdropRadiusOf(item), range: rangeOfItem(item) })) drawn += 1;
  if (drawNativeControlParts(item)) drawn += 1;
}
// 阶段 5：非定位的行内层背景/边框 + 所有非定位文字，按树序。
for (const item of items) {
  if (item.positioned) continue;
  const bitmap = item.bitmap;
  renderer.setClip(item.clipChain);
  if (item.inlineLevel || item.atomic) {
    if (renderer.draw(item.geometry, nativeBoxStyleOf(item), bitmap, item.content, item.transform, item.glyphs, { ancestorOpacity: item.ancestorOpacity, groupChain: item.groupChain, skipOwnOpacity: true, backdrop: backdropRadiusOf(item), range: rangeOfItem(item) })) drawn += 1;
    if (drawNativeControlParts(item)) drawn += 1;
  } else if (item.glyphs) {
    renderer.draw(item.geometry, item.style, bitmap, item.content, item.transform, item.glyphs, { skipBox: true, ancestorOpacity: item.ancestorOpacity, groupChain: item.groupChain, skipOwnOpacity: true });
  }
}
// 阶段 8：定位盒（含它内部的普通流内容），背景 + 文字一起画，压在文字之上。
for (const item of items) {
  if (!item.positioned) continue;
  renderer.setClip(item.clipChain);
  if (renderer.draw(item.geometry, nativeBoxStyleOf(item), item.bitmap, item.content, item.transform, item.glyphs, { skipBox: item.textOnly === true, ancestorOpacity: item.ancestorOpacity, groupChain: item.groupChain, skipOwnOpacity: true, backdrop: item.textOnly ? 0 : backdropRadiusOf(item), range: rangeOfItem(item) })) drawn += 1;
  if (!item.textOnly && drawNativeControlParts(item)) drawn += 1;
}

// 整帧在离屏 FBO 里，截图前贴到屏幕。
renderer.present();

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
