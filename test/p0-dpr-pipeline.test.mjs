import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { buildRequest, createRustBackend, applyBoxes } from '../src/layout/rust-backend.js';
import { createTextRegistry, styleCompactKeyOf, viewportBitsOf, f32BitsOf } from '../src/layout/text-registry.js';
import {
  UINode, layoutStyleOf, TreeMutationObserver, setActiveRules, setActivePseudoRules, setTextWidthHook,
} from '../compat/src/ui/tree.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const decoder = new TextDecoder();

const METRICS = {
  width: 20, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20,
  xHeight: 7, trimWidth: 20, chWidth: 8, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
};
function measure(style, text) {
  const value = text == null ? '' : String(text);
  const width = Array.from(value).length * 10;
  return { ...METRICS, width, trimWidth: width, spaceWidth: 5 };
}
function advances(style, text) {
  return Array.from(String(text == null ? '' : text)).map(() => 10);
}
const measureOptions = { measure, advances };

const textNode = (text) => ({ nodeType: 3, tagName: '#text', tag: '#text', text, textContent: text, nodeValue: text, style: {}, children: [], childNodes: [] });
const el = (tag, style, children = []) => ({ nodeType: 1, tagName: tag, tag, style, childNodes: children, children, _children: children, text: '' });

// ---- LK2 decoder (header viewport + delta ops) ----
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
  r.u32();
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
  for (let i = 0; i < count; i += 1) { r.str(); skipStyleValue(r); }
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
  assert.equal(decoder.decode(r.bytes(4)), 'LK2\0');
  assert.equal(r.u16(), 2);
  const kind = r.u8();
  const flags = r.u8();
  const frameId = r.u32();
  const viewport = { width: r.f32(), height: r.f32(), dpr: r.f32() };
  const treeKey = r.str();
  const typedStyle = (flags & 0x04) !== 0;
  const out = { kind: kind === 0 ? 'full' : 'delta', flags, frameId, viewport, treeKey, typedStyle, ops: [] };
  if (kind === 0) return out;
  const count = r.varint();
  for (let i = 0; i < count; i += 1) {
    const op = r.u8();
    if (op === 0x01) out.ops.push({ op, viewport: { width: r.f32(), height: r.f32(), dpr: r.f32() } });
    else if (op === 0x02) out.ops.push({ op, record: readNodeRecord(r) });
    else if (op === 0x03) out.ops.push({ op, nodeId: r.varint() });
    else if (op === 0x04) out.ops.push({ op, nodeId: r.varint(), parentId: r.varint(), order: r.varint() });
    else if (op === 0x05) out.ops.push({ op, nodeId: r.varint(), styleId: r.varint() });
    else if (op === 0x06) out.ops.push({ op, nodeId: r.varint(), textId: r.varint() });
    else if (op === 0x07) { const parentId = r.varint(); const n = r.varint(); const childIds = []; for (let k = 0; k < n; k += 1) childIds.push(r.varint()); out.ops.push({ op, parentId, childIds }); }
    else if (op === 0x08) { const invKind = r.u8(); const hasNode = r.u8(); const nodeId = hasNode ? r.varint() : null; out.ops.push({ op, invKind, nodeId }); }
    else if (op === 0x09) { const styleId = r.varint(); skipStyleRecord(r, typedStyle); out.ops.push({ op, styleId }); }
    else if (op === 0x0A) { const textId = r.varint(); skipTextBundle(r); out.ops.push({ op, textId }); }
    else if (op === 0x0B) out.ops.push({ op });
    else throw new Error('unknown op ' + op);
  }
  assert.equal(r.pos, input.length, 'LK2 trailing bytes');
  return out;
}
function outputStatus(bytes) {
  assert.equal(decoder.decode(bytes.subarray(0, 4)), 'LKO2');
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint8(6);
}

async function freshKernelWithFrames() {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const api = instance.exports;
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
  assert.equal(kernel.kernelV2Available, true);
  return { kernel, frames };
}

function restoreGlobal(key, previous) {
  if (previous === undefined) delete globalThis[key];
  else globalThis[key] = previous;
}

