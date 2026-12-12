/**
 * WebGL 上下文创建：优先 WebGL2，失败时退回 WebGL1（微信小游戏主流只有 WebGL1）。
 *
 * `forceGL1` 用于在浏览器里验证 GL1 路径（`?gl=1` 或 `globalThis.__typoraForceWebGL1`）。
 * 两条路径对渲染器完全透明：MSAA/blit 由 capability 自动降级。
 */
export function createGLContext(canvas, options = {}) {
  const forceGL1 = options.forceGL1 === true;
  const attrs = {
    alpha: false,
    antialias: true,
    // 直绘合成时同一上下文还要给 three 用，three 需要深度缓冲；默认仍为 false（省内存）。
    depth: options.depth === true,
    stencil: true,
    premultipliedAlpha: false,
    // 直绘时 three 与 typora 在同一任务内先后绘制并呈现，保留缓冲只会强制
    // 每帧 resolve（真机实测 three 回调从约 3ms 涨到约 15ms）；关掉。
    preserveDrawingBuffer: options.depth !== true
  };
  let gl = null;
  if (!forceGL1) {
    gl = canvas.getContext("webgl2", attrs);
    if (gl) return { gl, version: 2 };
  }
  gl = canvas.getContext("webgl", attrs) || canvas.getContext("experimental-webgl", attrs);
  if (!gl) return { gl: null, version: 0 };
  return { gl, version: 1 };
}

/** 页面侧是否强制走 WebGL1：`?gl=1` 或全局开关（供工具注入）。 */
export function wantsGL1(search = typeof location !== "undefined" ? location.search : "") {
  if (typeof globalThis !== "undefined" && globalThis.__typoraForceWebGL1 === true) return true;
  return /(?:^|[?&])gl=1(?:&|$)/.test(String(search || ""));
}
