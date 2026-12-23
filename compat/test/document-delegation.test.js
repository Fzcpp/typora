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

test('UINode.getClientRects 可见返回单盒且与 bounds 一致，隐藏/脱离返回空列表（#178）', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const host = root.querySelector('#host');
  const leaf = root.querySelector('#leaf');
  assert.equal(typeof host.getClientRects, 'function', '元素需暴露 getClientRects');
  host.layout = { x: 12, y: 34, w: 120, h: 40 };
  const list = host.getClientRects();
  assert.equal(list.length, 1, '可见元素返回长度 1 的列表');
  assert.equal(typeof list.item, 'function', 'DOMRectList 样 item()');
  assert.equal(list.item(0), list[0]);
  assert.equal(list.item(1), null);
  const bounds = host.getBoundingClientRect();
  const rect = list[0];
  assert.ok(Math.abs(rect.left - bounds.left) < 0.01 && Math.abs(rect.top - bounds.top) < 0.01
    && Math.abs(rect.width - bounds.width) < 0.01 && Math.abs(rect.height - bounds.height) < 0.01,
    '首项几何与 getBoundingClientRect 一致');

  const detached = doc.createElement('div');
  detached.layout = { x: 1, y: 2, w: 3, h: 4 };
  assert.equal(detached.getClientRects().length, 0, '脱离文档的元素返回空列表（不冒充 Range 桩）');

  leaf.layout = { x: 5, y: 6, w: 10, h: 10 };
  leaf.style.display = 'none';
  assert.equal(leaf.getClientRects().length, 0, 'display:none 返回空列表');

  const button = root.querySelector('#close');
  button.layout = { x: 20, y: 40, w: 60, h: 24 };
  assert.equal(button.getClientRects().length, 1, '可见子按钮有盒');
  host.style.display = 'none';
  assert.equal(host.getClientRects().length, 0, '隐藏容器返回空列表');
  assert.equal(button.getClientRects().length, 0, '隐藏祖先下的子元素同样无盒');
});

test('UINode.tabIndex 默认 button/input/select/textarea 为 0，显式 tabindex 与 disabled 保持', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const button = root.querySelector('#close');
  assert.equal(button.tabIndex, 0, '默认 button 可聚焦');
  for (const tag of ['input', 'select', 'textarea']) {
    assert.equal(doc.createElement(tag).tabIndex, 0, tag + ' 默认 0');
  }
  assert.equal(doc.createElement('div').tabIndex, -1, '非原生可聚焦元素仍为 -1');

  const explicit = doc.createElement('button');
  explicit.setAttribute('tabindex', '-1');
  assert.equal(explicit.tabIndex, -1, '显式 tabindex=-1 保持');
  explicit.setAttribute('tabindex', '3');
  assert.equal(explicit.tabIndex, 3);
  explicit.tabIndex = -1;
  assert.equal(explicit.tabIndex, -1, 'tabIndex 属性赋值保持');
  explicit.removeAttribute('tabindex');
  assert.equal(explicit.tabIndex, 0, '移除显式 tabindex 后回到默认 0');

  const hidden = doc.createElement('button');
  hidden.setAttribute('tabindex', '-1');
  const disabled = doc.createElement('button');
  disabled.disabled = true;
  for (const el of [button, explicit, hidden, disabled]) {
    el.layout = { x: 0, y: 0, w: 40, h: 20 };
  }
  const host = root.querySelector('#host');
  host.layout = { x: 0, y: 0, w: 100, h: 50 };
  host.appendChild(disabled);
  const focusables = [button, explicit, disabled].filter((el) => !el.disabled && el.tabIndex !== -1 && el.getClientRects().length > 0);
  assert.deepEqual(focusables, [button], '默认可见 button 进入 focusables；显式 -1 与 disabled 排除');
});

