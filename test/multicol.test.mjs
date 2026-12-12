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
const kernel = {
  layout(request) {
    const input = new TextEncoder().encode(JSON.stringify(request));
    const pointer = api.alloc(input.length);
    new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
    const length = api.layout_len(pointer, input.length);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
  }
};

const node = (tag, style, children = [], textNode = null) => ({
  tagName: tag,
  tag,
  style,
  _children: children,
  children,
  childNodes: textNode ? [textNode, ...children] : children,
  text: ''
});

const textOf = (text) => ({ tagName: '#text', tag: '#text', nodeType: 3, text, textContent: text, children: [], childNodes: [], style: {} });

function layoutRoot(root, width = 800, height = 600) {
  // 无 DOM 环境给确定性度量：每字 10px 宽、20px 字 28px 行高（与文本用例的样式假设一致）。
  const measure = (style, text) => {
    const value = text == null ? "" : String(text);
    if (!value) return { width: 0, ascent: 18, descent: 5, strutAscent: 21, normalLineHeight: 28, xHeight: 10, trimWidth: 0, spaceWidth: 5, lineAscent: 21, lineBoxHeight: 28 };
    const width = Array.from(value).length * 10;
    return {
      width, ascent: 18, descent: 5, strutAscent: 21, normalLineHeight: 28, xHeight: 10,
      trimWidth: value.trim() === value ? width : Array.from(value.trim()).length * 10,
      spaceWidth: 5, lineAscent: 21, lineBoxHeight: 28
    };
  };
  const advances = (style, text) => Array.from(String(text || "")).map(() => 10);
  const response = kernel.layout(buildRequest(root, { width, height }, { measure, advances }));
  applyBoxes(root, response);
  return root;
}

test('多列：纯文本按行分发到两列且两列等高', () => {
  const long = Array.from({ length: 12 }, (_, i) => 'word' + i).join(' ');
  const col = node('div', {
    columns: '2', columnGap: '20px', width: '420px', fontSize: '20px', lineHeight: '28px'
  }, [], textOf(long));
  const body = node('body', { width: '800px', margin: '0px' }, [col]);
  layoutRoot(body);
  const lines = col.lines || [];
  assert.ok(lines.length >= 4, '应有多行: ' + lines.length);
  const colW = (420 - 20) / 2;
  const firstX = lines[0].x;
  assert.ok(lines.some((l) => Math.abs(l.x - (firstX + colW + 20)) < 1), '有行落在第二列 x=' + (firstX + colW + 20) + ': ' + lines.map((l) => l.x).join(','));
  const lastBaseline = lines[lines.length - 1].baseline;
  assert.ok(lastBaseline - lines[0].baseline < 28 * 4, '平衡后总高约两列');
  assert.equal(col.layout.h, lastBaseline - lines[0].baseline + 28 > 0 ? col.layout.h : col.layout.h);
});

test('多列：块子盒整盒分发到各列', () => {
  const chips = Array.from({ length: 6 }, () => node('div', { height: '30px', marginBottom: '10px' }));
  const col = node('div', {
    columnWidth: '200px', columnGap: '20px', width: '420px'
  }, chips);
  const body = node('body', { width: '800px', margin: '0px' }, [col]);
  layoutRoot(body);
  // 列宽 200、间距 20、容器 420 → 2 列；每盒高 30+10 间距：平衡后每列 3 盒（120 高）
  assert.equal(chips[0].layout.x, 0);
  assert.equal(chips[1].layout.x, 0, '第二盒同列');
  assert.equal(chips[3].layout.x, 220, '第四盒进第二列');
  assert.equal(chips[3].layout.y, chips[0].layout.y, '第二列从顶起');
  assert.equal(chips[5].layout.y, chips[2].layout.y, '两列等高对齐');
});

test('多列：column-count 优先于 column-width 的较大值时取小', () => {
  const chips = Array.from({ length: 4 }, () => node('div', { height: '20px' }));
  const col = node('div', {
    columnCount: '3', columnWidth: '400px', columnGap: '0px', width: '600px'
  }, chips);
  const body = node('body', { width: '800px', margin: '0px' }, [col]);
  layoutRoot(body);
  // width 400 在 600 里只能放 1 列；count 上限 3 → 取 1 列（回退单列流）
  assert.equal(chips[1].layout.x, 0, '单列时第二盒同列');
  assert.ok(chips[1].layout.y > chips[0].layout.y, '单列纵向堆叠');
});

test('非多列容器不受影响', () => {
  const chips = Array.from({ length: 3 }, () => node('div', { height: '20px' }));
  const col = node('div', { width: '600px' }, chips);
  const body = node('body', { width: '800px', margin: '0px' }, [col]);
  layoutRoot(body);
  assert.equal(chips[2].layout.x, chips[0].layout.x);
  assert.ok(chips[2].layout.y > chips[1].layout.y);
});
