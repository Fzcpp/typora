import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTextMeasure } from '../src/text/measure.js';
import { buildRequest } from '../src/layout/rust-backend.js';

// B15 Gate 2 Stage 1：DOM 探针批量化的等价/边界单测（node:test，纯 Node 假 DOM）。
// 假 DOM 的几何规则是确定性的：宽度按字号/字符类 + letter/word-spacing，行高按 fontSize*1.2 或显式 px，
// marker 的 top = 父 wrapper 行高 * 0.8。旧逐探针路径与批处理路径共用同一份假 DOM 几何规则。

const BASE_STYLE = {
  fontFamily: 'TestFont',
  fontSize: '10px',
  fontWeight: '400',
  fontStyle: 'normal',
  fontStretch: '100%',
  letterSpacing: 'normal',
  wordSpacing: 'normal',
  fontVariantNumeric: 'normal',
  fontFeatureSettings: 'normal',
  fontKerning: 'auto',
  lineHeight: 'normal',
  textTransform: 'none'
};

const computedOf = (overrides = {}) => ({ ...BASE_STYLE, ...overrides });

function fontSizeOf(style) {
  const raw = style && style.fontSize;
  const n = parseFloat(String(raw));
  return Number.isFinite(n) && n > 0 ? n : 10;
}

function textWidth(text, style = {}) {
  const scale = fontSizeOf(style) / 10;
  const ls = parseFloat(String((style && style.letterSpacing) || '0')) || 0;
  const ws = parseFloat(String((style && style.wordSpacing) || '0')) || 0;
  let width = 0;
  for (const ch of String(text)) {
    if (ch === ' ') width += (5 + ws) * scale;
    else if (ch >= 'A' && ch <= 'Z') width += 12 * scale;
    else width += 10 * scale;
    width += ls;
  }
  return width;
}

function lineHeightPxOf(el) {
  const fs = fontSizeOf(el && el.style);
  const raw = el && el.style && el.style.lineHeight;
  if (raw == null || raw === '' || raw === 'normal') return fs * 1.2;
  const text = String(raw).trim();
  if (text.endsWith('px')) {
    const n = parseFloat(text);
    return Number.isFinite(n) ? n : fs * 1.2;
  }
  const n = parseFloat(text);
  if (!Number.isFinite(n)) return fs * 1.2;
  return n >= 4 ? n : n * fs;
}

function makeCtx() {
  return {
    font: '',
    letterSpacing: '0px',
    measureText(value) {
      const text = String(value == null ? '' : value);
      const match = /(\d+(?:\.\d+)?)px/.exec(String(this.font || ''));
      const size = match ? Number(match[1]) : 10;
      const width = textWidth(text, { fontSize: size + 'px', letterSpacing: this.letterSpacing, wordSpacing: '0px' });
      return {
        width,
        fontBoundingBoxAscent: size * 0.8,
        fontBoundingBoxDescent: size * 0.2,
        actualBoundingBoxAscent: size * 0.8,
        actualBoundingBoxDescent: size * 0.2
      };
    }
  };
}

