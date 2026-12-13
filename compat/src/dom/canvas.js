/**
 * `<canvas>` node for the retained tree (CONTRACTS 2.4).
 *
 * width/height are the drawing-buffer size (CSS px, no DPR scaling: the game
 * owns that decision) and stay in sync with the platform canvas. They are also
 * the element's intrinsic size: layout uses them when CSS leaves a size auto,
 * and author CSS always wins, exactly like a browser canvas element.
 */

import { UINode } from '../ui/tree.js';

export const CANVAS_DEFAULT_WIDTH = 300;
export const CANVAS_DEFAULT_HEIGHT = 150;

const WRAPPED_CONTEXTS = new WeakMap();

// toDataURL 产出的画布登记：游戏常用「画图标到 canvas → toDataURL → 设为 img.src」
// 飞入动画，真机上 wx.createImage 解码 data URL 迟迟不可见（动画在播但图不显，
// 体感为点击后延迟数百毫秒才动）。平台 loadImage 命中登记时直接用画布作纹理源。
const dataUrlCanvases = new Map();
export function getCanvasForDataUrl(url) {
  return dataUrlCanvases.get(String(url)) || null;
}

/**
 * 安装补丁方法：优先 defineProperty（实例自有属性遮蔽原型方法），再退回赋值，
 * 装完回读验证。真机 GL 宿主对象的方法可能不可赋值（sloppy 模式静默失败），
 * 只赋值会让补丁悄悄失效——three 上传 compat 节点纹理时拿到空纹理（牌面无图案）。
 */
function installPatchedMethod(gl, name, patched) {
  try {
    Object.defineProperty(gl, name, { value: patched, writable: true, configurable: true });
  } catch { /* 继续试赋值 */ }
  if (gl[name] === patched) return true;
  try { gl[name] = patched; } catch { /* 只读方法保持原样 */ }
  return gl[name] === patched;
}

/** CanvasNode / image shims must be unwrapped before native drawImage calls. */
function unwrapSource(value) {
  if (value && typeof value === 'object') {
    const ref = value.attrs && value.attrs.canvasRef;
    if (ref) return ref;
    if (value._source) return value._source;
  }
  return value;
}

/**
 * Native 2D contexts reject both a foreign `this` and wrapped canvas nodes.
 * The proxy binds methods and unwraps canvas arguments once, so games calling
 * `ctx.drawImage(offscreenNode, ...)` keep working unchanged.
 */
const SOURCE_FIRST = new Set(['drawImage', 'createPattern']);
// 真机 JSVM 无 Path2D 全局，wx-globals 的 shim 只记录命令；fill/stroke/clip
// 收到 shim 路径时回放到真实上下文（原生 Path2D 对象保持原样透传）。
const PATH_ARG_METHODS = new Set(['fill', 'stroke', 'clip']);
// Every texture upload overload takes the source last: three.js hands over the
// canvas *node* it was given, and a native gl call rejects anything that is not
// a real canvas (that was the "THREE.WebGLState: texSubImage2D" failure).
const SOURCE_LAST = new Set([
  'texImage2D', 'texSubImage2D', 'texStorage2D', 'texStorage3D',
  'compressedTexImage2D', 'compressedTexSubImage2D'
]);

/**
 * Patch a WebGL context in place instead of proxying it.
 *
 * three.js picks its shader dialect with `gl instanceof WebGL2RenderingContext`;
 * a Proxy is not an instance, so the renderer believed it had WebGL1 and added
 * `#extension GL_OES_standard_derivatives` to a WebGL2 shader, which the driver
 * rejects (dFdx/dFdy "no matching overloaded function"). Own properties keep the
 * prototype chain, so the instanceof check still answers correctly.
 */
// 判定 WebGL2 时实例 constructor 要挂这个固定命名的函数：three 比的是
// `gl.constructor.name === "WebGL2RenderingContext"` 字符串。宿主全局构造器
// （若存在）在 WAGame.js 打包后名字可能被混淆，挂它仍对不上。
function WebGL2RenderingContextShim() {}
Object.defineProperty(WebGL2RenderingContextShim, 'name', { value: 'WebGL2RenderingContext' });

