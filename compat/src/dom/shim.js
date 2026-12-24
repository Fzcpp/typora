import {
  UINode, setActiveElementHook, setEventBubbleTail, noteKeyboardInput, resolveComputedStyle, setMediaEnvironment, ruleMediaMatches, firstLineStyleOf, INITIAL_STYLE, defaultDisplay, resolvedFontPxOf, recordViewportInvalidation, setUiImgLoadBridge, hydrateImgLoadsUnder, computedBoxLengthTextOf
} from '../ui/tree.js';
import { createCanvasNode } from './canvas.js';
import { mediaMatches } from '../css/media.js';
import { lineHeightOf } from '../ui/text.js';

// document.elementFromPoint 的顶层命中实现由 boot 注入（events.js 导出的 raw hitTest，
// 保留视觉盒与层叠序、不走 nearestInteractive）；未注入时保守返回 null。
let elementFromPointHook = null;
export function setElementFromPointHook(hook) {
  elementFromPointHook = typeof hook === 'function' ? hook : null;
}

/**
 * Strict DOM shim. It exposes only the APIs the existing games actually use.
 * Any unmapped member throws, so an incomplete port fails fast in the browser
 * instead of surfacing later on a real device.
 */

const camel = (name) => {
  const text = String(name);
  if (text.startsWith('--')) return text;
  return text.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
};

const PIXEL_PROPS = new Set([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'left', 'top', 'right', 'bottom', 'gap', 'rowGap', 'columnGap', 'flexBasis',
  'fontSize', 'letterSpacing', 'wordSpacing', 'lineHeight', 'borderRadius',
  'borderWidth', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft'
]);

/**
 * Web APIs a browser window really has. Reading one of these and finding it
 * unmapped is a porting error the adapter must report loudly; reading any
 * other name is just a global that does not exist, which is `undefined` in a
 * browser. Library probes (three.js reads `window.__THREE__`) must not abort
 * the game.
 */
const BROWSER_WINDOW_APIS = new Set([
  'fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'Worker', 'SharedWorker', 'ServiceWorker',
  'indexedDB', 'localStorage', 'sessionStorage', 'caches', 'navigator', 'location', 'history',
  'screen', 'matchMedia', 'getComputedStyle', 'getSelection', 'requestIdleCallback',
  'IntersectionObserver', 'MutationObserver', 'ResizeObserver', 'PerformanceObserver',
  'performance', 'crypto', 'URL', 'URLSearchParams', 'Blob', 'File', 'FileReader', 'FormData',
  'DOMParser', 'XMLSerializer', 'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'structuredClone',
  'queueMicrotask', 'alert', 'confirm', 'prompt', 'open', 'close', 'focus', 'blur', 'stop',
  'scroll', 'scrollTo', 'scrollBy', 'postMessage', 'addEventListener', 'removeEventListener',
  'dispatchEvent', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'devicePixelRatio', 'innerWidth', 'innerHeight',
  'outerWidth', 'outerHeight', 'pageXOffset', 'pageYOffset', 'scrollX', 'scrollY',
  'Image', 'Audio', 'AudioContext', 'OffscreenCanvas', 'CanvasRenderingContext2D',
  'WebGLRenderingContext', 'HTMLElement', 'Element', 'Node', 'CustomEvent', 'Event',
  'KeyboardEvent', 'MouseEvent', 'PointerEvent', 'TouchEvent', 'Notification', 'geolocation'
]);

function strictProxy(target, label, knownApis = null) {
  return new Proxy(target, {
    get(object, property) {
      if (typeof property === 'symbol') return object[property];
      if (property in object) return object[property];
      if (knownApis && !knownApis.has(String(property))) return undefined;
      throw new Error('[strict-dom] ' + label + '.' + String(property) + ' is not mapped by the adapter');
    },
    set(object, property, value) {
      object[property] = value;
      return true;
    },
    has(object, property) { return property in object; },
    ownKeys(object) { return Reflect.ownKeys(object); },
    getOwnPropertyDescriptor(object, property) {
      return Reflect.getOwnPropertyDescriptor(object, property);
    }
  });
}

function formatLength(value) {
  if (typeof value === 'number') return value + 'px';
  return String(value);
}

function formatComputedValue(key, value) {
  if (value == null) return '';
  if (typeof value === 'number') return PIXEL_PROPS.has(key) ? value + 'px' : String(value);
  if (typeof value === 'object') {
    if ('top' in value && 'left' in value) {
      return [value.top, value.right, value.bottom, value.left].map(formatLength).join(' ');
    }
    if ('width' in value && 'color' in value) return '1px ' + value.color;
    if ('x' in value && 'color' in value) return value.x + 'px ' + value.y + 'px ' + value.blur + 'px ' + value.color;
    if (value.stops || value.layers) return value.raw || '';
    return '';
  }
  return String(value);
}

/** Minimal URLSearchParams so `new URLSearchParams(location.search)` works. */
class ShimURLSearchParams {
  constructor(init = '') {
    this._entries = [];
    if (init == null) return;
    if (typeof init === 'string') {
      for (const pair of init.replace(/^\?/, '').split('&')) {
        if (!pair) continue;
        const index = pair.indexOf('=');
        const key = index < 0 ? pair : pair.slice(0, index);
        const value = index < 0 ? '' : pair.slice(index + 1);
        this._entries.push([decodePart(key), decodePart(value)]);
      }
      return;
    }
    if (Array.isArray(init)) {
      for (const entry of init) this._entries.push([String(entry[0]), String(entry[1] ?? '')]);
      return;
    }
    if (typeof init === 'object') {
      for (const [key, value] of Object.entries(init)) this._entries.push([String(key), String(value ?? '')]);
    }
  }
  get size() { return this._entries.length; }
  get(name) {
    const key = String(name);
    const found = this._entries.find((entry) => entry[0] === key);
    return found ? found[1] : null;
  }
  getAll(name) {
    const key = String(name);
    return this._entries.filter((entry) => entry[0] === key).map((entry) => entry[1]);
  }
  has(name) { return this._entries.some((entry) => entry[0] === String(name)); }
  append(name, value) { this._entries.push([String(name), String(value)]); }
  set(name, value) {
    const key = String(name);
    const target = this._entries.find((entry) => entry[0] === key);
    if (target) target[1] = String(value);
    else this._entries.push([key, String(value)]);
  }
  delete(name) { this._entries = this._entries.filter((entry) => entry[0] !== String(name)); }
  sort() { this._entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)); }
  forEach(callback, thisArg) {
    for (const [key, value] of this._entries) callback.call(thisArg, value, key, this);
  }
  *entries() { yield* this._entries; }
  *keys() { for (const [key] of this._entries) yield key; }
  *values() { for (const [, value] of this._entries) yield value; }
  [Symbol.iterator]() { return this.entries(); }
  toString() {
    return this._entries
      .map(([key, value]) => encodePart(key) + '=' + encodePart(value))
      .join('&');
  }
}

