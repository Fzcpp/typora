/** Text helpers shared by the painter and by measurement code. */

/**
 * 未声明 font-family（继承 UA 默认）时，Chrome 的 getComputedStyle 会把默认族名序列化成
 * "Times New Roman"，但实际光栅字体随文档语言/平台解析：Chrome 159.0.8154.59（Windows 10，
 * <html lang="zh-CN">）实测平台字体为 Microsoft YaHei（CDP CSS.getPlatformFontsForNode
 * 返回 MicrosoftYaHei / MicrosoftYaHei-Bold，bold 由同一字族合成）。不能把所有平台都
 * 固定成某个字面量；这里按文档语言与宿主平台解析可用默认字族，未知平台保留跨平台协商栈。
 */
const DEFAULT_FONT_FALLBACK = '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", system-ui, sans-serif';
export function resolveDefaultFontFamily(env = globalThis) {
  if (env?.__typoraDisableUsedFontFamily === true) return DEFAULT_FONT_FALLBACK;
  const docLang = env?.document?.documentElement?.getAttribute?.('lang')
    || env?.document?.documentElement?.lang
    || '';
  const language = String(docLang || env?.navigator?.language || '').trim().toLowerCase();
  const platform = String(env?.navigator?.userAgentData?.platform || env?.navigator?.platform || '');
  if (/^zh(?:$|[-_])/.test(language)) {
    if (/mac|iphone|ipad|ipod/i.test(platform)) return '"PingFang SC"';
    if (/win/i.test(platform)) return '"Microsoft YaHei"';
    if (/linux|android/i.test(platform)) return '"Noto Sans CJK SC"';
  }
  return DEFAULT_FONT_FALLBACK;
}
export const DEFAULT_FONT_FAMILY = resolveDefaultFontFamily();

const FONT_KEYWORDS = /^(inherit|initial|unset|revert|revert-layer)$/i;
const SYSTEM_FONTS = /^(caption|icon|menu|message-box|small-caption|status-bar)$/i;
const WEIGHT_KEYWORDS = { normal: 400, bold: 700, bolder: 700, lighter: 300 };

/**
 * Parse a CSS `font` shorthand. Canvas font syntax rejects the `/line-height`
 * part, so the shorthand is split into components instead of being passed on.
 * @returns {{fontStyle:string, fontWeight:number, fontSize:number, lineHeight:string|null, fontFamily:string}|null}
 */
export function parseFontShorthand(value, context = {}) {
  const source = String(value ?? '').trim();
  if (!source || FONT_KEYWORDS.test(source) || SYSTEM_FONTS.test(source)) return null;
  const match = /^(?:(normal|italic|oblique)\s+)?(?:(normal|bold|bolder|lighter|[1-9]00)\s+)?((?:\d*\.?\d+)(?:px|em|rem|%|pt|vw|vh)?)(?:\s*\/\s*((?:\d*\.?\d+)(?:px|em|rem|%)?))?\s+(.+)$/i.exec(source);
  if (!match) return null;
  const [, rawStyle, rawWeight, rawSize, rawLineHeight, rawFamily] = match;
  const family = rawFamily.trim();
  const fontSize = convertFontSize(rawSize, context);
  if (!family || fontSize == null) return null;
  let fontWeight = WEIGHT_KEYWORDS[(rawWeight || 'normal').toLowerCase()] ?? Number(rawWeight);
  if (!Number.isFinite(fontWeight)) fontWeight = 400;
  return {
    fontStyle: (rawStyle || 'normal').toLowerCase(),
    fontWeight,
    fontSize,
    lineHeight: rawLineHeight ? rawLineHeight.trim() : null,
    fontFamily: family
  };
}

function convertFontSize(token, context = {}) {
  const text = String(token ?? '').trim();
  if (!text) return null;
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return null;
  const parentSize = Number(context.fontSize);
  const parentFont = Number.isFinite(parentSize) && parentSize > 0 ? parentSize : 16;
  const rootSize = Number(context.rootFontSize);
  const rootFont = Number.isFinite(rootSize) && rootSize > 0 ? rootSize : 16;
  const keepRelative = context.keepRelative === true;
  if (text.endsWith('%')) {
    if (keepRelative && !(parentSize > 0)) return text;
    return (parentFont * number) / 100;
  }
  if (text.endsWith('rem')) {
    if (keepRelative && !(rootSize > 0)) return text;
    return rootFont * number;
  }
  if (text.endsWith('em')) {
    if (keepRelative && !(parentSize > 0)) return text;
    return parentFont * number;
  }
  if (text.endsWith('pt')) return (number * 4) / 3;
  return number;
}

