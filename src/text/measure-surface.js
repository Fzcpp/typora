/**
 * MeasureSurface（B18 Step2b L2b S3）。
 *
 * 模块级单一共享离屏 1x1 measure canvas/ctx：
 *  - 挂在 document.documentElement（与旧 createMeasureCanvas 同语义，避免 body 判定污染）；
 *  - applyFontSignature 缓存 lastFontSigId / lastVariantKey / lastLetterSpacing，只在变化时重设 ctx；
 *  - measureWidth/measureMetrics/measurePrefixWidths 只读原生 TextMetrics 的数值并立即丢弃，
 *    不在任何缓存/结果对象上保留 TextMetrics / DOMRect / Range / Canvas 引用；
 *  - 通过 profiler ctx.measureTextCalls/measureTextMs/fontSwitches 汇总；hit 路径不会调用这些方法。
 */

const DEFAULT_VARIANT = Object.freeze({ numeric: '', features: '', kerning: '', key: '' });

const nowMs = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
  ? performance.now()
  : Date.now());

function applyVariantToCanvasLocal(canvas, ctx, variant) {
  const v = variant || DEFAULT_VARIANT;
  if (canvas && canvas.style) {
    try {
      if ('fontVariantNumeric' in canvas.style) canvas.style.fontVariantNumeric = v.numeric;
      if ('fontFeatureSettings' in canvas.style) canvas.style.fontFeatureSettings = v.features;
    } catch { /* fake canvas style 可能是普通对象 */ }
  }
  if (ctx) {
    if ('fontKerning' in ctx) {
      try { ctx.fontKerning = v.kerning || 'auto'; } catch { /* 老引擎无该枚举值 */ }
    }
    if ('fontVariantNumeric' in ctx) {
      try { ctx.fontVariantNumeric = v.numeric || 'normal'; } catch { /* 同上 */ }
    }
  }
}

function createFallbackContext() {
  return {
    font: '', letterSpacing: '0px',
    measureText() {
      return {
        width: 0,
        fontBoundingBoxAscent: 0, fontBoundingBoxDescent: 0,
        actualBoundingBoxAscent: 0, actualBoundingBoxDescent: 0,
        actualBoundingBoxLeft: 0, actualBoundingBoxRight: 0,
      };
    },
  };
}

