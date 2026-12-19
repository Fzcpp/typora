/**
 * Rust 布局后端（typora 内核）。
 *
 * 挂在兼容层的 layout 后端注册表上：
 *   registerBackend('rust', (options) => createRustBackend(options));
 *   setDefaultBackend('rust', { kernel });
 *
 * `kernel` 是 { layout(request) → response }：浏览器里由 wasm 提供（见 src/layout/wasm-kernel.js），
 * 测试里可以直接注入一个假实现。请求/结果的形状与 layout-kernel 的契约一致：
 *   请求 { viewport, nodes: [{ path, parent, tag, text, style, textMetrics?, inline?, fontMetrics? }] }
 *   结果 { version, engine, nodes: [{ path, rect, content }] }
 *
 * 这一层只做两件事：UINode 树 → 请求；结果 → 写回 node.layout。
 * 文字度量由平台给（options.measure），内核不碰字体。
 */

import { evaluateMath, isMathExpression } from '../../compat/src/css/values.js';
import { svgIntrinsicOf, layoutSvgChildBoxes } from '../page/svg-markup.js';
import { isKernelV2Enabled, bumpKernelV2Probe } from './wasm-kernel.js';

const TEXT_TAGS = new Set(['#text']);

// 布局遍历必须包含运行时生成的 ::before/::after 盒；DOM 的 children / childNodes
// 视图会过滤它们，但伪元素是真实排版/绘制子盒。测试替身有时把文本放在 childNodes
// 而不是 _children，这里按 DOM 顺序补齐缺项，避免丢掉文本节点。
const childrenOf = (node) => {
  const own = node._children;
  if (Array.isArray(own) && typeof node.invalidateComputed === 'function') {
    let hasPseudo = false;
    for (const child of own) if (child && child._pseudo) { hasPseudo = true; break; }
    // UINode 的 childNodes 视图是 _children 去掉伪元素后的过滤拷贝；无伪元素时
    // 直接返回内部数组，避免每个节点多次访问都分配过滤数组。
    if (!hasPseudo) return own;
  }
  const dom = node.childNodes || node.children || [];
  if (!Array.isArray(own) || !Array.isArray(dom)) return Array.isArray(dom) ? dom : [];
  let hasPseudo = false;
  for (const child of own) if (child && child._pseudo) { hasPseudo = true; break; }
  if (!hasPseudo) return dom;
  // DOM views hide generated pseudo boxes; buildRequest still needs them in their
  // true tree position. Keep the DOM order for normal/text children and splice
  // pseudo boxes according to the retained `_children` order.
  const merged = [];
  const seen = new Set();
  for (const child of own) {
    if (!child) continue;
    if (child._pseudo || dom.includes(child)) { merged.push(child); seen.add(child); }
  }
  for (const child of dom) if (!seen.has(child)) merged.push(child);
  return merged;
};

// 只有视口单位要在这里解析：% 要看包含块、em 要看父字号，都由内核自己算。
const VIEWPORT_UNIT_RE = /(?:^|[^\w-])-?(?:\d*\.)?\d+(?:vmin|vmax|vw|vh)\b/i;

// 这些属性的数字值带单位；其余（fontWeight、opacity、zIndex、flexGrow、order…）是无单位数。
const LENGTH_KEYS = new Set([
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight',
  'top', 'right', 'bottom', 'left', 'fontSize', 'letterSpacing', 'textIndent',
  'rowGap', 'columnGap', 'gap', 'flexBasis'
]);

/**
 * 计算样式 → 内核认的字符串表。数字按 px 处理（兼容层的 Style 存的可能是数也可能是串）。
 * @param {object} style
 */
const STYLE_KEYS = [
  'display', 'position', 'boxSizing', 'overflow', 'visibility', 'opacity', 'zIndex',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight',
  'top', 'right', 'bottom', 'left',
  'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing',
  'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning', 'containerType', 'containerName',
  'textAlign', 'whiteSpace', 'verticalAlign', 'textTransform',
  // 内核读、但原来没映射的四条：漏了它们运行时等于永远走默认值。
  'textIndent', 'direction', 'aspectRatio', 'webkitLineClamp',
  'float', 'clear', 'flexDirection', 'flexWrap', 'justifyContent', 'alignContent', 'alignItems', 'alignSelf', 'justifySelf',
  'flexGrow', 'flexShrink', 'flexBasis', 'order',
  'gridTemplateColumns', 'gridTemplateRows', 'gridColumnStart', 'gridColumnEnd',
  'gridAutoRows', 'gridAutoColumns', 'gridTemplateAreas', 'gridArea', 'gridAutoFlow',
  // 匿名网格项要按 justify-items 摆（filter-drop-shadow 的 .chip 靠它水平居中）。
  'justifyItems',
  'gridRowStart', 'gridRowEnd', 'rowGap', 'columnGap', 'gap',
  'columnCount', 'columnWidth', 'columns', 'columnFill',
  'borderCollapse', 'borderSpacing', 'tableLayout', 'captionSide'
];

export function styleFor(style = {}) {
  const out = {};
  for (const key of STYLE_KEYS) {
    const value = style[key];
    if (value == null || value === '') continue;
    // 只有长度类属性才补 px：兼容层的计算样式存数字，给 fontWeight/opacity 也补 px 会
    // 造出非法字体串（"400px 16px sans-serif"），canvas 退回默认字体、量出的宽度差一半。
    if (typeof value !== 'number') {
      out[key] = String(value);
      continue;
    }
    // line-height 的数字在兼容层里是 px，但 CSS 的无单位 line-height 是**倍数**：
    // 原样传下去会被当成 34 倍字号（26px 字 → 884px 行盒）。小数字按倍数保留。
    if (key === 'lineHeight') {
      out[key] = value >= 4 ? value + 'px' : String(value);
      continue;
    }
    out[key] = LENGTH_KEYS.has(key) ? value + 'px' : String(value);
  }
  return out;
}

// rem 也在这里预解析成 px（内核不识 rem；v2 wire 不动，JS 侧按真实根字号折算）。
const RESOLVE_UNIT_RE = /(?:^|[^\w-])-?(?:\d*\.)?\d+(?:vmin|vmax|vw|vh|rem)\b/i;
const SIMPLE_RUNTIME_LENGTH_RE = /^(-?(?:\d+\.?\d*|\.\d+))(vmin|vmax|vw|vh|rem)$/i;

function runtimeLengthContext(width, height, fontSize, rootFontSize) {
  const w = width > 0 ? width : null;
  const h = height > 0 ? height : null;
  const em = Number(fontSize);
  const root = Number(rootFontSize);
  return {
    width: w,
    height: h,
    min: w != null && h != null ? Math.min(w, h) : null,
    max: w != null && h != null ? Math.max(w, h) : null,
    fontSize: Number.isFinite(em) && em > 0 ? em : null,
    rootFontSize: Number.isFinite(root) && root > 0 ? root : 16
  };
}

// 统一走 compat 的 evaluateMath（runtime/values.js 的 parseMath 把 calc(clamp(...) * 1) 算成 0）。
function resolveRuntimeLength(value, context) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (isMathExpression(text)) {
    const px = evaluateMath(text, context);
    return px != null && Number.isFinite(px) ? px : null;
  }
  const simple = SIMPLE_RUNTIME_LENGTH_RE.exec(text);
  if (!simple) return null;
  const amount = Number(simple[1]);
  if (!Number.isFinite(amount)) return null;
  const unit = simple[2].toLowerCase();
  if (unit === 'rem') return amount * context.rootFontSize;
  if (unit === 'vw') return context.width != null ? (amount * context.width) / 100 : null;
  if (unit === 'vh') return context.height != null ? (amount * context.height) / 100 : null;
  if (unit === 'vmin') return context.min != null ? (amount * context.min) / 100 : null;
  if (unit === 'vmax') return context.max != null ? (amount * context.max) / 100 : null;
  return null;
}

const BORDER_WIDTH_KEYS = new Set(['borderWidth', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth']);
// 表达式混入 % 时 evaluateMath 整串返回 null；按真实视口/根字号把 rem/vw/vh/vmin/vmax 换成 px，
// 百分比留给内核按包含块解（内核固定 rem*16：min(25rem,100%) 会被算成 400 而非 360）。
const RUNTIME_UNIT_TOKEN_RE = /(^|[^\w.-])(-?(?:\d+\.?\d*|\.\d+))(vmin|vmax|vw|vh|rem)\b/gi;

function formatRuntimePx(px) {
  return Math.round(px * 1000) / 1000 + 'px';
}

function runtimeUnitToPx(amount, unit, context) {
  if (unit === 'rem') return amount * context.rootFontSize;
  if (unit === 'vw') return context.width != null ? (amount * context.width) / 100 : null;
  if (unit === 'vh') return context.height != null ? (amount * context.height) / 100 : null;
  if (unit === 'vmin') return context.min != null ? (amount * context.min) / 100 : null;
  if (unit === 'vmax') return context.max != null ? (amount * context.max) / 100 : null;
  return null;
}

function substituteRuntimeUnits(text, context) {
  return text.replace(RUNTIME_UNIT_TOKEN_RE, (whole, prefix, amountText, unit) => {
    const amount = Number(amountText);
    if (!Number.isFinite(amount)) return whole;
    const px = runtimeUnitToPx(amount, unit.toLowerCase(), context);
    return px != null && Number.isFinite(px) ? prefix + formatRuntimePx(px) : whole;
  });
}

// Chrome 的 border-width 计算值按 CSS 整数像素向下取整，正值 <1px 抬到 1px（与 DPR 无关）。
function snapBorderWidthPx(px) {
  if (!Number.isFinite(px) || px <= 0) return 0;
  return Math.max(1, Math.floor(px + 1e-6));
}

function resolveBorderWidthPx(value, context) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const px = /^(-?(?:\d+\.?\d*|\.\d+))px$/i.exec(text);
  if (px) {
    const number = Number(px[1]);
    return Number.isFinite(number) ? number : null;
  }
  const em = /^(-?(?:\d+\.?\d*|\.\d+))em$/i.exec(text);
  if (em) {
    const number = Number(em[1]);
    return Number.isFinite(number) && context.fontSize != null ? number * context.fontSize : null;
  }
  return resolveRuntimeLength(text, context);
}

function resolveFontSizePx(raw, parentPx, width, height, rootPx) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number') return raw > 0 ? raw : null;
  const text = String(raw).trim();
  if (!text) return null;
  const simple = /^(-?(?:\d+\.?\d*|\.\d+))(px|em|rem|%)$/i.exec(text);
  if (simple) {
    const amount = Number(simple[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = simple[2].toLowerCase();
    if (unit === 'px') return amount;
    if (unit === 'rem') return amount * rootPx;
    if (unit === 'em') return amount * parentPx;
    if (unit === '%') return (amount / 100) * parentPx;
  }
  return resolveRuntimeLength(text, runtimeLengthContext(width, height, parentPx, rootPx));
}

/**
 * 把视口单位（vw/vh/vmin/vmax）与 rem（含 calc/clamp 里的）解析成 px，字号先解。
 *
 * 内核不认识视口：`max-height: calc(100vh - 40px)` 会被它求值成 0，于是盒高被钳到 0
 * （羊了个羊的菜单卡只剩上下 padding，子盒溢出格子外，点击落到祖先上）。
 * 内核同样不按真实根字号解 rem（html 的字号是 calc(clamp(...vh...))），所以这里
 * 按真实根字号与父字号一次性解掉；v2 wire 不变。
 */
export function resolveViewportUnits(style, viewport, rootFontSize = 16, parentFontSize = null) {
  if (!style || !viewport) return style;
  const width = Number(viewport.width) || 0;
  const height = Number(viewport.height) || 0;
  const rootPx = Number(rootFontSize) > 0 ? Number(rootFontSize) : 16;
  const parentPx = Number(parentFontSize) > 0 ? Number(parentFontSize) : rootPx;
  // 先解字号：em/% 的基准用父字号，rem 用真实根字号；后面的 em 字距/长度也带上它。
  const resolvedFont = resolveFontSizePx(style.fontSize, parentPx, width, height, rootPx);
  let fontSize = resolvedFont != null && Number.isFinite(resolvedFont) && resolvedFont > 0 ? resolvedFont : null;
  if (fontSize != null && typeof style.fontSize === 'string') style.fontSize = fontSize + 'px';
  if (fontSize == null) fontSize = parentPx > 0 ? parentPx : 16;
  // 内核按 px 读字距；em 留到内核会被当 0（文本宽度整体偏窄）。
  if (typeof style.letterSpacing === 'string') {
    const em = /^(-?[\d.]+)em$/.exec(style.letterSpacing.trim());
    if (em) style.letterSpacing = Number(em[1]) * fontSize + 'px';
  }
  const lengthContext = runtimeLengthContext(width, height, fontSize, rootPx);
  for (const key of Object.keys(style)) {
    const value = style[key];
    if (BORDER_WIDTH_KEYS.has(key)) {
      const px = resolveBorderWidthPx(value, lengthContext);
      if (typeof px === 'number' && Number.isFinite(px)) style[key] = snapBorderWidthPx(px) + 'px';
      continue;
    }
    if (typeof value !== 'string' || !RESOLVE_UNIT_RE.test(value)) continue;
    const px = resolveRuntimeLength(value, lengthContext);
    if (typeof px === 'number' && Number.isFinite(px)) {
      style[key] = px + 'px';
      continue;
    }
    const substituted = substituteRuntimeUnits(value, lengthContext);
    if (substituted !== value) style[key] = substituted;
  }
  return style;
}

// 伪元素的路径是 parent::before——没有多余的斜杠，按最后一个 / 切会切到祖父上去。
const parentPathOf = (path) => {
  const pseudoAt = path.indexOf('::');
  if (pseudoAt >= 0) return path.slice(0, pseudoAt);
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : null;
};

/**
 * 相对字号 → px：em / % 按**父级已解析**的字号，rem 按 16。
 *
 * 必须在这里折算，否则同一个元素会被三套字号量：
 *  - canvas 的 font 简写不认继承链：`400 .8em "Microsoft YaHei"` 被 Chrome 按**画布默认
 *    10px** 解成 8px（readback 就是 `8px`），于是 `.8em` 的 <kbd> 文字按 8px 量宽
 *    （数字 4.69、Esc 12.11，Chrome 布局是 5.28 / 15.84）；
 *  - measure.js 的 DOM 探针把同一个串挂到 body 下，em 按 16px 解成 12.8px；
 *  - 内核的 `font_size_of` 拿到**已解析**的 kid_font 还会再乘一次 em（12×0.8×0.8=7.68），
 *    `line-height: 1.4` 于是只有 10.75（Chrome 13.44），键帽矮 2.7px、整行基线被顶低 3px。
 * 折算成 px 后度量与内核看到的是同一个数，两边都不会再各自解释 em。
 *
 * px / 纯数字 / calc / clamp / 关键字返回 null：交给 resolveViewportUnits 与内核。
 */
function relativeFontPx(raw, parentPx, rootPx = 16) {
  if (raw == null || raw === '') return null;
  const text = String(raw).trim();
  const em = /^(-?[\d.]+)em$/i.exec(text);
  if (em) return Number(em[1]) * parentPx;
  const rem = /^(-?[\d.]+)rem$/i.exec(text);
  if (rem) return Number(rem[1]) * rootPx;
  const percent = /^(-?[\d.]+)%$/.exec(text);
  if (percent) return (Number(percent[1]) / 100) * parentPx;
  return null;
}

/**
 * UINode 树 → 内核请求。路径规则与黄金一致：body/div[1]/span[1]。
 * 文本节点不单独成盒：拼进父节点的 text，并按顺序写进 inline 序列。
 */
// 计算样式对象是缓存的（`node._computed`，只有失效时才换新对象），
// 所以「计算样式 → 内核样式表」可以按对象身份缓存：一帧里同一个节点会被
// measure / advances / 自身度量读 3–4 次，没有缓存时每次都要遍历整份样式。
const COMPACT_STYLE_CACHE = new WeakMap();

/**
 * 持久布局树（session）：按根对象存「已发送给内核的节点签名」。
 * 签名取计算样式对象身份 + 直系子节点浅表（文本内容 + 元素标签序）+
 * 父字号 + 视口 + 固有尺寸/跨格——与全量请求逐节点等价的判据全在这里，
 * 命中即可跳过整条 entry 的构建（量宽/内联序列/序列化），内核侧存量不动。
 */
const SESSION_STATES = new WeakMap();
let sessionTreeCounter = 0;
const SKELETON_SIG = { skeleton: true };

function sessionStateFor(root) {
  let state = SESSION_STATES.get(root);
  if (!state) {
    state = { tree: "t" + (++sessionTreeCounter), cache: new Map(), sent: false };
    SESSION_STATES.set(root, state);
  }
  return state;
}

function shallowSigOf(node) {
  const parts = [];
  for (const child of childrenOf(node)) {
    if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
    if (child.nodeType === 3 || child.tag === '#text' || child.tagName === '#text') {
      parts.push("T" + String(child.text ?? child.nodeValue ?? child.textContent ?? ""));
      continue;
    }
    if (child.pseudo) {
      parts.push("P" + child.pseudo);
      continue;
    }
    parts.push("E" + String(child.tagName || child.tag || "").toLowerCase());
  }
  return parts.join("\x01");
}

// Observer 侧 entry 签名：除直系文本/标签外还纳入稳定子键，父键/orderIndex，
// 避免新节点替换、移动或排序变化被误判为未变而跳过重发。
function observerChildSigOf(node, path, keyForNode) {
  const children = childrenOf(node);
  if (!children.length) return "";
  if (children.length === 1) {
    const only = children[0];
    const onlyTag = String(only.tagName || only.tag || "").toLowerCase();
    if (only.nodeType === 3 || TEXT_TAGS.has(onlyTag) || only.tag === '#text') {
      return "T" + String(only.text == null ? (only.nodeValue || only.textContent || "") : only.text);
    }
  }
  const parts = [];
  let counters = null;
  for (const child of children) {
    if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
    const tag = String(child.tagName || child.tag || "").toLowerCase();
    if (child.nodeType === 3 || TEXT_TAGS.has(tag) || child.tag === '#text') {
      parts.push("T" + String(child.text == null ? (child.nodeValue || child.textContent || "") : child.text));
      continue;
    }
    if (child.pseudo) {
      const pseudoPath = path + "::" + child.pseudo;
      parts.push("P" + child.pseudo + "#" + keyForNode(child, pseudoPath));
      continue;
    }
    if (!counters) counters = new Map();
    const index = (counters.get(tag) || 0) + 1;
    counters.set(tag, index);
    const childPath = path + "/" + tag + "[" + index + "]";
    parts.push("E" + tag + "#" + keyForNode(child, childPath));
  }
  return parts.join("\x01");
}

function normalizedLayoutStyleValue(key, value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'number') return String(value);
  if (key === 'lineHeight') return value >= 4 ? value + 'px' : String(value);
  return LENGTH_KEYS.has(key) ? value + 'px' : String(value);
}

// 只比较内核 entry 真正消费的样式键：仅绘制属性（background/boxShadow/--p 等）
// 变化时 compactStyle 输出与 entry 逐字段不变，无需重建/重发。
function styleObjectsLayoutEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const key of STYLE_KEYS) {
    const av = a[key];
    const bv = b[key];
    if (av === bv) continue;
    if (normalizedLayoutStyleValue(key, av) !== normalizedLayoutStyleValue(key, bv)) return false;
  }
  return true;
}