function fontSizeText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value + 'px';
  const text = String(value ?? '').trim();
  if (!text) return '16px';
  if (/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(text)) return text + 'px';
  return text;
}

export function fontString(style = {}) {
  const fontStyle = style.fontStyle && style.fontStyle !== 'normal' ? style.fontStyle + ' ' : '';
  const hasComponents = style.fontSize != null || style.fontFamily != null || style.fontWeight != null;
  if (!hasComponents && typeof style.font === 'string' && style.font.trim() && !FONT_KEYWORDS.test(style.font.trim())) {
    const parsed = parseFontShorthand(style.font);
    if (parsed) {
      const prefix = parsed.fontStyle && parsed.fontStyle !== 'normal' ? parsed.fontStyle + ' ' : '';
      return prefix + parsed.fontWeight + ' ' + fontSizeText(parsed.fontSize) + ' ' + parsed.fontFamily;
    }
    return style.font;
  }
  const weight = style.fontWeight || 400;
  const size = style.fontSize || 16;
  const used = globalThis.__typoraDisableUsedFontFamily !== true && typeof style.usedFontFamily === 'string' && style.usedFontFamily.trim() ? style.usedFontFamily : '';
  const family = used || style.fontFamily || DEFAULT_FONT_FAMILY;
  return fontStyle + weight + ' ' + fontSizeText(size) + ' ' + family;
}

/** Resolve CSS line-height to px for a resolved font size. */
export function lineHeightOf(style = {}) {
  const rawFontSize = style.fontSize;
  const fontSize = (() => {
    if (typeof rawFontSize === 'number') return Number.isFinite(rawFontSize) && rawFontSize > 0 ? rawFontSize : 16;
    const text = String(rawFontSize ?? '').trim();
    const match = /^(-?(?:\d+\.?\d*|\.\d+))(?:px)?$/i.exec(text);
    if (!match) return 16;
    const number = Number(match[1]);
    return Number.isFinite(number) && number > 0 ? number : 16;
  })();
  const raw = style.lineHeight;
  if (raw == null || raw === '' || raw === 'normal') return fontSize * 1.2;
  if (typeof raw === 'number') return raw;
  const text = String(raw).trim();
  const number = parseFloat(text);
  if (!Number.isFinite(number)) return fontSize * 1.2;
  if (text.endsWith('%')) return (fontSize * number) / 100;
  if (text.endsWith('em')) return fontSize * number;
  if (/^[-\d.]+$/.test(text)) return fontSize * number; // unitless multiplier
  return number;
}

export function resolveColor(value, fallback = '#000') {
  if (value == null) return fallback;
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value.color) return value.color;
  return fallback;
}

/** Measure a line of text using a 1x1 scratch canvas context. */
export function measureText(text, style = {}, context = null) {
  const ctx = context || globalThis.document?.createElement?.('canvas')?.getContext?.('2d');
  if (!ctx) return { width: String(text).length * (style.fontSize || 16) * 0.6, height: style.fontSize || 16 };
  ctx.font = fontString(style);
  const metrics = ctx.measureText(String(text));
  return {
    width: metrics.width,
    height: metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent || style.fontSize || 16
  };
}

const measureCache = new Map();
const MEASURE_CACHE_LIMIT = 4000;
// P0④：compat 旧度量/换行缓存版本化。字体字符串在 Web Font ready 前后不变，
// 只凭 font 串做键会在字体切换后命中旧字宽/旧换行。键纳入本地代次 measureGeneration
// 与 metricsRev（__typoraV2MetricsRevision.metricsRev 或 __typoraMetricsRev）；
// clearMeasureCache 同时递增代次并清表（双保险防旧键残留）。
// 回退开关 __typoraDisableTextMeasureCacheRev=true：键退回基线格式（逐字节回基线）。
let measureGeneration = 0;

