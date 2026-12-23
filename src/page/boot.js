/**
 * typora 的游戏运行时（页面侧）。
 *
 * 分工：
 *   编译产物 + DOM shim + 级联 + 事件  ← 兼容层（typora/compat/src，平台无关，typora 不重写）
 *   布局                              ← typora 的 Rust 内核（wasm）
 *   绘制                              ← typora 的 WebGL2 渲染器（src/gl/renderer.js）
 *
 * 与 canvas2d 宿主不同：这里没有离屏 2D 画布，UI 直接由 GL2 画到屏幕画布上；
 * 游戏自己的 <canvas>（three 的 #stage）每帧当纹理叠进去。
 */
import { createRustBackend } from "../layout/rust-backend.js";
import { createWasmKernel } from "../layout/wasm-kernel.js";
import { createTextRegistry, styleCompactKeyOf, viewportBitsOf } from "../layout/text-registry.js";
import { createTextBatchScheduler } from "../layout/text-batch.js";
import { createTextMeasure } from "../text/measure.js";
import { createRectRenderer, createDeferredRectRenderer, kickRendererPrograms } from "../gl/renderer.js";
import { createGLContext, wantsGL1 } from "../gl/context.js";
import { createScenePainter } from "./scene.js";
import { svgStyleTextOf } from "./svg-markup.js";
import { cssStyleOf, createViewportStyleCache } from "./css.js";
import { createWxPrebakeFetchImpl } from "./wx-prebake-loader.js";
import { buildRequest, resolveViewportUnits } from "../layout/rust-backend.js";
import { parseColor } from "../background.js";
import { createBackgroundImageRegistry } from "./background-images.js";
import { inflateGzip } from "./inflate.js";
import { decodeUtf8 } from "./wx-globals.js";
import { createGameScriptRunner } from "./script-runner.js";
import { createPrewarm } from "./prewarm.js";

/**
 * R1：把 layoutPlan 结果折叠为 v2 Delta 局部刷新可用的外围 scope 根。
 * v2 observer delta 是一次完整 observer 增量布局，不是按 local 逐块调用；因此只用
 * subtrees 和 locals[].fallback（layoutPlan 的 scopedAncestorOf 外围盒），不取更窄的 local.node。
 * 回退开关 __typoraDisableV2DeltaScopedRefresh=true 时返回 null，调用方完全保留现状 fullCollect 行为。
 */
export function deriveV2DeltaLayoutScopes(root, plan) {
  if (globalThis.__typoraDisableV2DeltaScopedRefresh === true) return null;
  if (!plan || plan.full === true) return null;
  const scopes = [];
  const seen = new Set();
  const add = (node) => {
    if (!node || node === root || seen.has(node)) return;
    seen.add(node);
    scopes.push(node);
  };
  for (const subtree of plan.subtrees || []) add(subtree);
  for (const local of plan.locals || []) if (local) add(local.fallback);
  return scopes.length ? scopes : null;
}

/**
 * R1：为 v2 observer delta 帧求外围 scope（返回 { scopes, skipRootSource } 或 null）。
 * 开关 __typoraDisableV2DeltaScopedRefresh=true 时不调用 layoutPlan，直接返回 null，
 * 调用方完全保留现状 fullCollect 路径。
 * - layoutPlan 在没有任何可定位 layout 源时也会判 full（纯样式/文本 observer 记录）：
 *   给 scene 一个空 scope 集 + 守卫逐项确认几何/DOM/display/visibility 未变；
 * - root 的 dirty.layout 可能只是子树聚合脏，而 root 同时是 class/style 绘制源：临时摘掉
 *   root 的 layout 标记向 layoutPlan 再求一次真实 scope；root 自身变化由 scene 守卫复核。
 */
export function planV2DeltaLayoutScopes(root, viewport, layoutPlan) {
  if (globalThis.__typoraDisableV2DeltaScopedRefresh === true) return null;
  if (typeof layoutPlan !== 'function') return null;
  let deltaPlan = layoutPlan(root, viewport);
  let deltaStyleOnly = false;
  let skipRootSource = false;
  if (deltaPlan && deltaPlan.full === true
    && (!deltaPlan.sources || deltaPlan.sources.length === 0)) {
    deltaStyleOnly = true;
    skipRootSource = true;
  } else if (deltaPlan && deltaPlan.full === true
    && root.dirty && root.dirty.layout && root._paintSource) {
    const savedRootLayoutDirty = root.dirty.layout;
    root.dirty.layout = false;
    let refinedPlan = null;
    try { refinedPlan = layoutPlan(root, viewport); } finally { root.dirty.layout = savedRootLayoutDirty; }
    if (refinedPlan && refinedPlan.full === false) {
      deltaPlan = refinedPlan;
      skipRootSource = true;
    } else if (refinedPlan && refinedPlan.full === true
      && (!refinedPlan.sources || refinedPlan.sources.length === 0)) {
      deltaStyleOnly = true;
      skipRootSource = true;
    }
  }
  const scopes = deltaStyleOnly ? [] : deriveV2DeltaLayoutScopes(root, deltaPlan);
  if (!Array.isArray(scopes)) return null;
  return { scopes, skipRootSource };
}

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

/**
 * 预热清单预取（B15）：与游戏资源并行、异步不阻塞启动；返回值永不 reject。
 * - warmManifestUrl 为 null/falsy（构建期无清单）：不发请求，由预热器按 manifest-unavailable 静默跳过；
 * - HTTP 404：可选清单缺失，返回 null（manifest-unavailable）；
 * - 网络错误 / 非 404 状态 / 同步异常：返回 { manifestError } 供预热器记录为 manifest-error（不 console、不阻断启动）。
 */
export function prefetchWarmManifest(warmManifestUrl, fetchImpl = (typeof fetch === "function" ? fetch : null)) {
  const failure = (error) => ({ manifestError: String(error && error.message ? error.message : error || "manifest-error") });
  if (!warmManifestUrl) return Promise.resolve(null);
  if (typeof fetchImpl !== "function") return null;
  try {
    return fetchImpl(resolveAgainstBase(warmManifestUrl), { cache: "default" })
      .then((response) => {
        if (response && response.ok) return response.text();
        if (response && response.status === 404) return null;
        return failure("warm-manifest HTTP " + (response && response.status != null ? response.status : "unknown"));
      })
      .catch(failure);
  } catch (error) {
    return Promise.resolve(failure(error));
  }
}

/**
 * P0①b 逻辑 DPR 取值：与 computeRenderScale 的平台 DPR 源同源但不做 renderScale 的 cap：
 * providedPlatform.getSystemInfoSync().pixelRatio（有限且 >0）→ window.devicePixelRatio → globalThis.devicePixelRatio → 1。
 */
export function resolveLogicalDpr(providedPlatform = null, env = null) {
  try {
    if (providedPlatform && typeof providedPlatform.getSystemInfoSync === "function") {
      const info = providedPlatform.getSystemInfoSync();
      const p = Number(info && info.pixelRatio);
      if (Number.isFinite(p) && p > 0) return p;
    }
  } catch { /* 平台信息不可用时继续回退 */ }
  const win = env && typeof env === "object" ? env : (typeof window !== "undefined" ? window : null);
  try {
    const w = win && win.devicePixelRatio != null ? Number(win.devicePixelRatio) : NaN;
    if (Number.isFinite(w) && w > 0) return w;
  } catch { /* window.devicePixelRatio 不可读时继续回退 */ }
  try {
    const g = Number(globalThis.devicePixelRatio);
    if (Number.isFinite(g) && g > 0) return g;
  } catch { /* globalThis.devicePixelRatio 不可读时按 1 */ }
  return 1;
}

const isValidRenderScaleCap = (v) => typeof v === "number" && Number.isFinite(v) && v > 1 && v <= 4;
const isValidRenderPixelBudget = (v) => typeof v === "number" && Number.isFinite(v) && v >= 500000;

/**
 * RSCALE-1 渲染倍率配置上限解析（纯函数）：options 字段优先于 globalThis 实验注入，非法值（NaN/Infinity/越界）忽略并回默认。
 * maxRenderScale 合法区间 (1, 4]，默认 2；maxPixels 合法区间 [500000, +∞)，默认 2200000（2026-12-14 9823850 真机帧率优先设定）。
 */
export function resolveRenderScaleLimits(options = {}, env = globalThis) {
  const opts = options && typeof options === "object" ? options : {};
  const g = env && typeof env === "object" ? env : {};
  let maxRenderScale = 2;
  if (isValidRenderScaleCap(opts.maxRenderScale)) maxRenderScale = opts.maxRenderScale;
  else if (isValidRenderScaleCap(g.__typoraRenderScaleMax)) maxRenderScale = g.__typoraRenderScaleMax;
  let maxPixels = 2200000;
  if (isValidRenderPixelBudget(opts.maxRenderPixels)) maxPixels = opts.maxRenderPixels;
  else if (isValidRenderPixelBudget(g.__typoraRenderMaxPixels)) maxPixels = g.__typoraRenderMaxPixels;
  return { maxRenderScale, maxPixels };
}

/**
 * RSCALE-1 渲染超采样倍率（纯函数）：默认上限 2x、总像素预算 220 万（2026-12-14 commit 9823850 真机帧率优先设定）；
 * maxRenderScale / maxPixels / dprCap 参数仅供实验与真机对比覆盖；未传配置参数时与旧闭包公式逐位等价（dprCap 仅往下 Math.min 压）。
 */
export function computeRenderScaleFor({ dpr, width, height, maxRenderScale = 2, maxPixels = 2200000, dprCap = 0 }) {
  let s = Math.min(maxRenderScale, Math.max(1, dpr));
  if (dprCap > 0) s = Math.min(s, dprCap);
  while (s > 1 && width * s * (height * s) > maxPixels) s *= 0.9;
  return s;
}

/**
 * P0①b applyResize 计划（纯函数）：
 * enabled=false（__typoraDisableBootDprSync=true）时逐字节回基线：只比宽高、不更新 dpr、setViewport 不含 pixelRatio；
 * enabled=true 时宽高或逻辑 DPR 任一变化即应用，dpr 缺省按 1 归一比较。
 */
export function computeResizePlan(currentViewport, nextSize, nextDpr, enabled = true) {
  const current = currentViewport && typeof currentViewport === "object" ? currentViewport : {};
  const next = nextSize && typeof nextSize === "object" ? nextSize : {};
  const curRaw = Number(current.dpr);
  const curDpr = Number.isFinite(curRaw) && curRaw > 0 ? curRaw : 1;
  const nextRaw = Number(nextDpr);
  const resolvedNextDpr = Number.isFinite(nextRaw) && nextRaw > 0 ? nextRaw : 1;
  const sizeUnchanged = next.width === current.width && next.height === current.height;
  if (!enabled) {
    if (sizeUnchanged) return { apply: false, updateDpr: false, dpr: undefined, setViewportPayload: null };
    return {
      apply: true,
      updateDpr: false,
      dpr: undefined,
      setViewportPayload: { width: next.width, height: next.height },
    };
  }
  if (sizeUnchanged && resolvedNextDpr === curDpr) {
    return { apply: false, updateDpr: false, dpr: curDpr, setViewportPayload: null };
  }
  return {
    apply: true,
    updateDpr: true,
    dpr: resolvedNextDpr,
    setViewportPayload: { width: next.width, height: next.height, pixelRatio: resolvedNextDpr },
  };
}

/**
 * P0①b (resolution: <dpr>dppx) MediaQueryList 监听：跨显示器移动/页面缩放导致 DPR 变化时触发 onChange，
 * 并重挂新 dpr 的 MQL。兼容 addEventListener/removeEventListener 与旧 addListener/removeListener。
 */
export function bindResolutionWatcher(options = {}) {
  const targetWin = options.win !== undefined ? options.win : (typeof window !== "undefined" ? window : null);
  const enabled = options.enabled !== false;
  const getDpr = typeof options.getDpr === "function" ? options.getDpr : () => 1;
  const onChange = typeof options.onChange === "function" ? options.onChange : null;
  let mql = null;
  let listener = null;
  let disposed = false;
  const detach = () => {
    if (!mql || !listener) { mql = null; listener = null; return; }
    const target = mql;
    const fn = listener;
    mql = null;
    listener = null;
    try {
      if (typeof target.removeEventListener === "function") target.removeEventListener("change", fn);
      else if (typeof target.removeListener === "function") target.removeListener(fn);
    } catch { /* ignore */ }
  };
  const attach = () => {
    detach();
    if (disposed || !enabled || !targetWin || typeof targetWin.matchMedia !== "function") return;
    let nextMql = null;
    try { nextMql = targetWin.matchMedia("(resolution: " + Number(getDpr()) + "dppx)"); } catch { return; }
    if (!nextMql) return;
    const onMqlChange = () => {
      if (disposed) return;
      attach();
      if (onChange) onChange();
    };
    mql = nextMql;
    listener = onMqlChange;
    try {
      if (typeof mql.addEventListener === "function") mql.addEventListener("change", onMqlChange);
      else if (typeof mql.addListener === "function") mql.addListener(onMqlChange);
    } catch { /* ignore */ }
  };
  attach();
  return {
    refresh: attach,
    dispose() { disposed = true; detach(); },
    get active() { return !disposed && mql != null && listener != null; },
    get media() { return mql ? mql.media : null; },
  };
}

/**
 * 微信包内的 compiled.json 是词典编码格式（build-wx 生成）：对象键换成
 * 字母前缀短码、重复长字符串换成标记对象，boot 读取时还原成普通结构。
 * 网页版仍是明文 JSON，检测不到标记就原样返回。
 */
function decodeCompiled(doc) {
  if (!doc || doc.__typora_compiled_dict__ !== 1 || !Array.isArray(doc.keys) || !doc.data || typeof doc.data !== 'object') return doc;
  const keys = doc.keys;
  const strings = Array.isArray(doc.strings) ? doc.strings : [];
  const mark = typeof doc.m === 'string' && doc.m ? doc.m : '$';
  const walk = (value) => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const ownKeys = Object.keys(value);
      if (ownKeys.length === 1 && ownKeys[0] === mark && typeof value[mark] === 'number') {
        const text = strings[value[mark]];
        if (typeof text === 'string') return text;
      }
      const out = {};
      for (const key of ownKeys) {
        let decodedKey = key;
        if (key.charCodeAt(0) === 95) { // '_' + base36 码
          const index = parseInt(key.slice(1), 36);
          if (Number.isInteger(index) && typeof keys[index] === 'string') decodedKey = keys[index];
        }
        out[decodedKey] = walk(value[key]);
      }
      return out;
    }
    return value;
  };
  return walk(doc.data);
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
      baseLayoutStyleOf: m.baseLayoutStyleOf,
      firstLineStyleOf: m.firstLineStyleOf,
      rootFontSizeOf: m.rootFontSizeOf,
      resolvedFontPxOf: m.resolvedFontPxOf,
      mediaViewportOf: m.mediaViewportOf,
      setContainerSize: m.setContainerSize,
      setTextWidthHook: m.setTextWidthHook,
      clearLayoutSources: m.clearLayoutSources,
      takePaintSources: m.takePaintSources,
      peekPaintSources: m.peekPaintSources,
      clearDirtyNodes: m.clearDirtyNodes,
      layoutVersion: m.layoutVersion,
      layoutPlan: m.layoutPlan,
      TreeMutationObserver: m.TreeMutationObserver,
      takeInvalidations: m.takeInvalidations,
      pendingInvalidationCount: m.pendingInvalidationCount,
      recordViewportInvalidation: m.recordViewportInvalidation,
      createInput: m.createInput,
      transformMatrix: m.transformMatrix,
      transformOrigin: m.transformOrigin,
      tickAnimations: m.tickAnimations,
      clearMeasureCache: m.clearMeasureCache,
      invalidateMeasureCache: m.invalidateMeasureCache,

    };
  }
  const [bootModule, platformModule, layoutModule, hostModule, dirtyModule, treeModule, eventModule, transformModule, animationModule, textModule] = await Promise.all([
    import(at + "/boot.js"),
    import(at + "/platform/browser.js"),
    import(at + "/layout/index.js"),
    import(at + "/ui/layout-host.js"),
    import(at + "/ui/painter.js"),
    import(at + "/ui/tree.js"),
    import(at + "/ui/events.js"),
    import(at + "/css/transform.js"),
    import(at + "/ui/animation.js"),
    import(at + "/ui/text.js")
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
    baseLayoutStyleOf: treeModule.baseLayoutStyleOf,
    firstLineStyleOf: treeModule.firstLineStyleOf,
    rootFontSizeOf: treeModule.rootFontSizeOf,
    resolvedFontPxOf: treeModule.resolvedFontPxOf,
    mediaViewportOf: treeModule.mediaViewportOf,
    setContainerSize: treeModule.setContainerSize,
    setTextWidthHook: treeModule.setTextWidthHook,
    clearLayoutSources: treeModule.clearLayoutSources,
    takePaintSources: treeModule.takePaintSources,
    peekPaintSources: treeModule.peekPaintSources,
    clearDirtyNodes: treeModule.clearDirtyNodes,
    layoutVersion: treeModule.layoutVersion,
    layoutPlan: treeModule.layoutPlan,
    TreeMutationObserver: treeModule.TreeMutationObserver,
    takeInvalidations: treeModule.takeInvalidations,
    pendingInvalidationCount: treeModule.pendingInvalidationCount,
    recordViewportInvalidation: treeModule.recordViewportInvalidation,
    createInput: eventModule.createInput,
    transformMatrix: transformModule.transformMatrix,
    transformOrigin: transformModule.transformOrigin,
    tickAnimations: animationModule.tickAnimations,
    clearMeasureCache: textModule.clearMeasureCache,
    invalidateMeasureCache: textModule.invalidateMeasureCache,

  };
}

/**
 * B18 A0：把 templateVariants 的文本槽 overrides 应用到完整模板根的克隆。
 * 文本槽按非空白 text 节点前序计数（生成器与控制器同语义）；targetRootIndex 为元素前序下标。
 */
export function applyTemplateVariantOverrides(root, targetRootIndex, overrides) {
  let elemIndex = 0;
  let inside = false;
  let textSlot = 0;
  const cloneNode = (node) => {
    if (!node || typeof node !== "object") return node;
    if (node.kind === "text") {
      const original = String(node.text == null ? "" : node.text);
      if (inside && original.trim() !== "") {
        const key = String(textSlot);
        textSlot += 1;
        if (overrides && Object.prototype.hasOwnProperty.call(overrides, key)) {
          return { ...node, text: String(overrides[key]) };
        }
      }
      return { ...node };
    }
    if (node.kind === "element" && node.node) {
      return { ...node, node: cloneNode(node.node) };
    }
    const myIndex = elemIndex;
    elemIndex += 1;
    const isTarget = myIndex === targetRootIndex;
    if (isTarget) { inside = true; textSlot = 0; }
    const out = { ...node };
    if (Array.isArray(node.content)) out.content = node.content.map((part) => cloneNode(part));
    if (isTarget) { inside = false; }
    return out;
  };
  return cloneNode(root);
}

/**
 * B18 Step2c C4：v2 prewarm P3 的模板 warm 真控制器（从 boot 闭包抽出以便单测）。
 * 只消费 manifest snapshot.template + stylesFor，构造纯数据树 → buildRequest/TextBatch →
 * kernel.warmTemplateFrame(独立 warm tree_key) → Reset；不读写 live DOM/UINode、不调用 applyBoxes。
 */