test('P0① TextRegistry viewportBitsOf 纳入 DPR 位：DPR-only 键不同并清 preload', () => {
  const wBits = f32BitsOf(320);
  const hBits = f32BitsOf(240);
  const dpr1Bits = f32BitsOf(1);
  const dpr2Bits = f32BitsOf(2);
  const bits0 = viewportBitsOf({ width: 320, height: 240 });
  const bits1 = viewportBitsOf({ width: 320, height: 240, dpr: 1 });
  const bits2 = viewportBitsOf({ width: 320, height: 240, dpr: 2 });
  assert.equal(bits1, wBits + ':' + hBits + ':' + dpr1Bits);
  assert.equal(bits0, bits1, '缺省 DPR 归一到 1.0');
  assert.equal(viewportBitsOf({ width: 320, height: 240, pixelRatio: 2 }), bits2);
  assert.notEqual(bits1, bits2, '同宽高仅 DPR 变化，viewport bits 必须不同');
  assert.equal(viewportBitsOf({ width: 320, height: 240, dpr: 2 }), bits2);

  // 旧版两位数组/字符串归一成三元组，避免新旧缓存键混用。
  assert.equal(createTextRegistry({ viewportBits: [wBits, hBits] }).stats().viewportBits, bits1);
  assert.equal(createTextRegistry({ viewportBits: [wBits, hBits, dpr2Bits] }).stats().viewportBits, bits2);
  assert.equal(createTextRegistry({ viewportBits: wBits + ':' + hBits }).stats().viewportBits, bits1);

  const style = { fontSize: '14px', lineHeight: '20px', fontFamily: 'Arial' };
  const entry = (overrides = {}) => ({
    fontKey: 'font-key-a',
    styleCompactKey: styleCompactKeyOf(style),
    text: 'AB',
    variant: { numeric: '', features: '', kerning: '', key: '' },
    viewportBits: bits1,
    metricsRev: 0,
    metrics: { ...METRICS },
    advances: [10, 10],
    ...overrides,
  });
  const registry = createTextRegistry({ viewportBits: bits1 });
  assert.equal(registry.preload([entry({ textId: 7 })]).accepted, 1);
  assert.equal(registry.lookupPreload(entry({ viewportBits: bits2 })), null, 'DPR 不同不得命中旧 preload');
  const changed = registry.setViewportBits(bits2);
  assert.equal(changed.changed, true, 'DPR-only 变化必须触发 setViewportBits changed');
  assert.equal(changed.clearedPreload, 1);
  assert.equal(changed.viewportBits, bits2);
  const same = registry.setViewportBits(bits2);
  assert.equal(same.changed, false);
  const mismatch = registry.preload([entry({ viewportBits: bits1, metricsRev: 0 })]);
  assert.equal(mismatch.accepted, 0);
  assert.equal(registry.stats().preloadRejectedByReason['viewport-mismatch'], 1);

  const prev = globalThis.devicePixelRatio;
  try {
    globalThis.devicePixelRatio = 2;
    assert.equal(viewportBitsOf({ width: 320, height: 240 }), bits2, '缺省 dpr 回退 globalThis.devicePixelRatio');
    assert.equal(viewportBitsOf({ width: 320, height: 240, dpr: 1 }), bits1, '显式 dpr 优先于全局 DPR');
  } finally {
    restoreGlobal('devicePixelRatio', prev);
  }
});

test('P0① buildRequest 请求 viewport 带 DPR：DPR-only 生成新请求且回退全局 DPR', () => {
  const tree = el('body', { display: 'block', width: '400px', fontSize: '15px', lineHeight: '20px' }, [
    el('div', { display: 'block', fontSize: '15px', lineHeight: '20px' }, [textNode('AB')]),
  ]);
  const req1 = buildRequest(tree, { width: 400, height: 300, dpr: 1 }, measureOptions);
  const req2 = buildRequest(tree, { width: 400, height: 300, dpr: 2 }, measureOptions);
  assert.equal(req1.viewport.width, 400);
  assert.equal(req1.viewport.height, 300);
  assert.equal(req1.viewport.dpr, 1);
  assert.equal(req2.viewport.dpr, 2);
  assert.notDeepEqual(req1.viewport, req2.viewport, 'DPR-only 的请求 viewport 必须不同');
  assert.deepEqual(req1.nodes, req2.nodes, 'DPR 本身不改变布局条目，只改请求键');
  assert.equal(buildRequest(tree, { width: 400, height: 300, pixelRatio: 1.5 }, measureOptions).viewport.dpr, 1.5);

  const prev = globalThis.devicePixelRatio;
  try {
    assert.equal(buildRequest(tree, { width: 400, height: 300 }, measureOptions).viewport.dpr, 1, '无全局 DPR 缺省 1');
    globalThis.devicePixelRatio = 3;
    assert.equal(buildRequest(tree, { width: 400, height: 300 }, measureOptions).viewport.dpr, 3, '缺省 dpr 回退全局 DPR');
    assert.equal(buildRequest(tree, { width: 400, height: 300, dpr: 2 }, measureOptions).viewport.dpr, 2, '显式 dpr 优先');
  } finally {
    restoreGlobal('devicePixelRatio', prev);
  }
});

