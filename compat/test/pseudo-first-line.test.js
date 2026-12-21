import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { compileCSS } from '../src/css/compile.js';
import { layout } from '../src/layout/index.js';
import {
  firstLineStyleOf, layoutStyleOf, matches, recordViewportInvalidation, setActivePseudoRules, setActiveRules,
  setContainerSize, setMediaEnvironment, syncPseudoElements
} from '../src/ui/tree.js';

function fakePlatform() {
  const noop = () => {};
  return {
    name: 'fake',
    strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}),
    getStorageSync: () => '',
    setStorageSync: noop,
    removeStorageSync: noop,
    onTouchStart: noop,
    onTouchMove: noop,
    onTouchEnd: noop,
    onShow: noop,
    onHide: noop,
    now: () => 0,
    raf: () => 1,
    caf: noop
  };
}

const CSS = `
  .lead { color: #8fa3b8; font-size: 22px; line-height: 32px; }
  .lead::first-line { color: #ff9f43; font-size: 36px; line-height: 46px; font-weight: 700; }
`;

function compiled() {
  const css = compileCSS(CSS);
  return {
    version: 1,
    game: 'pseudo-first-line',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        { tag: 'p', id: 'lead', classes: ['lead'], attrs: {}, text: null, style: {}, children: [] },
        { tag: 'div', id: 'plain', classes: [], attrs: {}, text: null, style: {}, children: [] }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: {}, dynamicVariables: {}, keyframes: {},
    unsupported: [], scripts: [], assets: []
  };
}

test('::first-line 规则进入编译产物且不再报 @pseudo', () => {
  const css = compileCSS(CSS);
  const firstLine = css.pseudoRules.filter((rule) => rule.pseudo === '::first-line');
  assert.equal(firstLine.length, 1);
  assert.equal(firstLine[0].selector, '.lead');
  assert.deepEqual(firstLine[0].specificity, [0, 1, 1], '::first-line 计入标签级优先级');
  assert.equal(firstLine[0].style.fontSize, 36);
  assert.equal(firstLine[0].style.fontWeight, '700');
  assert.equal(firstLine[0].style.lineHeight, 46);
  assert.equal(firstLine[0].style.color, '#ff9f43');
  assert.ok(!css.diagnostics.some((entry) => entry.category === 'at-rule' && /first-line/.test(String(entry.selector || '') + String(entry.message || ''))));
});

test('运行时 ::first-line 计算样式继承宿主并叠加首行规则', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: compiled(), installGlobals: false });
  const lead = root.querySelector('#lead');
  const plain = root.querySelector('#plain');

  const base = layoutStyleOf(lead);
  assert.equal(String(base.fontSize), '22');
  assert.equal(String(base.lineHeight), '32');

  const first = firstLineStyleOf(lead);
  assert.ok(first, '命中 ::first-line 规则时应返回首行计算样式');
  assert.equal(first.color, '#ff9f43');
  assert.equal(String(first.fontSize), '36');
  assert.equal(String(first.lineHeight), '46');
  assert.equal(String(first.fontWeight), '700');
  assert.equal(first.fontFamily, base.fontFamily, '未覆盖的属性继承宿主计算值');

  assert.equal(firstLineStyleOf(plain), null, '没有规则的节点走快路径');

  const shimFirst = dom.getComputedStyle(lead, '::first-line');
  assert.equal(shimFirst.fontSize, '36px');
  assert.equal(shimFirst.fontWeight, '700');
  assert.equal(shimFirst.color, '#ff9f43');
  const shimPlain = dom.getComputedStyle(plain, '::first-line');
  assert.equal(shimPlain.fontSize, dom.getComputedStyle(plain).fontSize, '无规则时与宿主一致');
});

test('::after 伪元素盒不被普通元素选择器命中（PAT-34 #score 大数字）', () => {
  const css = compileCSS(`
    .stat span { display: block; font-size: 9px; }
    .stat strong::after { content: ""; }
  `);
  const fixture = {
    version: 1,
    game: 'pseudo-scope',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        {
          tag: 'div', id: '', classes: ['stat'], attrs: {}, text: null, style: {}, children: [
            { tag: 'strong', id: 'score', classes: [], attrs: {}, text: '0', style: {}, children: [] }
          ]
        }
      ]
    },
    rules: css.rules,
    pseudoRules: css.pseudoRules,
    variables: {}, dynamicVariables: {}, keyframes: {},
    unsupported: [], scripts: [], assets: []
  };
  const { root } = boot({ platform: fakePlatform(), compiled: fixture, installGlobals: false });
  syncPseudoElements(root);
  const strong = root.querySelector('#score');
  const after = (strong._children || []).find((child) => child._pseudo === '::after');
  assert.ok(after, '::after 生成盒应已物化');
  assert.equal(matches(after, 'span'), false, '标签选择器不能命中伪元素盒');
  assert.equal(matches(after, '.stat span'), false, '后代普通选择器不能命中伪元素盒');
  assert.equal(layoutStyleOf(after).display, 'inline', '伪元素默认 display:inline，不被 .stat span{display:block} 污染');
  assert.notEqual(String(layoutStyleOf(after).fontSize), '9', '伪元素不继承宿主后代规则的 font-size:9px');
});


