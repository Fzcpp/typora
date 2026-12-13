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
// 进程内首张上屏画布（模块级：跨 createWxPlatform 实例存活，同进程多代 boot 复用）。
let sharedScreenCanvas = null;

export function createWxPlatform(options = {}) {
  const wx = options.wx || globalThis.wx;
  if (!wx) throw new Error('[platform:wx] requires wx');

  // 同进程切换：每代 boot 一个 token，拆除时置 stopped——此后本平台的触摸分发、
  // rAF、音频全部失效，旧游戏的回调即便被微信队列唤醒也只会空转，不会再画上屏。
  const bootToken = options.bootToken || null;
  const hooks = options.hooks || null;
  const isStopped = () => !!(bootToken && bootToken.stopped);
  const liveAudios = new Set();

  const listeners = {
    touchstart: new Set(),
    touchmove: new Set(),
    touchend: new Set(),
    keydown: new Set(),
    show: new Set(),
    hide: new Set()
  };
  const emit = (type, payload) => {
    if (isStopped()) return;
    for (const fn of listeners[type] || []) fn(payload);
  };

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
    getScreenCanvas() { return sharedScreenCanvas || screenCanvas; },

    createCanvas(width = 1, height = 1) {
      // wx.createCanvas() 只有第一次返回上屏画布，之后都是离屏画布。进程内首个
      // 调用方是 boot 的上屏画布：记入模块级缓存供后续各代 boot 复用（不得再调
      // wx.createCanvas() 拿新画布当上屏——那是离屏的，画了也看不见）。
      let canvas;
      if (!sharedScreenCanvas) {
        sharedScreenCanvas = wx.createCanvas();
        canvas = sharedScreenCanvas;
      } else {
        canvas = wx.createCanvas();
      }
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
      liveAudios.add(audio);
      const handle = {
        play() { if (!isStopped()) audio.play(); },
        stop() { try { audio.stop(); } catch { /* 未就绪 */ } },
        setVolume(value) { audio.volume = Math.max(0, Math.min(1, Number(value) || 0)); },
        destroy() { liveAudios.delete(audio); try { audio.destroy(); } catch { /* 已销毁 */ } }
      };
      return handle;
    },

    /** boot 拆除时调用：停掉本代创建的全部音频上下文（旧代音效不得跨越切换存活）。 */
    __deactivate() {
      for (const audio of liveAudios) {
        try { audio.stop(); } catch { /* 未就绪 */ }
        try { audio.destroy(); } catch { /* 已销毁 */ }
      }
      liveAudios.clear();
    },
    __isStopped: isStopped,
    /** 切换器单例 wx 监听的分发入口（registerWxListeners:false 时由入口统一注册后调用）。 */
    __wxTouch(type, event) { emit(type, normalizeTouch(event)); },
    __wxShow(event) { emit('show', event || { timeStamp: Date.now() }); },
    __wxHide() { emit('hide', { timeStamp: Date.now() }); },

    // 集合大厅即父窗口：游戏的 lowpoly:exit 消息在此被接住。集合构建注入 hooks 时走
    // 同进程切换（入口切换器接管亮加载页/拆旧/boot 新）；无 hooks 的单游戏构建保持旧
    // 重启语义（重启回大厅即重进本游戏，冒烟用）。
    postMessage(message) {
      console.log('[typora] platform postMessage ' + (message && message.type ? message.type : '(empty)'));
      if (message && message.type === 'typora:launch-game' && hooks && typeof hooks.onLaunchGame === 'function') {
        try { hooks.onLaunchGame(message.game); } catch (error) { console.error('[typora] launch-game 钩子失败', error); }
        return true;
      }
      if (message && message.type === 'lowpoly:exit' && hooks && typeof hooks.onExitToLobby === 'function') {
        try { hooks.onExitToLobby(); } catch (error) { console.error('[typora] exit 钩子失败', error); }
        return true;
      }
      if (message && message.type === 'lowpoly:exit') {
        console.log('[typora] 收到返回大厅消息，重启回大厅');
        try { wx.removeStorageSync('__typora_game__'); } catch { /* 存储不可用 */ }
        // 返回大厅加载动画（与进入游戏对称）：先亮 boot 的品牌加载页（自有界面），
        // 留一帧绘制时间再重启；不再调原生 wx.showLoading（用户要求只留自有加载页，
        // 重启空窗由系统启动页兜底）。
        try { if (typeof platform.__showExitLoading === 'function') platform.__showExitLoading(); } catch { /* 加载页不可用时直接重启 */ }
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
      if (isStopped()) return 0;
      // 小游戏 realm 的 rAF 回调时间戳不可信（NW 模拟器实测传 undefined 或 0）：
      // 直接把 cb 透传会让按 rAF 参数算 dt 的游戏（皇战 frame(now)）得到 NaN/大负数，
      // 进而 menuTime 与相机位置被污染（NaN 或被 lerp 到 1e8 开外），只剩清屏色
      // 且无任何报错。恒用 performance.now() 注入：它与游戏侧 performance.now()
      // 是同一时钟（realm 全局），浏览器里两者也同源，替换无副作用。
      const wrapped = () => {
        if (isStopped()) return;
        cb(typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
          ? performance.now()
          : Date.now());
      };
      if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(wrapped);
      return setTimeout(() => wrapped(), 16);
    },
    caf(id) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
      else clearTimeout(id);
    }
  };

  // 默认自注册 wx 监听（单游戏构建）；集合切换器传 registerWxListeners:false 并由入口
  // 只注册一份、经 __wxTouch/__wxShow/__wxHide 分发到当前代平台，避免每代叠加监听。
  if (options.registerWxListeners !== false) {
    if (typeof wx.onTouchStart === 'function') wx.onTouchStart((event) => emit('touchstart', normalizeTouch(event)));
    if (typeof wx.onTouchMove === 'function') wx.onTouchMove((event) => emit('touchmove', normalizeTouch(event)));
    if (typeof wx.onTouchEnd === 'function') wx.onTouchEnd((event) => emit('touchend', normalizeTouch(event)));
    if (typeof wx.onTouchCancel === 'function') wx.onTouchCancel((event) => emit('touchend', normalizeTouch(event)));
    if (typeof wx.onShow === 'function') wx.onShow((event) => emit('show', event || { timeStamp: Date.now() }));
    if (typeof wx.onHide === 'function') wx.onHide(() => emit('hide', { timeStamp: Date.now() }));
  }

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
