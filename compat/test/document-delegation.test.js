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

test('stopImmediatePropagation 终止同目标剩余 listener 且不冒泡（PAT-35 #173）', () => {
  let keyCb = null;
  const platform = fakePlatform({ onKeyDown(cb) { keyCb = cb; } });
  const { root, dom } = boot({ platform, compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const win = dom.window;
  const KE = dom.globals.KeyboardEvent;
  assert.equal(typeof keyCb, 'function');
  let firstHits = 0;
  let secondHits = 0;
  let phase = 'PAUSED';
  const onFirst = (e) => { if (e.key !== 'Escape') return; firstHits += 1; phase = 'RUNNING'; e.stopImmediatePropagation(); };
  const onSecond = (e) => { if (e.key !== 'Escape') return; secondHits += 1; phase = 'PAUSED'; };
  win.addEventListener('keydown', onFirst);
  win.addEventListener('keydown', onSecond);
  keyCb({ type: 'keydown', key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true });
  win.removeEventListener('keydown', onFirst);
  win.removeEventListener('keydown', onSecond);
  assert.equal(firstHits, 1, '先注册的 window Escape listener 执行');
  assert.equal(secondHits, 0, '同目标后续 listener 被 stopImmediatePropagation 抑制');
  assert.equal(phase, 'RUNNING', '第二次 Escape 暂停切换不得覆盖 resume（boxhead 场景）');

  // document.dispatchEvent 同目标两个 listener。
  let docFirst = 0;
  let docSecond = 0;
  let winTail = 0;
  const stopImmediate = (e) => { docFirst += 1; e.stopImmediatePropagation(); };
  const docLater = () => { docSecond += 1; };
  const onWin = () => { winTail += 1; };
  doc.addEventListener('keydown', stopImmediate);
  doc.addEventListener('keydown', docLater);
  win.addEventListener('keydown', onWin);
  win.dispatchEvent(new KE('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(docFirst, 1);
  assert.equal(docSecond, 0, 'document 同目标后续 listener 不执行');
  assert.equal(winTail, 0, 'stopImmediatePropagation 后不进入 window');
  doc.removeEventListener('keydown', stopImmediate);
  doc.removeEventListener('keydown', docLater);
  win.removeEventListener('keydown', onWin);

  // 兼容平台/旧 plain-object 形态：stopImmediatePropagation 仅置 propagationStopped。
  let plainSecond = 0;
  let plainFirst = 0;
  const plainStopFirst = (e) => { plainFirst += 1; e.stopImmediatePropagation(); };
  const plainSecondH = () => { plainSecond += 1; };
  doc.addEventListener('keydown', plainStopFirst);
  doc.addEventListener('keydown', plainSecondH);
  const plainEv = new KE('keydown', { key: 'Escape', bubbles: true });
  Object.defineProperty(plainEv, 'stopImmediatePropagation', { value: function () { this.propagationStopped = true; } });
  doc.dispatchEvent(plainEv);
  doc.removeEventListener('keydown', plainStopFirst);
  doc.removeEventListener('keydown', plainSecondH);
  assert.equal(plainFirst, 1);
  assert.equal(plainSecond, 0, '旧 plain-object 事件形态同样抑制同目标后续 listener');

  // stopPropagation 只阻断后续目标，不终止同目标剩余 listener。
  let propFirst = 0;
  let propSecond = 0;
  let propWin = 0;
  const onProp = (e) => { propFirst += 1; e.stopPropagation(); };
  const onPropLater = () => { propSecond += 1; };
  const onPropWin = () => { propWin += 1; };
  doc.addEventListener('keydown', onProp);
  doc.addEventListener('keydown', onPropLater);
  win.addEventListener('keydown', onPropWin);
  win.dispatchEvent(new KE('keydown', { key: 'Escape', bubbles: true }));
  doc.removeEventListener('keydown', onProp);
  doc.removeEventListener('keydown', onPropLater);
  win.removeEventListener('keydown', onPropWin);
  assert.equal(propFirst, 1);
  assert.equal(propSecond, 1, 'stopPropagation 不抑制同目标其余 listener');
  assert.equal(propWin, 0, 'stopPropagation 阻断后续 window 目标');

  // 回退开关：开启后恢复旧行为（同目标后续 listener 继续执行）。
  let legacyFirst = 0;
  let legacySecond = 0;
  const legacyFirstH = (e) => { legacyFirst += 1; e.stopImmediatePropagation(); };
  const legacySecondH = () => { legacySecond += 1; };
  globalThis.__typoraDisableStopImmediatePropagation = true;
  try {
    doc.addEventListener('keydown', legacyFirstH);
    doc.addEventListener('keydown', legacySecondH);
    doc.dispatchEvent(new KE('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(legacyFirst, 1);
    assert.equal(legacySecond, 1, '回退开关开启时恢复旧行为');
  } finally {
    delete globalThis.__typoraDisableStopImmediatePropagation;
    doc.removeEventListener('keydown', legacyFirstH);
    doc.removeEventListener('keydown', legacySecondH);
  }
  void root;
});

test('strict-dom document.contains 映射三态布尔且不抛错（PAT-36 #174）', () => {
  const { root, dom } = boot({ platform: fakePlatform({ strict: true }), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const leaf = root.querySelector('#leaf');
  assert.equal(doc.contains(leaf), true, '已挂载节点返回 true');
  assert.equal(doc.contains(doc.body), true, 'body 在文档内');
  assert.equal(doc.contains(doc.documentElement), true, 'documentElement 在文档内');
  assert.equal(doc.contains(doc), true, 'document 包含自身');
  const detached = doc.createElement('div');
  assert.equal(doc.contains(detached), false, '未挂载节点返回 false');
  assert.equal(doc.contains(null), false, 'null 返回 false 不抛错');
  assert.equal(doc.contains(undefined), false, 'undefined 返回 false 不抛错');
  assert.throws(() => doc.__typoraUnmappedProbe, /not mapped by the adapter/, '严格适配层仍对未映射成员抛错');
});

test('strict-dom document.elementFromPoint 同层叠文档序后置优先且不走 nearestInteractive', () => {
  const base = fixture();
  base.root.children = [node('button', 'under', {}, []), node('div', 'over', {}, [])];
  const { root, dom } = boot({ platform: fakePlatform({ strict: true }), compiled: base, installGlobals: false });
  const doc = dom.document;
  const under = root.querySelector('#under');
  const over = root.querySelector('#over');
  let underClicks = 0;
  under.addEventListener('click', () => { underClicks += 1; });
  for (const el of [under, over]) {
    el.layout = { x: 10, y: 10, w: 100, h: 40 };
    el.style.position = 'fixed';
    el.style.zIndex = '10';
  }
  assert.equal(doc.elementFromPoint(50, 20), over, '同 z-index 文档序后置元素为顶层');
  assert.equal(underClicks, 0, 'elementFromPoint 只读命中，不派发事件');
});

test('strict-dom document.elementFromPoint 按视觉盒命中（transform）', () => {
  const base = fixture();
  base.root.children = [node('div', 'mover', {}, [])];
  const { root, dom } = boot({ platform: fakePlatform({ strict: true }), compiled: base, installGlobals: false });
  const doc = dom.document;
  const mover = root.querySelector('#mover');
  mover.layout = { x: 100, y: 100, w: 80, h: 40 };
  mover.style.transform = 'translate(200px, 150px)';
  assert.equal(doc.elementFromPoint(320, 270), mover, 'transform 后视觉盒内命中');
});

test('strict-dom document.elementFromPoint 视口外/无命中返回 null', () => {
  const base = fixture();
  base.root.children = [node('div', 'card', {}, [])];
  const { root, dom } = boot({ platform: fakePlatform({ strict: true }), compiled: base, installGlobals: false });
  const doc = dom.document;
  const card = root.querySelector('#card');
  card.layout = { x: 10, y: 10, w: 50, h: 40 };
  assert.equal(doc.elementFromPoint(20, 20), card);
  assert.equal(doc.elementFromPoint(-1, 20), null);
  assert.equal(doc.elementFromPoint(800, 20), null, '视口宽边界外 null');
  assert.equal(doc.elementFromPoint(20, 600), null, '视口高边界外 null');
  assert.equal(doc.elementFromPoint(NaN, 20), null);
});

test('strict-dom document.elementFromPoint 回退开关关闭映射（恢复未映射旧行为）', () => {
  const base = fixture();
  globalThis.__typoraDisableElementFromPointMap = true;
  try {
    const strictBoot = boot({ platform: fakePlatform({ strict: true }), compiled: base, installGlobals: false });
    assert.throws(() => strictBoot.dom.document.elementFromPoint, /not mapped by the adapter/);
    const looseBoot = boot({ platform: fakePlatform({ strict: false }), compiled: base, installGlobals: false });
    assert.equal(looseBoot.dom.document.elementFromPoint, undefined, '非严格模式回到未定义');
  } finally {
    delete globalThis.__typoraDisableElementFromPointMap;
  }
});
