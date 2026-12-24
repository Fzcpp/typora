import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode, stickyTranslationOf, setMediaEnvironment, mediaViewportOf } from '../src/ui/tree.js';
import { hitTest } from '../src/ui/events.js';

function make({ tag = 'div', x = 0, y = 0, w = 100, h = 100, style = {}, parent } = {}) {
  const node = new UINode(tag);
  node.layout = { x, y, w, h };
  Object.assign(node.style, style);
  if (parent) parent.appendChild(node);
  return node;
}

test('scrollTop / scrollLeft 按内容范围钳制', () => {
  const view = make({ w: 100, h: 100, style: { overflow: 'auto' } });
  make({ x: 10, y: 10, w: 40, h: 20, parent: view });
  make({ x: 10, y: 180, w: 40, h: 20, parent: view });
  assert.equal(view.scrollHeight, 200);
  assert.equal(view.clientHeight, 100);

  view.scrollTop = 999;
  assert.equal(view.scrollTop, 100);
  view.scrollTop = -20;
  assert.equal(view.scrollTop, 0);
  assert.equal(view.scrollWidth, 100);
  assert.equal(view.scrollLeft, 0);
});

test('scrollTo / scrollBy / scrollIntoView 更新偏移并派发 scroll', () => {
  const view = make({ w: 100, h: 50, style: { overflowY: 'scroll' } });
  const far = make({ x: 0, y: 200, w: 10, h: 10, parent: view });
  let events = 0;
  view.addEventListener('scroll', () => { events += 1; });

  view.scrollTo({ top: 40 });
  assert.equal(view.scrollTop, 40);
  view.scrollBy({ top: 20 });
  assert.equal(view.scrollTop, 60);
  view.scrollTo(0, 40);
  far.scrollIntoView();
  assert.equal(view.scrollTop, 160);
  assert.ok(events >= 3);
});

test('position: sticky 在滚动容器里按 top 偏移并夹在父块内', () => {
  const view = make({ w: 200, h: 100, style: { overflow: 'auto' } });
  const wrap = make({ x: 0, y: 0, w: 200, h: 300, parent: view });
  const bar = make({
    x: 0, y: 80, w: 50, h: 20,
    style: { position: 'sticky', top: '10px' }, parent: wrap
  });
  make({ x: 0, y: 180, w: 10, h: 10, parent: wrap });
  view.scrollTop = 80;
  assert.deepEqual(stickyTranslationOf(bar), { x: 0, y: 10 });
  view.scrollTop = 90;
  assert.deepEqual(stickyTranslationOf(bar), { x: 0, y: 20 });
});

test('文档根为 0 高度时，绝对定位子树仍能被命中', () => {
  const doc = { body: null };
  const body = new UINode('body');
  body.layout = { x: 0, y: 0, w: 100, h: 0 };
  body._ownerDocument = doc;
  doc.body = body;
  const scroller = new UINode('div');
  scroller.layout = { x: 10, y: 10, w: 80, h: 40 };
  scroller.style.overflow = 'auto';
  const row = new UINode('div');
  row.layout = { x: 14, y: 14, w: 72, h: 20 };
  row.attrs.class = 'row';
  body.appendChild(scroller);
  scroller.appendChild(row);

  assert.equal(hitTest(body, 20, 20), row, '子项命中');
  assert.equal(hitTest(body, 88, 45), scroller, '容器内、子项外命中容器');
  assert.equal(hitTest(body, 150, 20), body, '空白处命中文档根');
});

test('滚动后按视觉位置命中，静态旧位置不命中', () => {
  const doc = { body: null };
  const body = new UINode('body');
  body.layout = { x: 0, y: 0, w: 100, h: 0 };
  body._ownerDocument = doc;
  doc.body = body;
  const scroller = new UINode('div');
  scroller.layout = { x: 0, y: 0, w: 100, h: 50 };
  scroller.style.overflow = 'auto';
  const row = new UINode('div');
  row.layout = { x: 0, y: 40, w: 100, h: 20 };
  const spacer = new UINode('div');
  spacer.layout = { x: 0, y: 120, w: 10, h: 10 };
  body.appendChild(scroller);
  scroller.appendChild(row);
  scroller.appendChild(spacer);
  scroller.scrollTop = 30;

  assert.equal(hitTest(body, 50, 20), row, '滚动后命中新位置');
  assert.equal(hitTest(body, 50, 45), scroller, '静态旧位置只命中容器');
});

function frameOf({ pt = 0, pr = 0, pb = 0, pl = 0, bt = 0, br = 0, bb = 0, bl = 0 } = {}) {
  return { paddingTop: pt, paddingRight: pr, paddingBottom: pb, paddingLeft: pl, borderTop: bt, borderRight: br, borderBottom: bb, borderLeft: bl };
}

