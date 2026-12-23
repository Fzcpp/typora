/**
 * Minimal DOM-like node tree.
 *
 * It implements exactly the subset the existing games use (classList, style,
 * textContent, querySelector, appendChild, addEventListener, ...), so the DOM
 * shim stays thin and strict. Nodes carry dirty flags consumed by the painter.
 *
 * The tree also owns computed styles: resolveComputedStyle() walks the cascade
 * (rules -> baseStyle -> inline) and inherits font/colour properties, so
 * getComputedStyle() has a single source of truth.
 */

import { specificityOf, compareCascade } from '../css/selector.js';
import { mediaMatches } from '../css/media.js';
import { resolveCurrentColor, parseBorderShorthand, parseBox, coerceLength, coerceNumber, splitTopLevel, resolveColorMix, parseBackground, parseShadowLayers, parseShadow, evaluateMath, isMathExpression } from '../css/values.js';
import { DEFAULT_FONT_FAMILY, parseFontShorthand } from './text.js';
import { transformMatrix, transformOrigin } from '../css/transform.js';
import { flushLayout } from './layout-host.js';
import {
  createAnimation, activeAnimationsOf, cancelAnimationsFor,
  compiledKeyframesToFrames, getActiveKeyframes, splitCssList,
  setAnimationLayoutPropertyCheck
} from './animation.js';

const IDENTITY_MATRIX = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

// 本帧绘制源集合：markDirtySource 登记，boot 在 layout 之后取走供 scene 增量重收，
// 避免每次脏帧都遍历整棵树找 _paintSource（S1 的轻量版本）。
const PAINT_SOURCES = new Set();
// 输入层的轻量变更纪元：任何会改变 DOM/样式的写入都递增，pointerup→click 期间
// 未变且没有待排 layout 时，hover 目标可复用 pointerup 的命中结果。
let MUTATION_EPOCH = 0;
export function mutationEpoch() { return MUTATION_EPOCH; }
// 无绘制源的纯聚合脏（例如 removeChild）需要单独登记，帧末清脏时才能顺着
// 祖先链把聚合标记清掉；普通 markDirty 会通过源节点覆盖祖先。
const DIRTY_AGGREGATE_ROOTS = new Set();

// ---------------------------------------------------------------------------
// B18 Step2b L2a: TreeMutationObserver - compat-level synchronous invalidation
// recorder. Write entries append one InvalidationRecord (Text/Style/Structure/
// Viewport) while updating the retained tree; this is not a full MutationObserver
// rewrite and does not replace markDirty / layoutPlan. The v2 backend drains a
// frame batch via takeInvalidations() and maps it onto the frozen LK2 delta op
// stream; v1 never reads the buffer. The record buffer is bounded: overflow is
// surfaced to the backend so it can self-heal with a Full frame, never dropped
// silently.
const TREE_MUTATION_RECORDS = [];
const TREE_MUTATION_LIMIT = 4096;
const TREE_MUTATION_KIND_CODE = { text: 1, style: 2, structure: 3, viewport: 4 };
let TREE_MUTATION_SEQ = 0;
let TREE_MUTATION_FRAME = 0;
let TREE_MUTATION_OVERFLOW = false;
let TREE_MUTATION_METRICS_REV = 0;
let TREE_MUTATION_VIEWPORT_GEN = 0;
let TREE_MUTATION_SUSPEND = 0;
const TREE_MUTATION_F32 = new Float32Array(1);
const TREE_MUTATION_U32 = new Uint32Array(TREE_MUTATION_F32.buffer);
function treeMutationBitsOfF32(value) {
  const n = Number(value);
  TREE_MUTATION_F32[0] = Number.isFinite(n) ? n : 0;
  return TREE_MUTATION_U32[0];
}
function treeMutationDisabled() {
  return globalThis.__typoraDisableTreeMutationObserver === true;
}
function observerOverflowFixDisabled() {
  return globalThis.__typoraDisableObserverOverflowFix === true;
}
function treeMutationRefConnectedToDocument(ref) {
  let top = ref || null;
  let guard = 0;
  while (top && top.parentElement && guard++ < 100000) top = top.parentElement;
  return !!(top && top._ownerDocument);
}
function treeMutationRecordDetached(record) {
  for (const ref of [record.node, record.parent, record.child]) {
    if (ref && treeMutationRefConnectedToDocument(ref)) return false;
  }
  return true;
}
function topTreeRootOf(node) {
  let top = node || null;
  let guard = 0;
  while (top && top.parentElement && guard++ < 100000) top = top.parentElement;
  return top;
}
function recordInternalField(record, name, value) {
  Object.defineProperty(record, name, { value, enumerable: false, configurable: true, writable: true });
}
function pushTreeMutation(kind, node, details = {}) {
  if (treeMutationDisabled()) return null;
  if (TREE_MUTATION_SUSPEND > 0) return null;
  const kindCode = TREE_MUTATION_KIND_CODE[kind];
  if (!kindCode) return null;
  if (TREE_MUTATION_OVERFLOW || TREE_MUTATION_RECORDS.length >= TREE_MUTATION_LIMIT) {
    TREE_MUTATION_OVERFLOW = true;
    return null;
  }
  const primary = details.node || details.parent || details.child || node || null;
  const idTarget = primary && Number.isInteger(primary._nodeId)
    ? primary
    : (primary && primary.nodeType === 3 && primary.parentElement ? primary.parentElement : null);
  const record = {
    seq: ++TREE_MUTATION_SEQ,
    kind,
    kindName: kind.charAt(0).toUpperCase() + kind.slice(1),
    kindCode,
    nodeId: idTarget && Number.isInteger(idTarget._nodeId) ? idTarget._nodeId : null,
  };
  if (details.nodeId != null) record.nodeId = details.nodeId;
  if (details.op != null) record.op = details.op;
  if (details.orderIndex != null) record.orderIndex = details.orderIndex;
  if (details.parentId !== undefined) record.parentId = details.parentId;
  if (details.childId !== undefined) record.childId = details.childId;
  if (details.parent && Number.isInteger(details.parent._nodeId)) record.parentId = details.parent._nodeId;
  if (details.child && Number.isInteger(details.child._nodeId)) record.childId = details.child._nodeId;
  if (details.scope != null) record.scope = details.scope;
  if (details.property != null && details.property !== '') record.property = String(details.property);
  if (details.width != null) record.width = details.width;
  if (details.height != null) record.height = details.height;
  if (details.dpr != null) record.dpr = details.dpr;
  if (details.widthBits != null) record.widthBits = details.widthBits;
  if (details.heightBits != null) record.heightBits = details.heightBits;
  if (details.dprBits != null) record.dprBits = details.dprBits;
  if (details.viewportGen != null) record.viewportGen = details.viewportGen;
  const anchor = details.node || details.parent || details.child || node || null;
  recordInternalField(record, 'node', details.node || node || null);
  recordInternalField(record, 'parent', details.parent || null);
  recordInternalField(record, 'child', details.child || null);
  recordInternalField(record, 'topAtRecord', topTreeRootOf(anchor));
  TREE_MUTATION_RECORDS.push(record);
  return record;
}
function nodeUnderRoot(node, root) {
  let cursor = node || null;
  let guard = 0;
  while (cursor && guard++ < 100000) {
    if (cursor === root) return true;
    cursor = cursor.parentElement || null;
  }
  return false;
}
function recordBelongsToRoot(record, root) {
  if (!root) return true;
  if (record.kind === 'viewport') return true;
  for (const ref of [record.node, record.parent, record.child]) {
    if (ref && nodeUnderRoot(ref, root)) return true;
  }
  const top = record.topAtRecord;
  if (top && (top === root || nodeUnderRoot(root, top))) return true;
  return false;
}
function recordStyleScopeForProperty(key) {
  const name = String(key || '');
  if (!name) return 'self';
  if (name.startsWith('--')) return 'subtree';
  if (INHERITED_PROPS.has(name)) return 'subtree';
  return 'self';
}
function stylePropertyNeedsKernelLayout(key) {
  const name = String(key || '');
  if (!name) return true;
  if (name.startsWith('--')) return true;
  if (ACTIVE_LAYOUT_PROPS.has(name)) return true;
  return name === 'font' || name === 'transform' || name === 'content' || name === 'visibility';
}
// Runtime CSS custom properties (--p etc.) are conservatively recorded as
// subtree kernel invalidations only when some consumer property can affect
// layout. Paint-only consumers (transform function lists, color, opacity,
// background...) must stay on the paint track: per-frame animation writes to
// --p otherwise rebuild observer entries + TextBatch requests every clean frame
// even though the kernel emits zero ops.
const CSS_VAR_REF_RE = /var\(\s*(--[A-Za-z0-9_-]+)/g;
const TRANSFORM_FUNCTION_RE = /^(?:matrix|matrix3d|translate|translate3d|translateX|translateY|translateZ|scale|scale3d|scaleX|scaleY|scaleZ|rotate|rotate3d|rotateX|rotateY|rotateZ|skew|skewX|skewY|perspective)\(/i;
const KERNEL_LAYOUT_VARS = new Set();
const CSS_VAR_REF_EDGES = new Map();
function cssVarRefsOf(value) {
  if (typeof value !== 'string' || !value.includes('var(')) return [];
  const refs = [];
  CSS_VAR_REF_RE.lastIndex = 0;
  let match;
  while ((match = CSS_VAR_REF_RE.exec(value))) {
    if (!refs.includes(match[1])) refs.push(match[1]);
  }
  return refs;
}
function addCssVarRefEdges(name, value) {
  const refs = cssVarRefsOf(value);
  if (!refs.length) return;
  const key = String(name);
  const existing = CSS_VAR_REF_EDGES.get(key) || [];
  for (const ref of refs) if (!existing.includes(ref)) existing.push(ref);
  CSS_VAR_REF_EDGES.set(key, existing);
}
function cssVarConsumerAffectsKernelLayout(property, value) {
  const key = stylePropKey(String(property));
  if (key === 'transform') {
    // A transform function list is never the keyword 'none', so a var inside
    // scaleX(...) cannot flip transformContainingBlock and only affects paint.
    return !TRANSFORM_FUNCTION_RE.test(String(value == null ? '' : value).trim());
  }
  if (RUNTIME_SHORTHAND_KEYS.has(key)) return true;
  return stylePropertyNeedsKernelLayout(key);
}
function markKernelLayoutVar(name, target = KERNEL_LAYOUT_VARS) {
  const queue = [String(name)];
  while (queue.length) {
    const current = queue.pop();
    if (!current || target.has(current)) continue;
    target.add(current);
    const refs = CSS_VAR_REF_EDGES.get(current);
    if (refs) for (const ref of refs) if (!target.has(ref)) queue.push(ref);
  }
}
function refreshLayoutVarDependencies() {
  const next = new Set();
  const scanStyle = (style) => {
    if (!style || typeof style !== 'object') return;
    for (const key of Object.keys(style)) {
      const value = style[key];
      if (String(key).startsWith('--')) {
        addCssVarRefEdges(key, value);
        continue;
      }
      if (typeof value !== 'string' || !value.includes('var(')) continue;
      if (!cssVarConsumerAffectsKernelLayout(key, value)) continue;
      for (const ref of cssVarRefsOf(value)) markKernelLayoutVar(ref, next);
    }
  };
  for (const rule of ACTIVE_RULES) {
    if (!rule) continue;
    scanStyle(rule.style);
    scanStyle(rule.vars);
  }
  for (const rule of ACTIVE_PSEUDO_RULES) {
    if (!rule) continue;
    scanStyle(rule.style);
    scanStyle(rule.vars);
    if (rule.content != null) {
      const text = typeof rule.content === 'string'
        ? rule.content
        : (rule.content && typeof rule.content.value === 'string' ? rule.content.value : '');
      for (const ref of cssVarRefsOf(text)) markKernelLayoutVar(ref, next);
    }
  }
  scanStyle(ACTIVE_VAR_DEFAULTS);
  KERNEL_LAYOUT_VARS.clear();
  for (const name of next) KERNEL_LAYOUT_VARS.add(name);
}
function noteInlineCssVarUsage(property, value) {
  if (typeof value !== 'string' || !value.includes('var(')) return;
  const key = stylePropKey(String(property));
  if (key.startsWith('--')) {
    addCssVarRefEdges(key, value);
    if (KERNEL_LAYOUT_VARS.has(key)) {
      for (const ref of cssVarRefsOf(value)) markKernelLayoutVar(ref);
    }
    return;
  }
  if (!cssVarConsumerAffectsKernelLayout(key, value)) return;
  for (const ref of cssVarRefsOf(value)) markKernelLayoutVar(ref);
}
function recordStyleMutation(node, property, scope = null) {
  if (!node || treeMutationDisabled()) return null;
  const key = property == null ? '' : String(property);
  // Pure paint inline properties (color/background/opacity/...) compile to the
  // same kernel style; keep them on the paint track without a kernel record.
  if (scope == null && key) {
    if (key.startsWith('--')) {
      if (!KERNEL_LAYOUT_VARS.has(key)) return null;
    } else if (!stylePropertyNeedsKernelLayout(key)) {
      return null;
    }
  }
  const resolvedScope = scope || recordStyleScopeForProperty(key);
  const record = pushTreeMutation('style', node, { scope: resolvedScope, property: key });
  if (record) node._pendingAutoStyleSkip = true;
  return record;
}
function recordTextMutation(node) {
  notePseudoTextMutation(node);
  if (!node || treeMutationDisabled()) return null;
  const record = pushTreeMutation('text', node, { scope: 'self' });
  if (record) node._pendingAutoStyleSkip = true;
  return record;
}
function recordStructureMutation(parent, child, op, orderIndex = null) {
  notePseudoStructureMutation(parent, child, op);
  if (!parent || treeMutationDisabled()) return null;
  const record = pushTreeMutation('structure', parent, { parent, child, op, orderIndex });
  if (record && child && op !== 'remove') child._pendingAutoStyleSkip = true;
  return record;
}
export function bumpMetricsRev(rev) {
  const number = Number(rev);
  if (!Number.isFinite(number) || number < 0) return TREE_MUTATION_METRICS_REV;
  TREE_MUTATION_METRICS_REV = Math.trunc(number) >>> 0;
  return TREE_MUTATION_METRICS_REV;
}
export function peekMetricsRev() {
  return TREE_MUTATION_METRICS_REV;
}
export function getMetricsRev() {
  return TREE_MUTATION_METRICS_REV;
}
export function recordViewportInvalidation(width, height, dpr = 1) {
  invalidatePseudoSyncAll();
  if (treeMutationDisabled()) return null;
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  const rawDpr = Number(dpr);
  const normalizedDpr = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1;
  TREE_MUTATION_VIEWPORT_GEN += 1;
  return pushTreeMutation('viewport', null, {
    width: w,
    height: h,
    dpr: normalizedDpr,
    widthBits: treeMutationBitsOfF32(w),
    heightBits: treeMutationBitsOfF32(h),
    dprBits: treeMutationBitsOfF32(normalizedDpr),
    viewportGen: TREE_MUTATION_VIEWPORT_GEN,
  });
}
export function takeInvalidations(root = null) {
  const taken = [];
  const remaining = [];
  for (const record of TREE_MUTATION_RECORDS) {
    if (!root || recordBelongsToRoot(record, root)) {
      taken.push(record);
      continue;
    }
    // Detached fragments mutated before attachment have no root yet; the
    // upcoming Structure insert rebuilds their full state, so stale records
    // can be dropped instead of leaking into another tree batch.
    if (record.topAtRecord == null) continue;
    // 观察器溢出修复：已脱离文档的子树/离屏节点（以及被整批重渲染丢弃的临时
    // 节点）不会再由当前根消费，继续留在缓冲会跨帧累积直至 4096 溢出。
    // 关闭回退开关时保持旧行为（仅丢弃 topAtRecord == null）。
    if (!observerOverflowFixDisabled() && treeMutationRecordDetached(record)) continue;
    remaining.push(record);
  }
  TREE_MUTATION_RECORDS.length = 0;
  for (const record of remaining) TREE_MUTATION_RECORDS.push(record);
  for (const record of taken) {
    for (const ref of [record.node, record.child, record.parent]) {
      if (ref) ref._pendingAutoStyleSkip = false;
    }
  }
  const overflow = TREE_MUTATION_OVERFLOW;
  if (root || !remaining.length) TREE_MUTATION_OVERFLOW = false;
  const batch = taken;
  Object.defineProperties(batch, {
    records: { value: batch, enumerable: false, configurable: true },
    overflow: { value: overflow, enumerable: false, configurable: true },
    frameId: { value: ++TREE_MUTATION_FRAME, enumerable: false, configurable: true },
    metricsRev: { value: TREE_MUTATION_METRICS_REV, enumerable: false, configurable: true },
    viewportGen: { value: TREE_MUTATION_VIEWPORT_GEN, enumerable: false, configurable: true },
    pending: { value: remaining.length, enumerable: false, configurable: true },
  });
  return batch;
}
export function peekInvalidations(root = null) {
  const out = [];
  for (const record of TREE_MUTATION_RECORDS) {
    if (!root || recordBelongsToRoot(record, root)) out.push(record);
  }
  return out;
}
export function pendingInvalidationCount(root = null) {
  let count = 0;
  for (const record of TREE_MUTATION_RECORDS) {
    if (!root || recordBelongsToRoot(record, root)) count += 1;
  }
  return count;
}
export function nodeIdOf(node) {
  return node && Number.isInteger(node._nodeId) ? node._nodeId : 0;
}
export const TreeMutationObserver = {
  takeInvalidations,
  peekInvalidations,
  pendingCount: pendingInvalidationCount,
  pendingInvalidationCount,
  nodeIdOf,
  recordViewport: recordViewportInvalidation,
  bumpMetricsRev,
  peekMetricsRev,
  getMetricsRev,
  get metricsRev() { return TREE_MUTATION_METRICS_REV; },
  get pending() { return TREE_MUTATION_RECORDS.length; },
  get overflow() { return TREE_MUTATION_OVERFLOW; },
  reset() {
    TREE_MUTATION_RECORDS.length = 0;
    TREE_MUTATION_OVERFLOW = false;
  },
};

// 简单选择器（tag / #id / .class 及后代/子组合器）的结果缓存：这类匹配只依赖
// 元素结构、id 与 class；这些变化通过版本号整体失效。没有属性/伪类，所以文本与
// 样式更新不需要失效，HUD 每帧按 id 查询可以稳定命中。
let QUERY_CACHE_VERSION = 0;
const QUERY_CACHE = new WeakMap();
const SIMPLE_SELECTOR_CACHE = new Map();
const SIMPLE_COMPOUND_RE = /^(?:[a-zA-Z*][A-Za-z0-9_-]*)?(?:[#.][A-Za-z_][A-Za-z0-9_-]*)*$/;
function invalidateSelectorCache() { QUERY_CACHE_VERSION += 1; }
function computeSimpleSelector(text) {
  if (!text) return false;
  // 排除属性、伪类、逗号、兄弟组合器与转义：只允许简单标识符/后代/子组合器。
  if (/[^A-Za-z0-9_#.\->\s]/.test(text)) return false;
  const tokens = text.replace(/\s*>\s*/g, ' > ').trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '>') {
      if (i === 0 || i === tokens.length - 1 || tokens[i - 1] === '>') return false;
      continue;
    }
    if (!SIMPLE_COMPOUND_RE.test(token)) return false;
  }
  return true;
}
function isSimpleCachedSelector(selector) {
  if (globalThis.__typoraDisableSimpleSelectorCache === true) return false;
  const text = String(selector).trim();
  let cached = SIMPLE_SELECTOR_CACHE.get(text);
  if (cached === undefined) {
    cached = computeSimpleSelector(text);
    if (SIMPLE_SELECTOR_CACHE.size >= 1024) SIMPLE_SELECTOR_CACHE.clear();
    SIMPLE_SELECTOR_CACHE.set(text, cached);
  }
  return cached;
}
function scanSimpleSelector(scope, text, firstOnly) {
  const probe = globalThis.__typoraQueryProbe;
  let entry = QUERY_CACHE.get(scope);
  if (!entry || entry.version !== QUERY_CACHE_VERSION) {
    entry = { version: QUERY_CACHE_VERSION, selectors: new Map() };
    QUERY_CACHE.set(scope, entry);
  }
  const cached = entry.selectors.get(text);
  if (cached) {
    if (probe) probe.cacheHits = (probe.cacheHits || 0) + 1;
    return firstOnly ? (cached[0] || null) : cached.slice();
  }
  if (probe) {
    probe.cacheMisses = (probe.cacheMisses || 0) + 1;
    probe.scanCalls = (probe.scanCalls || 0) + 1;
  }
  const found = [];
  const visit = (node) => {
    for (const child of node._children) {
      if (probe) probe.scanNodes = (probe.scanNodes || 0) + 1;
      if (matches(child, text)) found.push(child);
      visit(child);
    }
  };
  visit(scope);
  if (entry.selectors.size >= 512) entry.selectors.clear();
  entry.selectors.set(text, found);
  return firstOnly ? (found[0] || null) : found.slice();
}

export function takePaintSources() {
  if (!PAINT_SOURCES.size) return [];
  const list = Array.from(PAINT_SOURCES);
  PAINT_SOURCES.clear();
  return list;
}
export function peekPaintSources() {
  return PAINT_SOURCES.size ? Array.from(PAINT_SOURCES) : [];
}
export function clearDirtyNodes(sources, root) {
  if (!root) return false;
  if ((!sources || !sources.length) && !DIRTY_AGGREGATE_ROOTS.size) return false;
  const seen = new Set();
  const clearPath = (node) => {
    for (let cursor = node; cursor; cursor = cursor.parentElement) {
      if (seen.has(cursor)) break;
      seen.add(cursor);
      if (cursor.dirty) { cursor.dirty.layout = false; cursor.dirty.paint = false; }
      cursor._paintSource = false;
      cursor._styleSource = false;
      cursor._paintTextSource = false;
      cursor._styleAffectedSource = false;
      if (cursor === root) break;
    }
  };
  for (const node of sources || []) clearPath(node);
  for (const node of DIRTY_AGGREGATE_ROOTS) clearPath(node);
  DIRTY_AGGREGATE_ROOTS.clear();
  clearPath(root);
  return true;
}

/** left ∘ right: apply `right` first, then `left`. */
function multiplyMatrix(left, right) {
  return {
    a: left.a * right.a + left.c * right.b,
    b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d,
    d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e,
    f: left.b * right.e + left.d * right.f + left.f
  };
}

/**
 * Move a transform into the absolute layout frame: translate(anchor) ·
 * matrix · translate(-anchor). `matrix` is expressed in the element's local
 * box; the anchor is the transform-origin in absolute layout coordinates.
 */
function anchorMatrix(matrix, x, y, originX, originY) {
  const ax = x + originX;
  const ay = y + originY;
  return {
    a: matrix.a, b: matrix.b, c: matrix.c, d: matrix.d,
    e: matrix.e + ax - (matrix.a * ax + matrix.c * ay),
    f: matrix.f + ay - (matrix.b * ax + matrix.d * ay)
  };
}

/**
 * Visual bounding box for hit testing and getBoundingClientRect: the layout
 * box passed through every transform from the root down to this node.
 *
 * Layout coordinates are already absolute and pre-transform. A parent's
 * transform applies to the whole subtree, so matrices compose root -> leaf
 * (child first, then ancestors) and each node's transform-origin moves with
 * the ancestor matrix. Applying transforms to the point while leaving the
 * origin untransformed works for pure translations but puts a scaled/rotated
 * child at the wrong place under a translated parent.
 *
 * layoutStyleOf() includes the animation overlay, so the rect follows the
 * current animated frame.
 */
export function visualRectOf(node) {
  if (!node) return null;
  // Hit testing calls this from pointer handlers, where forcing a layout pass
  // would be re-entrant; callers use the layout already produced for the frame.
  const { x, y, w, h } = node.layout || {};
  const px0 = x || 0;
  const py0 = y || 0;
  const pw = w || 0;
  const ph = h || 0;
  const chain = [];
  for (let current = node; current; current = current.parentElement) chain.unshift(current);
  const top = chain[0] || node;
  const rootFontSize = rootFontSizeOf(node);
  const mediaViewport = mediaViewportOf();
  const viewportWidth = mediaViewport.width || Number(top.layout && top.layout.w) || 0;
  const viewportHeight = mediaViewport.height || Number(top.layout && top.layout.h) || 0;
  let matrix = IDENTITY_MATRIX;
  for (const current of chain) {
    const layout = current.layout || {};
    const style = layoutStyleOf(current);
    const local = transformMatrix(style, layout.w, layout.h, {
      fontSize: resolvedFontPxOf(current),
      rootFontSize,
      viewportWidth,
      viewportHeight
    });
    if (local) {
      const origin = transformOrigin(style, layout.w, layout.h);
      matrix = multiplyMatrix(
        matrix,
        anchorMatrix(local, layout.x || 0, layout.y || 0, origin.x, origin.y)
      );
    }
    if (current !== node && isScrollContainer(style)) {
      const scrollLeft = Number(current.data && current.data.scrollLeft) || 0;
      const scrollTop = Number(current.data && current.data.scrollTop) || 0;
      if (scrollLeft || scrollTop) {
        matrix = multiplyMatrix(matrix, { a: 1, b: 0, c: 0, d: 1, e: -scrollLeft, f: -scrollTop });
      }
    }
    const sticky = stickyTranslationOf(current);
    if (sticky.x || sticky.y) {
      matrix = multiplyMatrix(matrix, { a: 1, b: 0, c: 0, d: 1, e: sticky.x, f: sticky.y });
    }
  }
  if (matrix === IDENTITY_MATRIX) {
    return {
      x: px0, y: py0, left: px0, top: py0,
      width: pw, height: ph, right: px0 + pw, bottom: py0 + ph
    };
  }
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [cx, cy] of [[0, 0], [pw, 0], [pw, ph], [0, ph]]) {
    const tx = px0 + cx;
    const ty = py0 + cy;
    const wx = matrix.a * tx + matrix.c * ty + matrix.e;
    const wy = matrix.b * tx + matrix.d * ty + matrix.f;
    x0 = Math.min(x0, wx);
    y0 = Math.min(y0, wy);
    x1 = Math.max(x1, wx);
    y1 = Math.max(y1, wy);
  }
  return { x: x0, y: y0, left: x0, top: y0, width: x1 - x0, height: y1 - y0, right: x1, bottom: y1 };
}

const kebabToCamel = (key) => String(key).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
// 自定义属性名（--x）大小写敏感、不可驼峰化：原样保留。否则 setProperty('--blade')
// 会被写成 '-Blade'，varsFor 的 startsWith('--') 永远找不到它（flippy 刀刃图标实测不显色）。
const stylePropKey = (prop) => { const s = String(prop); return s.startsWith('--') ? s : kebabToCamel(s); };
const camelToKebab = (key) => String(key).replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());

const LEGACY_LAYOUT_PROPS = new Set([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'padding', 'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom',
  'margin', 'marginLeft', 'marginRight', 'marginTop', 'marginBottom',
  'display', 'position', 'left', 'top', 'right', 'bottom',
  'flex', 'flexGrow', 'flexShrink', 'flexDirection', 'alignItems',
  'justifyContent', 'gap', 'hidden', 'overflow', 'zIndex'
]);
// 与 Rust 布局内核实际读取的样式键对齐，并补上决定文字度量/换行的字体属性。
// 这些键变化必须标 layout，否则运行时改字体、行高、网格轨道或 flex-wrap 会沿用旧盒。
const LAYOUT_PROPS = new Set([
  ...LEGACY_LAYOUT_PROPS,
  // 文字度量 / 换行 / 对齐
  'fontSize', 'fontFamily', 'fontWeight', 'fontStyle', 'fontStretch',
  'lineHeight', 'letterSpacing', 'wordSpacing',
  'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning',
  'textTransform', 'textIndent', 'textAlign', 'verticalAlign',
  'whiteSpace', 'direction', 'wordBreak', 'overflowWrap', 'textOverflow',
  'webkitLineClamp', 'WebkitLineClamp',
  // flex / grid 对齐与轨道
  'flexBasis', 'flexWrap', 'order', 'alignSelf', 'alignContent',
  'justifyItems', 'justifySelf',
  'gridTemplateColumns', 'gridTemplateRows', 'gridTemplateAreas',
  'gridAutoColumns', 'gridAutoRows', 'gridAutoFlow',
  'gridColumnStart', 'gridColumnEnd', 'gridRowStart', 'gridRowEnd', 'gridArea',
  'rowGap', 'columnGap',
  // 盒模型 / 边框 / 列 / 表格 / 包含块
  'boxSizing', 'aspectRatio', 'containerType', 'float', 'clear',
  'overflowX', 'overflowY',
  'columns', 'columnCount', 'columnWidth',
  'borderWidth', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'borderSpacing', 'borderCollapse'
]);
// 仅用于旧/新分类的 A/B 回退（必须在 boot 前设置，规则类表也随之生成）。
const LEGACY_LAYOUT_CLASSIFICATION = typeof globalThis !== 'undefined'
  && globalThis.__typoraDisableLayoutPropClassification === true;
const ACTIVE_LAYOUT_PROPS = LEGACY_LAYOUT_CLASSIFICATION ? LEGACY_LAYOUT_PROPS : LAYOUT_PROPS;

/** Exposed for the runtime animation overlay: layout-affecting tracks need a reflow. */
export function isLayoutProperty(name) { return ACTIVE_LAYOUT_PROPS.has(stylePropKey(String(name))); }
setAnimationLayoutPropertyCheck(isLayoutProperty);

/** Properties that inherit in CSS and matter to the painter/text layer. */
export const INHERITED_PROPS = new Set([
  'color', 'font', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle',
  'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning', 'WebkitTextFillColor', 'lineHeight', 'letterSpacing', 'wordSpacing', 'textAlign',
  'textBaseline', 'textTransform', 'textShadow', 'textStroke', 'whiteSpace',
  'visibility', 'direction', 'cursor', 'pointerEvents', 'listStyleType', 'borderCollapse'
  // (listStyleType inherits: `ul { list-style-type: disc }` reaches every li.)
]);

/**
 * Values that may contain a literal `currentColor`. Resolving them here (once,
 * on the computed style) keeps getComputedStyle, the painter and the GL text
 * conversion on the same colour instead of each falling back to black.
 */
const COLOR_VALUE_KEYS = new Set([
  'color', 'backgroundColor', 'background', 'backgroundImage',
  'borderColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
  'outlineColor', 'caretColor', 'columnRuleColor', 'textDecorationColor', 'textEmphasisColor',
  'boxShadow', 'boxShadowLayers', 'textShadow', 'textStroke', 'WebkitTextStroke'
]);

function containsCurrentColor(value) {
  if (typeof value === 'string') return /\bcurrentcolor\b/i.test(value);
  if (Array.isArray(value)) return value.some(containsCurrentColor);
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value)) if (containsCurrentColor(inner)) return true;
  }
  return false;
}

/** Initial values used when neither the cascade nor an ancestor sets a value. */
const EMPTY_STYLE_VARS = Object.freeze({});
export const INITIAL_STYLE = {
  color: '#000',
  fontFamily: DEFAULT_FONT_FAMILY,
  fontSize: 16,
  fontWeight: 400,
  fontStyle: 'normal',
  fontVariantNumeric: 'normal',
  containerType: 'normal',
  containerName: 'none',
  fontFeatureSettings: 'normal',
  fontKerning: 'auto',
  lineHeight: 'normal',
  letterSpacing: 0,
  textAlign: 'start',
  textBaseline: 'alphabetic',
  textTransform: 'none',
  whiteSpace: 'normal',
  direction: 'ltr',
  visibility: 'visible',
  pointerEvents: 'auto',
  opacity: 1,
  position: 'static',
  overflow: 'visible',
  zIndex: 'auto',
  backgroundColor: 'transparent',
  borderRadius: 0,
  borderWidth: 0,
  cursor: 'default',
  mixBlendMode: 'normal',
  filter: 'none',
  clipPath: 'none',
  transform: 'none',
  borderCollapse: 'separate',
  borderSpacing: '0px',
  tableLayout: 'auto',
  captionSide: 'top'
};