/* ------------------------------------------------------------------ */
/* P99 syncPseudoElements 增量路径逐帧 oracle                          */
/* ------------------------------------------------------------------ */

function pseudoRule(selector, pseudo, style, content, order, extra = {}) {
  const rule = {
    selector,
    pseudo,
    specificity: [0, 2, 0],
    order,
    style,
    counters: { increment: [], reset: [] },
    important: false,
    ...extra
  };
  if (content != null) {
    rule.content = typeof content === 'string'
      ? { type: 'string', value: content, raw: JSON.stringify(content) }
      : content;
  }
  return rule;
}

const fixtureEl = (tag, id, classes = [], children = [], attrs = {}, style = {}) => ({
  tag, id, classes, attrs, text: null, style, children
});
const fixtureText = (text) => ({ tag: '#text', text, classes: [], attrs: {}, textContent: text, style: {}, children: [] });

function fixtureFromCss(cssText, root, extraPseudoRules = []) {
  const css = compileCSS(cssText);
  return {
    version: 1,
    game: 'pseudo-sync-oracle',
    viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root,
    rules: css.rules,
    pseudoRules: [...css.pseudoRules, ...extraPseudoRules],
    variables: css.variables || {},
    dynamicVariables: css.dynamicVariables || {},
    keyframes: css.keyframes || {},
    unsupported: css.unsupported || [],
    scripts: [],
    assets: []
  };
}

function stableValue(value, seen = new WeakSet()) {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'number') return Number.isFinite(value) ? value : String(value);
  if (type === 'string' || type === 'boolean') return value;
  if (type !== 'object') return undefined;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    const result = value.map((item) => stableValue(item, seen));
    seen.delete(value);
    return result;
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const next = stableValue(value[key], seen);
    if (next !== undefined) out[key] = next;
  }
  seen.delete(value);
  return out;
}

const roundPx = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value);

function snapshotTree(root) {
  const rows = [];
  const walk = (node, path) => {
    if (!node || node.nodeType !== 1) return;
    const row = {
      path,
      tag: node.tagName,
      pseudo: node._pseudo || null,
      id: node.id || '',
      classes: node.classList ? node.classList.value : '',
      text: node._pseudo ? node.textContent : (node._text || ''),
      childKinds: (node._children || []).map((child) => {
        if (child._pseudo) return child._pseudo;
        if (child.nodeType === 3) return '#text:' + child._text;
        return 'el:' + child.tagName;
      }),
      style: stableValue(layoutStyleOf(node)),
      layout: node.layout ? [roundPx(node.layout.x), roundPx(node.layout.y), roundPx(node.layout.w), roundPx(node.layout.h)] : null
    };
    if (node._pseudo) row.baseStyle = stableValue(node.baseStyle || {});
    if (Array.isArray(node.lines)) {
      row.lines = node.lines.map((line) => ({
        start: line.start, end: line.end, width: line.width, baseline: line.baseline, text: line.text
      }));
    }
    rows.push(row);
    let elementIndex = 0;
    for (const child of node._children || []) {
      if (child.nodeType !== 1) continue;
      if (child._pseudo) walk(child, path + child._pseudo);
      else {
        const childPath = path + '/' + elementIndex;
        elementIndex += 1;
        walk(child, childPath);
      }
    }
  };
  walk(root, 'root');
  return rows;
}

