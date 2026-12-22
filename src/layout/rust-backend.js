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
import {
  pipelineReuseEnabled, pipelineCacheLookup, pipelineCacheSet, pipelineRecordMetric, pipelineRecordReject,
  pipelineContextKey, pipelineLayerKey, pipelineHash, pipelineNodeSelfDigest, pipelineSubtreeDigest, pipelineFloatBits,
  pipelineFontsReady, pipelineFontsGeneration, pipelineCacheStats
} from '../page/pipeline-cache.js';


const TEXT_TAGS = new Set(['#text']);

function pipelineSetField(node, name, value) {
  if (!node) return;
  try {
    Object.defineProperty(node, name, { value, writable: true, configurable: true, enumerable: false });
  } catch {
    try { node[name] = value; } catch { /* ignore */ }
  }
}

function pipelineIsPseudo(node) {
  return !!(node && (node._pseudo || node.pseudo));
}

// 诊断/分层定位掩码（仅在 pipelineReuseEnabled() 总开关打开后才有意义）：
// bit0=prep 读写，bit1=NodeId 对账/layout 盒，bit2=scene collect 计划。
function pipelineMaskHas(bit) {
  const raw = globalThis.__typoraPipelineCacheMask;
  if (raw == null || raw === undefined) return true;
  const mask = Number(raw);
  if (!Number.isFinite(mask)) return true;
  return ((mask >>> 0) & bit) !== 0;
}

// 与 buildRequest.walk（fullHiddenWalk=true、shallow=false）的 entry 发射顺序一致：
// 根节点优先，跳过文本节点，<svg> 不再下探，包含伪元素盒。
function pipelineEntryNodeList(node, out = []) {
  if (!node) return out;
  if (node.nodeType && node.nodeType !== 1) return out;
  const tag = String(node.tagName || node.tag || '').toLowerCase();
  if (TEXT_TAGS.has(tag) || node.tag === '#text') return out;
  out.push(node);
  if (tag === 'svg') return out;
  for (const child of childrenOf(node)) {
    if (!child) continue;
    if (child.nodeType && child.nodeType !== 1 && child.nodeType !== 3) continue;
    const childTag = String(child.tagName || child.tag || '').toLowerCase();
    if (child.nodeType === 3 || TEXT_TAGS.has(childTag) || child.tag === '#text') continue;
    pipelineEntryNodeList(child, out);
  }
  return out;
}

// env 上下文键：DPR 直接取已归一 viewport.dpr（与 writeHeader 同源同值），覆盖宽高/DPR/rootFont/
// parentFont/metricsRev/fontsReady/字体代次/baselineOff 等维度。任一维变化都会得到不同 key。
function pipelineEnvContextKey(env, viewport, rootFontPx, parentFontPx) {
  return pipelineContextKey({
    vw: pipelineFloatBits(viewport.width),
    vh: pipelineFloatBits(viewport.height),
    dpr: pipelineFloatBits(viewport.dpr != null ? viewport.dpr : 1),
    rootFont: pipelineFloatBits(rootFontPx),
    parentFont: pipelineFloatBits(parentFontPx),
    metricsRev: Number(env && env.metricsRev) >>> 0,
    fontsReady: !!(env && env.fontsReady),
    fontsGen: pipelineFontsGeneration(),
    baselineOff: globalThis.__typoraDisableFlexBaselineAlign === true,
    chLength: globalThis.__typoraDisableChLength !== true,
    fullHidden: true,
  });
}

// 父上下文签名（同一帧内按父节点记忆化）：含父 applyPath、父内容盒尺寸与祖先链关键样式摘要，
// 隔离不同包含块约束下同结构子树的假命中。
function pipelineParentContextSignature(parentNode, parentApplyPath, viewport, rootFontPx, styleOfRaw, cache) {
  const pPath = parentApplyPath != null ? String(parentApplyPath) : '';
  const pw = parentNode && parentNode.contentLayout && Number.isFinite(parentNode.contentLayout.w) ? parentNode.contentLayout.w : -1;
  const ph = parentNode && parentNode.contentLayout && Number.isFinite(parentNode.contentLayout.h) ? parentNode.contentLayout.h : -1;
  let ancStr = '';
  let cursor = parentNode || null;
  let depth = 0;
  while (cursor && depth < 8) {
    depth += 1;
    if (cache && cache.has(cursor)) {
      ancStr += cache.get(cursor);
      break;
    }
    let st = {};
    try { st = styleOfRaw(cursor) || {}; } catch { st = {}; }
    ancStr += String(cursor.tagName || cursor.tag || '') + ':' + String(st.display || '') + ':' + String(st.position || '')
      + ':' + String(st.fontSize || '') + ':' + String(st.transform || '') + ':' + String(st.writingMode || '')
      + ':' + String(st.direction || '') + ':' + String(st.overflowX || st.overflow || '') + ':' + (cursor.hidden === true ? '1' : '0') + '>';
    cursor = cursor.parentElement || null;
  }
  return pipelineHash(pPath + '|' + pipelineFloatBits(pw) + ',' + pipelineFloatBits(ph) + '|' + ancStr);
}

function pipelineLayerCacheKeyInfo(layer, env, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex) {
  const envContextKey = pipelineEnvContextKey(env, viewport, rootFontPx, parentFontPx);
  const contextKey = envContextKey + '|p:' + String(parentSig);
  return {
    envContextKey,
    contextKey,
    key: pipelineLayerKey(layer, digest, contextKey, '', '', orderIndex),
  };
}

// 纯数据克隆：剥离所有身份/DOM 绑定字段，保证模板对象可安全 JSON/canonical 序列化。
function pipelineCloneEntryTemplate(entry) {
  const copy = { ...entry };
  delete copy.node;
  delete copy.nodeId;
  delete copy.path;
  delete copy.parent;
  delete copy.applyPath;
  delete copy.relPath;
  delete copy.relParent;
  if (copy.style && typeof copy.style === 'object') copy.style = { ...copy.style };
  if (Array.isArray(copy.intrinsic)) copy.intrinsic = copy.intrinsic.slice();
  if (copy.textMetrics && typeof copy.textMetrics === 'object') copy.textMetrics = { ...copy.textMetrics };
  if (copy.fontMetrics && typeof copy.fontMetrics === 'object') copy.fontMetrics = { ...copy.fontMetrics };
  if (copy.firstLine && typeof copy.firstLine === 'object') {
    const fl = { ...copy.firstLine };
    if (fl.style && typeof fl.style === 'object') fl.style = { ...fl.style };
    if (fl.fontMetrics && typeof fl.fontMetrics === 'object') fl.fontMetrics = { ...fl.fontMetrics };
    copy.firstLine = fl;
  }
  if (Array.isArray(copy.inline)) {
    copy.inline = copy.inline.map((item) => {
      if (!item || typeof item !== 'object') return item;
      const next = { ...item };
      if (Array.isArray(next.advances)) next.advances = next.advances.slice();
      if (next.firstLine && typeof next.firstLine === 'object') {
        const fl = { ...next.firstLine };
        if (Array.isArray(fl.advances)) fl.advances = fl.advances.slice();
        next.firstLine = fl;
      }
      return next;
    });
  }
  return copy;
}

