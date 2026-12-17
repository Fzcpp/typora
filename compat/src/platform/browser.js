import { assertPlatform, normalizeTouch } from './interface.js';

/**
 * Browser implementation of the platform contract.
 *
 * `strict` does NOT wrap the real `document`; the DOM shim installed by the
 * runtime is strict instead. Any game code that reaches for a browser API that
 * was not mapped in the shim throws immediately, which is how we detect an
 * incomplete port before entering WeChat.
 */
export function createBrowserPlatform(options = {}) {
  const {
    strict = true,
    doc = globalThis.document,
    win = globalThis.window
  } = options;

  if (!doc || !win) {
    throw new Error('[platform:browser] requires document and window');
  }

  /** @type {Record<string, Set<Function>>} */
  const listeners = {
    touchstart: new Set(),
    touchmove: new Set(),
    touchend: new Set(),
    keydown: new Set(),
    keyup: new Set(),
    mousemove: new Set(),
    mousedown: new Set(),
    mouseup: new Set(),
    wheel: new Set(),
    show: new Set(),
    hide: new Set()
  };

  let firstCanvas = true;

  const emit = (type, payload) => {
    for (const fn of listeners[type] || []) fn(payload);
  };

  const platform = {
    name: 'browser',
    strict,

    createCanvas(width = 1, height = 1) {
      const canvas = doc.createElement('canvas');
      canvas.width = Math.max(1, width | 0);
      canvas.height = Math.max(1, height | 0);
      if (firstCanvas) {
        firstCanvas = false;
        canvas.style.display = 'block';
        doc.body.appendChild(canvas);
      }
      return canvas;
    },

    /**
     * The normal line box of a font, measured in the real document.
     *
     * Canvas metadata only ever describes the primary font, but a CJK line grows
     * to the strut of the fallback font that actually draws the glyphs. One
     * detached span answers it exactly; the layout caches the result per font.
     */
    fontLineHeight(font, sample = 'Hg') {
      const body = doc.body;
      if (!body) return null;
      const wrap = doc.createElement('span');
      wrap.style.cssText = 'position:absolute;left:-9999px;top:0;margin:0;padding:0;border:0;'
        + 'line-height:normal;white-space:nowrap;visibility:hidden;pointer-events:none';
      wrap.style.font = String(font || '');
      // An empty inline-block sits its bottom edge on the baseline, so its
      // bottom offset is exactly where the line draws its text.
      const pin = doc.createElement('span');
      pin.style.cssText = 'display:inline-block;width:0;height:0;margin:0;padding:0;border:0';
      wrap.appendChild(pin);
      wrap.appendChild(doc.createTextNode(String(sample || 'Hg')));
      body.appendChild(wrap);
      const box = wrap.getBoundingClientRect();
      const pinBox = pin.getBoundingClientRect();
      wrap.remove();
      if (!(box.height > 0)) return null;
      const ascent = pinBox.bottom - box.top;
      return {
        height: box.height,
        ascent: Number.isFinite(ascent) && ascent > 0 ? Math.min(ascent, box.height) : null
      };
    },

    getSystemInfoSync() {
      return {
        screenWidth: win.innerWidth,
        screenHeight: win.innerHeight,
        windowWidth: win.innerWidth,
        windowHeight: win.innerHeight,
        pixelRatio: win.devicePixelRatio || 1,
        pointerCoarse: Boolean(win.matchMedia?.('(pointer: coarse)').matches || win.matchMedia?.('(hover: none)').matches),
        platform: 'browser',
        benchmarkLevel: 4
      };
    },

    onTouchStart(cb) { listeners.touchstart.add(cb); },
    onTouchMove(cb) { listeners.touchmove.add(cb); },
    onTouchEnd(cb) { listeners.touchend.add(cb); },
    onKeyDown(cb) { listeners.keydown.add(cb); },
    onKeyUp(cb) { listeners.keyup.add(cb); },
    onMouseMove(cb) { listeners.mousemove.add(cb); },
    onMouseDown(cb) { listeners.mousedown.add(cb); },
    onMouseUp(cb) { listeners.mouseup.add(cb); },
    onWheel(cb) { listeners.wheel.add(cb); },
    onShow(cb) { listeners.show.add(cb); },
    onHide(cb) { listeners.hide.add(cb); },

    setStorageSync(key, value) {
      win.localStorage.setItem(String(key), JSON.stringify(value));
    },
    getStorageSync(key) {
      const raw = win.localStorage.getItem(String(key));
      if (raw == null) return '';
      try { return JSON.parse(raw); } catch { return raw; }
    },
    removeStorageSync(key) {
      win.localStorage.removeItem(String(key));
    },

    async request(url, options = {}) {
      const response = await win.fetch(url, options);
      const type = response.headers?.get?.('content-type') || '';
      const data = type.includes('json') ? await response.json() : await response.text();
      return { statusCode: response.status, data };
    },

    createAudio(src) {
      const audio = new win.Audio(src);
      return {
        play() { return audio.play(); },
        stop() { audio.pause(); audio.currentTime = 0; },
        setVolume(v) { audio.volume = Math.max(0, Math.min(1, v)); },
        destroy() { audio.pause(); audio.src = ''; }
      };
    },

    postMessage(message, targetOrigin = '*') {
      if (win.parent === win) return false;
      win.parent.postMessage(message, targetOrigin);
      return true;
    },

    isEmbedded() {
      return win.parent !== win;
    },

    getLaunchQuery() {
      const query = {};
      const search = win.location.search.replace(/^\?/, '');
      for (const pair of search.split('&')) {
        if (!pair) continue;
        const [key, value = ''] = pair.split('=');
        query[decodeURIComponent(key)] = decodeURIComponent(value);
      }
      return query;
    },

    toTempFilePath(canvas, options = {}) {
      return Promise.resolve(canvas.toDataURL(options.type || 'image/png'));
    },

    getGPU() { return null; },

    now() {
      return win.performance ? win.performance.now() : Date.now();
    },

    /**
     * Decode an image source (data URI or page-relative path) into a drawable
     * element with its natural size. Without this the host has no `loadImage` at
     * all, so `<img>` never fired `load`, stayed 0x0 and painted nothing.
     */
    loadImage(src) {
      return new Promise((resolve) => {
        const image = new win.Image();
        image.onload = () => resolve({
          image,
          width: image.naturalWidth || image.width || 0,
          height: image.naturalHeight || image.height || 0
        });
        image.onerror = () => resolve(null);
        image.src = String(src == null ? '' : src);
      });
    },

    raf(cb) { return win.requestAnimationFrame(cb); },
    caf(id) { win.cancelAnimationFrame(id); }
  };

  const start = (event) => emit(event.type === 'pointerdown' ? 'touchstart'
    : event.type === 'pointermove' ? 'touchmove'
      : 'touchend', normalizeTouch(event));
  win.addEventListener('pointerdown', start);
  win.addEventListener('pointermove', start);
  win.addEventListener('pointerup', start);
  win.addEventListener('pointercancel', start);
  // Native KeyboardEvent exposes key/code/keyCode/which/location/modifiers as
  // prototype getters, so handing the raw event to the shim and spreading it
  // loses every field (PAT-01: window/document listeners saw ''/0). Read the
  // fields here into a plain object before emitting.
  const keyboardEventPayload = (event) => {
    const keyCode = Number(event.keyCode ?? event.which ?? 0);
    const which = Number(event.which ?? event.keyCode ?? 0);
    return {
      type: event.type || 'keydown',
      key: event.key ?? event.keyName ?? '',
      code: event.code ?? '',
      location: Number(event.location) || 0,
      keyCode: Number.isFinite(keyCode) ? keyCode : 0,
      which: Number.isFinite(which) ? which : 0,
      charCode: Number(event.charCode) || 0,
      repeat: !!event.repeat,
      isComposing: !!event.isComposing,
      altKey: !!event.altKey,
      ctrlKey: !!event.ctrlKey,
      metaKey: !!event.metaKey,
      shiftKey: !!event.shiftKey,
      timeStamp: event.timeStamp
    };
  };
  win.addEventListener('keydown', (event) => emit('keydown', keyboardEventPayload(event)));
  win.addEventListener('keyup', (event) => emit('keyup', keyboardEventPayload(event)));
  // 裸 mouse 监听迁到 shim window 后（Game.bindInput 的瞄准/开火），宿主鼠标事件
  // 必须像键盘一样走平台通道转发；原生 MouseEvent 字段同样在原型 getter 上，逐项读取。
  const mouseEventPayload = (event, type) => {
    const numeric = (value, fallback = 0) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    };
    const clientX = numeric(event.clientX);
    const clientY = numeric(event.clientY);
    return {
      type: event.type || type,
      clientX,
      clientY,
      screenX: numeric(event.screenX, clientX),
      screenY: numeric(event.screenY, clientY),
      movementX: numeric(event.movementX),
      movementY: numeric(event.movementY),
      offsetX: numeric(event.offsetX, clientX),
      offsetY: numeric(event.offsetY, clientY),
      button: numeric(event.button),
      buttons: numeric(event.buttons),
      detail: numeric(event.detail),
      ctrlKey: !!event.ctrlKey,
      shiftKey: !!event.shiftKey,
      altKey: !!event.altKey,
      metaKey: !!event.metaKey,
      timeStamp: event.timeStamp
    };
  };
  win.addEventListener('mousemove', (event) => emit('mousemove', mouseEventPayload(event, 'mousemove')));
  win.addEventListener('mousedown', (event) => emit('mousedown', mouseEventPayload(event, 'mousedown')));
  win.addEventListener('mouseup', (event) => emit('mouseup', mouseEventPayload(event, 'mouseup')));
  win.addEventListener('wheel', (event) => {
    emit('wheel', event);
    event.preventDefault();
  }, { passive: false });
  doc.addEventListener('visibilitychange', () => {
    emit(doc.hidden ? 'hide' : 'show', { timeStamp: Date.now() });
  });

  return assertPlatform(platform);
}

export default createBrowserPlatform;