function decodePart(value) {
  try { return decodeURIComponent(String(value).replace(/\+/g, ' ')); } catch { return String(value); }
}
function encodePart(value) {
  return encodeURIComponent(String(value)).replace(/%20/g, '+');
}

/** AudioParam-like object: every scheduling call is accepted and ignored. */
function audioParam(value = 0) {
  return {
    value,
    defaultValue: value,
    minValue: -3.4e38,
    maxValue: 3.4e38,
    setValueAtTime() { return this; },
    linearRampToValueAtTime() { return this; },
    exponentialRampToValueAtTime() { return this; },
    setTargetAtTime() { return this; },
    setValueCurveAtTime() { return this; },
    cancelScheduledValues() { return this; },
    cancelAndHoldAtTime() { return this; }
  };
}

function audioNode(extra = {}) {
  return {
    connect(target) { return target; },
    disconnect() {},
    ...extra
  };
}

/** WebAudio stub: enough of the graph to run procedural audio without sound. */
class ShimAudioContext {
  constructor() {
    this.state = 'running';
    this.sampleRate = 44100;
    this.currentTime = 0;
    this.baseLatency = 0;
    this.destination = audioNode({ maxChannelCount: 2 });
    this.listener = audioNode({ positionX: audioParam(0), positionY: audioParam(0), positionZ: audioParam(0) });
    this.onstatechange = null;
  }
  createGain() { return audioNode({ gain: audioParam(1) }); }
  createDynamicsCompressor() {
    return audioNode({
      threshold: audioParam(-24), knee: audioParam(30), ratio: audioParam(12),
      attack: audioParam(0.003), release: audioParam(0.25), reduction: 0
    });
  }
  createBufferSource() {
    return audioNode({
      buffer: null, loop: false, loopStart: 0, loopEnd: 0,
      playbackRate: audioParam(1), detune: audioParam(0), onended: null,
      start() {}, stop() {}, addEventListener() {}, removeEventListener() {}
    });
  }
  createOscillator() {
    return audioNode({
      type: 'sine', frequency: audioParam(440), detune: audioParam(0), onended: null,
      start() {}, stop() {}, setPeriodicWave() {}, addEventListener() {}, removeEventListener() {}
    });
  }
  createBiquadFilter() {
    return audioNode({
      type: 'lowpass', frequency: audioParam(350), Q: audioParam(1), gain: audioParam(0), detune: audioParam(0)
    });
  }
  createStereoPanner() { return audioNode({ pan: audioParam(0) }); }
  createPanner() { return audioNode({ positionX: audioParam(0), positionY: audioParam(0), positionZ: audioParam(0) }); }
  createConvolver() { return audioNode({ buffer: null, normalize: true }); }
  createWaveShaper() { return audioNode({ curve: null, oversample: 'none' }); }
  createDelay() { return audioNode({ delayTime: audioParam(0) }); }
  createAnalyser() {
    return audioNode({
      fftSize: 2048, frequencyBinCount: 1024, smoothingTimeConstant: 0.8,
      getByteFrequencyData() {}, getByteTimeDomainData() {}, getFloatFrequencyData() {}
    });
  }
  createChannelMerger() { return audioNode({ numberOfInputs: 6 }); }
  createChannelSplitter() { return audioNode({ numberOfOutputs: 6 }); }
  createBuffer(channels = 1, length = 1, sampleRate = 44100) {
    const data = [];
    for (let index = 0; index < Math.max(1, channels); index++) data.push(new Float32Array(Math.max(1, length)));
    return {
      numberOfChannels: Math.max(1, channels),
      length: Math.max(1, length),
      sampleRate,
      duration: Math.max(1, length) / (sampleRate || 44100),
      getChannelData: (index) => data[index] || data[0]
    };
  }
  decodeAudioData(_data, onSuccess) {
    const buffer = this.createBuffer(1, 1, this.sampleRate);
    if (typeof onSuccess === 'function') onSuccess(buffer);
    return Promise.resolve(buffer);
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
  suspend() { this.state = 'suspended'; return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
  addEventListener() {}
  removeEventListener() {}
}

/**
 * Install a global without throwing on read-only host properties.
 * Browsers expose `document`/`window` as getter-only accessors and `location`
 * is unforgeable, so plain assignment throws in ESM strict mode.
 */
function defineGlobal(key, value, force = false) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    if (descriptor && !descriptor.configurable) return false;
    if (!force && globalThis[key] != null) return false;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      enumerable: descriptor ? descriptor.enumerable : true,
      writable: true,
      value
    });
    return true;
  } catch {
    return false;
  }
}

/** ResizeObserver stub: emits one deferred entry per observed node. */
class ShimResizeObserver {
  constructor(callback) {
    this.callback = typeof callback === 'function' ? callback : () => {};
    this.targets = new Set();
  }
  observe(target) {
    if (!target) return;
    this.targets.add(target);
    Promise.resolve().then(() => this.report([target]));
  }
  report(targets) {
    const entries = [];
    for (const target of this.targets) {
      if (!targets.includes(target)) continue;
      const rect = typeof target.getBoundingClientRect === 'function'
        ? target.getBoundingClientRect()
        : { width: 0, height: 0, top: 0, left: 0 };
      entries.push({
        target,
        contentRect: { ...rect, width: rect.width, height: rect.height },
        borderBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
        contentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }]
      });
    }
    if (entries.length) this.callback(entries, this);
  }
  unobserve(target) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); }
}