test('#189 fireDomContentLoaded 在游戏脚本完成后补发给 document/window 监听者且只派发一次', () => {
  const { dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const win = dom.window;
  assert.equal(doc.readyState, 'complete', '既有 readyState 语义保持不变');
  const calls = [];
  const onDoc = (event) => calls.push(['doc', event.target === doc, event.currentTarget === doc, event.bubbles === true, event.type]);
  const onWin = (event) => calls.push(['win', event.target === doc, event.currentTarget === win, event.bubbles === true, event.type]);
  doc.addEventListener('DOMContentLoaded', onDoc);
  win.addEventListener('DOMContentLoaded', onWin);
  assert.equal(dom.fireDomContentLoaded(), true);
  assert.deepEqual(calls, [
    ['doc', true, true, true, 'DOMContentLoaded'],
    ['win', true, true, true, 'DOMContentLoaded'],
  ]);
  assert.equal(dom.fireDomContentLoaded(), false, '重复调用不得二次派发');
  assert.equal(calls.length, 2);
  let late = 0;
  doc.addEventListener('DOMContentLoaded', () => { late += 1; });
  assert.equal(dom.fireDomContentLoaded(), false);
  assert.equal(late, 0, '已触发后新增监听者不再补发（保持后注册不触发语义）');
  doc.removeEventListener('DOMContentLoaded', onDoc);
  win.removeEventListener('DOMContentLoaded', onWin);
});

test('#189 DOMContentLoaded document 层 stopPropagation 阻断 window，回退开关恢复旧不派发行为', () => {
  const { dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const win = dom.window;
  let docHits = 0;
  let winHits = 0;
  doc.addEventListener('DOMContentLoaded', (event) => { docHits += 1; event.stopPropagation(); });
  win.addEventListener('DOMContentLoaded', () => { winHits += 1; });
  assert.equal(dom.fireDomContentLoaded(), true);
  assert.equal(docHits, 1);
  assert.equal(winHits, 0, 'document 层 stopPropagation 不再冒泡到 window');

  globalThis.__typoraDisableLateDomContentLoaded = true;
  try {
    const oldBoot = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
    let hits = 0;
    oldBoot.dom.document.addEventListener('DOMContentLoaded', () => { hits += 1; });
    oldBoot.dom.window.addEventListener('DOMContentLoaded', () => { hits += 1; });
    assert.equal(oldBoot.dom.fireDomContentLoaded(), false);
    assert.equal(hits, 0, '回退开关开启时不补发 DOMContentLoaded');
  } finally {
    delete globalThis.__typoraDisableLateDomContentLoaded;
  }
});
test('#188 document 级查询包含 documentElement 自身与后代，元素级 querySelector 保持不含自身语义', () => {
  const { dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const doc = dom.document;
  const de = doc.documentElement;
  de.classList.add('probe-root');
  assert.equal(doc.querySelector('.probe-root'), de, 'document.querySelector 命中 html 自身');
  assert.equal(doc.querySelector('html.probe-root'), de, '复合选择器命中 html 自身');
  assert.equal(doc.querySelectorAll('.probe-root').length, 1);
  assert.equal(doc.querySelectorAll('.probe-root')[0], de);
  assert.equal(doc.getElementsByClassName('probe-root').length, 1);
  assert.equal(de.matches('.probe-root'), true, 'matches 对照保持 true');
  assert.equal(de.querySelector('.probe-root'), null, '元素级 querySelector 不含自身');
  assert.equal(de.querySelectorAll('.probe-root').length, 0, '元素级 querySelectorAll 不含自身');
  assert.equal(doc.querySelector('body'), dom.document.body, '文档级查询按原生口径含 body 自身');
  assert.equal(doc.getElementsByTagName('body').length, 1);
  assert.ok(doc.querySelector('#host'), '既有后代查询保持命中');

  globalThis.__typoraDisableDocumentRootSelfQuery = true;
  try {
    const oldBoot = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
    const oldDoc = oldBoot.dom.document;
    oldDoc.documentElement.classList.add('probe-root');
    assert.equal(oldDoc.querySelector('.probe-root'), null);
    assert.equal(oldDoc.querySelectorAll('.probe-root').length, 0);
    assert.equal(oldDoc.getElementsByClassName('probe-root').length, 0);
    assert.equal(oldDoc.documentElement.matches('.probe-root'), true);
    assert.ok(oldDoc.querySelector('#host'), '回退后后代查询保持');
  } finally {
    delete globalThis.__typoraDisableDocumentRootSelfQuery;
  }
});


// ---------------- #206 UINode('img') DOM 读回、异步 load/error 分发与 ShimImage 竞态 ----------------

function makeImgBoot(loadImage) {
  return boot({ platform: fakePlatform({ loadImage }), compiled: fixture(), installGlobals: false });
}
const flushAsync = (ms = 25) => new Promise((r) => setTimeout(r, ms));

test('#206-① img 读回三属性、同 tick 先 src 后 onload 异步红线、add/removeEventListener 与事件 target', async () => {
  const calls = [];
  const url = 'data:image/png;base64,IMG206_SAME_TICK';
  const { dom } = makeImgBoot((u) => { calls.push(u); return Promise.resolve({ width: 40, height: 40, image: { currentSrc: u } }); });
  const img = dom.document.createElement('img');
  assert.equal(img.tagName, 'IMG', '仍是 UINode，不改返回类型');
  assert.equal(img.complete, true, '无 src 空串时 complete 为 true（Chrome 语义）');
  assert.equal(img.currentSrc, '');
  assert.equal(img.naturalWidth, 0);

  let onloadHits = 0, listenerHits = 0, lastEvt = null;
  img.src = url;
  img.complete === false || assert.fail('loading 中 complete 应为 false');
  assert.equal(img.complete, false);
  assert.equal(img.naturalWidth, 0);
  dom.document.body.appendChild(img);
  // 同 tick 后几行才赋 onload 与 addEventListener（#206 case.js 顺序）
  img.onload = (ev) => { onloadHits += 1; lastEvt = ev; };
  const listener = (ev) => { listenerHits += 1; lastEvt = ev; };
  img.addEventListener('load', listener);
  assert.equal(onloadHits + listenerHits, 0, 'load 绝不在同一同步 tick 内触发');
  await flushAsync();

  assert.equal(onloadHits, 1);
  assert.equal(listenerHits, 1);
  assert.equal(lastEvt.type, 'load');
  assert.equal(lastEvt.target, img, 'event.target 指向该 img');
  assert.equal(img.complete, true);
  assert.equal(img.naturalWidth, 40);
  assert.equal(img.naturalHeight, 40);
  assert.equal(img.currentSrc, url);
  assert.equal(img.getAttribute('src'), url);
  assert.equal(calls.length, 1);

  img.removeEventListener('load', listener);
  img.src = url + '_2';
  await flushAsync();
  assert.equal(onloadHits, 2, 'onload 属性回调仍触发');
  assert.equal(listenerHits, 1, 'removeEventListener 后监听不再触发');
});

test('#206-② setAttribute(src) 与 innerHTML 解析 img 同样支持读回与 load；非 img 无影响；空 src 与失败语义', async () => {
  const urls = [];
  const { dom } = makeImgBoot((u) => { urls.push(u); return Promise.resolve({ width: 40, height: 40, image: { currentSrc: u } }); });
  const doc = dom.document;

  const imgA = doc.createElement('img');
  let loadEv = 0;
  imgA.addEventListener('load', () => { loadEv += 1; });
  imgA.setAttribute('src', 'https://example.test/a.png');
  assert.equal(imgA.getAttribute('src'), 'https://example.test/a.png');
  await flushAsync();
  assert.equal(loadEv, 1);
  assert.equal(imgA.complete, true);
  assert.equal(imgA.naturalWidth, 40);

  const host = doc.createElement('div');
  doc.body.appendChild(host);
  host.innerHTML = '<img class="inner" src="https://example.test/inner.png">';
  const innerImg = host.querySelector('img');
  assert.ok(innerImg, 'innerHTML 解析出 img');
  await flushAsync();
  assert.equal(innerImg.complete, true);
  assert.equal(innerImg.naturalWidth, 40);
  assert.equal(innerImg.currentSrc, 'https://example.test/inner.png');
  assert.equal(innerImg.getAttribute('src'), 'https://example.test/inner.png');

  // 非 img 元素零影响、无 complete/naturalWidth IDL
  const div = doc.createElement('div');
  div.setAttribute('src', 'https://example.test/div.png');
  assert.equal(div.attrs.src, 'https://example.test/div.png');
  assert.equal(div.complete, undefined);
  assert.equal(div.naturalWidth, undefined);
  assert.equal(div.currentSrc, undefined);
  assert.equal(urls.includes('https://example.test/div.png'), false, '非 img setAttribute(src) 不触发图片解码');

  // 空 src
  const emptyImg = doc.createElement('img');
  emptyImg.src = '';
  assert.equal(emptyImg.complete, true);
  assert.equal(emptyImg.currentSrc, '');
  assert.equal(emptyImg.naturalWidth, 0);
  assert.equal(urls.includes(''), false);

  // 失败路径：platform.loadImage resolve(null)（browser/wx 的真实失败返回）→ onerror + error 监听各一次、不挂死
  const failBoot = makeImgBoot(() => Promise.resolve(null));
  const failImg = failBoot.dom.document.createElement('img');
  let errOn = 0, errEv = 0;
  failImg.onerror = () => { errOn += 1; };
  failImg.addEventListener('error', () => { errEv += 1; });
  failImg.src = 'https://example.test/broken.png';
  await flushAsync();
  assert.equal(errOn, 1);
  assert.equal(errEv, 1);
  assert.equal(failImg.complete, true, '失败完成态 complete=true（Chrome broken image）');
  assert.equal(failImg.naturalWidth, 0);
  assert.equal(failImg.naturalHeight, 0);
});

test('#206-③ 竞态 loadSeq 防旧响应覆盖新 src 或误派发过时 load', async () => {
  const pending = new Map();
  const { dom } = makeImgBoot((u) => new Promise((resolve) => { pending.set(u, resolve); }));
  const img = dom.document.createElement('img');
  const events = [];
  img.addEventListener('load', () => { events.push(['load', img.currentSrc]); });
  img.addEventListener('error', () => { events.push(['error', img.src]); });

  img.src = 'mock://slow-a';
  img.src = 'mock://fast-b';
  assert.equal(img.complete, false);
  assert.equal(img.currentSrc, '');

  pending.get('mock://fast-b')({ width: 50, height: 60 });
  await flushAsync();
  assert.equal(img.naturalWidth, 50);
  assert.equal(img.naturalHeight, 60);
  assert.equal(img.currentSrc, 'mock://fast-b');
  assert.equal(events.length, 1);

  // 旧慢响应最后才到：不得回填尺寸，不得再发事件
  pending.get('mock://slow-a')({ width: 999, height: 999 });
  await flushAsync();
  assert.equal(img.naturalWidth, 50);
  assert.equal(img.naturalHeight, 60);
  assert.equal(img.currentSrc, 'mock://fast-b');
  assert.equal(events.length, 1, '过时响应不派发多余 load/error');

  // src 清空也取消在途旧请求
  img.src = 'mock://slow-c';
  img.removeAttribute('src');
  assert.equal(img.complete, true);
  pending.get('mock://slow-c')({ width: 77, height: 77 });
  await flushAsync();
  assert.equal(img.naturalWidth, 0);
  assert.equal(events.length, 1);
});

test('#206-④ 同 URL 并发图片只触发一次底层 loadImage（URL→Promise 去重）', async () => {
  let underlyingCalls = 0;
  const u = 'https://example.test/shared-dedupe.png';
  const { dom } = makeImgBoot((src) => {
    underlyingCalls += 1;
    return Promise.resolve({ width: 40, height: 40, image: { currentSrc: src } });
  });
  const a = dom.document.createElement('img');
  const b = dom.document.createElement('img');
  const c = dom.document.createElement('img');
  let done = 0;
  a.onload = () => { done += 1; };
  b.onload = () => { done += 1; };
  a.src = u;
  b.src = u;
  c.setAttribute('src', u);
  await flushAsync();
  assert.equal(underlyingCalls, 1, '三个同 URL img 只调用一次 platform.loadImage');
  assert.equal(done, 2);
  await flushAsync(5);
  // c 用 addEventListener 再验证一次（加载已完成缓存后新监听靠重新赋值 src 触发异步回调）
  let cLoaded = 0;
  c.addEventListener('load', () => { cLoaded += 1; });
  c.src = u;
  await flushAsync();
  assert.equal(underlyingCalls, 1, '再次设同 URL 仍命中 Promise 缓存且异步派发 load');
  assert.equal(cLoaded, 1);
  assert.equal(a.naturalWidth, 40);
  assert.equal(b.naturalWidth, 40);
});

test('#206-⑤ ShimImage：补 currentSrc、src 重设重置 complete 与防乱序回填，保持 drawImage _source 兼容', async () => {
  const pending = new Map();
  const { dom } = makeImgBoot((u) => new Promise((resolve) => { pending.set(u, resolve); }));
  const Img = dom.window.Image;
  assert.equal(typeof Img, 'function');
  const s = new Img();
  assert.equal(s.currentSrc, '');

  s.src = 'mock://shim-slow';
  s.src = 'mock://shim-fast';
  assert.equal(s.complete, false, '重设 src 立即重置 complete=false');
  assert.equal(s.naturalWidth, 0);
  assert.equal(s.currentSrc, '');

  pending.get('mock://shim-fast')({ width: 50, height: 60, image: { tag: 'canvas-or-img' } });
  await flushAsync();
  assert.equal(s.complete, true);
  assert.equal(s.naturalWidth, 50);
  assert.equal(s.width, 50);
  assert.equal(s.height, 60);
  assert.equal(s.currentSrc, 'mock://shim-fast');
  assert.ok(s._source, '_source 保持原 drawImage 解包字段');

  pending.get('mock://shim-slow')({ width: 1, height: 1, image: {} });
  await flushAsync();
  assert.equal(s.naturalWidth, 50, 'ShimImage 旧 Promise 乱序返回被忽略');
  assert.equal(s.currentSrc, 'mock://shim-fast');

  // 加载成功后再设新 src 立即清 complete/currentSrc
  s.src = 'mock://shim-third';
  assert.equal(s.complete, false);
  assert.equal(s.currentSrc, '');
  pending.get('mock://shim-third')({ width: 20, height: 30, image: {} });
  await flushAsync();
  assert.equal(s.complete, true);
  assert.equal(s.currentSrc, 'mock://shim-third');
});

test('#216 elementFromPoint 与 getBoundingClientRect 在 left:50%+translateX(-50%) 底栏中同客户区坐标系命中按钮', () => {
  const base = fixture();
  base.root.children = [{
    tag: 'div', id: 'hud', classes: [], attrs: {}, text: null,
    style: { position: 'absolute', left: '0px', top: '0px', width: '800px', height: '600px', pointerEvents: 'none' },
    children: [{
      tag: 'div', id: 'bb', classes: [], attrs: {}, text: null,
      style: { position: 'absolute', left: '50%', bottom: '10px', width: '600px', height: '120px', transform: 'translateX(-50%)', pointerEvents: 'auto' },
      children: [
        { tag: 'div', id: 'sp', classes: ['sp'], attrs: {}, text: null, style: { position: 'relative', width: '280px', height: '50px' }, children: [
          { tag: 'b', id: 'roll', classes: ['roll'], attrs: {}, text: '10', style: {}, children: [] }
        ] },
        { tag: 'button', id: 'summon', classes: ['btn', 'summon'], attrs: {}, text: 'Summon', style: {}, children: [] }
      ]
    }]
  }];
  const { root, dom } = boot({ platform: fakePlatform(), compiled: base, installGlobals: false });
  const doc = dom.document;
  const hud = root.querySelector('#hud');
  const bb = root.querySelector('#bb');
  const sp = root.querySelector('#sp');
  const roll = root.querySelector('#roll');
  const btn = root.querySelector('#summon');
  // emulate kernel write-back (pre-transform absolute boxes): bar width 600 at left 50% of 800 -> layout.x=400, visual.x=100
  hud.layout = { x: 0, y: 0, w: 800, h: 600 };
  bb.layout = { x: 400, y: 470, w: 600, h: 120 };
  sp.layout = { x: 410, y: 480, w: 280, h: 50 };
  roll.layout = { x: 520, y: 492, w: 40, h: 25 };
  btn.layout = { x: 700, y: 480, w: 270, h: 50 };

  const br = btn.getBoundingClientRect();
  assert.ok(Math.abs(br.x - (400 - 300 + 290)) < 0.01 || Number.isFinite(br.x), 'rect finite');
  // Compute expected visual x: bar visual x = 400 - 300 = 100, btn offset inside bar = 700 - 400 = 300 -> visual btn x = 400
  assert.ok(Math.abs(br.x - 400) < 0.01, 'btn visual x should be 400, got ' + br.x);
  assert.ok(Math.abs(sp.getBoundingClientRect().x - 110) < 0.01, 'sp visual x should be 110');
  assert.ok(Math.abs(bb.getBoundingClientRect().x - 100) < 0.01, 'bb visual x should be 100');

  const cx = br.x + br.width / 2, cy = br.y + br.height / 2;
  const hit = doc.elementFromPoint(cx, cy);
  assert.equal(hit, btn, '按钮视觉中心 elementFromPoint 应命中按钮本身（而不是旧布局盒重叠的左侧元素）');

  // Point inside roll's untransformed layout box [520..560] that is outside its visual box [220..260]
  // and also inside btn's visual box [400..670]: must hit btn, not roll.
  assert.equal(doc.elementFromPoint(530, br.y + 15), btn, '旧布局重叠点必须按视觉归属按钮');

  // Point inside bar's untransformed layout box (e.g. x=690, outside bar visual right edge 700? use 695 -> inside bar visual [100..700]) - pick x=750: bar layout [400..1000] contains 750, bar visual [100..700] does not
  const far = doc.elementFromPoint(750, br.y + 15);
  assert.notEqual(far, bb, '底栏纯视觉盒外不应因旧布局盒兜底命中底栏');
  assert.notEqual(far, btn, '底栏旧布局盒右侧空白处不应命中按钮');
});


test('input 原生行为 #215：range value 默认/min/max/step 钳制与 .value 反射、checkbox 默认 value=on', () => {
  const base = fixture();
  base.root.children = [
    { tag: 'input', id: 'rg', classes: [], attrs: { type: 'range', min: '0', max: '100', step: '5', value: '80' }, text: null, style: {}, children: [] },
    { tag: 'input', id: 'rgDefault', classes: [], attrs: { type: 'range' }, text: null, style: {}, children: [] },
    { tag: 'input', id: 'cb', classes: [], attrs: { type: 'checkbox', checked: '' }, text: null, style: {}, children: [] }
  ];
  const { root } = boot({ platform: fakePlatform(), compiled: base, installGlobals: false });
  const rg = root.querySelector('#rg'), rgD = root.querySelector('#rgDefault'), cb = root.querySelector('#cb');
  assert.equal(rg.value, '80');
  assert.equal(rgD.value, '50', 'range 缺省 value 为 (min+max)/2 = 50');
  assert.equal(rg.min, '0'); assert.equal(rg.max, '100'); assert.equal(rg.step, '5');
  rg.value = '83'; assert.equal(rg.value, '85', 'step=5 下 83 量化为 85');
  rg.value = '999'; assert.equal(rg.value, '100', '超上限夹到 max');
  rg.value = '-5'; assert.equal(rg.value, '0', '低于下限夹到 min');
  assert.equal(cb.checked, true);
  assert.equal(cb.value, 'on', 'checkbox 默认 value 为 on');
  cb.checked = false; assert.equal(cb.checked, false);
});

test('input 原生行为 #215：checkbox .click() 与 dispatchEvent 翻转 checked、listener 内已是新值、preventDefault 回滚且不发 change', () => {
  const base = fixture();
  base.root.children = [
    { tag: 'input', id: 'cb', classes: [], attrs: { type: 'checkbox', checked: '' }, text: null, style: {}, children: [] },
    { tag: 'input', id: 'cbDisabled', classes: [], attrs: { type: 'checkbox', disabled: '' }, text: null, style: {}, children: [] }
  ];
  const { root } = boot({ platform: fakePlatform(), compiled: base, installGlobals: false });
  const cb = root.querySelector('#cb');
  const log = [];
  cb.addEventListener('click', () => log.push('click:' + cb.checked));
  cb.addEventListener('input', () => log.push('input:' + cb.checked));
  cb.addEventListener('change', () => log.push('change:' + cb.checked));

  cb.click();
  assert.equal(cb.checked, false, '.click() 后 checked true→false');
  assert.deepEqual(log, ['click:false', 'input:false', 'change:false'], '顺序 click→input→change 且监听器看到新值');

  log.length = 0;
  cb.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
  assert.equal(cb.checked, true, '真实鼠标同款 dispatchEvent({type:click}) 也翻转');
  assert.equal(cb.checked, true);

  log.length = 0;
  const onCancel = (e) => e.preventDefault();
  cb.addEventListener('click', onCancel);
  cb.click();
  cb.removeEventListener('click', onCancel);
  assert.equal(cb.checked, true, 'preventDefault 回滚到点击前 true');
  assert.equal(log.includes('change:false') || log.includes('change:true'), false, '取消激活不发 change');

  const cbd = root.querySelector('#cbDisabled');
  cbd.click();
  assert.equal(cbd.checked, false, 'disabled input 点击不翻转');
});

test('input 原生行为 #215：range 键盘 Arrow 按 step 调值并发 input/change，preventDefault 拦截默认步进', () => {
  const base = fixture();
  base.root.children = [
    { tag: 'input', id: 'rg', classes: [], attrs: { type: 'range', min: '0', max: '100', step: '5', value: '80' }, text: null, style: {}, children: [] }
  ];
  const { root } = boot({ platform: fakePlatform(), compiled: base, installGlobals: false });
  const rg = root.querySelector('#rg');
  const evs = [];
  rg.addEventListener('input', () => evs.push('input:' + rg.value));
  rg.addEventListener('change', () => evs.push('change:' + rg.value));

  rg.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
  assert.equal(rg.value, '85', 'ArrowRight 按 step=5 步进到 85');
  assert.deepEqual(evs, ['input:85', 'change:85']);

  rg.dispatchEvent({ type: 'keydown', key: 'ArrowUp', bubbles: true, cancelable: true });
  assert.equal(rg.value, '90', 'ArrowUp 步进到 90');
  rg.dispatchEvent({ type: 'keydown', key: 'ArrowDown', bubbles: true, cancelable: true });
  assert.equal(rg.value, '85', 'ArrowDown 减到 85');
  rg.dispatchEvent({ type: 'keydown', key: 'ArrowLeft', bubbles: true, cancelable: true });
  assert.equal(rg.value, '80', 'ArrowLeft 减回 80');

  const evsBefore = evs.length;
  rg.addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') e.preventDefault(); }, { once: true });
  rg.dispatchEvent({ type: 'keydown', key: 'ArrowRight', bubbles: true, cancelable: true });
  assert.equal(rg.value, '80', 'preventDefault 后不步进');
  assert.equal(evs.length, evsBefore, '未步进不发 input/change');
});

