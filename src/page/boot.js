/**
 * typora 的游戏运行时（页面侧）。
 *
 * 分工：
 *   编译产物 + DOM shim + 级联 + 事件  ← 兼容层（typora/compat/src，平台无关，typora 不重写）
 *   布局                              ← typora 的 Rust 内核（wasm）
 *   绘制                              ← typora 的 WebGL2 渲染器（src/gl/renderer.js）
 *
 * 与 v1 的 canvas2d 宿主不同：这里没有离屏 2D 画布，UI 直接由 GL2 画到屏幕画布上；
 * 游戏自己的 <canvas>（three 的 #stage）每帧当纹理叠进去。
 */
import { createRustBackend } from "../layout/rust-backend.js";
import { createTextMeasure } from "../text/measure.js";
import { createRectRenderer } from "../gl/renderer.js";
import { createGLContext, wantsGL1 } from "../gl/context.js";
import { createScenePainter } from "./scene.js";
import { svgStyleTextOf } from "./svg-markup.js";
import { cssStyleOf } from "./css.js";
import { resolveViewportUnits } from "../layout/rust-backend.js";
import { parseColor } from "../background.js";
import { createBackgroundImageRegistry } from "./background-images.js";

/**
 * 兼容层里的模块：运行时前缀由构建工具生成，页面目录一变这里不用改。
 * 给了 bundle 就只 import 一个文件（首屏少 8 个请求），否则回退到逐模块 import。
 */
/**
 * 按 document.baseURI 把相对地址解成绝对地址；baseURI 不可用时原样返回。
 * 微信小游戏运行时里 document.baseURI 是 undefined（实测），`new URL(相对, undefined)`
 * 直接抛 Invalid URL；原样返回相对地址正好是小游戏 fetch 包内读取的期望形式。
 */
function resolveAgainstBase(url) {
  try {
    return new URL(url, document.baseURI).href;
  } catch {
    return url;
  }
}

async function loadCompat(base, bundle) {
  const at = base.replace(/\/+$/, "");
  if (bundle) {
    const m = await import(resolveAgainstBase(bundle));
    return {
      boot: m.boot,
      createBrowserPlatform: m.createBrowserPlatform,
      registerBackend: m.registerBackend,
      setDefaultBackend: m.setDefaultBackend,
      layout: m.layout,
      setLayoutHost: m.setLayoutHost,
      isDirty: m.isDirty,
      layoutStyleOf: m.layoutStyleOf,
      setContainerSize: m.setContainerSize,
      setTextWidthHook: m.setTextWidthHook,
      clearLayoutSources: m.clearLayoutSources,
      layoutVersion: m.layoutVersion,
      layoutPlan: m.layoutPlan,
      createInput: m.createInput,
      transformMatrix: m.transformMatrix,
      transformOrigin: m.transformOrigin,
      tickAnimations: m.tickAnimations,

    };
  }
  const [bootModule, platformModule, layoutModule, hostModule, dirtyModule, treeModule, eventModule, transformModule, animationModule] = await Promise.all([
    import(at + "/boot.js"),
    import(at + "/platform/browser.js"),
    import(at + "/layout/index.js"),
    import(at + "/ui/layout-host.js"),
    import(at + "/ui/painter.js"),
    import(at + "/ui/tree.js"),
    import(at + "/ui/events.js"),
    import(at + "/css/transform.js"),
    import(at + "/ui/animation.js")
  ]);
  return {
    boot: bootModule.boot,
    createBrowserPlatform: platformModule.createBrowserPlatform,
    registerBackend: layoutModule.registerBackend,
    setDefaultBackend: layoutModule.setDefaultBackend,
    layout: layoutModule.layout,
    setLayoutHost: hostModule.setLayoutHost,
    isDirty: dirtyModule.isDirty,
    layoutStyleOf: treeModule.layoutStyleOf,
    setContainerSize: treeModule.setContainerSize,
    setTextWidthHook: treeModule.setTextWidthHook,
    clearLayoutSources: treeModule.clearLayoutSources,
    layoutVersion: treeModule.layoutVersion,
    layoutPlan: treeModule.layoutPlan,
    createInput: eventModule.createInput,
    transformMatrix: transformModule.transformMatrix,
    transformOrigin: transformModule.transformOrigin,
    tickAnimations: animationModule.tickAnimations,

  };
}

