/**
 * typora 的游戏运行时（页面侧）。
 *
 * 分工：
 *   编译产物 + DOM shim + 级联 + 事件  ← 兼容层（switch 的 src/，平台无关，typora 不重写）
 *   布局                              ← typora 的 Rust 内核（wasm）
 *   绘制                              ← typora 的 WebGL2 渲染器（src/gl/renderer.js）
 *
 * 与 switch 的 canvas2d 宿主不同：这里没有离屏 2D 画布，UI 直接由 GL2 画到屏幕画布上；
 * 游戏自己的 <canvas>（three 的 #stage）每帧当纹理叠进去。
 */
import { createRustBackend } from "../layout/rust-backend.js";
import { createTextMeasure } from "../text/measure.js";
import { createRectRenderer } from "../gl/renderer.js";
import { createScenePainter } from "./scene.js";
import { cssStyleOf } from "./css.js";
import { parseColor } from "../background.js";

/** 兼容层里的模块：运行时前缀由构建工具生成，页面目录一变这里不用改。 */
async function loadCompat(base) {
  const at = base.replace(/\/+$/, "");
  const [bootModule, platformModule, layoutModule, hostModule, dirtyModule, treeModule, eventModule] = await Promise.all([
    import(at + "/boot.js"),
    import(at + "/platform/browser.js"),
    import(at + "/layout/index.js"),
    import(at + "/ui/layout-host.js"),
    import(at + "/ui/painter.js"),
    import(at + "/ui/tree.js"),
    import(at + "/ui/events.js")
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
    createInput: eventModule.createInput
  };
}

export async function startTypora(options = {}) {
  const {
    compatBase, wasmUrl, compiledUrl = "./compiled.json", scriptUrl = "./game.iife.js",
    installGlobals = true
  } = options;
  if (!compatBase) throw new Error("[typora] 缺少 compatBase");
  if (!wasmUrl) throw new Error("[typora] 缺少 wasmUrl");

  // 前缀是相对**页面**写的（../src、../../switch/src），而动态 import 会按
  // 「导入方模块」的 URL 解析——那会少掉一层目录（/typora/switch/src）。
  // 统一先按 document.baseURI 解成绝对 URL。
  const compatUrl = new URL(String(compatBase).replace(/\/+$/, "") + "/", document.baseURI).href;
  const wasmHref = new URL(wasmUrl, document.baseURI).href;
  const compat = await loadCompat(compatUrl);
  const compiled = await (await fetch(compiledUrl)).json();
  const viewport = compiled.viewport || { width: window.innerWidth, height: window.innerHeight };

  // 1) 屏幕画布：整页可见面就是它。
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(viewport.width));
  canvas.height = Math.max(1, Math.round(viewport.height));
  canvas.style.width = canvas.width + "px";
  canvas.style.height = canvas.height + "px";
  canvas.style.display = "block";
  document.body.appendChild(canvas);
  const gl = canvas.getContext("webgl2", {
    alpha: false, antialias: true, depth: false, stencil: true, premultipliedAlpha: false, preserveDrawingBuffer: true
  });
  if (!gl) throw new Error("[typora] WebGL2 不可用");

  // 2) 平台 + 兼容层启动：DOM shim、级联、canvas 节点。
  const platform = compat.createBrowserPlatform({ win: window, doc: document });
  const booted = compat.boot({ platform, compiled, installGlobals });
  const root = booted.root;

  // 3) 布局换成 Rust 内核。
  const bytes = await (await fetch(wasmHref)).arrayBuffer();
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const api = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const kernel = {
    layout(request) {
      const input = encoder.encode(JSON.stringify(request));
      const pointer = api.alloc(input.length);
      new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
      const length = api.layout_len(pointer, input.length);
      return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
    }
  };
  const measure = createTextMeasure();
  const styleOfNode = (node) => compat.layoutStyleOf(node) || node.style || {};
  compat.registerBackend("rust", () => createRustBackend({
    kernel,
    // 度量要 CSS 文本：计算样式里长度是数字，直接拼字体串会造出 "700 17 Segoe UI"。
    measure: (style, text, node) => measure.measure(cssStyleOf(style), text, node),
    advances: (style, text, node) => measure.advances(cssStyleOf(style), text, node),
    styleOf: styleOfNode
  }));
  compat.setDefaultBackend("rust", {});

  // 游戏代码会用 clientWidth / getBoundingClientRect：几何读取必须先排版。
  compat.setLayoutHost(() => {
    if (!root.dirty || !root.dirty.layout) return false;
    compat.layout(root, viewport);
    return true;
  });

  // 4) 绘制换成 GL2。
  const renderer = createRectRenderer(gl, viewport.width, viewport.height);
  // 绘制吃**级联**样式：运行时创建的节点（关卡卡、徽标）样式袋是空的，用袋子画不出
  // 背景与边框。缺省背景由 css.js 兜底成 transparent，不会再把整页刷黑。
  const scene = createScenePainter({ renderer, viewport, styleOf: styleOfNode });
  const bodyStyle = styleOfNode(root);
  const background = parseColor(bodyStyle.backgroundColor || "#05070c");

  // 输入：指针事件打在可见画布上，命中测试走保留树（和 canvas2d 宿主同一套 events 层）。
  const input = compat.createInput(platform, () => root, () => canvas);

  let forceDirty = true;
  let lastFrame = null;
  const frame = () => {
    const dirty = forceDirty || compat.isDirty(root);
    if (dirty) {
      compat.layout(root, viewport);
      const paintFlags = globalThis.__typoraPaintFlags || {};
      lastFrame = scene.paint(root, { background, skipText: paintFlags.skipText === true, skipBoxes: paintFlags.skipBoxes === true });
      forceDirty = false;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // 5) 跑游戏脚本：原版 bundle 在 shadow 掉 DOM 全局的函数作用域里执行。
  const app = {
    engine: "typora",
    mode: "gl2-page",
    canvas, gl, renderer, root, dom: booted.dom, platform, input,
    viewport, compiled,
    refresh() { forceDirty = true; },
    get lastFrame() { return lastFrame; }
  };
  globalThis.__typora = app;

  const scope = { ...booted.dom.globals, window: booted.dom.window, document: booted.dom.document };
  const names = Object.keys(scope).filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const source = await (await fetch(scriptUrl)).text();
  const run = new AsyncFunction(...names, source);
  try {
    await run(...names.map((name) => scope[name]));
  } catch (error) {
    globalThis.__typoraError = error;
    throw error;
  }
  return app;
}

export default startTypora;