class FakeStyle {
  constructor() {
    this._raw = '';
    this._font = '';
  }
  get cssText() { return this._raw; }
  set cssText(value) {
    this._raw = String(value == null ? '' : value);
    for (const key of Object.keys(this)) if (key !== '_raw' && key !== '_font') delete this[key];
    for (const decl of this._raw.split(';')) {
      const at = decl.indexOf(':');
      if (at < 0) continue;
      const key = decl.slice(0, at).trim();
      const val = decl.slice(at + 1).trim();
      if (!key || !val) continue;
      if (key === 'line-height') this.lineHeight = val;
      else if (key === 'font-size') this.fontSize = val;
      else if (key === 'font-family') this.fontFamily = val;
      else if (key === 'font-weight') this.fontWeight = val;
      else if (key === 'font-style') this.fontStyle = val;
      else this[key] = val;
    }
  }
  get font() { return this._font; }
  set font(value) {
    const text = String(value == null ? '' : value).trim();
    this._font = text;
    const parts = text.split(/\s+/);
    let at = 0;
    let fontStyle = 'normal';
    if (parts[at] === 'italic' || parts[at] === 'oblique') { fontStyle = parts[at]; at += 1; }
    let fontWeight = '400';
    if (parts[at] && /^(normal|bold|bolder|lighter|\d{3})$/.test(parts[at])) { fontWeight = parts[at]; at += 1; }
    const sizeToken = parts[at] || '16px'; at += 1;
    const size = sizeToken.split('/')[0];
    const family = parts.slice(at).join(' ') || 'sans-serif';
    this.fontStyle = fontStyle;
    this.fontWeight = fontWeight;
    this.fontSize = size;
    this.fontFamily = family;
  }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.nodeType = 1;
    this.style = new FakeStyle();
    this.children = [];
    this.parentElement = null;
    this._text = '';
    this.firstChild = null;
    this._computed = null;
  }
  get textContent() { return this._text; }
  set textContent(value) {
    this._text = String(value == null ? '' : value);
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.firstChild = this._text === ''
      ? null
      : { nodeType: 3, textContent: this._text, nodeValue: this._text, parentElement: this };
  }
  appendChild(child) {
    if (child.parentElement) child.remove();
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
    if (state.rectFailAt != null) {
      state.rectCalls += 1;
      if (state.rectCalls >= state.rectFailAt) throw new Error('fake probe rect failure');
    }
    const style = this.style || {};
    if (this.tagName === 'SPAN' && /inline-block/.test(style.cssText || '')) {
      const parent = this.parentElement;
      const top = parent ? lineHeightPxOf(parent) * 0.8 : 0;
      return { x: 0, y: 0, left: 0, top, width: 0, height: 0, right: 0, bottom: top };
    }
    if (this.tagName === 'SPAN') {
      const parent = this.parentElement;
      const width = textWidth(this._text, parent ? parent.style : style);
      const height = parent ? lineHeightPxOf(parent) : lineHeightPxOf(this);
      return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height };
    }
    const height = lineHeightPxOf(this);
    const width = textWidth(this._text, style);
    return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height };
  }
}

let state = { rectFailAt: null, rectCalls: 0 };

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

function freshDom() {
  state = { rectFailAt: null, rectCalls: 0 };
  const html = new FakeElement('html');
  const body = new FakeElement('body');
  body._computed = computedOf();
  html.appendChild(body);
  const doc = {
    documentElement: html,
    body,
    createElement(tag) {
      const el = new FakeElement(tag);
      if (String(tag).toLowerCase() === 'canvas') {
        const context = makeCtx();
        el.getContext = () => context;
      }
      return el;
    },
    createRange: createFakeRange
  };
  globalThis.document = doc;
  globalThis.getComputedStyle = (el) => (el && el._computed) || (el && el.style) || {};
  return { doc, html, body };
}

beforeEach(() => {
  freshDom();
  delete globalThis.__typoraMeasureProbe;
  delete globalThis.__typoraDisableMeasureProbeBatch;
  delete globalThis.__typoraDisableCombinedMeasureProbe;
});

after(() => {
  delete globalThis.document;
  delete globalThis.getComputedStyle;
  delete globalThis.__typoraMeasureProbe;
  delete globalThis.__typoraDisableMeasureProbeBatch;
  delete globalThis.__typoraDisableCombinedMeasureProbe;
});

function probeRequests() {
  const styles = [
    { ...BASE_STYLE },
    { ...BASE_STYLE, fontSize: '20px', lineHeight: '24px' },
    { ...BASE_STYLE, fontSize: '12px', lineHeight: 'normal', fontFamily: 'OtherFont' },
    { ...BASE_STYLE, letterSpacing: '1px', wordSpacing: '6px' },
    { ...BASE_STYLE, fontVariantNumeric: 'tabular-nums' },
    { ...BASE_STYLE, fontWeight: '700', fontStyle: 'italic', fontSize: '16px' }
  ];
  const lines = ['normal', '18px', '30px'];
  const texts = ['abc', '', '   ', '中Hg', '打砖块', 'AV 1', 'a b c'];
  const requests = [];
  for (const style of styles) {
    for (const lineHeight of lines) {
      for (const text of texts) {
        requests.push({ style: { ...style, lineHeight }, text, node: {}, options: null });
      }
    }
  }
  requests.push({ style: { ...BASE_STYLE, fontSize: '18px' }, text: 'first line 中', node: {}, options: { styleProbe: true } });
  requests.push({ style: { ...BASE_STYLE }, text: '', node: {}, options: { sample: 'Hg' } });
  return requests;
}