export function compactStyle(source, viewport, parentFontPx, rootFontPx = 16) {
  const width = Number(viewport.width) || 0;
  const height = Number(viewport.height) || 0;
  const rootPx = Number(rootFontPx) > 0 ? Number(rootFontPx) : 16;
  // 回退开关：请求侧把 flex baseline 降级为 flex-start（旧顶对齐/最高子项语义）。
  const baselineOff = globalThis.__typoraDisableFlexBaselineAlign === true;
  const cached = COMPACT_STYLE_CACHE.get(source);
  if (cached && cached.width === width && cached.height === height && cached.parentFontPx === parentFontPx
    && cached.rootFontPx === rootPx && cached.baselineOff === baselineOff) {
    return cached.value;
  }
  const base = styleFor(source);
  // 继承来的字号必须显式写下来（见下面 buildRequest 的原注释）。
  if (base.fontSize == null || base.fontSize === '') base.fontSize = parentFontPx + 'px';
  const fontPx = relativeFontPx(base.fontSize, parentFontPx, rootPx);
  const usable = fontPx != null && Number.isFinite(fontPx) && fontPx > 0 ? fontPx : null;
  if (usable != null) base.fontSize = usable + 'px';
  const value = resolveViewportUnits(base, viewport, rootPx, parentFontPx);
  if (baselineOff) {
    if (String(value.alignItems ?? '').trim().toLowerCase() === 'baseline') value.alignItems = 'flex-start';
    if (String(value.alignSelf ?? '').trim().toLowerCase() === 'baseline') value.alignSelf = 'flex-start';
  }
  COMPACT_STYLE_CACHE.set(source, { width, height, parentFontPx, rootFontPx: rootPx, baselineOff, value });
  return value;
}

const svgAttrValue = (attrs, name) => {
  if (!attrs) return undefined;
  if (attrs[name] != null) return attrs[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(attrs)) if (key.toLowerCase() === lower) return attrs[key];
  return undefined;
};

const hasTransformContainingBlock = (style, node) => {
  // runtime-layout / golden 节点带已解析 matrix；生产兼容层计算样式是原始 transform 串。
  if (node && Array.isArray(node.matrix) && node.matrix.length >= 6) return true;
  const raw = style && style.transform;
  if (raw == null) return false;
  if (typeof raw === 'string') {
    const text = raw.trim().toLowerCase();
    return !!text && text !== 'none';
  }
  return Boolean(raw);
};

