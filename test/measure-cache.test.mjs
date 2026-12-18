import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createTextMeasure } from '../src/text/measure.js';

// 纯 Node 的最小 DOM 桩：让 measure 的 DOM 探针/行内量宽走真实分支（probePair、
// probeFontBox、layoutRun 的逐字符 Range），同时用可控的宽度规则暴露缓存键缺字段。
// 宽度规则：小写字母 10，大写字母 12，空格 5 + word-spacing。

const BASE_STYLE = {
  fontFamily: 'TestFont',
  fontSize: '10px',
  fontWeight: '400',
  fontStyle: 'normal',
  fontStretch: '100%',
  letterSpacing: 'normal',
  wordSpacing: '0px',
  fontVariantNumeric: 'normal',
  fontFeatureSettings: 'normal',
  fontKerning: 'auto',
  lineHeight: 'normal',
  textTransform: 'none'
};

const computedOf = (overrides = {}) => ({ ...BASE_STYLE, ...overrides });

function parseWordSpacing(style) {
  const raw = style && style.wordSpacing;
  if (raw == null || raw === '' || raw === 'normal') return 0;
  const n = parseFloat(String(raw));
  return Number.isFinite(n) ? n : 0;
}

function textWidth(text, style) {
  const ws = parseWordSpacing(style);
  let width = 0;
  for (const ch of String(text)) {
    if (ch === ' ') width += 5 + ws;
    else if (ch >= 'A' && ch <= 'Z') width += 12;
    else width += 10;
  }
  return width;
}

function fontSizeOf(el) {
  let node = el;
  while (node) {
    const raw = node.style && node.style.fontSize;
    if (raw) {
      const n = parseFloat(String(raw));
      if (Number.isFinite(n) && n > 0) return n;
    }
    node = node.parentElement;
  }
  return 10;
}

function lineHeightPxOf(el) {
  const raw = el.style && el.style.lineHeight;
  const fs = fontSizeOf(el);
  if (raw == null || raw === '' || raw === 'normal') return fs * 1.2;
  const text = String(raw).trim();
  if (text.endsWith('px')) {
    const n = parseFloat(text);
    if (Number.isFinite(n)) return n;
  }
  const n = parseFloat(text);
  if (!Number.isFinite(n)) return fs * 1.2;
  return n >= 4 ? n : n * fs;
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.style = {};
    this.children = [];
    this.parentElement = null;
    this._text = '';
    this.firstChild = null;
    this._computed = null;
  }
  get textContent() { return this._text; }
  set textContent(value) {
    this._text = String(value == null ? '' : value);
    this.children = [];
    this.firstChild = this._text === ''
      ? null
      : { nodeType: 3, textContent: this._text, nodeValue: this._text, parentElement: this };
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    const list = this.parentElement.children;
    const index = list.indexOf(this);
    if (index >= 0) list.splice(index, 1);
    this.parentElement = null;
  }
  getClientRects() { return [this.getBoundingClientRect()]; }
  getBoundingClientRect() {
    const cssText = String(this.style.cssText || '');
    if (this.tagName === 'SPAN' && cssText.includes('inline-block')) {
      // 探针的零高 marker：top 即行盒基线（这里按行盒高 * 0.8 模拟）。
      const parent = this.parentElement;
      const top = parent ? lineHeightPxOf(parent) * 0.8 : 0;
      return { x: 0, y: 0, left: 0, top, width: 0, height: 0, right: 0, bottom: top };
    }
    if (this.tagName === 'SPAN') {
      // probeFontBox 的 span：高度取父级 normal 行盒。
      const parent = this.parentElement;
      const height = parent ? lineHeightPxOf(parent) : lineHeightPxOf(this);
      const width = textWidth(this._text, parent ? parent.style : this.style);
      return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height };
    }
    const height = lineHeightPxOf(this);
    const width = textWidth(this._text, this.style);
    return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height };
  }
}

const ctx = {
  font: '',
  measureText(text) {
    return {
      width: textWidth(String(text), {}),
      fontBoundingBoxAscent: 8,
      fontBoundingBoxDescent: 2,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2
    };
  }
};