// 把闭合子树 entry 切片转为与节点身份/稳定 key 无关的相对模板（relPath/relParent/childIdx）。
// 非完整闭合子树或任何交叉引用超出本切片时返回 null，绝不入库。
function pipelineBuildSubtreeTemplate(rootNode, slice, rootPath) {
  if (!rootNode || !Array.isArray(slice) || !slice.length || !rootPath) return null;
  const domNodes = pipelineEntryNodeList(rootNode, []);
  if (domNodes.length !== slice.length) return null;
  const keyToIndex = new Map();
  for (let i = 0; i < slice.length; i += 1) {
    const item = slice[i];
    if (!item || item.path == null || keyToIndex.has(String(item.path))) return null;
    keyToIndex.set(String(item.path), i);
  }
  const entries = new Array(slice.length);
  for (let i = 0; i < slice.length; i += 1) {
    const item = slice[i];
    if (item.node !== domNodes[i]) return null;
    const applyP = item.applyPath != null ? String(item.applyPath) : '';
    if (i === 0) {
      if (applyP !== rootPath) return null;
    } else if (!applyP.startsWith(rootPath + '/') && !applyP.startsWith(rootPath + '::')) {
      return null;
    }
    const parentIdx = item.parent != null && keyToIndex.has(String(item.parent)) ? keyToIndex.get(String(item.parent)) : -1;
    if (i === 0 ? parentIdx !== -1 : (parentIdx < 0 || domNodes[parentIdx] !== domNodes[i].parentElement)) return null;
    const tmpl = pipelineCloneEntryTemplate(item);
    tmpl.relPath = applyP.slice(rootPath.length);
    tmpl.relParent = parentIdx;
    if (Array.isArray(tmpl.inline)) {
      const nextInline = new Array(tmpl.inline.length);
      for (let k = 0; k < tmpl.inline.length; k += 1) {
        const inl = tmpl.inline[k];
        if (!inl || inl.type !== 'element') { nextInline[k] = inl; continue; }
        const childIdx = keyToIndex.get(String(inl.path));
        if (childIdx === undefined || childIdx <= i || childIdx >= slice.length) return null;
        const nextItem = { ...inl, childIdx };
        delete nextItem.path;
        nextInline[k] = nextItem;
      }
      tmpl.inline = nextInline;
    }
    entries[i] = tmpl;
  }
  return { entries, nodeCount: entries.length };
}

// 校验相对模板对新 DOM 子树完全适配（在 pipelineCacheLookup 的 verifyFn 中同步执行，全部通过才算 hit）。
function pipelineValidateTemplatesForNodes(cached, templates, newNodes, digest, contextKey, parentSig, orderIndex) {
  if (!cached || !Array.isArray(templates) || !templates.length) return 'skeleton-diff';
  if (cached.digest !== digest || cached.contextKey !== contextKey) return 'context-mismatch';
  if (cached.parentSig !== parentSig || cached.orderIndex !== orderIndex) return 'parent-or-order-mismatch';
  if (templates.length !== newNodes.length || newNodes[0] == null) return 'skeleton-diff';
  for (let index = 0; index < templates.length; index += 1) {
    const tmpl = templates[index];
    const target = newNodes[index];
    if (!tmpl || !target) return 'skeleton-diff';
    if (String(target.tagName || target.tag || '').toLowerCase() !== String(tmpl.tag || '').toLowerCase()) return 'skeleton-diff';
    if (index === 0) {
      if (tmpl.relParent !== -1 || tmpl.relPath !== '') return 'skeleton-diff';
    } else {
      if (!(Number.isInteger(tmpl.relParent) && tmpl.relParent >= 0 && tmpl.relParent < index)) return 'skeleton-diff';
      if (newNodes[tmpl.relParent] !== target.parentElement) return 'parent-or-order-mismatch';
      if (typeof tmpl.relPath !== 'string' || !(tmpl.relPath.startsWith('/') || tmpl.relPath.startsWith('::'))) return 'skeleton-diff';
    }
    if (Array.isArray(tmpl.inline)) {
      for (const inl of tmpl.inline) {
        if (!inl || typeof inl !== 'object' || inl.type !== 'element') continue;
        if (!Number.isInteger(inl.childIdx) || inl.childIdx < 0 || inl.childIdx >= templates.length) return 'skeleton-diff';
      }
    }
  }
  return null;
}

