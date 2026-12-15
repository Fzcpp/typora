/**
 * P0 Web Animations for the compat layer.
 *
 * The runtime has no compositor: animations are advanced by tickAnimations(now)
 * from the host's rAF loop (boot.js frame(), before the dirty check). Time is
 * absolute (rAF timestamp / performance.now()) so a throttled background tab
 * resumes at the right frame instead of replaying from zero.
 *
 * transform, opacity, colours, border colours, box-shadow (multiple shadows /
 * spread / inset), filter, clip-path and a set of box lengths (width/height,
 * inset, margin/padding, borders, flex-basis, gaps) are interpolated. Layout
 * lengths mark the node 'layout' so the next frame reflows; paint-only ones
 * mark 'paint'. The computed cascade is never touched — animated values live
 * on node._animatedStyle and are removed when the animation finishes/cancels.
 *
 * CSS animation* longhands are comma lists: each index describes one animation
 * (tree.js pairs them through splitCssList()). Every animation also emits the
 * CSS animationstart / animationiteration / animationend events on both the
 * Animation object and its node, independently of Web Animations' onfinish.
 *
 * Besides Element.animate(), this module also owns the CSS timeline: the
 * compiler's @keyframes map is installed by boot.js via setActiveKeyframes(),
 * and tree.js resolves animation / transition declarations into animations
 * that share this registry and interpolators.
 */

/* ------------------------------------------------------------------ */
/* Registry                                                            */
/* ------------------------------------------------------------------ */

const ACTIVE = new Set();
const NODE_ANIMATIONS = new WeakMap();

/* ------------------------------------------------------------------ */
/* CSS timeline inputs (@keyframes + reduced motion)                   */
/* ------------------------------------------------------------------ */

/**
 * @keyframes collected by the CSS compiler, installed by boot.js through
 * setActiveKeyframes(compiled.keyframes). Each entry is the compiler's frame
 * array: [{ offset: '0%', style: {...} }, ...]. Kept here (not on UINode) so
 * boot can install it before any node exists, just like setActiveRules().
 */
let ACTIVE_KEYFRAMES = {};

export function setActiveKeyframes(map) {
  ACTIVE_KEYFRAMES = map && typeof map === 'object' && !Array.isArray(map) ? { ...map } : {};
}

export function getActiveKeyframes() { return ACTIVE_KEYFRAMES; }

export function keyframesOf(name) {
  return ACTIVE_KEYFRAMES[String(name)] || null;
}

/** prefers-reduced-motion runtime switch; also detected from the host once. */
let REDUCED_MOTION = false;
try {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    REDUCED_MOTION = !!window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }
} catch {
  // Non-browser hosts have no matchMedia; the explicit setter still works.
}

export function setReducedMotion(value) { REDUCED_MOTION = !!value; }
export function isReducedMotion() { return REDUCED_MOTION; }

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
  // Only paint-only overlays can skip layout; animated width/height/inset/etc.
  // must reflow the affected subtree each tick.
  let layoutChanged = false;
  for (const key of new Set([...Object.keys(previous), ...Object.keys(merged)])) {
    if (previous[key] !== merged[key] && layoutPropertyCheck(key)) { layoutChanged = true; break; }
  }
  node.markDirty(layoutChanged ? 'layout' : 'paint');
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

/**
 * Split a CSS value list on top-level commas. cubic-bezier(...) contains
 * commas, so a naive split(',') would corrupt timing functions.
 */
export function splitCssList(value) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let buffer = '';
  for (const char of String(value == null ? '' : value)) {
    if (quote) { buffer += char; if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; buffer += char; continue; }
    if (char === '(') depth++;
    else if (char === ')') depth = Math.max(0, depth - 1);
    if (char === ',' && depth === 0) {
      const part = buffer.trim();
      if (part) parts.push(part);
      buffer = '';
      continue;
    }
    buffer += char;
  }
  const last = buffer.trim();
  if (last) parts.push(last);
  return parts;
}

/** Compiler keyframe offset ('0%', 'from', 'to', or a number) -> [0..1]. */
function parseKeyframeOffset(raw) {
  if (typeof raw === 'number') return Math.min(1, Math.max(0, raw));
  const text = String(raw == null ? '' : raw).trim().toLowerCase();
  if (text === 'from') return 0;
  if (text === 'to') return 1;
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(%)?$/.exec(text);
  if (!match) return null;
  const number = parseFloat(match[1]);
  const value = match[2] ? number / 100 : number;
  return Math.min(1, Math.max(0, value));
}

