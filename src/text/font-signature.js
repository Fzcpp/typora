/**
 * 字体签名规范化（B18 Step2b L2b）。
 *
 * 这是 shaping 缓存的唯一字体键来源：按固定字段顺序生成规范元组（JSON array，无 "|" 拼接），
 * 与 Rust layout-kernel/src/layout/compiled_style.rs 的 CompiledStyle::font_signature_key()
 * 共用同一字段表与字节规范。px 先解析为数值再按 f32 bits 规范化，消除
 * 11.545599999999999px / 0.6911999999999999px 之类的浮点字符串噪声。
 *
 * 本模块只产出确定性纯数据；缓存、registry id 与 metricsRev 由 measure.js 持有。
 */

export const FONT_SIGNATURE_SCHEMA_REV = 1;
export const MEASURE_SCHEMA_REV = 2;

/** 确定性 32 位 FNV-1a：供 font_metrics_id / typed CompiledStyle 跨语言校验（空字节返回 0 保留给缺省）。 */
export function fnv1a32Bytes(bytes) {
  if (!bytes || bytes.length === 0) return 0;
  let hash = 0x811c9dc5;
  for (let index = 0; index < bytes.length; index += 1) {
    hash ^= bytes[index] & 0xff;
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);

export function f32BitsOf(value) {
  F32[0] = Number(value);
  const bits = U32[0] >>> 0;
  return bits === 0x80000000 ? 0 : bits;
}

const normalizeWhitespace = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();

const CSS_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i;

export function isCssNumber(value) {
  return typeof value === 'string' && CSS_NUMBER_RE.test(value.trim());
}

function plainNumberText(number) {
  if (Object.is(number, -0) || number === 0) return '0';
  const text = String(number);
  if (!/e/i.test(text)) return text;
  const lower = text.toLowerCase();
  const match = /^([+-]?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/.exec(lower);
  if (!match) return text;
  const sign = match[1];
  const intPart = match[2];
  const fracPart = match[3] || '';
  const exp = Number(match[4]);
  const digits = intPart + fracPart;
  const pointPos = intPart.length + exp;
  if (pointPos <= 0) return sign + '0.' + '0'.repeat(-pointPos) + digits;
  if (pointPos >= digits.length) return sign + digits + '0'.repeat(pointPos - digits.length);
  return sign + digits.slice(0, pointPos) + '.' + digits.slice(pointPos);
}

/** f32 值 → 能回写到同一 f32 bits 的最短十进制串。 */
export function shortestF32Text(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return String(number);
  if (number === 0) return '0';
  const targetBits = f32BitsOf(number);
  for (let precision = 1; precision <= 9; precision += 1) {
    const candidate = Number(number.toPrecision(precision));
    if (Number.isFinite(candidate) && f32BitsOf(candidate) === targetBits) {
      return plainNumberText(candidate);
    }
  }
  return plainNumberText(number);
}

function resolvedPxResult(number) {
  const f32 = Math.fround(number);
  const bits = f32BitsOf(f32);
  return { resolved: true, bits, value: f32, text: shortestF32Text(f32), raw: '' };
}

/**
 * CSS px 规范化：数值或 px/无单位数值 → f32 bits + 最短十进制回写；
 * 含 em/rem/%/calc/clamp/var 等未解析表达式 → 保留 raw 并标记 unresolved。
 */
export function canonicalPx(value) {
  if (value == null) return { resolved: false, bits: null, value: null, text: '', raw: '' };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { resolved: false, bits: null, value: null, text: String(value), raw: String(value) };
    return resolvedPxResult(value);
  }
  const raw = normalizeWhitespace(value);
  if (!raw) return { resolved: false, bits: null, value: null, text: '', raw: '' };
  const lower = raw.toLowerCase();
  let numberPart = null;
  if (lower.endsWith('px')) {
    const prefix = raw.slice(0, -2).trim();
    if (isCssNumber(prefix)) numberPart = prefix;
  } else if (isCssNumber(raw)) {
    numberPart = raw;
  }
  if (numberPart != null) {
    const number = Number(numberPart);
    if (Number.isFinite(number)) return resolvedPxResult(number);
  }
  return { resolved: false, bits: null, value: null, text: raw, raw };
}

const GENERIC_FAMILIES = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui',
  'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong',
]);
const CSS_WIDE_KEYWORDS = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer', 'default']);

function splitFamilyTokens(text) {
  const source = String(text == null ? '' : text);
  const parts = [];
  let buffer = '';
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        buffer += source[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      buffer += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ',') {
      parts.push(buffer);
      buffer = '';
      continue;
    }
    buffer += ch;
  }
  parts.push(buffer);
  return parts;
}

