import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareSvgMarkup, svgIntrinsicOf, svgMarkupOf, svgStyleTextOf, svgRasterMarkup } from '../src/page/svg-markup.js';
import { buildRequest, applyBoxes } from '../src/layout/rust-backend.js';

test('svgRasterMarkup：runtime 表 svg outerHTML 按布局框 2× 栅格并保留子图形 fill', () => {
  const raw = '<svg viewBox="0 0 64 64"><path d="M8 46h48l-2.4-27-10 10-4.6-21-7 17-7-17-4.6 21-10-10L8 46Z" fill="#f4c44d"/><rect x="7" y="48" width="50" height="8" rx="2" fill="#a87223"/></svg>';
  const out = svgRasterMarkup(raw, { color: 'rgb(232, 238, 246)' }, [40, 40, 50, 50], 2);
  assert.equal(out.width, 100);
  assert.equal(out.height, 100);
  assert.match(out.markup, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out.markup, /width="100"/);
  assert.match(out.markup, /height="100"/);
  assert.match(out.markup, /viewBox="0 0 64 64"/);
  assert.match(out.markup, /fill="#f4c44d"/);
  assert.match(out.markup, /fill="#a87223"/);
  assert.equal(svgRasterMarkup('', {}, [0, 0, 50, 50]), null);
});