function runPseudoScenario(compiled, scenario, { full }) {
  globalThis.__typoraDisableSyncPseudoIncremental = full === true;
  const booted = boot({ platform: fakePlatform(), compiled, installGlobals: false });
  const root = booted.root;
  const document = booted.dom.document;
  const viewport = { width: 800, height: 600 };
  const frames = [];
  const frame = (label) => {
    layout(root, viewport);
    frames.push({ label, rows: snapshotTree(root) });
  };
  const api = {
    root, document, dom: booted.dom, viewport, frames, frame,
    setFullFallback(on) {
      if (!full) globalThis.__typoraDisableSyncPseudoIncremental = !!on;
    }
  };
  try {
    scenario(api);
    return frames;
  } finally {
    try {
      if (document.activeElement && typeof document.activeElement.blur === 'function') document.activeElement.blur();
    } catch { /* 清理焦点不影响断言 */ }
    delete globalThis.__typoraDisableSyncPseudoIncremental;
  }
}

function assertPseudoScenarioEqual(name, compiled, scenario) {
  const fullFrames = runPseudoScenario(compiled, scenario, { full: true });
  const incrementalFrames = runPseudoScenario(compiled, scenario, { full: false });
  assert.equal(incrementalFrames.length, fullFrames.length, name + ': 帧数一致');
  for (let index = 0; index < fullFrames.length; index += 1) {
    const expected = fullFrames[index];
    const actual = incrementalFrames[index];
    assert.equal(actual.label, expected.label, name + ': 帧标签顺序一致');
    if (JSON.stringify(actual.rows) !== JSON.stringify(expected.rows)) {
      const expectedRows = expected.rows;
      const actualRows = actual.rows;
      const diffIndex = expectedRows.findIndex((row, rowIndex) => JSON.stringify(row) !== JSON.stringify(actualRows[rowIndex]));
      throw new Error(name + ': 帧 ' + index + ' (' + expected.label + ') 与全量扫描不一致；首个差异行索引=' + diffIndex
        + '\n全量: ' + JSON.stringify(expectedRows[diffIndex] ?? expectedRows[expectedRows.length - 1])
        + '\n增量: ' + JSON.stringify(actualRows[diffIndex] ?? actualRows[actualRows.length - 1]));
    }
  }
  return { fullFrames, incrementalFrames };
}

const MAIN_PSEUDO_CSS = `
  .card::before { content: "C"; display: block; width: 12px; height: 6px; color: #112233; }
  .card.is-selected::before { content: "S"; width: 30px; height: 8px; background-color: #abcdef; }
  .card::after { content: ""; display: block; width: 4px; height: 4px; }
  .hand .card::before { border-top: 1px solid #ff0000; }
  .next-card .card::after { content: "N"; display: block; width: 18px; height: 5px; }
  .attr-badge::after { content: attr(data-label); display: block; width: 40px; height: 10px; color: #00ff00; }
  .attr-badge[data-step="2"]::after { color: #ff00ff; width: 80px; }
  .attr-badge[hidden]::before { content: "HID"; display: block; width: 4px; height: 3px; }
  .attr-badge[tabindex]::before { content: "TAB"; display: block; width: 3px; height: 3px; }
  #idHost::before { content: "I"; display: block; width: 20px; height: 5px; }
  #idHost .target::before { content: "T"; display: block; width: 15px; height: 4px; }
  .slot:empty::before { content: "E"; display: block; width: 10px; height: 10px; }
  .slot:empty + .slot::after { content: "S"; display: block; width: 12px; height: 4px; }
  .item:first-child::before { content: "1"; display: block; width: 9px; height: 4px; }
  .item:last-child::after { content: "L"; display: block; width: 9px; height: 4px; }
  .item:nth-child(2n+1)::before { background-color: #0000ff; }
  .item.active + .item::before { content: "A"; display: block; width: 14px; height: 4px; }
  .wrap:not(:empty) .child::after { content: "NE"; display: block; width: 8px; height: 4px; }
  .field:focus-within::before { content: "FW"; display: block; width: 13px; height: 4px; }
  .field:focus-within .hint::after { content: "FH"; display: block; width: 7px; height: 4px; }
  .input:focus::after { content: "FO"; display: block; width: 6px; height: 4px; }
  .toggle:checked::after { content: "ON"; display: block; width: 9px; height: 4px; }
  .btn-disabled:disabled::before { content: "D"; display: block; width: 10px; height: 4px; }
  .btn-disabled:enabled::before { content: "EN"; display: block; width: 12px; height: 4px; }
  .hide { display: none; }
  .flex-row .hide::before { content: "X"; display: block; width: 8px; height: 4px; }
  .timer::before { content: "T"; display: block; width: 6px; height: 4px; }
  @media (min-width: 600px) { .card::after { content: "M"; width: 22px; } }
`;

