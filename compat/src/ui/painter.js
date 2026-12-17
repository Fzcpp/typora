import { fontString, resolveColor, lineHeightOf, wrapLines, measureTextCached } from './text.js';
import { parseFilter, parseClipPath, resolveOffset, resolveCurrentColor } from '../css/values.js';
import { transformMatrix, transformOrigin } from '../css/transform.js';
import { layoutStyleOf, rootFontSizeOf, resolvedFontPxOf, mediaViewportOf } from './tree.js';

/**
 * Paint the retained UI tree into ONE canvas.
 * The canvas becomes a single three.js texture, so the entire UI costs one
 * draw call. Repaint only happens when the tree is dirty.
 */

/**
 * Resolve `border-radius` into corner radii for a box.
 *
 * A percentage radius is relative to the box itself — horizontal radii to the
 * width, vertical radii to the height — so `border-radius: 50%` on a 7×7 dot is
 * a circle. `Number('50%')` is NaN, which used to paint a square.
 *
 * CSS allows one radius per corner; the first value of the shorthand is used for
 * all four corners, which is what every style in the corpus does.
 */
export function boxRadii(radius, width, height) {
  if (radius == null || radius === '') return { rx: 0, ry: 0 };
  const text = String(radius).trim();
  // "a / b": horizontal radii before the slash, vertical radii after it.
  const [horizontal, vertical] = text.split('/');
  const first = (horizontal || '').trim().split(/\s+/)[0] || '0';
  const second = (vertical || '').trim().split(/\s+/)[0] || first;
  return {
    rx: Math.max(0, resolveOffset(first, width)),
    ry: Math.max(0, resolveOffset(second, height))
  };
}

/**
 * The four corner radii as {rx, ry}, in CSS order (top-left, top-right,
 * bottom-right, bottom-left). The shorthand expands like the border-radius
 * grammar, so `10px 0 20px 4px` keeps four different corners instead of
 * collapsing to the first value.
 */
export function cornerRadii(radius, width, height) {
  const zero = [{ rx: 0, ry: 0 }, { rx: 0, ry: 0 }, { rx: 0, ry: 0 }, { rx: 0, ry: 0 }];
  if (radius == null || radius === '') return zero;
  const text = String(radius).trim();
  const [horizontalPart, verticalPart] = text.split('/');
  const toList = (value, fallback) => {
    const parts = String(value == null ? '' : value).trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return fallback;
    // One value means all four corners; the missing case sent `undefined` into the
    // corner list and turned rounded boxes into partial paths.
    if (parts.length === 1) return [parts[0], parts[0], parts[0], parts[0]];
    if (parts.length === 2) return [parts[0], parts[1], parts[0], parts[1]];
    if (parts.length === 3) return [parts[0], parts[1], parts[2], parts[1]];
    return [parts[0], parts[1], parts[2], parts[3]];
  };
  const horizontals = toList(horizontalPart, ['0']);
  const verticals = toList(verticalPart, horizontals);
  const radii = horizontals.map((token, index) => ({
    rx: Math.max(0, resolveOffset(token, width)),
    ry: Math.max(0, resolveOffset(verticals[index] == null ? token : verticals[index], height))
  }));
  // CSS shrinks every radius by the same factor when two on one side overflow.
  let scale = 1;
  const pairs = [[0, 1, width], [2, 3, width], [0, 3, height], [1, 2, height]];
  for (const [a, b, extent] of pairs) {
    const sum = (extent === width ? radii[a].rx + radii[b].rx : radii[a].ry + radii[b].ry);
    if (sum > extent && sum > 0) scale = Math.min(scale, extent / sum);
  }
  return radii.map(({ rx, ry }) => ({ rx: rx * scale, ry: ry * scale }));
}

/** Append one rounded rectangle to the current path (no beginPath). */
function roundedRectSubpath(ctx, x, y, w, h, radii) {
  const [tl, tr, br, bl] = radii;
  const anyRadius = radii.some((corner) => corner.rx > 0 || corner.ry > 0);
  if (!anyRadius) { ctx.rect(x, y, w, h); return; }
  if (typeof ctx.ellipse !== 'function') {
    const r = Math.max(0, Math.min(tl.rx, tl.ry, tr.rx, tr.ry, br.rx, br.ry, bl.rx, bl.ry));
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
    return;
  }
  ctx.moveTo(x + tl.rx, y);
  ctx.lineTo(x + w - tr.rx, y);
  if (tr.rx > 0 || tr.ry > 0) ctx.ellipse(x + w - tr.rx, y + tr.ry, tr.rx, tr.ry, 0, -Math.PI / 2, 0);
  ctx.lineTo(x + w, y + h - br.ry);
  if (br.rx > 0 || br.ry > 0) ctx.ellipse(x + w - br.rx, y + h - br.ry, br.rx, br.ry, 0, 0, Math.PI / 2);
  ctx.lineTo(x + bl.rx, y + h);
  if (bl.rx > 0 || bl.ry > 0) ctx.ellipse(x + bl.rx, y + h - bl.ry, bl.rx, bl.ry, 0, Math.PI / 2, Math.PI);
  ctx.lineTo(x, y + tl.ry);
  if (tl.rx > 0 || tl.ry > 0) ctx.ellipse(x + tl.rx, y + tl.ry, tl.rx, tl.ry, 0, Math.PI, Math.PI * 1.5);
  ctx.closePath();
}

function roundRectPath(ctx, x, y, w, h, radius) {
  ctx.beginPath();
  roundedRectSubpath(ctx, x, y, w, h, cornerRadii(radius, w, h));
}

const BLEND_MODES = {
  normal: 'source-over',
  multiply: 'multiply',
  screen: 'screen',
  overlay: 'overlay',
  darken: 'darken',
  lighten: 'lighten',
  'color-dodge': 'color-dodge',
  'color-burn': 'color-burn',
  'hard-light': 'hard-light',
  'soft-light': 'soft-light',
  difference: 'difference',
  exclusion: 'exclusion',
  hue: 'hue',
  saturation: 'saturation',
  color: 'color',
  luminosity: 'luminosity',
  pluslighter: 'lighter'
};

/** Map a CSS filter chain onto a canvas `ctx.filter` string. */
export function mapFilter(value) {
  const filters = parseFilter(value);
  if (!filters.length) return '';
  const parts = [];
  for (const filter of filters) {
    const percent = String(filter.raw || '').trim().endsWith('%');
    const amount = percent ? filter.value / 100 : filter.value;
    switch (filter.name) {
      case 'blur':
        parts.push('blur(' + (filter.value || 0) + 'px)');
        break;
      case 'brightness':
      case 'contrast':
      case 'saturate':
      case 'opacity':
        parts.push(filter.name + '(' + (amount || 1) + ')');
        break;
      case 'grayscale':
      case 'sepia':
      case 'invert':
        parts.push(filter.name + '(' + (percent ? amount : (filter.value || 1)) + ')');
        break;
      case 'hue-rotate':
        parts.push('hue-rotate(' + (filter.value || 0) + 'deg)');
        break;
      case 'drop-shadow':
        parts.push('drop-shadow(' + filter.raw + ')');
        break;
      default:
        break;
    }
  }
  return parts.join(' ');
}

/** Apply clip-path (inset/circle/ellipse) as an extra canvas clip. */
function applyClipPath(ctx, value, x, y, w, h) {
  const clip = parseClipPath(value);
  if (!clip) return;
  if (clip.type === 'inset') {
    const top = resolveOffset(clip.top, h);
    const right = resolveOffset(clip.right, w);
    const bottom = resolveOffset(clip.bottom, h);
    const left = resolveOffset(clip.left, w);
    const radius = resolveOffset(clip.radius, Math.min(w, h));
    roundRectPath(ctx, x + left, y + top, Math.max(0, w - left - right), Math.max(0, h - top - bottom), radius);
    ctx.clip();
    return;
  }
  const cx = x + resolveOffset(clip.at?.x, w);
  const cy = y + resolveOffset(clip.at?.y, h);
  if (clip.type === 'circle') {
    const radius = clip.radius === 'closest-side'
      ? Math.min(w, h) / 2
      : resolveOffset(clip.radius, Math.min(w, h));
    ctx.beginPath();
    ctx.arc(cx, cy, Math.max(0, radius), 0, Math.PI * 2);
    ctx.clip();
    return;
  }
  if (clip.type === 'ellipse') {
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(0, resolveOffset(clip.radiusX, w)), Math.max(0, resolveOffset(clip.radiusY, h)), 0, 0, Math.PI * 2);
    ctx.clip();
  }
}

function layersOf(value) {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value.layers)) return value.layers;
  if (Array.isArray(value.stops)) return [value];
  return null;
}

/** CSS keywords paint nothing; canvas would reuse the previous fillStyle for them. */
const NO_PAINT_RE = /^(none|initial|inherit|unset|revert|revert-layer)$/i;
/** Colours that fill nothing; painting them is a wasted draw call. */
const TRANSPARENT_RE = /^(transparent|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0(\.0+)?\s*\))$/i;

function solidOf(value) {
  const text = typeof value === 'string' ? value
    : value && typeof value === 'object' && typeof value.color === 'string' ? value.color
      : null;
  if (text == null) return null;
  const trimmed = text.trim();
  return trimmed === '' || NO_PAINT_RE.test(trimmed) ? null : text;
}