function buildObserverTree() {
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
  const labelText = new UINode('#text');
  labelText.textContent = 'SCORE';
  label.appendChild(labelText);
  const num = new UINode('div');
  num.style.display = 'inline-block';
  num.style.fontSize = '14px';
  num.style.lineHeight = '20px';
  const numText = new UINode('#text');
  numText.textContent = '0';
  num.appendChild(numText);
  const staticBox = new UINode('div');
  staticBox.style.width = '40px';
  staticBox.style.height = '10px';
  hud.appendChild(label);
  hud.appendChild(num);
  body.appendChild(staticBox);
  body.appendChild(hud);
  return { body };
}
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function bitsOf(value) { f32Scratch[0] = Number(value); return u32Scratch[0]; }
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

test('P0① observer DPR-only：同宽高仅 DPR 变化必发 Delta SetViewport 重排，同 DPR 不重复发帧', async () => {
  setActiveRules([]);
  setActivePseudoRules([]);
  TreeMutationObserver.reset();
  setTextWidthHook((node, text) => measure(layoutStyleOf(node), text));
  const { kernel, frames } = await freshKernelWithFrames();
  const backend = createRustBackend({ kernel, treeObserver: TreeMutationObserver, styleOf: layoutStyleOf, measure, advances });
  const tree = buildObserverTree();
  backend.mount(tree.body);

  backend.compute({ width: 800, height: 600, dpr: 1 });
  assert.equal(frames.length, 1, '首帧经 kernel_step Full');
  const f0 = parseLk2Frame(frames[0].input);
  assert.equal(f0.kind, 'full');
  assert.deepEqual(f0.viewport, { width: 800, height: 600, dpr: 1 });

  backend.compute({ width: 800, height: 600, dpr: 1 });
  assert.equal(frames.length, 1, '同视口无变化不应调用内核');

  backend.compute({ width: 800, height: 600, dpr: 2 });
  assert.equal(frames.length, 2, 'DPR-only 必须触发一帧，不能当作同视口跳过');
  const f1 = parseLk2Frame(frames[1].input);
  assert.equal(f1.kind, 'delta', 'DPR-only 走增量 SetViewport，不应触发整核 Full 重建');
  assert.deepEqual(f1.viewport, { width: 800, height: 600, dpr: 2 });
  const vp1 = f1.ops.filter((op) => op.op === 0x01);
  assert.equal(vp1.length, 1, 'Delta 帧必须带 OP_SET_VIEWPORT');
  assert.deepEqual(vp1[0].viewport, { width: 800, height: 600, dpr: 2 });
  assert.equal(outputStatus(frames[1].output), 0);

  const oracle = buildObserverTree();
  const oracleRequest = buildRequest(oracle.body, { width: 800, height: 600, dpr: 2 }, { ...measureOptions, styleOf: layoutStyleOf });
  const oracleKernel = (await freshKernelWithFrames()).kernel;
  const oracleResponse = oracleKernel.layout({ ...oracleRequest, tree: 'oracle:dpr2' });
  assert.ok(oracleResponse && !oracleResponse.error);
  applyBoxes(oracle.body, oracleResponse);
  assert.deepEqual([...collectState(tree.body)], [...collectState(oracle.body)], 'DPR-only 重排后盒子与 DPR=2 Full oracle 逐 bit 一致');

  backend.compute({ width: 800, height: 600, dpr: 2 });
  assert.equal(frames.length, 2, '同 DPR 无变化不应重复发帧');

  backend.compute({ width: 800, height: 600, dpr: 1.5 });
  assert.equal(frames.length, 3, 'DPR 再次变化必须再发一帧');
  const f2 = parseLk2Frame(frames[2].input);
  assert.equal(f2.kind, 'delta');
  const vp2 = f2.ops.filter((op) => op.op === 0x01);
  assert.equal(vp2.length, 1);
  assert.deepEqual(vp2[0].viewport, { width: 800, height: 600, dpr: 1.5 });
  assert.equal(outputStatus(frames[2].output), 0);
});

