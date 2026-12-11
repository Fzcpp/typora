import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareSvgMarkup, svgIntrinsicOf, svgMarkupOf, svgStyleTextOf } from '../src/page/svg-markup.js';
import { buildRequest } from '../src/layout/rust-backend.js';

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