function mainPseudoFixture() {
  const root = fixtureEl('body', '', [], [
    fixtureEl('div', 'hand', ['hand'], [
      fixtureEl('div', 'cardA', ['card', 'is-selected']),
      fixtureEl('div', 'cardB', ['card'])
    ]),
    fixtureEl('div', 'nextWrap', ['next-card'], [
      fixtureEl('div', 'nextCard', ['card'])
    ]),
    fixtureEl('div', 'slot1', ['slot']),
    fixtureEl('div', 'slot2', ['slot']),
    fixtureEl('div', 'items', ['items'], [
      fixtureEl('div', 'item1', ['item', 'active']),
      fixtureEl('div', 'item2', ['item'])
    ]),
    fixtureEl('div', 'wrap', ['wrap'], [
      fixtureEl('span', 'wrapChild', ['child'])
    ]),
    fixtureEl('div', 'menu', ['menu'], [
      fixtureEl('div', 'entry', ['entry'])
    ]),
    fixtureEl('div', 'attrBadge', ['attr-badge']),
    fixtureEl('div', 'idHost', ['id-host'], [
      fixtureEl('div', 'idChild', ['target'])
    ]),
    fixtureEl('div', 'formRow', ['form-row'], [
      fixtureEl('input', 'toggle', ['toggle']),
      fixtureEl('button', 'btnDisabled', ['btn-disabled']),
      fixtureEl('button', 'btnActive', ['btn'])
    ]),
    fixtureEl('div', 'field', ['field'], [
      fixtureEl('input', 'input1', ['input']),
      fixtureEl('span', 'hint', ['hint'])
    ]),
    fixtureEl('div', 'flexRow', ['flex-row'], [
      fixtureEl('div', 'hiddenBox', ['hide'])
    ]),
    fixtureEl('div', 'timer', ['timer'], [fixtureText('00:10')]),
    fixtureEl('img', 'imgHost', ['img-host'])
  ]);
  const extra = [
    pseudoRule('.menu:hover', '::after', { display: 'block', width: 5, height: 4 }, 'HM', 200),
    pseudoRule('.menu:hover .entry', '::before', { display: 'block', width: 11, height: 4 }, 'HV', 201),
    pseudoRule('.menu:hover .entry', '::after', { display: 'block', width: 3, height: 3 }, 'HE', 202),
    pseudoRule('.btn:active', '::before', { display: 'block', width: 7, height: 4 }, 'AC', 203),
    pseudoRule('.attr-badge[title]', '::before', { display: 'block', width: 2, height: 2 }, 'TI', 204),
    pseudoRule('.img-host[src]', '::after', { display: 'block', width: 5, height: 5 }, 'IS', 205)
  ];
  return fixtureFromCss(MAIN_PSEUDO_CSS, root, extra);
}

const MAIN_HOT_CSS = `
  .card.is-selected::before { content: "H"; display: block; width: 44px; height: 9px; }
  .hand .card::after { content: "HA"; display: block; width: 6px; height: 4px; }
  .slot:empty::before { content: "HE"; display: block; width: 14px; height: 4px; }
`;