test('prepareSvgMarkup：补 xmlns 并改写 width/height', () => {
  const out = prepareSvgMarkup('<svg viewBox="0 0 24 24"><rect width="24" height="24"/></svg>', { width: 48, height: 48, color: '#000' });
  assert.match(out, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(out, /width="48"/);
  assert.match(out, /height="48"/);
  assert.match(out, /viewBox="0 0 24 24"/);
});

test('prepareSvgMarkup：已有的 xmlns/width 不重复也不被破坏顺序', () => {
  const out = prepareSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle r="4"/></svg>', { width: 20, height: 30, color: '#000' });
  assert.equal((out.match(/xmlns=/g) || []).length, 1);
  assert.match(out, /width="20"/);
  assert.match(out, /height="30"/);
  assert.doesNotMatch(out, /width="10"/);
});

test('prepareSvgMarkup：currentColor 换成本元素颜色（含大小写变体）', () => {
  const out = prepareSvgMarkup('<svg><rect fill="currentColor"/><rect fill="CURRENTCOLOR"/></svg>', { width: 10, height: 10, color: '#ff9f43' });
  assert.doesNotMatch(out, /currentcolor/i);
  assert.equal((out.match(/#ff9f43/g) || []).length, 2);
  const fallback = prepareSvgMarkup('<svg><rect fill="currentColor"/></svg>', { width: 10, height: 10, color: 'currentColor' });
  assert.match(fallback, /fill="#000"/);
});

test('svgIntrinsicOf：属性 → viewBox → 默认', () => {
  assert.deepEqual(svgIntrinsicOf({ width: '48', height: '32' }), { width: 48, height: 32 });
  assert.deepEqual(svgIntrinsicOf({ viewBox: '0 0 24 18' }), { width: 24, height: 18 });
  assert.deepEqual(svgIntrinsicOf({ viewbox: '4 2 10 10', width: '100%' }), { width: 10, height: 10 });
  assert.deepEqual(svgIntrinsicOf({}), { width: 300, height: 150 });
  assert.deepEqual(svgIntrinsicOf({ width: '48' }), { width: 48, height: 150 });
});

const fakeNode = (tag, attrs = {}, children = []) => ({
  tagName: tag.toUpperCase(),
  tag,
  attrs,
  children,
  childNodes: children,
  nodeType: 1,
  textContent: ''
});

test('svgMarkupOf：运行时子树序列化复原驼峰标签并注回计算样式', () => {
  const path = fakeNode('path', { d: 'M0 0L10 10', class: 'arrow' });
  const gradient = fakeNode('lineargradient', { id: 'g1', gradientunits: 'userSpaceOnUse' });
  const svg = fakeNode('svg', { viewbox: '0 0 10 10' }, [gradient, path]);
  const styleOf = (node) => (node === path ? { fill: '#3ec6ff', stroke: 'none' } : {});
  const out = svgMarkupOf(svg, { color: '#111111' }, styleOf, { width: 20, height: 20 });
  assert.match(out, /<svg[^>]*viewBox="0 0 10 10"/);
  assert.match(out, /<linearGradient id="g1" gradientUnits="userSpaceOnUse"\/>/);
  assert.match(out, /<path d="M0 0L10 10" class="arrow" fill="#3ec6ff" stroke="none"\/>/);
  assert.match(out, /width="20"/);
});

test('svgMarkupOf：已有 fill 属性时不被计算样式覆盖', () => {
  const rect = fakeNode('rect', { fill: '#a6e15c', width: '5', height: '5' });
  const svg = fakeNode('svg', {}, [rect]);
  const styleOf = () => ({ fill: '#ff0000' });
  const out = svgMarkupOf(svg, { color: '#000' }, styleOf, { width: 5, height: 5 });
  assert.match(out, /<rect fill="#a6e15c"/);
  assert.doesNotMatch(out, /#ff0000/);
});

test('svgMarkupOf：编译期 attrs.svg 原始串直接采用并换色', () => {
  const svg = fakeNode('svg', {
    width: '24', height: '24',
    svg: '<svg id="i" width="24" height="24" viewBox="0 0 24 24"><rect fill="currentColor" width="24" height="24"/></svg>'
  });
  const out = svgMarkupOf(svg, { color: '#ff9f43' }, null, { width: 48, height: 48 });
  assert.match(out, /<rect fill="#ff9f43"/);
  assert.match(out, /width="48"/);
  assert.match(out, /xmlns=/);
});

test('svgMarkupOf：文本与属性值转义', () => {
  const text = fakeNode('text', { x: '1' }, [{ nodeType: 3, tagName: '#text', textContent: 'a<b>&"c"', children: [] }]);
  const svg = fakeNode('svg', {}, [text]);
  const out = svgMarkupOf(svg, { color: '#000' }, null, { width: 10, height: 10 });
  assert.match(out, /a&lt;b&gt;&amp;"c"/);
});

test('svgStyleTextOf：保留类名 fill/stroke，跳过组合选择器与无关属性', () => {
  const rules = [
    { selector: '.arrow', style: { fill: '#ff5a6e', color: 'red' } },
    { selector: '.panel svg', style: { fill: '#00ff00' } },
    { selector: 'path.hot', style: { stroke: '#123456', strokeWidth: 2 } },
    { selector: '.plain', style: { marginTop: 4 } },
    { selector: '.hover:hover', style: { fill: '#0000ff' } }
  ];
  assert.equal(svgStyleTextOf(rules), '.arrow{fill:#ff5a6e}path.hot{stroke:#123456;stroke-width:2}');
  assert.equal(svgStyleTextOf([]), '');
  assert.equal(svgStyleTextOf(), '');
});

test('prepareSvgMarkup：注入 style 且其中的 currentColor 一并替换', () => {
  const out = prepareSvgMarkup('<svg viewBox="0 0 10 10"><path class="a"/></svg>', {
    width: 10, height: 10, color: '#112233', styleText: '.a{fill:currentColor}'
  });
  assert.match(out, /<style>\.a\{fill:#112233\}<\/style>/);
  assert.doesNotMatch(out, /currentcolor/i);
});

test('buildRequest：svg 子树被修剪且带固有尺寸', () => {
  const circle = fakeNode('circle', { r: '20' });
  const svg = fakeNode('svg', { width: '48', height: '48', viewbox: '0 0 48 48' }, [circle]);
  const body = fakeNode('body', {}, [svg]);
  body.childNodes = [svg];
  const request = buildRequest(body, { width: 800, height: 600 }, {
    measure: () => null,
    styleOf: () => ({ display: 'block', fontSize: '16px' })
  });
  const paths = request.nodes.map((n) => n.path);
  assert.ok(paths.includes('body/svg[1]'), paths.join(','));
  assert.ok(!paths.some((p) => p.includes('circle')), 'circle 不应进版式请求: ' + paths.join(','));
  const entry = request.nodes.find((n) => n.path === 'body/svg[1]');
  assert.deepEqual(entry.intrinsic, [48, 48]);
});

const layoutRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(layoutRoot, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance: layoutInstance } = await WebAssembly.instantiate(wasmBytes, {});
const layoutApi = layoutInstance.exports;
function runLayoutKernel(request) {
  const input = new TextEncoder().encode(JSON.stringify(request));
  const pointer = layoutApi.alloc(input.length);
  new Uint8Array(layoutApi.memory.buffer, pointer, input.length).set(input);
  const length = layoutApi.layout_len(pointer, input.length);
  return JSON.parse(new TextDecoder().decode(new Uint8Array(layoutApi.memory.buffer, layoutApi.result_ptr(), length)));
}
const FONT_14_21 = { width: 0, ascent: 14, descent: 5, strutAscent: 16, normalLineHeight: 21, lineAscent: 16, lineBoxHeight: 21, spaceWidth: 4, trimWidth: 0 };
const near = (actual, expected) => Math.abs(actual - expected) < 0.01;

test('PAT-23/#162：无 width/height 属性的 inline SVG 按容器宽 100% + viewBox 比例排版，子图形回填几何盒', () => {
  const pathNode = fakeNode('path', { d: 'M8 46h48l-2.4-27-10 10-4.6-21-7 17-7-17-4.6 21-10-10L8 46Z', fill: '#f4c44d' });
  const rectNode = fakeNode('rect', { x: '7', y: '48', width: '50', height: '8', rx: '2', fill: '#a87223' });
  const svg = fakeNode('svg', { viewBox: '0 0 64 64', fill: 'none' }, [pathNode, rectNode]);
  const crown = fakeNode('div', {}, [svg]);
  const body = fakeNode('body', {}, [crown]);
  const styles = new Map([
    [body, { display: 'block', width: '800px', marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px', fontSize: '14px', lineHeight: '21px' }],
    [crown, { display: 'block', width: '50px', height: 'auto', marginTop: '0px', marginRight: '0px', marginBottom: '10px', marginLeft: '0px', fontSize: '14px', lineHeight: '21px' }],
    [svg, { display: 'inline', width: 'auto', height: 'auto', fontSize: '14px', lineHeight: '21px', verticalAlign: 'baseline' }],
    [pathNode, { display: 'inline' }],
    [rectNode, { display: 'inline', width: '50px', height: '8px' }]
  ]);
  const request = buildRequest(body, { width: 800, height: 600 }, { styleOf: (node) => styles.get(node) || {}, measure: () => FONT_14_21 });
  const entry = request.nodes.find((n) => n.path === 'body/div[1]/svg[1]');
  assert.equal(entry.style.width, '100%', '无尺寸 inline SVG 根元素按包含块 100% 宽排版');
  assert.deepEqual(entry.intrinsic, [64, 64]);
  const response = runLayoutKernel(request);
  assert.ok(!response.error, response.error);
  applyBoxes(body, response);
  assert.deepEqual(svg.layout, { x: 0, y: 0, w: 50, h: 50 });
  assert.deepEqual(crown.layout, { x: 0, y: 0, w: 50, h: 55 }, '.crown 行盒 = SVG 50 + 基线组下沿 5');
  assert.ok(near(pathNode.layout.x, 6.25) && near(pathNode.layout.y, 6.25) && near(pathNode.layout.w, 37.5) && near(pathNode.layout.h, 29.6875), JSON.stringify(pathNode.layout));
  assert.ok(near(rectNode.layout.x, 5.46875) && near(rectNode.layout.y, 37.5) && near(rectNode.layout.w, 39.0625) && near(rectNode.layout.h, 6.25), JSON.stringify(rectNode.layout));
});

test('PAT-23/#162：显式属性或 CSS 尺寸的 SVG 不被强制 100%；非方形 viewBox 按比例缩放', () => {
  const buildCase = (svgAttrs, svgStyle, children) => {
    const svg = fakeNode('svg', svgAttrs, children);
    const wrap = fakeNode('div', {}, [svg]);
    const body = fakeNode('body', {}, [wrap]);
    const styles = new Map([
      [body, { display: 'block', width: '800px', marginTop: '0px', marginLeft: '0px', fontSize: '14px', lineHeight: '21px' }],
      [wrap, { display: 'block', width: '50px', fontSize: '14px', lineHeight: '21px' }],
      [svg, svgStyle]
    ]);
    const request = buildRequest(body, { width: 800, height: 600 }, { styleOf: (node) => styles.get(node) || {}, measure: () => FONT_14_21 });
    const entry = request.nodes.find((n) => n.path === 'body/div[1]/svg[1]');
    applyBoxes(body, runLayoutKernel(request));
    return { svg, entry };
  };
  const rectOf = (x, y, w, h) => fakeNode('rect', { x: String(x), y: String(y), width: String(w), height: String(h) });

  // 显式 width/height 属性：保持固有尺寸（不被注入 width:100%）
  const fixed = buildCase({ width: '64', height: '64', viewBox: '0 0 64 64' }, { display: 'inline', width: 'auto', height: 'auto', fontSize: '14px', lineHeight: '21px' }, [rectOf(0, 0, 64, 64)]);
  assert.notEqual(fixed.entry.style.width, '100%');
  assert.deepEqual(fixed.svg.layout, { x: 0, y: 0, w: 64, h: 64 });

  // CSS 指定宽高（.crown svg { width:22px; height:22px } 场景）：按 CSS 尺寸
  const cssSized = buildCase({ viewBox: '0 0 64 64' }, { display: 'inline', width: '22px', height: '22px', fontSize: '14px', lineHeight: '21px' }, [rectOf(0, 0, 64, 64)]);
  assert.equal(cssSized.entry.style.width, '22px');
  assert.deepEqual(cssSized.svg.layout, { x: 0, y: 0, w: 22, h: 22 });

  // 非方形 viewBox 64×32 无尺寸：宽 50、高按比例 25；子 rect 经 viewBox 映射
  const wideRect = rectOf(8, 8, 48, 16);
  const wide = buildCase({ viewBox: '0 0 64 32' }, { display: 'inline', width: 'auto', height: 'auto', fontSize: '14px', lineHeight: '21px' }, [wideRect]);
  assert.deepEqual(wide.svg.layout, { x: 0, y: 0, w: 50, h: 25 });
  assert.ok(near(wideRect.layout.x, 6.25) && near(wideRect.layout.y, 6.25) && near(wideRect.layout.w, 37.5) && near(wideRect.layout.h, 12.5), JSON.stringify(wideRect.layout));
});

