import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { createBrowserPlatform } from '../src/platform/browser.js';

const el = (tag, id, classes = [], children = []) => ({ tag, id, classes, attrs: {}, text: null, style: {}, children });

function fixture() {
  return {
    version: 1, game: 'keyboard-event-fields', viewport: { width: 800, height: 600 },
    html: { lang: 'zh-CN', title: 'Fixture', bodyClass: '' },
    root: { tag: 'body', id: '', classes: [], attrs: {}, text: null, style: {}, children: [el('div', 'leaf')] },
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

/** Native KeyboardEvent-like object: every field lives on prototype getters, own keys empty. */
function nativeKeyboardEvent(fields) {
  const proto = {};
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(proto, key, { get() { return value; }, enumerable: true, configurable: true });
  }
  return Object.create(proto);
}

test('KeyboardEvent 构造器与叶子 dispatch 保留 key/code/location/修饰键/keyCode/which（#157）', () => {
  const { root, dom } = boot({ platform: fakePlatform(), compiled: fixture(), installGlobals: false });
  const KE = dom.globals.KeyboardEvent;
  assert.equal(typeof KE, 'function');

  const space = new KE('keydown', { key: ' ', code: 'Space', keyCode: 32, bubbles: true });
  assert.equal(space.key, ' ');
  assert.equal(space.code, 'Space');
  assert.equal(space.keyCode, 32);
  assert.equal(space.which, 32);
  assert.equal(space.location, 0);
  assert.equal(space.repeat, false);
  assert.equal(space.isComposing, false);
  assert.equal(space.ctrlKey, false);
  assert.equal(space.shiftKey, false);
  assert.equal(space.altKey, false);
  assert.equal(space.metaKey, false);
  assert.equal(space.getModifierState('Control'), false);

  const arrow = new KE('keydown', {
    key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, which: 38, location: 1,
    ctrlKey: true, shiftKey: true, altKey: true, metaKey: true, repeat: true, isComposing: true, bubbles: true
  });
  assert.equal(arrow.key, 'ArrowUp');
  assert.equal(arrow.code, 'ArrowUp');
  assert.equal(arrow.keyCode, 38);
  assert.equal(arrow.which, 38);
  assert.equal(arrow.location, 1);
  assert.equal(arrow.repeat, true);
  assert.equal(arrow.isComposing, true);
  assert.equal(arrow.ctrlKey, true);
  assert.equal(arrow.shiftKey, true);
  assert.equal(arrow.altKey, true);
  assert.equal(arrow.metaKey, true);
  assert.equal(arrow.getModifierState('Control'), true);
  assert.equal(arrow.getModifierState('Shift'), true);
  assert.equal(arrow.getModifierState('Alt'), true);
  assert.equal(arrow.getModifierState('Meta'), true);

  // which-only init 也保持一致（旧实现 keyCode/which 都是 0）。
  const whichOnly = new KE('keydown', { key: 'a', code: 'KeyA', which: 65 });
  assert.equal(whichOnly.keyCode, 65);
  assert.equal(whichOnly.which, 65);

  let seen = null;
  const leaf = root.querySelector('#leaf');
  const onLeaf = (event) => { seen = event; };
  leaf.addEventListener('keydown', onLeaf);
  leaf.dispatchEvent(space);
  leaf.removeEventListener('keydown', onLeaf);
  assert.ok(seen);
  assert.equal(seen.key, ' ');
  assert.equal(seen.code, 'Space');
  assert.equal(seen.keyCode, 32);
  assert.equal(seen.which, 32);
});

test('browser 平台从原生 KeyboardEvent 原型 getter 读取并 emit 普通对象字段（PAT-01）', () => {
  const winListeners = new Map();
  const docListeners = new Map();
  const win = {
    innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, parent: null,
    location: { search: '' },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    addEventListener(type, handler) { winListeners.set(type, handler); },
    removeEventListener() {}
  };
  const doc = {
    hidden: false,
    addEventListener(type, handler) { docListeners.set(type, handler); },
    removeEventListener() {}
  };
  const platform = createBrowserPlatform({ win, doc, strict: false });
  let emitted = null;
  platform.onKeyDown((payload) => { emitted = payload; });

  const native = nativeKeyboardEvent({
    type: 'keydown', key: ' ', code: 'Space', keyCode: 32, which: 32, location: 0,
    repeat: false, isComposing: false,
    altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, timeStamp: 123.5
  });
  assert.deepEqual(Object.keys(native), [], '夹具必须模拟只有原型 getter 的原生事件');
  winListeners.get('keydown')(native);
  assert.ok(emitted, '平台必须 emit keydown');
  assert.equal(Object.getPrototypeOf(emitted), Object.prototype);
  assert.equal(emitted.type, 'keydown');
  assert.equal(emitted.key, ' ');
  assert.equal(emitted.code, 'Space');
  assert.equal(emitted.keyCode, 32);
  assert.equal(emitted.which, 32);
  assert.equal(emitted.location, 0);
  assert.equal(emitted.timeStamp, 123.5);

  const modified = nativeKeyboardEvent({
    type: 'keydown', key: 'a', code: 'KeyA', keyCode: 65, which: 65, location: 2,
    repeat: true, isComposing: true,
    altKey: true, ctrlKey: true, metaKey: true, shiftKey: true, timeStamp: 99
  });
  winListeners.get('keydown')(modified);
  assert.equal(emitted.key, 'a');
  assert.equal(emitted.code, 'KeyA');
  assert.equal(emitted.keyCode, 65);
  assert.equal(emitted.which, 65);
  assert.equal(emitted.location, 2);
  assert.equal(emitted.repeat, true);
  assert.equal(emitted.isComposing, true);
  assert.equal(emitted.altKey, true);
  assert.equal(emitted.ctrlKey, true);
  assert.equal(emitted.metaKey, true);
  assert.equal(emitted.shiftKey, true);
});

test('shim 平台通道不再 {...raw} 展开，window/document 监听收到完整字段（PAT-01）', () => {
  let keyCb = null;
  const platform = fakePlatform({ onKeyDown(cb) { keyCb = cb; } });
  const { dom } = boot({ platform, compiled: fixture(), installGlobals: false });
  const docSeen = [];
  const winSeen = [];
  dom.document.addEventListener('keydown', (event) => {
    docSeen.push({ key: event.key, code: event.code, keyCode: event.keyCode, which: event.which, location: event.location, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, repeat: event.repeat, isComposing: event.isComposing, mod: event.getModifierState('Control'), trusted: event.isTrusted });
  });
  dom.window.addEventListener('keydown', (event) => {
    winSeen.push({ key: event.key, code: event.code, keyCode: event.keyCode, which: event.which, location: event.location, ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey, repeat: event.repeat, isComposing: event.isComposing, mod: event.getModifierState('Control'), trusted: event.isTrusted });
  });
  assert.equal(typeof keyCb, 'function');
  const native = nativeKeyboardEvent({
    type: 'keydown', key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, which: 38, location: 0,
    repeat: false, isComposing: false, altKey: false, ctrlKey: true, metaKey: false, shiftKey: false, timeStamp: 42
  });
  keyCb(native);
  const expected = { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38, which: 38, location: 0, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, repeat: false, isComposing: false, mod: true, trusted: true };
  assert.deepEqual(docSeen, [expected]);
  assert.deepEqual(winSeen, [expected]);

  keyCb(nativeKeyboardEvent({
    type: 'keydown', key: ' ', code: 'Space', keyCode: 32, which: 32, location: 0,
    repeat: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, timeStamp: 43
  }));
  assert.equal(winSeen.length, 2);
  assert.equal(winSeen[1].key, ' ');
  assert.equal(winSeen[1].code, 'Space');
  assert.equal(winSeen[1].keyCode, 32);
  assert.equal(winSeen[1].which, 32);
});

test('shim 平台 keyup 通道通知 document/window（裸监听迁移到 shim window 后释放按键）', () => {
  let upCb = null;
  const platform = fakePlatform({ onKeyUp(cb) { upCb = cb; } });
  const { dom } = boot({ platform, compiled: fixture(), installGlobals: false });
  assert.equal(typeof upCb, 'function');
  const seen = [];
  dom.document.addEventListener('keyup', (event) => seen.push(['doc', event.type, event.code]));
  dom.window.addEventListener('keyup', (event) => seen.push(['win', event.type, event.code]));
  upCb({ type: 'keyup', key: 'd', code: 'KeyD', keyCode: 68, which: 68, bubbles: true });
  assert.deepEqual(seen, [['doc', 'keyup', 'KeyD'], ['win', 'keyup', 'KeyD']]);
});

test('browser 平台把宿主 keyup 字段转为普通对象 emit（不含原型 getter 丢失）', () => {
  const winListeners = new Map();
  const win = {
    innerWidth: 800, innerHeight: 600, devicePixelRatio: 1, parent: null,
    location: { search: '' },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    addEventListener(type, handler) { winListeners.set(type, handler); },
    removeEventListener() {}
  };
  const doc = { hidden: false, addEventListener() {}, removeEventListener() {} };
  const platform = createBrowserPlatform({ win, doc, strict: false });
  let emitted = null;
  platform.onKeyUp((payload) => { emitted = payload; });
  const native = nativeKeyboardEvent({
    type: 'keyup', key: 'd', code: 'KeyD', keyCode: 68, which: 68, location: 0,
    repeat: false, isComposing: false, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, timeStamp: 321
  });
  assert.equal(typeof winListeners.get('keyup'), 'function', '平台需监听宿主 keyup');
  winListeners.get('keyup')(native);
  assert.ok(emitted);
  assert.equal(emitted.type, 'keyup');
  assert.equal(emitted.key, 'd');
  assert.equal(emitted.code, 'KeyD');
  assert.equal(emitted.keyCode, 68);
});
