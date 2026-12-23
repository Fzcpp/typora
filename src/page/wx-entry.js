/**
 * 微信小游戏入口（由 `tools/build-wx.mjs` 打包成 IIFE 的 `game.js`）。
 *
 * 顺序：
 *   1) 装浏览器形状的全局（document/window/fetch/WebAssembly/rAF）；
 *   2) 建 wx 平台（画布、触摸、存储、网络）；
 *   3) 启动 typora 运行时，资源从代码包里读（compiled.json / wasm / game.iife.js）。
 */
import { installWxGlobals } from "./wx-globals.js";
import { createWxPlatform } from "../../compat/src/platform/wx.js";
import * as compat from "../../compat/src/bundle.js";
import { startTypora } from "./boot.js";

export async function startWxGame(options = {}) {
  const wx = options.wx || globalThis.wx;
  if (!wx) throw new Error("[wx-entry] 没有 wx 对象（不在小游戏环境？）");
  // 微信真机 WebGL 不兑现 UNPACK_SKIP_PIXELS/UNPACK_SKIP_ROWS（传了被忽略），
  // 字形图集按脏矩形 texSubImage2D 时会把 glyph 写到错误偏移，表现为整页文字糊/串字
  // （桌面模拟器正常、真机必现）。小游戏端退回整图上传；网页端继续用局部上传优化。
  if (globalThis.__typoraDisableGlyphAtlasPartialUpload === undefined) {
    globalThis.__typoraDisableGlyphAtlasPartialUpload = true;
  }
  // 同进程切换的代次令牌：平台、全局定时器包装、boot 三方共用同一对象；
  // boot.stop() 置 stopped 后本代一切回调失效。单游戏构建也会拿到自己的令牌（永不触发）。
  const bootToken = options.bootToken || { stopped: false };
  let platform = null;
  const globals = installWxGlobals(wx, {
    ...options,
    bootToken,
    // wx-globals 的 win.parent 桥委托平台 postMessage（hooks → 大厅切换 / 单包重启回退），
    // 与 compat 窗口的 parentObject 同一出口，合集内 lowpoly:exit 才能回到大厅（PAT-29-WX）。
    hostPostMessage: (message, targetOrigin) => (platform ? platform.postMessage(message, targetOrigin) : false)
  });
  platform = createWxPlatform({
    wx,
    bootToken,
    hooks: options.platformHooks || null,
    registerWxListeners: options.registerWxListeners
  });
  return startTypora({
    platform,
    compat,
    path2D: globals.Path2D || null,
    wasmUrl: options.wasmUrl || "./layout_kernel.wasm",
    compiledUrl: options.compiledUrl || "./compiled.json",
    packageRoot: options.packageRoot || "",
    warmManifestUrl: options.warmManifestUrl != null ? options.warmManifestUrl : null,
    prebakeUrl: options.prebakeUrl || undefined,
    scriptUrl: options.scriptUrl || "./game.iife.js",
    bootToken,
    hideBootLoading: options.hideBootLoading === true,
    stickyBootLoading: options.stickyBootLoading === true,
    // build-wx 生成的入口把游戏源码静态内联成 runGame(scope)：小游戏包内 .js
    // 读不了文件、JSVM 又禁用 Function/eval，字符串执行不可行（真机实测）。
    runGame: options.runGame || null
  });
}

function loadSubpackageAsync(wx, id) {
  return new Promise((resolve, reject) => {
    if (typeof wx.loadSubpackage !== 'function') { resolve(); return; }
    const task = wx.loadSubpackage({
      name: id,
      success: () => resolve(),
      fail: (error) => reject(error)
    });
    if (task && typeof task.then === 'function') task.then(resolve, reject);
  });
}

/**
 * 集合切换器（同进程，无 restartMiniProgram）：大厅与各游戏依次经 typora boot 运行，
 * 切换时先在本代画面上亮起品牌加载页并等待分包就绪，再拆旧 boot（停循环/停代次/
 * 回收 GL）启动新代——全程无系统启动页空窗。wx 触摸/生命周期监听只在本入口注册一次，
 * 分发到当前代平台（已拆除代的 __wxTouch 经 token 守卫直接no-op）。
 */
