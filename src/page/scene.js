/**
 * 保留树 → GL2 绘制。
 *
 * 绘制序沿用 src/render-golden.js 的四阶段（CSS 2.1 附录 E）：普通流块级背景/边框 →
 * 行内层与文字 → 定位盒。render-golden 那条路吃的是黄金节点数组，这里吃的是运行时
 * 的 UINode 树，所以坐标/裁剪/文字都从活树现取。
 */
import { createGlyphAtlas, fontOf, letterSpacingOf, applyTextTransform, textFillOf, textStrokeOf, textDecorationsOf, textShadowOf, variantOf, glyphPlanMetricsRev } from "../text/glyphs.js";
import { parseColorAlpha } from "../background.js";
import { stickyTranslationOf } from "../../compat/src/ui/tree.js";
import { cssStyleOf } from "./css.js";
import { svgMarkupOf } from "./svg-markup.js";
import { utf8ToBase64 } from "./base64.js";
import { maskLayersOf, maskCompositeOf, maskModeOf, resolveMaskTile, maskOriginInsets, rasterizeMaskGradient, compositeMaskCanvases } from "./mask.js";
import { isRangeInput, rangeStateKey, rangeVisualFor, nativeControlVisualFor, nativeControlStateKey, nativePartTransform } from "./range.js";

const IDENTITY = [1, 0, 0, 1, 0, 0];
const EMPTY_CHAIN = [];
const compose = (a, b) => [
  a[0] * b[0] + a[2] * b[1],
  a[1] * b[0] + a[3] * b[1],
  a[0] * b[2] + a[2] * b[3],
  a[1] * b[2] + a[3] * b[3],
  a[0] * b[4] + a[2] * b[5] + a[4],
  a[1] * b[4] + a[3] * b[5] + a[5]
];
/** 绕 transform-origin 变换：原点是布局盒内的点，矩阵里先把它平移进去。 */
const aboutOrigin = (matrix, origin, layout) => {
  const ox = layout[0] + origin[0];
  const oy = layout[1] + origin[1];
  return [
    matrix[0], matrix[1], matrix[2], matrix[3],
    matrix[4] + ox - matrix[0] * ox - matrix[2] * oy,
    matrix[5] + oy - matrix[1] * ox - matrix[3] * oy
  ];
};
const isElement = (node) => node && (node.nodeType === undefined || node.nodeType === 1);
const isText = (node) => node && node.nodeType === 3;

/** overflow: auto/scroll/overlay 的盒子是滚动容器；hidden 只裁剪，不可滚。 */
const scrollableStyle = (style) => {
  const y = String((style && (style.overflowY || style.overflow)) || "visible").trim().toLowerCase();
  const x = String((style && (style.overflowX || style.overflow)) || "visible").trim().toLowerCase();
  return ["auto", "scroll", "overlay"].includes(y) || ["auto", "scroll", "overlay"].includes(x);
};

const scrollOffsetOf = (node) => ({
  x: Number(node && node.data ? node.data.scrollLeft || 0 : 0) || 0,
  y: Number(node && node.data ? node.data.scrollTop || 0 : 0) || 0
});

// 纯滚动「原地复用 item + 段纹理按滚动偏移平移」实验开关：默认关，逐次动态读取，不在模块顶层缓存。
const scrollLayerOffsetCacheEnabled = () => globalThis.__typoraEnableScrollLayerOffsetCache === true;

// 偏移段贴回使用整数轴对齐矩形相交作为可见区：带圆角 / clip-path / clipPathOnly / 旋转或斜切的 clip 一律回退原路径。
const plainAxisRectClip = (style, clipPathOnly) => {
  if (clipPathOnly) return false;
  if (!style) return true;
  const cp = style.clipPath;
  if (cp != null && String(cp).trim() !== "" && String(cp).trim() !== "none") return false;
  const keys = ["borderRadius", "borderTopLeftRadius", "borderTopRightRadius", "borderBottomLeftRadius", "borderBottomRightRadius"];
  for (const key of keys) {
    const raw = style[key];
    if (raw == null || raw === "") continue;
    const nums = String(raw).match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi);
    if (nums && nums.some((n) => Number(n) !== 0)) return false;
  }
  return true;
};

const offsetClipScreenBox = (clip) => {
  if (!clip || !clip.rect || !plainAxisRectClip(clip.style, clip.clipPathOnly)) return null;
  const m = clip.world || [1, 0, 0, 1, 0, 0];
  if (!m || m[1] !== 0 || m[2] !== 0 || !(m[0] > 0) || !(m[3] > 0)) return null;
  const x0 = clip.rect[0] * m[0] + m[4], y0 = clip.rect[1] * m[3] + m[5];
  const x1 = (clip.rect[0] + clip.rect[2]) * m[0] + m[4], y1 = (clip.rect[1] + clip.rect[3]) * m[3] + m[5];
  if (![x0, y0, x1, y1].every(Number.isFinite)) return null;
  return [x0, y0, x1, y1];
};

/** 内容坐标 → 滚动容器视口坐标：把整棵子树反向平移。 */
const scrollWorld = (world, node, style) => {
  if (!scrollableStyle(style)) return world;
  const offset = scrollOffsetOf(node);
  if (!offset.x && !offset.y) return world;
  return compose(world, [1, 0, 0, 1, -offset.x, -offset.y]);
};

// 绘制要用**级联**的计算样式，不是 boot 期的基线包：运行时创建的节点（关卡卡、徽标）
// 基线包是空的，用它会画不出背景与边框。
let styleResolver = (node) => cssStyleOf(node.computedStyle || node.style || {});
const styleOfNode = (node) => styleResolver(node);

const isPositioned = (style) => {
  const position = String(style.position || "static");
  return position === "relative" || position === "absolute" || position === "fixed" || position === "sticky";
};
const zValue = (style) => {
  const value = Number.parseFloat(String(style.zIndex ?? "auto"));
  return Number.isFinite(value) ? value : 0;
};

/** 元素自己的 opacity，缺省/非法一律按 1（空串 parseFloat 是 NaN，会把整棵子树画没）。 */
export const opacityOf = (style) => {
  const value = Number.parseFloat(String(style && style.opacity != null ? style.opacity : 1));
  if (!Number.isFinite(value)) return 1;
  return value < 0 ? 0 : (value > 1 ? 1 : value);
};

/** 元素自己的文本（各 #text 子节点按顺序拼接，与 rust-backend 的 text 口径一致）。 */
export function ownTextOf(node) {
  // 必须走 childNodes：`children` 只含元素，文本节点会被整个漏掉（行文本切成空串，
  // 于是一条文字都不画，盒也按零宽算）。
  let text = "";
  for (const child of node.childNodes || node.children || []) {
    if (isText(child)) text += String(child.textContent || child.nodeValue || "");
  }
  return text;
}

/** 盒：rust 内核写回 node.layout（{x,y,w,h}）。 */
const boxOf = (node) => {
  const box = node.layout;
  if (!box) return null;
  const values = [box.x, box.y, box.w, box.h];
  return values.every(Number.isFinite) ? values : null;
};

/** 递归清脏：只认 layout / paint 两个标记（style 标记是级联缓存的失效位，由 tree 自己管）。 */
function clearDirtyTree(node) {
  if (!node) return;
  const clearProbe = globalThis.__typoraDirtyClearProbe;
  if (clearProbe) clearProbe.fullClearNodes = (clearProbe.fullClearNodes || 0) + 1;
  const dirty = node.dirty;
  if (dirty) {
    dirty.layout = false;
    dirty.paint = false;
  }
  node._paintSource = false;
  node._styleSource = false;
  node._paintTextSource = false;
  node._styleAffectedSource = false;
  const kids = node._children || node.children;
  if (!kids) return;
  for (const kid of kids) clearDirtyTree(kid);
}

/** 树上有没有未画出的改动。比重新收集样式便宜得多，且命中后一次收集可复用多帧。 */
function treeHasDirty(node) {
  if (!node) return false;
  const dirty = node.dirty;
  if (dirty && (dirty.paint || dirty.layout)) return true;
  for (const child of node._children || node.children || []) {
    if (treeHasDirty(child)) return true;
  }
  return false;
}