function currentMetricsRev() {
  try {
    const controller = globalThis.__typoraV2MetricsRevision;
    if (controller && typeof controller === "object" && controller.metricsRev != null) {
      const rev = Number(controller.metricsRev);
      if (Number.isFinite(rev) && rev >= 0) return Math.trunc(rev);
    }
  } catch { /* ignore */ }
  const direct = Number(globalThis.__typoraMetricsRev);
  return Number.isFinite(direct) && direct >= 0 ? Math.trunc(direct) : 0;
}

function measureKey(text, font, letterSpacing, maxWidth) {
  const base = font + '|' + letterSpacing + '|' + maxWidth + '|' + text;
  if (globalThis.__typoraDisableTextMeasureCacheRev === true) return base;
  return measureGeneration + ':' + currentMetricsRev() + '|' + base;
}

/** Cached single-line width: font + content + constraint form the key. */
export function measureTextCached(ctx, text, style = {}, maxWidth = 0) {
  const content = String(text ?? '');
  const font = fontString(style);
  const letterSpacing = style.letterSpacing == null ? '' : String(style.letterSpacing);
  const key = measureKey(content, font, letterSpacing, maxWidth);
  const cached = measureCache.get(key);
  if (cached != null) return cached;
  if (ctx.font !== font) ctx.font = font;
  // Canvas measures letter-spacing only when the context carries it; without
  // this every tracked run is under-measured and neighbouring items overlap.
  if ('letterSpacing' in ctx) ctx.letterSpacing = letterSpacing || '0px';
  const width = ctx.measureText(content).width;
  if (measureCache.size > MEASURE_CACHE_LIMIT) measureCache.clear();
  measureCache.set(key, width);
  return width;
}

function tokenizeText(text) {
  return String(text).match(/[A-Za-z0-9]+(?:['_-][A-Za-z0-9]+)*|\s+|./gu) || [];
}

function wrap(text, style, font, letterSpacing, width, measure) {
  const paragraphs = String(text).split('\n');
  if (style.whiteSpace === 'nowrap' || width <= 0) return paragraphs;
  const lines = [];
  for (const paragraph of paragraphs) {
    let line = '';
    for (const token of tokenizeText(paragraph)) {
      const candidate = line + token;
      if (line && measure(candidate, font, letterSpacing) > width) {
        lines.push(line.trimEnd());
        line = token.trimStart();
      } else {
        line = candidate;
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}

/**
 * Wrap text for a constraint width, cached by font + content + width.
 * @param {CanvasRenderingContext2D} ctx
 */
export function wrapLines(ctx, text, style = {}, maxWidth = 0) {
  const font = fontString(style);
  const letterSpacing = style.letterSpacing == null ? '' : String(style.letterSpacing);
  const key = 'lines|' + measureKey(String(text ?? ''), font, letterSpacing, maxWidth) + '|' + (style.whiteSpace || '');
  const cached = measureCache.get(key);
  if (cached) return cached;
  if (ctx.font !== font) ctx.font = font;
  if ('letterSpacing' in ctx) ctx.letterSpacing = letterSpacing || '0px';
  const lines = wrap(text, style, font, letterSpacing, maxWidth, (candidate) => {
    const candidateKey = measureKey(candidate, font, letterSpacing, 0);
    let width = measureCache.get(candidateKey);
    if (width == null) {
      width = ctx.measureText(candidate).width;
      if (measureCache.size > MEASURE_CACHE_LIMIT) measureCache.clear();
      measureCache.set(candidateKey, width);
    }
    return width;
  });
  if (measureCache.size > MEASURE_CACHE_LIMIT) measureCache.clear();
  measureCache.set(key, lines);
  return lines;
}

export function clearMeasureCache() {
  measureGeneration += 1;
  measureCache.clear();
}
export function invalidateMeasureCache() { clearMeasureCache(); }
export function measureCacheSize() { return measureCache.size; }
export function measureCacheGeneration() { return measureGeneration; }

export default {
  fontString, lineHeightOf, resolveColor, measureText, measureTextCached, wrapLines,
  parseFontShorthand, clearMeasureCache, invalidateMeasureCache, measureCacheSize, measureCacheGeneration, DEFAULT_FONT_FAMILY
};
