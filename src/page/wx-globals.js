/**
 * 微信小游戏的浏览器形状 shim。
 *
 * 运行时的入口（`src/page/boot.js`）是按浏览器写的：用 `document.createElement('canvas')`
 * 建画布、`window.innerWidth` 取视口、`fetch` 取资源、`WebAssembly` 编译内核。
 * 小游戏里这些都不存在，所以启动时先把它们「装」进全局，引擎代码一行不用改。
 *
 * 约定：
 *   - `document.createElement('canvas')` 返回**包装对象**：wx 画布没有 `style`，
 *     而启动代码会设置尺寸样式。纹理上传时用 `__raw` 解包（renderer 已处理）。
 *   - `fetch` 先尝试包内文件（`wx.getFileSystemManager`），失败再走 `wx.request`，
 *     这样 compiled.json / wasm / 游戏 bundle 都能从代码包里直接读。
 */
import { inflateGzip } from "./inflate.js";
import { bytesToBase64, utf8ToBase64 } from "./base64.js";

// 真机 JSVM 没有 TextEncoder/TextDecoder 全局（实测启动即 ReferenceError，
// 模拟器/浏览器都有所以测不出来）。纯 JS UTF-8 编解码 shim 放模块顶层并导出：
// 各模块模块求值期只建立懒包装器，首次使用时才从 globalThis 取构造器；
// 缺失时回退这里，不依赖 installWxGlobals 先执行；浏览器已有原生时仍优先原生。
const encodeCodePoint = (cp) => {
  if (cp < 0x80) return [cp];
  if (cp < 0x800) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
  if (cp < 0x10000) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
};
export class TextEncoderShim {
  encode(input = "") {
    const str = String(input);
    const bytes = [];
    for (let i = 0; i < str.length; i++) {
      let cp = str.codePointAt(i);
      if (cp > 0xffff) i += 1;
      if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
      for (const byte of encodeCodePoint(cp)) bytes.push(byte);
    }
    return new Uint8Array(bytes);
  }
  encodeInto(source, destination) {
    const str = String(source);
    let read = 0;
    let written = 0;
    while (read < str.length) {
      let cp = str.codePointAt(read);
      const units = cp > 0xffff ? 2 : 1;
      if (cp >= 0xd800 && cp <= 0xdfff) cp = 0xfffd;
      const bytes = encodeCodePoint(cp);
      if (written + bytes.length > destination.length) break;
      destination.set(bytes, written);
      written += bytes.length;
      read += units;
    }
    return { read, written };
  }
}
export class TextDecoderShim {
  constructor(label = "utf-8", options = {}) {
    this.encoding = String(label || "utf-8").toLowerCase();
    this.fatal = !!(options && options.fatal);
    this.ignoreBOM = !!(options && options.ignoreBOM);
  }
  decode(input) {
    if (!input) return "";
    const bytes = input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : new Uint8Array(input);
    let out = "";
    let i = 0;
    if (!this.ignoreBOM && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
    while (i < bytes.length) {
      const b0 = bytes[i];
      if (b0 < 0x80) { out += String.fromCharCode(b0); i += 1; continue; }
      let cp = 0;
      let extra = 0;
      let min = 0;
      if (b0 >= 0xc2 && b0 <= 0xdf) { cp = b0 & 0x1f; extra = 1; min = 0x80; }
      else if (b0 >= 0xe0 && b0 <= 0xef) { cp = b0 & 0x0f; extra = 2; min = 0x800; }
      else if (b0 >= 0xf0 && b0 <= 0xf4) { cp = b0 & 0x07; extra = 3; min = 0x10000; }
      else { out += "�"; i += 1; continue; }
      let valid = i + extra < bytes.length;
      if (valid) {
        for (let j = 1; j <= extra; j += 1) {
          const bx = bytes[i + j];
          if ((bx & 0xc0) !== 0x80) { valid = false; break; }
          cp = (cp << 6) | (bx & 0x3f);
        }
      }
      if (!valid || cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        out += "�";
        i += 1;
        continue;
      }
      out += String.fromCodePoint(cp);
      i += extra + 1;
    }
    return out;
  }
}
const resolveTextEncoderCtor = () => (typeof globalThis.TextEncoder === "function" ? globalThis.TextEncoder : TextEncoderShim);
const resolveTextDecoderCtor = () => (typeof globalThis.TextDecoder === "function" ? globalThis.TextDecoder : TextDecoderShim);
export function createLazyTextEncoder() {
  let impl = null;
  const get = () => impl || (impl = new (resolveTextEncoderCtor())());
  return {
    encode(input) { return get().encode(input); },
    encodeInto(source, destination) { return get().encodeInto(source, destination); }
  };
}
export function createLazyTextDecoder(label = "utf-8", options = undefined) {
  let impl = null;
  const get = () => impl || (impl = new (resolveTextDecoderCtor())(label, options));
  return {
    decode(input, decodeOptions) {
      return decodeOptions === undefined ? get().decode(input) : get().decode(input, decodeOptions);
    }
  };
}
const sharedTextEncoder = createLazyTextEncoder();
const sharedTextDecoder = createLazyTextDecoder("utf-8");
export function encodeUtf8(text) { return sharedTextEncoder.encode(String(text)); }
export function decodeUtf8(input) { return sharedTextDecoder.decode(input); }
// wasm-kernel 不能新增静态 import（Gate B 测试以 data URL 动态加载它并只重写 font-signature 导入）。
// 仅原生构造器缺失时（wx JSVM / 无全局测试）登记 pure-JS shim 供其顶层懒包装器回退；
// 浏览器原生存在时不写 globalThis，避免模块求值期新增全局属性导致全局 IC 退化。
if (typeof globalThis.TextEncoder !== "function" || typeof globalThis.TextDecoder !== "function") {
  try {
    Object.defineProperty(globalThis, "__typoraWxTextCodec", {
      value: { TextEncoderShim, TextDecoderShim, createLazyTextEncoder, createLazyTextDecoder, encodeUtf8, decodeUtf8 },
      configurable: true,
      writable: true
    });
  } catch { /* 只读全局时本模块内仍可用 */ }
}

// 原生定时器在首次安装时捕获一次：同进程多代 boot 时每代包装都直接套原生函数，
// 不形成 A→B→C 的叠链（否则旧代 stopped 会连带杀死新代的定时器）。
let capturedNativeTimers = null;
function captureNativeTimers() {
  if (capturedNativeTimers) return capturedNativeTimers;
  const g = globalThis;
  capturedNativeTimers = {
    setTimeout: typeof g.setTimeout === 'function' ? g.setTimeout.bind(g) : (fn, ms, ...args) => setTimeout(fn, ms, ...args),
    clearTimeout: typeof g.clearTimeout === 'function' ? g.clearTimeout.bind(g) : (id) => clearTimeout(id),
    setInterval: typeof g.setInterval === 'function' ? g.setInterval.bind(g) : (fn, ms, ...args) => setInterval(fn, ms, ...args),
    clearInterval: typeof g.clearInterval === 'function' ? g.clearInterval.bind(g) : (id) => clearInterval(id),
    requestAnimationFrame: typeof g.requestAnimationFrame === 'function' ? g.requestAnimationFrame.bind(g) : null,
    cancelAnimationFrame: typeof g.cancelAnimationFrame === 'function' ? g.cancelAnimationFrame.bind(g) : null
  };
  return capturedNativeTimers;
}

function readPackagedImageBytes(fs, file) {
  try {
    const raw = fs.readFileSync(file);
    if (!raw || typeof raw === 'string') return null;
    if (raw instanceof Uint8Array) return raw;
    if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
    if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    return new Uint8Array(raw);
  } catch {
    return null;
  }
}

function imageMimeOf(path) {
  const lower = String(path || '').toLowerCase();
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

/**
 * Resolve an image URL inside a WeChat code package.
 *
 * wx.createImage() accepts base64 Data URIs, but its native loader cannot find
 * relative subpackage paths (it returns RET_NOT_EXISTS) and URL-encoded SVG data
 * URIs are treated as paths too. Read the packaged bytes through the FS (same
 * packageRoot/.gz candidates as fetch) and hand the loader a base64 Data URI.
 * Non-local/data URLs pass through; URL-encoded SVG data URIs are normalized to
 * base64. Export so runtime call sites and tests can use the same rule.
 */
export function resolveLocalImageSrc(wx, source, packageRoot = "") {
  const original = String(source == null ? '' : source);
  if (!original) return original;
  if (/^data:image\/svg\+xml/i.test(original) && !/;base64,/i.test(original)) {
    const comma = original.indexOf(',');
    if (comma >= 0) {
      let markup = original.slice(comma + 1);
      try { markup = decodeURIComponent(markup); } catch { /* keep raw */ }
      return 'data:image/svg+xml;base64,' + utf8ToBase64(markup);
    }
  }
  if (/^(https?:|data:|wxfile:)/i.test(original)) return original;
  const fs = wx && typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
  if (!fs) return original;
  const clean = original.split(/[?#]/)[0];
  const bare = clean.replace(/^\.\//, '').replace(/^\/+/, '');
  const prefix = String(packageRoot || '').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  const alreadyPrefixed = !!prefix && (bare === prefix || bare.startsWith(prefix + '/'));
  const candidates = [];
  if (prefix && !alreadyPrefixed) candidates.push(prefix + '/' + bare);
  candidates.push(bare);
  if (prefix && !alreadyPrefixed) candidates.push('./' + prefix + '/' + bare);
  candidates.push('./' + bare);
  for (const file of candidates) {
    const bytes = readPackagedImageBytes(fs, file);
    if (!bytes) continue;
    if (bytes.byteLength > 0 && bytes.byteLength < 524288) {
      return 'data:' + imageMimeOf(clean) + ';base64,' + bytesToBase64(bytes);
    }
    return file;
  }
  // 资产压缩工作流：图片走原生直读通常不 gz，但 .svg 等资产可能压缩入包。
  for (const file of candidates) {
    const packed = readPackagedImageBytes(fs, file + '.gz');
    if (!packed) continue;
    try {
      const inflated = inflateGzip(packed);
      if (inflated.byteLength > 0 && inflated.byteLength < 524288) {
        return 'data:' + imageMimeOf(clean) + ';base64,' + bytesToBase64(inflated);
      }
    } catch { /* 换下一个候选 */ }
  }
  return prefix && !alreadyPrefixed ? prefix + '/' + bare : bare;
}

export function installWxGlobals(wx, options = {}) {
  if (!wx) throw new Error('[wx-globals] requires wx');
  const systemInfo = typeof wx.getSystemInfoSync === 'function'
    ? wx.getSystemInfoSync()
    : { windowWidth: 375, windowHeight: 667, pixelRatio: 2 };

  // 同进程切换的代次守卫：本代 boot 拆除（token.stopped）后，本代注册的定时器/rAF
  // 回调一律不再执行（interval 首次发现已停就自清除，不留下空转句柄）。
  // 游戏裸 || window.setTimeout 在作用域外只能经全局包装拦截，这是唯一咽喉点；
  // NW 模拟器 realm 若拒绝全局赋值，守卫退化为 boot 侧 stopped 检查兜底（rAF 主循环必达）。
  const bootToken = options.bootToken || null;
  const isStopped = () => !!(bootToken && bootToken.stopped);
  const rawTimers = captureNativeTimers();
  const wrappedSetTimeout = (fn, ms, ...args) => {
    if (isStopped()) return 0;
    return rawTimers.setTimeout(() => { if (!isStopped()) fn(...args); }, ms);
  };
  const wrappedSetInterval = (fn, ms, ...args) => {
    if (isStopped()) return 0;
    let id = 0;
    id = rawTimers.setInterval(() => {
      if (isStopped()) { rawTimers.clearInterval(id); return; }
      fn(...args);
    }, ms);
    return id;
  };
  const requestAnimationFrameImpl = (cb) => {
    if (isStopped()) return 0;
    const fire = (ts) => { if (!isStopped()) cb(ts); };
    return rawTimers.requestAnimationFrame
      ? rawTimers.requestAnimationFrame(fire)
      : rawTimers.setTimeout(() => fire(Date.now()), 16);
  };
  const cancelAnimationFrameImpl = rawTimers.cancelAnimationFrame
    ? (id) => rawTimers.cancelAnimationFrame(id)
    : (id) => rawTimers.clearTimeout(id);

  const wrapCanvas = (raw) => ({
    __raw: raw,
    get width() { return raw.width; },
    set width(value) { raw.width = value; },
    get height() { return raw.height; },
    set height(value) { raw.height = value; },
    style: { width: '', height: '', display: '' },
    getContext: (type, attrs) => raw.getContext(type, attrs),
    toDataURL: (...args) => (typeof raw.toDataURL === 'function' ? raw.toDataURL(...args) : '')
  });

  const storage = {
    getItem(key) {
      try {
        const value = wx.getStorageSync(String(key));
        return value === undefined || value === null || value === '' ? null : JSON.stringify(value);
      } catch { return null; }
    },
    setItem(key, value) {
      try { wx.setStorageSync(String(key), value); } catch { /* 存储不可用 */ }
    },
    removeItem(key) {
      try { wx.removeStorageSync(String(key)); } catch { /* 存储不可用 */ }
    }
  };

  // three 的 FileLoader 会 `new Request(url, { headers: new Headers(...) })` 再 fetch(req)，
  // 小游戏 JSVM 没有 Request/Headers 全局（实测 ReferenceError），补最小 shim；
  // fetchImpl 本就接受 Request 对象（取 .url/.method/.headers/.body）。
  class HeadersShim {
    constructor(init) {
      this._map = new Map();
      if (!init) return;
      if (typeof init.forEach === 'function' && typeof init.get === 'function') {
        init.forEach((value, key) => this.set(key, value));
      } else if (Array.isArray(init)) {
        for (const pair of init) if (pair && pair.length >= 2) this.set(pair[0], pair[1]);
      } else if (typeof init === 'object') {
        for (const [key, value] of Object.entries(init)) this.set(key, value);
      }
    }
    get(key) { const value = this._map.get(String(key).toLowerCase()); return value == null ? null : value; }
    set(key, value) { this._map.set(String(key).toLowerCase(), String(value)); }
    has(key) { return this._map.has(String(key).toLowerCase()); }
    delete(key) { return this._map.delete(String(key).toLowerCase()); }
    forEach(callback) { for (const [key, value] of this._map) callback(value, key, this); }
    entries() { return this._map.entries(); }
    keys() { return this._map.keys(); }
    values() { return this._map.values(); }
    [Symbol.iterator]() { return this._map.entries(); }
  }
  // 盒子头 Game 类字段 `inputAbort = new AbortController()`：开局 bindInput 前构造，
  // 模拟器与真机 JSVM 都没有该全局（浏览器有所以测不出来），缺了整局都进不去。
  // 补最小 shim：signal 的 aborted/reason/onabort/addEventListener/throwIfAborted。
  class AbortSignalShim {
    constructor() {
      this.aborted = false;
      this.reason = undefined;
      this.onabort = null;
      this._listeners = new Set();
    }
    addEventListener(type, handler) {
      if (type === 'abort' && typeof handler === 'function') this._listeners.add(handler);
    }
    removeEventListener(type, handler) {
      if (type === 'abort') this._listeners.delete(handler);
    }
    dispatchEvent(event) {
      if (event && event.type === 'abort') {
        for (const handler of [...this._listeners]) handler(event);
        if (typeof this.onabort === 'function') this.onabort(event);
      }
      return true;
    }
    throwIfAborted() {
      if (!this.aborted) return;
      throw this.reason !== undefined
        ? this.reason
        : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    }
    static abort(reason) {
      const controller = new AbortControllerShim();
      controller.abort(reason);
      return controller.signal;
    }
    static timeout(ms) {
      const controller = new AbortControllerShim();
      setTimeout(() => controller.abort(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })), Math.max(0, Number(ms) || 0));
      return controller.signal;
    }
  }
  class AbortControllerShim {
    constructor() {
      this.signal = new AbortSignalShim();
    }
    abort(reason) {
      const signal = this.signal;
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason = reason !== undefined
        ? reason
        : Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
      signal.dispatchEvent({ type: 'abort', target: signal });
    }
  }
  // 真机 JSVM 没有 Path2D 全局（实测 random-dice 画爱心图标时 ReferenceError 整局崩溃；
  // 模拟器/浏览器都有所以测不出来）。补记录-回放式 shim：构造与路径命令只记录，
  // SVG 路径串在构造时解析成绝对命令；fill/stroke 时由 compat 的 2D 包装回放
  // （见 compat/src/dom/canvas.js 的 PATH_ARG_METHODS）。原生存在时不覆盖。
  function replaySvgArc(ctx, x1, y1, rx, ry, rotDeg, large, sweep, x2, y2) {
    if (x1 === x2 && y1 === y2) return;
    if (!rx || !ry) { ctx.lineTo(x2, y2); return; }
    const rot = (rotDeg * Math.PI) / 180;
    const cosR = Math.cos(rot);
    const sinR = Math.sin(rot);
    let rX = Math.abs(rx);
    let rY = Math.abs(ry);
    const dx = (x1 - x2) / 2;
    const dy = (y1 - y2) / 2;
    let x1p = cosR * dx + sinR * dy;
    let y1p = -sinR * dx + cosR * dy;
    const lambda = (x1p * x1p) / (rX * rX) + (y1p * y1p) / (rY * rY);
    if (lambda > 1) {
      const s = Math.sqrt(lambda);
      rX *= s;
      rY *= s;
    }
    const num = Math.max(0, rX * rX * rY * rY - rX * rX * y1p * y1p - rY * rY * x1p * x1p);
    const den = rX * rX * y1p * y1p + rY * rY * x1p * x1p;
    const co = den ? Math.sqrt(num / den) : 0;
    const factor = large !== sweep ? 1 : -1;
    const cxp = factor * co * ((rX * y1p) / rY);
    const cyp = factor * co * ((-rY * x1p) / rX);
    const cx = cosR * cxp - sinR * cyp + (x1 + x2) / 2;
    const cy = sinR * cxp + cosR * cyp + (y1 + y2) / 2;
    const angle = (ux, uy, vx, vy) => {
      const dot = (ux * vx + uy * vy) / (Math.hypot(ux, uy) * Math.hypot(vx, vy) || 1);
      const clamped = Math.max(-1, Math.min(1, dot));
      let a = Math.acos(clamped);
      if (ux * vy - uy * vx < 0) a = -a;
      return a;
    };
    const ux = (x1p - cxp) / rX;
    const uy = (y1p - cyp) / rY;
    const vx = (-x1p - cxp) / rX;
    const vy = (-y1p - cyp) / rY;
    const theta1 = angle(1, 0, ux, uy);
    let dTheta = angle(ux, uy, vx, vy) % (Math.PI * 2);
    if (!sweep && dTheta > 0) dTheta -= Math.PI * 2;
    if (sweep && dTheta < 0) dTheta += Math.PI * 2;
    const steps = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
    for (let i = 0; i < steps; i++) {
      const a1 = theta1 + (dTheta * i) / steps;
      const a2 = theta1 + (dTheta * (i + 1)) / steps;
      ctx.ellipse(cx, cy, rX, rY, rot, a1, a2, !sweep);
    }
  }

  class Path2DShim {
    constructor(input) {
      this.__isPath2DShim = true;
      this._cmds = [];
      this._x = 0;
      this._y = 0;
      this._sx = 0;
      this._sy = 0;
      if (typeof input === 'string') this._parse(input);
      else if (input && input._cmds) {
        this._cmds = input._cmds.slice();
        this._x = input._x;
        this._y = input._y;
        this._sx = input._sx;
        this._sy = input._sy;
      }
    }
    _setCur(x, y) { this._x = x; this._y = y; }
    moveTo(x, y) { this._cmds.push(['M', x, y]); this._sx = x; this._sy = y; this._setCur(x, y); }
    lineTo(x, y) { this._cmds.push(['L', x, y]); this._setCur(x, y); }
    bezierCurveTo(c1x, c1y, c2x, c2y, x, y) { this._cmds.push(['C', c1x, c1y, c2x, c2y, x, y]); this._setCur(x, y); }
    quadraticCurveTo(cx, cy, x, y) { this._cmds.push(['Q', cx, cy, x, y]); this._setCur(x, y); }
    arc(x, y, r, start, end, ccw) { this._cmds.push(['CA', x, y, r, start, end, !!ccw]); }
    arcTo(x1, y1, x2, y2, r) { this._cmds.push(['AT', x1, y1, x2, y2, r]); this._setCur(x2, y2); }
    rect(x, y, w, h) { this._cmds.push(['R', x, y, w, h]); this._sx = x; this._sy = y; this._setCur(x, y); }
    ellipse(x, y, rx, ry, rot, start, end, ccw) { this._cmds.push(['E', x, y, rx, ry, rot, start, end, !!ccw]); }
    closePath() { this._cmds.push(['Z']); this._setCur(this._sx, this._sy); }
    addPath(other, transform) {
      if (other && other._cmds) this._cmds.push(['ADD', other._cmds, transform || null]);
    }
    _parse(d) {
      let pos = 0;
      const len = d.length;
      const skipSep = () => { while (pos < len && /[\s,]/.test(d[pos])) pos++; };
      const readNum = () => {
        skipSep();
        const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(d.slice(pos));
        if (!m) return 0;
        pos += m[0].length;
        return parseFloat(m[0]);
      };
      const readFlag = () => {
        skipSep();
        const ch = d[pos];
        if (ch === '0' || ch === '1') { pos++; return ch === '1' ? 1 : 0; }
        return 0;
      };
      let cmd = null;
      let x = 0;
      let y = 0;
      let sx = 0;
      let sy = 0;
      let pcx = null;
      let pcy = null;
      let qcx = null;
      let qcy = null;
      let prev = null;
      let first = true;
      const pushMove = (nx, ny) => { this._cmds.push(['M', nx, ny]); sx = nx; sy = ny; x = nx; y = ny; };
      const pushLine = (nx, ny) => { this._cmds.push(['L', nx, ny]); x = nx; y = ny; };
      while (pos < len) {
        skipSep();
        if (pos >= len) break;
        const ch = d[pos];
        if (/[MLHVCSQTAZmlhvcsqtaz]/.test(ch)) {
          cmd = ch;
          pos++;
          first = true;
        }
        if (!cmd) break;
        const up = cmd.toUpperCase();
        const rel = cmd !== up;
        if (up === 'Z') {
          this._cmds.push(['Z']);
          x = sx;
          y = sy;
          prev = 'Z';
          pcx = pcy = qcx = qcy = null;
          cmd = null;
          continue;
        }
        if (up === 'M' && first) {
          let nx = readNum();
          let ny = readNum();
          if (rel) { nx += x; ny += y; }
          pushMove(nx, ny);
          prev = 'M';
          pcx = pcy = qcx = qcy = null;
        } else if (up === 'M' || up === 'L') {
          let nx = readNum();
          let ny = readNum();
          if (rel) { nx += x; ny += y; }
          pushLine(nx, ny);
          prev = 'L';
          pcx = pcy = qcx = qcy = null;
        } else if (up === 'H') {
          let nx = readNum();
          if (rel) nx += x;
          pushLine(nx, y);
          prev = 'L';
        } else if (up === 'V') {
          let ny = readNum();
          if (rel) ny += y;
          pushLine(x, ny);
          prev = 'L';
        } else if (up === 'C') {
          let c1x = readNum(); let c1y = readNum(); let c2x = readNum(); let c2y = readNum(); let nx = readNum(); let ny = readNum();
          if (rel) { c1x += x; c1y += y; c2x += x; c2y += y; nx += x; ny += y; }
          this._cmds.push(['C', c1x, c1y, c2x, c2y, nx, ny]);
          pcx = c2x; pcy = c2y;
          x = nx; y = ny;
          prev = 'C';
        } else if (up === 'S') {
          let c2x = readNum(); let c2y = readNum(); let nx = readNum(); let ny = readNum();
          if (rel) { c2x += x; c2y += y; nx += x; ny += y; }
          const c1x = prev === 'C' || prev === 'S' ? 2 * x - pcx : x;
          const c1y = prev === 'C' || prev === 'S' ? 2 * y - pcy : y;
          this._cmds.push(['C', c1x, c1y, c2x, c2y, nx, ny]);
          pcx = c2x; pcy = c2y;
          x = nx; y = ny;
          prev = 'S';
        } else if (up === 'Q') {
          let cx = readNum(); let cy = readNum(); let nx = readNum(); let ny = readNum();
          if (rel) { cx += x; cy += y; nx += x; ny += y; }
          this._cmds.push(['Q', cx, cy, nx, ny]);
          qcx = cx; qcy = cy;
          x = nx; y = ny;
          prev = 'Q';
        } else if (up === 'T') {
          let nx = readNum(); let ny = readNum();
          if (rel) { nx += x; ny += y; }
          const cx = prev === 'Q' || prev === 'T' ? 2 * x - qcx : x;
          const cy = prev === 'Q' || prev === 'T' ? 2 * y - qcy : y;
          this._cmds.push(['Q', cx, cy, nx, ny]);
          qcx = cx; qcy = cy;
          x = nx; y = ny;
          prev = 'T';
        } else if (up === 'A') {
          const rx = readNum();
          const ry = readNum();
          const rot = readNum();
          const large = readFlag();
          const sweep = readFlag();
          let nx = readNum();
          let ny = readNum();
          if (rel) { nx += x; ny += y; }
          this._cmds.push(['VA', rx, ry, rot, large, sweep, nx, ny]);
          x = nx; y = ny;
          prev = 'A';
        } else {
          break;
        }
        first = false;
      }
      this._x = x;
      this._y = y;
      this._sx = sx;
      this._sy = sy;
    }
    _replay(ctx) {
      let x = 0;
      let y = 0;
      let sx = 0;
      let sy = 0;
      const run = (cmds) => {
        for (const c of cmds) {
          const op = c[0];
          if (op === 'M') { ctx.moveTo(c[1], c[2]); sx = c[1]; sy = c[2]; x = c[1]; y = c[2]; }
          else if (op === 'L') { ctx.lineTo(c[1], c[2]); x = c[1]; y = c[2]; }
          else if (op === 'C') { ctx.bezierCurveTo(c[1], c[2], c[3], c[4], c[5], c[6]); x = c[5]; y = c[6]; }
          else if (op === 'Q') { ctx.quadraticCurveTo(c[1], c[2], c[3], c[4]); x = c[3]; y = c[4]; }
          else if (op === 'CA') {
            ctx.arc(c[1], c[2], c[3], c[4], c[5], c[6]);
            x = c[1] + c[3] * Math.cos(c[5]);
            y = c[2] + c[3] * Math.sin(c[5]);
          } else if (op === 'AT') { ctx.arcTo(c[1], c[2], c[3], c[4], c[5]); x = c[3]; y = c[4]; }
          else if (op === 'R') { ctx.rect(c[1], c[2], c[3], c[4]); sx = c[1]; sy = c[2]; x = c[1]; y = c[2]; }
          else if (op === 'E') {
            ctx.ellipse(c[1], c[2], c[3], c[4], c[5], c[6], c[7], c[8]);
            const t = c[7];
            x = c[1] + c[3] * Math.cos(t) * Math.cos(c[5]) - c[4] * Math.sin(t) * Math.sin(c[5]);
            y = c[2] + c[3] * Math.cos(t) * Math.sin(c[5]) + c[4] * Math.sin(t) * Math.cos(c[5]);
          } else if (op === 'VA') {
            replaySvgArc(ctx, x, y, c[1], c[2], c[3], c[4], c[5], c[6], c[7]);
            x = c[6]; y = c[7];
          } else if (op === 'Z') { ctx.closePath(); x = sx; y = sy; }
          else if (op === 'ADD') {
            const tr = c[2];
            if (tr) { ctx.save(); ctx.transform(tr.a, tr.b, tr.c, tr.d, tr.e, tr.f); }
            run(c[1]);
            if (tr) ctx.restore();
          }
        }
      };
      run(this._cmds);
    }
  }

  class RequestShim {
    constructor(input, init = {}) {
      const fromObject = input && typeof input === 'object' ? input : null;
      this.url = typeof input === 'string' ? input : String((fromObject && (fromObject.href || fromObject.url)) || input || '');
      this.method = String(init.method || (fromObject && fromObject.method) || 'GET').toUpperCase();
      this.headers = init.headers || (fromObject && fromObject.headers) || {};
      this.body = init.body != null ? init.body : (fromObject && fromObject.body) || null;
      this.signal = init.signal || (fromObject && fromObject.signal) || null;
      this.credentials = init.credentials || (fromObject && fromObject.credentials) || 'same-origin';
    }
  }
  class ResponseShim {
    constructor(body = null, init = {}) {
      this._body = body;
      this.status = init.status || 200;
      this.ok = this.status >= 200 && this.status < 300;
      this.headers = init.headers || {};
    }
    async text() { return this._body == null ? '' : typeof this._body === 'string' ? this._body : String(this._body); }
    async json() { return JSON.parse(await this.text()); }
    async arrayBuffer() {
      if (this._body instanceof ArrayBuffer) return this._body;
      if (ArrayBuffer.isView(this._body)) return this._body.buffer.slice(this._body.byteOffset, this._body.byteOffset + this._body.byteLength);
      return encodeUtf8(this._body ?? '').buffer;
    }
  }

  const fetchMissLogged = new Set();

  const fetchImpl = async (url, requestOptions = {}) => {
    // fetch 的入参可能是字符串、URL，也可能是 Request 对象（游戏自己传的）。
    // Request 的地址在 `.url` 上，不处理会变成 "[object Request]" 的 404。
    let href = typeof url === "string"
      ? url
      : String((url && (url.href || url.url)) || url);
    // 原生 Request 构造器会把相对 URL absolutize 成同源绝对地址（Chrome mock 实测）：
    // 同源绝对路径其实就是包内相对路径，剥掉 origin 后走包内读取（含 .gz 透明解压），
    // 否则会被 http 判断挡在门外、回退到注定 404 的网络请求。真机无原生 Request 不受影响。
    try {
      const origin = typeof location !== "undefined" && location.origin ? location.origin : null;
      if (origin && href.startsWith(origin + '/')) href = href.slice(origin.length + 1);
    } catch { /* 无 location 的 realm 保持原样 */ }
    // 二进制按干净扩展名判定（URL 可带 ?v= 缓存串）：.glb 等按文本读回会被 UTF-8
    // 解码毁掉字节（真机实测 GLB 加载失败后回退 wx.request 报 invalid url）。
    const cleanHref = href.split(/[?#]/)[0];
    const binary = /\.(wasm|glb|png|jpe?g|gif|webp|mp3|wav|ogg|bin|gz)$/i.test(cleanHref) || requestOptions.binary === true;
    const local = readPackaged(wx, href, binary, options.packageRoot);
    if (local !== undefined) {
      return makeResponse(200, local, binary);
    }
    // 包内未命中（相对路径）：多半是分包根前缀不对或文件没进包；去重打一次，
    // 否则 GLTFLoader 之类只会静默 onError、现场只剩一屏黑分不清是加载还是渲染问题。
    if (!/^https?:/i.test(href) && !fetchMissLogged.has(href)) {
      fetchMissLogged.add(href);
      console.warn('[typora-wx] 包内读取未命中，转网络请求: ' + href);
    }
    // fetch(Request 对象) 时入参在对象上，补齐方法/头/体；Headers 实例转普通对象。
    const fromRequest = url && typeof url === 'object' ? url : {};
    const toPlainHeaders = (headers) => {
      if (!headers) return {};
      if (typeof headers.forEach === 'function') {
        const plain = {};
        headers.forEach((value, key) => { plain[key] = value; });
        return plain;
      }
      return headers;
    };
    const data = await new Promise((resolve, reject) => {
      wx.request({
        url: href,
        method: requestOptions.method || fromRequest.method || 'GET',
        data: requestOptions.body != null ? requestOptions.body : fromRequest.body,
        header: toPlainHeaders(requestOptions.headers || fromRequest.headers),
        responseType: binary ? 'arraybuffer' : 'text',
        success: (response) => resolve(response),
        fail: (error) => {
          const msg = error && error.errMsg ? error.errMsg : JSON.stringify(error);
          console.warn('[typora-wx] fetch 失败: ' + href + ' ' + msg);
          reject(new Error('[wx-globals] fetch 失败: ' + msg));
        }
      });
    });
    return makeResponse(data.statusCode, data.data, binary);
  };

  const listeners = new Map();
  const addListener = (type, cb) => {
    const set = listeners.get(type) || new Set();
    set.add(cb);
    listeners.set(type, set);
    // 指针事件映射到触摸：启动代码用 pointerdown/move/up 驱动输入层。
    if (type === 'pointerdown') wx.onTouchStart?.(() => {});
  };

  const win = {
    innerWidth: Number(systemInfo.windowWidth) || 375,
    innerHeight: Number(systemInfo.windowHeight) || 667,
    devicePixelRatio: Number(systemInfo.pixelRatio) || 1,
    location: { search: '', href: 'wx://game/' },
    performance: { now: () => Date.now() },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    localStorage: storage,
    fetch: fetchImpl,
    AbortController: AbortControllerShim,
    AbortSignal: AbortSignalShim,
    Path2D: Path2DShim,
    Image: function ImageShim() {
      const img = wx.createImage();
      // wx.createImage 对分包相对路径返回 RET_NOT_EXISTS，且原生加载链路只承诺支持
      // base64 Data URI（URL 编码的 SVG data URL 也会被当成路径）。包装 src setter，
      // 统一走 resolveLocalImageSrc：包内读取（含 packageRoot / .gz）、SVG 转 base64；
      // 读不到/过大时退回带前缀路径。data:/网络/wxfile 路径原样透传。
      try {
        let proto = img;
        let desc = null;
        while (proto && !desc) { desc = Object.getOwnPropertyDescriptor(proto, 'src'); proto = Object.getPrototypeOf(proto); }
        const origGet = desc && desc.get;
        const origSet = desc && desc.set;
        if (origSet) {
          // 个别真机/真机模拟器的图片对象只有 src setter 没有 getter（或 getter 返回空），
          // 必须保留自己记的已解析地址；renderer 的 SVG 判定要读 image.src，读空会把
          // 解码好的 SVG 图片直接交给 texImage2D，整次 paint 抛 TypeError、首屏 UI 全灭。
          let current = '';
          Object.defineProperty(img, 'src', {
            configurable: true, enumerable: true,
            get() {
              if (origGet) {
                try { const value = origGet.call(img); if (value) return value; } catch { /* 用 current */ }
              }
              return current;
            },
            set(v) {
              current = resolveLocalImageSrc(wx, v, options.packageRoot);
              origSet.call(img, current);
            }
          });
        }
      } catch { /* 包装失败保持原生 Image 行为 */ }
      return img;
    },
    Audio: function AudioShim(src) {
      const audio = wx.createInnerAudioContext();
      if (src) audio.src = String(src);
      return audio;
    },
    addEventListener: addListener,
    removeEventListener: (type, cb) => { listeners.get(type)?.delete(cb); },
    requestAnimationFrame: requestAnimationFrameImpl,
    cancelAnimationFrame: cancelAnimationFrameImpl,
    setTimeout: wrappedSetTimeout,
    clearTimeout: (id) => rawTimers.clearTimeout(id),
    setInterval: wrappedSetInterval,
    clearInterval: (id) => rawTimers.clearInterval(id)
  };
  // 宿主父窗口桥：小游戏合集是同进程切换器、不是 iframe，但游戏（如 brick-breaker）用
  // `window.parent !== window` 判断是否有宿主，并向 parent.postMessage 发
  // lowpoly:exit / typora:launch-game。原先 `win.parent = win` 会把任何经 wx-globals
  // 窗口读取 parent 的代码短路成顶层页（PAT-29-WX）。这里给 wx-globals 的 win 一个与
  // compat shim parentObject 同形状的父级宿主：postMessage 委托平台（wx-entry 注入
  // hostPostMessage → platform.postMessage，含 hooks 大厅切换/重启回退）；未注入时至少
  // 接上 platformHooks 的退出口/进房口，其余消息返回 false。
  const hostHooks = options.platformHooks || null;
  const hostPostMessage = typeof options.hostPostMessage === 'function' ? options.hostPostMessage : null;
  const hostParent = {
    postMessage(message, targetOrigin = '*') {
      if (hostPostMessage) {
        try { return hostPostMessage(message, targetOrigin); } catch { return false; }
      }
      if (message && hostHooks) {
        if (message.type === 'lowpoly:exit' && typeof hostHooks.onExitToLobby === 'function') {
          try { hostHooks.onExitToLobby(); return true; } catch { return false; }
        }
        if (message.type === 'typora:launch-game' && typeof hostHooks.onLaunchGame === 'function') {
          try { hostHooks.onLaunchGame(message.game); return true; } catch { return false; }
        }
      }
      return false;
    },
    closed: false,
    opener: null,
    length: 0
  };
  hostParent.self = hostParent;
  hostParent.parent = hostParent;
  hostParent.top = hostParent;
  hostParent.window = hostParent;
  hostParent.frames = hostParent;
  win.parent = hostParent;
  win.top = hostParent;
  win.window = win;

  const noopElement = () => ({
    style: {},
    appendChild() {},
    removeChild() {},
    remove() {},
    setAttribute() {},
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }),
    addEventListener() {}
  });

  const doc = {
    baseURI: 'wx://game/',
    documentElement: noopElement(),
    body: noopElement(),
    head: noopElement(),
    fonts: { ready: Promise.resolve() },
    createElement(tag) {
      const name = String(tag || '').toLowerCase();
      if (name === 'canvas') return wrapCanvas(wx.createCanvas());
      return noopElement();
    },
    createTextNode: (text) => ({ nodeValue: String(text), textContent: String(text) }),
    createRange: null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };

  // 宿主 realm 的 globalThis 可能就是原型带 getter-only 访问器的 Window（微信开发者
  // 工具模拟器实测：`Cannot set property window of #<Window> which has only a getter`）。
  // ESM 严格模式下裸赋值直接抛 TypeError，整次安装中断、合集大厅与回退同栈失败。
  // 所有全局安装统一走 setGlobal：写不进就静默退化保留宿主原值（返回值/入口仍显式
  // 把 shim 形状交给 boot，真机与浏览器行为不变）。
  const setGlobal = (key, value) => {
    try { globalThis[key] = value; } catch { /* 只读全局时退化 */ }
  };

  setGlobal('window', win);
  setGlobal('document', doc);
  setGlobal('fetch', fetchImpl);
  setGlobal('performance', win.performance);
  setGlobal('requestAnimationFrame', requestAnimationFrameImpl);
  setGlobal('cancelAnimationFrame', cancelAnimationFrameImpl);
  // 代次守卫的咽喉点：本代游戏裸定时器经此进入原生队列，拆除后回调不再执行。
  // 赋值失败（个别 realm 全局只读）时静默退化，boot 侧 stopped 仍挡主循环。
  setGlobal('setTimeout', wrappedSetTimeout);
  setGlobal('clearTimeout', (id) => rawTimers.clearTimeout(id));
  setGlobal('setInterval', wrappedSetInterval);
  setGlobal('clearInterval', (id) => rawTimers.clearInterval(id));
  setGlobal('Image', win.Image);
  // 运行时自身创建的图片（scene 的 <img>/SVG 纹理、background-image 注册表）也走同一解析规则；
  // 不只依赖全局 Image 被换成 shim（个别真机 realm 全局 Image 可能只读/不可替换）。
  try {
    globalThis.__typoraResolveImageSrc = (src) => resolveLocalImageSrc(wx, src, options.packageRoot);
  } catch { /* 全局不可写时运行时仍可用 shim 构造器 */ }
  setGlobal('Audio', win.Audio);
  setGlobal('localStorage', storage);
  win.Headers = HeadersShim;
  win.Request = RequestShim;
  win.Response = ResponseShim;
  if (typeof globalThis.Headers === 'undefined') setGlobal('Headers', HeadersShim);
  if (typeof globalThis.Request === 'undefined') setGlobal('Request', RequestShim);
  if (typeof globalThis.Response === 'undefined') setGlobal('Response', ResponseShim);
  if (typeof globalThis.AbortSignal === 'undefined') setGlobal('AbortSignal', AbortSignalShim);
  if (typeof globalThis.AbortController === 'undefined') setGlobal('AbortController', AbortControllerShim);
  if (typeof globalThis.Path2D === 'undefined') setGlobal('Path2D', Path2DShim);
  win.TextEncoder = TextEncoderShim;
  win.TextDecoder = TextDecoderShim;
  if (typeof globalThis.TextEncoder === 'undefined') setGlobal('TextEncoder', TextEncoderShim);
  if (typeof globalThis.TextDecoder === 'undefined') setGlobal('TextDecoder', TextDecoderShim);
  // 小游戏里 wasm 走 WXWebAssembly；新版基础库也可能直接提供 WebAssembly。
  if (typeof globalThis.WebAssembly === 'undefined' && typeof globalThis.WXWebAssembly !== 'undefined') {
    setGlobal('WebAssembly', globalThis.WXWebAssembly);
  }
  return {
    window: win,
    document: doc,
    fetch: fetchImpl,
    // 原生优先、否则 shim 类本身：全局赋值在某些 realm 不生效时，入口经此显式传给 boot
    Path2D: typeof globalThis.Path2D === 'function' ? globalThis.Path2D : Path2DShim
  };
}

function makeResponse(status, data, binary) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() { return typeof data === 'string' ? data : String(data ?? ''); },
    async json() { return typeof data === 'string' ? JSON.parse(data) : data; },
    async arrayBuffer() {
      if (data instanceof ArrayBuffer) return data;
      if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      return encodeUtf8(data ?? '').buffer;
    },
    binary
  };
}

export function readPackaged(wx, url, binary, packageRoot = "") {
  if (/^https?:/i.test(url)) return undefined;
  const fs = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
  if (!fs) return undefined;
  // 游戏资源 URL 常带 ?v= 缓存串（stage 按内容哈希生成），包内文件名不含查询串，
  // 真机 FS 按带查询串的名字读必失败并误回退到 wx.request 报 invalid url（实测）。
  const bare = String(url).split(/[?#]/)[0].replace(/^\.\//, '').replace(/^\/+/, '');
  const prefix = String(packageRoot || "").replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  // 分包内游戏仍按网页相对路径请求 assets/...；包内真实路径带分包根目录。
  // 已带根目录的 compiledUrl 先在前命中，重复前缀候选只是无害尝试。
  const candidates = prefix ? [bare, "./" + bare, `${prefix}/${bare}`, `./${prefix}/${bare}`] : [bare, "./" + bare];
  for (const file of candidates) {
    try {
      return fs.readFileSync(file, binary ? undefined : 'utf8');
    } catch { /* 换下一个候选 */ }
  }
  // 压缩工作流（docs 4.20）：构建期 gzip 入包的 assets（.glb/.json 等）只存 .gz，
  // 游戏仍按原路径请求；这里透明命中 .gz 并解压回原始字节/文本。
  if (!bare.endsWith('.gz')) {
    for (const file of candidates) {
      try {
        const packed = fs.readFileSync(file + '.gz');
        const bytes = packed instanceof ArrayBuffer ? new Uint8Array(packed) : new Uint8Array(packed);
        const inflated = inflateGzip(bytes);
        if (binary) return inflated.buffer;
        return decodeUtf8(inflated);
      } catch { /* 换下一个候选 */ }
    }
  }
  return undefined;
}

export default installWxGlobals;