test('N3/#210 scrollHeight 计入 padding-bottom，scrollTop=99999 自动钳位到 Chrome 值 580/280', () => {
  // Chrome 159 实测（.scroller 358x300 border-box, padding 18px 16px, overflow-y:auto, 内块500 + CTA44）：
  // scrollHeight=580、scrollTop 钳位 280（修复前 Typora 为 562/262，差值恰漏掉的底 padding 18px）。
  const view = make({ w: 358, h: 300, style: { overflowY: 'auto', overflow: 'auto', boxSizing: 'border-box', padding: '18px 16px', paddingBottom: '18px' } });
  view._frame = frameOf({ pt: 18, pr: 16, pb: 18, pl: 16 });
  make({ y: 18, w: 326, h: 500, parent: view });
  make({ y: 518, w: 326, h: 44, parent: view });
  assert.equal(view.clientHeight, 300);
  assert.equal(view.scrollHeight, 580);
  view.scrollTop = 99999;
  assert.equal(view.scrollTop, 280);
  assert.equal(view.scrollTop, view.scrollHeight - view.clientHeight);
  view.scrollTop = -5;
  assert.equal(view.scrollTop, 0);
});

test('N3 scrollHeight 在 padding-bottom 大于内容溢出、border/padding 组合与 lengthPx 单位解析下的语义', () => {
  // border-top 6 / border-bottom 6 / padding-top 10 / padding-bottom 14，内容相对 padding box 顶 310 → sh=324，ch=108，maxST=216。
  const bordered = make({ y: 10, w: 120, h: 120, style: { overflow: 'auto', borderTopWidth: 6, borderBottomWidth: 6, paddingTop: 10, paddingBottom: 14 } });
  bordered._frame = frameOf({ pt: 10, pb: 14, bt: 6, bb: 6, pl: 0, pr: 0 });
  make({ y: 10 + 16, w: 90, h: 300, parent: bordered }); // 子盒顶=borderTop6+paddingTop10=16
  assert.equal(bordered.clientTop, 6);
  assert.equal(bordered.clientHeight, 108);
  assert.equal(bordered.scrollHeight, 324); // 10+300+14=324（不把 borderBottom 重复加进来）
  bordered.scrollTop = 99999;
  assert.equal(bordered.scrollTop, 216);

  // em / % / 无 _frame 回退路径：必须走 lengthPx 而非裸 parseFloat 忽略单位。
  const emBox = make({ w: 200, h: 100, style: { overflow: 'auto', fontSize: '10px', paddingBottom: '2em' } });
  make({ y: 0, w: 80, h: 120, parent: emBox }); // 内容底 120（此处子盒从0起）→ 120 + 20 = 140
  assert.equal(emBox.scrollHeight, 140);

  const pctBox = make({ w: 200, h: 100, style: { overflow: 'auto', fontSize: '16px', paddingBottom: '10%' } });
  make({ y: 0, w: 80, h: 120, parent: pctBox }); // % padding 参考宽 200 → 20px
  assert.equal(pctBox.scrollHeight, 140);

  // 自身宽 200 但父包含块宽 400：10% 必须按父包含块宽解析为 40px（与 Chrome CSS 规则一致）
  const pctParent = make({ w: 400, h: 100, style: { overflow: 'auto' } });
  const pctChild = make({ w: 200, h: 100, style: { overflow: 'auto', fontSize: '16px', paddingBottom: '10%' }, parent: pctParent });
  make({ y: 0, w: 80, h: 120, parent: pctChild }); // 内容底 120 + 40 = 160
  assert.equal(pctChild.scrollHeight, 160);

  // padding-bottom 很大但内容不溢出（contentBottom 110 + pb 40 = 150 vs clientHeight 100 → 150；小内容则回落 clientHeight）
  const shortBox = make({ w: 200, h: 100, style: { overflow: 'auto', paddingBottom: '40px' } });
  shortBox._frame = frameOf({ pb: 40 });
  make({ y: 10, w: 80, h: 30, parent: shortBox });
  assert.equal(shortBox.scrollHeight, 100, '短内容仍由 clientHeight 兜底');
  const bigPadBox = make({ w: 200, h: 100, style: { overflow: 'auto', paddingBottom: '60px' } });
  bigPadBox._frame = frameOf({ pb: 60 });
  make({ y: 10, w: 80, h: 50, parent: bigPadBox }); // 内容底 60 + pb 60 = 120 > ch 100
  assert.equal(bigPadBox.scrollHeight, 120);
  bigPadBox.scrollTop = 99999;
  assert.equal(bigPadBox.scrollTop, 20);
});