/**
 * HTML's default display values (the user-agent stylesheet).
 *
 * This has to be the real table, not a hand-picked subset: a tag missing from
 * it silently becomes a block box, which turns an inline run into a stack of
 * full-width lines (`<kbd>` inside a sentence laid out as three 720px rows).
 * Only the two values this canvas UI distinguishes are listed.
 */
const INLINE_TAGS = new Set([
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code', 'data',
  'del', 'dfn', 'em', 'font', 'i', 'ins', 'kbd', 'label', 'mark', 'q', 'rp', 'rt',
  'ruby', 's', 'samp', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time',
  'tt', 'u', 'var', 'wbr'
]);

/** Elements that are replaced or sized by the UA stylesheet, never by content. */
const REPLACED_TAGS = new Set(['canvas', 'img', 'svg', 'video', 'iframe', 'object', 'embed', 'input', 'select', 'textarea', 'progress', 'meter']);

/**
 * User-agent box defaults for the elements games actually use.
 *
 * A browser gives <p> `margin: 1em 0`, headings their own margins and lists
 * indentation. Without them every paragraph sat one line higher than the
 * reference page. Author rules win over these: boot applies this table first.
 */
const UA_MARGINS = {
  p: '1em 0',
  h1: '.67em 0',
  h2: '.83em 0',
  h3: '1em 0',
  h4: '1.33em 0',
  h5: '1.67em 0',
  h6: '2.33em 0',
  ul: '1em 0',
  ol: '1em 0',
  dl: '1em 0',
  blockquote: '1em 40px',
  figure: '1em 40px',
  pre: '1em 0',
  hr: '.5em auto'
};

/** Indentation the UA sheet gives lists and quotes (padding-inline-start). */
const UA_PADDING = { ul: '40px', ol: '40px', blockquote: '40px', figure: '40px' };

/**
 * Padding the UA sheet gives form controls (measured in Chrome: a 48px button
 * reports `padding: 1px 6px`). Without it the content box is 12px wider and a
 * two-line label fits on one line.
 */
const UA_CONTROL_PADDING = { button: '1px 6px', input: '1px 2px' };

/** Tags html.css renders bold: `b, strong, th { font-weight: bolder }` and the headings. */
const UA_BOLD = new Set(['b', 'strong', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

/**
 * html.css 把这些标签的字体族设成 monospace：`code, kbd, samp, tt` 与 `pre`。
 * 缺了它 <kbd>1</kbd> 会继承正文字体：9.6px 下「1」量成 5.63（monospace 是 5.28）、
 * 「Esc」14.54（monospace 15.84），键帽宽度与整行居中都跟着偏。
 * UA 层在继承之后套，所以它压得住继承来的字体族，作者规则仍然能覆盖。
 */
const UA_MONOSPACE = new Set(['code', 'kbd', 'samp', 'tt', 'pre']);

const UA_STYLE_CACHE = new Map();
const UA_STYLE_EMPTY = {};

/** User-agent styles for a tag: an empty object when the tag has none. */
export function uaStyleFor(tag, attrs = null) {
  const name = String(tag || '').toLowerCase();
  if (name === '#text') return UA_STYLE_EMPTY;
  const type = attrs && attrs.type ? String(attrs.type).toLowerCase() : '';
  const cacheKey = name + '\u0000' + type;
  const cached = UA_STYLE_CACHE.get(cacheKey);
  if (cached) return cached;
  const style = {};
  if (UA_MARGINS[name]) style.margin = UA_MARGINS[name];
  if (UA_PADDING[name]) style.paddingLeft = UA_PADDING[name];
  // The UA sheet gives lists their marker type; li inherits it.
  if (name === 'ul') style.listStyleType = 'disc';
  if (name === 'ol') style.listStyleType = 'decimal';
  // A button's label is centred inside a 1px 6px padded box, and the tag sheet
  // bolds b/strong/th and the headings. Both were missing: `×3` inside a <b>
  // drew at 400 and measured 0.9px narrower than the reference.
  // Chromium's html.css gives checkboxes and radios `margin: 3px 3px 3px 4px`.
  // Without it a `<label>` row lost 4px of leading space and 4px of height, so
  // every checkbox row sat 4px high and 4px left of the reference.
  if (name === 'input' && (type === 'checkbox' || type === 'radio')) {
    style.margin = '3px 3px 3px 4px';
  }
  if (UA_CONTROL_PADDING[name]) {
    style.padding = UA_CONTROL_PADDING[name];
    // `button, input { box-sizing: border-box }` is part of the same UA rule; the
    // engine sizes every box from its content by default, so a 48px button came
    // out 60px wide once it had padding.
    style.boxSizing = 'border-box';
  }
  if (name === 'button') style.textAlign = 'center';
  // Chromium html.css: `table { border-spacing: 2px }`（作者规则可覆盖）。
  if (name === 'table') style.borderSpacing = '2px';
  // Chromium html.css: `caption { text-align: -internal-center }`。
  if (name === 'caption') style.textAlign = 'center';
  if (UA_BOLD.has(name)) style.fontWeight = 700;
  if (UA_MONOSPACE.has(name)) style.fontFamily = 'monospace';
  UA_STYLE_CACHE.set(cacheKey, style);
  return style;
}

/** Table-internal UA display values; without them <table> laid out as stacked blocks. */
const TABLE_DISPLAY = {
  table: 'table',
  thead: 'table-row-group', tbody: 'table-row-group', tfoot: 'table-row-group',
  tr: 'table-row', td: 'table-cell', th: 'table-cell',
  caption: 'table-caption', colgroup: 'table-column-group', col: 'table-column'
};

/** Default display value for a tag (canvas UI only needs block/inline/none). */
export function defaultDisplay(tag) {
  const name = String(tag || 'div').toLowerCase();
  if (name === '#text') return 'inline';
  if (TABLE_DISPLAY[name]) return TABLE_DISPLAY[name];
  if (INLINE_TAGS.has(name)) return 'inline';
  // The UA sheet makes replaced elements inline-block; the layout backends map
  // that to a block-level box that still sizes from its intrinsic dimensions.
  if (REPLACED_TAGS.has(name)) return 'inline-block';
  return 'block';
}

export class ClassList {
  constructor(node) { this.node = node; }
  add(...names) {
    const next = names.map((name) => String(name || '')).filter((name) => name && !this.node._classes.has(name));
    if (!next.length) return;
    const layout = next.some((name) => LAYOUT_CLASSES.has(name));
    for (const name of next) this.node._classes.add(name);
    notePseudoClassChange(this.node, next);
    clearRuleCandidateCache(this.node);
    recordStyleMutation(this.node, 'class', STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
    this.node.markDirty('style', { classChange: next });
    if (layout) this.node.markDirty('layout');
    invalidateSelectorCache();
  }
  remove(...names) {
    const next = names.map((name) => String(name || '')).filter((name) => name && this.node._classes.has(name));
    if (!next.length) return;
    const layout = next.some((name) => LAYOUT_CLASSES.has(name));
    for (const name of next) this.node._classes.delete(name);
    notePseudoClassChange(this.node, next);
    clearRuleCandidateCache(this.node);
    recordStyleMutation(this.node, 'class', STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
    this.node.markDirty('style', { classChange: next });
    if (layout) this.node.markDirty('layout');
    invalidateSelectorCache();
  }
  contains(name) { return this.node._classes.has(String(name)); }
  toggle(name, force) {
    const value = String(name);
    const on = force === undefined ? !this.contains(value) : !!force;
    // 与浏览器一致：状态没变就不写 DOM，也不触发样式失效。
    // 羊了个羊的 renderTray 每次都会对 7 个槽位 toggle('matched', …)，旧实现
    // 每点一次牌都把 7 个槽位的 computed style 全部作废，扫描/重收多花 6–7ms。
    if (on === this.contains(value)) return on;
    if (on) this.add(value); else this.remove(value);
    return on;
  }
  replace(oldName, newName) {
    if (!this.contains(oldName) || this.contains(newName)) return false;
    this.remove(oldName);
    this.add(newName);
    return true;
  }
  item(index) { return [...this.node._classes][index] ?? null; }
  get length() { return this.node._classes.size; }
  get value() { return [...this.node._classes].join(' '); }
  set value(value) {
    const previous = this.node._classes;
    const next = new Set(String(value || '').split(/\s+/).filter(Boolean));
    const changed = [];
    for (const name of previous) if (!next.has(name)) changed.push(name);
    for (const name of next) if (!previous.has(name)) changed.push(name);
    const layout = [...previous, ...next].some((name) => LAYOUT_CLASSES.has(String(name)));
    this.node._classes = next;
    notePseudoClassChange(this.node, changed);
    clearRuleCandidateCache(this.node);
    recordStyleMutation(this.node, 'class', STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
    this.node.markDirty('style', changed.length ? { classChange: changed } : null);
    if (layout) this.node.markDirty('layout');
    invalidateSelectorCache();
  }
  toString() { return this.value; }
  [Symbol.iterator]() { return this.node._classes[Symbol.iterator](); }
}

/* ---- CSS transitions (started from the Style Proxy setter) ---- */

const TRANSITION_ANIMATABLE = new Set([
  'opacity', 'transform',
  'color', 'backgroundColor',
  'borderColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
  'boxShadow'
]);

/**
 * Find the transition that applies to `key`, using the CSS list-index rules:
 * a specific property wins over `all`, and shorter lists repeat.
 */
function transitionSpecFor(node, key) {
  const computed = node._computed;
  if (!computed) return null; // boot baseline writes are not runtime transitions
  const properties = splitCssList(
    computed.transitionProperty != null ? computed.transitionProperty : computed.transition
  );
  if (!properties.length) return null;
  let index = -1;
  for (let i = 0; i < properties.length; i++) {
    const name = String(properties[i]).trim().toLowerCase();
    if (name === 'all') { if (index < 0) index = i; continue; }
    if (kebabToCamel(name) === key) { index = i; break; }
  }
  if (index < 0) return null;
  const durations = splitCssList(computed.transitionDuration).map((value) => cssTimeMs(value, 0));
  const delays = splitCssList(computed.transitionDelay).map((value) => cssTimeMs(value, 0));
  const easings = splitCssList(computed.transitionTimingFunction);
  const duration = listAt(durations, index, 0);
  if (!(duration > 0)) return null;
  return { duration, delay: listAt(delays, index, 0), easing: String(listAt(easings, index, 'ease')) };
}

function startTransition(node, key, from, to, spec) {
  const list = node._transitions || [];
  for (let i = list.length - 1; i >= 0; i--) {
    // A new transition on the same property replaces the old one, as in CSS.
    if (list[i]._transitionKey === key) { list[i].cancel(); list.splice(i, 1); }
  }
  const animation = createAnimation(node, [{ [key]: from }, { [key]: to }], {
    duration: spec.duration,
    delay: spec.delay,
    easing: spec.easing,
    fill: 'backwards', // hold the old value during a positive delay
    immediate: true
  });
  animation._transition = true;
  animation._transitionKey = key;
  list.push(animation);
  node._transitions = list;
}

export class Style {
  constructor(node) {
    this.node = node;
    this._values = Object.create(null);
    return new Proxy(this, {
      get(target, prop) {
        if (typeof prop === 'symbol') return target[prop];
        if (prop in target) return target[prop];
        return target._values[prop];
      },
      set(target, prop, value) {
        if (typeof prop === 'symbol') { target[prop] = value; return true; }
        const key = stylePropKey(prop);
        if (globalThis.__styleTrace && (key === 'width' || key === 'height') && String(value) === '10') { globalThis.__styleTrace.push(target.node.tagName + '#' + (target.node.id || '') + '.' + key + '=' + value + ' :: ' + String(new Error().stack).split('\n').slice(1, 5).join(' | ')); }
        // 运行时背景图扫描只需要知道「这个节点内联写过 url(...)」；把判断放在
        // setter 里，扫描时就不必为 185 个节点逐个走 style Proxy（首帧冷路径 ~6ms）。
        if (key === 'backgroundImage' || key === 'background') {
          target.node._inlineBackground = String(value == null ? '' : value).includes('url(');
        }
        // 同名内联样式重复写同一个值在浏览器里是空操作：不重建声明、不触发样式失效，
        // 也不重启 transition。游戏 HUD 往往每帧无条件 setProperty('--p', 相同值)
        // （如皇战 10 段圣水条只有正在充能的一段在变）：旧实现每次都 markDirty +
        // invalidateComputed，导致每帧多出 9 个源 / 18 个 item 的重收。
        // 例外：boot 期由规则拍平进 style 的键仍要转成真内联（与浏览器一致）；
        // TRANSITION_ANIMATABLE 键维持旧路径，避免重启或抑制进行中的 CSS transition。
        if (globalThis.__typoraDisableStyleNoopSkip !== true
          && !TRANSITION_ANIMATABLE.has(key)
          && key in target._values && target._values[key] === value
          && !(target.node._bootRuleKeys && target.node._bootRuleKeys.has(key))) {
          return true;
        }
        // A transition starts from the *computed* value before the change, not
        // from the old inline declaration. Only runtime writes (after the first
        // cascade resolution) can transition; boot's baseline is static.
        const spec = target.node._computed && TRANSITION_ANIMATABLE.has(key)
          ? transitionSpecFor(target.node, key)
          : null;
        const from = spec ? layoutStyleOf(target.node)[key] : undefined;
        target._values[key] = value;
        // 运行时写入就是真内联：boot 期由规则派生出来的同一个键，从此按内联算。
        target.node._bootRuleKeys?.delete(key);
        noteInlineCssVarUsage(key, value);
        recordStyleMutation(target.node, key);
        target.node.markDirty(ACTIVE_LAYOUT_PROPS.has(key) ? 'layout' : 'paint');
        target.node.invalidateComputed();
        if (spec && from !== undefined && value !== undefined && String(from) !== String(value)) {
          startTransition(target.node, key, from, value, spec);
        }
        return true;
      },
      has(target, prop) {
        return prop in target || prop in target._values;
      },
      ownKeys(target) {
        return Reflect.ownKeys(target._values);
      },
      getOwnPropertyDescriptor(target, prop) {
        if (prop in target._values) {
          return { configurable: true, enumerable: true, value: target._values[prop], writable: true };
        }
        return undefined;
      }
    });
  }

  get cssText() {
    return Object.entries(this._values).map(([key, value]) => key.startsWith('--')
      ? '' + key + ': ' + value
      : camelToKebab(key) + ': ' + value).join('; ');
  }
  set cssText(text) {
    for (const part of String(text ?? '').split(';')) {
      const index = part.indexOf(':');
      if (index < 0) continue;
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      if (key) this[key] = value;
    }
  }
  getPropertyValue(name) { return this._values[stylePropKey(name)]; }
  getPropertyPriority() { return ''; }
  setProperty(name, value) { this[stylePropKey(name)] = value; }
  removeProperty(name) {
    const key = stylePropKey(name);
    const previous = this._values[key];
    delete this._values[key];
    recordStyleMutation(this.node, key);
    this.node.markDirty(!LEGACY_LAYOUT_CLASSIFICATION && ACTIVE_LAYOUT_PROPS.has(key) ? 'layout' : 'paint');
    this.node.invalidateComputed();
    return previous ?? '';
  }
  item(index) { return Object.values(this._values)[index] ?? ''; }
  get length() { return Object.keys(this._values).length; }
  toJSON() { return { ...this._values }; }
}

/**
 * Tiny HTML fragment parser for runtime `innerHTML`.
 *
 * The previous regex paired the first opening tag with any later closing tag of
 * the same letter prefix (backtracking `[\w-]*`), so `img` followed by `i` became
 * an `<I>` carrying the img's attributes: `<img src=x><i>3</i>` never produced an
 * IMG node. A small tokenizer with a tag stack and the HTML void-element list
 * keeps those self-contained tags as siblings while still accepting shorthand
 * fragments. This only needs to cover markup games assign with innerHTML; full
 * HTML5 error recovery is intentionally out of scope.
 */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
  'meta', 'param', 'source', 'track', 'wbr'
]);

function parseHtmlAttributes(raw) {
  const out = {};
  const re = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = re.exec(raw || ''))) {
    const name = match[1];
    if (!name) continue;
    out[name] = match[2] ?? match[3] ?? match[4] ?? '';
  }
  return out;
}

export function parseFragment(html) {
  /** @type {UINode[]} */
  const nodes = [];
  const stack = [];
  const source = String(html ?? '');
  const append = (node) => {
    if (stack.length) stack[stack.length - 1].appendChild(node);
    else nodes.push(node);
  };
  const pushText = (text) => {
    if (!text) return;
    const node = new UINode('#text');
    node.textContent = text;
    append(node);
  };
  let index = 0;
  while (index < source.length) {
    const lt = source.indexOf('<', index);
    if (lt < 0) { pushText(source.slice(index)); break; }
    if (lt > index) pushText(source.slice(index, lt));
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      index = end < 0 ? source.length : end + 3;
      continue;
    }
    if (source.startsWith('<!', lt) || source.startsWith('<?', lt)) {
      const end = source.indexOf('>', lt + 2);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (source[lt + 1] === '/') {
      const end = source.indexOf('>', lt + 2);
      if (end < 0) { pushText(source.slice(lt)); break; }
      const name = source.slice(lt + 2, end).trim().toLowerCase();
      for (let at = stack.length - 1; at >= 0; at -= 1) {
        if (String(stack[at].tagName || '').toLowerCase() === name) {
          stack.length = at;
          break;
        }
      }
      index = end + 1;
      continue;
    }
    // Find the tag end, respecting quoted attribute values (a `>` may appear in them).
    let cursor = lt + 1;
    let quote = '';
    while (cursor < source.length) {
      const char = source[cursor];
      if (quote) { if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '>') break;
      cursor += 1;
    }
    if (cursor >= source.length) { pushText(source.slice(lt)); break; }
    let inner = source.slice(lt + 1, cursor);
    let selfClosing = false;
    if (/\/\s*$/.test(inner)) {
      selfClosing = true;
      inner = inner.slice(0, inner.lastIndexOf('/'));
    }
    const nameMatch = /^\s*([A-Za-z][\w:-]*)/.exec(inner);
    if (!nameMatch) {
      // A bare less-than in text is not markup: keep it verbatim.
      pushText(source.slice(lt, cursor + 1));
      index = cursor + 1;
      continue;
    }
    const tag = nameMatch[1];
    const parsed = parseHtmlAttributes(inner.slice(nameMatch[0].length));
    const node = new UINode(tag);
    if (parsed.id) node.id = parsed.id;
    if (parsed.class) node.className = parsed.class;
    if (parsed.style) {
      for (const decl of String(parsed.style).split(';')) {
        const colon = decl.indexOf(':');
        if (colon < 0) continue;
        const key = decl.slice(0, colon).trim();
        const value = decl.slice(colon + 1).trim();
        if (key && value) node.style[stylePropKey(key)] = value;
      }
    }
    if (parsed.src) node.src = parsed.src;
    for (const [key, value] of Object.entries(parsed)) {
      if (key === 'id' || key === 'class' || key === 'style' || key === 'src') continue;
      node.setAttribute(key, value);
    }
    append(node);
    if (!selfClosing && !VOID_TAGS.has(tag.toLowerCase())) stack.push(node);
    index = cursor + 1;
  }
  return nodes;
}

/* ------------------------------------------------------------------ */
/* Selector engine                                                     */
/* ------------------------------------------------------------------ */

const compoundCache = new Map();

// CASC-1：纯字符串分段缓存（on 默认开启，上限 4096 满则整表 clear）。
// 返回数组已 Object.freeze 且全仓 7 个调用点均为只读遍历/.some/.map，绝不原地改元素，故可直接共享引用。
const SPLIT_SELECTOR_LIST_CACHE = new Map();
function computeSplitSelectorList(text) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let buffer = '';
  for (const char of String(text)) {
    if (quote) { buffer += char; if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; buffer += char; continue; }
    if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) { parts.push(buffer.trim()); buffer = ''; continue; }
    buffer += char;
  }
  if (buffer.trim()) parts.push(buffer.trim());
  return parts.filter(Boolean);
}
// CASC-1 默认关：仅显式注入 globalThis.__typoraDisableCascadeRuleFastpath === false 才走快路径；未设（undefined）或 true 均走原基线路径。
function cascadeRuleFastpathEnabled() {
  return globalThis.__typoraDisableCascadeRuleFastpath === false;
}

function splitSelectorList(text) {
  if (!cascadeRuleFastpathEnabled()) return computeSplitSelectorList(text);
  const key = String(text);
  const hit = SPLIT_SELECTOR_LIST_CACHE.get(key);
  if (hit !== undefined) return hit;
  const parts = Object.freeze(computeSplitSelectorList(key));
  if (SPLIT_SELECTOR_LIST_CACHE.size >= 4096) SPLIT_SELECTOR_LIST_CACHE.clear();
  SPLIT_SELECTOR_LIST_CACHE.set(key, parts);
  return parts;
}

function parseAttribute(inner) {
  const match = /^\s*([^\s~^$*|=]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?\s*$/.exec(inner);
  if (!match) return null;
  return { name: match[1], operator: match[2] || null, value: match[3] ?? match[4] ?? match[5] ?? '' };
}

function parseCompound(text) {
  const cached = compoundCache.get(text);
  if (cached) return cached;
  const compound = { tag: '', id: '', classes: [], attributes: [], pseudos: [] };
  let index = 0;
  let ok = true;
  while (index < text.length && ok) {
    const char = text[index];
    if (char === '*') { index++; continue; }
    if (char === '#') {
      const match = /^#([\w-]+)/.exec(text.slice(index));
      if (!match) { ok = false; break; }
      compound.id = match[1];
      index += match[0].length;
      continue;
    }
    if (char === '.') {
      const match = /^\.([\w-]+)/.exec(text.slice(index));
      if (!match) { ok = false; break; }
      compound.classes.push(match[1]);
      index += match[0].length;
      continue;
    }
    if (char === '[') {
      const end = text.indexOf(']', index);
      if (end < 0) { ok = false; break; }
      const attribute = parseAttribute(text.slice(index + 1, end));
      if (!attribute) { ok = false; break; }
      compound.attributes.push(attribute);
      index = end + 1;
      continue;
    }
    if (char === ':') {
      const match = /^::?([\w-]+)(?:\(([^)]*)\))?/.exec(text.slice(index));
      if (!match) { ok = false; break; }
      compound.pseudos.push({ name: match[1].toLowerCase(), args: match[2] == null ? null : match[2].trim(), element: text[index + 1] === ':' });
      index += match[0].length;
      continue;
    }
    const tag = /^[a-zA-Z][\w-]*/.exec(text.slice(index));
    if (!tag) { ok = false; break; }
    compound.tag = tag[0].toLowerCase();
    index += tag[0].length;
  }
  const result = ok ? compound : null;
  if (compoundCache.size < 500) compoundCache.set(text, result);
  return result;
}

function elementIndex(node) {
  const parent = node.parentElement;
  if (!parent) return 1;
  let index = 0;
  // A generated ::before/::after box is not a child element in the DOM.
  for (const child of parent.children) {
    index++;
    if (child === node) return index;
  }
  return 0;
}

function matchNth(args, position) {
  if (position <= 0) return false;
  const text = String(args || '').replace(/\s+/g, '').toLowerCase();
  if (!text) return false;
  if (text === 'odd') return position % 2 === 1;
  if (text === 'even') return position % 2 === 0;
  const simple = /^([+-]?\d+)$/.exec(text);
  if (simple) return position === parseInt(simple[1], 10);
  const anb = /^([+-]?\d*)n([+-]\d+)?$/.exec(text);
  if (!anb) return false;
  const step = anb[1] === '' || anb[1] === '+' ? 1 : anb[1] === '-' ? -1 : parseInt(anb[1], 10);
  const offset = anb[2] ? parseInt(anb[2], 10) : 0;
  if (step === 0) return position === offset;
  const delta = position - offset;
  return delta % step === 0 && delta / step >= 0;
}

function nextElementSiblingOf(node) {
  const parent = node.parentElement;
  if (!parent) return null;
  const siblings = parent.children;
  const index = siblings.indexOf(node);
  for (let cursor = index + 1; cursor < siblings.length; cursor++) {
    if (siblings[cursor].nodeType === 1) return siblings[cursor];
  }
  return null;
}

function walkDescendants(node, visit) {
  const stack = [...(node.children || [])];
  while (stack.length) {
    const current = stack.pop();
    if (!current || current.nodeType !== 1) continue;
    if (visit(current)) return true;
    for (const kid of current.children || []) stack.push(kid);
  }
  return false;
}

/** 作用域内匹配：从 candidate 起按 parts 右→左走，祖先链不许越过 scope。 */
function matchFromScoped(candidate, parts, index, scope) {
  const part = parts[index];
  if (!part || !matchCompound(candidate, parseCompound(part.text))) return false;
  if (index === 0) return true;
  const withinScope = (el) => {
    for (let n = el; n; n = n.parentElement) if (n === scope) return true;
    return false;
  };
  const relation = part.relation;
  if (relation === '>') {
    const parent = candidate.parentElement;
    return parent && withinScope(parent) ? matchFromScoped(parent, parts, index - 1, scope) : false;
  }
  if (relation === '+') {
    const previous = previousElementSibling(candidate);
    return previous && withinScope(previous) ? matchFromScoped(previous, parts, index - 1, scope) : false;
  }
  if (relation === '~') {
    let previous = previousElementSibling(candidate);
    while (previous && withinScope(previous)) {
      if (matchFromScoped(previous, parts, index - 1, scope)) return true;
      previous = previousElementSibling(previous);
    }
    return false;
  }
  let ancestor = candidate.parentElement;
  while (ancestor && withinScope(ancestor)) {
    if (matchFromScoped(ancestor, parts, index - 1, scope)) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}

/**
 * :has() 相对选择器：前导组合子定锚点（子/邻/兄弟），缺省为后代；整条匹配链必须落在
 * 锚点子树内，第一段化合物必须命中锚点本身（近似 :scope 语义，够覆盖常规写法）。
 */
function matchHas(node, args) {
  for (const rawPart of splitSelectorList(args || '')) {
    let text = String(rawPart || '').trim();
    if (!text) continue;
    let relation = ' ';
    if (text.startsWith('>') || text.startsWith('+') || text.startsWith('~')) {
      relation = text[0];
      text = text.slice(1).trim();
    }
    if (!text) continue;
    const parts = tokenizeComplex(text);
    if (!parts.length) continue;
    const anchored = (anchor) => {
      if (!matchCompound(anchor, parseCompound(parts[0].text))) return false;
      if (parts.length === 1) return true;
      if (matchFromScoped(anchor, parts, parts.length - 1, node)) return true;
      return walkDescendants(anchor, (d) => matchFromScoped(d, parts, parts.length - 1, node));
    };
    if (relation === ' ') {
      if (walkDescendants(node, (d) => matchFromScoped(d, parts, parts.length - 1, node))) return true;
    } else if (relation === '>') {
      for (const child of node.children || []) if (anchored(child)) return true;
    } else if (relation === '+') {
      const sibling = nextElementSiblingOf(node);
      if (sibling && anchored(sibling)) return true;
    } else if (relation === '~') {
      let sibling = nextElementSiblingOf(node);
      while (sibling) {
        if (anchored(sibling)) return true;
        sibling = nextElementSiblingOf(sibling);
      }
    }
  }
  return false;
}

// 焦点输入模态：指针/触摸聚焦不应匹配 :focus-visible（按钮/链接/卡牌），
// 键盘输入后的聚焦才匹配；文本输入类控件按 Chrome 规则始终匹配 :focus-visible。
// 开关 __typoraDisableFocusVisibleModality=true 可恢复旧的「聚焦即 focus-visible」映射。
let focusedNode = null;
let focusInputModality = 'keyboard';
let FOCUS_AFFECTS_ANCESTORS = false;
let FOCUS_AFFECTS_LAYOUT = false;
const FOCUS_ANCESTOR_SELECTOR_RE = /:focus-within|:has\([^)]*:(?:focus|focus-visible)/;
const FOCUS_SELECTOR_RE = /:focus(?:-visible|-within)?(?![\w-])/;
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'hidden', 'image'
]);

export function notePointerInput() { focusInputModality = 'pointer'; }
export function noteKeyboardInput() { focusInputModality = 'keyboard'; }

function focusModalityDisabled() {
  return globalThis.__typoraDisableFocusVisibleModality === true;
}

function isKeyboardTextEntry(node) {
  if (!node || node.nodeType !== 1) return false;
  const tag = String(node.tagName || '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') {
    const raw = node.attrs && node.attrs.type != null ? node.attrs.type : node.type;
    const type = String(raw == null ? 'text' : raw).trim().toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  const attrs = node.attrs || {};
  const editable = attrs.contenteditable != null ? attrs.contenteditable : attrs.contentEditable;
  if (editable != null && String(editable).toLowerCase() !== 'false') return true;
  return String(node.role || '').trim().toLowerCase() === 'textbox';
}

function hasFocusWithin(node) {
  if (!node) return false;
  if (node._focused) return true;
  for (let cursor = focusedNode; cursor; cursor = cursor.parentElement) {
    if (cursor === node) return true;
  }
  if (focusedNode) return false;
  for (const child of node._children || []) {
    if (child && child.nodeType === 1 && hasFocusWithin(child)) return true;
  }
  return false;
}

function invalidateFocusStyles(node) {
  if (!node) return;
  notePseudoFocusChange(node);
  recordStyleMutation(node, 'focus', FOCUS_AFFECTS_ANCESTORS ? 'root' : 'subtree');
  node.markDirty('style');
  // 只有焦点伪类规则确实改了布局属性（如 width/z-index）才需要重排；只改 outline、
  // box-shadow 等绘制属性时保持 paint-only，避免每次点击都触发整树重排猜测。
  if (FOCUS_AFFECTS_LAYOUT) node.markDirty('layout');
  if (!FOCUS_AFFECTS_ANCESTORS) return;
  // :focus-within/:has(:focus) 让祖先/后代样式随焦点变化：整树清一次计算样式缓存并
  // 把祖先登记为绘制源，场景增量刷新才会重收这些盒子（焦点切换频率低，成本可控）。
  let top = node;
  while (top.parentElement) top = top.parentElement;
  top._computedTouched = true;
  top.invalidateComputed();
  for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
    ancestor._styleSource = true;
    ancestor._styleAffectedSource = true;
    ancestor._paintSource = true;
    PAINT_SOURCES.add(ancestor);
  }
}