/** Compiler frame array -> normalizeKeyframes() input. */
export function compiledKeyframesToFrames(frames) {
  if (!Array.isArray(frames)) return [];
  return frames.map((frame) => {
    const out = { ...((frame && frame.style) || {}) };
    const offset = parseKeyframeOffset(frame && frame.offset);
    if (offset != null) out.offset = offset;
    return out;
  });
}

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

/**
 * Parse a CSS function list into [{ name, args }], names lowercased.
 * Shared by transform, filter and clip-path: a comma inside a function's
 * parentheses (polygon points, cubic-bezier controls) belongs to that
 * function, so it must not split the list itself.
 */
function parseFunctions(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text === 'none') return [];
  const functions = [];
  const pattern = /([a-zA-Z][\w-]*)\s*\(([^)]*)\)/g;
  let match;
  while ((match = pattern.exec(text))) {
    functions.push({
      name: match[1].toLowerCase(),
      args: match[2].split(',').map((part) => part.trim()).filter(Boolean)
    });
  }
  return functions;
}

function parseTransform(value) { return parseFunctions(value); }

/** The unit suffix of a CSS number token ('' for a unitless number). */
function unitOf(token) {
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(.*)$/.exec(String(token == null ? '' : token).trim());
  return match ? match[2].trim() : null;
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

/* ---- filter / clip-path interpolation (P0: paint-only visual effects) ---- */

const FILTER_SPEC = {
  blur: ['0px'],
  brightness: ['1'],
  contrast: ['1'],
  grayscale: ['0'],
  'hue-rotate': ['0deg'],
  invert: ['0'],
  opacity: ['1'],
  saturate: ['1'],
  sepia: ['0']
};

/**
 * Interpolate a filter function list by function name + occurrence, like
 * transform. `none` inserts the identity functions so the effect fades in/out.
 * Unknown functions or incompatible units fall back to the end frame instead
 * of producing an invalid CSS value.
 */
export function interpolateFilter(from, to, t) {
  const rightText = String(to == null ? '' : to).trim();
  const leftText = String(from == null ? '' : from).trim();
  const left = parseFunctions(leftText);
  const right = parseFunctions(rightText);
  if (!left.length && !right.length) return 'none';

  const identity = (fn) => ({
    name: fn.name,
    args: (FILTER_SPEC[fn.name] || fn.args.map(() => '0')).slice()
  });
  // `none` <-> filter interpolates against the identity filter list.
  const leftFns = left.length ? left : right.map(identity);
  const rightFns = right.length ? right : left.map(identity);

  for (const fn of [...leftFns, ...rightFns]) {
    if (!FILTER_SPEC[fn.name]) return rightText || 'none';
  }

  const rightByName = new Map();
  for (const fn of rightFns) {
    if (!rightByName.has(fn.name)) rightByName.set(fn.name, []);
    rightByName.get(fn.name).push(fn);
  }
  const taken = new Map();
  const pieces = [];
  for (const fn of leftFns) {
    const options = rightByName.get(fn.name) || [];
    const index = taken.get(fn.name) || 0;
    taken.set(fn.name, index + 1);
    const other = options[index] || { name: fn.name, args: FILTER_SPEC[fn.name] };
    const count = Math.max(fn.args.length, other.args.length, 1);
    const args = [];
    for (let i = 0; i < count; i++) {
      const a = fn.args[i] != null ? fn.args[i] : FILTER_SPEC[fn.name][i] || '0';
      const b = other.args[i] != null ? other.args[i] : FILTER_SPEC[fn.name][i] || '0';
      const ua = unitOf(a);
      const ub = unitOf(b);
      if (ua == null || ub == null || ua !== ub) return rightText || 'none';
      args.push(interpolateValue(a, b, t));
    }
    pieces.push(`${fn.name}(${args.join(', ')})`);
  }
  for (const [name, functions] of rightByName) {
    for (let i = taken.get(name) || 0; i < functions.length; i++) {
      const target = functions[i].args;
      const count = Math.max(target.length, 1);
      const args = [];
      for (let j = 0; j < count; j++) {
        const a = FILTER_SPEC[name][j] || '0';
        const b = target[j] != null ? target[j] : a;
        const ua = unitOf(a);
        const ub = unitOf(b);
        if (ua == null || ub == null || ua !== ub) return rightText || 'none';
        args.push(interpolateValue(a, b, t));
      }
      pieces.push(`${name}(${args.join(', ')})`);
    }
  }
  return pieces.length ? pieces.join(' ') : 'none';
}

/**
 * Interpolate inset() / circle() / polygon() clip paths. A shape change, a
 * different polygon point count or an unsupported shape takes the end frame —
 * interpolating incompatible geometry produces garbage and can crash the painter.
 */
export function interpolateClipPath(from, to, t) {
  const rightText = String(to == null ? '' : to).trim();
  const leftText = String(from == null ? '' : from).trim();
  const left = parseFunctions(leftText);
  const right = parseFunctions(rightText);
  if (left.length !== 1 || right.length !== 1 || left[0].name !== right[0].name) {
    return rightText || 'none';
  }
  const name = left[0].name;
  const a = left[0].args;
  const b = right[0].args;

  if (name === 'inset') {
    const la = a.join(' ').split(/\s+/).filter(Boolean);
    const lb = b.join(' ').split(/\s+/).filter(Boolean);
    // `round <border-radius>` is a different structure, not a length track.
    if (la.some((token) => /round/i.test(token)) || lb.some((token) => /round/i.test(token))) return rightText;
    if (la.length !== lb.length || !la.length) return rightText;
    const out = [];
    for (let i = 0; i < la.length; i++) {
      if (unitOf(la[i]) == null || unitOf(la[i]) !== unitOf(lb[i])) return rightText;
      out.push(interpolateValue(la[i], lb[i], t));
    }
    return `inset(${out.join(' ')})`;
  }

  if (name === 'circle') {
    const parseCircle = (args) => {
      const flat = args.join(' ').split(/\s+/).filter(Boolean);
      const at = flat.indexOf('at');
      const radius = flat[0];
      const position = at >= 0 ? flat.slice(at + 1) : [];
      if (!radius || !Number.isFinite(parseFloat(radius))) return null;
      // Only numeric radius/position keywords are interpolable (closest-side,
      // center, ... are deliberately left to the end frame).
      if (at >= 0 && flat.slice(1, at).length) return null;
      if (at < 0 && flat.length > 1) return null;
      if (position.some((token) => !Number.isFinite(parseFloat(token)))) return null;
      return { radius, position, at: at >= 0 };
    };
    const ca = parseCircle(a);
    const cb = parseCircle(b);
    if (!ca || !cb || ca.at !== cb.at || ca.position.length !== cb.position.length) return rightText;
    if (unitOf(ca.radius) == null || unitOf(ca.radius) !== unitOf(cb.radius)) return rightText;
    const out = [interpolateValue(ca.radius, cb.radius, t)];
    if (ca.at) {
      out.push('at');
      for (let i = 0; i < ca.position.length; i++) {
        if (unitOf(ca.position[i]) == null || unitOf(ca.position[i]) !== unitOf(cb.position[i])) return rightText;
        out.push(interpolateValue(ca.position[i], cb.position[i], t));
      }
    }
    return `circle(${out.join(' ')})`;
  }

  if (name === 'polygon') {
    const pa = a.map((point) => point.split(/\s+/).filter(Boolean));
    const pb = b.map((point) => point.split(/\s+/).filter(Boolean));
    if (pa.length !== pb.length) return rightText;
    const points = [];
    for (let i = 0; i < pa.length; i++) {
      if (pa[i].length !== pb[i].length) return rightText;
      const coords = [];
      for (let j = 0; j < pa[i].length; j++) {
        if (unitOf(pa[i][j]) == null || unitOf(pa[i][j]) !== unitOf(pb[i][j])) return rightText;
        coords.push(interpolateValue(pa[i][j], pb[i][j], t));
      }
      points.push(coords.join(' '));
    }
    return `polygon(${points.join(', ')})`;
  }
  return rightText;
}

const LENGTH_ANIM_PROPS = new Set([
  'width', 'height', 'minWidth', 'minHeight', 'maxWidth', 'maxHeight',
  'top', 'right', 'bottom', 'left',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
  'flexBasis', 'rowGap', 'columnGap', 'gap'
]);

const SUPPORTED_PROPS = new Set([
  'transform', 'opacity',
  'color', 'backgroundColor',
  'borderColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor',
  'boxShadow', 'filter', 'clipPath',
  ...LENGTH_ANIM_PROPS
]);

// tree.js calls this at module init so the authoritative ACTIVE_LAYOUT_PROPS
// table (including boot-switch classification) drives reflow decisions.
const DEFAULT_LAYOUT_CHECK = (key) => LENGTH_ANIM_PROPS.has(key);
let layoutPropertyCheck = DEFAULT_LAYOUT_CHECK;
export function setAnimationLayoutPropertyCheck(check) {
  layoutPropertyCheck = typeof check === 'function' ? check : DEFAULT_LAYOUT_CHECK;
}

const COLOR_PROPS = new Set([
  'color', 'backgroundColor',
  'borderColor', 'borderTopColor', 'borderRightColor', 'borderBottomColor', 'borderLeftColor'
]);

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
      const rawValue = frame[key];
      // Compiler keyframes store px lengths as bare numbers; give them their
      // unit back so interpolation and downstream style resolution agree.
      const value = LENGTH_ANIM_PROPS.has(key) && typeof rawValue === 'number' ? rawValue + 'px' : rawValue;
      tracks[key].push({ offset: frame.offset, value });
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

/* ---- colour / box-shadow interpolation (P1: incoming-glow, land, etc.) ---- */

const NAMED_COLORS = {
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1], white: [255, 255, 255, 1],
  red: [255, 0, 0, 1], green: [0, 128, 0, 1], blue: [0, 0, 255, 1],
  yellow: [255, 255, 0, 1], orange: [255, 165, 0, 1],
  gray: [128, 128, 128, 1], grey: [128, 128, 128, 1],
  silver: [192, 192, 192, 1], pink: [255, 192, 203, 1]
};