test('P0① wasm-kernel sameViewport 纳入 DPR：DPR-only 发 SetViewport、同 DPR 不误判失配、缺省回退全局 DPR', async () => {
  const vp1 = { width: 800, height: 600, dpr: 1 };
  const vp2 = { width: 800, height: 600, dpr: 2 };
  const bodyOnly = el('body', { display: 'block', width: '800px', fontSize: '14px', lineHeight: '20px' }, [textNode('Hg')]);
  const fullEntry = buildRequest(bodyOnly, vp1, measureOptions).nodes[0];

  const { kernel, frames } = await freshKernelWithFrames();
  const r0 = kernel.layout({ tree: 'dpr:delta', viewport: vp1, nodes: [fullEntry] });
  assert.ok(r0 && !r0.error);
  assert.equal(frames.length, 1);
  const f0 = parseLk2Frame(frames[0].input);
  assert.equal(f0.kind, 'full');
  assert.deepEqual(f0.viewport, vp1);

  const r1 = kernel.layoutDelta({ tree: 'dpr:delta', viewport: vp2, reset: false, remove: [], upsert: [] });
  assert.ok(r1 && !r1.error);
  assert.equal(frames.length, 2, 'DPR-only 变化必须发出新帧');
  const f1 = parseLk2Frame(frames[1].input);
  assert.equal(f1.kind, 'delta', 'DPR-only 不触发全量重建');
  assert.deepEqual(f1.viewport, vp2);
  const sv1 = f1.ops.filter((op) => op.op === 0x01);
  assert.equal(sv1.length, 1);
  assert.deepEqual(sv1[0].viewport, vp2);

  const r2 = kernel.layoutDelta({ tree: 'dpr:delta', viewport: vp2, reset: false, remove: [], upsert: [] });
  assert.ok(r2 && !r2.error);
  assert.equal(frames.length, 2, '同 DPR 空 delta 不得误判视口变化');

  const r3 = kernel.layoutDelta({ tree: 'dpr:delta', viewport: vp1, reset: false, remove: [], upsert: [] });
  assert.ok(r3 && !r3.error);
  assert.equal(frames.length, 3, 'DPR 切回旧值仍必须发帧');
  const f3 = parseLk2Frame(frames[2].input);
  assert.equal(f3.kind, 'delta');
  const sv3 = f3.ops.filter((op) => op.op === 0x01);
  assert.equal(sv3.length, 1);
  assert.deepEqual(sv3[0].viewport, vp1);

  const prev = globalThis.devicePixelRatio;
  try {
    globalThis.devicePixelRatio = 2.5;
    const fresh = await freshKernelWithFrames();
    const rFallback = fresh.kernel.layout({ tree: 'dpr:fallback', viewport: { width: 800, height: 600 }, nodes: [fullEntry] });
    assert.ok(rFallback && !rFallback.error);
    const ff = parseLk2Frame(fresh.frames[0].input);
    assert.equal(ff.viewport.dpr, 2.5, 'kernel 请求缺省 dpr 回退 globalThis.devicePixelRatio');

    const freshWarm = await freshKernelWithFrames();
    const warm = freshWarm.kernel.warmTemplateFrame({
      treeKey: 'warm:dpr:fallback', viewport: { width: 800, height: 600 }, entries: [fullEntry],
    });
    assert.equal(warm.ok, true);
    const fw = parseLk2Frame(freshWarm.frames[0].input);
    assert.equal(fw.viewport.dpr, 2.5, 'warm 请求缺省 dpr 回退 globalThis.devicePixelRatio');
  } finally {
    restoreGlobal('devicePixelRatio', prev);
  }
});

const BODY_STYLE = { display: 'block', width: '480px', fontSize: '15px', lineHeight: '20px' };
const CARD_STYLE = {
  display: 'block', overflow: 'hidden', boxSizing: 'border-box', width: '240px',
  margin: '4px', padding: '4px', borderWidth: '1px', borderStyle: 'solid',
  fontSize: '15px', lineHeight: '20px',
};
const LABEL_STYLE = { display: 'block', fontSize: '15px', lineHeight: '20px' };
const makeBodyOnlyTree = () => el('body', { ...BODY_STYLE });
const makeFullTree = () => el('body', { ...BODY_STYLE }, [el('div', { ...CARD_STYLE }, [el('div', { ...LABEL_STYLE }, [textNode('AB')])])]);
function requestFor(tree, viewport) {
  return buildRequest(tree, viewport, measureOptions);
}
function entryByTagStyle(entries, testFn) {
  return entries.find((entry) => entry && testFn(entry));
}
function assertResponseMatches(actualNodes, oracleNodes, label) {
  const actual = new Map((actualNodes || []).map((node) => [node.path, node]));
  for (const want of oracleNodes || []) {
    const got = actual.get(want.path);
    assert.ok(got, label + ': missing node ' + want.path);
    assert.deepEqual(got.rect, want.rect, label + ': rect ' + want.path);
    assert.deepEqual(got.content, want.content, label + ': content ' + want.path);
    assert.deepEqual(got.lines || [], want.lines || [], label + ': lines ' + want.path);
  }
}