test('N3 非滚动容器 overflow:visible / clip 与 Chrome 一致不重复加底 padding，hidden 可编程滚动计入', () => {
  const visible = make({ w: 358, h: 300, style: { overflowY: 'visible', overflow: 'visible', paddingBottom: '18px' } });
  visible._frame = frameOf({ pt: 18, pb: 18 });
  make({ y: 18, w: 200, h: 500, parent: visible });
  make({ y: 518, w: 200, h: 44, parent: visible }); // 底 562（相对 padding box 顶 562）
  assert.equal(visible.scrollHeight, 562, 'Chrome overflow:visible 下为 562 而非 580');

  const clip = make({ w: 300, h: 100, style: { overflow: 'clip', overflowY: 'clip', paddingBottom: '20px' } });
  clip._frame = frameOf({ pb: 20 });
  make({ y: 0, w: 100, h: 300, parent: clip });
  assert.equal(clip.scrollHeight, 300, 'Chrome overflow:clip 下不计底 padding');

  const hidden = make({ w: 300, h: 100, style: { overflow: 'hidden', paddingBottom: '20px' } });
  hidden._frame = frameOf({ pb: 20 });
  make({ y: 0, w: 100, h: 300, parent: hidden });
  assert.equal(hidden.scrollHeight, 320, 'Chrome overflow:hidden 计入底 padding');
  hidden.scrollTop = 99999;
  assert.equal(hidden.scrollTop, hidden.scrollHeight - hidden.clientHeight);
});

test('N3 padding-bottom=0 时与基线公式完全一致，且 scrollWidth 保持原逻辑不变', () => {
  for (const overflow of ['auto', 'scroll', 'visible']) {
    const view = make({ y: 20, w: 120, h: 80, style: { overflow, paddingBottom: '0px', paddingRight: '25px' } });
    view._frame = frameOf({ pb: 0, pr: 25, bt: 4, bb: 4, bl: 5, br: 5 });
    make({ x: 15, y: 35, w: 40, h: 120, parent: view }); // 底=155，右=55
    const legacyHeight = Math.max(view.clientHeight, 155 - 20 - view.clientTop);
    assert.equal(view.scrollHeight, legacyHeight, `overflow=${overflow} pb=0 与旧公式完全一致`);
    // 横向 scrollWidth 本单不动：仍按旧公式不含 paddingRight
    assert.equal(view.scrollWidth, Math.max(view.clientWidth, 120 - 0 - view.clientLeft));
  }
});

test('N3 嵌套滚动容器各自用自身 paddingBottom，祖先/子孙互不改写对方范围', () => {
  const outer = make({ y: 0, w: 220, h: 180, style: { overflow: 'auto', paddingBottom: '20px' } });
  outer._frame = frameOf({ pb: 20 });
  const inner = make({ x: 10, y: 10, w: 200, h: 100, style: { overflow: 'auto', paddingBottom: '12px' }, parent: outer });
  inner._frame = frameOf({ pb: 12 });
  make({ x: 10, y: 10, w: 180, h: 150, parent: inner }); // 内层子内容底 160
  make({ x: 10, y: 120, w: 180, h: 60, parent: outer }); // 外层后续块底 180

  // 内层只含自身底 padding（内容相对 padding 顶 150 + pb 12 = 162），不受外层 20px 底 padding 影响
  const innerBefore = inner.scrollHeight;
  assert.equal(innerBefore, 162);
  assert.equal(outer.scrollHeight, Math.max(outer.clientHeight, (160 > 180 ? 160 : 180) + 20), '外层含自身 pb=20 且 max 正确');

  outer._frame.paddingBottom = 80;
  assert.equal(inner.scrollHeight, innerBefore, '改祖先 paddingBottom 不改变嵌套滚动子容器 scrollHeight');

  inner._frame.paddingBottom = 30;
  assert.equal(inner.scrollHeight, 180, '内层内容底相对值更新为 150+30');
});

// ---- #213：clientWidth/clientHeight 扣 border（_frame 存在与缺失两路防双扣）+ box-sizing 两模式宽度 + 行内含块子盒内宽 ----
import { readFileSync } from 'node:fs';
import { buildRequest, applyBoxes } from '../../src/layout/rust-backend.js';
import { createWasmKernel } from '../../src/layout/wasm-kernel.js';