export function startWxCollection(options = {}) {
  const wx = options.wx || globalThis.wx;
  if (!wx) throw new Error("[wx-entry] 没有 wx 对象（不在小游戏环境？）");
  const games = Array.isArray(options.games) ? options.games : [];
  const titleOf = (id) => {
    const hit = games.find((g) => g.id === id);
    return (hit && hit.title) || id;
  };
  let current = null; // { app, kind, id, platform }
  let switching = false;

  const dispatchTouch = (type) => (event) => {
    const p = current && current.platform;
    if (p && typeof p.__wxTouch === 'function') p.__wxTouch(type, event);
  };
  if (typeof wx.onTouchStart === 'function') wx.onTouchStart(dispatchTouch('touchstart'));
  if (typeof wx.onTouchMove === 'function') wx.onTouchMove(dispatchTouch('touchmove'));
  if (typeof wx.onTouchEnd === 'function') wx.onTouchEnd(dispatchTouch('touchend'));
  if (typeof wx.onTouchCancel === 'function') wx.onTouchCancel(dispatchTouch('touchend'));
  if (typeof wx.onShow === 'function') wx.onShow((event) => { if (current && current.platform) current.platform.__wxShow?.(event); });
  if (typeof wx.onHide === 'function') wx.onHide(() => { if (current && current.platform) current.platform.__wxHide?.(); });

  const hooks = {
    onExitToLobby: () => { switchTo('lobby'); },
    onLaunchGame: (id) => { if (id) switchTo('game', String(id)); }
  };

  async function startBoot(kind, id) {
    const bootToken = { stopped: false };
    const starter = options.loadStarter(kind, id);
    if (typeof starter !== 'function') throw new Error('[typora-collection] 缺少启动器 ' + kind + '/' + id);
    const app = await starter({
      bootToken,
      platformHooks: hooks,
      registerWxListeners: false,
      // 大厅也要自己的加载页：退出回大厅时旧 boot 的 sticky 加载页拆除后由大厅 boot 的
      // 加载页接棒，否则回大厅这段没有任何 loading（用户实测反馈）。
      hideBootLoading: false,
      // 摘除时机交给切换器：loading 先出现并全程盖住切换，新场景就绪后才摘（不各自计时）。
      stickyBootLoading: true
    });
    return app;
  }

  async function switchTo(kind, id) {
    if (switching) return;
    if (current && current.kind === kind && (kind === 'lobby' || current.id === id)) return;
    switching = true;
    const switchStartedAt = Date.now();
    try {
      const label = kind === 'game'
        ? '正在进入 ' + String(titleOf(id)).replace(/\s*·\s*typora\s*$/i, '').trim()
        : '正在返回游戏厅';
      try { if (current && current.app && typeof current.app.showBootLoading === 'function') current.app.showBootLoading(label); } catch { /* 加载页不可用时静默 */ }
      // 分包加载在拆旧 boot 之前完成：等待期间加载页一直由旧代画面顶住。
      if (kind === 'game') await loadSubpackageAsync(wx, id);
      const prev = current;
      current = null;
      try { if (prev && prev.app && typeof prev.app.stop === 'function') prev.app.stop(); }
      catch (error) { console.error('[typora] 上一代拆除失败', error); }
      const app = await startBoot(kind, id);
      current = { app, kind, id: kind === 'game' ? id : null, platform: app && app.platform };
      console.log('[typora] 已进入 ' + (kind === 'game' ? id : 'lobby'));
      // loading 先出现、场景就绪后才摘：从点选起算满 3s（LOADING_MIN）且新 boot 已就绪。
      // 慢加载（>3s）时就绪即摘；快切换时补足到 3s 的品牌过渡。若期间又发起新切换，
      // current.app 已换，旧定时器自动作废，不会误摘新场景的 loading。
      const remaining = Math.max(0, 3000 - (Date.now() - switchStartedAt));
      setTimeout(() => {
        if (current && current.app === app && typeof app.hideBootLoading === 'function') app.hideBootLoading();
      }, remaining + 80);
    } catch (error) {
      console.error('[typora] 切换失败', kind, id, error);
      if (!current) {
        try {
          const app = await startBoot('lobby');
          current = { app, kind: 'lobby', id: null, platform: app && app.platform };
        } catch (fallbackError) {
          console.error('[typora] 回退大厅也失败', fallbackError);
        }
      }
    } finally {
      switching = false;
    }
  }

  const initial = options.initial && options.initial.kind === 'game' && options.initial.id
    ? options.initial
    : { kind: 'lobby' };
  switchTo(initial.kind, initial.id);

  // 空闲预载：大厅稳定 1.5s 后按小→大的顺序后台逐个下载分包，把"加载中"时间消灭在
  // 点选之前。loadSubpackage 是幂等的（已缓存时秒回），切换器仍会 await 确认就绪。
  // 间隔 1.2s 让开主线程，避免预载本身造成大厅/spinner 卡顿。
  const pendingLoads = new Set();
  const preloadIds = games.map((g) => g.id).filter((id) => !(initial.kind === 'game' && id === initial.id));
  const doPreload = (index) => {
    if (index >= preloadIds.length) return;
    const id = preloadIds[index];
    pendingLoads.add(id);
    loadSubpackageAsync(wx, id).then(() => {
      console.log('[typora] 预载分包完成 ' + id);
    }).catch((error) => {
      console.warn('[typora] 预载分包失败（点选时会重试）' + id, error && error.errMsg ? error.errMsg : error);
    }).finally(() => {
      pendingLoads.delete(id);
      setTimeout(() => doPreload(index + 1), 1200);
    });
  };
  setTimeout(() => doPreload(0), 1500);

  return {
    switchTo,
    getCurrent: () => current
  };
}

export default startWxGame;