function patchGlContext(gl, track = true) {
  if (!gl || WRAPPED_CONTEXTS.has(gl)) return gl;
  // three 按 `typeof WebGL2RenderingContext !== "undefined" && gl.constructor.name === "WebGL2RenderingContext"`
  // 判定 WebGL2（新版 three 的 WebGLCapabilities）。小游戏 JSVM 没有 WebGL2RenderingContext
  // 全局、模拟器里 wx 上下文构造名也不保证，实际是 WebGL2 时误判成 WebGL1，生成的
  // ES1.00 着色器（含 GL_OES_standard_derivatives）会被 WebGL2 驱动拒绝。
  // 这里在实际为 WebGL2 时补齐判定条件（版本号为准，不靠方法猜）。
  try {
    const version = typeof gl.getParameter === 'function' && typeof gl.VERSION === 'number'
      ? String(gl.getParameter(gl.VERSION) || '')
      : '';
    // 某些真机 GL 实现的 VERSION 读不到/格式不同，再以 WebGL2 独有方法兜底判定。
    const webgl2ByMethods = typeof gl.createVertexArray === 'function'
      && typeof gl.drawBuffers === 'function'
      && typeof gl.createTransformFeedback === 'function';
    if (version.startsWith('WebGL 2') || webgl2ByMethods) {
      if (typeof globalThis.WebGL2RenderingContext === 'undefined') {
        try {
          globalThis.WebGL2RenderingContext = gl.constructor && gl.constructor.name === 'WebGL2RenderingContext'
            ? gl.constructor
            : function WebGL2RenderingContext() {};
        } catch { /* 全局不可写时下面靠实例 constructor 兜底 */ }
      }
      if (!gl.constructor || gl.constructor.name !== 'WebGL2RenderingContext') {
        try {
          Object.defineProperty(gl, 'constructor', {
            configurable: true,
            value: WebGL2RenderingContextShim
          });
        } catch { /* 只读 constructor 保持原样 */ }
      }
    }
  } catch { /* 判定失败保持原上下文行为 */ }
  for (const name of SOURCE_LAST) {
    const original = gl[name];
    if (typeof original !== 'function') continue;
    const patched = function patchedUpload(...args) {
      if (args.length) args[args.length - 1] = unwrapSource(args[args.length - 1]);
      return original.apply(gl, args);
    };
    // A read-only method is still usable unpatched; uploads from our canvas
    // nodes would fail, which the caller sees as a shader/texture error.
    installPatchedMethod(gl, name, patched);
  }
  WRAPPED_CONTEXTS.set(gl, gl);
  if (track) trackCompatGl(gl);
  return gl;
}

// ---- 离屏 GL 上下文记账（同进程切换回收）----
// 节点画布的 GL 上下文（three 非直绘时的离屏画布）与主上下文 separate 计价：patch 时
// 给 create*/delete* 装记账包装，boot 拆除时统一删除并还原（直绘共享的主上下文不走
// 这里，由页面渲染器记账，见 src/gl/renderer.js）。
const COMPAT_GL_PAIRS = [
  ['createTexture', 'deleteTexture', 'texture'],
  ['createBuffer', 'deleteBuffer', 'buffer'],
  ['createProgram', 'deleteProgram', 'program'],
  ['createShader', 'deleteShader', 'shader'],
  ['createFramebuffer', 'deleteFramebuffer', 'framebuffer'],
  ['createRenderbuffer', 'deleteRenderbuffer', 'renderbuffer'],
  ['createVertexArray', 'deleteVertexArray', 'vertexArray'],
  ['createQuery', 'deleteQuery', 'query']
];
const compatGlTrackers = new Map();
function trackCompatGl(gl) {
  if (!gl || compatGlTrackers.has(gl)) return;
  const sets = {};
  const originals = {};
  let wrappedAny = false;
  for (const [createName, deleteName, key] of COMPAT_GL_PAIRS) {
    if (typeof gl[createName] !== 'function') continue;
    const rawCreate = gl[createName];
    const rawDelete = typeof gl[deleteName] === 'function' ? gl[deleteName] : null;
    sets[key] = new Set();
    originals[createName] = rawCreate;
    if (rawDelete) originals[deleteName] = rawDelete;
    const trackedCreate = function (...args) {
      const obj = rawCreate.apply(gl, args);
      if (obj) sets[key].add(obj);
      return obj;
    };
    if (!installPatchedMethod(gl, createName, trackedCreate)) continue;
    wrappedAny = true;
    if (rawDelete) {
      const trackedDelete = function (...args) {
        if (args[0]) sets[key].delete(args[0]);
        return rawDelete.apply(gl, args);
      };
      installPatchedMethod(gl, deleteName, trackedDelete);
    }
  }
  if (wrappedAny) compatGlTrackers.set(gl, { sets, originals });
}

