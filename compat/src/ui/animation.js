/**
 * P0 Web Animations for the compat layer.
 *
 * The runtime has no compositor: animations are advanced by tickAnimations(now)
 * from the host's rAF loop (boot.js frame(), before the dirty check). Time is
 * absolute (rAF timestamp / performance.now()) so a throttled background tab
 * resumes at the right frame instead of replaying from zero.
 *
 * Only transform and opacity are interpolated (the two properties the game's
 * flying tile needs). Both are paint-only: ticking marks 'paint', never
 * 'layout'. The computed cascade is never touched — animated values live on
 * node._animatedStyle and are removed when the animation finishes/cancels.
 */

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

const ACTIVE = new Set();
const NODE_ANIMATIONS = new WeakMap();

function register(node, animation) {
  let set = NODE_ANIMATIONS.get(node);
  if (!set) {
    set = new Set();
    NODE_ANIMATIONS.set(node, set);
  }
  set.add(animation);
  ACTIVE.add(animation);
}

function unregister(node, animation) {
  const set = NODE_ANIMATIONS.get(node);
  if (set) set.delete(animation);
  ACTIVE.delete(animation);
}

/** All animations ever attached to a node that have not been cancelled. */
export function animationsOf(node) {
  const set = node && NODE_ANIMATIONS.get(node);
  return set ? [...set] : [];
}

/** `getAnimations()`: only running/paused animations count as active. */
export function activeAnimationsOf(node) {
  return animationsOf(node).filter((animation) =>
    animation.playState === 'running' || animation.playState === 'paused');
}

/** Cancel every animation of a node (used by UINode.remove()). */
export function cancelAnimationsFor(node) {
  for (const animation of animationsOf(node)) animation.cancel();
}

/** Test/host teardown helper. */
export function cancelAllAnimations() {
  for (const animation of [...ACTIVE]) animation.cancel();
}

/**
 * Rebuild the single overlay object from every still-applied animation.
 * Later animations win (Web Animations composite order). Writing the node's
 * own style or _computed would pin the animated value as an inline declaration
 * and pollute the cascade, so only _animatedStyle is touched here.
 */
function recomputeOverlay(node) {
  if (!node) return;
  const set = NODE_ANIMATIONS.get(node);
  let merged = {};
  if (set) {
    for (const animation of set) {
      if (animation._applied && animation._style) merged = { ...merged, ...animation._style };
    }
  }
  const previous = node._animatedStyle || {};
  if (stylesEqual(previous, merged)) return;
  if (Object.keys(merged).length) node._animatedStyle = merged;
  else delete node._animatedStyle;
  // transform/opacity are not layout properties: paint only, never reflow.
  node.markDirty('paint');
}

function stylesEqual(a, b) {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const key of ak) if (a[key] !== b[key]) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* Easing                                                             */
/* ------------------------------------------------------------------ */

const EASE_CURVES = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1]
};

/**
 * Cubic-bezier timing function. x is inverted with Newton-Raphson, with a
 * bisection fallback for flat tangents. A leading-dot value such as `.3` is
 * valid CSS and parseFloat handles it.
 */
export function cubicBezier(x1, y1, x2, y2) {
  if (x1 === y1 && x2 === y2) return (t) => t;
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t) => ((ay * t + by) * t + cy) * t;
  const slopeX = (t) => (3 * ax * t + 2 * bx) * t + cx;
  return (progress) => {
    if (progress <= 0) return 0;
    if (progress >= 1) return 1;
    let t = progress;
    for (let i = 0; i < 8; i++) {
      const error = sampleX(t) - progress;
      if (Math.abs(error) < 1e-6) return sampleY(t);
      const slope = slopeX(t);
      if (Math.abs(slope) < 1e-6) break;
      const next = t - error / slope;
      if (next < 0 || next > 1) break;
      t = next;
    }
    let low = 0;
    let high = 1;
    t = progress;
    for (let i = 0; i < 24; i++) {
      const x = sampleX(t);
      if (Math.abs(x - progress) < 1e-6) break;
      if (x < progress) low = t;
      else high = t;
      t = (low + high) / 2;
    }
    return sampleY(t);
  };
}

const LINEAR = (t) => t;