test('prefetchProbes：与逐探针 measure 严格等价（字体/空文本/CJK/空格/variant/lineHeight/styleProbe）', () => {
  const requests = probeRequests();
  const oldMeasure = createTextMeasure();
  const expected = requests.map((r) => oldMeasure.measure(r.style, r.text, r.node, r.options || {}));

  globalThis.__typoraMeasureProbe = {};
  const newMeasure = createTextMeasure();
  const filled = newMeasure.prefetchProbes(requests);
  const afterPrefetch = { ...globalThis.__typoraMeasureProbe };
  assert.ok(filled > 0, '应批量预填探针');
  assert.ok(afterPrefetch.batchCalls > 0);
  assert.equal(afterPrefetch.batchFallbacks || 0, 0);
  assert.equal(afterPrefetch.batchItems, filled);
  assert.equal(afterPrefetch.probeWrappers, filled, '逻辑 wrapper 计数 = 预填项数');

  const actual = requests.map((r) => newMeasure.measure(r.style, r.text, r.node, r.options || {}));
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), '结果 JSON 必须逐字节一致');
  for (let i = 0; i < expected.length; i += 1) assert.deepEqual(actual[i], expected[i], '请求 ' + i);
  assert.equal(globalThis.__typoraMeasureProbe.probeWrappers, afterPrefetch.probeWrappers, '预填后 measure 不应再建 wrapper');
  assert.equal(globalThis.__typoraMeasureProbe.pairedProbeBuilds, afterPrefetch.pairedProbeBuilds);
  assert.equal(globalThis.document.body.children.length, 0, '预取后 body 不应残留 wrapper');
});

test('prefetchProbes：缓存状态（normal 命中仅补 line）、批内去重与 chunk 边界', () => {
  const oldMeasure = createTextMeasure();
  const styleNormal = { ...BASE_STYLE };
  const style30 = { ...BASE_STYLE, lineHeight: '30px' };
  const r1 = { style: styleNormal, text: 'same', node: {}, options: null };
  const r2 = { style: style30, text: 'same', node: {}, options: null };

  globalThis.__typoraMeasureProbe = {};
  const m = createTextMeasure({ probeBatchChunk: 2 });
  assert.equal(m.prefetchProbes([r1]), 1);
  assert.equal(globalThis.__typoraMeasureProbe.pairedProbeBuilds, 1);
  // r2 与 r1 同字体/文本：normal 已缓存，只缺 line30 → 只调度 1 个 line 项，paired 不再 +1
  assert.equal(m.prefetchProbes([r2]), 1);
  const d = globalThis.__typoraMeasureProbe;
  assert.equal(d.batchItems, 2);
  assert.equal(d.probeWrappers, 2);
  assert.equal(d.pairedProbeBuilds, 1);
  assert.deepEqual(m.measure(styleNormal, 'same', {}, {}), oldMeasure.measure(styleNormal, 'same', {}, {}));
  assert.deepEqual(m.measure(style30, 'same', {}, {}), oldMeasure.measure(style30, 'same', {}, {}));

  // 批内去重：10 个完全相同的请求只预取 1 项
  globalThis.__typoraMeasureProbe = {};
  const dupMeasure = createTextMeasure();
  const dupRequests = Array.from({ length: 10 }, () => ({ style: { ...BASE_STYLE }, text: 'dup', node: {}, options: null }));
  assert.equal(dupMeasure.prefetchProbes(dupRequests), 1);
  assert.equal(globalThis.__typoraMeasureProbe.batchItems, 1);

  // chunk 边界：chunk=2 的 7 个唯一项 → 4 块；chunk=32 的 70 个唯一项 → 3 块；每块最多 4 次布局读
  globalThis.__typoraMeasureProbe = {};
  const chunk2 = createTextMeasure({ probeBatchChunk: 2 });
  const seven = Array.from({ length: 7 }, (_, i) => ({ style: { ...BASE_STYLE }, text: 'u' + i, node: {}, options: null }));
  assert.equal(chunk2.prefetchProbes(seven), 7);
  assert.equal(globalThis.__typoraMeasureProbe.batchChunks, 4);
  assert.equal(globalThis.__typoraMeasureProbe.batchLayouts, 16);
  assert.equal(globalThis.document.body.children.length, 0);

  globalThis.__typoraMeasureProbe = {};
  const chunk32 = createTextMeasure();
  const seventy = Array.from({ length: 70 }, (_, i) => ({ style: { ...BASE_STYLE }, text: 'x' + i, node: {}, options: null }));
  assert.equal(chunk32.prefetchProbes(seventy), 70);
  assert.equal(globalThis.__typoraMeasureProbe.batchChunks, 3);
  assert.equal(globalThis.__typoraMeasureProbe.batchLayouts, 12);
  assert.equal(globalThis.document.body.children.length, 0);
});