test('#213 clientWidth/clientHeight/clientLeft/clientTop 在 _frame 缺失时按计算 border 扣减、_frame 存在时不重复扣', () => {
  const borderStyle = {
    boxSizing: 'border-box', borderLeftWidth: '3px', borderRightWidth: '4px', borderTopWidth: '2px', borderBottomWidth: '5px',
  };
  // Rust writeNodeBox 路径：只写 layout/contentLayout，_frame 为 null
  for (const boxSizing of ['border-box', 'content-box']) {
    const el = make({ w: 178, h: 123, style: { ...borderStyle, boxSizing } });
    el._frame = null;
    assert.equal(el.clientWidth, 171, boxSizing + ': clientWidth = border-box 178 - borderX 7（不含 padding 26 不参与扣除）');
    assert.equal(el.clientHeight, 116);
    assert.equal(el.clientLeft, 3);
    assert.equal(el.clientTop, 2);
  }
  // JS 布局路径：_frame 存在时只信 _frame，即使 style/_computed 里有更大的 border 宽度也不重复扣
  const framed = make({ w: 178, h: 123, style: { ...borderStyle, borderLeftWidth: '20px', borderTopWidth: '20px' } });
  framed._frame = frameOf({ bl: 3, br: 4, bt: 2, bb: 5, pl: 12, pr: 12 });
  assert.equal(framed.clientWidth, 171, '有 _frame 时不得再扣 _computed 的 borderLeftWidth=20');
  assert.equal(framed.clientHeight, 116);
  assert.equal(framed.clientLeft, 3);
  assert.equal(framed.clientTop, 2);
});

test('#213 box-sizing 两模式真实内核布局：border-box 与 content-box 的 layout.w/contentLayout.w/clientWidth 一致且不双扣 border', async () => {
  const bytes = readFileSync(new URL('../../layout-kernel/dist/layout_kernel.wasm', import.meta.url));
  const kernel = createWasmKernel((await WebAssembly.instantiate(bytes, {})).instance.exports);
  const pad12Border1 = {
    display: 'block', width: '178px', paddingTop: '12px', paddingRight: '12px', paddingBottom: '12px', paddingLeft: '12px',
    borderTopWidth: '1px', borderRightWidth: '1px', borderBottomWidth: '1px', borderLeftWidth: '1px',
  };
  // content-box 同外宽需把 CSS width 设为内容宽 152（152+24+2 = 178）
  for (const [boxSizing, cssW] of [['border-box', '178px'], ['content-box', '152px']]) {
    const st = { ...pad12Border1, boxSizing, width: cssW };
    const raw = {
      tagName: 'div', tag: 'div', nodeType: 1, style: st, text: '',
      _children: [], children: [], childNodes: [],
    };
    const body = { tagName: 'body', tag: 'body', nodeType: 1, style: { margin: '0px' }, text: '', _children: [raw], children: [raw], childNodes: [raw] };
    const resp = kernel.layout(buildRequest(body, { width: 390, height: 844 }, { measure: () => null }));
    applyBoxes(body, resp);
    const u = new UINode('div');
    u.layout = { ...raw.layout };
    u.contentLayout = { ...raw.contentLayout };
    u.style = { ...st };
    u._frame = null;
    assert.ok(Math.abs(u.layout.w - 178) < 0.5, boxSizing + ': border-box 外宽 layout.w=178，实际 ' + u.layout.w);
    assert.ok(Math.abs(u.contentLayout.w - 152) < 0.5, boxSizing + ': contentLayout.w=152，实际 ' + u.contentLayout.w);
    assert.equal(u.clientWidth, 176, boxSizing + ': clientWidth 应为 176（扣 border 2，不扣 padding、不双扣）');
    assert.equal(u.clientLeft, 1);
  }
});