class ShimIntersectionObserver {
  constructor(callback) { this.callback = typeof callback === 'function' ? callback : () => {}; }
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

export function installDomShim(platform, root, options = {}) {
  // #206：为 UINode('img') 注入平台图片解码桥，并回填启动前已解析的静态 <img> 的加载任务。
  if (platform && typeof platform.loadImage === 'function') {
    setUiImgLoadBridge((url) => platform.loadImage(url));
    if (root) hydrateImgLoadsUnder(root);
  }
  const strict = options.strict ?? platform.strict ?? true;
  const info = platform.getSystemInfoSync();
  const live = {
    width: options.viewport?.width ?? info.windowWidth ?? info.screenWidth ?? 375,
    height: options.viewport?.height ?? info.windowHeight ?? info.screenHeight ?? 667,
    pixelRatio: info.pixelRatio || 1
  };
  const rules = options.rules || root.styleRules || [];
  const variables = options.variables || {};
  const pseudoRules = options.pseudoRules || [];
  const mediaEnv = {
    reducedMotion: options.reducedMotion === true,
    colorScheme: options.colorScheme || 'light',
    pointerCoarse: info.pointerCoarse === true,
    devicePixelRatio: live.pixelRatio
  };
  setMediaEnvironment({ width: live.width, height: live.height }, mediaEnv);

  const windowListeners = new Map();
  const documentListeners = new Map();
  let activeElement = root;

  /**
   * Event objects. Every DOM event constructor takes the same `(type, init)`
   * shape and differs only in the fields it carries, so the typed ones extend a
   * small base instead of each re-implementing bubbling flags.
   *
   * `new MouseEvent('click', { clientX: 12 })` used to fall back to this base,
   * which dropped clientX/clientY and made a synthetic click land at (0, 0).
   */
  class ShimEvent {
    constructor(type, init = {}) {
      this.type = String(type == null ? '' : type);
      this.detail = init.detail;
      this.bubbles = !!init.bubbles;
      this.cancelable = !!init.cancelable;
      this.composed = !!init.composed;
      this.defaultPrevented = false;
      this.propagationStopped = false;
      this.immediatePropagationStopped = false;
      this.cancelBubble = false;
      this.target = null;
      this.currentTarget = null;
      this.timeStamp = Date.now();
    }
    preventDefault() {
      if (this.cancelable) this.defaultPrevented = true;
      this.returnValue = false;
    }
    stopPropagation() { this.propagationStopped = true; this.cancelBubble = true; }
    stopImmediatePropagation() { this.immediatePropagationStopped = true; this.stopPropagation(); }
    composedPath() { return this.target ? [this.target] : []; }
    get isTrusted() { return false; }
  }
  class ShimMouseEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.clientX = Number(init.clientX) || 0;
      this.clientY = Number(init.clientY) || 0;
      this.screenX = Number(init.screenX) || 0;
      this.screenY = Number(init.screenY) || 0;
      this.movementX = Number(init.movementX) || 0;
      this.movementY = Number(init.movementY) || 0;
      this.offsetX = this.clientX;
      this.offsetY = this.clientY;
      this.button = Number(init.button) || 0;
      this.buttons = Number(init.buttons) || 0;
      this.ctrlKey = !!init.ctrlKey;
      this.shiftKey = !!init.shiftKey;
      this.altKey = !!init.altKey;
      this.metaKey = !!init.metaKey;
    }
  }
  class ShimPointerEvent extends ShimMouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.pointerId = Number(init.pointerId) || 1;
      this.pointerType = init.pointerType || 'touch';
      this.width = Number(init.width) || 1;
      this.height = Number(init.height) || 1;
      this.pressure = Number(init.pressure) || 0;
      this.isPrimary = init.isPrimary !== false;
    }
  }
  class ShimKeyboardEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      const keyCode = Number(init.keyCode ?? init.which ?? 0);
      const which = Number(init.which ?? init.keyCode ?? 0);
      this.key = init.key || '';
      this.code = init.code || '';
      this.location = Number(init.location) || 0;
      this.keyCode = Number.isFinite(keyCode) ? keyCode : 0;
      this.which = Number.isFinite(which) ? which : 0;
      this.charCode = Number(init.charCode) || 0;
      this.repeat = !!init.repeat;
      this.isComposing = !!init.isComposing;
      this.ctrlKey = !!init.ctrlKey;
      this.shiftKey = !!init.shiftKey;
      this.altKey = !!init.altKey;
      this.metaKey = !!init.metaKey;
    }
    getModifierState(name) {
      const key = { Alt: 'altKey', Control: 'ctrlKey', Meta: 'metaKey', Shift: 'shiftKey' }[String(name || '')];
      return key ? !!this[key] : false;
    }
  }
  class ShimTouchEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.touches = init.touches || [];
      this.targetTouches = init.targetTouches || [];
      this.changedTouches = init.changedTouches || [];
    }
  }
  class ShimFocusEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.relatedTarget = init.relatedTarget || null;
    }
  }
  class ShimMessageEvent extends ShimEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.data = init.data;
      this.origin = init.origin || '';
    }
  }
  class CustomEvent extends ShimEvent {}
  class Event extends ShimEvent {}
  class MouseEvent extends ShimMouseEvent {}
  class PointerEvent extends ShimPointerEvent {}
  class KeyboardEvent extends ShimKeyboardEvent {}
  class TouchEvent extends ShimTouchEvent {}
  class FocusEvent extends ShimFocusEvent {}
  class MessageEvent extends ShimMessageEvent {}

  const addListener = (store) => (type, handler, options) => {
    if (!handler) return;
    const signal = options && typeof options === 'object' ? options.signal : null;
    if (signal && signal.aborted) return;
    if (!store.has(type)) store.set(type, new Set());
    store.get(type).add(handler);
    if (signal && typeof signal.addEventListener === 'function') {
      try {
        signal.addEventListener('abort', () => { store.get(type)?.delete(handler); }, { once: true });
      } catch { /* signal 不可监听时按普通注册处理 */ }
    }
  };
  const removeListener = (store) => (type, handler) => { store.get(type)?.delete(handler); };
  // stopImmediatePropagation 终止当前目标剩余 listener 且不再冒泡。兼容平台/旧 plain-object 事件：
  // 其 stopImmediatePropagation 只置 propagationStopped 而未设 cancelBubble（标准 stopPropagation 两者都置）。
  const immediateStopEnabled = () => globalThis.__typoraDisableStopImmediatePropagation !== true;
  const isImmediateStopped = (event) => !!event && (event.immediatePropagationStopped === true
    || (event.propagationStopped === true && event.cancelBubble !== true));
  const shouldBreakImmediate = (event) => immediateStopEnabled() && isImmediateStopped(event);
  const dispatchTo = (store, event) => {
    for (const handler of [...(store.get(event.type) || [])]) {
      if (shouldBreakImmediate(event)) break;
      if (typeof handler === 'function') handler(event);
      else if (handler && typeof handler.handleEvent === 'function') handler.handleEvent(event);
      if (shouldBreakImmediate(event)) break;
    }
    return !event.defaultPrevented;
  };
  let domContentLoadedFired = false;
  const dispatch = (store) => (event) => {
    if (event && event.type === 'DOMContentLoaded') domContentLoadedFired = true;
    dispatchTo(store, event);
    return !event.defaultPrevented;
  };

  const getComputedStyle = (element, pseudoElement = null) => {
    const target = element && element.style ? element : root;
    let computed;
    if (pseudoElement) {
      const base = String(pseudoElement).startsWith('::') ? pseudoElement : '::' + pseudoElement;
      if (base === '::first-line') {
        // ::first-line 继承宿主计算样式，再叠命中的首行规则；没有规则命中时与宿主一致。
        const first = firstLineStyleOf(target);
        computed = first || resolveComputedStyle(target, rules, variables);
      } else {
        computed = { ...INITIAL_STYLE };
        for (const rule of pseudoRules) {
          if (rule.pseudo !== base) continue;
          if (rule.media && !ruleMediaMatches(rule)) continue;
          if (!target.matches?.(rule.selector)) continue;
          Object.assign(computed, rule.style);
        }
      }
    } else {
      computed = resolveComputedStyle(target, rules, variables);
    }
    const important = computed.important || new Set();
    // CSSOM computed value 口径：fontSize 要返回 used px（如 14.4px），不能把 calc()/rem 原文交给调用方；
    // lineHeight 依赖解析后的字号（normal/无单位倍率才不再按 16px 回退）。只影响读取面，不改 _computed。
    const usedFontPx = () => {
      if (pseudoElement || globalThis.__typoraDisableComputedFontPx === true) return null;
      try {
        const px = resolvedFontPxOf(target);
        return Number.isFinite(px) && px > 0 ? px : null;
      } catch { return null; }
    };
    // 未声明 min/max 的 Chrome computed 初值：max 恒 none；min 在 flex/grid item 上为 auto，其余元素为 0px。
    // 只在门面读取层补值，绝不写回共享 _computed。
    const minMaxInitialOf = (key) => {
      if (key === 'maxHeight' || key === 'maxWidth') return 'none';
      if (key !== 'minHeight' && key !== 'minWidth') return null;
      const p = target && target.parentElement;
      let pd = '';
      try { if (p) pd = String((p._computed || resolveComputedStyle(p, rules, variables) || {}).display || ''); } catch { pd = ''; }
      return (pd.includes('flex') || pd.includes('grid')) ? 'auto' : '0px';
    };
    const api = {
      getPropertyValue(name) {
        const key = camel(name);
        // CSS 动画 overlay 优先于级联 computed（运行中与 fill:forwards 终值同口径）。
        // 只读 _animatedStyle：不写回 _computed、不触样式缓存身份、不触发布局；
        // 属性 getter（Proxy）与 getPropertyValue() 都走这里，所以两种读法值一致。
        const animOverlay = target && target._animatedStyle;
        if (globalThis.__typoraDisableAnimatedComputedOverlay !== true
          && animOverlay && Object.prototype.hasOwnProperty.call(animOverlay, key)
          && animOverlay[key] !== null && animOverlay[key] !== undefined) {
          return formatComputedValue(key, animOverlay[key]);
        }
        if (key === 'fontSize') {
          const px = usedFontPx();
          if (px != null) return px + 'px';
        }
        if (key === 'lineHeight') {
          const px = usedFontPx();
          return lineHeightOf(px != null ? { ...computed, fontSize: px } : computed) + 'px';
        }
        if (key in computed) {
          // F7：只读门面折算盒尺寸长度→px（不改 _computed；伪元素保持原口径）。
          if (!pseudoElement) {
            const boxText = computedBoxLengthTextOf(key, computed[key], target);
            if (boxText != null) return boxText;
            if (!pseudoElement && (computed[key] == null || computed[key] === '')) {
              const emptyFallback = minMaxInitialOf(key);
              if (emptyFallback != null) return emptyFallback;
            }
          }
          return formatComputedValue(key, computed[key]);
        }
        if (key === 'display') return defaultDisplay(target.tagName);
        if (key === 'accentColor') return 'auto';
        if (!pseudoElement) {
          const initMinMax = minMaxInitialOf(key);
          if (initMinMax != null) return initMinMax;
        }
        const initial = INITIAL_STYLE[key];
        return initial == null ? '' : formatComputedValue(key, initial);
      },
      getPropertyPriority(name) { return important.has(camel(name)) ? 'important' : ''; },
      item(index) { return Object.values(computed)[index] ?? ''; },
      get length() { return Object.keys(computed).length; },
      get cssText() { return Object.entries(computed).map(([key, value]) => key + ': ' + formatComputedValue(key, value)).join('; '); },
      get [Symbol.toStringTag]() { return 'CSSStyleDeclaration'; }
    };
    return new Proxy(api, {
      get(object, property) {
        if (typeof property === 'symbol' || property in object) return object[property];
        return api.getPropertyValue(String(property));
      },
      has(object, property) { return property in object || camel(String(property)) in computed; }
    });
  };

  const createMediaQueryList = (query) => {
    const listeners = new Set();
    const evaluate = () => mediaMatches(query, {
      viewport: { width: live.width, height: live.height },
      reducedMotion: mediaEnv.reducedMotion,
      colorScheme: mediaEnv.colorScheme,
      pointerCoarse: mediaEnv.pointerCoarse,
      devicePixelRatio: live.pixelRatio
    });
    const list = {
      media: String(query),
      onchange: null,
      get matches() { return evaluate(); },
      addListener(handler) { if (handler) listeners.add(handler); },
      removeListener(handler) { listeners.delete(handler); },
      addEventListener(type, handler) { if (type === 'change' && handler) listeners.add(handler); },
      removeEventListener(type, handler) { if (type === 'change') listeners.delete(handler); },
      dispatchEvent(event) { for (const handler of listeners) handler(event); return true; }
    };
    return list;
  };

  class ShimImage {
    constructor(width = 0, height = 0) {
      this.naturalWidth = width;
      this.naturalHeight = height;
      this.width = width;
      this.height = height;
      this.complete = false;
      this.crossOrigin = null;
      this.alt = '';
      this.onload = null;
      this.onerror = null;
      this._src = '';
      this._loadedSrc = '';
      this._loadSeq = 0;
      this._listeners = new Map();
    }
    get src() { return this._src; }
    set src(value) {
      this._src = String(value ?? '');
      this.complete = false;
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this._loadedSrc = '';
      this._load();
    }
    get currentSrc() { return this._loadedSrc || ''; }
    addEventListener(type, handler) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(handler);
    }
    removeEventListener(type, handler) { this._listeners.get(type)?.delete(handler); }
    dispatchEvent(event) {
      for (const handler of this._listeners.get(event.type) || []) handler(event);
      return true;
    }
    _load() {
      const seq = ++this._loadSeq;
      const url = this._src;
      if (!url || typeof platform.loadImage !== 'function') return;
      const fail = () => {
        if (seq !== this._loadSeq || url !== this._src) return;
        this.complete = true;
        this.naturalWidth = 0;
        this.naturalHeight = 0;
        this.onerror?.({ type: 'error', target: this });
        this.dispatchEvent({ type: 'error', target: this });
      };
      try {
        Promise.resolve(platform.loadImage(url)).then((result) => {
          if (seq !== this._loadSeq || url !== this._src) return;
          if (!result) { fail(); return; }
          this.naturalWidth = result.width ?? result.naturalWidth ?? 0;
          this.naturalHeight = result.height ?? result.naturalHeight ?? 0;
          this.width = this.naturalWidth;
          this.height = this.naturalHeight;
          // The canvas wrapper unwraps `_source`, so a decoded `Image` can be
          // handed straight to drawImage/createPattern.
          this._source = result.image || null;
          this._loadedSrc = url;
          this.complete = true;
          this.onload?.({ type: 'load', target: this });
          this.dispatchEvent({ type: 'load', target: this });
        }).catch(fail);
      } catch { /* image loading is best effort */ }
    }
  }

  class ShimAudio {
    constructor(src = '') {
      this.src = String(src ?? '');
      this.volume = 1;
      this.muted = false;
      this.loop = false;
      this.currentTime = 0;
      this.duration = 0;
      this.paused = true;
      this.preload = 'auto';
      this._listeners = new Map();
      this._handle = null;
    }
    _ensureHandle() {
      if (this._handle || typeof platform.createAudio !== 'function') return this._handle;
      try { this._handle = platform.createAudio(this.src); } catch { this._handle = null; }
      return this._handle;
    }
    play() {
      this.paused = false;
      try { this._ensureHandle()?.play?.(); } catch { /* silent stub */ }
      return Promise.resolve();
    }
    pause() { this.paused = true; try { this._handle?.stop?.(); } catch { /* stub */ } }
    stop() { this.paused = true; this.currentTime = 0; try { this._handle?.stop?.(); } catch { /* stub */ } }
    load() { return undefined; }
    cloneNode() { return new ShimAudio(this.src); }
    canPlayType() { return ''; }
    setAttribute(name, value) { this[name] = value; }
    getAttribute(name) { return this[name] ?? null; }
    addEventListener(type, handler) {
      if (!this._listeners.has(type)) this._listeners.set(type, new Set());
      this._listeners.get(type).add(handler);
    }
    removeEventListener(type, handler) { this._listeners.get(type)?.delete(handler); }
    dispatchEvent(event) { for (const handler of this._listeners.get(event.type) || []) handler(event); return true; }
  }

  /**
   * A Storage over the platform capability.
   *
   * The platform may not implement storage at all (the browser host did not, so
   * every game's `localStorage` probe threw and the game decided its save was
   * unreadable). A missing capability falls back to an in-memory map, which is
   * also what a fresh browser profile looks like.
   */
  const storageFrom = (getter, setter, remover) => {
    const memory = new Map();
    const read = typeof getter === 'function' ? getter : (key) => memory.get(key);
    const write = typeof setter === 'function' ? setter : (key, value) => memory.set(key, value);
    const drop = typeof remover === 'function' ? remover : (key) => memory.delete(key);
    return {
      getItem: (key) => {
        const value = read(String(key));
        return value == null ? null : String(value);
      },
      setItem: (key, value) => write(String(key), String(value)),
      removeItem: (key) => drop(String(key)),
      clear() {
        for (const key of [...memory.keys()]) drop(key);
        memory.clear();
      },
      key: (index) => {
        const keys = [...memory.keys()];
        return keys[Number(index)] ?? null;
      },
      get length() { return memory.size; }
    };
  };

  // 坐标按宿主视口语义裁切（视口外无命中返回 null）；归 documentObject 暴露给 strictProxy 白名单。
  const elementFromPointImpl = (x, y) => {
    if (!elementFromPointHook) return null;
    const px = Number(x);
    const py = Number(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
    if (px < 0 || py < 0 || px >= live.width || py >= live.height) return null;
    return elementFromPointHook(root, px, py);
  };

  // compat #188：文档级查询作用域含 documentElement 自身 + 其全部后代（含 body）；
  // 元素级 querySelector/querySelectorAll 仍走 UINode 原语义（只查后代、不含自身）。
  // 默认开；__typoraDisableDocumentRootSelfQuery=true 恢复旧行为（全委托 root=body）。
  const documentQuerySelector = (selector) => {
    if (globalThis.__typoraDisableDocumentRootSelfQuery === true) return root.querySelector(selector);
    const docEl = documentObject.documentElement;
    if (docEl && docEl.matches(selector)) return docEl;
    return docEl ? docEl.querySelector(selector) : root.querySelector(selector);
  };
  const documentQuerySelectorAll = (selector) => {
    if (globalThis.__typoraDisableDocumentRootSelfQuery === true) return root.querySelectorAll(selector);
    const docEl = documentObject.documentElement;
    if (!docEl) return root.querySelectorAll(selector);
    const found = [];
    if (docEl.matches(selector)) found.push(docEl);
    const rest = docEl.querySelectorAll(selector);
    for (let i = 0; i < rest.length; i += 1) found.push(rest[i]);
    return found;
  };

  const documentObject = {
    body: root,
    documentElement: new UINode('html'),
    head: new UINode('head'),
    hidden: !!info.background,
    readyState: 'complete',
    visibilityState: info.background ? 'hidden' : 'visible',
    title: '',
    createElement(tag) {
      const name = String(tag || 'div').toLowerCase();
      if (name === 'canvas') return createCanvasNode(platform, {});
      if (name === 'image') return new ShimImage();
      return new UINode(name);
    },
    // three 用 createElementNS 建 canvas（xhtml 命名空间）：忽略命名空间走 createElement。
    // 本对象被 strictProxy 包裹，未声明的属性访问直接抛错（真机实测 createElementNS），
    // 必须在文档对象上自有实现，不能转发宿主。
    createElementNS(_namespace, tagName) {
      return this.createElement(tagName);
    },
    // 全屏在小游戏/嵌入环境无对应物：恒报未全屏，toggle 走到 requestFullscreen
    // 缺失分支自然跳过。缺此声明时严格代理读 document.fullscreenElement 直接抛错
    // （盒子头设置页 is() 实测整页崩）。exitFullscreen 给个 resolved Promise 兜底。
    fullscreenElement: null,
    fullscreenEnabled: false,
    exitFullscreen() { return Promise.resolve(); },
    // 宿主未映射 createRange（真机严格适配层抛错）：返回空矩形 Range，量宽探针
    // 据此走 canvas 回退（measure.js/glyphs.js 已有回退路径）。
    createRange() {
      return {
        startOffset: 0,
        endOffset: 0,
        setStart() {},
        setEnd() {},
        setStartAfter() {},
        setEndAfter() {},
        collapse() {},
        selectNode() {},
        selectNodeContents() {},
        getClientRects() { return []; },
        getBoundingClientRect() { return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }; }
      };
    },
    createTextNode(text) {
      const node = new UINode('#text');
      node.textContent = text;
      return node;
    },
    getElementById(id) { return documentQuerySelector('#' + String(id)); },
    getElementsByClassName(name) {
      return documentQuerySelectorAll('.' + String(name).trim().split(/\s+/).join('.'));
    },
    getElementsByTagName(tag) { return documentQuerySelectorAll(String(tag)); },
    contains(node) {
      if (node == null) return false;
      if (node === documentObject || node === documentValue) return true;
      if (node === documentObject.head) return true;
      return documentObject.documentElement.contains(node);
    },
    get elementFromPoint() {
      if (globalThis.__typoraDisableElementFromPointMap === true) {
        if (strict) throw new Error('[strict-dom] document.elementFromPoint is not mapped by the adapter');
        return undefined;
      }
      return elementFromPointImpl;
    },
    querySelector(selector) { return documentQuerySelector(selector); },
    querySelectorAll(selector) { return documentQuerySelectorAll(selector); },
    hasFocus() { return typeof platform.hasFocus === 'function' ? !!platform.hasFocus() : true; },
    get activeElement() { return activeElement; },
    set activeElement(node) { activeElement = node; },
    fonts: {
      status: 'loaded',
      ready: Promise.resolve([]),
      check: () => true,
      load: () => Promise.resolve([]),
      add() {},
      delete() {},
      clear() {},
      forEach() {},
      addEventListener() {},
      removeEventListener() {}
    },
    addEventListener: addListener(documentListeners),
    removeEventListener: removeListener(documentListeners),
    dispatchEvent: dispatch(documentListeners)
  };
  // documentElement/head 是独立创建的 UINode：补 ownerDocument 让 getClientRects
  // 等元素 API 能区分「挂在文档树上」与 createElement() 出来的孤节点。
  documentObject.documentElement._ownerDocument = documentObject;
  documentObject.head._ownerDocument = documentObject;

  // A cross-origin WindowProxy exposes only these members, and library code
  // probes them (top.opener, top.closed) to decide whether it runs in a frame.
  // Unknown members stay undefined instead of throwing, like a foreign window.
  const parentObject = {
    postMessage(message, targetOrigin) {
      return platform.postMessage?.(message, targetOrigin) || false;
    },
    closed: false,
    opener: null,
    length: 0
  };
  parentObject.self = parentObject;
  parentObject.parent = parentObject;
  parentObject.top = parentObject;
  parentObject.window = parentObject;
  parentObject.frames = parentObject;

  const sessionStore = new Map();

  const windowObject = {
    document: documentObject,
    get innerWidth() { return live.width; },
    set innerWidth(value) { live.width = Number(value) || live.width; },
    get innerHeight() { return live.height; },
    set innerHeight(value) { live.height = Number(value) || live.height; },
    get outerWidth() { return live.width; },
    get outerHeight() { return live.height; },
    get devicePixelRatio() { return live.pixelRatio; },
    screen: {
      width: info.screenWidth ?? live.width,
      height: info.screenHeight ?? live.height,
      availWidth: info.screenWidth ?? live.width,
      availHeight: info.screenHeight ?? live.height
    },
    scrollX: 0,
    scrollY: 0,
    pageXOffset: 0,
    pageYOffset: 0,
    CustomEvent,
    Event,
    KeyboardEvent,
    MouseEvent,
    PointerEvent,
    TouchEvent,
    FocusEvent,
    MessageEvent,
    HTMLElement: UINode,
    Element: UINode,
    Node: UINode,
    HTMLCanvasElement: UINode,
    Image: ShimImage,
    Audio: ShimAudio,
    AudioContext: ShimAudioContext,
    webkitAudioContext: ShimAudioContext,
    URLSearchParams: ShimURLSearchParams,
    getComputedStyle,
    matchMedia: createMediaQueryList,
    location: {
      search: queryToSearch(platform.getLaunchQuery?.() || {}),
      hash: '',
      pathname: '/',
      href: '',
      origin: '',
      reload() { /* no-op in mini game */ },
      replace() {},
      assign() {}
    },
    parent: parentObject,
    top: parentObject,
    navigator: {
      userAgent: 'typora-runtime',
      platform: info.platform || 'typora',
      language: 'zh-CN',
      languages: ['zh-CN'],
      maxTouchPoints: 5,
      onLine: true,
      vibrate() { /* no-op */ }
    },
    // Page storage is string-valued and starts empty, like a fresh browser
    // profile. Going through the platform's wx-style storage returned '' for a
    // missing key (JSON.parse('') throws) and shared state with the real page.
    localStorage: storageFrom(),
    sessionStorage: storageFrom(
      (key) => sessionStore.get(key),
      (key, value) => sessionStore.set(key, value),
      (key) => sessionStore.delete(key)
    ),
    addEventListener: addListener(windowListeners),
    removeEventListener: removeListener(windowListeners),
    dispatchEvent: (event) => {
      if (event && event.type === 'DOMContentLoaded') domContentLoadedFired = true;
      dispatchTo(documentListeners, event);
      if (!event.cancelBubble && !event.propagationStopped && !isImmediateStopped(event)) dispatchTo(windowListeners, event);
      return !event.defaultPrevented;
    },
    postMessage(message) {
      windowObject.dispatchEvent({ type: 'message', data: message, origin: '' });
      return true;
    },
    requestAnimationFrame: (callback) => platform.raf(callback),
    cancelAnimationFrame: (id) => platform.caf(id),
    requestIdleCallback: (callback) => globalThis.setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 16 }), 1),
    cancelIdleCallback: (id) => globalThis.clearTimeout(id),
    // Host timer functions reject a foreign `this` ("Illegal invocation"),
    // so they must be called through wrappers instead of being handed out bare.
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (...args) => globalThis.clearTimeout(...args),
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (...args) => globalThis.clearInterval(...args),
    queueMicrotask: (callback) => (globalThis.queueMicrotask ?? ((cb) => Promise.resolve().then(cb)))(callback),
    performance: globalThis.performance || { now: () => platform.now() },
    console: globalThis.console,
    alert() {},
    confirm() { return true; },
    prompt() { return null; },
    close() {},
    open() { return null; },
    focus() {},
    blur() {},
    scrollTo() {},
    scrollBy() {}
  };
  windowObject.window = windowObject;
  windowObject.self = windowObject;
  windowObject.globalThis = windowObject;

  // documentElement wraps body so `html body .x` selectors resolve.
  if (!root.parentElement) {
    documentObject.documentElement.appendChild(root);
  }
  root._ownerDocument = documentObject;

  setActiveElementHook((node) => { activeElement = node || root; });

  const normalizeKeyEvent = (raw = {}, fallbackType = 'keydown') => {
    // Read fields directly (no object spread): a native KeyboardEvent keeps
    // key/code/keyCode/which/location/modifiers on prototype getters, and
    // {...raw} would drop all of them (PAT-01).
    const source = raw && typeof raw === 'object' ? raw : {};
    const keyCodeRaw = source.keyCode ?? source.which ?? (typeof source.code === 'number' ? source.code : 0);
    const whichRaw = source.which ?? source.keyCode ?? (typeof source.code === 'number' ? source.code : 0);
    const keyCode = Number(keyCodeRaw);
    const which = Number(whichRaw);
    const event = {
      type: source.type || fallbackType,
      key: source.key ?? source.keyName ?? '',
      code: typeof source.code === 'string' ? source.code : '',
      location: Number(source.location) || 0,
      keyCode: Number.isFinite(keyCode) ? keyCode : 0,
      which: Number.isFinite(which) ? which : 0,
      charCode: Number(source.charCode) || 0,
      altKey: !!source.altKey,
      ctrlKey: !!source.ctrlKey,
      metaKey: !!source.metaKey,
      shiftKey: !!source.shiftKey,
      repeat: !!source.repeat,
      isComposing: !!source.isComposing,
      defaultPrevented: false,
      propagationStopped: false,
      immediatePropagationStopped: false,
      cancelBubble: false,
      target: activeElement || documentObject,
      currentTarget: documentObject,
      timeStamp: source.timeStamp ?? Date.now(),
      get isTrusted() { return true; },
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; this.cancelBubble = true; },
      stopImmediatePropagation() { this.immediatePropagationStopped = true; this.stopPropagation(); },
      getModifierState(name) {
        const key = { Alt: 'altKey', Control: 'ctrlKey', Meta: 'metaKey', Shift: 'shiftKey' }[String(name || '')];
        return key ? !!this[key] : false;
      }
    };
    return event;
  };

  platform.onKeyDown?.((raw) => {
    noteKeyboardInput();
    const event = normalizeKeyEvent(raw, 'keydown');
    dispatchTo(documentListeners, event);
    if (!event.propagationStopped) dispatchTo(windowListeners, event);
    // Native keydown default action on focused range input (deduped with dispatchEvent path).
    if (!event.defaultPrevented && activeElement && typeof activeElement._applyNativeKeyDefault === 'function') {
      activeElement._applyNativeKeyDefault(event);
    }
  });

  // 裸监听注入 shim window 后 keyup 也必须走同一平台通道：游戏（盒子头
  // game-demo bindInput）靠 keyup 清掉按键集合，缺它会在松开后一直保持移动。
  platform.onKeyUp?.((raw) => {
    const event = normalizeKeyEvent(raw, 'keyup');
    dispatchTo(documentListeners, event);
    if (!event.propagationStopped) dispatchTo(windowListeners, event);
  });

  // 裸 addEventListener 迁到 shim window 后，盒子头 Game.bindInput 的 mousemove/mousedown/
  // mouseup（桌面瞄准/开火）必须在 shim 侧收到宿主鼠标通道；字段逐项读到普通对象，
  // 与键盘通道同一派发口径（document 先、window 后，尊重 stopPropagation）。
  const normalizeMouseEvent = (raw = {}, fallbackType = 'mousemove') => {
    const source = raw && typeof raw === 'object' ? raw : {};
    const numeric = (value, fallback = 0) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    };
    const clientX = numeric(source.clientX);
    const clientY = numeric(source.clientY);
    return {
      type: source.type || fallbackType,
      clientX,
      clientY,
      screenX: numeric(source.screenX, clientX),
      screenY: numeric(source.screenY, clientY),
      movementX: numeric(source.movementX),
      movementY: numeric(source.movementY),
      offsetX: numeric(source.offsetX, clientX),
      offsetY: numeric(source.offsetY, clientY),
      button: numeric(source.button),
      buttons: numeric(source.buttons),
      detail: numeric(source.detail),
      ctrlKey: !!source.ctrlKey,
      shiftKey: !!source.shiftKey,
      altKey: !!source.altKey,
      metaKey: !!source.metaKey,
      defaultPrevented: false,
      propagationStopped: false,
      immediatePropagationStopped: false,
      cancelBubble: false,
      target: activeElement || documentObject,
      currentTarget: documentObject,
      timeStamp: source.timeStamp ?? Date.now(),
      get isTrusted() { return true; },
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; this.cancelBubble = true; },
      stopImmediatePropagation() { this.immediatePropagationStopped = true; this.stopPropagation(); },
      getModifierState(name) {
        const key = { Alt: 'altKey', Control: 'ctrlKey', Meta: 'metaKey', Shift: 'shiftKey' }[String(name || '')];
        return key ? !!this[key] : false;
      }
    };
  };
  const dispatchMouseChannel = (type, raw) => {
    const event = normalizeMouseEvent(raw, type);
    dispatchTo(documentListeners, event);
    if (!event.propagationStopped) dispatchTo(windowListeners, event);
  };
  platform.onMouseMove?.((raw) => dispatchMouseChannel('mousemove', raw));
  platform.onMouseDown?.((raw) => dispatchMouseChannel('mousedown', raw));
  platform.onMouseUp?.((raw) => dispatchMouseChannel('mouseup', raw));

  const documentValue = strict ? strictProxy(documentObject, 'document') : documentObject;
  const windowValue = strict ? strictProxy(windowObject, 'window', BROWSER_WINDOW_APIS) : windowObject;
  // window.document / document.defaultView must be the same object the game sees.
  windowObject.document = documentValue;
  documentObject.defaultView = windowValue;

  // compat #189：编译后的游戏脚本在 shim 安装后才执行（等价原生解析期脚本），
  // startTypora 在脚本执行完成后调用本函数，把 DOMContentLoaded 补发给 document→window 监听者。
  // readyState 保持既有 'complete' 语义不动（依赖即时初始化分支的既有页面路径不变）；仅补发一次事件。
  // 独立回退开关 __typoraDisableLateDomContentLoaded=true 恢复旧行为（不派发、无副作用）。
  const fireDomContentLoaded = () => {
    if (globalThis.__typoraDisableLateDomContentLoaded === true) return false;
    if (domContentLoadedFired) return false;
    domContentLoadedFired = true;
    const event = new Event('DOMContentLoaded', { bubbles: true, cancelable: false });
    event.target = documentValue;
    event.currentTarget = documentValue;
    const invoke = (store) => {
      for (const handler of [...(store.get('DOMContentLoaded') || [])]) {
        if (shouldBreakImmediate(event)) break;
        try {
          if (typeof handler === 'function') handler(event);
          else if (handler && typeof handler.handleEvent === 'function') handler.handleEvent(event);
        } catch (error) {
          try { console.error('[typora] DOMContentLoaded listener error', error); } catch { /* ignore */ }
        }
        if (shouldBreakImmediate(event)) break;
      }
    };
    invoke(documentListeners);
    if (!event.cancelBubble && !event.propagationStopped && !isImmediateStopped(event)) {
      event.currentTarget = windowValue;
      invoke(windowListeners);
    }
    return true;
  };

  // PAT-02 / #158: an element event that bubbles out of the UINode chain must
  // continue to the document and window listener stores, mirroring the browser
  // bubble path (element → … → document → window). Only nodes still connected
  // to the document enter the tail; a detached subtree stops at its own root.
  const setBubbleField = (event, name, value) => {
    try { event[name] = value; return; } catch { /* native Event read-only fields */ }
    try { Object.defineProperty(event, name, { value, configurable: true, writable: true, enumerable: true }); } catch { /* frozen event */ }
  };
  const dispatchBubblePhase = (store, event, currentTarget) => {
    const listeners = store.get(event.type);
    if (!listeners || listeners.size === 0) return;
    setBubbleField(event, 'currentTarget', currentTarget);
    for (const handler of [...listeners]) {
      if (shouldBreakImmediate(event)) break;
      if (typeof handler === 'function') handler.call(currentTarget, event);
      else if (handler && typeof handler.handleEvent === 'function') handler.handleEvent(event);
      if (shouldBreakImmediate(event)) break;
    }
  };
  setEventBubbleTail((event, top) => {
    if (top !== documentObject.documentElement && top !== documentObject.head) return;
    if (event.cancelBubble || event.propagationStopped) return;
    dispatchBubblePhase(documentListeners, event, documentValue);
    if (event.cancelBubble || event.propagationStopped) return;
    dispatchBubblePhase(windowListeners, event, windowValue);
  });

  // Games branch on window.parent !== window to detect an embedded host (the
  // hub iframe). Reporting the real state keeps behaviour identical to the
  // original page instead of always claiming "embedded".
  const embedded = typeof platform.isEmbedded === 'function' ? !!platform.isEmbedded() : false;
  if (!embedded) {
    windowObject.parent = windowValue;
    windowObject.top = windowValue;
  }

  // Games use bare globals (location, localStorage, requestAnimationFrame, ...).
  const aliases = {
      location: windowObject.location,
      navigator: windowObject.navigator,
      localStorage: windowObject.localStorage,
      sessionStorage: windowObject.sessionStorage,
      requestAnimationFrame: windowObject.requestAnimationFrame,
      cancelAnimationFrame: windowObject.cancelAnimationFrame,
      requestIdleCallback: windowObject.requestIdleCallback,
      cancelIdleCallback: windowObject.cancelIdleCallback,
      matchMedia: windowObject.matchMedia,
      getComputedStyle,
      Image: ShimImage,
      Audio: ShimAudio,
      AudioContext: ShimAudioContext,
      webkitAudioContext: ShimAudioContext,
      CustomEvent,
      Event,
      KeyboardEvent,
      MouseEvent,
      PointerEvent,
      TouchEvent,
      FocusEvent,
      MessageEvent,
      HTMLElement: UINode,
      Element: UINode,
      Node: UINode,
      // three 按 instanceof HTMLCanvasElement/HTMLImageElement 分流 canvas 与
      // DataTexture；wx JSVM 没有该全局时，compat canvas 节点会落到 DataTexture
      // 分支读 .data.slice（节点 .data 是状态对象必炸）。映射到 UINode 后
      // compat canvas 节点 instanceof 成立、走 canvas 分支。浏览器原生存在时不覆盖。
      HTMLCanvasElement: UINode,
      ResizeObserver: ShimResizeObserver,
      IntersectionObserver: ShimIntersectionObserver,
      devicePixelRatio: live.pixelRatio
  };
  aliases.URLSearchParams = ShimURLSearchParams;

  if (options.installGlobals !== false) {
    defineGlobal('document', documentValue, true);
    defineGlobal('window', windowValue, true);
    for (const [key, value] of Object.entries(aliases)) {
      defineGlobal(key, value, options.overwriteGlobals === true);
    }
    for (const [key, read] of Object.entries({ innerWidth: () => live.width, innerHeight: () => live.height })) {
      if (globalThis[key] == null) {
        Object.defineProperty(globalThis, key, { configurable: true, get: read });
      }
    }
  }

  const $ = (selector, scope = documentValue) => scope.querySelector(selector);
  const $$ = (selector, scope = documentValue) => scope.querySelectorAll(selector);

  platform.onShow?.(() => {
    documentObject.hidden = false;
    documentObject.visibilityState = 'visible';
    documentObject.dispatchEvent({ type: 'visibilitychange', bubbles: false });
    windowObject.dispatchEvent({ type: 'focus', bubbles: false });
  });
  platform.onHide?.(() => {
    documentObject.hidden = true;
    documentObject.visibilityState = 'hidden';
    documentObject.dispatchEvent({ type: 'visibilitychange', bubbles: false });
    windowObject.dispatchEvent({ type: 'blur', bubbles: false });
  });

  /** Update the live viewport (called by the runtime on platform resize). */
  const setViewport = (viewport = {}) => {
    const prevWidth = live.width;
    const prevHeight = live.height;
    const prevPixelRatio = live.pixelRatio;
    if (viewport.width != null) live.width = viewport.width;
    if (viewport.height != null) live.height = viewport.height;
    if (viewport.pixelRatio != null) live.pixelRatio = viewport.pixelRatio;
    if (viewport.reducedMotion != null) mediaEnv.reducedMotion = viewport.reducedMotion === true;
    if (viewport.colorScheme != null) mediaEnv.colorScheme = String(viewport.colorScheme);
    const mediaChanged = setMediaEnvironment({ width: live.width, height: live.height }, mediaEnv);
    const viewportChanged = mediaChanged || live.width !== prevWidth || live.height !== prevHeight || live.pixelRatio !== prevPixelRatio;
    if (viewportChanged) recordViewportInvalidation(live.width, live.height, live.pixelRatio);
    if (mediaChanged && root) {
      // @media 命中集合变了：清整树计算样式缓存（含 html 祖先）并标布局源，下一帧按新环境重算/重排。
      try {
        let top = root;
        while (top && top.parentElement && typeof top.parentElement.invalidateComputed === 'function') top = top.parentElement;
        top._computed = null;
        top._computedTouched = true;
        if (typeof top.invalidateComputed === 'function') top.invalidateComputed();
        if (typeof root.markDirty === 'function') root.markDirty('layout');
      } catch { /* 自定义根可能缺失效接口 */ }
    }
    windowObject.dispatchEvent({ type: 'resize', width: live.width, height: live.height });
  };

  return { document: documentValue, window: windowValue, $, $$, CustomEvent, getComputedStyle, setViewport, globals: aliases, fireDomContentLoaded };
}

function queryToSearch(query) {
  const pairs = Object.entries(query || {}).map(([key, value]) => encodePart(key) + '=' + encodePart(value));
  return pairs.length ? '?' + pairs.join('&') : '';
}

export default installDomShim;
