import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode, stickyTranslationOf } from '../src/ui/tree.js';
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