test('#213 行内壳含块级子盒（Flippy .mode-copy）按父内容宽 152 排版折 2 行；纯文本 inline 仍收缩不撑满', async () => {
  const bytes = readFileSync(new URL('../../layout-kernel/dist/layout_kernel.wasm', import.meta.url));
  const kernel = createWasmKernel((await WebAssembly.instantiate(bytes, {})).instance.exports);
  const el = (tag, style, children = [], text = '') => {
    const kids = text ? [{ tagName: '#text', tag: '#text', nodeType: 3, text, style: {}, _children: [], children: [] }] : children;
    return { tagName: tag, tag, nodeType: 1, style, _children: kids, children: kids, childNodes: kids, text };
  };
  const measure = (style, text) => {
    const fs = Number.parseFloat(String((style && style.fontSize) || '16')) || 16;
    const lh = Number.parseFloat(String((style && style.lineHeight) || '')) || fs * 1.5;
    const w = Array.from(String(text || '')).length * fs;
    return { width: w, height: String(text || '') ? lh : 0, lineHeight: lh, normalLineHeight: lh, ascent: lh * 0.8, descent: lh * 0.2, lineAscent: lh * 0.8, trimWidth: w };
  };
  const advances = (style, text) => {
    const fs = Number.parseFloat(String((style && style.fontSize) || '16')) || 16;
    return Array.from(String(text || '')).map(() => fs);
  };
  const copy = el('span', { display: 'inline' }, [
    el('b', { display: 'block', fontSize: '17px', lineHeight: '20px', marginBottom: '5px' }, [], '标准'),
    el('small', { display: 'block', fontSize: '11px', lineHeight: '16.5px' }, [], '原地翻刀，攒满连击条得分翻倍'),
  ]);
  const glyph = el('span', { display: 'block', fontSize: '24px', lineHeight: '24px', marginBottom: '12px' }, [], '∞');
  const pure = el('span', { display: 'inline', fontSize: '11px', lineHeight: '16.5px' }, [], '短');
  const card = el('div', {
    display: 'block', boxSizing: 'border-box', width: '178px', paddingTop: '12px', paddingRight: '12px', paddingBottom: '12px', paddingLeft: '12px',
    borderTopWidth: '1px', borderRightWidth: '1px', borderBottomWidth: '1px', borderLeftWidth: '1px', textAlign: 'left',
  }, [glyph, copy, pure]);
  const body = el('body', { margin: '0px', width: '390px', boxSizing: 'border-box' }, [card]);
  const resp = kernel.layout(buildRequest(body, { width: 390, height: 844 }, { measure, advances }));
  applyBoxes(body, resp);

  const [, copyOut, pureOut] = body.children[0].children;
  const c = body.children[0];
  assert.ok(Math.abs(c.layout.w - 178) < 0.5 && Math.abs(c.contentLayout.w - 152) < 0.5, 'card 外宽 178 / 内容宽 152');
  assert.ok(Math.abs(copyOut.layout.w - 152) < 0.5 && Math.abs(copyOut.contentLayout.w - 152) < 0.5, 'mode-copy 内容宽应为父内容宽 152（修复前被 max-content 撑成 154），实际 ' + copyOut.layout.w);
  const smallOut = copyOut.children[1];
  assert.ok(Math.abs(smallOut.layout.w - 152) < 0.5, 'small 宽 152，实际 ' + smallOut.layout.w);
  assert.ok(Math.abs(smallOut.layout.h - 33) < 0.5, 'small 应在 152 宽下折 2 行高 33（修复前按 154 排 1 行 16.5），实际 ' + smallOut.layout.h);
  assert.ok(pureOut.layout.w < 20, '不含块级子盒的纯文本 inline 宽度不被强拉成父宽 152，实际 ' + pureOut.layout.w);
});

// ---- SCROLL-PAINT-1：scrollTop/scrollLeft 纯偏移标 paint 脏与 legacy 回退开关 ----
import { setLayoutHost } from '../src/ui/layout-host.js';
import { TreeMutationObserver } from '../src/ui/tree.js';

function clearAllDirtyForScroll(rootNode) {
  const stack = [rootNode];
  while (stack.length) {
    const n = stack.pop();
    n.clearDirty();
    n._paintSource = false;
    for (const k of n._children || []) stack.push(k);
  }
}

test('SCROLL-PAINT-1 默认 scrollTop/scrollLeft 标 dirty.paint 不标 dirty.layout，legacy=true 动态恢复 layout 标脏', () => {
  TreeMutationObserver.reset();
  try {
    const root = make({ w: 400, h: 800 });
    const view = make({ w: 200, h: 120, style: { overflow: 'auto', boxSizing: 'content-box' }, parent: root });
    make({ x: 0, y: 0, w: 600, h: 600, parent: view });
    clearAllDirtyForScroll(root);

    // 默认（undefined）走 paint
    view.scrollTop = 50;
    assert.equal(view.scrollTop, 50);
    assert.equal(view.dirty.paint, true);
    assert.equal(view.dirty.layout, false, '默认模式 scrollTop 不得标 dirty.layout');
    assert.equal(view.parentElement.dirty.layout, false, '祖先聚合也不得带 layout');
    assert.equal(view.parentElement.dirty.paint, true);
    assert.equal(view._paintSource, true, 'paint 源仍登记供 scene 增量刷新');
    assert.equal(TreeMutationObserver.peekInvalidations(view).filter((r) => r.property === 'layout').length, 0, '不推 property:layout 的 treeMutation');

    // 同一测试内切到 legacy=true 立即走旧 layout 路径（验证动态读而非顶层缓存）
    globalThis.__typoraScrollDirtyLayoutLegacy = true;
    clearAllDirtyForScroll(root);
    view.scrollLeft = 40;
    assert.equal(view.scrollLeft, 40);
    assert.equal(view.dirty.layout, true, 'legacy=true 时 scrollLeft 标 dirty.layout');
    assert.equal(view.dirty.paint, true);
    assert.equal(view.parentElement.dirty.layout, true, 'legacy 祖先聚合 layout');
    assert.ok(TreeMutationObserver.peekInvalidations(view).some((r) => r.kind === 'style' && r.property === 'layout'), 'legacy 路径保留 property:layout 记录');

    // 切 false 回到新路径；删开关恢复默认新路径
    globalThis.__typoraScrollDirtyLayoutLegacy = false;
    clearAllDirtyForScroll(root);
    view.scrollTop = 80;
    assert.equal(view.dirty.layout, false);
    assert.equal(view.dirty.paint, true);
    assert.equal(root.dirty.layout, false, '切回 false 后祖先聚合也不带 layout');
    delete globalThis.__typoraScrollDirtyLayoutLegacy;
    clearAllDirtyForScroll(root);
    view.scrollTop = 90;
    assert.equal(view.dirty.layout, false);
    assert.equal(view.dirty.paint, true);
  } finally {
    delete globalThis.__typoraScrollDirtyLayoutLegacy;
    TreeMutationObserver.reset();
  }
});

