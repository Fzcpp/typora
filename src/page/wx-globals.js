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
export function installWxGlobals(wx, options = {}) {
  if (!wx) throw new Error('[wx-globals] requires wx');
  const systemInfo = typeof wx.getSystemInfoSync === 'function'
    ? wx.getSystemInfoSync()
    : { windowWidth: 375, windowHeight: 667, pixelRatio: 2 };

  const requestAnimationFrameImpl = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (cb) => setTimeout(() => cb(Date.now()), 16);
  const cancelAnimationFrameImpl = typeof cancelAnimationFrame === 'function'
    ? cancelAnimationFrame
    : (id) => clearTimeout(id);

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
      return new TextEncoder().encode(String(this._body ?? '')).buffer;
    }
  }

  // 真机 JSVM 没有 TextEncoder/TextDecoder 全局（实测启动即 ReferenceError，
  // 模拟器/浏览器都有所以测不出来）。补纯 JS UTF-8 编解码；浏览器已有原生时不覆盖。
  const encodeCodePoint = (cp) => {
    if (cp < 0x80) return [cp];
    if (cp < 0x800) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
    if (cp < 0x10000) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
    return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  };
  class TextEncoderShim {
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
  class TextDecoderShim {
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

  const fetchMissLogged = new Set();

  const fetchImpl = async (url, requestOptions = {}) => {
    // fetch 的入参可能是字符串、URL，也可能是 Request 对象（游戏自己传的）。
    // Request 的地址在 `.url` 上，不处理会变成 "[object Request]" 的 404。
    const href = typeof url === "string"
      ? url
      : String((url && (url.href || url.url)) || url);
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
    Image: function ImageShim() { return wx.createImage(); },
    Audio: function AudioShim(src) {
      const audio = wx.createInnerAudioContext();
      if (src) audio.src = String(src);
      return audio;
    },
    addEventListener: addListener,
    removeEventListener: (type, cb) => { listeners.get(type)?.delete(cb); },
    requestAnimationFrame: requestAnimationFrameImpl,
    cancelAnimationFrame: cancelAnimationFrameImpl
  };
  win.parent = win;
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

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.fetch = fetchImpl;
  globalThis.performance = win.performance;
  globalThis.requestAnimationFrame = requestAnimationFrameImpl;
  globalThis.cancelAnimationFrame = cancelAnimationFrameImpl;
  globalThis.Image = win.Image;
  globalThis.Audio = win.Audio;
  globalThis.localStorage = storage;
  win.Headers = HeadersShim;
  win.Request = RequestShim;
  win.Response = ResponseShim;
  if (typeof globalThis.Headers === 'undefined') globalThis.Headers = HeadersShim;
  if (typeof globalThis.Request === 'undefined') globalThis.Request = RequestShim;
  if (typeof globalThis.Response === 'undefined') globalThis.Response = ResponseShim;
  if (typeof globalThis.AbortSignal === 'undefined') globalThis.AbortSignal = AbortSignalShim;
  if (typeof globalThis.AbortController === 'undefined') globalThis.AbortController = AbortControllerShim;
  win.TextEncoder = TextEncoderShim;
  win.TextDecoder = TextDecoderShim;
  if (typeof globalThis.TextEncoder === 'undefined') globalThis.TextEncoder = TextEncoderShim;
  if (typeof globalThis.TextDecoder === 'undefined') globalThis.TextDecoder = TextDecoderShim;
  // 小游戏里 wasm 走 WXWebAssembly；新版基础库也可能直接提供 WebAssembly。
  if (typeof globalThis.WebAssembly === 'undefined' && typeof globalThis.WXWebAssembly !== 'undefined') {
    globalThis.WebAssembly = globalThis.WXWebAssembly;
  }
  return { window: win, document: doc, fetch: fetchImpl };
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
      return new TextEncoder().encode(String(data ?? '')).buffer;
    },
    binary
  };
}

function readPackaged(wx, url, binary, packageRoot = "") {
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
  return undefined;
}

export default installWxGlobals;
