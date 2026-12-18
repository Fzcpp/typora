// 纯 Node 假 DOM/假 canvas 夹具：供 L2b S3 单测（MeasureSurface / 探针 class / 批处理）复用。
// 宽度规则确定性：按字号缩放字符类宽度 + letterSpacing/wordSpacing；行高默认 fontSize*1.2 或显式 px。

export function createFakeTextDom(options = {}) {
  const state = {
    created: { div: 0, span: 0, canvas: 0, other: 0 },
    canvasContexts: [],
    rectCalls: 0,
    rectFailAt: null,
    naturalHeightFor: typeof options.naturalHeightFor === 'function' ? options.naturalHeightFor : null,
  };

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
      else if (ch.codePointAt(0) > 0x2e80) width += 16 * scale;
      else width += 10 * scale;
      width += ls;
    }
    return width;
  }
  function lineHeightPxOf(el, text, forceNormal = false) {
    const fs = fontSizeOf(el && el.style);
    const raw = el && el.style && el.style.lineHeight;
    if (forceNormal || raw == null || raw === '' || raw === 'normal') {
      if (state.naturalHeightFor) return Number(state.naturalHeightFor(String(text == null ? (el && el._text) : text), el && el.style, fs)) || fs * 1.2;
      return fs * 1.2;
    }
    const str = String(raw).trim();
    if (str.endsWith('px')) {
      const n = parseFloat(str);
      return Number.isFinite(n) ? n : fs * 1.2;
    }
    const n = parseFloat(str);
    if (!Number.isFinite(n)) return fs * 1.2;
    return n >= 4 ? n : n * fs;
  }

  function makeCtx() {
    const ctx = {
      font: '',
      letterSpacing: '0px',
      fontKerning: 'auto',
      fontVariantNumeric: 'normal',
      _calls: 0,
      measureText(value) {
        const text = String(value == null ? '' : value);
        this._calls += 1;
        const match = /(\d+(?:\.\d+)?)px/.exec(String(this.font || ''));
        const size = match ? Number(match[1]) : 10;
        const width = textWidth(text, { fontSize: size + 'px', letterSpacing: this.letterSpacing, wordSpacing: '0px' });
        return {
          width,
          fontBoundingBoxAscent: size * 0.8,
          fontBoundingBoxDescent: size * 0.2,
          actualBoundingBoxAscent: size * 0.8,
          actualBoundingBoxDescent: size * 0.2,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: width,
        };
      },
    };
    state.canvasContexts.push(ctx);
    return ctx;
  }

  class FakeStyle {
    constructor() {
      this._raw = '';
      this._font = '';
      this.fontSize = '';
      this.fontFamily = '';
      this.fontWeight = '';
      this.fontStyle = '';
      this.lineHeight = '';
    }
    get cssText() { return this._raw; }
    set cssText(value) {
      this._raw = String(value == null ? '' : value);
      for (const key of Object.keys(this)) {
        if (key !== '_raw' && key !== '_font') delete this[key];
      }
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
        else {
          const camel = key.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          this[camel] = val;
        }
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
      const sizeToken = parts[at] || '16px';
      at += 1;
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
      this.firstChild = this._text === '' ? null : { nodeType: 3, textContent: this._text, nodeValue: this._text, parentElement: this };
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
      state.rectCalls += 1;
      if (state.rectFailAt != null && state.rectCalls >= state.rectFailAt) throw new Error('fake probe rect failure');
      const style = this.style || {};
      const cssText = String(style.cssText || '');
      if (this.tagName === 'SPAN' && /inline-block/.test(cssText)) {
        const parent = this.parentElement;
        const parentText = parent ? parent._text : '';
        const h = parent ? lineHeightPxOf(parent, parentText) : 12;
        return { x: 0, y: 0, left: 0, top: h * 0.8, width: 0, height: 0, right: 0, bottom: h * 0.8 };
      }
      if (this.tagName === 'SPAN') {
        const parent = this.parentElement;
        const width = textWidth(this._text, parent ? parent.style : style);
        const height = parent ? lineHeightPxOf(parent, parent._text) : lineHeightPxOf(this, this._text);
        return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height };
      }
      const width = textWidth(this._text, style);
      const height = lineHeightPxOf(this, this._text);
      return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height };
    }
  }

  const html = new FakeElement('html');
  const body = new FakeElement('body');
  html.appendChild(body);
  body._computed = { fontSize: '10px', fontFamily: 'TestFont', fontWeight: '400', fontStyle: 'normal', fontStretch: '100%', letterSpacing: 'normal', wordSpacing: '0px', fontVariantNumeric: 'normal', fontFeatureSettings: 'normal', fontKerning: 'auto', lineHeight: 'normal', textTransform: 'none' };
  const fakeDocument = {
    documentElement: html,
    body,
    createElement(tag) {
      const name = String(tag).toLowerCase();
      if (name === 'div') state.created.div += 1;
      else if (name === 'span') state.created.span += 1;
      else if (name === 'canvas') state.created.canvas += 1;
      else state.created.other += 1;
      const el = new FakeElement(tag);
      if (name === 'canvas') {
        const ctx = makeCtx();
        el.getContext = () => ctx;
      }
      return el;
    },
    createRange() {
      return {
        node: null, start: 0, end: 0,
        setStart(node, offset) { this.node = node; this.start = offset; },
        setEnd(node, offset) { this.end = offset; },
        getClientRects() {
          const wrapper = this.node && this.node.parentElement;
          const text = this.node ? String(this.node.textContent) : '';
          const left = textWidth(text.slice(0, this.start), wrapper ? wrapper.style : {});
          return [{ left, top: 0, width: 0, height: 0 }];
        },
      };
    },
  };
  if (options.install !== false) {
    globalThis.document = fakeDocument;
    globalThis.getComputedStyle = (el) => (el && el._computed) || (el && el.style) || {};
  }
  return {
    state,
    document: fakeDocument,
    html,
    body,
    FakeElement,
    restore() {
      try { delete globalThis.document; } catch { /* ignore */ }
      try { delete globalThis.getComputedStyle; } catch { /* ignore */ }
    },
  };
}

export const FAKE_TEXT_BASE_STYLE = {
  fontFamily: 'TestFont',
  fontSize: '10px',
  fontWeight: '400',
  fontStyle: 'normal',
  fontStretch: 'normal',
  letterSpacing: 'normal',
  wordSpacing: 'normal',
  fontVariantNumeric: 'normal',
  fontFeatureSettings: 'normal',
  fontKerning: 'auto',
  lineHeight: 'normal',
  textTransform: 'none',
};
