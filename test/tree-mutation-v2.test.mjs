import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { createV2MetricsRevisionController } from '../src/page/boot.js';
import { createRustBackend, buildRequest, applyBoxes } from '../src/layout/rust-backend.js';
import {
  UINode, layoutStyleOf, TreeMutationObserver, setActiveRules, setActivePseudoRules, setActiveVariables,
  setTextWidthHook, takeInvalidations, pendingInvalidationCount, recordViewportInvalidation,
} from '../compat/src/ui/tree.js';
import { installDomShim } from '../compat/src/dom/shim.js';
import { compileCSS } from '../compat/src/css/compile.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const api = instance.exports;
const decoder = new TextDecoder();

let oracleFullSeq = 0;
function oracleLayoutFull(request) {
  const kernel = createWasmKernel(api);
  return kernel.layout({ ...request, tree: 'oracle_full:' + (++oracleFullSeq) });
}

function measure(style, text) {
  const value = text == null ? '' : String(text);
  const width = Array.from(value).length * 10;
  return {
    width, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7,
    trimWidth: value.trim() === value ? width : Array.from(value.trim()).length * 10,
    spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
  };
}
function advances(style, text) {
  return Array.from(String(text || '')).map(() => 10);
}
const measureOptions = { measure, advances };

function textNode(text) {
  const node = new UINode('#text');
  node.textContent = text;
  return node;
}

function buildTree() {
  const body = new UINode('body');
  body.style.width = '800px';
  body.style.fontSize = '14px';
  body.style.lineHeight = '20px';
  const hud = new UINode('div');
  hud.style.display = 'block';
  hud.style.padding = '8px';
  const label = new UINode('div');
  label.style.fontSize = '14px';
  label.style.lineHeight = '20px';
  label.appendChild(textNode('SCORE'));
  const num = new UINode('div');
  num.style.display = 'inline-block';
  num.style.fontSize = '14px';
  num.style.lineHeight = '20px';
  num.appendChild(textNode('0'));
  const staticBox = new UINode('div');
  staticBox.style.width = '40px';
  staticBox.style.height = '10px';
  hud.appendChild(label);
  hud.appendChild(num);
  body.appendChild(staticBox);
  body.appendChild(hud);
  return { body, hud, label, num, staticBox, numText: num._children[0], labelText: label._children[0] };
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function bitsOf(value) {
  f32Scratch[0] = Number(value);
  return u32Scratch[0];
}
function collectState(root) {
  const out = new Map();
  const walk = (node, nodePath) => {
    const layout = node.layout || { x: 0, y: 0, w: 0, h: 0 };
    const content = node.contentLayout || { x: 0, y: 0, w: 0, h: 0 };
    out.set(nodePath, {
      layout: [bitsOf(layout.x), bitsOf(layout.y), bitsOf(layout.w), bitsOf(layout.h)],
      content: [bitsOf(content.x), bitsOf(content.y), bitsOf(content.w), bitsOf(content.h)],
      lines: (node.lines || []).map((line) => [line.start, line.end, bitsOf(line.x), bitsOf(line.width), bitsOf(line.baseline)]),
    });
    const counters = new Map();
    for (const child of node._children || []) {
      if (child.nodeType === 3) continue;
      if (child._pseudo) { walk(child, nodePath + '::' + child.pseudo); continue; }
      const tag = String(child.tagName || '').toLowerCase();
      const index = (counters.get(tag) || 0) + 1;
      counters.set(tag, index);
      walk(child, nodePath + '/' + tag + '[' + index + ']');
    }
  };
  walk(root, String(root.tagName || 'body').toLowerCase());
  return out;
}
function assertSameState(actual, expected, label = '') {
  assert.deepEqual([...actual.keys()], [...expected.keys()], label + ' node paths');
  for (const [nodePath, left] of actual) {
    const right = expected.get(nodePath);
    assert.deepEqual(left, right, label + ' state bits ' + nodePath);
  }
}
function oracleState(viewport, mutate) {
  const fresh = buildTree();
  if (mutate) mutate(fresh);
  const request = buildRequest(fresh.body, viewport, { ...measureOptions, styleOf: layoutStyleOf });
  const response = oracleLayoutFull(request);
  applyBoxes(fresh.body, response);
  return collectState(fresh.body);
}

// LK2/LKO2 decoders used only to prove the wire contract (ops + changed boxes).
function createBytesReader(bytes) {
  const reader = { pos: 0, data: bytes };
  reader.u8 = () => { if (reader.pos >= reader.data.length) throw new Error('truncated'); return reader.data[reader.pos++]; };
  reader.bytes = (n) => { if (n < 0 || reader.pos + n > reader.data.length) throw new Error('truncated'); const out = reader.data.subarray(reader.pos, reader.pos + n); reader.pos += n; return out; };
  reader.u16 = () => reader.u8() | (reader.u8() << 8);
  reader.u32 = () => { const p = reader.pos; const v = (reader.data[p] | (reader.data[p + 1] << 8) | (reader.data[p + 2] << 16) | (reader.data[p + 3] << 24)) >>> 0; reader.pos += 4; return v; };
  reader.f32 = () => { const p = reader.pos; const view = new DataView(reader.data.buffer, reader.data.byteOffset + p, 4); reader.pos += 4; return view.getFloat32(0, true); };
  reader.varint = () => { let value = 0; for (let index = 0; index < 5; index += 1) { const byte = reader.u8(); value += (byte & 0x7F) * (2 ** (index * 7)); if (!(byte & 0x80)) return value; } throw new Error('varint'); };
  reader.str = () => decoder.decode(reader.bytes(reader.varint()));
  reader.opt = (read) => (reader.u8() ? read() : null);
  return reader;
}
function skipFontMetrics(r) {
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32());
}
function skipTextMetrics(r) {
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32(); r.f32(); r.f32();
}
function skipFirstLineText(r) {
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32()); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32();
  if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) r.f32(); }
}
function skipInlineEntry(r) {
  if (r.u8() === 1) { r.varint(); return; }
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32()); r.f32();
  r.opt(() => r.str()); r.opt(() => r.varint());
  if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) r.f32(); }
  r.f32(); r.f32(); r.u8(); r.opt(() => r.f32());
  if (r.u8()) skipFirstLineText(r);
}
function skipTextBundle(r) {
  r.str();
  if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) skipInlineEntry(r); }
  if (r.u8()) skipTextMetrics(r);
  if (r.u8()) skipFontMetrics(r);
  r.u32(); // Step2c: bundle-level metrics_rev
}
function skipStyleValue(r) {
  const tag = r.u8();
  if (tag === 1) r.str();
  else if (tag === 2) { for (let k = 0; k < 8; k += 1) r.u8(); }
  else if (tag === 3) r.u8();
  else if (tag !== 0) throw new Error('bad style tag');
}
function skipStyleRecord(r, typedStyle = false) {
  if (typedStyle) {
    assert.equal(r.u8(), 0xFF, 'typed style marker');
    assert.equal(r.u8(), 2, 'typed style schema rev');
    r.u32();
    const fields = r.varint();
    for (let i = 0; i < fields; i += 1) { r.varint(); skipStyleValue(r); }
    const extras = r.varint();
    for (let i = 0; i < extras; i += 1) { r.str(); skipStyleValue(r); }
    return;
  }
  const count = r.varint();
  for (let i = 0; i < count; i += 1) {
    r.str();
    skipStyleValue(r);
  }
}
function readNodeRecord(r) {
  const id = r.varint(); const parentId = r.varint(); const order = r.varint();
  const styleId = r.varint(); const textId = r.varint(); const tag = r.str();
  r.varint(); r.varint(); const flags = r.u8();
  if (flags & 1) { r.f32(); r.f32(); }
  if (flags & 2) { r.varint(); if (r.u8()) skipFontMetrics(r); }
  return { id, parentId, order, styleId, textId, tag, flags };
}
function parseLk2Frame(input) {
  const r = createBytesReader(input);
  const magic = decoder.decode(r.bytes(4));
  assert.equal(magic, 'LK2\0');
  const version = r.u16();
  assert.equal(version, 2);
  const kind = r.u8();
  const flags = r.u8();
  const frameId = r.u32();
  r.f32(); r.f32(); r.f32();
  const treeKey = r.str();
  const typedStyle = (flags & 0x04) !== 0;
  const out = { kind: kind === 0 ? 'full' : 'delta', flags, frameId, treeKey, typedStyle, ops: [] };
  if (kind === 0) return out;
  const count = r.varint();
  for (let i = 0; i < count; i += 1) {
    const op = r.u8();
    if (op === 0x01) { const viewport = { width: r.f32(), height: r.f32(), dpr: r.f32() }; out.ops.push({ op, viewport }); }
    else if (op === 0x02) out.ops.push({ op, record: readNodeRecord(r) });
    else if (op === 0x03) out.ops.push({ op, nodeId: r.varint() });
    else if (op === 0x04) out.ops.push({ op, nodeId: r.varint(), parentId: r.varint(), order: r.varint() });
    else if (op === 0x05) out.ops.push({ op, nodeId: r.varint(), styleId: r.varint() });
    else if (op === 0x06) out.ops.push({ op, nodeId: r.varint(), textId: r.varint() });
    else if (op === 0x07) { const parentId = r.varint(); const n = r.varint(); const ids = []; for (let k = 0; k < n; k += 1) ids.push(r.varint()); out.ops.push({ op, parentId, childIds: ids }); }
    else if (op === 0x08) { const invKind = r.u8(); const hasNode = r.u8(); const nodeId = hasNode ? r.varint() : null; out.ops.push({ op, invKind, nodeId }); }
    else if (op === 0x09) { const styleId = r.varint(); skipStyleRecord(r, typedStyle); out.ops.push({ op, styleId }); }
    else if (op === 0x0A) { const textId = r.varint(); skipTextBundle(r); out.ops.push({ op, textId }); }
    else if (op === 0x0B) out.ops.push({ op });
    else throw new Error('unknown op ' + op);
  }
  assert.equal(r.pos, input.length, 'LK2 trailing bytes');
  return out;
}
function parseLko2Frame(output) {
  const r = createBytesReader(output);
  const magic = decoder.decode(r.bytes(4));
  assert.equal(magic, 'LKO2');
  assert.equal(r.u16(), 2);
  const status = r.u8();
  const frameId = r.u32();
  const flags = r.u8();
  const stats = [];
  for (let i = 0; i < 8; i += 1) stats.push(r.varint());
  const full = (flags & 1) === 1;
  const removed = [];
  const boxes = [];
  const lines = [];
  if (!full) {
    const removedCount = r.varint();
    for (let i = 0; i < removedCount; i += 1) removed.push(r.varint());
  }
  const boxCount = r.varint();
  for (let i = 0; i < boxCount; i += 1) {
    const id = r.varint(); const boxFlags = r.u8();
    const rect = [r.f32(), r.f32(), r.f32(), r.f32()];
    const content = [r.f32(), r.f32(), r.f32(), r.f32()];
    boxes.push({ id, flags: boxFlags, rect, content });
  }
  const lineCount = r.varint();
  for (let i = 0; i < lineCount; i += 1) {
    const id = r.varint(); const rev = r.u32(); const count = r.varint();
    const items = [];
    for (let k = 0; k < count; k += 1) items.push({ start: r.varint(), end: r.varint(), x: r.f32(), width: r.f32(), baseline: r.f32() });
    lines.push({ id, rev, items });
  }
  assert.equal(r.pos, output.length, 'LKO2 trailing bytes');
  return { status, frameId, flags, full, stats, removed, boxes, lines };
}
function encodeLko2Frame(frame) {
  const bytes = [];
  const pushU32 = (value) => {
    const v = value >>> 0;
    bytes.push(v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, (v >>> 24) & 0xFF);
  };
  const pushVarint = (value) => {
    let n = Number(value);
    if (!Number.isFinite(n) || n < 0) n = 0;
    do {
      let b = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) b |= 128;
      bytes.push(b);
    } while (n > 0);
  };
  const pushF32 = (value) => { f32Scratch[0] = Number(value); pushU32(u32Scratch[0]); };
  bytes.push(0x4c, 0x4b, 0x4f, 0x32);
  bytes.push(2, 0);
  bytes.push(frame.status & 0xFF);
  pushU32(frame.frameId);
  bytes.push(frame.flags & 0xFF);
  for (let i = 0; i < 8; i += 1) pushVarint(frame.stats[i] || 0);
  if (!frame.full) {
    pushVarint(frame.removed.length);
    for (const id of frame.removed) pushVarint(id);
  }
  pushVarint(frame.boxes.length);
  for (const box of frame.boxes) {
    pushVarint(box.id);
    bytes.push(box.flags & 0xFF);
    for (const v of box.rect) pushF32(v);
    for (const v of box.content) pushF32(v);
  }
  pushVarint(frame.lines.length);
  for (const entry of frame.lines) {
    pushVarint(entry.id);
    pushU32(entry.rev);
    pushVarint(entry.items.length);
    for (const item of entry.items) {
      pushVarint(item.start);
      pushVarint(item.end);
      pushF32(item.x);
      pushF32(item.width);
      pushF32(item.baseline);
    }
  }
  return Uint8Array.from(bytes);
}

