import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';

const node = (tag, id = '', attrs = {}, children = []) => ({ tag, id, classes: [], attrs, text: null, style: {}, children });

function fixture() {
  return {
    version: 1, game: 'document-delegation', viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: {
      tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [
        node('div', 'host', {}, [
          node('button', 'close', { 'data-close': '' }, [
            node('span', 'leaf', {}, [])
          ])
        ])
      ]
    },
    rules: [], variables: {}, unsupported: [], scripts: [], assets: []
  };
}

function fakePlatform(extra = {}) {
  const noop = () => {};
  return {
    name: 'fake', strict: false,
    createCanvas: () => ({ width: 1, height: 1, getContext: () => ({}) }),
    getSystemInfoSync: () => ({ windowWidth: 800, windowHeight: 600, pixelRatio: 1 }),
    getLaunchQuery: () => ({}), getStorageSync: () => '', setStorageSync: noop, removeStorageSync: noop,
    onTouchStart: noop, onTouchMove: noop, onTouchEnd: noop, onShow: noop, onHide: noop,
    now: () => 0, raf: () => 1, caf: noop, ...extra
  };
}

test('Element.dispatchEvent 冒泡链继续派发到 document 与 window 委托（#158）', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const win = dom.window;
  const MouseEvent = dom.globals.MouseEvent;
  const host = root.querySelector('#host');
  const leaf = root.querySelector('#leaf');
  let docHit = null;
  let docCurrent = null;
  let winHit = null;
  let winCurrent = null;
  let hostHits = 0;
  const onDoc = (event) => { docHit = event.target && event.target.id; docCurrent = event.currentTarget; };
  const onWin = (event) => { winHit = event.target && event.target.id; winCurrent = event.currentTarget; };
  const onHost = () => { hostHits += 1; };
  doc.addEventListener('click', onDoc);
  win.addEventListener('click', onWin);
  host.addEventListener('click', onHost);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  doc.removeEventListener('click', onDoc);
  win.removeEventListener('click', onWin);
  host.removeEventListener('click', onHost);
  assert.equal(hostHits, 1, 'host 冒泡对照必须仍命中');
  assert.equal(docHit, 'leaf', 'document 委托必须收到子元素冒泡且 target 保持 leaf');
  assert.equal(docCurrent, doc, 'document 监听器里的 currentTarget 必须是 document');
  assert.equal(winHit, 'leaf', 'window 委托必须收到子元素冒泡且 target 保持 leaf');
  assert.equal(winCurrent, win, 'window 监听器里的 currentTarget 必须是 window');
});

test('boxhead [data-close] 经 document 委托可关闭弹层', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const MouseEvent = dom.globals.MouseEvent;
  const leaf = root.querySelector('#leaf');
  let closed = 0;
  const onDoc = (event) => {
    const target = event.target && event.target.closest ? event.target.closest('[data-close]') : null;
    if (target) closed += 1;
  };
  doc.addEventListener('click', onDoc);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  doc.removeEventListener('click', onDoc);
  assert.equal(closed, 1);
});

test('冒泡尾段尊重 stopPropagation：元素祖先阻断 document/window，document 阻断 window', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const win = dom.window;
  const MouseEvent = dom.globals.MouseEvent;
  const host = root.querySelector('#host');
  const leaf = root.querySelector('#leaf');
  let docHits = 0;
  let winHits = 0;
  const onDoc = (event) => { docHits += 1; if (event.__stopAtDoc) event.stopPropagation(); };
  const onWin = () => { winHits += 1; };
  doc.addEventListener('click', onDoc);
  win.addEventListener('click', onWin);

  const onHostStop = (event) => { event.stopPropagation(); };
  host.addEventListener('click', onHostStop);
  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  host.removeEventListener('click', onHostStop);
  assert.equal(docHits, 0, '祖先 stopPropagation 后不得进入 document');
  assert.equal(winHits, 0, '祖先 stopPropagation 后不得进入 window');

  docHits = 0;
  winHits = 0;
  let secondDocHit = 0;
  const onDocSecond = () => { secondDocHit += 1; };
  doc.addEventListener('click', onDocSecond);
  const evt = new MouseEvent('click', { bubbles: true });
  evt.__stopAtDoc = true;
  leaf.dispatchEvent(evt);
  doc.removeEventListener('click', onDocSecond);
  assert.equal(docHits, 1);
  assert.equal(secondDocHit, 1, 'document 上其余监听器仍应执行（stopPropagation 只阻断后续目标）');
  assert.equal(winHits, 0, 'document 层 stopPropagation 后不得进入 window');
  doc.removeEventListener('click', onDoc);
  win.removeEventListener('click', onWin);
});

test('非冒泡事件与脱离文档的子树不会到达 document/window；回退开关可恢复旧行为', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const win = dom.window;
  const MouseEvent = dom.globals.MouseEvent;
  const leaf = root.querySelector('#leaf');
  let docHits = 0;
  let winHits = 0;
  const onDoc = () => { docHits += 1; };
  const onWin = () => { winHits += 1; };
  doc.addEventListener('click', onDoc);
  win.addEventListener('click', onWin);

  leaf.dispatchEvent(new MouseEvent('click', { bubbles: false }));
  assert.equal(docHits, 0, 'bubbles:false 不冒泡到 document');
  assert.equal(winHits, 0, 'bubbles:false 不冒泡到 window');

  const orphan = doc.createElement('div');
  orphan.appendChild(doc.createElement('span'));
  orphan.children[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
  assert.equal(docHits, 0, '脱离文档的子树不进入 document');
  assert.equal(winHits, 0, '脱离文档的子树不进入 window');

  leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  assert.equal(docHits, 1);
  assert.equal(winHits, 1);

  docHits = 0;
  winHits = 0;
  globalThis.__typoraDisableDocumentDelegation = true;
  try {
    leaf.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    assert.equal(docHits, 0, '回退开关开启时恢复旧行为（不进 document）');
    assert.equal(winHits, 0, '回退开关开启时恢复旧行为（不进 window）');
  } finally {
    delete globalThis.__typoraDisableDocumentDelegation;
    doc.removeEventListener('click', onDoc);
    win.removeEventListener('click', onWin);
  }
});