export function createV2TemplateWarmController(options = {}) {
  const measure = options.measure;
  const textBatch = options.textBatch || null;
  const kernel = options.kernel;
  const viewport = options.viewport || { width: 0, height: 0 };
  const getRootFontSize = typeof options.getRootFontSize === "function" ? options.getRootFontSize : () => 16;
  const platformName = String(options.platformName || "web");
  const getFontsReady = typeof options.getFontsReady === "function" ? options.getFontsReady : () => {
    try {
      const fonts = typeof document !== "undefined" && document.fonts ? document.fonts : null;
      return !fonts || fonts.status === "loaded";
    } catch { return true; }
  };
  const getPrewarmDisabled = typeof options.getPrewarmDisabled === "function" ? options.getPrewarmDisabled : () => globalThis.__typoraDisablePrewarm === true;
  const getTemplateDisabled = typeof options.getTemplateDisabled === "function" ? options.getTemplateDisabled : () => globalThis.__typoraDisableTemplateCache === true;
  const getHudTemplateVariantsDisabled = typeof options.getHudTemplateVariantsDisabled === "function"
    ? options.getHudTemplateVariantsDisabled : () => globalThis.__typoraDisableHudTemplateVariants === true;
  const getTextBatchDisabled = typeof options.getTextBatchDisabled === "function" ? options.getTextBatchDisabled : () => globalThis.__typoraDisableTextBatch === true;

  let warmSeq = 0;
  let warmGeneration = 0;
  let warmDisposed = false;
  const pendingTemplateWarm = [];
  const activeWarmCursors = new Set();
  // cancelled=经 cancelPendingTemplateWarm 取消的 pending 条数；dropped=累计丢弃（取消+重放时过期丢弃）条数。
  const pendingStats = { enqueued: 0, replayed: 0, dropped: 0, cancelled: 0, dropReasons: {} };

  // P0④ 回退开关 __typoraDisableWarmGenerationCancel=true：pending/replay/cursor 逐字节回基线语义。
  const generationModeEnabled = () => globalThis.__typoraDisableWarmGenerationCancel !== true;
  const metricsRevOf = () => {
    try {
      const n = Number(measure && typeof measure.getMetricsRev === "function" ? measure.getMetricsRev() : 0);
      return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
    } catch { return 0; }
  };
  const currentViewportKey = () => {
    if (typeof options.getViewportKey === "function") {
      try { return String(options.getViewportKey()); } catch { /* fallback */ }
    }
    const dpr = Number(viewport && viewport.dpr != null ? viewport.dpr : options.dpr) || 1;
    return viewportBitsOf(viewport) + ":dpr:" + String(dpr);
  };
  const isBootStopped = () => {
    if (typeof options.getBootStopped !== "function") return false;
    try { return options.getBootStopped() === true; } catch { return false; }
  };
  const isPrewarmAborted = () => {
    if (typeof options.getPrewarmStatus !== "function") return false;
    try {
      const status = options.getPrewarmStatus();
      return status === "aborted" || status === "disposed";
    } catch { return false; }
  };
  const recordDrop = (reason) => {
    pendingStats.dropped += 1;
    pendingStats.dropReasons[reason] = (pendingStats.dropReasons[reason] || 0) + 1;
  };
  const cancelActiveWarmCursors = (reason = "cancelled") => {
    const list = Array.from(activeWarmCursors);
    activeWarmCursors.clear();
    for (const cursor of list) {
      try { if (cursor && typeof cursor.cancel === "function") cursor.cancel(reason); } catch { /* ignore */ }
    }
    return list.length;
  };
  const cancelPendingTemplateWarm = (reason = "cancelled") => {
    const text = String(reason || "cancelled");
    warmGeneration += 1;
    const dropped = pendingTemplateWarm.length;
    pendingTemplateWarm.length = 0;
    pendingStats.cancelled += dropped;
    for (let i = 0; i < dropped; i += 1) recordDrop(text);
    const cursors = cancelActiveWarmCursors(text);
    return { cancelled: dropped, cursors, generation: warmGeneration };
  };
  const dispose = (reason = "disposed") => {
    warmDisposed = true;
    return cancelPendingTemplateWarm(reason);
  };

  const fontsReady = () => {
    try { return !!getFontsReady(); } catch { return true; }
  };

  const buildWarmTreeFromTemplate = (node, stylesFor) => {
    if (!node || typeof node !== "object") return null;
    if (node.kind === "text") {
      const text = String(node.text == null ? "" : node.text);
      return { nodeType: 3, tagName: "#text", tag: "#text", text, nodeValue: text, textContent: text, style: {}, children: [], childNodes: [] };
    }
    if (node.kind === "element" && node.node && Array.isArray(node.content) === false) {
      // 容错：允许外层包 {kind:'element', node:{...}} 的单层包装
      return buildWarmTreeFromTemplate({ ...node.node, kind: "element" }, stylesFor);
    }
    const resolved = node.styleRef != null && typeof stylesFor === "function" ? stylesFor(node.styleRef) : null;
    const raw = resolved && resolved.raw ? { ...resolved.raw } : {};
    const firstResolved = node.firstLineStyleRef != null && typeof stylesFor === "function" ? stylesFor(node.firstLineStyleRef) : null;
    const firstRaw = firstResolved && firstResolved.raw ? { ...firstResolved.raw } : null;
    const flags = node.flags && typeof node.flags === "object" ? node.flags : {};
    const kids = [];
    for (const part of Array.isArray(node.content) ? node.content : []) {
      if (!part) continue;
      if (part.kind === "text") {
        const text = String(part.text == null ? "" : part.text);
        if (!text) continue;
        kids.push({ nodeType: 3, tagName: "#text", tag: "#text", text, nodeValue: text, textContent: text, style: {}, children: [], childNodes: [] });
      } else if (part.kind === "element") {
        const child = buildWarmTreeFromTemplate(part.node || part, stylesFor);
        if (child) kids.push(child);
      }
    }
    const tag = String(node.tag || "div").toLowerCase();
    const intrinsic = Array.isArray(flags.intrinsic) && flags.intrinsic.length >= 2
      && Number(flags.intrinsic[0]) > 0 && Number(flags.intrinsic[1]) > 0
      ? { width: Number(flags.intrinsic[0]), height: Number(flags.intrinsic[1]) } : null;
    return {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      tag,
      style: raw,
      firstLineStyle: firstRaw,
      colSpan: Number.isFinite(Number(flags.colSpan)) ? Number(flags.colSpan) : 1,
      rowSpan: Number.isFinite(Number(flags.rowSpan)) ? Number(flags.rowSpan) : 1,
      intrinsicSize: intrinsic,
      transformContainingBlock: flags.transformCB === true,
      children: kids,
      childNodes: kids,
      _children: kids,
      text: "",
    };
  };

  const nowMs = () => (typeof performance !== "undefined" && performance && typeof performance.now === "function" ? performance.now() : Date.now());

  const buildWarmEntries = (rootTree, stylesFor, revBefore) => {
    const useBatch = !getTextBatchDisabled() && textBatch && typeof textBatch.createBatch === "function";
    const batch = useBatch ? textBatch.createBatch() : null;
    const request = buildRequest(rootTree, viewport, {
      rootFontSize: getRootFontSize(),
      measure: (style, text, node, opts) => measure.measure(cssStyleOf(style), text, node, opts),
      advances: (style, text, node, opts) => measure.advances(cssStyleOf(style), text, node, opts),
      styleOf: (node) => (node && node.style) || {},
      firstLineStyleOf: (node) => (node && node.firstLineStyle) || null,
      fullHiddenWalk: true,
      ...(batch ? { textBatch: batch, deferMeasures: true } : {}),
    });
    if (batch) batch.finalize();
    return { entries: Array.isArray(request.nodes) ? request.nodes : [], revBefore };
  };

  const runWarmFrame = (entries, templateMarks, warmKey, revBefore) => {
    const warm = kernel.warmTemplateFrame({
      treeKey: warmKey,
      viewport: { width: viewport.width, height: viewport.height },
      entries,
      templateMarks,
      disableTemplate: getTemplateDisabled(),
    });
    const reset = kernel.resetWarmTree ? kernel.resetWarmTree(warmKey, { width: viewport.width, height: viewport.height }) : null;
    if (measure.getMetricsRev() !== revBefore) return { skipped: "metrics-rev-changed" };
    return { warm, reset };
  };

  const makeDoneCursor = (result) => ({
    done: true,
    get result() { return result; },
    progress: { total: 0, warmed: 0, skipped: 0 },
    step() { return { done: true, result, processed: 0 }; },
    cancel() { return { done: true, result, processed: 0 }; },
  });

  // B18 P3：可恢复的模板 warm 游标（单 P3 item 内分批/让出；warmTemplateState 为同步排空包装）。
  // 预条件/基础静态 warm 在创建游标时同步完成；变体逐个经 step({maxVariants,maxMs}) 处理，
  // 支持跨 prewarm 分片恢复，不改 plan 条目数/763 口径。
  const createWarmTemplateCursor = (state, entries, stylesFor) => {
    if (generationModeEnabled() && (warmDisposed || isBootStopped())) return makeDoneCursor({ ok: false, skipped: "disposed" });
    if (!state || !state.template || !state.template.root) return makeDoneCursor({ ok: false, skipped: "no-template" });
    if (platformName === "wx") return makeDoneCursor({ ok: false, skipped: "wx" });
    if (getPrewarmDisabled()) return makeDoneCursor({ ok: false, skipped: "disabled-prewarm" });
    if (getTemplateDisabled()) return makeDoneCursor({ ok: false, skipped: "disabled-template-cache" });
    if (!kernel || kernel.kernelV2Available !== true || typeof kernel.warmTemplateFrame !== "function") {
      return makeDoneCursor({ ok: false, skipped: "no-v2-kernel" });
    }
    const template = state.template;
    const marks = Array.isArray(template.marks) ? template.marks.slice(0, 64) : [];
    if (!marks.length) return makeDoneCursor({ ok: false, skipped: "no-template-marks" });
    const stateViewport = Array.isArray(state.viewport)
      ? { width: Number(state.viewport[0]), height: Number(state.viewport[1]) }
      : (state.viewport && typeof state.viewport === "object" ? state.viewport : null);
    if (stateViewport && (viewportBitsOf(stateViewport) !== viewportBitsOf(viewport))) {
      return makeDoneCursor({ ok: false, skipped: "viewport-mismatch" });
    }
    if (!fontsReady()) {
      if (generationModeEnabled() && (warmDisposed || isBootStopped() || isPrewarmAborted())) {
        const why = warmDisposed || isBootStopped() ? "disposed" : "prewarm-aborted";
        return makeDoneCursor({ ok: false, skipped: why });
      }
      try {
        const record = generationModeEnabled()
          ? { state, entries, stylesFor, generation: warmGeneration, metricsRev: metricsRevOf(), viewportBits: currentViewportKey() }
          : { state, entries, stylesFor };
        pendingTemplateWarm.push(record);
        pendingStats.enqueued += 1;
      } catch { /* ignore */ }
      return makeDoneCursor({ ok: false, skipped: "fonts-not-ready", pending: true });
    }
    try {
      const cursorGeneration = warmGeneration;
      const cursorViewportKey = currentViewportKey();
      const rootTree = buildWarmTreeFromTemplate(template.root, stylesFor);
      if (!rootTree) return makeDoneCursor({ ok: false, skipped: "bad-template-tree" });
      const revBefore = measure.getMetricsRev();
      const base = buildWarmEntries(rootTree, stylesFor, revBefore);
      const templateEntries = base.entries;
      const stateIndexRaw = Number(state.stateIndex);
      const stateIndex = Number.isFinite(stateIndexRaw) && stateIndexRaw >= 0
        ? Math.trunc(stateIndexRaw) : Math.max(0, (Number(state.templateId) || 1) - 1);
      const templateMarks = [];
      let ordinal = 0;
      for (const markIndexRaw of marks) {
        const markIndex = Number(markIndexRaw);
        if (!Number.isInteger(markIndex) || markIndex < 0 || markIndex >= templateEntries.length) continue;
        ordinal += 1;
        const templateId = stateIndex * 64 + ordinal;
        if (templateId <= 0) continue;
        templateMarks.push({ path: templateEntries[markIndex].path, templateId });
      }
      if (!templateMarks.length) return makeDoneCursor({ ok: false, skipped: "no-template-marks" });
      warmSeq += 1;
      const warmKey = "warm:" + warmSeq + ":" + String(state.id || "state") + ":" + String(state.templateId || 1);
      const baseRun = runWarmFrame(templateEntries, templateMarks, warmKey, revBefore);
      if (baseRun.skipped) return makeDoneCursor({ ok: false, skipped: baseRun.skipped });
      const { warm, reset } = baseRun;
      if (!warm || warm.ok !== true) {
        return makeDoneCursor({ ok: false, error: (warm && warm.error) || (warm ? ("kernel status " + warm.status) : "warmTemplateFrame failed") });
      }
      let warmNodes = templateEntries.length;
      let marksCount = templateMarks.length;
      let templateHits = Number(warm.templateHits) || 0;
      let templateMisses = Number(warm.templateMisses) || 0;
      let templateEntriesMax = Number(warm.templateEntries) || 0;
      let templateBytesMax = Number(warm.templateBytes) || 0;
      let resetOk = !!(reset && reset.ok === true);
      let resetEntries = reset ? Number(reset.templateEntries) || 0 : 0;
      let resetBytes = reset ? Number(reset.templateBytes) || 0 : 0;

      const wantVariants = !getHudTemplateVariantsDisabled()
        && state.templateVariants && typeof state.templateVariants === "object"
        && Array.isArray(state.templateVariants.classes) && state.templateVariants.classes.length > 0;
      if (!wantVariants) {
        return makeDoneCursor({
          ok: true, warmKey, warmNodes, marks: marksCount,
          templateHits, templateMisses, templateEntries: templateEntriesMax, templateBytes: templateBytesMax,
          resetOk, resetEntries, resetBytes,
        });
      }

      const classes = state.templateVariants.classes;
      const jobs = [];
      for (let ci = 0; ci < classes.length; ci += 1) {
        const cls = classes[ci];
        if (!cls || !Array.isArray(cls.variants)) continue;
        for (let vi = 0; vi < cls.variants.length; vi += 1) jobs.push({ ci, vi, cls, variant: cls.variants[vi] });
      }
      const budgetRaw = Number(state.budgetRemainingMs);
      const deadline = Number.isFinite(budgetRaw) && budgetRaw >= 0 ? nowMs() + budgetRaw : Infinity;
      let ji = 0;
      let variantsWarmed = 0;
      let variantsSkipped = 0;
      let variantsSkippedReason = "";
      const buildResult = () => ({
        ok: true, warmKey, warmNodes, marks: marksCount,
        templateHits, templateMisses, templateEntries: templateEntriesMax, templateBytes: templateBytesMax,
        resetOk, resetEntries, resetBytes,
        variantsTotal: jobs.length, variantsWarmed, variantsSkipped,
        ...(variantsSkippedReason ? { variantsSkippedReason } : {}),
      });
      if (!jobs.length) return makeDoneCursor(buildResult());

      // B18 完整303 P3 优化：复用同一份模板 DOM 树/样式对象引用（compactStyle WeakMap 可命中），
      // 每个变体只改目标类非空白文本槽并重建 entries；非标准槽回退到完整克隆路径。
      const domElementAt = (target) => {
        let idx = 0;
        let found = null;
        const walk = (node) => {
          if (!node || found || node.nodeType !== 1) return;
          const cur = idx;
          idx += 1;
          if (cur === target) { found = node; return; }
          for (const kid of (node._children || node.children || node.childNodes || [])) walk(kid);
        };
        walk(rootTree);
        return found;
      };
      let domElementCount = 0;
      const countDomElements = (node) => {
        if (!node || node.nodeType !== 1) return;
        domElementCount += 1;
        for (const kid of (node._children || node.children || node.childNodes || [])) countDomElements(kid);
      };
      countDomElements(rootTree);
      const domEntriesAligned = domElementCount === templateEntries.length;
      const collectSlotEntries = (rootEl, rootIndex) => {
        const out = [];
        let elemIdx = rootIndex - 1;
        const walk = (node) => {
          elemIdx += 1;
          const currentIndex = elemIdx;
          for (const kid of (node._children || node.children || node.childNodes || [])) {
            if (!kid) continue;
            if (kid.nodeType === 3 || kid.tagName === "#text" || kid.tag === "#text") {
              const text = String(kid.text != null ? kid.text : (kid.nodeValue != null ? kid.nodeValue : (kid.textContent != null ? kid.textContent : "")));
              if (text.trim() === "") continue;
              const baseEntry = templateEntries[currentIndex];
              const inline = baseEntry && baseEntry.inline;
              const supported = !!(baseEntry && baseEntry.tag === String(node.tag || "").toLowerCase()
                && baseEntry.text === text && Array.isArray(inline) && inline.length === 1 && inline[0] && inline[0].type === "text"
                && !baseEntry.firstLine && !node.firstLineStyle
                && !(node.style && Object.prototype.hasOwnProperty.call(node.style, "chWidth")));
              out.push({ textNode: kid, element: node, elementIndex: currentIndex, baseText: text, supported });
            } else if (kid.nodeType === 1) {
              walk(kid);
            }
          }
        };
        if (rootEl) walk(rootEl);
        return out;
      };
      const classSlotNodes = new Map();
      for (const cls of classes) {
        if (!cls || !Array.isArray(cls.variants) || !cls.variants.length) continue;
        if (classSlotNodes.has(cls)) continue;
        const rootIndexCheck = Number(cls.rootIndex);
        let nodes = [];
        if (Number.isInteger(rootIndexCheck) && rootIndexCheck >= 0) {
          const el = domElementAt(rootIndexCheck);
          if (el) nodes = collectSlotEntries(el, rootIndexCheck);
        }
        classSlotNodes.set(cls, nodes);
      }

      const measureWrapped = (style, text, node, opts) => measure.measure(cssStyleOf(style), text, node, opts);
      const advancesWrapped = (style, text, node, opts) => measure.advances(cssStyleOf(style), text, node, opts);
      const buildPatchedTextEntry = (slotItem, newText) => {
        const baseEntry = templateEntries[slotItem.elementIndex];
        const element = slotItem.element;
        const style = { ...baseEntry.style };
        delete style.chWidth;
        const text = String(newText);
        const inlineMetrics = measureWrapped(style, text, element, undefined);
        let inlineItem;
        if (text.trim() && inlineMetrics) {
          inlineItem = {
            type: "text",
            width: inlineMetrics.width,
            ascent: inlineMetrics.ascent,
            descent: inlineMetrics.descent,
            strutAscent: inlineMetrics.strutAscent || 0,
            ...(inlineMetrics.normalLineHeight ? { normalLineHeight: inlineMetrics.normalLineHeight } : {}),
            ...(inlineMetrics.normalLineHeight ? { naturalLineHeight: inlineMetrics.normalLineHeight } : {}),
            trimWidth: inlineMetrics.trimWidth == null ? inlineMetrics.width : inlineMetrics.trimWidth,
            ...(inlineMetrics.lineBoxHeight ? { lineAscent: inlineMetrics.lineAscent, lineBoxHeight: inlineMetrics.lineBoxHeight } : {}),
            text,
            textOffset: 0,
            advances: advancesWrapped(style, text, element, undefined),
          };
        } else {
          inlineItem = { type: "text", width: inlineMetrics ? inlineMetrics.spaceWidth || 0 : 0, trimWidth: 0, ascent: 0, descent: 0, text, textOffset: 0 };
        }
        const entry = { ...baseEntry, text, inline: [inlineItem] };
        const own = measureWrapped(style, text, element, undefined);
        if (own && text.trim()) entry.textMetrics = own; else delete entry.textMetrics;
        const font = measureWrapped(style, text.trim() ? text : null, element, undefined);
        if (font) {
          if (globalThis.__typoraDisableChLength !== true && Number.isFinite(font.chWidth) && font.chWidth > 0) {
            entry.style = { ...style, chWidth: font.chWidth + "px" };
          } else {
            entry.style = { ...style };
          }
          const rawLineHeight = style && style.lineHeight;
          const normalLineHeight = rawLineHeight == null || rawLineHeight === "" || String(rawLineHeight).trim().toLowerCase() === "normal";
          const primary = normalLineHeight ? measureWrapped(style, null, element, { sample: "Hg" }) : null;
          entry.fontMetrics = {
            ascent: font.ascent,
            descent: font.descent,
            strutAscent: font.strutAscent || 0,
            ...(font.normalLineHeight ? { normalLineHeight: font.normalLineHeight } : {}),
            ...(font.lineBoxHeight ? { lineAscent: font.lineAscent, lineBoxHeight: font.lineBoxHeight } : {}),
            ...(primary && primary.normalLineHeight ? { primaryNormalLineHeight: primary.normalLineHeight, primaryLineAscent: primary.lineAscent } : {}),
          };
        } else {
          delete entry.fontMetrics;
        }
        return entry;
      };

      const runJob = (job) => {
        const cls = job.cls;
        const rootIndex = Number(cls.rootIndex);
        const relMarks = Array.isArray(cls.marks) ? cls.marks : [];
        const variant = job.variant;
        if (!Number.isInteger(rootIndex) || rootIndex < 0 || !relMarks.length || !variant) {
          variantsSkipped += 1;
          return null;
        }
        const overrides = variant.overrides || {};
        const slotNodes = classSlotNodes.get(cls) || [];
        const overrideEntries = Object.entries(overrides);
        const slotKeysValid = overrideEntries.every(([slotKey]) => {
          const slotIdx = Number(slotKey);
          return Number.isInteger(slotIdx) && slotIdx >= 0 && slotIdx < slotNodes.length;
        });
        const canFastPath = domEntriesAligned && slotNodes.length > 0 && slotKeysValid && slotNodes.every((item) => item.supported);
        let variantEntries;
        if (canFastPath) {
          const patched = [];
          for (const [slotKey, value] of overrideEntries) {
            const item = slotNodes[Number(slotKey)];
            const newText = String(value);
            if (newText === item.baseText) continue;
            patched.push({ index: item.elementIndex, entry: buildPatchedTextEntry(item, newText) });
          }
          if (!patched.length) {
            variantEntries = templateEntries;
          } else {
            variantEntries = templateEntries.slice();
            for (const patch of patched) variantEntries[patch.index] = patch.entry;
          }
        } else {
          const variantTemplate = applyTemplateVariantOverrides(template.root, rootIndex, overrides);
          const variantRootTree = buildWarmTreeFromTemplate(variantTemplate, stylesFor);
          if (!variantRootTree) { variantsSkipped += 1; return null; }
          variantEntries = buildWarmEntries(variantRootTree, stylesFor, revBefore).entries;
        }
        const variantMarks = [];
        let markOrdinal = 0;
        for (const relMarkRaw of relMarks) {
          const relMark = Number(relMarkRaw);
          const fullMark = rootIndex + relMark;
          if (!Number.isInteger(relMark) || relMark < 0 || fullMark < 0 || fullMark >= variantEntries.length) continue;
          markOrdinal += 1;
          const templateId = (stateIndex + 1) * 4096 + job.ci * 1024 + job.vi * 64 + markOrdinal;
          if (templateId <= 0) continue;
          variantMarks.push({ path: variantEntries[fullMark].path, templateId });
        }
        if (!variantMarks.length) { variantsSkipped += 1; return null; }
        const variantKey = warmKey + ":variant:" + job.ci + ":" + job.vi;
        const variantRun = runWarmFrame(variantEntries, variantMarks, variantKey, revBefore);
        if (variantRun.skipped) return { ok: false, skipped: variantRun.skipped };
        if (!variantRun.warm || variantRun.warm.ok !== true) {
          const vw = variantRun.warm;
          return { ok: false, error: (vw && vw.error) || (vw ? ("kernel status " + vw.status) : "warmTemplateFrame failed") };
        }
        variantsWarmed += 1;
        templateHits += Number(variantRun.warm.templateHits) || 0;
        templateMisses += Number(variantRun.warm.templateMisses) || 0;
        templateEntriesMax = Math.max(templateEntriesMax, Number(variantRun.warm.templateEntries) || 0);
        templateBytesMax = Math.max(templateBytesMax, Number(variantRun.warm.templateBytes) || 0);
        warmNodes += variantEntries.length;
        marksCount += variantMarks.length;
        if (!(variantRun.reset && variantRun.reset.ok === true)) resetOk = false;
        resetEntries = Math.max(resetEntries, variantRun.reset ? Number(variantRun.reset.templateEntries) || 0 : 0);
        resetBytes = Math.max(resetBytes, variantRun.reset ? Number(variantRun.reset.templateBytes) || 0 : 0);
        return null;
      };

      const totalJobs = jobs.length;
      let done = false;
      let cancelled = false;
      let finalResult = null;
      const cancelCursor = (reason) => {
        const text = String(reason || "cancelled");
        if (!done) {
          done = true;
          cancelled = true;
          finalResult = { ok: false, skipped: text, cancelled: true };
          // 释放闭包持有的可变集合/子树/entries（即使 prewarm 私有 activeV2Cursor 尚未置 null）。
          jobs.length = 0;
          classSlotNodes.clear();
          if (Array.isArray(templateEntries)) templateEntries.length = 0;
          if (rootTree && Array.isArray(rootTree._children)) rootTree._children.length = 0;
          activeWarmCursors.delete(cursor);
        }
        return { done: true, result: finalResult, processed: 0 };
      };
      const cursor = {
        get done() { return done; },
        get cancelled() { return cancelled; },
        get result() { return done ? finalResult : null; },
        get progress() { return { total: totalJobs, warmed: variantsWarmed, skipped: variantsSkipped }; },
        cancel: cancelCursor,
        step(stepOptions = {}) {
          if (done) return { done: true, result: finalResult, processed: 0 };
          if (generationModeEnabled()) {
            if (warmDisposed || isBootStopped()) return cancelCursor("disposed");
            if (cursorGeneration !== warmGeneration || isPrewarmAborted()) return cancelCursor("cancelled");
            if (getPrewarmDisabled()) return cancelCursor("disabled-prewarm");
            if (getTemplateDisabled()) return cancelCursor("disabled-template-cache");
            if (metricsRevOf() !== Number(revBefore)) return cancelCursor("metrics-rev-changed");
            if (currentViewportKey() !== cursorViewportKey) return cancelCursor("viewport-mismatch");
          }
          try {
            const maxVariantsRaw = Number(stepOptions.maxVariants);
            const maxVariants = Number.isFinite(maxVariantsRaw) && maxVariantsRaw > 0 ? Math.floor(maxVariantsRaw) : Infinity;
            const maxMsRaw = Number(stepOptions.maxMs);
            const maxMs = Number.isFinite(maxMsRaw) && maxMsRaw > 0 ? maxMsRaw : 0;
            const stepStart = nowMs();
            let processed = 0;
            while (ji < jobs.length) {
              if (nowMs() >= deadline) {
                variantsSkipped = jobs.length - ji;
                variantsSkippedReason = "budget";
                ji = jobs.length;
                break;
              }
              const failure = runJob(jobs[ji]);
              ji += 1;
              processed += 1;
              if (failure) { finalResult = failure; done = true; break; }
              if (processed >= maxVariants) break;
              if (maxMs > 0 && nowMs() - stepStart >= maxMs) break;
            }
            if (!done && ji >= jobs.length) done = true;
            if (done && !finalResult) finalResult = buildResult();
            if (done) activeWarmCursors.delete(cursor);
            return { done, result: done ? finalResult : null, processed };
          } catch (error) {
            finalResult = { ok: false, error: String(error && error.message ? error.message : error) };
            done = true;
            activeWarmCursors.delete(cursor);
            return { done: true, result: finalResult, processed: 0 };
          }
        },
      };
      activeWarmCursors.add(cursor);
      return cursor;
    } catch (error) {
      return makeDoneCursor({ ok: false, error: String(error && error.message ? error.message : error) });
    }
  };

  const warmTemplateState = (state, entries, stylesFor) => {
    const cursor = createWarmTemplateCursor(state, entries, stylesFor);
    if (cursor.done) return cursor.result;
    let step = cursor.step({});
    while (step && step.done !== true) step = cursor.step({});
    return step && step.result ? step.result : cursor.result;
  };

  const replayPendingTemplateWarm = (normalized, meta, lastReason) => {
    const results = [];
    if (!pendingTemplateWarm.length || !fontsReady()) return results;
    const pending = pendingTemplateWarm.splice(0, pendingTemplateWarm.length);
    // 回退开关打开：基线行为（只检查 fontsReady，逐条重放并清空本批）。
    if (!generationModeEnabled()) {
      for (const item of pending) results.push(warmTemplateState(item.state, item.entries, item.stylesFor));
      return results;
    }
    const currentRev = metricsRevOf();
    const paramRev = normalized != null && Number.isFinite(Number(normalized)) ? Math.trunc(Number(normalized)) : currentRev;
    const currentVpKey = currentViewportKey();
    for (const item of pending) {
      let skip = "";
      if (warmDisposed || isBootStopped()) skip = "disposed";
      else if (getPrewarmDisabled()) skip = "disabled-prewarm";
      else if (getTemplateDisabled()) skip = "disabled-template-cache";
      else if (isPrewarmAborted()) skip = "prewarm-aborted";
      else if (!item || item.generation !== warmGeneration) skip = "generation-mismatch";
      else if (item.metricsRev !== currentRev || paramRev !== currentRev) skip = "metrics-rev-mismatch";
      else if (item.viewportBits !== currentVpKey) skip = "viewport-mismatch";
      else if (item.state && item.state.viewport != null) {
        const stVp = Array.isArray(item.state.viewport)
          ? { width: Number(item.state.viewport[0]), height: Number(item.state.viewport[1]) }
          : item.state.viewport;
        if (stVp && viewportBitsOf(stVp) !== viewportBitsOf(viewport)) skip = "viewport-mismatch";
      }
      if (skip) {
        recordDrop(skip);
        results.push({ ok: false, skipped: skip, stale: true });
        continue;
      }
      const res = warmTemplateState(item.state, item.entries, item.stylesFor);
      pendingStats.replayed += 1;
      results.push(res);
    }
    return results;
  };

  return {
    warmTemplateState,
    createWarmTemplateCursor,
    fontsReady,
    replayPendingTemplateWarm,
    cancelPendingTemplateWarm,
    cancelActiveWarmCursors,
    dispose,
    get generation() { return warmGeneration; },
    get activeCursorCount() { return activeWarmCursors.size; },
    get pendingStats() { return { ...pendingStats, dropReasons: { ...pendingStats.dropReasons } }; },
    get pendingTemplateWarm() { return pendingTemplateWarm.length; },
  };
}

