import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRequest, applyBoxes } from '../src/layout/rust-backend.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(bytes, {});
const api = instance.exports;
const kernel = createWasmKernel(api);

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

// ---- N1/N2 #208/#209 回归（真实 dist wasm + LK2 布局）----
const n12Node = (tag, style, children = [], text = '') => {
  const kids = text ? [{ tagName: '#text', tag: '#text', nodeType: 3, text, style: {}, _children: [], children: [] }] : children;
  return { tagName: tag, tag, style, _children: kids, children: kids, text };
};
const n12Pad = (t, r, b, l) => ({ paddingTop: t, paddingRight: r, paddingBottom: b, paddingLeft: l });
const n12Mar = (t, r, b, l) => ({ marginTop: t, marginRight: r, marginBottom: b, marginLeft: l });
// 确定性字体度量桩：CJK 按 fontSize 全宽、ASCII 按 0.55*fontSize（中文 12px 字号下 43 字在 236px 宽恰折 3 行 54px 高）。
const n12Measure = (style, text) => {
  const fs = Number.parseFloat(String(style.fontSize || '16px')) || 16;
  const rawLh = String(style.lineHeight || '24px');
  const lh = rawLh.endsWith('px') ? Number.parseFloat(rawLh) : (Number.parseFloat(rawLh) || 1.5) * fs;
  const str = String(text || '');
  const adv = Array.from(str).map((ch) => (ch.charCodeAt(0) > 255 ? fs : fs * 0.55));
  const w = adv.reduce((a, b) => a + b, 0);
  return { width: w, height: str ? lh : 0, lineHeight: lh, normalLineHeight: lh, ascent: lh * 0.8, descent: lh * 0.2, trimWidth: w, advances: adv };
};
const n12Advances = (style, text) => n12Measure(style, text).advances;

function n12Build208(rowsTemplate = 'minmax(10rem,1fr) auto', lobbyHeight = '756px') {
  const mkCol = () => n12Node('div', { display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: '12px', rowGap: '12px' }, [
    n12Node('div', { height: '200px' }), n12Node('div', { height: '150px' })
  ]);
  const body = n12Node('body', { width: '768px', height: '600px', ...n12Mar(0, 0, 0, 0), ...n12Pad(16, 16, 16, 16), fontSize: '16px', lineHeight: '24px' }, [
    n12Node('div', {
      height: lobbyHeight, boxSizing: 'border-box', ...n12Pad(14, 14, 14, 14), display: 'grid',
      gridTemplateRows: rowsTemplate, gridTemplateColumns: '1fr 1fr', rowGap: '18px', overflow: 'hidden'
    }, [
      n12Node('div', { gridRowStart: '1', gridColumnStart: '1', gridColumnEnd: '-1' }, [n12Node('div', { display: 'none', height: '0px' })]),
      mkCol(), mkCol()
    ])
  ]);
  const response = kernel.layout(buildRequest(body, { width: 800, height: 600 }, { measure: n12Measure, advances: n12Advances }));
  applyBoxes(body, response);
  const lob = body.children[0];
  return { row1: lob.children[0].layout, colA: lob.children[1].layout, panelA: lob.children[1].children[0].layout };
}

test('N1/N2 #208 minmax(10rem,1fr) auto 行：Fr 剩余分配 + 10rem 下限 → row1=348、colA=362、panelA y=396', () => {
  const r = n12Build208();
  assert.ok(Math.abs(r.row1.h - 348) < 1, `row1 h=${r.row1.h}，期望 348`);
  assert.ok(Math.abs(r.colA.h - 362) < 1, `colA h=${r.colA.h}，期望 362`);
  assert.ok(Math.abs(r.panelA.y - 396) < 1, `panelA y=${r.panelA.y}，期望 396`);
});