/** Resolve an easing keyword / cubic-bezier() into a function of [0..1]. */
export function resolveEasing(spec) {
  const text = String(spec == null ? '' : spec).trim().toLowerCase();
  if (!text || text === 'linear') return LINEAR;
  if (Object.prototype.hasOwnProperty.call(EASE_CURVES, text)) {
    return cubicBezier(...EASE_CURVES[text]);
  }
  const match = /^cubic-bezier\s*\(([^)]*)\)/.exec(text);
  if (match) {
    const parts = match[1].split(',').map((part) => parseFloat(part.trim()));
    if (parts.length === 4 && parts.every((value) => Number.isFinite(value))) {
      return cubicBezier(parts[0], parts[1], parts[2], parts[3]);
    }
  }
  // step-* is not a P0 target; degrade gracefully instead of throwing.
  if (text === 'step-start') return () => 0;
  if (text === 'step-end') return (t) => (t >= 1 ? 1 : 0);
  const steps = /^steps\s*\(\s*(\d+)\s*(?:,\s*(start|end))?\s*\)/.exec(text);
  if (steps) {
    const count = Math.max(1, Number(steps[1]));
    const edge = steps[2] === 'start' ? Math.ceil : Math.floor;
    return (t) => edge(t * count) / count;
  }
  return LINEAR;
}

/* ------------------------------------------------------------------ */
/* Value / transform interpolation (P0: transform + opacity)           */
/* ------------------------------------------------------------------ */

const camelKey = (key) => String(key).replace(/-([a-z])/g, (_, c) => c.toUpperCase());

/** Interpolate two CSS length/angle tokens, preserving their unit. */
export function interpolateValue(from, to, t) {
  const left = String(from == null ? '' : from).trim();
  const right = String(to == null ? '' : to).trim();
  const parse = (token) => {
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(.*)$/.exec(token);
    if (!match) return null;
    return { number: parseFloat(match[1]), unit: match[2].trim() };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return t < 0.5 ? left : right;
  if (a.unit !== b.unit) {
    // px vs %, deg vs rad: CSS cannot interpolate incompatible units here.
    // Hold one side rather than silently producing a wrong value.
    return t < 0.5 ? left : right;
  }
  const value = a.number + (b.number - a.number) * t;
  return `${Math.round(value * 1e4) / 1e4}${a.unit}`;
}

const TRANSFORM_SPEC = {
  translate: ['0px', '0px'],
  translatex: ['0px'],
  translatey: ['0px'],
  translatez: ['0px'],
  scale: ['1', '1'],
  scalex: ['1'],
  scaley: ['1'],
  rotate: ['0deg'],
  skew: ['0deg', '0deg'],
  skewx: ['0deg'],
  skewy: ['0deg']
};

function parseTransform(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text === 'none') return [];
  const functions = [];
  const pattern = /([a-zA-Z]+)\(([^)]*)\)/g;
  let match;
  while ((match = pattern.exec(text))) {
    functions.push({
      name: match[1].toLowerCase(),
      args: match[2].split(',').map((part) => part.trim()).filter(Boolean)
    });
  }
  return functions;
}

/**
 * Interpolate two transform strings function-by-function (never by matrix).
 * Matching is by function name + occurrence, so translate/scale/rotate each
 * interpolate on their own components and a missing function falls back to
 * that function's identity value.
 */
export function interpolateTransform(from, to, t) {
  const left = parseTransform(from);
  const right = parseTransform(to);
  const rightByName = new Map();
  for (const fn of right) {
    if (!rightByName.has(fn.name)) rightByName.set(fn.name, []);
    rightByName.get(fn.name).push(fn);
  }
  const taken = new Map();
  const pieces = [];
  for (const fn of left) {
    const options = rightByName.get(fn.name) || [];
    const index = taken.get(fn.name) || 0;
    taken.set(fn.name, index + 1);
    const other = options[index];
    const identity = TRANSFORM_SPEC[fn.name] || [];
    const count = Math.max(fn.args.length, other ? other.args.length : 0, 1);
    const args = [];
    for (let i = 0; i < count; i++) {
      const a = fn.args[i] != null ? fn.args[i] : (identity[i] || '0');
      const b = other && other.args[i] != null ? other.args[i] : (identity[i] || '0');
      args.push(interpolateValue(a, b, t));
    }
    pieces.push(`${fn.name}(${args.join(', ')})`);
  }
  // Functions only present in the target: interpolate from identity.
  for (const [name, functions] of rightByName) {
    const identity = TRANSFORM_SPEC[name] || [];
    const fromIndex = taken.get(name) || 0;
    for (let i = fromIndex; i < functions.length; i++) {
      const target = functions[i].args;
      const count = Math.max(target.length, 1);
      const args = [];
      for (let j = 0; j < count; j++) {
        args.push(interpolateValue(identity[j] || '0', target[j] != null ? target[j] : (identity[j] || '0'), t));
      }
      pieces.push(`${name}(${args.join(', ')})`);
    }
  }
  return pieces.length ? pieces.join(' ') : 'none';
}

const SUPPORTED_PROPS = new Set(['transform', 'opacity']);

/**
 * Normalise array or object keyframes into per-property tracks of
 * { offset, value }, with offsets in [0..1] and frames sorted by offset.
 */
