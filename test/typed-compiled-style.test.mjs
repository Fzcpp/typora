import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWasmKernel, STYLE_FIELD_KEYS, STYLE_SCHEMA_REV, isTypedCompiledStyleEnabled } from '../src/layout/wasm-kernel.js';
import { buildRequest } from '../src/layout/rust-backend.js';
import { fontSignatureOf, fnv1a32Bytes } from '../src/text/font-signature.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const VP = { width: 480, height: 600 };
const METRICS = {
  width: 20, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20,
  xHeight: 7, trimWidth: 20, chWidth: 8, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
};
const measure = (style, text) => {
  const value = text == null ? '' : String(text);
  const width = Array.from(value).length * 10;
  return { ...METRICS, width, trimWidth: width, spaceWidth: 5 };
};
const advances = (style, text) => Array.from(String(text == null ? '' : text)).map(() => 10);
const textNode = (text) => ({ nodeType: 3, tagName: '#text', tag: '#text', text, textContent: text, nodeValue: text, style: {}, children: [], childNodes: [] });
const el = (tag, style, children = []) => ({
  nodeType: 1, tagName: tag, tag, style, childNodes: children, children, _children: children, text: '',
});
const BODY_STYLE = { display: 'block', width: '480px', fontSize: '15px', lineHeight: '20px' };
const CARD_STYLE = { display: 'block', width: '240px', height: '40px', fontSize: '15px', lineHeight: '20px' };

function makeTree() {
  const label = el('div', { display: 'block', fontSize: '15px', lineHeight: '20px' }, [textNode('AB')]);
  const card = el('div', { ...CARD_STYLE }, [label]);
  return el('body', { ...BODY_STYLE }, [card]);
}
function requestFor(tree) {
  return buildRequest(tree, VP, { measure, advances });
}

function reader(bytes) {
  const decoder = new TextDecoder();
  const r = { pos: 0 };
  r.u8 = () => { if (r.pos >= bytes.length) throw new Error('truncated'); return bytes[r.pos++]; };
  r.u16 = () => r.u8() | (r.u8() << 8);
  r.u32 = () => { const p = r.pos; const v = (bytes[p] | (bytes[p + 1] << 8) | (bytes[p + 2] << 16) | (bytes[p + 3] << 24)) >>> 0; r.pos += 4; return v; };
  r.f32 = () => { const p = r.pos; const v = new DataView(bytes.buffer, bytes.byteOffset + p, 4).getFloat32(0, true); r.pos += 4; return v; };
  r.varint = () => { let v = 0; for (let i = 0; i < 5; i += 1) { const b = r.u8(); v += (b & 0x7F) * (2 ** (i * 7)); if (!(b & 0x80)) return v; } throw new Error('varint'); };
  r.str = () => { const n = r.varint(); const v = decoder.decode(bytes.subarray(r.pos, r.pos + n)); r.pos += n; return v; };
  return r;
}
function parseHeader(input) {
  const r = reader(input);
  const magic = Array.from(input.subarray(0, 4));
  r.pos = 4;
  const version = r.u16();
  const kind = r.u8();
  const flags = r.u8();
  const frameId = r.u32();
  r.f32(); r.f32(); r.f32();
  const treeKey = r.str();
  return { r, magic, version, kind, flags, frameId, treeKey };
}
function readStyleValue(r) {
  const tag = r.u8();
  if (tag === 0) return null;
  if (tag === 1) return r.str();
  if (tag === 2) { r.u32(); r.u32(); return 'f64'; }
  if (tag === 3) return r.u8() !== 0;
  throw new Error('bad style tag ' + tag);
}
function readTypedStyleRecord(r) {
  const marker = r.u8();
  const schema = r.u8();
  const fontMetricsId = r.u32();
  const fieldCount = r.varint();
  const fields = [];
  for (let i = 0; i < fieldCount; i += 1) {
    const index = r.varint();
    fields.push({ index, key: STYLE_FIELD_KEYS[index], value: readStyleValue(r) });
  }
  const extraCount = r.varint();
  const extras = [];
  for (let i = 0; i < extraCount; i += 1) {
    const key = r.str();
    extras.push({ key, value: readStyleValue(r) });
  }
  return { marker, schema, fontMetricsId, fields, extras };
}
function readLegacyStyleRecord(r) {
  const count = r.varint();
  const entries = [];
  for (let i = 0; i < count; i += 1) entries.push({ key: r.str(), value: readStyleValue(r) });
  return entries;
}
function parseFirstFullStyleRecord(input) {
  const header = parseHeader(input);
  const r = header.r;
  const rootCount = r.varint();
  for (let i = 0; i < rootCount; i += 1) r.varint();
  const styleCount = r.varint();
  assert.ok(styleCount >= 1);
  const styleId = r.varint();
  const typed = (header.flags & 0x04) !== 0;
  const record = typed ? readTypedStyleRecord(r) : readLegacyStyleRecord(r);
  return { flags: header.flags, kind: header.kind, treeKey: header.treeKey, styleId, typed, record };
}