test('N1/N2 minmax min 下限在 fr 份额不足时兜底（row1 >= 160px），且普通 1fr auto 行也正确分配剩余', () => {
  // 容器 756 border-box 内容高 728，gap 18；Auto 行 362 → 当容器高度 300 时 leftover = 300-28-18-362 < 0 → min 160 下限
  const rMin = n12Build208('minmax(10rem,1fr) auto', '300px');
  assert.ok(rMin.row1.h >= 160 - 0.01, `minmax 下限应 >=160，实际 ${rMin.row1.h}`);

  // 纯 1fr auto 固定高 400px、auto 行高 100 → 1fr 分得 300
  const item = n12Node('div', { height: '100px' });
  const body = n12Node('body', { width: '400px', height: '400px', ...n12Mar(0, 0, 0, 0), ...n12Pad(0, 0, 0, 0) }, [
    n12Node('div', { display: 'grid', width: '400px', height: '400px', gridTemplateRows: '1fr auto', gridTemplateColumns: '200px' }, [
      n12Node('div', {}), n12Node('div', { height: '100px' })
    ])
  ]);
  void item;
  const resp = kernel.layout(buildRequest(body, { width: 400, height: 400 }));
  applyBoxes(body, resp);
  const kids = body.children[0].children;
  assert.ok(Math.abs(kids[0].layout.h - 300) < 1, `1fr 行应得 300，实际 ${kids[0].layout.h}`);
  assert.ok(Math.abs(kids[1].layout.h - 100) < 1, `auto 行保持内容高 100，实际 ${kids[1].layout.h}`);
});

test('N1/N2 #209 隐式 Auto 列超出定宽容器时负向收缩到 304，<p> 宽 236 折 3 行 right=306', () => {
  const pText = '第一步说明文字内容填充到足够长以触发换行续行继续填充更多文字使行宽超出容器达到三行高度';
  const body = n12Node('body', { boxSizing: 'content-box', width: '800px', height: '600px', ...n12Mar(0, 0, 0, 0), ...n12Pad(16, 16, 16, 16), fontSize: '16px', lineHeight: '24px' }, [
    n12Node('div', { boxSizing: 'content-box', width: '304px', display: 'grid' }, [
      n12Node('div', { boxSizing: 'content-box', display: 'flex', alignItems: 'center', gap: '12px', columnGap: '12px', ...n12Pad(12, 14, 12, 14), minWidth: 'auto' }, [
        n12Node('span', { boxSizing: 'content-box', flexGrow: '0', flexShrink: '0', flexBasis: '28px', height: '28px', minWidth: 'auto' }, [], '1'),
        n12Node('div', { boxSizing: 'content-box', flexGrow: '0', flexShrink: '1', flexBasis: 'auto', minWidth: 'auto' }, [
          n12Node('div', { boxSizing: 'content-box', height: '300px' }),
          n12Node('p', { boxSizing: 'content-box', ...n12Mar('3px', '0px', '0px', '0px'), fontSize: '12px', lineHeight: '18px' }, [], pText)
        ])
      ])
    ])
  ]);
  const response = kernel.layout(buildRequest(body, { width: 800, height: 600 }, { measure: n12Measure, advances: n12Advances }));
  applyBoxes(body, response);
  const step = body.children[0].children[0].layout;
  const p = body.children[0].children[0].children[1].children[1].layout;
  assert.ok(Math.abs(step.w - 304) < 1, `step w=${step.w}，期望 304`);
  assert.ok(Math.abs(p.w - 236) < 1, `p w=${p.w}，期望 236`);
  assert.ok(p.h >= 48, `p h=${p.h}，期望折行 >=48（Chrome 54）`);
  assert.ok(Math.abs((p.x + p.w) - 306) < 1, `p right=${p.x + p.w}，期望 306`);
});

