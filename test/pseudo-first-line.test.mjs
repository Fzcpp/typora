import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRequest, applyBoxes } from '../src/layout/rust-backend.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(bytes, {});
const api = instance.exports;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function call(fnName, payload) {
  const input = encoder.encode(JSON.stringify(payload));
  const pointer = api.alloc(input.length);
  new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
  const length = api[fnName](pointer, input.length);
  return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
}

// 与 #151 同几何的替身度量：基础 22px/32px（ascent 24），首行 36px/46px（ascent 37）。
const probeCalls = [];
const stubMeasure = (style, text, node, options = {}) => {
  const value = text == null ? '' : String(text);
  const count = Array.from(value).length;
  const first = options && options.styleProbe === true;
  probeCalls.push({ style, first, text: value });
  const ch = first ? 36 : 22;
  const width = count * ch;
  const trimmed = Array.from(value.trim()).length * ch;
  return first
    ? { width, ascent: 34, descent: 8, strutAscent: 37, normalLineHeight: 46, xHeight: 18, trimWidth: trimmed, spaceWidth: 9, lineAscent: 37, lineBoxHeight: 46 }
    : { width, ascent: 21, descent: 6, strutAscent: 22, normalLineHeight: 32, xHeight: 11, trimWidth: trimmed, spaceWidth: 5.5, lineAscent: 24, lineBoxHeight: 32 };
};
const stubAdvances = (style, text, node, options = {}) => Array.from(String(text || '')).map(() => (options && options.styleProbe === true ? 36 : 22));

const node = (tag, style, children = [], textNode = null) => ({
  tagName: tag, tag, style, _children: children, children,
  childNodes: textNode ? [textNode, ...children] : children, text: ''
});
const textOf = (text) => ({ tagName: '#text', tag: '#text', nodeType: 3, text, textContent: text, children: [], childNodes: [], style: {} });

function buildTree(withFirstLine = true) {
  const leadText = textOf('低'.repeat(59));
  const lead = node('p', {
    display: 'block', width: '640px', height: 'auto',
    marginTop: '24px', marginRight: '24px', marginBottom: '24px', marginLeft: '24px',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px',
    boxSizing: 'content-box', fontSize: '22px', lineHeight: '32px', color: 'rgb(143, 163, 184)'
  }, [], leadText);
  if (withFirstLine) {
    lead.firstLineStyle = { fontSize: '36px', lineHeight: '46px', fontWeight: '700', color: 'rgb(255, 159, 67)' };
  }
  const body = node('body', {
    display: 'block', width: '800px',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
    fontSize: '16px'
  }, [lead]);
  return { body, lead, leadText };
}

test('::first-line：首行按首行样式断行并撑起首行行盒，后续行恢复基础样式', () => {
  probeCalls.length = 0;
  const t = buildTree(true);
  const request = buildRequest(t.body, { width: 800, height: 600 }, { measure: stubMeasure, advances: stubAdvances });
  const leadEntry = request.nodes.find((entry) => entry.path === 'body/p[1]');
  assert.ok(leadEntry && leadEntry.firstLine, '请求应带节点首行样式与字体度量');
  assert.equal(leadEntry.firstLine.style.fontSize, '36px');
  assert.equal(leadEntry.firstLine.style.lineHeight, '46px');
  const textEntry = leadEntry.inline.find((entry) => entry.type === 'text' && entry.text.trim());
  assert.ok(textEntry && textEntry.firstLine, '文本段应带首行双度量');
  assert.equal(textEntry.firstLine.width, 59 * 36);
  assert.equal(textEntry.firstLine.advances.length, 59);
  assert.ok(probeCalls.some((callInfo) => callInfo.first && callInfo.text && callInfo.style.fontSize === '36px'), '首行度量应以 styleProbe 量首行样式');

  const response = call('layout_len', request);
  assert.ok(!response.error, response.error);
  applyBoxes(t.body, response);
  assert.deepEqual([t.lead.layout.x, t.lead.layout.y, t.lead.layout.w, t.lead.layout.h], [24, 24, 640, 110]);
  assert.equal(t.lead.lines.length, 3);
  // 17 字 × 36 = 612；首行基线 = 行盒顶 24 + 首行 ascent 37 = 61。
  assert.deepEqual([t.lead.lines[0].start, t.lead.lines[0].end, t.lead.lines[0].x, t.lead.lines[0].width, t.lead.lines[0].baseline], [0, 17, 24, 612, 61]);
  // 后续行 22px：首行高 46 后第二行行盒顶 70，基线 70 + 24 = 94；29 字 × 22 = 638。
  assert.deepEqual([t.lead.lines[1].start, t.lead.lines[1].end, t.lead.lines[1].width, t.lead.lines[1].baseline], [17, 46, 638, 94]);
  assert.deepEqual([t.lead.lines[2].start, t.lead.lines[2].end, t.lead.lines[2].width, t.lead.lines[2].baseline], [46, 59, 286, 126]);
});

test('::first-line：options.firstLineStyleOf 回调与节点字段等价；无首行样式保持原行为', () => {
  const t = buildTree(false);
  const firstStyle = { fontSize: '36px', lineHeight: '46px', fontWeight: '700', color: 'rgb(255, 159, 67)' };
  const request = buildRequest(t.body, { width: 800, height: 600 }, {
    measure: stubMeasure,
    advances: stubAdvances,
    firstLineStyleOf: (target) => (target === t.lead ? firstStyle : null)
  });
  const response = call('layout_len', request);
  assert.ok(!response.error, response.error);
  applyBoxes(t.body, response);
  assert.deepEqual([t.lead.layout.x, t.lead.layout.y, t.lead.layout.w, t.lead.layout.h], [24, 24, 640, 110]);
  assert.equal(t.lead.lines[0].width, 612);
  assert.equal(t.lead.lines[0].baseline, 61);

  const plain = buildTree(false);
  const plainRequest = buildRequest(plain.body, { width: 800, height: 600 }, { measure: stubMeasure, advances: stubAdvances });
  assert.ok(!plainRequest.nodes.some((entry) => entry.firstLine), '无首行样式不发送 firstLine');
  const plainResponse = call('layout_len', plainRequest);
  applyBoxes(plain.body, plainResponse);
  assert.deepEqual([plain.lead.layout.x, plain.lead.layout.y, plain.lead.layout.w, plain.lead.layout.h], [24, 24, 640, 96]);
  assert.equal(plain.lead.lines.length, 3);
  assert.equal(plain.lead.lines[0].end, 29);
  assert.equal(plain.lead.lines[0].baseline, 48);
});