export function buildRequest(root, viewport, options = {}) {
  const measure = options.measure || (() => null);
  // 生产路径上节点的 `style` 是 boot 期的基线包，真正的计算值（继承、运行时 class 变化）
  // 在布局样式里。注入 styleOf 让内核吃计算值；没注入时退回 node.style。
  const styleOf = options.styleOf || ((node) => node.style || {});
  const localRoot = options.localRoot || null;
  // 局部根只在传给内核的样式上合成定位/尺寸；节点真实计算样式与 delta 签名不受影响。
  const localRootStyle = (style) => {
    const overlay = { ...style };
    overlay.position = 'absolute';
    overlay.left = localRoot.x;
    overlay.top = localRoot.y;
    overlay.right = 'auto';
    overlay.bottom = 'auto';
    overlay.marginTop = 0; overlay.marginRight = 0; overlay.marginBottom = 0; overlay.marginLeft = 0;
    overlay.width = localRoot.width;
    overlay.boxSizing = 'border-box';
    if (localRoot.height == null) delete overlay.height;
    else overlay.height = localRoot.height;
    return overlay;
  };
  // 逐字符步进：断行只用它。宿主没给就退回「整段原子」的旧路径。
  const advances = options.advances || null;
  // B18 Step2c C2：v2 observer 路径的两阶段文本批调度（仅显式传 textBatch+deferMeasures 时启用）。
  const deferBatch = options.deferMeasures === true && options.textBatch && typeof options.textBatch.request === "function" ? options.textBatch : null;
  // ::first-line 的计算样式：没有首行规则时返回 null，走无首行的原路径。
  const firstLineStyleOf = options.firstLineStyleOf || null;
  // L2a observer path: stable NodeId keys + scoped/shallow rebuilds. Defaults keep
  // the v1/legacy request shape byte-for-byte unchanged.
  const stableKeys = options.stableKeys === true;
  const fullHiddenWalk = options.fullHiddenWalk === true;
  const shallowRequest = options.shallow === true;
  const nodeKeyFn = typeof options.nodeKey === 'function' ? options.nodeKey : null;
  const rootParentKey = options.rootParentKey != null ? options.rootParentKey : null;
  const rootOrderIndex = options.rootOrderIndex != null && Number.isFinite(Number(options.rootOrderIndex)) ? Number(options.rootOrderIndex) : 0;
  const rootApplyPath = options.rootApplyPath != null ? String(options.rootApplyPath) : null;
  const rootParentFontPx = options.parentFontPx != null && Number.isFinite(Number(options.parentFontPx)) ? Number(options.parentFontPx) : null;
  const keyForNode = (node, fallbackPath) => {
    if (!stableKeys) return fallbackPath;
    let key = null;
    if (nodeKeyFn) key = nodeKeyFn(node, fallbackPath);
    if (key == null && node && Number.isInteger(node._nodeId)) key = 'n' + node._nodeId;
    return key == null ? fallbackPath : String(key);
  };
  const nodes = [];
  const entrySigCache = options.entrySigCache instanceof Map ? options.entrySigCache : null;
  const sigCheck = options.sigCheck !== false;
  const spanOfValue = (value) => {
    const n = Number.parseInt(String(value ?? ''), 10);
    return Number.isFinite(n) && n > 1 ? n : 1;
  };

  const delta = options.delta || null;
  // 真实根字号（html 的 font-size，按实时视口求值）：rem 与继承 base 字号都以它为准。
  const resolveRootFontOption = () => {
    const raw = options.rootFontSize;
    let value = raw;
    try { if (typeof raw === 'function') value = raw(viewport); } catch { value = null; }
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 16;
  };
  const rootFontPx = resolveRootFontOption();
  // 增量 session 里隐藏子树的骨架条目仍会占内核节点表/序列化体积：默认只保留
  // 隐藏根（父节点的 inline 引理），后代不再发送，盒子由 applyBoxes 的统一归零负责。
  // 非增量（判定/runtime/回退路径）保持原骨架，开关可一键回退。
  const pruneHiddenDelta = Boolean(delta) && globalThis.__typoraDisableHiddenSubtreePrune !== true;
  const emit = (entryToSend, sig) => {
    if (delta) {
      delta.visited.add(entryToSend.path);
      delta.upserts.push(entryToSend);
      delta.cache.set(entryToSend.path, sig);
    } else {
      nodes.push(entryToSend);
    }
  };
  // 干净子树轻量枚举：只拼路径（同 walk 的计数规则），不碰样式/量宽。
  const enumerateTouched = (node, path) => {
    const counters = new Map();
    for (const child of childrenOf(node)) {
      if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
      const childTag = String(child.tagName || child.tag || '').toLowerCase();
      if (child.nodeType === 3 || TEXT_TAGS.has(childTag) || child.tag === '#text') continue;
      if (child.pseudo) {
        delta.visited.add(path + '::' + child.pseudo);
        continue;
      }
      const index = (counters.get(childTag) || 0) + 1;
      counters.set(childTag, index);
      const childPath = path + '/' + childTag + '[' + index + ']';
      delta.visited.add(childPath);
      enumerateTouched(child, childPath);
    }
  };
  // entry 干净时仍要下探子节点（子孙可能单独变了）：按同序续走 walk 即可，无需建本节点 entry。
  const descendLight = (node, path, parentFontPx, parentKey = null) => {
    const counters = new Map();
    let order = 0;
    for (const child of childrenOf(node)) {
      if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
      const childTag = String(child.tagName || child.tag || '').toLowerCase();
      if (child.nodeType === 3 || TEXT_TAGS.has(childTag) || child.tag === '#text') continue;
      const childOrder = order++;
      if (child.pseudo) {
        walk(child, path + '::' + child.pseudo, parentFontPx, childOrder, parentKey);
        continue;
      }
      const index = (counters.get(childTag) || 0) + 1;
      counters.set(childTag, index);
      walk(child, path + '/' + childTag + '[' + index + ']', parentFontPx, childOrder, parentKey);
    }
  };

  const walk = (node, path, parentFontPx = 16, orderIndex = 0, parentKey = null, keyOverride = null) => {
    const nodeKey = stableKeys ? (keyOverride != null ? String(keyOverride) : keyForNode(node, path)) : path;
    // 继承来的字号必须**显式写下来**：样式里没有 fontSize 时，measure.js 的 fontOf 会退回
    // 16px，而内核按继承到的父级字号排版——同一个元素两套字号。
    // 打砖块的标题就是例子：h1 是 clamp(74px,12vw,136px)（解析成 96px），里面的 span
    // 没有自己的 fontSize，度量按 16px 算（「打砖」宽 32 而非 192、行盒 21 而非 81），
    // 整块标题塌成 0×0，页面上直接消失。
    // 相对字号先折算成 px（见 relativeFontPx）：度量与内核必须看到同一个数。
    const rawStyle = styleOf(node) || {};
    // transform 非 none 的祖先为 fixed 后代建立包含块（内核只读这个布尔标志决定包含块链）。
    const transformContainingBlock = hasTransformContainingBlock(rawStyle, node);
    const rawFirst = firstLineStyleOf ? firstLineStyleOf(node) : (node.firstLineStyle || null);
    const nodeTag = String(node.tagName || node.tag || '').toLowerCase();
    const colSpan = spanOfValue(node.colSpan ?? node.attrs?.colspan ?? node.attrs?.colSpan);
    const rowSpan = spanOfValue(node.rowSpan ?? node.attrs?.rowspan ?? node.attrs?.rowSpan);
    const intrinsic = node.intrinsicSize;
    const hasIntrinsic = !!(intrinsic && Number(intrinsic.width) > 0 && Number(intrinsic.height) > 0);
    const svgSigKey = nodeTag === 'svg'
      ? JSON.stringify([
        svgAttrValue(node.attrs, 'width') || "",
        svgAttrValue(node.attrs, 'height') || "",
        svgAttrValue(node.attrs, 'viewBox') || ""
      ])
      : "";
    // Observer 增量缓存：签名一致则整条 entry 与上次发送逐字段相同，跳过样式压缩、
    // 内联/度量与序列化，只继续下探子节点（子节点可能单独变化）。
    let observerSig = null;
    if (entrySigCache && stableKeys && !delta) {
      const firstLineRaw = rawFirst || null;
      const intrinsicKey = hasIntrinsic ? Number(intrinsic.width) + "x" + Number(intrinsic.height) : "";
      const spanKey = colSpan + "," + rowSpan;
      const transformKey = transformContainingBlock ? "1" : "";
      const childSig = observerChildSigOf(node, path, keyForNode);
      const cachedSig = entrySigCache.get(nodeKey);
      if (sigCheck && cachedSig
        && (cachedSig.rawStyle === rawStyle || styleObjectsLayoutEqual(cachedSig.rawStyle, rawStyle))
        && (cachedSig.firstStyle === firstLineRaw || styleObjectsLayoutEqual(cachedSig.firstStyle, firstLineRaw))
        && cachedSig.parentFontPx === parentFontPx
        && cachedSig.rootFontPx === rootFontPx
        && cachedSig.vw === viewport.width
        && cachedSig.vh === viewport.height
        && cachedSig.childSig === childSig
        && cachedSig.tag === nodeTag
        && cachedSig.parentKey === parentKey
        && cachedSig.orderIndex === orderIndex
        && cachedSig.intrinsicKey === intrinsicKey
        && cachedSig.spanKey === spanKey
        && cachedSig.transformKey === transformKey
        && cachedSig.svgKey === svgSigKey) {
        cachedSig.rawStyle = rawStyle;
        cachedSig.firstStyle = firstLineRaw;
        if (nodeTag !== 'svg') descendLight(node, path, cachedSig.ownFontPx, nodeKey);
        return;
      }
      observerSig = {
        rawStyle,
        firstStyle: firstLineRaw,
        parentFontPx,
        rootFontPx,
        vw: viewport.width,
        vh: viewport.height,
        childSig,
        tag: nodeTag,
        parentKey,
        orderIndex,
        intrinsicKey,
        spanKey,
        transformKey,
        svgKey: svgSigKey,
        hidden: false,
        ownFontPx: parentFontPx,
      };
    }
    const style = compactStyle(localRoot && node === root ? localRootStyle(rawStyle) : rawStyle, viewport, parentFontPx, rootFontPx);
    const firstStyle = rawFirst
      ? compactStyle(localRoot && node === root ? localRootStyle(rawFirst) : rawFirst, viewport, parentFontPx, rootFontPx)
      : null;
    const parsedOwn = Number.parseFloat(String(style.fontSize ?? ''));
    // 子节点的 em 基准：本节点解析后的字号；样式里没有字号就沿用父级（继承）。
    const ownFontPx = Number.isFinite(parsedOwn) && parsedOwn > 0 ? parsedOwn : parentFontPx;
    const hidden = String(style.display || '').trim().toLowerCase() === 'none';
    if (observerSig) {
      observerSig.hidden = hidden;
      observerSig.ownFontPx = ownFontPx;
    }
    const entry = {
      path: stableKeys ? nodeKey : path,
      parent: stableKeys ? parentKey : parentPathOf(path),
      tag: nodeTag,
      text: '',
      style
    };
    if (stableKeys) {
      entry.applyPath = path;
      if (Number.isInteger(node._nodeId)) entry.nodeId = node._nodeId;
      entry.node = node;
    }
    // 表格跨格：内核 placement 网格需要 colspan/rowspan（属性或 IDL 反射）。
    entry.colSpan = colSpan;
    entry.rowSpan = rowSpan;
    entry.orderIndex = orderIndex;
    if (transformContainingBlock) entry.transformContainingBlock = true;
    // replaced 元素（canvas 缓冲、img）的固有尺寸：CSS 没给尺寸时它就是内容盒尺寸。
    if (hasIntrinsic) {
      entry.intrinsic = [Number(intrinsic.width), Number(intrinsic.height)];
    }
    if (observerSig) entrySigCache.set(nodeKey, observerSig);
    // 增量剪枝：签名全等 = 全量请求里这条 entry 一字不差，跳过构建与发送，
    // 只下探子孙（它们可能单独变了）。display:none 子树走骨架枚举。
    let sig = null;
    if (delta) {
      delta.visited.add(path);
      bumpKernelV2Probe('sigVisits');
      sig = {
        rawStyle,
        firstStyle: rawFirst || null,
        parentFontPx,
        rootFontPx,
        vw: viewport.width,
        vh: viewport.height,
        shallow: shallowSigOf(node),
        intrinsicKey: entry.intrinsic ? entry.intrinsic[0] + "x" + entry.intrinsic[1] : "",
        spanKey: entry.colSpan + "," + entry.rowSpan,
        transformKey: transformContainingBlock ? "1" : "",
        svgKey: entry.tag === 'svg'
          ? JSON.stringify([
            svgAttrValue(node.attrs, 'width') || "",
            svgAttrValue(node.attrs, 'height') || "",
            svgAttrValue(node.attrs, 'viewBox') || ""
          ])
          : ""
      };
      const cached = delta.cache.get(path);
      if (cached
        && cached.rawStyle === sig.rawStyle
        && (cached.firstStyle ?? null) === sig.firstStyle
        && cached.parentFontPx === sig.parentFontPx
        && cached.rootFontPx === sig.rootFontPx
        && cached.vw === sig.vw
        && cached.vh === sig.vh
        && cached.shallow === sig.shallow
        && cached.intrinsicKey === sig.intrinsicKey
        && cached.spanKey === sig.spanKey
        && cached.transformKey === sig.transformKey
        && cached.svgKey === sig.svgKey) {
        if (hidden) {
          // 增量剪枝：后代不标记 visited（首次隐藏时从 session 移除），
          // 不再走 enumerateTouched 把旧骨架条目保留在节点表里。
          if (!pruneHiddenDelta) enumerateTouched(node, path);
        } else if (entry.tag !== 'svg') {
          descendLight(node, path, ownFontPx);
        }
        return;
      }
    }
    // display:none 的整棵子树不参与排版：Chrome 里它们的盒子全是 0，
    // 渲染与命中测试也会跳过。整棵子树的文本度量/样式序列化是纯浪费——
    // 羊了个羊在玩局时有 130 个隐藏节点，占请求量近一半。
    // 非增量/回退路径仍给后代发骨架条目（只有路径/tag/display:none）：内核对没排到的
    // 节点补零盒，避免判定侧把「没排到」误报成「缺节点」（dom-api 的零尺寸 span）。
    // 增量路径 pruneHiddenDelta=true 时后代完全不发，applyBoxes 统一归零。
    if (hidden && !fullHiddenWalk) {
      emit(entry, sig || SKELETON_SIG);
      if (pruneHiddenDelta) return;
      const skeleton = (parentNode, parentPath) => {
        const counters = new Map();
        let order = 0;
        for (const child of childrenOf(parentNode)) {
          if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
          const childTag = String(child.tagName || child.tag || '').toLowerCase();
          if (child.nodeType === 3 || TEXT_TAGS.has(childTag) || child.tag === '#text') continue;
          const childOrder = order++;
          if (child.pseudo) {
            const pseudoPath = parentPath + '::' + child.pseudo;
            emit({ path: pseudoPath, parent: parentPathOf(pseudoPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder }, SKELETON_SIG);
            continue;
          }
          const index = (counters.get(childTag) || 0) + 1;
          counters.set(childTag, index);
          const childPath = parentPath + '/' + childTag + '[' + index + ']';
          emit({ path: childPath, parent: parentPathOf(childPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder }, SKELETON_SIG);
          skeleton(child, childPath);
        }
      };
      skeleton(node, path);
      return;
    }
    // <svg> 是替换元素：内部图形不进 CSS 版式（Chrome 里 circle/path 也没有 CSS 盒），
    // 整棵留给绘制端当一张图序列化。固有尺寸按 width/height 属性 → viewBox → 300×150。
    if (entry.tag === 'svg') {
      const attrs = node.attrs || {};
      if (!entry.intrinsic) {
        const size = svgIntrinsicOf(attrs);
        entry.intrinsic = [size.width, size.height];
      }
      // 无 width/height 属性（或百分比）的内联 <svg> 根元素：Chrome 的默认宽度是
      // 包含块宽（100%），高度按 viewBox 宽高比；此前按 viewBox 固有尺寸（64×64）
      // 或 300×150 排版，溢出容器并撑高父盒（PAT-23/#162）。只在 CSS 宽高都是
      // auto 时补 width:100%；显式属性或 CSS 尺寸仍走 replaced 固有尺寸路径。
      const numericAttr = (raw) => {
        const text = String(raw == null ? '' : raw).trim();
        if (!text || text.endsWith('%') || text.toLowerCase() === 'auto') return null;
        const num = Number.parseFloat(text);
        return Number.isFinite(num) && num > 0 ? num : null;
      };
      const cssAuto = (value) => value == null || value === '' || String(value).trim().toLowerCase() === 'auto';
      const hasViewBox = svgAttrValue(attrs, 'viewBox') != null;
      if (hasViewBox
        && numericAttr(svgAttrValue(attrs, 'width')) == null
        && numericAttr(svgAttrValue(attrs, 'height')) == null
        && cssAuto(style.width) && cssAuto(style.height)) {
        entry.style = { ...style, width: '100%' };
      }
      emit(entry, sig || SKELETON_SIG);
      return;
    }
    let childPaths = null;
    if (deferBatch) {
      const inline = [];
      const texts = [];
      const counters = new Map();
      childPaths = new Map();
      let elementOrder = 0;
      let textOffset = 0;
      const deferredTextItems = [];
      const requestSlot = (styleArg, textArg, nodeArg, optsArg, kind) => deferBatch.request(styleArg, textArg, nodeArg, optsArg || null, kind);
      for (const child of childrenOf(node)) {
        if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
        const tag = String(child.tagName || child.tag || '').toLowerCase();
        if (child.nodeType === 3 || TEXT_TAGS.has(tag) || child.tag === '#text') {
          const text = String(child.text == null ? (child.nodeValue || child.textContent || '') : child.text);
          if (!text) continue;
          const ownOffset = textOffset;
          textOffset += text.length;
          texts.push(text);
          const metricsSlot = requestSlot(style, text, node, null, 'metrics');
          const firstMetricsSlot = firstStyle ? requestSlot(firstStyle, text, node, { styleProbe: true }, 'metrics') : null;
          const firstAdvancesSlot = firstStyle && advances ? requestSlot(firstStyle, text, node, { styleProbe: true }, 'advances') : null;
          const advancesSlot = advances && text.trim() ? requestSlot(style, text, node, null, 'advances') : null;
          const slot = inline.length;
          inline.push(null);
          deferredTextItems.push({ text, ownOffset, slot, metricsSlot, firstMetricsSlot, firstAdvancesSlot, advancesSlot });
          continue;
        }
        if (child.pseudo) {
          const pseudoPath = path + '::' + child.pseudo;
          const pseudoKey = stableKeys ? keyForNode(child, pseudoPath) : pseudoPath;
          childPaths.set(child, [pseudoPath, elementOrder++, pseudoKey]);
          inline.push({ type: 'element', path: pseudoKey });
          continue;
        }
        const index = (counters.get(tag) || 0) + 1;
        counters.set(tag, index);
        const childPath = path + '/' + tag + '[' + index + ']';
        const childKey = stableKeys ? keyForNode(child, childPath) : childPath;
        childPaths.set(child, [childPath, elementOrder++, childKey]);
        inline.push({ type: 'element', path: childKey });
      }
      entry.text = texts.join('');
      entry.inline = inline;
      const ownSlot = requestSlot(style, entry.text, node, null, 'metrics');
      const fontText = entry.text.trim() ? entry.text : null;
      const fontSlot = requestSlot(style, fontText, node, null, 'metrics');
      const rawLineHeight = style && style.lineHeight;
      const normalLineHeight = rawLineHeight == null || rawLineHeight === ''
        || String(rawLineHeight).trim().toLowerCase() === 'normal';
      const primarySlot = normalLineHeight ? requestSlot(style, null, node, { sample: 'Hg' }, 'metrics') : null;
      const firstFontSlot = firstStyle ? requestSlot(firstStyle, fontText, node, { styleProbe: true }, 'metrics') : null;
      const rawFirstLineHeight = firstStyle && firstStyle.lineHeight;
      const firstNormalLineHeight = firstStyle && (rawFirstLineHeight == null || rawFirstLineHeight === ''
        || String(rawFirstLineHeight).trim().toLowerCase() === 'normal');
      const firstPrimarySlot = firstStyle && firstNormalLineHeight ? requestSlot(firstStyle, null, node, { sample: 'Hg', styleProbe: true }, 'metrics') : null;
      deferBatch.addApply(() => {
        for (const item of deferredTextItems) {
          const text = item.text;
          const metrics = item.metricsSlot.result ? item.metricsSlot.result.metrics : null;
          const firstMetrics = item.firstMetricsSlot && item.firstMetricsSlot.result ? item.firstMetricsSlot.result.metrics : null;
          const firstAdvances = item.firstAdvancesSlot && item.firstAdvancesSlot.result ? item.firstAdvancesSlot.result.advances : null;
          if (text.trim() && metrics) {
            inline[item.slot] = {
              type: 'text',
              width: metrics.width,
              ascent: metrics.ascent,
              descent: metrics.descent,
              strutAscent: metrics.strutAscent || 0,
              ...(metrics.normalLineHeight ? { normalLineHeight: metrics.normalLineHeight } : {}),
              ...(metrics.normalLineHeight ? { naturalLineHeight: metrics.normalLineHeight } : {}),
              trimWidth: metrics.trimWidth == null ? metrics.width : metrics.trimWidth,
              ...(metrics.lineBoxHeight ? { lineAscent: metrics.lineAscent, lineBoxHeight: metrics.lineBoxHeight } : {}),
              text,
              textOffset: item.ownOffset,
              ...(advances ? { advances: item.advancesSlot && item.advancesSlot.result ? item.advancesSlot.result.advances : null } : {}),
              ...(firstStyle && firstMetrics ? {
                firstLine: {
                  width: firstMetrics.width,
                  ascent: firstMetrics.ascent,
                  descent: firstMetrics.descent,
                  strutAscent: firstMetrics.strutAscent || 0,
                  ...(firstMetrics.normalLineHeight ? { normalLineHeight: firstMetrics.normalLineHeight } : {}),
                  ...(firstMetrics.normalLineHeight ? { naturalLineHeight: firstMetrics.normalLineHeight } : {}),
                  trimWidth: firstMetrics.trimWidth == null ? firstMetrics.width : firstMetrics.trimWidth,
                  ...(firstMetrics.lineBoxHeight ? { lineAscent: firstMetrics.lineAscent, lineBoxHeight: firstMetrics.lineBoxHeight } : {}),
                  ...(firstAdvances ? { advances: firstAdvances } : {})
                }
              } : {})
            };
          } else if (!text.trim()) {
            inline[item.slot] = {
              type: 'text', width: metrics ? metrics.spaceWidth || 0 : 0, trimWidth: 0, ascent: 0, descent: 0, text, textOffset: item.ownOffset,
              ...(firstStyle && firstMetrics ? {
                firstLine: { width: firstMetrics.spaceWidth || 0, trimWidth: 0, ascent: 0, descent: 0 }
              } : {})
            };
          }
        }
        const own = ownSlot.result ? ownSlot.result.metrics : null;
        if (own && entry.text.trim()) entry.textMetrics = own;
        const font = fontSlot.result ? fontSlot.result.metrics : null;
        if (font) {
          if (globalThis.__typoraDisableChLength !== true && Number.isFinite(font.chWidth) && font.chWidth > 0) {
            entry.style = { ...style, chWidth: font.chWidth + 'px' };
          }
          const primary = primarySlot && primarySlot.result ? primarySlot.result.metrics : null;
          entry.fontMetrics = {
            ascent: font.ascent,
            descent: font.descent,
            strutAscent: font.strutAscent || 0,
            ...(font.normalLineHeight ? { normalLineHeight: font.normalLineHeight } : {}),
            ...(font.lineBoxHeight ? { lineAscent: font.lineAscent, lineBoxHeight: font.lineBoxHeight } : {}),
            ...(primary && primary.normalLineHeight ? {
              primaryNormalLineHeight: primary.normalLineHeight,
              primaryLineAscent: primary.lineAscent
            } : {})
          };
        }
        if (firstStyle) {
          const firstFont = firstFontSlot && firstFontSlot.result ? firstFontSlot.result.metrics : null;
          if (firstFont) {
            const firstPrimary = firstPrimarySlot && firstPrimarySlot.result ? firstPrimarySlot.result.metrics : null;
            entry.firstLine = {
              style: firstStyle,
              fontMetrics: {
                ascent: firstFont.ascent,
                descent: firstFont.descent,
                strutAscent: firstFont.strutAscent || 0,
                ...(firstFont.normalLineHeight ? { normalLineHeight: firstFont.normalLineHeight } : {}),
                ...(firstFont.lineBoxHeight ? { lineAscent: firstFont.lineAscent, lineBoxHeight: firstFont.lineBoxHeight } : {}),
                ...(firstPrimary && firstPrimary.normalLineHeight ? {
                  primaryNormalLineHeight: firstPrimary.normalLineHeight,
                  primaryLineAscent: firstPrimary.lineAscent
                } : {})
              }
            };
          } else {
            entry.firstLine = { style: firstStyle };
          }
        }
      });
    } else {
    const inline = [];
    const texts = [];
    const counters = new Map();
    childPaths = new Map();
    let elementOrder = 0;
    // 文本段在 node.text 里的起点：各文本节点按顺序拼，偏移也按顺序累加。
    let textOffset = 0;
    // childNodes 才有文本节点（兼容层的 `children` 只给元素）；DOM 与 UINode 都认。
    for (const child of childrenOf(node)) {
      if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
      const tag = String(child.tagName || child.tag || '').toLowerCase();
      if (child.nodeType === 3 || TEXT_TAGS.has(tag) || child.tag === '#text') {
        // 兼容层的 UINode 文本节点用 textContent；DOM 节点用 nodeValue。
        const text = String(child.text == null ? (child.nodeValue || child.textContent || '') : child.text);
        if (!text) continue;
        const ownOffset = textOffset;
        textOffset += text.length;
        texts.push(text);
        const metrics = measure(style, text, node);
        const firstMetrics = firstStyle ? measure(firstStyle, text, node, { styleProbe: true }) : null;
        const firstAdvances = firstStyle && advances ? advances(firstStyle, text, node, { styleProbe: true }) : null;
        if (text.trim() && metrics) {
          inline.push({
            type: 'text',
            width: metrics.width,
            ascent: metrics.ascent,
            descent: metrics.descent,
            strutAscent: metrics.strutAscent || 0,
            ...(metrics.normalLineHeight ? { normalLineHeight: metrics.normalLineHeight } : {}),
            // 运行时的 measure 本来就是按这段文本量的，所以它就是字体自然行高。
            ...(metrics.normalLineHeight ? { naturalLineHeight: metrics.normalLineHeight } : {}),
            trimWidth: metrics.trimWidth == null ? metrics.width : metrics.trimWidth,
            ...(metrics.lineBoxHeight ? { lineAscent: metrics.lineAscent, lineBoxHeight: metrics.lineBoxHeight } : {}),
            text,
            textOffset: ownOffset,
            ...(advances ? { advances: advances(style, text, node) } : {}),
            ...(firstStyle && firstMetrics ? {
              firstLine: {
                width: firstMetrics.width,
                ascent: firstMetrics.ascent,
                descent: firstMetrics.descent,
                strutAscent: firstMetrics.strutAscent || 0,
                ...(firstMetrics.normalLineHeight ? { normalLineHeight: firstMetrics.normalLineHeight } : {}),
                ...(firstMetrics.normalLineHeight ? { naturalLineHeight: firstMetrics.normalLineHeight } : {}),
                trimWidth: firstMetrics.trimWidth == null ? firstMetrics.width : firstMetrics.trimWidth,
                ...(firstMetrics.lineBoxHeight ? { lineAscent: firstMetrics.lineAscent, lineBoxHeight: firstMetrics.lineBoxHeight } : {}),
                ...(firstAdvances ? { advances: firstAdvances } : {})
              }
            } : {})
          });
        } else if (!text.trim()) {
          inline.push({
            type: 'text', width: metrics ? metrics.spaceWidth || 0 : 0, trimWidth: 0, ascent: 0, descent: 0, text, textOffset: ownOffset,
            ...(firstStyle && firstMetrics ? {
              firstLine: { width: firstMetrics.spaceWidth || 0, trimWidth: 0, ascent: 0, descent: 0 }
            } : {})
          });
        }
        continue;
      }
      // 伪元素不是 DOM 子节点：路径写成 parent::before，绘制端按 :: 拆父子。
      if (child.pseudo) {
        const pseudoPath = path + '::' + child.pseudo;
        const pseudoKey = stableKeys ? keyForNode(child, pseudoPath) : pseudoPath;
        childPaths.set(child, [pseudoPath, elementOrder++, pseudoKey]);
        inline.push({ type: 'element', path: pseudoKey });
        continue;
      }
      const index = (counters.get(tag) || 0) + 1;
      counters.set(tag, index);
      const childPath = path + '/' + tag + '[' + index + ']';
      const childKey = stableKeys ? keyForNode(child, childPath) : childPath;
      childPaths.set(child, [childPath, elementOrder++, childKey]);
      inline.push({ type: 'element', path: childKey });
    }
    entry.text = texts.join('');
    entry.inline = inline;
    // 没有自身文本的节点**不给** textMetrics：Chrome 里空的 inline-block / flex item
    // 基线取底边，给了样本度量会把基线算成字体盒 ascent（inline-flex-trim 的圆点因此高 3.5px）。
    const own = measure(style, entry.text, node);
    if (own && entry.text.trim()) entry.textMetrics = own;
    // 字体度量按**节点自己的文本**量（没有自身文本才退回样本）：
    // 纯拉丁元素与含 CJK 的样本，字体自然行高差 3px 以上。
    const font = measure(style, entry.text.trim() ? entry.text : null, node);
    if (font) {
      // 回退开关 __typoraDisableChLength=true：不注入 chWidth，内核按旧语义忽略 ch 长度。
      if (globalThis.__typoraDisableChLength !== true && Number.isFinite(font.chWidth) && font.chWidth > 0) {
        entry.style = { ...style, chWidth: font.chWidth + 'px' };
      }
      // line-height: normal's strut belongs to the primary font, not to every
      // fallback glyph that happens to appear in the element's own text. Probe
      // the primary font with a Latin sample so CJK fallback metrics only grow
      // the individual lines that actually use them.
      const rawLineHeight = style && style.lineHeight;
      const normalLineHeight = rawLineHeight == null || rawLineHeight === ''
        || String(rawLineHeight).trim().toLowerCase() === 'normal';
      const primary = normalLineHeight ? measure(style, null, node, { sample: 'Hg' }) : null;
      entry.fontMetrics = {
        ascent: font.ascent,
        descent: font.descent,
        strutAscent: font.strutAscent || 0,
        ...(font.normalLineHeight ? { normalLineHeight: font.normalLineHeight } : {}),
        ...(font.lineBoxHeight ? { lineAscent: font.lineAscent, lineBoxHeight: font.lineBoxHeight } : {}),
        ...(primary && primary.normalLineHeight ? {
          primaryNormalLineHeight: primary.normalLineHeight,
          primaryLineAscent: primary.lineAscent
        } : {})
      };
    }
    if (firstStyle) {
      const firstFont = measure(firstStyle, entry.text.trim() ? entry.text : null, node, { styleProbe: true });
      if (firstFont) {
        const rawFirstLineHeight = firstStyle && firstStyle.lineHeight;
        const firstNormalLineHeight = rawFirstLineHeight == null || rawFirstLineHeight === ''
          || String(rawFirstLineHeight).trim().toLowerCase() === 'normal';
        const firstPrimary = firstNormalLineHeight ? measure(firstStyle, null, node, { sample: 'Hg', styleProbe: true }) : null;
        entry.firstLine = {
          style: firstStyle,
          fontMetrics: {
            ascent: firstFont.ascent,
            descent: firstFont.descent,
            strutAscent: firstFont.strutAscent || 0,
            ...(firstFont.normalLineHeight ? { normalLineHeight: firstFont.normalLineHeight } : {}),
            ...(firstFont.lineBoxHeight ? { lineAscent: firstFont.lineAscent, lineBoxHeight: firstFont.lineBoxHeight } : {}),
            ...(firstPrimary && firstPrimary.normalLineHeight ? {
              primaryNormalLineHeight: firstPrimary.normalLineHeight,
              primaryLineAscent: firstPrimary.lineAscent
            } : {})
          }
        };
      } else {
        entry.firstLine = { style: firstStyle };
      }
    }
    }
    emit(entry, sig || SKELETON_SIG);
    if (!shallowRequest) {
      for (const [child, [childPath, childOrder, childKey]] of childPaths) walk(child, childPath, ownFontPx, childOrder, nodeKey, childKey);
    }
  };

  // ---- B15 Gate 2 Stage 1：两阶段 buildRequest（DOM 探针批量预填） ----
  // 仅当 boot 注入 options.prefetchMeasures 且未设回退开关 __typoraDisableMeasureProbeBatch=true
  // 时启用：阶段1 收集 record 与度量请求（保持原 walk 的样式取值、delta 签名、visited、剪枝与遍历顺序），
  // 阶段2 批量预填探针缓存，阶段3 按原顺序 finalize 度量/entry 并 emit（emit 顺序 = 原 DFS 先序）。
  // 关闭开关时走上面完全未改动的旧单阶段 walk，逐字节等价。
  const useProbeBatch = typeof options.prefetchMeasures === "function"
    && globalThis.__typoraDisableMeasureProbeBatch !== true
    && !stableKeys;
  if (useProbeBatch) {
    const records = [];
    const measureRequests = [];
    const pushMeasureRequest = (styleArg, textArg, nodeArg, optsArg) => {
      measureRequests.push({ style: styleArg, text: textArg, node: nodeArg, options: optsArg || null });
    };
    const descendLightBatched = (node, path, parentFontPx) => {
      const counters = new Map();
      let order = 0;
      for (const child of childrenOf(node)) {
        if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
        const childTag = String(child.tagName || child.tag || '').toLowerCase();
        if (child.nodeType === 3 || TEXT_TAGS.has(childTag) || child.tag === '#text') continue;
        const childOrder = order++;
        if (child.pseudo) {
          walkBatched(child, path + '::' + child.pseudo, parentFontPx, childOrder);
          continue;
        }
        const index = (counters.get(childTag) || 0) + 1;
        counters.set(childTag, index);
        walkBatched(child, path + '/' + childTag + '[' + index + ']', parentFontPx, childOrder);
      }
    };
    const walkBatched = (node, path, parentFontPx = 16, orderIndex = 0) => {
      // 样式取值/压缩/first-line 与旧 walk 完全一致（含 localRoot 覆盖与继承字号折算）。
      const rawStyle = styleOf(node) || {};
      const transformContainingBlock = hasTransformContainingBlock(rawStyle, node);
      const style = compactStyle(localRoot && node === root ? localRootStyle(rawStyle) : rawStyle, viewport, parentFontPx, rootFontPx);
      const rawFirst = firstLineStyleOf ? firstLineStyleOf(node) : (node.firstLineStyle || null);
      const firstStyle = rawFirst
        ? compactStyle(localRoot && node === root ? localRootStyle(rawFirst) : rawFirst, viewport, parentFontPx, rootFontPx)
        : null;
      const parsedOwn = Number.parseFloat(String(style.fontSize ?? ''));
      const ownFontPx = Number.isFinite(parsedOwn) && parsedOwn > 0 ? parsedOwn : parentFontPx;
      const hidden = String(style.display || '').trim().toLowerCase() === 'none';
      const entry = {
        path,
        parent: parentPathOf(path),
        tag: String(node.tagName || node.tag || '').toLowerCase(),
        text: '',
        style
      };
      const spanOf = (value) => {
        const n = Number.parseInt(String(value ?? ''), 10);
        return Number.isFinite(n) && n > 1 ? n : 1;
      };
      entry.colSpan = spanOf(node.colSpan ?? node.attrs?.colspan ?? node.attrs?.colSpan);
      entry.rowSpan = spanOf(node.rowSpan ?? node.attrs?.rowspan ?? node.attrs?.rowSpan);
      entry.orderIndex = orderIndex;
      if (transformContainingBlock) entry.transformContainingBlock = true;
      const intrinsic = node.intrinsicSize;
      if (intrinsic && Number(intrinsic.width) > 0 && Number(intrinsic.height) > 0) {
        entry.intrinsic = [Number(intrinsic.width), Number(intrinsic.height)];
      }
      let sig = null;
      if (delta) {
        delta.visited.add(path);
        bumpKernelV2Probe('sigVisits');
        sig = {
          rawStyle,
          firstStyle: rawFirst || null,
          parentFontPx,
          rootFontPx,
          vw: viewport.width,
          vh: viewport.height,
          shallow: shallowSigOf(node),
          intrinsicKey: entry.intrinsic ? entry.intrinsic[0] + "x" + entry.intrinsic[1] : "",
          spanKey: entry.colSpan + "," + entry.rowSpan,
          transformKey: transformContainingBlock ? "1" : "",
          svgKey: entry.tag === 'svg'
            ? JSON.stringify([
              svgAttrValue(node.attrs, 'width') || "",
              svgAttrValue(node.attrs, 'height') || "",
              svgAttrValue(node.attrs, 'viewBox') || ""
            ])
            : ""
        };
        const cached = delta.cache.get(path);
        if (cached
          && cached.rawStyle === sig.rawStyle
          && (cached.firstStyle ?? null) === sig.firstStyle
          && cached.parentFontPx === sig.parentFontPx
          && cached.rootFontPx === sig.rootFontPx
          && cached.vw === sig.vw
          && cached.vh === sig.vh
          && cached.shallow === sig.shallow
          && cached.intrinsicKey === sig.intrinsicKey
          && cached.spanKey === sig.spanKey
          && cached.transformKey === sig.transformKey
          && cached.svgKey === sig.svgKey) {
          if (hidden) {
            if (!pruneHiddenDelta) enumerateTouched(node, path);
          } else if (entry.tag !== 'svg') {
            descendLightBatched(node, path, ownFontPx);
          }
          return;
        }
      }
      if (hidden) {
        records.push({ kind: 'emit', entry, sig: sig || SKELETON_SIG });
        if (pruneHiddenDelta) return;
        const skeleton = (parentNode, parentPath) => {
          const counters = new Map();
          let order = 0;
          for (const child of childrenOf(parentNode)) {
            if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
            const childTag = String(child.tagName || child.tag || '').toLowerCase();
            if (child.nodeType === 3 || TEXT_TAGS.has(childTag) || child.tag === '#text') continue;
            const childOrder = order++;
            if (child.pseudo) {
              const pseudoPath = parentPath + '::' + child.pseudo;
              records.push({ kind: 'emit', entry: { path: pseudoPath, parent: parentPathOf(pseudoPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder }, sig: SKELETON_SIG });
              continue;
            }
            const index = (counters.get(childTag) || 0) + 1;
            counters.set(childTag, index);
            const childPath = parentPath + '/' + childTag + '[' + index + ']';
            records.push({ kind: 'emit', entry: { path: childPath, parent: parentPathOf(childPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder }, sig: SKELETON_SIG });
            skeleton(child, childPath);
          }
        };
        skeleton(node, path);
        return;
      }
      if (entry.tag === 'svg') {
        const attrs = node.attrs || {};
        if (!entry.intrinsic) {
          const size = svgIntrinsicOf(attrs);
          entry.intrinsic = [size.width, size.height];
        }
        const numericAttr = (raw) => {
          const text = String(raw == null ? '' : raw).trim();
          if (!text || text.endsWith('%') || text.toLowerCase() === 'auto') return null;
          const num = Number.parseFloat(text);
          return Number.isFinite(num) && num > 0 ? num : null;
        };
        const cssAuto = (value) => value == null || value === '' || String(value).trim().toLowerCase() === 'auto';
        const hasViewBox = svgAttrValue(attrs, 'viewBox') != null;
        if (hasViewBox
          && numericAttr(svgAttrValue(attrs, 'width')) == null
          && numericAttr(svgAttrValue(attrs, 'height')) == null
          && cssAuto(style.width) && cssAuto(style.height)) {
          entry.style = { ...style, width: '100%' };
        }
        records.push({ kind: 'emit', entry, sig: sig || SKELETON_SIG });
        return;
      }
      const inline = [];
      const texts = [];
      const textItems = [];
      const counters = new Map();
      const childPaths = new Map();
      let elementOrder = 0;
      let textOffset = 0;
      for (const child of childrenOf(node)) {
        if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
        const tag = String(child.tagName || child.tag || '').toLowerCase();
        if (child.nodeType === 3 || TEXT_TAGS.has(tag) || child.tag === '#text') {
          const text = String(child.text == null ? (child.nodeValue || child.textContent || '') : child.text);
          if (!text) continue;
          const ownOffset = textOffset;
          textOffset += text.length;
          texts.push(text);
          // 记录与旧 loop 同序的 measure 请求（advances 不用探针缓存，不在批量预取内）。
          pushMeasureRequest(style, text, node, null);
          if (firstStyle) pushMeasureRequest(firstStyle, text, node, { styleProbe: true });
          const slot = inline.length;
          inline.push(null);
          textItems.push({ text, ownOffset, slot });
          continue;
        }
        if (child.pseudo) {
          const pseudoPath = path + '::' + child.pseudo;
          childPaths.set(child, [pseudoPath, elementOrder++]);
          inline.push({ type: 'element', path: pseudoPath });
          continue;
        }
        const index = (counters.get(tag) || 0) + 1;
        counters.set(tag, index);
        const childPath = path + '/' + tag + '[' + index + ']';
        childPaths.set(child, [childPath, elementOrder++]);
        inline.push({ type: 'element', path: childPath });
      }
      const textJoined = texts.join('');
      // 与旧 walk 同序（文本子节点 → own → font → primary → firstStyle font → firstStyle primary）
      pushMeasureRequest(style, textJoined, node, null);
      pushMeasureRequest(style, textJoined.trim() ? textJoined : null, node, null);
      const rawLineHeight = style && style.lineHeight;
      const normalLineHeight = rawLineHeight == null || rawLineHeight === ''
        || String(rawLineHeight).trim().toLowerCase() === 'normal';
      if (normalLineHeight) pushMeasureRequest(style, null, node, { sample: 'Hg' });
      if (firstStyle) {
        pushMeasureRequest(firstStyle, textJoined.trim() ? textJoined : null, node, { styleProbe: true });
        const rawFirstLineHeight = firstStyle && firstStyle.lineHeight;
        const firstNormalLineHeight = rawFirstLineHeight == null || rawFirstLineHeight === ''
          || String(rawFirstLineHeight).trim().toLowerCase() === 'normal';
        if (firstNormalLineHeight) pushMeasureRequest(firstStyle, null, node, { sample: 'Hg', styleProbe: true });
      }
      records.push({ kind: 'node', node, entry, sig, style, firstStyle, inline, textItems, textJoined });
      for (const [child, [childPath, childOrder]] of childPaths) walkBatched(child, childPath, ownFontPx, childOrder);
    };

    walkBatched(root, String(root.tagName || root.tag || 'body').toLowerCase(), rootFontPx);
    if (measureRequests.length) {
      try { options.prefetchMeasures(measureRequests); } catch { /* 预填失败不中断，阶段3 回退逐探针 */ }
    }
    // 阶段3：按 record 先序结算（与原 walk 的 entry 字段赋值顺序/数值/emit 顺序逐项一致）。
    for (const rec of records) {
      if (rec.kind === 'emit') { emit(rec.entry, rec.sig); continue; }
      const { node, entry, sig, style, firstStyle, inline, textItems, textJoined } = rec;
      for (const item of textItems) {
        const text = item.text;
        const metrics = measure(style, text, node);
        const firstMetrics = firstStyle ? measure(firstStyle, text, node, { styleProbe: true }) : null;
        const firstAdvances = firstStyle && advances ? advances(firstStyle, text, node, { styleProbe: true }) : null;
        if (text.trim() && metrics) {
          inline[item.slot] = {
            type: 'text',
            width: metrics.width,
            ascent: metrics.ascent,
            descent: metrics.descent,
            strutAscent: metrics.strutAscent || 0,
            ...(metrics.normalLineHeight ? { normalLineHeight: metrics.normalLineHeight } : {}),
            // 运行时的 measure 本来就是按这段文本量的，所以它就是字体自然行高。
            ...(metrics.normalLineHeight ? { naturalLineHeight: metrics.normalLineHeight } : {}),
            trimWidth: metrics.trimWidth == null ? metrics.width : metrics.trimWidth,
            ...(metrics.lineBoxHeight ? { lineAscent: metrics.lineAscent, lineBoxHeight: metrics.lineBoxHeight } : {}),
            text,
            textOffset: item.ownOffset,
            ...(advances ? { advances: advances(style, text, node) } : {}),
            ...(firstStyle && firstMetrics ? {
              firstLine: {
                width: firstMetrics.width,
                ascent: firstMetrics.ascent,
                descent: firstMetrics.descent,
                strutAscent: firstMetrics.strutAscent || 0,
                ...(firstMetrics.normalLineHeight ? { normalLineHeight: firstMetrics.normalLineHeight } : {}),
                ...(firstMetrics.normalLineHeight ? { naturalLineHeight: firstMetrics.normalLineHeight } : {}),
                trimWidth: firstMetrics.trimWidth == null ? firstMetrics.width : firstMetrics.trimWidth,
                ...(firstMetrics.lineBoxHeight ? { lineAscent: firstMetrics.lineAscent, lineBoxHeight: firstMetrics.lineBoxHeight } : {}),
                ...(firstAdvances ? { advances: firstAdvances } : {})
              }
            } : {})
          };
        } else if (!text.trim()) {
          inline[item.slot] = {
            type: 'text', width: metrics ? metrics.spaceWidth || 0 : 0, trimWidth: 0, ascent: 0, descent: 0, text, textOffset: item.ownOffset,
            ...(firstStyle && firstMetrics ? {
              firstLine: { width: firstMetrics.spaceWidth || 0, trimWidth: 0, ascent: 0, descent: 0 }
            } : {})
          };
        }
      }
      entry.text = textJoined;
      entry.inline = inline;
      // 没有自身文本的节点**不给** textMetrics：Chrome 里空的 inline-block / flex item
      // 基线取底边，给了样本度量会把基线算成字体盒 ascent（inline-flex-trim 的圆点因此高 3.5px）。
      const own = measure(style, entry.text, node);
      if (own && entry.text.trim()) entry.textMetrics = own;
      // 字体度量按**节点自己的文本**量（没有自身文本才退回样本）：
      // 纯拉丁元素与含 CJK 的样本，字体自然行高差 3px 以上。
      const font = measure(style, entry.text.trim() ? entry.text : null, node);
      if (font) {
        // 回退开关 __typoraDisableChLength=true：不注入 chWidth，内核按旧语义忽略 ch 长度。
        if (globalThis.__typoraDisableChLength !== true && Number.isFinite(font.chWidth) && font.chWidth > 0) {
          entry.style = { ...style, chWidth: font.chWidth + 'px' };
        }
        const rawLineHeight = style && style.lineHeight;
        const normalLineHeight = rawLineHeight == null || rawLineHeight === ''
          || String(rawLineHeight).trim().toLowerCase() === 'normal';
        const primary = normalLineHeight ? measure(style, null, node, { sample: 'Hg' }) : null;
        entry.fontMetrics = {
          ascent: font.ascent,
          descent: font.descent,
          strutAscent: font.strutAscent || 0,
          ...(font.normalLineHeight ? { normalLineHeight: font.normalLineHeight } : {}),
          ...(font.lineBoxHeight ? { lineAscent: font.lineAscent, lineBoxHeight: font.lineBoxHeight } : {}),
          ...(primary && primary.normalLineHeight ? {
            primaryNormalLineHeight: primary.normalLineHeight,
            primaryLineAscent: primary.lineAscent
          } : {})
        };
      }
      if (firstStyle) {
        const firstFont = measure(firstStyle, entry.text.trim() ? entry.text : null, node, { styleProbe: true });
        if (firstFont) {
          const rawFirstLineHeight = firstStyle && firstStyle.lineHeight;
          const firstNormalLineHeight = rawFirstLineHeight == null || rawFirstLineHeight === ''
            || String(rawFirstLineHeight).trim().toLowerCase() === 'normal';
          const firstPrimary = firstNormalLineHeight ? measure(firstStyle, null, node, { sample: 'Hg', styleProbe: true }) : null;
          entry.firstLine = {
            style: firstStyle,
            fontMetrics: {
              ascent: firstFont.ascent,
              descent: firstFont.descent,
              strutAscent: firstFont.strutAscent || 0,
              ...(firstFont.normalLineHeight ? { normalLineHeight: firstFont.normalLineHeight } : {}),
              ...(firstFont.lineBoxHeight ? { lineAscent: firstFont.lineAscent, lineBoxHeight: firstFont.lineBoxHeight } : {}),
              ...(firstPrimary && firstPrimary.normalLineHeight ? {
                primaryNormalLineHeight: firstPrimary.normalLineHeight,
                primaryLineAscent: firstPrimary.lineAscent
              } : {})
            }
          };
        } else {
          entry.firstLine = { style: firstStyle };
        }
      }
      emit(entry, sig || SKELETON_SIG);
    }
  } else {
    const rootTag = String(root.tagName || root.tag || 'body').toLowerCase();
    const initialPath = stableKeys && rootApplyPath ? rootApplyPath : rootTag;
    const initialParentPx = rootParentFontPx != null ? rootParentFontPx : rootFontPx;
    walk(root, initialPath, initialParentPx, rootOrderIndex, rootParentKey, null);
  }
  return { viewport: { width: viewport.width, height: viewport.height }, nodes };
}

/** 把内核结果写回树：node.layout 是绘制端与几何 getter 认的形状。 */
// ---- B18 Step2b L2a: observer-mode (stable NodeId keys) helpers ----
// These helpers only serve the v2 observer path; the v1/legacy buildRequest path
// never calls them, so its request bytes and behavior stay unchanged.
function observerChildrenList(node) {
  const out = [];
  for (const child of childrenOf(node)) {
    if (!child) continue;
    if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
    const tag = String(child.tagName || child.tag || '').toLowerCase();
    if (child.nodeType === 3 || TEXT_TAGS.has(tag) || child.tag === '#text') continue;
    out.push(child);
  }
  return out;
}
function observerIsAttached(node, root) {
  let cursor = node || null;
  let guard = 0;
  while (cursor && guard++ < 100000) {
    if (cursor === root) return true;
    cursor = cursor.parentElement || null;
  }
  return false;
}
function observerNodeIsInSubtree(node, ancestor) {
  let cursor = node || null;
  let guard = 0;
  while (cursor && guard++ < 100000) {
    if (cursor === ancestor) return true;
    cursor = cursor.parentElement || null;
  }
  return false;
}
function observerIsInsideSvg(node, root) {
  let cursor = node;
  let guard = 0;
  while (cursor && guard++ < 100000) {
    const tag = String(cursor.tagName || cursor.tag || '').toLowerCase();
    if (tag === 'svg' && cursor !== node) return true;
    if (cursor === root) break;
    cursor = cursor.parentElement || null;
  }
  return false;
}
function observerOrderIndex(node) {
  const parent = node && node.parentElement;
  if (!parent) return 0;
  let order = 0;
  for (const child of observerChildrenList(parent)) {
    if (child === node) return order;
    order += 1;
  }
  return 0;
}
function observerApplyPath(node, root) {
  if (!node || !root) return null;
  if (node === root) return String(root.tagName || root.tag || 'body').toLowerCase();
  const segments = [];
  let cursor = node;
  let guard = 0;
  while (cursor && cursor !== root && guard++ < 100000) {
    const parent = cursor.parentElement;
    if (!parent) return null;
    if (cursor.pseudo) {
      segments.push('::' + cursor.pseudo);
      cursor = parent;
      continue;
    }
    const tag = String(cursor.tagName || cursor.tag || '').toLowerCase();
    let index = 0;
    let found = false;
    for (const child of observerChildrenList(parent)) {
      if (child.pseudo) continue;
      const childTag = String(child.tagName || child.tag || '').toLowerCase();
      if (childTag !== tag) continue;
      index += 1;
      if (child === cursor) { found = true; break; }
    }
    if (!found) index = 1;
    segments.push('/' + tag + '[' + index + ']');
    cursor = parent;
  }
  if (cursor !== root) return null;
  let path = String(root.tagName || root.tag || 'body').toLowerCase();
  for (let index = segments.length - 1; index >= 0; index -= 1) path += segments[index];
  return path;
}

function resetNodeBox(node) {
  if (!node) return;
  if (node.layout) node.layout = { x: 0, y: 0, w: 0, h: 0 };
  if (node.contentLayout) node.contentLayout = { x: 0, y: 0, w: 0, h: 0 };
  if (node.lines) node.lines = [];
  for (const child of childrenOf(node)) resetNodeBox(child);
}

function writeNodeBox(node, box) {
  node.layout = { x: box.rect[0], y: box.rect[1], w: box.rect[2], h: box.rect[3] };
  node.contentLayout = { x: box.content[0], y: box.content[1], w: box.content[2], h: box.content[3] };
  // 文字行：绘制端按 start/end 切 node.text，按 x/baseline 落点。
  node.lines = Array.isArray(box.lines) ? box.lines : [];
}

function resolveNodeByPath(root, pathText) {
  if (!root || typeof pathText !== "string") return null;
  const rootPath = String(root.tagName || root.tag || "body").toLowerCase();
  if (pathText === rootPath) return root;
  if (!pathText.startsWith(rootPath)) return null;
  let cursor = root;
  let offset = rootPath.length;
  while (offset < pathText.length) {
    if (pathText.startsWith("::", offset)) {
      const slash = pathText.indexOf("/", offset + 2);
      const pseudo = pathText.slice(offset + 2, slash < 0 ? undefined : slash);
      let found = null;
      for (const child of childrenOf(cursor)) {
        if (child && child.pseudo && String(child.pseudo) === pseudo) { found = child; break; }
      }
      if (!found) return null;
      cursor = found;
      offset = slash < 0 ? pathText.length : slash;
      continue;
    }
    if (pathText[offset] !== "/") return null;
    const slash = pathText.indexOf("/", offset + 1);
    const segment = pathText.slice(offset + 1, slash < 0 ? undefined : slash);
    const match = /^(.*)\[(\d+)\]$/.exec(segment);
    if (!match) return null;
    const tag = match[1];
    const wanted = Number(match[2]);
    let seen = 0;
    let found = null;
    for (const child of childrenOf(cursor)) {
      if (!child) continue;
      const childTag = String(child.tagName || child.tag || "").toLowerCase();
      if (TEXT_TAGS.has(childTag) || child.tag === "#text" || child.pseudo) continue;
      if (childTag !== tag) continue;
      seen += 1;
      if (seen === wanted) { found = child; break; }
    }
    if (!found) return null;
    cursor = found;
    offset = slash < 0 ? pathText.length : slash;
  }
  return cursor;
}

function stableNodeOf(options, key) {
  const nodeByKey = options && options.nodeByKey;
  if (!nodeByKey || key == null || typeof nodeByKey.get !== "function") return null;
  return nodeByKey.get(key) || null;
}

function resolveSparseNode(root, box, options) {
  if (!box) return null;
  if (box.key != null) {
    const stable = stableNodeOf(options, box.key);
    if (stable) return stable;
  }
  return resolveNodeByPath(root, box.path != null ? box.path : box.key);
}

function resolveRemovedNode(root, item, options) {
  const key = item && typeof item === "object" ? item.key : item;
  const stable = stableNodeOf(options, key);
  if (stable) return stable;
  const pathText = item && typeof item === "object" && item.path != null ? item.path : key;
  return resolveNodeByPath(root, pathText);
}

function applySparseBoxes(root, response, options) {
  let applied = 0;
  const touchedSvg = [];
  for (const box of response.nodes || []) {
    const node = resolveSparseNode(root, box, options);
    if (!node) continue;
    writeNodeBox(node, box);
    applied += 1;
    if (String(node.tag || node.tagName || "").toLowerCase() === "svg" && !touchedSvg.includes(node)) touchedSvg.push(node);
  }
  for (const item of response.removed || []) {
    const node = resolveRemovedNode(root, item, options);
    if (node) resetNodeBox(node);
  }
  for (const svg of touchedSvg) {
    if (svg.layout && svg.layout.w > 0 && svg.layout.h > 0) layoutSvgChildBoxes(svg, svg.layout);
  }
  return applied;
}

function applyFullBoxes(root, response) {
  // 被剪掉的隐藏子树不在结果里：先统一归零，避免它们沿用上一次可见时的盒子。
  resetNodeBox(root);
  const byPath = new Map();
  const svgNodes = [];
  const walk = (node, path) => {
    byPath.set(path, node);
    if (String(node.tag || node.tagName || '').toLowerCase() === 'svg') svgNodes.push(node);
    const counters = new Map();
    for (const child of childrenOf(node)) {
      const tag = String(child.tagName || child.tag || '').toLowerCase();
      if (TEXT_TAGS.has(tag) || child.tag === '#text') continue;
      if (child.pseudo) {
        walk(child, path + '::' + child.pseudo);
        continue;
      }
      const index = (counters.get(tag) || 0) + 1;
      counters.set(tag, index);
      walk(child, path + '/' + tag + '[' + index + ']');
    }
  };
  walk(root, String(root.tagName || root.tag || 'body').toLowerCase());
  let applied = 0;
  for (const box of response.nodes || []) {
    const node = byPath.get(box.path);
    if (!node) continue;
    writeNodeBox(node, box);
    applied += 1;
  }
  // <svg> 子图形元素不进内核（整棵当替换元素）；盒子落定后按 viewBox 几何回填
  // path/rect 等子元素的判定盒（#162 inline-svg-container-size）。
  for (const svg of svgNodes) {
    if (svg.layout && svg.layout.w > 0 && svg.layout.h > 0) layoutSvgChildBoxes(svg, svg.layout);
  }
  return applied;
}

// R3：observer Delta 走稀疏回写（稳定 key→UINode 映射/逐段路径解析，不 reset 全树、
// 不重建整树 path Map）；Full 与旧 JSON/v1 仍保留完整 reset+walk 作为自愈/兼容路径。
export function applyBoxes(root, response, options = null) {
  if (!response) return 0;
  if (response.delta === true) return applySparseBoxes(root, response, options);
  return applyFullBoxes(root, response);
}

function makeKernelDetail() {
  return {
    jsonEncodeMs: 0, wasmCallMs: 0, jsonParseMs: 0, responseBytes: 0, responseNodes: 0, kernelCalls: 0,
    opsPrepMs: 0, materializeMs: 0, inputBytes: 0, outputBytes: 0,
    cacheHits: 0, cacheMisses: 0, invalidatedNodes: 0, reflowNodes: 0,
    changedBoxes: 0, changedLines: 0, kernelRemoved: 0, fallbackCount: 0,
    templateHits: 0, templateMisses: 0, templateEntries: 0, templateBytes: 0,
    opsPrepStateMs: 0,
    opsPrepSplitMs: 0,
    opsPrepNewLoopMs: 0,
    opsPrepExistingLoopMs: 0,
    opsPrepCommitMs: 0,
    opsPrepDeep: 0,
    newNodesCount: 0,
    oldEntriesCount: 0,
    removeCount: 0,
    topRemovalsCount: 0,
    prepareNodePayloadCalls: 0,
    newTextBuildCalls: 0,
    existingTextBuildCalls: 0,
    textInlineEntriesBuilt: 0,
    styleSigPairsTotal: 0,
    styleSigNewCalls: 0,
    styleSigNewBuilds: 0,
    extraKeyNewBuilds: 0,
    extraKeyFailTag: 0,
    extraKeyFailColSpan: 0,
    extraKeyFailRowSpan: 0,
    extraKeyFailTcb: 0,
    extraKeyFailIntrinsic: 0,
    extraKeyFailFirstPresent: 0,
    extraKeyFailFirstStyle: 0,
    extraKeyFailFirstFont: 0,
    textRefChecks: 0,
    textDeepChecks: 0,
    textDeepFailText: 0,
    textDeepFailMetricsRev: 0,
    textDeepFailInline: 0,
    textDeepFailTextMetrics: 0,
    textDeepFailFontMetrics: 0,
    textInlineEntriesCompared: 0,
    textMetricFieldsCompared: 0,
    internCalls: 0,
    internCreated: 0,
    internTotalBytes: 0,
    internKeyChars: 0,
    styleIdLookups: 0,
    styleIdMisses: 0,
    styleOpChecks: 0,
    styleOpAdded: 0,
    textOpChecks: 0,
    textOpAdded: 0,
    prepCommitCalls: 0,
    prepCommitMetaEntries: 0,
    prepCommitStyleEntries: 0,
    prepCommitTextEntries: 0,
    opsSetViewport: 0,
    opsInsertNode: 0,
    opsRemoveSubtree: 0,
    opsMoveNode: 0,
    opsSetStyle: 0,
    opsSetText: 0,
    opsSetChildrenOrder: 0,
    opsInvalidate: 0,
    opsUpsertStyle: 0,
    opsUpsertText: 0,
    opsReset: 0,
    opsTotal: 0,
    opsPushCalls: 0,
    decodeErrors: 0,
    cloneEntries: 0,
    cloneEntriesBaseline: 0,
    metaOverlayWrites: 0,
    sentStylesAdded: 0,
    sentTextsAdded: 0,
    removeSetAllocations: 0,
    removedMapAllocations: 0,
    removalSorts: 0,
    removalSortsBaseline: 0,
    newNodeSorts: 0,
    newNodeSortsBaseline: 0,
    textChanged: 0,
    textBuilds: 0,
    textReuseHits: 0,
    textRefHits: 0,
    textCompareHits: 0,
    textCompareSkipped: 0,
    styleSigCalls: 0,
    styleSigBuilds: 0,
    styleSigCacheHits: 0,
    styleSigReuseHits: 0,
    extraKeyChecks: 0,
    extraKeyReuseHits: 0,
    materializeLinesCopyCalls: 0,
    materializeLineCopies: 0,
    materializeLineArrays: 0,
    materializeBoxCopies: 0,
    materializeAllocations: 0,
    materializeNodes: 0,
    opsPrepCreateStateMs: 0,
    opsPrepRemoveMs: 0,
    opsPrepSplitScanMs: 0,
    opsPrepAllocateIdsMs: 0,
    opsPrepNewSortSetupMs: 0,
    opsPrepNewPrepareMs: 0,
    opsPrepNewStyleSigMs: 0,
    opsPrepExistingStyleSigMs: 0,
    opsPrepStyleSigMs: 0,
    opsPrepExtraKeyMs: 0,
    opsPrepNewTextBuildMs: 0,
    opsPrepExistingTextBuildMs: 0,
    opsPrepTextBuildMs: 0,
    opsPrepTextRefMs: 0,
    opsPrepTextDeepMs: 0,
    opsPrepNewInternMs: 0,
    opsPrepExistingInternMs: 0,
    opsPrepInternTotalMs: 0,
    opsPrepInternEncodeMs: 0,
    opsPrepInternKeyMapMs: 0,
    opsPrepInternEncodeCalls: 0,
    opsPrepInternEncodeBytes: 0,
    opsPrepOpsPushMs: 0,
    opsPrepMetaBuildMs: 0,
    opsPrepNewMetaBuildMs: 0,
    opsPrepExistingMetaBuildMs: 0,
    opsPrepMetaWriteMs: 0,
    opsPrepNewMetaWriteMs: 0,
    opsPrepExistingMetaWriteMs: 0,
  };
}

function kernelTimingTraceFields(detail) {
  if (!detail) return {};
  const round = (value) => +(Number(value) || 0).toFixed(2);
  return {
    opsPrepMs: round(detail.opsPrepMs),
    encodeMs: round(detail.jsonEncodeMs),
    wasmMs: round(detail.wasmCallMs),
    decodeMs: round(detail.jsonParseMs),
    materializeMs: round(detail.materializeMs),
    inputBytes: detail.inputBytes || 0,
    outputBytes: detail.outputBytes || 0,
    changedBoxes: detail.changedBoxes || 0,
    changedLines: detail.changedLines || 0,
    kernelRemoved: detail.kernelRemoved || 0,
    cacheHits: detail.cacheHits || 0,
    cacheMisses: detail.cacheMisses || 0,
    invalidatedNodes: detail.invalidatedNodes || 0,
    reflowNodes: detail.reflowNodes || 0,
    fallbackCount: detail.fallbackCount || 0,
    opsPrepDeep: detail.opsPrepDeep === true || detail.opsPrepDeep === 1 ? 1 : 0,
    opsPrepStateMs: round(detail.opsPrepStateMs),
    opsPrepSplitMs: round(detail.opsPrepSplitMs),
    opsPrepNewLoopMs: round(detail.opsPrepNewLoopMs),
    opsPrepExistingLoopMs: round(detail.opsPrepExistingLoopMs),
    opsPrepCommitMs: round(detail.opsPrepCommitMs),
    opsPrepUnaccountedMs: round(Math.max(0, (Number(detail.opsPrepMs) || 0) - (Number(detail.opsPrepStateMs) || 0) - (Number(detail.opsPrepSplitMs) || 0) - (Number(detail.opsPrepNewLoopMs) || 0) - (Number(detail.opsPrepExistingLoopMs) || 0))),
    opsPrepCreateStateMs: round(detail.opsPrepCreateStateMs),
    opsPrepRemoveMs: round(detail.opsPrepRemoveMs),
    opsPrepSplitScanMs: round(detail.opsPrepSplitScanMs),
    opsPrepAllocateIdsMs: round(detail.opsPrepAllocateIdsMs),
    opsPrepNewSortSetupMs: round(detail.opsPrepNewSortSetupMs),
    opsPrepNewPrepareMs: round(detail.opsPrepNewPrepareMs),
    opsPrepNewStyleSigMs: round(detail.opsPrepNewStyleSigMs),
    opsPrepExistingStyleSigMs: round(detail.opsPrepExistingStyleSigMs),
    opsPrepStyleSigMs: round(detail.opsPrepStyleSigMs),
    opsPrepExtraKeyMs: round(detail.opsPrepExtraKeyMs),
    opsPrepNewTextBuildMs: round(detail.opsPrepNewTextBuildMs),
    opsPrepExistingTextBuildMs: round(detail.opsPrepExistingTextBuildMs),
    opsPrepTextBuildMs: round(detail.opsPrepTextBuildMs),
    opsPrepTextRefMs: round(detail.opsPrepTextRefMs),
    opsPrepTextDeepMs: round(detail.opsPrepTextDeepMs),
    opsPrepNewInternMs: round(detail.opsPrepNewInternMs),
    opsPrepExistingInternMs: round(detail.opsPrepExistingInternMs),
    opsPrepInternTotalMs: round(detail.opsPrepInternTotalMs),
    opsPrepInternEncodeMs: round(detail.opsPrepInternEncodeMs),
    opsPrepInternKeyMapMs: round(detail.opsPrepInternKeyMapMs),
    opsPrepOpsPushMs: round(detail.opsPrepOpsPushMs),
    opsPrepMetaBuildMs: round(detail.opsPrepMetaBuildMs),
    opsPrepNewMetaBuildMs: round(detail.opsPrepNewMetaBuildMs),
    opsPrepExistingMetaBuildMs: round(detail.opsPrepExistingMetaBuildMs),
    opsPrepMetaWriteMs: round(detail.opsPrepMetaWriteMs),
    opsPrepNewMetaWriteMs: round(detail.opsPrepNewMetaWriteMs),
    opsPrepExistingMetaWriteMs: round(detail.opsPrepExistingMetaWriteMs),
    newNodesCount: detail.newNodesCount || 0,
    oldEntriesCount: detail.oldEntriesCount || 0,
    removeCount: detail.removeCount || 0,
    topRemovalsCount: detail.topRemovalsCount || 0,
    prepareNodePayloadCalls: detail.prepareNodePayloadCalls || 0,
    newTextBuildCalls: detail.newTextBuildCalls || 0,
    existingTextBuildCalls: detail.existingTextBuildCalls || 0,
    textInlineEntriesBuilt: detail.textInlineEntriesBuilt || 0,
    styleSigPairsTotal: detail.styleSigPairsTotal || 0,
    styleSigNewCalls: detail.styleSigNewCalls || 0,
    styleSigNewBuilds: detail.styleSigNewBuilds || 0,
    extraKeyNewBuilds: detail.extraKeyNewBuilds || 0,
    extraKeyFailTag: detail.extraKeyFailTag || 0,
    extraKeyFailColSpan: detail.extraKeyFailColSpan || 0,
    extraKeyFailRowSpan: detail.extraKeyFailRowSpan || 0,
    extraKeyFailTcb: detail.extraKeyFailTcb || 0,
    extraKeyFailIntrinsic: detail.extraKeyFailIntrinsic || 0,
    extraKeyFailFirstPresent: detail.extraKeyFailFirstPresent || 0,
    extraKeyFailFirstStyle: detail.extraKeyFailFirstStyle || 0,
    extraKeyFailFirstFont: detail.extraKeyFailFirstFont || 0,
    textRefChecks: detail.textRefChecks || 0,
    textDeepChecks: detail.textDeepChecks || 0,
    textDeepFailText: detail.textDeepFailText || 0,
    textDeepFailMetricsRev: detail.textDeepFailMetricsRev || 0,
    textDeepFailInline: detail.textDeepFailInline || 0,
    textDeepFailTextMetrics: detail.textDeepFailTextMetrics || 0,
    textDeepFailFontMetrics: detail.textDeepFailFontMetrics || 0,
    textInlineEntriesCompared: detail.textInlineEntriesCompared || 0,
    textMetricFieldsCompared: detail.textMetricFieldsCompared || 0,
    internCalls: detail.internCalls || 0,
    internCreated: detail.internCreated || 0,
    internTotalBytes: detail.internTotalBytes || 0,
    internKeyChars: detail.internKeyChars || 0,
    styleIdLookups: detail.styleIdLookups || 0,
    styleIdMisses: detail.styleIdMisses || 0,
    styleOpChecks: detail.styleOpChecks || 0,
    styleOpAdded: detail.styleOpAdded || 0,
    textOpChecks: detail.textOpChecks || 0,
    textOpAdded: detail.textOpAdded || 0,
    prepCommitCalls: detail.prepCommitCalls || 0,
    prepCommitMetaEntries: detail.prepCommitMetaEntries || 0,
    prepCommitStyleEntries: detail.prepCommitStyleEntries || 0,
    prepCommitTextEntries: detail.prepCommitTextEntries || 0,
    opsSetViewport: detail.opsSetViewport || 0,
    opsInsertNode: detail.opsInsertNode || 0,
    opsRemoveSubtree: detail.opsRemoveSubtree || 0,
    opsMoveNode: detail.opsMoveNode || 0,
    opsSetStyle: detail.opsSetStyle || 0,
    opsSetText: detail.opsSetText || 0,
    opsSetChildrenOrder: detail.opsSetChildrenOrder || 0,
    opsInvalidate: detail.opsInvalidate || 0,
    opsUpsertStyle: detail.opsUpsertStyle || 0,
    opsUpsertText: detail.opsUpsertText || 0,
    opsReset: detail.opsReset || 0,
    opsTotal: detail.opsTotal || 0,
    opsPushCalls: detail.opsPushCalls || 0,
    decodeErrors: detail.decodeErrors || 0,
    cloneEntries: detail.cloneEntries || 0,
    cloneEntriesBaseline: detail.cloneEntriesBaseline || 0,
    metaOverlayWrites: detail.metaOverlayWrites || 0,
    sentStylesAdded: detail.sentStylesAdded || 0,
    sentTextsAdded: detail.sentTextsAdded || 0,
    removeSetAllocations: detail.removeSetAllocations || 0,
    removedMapAllocations: detail.removedMapAllocations || 0,
    removalSorts: detail.removalSorts || 0,
    removalSortsBaseline: detail.removalSortsBaseline || 0,
    newNodeSorts: detail.newNodeSorts || 0,
    newNodeSortsBaseline: detail.newNodeSortsBaseline || 0,
    textChanged: detail.textChanged || 0,
    textBuilds: detail.textBuilds || 0,
    textReuseHits: detail.textReuseHits || 0,
    textRefHits: detail.textRefHits || 0,
    textCompareHits: detail.textCompareHits || 0,
    textCompareSkipped: detail.textCompareSkipped || 0,
    styleSigCalls: detail.styleSigCalls || 0,
    styleSigBuilds: detail.styleSigBuilds || 0,
    styleSigCacheHits: detail.styleSigCacheHits || 0,
    styleSigReuseHits: detail.styleSigReuseHits || 0,
    extraKeyChecks: detail.extraKeyChecks || 0,
    extraKeyReuseHits: detail.extraKeyReuseHits || 0,
    materializeLinesCopyCalls: detail.materializeLinesCopyCalls || 0,
    materializeLineCopies: detail.materializeLineCopies || 0,
    materializeLineArrays: detail.materializeLineArrays || 0,
    materializeBoxCopies: detail.materializeBoxCopies || 0,
    materializeAllocations: detail.materializeAllocations || 0,
    materializeNodes: detail.materializeNodes || 0,
    opsPrepInternEncodeCalls: detail.opsPrepInternEncodeCalls || 0,
    opsPrepInternEncodeBytes: detail.opsPrepInternEncodeBytes || 0,
  };
}

export function createRustBackend(options = {}) {
  let root = null;
  let warnedObserverRecovery = false;
  const textBatchScheduler = options.textBatch && typeof options.textBatch.createBatch === 'function' ? options.textBatch : null;
  const isRecoverableObserverError = (error) => !!(error && error.needsFullRebuild === true
    && (error.kind === 'decode_invariant' || error.kind === 'state_invariant'));
  const warnObserverRecoveryOnce = (error) => {
    if (warnedObserverRecovery) return;
    warnedObserverRecovery = true;
    try {
      console.warn("[typora-kernel-v2] observer decode/state invariant, rebuilding Full from DOM: " + String(error && error.message ? error.message : error));
    } catch { /* ignore */ }
  };
  const resetObserverSessionState = (state) => {
    try {
      if (state && state.observer) {
        state.observer.ready = false;
        state.observer.live.clear();
        if (state.observer.sigCache) state.observer.sigCache.clear();
      }
      if (state) {
        state.sent = false;
        state.cache.clear();
        state.localKey = null;
      }
    } catch { /* ignore */ }
  };
  return {
    kind: 'rust',
    // 同步后端：wasm 内核随调用就位，没有异步 init。少了这面旗，布局注册表会认为它
    // 未就绪、每帧静默退回 js 后端（页面能开、但盒子全是 0）。
    ready: true,
    mount(next) {
      root = next;
    },
    compute(viewport, localOptions = {}) {
      if (!root) return false;
      const localRoot = localOptions && localOptions.localRoot ? localOptions.localRoot : null;
      const requestOptions = localRoot ? { ...options, localRoot } : options;
      const kernel = options.kernel;
      if (!kernel || typeof kernel.layout !== 'function') {
        throw new Error('[typora] rust backend 需要 kernel.layout(request)');
      }
      // 持久 session：只发签名变化的节点，内核合并后整树重排（算法不变）。
      // 任何不一致（内核报错/响应异常）都清掉 session 缓存并退回下方无状态全量路。
      // B18 Step2b L2a: observer-driven v2 delta. The compat TreeMutationObserver
      // records the four source classes; this path rebuilds only affected entries
      // with stable NodeId keys and lets wasm-kernel encode the frozen LK2 ops.
      const observer = options.treeObserver || null;
      const baseObserverEligible = isKernelV2Enabled()
        && !!observer
        && typeof observer.takeInvalidations === 'function'
        && kernel.kernelV2Available === true
        && typeof kernel.layoutDelta === 'function'
        && !localRoot;
      const observerPreviewState = baseObserverEligible ? sessionStateFor(root) : null;
      const observerEligible = baseObserverEligible
        && !(observerPreviewState && observerPreviewState.observer && observerPreviewState.observer.failed === true);
      if (observerEligible) {
        const maxObserverRecovery = 2;
        let recoveryAttempts = 0;
        let recoveryCounted = false;
        for (let attempt = 0; attempt <= maxObserverRecovery; attempt += 1) {
        try {
          const state = sessionStateFor(root);
          let obs = state.observer;
          if (!obs) {
            obs = state.observer = {
              ready: false,
              live: new Map(),
              sigCache: new Map(),
              keys: new WeakMap(),
              keyCounter: 0,
              lastViewport: null,
            };
          }
          const trace = globalThis.__typoraLayoutTrace;
          const kernelDetail = trace ? makeKernelDetail() : null;
          let fullRemeasurePending = false;
          if (typeof options.consumeFullRemeasure === 'function') {
            try { fullRemeasurePending = options.consumeFullRemeasure() === true; } catch { fullRemeasurePending = false; }
          }
          const keyOf = (node) => {
            if (!node) return null;
            let key = obs.keys.get(node);
            if (!key) {
              key = 'k' + (++obs.keyCounter);
              obs.keys.set(node, key);
            }
            return key;
          };
          const resolveRootFontPx = () => {
            let value = options.rootFontSize;
            try { if (typeof value === 'function') value = value(viewport); } catch { value = null; }
            const n = Number(value);
            return Number.isFinite(n) && n > 0 ? n : 16;
          };
          const rootFontPx = resolveRootFontPx();
          const styleOfRaw = options.styleOf || ((node) => node.style || {});
          const fontPxCache = new WeakMap();
          const ownFontPxOf = (node) => {
            if (!node) return rootFontPx;
            const cached = fontPxCache.get(node);
            if (cached !== undefined) return cached;
            let parentPx = rootFontPx;
            const parent = node.parentElement;
            if (node !== root && parent) {
              let underRoot = false;
              for (let cursor = parent; cursor; cursor = cursor.parentElement) {
                if (cursor === root) { underRoot = true; break; }
              }
              if (underRoot) parentPx = ownFontPxOf(parent);
            }
            const raw = styleOfRaw(node) || {};
            const style = compactStyle(raw, viewport, parentPx, rootFontPx);
            const parsed = Number.parseFloat(String(style.fontSize ?? ''));
            const px = Number.isFinite(parsed) && parsed > 0 ? parsed : parentPx;
            fontPxCache.set(node, px);
            return px;
          };
          const baseOptions = (batch, extra = null) => ({
            ...options,
            stableKeys: true,
            nodeKey: keyOf,
            fullHiddenWalk: true,
            prefetchMeasures: undefined,
            entrySigCache: obs.sigCache,
            ...(batch ? { textBatch: batch, deferMeasures: true } : {}),
            ...(extra || {}),
          });
          const buildFullEntries = (batch) => {
            const sigMap = new Map();
            obs.sigCache = sigMap;
            return buildRequest(root, viewport, baseOptions(batch, { entrySigCache: sigMap, sigCheck: false })).nodes;
          };
          const buildShallow = (node, batch) => {
            const parent = node === root ? null : node.parentElement;
            const applyPath = observerApplyPath(node, root);
            if (!applyPath) return null;
            const parentFontPx = node === root || !parent ? rootFontPx : ownFontPxOf(parent);
            const request = buildRequest(node, viewport, {
              ...baseOptions(batch),
              shallow: true,
              parentFontPx,
              rootParentKey: parent ? keyOf(parent) : null,
              rootOrderIndex: node === root ? 0 : observerOrderIndex(node),
              rootApplyPath: applyPath,
            });
            return request.nodes[0] || null;
          };
          const buildDeep = (node, batch) => {
            const parent = node === root ? null : node.parentElement;
            const applyPath = observerApplyPath(node, root);
            if (!applyPath) return [];
            const parentFontPx = node === root || !parent ? rootFontPx : ownFontPxOf(parent);
            const request = buildRequest(node, viewport, {
              ...baseOptions(batch),
              shallow: false,
              parentFontPx,
              rootParentKey: parent ? keyOf(parent) : null,
              rootOrderIndex: node === root ? 0 : observerOrderIndex(node),
              rootApplyPath: applyPath,
            });
            return request.nodes || [];
          };
          const syncLiveEntries = (entries) => {
            for (const entry of entries) {
              if (entry && entry.node) obs.live.set(entry.path, entry.node);
            }
          };
          const replaceLiveEntries = (entries) => {
            obs.live.clear();
            syncLiveEntries(entries);
          };
          const removeLiveSubtree = (rootNode) => {
            for (const [key, node] of [...obs.live.entries()]) {
              if (observerNodeIsInSubtree(node, rootNode)) {
                obs.live.delete(key);
                if (obs.sigCache) obs.sigCache.delete(key);
              }
            }
          };
          const pushTrace = (fields) => {
            if (!trace) return;
            const round = (value) => +(Number(value) || 0).toFixed(2);
            trace.push({
              ...(fields.textBatch ? { textBatch: fields.textBatch } : {}),
              prepMs: round(fields.prepMs),
              textBatchMs: round(fields.textBatchMs),
              buildMs: round(fields.buildMs),
              kernelMs: round(fields.kernelMs),
              applyMs: round(fields.applyMs),
              containerMs: round(fields.containerMs),
              upserts: fields.upserts || 0,
              nodes: fields.nodes || 0,
              visitedNodes: fields.visitedNodes || 0,
              recordsProcessed: fields.recordsProcessed || 0,
              scopeNodes: obs.live.size,
              removed: fields.removed || 0,
              reset: fields.reset === true,
              delta: fields.delta !== false,
              ...(fields.fullRemeasure ? { fullRemeasure: true } : {}),
              ...kernelTimingTraceFields(kernelDetail),
              ...(kernelDetail ? {
                jsonEncodeMs: +kernelDetail.jsonEncodeMs.toFixed(2),
                wasmCallMs: +kernelDetail.wasmCallMs.toFixed(2),
                jsonParseMs: +kernelDetail.jsonParseMs.toFixed(2),
                responseBytes: kernelDetail.responseBytes,
                responseNodes: kernelDetail.responseNodes,
                kernelCalls: kernelDetail.kernelCalls,
                ...(kernelDetail.templateEntries != null ? {
                  templateHits: kernelDetail.templateHits,
                  templateMisses: kernelDetail.templateMisses,
                  templateEntries: kernelDetail.templateEntries,
                  templateBytes: kernelDetail.templateBytes,
                } : {}),
              } : {}),
            });
          };
          const runAfterLayout = (checkContainers) => {
            if (trace) {
              const started = performance.now();
              const changed = checkContainers && typeof options.afterLayout === 'function' ? options.afterLayout(root) : false;
              return { changed, ms: performance.now() - started };
            }
            const changed = checkContainers && typeof options.afterLayout === 'function' ? options.afterLayout(root) : false;
            return { changed, ms: 0 };
          };
          const depthFromRoot = (node) => {
            let depth = 0;
            let cursor = node;
            while (cursor && cursor !== root) { depth += 1; cursor = cursor.parentElement || null; }
            return depth;
          };

          const textBatchActive = () => !!textBatchScheduler && globalThis.__typoraDisableTextBatch !== true;
          const runObserverPass = (checkContainers, allowInitialFull) => {
            const passStarted = trace ? performance.now() : 0;
            const batch = observer.takeInvalidations(root);
            const records = batch && batch.records ? batch.records : (Array.isArray(batch) ? batch : []);
            const overflow = batch && batch.overflow === true;
            const fullRemeasureNow = fullRemeasurePending;
            fullRemeasurePending = false;
            const viewportChanged = !obs.lastViewport
              || obs.lastViewport.width !== viewport.width
              || obs.lastViewport.height !== viewport.height;
            // C5：初始 Full 与 metricsRev/字体失效触发的同 tree_key/NodeId Full 重测共用此路（不发 Reset 帧）。
            if ((allowInitialFull && !obs.ready) || fullRemeasureNow) {
              const passBatch = textBatchActive() ? textBatchScheduler.createBatch() : null;
              const fullEntries = buildFullEntries(passBatch);
              const entriesBuilt = trace ? performance.now() : 0;
              const batchSummary = passBatch ? passBatch.finalize() : null;
              const built = trace ? performance.now() : 0;
              const response = kernel.layout({
                tree: state.tree,
                viewport: { width: viewport.width, height: viewport.height },
                nodes: fullEntries,
              }, kernelDetail);
              const laid = trace ? performance.now() : 0;
              if (!response || response.error) throw new Error((response && response.error) || (fullRemeasureNow ? 'observer full remeasure 无响应' : 'observer full 无响应'));
              applyBoxes(root, response);
              const applied = trace ? performance.now() : 0;
              replaceLiveEntries(fullEntries);
              obs.ready = true;
              obs.lastViewport = { width: viewport.width, height: viewport.height };
              state.sent = true;
              const container = runAfterLayout(checkContainers);
              pushTrace({
                prepMs: entriesBuilt - passStarted,
                textBatchMs: built - entriesBuilt,
                buildMs: built - passStarted,
                kernelMs: laid - built,
                applyMs: applied - laid,
                containerMs: container.ms,
                upserts: fullEntries.length,
                nodes: fullEntries.length,
                visitedNodes: fullEntries.length,
                recordsProcessed: records.length,
                reset: true,
                delta: false,
                ...(fullRemeasureNow ? { fullRemeasure: true } : {}),
                ...(batchSummary ? { textBatch: batchSummary } : {}),
              });
              return container.changed;
            }
            if (overflow) {
              const passBatch = textBatchActive() ? textBatchScheduler.createBatch() : null;
              const fullEntries = buildFullEntries(passBatch);
              const entriesBuilt = trace ? performance.now() : 0;
              const batchSummary = passBatch ? passBatch.finalize() : null;
              const built = trace ? performance.now() : 0;
              const response = kernel.layoutDelta({
                tree: state.tree,
                viewport: { width: viewport.width, height: viewport.height },
                reset: true,
                remove: [],
                upsert: fullEntries,
              }, kernelDetail);
              const laid = trace ? performance.now() : 0;
              if (!response || response.error) throw new Error((response && response.error) || 'observer overflow full 无响应');
              applyBoxes(root, response);
              const applied = trace ? performance.now() : 0;
              replaceLiveEntries(fullEntries);
              obs.lastViewport = { width: viewport.width, height: viewport.height };
              const container = runAfterLayout(checkContainers);
              pushTrace({
                prepMs: entriesBuilt - passStarted,
                textBatchMs: built - entriesBuilt,
                buildMs: built - passStarted,
                kernelMs: laid - built,
                applyMs: applied - laid,
                containerMs: container.ms,
                upserts: fullEntries.length,
                nodes: fullEntries.length,
                visitedNodes: fullEntries.length,
                recordsProcessed: records.length,
                reset: true,
                delta: true,
                ...(batchSummary ? { textBatch: batchSummary } : {}),
              });
              return container.changed;
            }
            if (!records.length && !viewportChanged) {
              const container = runAfterLayout(checkContainers);
              return container.changed;
            }

            const deepRoots = new Set();
            const shallowTargets = new Set();
            const structureParents = new Set();
            const detachedRoots = new Set();
            let rootMarked = viewportChanged;
            const addDeep = (node) => {
              if (!node || node.nodeType === 3) return;
              if (!observerIsAttached(node, root)) return;
              if (node === root) { rootMarked = true; return; }
              deepRoots.add(node);
            };
            const addShallow = (node) => {
              if (!node || node.nodeType === 3) return;
              if (!observerIsAttached(node, root)) return;
              shallowTargets.add(node);
            };
            const addAncestorsShallow = (node) => {
              let cursor = node ? node.parentElement : null;
              while (cursor) {
                addShallow(cursor);
                if (cursor === root) break;
                cursor = cursor.parentElement;
              }
            };
            const addStructureParent = (parent) => {
              if (!parent || parent.nodeType === 3) return;
              if (!observerIsAttached(parent, root)) return;
              structureParents.add(parent);
              addAncestorsShallow(parent);
            };

            for (const record of records) {
              if (!record) continue;
              if (record.kind === 'viewport') {
                rootMarked = true;
                continue;
              }
              if (record.kind === 'text') {
                let target = record.node;
                if (target && observerIsInsideSvg(target, root)) continue;
                if (target) {
                  const tag = String(target.tagName || target.tag || '').toLowerCase();
                  if (target.nodeType === 3 || tag === '#text') target = target.parentElement;
                }
                if (target) addShallow(target);
                continue;
              }
              if (record.kind === 'style') {
                const node = record.node;
                if (!node || node.nodeType === 3) continue;
                if (observerIsInsideSvg(node, root)) continue;
                if (!observerIsAttached(node, root)) {
                  // html/ancestor style or CSS-variable changes feed the whole layout root.
                  if (observerNodeIsInSubtree(root, node)) rootMarked = true;
                  continue;
                }
                if (record.scope === 'root') { rootMarked = true; continue; }
                if (node.pseudo) { addShallow(node); continue; }
                if (record.scope === 'parent' && node.parentElement) {
                  addDeep(node.parentElement);
                  addAncestorsShallow(node.parentElement);
                } else if (record.scope === 'subtree' || record.scope === 'parent') {
                  addDeep(node);
                  addAncestorsShallow(node.parentElement || node);
                } else {
                  addShallow(node);
                }
                continue;
              }
              if (record.kind === 'structure') {
                const child = record.child;
                const recParent = record.parent;
                if (child && observerIsInsideSvg(child, root)) continue;
                if (!child) {
                  if (recParent) addStructureParent(recParent);
                  continue;
                }
                const tag = String(child.tagName || child.tag || '').toLowerCase();
                const isText = child.nodeType === 3 || tag === '#text';
                if (isText) {
                  const currentParent = child.parentElement;
                  if (currentParent && observerIsAttached(currentParent, root)) addShallow(currentParent);
                  if (recParent && recParent !== currentParent && observerIsAttached(recParent, root)) addShallow(recParent);
                  continue;
                }
                const attached = observerIsAttached(child, root);
                const currentParent = child.parentElement || recParent;
                if (attached) {
                  if (currentParent && observerIsAttached(currentParent, root)) addStructureParent(currentParent);
                  if (recParent && recParent !== currentParent && observerIsAttached(recParent, root)) addStructureParent(recParent);
                } else {
                  if (recParent && observerIsAttached(recParent, root)) addStructureParent(recParent);
                  if (obs.live.has(keyOf(child))) detachedRoots.add(child);
                }
                continue;
              }
            }

            const hasAncestorInSet = (node, set) => {
              for (let cursor = node.parentElement; cursor; cursor = cursor.parentElement) {
                if (set.has(cursor)) return true;
                if (cursor === root) break;
              }
              return false;
            };
            const deepList = [];
            if (rootMarked) deepList.push(root);
            else {
              for (const node of deepRoots) {
                if (!observerIsAttached(node, root)) continue;
                if (hasAncestorInSet(node, deepRoots)) continue;
                deepList.push(node);
              }
            }
            const deepSet = new Set(deepList);
            const insideDeepRoot = (node) => {
              let cursor = node;
              while (cursor) {
                if (deepSet.has(cursor)) return true;
                if (cursor === root) break;
                cursor = cursor.parentElement || null;
              }
              return false;
            };

            const entries = [];
            const seenEntryKeys = new Set();
            const deepCovered = new Set();
            const passBatch = textBatchActive() ? textBatchScheduler.createBatch() : null;
            const addEntries = (list) => {
              for (const entry of list) {
                if (!entry || typeof entry.path !== 'string') continue;
                if (seenEntryKeys.has(entry.path)) continue;
                seenEntryKeys.add(entry.path);
                entries.push(entry);
              }
            };
            const addDeepEntries = (node) => {
              const built = buildDeep(node, passBatch);
              for (const entry of built) if (entry && entry.node) deepCovered.add(entry.node);
              addEntries(built);
            };

            const orderedParents = [...structureParents].sort((a, b) => depthFromRoot(a) - depthFromRoot(b));
            for (const parent of orderedParents) {
              if (!observerIsAttached(parent, root)) continue;
              if (insideDeepRoot(parent) || deepCovered.has(parent)) continue;
              const children = observerChildrenList(parent);
              for (const child of children) {
                if (!observerIsAttached(child, root)) continue;
                if (insideDeepRoot(child) || deepCovered.has(child)) continue;
                if (!obs.live.has(keyOf(child))) addDeepEntries(child);
              }
              addEntries([buildShallow(parent, passBatch)]);
              for (const child of children) {
                if (!observerIsAttached(child, root)) continue;
                if (insideDeepRoot(child) || deepCovered.has(child)) continue;
                addEntries([buildShallow(child, passBatch)]);
              }
            }
            for (const deepRoot of deepList) {
              if (!observerIsAttached(deepRoot, root)) continue;
              addDeepEntries(deepRoot);
            }
            for (const node of shallowTargets) {
              if (!observerIsAttached(node, root)) continue;
              if (insideDeepRoot(node) || deepCovered.has(node)) continue;
              addEntries([buildShallow(node, passBatch)]);
            }

            const detachedTop = [];
            for (const node of detachedRoots) {
              if (observerIsAttached(node, root)) continue;
              if (!obs.live.has(keyOf(node))) continue;
              let ancestorLiveDetached = false;
              for (let cursor = node.parentElement; cursor; cursor = cursor.parentElement) {
                if (detachedRoots.has(cursor) && obs.live.has(keyOf(cursor))) {
                  ancestorLiveDetached = true;
                  break;
                }
              }
              if (!ancestorLiveDetached) detachedTop.push(node);
            }
            const removeList = detachedTop.map((node) => keyOf(node));

            if (!entries.length && !removeList.length && !viewportChanged) {
              const container = runAfterLayout(checkContainers);
              return container.changed;
            }

            const entriesBuilt = trace ? performance.now() : 0;
            const batchSummary = passBatch ? passBatch.finalize() : null;
            const built = trace ? performance.now() : 0;
            const response = kernel.layoutDelta({
              tree: state.tree,
              viewport: { width: viewport.width, height: viewport.height },
              reset: false,
              remove: removeList,
              upsert: entries,
            }, kernelDetail);
            const laid = trace ? performance.now() : 0;
            if (!response || response.error) throw new Error((response && response.error) || 'observer delta 无响应');
            syncLiveEntries(entries);
            applyBoxes(root, response, { nodeByKey: obs.live });
            const applied = trace ? performance.now() : 0;
            for (const node of detachedTop) removeLiveSubtree(node);
            obs.lastViewport = { width: viewport.width, height: viewport.height };
            const container = runAfterLayout(checkContainers);
            pushTrace({
              prepMs: entriesBuilt - passStarted,
              textBatchMs: built - entriesBuilt,
              buildMs: built - passStarted,
              kernelMs: laid - built,
              applyMs: applied - laid,
              containerMs: container.ms,
              upserts: entries.length,
              nodes: entries.length,
              visitedNodes: entries.length,
              recordsProcessed: records.length,
              removed: removeList.length,
              reset: false,
              delta: true,
              ...(batchSummary ? { textBatch: batchSummary } : {}),
            });
            return container.changed;
          };

          let changed = runObserverPass(true, true);
          if (changed) changed = runObserverPass(true, false);
          if (changed) runObserverPass(false, false);
          return true;
        } catch (error) {
          const failing = sessionStateFor(root);
          resetObserverSessionState(failing);
          const recoverable = isRecoverableObserverError(error);
          if (recoverable && recoveryAttempts < maxObserverRecovery) {
            recoveryAttempts += 1;
            if (!recoveryCounted) {
              recoveryCounted = true;
              bumpKernelV2Probe('fallbackCount');
            }
            warnObserverRecoveryOnce(error);
            if (globalThis.__typoraLayoutTrace) {
              globalThis.__typoraLayoutTrace.push({
                buildMs: 0, kernelMs: 0, applyMs: 0, nodes: 0,
                deltaError: String(error && error.message || error),
                recoveryAttempt: recoveryAttempts,
                fallbackCount: 1,
              });
            }
            // Next attempt starts from a clean observer session: obs.ready=false +
            // obs.live cleared, so runObserverPass(true, true) rebuilds Full entries
            // from the DOM snapshot and kernel.layout reconciles JS liveNodes.
            continue;
          }
          if (recoverable) {
            if (!recoveryCounted) {
              recoveryCounted = true;
              bumpKernelV2Probe('fallbackCount');
            }
            warnObserverRecoveryOnce(error);
            try { if (failing.observer) failing.observer.failed = true; } catch { /* ignore */ }
          }
          if (globalThis.__typoraLayoutTrace) {
            globalThis.__typoraLayoutTrace.push({ buildMs: 0, kernelMs: 0, applyMs: 0, nodes: 0, deltaError: String(error && error.message || error) });
          }
          break;
        }
        }
      }

      if (typeof kernel.layoutDelta === 'function') {
        const state = sessionStateFor(root);
        if (!observerEligible && state.observer && state.observer.ready) {
          // Switching back to legacy/localRoot must not splice normal-path entries
          // on top of the stable-key v2 session; restart with a Full reset.
          state.observer.ready = false;
          state.observer.live.clear();
          state.sent = false;
          state.cache.clear();
          state.localKey = null;
        }
        // 局部根的合成几何/尺寸变了必须让内核 session 重新收到根节点；否则旧合成样式会被沿用。
        if (localRoot) {
          const localKey = [localRoot.x, localRoot.y, localRoot.width, localRoot.height == null ? 'auto' : localRoot.height].join('|');
          if (state.localKey !== localKey) {
            state.localKey = localKey;
            state.sent = false;
            state.cache.clear();
          }
        } else if (state.localKey != null) {
          state.localKey = null;
          state.sent = false;
          state.cache.clear();
        }
        const trace = globalThis.__typoraLayoutTrace;
        let buildMs = 0, kernelMs = 0, applyMs = 0, containerMs = 0, upserts = 0;
        let removedTotal = 0;
        const firstReset = !state.sent;
        const kernelDetail = trace ? makeKernelDetail() : null;
        try {
          const runPass = (checkContainers) => {
            const started = trace ? performance.now() : 0;
            const delta = {
              cache: state.cache,
              upserts: [],
              visited: new Set(),
              oldKeys: new Set(state.cache.keys())
            };
            const req = buildRequest(root, viewport, { ...requestOptions, delta });
            const removals = state.sent ? [...delta.oldKeys].filter((p) => !delta.visited.has(p)) : [];
            removedTotal += removals.length;
            const built = trace ? performance.now() : 0;
            const response = kernel.layoutDelta({
              tree: state.tree,
              viewport: req.viewport,
              reset: !state.sent,
              remove: removals,
              upsert: delta.upserts
            }, kernelDetail);
            const laid = trace ? performance.now() : 0;
            if (!response || response.error) throw new Error((response && response.error) || 'delta 无响应');
            if (kernelDetail) {
              kernelDetail.responseNodes += Array.isArray(response.nodes) ? response.nodes.length : (Array.isArray(response.changed) ? response.changed.length : 0);
            }
            applyBoxes(root, response);
            const applied = trace ? performance.now() : 0;
            for (const p of removals) state.cache.delete(p);
            state.sent = true;
            const containerStart = trace && checkContainers ? performance.now() : 0;
            const changed = checkContainers && typeof options.afterLayout === 'function' && options.afterLayout(root);
            if (trace) {
              buildMs += built - started;
              kernelMs += laid - built;
              applyMs += applied - laid;
              containerMs += containerStart ? performance.now() - containerStart : 0;
              upserts += delta.upserts.length;
            }
            return { changed, visitedCount: delta.visited.size };
          };
          let pass = runPass(true);
          if (pass.changed) pass = runPass(true);
          if (pass.changed) pass = runPass(false);
          if (trace) {
            trace.push({
              buildMs: +buildMs.toFixed(2),
              kernelMs: +kernelMs.toFixed(2),
              applyMs: +applyMs.toFixed(2),
              containerMs: +containerMs.toFixed(2),
              upserts,
              nodes: pass.visitedCount,
              visitedNodes: pass.visitedCount,
              scopeNodes: state.cache.size,
              removed: removedTotal,
              reset: firstReset,
              delta: true,
              ...(localRoot ? { local: true } : {}),
              ...(kernelDetail ? {
                jsonEncodeMs: +kernelDetail.jsonEncodeMs.toFixed(2),
                wasmCallMs: +kernelDetail.wasmCallMs.toFixed(2),
                jsonParseMs: +kernelDetail.jsonParseMs.toFixed(2),
                responseBytes: kernelDetail.responseBytes,
                responseNodes: kernelDetail.responseNodes,
                kernelCalls: kernelDetail.kernelCalls,
                ...(kernelDetail.templateEntries != null ? {
                  templateHits: kernelDetail.templateHits,
                  templateMisses: kernelDetail.templateMisses,
                  templateEntries: kernelDetail.templateEntries,
                  templateBytes: kernelDetail.templateBytes,
                } : {})
              } : {})
            });
          }
          return true;
        } catch (error) {
          state.sent = false;
          state.cache.clear();
          try {
            kernel.layoutDelta({ tree: state.tree, viewport: { width: viewport.width, height: viewport.height }, reset: true, remove: [], upsert: [] });
          } catch { /* 全量路会重新排一遍 */ }
          if (globalThis.__typoraLayoutTrace) {
            globalThis.__typoraLayoutTrace.push({ buildMs: 0, kernelMs: 0, applyMs: 0, nodes: 0, deltaError: String(error && error.message || error) });
          }
          // 落到下方无状态全量路自愈。
        }
      }
      const started = performance.now();
      const kernelDetail = globalThis.__typoraLayoutTrace ? makeKernelDetail() : null;
      let request = buildRequest(root, viewport, requestOptions);
      const built = performance.now();
      let response = kernel.layout(request, kernelDetail);
      let laid = performance.now();
      if (response && response.error) throw new Error('[typora] 内核报错: ' + response.error);
      if (kernelDetail) kernelDetail.responseNodes += Array.isArray(response.nodes) ? response.nodes.length : 0;
      applyBoxes(root, response);
      // 容器查询两趟收敛：登记容器尺寸后若有变化（回调已失效计算样式），重建请求再排一趟。
      // 容器自身尺寸通常不依赖内层样式，两趟足够；上限 3 趟防振荡。
      if (typeof options.afterLayout === 'function') {
        for (let pass = 0; pass < 2; pass++) {
          if (!options.afterLayout(root)) break;
          request = buildRequest(root, viewport, requestOptions);
          response = kernel.layout(request, kernelDetail);
          laid = performance.now();
          if (response && response.error) throw new Error('[typora] 内核报错: ' + response.error);
          if (kernelDetail) kernelDetail.responseNodes += Array.isArray(response.nodes) ? response.nodes.length : 0;
          applyBoxes(root, response);
        }
      }
      if (globalThis.__typoraLayoutTrace) {
        globalThis.__typoraLayoutTrace.push({
          buildMs: +(built - started).toFixed(2),
          kernelMs: +(laid - built).toFixed(2),
          applyMs: +(performance.now() - laid).toFixed(2),
          nodes: request.nodes.length,
          visitedNodes: request.nodes.length,
          scopeNodes: request.nodes.length,
          upserts: request.nodes.length,
          removed: 0,
          reset: true,
          delta: false,
          ...(localRoot ? { local: true } : {}),
          ...(kernelDetail ? {
            jsonEncodeMs: +kernelDetail.jsonEncodeMs.toFixed(2),
            wasmCallMs: +kernelDetail.wasmCallMs.toFixed(2),
            jsonParseMs: +kernelDetail.jsonParseMs.toFixed(2),
            responseBytes: kernelDetail.responseBytes,
            responseNodes: kernelDetail.responseNodes,
            kernelCalls: kernelDetail.kernelCalls,
            ...(kernelDetail.templateEntries != null ? {
              templateHits: kernelDetail.templateHits,
              templateMisses: kernelDetail.templateMisses,
              templateEntries: kernelDetail.templateEntries,
              templateBytes: kernelDetail.templateBytes,
            } : {})
          } : {})
        });
      }
      return true;
    },
    dispose() {
      if (root) SESSION_STATES.delete(root);
      root = null;
    }
  };
}

export default createRustBackend;