function parseColor(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text) return null;
  if (text === 'transparent') return [0, 0, 0, 0];
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, text)) return NAMED_COLORS[text].slice();
  if (text.startsWith('#')) {
    const hex = text.slice(1);
    const part = (index, length) => parseInt(hex.substr(index, length), 16);
    if (hex.length === 3) return [part(0, 1) * 17, part(1, 1) * 17, part(2, 1) * 17, 1];
    if (hex.length === 4) return [part(0, 1) * 17, part(1, 1) * 17, part(2, 1) * 17, part(3, 1) * 17 / 255];
    if (hex.length === 6) return [part(0, 2), part(2, 2), part(4, 2), 1];
    if (hex.length === 8) return [part(0, 2), part(2, 2), part(4, 2), part(6, 2) / 255];
    return null;
  }
  const match = /^rgba?\(([^)]*)\)$/.exec(text);
  if (!match) return null;
  const parts = match[1].split(/[\s,/]+/).filter(Boolean).map((token) => (
    token.endsWith('%') ? parseFloat(token) * 2.55 : parseFloat(token)
  ));
  if (parts.length < 3 || !parts.slice(0, 3).every(Number.isFinite)) return null;
  const alpha = parts.length > 3 && Number.isFinite(parts[3]) ? parts[3] : 1;
  return [parts[0], parts[1], parts[2], alpha];
}