function matchPseudo(node, pseudo) {
  const name = pseudo.name;
  if (name === 'hover') return node._classes.has('hover');
  // `:active` is compiled to `.pressed` (see css/compile.js): `.active` belongs
  // to the game's own selected-state class and must never be toggled by input.
  if (name === 'active') return node._classes.has('pressed');
  if (name === 'focus') return !!node._focused;
  if (name === 'focus-visible') return !!node._focused && (focusModalityDisabled() || !!node._focusVisible);
  if (name === 'focus-within') return hasFocusWithin(node);
  if (name === 'first-child') return elementIndex(node) === 1;
  if (name === 'last-child') {
    const parent = node.parentElement;
    if (!parent) return true;
    const elements = parent.children;
    return elements[elements.length - 1] === node;
  }
  if (name === 'only-child') {
    const parent = node.parentElement;
    return !parent || parent.children.length === 1;
  }
  if (name === 'nth-child') return matchNth(pseudo.args, elementIndex(node));
  if (name === 'root') return !node.parentElement;
  if (name === 'not') return !splitSelectorList(pseudo.args || '').some((part) => matches(node, part));
  if (name === 'is' || name === 'where' || name === 'matches') {
    return splitSelectorList(pseudo.args || '').some((part) => matches(node, part));
  }
  if (name === 'has') return matchHas(node, pseudo.args || '');
  if (name === 'disabled') return !!(node.attrs && node.attrs.disabled);
  if (name === 'enabled') return !(node.attrs && node.attrs.disabled);
  // `setAttribute('checked', '')` is a *present* attribute: an empty string is
  // falsy, so the old check missed every checkbox that was marked in HTML.
  if (name === 'checked') {
    return !!(node.attrs && ((node.attrs.checked != null && node.attrs.checked !== 'false')
      || node.attrs['aria-checked'] === 'true'));
  }
  if (name === 'empty') return node.childNodes.length === 0 && !node._text;
  // Unknown state pseudo-class: keep the rule applicable instead of dropping it.
  return true;
}

function matchAttribute(node, attribute) {
  const raw = node.getAttribute(attribute.name);
  if (raw == null) return false;
  const value = typeof raw === 'string' ? raw : String(raw);
  if (!attribute.operator) return true;
  const expected = attribute.value;
  if (attribute.operator === '=') return value === expected;
  if (attribute.operator === '~=') return value.split(/\s+/).includes(expected);
  if (attribute.operator === '^=') return value.startsWith(expected);
  if (attribute.operator === '$=') return value.endsWith(expected);
  if (attribute.operator === '*=') return value.includes(expected);
  if (attribute.operator === '|=') return value === expected || value.startsWith(expected + '-');
  return false;
}

function matchCompound(node, compound) {
  if (!compound) return false;
  if (compound.tag && String(node.tagName).toLowerCase() !== compound.tag) return false;
  if (compound.id && node.id !== compound.id) return false;
  for (const name of compound.classes) {
    if (!node._classes.has(name)) return false;
  }
  for (const attribute of compound.attributes) {
    if (!matchAttribute(node, attribute)) return false;
  }
  for (const pseudo of compound.pseudos) {
    if (pseudo.element) continue; // ::before / ::after never match a real node
    if (!matchPseudo(node, pseudo)) return false;
  }
  return true;
}

const COMPLEX_SELECTOR_CACHE = new Map();

function tokenizeComplex(selector) {
  const cached = COMPLEX_SELECTOR_CACHE.get(selector);
  if (cached) return cached;
  const parts = [];
  let buffer = '';
  let depth = 0;
  let quote = '';
  let relation = null;
  const push = () => {
    const text = buffer.trim();
    if (text) parts.push({ text, relation: parts.length ? (relation || ' ') : null, compound: parseCompound(text) });
    buffer = '';
    relation = null;
  };
  for (let index = 0; index < selector.length; index++) {
    const char = selector[index];
    if (quote) { buffer += char; if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; buffer += char; continue; }
    if (char === '(' || char === '[') { depth++; buffer += char; continue; }
    if (char === ')' || char === ']') { depth = Math.max(0, depth - 1); buffer += char; continue; }
    if (depth === 0 && /\s/.test(char)) { if (buffer) push(); continue; }
    if (depth === 0 && (char === '>' || char === '+' || char === '~')) {
      if (buffer) push();
      if (parts.length) relation = char;
      continue;
    }
    buffer += char;
  }
  if (buffer) push();
  if (COMPLEX_SELECTOR_CACHE.size < 2000) COMPLEX_SELECTOR_CACHE.set(selector, parts);
  return parts;
}

function previousElementSibling(node) {
  const parent = node.parentElement;
  if (!parent) return null;
  const siblings = parent.children;
  const index = siblings.indexOf(node);
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    if (siblings[cursor].nodeType === 1) return siblings[cursor];
  }
  return null;
}

function matchFrom(node, parts, index) {
  const part = parts[index];
  if (!part) return false;
  if (!matchCompound(node, part.compound)) return false;
  if (index === 0) return true;
  const relation = part.relation;
  if (relation === '>') return node.parentElement ? matchFrom(node.parentElement, parts, index - 1) : false;
  if (relation === '+') {
    const previous = previousElementSibling(node);
    return previous ? matchFrom(previous, parts, index - 1) : false;
  }
  if (relation === '~') {
    let previous = previousElementSibling(node);
    while (previous) {
      if (matchFrom(previous, parts, index - 1)) return true;
      previous = previousElementSibling(previous);
    }
    return false;
  }
  let ancestor = node.parentElement;
  while (ancestor) {
    if (matchFrom(ancestor, parts, index - 1)) return true;
    ancestor = ancestor.parentElement;
  }
  return false;
}

const MATCH_SELECTOR_CACHE = new Map();

/** Does a node match a selector (compound, combinators and comma lists)? */
export function matches(node, selector) {
  // 伪元素盒只由宿主的 ::before/::after 规则（syncPseudo）赋予样式；普通元素选择器
  // 不能命中它（如 .stat span{display:block} 曾把 strong::after 变成块级空盒，
  // 让强元素被当成含块级子盒而跳过自身文本、丢了 #score 大字 PAT-34）。
  if (!node || node.nodeType === 3 || node._pseudo) return false;
  const text = typeof selector === 'string' ? selector.trim() : String(selector ?? '').trim();
  if (!text) return false;
  // A pseudo-element selector never names an element; matching it applied
  // `*::-webkit-scrollbar` styles to every node.
  if (text.includes('::')) return false;
  let list = MATCH_SELECTOR_CACHE.get(text);
  if (!list) {
    list = splitSelectorList(text)
      .map((part) => tokenizeComplex(part))
      .filter((parts) => parts.length);
    if (MATCH_SELECTOR_CACHE.size < 2000) MATCH_SELECTOR_CACHE.set(text, list);
  }
  for (const parts of list) {
    if (matchFrom(node, parts, parts.length - 1)) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* Computed style                                                      */
/* ------------------------------------------------------------------ */

let activeElementHook = null;

/**
 * Compiled rules used when a computed style is resolved without an explicit
 * rule list. Boot installs them; layout and the shim both read through here so
 * a node created after boot resolves the same cascade a booted node does.
 */
let ACTIVE_RULES = [];
// 右端复合选择器索引：解析样式时只需检查与节点的 tag/id/class 可能命中的规则，
// 而不是每个节点都遍历整份样式表。只对 ACTIVE_RULES 生效，传入自定义规则数组时仍走全量扫描。
let ACTIVE_RULE_INDEX = { universal: [], byId: new Map(), byClass: new Map(), byTag: new Map() };
const ACTIVE_RULE_POSITIONS = new WeakMap();

// 实时媒体环境：@media 规则带条件元数据进产物，级联按这里的环境过滤；
// 视口/环境变化时清空查询缓存，并由调用方（boot/shim）失效整树计算样式。
let MEDIA_VIEWPORT = { width: null, height: null };
let MEDIA_ENV = { reducedMotion: false, colorScheme: 'light', pointerCoarse: false, devicePixelRatio: 1 };
let MEDIA_QUERY_CACHE = new Map();
const mediaDimension = (value, fallback) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
};

/** 更新运行时媒体环境（视口尺寸 + 媒体特性）；返回是否发生变化。 */
export function setMediaEnvironment(viewport = {}, env = {}) {
  const width = mediaDimension(viewport.width ?? viewport.windowWidth ?? viewport.screenWidth, MEDIA_VIEWPORT.width);
  const height = mediaDimension(viewport.height ?? viewport.windowHeight ?? viewport.screenHeight, MEDIA_VIEWPORT.height);
  const pointerCoarse = env.pointerCoarse == null ? MEDIA_ENV.pointerCoarse : env.pointerCoarse === true;
  const reducedMotion = env.reducedMotion == null ? MEDIA_ENV.reducedMotion : env.reducedMotion === true;
  const colorScheme = env.colorScheme == null ? MEDIA_ENV.colorScheme : String(env.colorScheme);
  const ratio = Number(env.devicePixelRatio);
  const devicePixelRatio = Number.isFinite(ratio) && ratio > 0 ? ratio : MEDIA_ENV.devicePixelRatio;
  const changed = width !== MEDIA_VIEWPORT.width
    || height !== MEDIA_VIEWPORT.height
    || pointerCoarse !== MEDIA_ENV.pointerCoarse
    || reducedMotion !== MEDIA_ENV.reducedMotion
    || colorScheme !== MEDIA_ENV.colorScheme
    || Math.abs(devicePixelRatio - MEDIA_ENV.devicePixelRatio) > 1e-6;
  if (!changed) return false;
  MEDIA_VIEWPORT = { width, height };
  MEDIA_ENV = { reducedMotion, colorScheme, pointerCoarse, devicePixelRatio };
  MEDIA_QUERY_CACHE = new Map();
  invalidatePseudoSyncAll();
  return true;
}

/** 实时媒体视口（由 boot/shim 的 setMediaEnvironment 同步）。 */
export function mediaViewportOf() {
  return { width: Number(MEDIA_VIEWPORT.width) || 0, height: Number(MEDIA_VIEWPORT.height) || 0 };
}

const ROOT_FONT_CACHE = new WeakMap();
const FONT_PX_CACHE = new WeakMap();

function rootFontPxFromRaw(rawFontSize, width, height) {
  const text = String(rawFontSize ?? '').trim();
  if (!text) return 16;
  const simple = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem|em|%)?$/i.exec(text);
  if (simple) {
    const number = Number(simple[1]);
    const unit = (simple[2] || 'px').toLowerCase();
    if (Number.isFinite(number) && number > 0) {
      if (unit === 'px') return number;
      if (unit === 'rem' || unit === 'em') return number * 16;
      if (unit === '%') return (number / 100) * 16;
    }
  }
  const evaluated = evaluateMath(text, {
    width: width > 0 ? width : null,
    height: height > 0 ? height : null,
    min: width > 0 && height > 0 ? Math.min(width, height) : null,
    max: width > 0 && height > 0 ? Math.max(width, height) : null,
    rootFontSize: 16,
    fontSize: 16
  });
  if (evaluated != null && evaluated > 0) return evaluated;
  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
}

/** 真实根字号（px）：根元素（html）计算字号按实时视口求值，rem/em/% 以 initial 16 为基准。 */
export function rootFontSizeOf(node) {
  let top = node || null;
  while (top && top.parentElement) top = top.parentElement;
  if (!top) return 16;
  const viewport = mediaViewportOf();
  let raw = top._computed ? top._computed.fontSize : null;
  if (raw == null) {
    try { raw = layoutStyleOf(top)?.fontSize; } catch { raw = null; }
  }
  const cached = ROOT_FONT_CACHE.get(top);
  if (cached && cached.raw === raw && cached.width === viewport.width && cached.height === viewport.height) return cached.value;
  const value = rootFontPxFromRaw(raw, viewport.width, viewport.height);
  ROOT_FONT_CACHE.set(top, { raw, width: viewport.width, height: viewport.height, value });
  return value;
}

function fontPxFromStyleText(raw, parentPx, width, height, rootPx) {
  const text = String(raw ?? '').trim();
  if (!text) return parentPx;
  const simple = /^(-?(?:\d+\.?\d*|\.\d+))(px|rem|em|%)?$/i.exec(text);
  if (simple) {
    const number = Number(simple[1]);
    const unit = (simple[2] || 'px').toLowerCase();
    if (Number.isFinite(number) && number > 0) {
      if (unit === 'px') return number;
      if (unit === 'rem') return number * rootPx;
      if (unit === 'em') return number * parentPx;
      if (unit === '%') return (number / 100) * parentPx;
    }
  }
  const evaluated = evaluateMath(text, {
    width: width > 0 ? width : null,
    height: height > 0 ? height : null,
    min: width > 0 && height > 0 ? Math.min(width, height) : null,
    max: width > 0 && height > 0 ? Math.max(width, height) : null,
    rootFontSize: rootPx > 0 ? rootPx : 16,
    fontSize: parentPx > 0 ? parentPx : 16
  });
  if (evaluated != null && evaluated > 0) return evaluated;
  const parsed = Number.parseFloat(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : parentPx;
}

/** 元素自身解析后的字号（px）：em/% 相对父级、rem 相对真实根字号、vh/calc 按实时视口。 */
export function resolvedFontPxOf(node) {
  if (!node) return 16;
  const style = layoutStyleOf(node) || {};
  const viewport = mediaViewportOf();
  const width = viewport.width;
  const height = viewport.height;
  const parent = node.parentElement;
  const rootPx = rootFontSizeOf(node);
  const parentPx = parent ? resolvedFontPxOf(parent) : 16;
  const cached = FONT_PX_CACHE.get(node);
  if (cached && cached.style === style && cached.width === width && cached.height === height
    && cached.rootPx === rootPx && cached.parentPx === parentPx) return cached.value;
  const value = fontPxFromStyleText(style.fontSize, parentPx, width, height, parent ? rootPx : 16);
  FONT_PX_CACHE.set(node, { style, width, height, rootPx, parentPx, value });
  return value;
}

/** font 简写里 em/% 相对父字号、rem 相对根字号。 */
function shorthandFontContext(node) {
  const parent = node && node.parentElement;
  if (!parent) return { rootFontSize: 16, fontSize: 16 };
  return { rootFontSize: rootFontSizeOf(parent), fontSize: resolvedFontPxOf(parent) };
}

/** 当前规则是否命中实时媒体环境；没有 media 元数据的规则恒真。 */
export function ruleMediaMatches(rule) {
  const media = rule && rule.media;
  if (!media) return true;
  const queries = Array.isArray(media) ? media : [media];
  if (!queries.length) return true;
  const key = queries.join('\u0001');
  if (MEDIA_QUERY_CACHE.has(key)) return MEDIA_QUERY_CACHE.get(key);
  const options = {
    viewport: MEDIA_VIEWPORT,
    reducedMotion: MEDIA_ENV.reducedMotion,
    colorScheme: MEDIA_ENV.colorScheme,
    pointerCoarse: MEDIA_ENV.pointerCoarse,
    devicePixelRatio: MEDIA_ENV.devicePixelRatio
  };
  let matched = true;
  for (const query of queries) {
    if (!mediaMatches(query, options)) { matched = false; break; }
  }
  MEDIA_QUERY_CACHE.set(key, matched);
  return matched;
}

function addRuleToIndexBucket(bucket, key, rule) {
  let list = bucket.get(key);
  if (!list) { list = []; bucket.set(key, list); }
  list.push(rule);
}
let ACTIVE_RULES_VERSION = 0;
const RULE_CANDIDATE_CACHE = new WeakMap();
function clearRuleCandidateCache(node) {
  if (node) RULE_CANDIDATE_CACHE.delete(node);
}

let ACTIVE_RULE_POS_STAMP = new Int32Array(0);
const ACTIVE_RULE_POS_MAP = new Map();
const ACTIVE_RULE_POS_SCRATCH = [];
const ACTIVE_RULE_POS_STATE = { count: 0 };
let candidateRuleStamp = 0;
function refreshActiveRuleIndex() {
  ACTIVE_RULES_VERSION += 1;
  // 时间戳数组与 ACTIVE_RULES 版本严格同步重建并清零计数（绝不跨代次复用旧下标）
  ACTIVE_RULE_POS_STAMP = new Int32Array(ACTIVE_RULES.length);
  ACTIVE_RULE_POS_MAP.clear();
  candidateRuleStamp = 0;
  const index = { universal: [], byId: new Map(), byClass: new Map(), byTag: new Map() };
  ACTIVE_RULES.forEach((rule, position) => { if (rule) { ACTIVE_RULE_POSITIONS.set(rule, position); ACTIVE_RULE_POS_MAP.set(rule, position); } });
  for (const rule of ACTIVE_RULES) {
    if (!rule) continue;
    const parts = splitSelectorList(String(rule.selector ?? ""))
      .map((part) => tokenizeComplex(part))
      .filter((part) => part.length > 0);
    if (!parts.length) { index.universal.push(rule); continue; }
    const placements = [];
    let universal = false;
    for (const complex of parts) {
      const compound = parseCompound(complex[complex.length - 1].text);
      if (!compound) { universal = true; break; }
      if (compound.id) placements.push(["id", compound.id]);
      else if (compound.classes.length) placements.push(["class", compound.classes[0]]);
      else if (compound.tag) placements.push(["tag", compound.tag]);
      else { universal = true; break; }
    }
    if (universal) { index.universal.push(rule); continue; }
    const placed = new Set();
    for (const [type, key] of placements) {
      const mark = type + "\u0000" + key;
      if (placed.has(mark)) continue;
      placed.add(mark);
      if (type === "id") addRuleToIndexBucket(index.byId, key, rule);
      else if (type === "class") addRuleToIndexBucket(index.byClass, key, rule);
      else addRuleToIndexBucket(index.byTag, key, rule);
    }
  }
  ACTIVE_RULE_INDEX = index;
}
function pushUniqueCandidateRules(list, seen, out) {
  if (!list) return;
  for (let i = 0; i < list.length; i += 1) {
    const rule = list[i];
    if (!seen.has(rule)) { seen.add(rule); out.push(rule); }
  }
}
function candidateRulesForNodeBaseline(node) {
  const tag = String(node.tagName || "").toLowerCase();
  const id = node.id || "";
  const classSize = node._classes ? node._classes.size : 0;
  const cached = RULE_CANDIDATE_CACHE.get(node);
  if (cached && cached.version === ACTIVE_RULES_VERSION && cached.id === id
    && cached.tag === tag && cached.classSize === classSize) {
    return cached.rules;
  }
  const index = ACTIVE_RULE_INDEX;
  const out = [];
  const seen = new Set();
  pushUniqueCandidateRules(index.universal, seen, out);
  if (node.id) pushUniqueCandidateRules(index.byId.get(node.id), seen, out);
  if (node._classes && node._classes.size) {
    for (const name of node._classes) pushUniqueCandidateRules(index.byClass.get(name), seen, out);
  }
  if (tag) pushUniqueCandidateRules(index.byTag.get(tag), seen, out);
  if (out.length > 1) out.sort((a, b) => (ACTIVE_RULE_POSITIONS.get(a) ?? 0) - (ACTIVE_RULE_POSITIONS.get(b) ?? 0));
  RULE_CANDIDATE_CACHE.set(node, { version: ACTIVE_RULES_VERSION, id, tag, classSize, rules: out });
  return out;
}
// 模块级非重入同步收集辅助：把桶内规则 position 去重追加进预分配 scratch（无闭包/临时数组分配）
function appendBucketPositionsToScratch(list, stamp, stampArr) {
  if (!list) return true;
  let n = ACTIVE_RULE_POS_STATE.count;
  const posMap = ACTIVE_RULE_POS_MAP;
  for (let i = 0; i < list.length; i += 1) {
    const rule = list[i];
    const pos = rule ? posMap.get(rule) : undefined;
    if (typeof pos !== "number" || pos < 0 || pos >= stampArr.length || ACTIVE_RULES[pos] !== rule) {
      ACTIVE_RULE_POS_STATE.count = n;
      return false;
    }
    if (stampArr[pos] !== stamp) {
      stampArr[pos] = stamp;
      ACTIVE_RULE_POS_SCRATCH[n] = pos;
      n += 1;
    }
  }
  ACTIVE_RULE_POS_STATE.count = n;
  return true;
}

// CASC-1 候选合并快路径（默认关，仅 __typoraDisableCascadeRuleFastpath === false 显式开启；未设或 =true 均走上方基线）：
// 去重后的 position 为互不相同的整数（每个数组下标只写一次），故整数升序排序即与基线 (posA-posB) 比较器逐元素同序、零平局歧义。
export function candidateRulesForNode(node) {
  if (!cascadeRuleFastpathEnabled()) return candidateRulesForNodeBaseline(node);
  const tag = String(node.tagName || "").toLowerCase();
  const id = node.id || "";
  const classSize = node._classes ? node._classes.size : 0;
  const cached = RULE_CANDIDATE_CACHE.get(node);
  if (cached && cached.version === ACTIVE_RULES_VERSION && cached.id === id
    && cached.tag === tag && cached.classSize === classSize) {
    return cached.rules;
  }
  const index = ACTIVE_RULE_INDEX;
  let stampArr = ACTIVE_RULE_POS_STAMP;
  if (stampArr.length < ACTIVE_RULES.length) {
    stampArr = new Int32Array(ACTIVE_RULES.length);
    ACTIVE_RULE_POS_STAMP = stampArr;
    candidateRuleStamp = 0;
  }
  candidateRuleStamp += 1;
  if (candidateRuleStamp >= 0x3fffffff) { stampArr.fill(0); candidateRuleStamp = 1; }
  const stamp = candidateRuleStamp;
  ACTIVE_RULE_POS_STATE.count = 0;

  const okUniversal = appendBucketPositionsToScratch(index.universal, stamp, stampArr);
  const okId = okUniversal && !(node.id && !appendBucketPositionsToScratch(index.byId.get(node.id), stamp, stampArr));
  let okClasses = okId;
  if (okClasses && node._classes && node._classes.size) {
    for (const name of node._classes) {
      if (!appendBucketPositionsToScratch(index.byClass.get(name), stamp, stampArr)) { okClasses = false; break; }
    }
  }
  const okTag = okClasses && !(tag && !appendBucketPositionsToScratch(index.byTag.get(tag), stamp, stampArr));
  if (!okTag) return candidateRulesForNodeBaseline(node);

  const n = ACTIVE_RULE_POS_STATE.count;
  const buf = ACTIVE_RULE_POS_SCRATCH;
  // 原地插入排序整数 position：候选通常数十条以内，零排序临时分配
  for (let i = 1; i < n; i += 1) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) { buf[j + 1] = buf[j]; j -= 1; }
    buf[j + 1] = v;
  }
  const out = new Array(n);
  for (let k = 0; k < n; k += 1) out[k] = ACTIVE_RULES[buf[k]];
  RULE_CANDIDATE_CACHE.set(node, { version: ACTIVE_RULES_VERSION, id, tag, classSize, rules: out });
  return out;
}

/**
 * 容器查询的尺寸登记：节点 → 上一趟版式量到的边框盒尺寸。
 * 级联在排版之前跑，容器尺寸只能来自上一趟结果；boot 的后端循环在尺寸变化时
 * 失效全树计算样式并重排（见 rust-backend 的 afterLayout 回调），两趟内收敛。
 */
const CONTAINER_SIZES = new Map();

export function setContainerSize(node, width, height) {
  const prev = CONTAINER_SIZES.get(node);
  const next = { width: Number(width) || 0, height: Number(height) || 0 };
  CONTAINER_SIZES.set(node, next);
  const changed = !prev || Math.abs(prev.width - next.width) > 0.01 || Math.abs(prev.height - next.height) > 0.01;
  if (changed && node) recordStyleMutation(node, 'container-size', 'subtree');
  return changed;
}

function containerQueryLength(value) {
  const text = String(value || "").trim();
  if (text.endsWith("%")) return null;
  const em = /^(-?[\d.]+)(em|rem)$/.exec(text);
  if (em) return Number.parseFloat(em[1]) * 16;
  const n = Number.parseFloat(text);
  return Number.isFinite(n) ? n : null;
}

function containerRuleMatches(node, condition, rules, variables) {
  for (let ancestor = node.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = ancestor._computed || resolveComputedStyle(ancestor, rules, variables);
    const type = String(style.containerType || "normal").trim().toLowerCase();
    if (type !== "size" && type !== "inline-size") continue;
    if (condition.name) {
      const names = String(style.containerName || "").trim().split(/\s+/).filter(Boolean);
      if (!names.includes(condition.name)) continue;
    }
    const size = CONTAINER_SIZES.get(ancestor);
    if (!size) return false;
    for (const cond of condition.conditions || []) {
      const limit = containerQueryLength(cond.value);
      if (limit == null) return false;
      if (cond.feature === "min-width") { if (!(size.width >= limit)) return false; }
      else if (cond.feature === "max-width") { if (!(size.width <= limit)) return false; }
      else if (cond.feature === "width") { if (!(size.width === limit)) return false; }
      else if (cond.feature === "min-height") { if (type !== "size" || !(size.height >= limit)) return false; }
      else if (cond.feature === "max-height") { if (type !== "size" || !(size.height <= limit)) return false; }
      else if (cond.feature === "height") { if (type !== "size" || !(size.height === limit)) return false; }
      else return false;
    }
    return true;
  }
  return false;
}

/**
 * Does this element itself set `property` (inline or through a matching rule)?
 *
 * A relative computed value ('.08em') is only the element's own when it declares
 * it; otherwise it came from an ancestor whose font size is the right base.
 */
export function declaresProperty(node, property) {
  if (!node || node.nodeType !== 1) return false;
  const own = node.style ? node.style[property] : undefined;
  if (own != null && own !== '') return true;
  for (const rule of ACTIVE_RULES) {
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (!rule.style || rule.style[property] == null || rule.style[property] === '') continue;
    if (matches(node, rule.selector)) return true;
  }
  return false;
}

/** Defaults for element-scoped custom properties, from the :root block. */
let ACTIVE_VAR_DEFAULTS = {};
let ACTIVE_VAR_DEFAULTS_COUNT = 0;
let ACTIVE_VAR_DEFAULTS_VERSION = 0;
const VARS_DEFAULTS_VERSION = new WeakMap();

export function setActiveVariables(vars) {
  ACTIVE_VAR_DEFAULTS = vars && typeof vars === 'object' ? { ...vars } : {};
  ACTIVE_VAR_DEFAULTS_COUNT = Object.keys(ACTIVE_VAR_DEFAULTS).length;
  ACTIVE_VAR_DEFAULTS_VERSION += 1;
  refreshLayoutVarDependencies();
  invalidatePseudoSyncAll();
}

/**
 * Substitute var() with the element's own variables.
 *
 * The compiler keeps a custom property as var() when it is declared more than
 * once, because the winner is the element's: `.override { --accent: green }`
 * restyles that subtree only. Everything else was resolved at build time.
 */
function substituteVars(value, vars, depth = 0) {
  if (depth > 6 || typeof value !== 'string' || !value.includes('var(')) return value;
  const next = value.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^()]*(?:\([^()]*\)[^()]*)*))?\)/g, (whole, name, fallback) => {
    const found = vars[name];
    if (found != null) return found;
    return fallback == null ? '' : fallback.trim();
  });
  return next === value ? next : substituteVars(next, vars, depth + 1);
}

// Compile-time shorthands normally expand to the longhands layout/paint read.
// A var()-bearing declaration is kept raw for runtime substitution, so border
// shorthands must be expanded here after the variables are known; otherwise
// borderTopWidth stays 0 and every bordered box is 2px small (and rule order
// must be preserved, so this happens while applying each matched rule).
const RUNTIME_BORDER_SIDES = { borderTop: 'Top', borderRight: 'Right', borderBottom: 'Bottom', borderLeft: 'Left' };
const RUNTIME_BORDER_SIDE_NAMES = ['Top', 'Right', 'Bottom', 'Left'];

const RUNTIME_SHORTHAND_KEYS = new Set([
  'border', ...Object.keys(RUNTIME_BORDER_SIDES), 'borderWidth', 'borderColor', 'borderStyle',
  'padding', 'margin', 'inset', 'gap', 'gridGap',
  'placeItems', 'placeContent', 'placeSelf',
  'flex', 'flexFlow', 'gridColumn', 'gridRow', 'gridArea', 'font'
]);
const RUNTIME_CSS_WIDE = /^(inherit|initial|unset|revert|revert-layer)$/i;
const RUNTIME_BOX_SIDES = [['top', 'Top'], ['right', 'Right'], ['bottom', 'Bottom'], ['left', 'Left']];

function applyRuntimeBorder(computed, key, text) {
  const parsed = parseBorderShorthand(text, {});
  const width = parsed.width;
  const color = parsed.color;
  const style = parsed.style;
  const keys = [];
  const set = (name, value) => { computed[name] = value; keys.push(name); };
  if (key === 'border') {
    set('borderWidth', width);
    set('borderColor', color);
    set('borderStyle', style);
    for (const side of RUNTIME_BORDER_SIDE_NAMES) {
      set('border' + side + 'Width', width);
      set('border' + side + 'Color', color);
      set('border' + side + 'Style', style);
    }
  } else {
    const side = RUNTIME_BORDER_SIDES[key];
    set('border' + side + 'Width', width);
    set('border' + side + 'Color', color);
    set('border' + side + 'Style', style);
  }
  return keys;
}

/** Expand var()-bearing shorthands to the longhands layout and text read. */
function applyRuntimeShorthand(computed, key, text, context = null) {
  const whole = String(text == null ? '' : text).trim();
  if (!whole || RUNTIME_CSS_WIDE.test(whole)) return null;
  if (key === 'border' || RUNTIME_BORDER_SIDES[key]) return applyRuntimeBorder(computed, key, whole);
  const keys = [];
  const set = (name, value) => { computed[name] = value; keys.push(name); };
  if (key === 'borderColor' || key === 'borderWidth' || key === 'borderStyle') {
    // CSS border-color/width/style 的 1–4 值按上右下左展开到四条边（与编译期
    // applyDeclaration 对齐）。只写 computed[key] 会让后出现的 var() 长写压不过
    // 早先 border 简写展开出的边属性：.help-card 的 border-color 因此仍读旧 --line。
    const suffix = key.slice('border'.length);
    const raw = splitTopLevel(whole, ' ').filter(Boolean);
    const values = raw.length ? raw : [whole];
    const mapped = [values[0], values[1] ?? values[0], values[2] ?? values[0], values[3] ?? values[1] ?? values[0]];
    const sides = ['Top', 'Right', 'Bottom', 'Left'];
    const pick = suffix === 'Width' ? (part) => coerceLength(part, {}) : (part) => part;
    for (let i = 0; i < sides.length; i += 1) set('border' + sides[i] + suffix, pick(mapped[i]));
    set(key, pick(mapped[0]));
    return keys;
  }
  if (key === 'padding' || key === 'margin') {
    const box = parseBox(whole, coerceLength, {});
    if (!box) return null;
    computed[key] = { top: box.top, right: box.right, bottom: box.bottom, left: box.left };
    keys.push(key);
    for (const [side, name] of RUNTIME_BOX_SIDES) set(key + name, box[side]);
    return keys;
  }
  if (key === 'inset') {
    const box = parseBox(whole, coerceLength, {});
    if (!box) return null;
    for (const [side, name] of RUNTIME_BOX_SIDES) set(side, box[side]);
    return keys;
  }
  if (key === 'gap' || key === 'gridGap') {
    const parts = splitTopLevel(whole, ' ').filter(Boolean);
    if (!parts.length) return null;
    set('rowGap', coerceLength(parts[0], {}));
    set('columnGap', coerceLength(parts[1] != null ? parts[1] : parts[0], {}));
    return keys;
  }
  if (key === 'placeItems' || key === 'placeContent' || key === 'placeSelf') {
    const parts = splitTopLevel(whole, ' ').filter(Boolean);
    if (!parts.length) return null;
    const first = parts[0];
    const second = parts[1] != null ? parts[1] : first;
    if (key === 'placeItems') { set('alignItems', first); set('justifyItems', second); }
    else if (key === 'placeContent') { set('alignContent', first); set('justifyContent', second); }
    else { set('alignSelf', first); set('justifySelf', second); }
    return keys;
  }
  if (key === 'flex') {
    const lower = whole.toLowerCase();
    if (lower === 'none' || lower === 'auto' || lower === 'initial') {
      set('flex', lower);
      set('flexGrow', lower === 'auto' ? 1 : 0);
      set('flexShrink', lower === 'none' ? 0 : 1);
      set('flexBasis', 'auto');
      return keys;
    }
    const parts = splitTopLevel(whole, ' ').filter(Boolean);
    const grow = parts[0] != null ? coerceNumber(parts[0]) : 0;
    const shrink = parts[1] != null ? coerceNumber(parts[1]) : 1;
    // Omitted basis in the flex shorthand is 0% per CSS Flexbox 7.1.1; numeric 0
    // turns into "0px" in styleFor and collapses auto-height column items (PAT-06).
    const basis = parts[2] != null ? coerceLength(parts[2], {}) : '0%';
    set('flex', typeof grow === 'number' ? grow : coerceLength(whole, {}));
    set('flexGrow', grow);
    set('flexShrink', shrink);
    set('flexBasis', basis);
    return keys;
  }
  if (key === 'flexFlow') {
    const parts = splitTopLevel(whole, ' ').filter(Boolean);
    if (!parts.length) return null;
    for (const part of parts) {
      if (/wrap/.test(part)) set('flexWrap', part);
      else set('flexDirection', part);
    }
    return keys;
  }
  if (key === 'gridColumn' || key === 'gridRow') {
    const parts = splitTopLevel(whole, '/').map((part) => part.trim()).filter(Boolean);
    set(key, whole);
    if (parts.length) set(key + 'Start', parts[0]);
    set(key + 'End', parts.length > 1 ? parts[1] : 'auto');
    return keys;
  }
  if (key === 'gridArea') {
    const parts = whole.split('/').map((part) => part.trim());
    const rowStart = parts[0] && parts[0] !== '' ? parts[0] : 'auto';
    const colStart = parts[1] && parts[1] !== '' ? parts[1] : rowStart;
    const rowEnd = parts[2] && parts[2] !== '' ? parts[2] : rowStart;
    const colEnd = parts[3] && parts[3] !== '' ? parts[3] : colStart;
    set('gridRowStart', rowStart);
    set('gridColumnStart', colStart);
    set('gridRowEnd', rowEnd);
    set('gridColumnEnd', colEnd);
    return keys;
  }
  if (key === 'font') {
    const parsed = parseFontShorthand(whole, context || undefined);
    if (!parsed) return null;
    set('font', whole);
    set('fontStyle', parsed.fontStyle);
    set('fontWeight', parsed.fontWeight);
    set('fontSize', parsed.fontSize);
    set('fontFamily', parsed.fontFamily);
    set('lineHeight', parsed.lineHeight != null ? parsed.lineHeight : 'normal');
    return keys;
  }
  return null;
}

