/**
 * Platform contract.
 *
 * The adapter layer never touches `wx.*` or browser globals directly. It only
 * talks to this interface. Two implementations are provided:
 *   - createBrowserPlatform()  -> development / visual regression (strict)
 *   - createWxPlatform()       -> WeChat mini game
 *
 * Touch events are normalised to:
 *   { touches: [{x,y,id}], changedTouches: [{x,y,id}], timeStamp }
 */

/** @typedef {{x:number,y:number,id:number}} TouchPoint */
/** @typedef {{touches:TouchPoint[],changedTouches:TouchPoint[],timeStamp:number}} TouchEvent */

const REQUIRED = [
  'name',
  'strict',
  'createCanvas',
  'getSystemInfoSync',
  'onTouchStart',
  'onTouchMove',
  'onTouchEnd',
  'onShow',
  'onHide',
  'setStorageSync',
  'getStorageSync',
  'removeStorageSync',
  'request',
  'createAudio',
  'getLaunchQuery',
  'toTempFilePath',
  'getGPU',
  'now',
  'raf',
  'caf'
];

/**
 * Validate a platform object and return it.
 * @param {any} platform
 */
export function assertPlatform(platform) {
  if (!platform || typeof platform !== 'object') {
    throw new TypeError('Platform must be an object');
  }
  const missing = REQUIRED.filter((key) => !(key in platform));
  if (missing.length) {
    throw new Error(`[platform] missing methods: ${missing.join(', ')}`);
  }
  return platform;
}

/** Normalise a browser/wx touch-like event into the shared shape. */
export function normalizeTouch(raw) {
  const list = (raw.changedTouches || raw.touches || [raw]).map((touch, index) => ({
    x: Number(touch.clientX ?? touch.x ?? touch.pageX ?? 0),
    y: Number(touch.clientY ?? touch.y ?? touch.pageY ?? 0),
    id: Number(touch.identifier ?? touch.id ?? index)
  }));
  return {
    touches: list,
    changedTouches: list,
    timeStamp: Number(raw.timeStamp ?? Date.now())
  };
}

export default { assertPlatform, normalizeTouch };