test('N1/N2 Auto 列收缩边界：显式 Fixed 列不被收缩、容器宽 auto（cw<=0）不误收缩', () => {
  // Fixed 400px 列在 304 定宽容器内保持 400px（Chrome 固定轨道不被压小）
  const body = n12Node('body', { width: '600px', ...n12Mar(0, 0, 0, 0), ...n12Pad(0, 0, 0, 0) }, [
    n12Node('div', { display: 'grid', width: '304px', gridTemplateColumns: '400px' }, [
      n12Node('div', { height: '40px' })
    ])
  ]);
  const resp = kernel.layout(buildRequest(body, { width: 600, height: 600 }));
  applyBoxes(body, resp);
  assert.ok(Math.abs(body.children[0].children[0].layout.w - 400) < 0.5, `Fixed 列宽应保持 400，实际 ${body.children[0].children[0].layout.w}`);

  // 显式 width:300px Auto 列在 304 容器内不超出时不收缩、不加宽逻辑保持原样
  const body2 = n12Node('body', { width: '600px', ...n12Mar(0, 0, 0, 0), ...n12Pad(0, 0, 0, 0) }, [
    n12Node('div', { display: 'grid', width: '304px', gridTemplateColumns: 'auto' }, [
      n12Node('div', { width: '250px', height: '40px' })
    ])
  ]);
  const resp2 = kernel.layout(buildRequest(body2, { width: 600, height: 600 }));
  applyBoxes(body2, resp2);
  assert.ok(body2.children[0].children[0].layout.w >= 250 - 0.5, `未超宽 Auto 列不得负向收缩，实际 ${body2.children[0].children[0].layout.w}`);
});


// ---- #212 Grid 行向 Auto 负向收缩（Chrome 最小夹具实测规则）回归 ----
const r212Child = (innerHs, minH, flexCol = false) => n12Node('div', {
  ...(flexCol ? { display: 'flex', flexDirection: 'column', justifyContent: 'center' } : {}),
  ...(minH !== undefined ? { minHeight: minH } : {})
}, innerHs.map((h) => n12Node('div', { height: h + 'px', ...(flexCol ? { flexShrink: 0 } : {}) })));

function r212Run({ h, rowsT, kids, gap = '10px', w = '300px', extraGrid = {} }) {
  const gStyle = { display: 'grid', width: w, rowGap: gap, gridTemplateRows: rowsT, ...extraGrid };
  if (h !== null) gStyle.height = h;
  const body = n12Node('body', { margin: '0px', width: '500px', height: '900px' }, [n12Node('div', gStyle, kids)]);
  const resp = kernel.layout(buildRequest(body, { width: 500, height: 900 }));
  applyBoxes(body, resp);
  const g = body.children[0];
  return { containerH: g.layout.h, boxes: kids.map((k) => k.layout), trackHs: kids.map((k) => k.layout.h) };
}