test('prefetchProbes：读取异常回退（不写半成品键、清理 DOM、measure 走旧路径）', () => {
  const oldMeasure = createTextMeasure();
  const expected = oldMeasure.measure({ ...BASE_STYLE }, 'abc', {}, {});
  freshDom();
  globalThis.__typoraMeasureProbe = {};
  state.rectFailAt = 2; // 第 1 次 normal rect 成功，第 2 次 marker rect 抛错
  state.rectCalls = 0;
  const m = createTextMeasure();
  const filled = m.prefetchProbes([{ style: { ...BASE_STYLE }, text: 'abc', node: {}, options: null }]);
  assert.equal(filled, 0);
  assert.equal(globalThis.__typoraMeasureProbe.batchItems, 0);
  assert.equal(globalThis.__typoraMeasureProbe.batchFallbacks, 1);
  assert.equal(globalThis.document.body.children.length, 0, '异常后必须清理 wrapper/marker');
  state.rectFailAt = null;
  const actual = m.measure({ ...BASE_STYLE }, 'abc', {}, {});
  assert.deepEqual(actual, expected, '回退逐探针后数值仍严格一致');
  assert.equal(globalThis.__typoraMeasureProbe.batchFallbacks, 1);
  assert.ok(globalThis.__typoraMeasureProbe.probeWrappers >= 1, '回退由旧 probePair 建 wrapper');
});

test('prefetchProbes：host 非空 / domProbes=false / 开关关闭 不批处理', () => {
  const body = globalThis.document.body;
  const host = new FakeElement('div');
  body.appendChild(host);
  host._computed = computedOf({ fontSize: '14px', lineHeight: '22px' });
  const hostStyle = { ...BASE_STYLE, fontSize: '14px', lineHeight: '22px' };
  const hostReq = { style: hostStyle, text: 'abc', node: { host }, options: null };
  const plainReq = { style: { ...BASE_STYLE }, text: 'xyz', node: {}, options: null };

  const oldMeasure = createTextMeasure();
  const oldHost = oldMeasure.measure(hostStyle, 'abc', { host }, {});
  const oldPlain = oldMeasure.measure({ ...BASE_STYLE }, 'xyz', {}, {});

  globalThis.__typoraMeasureProbe = {};
  const m = createTextMeasure();
  assert.equal(m.prefetchProbes([hostReq, plainReq]), 1, 'host 非空请求跳过，仅批处理 host 为空项');
  assert.deepEqual(m.measure(hostStyle, 'abc', { host }, {}), oldHost);
  assert.deepEqual(m.measure({ ...BASE_STYLE }, 'xyz', {}, {}), oldPlain);

  globalThis.__typoraMeasureProbe = {};
  const noDom = createTextMeasure({ domProbes: false });
  assert.equal(noDom.prefetchProbes([plainReq]), 0);
  assert.equal(globalThis.__typoraMeasureProbe.batchCalls, undefined);

  globalThis.__typoraMeasureProbe = {};
  globalThis.__typoraDisableMeasureProbeBatch = true;
  const dis = createTextMeasure();
  assert.equal(dis.prefetchProbes([plainReq]), 0);
  assert.equal(globalThis.__typoraMeasureProbe.batchCalls, undefined);
  assert.deepEqual(dis.measure({ ...BASE_STYLE }, 'xyz', {}, {}), oldPlain);
  delete globalThis.__typoraDisableMeasureProbeBatch;

  globalThis.__typoraMeasureProbe = {};
  globalThis.__typoraDisableCombinedMeasureProbe = true;
  const noCombined = createTextMeasure();
  assert.equal(noCombined.prefetchProbes([plainReq]), 0);
  assert.equal(globalThis.__typoraMeasureProbe.batchCalls, undefined);
  assert.deepEqual(noCombined.measure({ ...BASE_STYLE }, 'xyz', {}, {}), oldPlain);
  delete globalThis.__typoraDisableCombinedMeasureProbe;
});

function makeNode(tag, style, children = [], extra = {}) {
  return {
    tagName: tag, tag, style,
    _children: children, children, childNodes: children,
    ...extra
  };
}

function makeText(text) {
  return { tagName: '#text', tag: '#text', nodeType: 3, text, textContent: text, nodeValue: text, children: [], childNodes: [], style: {} };
}

