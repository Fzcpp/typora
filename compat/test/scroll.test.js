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