/** Named colours the painter can need to take apart (kept small on purpose). */
const NAMED_RGB = {
  transparent: [0, 0, 0, 0], white: [255, 255, 255, 1], black: [0, 0, 0, 1],
  red: [255, 0, 0, 1], green: [0, 128, 0, 1], blue: [0, 0, 255, 1],
  yellow: [255, 255, 0, 1], cyan: [0, 255, 255, 1], magenta: [255, 0, 255, 1],
  aqua: [0, 255, 255, 1], fuchsia: [255, 0, 255, 1], lime: [0, 255, 0, 1],
  orange: [255, 165, 0, 1], purple: [128, 0, 128, 1], gray: [128, 128, 128, 1],
  grey: [128, 128, 128, 1], silver: [192, 192, 192, 1], maroon: [128, 0, 0, 1],
  olive: [128, 128, 0, 1], navy: [0, 0, 128, 1], teal: [0, 128, 128, 1],
  pink: [255, 192, 203, 1], gold: [255, 215, 0, 1]
};

/** A CSS colour as [r, g, b, a] (channels 0-255, alpha 0-1), or null. */
function colorChannels(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (!text) return null;
  if (NAMED_RGB[text]) return NAMED_RGB[text].slice();
  const hex = /^#([\da-f]{3,8})$/.exec(text);
  if (hex) {
    const digits = hex[1];
    if (digits.length === 3 || digits.length === 4) {
      const at = (index) => parseInt(digits[index].repeat(2), 16);
      return [at(0), at(1), at(2), digits.length === 4 ? at(3) / 255 : 1];
    }
    if (digits.length === 6 || digits.length === 8) {
      const at = (index) => parseInt(digits.slice(index, index + 2), 16);
      return [at(0), at(2), at(4), digits.length === 8 ? at(6) / 255 : 1];
    }
    return null;
  }
  const fn = /^rgba?\(([^)]+)\)$/.exec(text);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const channel = (part) => (part.endsWith('%') ? (parseFloat(part) * 255) / 100 : parseFloat(part));
    const alpha = parts[3] == null ? 1 : (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]));
    const values = [channel(parts[0]), channel(parts[1]), channel(parts[2]), alpha];
    return values.every((number) => Number.isFinite(number)) ? values : null;
  }
  return null;
}

function rgbaString(channels) {
  return 'rgba(' + Math.round(channels[0]) + ', ' + Math.round(channels[1]) + ', '
    + Math.round(channels[2]) + ', ' + Math.round(channels[3] * 1000) / 1000 + ')';
}

/**
 * CSS interpolates gradient stops in *premultiplied* sRGB: a stop that fades to
 * `transparent` keeps its colour and only loses alpha. Canvas 2D interpolates the
 * raw channels, so the same two stops ramp towards black instead — the radial glow
 * in gradient-kinds came out with alpha 0.18 where the reference has 0.45.
 *
 * Where a zero-alpha stop meets a coloured one the premultiplied ramp is exactly
 * "that colour, alpha shrinking", so borrowing the colour reproduces it. Stops
 * with a partial alpha next to a different colour are left alone (rare in practice).
 */
function premultiplyStops(list) {
  if (!Array.isArray(list) || list.length < 2) return list;
  const channels = list.map((item) => colorChannels(item.color));
  for (let index = 0; index < list.length; index++) {
    const own = channels[index];
    if (!own || own[3] > 0) continue;
    let borrow = null;
    for (let back = index - 1; back >= 0 && !borrow; back--) {
      if (channels[back] && channels[back][3] > 0) borrow = channels[back];
    }
    for (let ahead = index + 1; ahead < list.length && !borrow; ahead++) {
      if (channels[ahead] && channels[ahead][3] > 0) borrow = channels[ahead];
    }
    if (!borrow) continue;
    const replacement = [borrow[0], borrow[1], borrow[2], 0];
    channels[index] = replacement;
    list[index].color = rgbaString(replacement);
  }
  return list;
}

/** CSS stop positions as fractions of the gradient ray, with nulls filled in. */
function resolveStops(stops, length) {
  const list = stops.map((stop) => ({
    color: stop.color,
    pos: stop.offset == null ? null
      : stop.unit === 'px' ? stop.offset / Math.max(1, length)
        : stop.unit === '%' ? stop.offset / 100
          : stop.offset
  }));
  if (!list.length) return [];
  if (list[0].pos == null) list[0].pos = 0;
  if (list[list.length - 1].pos == null) list[list.length - 1].pos = 1;
  let index = 0;
  while (index < list.length) {
    if (list[index].pos != null) { index++; continue; }
    let end = index;
    while (end < list.length && list[end].pos == null) end++;
    const start = list[index - 1].pos;
    const stop = list[end].pos;
    const span = end - index + 1;
    for (let cursor = index; cursor < end; cursor++) {
      list[cursor].pos = start + (stop - start) * ((cursor - index + 1) / span);
    }
    index = end;
  }
  let previous = 0;
  for (const item of list) {
    if (item.pos < previous) item.pos = previous;
    previous = item.pos;
  }
  return premultiplyStops(list);
}

/** Repeat a resolved stop list across the ray (repeating-*-gradient). */
function expandRepeating(list) {
  if (list.length < 2) return list;
  const first = list[0].pos;
  const period = list[list.length - 1].pos - first;
  if (!(period > 0)) return list;
  const out = [];
  const limit = 3000;
  for (let cycle = 0; cycle * period + first <= 1 && out.length < limit; cycle++) {
    for (const item of list) out.push({ color: item.color, pos: cycle * period + item.pos });
  }
  return out.length > 1 ? out : list;
}

function applyStops(gradient, list) {
  for (const item of list) {
    gradient.addColorStop(Math.min(1, Math.max(0, item.pos)), item.color);
  }
}

function directionAngle(direction, w, h) {
  const tokens = String(direction || '').split(/\s+/).filter(Boolean);
  const has = (name) => tokens.includes(name);
  const diagonal = (Math.atan2(w, h) * 180) / Math.PI;
  if (has('top') && has('right')) return diagonal;
  if (has('bottom') && has('right')) return 180 - diagonal;
  if (has('bottom') && has('left')) return 180 + diagonal;
  if (has('top') && has('left')) return 360 - diagonal;
  if (has('right')) return 90;
  if (has('left')) return 270;
  if (has('top')) return 0;
  return 180;
}

function linearGeometry(angle, x, y, w, h) {
  const radians = (angle * Math.PI) / 180;
  const dx = Math.sin(radians);
  const dy = -Math.cos(radians);
  const length = Math.abs(w * Math.sin(radians)) + Math.abs(h * Math.cos(radians));
  const cx = x + w / 2;
  const cy = y + h / 2;
  return {
    x0: cx - (dx * length) / 2,
    y0: cy - (dy * length) / 2,
    x1: cx + (dx * length) / 2,
    y1: cy + (dy * length) / 2,
    length
  };
}

function resolvePositionToken(token, size) {
  const text = String(token ?? '').trim().toLowerCase();
  if (text === 'left' || text === 'top') return 0;
  if (text === 'right' || text === 'bottom') return size;
  if (text === 'center') return size / 2;
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(px|%)?$/.exec(text);
  if (!match) return size / 2;
  const value = parseFloat(match[1]);
  return match[2] === '%' ? (value / 100) * size : value;
}

function radialGeometry(layer, x, y, w, h) {
  const cx = x + resolvePositionToken(layer.center?.x ?? '50%', w);
  const cy = y + resolvePositionToken(layer.center?.y ?? '50%', h);
  const left = cx - x;
  const right = x + w - cx;
  const top = cy - y;
  const bottom = y + h - cy;
  const corners = [Math.hypot(left, top), Math.hypot(right, top), Math.hypot(left, bottom), Math.hypot(right, bottom)];
  const keyword = layer.size?.keyword || 'farthest-corner';
  if (layer.size?.rx) {
    const rx = layer.size.rx.unit === '%' ? (layer.size.rx.offset / 100) * w : layer.size.rx.offset;
    const ry = layer.size.ry
      ? (layer.size.ry.unit === '%' ? (layer.size.ry.offset / 100) * h : layer.size.ry.offset)
      : rx;
    return { cx, cy, rx: Math.max(rx, 0.01), ry: Math.max(ry, 0.01) };
  }
  if (layer.shape === 'circle') {
    const radius = keyword === 'closest-side' ? Math.min(left, right, top, bottom)
      : keyword === 'farthest-side' ? Math.max(left, right, top, bottom)
        : keyword === 'closest-corner' ? Math.min(...corners)
          : Math.max(...corners);
    return { cx, cy, rx: Math.max(radius, 0.01), ry: Math.max(radius, 0.01) };
  }
  if (keyword === 'closest-side' || keyword === 'farthest-side') {
    const pick = keyword === 'closest-side' ? Math.min : Math.max;
    return { cx, cy, rx: Math.max(pick(left, right), 0.01), ry: Math.max(pick(top, bottom), 0.01) };
  }
  // A corner-sized ellipse keeps the box's aspect ratio and passes through that
  // corner: solving (dx^2 + dy^2) / s^2 = 1 gives s = sqrt(2) for the farthest
  // corner and 1/sqrt(2) for the closest one. Dropping the factor made every
  // radial-gradient(ellipse at ...) end 41% short of the corner, so the fade
  // finished inside the box: a #ffb03a blob turned transparent mid-box.
  const pick = keyword === 'closest-corner' ? Math.min : Math.max;
  const factor = keyword === 'closest-corner' ? Math.SQRT1_2 : Math.SQRT2;
  return {
    cx,
    cy,
    rx: Math.max(pick(left, right) * factor, 0.01),
    ry: Math.max(pick(top, bottom) * factor, 0.01)
  };
}

