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

const node = (tag, style, children = []) => ({
  tagName: tag,
  tag,
  style,
  _children: children,
  children,
  text: ''
});

const grid = (template, count, extra = {}) => {
  const height = extra.cellHeight === null ? null : (extra.cellHeight || '56px');
  const cells = Array.from({ length: count }, () => node('div', { width: 'auto', ...(height ? { height } : {}) }));
  const body = node('body', { width: '752px', height: '400px', margin: '0px' }, [
    node('div', {
      display: 'grid',
      width: '752px',
      gridTemplateColumns: template,
      columnGap: '8px',
      ...(extra.gridStyle || {})
    }, cells)
  ]);
  const response = kernel.layout(buildRequest(body, { width: 752, height: 400 }));
  applyBoxes(body, response);
  return cells.map((cell) => cell.layout);
};

// 判据直接喂 authored CSS，而不是 Chrome 展开后的 computedStyle：
// 判定集的 runtime-layout 读的是展开轨道，真实引擎拿到的却是 `repeat(auto-fill...)`。
test('repeat(auto-fill, minmax()) 按可用宽算轨道数', () => {
  const boxes = grid('repeat(auto-fill, minmax(90px, 1fr))', 8);
  // (752 + 8) / (90 + 8) = 7.75 → 7 列；每列 (752 - 6*8) / 7 = 100.571
  assert.equal(boxes[0].y, 0);
  assert.equal(boxes[6].y, 0, '第 7 个仍在第一行');
  assert.equal(boxes[7].y, 56, '第 8 个换到第二行');
  assert.ok(Math.abs(boxes[0].w - 100.571) < 0.05, '列宽应由 fr 分完剩余空间');
  assert.ok(Math.abs(boxes[1].x - 108.571) < 0.05);
});

test('repeat(auto-fit, minmax()) 会塌缩未使用的尾部轨道', () => {
  const boxes = grid('repeat(auto-fit, minmax(90px, 1fr))', 3);
  // 3 项占满 3 条轨道：每列 (752 - 2*8) / 3 = 245.333
  assert.ok(Math.abs(boxes[0].w - 245.333) < 0.05, `实际 ${boxes[0].w}`);
  assert.ok(Math.abs(boxes[1].x - 253.333) < 0.05, `实际 ${boxes[1].x}`);
  assert.equal(boxes[2].y, 0);
});


test('grid-auto-rows 决定隐式行高', () => {
  const boxes = grid('repeat(2, 1fr)', 4, { cellHeight: null, gridStyle: { gridAutoRows: '56px' } });
  assert.equal(boxes[0].y, 0);
  assert.equal(boxes[2].y, 56, "第二行应 56px");
  assert.equal(boxes[2].h, 56);
});

test('align-content:center 让定高 grid 的三条 auto 轨道整体居中，而不是拉伸填满', () => {
  const cells = [0, 1, 2].map(() => node('div', { width: 'auto', height: '60px' }));
  const body = node('body', { width: '300px', height: '300px', margin: '0px' }, [
    node('div', {
      display: 'grid', width: '300px', height: '300px',
      gridTemplateRows: 'auto auto auto', rowGap: '8px', alignContent: 'center'
    }, cells)
  ]);
  const response = kernel.layout(buildRequest(body, { width: 300, height: 300 }));
  applyBoxes(body, response);
  // 内容 3×60 + 2×8 = 196，容器 300 → 剩余 104，居中偏移 52（PAT-22：原实现丢了 alignContent 按 stretch 拉伸）
  assert.equal(cells[0].layout.y, 52);
  assert.equal(cells[1].layout.y, 120);
  assert.equal(cells[2].layout.y, 188);
  assert.equal(cells[0].layout.h, 60);
});
