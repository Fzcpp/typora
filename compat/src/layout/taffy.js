/**
 * Taffy LayoutBackend（契约见 docs/CONTRACTS.md 2.3；架构见 docs/ARCHITECTURE.md 第四节）。
 *
 * The WASM module is loaded lazily by `init()`; nothing touches WebAssembly at
 * import time so the browser bundle and Node tests can decide per host.
 *
 * Batching rules that keep this adapter fast:
 * - `mount/update/insert/remove` only enqueue work;
 * - `compute()` flushes the queue, writes every dirty node's style with a single
 *   `setStyle` call (one Style object per node, never per property), runs one
 *   layout pass and reads every rectangle back;
 * - text is measured through the `measureText` callback, never by calling back
 *   into JS from WASM per property.
 *
 * When the module is not ready `compute()` throws instead of drawing a wrong
 * layout; `src/layout/index.js` turns that into an explicit js fallback.
 */

import { aspectOf, edgeTokens, gapPair, measureNode, parseTrackList } from './js.js';

const EDGE_ORDER = ['top', 'right', 'bottom', 'left'];

const DISPLAY_NAMES = {
  flex: 'Flex', 'inline-flex': 'Flex', block: 'Block', 'inline-block': 'Block',
  inline: 'Block', grid: 'Grid', 'inline-grid': 'Grid', none: 'None'
};
const POSITION_NAMES = { static: 'Static', relative: 'Relative', absolute: 'Absolute', fixed: 'Absolute', sticky: 'Relative' };
const DIRECTION_NAMES = { row: 'Row', 'row-reverse': 'RowReverse', column: 'Column', 'column-reverse': 'ColumnReverse' };
const WRAP_NAMES = { nowrap: 'NoWrap', wrap: 'Wrap', 'wrap-reverse': 'WrapReverse' };
const JUSTIFY_NAMES = {
  'flex-start': 'FlexStart', start: 'Start', center: 'Center', 'flex-end': 'FlexEnd', end: 'End',
  'space-between': 'SpaceBetween', 'space-around': 'SpaceAround', 'space-evenly': 'SpaceEvenly', stretch: 'Stretch'
};
const ALIGN_ITEMS_NAMES = {
  stretch: 'Stretch', normal: 'Stretch', 'flex-start': 'FlexStart', start: 'Start',
  center: 'Center', 'flex-end': 'FlexEnd', end: 'End', baseline: 'Baseline'
};
const ALIGN_CONTENT_NAMES = JUSTIFY_NAMES;
const ALIGN_SELF_NAMES = {
  auto: 'Auto', stretch: 'Stretch', 'flex-start': 'FlexStart', start: 'Start',
  center: 'Center', 'flex-end': 'FlexEnd', end: 'End', baseline: 'Baseline'
};

const enumValue = (module, enumName, table, input) => {
  if (input == null) return undefined;
  const name = table[String(input).trim().toLowerCase()];
  if (!name) return undefined;
  const values = module[enumName];
  return values ? values[name] : undefined;
};

/** -> number | "{n}%" | "auto" (Taffy's Dimension). */
function dimension(value) {
  if (value == null || value === '') return 'auto';
  if (typeof value === 'number') return Number.isFinite(value) ? value : 'auto';
  const text = String(value).trim();
  if (!text || text === 'auto') return 'auto';
  if (text.endsWith('%')) return text;
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) ? parsed : 'auto';
}

function lengthPercentage(value, fallback = 0) {
  const resolved = dimension(value);
  return resolved === 'auto' ? fallback : resolved;
}

/** Shorthand + longhands -> Rect of raw values, or null when nothing was declared. */
function boxRect(source, name) {
  const tokens = edgeTokens(source[name]);
  const result = { top: null, right: null, bottom: null, left: null };
  let declared = false;
  if (tokens) {
    declared = true;
    for (let index = 0; index < EDGE_ORDER.length; index++) result[EDGE_ORDER[index]] = tokens[index];
  }
  for (const side of EDGE_ORDER) {
    const value = source[name + side[0].toUpperCase() + side.slice(1)];
    if (value == null || value === '') continue;
    result[side] = value;
    declared = true;
  }
  return declared ? result : null;
}