function makeTree() {
  const base = { ...BASE_STYLE, display: 'block', color: '#000' };
  const labelText = makeText('SCORE 中');
  const label = makeNode('span', { ...base, display: 'inline', fontSize: '12px' }, [], { childNodes: [labelText] });
  label._firstLine = { ...base, display: 'inline', fontSize: '14px', lineHeight: '20px' };

  const valueText = makeText('100');
  const value = makeNode('span', { ...base, display: 'inline', fontSize: '20px', lineHeight: '24px' }, [], { childNodes: [valueText] });

  const nestedText = makeText('B');
  const nested = makeNode('span', { ...base, display: 'inline' }, [], { childNodes: [nestedText] });
  const mixed = makeNode('div', { ...base, padding: '4px' }, [], {
    childNodes: [makeText('A'), makeText('   '), nested, makeText('中Hg'), makeText('')]
  });

  const hiddenChild = makeNode('span', { ...base, display: 'inline' }, [], { childNodes: [makeText('secret')] });
  const hidden = makeNode('div', { ...base, display: 'none' }, [], { childNodes: [hiddenChild] });

  const svg = makeNode('svg', { ...base, width: '24px', height: '24px' }, [], { attrs: { viewBox: '0 0 24 24' } });
  const svgWrap = makeNode('div', { ...base }, [], { childNodes: [svg] });

  const pseudo = {
    tagName: 'span', tag: 'span', pseudo: '::before', _pseudo: true, nodeType: 1,
    style: { ...base, display: 'inline' }, _children: [], children: [], childNodes: [], text: ''
  };
  const realText = makeText('P');
  const realSpan = makeNode('span', { ...base, display: 'inline' }, [], { childNodes: [realText] });
  const pseudoHost = {
    tagName: 'div', tag: 'div', style: { ...base }, nodeType: 1,
    _children: [pseudo, realSpan], children: [realSpan], childNodes: [realSpan]
  };

  const empty = makeNode('div', { ...base }, []);
  const white = makeNode('span', { ...base, display: 'inline' }, [], { childNodes: [makeText('  ')] });
  const cjk = makeNode('div', { ...base, fontWeight: '700', textTransform: 'uppercase', wordSpacing: '4px' }, [], { childNodes: [makeText('中Hg abc')] });

  const hud = makeNode('div', { ...base, padding: '4px' }, [label, value, mixed, hidden, svgWrap, pseudoHost, empty, white, cjk]);
  const body = makeNode('body', { ...base, width: '800px', padding: '0px' }, [hud]);
  return { body, hud, label, value, mixed, hidden, svgWrap, pseudoHost, empty, white, cjk };
}

function runVariant({ withPrefetch, disable, deltaMode }) {
  freshDom();
  globalThis.__typoraMeasureProbe = {};
  if (disable) globalThis.__typoraDisableMeasureProbeBatch = true;
  else delete globalThis.__typoraDisableMeasureProbeBatch;
  const tree = makeTree();
  const m = createTextMeasure();
  let prefetchCalls = 0;
  let prefetchRequests = 0;
  const options = {
    measure: (style, text, node, opts) => m.measure(style, text, node, opts),
    advances: (style, text, node, opts) => m.advances(style, text, node, opts),
    firstLineStyleOf: (node) => node._firstLine || null
  };
  if (withPrefetch) {
    options.prefetchMeasures = (requests) => {
      prefetchCalls += 1;
      prefetchRequests += requests.length;
      m.prefetchProbes(requests);
    };
  }
  let delta = null;
  if (deltaMode) {
    delta = { upserts: [], visited: new Set(), cache: new Map(), oldKeys: new Set() };
    options.delta = delta;
  }
  const request = buildRequest(tree.body, { width: 800, height: 600 }, options);
  return { request, delta, prefetchCalls, prefetchRequests, diag: { ...(globalThis.__typoraMeasureProbe || {}) } };
}

