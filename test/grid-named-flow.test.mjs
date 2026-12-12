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

test('命名线：grid-column-start/end 按名字解析（含同线多名）', () => {
  const boxes = layoutGrid([
    { gridColumnStart: 'main-start', gridColumnEnd: 'side-end' },
    { gridColumnStart: 'side-start' }
  ], {
    gridTemplateColumns: '[main-start] 100px [side-start] 100px [side-end] 100px',
    gridTemplateRows: '50px'
  }, 300, 50);
  assert.deepEqual([boxes[0].x, boxes[0].w], [0, 200], 'main-start → side-end 跨两条轨道');
  assert.deepEqual([boxes[1].x, boxes[1].w], [100, 100], 'side-start 是第二条线');
});

test('命名线：同名线按次序取（name 2 / name -1）', () => {
  const boxes = layoutGrid([
    { gridColumnStart: 'col 2', gridColumnEnd: 'col 3' },
    { gridColumnStart: 'col -1' }
  ], {
    gridTemplateColumns: '[col] 100px [col] 100px [col] 100px',
    gridTemplateRows: '50px'
  }, 300, 50);
  assert.deepEqual([boxes[0].x, boxes[0].w], [100, 100], '第二条到第三条 col 线');
  assert.equal(boxes[1].x, 200, 'col -1 是最后一条 col 线');
});

test('命名线：span <name> 从起点向后找同名线', () => {
  const boxes = layoutGrid([
    { gridColumnStart: '1', gridColumnEnd: 'span c' }
  ], {
    gridTemplateColumns: '[a] 100px [b] 100px [c] 100px',
    gridTemplateRows: '50px'
  }, 300, 50);
  assert.deepEqual([boxes[0].x, boxes[0].w], [0, 200], '从第 1 线 span 到 c 线为止');
});

test('命名线：行轴同样生效', () => {
  const boxes = layoutGrid([
    { height: 'auto', gridRowStart: 'mid', gridRowEnd: 'bottom' }
  ], {
    gridTemplateColumns: '100px',
    gridTemplateRows: '[top] 40px [mid] 60px [bottom]'
  }, 100, 100);
  assert.equal(boxes[0].y, 40, 'mid 线在第一行之后');
  assert.equal(boxes[0].h, 60, 'mid → bottom 跨第二行');
});

test('负数线号从末尾倒数（-1 是最后一条显式线）', () => {
  const boxes = layoutGrid([
    { gridColumnStart: '-3', gridColumnEnd: '-1' }
  ], {
    gridTemplateColumns: '100px 100px 100px',
    gridTemplateRows: '50px'
  }, 300, 50);
  assert.deepEqual([boxes[0].x, boxes[0].w], [100, 200], '-3 到 -1 跨后两条轨道');
});

test('命名线：repeat 里的线名随重复展开', () => {
  const boxes = layoutGrid([
    { gridColumnStart: 'cell 3' }
  ], {
    gridTemplateColumns: 'repeat(3, [cell] 100px)',
    gridTemplateRows: '50px'
  }, 300, 50);
  assert.equal(boxes[0].x, 200, '第三个重复单元前的 cell 线');
});

const layoutNested = (subStyle, subCells, outerStyle, width = 300, height = 120) => {
  const cells = subCells.map((style) => node('div', { width: 'auto', height: '20px', ...style }));
  const sub = node('div', { display: 'grid', ...subStyle }, cells);
  const body = node('body', { width: width + 'px', height: height + 'px', margin: '0px' }, [
    node('div', { display: 'grid', width: width + 'px', ...outerStyle }, [sub])
  ]);
  const response = kernel.layout(buildRequest(body, { width, height }));
  applyBoxes(body, response);
  return { sub: sub.layout, cells: cells.map((cell) => cell.layout) };
};

test('subgrid：列轴继承父轨道尺寸与位置', () => {
  const { sub, cells } = layoutNested(
    { gridColumnStart: '2', gridColumnEnd: '4', gridRowStart: '1', gridTemplateColumns: 'subgrid', gridTemplateRows: '40px' },
    [{}, {}],
    { gridTemplateColumns: '100px 100px 100px', gridTemplateRows: '40px 40px' }
  );
  assert.deepEqual([sub.x, sub.w], [100, 200], '子容器占父第二~三列');
  assert.deepEqual([cells[0].x, cells[0].w], [100, 100]);
  assert.deepEqual([cells[1].x, cells[1].w], [200, 100]);
});