/** fontFamily → 去引号、trim、内部空白折叠、通用族小写的字体名数组。 */
export function normalizeFamilyList(value) {
  const source = value == null ? '' : String(value);
  const tokens = [];
  for (const part of splitFamilyTokens(source)) {
    const token = normalizeWhitespace(part);
    if (!token) continue;
    const lower = token.toLowerCase();
    tokens.push(GENERIC_FAMILIES.has(lower) ? lower : token);
  }
  if (!tokens.length) tokens.push('sans-serif');
  return tokens;
}

function quoteCssFamily(token) {
  const escaped = token.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return '"' + escaped + '"';
}

function familyCssOf(tokens) {
  return tokens.map((token) => {
    const lower = token.toLowerCase();
    if (GENERIC_FAMILIES.has(lower)) return lower;
    if (CSS_WIDE_KEYWORDS.has(lower)) return quoteCssFamily(token);
    if (/^-?[A-Za-z_][A-Za-z0-9_-]*$/.test(token)) return token;
    return quoteCssFamily(token);
  }).join(', ');
}

/** fontWeight：normal→400、bold→700，数值限制 1..1000 取整，其余 raw unresolved。 */
export function normalizeWeight(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { resolved: true, value: 400, text: '400', raw: '' };
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      const clamped = Math.min(1000, Math.max(1, Math.round(value)));
      return { resolved: true, value: clamped, text: String(clamped), raw: '' };
    }
    const raw = String(value);
    return { resolved: false, value: null, text: raw, raw };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (lower === 'normal') return { resolved: true, value: 400, text: '400', raw: '' };
  if (lower === 'bold') return { resolved: true, value: 700, text: '700', raw: '' };
  if (isCssNumber(raw)) {
    const number = Number(raw);
    if (Number.isFinite(number)) {
      const clamped = Math.min(1000, Math.max(1, Math.round(number)));
      return { resolved: true, value: clamped, text: String(clamped), raw: '' };
    }
  }
  return { resolved: false, value: null, text: raw, raw };
}

function parseAngleDegrees(text) {
  const raw = String(text == null ? '' : text).trim();
  const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|grad|rad|turn)$/i.exec(raw);
  if (!match) return null;
  let number = Number(match[1]);
  if (!Number.isFinite(number)) return null;
  const unit = match[2].toLowerCase();
  if (unit === 'grad') number *= 0.9;
  else if (unit === 'rad') number = (number * 180) / Math.PI;
  else if (unit === 'turn') number *= 360;
  const f32 = Math.fround(number);
  const bits = f32BitsOf(f32);
  return { bits, value: f32, text: shortestF32Text(f32) };
}

/** fontStyle：normal/italic/oblique [angle]；角度按 f32 规范化。 */
export function normalizeFontStyle(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { kind: 'normal', resolved: true, value: 'normal', angleBits: null, angleText: '', raw: '' };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (lower === 'normal') return { kind: 'normal', resolved: true, value: 'normal', angleBits: null, angleText: '', raw: '' };
  if (lower === 'italic') return { kind: 'italic', resolved: true, value: 'italic', angleBits: null, angleText: '', raw: '' };
  if (lower === 'oblique') return { kind: 'oblique', resolved: true, value: 'oblique', angleBits: null, angleText: '', raw: '' };
  if (lower.startsWith('oblique')) {
    const rest = raw.slice(7).trim();
    if (rest) {
      const angle = parseAngleDegrees(rest);
      if (angle) {
        return {
          kind: 'oblique', resolved: true, value: 'oblique ' + angle.text + 'deg',
          angleBits: angle.bits, angleText: angle.text, raw: '',
        };
      }
    }
  }
  return { kind: 'raw', resolved: false, value: raw, angleBits: null, angleText: '', raw };
}

const STRETCH_KEYWORDS = {
  'ultra-condensed': 50,
  'extra-condensed': 62.5,
  condensed: 75,
  'semi-condensed': 87.5,
  normal: 100,
  'semi-expanded': 112.5,
  expanded: 125,
  'extra-expanded': 150,
  'ultra-expanded': 200,
};

/** fontStretch：关键词 ↔ 百分比统一为 f32 百分比。 */
export function normalizeStretch(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { resolved: true, bits: f32BitsOf(100), value: 100, text: '100', raw: '' };
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value)) {
      const f32 = Math.fround(value);
      return { resolved: true, bits: f32BitsOf(f32), value: f32, text: shortestF32Text(f32), raw: '' };
    }
    const raw = String(value);
    return { resolved: false, bits: null, value: null, text: raw, raw };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(STRETCH_KEYWORDS, lower)) {
    const f32 = Math.fround(STRETCH_KEYWORDS[lower]);
    return { resolved: true, bits: f32BitsOf(f32), value: f32, text: shortestF32Text(f32), raw: '' };
  }
  if (lower.endsWith('%')) {
    const prefix = raw.slice(0, -1).trim();
    if (isCssNumber(prefix)) {
      const number = Number(prefix);
      if (Number.isFinite(number)) {
        const f32 = Math.fround(number);
        return { resolved: true, bits: f32BitsOf(f32), value: f32, text: shortestF32Text(f32), raw: '' };
      }
    }
  }
  return { resolved: false, bits: null, value: null, text: raw, raw };
}