export function normalizeKeyframes(input) {
  let frames = [];
  if (Array.isArray(input)) {
    frames = input.map((frame) => ({ ...(frame || {}) }));
  } else if (input && typeof input === 'object') {
    const properties = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === 'offset' || !Array.isArray(value)) continue;
      properties[camelKey(key)] = value;
    }
    const offsets = Array.isArray(input.offset) ? input.offset : null;
    const count = Object.values(properties).reduce((max, values) => Math.max(max, values.length), 0);
    for (let i = 0; i < count; i++) {
      const frame = {};
      for (const [key, values] of Object.entries(properties)) {
        if (values[i] != null) frame[key] = values[i];
      }
      if (offsets && offsets[i] != null) frame.offset = offsets[i];
      frames.push(frame);
    }
  }
  if (!frames.length) return {};

  const clamp = (value) => Math.min(1, Math.max(0, value));
  const known = [];
  frames.forEach((frame, index) => {
    const value = Number(frame.offset);
    if (frame.offset != null && Number.isFinite(value)) known.push([index, clamp(value)]);
  });
  if (known.length) {
    // Web Animations: the first/last keyframes default to 0 and 1, and
    // unspecified offsets in between are evenly spread between neighbours.
    for (let i = 0; i < known[0][0]; i++) frames[i].offset = 0;
    for (let k = 0; k < known.length; k++) {
      const [startIndex, startValue] = known[k];
      frames[startIndex].offset = startValue;
      const next = known[k + 1];
      if (!next) continue;
      for (let i = startIndex + 1; i < next[0]; i++) {
        frames[i].offset = startValue + (next[1] - startValue) * (i - startIndex) / (next[0] - startIndex);
      }
    }
    const last = known[known.length - 1];
    for (let i = last[0] + 1; i < frames.length; i++) frames[i].offset = 1;
  } else {
    frames.forEach((frame, index) => {
      frame.offset = frames.length === 1 ? 0 : index / (frames.length - 1);
    });
  }
  frames.sort((a, b) => a.offset - b.offset);

  const tracks = {};
  for (const frame of frames) {
    for (const key of Object.keys(frame)) {
      if (key === 'offset' || !SUPPORTED_PROPS.has(key)) continue;
      if (!tracks[key]) tracks[key] = [];
      tracks[key].push({ offset: frame.offset, value: frame[key] });
    }
  }
  return tracks;
}

function lerpNumber(from, to, t) {
  const a = Number(from);
  const b = Number(to);
  if (!Number.isFinite(a)) return b;
  if (!Number.isFinite(b)) return a;
  return a + (b - a) * t;
}

/* ------------------------------------------------------------------ */
/* Animation                                                          */
/* ------------------------------------------------------------------ */

export class Animation {
  constructor(node, tracks, options = {}) {
    this.node = node;
    this.tracks = tracks;
    this.duration = Math.max(0, Number(options.duration) || 0);
    this.delay = Number(options.delay) || 0;
    this.iterations = options.iterations == null
      ? 1
      : (Number(options.iterations) || 0);
    this.fill = String(options.fill || 'none').toLowerCase();
    if (this.fill === 'auto') this.fill = 'none';
    this.direction = String(options.direction || 'normal').toLowerCase();
    this.easing = resolveEasing(options.easing);
    this.playbackRate = Number(options.playbackRate) || 1;

    this.onfinish = null;
    this.oncancel = null;
    this.finished = new Promise((resolve) => { this._resolveFinished = resolve; });
    this.playState = 'running';
    this._time = 0;
    this._lastNow = null;
    this._startTime = null;
    this._style = null;
    this._applied = false;
    this._cancelled = false;
    this._listeners = new Map();
    register(node, this);
  }

  get currentTime() { return this._time; }
  get startTime() { return this._startTime; }

  /** Advance from an absolute timestamp (rAF timestamp or performance.now()). */
  tick(now) {
    if (this.playState !== 'running') return;
    if (this._lastNow == null) {
      this._lastNow = now;
      this._startTime = now;
    }
    const delta = now - this._lastNow;
    this._lastNow = now;
    this._time += delta * this.playbackRate;

    const activeDuration = this.duration * this.iterations;
    if (activeDuration <= 0 || !Number.isFinite(activeDuration)) {
      if (activeDuration <= 0) this._finish();
      return;
    }
    const local = this._time - this.delay;
    if (local >= activeDuration) {
      this._applyEnd();
      this._finish();
      return;
    }
    if (local < 0) {
      if (this.fill === 'backwards' || this.fill === 'both') this._render(0);
      else this._clear();
      return;
    }
    this._renderAt(local);
  }

  _renderAt(local) {
    let progress = (local % this.duration) / this.duration;
    const iteration = Math.floor(local / this.duration);
    const direction = this.direction;
    if (direction === 'reverse'
      || (direction === 'alternate' && iteration % 2 === 1)
      || (direction === 'alternate-reverse' && iteration % 2 === 0)) {
      progress = 1 - progress;
    }
    this._render(this.easing(progress));
  }