/** 删掉全部 compat 离屏上下文记账的 GL 对象并还原方法，返回删除计数。 */
export function disposeCompatGlContexts() {
  let disposed = 0;
  for (const [gl, state] of compatGlTrackers) {
    for (const [, deleteName, key] of COMPAT_GL_PAIRS) {
      const rawDelete = state.originals[deleteName];
      const set = state.sets[key];
      if (rawDelete && set) {
        for (const obj of set) {
          try { rawDelete.call(gl, obj); disposed += 1; } catch { /* 已释放 */ }
        }
      }
      if (set) set.clear();
    }
    for (const name of Object.keys(state.originals)) {
      installPatchedMethod(gl, name, state.originals[name]);
    }
  }
  compatGlTrackers.clear();
  return disposed;
}

// 这些 2D 调用不改画布像素；其余调用都会让 toDataURL 的缓存失效。
const NON_PAINTING_CONTEXT_METHODS = new Set([
  'measureText', 'getImageData', 'getLineDash', 'getTransform', 'isPointInPath', 'isPointInStroke',
  'createLinearGradient', 'createRadialGradient', 'createConicGradient', 'createPattern',
  'save', 'restore', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform',
  'beginPath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'arc', 'arcTo', 'ellipse',
  'rect', 'roundRect', 'closePath', 'clip', 'setLineDash'
]);

/* ------------------------------------------------------------------ */
/* 小画布的快速 PNG 编码                                                */
/* ------------------------------------------------------------------ */