/**
 * B18 Step2c C5：metricsRev / 字体失效闭环控制器（从 boot 闭包抽出以便单测）。
 * measure.onMetricsRevChange → TextRegistry.setMetricsRev + observer.bumpMetricsRev
 * + 置 fullRemeasure 标志（由 rust-backend consumeFullRemeasure 消费，同 tree_key/NodeId 发 Full）
 * + fonts-ready pending 模板重放钩子。
 */
export function createV2MetricsRevisionController(options = {}) {
  const measure = options.measure || null;
  const textRegistry = options.textRegistry || null;
  const treeObserver = options.treeObserver || null;
  const replayPendingTemplateWarm = typeof options.replayPendingTemplateWarm === "function"
    ? options.replayPendingTemplateWarm : null;
  const clearMeasureCache = typeof options.clearMeasureCache === "function" ? options.clearMeasureCache : null;
  const cancelPendingTemplateWarm = typeof options.cancelPendingTemplateWarm === "function" ? options.cancelPendingTemplateWarm : null;
  let pendingFullRemeasure = false;
  let metricsRev = 0;
  let lastReason = "";
  let changes = 0;
  let unsubscribe = null;
  const handle = (rev, meta) => {
    const number = Number(rev);
    const normalized = Number.isFinite(number) && number >= 0 ? Math.trunc(number) >>> 0 : 0;
    metricsRev = normalized;
    lastReason = meta && meta.reason != null ? String(meta.reason) : "";
    changes += 1;
    pendingFullRemeasure = true;
    try {
      if (textRegistry && typeof textRegistry.setMetricsRev === "function") {
        textRegistry.setMetricsRev(normalized, lastReason);
      }
    } catch { /* registry 失败不挡失效闭环 */ }
    try {
      if (treeObserver && typeof treeObserver.bumpMetricsRev === "function") {
        treeObserver.bumpMetricsRev(normalized);
      }
    } catch { /* 观测器可选 */ }
    // P0④：metricsRev/字体代次变化必须同步清 compat 旧 measureCache（text.js 键也含代次/metricsRev 双保险）。
    if (clearMeasureCache) {
      try { clearMeasureCache(); } catch { /* 清 compat 缓存失败不挡失效闭环 */ }
    }
    if (replayPendingTemplateWarm) {
      try { replayPendingTemplateWarm(normalized, meta, lastReason); } catch { /* 重放失败不挡布局 */ }
    }
    return normalized;
  };
  if (measure && typeof measure.onMetricsRevChange === "function") {
    try { unsubscribe = measure.onMetricsRevChange(handle); } catch { unsubscribe = null; }
  }
  if (measure && typeof measure.getMetricsRev === "function") {
    try {
      const initial = Number(measure.getMetricsRev());
      if (Number.isFinite(initial) && initial >= 0) metricsRev = Math.trunc(initial) >>> 0;
    } catch { /* ignore */ }
  }
  return {
    handle,
    consumeFullRemeasure() {
      if (!pendingFullRemeasure) return false;
      pendingFullRemeasure = false;
      return true;
    },
    get pendingFullRemeasure() { return pendingFullRemeasure; },
    get metricsRev() { return metricsRev; },
    get lastReason() { return lastReason; },
    get changes() { return changes; },
    dispose() {
      pendingFullRemeasure = false;
      if (cancelPendingTemplateWarm) {
        try { cancelPendingTemplateWarm("metrics-dispose"); } catch { /* ignore */ }
      }
      if (typeof unsubscribe === "function") {
        try { unsubscribe(); } catch { /* ignore */ }
      }
      unsubscribe = null;
    },
  };
}

