import { assertPlatform, normalizeTouch } from './interface.js';
import { getCanvasForDataUrl } from '../dom/canvas.js';

/**
 * WeChat mini-game platform (WebGL2).
 *
 * 与浏览器实现的差别只有「宿主能力」：画布、rAF、存储、网络、图片、音频都走 `wx.*`。
 * 布局/绘制/事件层完全共享——这正是平台契约存在的意义。
 *
 * 设计约定：
 *   - `createCanvas()` 第一次调用返回**上屏画布**（wx 的语义），之后是离屏画布。
 *   - 网络统一走 `request()`，返回 `{ statusCode, data }`；二进制用 arraybuffer。
 *   - 小游戏没有 DOM 探针，`fontLineHeight()` 返回 null，度量退回 canvas。
 */
export function createWxPlatform(options = {}) {
  const wx = options.wx || globalThis.wx;
  if (!wx) throw new Error('[platform:wx] requires wx');

  const listeners = {
    touchstart: new Set(),
    touchmove: new Set(),
    touchend: new Set(),
    keydown: new Set(),
    show: new Set(),
    hide: new Set()
  };
  const emit = (type, payload) => { for (const fn of listeners[type] || []) fn(payload); };

  let systemInfo = null;
  const info = () => {
    if (!systemInfo) {
      systemInfo = typeof wx.getSystemInfoSync === 'function'
        ? wx.getSystemInfoSync()
        : { windowWidth: 375, windowHeight: 667, screenWidth: 375, screenHeight: 667, pixelRatio: 2, platform: 'devtools' };
    }
    return systemInfo;
  };

  let screenCanvas = null;
  const platform = {
    name: 'wx',
    strict: true,
    // 直绘合成：three 与 UI 共用上屏画布，省掉每帧整图纹理上传。共享上下文
    // 隔离依赖渲染器自有 VAO、完整状态快照及 three 构造初值对齐；设备对象查询
    // 返回的 null 不得回写 VAO 索引缓冲（见 docs/WX-DIRECT-ICON-ISSUE.md）。
    directScreenCanvas: true,
    __directClaimed: false,
    getScreenCanvas() { return screenCanvas; },

    createCanvas(width = 1, height = 1) {
      const canvas = wx.createCanvas();
      canvas.width = Math.max(1, width | 0);
      canvas.height = Math.max(1, height | 0);
      if (!screenCanvas) screenCanvas = canvas;
      return canvas;
    },

    /** 小游戏没有 DOM，行盒高度由 canvas 度量兜底。 */
    fontLineHeight() { return null; },

    getSystemInfoSync() {
      const sys = info();
      return {
        screenWidth: sys.screenWidth,
        screenHeight: sys.screenHeight,
        windowWidth: sys.windowWidth,
        windowHeight: sys.windowHeight,
        pixelRatio: Number(sys.pixelRatio) || 1,
        // 小游戏基本是触摸设备；鼠标模拟只在开发者工具里出现。
        pointerCoarse: true,
        platform: sys.platform || 'wx',
        benchmarkLevel: Number(sys.benchmarkLevel) || 0
      };
    },

    onTouchStart(cb) { listeners.touchstart.add(cb); },
    onTouchMove(cb) { listeners.touchmove.add(cb); },
    onTouchEnd(cb) { listeners.touchend.add(cb); },
    onKeyDown(cb) { listeners.keydown.add(cb); },
    onShow(cb) { listeners.show.add(cb); },
    onHide(cb) { listeners.hide.add(cb); },

    setStorageSync(key, value) {
      try { wx.setStorageSync(String(key), value); } catch { /* 存储满/隐私模式 */ }
    },
    getStorageSync(key) {
      try {
        const value = wx.getStorageSync(String(key));
        return value === undefined || value === null ? '' : value;
      } catch { return ''; }
    },
    removeStorageSync(key) {
      try { wx.removeStorageSync(String(key)); } catch { /* 忽略 */ }
    },

    async request(url, requestOptions = {}) {
      const binary = requestOptions.binary === true;
      const local = await readPackagedFile(wx, url, binary);
      if (local !== undefined) return { statusCode: 200, data: local };
      return await new Promise((resolve, reject) => {
        wx.request({
          url: String(url),
          method: requestOptions.method || 'GET',
          data: requestOptions.body,
          header: requestOptions.headers || {},
          responseType: binary ? 'arraybuffer' : 'text',
          success: (response) => resolve({ statusCode: response.statusCode, data: response.data }),
          fail: (error) => reject(new Error('[platform:wx] request 失败: ' + (error && error.errMsg ? error.errMsg : JSON.stringify(error))))
        });
      });
    },

    createAudio(src) {
      const audio = wx.createInnerAudioContext();
      audio.src = String(src || '');
      return {
        play() { audio.play(); },
        stop() { try { audio.stop(); } catch { /* 未就绪 */ } },
        setVolume(value) { audio.volume = Math.max(0, Math.min(1, Number(value) || 0)); },
        destroy() { try { audio.destroy(); } catch { /* 已销毁 */ } }
      };
    },

    // 集合大厅即父窗口：游戏的 lowpoly:exit 消息在此被接住，清选中态并重启回大厅。
    postMessage(message) {
      console.log('[typora] platform postMessage ' + (message && message.type ? message.type : '(empty)'));
      if (message && message.type === 'lowpoly:exit') {
        console.log('[typora] 收到返回大厅消息，重启回大厅');
        try { wx.removeStorageSync('__typora_game__'); } catch { /* 存储不可用 */ }
        // 返回大厅加载动画（与进入游戏对称）：先亮 boot 的品牌加载页 + 原生 loading
        // 兜重启空窗，留一帧绘制时间再重启；回大厅后启动器 showLobby 会收掉原生提示。
        try { if (typeof platform.__showExitLoading === 'function') platform.__showExitLoading(); } catch { /* 加载页不可用时靠原生 loading */ }
        try { if (typeof wx.showLoading === 'function') wx.showLoading({ title: '返回大厅', mask: true }); } catch { /* 原生 loading 不可用时静默 */ }
        if (typeof wx.restartMiniProgram === 'function') {
          setTimeout(() => {
            wx.restartMiniProgram({
              query: {},
              success: () => console.log('[typora] 已重启回大厅'),
              fail: (error) => console.error('[typora] 重启回大厅失败', error)
            });
          }, 350);
          return true;
        }
      }
      return false;
    },
    // 小游戏内恒有“父级”宿主（集合大厅）：让游戏的 window.parent !== window 分支成立，
    // 否则它们会走 history.back/内部菜单而不是发 lowpoly:exit。
    isEmbedded() { return true; },

    getLaunchQuery() {
      try {
        const launch = typeof wx.getLaunchOptionsSync === 'function' ? wx.getLaunchOptionsSync() : null;
        return (launch && launch.query) || {};
      } catch { return {}; }
    },

    toTempFilePath(canvas, options = {}) {
      return new Promise((resolve) => {
        if (typeof wx.canvasToTempFilePath !== 'function') { resolve(''); return; }
        wx.canvasToTempFilePath({
          canvas,
          fileType: options.type === 'image/jpeg' ? 'jpg' : 'png',
          success: (result) => resolve(result.tempFilePath),
          fail: () => resolve('')
        });
      });
    },

    /** 小游戏侧目前不暴露 WebGL 扩展信息，渲染器会对 null 做兜底。 */
    getGPU() { return null; },

    now() { return Date.now(); },

    loadImage(src) {
      // 本包画布刚产出的 data URL 直接用画布作纹理源，跳过 wx.createImage 的
      // 异步解码（真机上可达数百毫秒，飞牌在解码完成前不可见）。
      const cachedCanvas = getCanvasForDataUrl(String(src == null ? '' : src));
      if (cachedCanvas) {
        return Promise.resolve({
          image: cachedCanvas,
          width: cachedCanvas.width || 0,
          height: cachedCanvas.height || 0
        });
      }
      return new Promise((resolve) => {
        const image = wx.createImage();
        image.onload = () => resolve({
          image,
          width: image.width || image.naturalWidth || 0,
          height: image.height || image.naturalHeight || 0
        });
        image.onerror = () => resolve(null);
        image.src = String(src == null ? '' : src);
      });
    },

    raf(cb) {
      // 小游戏 realm 的 rAF 回调时间戳不可信（NW 模拟器实测传 undefined 或 0）：
      // 直接把 cb 透传会让按 rAF 参数算 dt 的游戏（皇战 frame(now)）得到 NaN/大负数，
      // 进而 menuTime 与相机位置被污染（NaN 或被 lerp 到 1e8 开外），只剩清屏色
      // 且无任何报错。恒用 performance.now() 注入：它与游戏侧 performance.now()
      // 是同一时钟（realm 全局），浏览器里两者也同源，替换无副作用。
      const wrapped = () => cb(typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
        ? performance.now()
        : Date.now());
      if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(wrapped);
      return setTimeout(() => wrapped(), 16);
    },
    caf(id) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
      else clearTimeout(id);
    }
  };

  if (typeof wx.onTouchStart === 'function') wx.onTouchStart((event) => emit('touchstart', normalizeTouch(event)));
  if (typeof wx.onTouchMove === 'function') wx.onTouchMove((event) => emit('touchmove', normalizeTouch(event)));
  if (typeof wx.onTouchEnd === 'function') wx.onTouchEnd((event) => emit('touchend', normalizeTouch(event)));
  if (typeof wx.onTouchCancel === 'function') wx.onTouchCancel((event) => emit('touchend', normalizeTouch(event)));
  if (typeof wx.onShow === 'function') wx.onShow((event) => emit('show', event || { timeStamp: Date.now() }));
  if (typeof wx.onHide === 'function') wx.onHide(() => emit('hide', { timeStamp: Date.now() }));

  return assertPlatform(platform);
}

/**
 * 小游戏包里读取本地文件（compiled.json / game.iife.js / *.wasm 会打进包）。
 * 读取失败返回 undefined，让调用方退回网络请求。
 */
async function readPackagedFile(wx, url, binary) {
  const text = String(url || '');
  if (!/^(\.\/|\/)?[^:]+$/.test(text) || /^https?:/i.test(text)) return undefined;
  const fs = typeof wx.getFileSystemManager === 'function' ? wx.getFileSystemManager() : null;
  if (!fs) return undefined;
  // 去掉 ?v= 等查询/哈希再读包内文件（真机 FS 按带查询串的名字读不到，见 wx-globals 同名逻辑）。
  const bare = text.split(/[?#]/)[0].replace(/^\.\//, '').replace(/^\/+/, '');
  const candidates = [bare, "./" + bare];
  for (const file of candidates) {
    try {
      const data = fs.readFileSync(file, binary ? undefined : 'utf8');
      return data;
    } catch { /* 换下一个候选路径 */ }
  }
  return undefined;
}

export default createWxPlatform;