function makeHarness() {
  const frames = [];
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
  };
  wrapped.kernel_step = (p, l) => {
    const input = new Uint8Array(api.memory.buffer, p, l).slice();
    const out = api.kernel_step(p, l);
    const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
    frames.push({ input, output });
    return out;
  };
  const kernel = createWasmKernel(wrapped);
  const backend = createRustBackend({
    kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver,
  });
  const tree = buildTree();
  backend.mount(tree.body);
  return { frames, kernel, backend, tree };
}

function resetGlobals() {
}

test('TreeMutationObserver 记录四类源头、pending 与 overflow 自愈信号', () => {
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const root = new UINode('body');
  const box = new UINode('div');
  const text = textNode('A');
  root.appendChild(box);
  box.appendChild(text);
  TreeMutationObserver.reset();
  assert.equal(pendingInvalidationCount(), 0);
  box.style.width = '80px';
  box.classList.add('warm');
  box.setAttribute('data-open', '1');
  text.textContent = 'B';
  const extra = new UINode('span');
  box.appendChild(extra);
  box.removeChild(extra);
  recordViewportInvalidation(640, 480, 2);
  assert.ok(pendingInvalidationCount() > 0);
  const batch = takeInvalidations();
  assert.equal(batch.records, batch, 'takeInvalidations 批对象同时提供 records 数组');
  assert.equal(batch.overflow, false);
  assert.equal(pendingInvalidationCount(), 0);
  const kinds = new Set(batch.map((record) => record.kind));
  for (const kind of ['text', 'style', 'structure', 'viewport']) assert.ok(kinds.has(kind), '缺少 ' + kind);
  assert.ok(batch.some((record) => record.kind === 'viewport' && record.width === 640 && record.height === 480 && record.dpr === 2));
  const counts = { text: 1, style: 2, structure: 3, viewport: 4 };
  for (const record of batch) assert.equal(record.kindCode, counts[record.kind]);
  TreeMutationObserver.reset();
  for (let i = 0; i < 5000; i += 1) text.textContent = 'T' + i;
  const overflowBatch = takeInvalidations();
  assert.equal(overflowBatch.overflow, true, '超过聚合上限必须上报 overflow');
  TreeMutationObserver.reset();
});

test('v2 observer 四类写入口 → 增量 op → 只含变化盒，与 Full oracle 逐 bit 一致', () => {
  resetGlobals();
  setActiveRules([{ selector: '.wide', style: { width: '140px' } }]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  setTextWidthHook((node, text) => measure(layoutStyleOf(node), text));
  const { frames, backend, tree } = makeHarness();
  const mirror = buildTree();
  const viewport = { width: 800, height: 600 };
  backend.compute(viewport);
  assert.equal(frames.length, 1, '首帧经 kernel_step Full');
  assert.equal(parseLk2Frame(frames[0].input).kind, 'full');
  assert.equal(parseLko2Frame(frames[0].output).status, 0);
  assert.ok(Number.isInteger(tree.body._nodeId) && tree.body._nodeId > 0);
  const staticId = tree.staticBox._nodeId;
  const labelId = tree.label._nodeId;
  const numId = tree.num._nodeId;

  const step = (label, mutate, nextViewport, expectOps) => {
    const before = frames.length;
    mutate(tree);
    mutate(mirror);
    backend.compute(nextViewport || viewport);
    const added = frames.slice(before);
    assert.equal(added.length, 1, label + ' 应恰好发一帧');
    const inputFrame = parseLk2Frame(added[0].input);
    const outputFrame = parseLko2Frame(added[0].output);
    assert.equal(inputFrame.kind, 'delta', label + ' 应走 Delta 帧');
    assert.equal(outputFrame.status, 0, label + ' status');
    assert.equal(outputFrame.full, false, label + ' 输出不得退化为 Full');
    const opSet = new Set(inputFrame.ops.map((entry) => entry.op));
    for (const op of expectOps) assert.ok(opSet.has(op), label + ' 缺少 op 0x' + op.toString(16) + ' / ' + JSON.stringify(inputFrame.ops));
    assert.ok(outputFrame.boxes.length <= 6, label + ' 输出只应包含变化盒');
    assert.ok(outputFrame.boxes.every((box) => box.flags !== 0), label + ' BoxDelta flags 必须非零');
    const oracleRequest = buildRequest(mirror.body, nextViewport || viewport, { ...measureOptions, styleOf: layoutStyleOf });
    const oracleResponse = oracleLayoutFull(oracleRequest);
    applyBoxes(mirror.body, oracleResponse);
    assertSameState(collectState(tree.body), collectState(mirror.body), label);
    return { inputFrame, outputFrame };
  };

  // Text: textContent 写入口 -> UpsertText + SetText
  const textStep = step('text', (t) => { t.num.textContent = '100'; }, viewport, [0x0A, 0x06]);
  assert.ok(textStep.outputFrame.boxes.some((box) => box.id === numId), '文本变宽应输出 num 变化盒');
  assert.ok(!textStep.outputFrame.boxes.some((box) => box.id === labelId), '未变 label 不应出现在变化盒');
  assert.ok(!textStep.outputFrame.boxes.some((box) => box.id === staticId), '未变 staticBox 不应出现在变化盒');

  // Style: classList.add 写入口 -> UpsertStyle + SetStyle
  const beforePaint = frames.length;
  tree.num.style.color = '#f00';
  backend.compute(viewport);
  assert.equal(frames.length, beforePaint, '纯绘制属性变化不得发内核帧');
  const styleStep = step('style', (t) => { t.num.classList.add('wide'); }, viewport, [0x09, 0x05]);
  assert.ok(styleStep.outputFrame.boxes.some((box) => box.id === numId), '样式变宽应输出 num 变化盒');
  assert.ok(!styleStep.outputFrame.boxes.some((box) => box.id === labelId), '样式变化不应输出未变 label');
  assert.ok(!styleStep.outputFrame.boxes.some((box) => box.id === staticId), '样式变化不应输出未变 staticBox');

  // Structure: insertBefore 写入口 -> InsertNode，既有 NodeId 保持不复用
  const oldIds = { body: tree.body._nodeId, hud: tree.hud._nodeId, label: tree.label._nodeId, num: tree.num._nodeId };
  const insertStep = step('structure-insert', (t) => {
    const extra = new UINode('div');
    extra.style.height = '10px';
    extra.appendChild(textNode('X'));
    t.hud.insertBefore(extra, t.label);
    t.extra = extra;
  }, viewport, [0x02]);
  assert.equal(tree.body._nodeId, oldIds.body);
  assert.equal(tree.hud._nodeId, oldIds.hud);
  assert.equal(tree.label._nodeId, oldIds.label);
  assert.equal(tree.num._nodeId, oldIds.num);
  assert.ok(tree.extra._nodeId > Math.max(...Object.values(oldIds)), '新节点 NodeId 必须大于既有高水位');
  assert.ok(insertStep.outputFrame.boxes.some((box) => box.id === tree.extra._nodeId));
  assert.ok(!insertStep.outputFrame.boxes.some((box) => box.id === staticId));

  // Structure: removeChild 写入口 -> RemoveSubtree + moved sibling order
  const removeStep = step('structure-remove', (t) => { t.hud.removeChild(t.extra); }, viewport, [0x03]);
  assert.ok(removeStep.outputFrame.removed.includes(tree.extra._nodeId), 'removed_ids 应包含被删节点');
  assert.ok(!removeStep.outputFrame.boxes.some((box) => box.id === tree.extra._nodeId), 'removed 与 changed_boxes 不得重叠');
  assert.ok(!removeStep.outputFrame.boxes.some((box) => box.id === staticId));

  // Structure: reorder existing siblings -> MoveNode，既有 NodeId 保持
  const moveStep = step('structure-reorder', (t) => { t.hud.insertBefore(t.num, t.label); }, viewport, [0x04]);
  assert.equal(tree.num._nodeId, numId);
  assert.equal(tree.label._nodeId, labelId);
  assert.ok(moveStep.outputFrame.boxes.some((box) => box.id === numId));
  assert.ok(!moveStep.outputFrame.boxes.some((box) => box.id === staticId));

  // Viewport: shim.setViewport 写入口 -> SetViewport（style 依赖视口单位时输出变化盒）
  tree.body.style.width = '100vw';
  mirror.body.style.width = '100vw';
  backend.compute(viewport);
  const beforeViewport = frames.length;
  const dom = installDomShim({
    name: 'test', strict: false,
    getSystemInfoSync: () => ({ windowWidth: viewport.width, windowHeight: viewport.height, pixelRatio: 1 }),
  }, tree.body, { viewport, installGlobals: false, rules: [], variables: {}, pseudoRules: [] });
  const freshViewport = { width: 640, height: 480 };
  dom.setViewport({ width: freshViewport.width, height: freshViewport.height });
  backend.compute(freshViewport);
  const viewportFrames = frames.slice(beforeViewport);
  assert.equal(viewportFrames.length, 1, '视口变更应发一帧');
  const viewportInput = parseLk2Frame(viewportFrames[0].input);
  const viewportOutput = parseLko2Frame(viewportFrames[0].output);
  assert.equal(viewportInput.kind, 'delta');
  assert.ok(viewportInput.ops.some((entry) => entry.op === 0x01 && entry.viewport.width === 640 && entry.viewport.height === 480));
  assert.ok(viewportOutput.boxes.some((box) => box.id === tree.body._nodeId));
  assert.ok(!viewportOutput.boxes.some((box) => box.id === staticId), '固定尺寸 staticBox 不应出现在视口变化盒');
  applyBoxes(mirror.body, oracleLayoutFull(buildRequest(mirror.body, freshViewport, { ...measureOptions, styleOf: layoutStyleOf })));
  assertSameState(collectState(tree.body), collectState(mirror.body), 'viewport');

  // clean 帧 0 kernel 调用
  const beforeClean = frames.length;
  backend.compute(freshViewport);
  assert.equal(frames.length, beforeClean, '无变化帧不得调用内核');
  assert.ok(frames.length >= 6, '应覆盖首帧 Full + 多帧 Delta');
  assert.ok(frames.every((frame) => parseLko2Frame(frame.output).status === 0), '全程无协议错误');
  assert.equal(frames.filter((frame) => parseLk2Frame(frame.input).kind === 'full').length, 1, '仅首帧为 Full');
  assert.ok(frames.filter((frame) => parseLk2Frame(frame.input).kind === 'delta').length >= 5, '增量均走 Delta 帧');
  setActiveRules([]);
  setTextWidthHook(null);
  resetGlobals();
});

test('v2 observer 删除后再挂载同一节点分配新 NodeId，墓碑不复用', () => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const { frames, backend, tree } = makeHarness();
  const viewport = { width: 800, height: 600 };
  backend.compute(viewport);
  const oldId = tree.num._nodeId;
  tree.hud.removeChild(tree.num);
  backend.compute(viewport);
  assert.equal(frames.length, 2, '删除后应发一帧');
  assert.equal(parseLk2Frame(frames[1].input).kind, 'delta');
  assert.equal(parseLko2Frame(frames[1].output).status, 0);
  tree.hud.appendChild(tree.num);
  backend.compute(viewport);
  assert.equal(frames.length, 3, '重新挂载应发一帧');
  assert.equal(parseLko2Frame(frames[2].output).status, 0);
  assert.ok(tree.num._nodeId > oldId, '重新挂载必须分配新 NodeId');
  assertSameState(collectState(tree.body), oracleState(viewport, null), 'reattach');
  resetGlobals();
});

