/**
 * CSS transform → 2D matrix, shared by the rect layer (getBoundingClientRect)
 * and the canvas painter.
 *
 * The two used to parse the same declaration separately: the painter matched
 * only translate(...), so translateY(...) moved the reported box and not the
 * painted pixels, and the rect path read translateY's argument from args[1]
 * (which does not exist) so it moved nothing at all. Lengths also carry units —
 * Chrome reads translateY(.05em) on a 96px inline-block as 4.8px.
 *
 * Everything here is pure: callers pass the resolved font sizes and viewport.
 */

const IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

const multiply = (left, right) => ({
  a: left.a * right.a + left.c * right.b,
  b: left.b * right.a + left.d * right.b,
  c: left.a * right.c + left.c * right.d,
  d: left.b * right.c + left.d * right.d,
  e: left.a * right.e + left.c * right.f + left.e,
  f: left.b * right.e + left.d * right.f + left.f
});

/**
 * Resolve one length token. `reference` is the axis the percentage counts
 * against (border-box width for X, height for Y).
 */
export function transformLength(value, reference, context = {}) {
  const token = String(value == null ? '' : value).trim();
  if (!token || token === '0') return 0;
  const number = parseFloat(token);
  if (!Number.isFinite(number)) return 0;
  const fontSize = context.fontSize || 16;
  const rootFontSize = context.rootFontSize || fontSize;
  const viewportWidth = context.viewportWidth || 0;
  const viewportHeight = context.viewportHeight || 0;
  if (token.endsWith('%')) return (number * reference) / 100;
  if (token.endsWith('rem')) return number * rootFontSize;
  if (token.endsWith('em')) return number * fontSize;
  if (token.endsWith('vmin')) return (number * Math.min(viewportWidth, viewportHeight)) / 100;
  if (token.endsWith('vmax')) return (number * Math.max(viewportWidth, viewportHeight)) / 100;
  if (token.endsWith('vw')) return (number * viewportWidth) / 100;
  if (token.endsWith('vh')) return (number * viewportHeight) / 100;
  return number;
}

/** Angles: deg, grad, rad and turn, plus the bare number CSS reads as rad. */
export function transformAngle(value) {
  const token = String(value == null ? '' : value).trim();
  const number = parseFloat(token);
  if (!Number.isFinite(number)) return 0;
  if (token.endsWith('turn')) return number * Math.PI * 2;
  if (token.endsWith('grad')) return (number * Math.PI) / 200;
  if (token.endsWith('deg')) return (number * Math.PI) / 180;
  return number;
}

/**
 * The matrix of a transform declaration, or null when nothing applies.
 * Supported: translate / translateX / translateY, scale / scaleX / scaleY,
 * rotate, skew / skewX / skewY and matrix(). 3D and perspective are ignored.
 */
export function transformMatrix(style, width, height, context = {}) {
  const raw = style && style.transform;
  if (raw == null || raw === '' || raw === 'none') return null;
  const text = String(raw);
  if (text.startsWith('matrix(')) {
    const parts = text.slice(7, -1).split(',').map((part) => parseFloat(part));
    return parts.length >= 6 && parts.every((value) => Number.isFinite(value))
      ? { a: parts[0], b: parts[1], c: parts[2], d: parts[3], e: parts[4], f: parts[5] }
      : null;
  }
  let matrix = IDENTITY;
  let matched = false;
  const pattern = /(matrix3d|translate3d|translate|translateX|translateY|scale3d|scale|scaleX|scaleY|rotate|skew|skewX|skewY)\(([^)]*)\)/g;
  let match;
  while ((match = pattern.exec(text))) {
    const name = match[1];
    const args = match[2].split(',').map((part) => part.trim());
    let step = null;
    if (name === 'translate3d' || name === 'translate' || name === 'translateX' || name === 'translateY') {
      // translateY(v) takes a single argument: reading args[1] shifted nothing.
      const rawX = name === 'translateY' ? null : args[0];
      const rawY = name === 'translateX' ? null : (name === 'translateY' ? args[0] : args[1]);
      step = {
        a: 1,
        b: 0,
        c: 0,
        d: 1,
        e: rawX == null ? 0 : transformLength(rawX, width, context),
        f: rawY == null ? 0 : transformLength(rawY, height, context)
      };
    } else if (name === 'scale3d' || name === 'scale' || name === 'scaleX' || name === 'scaleY') {
      const sxValue = args[0] == null || args[0] === '' ? '1' : args[0];
      const syValue = args[1] == null || args[1] === '' ? sxValue : args[1];
      // 不能用 `parseFloat(...) || 1`：scaleX(0) 是合法的收起状态（圣水条充能格），
      // 0 是 falsy 会被兜成 1，整条进度永远画满。
      const parsedX = parseFloat(sxValue);
      const parsedY = parseFloat(syValue);
      const sx = name === 'scaleY' ? 1 : (Number.isFinite(parsedX) ? parsedX : 1);
      const sy = name === 'scaleX' ? 1 : (Number.isFinite(parsedY) ? parsedY : 1);
      step = { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
    } else if (name === 'rotate') {
      const radians = transformAngle(args[0]);
      step = {
        a: Math.cos(radians), b: Math.sin(radians),
        c: -Math.sin(radians), d: Math.cos(radians),
        e: 0, f: 0
      };
    } else {
      const tangent = Math.tan(transformAngle(args[0]));
      if (name === 'skewY') step = { a: 1, b: tangent, c: 0, d: 1, e: 0, f: 0 };
      else if (name === 'skew') {
        step = { a: 1, b: Math.tan(transformAngle(args[1])), c: tangent, d: 1, e: 0, f: 0 };
      } else {
        step = { a: 1, b: 0, c: tangent, d: 1, e: 0, f: 0 };
      }
    }
    matrix = multiply(matrix, step);
    matched = true;
  }
  return matched ? matrix : null;
}

/** The transform origin inside the border box; the default is the centre. */
export function transformOrigin(style, width, height) {
  const origin = style && style.transformOrigin;
  const x = width / 2;
  const y = height / 2;
  if (origin == null || origin === '') return { x, y };
  const tokens = String(origin).trim().split(/\s+/);
  const resolve = (token, reference, fallback) => {
    if (!token) return fallback;
    if (token === 'left' || token === 'top') return 0;
    if (token === 'right' || token === 'bottom') return reference;
    if (token === 'center') return reference / 2;
    const number = parseFloat(token);
    if (!Number.isFinite(number)) return fallback;
    return token.endsWith('%') ? (number * reference) / 100 : number;
  };
  return {
    x: resolve(tokens[0], width, x),
    y: resolve(tokens[1], height, y)
  };
}