async function freshCaptureKernel(options = {}) {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const api = instance.exports;
  const frames = [];
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    layout_len: (p, l) => api.layout_len(p, l),
    layout_delta_len: (p, l) => api.layout_delta_len(p, l),
    kernel_step: (p, l) => {
      const input = new Uint8Array(api.memory.buffer, p, l).slice();
      const out = api.kernel_step(p, l);
      const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
      frames.push({ input, output });
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped, options);
  return { kernel, frames };
}

test('typed CompiledStyle：flags 0x04、字段/未知键/font_metrics_id 编码与 Rust 解码校验一致', async () => {
  const prevV2 = globalThis.__typoraKernelV2;
  const prevDisable = globalThis.__typoraDisableTypedCompiledStyle;
  globalThis.__typoraKernelV2 = true;
  delete globalThis.__typoraDisableTypedCompiledStyle;
  try {
    assert.equal(STYLE_SCHEMA_REV, 2);
    assert.equal(STYLE_FIELD_KEYS.length, 90, 'Field 枚举 90 键');
    assert.equal(isTypedCompiledStyleEnabled(), true);
    const { kernel, frames } = await freshCaptureKernel({});
    const style = {
      display: 'block', width: '200px', fontSize: '14px', lineHeight: '20px',
      opacity: '0.5', writingMode: 'vertical-rl', color: 'red', transform: 'none',
    };
    const nodes = [{ path: 'body', parent: null, tag: 'body', orderIndex: 0, style, text: '' }];
    const response = kernel.layout({ tree: 'typed:js', viewport: VP, nodes });
    assert.ok(response && Array.isArray(response.nodes));
    assert.equal(frames.length, 1);
    const parsed = parseFirstFullStyleRecord(frames[0].input);
    assert.equal(parsed.kind, 0, 'Full 帧 kind=0');
    assert.equal(parsed.typed, true);
    assert.equal(parsed.flags & 0x04, 0x04, 'typed 帧 flag 0x04');
    assert.equal(parsed.record.marker, 0xFF);
    assert.equal(parsed.record.schema, 2);
    assert.equal(parsed.record.fields.length, 5, '已知 Field 进入 typed 字段区');
    let lastIndex = -1;
    for (const field of parsed.record.fields) {
      assert.ok(field.index > lastIndex, 'field_index 必须升序');
      lastIndex = field.index;
      assert.equal(field.key, STYLE_FIELD_KEYS[field.index]);
    }
    assert.deepEqual(parsed.record.fields.map((f) => f.key), ['display', 'width', 'fontSize', 'lineHeight', 'opacity']);
    assert.deepEqual(parsed.record.extras.map((e) => e.key), ['color', 'transform', 'writingMode'], '未知键保留为 extra');
    const expectedHash = fontSignatureOf({ fontSize: '14px', lineHeight: '20px', writingMode: 'vertical-rl' }).hash32;
    assert.equal(parsed.record.fontMetricsId, expectedHash, 'font_metrics_id = canonical FontSignature key 的 FNV-1a32');
    assert.equal(parsed.record.fontMetricsId, fnv1a32Bytes(new TextEncoder().encode(fontSignatureOf({ fontSize: '14px', writingMode: 'vertical-rl' }).key)));
    assert.ok(parsed.record.fontMetricsId > 0);

    // delta 帧同样带 typed flag，且 UpsertStyle 使用 typed 记录
    const treeNode = el('body', { ...BODY_STYLE }, [el('div', { ...CARD_STYLE }, [])]);
    const entries = requestFor(treeNode).nodes;
    const { kernel: kernel2, frames: frames2 } = await freshCaptureKernel({});
    kernel2.layout({ tree: 'typed:delta', viewport: VP, nodes: entries });
    const changed = JSON.parse(JSON.stringify(entries));
    const child = changed.find((entry) => entry.path.includes('/div[1]'));
    assert.ok(child);
    child.style = { ...child.style, marginTop: '6px', fontSize: '18px' };
    const delta = kernel2.layoutDelta({ tree: 'typed:delta', viewport: VP, reset: false, remove: [], upsert: [child] });
    assert.ok(delta && Array.isArray(delta.nodes));
    assert.equal(frames2.length, 2);
    const deltaHeader = parseHeader(frames2[1].input);
    assert.equal(deltaHeader.kind, 1, 'delta 帧 kind=1');
    assert.equal(deltaHeader.flags & 0x04, 0x04, 'delta typed flag');
    const r = deltaHeader.r;
    const opCount = r.varint();
    let sawTypedUpsert = false;
    for (let i = 0; i < opCount; i += 1) {
      const op = r.u8();
      if (op === 0x09) {
        r.varint();
        const record = readTypedStyleRecord(r);
        sawTypedUpsert = true;
        assert.equal(record.marker, 0xFF);
        assert.equal(record.schema, 2);
        const rawStyle = child.style;
        const fontStyle = {};
        for (const [key, value] of Object.entries(rawStyle)) if (typeof value === 'string') fontStyle[key] = value;
        assert.equal(record.fontMetricsId, fontSignatureOf(fontStyle).hash32);
      } else if (op === 0x05) { r.varint(); r.varint(); }
      else throw new Error('unexpected delta op in test: ' + op);
    }
    assert.equal(sawTypedUpsert, true, 'delta 必须包含 typed UpsertStyle');
  } finally {
    if (prevV2 === undefined) delete globalThis.__typoraKernelV2; else globalThis.__typoraKernelV2 = prevV2;
    if (prevDisable === undefined) delete globalThis.__typoraDisableTypedCompiledStyle; else globalThis.__typoraDisableTypedCompiledStyle = prevDisable;
  }
});