function pipelineReadCachedSubtree(pipelineReuse, node, path, nodeKey, parentKey, orderIndex, viewport, rootFontPx, parentFontPx, keyForNode, styleOf) {
  if (!pipelineReuseEnabled() || !pipelineReuse || !node || !node._pipelineDigest) return null;
  if (!pipelineMaskHas(1)) return null;
  // 只对本轮显式标记的子树根做 prep 查询，避免在后代重复查键导致 miss/hit 计数失真。
  if (pipelineReuse.candidates && !pipelineReuse.candidates.has(node)) return null;
  const env = pipelineReuse.env;
  const digest = String(node._pipelineDigest);
  const parent = node.parentElement || null;
  const parentPath = parentPathOf(path);
  const parentSig = pipelineParentContextSignature(parent, parentPath, viewport, rootFontPx, styleOf, pipelineReuse.parentSigCache || null);
  const info = pipelineLayerCacheKeyInfo('prep', env, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex);
  const newNodes = pipelineEntryNodeList(node, []);
  // 命中应用前环境复核：当前实时 env（metricsRev/rootFont/fontsReady/baselineOff 等）必须与本轮开始时一致。
  const liveEnvKey = pipelineReuse.liveEnvContextKeyOf ? pipelineReuse.liveEnvContextKeyOf(parentFontPx) : info.envContextKey;
  const passEnvKey = pipelineReuse.envContextKeyOf ? pipelineReuse.envContextKeyOf(parentFontPx) : info.envContextKey;
  if (liveEnvKey !== passEnvKey) pipelineRecordMetric('epochAborts', 1);
  const cached = pipelineCacheLookup('prep', info.key, (value, record) => {
    if (liveEnvKey !== passEnvKey) return 'context-mismatch';
    if (!record || record.contextKey !== info.contextKey) return 'context-mismatch';
    return pipelineValidateTemplatesForNodes(value, value && value.entries, newNodes, digest, info.contextKey, parentSig, orderIndex);
  });
  if (!cached || !Array.isArray(cached.entries)) return null;
  const templates = cached.entries;
  const keys = new Array(templates.length);
  for (let index = 0; index < templates.length; index += 1) {
    keys[index] = index === 0 ? String(nodeKey) : String(keyForNode(newNodes[index], path + templates[index].relPath));
  }
  const entries = new Array(templates.length);
  for (let index = 0; index < templates.length; index += 1) {
    const tmpl = templates[index];
    const target = newNodes[index];
    const entry = pipelineCloneEntryTemplate(tmpl);
    delete entry.relPath;
    delete entry.relParent;
    entry.path = keys[index];
    entry.parent = index === 0 ? parentKey : keys[tmpl.relParent];
    entry.applyPath = path + tmpl.relPath;
    entry.orderIndex = index === 0 ? orderIndex : tmpl.orderIndex;
    if (Array.isArray(entry.inline)) {
      entry.inline = entry.inline.map((item) => {
        if (!item || typeof item !== 'object' || item.type !== 'element') return item;
        const next = { ...item, path: keys[item.childIdx] };
        delete next.childIdx;
        return next;
      });
    }
    // prep 命中只复用纯数据模板，按新 key 绑定；不拷贝旧数字 nodeId，由内核按新 key 正常分配/映射。
    delete entry.nodeId;
    entry.node = target;
    entries[index] = entry;
  }
  pipelineRecordMetric('styleSigReused', entries.length);
  return entries;
}

function pipelineCopyNodeBox(oldNode, newNode) {
  if (!oldNode || !newNode || oldNode.nodeType === 3 || newNode.nodeType === 3) return;
  if (oldNode.layout) newNode.layout = { x: oldNode.layout.x, y: oldNode.layout.y, w: oldNode.layout.w, h: oldNode.layout.h };
  if (oldNode.contentLayout) newNode.contentLayout = { x: oldNode.contentLayout.x, y: oldNode.contentLayout.y, w: oldNode.contentLayout.w, h: oldNode.contentLayout.h };
  if (Array.isArray(oldNode.lines)) newNode.lines = oldNode.lines.map((line) => (line && typeof line === 'object' ? { ...line } : line));
}

function pipelineBoxesOfNodes(nodes) {
  const boxes = [];
  for (const node of nodes) {
    if (!node || node.nodeType === 3) { boxes.push(null); continue; }
    const layout = node.layout ? [node.layout.x, node.layout.y, node.layout.w, node.layout.h] : null;
    const content = node.contentLayout ? [node.contentLayout.x, node.contentLayout.y, node.contentLayout.w, node.contentLayout.h] : null;
    const lines = Array.isArray(node.lines) ? node.lines.map((line) => (line && typeof line === 'object' ? { ...line } : line)) : [];
    boxes.push({ layout, content, lines });
  }
  return boxes;
}

function pipelineApplyBoxSnapshots(nodes, boxes) {
  if (!Array.isArray(nodes) || !Array.isArray(boxes) || nodes.length !== boxes.length) return 0;
  let applied = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    const box = boxes[i];
    if (!node || node.nodeType === 3 || !box) continue;
    if (Array.isArray(box.layout)) node.layout = { x: box.layout[0], y: box.layout[1], w: box.layout[2], h: box.layout[3] };
    if (Array.isArray(box.content)) node.contentLayout = { x: box.content[0], y: box.content[1], w: box.content[2], h: box.content[3] };
    node.lines = Array.isArray(box.lines) ? box.lines.map((line) => (line && typeof line === 'object' ? { ...line } : line)) : [];
    applied += 1;
  }
  return applied;
}

// layout 快照读取：命中前做 canonical/context/几何结构复核，命中后写回盒子（只读命中，不重复写库）。
function pipelineLookupLayoutSnapshot(pipelineReuse, newNodes, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex) {
  if (!pipelineReuseEnabled() || !pipelineReuse || !pipelineMaskHas(1) || !pipelineMaskHas(2)) return null;
  const info = pipelineLayerCacheKeyInfo('layout', pipelineReuse.env, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex);
  const liveEnvKey = pipelineReuse.liveEnvContextKeyOf ? pipelineReuse.liveEnvContextKeyOf(parentFontPx) : info.envContextKey;
  const passEnvKey = pipelineReuse.envContextKeyOf ? pipelineReuse.envContextKeyOf(parentFontPx) : info.envContextKey;
  const cached = pipelineCacheLookup('layout', info.key, (value, record) => {
    if (liveEnvKey !== passEnvKey) return 'context-mismatch';
    if (!value || !Array.isArray(value.boxes) || value.boxes.length !== newNodes.length) return 'skeleton-diff';
    if (value.digest !== digest || value.contextKey !== info.contextKey) return 'context-mismatch';
    if (value.parentSig !== parentSig || value.orderIndex !== orderIndex) return 'parent-or-order-mismatch';
    if (record && record.contextKey !== info.contextKey) return 'context-mismatch';
    return null;
  });
  if (!cached) return null;
  const applied = pipelineApplyBoxSnapshots(newNodes, cached.boxes);
  return applied === newNodes.length ? cached : null;
}

function pipelineStoreLayoutSnapshot(pipelineReuse, newNodes, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex) {
  if (!pipelineReuseEnabled() || !pipelineReuse || !pipelineMaskHas(1)) return false;
  const info = pipelineLayerCacheKeyInfo('layout', pipelineReuse.env, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex);
  const boxes = pipelineBoxesOfNodes(newNodes);
  return pipelineCacheSet('layout', info.key, {
    digest, contextKey: info.contextKey, parentSig, orderIndex, boxes,
  }, undefined, { digest, contextKey: info.contextKey });
}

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