/**
 * Re-apply the build-time value structure after runtime var() substitution.
 *
 * A var()-bearing declaration is stored raw so the element's variables win at
 * runtime, which also skips compile-time resolveColorMix / parseBackground /
 * parseShadowLayers. Substituting alone leaves paint tokens like
 * "radial-gradient(...), #fff3dc" or "0 0 18px color-mix(...)" as opaque
 * strings, so the painter drops the colour layer or reads weighting numbers as
 * shadow lengths. Mirror applyDeclaration once the variables are known.
 * Rollback switch: globalThis.__typoraDisableRuntimeVarRestructure = true
 * restores the legacy raw-string behaviour without a rebuild.
 */
function restructureRuntimeValue(computed, key, text) {
  if (key === 'background' || key === 'backgroundImage') {
    const parsed = parseBackground(text);
    computed[key] = parsed || text;
    return;
  }
  if (key === 'boxShadow') {
    const layers = parseShadowLayers(text);
    computed.boxShadow = layers[0] || parseShadow('none');
    computed.boxShadowLayers = layers;
    return;
  }
  if (key === 'textShadow') {
    computed.textShadow = parseShadow(text);
    return;
  }
  computed[key] = text;
}

/** Every value of a computed style, with var() resolved for this element. */
function applyElementVariables(computed, vars) {
  const legacyRaw = typeof globalThis !== 'undefined' && globalThis.__typoraDisableRuntimeVarRestructure === true;
  for (const key of Object.keys(computed)) {
    const value = computed[key];
    if (typeof value === 'string') {
      if (!value.includes('var(')) continue;
      const next = substituteVars(value, vars);
      if (legacyRaw) computed[key] = next;
      else restructureRuntimeValue(computed, key, resolveColorMix(next));
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const inner of Object.keys(value)) {
        const nested = value[inner];
        if (typeof nested === 'string' && nested.includes('var(')) {
          const next = substituteVars(nested, vars);
          value[inner] = legacyRaw ? next : resolveColorMix(next);
        }
      }
    }
  }
}

/** The variables in scope for one element: defaults, ancestors, rules, inline. */
function variablesFor(node, parentComputed, matched, inline) {
  const parentVars = parentComputed && parentComputed._vars;
  let hasOwnVars = false;
  for (const rule of matched) {
    if (!rule.vars) continue;
    for (const _key in rule.vars) { hasOwnVars = true; break; }
    if (hasOwnVars) break;
  }
  if (!hasOwnVars) {
    for (const key in inline) {
      if (key.startsWith('--') && inline[key] != null && inline[key] !== '') { hasOwnVars = true; break; }
    }
  }
  if (parentVars && !hasOwnVars && VARS_DEFAULTS_VERSION.get(parentVars) === ACTIVE_VAR_DEFAULTS_VERSION) {
    return parentVars;
  }
  const vars = { ...ACTIVE_VAR_DEFAULTS };
  if (parentVars) Object.assign(vars, parentVars);
  for (const rule of matched) if (rule.vars) Object.assign(vars, rule.vars);
  for (const key in inline) {
    const value = inline[key];
    if (key.startsWith('--') && value != null && value !== '') vars[key] = String(value);
  }
  VARS_DEFAULTS_VERSION.set(vars, ACTIVE_VAR_DEFAULTS_VERSION);
  return vars;
}
/**
 * 类名 → 是否可能改变几何。hover/active 这类只改绘制属性，切类时不必重排；
 * 这条表在 boot 装规则时算一次，切类时只查 Set，不再解析整份计算样式。
 */