function createSurface() {
  let canvas = null;
  let ctx = null;
  const doc = typeof document !== 'undefined' ? document : null;
  if (doc && typeof doc.createElement === 'function') {
    canvas = doc.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    try {
      const anchor = doc.documentElement || doc.body || null;
      if (anchor && typeof anchor.appendChild === 'function') {
        canvas.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;visibility:hidden';
        anchor.appendChild(canvas);
      }
    } catch { /* 无 DOM 环境退回脱离画布 */ }
    ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  }
  if (!ctx) ctx = createFallbackContext();
  const rawMeasureText = ctx.measureText.bind(ctx);

  let lastFont = '';
  let lastVariantKey = null;
  let lastLetterSpacing = null;
  let lastFontSigId = null;
  const state = { font: '', variantKey: '', letterSpacing: '0px', fontSigId: null };

  const profilerOf = (explicit) => {
    if (explicit && typeof explicit.bump === 'function') return explicit;
    const globalProfiler = globalThis.__typoraMeasureProfiler;
    return globalProfiler && typeof globalProfiler.bump === 'function' ? globalProfiler : null;
  };

  const readMetrics = (text, profiler) => {
    const p = profilerOf(profiler);
    if (p) p.bump('ctx', 'measureTextCalls');
    let start = 0;
    if (p) start = nowMs();
    const metrics = rawMeasureText(text);
    if (p) p.bump('ctx', 'measureTextMs', nowMs() - start);
    const width = Number(metrics.width);
    const actualAscent = Number(metrics.actualBoundingBoxAscent) || 0;
    const actualDescent = Number(metrics.actualBoundingBoxDescent) || 0;
    const fontAscentRaw = metrics.fontBoundingBoxAscent;
    const fontDescentRaw = metrics.fontBoundingBoxDescent;
    const ascent = Number.isFinite(fontAscentRaw) ? fontAscentRaw : actualAscent;
    const descent = Number.isFinite(fontDescentRaw) ? fontDescentRaw : actualDescent;
    return {
      width: Number.isFinite(width) ? width : 0,
      ascent,
      descent,
      fontAscent: ascent,
      fontDescent: descent,
      xHeight: actualAscent,
      fontBoundingBoxAscent: ascent,
      fontBoundingBoxDescent: descent,
      actualBoundingBoxAscent: actualAscent,
      actualBoundingBoxDescent: actualDescent,
      actualBoundingBoxLeft: Number(metrics.actualBoundingBoxLeft) || 0,
      actualBoundingBoxRight: Number(metrics.actualBoundingBoxRight) || 0,
    };
  };

  const surface = {
    get canvas() { return canvas; },
    get ctx() { return ctx; },
    get documentRef() { return doc; },
    applyFontSignature(signature, profiler) {
      const source = signature && typeof signature === 'object' ? signature : {};
      const fontString = source.fontString != null ? String(source.fontString)
        : (source.font != null ? String(source.font) : String(source));
      const variant = source.variant || DEFAULT_VARIANT;
      const variantKey = variant.key || ((variant.numeric || '') + '\u0001' + (variant.features || '') + '\u0001' + (variant.kerning || ''));
      const rawSpacing = source.letterSpacingCss != null ? source.letterSpacingCss
        : (source.spacing != null ? source.spacing : (source.letterSpacing != null ? source.letterSpacing : '0px'));
      const letterSpacing = typeof rawSpacing === 'number' ? rawSpacing + 'px' : String(rawSpacing || '0px');
      const fontSigId = source.id != null ? source.id
        : (source.fontSigId != null ? source.fontSigId : (source.key != null ? source.key : null));
      let switched = false;
      if (ctx.font !== fontString || lastVariantKey !== variantKey) {
        applyVariantToCanvasLocal(canvas, ctx, variant);
        ctx.font = fontString;
        lastVariantKey = variantKey;
        lastFont = fontString;
        lastFontSigId = fontSigId;
        switched = true;
      } else {
        lastFont = fontString;
        lastFontSigId = fontSigId;
      }
      if ('letterSpacing' in ctx && lastLetterSpacing !== letterSpacing) {
        ctx.letterSpacing = letterSpacing;
        lastLetterSpacing = letterSpacing;
      }
      state.font = fontString;
      state.variantKey = variantKey;
      state.letterSpacing = letterSpacing;
      state.fontSigId = fontSigId;
      const p = profilerOf(profiler);
      if (switched && p) p.bump('ctx', 'fontSwitches');
      return { ...state };
    },
    measureWidth(text, profiler) {
      return readMetrics(text == null ? '' : String(text), profiler).width;
    },
    measureMetrics(text, profiler) {
      return readMetrics(text == null ? '' : String(text), profiler);
    },
    measurePrefixWidths(text, chars = null, profiler = null) {
      const value = text == null ? '' : String(text);
      const units = Array.isArray(chars) ? chars : Array.from(value);
      const widths = [0];
      let prefix = '';
      for (const unit of units) {
        prefix += typeof unit === 'string' ? unit : String(unit);
        widths.push(surface.measureWidth(prefix, profiler));
      }
      return widths;
    },
    currentState() {
      return { ...state };
    },
    reset() {
      try {
        if (canvas && typeof canvas.remove === 'function') canvas.remove();
      } catch { /* ignore */ }
      canvas = null;
      ctx = null;
      active = null;
      return null;
    },
  };
  return surface;
}

let active = null;

export function getMeasureSurface() {
  const doc = typeof document !== 'undefined' ? document : null;
  if (active) {
    if (active.documentRef !== doc) {
      active.reset();
      active = createSurface();
    }
    return active;
  }
  active = createSurface();
  return active;
}

export function resetMeasureSurface() {
  if (active) active.reset();
  active = null;
}

// 模块级命名快捷方式：与 getMeasureSurface() 方法等价，供 measure/glyphs 以外调用方直接使用。
export function applyFontSignature(signature, profiler) {
  return getMeasureSurface().applyFontSignature(signature, profiler);
}
export function measureWidth(text, profiler) {
  return getMeasureSurface().measureWidth(text, profiler);
}
export function measureMetrics(text, profiler) {
  return getMeasureSurface().measureMetrics(text, profiler);
}
export function measurePrefixWidths(text, chars = null, profiler = null) {
  return getMeasureSurface().measurePrefixWidths(text, chars, profiler);
}
export function currentState() {
  return getMeasureSurface().currentState();
}
export function reset() {
  return resetMeasureSurface();
}

export default getMeasureSurface;