test('P99 增量 syncPseudo：逐帧等价于全量扫描（类/属性/结构/文本/display/焦点/媒体/规则热变更/回退开关）', () => {
  const compiled = mainPseudoFixture();
  const hotCss = compileCSS(MAIN_HOT_CSS);
  const scenario = (api) => {
    const { root, document, viewport, frame } = api;
    const q = (id) => root.querySelector('#' + id);
    frame('初始帧');
    const cardA = q('cardA');
    const cardB = q('cardB');
    cardA.textContent = '文本';
    frame('cardA 写文本重建伪盒');
    cardA.textContent = '';
    frame('cardA 清文本重建伪盒');
    const hand = q('hand');
    const nextWrap = q('nextWrap');
    cardA.classList.remove('is-selected');
    frame('cardA 移除 is-selected');
    cardA.classList.add('is-selected');
    frame('cardA 加回 is-selected');
    cardA.className = 'card';
    frame('cardA 重设 className');
    cardA.className = 'card is-selected';
    frame('cardA 恢复 className');
    cardA.classList.replace('is-selected', 'plain');
    frame('cardA 替换类');
    cardA.classList.replace('plain', 'is-selected');
    frame('cardA 恢复替换类');
    cardA.classList.toggle('is-selected', false);
    frame('cardA toggle 关闭');
    cardA.classList.toggle('is-selected', true);
    frame('cardA toggle 打开');
    hand.classList.remove('hand');
    frame('祖先 hand 去类');
    hand.classList.add('hand');
    frame('祖先 hand 加类');
    nextWrap.classList.remove('next-card');
    frame('祖先 next-card 去类');
    nextWrap.classList.add('next-card');
    frame('祖先 next-card 加类');
    const attrBadge = q('attrBadge');
    attrBadge.setAttribute('data-label', '步骤一');
    frame('setAttribute data-label');
    attrBadge.dataset.label = '步骤二';
    frame('dataset label');
    attrBadge.removeAttribute('data-label');
    frame('removeAttribute data-label');
    attrBadge.setAttribute('data-step', '2');
    frame('data-step=2');
    attrBadge.removeAttribute('data-step');
    frame('data-step 移除');
    attrBadge.setAttribute('hidden', '');
    frame('setAttribute hidden');
    attrBadge.removeAttribute('hidden');
    frame('removeAttribute hidden');
    attrBadge.hidden = true;
    frame('hidden 属性 true');
    attrBadge.hidden = false;
    frame('hidden 属性 false');
    attrBadge.tabIndex = 0;
    frame('tabIndex 设置');
    attrBadge.removeAttribute('tabindex');
    frame('tabIndex 移除');
    attrBadge.title = 'tip';
    frame('title 设置');
    attrBadge.title = '';
    frame('title 清空');
    const imgHost = q('imgHost');
    imgHost.src = 'a.png';
    frame('src 设置');
    imgHost.removeAttribute('src');
    frame('src 移除');
    const idHost = q('idHost');
    idHost.id = 'renamedHost';
    frame('id setter 改 id');
    idHost.setAttribute('id', 'idHost');
    frame('id setAttribute 恢复');
    const toggle = q('toggle');
    const btnDisabled = q('btnDisabled');
    toggle.checked = true;
    frame('checked true');
    toggle.removeAttribute('checked');
    frame('checked 移除');
    toggle.setAttribute('checked', '');
    frame('checked 属性');
    toggle.checked = false;
    frame('checked false');
    toggle.type = 'checkbox';
    frame('type 改 checkbox');
    btnDisabled.disabled = true;
    frame('disabled true');
    btnDisabled.setAttribute('disabled', '');
    frame('disabled 属性');
    btnDisabled.disabled = false;
    frame('disabled false');
    btnDisabled.removeAttribute('disabled');
    frame('disabled 属性移除');
    const hiddenBox = q('hiddenBox');
    hiddenBox.style.display = 'block';
    frame('隐藏宿主内联 display:block');
    hiddenBox.style.display = 'none';
    frame('隐藏宿主内联 display:none');
    hiddenBox.style.removeProperty('display');
    frame('隐藏宿主内联 display 移除');
    hiddenBox.classList.remove('hide');
    frame('隐藏宿主去 hide 类');
    hiddenBox.classList.add('hide');
    frame('隐藏宿主恢复 hide 类');
    hiddenBox.style.color = 'rgb(9, 8, 7)';
    frame('宿主内联 color');
    hiddenBox.style.removeProperty('color');
    frame('宿主内联 color 移除');
    const slot1 = q('slot1');
    slot1.textContent = 'A';
    frame('slot1 写入文本');
    slot1.textContent = '';
    frame('slot1 清空文本');
    const slotSpan = document.createElement('span');
    slot1.appendChild(slotSpan);
    frame('slot1 插入元素');
    slot1.removeChild(slotSpan);
    frame('slot1 移除元素');
    const wrap = q('wrap');
    wrap.textContent = 'reset';
    frame('wrap 整体替换文本');
    wrap.textContent = '';
    frame('wrap 清空');
    const wrapChild = document.createElement('span');
    wrapChild.className = 'child';
    wrap.appendChild(wrapChild);
    frame('wrap 重建 child');
    wrap.appendChild(document.createTextNode('tail'));
    frame('wrap 追加文本节点');
    const items = q('items');
    const item1 = q('item1');
    const item2 = q('item2');
    const newFirst = document.createElement('li');
    newFirst.className = 'item';
    items.insertBefore(newFirst, item1);
    frame('items 前插新项');
    items.removeChild(newFirst);
    frame('items 移除前插项');
    const newLast = document.createElement('li');
    newLast.className = 'item';
    items.appendChild(newLast);
    frame('items 追加新项');
    items.removeChild(newLast);
    frame('items 移除追加项');
    items.appendChild(item1);
    frame('items 移动 item1 到末尾');
    items.insertBefore(item1, item2);
    frame('items 移动 item1 回首位');
    item1.classList.remove('active');
    frame('item1 去 active');
    item1.classList.add('active');
    frame('item1 加 active');
    const menu = q('menu');
    menu.classList.add('hover');
    frame('menu hover 加类');
    menu.classList.remove('hover');
    frame('menu hover 去类');
    const btnActive = q('btnActive');
    btnActive.classList.add('pressed');
    frame('btn pressed 加类');
    btnActive.classList.remove('pressed');
    frame('btn pressed 去类');
    const input1 = q('input1');
    input1.focus();
    frame('input 聚焦');
    input1.blur();
    frame('input 失焦');
    const timer = q('timer');
    timer.textContent = '09:45';
    frame('timer 同长文本');
    timer.textContent = '99:99';
    frame('timer 再改文本');
    viewport.width = 420;
    setMediaEnvironment(viewport, {});
    recordViewportInvalidation(viewport.width, viewport.height, 1);
    frame('窄视口');
    viewport.width = 800;
    setMediaEnvironment(viewport, {});
    recordViewportInvalidation(viewport.width, viewport.height, 1);
    frame('恢复宽视口');
    api.setFullFallback(true);
    frame('回退开关开启');
    cardB.classList.add('is-selected');
    frame('回退开启期间变更');
    api.setFullFallback(false);
    cardB.classList.remove('is-selected');
    frame('回退关闭后变更');
    setActiveRules(hotCss.rules);
    setActivePseudoRules(hotCss.pseudoRules);
    frame('规则热变更');
    cardA.classList.remove('is-selected');
    frame('热变更期间移除类');
    setActiveRules(compiled.rules);
    setActivePseudoRules(compiled.pseudoRules);
    cardA.classList.add('is-selected');
    frame('规则热恢复并加类');
  };
  const { fullFrames, incrementalFrames } = assertPseudoScenarioEqual('主场景', compiled, scenario);
  const pseudoRows = (frame) => frame.rows.filter((row) => row.pseudo);
  assert.ok(pseudoRows(fullFrames[0]).length >= 10, '初始帧应物化多个伪元素盒');
  assert.ok(fullFrames[0].rows.some((row) => row.pseudo === '::before' && row.text === 'S'), 'cardA ::before 应命中 is-selected 规则');
  assert.ok(incrementalFrames.length > 50, '应覆盖足够多的逐帧变更');
});