let LAYOUT_CLASSES = new Set();
let ATTRIBUTE_NAMES = new Set();
/** 运行时文本度量钩子：同宽文本可跳过重排（由 boot 注入 measure）。 */
let textWidthHook = null;
export function setTextWidthHook(fn) { textWidthHook = typeof fn === 'function' ? fn : null; }
function rebuildLayoutClasses() {
  const set = new Set();
  const attributes = new Set();
  for (const rule of ACTIVE_RULES) {
    const style = rule.style || {};
    if (!Object.keys(style).some((key) => ACTIVE_LAYOUT_PROPS.has(key))) continue;
    for (const match of String(rule.selector || '').matchAll(/\.([A-Za-z0-9_-]+)/g)) set.add(match[1]);
  }
  for (const rule of ACTIVE_RULES) {
    for (const match of String(rule.selector || '').matchAll(/\[([^\]]+)\]/g)) {
      const name = match[1].trim().split(/[~^$*|=\s]/)[0];
      if (name) attributes.add(name);
    }
    for (const match of JSON.stringify(rule.style || {}).matchAll(/attr\(\s*([\w-]+)/g)) attributes.add(match[1]);
  }
  // 这些属性参与伪类 / 命中测试 / 表单状态，不能因为选择器没写 [attr] 就跳过。
  for (const name of ['disabled', 'checked', 'hidden', 'selected', 'readonly', 'required', 'aria-disabled', 'aria-checked', 'role']) attributes.add(name);
  LAYOUT_CLASSES = set;
  ATTRIBUTE_NAMES = attributes;
}
// Structural DOM mutations only invalidate cached computed styles for rules whose
// match can depend on child order/type presence. Appending at the end cannot change
// :first-child/:nth-child of existing siblings, so it only needs the narrower set
// below (:empty/:has change on the parent; :last-child/:only-child/:nth-last-* on
// existing children). Games without these selectors skip the full-subtree cascade
// reset when appending/removing tiles, which also keeps layout delta signatures stable.
// Selectors that can observe anything beyond the element itself:
//  - broad structural: :has/:empty (parent/ancestors), :last-child/:only-child/:nth-*
//    and :*-of-type (existing siblings change match on any insertion/removal), + / ~;
//  - :first-child alone is special: appending at the end never changes existing
//    first-child matches, and insertion/removal only invalidates the old/new first child.
const BROAD_STRUCTURAL_SELECTOR_RE = /:has\(|:empty|:last-child|:only-child|:nth-child|:nth-last-child|:first-of-type|:last-of-type|:only-of-type|:nth-of-type|:nth-last-of-type|[+~]/;
const FIRST_CHILD_SELECTOR_RE = /:first-child/;
// A class/attribute/id change on a node only needs to invalidate ancestors/siblings when a
// selector can observe descendants or siblings (:has, +, ~). Child-position pseudos
// (:first-child etc.) depend on tree shape, not on another node's class.
const STYLE_CHANGE_ANCESTOR_SELECTOR_RE = /:has\(|[+~]/;
let STRUCTURE_INVALIDATES_COMPUTED = false;
let APPEND_INVALIDATES_COMPUTED = false;
let FIRST_CHILD_ONLY_STRUCTURE = false;
let STYLE_CHANGE_INVALIDATES_ANCESTORS = false;
// 只有 :empty/:has/::first-letter/::first-line 这类选择器会观察文本内容；没有它们时，
// 同宽 textContent 快路径可以保留 _computed（否则每次数字更新都重算整份样式）。
let TEXT_CONTENT_INVALIDATES_COMPUTED = true;
function refreshStructuralInvalidation() {
  const selectors = [...ACTIVE_RULES, ...ACTIVE_PSEUDO_RULES].map((rule) => String((rule && rule.selector) || ""));
  const broad = selectors.some((selector) => BROAD_STRUCTURAL_SELECTOR_RE.test(selector));
  const first = selectors.some((selector) => FIRST_CHILD_SELECTOR_RE.test(selector));
  STRUCTURE_INVALIDATES_COMPUTED = broad || first;
  APPEND_INVALIDATES_COMPUTED = broad;
  FIRST_CHILD_ONLY_STRUCTURE = !broad && first;
  STYLE_CHANGE_INVALIDATES_ANCESTORS = selectors.some((selector) => STYLE_CHANGE_ANCESTOR_SELECTOR_RE.test(selector));
  FOCUS_AFFECTS_ANCESTORS = selectors.some((selector) => FOCUS_ANCESTOR_SELECTOR_RE.test(selector));
  FOCUS_AFFECTS_LAYOUT = [...ACTIVE_RULES, ...ACTIVE_PSEUDO_RULES].some((rule) => {
    if (!rule || !rule.style) return false;
    if (!FOCUS_SELECTOR_RE.test(String(rule.selector || ''))) return false;
    return Object.keys(rule.style).some((key) => ACTIVE_LAYOUT_PROPS.has(stylePropKey(key)));
  });
  TEXT_CONTENT_INVALIDATES_COMPUTED = selectors.some((selector) => /:empty|:has\(|::first-letter|::first-line/.test(selector));
  refreshLayoutVarDependencies();
}

// 类变化 → 可能受影响的「后代主体选择器」索引。仅在无 :has/+~ 规则时启用精确失效：
// 切换祖先类只会影响匹配这些主体选择器的后代，其余后代的级联输入未变。
let CLASS_ANCESTOR_RULES = new Map();
let CLASS_ANCESTOR_WILDCARD = false;
let CLASS_ANCESTOR_READY = false;
function rebuildClassDependencies() {
  const map = new Map();
  let wildcard = false;
  const add = (cls, subject) => {
    let list = map.get(cls);
    if (!list) { list = []; map.set(cls, list); }
    list.push(subject);
  };
  for (const rule of [...ACTIVE_RULES, ...ACTIVE_PSEUDO_RULES]) {
    if (!rule) continue;
    const selector = String(rule.selector || '');
    if (!selector) continue;
    if (/\[class\b/i.test(selector)) { wildcard = true; break; }
    for (const part of splitSelectorList(selector)) {
      const complex = tokenizeComplex(part);
      if (complex.length < 2) continue;
      const subjectText = complex[complex.length - 1].text;
      const pseudoArgs = subjectText.match(/\([^)]*\)/g);
      if (pseudoArgs && pseudoArgs.some((arg) => /[\s>+~]/.test(arg))) { wildcard = true; break; }
      for (let index = 0; index < complex.length - 1; index += 1) {
        const tokens = complex[index].text.match(/\.([A-Za-z0-9_-]+)/g);
        if (!tokens) continue;
        for (const token of tokens) add(token.slice(1), subjectText);
      }
    }
    if (wildcard) break;
  }
  const dedup = new Map();
  for (const [cls, list] of map) dedup.set(cls, [...new Set(list)]);
  CLASS_ANCESTOR_RULES = dedup;
  CLASS_ANCESTOR_WILDCARD = wildcard;
  CLASS_ANCESTOR_READY = true;
}
function firstElementChildOfElement(node) {
  for (const child of node._children || []) {
    if (child && child.nodeType === 1 && !child._pseudo) return child;
  }
  return null;
}

export function setActiveRules(rules) {
  ACTIVE_RULES = Array.isArray(rules) ? rules : [];
  rebuildLayoutClasses();
  refreshStructuralInvalidation();
  refreshActiveRuleIndex();
  rebuildClassDependencies();
  refreshPseudoSyncPlan();
  invalidatePseudoSyncAll();
}

/** `::before` / `::after` / `::first-line` rules, produced by the same compile pass as the cascade. */
let ACTIVE_PSEUDO_RULES = [];
let ACTIVE_FIRST_LINE_RULES = [];
let FIRST_LINE_RULES_VERSION = 0;

// P99 syncPseudo 增量状态：伪规则变更用版本号整体失效；DOM 变更只登记受影响元素/子树。
// 规则未变且无脏集合时 O(1) 跳过；结构/上下文选择器按命中范围失效；容器查询等无法局部判定的路径保持全量。
let PSEUDO_RULES_REV = 0;
let PSEUDO_SYNC_ACTIVE = 0;
let PSEUDO_SYNC_STATE_COUNT = 0;
const PSEUDO_SYNC_STATES = new WeakMap();
let PSEUDO_SYNC_PLAN = {
  active: false,
  unsafe: false,
  attr: false,
  text: false,
  focus: false,
  structural: false,
  sibling: false,
  has: false,
  ancestorClasses: new Set(),
  subjectClasses: new Set(),
  subjectClassWildcard: false,
  ancestorWildcard: false,
  ancestorAttr: false
};

function invalidatePseudoSyncAll() {
  PSEUDO_RULES_REV += 1;
}

function refreshPseudoSyncPlan() {
  const plan = {
    active: false,
    unsafe: false,
    attr: false,
    text: false,
    focus: false,
    structural: false,
    sibling: false,
    has: false,
    ancestorClasses: new Set(),
    subjectClasses: new Set(),
    subjectClassWildcard: false,
    ancestorWildcard: false,
    ancestorAttr: false
  };
  const rules = (ACTIVE_PSEUDO_RULES || []).filter((rule) => rule && (rule.pseudo === '::before' || rule.pseudo === '::after'));
  plan.active = rules.length > 0;
  for (const rule of rules) {
    if (rule.container) plan.unsafe = true;
    if (rule.content && rule.content.type === 'attr') plan.attr = true;
    const selector = String(rule.selector || '');
    if (!selector) continue;
    if (/[#\[]|:(?:disabled|enabled|checked)(?![A-Za-z-])/.test(selector)) plan.attr = true;
    if (/:has\(/.test(selector)) {
      plan.has = true;
      plan.text = true;
    }
    if (/:empty(?![A-Za-z-])/.test(selector)) plan.text = true;
    if (/:focus(?:-visible|-within)?(?![A-Za-z-])/.test(selector)) plan.focus = true;
    if (/[+~]/.test(selector)) plan.sibling = true;
    if (/:empty(?![A-Za-z-])|:first-child(?![A-Za-z-])|:last-child(?![A-Za-z-])|:only-child(?![A-Za-z-])|:nth-(?:last-)?child\(|:first-of-type(?![A-Za-z-])|:last-of-type(?![A-Za-z-])|:only-of-type(?![A-Za-z-])|:nth-(?:last-)?of-type\(/.test(selector)) {
      plan.structural = true;
    }
    if (/:(?:is|where|not|has)\([^)]*[\s>+~][^)]*\)/.test(selector)) {
      plan.ancestorWildcard = true;
      plan.ancestorAttr = true;
    }
    for (const part of splitSelectorList(selector)) {
      const complex = tokenizeComplex(part);
      if (!complex || !complex.length) continue;
      const subject = complex[complex.length - 1].text;
      if (/\[class\b/i.test(subject)) plan.subjectClassWildcard = true;
      for (const token of subject.match(/\.([A-Za-z0-9_-]+)/g) || []) {
        plan.subjectClasses.add(token.slice(1));
      }
      if (/:hover(?![A-Za-z-])/.test(subject)) plan.subjectClasses.add('hover');
      if (/:active(?![A-Za-z-])/.test(subject)) plan.subjectClasses.add('pressed');
      for (let index = 0; index < complex.length - 1; index += 1) {
        const compound = complex[index].text;
        if (/\[class\b/i.test(compound)) plan.ancestorWildcard = true;
        for (const token of compound.match(/\.([A-Za-z0-9_-]+)/g) || []) {
          plan.ancestorClasses.add(token.slice(1));
        }
        if (/:hover(?![A-Za-z-])/.test(compound)) plan.ancestorClasses.add('hover');
        if (/:active(?![A-Za-z-])/.test(compound)) plan.ancestorClasses.add('pressed');
        if (/[#\[]|:(?:disabled|enabled|checked|focus|focus-visible|focus-within)(?![A-Za-z-])/.test(compound)) {
          plan.ancestorAttr = true;
        }
      }
    }
  }
  PSEUDO_SYNC_PLAN = plan;
}

function pseudoStatesAlong(node, visitor) {
  let cursor = node;
  let guard = 0;
  while (cursor && guard++ < 100000) {
    const state = PSEUDO_SYNC_STATES.get(cursor);
    if (state) visitor(state);
    cursor = cursor.parentElement || null;
  }
}

function markPseudoFull(node) {
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  pseudoStatesAlong(node, (state) => { state.full = true; });
}

function notePseudoTextMutation(node) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_PLAN.text || !PSEUDO_SYNC_STATE_COUNT) return;
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  const plan = PSEUDO_SYNC_PLAN;
  pseudoStatesAlong(node, (state) => {
    if (plan.has || plan.ancestorWildcard) { state.full = true; return; }
    if (plan.sibling) { state.subtrees.add(node.parentElement || node); return; }
    if (plan.structural) { state.subtrees.add(node); return; }
    state.nodes.add(node);
  });
}

function notePseudoStructureMutation(parent, child, op) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_STATE_COUNT) return;
  const plan = PSEUDO_SYNC_PLAN;
  const full = plan.has || plan.ancestorWildcard;
  const parentNode = parent && parent.nodeType === 1 && !parent._pseudo ? parent : null;
  const childNode = child && child.nodeType === 1 && !child._pseudo ? child : null;
  const childPseudo = !!(child && child._pseudo);
  if (!full && !childPseudo && op !== 'insert' && !plan.structural && !plan.sibling) return;
  const mark = (state) => {
    if (full) { state.full = true; return; }
    if (childPseudo) { if (parentNode) state.nodes.add(parentNode); return; }
    if (plan.structural || plan.sibling) {
      if (parentNode) state.subtrees.add(parentNode.parentElement || parentNode);
      else if (childNode) state.subtrees.add(childNode);
      return;
    }
    if (op === 'insert' && childNode) state.subtrees.add(childNode);
  };
  if (op === 'insert' && childNode) pseudoStatesAlong(childNode, mark);
  else if (parentNode) pseudoStatesAlong(parentNode, mark);
}

function notePseudoClassChange(node, changedClasses) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_STATE_COUNT) return;
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  const classes = Array.isArray(changedClasses) ? changedClasses : [];
  if (!classes.length) return;
  const plan = PSEUDO_SYNC_PLAN;
  const wildcard = plan.has || plan.ancestorWildcard;
  let touchedSubject = plan.subjectClassWildcard;
  if (!touchedSubject) {
    for (const cls of classes) {
      if (plan.subjectClasses.has(String(cls))) { touchedSubject = true; break; }
    }
  }
  let touchedAncestor = false;
  for (const cls of classes) {
    if (plan.ancestorClasses.has(String(cls))) { touchedAncestor = true; break; }
  }
  if (!wildcard && !touchedSubject && !touchedAncestor) return;
  pseudoStatesAlong(node, (state) => {
    if (wildcard) { state.full = true; return; }
    if (plan.sibling && touchedAncestor) { state.subtrees.add(node.parentElement || node); return; }
    if (touchedAncestor) state.subtrees.add(node);
    else state.nodes.add(node);
  });
}

function notePseudoAttrChange(node) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_PLAN.attr || !PSEUDO_SYNC_STATE_COUNT) return;
  if (!node || node.nodeType !== 1 || node._pseudo) return;
  const plan = PSEUDO_SYNC_PLAN;
  pseudoStatesAlong(node, (state) => {
    if (plan.has || plan.ancestorWildcard) { state.full = true; return; }
    state.nodes.add(node);
    if (plan.sibling) state.subtrees.add(node.parentElement || node);
    else if (plan.ancestorAttr) state.subtrees.add(node);
  });
}

function notePseudoFocusChange(node) {
  if (PSEUDO_SYNC_ACTIVE || !PSEUDO_SYNC_PLAN.active || !PSEUDO_SYNC_PLAN.focus || !PSEUDO_SYNC_STATE_COUNT) return;
  markPseudoFull(node);
}

export function setActivePseudoRules(rules) {
  ACTIVE_PSEUDO_RULES = Array.isArray(rules) ? rules : [];
  ACTIVE_FIRST_LINE_RULES = ACTIVE_PSEUDO_RULES.filter((rule) => rule && rule.pseudo === '::first-line');
  FIRST_LINE_RULES_VERSION += 1;
  refreshStructuralInvalidation();
  rebuildClassDependencies();
  refreshPseudoSyncPlan();
  invalidatePseudoSyncAll();
}

/**
 * ::first-line 的计算样式：基础计算样式 + 命中的首行规则（按级联排序合并）。
 * 没有任何首行规则命中时返回 null，调用方据此走无首行样式的快路径。
 */
export function firstLineStyleOf(node) {
  if (!node || node.nodeType === 3 || !ACTIVE_FIRST_LINE_RULES.length) return null;
  const base = baseLayoutStyleOf(node);
  if (node._firstLineBase === base
    && node._firstLineVersion === FIRST_LINE_RULES_VERSION
    && node._firstLineComputed !== undefined) {
    return node._firstLineComputed;
  }
  const matched = [];
  for (const rule of ACTIVE_FIRST_LINE_RULES) {
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (rule.container && !containerRuleMatches(node, rule.container, ACTIVE_RULES, {})) continue;
    if (!matches(node, rule.selector)) continue;
    matched.push(cascadeOrder(rule));
  }
  let computed = null;
  if (matched.length) {
    matched.sort(compareCascade);
    computed = { ...base };
    for (const rule of matched) {
      if (!rule.style) continue;
      for (const key of Object.keys(rule.style)) computed[key] = rule.style[key];
    }
  }
  node._firstLineBase = base;
  node._firstLineVersion = FIRST_LINE_RULES_VERSION;
  node._firstLineComputed = computed;
  return computed;
}

/**
 * Materialise `::before` / `::after` as real child boxes.
 *
 * The cascade already knew these rules (getComputedStyle(el, ::before) worked),
 * but nothing built a box: every decorative bar, dot and badge was missing while
 * the rest of the page matched. A pseudo element *is* a child box in CSS, so the
 * layout engine gets one instead of the painter owning a second tree.
 *
 * Runs at the start of every layout pass: adding or dropping a class changes
 * which rules match, so the decision is re-made and only the tree diff is applied.
 */
function visitPseudoElements(root) {
  const visit = (node) => {
    if (!node || node.nodeType !== 1) return;
    if (!node._pseudo) {
      syncPseudo(node, '::before');
      syncPseudo(node, '::after');
    }
    for (const child of node._children.slice()) visit(child);
  };
  visit(root);
}

export function syncPseudoElements(root) {
  if (!ACTIVE_PSEUDO_RULES.length || !root) return root;
  if (globalThis.__typoraDisableSyncPseudoIncremental === true) {
    PSEUDO_SYNC_ACTIVE += 1;
    try { visitPseudoElements(root); } finally { PSEUDO_SYNC_ACTIVE -= 1; }
    invalidatePseudoSyncAll();
    if (PSEUDO_SYNC_STATES.delete(root)) PSEUDO_SYNC_STATE_COUNT = Math.max(0, PSEUDO_SYNC_STATE_COUNT - 1);
    return root;
  }
  if (PSEUDO_SYNC_PLAN.unsafe) {
    PSEUDO_SYNC_ACTIVE += 1;
    try { visitPseudoElements(root); } finally { PSEUDO_SYNC_ACTIVE -= 1; }
    return root;
  }
  let state = PSEUDO_SYNC_STATES.get(root);
  if (!state) {
    state = { rev: -1, synced: false, full: false, nodes: new Set(), subtrees: new Set() };
    PSEUDO_SYNC_STATES.set(root, state);
    PSEUDO_SYNC_STATE_COUNT += 1;
  }
  if (!state.synced || state.full || state.rev !== PSEUDO_RULES_REV) {
    PSEUDO_SYNC_ACTIVE += 1;
    try { visitPseudoElements(root); } finally { PSEUDO_SYNC_ACTIVE -= 1; }
    state.synced = true;
    state.full = false;
    state.rev = PSEUDO_RULES_REV;
    state.nodes.clear();
    state.subtrees.clear();
    return root;
  }
  if (!state.nodes.size && !state.subtrees.size) return root;
  const nodes = state.nodes;
  const subtrees = state.subtrees;
  PSEUDO_SYNC_ACTIVE += 1;
  try {
    const walk = (node, inheritedDirty) => {
      if (!node || node.nodeType !== 1) return;
      const inSubtree = inheritedDirty || subtrees.has(node);
      if (!node._pseudo && (inSubtree || nodes.has(node))) {
        syncPseudo(node, '::before');
        syncPseudo(node, '::after');
      }
      for (const child of node._children.slice()) walk(child, inSubtree);
    };
    walk(root, false);
  } finally {
    PSEUDO_SYNC_ACTIVE -= 1;
    state.nodes.clear();
    state.subtrees.clear();
  }
  return root;
}

/** The text a pseudo box renders, from its `content` value. */
function pseudoText(host, content) {
  if (!content) return '';
  if (content.type === 'string') return String(content.value == null ? '' : content.value);
  if (content.type === 'attr') {
    const value = host.getAttribute ? host.getAttribute(content.value) : null;
    return value == null ? '' : String(value);
  }
  // counter()/counters() need list bookkeeping the layout does not do yet.
  return '';
}

/**
 * Put a pseudo box's generated text in a #text child.
 *
 * Text stored on the element itself (`_text`) is painted by a different path:
 * the element path has no line baseline and puts the *baseline* at the box top,
 * so a generated star rose a whole line. A #text child goes through the same
 * fragment/baseline pipeline as ordinary text.
 */
function setPseudoText(node, text) {
  const run = node._children.find((child) => child.nodeType === 3) || null;
  if (!text) {
    if (run) {
      const index = node._children.indexOf(run);
      if (index >= 0) node._children.splice(index, 1);
      run.parentElement = null;
    }
    return;
  }
  if (run) {
    run._text = text;
    run._computed = null;
    return;
  }
  const created = new UINode('#text');
  created._text = text;
  created.parentElement = node;
  node._children.push(created);
}
/** Create, update or drop one pseudo box of a host. */
function syncPseudo(host, which) {
  const matched = [];
  for (const rule of ACTIVE_PSEUDO_RULES) {
    if (rule.pseudo !== which) continue;
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (!matches(host, rule.selector)) continue;
    matched.push(cascadeOrder(rule));
  }
  const existing = host._children.find((child) => child._pseudo === which) || null;
  if (!matched.length) {
    if (existing) {
      const index = host._children.indexOf(existing);
      if (index >= 0) host._children.splice(index, 1);
      recordStructureMutation(host, existing, 'remove');
      existing.parentElement = null;
      invalidateSelectorCache();
    }
    return;
  }
  matched.sort(compareCascade);
  const style = {};
  let content = null;
  for (const rule of matched) {
    Object.assign(style, rule.style);
    if (rule.content) content = rule.content;
  }
  const generated = !!content && content.type !== 'none';
  if (!generated) {
    if (existing) {
      const index = host._children.indexOf(existing);
      if (index >= 0) host._children.splice(index, 1);
      recordStructureMutation(host, existing, 'remove');
      existing.parentElement = null;
      invalidateSelectorCache();
    }
    return;
  }
  const text = pseudoText(host, content);
  if (existing) {
    // A re-matched rule set updates the box in place; the node identity stays so
    // an animation or a cached measurement does not see a brand new element.
    const styleChanged = JSON.stringify(existing.baseStyle || {}) !== JSON.stringify(style);
    const oldRun = existing._children.find((child) => child.nodeType === 3) || null;
    const textChanged = (oldRun ? oldRun._text : '') !== text;
    if (styleChanged) recordStyleMutation(existing, 'pseudo', 'self');
    existing.baseStyle = style;
    existing._computed = null;
    setPseudoText(existing, text);
    if (textChanged) recordTextMutation(existing);
    return;
  }
  const node = new UINode('span');
  node._pseudo = which;
  node._pseudoHost = host;
  node.baseStyle = style;
  node._computed = null;
  node._computedTouched = true;
  node.parentElement = host;
  if (which === '::before') host._children.unshift(node);
  else host._children.push(node);
  recordStructureMutation(host, node, 'insert');
  invalidateSelectorCache();
  MUTATION_EPOCH += 1;
  setPseudoText(node, text);
}


/**
 * The style layout works from: the resolved cascade, not the flat bag boot
 * wrote. `node.style` only holds what the build-time cascade put there, so a
 * node created at runtime (`innerHTML`) had an empty bag while
 * `getComputedStyle` reported the right values — layout and inspection
 * disagreed on the same element.
 */
export function baseLayoutStyleOf(node) {
  if (!node) return INITIAL_STYLE;
  return node._computed || resolveComputedStyle(node, ACTIVE_RULES);
}

function inheritedAnimatedColorOf(node, style) {
  if (!node || (style && style._inheritsColor === false)) return null;
  for (let cursor = node.parentElement; cursor; cursor = cursor.parentElement) {
    const overlay = cursor._animatedStyle;
    if (overlay && overlay.color != null) {
      const color = String(overlay.color).trim();
      if (color) return color;
    }
    // An ancestor with its own colour stops the inheritance chain before any
    // higher animated-colour ancestor can reach this node.
    if (cursor._computed && cursor._computed._inheritsColor === false) return null;
  }
  return null;
}

export function layoutStyleOf(node) {
  const style = baseLayoutStyleOf(node);
  // Web Animations overlay: the animation module writes paint-only values to
  // node._animatedStyle. Apply them AFTER the cascade, on a fresh object, so
  // the cached _computed stays clean and fill/cancel can undo them cleanly.
  const overlay = node._animatedStyle;
  const hasOverlay = !!(overlay && Object.keys(overlay).length);
  const ownAnimatedColor = hasOverlay && overlay.color != null ? String(overlay.color) : null;
  const inheritedColor = ownAnimatedColor == null ? inheritedAnimatedColorOf(node, style) : null;
  const animatedColor = ownAnimatedColor != null ? ownAnimatedColor : inheritedColor;
  const colorChanged = animatedColor != null && String(animatedColor) !== String(style.color);
  if (!hasOverlay && !inheritedColor) return style;
  // Color is inherited in CSS: an animated ancestor's color reaches every
  // descendant that does not declare its own color. currentColor tokens were
  // substituted against the static cascade color, so re-resolve them for the
  // live animated color before merging this node's own overlay.
  let out = style;
  if (inheritedColor != null && !hasOverlay) {
    if (colorChanged) {
      out = { ...style, color: inheritedColor };
      const raw = style._currentColorRaw;
      if (raw) for (const key of Object.keys(raw)) out[key] = resolveCurrentColor(raw[key], inheritedColor);
    }
    return out;
  }
  // An overlay that repeats the base value (finished/holding animation) must
  // not allocate a fresh style object each frame: callers key WeakMaps on it.
  let overlayChanges = false;
  for (const key of Object.keys(overlay)) {
    if (overlay[key] !== style[key]) { overlayChanges = true; break; }
  }
  if (!colorChanged && !overlayChanges) return style;
  out = { ...style };
  if (colorChanged) {
    out.color = animatedColor;
    const raw = style._currentColorRaw;
    if (raw) for (const key of Object.keys(raw)) out[key] = resolveCurrentColor(raw[key], animatedColor);
  }
  for (const key of Object.keys(overlay)) out[key] = overlay[key];
  return out;
}

/** 真正的布局源（不是 markDirtyAggregate 打到祖先上的聚合标记）。 */
export function hasLayoutSource(node) {
  if (!node) return false;
  if (node.dirty && node.dirty.layout && node._paintSource) return true;
  for (const child of node._children || []) {
    if (hasLayoutSource(child)) return true;
  }
  return false;
}

/** 最近一个脱离文档流的定位祖先（absolute / fixed / sticky）：它的盒子不受兄弟内容变化影响。 */
function positionedAncestorOf(node) {
  for (let cursor = node; cursor; cursor = cursor.parentElement) {
    const position = String(layoutStyleOf(cursor).position || '').trim().toLowerCase();
    if (position === 'fixed' || position === 'absolute' || position === 'sticky') return cursor;
  }
  return null;
}

/** 是否是滚动容器：overflow 的 auto / scroll / overlay。 */
export function isScrollContainer(style) {
  const y = String((style && (style.overflowY || style.overflow)) || 'visible').trim().toLowerCase();
  const x = String((style && (style.overflowX || style.overflow)) || 'visible').trim().toLowerCase();
  return ['auto', 'scroll', 'overlay'].includes(y) || ['auto', 'scroll', 'overlay'].includes(x);
}

/** 祖先滚动偏移之和（不含自身）：把静态 layout 坐标换算到当前视口坐标。 */
export function ancestorScrollOf(node) {
  let x = 0;
  let y = 0;
  for (let parent = node && node.parentElement; parent; parent = parent.parentElement) {
    if (!isScrollContainer(layoutStyleOf(parent))) continue;
    x += Number(parent.data && parent.data.scrollLeft) || 0;
    y += Number(parent.data && parent.data.scrollTop) || 0;
  }
  return { x, y };
}

/** 子树的布局内容范围（不把滚动偏移算进去）。 */
function contentExtent(node, includeSelfBox = true) {
  let right = node.layout.x + node.layout.w;
  let bottom = includeSelfBox ? node.layout.y + node.layout.h : node.layout.y;
  const walk = (current) => {
    for (const child of current._children || []) {
      if (!child || child.nodeType !== 1) continue;
      const style = layoutStyleOf(child);
      if (String(style.display || '').trim() === 'none') continue;
      right = Math.max(right, child.layout.x + child.layout.w);
      bottom = Math.max(bottom, child.layout.y + child.layout.h);
      walk(child);
    }
  };
  walk(node);
  return { right, bottom };
}

// 纯滚动偏移只写 data.scroll*：visualRectOf/stickyTranslationOf 与 scene 的 scrollWorld
// 都在读取/收集时现场读 data.scroll*，无需为此整树重排；标 paint 仍登记 _paintSource 供增量刷新。
// A/B 回退开关每次 setter 调用动态读取 globalThis，不在模块顶层缓存。
function markScrollOffsetDirty(node) {
  node.markDirty(globalThis.__typoraScrollDirtyLayoutLegacy === true ? 'layout' : 'paint');
}

const lengthPx = (value, reference, fontSize) => {
  if (value == null || value === '' || value === 'auto') return null;
  const text = String(value).trim();
  const number = Number.parseFloat(text);
  if (!Number.isFinite(number)) return null;
  if (text.endsWith('%')) return (reference * number) / 100;
  if (text.endsWith('em')) return number * (fontSize || 16);
  return number;
};

// clientWidth/clientHeight/clientLeft/clientTop 需要扣掉的 border 宽。
// JS 布局写 _frame，直接读 _frame；Rust writeNodeBox 只写 layout/contentLayout（_frame 为 null），
// 回退读计算样式 border 宽度（同 scrollHeight/stickyTranslationOf 回退口径）。两源互斥，绝不双扣。
function clientBorderInsets(node) {
  const frame = node._frame;
  if (frame) {
    return {
      left: Number(frame.borderLeft) || 0,
      right: Number(frame.borderRight) || 0,
      top: Number(frame.borderTop) || 0,
      bottom: Number(frame.borderBottom) || 0,
    };
  }
  const style = layoutStyleOf(node);
  const fontPx = Number.parseFloat(String(style.fontSize || 16)) || 16;
  const refW = Number(node.layout && node.layout.w) || 0;
  const px = (key) => Number(lengthPx(style[key], refW, fontPx)) || 0;
  return {
    left: px('borderLeftWidth'), right: px('borderRightWidth'),
    top: px('borderTopWidth'), bottom: px('borderBottomWidth'),
  };
}

/**
 * position: sticky 的视口位移。静态布局不动，滚动到边界时把盒子平移，
 * 并夹在最近滚动容器的视口和父级包含块之间。没有滚动祖先时返回 0。
 */
export function stickyTranslationOf(node) {
  if (!node) return { x: 0, y: 0 };
  const style = layoutStyleOf(node);
  if (String(style.position || '').trim().toLowerCase() !== 'sticky') return { x: 0, y: 0 };
  let scroller = null;
  for (let parent = node.parentElement; parent; parent = parent.parentElement) {
    if (isScrollContainer(layoutStyleOf(parent))) { scroller = parent; break; }
  }
  if (!scroller) return { x: 0, y: 0 };
  const scrollTop = Number(scroller.data && scroller.data.scrollTop) || 0;
  const scrollLeft = Number(scroller.data && scroller.data.scrollLeft) || 0;
  const scrollHeight = Math.max(0, scroller.layout.h);
  const scrollWidth = Math.max(0, scroller.layout.w);
  const scrollerStyle = layoutStyleOf(scroller);
  const frame = scroller._frame;
  const borderTop = frame ? Number(frame.borderTop) || 0 : (Number.parseFloat(String(scrollerStyle.borderTopWidth || 0)) || 0);
  const borderLeft = frame ? Number(frame.borderLeft) || 0 : (Number.parseFloat(String(scrollerStyle.borderLeftWidth || 0)) || 0);
  const fontSize = Number.parseFloat(String(style.fontSize || 16)) || 16;
  const top = lengthPx(style.top, scrollHeight, fontSize);
  const bottom = lengthPx(style.bottom, scrollHeight, fontSize);
  const left = lengthPx(style.left, scrollWidth, fontSize);
  const right = lengthPx(style.right, scrollWidth, fontSize);
  let dx = 0;
  let dy = 0;
  const staticTop = node.layout.y - scrollTop;
  const staticLeft = node.layout.x - scrollLeft;
  const viewTop = scroller.layout.y + borderTop;
  const viewLeft = scroller.layout.x + borderLeft;
  if (top != null && staticTop < viewTop + top) dy = viewTop + top - staticTop;
  else if (bottom != null && staticTop + node.layout.h > viewTop + scrollHeight - bottom) {
    dy = viewTop + scrollHeight - bottom - (staticTop + node.layout.h);
  }
  if (left != null && staticLeft < viewLeft + left) dx = viewLeft + left - staticLeft;
  else if (right != null && staticLeft + node.layout.w > viewLeft + scrollWidth - right) {
    dx = viewLeft + scrollWidth - right - (staticLeft + node.layout.w);
  }
  // 包含块约束：不能因为粘住而离开父块。
  const parent = node.parentElement;
  if (parent) {
    const minY = parent.layout.y - node.layout.y;
    const maxY = parent.layout.y + parent.layout.h - node.layout.y - node.layout.h;
    dy = Math.min(Math.max(dy, minY), Math.max(minY, maxY));
    const minX = parent.layout.x - node.layout.x;
    const maxX = parent.layout.x + parent.layout.w - node.layout.x - node.layout.w;
    dx = Math.min(Math.max(dx, minX), Math.max(minX, maxX));
  }
  return { x: dx, y: dy };
}


/** 最近一个 position: fixed 的祖先（含自身）。 */
function fixedAncestorOf(node) {
  for (let cursor = node; cursor; cursor = cursor.parentElement) {
    const position = String(layoutStyleOf(cursor).position || '').trim().toLowerCase();
    if (position === 'fixed') return cursor;
  }
  return null;
}

/**
 * 最近的脱流定位祖先（absolute / fixed，不含 sticky——sticky 仍在流内占位）。
 * absolute 祖先单独排版时内核以视口为包含块，只有真实包含块（最近定位祖先）
 * 不存在（即视口本身）或恰好是铺满视口的 fixed 盒时才等价；否则退回 fixed 祖先。
 */
function scopedAncestorOf(node, root, viewport) {
  let box = null;
  let boxPos = '';
  for (let cursor = node; cursor; cursor = cursor.parentElement) {
    const pos = String(layoutStyleOf(cursor).position || '').trim().toLowerCase();
    if (pos === 'fixed' || pos === 'absolute') { box = cursor; boxPos = pos; break; }
    if (cursor === root) break;
  }
  if (!box) return null;
  if (boxPos === 'fixed') return box;
  let cb = null;
  for (let cursor = box.parentElement; cursor; cursor = cursor.parentElement) {
    const pos = String(layoutStyleOf(cursor).position || '').trim().toLowerCase();
    if (pos === 'fixed' || pos === 'absolute' || pos === 'relative' || pos === 'sticky') { cb = cursor; break; }
    if (cursor === root) break;
  }
  if (!cb) return box;
  if (String(layoutStyleOf(cb).position || '').trim().toLowerCase() !== 'fixed') return fixedAncestorOf(node);
  const cl = cb.layout;
  if (viewport && cl && cl.x === 0 && cl.y === 0 && cl.w === viewport.width && cl.h === viewport.height) return box;
  return fixedAncestorOf(node);
}

const LOCAL_WIDTH_AUTO_RE = /^auto$/i;
const LOCAL_CONTENT_KEYWORD_RE = /^(min-content|max-content|fit-content)$/i;
const localStyleText = (value) => (value == null ? '' : String(value).trim().toLowerCase());

// 子节点里有没有会因父级改成 positioned 而改变包含块的脱流盒。
function hasOutOfFlowDescendant(node) {
  for (const kid of node._children || []) {
    if (!kid || kid.nodeType !== 1 || kid._pseudo) continue;
    const style = layoutStyleOf(kid);
    const position = localStyleText(style.position) || 'static';
    if (position === 'absolute' || position === 'fixed' || position === 'sticky') return true;
    if (hasOutOfFlowDescendant(kid)) return true;
  }
  return false;
}

/**
 * 局部根候选：盒尺寸不受内容影响，可在不重排外围 scope 的情况下单独重排。
 * 不满足任一前提即返回 null，退回现有 fixed/absolute scope：
 *  - 节点自身不是布局源（否则它自己的 width/margin/position 可能变）；
 *  - position 仅 static/relative，且不发生 auto/scroll 溢出；
 *  - 宽度独立：显式宽度（flex/grid 父级还需非 auto min-width），或普通块流 width:auto，
 *    或 flex row 的 width:auto + 确定 flex-basis + 非 auto min-width；
 *  - 静态定位节点不能含绝对/固定/sticky 后代；
 *  - height 显式时强制旧高；否则按旧宽排完比较自然高度，变化由 boot 回退外层 scope。
 */
function localRootCandidate(node, box) {
  if (!node || node.nodeType !== 1 || node._pseudo || node === box) return null;
  if (node.dirty && node.dirty.layout && node._paintSource) return null;
  const style = layoutStyleOf(node);
  const position = localStyleText(style.position) || 'static';
  if (position !== 'static' && position !== 'relative') return null;
  if (localStyleText(style.display) === 'none') return null;
  const oldBox = node.layout;
  if (!oldBox || !(oldBox.w > 0) || !(oldBox.h > 0)
    || !Number.isFinite(oldBox.x) || !Number.isFinite(oldBox.y)
    || !Number.isFinite(oldBox.w) || !Number.isFinite(oldBox.h)) return null;
  const parent = node.parentElement;
  if (!parent) return null;
  const parentStyle = layoutStyleOf(parent);
  const parentDisplay = localStyleText(parentStyle.display) || 'block';
  const flexParent = parentDisplay.includes('flex');
  const gridParent = parentDisplay.includes('grid');
  const widthValue = style.width;
  const widthAuto = widthValue == null || widthValue === '' || LOCAL_WIDTH_AUTO_RE.test(localStyleText(widthValue));
  const minWidthAuto = style.minWidth == null || style.minWidth === '' || localStyleText(style.minWidth) === 'auto';
  if (widthAuto) {
    let widthIndependent = false;
    if (flexParent) {
      const direction = localStyleText(parentStyle.flexDirection) || 'row';
      const wrap = localStyleText(parentStyle.flexWrap) || 'nowrap';
      const basis = style.flexBasis;
      const basisAuto = basis == null || basis === '' || localStyleText(basis) === 'auto' || LOCAL_CONTENT_KEYWORD_RE.test(localStyleText(basis));
      widthIndependent = (direction === 'row' || direction === 'row-reverse')
        && wrap !== 'wrap' && wrap !== 'wrap-reverse' && !minWidthAuto && !basisAuto;
    } else if (!gridParent) {
      const display = localStyleText(style.display) || 'block';
      const floatValue = localStyleText(style.float) || 'none';
      widthIndependent = floatValue === 'none'
        && /^(block|flex|grid|list-item|table-caption|flow-root)$/.test(display);
    }
    if (!widthIndependent) return null;
  } else {
    const display = localStyleText(style.display) || 'block';
    if (display.startsWith('inline')) return null;
    // flex 主轴上的 min-width:auto 是内容最小尺寸；交叉轴（flex column 的 width）不是。
    const flexDirection = localStyleText(parentStyle.flexDirection) || 'row';
    const flexMainAxisRow = flexDirection === 'row' || flexDirection === 'row-reverse';
    if (gridParent && minWidthAuto) return null;
    if (flexParent && flexMainAxisRow && minWidthAuto) return null;
    if (LOCAL_CONTENT_KEYWORD_RE.test(localStyleText(widthValue))) return null;
  }
  // 合成根把包含块换成了视口：百分比 padding 会按不同基准解析，直接排除。
  for (const key of ['paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
    const value = style[key];
    if (typeof value === 'string' && value.includes('%')) return null;
  }
  const overflowX = localStyleText(style.overflowX) || localStyleText(style.overflow) || 'visible';
  const overflowY = localStyleText(style.overflowY) || localStyleText(style.overflow) || 'visible';
  for (const value of [overflowX, overflowY]) {
    if (value === 'auto' || value === 'scroll' || value === 'overlay') return null;
  }
  if (position === 'static' && hasOutOfFlowDescendant(node)) return null;
  const heightValue = style.height;
  const heightText = localStyleText(heightValue);
  const heightAuto = heightValue == null || heightText === '' || heightText === 'auto' || LOCAL_CONTENT_KEYWORD_RE.test(heightText);
  return {
    node,
    box: { x: oldBox.x, y: oldBox.y, w: oldBox.w, h: oldBox.h },
    autoHeight: heightAuto,
    fallback: box
  };
}

/** 找 source（文本节点从父元素起）到外围 scope 之间最高（离 scope 最近）的局部根候选。 */
function localRootOf(source, box) {
  let cursor = source && source.nodeType === 3 ? source.parentElement : source;
  let found = null;
  while (cursor && cursor !== box) {
    const candidate = localRootCandidate(cursor, box);
    if (candidate) found = candidate;
    cursor = cursor.parentElement;
  }
  return found;
}
/**
 * 只重排脏的脱流子树（fixed / 绝对定位盒）。
 *
 * 布局源全在脱流盒里时（HUD 数字、卡槽、工具计数、飞行图标），整页重排是白费的：
 * 脱流子树不影响兄弟。返回 `{ full: true }` 表示有源不在脱流子树里（或祖先也有源），必须整树重排。
 */
export function layoutPlan(root, viewport) {
  const subtrees = [];
  const locals = [];
  const sources = [];
  const groups = new Map();
  let full = false;
  const planProbe = globalThis.__typoraLayoutPlanProbe;
  const planStart = planProbe ? performance.now() : 0;
  if (planProbe) planProbe.calls = (planProbe.calls || 0) + 1;
  const localDisabled = globalThis.__typoraDisableLocalScopedLayout === true;
  const sourceLabel = (node) => {
    const tag = String(node.tagName || node.tag || '?').toLowerCase();
    const id = node.id ? '#' + String(node.id) : '';
    const classes = String(node.className || '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
    return tag + id + (classes.length ? '.' + classes.join('.') : '');
  };
  const addSource = (node) => {
    sources.push(sourceLabel(node));
    const box = scopedAncestorOf(node, root, viewport);
    if (!box || box === root) { full = true; return; }
    // fixed 子树的祖先上有布局源（body 字号、根变量）时，子树自身的位置/继承也会变。
    for (let cursor = box.parentElement; cursor; cursor = cursor.parentElement) {
      if (String(cursor.tagName || '').toLowerCase() === 'html') break;
      if (cursor.dirty && cursor.dirty.layout && cursor._paintSource) { full = true; return; }
    }
    let group = groups.get(box);
    if (!group) { group = []; groups.set(box, group); }
    group.push(node);
  };
  if (globalThis.__typoraDisableSourceLayoutPlan === true) {
    if (planProbe) planProbe.scanPlans = (planProbe.scanPlans || 0) + 1;
    const visit = (node) => {
      if (planProbe) planProbe.scannedNodes = (planProbe.scannedNodes || 0) + 1;
      if (full) return;
      if (node.dirty && node.dirty.layout && node._paintSource) { addSource(node); return; }
      for (const child of node._children || []) visit(child);
    };
    visit(root);
  } else {
    // 源集合已经包含本帧所有 markDirtySource 节点：只看 layout 源，跳过整树 DFS。
    // 与旧 DFS 语义对齐：祖先本身是布局源时，其下后代源不会单独进入 plan。
    if (planProbe) planProbe.sourcePlans = (planProbe.sourcePlans || 0) + 1;
    for (const node of PAINT_SOURCES) {
      if (planProbe) planProbe.sourceChecks = (planProbe.sourceChecks || 0) + 1;
      if (!node || !node.dirty || !node.dirty.layout || !node._paintSource) continue;
      let attached = node;
      while (attached && attached !== root) attached = attached.parentElement;
      if (attached !== root) continue;
      let ancestorSource = false;
      for (let cursor = node === root ? null : node.parentElement; cursor; cursor = cursor.parentElement) {
        if (cursor.dirty && cursor.dirty.layout && cursor._paintSource) { ancestorSource = true; break; }
        if (cursor === root) break;
      }
      if (ancestorSource) continue;
      if (planProbe) planProbe.planSources = (planProbe.planSources || 0) + 1;
      addSource(node);
      if (full) break;
    }
  }
  if (planProbe) planProbe.totalMs = (planProbe.totalMs || 0) + (performance.now() - planStart);
  if (full || !groups.size) return { full: true, subtrees: [], locals: [], sources };
  for (const [box, group] of groups) {
    if (!localDisabled) {
      const candidates = new Map();
      let allLocal = true;
      for (const source of group) {
        const candidate = localRootOf(source, box);
        if (!candidate) { allLocal = false; break; }
        candidates.set(candidate.node, candidate);
      }
      if (allLocal && candidates.size) {
        for (const candidate of candidates.values()) locals.push(candidate);
        continue;
      }
    }
    subtrees.push(box);
  }
  if (!subtrees.length && !locals.length) return { full: true, subtrees: [], locals: [], sources };
  return { full: false, subtrees, locals, sources };
}

/**
 * 几何读取能否跳过同步排版。
 *
 * fixed / absolute 子树与文档流脱钩：只要布局源不在该子树内部、也不在它的
 * 祖先链上（例如 body 字号变化），这次变更就改不到它的盒子。真实浏览器靠
 * 脏子树做到这一点；这里用「最近定位祖先」做保守近似，命中时省掉一次整树
 * 重排（羊了个羊点牌时 HUD 改数字、随后读画布/卡槽矩形，曾经为此多付 2×60ms）。
 */
function canSkipLayoutFlush(node) {
  if (!node) return false;
  const root = node.getRootNode ? node.getRootNode() : null;
  if (root && root.dirty && !root.dirty.layout) return true;
  const box = positionedAncestorOf(node);
  if (!box) return false;
  // 祖先上的布局源（body/html 的字体、变量变化）会影响 fixed 子树的继承样式。
  // <html> 在布局根（body）之外，它的脏标记不会在帧末被清理：变量变更时由
  // markDirtySource 把 body 标脏，这里只检查到 body 为止。
  for (let cursor = box.parentElement; cursor; cursor = cursor.parentElement) {
    if (String(cursor.tagName || '').toLowerCase() === 'html') break;
    if (cursor.dirty && cursor.dirty.layout && cursor._paintSource) return false;
  }
  return !hasLayoutSource(box);
}

/** 同步排版已经跑过：只清源节点上的 layout 标记，保留祖先聚合标记给下一帧。 */
export function clearLayoutSources(node, sources) {
  const probe = globalThis.__typoraLayoutClearProbe;
  if (Array.isArray(sources)) {
    if (probe) {
      probe.sourceCalls = (probe.sourceCalls || 0) + 1;
      probe.sourceNodes = (probe.sourceNodes || 0) + sources.length;
    }
    for (const source of sources) {
      if (source && source._paintSource && source.dirty) source.dirty.layout = false;
    }
    return;
  }
  if (!node) return;
  if (probe) {
    probe.fullCalls = (probe.fullCalls || 0) + 1;
    probe.fullNodes = (probe.fullNodes || 0) + 1;
  }
  if (node._paintSource && node.dirty) node.dirty.layout = false;
  for (const child of node._children || []) clearLayoutSources(child);
}

/** 布局脏版本：每次有节点显式标 layout 时递增。 */
let LAYOUT_VERSION = 0;
export function layoutVersion() { return LAYOUT_VERSION; }

export function setActiveElementHook(hook) { activeElementHook = hook; }

/**
 * Bubble tail after the UINode ancestor chain runs out: continues into the
 * document and window listener stores (browser path: element → … → document →
 * window). Installed by the DOM shim, which owns those stores.
 */
let eventBubbleTail = null;
export function setEventBubbleTail(hook) { eventBubbleTail = typeof hook === 'function' ? hook : null; }

const CASCADE_ORDER_CACHE = new WeakMap();
function cascadeOrder(rule) {
  if (rule.specificity) return rule;
  const cached = CASCADE_ORDER_CACHE.get(rule);
  if (cached && cached.selector === rule.selector && cached.orderRaw === rule.order
    && cached.important === rule.important && cached.styleRef === rule.style && cached.varsRef === rule.vars) {
    return cached.value;
  }
  const value = { ...rule, specificity: specificityOf(rule.selector), order: rule.order ?? 0 };
  CASCADE_ORDER_CACHE.set(rule, { selector: rule.selector, orderRaw: rule.order, important: rule.important, styleRef: rule.style, varsRef: rule.vars, value });
  return value;
}

/* ---- CSS @keyframes / animation* timeline (P1) ---- */

function cssTimeMs(value, fallback = 0) {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(ms|s)?$/i.exec(String(value == null ? '' : value).trim());
  if (!match) return fallback;
  const number = parseFloat(match[1]);
  if (!Number.isFinite(number)) return fallback;
  return (match[2] || '').toLowerCase() === 's' ? number * 1000 : number;
}

function cssIterations(value, fallback = 1) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (text === 'infinite' || text === 'infinity') return Infinity;
  const number = parseFloat(text);
  return Number.isFinite(number) ? number : fallback;
}

/** CSS repeats a shorter comma list cyclically. */
function listAt(list, index, fallback) {
  if (!list.length) return fallback;
  return list[index % list.length];
}

/**
 * Register / cancel CSS animations whenever the resolved animation* list
 * changes (class switch, inline write, rule change). Animations live on the
 * shared registry, so they tick and paint through the same overlay as
 * Element.animate() — never on node.style or node._computed.
 */
function syncCssAnimations(node, computed) {
  const rawName = computed.animationName != null ? computed.animationName : computed.animation;
  if ((rawName == null || rawName === '') && node._cssAnimationSignature === ''
    && !(node._cssAnimations && node._cssAnimations.length)) return;
  // Keep `none` entries as index placeholders: the compiler pads every longhand
  // to the same length, and dropping a name here would shift the pairing of
  // durations/delays that follow it.
  const names = splitCssList(rawName).filter((name) => name);
  const durations = splitCssList(computed.animationDuration).map((value) => cssTimeMs(value, 0));
  const delays = splitCssList(computed.animationDelay).map((value) => cssTimeMs(value, 0));
  const easings = splitCssList(computed.animationTimingFunction);
  const iterations = splitCssList(computed.animationIterationCount).map((value) => cssIterations(value, 1));
  const directions = splitCssList(computed.animationDirection);
  const fills = splitCssList(computed.animationFillMode);
  const states = splitCssList(computed.animationPlayState);

  // Every longhand is a comma list paired by index: animation: a 1s, b 2s
  // reaches here as two names + two durations, so two animations are registered
  // and both live on the shared registry/overlay. Short lists repeat (listAt).
  const configs = names.map((name, index) => ({
    name,
    duration: listAt(durations, index, 0),
    delay: listAt(delays, index, 0),
    easing: String(listAt(easings, index, 'ease') || 'ease'),
    iterations: listAt(iterations, index, 1),
    direction: String(listAt(directions, index, 'normal') || 'normal').toLowerCase(),
    fill: String(listAt(fills, index, 'none') || 'none').toLowerCase(),
    playState: String(listAt(states, index, 'running') || 'running').toLowerCase()
  }));

  const signature = configs.map((config) => [
    config.name, config.duration, config.delay, config.easing,
    config.iterations, config.direction, config.fill, config.playState
  ].join(':')).join('|');
  if (node._cssAnimationSignature === signature) return;
  node._cssAnimationSignature = signature;

  for (const animation of node._cssAnimations || []) animation.cancel();
  node._cssAnimations = [];

  const keyframes = getActiveKeyframes();
  for (const config of configs) {
    if (config.name.toLowerCase() === 'none') continue;
    const frames = keyframes[config.name];
    if (!Array.isArray(frames) || !frames.length) continue;
    const animation = createAnimation(node, compiledKeyframesToFrames(frames), {
      duration: config.duration,
      delay: config.delay,
      easing: config.easing,
      iterations: config.iterations,
      direction: config.direction,
      fill: config.fill,
      animationName: config.name,
      pseudoElement: node._pseudo || '',
      immediate: true
    });
    animation._cssAnimation = true;
    node._cssAnimations.push(animation);
    if (config.playState === 'paused') animation.pause();
  }
}

/**
 * Resolve the computed style of a node: inherited props -> cascaded rules
 * -> important rules -> inline style. The result is stored on node._computed.
 */
/** CSS-wide values that must be resolved after the cascade. */
const CSS_WIDE_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const EMPTY_IMPORTANT_SET = new Set();

function isCssWideKeywordValue(value) {
  const first = value.charCodeAt(0) | 32;
  if (first !== 105 && first !== 117 && first !== 114) return false;
  return CSS_WIDE_KEYWORDS.has(value.trim().toLowerCase());
}

function resolveCssWideKeywords(computed, parentComputed) {
  for (const key of Object.keys(computed)) {
    const raw = computed[key];
    if (typeof raw !== 'string') continue;
    const keyword = raw.trim().toLowerCase();
    if (!CSS_WIDE_KEYWORDS.has(keyword)) continue;
    // revert/revert-layer would roll back to the UA/user origin; the compat
    // cascade has a single author layer, so treat them like unset.
    const inherits = keyword === 'inherit'
      || ((keyword === 'unset' || keyword === 'revert' || keyword === 'revert-layer') && INHERITED_PROPS.has(key));
    if (inherits && parentComputed && parentComputed[key] != null) {
      computed[key] = parentComputed[key];
    } else if (key === 'display') {
      // CSS initial display is inline; INITIAL_STYLE has no display entry.
      computed.display = 'inline';
    } else if (INITIAL_STYLE[key] != null) {
      computed[key] = INITIAL_STYLE[key];
    } else {
      delete computed[key];
    }
  }
}


function styleValueEquivalent(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === 'object') {
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!styleValueEquivalent(a[key], b[key])) return false;
    }
    return true;
  }
  return a !== a && b !== b;
}

function sameComputedStyle(next, prev) {
  if (!next || !prev) return false;
  const nextKeys = Object.keys(next);
  const prevKeys = Object.keys(prev);
  if (nextKeys.length !== prevKeys.length) return false;
  for (const key of nextKeys) {
    if (!Object.prototype.hasOwnProperty.call(prev, key)) return false;
    if (!styleValueEquivalent(next[key], prev[key])) return false;
  }
  if (next._inheritsColor !== prev._inheritsColor) return false;
  const nextRaw = next._currentColorRaw;
  const prevRaw = prev._currentColorRaw;
  if (!!nextRaw !== !!prevRaw || (nextRaw && !styleValueEquivalent(nextRaw, prevRaw))) return false;
  const nextVars = next._vars;
  const prevVars = prev._vars;
  if (!!nextVars !== !!prevVars || (nextVars && !styleValueEquivalent(nextVars, prevVars))) return false;
  const nextImportant = next.important;
  const prevImportant = prev.important;
  if (nextImportant && prevImportant) {
    if (nextImportant.size !== prevImportant.size) return false;
    for (const name of nextImportant) if (!prevImportant.has(name)) return false;
  } else if (!!nextImportant !== !!prevImportant) return false;
  return true;
}

// CASC-1：规则静态 style 元信息位掩码缓存（bit0=含 var( 或宽关键字；bit1=含 border/边框边简写触发键）。
// 位只增不减，两位皆 1 时可提前 break；调用点严格限定 rules===ACTIVE_RULES 的 rule.style，绝不缓存 inline style。
const STATIC_RULE_STYLE_META = new WeakMap();
function staticRuleStyleMetaOf(source) {
  let m = STATIC_RULE_STYLE_META.get(source);
  if (m !== undefined) return m;
  m = 0;
  for (const key of Object.keys(source)) {
    const value = source[key];
    if (key === 'border' || RUNTIME_BORDER_SIDES[key]) m |= 2;
    if (typeof value === 'string' && (value.includes('var(') || isCssWideKeywordValue(value))) m |= 1;
    if (m === 3) break;
  }
  STATIC_RULE_STYLE_META.set(source, m);
  return m;
}

