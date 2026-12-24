import test from 'node:test';
import assert from 'node:assert/strict';
import { compileCSS } from '../src/css/compile.js';

test('伪元素规则没写 content 时不得用 content:none 覆盖前一条', () => {
  const compiled = compileCSS([
    '.elixir-bar i::after { content: ""; transform: scaleX(var(--p, 0)); }',
    '.elixir-bar i::after { background: linear-gradient(#f0a6ff, #b93cf0); }'
  ].join(' '));
  assert.equal(compiled.pseudoRules.length, 2);
  assert.equal(compiled.pseudoRules[0].content.type, 'string');
  assert.equal(compiled.pseudoRules[0].content.value, '');
  assert.equal(Object.prototype.hasOwnProperty.call(compiled.pseudoRules[1], 'content'), false);
});

test('样式表未声明的运行时自定义属性（即使带兜底）保留 var() 到运行时', () => {
  const compiled = compileCSS([
    '.elixir-bar i::after { content: ""; transform: scaleX(var(--p, 0)); }',
    '.box { width: calc(10px + var(--unknown-size, 4px)); background: var(--unknown-color, #fff); }'
  ].join(' '));
  assert.equal(compiled.pseudoRules[0].style.transform, 'scaleX(var(--p, 0))');
  assert.equal(compiled.rules[0].style.width, 'calc(10px + var(--unknown-size, 4px))');
  assert.equal(compiled.rules[0].style.background, 'var(--unknown-color, #fff)');
});

// ---- accentColor 放行：var(--cyan) 解析、非继承 auto 默认、内联与规则两路径、range.js 消费 ----
import { resolveComputedStyle, UINode, INHERITED_PROPS, setActiveVariables } from '../src/ui/tree.js';
import { classify } from '../src/css/properties.js';
import { cssStyleOf } from '../../src/page/css.js';
import { nativeControlVisualFor } from '../../src/page/range.js';

test('accentColor 移入 IMPLEMENTED 而 appearance 仍保持 IGNORED，规则内 var(--cyan) 解析为 rgb 色串', () => {
  assert.equal(classify('accentColor'), 'implemented');
  assert.equal(classify('appearance'), 'ignored');
  assert.equal(INHERITED_PROPS.has('accentColor'), false, 'accent-color 非继承属性');
  const css = compileCSS(':root { --cyan: #2ee6ff; } input { accent-color: var(--cyan); appearance: none; }');
  assert.equal(css.ignoredProperties.includes('accentColor'), false);
  assert.equal(css.ignoredProperties.includes('appearance'), true, 'appearance 本单不动仍在 IGNORED');
  // :root 自定义变量属动态变量，编译期按设计保留 var() 交运行时按真实变量表替换（与 boot 的 setActiveVariables 一致）。
  setActiveVariables({ ...css.variables, ...css.dynamicVariables });
  try {
    const n = new UINode('input');
    n.tag = 'input'; n.tagName = 'INPUT'; n.attrs = { type: 'range' };
    const c = resolveComputedStyle(n, css.rules, css.variables);
    assert.equal(c.accentColor, 'rgb(46, 230, 255)', '运行时 var(--cyan) 替换后计算值规范为 rgb(r, g, b)，非字面 var()');
    assert.equal(c.accentColor.includes('var('), false);
  } finally {
    setActiveVariables({});
  }
  // 规则里直接写颜色字面量编译期即规范为 rgb 串；规则内局部 --var 由运行时 rule.vars 替换后规范。
  const litCss = compileCSS('.lit { accent-color: #2ee6ff; }');
  assert.equal(litCss.rules[0].style.accentColor, 'rgb(46, 230, 255)', '编译期字面颜色规范为 rgb 色串');
  const localCss = compileCSS('.w { --local-c: #2ee6ff; accent-color: var(--local-c); }');
  const lw = new UINode('div'); lw.attrs.class = 'w'; lw.className = 'w';
  assert.equal(resolveComputedStyle(lw, localCss.rules, {}).accentColor, 'rgb(46, 230, 255)', '规则局部变量经运行时替换后规范为 rgb 色串');
});