function createFakeRange() {
  return {
    node: null,
    start: 0,
    end: 0,
    setStart(node, offset) { this.node = node; this.start = offset; },
    setEnd(node, offset) { this.end = offset; },
    getClientRects() {
      const wrapper = this.node && this.node.parentElement;
      const text = this.node ? String(this.node.textContent) : '';
      const left = textWidth(text.slice(0, this.start), wrapper ? wrapper.style : {});
      return [{ left, top: 0, width: 0, height: 0 }];
    }
  };
}

const body = new FakeElement('body');
body._computed = computedOf();
const fakeDocument = {
  documentElement: new FakeElement('html'),
  body,
  createElement(tag) {
    const el = new FakeElement(tag);
    if (String(tag).toLowerCase() === 'canvas') el.getContext = () => ctx;
    return el;
  },
  createRange: createFakeRange
};

globalThis.document = fakeDocument;
globalThis.getComputedStyle = (el) => (el && el._computed) || (el && el.style) || {};

after(() => {
  delete globalThis.document;
  delete globalThis.getComputedStyle;
});

function makeHost(overrides = {}) {
  const host = new FakeElement('div');
  body.appendChild(host);
  host._computed = computedOf(overrides);
  return host;
}

test('measure：同一 host 改 line-height 后行盒不返回旧缓存', () => {
  const measure = createTextMeasure();
  const host = makeHost({ lineHeight: '20px' });
  const style20 = { ...BASE_STYLE, lineHeight: '20px' };
  const first = measure.measure(style20, 'abc', { host });
  assert.equal(first.normalLineHeight, 12);
  assert.equal(first.lineBoxHeight, 20);
  assert.equal(first.lineAscent, 16);

  host._computed = computedOf({ lineHeight: '30px' });
  const style30 = { ...BASE_STYLE, lineHeight: '36px' };
  const second = measure.measure(style30, 'abc', { host });
  assert.equal(second.lineBoxHeight, 36, 'line-height 变化后行盒高应跟随新样式');
  assert.equal(second.lineAscent, 28.8, 'line-height 变化后行盒上沿应跟随新样式');
  host.remove();
});

test('measure/advances：同一 host 改 text-transform 后宽度与逐字符步进跟随新样式', () => {
  const measure = createTextMeasure();
  const host = makeHost({ textTransform: 'none' });
  const lowerStyle = { ...BASE_STYLE, textTransform: 'none' };
  const upperStyle = { ...BASE_STYLE, textTransform: 'uppercase' };

  const lower = measure.measure(lowerStyle, 'abc', { host });
  assert.equal(lower.width, 30);
  assert.deepEqual(measure.advances(lowerStyle, 'abc', { host }), [10, 10, 10]);

  host._computed = computedOf({ textTransform: 'uppercase' });
  const upper = measure.measure(upperStyle, 'abc', { host });
  assert.equal(upper.width, 36, 'text-transform 变化后宽度应跟随新样式');
  assert.equal(upper.trimWidth, 36);
  assert.deepEqual(measure.advances(upperStyle, 'abc', { host }), [12, 12, 12], 'advances 应跟随新 text-transform');
  host.remove();
});

test('measure/advances：同一 host 改 word-spacing 后宽度、空格宽与步进跟随新样式', () => {
  const measure = createTextMeasure();
  const host = makeHost({ wordSpacing: '0px' });
  const narrowStyle = { ...BASE_STYLE, wordSpacing: '0px' };
  const wideStyle = { ...BASE_STYLE, wordSpacing: '10px' };

  const narrow = measure.measure(narrowStyle, 'a b', { host });
  assert.equal(narrow.width, 25);
  assert.equal(narrow.spaceWidth, 5);
  assert.deepEqual(measure.advances(narrowStyle, 'a b', { host }), [10, 5, 10]);

  host._computed = computedOf({ wordSpacing: '10px' });
  const wide = measure.measure(wideStyle, 'a b', { host });
  assert.equal(wide.width, 35, 'word-spacing 变化后宽度应跟随新样式');
  assert.equal(wide.spaceWidth, 15, 'word-spacing 变化后空格宽应跟随新样式');
  assert.deepEqual(measure.advances(wideStyle, 'a b', { host }), [10, 15, 10], 'advances 应跟随新 word-spacing');
  host.remove();
});