test('SCROLL-PAINT-1 setter 前置 flushLayout 在写入前内容高度变化时按新 scrollHeight 正确钳位 max scroll', () => {
  const view = make({ w: 200, h: 100, style: { overflow: 'auto', overflowY: 'auto', overflowX: 'auto' } });
  const child = make({ x: 0, y: 0, w: 200, h: 200, parent: view });
  clearAllDirtyForScroll(view);
  let hostRuns = 0;
  setLayoutHost(() => {
    hostRuns += 1;
    child.layout.h = 500; // 待排内容从 200 长到 500
    child.layout.w = 600;
    clearAllDirtyForScroll(view);
    return true;
  });
  try {
    // 旧内容下 max=100，前置 flush 后内容 500 → 新 max = 500 - 100 = 400
    view.scrollTop = 9999;
    assert.equal(view.scrollTop, 400, '必须先 flush 再钳位到增长后的 max=400 而非旧 max=100');
    assert.ok(hostRuns >= 1, 'setter 前置 flushLayout 确实执行了 host');
    view.scrollTo({ left: 9999 });
    assert.equal(view.scrollLeft, 400, 'scrollTo 经 scrollLeft setter 按新宽 600 钳到 400');
    view.scrollBy({ top: -50 });
    assert.equal(view.scrollTop, 350, 'scrollBy 经 scrollTop setter 更新');
  } finally {
    setLayoutHost(null);
  }
});

test('SCROLL-PAINT-1 sticky 子项钉住几何、getBoundingClientRect 与 scroll 事件派发在默认与 legacy 下一致', () => {
  const runSeq = (legacy) => {
    const prevFlag = globalThis.__typoraScrollDirtyLayoutLegacy;
    if (legacy) globalThis.__typoraScrollDirtyLayoutLegacy = true;
    else delete globalThis.__typoraScrollDirtyLayoutLegacy;
    try {
      const root = make({ x: 0, y: 0, w: 400, h: 800 });
      const view = make({ x: 0, y: 0, w: 200, h: 200, style: { overflow: 'auto', position: 'relative' }, parent: root });
      make({ x: 0, y: 0, w: 180, h: 150, parent: view });
      const item = make({ x: 0, y: 150, w: 180, h: 300, parent: view });
      const sticky = make({ x: 0, y: 150, w: 180, h: 30, style: { position: 'sticky', top: '10px' }, parent: item });
      const counts = { self: 0, selfCaptureOpt: 0, selfCaptureTrue: 0, parent: 0, parentCapture: 0 };
      view.addEventListener('scroll', () => { counts.self += 1; });
      view.addEventListener('scroll', () => { counts.selfCaptureOpt += 1; }, { capture: true });
      view.addEventListener('scroll', () => { counts.selfCaptureTrue += 1; }, true);
      view.parentElement.addEventListener('scroll', () => { counts.parent += 1; });
      view.parentElement.addEventListener('scroll', () => { counts.parentCapture += 1; }, { capture: true });

      const snaps = [];
      for (const target of [0, 60, 140, 180, 400, 0]) {
        clearAllDirtyForScroll(view); // 模拟帧末已清脏：几何读取走 canSkipLayoutFlush 跳 flush 路径
        view.scrollTop = target;
        const sr = sticky.getBoundingClientRect();
        const ir = item.getBoundingClientRect();
        snaps.push({
          scrollTop: view.scrollTop,
          stickyRectY: Math.round(sr.y * 100) / 100,
          itemRectY: Math.round(ir.y * 100) / 100,
          translation: stickyTranslationOf(sticky),
        });
      }
      return { snaps, counts };
    } finally {
      if (prevFlag === undefined) delete globalThis.__typoraScrollDirtyLayoutLegacy;
      else globalThis.__typoraScrollDirtyLayoutLegacy = prevFlag;
    }
  };
  const def = runSeq(false);
  const leg = runSeq(true);
  assert.deepEqual(def.snaps, leg.snaps, 'sticky 与滚动子项几何在默认与 legacy 下逐值一致');
  assert.deepEqual(def.counts, leg.counts, 'scroll 事件监听计数新旧模式完全一致');
  assert.deepEqual(def.snaps.map((s) => s.scrollTop), [0, 60, 140, 180, 250, 0]);
  assert.deepEqual(def.counts, { self: 5, selfCaptureOpt: 5, selfCaptureTrue: 5, parent: 0, parentCapture: 0 });
  assert.equal(def.snaps[0].stickyRectY, 150, '未滚时 sticky 在原位');
  assert.equal(def.snaps[5].stickyRectY, 150, '滚回 0 后 sticky 回到原位');
  for (const s of def.snaps) {
    assert.equal(s.itemRectY, 150 - s.scrollTop, '普通块 item 按 -scrollTop 平移');
  }
});

