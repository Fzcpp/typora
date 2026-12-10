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

  const fetchImpl = async (url, requestOptions = {}) => {
    // fetch 的入参可能是字符串、URL，也可能是 Request 对象（游戏自己传的）。
    // Request 的地址在 `.url` 上，不处理会变成 "[object Request]" 的 404。
    const href = typeof url === "string"
      ? url
      : String((url && (url.href || url.url)) || url);
    const binary = /wasm$/i.test(href) || requestOptions.binary === true;
    const local = readPackaged(wx, href, binary);
    if (local !== undefined) {
      return makeResponse(200, local, binary);
    }
    const data = await new Promise((resolve, reject) => {
      wx.request({
        url: href,
        method: requestOptions.method || 'GET',
        data: requestOptions.body,
        header: requestOptions.headers || {},
        responseType: binary ? 'arraybuffer' : 'text',
        success: (response) => resolve(response),
        fail: (error) => reject(new Error('[wx-globals] fetch 失败: ' + (error && error.errMsg ? error.errMsg : JSON.stringify(error))))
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

function readPackaged(wx, url, binary) {
  if (/^https?:/i.test(url)) return undefined;
  const fs = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
  if (!fs) return undefined;
  const candidates = [String(url).replace(/^\.\//, ''), String(url).replace(/^\/+/, '')];
  for (const file of candidates) {
    try {
      return fs.readFileSync(file, binary ? undefined : 'utf8');
    } catch { /* 换下一个候选 */ }
  }
  return undefined;
}

export default installWxGlobals;