const clamp = (value, max) => Math.min(max, Math.max(0, value));
const round3 = (value) => Math.round(value * 1000) / 1000;

/** Interpolate any CSS colour we can parse into rgba() numeric components. */
export function interpolateColor(from, to, t) {
  const a = parseColor(from);
  const b = parseColor(to);
  if (!a || !b) return t < 0.5 ? String(from == null ? '' : from) : String(to == null ? '' : to);
  return `rgba(${round3(clamp(a[0] + (b[0] - a[0]) * t, 255))}, `
    + `${round3(clamp(a[1] + (b[1] - a[1]) * t, 255))}, `
    + `${round3(clamp(a[2] + (b[2] - a[2]) * t, 255))}, `
    + `${round3(clamp(a[3] + (b[3] - a[3]) * t, 1))})`;
}

/** Split on whitespace, but not inside colour functions such as rgba(...). */
function splitTokens(value) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let buffer = '';
  for (const char of String(value == null ? '' : value)) {
    if (quote) { buffer += char; if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") { quote = char; buffer += char; continue; }
    if (char === '(') depth++;
    else if (char === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(char) && depth === 0) {
      if (buffer) parts.push(buffer);
      buffer = '';
      continue;
    }
    buffer += char;
  }
  if (buffer) parts.push(buffer);
  return parts;
}

/**
 * Parse one shadow. `lengths` keeps x / y / blur / spread in CSS order (spread
 * is simply the fourth length) and `inset` is preserved as a flag. An unknown
 * structure is marked unsupported so interpolation can take the end frame.
 */
