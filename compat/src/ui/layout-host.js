/**
 * Forced synchronous layout.
 *
 * A browser answers offsetWidth / clientWidth / getBoundingClientRect by
 * flushing pending style and layout work first, so game code can size a canvas
 * from `canvas.clientWidth` long before the first frame. The runtime registers
 * one host; every geometry getter in the tree calls flushLayout().
 *
 * The host must stay cheap: it returns false when nothing is layout-dirty.
 * Re-entrant calls (a geometry read from inside a layout pass, a text measurer
 * or a paint callback) are ignored instead of recursing.
 */

let host = null;
let depth = 0;

/** @param {null | (() => boolean)} next */
export function setLayoutHost(next) {
  host = typeof next === 'function' ? next : null;
}

/** @returns {boolean} true when a layout pass actually ran */
export function flushLayout() {
  if (!host || depth > 0) return false;
  depth++;
  try {
    return host() === true;
  } finally {
    depth--;
  }
}

export function hasLayoutHost() {
  return host != null;
}

export default { setLayoutHost, flushLayout, hasLayoutHost };