function hasPseudoFixture() {
  const root = fixtureEl('body', 'has-body', [], [
    fixtureEl('div', 'hasWrap', ['wrap'], [fixtureEl('span', 'hasBadge', ['badge'])]),
    fixtureEl('div', 'hasCard', ['card']),
    fixtureEl('span', 'hasMarker', ['marker']),
    fixtureEl('div', 'lateWrap', ['wrap']),
    fixtureEl('div', 'note', ['note'], [fixtureEl('span', 'noteFlag', ['flag'])]),
    fixtureEl('div', 'attrCard', ['attr-card'], [fixtureEl('span', 'attrTarget', [])])
  ]);
  const extra = [
    pseudoRule('.wrap:has(.badge)', '::before', { display: 'block', width: 16, height: 6 }, 'H', 300),
    pseudoRule('.card:has(+ .marker)', '::after', { display: 'block', width: 8, height: 4 }, 'P', 301),
    pseudoRule('.card:has(> .badge)', '::before', { display: 'block', width: 12, height: 4 }, 'C', 302),
    pseudoRule('.note:has(.flag:empty)', '::after', { display: 'block', width: 5, height: 4 }, 'E', 303),
    pseudoRule('.attr-card:has([data-on])', '::before', { display: 'block', width: 7, height: 4 }, 'O', 304)
  ];
  return fixtureFromCss('body', root, extra);
}