// ---- F8: contentExtent 在内层滚动/裁切容器处剪枝（Chrome 3×3 矩阵 + 边界） ----
function makeF8Pair(outerOverflow, innerOverflow, pad = 0) {
  const outer = make({ x: 0, y: 0, w: 200, h: 200, style: { overflow: outerOverflow } });
  if (pad) {
    outer.style.paddingTop = pad + 'px'; outer.style.paddingBottom = pad + 'px';
    outer.style.paddingLeft = pad + 'px'; outer.style.paddingRight = pad + 'px';
    outer._computed = null;
  }
  const inner = make({ x: pad, y: pad, w: 200 - 2 * pad, h: 100, style: { overflow: innerOverflow }, parent: outer });
  make({ x: pad, y: pad, w: 170, h: 800, parent: inner });
  return { outer, inner };
}

test('F8 contentExtent 3×3 矩阵：内层 hidden/auto 剪枝外层只计其 border-box 底（200），visible 下钻（800），起点自身不剪', () => {
  const expected = { hidden: 200, auto: 200, visible: 800 };
  for (const ov of ['hidden', 'auto', 'visible']) {
    for (const iv of ['hidden', 'auto', 'visible']) {
      const { outer, inner } = makeF8Pair(ov, iv);
      assert.equal(outer.scrollHeight, expected[iv], '外 ' + ov + ' / 内 ' + iv + ' outer.scrollHeight 应 ' + expected[iv]);
      // 内层容器自身读 scrollHeight 时作为起点绝不剪枝，仍能读到自己完整 800px 内容范围。
      assert.equal(inner.scrollHeight, 800, '内层自身 scrollHeight 仍为 800（ov=' + ov + ', iv=' + iv + '）');
    }
  }
});

test('F8 contentExtent 对照：普通嵌套 800、margin 折叠底、absolute 子项与 padding 组合对齐 Chrome 实测', () => {
  // 普通嵌套（无 overflow）外 200 高：scrollHeight=800。
  const plain = make({ x: 0, y: 0, w: 200, h: 200 });
  const mid = make({ x: 0, y: 0, w: 200, h: 800, parent: plain });
  make({ x: 0, y: 0, w: 200, h: 800, parent: mid });
  assert.equal(plain.scrollHeight, 800);

  // 内 visible + 子 margin-top 20 / 底 margin 30 不计溢出尾：外层 scrollHeight=820。
  const margOuter = make({ x: 0, y: 0, w: 200, h: 200, style: { overflow: 'auto' } });
  const margInner = make({ x: 0, y: 0, w: 200, h: 100, style: { overflow: 'visible' }, parent: margOuter });
  make({ x: 0, y: 20, w: 200, h: 800, parent: margInner });
  assert.equal(margOuter.scrollHeight, 820);

  // absolute 子 800（父 relative、overflow visible）计入外层：800。
  const absOuter = make({ x: 0, y: 0, w: 200, h: 200, style: { position: 'relative', overflow: 'visible' } });
  make({ x: 0, y: 0, w: 50, h: 800, style: { position: 'absolute' }, parent: absOuter });
  assert.equal(absOuter.scrollHeight, 800);

  // 外 auto + padding15、内 auto：剪枝后 Chrome 为 200（修前 Typora 830）；外 visible + padding15 + 普通 800：815。
  assert.equal(makeF8Pair('auto', 'auto', 15).outer.scrollHeight, 200);
  const padv = make({ x: 0, y: 0, w: 200, h: 200, style: { overflow: 'visible', paddingTop: '15px', paddingLeft: '15px' } });
  make({ x: 15, y: 15, w: 170, h: 800, parent: padv });
  assert.equal(padv.scrollHeight, 815);
});