/** Fill the current path with one gradient layer. */
function paintGradientLayer(ctx, layer, x, y, w, h) {
  if (!layer || !Array.isArray(layer.stops) || !layer.stops.length) return;
  if (layer.type === 'image') return;
  if (layer.type === 'radial') {
    const geometry = radialGeometry(layer, x, y, w, h);
    const unit = Math.max(geometry.rx, geometry.ry);
    let list = resolveStops(layer.stops, unit);
    if (layer.repeating) list = expandRepeating(list);
    ctx.save();
    ctx.translate(geometry.cx, geometry.cy);
    ctx.scale(geometry.rx, geometry.ry);
    const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    applyStops(gradient, list);
    ctx.fillStyle = gradient;
    ctx.fill();
    ctx.restore();
    return;
  }
  const angle = layer.angle != null ? layer.angle : directionAngle(layer.direction, w, h);
  const line = linearGeometry(angle, x, y, w, h);
  let list = resolveStops(layer.stops, line.length);
  if (layer.repeating) list = expandRepeating(list);
  const gradient = ctx.createLinearGradient(line.x0, line.y0, line.x1, line.y1);
  applyStops(gradient, list);
  ctx.fillStyle = gradient;
  ctx.fill();
}

/** Split a comma list of layer values (no parentheses inside these ones). */
function layerList(value) {
  if (value == null || value === '') return null;
  const parts = String(value).split(',').map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts : null;
}

/** One axis of `background-size`; `auto` falls back to the box for a gradient. */
function sizeAxis(token, area, fallback) {
  const text = String(token == null ? 'auto' : token).trim().toLowerCase();
  if (!text || text === 'auto') return fallback;
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return fallback;
  return text.endsWith('%') ? (area * number) / 100 : number;
}

/** One axis of `background-position`; percentages follow the (area - size) rule. */
function positionAxis(token, area, size) {
  const text = String(token == null ? '' : token).trim().toLowerCase();
  if (!text) return 0;
  if (text === 'left' || text === 'top') return 0;
  if (text === 'center') return (area - size) / 2;
  if (text === 'right' || text === 'bottom') return area - size;
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return 0;
  return text.endsWith('%') ? ((area - size) * number) / 100 : number;
}

/**
 * The tile of one background layer: size, start offset and which axes repeat.
 *
 * A gradient without `background-size` fills the box, so null means "paint it
 * across the whole box" and keeps the old single-fill path.
 */
function backgroundTile(style, index, x, y, w, h) {
  const sizes = layerList(style.backgroundSize);
  if (!sizes) return null;
  const size = String(sizes[index % sizes.length] || '').trim().toLowerCase();
  if (!size || size === 'cover' || size === 'contain') return null;
  const parts = size.split(/\s+/);
  const tw = Math.max(0, sizeAxis(parts[0], w, w));
  const th = Math.max(0, sizeAxis(parts[1], h, parts[0] == null ? h : tw));
  if (!(tw > 0) || !(th > 0)) return null;
  const positions = layerList(style.backgroundPosition);
  const position = (positions && positions[index % positions.length]) || '0% 0%';
  const positionParts = String(position).split(/\s+/);
  const ox = positionAxis(positionParts[0], w, tw);
  const oy = positionAxis(positionParts[1] != null ? positionParts[1] : 'center', h, th);
  const repeats = layerList(style.backgroundRepeat);
  const repeat = String((repeats && repeats[index % repeats.length]) || 'repeat').toLowerCase();
  return {
    tw,
    th,
    ox,
    oy,
    repeatX: repeat !== 'no-repeat' && repeat !== 'repeat-y',
    repeatY: repeat !== 'no-repeat' && repeat !== 'repeat-x'
  };
}

/** Tile offsets covering [0, area) from `start`, or just `start` when not repeating. */
function tileStarts(start, area, size, repeat) {
  if (!repeat) return [start];
  const list = [];
  let first = start;
  while (first > 0) first -= size;
  for (let position = first; position < area; position += size) list.push(position);
  return list.length ? list : [start];
}

/**
 * Render one tile into an offscreen canvas and repeat it with a pattern.
 *
 * Clipping per tile (what this used to do) re-rasterises the tile edges every
 * 20px: the seams are anti-aliased on their own and the dots land a pixel off.
 * CSS repeats a texture, so we rasterise the tile once and let the pattern do
 * the repeating — same pixels, same phase.
 */
function tilePattern(ctx, layer, tile, originX, originY) {
  const doc = globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') return null;
  try {
    const canvas = doc.createElement('canvas');
    const width = Math.max(1, Math.round(tile.tw));
    const height = Math.max(1, Math.round(tile.th));
    canvas.width = width;
    canvas.height = height;
    const layerCtx = canvas.getContext('2d');
    if (!layerCtx || typeof layerCtx.clearRect !== 'function') return null;
    layerCtx.clearRect(0, 0, width, height);
    layerCtx.beginPath();
    layerCtx.rect(0, 0, width, height);
    paintGradientLayer(layerCtx, layer, 0, 0, width, height);
    // Repeat mode comes from the layer: forcing 'repeat' painted an 8px
    // no-repeat stripe at every 8px down the box.
    const repeat = tile.repeatX
      ? (tile.repeatY ? 'repeat' : 'repeat-x')
      : (tile.repeatY ? 'repeat-y' : 'no-repeat');
    const pattern = ctx.createPattern(canvas, repeat);
    if (!pattern) return null;
    const offsetX = originX + tile.ox;
    const offsetY = originY + tile.oy;
    if (typeof pattern.setTransform === 'function' && typeof DOMMatrix !== 'undefined') {
      pattern.setTransform(new DOMMatrix().translateSelf(offsetX, offsetY));
    } else {
      // Without pattern transforms the caller falls back to the clipped loop.
      return null;
    }
    return pattern;
  } catch {
    return null;
  }
}

/** Paint one gradient layer as a repeated tile. */
function paintTiledGradient(ctx, layer, box, tile, radius, originX = box[0], originY = box[1]) {
  const pattern = tilePattern(ctx, layer, tile, originX, originY);
  if (pattern) {
    ctx.save();
    roundRectPath(ctx, box[0], box[1], box[2], box[3], radius);
    ctx.fillStyle = pattern;
    ctx.fill();
    ctx.restore();
    return;
  }
  const [x, y, w, h] = box;
  ctx.save();
  roundRectPath(ctx, x, y, w, h, radius);
  ctx.clip();
  const xs = tileStarts(tile.ox, w, tile.tw, tile.repeatX);
  const ys = tileStarts(tile.oy, h, tile.th, tile.repeatY);
  if (xs.length * ys.length > 4096) {
    // A pathological tile size: one fill beats thousands of clips.
    paintGradientLayer(ctx, layer, x, y, w, h);
    ctx.restore();
    return;
  }
  for (const dx of xs) {
    for (const dy of ys) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(x + dx, y + dy, tile.tw, tile.th);
      ctx.clip();
      paintGradientLayer(ctx, layer, x + dx, y + dy, tile.tw, tile.th);
      ctx.restore();
    }
  }
  ctx.restore();
}

/**
 * The style the painter works from: the resolved cascade, not the flat boot bag.
 * A node the game created at runtime has an empty bag, so backgrounds and
 * borders never painted on SPA pages while their text did.
 */
function styleOf(node) {
  return layoutStyleOf(node) || node.style || {};
}

/**
 * The element's computed `color` — the value `currentColor` stands for.
 * Runtime-created nodes and inline `color` writes both arrive through the
 * cascade, so this is the one place the painter needs to look.
 */
function currentColorOf(style, fallback = '#000') {
  const raw = style && style.color;
  const value = typeof raw === 'string' ? raw
    : (raw && typeof raw === 'object' && typeof raw.color === 'string' ? raw.color : null);
  return value && value.trim() && !/^currentcolor$/i.test(value.trim()) ? value.trim() : fallback;
}

/** Resolve `currentColor` against the element before asking canvas for a colour. */
function paintColor(value, style, fallback = '#000') {
  return resolveColor(resolveCurrentColor(value, currentColorOf(style, fallback)), fallback);
}

/**
 * A gradient usable as a text fill. `-webkit-background-clip: text` paints the
 * background through the glyphs; canvas has no glyph path, but a gradient
 * fillStyle on fillText gives the same result for the linear case.
 */
function gradientFillFor(ctx, style, x, y, w, h) {
  const layers = layersOf(style.background) || layersOf(style.backgroundImage);
  if (!layers || !layers.length) return null;
  const layer = layers[layers.length - 1];
  if (!layer || !Array.isArray(layer.stops) || !layer.stops.length) return null;
  if (layer.type === 'radial') {
    const list = resolveStops(layer.stops, Math.max(w, h, 1));
    return list[0] ? list[0].color : null;
  }
  const angle = layer.angle != null ? layer.angle : directionAngle(layer.direction, w, h);
  const line = linearGeometry(angle, x, y, w, h);
  let list = resolveStops(layer.stops, line.length);
  if (layer.repeating) list = expandRepeating(list);
  const gradient = ctx.createLinearGradient(line.x0, line.y0, line.x1, line.y1);
  applyStops(gradient, list);
  return gradient;
}

/** Does this box paint its background through the text? */
function clipsBackgroundToText(style) {
  const clip = String(style.WebkitBackgroundClip || style.backgroundClip || '').trim().toLowerCase();
  return clip === 'text';
}