function resolveComputedStyleBase(node, rules = [], variables = {}) {
  const computed = { ...INITIAL_STYLE };
  const parent = node.parentElement;
  const parentComputed = parent ? (parent._computed || resolveComputedStyle(parent, rules, variables)) : null;
  if (parentComputed) {
    for (const key of INHERITED_PROPS) {
      if (parentComputed[key] != null) computed[key] = parentComputed[key];
    }
  }
  computed.display = defaultDisplay(node.tagName);
  const matched = [];
  const candidates = rules === ACTIVE_RULES ? candidateRulesForNode(node) : rules;
  for (const rule of candidates) {
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (rule.container && !containerRuleMatches(node, rule.container, rules, variables)) continue;
    if (!matches(node, rule.selector)) continue;
    matched.push(cascadeOrder(rule));
  }
  matched.sort(compareCascade);
  let important = null;
  const addImportant = (name) => {
    if (!important) important = new Set();
    important.add(name);
  };
  const inlineValues = node.style && node.style._values && typeof node.style._values === 'object'
    ? node.style._values
    : null;
  const bag = inlineValues || (node.style && typeof node.style.toJSON === 'function' ? node.style.toJSON() : { ...node.style });
  // boot 把 UA 表和命中的规则拍平进了 node.style。它们不是内联声明——级联已经在上面
  // 重新算过一遍，再当内联叠一次就等于把规则钉死：加了类（hover/active/选中）压不过
  // boot 时已有的值，去掉类也撤不掉。只有作者内联与运行时写入才算内联。
  const bootKeys = node._bootRuleKeys;
  let inline = bag;
  if (bootKeys) {
    inline = {};
    for (const key of Object.keys(bag)) {
      if (!bootKeys.has(key)) inline[key] = bag[key];
    }
  }
  // Element-scoped variables are final once the matched rules and inline bag
  // are known. Use them to expand raw var()-bearing border declarations while
  // applying the cascade, preserving the shorthand-vs-longhand rule order.
  let hasVars = ACTIVE_VAR_DEFAULTS_COUNT > 0 || !!(parentComputed && parentComputed._vars);
  if (!hasVars) {
    for (const rule of matched) if (rule.vars && Object.keys(rule.vars).length) { hasVars = true; break; }
  }
  if (!hasVars) {
    for (const key in inline) {
      if (key.startsWith('--') && inline[key] != null && inline[key] !== '') { hasVars = true; break; }
    }
  }
  const elementVars = hasVars ? variablesFor(node, parentComputed, matched, inline) : null;
  let computedHasVar = false;
  let computedHasWideKeyword = false;
  const vars = elementVars || EMPTY_STYLE_VARS;
  // 仅对 ACTIVE_RULES 规则条目的静态 style 对象启用粗筛缓存；inline/baseStyle/uaStyle/自定义 rules 一律传 false 走原路径
  const cascadeFastStatic = cascadeRuleFastpathEnabled() && rules === ACTIVE_RULES;
  const applyEntries = (source, trackImportant = false, skipKeys = null, staticRuleStyle = false) => {
    if (!source) return;
    if (staticRuleStyle && cascadeRuleFastpathEnabled()) {
      const meta = staticRuleStyleMetaOf(source);
      // meta===0 保证该 style 所有字符串值均无 var( 且非 CSS 宽关键字，且无任何 border/边框边简写键触发：纯赋值与原循环逐字节等价
      if (meta === 0) {
        for (const key of Object.keys(source)) {
          if (skipKeys !== null && skipKeys.has(key)) continue;
          computed[key] = source[key];
          if (trackImportant) addImportant(key);
        }
        return;
      }
    }
    for (const key of Object.keys(source)) {
      if (skipKeys !== null && skipKeys.has(key)) continue;
      const value = source[key];
      if (typeof value === 'string') {
        if (!computedHasVar && value.includes('var(')) computedHasVar = true;
        if (!computedHasWideKeyword && isCssWideKeywordValue(value)) computedHasWideKeyword = true;
        if (key === 'border' || RUNTIME_BORDER_SIDES[key]
          || (value.includes('var(') && RUNTIME_SHORTHAND_KEYS.has(key))) {
          // var() 替换后才完整的 color-mix() 必须在解析简写之前展开：parseBorderShorthand
          // 的颜色提取只看第一个 #hex，会把 color-mix(in srgb, #8cb4d4 72%, #0b111a)
          // 读成 #8cb4d4（.card.slot-card 的亮蓝边框）。
          const keys = applyRuntimeShorthand(computed, key, resolveColorMix(substituteVars(value, vars)), key === 'font' ? shorthandFontContext(node) : null);
          if (keys) {
            if (trackImportant) for (const name of keys) addImportant(name);
            continue;
          }
        }
      }
      computed[key] = value;
      if (trackImportant) addImportant(key);
    }
  };
  // UA 默认样式是最低层：b/strong/th/h1-h6 → font-weight:700、button 的 padding/box-sizing/
  // text-align、ul 的 list-style-type、input[type=checkbox] 的 margin…
  // 原来只有**初始编译树**在 boot 的 applyBaselineStyle 里套过这张表，运行时 createElement
  // 出来的元素一张都没有。羊了个羊的关卡卡标题是运行时创建的 <strong>，于是字重落到 400：
  // 字形细了，同一字体族的空格宽也从 3.872 变 2.555（13px），整行窄 2.63px、居中后起点右移 1.32px。
  // 放在级联里而不是 createElement 里，是因为两个运行时（v1 的 js 布局与 typora 的
  // wasm 内核）都从这里取计算样式，一处补两边都生效。
  let hasColorDeclaration = false;
  const uaStyle = uaStyleFor(node.tagName, node.attrs);
  if (Object.prototype.hasOwnProperty.call(uaStyle, 'color')) hasColorDeclaration = true;
  applyEntries(uaStyle);
  for (const rule of matched) {
    if (rule.important) continue;
    if (rule.style && Object.prototype.hasOwnProperty.call(rule.style, 'color')) hasColorDeclaration = true;
    applyEntries(rule.style, false, null, cascadeFastStatic);
  }
  if (node.baseStyle) {
    if (Object.prototype.hasOwnProperty.call(node.baseStyle, 'color')) hasColorDeclaration = true;
    applyEntries(node.baseStyle);
  }
  if (Object.prototype.hasOwnProperty.call(inline, 'color')) hasColorDeclaration = true;
  applyEntries(inline);
  for (const rule of matched) {
    if (!rule.important) continue;
    if (rule.style && Object.prototype.hasOwnProperty.call(rule.style, 'color')) hasColorDeclaration = true;
    applyEntries(rule.style, true, null, cascadeFastStatic);
  }
  if (important) for (const key in inline) important.delete(key);

  // Track whether `color` came from inheritance: CSS animations can animate an
  // ancestor colour, and this node's inheritable colour must follow it.
  const rawColorDeclaration = computed.color;
  const inheritsColor = !hasColorDeclaration
    || /^(inherit|unset|revert|revert-layer)$/i.test(String(rawColorDeclaration == null ? '' : rawColorDeclaration).trim());

  // CSS-wide keywords are computed values, not paint tokens. `button { color:
  // inherit }` used to leave the literal string "inherit" in the cascade; the
  // painter then handed it to canvas, which ignored it and kept whatever
  // fillStyle the previous shape left behind (the selected level card went
  // black after a menu rebuild). Resolve them after the full cascade.
  if (computedHasWideKeyword) resolveCssWideKeywords(computed, parentComputed);

  // `currentColor` is the inherited `color`, which is already final at this
  // point (inheritance + cascade + inline + important have all been applied).
  const currentColor = typeof computed.color === 'string' && computed.color.trim()
    && !/^currentcolor$/i.test(computed.color.trim())
    ? computed.color.trim()
    : INITIAL_STYLE.color;
  // Keep the pre-resolution tokens for every property that uses currentColor;
  // when an animated ancestor/own colour changes, layoutStyleOf re-resolves
  // these without recomputing the whole cascade.
  let currentColorRaw = null;
  for (const key of COLOR_VALUE_KEYS) {
    const value = computed[key];
    if (value == null) continue;
    if (containsCurrentColor(value)) {
      if (!currentColorRaw) currentColorRaw = {};
      currentColorRaw[key] = value;
      computed[key] = resolveCurrentColor(value, currentColor);
    }
  }

  Object.defineProperty(computed, 'important', { value: important || EMPTY_IMPORTANT_SET, enumerable: false, configurable: true });
  Object.defineProperty(computed, '_inheritsColor', { value: inheritsColor, enumerable: false, configurable: true });
  if (currentColorRaw) Object.defineProperty(computed, '_currentColorRaw', { value: currentColorRaw, enumerable: false, configurable: true });
  // Element-scoped custom properties, resolved against this node's cascade.
  if (elementVars) {
    if (computedHasVar) applyElementVariables(computed, elementVars);
    Object.defineProperty(computed, '_vars', { value: elementVars, enumerable: false, configurable: true });
  }
  // Reuse the previous computed object when a cascade re-resolution yields
  // identical values: downstream caches (compact style WeakMap, observer entry
  // signatures, first-line cache) are keyed by this object's identity.
  const stale = node._computedStale;
  if (stale && sameComputedStyle(computed, stale)) {
    node._computedStale = null;
    node._computed = stale;
    node._computedTouched = true;
    syncCssAnimations(node, stale);
    return stale;
  }
  node._computedStale = null;
  node._computed = computed;
  node._computedTouched = true;
  // CSS animations are derived from the resolved cascade; a class/inline
  // change invalidates _computed and re-syncs the animation list here.
  syncCssAnimations(node, computed);
  return computed;
}

/* ------------------------------------------------------------------ */
/* _computed 内容寻址快照缓存（实验期默认 off）                         */
/* ------------------------------------------------------------------ */
// 开关：globalThis.__typoraEnableComputedContentCache === true。
// off 时 resolveComputedStyle 仅一次布尔判断后直通 resolveComputedStyleBase：
// 不读缓存、不写缓存、不 freeze 任何对象、不新增任何缓存分配（Map 首次 on 才惰性创建）。
const COMPUTED_SNAPSHOT_CACHE_LIMIT = 2048;
// v3：去掉深拷贝/Object.freeze/Bloom 二次准入，首见即把基线原生 computed 引用直接 cache.set。
// 安全性前提（已全仓核实并经质检复核）：代码对 _computed 仅整引用赋值/置 null 或只读属性，从不 _computed[k]= 原地写；
// _vars 由 variablesFor 不原地改旧对象、important 在 defineProperty 前已定型、_currentColorRaw 每次新建，均可共享。
let computedSnapshotCache = null;
const VARS_HASH_PAIR_CACHE = new WeakMap();
const CLASS_HASH_CACHE = new Map(); // 类名 -> 32 位预哈希（有界 4096）
const TAG_LOWER_MAP = new Map();
const RULE_FLAG_CACHE = new WeakMap();
const CAND_ARRAY_FLAG_CACHE = new WeakMap(); // candidateRulesForNode 候选数组引用 -> 合并特征位掩码
const PARENT_SUMMARY_CACHE = new WeakMap(); // parentComputed 引用 -> { hA,hB,vA,vB }
const ROOT_PX_MEMO = new WeakMap();
const PARENT_FPX_MEMO = new WeakMap();
const KEY_PARTS = [];
const NUM_PARTS = [];
const CLS_SCRATCH = [];
const CTX_OUT = { h1: 0, h2: 0 };
const UNFROZEN_PSUM = { hA: 0, hB: 0, vA: 0, vB: 0 };
const INHERITED_KEY_ARR = [...INHERITED_PROPS];
const VARS_TMP = [0, 0];

let computedCacheStatsObj = null;
function computedCacheStatsInternal() {
  if (!computedCacheStatsObj) {
    computedCacheStatsObj = {
      hits: 0, misses: 0, admissionSkipped: 0, storeCount: 0, snapshotWrites: 0,
      bypasses: 0, uncachedUnsupported: 0, sharedAssignments: 0,
      keyMs: 0, computeMs: 0, computeCount: 0,
      reset() {
        this.hits = 0; this.misses = 0; this.admissionSkipped = 0; this.storeCount = 0; this.snapshotWrites = 0;
        this.bypasses = 0; this.uncachedUnsupported = 0;
        this.sharedAssignments = 0; this.keyMs = 0; this.computeMs = 0; this.computeCount = 0;
      },
    };
    Object.defineProperty(computedCacheStatsObj, 'size', {
      get() { return computedSnapshotCache ? computedSnapshotCache.size : 0; },
      enumerable: true,
      configurable: true,
    });
    try { globalThis.__typoraComputedContentCacheStats = computedCacheStatsObj; } catch { /* ignore */ }
  }
  return computedCacheStatsObj;
}

/** 仅用于诊断/测试统计读取；off 态调用本函数也不会创建缓存 Map 或改变级联行为。 */
export function computedContentCacheStats(resetCounters = false) {
  const s = computedCacheStatsInternal();
  if (resetCounters) s.reset();
  return {
    enabled: globalThis.__typoraEnableComputedContentCache === true,
    hits: s.hits,
    misses: s.misses,
    admissionSkipped: s.admissionSkipped, // v3 恒 0（保留字段兼容外部脚本）
    storeCount: s.storeCount,
    snapshotWrites: s.snapshotWrites, // 与 storeCount 同步镜像，兼容旧字段名
    bypasses: s.bypasses,
    uncachedUnsupported: s.uncachedUnsupported,
    sharedAssignments: s.sharedAssignments,
    size: computedSnapshotCache ? computedSnapshotCache.size : 0,
    maxSize: COMPUTED_SNAPSHOT_CACHE_LIMIT,
    keyMs: s.keyMs,
    computeMs: s.computeMs,
    computeCount: s.computeCount,
  };
}

function buildAttrNameHashes(names) {
  const out = new Array(names.length);
  for (let i = 0; i < names.length; i += 1) {
    let h = 0x811c9dc5;
    const s = names[i];
    for (let j = 0; j < s.length; j += 1) h = Math.imul(h ^ s.charCodeAt(j), 0x01000193) >>> 0;
    out[i] = h >>> 0;
  }
  return out;
}

// _vars 只读不变：内容哈希对经 WeakMap 按对象记忆，仅在新 _vars 对象第一次见时算一次，后续 O(1) 取两个整数。
function varsHashPair(vars, out, offset) {
  if (!vars || typeof vars !== 'object') { out[offset] = 0; out[offset + 1] = 0; return; }
  const ver = VARS_DEFAULTS_VERSION.get(vars);
  const cached = VARS_HASH_PAIR_CACHE.get(vars);
  if (cached && cached.ver === ver) { out[offset] = cached.h1; out[offset + 1] = cached.h2; return; }
  const keys = Object.keys(vars).sort();
  let h1 = 0x811c9dc5, h2 = 0x9e3779b9;
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i], v = vars[k];
    const vs = v == null ? '' : (typeof v === 'string' ? v : String(v));
    for (let j = 0; j < k.length; j += 1) { h1 = Math.imul(h1 ^ k.charCodeAt(j), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ k.charCodeAt(j), 0x85ebca6b) >>> 0; }
    h1 = Math.imul(h1 ^ 0x3a, 0x01000193) >>> 0;
    for (let j = 0; j < vs.length; j += 1) { h1 = Math.imul(h1 ^ vs.charCodeAt(j), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (vs.charCodeAt(j) + j), 0x85ebca6b) >>> 0; }
    h1 = Math.imul(h1 ^ 0x7c, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ 0x3b, 0x85ebca6b) >>> 0;
  }
  const rec = { ver, h1: h1 >>> 0, h2: h2 >>> 0 };
  VARS_HASH_PAIR_CACHE.set(vars, rec);
  out[offset] = rec.h1; out[offset + 1] = rec.h2;
}

function tagLowerCached(tagName) {
  const t = String(tagName || '');
  let l = TAG_LOWER_MAP.get(t);
  if (l === undefined) {
    l = t.toLowerCase();
    if (TAG_LOWER_MAP.size < 2048) TAG_LOWER_MAP.set(t, l);
  }
  return l;
}

function classHashInt(c) {
  let h = CLASS_HASH_CACHE.get(c);
  if (h !== undefined) return h;
  h = 0x811c9dc5;
  for (let i = 0; i < c.length; i += 1) h = Math.imul(h ^ c.charCodeAt(i), 0x01000193) >>> 0;
  if (CLASS_HASH_CACHE.size < 4096) CLASS_HASH_CACHE.set(c, h);
  return h;
}

function computedInheritedHashPair(parentComputed, out) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < INHERITED_KEY_ARR.length; i += 1) {
    const v = parentComputed[INHERITED_KEY_ARR[i]];
    const s = v == null ? '' : (typeof v === 'string' ? v : String(v));
    for (let j = 0; j < s.length; j += 1) {
      const c = s.charCodeAt(j);
      a = Math.imul(a ^ c, 0x01000193) >>> 0;
      b = Math.imul(b ^ (c + i), 0x85ebca6b) >>> 0;
    }
    a = Math.imul(a ^ 0x5a, 0x01000193) >>> 0;
    b = Math.imul(b ^ 0x3c, 0x85ebca6b) >>> 0;
  }
  out.hA = a >>> 0; out.hB = b >>> 0;
}
function fillParentSummary(parentComputed, out) {
  if (!parentComputed) { out.hA = 0; out.hB = 0; } else computedInheritedHashPair(parentComputed, out);
  varsHashPair(parentComputed ? parentComputed._vars : null, VARS_TMP, 0);
  out.vA = VARS_TMP[0]; out.vB = VARS_TMP[1];
}
function computedParentSummary4(parentComputed) {
  if (!parentComputed || typeof parentComputed !== 'object') { UNFROZEN_PSUM.hA = 0; UNFROZEN_PSUM.hB = 0; UNFROZEN_PSUM.vA = 0; UNFROZEN_PSUM.vB = 0; return UNFROZEN_PSUM; }
  const hit = PARENT_SUMMARY_CACHE.get(parentComputed);
  if (hit) return hit;
  const obj = { hA: 0, hB: 0, vA: 0, vB: 0 };
  fillParentSummary(parentComputed, obj);
  PARENT_SUMMARY_CACHE.set(parentComputed, obj);
  return obj;
}

let computedEnvFlagMemo = null;
function computedEnvFlags() {
  if (computedEnvFlagMemo
    && computedEnvFlagMemo.ruleVer === ACTIVE_RULES_VERSION
    && computedEnvFlagMemo.pseudoRev === PSEUDO_RULES_REV
    && computedEnvFlagMemo.firstLineVer === FIRST_LINE_RULES_VERSION) {
    return computedEnvFlagMemo;
  }
  let hasHas = false;
  let hasContainer = false;
  let hasClassAttr = false;
  let hasSiblingCombinator = false;
  let hasOfType = false;
  let hasFocusWithin = false;
  let hasChildPos = false;
  let hasEmpty = false;
  const scan = (sel) => {
    const s = String(sel || '');
    if (!s) return;
    if (s.includes(':has(')) hasHas = true;
    if (/\[class\b/i.test(s)) hasClassAttr = true;
    if (s.includes(':focus-within')) hasFocusWithin = true;
    if (/:empty(?![A-Za-z-])/.test(s)) hasEmpty = true;
    if (/:(?:first-child|last-child|only-child|nth-child|nth-last-child)(?![A-Za-z-])/.test(s)) hasChildPos = true;
    if (/:nth-last-of-type\(|:nth-of-type\(|:first-of-type|:last-of-type|:only-of-type/.test(s)) hasOfType = true;
    const noAttr = s.replace(/\[[^\]]*\]/g, '');
    if (noAttr.includes('+') || noAttr.includes('~')) hasSiblingCombinator = true;
  };
  for (const rule of ACTIVE_RULES) {
    if (!rule) continue;
    if (rule.container) hasContainer = true;
    scan(rule.selector);
  }
  for (const rule of ACTIVE_PSEUDO_RULES) {
    if (!rule) continue;
    if (rule.container) hasContainer = true;
    scan(rule.selector);
  }
  const attrSet = new Set(ATTRIBUTE_NAMES);
  attrSet.add('type');
  const attrNames = [...attrSet].sort();
  computedEnvFlagMemo = {
    ruleVer: ACTIVE_RULES_VERSION,
    pseudoRev: PSEUDO_RULES_REV,
    firstLineVer: FIRST_LINE_RULES_VERSION,
    attrNames,
    attrNameHashCodes: buildAttrNameHashes(attrNames),
    hasHas, hasContainer, hasClassAttr, hasSiblingCombinator, hasOfType, hasFocusWithin, hasChildPos, hasEmpty,
  };
  return computedEnvFlagMemo;
}

const CHILD_POS_RE = /:(?:first-child|last-child|only-child|nth-child|nth-last-child)(?![A-Za-z-])/;
const OF_TYPE_RE = /:nth-last-of-type\(|:nth-of-type\(|:first-of-type|:last-of-type|:only-of-type/;
const CLASS_ATTR_SEL_RE = /\[class\b/i;
function ruleFlagsOf(rule) {
  if (!rule || typeof rule !== 'object') return { sel: '', childPos: false, ofType: false, classAttr: false, sibComb: false };
  const sel = String(rule.selector || '');
  let rf = RULE_FLAG_CACHE.get(rule);
  if (rf && rf.sel === sel) return rf;
  const noAttr = sel.replace(/\[[^\]]*\]/g, '');
  rf = {
    sel,
    childPos: CHILD_POS_RE.test(sel),
    ofType: OF_TYPE_RE.test(sel),
    classAttr: CLASS_ATTR_SEL_RE.test(sel),
    sibComb: noAttr.includes('+') || noAttr.includes('~'),
  };
  RULE_FLAG_CACHE.set(rule, rf);
  return rf;
}

const CAND_FLAG_VARIANTS = [];
for (let m = 0; m < 16; m += 1) {
  CAND_FLAG_VARIANTS.push({ childPos: !!(m & 1), ofType: !!(m & 2), classAttr: !!(m & 4), sibComb: !!(m & 8) });
}
function computedCandidateFlags(node, env) {
  const em = (env.hasChildPos ? 1 : 0) | (env.hasOfType ? 2 : 0) | (env.hasClassAttr ? 4 : 0) | (env.hasSiblingCombinator ? 8 : 0);
  if (!em) return CAND_FLAG_VARIANTS[0];
  const cand = candidateRulesForNode(node);
  let allM = CAND_ARRAY_FLAG_CACHE.get(cand);
  if (allM === undefined) {
    let m = 0;
    for (let i = 0; i < cand.length; i += 1) {
      const rf = ruleFlagsOf(cand[i]);
      if (rf.childPos) m |= 1;
      if (rf.ofType) m |= 2;
      if (rf.classAttr) m |= 4;
      if (rf.sibComb) m |= 8;
    }
    CAND_ARRAY_FLAG_CACHE.set(cand, m);
    allM = m;
  }
  return CAND_FLAG_VARIANTS[allM & em];
}

function computedContentCacheBypass(node, rules, env) {
  if (!node || node.nodeType !== 1 || rules !== ACTIVE_RULES) return true;
  if (env.hasHas || env.hasContainer) return true;
  const overlay = node._animatedStyle;
  if (overlay) {
    for (const key in overlay) return true;
  }
  if (node._cssAnimations && node._cssAnimations.length) return true;
  if (node._transitions && node._transitions.length) return true;
  if (!node.parentElement) return true;
  return false;
}

function currentMetricsRevForComputedKey() {
  try {
    const controller = globalThis.__typoraV2MetricsRevision;
    if (controller && typeof controller === 'object' && controller.metricsRev != null) {
      const rev = Number(controller.metricsRev);
      if (Number.isFinite(rev) && rev >= 0) return Math.trunc(rev);
    }
  } catch { /* ignore */ }
  const direct = Number(globalThis.__typoraMetricsRev);
  return Number.isFinite(direct) && direct >= 0 ? Math.trunc(direct) : 0;
}

let computedEnvKeyCache = null;
function computedEnvKeyStr(rootPx, parentFontPx) {
  const mRev = currentMetricsRevForComputedKey();
  const rm = MEDIA_ENV.reducedMotion ? 1 : 0;
  const pc = MEDIA_ENV.pointerCoarse ? 1 : 0;
  const cs = MEDIA_ENV.colorScheme;
  const c = computedEnvKeyCache;
  if (c && c.rv === ACTIVE_RULES_VERSION && c.flv === FIRST_LINE_RULES_VERSION && c.vdv === ACTIVE_VAR_DEFAULTS_VERSION
    && c.mw === MEDIA_VIEWPORT.width && c.mh === MEDIA_VIEWPORT.height && c.rm === rm && c.cs === cs && c.pc === pc
    && c.dpr === MEDIA_ENV.devicePixelRatio && c.mr === mRev && c.rp === rootPx && c.pfp === parentFontPx) {
    return c.str;
  }
  const str = ACTIVE_RULES_VERSION + ',' + FIRST_LINE_RULES_VERSION + ',' + ACTIVE_VAR_DEFAULTS_VERSION
    + ',' + MEDIA_VIEWPORT.width + ',' + MEDIA_VIEWPORT.height + ',' + rm
    + ',' + cs + ',' + pc + ',' + MEDIA_ENV.devicePixelRatio + ',' + mRev + ',' + rootPx + ',' + parentFontPx;
  computedEnvKeyCache = {
    rv: ACTIVE_RULES_VERSION, flv: FIRST_LINE_RULES_VERSION, vdv: ACTIVE_VAR_DEFAULTS_VERSION,
    mw: MEDIA_VIEWPORT.width, mh: MEDIA_VIEWPORT.height, rm, cs, pc, dpr: MEDIA_ENV.devicePixelRatio,
    mr: mRev, rp: rootPx, pfp: parentFontPx, str,
  };
  return str;
}

function cachedRootPxOf(node) {
  let top = node.parentElement;
  while (top && top.parentElement) top = top.parentElement;
  if (!top) return 16;
  const fontSize = top._computed ? top._computed.fontSize : null;
  const w = MEDIA_VIEWPORT.width, h = MEDIA_VIEWPORT.height;
  const m = ROOT_PX_MEMO.get(top);
  if (m && m.fontSize === fontSize && m.w === w && m.h === h) return m.value;
  const value = rootFontSizeOf(node);
  ROOT_PX_MEMO.set(top, { fontSize, w, h, value });
  return value;
}

function cachedParentFontPxOf(parent) {
  if (!parent) return 16;
  const cRef = parent._computed, oRef = parent._animatedStyle || null;
  const w = MEDIA_VIEWPORT.width, h = MEDIA_VIEWPORT.height;
  const m = PARENT_FPX_MEMO.get(parent);
  if (m && m.cRef === cRef && m.oRef === oRef && m.w === w && m.h === h) return m.value;
  const value = resolvedFontPxOf(parent);
  PARENT_FPX_MEMO.set(parent, { cRef, oRef, w, h, value });
  return value;
}

// 单 token 编码：普通字符串（不以 '#' 开头、不含 \u0001 分隔符）直接原样 push 原字符串引用（零新字符串分配！）；
// 仅少数含 '#' 前缀或分隔符的字符串走 '#' + JSON.stringify(s)（JSON 内 \u0001 被转义不含原始分隔符，前缀 '#' 与原样 token 完全不重叠）。
// 非字符串值也走 '#' + JSON.stringify(v)（undefined 用 '#u'，与所有 JSON 文本不冲突），因此每个值恰好占一个 token。
function pushKeyToken(P, v) {
  if (typeof v === 'string') {
    if (v.charCodeAt(0) !== 35 && v.indexOf('\u0001') === -1) { P.push(v); return; }
    P.push('#' + JSON.stringify(v));
    return;
  }
  if (v === undefined) { P.push('#u'); return; }
  P.push('#' + JSON.stringify(v));
}

function computedCtxHashesOf(node, env, flags) {
  let chainA = 0x811c9dc5 >>> 0;
  let chainB = 0x9e3779b9 >>> 0;
  const useClsAttr = flags.classAttr;
  const attrNames = env.attrNames;
  const attrHashCodes = env.attrNameHashCodes;
  const attrCount = attrNames.length;
  const hasFwFlag = env.hasFocusWithin;
  const hasEmpty = env.hasEmpty;
  const hasChildPos = flags.childPos;
  const hasOfType = flags.ofType;
  const hasSib = flags.sibComb;
  for (let cur = node.parentElement; cur; cur = cur.parentElement) {
    let h1 = 0x811c9dc5 >>> 0, h2 = 0x9e3779b9 >>> 0;
    const ts = tagLowerCached(cur.tagName);
    for (let j = 0; j < ts.length; j += 1) { const c = ts.charCodeAt(j); h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (c + j), 0x85ebca6b) >>> 0; }
    h1 = Math.imul(h1 ^ 0x2f, 0x01000193) >>> 0;
    const cid = cur.id;
    if (cid) { const idS = String(cid); for (let j = 0; j < idS.length; j += 1) { h1 = Math.imul(h1 ^ idS.charCodeAt(j), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ idS.charCodeAt(j), 0x85ebca6b) >>> 0; } }
    h1 = Math.imul(h1 ^ 0x3a, 0x01000193) >>> 0;
    const cls = cur._classes;
    if (cls) {
      let sum = 0, x = 0;
      for (const cn of cls) { const ch = classHashInt(cn); sum = (sum + ch) >>> 0; x ^= ch; }
      h1 = Math.imul(h1 ^ (sum & 0xffff), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (cls.size ^ (x & 0xffff)), 0x85ebca6b) >>> 0;
      h1 = Math.imul(h1 ^ ((sum >>> 16) & 0xffff), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (((x >>> 16) & 0xffff) + 7), 0x85ebca6b) >>> 0;
    }
    if (useClsAttr) {
      const cn = cur.className == null ? '' : String(cur.className);
      for (let j = 0; j < cn.length; j += 1) { h1 = Math.imul(h1 ^ cn.charCodeAt(j), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (cn.charCodeAt(j) + j), 0x85ebca6b) >>> 0; }
    }
    if (cur.role) {
      const rs = String(cur.role);
      for (let j = 0; j < rs.length; j += 1) { h1 = Math.imul(h1 ^ rs.charCodeAt(j), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ rs.charCodeAt(j), 0x85ebca6b) >>> 0; }
    }
    const cattrs = cur.attrs || {};
    for (let i = 0; i < attrCount; i += 1) {
      const v = cattrs[attrNames[i]];
      if (v === undefined) continue;
      const vs = typeof v === 'string' ? v : String(v);
      const ac = attrHashCodes[i];
      h1 = Math.imul(h1 ^ ac, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (ac >>> 8), 0x85ebca6b) >>> 0;
      for (let j = 0; j < vs.length; j += 1) { h1 = Math.imul(h1 ^ vs.charCodeAt(j), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ vs.charCodeAt(j), 0x85ebca6b) >>> 0; }
      h1 = Math.imul(h1 ^ 0x7c, 0x01000193) >>> 0;
    }
    const bits = (cur._focused ? 1 : 0) | (cur._focusVisible ? 2 : 0) | (focusModalityDisabled() ? 4 : 0)
      | (focusInputModality === 'keyboard' ? 8 : 0) | (hasFwFlag && hasFocusWithin(cur) ? 16 : 0);
    h1 = Math.imul(h1 ^ bits, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (bits + 13), 0x85ebca6b) >>> 0;
    if (hasEmpty) {
      let hasKid = 0;
      const kids = cur._children || [];
      for (let i = 0; i < kids.length; i += 1) { if (!kids[i]._pseudo) { hasKid = 1; break; } }
      h1 = Math.imul(h1 ^ ((!hasKid && !cur._text) ? 1 : 0), 0x01000193) >>> 0;
    }
    if (hasChildPos || hasOfType) {
      const p = cur.parentElement;
      let ci = 0, ec = 0, oi = 0, oc = 0;
      if (p && p._children) {
        for (let i = 0; i < p._children.length; i += 1) {
          const c = p._children[i];
          if (c._pseudo || c.nodeType !== 1) continue;
          ec += 1; if (c === cur) ci = ec;
          if (hasOfType && tagLowerCached(c.tagName) === ts) { oc += 1; if (c === cur) oi = oc; }
        }
      }
      if (hasChildPos) { h1 = Math.imul(h1 ^ ci, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (ec + 3), 0x85ebca6b) >>> 0; }
      if (hasOfType) { h1 = Math.imul(h1 ^ (oi + 31), 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (oc + 17), 0x85ebca6b) >>> 0; }
    }
    if (hasSib) {
      const p = cur.parentElement;
      if (p && p._children) {
        let sa = 0x811c9dc5 >>> 0;
        for (let i = 0; i < p._children.length; i += 1) {
          const c = p._children[i];
          if (c === cur) break;
          if (c._pseudo || c.nodeType !== 1) continue;
          const ct = tagLowerCached(c.tagName);
          for (let j = 0; j < ct.length; j += 1) sa = Math.imul(sa ^ ct.charCodeAt(j), 0x01000193) >>> 0;
          if (c.id) sa = Math.imul(sa ^ 0x2b, 0x01000193) >>> 0;
          if (c._classes) for (const cn of c._classes) sa = (sa + classHashInt(cn)) >>> 0;
        }
        h1 = Math.imul(h1 ^ sa, 0x01000193) >>> 0; h2 = Math.imul(h2 ^ (sa >>> 7), 0x85ebca6b) >>> 0;
      }
    }
    chainA = Math.imul((chainA ^ h1) >>> 0, 0x01000193) >>> 0;
    chainB = Math.imul((chainB ^ h2) >>> 0, 0x85ebca6b) >>> 0;
  }
  CTX_OUT.h1 = chainA >>> 0; CTX_OUT.h2 = chainB >>> 0;
}

// 数值全部入 N（固定顺序），字符串/值全部以「单 token」经 pushKeyToken 入 P；P 最后用 '\u0001' 一次 join 成扁平串。
// N.join(',') 的 header 串仅含数字与逗号，作为 P[0] 固定首 token（不以 '#' 开头不含分隔符），之后各 token 由 header 内 mask 与三个 count 唯一分段。
function computedSelfTokens(node, env, flags, P, N) {
  const mask = (flags.childPos ? 1 : 0) | (flags.ofType ? 2 : 0) | (flags.classAttr ? 4 : 0) | (flags.sibComb ? 8 : 0) | (env.hasEmpty ? 16 : 0);
  N.push(mask);
  pushKeyToken(P, tagLowerCached(node.tagName));
  pushKeyToken(P, node.id || '');
  let classes = '';
  const clsSet = node._classes;
  if (clsSet && clsSet.size === 1) classes = clsSet.values().next().value || '';
  else if (clsSet && clsSet.size > 1) {
    CLS_SCRATCH.length = 0;
    for (const c of clsSet) CLS_SCRATCH.push(c);
    CLS_SCRATCH.sort();
    classes = CLS_SCRATCH.join(' ');
  }
  pushKeyToken(P, classes);
  if (flags.classAttr) pushKeyToken(P, node.className == null ? '' : String(node.className));
  pushKeyToken(P, node.role || '');

  const attrs = node.attrs || {};
  const attrNames = env.attrNames;
  const attrLen = attrNames.length;
  let attrCnt = 0;
  // 先算 attr 数量放 N，再按固定 attrNames 顺序推 (key, val) token 对
  for (let i = 0; i < attrLen; i += 1) if (attrs[attrNames[i]] !== undefined) attrCnt += 1;
  N.push(attrCnt);
  for (let i = 0; i < attrLen; i += 1) {
    const k = attrNames[i];
    const v = attrs[k];
    if (v === undefined) continue;
    pushKeyToken(P, k);
    pushKeyToken(P, v);
  }

  const pseudoBits = (node._focused ? 1 : 0)
    | (node._focusVisible ? 2 : 0)
    | (focusModalityDisabled() ? 4 : 0)
    | (focusInputModality === 'keyboard' ? 8 : 0)
    | (env.hasFocusWithin && hasFocusWithin(node) ? 16 : 0);
  N.push(pseudoBits);

  if (env.hasEmpty) {
    let hasNonPseudoKid = false;
    const kids = node._children || [];
    for (let i = 0; i < kids.length; i += 1) { if (!kids[i]._pseudo) { hasNonPseudoKid = true; break; } }
    N.push((!hasNonPseudoKid && !node._text) ? 1 : 0);
  }
  if (flags.childPos || flags.ofType) {
    const parent = node.parentElement;
    let childIdx = 0, elemCount = 0, ofTypeIdx = 0, ofTypeCount = 0;
    if (parent && parent._children) {
      const tagLow = tagLowerCached(node.tagName);
      for (let i = 0; i < parent._children.length; i += 1) {
        const c = parent._children[i];
        if (c._pseudo || c.nodeType !== 1) continue;
        elemCount += 1; if (c === node) childIdx = elemCount;
        if (flags.ofType && tagLowerCached(c.tagName) === tagLow) { ofTypeCount += 1; if (c === node) ofTypeIdx = ofTypeCount; }
      }
    }
    if (flags.childPos) N.push(childIdx, elemCount);
    if (flags.ofType) N.push(ofTypeIdx, ofTypeCount);
  }
  if (flags.sibComb && node.parentElement && node.parentElement._children) {
    const kids = node.parentElement._children;
    let hA = 0x811c9dc5 >>> 0, hB = 0x9e3779b9 >>> 0;
    for (let i = 0; i < kids.length; i += 1) {
      const c = kids[i];
      if (c === node) break;
      if (c._pseudo || c.nodeType !== 1) continue;
      const ct = tagLowerCached(c.tagName);
      for (let j = 0; j < ct.length; j += 1) { hA = Math.imul(hA ^ ct.charCodeAt(j), 0x01000193) >>> 0; hB = Math.imul(hB ^ ct.charCodeAt(j), 0x85ebca6b) >>> 0; }
      if (c._classes) for (const cn of c._classes) { const ch = classHashInt(cn); hA = (hA + ch) >>> 0; hB ^= ch; }
      if (c.id) { const idS = String(c.id); for (let j = 0; j < idS.length; j += 1) hA = Math.imul(hA ^ idS.charCodeAt(j), 0x01000193) >>> 0; }
    }
    N.push(hA >>> 0, hB >>> 0);
  }

  // inline（保留声明顺序不排序）：先 push inlineCount 到 N（在 N 尾部固定顺序），再推 key/val token
  const inlineValues = node.style && node.style._values && typeof node.style._values === 'object' ? node.style._values : null;
  const bag = inlineValues || (node.style && typeof node.style.toJSON === 'function' ? node.style.toJSON() : { ...(node.style || {}) });
  const bootKeys = node._bootRuleKeys;
  const bagKeys = Object.keys(bag);
  let inlineCount = 0;
  for (let i = 0; i < bagKeys.length; i += 1) { const k = bagKeys[i]; if (!(bootKeys && bootKeys.has(k))) inlineCount += 1; }
  N.push(inlineCount);
  for (let i = 0; i < bagKeys.length; i += 1) {
    const k = bagKeys[i];
    if (bootKeys && bootKeys.has(k)) continue;
    pushKeyToken(P, k);
    pushKeyToken(P, bag[k]);
  }

  const base = node.baseStyle;
  const hasBase = !!(base && typeof base === 'object');
  const baseKeys = hasBase ? Object.keys(base) : [];
  N.push(baseKeys.length);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const k = baseKeys[i];
    pushKeyToken(P, k);
    pushKeyToken(P, base[k]);
  }
}

// 仅检查不拷贝不 freeze：跳过非纯样式值（function/symbol/Map/类实例等）的写入，普通 string/number/boolean/null/数组/plain object 均可直接共享。
function isPlainComputedValues(computed) {
  const keys = Object.keys(computed);
  for (let i = 0; i < keys.length; i += 1) {
    const v = computed[keys[i]];
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'function' || typeof v === 'symbol') return false;
      continue;
    }
    if (!Array.isArray(v)) {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return false;
    }
  }
  return true;
}