export async function startTypora(options = {}) {
  const {
    compatBase, compatBundle = null, wasmUrl, compiledUrl = "./compiled.json", scriptUrl = "./game.iife.js", runGame = null,
    installGlobals = true,
    platform: providedPlatform = null,
    compat: providedCompat = null,
    path2D = null,
    bootToken = null,
    hideBootLoading = false,
    stickyBootLoading = false,
    warmManifestUrl = "./warm-manifest.json",
    maxRenderScale,
    maxRenderPixels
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
  const compiledPromise = (async () => {
    const response = await fetch(compiledUrl);
    if (/\.gz($|\?)/.test(compiledUrl)) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      const text = decodeUtf8(inflateGzip(bytes));
      return decodeCompiled(JSON.parse(text));
    }
    return decodeCompiled(await response.json());
  })();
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
  // P0①b：逻辑 DPR 写入共享 viewport（P0① viewportBitsOf/normalizeRequestViewport 与 P0② prewarm 键共用）。
  const dprSyncEnabled = () => globalThis.__typoraDisableBootDprSync !== true;
  const liveDpr = () => resolveLogicalDpr(providedPlatform);
  if (dprSyncEnabled()) viewport.dpr = liveDpr();
  // 物理分辨率超采样倍率：后备缓冲按真实 DPR 建，渲染器内部把像素面放大到物理尺寸
  // （逻辑坐标与着色器不变），真机上文字/图标不再被整屏放大拉糊。
  // 默认上限 2x、总像素预算 220 万（2026-12-14 commit 9823850 为保真机帧率从 3x/340 万下调的设定）；
  // options.maxRenderScale / options.maxRenderPixels 或 globalThis.__typoraRenderScaleMax / __typoraRenderMaxPixels 仅供实验/真机对比覆盖，默认不生效。
  const computeRenderScale = () => {
    let dpr = 0;
    try {
      const info = providedPlatform && typeof providedPlatform.getSystemInfoSync === 'function' ? providedPlatform.getSystemInfoSync() : null;
      dpr = Number(info && info.pixelRatio) || 0;
    } catch { /* 平台信息不可用时继续回退 */ }
    if (!(dpr > 0)) { try { dpr = Number(window.devicePixelRatio) || 1; } catch { dpr = 1; } }
    let dprCap = 0;
    try {
      dprCap = Number(globalThis.wx && wx.getStorageSync && wx.getStorageSync('__typora_dpr_cap')) || 0;
    } catch { /* 无存储时按真实 DPR */ }
    const limits = resolveRenderScaleLimits({ maxRenderScale, maxRenderPixels }, globalThis);
    return computeRenderScaleFor({
      dpr,
      width: viewport.width,
      height: viewport.height,
      maxRenderScale: limits.maxRenderScale,
      maxPixels: limits.maxPixels,
      dprCap,
    });
  };
  let renderScale = computeRenderScale();

  // 1) 屏幕画布：整页可见面就是它。
  // 有平台（小游戏）时走 platform.createCanvas 拿上屏画布：模拟器 realm 里宿主
  // document 赋值不生效（window.innerWidth 曾是 1、document.baseURI 为空），用
  // document.createElement 建的画布在隐藏宿主页上，合成结果永远上不了屏（实测）；
  // 真机 JSVM 无 document 时 wx-globals 的 doc 虽可装上，但平台画布语义一致、更稳妥。
  const viaPlatform = !!(providedPlatform && typeof providedPlatform.createCanvas === "function");
  // 直绘合成意图：平台支持直绘（wx）时，上下文须带深度缓冲（three 与 UI 共用同一
  // 上下文，three 的深度测试依赖它）；是否真正认领在游戏画布创建时由 compat 画布层判定。
  const directIntent = !!(providedPlatform && providedPlatform.directScreenCanvas === true);
  // 同进程多代 boot：上屏画布只能是进程内首张（wx.createCanvas 之后都是离屏），
  // 平台已缓存时直接复用（随后统一设尺寸），没有才走 createCanvas 首次创建。
  const reusableScreenCanvas = viaPlatform && typeof providedPlatform.getScreenCanvas === "function"
    ? providedPlatform.getScreenCanvas()
    : null;
  const canvas = viaPlatform
    ? (reusableScreenCanvas || providedPlatform.createCanvas(Math.max(1, Math.round(viewport.width)), Math.max(1, Math.round(viewport.height))))
    : document.createElement("canvas");
  if (!canvas.style) canvas.style = { width: "", height: "", display: "" };
  // 同尺寸时不重设：给 canvas.width 赋值即使同值也会清空画布（规范行为），同进程
  // 切换时上一代最后一帧（加载页）要靠它顶住到本代首帧呈现为止。
  const canvasW = Math.max(1, Math.round(viewport.width * renderScale));
  const canvasH = Math.max(1, Math.round(viewport.height * renderScale));
  if (canvas.width !== canvasW) canvas.width = canvasW;
  if (canvas.height !== canvasH) canvas.height = canvasH;
  canvas.style.width = viewport.width + "px";
  canvas.style.height = viewport.height + "px";
  canvas.style.display = "block";
  // 画布自己处理触摸（滚动容器由兼容层接管）：告诉浏览器不要把它当成页面滚动/
  // 缩放手势，否则 Chrome 会在拖动开始后发 pointercancel 抢走后续 pointermove。
  canvas.style.touchAction = "none";
  if (!viaPlatform) document.body.appendChild(canvas);
  // WebGL2 优先；微信小游戏等只有 WebGL1 的环境自动降级（MSAA/blit 由渲染器按能力关闭）。
  const { gl } = createGLContext(canvas, { forceGL1: wantsGL1(), depth: directIntent });
  if (!gl) throw new Error("[typora] WebGL 不可用");
  try {
    console.log('[typora-wx] gl halfFloat=' + !!gl.getExtension('EXT_color_buffer_float') + ' floatLinear=' + !!gl.getExtension('OES_texture_float_linear') + ' version=' + gl.getParameter(gl.VERSION));
  } catch { /* 扩展探测失败不挡启动 */ }
  // 启动早期先提交 eager shader 编译/link；实际等待与 location 查询延迟到首次绘制前，
  // 与兼容层启动、游戏脚本初始化、首屏布局重叠。没有并行编译扩展时保持旧同步路径，
  // 避免把 renderer 初始化整体推迟却无法隐藏编译等待。
  const canParallelShaderCompile = typeof gl.getExtension === 'function'
    && !!gl.getExtension('KHR_parallel_shader_compile');
  const deferredRendererEnabled = canParallelShaderCompile
    && globalThis.__typoraDisableDeferredRenderer !== true;
  if (deferredRendererEnabled) kickRendererPrograms(gl);

  // 2) 平台 + 兼容层启动：DOM shim、级联、canvas 节点。
  const platform = providedPlatform || compat.createBrowserPlatform({ win: window, doc: document });
  const booted = compat.boot({
    platform,
    compiled,
    installGlobals,
    viewport: { width: viewport.width, height: viewport.height }
  });
  const root = booted.root;

  // B15 预热 manifest 预取：与游戏资源并行、异步不阻塞启动；预热器消费同一 promise（避免首帧后
  // manifest 排在模型/纹理请求之后把网络等待算进预热预算）。
  // warmManifestUrl 为 null/falsy（构建期无清单）时不发请求，预热器按 manifest-unavailable 静默跳过。
  let prewarmManifestPromise = null;
  if (globalThis.__typoraDisablePrewarm !== true) {
    prewarmManifestPromise = prefetchWarmManifest(warmManifestUrl);
  }

  // 3) 布局换成 Rust 内核（wasm 已在上面并行下载并编译）。
  const instance = await wasmInstancePromise;
  const api = instance.exports;
  // B18 Step2a：唯一 wasm ABI 边界在 layout/wasm-kernel.js（v2 LK2 帧、FrameId 与自愈都在此层）。
  // B18 Step2c C1：构造顺序 measure → textRegistry → kernel，共享内容寻址 TextId 与 metricsRev。
  const measure = createTextMeasure({ domProbes: platform.name !== 'wx' });
  const textRegistry = createTextRegistry({ viewportBits: viewportBitsOf(viewport) });
  const kernel = createWasmKernel(api, {
    textRegistry,
    getMetricsRev: () => measure.getMetricsRev(),
  });
  // B18 Step2c C2：v2 observer 每帧 TextBatch 调度（P1 预载/L2 命中优先，miss 才冷量测）。
  const textBatch = createTextBatchScheduler({
    measure,
    textRegistry,
    getMetricsRev: () => measure.getMetricsRev(),
    getViewportBits: () => viewportBitsOf(viewport),
    rules: compiled.rules,
    prepareStyle: cssStyleOf,
    prebakeUrl: options.prebakeUrl || undefined,
    prebakeFetchImpl: options.prebakeFetchImpl || (platform.name === 'wx' && (options.prebakeUrl || globalThis.__typoraPrebakeUrl)
      ? createWxPrebakeFetchImpl({ wx: globalThis.wx, packageRoot: options.packageRoot || '' }) : undefined),
    getPrebakeFontCtx: () => { let rp = 16; try { rp = rootFontSizePx(); } catch { rp = 16; } return { rootFontPx: rp, parentFontPx: 0 }; },
  });
  try { compat.TreeMutationObserver?.bumpMetricsRev?.(measure.getMetricsRev()); } catch { /* 观测器可选 */ }
  let replayPendingTemplateWarmHook = null;
  let cancelPendingTemplateWarmHook = null;
  let v2TemplateWarmController = null;
  const clearCompatMeasureCache = () => {
    if (typeof compat.clearMeasureCache === "function") { compat.clearMeasureCache(); return; }
    if (typeof compat.invalidateMeasureCache === "function") compat.invalidateMeasureCache();
  };
  const v2MetricsRevision = createV2MetricsRevisionController({
    measure,
    textRegistry,
    treeObserver: compat.TreeMutationObserver,
    clearMeasureCache: clearCompatMeasureCache,
    cancelPendingTemplateWarm: (reason) => {
      if (typeof cancelPendingTemplateWarmHook === "function") return cancelPendingTemplateWarmHook(reason);
      return undefined;
    },
    replayPendingTemplateWarm: (nextRev, meta, reason) => {
      if (typeof replayPendingTemplateWarmHook === "function") return replayPendingTemplateWarmHook(nextRev, meta, reason);
      return undefined;
    },
  });
  try { globalThis.__typoraV2MetricsRevision = v2MetricsRevision; } catch { /* ignore */ }
  // B18 Step2b L2b S4 + Step2c C5：字体在启动后异步就绪/加载完成时失效字体度量缓存并递增 metricsRev/fontMetricsRev；
  // onMetricsRevChange 控制器同步 registry/observer/fullRemeasure 并在 fonts ready 后重放 pending 模板 warm。
  // 启动时已 loaded（当前页面全是系统字体）不无谓清空即将预热的缓存（readyAtBoot 不触发多余 Full）。
  try {
    const fonts = typeof document !== "undefined" && document.fonts ? document.fonts : null;
    if (fonts) {
      const readyAtBoot = fonts.status === "loaded";
      const invalidateFonts = (reason) => {
        // P0④：字体切换除清 measure.js 缓存外，还要清 compat/src/ui/text.js 的 measureCache 并递增其代次。
        try { clearCompatMeasureCache(); } catch { /* ignore */ }
        try { measure.invalidateFontMetrics(reason); } catch { /* ignore */ }
      };
      if (typeof fonts.addEventListener === "function") {
        fonts.addEventListener("loadingdone", () => invalidateFonts("fonts-loadingdone"));
      }
      if (fonts.ready && typeof fonts.ready.then === "function") {
        fonts.ready.then(() => { if (!readyAtBoot) invalidateFonts("fonts-ready"); }).catch(() => {});
      }
    }
  } catch { /* 无 FontFaceSet 的环境不接线 */ }
  const styleOfNode = (node) => compat.layoutStyleOf(node) || node.style || {};
  // 真实根字号：html 的 font-size 是按实时视口求值的表达式（calc(clamp(...vh...))），
  // 由 compat.rootFontSizeOf 用 evaluateMath 同源解析；rem/em/% 全部以它折算。
  const documentRoot = booted && booted.dom && booted.dom.document ? booted.dom.document.documentElement : null;
  const rootFontSizePx = () => {
    if (documentRoot && typeof compat.rootFontSizeOf === "function") {
      const px = Number(compat.rootFontSizeOf(documentRoot));
      if (Number.isFinite(px) && px > 0) return px;
    }
    return 16;
  };
  const relativeFontPx = (node) => {
    if (!node) return 16;
    if (typeof compat.resolvedFontPxOf === "function") {
      const px = Number(compat.resolvedFontPxOf(node));
      if (Number.isFinite(px) && px > 0) return px;
    }
    return 16;
  };
  // 同宽文本（HUD 数字/计数）跳过重排：用布局同源的文字度量判断新旧宽度。
  compat.setTextWidthHook((node, text) => {
    const source = styleOfNode(node);
    const parentPx = node && node.parentElement ? relativeFontPx(node.parentElement) : 16;
    const resolved = resolveViewportUnits({ ...source }, viewport, rootFontSizePx(), parentPx);
    return measure.measure(cssStyleOf(resolved), text, node);
  });

  // 绘制专用：先解视口/根字号单位（`clamp(38px,6vw,62px)`、rem），再把 em/% 字号按祖先
  // 折算成 px。两者不做的话 canvas 拿到的是非法字体串（`.8em`），键帽里的数字画不出来。
  const sceneStyleCache = createViewportStyleCache();
  const RELATIVE_FONT_RE = /(?:[\d.])em$|^[\d.]+%$|rem$/i;
  const buildSceneStyle = (node, source) => {
    const rootPx = rootFontSizePx();
    const parentPx = node && node.parentElement ? relativeFontPx(node.parentElement) : 16;
    const style = resolveViewportUnits({ ...source }, viewport, rootPx, parentPx);
    const raw = String(style.fontSize ?? "").trim();
    return RELATIVE_FONT_RE.test(raw) ? { ...style, fontSize: relativeFontPx(node) + "px" } : style;
  };
  const sceneStyleOf = (node) => {
    const source = styleOfNode(node);
    const cacheEnabled = globalThis.__typoraDisableSceneStyleCache !== true;
    const probe = globalThis.__typoraSceneStyleCacheProbe;
    if (!cacheEnabled) {
      if (probe && typeof probe === 'object') probe.misses = (probe.misses || 0) + 1;
      return buildSceneStyle(node, source);
    }
    return sceneStyleCache.get(source, viewport.width, viewport.height, () => buildSceneStyle(node, source), probe, rootFontSizePx());
  };
  const baseStyleOfNode = (node) => (typeof compat.baseLayoutStyleOf === "function" ? compat.baseLayoutStyleOf(node) : styleOfNode(node));
  // 动画 overlay 只改少数渲染属性（transform/opacity/颜色）。逐个重新展开整份计算样式 +
  // resolveViewportUnits + cssStyleOf 会让 300 个动画节点每帧付出几十毫秒；这里缓存基态
  // 渲染样式，仅把 overlay 的几个键转换后合进去。遇到 currentColor 等需要整份样式联动的
  // 键时回退到原来的完整路径，保证像素语义完全一致。
  const baseSceneStyleOf = (node) => {
    const source = baseStyleOfNode(node);
    const cacheEnabled = globalThis.__typoraDisableSceneStyleCache !== true;
    const probe = globalThis.__typoraSceneStyleCacheProbe;
    if (!cacheEnabled) return buildSceneStyle(node, source);
    return sceneStyleCache.get(source, viewport.width, viewport.height, () => buildSceneStyle(node, source), probe, rootFontSizePx());
  };
  const ANIM_FAST_KEYS = new Set(["transform", "opacity", "color", "backgroundColor"]);
  const CURRENT_COLOR_TOKEN = /\bcurrentcolor\b/i;
  const hasCurrentColorToken = (value) => {
    if (typeof value === "string") return CURRENT_COLOR_TOKEN.test(value);
    if (value && typeof value === "object") {
      for (const child of Object.values(value)) if (hasCurrentColorToken(child)) return true;
    }
    return false;
  };
  const baseCurrentColorCache = new WeakMap();
  const baseHasCurrentColor = (raw) => {
    let flag = baseCurrentColorCache.get(raw);
    if (flag === undefined) {
      flag = hasCurrentColorToken(raw);
      baseCurrentColorCache.set(raw, flag);
    }
    return flag;
  };
  const animatedRenderCache = new WeakMap();
  // An animated color is inherited just like a declared color. The fast base
  // cache holds only the static cascade, so a node whose own overlay doesn't
  // set color must take the full live-style path when an animated ancestor's
  // color reaches it.
  const hasAnimatedColorAncestor = (node) => {
    if (!node || (node._computed && node._computed._inheritsColor === false)) return false;
    for (let cursor = node.parentElement; cursor; cursor = cursor.parentElement) {
      if (cursor._animatedStyle && cursor._animatedStyle.color != null) return true;
      if (cursor._computed && cursor._computed._inheritsColor === false) return false;
    }
    return false;
  };
  const sceneRenderStyleOf = (node) => {
    if (globalThis.__typoraDisableAnimatedRenderStyleFastPath === true) return cssStyleOf(sceneStyleOf(node));
    const overlay = node && node._animatedStyle;
    if (!overlay) return cssStyleOf(sceneStyleOf(node));
    const keys = Object.keys(overlay);
    if (!keys.length) return cssStyleOf(sceneStyleOf(node));
    for (const key of keys) {
      if (!ANIM_FAST_KEYS.has(key)) return cssStyleOf(sceneStyleOf(node));
      const value = overlay[key];
      if (value == null) continue;
      if (typeof value !== "string" && typeof value !== "number") return cssStyleOf(sceneStyleOf(node));
      if (typeof value === "string" && CURRENT_COLOR_TOKEN.test(value)) return cssStyleOf(sceneStyleOf(node));
    }
    // A node that inherits an animated color and has no color overlay of its
    // own must include that inherited color; the base cache does not.
    if (overlay.color == null && hasAnimatedColorAncestor(node)) return cssStyleOf(sceneStyleOf(node));
    // currentColor-derived properties must follow the live animated color even
    // if the base cascade no longer contains the literal token.
    if (node._computed && node._computed._currentColorRaw && Object.keys(node._computed._currentColorRaw).length) return cssStyleOf(sceneStyleOf(node));
    const baseRaw = baseSceneStyleOf(node);
    if (baseHasCurrentColor(baseRaw)) return cssStyleOf(sceneStyleOf(node));
    const cached = animatedRenderCache.get(node);
    if (cached && cached.baseRaw === baseRaw && cached.overlay === overlay) return cached.value;
    const out = { ...cssStyleOf(baseRaw) };
    const rootPx = rootFontSizePx();
    const resolved = resolveViewportUnits({ ...overlay }, viewport, rootPx, rootPx);
    for (const [key, value] of Object.entries(resolved)) {
      if (value == null) continue;
      if (key === "opacity") out.opacity = String(value);
      else if (typeof value === "number") out[key] = value + "px";
      else out[key] = String(value);
    }
    animatedRenderCache.set(node, { baseRaw, overlay, value: out });
    return out;
  };
  // @container 规则存在时才需要登记容器尺寸；对于没有规则的页面（当前所有游戏）不必在每次
  // 排版后遍历全树解析计算样式，省掉启动首次 full layout 后的整树扫样式。
  const hasContainerQueries = [...(compiled.rules || []), ...(compiled.pseudoRules || [])]
    .some((rule) => !!(rule && rule.container));
  compat.registerBackend("rust", () => createRustBackend({
    kernel,
    textRegistry,
    textBatch,
    consumeFullRemeasure: () => v2MetricsRevision.consumeFullRemeasure(),
    // 度量要 CSS 文本：计算样式里长度是数字，直接拼字体串会造出 "700 17 Segoe UI"。
    measure: (style, text, node, options) => measure.measure(cssStyleOf(style), text, node, options),
    advances: (style, text, node, options) => measure.advances(cssStyleOf(style), text, node, options),
    // B15 Gate 2 Stage 1：本帧 measure 请求的 DOM 探针批量预取（host 非空/wx/回退开关开时自动 no-op）。
    ...(platform.name !== "wx" && typeof measure.prefetchProbes === "function" ? {
      prefetchMeasures: (requests) => {
        if (!Array.isArray(requests) || !requests.length) return;
        if (globalThis.__typoraDisableMeasureProbeBatch === true) return;
        const prepared = [];
        for (const req of requests) {
          if (!req) continue;
          prepared.push({ style: cssStyleOf(req.style), text: req.text, node: req.node, options: req.options });
        }
        if (prepared.length) measure.prefetchProbes(prepared);
      }
    } : {}),
    styleOf: styleOfNode,
    rootFontSize: () => rootFontSizePx(),
    treeObserver: compat.TreeMutationObserver,
    ...(typeof compat.firstLineStyleOf === "function" ? { firstLineStyleOf: compat.firstLineStyleOf } : {}),
    // 容器尺寸回授：登记本趟量到的容器尺寸，变了就失效全树计算样式（后端会重排一趟）。
    ...(hasContainerQueries ? { afterLayout: (layoutRoot) => {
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
    } } : {}),
  }));
  compat.setDefaultBackend("rust", {});

  // 游戏代码会用 clientWidth / getBoundingClientRect：几何读取必须先排版。
  // 同一帧里多次读几何只排一次；layoutVersion 记录「这次排版覆盖了哪些变更」，
  // 帧循环据此直接跳过已经排过的树，不再重复付一次整树重排。
  // 布局源全在 fixed 子树里时只排那几个子树（HUD / 卡槽），不排整页。
  let syncedLayoutVersion = -1;
  let lastLayoutScopes = null;
  let lastLayoutSourceNodes = null;
  let lastSyncLayout = null;
  let lastLayoutKind = 'none';
  let lastLayoutWho = '';
  let lastLayoutSources = '';
  let lastLayoutDeltaScoped = false;
  let lastLayoutSkipRootSource = false;
  let pendingHandComposite = null;
  const layoutLabel = (node) => {
    if (!node) return 'root';
    const tag = String(node.tagName || node.tag || '?').toLowerCase();
    const id = node.id ? '#' + String(node.id) : '';
    const classes = String(node.className || '').trim().split(/\s+/).filter(Boolean).slice(0, 2);
    return tag + id + (classes.length ? '.' + classes.join('.') : '');
  };
  const layoutBoxMatches = (node, expected) => {
    const box = node && node.layout;
    if (!box) return false;
    const near = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 0.02;
    return near(box.x, expected.x) && near(box.y, expected.y)
      && near(box.w, expected.w) && near(box.h, expected.h);
  };
  const observerActive = () => !!(kernel && kernel.kernelV2Available === true
    && compat.TreeMutationObserver
    && typeof compat.TreeMutationObserver.takeInvalidations === 'function');
  const pendingObserverInvalidations = () => {
    if (!observerActive()) return 0;
    const observer = compat.TreeMutationObserver;
    return typeof observer.pendingCount === 'function' ? observer.pendingCount(root) : 0;
  };
  const pendingV2MetricsRemeasure = () => observerActive() && v2MetricsRevision.pendingFullRemeasure === true;
  // Active-C：从本帧 structure 失效记录定位显式结构父集与其唯一 absolute/fixed 容器 scope；
  // 仅作为新事务分支候选，scene 侧全部条件不满足时仍回退既有 detached 守卫。
  const deriveHandCompositeCandidate = (records) => {
    if (globalThis.__typoraDisableHandCompositeRefresh === true) return null;
    if (!Array.isArray(records) || !records.length) return null;
    const structuralParents = new Set();
    let structureCount = 0;
    for (const record of records) {
      if (!record || record.kind !== "structure") continue;
      structureCount += 1;
      const parent = record.parent || record.node;
      if (!parent || parent.nodeType !== 1) continue;
      let attached = parent;
      while (attached && attached !== root) attached = attached.parentElement;
      if (attached !== root) continue;
      structuralParents.add(parent);
    }
    if (!structureCount || !structuralParents.size) return null;
    const topParents = [];
    for (const parent of structuralParents) {
      let ancestor = parent.parentElement;
      let covered = false;
      while (ancestor && ancestor !== root) {
        if (structuralParents.has(ancestor)) { covered = true; break; }
        ancestor = ancestor.parentElement;
      }
      if (!covered) topParents.push(parent);
    }
    if (!topParents.length) return null;
    let scope = null;
    for (const parent of topParents) {
      let found = null;
      for (let cursor = parent; cursor && cursor !== root; cursor = cursor.parentElement) {
        const style = compat.layoutStyleOf(cursor);
        const position = String(style && style.position || "").trim().toLowerCase();
        if (position === "absolute" || position === "fixed") { found = cursor; break; }
      }
      if (!found) return null;
      if (!scope) scope = found;
      else if (scope !== found) return null;
    }
    if (!scope || scope === root) return null;
    return { scope, parents: topParents };
  };
  const runPendingLayout = (force) => {
    const observerPending = pendingObserverInvalidations();
    const metricsRemeasure = pendingV2MetricsRemeasure();
    if (!force && (!root.dirty || !root.dirty.layout) && observerPending === 0 && !metricsRemeasure) return false;
    const version = compat.layoutVersion();
    if (!force && version === syncedLayoutVersion && observerPending === 0 && !metricsRemeasure) return false;
    const started = performance.now();
    lastLayoutDeltaScoped = false;
    lastLayoutSkipRootSource = false;
    if (force) {
      pendingHandComposite = null;
      compat.layout(root, viewport);
      lastLayoutScopes = null;
      lastLayoutSourceNodes = null;
      lastLayoutKind = 'full-forced';
      lastLayoutWho = layoutLabel(root);
      lastLayoutSources = '';
    } else if (observerActive()) {
      // L2a: one tree_key session; the observer batch drives the delta op stream.
      // R1：先用 layoutPlan 求外围 scope；plan 不可局部化时 scopes=null，scene 仍走现状 fullCollect。
      let deltaScopes = null;
      const pendingInv = compat.TreeMutationObserver && typeof compat.TreeMutationObserver.peekInvalidations === "function"
        ? compat.TreeMutationObserver.peekInvalidations(root) : null;
      const handCandidate = deriveHandCompositeCandidate(pendingInv);
      const deltaPlanInfo = planV2DeltaLayoutScopes(root, viewport, compat.layoutPlan);
      if (deltaPlanInfo) {
        deltaScopes = deltaPlanInfo.scopes;
        lastLayoutDeltaScoped = true;
        lastLayoutSkipRootSource = deltaPlanInfo.skipRootSource === true;
      }
      compat.layout(root, viewport);
      lastLayoutScopes = deltaScopes;
      lastLayoutSourceNodes = null;
      lastLayoutKind = 'delta';
      lastLayoutWho = layoutLabel(root);
      lastLayoutSources = '';
      if (handCandidate) {
        if (!pendingHandComposite) pendingHandComposite = { scope: handCandidate.scope, parents: new Set(handCandidate.parents) };
        else if (!pendingHandComposite.conflict && pendingHandComposite.scope === handCandidate.scope) {
          for (const parent of handCandidate.parents) pendingHandComposite.parents.add(parent);
        } else {
          pendingHandComposite = { conflict: true };
        }
      }
    } else {
      const plan = compat.layoutPlan(root, viewport);
      lastLayoutSources = (plan.sources || []).slice(0, 12).join(',');
      if (plan.full) {
        compat.layout(root, viewport);
        lastLayoutScopes = null;
        lastLayoutSourceNodes = null;
        lastLayoutKind = 'full';
        lastLayoutWho = layoutLabel(root);
      } else {
        for (const subtree of plan.subtrees || []) compat.layout(subtree, viewport);
        const locals = Array.isArray(plan.locals) ? plan.locals : [];
        const failedFallbacks = new Set();
        const succeededLocals = [];
        for (const local of locals) {
          compat.layout(local.node, viewport, {
            localRoot: {
              x: local.box.x, y: local.box.y, width: local.box.w,
              height: local.autoHeight ? null : local.box.h
            }
          });
          if (layoutBoxMatches(local.node, local.box)) succeededLocals.push(local);
          else failedFallbacks.add(local.fallback);
        }
        for (const fallback of failedFallbacks) compat.layout(fallback, viewport);
        const scopes = [];
        const seen = new Set();
        const addScope = (node) => { if (node && !seen.has(node)) { seen.add(node); scopes.push(node); } };
        for (const subtree of plan.subtrees || []) addScope(subtree);
        for (const local of succeededLocals) {
          if (failedFallbacks.has(local.fallback)) continue;
          addScope(local.node);
        }
        for (const fallback of failedFallbacks) addScope(fallback);
        lastLayoutScopes = scopes;
        lastLayoutKind = 'scoped';
        lastLayoutWho = scopes.slice(0, 6).map(layoutLabel).join(',');
      }
    }
    lastSyncLayout = {
      ms: +(performance.now() - started).toFixed(2),
      scopes: lastLayoutScopes ? lastLayoutScopes.length : 0,
      kind: lastLayoutKind,
      who: lastLayoutWho
    };
    const layoutCleanSources = globalThis.__typoraDisableLayoutSourceClear === true
      || typeof compat.peekPaintSources !== 'function'
      ? null
      : compat.peekPaintSources();
    // B15 Gate 1：在 clearLayoutSources 清掉 dirty.layout 前，快照本帧真正的布局源节点，
    // 供 scene 在局部布局帧区分「布局变化（走 scope 增量刷新）」与「纯绘制源（走 live 语义）」。
    const captureLayoutSourceNodes = lastLayoutKind === 'scoped'
      || (lastLayoutKind === 'delta' && lastLayoutDeltaScoped === true);
    if (captureLayoutSourceNodes && Array.isArray(layoutCleanSources)) {
      const layoutSourceNodes = [];
      for (const source of layoutCleanSources) {
        // delta 路径中 root 的 layout 标记可能只是聚合脏（见 observer 分支）；跳过它，
        // root 自身的真实变化由 scene delta 守卫校验后决定是否 fullCollect。
        if (lastLayoutKind === 'delta' && lastLayoutSkipRootSource && source === root) continue;
        if (source && source._paintSource && source.dirty && source.dirty.layout) layoutSourceNodes.push(source);
      }
      lastLayoutSourceNodes = layoutSourceNodes;
    } else {
      lastLayoutSourceNodes = null;
    }
    compat.clearLayoutSources(root, layoutCleanSources && layoutCleanSources.length ? layoutCleanSources : null);
    syncedLayoutVersion = version;
    return true;
  };
  compat.setLayoutHost(() => runPendingLayout(false));

  // 4) 绘制换成 GL2。deferred 模式下 renderer 在首帧布局之后、首次绘制前才真正创建。
  let renderer = deferredRendererEnabled
    ? createDeferredRectRenderer(gl, viewport.width, viewport.height, { directPresent: false, scale: renderScale })
    : createRectRenderer(gl, viewport.width, viewport.height, { directPresent: false, scale: renderScale });
  // 内联 SVG 的页面样式（类名 fill/stroke）：独立文档里没有页面 CSS，编译规则里
  // 的表现属性要注成 <style> 带进去（见 svg-markup.js 的 svgStyleTextOf）。
  const svgStyleText = svgStyleTextOf(compiled.rules || []);
  // 绘制吃**级联**样式：运行时创建的节点（关卡卡、徽标）样式袋是空的，用袋子画不出
  // 背景与边框。缺省背景由 css.js 兜底成 transparent，不会再把整页刷黑。
  const imageAwareRunInvalidationOn = () => globalThis.__typoraEnableImageAwareRunInvalidation === true
    && globalThis.__typoraDisableImageAwareRunInvalidation !== true;
  let scene = createScenePainter({
    renderer, viewport, styleOf: sceneStyleOf, renderStyleOf: sceneRenderStyleOf, svgStyleText, rasterScale: renderScale,
    transformMatrix: compat.transformMatrix, transformOrigin: compat.transformOrigin,
    // 图片解码完成通知：强制下一帧重绘并清段缓存（含图段在解码完成前烘焙的空白会被重建）。
    onImageReady: () => { forcePaint = true; if (!imageAwareRunInvalidationOn()) forceUi = true; }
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
  // 性能采样（默认关；wx 存储 __typora_perf 置 1 后每 120 帧打一行 [typora-perf]）：
  // 分开测游戏帧回调耗时（update+render）与 typora 合成帧耗时，定位低帧率归属。
  let perfEnabled = false;
  try { perfEnabled = globalThis.__typoraPerf === true || !!(globalThis.wx && globalThis.wx.getStorageSync && globalThis.wx.getStorageSync('__typora_perf')); } catch { perfEnabled = false; }
  const perfAcc = { frames: 0, frameMs: 0, maxFrameMs: 0, paintMs: 0, gpuMs: 0, layoutMs: 0, fullLayouts: 0, scopedLayouts: 0, layoutWho: "", syncLayoutMs: 0, syncLayouts: 0, syncScopes: 0, syncWho: "", collectMs: 0, drawMs: 0, runBuilds: 0, liveMax: 0, canvasMs: 0, backdropMs: 0, backdropN: 0, backdropWho: "", buildWho: "", layerMs: 0, presentMs: 0, drawItemMs: 0, glyphsMs: 0, rendererDrawMs: 0, buildRunMs: 0, drawCalls: 0, gameMs: 0, gameFrames: 0, gameMaxMs: 0 };
  // 微信端品牌加载页状态（wx-only，见下方安装处）：重启后、游戏首帧前的空窗期全黑，
  // 用落在保留树里的加载节点顶住，由 paintFrame 在首帧后择机摘除。
  let bootLoadingNode = null;
  let bootLoadingLabelEl = null;
  let bootLoadingTimer = null;
  let bootLoadingFirstPaintAt = 0;
  let bootLoadingShownAt = 0;
  const LOADING_MIN_MS = 3000; // 用户要求：加载页不足 3 秒一律拉满 3 秒（真实加载更久则顺延到首帧）
  // sticky：切换器调用 showBootLoading 时置位——加载页要一直顶住到本 boot 被拆除，
  // 不执行 paintFrame 的 450ms 自动摘除（那是给本代启动加载页用的；否则分包加载
  // 稍慢就先露出上一代画面，再突兀切进新场景）。
  let bootLoadingSticky = false;
  // 调试展示用：存储 __typora_hold_loading=1 时本代启动加载页常驻（验收美术用，无正式语义）。
  const holdLoadingForDebug = (() => {
    try { return !!(globalThis.wx && globalThis.wx.getStorageSync && globalThis.wx.getStorageSync('__typora_hold_loading')); } catch { return false; }
  })();
  // 同进程切换拆除标记：stop() 后帧循环/paintFrame/wrappedRaf 全部停摆；
  // token 与平台、全局定时器包装共用同一对象（入口在创建平台/装全局时传入）。
  let bootStopped = false;
  const bootTokenObj = bootToken || { stopped: false };
  const removeBootLoading = () => {
    bootLoadingSticky = false;
    if (perfEnabled) console.log('[typora-loading] remove');
    if (bootLoadingTimer) {
      try { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(bootLoadingTimer); else clearTimeout(bootLoadingTimer); } catch { /* 已取消 */ }
      bootLoadingTimer = null;
    }
    if (bootLoadingNode) {
      try { bootLoadingNode.parentElement?.removeChild(bootLoadingNode); } catch { /* 已脱离树时忽略 */ }
      bootLoadingNode = null;
      bootLoadingLabelEl = null;
    }
    try { globalThis.wx?.hideLoading?.(); } catch { /* 无 wx 时忽略 */ }
  };
  // 直绘合成是否已认领启用（游戏脚本执行后按平台认领标记确认，见下方 step 5 后）。
  let directActive = false;
  // 认领可能发生在顶层 await 之后（如 clash 先加载模型再建 renderer），故每帧懒检查一次，
  // 认领到的同一帧就切到直绘呈现（全视口 present），避免纹理模式逻辑视口 blit 只占一角且闪烁。
  const activateDirectIfClaimed = () => {
    if (!directActive && directIntent && platform.__directClaimed === true) {
      directActive = true;
      renderer.setDirectPresent(true);
      console.log('[typora-wx] 直绘合成已启用（全屏游戏画布与 UI 共用上屏画布）');
    }
  };

  // 4.5) 背景图纹理接线：renderer.drawBackgrounds() 只按 url 查表，线上必须先把图解码好。
  // 解码完成只请求一次重绘（forcePaint），不强制重排，layouts 不会因纹理注册持续增长。
  const backgroundImages = createBackgroundImageRegistry({
    renderer,
    readStyle: styleOfNode,
    onTextureReady: () => { forcePaint = true; forceUi = true; }
  });
  // 首屏各扫一遍：编译树（HTML 内联 url）与活树（级联结果，含 CSS 规则里的 url），URL 去重。
  backgroundImages.scan(compiled.root, (node) => (node && node.style) || {});
  backgroundImages.scan(root, undefined, { compiled });

  // B18 Step2b L2b S4：v2 开启时给 prewarm 注入 L2b v2Adapter（onTextMetric + 可替换的 Step2c 模板 warm 钩子）。
  // 主线 L2a 的 TextRegistry.preload / TextBatch 与 Step2c TemplateCache 仍为协议预留（实现按 Chief 挂起），
  // 因此默认 adapter 只收拢 P1 的字体签名/度量记录并在 kernel 无 warmTemplateState 时保留 P3 热身。
  const createBootV2PrewarmAdapter = () => {
    const preloaded = new Map();
    let metricsSeen = 0;
    let preloadAccepted = 0;
    let preloadRejected = 0;
    const templateWarmController = createV2TemplateWarmController({
      measure,
      textBatch,
      kernel,
      viewport,
      getRootFontSize: () => rootFontSizePx(),
      platformName: platform.name,
      // 视口键含 DPR/renderScale（applyResize 更新 renderScale；本单不动 applyResize，过期项在重放/步进时校验丢弃）。
      getViewportKey: () => viewportBitsOf(viewport) + ":dpr:" + String(renderScale),
      getBootStopped: () => bootStopped,
      getPrewarmStatus: () => (prewarmController && prewarmController.state ? prewarmController.state.status : null),
    });
    v2TemplateWarmController = templateWarmController;

    return {
      enabled: !!(kernel && kernel.kernelV2Available === true),
      measure,
      registry: textRegistry,
      textBatch,
      preloaded,
      warmTemplateState: templateWarmController.warmTemplateState,
      createWarmTemplateCursor: templateWarmController.createWarmTemplateCursor,
      fontsReady: templateWarmController.fontsReady,
      replayPendingTemplateWarm: templateWarmController.replayPendingTemplateWarm,
      cancelPendingTemplateWarm: templateWarmController.cancelPendingTemplateWarm,
      cancelActiveWarmCursors: templateWarmController.cancelActiveWarmCursors,
      disposeTemplateWarm: templateWarmController.dispose,
      get pendingTemplateWarm() { return templateWarmController.pendingTemplateWarm; },
      getTemplateStats() { return typeof kernel.getTemplateStats === "function" ? kernel.getTemplateStats() : null; },
      onTextMetric(record) {
        if (!record || typeof record !== "object") return;
        metricsSeen += 1;
        const key = String(record.styleRef || "") + "\u0000" + String(record.text || "");
        preloaded.set(key, record);
        // B18 Step2c C1：I17 preload 条目进入共享 TextRegistry（失败不阻断预热）。
        try {
          const entry = {
            fontKey: record.fontSigKey,
            styleCompactKey: record.styleCompactKey != null ? record.styleCompactKey : styleCompactKeyOf(record.cssStyle || record.metricsStyle || {}),
            text: record.text,
            variant: record.variant,
            viewportBits: record.viewportBits,
            metricsRev: record.metricsRev,
            metrics: record.metrics,
            ...(Array.isArray(record.advances) ? { advances: record.advances } : {}),
          };
          const result = textRegistry.preload([entry]);
          preloadAccepted += Number(result && result.accepted) || 0;
          preloadRejected += Number(result && result.rejected) || 0;
        } catch { preloadRejected += 1; }
        try {
          if (typeof globalThis.__typoraTextRegistryPreload === "function") {
            globalThis.__typoraTextRegistryPreload(record);
          }
        } catch { /* 外部 TextRegistry 接线失败不影响预热 */ }
      },
      get metricsSeen() { return metricsSeen; },
      get size() { return preloaded.size; },
      get preloadAccepted() { return preloadAccepted; },
      get preloadRejected() { return preloadRejected; },
    };
  };
  const v2PrewarmAdapter = globalThis.__typoraV2Adapter && typeof globalThis.__typoraV2Adapter === "object"
    ? globalThis.__typoraV2Adapter
    : createBootV2PrewarmAdapter();
  if (v2PrewarmAdapter && typeof v2PrewarmAdapter.cancelPendingTemplateWarm === "function") {
    cancelPendingTemplateWarmHook = (reason) => v2PrewarmAdapter.cancelPendingTemplateWarm(reason);
  } else if (v2TemplateWarmController) {
    cancelPendingTemplateWarmHook = (reason) => v2TemplateWarmController.cancelPendingTemplateWarm(reason);
  }
  let prewarmController = null;
  if (globalThis.__typoraDisablePrewarm === true) {
    globalThis.__typoraPrewarmState = {
      status: "disabled", stage: null, completed: 0, total: 0, elapsedMs: 0, prewarmMs: 0,
      skipped: [], errors: [], abortedByInput: false, abortedReason: "disabled",
      cellsBefore: 0, cellsAfter: 0, atlasUsageBefore: null, atlasUsageAfter: null
    };
  } else {
    prewarmController = createPrewarm({
      manifestUrl: warmManifestUrl ? resolveAgainstBase(warmManifestUrl) : null,
      manifestPromise: prewarmManifestPromise,
      viewport, platformName: platform.name,
      rootFontSize: () => rootFontSizePx(),
      measure,
      measureFn: (style, text, node, opts) => measure.measure(cssStyleOf(style), text, node, opts),
      advancesFn: (style, text, node, opts) => measure.advances(cssStyleOf(style), text, node, opts),
      // scene/renderer 会随 resize 重建；用委托对象始终指向当前实例。
      scene: { warmGlyphs: (reqs) => scene.warmGlyphs(reqs), atlasUsage: () => scene.atlasUsage() },
      get renderer() { return renderer; }, gl, kernel,
      kickPrograms: () => kickRendererPrograms(gl),
      win: window,
      isStopped: () => bootStopped,
      ...(v2PrewarmAdapter ? { v2Adapter: v2PrewarmAdapter } : {}),
    });
    // P0④：不修改 prewarm.js（布局 Phase1 WIP），在 boot 侧包装外部可调用的 abort/dispose/cancelBeforeStart，
    // 先取消 pending 模板与活动游标再执行原方法。
    for (const methodName of ["abort", "dispose", "cancelBeforeStart"]) {
      const original = prewarmController[methodName];
      if (typeof original !== "function") continue;
      prewarmController[methodName] = (...args) => {
        const reason = String(args && args[0] != null ? args[0] : methodName);
        try { if (typeof cancelPendingTemplateWarmHook === "function") cancelPendingTemplateWarmHook(reason); } catch { /* ignore */ }
        return original.apply(prewarmController, args);
      };
    }
    if (v2PrewarmAdapter) {
      try { globalThis.__typoraV2PrewarmAdapter = v2PrewarmAdapter; } catch { /* ignore */ }
      if (typeof v2PrewarmAdapter.replayPendingTemplateWarm === "function") {
        replayPendingTemplateWarmHook = (...args) => v2PrewarmAdapter.replayPendingTemplateWarm(...args);
      }
    }
  }
  let prewarmStartScheduled = false;
  let prewarmWaitTimer = null;
  let prewarmWaitInputBound = false;
  let prewarmWaitCancelled = false;
  const clearPrewarmWait = () => {
    if (prewarmWaitTimer != null) { try { clearTimeout(prewarmWaitTimer); } catch { /* ignore */ } prewarmWaitTimer = null; }
    if (prewarmWaitInputBound) {
      prewarmWaitInputBound = false;
      try { window.removeEventListener("pointerdown", onPrewarmWaitInput, true); } catch { /* ignore */ }
      try { window.removeEventListener("keydown", onPrewarmWaitInput, true); } catch { /* ignore */ }
      try { window.removeEventListener("touchstart", onPrewarmWaitInput, true); } catch { /* ignore */ }
    }
  };
  const onPrewarmWaitInput = () => {
    prewarmWaitCancelled = true;
    clearPrewarmWait();
    try { if (typeof cancelPendingTemplateWarmHook === "function") cancelPendingTemplateWarmHook("input"); } catch { /* ignore */ }
    try { prewarmController?.cancelBeforeStart?.("input"); } catch { /* ignore */ }
  };
  // prewarm.js 内部 onInput 直接走私有 abort（不经 controller.abort）：在 boot 侧另挂 capture 输入监听，
  // prewarm 运行中一旦发生输入立即取消 pending/active 模板游标（prewarm 结束后不再触发）。
  let warmCancelInputBound = false;
  const onWarmCancelInput = () => {
    if (bootStopped) return;
    const ps = prewarmController && prewarmController.state ? prewarmController.state.status : null;
    if (ps !== "running") return;
    try { if (typeof cancelPendingTemplateWarmHook === "function") cancelPendingTemplateWarmHook("input"); } catch { /* ignore */ }
  };
  if (prewarmController && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    warmCancelInputBound = true;
    try { window.addEventListener("pointerdown", onWarmCancelInput, true); } catch { /* ignore */ }
    try { window.addEventListener("keydown", onWarmCancelInput, true); } catch { /* ignore */ }
    try { window.addEventListener("touchstart", onWarmCancelInput, true); } catch { /* ignore */ }
  }
  const schedulePrewarmStart = () => {
    if (!prewarmController || prewarmStartScheduled) return;
    prewarmStartScheduled = true;
    const begin = () => {
      clearPrewarmWait();
      if (!bootStopped && !prewarmWaitCancelled) { try { prewarmController.start(); } catch { /* 预热失败不挡启动 */ } }
    };
    // 等待期间用户先输入：不再后台抢主线程（状态记为 aborted/input）。
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      prewarmWaitInputBound = true;
      try { window.addEventListener("pointerdown", onPrewarmWaitInput, true); } catch { /* ignore */ }
      try { window.addEventListener("keydown", onPrewarmWaitInput, true); } catch { /* ignore */ }
      try { window.addEventListener("touchstart", onPrewarmWaitInput, true); } catch { /* ignore */ }
    }
    // 首帧后先等主线程出现连续可调度窗口再启动：避开游戏自身首帧同步长任务
    // （如 three.js 首次 WebGLProgram.getUniforms 在软件 GL 下可阻塞 ~1.8s）；
    // 若页面没有长任务，约 384ms 静默后即开始；有长任务则在其结束后的首个 tick 启动。
    const waitQuiet = () => {
      const nowFn = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
      const t0 = nowFn();
      let last = t0;
      let quietTicks = 0;
      const TICK_MS = 48;
      const QUIET_NEED = 8;
      const MAX_WAIT_MS = 1800;
      const tick = () => {
        prewarmWaitTimer = null;
        if (bootStopped || prewarmWaitCancelled) return;
        const now = nowFn();
        const gap = now - last;
        last = now;
        if (gap <= 140) quietTicks += 1; else quietTicks = 0;
        if (quietTicks >= QUIET_NEED || now - t0 >= MAX_WAIT_MS) { begin(); return; }
        prewarmWaitTimer = setTimeout(tick, TICK_MS);
      };
      prewarmWaitTimer = setTimeout(tick, TICK_MS);
    };
    const waitFirstPaint = () => {
      if (bootStopped || prewarmWaitCancelled) return;
      if (paints > 0) waitQuiet();
      else requestAnimationFrame(waitFirstPaint);
    };
    if (typeof requestAnimationFrame !== "function") { prewarmWaitTimer = setTimeout(begin, 16); return; }
    requestAnimationFrame(waitFirstPaint);
  };

  const paintFrame = (now) => {
    if (bootStopped) return;
    // realm rAF 可能不带时间戳或传 0（见 wx 平台 raf 的注释）：消毒后再喂动画时钟，
    // 否则 tickAnimations 拿到 NaN/0 会把 WAAPI 时间轴污染。
    if (typeof now !== 'number' || !Number.isFinite(now) || now === 0) now = performance.now();
    activateDirectIfClaimed();
    const frameStart = performance.now();
    // Web Animations 用绝对时间推进，必须在 dirty 判断之前：tick 只标 paint，
    // 不标 layout；同一帧里据此重新收集清单并出图，避免慢一帧。
    compat.tickAnimations(now);
    const afterTick = performance.now();
    // 布局根的聚合脏标志已由 markDirty 传播维护；fast isDirty 每帧 O(1)，
    // 结果给背景图扫描、重排与绘制复用（旧全树递归保留在开关后）。
    const treeDirty = compat.isDirty(root);
    const afterDirty = performance.now();
    let afterScan = afterDirty;
    // C5：metricsRev/字体失效即使无 DOM 脏也需在下一帧触发同 tree_key/NodeId Full 重测。
    const metricsRemeasure = pendingV2MetricsRemeasure();
    // 直绘模式下 three 每帧清共用帧缓冲，UI 必须每帧重新呈现（跳过脏检查会闪烁）。
    const dirty = forcePaint || treeDirty || directActive || metricsRemeasure;
    if (dirty) {
      // [背景图] 独立接入点：增量注册运行时新增/变化的 backgroundImage（入槽图标、park-slot）。
      // 只在树真的脏时扫：canvas 每帧在动的帧不该再走一遍全树。
      if (treeDirty) {
        const scanSources = globalThis.__typoraDisableBackgroundSourceScan === true
          || typeof compat.peekPaintSources !== 'function'
          ? null
          : compat.peekPaintSources();
        backgroundImages.scanDirty(root, undefined, scanSources, { compiled });
      }
      afterScan = performance.now();
      // 只有排版脏才重排：markDirty 会把标记一路传播到祖先，所以 root 的标志就是
      // 整棵树的聚合标志。纯重绘（hover 变色、画布内容更新）以前也要付一次
      // 整棵树的 JSON 往返 + wasm 排版，那是白花的钱。
      const observerPendingLayout = pendingObserverInvalidations();
      const layoutDirty = forceLayout || Boolean(root.dirty && root.dirty.layout) || observerPendingLayout > 0 || metricsRemeasure;
      let layoutStart = 0;
      if (layoutDirty) {
        layoutStart = performance.now();
        runPendingLayout(forceLayout);
        forceLayout = false;
        layouts += 1;
      }
      // HFLUSH-1（默认 off）：延迟到 rAF 的点击后 hover 重评估在本帧布局后、scene.paint 前消费；
      // 纯绘制 hover 直接进本帧 scene.paint，仅 hover 改动几何（layoutVersion 变化）时补跑一次增量 layout。
      if (globalThis.__typoraEnableDeferHoverFlush === true
        && globalThis.__typoraDisableDeferHoverFlush !== true
        && input && typeof input.consumePendingHoverRefresh === 'function') {
        if (input.consumePendingHoverRefresh()) {
          runPendingLayout(false);
          layouts += 1;
        }
      }
      // 布局/容器查询期间可能又 markDirtySource；在 scene 重收前一次取走本帧源列表，
      // 避免 scene 再遍历整棵树找 _paintSource。开关回退时仍然取走（防止集合累积）。
      const trackedPaintSources = typeof compat.takePaintSources === 'function' ? compat.takePaintSources() : null;
      const paintSources = treeDirty && globalThis.__typoraDisablePaintSourceList !== true
        ? trackedPaintSources
        : null;
      const paintStart = performance.now();
      const paintFlags = globalThis.__typoraPaintFlags || {};
      renderer.gpuBegin();
      lastFrame = scene.paint(root, {
        background,
        rootFontSize: rootFontSizePx(),
        transparentClear: directActive,
        skipText: paintFlags.skipText === true,
        skipBoxes: paintFlags.skipBoxes === true,
        redrawUi: forceUi,
        treeDirty,
        paintSources,
        clearDirty: (node) => {
          if (!trackedPaintSources || !trackedPaintSources.length) return false;
          if (globalThis.__typoraDisableTrackedDirtyClear === true) return false;
          if (typeof compat.clearDirtyNodes !== 'function') return false;
          return compat.clearDirtyNodes(trackedPaintSources, node) === true;
        },
        layoutDirty,
        layoutScopes: lastLayoutScopes,
        layoutSourceNodes: layoutDirty ? lastLayoutSourceNodes : null,
        layoutDeltaScoped: layoutDirty && lastLayoutKind === 'delta' && lastLayoutDeltaScoped === true,
        handComposite: globalThis.__typoraDisableHandCompositeRefresh === true ? null
          : (pendingHandComposite && !pendingHandComposite.conflict
            ? { scope: pendingHandComposite.scope, parents: Array.from(pendingHandComposite.parents) }
            : null)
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
      lastFrame.syncLayoutMs = !layoutStart && lastSyncLayout ? lastSyncLayout.ms : 0;
      lastFrame.syncScopes = !layoutStart && lastSyncLayout ? lastSyncLayout.scopes : 0;
      lastFrame.layoutKind = lastSyncLayout ? lastSyncLayout.kind : 'none';
      lastFrame.layoutWho = lastSyncLayout ? lastSyncLayout.who : '';
      lastFrame.layoutSources = lastSyncLayout ? lastLayoutSources : '';
      if (perfEnabled) {
        perfAcc.frames += 1;
        perfAcc.frameMs += lastFrame.frameMs;
        if (lastFrame.frameMs > perfAcc.maxFrameMs) perfAcc.maxFrameMs = lastFrame.frameMs;
        perfAcc.paintMs += lastFrame.paintMs;
        perfAcc.gpuMs += lastFrame.gpuMs;
        perfAcc.layoutMs += lastFrame.layoutMs;
        if (lastFrame.layoutKind === 'full' || lastFrame.layoutKind === 'full-forced') perfAcc.fullLayouts += 1;
        if (lastFrame.layoutKind === 'scoped') perfAcc.scopedLayouts += 1;
        if (lastFrame.layoutWho) perfAcc.layoutWho = lastFrame.layoutWho;
        perfAcc.syncLayoutMs += lastFrame.syncLayoutMs || 0;
        if (lastFrame.syncLayoutMs > 0) {
          perfAcc.syncLayouts += 1;
          perfAcc.syncScopes += lastFrame.syncScopes || 0;
          if (lastFrame.layoutWho) perfAcc.syncWho = lastFrame.layoutWho;
        }
        perfAcc.collectMs += lastFrame.collectMs || 0;
        perfAcc.drawMs += lastFrame.drawMs || 0;
        perfAcc.runBuilds += lastFrame.runBuilds || 0;
        if ((lastFrame.liveCount || 0) > perfAcc.liveMax) perfAcc.liveMax = lastFrame.liveCount || 0;
        if (lastFrame.frameMs >= 40) {
          console.log('[typora-perf-spike] t=' + Math.round(performance.now() / 1000) + 's'
            + ' frameMs=' + lastFrame.frameMs + ' paintMs=' + lastFrame.paintMs + ' gpuMs=' + lastFrame.gpuMs
            + ' layoutMs=' + lastFrame.layoutMs + ' collectMs=' + (lastFrame.collectMs || 0) + ' drawMs=' + (lastFrame.drawMs || 0)
            + ' layoutKind=' + (lastFrame.layoutKind || 'none') + (lastFrame.layoutWho ? ' layoutWho=[' + lastFrame.layoutWho + ']' : '')
            + ' syncLayoutMs=' + (lastFrame.syncLayoutMs || 0) + ' syncScopes=' + (lastFrame.syncScopes || 0)
            + ' runBuilds=' + (lastFrame.runBuilds || 0) + ' live=' + (lastFrame.liveCount || 0)
            + ' backdropN=' + (lastFrame.diagBackdropN || 0) + ' layouts=' + layouts + ' paints=' + paints
            + (lastFrame.diagBuildWho ? ' buildWho=[' + lastFrame.diagBuildWho + ']' : ''));
        }
        perfAcc.canvasMs += lastFrame.diagCanvasMs || 0;
        perfAcc.backdropMs += lastFrame.diagBackdropMs || 0;
        perfAcc.backdropN += lastFrame.diagBackdropN || 0;
        perfAcc.layerMs += lastFrame.diagLayerMs || 0;
        perfAcc.presentMs += lastFrame.diagPresentMs || 0;
        perfAcc.drawItemMs += lastFrame.diagDrawItemMs || 0;
        perfAcc.glyphsMs += lastFrame.diagGlyphsMs || 0;
        perfAcc.rendererDrawMs += lastFrame.diagRendererDrawMs || 0;
        perfAcc.buildRunMs += lastFrame.diagBuildRunMs || 0;
        perfAcc.drawCalls += lastFrame.diagDrawCalls || 0;
        if (lastFrame.diagBackdropWho) perfAcc.backdropWho = lastFrame.diagBackdropWho;
        if (lastFrame.diagBuildWho && perfAcc.buildWho.length < 160) perfAcc.buildWho += (perfAcc.buildWho ? " " : "") + lastFrame.diagBuildWho;
        if (perfAcc.frames >= 120) {
          const n = perfAcc.frames;
          const g = perfAcc.gameFrames;
          console.log('[typora-perf] t=' + Math.round(performance.now() / 1000) + 's'
            + ' typoraAvg=' + (perfAcc.frameMs / n).toFixed(2) + 'ms typoraMax=' + perfAcc.maxFrameMs.toFixed(2) + 'ms'
            + ' paintAvg=' + (perfAcc.paintMs / n).toFixed(2) + 'ms gpuAvg=' + (perfAcc.gpuMs / n).toFixed(2) + 'ms layoutAvg=' + (perfAcc.layoutMs / n).toFixed(2) + 'ms'
            + ' layoutFull=' + perfAcc.fullLayouts + ' layoutScoped=' + perfAcc.scopedLayouts + (perfAcc.layoutWho ? ' layoutWho=[' + perfAcc.layoutWho + ']' : '')
            + ' syncLayoutAvg=' + (perfAcc.syncLayoutMs / n).toFixed(2) + 'ms syncLayoutN=' + perfAcc.syncLayouts
            + (perfAcc.syncLayouts ? ' syncScopesAvg=' + (perfAcc.syncScopes / perfAcc.syncLayouts).toFixed(1) + (perfAcc.syncWho ? ' syncWho=[' + perfAcc.syncWho + ']' : '') : '')
            + ' collectAvg=' + (perfAcc.collectMs / n).toFixed(2) + 'ms drawAvg=' + (perfAcc.drawMs / n).toFixed(2) + 'ms runBuilds=' + perfAcc.runBuilds + ' liveMax=' + perfAcc.liveMax
            + ' canvasAvg=' + (perfAcc.canvasMs / n).toFixed(2) + 'ms backdropAvg=' + (perfAcc.backdropMs / n).toFixed(2) + 'ms backdropN=' + perfAcc.backdropN + (perfAcc.backdropWho ? ' backdropWho=[' + perfAcc.backdropWho + ']' : '') + ' layerAvg=' + (perfAcc.layerMs / n).toFixed(2) + 'ms presentAvg=' + (perfAcc.presentMs / n).toFixed(2) + 'ms'
            + ' drawItemAvg=' + (perfAcc.drawItemMs / n).toFixed(2) + 'ms glyphsAvg=' + (perfAcc.glyphsMs / n).toFixed(2) + 'ms rendererDrawAvg=' + (perfAcc.rendererDrawMs / n).toFixed(2) + 'ms buildRunAvg=' + (perfAcc.buildRunMs / n).toFixed(2) + 'ms drawCalls=' + perfAcc.drawCalls
            + (perfAcc.buildWho ? ' buildWho=[' + perfAcc.buildWho + ']' : '')
            + ' paints=' + paints + ' layouts=' + layouts
            + (g ? ' gameAvg=' + (perfAcc.gameMs / g).toFixed(2) + 'ms gameMax=' + perfAcc.gameMaxMs.toFixed(2) + 'ms gameN=' + g : ' gameN=0'));
          perfAcc.frames = 0; perfAcc.frameMs = 0; perfAcc.maxFrameMs = 0;
          perfAcc.paintMs = 0; perfAcc.gpuMs = 0; perfAcc.layoutMs = 0;
          perfAcc.fullLayouts = 0; perfAcc.scopedLayouts = 0; perfAcc.layoutWho = '';
          perfAcc.syncLayoutMs = 0; perfAcc.syncLayouts = 0; perfAcc.syncScopes = 0; perfAcc.syncWho = '';
          perfAcc.collectMs = 0; perfAcc.drawMs = 0; perfAcc.runBuilds = 0; perfAcc.liveMax = 0;
          perfAcc.canvasMs = 0; perfAcc.backdropMs = 0; perfAcc.backdropN = 0; perfAcc.backdropWho = ""; perfAcc.buildWho = ""; perfAcc.layerMs = 0; perfAcc.presentMs = 0;
          perfAcc.drawItemMs = 0; perfAcc.glyphsMs = 0; perfAcc.rendererDrawMs = 0; perfAcc.buildRunMs = 0; perfAcc.drawCalls = 0;
          perfAcc.gameMs = 0; perfAcc.gameFrames = 0; perfAcc.gameMaxMs = 0;
        }
      }
      lastSyncLayout = null;
      lastLayoutScopes = null;
      pendingHandComposite = null;
      lastLayoutKind = 'none';
      lastLayoutWho = '';
      lastLayoutSources = '';
      forceUi = false;
      paints += 1;
      // 品牌加载页：首帧画出后留 450ms 展示窗口再摘（游戏自带加载页如皇战 #loading 会接棒显示）；
      // sticky（切换器持有期间）不自动摘——要顶到本 boot 被 stop 为止。
      if (bootLoadingNode && paints >= 2 && !bootLoadingSticky && !holdLoadingForDebug) {
        if (!bootLoadingFirstPaintAt) bootLoadingFirstPaintAt = performance.now();
        else if (performance.now() - bootLoadingFirstPaintAt > 450 && performance.now() - bootLoadingShownAt >= LOADING_MIN_MS) removeBootLoading();
      }
      // 画布内容由外部动画驱动：下一帧继续画，但**不**重排。
      forcePaint = lastFrame.dynamic === true;
    }
  };
  // 直绘模式下由游戏循环的 wrapped rAF 在 three 渲染之后驱动 paintFrame（见下方
  // scope 包装），保证同帧内先游戏后 UI；独立循环仅作兜底：游戏未接入循环、或
  // 未认领直绘（非全屏画布走纹理合成）时照常绘制。
  let directGameLoopSeen = false;
  const frame = (now) => {
    if (bootStopped) return;
    requestAnimationFrame(frame);
    if (directIntent && directActive && directGameLoopSeen) return;
    paintFrame(now);
  };
  requestAnimationFrame(frame);

  // 窗口尺寸变化：视口是布局与绘制的共同输入，重排一次并重建 GL 资源。
  // 少了它，页面只在首次加载的尺寸下正确（内嵌 iframe 拉伸、窗口拖拽、旋转都会错位）。
  let resizeQueued = false;
  const applyResize = () => {
    if (bootStopped) return;
    resizeQueued = false;
    const next = liveSize();
    const syncDpr = dprSyncEnabled();
    const nextDpr = syncDpr ? liveDpr() : 1;
    const plan = computeResizePlan(viewport, next, nextDpr, syncDpr);
    if (!plan.apply) return;
    viewport.width = next.width;
    viewport.height = next.height;
    if (plan.updateDpr) viewport.dpr = plan.dpr;
    try { textRegistry.setViewportBits?.(viewportBitsOf(viewport)); } catch { /* ignore */ }
    // 同步兼容层实时视口与 @media 环境：命中变化会清计算样式缓存；随后强制全量重排。
    try {
      if (plan.setViewportPayload) booted.dom.setViewport?.(plan.setViewportPayload);
      else booted.dom.setViewport?.({ width: next.width, height: next.height });
    } catch { /* 自定义平台缺少 shim 接口时仅依赖下方强制重排 */ }
    if (syncDpr) {
      // P0④ 清理联动：视口或 DPR 变化后取消过期 pending 模板 warm（P0② prewarm 复合键读共享 options.viewport）。
      try { v2TemplateWarmController?.cancelPendingTemplateWarm?.("resize"); } catch { /* ignore */ }
    }
    renderScale = computeRenderScale();
    canvas.width = Math.max(1, Math.round(next.width * renderScale));
    canvas.height = Math.max(1, Math.round(next.height * renderScale));
    canvas.style.width = next.width + "px";
    canvas.style.height = next.height + "px";
    renderer = createRectRenderer(gl, viewport.width, viewport.height, { directPresent: directActive, scale: renderScale });
    scene = createScenePainter({
      renderer, viewport, styleOf: sceneStyleOf, renderStyleOf: sceneRenderStyleOf, svgStyleText, rasterScale: renderScale,
      transformMatrix: compat.transformMatrix, transformOrigin: compat.transformOrigin,
      onImageReady: () => { forcePaint = true; if (!imageAwareRunInvalidationOn()) forceUi = true; }
    });
    // 新 renderer 的 backgroundImages 是空表：把已解码的整表回填回去（纹理仍在同一个 gl 上下文）。
    backgroundImages.attachRenderer(renderer);
    forceLayout = true;
    forcePaint = true;
  };
  const scheduleResize = () => {
    if (resizeQueued) return;
    resizeQueued = true;
    requestAnimationFrame(applyResize);
  };
  window.addEventListener("resize", scheduleResize);
  // 浏览器 DPR-only 变化（跨显示器移动/缩放但 CSS 宽高不变）监听；开关关闭或 matchMedia 缺失时不挂。
  const dprWatcher = bindResolutionWatcher({
    win: typeof window !== "undefined" ? window : null,
    getDpr: () => liveDpr(),
    enabled: dprSyncEnabled(),
    onChange: () => {
      if (bootStopped || !dprSyncEnabled()) return;
      scheduleResize();
    },
  });

  // 微信端品牌加载页：只在 wx 装（网页版启动快且不受影响）。动画全部走 rAF 时间驱动
  // （双环反向旋转 + 宝石呼吸 + 光晕漂移 + 进度条），最短展示 3 秒（LOADING_MIN_MS），
  // 真实加载更久则顺延到首帧后 450ms。
  // 返回大厅时同一节点复用（wx 平台的 __showExitLoading 钩子），保持进入/返回的品牌一致性。
  // 视觉：深青底 + 品牌绿/青光晕 + 低多边形宝石徽标 + 进度条，LOWPOLY 大厅同套色板。
  const showBootLoading = (labelText, sticky) => {
    if (sticky) bootLoadingSticky = true;
    // 立刻重绘：调用方（切换器/启动）期望 loading 在下一帧就出现，强制标脏 UI 与整帧，
    // 不等业务自己的动态帧标记（静态大厅 boot 没有 dynamic 驱动，照样立刻画出）。
    forcePaint = true;
    forceUi = true;
    if (bootLoadingNode) {
      try {
        if (bootLoadingLabelEl && labelText) bootLoadingLabelEl.textContent = labelText;
      } catch { /* 标签更新失败保持原样 */ }
      bootLoadingFirstPaintAt = 0;
      return;
    }
    try {
      const docEl = booted.dom.document;
      const wrap = docEl.createElement('div');
      const glowTop = docEl.createElement('div');
      const glowBottom = docEl.createElement('div');
      const stage = docEl.createElement('div');
      const halo = docEl.createElement('div');
      const badge = docEl.createElement('div');
      const padSvg = docEl.createElement('svg');
      const title = docEl.createElement('div');
      const label = docEl.createElement('div');
      const progressWrap = docEl.createElement('div');
      const progressFill = docEl.createElement('div');
      const percent = docEl.createElement('div');
      const sub = docEl.createElement('div');
      const gameTitle = String((compiled.html && compiled.html.title) || compiled.game || '游戏').replace(/\s*·\s*typora\s*$/i, '').trim();
      const setBase = (node, style) => { for (const key of Object.keys(style)) node.style[key] = style[key]; };
      const svgNode = (tag, attrs) => {
        const el = docEl.createElement(tag);
        for (const key of Object.keys(attrs)) el.setAttribute(key, attrs[key]);
        return el;
      };
      // 浅色乐园风：粉橙渐变手柄徽章（上下漂浮 + 背后光晕呼吸），无品牌语言。
      padSvg.setAttribute('viewBox', '0 0 48 48');
      padSvg.appendChild(svgNode('rect', { x: 7, y: 14, width: 34, height: 22, rx: 10, fill: '#ffffff' }));
      padSvg.appendChild(svgNode('rect', { x: 13, y: 21, width: 10, height: 3, rx: 1, fill: 'rgba(0,0,0,.25)' }));
      padSvg.appendChild(svgNode('rect', { x: 16.5, y: 17.5, width: 3, height: 10, rx: 1, fill: 'rgba(0,0,0,.25)' }));
      padSvg.appendChild(svgNode('circle', { cx: 32, cy: 21, r: 2.4, fill: 'rgba(0,0,0,.25)' }));
      padSvg.appendChild(svgNode('circle', { cx: 36, cy: 26, r: 2.4, fill: 'rgba(0,0,0,.25)' }));

      label.textContent = labelText || ('正在进入 ' + (gameTitle || '游戏'));
      title.textContent = '小游戏乐园';
      percent.textContent = 'LOADING 0%';
      sub.textContent = '精彩马上开始';

      setBase(wrap, {
        position: 'fixed', left: '0', right: '0', top: '0', bottom: '0', zIndex: '9999',
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
        gap: '12px', overflow: 'hidden',
        background: 'linear-gradient(165deg,#fdf2f8 0%,#eef2ff 48%,#e9fbf3 100%)'
      });
      setBase(glowTop, {
        position: 'absolute', left: '-140px', top: '-160px', width: '480px', height: '480px',
        borderRadius: '50%', pointerEvents: 'none',
        background: 'radial-gradient(circle at 50% 50%, rgba(236,72,153,.18), rgba(236,72,153,.05) 55%, rgba(236,72,153,0) 76%)'
      });
      setBase(glowBottom, {
        position: 'absolute', right: '-170px', bottom: '-180px', width: '520px', height: '520px',
        borderRadius: '50%', pointerEvents: 'none',
        background: 'radial-gradient(circle at 50% 50%, rgba(52,211,153,.20), rgba(52,211,153,.05) 55%, rgba(52,211,153,0) 76%)'
      });
      setBase(stage, { position: 'relative', width: '130px', height: '130px', marginBottom: '6px' });
      setBase(halo, {
        position: 'absolute', left: '5px', top: '5px', width: '120px', height: '120px',
        borderRadius: '60px', backgroundColor: 'rgba(236,72,153,.10)', pointerEvents: 'none'
      });
      setBase(badge, {
        position: 'absolute', left: '23px', top: '23px', width: '84px', height: '84px',
        borderRadius: '26px', display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: 'linear-gradient(135deg,#ec4899,#f59e0b)',
        boxShadow: '0 12px 26px rgba(236,72,153,.30), 0 4px 10px rgba(236,72,153,.16)'
      });
      setBase(padSvg, { width: '50px', height: '50px' });
      setBase(title, {
        color: '#23283a', fontSize: '24px', fontWeight: '800', letterSpacing: '3px',
        textAlign: 'center'
      });
      setBase(label, {
        color: '#6b7186', fontSize: '15px', fontWeight: '500', letterSpacing: '1px',
        textAlign: 'center', marginTop: '2px'
      });
      setBase(progressWrap, {
        position: 'relative', width: '200px', height: '6px', borderRadius: '3px',
        backgroundColor: '#eceaf4', overflow: 'hidden', marginTop: '16px'
      });
      setBase(progressFill, {
        position: 'absolute', left: '0', top: '0', width: '200px', height: '6px', borderRadius: '3px',
        background: 'linear-gradient(90deg,#ec4899,#f59e0b)', transformOrigin: '0% 50%'
      });
      setBase(percent, {
        color: '#9aa1b5', fontSize: '11px', fontWeight: '500',
        letterSpacing: '2px', textAlign: 'center', marginTop: '6px'
      });
      setBase(sub, {
        color: '#9aa1b5', fontSize: '11px', letterSpacing: '1px',
        textAlign: 'center', marginTop: '12px'
      });
      badge.appendChild(padSvg);
      stage.appendChild(halo);
      stage.appendChild(badge);
      progressWrap.appendChild(progressFill);
      wrap.appendChild(glowTop);
      wrap.appendChild(glowBottom);
      wrap.appendChild(stage);
      wrap.appendChild(title);
      wrap.appendChild(label);
      wrap.appendChild(progressWrap);
      wrap.appendChild(percent);
      wrap.appendChild(sub);
      root.appendChild(wrap);
      bootLoadingNode = wrap;
      bootLoadingLabelEl = label;
      if (perfEnabled) console.log('[typora-loading] show sticky=' + (sticky === true) + ' label=' + String(labelText || gameTitle || ''));
      // rAF 时间驱动：徽章上下漂浮 + 光晕呼吸 + 进度条/百分比（3s 窗口），只写 transform/文本。
      const spinStart = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') ? performance.now() : Date.now();
      bootLoadingShownAt = spinStart;
      let lastPct = -1;
      let glowTick = 0;
      const spinTick = () => {
        if (!bootLoadingNode) { bootLoadingTimer = null; return; }
        const now = (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') ? performance.now() : Date.now();
        const t = now - spinStart;
        try {
          badge.style.transform = 'translateY(' + (-7 * Math.sin(t / 320)).toFixed(2) + 'px)';
          halo.style.transform = 'scale(' + (1 + 0.12 * Math.sin(t / 420)).toFixed(3) + ')';
          // 光晕漂移降频（每 5 帧一次）：动画流畅度主要靠徽章/进度条，省下每帧两次样式写入。
          glowTick += 1;
          if (glowTick % 5 === 0) {
            glowTop.style.transform = 'translate(' + (16 * Math.sin(t / 1500)).toFixed(1) + 'px,' + (12 * Math.cos(t / 1700)).toFixed(1) + 'px)';
            glowBottom.style.transform = 'translate(' + (-14 * Math.sin(t / 1600)).toFixed(1) + 'px,' + (10 * Math.cos(t / 1400)).toFixed(1) + 'px)';
          }
          const pct = Math.min(100, Math.floor(t / 30));
          progressFill.style.transform = 'scaleX(' + (pct / 100).toFixed(3) + ')';
          if (pct !== lastPct) { percent.textContent = 'LOADING ' + pct + '%'; lastPct = pct; }
        } catch { /* 样式写入失败时静态展示 */ }
        bootLoadingTimer = requestAnimationFrame(spinTick);
      };
      bootLoadingTimer = requestAnimationFrame(spinTick);
      // 安全摘除：极端情况下 paintFrame 不再推进（静态游戏菜单）的兜底（不短于 3s 的最短窗口）。
      setTimeout(() => { if (!bootLoadingSticky && !holdLoadingForDebug) removeBootLoading(); }, 15000);
    } catch { bootLoadingNode = null; }
  };
  if (providedPlatform && !hideBootLoading) {
    showBootLoading(undefined, stickyBootLoading === true);
    try { platform.__showExitLoading = () => showBootLoading('正在返回游戏厅', true); } catch { /* 平台对象不可写时靠原生 loading */ }
  }
  // 5) 跑游戏脚本：原版 bundle 在 shadow 掉 DOM 全局的函数作用域里执行。
  const app = {
    engine: "typora",
    mode: "gl2-page",
    canvas, gl, get renderer() { return renderer; }, root, dom: booted.dom, platform, input,
    viewport, compiled, backgroundImages, prewarm: prewarmController, measure, textBatch,
    refresh() { forceLayout = true; forcePaint = true; forceUi = true; },
    resize: applyResize,
    // 同进程切换接口：stop() 拆除本代（幂等）；showBootLoading 供切换器在加载分包期间
    // 继续由本代画面顶住（无重启空窗、不用系统加载页）。
    stop: () => stopBoot(),
    showBootLoading: (label) => { if (!bootStopped) showBootLoading(label, true); },
    // 切换器在"新场景已就绪 + 最短展示窗口"满足后调用：loading 先出现、场景就绪才摘。
    hideBootLoading: () => { bootLoadingSticky = false; removeBootLoading(); },
    get stopped() { return bootStopped; },
    get lastFrame() { return lastFrame; },
    get stats() { return { layouts, paints }; }
  };
  globalThis.__typora = app;

  // 同进程切换拆除（集合入口切换器调用，stopBoot 声明提升供上方 app 字面量引用）：
  // 先停本代全部循环与回调入口（bootStopped + token），再毁音频、回收两处上下文的 GL
  // 对象。画布保留最后一帧（切换时为加载页），直到下一代首帧覆盖，无系统空窗。
  function stopBoot() {
    if (bootStopped) return;
    bootStopped = true;
    bootTokenObj.stopped = true;
    try { clearPrewarmWait(); } catch { /* ignore */ }
    try {
      if (v2TemplateWarmController && typeof v2TemplateWarmController.dispose === "function") v2TemplateWarmController.dispose("boot-stop");
    } catch { /* ignore */ }
    try { v2MetricsRevision?.dispose?.(); } catch { /* ignore */ }
    try { replayPendingTemplateWarmHook = null; cancelPendingTemplateWarmHook = null; } catch { /* ignore */ }
    if (warmCancelInputBound) {
      warmCancelInputBound = false;
      try { window.removeEventListener("pointerdown", onWarmCancelInput, true); } catch { /* ignore */ }
      try { window.removeEventListener("keydown", onWarmCancelInput, true); } catch { /* ignore */ }
      try { window.removeEventListener("touchstart", onWarmCancelInput, true); } catch { /* ignore */ }
    }
    try { prewarmController?.dispose?.(); } catch { /* 预热停止失败不挡切换 */ }
    // P0①b：在 P0④ warm dispose 清理完成之后移除 DPR matchMedia 监听。
    try { dprWatcher.dispose(); } catch { /* ignore */ }
    try { window.removeEventListener("resize", scheduleResize); } catch { /* ignore */ }
    try { removeBootLoading(); } catch { /* 加载节点已摘 */ }
    try { if (platform && typeof platform.__deactivate === 'function') platform.__deactivate(); } catch { /* 音频拆除失败不挡切换 */ }
    try { if (compat && typeof compat.disposeCompatGlContexts === 'function') compat.disposeCompatGlContexts(); } catch { /* 离屏上下文回收失败不挡切换 */ }
    let disposed = 0;
    try { if (renderer && typeof renderer.dispose === 'function') disposed = renderer.dispose(); } catch (error) { console.warn('[typora] renderer dispose 失败', error); }
    if (globalThis.__typora === app) { try { globalThis.__typora = null; } catch { /* 全局不可写 */ } }
    console.log('[typora] boot 已拆除 disposedGl=' + disposed);
  }

  const scope = { ...booted.dom.globals, window: booted.dom.window, document: booted.dom.document };
  // 裸 addEventListener/removeEventListener/dispatchEvent 在两条路径都注入 shim 窗口：
  // 浏览器路径若不注入，游戏脚本的裸监听会落到宿主真实 window，既绕过 shim 的
  // stopImmediatePropagation/文档委托（盒子头 Escape 第二次关闭暂停时 game-demo 的
  // keydown 仍在宿主 window 上执行并把状态切回暂停），也与 wx 路径行为不一致。
  // shim 窗口的监听支持 {signal} 且与输入层同源；wx 路径另有 AbortSignal 品牌检查问题
  // （模拟器 NW 宿主窗口会直接抛 Failed to convert value to 'AbortSignal'）。
  const shimWindow = booted.dom.window;
  if (shimWindow && typeof shimWindow.addEventListener === 'function') {
    scope.addEventListener = (type, handler, options) => shimWindow.addEventListener(type, handler, options);
  }
  if (shimWindow && typeof shimWindow.removeEventListener === 'function') {
    scope.removeEventListener = (type, handler) => shimWindow.removeEventListener(type, handler);
  }
  if (shimWindow && typeof shimWindow.dispatchEvent === 'function') {
    scope.dispatchEvent = (event) => shimWindow.dispatchEvent(event);
  }
  // wx：把实时视口注入游戏作用域。静态入口形参含 innerWidth/innerHeight 后游戏读到
  // 的是这里的值而不是 realm 全局——模拟器 realm 的全局 innerWidth 是哨兵值 1
  // （实测启动视口 390x844 而游戏 inner=undefined→宿主哨兵），three 按它 setSize(1,1)
  // 整屏黑、无报错（盒子头/皇室战争自建画布在模拟器全黑、真机同理不可靠）。
  // 网页版不注入：浏览器全局本身是准确且随窗口变化的。
  if (providedPlatform) {
    scope.innerWidth = viewport.width;
    scope.innerHeight = viewport.height;
    try {
      const info = typeof providedPlatform.getSystemInfoSync === "function" ? providedPlatform.getSystemInfoSync() : null;
      const dpr = Number(info && info.pixelRatio);
      if (dpr > 0) scope.devicePixelRatio = dpr;
    } catch { /* 保留兼容层 globals 里的 DPR */ }
    // AbortController/AbortSignal：wx-globals 已装到全局，但模拟器 realm 里全局
    // 赋值不一定可达游戏函数作用域，静态入口形参里也带一份才稳妥（盒子头开局即用）。
    if (typeof globalThis.AbortController === 'function') scope.AbortController = globalThis.AbortController;
    if (typeof globalThis.AbortSignal === 'function') scope.AbortSignal = globalThis.AbortSignal;
    // Path2D：真机 JSVM 无此全局（random-dice 画图标时 ReferenceError 整局崩溃），
    // wx-globals 已装记录-回放 shim；模拟器/浏览器有原生时注入原生（回放分支不触发）。
    // 入口经 options.path2D 显式传入优先：全局赋值在某些 realm 不生效时也能拿到类。
    const Path2DCtor = path2D || globalThis.Path2D;
    if (typeof Path2DCtor === 'function') scope.Path2D = Path2DCtor;
    // window.setTimeout/setInterval 同理在本代窗口上再包一层检查：shim 窗口的定时器
    // 委托全局setTimeout，NW realm 全局包装可能不生效时这一层仍挡得住（同进程切换）。
    try {
      if (shimWindow && typeof shimWindow.setTimeout === 'function') {
        const rawST = shimWindow.setTimeout;
        shimWindow.setTimeout = (fn, ms, ...args) => (bootStopped ? 0 : rawST(() => { if (!bootStopped) fn(...args); }, ms));
      }
      if (shimWindow && typeof shimWindow.setInterval === 'function') {
        const rawSI = shimWindow.setInterval;
        const rawCI = typeof shimWindow.clearInterval === 'function' ? shimWindow.clearInterval.bind(shimWindow) : null;
        shimWindow.setInterval = (fn, ms, ...args) => {
          let id = 0;
          id = rawSI(() => {
            if (bootStopped) { if (rawCI) rawCI(id); return; }
            fn(...args);
          }, ms);
          return id;
        };
      }
    } catch { /* 窗口不可写时靠全局包装兜底 */ }
    // history：裸用 history.replaceState 在 wx 里是 ReferenceError（盒子头开局在
    // session 建好后写 URL 抛错，catch 吞掉但 in-game 类没加上，菜单盖住对局）。
    // 小游戏没有地址栏，给 no-op 形状即可；真机返回大厅走 restartMiniProgram 不靠它。
    if (typeof scope.history === 'undefined') {
      scope.history = {
        state: null,
        length: 1,
        pushState() {},
        replaceState() {},
        back() {},
        forward() {},
        go() {}
      };
    }
  }
  const names = Object.keys(scope).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
  const source = await scriptPromise;
  // 直绘共用同一 GL 上下文时，three 的内部状态缓存（纹理单元绑定、blend/depth
  // 开关等）以它上次渲染结束时的状态为前提；typora 绘制会改动这些状态且不会
  // 恢复，下一帧 three 按缓存跳过重设就会采到错误资源（贴图消失的典型症状）。
  // 故在每轮 three 回调前后做状态快照/恢复：回调前恢复 three 的世界，回调后
  // 把 three 的收尾状态存下来，typora 随后自由改状态。
  const GL_STATE_UNITS = Math.max(8, Math.min(16, gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS) || 8));
  // getParameter 对某些项（如无绑定时的 VAO）返回 null；Array.from 在 SWC 转译后
  // 对 null 会抛错（实测），手动拷贝并给兜底值。
  const copyGlArray = (value, fallback) => {
    if (!value) return fallback.slice();
    const out = [];
    for (let i = 0; i < value.length; i += 1) out.push(value[i]);
    return out.length ? out : fallback.slice();
  };
  // 活跃纹理单元靠包装追踪，不依赖设备对 ACTIVE_TEXTURE 的查询。three 的
  // 活跃单元缓存只在它自己调用 activeTexture 时更新，故回调结束时跟踪值恰等于
  // 其缓存信念，恢复时按跟踪值拨回即可与缓存同步。
  let trackedActiveTexture = gl.TEXTURE0;
  if (directIntent) {
    try {
      const origActiveTexture = gl.activeTexture.bind(gl);
      const wrapper = (slot) => { trackedActiveTexture = slot; return origActiveTexture(slot); };
      let installed = false;
      try { Object.defineProperty(gl, 'activeTexture', { value: wrapper, writable: true, configurable: true }); installed = gl.activeTexture === wrapper; } catch { /* 继续试赋值 */ }
      if (!installed) { try { gl.activeTexture = wrapper; installed = gl.activeTexture === wrapper; } catch { /* 只读保持原样 */ } }
      if (!installed) trackedActiveTexture = null;
    } catch { trackedActiveTexture = null; }
  }
  const saveGlState = () => {
    const s = { units: [], samplers: [], cubeUnits: [] };
    s.activeTexture = trackedActiveTexture != null ? trackedActiveTexture : gl.getParameter(gl.ACTIVE_TEXTURE);
    for (let i = 0; i < GL_STATE_UNITS; i += 1) {
      gl.activeTexture(gl.TEXTURE0 + i);
      s.units.push(gl.getParameter(gl.TEXTURE_BINDING_2D));
      s.cubeUnits.push(typeof gl.TEXTURE_BINDING_CUBE_MAP === 'number' ? gl.getParameter(gl.TEXTURE_BINDING_CUBE_MAP) : null);
      s.samplers.push(typeof gl.SAMPLER_BINDING === 'number' ? gl.getParameter(gl.SAMPLER_BINDING) : null);
    }
    gl.activeTexture(s.activeTexture);
    s.framebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    s.readFramebuffer = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    s.drawFramebuffer = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
    s.program = gl.getParameter(gl.CURRENT_PROGRAM);
    s.vao = typeof gl.bindVertexArray === 'function' ? gl.getParameter(gl.VERTEX_ARRAY_BINDING) : null;
    s.arrayBuffer = gl.getParameter(gl.ARRAY_BUFFER_BINDING);
    s.elementArrayBuffer = gl.getParameter(gl.ELEMENT_ARRAY_BUFFER_BINDING);
    s.pixelUnpackBuffer = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
    s.pixelPackBuffer = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
    s.renderbuffer = gl.getParameter(gl.RENDERBUFFER_BINDING);
    s.transformFeedbackBuffer = typeof gl.TRANSFORM_FEEDBACK_BUFFER_BINDING === 'number' ? gl.getParameter(gl.TRANSFORM_FEEDBACK_BUFFER_BINDING) : null;
    s.uniformBuffer = typeof gl.UNIFORM_BUFFER_BINDING === 'number' ? gl.getParameter(gl.UNIFORM_BUFFER_BINDING) : null;
    s.copyReadBuffer = typeof gl.COPY_READ_BUFFER_BINDING === 'number' ? gl.getParameter(gl.COPY_READ_BUFFER_BINDING) : null;
    s.copyWriteBuffer = typeof gl.COPY_WRITE_BUFFER_BINDING === 'number' ? gl.getParameter(gl.COPY_WRITE_BUFFER_BINDING) : null;
    s.viewport = copyGlArray(gl.getParameter(gl.VIEWPORT), [0, 0, gl.drawingBufferWidth || viewport.width, gl.drawingBufferHeight || viewport.height]);
    s.scissorBox = copyGlArray(gl.getParameter(gl.SCISSOR_BOX), s.viewport);
    s.scissorTest = gl.isEnabled(gl.SCISSOR_TEST);
    s.blend = gl.isEnabled(gl.BLEND);
    s.blendSrcRgb = gl.getParameter(gl.BLEND_SRC_RGB);
    s.blendDstRgb = gl.getParameter(gl.BLEND_DST_RGB);
    s.blendSrcAlpha = gl.getParameter(gl.BLEND_SRC_ALPHA);
    s.blendDstAlpha = gl.getParameter(gl.BLEND_DST_ALPHA);
    s.blendEqRgb = gl.getParameter(gl.BLEND_EQUATION_RGB);
    s.blendEqAlpha = gl.getParameter(gl.BLEND_EQUATION_ALPHA);
    s.colorMask = copyGlArray(gl.getParameter(gl.COLOR_WRITEMASK), [true, true, true, true]);
    s.depthTest = gl.isEnabled(gl.DEPTH_TEST);
    s.depthFunc = gl.getParameter(gl.DEPTH_FUNC);
    s.depthMask = gl.getParameter(gl.DEPTH_WRITEMASK);
    s.stencilTest = gl.isEnabled(gl.STENCIL_TEST);
    s.stencilFuncFront = gl.getParameter(gl.STENCIL_FUNC);
    s.stencilFuncBack = gl.getParameter(gl.STENCIL_BACK_FUNC);
    s.stencilRefFront = gl.getParameter(gl.STENCIL_REF_VALUE);
    s.stencilRefBack = gl.getParameter(gl.STENCIL_BACK_REF_VALUE);
    s.stencilValueMaskFront = gl.getParameter(gl.STENCIL_VALUE_MASK);
    s.stencilValueMaskBack = gl.getParameter(gl.STENCIL_BACK_VALUE_MASK);
    s.stencilWriteMaskFront = gl.getParameter(gl.STENCIL_WRITEMASK);
    s.stencilWriteMaskBack = gl.getParameter(gl.STENCIL_BACK_WRITEMASK);
    s.stencilFailFront = gl.getParameter(gl.STENCIL_FAIL);
    s.stencilFailBack = gl.getParameter(gl.STENCIL_BACK_FAIL);
    s.stencilDepthFailFront = gl.getParameter(gl.STENCIL_PASS_DEPTH_FAIL);
    s.stencilDepthFailBack = gl.getParameter(gl.STENCIL_BACK_PASS_DEPTH_FAIL);
    s.stencilDepthPassFront = gl.getParameter(gl.STENCIL_PASS_DEPTH_PASS);
    s.stencilDepthPassBack = gl.getParameter(gl.STENCIL_BACK_PASS_DEPTH_PASS);
    s.cullFace = gl.isEnabled(gl.CULL_FACE);
    s.frontFace = gl.getParameter(gl.FRONT_FACE);
    s.blendColor = copyGlArray(gl.getParameter(gl.BLEND_COLOR), [0, 0, 0, 0]);
    s.polygonOffset = gl.isEnabled(gl.POLYGON_OFFSET_FILL);
    s.polygonFactor = gl.getParameter(gl.POLYGON_OFFSET_FACTOR);
    s.polygonUnits = gl.getParameter(gl.POLYGON_OFFSET_UNITS);
    s.sampleCoverage = gl.isEnabled(gl.SAMPLE_COVERAGE);
    s.sampleCoverageValue = gl.getParameter(gl.SAMPLE_COVERAGE_VALUE);
    s.sampleCoverageInvert = gl.getParameter(gl.SAMPLE_COVERAGE_INVERT);
    s.sampleAlphaToCoverage = typeof gl.SAMPLE_ALPHA_TO_COVERAGE === 'number' ? gl.isEnabled(gl.SAMPLE_ALPHA_TO_COVERAGE) : null;
    s.depthRange = copyGlArray(gl.getParameter(gl.DEPTH_RANGE), [0, 1]);
    s.clearDepth = gl.getParameter(gl.DEPTH_CLEAR_VALUE);
    s.clearStencil = gl.getParameter(gl.STENCIL_CLEAR_VALUE);
    s.clearColor = copyGlArray(gl.getParameter(gl.CLEAR_COLOR), [0, 0, 0, 1]);
    s.flipY = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
    s.premultiply = gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL);
    s.unpackAlign = gl.getParameter(gl.UNPACK_ALIGNMENT);
    s.packAlign = gl.getParameter(gl.PACK_ALIGNMENT);
    s.packFlipY = gl.getParameter(gl.PACK_FLIP_Y_WEBGL);
    return s;
  };
  const restoreGlState = (s) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.framebuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, s.readFramebuffer);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, s.drawFramebuffer);
    gl.viewport(s.viewport[0], s.viewport[1], s.viewport[2], s.viewport[3]);
    gl.scissor(s.scissorBox[0], s.scissorBox[1], s.scissorBox[2], s.scissorBox[3]);
    if (s.scissorTest) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
    gl.useProgram(s.program);
    if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(s.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, s.arrayBuffer);
    // ELEMENT_ARRAY_BUFFER 属于当前 VAO。typora 使用自有 VAO，切回 three 的 VAO
    // 时其元素缓冲会随 VAO 一并恢复，无需再显式绑定。真机对该项的 getParameter
    // 会读回 null（图标 draw 时 elementBuf#0），若把 null 写回就会永久清掉 three
    // 图标 VAO 的索引缓冲，而 BindingStates 缓存不会重绑，drawElements 静默落空。
    if (s.elementArrayBuffer) gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, s.elementArrayBuffer);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, s.pixelUnpackBuffer);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, s.pixelPackBuffer);
    gl.bindRenderbuffer(gl.RENDERBUFFER, s.renderbuffer);
    if (typeof gl.TRANSFORM_FEEDBACK_BUFFER_BINDING === 'number') gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, s.transformFeedbackBuffer);
    if (typeof gl.UNIFORM_BUFFER_BINDING === 'number') gl.bindBuffer(gl.UNIFORM_BUFFER, s.uniformBuffer);
    if (typeof gl.COPY_READ_BUFFER_BINDING === 'number') gl.bindBuffer(gl.COPY_READ_BUFFER, s.copyReadBuffer);
    if (typeof gl.COPY_WRITE_BUFFER_BINDING === 'number') gl.bindBuffer(gl.COPY_WRITE_BUFFER, s.copyWriteBuffer);
    // 纹理绑定恢复：渲染器用高单元（texBase>0）时绝不碰低单元；低单元由
    // three 自己维护，typora 从不触碰。设备 GL 层可能把绑定对象读成 null，
    // 不可信的 null 不写回；高单元的 saved 为 null 时同样跳过。
    const texBase = (renderer && renderer.texBase) || 0;
    s.units.forEach((tex, i) => {
      if (tex == null) return;
      if (texBase > 0 && i < texBase) return;
      gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tex);
    });
    if (texBase === 0 && gl.TEXTURE_BINDING_CUBE_MAP !== undefined && s.cubeUnits) s.cubeUnits.forEach((tex, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_CUBE_MAP, tex); });
    gl.activeTexture(s.activeTexture);
    if (texBase === 0 && typeof gl.bindSampler === 'function' && s.samplers) s.samplers.forEach((sam, i) => { try { gl.bindSampler(i, sam); } catch { /* 驱动不支持时跳过 */ } });
    if (s.blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
    gl.blendFuncSeparate(s.blendSrcRgb, s.blendDstRgb, s.blendSrcAlpha, s.blendDstAlpha);
    gl.blendEquationSeparate(s.blendEqRgb, s.blendEqAlpha);
    gl.colorMask(s.colorMask[0], s.colorMask[1], s.colorMask[2], s.colorMask[3]);
    if (s.depthTest) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
    gl.depthFunc(s.depthFunc);
    gl.depthMask(s.depthMask);
    if (s.stencilTest) gl.enable(gl.STENCIL_TEST); else gl.disable(gl.STENCIL_TEST);
    gl.stencilFuncSeparate(gl.FRONT, s.stencilFuncFront, s.stencilRefFront, s.stencilValueMaskFront);
    gl.stencilFuncSeparate(gl.BACK, s.stencilFuncBack, s.stencilRefBack, s.stencilValueMaskBack);
    gl.stencilMaskSeparate(gl.FRONT, s.stencilWriteMaskFront);
    gl.stencilMaskSeparate(gl.BACK, s.stencilWriteMaskBack);
    gl.stencilOpSeparate(gl.FRONT, s.stencilFailFront, s.stencilDepthFailFront, s.stencilDepthPassFront);
    gl.stencilOpSeparate(gl.BACK, s.stencilFailBack, s.stencilDepthFailBack, s.stencilDepthPassBack);
    if (s.cullFace) gl.enable(gl.CULL_FACE); else gl.disable(gl.CULL_FACE);
    gl.frontFace(s.frontFace);
    gl.blendColor(s.blendColor[0], s.blendColor[1], s.blendColor[2], s.blendColor[3]);
    if (s.polygonOffset) gl.enable(gl.POLYGON_OFFSET_FILL); else gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(s.polygonFactor, s.polygonUnits);
    if (s.sampleCoverage) gl.enable(gl.SAMPLE_COVERAGE); else gl.disable(gl.SAMPLE_COVERAGE);
    gl.sampleCoverage(s.sampleCoverageValue, s.sampleCoverageInvert);
    if (s.sampleAlphaToCoverage !== null && typeof gl.SAMPLE_ALPHA_TO_COVERAGE === 'number') {
      if (s.sampleAlphaToCoverage) gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); else gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    }
    gl.depthRange(s.depthRange[0], s.depthRange[1]);
    gl.clearDepth(s.clearDepth);
    gl.clearStencil(s.clearStencil);
    gl.clearColor(s.clearColor[0], s.clearColor[1], s.clearColor[2], s.clearColor[3]);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, s.flipY);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, s.premultiply);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, s.unpackAlign);
    gl.pixelStorei(gl.PACK_ALIGNMENT, s.packAlign);
    gl.pixelStorei(gl.PACK_FLIP_Y_WEBGL, s.packFlipY);
  };
  const resetGlStateToDefaults = () => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    gl.viewport(0, 0, gl.drawingBufferWidth || viewport.width, gl.drawingBufferHeight || viewport.height);
    gl.disable(gl.BLEND);
    // 深度测试/面剔除必须与 three WebGLState 构造器的缓存初值一致（开）：
    // three 的 enable/disable 按 JS 缓存跳过重复调用，实际状态一旦与缓存相反
    // 将永远同步不回来（实测：深度测试被 typora 首帧关闭后，直绘帧里 three
    // 全部 draw 都在无深度测试下执行，侧壁覆盖顶盖）。其余能力项 three 首帧
    // 都会经 setMaterial 自行同步，关初始值安全。
    gl.enable(gl.DEPTH_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.disable(gl.SCISSOR_TEST);
    gl.blendFunc(gl.ONE, gl.ZERO);
    gl.colorMask(true, true, true, true);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.frontFace(gl.CCW);
    gl.clearColor(0, 0, 0, 1);
    gl.useProgram(null);
    if (typeof gl.bindVertexArray === 'function') gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindRenderbuffer(gl.RENDERBUFFER, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.PACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 4);
  };
  let savedGlState = null;
  if (directIntent && typeof scope.requestAnimationFrame === 'function') {
    // 直绘排序：游戏循环回调之后再画 UI（同帧内 three 先行、UI 混合叠加在上）。
    // 认领在游戏脚本执行期间发生（three 建上下文时判定全屏），故包装须在脚本
    // 执行前装好，是否真正驱动 paintFrame 由 directActive 在回调时决定。
    const platformRaf = scope.requestAnimationFrame;
    const wrappedRaf = (cb) => {
      if (bootStopped) return 0;
      return platformRaf((ts) => {
      if (bootStopped) return;
      if (directActive) {
        try {
          if (savedGlState) restoreGlState(savedGlState);
          else resetGlStateToDefaults();
        } catch {
          savedGlState = null;
        }
      }
      const perfT0 = perfEnabled ? performance.now() : 0;
      const result = cb(ts);
      if (perfEnabled) {
        const cost = performance.now() - perfT0;
        perfAcc.gameMs += cost;
        perfAcc.gameFrames += 1;
        if (cost > perfAcc.gameMaxMs) perfAcc.gameMaxMs = cost;
        if (cost >= 40) console.log('[typora-perf-spike] gameCb=' + cost.toFixed(1) + 'ms t=' + Math.round(performance.now() / 1000) + 's');
      }
      directGameLoopSeen = true;
      activateDirectIfClaimed();
      if (directActive) {
        try { savedGlState = saveGlState(); } catch { savedGlState = null; }
        paintFrame(ts);
      }
      return result;
      });
    };
    scope.requestAnimationFrame = wrappedRaf;
    if (scope.window) {
      try { scope.window.requestAnimationFrame = wrappedRaf; } catch { /* 只读 window 保持原样 */ }
    }
  }
  let runPromise = null;
  try {
    if (runGame) {
      runPromise = runGame(scope);
    } else {
      // 网页版：普通 bundle 继续用 Function 同步执行（参数遮蔽 compat 全局）；含顶层 await
      // 的 ESM 风格 bundle（metro-dash）Classic Function 解析失败时回退 AsyncFunction，
      // 仍在同一参数作用域内运行且保留 await 前的同步时序（见 script-runner.js）。
      // 小游戏真机走上面的 runGame 静态入口，不经过这里。
      const runner = createGameScriptRunner(source, names);
      if (runner.mode === "async") console.log("[typora] 游戏脚本含顶层 await：改用 AsyncFunction 作用域执行");
      runPromise = runner.run(...names.map((name) => scope[name]));
    }
  } catch (error) {
    globalThis.__typoraError = error;
    console.error("[typora-wx] 游戏脚本异常 (" + (error && error.name) + ")", error && error.stack ? String(error.stack) : String(error));
    throw error;
  }
  // 全屏游戏画布在建上下文的同步阶段即已认领直绘（three 创建 renderer 时）；
  // 入口若有顶层 await（如 clash 加载模型），必须在等待其完成前就开启直绘呈现，
  // 否则等待期间 UI 以纹理模式逻辑视口 blit 到屏幕一角且帧间被 three 清空（闪烁）。
  directActive = directIntent && platform.__directClaimed === true;
  // 启动诊断：排版视口与游戏代码里读到的 innerWidth 分开打——模拟器 realm 里后者
  // 可能是哨兵值 1，three 按它建画布/相机就会整屏黑且无任何报错。
  try {
    console.log('[typora-wx] 启动视口=' + viewport.width + 'x' + viewport.height
      + ' 游戏inner=' + (scope && scope.innerWidth) + 'x' + (scope && scope.innerHeight)
      + ' 直绘=' + directActive);
  } catch { /* 诊断日志不挡启动 */ }
  if (directActive) {
    renderer.setDirectPresent(true);
    console.log('[typora-wx] 直绘合成已启用（全屏游戏画布与 UI 共用上屏画布）');
  }
  try {
    await runPromise;
  } catch (error) {
    globalThis.__typoraError = error;
    // 堆栈打全：devtools 控制台对 Error 对象只显示前几帧，字符串才能看到脚本内行号。
    console.error("[typora-wx] 游戏脚本异常 (" + (error && error.name) + ")", error && error.stack ? String(error.stack) : String(error));
    removeBootLoading();
    throw error;
  }
  // #189：网页/wx 两条注入路径的游戏脚本均已执行完；补发 DOMContentLoaded（默认开，独立回退开关在 shim）。
  try {
    if (booted && booted.dom && typeof booted.dom.fireDomContentLoaded === "function") {
      booted.dom.fireDomContentLoaded();
    }
  } catch (error) {
    try { console.error("[typora] DOMContentLoaded 派发异常", error && error.message ? error.message : error); } catch { /* ignore */ }
  }
  schedulePrewarmStart();
  // 入口脚本跑完后**不要同步摘**加载页：第二次进入同一款游戏（模块已缓存、bundle 执行
  // 很快）时同步摘会让加载页存活不到一帧，看起来"第二次切换没有 loading"。统一给
  // 约 0.7s 的可见窗口再摘（paintFrame 的首帧+450ms 路径可能更早摘，二者都非 sticky 才执行；
  // 静态大厅 boot 之后不再 paint 时也靠这个定时器兜底摘除，不会永久盖住）。
  if (!holdLoadingForDebug) {
    const elapsed = bootLoadingShownAt ? performance.now() - bootLoadingShownAt : LOADING_MIN_MS;
    setTimeout(() => { if (!bootLoadingSticky) removeBootLoading(); }, Math.max(0, LOADING_MIN_MS - elapsed));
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