function mapRect(rect, convert) {
  return {
    left: convert(rect.left),
    right: convert(rect.right),
    top: convert(rect.top),
    bottom: convert(rect.bottom)
  };
}

const inlineLength = (value) => (dimension(value) === 'auto' ? 0 : dimension(value));

const TRACK_KEYWORDS = new Set(['auto', 'min-content', 'max-content']);

function trackValue(value) {
  if (value == null) return 'auto';
  if (typeof value === 'number') return Number.isFinite(value) ? value : 'auto';
  const text = String(value).trim();
  if (!text) return 'auto';
  if (TRACK_KEYWORDS.has(text)) return text;
  if (text.endsWith('%') || text.endsWith('fr')) return text;
  const parsed = parseFloat(text);
  return Number.isFinite(parsed) ? parsed : 'auto';
}

function toTaffyTrack(track) {
  return { min: trackValue(track.min), max: trackValue(track.max) };
}

function toPlacement(part) {
  if (part == null || part === '') return 'auto';
  if (typeof part === 'number') return Number.isFinite(part) ? part : 'auto';
  const text = String(part).trim();
  const span = /^span\s+(\d+)$/i.exec(text);
  if (span) return { span: Number(span[1]) };
  const numeric = parseFloat(text);
  return Number.isFinite(numeric) ? numeric : 'auto';
}

function gridPlacement(value, start, end) {
  const pickStart = (part) => (start != null ? start : part);
  const pickEnd = (part) => (end != null ? end : part);
  if (value != null && typeof value === 'object') {
    return { start: toPlacement(value.start ?? value.line), end: toPlacement(value.end) };
  }
  if (value != null) {
    const parts = String(value).split('/');
    return {
      start: toPlacement(pickStart(parts[0])),
      end: toPlacement(pickEnd(parts.length > 1 ? parts[1] : null))
    };
  }
  if (start == null && end == null) return null;
  return { start: toPlacement(start), end: toPlacement(end) };
}

