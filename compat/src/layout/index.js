/**
 * Layout backend registry (docs/CONTRACTS.md 2.3).
 *
 * `layout(root, viewport)` stays synchronous: it mounts the tree on the default
 * backend and computes once. The Taffy backend can only become default after its
 * async `init()` resolved; until then, and whenever it is missing or throws,
 * layout degrades to the js reference backend with an explicit warning instead
 * of silently painting a wrong frame.
 */

import { createJsBackend, num } from './js.js';
import { syncPseudoElements } from '../ui/tree.js';
import { createTaffyBackend } from './taffy.js';

const FACTORIES = {
  js: createJsBackend,
  taffy: createTaffyBackend
};

let defaultKind = 'js';
let defaultOptions = {};
let defaultInstance = null;
let fallbackInstance = null;
let lastFallback = null;

export function createBackend(kind = 'js', options = {}) {
  const factory = FACTORIES[kind];
  if (!factory) throw new Error('Unknown layout backend "' + kind + '" (expected ' + Object.keys(FACTORIES).join('/') + ')');
  return factory(options);
}

/**
 * Register an extra backend factory (typora 的 Rust 内核走这条路进来)。
 * 只登记，不改变默认后端；要让 registerBackend 立即生效需再 setDefaultBackend。
 * @param {string} kind
 * @param {(options?: object) => {kind:string, mount:Function, compute:Function, dispose?:Function}} factory
 */
export function registerBackend(kind, factory) {
  if (typeof factory !== 'function') throw new Error('backend factory must be a function');
  FACTORIES[kind] = factory;
  if (defaultInstance && defaultInstance.kind === kind) defaultInstance = null;
  return kind;
}

export function listBackends() {
  return Object.keys(FACTORIES);
}

export function setDefaultBackend(kind = 'js', options = {}) {
  if (!FACTORIES[kind]) throw new Error('Unknown layout backend "' + kind + '" (expected js or taffy)');
  if (defaultInstance && defaultInstance.kind !== kind) defaultInstance.dispose?.();
  defaultKind = kind;
  defaultOptions = options;
  defaultInstance = null;
  lastFallback = null;
  return getBackend();
}

export function getBackend() {
  if (!defaultInstance) defaultInstance = createBackend(defaultKind, defaultOptions);
  return defaultInstance;
}

export function getDefaultBackendKind() {
  return defaultKind;
}

/** Reason of the most recent automatic fallback, or null. */
export function getLastFallback() {
  return lastFallback;
}

function getFallback() {
  if (!fallbackInstance) fallbackInstance = createJsBackend();
  return fallbackInstance;
}

function computeWithJs(root, viewport) {
  const backend = getFallback();
  backend.mount(root);
  backend.compute(viewport);
}

function warnOnce(backend, error) {
  if (backend.failureReported) return;
  backend.failureReported = true;
  if (typeof console !== 'undefined' && console.warn) {
    console.warn('[compat] ' + backend.kind + ' layout backend unavailable, using js:', error && error.message ? error.message : error);
  }
}

/** Lay out synchronously with the default backend (falls back to js). */
export function layout(root, viewport, options = {}) {
  // Generated content has to exist before anything measures the tree.
  syncPseudoElements(root);
  const backend = getBackend();
  if (backend.kind !== 'js' && !backend.ready) {
    lastFallback = new Error('backend "' + backend.kind + '" is not ready');
    computeWithJs(root, viewport);
    return root;
  }
  backend.mount(root);
  try {
    backend.compute(viewport, options);
  } catch (error) {
    lastFallback = error;
    warnOnce(backend, error);
    computeWithJs(root, viewport);
  }
  return root;
}

export { num, createJsBackend, createTaffyBackend };
export default layout;
