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
const measure = () => ({
  width: 0, ascent: 0, descent: 0, strutAscent: 0, normalLineHeight: 0,
  xHeight: 0, trimWidth: 0, spaceWidth: 0
});
const advances = () => [];
const node = (tag, style, children = [], id = '') => ({
  tagName: tag, tag, id, style, _children: children, children, childNodes: children, text: ''
});
const panelStyle = () => ({
  display: 'block', boxSizing: 'border-box', width: '280px', height: '180px',
  marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
  paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
  borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px'
});
const glassStyle = () => ({
  display: 'block', width: '240px', height: '132px',
  marginTop: '12px', marginRight: '0px', marginBottom: '0px', marginLeft: '12px',
  paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
  borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px'
});

function buildFixture() {
  const baselineGlass = node('div', glassStyle());
  const baseline = node('div', panelStyle(), [baselineGlass]);
  const opacityPanelGlass = node('div', glassStyle());
  const opacityPanel = node('div', panelStyle(), [opacityPanelGlass]);
  const wrapOpacity = node('div', {
    display: 'block', opacity: '0.55',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px'
  }, [opacityPanel]);
  const roundedGlass = node('div', glassStyle());
  const rounded = node('div', { ...panelStyle(), overflow: 'hidden' }, [roundedGlass]);
  const transformGlass = node('div', glassStyle());
  const transformPanel = node('div', panelStyle(), [transformGlass]);
  const wrapTransform = node('div', {
    display: 'block', transform: 'matrix(1, 0, 0, 1, 48, 32)',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px'
  }, [transformPanel]);
  const board = node('div', {
    display: 'flex', flexWrap: 'wrap', flexDirection: 'row',
    columnGap: '16px', rowGap: '16px', gap: '16px',
    paddingTop: '16px', paddingRight: '16px', paddingBottom: '16px', paddingLeft: '16px',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px'
  }, [baseline, wrapOpacity, rounded, wrapTransform]);
  const body = node('body', {
    display: 'block', width: '800px',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px'
  }, [board]);
  return { body, board, baseline, baselineGlass, wrapOpacity, opacityPanel, opacityPanelGlass, rounded, roundedGlass, wrapTransform, transformPanel, transformGlass };
}

const box = (n) => [n.layout.x, n.layout.y, n.layout.w, n.layout.h];

test('flex item 建立 BFC：子盒 margin-top 不穿出，opacity/transform 包裹高度包含折叠后的间距', () => {
  const t = buildFixture();
  const response = call('layout_len', buildRequest(t.body, { width: 800, height: 600 }, { measure, advances }));
  assert.ok(!response.error, response.error);
  applyBoxes(t.body, response);

  // baseline：.panel 是 board(flex) 的直接 flex item，glass 的 margin-top:12 留在 panel 内。
  assert.deepEqual(box(t.baseline), [16, 16, 280, 180]);
  assert.deepEqual(box(t.baselineGlass), [28, 28, 240, 132]);

  // wrap-opacity：wrapper 也是 flex item（BFC）；panel 与 glass 的 margin 折叠在 wrapper 内，
  // panel 下移 12 且 height 包含这 12（180 -> 192），glass 与 panel 顶边对齐。
  assert.deepEqual(box(t.wrapOpacity), [312, 16, 280, 192]);
  assert.deepEqual(box(t.opacityPanel), [312, 28, 280, 180]);
  assert.deepEqual(box(t.opacityPanelGlass), [324, 28, 240, 132]);

  // 第二行 y = 16 + 192(row1) + 16(row gap) = 224；rounded 面板 overflow:hidden 同样不穿出。
  assert.deepEqual(box(t.rounded), [16, 224, 280, 180]);
  assert.deepEqual(box(t.roundedGlass), [28, 236, 240, 132]);

  // wrap-transform 同样是 flex item：未变换盒高度 192（transform 只影响绘制，不改流内几何）。
  assert.deepEqual(box(t.wrapTransform), [312, 224, 280, 192]);
  assert.deepEqual(box(t.transformPanel), [312, 236, 280, 180]);
  assert.deepEqual(box(t.transformGlass), [324, 236, 240, 132]);

  assert.deepEqual(box(t.board), [0, 0, 800, 432]);
});

test('flex 交叉轴 auto margin 优先于 align-self：列向双 auto 居中，行向单 auto 靠端（PAT-16）', () => {
  const crown = node('div', {
    width: '46px', height: '34px',
    marginTop: '0px', marginRight: 'auto', marginBottom: '2px', marginLeft: 'auto'
  });
  const modal = node('div', {
    display: 'flex', flexDirection: 'column', alignItems: 'stretch',
    width: '300px', height: '200px',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px'
  }, [crown]);

  const autoBoth = node('div', {
    width: '40px', height: '20px', marginTop: 'auto', marginRight: '0px', marginBottom: 'auto', marginLeft: '0px',
    alignSelf: 'flex-start'
  });
  const autoLead = node('div', {
    width: '40px', height: '20px', marginTop: 'auto', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
    alignSelf: 'center'
  });
  const autoTrail = node('div', {
    width: '40px', height: '20px', marginTop: '0px', marginRight: '0px', marginBottom: 'auto', marginLeft: '0px',
    alignSelf: 'flex-end'
  });
  const row = node('div', {
    display: 'flex', flexDirection: 'row', alignItems: 'flex-start',
    width: '300px', height: '80px',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px',
    borderTopWidth: '0px', borderRightWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px'
  }, [autoBoth, autoLead, autoTrail]);

  const body = node('body', {
    display: 'block', width: '800px',
    marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px',
    paddingTop: '0px', paddingRight: '0px', paddingBottom: '0px', paddingLeft: '0px'
  }, [modal, row]);
  const response = call('layout_len', buildRequest(body, { width: 800, height: 600 }, { measure, advances }));
  assert.ok(!response.error, response.error);
  applyBoxes(body, response);

  // 列向 flex：.modal-card::before 形状（46x34、margin:0 auto 2px、容器默认 stretch）→ 水平居中 (300-46)/2=127
  assert.deepEqual(box(crown), [127, 0, 46, 34]);
  // 行向 flex（容器 y=200，高 80/项高 20，剩余 60）：双 auto 居中 → y=230；仅 lead auto 推到底 → y=260；
  // 仅 trail auto 仍压过 align-self:flex-end → 贴顶 y=200
  assert.deepEqual(box(autoBoth), [0, 230, 40, 20]);
  assert.deepEqual(box(autoLead), [40, 260, 40, 20]);
  assert.deepEqual(box(autoTrail), [80, 200, 40, 20]);
});