test('v2 observer 隐藏/显示子树与伪元素变化保持 oracle 逐 bit 一致', () => {
  resetGlobals();
  const css = compileCSS('.host { display: block; } .host::before { content: "A"; } .host.on::before { content: "B"; }');
  setActiveRules(css.rules);
  setActivePseudoRules(css.pseudoRules);
  TreeMutationObserver.reset();
  const { backend, tree } = makeHarness();
  const host = new UINode('div');
  host.classList.add('host');
  const hostText = textNode('host');
  host.appendChild(hostText);
  tree.hud.appendChild(host);
  const viewport = { width: 800, height: 600 };
  backend.compute(viewport);
  assertSameState(collectState(tree.body), oracleState(viewport, (t) => {
    const h = new UINode('div'); h.classList.add('host'); const x = textNode('host'); h.appendChild(x); t.hud.appendChild(h);
  }), 'pseudo initial');
  const idBefore = host._nodeId;
  tree.hud.style.display = 'none';
  backend.compute(viewport);
  assertSameState(collectState(tree.body), oracleState(viewport, (t) => {
    const h = new UINode('div'); h.classList.add('host'); const x = textNode('host'); h.appendChild(x); t.hud.appendChild(h); t.hud.style.display = 'none';
  }), 'hide');
  tree.hud.style.display = 'block';
  backend.compute(viewport);
  assertSameState(collectState(tree.body), oracleState(viewport, (t) => {
    const h = new UINode('div'); h.classList.add('host'); const x = textNode('host'); h.appendChild(x); t.hud.appendChild(h);
  }), 'show');
  assert.equal(host._nodeId, idBefore, '隐藏/显示不改 NodeId');
  host.classList.add('on');
  backend.compute(viewport);
  assertSameState(collectState(tree.body), oracleState(viewport, (t) => {
    const h = new UINode('div'); h.classList.add('host', 'on'); const x = textNode('host'); h.appendChild(x); t.hud.appendChild(h);
  }), 'pseudo content change');
  setActiveRules([]);
  setActivePseudoRules([]);
  resetGlobals();
});

test('v2 observer overflow 走同 tree_key Full 自愈', () => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const { frames, backend, tree } = makeHarness();
  const viewport = { width: 800, height: 600 };
  backend.compute(viewport);
  const beforeFrames = frames.length;
  for (let i = 0; i < 4200; i += 1) tree.numText.textContent = 'N' + i;
  backend.compute(viewport);
  const added = frames.slice(beforeFrames);
  assert.equal(added.length, 1, 'overflow 应走一帧同 tree_key Full 自愈');
  assert.equal(parseLk2Frame(added[0].input).kind, 'full');
  assert.equal(parseLko2Frame(added[0].output).status, 0);
  assertSameState(collectState(tree.body), oracleState(viewport, (t) => { t.numText.textContent = 'N4199'; }), 'overflow full');
  resetGlobals();
});

test('Stage J 定版：无门控恒 v2，observer 启用且经 kernel_step 出盒与 oracle 逐 bit 一致', () => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const { frames, backend, tree } = makeHarness();
  const viewport = { width: 800, height: 600 };
  backend.compute(viewport);
  assert.equal(frames.length, 1, '首帧经 kernel_step 传输');
  assert.equal(parseLk2Frame(frames[0].input).kind, 'full', '首帧应为 observer Full 帧');
  assert.equal(parseLko2Frame(frames[0].output).status, 0);
  assert.notEqual(tree.body._nodeId, undefined, 'observer 启用：分配稳定 NodeId');


  tree.num.textContent = '100';
  backend.compute(viewport);
  assert.equal(frames.length, 2, '增量应再发一帧');
  assert.equal(parseLk2Frame(frames[1].input).kind, 'delta', '增量应走 Delta 帧');
  assert.equal(parseLko2Frame(frames[1].output).status, 0);
  assert.equal(frames.length, 2, 'observer 首帧 Full + 增量 Delta 共两帧');
  assert.notEqual(tree.body._nodeId, undefined, 'observer 全程启用');
  assertSameState(collectState(tree.body), oracleState(viewport, (t) => { t.num.textContent = '100'; }), 'constant v2 observer transport');

  // ③ 直接 kernel.layout/layoutDelta 恒经 kernel_step v2 Full/Delta，且不做 JS 签名遍历。
  const directTree = buildTree();
  const directKernel = createWasmKernel(api);
  const directRequest = buildRequest(directTree.body, viewport, { ...measureOptions, styleOf: layoutStyleOf });
  const directFull = directKernel.layout({ ...directRequest, tree: 'stage_j_v2_direct' });
  assert.notEqual(directFull.delta, true, 'layout 应返回 Full 快照');
  applyBoxes(directTree.body, directFull);
  assertSameState(collectState(directTree.body), oracleState(viewport, null), 'direct v2 full');

  directTree.num.textContent = '100';
  const nextRequest = buildRequest(directTree.body, viewport, { ...measureOptions, styleOf: layoutStyleOf });
  const directDelta = directKernel.layoutDelta({
    tree: 'stage_j_v2_direct', viewport, reset: false, remove: [], upsert: nextRequest.nodes,
  });
  assert.equal(directDelta.delta, true, '后续 layoutDelta 应返回稀疏 Delta');
  applyBoxes(directTree.body, directDelta);
  assertSameState(collectState(directTree.body), oracleState(viewport, (t) => { t.num.textContent = '100'; }), 'direct v2 delta');
  resetGlobals();
});