/** A border width in CSS px; the compiler stores numbers, keep the parse defensive. */
function borderPx(value) {
  const number = Number.parseFloat(String(value));
  return Number.isFinite(number) ? Math.max(0, number) : 0;
}

/**
 * `background-image: url(...)` 层。
 *
 * 编译器只把渐变结构化成对象；url 层还是原始字符串，layersOf() 读不到它，于是
 * 运行时设置的 `el.style.backgroundImage = url(data:...)`（羊了个羊的卡槽图案）
 * 一张都没画出来。这里直接解析字符串，按 background-size / -position 摆放。
 */
function urlLayersOf(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || NO_PAINT_RE.test(text)) return null;
  const urls = [];
  const pattern = /url\(\s*(['"]?)([^'")]+)\1\s*\)/g;
  let match;
  while ((match = pattern.exec(text))) urls.push(match[2]);
  return urls.length ? urls : null;
}

/** 一张图片层：cover/contain/auto 三种尺寸，位置沿用背景的百分比/关键字。 */
function paintImageLayer(ctx, node, style, index, url, area, originX, originY, boxW, boxH) {
  const image = imageFor(url, node);
  if (!image) return;
  const naturalWidth = image.naturalWidth || image.width || 0;
  const naturalHeight = image.naturalHeight || image.height || 0;
  if (!naturalWidth || !naturalHeight) return;
  // 解析后的 computed 不一定带这三项（编译产物把它们放在节点基线里），逐级回退。
  const pick = (key) => (style && style[key] != null ? style[key]
    : (node && node.style && node.style[key] != null ? node.style[key] : null));
  const sizes = layerList(pick('backgroundSize'));
  const positions = layerList(pick('backgroundPosition'));
  const repeats = layerList(pick('backgroundRepeat'));
  const size = String((sizes && sizes[index % sizes.length]) || 'auto').trim().toLowerCase();
  const position = String((positions && positions[index % positions.length]) || '0% 0%').trim();
  const repeat = String((repeats && repeats[index % repeats.length]) || 'repeat').trim().toLowerCase();
  let tw = naturalWidth;
  let th = naturalHeight;
  if (size === 'cover' || size === 'contain') {
    const scale = size === 'cover'
      ? Math.max(boxW / naturalWidth, boxH / naturalHeight)
      : Math.min(boxW / naturalWidth, boxH / naturalHeight);
    tw = naturalWidth * scale;
    th = naturalHeight * scale;
  } else if (size !== 'auto' && size !== 'initial') {
    const parts = size.split(/\s+/);
    tw = Math.max(0, sizeAxis(parts[0], boxW, boxW));
    th = parts[1] == null ? tw * (naturalHeight / naturalWidth) : Math.max(0, sizeAxis(parts[1], boxH, tw));
  }
  if (!(tw > 0) || !(th > 0)) return;
  const parts = position.split(/\s+/);
  const ox = originX + positionAxis(parts[0], boxW, tw);
  const oy = originY + positionAxis(parts[1] != null ? parts[1] : 'center', boxH, th);
  ctx.save();
  ctx.beginPath();
  roundRectPath(ctx, area.x, area.y, area.w, area.h, style.borderRadius);
  ctx.clip();
  if (repeat.includes('repeat')) {
    const pattern = ctx.createPattern(image, 'repeat');
    if (pattern) {
      ctx.fillStyle = pattern;
      ctx.fillRect(area.x, area.y, area.w, area.h);
    }
  } else {
    ctx.drawImage(image, ox, oy, tw, th);
  }
  ctx.restore();
}

function background(ctx, node, x, y, w, h) {
  const style = styleOf(node);
  // The glyphs carry this background (gradient text), so the box stays clear.
  if (clipsBackgroundToText(style)) return;
  // `background-origin: padding-box` (the initial value) positions and sizes every
  // layer against the padding box while the paint area stays the border box. Using
  // the border box put every layer of a bordered element 1px off.
  const borderLeft = borderPx(style.borderLeftWidth ?? style.borderWidth);
  const borderRight = borderPx(style.borderRightWidth ?? style.borderWidth);
  const borderTop = borderPx(style.borderTopWidth ?? style.borderWidth);
  const borderBottom = borderPx(style.borderBottomWidth ?? style.borderWidth);
  const originX = x + borderLeft;
  const originY = y + borderTop;
  const boxW = Math.max(0, w - borderLeft - borderRight);
  const boxH = Math.max(0, h - borderTop - borderBottom);
  const layers = layersOf(style.background) || layersOf(style.backgroundImage);
  const hasLayers = Array.isArray(layers) && layers.length > 0;
  const urlLayers = hasLayers ? null : urlLayersOf(style.backgroundImage);
  // Computed styles always carry a `backgroundColor`; painting "transparent" is a
  // real fill call for nothing (it also showed up as an extra entry in paint tests).
  const solidRaw = solidOf(style.background) || solidOf(style.backgroundImage) || style.backgroundColor;
  const solid = solidRaw != null && !TRANSPARENT_RE.test(String(solidRaw).trim()) ? solidRaw : null;
  if (solid == null && !hasLayers && !urlLayers) return;
  // background-clip bounds the *paint area*: border-box reaches under the border,
  // padding-box stops at its inner edge, content-box at the padding. Sizing every
  // layer against the padding box was already right; the area was not, so a
  // content-box background still covered the padding.
  const area = backgroundArea(style, node, x, y, w, h, originX, originY, boxW, boxH);
  // Chrome snaps painted box edges to whole device pixels: a table cell that
  // measures 117.4 wide paints its background up to x=129, so a column divider
  // is a hard edge instead of one blended column (the table-layout case had a
  // half-covered column at 129 that the reference does not have). A transform
  // moves the box in device space, where layout coordinates are not the ones
  // being rounded, so those are left alone.
  if (!style.transform || style.transform === 'none') {
    const snapLeft = Math.round(area.x);
    const snapTop = Math.round(area.y);
    const snapRight = Math.round(area.x + area.w);
    const snapBottom = Math.round(area.y + area.h);
    area.x = snapLeft;
    area.y = snapTop;
    area.w = Math.max(0, snapRight - snapLeft);
    area.h = Math.max(0, snapBottom - snapTop);
  }
  const bounded = area.x !== x || area.y !== y || area.w !== w || area.h !== h;
  if (bounded) {
    ctx.save();
    ctx.beginPath();
    roundedRectSubpath(ctx, area.x, area.y, area.w, area.h, cornerRadii(style.borderRadius, area.w, area.h));
    ctx.clip();
  }
  roundRectPath(ctx, area.x, area.y, area.w, area.h, style.borderRadius);
  if (solid != null) {
    ctx.fillStyle = paintColor(solid, style, 'transparent');
    ctx.fill();
  }
  if (hasLayers) {
    // CSS paints the first layer on top, so fill in reverse order.
    for (let index = layers.length - 1; index >= 0; index--) {
      const layer = layers[index];
      // 编译产物里的 url 层是 { type: "image", url }：渐变绘制器对它什么都不画。
      if (layer && layer.type === 'image' && layer.url) {
        paintImageLayer(ctx, node, style, index, layer.url, area, originX, originY, boxW, boxH);
        continue;
      }
      const tile = backgroundTile(style, index, originX, originY, boxW, boxH);
      if (tile) paintTiledGradient(ctx, layer, [area.x, area.y, area.w, area.h], tile, style.borderRadius, originX, originY);
      else paintGradientLayer(ctx, layer, originX, originY, boxW, boxH);
    }
  }
  if (urlLayers) {
    // 同样是最上层先画：列表第一项压在最后一项之上。
    for (let index = urlLayers.length - 1; index >= 0; index--) {
      paintImageLayer(ctx, node, style, index, urlLayers[index], area, originX, originY, boxW, boxH);
    }
  }
  if (bounded) ctx.restore();
}

/**
 * List markers.
 *
 * A marker is not a box in the flow: Chrome places it in the padding area left
 * of the li, right-aligned at 0.4em before the content edge, centred on the line
 * and 0.35em across (measured at three font sizes). `decimal` is the same anchor
 * with the ordinal drawn on the text baseline.
 */
function listOrdinal(node) {
  const parent = node.parentElement;
  if (!parent) return 1;
  let index = 0;
  for (const child of parent._children) {
    if (String(child.tagName || '').toUpperCase() !== 'LI') continue;
    index++;
    if (child === node) break;
  }
  return index || 1;
}

function fontPxOfStyle(style) {
  const raw = style && style.fontSize;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 16;
  const text = String(raw ?? '').trim();
  const match = /^(-?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(text);
  if (!match) return 16;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : 16;
}

function paintListMarker(ctx, node, style, x, y) {
  if (String(node.tagName || '').toUpperCase() !== 'LI') return;
  const type = String(style.listStyleType || '').trim().toLowerCase();
  if (!type || type === 'none') return;
  const fontSize = fontPxOfStyle(style);
  const lineHeight = lineHeightOf(style);
  const frame = node._frame;
  const contentLeft = x + (frame ? frame.borderLeft + frame.paddingLeft : 0);
  // The line box starts at the item's content edge, not at its border box: an
  // `li { padding: 2px 0 }` put a 150px disc one pixel high.
  const lineTop = y + (frame ? frame.borderTop + frame.paddingTop : 0);
  const size = fontSize * 0.35;
  // Measured in Chrome at 10/13/20/40/80/150px: the disc is 0.35em across and
  // its centre sits 0.532em + 7.2px left of the content edge (0.532 = the disc's
  // radius plus its distance from the content).
  const centerX = contentLeft - (fontSize * 0.527 + 7.41);
  // The disc is centred on the line box and lifted by 0.041em — the offset the
  // same six sizes give (+6.2px on a 150px run, +1.7px on a 40px one).
  const centerY = lineTop + lineHeight / 2 + fontSize * 0.0433;
  const right = contentLeft - fontSize * 0.4;
  const color = paintColor(style.color, style, '#e6edf3');
  ctx.save();
  if (type === 'disc' || type === 'circle' || type === 'square') {
    ctx.fillStyle = color;
    if (type === 'square') {
      ctx.fillRect(centerX - size / 2, centerY - size / 2, size, size);
    } else {
      ctx.beginPath();
      ctx.arc(centerX, centerY, size / 2, 0, Math.PI * 2);
      if (type === 'circle') {
        ctx.strokeStyle = color;
        ctx.lineWidth = Math.max(1, fontSize * 0.04);
        ctx.stroke();
      } else {
        ctx.fill();
      }
    }
    ctx.restore();
    return;
  }
  const label = String(listOrdinal(node)) + (type === 'decimal' ? '.' : '');
  ctx.font = fontString(style);
  ctx.fillStyle = color;
  ctx.textAlign = 'right';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText(label, right, centerY + fontSize * 0.3);
  ctx.restore();
}
/** -webkit-line-clamp as a positive line count, or 0 when it does not apply. */
function lineClampOf(style) {
  const raw = style && (style.WebkitLineClamp != null ? style.WebkitLineClamp : style.lineClamp);
  const value = Number(String(raw == null ? '' : raw).trim());
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** The box a background paints into, from background-clip. */
function backgroundArea(style, node, x, y, w, h, originX, originY, boxW, boxH) {
  const clip = String(style.backgroundClip || style.WebkitBackgroundClip || 'border-box').trim().toLowerCase();
  if (clip !== 'padding-box' && clip !== 'content-box') return { x, y, w, h };
  if (clip === 'padding-box') return { x: originX, y: originY, w: boxW, h: boxH };
  const frame = node && node._frame;
  const pick = (name) => (frame ? (frame[name] || 0) : Number(style[name]) || 0);
  const left = pick('paddingLeft');
  const right = pick('paddingRight');
  const top = pick('paddingTop');
  const bottom = pick('paddingBottom');
  return {
    x: originX + left,
    y: originY + top,
    w: Math.max(0, boxW - left - right),
    h: Math.max(0, boxH - top - bottom)
  };
}

/**
 * Inset box shadows.
 *
 * Chrome draws them as the ring between the border box and the box shrunk by
 * the spread and moved by the offset, blurred. Painting that ring (even-odd)
 * and blurring it with the canvas filter matches a hard spread exactly, where
 * casting the shadow of an inverse path left the ring solid.
 */
/**
 * The inner radii of an inset shadow: every corner shrinks by the spread, so
 * `border-radius: 10px` with a 40px spread leaves square inner corners
 * (Chrome: max(0, radius - spread)). Reusing the outer radii rounded the hole.
 */
function insetRadii(radius, w, h, spread) {
  const radii = cornerRadii(radius, w, h);
  if (!(spread > 0)) return radii;
  return radii.map((corner) => ({
    rx: Math.max(0, corner.rx - spread),
    ry: Math.max(0, corner.ry - spread)
  }));
}

function paintInsetShadows(ctx, node, style, x, y, w, h) {
  const layers = (style.boxShadowLayers || (style.boxShadow ? [style.boxShadow] : []))
    .filter((layer) => layer && layer.inset);
  if (!layers.length) return;
  ctx.save();
  ctx.beginPath();
  roundedRectSubpath(ctx, x, y, w, h, cornerRadii(style.borderRadius, w, h));
  ctx.clip();
  for (let index = layers.length - 1; index >= 0; index--) {
    const layer = layers[index];
    const spread = Number(layer.spread) || 0;
    const blur = Math.max(0, Number(layer.blur) || 0);
    const dx = Number(layer.x) || 0;
    const dy = Number(layer.y) || 0;
    const holeW = Math.max(0, w - spread * 2);
    const holeH = Math.max(0, h - spread * 2);
    ctx.save();
    // The outer layer arms a blurred shadow; leaving it armed cast that shadow
    // from the ring itself and smeared it into the hole (a 12px soft fringe
    // where Chrome has a one-pixel edge).
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    if (blur > 0 && 'filter' in ctx) ctx.filter = 'blur(' + blur + 'px)';
    ctx.beginPath();
    roundedRectSubpath(ctx, x, y, w, h, cornerRadii(style.borderRadius, w, h));
    roundedRectSubpath(ctx, x + dx + spread, y + dy + spread, holeW, holeH, insetRadii(style.borderRadius, w, h, spread));
    ctx.fillStyle = paintColor(String(layer.color || 'rgba(0,0,0,0.35)'), style, 'rgba(0,0,0,0.35)');
    ctx.fill('evenodd');
    ctx.restore();
  }
  ctx.restore();
}

/** Per-side border width, colour and line style, with the shorthand as fallback. */
function borderSides(style) {
  const shadedWidth = Number(style.borderWidth) || 0;
  const shadedColor = style.borderColor || '#000';
  const shadedStyle = String(style.borderStyle || (shadedWidth > 0 ? 'solid' : 'none')).toLowerCase();
  const sides = {};
  for (const side of ['Top', 'Right', 'Bottom', 'Left']) {
    const width = style['border' + side + 'Width'];
    const color = style['border' + side + 'Color'];
    const lineStyle = style['border' + side + 'Style'];
    sides[side] = {
      width: width == null ? shadedWidth : Number(width) || 0,
      color: color || shadedColor,
      style: String(lineStyle || shadedStyle).toLowerCase()
    };
  }
  return sides;
}

/**
 * Chrome's dash pattern for dashed/dotted borders, measured off a 3px divider:
 * 6px dash + 3px gap, i.e. 2x/1x the border width.
 */
function dashPattern(width, lineStyle) {
  const unit = Math.max(1, width);
  if (lineStyle === 'dashed') return [unit * 2, unit];
  if (lineStyle === 'dotted') return [unit, unit];
  return null;
}

/**
 * CSS border painting.
 *
 * The border is the ring between the outer rounded rect and the inner one (each
 * corner radius reduced by the border width), and adjacent sides meet on a 45°
 * miter seam. Painting four axis-aligned rectangles instead left the corners
 * square, and a dashed side was drawn solid because the style was ignored.
 */
/**
 * Dashed / dotted borders.
 *
 * Blink keeps the dash length fixed (2x the border width for `dashed`, 1x for
 * `dotted`) and then spreads the *gaps* so the whole side is covered: a 760px
 * 3px divider gets 85 dashes of 6px and 84 gaps of 2.976px, a period of 8.976
 * rather than 9. Drawing with an integer period drifts a pixel by the far end,
 * so the dashes are painted as rects at fractional positions instead.
 */
function paintDashes(ctx, side, info, pattern, x, y, w, h, style) {
  const horizontal = side === 'Top' || side === 'Bottom';
  const length = horizontal ? w : h;
  if (!(length > 0)) return;
  const unit = Math.max(1, info.width);
  const dashLength = Math.max(1, pattern[0]);
  const gapGuess = Math.max(1, pattern[1]);
  const count = Math.max(1, Math.round(length / (dashLength + gapGuess)) + 1);
  const gap = count > 1 ? (length - count * dashLength) / (count - 1) : 0;
  const step = dashLength + gap;
  ctx.fillStyle = paintColor(info.color, style, '#000');
  for (let index = 0; index < count; index += 1) {
    const offset = index * step;
    if (horizontal) {
      const top = side === 'Top' ? y : y + h - unit;
      ctx.fillRect(x + offset, top, dashLength, unit);
    } else {
      const left = side === 'Left' ? x : x + w - unit;
      ctx.fillRect(left, y + offset, unit, dashLength);
    }
  }
}

function border(ctx, node, x, y, w, h) {
  if (!(w > 0) || !(h > 0)) return;
  const style = styleOf(node);
  const sides = borderSides(style);
  const order = ['Top', 'Right', 'Bottom', 'Left'];
  const painted = order.filter((side) => sides[side].width > 0
    && sides[side].style !== 'none' && sides[side].style !== 'hidden');
  if (!painted.length) return;
  const { Top, Right, Bottom, Left } = sides;
  const radii = cornerRadii(style.borderRadius, w, h);
  const innerX = x + Left.width;
  const innerY = y + Top.width;
  const innerW = Math.max(0, w - Left.width - Right.width);
  const innerH = Math.max(0, h - Top.width - Bottom.width);
  const innerRadii = [
    { rx: Math.max(0, radii[0].rx - Left.width), ry: Math.max(0, radii[0].ry - Top.width) },
    { rx: Math.max(0, radii[1].rx - Right.width), ry: Math.max(0, radii[1].ry - Top.width) },
    { rx: Math.max(0, radii[2].rx - Right.width), ry: Math.max(0, radii[2].ry - Bottom.width) },
    { rx: Math.max(0, radii[3].rx - Left.width), ry: Math.max(0, radii[3].ry - Bottom.width) }
  ];
  const ringPath = () => {
    ctx.beginPath();
    roundedRectSubpath(ctx, x, y, w, h, radii);
    if (innerW > 0 && innerH > 0) roundedRectSubpath(ctx, innerX, innerY, innerW, innerH, innerRadii);
  };
  const uniform = painted.length === 4
    && Top.width === Right.width && Top.width === Bottom.width && Top.width === Left.width
    && Top.color === Right.color && Top.color === Bottom.color && Top.color === Left.color
    && Top.style === Right.style && Top.style === Bottom.style && Top.style === Left.style;
  if (uniform && Top.style === 'solid') {
    // A centred stroke is pixel-identically the same ring for a uniform border and
    // matches the browser's anti-aliasing better than an evenodd fill (the fill
    // cost 0.20% on the radius case, the stroke 0.00%).
    const half = Top.width / 2;
    const strokeRadii = radii.map((corner) => ({
      rx: Math.max(0, corner.rx - half),
      ry: Math.max(0, corner.ry - half)
    }));
    ctx.beginPath();
    roundedRectSubpath(ctx, x + half, y + half, Math.max(0, w - Top.width), Math.max(0, h - Top.width), strokeRadii);
    ctx.lineWidth = Top.width;
    ctx.strokeStyle = paintColor(Top.color, style, '#000');
    ctx.stroke();
    return;
  }
  const seams = {
    Top: [[x - 1, y - 1], [x + w + 1, y - 1], [x + w - Right.width, y + Top.width], [x + Left.width, y + Top.width]],
    Right: [[x + w + 1, y - 1], [x + w + 1, y + h + 1], [x + w - Right.width, y + h - Bottom.width], [x + w - Right.width, y + Top.width]],
    Bottom: [[x - 1, y + h + 1], [x + w + 1, y + h + 1], [x + w - Right.width, y + h - Bottom.width], [x + Left.width, y + h - Bottom.width]],
    Left: [[x - 1, y - 1], [x - 1, y + h + 1], [x + Left.width, y + h - Bottom.width], [x + Left.width, y + Top.width]]
  };
  for (const side of painted) {
    const info = sides[side];
    const points = seams[side];
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(points[0][0], points[0][1]);
    for (let index = 1; index < points.length; index += 1) ctx.lineTo(points[index][0], points[index][1]);
    ctx.closePath();
    ctx.clip();
    const pattern = dashPattern(info.width, info.style);
    if (pattern) {
      paintDashes(ctx, side, info, pattern, x, y, w, h, style);
    } else {
      ringPath();
      ctx.fillStyle = paintColor(info.color, style, '#000');
      ctx.fill('evenodd');
    }
    ctx.restore();
  }
}

function textFill(ctx, value, style, x, y, w, h) {
  if (value && typeof value === 'object' && value.stops) {
    const vertical = value.direction !== 'horizontal';
    const gradient = vertical
      ? ctx.createLinearGradient(0, y, 0, y + h)
      : ctx.createLinearGradient(x, 0, x + w, 0);
    for (const stop of value.stops) gradient.addColorStop(stop.offset, stop.color);
    return gradient;
  }
  return paintColor(value, style, '#000');
}

function parseObjectPosition(value) {
  const text = String(value ?? '50% 50%').trim().toLowerCase();
  const tokens = text.split(/\s+/);
  const horizontal = { left: 0, center: 0.5, right: 1 };
  const vertical = { top: 0, center: 0.5, bottom: 1 };
  const first = tokens[0] || '50%';
  const second = tokens[1] || '50%';
  const toRatio = (token, keywords) => {
    if (token in keywords) return keywords[token];
    if (token.endsWith('%')) return parseFloat(token) / 100;
    if (/^[\d.]+px$/.test(token)) return parseFloat(token);
    return 0.5;
  };
  return { x: toRatio(first, horizontal), y: toRatio(second, vertical) };
}

let imageLoader = null;
const imageCache = new Map();
const waitingNodes = new Set();

/** The host's image decoder, injected by the runtime (`platform.loadImage`). */
export function setImageLoader(loader) { imageLoader = loader || null; }

/**
 * A drawable for an image source, or null while it is still decoding.
 *
 * `node.attrs.src` is a *string*: handing it to drawImage drew nothing (the
 * call throws and the catch swallowed it), so every `<img>` painted an empty
 * box. The decoded element is cached by URL and the nodes that asked for it are
 * marked dirty, which repaints them on the next frame.
 */
function imageFor(src, node) {
  if (src == null) return null;
  if (typeof src !== 'string') return src;
  const cached = imageCache.get(src);
  if (cached === 'pending' || cached === 'none') return null;
  if (cached) return cached;
  if (!imageLoader) return null;
  imageCache.set(src, 'pending');
  if (node) waitingNodes.add(node);
  Promise.resolve(imageLoader(src)).then((result) => {
    imageCache.set(src, result && result.image ? result.image : 'none');
    if (node && node.attrs) {
      node.attrs.naturalWidth = result ? result.width : 0;
      node.attrs.naturalHeight = result ? result.height : 0;
    }
    for (const waiting of waitingNodes) waiting.markDirty && waiting.markDirty('paint');
    waitingNodes.clear();
  }).catch(() => imageCache.set(src, 'none'));
  return null;
}

function drawTexture(ctx, image, x, y, w, h, style) {
  const fit = style.objectFit || 'fill';
  const naturalWidth = image.naturalWidth || image.width || 0;
  const naturalHeight = image.naturalHeight || image.height || 0;
  if (fit === 'fill' || !naturalWidth || !naturalHeight) {
    ctx.drawImage(image, x, y, w, h);
    return;
  }
  let scale;
  if (fit === 'contain') scale = Math.min(w / naturalWidth, h / naturalHeight);
  else if (fit === 'cover') scale = Math.max(w / naturalWidth, h / naturalHeight);
  else if (fit === 'scale-down') scale = Math.min(1, Math.min(w / naturalWidth, h / naturalHeight));
  else if (fit === 'none') scale = 1;
  else { ctx.drawImage(image, x, y, w, h); return; }
  const destWidth = naturalWidth * scale;
  const destHeight = naturalHeight * scale;
  const position = parseObjectPosition(style.objectPosition);
  ctx.drawImage(image, x + (w - destWidth) * position.x, y + (h - destHeight) * position.y, destWidth, destHeight);
}

function paintDecorations(ctx, style, line, tx, ty, fontSize, baselineOffset) {
  const decoration = style.textDecorationLine || style.textDecoration;
  if (!decoration || decoration === 'none') return;
  const text = String(decoration);
  const width = measureTextCached(ctx, line, style);
  const align = ctx.textAlign;
  let startX = tx;
  if (align === 'center') startX = tx - width / 2;
  else if (align === 'right' || align === 'end') startX = tx - width;
  const thickness = Number(style.textDecorationThickness) || Math.max(1, Math.round(fontSize / 14));
  const underlineOffset = Number(style.textUnderlineOffset) || Math.round(fontSize * 0.16);
  const color = paintColor(style.textDecorationColor, style, paintColor(style.color, style, '#000'));
  ctx.fillStyle = color;
  const baseline = ty + baselineOffset;
  const lines = {
    underline: baseline + underlineOffset,
    'line-through': baseline - fontSize * 0.32,
    overline: baseline - fontSize * 0.82
  };
  for (const [kind, offsetY] of Object.entries(lines)) {
    if (!text.includes(kind)) continue;
    ctx.fillRect(startX, offsetY, width, thickness);
  }
}

function paintText(ctx, node, x, y, w, h, options = {}) {
  let text = String(node._text || '');
  if (!text) return;
  const style = textStyleOf(node);
  if (style.textTransform === 'uppercase') text = text.toUpperCase();
  else if (style.textTransform === 'lowercase') text = text.toLowerCase();
  else if (style.textTransform === 'capitalize') text = text.replace(/\b\w/g, (c) => c.toUpperCase());

  ctx.font = fontString(style);
  // Leave `textRendering` at the host default: forcing geometricPrecision turns
  // hinting off, which at 13–14px draws noticeably fatter stems than DOM text.
  if ('textRendering' in ctx) ctx.textRendering = 'auto';
  // `background-clip: text` paints the element's *background* through its glyphs,
  // so the result is still bounded by the background painting area: Chrome showed
  // only the 20px-tall part of a 30px glyph that sat inside the box. Filling the
  // glyph directly without the box clip made the title look bigger and offset.
  const clipBox = options.clipToBox;
  if (clipBox && clipBox.w > 0 && clipBox.h > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(clipBox.x, clipBox.y, clipBox.w, clipBox.h);
    ctx.clip();
  }
  // `background-clip: text` paints the element background through the glyphs, so
  // the gradient is laid out against the element background box, not against the
  // text run: a 760px gradient seen through four 30px glyphs is nearly one colour
  // (Chrome showed solid cyan), while a run-sized gradient swept the whole ramp
  // across the four characters.
  const fillBox = clipBox && clipBox.w > 0 && clipBox.h > 0 ? clipBox : { x, y, w, h };
  ctx.fillStyle = clipsBackgroundToText(style)
    ? (gradientFillFor(ctx, style, fillBox.x, fillBox.y, fillBox.w, fillBox.h) || textFill(ctx, style.color, style, x, y, w, h))
    : textFill(ctx, style.color, style, x, y, w, h);
  // The layout hands us the line's baseline: drawing from it keeps glyphs and
  // boxes on the same grid (canvas 'top' is the em box, not the line box).
  const baselineY = Number.isFinite(options.baselineY) ? options.baselineY : null;
  ctx.textAlign = style.textAlign || 'left';
  ctx.textBaseline = baselineY != null ? 'alphabetic' : (style.textBaseline || 'top');
  if (style.letterSpacing != null && 'letterSpacing' in ctx) {
    const raw = style.letterSpacing;
    let spacing = 0;
    if (typeof raw === 'number') spacing = raw;
    else if (String(raw).endsWith('em')) spacing = parseFloat(raw) * fontPxOfStyle(style);
    else spacing = parseFloat(raw) || 0;
    ctx.letterSpacing = spacing + 'px';
  }
  if (style.textShadow) {
    const shadow = style.textShadow;
    ctx.shadowColor = paintColor(shadow.color || 'rgba(0,0,0,0.5)', style, 'rgba(0,0,0,0.5)');
    ctx.shadowBlur = Number(shadow.blur) || 0;
    ctx.shadowOffsetX = Number(shadow.x) || 0;
    ctx.shadowOffsetY = Number(shadow.y) || 0;
  }
  const align = ctx.textAlign;
  // A caller that hands us an already-inset box (the text child of an element
  // whose padding the layout has consumed) opts out, so padding is not applied
  // twice — without having to rewrite the read-only computed style.
  const inset = options.insetByPadding !== false;
  const pad = (side) => (inset ? (Number(style['padding' + side]) || 0) : 0);
  let tx = x + pad('Left');
  if (align === 'center') tx = x + w / 2;
  else if (align === 'right') tx = x + w - pad('Right');
  const fontSize = fontPxOfStyle(style);
  const lineHeight = lineHeightOf(style);
  let lines = wrapLines(ctx, text, style, w);
  const clamp = lineClampOf(style);
  if (clamp > 0 && lines.length > clamp) {
    // The layout already dropped the extra line boxes; the last visible line
    // ends with an ellipsis, which is how Chrome renders -webkit-line-clamp.
    lines = lines.slice(0, clamp);
    lines[clamp - 1] = ellipsize(ctx, lines[clamp - 1], style, w);
  }
  // Keep the fractional baseline the layout computed: rounding it moved 13px
  // text (line-height 20, half-leading .5) one pixel down, because Chrome paints
  // at the fractional position with subpixel antialiasing.
  // Land the baseline on the pixel grid. Chrome's DOM layout keeps a fractional
  // baseline but its LCD antialiasing keeps the stems inside one pixel row; a
  // canvas fill at 279.5 smears over two rows and reads a full pixel lower
  // (measured centroid 274.62 vs 273.58 on 13px text). Flooring matched it.
  let ty = baselineY != null ? Math.floor(baselineY) : y + pad('Top');
  const middle = baselineY == null && style.textBaseline === 'middle';
  if (middle) ty = y + (h - lineHeight * lines.length) / 2 + lineHeight / 2 + (options.textOffsetY ?? 2);
  const baselineOffset = middle ? -lineHeight / 2 + fontSize * 0.36 : fontSize * 0.8;
  const stroke = style.textStroke;
  for (const line of lines) {
    ctx.fillText(line, tx, ty);
    if (stroke && typeof ctx.strokeText === 'function') {
      ctx.lineWidth = Number(stroke.width) || 1;
      ctx.strokeStyle = paintColor(stroke.color, style, '#000');
      ctx.strokeText(line, tx, ty);
    }
    // Decorations are positioned from the text top, so hand them the top that
    // corresponds to this baseline instead of the baseline itself.
    const decorTop = baselineY != null ? ty - fontSize * 0.8 : ty;
    paintDecorations(ctx, style, line, tx, decorTop, fontSize, baselineOffset);
    ty += lineHeight;
  }
  if (clipBox && clipBox.w > 0 && clipBox.h > 0) ctx.restore();
  if (style.textShadow) {
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }
  if (style.letterSpacing != null && 'letterSpacing' in ctx) ctx.letterSpacing = '0px';
}

/**
 * Paint with the same matrix getBoundingClientRect reports, about the same
 * origin. A skew is a raw matrix, and a translate inside a skewed transform
 * lands where the skew puts it — the old per-function regexes could not say
 * that and ignored translateY entirely.
 */
/** em/rem/vm lengths inside a transform need the resolved type and canvas. */
function transformContext(node) {
  const viewport = mediaViewportOf();
  let top = node;
  while (top.parentElement) top = top.parentElement;
  return {
    fontSize: resolvedFontPxOf(node),
    rootFontSize: rootFontSizeOf(node),
    viewportWidth: viewport.width || Number(top.layout && top.layout.w) || 0,
    viewportHeight: viewport.height || Number(top.layout && top.layout.h) || 0
  };
}

function applyTransform(ctx, style, x, y, w, h, node) {
  if (!style || !style.transform || style.transform === 'none') return;
  const matrix = transformMatrix(style, w, h, transformContext(node));
  if (!matrix) return;
  const origin = transformOrigin(style, w, h);
  ctx.translate(x + origin.x, y + origin.y);
  ctx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
  ctx.translate(-(x + origin.x), -(y + origin.y));
}

/**
 * Typography for a text run.
 *
 * This used to walk `node.style` (the flat bag the build writes), which is empty
 * for every node a game creates at runtime: the icon lost its `color`, the title
 * fell back to 14px instead of 30px, and `background-clip: text` never reached
 * the text layer, so a gradient title painted as flat small text. The cascade is
 * the one source of truth for layout, background and border already.
 */
function textStyleOf(node) {
  // A synthetic run (`{ _text, style }`) carries a fully resolved bag already and
  // has no node identity, so it must not go through the selector matcher.
  if (node && node.nodeType == null) return { ...(node.style || {}) };
  const style = styleOf(node);
  const raw = String(style && style.fontSize != null ? style.fontSize : '').trim();
  // Relative computed font-size resolves against the real root/parent size.
  if (raw && /(?:em|rem|%)$/i.test(raw)) {
    const px = resolvedFontPxOf(node);
    if (Number.isFinite(px) && px > 0) return { ...style, fontSize: px };
  }
  return style;
}

/**
 * Truncate a run to `maxWidth` and end it with an ellipsis
 * (`text-overflow: ellipsis` + `white-space: nowrap`).
 */
function ellipsize(ctx, text, style, maxWidth) {
  const full = measureTextCached(ctx, text, style, 0);
  if (!(maxWidth > 0) || full <= maxWidth) return text;
  const dotsWidth = measureTextCached(ctx, '…', style, 0);
  const budget = Math.max(0, maxWidth - dotsWidth);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (measureTextCached(ctx, text.slice(0, mid), style, 0) <= budget) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low) + '…';
}

/**
 * A text child carries its own box; typography is inherited from its element.
 * Padding is already removed from the child box, so it must not be applied twice.
 */
function paintTextChild(ctx, child, parent, options) {
  const style = textStyleOf(parent);
  // The child box *is* the text box: the parent's padding is already outside it,
  // so it must not be applied a second time. This used to zero the four padding
  // keys on the style object, which was harmless while `textStyleOf` returned a
  // freshly built bag and became a live mutation once it started returning the
  // node's cached computed style: painting cleared `.screen { padding: 24px }`,
  // and the next layout pass put the whole screen at the origin.
  const box = { ...options, insetByPadding: false };

  // text-overflow only applies to a nowrap run clipped by the element itself.
  const truncate = String(parent.style.textOverflow || '') === 'ellipsis'
    && String(parent.style.whiteSpace || '') === 'nowrap';
  let contentWidth = 0;
  if (truncate) {
    const frame = parent._frame;
    contentWidth = Math.max(0, parent.layout.w - (frame
      ? frame.borderLeft + frame.borderRight + frame.paddingLeft + frame.paddingRight
      : 0));
    ctx.font = fontString(style);
  }

  // Inline layout breaks a run into per-line fragments; each one is already
  // positioned, so it is drawn from its own box without re-wrapping.
  const fragments = child._fragments;
  if (Array.isArray(fragments) && fragments.length) {
    for (const fragment of fragments) {
      const raw = String(fragment.text ?? '');
      const text = truncate ? ellipsize(ctx, raw, style, contentWidth) : raw;
      if (!text || !(fragment.w > 0) || !(fragment.h > 0)) continue;
      const clipToBox = clipsBackgroundToText(style) && parent.layout
        ? { x: parent.layout.x, y: parent.layout.y, w: parent.layout.w, h: parent.layout.h }
        : null;
      paintText(ctx, { _text: text, style: { ...style, whiteSpace: 'nowrap', textAlign: 'left' } },
        fragment.x, fragment.y, fragment.w, fragment.h,
        { ...box, clipToBox, ...(Number.isFinite(fragment.baseline) ? { baselineY: fragment.baseline } : {}) });
    }
    return;
  }

  const { x, y, w, h } = child.layout || {};
  const raw = String(child._text || '');
  if (!raw || !(w > 0) || !(h > 0)) return;
  const text = truncate ? ellipsize(ctx, raw, style, contentWidth) : raw;
  const ownClip = clipsBackgroundToText(style) ? { x, y, w, h } : null;
  paintText(ctx, { _text: text, style }, x, y, w, h, { ...box, clipToBox: ownClip });
}

/**
 * Paint order inside one stacking context (CSS 2.1 appendix E, simplified).
 *
 * Children are painted by z-index: non-positioned and `auto` boxes form the 0
 * group in tree order, negatives go behind it and positives in ascending order
 * in front. Painting in DOM order drew a `z-index: 0` box above a `z-index: 3`
 * one whenever it came later in the markup.
 */
function stackingKey(node) {
  const style = styleOf(node);
  const raw = style.zIndex;
  const text = raw == null ? '' : String(raw).trim();
  if (text === '' || text === 'auto') return 0;
  const numeric = Number(text);
  return Number.isFinite(numeric) ? numeric : 0;
}

/**
 * The paint phase of a child inside its stacking context (CSS 2.1 appendix E):
 * 0 negative z-index, 1 in-flow, 2 positioned with z-index auto/0, 3 positive.
 *
 * z-index alone was not enough: a `position: relative` box whose z-index is
 * auto still paints after every in-flow box of the same context. Without that,
 * the absolutely positioned square of a badge sat *under* the paragraph that
 * follows it, so white text showed through where the square covers it.
 */
function stackingPhase(node, z) {
  if (node.nodeType !== 1) return 1;
  const positioned = String(styleOf(node).position || 'static') !== 'static';
  if (!positioned) return 1;
  if (z < 0) return 0;
  if (z > 0) return 3;
  return 2;
}

function paintOrder(children) {
  const entries = [];
  for (let index = 0; index < children.length; index++) {
    const child = children[index];
    const z = child.nodeType === 3 ? 0 : stackingKey(child);
    entries.push({ child, index, z, phase: stackingPhase(child, z) });
  }
  entries.sort((left, right) => (left.phase - right.phase) || (left.z - right.z) || (left.index - right.index));
  return entries;
}

function paintNode(ctx, node, options = {}) {
  if (!node.painted || node.nodeType === 3) return;
  if (node.data?.backdropOnly && !options.backdropOnly && options.backdropActive) return;
  const { x, y, w, h } = node.layout;
  if (w <= 0 || h <= 0) return;
  const style = styleOf(node);
  const opacity = style.opacity == null ? 1 : Number(style.opacity);

  ctx.save();
  applyTransform(ctx, style, x, y, w, h, node);
  if (opacity < 1) ctx.globalAlpha = opacity;
  const blend = style.mixBlendMode && BLEND_MODES[String(style.mixBlendMode).toLowerCase()];
  if (blend && 'globalCompositeOperation' in ctx) ctx.globalCompositeOperation = blend;
  if (style.filter && style.filter !== 'none' && 'filter' in ctx) {
    const filter = mapFilter(style.filter);
    if (filter) ctx.filter = filter;
  }
  const shadowLayers = (style.boxShadowLayers || (style.boxShadow ? [style.boxShadow] : []))
    .filter((layer) => layer && !layer.inset);
  // A hard spread (`0 0 0 4px c`) is exactly an inflated copy of the box, so it
  // is painted as its own shape. Blurred layers are cast by the background fill
  // below, which can carry one shadow; the deepest one is used so the visible
  // glow survives.
  let softShadow = null;
  for (let index = shadowLayers.length - 1; index >= 0; index--) {
    const layer = shadowLayers[index];
    const spread = Number(layer.spread) || 0;
    const blur = Number(layer.blur) || 0;
    if (spread > 0 && blur <= 0) {
      roundRectPath(
        ctx,
        x - spread + (Number(layer.x) || 0),
        y - spread + (Number(layer.y) || 0),
        w + spread * 2,
        h + spread * 2,
        style.borderRadius
      );
      ctx.fillStyle = String(layer.color || 'rgba(0,0,0,0.35)');
      ctx.fill();
      continue;
    }
    if (blur > 0 && !softShadow) softShadow = layer;
  }
  if (!softShadow) softShadow = shadowLayers.find((layer) => Number(layer.blur) > 0) || shadowLayers[0] || null;
  if (softShadow) {
    ctx.shadowColor = String(softShadow.color || 'rgba(0,0,0,0.35)');
    ctx.shadowBlur = Number(softShadow.blur) || 0;
    ctx.shadowOffsetX = Number(softShadow.x) || 0;
    ctx.shadowOffsetY = Number(softShadow.y) || 0;
  }
  if (node._clip) {
    roundRectPath(ctx, x, y, w, h, style.borderRadius);
    ctx.clip();
  }
  if (style.clipPath && style.clipPath !== 'none') applyClipPath(ctx, style.clipPath, x, y, w, h);

  if (style.backdropFilter && options.backdrop && options.viewport) {
    const match = /blur\(\s*([\d.]+)px\s*\)/.exec(String(style.backdropFilter));
    const radius = match ? Number(match[1]) : 8;
    let source = options.backdrop;

    // CSS backdrop-filter samples the already-composited page, which includes
    // overlays such as .vignette. Build that composite once per repaint.
    if (!options.backdropComposite && options.createCanvas && options.root) {
      try {
        const scratch = options.createCanvas(options.viewport.width, options.viewport.height);
        const scratchCtx = scratch.getContext('2d');
        scratchCtx.drawImage(options.backdrop, 0, 0, options.viewport.width, options.viewport.height);
        for (const child of options.root._children) {
          if (child.data?.backdropOnly) paintNode(scratchCtx, child, { backdropOnly: true });
        }
        options.backdropComposite = scratch;
      } catch { /* fall back to raw world canvas */ }
    }
    if (options.backdropComposite) source = options.backdropComposite;

    const outerFilter = 'filter' in ctx ? ctx.filter : '';
    ctx.save();
    roundRectPath(ctx, x, y, w, h, style.borderRadius);
    ctx.clip();
    if ('filter' in ctx) ctx.filter = 'blur(' + radius + 'px)';
    try {
      ctx.drawImage(source, 0, 0, options.viewport.width, options.viewport.height);
    } catch { /* backdrop source cannot be sampled on this platform */ }
    if ('filter' in ctx) ctx.filter = outerFilter;
    ctx.restore();
  }

  // A host that composites a live canvas beneath the UI layer paints the
  // document background itself, before that canvas: body's background sits
  // behind its children in CSS, so painting it here would cover the canvas.
  if (!(options.skipRootBackground && node === options.root)) {
    background(ctx, node, x, y, w, h);
    // Inset shadows sit above the background and below the border and content.
    paintInsetShadows(ctx, node, style, x, y, w, h);
  }
  paintListMarker(ctx, node, style, x, y);

  // Box shadow belongs to the background only; text uses its own shadow.
  ctx.shadowColor = 'transparent';
  ctx.shadowBlur = 0;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;

  const texture = imageFor(node.attrs.texture || node.attrs.src, node);
  if (texture && typeof ctx.drawImage === 'function') {
    try { drawTexture(ctx, texture, x, y, w, h, style); } catch { /* invalid texture */ }
  }

  // A canvas is a replaced element: its drawing buffer is painted into the
  // content box, in tree order. The runtime composites its own game canvas
  // every frame (games animate it without touching the DOM), so skip that one.
  const buffer = node.attrs && node.attrs.canvasRef;
  if (buffer && buffer !== options.gameCanvas && typeof ctx.drawImage === 'function') {
    const frame = node._frame;
    const left = frame ? frame.borderLeft + frame.paddingLeft : 0;
    const top = frame ? frame.borderTop + frame.paddingTop : 0;
    const boxWidth = Math.max(0, w - left - (frame ? frame.borderRight + frame.paddingRight : 0));
    const boxHeight = Math.max(0, h - top - (frame ? frame.borderBottom + frame.paddingBottom : 0));
    if (boxWidth > 0 && boxHeight > 0) {
      try { ctx.drawImage(buffer, x + left, y + top, boxWidth, boxHeight); } catch { /* not drawable */ }
    }
  }

  border(ctx, node, x, y, w, h);
  paintText(ctx, node, x, y, w, h, options);

  for (const entry of paintOrder(node._children)) {
    const child = entry.child;
    if (child.nodeType === 3) { paintTextChild(ctx, child, node, options); continue; }
    paintNode(ctx, child, options);
  }
  ctx.restore();
}

/**
 * @param {import('./tree.js').UINode} root
 * @param {CanvasRenderingContext2D} ctx
 * @param {{width:number,height:number}} viewport
 * @param {{backdrop?:any, viewport?:{width:number,height:number}}} options
 */
/** Paint only a node's own background box (the document backdrop). */
export function paintBackground(node, ctx, viewport) {
  if (!node || !node.painted) return false;
  const { x, y, w, h } = node.layout || {};
  if (!(w > 0) || !(h > 0)) return false;
  background(ctx, node, x, y, w, h);
  return true;
}

export function paint(root, ctx, viewport, options = {}) {
  let backdropActive = false;
  const scan = (node) => {
    if (node.painted && styleOf(node).backdropFilter) backdropActive = true;
    for (const child of node._children) scan(child);
  };
  scan(root);
  ctx.clearRect(0, 0, viewport.width, viewport.height);
  ctx.save();
  paintNode(ctx, root, { ...options, viewport, backdropActive });
  ctx.restore();
  root.clearDirty();
}

export function isDirty(root) {
  if (!root) return false;
  const dirty = root.dirty;
  // markDirty/markDirtyAggregate 会把 paint/layout 聚合标记一路传播到布局根；
  // 空闲帧若根上无标记，整棵树也无标记。直接用根标记 O(1) 判断，避免每帧全树扫描。
  // 旧递归路径保留在开关后用于回退/排查（部分直接写子节点 dirty 标志的夹具）。
  if (globalThis.__typoraDisableFastIsDirty !== true) {
    return Boolean(dirty && (dirty.paint || dirty.layout));
  }
  if (dirty && (dirty.paint || dirty.layout)) return true;
  for (const child of root._children || []) {
    if (child && child.dirty && isDirty(child)) return true;
  }
  return false;
}

export default { paint, isDirty, mapFilter };
