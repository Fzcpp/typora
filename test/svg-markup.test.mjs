import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareSvgMarkup, svgIntrinsicOf, svgMarkupOf, svgStyleTextOf, svgRasterMarkup } from '../src/page/svg-markup.js';
import { buildRequest, applyBoxes } from '../src/layout/rust-backend.js';
import { createWasmKernel } from '../src/layout/wasm-kernel.js';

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
const layoutKernel = createWasmKernel(layoutApi);
function runLayoutKernel(request) {
  return layoutKernel.layout(request);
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


// 解析开标签里属性的辅助（测试内用记号解析器，只认完整属性名，避免 stroke-width 或引号内文本干扰断言）
const attrMapOf = (openTag) => {
  const inner = openTag.replace(/^<[a-z]+/i, '').replace(/\/?>$/, '');
  const map = new Map();
  const tokenRe = /([A-Za-z_:][A-Za-z0-9:._-]*)(\s*=\s*("[^"]*"|'[^']*'|[^\s"'<>]+))?/g;
  let m;
  while ((m = tokenRe.exec(inner)) !== null) {
    let v = m[3];
    if (v == null) v = '';
    else if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    const key = m[1].toLowerCase();
    if (!map.has(key)) map.set(key, v);
  }
  return map;
};
const openTagOf = (markup, tag = 'svg') => {
  const re = new RegExp(String.raw`[<]` + tag + String.raw`(?:[^>"']|"[^"]*"|'[^']*')*>` , 'i');
  const m = markup.match(re);
  assert.ok(m, '应能找到 <' + tag + '> 开标签: ' + markup);
  return m[0];
};
const attrValOf = (openTag, name) => {
  const map = attrMapOf(openTag);
  const key = name.toLowerCase();
  return map.has(key) ? map.get(key) : null;
};
const tagFragmentOf = (markup, tag) => {
  const re = new RegExp(String.raw`[<]` + tag + String.raw`\b(?:[^>"']|"[^"]*"|'[^']*')*(?:/>|>)`, 'i');
  const m = markup.match(re);
  assert.ok(m, '应能找到 <' + tag + '> 片段: ' + markup);
  return m[0];
};

test('prepareSvgMarkup（#218）：BH.icon 只有 stroke-width 无裸 width 时只补裸尺寸，stroke-width 绝不被改成像素宽', () => {
  const inSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>';
  const out = prepareSvgMarkup(inSvg, { width: 34, height: 34, color: 'rgb(255, 198, 41)' });
  const root = openTagOf(out, 'svg');
  assert.equal(attrValOf(root, 'width'), '34', '根必须有裸 width="34"');
  assert.equal(attrValOf(root, 'height'), '34', '根必须有裸 height="34"');
  assert.equal(attrValOf(root, 'stroke-width'), '2', 'stroke-width 必须仍为 "2" 而不是 34');
  assert.equal(attrValOf(root, 'stroke-linecap'), 'round');
  assert.equal(attrValOf(root, 'stroke-linejoin'), 'round');
  assert.equal(attrValOf(root, 'viewBox'), '0 0 24 24');
  assert.equal(attrValOf(root, 'fill'), 'none');
  assert.equal(attrValOf(root, 'stroke'), 'rgb(255, 198, 41)', 'currentColor 应替换为给定 color');
  assert.match(root, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  // 子 <path> 不应被根尺寸污染出裸 width/height 属性
  const pathTag = tagFragmentOf(out, 'path');
  assert.equal(attrValOf(pathTag, 'width'), null, '<path> 不得继承/获得根像素 width');
  assert.equal(attrValOf(pathTag, 'height'), null, '<path> 不得继承/获得根像素 height');
});

test('prepareSvgMarkup（#218）：已有裸 width/height（多值空格/单双引号/无引号）只改裸属性，不动引号内文本与连字符属性', () => {
  const inSvg = '<svg\n  data-label="width=99 height=88"\n  data-xmlns="x"\n  stroke-width = 2\n  width = \'16\'\t\n  HEIGHT\t=\t24\n  viewBox="0 0 24 24"></svg>';
  const out = prepareSvgMarkup(inSvg, { width: 40, height: 50, color: '#000' });
  const root = openTagOf(out, 'svg');
  assert.equal(attrValOf(root, 'width'), '40');
  assert.equal(attrValOf(root, 'height'), '50');
  assert.equal(attrValOf(root, 'data-label'), 'width=99 height=88', '其它属性引号值里的 width=99 文本绝不能被改');
  assert.equal(attrValOf(root, 'data-xmlns'), 'x');
  assert.equal(attrValOf(root, 'stroke-width'), '2', 'stroke-width=2 无引号形式也不得被改');
  assert.match(root, /stroke-width\s*=\s*2/, 'stroke-width 原写法保留');
  assert.equal(attrValOf(root, 'viewBox'), '0 0 24 24');
  assert.match(root, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, 'data-xmlns 不应阻止补真正的 xmlns');
  // 裸 width / height 各只出现一次
  const tokenNames = [];
  for (const m of root.replace(/^<svg/i, '').replace(/>$/, '').matchAll(/([A-Za-z_:][A-Za-z0-9:._-]*)(\s*=\s*("[^"]*"|'[^']*'|[^\s"'<>]+))?/g)) {
    tokenNames.push(m[1].toLowerCase());
  }
  assert.equal(tokenNames.filter((n) => n === 'width').length, 1, '根裸 width 属性恰好一个: ' + root);
  assert.equal(tokenNames.filter((n) => n === 'height').length, 1, '根裸 height 属性恰好一个: ' + root);
});

test('prepareSvgMarkup（#218）：自闭合根与已有 xmlns 保序、不重复，无 xmlns 时补齐', () => {
  const selfClosed = prepareSvgMarkup('<svg stroke-width="1.5" viewBox="0 0 24 24"/>', { width: 20, height: 22, color: '#000' });
  assert.ok(selfClosed.startsWith('<svg') && selfClosed.includes('/>'), '自闭合根应保持自闭合: ' + selfClosed);
  const root = openTagOf(selfClosed, 'svg');
  assert.equal(attrValOf(root, 'width'), '20');
  assert.equal(attrValOf(root, 'height'), '22');
  assert.equal(attrValOf(root, 'stroke-width'), '1.5');
  assert.equal(attrValOf(root, 'xmlns'), 'http://www.w3.org/2000/svg');

  const withNs = prepareSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg" width="24" stroke-width="3"><rect width="24" height="24"/></svg>', { width: 48, height: 56, color: '#000' });
  assert.equal((withNs.match(/xmlns=/g) || []).length, 1, '已有 xmlns 不得重复');
  const r2 = openTagOf(withNs, 'svg');
  assert.equal(attrValOf(r2, 'width'), '48');
  assert.equal(attrValOf(r2, 'height'), '56');
  assert.equal(attrValOf(r2, 'stroke-width'), '3');
  assert.match(withNs, /<rect width="24" height="24"\/>/, '子 <rect> 自身 width/height 保持原值不被根改写');
});

test('svgMarkupOf（#218）：computed 表现属性全空串时回退父级继承 fill/stroke/stroke-width 等，opacity 不继承、根像素宽高不下传', () => {
  const path = fakeNode('path', { d: 'M13 2 4 14h7l-1 8 9-12h-7z' });
  const svg = fakeNode('svg', {
    viewbox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'stroke-opacity': '0.9', 'fill-opacity': '0.8',
    opacity: '0.5'
  }, [path]);
  const styleOf = () => ({
    fill: '', stroke: '', strokeWidth: '', fillOpacity: '', strokeOpacity: '',
    strokeLinecap: '', strokeLinejoin: '', strokeDasharray: '', opacity: ''
  });
  const out = svgMarkupOf(svg, { color: 'rgb(255, 198, 41)' }, styleOf, { width: 34, height: 34 });
  const root = openTagOf(out, 'svg');
  assert.equal(attrValOf(root, 'width'), '34');
  assert.equal(attrValOf(root, 'height'), '34');
  assert.equal(attrValOf(root, 'stroke-width'), '2');
  assert.equal(attrValOf(root, 'opacity'), '0.5');

  const pathTag = tagFragmentOf(out, 'path');
  assert.equal(attrValOf(pathTag, 'fill'), 'none', '<path> 应拿到继承回退 fill="none"');
  assert.equal(attrValOf(pathTag, 'stroke'), 'rgb(255, 198, 41)', '<path> 应拿到 currentColor 解析后的 stroke 描边色');
  assert.equal(attrValOf(pathTag, 'stroke-width'), '2', '<path> stroke-width 应为继承的 2 而非根像素宽');
  assert.equal(attrValOf(pathTag, 'stroke-linecap'), 'round');
  assert.equal(attrValOf(pathTag, 'stroke-linejoin'), 'round');
  assert.equal(attrValOf(pathTag, 'stroke-opacity'), '0.9');
  assert.equal(attrValOf(pathTag, 'fill-opacity'), '0.8');
  assert.equal(attrValOf(pathTag, 'opacity'), null, 'opacity 不继承，不得把根 opacity 复制到 <path>');
  assert.equal(attrValOf(pathTag, 'width'), null, '<path> 不得获得根补的像素 width');
  assert.equal(attrValOf(pathTag, 'height'), null, '<path> 不得获得根补的像素 height');
});

test('svgMarkupOf（#218）：子自身表现属性/中间父级属性/内联 style 优先于祖先继承回退且不被空串抹掉', () => {
  const pInG = fakeNode('path', { d: 'M0 0L4 4' });
  const g = fakeNode('g', { fill: '#ff0000', 'stroke-width': '4' }, [pInG]);
  const pInline = fakeNode('path', { d: 'M1 1L2 2', style: 'stroke-width: 3; fill: #00ff00' });
  const circle = fakeNode('circle', { r: '5', stroke: 'blue' });
  const svg = fakeNode('svg', { fill: 'none', stroke: '#123456', 'stroke-width': '2' }, [g, pInline, circle]);
  const styleOf = () => ({ fill: '', stroke: '', strokeWidth: '' });
  const out = svgMarkupOf(svg, { color: '#abcdef' }, styleOf, { width: 20, height: 20 });

  const gTag = tagFragmentOf(out, 'g');
  assert.equal(attrValOf(gTag, 'fill'), '#ff0000');
  assert.equal(attrValOf(gTag, 'stroke-width'), '4');

  const tags = [...out.matchAll(/<(?:path|circle)\b[^>]*\/>/g)].map((m) => m[0]);
  assert.equal(tags.length, 3, '应有三个子图形: ' + out);
  const [p1, p2, c1] = tags;
  assert.equal(attrValOf(p1, 'fill'), '#ff0000', '子图形继承最近父级 <g> 的有效 fill');
  assert.equal(attrValOf(p1, 'stroke-width'), '4', '子图形继承最近父级 <g> 的 stroke-width');
  assert.equal(attrValOf(p1, 'stroke'), '#123456', 'stroke 仍继承根 <svg> 的 stroke');

  assert.ok(p2.includes('style="stroke-width: 3; fill: #00ff00"'), '内联 style 原样保留');
  assert.equal(attrValOf(p2, 'fill'), null, '内联 style 已声明 fill 时不重复注入 fill');
  assert.equal(attrValOf(p2, 'stroke-width'), null, '内联 style 已声明 stroke-width 时不重复注入');
  assert.equal(attrValOf(p2, 'stroke'), '#123456', '内联 style 未声明的 stroke 继承根值');

  assert.equal(attrValOf(c1, 'stroke'), 'blue', '自身 stroke 属性不被空 computed 或继承回退覆盖');
  assert.equal(attrValOf(c1, 'fill'), 'none', '自身未写 fill 时回退根 fill=none');
  assert.equal(attrValOf(c1, 'stroke-width'), '2', '自身未写 stroke-width 时回退根 stroke-width=2');
});

test('svgMarkupOf（#218）：内联 style 优先级与 computed 非空覆盖的混合形态', () => {
  const pInline = fakeNode('path', { d: 'M1 1L2 2', style: 'stroke-width: 3; fill: #00ff00' });
  const pCss = fakeNode('path', { d: 'M3 3L4 4' });
  const svg = fakeNode('svg', { fill: 'none', stroke: 'currentColor', 'stroke-width': '2' }, [pInline, pCss]);
  const styleOf = (n) => n === pInline
    ? { fill: 'rgb(9,9,9)', stroke: 'rgb(7,7,7)', strokeWidth: '99px' }
    : { fill: 'rgb(10, 20, 30)', stroke: '', strokeWidth: '' };
  const out = svgMarkupOf(svg, { color: '#ff9f43' }, styleOf, { width: 16, height: 16 });
  const tags = [...out.matchAll(/<path\b[^>]*\/>/g)].map((m) => m[0]);
  assert.equal(tags.length, 2, '应有两个 path: ' + out);
  const [t0, t1] = tags;
  assert.ok(t0.includes('style="stroke-width: 3; fill: #00ff00"'), '内联 style 原样保留');
  assert.equal(attrValOf(t0, 'fill'), null, '内联 style 已有 fill 时不再注入 fill 表现属性');
  assert.equal(attrValOf(t0, 'stroke-width'), null, '内联 style 已有 stroke-width 时不被 computed 99px 覆盖');
  assert.equal(attrValOf(t0, 'stroke'), 'rgb(7,7,7)', '内联 style 未声明的 stroke 可用 computed 非空值');

  assert.equal(attrValOf(t1, 'fill'), 'rgb(10, 20, 30)', 'computed 非空 fill 覆盖从根继承的 fill=none');
  assert.equal(attrValOf(t1, 'stroke'), '#ff9f43', 'computed stroke 为空串时回退继承根的 currentColor（已换 color）');
  assert.equal(attrValOf(t1, 'stroke-width'), '2', 'computed strokeWidth 为空串时回退根的 2');
});

test('prepareSvgMarkup（#218）：属性值含 > 时 styleText 仍注入完整根开标签之后且 stroke-width 不变', () => {
  const inSvg = '<svg data-cmp="a>b" viewBox="0 0 24 24" stroke-width="2"><path class="a" d="M0 0h4"/></svg>';
  const out = prepareSvgMarkup(inSvg, { width: 34, height: 34, color: '#112233', styleText: '.a{fill:currentColor}' });
  assert.ok(out.includes('<style>.a{fill:#112233}</style><path'), '<style> 必须注入在完整 <svg ...> 开标签之后、<path> 之前: ' + out);
  const root = openTagOf(out, 'svg');
  assert.equal(attrValOf(root, 'data-cmp'), 'a>b');
  assert.equal(attrValOf(root, 'width'), '34');
  assert.equal(attrValOf(root, 'height'), '34');
  assert.equal(attrValOf(root, 'stroke-width'), '2');
});