test('measure：探针 wrapper/marker 重置页面几何样式，避免 #btns span 污染行盒（PAT-35 #173）', () => {
  const created = [];
  const originalCreate = fakeDocument.createElement;
  fakeDocument.createElement = (tag) => {
    const el = originalCreate(tag);
    created.push({ tag: String(tag).toLowerCase(), el });
    return el;
  };
  const host = makeHost();
  try {
    const measure = createTextMeasure();
    const value = measure.measure({ ...BASE_STYLE, lineHeight: '20px' }, 'abc', { host });
    assert.equal(value.lineAscent, 16);
    const wrappers = created.filter((entry) => entry.tag === 'div' && String(entry.el.style.cssText || '').includes('position:absolute'));
    const markers = created.filter((entry) => entry.tag === 'span' && String(entry.el.style.cssText || '').includes('inline-block'));
    assert.ok(wrappers.length > 0, '应创建 probe wrapper');
    assert.ok(markers.length > 0, '应创建 probe marker');
    for (const { el } of wrappers) {
      const css = String(el.style.cssText || '');
      assert.match(css, /margin:0/);
      assert.match(css, /padding:0/);
      assert.match(css, /border:0/);
      assert.match(css, /display:block/);
    }
    for (const { el } of markers) {
      const css = String(el.style.cssText || '');
      assert.match(css, /margin:0/);
      assert.match(css, /padding:0/);
      assert.match(css, /border:0/);
      assert.match(css, /box-sizing:content-box/);
    }
  } finally {
    fakeDocument.createElement = originalCreate;
    host.remove();
  }
});
test('A3：前缀宽与整串宽共享（键含开关态/长度前缀），host 非空不走前缀缓存', () => {
  delete globalThis.__typoraDisablePrefixWidthCache;
  const measure = createTextMeasure({ domProbes: false });
  const style = { ...BASE_STYLE };
  const metrics = measure.measure(style, '2:58', { host: null });
  const advances = measure.advances(style, '2:58', { host: null });
  assert.equal(metrics.width, 40);
  assert.deepEqual(advances, [10, 10, 10, 10]);
  assert.equal(advances.reduce((sum, value) => sum + value, 0), metrics.width, '前缀步进和等于整串宽');
  const sigId = measure.fontSignatureOf(style).id;
  const id = String(sigId);
  const keyOn = 'e:' + id.length + ':' + id + ':4:2:58';
  const keyOff = 'd:' + id.length + ':' + id + ':4:2:58';
  assert.equal(measure.shapingCache.prefixWidth.get(keyOn), metrics.width, '整串节点宽发布到前缀宽缓存');
  assert.equal(measure.shapingCache.prefixWidth.get(keyOff), undefined, '开关态并入键，不跨态读取');
  assert.ok(measure.shapingCache.prefixWidth.entries >= 4);

  globalThis.__typoraDisablePrefixWidthCache = true;
  try {
    const disabled = createTextMeasure({ domProbes: false });
    const m2 = disabled.measure(style, '2:58', { host: null });
    const a2 = disabled.advances(style, '2:58', { host: null });
    assert.equal(JSON.stringify(m2), JSON.stringify(metrics));
    assert.deepEqual(a2, advances);
    assert.equal(disabled.shapingCache.prefixWidth.entries, 0, '开关关闭不写前缀宽缓存');
  } finally {
    delete globalThis.__typoraDisablePrefixWidthCache;
  }

  const hostMeasure = createTextMeasure({ domProbes: false });
  const host = makeHost();
  try {
    hostMeasure.measure({ ...BASE_STYLE, lineHeight: '20px' }, 'abc', { host });
    hostMeasure.advances({ ...BASE_STYLE, lineHeight: '20px' }, 'abc', { host });
    assert.equal(hostMeasure.shapingCache.prefixWidth.entries, 0, 'host 非空旧路径不写前缀缓存');
  } finally {
    host.remove();
  }
});