function sessionStateFor(root) {
  let state = SESSION_STATES.get(root);
  if (!state) {
    state = { tree: "t" + (++sessionTreeCounter) };
    SESSION_STATES.set(root, state);
  }
  return state;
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

// P0① DPR-only：请求 viewport 统一带 dpr。显式 viewport.dpr/pixelRatio 优先，
// 否则退回 globalThis.devicePixelRatio（与 boot computeRenderScale 同源），最后 1。
// 内核 writeHeader/note_viewport 以 (width,height,dpr) 三元组推进 viewport_gen，
// DPR-only 变化必须产生新请求/新缓存键，而不是被当成同视口丢弃。
export function normalizeRequestViewport(viewport) {
  const source = viewport && typeof viewport === 'object' ? viewport : {};
  const raw = source.dpr != null ? source.dpr : (source.pixelRatio != null ? source.pixelRatio : null);
  let dpr = raw != null ? Number(raw) : NaN;
  if (!(Number.isFinite(dpr) && dpr > 0)) {
    dpr = 0;
    try {
      const globalDpr = Number(globalThis.devicePixelRatio);
      if (Number.isFinite(globalDpr) && globalDpr > 0) dpr = globalDpr;
    } catch { /* 无全局 DPR 时按 1 */ }
    if (!(dpr > 0)) dpr = 1;
  }
  return { width: source.width, height: source.height, dpr };
}

export function buildRequest(root, viewport, options = {}) {
  viewport = normalizeRequestViewport(viewport);
  const measure = options.measure || (() => null);
  // 生产路径上节点的 `style` 是 boot 期的基线包，真正的计算值（继承、运行时 class 变化）
  // 在布局样式里。注入 styleOf 让内核吃计算值；没注入时退回 node.style。
  const styleOf = options.styleOf || ((node) => node.style || {});
  const localRoot = options.localRoot || null;
  // 局部根只在传给内核的样式上合成定位/尺寸；节点真实计算样式与 observer 签名不受影响。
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
  // 逐字符步进：断行只用它。宿主未提供时退化为整段原子量测。
  const advances = options.advances || null;
  // B18 Step2c C2：v2 observer 路径的两阶段文本批调度（仅显式传 textBatch+deferMeasures 时启用）。
  const deferBatch = options.deferMeasures === true && options.textBatch && typeof options.textBatch.request === "function" ? options.textBatch : null;
  // ::first-line 的计算样式：没有首行规则时返回 null，走无首行的原路径。
  const firstLineStyleOf = options.firstLineStyleOf || null;
  // v2 observer/Full 请求构造：默认（无 stableKeys）按路径键生成 v2 Full 请求；
  // observer 路径显式传 stableKeys + nodeKey 走稳定 NodeId。
  const stableKeys = options.stableKeys === true;
  const fullHiddenWalk = options.fullHiddenWalk === true;
  const shallowRequest = options.shallow === true;
  const skipShallowDescend = options.skipShallowDescend === true;
  const nodeKeyFn = typeof options.nodeKey === 'function' ? options.nodeKey : null;
  const rootParentKey = options.rootParentKey != null ? options.rootParentKey : null;
  const rootOrderIndex = options.rootOrderIndex != null && Number.isFinite(Number(options.rootOrderIndex)) ? Number(options.rootOrderIndex) : 0;
  const rootApplyPath = options.rootApplyPath != null ? String(options.rootApplyPath) : null;
  const rootParentFontPx = options.parentFontPx != null && Number.isFinite(Number(options.parentFontPx)) ? Number(options.parentFontPx) : null;
  const pipelineReuse = options.pipelineReuse && stableKeys && !localRoot && !shallowRequest && options.fullHiddenWalk === true ? options.pipelineReuse : null;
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

  // 真实根字号（html 的 font-size，按实时视口求值）：rem 与继承 base 字号都以它为准。
  const resolveRootFontOption = () => {
    const raw = options.rootFontSize;
    let value = raw;
    try { if (typeof raw === 'function') value = raw(viewport); } catch { value = null; }
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 16;
  };
  const rootFontPx = resolveRootFontOption();
  const emit = (entryToSend) => {
    nodes.push(entryToSend);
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
    if (pipelineReuse) {
      const cachedEntries = pipelineReadCachedSubtree(pipelineReuse, node, path, nodeKey, parentKey, orderIndex, viewport, rootFontPx, parentFontPx, keyForNode, styleOf);
      if (cachedEntries) {
        for (const entry of cachedEntries) emit(entry);
        return;
      }
      // 本轮 prep 候选子树根且未命中：登记实际走原路径深建的本候选根（即使由祖先深建内嵌触发也能捕获）。
      if (pipelineReuse.candidates && pipelineReuse.candidates.has(node)
        && pipelineReuse.builtCandidateRoots && node && node._pipelineDigest) {
        pipelineReuse.builtCandidateRoots.add(node);
      }
    }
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
    if (entrySigCache && stableKeys) {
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
        if (nodeTag !== 'svg' && !(shallowRequest && skipShallowDescend)) descendLight(node, path, cachedSig.ownFontPx, nodeKey);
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
    // display:none 的整棵子树不参与排版：Chrome 里它们的盒子全是 0，
    // 渲染与命中测试也会跳过。整棵子树的文本度量/样式序列化是纯浪费——
    // 羊了个羊在玩局时有 130 个隐藏节点，占请求量近一半。
    // 非增量/回退路径仍给后代发骨架条目（只有路径/tag/display:none）：内核对没排到的
    // 节点补零盒，避免判定侧把「没排到」误报成「缺节点」（dom-api 的零尺寸 span）。
    // 隐藏子树后代发骨架条目，applyBoxes 按骨架/零盒统一归零。
    if (hidden && !fullHiddenWalk) {
      emit(entry);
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
            emit({ path: pseudoPath, parent: parentPathOf(pseudoPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder });
            continue;
          }
          const index = (counters.get(childTag) || 0) + 1;
          counters.set(childTag, index);
          const childPath = parentPath + '/' + childTag + '[' + index + ']';
          emit({ path: childPath, parent: parentPathOf(childPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder });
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
      emit(entry);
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
    emit(entry);
    if (!shallowRequest) {
      for (const [child, [childPath, childOrder, childKey]] of childPaths) walk(child, childPath, ownFontPx, childOrder, nodeKey, childKey);
    }
  };

  // ---- B15 Gate 2 Stage 1：两阶段 buildRequest（DOM 探针批量预填） ----
  // 仅当 boot 注入 options.prefetchMeasures 且未设回退开关 __typoraDisableMeasureProbeBatch=true
  // 时启用：阶段1 收集 record 与度量请求（保持原 walk 的样式取值与遍历顺序），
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
      if (hidden) {
        records.push({ kind: 'emit', entry });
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
              records.push({ kind: 'emit', entry: { path: pseudoPath, parent: parentPathOf(pseudoPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder } });
              continue;
            }
            const index = (counters.get(childTag) || 0) + 1;
            counters.set(childTag, index);
            const childPath = parentPath + '/' + childTag + '[' + index + ']';
            records.push({ kind: 'emit', entry: { path: childPath, parent: parentPathOf(childPath), tag: childTag, text: '', style: { display: 'none' }, orderIndex: childOrder } });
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
        records.push({ kind: 'emit', entry });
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
      records.push({ kind: 'node', node, entry, style, firstStyle, inline, textItems, textJoined });
      for (const [child, [childPath, childOrder]] of childPaths) walkBatched(child, childPath, ownFontPx, childOrder);
    };

    walkBatched(root, String(root.tagName || root.tag || 'body').toLowerCase(), rootFontPx);
    if (measureRequests.length) {
      try { options.prefetchMeasures(measureRequests); } catch { /* 预填失败不中断，阶段3 回退逐探针 */ }
    }
    // 阶段3：按 record 先序结算（与原 walk 的 entry 字段赋值顺序/数值/emit 顺序逐项一致）。
    for (const rec of records) {
      if (rec.kind === 'emit') { emit(rec.entry); continue; }
      const { node, entry, style, firstStyle, inline, textItems, textJoined } = rec;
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
      emit(entry);
    }
  } else {
    const rootTag = String(root.tagName || root.tag || 'body').toLowerCase();
    const initialPath = stableKeys && rootApplyPath ? rootApplyPath : rootTag;
    const initialParentPx = rootParentFontPx != null ? rootParentFontPx : rootFontPx;
    walk(root, initialPath, initialParentPx, rootOrderIndex, rootParentKey, null);
  }
  return { viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr }, nodes };
}

/** 把内核结果写回树：node.layout 是绘制端与几何 getter 认的形状。 */
// ---- B18 Step2b L2a: observer-mode (stable NodeId keys) helpers ----
// These helpers only serve the v2 observer path; the v2 Full path never calls
// them, so its request bytes and behavior stay unchanged.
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
    // 观察器溢出修复：稀疏 delta 把 svg 盒收成 0（例如隐藏屏幕）时，同步清零
    // 派生 <svg> 子图形盒，与 Full reset 的逐盒结果一致；回退开关关闭时保持旧路径。
    else if (globalThis.__typoraDisableObserverOverflowFix !== true) {
      for (const child of childrenOf(svg)) resetNodeBox(child);
    }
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
// 不重建整树 path Map）；Full 保留完整 reset+walk 作为自愈路径。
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
      viewport = normalizeRequestViewport(viewport);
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
      const observerSupported = !!observer
        && typeof observer.takeInvalidations === 'function'
        && kernel.kernelV2Available === true
        && typeof kernel.layoutDelta === 'function'
        && !localRoot;
      let observerActive = observerSupported;
      if (observerActive) {
        const existingObserver = sessionStateFor(root).observer;
        if (existingObserver && existingObserver.failed === true) observerActive = false;
      }
      if (observerActive) {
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
          const firstLineOf = typeof options.firstLineStyleOf === 'function'
            ? options.firstLineStyleOf
            : ((node) => (node && node.firstLineStyle) || null);
          const liveRootFontPxOf = () => {
            let value = options.rootFontSize;
            try { if (typeof value === 'function') value = value(viewport); } catch { value = null; }
            const n = Number(value);
            return Number.isFinite(n) && n > 0 ? n : 16;
          };
          const liveMetricsRevOf = () => Number(observer && typeof observer.getMetricsRev === 'function' ? observer.getMetricsRev() : 0) >>> 0;
          const initialFontsReady = pipelineFontsReady();
          // fontsReady 用真实 pipelineFontsReady() 判定（不再硬编码 true）；未就绪或总开关 off 时不启用复用。
          const pipelineRuntime = (!pipelineReuseEnabled() || !initialFontsReady) ? null : {
            metricsRev: liveMetricsRevOf(),
            fontsReady: initialFontsReady,
            dpr: viewport.dpr, // 与 P0① normalizeRequestViewport / writeHeader 完全同源同值
          };
          const fontPxCache = new WeakMap();
          const pipelineParentSigCache = new WeakMap();
          const envContextCache = new Map();
          const passEnvContextKeyOfFont = (fontPx) => {
            const key = pipelineFloatBits(fontPx);
            let value = envContextCache.get(key);
            if (value === undefined) {
              value = pipelineRuntime ? pipelineEnvContextKey(pipelineRuntime, viewport, rootFontPx, fontPx) : '';
              envContextCache.set(key, value);
            }
            return value;
          };
          // 实时读取当前环境构造 contextKey（不经过 pass 缓存），供提交前/命中前 epoch 复核。
          const liveEnvContextKeyOfFont = (fontPx) => {
            if (!pipelineRuntime) return '';
            return pipelineEnvContextKey(
              { metricsRev: liveMetricsRevOf(), fontsReady: pipelineFontsReady() },
              viewport, liveRootFontPxOf(), fontPx,
            );
          };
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
          const pipelinePassCandidates = new Set();
          const pipelineDeepBuiltRoots = new Set();
          const pipelineReuseObj = pipelineRuntime ? {
            env: pipelineRuntime,
            parentSigCache: pipelineParentSigCache,
            candidates: pipelinePassCandidates,
            envContextKeyOf: passEnvContextKeyOfFont,
            liveEnvContextKeyOf: liveEnvContextKeyOfFont,
            builtCandidateRoots: pipelineDeepBuiltRoots,
          } : null;
          const baseOptions = (batch, extra = null) => ({
            ...options,
            stableKeys: true,
            nodeKey: keyOf,
            fullHiddenWalk: true,
            prefetchMeasures: undefined,
            entrySigCache: obs.sigCache,
            ...(pipelineRuntime ? { pipelineReuse: pipelineReuseObj } : {}),
            ...(batch ? { textBatch: batch, deferMeasures: true } : {}),
            ...(extra || {}),
          });
          const buildFullEntries = (batch) => {
            const sigMap = new Map();
            obs.sigCache = sigMap;
            return buildRequest(root, viewport, baseOptions(batch, { entrySigCache: sigMap, sigCheck: false })).nodes;
          };
          // P99-Render A：observer 浅构建只负责目标节点自身 entry；签名命中缓存时若再
          // descendLight 会空走整个子树（放置事件祖先链 0 entry 却数百次 walk）。
          // 回退开关 __typoraDisableShallowAncestorWalk=true 恢复旧的下探校验路径。
          const shallowAncestorShortCircuit = !(typeof globalThis !== 'undefined'
            && globalThis.__typoraDisableShallowAncestorWalk === true);
          const buildShallow = (node, batch) => {
            const parent = node === root ? null : node.parentElement;
            const applyPath = observerApplyPath(node, root);
            if (!applyPath) return null;
            const parentFontPx = node === root || !parent ? rootFontPx : ownFontPxOf(parent);
            const request = buildRequest(node, viewport, {
              ...baseOptions(batch),
              shallow: true,
              ...(shallowAncestorShortCircuit ? { skipShallowDescend: true } : {}),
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
          const annotatePipelineNodes = (entries) => {
            if (!pipelineRuntime || !pipelineReuseEnabled() || !Array.isArray(entries) || !entries.length) return;
            for (const entry of entries) {
              const node = entry && entry.node;
              if (!node || node.nodeType === 3) continue;
              const parent = node.parentElement;
              const parentFontPx = parent ? ownFontPxOf(parent) : rootFontPx;
              const parentKey = parent ? keyOf(parent) : null;
              const orderIndex = observerOrderIndex(node);
              pipelineSetField(node, '_pipelineCacheContextKey', passEnvContextKeyOfFont(parentFontPx));
              pipelineSetField(node, '_pipelineCacheKey', entry.path);
              if (entry.applyPath != null) pipelineSetField(node, '_pipelineApplyPath', entry.applyPath);
              pipelineSetField(node, '_pipelineOrderIndex', orderIndex);
              pipelineSetField(node, '_pipelineParentKey', parentKey);
              if (node._pipelineRebuildSnapshot) {
                try { delete node._pipelineRebuildSnapshot; } catch { node._pipelineRebuildSnapshot = undefined; }
              }
            }
          };
          const capturePipelineCaches = (entries) => {
            if (!pipelineRuntime || !pipelineReuseEnabled()) return;
            // 提交前复核（epoch revalidate）统一上提到批次写入前：实时 metricsRev/rootFont/fontsReady/baselineOff
            // 与本轮开始不一致时，整批不写入（也不钉新上下文标注），记录 commitRejects 与 rejectReasons。
            const envStableAtCapture = pipelineFontsReady()
              && liveEnvContextKeyOfFont(rootFontPx) === passEnvContextKeyOfFont(rootFontPx);
            if (!envStableAtCapture) {
              pipelineRecordReject('prep', 'commit-revalidate-failed', 'commitRejects');
              pipelineRecordMetric('epochAborts', 1);
              return;
            }
            if (!Array.isArray(entries) || !entries.length) return;
            annotatePipelineNodes(entries);
            if (!pipelineDeepBuiltRoots.size || !pipelineMaskHas(1)) return;
            const entryByNode = new Map();
            for (const entry of entries) if (entry && entry.node) entryByNode.set(entry.node, entry);
            const capturedFontPxOf = (node) => {
              const parent = node.parentElement;
              return parent ? ownFontPxOf(parent) : rootFontPx;
            };
            for (const node of pipelineDeepBuiltRoots) {
              if (!node || node === root || !node._pipelineCacheRoot || !node._pipelineDigest) continue;
              if (!observerIsAttached(node, root)) continue;
              const parent = node.parentElement;
              const parentFontPx = capturedFontPxOf(node);
              const passEnvKey = passEnvContextKeyOfFont(parentFontPx);
              const liveEnvKey = liveEnvContextKeyOfFont(parentFontPx);
              // 提交前复核（epoch revalidate）：实时 metricsRev/rootFont/fontsReady/baselineOff/DPR 任一变化即丢弃候选不写入。
              if (!pipelineReuseEnabled() || !pipelineFontsReady() || liveEnvKey !== passEnvKey) {
                pipelineRecordReject('prep', 'commit-revalidate-failed', 'commitRejects');
                pipelineRecordMetric('epochAborts', 1);
                continue;
              }
              const rootPath = observerApplyPath(node, root) || node._pipelineApplyPath;
              if (!rootPath) continue;
              const domNodes = pipelineEntryNodeList(node, []);
              const slice = domNodes.map((domNode) => entryByNode.get(domNode));
              if (!slice.length || slice.some((item) => !item)) continue;
              const template = pipelineBuildSubtreeTemplate(node, slice, rootPath);
              if (!template) continue;
              const digest = String(node._pipelineDigest);
              const orderIndex = observerOrderIndex(node);
              const parentPath = parentPathOf(rootPath);
              const parentSig = pipelineParentContextSignature(parent, parentPath, viewport, rootFontPx, styleOfRaw, pipelineParentSigCache);
              const prepInfo = pipelineLayerCacheKeyInfo('prep', pipelineRuntime, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex);
              pipelineCacheSet('prep', prepInfo.key, {
                digest, contextKey: prepInfo.contextKey, parentSig, orderIndex, entries: template.entries,
              }, undefined, { digest, contextKey: prepInfo.contextKey });
              if (pipelineMaskHas(2)) {
                pipelineStoreLayoutSnapshot(pipelineReuseObj, domNodes, viewport, rootFontPx, parentFontPx, digest, parentSig, orderIndex);
              }
            }
          };
          let pipelineFrameStart = null;
          const pipelineTraceFields = () => {
            if (!pipelineFrameStart) return {};
            const end = pipelineCacheStats();
            return {
              pipelinePrepHits: end.layers.prep.hits - pipelineFrameStart.layers.prep.hits,
              pipelinePrepMisses: end.layers.prep.misses - pipelineFrameStart.layers.prep.misses,
              pipelinePrepStores: end.layers.prep.stores - pipelineFrameStart.layers.prep.stores,
              pipelineLayoutHits: end.layers.layout.hits - pipelineFrameStart.layers.layout.hits,
              pipelineLayoutMisses: end.layers.layout.misses - pipelineFrameStart.layers.layout.misses,
              pipelineLayoutStores: end.layers.layout.stores - pipelineFrameStart.layers.layout.stores,
              pipelineNodeIdReused: end.extra.nodeIdReused - pipelineFrameStart.extra.nodeIdReused,
              pipelineNodeIdRejected: end.extra.nodeIdRejected - pipelineFrameStart.extra.nodeIdRejected,
              pipelineLayoutApplied: end.extra.layoutApplied - pipelineFrameStart.extra.layoutApplied,
              pipelineStyleSigReused: end.extra.styleSigReused - pipelineFrameStart.extra.styleSigReused,
            };
          };
          const pushTrace = (fields) => {
            if (!trace) return;
            const round = (value) => +(Number(value) || 0).toFixed(2);
            trace.push({
              ...(fields.textBatch ? { textBatch: fields.textBatch } : {}),
              ...pipelineTraceFields(),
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
            pipelineFrameStart = pipelineRuntime ? pipelineCacheStats() : null;
            pipelinePassCandidates.clear();
            pipelineDeepBuiltRoots.clear();
            const batch = observer.takeInvalidations(root);
            const records = batch && batch.records ? batch.records : (Array.isArray(batch) ? batch : []);
            const overflow = batch && batch.overflow === true;
            const fullRemeasureNow = fullRemeasurePending;
            fullRemeasurePending = false;
            const viewportChanged = !obs.lastViewport
              || obs.lastViewport.width !== viewport.width
              || obs.lastViewport.height !== viewport.height
              || (obs.lastViewport.dpr == null ? 1 : obs.lastViewport.dpr) !== viewport.dpr;
            // C5：初始 Full 与 metricsRev/字体失效触发的同 tree_key/NodeId Full 重测共用此路（不发 Reset 帧）。
            if ((allowInitialFull && !obs.ready) || fullRemeasureNow) {
              const passBatch = textBatchActive() ? textBatchScheduler.createBatch() : null;
              const fullEntries = buildFullEntries(passBatch);
              const entriesBuilt = trace ? performance.now() : 0;
              const batchSummary = passBatch ? passBatch.finalize() : null;
              const built = trace ? performance.now() : 0;
              const response = kernel.layout({
                tree: state.tree,
                viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr },
                nodes: fullEntries,
              }, kernelDetail);
              const laid = trace ? performance.now() : 0;
              if (!response || response.error) throw new Error((response && response.error) || (fullRemeasureNow ? 'observer full remeasure 无响应' : 'observer full 无响应'));
              applyBoxes(root, response);
              const applied = trace ? performance.now() : 0;
              replaceLiveEntries(fullEntries);
              capturePipelineCaches(fullEntries);
              obs.ready = true;
              obs.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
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
                viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr },
                reset: true,
                remove: [],
                upsert: fullEntries,
              }, kernelDetail);
              const laid = trace ? performance.now() : 0;
              if (!response || response.error) throw new Error((response && response.error) || 'observer overflow full 无响应');
              applyBoxes(root, response);
              const applied = trace ? performance.now() : 0;
              replaceLiveEntries(fullEntries);
              capturePipelineCaches(fullEntries);
              obs.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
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

            const pipelineReusedSources = new Set();
            const pipelineFullReuseParents = new Set();
            if (pipelineRuntime) {
              const processedParents = new Set();
              for (const record of records) {
                if (!record || record.kind !== 'structure' || record.op !== 'rebuild' || !record.parent) continue;
                const parent = record.parent;
                if (processedParents.has(parent)) continue;
                processedParents.add(parent);
                const snapshot = parent._pipelineRebuildSnapshot;
                if (!snapshot) continue;
                try {
                  if (!observerIsAttached(parent, root)) continue;
                  const childrenAll = observerChildrenList(parent);
                  const oldChildren = Array.isArray(snapshot.oldChildren) ? snapshot.oldChildren : [];
                  let hasPseudo = false;
                  for (const child of childrenAll) if (pipelineIsPseudo(child)) { hasPseudo = true; break; }
                  if (!hasPseudo) for (const oldChild of oldChildren) if (pipelineIsPseudo(oldChild)) { hasPseudo = true; break; }
                  if (hasPseudo) continue;
                  const children = childrenAll;
                  const digests = [];
                  for (const child of children) {
                    const digest = pipelineSubtreeDigest(child, styleOfRaw, firstLineOf);
                    digests.push(digest);
                    // 标记本轮 prep 候选子树根（结构/内容/DPR 变化导致不转移的子树据此查 prep 新键并回写模板）。
                    pipelineSetField(child, '_pipelineDigest', digest);
                    pipelineSetField(child, '_pipelineCacheRoot', true);
                    pipelinePassCandidates.add(child);
                  }
                  if (!pipelineMaskHas(2)) continue;
                  const parentDigest = pipelineNodeSelfDigest(parent, styleOfRaw, firstLineOf);
                  const oldDigests = Array.isArray(snapshot.oldDigests) ? snapshot.oldDigests : [];
                  if (!(children.length > 0 && parentDigest === snapshot.parentSelfDigest)) continue;
                  const parentFontPx = ownFontPxOf(parent);
                  const parentKey = keyOf(parent);
                  const contextKey = passEnvContextKeyOfFont(parentFontPx);
                  const usedOldKeys = new Set();
                  let pairedCount = 0;
                  const collectPairs = (oldNode, newNode, pairs) => {
                    if (!oldNode || !newNode) return false;
                    const oldText = oldNode.nodeType === 3;
                    const newText = newNode.nodeType === 3;
                    if (oldText !== newText) return false;
                    if (oldText) {
                      const oldRaw = oldNode._text != null ? oldNode._text : (oldNode.textContent != null ? oldNode.textContent : '');
                      const newRaw = newNode._text != null ? newNode._text : (newNode.textContent != null ? newNode.textContent : '');
                      if (String(oldRaw) !== String(newRaw)) return false;
                      pairs.push([oldNode, newNode]);
                      return true;
                    }
                    if (oldNode === newNode) return false;
                    if (oldNode.nodeType && oldNode.nodeType !== 1) return false;
                    if (newNode.nodeType && newNode.nodeType !== 1) return false;
                    if (String(oldNode.tagName || oldNode.tag || '') !== String(newNode.tagName || newNode.tag || '')) return false;
                    if (String(oldNode.pseudo || '') !== String(newNode.pseudo || '')) return false;
                    pairs.push([oldNode, newNode]);
                    const oldKids = childrenOf(oldNode);
                    const newKids = childrenOf(newNode);
                    if (oldKids.length !== newKids.length) return false;
                    for (let ki = 0; ki < oldKids.length; ki += 1) {
                      if (!collectPairs(oldKids[ki], newKids[ki], pairs)) return false;
                    }
                    return true;
                  };
                  for (let ci = 0; ci < children.length; ci += 1) {
                    const target = children[ci];
                    const source = ci < oldChildren.length ? oldChildren[ci] : null;
                    if (!source || source === target || observerIsAttached(source, root)) continue;
                    if (oldDigests[ci] == null || oldDigests[ci] !== digests[ci]) continue;
                    if (source._pipelineOrderIndex !== ci || source._pipelineParentKey !== parentKey) continue;
                    if (source._pipelineCacheContextKey !== contextKey) continue;
                    const sourceKey = obs.keys.get(source);
                    if (!sourceKey) continue;
                    // 墓碑/非 live 复核：source key 必须仍指向当前 live 的 source 自身（已删除/墓碑 key 绝不复活）。
                    if (obs.live.get(sourceKey) !== source) {
                      pipelineRecordMetric('nodeIdRejected', 1);
                      pipelineRecordReject('layout', 'nodeid-tombstone', null);
                      continue;
                    }
                    const pairs = [];
                    if (!collectPairs(source, target, pairs)) {
                      pipelineRecordMetric('nodeIdRejected', 1);
                      pipelineRecordReject('layout', 'skeleton-diff', null);
                      continue;
                    }
                    // 命中应用前双射与墓碑复核（原子：任一节点不过，整棵子树不转移、不改写 key）。
                    let ok = true;
                    const pairKeys = new Set();
                    const keyMoves = [];
                    const targetSet = new Set();
                    for (const [oldNode, newNode] of pairs) {
                      if (targetSet.has(newNode)) { ok = false; break; }
                      targetSet.add(newNode);
                      if (oldNode.nodeType === 3) continue;
                      const oldKey = obs.keys.get(oldNode);
                      if (oldKey != null) {
                        if (pairKeys.has(oldKey) || usedOldKeys.has(oldKey)) { ok = false; break; }
                        if (obs.live.get(oldKey) !== oldNode) { ok = false; break; } // 非墓碑/live 校验
                        pairKeys.add(oldKey);
                        keyMoves.push([oldKey, oldNode, newNode]);
                      }
                    }
                    if (!ok) {
                      pipelineRecordMetric('nodeIdRejected', 1);
                      pipelineRecordReject('layout', 'nodeid-non-bijective', null);
                      continue;
                    }
                    // 原子提交 key/NodeId 转移
                    for (const key of pairKeys) usedOldKeys.add(key);
                    for (const [oldKey, , newNode] of keyMoves) {
                      obs.keys.set(newNode, oldKey);
                      obs.live.set(oldKey, newNode);
                    }
                    let elementPairs = 0;
                    for (const [oldNode, newNode] of pairs) {
                      if (oldNode.nodeType === 3) continue;
                      elementPairs += 1;
                      if (Number.isInteger(oldNode._nodeId)) pipelineSetField(newNode, '_nodeId', oldNode._nodeId);
                      for (const field of ['_pipelineOrderIndex', '_pipelineParentKey', '_pipelineCacheContextKey', '_pipelineCacheKey', '_pipelineApplyPath']) {
                        if (oldNode[field] !== undefined) pipelineSetField(newNode, field, oldNode[field]);
                      }
                    }
                    // layout 快照：命中则直接应用已复核几何（命中不重复写库）；未命中拷贝源盒并写入快照。
                    const targetNodes = pipelineEntryNodeList(target, []);
                    const childApplyPath = observerApplyPath(target, root) || '';
                    const childParentPath = parentPathOf(childApplyPath);
                    const parentSig = pipelineParentContextSignature(parent, childParentPath, viewport, rootFontPx, styleOfRaw, pipelineParentSigCache);
                    const layoutHit = pipelineLookupLayoutSnapshot(pipelineReuseObj, targetNodes, viewport, rootFontPx, parentFontPx, digests[ci], parentSig, ci);
                    if (layoutHit) {
                      pipelineRecordMetric('layoutApplied', layoutHit.boxes.length);
                    } else {
                      for (const [oldNode, newNode] of pairs) if (oldNode.nodeType !== 3) pipelineCopyNodeBox(oldNode, newNode);
                      if (liveEnvContextKeyOfFont(parentFontPx) !== passEnvContextKeyOfFont(parentFontPx)) {
                        pipelineRecordReject('layout', 'commit-revalidate-failed', 'commitRejects');
                        pipelineRecordMetric('epochAborts', 1);
                      } else {
                        pipelineStoreLayoutSnapshot(pipelineReuseObj, targetNodes, viewport, rootFontPx, parentFontPx, digests[ci], parentSig, ci);
                      }
                    }
                    pipelineReusedSources.add(source);
                    pairedCount += 1;
                    pipelineRecordMetric('nodeIdReused', elementPairs);
                  }
                  if (pairedCount > 0 && pairedCount === children.length && children.length === oldChildren.length) {
                    pipelineFullReuseParents.add(parent);
                  }
                } finally {
                  try { delete parent._pipelineRebuildSnapshot; } catch { parent._pipelineRebuildSnapshot = undefined; }
                }
              }
            } else {
              for (const record of records) {
                if (!record || record.kind !== 'structure' || record.op !== 'rebuild' || !record.parent) continue;
                const parent = record.parent;
                if (parent._pipelineRebuildSnapshot) {
                  try { delete parent._pipelineRebuildSnapshot; } catch { parent._pipelineRebuildSnapshot = undefined; }
                }
              }
            }

            for (const record of records) {
              if (pipelineRuntime) {
                if (record.kind === 'structure' && record.parent && pipelineFullReuseParents.has(record.parent)) continue;
                if (record.kind === 'structure' && record.op === 'remove' && record.child && pipelineReusedSources.has(record.child)) continue;
                if (record.kind === 'text' && record.node && pipelineFullReuseParents.has(record.node)) continue;
              }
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
              if (trace) {
                pushTrace({
                  prepMs: 0,
                  textBatchMs: 0,
                  buildMs: trace ? performance.now() - passStarted : 0,
                  kernelMs: 0,
                  applyMs: 0,
                  containerMs: container.ms,
                  upserts: 0,
                  nodes: 0,
                  visitedNodes: 0,
                  recordsProcessed: records.length,
                  removed: 0,
                  reset: false,
                  delta: true,
                  reused: true,
                });
              }
              return container.changed;
            }

            const entriesBuilt = trace ? performance.now() : 0;
            const batchSummary = passBatch ? passBatch.finalize() : null;
            const built = trace ? performance.now() : 0;
            const response = kernel.layoutDelta({
              tree: state.tree,
              viewport: { width: viewport.width, height: viewport.height, dpr: viewport.dpr },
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
            capturePipelineCaches(entries);
            obs.lastViewport = { width: viewport.width, height: viewport.height, dpr: viewport.dpr };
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

      const started = performance.now();
      const kernelDetail = globalThis.__typoraLayoutTrace ? makeKernelDetail() : null;
      const stateTree = sessionStateFor(root).tree;
      let request = { ...buildRequest(root, viewport, requestOptions), tree: stateTree };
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
          request = { ...buildRequest(root, viewport, requestOptions), tree: stateTree };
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
