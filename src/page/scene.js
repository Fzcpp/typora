/**
 * 保留树 → GL2 绘制。
 *
 * 绘制序沿用 src/render-golden.js 的四阶段（CSS 2.1 附录 E）：普通流块级背景/边框 →
 * 行内层与文字 → 定位盒。render-golden 那条路吃的是黄金节点数组，这里吃的是运行时
 * 的 UINode 树，所以坐标/裁剪/文字都从活树现取。
 */
import { createGlyphAtlas, fontOf, letterSpacingOf, applyTextTransform, textFillOf, textStrokeOf } from "../text/glyphs.js";
import { parseColorAlpha } from "../background.js";
import { cssStyleOf } from "./css.js";

const IDENTITY = [1, 0, 0, 1, 0, 0];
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
  const dirty = node.dirty;
  if (dirty) {
    dirty.layout = false;
    dirty.paint = false;
  }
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

export function createScenePainter({ renderer, viewport, styleOf, transformMatrix, transformOrigin }) {
  if (typeof styleOf === "function") {
    styleResolver = (node) => cssStyleOf(styleOf(node) || {});
  }
  const atlas = createGlyphAtlas();
  let textTexture = null;
  let textTextureVersion = -1;
  const imageCache = new Map();
  const canvasTextures = new Map();
  // 静态 UI 的绘制清单跨帧复用：只有树里出现脏标记时才重新收集样式/文字/变换。
  let cachedItems = null;
  let cachedTextPlan = null;
  // 静态 UI 图层（见 paint 里的 cut 逻辑）。
  let uiLayerTexture = null;
  let uiLayerAtlasVersion = -1;

  const textureForImage = (src) => {
    if (!src) return null;
    const cacheKey = String(src);
    const cached = imageCache.get(cacheKey);
    if (cached) return cached;
    const image = new Image();
    image.src = cacheKey;
    const entry = { image, texture: null, natural: [0, 0] };
    imageCache.set(cacheKey, entry);
    return entry;
  };

  /** canvas 节点（three 的 #stage）：每帧把缓冲重传进纹理。 */
  const bitmapForCanvas = (node) => {
    const canvas = node.attrs && node.attrs.canvasRef;
    if (!canvas || !canvas.width || !canvas.height) return null;
    let texture = canvasTextures.get(canvas);
    if (!texture) {
      texture = renderer.createTexture(canvas);
      canvasTextures.set(canvas, texture);
    } else {
      renderer.updateTexture(texture, canvas);
    }
    return { texture, natural: [canvas.width, canvas.height] };
  };

  const bitmapForImage = (node, style) => {
    const src = (node.attrs && node.attrs.src) || style.src;
    const entry = textureForImage(src);
    if (!entry || !entry.image.complete || !entry.image.naturalWidth) return null;
    if (!entry.texture) {
      entry.texture = renderer.createTexture(entry.image);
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
    if (atlasOverflow) atlas.reset();
    let items = cachedItems || [];
    let textPlan = cachedTextPlan || [];

    // transform 的长度要 em/rem/% 上下文：字号取自己的，rem 取根的，视口取画布的。
    const rootFontSize = (() => {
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

    const collect = (node, clips, insideInline = false, insidePositioned = false, inheritedColor = "#000", inheritedOpacity = 1, parentWorld = IDENTITY) => {
      if (!isElement(node)) return;
      const geometry = boxOf(node);
      const style = styleOfNode(node);
      if (!style.color) style.color = inheritedColor;
      const childColor = style.color;
      if (!geometry) return;
      // 变换沿祖先合成：子元素的坐标系已经落在父元素的变换里。
      const world = worldOf(style, geometry, parentWorld);
      // opacity 是**整组**属性：祖先的 .42 要一路乘到子树（Chrome 先把子树画进离屏缓冲再整体压暗）。
      // 只在元素自己的盒上乘时，卡的背景看起来一样（单层 alpha 相乘等价），
      // 但里面的文字与徽标仍是全亮——锁定卡的文字因此差 119/255。
      const ownOpacity = opacityOf(style);
      const groupOpacity = inheritedOpacity * ownOpacity;
      const visible = String(style.display || "block") !== "none"
        && String(style.visibility || "visible") !== "hidden"
        && groupOpacity > 0
        && geometry[2] > 0 && geometry[3] > 0;
      const ownInline = String(style.display || "").includes("inline");
      const ownClip = /^(hidden|clip|auto|scroll)$/.test(String(style.overflow || "visible"))
        ? { rect: geometry, style, world } : null;
      const next = ownClip ? clips.concat([ownClip]) : clips;
      const contentBox = node.contentLayout
        ? [node.contentLayout.x, node.contentLayout.y, node.contentLayout.w, node.contentLayout.h]
        : geometry;
      if (visible) {
        const item = {
          node, geometry, content: contentBox, style, clipChain: clips,
          transform: { matrix: world, origin: [0, 0] },
          // 只传**祖先**累积透明度；本元素自己的 opacity 由 renderer.draw 乘，避免重复。
          ancestorOpacity: inheritedOpacity,
          inlineLevel: ownInline || insideInline,
          positioned: insidePositioned || isPositioned(style)
        };
        items.push(item);
        const lines = Array.isArray(node.lines) ? node.lines : null;
        if (lines && lines.length) {
          const own = ownTextOf(node);
          const font = fontOf(style);
          const spacing = letterSpacingOf(style);
          const fill = textFillOf(style);
          const stroke = textStrokeOf(style);
          const planned = [];
          for (const line of lines) {
            // 内核给的是**码点**下标；emoji 是代理对，按 UTF-16 下标切会少一个字
            // （「🔒 未解锁」显示成「🔒 未解」）。
            const raw = line.text != null ? String(line.text) : Array.from(own).slice(line.start, line.end).join("");
            const text = applyTextTransform(raw, style.textTransform);
            if (!text) continue;
            planned.push({ ...line, text });
            atlas.prepare(font, spacing, text, fill, stroke);
          }
          if (planned.length) textPlan.push({ item, font, spacing, fill, stroke, lines: planned });
        }
      }
      const kids = (node.children || []).filter(isElement);
      const flow = kids.filter((kid) => !isPositioned(styleOfNode(kid)));
      const positioned = kids.filter((kid) => isPositioned(styleOfNode(kid)));
      for (const kid of flow) collect(kid, next, insideInline || ownInline, insidePositioned, childColor, groupOpacity, world);
      positioned.sort((left, right) => (zValue(styleOfNode(left)) - zValue(styleOfNode(right))));
      for (const kid of positioned) collect(kid, next, insideInline, true, childColor, groupOpacity, world);
    };

    // 只有树真的脏了（或图集刚溢出）才重收清单；3D canvas 每帧更新但 UI 没脏时，
    // 直接复用上一帧的 items/textPlan，省掉整棵树的样式解析与文字规划。
    // treeDirty 由调用方（boot 的帧循环）传进来，避免每帧多走一遍整棵树。
    const treeDirty = options.treeDirty === undefined ? treeHasDirty(root) : options.treeDirty === true;
    if (!cachedItems || atlasOverflow || treeDirty) {
      items = [];
      textPlan = [];
      collect(root, [], false, false, "#000", 1, IDENTITY);
      cachedItems = items;
      cachedTextPlan = textPlan;
      uiLayerTexture = null;
    }

    // 文字图集一次上传：所有行共享同一张纹理。
    // 只有真的光栅化了新字形才重传：2048² RGBA 是 16MB，每次重绘都传一遍，
    // 单这一项就能吃掉几毫秒，而绝大多数帧的图集没有任何变化。
    if (textPlan.length) {
      if (!textTexture) {
        textTexture = renderer.createTexture(atlas.canvas);
        textTextureVersion = atlas.version;
      } else if (textTextureVersion !== atlas.version) {
        renderer.updateTexture(textTexture, atlas.canvas);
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

    const glyphsFor = (item) => {
      if (skipText) return null;
      if (item._glyphs) return item._glyphs;
      const entry = textPlan.find((row) => row.item === item);
      if (!entry) return null;
      const quads = [];
      for (const line of entry.lines) {
        const run = atlas.lineQuads(entry.font, entry.spacing, line, entry.fill, entry.stroke);
        for (const quad of run.quads) quads.push(quad);
      }
      item._glyphs = { texture: textTexture, quads, clips: item.clipChain };
      return item._glyphs;
    };

    renderer.clear(parseColorAlpha?.(options.background || "#000") || [0, 0, 0, 1]);
    let drawn = 0;
    const drawItem = (item) => {
      const glyphs = glyphsFor(item);
      // backdrop-filter：先把背后的画面模糊贴回来，再画自己的背景（CSS 的合成语义）。
      const backdrop = item.style.backdropFilter || item.style.WebkitBackdropFilter;
      if (backdrop && /blur\(/i.test(backdrop)) {
        const radius = Number.parseFloat(backdrop.replace(/^[^(]*\(/, ""));
        if (Number.isFinite(radius) && radius > 0) renderer.backdropBlur(item.geometry, radius, item.style);
      }
      renderer.setClip(item.clipChain);
      // UINode 的 tagName 是大写（"CANVAS"）：不忽略大小写，游戏自己的画面会被当成无纹理节点。
      const tag = String(item.node.tagName || item.node.tag || "").toLowerCase();
      const bitmap = tag === "canvas"
        ? bitmapForCanvas(item.node)
        : (tag === "img" ? bitmapForImage(item.node, item.style) : null);
      const transform = item.transform || { matrix: IDENTITY, origin: [0, 0] };
      const extra = { skipBox: skipBoxes, skipText, ancestorOpacity: item.ancestorOpacity };
      if (renderer.draw(item.geometry, item.style, bitmap, item.content, transform, glyphs, extra)) drawn += 1;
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
    let cut = -1;
    for (let at = 0; at < order.length; at += 1) {
      if (isCanvasItem(items[order[at]]) || hasBackdrop(items[order[at]])) cut = at;
    }
    const layerable = !skipText && !skipBoxes && options.uiLayer !== false
      && globalThis.__typoraNoLayer !== true
      && cut >= 0 && cut < order.length - 1;
    if (!layerable) uiLayerTexture = null;

    if (layerable) {
      if (!uiLayerTexture || options.redrawUi === true || uiLayerAtlasVersion !== atlas.version) {
        renderer.beginLayer();
        for (let at = cut + 1; at < order.length; at += 1) drawItem(items[order[at]]);
        uiLayerTexture = renderer.endLayer();
        uiLayerAtlasVersion = atlas.version;
      }
      for (let at = 0; at <= cut; at += 1) drawItem(items[order[at]]);
      renderer.drawLayer(uiLayerTexture);
      drawn = items.length;
    } else {
      for (const index of order) drawItem(items[index]);
    }
    // 画完清脏。
    //
    // markDirty 会把标记一路传播到祖先，isDirty(root) 又递归检查整棵树；而这里
    // 原来不清任何标记，于是**第一次改动之后每帧都判定为脏**，全量重排 + 全量重绘
    // 永不停止：空闲帧 43ms、一次点击触发 7 帧、点击到看见变化 41ms（原版 17ms）。
    // 必须按整棵树清，不能只清 items 里的：隐藏节点（display:none）、零尺寸盒子
    // 不会进 items，留着标记就又是死循环。
    // 整帧画在离屏 FBO 里，最后一次性贴到屏幕。
    renderer.present();
    // 树没脏时不需要走整棵树清标记（每帧少一次全树遍历）。
    if (treeDirty) clearDirtyTree(root);
    return {
      drawn, items: items.length, texts: textPlan.length, cells: atlas.size,
      overflow: atlas.overflow, dynamic, layer: layerable, atlas: atlas.usage
    };
  }

  return { paint };
}

export default createScenePainter;