test('__typoraDisableTypedCompiledStyle=true 回退 legacy StyleRecord，typed/legacy 布局输出逐 bit 一致', async () => {
  const prevV2 = globalThis.__typoraKernelV2;
  const prevDisable = globalThis.__typoraDisableTypedCompiledStyle;
  globalThis.__typoraKernelV2 = true;
  const runSequence = async (disableTyped) => {
    if (disableTyped) globalThis.__typoraDisableTypedCompiledStyle = true;
    else delete globalThis.__typoraDisableTypedCompiledStyle;
    const { kernel, frames } = await freshCaptureKernel({});
    const tree = makeTree();
    const entries = requestFor(tree).nodes;
    const out1 = kernel.layout({ tree: 'seq', viewport: VP, nodes: entries });
    assert.ok(out1 && Array.isArray(out1.nodes));
    const next = JSON.parse(JSON.stringify(entries));
    const card = next.find((entry) => entry.path.includes('/div[1]') && entry.path.split('/').length === 2);
    assert.ok(card);
    card.style = { ...card.style, width: '260px', marginTop: '6px' };
    const out2 = kernel.layoutDelta({ tree: 'seq', viewport: VP, reset: false, remove: [], upsert: [card] });
    assert.ok(out2 && Array.isArray(out2.nodes));
    const parsed = parseFirstFullStyleRecord(frames[0].input);
    return { frames, outputs: [out1, out2].map((o) => o.nodes.map((n) => ({ path: n.path, rect: n.rect, content: n.content, lines: n.lines }))), parsed };
  };
  try {
    const typed = await runSequence(false);
    const legacy = await runSequence(true);
    delete globalThis.__typoraDisableTypedCompiledStyle;
    assert.deepEqual(typed.outputs, legacy.outputs, 'typed 与 legacy 回退输出逐 bit 一致');
    assert.equal(typed.parsed.typed, true);
    assert.equal(typed.parsed.flags & 0x04, 0x04);
    assert.equal(legacy.parsed.typed, false);
    assert.equal(legacy.parsed.flags & 0x04, 0, '回退开关关闭 typed flag');
    assert.ok(legacy.parsed.record.every((entry) => typeof entry.key === 'string'), 'legacy 记录是 key/value 字符串表');
    assert.equal(typed.parsed.record.schema, 2);
    const deltaHeader = parseHeader(typed.frames[1].input);
    assert.equal(deltaHeader.flags & 0x04, 0x04);
    const legacyDeltaHeader = parseHeader(legacy.frames[1].input);
    assert.equal(legacyDeltaHeader.flags & 0x04, 0);
  } finally {
    if (prevV2 === undefined) delete globalThis.__typoraKernelV2; else globalThis.__typoraKernelV2 = prevV2;
    if (prevDisable === undefined) delete globalThis.__typoraDisableTypedCompiledStyle; else globalThis.__typoraDisableTypedCompiledStyle = prevDisable;
  }
});