test('subgrid：行轴继承父轨道', () => {
  const { sub, cells } = layoutNested(
    { gridRowStart: '2', gridRowEnd: '4', gridColumnStart: '1', gridTemplateRows: 'subgrid', gridTemplateColumns: '100px' },
    [{ height: 'auto' }, { height: 'auto' }],
    { gridTemplateColumns: '100px', gridTemplateRows: '40px 40px 40px' }
  );
  assert.deepEqual([sub.y, sub.h], [40, 80], '子容器占父第二~三行');
  assert.deepEqual([cells[0].y, cells[0].h], [40, 40]);
  assert.deepEqual([cells[1].y, cells[1].h], [80, 40]);
});

test('subgrid：命名线随切片继承（子项按父线名放置）', () => {
  const { cells } = layoutNested(
    { gridColumnStart: '2', gridColumnEnd: '4', gridRowStart: '1', gridTemplateColumns: 'subgrid', gridTemplateRows: '40px' },
    [{ gridColumnStart: 'c' }],
    { gridTemplateColumns: '[a] 100px [b] 100px [c] 100px', gridTemplateRows: '40px' }
  );
  assert.equal(cells[0].x, 200, 'c 线在子网格内是第二条轨道起点');
});

test('subgrid：双轴同时继承', () => {
  const { cells } = layoutNested(
    {
      gridColumnStart: '2', gridColumnEnd: '4', gridRowStart: '2', gridRowEnd: '4',
      gridTemplateColumns: 'subgrid', gridTemplateRows: 'subgrid'
    },
    [{ gridColumnStart: '2', gridRowStart: '2' }],
    { gridTemplateColumns: '100px 100px 100px', gridTemplateRows: '40px 40px 40px' }
  );
  assert.deepEqual([cells[0].x, cells[0].y], [200, 80], '子网格第二行第二列 = 父第三行第三列起点');
});

test('subgrid：关键字后可附加线名', () => {
  const { cells } = layoutNested(
    { gridColumnStart: '2', gridColumnEnd: '4', gridRowStart: '1', gridTemplateColumns: 'subgrid [first]', gridTemplateRows: '40px' },
    [{ gridColumnStart: 'first' }],
    { gridTemplateColumns: '100px 100px 100px', gridTemplateRows: '40px' }
  );
  assert.equal(cells[0].x, 100, '附加名落在子网格首线');
});

test('buildRequest：display:none 子树发骨架条目供内核补零盒', () => {
  const inner = node('span', {}, []);
  inner.childNodes = [];
  const hidden = node('div', { display: 'none' }, [inner]);
  hidden.childNodes = [inner];
  const body = node('body', {}, [hidden]);
  body.childNodes = [hidden];
  const request = buildRequest(body, { width: 300, height: 80 }, { measure: () => null });
  const byPath = new Map(request.nodes.map((n) => [n.path, n]));
  assert.ok(byPath.has('body/div[1]'), '隐藏根在请求里');
  assert.ok(byPath.has('body/div[1]/span[1]'), '隐藏子代也发骨架: ' + [...byPath.keys()].join(','));
  assert.equal(byPath.get('body/div[1]/span[1]').style.display, 'none');
  const response = kernel.layout(request);
  const span = response.nodes.find((n) => n.path === 'body/div[1]/span[1]');
  assert.ok(span, '内核响应包含隐藏子代盒');
  assert.deepEqual(span.rect, [0, 0, 0, 0]);
});

test('区域名生成隐式命名线（<name>-start / <name>-end 可直接引用）', () => {
  const boxes = layoutGrid([
    { gridColumnStart: 'head-start', gridColumnEnd: 'head-end', gridRowStart: '1', gridRowEnd: '2' },
    { gridColumnStart: 'main', gridRowStart: '2' }
  ], {
    gridTemplateColumns: '100px 100px 100px',
    gridTemplateRows: '40px 40px',
    gridTemplateAreas: '"head head side" "main main side"'
  }, 300, 80);
  assert.deepEqual([boxes[0].x, boxes[0].w], [0, 200], 'head 的两条隐式边线');
  assert.deepEqual([boxes[1].x, boxes[1].y], [0, 40], '区域名本身可作起点线名');
});