test('Stage J 默认实例恒 v2 口径：无门控、默认实例经 kernel_step、observer 启用', () => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const frames = [];
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => {
      const input = new Uint8Array(api.memory.buffer, p, l).slice();
      const out = api.kernel_step(p, l);
      const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped);
  const tree = buildTree();
  const backend = createRustBackend({ kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver });
  backend.mount(tree.body);
  const viewport = { width: 800, height: 600 };
  backend.compute(viewport);
  assert.equal(frames.length, 1, '默认实例经 kernel_step 传输首帧');
  assert.notEqual(tree.body._nodeId, undefined, 'observer 启用：分配稳定 NodeId');
  const oracle = buildTree();
  applyBoxes(oracle.body, oracleLayoutFull(buildRequest(oracle.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
  assertSameState(collectState(tree.body), collectState(oracle.body), 'default v2 observer geometry');
  resetGlobals();
});

test('Stage J R5：observer 单次 protocol_error 同帧自愈；连续失败达上限落 observer.failed 并走 v2 Full，恢复后继续出盒', () => {
  resetGlobals();
  globalThis.__typoraLayoutTrace = [];
  let corrupt = 0;
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => {
      const out = api.kernel_step(p, l);
      if (corrupt > 0) {
        const view = new Uint8Array(api.memory.buffer, api.result_ptr(), out);
        view[6] = 2;
        if (corrupt === 1) corrupt = 0;
      }
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped);
  const tree = buildTree();
  const mirror = buildTree();
  const backend = createRustBackend({ kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver });
  backend.mount(tree.body);
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const viewport = { width: 800, height: 600 };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    backend.compute(viewport);
    assert.equal(globalThis.__typoraLayoutTrace.length, 1, '初始 Full 写一条 trace');

    corrupt = 1;
    tree.num.textContent = '100';
    mirror.num.textContent = '100';
    backend.compute(viewport);
    applyBoxes(mirror.body, oracleLayoutFull(buildRequest(mirror.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    assertSameState(collectState(tree.body), collectState(mirror.body), 'retry once');
    assert.equal(globalThis.__typoraLayoutTrace.filter((entry) => entry.recoveryAttempt).length, 0, '单次同帧自愈不进入 observer 恢复');
    assert.equal(warnings.length, 0, '单次自愈不产生恢复告警');

    corrupt = 2;
    tree.labelText.textContent = 'SCORE2';
    tree.label._children[0].textContent = 'SCORE2';
    tree.label.textContent = 'SCORE2';
    let caught = null;
    try { backend.compute(viewport); } catch (error) { caught = error; }
    assert.ok(caught, '持续 protocol_error 必须向调用方抛结构化错误');
    assert.equal(caught.kind, 'state_invariant');
    assert.equal(caught.code, 'V2_STATE_INVARIANT');
    assert.equal(caught.needsFullRebuild, true);
    assert.equal(warnings.length, 1, 'observer 恢复告警限一次');
    assert.ok(warnings[0].includes('observer decode/state invariant'), '告警应说明结构化恢复');
    const recoveryTraces = globalThis.__typoraLayoutTrace.filter((entry) => entry.recoveryAttempt);
    assert.deepEqual(recoveryTraces.map((entry) => entry.recoveryAttempt), [1, 2], 'observer 最多 2 次 Full 重建后 failed');

    // 清除 corruption：observer 已 failed，后续直接走 v2 Full 传输。
    corrupt = 0;
    tree.num.textContent = '55';
    const traceBefore = globalThis.__typoraLayoutTrace.length;
    backend.compute(viewport);
    const fresh = buildTree();
    fresh.num.textContent = '55';
    fresh.label.textContent = 'SCORE2';
    applyBoxes(fresh.body, oracleLayoutFull(buildRequest(fresh.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    assertSameState(collectState(tree.body), collectState(fresh.body), 'v2 Full after observer failed');
    const firstAfter = globalThis.__typoraLayoutTrace.slice(traceBefore);
    assert.equal(firstAfter.length, 1, '恢复后首帧写一条 trace');
    assert.equal(firstAfter[0].reset, true, '恢复后首帧经 v2 Full 传输');
    assert.equal(firstAfter[0].delta, false, '恢复后不再发 Delta 帧');
    assert.equal(warnings.length, 1, '恢复后不重复告警');

    tree.num.textContent = '66';
    fresh.num.textContent = '66';
    applyBoxes(fresh.body, oracleLayoutFull(buildRequest(fresh.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    const traceBefore2 = globalThis.__typoraLayoutTrace.length;
    backend.compute(viewport);
    const secondAfter = globalThis.__typoraLayoutTrace.slice(traceBefore2);
    assert.equal(secondAfter.length, 1, 'observer failed 后继续经 v2 Full 传输');
    assert.equal(secondAfter[0].reset, true);
    assert.equal(secondAfter[0].delta, false, '后续恒走 Full，不再发 Delta 帧');
    assertSameState(collectState(tree.body), collectState(fresh.body), 'second v2 Full after observer failed');
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = originalWarn;
    delete globalThis.__typoraLayoutTrace;
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
    TreeMutationObserver.reset();
  }
});

test('metricsRev 失效闭环：observer 同 tree_key/NodeId Full 重测且几何与 oracle 一致', () => {
  resetGlobals();
  globalThis.__typoraLayoutTrace = [];
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  let rev = 0;
  const listeners = new Set();
  const metricsMeasure = {
    getMetricsRev() { return rev; },
    onMetricsRevChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    invalidateFontMetrics(reason) {
      rev += 1;
      const meta = { metricsRev: rev, fontMetricsRev: rev, reason };
      for (const cb of [...listeners]) cb(rev, meta);
      return meta;
    },
  };
  const measureRev = (style, text) => {
    const base = measure(style, text);
    const extra = rev * 10;
    return { ...base, width: base.width + extra, trimWidth: base.trimWidth + extra };
  };
  const frames = [];
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => {
      const input = new Uint8Array(api.memory.buffer, p, l).slice();
      const out = api.kernel_step(p, l);
      const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped, { getMetricsRev: () => rev });
  const controller = createV2MetricsRevisionController({ measure: metricsMeasure, treeObserver: TreeMutationObserver });
  const backend = createRustBackend({
    kernel,
    measure: measureRev,
    advances,
    styleOf: layoutStyleOf,
    treeObserver: TreeMutationObserver,
    consumeFullRemeasure: () => controller.consumeFullRemeasure(),
  });
  const tree = buildTree();
  backend.mount(tree.body);
  setTextWidthHook((node, text) => measureRev(layoutStyleOf(node), text));
  const viewport = { width: 800, height: 600 };
  try {
    backend.compute(viewport);
    assert.equal(frames.length, 1);
    assert.equal(parseLk2Frame(frames[0].input).kind, 'full');
    const idsBefore = { body: tree.body._nodeId, hud: tree.hud._nodeId, label: tree.label._nodeId, num: tree.num._nodeId, staticBox: tree.staticBox._nodeId };
    assert.ok(Object.values(idsBefore).every((id) => Number.isInteger(id) && id > 0));
    const traceBefore = globalThis.__typoraLayoutTrace.length;
    assert.equal(controller.pendingFullRemeasure, false);

    const meta = metricsMeasure.invalidateFontMetrics('fonts-ready');
    assert.equal(meta.metricsRev, 1);
    assert.equal(controller.pendingFullRemeasure, true);
    assert.equal(TreeMutationObserver.getMetricsRev(), 1, 'observer metricsRev 同步真实 revision');
    backend.compute(viewport);
    assert.equal(controller.pendingFullRemeasure, false, 'consumeFullRemeasure 一次性消费');
    assert.equal(frames.length, 2, '失效后下一帧发一帧 Full 重测');
    const inputFrame = parseLk2Frame(frames[1].input);
    const outputFrame = parseLko2Frame(frames[1].output);
    assert.equal(inputFrame.kind, 'full', '同 tree_key 发 FrameKind::Full');
    assert.equal(inputFrame.treeKey, parseLk2Frame(frames[0].input).treeKey, '不得更换 tree_key');
    assert.equal(outputFrame.status, 0);
    assert.equal(outputFrame.full, true, '输出 full_snapshot');
    const idsAfter = { body: tree.body._nodeId, hud: tree.hud._nodeId, label: tree.label._nodeId, num: tree.num._nodeId, staticBox: tree.staticBox._nodeId };
    assert.deepEqual(idsAfter, idsBefore, '已有节点 NodeId 必须保持不变');
    assert.equal(globalThis.__typoraLayoutTrace.length, traceBefore + 1);
    const traceEntry = globalThis.__typoraLayoutTrace[globalThis.__typoraLayoutTrace.length - 1];
    assert.equal(traceEntry.fullRemeasure, true);
    assert.equal(traceEntry.reset, true);
    assert.equal(traceEntry.delta, false);
    assert.ok(traceEntry.upserts >= 5);

    const oracle = buildTree();
    applyBoxes(oracle.body, oracleLayoutFull(buildRequest(oracle.body, viewport, { measure: measureRev, advances, styleOf: layoutStyleOf })));
    assertSameState(collectState(tree.body), collectState(oracle.body), 'rev1 full remeasure');

    // 重测后恢复普通 delta；不再重复全量
    tree.numText.textContent = '77';
    backend.compute(viewport);
    assert.equal(frames.length, 3);
    assert.equal(parseLk2Frame(frames[2].input).kind, 'delta');
    assert.equal(parseLko2Frame(frames[2].output).status, 0);
    const oracle2 = buildTree();
    oracle2.numText.textContent = '77';
    applyBoxes(oracle2.body, oracleLayoutFull(buildRequest(oracle2.body, viewport, { measure: measureRev, advances, styleOf: layoutStyleOf })));
    assertSameState(collectState(tree.body), collectState(oracle2.body), 'delta after remeasure');
  } finally {
    controller.dispose();
    TreeMutationObserver.bumpMetricsRev(0);
    resetGlobals();
    delete globalThis.__typoraLayoutTrace;
    setActiveRules([]);
    setActivePseudoRules([]);
    TreeMutationObserver.reset();
  }
});

// 回归：手牌整批重渲染（旧卡片 button 整棵 RemoveSubtree + 新卡片 InsertNode）时，
// 曾因 deleteSubtreeState 边遍历边删导致孙子 img 残留 live 树：
//   decodedToResponse -> missing box state for live node id <imgId> (691 现场)
//   下一帧 needsV2Resync Full 重建 -> prepareNodePayload missing parent node id for k<art> (k742 现场)
// 修复后同一帧应一次 delta 成功，resync=0、无告警，后续增量继续可用。
test('v2 observer 整批重渲染手牌：孙子节点随祖先子树清除，不复发 691 缺失盒 / k742 缺失父 链', () => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const makeCard = (index) => {
    const btn = new UINode('button');
    btn.style.display = 'block';
    btn.style.width = '60px';
    btn.style.height = '80px';
    const cost = new UINode('span');
    cost.style.display = 'block';
    cost.appendChild(textNode(String(index)));
    const art = new UINode('span');
    art.style.display = 'block';
    const img = new UINode('img');
    img.style.display = 'block';
    img.style.width = '40px';
    img.style.height = '40px';
    img.intrinsicSize = { width: 40, height: 40 };
    art.appendChild(img);
    const name = new UINode('span');
    name.style.display = 'block';
    name.appendChild(textNode('C' + index));
    btn.appendChild(cost);
    btn.appendChild(art);
    btn.appendChild(name);
    return { btn, art, img };
  };
  const buildHandTree = (indices) => {
    const body = new UINode('body');
    body.style.width = '800px';
    body.style.fontSize = '14px';
    body.style.lineHeight = '20px';
    const hand = new UINode('div');
    hand.style.display = 'block';
    const cards = indices.map((index) => makeCard(index));
    for (const card of cards) hand.appendChild(card.btn);
    body.appendChild(hand);
    return { body, hand, cards };
  };
  const viewport = { width: 800, height: 600 };
  const { body, hand, cards } = buildHandTree([0, 1, 2, 3, 4]);
  const frames = [];
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => {
      const input = new Uint8Array(api.memory.buffer, p, l).slice();
      const out = api.kernel_step(p, l);
      const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    },
  };
  const backend = createRustBackend({ kernel: createWasmKernel(wrapped), measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver });
  backend.mount(body);
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    backend.compute(viewport);
    assert.equal(frames.length, 1, '初始 Full 发一帧');
    assert.equal(parseLk2Frame(frames[0].input).kind, 'full');
    const oldImgIds = cards.map((card) => card.img._nodeId);
    assert.ok(oldImgIds.every((id) => Number.isInteger(id) && id > 0), 'Full 后子节点应带 NodeId');
    assert.ok(cards.every((card) => Number.isInteger(card.art._nodeId) && card.art._nodeId > 0));
    assert.equal(warnings.length, 0);

    // 同一帧内移除全部旧卡片（button 子树含 span.art > img 孙子）并插入新卡片。
    for (const card of cards) hand.removeChild(card.btn);
    const nextCards = [10, 11, 12].map((index) => makeCard(index));
    for (const card of nextCards) hand.appendChild(card.btn);
    backend.compute(viewport);
    assert.equal(frames.length, 2, '整批重渲染应只发一帧 observer delta');
    assert.equal(parseLk2Frame(frames[1].input).kind, 'delta');
    assert.equal(parseLko2Frame(frames[1].output).status, 0);
    assert.deepEqual(warnings, [], '不得出现 missing box state / missing parent node id 告警');
    const oracle = buildHandTree([10, 11, 12]);
    applyBoxes(oracle.body, oracleLayoutFull(buildRequest(oracle.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    assertSameState(collectState(body), collectState(oracle.body), 'hand rerender');

    // 复用同一树继续做增量：若上一帧残留 orphan，这里会再次触发 missing parent k742。
    nextCards[0].btn.appendChild(textNode('X'));
    const oracleAfter = buildHandTree([10, 11, 12]);
    oracleAfter.cards[0].btn.appendChild(textNode('X'));
    applyBoxes(oracleAfter.body, oracleLayoutFull(buildRequest(oracleAfter.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    backend.compute(viewport);
    assert.equal(frames.length, 3, '后续增量应只发一帧 delta');
    assert.equal(parseLk2Frame(frames[2].input).kind, 'delta');
    assert.equal(parseLko2Frame(frames[2].output).status, 0);
    assert.deepEqual(warnings, [], '后续增量不得重复告警');
    assertSameState(collectState(body), collectState(oracleAfter.body), 'delta after rerender');
  } finally {
    console.warn = originalWarn;
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
    TreeMutationObserver.reset();
  }
});

// P0-2：--p 只参与 ::after 的 transform: scaleX(...)（纯绘制），每帧写入不得驱动
// observer 内核失效、TextBatch 或 kernel_step；布局变量仍须正常触发增量。
test('v2 observer 纯绘制 CSS 变量不触发失效：clean 帧 0 TextBatch/0 kernel_step/0 trace', () => {
  resetGlobals();
  globalThis.__typoraLayoutTrace = [];
  const css = compileCSS([
    '.bar i::after { content: ""; transform: scaleX(var(--p, 0)); }',
    '.box { width: var(--w, 20px); }',
    '.t { transform: var(--t); }'
  ].join(' '));
  setActiveRules(css.rules);
  setActivePseudoRules(css.pseudoRules);
  setActiveVariables({});
  TreeMutationObserver.reset();
  const body = new UINode('body');
  body.style.width = '800px';
  body.style.fontSize = '14px';
  body.style.lineHeight = '20px';
  const barWrap = new UINode('div');
  barWrap.classList.add('bar');
  barWrap.style.display = 'block';
  const bar = new UINode('i');
  bar.style.display = 'block';
  bar.style.width = '160px';
  bar.style.height = '10px';
  barWrap.appendChild(bar);
  body.appendChild(barWrap);
  const box = new UINode('div');
  box.classList.add('box');
  box.style.display = 'block';
  box.appendChild(textNode('x'));
  body.appendChild(box);
  const t = new UINode('div');
  t.classList.add('t');
  t.style.display = 'block';
  t.style.width = '100px';
  t.style.height = '30px';
  body.appendChild(t);
  const viewport = { width: 800, height: 600 };
  const counts = { batches: 0, requests: 0 };
  const textBatchStub = {
    createBatch() {
      counts.batches += 1;
      const applies = [];
      let requests = 0;
      return {
        request(style, text, node, opts) {
          requests += 1;
          counts.requests += 1;
          return { result: { metrics: measure(style, text, node, opts), advances: advances(style, text, node, opts) } };
        },
        addApply(fn) { applies.push(fn); },
        finalize() {
          for (const fn of applies) fn();
          return { source: 'text-batch', requests, uniqueRequests: requests, preloadHits: 0, beginCalls: 0, beginHits: 0, misses: 0, prefetchCalls: 0, finalizeCalls: 0 };
        },
      };
    },
  };
  const frames = [];
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => {
      const input = new Uint8Array(api.memory.buffer, p, l).slice();
      const out = api.kernel_step(p, l);
      const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped);
  const backend = createRustBackend({ kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver, textBatch: textBatchStub });
  backend.mount(body);
  try {
    backend.compute(viewport);
    assert.equal(frames.length, 1, '初始 Full 发一帧');
    assert.equal(parseLk2Frame(frames[0].input).kind, 'full');
    assert.equal(parseLko2Frame(frames[0].output).status, 0);
    const before = {
      frames: frames.length,
      batches: counts.batches,
      requests: counts.requests,
      trace: globalThis.__typoraLayoutTrace.length,
    };

    // 连续两帧写纯绘制 --p：不得留下 observer 记录，也不得创建 batch / kernel / trace。
    bar.style.setProperty('--p', '0.35');
    assert.equal(pendingInvalidationCount(), 0, '纯绘制 --p 写入不得产生 observer 记录');
    backend.compute(viewport);
    bar.style.setProperty('--p', '0.9');
    assert.equal(pendingInvalidationCount(), 0, '重复写 --p 仍不得产生 observer 记录');
    backend.compute(viewport);
    assert.equal(counts.batches, before.batches, 'clean 帧 0 TextBatch batch');
    assert.equal(counts.requests, before.requests, 'clean 帧 0 TextBatch request');
    assert.equal(frames.length, before.frames, 'clean 帧 0 kernel_step');
    assert.equal(globalThis.__typoraLayoutTrace.length, before.trace, 'clean 帧不得写 layout trace');

    // 布局相关变量 --w 仍必须记录并更新几何。
    box.style.setProperty('--w', '180px');
    assert.ok(pendingInvalidationCount() > 0, '布局变量 --w 写入必须产生 observer 记录');
    backend.compute(viewport);
    assert.equal(frames.length, before.frames + 1, '--w 应走一帧 delta');
    assert.equal(parseLk2Frame(frames[frames.length - 1].input).kind, 'delta');
    assert.equal(parseLko2Frame(frames[frames.length - 1].output).status, 0);
    assert.equal(Math.round(box.layout.w), 180, '--w 必须驱动宽度更新');
    const oracle = new UINode('body');
    oracle.style.width = '800px';
    oracle.style.fontSize = '14px';
    oracle.style.lineHeight = '20px';
    const oracleBarWrap = new UINode('div');
    oracleBarWrap.classList.add('bar');
    oracleBarWrap.style.display = 'block';
    const oracleBar = new UINode('i');
    oracleBar.style.display = 'block';
    oracleBar.style.width = '160px';
    oracleBar.style.height = '10px';
    oracleBar.style.setProperty('--p', '0.9');
    oracleBarWrap.appendChild(oracleBar);
    oracle.appendChild(oracleBarWrap);
    const oracleBox = new UINode('div');
    oracleBox.classList.add('box');
    oracleBox.style.display = 'block';
    oracleBox.appendChild(textNode('x'));
    oracleBox.style.setProperty('--w', '180px');
    oracle.appendChild(oracleBox);
    const oracleT = new UINode('div');
    oracleT.classList.add('t');
    oracleT.style.display = 'block';
    oracleT.style.width = '100px';
    oracleT.style.height = '30px';
    oracle.appendChild(oracleT);
    applyBoxes(oracle, oracleLayoutFull(buildRequest(oracle, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    assertSameState(collectState(body), collectState(oracle), 'var layout delta');

    // transform 值本身是裸 var() 时可能切换 none/函数列表（包含块），仍按布局相关记录。
    t.style.setProperty('--t', 'none');
    assert.ok(pendingInvalidationCount() > 0, '裸 transform var 可能翻转 transformContainingBlock，必须记录');
    resetGlobals();
  } finally {
    resetGlobals();
    delete globalThis.__typoraLayoutTrace;
    setActiveRules([]);
    setActivePseudoRules([]);
    setActiveVariables({});
    TreeMutationObserver.reset();
  }
});
test('applyBoxes 稀疏 Delta：稳定 key→节点增量回写，不 reset 未变节点', () => {
  const body = new UINode('body');
  const left = new UINode('div');
  const right = new UINode('div');
  const removed = new UINode('span');
  body.appendChild(left);
  body.appendChild(right);
  body.appendChild(removed);
  const box = (w) => ({ x: 1, y: 2, w, h: 3 });
  body.layout = box(100); body.contentLayout = box(90); body.lines = [{ start: 0, end: 1, x: 4, width: 5, baseline: 6 }];
  left.layout = box(10); left.contentLayout = box(9); left.lines = [{ start: 0, end: 1, x: 1, width: 2, baseline: 3 }];
  right.layout = box(20); right.contentLayout = box(19); right.lines = [];
  removed.layout = box(30); removed.contentLayout = box(29); removed.lines = [{ start: 0, end: 1, x: 7, width: 8, baseline: 9 }];
  const nodeByKey = new Map([['k-body', body], ['k-left', left], ['k-right', right], ['k-removed', removed]]);
  const response = {
    delta: true,
    nodes: [{ path: 'body/div[1]', key: 'k-left', rect: [5, 6, 7, 8], content: [1, 2, 3, 4], lines: [{ start: 0, end: 2, x: 2, width: 4, baseline: 5 }] }],
    removed: ['k-removed'],
  };
  const applied = applyBoxes(body, response, { nodeByKey });
  assert.equal(applied, 1);
  assert.deepEqual(left.layout, { x: 5, y: 6, w: 7, h: 8 });
  assert.deepEqual(left.contentLayout, { x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(left.lines, [{ start: 0, end: 2, x: 2, width: 4, baseline: 5 }]);
  assert.deepEqual(right.layout, box(20), '未变 right 不得被全树 reset');
  assert.deepEqual(body.layout, box(100), '未变 body 不得被全树 reset');
  assert.deepEqual(removed.layout, { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(removed.contentLayout, { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(removed.lines, []);
  // 空 sparse delta（如 paint-only 帧）不得清空既有盒。
  assert.equal(applyBoxes(body, { delta: true, nodes: [], removed: [] }, { nodeByKey }), 0);
  assert.deepEqual(left.layout, { x: 5, y: 6, w: 7, h: 8 });
  assert.deepEqual(right.layout, box(20));
});

test('applyBoxes 稀疏 Delta 无稳定映射时按路径局部解析并归零 removed 子树', () => {
  const body = new UINode('body');
  const first = new UINode('div');
  const second = new UINode('div');
  const child = new UINode('span');
  second.appendChild(child);
  body.appendChild(first);
  body.appendChild(second);
  first.layout = { x: 1, y: 2, w: 3, h: 4 };
  second.layout = { x: 5, y: 6, w: 7, h: 8 };
  second.contentLayout = { x: 1, y: 1, w: 5, h: 6 };
  child.layout = { x: 9, y: 9, w: 9, h: 9 };
  const applied = applyBoxes(body, {
    delta: true,
    nodes: [{ path: 'body/div[2]', key: 'body/div[2]', rect: [10, 20, 30, 40], content: [2, 3, 4, 5], lines: [] }],
    removed: [],
  });
  assert.equal(applied, 1);
  assert.deepEqual(second.layout, { x: 10, y: 20, w: 30, h: 40 });
  assert.deepEqual(second.contentLayout, { x: 2, y: 3, w: 4, h: 5 });
  assert.deepEqual(first.layout, { x: 1, y: 2, w: 3, h: 4 }, '未变 first 不得被 reset');
  applyBoxes(body, { delta: true, nodes: [], removed: ['body/div[2]'] });
  assert.deepEqual(second.layout, { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(second.contentLayout, { x: 0, y: 0, w: 0, h: 0 });
  assert.deepEqual(child.layout, { x: 0, y: 0, w: 0, h: 0 }, 'removed 子树后代一并归零');
  assert.deepEqual(first.layout, { x: 1, y: 2, w: 3, h: 4 });
});

// R4 可观测：observer trace 计时从 runObserverPass 入口起算，阶段字段之和覆盖 build；
// kernel 8 项 stats 与 fallbackCount 不再被丢弃。
test('R4 observer trace 阶段计时与 kernel 8 项 stats 全量贯出', () => {
  resetGlobals();
  globalThis.__typoraLayoutTrace = [];
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const { backend, tree } = makeHarness();
  const viewport = { width: 800, height: 600 };
  try {
    backend.compute(viewport);
    const fullTrace = globalThis.__typoraLayoutTrace[globalThis.__typoraLayoutTrace.length - 1];
    for (const key of [
      'prepMs', 'textBatchMs', 'buildMs', 'kernelMs', 'applyMs', 'containerMs',
      'opsPrepMs', 'encodeMs', 'wasmMs', 'decodeMs', 'materializeMs',
      'recordsProcessed', 'inputBytes', 'outputBytes', 'changedBoxes', 'changedLines',
      'cacheHits', 'cacheMisses', 'invalidatedNodes', 'reflowNodes', 'kernelRemoved', 'fallbackCount',
      'opsPrepStateMs', 'opsPrepSplitMs', 'opsPrepNewLoopMs', 'opsPrepExistingLoopMs', 'opsPrepCommitMs', 'opsPrepUnaccountedMs',
      'opsPrepDeep', 'newNodesCount', 'oldEntriesCount', 'prepareNodePayloadCalls',
      'styleSigCalls', 'styleSigPairsTotal', 'extraKeyChecks', 'textBuilds', 'textRefChecks', 'textDeepChecks',
      'internCalls', 'opsTotal', 'opsPushCalls', 'opsInsertNode', 'metaOverlayWrites', 'prepCommitCalls',
      'opsPrepStyleSigMs', 'opsPrepNewTextBuildMs', 'opsPrepInternTotalMs', 'opsPrepInternEncodeMs', 'opsPrepInternKeyMapMs',
      'opsPrepOpsPushMs', 'opsPrepMetaBuildMs', 'opsPrepMetaWriteMs',
    ]) {
      assert.equal(typeof fullTrace[key], 'number', 'trace 缺字段 ' + key);
    }
    assert.ok(fullTrace.buildMs + 0.02 >= fullTrace.prepMs + fullTrace.textBatchMs, 'buildMs 应覆盖 prep+textBatch');
    assert.ok(fullTrace.inputBytes > 0 && fullTrace.outputBytes > 0, 'wire 字节计数必须贯出');
    assert.ok(fullTrace.changedBoxes > 0, 'Full 变化盒数必须贯出');
    assert.ok(fullTrace.cacheHits + fullTrace.cacheMisses > 0, 'cache stats 必须贯出');
    assert.equal(fullTrace.fallbackCount, 0);
    assert.equal(fullTrace.opsPrepDeep, 0, 'Full 默认关深剖析');
    assert.equal(fullTrace.opsTotal, 0, 'Full 帧无 Delta ops');
    assert.ok(fullTrace.prepareNodePayloadCalls >= 4, 'Full 新节点准备计数应透出');
    assert.ok(typeof fullTrace.internCalls === 'number' && fullTrace.internCalls >= 0, 'Full intern 计数应透出');
    assert.equal(fullTrace.opsPrepNewTextBuildMs, 0, '深剖析关时深计时为 0');

    tree.numText.textContent = '100';
    backend.compute(viewport);
    const deltaTrace = globalThis.__typoraLayoutTrace[globalThis.__typoraLayoutTrace.length - 1];
    assert.ok(deltaTrace.recordsProcessed > 0, 'delta 应记录 recordsProcessed');
    assert.ok(deltaTrace.changedBoxes >= 1, 'delta changedBoxes 应 >=1');
    assert.ok(deltaTrace.prepMs >= 0 && deltaTrace.opsPrepMs >= 0);
    assert.ok(deltaTrace.buildMs + 0.02 >= deltaTrace.prepMs + deltaTrace.textBatchMs);
    assert.equal(deltaTrace.fallbackCount, 0);
    assert.equal(deltaTrace.opsPrepDeep, 0, '深剖析默认关 trace opsPrepDeep=0');
    for (const key of ['opsPrepStateMs', 'opsPrepSplitMs', 'opsPrepNewLoopMs', 'opsPrepExistingLoopMs', 'opsPrepCommitMs',
      'opsPrepUnaccountedMs', 'newNodesCount', 'oldEntriesCount', 'prepareNodePayloadCalls',
      'styleSigCalls', 'extraKeyChecks', 'textBuilds', 'textRefChecks', 'textDeepChecks', 'internCalls',
      'opsTotal', 'opsPushCalls', 'opsSetText', 'opsInsertNode', 'metaOverlayWrites', 'prepCommitCalls']) {
      assert.equal(typeof deltaTrace[key], 'number', 'delta trace 缺字段 ' + key);
    }
    const deltaCoarse = deltaTrace.opsPrepStateMs + deltaTrace.opsPrepSplitMs + deltaTrace.opsPrepNewLoopMs + deltaTrace.opsPrepExistingLoopMs;
    assert.ok(deltaCoarse <= deltaTrace.opsPrepMs + 0.05, 'delta 四段粗计时不应超过 opsPrepMs');
    assert.ok(deltaTrace.opsPrepUnaccountedMs >= 0, 'opsPrepUnaccountedMs 不应为负');
    assert.ok(deltaTrace.opsPrepCommitMs >= 0, 'opsPrepCommitMs 应透出');
    assert.ok(deltaTrace.opsTotal > 0 && deltaTrace.opsPushCalls === deltaTrace.opsTotal, 'opcode 计数应透出');
    assert.ok(deltaTrace.prepCommitCalls >= 1, 'prep.commit 次数应透出');
    assert.ok(deltaTrace.extraKeyChecks > 0, 'existing extraKey 检查计数应透出');
    assert.ok(typeof deltaTrace.internCalls === 'number' && deltaTrace.internCalls >= 0, '变化文本 intern 计数应透出');
    for (const key of ['opsPrepStyleSigMs', 'opsPrepNewTextBuildMs', 'opsPrepInternTotalMs', 'opsPrepOpsPushMs', 'opsPrepMetaWriteMs']) {
      assert.equal(deltaTrace[key], 0, '深剖析关时 ' + key + ' 应为 0');
    }

    globalThis.__typoraOpsPrepDeep = true;
    tree.numText.textContent = '200';
    backend.compute(viewport);
    const deepTrace = globalThis.__typoraLayoutTrace[globalThis.__typoraLayoutTrace.length - 1];
    assert.equal(deepTrace.opsPrepDeep, 1, '深剖析开关应透出 opsPrepDeep=1');
    assert.ok(deepTrace.opsPrepExistingLoopMs > 0, 'deep trace 应记录 existing 循环耗时');
    assert.ok(deepTrace.opsPrepInternTotalMs >= 0, 'deep trace 应透出 intern 总耗时字段');
    assert.ok(deepTrace.opsPrepInternEncodeMs >= 0, 'deep trace 应透出 intern encode 耗时字段');
    assert.ok(deepTrace.opsPrepTextBuildMs >= 0 && deepTrace.opsPrepMetaBuildMs >= 0 && deepTrace.opsPrepMetaWriteMs >= 0);
    assert.ok(deepTrace.opsPrepOpsPushMs >= 0 && deepTrace.opsPrepCommitMs >= 0);
    delete globalThis.__typoraOpsPrepDeep;
  } finally {
    delete globalThis.__typoraLayoutTrace;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
    TreeMutationObserver.reset();
  }
});

// R5 故障演练：注入 691 类 delta missing box state（结构化 decode_invariant）后，
// backend 清 observer 状态、从 DOM 重建 Full 自愈，warn 限一次，trace 记 recoveryAttempt/fallbackCount，
// 恢复后 live 残留经 snapshot reconcile 清理，后续 delta 正常。
test('R5 故障演练：delta 缺失 box state 一步自愈并清 live 残留，warn 限一次', () => {
  resetGlobals();
  globalThis.__typoraLayoutTrace = [];
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  let corruptNextDelta = false;
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => {
      const out = api.kernel_step(p, l);
      if (corruptNextDelta) {
        const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out);
        const parsed = parseLko2Frame(output);
        if (!parsed.full && parsed.status === 0) {
          corruptNextDelta = false;
          parsed.boxes = [];
          const next = encodeLko2Frame(parsed);
          new Uint8Array(api.memory.buffer, api.result_ptr(), next.length).set(next);
          return next.length;
        }
      }
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped);
  const backend = createRustBackend({ kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver });
  const tree = buildTree();
  backend.mount(tree.body);
  const viewport = { width: 800, height: 600 };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    backend.compute(viewport);
    assert.equal(globalThis.__typoraLayoutTrace.filter((tr) => tr.recoveryAttempt).length, 0, '初始 Full 无恢复 trace');
    const extra = new UINode('div');
    extra.style.display = 'block';
    extra.style.height = '10px';
    extra.appendChild(textNode('Z'));
    tree.hud.appendChild(extra);
    corruptNextDelta = true;
    backend.compute(viewport);

    assert.equal(warnings.length, 1, 'warn 限一次');
    assert.ok(warnings[0].includes('missing box state for live node id'), '告警应说明 decode invariant');
    const recoveryTraces = globalThis.__typoraLayoutTrace.filter((tr) => tr.recoveryAttempt === 1);
    assert.equal(recoveryTraces.length, 1, 'trace 应记录 recoveryAttempt=1');
    assert.equal(recoveryTraces[0].fallbackCount, 1);

    const oracle = buildTree();
    const oracleExtra = new UINode('div');
    oracleExtra.style.display = 'block';
    oracleExtra.style.height = '10px';
    oracleExtra.appendChild(textNode('Z'));
    oracle.hud.appendChild(oracleExtra);
    applyBoxes(oracle.body, oracleLayoutFull(buildRequest(oracle.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    assertSameState(collectState(tree.body), collectState(oracle.body), 'recovery full state');

    // 恢复后普通增量继续工作，且不重复告警/计数。
    tree.numText.textContent = '99';
    backend.compute(viewport);
    assert.equal(warnings.length, 1, '后续 delta 不得重复告警');
    assert.equal(globalThis.__typoraLayoutTrace.filter((tr) => tr.recoveryAttempt).length, 1, '后续 delta 不再触发恢复');
    const oracle2 = buildTree();
    const oracleExtra2 = new UINode('div');
    oracleExtra2.style.display = 'block';
    oracleExtra2.style.height = '10px';
    oracleExtra2.appendChild(textNode('Z'));
    oracle2.hud.appendChild(oracleExtra2);
    oracle2.numText.textContent = '99';
    applyBoxes(oracle2.body, oracleLayoutFull(buildRequest(oracle2.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    assertSameState(collectState(tree.body), collectState(oracle2.body), 'delta after recovery');
  } finally {
    console.warn = originalWarn;
    delete globalThis.__typoraLayoutTrace;
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
    TreeMutationObserver.reset();
  }
});

test('R5 恢复重试上限：前 2 帧损坏走满 2 次 retry 后仍自愈，warn 一次', () => {
  resetGlobals();
  globalThis.__typoraLayoutTrace = [];
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  let corruptFrames = 0;
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => {
      const out = api.kernel_step(p, l);
      if (corruptFrames > 0) {
        const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out);
        const parsed = parseLko2Frame(output);
        if (parsed.status === 0) {
          corruptFrames -= 1;
          parsed.boxes = [];
          const next = encodeLko2Frame(parsed);
          new Uint8Array(api.memory.buffer, api.result_ptr(), next.length).set(next);
          return next.length;
        }
      }
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped);
  const backend = createRustBackend({ kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver });
  const tree = buildTree();
  backend.mount(tree.body);
  const viewport = { width: 800, height: 600 };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')); };
  try {
    backend.compute(viewport);
    assert.equal(globalThis.__typoraLayoutTrace.filter((tr) => tr.recoveryAttempt).length, 0);
    const extra = new UINode('div');
    extra.style.display = 'block';
    extra.style.height = '12px';
    extra.appendChild(textNode('Y'));
    tree.hud.appendChild(extra);
    corruptFrames = 2; // delta + retry1 Full 损坏，retry2 Full 放行
    backend.compute(viewport);
    const recoveryTraces = globalThis.__typoraLayoutTrace.filter((tr) => tr.recoveryAttempt);
    assert.deepEqual(recoveryTraces.map((tr) => tr.recoveryAttempt), [1, 2], '前 2 帧损坏走满 2 次 Full 重建');
    assert.equal(recoveryTraces[0].fallbackCount, 1, '同一轮恢复只计一次 fallbackCount');
    assert.equal(warnings.length, 1, 'warn 仍限一次');
    const oracle = buildTree();
    const oracleExtra = new UINode('div');
    oracleExtra.style.display = 'block';
    oracleExtra.style.height = '12px';
    oracleExtra.appendChild(textNode('Y'));
    oracle.hud.appendChild(oracleExtra);
    applyBoxes(oracle.body, oracleLayoutFull(buildRequest(oracle.body, viewport, { ...measureOptions, styleOf: layoutStyleOf })));
    assertSameState(collectState(tree.body), collectState(oracle.body), 'second retry recovered');
  } finally {
    console.warn = originalWarn;
    delete globalThis.__typoraLayoutTrace;
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
    TreeMutationObserver.reset();
  }
});

test('P99-Render A：shallow 祖先签名命中短路，开关 on/off 帧逐字节一致且跳过空走', async () => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  const buildDeepTree = () => {
    const body = new UINode('body');
    body.style.width = '800px';
    body.style.fontSize = '14px';
    body.style.lineHeight = '20px';
    const chain = [];
    let parent = body;
    for (let depth = 0; depth < 4; depth += 1) {
      const wrap = new UINode('div');
      wrap.style.display = 'block';
      wrap.style.padding = '2px';
      parent.appendChild(wrap);
      chain.push(wrap);
      parent = wrap;
    }
    const target = new UINode('div');
    target.style.display = 'block';
    target.style.fontSize = '14px';
    target.style.lineHeight = '20px';
    target.appendChild(textNode('BASE'));
    parent.appendChild(target);
    const leaves = [];
    for (let index = 0; index < 24; index += 1) {
      const branch = new UINode('div');
      branch.style.display = 'block';
      branch.style.fontSize = '14px';
      branch.style.lineHeight = '20px';
      const label = new UINode('span');
      label.style.display = 'inline-block';
      label.style.width = '12px';
      label.style.height = '12px';
      branch.appendChild(label);
      branch.appendChild(textNode('L' + index));
      body.appendChild(branch);
      leaves.push(branch);
    }
    return { body, chain, target, leaves };
  };
  let armSeq = 0;
  const runArm = async (disabled) => {
    armSeq += 1;
    delete globalThis.__typoraDisableShallowAncestorWalk;
    if (disabled) globalThis.__typoraDisableShallowAncestorWalk = true;
    TreeMutationObserver.reset();
    const rbModule = await import('../src/layout/rust-backend.js?p99_render_a=' + armSeq);
    const { instance: armInstance } = await WebAssembly.instantiate(wasmBytes, {});
    const armApi = armInstance.exports;
    let styleCalls = 0;
    const styleOf = (node) => { styleCalls += 1; return layoutStyleOf(node); };
    const frames = [];
    const wrapped = {
      memory: armApi.memory,
      alloc: (n) => armApi.alloc(n),
      result_ptr: () => armApi.result_ptr(),
    };
    wrapped.kernel_step = (pointer, length) => {
      const input = new Uint8Array(armApi.memory.buffer, pointer, length).slice();
      const out = armApi.kernel_step(pointer, length);
      const output = new Uint8Array(armApi.memory.buffer, armApi.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    };
    const kernel = createWasmKernel(wrapped);
    const backend = rbModule.createRustBackend({ kernel, measure, advances, styleOf, treeObserver: TreeMutationObserver });
    const tree = buildDeepTree();
    backend.mount(tree.body);
    const viewport = { width: 800, height: 600 };
    backend.compute(viewport);
    assert.equal(frames.length, 1, '首帧 Full');
    styleCalls = 0;
    const step = (label, mutate) => {
      const before = frames.length;
      mutate(tree);
      backend.compute(viewport);
      const added = frames.slice(before);
      assert.equal(added.length, 1, label + ' 应发一帧');
      assert.equal(parseLk2Frame(added[0].input).kind, 'delta', label + ' delta');
      assert.equal(parseLko2Frame(added[0].output).status, 0, label + ' status');
    };
    step('deep-inherited-style', (t) => { t.target.style.fontSize = '18px'; });
    step('deep-structure-insert', (t) => {
      const extra = new UINode('span');
      extra.style.display = 'inline-block';
      extra.style.width = '8px';
      extra.style.height = '8px';
      t.chain[3].appendChild(extra);
      t.extra = extra;
    });
    step('deep-text', (t) => { t.target.textContent = 'CHANGED'; });
    step('deep-structure-remove', (t) => { t.chain[3].removeChild(t.extra); });
    return { frames, styleCalls, state: collectState(tree.body) };
  };
  try {
    const off = await runArm(true);
    const on = await runArm(false);
    assert.equal(on.frames.length, off.frames.length, '帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(Buffer.from(on.frames[index].input).equals(Buffer.from(off.frames[index].input)), 'input frame ' + index + ' 逐字节一致');
      assert.ok(Buffer.from(on.frames[index].output).equals(Buffer.from(off.frames[index].output)), 'output frame ' + index + ' 逐字节一致');
    }
    assertSameState(on.state, off.state, 'P99-Render A');
    assert.ok(on.styleCalls * 2 < off.styleCalls, '短路应显著降低 styleOf 次数：' + on.styleCalls + ' vs ' + off.styleCalls);
  } finally {
    delete globalThis.__typoraDisableShallowAncestorWalk;
    TreeMutationObserver.reset();
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
  }
});

test('观察器溢出修复：innerHTML 整批重建合并记录，稳态回切不落入 overflow Full reset，几何与 Full oracle 逐 bit 一致', (t) => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  const viewport = { width: 800, height: 600 };
  const cardMarkup = (index) => '<span class="cost" style="display:inline-block;width:10px;height:12px">' + index + '</span>'
    + '<span class="art" style="display:inline-block;width:20px;height:16px"><img alt="" style="display:inline-block;width:12px;height:12px"></span>'
    + '<span class="name" style="display:inline-block;width:40px;height:12px">C' + index + '</span>';
  const detailMarkup = '<div style="display:block;width:120px"><span style="display:inline-block;width:20px;height:10px">D</span>'
    + '<span style="display:inline-block;width:30px;height:10px">E</span></div>';
  const makeScenario = () => {
    const body = new UINode('body');
    body.style.width = '800px';
    body.style.fontSize = '14px';
    body.style.lineHeight = '20px';
    const hidden = new UINode('div');
    hidden.style.display = 'none';
    for (let row = 0; row < 96; row += 1) {
      const line = new UINode('div');
      line.style.display = 'block';
      line.style.width = '60px';
      line.style.height = '10px';
      const a = new UINode('span');
      a.style.display = 'inline-block';
      a.appendChild(textNode('H' + row));
      const b = new UINode('span');
      b.style.display = 'inline-block';
      b.appendChild(textNode('I' + row));
      line.appendChild(a);
      line.appendChild(b);
      hidden.appendChild(line);
    }
    body.appendChild(hidden);
    const slots = new UINode('div');
    slots.style.display = 'block';
    slots.style.width = '240px';
    slots.style.height = '24px';
    const collection = new UINode('div');
    collection.style.display = 'block';
    collection.style.width = '400px';
    collection.style.height = '120px';
    const detail = new UINode('div');
    detail.style.display = 'block';
    detail.style.width = '160px';
    detail.style.height = '24px';
    const title = new UINode('div');
    title.style.display = 'block';
    title.style.width = '200px';
    title.style.height = '16px';
    body.appendChild(slots);
    body.appendChild(collection);
    body.appendChild(detail);
    body.appendChild(title);
    const renderOnce = () => {
      slots.innerHTML = '';
      for (let i = 0; i < 8; i += 1) {
        const btn = new UINode('button');
        btn.className = 'card slot-card';
        btn.style.display = 'block';
        btn.style.width = '50px';
        btn.style.height = '20px';
        btn.innerHTML = cardMarkup(i);
        slots.appendChild(btn);
      }
      collection.innerHTML = '';
      for (let i = 0; i < 42; i += 1) {
        const btn = new UINode('button');
        btn.className = 'card';
        btn.style.display = 'block';
        btn.style.width = '60px';
        btn.style.height = '24px';
        btn.innerHTML = cardMarkup(i + 20);
        collection.appendChild(btn);
      }
      detail.innerHTML = detailMarkup;
      title.innerHTML = '';
      for (let i = 0; i < 8; i += 1) {
        const mini = new UINode('span');
        mini.className = 'mini-card';
        mini.style.display = 'inline-block';
        mini.style.width = '12px';
        mini.style.height = '12px';
        mini.innerHTML = '<img alt="" style="display:block;width:8px;height:8px"><i style="display:inline-block;width:4px;height:4px">' + i + '</i>';
        title.appendChild(mini);
      }
    };
    renderOnce();
    const renderDeckTwice = () => { renderOnce(); renderOnce(); };
    return { body, slots, collection, detail, title, renderDeckTwice };
  };
  const oracleForCurrentState = () => {
    const fresh = makeScenario();
    const request = buildRequest(fresh.body, viewport, { ...measureOptions, styleOf: layoutStyleOf, fullHiddenWalk: true });
    applyBoxes(fresh.body, oracleLayoutFull(request));
    return collectState(fresh.body);
  };
  const runArm = (disabled) => {
    resetGlobals();
    TreeMutationObserver.reset();
    if (disabled) globalThis.__typoraDisableObserverOverflowFix = true;
    else delete globalThis.__typoraDisableObserverOverflowFix;
    globalThis.__typoraLayoutTrace = [];
    setTextWidthHook((node, text) => measure(layoutStyleOf(node), text));
    const scenario = makeScenario();
    const frames = [];
    const wrapped = {
      memory: api.memory,
      alloc: (n) => api.alloc(n),
      result_ptr: () => api.result_ptr(),
    };
    wrapped.kernel_step = (pointer, length) => {
      const input = new Uint8Array(api.memory.buffer, pointer, length).slice();
      const out = api.kernel_step(pointer, length);
      const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    };
    const backend = createRustBackend({
      kernel: createWasmKernel(wrapped), measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver,
    });
    backend.mount(scenario.body);
    backend.compute(viewport);
    assert.equal(frames.length, 1, '初始 Full 一帧');
    TreeMutationObserver.reset();
    globalThis.__typoraLayoutTrace.length = 0;
    const cycles = [];
    for (let cycle = 1; cycle <= 4; cycle += 1) {
      scenario.renderDeckTwice();
      const before = frames.length;
      globalThis.__typoraLayoutTrace.length = 0;
      backend.compute(viewport);
      const added = frames.slice(before);
      assert.ok(added.length >= 1, 'cycle ' + cycle + ' 应发 observer 帧');
      const firstKind = parseLk2Frame(added[0].input).kind;
      const fullFrame = added.some((frame) => parseLk2Frame(frame.input).kind === 'full');
      const traces = (globalThis.__typoraLayoutTrace || []).filter((entry) => !entry.deltaError);
      const main = traces[0] || {};
      const nodeCount = main.nodes || main.upserts || 0;
      const encodeMs = Number(main.jsonEncodeMs) || 0;
      const inputBytes = Math.max(...added.map((frame) => frame.input.length));
      const state = collectState(scenario.body);
      const oracle = oracleForCurrentState();
      assertSameState(state, oracle, (disabled ? 'fallback-' : 'fixed-') + 'cycle-' + cycle);
      cycles.push({ cycle, firstKind, fullFrame, reset: main.reset === true, nodes: nodeCount, encodeMs, inputBytes, frames: added.length });
    }
    delete globalThis.__typoraDisableObserverOverflowFix;
    return { cycles, state: collectState(scenario.body) };
  };
  try {
    const fixed = runArm(false);
    const fallback = runArm(true);
    for (const row of fixed.cycles) {
      assert.equal(row.fullFrame, false, 'fixed cycle ' + row.cycle + ' 不得走 Full fallback');
      assert.equal(row.reset, false, 'fixed cycle ' + row.cycle + ' 不得 reset 整树');
      assert.equal(row.firstKind, 'delta', 'fixed cycle ' + row.cycle + ' 应为 delta');
    }
    const fixedMaxNodes = Math.max(...fixed.cycles.map((row) => row.nodes));
    const fixedMaxInput = Math.max(...fixed.cycles.map((row) => row.inputBytes));
    const fallbackFull = fallback.cycles.filter((row) => row.reset || row.fullFrame);
    assert.ok(fallbackFull.length > 0, '回退开关必须复现 overflow Full reset（旧路径）');
    const fallbackMaxNodes = Math.max(...fallbackFull.map((row) => row.nodes));
    const fallbackMaxInput = Math.max(...fallbackFull.map((row) => row.inputBytes));
    assert.ok(fixedMaxNodes < fallbackMaxNodes, '修复档稳态 delta 节点数应显著小于旧全量 reset：' + fixedMaxNodes + ' vs ' + fallbackMaxNodes);
    assert.ok(fixedMaxInput < fallbackMaxInput, '修复档稳态输入字节应显著小于旧全量 reset：' + fixedMaxInput + ' vs ' + fallbackMaxInput);
    for (const row of fixed.cycles) assert.ok(Number.isFinite(row.encodeMs) && row.encodeMs >= 0, 'encodeMs 读数有效');
    t.diagnostic('observer-overflow-fixed maxNodes=' + fixedMaxNodes + ' maxInputBytes=' + fixedMaxInput
      + ' encodeMs=' + fixed.cycles.map((row) => row.encodeMs).join('/')
      + ' | fallbackFullNodes=' + fallbackMaxNodes + ' fallbackInputBytes=' + fallbackMaxInput
      + ' encodeMs=' + fallbackFull.map((row) => row.encodeMs).join('/'));
  } finally {
    delete globalThis.__typoraDisableObserverOverflowFix;
    delete globalThis.__typoraLayoutTrace;
    TreeMutationObserver.reset();
    setTextWidthHook(null);
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
  }
});

test('观察器溢出修复：delta 隐藏 svg 时派生 path 盒与 Full 逐盒一致归零，回退开关保持旧行为', () => {
  resetGlobals();
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  const viewport = { width: 800, height: 600 };
  const svgMarkup = '<svg viewBox="0 0 24 24" width="24" height="24" style="display:block;width:24px;height:24px"><path d="M0 0h24v24H0z"></path></svg>';
  const buildPanel = (hidden) => {
    const body = new UINode('body');
    body.style.width = '800px';
    body.style.fontSize = '14px';
    body.style.lineHeight = '20px';
    const panel = new UINode('div');
    panel.style.display = hidden ? 'none' : 'block';
    panel.style.width = '100px';
    panel.style.height = '100px';
    panel.innerHTML = svgMarkup;
    body.appendChild(panel);
    return { body, panel };
  };
  const findTag = (node, tag) => {
    if (String(node.tagName || '').toLowerCase() === tag) return node;
    for (const child of node._children || []) {
      const found = findTag(child, tag);
      if (found) return found;
    }
    return null;
  };
  const oracleBody = buildPanel(true).body;
  applyBoxes(oracleBody, oracleLayoutFull(buildRequest(oracleBody, viewport, { ...measureOptions, styleOf: layoutStyleOf, fullHiddenWalk: true })));
  const oracle = collectState(oracleBody);
  const run = (disabled) => {
    resetGlobals();
    TreeMutationObserver.reset();
    if (disabled) globalThis.__typoraDisableObserverOverflowFix = true;
    else delete globalThis.__typoraDisableObserverOverflowFix;
    setTextWidthHook((node, text) => measure(layoutStyleOf(node), text));
    const made = buildPanel(false);
    const path = findTag(made.panel, 'path');
    assert.ok(path, 'svg path 应存在');
    const frames = [];
    const wrapped = {
      memory: api.memory,
      alloc: (n) => api.alloc(n),
      result_ptr: () => api.result_ptr(),
    };
    wrapped.kernel_step = (pointer, length) => {
      const input = new Uint8Array(api.memory.buffer, pointer, length).slice();
      const out = api.kernel_step(pointer, length);
      const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    };
    const backend = createRustBackend({
      kernel: createWasmKernel(wrapped), measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver,
    });
    backend.mount(made.body);
    backend.compute(viewport);
    assert.ok(path.layout.w > 0 && path.layout.h > 0, '初始可见 svg path 应回填几何盒');
    made.panel.style.display = 'none';
    const before = frames.length;
    backend.compute(viewport);
    const added = frames.slice(before);
    assert.equal(added.length, 1, '隐藏 svg 应发一帧 delta');
    assert.equal(parseLk2Frame(added[0].input).kind, 'delta');
    return { state: collectState(made.body), layout: path.layout };
  };
  try {
    const fixed = run(false);
    assertSameState(fixed.state, oracle, 'svg hide delta');
    assert.equal(fixed.layout.w, 0, 'hidden svg path w 归零');
    assert.equal(fixed.layout.h, 0, 'hidden svg path h 归零');
    const legacy = run(true);
    assert.ok(legacy.layout.w > 0 || legacy.layout.h > 0, '回退开关复现隐藏后派生 path 盒残留');
  } finally {
    delete globalThis.__typoraDisableObserverOverflowFix;
    TreeMutationObserver.reset();
    setTextWidthHook(null);
    resetGlobals();
    setActiveRules([]);
    setActivePseudoRules([]);
  }
});
