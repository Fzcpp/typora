import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createTextMeasure } from '../src/text/measure.js';
import { buildRequest } from '../src/layout/rust-backend.js';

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

test('PAT-12 A：measure 提供 chWidth = 当前字体 "0" advance（无 letter-spacing）', () => {
  const measure = createTextMeasure();
  const style = { ...BASE_STYLE, fontSize: '14px', letterSpacing: '4px' };
  const value = measure.measure(style, 'abc', { host: null });
  assert.equal(value.chWidth, 10, 'chWidth 应取 canvas measureText("0").width，不受字距影响');
  const host = makeHost({ letterSpacing: '4px' });
  const hosted = measure.measure(style, 'abc', { host });
  assert.equal(hosted.chWidth, 10, '有 host 时 chWidth 仍按无字距的 "0" 量');
  host.remove();
});

test('PAT-12 B：无 DOM host 时 trimWidth 用裁剪后文本量，不回退未裁全宽', () => {
  const measure = createTextMeasure();
  const trailing = measure.measure(BASE_STYLE, '开始奔跑 ', { host: null });
  assert.equal(trailing.width, 45, '全宽 = 4*10 + 空格5');
  assert.equal(trailing.trimWidth, 40, '尾随空格不能算进 trimWidth');
  const leading = measure.measure(BASE_STYLE, ' 奔跑', { host: null });
  assert.equal(leading.width, 25);
  assert.equal(leading.trimWidth, 20, '前导空格不能算进 trimWidth');
  const blank = measure.measure(BASE_STYLE, '   ', { host: null });
  assert.equal(blank.width, 15);
  assert.equal(blank.trimWidth, 0, '纯空白 trim 后宽为 0');
  const plain = measure.measure(BASE_STYLE, 'abc', { host: null });
  assert.equal(plain.trimWidth, plain.width, '无首尾空白时 trimWidth 等于原宽');
});

test('PAT-12 B：有 DOM host 时 trimWidth 走布局探针 trimRun', () => {
  const measure = createTextMeasure();
  const host = makeHost();
  const value = measure.measure(BASE_STYLE, '开始奔跑 ', { host });
  assert.equal(value.width, 45);
  assert.equal(value.trimWidth, 40, '有 host 时 trimWidth 由 trimRun 给出');
  host.remove();
});

test('PAT-12 B 回退开关 __typoraDisableTrimWidth=true 恢复旧全宽回退', () => {
  const previous = globalThis.__typoraDisableTrimWidth;
  globalThis.__typoraDisableTrimWidth = true;
  try {
    const measure = createTextMeasure();
    const trailing = measure.measure(BASE_STYLE, '开始奔跑 ', { host: null });
    assert.equal(trailing.trimWidth, 45, '开关打开时恢复旧行为：trimWidth 回退未裁全宽');
    const blank = measure.measure(BASE_STYLE, '   ', { host: null });
    assert.equal(blank.trimWidth, 15, '纯空白也回退全宽（旧语义）');
  } finally {
    if (previous === undefined) delete globalThis.__typoraDisableTrimWidth;
    else globalThis.__typoraDisableTrimWidth = previous;
  }
});

test('PAT-12 A：buildRequest 注入 chWidth 到节点样式，回退开关不注入', () => {
  const measure = (style, text) => {
    const s = String(text == null ? '' : text);
    return {
      width: s.length * 10, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20,
      xHeight: 7, trimWidth: s.trim().length * 10, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
      chWidth: 7.546875
    };
  };
  const advances = (style, text) => Array.from(String(text || '')).map(() => 10);
  const textNode = { tagName: '#text', tag: '#text', nodeType: 3, text: 'HI', textContent: 'HI', children: [], childNodes: [], style: {} };
  const child = { tagName: 'div', tag: 'div', style: { fontSize: '14px', lineHeight: '20px' }, children: [], childNodes: [textNode], text: '' };
  const root = { tagName: 'body', tag: 'body', style: { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, children: [child], childNodes: [child], text: '' };
  const request = buildRequest(root, { width: 800, height: 600 }, { measure, advances });
  const node = request.nodes.find((n) => n.tag === 'div');
  assert.equal(node.style.chWidth, '7.546875px', 'chWidth 应随样式注入内核');
  const previous = globalThis.__typoraDisableChLength;
  globalThis.__typoraDisableChLength = true;
  try {
    const disabled = buildRequest(root, { width: 800, height: 600 }, { measure, advances });
    const offNode = disabled.nodes.find((n) => n.tag === 'div');
    assert.equal(offNode.style.chWidth, undefined, '开关打开时不得注入 chWidth');
  } finally {
    if (previous === undefined) delete globalThis.__typoraDisableChLength;
    else globalThis.__typoraDisableChLength = previous;
  }
});