function parseShadowOne(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || text.toLowerCase() === 'none') return null;
  const tokens = splitTokens(text);
  if (!tokens.length) return null;
  let color = null;
  const lengths = [];
  let inset = false;
  let unsupported = false;
  for (const token of tokens) {
    if (token.toLowerCase() === 'inset') { inset = true; continue; }
    if (parseColor(token)) { color = token; continue; }
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[a-z%]+)?$/i.test(token)) {
      // CSS allows a unitless zero length; normalise it so px can interpolate.
      lengths.push(/[a-z%]$/i.test(token) ? token : `${token}px`);
      continue;
    }
    unsupported = true;
  }
  return { color, lengths, inset, unsupported, raw: text };
}

/** Comma-separated shadows, paired by index during interpolation. */
function parseShadowList(value) {
  const text = String(value == null ? '' : value).trim();
  if (!text || text.toLowerCase() === 'none') return null;
  return splitCssList(text).map(parseShadowOne);
}

/** CSS pads a shorter shadow list with transparent zero shadows. */
const ZERO_SHADOW = {
  color: 'transparent',
  lengths: ['0px', '0px', '0px', '0px'],
  inset: false,
  unsupported: false,
  raw: '0 0 0px 0px transparent'
};

function interpolateOneShadow(a, b, t) {
  if (!a || !b || a.unsupported || b.unsupported || a.inset !== b.inset) return b ? b.raw : '';
  const count = Math.max(a.lengths.length, b.lengths.length);
  const pieces = [];
  for (let i = 0; i < count; i++) {
    const left = a.lengths[i] || '0px';
    const right = b.lengths[i] || '0px';
    const ul = unitOf(left);
    const ur = unitOf(right);
    // Incompatible units (px vs em/%) or a structural change take the end frame.
    if (ul == null || ur == null || ul !== ur) return b.raw;
    pieces.push(interpolateValue(left, right, t));
  }
  const fromColor = a.color || 'transparent';
  const toColor = b.color || 'transparent';
  if (parseColor(fromColor) && parseColor(toColor)) pieces.push(interpolateColor(fromColor, toColor, t));
  else pieces.push(toColor); // an unparseable colour takes the end frame
  if (a.inset || b.inset) pieces.push('inset');
  return pieces.join(' ');
}

/**
 * Interpolate box-shadow lists: multiple shadows pair by index, blur and
 * spread are ordinary length tracks, and inset is kept. Unsupported units or
 * structures resolve to the end frame rather than throwing or emitting
 * malformed CSS.
 */