test('buildRequest 请求 JSON old vs new 字节级等价（全量 + delta；disable 开关回退等价）', () => {
  const oldFull = runVariant({ withPrefetch: false });
  const newFull = runVariant({ withPrefetch: true });
  const disFull = runVariant({ withPrefetch: true, disable: true });

  assert.ok(oldFull.request.nodes.length >= 12, '树应包含足够多节点');
  assert.match(JSON.stringify(oldFull.request), /"firstLine"/, '应覆盖 first-line 分支');
  assert.equal(JSON.stringify(newFull.request), JSON.stringify(oldFull.request), '全量请求 JSON 必须逐字节相等');
  assert.equal(JSON.stringify(disFull.request), JSON.stringify(oldFull.request), 'disable 开关回退必须逐字节相等');
  assert.equal(newFull.prefetchCalls, 1);
  assert.ok(newFull.prefetchRequests > 20);
  assert.ok((newFull.diag.batchCalls || 0) > 0);
  assert.ok((newFull.diag.batchItems || 0) > 0);
  assert.equal(newFull.diag.batchFallbacks || 0, 0);
  assert.equal(oldFull.prefetchCalls, 0);
  assert.equal(disFull.prefetchCalls, 0, 'disable 开关下不得调用 prefetchMeasures');
  assert.equal(disFull.diag.batchCalls, undefined);

  const oldDelta = runVariant({ withPrefetch: false, deltaMode: true });
  const newDelta = runVariant({ withPrefetch: true, deltaMode: true });
  const disDelta = runVariant({ withPrefetch: true, disable: true, deltaMode: true });
  assert.ok(oldDelta.delta.upserts.length > 0);
  assert.equal(JSON.stringify(newDelta.delta.upserts), JSON.stringify(oldDelta.delta.upserts), 'delta upserts JSON 必须逐字节相等');
  assert.equal(JSON.stringify(disDelta.delta.upserts), JSON.stringify(oldDelta.delta.upserts));
  assert.deepEqual([...newDelta.delta.visited].sort(), [...oldDelta.delta.visited].sort(), 'visited 集合必须一致');
  assert.deepEqual([...disDelta.delta.visited].sort(), [...oldDelta.delta.visited].sort());
  assert.equal(newDelta.delta.cache.size, oldDelta.delta.cache.size);
  assert.ok((newDelta.diag.batchItems || 0) > 0, 'delta 模式同样走批量预填');
  assert.equal(disDelta.prefetchCalls, 0);
});

test('buildRequest 增量二次调用（缓存命中 + 单节点变更）old vs new 字节级等价', () => {
  const runTwoPass = (withPrefetch) => {
    freshDom();
    globalThis.__typoraMeasureProbe = {};
    delete globalThis.__typoraDisableMeasureProbeBatch;
    const tree = makeTree();
    const m = createTextMeasure();
    const options = {
      measure: (style, text, node, opts) => m.measure(style, text, node, opts),
      advances: (style, text, node, opts) => m.advances(style, text, node, opts),
      firstLineStyleOf: (node) => node._firstLine || null,
      delta: { upserts: [], visited: new Set(), cache: new Map(), oldKeys: new Set() }
    };
    if (withPrefetch) options.prefetchMeasures = (requests) => m.prefetchProbes(requests);
    const req1 = buildRequest(tree.body, { width: 800, height: 600 }, options);
    const first = {
      nodesJson: JSON.stringify(req1),
      upsertsJson: JSON.stringify(options.delta.upserts),
      visited: [...options.delta.visited].sort()
    };
    // 第二次：清空本轮 upserts/visited，只改一个文本节点 → 其余走 delta 缓存命中（descendLightBatched 路径）
    options.delta.upserts.length = 0;
    options.delta.visited.clear();
    const changed = tree.cjk.childNodes[0];
    changed.text = '中Hg 变';
    changed.textContent = '中Hg 变';
    changed.nodeValue = '中Hg 变';
    const req2 = buildRequest(tree.body, { width: 800, height: 600 }, options);
    return {
      first,
      second: { nodesJson: JSON.stringify(req2), upsertsJson: JSON.stringify(options.delta.upserts), visited: [...options.delta.visited].sort() },
      diag: { ...(globalThis.__typoraMeasureProbe || {}) }
    };
  };
  const oldRun = runTwoPass(false);
  const newRun = runTwoPass(true);
  assert.equal(newRun.first.nodesJson, oldRun.first.nodesJson);
  assert.equal(newRun.first.upsertsJson, oldRun.first.upsertsJson);
  assert.deepEqual(newRun.first.visited, oldRun.first.visited);
  assert.equal(newRun.second.nodesJson, oldRun.second.nodesJson);
  assert.equal(newRun.second.upsertsJson, oldRun.second.upsertsJson, '二次增量请求 upserts 必须逐字节一致');
  assert.deepEqual(newRun.second.visited, oldRun.second.visited, '二次增量 visited 集合必须一致');
  assert.ok(newRun.second.upsertsJson.length > 2, '单节点变更应产生 upsert');
  assert.ok((newRun.diag.batchCalls || 0) >= 1);
});