function resolveComputedStyleViaContentCache(node, rules, variables) {
  const stats = computedCacheStatsInternal();
  const env = computedEnvFlags();
  if (computedContentCacheBypass(node, rules, env)) {
    stats.bypasses += 1;
    return resolveComputedStyleBase(node, rules, variables);
  }
  if (!computedSnapshotCache) computedSnapshotCache = new Map();
  const cache = computedSnapshotCache;

  const parent = node.parentElement;
  const parentComputed = parent ? (parent._computed || resolveComputedStyle(parent, rules, variables)) : null;

  const tk0 = performance.now();
  const flags = computedCandidateFlags(node, env);
  computedCtxHashesOf(node, env, flags);
  const ctxH1 = CTX_OUT.h1, ctxH2 = CTX_OUT.h2;
  const rootPx = cachedRootPxOf(node);
  const parentFontPx = parent ? cachedParentFontPxOf(parent) : 16;
  const envStr = computedEnvKeyStr(rootPx, parentFontPx);
  const ps = computedParentSummary4(parentComputed);

  const N = NUM_PARTS;
  const P = KEY_PARTS;
  N.length = 0;
  P.length = 0;
  N.push(ctxH1, ctxH2, ps.hA, ps.hB, ps.vA, ps.vB);
  P.push(''); // P[0] 固定留给 headerStr
  pushKeyToken(P, envStr); // envStr 为数字/逗号/小写字母无分隔符与 # 前缀，单 token 原样入
  computedSelfTokens(node, env, flags, P, N);
  const headerStr = N.join(',');
  P[0] = headerStr;
  const key = P.join('\u0001');
  const cachedHit = cache.get(key);
  const tk1 = performance.now();
  stats.keyMs += tk1 - tk0;

  if (cachedHit !== undefined) {
    // 命中：直接令 node._computed 指向同一个基线原生 computed 引用，跳过重算级联
    node._computed = cachedHit;
    node._computedStale = null;
    node._computedTouched = true;
    syncCssAnimations(node, cachedHit);
    stats.hits += 1;
    stats.sharedAssignments += 1;
    return cachedHit;
  }

  // 首见即写（无 Bloom 推迟、无深拷贝、无 freeze）：跑基线拿原生结果引用后直接存引用
  stats.misses += 1;
  const tc0 = performance.now();
  const computed = resolveComputedStyleBase(node, rules, variables);
  stats.computeMs += performance.now() - tc0;
  stats.computeCount += 1;
  if (isPlainComputedValues(computed)) {
    cache.set(key, computed);
    while (cache.size > COMPUTED_SNAPSHOT_CACHE_LIMIT) {
      cache.delete(cache.keys().next().value);
    }
    node._computed = computed; // 与基线赋值一致（基线内部已赋值同一对象）
    stats.storeCount += 1;
    stats.snapshotWrites += 1; // 兼容旧字段名
  } else {
    stats.uncachedUnsupported += 1;
  }
  return computed;
}

export function resolveComputedStyle(node, rules = [], variables = {}) {
  if (globalThis.__typoraEnableComputedContentCache !== true) {
    return resolveComputedStyleBase(node, rules, variables);
  }
  return resolveComputedStyleViaContentCache(node, rules, variables);
}

/** Read a computed value with the CSS initial value as fallback. */
export function computedValue(node, name) {
  const key = stylePropKey(String(name));
  const computed = node?._computed;
  if (computed && key in computed && computed[key] !== undefined) return computed[key];
  if (key in INITIAL_STYLE) return INITIAL_STYLE[key];
  if (key === 'display') return defaultDisplay(node?.tagName);
  return '';
}

/**
 * Set an event field even when the object is a real `Event` with a read-only
 * getter: an own property shadows the prototype accessor.
 */
function defineEventField(event, name, value) {
  // 合成事件都是普通对象：直接赋值等价于 defineProperty 的默认数据属性，
  // 只有真实 Event（原型上的只读访问器）才需要 defineProperty 遮蔽。
  if (globalThis.__typoraDisableDispatchFastPath !== true) {
    const proto = Object.getPrototypeOf(event);
    if (proto === Object.prototype || proto === null) {
      try { event[name] = value; return; } catch { /* 冻结对象落入 defineProperty 兜底 */ }
    }
  }
  try {
    Object.defineProperty(event, name, { value, configurable: true, writable: true, enumerable: true });
  } catch {
    // A frozen event keeps its own value; the walk continues regardless.
  }
}

// #206：UINode('img') 的 DOM 读回与异步 load/error 加载桥。桥由 installDomShim 注入 platform.loadImage；
// 状态存模块级 WeakMap（非 img 节点零新增实例字段/分配），getter 只读 O(1)，事件仅在图片加载 settle 时异步派发一次。
let uiImgLoadBridge = null;
const IMG_URL_PROMISE_CACHE = new Map();
const IMG_READBACK_STATE = new WeakMap();
const IMG_URL_CACHE_LIMIT = 512;

export function setUiImgLoadBridge(fn) {
  const prev = uiImgLoadBridge;
  uiImgLoadBridge = typeof fn === 'function' ? fn : null;
  IMG_URL_PROMISE_CACHE.clear();
  return prev;
}

function imgStateOf(node) {
  let st = IMG_READBACK_STATE.get(node);
  if (!st) {
    st = { complete: true, naturalWidth: 0, naturalHeight: 0, currentSrc: '', loadingSrc: '', loadSeq: 0 };
    IMG_READBACK_STATE.set(node, st);
  }
  return st;
}

function resetImgReadback(node) {
  const st = imgStateOf(node);
  st.loadSeq += 1;
  st.loadingSrc = '';
  st.complete = true;
  st.naturalWidth = 0;
  st.naturalHeight = 0;
  st.currentSrc = '';
}

function sharedImgLoadPromise(url) {
  let p = IMG_URL_PROMISE_CACHE.get(url);
  if (p) return p;
  try {
    p = Promise.resolve(uiImgLoadBridge(url)).then(
      (r) => (r && typeof r === 'object' ? r : null),
      () => null
    );
  } catch {
    p = Promise.resolve(null);
  }
  if (IMG_URL_PROMISE_CACHE.size >= IMG_URL_CACHE_LIMIT) {
    const oldest = IMG_URL_PROMISE_CACHE.keys().next();
    if (!oldest.done) IMG_URL_PROMISE_CACHE.delete(oldest.value);
  }
  IMG_URL_PROMISE_CACHE.set(url, p);
  return p;
}

function startImgLoad(node, url, force = true) {
  if (!uiImgLoadBridge) return;
  const st = imgStateOf(node);
  if (!force && st.loadingSrc === url) return;
  st.loadSeq += 1;
  const seq = st.loadSeq;
  st.complete = false;
  st.naturalWidth = 0;
  st.naturalHeight = 0;
  st.currentSrc = '';
  if (!url) {
    st.loadingSrc = '';
    st.complete = true;
    return;
  }
  st.loadingSrc = url;
  sharedImgLoadPromise(url).then((result) => {
    // 微任务回调：必然晚于设置 src 所在的同步脚本 tick；loadSeq 防止旧响应覆盖新 src 或重复派发事件。
    const cur = IMG_READBACK_STATE.get(node);
    if (!cur || cur.loadSeq !== seq || !node.attrs || node.attrs.src !== url) return;
    cur.loadingSrc = '';
    if (result) {
      cur.complete = true;
      cur.naturalWidth = Number(result.naturalWidth ?? result.width) || 0;
      cur.naturalHeight = Number(result.naturalHeight ?? result.height) || 0;
      let cs = url;
      try {
        const im = result.image;
        if (im && im.currentSrc) cs = String(im.currentSrc);
        else if (im && im.src) cs = String(im.src);
      } catch { /* 非 DOM 图像句柄时用原始 url */ }
      cur.currentSrc = cs;
      node.dispatchEvent({ type: 'load', bubbles: false });
    } else {
      // 与 Chrome 失败语义对齐：加载结束（complete=true）、naturalWidth/Height 为 0 并触发 error 回调，不静默挂死。
      cur.complete = true;
      cur.naturalWidth = 0;
      cur.naturalHeight = 0;
      cur.currentSrc = '';
      node.dispatchEvent({ type: 'error', bubbles: false });
    }
  });
}

export function hydrateImgLoadsUnder(root) {
  if (!root || !uiImgLoadBridge) return;
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (node.nodeType === 1 && node.tagName === 'IMG') {
      const src = node.attrs && node.attrs.src ? String(node.attrs.src) : '';
      const st = IMG_READBACK_STATE.get(node);
      if (src && (!st || (!st.complete && st.loadingSrc !== src))) startImgLoad(node, src, false);
    }
    for (const child of node._children || []) stack.push(child);
  }
}

export class UINode {
  constructor(type = 'div', options = {}) {
    this.tagName = String(type).toUpperCase();
    this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
    this.id = options.id || '';
    this.role = options.role || null;
    this.attrs = { ...(options.attrs || {}) };
    this.data = { ...(options.data || {}) };
    this._classes = new Set(options.class ? String(options.class).split(/\s+/) : []);
    this.style = new Style(this);
    this.classList = new ClassList(this);
    // The retained tree keeps every child in one array so layout and painting see
    // text nodes; the DOM-facing views below filter down to what a real DOM
    // reports (children: elements only, childNodes: no generated boxes).
    this._children = [];
    this.parentElement = null;
    this._text = options.text || '';
    this._hidden = !!options.hidden;
    this.dirty = { layout: true, paint: true };
    this.layout = { x: 0, y: 0, w: 0, h: 0 };
    this._listeners = new Map();
    this._clip = false;
    this._focused = false;
    this._focusVisible = false;
    this._computed = null;
    this._computedStale = null;
    this._computedTouched = false;
    // boot 期由规则派生、拍平进 style 的键；resolveComputedStyle 不把它们当内联。
    this._bootRuleKeys = null;
    this.baseStyle = null;
    // Resolved padding/border of the last layout pass, written by the layout
    // backend so clientWidth can report the padding box without duplicating
    // the length resolver here.
    this._frame = null;
    if (this.tagName === 'IMG' && this.attrs.src) startImgLoad(this, String(this.attrs.src));
  }

  get nodeName() { return this.tagName; }
  /** Internal generated box marker (`::before` / `::after`); layout & paint read it. */
  get pseudo() { return this._pseudo || ''; }
  /** `img.src = url` is a property in the DOM; the painter draws from `attrs`. */
  get src() { return this.attrs.src || ''; }
  set src(value) {
    this.attrs.src = String(value == null ? '' : value);
    notePseudoAttrChange(this);
    // A new source changes the intrinsic size, so the box has to be re-laid out.
    recordStyleMutation(this, 'src', 'self');
    this.markDirty('layout');
    if (this.tagName === 'IMG') startImgLoad(this, this.attrs.src);
  }
  get complete() {
    if (this.tagName !== 'IMG') return undefined;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.complete : !(this.attrs && this.attrs.src);
  }
  get naturalWidth() {
    if (this.tagName !== 'IMG') return undefined;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.naturalWidth : 0;
  }
  get naturalHeight() {
    if (this.tagName !== 'IMG') return undefined;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.naturalHeight : 0;
  }
  get currentSrc() {
    if (this.tagName !== 'IMG') return undefined;
    const st = IMG_READBACK_STATE.get(this);
    return st ? st.currentSrc : '';
  }
  get ownerDocument() {
    // 文档对象挂在 body 上；从子节点往上走时要保留沿途第一个非空引用。
    if (this._ownerDocument) return this._ownerDocument;
    let node = this;
    while (node.parentElement) node = node.parentElement;
    return node._ownerDocument || null;
  }
  /** Real DOM children: text nodes and generated boxes are not elements. */
  get children() {
    return this._children.filter((child) => child.nodeType === 1 && !child._pseudo);
  }

  /** Real DOM childNodes: everything the document holds, generated boxes aside. */
  get childNodes() {
    return this._children.filter((child) => !child._pseudo);
  }

  get firstChild() { return this.childNodes[0] || null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
  get firstElementChild() { return this._children.find((child) => child.nodeType === 1 && !child._pseudo) || null; }
  get lastElementChild() {
    for (let index = this._children.length - 1; index >= 0; index--) {
      if (this._children[index].nodeType === 1 && !this._children[index]._pseudo) return this._children[index];
    }
    return null;
  }
  get childElementCount() { return this.children.length; }
  get nextElementSibling() {
    const parent = this.parentElement;
    if (!parent) return null;
    const index = parent._children.indexOf(this);
    for (let cursor = index + 1; cursor < parent._children.length; cursor++) {
      if (parent._children[cursor].nodeType === 1 && !parent._children[cursor]._pseudo) return parent._children[cursor];
    }
    return null;
  }
  get previousElementSibling() { return previousElementSibling(this); }
  get className() { return this.classList.value; }
  set className(value) { this.classList.value = value; }
  get id() { return this._id || ''; }
  set id(value) {
    const next = value == null ? '' : String(value);
    if (this._id === next) return;
    this._id = next;
    notePseudoAttrChange(this);
    clearRuleCandidateCache(this);
    invalidateSelectorCache();
    // `id` 是属性反射：运行时直接改 id 与 setAttribute('id') 一样，可能改变
    // #id / :has(#id) 等选择器的计算样式，并可能改变几何。构造函数阶段还未
    // 建立 dirty 槽位，此时只记录值。
    if (this.dirty) {
      recordStyleMutation(this, 'id', STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
      this.markDirty('style');
      this.markDirty('layout');
    }
  }

  get title() { return this.attrs.title ?? ''; }
  set title(value) { this.attrs.title = String(value ?? ''); notePseudoAttrChange(this); }
  /** `input/button.type` reflects the attribute (ASCII lowercase), like the DOM IDL. */
  get type() {
    const stored = this.attrs ? this.attrs.type : undefined;
    if (stored != null) return String(stored).toLowerCase();
    const tag = String(this.tagName || '').toLowerCase();
    if (tag === 'button') return 'submit';
    if (tag === 'input') return 'text';
    if (tag === 'select') return 'select-one';
    if (tag === 'textarea') return 'textarea';
    return '';
  }
  set type(value) {
    const next = String(value ?? '').toLowerCase();
    if (this.attrs.type === next) return;
    this.attrs.type = next;
    notePseudoAttrChange(this);
    // input[type=range] 等属性选择器规则按 attrs 命中；改动可能改变几何。
    if (this.dirty) {
      recordStyleMutation(this, 'type', STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
      this.markDirty('style');
      this.markDirty('layout');
    }
  }
  /** `input.checked` reflects the attribute, like the DOM property. */
  get checked() { return this.attrs.checked != null && this.attrs.checked !== 'false'; }
  set checked(value) {
    if (value) this.attrs.checked = 'true';
    else delete this.attrs.checked;
    notePseudoAttrChange(this);
    this.markDirty('paint');
  }
  get disabled() { return !!this.attrs.disabled; }
  set disabled(value) { this.attrs.disabled = !!value; notePseudoAttrChange(this); this.markDirty('paint'); }
  get tabIndex() {
    const attrs = this.attrs || {};
    const explicit = attrs.tabindex ?? attrs.tabIndex;
    if (explicit != null) {
      const parsed = Number(explicit);
      return Number.isFinite(parsed) ? Math.trunc(parsed) : -1;
    }
    // HTML tabIndex IDL default: 0 for inherently focusable controls, -1 otherwise.
    // Before this, default buttons returned -1 and core.js focusables() filtered them
    // all out (dialogs without [data-autofocus] never received initial focus). Explicit
    // tabindex (including -1) still wins; disabled controls remain excluded by
    // disabled checks in callers.
    const tag = String(this.tagName || '').toLowerCase();
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') return 0;
    return -1;
  }
  set tabIndex(value) {
    const next = Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : 0;
    this.attrs.tabindex = next;
    delete this.attrs.tabIndex;
    notePseudoAttrChange(this);
  }

  // Reading geometry forces a synchronous layout, like a browser does.
  // clientWidth/clientHeight are the padding box, offsetWidth/offsetHeight the
  // border box (CSSOM View); games size canvases from clientWidth.
  get clientWidth() {
    flushLayout();
    const b = clientBorderInsets(this);
    return Math.round(Math.max(0, this.layout.w - (b.left + b.right)));
  }
  get clientHeight() {
    flushLayout();
    const b = clientBorderInsets(this);
    return Math.round(Math.max(0, this.layout.h - (b.top + b.bottom)));
  }
  get clientLeft() { flushLayout(); return clientBorderInsets(this).left; }
  get clientTop() { flushLayout(); return clientBorderInsets(this).top; }
  get offsetWidth() { flushLayout(); return Math.round(this.layout.w); }
  get offsetHeight() { flushLayout(); return Math.round(this.layout.h); }
  get scrollTop() { return this.data.scrollTop || 0; }
  // 滚动会改变「哪些元素在视口里」：绘制端按视口裁剪，必须重收一次清单，
  // 否则滚出去的旧内容不会消失、滚进来的新内容不会出现。
  // 先按内容范围钳住，`scrollTop = 9999` 不能把内容滚出天际。
  set scrollTop(value) {
    flushLayout();
    const max = Math.max(0, this.scrollHeight - this.clientHeight);
    const next = Math.max(0, Math.min(max, Number(value) || 0));
    if (next === this.scrollTop) return;
    this.data.scrollTop = next;
    markScrollOffsetDirty(this);
    this.dispatchEvent({ type: 'scroll', bubbles: false });
  }
  get scrollLeft() { return this.data.scrollLeft || 0; }
  set scrollLeft(value) {
    flushLayout();
    const max = Math.max(0, this.scrollWidth - this.clientWidth);
    const next = Math.max(0, Math.min(max, Number(value) || 0));
    if (next === this.scrollLeft) return;
    this.data.scrollLeft = next;
    markScrollOffsetDirty(this);
    this.dispatchEvent({ type: 'scroll', bubbles: false });
  }
  get scrollWidth() {
    flushLayout();
    return Math.max(this.clientWidth, contentExtent(this).right - this.layout.x - this.clientLeft);
  }
  get scrollHeight() {
    flushLayout();
    // includeSelfBox=false：不把自身 border-box 底当作子内容底，避免短内容时把底 padding 加到 layout.h 上虚增范围。
    const contentBottom = contentExtent(this, false).bottom - this.layout.y - this.clientTop;
    // CSSOM View：可滚动容器（overflow auto/scroll/overlay 及可编程滚动的 hidden）的滚动范围
    // 包含底部 padding；Chrome 实测 overflow:visible / clip 的 scrollHeight 不计底部 padding（562 vs 580）。
    // 只在 scrollHeight 补自身 paddingBottom，横向 scrollWidth 与 clientTop/布局公式保持原样。
    const style = layoutStyleOf(this);
    const overflowY = String(style.overflowY || style.overflow || "visible").trim().toLowerCase();
    let padBottom = 0;
    if (isScrollContainer(style) || overflowY === "hidden") {
      if (this._frame && Number.isFinite(Number(this._frame.paddingBottom))) {
        padBottom = Number(this._frame.paddingBottom);
      } else {
        const fontPx = Number.parseFloat(String(style.fontSize || 16)) || 16;
        // CSS 垂直 padding 的百分比相对包含块宽度解析（非自身宽度）。
        const parentW = this.parentElement && this.parentElement.layout ? Number(this.parentElement.layout.w) : 0;
        const refWidth = Number.isFinite(parentW) && parentW > 0 ? parentW : this.layout.w;
        padBottom = Number(lengthPx(style.paddingBottom, refWidth, fontPx)) || 0;
      }
    }
    return Math.max(this.clientHeight, contentBottom + padBottom);
  }
  scrollTo(options, y) {
    if (options && typeof options === 'object') {
      if (options.left != null) this.scrollLeft = options.left;
      if (options.top != null) this.scrollTop = options.top;
    } else {
      this.scrollLeft = options;
      if (y != null) this.scrollTop = y;
    }
  }
  scrollBy(options, y) {
    if (options && typeof options === 'object') {
      if (options.left != null) this.scrollLeft = this.scrollLeft + Number(options.left);
      if (options.top != null) this.scrollTop = this.scrollTop + Number(options.top);
    } else {
      this.scrollLeft = this.scrollLeft + Number(options || 0);
      if (y != null) this.scrollTop = this.scrollTop + Number(y);
    }
  }
  scrollIntoView() {
    for (let parent = this.parentElement; parent; parent = parent.parentElement) {
      const style = layoutStyleOf(parent);
      if (!isScrollContainer(style)) continue;
      const top = this.layout.y - parent.layout.y - parent.clientTop;
      const left = this.layout.x - parent.layout.x - parent.clientLeft;
      if (top < parent.scrollTop) parent.scrollTop = top;
      else if (top + this.layout.h > parent.scrollTop + parent.clientHeight) {
        parent.scrollTop = top + this.layout.h - parent.clientHeight;
      }
      if (left < parent.scrollLeft) parent.scrollLeft = left;
      else if (left + this.layout.w > parent.scrollLeft + parent.clientWidth) {
        parent.scrollLeft = left + this.layout.w - parent.clientWidth;
      }
    }
  }

  get dataset() {
    const node = this;
    return new Proxy({}, {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        const value = node.attrs['data-' + camelToKebab(prop)];
        return value == null ? undefined : String(value);
      },
      set(_target, prop, value) {
        node.setAttribute('data-' + camelToKebab(String(prop)), value);
        return true;
      },
      has(_target, prop) {
        return typeof prop === 'string' && ('data-' + camelToKebab(prop)) in node.attrs;
      },
      ownKeys() {
        return Object.keys(node.attrs)
          .filter((key) => key.startsWith('data-'))
          .map((key) => key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase()));
      },
      getOwnPropertyDescriptor() { return { configurable: true, enumerable: true, writable: true }; }
    });
  }

  get textContent() {
    if (this.nodeType === 3) return this._text;
    // Generated content is not part of textContent: a browser does not report a
    // ::before string through it, and neither does this tree.
    const kids = this._children.filter((child) => !child._pseudo);
    if (!kids.length) return this._text;
    return this._text + kids.map((child) => child.textContent).join('');
  }
  set textContent(value) {
    const text = String(value ?? '');
    // 值和当前内容完全一样时，浏览器不会产生可见变化；不重建文本节点，
    // 也不标脏。羊了个羊的 updateHud 每次点牌都会把 4 个未变的工具计数、
    // 卡槽 “0 / 7” 重新写一遍，旧实现每次都会把 .play-ui 标成 layout。
    if (this.nodeType === 3) {
      if (this._text === text) return;
    } else if (this._children.length === 1) {
      const only = this._children[0];
      if (only.nodeType === 3 && !only._pseudo && only._text === text) return;
      // 单行文本且新旧宽度/字体自然行高一致：父盒尺寸不变，不必重排。
      // 羊了个羊的 HUD 数字（36→35、1→2）与 “0 / 7”→“1 / 7” 都走这条，
      // 能把点牌时 .hud 的 Rust 布局/测量整段省掉。
      if (only.nodeType === 3 && !only._pseudo && textWidthHook) {
        const lines = Array.isArray(this.lines) ? this.lines : [];
        const style = layoutStyleOf(this);
        const whiteSpace = String(style.whiteSpace || "normal").toLowerCase();
        if (lines.length === 1 && !/[\r\n]/.test(text) && !/[\r\n]/.test(only._text)
          && !whiteSpace.includes("pre")) {
          try {
            const fast = globalThis.__typoraDisableTextContentFastPath !== true;
            const probe = globalThis.__typoraTextUpdateProbe;
            const cached = fast ? this._textWidthCache : null;
            const cacheUsable = !!(cached && cached.style === style && cached.text === only._text);
            let before;
            if (cacheUsable) {
              before = cached.metrics;
              if (probe && typeof probe === 'object') probe.cachedOldMeasurements = (probe.cachedOldMeasurements || 0) + 1;
            } else {
              before = textWidthHook(this, only._text);
              if (probe && typeof probe === 'object') probe.measureCalls = (probe.measureCalls || 0) + 1;
            }
            const after = textWidthHook(this, text);
            if (probe && typeof probe === 'object') probe.measureCalls = (probe.measureCalls || 0) + 1;
            if (before && after
              && Number.isFinite(before.width) && Number.isFinite(after.width)
              && Math.abs(before.width - after.width) < 0.01
              && Math.abs((before.normalLineHeight || 0) - (after.normalLineHeight || 0)) < 0.01) {
              // 同一帧里本节点若已有非文本改动（class/style/layout），这一帧不能只刷新文字计划。
              const hadOtherSource = !!(this._styleSource
                || (this.dirty && this.dirty.layout)
                || (this._paintSource && !this._paintTextSource));
              only._text = text;
              this.lines = [{ ...lines[0], text, end: text.length }];
              recordTextMutation(this);
              this.markDirty("paint");
              const skipInvalidate = fast && !TEXT_CONTENT_INVALIDATES_COMPUTED;
              if (skipInvalidate) {
                this._textWidthCache = { style, text, metrics: after };
                if (!hadOtherSource) this._paintTextSource = true;
              } else {
                this.invalidateComputed();
                this._textWidthCache = null;
              }
              if (probe && typeof probe === 'object') {
                if (fast) probe.fastUpdates = (probe.fastUpdates || 0) + 1;
                if (skipInvalidate) probe.invalidationSkipped = (probe.invalidationSkipped || 0) + 1;
              }
              return;
            }
          } catch { /* 度量不可用时走正常重排 */ }
        }
      }
    }
    // 单个文本子节点被另一个文本节点替换（宽度变化分支）：元素子节点结构不变，
    // + / ~ / :last-child / :has(元素) 等结构选择器不会翻转；只有 :empty / :has(文本内容)
    // / ::first-letter / ::first-line 这类内容依赖规则需要清计算样式。这里保留 Text
    // 节点替换的 DOM 语义（仍是新 Text 节点），只绕开 appendChild 的整条祖先失效链。
    const onlyTextChild = this.nodeType === 1 && this._children.length === 1
      && this._children[0].nodeType === 3 && !this._children[0]._pseudo;
    if (onlyTextChild && globalThis.__typoraDisableTextReplaceNoInvalidate !== true) {
      const old = this._children[0];
      old.parentElement = null;
      this._children.length = 0;
      this._textWidthCache = null;
      this._paintTextSource = false;
      this._text = '';
      if (text !== '') {
        const node = new UINode('#text');
        node._text = text;
        node.parentElement = this;
        this._children.push(node);
      }
      recordTextMutation(this);
      this.markDirtyAggregate('layout');
      if (this._children.length) this._children[0].markDirtySource('layout');
      else this.markDirtySource('layout');
      if (TEXT_CONTENT_INVALIDATES_COMPUTED) {
        this.invalidateComputed();
        this.invalidateAncestorComputed();
      }
      this.markDirty('paint');
      return;
    }
    this._textWidthCache = null;
    this._paintTextSource = false;
    if (this._children.some((child) => child.nodeType !== 3)) invalidateSelectorCache();
    for (const child of this._children) {
      if (child.nodeType !== 3) recordStructureMutation(this, child, 'remove');
      child.parentElement = null;
    }
    this._children.length = 0;
    if (this.nodeType === 3) {
      this._text = text;
    } else {
      // DOM semantics: assigning textContent replaces the children with one
      // Text node. Keeping the string on the element instead would hide it
      // from flow layout, which measures children, so an element whose text
      // came from textContent/innerText collapsed to a 0x0 box.
      this._text = '';
      if (text !== '') {
        const node = new UINode('#text');
        node._text = text;
        this.appendChild(node);
      }
    }
    recordTextMutation(this);
    this.markDirty('paint');
    this.invalidateComputed();
  }

  get innerHTML() { return this.textContent; }
  set innerHTML(html) {
    if (observerOverflowFixDisabled() || treeMutationDisabled()) {
      this.textContent = '';
      for (const node of parseFragment(html)) this.appendChild(node);
      return;
    }
    // 观察器溢出修复：整段 innerHTML 重建先暂停细粒度记录，避免临时片段节点/
    // 中间重渲染把记录缓冲灌满；只保留旧顶层子节点 remove、目标重建与文本记录，
    // 由 v2 后端按结构父节点深建新子树（几何口径不变）。
    const previous = [];
    for (const child of this._children) {
      if (child.nodeType !== 3) previous.push(child);
    }
    TREE_MUTATION_SUSPEND += 1;
    try {
      this.textContent = '';
      for (const node of parseFragment(html)) this.appendChild(node);
    } finally {
      TREE_MUTATION_SUSPEND -= 1;
    }
    for (const child of previous) {
      pushTreeMutation('structure', this, { parent: this, child, op: 'remove' });
    }
    pushTreeMutation('structure', this, { parent: this, child: null, op: 'rebuild' });
    pushTreeMutation('text', this, { scope: 'self' });
  }

  get innerText() { return this.textContent; }
  set innerText(value) { this.textContent = value; }

  get hidden() { return this._hidden; }
  set hidden(value) {
    const next = !!value;
    if (this._hidden !== next) {
      this._hidden = next;
      // `hidden` 是布尔属性，必须反射回 attrs：作者样式里可以写 `[hidden]` 规则
      // （羊了个羊用 `[hidden]{display:none !important}`），取消隐藏时要让它停止匹配。
      // 只改内存标志并把 display 留在缓存里，盒子就再也回不来。
      if (next) this.attrs.hidden = '';
      else delete this.attrs.hidden;
      notePseudoAttrChange(this);
      recordStyleMutation(this, 'hidden', STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
      this.markDirty('layout');
      this.invalidateComputed();
      if (STYLE_CHANGE_INVALIDATES_ANCESTORS) this.invalidateAncestorComputed();
    }
  }

  /**
   * Does this node take part in layout? `display: none` (and the `hidden`
   * attribute) take it out; `visibility: hidden` does not — the box keeps its
   * geometry and only stops painting, so layout and measurement must still see
   * it. Conflating the two collapsed every `visibility: hidden` spacer.
   */
  get visible() {
    if (this.hidden) return false;
    return String(layoutStyleOf(this).display) !== 'none';
  }

  /** Does this node paint? A hidden-but-present box still occupies space. */
  get painted() {
    // 命中/绘制都要读它：一次样式查表同时判 display/visibility，别再各查一次。
    if (this.hidden) return false;
    const style = layoutStyleOf(this);
    if (String(style.display) === 'none') return false;
    return String(style.visibility || 'visible') !== 'hidden';
  }

  appendChild(child) {
    if (!child) return child;
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this._children.push(child);
    // 新增子节点只把父级标成聚合脏（决定这一帧要不要重排），真正的布局源是新节点。
    // 之前直接对父级 markDirty('layout') 会把 body 当成源：追加一个 fixed 浮层
    // （飞牌）也会被 layoutPlan 判成「必须整页重排」。
    recordStructureMutation(this, child, 'insert');
    this.markDirtyAggregate('layout');
    child.markDirtySource('layout');
    if (child.nodeType !== 3) invalidateSelectorCache();
    if (APPEND_INVALIDATES_COMPUTED) {
      this.invalidateComputed();
      this.invalidateAncestorComputed();
    }
    return child;
  }

  insertBefore(child, reference) {
    if (!reference) return this.appendChild(child);
    const index = this._children.indexOf(reference);
    if (index < 0) return this.appendChild(child);
    if (child.parentElement) child.parentElement.removeChild(child);
    const firstBeforeInsert = firstElementChildOfElement(this);
    child.parentElement = this;
    this._children.splice(index, 0, child);
    if (child.nodeType !== 3) invalidateSelectorCache();
    if (FIRST_CHILD_ONLY_STRUCTURE) {
      // inserted before the previous first element child -> it loses :first-child
      recordStructureMutation(this, child, 'insert');
      this.markDirtyAggregate('layout');
      child.markDirtySource('layout');
      const firstAfter = firstElementChildOfElement(this);
      if (firstBeforeInsert && firstBeforeInsert !== child && firstAfter !== firstBeforeInsert) firstBeforeInsert.markDirty('style');
      return child;
    }
    recordStructureMutation(this, child, 'insert');
    this.markDirtyAggregate('layout');
    child.markDirtySource('layout');
    if (STRUCTURE_INVALIDATES_COMPUTED) {
      this.invalidateComputed();
      this.invalidateAncestorComputed();
    }
    return child;
  }

  removeChild(child) {
    const index = this._children.indexOf(child);
    if (index >= 0) {
      const wasFirstElement = child && child.nodeType === 1 && !child._pseudo && firstElementChildOfElement(this) === child;
      this._children.splice(index, 1);
      child.parentElement = null;
      recordStructureMutation(this, child, 'remove', index);
      this.markDirtyAggregate('layout');
      DIRTY_AGGREGATE_ROOTS.add(this);
      MUTATION_EPOCH += 1;
      if (child.nodeType !== 3) invalidateSelectorCache();
      if (FIRST_CHILD_ONLY_STRUCTURE) {
        if (wasFirstElement) {
          const firstAfter = firstElementChildOfElement(this);
          if (firstAfter) firstAfter.markDirty('style');
        }
      } else if (STRUCTURE_INVALIDATES_COMPUTED) {
        this.invalidateComputed();
        this.invalidateAncestorComputed();
      }
    }
    return child;
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node == null) continue;
      this.appendChild(typeof node === 'string' ? new UINode('#text', { text: node }) : node);
    }
  }
  prepend(...nodes) {
    const reference = this.firstChild;
    for (const node of nodes) {
      if (node == null) continue;
      this.insertBefore(typeof node === 'string' ? new UINode('#text', { text: node }) : node, reference);
    }
  }