/** letterSpacing / wordSpacing：normal→0，px 规范为 f32 bits。 */
export function normalizeSpacing(value) {
  if (value == null) return { resolved: true, bits: 0, value: 0, text: '0', css: '0px', raw: '' };
  if (typeof value === 'string' && value.trim().toLowerCase() === 'normal') {
    return { resolved: true, bits: 0, value: 0, text: '0', css: '0px', raw: '' };
  }
  if (typeof value === 'string' && !value.trim()) {
    return { resolved: true, bits: 0, value: 0, text: '0', css: '0px', raw: '' };
  }
  const px = canonicalPx(value);
  if (px.resolved) {
    return {
      resolved: true, bits: px.bits, value: px.value, text: px.text,
      css: px.bits === 0 ? '0px' : px.text + 'px', raw: '',
    };
  }
  return { resolved: false, bits: null, value: null, text: px.raw, css: px.raw, raw: px.raw };
}

export function normalizeTextTransform(value) {
  if (value == null || (typeof value === 'string' && !value.trim())) {
    return { resolved: true, value: 'none', text: 'none', raw: '' };
  }
  const raw = normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (lower === 'none' || lower === 'uppercase' || lower === 'lowercase' || lower === 'capitalize') {
    return { resolved: true, value: lower, text: lower, raw: '' };
  }
  return { resolved: false, value: raw, text: raw, raw };
}

const NUMERIC_ALIASES = {
  tnum: 'tabular-nums',
  lnum: 'lining-nums',
  onum: 'oldstyle-nums',
  pnum: 'proportional-nums',
  zero: 'slashed-zero',
  ordn: 'ordinal',
  frac: 'diagonal-fractions',
  afrc: 'stacked-fractions',
};
const NUMERIC_KNOWN = new Set([
  'ordinal', 'slashed-zero', 'lining-nums', 'oldstyle-nums', 'proportional-nums',
  'tabular-nums', 'diagonal-fractions', 'stacked-fractions', 'small-caps',
]);

export function normalizeVariantNumeric(value) {
  if (value == null) return { tokens: [], unresolved: false, raw: '' };
  const raw = normalizeWhitespace(value);
  if (!raw) return { tokens: [], unresolved: false, raw: '' };
  const lower = raw.toLowerCase();
  if (lower === 'normal') return { tokens: [], unresolved: false, raw: '' };
  const tokens = [];
  let unresolved = false;
  for (const token of lower.split(/\s+/)) {
    if (!token) continue;
    if (token === 'normal') { unresolved = true; continue; }
    const mapped = Object.prototype.hasOwnProperty.call(NUMERIC_ALIASES, token) ? NUMERIC_ALIASES[token] : token;
    if (!NUMERIC_KNOWN.has(mapped)) unresolved = true;
    tokens.push(mapped);
  }
  const sorted = Array.from(new Set(tokens)).sort();
  return { tokens: sorted, unresolved, raw: unresolved ? raw : '' };
}

function normalizeFeatureEntryValue(value) {
  const lower = String(value == null ? '' : value).trim().toLowerCase();
  if (!lower) return '1';
  if (lower === 'on' || lower === '1') return '1';
  if (lower === 'off' || lower === '0') return '0';
  if (/^[+-]?\d+$/.test(lower)) return String(parseInt(lower, 10));
  return null;
}

export function normalizeFeatures(value) {
  return parseFeatureSettings(value);
}