  _finalProgress() {
    const direction = this.direction;
    const even = Math.floor(this.iterations) % 2 === 0;
    if (direction === 'reverse') return 0;
    if (direction === 'alternate') return even ? 0 : 1;
    if (direction === 'alternate-reverse') return even ? 1 : 0;
    return 1;
  }

  _applyEnd() {
    if (this.fill === 'forwards' || this.fill === 'both') {
      this._render(this.easing(this._finalProgress()));
    } else {
      this._clear();
    }
  }

  _render(progress) {
    const style = {};
    for (const [key, points] of Object.entries(this.tracks)) {
      if (!points.length) continue;
      if (points.length === 1) {
        style[key] = points[0].value;
        continue;
      }
      let index = 0;
      while (index < points.length - 2 && progress > points[index + 1].offset) index++;
      const from = points[index];
      const to = points[index + 1];
      const span = to.offset - from.offset;
      const t = span > 0 ? Math.min(1, Math.max(0, (progress - from.offset) / span)) : 0;
      if (key === 'opacity') style.opacity = lerpNumber(from.value, to.value, t);
      else if (key === 'transform') style.transform = interpolateTransform(from.value, to.value, t);
      else style[key] = t >= 1 ? to.value : from.value;
    }
    this._style = style;
    this._applied = true;
    recomputeOverlay(this.node);
  }

  _clear() {
    this._style = null;
    this._applied = false;
    recomputeOverlay(this.node);
  }

  _finish() {
    if (this.playState === 'finished' || this._cancelled) return;
    this.playState = 'finished';
    ACTIVE.delete(this);
    if (this._resolveFinished) this._resolveFinished();
    const handler = this.onfinish;
    if (typeof handler === 'function') {
      handler.call(this, { type: 'finish', target: this, currentTime: this._time });
    }
    this._emit('finish');
  }

  play() {
    if (this._cancelled) return;
    if (this.playState === 'finished') {
      this._time = 0;
      this._startTime = null;
      this._clear();
      register(this.node, this);
    }
    this.playState = 'running';
    this._lastNow = null;
    if (!ACTIVE.has(this)) ACTIVE.add(this);
  }

  pause() {
    if (this._cancelled || this.playState !== 'running') return;
    this.playState = 'paused';
    this._lastNow = null;
    ACTIVE.delete(this);
  }

  finish() {
    if (this._cancelled || this.playState === 'finished') return;
    if (Number.isFinite(this.iterations)) {
      this._time = this.delay + this.duration * this.iterations;
    }
    this._applyEnd();
    this._finish();
  }

  cancel() {
    if (this._cancelled) return;
    this._cancelled = true;
    this.playState = 'idle';
    this._clear();
    unregister(this.node, this);
    // A cancelled animation's `finished` promise rejects in the browser; we
    // resolve instead so game code that never awaits it cannot crash the page.
    if (this._resolveFinished) this._resolveFinished();
    const handler = this.oncancel;
    if (typeof handler === 'function') {
      handler.call(this, { type: 'cancel', target: this });
    }
    this._emit('cancel');
  }

  reverse() {
    if (this._cancelled) return;
    this.playbackRate = -this.playbackRate;
    this.play();
  }

  commitStyles() {}
  updatePlaybackRate(rate) {
    const value = Number(rate);
    if (Number.isFinite(value) && value !== 0) this.playbackRate = value;
  }

  addEventListener(type, handler) {
    if (typeof handler !== 'function') return;
    const key = String(type);
    if (!this._listeners.has(key)) this._listeners.set(key, new Set());
    this._listeners.get(key).add(handler);
  }
  removeEventListener(type, handler) {
    const handlers = this._listeners.get(String(type));
    if (handlers) handlers.delete(handler);
  }
  dispatchEvent(event) {
    const type = event && event.type;
    if (type) this._emit(type, event);
    return true;
  }
  _emit(type, source) {
    const handlers = this._listeners.get(String(type));
    if (!handlers) return;
    for (const handler of [...handlers]) {
      handler.call(this, source || { type, target: this });
    }
  }
}

/** Create and register an animation on a UINode. */
export function createAnimation(node, keyframes, options = {}) {
  const opts = typeof options === 'number' ? { duration: options } : (options || {});
  return new Animation(node, normalizeKeyframes(keyframes), opts);
}

/**
 * Advance every active animation. Call once per frame, before the dirty
 * check. Returns the number of still-active animations after ticking.
 */
export function tickAnimations(now) {
  const timestamp = Number.isFinite(now)
    ? now
    : (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  for (const animation of [...ACTIVE]) animation.tick(timestamp);
  return ACTIVE.size;
}
