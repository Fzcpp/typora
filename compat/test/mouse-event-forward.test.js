import test from 'node:test';
import assert from 'node:assert/strict';
import { boot } from '../src/boot.js';
import { createBrowserPlatform } from '../src/platform/browser.js';

const el = (tag, id, classes = [], children = []) => ({ tag, id, classes, attrs: {}, text: null, style: {}, children });

function fixture() {
  return {
    version: 1, game: 'mouse-event-forward', viewport: { width: 800, height: 600 },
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

/** Native MouseEvent-like object: every field lives on prototype getters, own keys empty. */
function nativeMouseEvent(fields) {
  const proto = {};
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(proto, key, { get() { return value; }, enumerable: true, configurable: true });
  }
  return Object.create(proto);
}

test('browser 平台把宿主 mousemove/mousedown/mouseup 原型字段转为普通对象 emit', () => {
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
  const emitted = {};
  platform.onMouseMove((payload) => { emitted.move = payload; });
  platform.onMouseDown((payload) => { emitted.down = payload; });
  platform.onMouseUp((payload) => { emitted.up = payload; });

  const move = nativeMouseEvent({
    type: 'mousemove', clientX: 120, clientY: 80, screenX: 140, screenY: 90,
    movementX: 7, movementY: -3, offsetX: 100, offsetY: 60, button: 0, buttons: 0, detail: 0,
    ctrlKey: false, shiftKey: true, altKey: false, metaKey: false, timeStamp: 11
  });
  assert.deepEqual(Object.keys(move), [], '夹具必须模拟只有原型 getter 的原生 MouseEvent');
  assert.equal(typeof winListeners.get('mousemove'), 'function', '平台需监听宿主 mousemove');
  winListeners.get('mousemove')(move);
  assert.ok(emitted.move);
  assert.equal(Object.getPrototypeOf(emitted.move), Object.prototype);
  assert.equal(emitted.move.type, 'mousemove');
  assert.equal(emitted.move.clientX, 120);
  assert.equal(emitted.move.clientY, 80);
  assert.equal(emitted.move.screenX, 140);
  assert.equal(emitted.move.screenY, 90);
  assert.equal(emitted.move.movementX, 7);
  assert.equal(emitted.move.movementY, -3);
  assert.equal(emitted.move.offsetX, 100);
  assert.equal(emitted.move.offsetY, 60);
  assert.equal(emitted.move.button, 0);
  assert.equal(emitted.move.shiftKey, true);
  assert.equal(emitted.move.timeStamp, 11);

  assert.equal(typeof winListeners.get('mousedown'), 'function', '平台需监听宿主 mousedown');
  winListeners.get('mousedown')(nativeMouseEvent({ type: 'mousedown', clientX: 120, clientY: 80, button: 0, buttons: 1, timeStamp: 12 }));
  assert.equal(emitted.down.type, 'mousedown');
  assert.equal(emitted.down.button, 0);
  assert.equal(emitted.down.buttons, 1);

  assert.equal(typeof winListeners.get('mouseup'), 'function', '平台需监听宿主 mouseup');
  winListeners.get('mouseup')(nativeMouseEvent({ type: 'mouseup', clientX: 121, clientY: 82, button: 0, buttons: 0, timeStamp: 13 }));
  assert.equal(emitted.up.type, 'mouseup');
  assert.equal(emitted.up.clientX, 121);
  assert.equal(emitted.up.buttons, 0);
});

test('shim 把宿主鼠标通道派发给 document/window 并保留字段与停止冒泡语义', () => {
  let moveCb = null; let downCb = null; let upCb = null;
  const platform = fakePlatform({
    onMouseMove(cb) { moveCb = cb; },
    onMouseDown(cb) { downCb = cb; },
    onMouseUp(cb) { upCb = cb; }
  });
  const { dom } = boot({ platform, compiled: fixture(), installGlobals: false });
  assert.equal(typeof moveCb, 'function');
  assert.equal(typeof downCb, 'function');
  assert.equal(typeof upCb, 'function');
  const seen = [];
  dom.document.addEventListener('mousemove', (event) => seen.push(['doc-move', event.type, event.clientX, event.clientY, event.movementX, event.shiftKey, event.isTrusted]));
  dom.window.addEventListener('mousemove', (event) => seen.push(['win-move', event.type, event.clientX, event.clientY, event.movementX, event.shiftKey, event.isTrusted]));
  dom.window.addEventListener('mousedown', (event) => seen.push(['win-down', event.button, event.buttons, event.isTrusted]));
  dom.window.addEventListener('mouseup', (event) => seen.push(['win-up', event.button, event.buttons, event.isTrusted]));
  moveCb({ type: 'mousemove', clientX: 120, clientY: 80, movementX: 7, shiftKey: true, timeStamp: 21 });
  downCb({ type: 'mousedown', clientX: 120, clientY: 80, button: 0, buttons: 1, timeStamp: 22 });
  upCb({ type: 'mouseup', clientX: 121, clientY: 82, button: 0, buttons: 0, timeStamp: 23 });
  assert.deepEqual(seen, [
    ['doc-move', 'mousemove', 120, 80, 7, true, true],
    ['win-move', 'mousemove', 120, 80, 7, true, true],
    ['win-down', 0, 1, true],
    ['win-up', 0, 0, true]
  ]);

  let docStops = 0; let winAfterStop = 0;
  dom.document.addEventListener('mousedown', (event) => { docStops += 1; event.stopImmediatePropagation(); });
  dom.window.addEventListener('mousedown', () => { winAfterStop += 1; });
  const before = seen.length;
  downCb({ type: 'mousedown', clientX: 10, clientY: 20, button: 0, buttons: 1 });
  assert.equal(docStops, 1);
  assert.equal(winAfterStop, 0);
  assert.equal(seen.length, before, 'document 上 stopImmediatePropagation 后不能再到 window');
});