test('#212 行向 Auto 水填充：两 min-height:0 auto 行不等内容在定高容器内收缩为相等轨道且总轨道+gap=容器高，minmax min 不被侵吞', () => {
  // Chrome V1：min-height:0、内容 300/250、容器 400、gap 10 → 195/195（非按超额比例）
  const r1 = r212Run({ h: '400px', rowsT: 'auto auto', kids: [r212Child([300], '0px'), r212Child([250], '0px')] });
  assert.ok(Math.abs(r1.trackHs[0] - 195) < 0.5 && Math.abs(r1.trackHs[1] - 195) < 0.5, 'V1 应均分 195/195，实际 ' + r1.trackHs.join(','));
  assert.ok(Math.abs(r1.trackHs[0] + r1.trackHs[1] + 10 - r1.containerH) < 0.5, '总轨道+gap 恰好装满容器高');

  // Chrome V2 上限饱和重分配：内容 300/100、budget 380 → 280/100（小 cap 先到顶，余量全给大 cap）
  const r2 = r212Run({ h: '390px', rowsT: 'auto auto', kids: [r212Child([300], '0px'), r212Child([100], '0px')] });
  assert.ok(Math.abs(r2.trackHs[0] - 280) < 0.5 && Math.abs(r2.trackHs[1] - 100) < 0.5, 'V2 应得 280/100，实际 ' + r2.trackHs.join(','));

  // Boxhead 形态：minmax(9rem,1fr) auto auto + min-height:0 flex 列项，容器内容高 608.5、root 13.504 → min 9rem 不被侵吞、两 auto 行相等
  const body = n12Node('body', { margin: '0px', fontSize: '13.504px', width: '390px', height: '844px' }, [
    n12Node('div', { display: 'grid', width: '390px', height: '608.5px', boxSizing: 'content-box', fontSize: '13.504px', rowGap: '12.153px', gridTemplateRows: 'minmax(121.536px, 1fr) auto auto' }, [
      n12Node('div', {}),
      r212Child([180, 120.89], '0px', true),
      r212Child([150, 99.51], '0px', true)
    ])
  ]);
  const resp = kernel.layout(buildRequest(body, { width: 390, height: 844 }));
  applyBoxes(body, resp);
  const lob = body.children[0];
  const hs = lob.children.map((k) => k.layout.h);
  assert.ok(hs[0] >= 9 * 13.504 - 0.5, 'minmax 9rem 下限不被侵吞，实际 row0=' + hs[0]);
  assert.ok(Math.abs(hs[1] - hs[2]) < 0.5, '两 auto 行应相等，实际 ' + hs[1] + ' vs ' + hs[2]);
  assert.ok(Math.abs(hs[1] - 231.329) < 1.0, '两 auto 行应接近 Chrome 231.328，实际 ' + hs[1]);
  assert.ok(Math.abs(hs[0] + hs[1] + hs[2] + 2 * 12.153 - 608.5) < 1.0, '轨道+gap 应装满内容盒高');
});

test('#212 min-height 下限不破、自动 min-height:auto 下限保持、Fixed 行不被收缩、非定高容器不收缩、容器加高恢复', () => {
  // Chrome M3：显式 min-height 140/180 为下限，从下限等量 +35 → 175/215
  const rMin = r212Run({ h: '400px', rowsT: 'auto auto', kids: [r212Child([300], '140px'), r212Child([250], '180px')] });
  assert.ok(Math.abs(rMin.trackHs[0] - 175) < 0.5 && Math.abs(rMin.trackHs[1] - 215) < 0.5, 'M3 下限水填充应 175/215，实际 ' + rMin.trackHs.join(','));

  // Chrome M1：普通块 auto min-height 下限为内容高 300/250，总和超预算时保持下限不跌破
  const rFloor = r212Run({ h: '400px', rowsT: 'auto auto', kids: [r212Child([300]), r212Child([250])] });
  assert.ok(Math.abs(rFloor.trackHs[0] - 300) < 0.5 && Math.abs(rFloor.trackHs[1] - 250) < 0.5, 'M1 下限不破应保持 300/250，实际 ' + rFloor.trackHs.join(','));

  // 非定高容器（height:auto）不触发收缩
  const rAuto = r212Run({ h: null, rowsT: 'auto auto', kids: [r212Child([300], '0px'), r212Child([250], '0px')] });
  assert.ok(rAuto.trackHs[0] >= 300 - 0.5 && rAuto.trackHs[1] >= 250 - 0.5, 'height:auto 非定高容器不收缩');

  // Fixed 行不被收缩
  const rFixed = r212Run({ h: '400px', rowsT: '200px auto auto', kids: [r212Child([200]), r212Child([250], '0px'), r212Child([250], '0px')] });
  assert.ok(Math.abs(rFixed.trackHs[0] - 200) < 0.5, 'Fixed 行 200px 必须保持');

  // 容器加高无溢出时恢复自然内容高度（不被收缩）
  const rTall = r212Run({ h: '900px', rowsT: 'auto auto', kids: [r212Child([300], '0px'), r212Child([250], '0px')] });
  assert.ok(rTall.trackHs[0] >= 300 - 0.5 && rTall.trackHs[1] >= 250 - 0.5, '容器加高恢复自然行高');
});