export function interpolateBoxShadow(from, to, t) {
  const a = parseShadowList(from);
  const b = parseShadowList(to);
  if (!a || !b) return t < 0.5 ? String(from == null ? '' : from) : String(to == null ? '' : to);
  const count = Math.max(a.length, b.length);
  const pieces = [];
  for (let i = 0; i < count; i++) {
    pieces.push(interpolateOneShadow(a[i] || ZERO_SHADOW, b[i] || ZERO_SHADOW, t));
  }
  return pieces.join(', ');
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
    // CSS animation identity: used by animationstart / iteration / end events.
    // Element.animate() callers can pass these too; they default to empty.
    this.animationName = String(options.animationName || options.name || '');
    this.pseudoElement = String(options.pseudoElement || '');

    // prefers-reduced-motion (or a game's `.01ms !important` downgrade block)
    // must not leave an infinite animation running forever. Compress to one
    // effectively-instant iteration; the first tick jumps to the end frame.
    if (this._instant) {
      this.duration = Math.min(this.duration, 0.01);
      this.delay = 0;
      if (!Number.isFinite(this.iterations) || this.iterations > 1) this.iterations = 1;
    }

    this.onfinish = null;
    this.oncancel = null;
    // These are the CSS animation events — deliberately separate from the Web
    // Animations `onfinish` / `oncancel` above.
    this.onanimationstart = null;
    this.onanimationiteration = null;
    this.onanimationend = null;
    this.finished = new Promise((resolve) => { this._resolveFinished = resolve; });
    this.playState = 'running';
    this._time = 0;
    this._lastNow = null;
    this._startTime = null;
    this._style = null;
    this._applied = false;
    this._cancelled = false;
    this._listeners = new Map();
    this._started = false;
    this._lastIteration = 0;
    register(node, this);
  }

  get currentTime() { return this._time; }
  get startTime() { return this._startTime; }
  /** Reduced motion, or a <=1ms animation, is over in a single tick. */
  /**
   * Reduced motion, or a <=1ms animation, is over in a single tick.
   * 只对 CSS animation / transition 生效：原版浏览器不会因为系统「减少动态效果」
   * 禁用 `Element.animate()`；羊了个羊的飞牌弧线就是 WAAPI，之前被一并压成
   * 0.01ms，牌直接出现在卡槽里（reduced-motion 用户看不到飞行）。
   */
  get _instant() { return (REDUCED_MOTION && (this._cssAnimation || this._transition)) || (this.duration > 0 && this.duration <= 1); }

  /**
   * CSS animation events are separate from Web Animations' `onfinish`:
   * listeners registered through addEventListener/removeEventListener and the
   * `onanimationstart` / `onanimationiteration` / `onanimationend` callbacks on
   * this Animation object both fire, and a bubbling copy goes to its node.
   */
  _animationEvent(type, elapsedTime) {
    const event = {
      type,
      animationName: this.animationName,
      // Callers pass active time in ms; the DOM event reports seconds.
      elapsedTime: Math.max(0, (Number(elapsedTime) || 0) / 1000),
      pseudoElement: this.pseudoElement,
      target: this,
      currentTarget: this
    };
    this._emit(type, event);
    const handler = this['on' + type];
    if (typeof handler === 'function') handler.call(this, event);
    if (this.node && typeof this.node.dispatchEvent === 'function') {
      this.node.dispatchEvent({
        ...event,
        target: this.node,
        currentTarget: this.node,
        bubbles: true
      });
    }
  }

  _animationStart(elapsedTime) {
    if (this._started) return;
    this._started = true;
    this._animationEvent('animationstart', elapsedTime);
  }

  /**
   * Jump to a local time without advancing the clock. Used to paint the first
   * frame immediately (including negative delays) when an animation is built
   * from computed style, so no frame flickers back to the base style.
   */
  seek(local) {
    if (this._cancelled) return;
    const activeDuration = this.duration * this.iterations;
    if (activeDuration <= 0 || local >= activeDuration) { this._applyEnd(); return; }
    if (local < 0) {
      if (this.fill === 'backwards' || this.fill === 'both') this._render(0);
      else this._clear();
      return;
    }
    this._animationStart(local);
    this._renderAt(local);
  }

  /** Advance from an absolute timestamp (rAF timestamp or performance.now()). */
  tick(now) {
    if (this._cancelled) return;
    if (this._instant) {
      if (this.playState !== 'running') return;
      if (this._lastNow == null) { this._lastNow = now; this._startTime = now; }
      this._time = this.delay + this.duration * this.iterations;
      this._applyEnd();
      this._finish();
      return;
    }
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
    if (local >= 0) this._animationStart(local);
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
    if (iteration > this._lastIteration) {
      this._lastIteration = iteration;
      this._animationEvent('animationiteration', iteration * this.duration);
    }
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
    const active = this.duration * this.iterations;
    this._animationStart(Number.isFinite(active) ? active : 0);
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
      else if (key === 'boxShadow') style.boxShadow = interpolateBoxShadow(from.value, to.value, t);
      else if (key === 'filter') style.filter = interpolateFilter(from.value, to.value, t);
      else if (key === 'clipPath') style.clipPath = interpolateClipPath(from.value, to.value, t);
      else if (COLOR_PROPS.has(key)) style[key] = interpolateColor(from.value, to.value, t);
      else if (LENGTH_ANIM_PROPS.has(key)) style[key] = interpolateValue(from.value, to.value, t);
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
    // Zero-duration / instant animations end without ever reaching _renderAt.
    if (!this._started) this._animationStart(this._time - this.delay);
    const elapsed = this._time - this.delay;
    this._animationEvent('animationend', Number.isFinite(elapsed) ? elapsed : 0);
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
      this._started = false;
      this._lastIteration = 0;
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
  const animation = new Animation(node, normalizeKeyframes(keyframes), opts);
  // Generated ::before / ::after boxes carry the pseudo identity themselves.
  if (!animation.pseudoElement && node && node._pseudo) animation.pseudoElement = String(node._pseudo);
  // CSS animations / transitions need their starting frame on the very first
  // paint (a negative delay means "start mid-timeline"). Element.animate()
  // callers traditionally wait for the first tick, so they keep opting out.
  if (opts.immediate && !animation._instant && animation.playState === 'running') {
    animation.seek(-animation.delay);
  }
  return animation;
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