test('P99 增量 syncPseudo：:has 文本/类/属性/结构翻转逐帧等价', () => {
  const compiled = hasPseudoFixture();
  const scenario = (api) => {
    const { root, document, frame } = api;
    const q = (id) => root.querySelector('#' + id);
    frame('has 初始帧');
    const hasWrap = q('hasWrap');
    const hasBadge = q('hasBadge');
    hasBadge.classList.remove('badge');
    frame('has 后代去 badge');
    hasBadge.classList.add('badge');
    frame('has 后代加 badge');
    const lateWrap = q('lateWrap');
    const inserted = document.createElement('span');
    inserted.className = 'badge';
    lateWrap.appendChild(inserted);
    frame('has 插入 badge 后代');
    lateWrap.removeChild(inserted);
    frame('has 移除 badge 后代');
    const hasCard = q('hasCard');
    hasCard.appendChild(inserted);
    frame('has 直接子 badge');
    hasCard.removeChild(inserted);
    frame('has 移除直接子 badge');
    const markerNew = document.createElement('span');
    markerNew.className = 'marker';
    hasCard.parentElement.insertBefore(markerNew, hasCard.nextElementSibling);
    frame('has 插入邻接 marker');
    hasCard.parentElement.removeChild(markerNew);
    frame('has 移除邻接 marker');
    hasCard.classList.add('card');
    frame('has 主体加 card 类');
    const noteFlag = q('noteFlag');
    noteFlag.textContent = 'x';
    frame('has :empty 后代写文本');
    noteFlag.textContent = '';
    frame('has :empty 后代清文本');
    noteFlag.appendChild(document.createTextNode('y'));
    frame('has :empty 后代加文本节点');
    noteFlag.textContent = '';
    frame('has :empty 后代重置');
    const attrTarget = q('attrTarget');
    attrTarget.setAttribute('data-on', '1');
    frame('has 属性命中');
    attrTarget.removeAttribute('data-on');
    frame('has 属性移除');
    hasWrap.classList.remove('wrap');
    frame('has 主体去 wrap');
    hasWrap.classList.add('wrap');
    frame('has 主体恢复 wrap');
  };
  const { fullFrames } = assertPseudoScenarioEqual(':has 场景', compiled, scenario);
  assert.ok(fullFrames[0].rows.some((row) => row.pseudo && row.text === 'H'), ':has 初始应命中');
  assert.ok(fullFrames[0].rows.some((row) => row.pseudo && row.text === 'E'), ':has(:empty) 初始应命中');
});

function complexPseudoFixture() {
  const root = fixtureEl('body', 'complex-body', [], [
    fixtureEl('div', 'wrapScope', ['wrap'], [
      fixtureEl('div', 'scope', ['scope'], [
        fixtureEl('div', 'scopeChild', ['child'])
      ]),
      fixtureEl('div', 'wrapLeaf', ['leaf'])
    ]),
    fixtureEl('div', 'siblingScope', ['scope'], [fixtureEl('div', 'siblingChild', ['child'])])
  ]);
  const extra = [
    pseudoRule('.scope:not(.wrap .scope)', '::before', { display: 'block', width: 9, height: 4 }, 'N', 400),
    pseudoRule('.scope:is(.wrap .scope) .child', '::after', { display: 'block', width: 7, height: 4 }, 'I', 401),
    pseudoRule('.wrap[class~="flag"] .leaf', '::before', { display: 'block', width: 6, height: 4 }, 'B', 402),
    pseudoRule('.scope:not([data-off]) .child', '::before', { display: 'block', width: 5, height: 4 }, 'A', 403),
    pseudoRule('.scope .child', '::after', { display: 'block', width: 4, height: 4 }, 'S', 404)
  ];
  return fixtureFromCss('body', root, extra);
}

test('P99 增量 syncPseudo：复杂 :not/:is 与 [class] 祖先依赖逐帧等价', () => {
  const compiled = complexPseudoFixture();
  const scenario = (api) => {
    const { root, document, frame } = api;
    const q = (id) => root.querySelector('#' + id);
    frame('complex 初始帧');
    const wrap = q('wrapScope');
    const scope = q('scope');
    const child = q('scopeChild');
    wrap.removeChild(scope);
    root.appendChild(scope);
    frame('complex 移出 wrap');
    wrap.appendChild(scope);
    frame('complex 移回 wrap');
    wrap.classList.add('flag');
    frame('complex wrap 加 flag');
    wrap.classList.remove('flag');
    frame('complex wrap 去 flag');
    scope.setAttribute('data-off', '');
    frame('complex scope 加 data-off');
    scope.removeAttribute('data-off');
    frame('complex scope 去 data-off');
    child.classList.add('extra');
    frame('complex child 加类');
    child.classList.remove('extra');
    frame('complex child 去类');
    child.textContent = 'txt';
    frame('complex child 写文本');
    child.textContent = '';
    frame('complex child 清文本');
    const siblingChild = q('siblingChild');
    siblingChild.appendChild(document.createElement('span'));
    frame('complex sibling 插元素');
  };
  const { fullFrames: complexFrames } = assertPseudoScenarioEqual('complex 场景', compiled, scenario);
  assert.ok(complexFrames.some((frame) => frame.label === 'complex wrap 加 flag' && frame.rows.some((row) => row.pseudo === '::before' && row.text === 'B')), 'wrap[class~="flag"] .leaf 应物化 B 伪盒');
});