test('accentColor 默认值 auto、非继承、initial/unset/非法值回退 auto', () => {
  const css = compileCSS('.parent { accent-color: #123456; } .bad { accent-color: not-a-color; } .init { accent-color: initial; }');
  const parent = new UINode('div'); parent.attrs.class = 'parent'; parent.className = 'parent';
  const child = new UINode('div'); parent.appendChild(child);
  const cp = resolveComputedStyle(parent, css.rules, css.variables);
  const cc = resolveComputedStyle(child, css.rules, css.variables);
  assert.equal(cp.accentColor, 'rgb(18, 52, 86)');
  assert.notEqual(cc.accentColor, cp.accentColor, '子元素无声明时不继承父色（_computed 稀疏键不设值，getComputedStyle 门面回 auto）');
  const bad = new UINode('div'); bad.attrs.class = 'bad'; bad.className = 'bad';
  assert.equal(resolveComputedStyle(bad, css.rules, css.variables).accentColor, 'auto');
  const init = new UINode('div'); init.attrs.class = 'init'; init.className = 'init';
  assert.equal(resolveComputedStyle(init, css.rules, css.variables).accentColor, 'auto');
  const plain = new UINode('div');
  assert.equal(resolveComputedStyle(plain, [], {}).accentColor, undefined, '_computed 未声明键保持稀疏不占位');
  const autoRule = resolveComputedStyle(plain, [{ selector: 'div', specificity: [0, 0, 1], order: 1, style: { accentColor: 'auto' } }], {});
  assert.equal(autoRule.accentColor, 'auto', '显式 accent-color:auto 计算值为 auto');
});

test('accentColor 内联 setProperty/直接赋值与元素级运行时 var() 两条入口都生效且规范化', () => {
  // 元素级内联自定义变量 + var() 引用：变量在级联变量收集后替换并折色串。
  const n1 = new UINode('input');
  n1.style.setProperty('--accent', '#ff8800');
  n1.style.setProperty('accent-color', 'var(--accent)');
  const c1 = resolveComputedStyle(n1, [], {});
  assert.equal(c1.accentColor, 'rgb(255, 136, 0)');

  const n2 = new UINode('input');
  n2.style.setProperty('accent-color', 'rebeccapurple'); // 未收录的命名色若无法解析按规范回退 auto
  const n3 = new UINode('input');
  n3.style.accentColor = '#00ff00';
  assert.equal(resolveComputedStyle(n3, [], {}).accentColor, 'rgb(0, 255, 0)');
  n3.style.setProperty('accent-color', 'auto');
  assert.equal(resolveComputedStyle(n3, [], {}).accentColor, 'auto');

  // 规则里未被编译期替换的 var()（变量重复声明或运行时注入）经 applyElementVariables 后也折 rgb。
  const rules = [{ selector: 'input', specificity: [0, 0, 1], order: 1, vars: { '--cc': '#101020' }, style: { accentColor: 'var(--cc)' } }];
  const n4 = new UINode('input');
  assert.equal(resolveComputedStyle(n4, rules, {}).accentColor, 'rgb(16, 16, 32)');
});

test('range.js 原生外观纯函数直接吃到放行后的 accentColor（青色轨道与勾选底），auto 仍回落默认蓝', () => {
  const css = compileCSS(':root { --cyan: #2ee6ff; } input[type="range"] { accent-color: var(--cyan); } input[type="checkbox"] { accent-color: var(--cyan); }');
  setActiveVariables({ ...css.variables, ...css.dynamicVariables });
  try {
    const rg = new UINode('input'); rg.attrs = { type: 'range', min: '0', max: '100', value: '50' }; rg.tagName = 'INPUT'; rg.tag = 'input';
    const rStyle = resolveComputedStyle(rg, css.rules, css.variables);
    const rv = nativeControlVisualFor(rg, [0, 0, 160, 16], cssStyleOf(rStyle), { appearance: 'auto', authorCustomized: false });
    assert.ok(rv, '原生 range 外观应生成');
    assert.equal(rv.parts[1].style.backgroundColor, 'rgb(46, 230, 255)', '滑块圆钮背景吃到 --cyan');
    assert.ok(String(rv.parts[0].style.backgroundImage).includes('rgb(46, 230, 255)'), '轨道进度段吃到 --cyan');

    const cb = new UINode('input'); cb.attrs = { type: 'checkbox', checked: '' }; cb.tagName = 'INPUT'; cb.tag = 'input';
    const cbStyle = resolveComputedStyle(cb, css.rules, css.variables);
    const cv = nativeControlVisualFor(cb, [0, 0, 13, 13], cssStyleOf(cbStyle), { appearance: 'auto', authorCustomized: false });
    assert.equal(cv.parts[0].style.backgroundColor, 'rgb(46, 230, 255)', 'checkbox 勾选底盒吃到 --cyan');
  } finally {
    setActiveVariables({});
  }

  const autoRg = new UINode('input'); autoRg.attrs = { type: 'range', value: '50' }; autoRg.tagName = 'INPUT'; autoRg.tag = 'input';
  const autoStyle = resolveComputedStyle(autoRg, [], {});
  const arv = nativeControlVisualFor(autoRg, [0, 0, 160, 16], cssStyleOf(autoStyle), { appearance: 'auto', authorCustomized: false });
  assert.equal(arv.parts[1].style.backgroundColor, 'rgb(0, 117, 255)', 'accentColor auto 时保持默认蓝 #0075ff');
});