test('P0① Template DPR 向量：同宽高仅 DPR 变化使旧代模板失配重算，新代同 DPR 再命中', async () => {
  const vp1 = { width: 480, height: 600, dpr: 1 };
  const vp2 = { width: 480, height: 600, dpr: 2 };
  const prevDisable = globalThis.__typoraDisableTemplateCache;
  delete globalThis.__typoraDisableTemplateCache;
  try {
    const { kernel } = await freshKernelWithFrames();
    const body1 = requestFor(makeBodyOnlyTree(), vp1).nodes[0];
    const entries1 = requestFor(makeFullTree(), vp1).nodes;
    const card1 = entryByTagStyle(entries1, (entry) => entry.path.split('/').length === 2 && entry.tag === 'div');
    const label1 = entryByTagStyle(entries1, (entry) => entry.path.split('/').length === 3 && entry.tag === 'div');
    assert.ok(card1 && label1);

    const warm1 = kernel.warmTemplateFrame({
      treeKey: 'warm:dpr:g1', viewport: vp1, entries: entries1,
      templateMarks: [{ path: card1.path, templateId: 1 }],
    });
    assert.equal(warm1.ok, true);
    assert.ok(warm1.templateEntries >= 1);

    const live1 = kernel.layout({ tree: 'live:dpr:t1', viewport: vp1, nodes: [body1] });
    assert.ok(live1 && !live1.error);
    const delta1 = kernel.layoutDelta({
      tree: 'live:dpr:t1', viewport: vp1, reset: false, remove: [], upsert: [card1, label1],
    });
    assert.ok(delta1 && !delta1.error);
    const stats1 = kernel.getTemplateStats().last;
    assert.ok(stats1.hits >= 1, '同 DPR live 增量应命中 warm 模板');
    assert.equal(stats1.misses, 0);

    // DPR-only：同宽高仅 dpr=2，旧代（viewport_gen=0）模板必须失配并重算。
    const body2 = requestFor(makeBodyOnlyTree(), vp2).nodes[0];
    const entries2 = requestFor(makeFullTree(), vp2).nodes;
    const card2 = entryByTagStyle(entries2, (entry) => entry.path.split('/').length === 2 && entry.tag === 'div');
    const label2 = entryByTagStyle(entries2, (entry) => entry.path.split('/').length === 3 && entry.tag === 'div');
    const live2 = kernel.layout({ tree: 'live:dpr:t2', viewport: vp2, nodes: [body2] });
    assert.ok(live2 && !live2.error);
    const delta2 = kernel.layoutDelta({
      tree: 'live:dpr:t2', viewport: vp2, reset: false, remove: [], upsert: [card2, label2],
    });
    assert.ok(delta2 && !delta2.error);
    const stats2 = kernel.getTemplateStats().last;
    assert.equal(stats2.hits, 0, 'DPR-only 变化不得命中旧 DPR 代模板');
    assert.ok(stats2.misses >= 1, 'DPR-only 变化必须产生模板失配重算');

    const oracleKernel = (await freshKernelWithFrames()).kernel;
    const oracleEntries = requestFor(makeFullTree(), vp2).nodes;
    const oracle = oracleKernel.layout({ tree: 'oracle:dpr2', viewport: vp2, nodes: oracleEntries });
    assert.ok(oracle && !oracle.error);
    assertResponseMatches(delta2.nodes, oracle.nodes, 'DPR=2 template miss vs Full oracle');

    // 在新 DPR 代重新 warm 后，同 DPR=2 live 再命中。
    const warm2 = kernel.warmTemplateFrame({
      treeKey: 'warm:dpr:g2', viewport: vp2, entries: entries2,
      templateMarks: [{ path: card2.path, templateId: 2 }],
    });
    assert.equal(warm2.ok, true);
    assert.ok(warm2.templateEntries >= 1);
    const live3 = kernel.layout({ tree: 'live:dpr:t3', viewport: vp2, nodes: [body2] });
    assert.ok(live3 && !live3.error);
    const delta3 = kernel.layoutDelta({
      tree: 'live:dpr:t3', viewport: vp2, reset: false, remove: [], upsert: [card2, label2],
    });
    assert.ok(delta3 && !delta3.error);
    const stats3 = kernel.getTemplateStats().last;
    assert.ok(stats3.hits >= 1, '新 DPR 代 warm 后同 DPR live 应重新命中');
    assert.equal(stats3.misses, 0);
    assertResponseMatches(delta3.nodes, oracle.nodes, 'DPR=2 template hit vs Full oracle');
  } finally {
    if (prevDisable === undefined) delete globalThis.__typoraDisableTemplateCache;
    else globalThis.__typoraDisableTemplateCache = prevDisable;
  }
});