function containerPseudoFixture() {
  const root = fixtureEl('body', 'container-body', [], [
    fixtureEl('div', 'box', ['box'], [fixtureEl('span', 'boxInner', ['inner'])]),
    fixtureEl('div', 'boxTwo', ['box'])
  ]);
  const extra = [
    pseudoRule('.box', '::before', { display: 'block', width: 10, height: 4 }, 'B', 500),
    pseudoRule('.box', '::before', { display: 'block', width: 20, height: 4 }, 'Q', 501, {
      container: { name: null, conditions: [{ feature: 'min-width', value: '300px' }] }
    })
  ];
  return fixtureFromCss('body', root, extra);
}

test('P99 增量 syncPseudo：容器查询规则保守走全量路径且逐帧等价', () => {
  const compiled = containerPseudoFixture();
  const safeRules = [
    pseudoRule('.box', '::before', { display: 'block', width: 10, height: 4 }, 'B', 500),
    pseudoRule('.box.on', '::after', { display: 'block', width: 6, height: 4 }, 'ON', 502)
  ];
  const scenario = (api) => {
    const { root, document, frame } = api;
    const q = (id) => root.querySelector('#' + id);
    frame('container 初始帧');
    const box = q('box');
    setContainerSize(box, 500, 100);
    frame('container 登记尺寸');
    setContainerSize(box, 100, 100);
    frame('container 改小尺寸');
    box.classList.add('on');
    frame('container 加类');
    box.setAttribute('data-k', 'v');
    frame('container 加属性');
    box.appendChild(document.createElement('span'));
    frame('container 插元素');
    box.removeChild(box.lastElementChild);
    frame('container 删元素');
    box.style.display = 'none';
    frame('container display none');
    box.style.display = 'block';
    frame('container display block');
    box.textContent = 'changed';
    frame('container 文本替换');
    setActivePseudoRules(safeRules);
    frame('container 切换为安全规则');
    box.classList.remove('on');
    frame('container 安全规则去类');
    box.classList.add('on');
    frame('container 安全规则加类');
    setActivePseudoRules(compiled.pseudoRules);
    frame('container 恢复容器规则');
  };
  assertPseudoScenarioEqual('container 场景', compiled, scenario);
});


function simplePseudoFixture() {
  const root = fixtureEl('body', 'simple-body', [], [
    fixtureEl('div', 'host1', ['host']),
    fixtureEl('div', 'host2', ['host', 'selected']),
    fixtureEl('div', 'other', ['other'])
  ]);
  return fixtureFromCss(`
    .host::before { content: "B"; display: block; width: 5px; height: 5px; }
    .host::after { content: "A"; display: block; width: 6px; height: 6px; }
    .host.selected::before { content: "S"; width: 8px; }
  `, root);
}

test('P99 增量 syncPseudo：简单规则下文本/替换子节点清理伪盒后逐帧等价', () => {
  const compiled = simplePseudoFixture();
  const scenario = (api) => {
    const { root, document, frame } = api;
    const q = (id) => root.querySelector('#' + id);
    frame('simple 初始帧');
    const host1 = q('host1');
    const host2 = q('host2');
    host1.textContent = 'x';
    frame('simple textContent 写文本');
    host1.textContent = '';
    frame('simple textContent 清空');
    host1.innerHTML = '<span>hi</span>';
    frame('simple innerHTML 单元素');
    host1.replaceChildren();
    frame('simple replaceChildren 清空');
    const span = document.createElement('span');
    host1.replaceChildren(span);
    frame('simple replaceChildren 元素');
    host1.textContent = '';
    frame('simple textContent 再清空');
    host1.appendChild(document.createElement('div'));
    frame('simple appendChild 保留伪盒');
    host1.removeChild(host1.lastElementChild);
    frame('simple removeChild 保留伪盒');
    host1.classList.add('selected');
    frame('simple 加 selected 类');
    host1.classList.remove('selected');
    frame('simple 去 selected 类');
    host1.style.display = 'none';
    frame('simple display none');
    host1.style.display = 'block';
    frame('simple display block');
    host2.textContent = 'other';
    frame('simple host2 文本');
    host1.remove();
    frame('simple 移除宿主');
    root.appendChild(host1);
    frame('simple 重新挂载宿主');
  };
  assertPseudoScenarioEqual('simple 场景', compiled, scenario);
});