test('F8 contentExtent 支持 overflowX/overflowY 分项、scroll/overlay 值，并保留默认关的回退开关', () => {
  for (const st of [{ overflowX: 'auto' }, { overflowY: 'hidden' }, { overflow: 'scroll' }, { overflow: 'overlay' }]) {
    const outer = make({ x: 0, y: 0, w: 200, h: 200 });
    const inner = make({ x: 0, y: 0, w: 200, h: 100, style: st, parent: outer });
    make({ x: 0, y: 0, w: 180, h: 800, parent: inner });
    assert.equal(outer.scrollHeight, 200, '分项/取值 ' + JSON.stringify(st) + ' 应剪枝为 200');
  }
  const { outer } = makeF8Pair('visible', 'hidden');
  globalThis.__typoraDisableContentExtentPrune = true;
  try {
    assert.equal(outer.scrollHeight, 800, '回退开关开启时恢复旧下钻得 800');
  } finally {
    delete globalThis.__typoraDisableContentExtentPrune;
  }
  assert.equal(outer.scrollHeight, 200);
});

// ---- 根元素 documentElement.clientWidth/clientHeight 视口口径与回退开关 ----
test('根 html clientWidth/clientHeight 返回非零实时视口尺寸并随视口变化更新，普通元素不变', () => {
  const prevW = mediaViewportOf().width, prevH = mediaViewportOf().height;
  try {
    setMediaEnvironment({ width: 800, height: 600 }, {});
    const html = make({ tag: 'html', x: 0, y: 0, w: 0, h: 0 });
    const div = make({ tag: 'div', x: 0, y: 0, w: 200, h: 50, parent: html });
    assert.equal(html.clientWidth, 800);
    assert.equal(html.clientHeight, 600);
    assert.equal(div.clientWidth, 200, '普通 div clientWidth 原逻辑不变');
    setMediaEnvironment({ width: 1024, height: 768 }, {});
    assert.equal(html.clientWidth, 1024, '视口 resize 后根 clientWidth 动态更新');
    assert.equal(html.clientHeight, 768, '视口 resize 后根 clientHeight 动态更新');
  } finally {
    setMediaEnvironment({ width: prevW || 800, height: prevH || 600 }, {});
  }
});

test('根 client 视口修正回退开关 __typoraDisableRootClientViewportFix 动态恢复旧读回', () => {
  const prevW = mediaViewportOf().width, prevH = mediaViewportOf().height;
  try {
    setMediaEnvironment({ width: 900, height: 700 }, {});
    const html = make({ tag: 'html', x: 0, y: 0, w: 0, h: 0 });
    assert.equal(html.clientWidth, 900);
    globalThis.__typoraDisableRootClientViewportFix = true;
    assert.equal(html.clientWidth, 0, '开关置位恢复旧 layout.w 派生值 0');
    assert.equal(html.clientHeight, 0);
    delete globalThis.__typoraDisableRootClientViewportFix;
    assert.equal(html.clientWidth, 900, '清开关即恢复视口修正');
  } finally {
    delete globalThis.__typoraDisableRootClientViewportFix;
    setMediaEnvironment({ width: prevW || 800, height: prevH || 600 }, {});
  }
});

test('boot + dom.setViewport 门面下 document.documentElement.clientWidth/Height 实时非零并随 resize 更新', async () => {
  const { boot } = await import('../src/boot.js');
  const { compileCSS } = await import('../src/css/compile.js');
  const viewport = { width: 640, height: 480 };
  const css = compileCSS('body { margin: 0; }');
  const platform = {
    name: 'fake', strict: false, createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 640, windowHeight: 480, pixelRatio: 1 }),
    getLaunchQuery: () => ({}), getStorageSync: () => '', setStorageSync: () => {}, onTouchStart: () => {}, onTouchMove: () => {}, onTouchEnd: () => {}, onShow: () => {}, onHide: () => {}, now: () => 0, raf: () => 1, caf: () => {}
  };
  const compiled = {
    version: 1, game: 'root-client-test', viewport, html: { lang: 'zh-CN', title: '', bodyClass: '' },
    root: { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [{ tag: 'div', id: 'd', classes: [], attrs: {}, text: null, style: {}, children: [] }] },
    rules: css.rules, pseudoRules: css.pseudoRules, variables: {}, dynamicVariables: {}, keyframes: {}, unsupported: [], scripts: [], assets: []
  };
  const { dom } = boot({ platform, compiled, installGlobals: false, viewport });
  const de = dom.document.documentElement;
  assert.equal(de.clientWidth, 640);
  assert.equal(de.clientHeight, 480);
  dom.setViewport({ width: 800, height: 600 });
  assert.equal(de.clientWidth, 800, 'dom.setViewport 后根 clientWidth 实时变为 800');
  assert.equal(de.clientHeight, 600, 'dom.setViewport 后根 clientHeight 实时变为 600');
});