function parseFeatureSettings(value) {
  if (value == null) return { entries: [], unresolved: false, raw: '', css: '' };
  const raw = normalizeWhitespace(value);
  if (!raw) return { entries: [], unresolved: false, raw: '', css: '' };
  if (raw.toLowerCase() === 'normal') return { entries: [], unresolved: false, raw: '', css: '' };
  const map = new Map();
  let unresolved = false;
  for (const part of raw.split(',')) {
    const piece = part.trim();
    if (!piece) continue;
    let tag = '';
    let rest = '';
    const first = piece[0];
    if (first === '"' || first === "'") {
      const close = piece.indexOf(first, 1);
      if (close < 0) { unresolved = true; break; }
      tag = piece.slice(1, close);
      rest = piece.slice(close + 1).trim();
    } else {
      const match = /^(\S+)(?:\s+(.*))?$/.exec(piece);
      if (!match) { unresolved = true; break; }
      tag = match[1];
      rest = (match[2] || '').trim();
    }
    if (!tag || /\s/.test(tag) || /["']/.test(tag)) { unresolved = true; break; }
    const normalizedValue = rest ? normalizeFeatureEntryValue(rest) : '1';
    if (normalizedValue == null) { unresolved = true; break; }
    map.set(tag, normalizedValue);
  }
  if (unresolved) return { entries: [], unresolved: true, raw, css: raw };
  const entries = Array.from(map.entries()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const css = entries.map(([tag, val]) => '"' + tag.replace(/"/g, '\\"') + '" ' + val).join(', ');
  return { entries, unresolved: false, raw: '', css };
}

/** 合并 fontVariantNumeric / fontFeatureSettings / fontKerning 的规范值。 */
export function normalizeVariant(style = {}) {
  const source = typeof style === 'string' ? { fontVariantNumeric: style } : (style || {});
  const numericField = normalizeVariantNumeric(source.fontVariantNumeric);
  const featureField = parseFeatureSettings(source.fontFeatureSettings);
  const kerningRaw = source.fontKerning == null ? '' : normalizeWhitespace(source.fontKerning);
  const kerningLower = kerningRaw.toLowerCase();
  let kerning;
  if (!kerningLower || kerningLower === 'auto') kerning = { resolved: true, value: 'auto', raw: '' };
  else if (kerningLower === 'normal' || kerningLower === 'none') kerning = { resolved: true, value: kerningLower, raw: '' };
  else kerning = { resolved: false, value: kerningRaw, raw: kerningRaw };
  const numericCss = numericField.unresolved && numericField.tokens.length === 0
    ? numericField.raw : numericField.tokens.join(' ');
  const key = JSON.stringify([
    numericField.tokens,
    featureField.unresolved ? ['raw', featureField.raw] : ['entries', featureField.entries.map(([tag, val]) => tag + ' ' + val)],
    kerning.value,
  ]);
  return {
    numeric: numericCss,
    features: featureField.css,
    kerning: kerning.value,
    key,
    numericTokens: numericField.tokens,
    numericUnresolved: numericField.unresolved,
    numericRaw: numericField.raw,
    featureEntries: featureField.entries,
    featuresUnresolved: featureField.unresolved,
    featuresRaw: featureField.raw,
    kerningField: kerning,
  };
}

/** 兼容旧 variantOf 的语义（measure.js 的旧缓存/探针路径继续依赖它）。 */
export function variantOf(style = {}) {
  const source = style || {};
  const numericRaw = source.fontVariantNumeric;
  const featuresRaw = source.fontFeatureSettings;
  const kerningRaw = source.fontKerning;
  const numeric = numericRaw && numericRaw !== 'normal' ? String(numericRaw) : '';
  const features = featuresRaw && featuresRaw !== 'normal' ? String(featuresRaw) : '';
  const kerning = kerningRaw && kerningRaw !== 'auto' ? String(kerningRaw) : '';
  if (!numeric && !features && !kerning) return NORMAL_VARIANT;
  return { numeric, features, kerning, key: [numeric, features, kerning].filter(Boolean).join('|') };
}

export const NORMAL_VARIANT = Object.freeze({ numeric: '', features: '', kerning: '', key: '' });
export const variantKeyOf = (style = {}) => variantOf(style).key;

export function normalizeKerning(value) {
  const raw = value == null ? '' : normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (!lower || lower === 'auto') return { resolved: true, value: 'auto', raw: '' };
  if (lower === 'normal' || lower === 'none') return { resolved: true, value: lower, raw: '' };
  return { resolved: false, value: raw, raw };
}

export function normalizeDirection(value) {
  const raw = value == null ? '' : normalizeWhitespace(value);
  const lower = raw.toLowerCase();
  if (!lower || lower === 'ltr') return { resolved: true, value: 'ltr', raw: '' };
  if (lower === 'rtl') return { resolved: true, value: 'rtl', raw: '' };
  return { resolved: false, value: raw, raw };
}

function normalizeOptionalFields(style) {
  const extra = [];
  const optional = [];
  const unsupported = [];
  const source = style || {};
  const writingMode = source.writingMode == null ? '' : normalizeWhitespace(source.writingMode).toLowerCase();
  if (writingMode && writingMode !== 'horizontal-tb') extra.push('writingMode=' + writingMode);
  const textOrientation = source.textOrientation == null ? '' : normalizeWhitespace(source.textOrientation).toLowerCase();
  if (textOrientation && textOrientation !== 'mixed') extra.push('textOrientation=' + textOrientation);
  const unicodeBidi = source.unicodeBidi == null ? '' : normalizeWhitespace(source.unicodeBidi).toLowerCase();
  if (unicodeBidi && unicodeBidi !== 'normal') extra.push('unicodeBidi=' + unicodeBidi);
  extra.sort();

  if (source.lang != null && normalizeWhitespace(source.lang)) {
    optional.push('lang=' + normalizeWhitespace(source.lang).toLowerCase());
    unsupported.push('lang');
  }
  if (source.opticalSizing != null && normalizeWhitespace(source.opticalSizing)) {
    const value = normalizeWhitespace(source.opticalSizing).toLowerCase();
    if (value !== 'auto') {
      optional.push('opticalSizing=' + value);
      unsupported.push('opticalSizing');
    }
  }
  if (source.variationSettings != null && normalizeWhitespace(source.variationSettings)) {
    optional.push('variationSettings=' + normalizeWhitespace(source.variationSettings).toLowerCase());
    unsupported.push('variationSettings');
  }
  if (source.synthesis != null && normalizeWhitespace(source.synthesis)) {
    const value = normalizeWhitespace(source.synthesis).toLowerCase();
    if (value !== 'weight style') {
      optional.push('synthesis=' + value);
      unsupported.push('synthesis');
    }
  }
  optional.sort();
  unsupported.sort();
  return { extra, optional, unsupported };
}

function jsonQuoteAscii(value) {
  const text = String(value == null ? '' : value);
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x22) out += '\\"';
    else if (code === 0x5c) out += '\\\\';
    else if (code < 0x20 || code >= 0x7f) out += '\\u' + code.toString(16).padStart(4, '0');
    else out += text[i];
  }
  return out + '"';
}

function canonicalJsonValue(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJsonValue).join(',') + ']';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'null';
  return jsonQuoteAscii(value);
}

function utf8BytesOfAscii(text) {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0x7f;
  return bytes;
}

function styleTextOf(style) {
  const source = style && typeof style === 'object' ? style : {};
  return source;
}

/** 未声明 font-family 的继承默认节点由采集端记录平台实际 usedFontFamily；优先使用它，回退开关恢复 computed 族名。 */
function effectiveFontFamilyOf(style) {
  const source = style && typeof style === 'object' ? style : {};
  if (globalThis.__typoraDisableUsedFontFamily !== true
    && typeof source.usedFontFamily === 'string' && source.usedFontFamily.trim()) {
    return source.usedFontFamily;
  }
  return source.fontFamily;
}

/**
 * 规范化样式 → FontSignature。
 * @returns {{
 *   schemaRev:number, key:string, keyBytes:Uint8Array, keyTuple:any[],
 *   fontString:string, variant:object, direction:string, fields:object,
 *   tags:{unresolved:string[], unsupported:string[]}
 * }}
 */
function computeFontSignatureOf(style = {}) {
  const source = styleTextOf(style);
  const family = normalizeFamilyList(effectiveFontFamilyOf(source));
  const sizeField = canonicalPx(source.fontSize);
  const sizeResolved = sizeField.resolved ? sizeField : (sizeField.raw ? sizeField : resolvedPxResult(16));

  const weightField = normalizeWeight(source.fontWeight);
  const styleField = normalizeFontStyle(source.fontStyle);
  const stretchField = normalizeStretch(source.fontStretch);
  const letterSpacingField = normalizeSpacing(source.letterSpacing);
  const wordSpacingField = normalizeSpacing(source.wordSpacing);
  const textTransformField = normalizeTextTransform(source.textTransform);
  const variant = normalizeVariant(source);
  const kerningField = normalizeKerning(source.fontKerning);
  const directionField = normalizeDirection(source.direction);
  const optionalFields = normalizeOptionalFields(source);

  const unresolved = [];
  if (!sizeResolved.resolved) unresolved.push('size');
  if (!weightField.resolved) unresolved.push('weight');
  if (!styleField.resolved) unresolved.push('style');
  if (!stretchField.resolved) unresolved.push('stretch');
  if (!letterSpacingField.resolved) unresolved.push('letterSpacing');
  if (!wordSpacingField.resolved) unresolved.push('wordSpacing');
  if (!textTransformField.resolved) unresolved.push('textTransform');
  if (variant.numericUnresolved) unresolved.push('variantNumeric');
  if (variant.featuresUnresolved) unresolved.push('featureSettings');
  if (!kerningField.resolved) unresolved.push('kerning');
  if (!directionField.resolved) unresolved.push('direction');
  unresolved.sort();
  const unsupported = optionalFields.unsupported.slice();

  const resolvedSize = sizeResolved;
  const resolvedWeight = weightField;
  const resolvedStyle = styleField;
  const resolvedStretch = stretchField;
  const resolvedLetterSpacing = letterSpacingField;
  const resolvedWordSpacing = wordSpacingField;
  const resolvedTextTransform = textTransformField;
  const resolvedKerning = kerningField;
  const resolvedDirection = directionField;

  const sizeRep = resolvedSize.resolved ? ['px', resolvedSize.bits] : ['raw', resolvedSize.raw || resolvedSize.text];
  const weightRep = resolvedWeight.resolved ? ['w', resolvedWeight.value] : ['raw', resolvedWeight.raw || resolvedWeight.text];
  let styleRep;
  if (!resolvedStyle.resolved) styleRep = ['raw', resolvedStyle.raw || resolvedStyle.value];
  else if (resolvedStyle.kind === 'normal') styleRep = ['n'];
  else if (resolvedStyle.kind === 'italic') styleRep = ['i'];
  else if (resolvedStyle.angleBits != null) styleRep = ['o', resolvedStyle.angleBits];
  else styleRep = ['o'];
  const stretchRep = resolvedStretch.resolved ? ['pct', resolvedStretch.bits] : ['raw', resolvedStretch.raw || resolvedStretch.text];
  const letterSpacingRep = resolvedLetterSpacing.resolved ? ['px', resolvedLetterSpacing.bits] : ['raw', resolvedLetterSpacing.raw || resolvedLetterSpacing.text];
  const wordSpacingRep = resolvedWordSpacing.resolved ? ['px', resolvedWordSpacing.bits] : ['raw', resolvedWordSpacing.raw || resolvedWordSpacing.text];
  const textTransformRep = resolvedTextTransform.resolved ? resolvedTextTransform.value : ['raw', resolvedTextTransform.raw || resolvedTextTransform.text];
  const variantRep = variant.numericTokens.slice();
  const featureRep = variant.featuresUnresolved
    ? ['raw', variant.featuresRaw]
    : ['entries', ...variant.featureEntries.map(([tag, value]) => tag + ' ' + value)];
  const kerningRep = resolvedKerning.resolved ? resolvedKerning.value : ['raw', resolvedKerning.raw || resolvedKerning.value];
  const directionRep = resolvedDirection.resolved ? resolvedDirection.value : ['raw', resolvedDirection.raw || resolvedDirection.value];

  const keyTuple = [
    'L2FS1',
    family,
    sizeRep,
    weightRep,
    styleRep,
    stretchRep,
    letterSpacingRep,
    wordSpacingRep,
    textTransformRep,
    variantRep,
    featureRep,
    kerningRep,
    directionRep,
    optionalFields.extra,
    optionalFields.optional,
  ];
  const key = canonicalJsonValue(keyTuple);
  const keyBytes = utf8BytesOfAscii(key);
  const hash32 = fnv1a32Bytes(keyBytes);

  let stylePrefix = '';
  if (resolvedStyle.resolved) {
    if (resolvedStyle.kind === 'italic') stylePrefix = 'italic ';
    else if (resolvedStyle.kind === 'oblique') stylePrefix = 'oblique ' + (resolvedStyle.angleBits != null ? resolvedStyle.angleText + 'deg ' : '');
  } else {
    stylePrefix = String(resolvedStyle.raw || resolvedStyle.value) + ' ';
  }
  const weightText = resolvedWeight.resolved ? resolvedWeight.text : String(resolvedWeight.raw || resolvedWeight.text);
  const sizeText = resolvedSize.resolved ? resolvedSize.text + 'px' : String(resolvedSize.raw || resolvedSize.text);
  const fontString = stylePrefix + weightText + ' ' + sizeText + ' ' + familyCssOf(family);

  const fields = {
    family,
    sizeBits: resolvedSize.resolved ? resolvedSize.bits : null,
    size: resolvedSize.resolved ? resolvedSize.value : (resolvedSize.raw || resolvedSize.text),
    sizeResolved: !!resolvedSize.resolved,
    weight: resolvedWeight.value != null ? resolvedWeight.value : (resolvedWeight.raw || resolvedWeight.text),
    weightResolved: !!resolvedWeight.resolved,
    style: resolvedStyle.value,
    styleResolved: !!resolvedStyle.resolved,
    styleAngleBits: resolvedStyle.angleBits == null ? null : resolvedStyle.angleBits,
    stretchBits: resolvedStretch.resolved ? resolvedStretch.bits : null,
    stretch: resolvedStretch.value != null ? resolvedStretch.value : (resolvedStretch.raw || resolvedStretch.text),
    stretchResolved: !!resolvedStretch.resolved,
    letterSpacingBits: resolvedLetterSpacing.resolved ? resolvedLetterSpacing.bits : null,
    letterSpacing: resolvedLetterSpacing.value != null ? resolvedLetterSpacing.value : (resolvedLetterSpacing.raw || resolvedLetterSpacing.text),
    letterSpacingResolved: !!resolvedLetterSpacing.resolved,
    wordSpacingBits: resolvedWordSpacing.resolved ? resolvedWordSpacing.bits : null,
    wordSpacing: resolvedWordSpacing.value != null ? resolvedWordSpacing.value : (resolvedWordSpacing.raw || resolvedWordSpacing.text),
    wordSpacingResolved: !!resolvedWordSpacing.resolved,
    textTransform: resolvedTextTransform.value,
    textTransformResolved: !!resolvedTextTransform.resolved,
    variantNumeric: variant.numericTokens.slice(),
    variantNumericUnresolved: variant.numericUnresolved,
    featureSettings: variant.featuresUnresolved
      ? variant.featuresRaw
      : variant.featureEntries.map(([tag, value]) => [tag, value]),
    featureSettingsUnresolved: variant.featuresUnresolved,
    kerning: resolvedKerning.value,
    kerningResolved: !!resolvedKerning.resolved,
    direction: resolvedDirection.value,
    directionResolved: !!resolvedDirection.resolved,
    extra: optionalFields.extra.slice(),
    optional: optionalFields.optional.slice(),
  };

  return {
    schemaRev: FONT_SIGNATURE_SCHEMA_REV,
    key,
    keyBytes,
    hash32,
    keyTuple,
    fontString,
    variant,
    direction: resolvedDirection.value,
    letterSpacingCss: resolvedLetterSpacing.resolved ? resolvedLetterSpacing.css : resolvedLetterSpacing.css,
    wordSpacingCss: resolvedWordSpacing.resolved ? resolvedWordSpacing.css : resolvedWordSpacing.css,
    fields,
    tags: { unresolved, unsupported },
  };
}


// ---------------- FSM-1 纯函数 fontSignatureOf 零长键记忆化（默认开） ----------------
// 只缓存纯函数 computeFontSignatureOf 的输出对象；不缓存 registry record（intern 仍自行展开 { ...signature, id, fontSigId: id }）。
// 结构：外层 Map 以原始 fontFamily（string 或 null）为原生类型化键；内层 Map 延迟到字体族第二次出现才建立，
// 内层键为其余 19 个原始字段（仅 string/number/null/undefined 原语且 number 有限时）经原生 JSON.stringify 生成的数组元组短串，
// 绝不拼 canonicalJsonValue 长 JSON 树。键相同必然原始字段输入相同（纯函数同输入同输出），不同格式化等价输入各自建条目但绝不串值。
// 准入与容量（全部有界，防纯 miss 流驻留大签名对象触发 GC 放大）：
//   - 外层族首见仅存占位 0（不建内层 Map、不存签名、不拼内层键串）；族再现时才建内层 Map。
//   - 内层条目首见仅存占位 1（不驻留签名对象）；同内层键第二次出现才写入真实签名对象。
//   - 每个内层 Map ≤256 槽（满则 clear 当前内层 Map）；每个外层桶 ≤512 族或全局驻留签名计数 ≥8192 时整桶 clear。
//     内层 clear 不回减全局计数（只多计不少计，保守提前触发整桶清空，保证真实驻留签名数 ≤8192）。
const FONT_SIG_MEMO_ROOT_CAP = 512;
const FONT_SIG_MEMO_INNER_CAP = 256;
const FONT_SIG_MEMO_TOTAL_CAP = 8192;
// __typoraDisableUsedFontFamily 是唯一影响纯 fontSignatureOf 输出的全局开关（见 effectiveFontFamilyOf），按它分两个独立桶
const fontSigMemoBuckets = [
  { root: new Map(), totalStored: 0 },
  { root: new Map(), totalStored: 0 },
];

// 将已读取一次的原始值组装成普通数据样式对象后交给原计算函数：
// miss 路径不再回读原 style（getter/访问器字段的读取次数与基线一致，恒为每次调用 1 次）。
function computeFromMemoValues(fk, arr) {
  return computeFontSignatureOf({
    fontFamily: fk,
    usedFontFamily: arr[0],
    fontSize: arr[1],
    fontWeight: arr[2],
    fontStyle: arr[3],
    fontStretch: arr[4],
    letterSpacing: arr[5],
    wordSpacing: arr[6],
    textTransform: arr[7],
    fontVariantNumeric: arr[8],
    fontFeatureSettings: arr[9],
    fontKerning: arr[10],
    direction: arr[11],
    writingMode: arr[12],
    textOrientation: arr[13],
    unicodeBidi: arr[14],
    lang: arr[15],
    opticalSizing: arr[16],
    variationSettings: arr[17],
    synthesis: arr[18],
  });
}

function fontSignatureOfMemo(style) {
  const s = style && typeof style === "object" ? style : {};
  const bucket = fontSigMemoBuckets[globalThis.__typoraDisableUsedFontFamily === true ? 1 : 0];
  const root = bucket.root;
  const rawFam = s.fontFamily;
  const fk = rawFam === undefined ? null : rawFam;
  if (fk !== null && typeof fk !== "string") return computeFontSignatureOf(s);
  const arr = [
    s.usedFontFamily, s.fontSize, s.fontWeight, s.fontStyle, s.fontStretch, s.letterSpacing,
    s.wordSpacing, s.textTransform, s.fontVariantNumeric, s.fontFeatureSettings, s.fontKerning,
    s.direction, s.writingMode, s.textOrientation, s.unicodeBidi, s.lang, s.opticalSizing,
    s.variationSettings, s.synthesis,
  ];
  // 非原始值（对象/数组/布尔等）或非有限数一律旁路：本次已读字段不再重读，直接交给原函数（旁路非常规样式不承诺 getter 次数）
  for (let i = 0; i < 19; i += 1) {
    const v = arr[i];
    if (v !== null && v !== undefined && typeof v !== "string" && typeof v !== "number") return computeFontSignatureOf(s);
    if (typeof v === "number" && !Number.isFinite(v)) return computeFontSignatureOf(s);
  }
  let inner = root.get(fk);
  if (inner === undefined) {
    if (root.size >= FONT_SIG_MEMO_ROOT_CAP || bucket.totalStored >= FONT_SIG_MEMO_TOTAL_CAP) {
      root.clear();
      bucket.totalStored = 0;
    }
    root.set(fk, 0);
    return computeFromMemoValues(fk, arr);
  }
  if (inner === 0) {
    inner = new Map();
    root.set(fk, inner);
  }
  const k = JSON.stringify(arr);
  const v = inner.get(k);
  if (v !== undefined && v !== 1) return v;
  const val = computeFromMemoValues(fk, arr);
  if (v === 1) {
    if (inner.size >= FONT_SIG_MEMO_INNER_CAP) inner.clear();
    inner.set(k, val);
    bucket.totalStored += 1;
  } else if (inner.size < FONT_SIG_MEMO_INNER_CAP) {
    inner.set(k, 1);
  }
  return val;
}

// 默认开启纯函数记忆化：未设开关（非 false）且未设强制关闭时走缓存复用结果引用。
// 两种强制关闭方式（任一成立即走原函数）：globalThis.__typoraEnableFontSigMemo = false，或 globalThis.__typoraDisableFontSigMemo = true。
export function fontSignatureOf(style = {}) {
  if (globalThis.__typoraEnableFontSigMemo !== false && globalThis.__typoraDisableFontSigMemo !== true) {
    return fontSignatureOfMemo(style);
  }
  return computeFontSignatureOf(style);
}

export function fontSignatureKey(input) {
  if (input && typeof input === 'object' && typeof input.key === 'string' && input.fields) return input.key;
  return fontSignatureOf(input).key;
}

/** 旧 fontOf 精确语义（回退开关 / 对照测试用）。 */
export function legacyFontOf(style = {}) {
  const source = style || {};
  const familySource = effectiveFontFamilyOf(source);
  const family = familySource ? String(familySource) : 'sans-serif';
  const size = source.fontSize ? String(source.fontSize) : '16px';
  const weight = source.fontWeight ? String(source.fontWeight) : '400';
  const italic = source.fontStyle && source.fontStyle !== 'normal' ? String(source.fontStyle) + ' ' : '';
  return italic + weight + ' ' + size + ' ' + family;
}

/** 规范 fontString（可写作 ctx.font / wrapper.style.font）；开关关闭时回退旧串。 */
export function fontOf(style = {}) {
  if (globalThis.__typoraDisableFontSignatureV2 === true) return legacyFontOf(style || {});
  return fontSignatureOf(style || {}).fontString;
}

/** 只取规范字距串（CSS 可写回 ctx.letterSpacing）。 */
export function letterSpacingOf(style = {}) {
  const source = style || {};
  if (globalThis.__typoraDisableFontSignatureV2 === true) {
    const raw = source.letterSpacing;
    if (!raw || raw === 'normal') return '0px';
    return String(raw);
  }
  return normalizeSpacing(source.letterSpacing).css;
}

/** 按规范 key intern 的稠密递增 fontSigId 注册表（每页面/measure 实例一份）。 */
export function createFontSignatureRegistry() {
  const byKey = new Map();
  const byId = new Map();
  let nextId = 1;
  const intern = (styleOrSignature) => {
    const signature = styleOrSignature && typeof styleOrSignature === 'object'
      && typeof styleOrSignature.key === 'string' && styleOrSignature.fields
      ? styleOrSignature : fontSignatureOf(styleOrSignature || {});
    let record = byKey.get(signature.key);
    if (record) return record;
    const id = nextId;
    nextId += 1;
    record = { ...signature, id, fontSigId: id };
    byKey.set(signature.key, record);
    byId.set(id, record);
    return record;
  };
  return {
    intern,
    signatureOf(style) { return intern(fontSignatureOf(style || {})); },
    idOf(style) { return intern(style || {}).id; },
    getById(id) { return byId.get(id) || null; },
    get keyCount() { return byKey.size; },
    get size() { return byKey.size; },
    clear() { byKey.clear(); byId.clear(); nextId = 1; },
  };
}

/** 测试/开发用：显式读取样式的规范签名（与 Rust 向量对拍共用）。 */
export function readFontSignatureFromCompiledStyle(style) {
  return fontSignatureOf(style || {});
}