  /* ---- Element.insertAdjacent* / before / after / replaceWith ---- */

  /** Where insertAdjacent* inserts, in the same terms insertBefore uses. */
  _adjacentPoint(position) {
    const where = String(position == null ? '' : position).trim().toLowerCase();
    const parent = this.parentElement;
    if (where === 'beforebegin') return parent ? { parent, reference: this } : null;
    if (where === 'afterbegin') return { parent: this, reference: this._children[0] || null };
    if (where === 'beforeend') return { parent: this, reference: null };
    if (where === 'afterend') {
      if (!parent) return null;
      const index = parent._children.indexOf(this);
      return { parent, reference: parent._children[index + 1] || null };
    }
    return null;
  }

  insertAdjacentElement(position, element) {
    const point = this._adjacentPoint(position);
    if (!point || !element || element.nodeType == null) return null;
    point.parent.insertBefore(element, point.reference);
    return element;
  }

  insertAdjacentText(position, text) {
    return this.insertAdjacentElement(position, new UINode('#text', { text: String(text == null ? '' : text) }));
  }

  insertAdjacentHTML(position, markup) {
    const point = this._adjacentPoint(position);
    if (!point) return;
    const holder = new UINode('div');
    holder.innerHTML = String(markup == null ? '' : markup);
    for (const child of [...holder._children]) point.parent.insertBefore(child, point.reference);
  }

  before(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    for (const node of nodes) {
      if (node == null) continue;
      parent.insertBefore(typeof node === 'string' ? new UINode('#text', { text: node }) : node, this);
    }
  }

  after(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent._children.indexOf(this);
    const reference = parent._children[index + 1] || null;
    for (const node of nodes) {
      if (node == null) continue;
      parent.insertBefore(typeof node === 'string' ? new UINode('#text', { text: node }) : node, reference);
    }
  }

  replaceWith(...nodes) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent._children.indexOf(this);
    const reference = parent._children[index + 1] || null;
    for (const node of nodes) {
      if (node == null) continue;
      parent.insertBefore(typeof node === 'string' ? new UINode('#text', { text: node }) : node, reference);
    }
    this.remove();
  }

  /**
   * Web Animations API (P0). Animations are advanced by tickAnimations(now),
   * which the host calls from its rAF loop; this node only owns the objects.
   */
  getAnimations() { return activeAnimationsOf(this); }

  animate(keyframes, options) {
    return createAnimation(this, keyframes, options);
  }

  getRootNode() {
    let current = this;
    while (current.parentElement) current = current.parentElement;
    return current;
  }

  /**
   * Lit renders into a shadow root. Emulating one would put every child one box
   * deeper and change the geometry, so the host itself plays the root.
   */
  attachShadow() {
    this._shadowRoot = this;
    return this;
  }

  get shadowRoot() { return this._shadowRoot || null; }

  replaceChildren(...nodes) {
    for (const child of [...this._children]) this.removeChild(child);
    this.append(...nodes);
  }
  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
    // An animation keeps a closure and an overlay on the node; dropping the
    // node without cancelling leaks both and can repaint a detached ghost.
    cancelAnimationsFor(this);
  }
  contains(node) {
    let current = node;
    while (current) {
      if (current === this) return true;
      current = current.parentElement;
    }
    return false;
  }

  setAttribute(name, value) {
    const key = String(name);
    if (key === 'class') { this.className = value; return; }
    if (key === 'id') this.id = String(value);
    else {
      this.attrs[key] = value;
      // `hidden` is a boolean attribute: presence hides the node even when the
      // value is an empty string, and games toggle it through setAttribute too.
      if (key === 'hidden') this.hidden = true;
    }
    notePseudoAttrChange(this);
    // 游戏常用 data-* 存 JS 状态（羊了个羊的槽位 state/tile），CSS 完全没引用它；
    // 这类属性变化不影响样式/几何，不能每帧把 .play-ui 标成 layout。
    if (key.startsWith('data-') && !ATTRIBUTE_NAMES.has(key)) return;
    // 属性选择器 / attr() 可能改变几何，沿用保守口径：样式失效且重排一次。
    recordStyleMutation(this, key, STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
    this.markDirty('style');
    this.markDirty('layout');
    if (key === 'src' && this.tagName === 'IMG') startImgLoad(this, this.attrs.src == null ? '' : String(this.attrs.src));
  }
  getAttribute(name) {
    if (name === 'id') return this.id;
    if (name === 'class') return this.className;
    return this.attrs[name];
  }
  getAttributeNames() { return Object.keys(this.attrs); }
  hasAttribute(name) { return this.getAttribute(name) !== undefined; }
  removeAttribute(name) {
    if (name === 'id') this.id = '';
    else if (name === 'class') this.className = '';
    else {
      delete this.attrs[name];
      if (String(name) === 'src' && this.tagName === 'IMG') resetImgReadback(this);
      if (name === 'tabindex' || name === 'tabIndex') { delete this.attrs.tabindex; delete this.attrs.tabIndex; }
      if (name === 'hidden') this.hidden = false;
    }
    notePseudoAttrChange(this);
    if (String(name).startsWith('data-') && !ATTRIBUTE_NAMES.has(String(name))) return;
    recordStyleMutation(this, String(name), STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree');
    if (LEGACY_LAYOUT_CLASSIFICATION) {
      this.markDirty('paint');
      this.invalidateComputed();
      if (STYLE_CHANGE_INVALIDATES_ANCESTORS) this.invalidateAncestorComputed();
    } else {
      // 与 setAttribute 镜像：属性移除同样可能改变选择器/attr() 几何。
      this.markDirty('style');
      this.markDirty('layout');
    }
  }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.hasAttribute(name) : !!force;
    if (on) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return on;
  }

  querySelector(selector) {
    const text = String(selector);
    if (isSimpleCachedSelector(text)) {
      const probe = globalThis.__typoraQueryProbe;
      if (probe) probe.calls = (probe.calls || 0) + 1;
      return scanSimpleSelector(this, text.trim(), true);
    }
    return this.querySelectorAll(text)[0] || null;
  }
  querySelectorAll(selector) {
    const text = String(selector);
    const probe = globalThis.__typoraQueryProbe;
    if (probe) probe.calls = (probe.calls || 0) + 1;
    if (isSimpleCachedSelector(text)) return scanSimpleSelector(this, text.trim(), false);
    const found = [];
    if (probe) probe.scanCalls = (probe.scanCalls || 0) + 1;
    const visit = (node) => {
      for (const child of node._children) {
        if (probe) probe.scanNodes = (probe.scanNodes || 0) + 1;
        if (matches(child, text)) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }
  matches(selector) { return matches(this, selector); }
  closest(selector) {
    let node = this;
    while (node) {
      if (node.nodeType === 1 && matches(node, selector)) return node;
      node = node.parentElement;
    }
    return null;
  }

  /** Deep copy, attributes and inline style included (DOM `cloneNode`). */
  cloneNode(deep = false) {
    const copy = new UINode(this.nodeType === 3 ? '#text' : String(this.tagName).toLowerCase(), {
      id: this.id,
      role: this.role,
      attrs: { ...this.attrs },
      data: { ...this.data },
      class: this.className,
      text: this._text,
      hidden: this._hidden
    });
    Object.assign(copy.style._values, this.style._values);
    if (this._bootRuleKeys) copy._bootRuleKeys = new Set(this._bootRuleKeys);
    if (deep) {
      for (const child of this._children) {
        if (child._pseudo) continue;
        copy.appendChild(child.cloneNode(true));
      }
    }
    return copy;
  }

  addEventListener(type, handler, options) {
    if (typeof handler !== 'function') return;
    const signal = options && typeof options === 'object' ? options.signal : null;
    // { signal }：已中止的信号不注册（DOM 语义）；中止时摘掉本次注册。
    // 盒子头 bindInput 全走这条：不理它，Game 停止后旧监听会继续往已销毁的局里写。
    if (signal && signal.aborted) return;
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    const once = !!(options && typeof options === 'object' && options.once);
    const record = { handler, once };
    this._listeners.get(type).add(record);
    if (signal && typeof signal.addEventListener === 'function') {
      try {
        signal.addEventListener('abort', () => { this._listeners.get(type)?.delete(record); }, { once: true });
      } catch { /* signal 不可监听时按普通注册处理 */ }
    }
  }
  removeEventListener(type, handler) {
    const records = this._listeners.get(type);
    if (!records) return;
    for (const record of [...records]) {
      if (record.handler === handler) records.delete(record);
    }
  }
  /**
   * Dispatch with the browser contract: `target` stays the dispatching node,
   * `currentTarget` walks the ancestors, `stopPropagation` ends the walk,
   * `preventDefault` is reported back through the return value, and
   * `{ once: true }` removes the listener before it runs a second time.
   *
   * The event object is the caller's own: a real `Event` instance cannot have its
   * read-only fields assigned, so they are redefined as own properties — that is
   * how a handler can still see `event.target` and `defaultPrevented`.
   */
  dispatchEvent(event) {
    const evt = event && typeof event === 'object' ? event : { type: String(event) };
    if (!evt.type) return true;
    if (evt.type === 'keydown') noteKeyboardInput();
    if (evt.target == null) defineEventField(evt, 'target', this);
    // 合成事件（平台触摸转 pointer、focus 等）是没有 preventDefault/stopPropagation 的
    // 纯对象，游戏处理器里一句 e.preventDefault() 就会 TypeError 中断其余派发——
    // 在派发入口统一补齐浏览器契约方法（真实 Event 实例原型自带，不受影响）。
    if (typeof evt.preventDefault !== 'function') {
      evt.preventDefault = function () { defineEventField(evt, 'defaultPrevented', true); };
    }
    if (typeof evt.stopPropagation !== 'function') {
      evt.stopPropagation = function () { evt.cancelBubble = true; evt.propagationStopped = true; };
    }
    const bubbles = evt.bubbles !== false;
    const fastDispatch = globalThis.__typoraDisableDispatchFastPath !== true;
    let node = this;
    let lastNode = node;
    let stopped = false;
    while (node && !stopped) {
      lastNode = node;
      const listenerSet = node._listeners.get(evt.type);
      // 无监听者的祖先：旧路径仍逐层定 currentTarget、复制空数组（每层一次分配）。
      // 只在该层确实有监听者或 on* 处理器时才设置/派发，语义不变。
      if (fastDispatch && (!listenerSet || listenerSet.size === 0)) {
        const onHandler = node['on' + evt.type];
        if (typeof onHandler !== 'function') {
          if (!bubbles) break;
          node = node.parentElement;
          continue;
        }
        defineEventField(evt, 'currentTarget', node);
        onHandler.call(node, evt);
        if (evt.cancelBubble || evt.propagationStopped) stopped = true;
      } else {
        defineEventField(evt, 'currentTarget', node);
        const records = [...(listenerSet || [])];
        for (const record of records) {
          const handler = typeof record === 'function' ? record : record.handler;
          if (typeof handler !== 'function') continue;
          if (record && record.once) node.removeEventListener(evt.type, handler);
          handler.call(node, evt);
          if (evt.cancelBubble || evt.propagationStopped) { stopped = true; break; }
        }
        // Element `on*` properties (onanimationstart, onanimationend, ...) are
        // listeners too; games set them directly on nodes for CSS animations.
        const onHandler = node['on' + evt.type];
        if (typeof onHandler === 'function') {
          onHandler.call(node, evt);
          if (evt.cancelBubble || evt.propagationStopped) stopped = true;
        }
      }
      if (stopped) break;
      if (!bubbles) break;
      node = node.parentElement;
    }
    // Element bubbling ends at the topmost connected node (html / head); hand
    // the event to the shim's document → window stores unless propagation was
    // stopped or a detached subtree ended the walk early (PAT-02 / #158).
    if (!stopped && bubbles && eventBubbleTail && globalThis.__typoraDisableDocumentDelegation !== true) {
      eventBubbleTail(evt, lastNode);
    }
    defineEventField(evt, 'currentTarget', null);
    return !evt.defaultPrevented;
  }

  focus(options) {
    if (activeElementHook) activeElementHook(this);
    // 同一文档只有一个活动焦点：聚焦新元素时先 blur 旧元素，与浏览器一致。
    if (focusedNode && focusedNode !== this) focusedNode.blur();
    const explicit = options && typeof options === 'object' && typeof options.focusVisible === 'boolean'
      ? options.focusVisible : null;
    const visible = focusModalityDisabled()
      || (explicit != null ? explicit : (focusInputModality === 'keyboard' || isKeyboardTextEntry(this)));
    const changed = !this._focused || !!this._focusVisible !== !!visible;
    this._focused = true;
    this._focusVisible = visible;
    focusedNode = this;
    if (changed) invalidateFocusStyles(this);
    this.dispatchEvent({ type: 'focus', bubbles: false });
  }
  blur() {
    if (this._focused) {
      this._focused = false;
      this._focusVisible = false;
      if (focusedNode === this) focusedNode = null;
      invalidateFocusStyles(this);
      this.dispatchEvent({ type: 'blur', bubbles: false });
    }
  }

  getBoundingClientRect() {
    if (!canSkipLayoutFlush(this)) flushLayout();
    // Same accumulation as hit testing: layout x/y are pre-transform, so every
    // ancestor transform has to be applied, not just this node's own. A tray
    // centred with translateX(-50%) otherwise reported every slot half a panel
    // to the right and the flying tile landed outside the panel.
    return visualRectOf(this);
  }

  /**
   * CSSOM View getClientRects(): DOMRectList-like list of this element's border
   * boxes. The shim lays out one box per element, so a rendered element returns
   * a single rect identical to getBoundingClientRect(); elements that generate
   * no box (detached from the document, or hidden via display:none/hidden on
   * themselves or an ancestor) return an empty array-like list. Range has its
   * own empty stub and must not stand in for elements (PAT-36 follow-up).
   */
  getClientRects() {
    // ownerDocument walks the parent chain to the connected tree; detached
    // nodes created by createElement() have no owner document and no boxes.
    if (!this.ownerDocument) return [];
    if (!canSkipLayoutFlush(this)) flushLayout();
    for (let current = this; current; current = current.parentElement) {
      if (current.hidden) return [];
      const display = String(layoutStyleOf(current).display || '').trim().toLowerCase();
      if (display === 'none') return [];
    }
    const rect = visualRectOf(this);
    if (!rect) return [];
    const list = [rect];
    Object.defineProperty(list, 'item', {
      value(index) {
        const i = Number(index);
        return Number.isInteger(i) && i >= 0 && i < list.length ? list[i] : null;
      },
      enumerable: false,
      configurable: true
    });
    return list;
  }

  /** Invalidate cached computed styles for this subtree (cascade changed). */
  /**
   * 后代变化可能让祖先的匹配翻转（:has()、:empty 的祖先结果都取决于子树）：
   * 计算样式缓存只向下失效不够，祖先必须逐级清。类名/属性 setter 走
   * markDirty('style') 的聚合链已经向上清过，这条补结构变更的路径。
   */
  invalidateAncestorComputed() {
    for (let ancestor = this.parentElement; ancestor; ancestor = ancestor.parentElement) {
      ancestor._computed = null;
      ancestor._computedTouched = true;
    }
  }

  invalidateComputed() {
    if (this._computed == null && !this._computedTouched) return;
    if (this._computed != null) this._computedStale = this._computed;
    this._computed = null;
    this._computedTouched = true;
    for (const child of this._children) child.invalidateComputed();

}

  /**
   * 精确类失效（无 :has/+~ 规则时）：只清受后代选择器主体命中的后代子树，
   * 其余后代仅在自身继承属性或自定义属性确实变化时才级联清除。
   */
  invalidateComputedForClassChange(changedClasses) {
    if (!CLASS_ANCESTOR_READY || STYLE_CHANGE_INVALIDATES_ANCESTORS || CLASS_ANCESTOR_WILDCARD) {
      this.invalidateComputed();
      return;
    }
    let subjects = null;
    for (const cls of changedClasses) {
      const list = CLASS_ANCESTOR_RULES.get(cls);
      if (!list || !list.length) continue;
      if (!subjects) subjects = new Set();
      for (const selector of list) subjects.add(selector);
    }
    if (subjects) {
      const selectorList = [...subjects];
      const stack = [];
      for (const child of this._children || []) stack.push(child);
      while (stack.length) {
        const node = stack.pop();
        if (!node) continue;
        if (node.nodeType === 1 && !node._pseudo) {
          let hit = false;
          for (const selector of selectorList) {
            if (matches(node, selector)) { hit = true; break; }
          }
          if (hit) {
            node.invalidateComputed();
            continue;
          }
        }
        if (node._children && node._children.length) {
          for (const child of node._children) stack.push(child);
        }
      }
    }
    const prev = this._computed;
    if (prev == null) {
      this.invalidateComputed();
      return;
    }
    this._computedStale = prev;
    this._computed = null;
    this._computedTouched = true;
    const next = resolveComputedStyle(this, ACTIVE_RULES);
    if (next === prev) return;
    let inheritedChanged = false;
    for (const key of INHERITED_PROPS) {
      if (next[key] !== prev[key]) { inheritedChanged = true; break; }
    }
    if (!inheritedChanged) {
      const nextVars = next._vars;
      const prevVars = prev._vars;
      if (!!nextVars !== !!prevVars) inheritedChanged = true;
      else if (nextVars && !styleValueEquivalent(nextVars, prevVars)) inheritedChanged = true;
    }
    if (inheritedChanged) {
      for (const child of this._children) child.invalidateComputed();
    }


  }

  markDirty(kind = 'paint', detail = null) {
    this.markDirtySource(kind, detail);
    // 祖先只要聚合标记（决定「这一帧要不要画」），它们不是变化来源。
    if (this.parentElement) this.parentElement.markDirtyAggregate(kind);
  }

  /** 真正发生变化的节点：绘制端据此做增量刷新（只重算这些子树）。 */
  markDirtySource(kind = 'paint', detail = null) {
    // 显式写入口已经登记失效记录时消费掉抑制标记；未挂显式钩子的布局/样式源
    // （动画 overlay、滚动、未来遗漏路径）在这里补一条 Style 记录，避免漏标脏。
    const pendingSkip = this._pendingAutoStyleSkip === true;
    this._pendingAutoStyleSkip = false;
    if (!pendingSkip && !treeMutationDisabled() && this.nodeType !== 3 && this.dirty) {
      if (kind === 'layout') {
        let scope = 'self';
        const overlay = this._animatedStyle;
        if (overlay && typeof overlay === 'object') {
          for (const key of Object.keys(overlay)) {
            if (recordStyleScopeForProperty(key) === 'subtree') { scope = 'subtree'; break; }
          }
        }
        pushTreeMutation('style', this, { scope, property: overlay ? 'animation' : 'layout' });
      } else if (kind === 'style') {
        pushTreeMutation('style', this, { scope: STYLE_CHANGE_INVALIDATES_ANCESTORS ? 'parent' : 'subtree', property: 'style' });
      }
    }
    // 任何非文本更新都会清掉“仅文本刷新”标记；textContent 同宽快路径在 markDirty 之后重新置位。
    MUTATION_EPOCH += 1;
    this._paintTextSource = false;
    this.dirty[kind] = true;
    this.dirty.paint = true;
    // 只有显式 layout 变更才需要重排；style 变更由 invalidateStyle 判定几何是否真的变了。
    if (kind === 'layout') { this.dirty.layout = true; LAYOUT_VERSION += 1; }
    // <html> 在布局根（body）之外：它的样式/变量变更必须把 body 标脏，
    // 否则帧循环只清 body 的脏标记，主题/全局变量改了却不重画、也不重排。
    if (String(this.tagName || '').toLowerCase() === 'html') {
      const body = (this._children || []).find((child) => child.nodeType === 1 && !child._pseudo);
      if (body) body.markDirty(kind === 'layout' ? 'layout' : 'paint');
    }
    // The cascade is cached per node. A class or attribute change has to drop it,
    // otherwise `paint` keeps using the style from before the change: a clicked
    // button toggled its class and the canvas showed the old frame forever.
    if (kind === 'style') {
      this._styleSource = true;
      if (detail && detail.classChange && detail.classChange.length) this.invalidateComputedForClassChange(detail.classChange);
      else this.invalidateComputed();
    }
    this._paintSource = true;
    PAINT_SOURCES.add(this);
  }

  markDirtyAggregate(kind = 'paint') {
    this.dirty[kind] = true;
    this.dirty.paint = true;
    if (kind === 'layout') { this.dirty.layout = true; LAYOUT_VERSION += 1; }
    if (kind === 'style' && STYLE_CHANGE_INVALIDATES_ANCESTORS) {
      this.invalidateComputed();
      // 后代 class / 属性变化可能翻转祖先或兄弟的选择器结果（:has / + / ~）。
      // 计算样式失效之后，绘制源列表也要带上这些受影响祖先，否则祖先自己的
      // 背景/边框仍沿用上一帧的 item 样式。标记只用于绘制，不参与 layoutPlan。
      if (this._styleAffectedSource !== true) {
        this._styleAffectedSource = true;
        PAINT_SOURCES.add(this);
      }
    }
    if (this.parentElement) this.parentElement.markDirtyAggregate(kind);
  }

  clearDirty() {
    this.dirty.layout = false;
    this.dirty.paint = false;
    this._styleSource = false;
    this._paintTextSource = false;
  }

  toJSON() {
    return {
      type: this.tagName,
      id: this.id,
      class: this.classList.value,
      role: this.role,
      text: this._text,
      style: this.style.toJSON(),
      layout: { ...this.layout },
      children: this._children.map((child) => child.toJSON())
    };
  }
}

export default UINode;
