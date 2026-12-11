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

const layoutGrid = (cellStyles, gridStyle, width = 400, height = 200) => {
  const cells = cellStyles.map((style) => node('div', { width: 'auto', height: '20px', ...style }));
  const body = node('body', { width: width + 'px', height: height + 'px', margin: '0px' }, [
    node('div', { display: 'grid', width: width + 'px', ...gridStyle }, cells)
  ]);
  const response = kernel.layout(buildRequest(body, { width, height }));
  applyBoxes(body, response);
  return cells.map((cell) => cell.layout);
};

test('grid-template-areas / grid-area 命名区域', () => {
  const boxes = layoutGrid([
    { gridArea: 'head' }, { gridArea: 'main' }, { gridArea: 'side' }
  ], {
    gridTemplateColumns: '100px 100px 100px',
    gridTemplateRows: '40px 40px',
    gridTemplateAreas: '"head head side" "main main side"'
  }, 300, 80);
  assert.deepEqual([boxes[0].x, boxes[0].y], [0, 0]);
  assert.equal(boxes[0].w, 200);
  assert.deepEqual([boxes[1].x, boxes[1].y], [0, 40]);
  assert.equal(boxes[1].w, 200);
  assert.deepEqual([boxes[2].x, boxes[2].y], [200, 0]);
  assert.equal(boxes[2].w, 100);
});

test('grid-auto-flow: column 按列优先放置', () => {
  const boxes = layoutGrid(Array.from({ length: 5 }, () => ({})), {
    gridTemplateColumns: '100px 100px',
    columnGap: '8px',
    gridAutoFlow: 'column'
  }, 400, 120);
  assert.equal(boxes.every((box) => box.y === 0), true, '无显式行时全部在第 1 行');
  assert.equal(boxes[0].x, 0);
  assert.equal(boxes[1].x, 108);
  assert.ok(boxes[2].x >= 216);
});

test('grid-auto-flow: row dense 回填洞', () => {
  const boxes = layoutGrid([
    { gridColumnStart: '2', gridRowStart: '1' },
    { gridColumnStart: 'span 2' },
    {}
  ], {
    gridTemplateColumns: '100px 100px 100px',
    gridAutoFlow: 'row dense'
  }, 300, 120);
  assert.equal(boxes[0].x, 100, '显式项在第二列');
  assert.equal(boxes[1].y, 20, 'span 2 项放不进第 1 行，落到第 2 行');
  assert.deepEqual([boxes[2].x, boxes[2].y], [0, 0], 'dense 把最后一项回填到左上洞');
});


test('justify-self / align-self 覆盖容器的 place-items', () => {
  const boxes = layoutGrid([{ width: '20px', height: '20px', justifySelf: 'end', alignSelf: 'start' }], {
    gridTemplateColumns: '100px 100px 100px',
    gridTemplateRows: '50px',
    justifyItems: 'center',
    alignItems: 'center'
  }, 300, 50);
  assert.equal(boxes[0].x, 80, '列内靠右');
  assert.equal(boxes[0].y, 0, '行内靠上');
});