// Skia 的 PNG 编码在复杂小图上很贵（96×96 实测 20ms，WebP 只要 2ms），
// 而这类图（牌面图标）每次进卡槽都要一次同步编码，直接卡掉一帧。
// 这里用 zlib 的 stored 块自己封 PNG：体积大一点，但 37KB 的未压缩数据
// 对 96×96 图标完全可接受，编码 ~1ms。
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) {
      value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32Parts(parts) {
  let crc = 0xFFFFFFFF;
  for (const bytes of parts) {
    for (let index = 0; index < bytes.length; index++) {
      crc = CRC_TABLE[(crc ^ bytes[index]) & 0xFF] ^ (crc >>> 8);
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let index = 0; index < bytes.length; index++) {
    a += bytes[index];
    if (a >= 65521) a -= 65521;
    b += a;
    if (b >= 65521) b -= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function be32(value) {
  return [(value >>> 24) & 0xFF, (value >>> 16) & 0xFF, (value >>> 8) & 0xFF, value & 0xFF];
}

const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

function fastPngDataUrl(width, height, rgba) {
  const stride = width * 4;
  const rawLength = height * (stride + 1);
  const raw = new Uint8Array(rawLength);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    raw[row] = 0; // filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), row + 1);
  }
  // zlib header + 若干 stored deflate 块 + adler32
  const blocks = Math.max(1, Math.ceil(rawLength / 65535));
  const zlibLength = 2 + blocks * 5 + rawLength + 4;
  const zlib = new Uint8Array(zlibLength);
  let cursor = 0;
  zlib[cursor++] = 0x78;
  zlib[cursor++] = 0x01;
  for (let block = 0; block < blocks; block++) {
    const offset = block * 65535;
    const length = Math.min(65535, rawLength - offset);
    zlib[cursor++] = block === blocks - 1 ? 1 : 0;
    zlib[cursor++] = length & 0xFF;
    zlib[cursor++] = (length >>> 8) & 0xFF;
    zlib[cursor++] = (~length) & 0xFF;
    zlib[cursor++] = ((~length) >>> 8) & 0xFF;
    zlib.set(raw.subarray(offset, offset + length), cursor);
    cursor += length;
  }
  const adler = adler32(raw);
  zlib[cursor++] = (adler >>> 24) & 0xFF;
  zlib[cursor++] = (adler >>> 16) & 0xFF;
  zlib[cursor++] = (adler >>> 8) & 0xFF;
  zlib[cursor++] = adler & 0xFF;

  const ihdr = new Uint8Array(13);
  ihdr.set(be32(width), 0);
  ihdr.set(be32(height), 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace
  // 直接写进最终 PNG：旧实现先建 3 个 chunk、再整体复制，IDAT 还额外拷一份
  // 37KB 的 CRC 输入。小图每张多分配 ~90KB，首张图标实测多花 1ms 左右。
  const total = PNG_SIGNATURE.length + (12 + ihdr.length) + (12 + zlib.length) + 12;
  const png = new Uint8Array(total);
  png.set(PNG_SIGNATURE, 0);
  let at = PNG_SIGNATURE.length;
  const writeChunk = (type, data) => {
    const typeBytes = [type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)];
    png.set(be32(data.length), at);
    png.set(typeBytes, at + 4);
    png.set(data, at + 8);
    png.set(be32(crc32Parts([typeBytes, data])), at + 8 + data.length);
    at += 12 + data.length;
  };
  writeChunk('IHDR', ihdr);
  writeChunk('IDAT', zlib);
  writeChunk('IEND', new Uint8Array(0));

  let binary = '';
  for (let index = 0; index < png.length; index += 0x8000) {
    binary += String.fromCharCode.apply(null, png.subarray(index, index + 0x8000));
  }
  return 'data:image/png;base64,' + btoa(binary);
}

function wrapContext(context, onMutate) {
  const existing = WRAPPED_CONTEXTS.get(context);
  if (existing) return existing;
  const bound = new Map();
  const wrapped = new Proxy(context, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      if (!bound.has(prop)) {
        const paint = typeof onMutate === 'function' && !NON_PAINTING_CONTEXT_METHODS.has(prop);
        if (SOURCE_FIRST.has(prop)) {
          bound.set(prop, (...args) => { if (paint) onMutate(); return target[prop](unwrapSource(args[0]), ...args.slice(1)); });
        } else if (SOURCE_LAST.has(prop)) {
          bound.set(prop, (...args) => {
            if (paint) onMutate();
            if (args.length) args[args.length - 1] = unwrapSource(args[args.length - 1]);
            return target[prop](...args);
          });
        } else {
          bound.set(prop, (...args) => {
            if (paint) onMutate();
            if (PATH_ARG_METHODS.has(prop) && args[0] && args[0].__isPath2DShim) {
              target.beginPath();
              args[0]._replay(target);
              return target[prop](...args.slice(1));
            }
            return target[prop](...args);
          });
        }
      }
      return bound.get(prop);
    },
    set(target, prop, value) { target[prop] = value; return true; }
  });
  WRAPPED_CONTEXTS.set(context, wrapped);
  return wrapped;
}

function toPixels(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

/**
 * @param {object} platform platform contract (may omit createCanvas in tests)
 * @param {object} attrs initial attributes ({ id, class, width, height, ... })
 */
export function createCanvasNode(platform, attrs = {}) {
  const node = new UINode('canvas');
  const initial = attrs || {};
  for (const [key, value] of Object.entries(initial)) {
    if (key === 'id') node.id = String(value);
    else if (key === 'class' || key === 'className') node.className = value;
    else if (key === 'style') continue;
    else node.attrs[key] = value;
  }

  const state = {
    width: toPixels(initial.width, CANVAS_DEFAULT_WIDTH),
    height: toPixels(initial.height, CANVAS_DEFAULT_HEIGHT)
  };
  let canvasRef = null;
  let context = null;
  let attempted = false;
  let drawVersion = 0;
  // toDataURL 的 PNG 编码不便宜（96×96 约数毫秒），而棋牌/三消类游戏的图标
  // 往往按类型缓存画布、每次都重新编码。缓存到下一次真正画像素为止。
  let dataUrlCache = null;
  const invalidateDataUrl = () => { dataUrlCache = null; drawVersion += 1; };

  const applySize = () => {
    if (!canvasRef) return;
    invalidateDataUrl();
    const width = Math.max(1, Math.round(state.width));
    const height = Math.max(1, Math.round(state.height));
    try {
      canvasRef.width = width;
      canvasRef.height = height;
    } catch { /* platform canvas may be read-only */ }
  };

  const ensureCanvas = () => {
    if (attempted) return canvasRef;
    attempted = true;
    if (!platform || typeof platform.createCanvas !== 'function') return null;
    try {
      canvasRef = platform.createCanvas(Math.max(1, Math.round(state.width)), Math.max(1, Math.round(state.height)));
    } catch {
      canvasRef = null;
    }
    if (canvasRef) {
      applySize();
      node.attrs.canvasRef = canvasRef;
    }
    return canvasRef;
  };

  /**
   * The width/height attributes are the intrinsic size of a replaced element.
   * They must never be written into node.style: boot flattens the stylesheet
   * cascade into that same object, so a buffer write would override author CSS
   * (a `width: 100%` canvas collapsing to its buffer size).
   */
  const syncIntrinsicSize = () => {
    node.intrinsicSize = { width: state.width, height: state.height };
    node.attrs.width = state.width;
    node.attrs.height = state.height;
    node.markDirty('layout');
  };

  Object.defineProperty(node, 'width', {
    configurable: true,
    enumerable: true,
    get() { return state.width; },
    set(value) {
      state.width = Math.max(0, Number(value) || 0);
      applySize();
      syncIntrinsicSize();
    }
  });
  Object.defineProperty(node, 'height', {
    configurable: true,
    enumerable: true,
    get() { return state.height; },
    set(value) {
      state.height = Math.max(0, Number(value) || 0);
      applySize();
      syncIntrinsicSize();
    }
  });

  const glContexts = new Map();

  node.getContext = (type = '2d', contextOptions) => {
    // 直绘合成认领：平台支持且尚未认领时，首个 WebGL 画布节点若在布局中铺满
    // 视口，改用上屏画布本身与 UI 共用上下文（省掉整张纹理上传，见平台
    // directScreenCanvas 与 boot 的直绘呈现）。非全屏画布保持离屏+纹理合成。
    if (type !== '2d' && type !== '2dcontext' && platform && platform.directScreenCanvas === true
      && !platform.__directClaimed && typeof platform.getScreenCanvas === 'function') {
      try {
        const info = typeof platform.getSystemInfoSync === 'function' ? platform.getSystemInfoSync() : null;
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
        if (info && rect && rect.x <= 1 && rect.y <= 1
          && rect.width >= info.windowWidth - 1 && rect.height >= info.windowHeight - 1) {
          const shared = platform.getScreenCanvas();
          if (shared) {
            platform.__directClaimed = true;
            canvasRef = shared;
            attempted = true;
            node.attrs.canvasRef = shared;
            node.attrs.directShared = true;
          }
        }
      } catch { /* 认领失败保持离屏路径 */ }
    }
    const canvas = ensureCanvas();
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    if (type !== '2d' && type !== '2dcontext') {
      const key = String(type);
      if (glContexts.has(key)) return glContexts.get(key);
      let gl = null;
      try {
        // The painting host composites the game canvas with drawImage, which
        // reads the drawing buffer *after* the browser presented it: without
        // preserveDrawingBuffer the UI layer would get an empty canvas.
        // wx 离屏节点画布同样被合成层以 texImage2D 读走；NW 模拟器对未保留的
        // WebGL 画布在任务间清空，纹理合成读到黑帧（盒子头自建画布实测），
        // 故 wx 节点 GL 上下文强制 preserveDrawingBuffer（压过 three 的默认 false）。
        // 直绘认领走的是上屏画布已有上下文，不受此影响。
        gl = canvas.getContext(type, { ...(contextOptions || {}), preserveDrawingBuffer: true }) ?? null;
      } catch {
        gl = null;
      }
      // 直绘认领的共享主上下文由页面渲染器记账回收，这里跳过避免双重记账/双重还原。
      if (gl) gl = patchGlContext(gl, !node.attrs.directShared);
      // 记录真正的绘制次数：内容没变的画布不必每帧重新 texImage2D。
      if (gl) {
        for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'clear']) {
          const original = gl[name];
          if (typeof original !== 'function') continue;
          installPatchedMethod(gl, name, (...args) => { drawVersion += 1; return original.apply(gl, args); });
        }
      }
      glContexts.set(key, gl);
      return gl;
    }
    if (!context) {
      try {
        // 小画布（图标/牌面）之后常被 getImageData 读回；默认加速画布会触发
        // GPU→CPU 同步（实测 96×96 要 6ms），willReadFrequently 让它走 CPU 后备。
        const small = state.width <= 256 && state.height <= 256;
        context = canvas.getContext('2d', {
          ...(small ? { willReadFrequently: true } : {}),
          ...(contextOptions || {})
        }) ?? null;
      } catch {
        context = null;
      }
      if (context) context = wrapContext(context, invalidateDataUrl);
    }
    return context;
  };

  node.__drawVersion = () => drawVersion;
  node.toDataURL = (type = 'image/png', quality) => {
    const key = String(type) + '|' + (quality == null ? '' : String(quality));
    if (dataUrlCache && dataUrlCache.key === key) return dataUrlCache.url;
    const canvas = ensureCanvas();
    if (!canvas || typeof canvas.toDataURL !== 'function') return '';
    let url = '';
    if (String(type) === 'image/png' && context && typeof btoa === 'function' && state.width <= 256 && state.height <= 256) {
      try {
        const width = Math.max(1, Math.round(state.width));
        const height = Math.max(1, Math.round(state.height));
        const pixels = context.getImageData(0, 0, width, height);
        url = fastPngDataUrl(width, height, pixels.data);
      } catch {
        url = '';
      }
    }
    if (!url) {
      try { url = canvas.toDataURL(type, quality); } catch { url = ''; }
    }
    if (url) {
      dataUrlCache = { key, url };
      if (dataUrlCanvases.size >= 64) dataUrlCanvases.clear();
      dataUrlCanvases.set(url, node);
    }
    return url;
  };
  node.toTempFilePath = (options) => (platform && typeof platform.toTempFilePath === 'function'
    ? platform.toTempFilePath(ensureCanvas(), options)
    : Promise.resolve(''));

  // Pointer capture is a no-op here; the events layer tracks the pointer itself.
  node.setPointerCapture = () => {};
  node.releasePointerCapture = () => {};
  node.hasPointerCapture = () => false;

  ensureCanvas();
  syncIntrinsicSize();
  return node;
}

/** True when the node came from createCanvasNode(). */
export function isCanvasNode(node) {
  return !!node && node.tagName === 'CANVAS' && typeof node.getContext === 'function';
}

export default createCanvasNode;