export function createScenePainter({ renderer, viewport, styleOf, renderStyleOf, transformMatrix, transformOrigin, svgStyleText, rasterScale, onImageReady }) {
  const svgRasterScale = rasterScale ? Math.min(3, Math.max(1, Number(rasterScale) || 1)) : 2;
  if (typeof renderStyleOf === "function") {
    // 调用方可以直接给出渲染态样式（动画 overlay 快路径），避免每帧重新展开整份级联样式。
    styleResolver = renderStyleOf;
  } else if (typeof styleOf === "function") {
    styleResolver = (node) => cssStyleOf(styleOf(node) || {});
  }
  const atlas = createGlyphAtlas({ rasterScale: Math.min(2, Math.max(1, Number(rasterScale) || 1)) });
  // R3：跨帧文本计划/字形计划缓存（按 style/node 身份 + 完整键校验；开关关闭时不使用）。
  const glyphStyleCache = new WeakMap();
  const glyphLinesCache = new WeakMap();
  const glyphNodeCache = new WeakMap();
  let glyphPlanEpoch = 0;
  let textTexture = null;
  let textTextureVersion = -1;
  const imageCache = new Map();
  const canvasTextures = new Map();
  // 静态 UI 的绘制清单跨帧复用：只有树里出现脏标记时才重新收集样式/文字/变换。
  let cachedItems = null;
  let cachedTextPlan = null;
  // range 控件的可视部件没有独立 UINode；记录仍在绘制清单里的 range item，
  // 属性/焦点/font-size 变化时让它进入重收，而不是复用旧静态段。
  const rangeWatch = new Set();
  // 纯滚动局部重收：记录上次收集后各滚动容器的偏移，只在纯绘制帧偏移实际变化时做局部子树重收。
  const lastScrollOffsets = new WeakMap();
  const trackedScrollNodes = new Set();
  // 静态 UI 图层（见 paint 里的 cut 逻辑）。

  // 增量刷新索引：节点 → item、item → 文字计划。
  let itemByNode = new Map();
  let textByItem = new Map();
  // 分段图层缓存：键是段首 item（跨帧稳定），值是裁剪到包围盒的纹理列表（变体）。
  // 同一段会因活项切割在少数几种构成间来回切换（如得分动画期间 HUD 段被切短），
  // 单变体缓存每次切换都要整段重建（全屏段实测 ~250ms/次）——按 item 序列存多变体后
  // 每种构成只建一次。单头上限 8 个变体，超限淘汰最旧（总量另受 RUN_BUDGET 约束）。
  const runCache = new Map();
  let runAtlasVersion = -1;
  let runBytes = 0;
  // 偏移平移段缓存独立存放：其纹理是不含容器自身 overflow clip 的完整烘焙，
  // 绝不能被普通 runCache 的 drawLayer(entry.texture, entry.region) 未裁剪贴回命中。
  const offsetRunCache = new Map();
  let offsetRunBytes = 0;
  let offsetCacheUsedSinceClean = false;
  let offsetRecollectToken = 0;
  const dropOffsetRun = (entry) => {
    if (!entry) return;
    if (renderer.deleteTexture && entry.texture) renderer.deleteTexture(entry.texture);
    if (renderer.deleteTexture && entry.pasteTexture) renderer.deleteTexture(entry.pasteTexture);
    offsetRunBytes = Math.max(0, offsetRunBytes - (entry.bytes || 0));
  };
  const clearOffsetRuns = () => {
    for (const variants of offsetRunCache.values()) {
      for (const entry of variants) dropOffsetRun(entry);
    }
    offsetRunCache.clear();
    offsetRunBytes = 0;
  };
  const bumpOffsetProbe = (key, amount = 1) => {
    const p = globalThis.__typoraScrollOffsetCacheProbe;
    if (p && typeof p === "object") p[key] = (p[key] || 0) + amount;
  };
  // 段纹理按包围盒裁剪，一个跨十几行的网格段也可能到几 MB。预算给足，
  // 但真正决定上限的是「总包围盒面积」——见 buildRun 里的面积闸。
  const RUN_BUDGET = 256 * 1024 * 1024;
  const clearRuns = () => {
    for (const variants of runCache.values()) {
      for (const entry of variants) {
        if (renderer.deleteTexture && entry.texture) renderer.deleteTexture(entry.texture);
      }
    }
    runCache.clear();
    runBytes = 0;
    clearOffsetRuns();
    offsetCacheUsedSinceClean = false;
  };
  const dropRun = (entry) => {
    if (!entry) return;
    if (renderer.deleteTexture && entry.texture) renderer.deleteTexture(entry.texture);
    runBytes = Math.max(0, runBytes - (entry.bytes || 0));
  };
  // 刷新过外观的 item 仍保留同一个对象身份；静态段缓存按 item 身份序列命中，
  // 所以必须把含有它们的旧段变体全部丢弃——否则 live 帧画完新样式后，下一帧全静态
  // 会命中刷新前烘焙的旧纹理（hover 只亮一帧就回退），或旧纹理被后续重建帧误用。
  const dropRunsContaining = (changed) => {
    if (!changed || !changed.size) return;
    for (const [head, variants] of [...runCache.entries()]) {
      const kept = [];
      for (const entry of variants) {
        if (entry.items && entry.items.some((item) => changed.has(item))) dropRun(entry);
        else kept.push(entry);
      }
      if (kept.length) runCache.set(head, kept);
      else runCache.delete(head);
    }
  };

  const textureForImage = (src) => {
    if (!src) return null;
    const cacheKey = String(src);
    const cached = imageCache.get(cacheKey);
    if (cached) return cached;
    const image = new Image();
    // 加载完成必须触发重绘：静态段的第一帧可能在图片解码完成前就把空白烘焙进段缓存，
    // 之后永远命中缓存不再重画（卡面图标空白的真因）。onload 里通知 boot 置 forceUi
    // （下一帧 clearRuns 重建含图段），与背景图的 onTextureReady 同一条链。
    const notifyReady = () => { try { if (typeof onImageReady === 'function') onImageReady(); } catch { /* 通知失败下一帧自然重绘 */ } };
    try { image.onload = notifyReady; image.onerror = notifyReady; } catch { /* 无 onload 时靠后续帧自然命中 */ }
    // wx 真机对分包相对路径返回 RET_NOT_EXISTS、只认 base64 Data URI；统一让平台级
    // 解析器先把包内图片读成 data URL（运行时的 <img> 与 SVG 都走这里）。
    const resolveImageSrc = globalThis.__typoraResolveImageSrc;
    const loadSrc = typeof resolveImageSrc === "function" ? resolveImageSrc(cacheKey) : cacheKey;
    image.src = loadSrc;
    // resolved src 在 entry 上留一份：wx 的图片对象可能没有可用的 src getter（只有 setter），
    // renderer 判断“要不要按 SVG 重光栅化”不能依赖回读 image.src；否则会把解码好的
    // SVG 图片直接传给 texImage2D，首屏任何带内联 SVG 的界面都会抛错整屏消失。
    const entry = { image, texture: null, natural: [0, 0], src: loadSrc };
    imageCache.set(cacheKey, entry);
    return entry;
  };

  /** canvas 节点（three 的 #stage）：每帧把缓冲重传进纹理。 */
  const bitmapForCanvas = (node) => {
    // 直绘合成：该画布与上屏画布是同一张，three 已直接画好，UI 层不再叠画纹理。
    if (node.attrs && node.attrs.directShared) return null;
    const canvas = node.attrs && node.attrs.canvasRef;
    if (!canvas || !canvas.width || !canvas.height) return null;
    const version = typeof canvas.__drawVersion === "function" ? canvas.__drawVersion() : null;
    const entry = canvasTextures.get(canvas);
    if (!entry) {
      const texture = renderer.createTexture(canvas);
      canvasTextures.set(canvas, { texture, version });
      return { texture, natural: [canvas.width, canvas.height] };
    }
    // 2D/WebGL 包装层会记录绘制次数：暂停/静止时内容没变，跳过整张重传。
    if (version == null || entry.version !== version) {
      renderer.updateTexture(entry.texture, canvas);
      entry.version = version;
    }
    return { texture: entry.texture, natural: [canvas.width, canvas.height] };
  };

  const bitmapForImage = (node, style) => {
    const src = (node.attrs && node.attrs.src) || style.src;
    const entry = textureForImage(src);
    if (!entry || !entry.image.complete || !entry.image.naturalWidth) return null;
    if (!entry.texture) {
      entry.texture = renderer.createTexture(entry.image, { src: entry.src });
      entry.natural = [entry.image.naturalWidth, entry.image.naturalHeight];
    }
    return { texture: entry.texture, natural: entry.natural };
  };

  // ---- CSS mask（场景侧）：解析 + 纹理 + 组链描述符 ----
  // 多层遮罩合成一张 origin 尺寸的画布（各层按 composite 叠）；url 层走图片缓存异步解码，
  // 全部就绪前纹理保持空（渲染器按无遮罩透传，解码完成后自动生效）。
  const maskTextureCache = new Map();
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
  const maskDescriptorOf = (node, style, geometry, world) => {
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
      key: node,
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
  const layerTileOf = (descriptor, layer) => {
    if (layer.tile) return layer.tile;
    let natural = null;
    if (layer.kind === "url") {
      const entry = textureForImage(layer.url);
      if (entry && entry.image.complete && entry.image.naturalWidth) {
        natural = [entry.image.naturalWidth, entry.image.naturalHeight];
      }
    }
    layer.tile = resolveMaskTile(descriptor.style, descriptor.originSize, natural);
    return layer.tile;
  };
  const resolveMaskTexture = (descriptor) => {
    if (!descriptor || descriptor.texture) return descriptor ? descriptor.texture : null;
    const layerCanvases = [];
    for (const layer of descriptor.layers) {
      const tile = layerTileOf(descriptor, layer);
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
        const entry = textureForImage(layer.url);
        if (!entry || !entry.image.complete || !entry.image.naturalWidth) return null;
        const key = "u|" + layer.url + "|" + tile.w + "x" + tile.h;
        let canvas = maskTextureCache.get(key);
        if (!canvas) {
          canvas = document.createElement("canvas");
          canvas.width = tile.w;
          canvas.height = tile.h;
          canvas.getContext("2d").drawImage(entry.image, 0, 0, tile.w, tile.h);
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
  const resolveChainTextures = (chain) => {
    if (!chain) return chain;
    for (const level of chain) {
      if (level.kind === "mask") resolveMaskTexture(level.mask);
    }
    return chain;
  };

  // 内联 SVG：序列化成独立文档当图片解码（图标/箭头类素材的常规形态）。
  // 栅格按布局尺寸 ×2：小图标放大时不糊；解码是异步的，未就绪这帧先按透明盒跳过。
  const bitmapForSvg = (node, style, geometry) => {
    const w = Math.max(1, Math.min(2048, Math.round((geometry[2] || 0) * svgRasterScale) || 1));
    const h = Math.max(1, Math.min(2048, Math.round((geometry[3] || 0) * svgRasterScale) || 1));
    const markup = svgMarkupOf(node, style, styleOfNode, { width: w, height: h, styleText: svgStyleText });
    if (!markup) return null;
    // wx.createImage 的原生加载链路明确支持 base64 Data URI；URL 编码的 SVG data URL
    // 会被当成文件路径（RET_NOT_EXISTS），真机上所有内联 SVG 图标因此消失。
    const entry = textureForImage("data:image/svg+xml;base64," + utf8ToBase64(markup));
    if (!entry || !entry.image.complete || !entry.image.naturalWidth) return null;
    if (!entry.texture) {
      entry.texture = renderer.createTexture(entry.image, { src: entry.src });
      entry.natural = [entry.image.naturalWidth, entry.image.naturalHeight];
    }
    return { texture: entry.texture, natural: entry.natural };
  };

  /**
   * 画一帧。
   * @param {object} root UINode 根（body）
   * @param {{background?: string}} options
   */
  function paint(root, options = {}) {
    const skipText = options.skipText === true;
    const skipBoxes = options.skipBoxes === true;
    // 图集满了才清空重来：平时保留 cell（颜色进缓存键后 cell 数成倍增长），
    // 溢出后每帧给一次重新光栅化的机会，而不是从此所有字形都消失。
    const atlasOverflow = atlas.overflow;
    if (atlasOverflow) {
      atlas.reset();
      glyphPlanEpoch += 1;
    }
    let items = cachedItems || [];
    let textPlan = cachedTextPlan || [];

    // transform 的长度要 em/rem/% 上下文：字号取自己的，rem 取真实根字号（boot 传入），视口取画布的。
    const rootFontSize = (() => {
      const supplied = Number(options.rootFontSize);
      if (Number.isFinite(supplied) && supplied > 0) return supplied;
      const size = Number.parseFloat(String(styleOfNode(root)?.fontSize ?? ""));
      return Number.isFinite(size) && size > 0 ? size : 16;
    })();
    const worldOf = (style, geometry, parentWorld) => {
      if (!transformMatrix) return parentWorld;
      const raw = style.transform;
      if (raw == null || raw === "" || raw === "none") return parentWorld;
      const matrix = transformMatrix(style, geometry[2], geometry[3], {
        fontSize: Number.parseFloat(String(style.fontSize ?? "")) || rootFontSize,
        rootFontSize,
        viewportWidth: viewport.width,
        viewportHeight: viewport.height
      });
      if (!matrix) return parentWorld;
      const origin = transformOrigin
        ? transformOrigin(style, geometry[2], geometry[3])
        : { x: geometry[2] / 2, y: geometry[3] / 2 };
      return compose(parentWorld, aboutOrigin([matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f], [origin.x, origin.y], geometry));
    };
    const rangeCompiled = options.compiled
      || (typeof globalThis !== "undefined" && globalThis.__typora && globalThis.__typora.compiled) || null;
    const rangeContext = () => ({
      compiled: rangeCompiled,
      rootFontSize,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height
    });
    const syncRangeItem = (item, style) => {
      // 原生未自定义 range / checkbox 走与采样 emit 共用的 nativeControl 纯函数投影；
      // 命中原生外观时清空旧 range 部件，避免两套 thumb/track 叠加绘制。
      const nativeVisual = nativeControlVisualFor(item.node, item.geometry, style, rangeContext());
      if (nativeVisual) {
        item.nativeControl = nativeVisual;
        item._nativeKey = nativeVisual.key;
        item._nativeDrawStyle = nativeVisual.stylePatch ? { ...style, ...nativeVisual.stylePatch } : style;
        item.range = null;
        item._rangeKey = null;
        rangeWatch.add(item);
        return;
      }
      item.nativeControl = null;
      item._nativeKey = null;
      item._nativeDrawStyle = null;
      if (!isRangeInput(item.node)) {
        if (item.range) { item.range = null; item._rangeKey = null; rangeWatch.delete(item); }
        return;
      }
      const range = rangeVisualFor(item.node, item.geometry, style, rangeContext());
      if (range) {
        item.range = range;
        item._rangeKey = range.key;
        rangeWatch.add(item);
      } else {
        item.range = null;
        item._rangeKey = null;
        rangeWatch.delete(item);
      }
    };

    // R2a：item/refresh 时预计算 draw 绑定（遮罩纹理解析结果、backdrop 半径、extra 引用），
    // drawItem 稳态只把引用交给 renderer.draw；回退开关置位时按旧路径每次重建。
    const prepareItemGroupChain = (item) => {
      const chain = item.groupChain || null;
      const resolved = resolveChainTextures(chain);
      item._drawGroupChain = resolved;
      let ready = true;
      if (resolved && resolved.length) {
        for (let index = 0; index < resolved.length; index += 1) {
          const level = resolved[index];
          if (level && level.kind === "mask" && !(level.mask && level.mask.texture)) { ready = false; break; }
        }
      }
      item._drawChainReady = ready;
      return resolved;
    };
    const retryItemGroupChain = (item) => {
      if (item._drawChainReady === true) return item._drawGroupChain;
      return prepareItemGroupChain(item);
    };
    const itemBackdropRadius = (item, textPassOnly) => {
      if (globalThis.__typoraDisableDrawStyleCache === true) {
        const backdrop = textPassOnly ? null : (item.style.backdropFilter || item.style.WebkitBackdropFilter);
        if (!backdrop || !/blur\(/i.test(backdrop)) return 0;
        const radius = Number.parseFloat(backdrop.replace(/^[^(]*\(/, ""));
        return Number.isFinite(radius) && radius > 0 ? radius : 0;
      }
      const raw = textPassOnly ? "" : ((item.style && (item.style.backdropFilter || item.style.WebkitBackdropFilter)) || "");
      if (item._drawBackdropRaw === raw && item._drawBackdropTextPass === textPassOnly
        && item._drawBackdropRadius !== undefined) return item._drawBackdropRadius;
      let radius = 0;
      if (raw && /blur\(/i.test(raw)) {
        const value = Number.parseFloat(raw.replace(/^[^(]*\(/, ""));
        if (Number.isFinite(value) && value > 0) radius = value;
      }
      item._drawBackdropRaw = raw;
      item._drawBackdropTextPass = textPassOnly;
      item._drawBackdropRadius = radius;
      return radius;
    };
    const ensureItemDrawExtra = (item, textPassOnly, backdropRadius, legacyBackdrop) => {
      const flags = (skipBoxes ? 1 : 0) | (skipText ? 2 : 0) | (legacyBackdrop ? 4 : 0)
        | ((options.transparentClear && item.node === root) ? 8 : 0) | (textPassOnly ? 16 : 0);
      const chain = retryItemGroupChain(item);
      const range = item.range || null;
      const previous = item._drawExtra;
      if (previous && item._drawExtraFlags === flags
        && item._drawExtraAncestor === item.ancestorOpacity
        && item._drawExtraBackdrop === backdropRadius
        && item._drawExtraRange === range
        && item._drawExtraChain === chain) return previous;
      const extra = {
        skipBox: skipBoxes || textPassOnly || (options.transparentClear && item.node === root),
        skipText,
        ancestorOpacity: item.ancestorOpacity,
        skipOwnOpacity: true,
        groupChain: chain,
        backdrop: legacyBackdrop ? 0 : backdropRadius,
        range
      };
      item._drawExtra = extra;
      item._drawExtraFlags = flags;
      item._drawExtraAncestor = item.ancestorOpacity;
      item._drawExtraBackdrop = backdropRadius;
      item._drawExtraRange = range;
      item._drawExtraChain = chain;
      return extra;
    };
    const prepareItemDrawExtra = (item) => {
      if (!item || globalThis.__typoraDisableDrawStyleCache === true) return;
      prepareItemGroupChain(item);
      const textPassOnly = item._textPassOnly === true;
      const backdropRadius = itemBackdropRadius(item, textPassOnly);
      ensureItemDrawExtra(item, textPassOnly, backdropRadius, globalThis.__typoraDisableBackdropGroupOrder === true);
    };

    // ---- R3：文本计划/字形计划缓存（回退开关 __typoraDisableGlyphPlanCache） ----
    // 缓存只保存纯 JS 计划数据，不含 GL 状态；所有失效条件都来自完整键或显式版本：
    // font/spacing/fill/shadow/stroke/variant/rasterScale/metricsRev/行坐标/decorations/background-clip。
    const glyphPlanProbeOf = () => {
      const probe = globalThis.__typoraGlyphPlanProbe;
      return probe && typeof probe === "object" ? probe : null;
    };
    const bumpGlyphPlanProbe = (key, amount = 1) => {
      const probe = glyphPlanProbeOf();
      if (probe) probe[key] = (probe[key] || 0) + amount;
    };
    const finishGlyphPlanProbeMs = (key, start) => {
      const probe = glyphPlanProbeOf();
      if (probe) probe[key] = +((Number(probe[key]) || 0) + (performance.now() - start)).toFixed(3);
    };
    const GLYPH_STYLE_SNAPSHOT_FIELDS = [
      "color", "backgroundColor", "backgroundImage", "background", "backgroundClip", "WebkitBackgroundClip", "webkitBackgroundClip",
      "WebkitTextFillColor", "webkitTextFillColor", "textFillColor",
      "webkitTextStrokeWidth", "WebkitTextStrokeWidth", "webkitTextStrokeColor", "WebkitTextStrokeColor", "textStroke", "WebkitTextStroke",
      "textShadow", "textDecorationLine", "textDecoration", "textDecorationColor", "textDecorationThickness", "textUnderlineOffset",
      "textTransform", "fontFamily", "usedFontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch",
      "letterSpacing", "wordSpacing", "fontVariantNumeric", "fontFeatureSettings", "fontKerning",
      "direction", "writingMode", "textOrientation", "unicodeBidi", "lang", "opticalSizing", "variationSettings", "synthesis",
      "backgroundSize", "backgroundPosition", "backgroundRepeat", "backgroundOrigin"
    ];
    const GLYPH_LINE_SNAPSHOT_FIELDS = [
      "start", "end", "text", "x", "baseline", "width", "trueBaseline", "baselineIsHalf", "quantizedBaseline"
    ];

    const glyphStyleSnapshotValue = (value) => {
      if (value && typeof value === "object") {
        try { return "\u0000obj:" + JSON.stringify(value); } catch { return value; }
      }
      return value;
    };
    const captureGlyphStyleSnapshot = (style) => {
      const snapshot = {};
      for (let index = 0; index < GLYPH_STYLE_SNAPSHOT_FIELDS.length; index += 1) {
        const key = GLYPH_STYLE_SNAPSHOT_FIELDS[index];
        snapshot[key] = glyphStyleSnapshotValue(style[key]);
      }
      return snapshot;
    };
    const glyphStyleSnapshotMatches = (snapshot, style) => {
      for (let index = 0; index < GLYPH_STYLE_SNAPSHOT_FIELDS.length; index += 1) {
        const key = GLYPH_STYLE_SNAPSHOT_FIELDS[index];
        if (!Object.is(snapshot[key], glyphStyleSnapshotValue(style[key]))) return false;
      }
      return true;
    };
    const glyphValueKey = (value) => {
      const snap = glyphStyleSnapshotValue(value);
      return typeof snap === "string" ? snap : String(snap == null ? "" : snap);
    };
    const glyphStylePlanOf = (style) => {
      const source = style && typeof style === "object" ? style : {};
      const metricsRev = glyphPlanMetricsRev();
      const flags = (globalThis.__typoraDisableFontSignatureV2 === true ? 1 : 0)
        | (globalThis.__typoraDisableUsedFontFamily === true ? 2 : 0);
      let entry = glyphStyleCache.get(source);
      if (entry && entry.metricsRev === metricsRev && entry.flags === flags
        && glyphStyleSnapshotMatches(entry.snapshot, source)) {
        bumpGlyphPlanProbe("textKeyStyleHits");
        return entry;
      }
      const font = fontOf(source);
      const spacing = letterSpacingOf(source);
      const fill = textFillOf(source);
      const stroke = textStrokeOf(source);
      const shadow = textShadowOf(source);
      const variant = variantOf(source);
      const decoration = String(source.textDecorationLine || source.textDecoration || "none")
        + "|" + (source.textDecorationColor || source.color || "#000")
        + "|" + (source.textDecorationThickness || "")
        + "|" + (source.textUnderlineOffset || "");
      const backgroundKey = JSON.stringify([
        source.backgroundClip == null ? "" : String(source.backgroundClip),
        source.WebkitBackgroundClip == null ? "" : String(source.WebkitBackgroundClip),
        source.backgroundColor == null ? "" : String(source.backgroundColor),
        glyphValueKey(source.background),
        glyphValueKey(source.backgroundImage)
      ]);
      const shadowKey = shadow
        ? shadow.fill + "|" + shadow.x + "|" + shadow.y + "|" + shadow.blur : "none";
      const strokeKey = stroke ? stroke.width + "|" + stroke.color : "";
      const textPart = font + "|" + spacing + "|" + (variant ? variant.key : "") + "|" + fill + "|"
        + strokeKey + "|" + String(source.textShadow || "none") + "|" + shadowKey + "|"
        + decoration + "|bc:" + backgroundKey + "|tt:" + String(source.textTransform || "")
        + "|rev:" + metricsRev + "|fl:" + flags;
      entry = {
        font, spacing, fill, stroke, shadow, shadowStroke: null, variant, decoration, backgroundKey, textPart,
        textTransform: source.textTransform,
        metricsRev, flags,
        snapshot: captureGlyphStyleSnapshot(source)
      };
      glyphStyleCache.set(source, entry);
      bumpGlyphPlanProbe("textKeyStyleMisses");
      return entry;
    };
    const glyphLineKeyText = (line) => `${line.start}:${line.end}:${line.text == null ? "" : line.text}`
      + `:${line.x}:${line.baseline}:${line.width}`
      + `:${line.trueBaseline == null ? "" : line.trueBaseline}`
      + `:${line.baselineIsHalf == null ? "" : line.baselineIsHalf}`
      + `:${line.quantizedBaseline == null ? "" : line.quantizedBaseline}`
      + `:${Array.isArray(line.starts) ? line.starts.join(",") : ""}`;
    const captureGlyphLineSnapshot = (line) => {
      const snapshot = new Array(GLYPH_LINE_SNAPSHOT_FIELDS.length + 1);
      for (let index = 0; index < GLYPH_LINE_SNAPSHOT_FIELDS.length; index += 1) {
        snapshot[index] = line ? line[GLYPH_LINE_SNAPSHOT_FIELDS[index]] : undefined;
      }
      snapshot[GLYPH_LINE_SNAPSHOT_FIELDS.length] = line && Array.isArray(line.starts) ? line.starts.slice() : null;
      return snapshot;
    };
    const glyphLineSnapshotMatches = (snapshot, line) => {
      for (let index = 0; index < GLYPH_LINE_SNAPSHOT_FIELDS.length; index += 1) {
        if (!Object.is(snapshot[index], line ? line[GLYPH_LINE_SNAPSHOT_FIELDS[index]] : undefined)) return false;
      }
      const starts = line && Array.isArray(line.starts) ? line.starts : null;
      const previous = snapshot[GLYPH_LINE_SNAPSHOT_FIELDS.length];
      if (!starts || !previous) return starts === previous;
      if (starts.length !== previous.length) return false;
      for (let index = 0; index < starts.length; index += 1) if (!Object.is(previous[index], starts[index])) return false;
      return true;
    };
    const glyphLinesKeyOf = (node) => {
      if (!node || typeof node !== "object") return "";
      const lines = Array.isArray(node.lines) ? node.lines : [];
      const cached = glyphLinesCache.get(node);
      if (cached && cached.count === lines.length) {
        let same = true;
        for (let index = 0; index < lines.length; index += 1) {
          if (!glyphLineSnapshotMatches(cached.snapshots[index], lines[index])) { same = false; break; }
        }
        if (same) {
          cached.ref = lines;
          bumpGlyphPlanProbe("textKeyLinesHits");
          return cached.key;
        }
      }
      const key = lines.map((line) => glyphLineKeyText(line)).join("|");
      const snapshots = lines.map((line) => captureGlyphLineSnapshot(line));
      glyphLinesCache.set(node, { ref: lines, count: lines.length, key, snapshots });
      bumpGlyphPlanProbe("textKeyLinesMisses");
      return key;
    };
    // 关闭开关时走逐次原始解析，不复用任何 R3 缓存，确保与改前路径逐字节一致。
    const textKeyOfRaw = (style, node) => {
      const font = fontOf(style);
      const spacing = letterSpacingOf(style);
      const fill = textFillOf(style);
      const stroke = textStrokeOf(style);
      const own = ownTextOf(node);
      const lines = (node.lines || []).map((line) => glyphLineKeyText(line)).join("|");
      const decoration = String(style.textDecorationLine || style.textDecoration || "none")
        + "|" + (style.textDecorationColor || style.color || "#000")
        + "|" + (style.textDecorationThickness || "")
        + "|" + (style.textUnderlineOffset || "");
      return font + "|" + spacing + "|" + variantOf(style).key + "|" + fill + "|"
        + (stroke ? stroke.width + "|" + stroke.color : "") + "|" + own + "|"
        + String(style.textShadow || "none") + "|" + decoration + "|" + lines;
    };
    const glyphTextKeyOf = (stylePlan, node, knownOwn, rasterScale = 1) => {
      const probe = glyphPlanProbeOf();
      const t0 = probe ? performance.now() : 0;
      const own = knownOwn === undefined ? ownTextOf(node) : knownOwn;
      const linesKey = glyphLinesKeyOf(node);
      const key = stylePlan.textPart + "|" + own + "|" + linesKey + "|rs:" + rasterScale;
      if (probe) {
        probe.textKeyCalls = (probe.textKeyCalls || 0) + 1;
        probe.textKeyMs = +((Number(probe.textKeyMs) || 0) + (performance.now() - t0)).toFixed(3);
      }
      return key;
    };
    /**
     * 文字计划缓存键必须包含布局产出的行信息。screen 隐藏时 Rust 内核不给
     * 文本行（`lines=[]`），显示恢复后 `lines` 又回来；只按字体/原文算 key
     * 会让局部刷新早退，字形计划一直停在空数组，文字从此不画。
     */
    const textKeyOf = (style, node, rasterScale = 1) => {
      if (globalThis.__typoraDisableGlyphPlanCache === true) {
        const probe = glyphPlanProbeOf();
        const t0 = probe ? performance.now() : 0;
        const key = textKeyOfRaw(style, node) + "|rs:" + rasterScale;
        if (probe) {
          probe.textKeyCalls = (probe.textKeyCalls || 0) + 1;
          probe.textKeyBypass = (probe.textKeyBypass || 0) + 1;
          probe.textKeyMs = +((Number(probe.textKeyMs) || 0) + (performance.now() - t0)).toFixed(3);
        }
        return key;
      }
      return glyphTextKeyOf(glyphStylePlanOf(style), node, undefined, rasterScale);
    };
    const prepareGlyphLines = (stylePlan, lines, rasterScale) => {
      const probe = glyphPlanProbeOf();
      const opts = { scale: rasterScale };
      for (const line of lines) {
        atlas.prepare(stylePlan.font, stylePlan.spacing, line.text, stylePlan.fill, stylePlan.stroke, stylePlan.variant, opts);
        if (probe) probe.prepareCalls = (probe.prepareCalls || 0) + 1;
        if (stylePlan.shadow) {
          atlas.prepare(stylePlan.font, stylePlan.spacing, line.text, stylePlan.shadow.fill, stylePlan.shadowStroke, stylePlan.variant, opts);
          if (probe) probe.prepareCalls = (probe.prepareCalls || 0) + 1;
        }
      }
    };
    const ensureGlyphPlan = (style, stylePlan, node, own, key, rasterScale) => {
      const state = glyphNodeCache.get(node);
      if (state && state.planKey === key) {
        const lines = state.lines;
        const prepared = state.planEpoch === glyphPlanEpoch && state.planScale === rasterScale;
        if (!prepared) {
          prepareGlyphLines(stylePlan, lines, rasterScale);
          state.planScale = rasterScale;
          state.planEpoch = glyphPlanEpoch;
          state.glyphKey = null;
          state.glyphEpoch = -1;
        }
        bumpGlyphPlanProbe(prepared ? "planCacheHits" : "planCacheMisses");
        return { lines, rasterScale, hit: prepared };
      }
      const planned = [];
      for (const line of node.lines || []) {
        const raw = line.text != null ? String(line.text) : Array.from(own).slice(line.start, line.end).join("");
        const text = applyTextTransform(raw, stylePlan.textTransform);
        if (!text) continue;
        planned.push({ ...line, text });
      }
      prepareGlyphLines(stylePlan, planned, rasterScale);
      let next = state;
      if (!next) {
        next = {};
        glyphNodeCache.set(node, next);
      }
      next.planKey = key;
      next.planScale = rasterScale;
      next.planEpoch = glyphPlanEpoch;
      next.lines = planned;
      next.glyphKey = null;
      next.glyphEpoch = -1;
      bumpGlyphPlanProbe("planCacheMisses");
      return { lines: planned, rasterScale, hit: false };
    };
    const glyphPlanCacheKeyOf = (entry) => [
      entry.key,
      entry.font,
      entry.spacing,
      entry.fill,
      entry.stroke ? entry.stroke.width + "|" + entry.stroke.color : "",
      entry.shadow ? entry.shadow.fill + "|" + entry.shadow.x + "|" + entry.shadow.y + "|" + entry.shadow.blur : "",
      entry.variant ? entry.variant.key : "",
      entry.rasterScale || 1,
      glyphPlanMetricsRev(),
      glyphPlanEpoch
    ].join("\u0001");

    const collect = (node, clips, insideInline = false, insidePositioned = false, inheritedColor = "#000", inheritedOpacity = 1, parentWorld = IDENTITY, fixedGroup = null, groupChain = EMPTY_CHAIN) => {
      if (!isElement(node)) return;
      let style = styleOfNode(node);
      // display:none 的整棵子树都不画：子元素的 display 也救不回来。
      // 羊了个羊玩局时菜单/教程/结算有 130 个隐藏节点，跳过它们能省掉一次
      // 新增元素触发的全量收集中约三分之一的样式与几何工作。
      if (String(style.display || "block").trim() === "none") return;
      // styleOfNode 的结果是跨帧缓存的（cssStyleOf 的 WeakMap），不能原地写继承色。
      if (!style.color) style = { ...style, color: inheritedColor };
      const geometry = boxOf(node);
      const childColor = style.color;
      if (!geometry) return;
      // 变换沿祖先合成：子元素的坐标系已经落在父元素的变换里。
      let world = worldOf(style, geometry, parentWorld);
      const sticky = stickyTranslationOf(node);
      if (sticky.x || sticky.y) {
        world = compose(world, [1, 0, 0, 1, sticky.x, sticky.y]);
      }
      // opacity 是**整组**属性：祖先的 .42 要一路乘到子树（Chrome 先把子树画进离屏缓冲再整体压暗）。
      // 只在元素自己的盒上乘时，卡的背景看起来一样（单层 alpha 相乘等价），
      // 但里面的文字与徽标仍是全亮——锁定卡的文字因此差 119/255。
      const ownOpacity = opacityOf(style);
      const groupOpacity = inheritedOpacity * ownOpacity;
      // 组链（opacity 级别 + mask 级别，根→本节点）：绘制端按节点身份同步开合离屏组。
      // opacity 级别只在自身 <1 时新增（值取累计绝对值），mask 级别在有 mask 时新增。
      let chain = groupChain;
      if (ownOpacity < 1) chain = [...chain, { kind: "opacity", key: node, value: groupOpacity }];
      const maskDesc = maskDescriptorOf(node, style, geometry, world);
      if (maskDesc) chain = [...chain, { kind: "mask", key: node, mask: maskDesc }];
      // 视口裁剪：长列表/长网格会把大量元素排在屏幕外（400 张卡能排到 y=11731），
      // 逐帧解析+绘制它们纯属浪费。留 96px 余量给阴影/模糊/字形出挑。
      // 兼容层不支持页面滚动，所以「布局坐标在视口外」等于「看不见」。
      const CULL_MARGIN = 96;
      const onScreen = (() => {
        const [gx, gy, gw, gh] = geometry;
        const m = world;
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const px = gx + u * gw;
          const py = gy + v * gh;
          const qx = m[0] * px + m[2] * py + m[4];
          const qy = m[1] * px + m[3] * py + m[5];
          minX = Math.min(minX, qx); minY = Math.min(minY, qy);
          maxX = Math.max(maxX, qx); maxY = Math.max(maxY, qy);
        }
        return maxX >= -CULL_MARGIN && minX <= viewport.width + CULL_MARGIN
          && maxY >= -CULL_MARGIN && minY <= viewport.height + CULL_MARGIN;
      })();
      const visible = String(style.display || "block") !== "none"
        && String(style.visibility || "visible") !== "hidden"
        && groupOpacity > 0
        && geometry[2] > 0 && geometry[3] > 0
        && onScreen;
      const ownInline = String(style.display || "").includes("inline");
      // overflow 简写和 overflow-x/y 长写都算裁剪：`.list{overflow-y:auto}` 的
      // 计算样式可能只有 overflowY，没有 overflow 简写字段。
      const clipX = String(style.overflowX || style.overflow || "visible").trim().toLowerCase();
      const clipY = String(style.overflowY || style.overflow || "visible").trim().toLowerCase();
      const clipsOverflow = /^(hidden|clip|auto|scroll|overlay)$/.test(clipX)
        || /^(hidden|clip|auto|scroll|overlay)$/.test(clipY);
      // 祖先 clip-path 对子树无条件生效（不依赖 overflow）；无 overflow 时用 clipPathOnly
      // 条目，避免把 border-radius 误当子项裁剪。回退开关：__typoraDisableClipPathChain=true。
      const clipPathChain = !!style.clipPath && style.clipPath !== "none"
        && globalThis.__typoraDisableClipPathChain !== true
        && globalThis.__typoraDisableCssEffects !== true;
      const ownClip = clipsOverflow
        ? { rect: geometry, style, world }
        : (clipPathChain ? { rect: geometry, style, world, clipPathOnly: true } : null);
      const next = ownClip ? clips.concat([ownClip]) : clips;
      const contentBox = node.contentLayout
        ? [node.contentLayout.x, node.contentLayout.y, node.contentLayout.w, node.contentLayout.h]
        : geometry;
      const position = String(style.position || "").trim().toLowerCase();
      const ownFixed = position === "fixed";
      // Child boxes are needed before this element's own item is registered: a
      // negative-z-index positioned child (the usual `.btn::before { z-index:-1 }`
      // fill) must paint after this box but before this element's own inline text
      // and the rest of its in-flow content. Classifying up front lets the text
      // plan be split into a separate pass item.
      const kids = (node._children || node.children || []).filter(isElement);
      const kidStyles = new Map();
      for (const kid of kids) kidStyles.set(kid, styleOfNode(kid));
      const flow = kids.filter((kid) => !isPositioned(kidStyles.get(kid)));
      const positioned = kids.filter((kid) => isPositioned(kidStyles.get(kid)));
      positioned.sort((left, right) => (zValue(kidStyles.get(left)) - zValue(kidStyles.get(right))));
      const negativeZ = positioned.filter((kid) => zValue(kidStyles.get(kid)) < 0);
      const normalZ = positioned.filter((kid) => zValue(kidStyles.get(kid)) >= 0);
      // 绝对定位 + transform 的子树是一个独立合成单元：卡槽面板用
      // translateX(-50%) 居中，每次点牌只改一个格子；和工具栏同段时，
      // 首张牌要连带重建 30 个 item。只对有多层子树的“大块”切段：
      // 单节点浮层（hover 位移的小方块）切段反而增加绘制/失效边界。
      const childElements = (node._children || node.children || []).filter(isElement).length;
      const ownComposite = position === "absolute"
        && style.transform != null && String(style.transform).trim() !== "" && String(style.transform).trim() !== "none"
        && childElements >= 2;
      const group = ownFixed || ownComposite ? node : fixedGroup;
      let textPass = null;
      if (visible) {
        const domParent = node.parentElement || null;
        const domSiblings = domParent ? (domParent._children || domParent.children || null) : null;
        const domIndex = domSiblings && typeof domSiblings.indexOf === "function" ? domSiblings.indexOf(node) : -1;
        const item = {
          node, geometry, content: contentBox, style, clipChain: clips,
          transform: { matrix: world, origin: [0, 0] },
          // 把**本元素自己的** opacity 也算进组：CSS opacity 作用于整个子树，
          // 先画进离屏组再整体乘 alpha。只给子元素乘、元素自身另建 ownGroup
          // 会让组内背景先合到主缓冲，子元素再按 alpha 叠上去（会变亮）。
          ancestorOpacity: groupOpacity,
          groupChain: chain,
          inlineLevel: ownInline || insideInline,
          positioned: insidePositioned || isPositioned(style),
          // 同一个 fixed 子树放进同一段静态纹理：HUD 文本变化只重建 HUD 段，
          // 不会连带把整屏的进度条/工具栏/卡槽一起重画。
          fixedGroup: group,
          _domParent: domParent,
          _domIndex: domIndex,
          _guardComputed: node._computed || null,
          _guardAnimated: node._animatedStyle || null
        };
        items.push(item);
        itemByNode.set(node, item);
        syncRangeItem(item, style);
        prepareItemDrawExtra(item);
        const lines = Array.isArray(node.lines) ? node.lines : null;
        if (lines && lines.length) {
          if (globalThis.__typoraDisableGlyphPlanCache === true) {
            const probe = glyphPlanProbeOf();
            const t0 = probe ? performance.now() : 0;
            if (probe) probe.collectPlanCalls = (probe.collectPlanCalls || 0) + 1;
            const own = ownTextOf(node);
            const font = fontOf(style);
            const spacing = letterSpacingOf(style);
            const fill = textFillOf(style);
            const stroke = textStrokeOf(style);
            const shadow = textShadowOf(style);
            const shadowStroke = null;
            const variant = variantOf(style);
            const rasterScale = atlas.rasterScaleOf(font, world);
            const planned = [];
            for (const line of lines) {
              // 内核给的是**码点**下标；emoji 是代理对，按 UTF-16 下标切会少一个字
              // （「🔒 未解锁」显示成「🔒 未解」）。
              const raw = line.text != null ? String(line.text) : Array.from(own).slice(line.start, line.end).join("");
              const text = applyTextTransform(raw, style.textTransform);
              if (!text) continue;
              planned.push({ ...line, text });
            }
            const prepareOpts = { scale: rasterScale };
            for (const plannedLine of planned) {
              atlas.prepare(font, spacing, plannedLine.text, fill, stroke, variant, prepareOpts);
              if (probe) probe.prepareCalls = (probe.prepareCalls || 0) + 1;
              if (shadow) {
                atlas.prepare(font, spacing, plannedLine.text, shadow.fill, shadowStroke, variant, prepareOpts);
                if (probe) probe.prepareCalls = (probe.prepareCalls || 0) + 1;
              }
            }
            if (planned.length) {
              const entry = { item, font, spacing, variant, fill, stroke, shadow, shadowStroke, rasterScale, lines: planned, key: textKeyOf(style, node, rasterScale) };
              textPlan.push(entry);
              textByItem.set(item, entry);
            }
            if (probe) {
              probe.collectPlanBypass = (probe.collectPlanBypass || 0) + 1;
              probe.collectPlanMs = +((Number(probe.collectPlanMs) || 0) + (performance.now() - t0)).toFixed(3);
            }
          } else {
            const probe = glyphPlanProbeOf();
            const t0 = probe ? performance.now() : 0;
            const own = ownTextOf(node);
            const stylePlan = glyphStylePlanOf(style);
            const rasterScale = atlas.rasterScaleOf(stylePlan.font, world);
            const key = glyphTextKeyOf(stylePlan, node, own, rasterScale);
            const planInfo = ensureGlyphPlan(style, stylePlan, node, own, key, rasterScale);
            if (planInfo.lines.length) {
              const entry = {
                item, font: stylePlan.font, spacing: stylePlan.spacing, variant: stylePlan.variant,
                fill: stylePlan.fill, stroke: stylePlan.stroke, shadow: stylePlan.shadow,
                shadowStroke: stylePlan.shadowStroke, rasterScale: planInfo.rasterScale, lines: planInfo.lines, key
              };
              textPlan.push(entry);
              textByItem.set(item, entry);
            }
            if (probe) {
              probe.collectPlanCalls = (probe.collectPlanCalls || 0) + 1;
              if (planInfo.hit) probe.collectPlanHits = (probe.collectPlanHits || 0) + 1;
              else probe.collectPlanMisses = (probe.collectPlanMisses || 0) + 1;
              probe.collectPlanMs = +((Number(probe.collectPlanMs) || 0) + (performance.now() - t0)).toFixed(3);
            }
          }
        }
        // CSS paint order inside a stacking context: its own background/border,
        // then negative-z child stacking contexts, then its own inline content.
        // Keep the element's text in a second pass when negative-z children
        // exist, otherwise the fill pseudo paints over the label (the standard
        // `.btn::before { z-index:-1 }` pattern would lose its text).
        const ownText = textByItem.get(item);
        if (negativeZ.length && ownText) {
          textPass = { ...item, _textPassOnly: true };
          prepareItemDrawExtra(textPass);
          item._textPass = textPass;
          ownText.item = textPass;
          textByItem.delete(item);
          textByItem.set(textPass, ownText);
        }
      }
      if (scrollableStyle(style)) trackedScrollNodes.add(node);
      const scrollParent = scrollWorld(world, node, style);
      for (const kid of negativeZ) collect(kid, next, insideInline, true, childColor, groupOpacity, scrollParent, group, chain);
      if (textPass) items.push(textPass);
      for (const kid of flow) collect(kid, next, insideInline || ownInline, insidePositioned, childColor, groupOpacity, scrollParent, group, chain);
      for (const kid of normalZ) collect(kid, next, insideInline, true, childColor, groupOpacity, scrollParent, group, chain);
    };

    // 只有树真的脏了（或图集刚溢出）才重收清单；3D canvas 每帧更新但 UI 没脏时，
    // 直接复用上一帧的 items/textPlan，省掉整棵树的样式解析与文字规划。
    // treeDirty 由调用方（boot 的帧循环）传进来，避免每帧多走一遍整棵树。
    const treeDirty = options.treeDirty === undefined ? treeHasDirty(root) : options.treeDirty === true;
    const layoutDirty = options.layoutDirty === true;
    // 本帧需要每帧重画的项（动画/hover/换图的子树）。其余项走图层缓存。
    let liveItemsThisFrame = null;

    const fullCollect = () => {
      items = [];
      textPlan = [];
      itemByNode = new Map();
      textByItem = new Map();
      rangeWatch.clear();
      trackedScrollNodes.clear();
      collect(root, [], false, false, "#000", 1, IDENTITY);
      cachedItems = items;
      cachedTextPlan = textPlan;
      clearRuns();
    };

    /**
     * 局部重收：只重建给定 fixed 子树里的 item。
     *
     * 点牌时 HUD 数字/工具计数会重排，但布局只排了 .hud / .play-ui 两个 fixed
     * 子树；全量重收会把这 56 个可见节点连同隐藏页一起再算一遍（约 17ms）。
     * 这里把子树对应的 item 块替换掉，其余 item（菜单、按钮）原样复用。
     */
    const recollectScopes = (scopes) => {
      // A removed node is no longer reachable while walking any planned scope,
      // but its previously collected item can still sit between that scope's
      // cached items. A full collect removes such detached items and their layer
      // pixels; partial replacement would otherwise leave a visual ghost.
      const attachedToRoot = (node) => {
        let current = node;
        while (current && current !== root) current = current.parentElement;
        return current === root;
      };
      if (items.some((item) => !attachedToRoot(item.node))) {
        fullCollect();
        return;
      }
      const removed = new Set();
      for (const scope of scopes) {
        if (!scope || scope === root) { fullCollect(); return; }
        const nodes = new Set();
        const walk = (node) => {
          if (!isElement(node)) return;
          nodes.add(node);
          for (const kid of node._children || node.children || []) walk(kid);
        };
        walk(scope);
        // 子树已存在：原地更新 item 的几何/样式/文字，不重建整块。
        // 只有出现「新的可见节点」（飞牌浮层）才走下面的替换路径。
        let missingVisible = 0;
        const existing = [];
        for (const node of nodes) {
          const item = itemByNode.get(node);
          if (item) { existing.push(item); continue; }
          const geometry = boxOf(node);
          const style = styleOfNode(node);
          if (geometry && geometry[2] > 0 && geometry[3] > 0
            && String(style.display || "block") !== "none"
            && String(style.visibility || "visible") !== "hidden") missingVisible += 1;
        }
        if (!missingVisible && existing.length) {
          for (const item of existing) {
            item.geometry = boxOf(item.node) || item.geometry;
            item.content = item.node.contentLayout
              ? [item.node.contentLayout.x, item.node.contentLayout.y, item.node.contentLayout.w, item.node.contentLayout.h]
              : item.geometry;
            refreshItem(item);
            removed.add(item);
            const pass = item._textPass;
            if (pass) {
              pass.geometry = item.geometry;
              pass.content = item.content;
              refreshItem(pass);
              removed.add(pass);
            }
          }
          continue;
        }
        let start = -1;
        let end = -1;
        for (let index = 0; index < items.length; index += 1) {
          if (!nodes.has(items[index].node)) continue;
          if (start < 0) start = index;
          end = index + 1;
        }
        if (start < 0) {
          // 新浮层（飞牌/飘字）：直接追加在末尾，与它在 body 里的位置一致。
          start = items.length;
          end = items.length;
        } else {
          let count = 0;
          for (let index = start; index < end; index += 1) if (nodes.has(items[index].node)) count += 1;
          if (count !== end - start) { fullCollect(); return; }
          for (let index = start; index < end; index += 1) {
            const item = items[index];
            removed.add(item);
            if (itemByNode.get(item.node) === item) itemByNode.delete(item.node);
            const text = textByItem.get(item);
            if (text) {
              textByItem.delete(item);
              const at = textPlan.indexOf(text);
              if (at >= 0) textPlan.splice(at, 1);
            }
          }
          items.splice(start, end - start);
        }
        const outerItems = items;
        const outerPlan = textPlan;
        items = [];
        textPlan = [];
        const style = styleOfNode(scope);
        collect(scope, [], false, true, style.color || "#000", 1, IDENTITY);
        const added = items;
        const addedPlan = textPlan;
        items = outerItems;
        textPlan = outerPlan;
        for (const entry of addedPlan) textPlan.push(entry);
        if (added.length) items.splice(start, 0, ...added);
      }
      // 只丢掉包含被替换 item 的静态段，其他段继续复用。
      dropRunsContaining(removed);
      cachedItems = items;
      cachedTextPlan = textPlan;
    };

    /** 被裁掉的节点是否因为变换而进了视口（含 96px 余量）。 */
    const movedIntoViewport = (node) => {
      const geometry = boxOf(node);
      if (!geometry) return false;
      let parent = node.parentElement;
      let parentWorld = IDENTITY;
      while (parent) {
        const parentItem = itemByNode.get(parent);
        if (parentItem) { parentWorld = parentItem.transform.matrix; break; }
        parent = parent.parentElement;
      }
      const world = worldOf(styleOfNode(node), geometry, parentWorld);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const px = geometry[0] + u * geometry[2];
        const py = geometry[1] + v * geometry[3];
        const qx = world[0] * px + world[2] * py + world[4];
        const qy = world[1] * px + world[3] * py + world[5];
        minX = Math.min(minX, qx); minY = Math.min(minY, qy);
        maxX = Math.max(maxX, qx); maxY = Math.max(maxY, qy);
      }
      return maxX >= -96 && minX <= viewport.width + 96 && maxY >= -96 && minY <= viewport.height + 96;
    };

    // ---- Active-A：固定浮层出现/消失的严格局部生命周期（回退开关 __typoraDisableOverlayLocalRefresh） ----
    // 仅处理 root 直属、fixed/absolute、全新子树且绘制序仍在最后的单浮层；任意歧义回退 fullCollect。
    const overlayLocalRefreshEnabled = () => globalThis.__typoraDisableOverlayLocalRefresh !== true;
    const nodeInsideSubtree = (node, subtreeRoot) => {
      let cursor = node && node.nodeType === 3 ? node.parentElement : node;
      while (cursor) {
        if (cursor === subtreeRoot) return true;
        cursor = cursor.parentElement;
      }
      return false;
    };
    const subtreeElementNodes = (subtreeRoot) => {
      const set = new Set();
      if (!subtreeRoot) return set;
      const stack = [subtreeRoot];
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        if (isElement(node)) set.add(node);
        for (const kid of node._children || node.children || []) stack.push(kid);
      }
      return set;
    };
    const topRootChildOfNode = (node) => {
      let el = node && node.nodeType === 3 ? node.parentElement : node;
      if (!el || !isElement(el)) return null;
      while (el && el.parentElement && el.parentElement !== root) el = el.parentElement;
      return el && el.parentElement === root ? el : null;
    };
    const overlayVisibleBox = (node) => {
      if (!node || node.nodeType !== 1) return null;
      const style = styleOfNode(node);
      if (String(style.display || "block").trim() === "none") return null;
      if (String(style.visibility || "visible").trim() === "hidden") return null;
      if (!(opacityOf(style) > 0)) return null;
      const box = boxOf(node);
      if (!box || !(box[2] > 0) || !(box[3] > 0)) return null;
      return { style, box };
    };
    // 与 collect(root) 传给 root 子节点的参数同口径：局部收浮层子树时沿用 root 的 world/clips/color/opacity/group/chain。
    const rootChildCollectContext = () => {
      let rootStyle = styleOfNode(root);
      if (!rootStyle.color) rootStyle = { ...rootStyle, color: "#000" };
      const geometry = boxOf(root);
      if (!geometry) return null;
      let world = worldOf(rootStyle, geometry, IDENTITY);
      const sticky = stickyTranslationOf(root);
      if (sticky.x || sticky.y) world = compose(world, [1, 0, 0, 1, sticky.x, sticky.y]);
      const ownOpacity = opacityOf(rootStyle);
      const groupOpacity = ownOpacity;
      let chain = EMPTY_CHAIN;
      if (ownOpacity < 1) chain = [...chain, { kind: "opacity", key: root, value: groupOpacity }];
      const rootMask = maskDescriptorOf(root, rootStyle, geometry, world);
      if (rootMask) chain = [...chain, { kind: "mask", key: root, mask: rootMask }];
      const clipX = String(rootStyle.overflowX || rootStyle.overflow || "visible").trim().toLowerCase();
      const clipY = String(rootStyle.overflowY || rootStyle.overflow || "visible").trim().toLowerCase();
      const clipsOverflow = /^(hidden|clip|auto|scroll|overlay)$/.test(clipX)
        || /^(hidden|clip|auto|scroll|overlay)$/.test(clipY);
      const clipPathChain = !!rootStyle.clipPath && rootStyle.clipPath !== "none"
        && globalThis.__typoraDisableClipPathChain !== true
        && globalThis.__typoraDisableCssEffects !== true;
      const ownClip = clipsOverflow ? { rect: geometry, style: rootStyle, world }
        : (clipPathChain ? { rect: geometry, style: rootStyle, world, clipPathOnly: true } : null);
      const clips = ownClip ? [ownClip] : [];
      const position = String(rootStyle.position || "").trim().toLowerCase();
      const ownFixed = position === "fixed";
      const rootElementChildren = (root._children || root.children || []).filter(isElement).length;
      const ownComposite = position === "absolute"
        && rootStyle.transform != null && String(rootStyle.transform).trim() !== ""
        && String(rootStyle.transform).trim() !== "none"
        && rootElementChildren >= 2;
      return {
        clips,
        color: rootStyle.color,
        opacity: groupOpacity,
        world: scrollWorld(world, root, rootStyle),
        group: ownFixed || ownComposite ? root : null,
        chain
      };
    };
    const rollbackOverlayCollect = (addedItems) => {
      if (!Array.isArray(addedItems)) return;
      for (const item of addedItems) {
        if (!item) continue;
        if (itemByNode.get(item.node) === item) itemByNode.delete(item.node);
        if (textByItem.has(item)) textByItem.delete(item);
        rangeWatch.delete(item);
      }
    };
    // 出现路径：只从 missing source 推断全新 root 直属浮层；其他 missing 节点（如 scope 内新节点）不改既有 R1 路径。
    const planOverlayAppend = (tracked, layoutSourceNodes, scopes) => {
      if (!overlayLocalRefreshEnabled()) return { mode: "none" };
      if (!Array.isArray(tracked) || !Array.isArray(layoutSourceNodes)) return { mode: "none" };
      const missing = [];
      const seen = new Set();
      const noteMissing = (node) => {
        if (!node || seen.has(node)) return;
        seen.add(node);
        missing.push(node);
      };
      for (const node of tracked) {
        if (!node) continue;
        if (!isElement(node)) {
          if (node.nodeType !== 3) continue;
          const el = node.parentElement;
          if (el && !itemByNode.has(el)) noteMissing(node);
          continue;
        }
        if (!(node._paintSource || node._styleAffectedSource)) continue;
        let attached = node;
        while (attached && attached !== root) attached = attached.parentElement;
        if (attached !== root) continue;
        if (!itemByNode.has(node)) noteMissing(node);
      }
      for (const node of layoutSourceNodes) {
        if (!node) continue;
        const el = node.nodeType === 3 ? node.parentElement : node;
        if (el && !itemByNode.has(el)) noteMissing(node);
      }
      if (!missing.length) return { mode: "none" };
      const candidateMap = new Map();
      let sawOverlayCandidate = false;
      for (const node of missing) {
        const top = topRootChildOfNode(node);
        if (!top || itemByNode.has(top)) continue;
        const style = styleOfNode(top);
        const position = String(style.position || "").trim().toLowerCase();
        if (position !== "fixed" && position !== "absolute") continue;
        sawOverlayCandidate = true;
        let list = candidateMap.get(top);
        if (!list) { list = []; candidateMap.set(top, list); }
        list.push(node);
      }
      if (!sawOverlayCandidate) return { mode: "none" };
      if (candidateMap.size !== 1) return { mode: "invalid" }; // 多浮层/多个 root 候选
      const rootNode = candidateMap.keys().next().value;
      for (const node of missing) {
        if (!nodeInsideSubtree(node, rootNode)) return { mode: "invalid" }; // 有候选外缺失源
      }
      if (!Array.isArray(scopes) || scopes.length !== 0) return { mode: "invalid" };
      for (const node of layoutSourceNodes) {
        if (node && !nodeInsideSubtree(node, rootNode)) return { mode: "invalid" }; // 外部布局源变化
      }
      if (rootNode.nodeType !== 1 || rootNode.parentElement !== root) return { mode: "invalid" };
      const visible = overlayVisibleBox(rootNode);
      if (!visible) return { mode: "invalid" }; // 不得把无 item 的隐藏/零盒当可跳过
      const style = visible.style;
      const position = String(style.position || "").trim().toLowerCase();
      if (position !== "fixed" && position !== "absolute") return { mode: "invalid" };
      const subtree = subtreeElementNodes(rootNode);
      for (const element of subtree) {
        if (itemByNode.has(element)) return { mode: "invalid" }; // 已有后代 item
      }
      const rootKids = root._children || root.children || [];
      const rootIndex = rootKids.indexOf(rootNode);
      if (rootIndex < 0) return { mode: "invalid" };
      // 末尾：候选之后不能有会产出 item 的兄弟（隐藏/opacity:0 节点和空白文本不参与绘制）
      for (let index = rootIndex + 1; index < rootKids.length; index += 1) {
        const sibling = rootKids[index];
        if (!sibling) continue;
        if (sibling.nodeType === 3) {
          if (String(sibling.textContent || sibling.nodeValue || "").trim() !== "") return { mode: "invalid" };
          continue;
        }
        if (isElement(sibling) && overlayVisibleBox(sibling)) return { mode: "invalid" }; // 非末尾插入
      }
      // 叠放序：负 z 禁用；显式 z-index 仅当按 root normalZ 排序仍落在最后（如 toast z80 > 现有 20/1/0）才允许追加到末尾。
      const candidateZ = zValue(style);
      if (candidateZ < 0) return { mode: "invalid" };
      for (const element of subtree) {
        if (element === rootNode) continue;
        const elementStyle = styleOfNode(element);
        if (elementStyle && isPositioned(elementStyle) && zValue(elementStyle) !== 0) return { mode: "invalid" };
      }
      for (const item of items) {
        if (!item || !item.node) continue;
        const top = topRootChildOfNode(item.node);
        if (!top || top === rootNode || top.parentElement !== root) continue;
        const topStyle = item.node === top ? item.style : styleOfNode(top);
        if (!isPositioned(topStyle)) continue;
        const topZ = zValue(topStyle);
        if (topZ < 0) return { mode: "invalid" }; // 现有 root 负 z 牵涉层序，交回 fullCollect
        if (topZ > candidateZ) return { mode: "invalid" };
        if (topZ === candidateZ && rootKids.indexOf(top) > rootIndex) return { mode: "invalid" };
      }
      if (layoutSourceNodes.some((node) => node === root)) return { mode: "invalid" };
      return { mode: "append", rootNode, style, box: visible.box };
    };
    // 消失路径：单个已确认 root 直属 fixed/absolute 子树真删除/display(visibility/opacity) 隐藏；无 textPass
    const planOverlayRemoval = (scopes, layoutSourceNodes) => {
      if (!overlayLocalRefreshEnabled()) return null;
      const roots = [];
      const rootKids = root._children || root.children || [];
      for (const item of items) {
        if (!item || !item.node || item._textPassOnly) continue;
        if (!isElement(item.node)) continue;
        if (!(item._domParent === root || item.node.parentElement === root)) continue;
        const parent = item.node.parentElement;
        if (parent != null && parent !== root) continue; // 跨父 reparent 不走局部摘除
        const oldStyle = item.style || {};
        const oldPosition = String(oldStyle.position || "").trim().toLowerCase();
        if (oldPosition !== "fixed" && oldPosition !== "absolute") continue;
        let gone = false;
        if (parent == null) {
          if (rootKids.indexOf(item.node) >= 0) continue; // 仅清父指针但仍挂在 root 子表：交回 fullCollect
          gone = true;
        } else if (rootKids.indexOf(item.node) < 0) {
          gone = true;
        } else {
          const nextStyle = styleOfNode(item.node);
          const nextPosition = String(nextStyle.position || "").trim().toLowerCase();
          if (nextPosition !== oldPosition) continue; // 定位语义变化交回 fullCollect
          if (String(nextStyle.display || "block").trim() === "none"
            || String(nextStyle.visibility || "visible").trim() === "hidden"
            || !(opacityOf(nextStyle) > 0)) gone = true;
        }
        if (gone) roots.push(item);
      }
      if (roots.length !== 1) return null; // 多浮层同时消失/无候选仍回退现有路径
      const rootItem = roots[0];
      const rootNode = rootItem.node;
      const subtree = subtreeElementNodes(rootNode);
      const removed = new Set();
      for (const item of items) {
        if (!item || !item.node) continue;
        if (subtree.has(item.node) || nodeInsideSubtree(item.node, rootNode)) removed.add(item);
      }
      if (!removed.has(rootItem)) return null;
      for (const item of removed) {
        if (item._textPass || item._textPassOnly) return null; // textPass 子树回退 fullCollect
      }
      if (Array.isArray(scopes)) {
        for (const scope of scopes) {
          if (!scope || !nodeInsideSubtree(scope, rootNode)) return null;
        }
      }
      if (Array.isArray(layoutSourceNodes)) {
        for (const node of layoutSourceNodes) {
          if (node && !nodeInsideSubtree(node, rootNode)) return null;
        }
      }
      return { rootItem, rootNode, removed, subtree };
    };

    // ---- Active-B：scope 内同父连续新可见子树的严格批量插入（回退开关 __typoraDisableScopedMissingVisibleBatch） ----
    // 仅当全部 missing visible 落在唯一已定位 scope、同一父级、连续新根且无既有后代 item 时尝试；
    // 任何无法证明插入槽位/上下文/既有 item 稳定性的情况返回 null，交回现有整 scope recollectScopes。
    const scopedMissingVisibleBatchEnabled = () => globalThis.__typoraDisableScopedMissingVisibleBatch !== true;
    const batchPlanContainsNode = (plan, node) => {
      if (!plan || !node) return false;
      const el = node.nodeType === 3 ? node.parentElement : node;
      return !!el && plan.subtreeElements.has(el);
    };
    const collectChildContext = (parent, parentItem) => {
      if (!parent || !parentItem || parentItem.node !== parent || parentItem._textPassOnly) return null;
      if (!parentItem.transform || !parentItem.transform.matrix) return null;
      const style = parentItem.style;
      if (!style || !Array.isArray(parentItem.clipChain)) return null;
      const geometry = boxOf(parent);
      if (!geometry) return null;
      const world = parentItem.transform.matrix;
      const clipX = String(style.overflowX || style.overflow || "visible").trim().toLowerCase();
      const clipY = String(style.overflowY || style.overflow || "visible").trim().toLowerCase();
      const clipsOverflow = /^(hidden|clip|auto|scroll|overlay)$/.test(clipX)
        || /^(hidden|clip|auto|scroll|overlay)$/.test(clipY);
      const clipPathChain = !!style.clipPath && style.clipPath !== "none"
        && globalThis.__typoraDisableClipPathChain !== true
        && globalThis.__typoraDisableCssEffects !== true;
      const ownClip = clipsOverflow ? { rect: geometry, style, world }
        : (clipPathChain ? { rect: geometry, style, world, clipPathOnly: true } : null);
      const clips = ownClip ? parentItem.clipChain.concat([ownClip]) : parentItem.clipChain;
      return {
        clips,
        color: style.color || "#000",
        opacity: parentItem.ancestorOpacity,
        world: scrollWorld(world, parent, style),
        group: parentItem.fixedGroup,
        chain: parentItem.groupChain || EMPTY_CHAIN
      };
    };
    const incomingCollectFlags = (parent) => {
      const path = [];
      let cursor = parent;
      while (cursor && cursor !== root) {
        path.unshift(cursor);
        cursor = cursor.parentElement;
      }
      if (!cursor || cursor !== root || !path.length) return null;
      let insideInline = false;
      let insidePositioned = false;
      let prev = root;
      for (const node of path) {
        if (!isElement(node) || node.parentElement !== prev) return null;
        const nodeStyle = styleOfNode(node);
        if (isPositioned(nodeStyle)) {
          insidePositioned = true;
        } else {
          const prevStyle = styleOfNode(prev);
          if (String(prevStyle.display || "").includes("inline")) insideInline = true;
        }
        prev = node;
      }
      return { insideInline, insidePositioned };
    };
    const planScopedMissingVisibleBatch = (scopeScan, layoutSourceNodes, deltaStyleChangedItems, overlayRemovalActive, overlayAppendActive) => {
      if (!scopedMissingVisibleBatchEnabled()) return null;
      if (overlayRemovalActive || overlayAppendActive) return null;
      if (deltaRootExternalStyleChanged) return null;
      if (!Array.isArray(scopeScan) || !scopeScan.length) return null;
      const withMissing = scopeScan.filter((record) => record.missing.length > 0);
      if (withMissing.length !== 1) return null;
      const target = withMissing[0];
      const scope = target.scope;
      if (!scope || scope === root || !target.existing.length) return null;
      if (!isAttachedToRootNode(scope)) return null;
      const missingRecords = target.missing;
      const missingNodeSet = new Set();
      for (const record of missingRecords) {
        if (!record || !record.node || missingNodeSet.has(record.node)) return null;
        missingNodeSet.add(record.node);
      }
      if (!missingNodeSet.size || !Array.isArray(layoutSourceNodes)) return null;
      const rootSet = new Set();
      let parent = null;
      for (const record of missingRecords) {
        let top = record.node;
        if (!isElement(top) || !nodeInsideSubtree(top, scope)) return null;
        let steps = 0;
        while (true) {
          const par = top.parentElement;
          if (!par) return null;
          const parItem = itemByNode.get(par);
          if (parItem) {
            if (!isElement(par) || parItem.node !== par || parItem._textPassOnly) return null;
            if (par !== scope && !nodeInsideSubtree(par, scope)) return null;
            if (!parent) parent = par;
            else if (parent !== par) return null;
            if (top === par) return null;
            rootSet.add(top);
            break;
          }
          top = par;
          steps += 1;
          if (top === root || steps > 100000 || !isElement(top)) return null;
        }
      }
      if (!parent || !rootSet.size) return null;
      const parentItem = itemByNode.get(parent);
      if (!parentItem || parentItem.node !== parent || parentItem._textPassOnly) return null;
      const roots = Array.from(rootSet);
      for (const node of missingNodeSet) {
        let covered = false;
        for (const r of rootSet) if (nodeInsideSubtree(node, r)) { covered = true; break; }
        if (!covered) return null;
      }
      const parentKidsArray = parent._children || parent.children || [];
      const subtreeElements = new Set();
      for (const r of roots) {
        if (!isElement(r) || r.parentElement !== parent) return null;
        if (!parentKidsArray.includes(r)) return null;
        const rBox = boxOf(r);
        const rStyle = styleOfNode(r);
        if (!rBox || !(rBox[2] > 0) || !(rBox[3] > 0)) return null;
        if (String(rStyle.display || "block") === "none") return null;
        if (String(rStyle.visibility || "visible") === "hidden") return null;
        if (!(opacityOf(rStyle) > 0)) return null;
        const stack = [r];
        let guard = 0;
        while (stack.length) {
          const cur = stack.pop();
          guard += 1;
          if (guard > 100000 || !isElement(cur)) return null;
          if (subtreeElements.has(cur)) return null;
          subtreeElements.add(cur);
          if (itemByNode.has(cur)) return null; // 子树必须全新（无既有 item）
          for (const kid of cur._children || cur.children || []) {
            if (!isElement(kid)) continue;
            if (kid.parentElement !== cur) return null;
            stack.push(kid);
          }
        }
      }
      for (const node of missingNodeSet) if (!subtreeElements.has(node)) return null;
      for (const node of layoutSourceNodes) {
        if (!node) continue;
        const el = node.nodeType === 3 ? node.parentElement : node;
        if (!el || !subtreeElements.has(el)) return null; // 外部布局源不局部化
      }
      // 既有 scope item 的几何/content 必须与上一帧完全一致（任一变化整 scope 回退）。
      for (const record of scopeScan) {
        for (const item of record.existing) {
          if (!item || !item.node) return null;
          const box = item.node.layout;
          if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y)
            || !Number.isFinite(box.w) || !Number.isFinite(box.h)) return null;
          const g = item.geometry;
          if (!g || g[0] !== box.x || g[1] !== box.y || g[2] !== box.w || g[3] !== box.h) return null;
          const contentLayout = item.node.contentLayout;
          const c = item.content;
          if (contentLayout) {
            if (!c || c[0] !== contentLayout.x || c[1] !== contentLayout.y
              || c[2] !== contentLayout.w || c[3] !== contentLayout.h) return null;
          } else if (item.content !== item.geometry) return null;
        }
      }
      // parent / 祖先链 style 变化必须回退（collect 上下文取自缓存的 parentItem）。
      const changedStyleNodes = new Set();
      if (Array.isArray(deltaStyleChangedItems)) {
        for (const item of deltaStyleChangedItems) if (item && item.node) changedStyleNodes.add(item.node);
      }
      {
        let anc = parent;
        while (anc) {
          if (changedStyleNodes.has(anc)) return null;
          const ancItem = itemByNode.get(anc);
          if (!ancItem || ancItem.node !== anc || ancItem._textPassOnly) return null;
          if (renderStyleDiffers(ancItem.style, styleOfNode(anc))) return null;
          if (anc === root) break;
          anc = anc.parentElement;
        }
        if (!anc) return null;
      }
      // 收集排序与连续槽证明：negativeZ(z 稳定) -> flow(DOM) -> normalZ(z 稳定)。
      const kids = [];
      const kidStyles = new Map();
      for (const kid of parentKidsArray) {
        if (!isElement(kid)) continue;
        if (kid.parentElement !== parent) return null;
        kids.push(kid);
        kidStyles.set(kid, styleOfNode(kid));
      }
      const flow = [];
      const positioned = [];
      for (const kid of kids) {
        if (isPositioned(kidStyles.get(kid))) positioned.push(kid);
        else flow.push(kid);
      }
      positioned.sort((left, right) => zValue(kidStyles.get(left)) - zValue(kidStyles.get(right)));
      const negativeZ = [];
      const normalZ = [];
      for (const kid of positioned) {
        if (zValue(kidStyles.get(kid)) < 0) negativeZ.push(kid);
        else normalZ.push(kid);
      }
      const sortedKids = negativeZ.concat(flow, normalZ);
      const kidPos = new Map();
      for (let i = 0; i < kids.length; i += 1) kidPos.set(kids[i], i);
      const domPositions = [];
      for (const r of roots) {
        if (!kidPos.has(r)) return null;
        domPositions.push(kidPos.get(r));
      }
      domPositions.sort((a, b) => a - b);
      if (domPositions[domPositions.length - 1] - domPositions[0] + 1 !== domPositions.length) return null;
      const sortedPos = new Map();
      for (let i = 0; i < sortedKids.length; i += 1) sortedPos.set(sortedKids[i], i);
      const rootSorted = [];
      for (const r of roots) {
        if (!sortedPos.has(r)) return null;
        rootSorted.push(sortedPos.get(r));
      }
      const minSI = Math.min(...rootSorted);
      const maxSI = Math.max(...rootSorted);
      if (maxSI - minSI + 1 !== roots.length) return null;
      const runRoots = sortedKids.slice(minSI, maxSI + 1);
      for (const r of runRoots) if (!rootSet.has(r)) return null;
      const kindOf = new Map();
      for (const r of runRoots) {
        if (negativeZ.includes(r)) kindOf.set(r, "negativeZ");
        else if (flow.includes(r)) kindOf.set(r, "flow");
        else if (normalZ.includes(r)) kindOf.set(r, "normalZ");
        else return null;
      }
      const negCount = negativeZ.length;
      const parentTextPass = parentItem._textPass || null;
      if (parentTextPass && (parentTextPass.node !== parent || parentTextPass._textPassOnly !== true)) return null;
      let parentTextEntry = null;
      if (parentTextPass) {
        if (textByItem.has(parentItem)) return null;
        parentTextEntry = textByItem.get(parentTextPass) || null;
        if (!parentTextEntry) return null;
      } else if (textByItem.has(parentItem)) {
        parentTextEntry = textByItem.get(parentItem);
      }
      const addsNegative = runRoots.some((r) => kindOf.get(r) === "negativeZ");
      if (parentTextPass && minSI < negCount && maxSI + 1 > negCount) return null; // 跨 parent textPass 边界
      if (addsNegative && !parentTextPass && !!parentTextEntry) return null; // 新增 negativeZ 会新建 parent textPass
      const pIndex = items.indexOf(parentItem);
      if (pIndex < 0) return null;
      let blockEnd = pIndex + 1;
      while (blockEnd < items.length) {
        const it = items[blockEnd];
        if (!it || !it.node) return null;
        if (it.node === parent || nodeInsideSubtree(it.node, parent)) blockEnd += 1;
        else break;
      }
      const pBlock = items.slice(pIndex + 1, blockEnd);
      const TEXT_PASS_OWNER = { parentTextPass: true };
      const ownerOf = (it) => {
        if (!it || !it.node || it === parentItem) return undefined;
        if (it.node === parent) {
          return parentTextPass && it === parentTextPass && it._textPassOnly === true ? TEXT_PASS_OWNER : undefined;
        }
        let cur = it.node;
        let guard = 0;
        while (cur && cur !== parent) {
          if (cur.parentElement === parent) return kidStyles.has(cur) ? cur : undefined;
          cur = cur.parentElement;
          guard += 1;
          if (guard > 100000) return undefined;
        }
        return undefined;
      };
      const childCounts = new Map();
      const actualOwnerSeq = [];
      for (const it of pBlock) {
        const owner = ownerOf(it);
        if (owner === undefined) return null;
        childCounts.set(owner, (childCounts.get(owner) || 0) + 1);
        if (!actualOwnerSeq.length || actualOwnerSeq[actualOwnerSeq.length - 1] !== owner) actualOwnerSeq.push(owner);
      }
      const expectedOwnerSeq = [];
      for (const kid of negativeZ) if ((childCounts.get(kid) || 0) > 0) expectedOwnerSeq.push(kid);
      if (parentTextPass) expectedOwnerSeq.push(TEXT_PASS_OWNER);
      for (const kid of flow) if ((childCounts.get(kid) || 0) > 0) expectedOwnerSeq.push(kid);
      for (const kid of normalZ) if ((childCounts.get(kid) || 0) > 0) expectedOwnerSeq.push(kid);
      if (actualOwnerSeq.length !== expectedOwnerSeq.length) return null;
      for (let i = 0; i < expectedOwnerSeq.length; i += 1) if (actualOwnerSeq[i] !== expectedOwnerSeq[i]) return null;
      if (parentTextPass) {
        if ((childCounts.get(TEXT_PASS_OWNER) || 0) !== 1) return null;
      } else if (childCounts.has(TEXT_PASS_OWNER)) return null;
      let itemIndex = pIndex + 1;
      for (let i = 0; i < minSI; i += 1) {
        const kid = sortedKids[i];
        if (rootSet.has(kid)) return null;
        itemIndex += childCounts.get(kid) || 0;
      }
      if (minSI >= negCount && parentTextPass) itemIndex += 1;
      if (itemIndex < pIndex + 1 || itemIndex > blockEnd) return null;
      // textPlan（preorder）：父自身 entry 最先，各顺序子树的文本块连续；证明插入槽位。
      const itemPositions = new Map();
      for (let i = 0; i < items.length; i += 1) itemPositions.set(items[i], i);
      let regionStart = -1;
      let regionEnd = -1;
      let regionCount = 0;
      for (let k = 0; k < textPlan.length; k += 1) {
        const entry = textPlan[k];
        const it = entry && entry.item;
        if (!it || !it.node || !itemPositions.has(it)) return null;
        const node = it.node;
        if (node === parent || nodeInsideSubtree(node, parent)) {
          if (regionStart < 0) regionStart = k;
          regionEnd = k;
          regionCount += 1;
        }
      }
      if (regionStart >= 0 && regionEnd - regionStart + 1 !== regionCount) return null;
      let parentEntryIndex = -1;
      if (parentTextEntry) {
        parentEntryIndex = textPlan.indexOf(parentTextEntry);
        if (parentEntryIndex < 0 || parentEntryIndex !== regionStart) return null;
        if (parentTextEntry.item !== (parentTextPass || parentItem)) return null;
      }
      const afterKids = sortedKids.slice(maxSI + 1);
      let textIndex = -1;
      for (let k = 0; k < textPlan.length && textIndex < 0; k += 1) {
        const node = textPlan[k] && textPlan[k].item && textPlan[k].item.node;
        if (!node) return null;
        for (const kid of afterKids) {
          if (nodeInsideSubtree(node, kid)) { textIndex = k; break; }
        }
      }
      if (textIndex < 0) {
        textIndex = textPlan.length;
        for (let k = 0; k < textPlan.length; k += 1) {
          const pos = itemPositions.get(textPlan[k].item);
          if (pos === undefined) return null;
          if (pos >= blockEnd) { textIndex = k; break; }
        }
      }
      if (textIndex < 0 || textIndex > textPlan.length) return null;
      if (regionStart >= 0) {
        if (textIndex < regionStart || textIndex > regionEnd + 1) return null;
        if (parentTextEntry && textIndex <= parentEntryIndex) return null;
      }
      // 新增子根可能让 absolute+transform 的 parent 跨过 ownComposite 门槛（>=2 个元素子项）；
      // 这会把 parentItem.fixedGroup 从继承组切成自身组，必须交回整 scope 重收。
      const parentPosition = String(parentItem.style.position || "").trim().toLowerCase();
      const parentTransformRaw = parentItem.style.transform != null ? String(parentItem.style.transform).trim() : "";
      const parentOwnCompositeNow = parentPosition === "absolute" && parentTransformRaw !== "" && parentTransformRaw !== "none" && kids.length >= 2;
      const parentOwnGroupNow = parentPosition === "fixed" || parentOwnCompositeNow;
      if (parentOwnGroupNow !== (parentItem.fixedGroup === parent)) return null;
      const context = collectChildContext(parent, parentItem);
      if (!context) return null;
      const incoming = incomingCollectFlags(parent);
      if (!incoming) return null;
      const parentOwnInline = String(parentItem.style.display || "").includes("inline");
      const rootCalls = [];
      for (const rootNode of runRoots) {
        const kind = kindOf.get(rootNode);
        if (kind === "flow") {
          rootCalls.push({
            root: rootNode, kind,
            insideInline: incoming.insideInline || parentOwnInline,
            insidePositioned: incoming.insidePositioned
          });
        } else {
          rootCalls.push({ root: rootNode, kind, insideInline: incoming.insideInline, insidePositioned: true });
        }
      }
      return {
        scope, parent, parentItem, roots, runRoots, rootCalls, subtreeElements, missingNodeSet,
        itemIndex, textIndex, blockEnd, context, kindOf
      };
    };

    /**
     * 祖先的累计世界矩阵与透明度。
     *
     * 不能只看「父 item」：刷新路径里 item 的父链可能跳过没有 item 的祖先，
     * 卡槽这类无文字元素会因此丢掉 .tray-panel 的 translateX(-50%)，填充后的
     * 牌画到布局位置（整体右移半个面板）。这里沿真实 DOM 祖先链重算，与
     * collect 的递归口径一致，也不依赖某个祖先是否被视口裁掉。
     */
    const ancestryOf = (node) => {
      const ancestors = [];
      for (let parent = node.parentElement; parent; parent = parent.parentElement) ancestors.unshift(parent);
      let world = IDENTITY;
      let opacity = 1;
      const groupChain = [];
      for (const parent of ancestors) {
        const style = styleOfNode(parent);
        const own = opacityOf(style);
        opacity *= own;
        const geometry = boxOf(parent);
        if (geometry) world = worldOf(style, geometry, world);
        world = scrollWorld(world, parent, style);
        const sticky = stickyTranslationOf(parent);
        if (sticky.x || sticky.y) world = compose(world, [1, 0, 0, 1, sticky.x, sticky.y]);
        if (own < 1) groupChain.push({ kind: "opacity", key: parent, value: opacity });
        if (geometry) {
          const maskDesc = maskDescriptorOf(parent, style, geometry, world);
          if (maskDesc) groupChain.push({ kind: "mask", key: parent, mask: maskDesc });
        }
      }
      return { world, opacity, groupChain };
    };

    // 同一帧多次 refreshItem（一次 scoped 增量常刷新 3–7 个 item）时共享祖先链计算结果：
    // 祖先的 style/box/world/groupChain 在本帧内只算一次，后续 item 直接复用。
    const accumulatedAncestry = (node, cache) => {
      const cached = cache.get(node);
      if (cached) return cached;
      const parent = node.parentElement;
      const base = parent ? accumulatedAncestry(parent, cache) : null;
      const style = styleOfNode(node);
      const own = opacityOf(style);
      const opacity = (base ? base.opacity : 1) * own;
      let world = base ? base.world : IDENTITY;
      const geometry = boxOf(node);
      if (geometry) world = worldOf(style, geometry, world);
      world = scrollWorld(world, node, style);
      const sticky = stickyTranslationOf(node);
      if (sticky.x || sticky.y) world = compose(world, [1, 0, 0, 1, sticky.x, sticky.y]);
      let chain = base ? base.groupChain : [];
      if (own < 1) chain = [...chain, { kind: "opacity", key: node, value: opacity }];
      if (geometry) {
        const maskDesc = maskDescriptorOf(node, style, geometry, world);
        if (maskDesc) chain = [...chain, { kind: "mask", key: node, mask: maskDesc }];
      }
      const result = { world, opacity, groupChain: chain };
      cache.set(node, result);
      return result;
    };
    const ancestryOfCached = (node, cache) => {
      const parent = node.parentElement;
      if (!parent) return { world: IDENTITY, opacity: 1, groupChain: [] };
      return accumulatedAncestry(parent, cache);
    };

    // 只重算一个 item 的文字计划（使用当前 node.lines 与样式）；同宽文本快路径的专用刷新。
    const refreshTextPlan = (item, style) => {
      const node = item.node;
      const entry = textByItem.get(item);
      if (!entry) return;
      if (globalThis.__typoraDisableGlyphPlanCache === true) {
        const probe = glyphPlanProbeOf();
        const t0 = probe ? performance.now() : 0;
        const font = fontOf(style);
        const spacing = letterSpacingOf(style);
        const fill = textFillOf(style);
        const stroke = textStrokeOf(style);
        const shadow = textShadowOf(style);
        const shadowStroke = null;
        const variant = variantOf(style);
        const rasterScale = atlas.rasterScaleOf(font, item.transform && item.transform.matrix);
        const own = ownTextOf(node);
        const key = textKeyOf(style, node, rasterScale);
        if (probe) probe.refreshTextPlanCalls = (probe.refreshTextPlanCalls || 0) + 1;
        if (entry.key === key && entry.rasterScale === rasterScale) {
          if (probe) {
            probe.refreshTextPlanHits = (probe.refreshTextPlanHits || 0) + 1;
            probe.refreshTextPlanBypass = (probe.refreshTextPlanBypass || 0) + 1;
            probe.refreshTextPlanMs = +((Number(probe.refreshTextPlanMs) || 0) + (performance.now() - t0)).toFixed(3);
          }
          return; // 文字、样式与行盒都没变，字形计划直接复用
        }
        const planned = [];
        for (const line of node.lines || []) {
          const raw = line.text != null ? String(line.text) : Array.from(own).slice(line.start, line.end).join("");
          const text = applyTextTransform(raw, style.textTransform);
          if (!text) continue;
          planned.push({ ...line, text });
        }
        const prepareOpts = { scale: rasterScale };
        for (const plannedLine of planned) {
          atlas.prepare(font, spacing, plannedLine.text, fill, stroke, variant, prepareOpts);
          if (probe) probe.prepareCalls = (probe.prepareCalls || 0) + 1;
          if (shadow) {
            atlas.prepare(font, spacing, plannedLine.text, shadow.fill, shadowStroke, variant, prepareOpts);
            if (probe) probe.prepareCalls = (probe.prepareCalls || 0) + 1;
          }
        }
        entry.key = key;
        entry.font = font;
        entry.spacing = spacing;
        entry.variant = variant;
        entry.fill = fill;
        entry.stroke = stroke;
        entry.shadow = shadow;
        entry.shadowStroke = shadowStroke;
        entry.rasterScale = rasterScale;
        entry.lines = planned;
        item._glyphs = undefined;
        if (probe) {
          probe.refreshTextPlanMisses = (probe.refreshTextPlanMisses || 0) + 1;
          probe.refreshTextPlanBypass = (probe.refreshTextPlanBypass || 0) + 1;
          probe.refreshTextPlanMs = +((Number(probe.refreshTextPlanMs) || 0) + (performance.now() - t0)).toFixed(3);
        }
        return;
      }
      const probe = glyphPlanProbeOf();
      const t0 = probe ? performance.now() : 0;
      const stylePlan = glyphStylePlanOf(style);
      const own = ownTextOf(node);
      const rasterScale = atlas.rasterScaleOf(stylePlan.font, item.transform && item.transform.matrix);
      const key = glyphTextKeyOf(stylePlan, node, own, rasterScale);
      if (probe) probe.refreshTextPlanCalls = (probe.refreshTextPlanCalls || 0) + 1;
      if (entry.key === key && entry.rasterScale === rasterScale) {
        if (probe) {
          probe.refreshTextPlanHits = (probe.refreshTextPlanHits || 0) + 1;
          probe.refreshTextPlanMs = +((Number(probe.refreshTextPlanMs) || 0) + (performance.now() - t0)).toFixed(3);
        }
        return; // 文字、样式与行盒都没变，字形计划直接复用
      }
      const planInfo = ensureGlyphPlan(style, stylePlan, node, own, key, rasterScale);
      entry.key = key;
      entry.font = stylePlan.font;
      entry.spacing = stylePlan.spacing;
      entry.variant = stylePlan.variant;
      entry.fill = stylePlan.fill;
      entry.stroke = stylePlan.stroke;
      entry.shadow = stylePlan.shadow;
      entry.shadowStroke = stylePlan.shadowStroke;
      entry.rasterScale = planInfo.rasterScale;
      entry.lines = planInfo.lines;
      item._glyphs = undefined;
      if (probe) {
        probe.refreshTextPlanMisses = (probe.refreshTextPlanMisses || 0) + 1;
        probe.refreshTextPlanMs = +((Number(probe.refreshTextPlanMs) || 0) + (performance.now() - t0)).toFixed(3);
      }
    };

    // 只重算一个 item 的样式/世界矩阵/文字计划。
    const refreshItem = (item, ancestryCache = null) => {
      const node = item.node;
      const domParent = node.parentElement || null;
      const domSiblings = domParent ? (domParent._children || domParent.children || null) : null;
      item._domParent = domParent;
      item._domIndex = domSiblings && typeof domSiblings.indexOf === "function" ? domSiblings.indexOf(node) : -1;
      const style = styleOfNode(node);
      item.style = style;
      item._guardComputed = node._computed || null;
      item._guardAnimated = node._animatedStyle || null;
      const ancestry = ancestryCache ? ancestryOfCached(node, ancestryCache) : ancestryOf(node);
      let matrix = worldOf(style, item.geometry, ancestry.world);
      const sticky = stickyTranslationOf(node);
      if (sticky.x || sticky.y) matrix = compose(matrix, [1, 0, 0, 1, sticky.x, sticky.y]);
      item.transform = { matrix, origin: [0, 0] };
      syncRangeItem(item, style);
      item.ancestorOpacity = ancestry.opacity * opacityOf(style);
      // 组链与 collect 同口径重算：祖先级别在 ancestryOf 里，本元素级别在这里补。
      {
        let chain = ancestry.groupChain;
        const ownOpacity = opacityOf(style);
        if (ownOpacity < 1) chain = [...chain, { kind: "opacity", key: node, value: item.ancestorOpacity }];
        const maskDesc = maskDescriptorOf(node, style, item.geometry, matrix);
        if (maskDesc) chain = [...chain, { kind: "mask", key: node, mask: maskDesc }];
        item.groupChain = chain;
      }
      refreshTextPlan(item, style);
      prepareItemDrawExtra(item);
    };

    // A scoped layout frame only recollects the laid-out fixed subtrees. If the
    // same frame also carries paint-only sources outside those scopes (a button
    // hover while a HUD number reflows), those items would keep their previous
    // styles while their dirty flags are cleared at the end of the frame.
    const sourcesCoveredByScopes = (sources, scopes) => {
      if (!Array.isArray(sources) || !sources.length || !scopes.length) return false;
      const scopeSet = new Set(scopes);
      for (const source of sources) {
        if (!source) continue;
        let cursor = source.nodeType === 3 ? source.parentElement : source;
        let covered = false;
        while (cursor) {
          if (scopeSet.has(cursor)) { covered = true; break; }
          cursor = cursor.parentElement;
        }
        if (!covered) return false;
      }
      return true;
    };

    const sameBoxValue = (a, b) => {
      if (a === b) return true;
      if (!a || !b || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
      return true;
    };

    // R1 delta 局部刷新守卫：校验 item 的 display/position/visibility、DOM 可见项顺序、
    // scope 外几何/内容与根样式源；任何会破坏增量假设的变化都回退，由调用方决定
    // recollectScopes 或 fullCollect（仅真正无法局部刷新时才 clearRuns）。
    const normalizedStyleKeyword = (value, fallback) => {
      const text = value == null ? "" : String(value).trim().toLowerCase();
      return text || fallback;
    };
    const sameDisplayPosition = (oldStyle, newStyle) => {
      if (oldStyle === newStyle) return true;
      return normalizedStyleKeyword(oldStyle && oldStyle.display, "block")
          === normalizedStyleKeyword(newStyle && newStyle.display, "block")
        && normalizedStyleKeyword(oldStyle && oldStyle.position, "static")
          === normalizedStyleKeyword(newStyle && newStyle.position, "static");
    };
    const sameVisibility = (oldStyle, newStyle) => {
      if (oldStyle === newStyle) return true;
      return normalizedStyleKeyword(oldStyle && oldStyle.visibility, "visible")
        === normalizedStyleKeyword(newStyle && newStyle.visibility, "visible");
    };
    // 画面不读取的光标样式变化不触发 item 刷新（body.placing 等 class 切换只改 cursor）。
    const NON_RENDER_STYLE_KEYS = new Set(["cursor"]);
    const renderStyleDiffers = (oldStyle, newStyle) => {
      if (oldStyle === newStyle) return false;
      if (!oldStyle || !newStyle) return true;
      for (const key of Object.keys(oldStyle)) {
        if (NON_RENDER_STYLE_KEYS.has(key)) continue;
        if (oldStyle[key] !== newStyle[key]) return true;
      }
      for (const key of Object.keys(newStyle)) {
        if (NON_RENDER_STYLE_KEYS.has(key)) continue;
        if (oldStyle[key] !== newStyle[key]) return true;
      }
      return false;
    };
    const domStructureMatches = (item) => {
      const node = item && item.node;
      if (!node) return false;
      const parent = node.parentElement || null;
      if ((item._domParent || null) !== parent) return false;
      if (!parent) return item._domIndex === -1 || item._domIndex === undefined;
      const siblings = parent._children || parent.children || null;
      const index = siblings && typeof siblings.indexOf === "function" ? siblings.indexOf(node) : -1;
      return item._domIndex === index;
    };
    // 结构守卫：只有「已有可见 item 的父子关系或相对顺序」变化才需要 fullCollect。
    // display:none 的伪元素等不可见兄弟节点插入/删除只改绝对下标，不改变可见项顺序，
    // 属于惰性结构变化；这里推进下标快照，交给 scope missingVisible / 源刷新继续校验。
    const syncDomOrderIfPreserved = (ignored = null) => {
      for (const item of deltaStructureMismatches) {
        const node = item && item.node;
        if (!node) return false;
        if ((item._domParent || null) !== (node.parentElement || null)) return false;
      }
      const byParent = new Map();
      for (const item of items) {
        if (!item || !item.node || item._textPassOnly) continue;
        if (ignored && ignored.has(item)) continue;
        const node = item.node;
        const parent = node.parentElement || null;
        if (!parent) continue;
        const siblings = parent._children || parent.children || null;
        if (!siblings || typeof siblings.indexOf !== "function") return false;
        const index = siblings.indexOf(node);
        if (index < 0) return false;
        let list = byParent.get(parent);
        if (!list) { list = []; byParent.set(parent, list); }
        list.push({ item, index });
      }
      for (const list of byParent.values()) {
        if (list.length < 2) continue;
        const oldOrder = list.slice().sort((a, b) => (a.item._domIndex ?? -1) - (b.item._domIndex ?? -1));
        let previous = -1;
        for (const record of oldOrder) {
          if (record.index <= previous) return false;
          previous = record.index;
        }
      }
      for (const list of byParent.values()) {
        for (const record of list) {
          const item = record.item;
          item._domParent = item.node.parentElement || null;
          item._domIndex = record.index;
          const pass = item._textPass;
          if (pass) { pass._domParent = item._domParent; pass._domIndex = record.index; }
        }
      }
      return true;
    };

    const isAttachedToRootNode = (node) => {
      let current = node;
      while (current && current !== root) current = current.parentElement;
      return current === root;
    };

    const itemOfNodeWithAncestors = (node) => {
      let cursor = node;
      while (cursor) {
        if (isElement(cursor)) {
          const item = itemByNode.get(cursor);
          if (item) return item;
        }
        cursor = cursor.parentElement;
      }
      return null;
    };

    const addItemAndPass = (set, item) => {
      if (!item) return;
      set.add(item);
      if (item._textPass) set.add(item._textPass);
    };

    const incStack = [];
    const addSubtreeItems = (set, node) => {
      const kids = node._children || node.children;
      if (!kids || !kids.length) return;
      const stack = incStack;
      stack.length = 0;
      stack.push(node);
      while (stack.length) {
        const cur = stack.pop();
        for (const kid of cur._children || cur.children || []) {
          const kidItem = itemByNode.get(kid);
          if (kidItem) {
            set.add(kidItem);
            if (kidItem._textPass) set.add(kidItem._textPass);
          }
          stack.push(kid);
        }
      }
    };

    // B15 Gate 1 方案A：增量路径复用 scratch，避免每帧分配 Set/数组造成 GC 抖动；
    // previousLiveItems 记录上一帧 live 集，live 未变时无需重复扫描 runCache 做 dropRunsContaining(live)。
    const incLayoutSet = new Set();
    const incScopeSet = new Set();
    const incLive = new Set();
    const incFullRefresh = new Set();
    const incTextOnly = new Set();
    const incStaticChanged = new Set();
    const incLightText = new Set();
    const incPaintNodes = [];
    const incPaintItems = [];
    const incPaintTextOnly = [];
    const incPaintOwners = [];
    const incScopeRecords = [];
    const incScopeStack = [];
    const incLastSourceByScope = new Map();
    const incAncestryCache = new Map();
    let previousLiveItems = [];
    let deltaScopeGuardNeedsFull = false;
    let deltaRootPaintOnly = false;
    let deltaRootExternalStyleChanged = false;
    const deltaStructureMismatches = [];
    const deltaStyleChangedItems = [];

    /**
     * B15 Gate 1：局部布局帧的增量刷新（回退开关 __typoraDisableScopedIncrementalRefresh）。
     *
     * 旧 recollectScopes 对 scope 内全部 existing item 逐个 refreshItem + removed.add，
     * 且局部布局帧 liveItemsThisFrame 保持 null，导致静态段 14↔11 翻转、整段 run 缓存失效。
     * 这里：
     *  - 只对真正变化的 item（几何移动 / 布局源命中的 item）刷新并丢弃其所在静态段；
     *  - 未变 item 保留对象身份、几何与所在静态段；
     *  - 纯绘制源（tracked paintSources 中非布局源）沿用 treeDirty 分支语义（live/fullRefresh/textOnly）；
     *    同一 layout scope 内多个纯绘制源同时变化（圣水进位帧两条 --p 条）时，只让最后一个源进入 live，
     *    其余源静态刷新并丢段——live 不膨胀（2 不扩成 4）、seg 不翻转（14 不扩成 16），
     *    下一帧（仅最后源仍是源）分段与缓存完全一致、次帧零重建。
     *  - 布局源命中但几何/样式均未变的 item 只 refreshTextPlan（轻量刷新），几何移动才 full refreshItem。
     * 返回 null 表示不满足安全条件，调用方回退旧路径（与旧实现逐字节等价）。
     */

    // ---- Active-C：手牌复合结构事务局部化（回退开关 __typoraDisableHandCompositeRefresh） ----
    // 仅接受 boot 定位到同一 scope + 明确父集、detached 旧子树清理、deploy-hint 同类
    // out-of-flow 子树同步 display:none、scope 内几何/样式一次精确 collect(scope) 原子覆盖；
    // 任一条件不满足交回现有 detached 守卫走 fullCollect。
    const handCompositeRefreshEnabled = () => globalThis.__typoraDisableHandCompositeRefresh !== true;
    const handCompositeOptions = () => {
      if (!handCompositeRefreshEnabled()) return null;
      const raw = options && options.handComposite;
      if (!raw || !raw.scope || !Array.isArray(raw.parents)) return null;
      return raw;
    };
    const planHandCompositeTransaction = (candidate, scopes, tracked, layoutSourceNodes, overlayRemovalActive, overlayAppendActive) => {
      if (!candidate || !handCompositeRefreshEnabled()) return null;
      if (overlayRemovalActive || overlayAppendActive) return null;
      const scope = candidate.scope;
      if (!isElement(scope) || scope === root || !isAttachedToRootNode(scope)) return null;
      const scopeItem = itemByNode.get(scope);
      if (!scopeItem || scopeItem.node !== scope || scopeItem._textPassOnly) return null;
      const parentSet = new Set();
      for (const p of candidate.parents) {
        if (!isElement(p) || p === root || !isAttachedToRootNode(p)) return null;
        if (p !== scope && !nodeInsideSubtree(p, scope)) return null;
        parentSet.add(p);
      }
      if (!parentSet.size) return null;
      if (!Array.isArray(layoutSourceNodes) || !Array.isArray(scopes)) return null;
      for (const node of layoutSourceNodes) {
        if (!node) continue;
        const el = node.nodeType === 3 ? node.parentElement : node;
        if (!el || !(el === scope || nodeInsideSubtree(el, scope))) return null;
      }
      for (const s of scopes) {
        if (!s) return null;
        if (s === scope || nodeInsideSubtree(s, scope) || nodeInsideSubtree(scope, s)) continue;
        return null;
      }
      const scopeParent = scope.parentElement;
      if (!scopeParent) return null;
      const parentItem = itemByNode.get(scopeParent);
      if (!parentItem || parentItem.node !== scopeParent || parentItem._textPassOnly || !isAttachedToRootNode(scopeParent)) return null;
      let anc = scopeParent;
      let ancGuard = 0;
      while (anc) {
        if (++ancGuard > 100000) return null;
        const ancItem = itemByNode.get(anc);
        if (!ancItem || ancItem.node !== anc || ancItem._textPassOnly || !isAttachedToRootNode(anc)) return null;
        const ancStyle = styleOfNode(anc);
        if (renderStyleDiffers(ancItem.style, ancStyle)) return null;
        if (!sameDisplayPosition(ancItem.style, ancStyle) || !sameVisibility(ancItem.style, ancStyle)) return null;
        const ab = anc.layout;
        const ag = ancItem.geometry;
        if (!ab || !ag || !Number.isFinite(ab.x) || !Number.isFinite(ab.y)
          || !Number.isFinite(ab.w) || !Number.isFinite(ab.h)
          || ag[0] !== ab.x || ag[1] !== ab.y || ag[2] !== ab.w || ag[3] !== ab.h) return null;
        const acl = anc.contentLayout;
        const ac = ancItem.content;
        if (acl) {
          if (!ac || ac[0] !== acl.x || ac[1] !== acl.y || ac[2] !== acl.w || ac[3] !== acl.h) return null;
        } else if (ancItem.content !== ancItem.geometry) return null;
        if (anc === root) break;
        anc = anc.parentElement;
      }
      if (!anc) return null;
      const context = collectChildContext(scopeParent, parentItem);
      if (!context) return null;
      const incoming = incomingCollectFlags(scopeParent);
      if (!incoming) return null;
      const scopeStyleNow = styleOfNode(scope);
      const scopePositioned = isPositioned(scopeStyleNow);
      let insideInline;
      let insidePositioned;
      if (scopePositioned) {
        insideInline = incoming.insideInline;
        insidePositioned = true;
      } else {
        insideInline = incoming.insideInline || String(parentItem.style.display || "").includes("inline");
        insidePositioned = incoming.insidePositioned;
      }
      const removedItems = new Set();
      const detachedItems = [];
      for (const item of items) {
        if (!item || !item.node) continue;
        const attached = isAttachedToRootNode(item.node);
        const inside = item.node === scope || nodeInsideSubtree(item.node, scope);
        if (inside) removedItems.add(item);
        if (!attached) detachedItems.push(item);
      }
      if (!detachedItems.length) return null;
      for (const item of detachedItems) {
        removedItems.add(item);
        let top = item.node;
        if (!isElement(top)) return null;
        let topGuard = 0;
        while (top.parentElement && !isAttachedToRootNode(top.parentElement)) {
          top = top.parentElement;
          if (!isElement(top) || ++topGuard > 100000) return null;
        }
        if (top.parentElement) return null;
        const topItem = itemByNode.get(top);
        if (!topItem || topItem._textPassOnly) return null;
        const oldParent = topItem._domParent;
        if (!oldParent || !isElement(oldParent) || !isAttachedToRootNode(oldParent)) return null;
        if (!parentSet.has(oldParent)) return null;
        if (oldParent !== scope && !nodeInsideSubtree(oldParent, scope)) return null;
      }
      const newRoots = [];
      for (const p of parentSet) {
        const pItem = itemByNode.get(p);
        if (!pItem || pItem.node !== p || pItem._textPassOnly || !isAttachedToRootNode(p)) return null;
        for (const kid of p._children || p.children || []) {
          if (!isElement(kid) || kid.parentElement !== p) return null;
          if (itemByNode.has(kid)) continue;
          newRoots.push(kid);
          const st = [kid];
          let g3 = 0;
          while (st.length) {
            const cur = st.pop();
            if (++g3 > 100000 || !isElement(cur)) return null;
            if (itemByNode.has(cur)) return null;
            for (const k2 of cur._children || cur.children || []) {
              if (!isElement(k2)) continue;
              if (k2.parentElement !== cur) return null;
              st.push(k2);
            }
          }
        }
      }
      if (!newRoots.length) return null;
      {
        const st = [scope];
        let g4 = 0;
        while (st.length) {
          const el = st.pop();
          if (!isElement(el) || ++g4 > 100000) return null;
          if (el !== scope && !itemByNode.has(el)) {
            let covered = false;
            for (const r of newRoots) if (nodeInsideSubtree(el, r)) { covered = true; break; }
            if (!covered) {
              const eb = boxOf(el);
              const es = styleOfNode(el);
              const nonCollectible = !eb || !(eb[2] > 0) || !(eb[3] > 0)
                || String(es.display || "block") === "none"
                || String(es.visibility || "visible") === "hidden"
                || !(opacityOf(es) > 0);
              if (!nonCollectible) return null;
            }
          }
          for (const k of el._children || el.children || []) {
            if (!isElement(k)) continue;
            if (k.parentElement !== el) return null;
            st.push(k);
          }
        }
      }
      const attachedOldItems = [];
      for (const item of removedItems) {
        if (!item || !item.node) continue;
        if (isAttachedToRootNode(item.node) && (item.node === scope || nodeInsideSubtree(item.node, scope))) attachedOldItems.push(item);
      }
      const isDisplayNoneNode = (el) => {
        if (!el || !isElement(el)) return false;
        return String(styleOfNode(el).display || "block") === "none";
      };
      const hiddenRootItems = [];
      for (const item of attachedOldItems) {
        const el = item.node;
        if (item !== itemByNode.get(el)) continue;
        if (!isDisplayNoneNode(el)) continue;
        let topHidden = el;
        let cursor = el.parentElement;
        while (cursor) {
          if (cursor === scope || nodeInsideSubtree(cursor, scope)) {
            if (isDisplayNoneNode(cursor)) topHidden = cursor;
            else break;
          } else break;
          cursor = cursor.parentElement;
        }
        if (topHidden !== el) continue;
        if (el === scope) return null;
        const oldStyle = item.style || {};
        const curStyle = styleOfNode(el);
        const oldPos = String(oldStyle.position || "static").trim().toLowerCase();
        const curPos = String(curStyle.position || "static").trim().toLowerCase();
        if (oldPos !== curPos || (curPos !== "absolute" && curPos !== "fixed")) return null;
        if (!sameVisibility(oldStyle, curStyle)) return null;
        if (String(oldStyle.display || "block") === "none") return null;
        const parentEl = el.parentElement;
        if (!parentEl) return null;
        if (parentEl !== scope && !nodeInsideSubtree(parentEl, scope)) return null;
        const parentOldItem = itemByNode.get(parentEl);
        if (parentOldItem) {
          const pb = parentEl.layout;
          const pg = parentOldItem.geometry;
          if (!pb || !pg || pg[0] !== pb.x || pg[1] !== pb.y || pg[2] !== pb.w || pg[3] !== pb.h) return null;
          const pcl = parentEl.contentLayout;
          const pc = parentOldItem.content;
          if (pcl) {
            if (!pc || pc[0] !== pcl.x || pc[1] !== pcl.y || pc[2] !== pcl.w || pc[3] !== pcl.h) return null;
          } else if (parentOldItem.content !== parentOldItem.geometry) return null;
        }
        for (const sib of parentEl._children || parentEl.children || []) {
          if (!isElement(sib) || sib === el) continue;
          const sibItem = itemByNode.get(sib);
          if (!sibItem || sibItem._textPassOnly) continue;
          const sb = sib.layout;
          const sg = sibItem.geometry;
          if (!sb || !sg || sg[0] !== sb.x || sg[1] !== sb.y || sg[2] !== sb.w || sg[3] !== sb.h) return null;
          const scl = sib.contentLayout;
          const sc = sibItem.content;
          if (scl) {
            if (!sc || sc[0] !== scl.x || sc[1] !== scl.y || sc[2] !== scl.w || sc[3] !== scl.h) return null;
          } else if (sibItem.content !== sibItem.geometry) return null;
        }
        hiddenRootItems.push({ item, node: el });
      }
      if (!hiddenRootItems.length) return null;
      const hiddenRootNodeSet = new Set(hiddenRootItems.map((h) => h.node));
      const isUnderHiddenRoot = (node) => {
        for (const r of hiddenRootNodeSet) if (node === r || nodeInsideSubtree(node, r)) return true;
        return false;
      };
      const mustSurviveNodes = new Set();
      for (const item of attachedOldItems) {
        if (!item || !item.node) continue;
        const el = item.node;
        if (isUnderHiddenRoot(el)) continue;
        const oldStyle = item.style || {};
        const curStyle = styleOfNode(el);
        if (!sameDisplayPosition(oldStyle, curStyle) || !sameVisibility(oldStyle, curStyle)) return null;
        if (item === itemByNode.get(el)) mustSurviveNodes.add(el);
      }
      for (const item of items) {
        if (!item || !item.node) continue;
        if (removedItems.has(item)) continue;
        const node = item.node;
        if (!isElement(node) || !isAttachedToRootNode(node)) return null;
        if ((item._domParent || null) !== (node.parentElement || null)) return null;
        const curStyle = styleOfNode(node);
        if (renderStyleDiffers(item.style, curStyle)) return null;
        if (!sameDisplayPosition(item.style, curStyle) || !sameVisibility(item.style, curStyle)) return null;
        const b = node.layout;
        const g = item.geometry;
        if (!b || !g || !Number.isFinite(b.x) || !Number.isFinite(b.y)
          || !Number.isFinite(b.w) || !Number.isFinite(b.h)
          || g[0] !== b.x || g[1] !== b.y || g[2] !== b.w || g[3] !== b.h) return null;
        const cl = node.contentLayout;
        const c = item.content;
        if (cl) {
          if (!c || c[0] !== cl.x || c[1] !== cl.y || c[2] !== cl.w || c[3] !== cl.h) return null;
        } else if (item.content !== item.geometry) return null;
      }
      {
        const st = [root];
        while (st.length) {
          const el = st.pop();
          if (!isElement(el)) continue;
          const insideScope = el === scope || nodeInsideSubtree(el, scope);
          if (!insideScope && !itemByNode.has(el)) {
            const b = boxOf(el);
            if (b && b[2] > 0 && b[3] > 0) {
              const stNow = styleOfNode(el);
              if (String(stNow.display || "block") !== "none"
                && String(stNow.visibility || "visible") !== "hidden") {
                let op = 1;
                for (let p = el; p; p = p.parentElement) {
                  op *= opacityOf(styleOfNode(p));
                  if (op <= 0) break;
                }
                if (op > 0) return null;
              }
            }
          }
          for (const k of el._children || el.children || []) st.push(k);
        }
      }
      for (const node of tracked) {
        if (!node) continue;
        const el = node.nodeType === 3 ? node.parentElement : node;
        if (el && (el === scope || nodeInsideSubtree(el, scope))) continue;
        if (!isAttachedToRootNode(node)) {
          const item = el ? itemByNode.get(el) : null;
          if (item && !removedItems.has(item)) return null;
          continue;
        }
        if (node.nodeType === 3) {
          if (!isElement(el) || !itemByNode.has(el)) return null;
          continue;
        }
        if (!isElement(node)) return null;
        if (!(node._paintSource || node._styleAffectedSource)) continue;
        const item = itemByNode.get(node);
        if (!item) {
          const b = boxOf(node);
          const st = styleOfNode(node);
          const hiddenNow = !b || !(b[2] > 0) || !(b[3] > 0)
            || String(st.display || "block") === "none"
            || String(st.visibility || "visible") === "hidden"
            || !(opacityOf(st) > 0);
          if (!hiddenNow) return null;
          let ancestorHidden = false;
          for (let p = node.parentElement; p; p = p.parentElement) {
            const ps = styleOfNode(p);
            if (String(ps.display || "block") === "none" || !(opacityOf(ps) > 0)) { ancestorHidden = true; break; }
            if (p === root) break;
          }
          if (!ancestorHidden && b && b[2] > 0 && b[3] > 0) return null;
          continue;
        }
        if (item.node !== node || item._textPassOnly) return null;
        if (node === root) {
          if (node.dirty && node.dirty.layout) return null;
          continue;
        }
        if (node.dirty && node.dirty.layout) return null;
        const stNow = styleOfNode(node);
        if (renderStyleDiffers(item.style, stNow)) return null;
        if (String(stNow.display || "block") === "none" || String(stNow.visibility || "visible") === "hidden") return null;
        if (!item.positioned && isPositioned(stNow)) return null;
      }
      let textStart = -1;
      let textEnd = -1;
      let textCount = 0;
      for (let k = 0; k < textPlan.length; k += 1) {
        const entry = textPlan[k];
        const it = entry && entry.item;
        if (it && removedItems.has(it)) {
          if (textStart < 0) textStart = k;
          textEnd = k;
          textCount += 1;
        }
      }
      if (textStart >= 0) {
        if (textEnd - textStart + 1 !== textCount) return null;
        for (let k = textStart; k <= textEnd; k += 1) if (!textPlan[k] || !removedItems.has(textPlan[k].item)) return null;
      }
      let blockStart = -1;
      let blockEnd = -1;
      let blockCount = 0;
      for (let i = 0; i < items.length; i += 1) {
        if (removedItems.has(items[i])) {
          if (blockStart < 0) blockStart = i;
          blockEnd = i + 1;
          blockCount += 1;
        }
      }
      if (blockStart < 0 || blockCount !== removedItems.size) return null;
      if (blockEnd - blockStart !== blockCount) return null;
      if (textStart >= 0) {
        let mapped = 0;
        for (const item of removedItems) if (textByItem.has(item)) mapped += 1;
        if (mapped > textCount) return null;
      }
      const oldTextPassNodes = new Set();
      for (const item of removedItems) {
        if (item._textPass || item._textPassOnly) oldTextPassNodes.add(item.node);
      }
      return {
        scope, scopeItem, parent: scopeParent, parentItem, parentSet, newRoots,
        removedItems, attachedOldItems, detachedItems, hiddenRootItems,
        mustSurviveNodes, context, insideInline, insidePositioned,
        blockStart, blockCount, blockEnd, textStart, textCount, textEnd,
        oldTextPassNodes
      };
    };
    const recollectScopedIncremental = (scopes, tracked, layoutSourceNodes, deltaGuard = false) => {
      const probe = globalThis.__typoraScopedRefreshProbe;
      const probeT0 = probe ? performance.now() : 0;
      if (deltaGuard) {
        deltaScopeGuardNeedsFull = false;
        deltaRootPaintOnly = false;
        deltaRootExternalStyleChanged = false;
        deltaStructureMismatches.length = 0;
        deltaStyleChangedItems.length = 0;
      }
      if (!Array.isArray(tracked) || !tracked.length) {
        if (deltaGuard) deltaScopeGuardNeedsFull = true;
        return null;
      }
      if (!Array.isArray(layoutSourceNodes)) {
        if (deltaGuard) deltaScopeGuardNeedsFull = true;
        return null;
      }
      const overlayRemoval = deltaGuard ? planOverlayRemoval(scopes, layoutSourceNodes) : null;
      const overlayAppendPlan = deltaGuard ? planOverlayAppend(tracked, layoutSourceNodes, scopes) : { mode: "none" };
      const overlayAppend = overlayAppendPlan.mode === "append" ? overlayAppendPlan : null;
      const handTxCandidate = deltaGuard ? handCompositeOptions() : null;
      const handTx = deltaGuard && handTxCandidate
        ? planHandCompositeTransaction(handTxCandidate, scopes, tracked, layoutSourceNodes, !!overlayRemoval, !!overlayAppend)
        : null;
      if (deltaGuard && !handTx && (overlayAppendPlan.mode === "invalid"
        || (overlayRemoval && overlayAppendPlan.mode !== "none"))) {
        deltaScopeGuardNeedsFull = true;
        return null;
      }
      if (handTx) scopes = [];
      const probeAttachStart = probe ? performance.now() : 0;
      if (items.some((item) => !isAttachedToRootNode(item.node)
        && !(overlayRemoval && overlayRemoval.removed.has(item))
        && !(handTx && handTx.removedItems.has(item)))) {
        if (deltaGuard) deltaScopeGuardNeedsFull = true;
        return null;
      }
      if (deltaGuard) {
        for (const item of items) {
          if (overlayRemoval && overlayRemoval.removed.has(item)) continue;
          if (handTx && handTx.removedItems.has(item)) continue;
          if (item && !domStructureMatches(item)) deltaStructureMismatches.push(item);
        }
        if (deltaStructureMismatches.length && !syncDomOrderIfPreserved(handTx ? handTx.removedItems : null)) {
          deltaScopeGuardNeedsFull = true;
          return null;
        }
        deltaStructureMismatches.length = 0;
      }
      const probeAttachEnd = probe ? performance.now() : 0;
      incLayoutSet.clear();
      for (const node of layoutSourceNodes) {
        if (!node) continue;
        if (overlayRemoval && nodeInsideSubtree(node, overlayRemoval.rootNode)) continue;
        if (overlayAppend && nodeInsideSubtree(node, overlayAppend.rootNode)) continue;
        if (handTx) {
          const el = node.nodeType === 3 ? node.parentElement : node;
          if (el && (el === handTx.scope || nodeInsideSubtree(el, handTx.scope))) continue;
        }
        incLayoutSet.add(node);
      }
      if (deltaGuard && incLayoutSet.has(root)) {
        deltaScopeGuardNeedsFull = true;
        return null;
      }
      incScopeSet.clear();
      incScopeRecords.length = 0;
      for (const scope of scopes) {
        if (overlayRemoval && scope && nodeInsideSubtree(scope, overlayRemoval.rootNode)) continue;
        if (!scope || scope === root) {
          if (deltaGuard) deltaScopeGuardNeedsFull = true;
          return null;
        }
        incScopeSet.add(scope);
      }
      const isUnderScope = (node) => {
        let cursor = node && node.nodeType === 3 ? node.parentElement : node;
        while (cursor) {
          if (incScopeSet.has(cursor)) return true;
          cursor = cursor.parentElement;
        }
        return false;
      };
      const probeScopeEnd = probe ? performance.now() : 0;
      if (deltaGuard) {
        const rootStyleSource = tracked.some((node) => node === root);
        if (rootStyleSource) {
          deltaRootPaintOnly = !tracked.some((node) => node === root && node.dirty && node.dirty.layout);
        }
        // P99-Render B：deltaGuard 安全网保留，但 style/display/visibility 校验由兼容层计算样式缓存身份驱动：
        // compat 的 _computed 失效清空、值等价时复用旧对象（resolveComputedStyle stale reuse）；
        // node._computed/_animatedStyle 与收集时一致即可证明该 item 的 display/position/visibility 未变，
        // 无需每个 item 都走一次 styleOfNode。任何真正级联失效（含结构选择器清整棵子树）都会让
        // _computed 变为 null/新对象，仍逐项按基线校验。scope 外全部 item 的 geometry/content 仍全量比对。
        // 来源数量/root/缺少脏源契约时回退全量 style 扫描；回退开关 __typoraDisableDeltaGuardIncremental=true 恢复全 item style 扫描。
        const guardIncremental = globalThis.__typoraDisableDeltaGuardIncremental !== true;
        let guardTrusted = guardIncremental;
        if (guardTrusted) {
          let guardOverflow = tracked.length > 64;
          if (!guardOverflow) {
            for (const source of tracked) {
              if (!source) continue;
              // 仅当来源具备 compat 脏源契约（markDirtySource）时才信任 _computed 缓存身份语义。
              if (source === root || typeof source.markDirtySource !== "function") { guardOverflow = true; break; }
            }
          }
          if (!guardOverflow && Array.isArray(layoutSourceNodes)) {
            for (const source of layoutSourceNodes) {
              if (!source) continue;
              if (source === root || typeof source.markDirtySource !== "function") { guardOverflow = true; break; }
            }
          }
          if (guardOverflow) guardTrusted = false;
        }
        const guardNeedsStyleCheck = (item) => {
          if (!guardTrusted) return true;
          const node = item.node;
          const computed = node && node._computed;
          if (computed == null || item._guardComputed !== computed) return true;
          if ((node._animatedStyle || null) !== item._guardAnimated) return true;
          return false;
        };
        for (const item of items) {
          if (!item || !item.node) continue;
          if (overlayRemoval && overlayRemoval.removed.has(item)) continue;
          if (handTx && handTx.removedItems.has(item)) continue;
          if (guardNeedsStyleCheck(item)) {
            const currentStyle = styleOfNode(item.node);
            if (!sameDisplayPosition(item.style, currentStyle)
              || !sameVisibility(item.style, currentStyle)) {
              deltaScopeGuardNeedsFull = true;
              return null;
            }
            if (rootStyleSource && !item._textPassOnly && currentStyle !== item.style
              && renderStyleDiffers(item.style, currentStyle)) {
              deltaStyleChangedItems.push(item);
              if (!isUnderScope(item.node)) deltaRootExternalStyleChanged = true;
            }
          }
          if (isUnderScope(item.node)) continue;
          // scope 外 item 的几何/内容必须与上一帧完全一致；任何变化说明 delta 溢出 scope。
          const box = item.node.layout;
          if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y)
            || !Number.isFinite(box.w) || !Number.isFinite(box.h)) {
            deltaScopeGuardNeedsFull = true;
            return null;
          }
          const g = item.geometry;
          if (!g || g[0] !== box.x || g[1] !== box.y || g[2] !== box.w || g[3] !== box.h) {
            deltaScopeGuardNeedsFull = true;
            return null;
          }
          const contentLayout = item.node.contentLayout;
          const c = item.content;
          if (contentLayout) {
            if (!c || c[0] !== contentLayout.x || c[1] !== contentLayout.y
              || c[2] !== contentLayout.w || c[3] !== contentLayout.h) {
              deltaScopeGuardNeedsFull = true;
              return null;
            }
          } else if (c && g && (c[0] !== g[0] || c[1] !== g[1] || c[2] !== g[2] || c[3] !== g[3])) {
            deltaScopeGuardNeedsFull = true;
            return null;
          }
        }
        if ((overlayRemoval || overlayAppend) && deltaRootExternalStyleChanged) {
          deltaScopeGuardNeedsFull = true;
          return null;
        }
        if (handTx && deltaRootExternalStyleChanged) {
          deltaScopeGuardNeedsFull = true;
          return null;
        }
      }
      for (const node of incLayoutSet) {
        if (!isUnderScope(node)) {
          if (deltaGuard) deltaScopeGuardNeedsFull = true;
          return null;
        }
      }
      const scopeScan = [];
      for (const scope of scopes) {
        if (overlayRemoval && nodeInsideSubtree(scope, overlayRemoval.rootNode)) continue;
        const existing = [];
        const missing = [];
        const stack = incScopeStack;
        stack.length = 0;
        stack.push(scope);
        while (stack.length) {
          const node = stack.pop();
          if (!isElement(node)) continue;
          const item = itemByNode.get(node);
          if (item) existing.push(item);
          else {
            const geometry = boxOf(node);
            const style = styleOfNode(node);
            if (geometry && geometry[2] > 0 && geometry[3] > 0
              && String(style.display || "block") !== "none"
              && String(style.visibility || "visible") !== "hidden") {
              missing.push({ node, style, geometry });
            }
          }
          for (const kid of node._children || node.children || []) stack.push(kid);
        }
        scopeScan.push({ scope, existing, missing });
      }
      const batchPlan = deltaGuard
        ? planScopedMissingVisibleBatch(scopeScan, layoutSourceNodes, deltaStyleChangedItems, overlayRemoval, overlayAppend)
        : null;
      if (deltaGuard) {
        for (const node of incLayoutSet) {
          if (node === root) { deltaScopeGuardNeedsFull = true; return null; }
          const el = node && node.nodeType === 3 ? node.parentElement : node;
          if (!el || el === root) { deltaScopeGuardNeedsFull = true; return null; }
          const item = itemByNode.get(el);
          if (!item) {
            if (batchPlan && batchPlanContainsNode(batchPlan, node)) continue;
            return null;
          }
          if (!sameDisplayPosition(item.style, styleOfNode(el))) {
            deltaScopeGuardNeedsFull = true;
            return null;
          }
        }
      }
      for (const record of scopeScan) {
        const allowedMissing = batchPlan && record.scope === batchPlan.scope;
        if ((record.missing.length && !allowedMissing) || !record.existing.length) return null;
        incScopeRecords.push(record.existing);
      }
      const textOnlyEnabled = globalThis.__typoraDisableTextOnlySceneRefresh !== true;
      incPaintNodes.length = 0;
      incPaintItems.length = 0;
      incPaintTextOnly.length = 0;
      incPaintOwners.length = 0;
      for (const node of tracked) {
        if (!node) continue;
        if (handTx) {
          const el = node.nodeType === 3 ? node.parentElement : node;
          if (el && (el === handTx.scope || nodeInsideSubtree(el, handTx.scope))) continue;
          if (!isAttachedToRootNode(node)) continue;
          if (isElement(node) && !itemByNode.has(node)) continue;
        }
        if (batchPlan && batchPlanContainsNode(batchPlan, node)) continue;
        if (overlayRemoval && nodeInsideSubtree(node, overlayRemoval.rootNode)) continue;
        if (overlayAppend && nodeInsideSubtree(node, overlayAppend.rootNode)) continue;
        if (incLayoutSet.has(node)) continue;
        if (deltaGuard && node === root) {
          // root 只剩纯样式/绘制标记时由全项 style sweep 刷新受影响 item；真带 layout
          // 标记的 root 源仍强制 fullCollect（与 scope 外源同口径）。
          if (node.dirty && node.dirty.layout) {
            deltaScopeGuardNeedsFull = true;
            return null;
          }
          continue;
        }
        if (!isElement(node)) {
          if (!deltaGuard || node.nodeType !== 3) {
            if (deltaGuard) deltaScopeGuardNeedsFull = true;
            return null;
          }
          // 文本节点的纯绘制源：映射到父元素 item，仅刷新文字计划。
          const el = node.parentElement;
          if (!el) return null;
          const textItem = itemByNode.get(el);
          if (!textItem) return null;
          let textOwner = null;
          let textCursor = el;
          while (textCursor) {
            if (incScopeSet.has(textCursor)) { textOwner = textCursor; break; }
            textCursor = textCursor.parentElement;
          }
          incPaintNodes.push(el);
          incPaintItems.push(textItem);
          incPaintTextOnly.push(true);
          incPaintOwners.push(textOwner);
          continue;
        }
        if (!(node._paintSource || node._styleAffectedSource)) continue;
        let attached = node;
        while (attached && attached !== root) attached = attached.parentElement;
        if (attached !== root) {
          if (deltaGuard) {
            deltaScopeGuardNeedsFull = true;
            return null;
          }
          continue;
        }
        const item = itemByNode.get(node);
        if (!item) return null;
        const textOnly = node._paintTextSource && textOnlyEnabled && !(node.dirty && node.dirty.layout);
        if (!textOnly) {
          if (node.dirty && node.dirty.layout) {
            if (deltaGuard) deltaScopeGuardNeedsFull = true;
            return null;
          }
          const style = styleOfNode(node);
          const hidden = String(style.display || "block") === "none" || String(style.visibility || "visible") === "hidden";
          if (hidden) return null;
          if (!item.positioned && isPositioned(style)) return null;
        }
        let owner = null;
        let cursor = node;
        while (cursor) {
          if (incScopeSet.has(cursor)) { owner = cursor; break; }
          cursor = cursor.parentElement;
        }
        incPaintNodes.push(node);
        incPaintItems.push(item);
        incPaintTextOnly.push(textOnly);
        incPaintOwners.push(owner);
      }
      // 出现路径：全部守卫通过后才真正收集浮层子树（临时数组，失败回滚并回退 fullCollect）。
      let overlayAdded = null;
      if (overlayAppend) {
        const context = rootChildCollectContext();
        let addedItems = null;
        let addedPlan = null;
        if (context) {
          const outerItems = items;
          const outerPlan = textPlan;
          items = [];
          textPlan = [];
          try {
            collect(overlayAppend.rootNode, context.clips, false, true, context.color, context.opacity, context.world, context.group, context.chain);
            addedItems = items;
            addedPlan = textPlan;
          } finally {
            items = outerItems;
            textPlan = outerPlan;
          }
          let ok = addedItems.length > 0; // 不得把无 item 当可跳过
          for (const item of addedItems) {
            if (item._textPass || item._textPassOnly) { ok = false; break; }
          }
          if (!ok) {
            rollbackOverlayCollect(addedItems);
            addedItems = null;
            addedPlan = null;
          }
        }
        if (!addedItems) {
          if (deltaGuard) deltaScopeGuardNeedsFull = true;
          return null;
        }
        overlayAdded = { items: addedItems, plan: addedPlan };
      }
      let batchCollected = null;
      if (batchPlan) {
        const outerItems = items;
        const outerPlan = textPlan;
        let addedItems = [];
        let addedPlan = [];
        items = [];
        textPlan = [];
        try {
          for (const call of batchPlan.rootCalls) {
            collect(call.root, batchPlan.context.clips, call.insideInline, call.insidePositioned,
              batchPlan.context.color, batchPlan.context.opacity, batchPlan.context.world,
              batchPlan.context.group, batchPlan.context.chain);
          }
          addedItems = items;
          addedPlan = textPlan;
        } finally {
          items = outerItems;
          textPlan = outerPlan;
        }
        let ok = addedItems.length > 0;
        const addedSet = new Set(addedItems);
        if (ok) {
          for (const item of addedItems) {
            if (!item || !item.node || item._textPass || item._textPassOnly) { ok = false; break; }
            if (!batchPlan.subtreeElements.has(item.node)) { ok = false; break; }
            if (itemByNode.get(item.node) !== item) { ok = false; break; }
          }
        }
        if (ok) {
          for (const node of batchPlan.missingNodeSet) {
            if (!itemByNode.has(node)) { ok = false; break; }
          }
        }
        if (ok) {
          for (const node of batchPlan.roots) {
            if (!itemByNode.has(node)) { ok = false; break; }
          }
        }
        if (ok) {
          for (const entry of addedPlan) {
            const it = entry && entry.item;
            if (!it || !addedSet.has(it) || !it.node || !batchPlan.subtreeElements.has(it.node)) { ok = false; break; }
          }
        }
        if (!ok) {
          rollbackOverlayCollect(addedItems);
          return null; // 回退现有整 scope recollectScopes（不置 deltaScopeGuardNeedsFull）
        }
        batchCollected = { items: addedItems, plan: addedPlan };
      }
      let handCollected = null;
      if (handTx) {
        const savedItemByNode = new Map(itemByNode);
        const savedTextByItem = new Map(textByItem);
        const savedRangeWatch = new Set(rangeWatch);
        const outerItems = items;
        const outerPlan = textPlan;
        let addedItems = [];
        let addedPlan = [];
        // 清掉旧 scope/脱离项索引，让收集后的 itemByNode 只代表新收集结果；
        // 校验失败时用 savedItemByNode 完整回滚（不留半同步幽灵）。
        for (const item of handTx.removedItems) {
          if (item && item.node && itemByNode.get(item.node) === item) itemByNode.delete(item.node);
        }
        items = [];
        textPlan = [];
        try {
          collect(handTx.scope, handTx.context.clips, handTx.insideInline, handTx.insidePositioned,
            handTx.context.color, handTx.context.opacity, handTx.context.world,
            handTx.context.group, handTx.context.chain);
          addedItems = items;
          addedPlan = textPlan;
        } finally {
          items = outerItems;
          textPlan = outerPlan;
        }
        let ok = addedItems.length > 0;
        const addedSet = new Set(addedItems);
        if (ok) {
          const scopeNew = itemByNode.get(handTx.scope);
          if (!scopeNew || !addedSet.has(scopeNew) || addedItems[0] !== scopeNew) ok = false;
        }
        if (ok) {
          for (const item of addedItems) {
            if (!item || !item.node || !isElement(item.node)) { ok = false; break; }
            if (item.node !== handTx.scope && !nodeInsideSubtree(item.node, handTx.scope)) { ok = false; break; }
            if (item._textPass || item._textPassOnly) {
              if (!handTx.oldTextPassNodes.has(item.node)) { ok = false; break; }
              const base = itemByNode.get(item.node);
              if (base !== item && (!base || base._textPass !== item)) { ok = false; break; }
            } else if (itemByNode.get(item.node) !== item) { ok = false; break; }
          }
        }
        if (ok) {
          for (const node of handTx.mustSurviveNodes) {
            if (!itemByNode.has(node)) { ok = false; break; }
          }
        }
        if (ok) {
          for (const entry of addedPlan) {
            const it = entry && entry.item;
            if (!it || !addedSet.has(it) || !it.node || !isElement(it.node)
              || (it.node !== handTx.scope && !nodeInsideSubtree(it.node, handTx.scope))) { ok = false; break; }
          }
        }
        if (!ok) {
          itemByNode = savedItemByNode;
          textByItem = savedTextByItem;
          rangeWatch.clear();
          for (const it of savedRangeWatch) rangeWatch.add(it);
          deltaScopeGuardNeedsFull = true;
          return null;
        }
        handCollected = { items: addedItems, plan: addedPlan };
      }
      incLastSourceByScope.clear();
      for (let i = 0; i < incPaintOwners.length; i += 1) {
        const owner = incPaintOwners[i];
        if (owner) incLastSourceByScope.set(owner, i);
      }
      incLive.clear();
      incFullRefresh.clear();
      incTextOnly.clear();
      incStaticChanged.clear();
      incLightText.clear();
      incAncestryCache.clear();
      if (deltaGuard && deltaStyleChangedItems.length) {
        for (const item of deltaStyleChangedItems) addItemAndPass(incStaticChanged, item);
      }
      let excludedPaint = 0;
      for (let i = 0; i < incPaintNodes.length; i += 1) {
        const node = incPaintNodes[i];
        const item = incPaintItems[i];
        const owner = incPaintOwners[i];
        const kept = !owner || incLastSourceByScope.get(owner) === i;
        if (incPaintTextOnly[i]) {
          const textItem = item._textPass || item;
          if (kept) { incLive.add(textItem); incTextOnly.add(textItem); }
          else { incStaticChanged.add(textItem); incLightText.add(textItem); excludedPaint += 1; }
          continue;
        }
        if (kept) {
          addItemAndPass(incLive, item);
          addItemAndPass(incFullRefresh, item);
          addSubtreeItems(incLive, node);
          addSubtreeItems(incFullRefresh, node);
        } else {
          addItemAndPass(incStaticChanged, item);
          addSubtreeItems(incStaticChanged, node);
          excludedPaint += 1;
        }
      }
      const probeValidMs = probe ? performance.now() : 0;
      // 应用阶段：原地比较几何（避免每 item 分配 box 数组），仅实际变化的进入刷新集
      for (const existing of incScopeRecords) {
        for (const item of existing) {
          const box = item.node.layout;
          let shifted = false;
          if (box && Number.isFinite(box.x) && Number.isFinite(box.y) && Number.isFinite(box.w) && Number.isFinite(box.h)) {
            const g = item.geometry;
            if (g[0] !== box.x || g[1] !== box.y || g[2] !== box.w || g[3] !== box.h) {
              item.geometry = [box.x, box.y, box.w, box.h];
              shifted = true;
            }
          }
          const contentLayout = item.node.contentLayout;
          if (contentLayout) {
            const c = item.content;
            if (!c || c[0] !== contentLayout.x || c[1] !== contentLayout.y || c[2] !== contentLayout.w || c[3] !== contentLayout.h) {
              item.content = [contentLayout.x, contentLayout.y, contentLayout.w, contentLayout.h];
              shifted = true;
            }
          } else if (item.content !== item.geometry) {
            item.content = item.geometry;
            shifted = true;
          }
          if (shifted) {
            addItemAndPass(incStaticChanged, item);
            addSubtreeItems(incStaticChanged, item.node);
          }
        }
      }
      const markLayoutItem = (item) => {
        if (!item) return;
        const light = !incStaticChanged.has(item) && !item._textPass && isElement(item.node)
          && !item.range
          && item.style === styleOfNode(item.node)
          && !item.node._styleSource && !item.node._styleAffectedSource;
        addItemAndPass(incStaticChanged, item);
        if (light) {
          incLightText.add(item);
          if (item._textPass) incLightText.add(item._textPass);
        }
      };
      for (const node of incLayoutSet) {
        if (batchPlan && batchPlanContainsNode(batchPlan, node)) continue;
        if (isElement(node)) {
          const own = itemByNode.get(node);
          if (own) markLayoutItem(own);
          addSubtreeItems(incStaticChanged, node);
        } else {
          markLayoutItem(itemOfNodeWithAncestors(node));
        }
      }
      const probeGeoMs = probe ? performance.now() : 0;
      let refreshFullMs = 0;
      let refreshTextMs = 0;
      let refreshFullCount = 0;
      let refreshTextCount = 0;
      for (const item of incLive) {
        const r0 = probe ? performance.now() : 0;
        if (incTextOnly.has(item) && !incFullRefresh.has(item) && !incStaticChanged.has(item)) {
          refreshTextPlan(item, item.style || styleOfNode(item.node));
          if (probe) { refreshTextMs += performance.now() - r0; refreshTextCount += 1; }
        } else {
          refreshItem(item, incAncestryCache);
          if (probe) { refreshFullMs += performance.now() - r0; refreshFullCount += 1; }
        }
      }
      for (const item of incStaticChanged) {
        if (incLive.has(item)) continue;
        const r0 = probe ? performance.now() : 0;
        if (incLightText.has(item)) {
          refreshTextPlan(item, item.style || styleOfNode(item.node));
          if (probe) { refreshTextMs += performance.now() - r0; refreshTextCount += 1; }
        } else {
          refreshItem(item, incAncestryCache);
          if (probe) { refreshFullMs += performance.now() - r0; refreshFullCount += 1; }
        }
      }
      const probeRefreshMs = probe ? performance.now() : 0;
      // 消失路径：摘除整棵固定浮层子树的 items/索引/文字计划/rangeWatch，并丢弃相关 run。
      if (overlayRemoval) {
        let write = 0;
        for (let index = 0; index < items.length; index += 1) {
          const item = items[index];
          if (overlayRemoval.removed.has(item)) continue;
          items[write] = item;
          write += 1;
        }
        items.length = write;
        for (const item of overlayRemoval.removed) {
          if (itemByNode.get(item.node) === item) itemByNode.delete(item.node);
          const text = textByItem.get(item);
          if (text) {
            textByItem.delete(item);
            const at = textPlan.indexOf(text);
            if (at >= 0) textPlan.splice(at, 1);
          }
          rangeWatch.delete(item);
        }
        dropRunsContaining(overlayRemoval.removed);
      }
      // 出现路径：items/textPlan 末尾按 root 子节点顺序追加，失效同组静态段。
      if (overlayAdded) {
        const addedSet = new Set(overlayAdded.items);
        const groups = new Set();
        for (const item of overlayAdded.items) groups.add(item.fixedGroup);
        const existingSameGroup = new Set();
        for (const item of items) if (groups.has(item.fixedGroup)) existingSameGroup.add(item);
        if (existingSameGroup.size) dropRunsContaining(existingSameGroup);
        dropRunsContaining(addedSet);
        for (const entry of overlayAdded.plan) textPlan.push(entry);
        for (const item of overlayAdded.items) items.push(item);
      }
      // 同父连续新子树：按已证明的 items/textPlan 精确槽位插入，仅失效父项与同 fixedGroup 的既有段。
      if (batchCollected) {
        const addedItems = batchCollected.items;
        const addedPlan = batchCollected.plan;
        const groups = new Set();
        for (const item of addedItems) groups.add(item.fixedGroup);
        const existingSameGroup = new Set();
        for (const item of items) if (groups.has(item.fixedGroup)) existingSameGroup.add(item);
        const dropSet = new Set(existingSameGroup);
        dropSet.add(batchPlan.parentItem);
        dropRunsContaining(dropSet);
        if (addedPlan.length) textPlan.splice(batchPlan.textIndex, 0, ...addedPlan);
        if (addedItems.length) items.splice(batchPlan.itemIndex, 0, ...addedItems);
      }
      if (handCollected) {
        const newItems = handCollected.items;
        const newPlan = handCollected.plan;
        let textInsertAt = handTx.textStart;
        if (textInsertAt < 0) {
          textInsertAt = textPlan.length;
          const oldPositions = new Map();
          for (let i = 0; i < items.length; i += 1) oldPositions.set(items[i], i);
          for (let k = 0; k < textPlan.length; k += 1) {
            const pos = oldPositions.get(textPlan[k] && textPlan[k].item);
            if (pos !== undefined && pos >= handTx.blockEnd) { textInsertAt = k; break; }
          }
        }
        const groups = new Set();
        for (const item of newItems) groups.add(item.fixedGroup);
        const dropSet = new Set(handTx.removedItems);
        for (const item of items) {
          if (!handTx.removedItems.has(item) && groups.has(item.fixedGroup)) dropSet.add(item);
        }
        dropRunsContaining(dropSet);
        for (const item of handTx.removedItems) {
          if (itemByNode.get(item.node) === item) itemByNode.delete(item.node);
          if (textByItem.has(item)) textByItem.delete(item);
          rangeWatch.delete(item);
        }
        if (handTx.textStart >= 0) textPlan.splice(handTx.textStart, handTx.textCount, ...newPlan);
        else if (newPlan.length) textPlan.splice(textInsertAt, 0, ...newPlan);
        items.splice(handTx.blockStart, handTx.blockCount, ...newItems);
      }
      const sameLive = incLive.size === previousLiveItems.length && previousLiveItems.every((item) => incLive.has(item));
      if (!sameLive && incLive.size) dropRunsContaining(incLive);
      if (incStaticChanged.size) dropRunsContaining(incStaticChanged);
      cachedItems = items;
      cachedTextPlan = textPlan;
      if (probe && typeof probe === "object") {
        const end = performance.now();
        probe.calls = (probe.calls || 0) + 1;
        probe.last = {
          attachMs: +(probeAttachEnd - probeAttachStart).toFixed(3),
          scopeMs: +(probeScopeEnd - probeAttachEnd).toFixed(3),
          validateMs: +(probeValidMs - probeT0).toFixed(3),
          geometryMs: +(probeGeoMs - probeValidMs).toFixed(3),
          refreshMs: +(probeRefreshMs - probeGeoMs).toFixed(3),
          refreshFullMs: +refreshFullMs.toFixed(3),
          refreshTextMs: +refreshTextMs.toFixed(3),
          refreshFullCount,
          refreshTextCount,
          prevLen: previousLiveItems.length,
          prevOverlap: previousLiveItems.reduce((n, item) => n + (incLive.has(item) ? 1 : 0), 0),
          dropMs: +(end - probeRefreshMs).toFixed(3),
          totalMs: +(end - probeT0).toFixed(3),
          live: incLive.size,
          liveChanged: !sameLive,
          staticChanged: incStaticChanged.size,
          lightText: incLightText.size,
          fullRefresh: incFullRefresh.size,
          excludedPaint
        };
      }
      return incLive;
    };

    // ---- 纯滚动视口局部重收（回退开关 __typoraDisableScrollViewportRecollect=true 恢复旧增量） ----
    // 背景：CULL_MARGIN 裁掉的子项首帧不进 itemByNode；纯滚动只标滚动容器 paint，旧增量 walk 只复活已有
    // item，导致「滚前未缓存、滚后入视口」的项漏画直到 refresh()/layout。这里只对偏移实际变化的滚动容器
    // 子树做局部替换收集（不触发 layout、不改 compat 标脏层级、非滚动帧与普通增量路径完全不变）。
    const snapshotScrollOffsets = () => {
      for (const node of trackedScrollNodes) {
        if (!node) continue;
        const off = scrollOffsetOf(node);
        lastScrollOffsets.set(node, off.x + "," + off.y);
      }
    };

    const findChangedScrollScopes = (sources) => {
      if (globalThis.__typoraDisableScrollViewportRecollect === true) return [];
      const changed = new Set();
      const list = [];
      const consider = (node, knownScroll) => {
        if (!node || !isElement(node) || changed.has(node)) return;
        if (!knownScroll && !scrollableStyle(styleOfNode(node))) return;
        const prev = lastScrollOffsets.get(node);
        if (prev == null) return;
        const off = scrollOffsetOf(node);
        if (prev === off.x + "," + off.y) return;
        let a = node;
        while (a && a !== root) a = a.parentElement;
        if (a !== root) { trackedScrollNodes.delete(node); return; }
        changed.add(node);
        list.push(node);
      };
      if (Array.isArray(sources)) for (const node of sources) consider(node, false);
      for (const node of [...trackedScrollNodes]) consider(node, true);
      if (!list.length) return [];
      // 嵌套滚动容器同帧滚动：只保留最外层变化容器，子容器的新偏移在父范围 collect 里经 scrollWorld 现场读取，不重复收集。
      return list.filter((node) => {
        let p = node.parentElement;
        while (p) {
          if (changed.has(p)) return false;
          p = p.parentElement;
        }
        return true;
      });
    };

    // 替换单个滚动容器子树的 item 块并同步索引；只有局部槽位无法证明时才回退 fullCollect（会重置所有临时索引）。
    const recollectOneScrollScope = (scope) => {
      if (!scope || scope === root || !isElement(scope)) {
        fullCollect();
        return { full: true, subtreeNodes: null };
      }
      let attached = scope;
      while (attached && attached !== root) attached = attached.parentElement;
      if (attached !== root) {
        fullCollect();
        return { full: true, subtreeNodes: null };
      }
      const subtreeNodes = new Set();
      const walk = (node) => {
        if (!isElement(node)) return;
        subtreeNodes.add(node);
        for (const kid of node._children || node.children || []) walk(kid);
      };
      walk(scope);

      let firstIdx = -1, lastIdx = -1, removedCount = 0;
      const removedItems = [];
      for (let i = 0; i < items.length; i += 1) {
        if (!subtreeNodes.has(items[i].node)) continue;
        if (firstIdx < 0) firstIdx = i;
        lastIdx = i;
        removedCount += 1;
        removedItems.push(items[i]);
      }
      if (firstIdx < 0 || lastIdx - firstIdx + 1 !== removedCount) {
        fullCollect();
        return { full: true, subtreeNodes: null };
      }
      const parent = scope.parentElement || null;
      const parentItem = parent ? itemByNode.get(parent) : null;
      if (!parentItem || parentItem.node !== parent || parentItem._textPassOnly) {
        fullCollect();
        return { full: true, subtreeNodes: null };
      }
      const context = collectChildContext(parent, parentItem);
      const incoming = parent === root ? { insideInline: false, insidePositioned: false } : incomingCollectFlags(parent);
      if (!context || !incoming) {
        fullCollect();
        return { full: true, subtreeNodes: null };
      }
      const scopeStyle = styleOfNode(scope);
      const scopePos = isPositioned(scopeStyle);
      const parentOwnInline = String(parentItem.style.display || "").includes("inline");
      const insideInlineForScope = scopePos ? incoming.insideInline : (incoming.insideInline || parentOwnInline);
      const insidePositionedForScope = scopePos ? true : incoming.insidePositioned;

      // 先在独立缓冲中按新偏移收集，避免半成品污染主清单；collect 写入的临时 itemByNode/textByItem/rangeWatch
      // 在提交步统一清理并重建，失败回退 fullCollect 则会整体清空这些表。
      const outerItems = items, outerPlan = textPlan;
      let addedItems = [], addedPlan = [];
      items = [];
      textPlan = [];
      try {
        collect(scope, context.clips, insideInlineForScope, insidePositionedForScope,
          context.color, context.opacity, context.world, context.group, context.chain);
        addedItems = items;
        addedPlan = textPlan;
      } finally {
        items = outerItems;
        textPlan = outerPlan;
      }
      for (const item of addedItems) {
        if (!item || !item.node || !subtreeNodes.has(item.node)) {
          fullCollect();
          return { full: true, subtreeNodes: null };
        }
      }

      const removedSet = new Set(removedItems);
      const addedSet = new Set(addedItems);
      for (const item of removedItems) rangeWatch.delete(item);
      for (const node of subtreeNodes) itemByNode.delete(node);
      for (const item of addedItems) if (!item._textPassOnly) itemByNode.set(item.node, item);
      for (const key of [...textByItem.keys()]) {
        if (key && subtreeNodes.has(key.node) && !addedSet.has(key)) textByItem.delete(key);
      }
      for (const entry of addedPlan) textByItem.set(entry.item, entry);
      items.splice(firstIdx, removedCount, ...addedItems);

      let tFirst = -1, tLast = -1, tCount = 0;
      for (let k = 0; k < textPlan.length; k += 1) {
        if (!removedSet.has(textPlan[k] && textPlan[k].item)) continue;
        if (tFirst < 0) tFirst = k;
        tLast = k;
        tCount += 1;
      }
      if (tFirst < 0) {
        if (addedPlan.length) textPlan.push(...addedPlan);
      } else if (tLast - tFirst + 1 === tCount) {
        textPlan.splice(tFirst, tCount, ...addedPlan);
      } else {
        const kept = textPlan.filter((entry) => !removedSet.has(entry && entry.item));
        if (addedPlan.length) kept.push(...addedPlan);
        textPlan.length = 0;
        textPlan.push(...kept);
      }
      dropRunsContaining(removedSet);
      cachedItems = items;
      cachedTextPlan = textPlan;
      return { full: false, subtreeNodes };
    };

    const recollectScrollScopes = (scopes) => {
      const unionNodes = new Set();
      for (const scope of scopes) {
        const r = recollectOneScrollScope(scope);
        if (r.full) return { full: true, subtreeNodes: null };
        for (const node of r.subtreeNodes) unionNodes.add(node);
      }
      return { full: false, subtreeNodes: unionNodes };
    };

    // 纯滚动偏移缓存路径：先在独立缓冲按新偏移 collect，再校验纯偏移不变量（样式/几何/文字/组链不变、
    // 存活 item 顺序单调、内外 clip 位移自洽），全部通过后原地写回老 item 并只把新入视口节点的 item 收进主清单。
    // 任一 scope 校验失败：恢复索引快照并整批走原 recollectScrollScopes（含原 dropRunsContaining/fullCollect 回退）。
    const recollectScrollScopesOffsetAware = (scopes) => {
      const fallbackMainline = () => {
        bumpOffsetProbe("scrollRecollectFallbacks");
        return recollectScrollScopes(scopes);
      };
      if (!scrollLayerOffsetCacheEnabled() || globalThis.__typoraDisableScrollViewportRecollect === true) return fallbackMainline();
      if (!Array.isArray(scopes) || !scopes.length) return fallbackMainline();

      const preItemByNode = new Map(itemByNode);
      const preTextByItem = new Map(textByItem);
      const preRangeWatch = new Set(rangeWatch);
      const restoreIndexes = () => {
        itemByNode.clear();
        for (const [k, v] of preItemByNode) itemByNode.set(k, v);
        textByItem.clear();
        for (const [k, v] of preTextByItem) textByItem.set(k, v);
        rangeWatch.clear();
        for (const it of preRangeWatch) rangeWatch.add(it);
      };
      const sameNum = (a, b, eps = 1e-4) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;
      const samePlannedLines = (a, b) => {
        if (!a || !b || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i += 1) {
          const la = a[i], lb = b[i];
          if (!la || !lb || la.text !== lb.text || la.start !== lb.start || la.end !== lb.end
            || la.x !== lb.x || la.baseline !== lb.baseline || la.width !== lb.width) return false;
        }
        return true;
      };
      const sameGroupChain = (a, b) => {
        const ca = a || [], cb = b || [];
        if (ca.length !== cb.length) return false;
        for (let i = 0; i < ca.length; i += 1) {
          const ea = ca[i], eb = cb[i];
          if (!ea || !eb || ea.kind !== eb.kind || ea.key !== eb.key || ea.value !== eb.value) return false;
          if (ea.kind === "mask") return false;
        }
        return true;
      };

      const plans = [];
      const unionNodes = new Set();

      for (const scope of scopes) {
        if (!scope || scope === root || !isElement(scope)) { restoreIndexes(); return fallbackMainline(); }
        let attached = scope;
        while (attached && attached !== root) attached = attached.parentElement;
        if (attached !== root) { restoreIndexes(); return fallbackMainline(); }

        const prevOffRaw = lastScrollOffsets.get(scope);
        if (prevOffRaw == null) { restoreIndexes(); return fallbackMainline(); }
        const prevParts = String(prevOffRaw).split(",");
        const prevX = Number(prevParts[0]) || 0, prevY = Number(prevParts[1]) || 0;
        const curOff = scrollOffsetOf(scope);
        const scopeDx = prevX - curOff.x, scopeDy = prevY - curOff.y;
        if (!Number.isFinite(scopeDx) || !Number.isFinite(scopeDy)) { restoreIndexes(); return fallbackMainline(); }

        const subtreeNodes = new Set();
        const walk = (node) => {
          if (!isElement(node)) return;
          subtreeNodes.add(node);
          for (const kid of node._children || node.children || []) walk(kid);
        };
        walk(scope);

        let firstIdx = -1, lastIdx = -1, removedCount = 0;
        const removedItems = [];
        for (let i = 0; i < items.length; i += 1) {
          if (!subtreeNodes.has(items[i].node)) continue;
          if (firstIdx < 0) firstIdx = i;
          lastIdx = i;
          removedCount += 1;
          removedItems.push(items[i]);
        }
        if (firstIdx < 0 || lastIdx - firstIdx + 1 !== removedCount) { restoreIndexes(); return fallbackMainline(); }

        const parent = scope.parentElement || null;
        const parentItem = parent ? preItemByNode.get(parent) : null;
        if (!parentItem || parentItem.node !== parent || parentItem._textPassOnly) { restoreIndexes(); return fallbackMainline(); }
        const context = collectChildContext(parent, parentItem);
        const incoming = parent === root ? { insideInline: false, insidePositioned: false } : incomingCollectFlags(parent);
        if (!context || !incoming) { restoreIndexes(); return fallbackMainline(); }
        const scopeStyle = styleOfNode(scope);
        const scopePos = isPositioned(scopeStyle);
        const parentOwnInline = String(parentItem.style.display || "").includes("inline");
        const insideInlineForScope = scopePos ? incoming.insideInline : (incoming.insideInline || parentOwnInline);
        const insidePositionedForScope = scopePos ? true : incoming.insidePositioned;
        const outerClipCount = context.clips.length;

        const sClipX = String(scopeStyle.overflowX || scopeStyle.overflow || "visible").trim().toLowerCase();
        const sClipY = String(scopeStyle.overflowY || scopeStyle.overflow || "visible").trim().toLowerCase();
        const scopeClipsOverflow = /^(hidden|clip|auto|scroll|overlay)$/.test(sClipX) || /^(hidden|clip|auto|scroll|overlay)$/.test(sClipY);

        const outerItems = items, outerPlan = textPlan;
        let freshItems = [], freshPlan = [], tempTextByItem = new Map();
        items = [];
        textPlan = [];
        try {
          collect(scope, context.clips, insideInlineForScope, insidePositionedForScope,
            context.color, context.opacity, context.world, context.group, context.chain);
          freshItems = items;
          freshPlan = textPlan;
          tempTextByItem = new Map(textByItem);
        } finally {
          items = outerItems;
          textPlan = outerPlan;
          restoreIndexes();
        }

        let bad = !freshItems.length;
        for (const fItem of freshItems) {
          if (!fItem || !fItem.node || !subtreeNodes.has(fItem.node)) { bad = true; break; }
        }
        if (bad) { restoreIndexes(); return fallbackMainline(); }

        const oldMainByNode = new Map(), oldPassByNode = new Map();
        for (let i = 0; i < removedItems.length; i += 1) {
          const it = removedItems[i];
          const map = it._textPassOnly ? oldPassByNode : oldMainByNode;
          if (map.has(it.node)) { bad = true; break; }
          map.set(it.node, { item: it, index: i });
        }
        if (bad) { restoreIndexes(); return fallbackMainline(); }

        const chosenItems = new Array(freshItems.length);
        const itemMap = new Map();
        const updates = [];
        const newItems = [];
        const seenMain = new Set(), seenPass = new Set();
        let lastRemovedPos = -1;
        let pureOk = true;

        for (let idx = 0; idx < freshItems.length && pureOk; idx += 1) {
          const fItem = freshItems[idx];
          const isPass = fItem._textPassOnly === true;
          const seenSet = isPass ? seenPass : seenMain;
          if (seenSet.has(fItem.node)) { pureOk = false; break; }
          seenSet.add(fItem.node);
          const oldEntry = (isPass ? oldPassByNode : oldMainByNode).get(fItem.node);
          if (!oldEntry) {
            if (!isPass && preItemByNode.get(fItem.node)) { pureOk = false; break; }
            itemMap.set(fItem, fItem);
            chosenItems[idx] = fItem;
            newItems.push(fItem);
            continue;
          }
          if (oldEntry.index <= lastRemovedPos) { pureOk = false; break; }
          lastRemovedPos = oldEntry.index;
          const oldItem = oldEntry.item;

          if (oldItem.node !== fItem.node || (oldItem._textPassOnly === true) !== isPass) { pureOk = false; break; }
          if (!sameBoxValue(oldItem.geometry, fItem.geometry) || !sameBoxValue(oldItem.content, fItem.content)) { pureOk = false; break; }
          if (renderStyleDiffers(oldItem.style, fItem.style)) { pureOk = false; break; }
          if (oldItem.ancestorOpacity !== fItem.ancestorOpacity || oldItem.positioned !== fItem.positioned
            || oldItem.inlineLevel !== fItem.inlineLevel || oldItem.fixedGroup !== fItem.fixedGroup) { pureOk = false; break; }
          if (!sameGroupChain(oldItem.groupChain, fItem.groupChain)) { pureOk = false; break; }
          if (oldItem._nativeKey !== fItem._nativeKey || oldItem._rangeKey !== fItem._rangeKey) { pureOk = false; break; }
          if ((oldItem._domParent || null) !== (fItem._domParent || null)) { pureOk = false; break; }

          const oldM = oldItem.transform && oldItem.transform.matrix;
          const newM = fItem.transform && fItem.transform.matrix;
          if (!oldM || !newM || !sameNum(oldM[0], newM[0], 1e-5) || !sameNum(oldM[1], newM[1], 1e-5)
            || !sameNum(oldM[2], newM[2], 1e-5) || !sameNum(oldM[3], newM[3], 1e-5)) { pureOk = false; break; }
          const stepDx = newM[4] - oldM[4], stepDy = newM[5] - oldM[5];
          if (!Number.isFinite(stepDx) || !Number.isFinite(stepDy)) { pureOk = false; break; }

          const oldClips = oldItem.clipChain, newClips = fItem.clipChain;
          if (!Array.isArray(oldClips) || !Array.isArray(newClips) || oldClips.length !== newClips.length || newClips.length < outerClipCount) { pureOk = false; break; }
          for (let k = 0; k < newClips.length && pureOk; k += 1) {
            const oc = oldClips[k], nc = newClips[k];
            if (!oc || !nc || !sameBoxValue(oc.rect, nc.rect)) { pureOk = false; break; }
            if (nc.clipPathOnly !== oc.clipPathOnly) { pureOk = false; break; }
            const ow = oc.world, nw = nc.world;
            if (ow || nw) {
              if (!ow || !nw) { pureOk = false; break; }
              if (!sameNum(ow[0], nw[0], 1e-5) || !sameNum(ow[1], nw[1], 1e-5) || !sameNum(ow[2], nw[2], 1e-5) || !sameNum(ow[3], nw[3], 1e-5)) { pureOk = false; break; }
            }
            if (k <= outerClipCount) {
              // 外层祖先 clip 与 scope 自身 ownClip 的屏幕位置不随自身 scrollTop 改变
              if (ow && nw && (!sameNum(ow[4], nw[4], 1e-4) || !sameNum(ow[5], nw[5], 1e-4))) pureOk = false;
            } else if (ow && nw) {
              // scope 内后代 clip 随内容一起平移 (stepDx, stepDy)
              if (!sameNum(nw[4] - ow[4], stepDx, 1e-4) || !sameNum(nw[5] - ow[5], stepDy, 1e-4)) pureOk = false;
            }
          }
          if (!pureOk) break;

          const oldText = preTextByItem.get(oldItem) || null;
          const newText = tempTextByItem.get(fItem) || null;
          if (Boolean(oldText) !== Boolean(newText)) { pureOk = false; break; }
          if (oldText && newText) {
            if (oldText.key !== newText.key || oldText.rasterScale !== newText.rasterScale || !samePlannedLines(oldText.lines, newText.lines)) { pureOk = false; break; }
          }

          itemMap.set(fItem, oldItem);
          chosenItems[idx] = oldItem;
          updates.push({ oldItem, fItem, stepDx, stepDy });
        }

        if (!pureOk) { restoreIndexes(); return fallbackMainline(); }

        plans.push({
          scope, subtreeNodes, firstIdx, removedCount, removedItems, freshItems, chosenItems, freshPlan, itemMap,
          updates, newItems, outerClipCount, scopeClipsOverflow, scopeDx, scopeDy
        });
        for (const n of subtreeNodes) unionNodes.add(n);
      }

      const token = ++offsetRecollectToken;
      const scopeInfos = new Map();
      const orderedPlans = [...plans].sort((a, b) => b.firstIdx - a.firstIdx);
      for (const p of orderedPlans) {
        for (const u of p.updates) {
          const { oldItem, fItem, stepDx, stepDy } = u;
          oldItem.style = fItem.style;
          oldItem.geometry = fItem.geometry;
          oldItem.content = fItem.content;
          oldItem.clipChain = fItem.clipChain;
          oldItem.transform = fItem.transform;
          oldItem.ancestorOpacity = fItem.ancestorOpacity;
          oldItem.groupChain = fItem.groupChain;
          oldItem.inlineLevel = fItem.inlineLevel;
          oldItem.positioned = fItem.positioned;
          oldItem.fixedGroup = fItem.fixedGroup;
          oldItem._domParent = fItem._domParent;
          oldItem._domIndex = fItem._domIndex;
          oldItem._guardComputed = fItem._guardComputed;
          oldItem._guardAnimated = fItem._guardAnimated;
          oldItem.nativeControl = fItem.nativeControl;
          oldItem._nativeKey = fItem._nativeKey;
          oldItem._nativeDrawStyle = fItem._nativeDrawStyle;
          oldItem.range = fItem.range;
          oldItem._rangeKey = fItem._rangeKey;
          oldItem._glyphs = undefined;
          oldItem._offsetStepDx = stepDx;
          oldItem._offsetStepDy = stepDy;
          oldItem._offsetPureToken = token;
          oldItem._offsetScopeNode = p.scope;
        }
        for (const nItem of p.newItems) {
          nItem._offsetStepDx = p.scopeDx;
          nItem._offsetStepDy = p.scopeDy;
          nItem._offsetPureToken = token;
          nItem._offsetScopeNode = p.scope;
        }
        for (let i = 0; i < p.freshItems.length; i += 1) {
          const chosen = p.chosenItems[i];
          if (chosen._textPassOnly) continue;
          chosen._textPass = p.freshItems[i]._textPass ? (p.itemMap.get(p.freshItems[i]._textPass) || undefined) : undefined;
        }

        const chosenPlan = [];
        for (const fe of p.freshPlan) {
          const chosenItem = p.itemMap.get(fe.item) || fe.item;
          fe.item = chosenItem;
          chosenPlan.push(fe);
        }

        for (const node of p.subtreeNodes) itemByNode.delete(node);
        for (const item of p.chosenItems) {
          if (!item._textPassOnly) itemByNode.set(item.node, item);
        }
        for (const key of [...textByItem.keys()]) {
          if (key && p.subtreeNodes.has(key.node)) textByItem.delete(key);
        }
        for (const entry of chosenPlan) textByItem.set(entry.item, entry);
        for (const it of [...rangeWatch]) {
          if (it && p.subtreeNodes.has(it.node)) rangeWatch.delete(it);
        }
        for (const item of p.chosenItems) {
          if (item.nativeControl || item.range) rangeWatch.add(item);
        }

        items.splice(p.firstIdx, p.removedCount, ...p.chosenItems);

        const removedSet = new Set(p.removedItems);
        let tFirst = -1, tLast = -1, tCount = 0;
        for (let k = 0; k < textPlan.length; k += 1) {
          if (!removedSet.has(textPlan[k] && textPlan[k].item)) continue;
          if (tFirst < 0) tFirst = k;
          tLast = k;
          tCount += 1;
        }
        if (tFirst < 0) {
          if (chosenPlan.length) textPlan.push(...chosenPlan);
        } else if (tLast - tFirst + 1 === tCount) {
          textPlan.splice(tFirst, tCount, ...chosenPlan);
        } else {
          const kept = textPlan.filter((entry) => !removedSet.has(entry && entry.item));
          if (chosenPlan.length) kept.push(...chosenPlan);
          textPlan.length = 0;
          textPlan.push(...kept);
        }

        scopeInfos.set(p.scope, {
          scope: p.scope, dx: p.scopeDx, dy: p.scopeDy, subtreeNodes: p.subtreeNodes,
          outerClipCount: p.outerClipCount, scopeClipsOverflow: p.scopeClipsOverflow
        });
      }

      cachedItems = items;
      cachedTextPlan = textPlan;
      offsetCacheUsedSinceClean = true;

      const probe = globalThis.__typoraScrollOffsetCacheProbe;
      if (probe && typeof probe === "object") {
        let reused = 0, fresh = 0;
        for (const p of plans) { reused += p.updates.length; fresh += p.newItems.length; }
        probe.recollectBatches = (probe.recollectBatches || 0) + 1;
        probe.reusedItemRefs = (probe.reusedItemRefs || 0) + reused;
        probe.newItemsAdopted = (probe.newItemsAdopted || 0) + fresh;
      }

      return { full: false, subtreeNodes: unionNodes, offsetMode: true, scopeInfos, token };
    };

    const paintStart = performance.now();
    let collectDone = 0;
    let rangeChanged = false;
    let offsetFrameActive = false, offsetScopeInfos = null, offsetFrameToken = -1;
    // 从开启切回关闭的首帧：清掉在开启期间未按位移删过的普通段变体，恢复主线 runCache 不变量。
    if (globalThis.__typoraEnableScrollLayerOffsetCache !== true && offsetCacheUsedSinceClean) clearRuns();
    if (cachedItems && rangeWatch.size) {
      const context = rangeContext();
      for (const item of rangeWatch) {
        if (!item || itemByNode.get(item.node) !== item) { rangeChanged = true; break; }
        if (item.nativeControl) {
          if (nativeControlStateKey(item.node, item.geometry, item.style, context) !== (item._nativeKey || "none")) { rangeChanged = true; break; }
          continue;
        }
        const key = rangeStateKey(item.node, item.geometry, item.style, context);
        if (key !== (item._rangeKey || "none")) { rangeChanged = true; break; }
      }
    }
    if (!cachedItems || atlasOverflow || rangeChanged) {
      fullCollect();
    } else if (layoutDirty) {
      // 只排了 fixed 子树时只重收这些子树；整树排版/首次收集才全量。
      const scopes = Array.isArray(options.layoutScopes) ? options.layoutScopes : null;
      const tracked = options.paintSources;
      let handled = false;
      deltaScopeGuardNeedsFull = false;
      const deltaScoped = options.layoutDeltaScoped === true;
      if (globalThis.__typoraDisableScopedIncrementalRefresh !== true
        && ((scopes && scopes.length) || deltaScoped)) {
        const live = recollectScopedIncremental(scopes || [], tracked, options.layoutSourceNodes, deltaScoped);
        if (live) { liveItemsThisFrame = live; handled = true; }
      }
      if (!handled) {
        if (deltaScoped && deltaScopeGuardNeedsFull) {
          fullCollect();
        } else if (scopes && scopes.length) {
          const fallbackTracked = deltaScoped && deltaRootPaintOnly && Array.isArray(tracked)
            ? tracked.filter((node) => node !== root) : tracked;
          const canStayScoped = (!treeDirty || sourcesCoveredByScopes(fallbackTracked, scopes))
            && !(deltaScoped && deltaRootExternalStyleChanged);
          if (canStayScoped) recollectScopes(scopes);
          else fullCollect();
        } else fullCollect();
      }
    } else if (treeDirty) {
      // 用「变化来源」而不是脏标记：markDirty 会把标记传给祖先，按祖先判断会把整棵子树重画。
      // boot 在 layout 之后取来本帧源列表；全部是已有 item 时直接使用，省掉全树扫描。
      // 只要含新节点（尚无 item）或列表为空，就回退旧扫描，保持新增/挂载语义一致。
      const probe = globalThis.__typoraPaintSourceProbe;
      let sources = [];
      let usedTracked = false;
      const tracked = options.paintSources;
      if (Array.isArray(tracked) && tracked.length && globalThis.__typoraDisablePaintSourceList !== true) {
        let usable = true;
        for (const node of tracked) {
          if (!node || (!node._paintSource && !node._styleAffectedSource) || !isElement(node)) continue;
          let attached = node;
          while (attached && attached !== root) attached = attached.parentElement;
          if (attached !== root) continue;
          if (!itemByNode.has(node)) { usable = false; break; }
          sources.push(node);
        }
        if (usable && sources.length) usedTracked = true;
      }
      if (!usedTracked) {
        sources = [];
        const stack = [root];
        let scannedNodes = 0;
        while (stack.length) {
          const node = stack.pop();
          scannedNodes += 1;
          if (!isElement(node)) continue;
          if (node._paintSource || node._styleAffectedSource) sources.push(node);
          for (const kid of node._children || node.children || []) stack.push(kid);
        }
        if (probe) {
          probe.scanFrames = (probe.scanFrames || 0) + 1;
          probe.scannedNodes = (probe.scannedNodes || 0) + scannedNodes;
        }
      } else if (probe) {
        probe.trackedFrames = (probe.trackedFrames || 0) + 1;
        probe.trackedSources = (probe.trackedSources || 0) + sources.length;
      }
      let needsCollect = sources.length === 0;
      const live = new Set();
      // 被普通（样式/结构）来源波及的 item 必须走完整刷新；仅文本来源可跳过世界矩阵/groupChain 重算。
      const fullRefresh = new Set();
      const textOnly = new Set();
      const textOnlyEnabled = globalThis.__typoraDisableTextOnlySceneRefresh !== true;
      for (const node of sources) {
        if (needsCollect) break;
        const item = itemByNode.get(node);
        // 没有 item = 新节点（或被视口裁掉）。
        if (!item) {
          const style = styleOfNode(node);
          const position = String(style.position || "").trim();
          const parent = node.parentElement;
          const siblings = parent ? (parent._children || parent.children || []) : [];
          let lastElement = null;
          for (let index = siblings.length - 1; index >= 0; index -= 1) {
            if (isElement(siblings[index])) { lastElement = siblings[index]; break; }
          }
          // 追加在 body 末尾的 fixed/absolute 浮层（飞牌、飘字、彩带）：它不参与
          // 文档流，单独收集它就够了。全量重收会把整页 56 个可见节点重算一遍，
          // 正是点牌后第一帧 30ms 的来源。
          if (parent === root && lastElement === node && (position === "fixed" || position === "absolute")) {
            let existing = false;
            const pending = [node];
            while (pending.length) {
              const current = pending.pop();
              if (itemByNode.has(current)) { existing = true; break; }
              for (const kid of current._children || current.children || []) pending.push(kid);
            }
            if (!existing) {
              const before = items.length;
              collect(node, [], false, true, style.color || "#000", 1, IDENTITY);
              for (let index = before; index < items.length; index += 1) live.add(items[index]);
              continue;
            }
          }
          // 变换类动画可能把裁掉的元素移进视口，那种情况必须重收。
          if (movedIntoViewport(node)) { needsCollect = true; break; }
          continue;
        }
        // textContent 同宽快路径：样式与几何未变，只重算文字计划，不重算 ancestry/world/opacity。
        if (node._paintTextSource && textOnlyEnabled && !(node.dirty && node.dirty.layout)) {
          // When the label was split off the box, only that pass needs a new
          // text plan; the box itself did not change.
          const textItem = item._textPass || item;
          live.add(textItem);
          textOnly.add(textItem);
          continue;
        }
        // 结构变化（新增节点/改 display/position）会带 layout 标记，必须全量重收。
        if (node.dirty && node.dirty.layout) { needsCollect = true; break; }
        const style = styleOfNode(node);
        const hidden = String(style.display || "block") === "none" || String(style.visibility || "visible") === "hidden";
        const positioned = isPositioned(style);
        if (hidden) { needsCollect = true; break; }
        if (!item.positioned && positioned) { needsCollect = true; break; }
        live.add(item);
        fullRefresh.add(item);
        if (item._textPass) { live.add(item._textPass); fullRefresh.add(item._textPass); }
        const walk = [node];
        while (walk.length) {
          const cur = walk.pop();
          for (const kid of cur._children || cur.children || []) {
            const kidItem = itemByNode.get(kid);
            if (kidItem) {
              live.add(kidItem);
              fullRefresh.add(kidItem);
              if (kidItem._textPass) { live.add(kidItem._textPass); fullRefresh.add(kidItem._textPass); }
            }
            walk.push(kid);
          }
        }
      }
      if (needsCollect) {
        fullCollect();
      } else {
        // 纯滚动（!layoutDirty 纯绘制增量帧）下，对偏移变化的滚动容器做局部子树重收，补齐滚前被 CULL_MARGIN
        // 裁掉、滚后进入视口的项；非滚动帧 sources 不含偏移变化的滚动容器，scrollRecollected 为 null，路径与旧版逐字一致。
        const scrollScopes = options.layoutKind != null && options.layoutKind !== "none"
          ? [] : findChangedScrollScopes(sources);
        const scrollRecollected = scrollScopes.length
          ? (scrollLayerOffsetCacheEnabled() ? recollectScrollScopesOffsetAware(scrollScopes) : recollectScrollScopes(scrollScopes))
          : null;
        if (scrollRecollected && scrollRecollected.full) {
          liveItemsThisFrame = null;
        } else {
          const nextLive = new Set();
          for (const item of live) {
            if (scrollRecollected && scrollRecollected.subtreeNodes.has(item.node)) continue;
            nextLive.add(item);
            if (textOnly.has(item) && !fullRefresh.has(item)) refreshTextPlan(item, item.style || styleOfNode(item.node));
            else refreshItem(item);
          }
          // 这些 item 的样式/变换/字形已在原地更新；旧静态段纹理不再代表它们。
          // 偏移缓存原地复用且已校验纯偏移不变的 scope 内 item 不在 nextLive 里，不删其段纹理；
          // 默认/非偏移路径仍传完整 live，行为与主线逐字一致。
          if (scrollRecollected && scrollRecollected.offsetMode === true && globalThis.__typoraEnableScrollLayerOffsetCache === true) {
            if (nextLive.size) dropRunsContaining(nextLive);
          } else if (live.size) {
            dropRunsContaining(live);
          }
          liveItemsThisFrame = scrollRecollected ? nextLive : live;
        }
        if (scrollRecollected && scrollRecollected.offsetMode === true && globalThis.__typoraEnableScrollLayerOffsetCache === true) {
          offsetFrameActive = true;
          offsetScopeInfos = scrollRecollected.scopeInfos || null;
          offsetFrameToken = scrollRecollected.token;
        }
      }
    }
    collectDone = performance.now();
    // 记录本帧收集后的滚动偏移快照（放在 collectDone 之后，不计入 collectMs 诊断值）。
    snapshotScrollOffsets();

    // 文字图集一次上传：所有行共享同一张纹理。
    // 只有真的光栅化了新字形才重传：2048² RGBA 是 16MB，每次重绘都传一遍，
    // 单这一项就能吃掉几毫秒，而绝大多数帧的图集没有任何变化。
    if (textPlan.length) {
      const uploadProbe = globalThis.__typoraGlyphUploadProbe;
      if (!textTexture) {
        if (atlas.size > 0) {
          textTexture = renderer.createTexture(atlas.canvas);
          textTextureVersion = atlas.version;
          atlas.takeUpload();
          if (uploadProbe && typeof uploadProbe === "object") {
            uploadProbe.full = (uploadProbe.full || 0) + 1;
            uploadProbe.bytes = (uploadProbe.bytes || 0) + atlas.canvas.width * atlas.canvas.height * 4;
          }
        }
      } else if (textTextureVersion !== atlas.version) {
        const upload = atlas.takeUpload();
        const forceFull = globalThis.__typoraDisableGlyphAtlasPartialUpload === true;
        if (!upload || upload.full || !upload.rect || forceFull) {
          renderer.updateTexture(textTexture, atlas.canvas);
          if (uploadProbe && typeof uploadProbe === "object") {
            uploadProbe.full = (uploadProbe.full || 0) + 1;
            uploadProbe.bytes = (uploadProbe.bytes || 0) + atlas.canvas.width * atlas.canvas.height * 4;
          }
        } else {
          renderer.updateTextureRegion(textTexture, atlas.canvas, upload.rect);
          if (uploadProbe && typeof uploadProbe === "object") {
            uploadProbe.region = (uploadProbe.region || 0) + 1;
            uploadProbe.regionPixels = (uploadProbe.regionPixels || 0) + upload.rect[2] * upload.rect[3];
            uploadProbe.bytes = (uploadProbe.bytes || 0) + upload.rect[2] * upload.rect[3] * 4;
          }
        }
        textTextureVersion = atlas.version;
      }
    }
    // 外部驱动的画布（three.js 的 #stage）：它的内容每帧都在变，但我们收不到 DOM 改动，
    // 所以不能靠脏标记判断——由这里告诉帧循环「下一帧还要画，但不用重排」。
    // 少了这条，首页的 3D 场景会被冻在第一帧（页面级像素差 0.50% → 65%）。
    const isCanvasNode = (item) => {
      const tag = String(item.node.tagName || item.node.tag || "").toLowerCase();
      return tag === "canvas" && !!(item.node.attrs && item.node.attrs.canvasRef);
    };
    const dynamic = items.some(isCanvasNode);

    const computeGlyphsFor = (item, entry) => {
      const quads = [];
      const shadows = [];
      const style = item.style || {};
      const opts = { scale: entry.rasterScale || 1 };
      for (const line of entry.lines) {
        const run = atlas.lineQuads(entry.font, entry.spacing, line, entry.fill, entry.stroke, entry.variant, opts);
        for (const quad of run.quads) quads.push(quad);
        if (entry.shadow) {
          const shadowRun = atlas.lineQuads(entry.font, entry.spacing, line, entry.shadow.fill, entry.shadowStroke, entry.variant, opts);
          for (const quad of shadowRun.quads) {
            shadows.push({
              ...quad,
              rect: [quad.rect[0] + entry.shadow.x, quad.rect[1] + entry.shadow.y, quad.rect[2], quad.rect[3]]
            });
          }
        }
      }
      const decorations = textDecorationsOf(style, entry.lines);
      return { texture: textTexture, quads, shadows, decorations, clips: item.clipChain };
    };
    const glyphsFor = (item) => {
      if (skipText) return null;
      const probe = glyphPlanProbeOf();
      const t0 = probe ? performance.now() : 0;
      if (probe) probe.glyphsForCalls = (probe.glyphsForCalls || 0) + 1;
      const done = (kind) => {
        if (!probe) return;
        probe[kind] = (probe[kind] || 0) + 1;
        probe.glyphsForMs = +((Number(probe.glyphsForMs) || 0) + (performance.now() - t0)).toFixed(3);
      };
      if (item._glyphs) { done("glyphsForItemHits"); return item._glyphs; }
      const entry = textByItem.get(item);
      if (!entry) { done("glyphsForNoEntry"); return null; }
      if (globalThis.__typoraDisableGlyphPlanCache === true) {
        const result = computeGlyphsFor(item, entry);
        item._glyphs = result;
        done("glyphsForBypass");
        return result;
      }
      const state = glyphNodeCache.get(item.node);
      const key = glyphPlanCacheKeyOf(entry);
      if (state && state.glyphKey === key && state.glyphEpoch === glyphPlanEpoch) {
        const result = {
          texture: textTexture,
          quads: state.quads,
          shadows: state.shadows,
          decorations: state.decorations,
          clips: item.clipChain
        };
        item._glyphs = result;
        done("glyphsForPlanHits");
        return result;
      }
      const result = computeGlyphsFor(item, entry);
      item._glyphs = result;
      let next = state;
      if (!next) {
        next = {};
        glyphNodeCache.set(item.node, next);
      }
      next.glyphKey = key;
      next.glyphEpoch = glyphPlanEpoch;
      next.quads = result.quads;
      next.shadows = result.shadows;
      next.decorations = result.decorations;
      done("glyphsForMisses");
      return result;
    };

    const clearColor = parseColorAlpha?.(options.background || "#000") || [0, 0, 0, 1];
    renderer.clear(options.transparentClear ? [clearColor[0], clearColor[1], clearColor[2], 0] : clearColor);
    let drawn = 0;
    let drawCalls = 0;
    // 诊断分项（boot 的 [typora-perf] 采样读取）：画布纹理更新 / backdrop 模糊 / 图层贴图 / present。
    const diag = { canvasMs: 0, backdropMs: 0, layerMs: 0, presentMs: 0, backdropN: 0, drawItemMs: 0, glyphsMs: 0, rendererDrawMs: 0, buildRunMs: 0, backdropWho: [], buildWho: [] };
    const drawItem = (item) => {
      drawCalls += 1;
      const diagT0 = performance.now();
      const glyphsT0 = performance.now();
      const glyphs = glyphsFor(item);
      diag.glyphsMs += performance.now() - glyphsT0;
      // Synthetic second pass for an element whose own text must paint above
      // its negative-z children: box, border, bitmap and backdrop were already
      // painted by the first pass.
      const textPassOnly = item._textPassOnly === true;
      // backdrop-filter：把背后的画面模糊贴回来再画自己的背景（CSS 合成语义）。
      // 默认交给 renderer.draw 在元素/祖先 opacity 组内、背景之前画（options.backdrop）；
      // 回退开关 __typoraDisableBackdropGroupOrder=true 时保留旧的组外预调用。
      const legacyBackdrop = globalThis.__typoraDisableBackdropGroupOrder === true;
      const backdropRadius = itemBackdropRadius(item, textPassOnly);
      if (backdropRadius > 0) {
        diag.backdropN += 1;
        const who = String(item.node.tagName || item.node.tag || "?") + "." + String(item.node.className || "").trim().replace(/\s+/g, ",");
        if (diag.backdropWho.length < 6 && !diag.backdropWho.includes(who)) diag.backdropWho.push(who + "@" + Math.round(item.geometry[2]) + "x" + Math.round(item.geometry[3]));
      }
      if (backdropRadius > 0 && legacyBackdrop) {
        const bt0 = performance.now();
        renderer.backdropBlur(item.geometry, backdropRadius, item.style, item.transform);
        diag.backdropMs += performance.now() - bt0;
      }
      renderer.setClip(item.clipChain);
      // UINode 的 tagName 是大写（"CANVAS"）：不忽略大小写，游戏自己的画面会被当成无纹理节点。
      const tag = String(item.node.tagName || item.node.tag || "").toLowerCase();
      const bitmap = textPassOnly ? null : (tag === "canvas"
        ? bitmapForCanvas(item.node)
        : (tag === "img" ? bitmapForImage(item.node, item.style)
          : (tag === "svg" ? bitmapForSvg(item.node, item.style, item.geometry) : null)));
      const transform = item.transform || { matrix: IDENTITY, origin: [0, 0] };
      // 直绘合成（transparentClear）时根元素盒子不参与：three 画面就是背景，
      // 根背景色若以不透明填充进 UI FBO，会在混合合成时盖住整个场景。
      const extra = globalThis.__typoraDisableDrawStyleCache === true
        ? { skipBox: skipBoxes || textPassOnly || (options.transparentClear && item.node === root), skipText, ancestorOpacity: item.ancestorOpacity, skipOwnOpacity: true, groupChain: resolveChainTextures(item.groupChain), backdrop: legacyBackdrop ? 0 : backdropRadius, range: item.range || null }
        : ensureItemDrawExtra(item, textPassOnly, backdropRadius, legacyBackdrop);
      const backdropMsBefore = backdropRadius > 0 && !legacyBackdrop && typeof renderer.backdropMs === "number" ? renderer.backdropMs : 0;
      const rdT0 = performance.now();
      if (renderer.draw(item.geometry, item._nativeDrawStyle || item.style, bitmap, item.content, transform, glyphs, extra)) drawn += 1;
      // 原生控件外观部件紧跟本盒之后绘制（同裁剪链、同 opacity 组链、同祖先变换）。
      if (item.nativeControl && !extra.skipBox && Array.isArray(item.nativeControl.parts)) {
        const nativeExtra = {
          skipBox: false, skipText: true, ancestorOpacity: extra.ancestorOpacity,
          skipOwnOpacity: true, groupChain: extra.groupChain, backdrop: 0
        };
        for (const part of item.nativeControl.parts) {
          if (!part || !part.rect || !part.style) continue;
          if (renderer.draw(part.rect, part.style, null, part.rect, nativePartTransform(transform, part), null, nativeExtra)) drawn += 1;
        }
      }
      if (backdropRadius > 0 && !legacyBackdrop && typeof renderer.backdropMs === "number") diag.backdropMs += renderer.backdropMs - backdropMsBefore;
      diag.rendererDrawMs += performance.now() - rdT0;
      if (tag === "canvas") diag.canvasMs += performance.now() - diagT0;
      diag.drawItemMs += performance.now() - diagT0;
    };

    /**
     * 把一个静态段渲染成纹理：包围盒按「变换后四角 + 阴影/文字外扩」取，
     * 只存这一块（整屏 RGBA 在 1440×900 下是 5MB，11 段就 57MB）。
     */
    const buildRun = (segmentItems) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      let margin = 8;
      for (const item of segmentItems) {
        const g = item.geometry;
        const m = item.transform ? item.transform.matrix : IDENTITY;
        for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const px = g[0] + u * g[2];
          const py = g[1] + v * g[3];
          const qx = m[0] * px + m[2] * py + m[4];
          const qy = m[1] * px + m[3] * py + m[5];
          x0 = Math.min(x0, qx); y0 = Math.min(y0, qy);
          x1 = Math.max(x1, qx); y1 = Math.max(y1, qy);
        }
        const shadow = String(item.style.boxShadow || "");
        const numbers = shadow.match(/-?\d+(?:\.\d+)?/g);
        if (numbers) for (const raw of numbers) margin = Math.max(margin, Math.abs(Number(raw)) + 8);
      }
      const bx = Math.max(0, Math.floor(x0 - margin));
      const by = Math.max(0, Math.floor(y0 - margin));
      const bw = Math.min(viewport.width, Math.ceil(x1 + margin)) - bx;
      const bh = Math.min(viewport.height, Math.ceil(y1 + margin)) - by;
      // 整段都在视口外（长页面的后半段）：不建纹理，交给调用方跳过。
      if (!(bw > 0 && bh > 0)) return null;
      const bytes = bw * bh * 4;
      if (runBytes + bytes > RUN_BUDGET) {
        // 超预算就先清空重来（段数真正稳定的页面很少触发）。
        clearRuns();
      }
      const buildProbe = globalThis.__typoraBuildRunProbe;
      const buildProbeOn = !!(buildProbe && typeof buildProbe === "object");
      const buildProbeStart = buildProbeOn ? performance.now() : 0;
      const begin0 = buildProbeOn ? performance.now() : 0;
      renderer.beginLayer(0);
      const begin1 = buildProbeOn ? performance.now() : 0;
      for (const item of segmentItems) drawItem(item);
      const drawEnd = buildProbeOn ? performance.now() : 0;
      const texture = renderer.captureLayer([bx, by, bw, bh]);
      const captureEnd = buildProbeOn ? performance.now() : 0;
      renderer.endLayer();
      if (buildProbeOn) {
        const buildProbeEnd = performance.now();
        buildProbe.calls = (buildProbe.calls || 0) + 1;
        buildProbe.totalMs = (buildProbe.totalMs || 0) + (buildProbeEnd - buildProbeStart);
        buildProbe.beginMs = (buildProbe.beginMs || 0) + (begin1 - begin0);
        buildProbe.drawMs = (buildProbe.drawMs || 0) + (drawEnd - begin1);
        buildProbe.captureMs = (buildProbe.captureMs || 0) + (captureEnd - drawEnd);
        buildProbe.endMs = (buildProbe.endMs || 0) + (buildProbeEnd - captureEnd);
        buildProbe.items = (buildProbe.items || 0) + segmentItems.length;
        buildProbe.regionPixels = (buildProbe.regionPixels || 0) + bw * bh;
        buildProbe.viewportPixels = (buildProbe.viewportPixels || 0) + viewport.width * viewport.height;
      }
      if (!texture) return null;
      runBytes += bytes;
      return {
        count: segmentItems.length, texture, region: [bx, by, bw, bh], bytes, items: segmentItems,
        staticTx: segmentItems.map((it) => (it.transform ? it.transform.matrix[4] : 0)),
        staticTy: segmentItems.map((it) => (it.transform ? it.transform.matrix[5] : 0))
      };
    };

    const runEntryMatchesPositions = (entry, segmentItems) => {
      const tx = entry.staticTx, ty = entry.staticTy;
      if (!tx || !ty || tx.length !== segmentItems.length) return false;
      for (let i = 0; i < segmentItems.length; i += 1) {
        const m = segmentItems[i].transform ? segmentItems[i].transform.matrix : IDENTITY;
        if (tx[i] !== m[4] || ty[i] !== m[5]) return false;
      }
      return true;
    };

    // 纯垂直偏移段缓存（开关 __typoraEnableScrollLayerOffsetCache 开启时生效，默认关）：
    // 烘焙区域 R_bake 水平取容器可见裁剪框 x 跨度（天然 <= 视口宽），垂直取段内 item 变换后包围盒 ± 16px（run 已按 rh<=视口高切块）。
    // 用 beginRunLayer 支持负 by（覆盖滚前/滚后位于视口外 CULL_MARGIN 内的项），烘焙时仅省略容器自身的 ownClip（保留外层祖先与内部裁剪），
    // 因此 entry.texture 包含段内每个 item 的全部垂直像素；纯垂直平移 (dx=0) 后可见目标像素 p 的烘焙源 q=(p_x, p_y-dy) 必在 R_bake 内，
    // 无需任何缺口补画（未命中像素为透明，不改变主目标）。Stage 1 只做 drawLayer 平移 + captureLayer(visibleRect) 截取，再在主目标按原尺寸 1:1 贴回。
    const OFFSET_BAKE_SLOT = 4;
    const OFFSET_STAGE_SLOT = 3;

    const offsetItemVerticalSpan = (segmentItems) => {
      let y0 = Infinity, y1 = -Infinity;
      for (const item of segmentItems) {
        const g = item.geometry, m = item.transform ? item.transform.matrix : IDENTITY;
        for (const [u, v] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
          const px = g[0] + u * g[2], py = g[1] + v * g[3];
          const qy = m[1] * px + m[3] * py + m[5];
          if (qy < y0) y0 = qy;
          if (qy > y1) y1 = qy;
        }
      }
      const ry = Math.floor(y0 - 16);
      const rh = Math.ceil(y1 + 16) - ry;
      return { ry, rh };
    };

    const buildOffsetRun = (segmentItems, scope, visibleRect) => {
      const { ry, rh } = offsetItemVerticalSpan(segmentItems);
      const region = [visibleRect[0], ry, visibleRect[2], rh];
      const [bx, by, bw, bh] = region;
      if (!(bw > 0 && bh > 0) || bh > Math.floor(viewport.height)) return null;
      const bytes = bw * bh * 4;
      if (offsetRunBytes + bytes > RUN_BUDGET) clearOffsetRuns();
      const scopeBox = boxOf(scope);
      const scopeStyle = styleOfNode(scope);
      renderer.beginRunLayer(region, OFFSET_BAKE_SLOT);
      const saved = segmentItems.map((it) => [it, it.clipChain, it._glyphs]);
      try {
        for (const it of segmentItems) {
          if (Array.isArray(it.clipChain)) {
            it.clipChain = it.clipChain.filter((c) => !(c && c.style === scopeStyle && sameBoxValue(c.rect, scopeBox)));
          }
          it._glyphs = undefined;
        }
        for (const item of segmentItems) drawItem(item);
      } finally {
        for (const [it, cc, gg] of saved) {
          it.clipChain = cc;
          it._glyphs = gg;
        }
      }
      const texture = renderer.captureLayer(region);
      renderer.endLayer();
      if (!texture) return null;
      offsetRunBytes += bytes;
      const curScroll = scrollOffsetOf(scope);
      return {
        count: segmentItems.length,
        texture,
        region,
        bytes,
        items: segmentItems.slice(),
        pasteTexture: null,
        offsetMeta: {
          scope,
          bakedScrollLeft: curScroll.x,
          bakedScrollTop: curScroll.y,
          itemTx: segmentItems.map((it) => (it.transform ? it.transform.matrix[4] : 0)),
          itemTy: segmentItems.map((it) => (it.transform ? it.transform.matrix[5] : 0)),
          itemStyles: segmentItems.map((it) => it.style),
          itemGeoms: segmentItems.map((it) => (it.geometry ? it.geometry.slice() : null))
        }
      };
    };

    // 计算当前容器自身裁剪框 ∩ 外层祖先纯矩形 clip ∩ 视口边界的整数可见矩形（贴回只落在此矩形内，绝不外溢）。
    const computeOffsetVisibleRect = (scope, sItem, info) => {
      if (!sItem || sItem.node !== scope || sItem._textPassOnly || !sItem.transform || !Array.isArray(sItem.clipChain)) return null;
      if (!info.scopeClipsOverflow) return null;
      const scopeClipBox = offsetClipScreenBox({ rect: sItem.geometry, style: sItem.style, world: sItem.transform.matrix });
      if (!scopeClipBox) return null;
      let x0 = 0, y0 = 0, x1 = viewport.width, y1 = viewport.height;
      const cut = (l, t, r, b) => {
        x0 = Math.max(x0, l); y0 = Math.max(y0, t);
        x1 = Math.min(x1, r); y1 = Math.min(y1, b);
      };
      cut(scopeClipBox[0], scopeClipBox[1], scopeClipBox[2], scopeClipBox[3]);
      for (const c of sItem.clipChain) {
        const cb = offsetClipScreenBox(c);
        if (!cb) return null;
        cut(cb[0], cb[1], cb[2], cb[3]);
      }
      const rx = Math.max(0, Math.round(x0)), ry = Math.max(0, Math.round(y0));
      const rx1 = Math.min(Math.floor(viewport.width), Math.round(x1));
      const ry1 = Math.min(Math.floor(viewport.height), Math.round(y1));
      const rw = rx1 - rx, rh = ry1 - ry;
      if (!(rw > 0 && rh > 0) || rw > viewport.width || rh > viewport.height) return null;
      return [rx, ry, rw, rh];
    };

    const validateOffsetEntry = (entry, segmentItems, dx, dy, scope, info, sItem, live) => {
      const meta = entry.offsetMeta;
      if (!meta || meta.scope !== scope || !entry.items || entry.items.length !== segmentItems.length) return false;
      if (!meta.itemTx || meta.itemTx.length !== segmentItems.length) return false;
      if (!Number.isFinite(dx) || !Number.isFinite(dy) || dx !== 0) return false;
      const outerCount = info.outerClipCount;
      const sClipArr = sItem.clipChain;
      for (let i = 0; i < segmentItems.length; i += 1) {
        const it = segmentItems[i];
        if (!it || !it.node || it.node === scope || !info.subtreeNodes.has(it.node)) return false;
        if ((live && live.has(it)) || isCanvasItem(it) || hasBackdrop(it)) return false;
        const m = it.transform && it.transform.matrix;
        if (!m || Math.abs((m[4] - meta.itemTx[i]) - dx) > 1e-4 || Math.abs((m[5] - meta.itemTy[i]) - dy) > 1e-4) return false;
        if (!sameBoxValue(it.geometry, meta.itemGeoms[i])) return false;
        if (it.style !== meta.itemStyles[i] && renderStyleDiffers(meta.itemStyles[i], it.style)) return false;
        const cc = it.clipChain;
        if (!Array.isArray(cc) || cc.length <= outerCount || !cc[outerCount]) return false;
        for (let k = 0; k < outerCount; k += 1) {
          const a = cc[k], b = sClipArr[k];
          if (!a || !b || !sameBoxValue(a.rect, b.rect)) return false;
        }
        if (!sameBoxValue(cc[outerCount].rect, sItem.geometry)) return false;
      }
      return true;
    };

    const drawOffsetSegment = (segment, visibleRect) => {
      const scope = segment.offsetScope;
      const info = offsetScopeInfos && offsetScopeInfos.get(scope);
      if (!info) return false;
      const sItem = itemByNode.get(scope);
      const outerCount = info.outerClipCount;
      if (!sItem || sItem._textPassOnly || !Array.isArray(sItem.clipChain) || sItem.clipChain.length !== outerCount) return false;

      const head = segment.items[0];
      const cachedVariants = offsetRunCache.get(head);
      let variants = cachedVariants || [];
      let entry = cachedVariants
        ? cachedVariants.find((v) => v.offsetMeta && v.offsetMeta.scope === scope
          && v.items && v.items.length === segment.items.length
          && v.items.every((it, index) => it === segment.items[index]))
        : null;
      let built = false;
      if (entry) {
        const curOff = scrollOffsetOf(scope);
        const tdx = entry.offsetMeta.bakedScrollLeft - curOff.x;
        const tdy = entry.offsetMeta.bakedScrollTop - curOff.y;
        const ps = svgRasterScale || 1;
        const shiftOk = tdx === 0 && Number.isInteger(tdy * ps);
        if (!shiftOk || !validateOffsetEntry(entry, segment.items, tdx, tdy, scope, info, sItem, live)) {
          variants = variants.filter((v) => v !== entry);
          dropOffsetRun(entry);
          if (variants.length) offsetRunCache.set(head, variants);
          else offsetRunCache.delete(head);
          entry = null;
          bumpOffsetProbe("offsetEntryInvalidated");
        }
      }
      if (!entry) {
        entry = buildOffsetRun(segment.items, scope, visibleRect);
        if (!entry) return false;
        variants = offsetRunCache.get(head) || variants;
        variants.push(entry);
        while (variants.length > 8) dropOffsetRun(variants.shift());
        offsetRunCache.set(head, variants);
        built = true;
      }
      const curScroll = scrollOffsetOf(scope);
      const dx = entry.offsetMeta.bakedScrollLeft - curScroll.x;
      const dy = entry.offsetMeta.bakedScrollTop - curScroll.y;
      const ps = svgRasterScale || 1;
      if (dx !== 0 || !Number.isInteger(dy * ps)) return false;
      if (!validateOffsetEntry(entry, segment.items, dx, dy, scope, info, sItem, live)) {
        bumpOffsetProbe("offsetEntryRejected");
        return false;
      }
      const shiftedRegion = [entry.region[0] + dx, entry.region[1] + dy, entry.region[2], entry.region[3]];
      const layerT0 = performance.now();
      // 预取平移后可见区贴图（Stage 1 层内零 drawItem，纯预乘纹理平移截取）。
      renderer.beginRunLayer(visibleRect, OFFSET_STAGE_SLOT);
      renderer.drawLayer(entry.texture, shiftedRegion);
      const pastedTex = renderer.captureLayer(visibleRect, entry.pasteTexture || undefined);
      renderer.endLayer();
      if (!pastedTex) return false;
      entry.pasteTexture = pastedTex;
      // 底衬：对烘焙源落在视口外（NDC 裁剪外未能进烘焙）的可见前缘条带项，在主目标用正常 clipChain 先画底衬；
      // 随后平移纹理在上层贴回（不透明纹理像素覆盖底衬，纹理透明处露出底衬，互补且不外溢容器 clip）。
      const needUnderlay = (dy !== 0 || dx !== 0);
      if (needUnderlay) {
        renderer.setClip(null);
        for (const it of segment.items) {
          // 烘焙源 q = (几何中心当前屏幕位置 - d) 是否落在视口 [0,W]x[0,H] 外
          const m = it.transform.matrix, g = it.geometry;
          const cxs = m[0] * (g[0] + g[2] * 0.5) + m[2] * (g[1] + g[3] * 0.5) + m[4];
          const cys = m[1] * (g[0] + g[2] * 0.5) + m[3] * (g[1] + g[3] * 0.5) + m[5];
          const qx = cxs - dx, qy = cys - dy;
          if (qx < 0 || qx > viewport.width || qy < 0 || qy > viewport.height) drawItem(it);
        }
      }
      renderer.setClip(null);
      renderer.drawLayer(pastedTex, visibleRect);
      renderer.setClip(null);
      diag.layerMs += performance.now() - layerT0;
      if (built) runBuilds += 1;
      else runHits += 1;
      layerUsed = true;
      drawn += segment.items.length;
      bumpOffsetProbe(built ? "offsetBuilds" : "offsetHits");
      return true;
    };

    // 绘制顺序：**按树序逐个元素画完**（背景 → 边框 → 文字），定位盒留到最后。
    //
    // 曾经照搬 render-golden 的两阶段（先所有块背景、再所有文字），在黄金用例上没问题，
    // 但真实页面里「前一个兄弟的文字」会画到「后一个兄弟的背景」之上——羊了个羊的标题
    // 幽灵一样透到关卡卡上面。Chrome 是按树序逐个元素绘制的。
    const order = [];
    for (let index = 0; index < items.length; index += 1) if (!items[index].positioned) order.push(index);
    for (let index = 0; index < items.length; index += 1) if (items[index].positioned) order.push(index);

    // 静态 UI 图层：以绘制序列里**最后一个动态项**为界（canvas 每帧在变；
    // backdrop-filter 要采样当前画面），它之后的项与帧内容无关，只需画一次。
    const hasBackdrop = (item) => {
      const raw = item.style.backdropFilter || item.style.WebkitBackdropFilter;
      return Boolean(raw && /blur\(/i.test(raw));
    };
    const isCanvasItem = (item) => {
      const tag = String(item.node.tagName || item.node.tag || "").toLowerCase();
      return tag === "canvas" && !!(item.node.attrs && item.node.attrs.canvasRef);
    };
    // 分段：动态项（canvas / backdrop / 动画子树）把绘制序列切成若干静态段。
    // 每个静态段渲染一次到离屏纹理（按包围盒裁剪），之后每帧只贴一次；
    // 动画帧只重画动态子树，静态部分完全不碰。
    const live = liveItemsThisFrame;
    const layerAllowed = !skipText && !skipBoxes && options.uiLayer !== false
      && globalThis.__typoraNoLayer !== true;
    if (!layerAllowed) clearRuns();
    if (runAtlasVersion !== atlas.version) {
      // 段纹理存的是像素，图集变化不影响它；这里只记录版本，不做失效。
      runAtlasVersion = atlas.version;
    }
    if (options.redrawUi === true) clearRuns();

    const segments = [];
    let run = null;
    if (!offsetFrameActive) {
      for (let at = 0; at < order.length; at += 1) {
        const item = items[order[at]];
        const isLive = (live && live.has(item)) || isCanvasItem(item) || hasBackdrop(item);
        if (isLive) {
          if (run) { segments.push(run); run = null; }
          segments.push({ liveItem: item });
        } else {
          if (run && run.group !== item.fixedGroup) { segments.push(run); run = null; }
          if (!run) run = { items: [], group: item.fixedGroup };
          run.items.push(item);
        }
      }
      if (run) segments.push(run);
    } else {
      // 偏移帧按 (fixedGroup, 是否静止, 本步位移, 所属滚动容器) 聚合连续项：
      // 静止项仍进普通 runCache；统一随同一容器纯偏移的项进 offsetRunCache 偏移平移；其余非静止项直接 drawItem。
      for (let at = 0; at < order.length; at += 1) {
        const item = items[order[at]];
        const isLive = (live && live.has(item)) || isCanvasItem(item) || hasBackdrop(item);
        if (isLive) {
          if (run) { segments.push(run); run = null; }
          segments.push({ liveItem: item });
          continue;
        }
        const tokOk = item._offsetPureToken === offsetFrameToken;
        const rawDx = tokOk && Number.isFinite(item._offsetStepDx) ? item._offsetStepDx : 0;
        const rawDy = tokOk && Number.isFinite(item._offsetStepDy) ? item._offsetStepDy : 0;
        const info = tokOk && item._offsetScopeNode && offsetScopeInfos ? offsetScopeInfos.get(item._offsetScopeNode) : null;
        const isMoving = rawDx !== 0 || rawDy !== 0;
        const sdx = isMoving ? rawDx : 0, sdy = isMoving ? rawDy : 0;
        const offsetScope = isMoving && info && sdx === info.dx && sdy === info.dy
          && item.node !== info.scope && info.subtreeNodes.has(item.node) ? info.scope : null;
        const nonStationary = isMoving;
        const groupScope = isMoving ? (offsetScope || item) : null;

        if (run && (run.group !== item.fixedGroup || run.nonStationary !== nonStationary
          || run.stepDx !== sdx || run.stepDy !== sdy || run.groupScope !== groupScope)) {
          segments.push(run);
          run = null;
        }
        // 偏移 run 垂直切块保证烘焙包围盒高度不超过 beginRunLayer 目标高度上限（<= 视口高），每块完整覆盖块内全部 item。
        if (run && offsetScope) {
          const nextItems = [...run.items, item];
          const v = offsetItemVerticalSpan(nextItems);
          if (v.rh > Math.floor(viewport.height)) {
            segments.push(run);
            run = null;
          }
        }
        if (!run) run = { items: [], group: item.fixedGroup, nonStationary, stepDx: sdx, stepDy: sdy, groupScope, offsetScope };
        run.items.push(item);
      }
      if (run) segments.push(run);
    }

    let layerUsed = false;
    let runBuilds = 0;
    let runHits = 0;

    for (const segment of segments) {
      if (segment.liveItem) { drawItem(segment.liveItem); continue; }
      if (!layerAllowed || segment.items.length < 4) {
        for (const item of segment.items) drawItem(item);
        continue;
      }
      if (offsetFrameActive && (segment.offsetScope || segment.nonStationary)) {
        let pasted = false;
        if (segment.offsetScope && typeof renderer.beginRunLayer === "function" && typeof renderer.captureLayer === "function") {
          const info = offsetScopeInfos && offsetScopeInfos.get(segment.offsetScope);
          const sItem = info ? itemByNode.get(segment.offsetScope) : null;
          const visibleRect = info && sItem ? computeOffsetVisibleRect(segment.offsetScope, sItem, info) : null;
          if (visibleRect) pasted = drawOffsetSegment(segment, visibleRect);
        }
        if (!pasted) {
          for (const item of segment.items) drawItem(item);
          drawn += segment.items.length;
        }
        continue;
      }
      const head = segment.items[0];
      const cachedVariants = runCache.get(head);
      let entry = cachedVariants
        ? cachedVariants.find((v) => v.items && v.items.length === segment.items.length
          && v.items.every((it, index) => it === segment.items[index]))
        : null;
      if (globalThis.__typoraEnableScrollLayerOffsetCache === true && offsetCacheUsedSinceClean && entry
        && !runEntryMatchesPositions(entry, segment.items)) entry = null;
      if (!entry) {
        const brT0 = performance.now();
        entry = buildRun(segment.items);
        diag.buildRunMs += performance.now() - brT0;
        if (diag.buildWho.length < 8) {
          const h = segment.items[0];
          const who = String(h.node.tagName || h.node.tag || "?") + "." + String(h.node.className || "").trim().replace(/\s+/g, ",")
            + "@" + Math.round(h.geometry[2]) + "x" + Math.round(h.geometry[3]) + " n=" + segment.items.length;
          if (!diag.buildWho.includes(who)) diag.buildWho.push(who);
        }
        if (!entry) {
          for (const item of segment.items) drawItem(item);
          continue;
        }
        const variants = runCache.get(head) || [];
        variants.push(entry);
        while (variants.length > 8) dropRun(variants.shift());
        runCache.set(head, variants);
        runBuilds += 1;
      } else {
        runHits += 1;
      }
      const layerT0 = performance.now();
      renderer.drawLayer(entry.texture, entry.region);
      diag.layerMs += performance.now() - layerT0;
      layerUsed = true;
      drawn += segment.items.length;
    }
    // 画完清脏。
    //
    // markDirty 会把标记一路传播到祖先，isDirty(root) 又递归检查整棵树；而这里
    // 原来不清任何标记，于是**第一次改动之后每帧都判定为脏**，全量重排 + 全量重绘
    // 永不停止：空闲帧 43ms、一次点击触发 7 帧、点击到看见变化 41ms（原版 17ms）。
    // 必须按整棵树清，不能只清 items 里的：隐藏节点（display:none）、零尺寸盒子
    // 不会进 items，留着标记就又是死循环。
    // 整帧画在离屏 FBO 里，最后一次性贴到屏幕。
    const presentT0 = performance.now();
    renderer.present();
    diag.presentMs += performance.now() - presentT0;
    // 树没脏时不需要走整棵树清标记（每帧少一次全树遍历）。
    if (treeDirty) {
      const clearProbe = globalThis.__typoraDirtyClearProbe;
      const handled = typeof options.clearDirty === 'function' ? options.clearDirty(root) === true : false;
      if (handled) {
        if (clearProbe) clearProbe.trackedFrames = (clearProbe.trackedFrames || 0) + 1;
      } else {
        clearDirtyTree(root);
        if (clearProbe) clearProbe.fullFrames = (clearProbe.fullFrames || 0) + 1;
      }
    }
    previousLiveItems = live ? Array.from(live) : [];
    return {
      drawn, items: items.length, texts: textPlan.length, cells: atlas.size,
      overflow: atlas.overflow, dynamic, layer: layerUsed,
      drawCalls, runBuilds, runHits, liveCount: live ? live.size : 0,
      segCount: segments.length, atlas: atlas.usage,
      collectMs: +(collectDone - paintStart).toFixed(2),
      drawMs: +(performance.now() - collectDone).toFixed(2),
      diagCanvasMs: +diag.canvasMs.toFixed(2), diagBackdropMs: +diag.backdropMs.toFixed(2),
      diagBackdropN: diag.backdropN, diagLayerMs: +diag.layerMs.toFixed(2), diagPresentMs: +diag.presentMs.toFixed(2),
      diagDrawItemMs: +diag.drawItemMs.toFixed(2), diagGlyphsMs: +diag.glyphsMs.toFixed(2),
      diagRendererDrawMs: +diag.rendererDrawMs.toFixed(2), diagBuildRunMs: +diag.buildRunMs.toFixed(2), diagDrawCalls: drawCalls,
      diagBackdropWho: diag.backdropWho.join(" "), diagBuildWho: diag.buildWho.join(" ")
    };
  }

  const atlasUsage = () => ({ ...atlas.usage, size: atlas.size, overflow: atlas.overflow });
  // B15 预热：复用绘制端同一图集与同一套 glyph 参数，不新建栅格路径。
  const warmGlyphs = (requests) => {
    let prepared = 0;
    for (const req of Array.isArray(requests) ? requests : []) {
      if (!req) continue;
      const style = req.style && typeof req.style === "object" ? req.style : {};
      const rawText = req.text == null ? "" : String(req.text);
      if (!rawText || !rawText.trim()) continue;
      const text = applyTextTransform(rawText, style.textTransform);
      if (!text) continue;
      const font = fontOf(style);
      const spacing = letterSpacingOf(style);
      const fill = textFillOf(style);
      const stroke = textStrokeOf(style);
      const shadow = textShadowOf(style);
      const variant = variantOf(style);
      const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
      if (!lines.length) continue;
      for (const line of lines) {
        atlas.prepare(font, spacing, line, fill, stroke, variant);
        if (shadow) atlas.prepare(font, spacing, line, shadow.fill, null, variant);
      }
      prepared += 1;
    }
    return prepared;
  };

  return { paint, warmGlyphs, atlasUsage };
}

export default createScenePainter;
