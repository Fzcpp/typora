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
function patchGlContext(gl) {
  if (!gl || WRAPPED_CONTEXTS.has(gl)) return gl;
  for (const name of SOURCE_LAST) {
    const original = gl[name];
    if (typeof original !== 'function') continue;
    const patched = function patchedUpload(...args) {
      if (args.length) args[args.length - 1] = unwrapSource(args[args.length - 1]);
      return original.apply(gl, args);
    };
    try {
      gl[name] = patched;
    } catch {
      // A read-only method is still usable unpatched; uploads from our canvas
      // nodes would fail, which the caller sees as a shader/texture error.
    }
  }
  WRAPPED_CONTEXTS.set(gl, gl);
  return gl;
}

function wrapContext(context) {
  const existing = WRAPPED_CONTEXTS.get(context);
  if (existing) return existing;
  const bound = new Map();
  const wrapped = new Proxy(context, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function') return value;
      if (!bound.has(prop)) {
        if (SOURCE_FIRST.has(prop)) {
          bound.set(prop, (...args) => target[prop](unwrapSource(args[0]), ...args.slice(1)));
        } else if (SOURCE_LAST.has(prop)) {
          bound.set(prop, (...args) => {
            if (args.length) args[args.length - 1] = unwrapSource(args[args.length - 1]);
            return target[prop](...args);
          });
        } else {
          bound.set(prop, value.bind(target));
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

  const applySize = () => {
    if (!canvasRef) return;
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
        gl = canvas.getContext(type, { preserveDrawingBuffer: true, ...(contextOptions || {}) }) ?? null;
      } catch {
        gl = null;
      }
      if (gl) gl = patchGlContext(gl);
      glContexts.set(key, gl);
      return gl;
    }
    if (!context) {
      try {
        context = canvas.getContext('2d', contextOptions) ?? null;
      } catch {
        context = null;
      }
      if (context) context = wrapContext(context);
    }
    return context;
  };

  node.toDataURL = (type = 'image/png', quality) => {
    const canvas = ensureCanvas();
    if (!canvas || typeof canvas.toDataURL !== 'function') return '';
    try { return canvas.toDataURL(type, quality); } catch { return ''; }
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