export async function startTypora(options = {}) {
  const {
    compatBase, compatBundle = null, wasmUrl, compiledUrl = "./compiled.json", scriptUrl = "./game.iife.js", runGame = null,
    installGlobals = true,
    platform: providedPlatform = null,
    compat: providedCompat = null
  } = options;
  if (!providedCompat && !compatBase) throw new Error("[typora] 缺少 compatBase");
  if (!wasmUrl) throw new Error("[typora] 缺少 wasmUrl");

  // 前缀是相对**页面**写的（../src、../compat/src），而动态 import 会按
  // 「导入方模块」的 URL 解析——那会多掉一层目录（/typora/src/compat/src）。
  // 统一先按 document.baseURI 解成绝对 URL。
  // 兼容层已由调用方传入时 compatBase 为空，下面的 compatUrl 不会被用到，不要拿
  // "undefined/" 去解析（小游戏里 baseURI 还不存在，会直接抛 Invalid URL）。
  const compatUrl = providedCompat ? "" : resolveAgainstBase(String(compatBase).replace(/\/+$/, "") + "/");
  const wasmHref = resolveAgainstBase(wasmUrl);
  // 三份资源互不依赖：一开始就并行下载（wasm 连编译也并行），不要串在兼容层 import 后面。
  // 以前 compiled.json 与 wasm 都要等 compat 的 9 个模块 import 完才开始请求，
  // 游戏 bundle 更要等到最后一步才 fetch，首屏白等两个 RTT 以上。
  const compiledPromise = fetch(compiledUrl).then((response) => response.json());
  // 能用 streaming 就用：wasm 在下载的同时编译，和网络重叠；小游戏/老环境
  // 没有 instantiateStreaming（或 fetch shim 不是标准 Response）时退回
  // arrayBuffer + instantiate。
  const loadWasm = () => {
    // 微信 WXWebAssembly.instantiate 只接受代码包内路径字符串，传字节会抛
    // "only support file type .wasm"（真机/模拟器实测）。本地包路径走它；
    // 远程 http 路径、以及浏览器 mock wx（无 WXWebAssembly）走下面的字节路径。
    if (typeof WXWebAssembly !== "undefined" && WXWebAssembly && typeof WXWebAssembly.instantiate === "function" && !/^https?:/i.test(wasmHref)) {
      const packagePath = String(wasmHref).replace(/^\.\//, "").replace(/^\/+/, "");
      return Promise.resolve(WXWebAssembly.instantiate(packagePath, {})).then((result) => ({
        instance: (result && result.instance) || result,
        module: result && result.module
      }));
    }
    // 微信小游戏的 fetch 是 shim，不保证是标准 Response（streaming 会先消耗
    // body 再失败），有 wx 全局时直接走 arrayBuffer。
    if (typeof WebAssembly.instantiateStreaming !== "function" || typeof wx !== "undefined") {
      return fetch(wasmHref)
        .then((response) => response.arrayBuffer())
        .then((bytes) => WebAssembly.instantiate(bytes, {}));
    }
    return WebAssembly.instantiateStreaming(fetch(wasmHref), {}).catch(() => (
      fetch(wasmHref)
        .then((response) => response.arrayBuffer())
        .then((bytes) => WebAssembly.instantiate(bytes, {}))
    ));
  };
  const wasmInstancePromise = loadWasm().then((result) => result.instance);
  // 小游戏包内 .js 文件无法用文件系统读取（实测 permission denied）、JSVM 也禁用
  // Function/eval，字符串执行在真机不可行；wx 构建改由生成的静态入口把游戏源码
  // 内联进 game.js 并经 runGame(scope) 执行（见 tools/build-wx.mjs），不再 fetch。
  // 网页版仍按 scriptUrl 取源码、走下面的 Function 作用域执行。
  const scriptPromise = runGame ? Promise.resolve("") : fetch(scriptUrl).then((response) => response.text());
  const compat = providedCompat || await loadCompat(compatUrl, compatBundle);
  const compiled = await compiledPromise;
  // 视口必须是**实时窗口尺寸**：它同时喂布局（vw/vh、居中）、画布大小与绘制。
  // 以前优先取 compiled.viewport——那是构建时烘焙的 800×997，于是所有访客都按那个尺寸排，
  // 窗口比它宽时右边整片黑、3D 画布也不跟着缩放。compiled.viewport 只留作无 window 的兜底。
  const liveSize = () => {
    // 小游戏里 window.innerWidth 可能是宿主窗口的 0（wx-globals 的 win 赋值在该 realm
    // 不生效，实测 viewport 曾塌成 1x1）——依次回退到平台系统信息（wx 的
    // getSystemInfoSync）和构建时烘焙的 compiled.viewport，谁先拿到正数用谁。
    let platformWidth = 0;
    let platformHeight = 0;
    try {
      const info = providedPlatform && typeof providedPlatform.getSystemInfoSync === "function"
        ? providedPlatform.getSystemInfoSync()
        : null;
      platformWidth = Math.round((info && info.windowWidth) || 0);
      platformHeight = Math.round((info && info.windowHeight) || 0);
    } catch { /* 平台信息不可用时继续回退 */ }
    const pick = (winValue, platformValue, baked) => {
      const fromWindow = Math.round(winValue || 0);
      const bakedValue = Math.round(baked || 0);
      // 有显式平台（小游戏）时以平台系统信息为准：该 realm 的 window.innerWidth
      // 实测是哨兵值 1（宿主窗口），会把视口塌成 1x1。网页版无此问题，仍以 window 为准，
      // 上面取舍靠 providedPlatform 区分。≤1 一律视为无效值。
      const candidates = providedPlatform
        ? [platformValue, fromWindow, bakedValue]
        : [fromWindow, platformValue, bakedValue];
      for (const value of candidates) if (value > 1) return value;
      return 1;
    };
    return {
      width: pick(window.innerWidth, platformWidth, compiled.viewport ? compiled.viewport.width : 0),
      height: pick(window.innerHeight, platformHeight, compiled.viewport ? compiled.viewport.height : 0)
    };
  };
  const viewport = liveSize();

  // 1) 屏幕画布：整页可见面就是它。
  // 有平台（小游戏）时走 platform.createCanvas 拿上屏画布：模拟器 realm 里宿主
  // document 赋值不生效（window.innerWidth 曾是 1、document.baseURI 为空），用
  // document.createElement 建的画布在隐藏宿主页上，合成结果永远上不了屏（实测）；
  // 真机 JSVM 无 document 时 wx-globals 的 doc 虽可装上，但平台画布语义一致、更稳妥。
  const viaPlatform = !!(providedPlatform && typeof providedPlatform.createCanvas === "function");
  const canvas = viaPlatform
    ? providedPlatform.createCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height)))
    : document.createElement("canvas");
  if (!canvas.style) canvas.style = { width: "", height: "", display: "" };
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  canvas.style.width = canvas.width + "px";
  canvas.style.height = canvas.height + "px";
  canvas.style.display = "block";
  if (!viaPlatform) document.body.appendChild(canvas);
  // WebGL2 优先；微信小游戏等只有 WebGL1 的环境自动降级（MSAA/blit 由渲染器按能力关闭）。
  const { gl } = createGLContext(canvas, { forceGL1: wantsGL1() });
  if (!gl) throw new Error("[typora] WebGL 不可用");

  // 2) 平台 + 兼容层启动：DOM shim、级联、canvas 节点。
  const platform = providedPlatform || compat.createBrowserPlatform({ win: window, doc: document });
  const booted = compat.boot({ platform, compiled, installGlobals });
  const root = booted.root;

  // 3) 布局换成 Rust 内核（wasm 已在上面并行下载并编译）。
  const instance = await wasmInstancePromise;
  const api = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const callKernel = (fnName, payload) => {
    const input = encoder.encode(JSON.stringify(payload));
    const pointer = api.alloc(input.length);
    new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
    const length = api[fnName](pointer, input.length);
    return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
  };
  const kernel = {
    layout(request) {
      return callKernel("layout_len", request);
    },
    // 持久 session 增量布局：老 wasm 没有该导出时后端自动退回无状态全量。
    layoutDelta: typeof api.layout_delta_len === "function"
      ? (delta) => callKernel("layout_delta_len", delta)
      : null
  };
  const measure = createTextMeasure();
  const styleOfNode = (node) => compat.layoutStyleOf(node) || node.style || {};
  // 同宽文本（HUD 数字/计数）跳过重排：用布局同源的文字度量判断新旧宽度。
  compat.setTextWidthHook((node, text) => measure.measure(cssStyleOf(styleOfNode(node)), text, node));

  // 绘制专用：先解视口单位（`clamp(38px,6vw,62px)` → 48px），再把 em/%/rem 字号按祖先
  // 折算成 px。两者不做的话 canvas 拿到的是非法字体串（`.8em`），键帽里的数字画不出来。
  // 度量与内核**不**参与，避免行宽跟着变（试过，整体会更差）。
  const fontSizeCache = new WeakMap();
  const relativeFontPx = (node) => {
    if (!node) return 16;
    const cached = fontSizeCache.get(node);
    if (cached) return cached;
    const raw = String(resolveViewportUnits({ ...(compat.layoutStyleOf(node) || {}) }, viewport).fontSize ?? "").trim();
    let px = Number.parseFloat(raw);
    const em = /^(-?[\d.]+)em$/.exec(raw);
    const pct = /^(-?[\d.]+)%$/.exec(raw);
    if (em) px = Number(em[1]) * relativeFontPx(node.parentElement);
    else if (pct) px = (Number(pct[1]) / 100) * relativeFontPx(node.parentElement);
    else if (/rem$/.test(raw)) px = Number.parseFloat(raw) * 16;
    if (!Number.isFinite(px) || px <= 0) px = 16;
    fontSizeCache.set(node, px);
    return px;
  };
  const RELATIVE_FONT_RE = /(?:[\d.])em$|^[\d.]+%$|rem$/i;
  const sceneStyleOf = (node) => {
    const style = resolveViewportUnits({ ...styleOfNode(node) }, viewport);
    const raw = String(style.fontSize ?? "").trim();
    return RELATIVE_FONT_RE.test(raw) ? { ...style, fontSize: relativeFontPx(node) + "px" } : style;
  };
  compat.registerBackend("rust", () => createRustBackend({
    kernel,
    // 度量要 CSS 文本：计算样式里长度是数字，直接拼字体串会造出 "700 17 Segoe UI"。
    measure: (style, text, node) => measure.measure(cssStyleOf(style), text, node),
    advances: (style, text, node) => measure.advances(cssStyleOf(style), text, node),
    styleOf: styleOfNode,
    // 容器尺寸回授：登记本趟量到的容器尺寸，变了就失效全树计算样式（后端会重排一趟）。
    afterLayout: (layoutRoot) => {
      if (typeof compat.setContainerSize !== "function") return false;
      let changed = false;
      const walk = (node) => {
        if (!node || node.nodeType !== 1) return;
        const type = String(styleOfNode(node).containerType || "normal").trim().toLowerCase();
        if ((type === "size" || type === "inline-size") && node.layout) {
          if (compat.setContainerSize(node, node.layout.w, node.layout.h)) changed = true;
        }
        for (const kid of node.children || []) walk(kid);
      };
      walk(layoutRoot);
      if (changed && layoutRoot && typeof layoutRoot.invalidateComputed === "function") {
        layoutRoot.invalidateComputed();
      }
      return changed;
    }
  }));
  compat.setDefaultBackend("rust", {});

  // 游戏代码会用 clientWidth / getBoundingClientRect：几何读取必须先排版。
  // 同一帧里多次读几何只排一次；layoutVersion 记录「这次排版覆盖了哪些变更」，
  // 帧循环据此直接跳过已经排过的树，不再重复付一次整树重排。
  // 布局源全在 fixed 子树里时只排那几个子树（HUD / 卡槽），不排整页。
  let syncedLayoutVersion = -1;
  let lastLayoutScopes = null;
  let lastSyncLayout = null;
  const runPendingLayout = (force) => {
    if (!force && (!root.dirty || !root.dirty.layout)) return false;
    const version = compat.layoutVersion();
    if (!force && version === syncedLayoutVersion) return false;
    const started = performance.now();
    if (force) {
      compat.layout(root, viewport);
      lastLayoutScopes = null;
    } else {
      const plan = compat.layoutPlan(root);
      if (plan.full) {
        compat.layout(root, viewport);
        lastLayoutScopes = null;
      } else {
        for (const scope of plan.subtrees) compat.layout(scope, viewport);
        lastLayoutScopes = plan.subtrees;
      }
    }
    lastSyncLayout = { ms: +(performance.now() - started).toFixed(2), scopes: lastLayoutScopes ? lastLayoutScopes.length : 0 };
    compat.clearLayoutSources(root);
    syncedLayoutVersion = version;
    return true;
  };
  compat.setLayoutHost(() => runPendingLayout(false));

  // 4) 绘制换成 GL2。
  let renderer = createRectRenderer(gl, viewport.width, viewport.height);
  // 内联 SVG 的页面样式（类名 fill/stroke）：独立文档里没有页面 CSS，编译规则里
  // 的表现属性要注成 <style> 带进去（见 svg-markup.js 的 svgStyleTextOf）。
  const svgStyleText = svgStyleTextOf(compiled.rules || []);
  // 绘制吃**级联**样式：运行时创建的节点（关卡卡、徽标）样式袋是空的，用袋子画不出
  // 背景与边框。缺省背景由 css.js 兜底成 transparent，不会再把整页刷黑。
  let scene = createScenePainter({
    renderer, viewport, styleOf: sceneStyleOf, svgStyleText,
    transformMatrix: compat.transformMatrix, transformOrigin: compat.transformOrigin
  });
  const bodyStyle = styleOfNode(root);
  const background = parseColor(bodyStyle.backgroundColor || "#05070c");

  // 输入：指针事件打在可见画布上，命中测试走保留树（和 canvas2d 宿主同一套 events 层）。
  const input = compat.createInput(platform, () => root, () => canvas);

  let forceLayout = true;
  let forcePaint = true;
  // UI 图层重画标记：背景图解码完成、refresh、resize 会改 UI 像素但树不一定脏。
  let forceUi = true;
  // 计数器给 tools/frame-budget.mjs：这条门要能区分「重排」与「重绘」，
  // 否则看不到「每帧全量重排」这种病（曾经空闲帧 43ms、一次点击触发 7 帧）。
  let layouts = 0;
  let paints = 0;
  let lastFrame = null;

  // 4.5) 背景图纹理接线：renderer.drawBackgrounds() 只按 url 查表，线上必须先把图解码好。
  // 解码完成只请求一次重绘（forcePaint），不强制重排，layouts 不会因纹理注册持续增长。
  const backgroundImages = createBackgroundImageRegistry({
    renderer,
    readStyle: styleOfNode,
    onTextureReady: () => { forcePaint = true; forceUi = true; }
  });
  // 首屏各扫一遍：编译树（HTML 内联 url）与活树（级联结果，含 CSS 规则里的 url），URL 去重。
  backgroundImages.scan(compiled.root, (node) => (node && node.style) || {});
  backgroundImages.scan(root);

  const frame = (now) => {
    const frameStart = performance.now();
    // Web Animations 用绝对时间推进，必须在 dirty 判断之前：tick 只标 paint，
    // 不标 layout；同一帧里据此重新收集清单并出图，避免慢一帧。
    compat.tickAnimations(now);
    const afterTick = performance.now();
    // isDirty 是整棵树的一次遍历：每帧只算一次，结果给背景图扫描、重排与绘制复用。
    const treeDirty = compat.isDirty(root);
    const afterDirty = performance.now();
    let afterScan = afterDirty;
    const dirty = forcePaint || treeDirty;
    if (dirty) {
      // [背景图] 独立接入点：增量注册运行时新增/变化的 backgroundImage（入槽图标、park-slot）。
      // 只在树真的脏时扫：canvas 每帧在动的帧不该再走一遍全树。
      if (treeDirty) backgroundImages.scanDirty(root);
      afterScan = performance.now();
      // 只有排版脏才重排：markDirty 会把标记一路传播到祖先，所以 root 的标志就是
      // 整棵树的聚合标志。纯重绘（hover 变色、画布内容更新）以前也要付一次
      // 整棵树的 JSON 往返 + wasm 排版，那是白花的钱。
      const layoutDirty = forceLayout || Boolean(root.dirty && root.dirty.layout);
      let layoutStart = 0;
      if (layoutDirty) {
        layoutStart = performance.now();
        runPendingLayout(forceLayout);
        forceLayout = false;
        layouts += 1;
      }
      const paintStart = performance.now();
      const paintFlags = globalThis.__typoraPaintFlags || {};
      renderer.gpuBegin();
      lastFrame = scene.paint(root, {
        background,
        skipText: paintFlags.skipText === true,
        skipBoxes: paintFlags.skipBoxes === true,
        redrawUi: forceUi,
        treeDirty,
        layoutDirty,
        layoutScopes: lastLayoutScopes
      });
      renderer.gpuEnd();
      // 诊断字段：tools/frame-budget 与性能排查用，不影响绘制。
      lastFrame.layoutMs = layoutStart ? +(paintStart - layoutStart).toFixed(2) : 0;
      lastFrame.paintMs = +(performance.now() - paintStart).toFixed(2);
      lastFrame.gpuMs = +renderer.gpuMs.toFixed(2);
      lastFrame.frameMs = +(performance.now() - frameStart).toFixed(2);
      lastFrame.tickMs = +(afterTick - frameStart).toFixed(2);
      lastFrame.dirtyMs = +(afterDirty - afterTick).toFixed(2);
      lastFrame.scanMs = +(afterScan - afterDirty).toFixed(2);
      lastFrame.syncLayoutMs = lastSyncLayout ? lastSyncLayout.ms : 0;
      lastFrame.syncScopes = lastSyncLayout ? lastSyncLayout.scopes : 0;
      lastSyncLayout = null;
      lastLayoutScopes = null;
      forceUi = false;
      paints += 1;
      // 画布内容由外部动画驱动：下一帧继续画，但**不**重排。
      forcePaint = lastFrame.dynamic === true;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // 窗口尺寸变化：视口是布局与绘制的共同输入，重排一次并重建 GL 资源。
  // 少了它，页面只在首次加载的尺寸下正确（内嵌 iframe 拉伸、窗口拖拽、旋转都会错位）。
  let resizeQueued = false;
  const applyResize = () => {
    resizeQueued = false;
    const next = liveSize();
    if (next.width === viewport.width && next.height === viewport.height) return;
    viewport.width = next.width;
    viewport.height = next.height;
    canvas.width = next.width;
    canvas.height = next.height;
    canvas.style.width = next.width + "px";
    canvas.style.height = next.height + "px";
    renderer = createRectRenderer(gl, viewport.width, viewport.height);
    scene = createScenePainter({
      renderer, viewport, styleOf: sceneStyleOf, svgStyleText,
      transformMatrix: compat.transformMatrix, transformOrigin: compat.transformOrigin
    });
    // 新 renderer 的 backgroundImages 是空表：把已解码的整表回填回去（纹理仍在同一个 gl 上下文）。
    backgroundImages.attachRenderer(renderer);
    forceLayout = true;
    forcePaint = true;
  };
  window.addEventListener("resize", () => {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(applyResize);
  });

  // 5) 跑游戏脚本：原版 bundle 在 shadow 掉 DOM 全局的函数作用域里执行。
  const app = {
    engine: "typora",
    mode: "gl2-page",
    canvas, gl, get renderer() { return renderer; }, root, dom: booted.dom, platform, input,
    viewport, compiled, backgroundImages,
    refresh() { forceLayout = true; forcePaint = true; forceUi = true; },
    resize: applyResize,
    get lastFrame() { return lastFrame; },
    get stats() { return { layouts, paints }; }
  };
  globalThis.__typora = app;

  const scope = { ...booted.dom.globals, window: booted.dom.window, document: booted.dom.document };
  const names = Object.keys(scope).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
  const source = await scriptPromise;
  try {
    if (runGame) {
      await runGame(scope);
    } else {
      // 网页版兜底：普通 Function（不用 AsyncFunction，SWC 转译后取不到真 AsyncFunction；
      // 构造不用 spread-new，转译 _construct 在小游戏 JSVM 返回对象）。游戏 bundle
      // 是 IIFE、无顶层 await，同步构造等价。小游戏真机走上面的 runGame 静态入口。
      const run = new Function(names.join(","), source);
      await run(...names.map((name) => scope[name]));
    }
  } catch (error) {
    globalThis.__typoraError = error;
    // 堆栈打全：devtools 控制台对 Error 对象只显示前几帧，字符串才能看到脚本内行号。
    console.error("[typora-wx] 游戏脚本异常 (" + (error && error.name) + ")", error && error.stack ? String(error.stack) : String(error));
    throw error;
  }
  // 首击预热：小画布图标第一次 toDataURL 会同时付 getImageData、PNG 编码的
  // JIT 与图像解码的初始化成本（羊了个羊首张牌实测 ~4ms，稳定后 <0.5ms）。
  // 开局后找一个空闲时隙用同尺寸画布走一遍完整回路，把这段一次性成本
  // 从“第一次点牌”挪到玩家还在看菜单的时候。失败不影响游戏。
  setTimeout(() => {
    try {
      const doc = booted.dom.document;
      const canvas = doc.createElement('canvas');
      canvas.width = 96;
      canvas.height = 96;
      const context = canvas.getContext('2d');
      context.fillStyle = '#fffef9';
      context.fillRect(0, 0, 96, 96);
      const url = canvas.toDataURL('image/png');
      canvas.toDataURL('image/png');
      const globals = booted.dom.globals || {};
      const ImageCtor = globals.Image || (booted.dom.window && booted.dom.window.Image);
      if (ImageCtor && url) {
        const image = new ImageCtor();
        image.src = url;
        if (typeof image.decode === 'function') {
          const decoded = image.decode();
          if (decoded && typeof decoded.catch === 'function') decoded.catch(() => {});
        }
      }
      // 预热纹理上传：完整的“解码 → texImage2D”回合同样只在首张牌时走一次。
      if (url && platform && typeof platform.loadImage === 'function' && renderer) {
        Promise.resolve(platform.loadImage(url)).then((result) => {
          if (!result || !result.image) return;
          const texture = renderer.createTexture(result.image);
          if (texture) renderer.deleteTexture(texture);
        }).catch(() => {});
      }
      // 预热 WAAPI：首张牌第一次 Element.animate 要解析数组关键帧、offset、
      // cubic-bezier 和 transform 插值。用同样的形状跑一次再取消。
      const probe = doc.createElement('div');
      probe.style.cssText = 'position:fixed;left:-1000px;top:-1000px;width:1px;height:1px';
      (doc.body || app.root).appendChild(probe);
      const animation = probe.animate([
        { transform: 'translate(0px, 0px) scale(1) rotate(0deg)', opacity: 1 },
        { transform: 'translate(10px, -10px) scale(1.1) rotate(10deg)', opacity: 1, offset: 0.5 },
        { transform: 'translate(20px, 20px) scale(0.6) rotate(0deg)', opacity: 0.9 }
      ], { duration: 340, easing: 'cubic-bezier(.3,.72,.26,1)', fill: 'forwards' });
      if (animation) animation.cancel();
      probe.remove();
      if (app.root && typeof app.root.getBoundingClientRect === 'function') {
        app.root.getBoundingClientRect();
      }
    } catch {
      // 预热是纯优化：没有 2D 画布/图片/动画能力的宿主直接跳过。
    }
  }, 180);
  return app;
}

export default startTypora;