test('P0③ rootFont 护栏：rootFontSize≠16 时 buildRequest 把 rem/vw/vh/vmin/vmax 全解成 px（含 firstLine）', () => {
  const rootTree = el('body', {
    display: 'block',
    width: '10vw',
    height: '20vh',
    minHeight: '1vmin',
    maxWidth: 'min(25rem, 100%)',
    marginTop: '1vmin',
    marginRight: '2vmax',
    paddingLeft: 'calc(1rem + 10px)',
    fontSize: '1.5rem',
    lineHeight: '2rem',
    letterSpacing: '0.5em',
    borderTopWidth: '0.1rem',
    borderTopStyle: 'solid',
  }, [
    el('div', { display: 'block', fontSize: '2rem', paddingTop: 'calc(1rem + 50%)' }, [textNode('Hg')]),
  ]);
  rootTree._firstLine = { fontSize: '1rem', width: '50vw', lineHeight: '1rem' };
  const request = buildRequest(rootTree, { width: 400, height: 300, dpr: 1 }, {
    ...measureOptions,
    rootFontSize: 22,
    firstLineStyleOf: (node) => node._firstLine || null,
  });
  const bodyEntry = request.nodes.find((entry) => entry.path === 'body');
  const divEntry = request.nodes.find((entry) => entry.path.startsWith('body/div'));
  assert.ok(bodyEntry && divEntry);
  assert.equal(bodyEntry.style.fontSize, '33px', '1.5rem × 22px');
  assert.equal(bodyEntry.style.width, '40px', '10vw × 400');
  assert.equal(bodyEntry.style.height, '60px', '20vh × 300');
  assert.equal(bodyEntry.style.minHeight, '3px', '1vmin × 300');
  assert.equal(bodyEntry.style.maxWidth, 'min(550px, 100%)', 'min(25rem,100%) 只解 rem，保留 %');
  assert.equal(bodyEntry.style.marginTop, '3px');
  assert.equal(bodyEntry.style.marginRight, '8px');
  assert.equal(bodyEntry.style.paddingLeft, '32px');
  assert.equal(bodyEntry.style.lineHeight, '44px');
  assert.equal(bodyEntry.style.letterSpacing, '16.5px');
  assert.equal(bodyEntry.style.borderTopWidth, '2px');
  assert.equal(divEntry.style.fontSize, '44px', '子节点 2rem × 22px');
  assert.equal(divEntry.style.paddingTop, 'calc(22px + 50%)', 'calc 混合 % 时 rem→px 且保留 %');
  assert.ok(bodyEntry.firstLine && bodyEntry.firstLine.style);
  assert.equal(bodyEntry.firstLine.style.fontSize, '22px');
  assert.equal(bodyEntry.firstLine.style.width, '200px');
  assert.equal(bodyEntry.firstLine.style.lineHeight, '22px');

  const forbiddenUnit = /(?:^|[^\w-])-?(?:\d*\.)?\d+(?:vmin|vmax|vw|vh|rem)\b/i;
  for (const entry of request.nodes) {
    for (const style of [entry.style, entry.firstLine && entry.firstLine.style]) {
      if (!style) continue;
      for (const [key, value] of Object.entries(style)) {
        if (typeof value !== 'string') continue;
        assert.equal(forbiddenUnit.test(value), false, 'style ' + entry.path + '.' + key + ' 残留运行时单位: ' + value);
      }
    }
  }
});