export function createTaffyBackend(options = {}) {
  const measureText = typeof options.measureText === 'function'
    ? options.measureText
    : (node, available) => {
      const size = measureNode(node, available && available.width > 0 ? available.width : 0);
      return { width: size.width, height: size.height };
    };
  const autoInit = options.autoInit !== false;

  let module = options.taffy || null;
  let tree = null;
  let ready = false;
  let initPromise = null;
  let initError = null;
  let rootNode = null;
  let rootSize = null;
  let structuralDirty = true;
  let measured = false;

  let nodeIds = new WeakMap();
  let records = new Map();
  const pending = [];

  const failure = { last: null, reported: false };

  function init() {
    if (initPromise) return initPromise;
    initPromise = (async () => {
      if (!module) module = await import('taffy-layout');
      if (typeof module.loadTaffy === 'function') await module.loadTaffy();
      tree = new module.TaffyTree();
      tree.disableRounding();
      ready = true;
      return undefined;
    })().catch((error) => {
      initError = error;
      throw error;
    });
    return initPromise;
  }
  if (autoInit) init().catch(() => {});

  function layoutChildren(node) {
    const out = [];
    for (const child of node._children || []) {
      if (child.nodeType === 3) {
        if (String(child._text || '').trim()) out.push(child);
      } else {
        out.push(child);
      }
    }
    return out;
  }

  function makeStyle(node) {
    const style = new module.Style();
    const source = node.style || {};

    // CSS box-sizing, with the CSS initial value as the default: a declared
    // width is the content width unless the element asks for border-box.
    const boxSizing = enumValue(module, 'BoxSizing', { 'border-box': 'BorderBox', 'content-box': 'ContentBox' }, source.boxSizing);
    style.boxSizing = boxSizing !== undefined ? boxSizing : module.BoxSizing.ContentBox;

    if (!node.visible) {
      style.display = module.Display.None;
    } else {
      const display = enumValue(module, 'Display', DISPLAY_NAMES, source.display);
      // CSS defaults to block flow; the js backend does the same, so keep both
      // engines aligned for containers that never declare a display.
      style.display = display === undefined ? module.Display.Block : display;
    }

    const position = enumValue(module, 'Position', POSITION_NAMES, source.position);
    style.position = position === undefined ? module.Position.Static : position;

    const direction = enumValue(module, 'FlexDirection', DIRECTION_NAMES, source.flexDirection);
    if (direction !== undefined) style.flexDirection = direction;
    const wrap = enumValue(module, 'FlexWrap', WRAP_NAMES, source.flexWrap);
    if (wrap !== undefined) style.flexWrap = wrap;
    const justify = enumValue(module, 'JustifyContent', JUSTIFY_NAMES, source.justifyContent);
    if (justify !== undefined) style.justifyContent = justify;
    const alignItems = enumValue(module, 'AlignItems', ALIGN_ITEMS_NAMES, source.alignItems);
    if (alignItems !== undefined) style.alignItems = alignItems;
    const alignContent = enumValue(module, 'AlignContent', ALIGN_CONTENT_NAMES, source.alignContent);
    if (alignContent !== undefined) style.alignContent = alignContent;
    const alignSelf = enumValue(module, 'AlignSelf', ALIGN_SELF_NAMES, source.alignSelf);
    if (alignSelf !== undefined) style.alignSelf = alignSelf;

    // place-items: <align-items> <justify-items>; one value sets both.
    const placeItems = source.placeItems != null ? String(source.placeItems).trim().split(/\s+/) : null;
    if (placeItems && placeItems.length) {
      if (source.alignItems == null) {
        const placeAlign = enumValue(module, 'AlignItems', ALIGN_ITEMS_NAMES, placeItems[0]);
        if (placeAlign !== undefined) style.alignItems = placeAlign;
      }
      const justifyName = placeItems.length > 1 ? placeItems[1] : placeItems[0];
      const placeJustify = enumValue(module, 'AlignItems', ALIGN_SELF_NAMES, justifyName);
      if (placeJustify !== undefined) style.justifyItems = placeJustify;
    }
    const justifyItems = enumValue(module, 'AlignItems', ALIGN_SELF_NAMES, source.justifyItems);
    if (justifyItems !== undefined) style.justifyItems = justifyItems;

    const columns = parseTrackList(source.gridTemplateColumns);
    if (columns) style.gridTemplateColumns = columns.map(toTaffyTrack);
    const rows = parseTrackList(source.gridTemplateRows);
    if (rows) style.gridTemplateRows = rows.map(toTaffyTrack);

    const column = gridPlacement(source.gridColumn, source.gridColumnStart, source.gridColumnEnd);
    if (column) style.gridColumn = column;
    const row = gridPlacement(source.gridRow, source.gridRowStart, source.gridRowEnd);
    if (row) style.gridRow = row;

    if (source.width != null || source.height != null) {
      style.size = { width: dimension(source.width), height: dimension(source.height) };
    }
    // The layout root covers the viewport unless CSS sizes it, matching the js
    // backend and the runtime contract (the root UI node is the whole surface).
    if (node === rootNode && rootSize) {
      style.size = {
        width: source.width != null ? dimension(source.width) : rootSize.width,
        height: source.height != null ? dimension(source.height) : rootSize.height
      };
    }
    // A replaced element (canvas buffer, image) has intrinsic dimensions.
    // Taffy leaves have no intrinsic size of their own, so declare it: both
    // axes when CSS declares neither, the ratio when CSS declares exactly one.
    const intrinsic = node.intrinsicSize;
    if (intrinsic && node.nodeType === 1) {
      const intrinsicWidth = Number(intrinsic.width);
      const intrinsicHeight = Number(intrinsic.height);
      if (intrinsicWidth > 0 && intrinsicHeight > 0) {
        const declaredWidth = source.width != null;
        const declaredHeight = source.height != null;
        if (!declaredWidth && !declaredHeight) {
          style.size = { width: dimension(intrinsicWidth), height: dimension(intrinsicHeight) };
        } else if (declaredWidth !== declaredHeight) {
          style.aspectRatio = aspectOf(source) || intrinsicWidth / intrinsicHeight;
        }
      }
    }
    if (source.minWidth != null || source.minHeight != null) {
      style.minSize = { width: dimension(source.minWidth), height: dimension(source.minHeight) };
    }
    if (source.maxWidth != null || source.maxHeight != null) {
      style.maxSize = { width: dimension(source.maxWidth), height: dimension(source.maxHeight) };
    }

    const padding = boxRect(source, 'padding');
    if (padding) style.padding = mapRect(padding, inlineLength);
    const margin = boxRect(source, 'margin');
    if (margin) style.margin = mapRect(margin, dimension);

    const insets = { left: 'auto', right: 'auto', top: 'auto', bottom: 'auto' };
    const insetTokens = edgeTokens(source.inset);
    if (insetTokens) {
      for (let index = 0; index < EDGE_ORDER.length; index++) insets[EDGE_ORDER[index]] = dimension(insetTokens[index]);
    }
    for (const side of EDGE_ORDER) {
      if (source[side] != null && source[side] !== '') insets[side] = dimension(source[side]);
    }
    style.inset = insets;

    if (source.gap != null || source.rowGap != null || source.columnGap != null) {
      const pair = gapPair(source);
      style.gap = {
        width: lengthPercentage(pair.column, 0),
        height: lengthPercentage(pair.row, 0)
      };
    }

    if (source.flexGrow != null) style.flexGrow = Number(source.flexGrow) || 0;
    else if (typeof source.flex === 'number') style.flexGrow = source.flex;
    if (source.flexShrink != null) style.flexShrink = Number(source.flexShrink) || 0;
    if (source.flexBasis != null) style.flexBasis = dimension(source.flexBasis);

    const ratio = aspectOf(source);
    if (ratio > 0) style.aspectRatio = ratio;

    const overflow = String(source.overflow || '');
    if (overflow === 'hidden') style.overflow = { x: module.Overflow.Hidden, y: module.Overflow.Hidden };
    else if (overflow === 'clip') style.overflow = { x: module.Overflow.Clip, y: module.Overflow.Clip };

    return style;
  }

  function applyStyle(node, id) {
    const style = makeStyle(node);
    try {
      tree.setStyle(id, style);
    } finally {
      style.free();
    }
  }

  function rebuild() {
    if (tree) tree.free();
    tree = new module.TaffyTree();
    tree.disableRounding();
    nodeIds = new WeakMap();
    records = new Map();
    measured = false;

    const build = (node) => {
      const children = layoutChildren(node);
      const childIds = children.map(build);
      const style = makeStyle(node);
      let id;
      try {
        id = childIds.length ? tree.newWithChildren(style, childIds) : tree.newLeaf(style);
      } finally {
        style.free();
      }
      nodeIds.set(node, id);
      if (node.id) records.set(String(node.id), node);
      if (node.nodeType === 3) {
        tree.setNodeContext(id, { node });
        measured = true;
      }
      return id;
    };

    build(rootNode);
    structuralDirty = false;
  }

  function restyle() {
    let changed = false;
    const visit = (node) => {
      if (changed) return;
      const id = nodeIds.get(node);
      if (id === undefined) { changed = true; return; }
      applyStyle(node, id);
      const children = layoutChildren(node);
      if (children.length !== tree.childCount(id)) { changed = true; return; }
      for (const child of children) visit(child);
    };
    visit(rootNode);
    if (changed) rebuild();
  }

  function flush() {
    if (!pending.length) return;
    for (const operation of pending.splice(0)) {
      if (operation.type === 'update') {
        const node = operation.node || findNode(operation.id);
        if (node && operation.patch) Object.assign(node.style, operation.patch);
      } else if (operation.type === 'insert') {
        const parent = operation.parentId == null ? rootNode : findNode(operation.parentId);
        if (parent && operation.node) parent.appendChild(operation.node);
        structuralDirty = true;
      } else if (operation.type === 'remove') {
        const node = findNode(operation.id);
        if (node && node.parentElement) node.parentElement.removeChild(node);
        structuralDirty = true;
      }
    }
  }

  function findNode(id) {
    if (id == null || id === '') return null;
    const direct = records.get(String(id));
    if (direct) return direct;
    let found = null;
    const visit = (node) => {
      if (found) return;
      if (String(node.id) === String(id)) { found = node; return; }
      for (const child of node._children || []) visit(child);
    };
    if (rootNode) visit(rootNode);
    return found;
  }

  const measure = (known, available, id, context, style) => {
    if (style && typeof style.free === 'function') style.free();
    const knownWidth = known.width;
    const knownHeight = known.height;
    if (knownWidth != null && knownHeight != null) return { width: knownWidth, height: knownHeight };
    const availableWidth = typeof available.width === 'number' ? available.width : null;
    const availableHeight = typeof available.height === 'number' ? available.height : null;
    let size = null;
    try {
      size = measureText(context.node, {
        width: knownWidth != null ? knownWidth : availableWidth,
        height: knownHeight != null ? knownHeight : availableHeight
      });
    } catch (error) {
      failure.last = error;
    }
    const width = knownWidth != null ? knownWidth : Math.max(0, Number(size && size.width) || 0);
    const height = knownHeight != null ? knownHeight : Math.max(0, Number(size && size.height) || 0);
    return { width, height };
  };

  function readBack() {
    const visit = (node, parentX, parentY) => {
      const id = nodeIds.get(node);
      if (id === undefined) return;
      const layout = tree.getLayout(id);
      const x = parentX + layout.x;
      const y = parentY + layout.y;
      const w = layout.width;
      const h = layout.height;
      layout.free();
      node.layout = { x, y, w, h };
      const overflow = String((node.style || {}).overflow || '');
      node._clip = overflow === 'hidden' || overflow === 'clip';
      for (const child of layoutChildren(node)) visit(child, x, y);
    };
    visit(rootNode, 0, 0);
    // Layout only clears the layout flag: a pending repaint must survive a
    // forced synchronous layout pass.
    if (rootNode.dirty) rootNode.dirty.layout = false;
  }

  return {
    kind: 'taffy',
    get ready() { return ready; },
    get error() { return initError; },
    get lastFailure() { return failure.last; },
    init,
    mount(node) {
      rootNode = node || null;
      structuralDirty = true;
    },
    update(id, patch) {
      pending.push({ type: 'update', id, node: findNode(id), patch });
    },
    insert(parentId, node) {
      pending.push({ type: 'insert', parentId, node });
    },
    remove(id) {
      pending.push({ type: 'remove', id });
    },
    compute(viewport) {
      if (!ready) {
        throw new Error('taffy layout backend is not ready: await backend.init() before compute()');
      }
      if (!rootNode) return;
      rootSize = {
        width: Number(viewport && viewport.width) || 0,
        height: Number(viewport && viewport.height) || 0
      };
      flush();
      if (structuralDirty) rebuild();
      else restyle();

      const rootId = nodeIds.get(rootNode);
      if (rootId === undefined) throw new Error('taffy layout backend lost the root node id');
      const available = {
        width: Number(viewport && viewport.width) || 0,
        height: Number(viewport && viewport.height) || 0
      };
      try {
        if (measured) tree.computeLayoutWithMeasure(rootId, available, measure);
        else tree.computeLayout(rootId, available);
      } catch (error) {
        failure.last = error;
        throw new Error('taffy layout computation failed: ' + (error && error.message ? error.message : error));
      }
      readBack();
    },
    rect(id) {
      const node = findNode(id);
      if (!node || !node.layout) return { x: 0, y: 0, width: 0, height: 0 };
      const { x, y, w, h } = node.layout;
      return { x, y, width: w, height: h };
    },
    dispose() {
      if (tree) {
        try { tree.free(); } catch (error) { failure.last = error; }
      }
      tree = null;
      ready = false;
      initPromise = null;
      rootNode = null;
      nodeIds = new WeakMap();
      records = new Map();
      pending.length = 0;
      structuralDirty = true;
    }
  };
}

export default createTaffyBackend;
