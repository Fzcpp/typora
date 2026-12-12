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
const kernel = {
  layout(request) {
    const input = new TextEncoder().encode(JSON.stringify(request));
    const pointer = api.alloc(input.length);
    new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
    const length = api.layout_len(pointer, input.length);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
  }
};

const node = (tag, style, children = [], textNode = null) => ({
  tagName: tag,
  tag,
  style,
  _children: children,
  children,
  childNodes: textNode ? [textNode, ...children] : children,
  text: ''
});

const textOf = (text) => ({ tagName: '#text', tag: '#text', nodeType: 3, text, textContent: text, children: [], childNodes: [], style: {} });

function layoutRoot(root, width = 800, height = 600) {
  // 确定性度量：每字 10px、行高按样式 lineHeight（20px）。
  const measure = (style, text) => {
    const value = text == null ? "" : String(text);
    const width = Array.from(value).length * 10;
    return {
      width, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7,
      trimWidth: width, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20
    };
  };
  const advances = (style, text) => Array.from(String(text || "")).map(() => 10);
  const response = kernel.layout(buildRequest(root, { width, height }, { measure, advances }));
  applyBoxes(root, response);
  return root;
}

const TD_STYLE = {
  display: 'table-cell', boxSizing: 'border-box',
  paddingTop: '4px', paddingRight: '6px', paddingBottom: '4px', paddingLeft: '6px',
  borderTopWidth: '1px', borderRightWidth: '1px', borderBottomWidth: '1px', borderLeftWidth: '1px',
  fontSize: '14px', lineHeight: '20px'
};

function td(text, extra = {}, spans = {}) {
  const cell = node('td', { ...TD_STYLE, ...extra }, [], textOf(text));
  Object.assign(cell, spans);
  return cell;
}

const tr = (...cells) => node('tr', { display: 'table-row' }, cells);

function tableOf(rows, extra = {}) {
  return node('table', {
    display: 'table', borderCollapse: 'separate', borderSpacing: '0px',
    fontSize: '14px', lineHeight: '20px', ...extra
  }, rows);
}

const bodyOf = (...kids) => node('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, kids);

test('表格：border-spacing 在格子周围与之间留白，表宽收缩到自然宽', () => {
  const a = td('A'), b = td('BB'), c = td('CCC'), d = td('D');
  const table = tableOf([tr(a, b), tr(c, d)], { borderSpacing: '6px 4px' });
  layoutRoot(bodyOf(table));
  // 列宽 = max(文本)+padding12+border2：col1 = 30+14=44，col2 = 20+14=34；表宽 = 44+34+6*3 = 96。
  assert.equal(table.layout.w, 96);
  assert.equal(a.layout.x, 6);
  assert.equal(b.layout.x, 56); // 6 + 44 + 6
  assert.equal(c.layout.y, 38); // 4 + 行高30 + 4
  assert.equal(table.layout.h, 72); // 4 + 30 + 4 + 30 + 4
});

test('表格：colspan 占两列且缺口均摊，rowspan 让下一行跳过被占列', () => {
  const span = td('SPAN', {}, { colSpan: 2 });
  const c = td('C');
  const r = td('R', {}, { rowSpan: 2 });
  const d = td('D'), e = td('E'), f = td('F'), g = td('G');
  const table = tableOf([tr(span, c), tr(r, d, e), tr(f, g)]);
  layoutRoot(bodyOf(table));
  // 单跨列宽各 24（10 字宽 + 14）；SPAN 需要 40+14=54 > 48，缺口 6 均摊 → 两列各 27。
  assert.equal(span.layout.w, 54);
  assert.equal(c.layout.x, 54);
  assert.equal(r.layout.h, 60); // 两行 30+30（spacing 0）
  assert.equal(f.layout.x, d.layout.x); // 第三行首格被 rowspan 占位，F 落到第二列
  assert.equal(f.layout.y, 60);
});

test('表格：table-layout fixed 按首行指定宽强制列宽，其余均分', () => {
  const a = td('aaaaaaaaaaaaaaaaaaaa', { width: '80px' });
  const b = td('B'), c = td('C');
  const table = tableOf([tr(a, b, c)], { tableLayout: 'fixed', width: '300px' });
  layoutRoot(bodyOf(table));
  assert.equal(table.layout.w, 300);
  assert.equal(a.layout.w, 80);
  assert.equal(b.layout.x, 80);
  assert.equal(b.layout.w, 110);
  assert.equal(c.layout.x, 190);
});

test('表格：caption-side bottom 放到网格下方且文本居中', () => {
  const a = td('A'), b = td('B');
  const caption = node('caption', {
    display: 'table-caption', captionSide: 'bottom', textAlign: '-webkit-center',
    fontSize: '14px', lineHeight: '20px'
  }, [], textOf('CAP'));
  const table = tableOf([caption, tr(a, b)]);
  layoutRoot(bodyOf(table));
  assert.equal(caption.layout.y, a.layout.y + a.layout.h);
  assert.equal(table.layout.h, 50); // 行 30 + caption 20
  const line = (caption.lines || [])[0];
  assert.ok(line, 'caption 应有文本行');
  // -webkit-center 等价 center：行起点 = (表宽 - 文本宽) / 2。
  assert.ok(Math.abs(line.x - (table.layout.w - line.width) / 2) < 0.6, `caption 行 x=${line.x} 应居中`);
});

test('表格：collapse 边框居中于格线，格子含半边框、表外缘再补半边', () => {
  const bw = { borderTopWidth: '2px', borderRightWidth: '2px', borderBottomWidth: '2px', borderLeftWidth: '2px' };
  const a = td('A', bw), b = td('BB', bw), c = td('CCC', bw), d = td('D', bw);
  const table = tableOf([tr(a, b), tr(c, d)], { borderCollapse: 'collapse' });
  layoutRoot(bodyOf(table));
  // 列宽同 separate 口径（文本+padding+整边框 4 的一半两边各半 = +2）：
  // col1 = 30+12+2 = 44，col2 = 20+12+2 = 34；表宽 = 44+34+左半1+右半1 = 80。
  assert.equal(a.layout.x, 1);
  assert.equal(b.layout.x, 45);
  assert.equal(table.layout.w, 80);
  assert.equal(table.layout.h, 62); // 半边框 1 + 30 + 30 + 半边框 1
});
