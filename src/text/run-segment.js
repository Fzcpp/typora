/**
 * 安全 shaping 切分（B18 Step2b L2b S2）。
 *
 * 保守策略：Unicode grapheme 原子；只允许「安全空白 / 安全标点 / 安全脚本边界」切分；
 * 复杂脚本、组合符、emoji、RTL/bidi、上下文特性/未知字段一律 whole-run fallback。
 * 同脚本词内不切；数字/时间/版本/URL 内部不切。每个字体签名首次启用前由
 * calibrateSplitSafety 用 canary 语料严格校验逐 run 宽度之和 == 整串宽度，失败即 splitDisabled。
 */

import { fontSignatureOf, f32BitsOf, normalizeVariant, normalizeDirection } from './font-signature.js';

export const SPLIT_CANARIES = Object.freeze([
  'AV AV',
  'fi fi',
  'WAVE',
  '字 A 字',
  '骑士 巨人',
  '12:59',
  '3.14',
  '，。',
  'Hello 世界',
]);

const SAFE_PUNCT_EXTRA = new Set([
  '·', '，', '。', '、', '；', '：', '！', '？', '…',
  '「', '」', '『', '』', '【', '】', '（', '）', '《', '》', '〈', '〉', '“', '”', '‘', '’',
]);
const UNSAFE_FEATURE_TAGS = new Set([
  'liga', 'calt', 'dlig', 'clig', 'rlig', 'salt', 'swsh', 'ccmp', 'init', 'medi', 'fina', 'isol',
  'rclt', 'rvrn', 'curs', 'kern', 'mark', 'mkmk', 'locl', 'subs', 'sups', 'case', 'frac', 'numr', 'dnom',
]);
const SAFE_NUMERIC_TOKENS = new Set([
  'tabular-nums', 'lining-nums', 'oldstyle-nums', 'proportional-nums', 'slashed-zero', 'ordinal',
]);

let graphemeSegmenter = null;
function segmentsOf(text) {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    try {
      if (!graphemeSegmenter) graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      const out = [];
      for (const part of graphemeSegmenter.segment(text)) {
        out.push({ segment: String(part.segment), index: part.index });
      }
      return out;
    } catch { /* 回退手写标量切分：复杂 cluster 已由 isUnsafeWholeRun 拦下 */ }
  }
  const out = [];
  let index = 0;
  for (const ch of text) {
    out.push({ segment: ch, index });
    index += ch.length;
  }
  return out;
}

export function transformDrawText(text, mode) {
  const value = String(text == null ? '' : text);
  if (!mode || mode === 'none') return value;
  if (mode === 'uppercase') return value.toUpperCase();
  if (mode === 'lowercase') return value.toLowerCase();
  if (mode === 'capitalize') {
    let out = '';
    let wordStart = true;
    for (const ch of value) {
      const upper = ch.toUpperCase();
      out += wordStart && upper !== ch.toLowerCase() ? upper : ch;
      wordStart = /\s/.test(ch);
    }
    return out;
  }
  return value;
}

function isSafePunct(cp, ch) {
  if (ch === ',' || ch === '.' || ch === ';' || ch === ':' || ch === '!' || ch === '?') return true;
  if (cp >= 0x3000 && cp <= 0x303f) return true;
  if (cp >= 0xff00 && cp <= 0xff0f) return true;
  return SAFE_PUNCT_EXTRA.has(ch);
}

function isHan(cp) {
  return (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff);
}
function isHiragana(cp) { return cp >= 0x3040 && cp <= 0x309f; }
function isKatakana(cp) { return (cp >= 0x30a0 && cp <= 0x30ff) || (cp >= 0x31f0 && cp <= 0x31ff); }

function classifyCluster(text) {
  const scalars = Array.from(text);
  if (!scalars.length) return 'other';
  if (scalars.length > 1) return 'other';
  const ch = scalars[0];
  const cp = ch.codePointAt(0);
  if (cp > 0xffff) return 'other';
  if (/\s/.test(ch)) return 'space';
  if (cp >= 0x30 && cp <= 0x39) return 'digits';
  if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) return 'latin';
  if (isHan(cp)) return 'han';
  if (isHiragana(cp) || isKatakana(cp)) return 'kana';
  if (isSafePunct(cp, ch)) return 'punct';
  return 'other';
}

function classifyTextChars(text) {
  const out = [];
  for (const ch of String(text == null ? '' : text)) {
    const cp = ch.codePointAt(0);
    if (cp > 0xffff) out.push('other');
    else if (/\s/.test(ch)) out.push('space');
    else if (cp >= 0x30 && cp <= 0x39) out.push('digits');
    else if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) out.push('latin');
    else if (isHan(cp)) out.push('han');
    else if (isHiragana(cp) || isKatakana(cp)) out.push('kana');
    else if (isSafePunct(cp, ch)) out.push('punct');
    else out.push('other');
  }
  return out;
}

/** 文本/样式含复杂 shaping 风险时返回 true（调用方整文本 single whole-run fallback）。 */
export function isUnsafeWholeRun(style = {}, text = '', precomputedSig = null) {
  const source = text == null ? '' : String(text);
  const chars = classifyTextChars(source);
  for (const kind of chars) if (kind === 'other') return true;
  const sig = precomputedSig && precomputedSig.tags && precomputedSig.variant
    ? precomputedSig
    : fontSignatureOf(style || {});
  if (sig.tags.unsupported && sig.tags.unsupported.length) return true;
  if (sig.tags.unresolved && sig.tags.unresolved.length) {
    for (const field of sig.tags.unresolved) {
      if (field === 'variantNumeric' || field === 'featureSettings' || field === 'kerning' || field === 'direction') return true;
    }
  }
  if (sig.direction === 'rtl') return true;
  const direction = normalizeDirection(style && style.direction);
  if (direction.value === 'rtl') return true;
  if (sig.variant && sig.variant.featuresUnresolved) return true;
  if (sig.variant && Array.isArray(sig.variant.featureEntries)) {
    for (const [tag] of sig.variant.featureEntries) {
      if (UNSAFE_FEATURE_TAGS.has(String(tag).toLowerCase())) return true;
    }
  }
  if (sig.variant && Array.isArray(sig.variant.numericTokens)) {
    for (const token of sig.variant.numericTokens) {
      if (!SAFE_NUMERIC_TOKENS.has(token)) return true;
    }
  }
  // 显式 feature settings 但未解析或存在任意条目：由结构/calibration 兜底，unsafe tags 已拦截
  const variant = normalizeVariant(style || {});
  if (variant.featuresUnresolved) return true;
  for (const [tag] of variant.featureEntries || []) {
    if (UNSAFE_FEATURE_TAGS.has(String(tag).toLowerCase())) return true;
  }
  return false;
}

/** 是否可在这两个 cluster 之间断点（ctx.protected/insideToken=true 时禁止）。 */
export function canSplitBetween(prevCluster, nextCluster, ctx = {}) {
  if (ctx && (ctx.protected === true || ctx.insideToken === true)) return false;
  const prev = typeof prevCluster === 'string'
    ? { kind: classifyCluster(prevCluster) }
    : (prevCluster || { kind: classifyCluster(prevCluster && prevCluster.text) });
  const next = typeof nextCluster === 'string'
    ? { kind: classifyCluster(nextCluster) }
    : (nextCluster || { kind: classifyCluster(nextCluster && nextCluster.text) });
  const a = prev.kind || 'other';
  const b = next.kind || 'other';
  if (a === 'other' || b === 'other') return false;
  if (a === 'space' && b === 'space') return false;
  if (a === 'punct' && b === 'punct') return false;
  if (a === 'space' || b === 'space') return true;
  if (a === 'punct' || b === 'punct') return true;
  const aCjk = a === 'han' || a === 'kana';
  const bCjk = b === 'han' || b === 'kana';
  const aWord = a === 'latin' || a === 'digits' || aCjk;
  const bWord = b === 'latin' || b === 'digits' || bCjk;
  if (!aWord || !bWord) return false;
  return aCjk !== bCjk;
}

function shouldProtectToken(token) {
  const text = String(token);
  if (!text) return false;
  if (text.includes('://') || /^www\./i.test(text) || /[@/\\?#&=]/.test(text)) return true;
  if (/\d/.test(text) && /[.:]/.test(text)) return true;
  if (/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(text)) return true;
  if (/\d[.,:]\d/.test(text)) return true;
  return false;
}

function fallbackRun(drawn, scalarCount, reason, style) {
  return {
    text: drawn,
    start: 0,
    end: drawn.length,
    scalarStart: 0,
    scalarEnd: scalarCount,
    kind: 'fallback',
    reason: reason || 'fallback',
    script: scriptClassOfText(drawn),
  };
}

/**
 * 切分文本为 shaping runs。返回值总是覆盖全部文本（按顺序拼接 === drawn）。
 * fallback 时返回单 run（kind='fallback'）；空串返回单空 fallback run。
 */
export function segmentShapingRuns(style = {}, text = '', precomputedSig = null) {
  const source = text == null ? '' : String(text);
  const transformRaw = style && style.textTransform ? String(style.textTransform) : 'none';
  const transform = transformRaw || 'none';
  const allowedTransforms = new Set(['none', 'uppercase', 'lowercase', 'capitalize']);
  const drawn = transformDrawText(source, transform);
  const sourceScalars = Array.from(source).length;
  const drawnScalars = Array.from(drawn).length;
  if (allowedTransforms.has(transform) === false) return [fallbackRun(drawn, drawnScalars, 'unknown-transform', style)];
  if (!source) return [fallbackRun(drawn, 0, 'empty', style)];
  if (/[\r\n]/.test(drawn)) return [fallbackRun(drawn, drawnScalars, 'newline', style)];
  if (sourceScalars !== drawnScalars) return [fallbackRun(drawn, drawnScalars, 'transform-scalar-mismatch', style)];
  if (isUnsafeWholeRun(style, drawn, precomputedSig)) return [fallbackRun(drawn, drawnScalars, 'unsafe-character-or-style', style)];

  const parts = segmentsOf(drawn);
  if (!parts.length) return [fallbackRun(drawn, 0, 'empty', style)];
  const clusters = [];
  let scalarCursor = 0;
  for (const part of parts) {
    const segment = part.segment;
    const kind = classifyCluster(segment);
    if (kind === 'other') return [fallbackRun(drawn, drawnScalars, 'unsafe-cluster', style)];
    const scalars = Array.from(segment).length;
    clusters.push({
      text: segment,
      start: part.index,
      end: part.index + segment.length,
      kind,
      scalarStart: scalarCursor,
      scalarEnd: scalarCursor + scalars,
    });
    scalarCursor += scalars;
  }
  // 空白整串单一 run（不拆字符）；仍走正常 L1 缓存路径。
  if (clusters.every((cluster) => cluster.kind === 'space')) {
    return [{
      text: drawn,
      start: 0,
      end: drawn.length,
      scalarStart: 0,
      scalarEnd: drawnScalars,
      kind: 'safe',
      script: 'space',
    }];
  }

  // 标记受保护 token（数字/时间/版本/URL 内部禁止切）。
  const protectedBoundary = new Array(clusters.length).fill(false);
  let tokenStart = 0;
  while (tokenStart < clusters.length) {
    if (clusters[tokenStart].kind === 'space') { tokenStart += 1; continue; }
    let tokenEnd = tokenStart;
    while (tokenEnd + 1 < clusters.length && clusters[tokenEnd + 1].kind !== 'space') tokenEnd += 1;
    const tokenText = drawn.slice(clusters[tokenStart].start, clusters[tokenEnd].end);
    if (shouldProtectToken(tokenText)) {
      for (let i = tokenStart; i < tokenEnd; i += 1) protectedBoundary[i] = true;
    }
    tokenStart = tokenEnd + 1;
  }

  const runs = [];
  let runStart = 0;
  const closeRun = (endIndex) => {
    const first = clusters[runStart];
    const last = clusters[endIndex];
    const runText = drawn.slice(first.start, last.end);
    const kinds = new Set();
    for (let i = runStart; i <= endIndex; i += 1) kinds.add(clusters[i].kind);
    let script = 'latin';
    if (kinds.has('han') || kinds.has('kana')) script = 'cjk';
    else if (kinds.has('digits') && kinds.has('latin')) script = 'latin+digits';
    else if (kinds.has('digits')) script = 'digits';
    else if (kinds.has('space')) script = 'space';
    else if (kinds.has('punct')) script = 'punct';
    if (kinds.has('space') && (kinds.has('latin') || kinds.has('digits') || kinds.has('han') || kinds.has('kana') || kinds.has('punct'))) script = scriptClassOfText(runText);
    runs.push({
      text: runText,
      start: first.start,
      end: last.end,
      scalarStart: first.scalarStart,
      scalarEnd: last.scalarEnd,
      kind: 'safe',
      script,
    });
  };
  for (let i = 0; i + 1 < clusters.length; i += 1) {
    const prev = clusters[i];
    const next = clusters[i + 1];
    const canSplit = !protectedBoundary[i] && canSplitBetween(prev, next, { protected: protectedBoundary[i] });
    if (!canSplit) continue;
    // 连续空白/连续标点不切（canSplitBetween 已拒绝同类），其余允许断点。
    closeRun(i);
    runStart = i + 1;
  }
  closeRun(clusters.length - 1);
  return runs;
}

/** 供探针 class 键使用的文本脚本类别（未知/不安全/emoji 返回 unsafe）。 */
export function scriptClassOfText(text) {
  const chars = classifyTextChars(text == null ? '' : String(text));
  if (!chars.length) return 'empty';
  let hasLatin = false;
  let hasDigits = false;
  let hasCjk = false;
  let hasSpace = false;
  let hasPunct = false;
  for (const kind of chars) {
    if (kind === 'other') return 'unsafe';
    if (kind === 'latin') hasLatin = true;
    else if (kind === 'digits') hasDigits = true;
    else if (kind === 'han' || kind === 'kana') hasCjk = true;
    else if (kind === 'space') hasSpace = true;
    else if (kind === 'punct') hasPunct = true;
  }
  const parts = [];
  if (hasLatin) parts.push('latin');
  if (hasDigits) parts.push('digits');
  if (hasCjk) parts.push('cjk');
  if (!parts.length) {
    if (hasSpace) return 'space';
    if (hasPunct) return 'punct';
    return 'empty';
  }
  return parts.join('+');
}

/**
 * canary 校准：逐 run 宽度之和必须与整串宽度严格相等（或 f32 对应相等）。
 * measureWidth 缺失时返回 false（保守禁用切分）。
 */
export function calibrateSplitSafety(fontSig, measureWidth, options = {}) {
  let measure = null;
  if (typeof measureWidth === 'function') measure = measureWidth;
  else if (measureWidth && typeof measureWidth.measureWidth === 'function') measure = measureWidth.measureWidth.bind(measureWidth);
  else if (options && typeof options.measureWidth === 'function') measure = options.measureWidth;
  if (!measure) return false;
  if (fontSig && fontSig.tags) {
    if (fontSig.tags.unsupported && fontSig.tags.unsupported.length) return false;
    if (fontSig.tags.unresolved && fontSig.tags.unresolved.length) {
      for (const field of fontSig.tags.unresolved) {
        if (field === 'variantNumeric' || field === 'featureSettings' || field === 'kerning' || field === 'direction') return false;
      }
    }
  }
  const canaries = Array.isArray(options.canaries) ? options.canaries : SPLIT_CANARIES;
  for (const canary of canaries) {
    const runs = segmentShapingRuns({}, canary);
    if (!runs.length) return false;
    if (runs.length === 1 && runs[0].kind === 'fallback' && runs[0].reason === 'empty') {
      if (measure(canary) !== 0) return false;
      continue;
    }
    let sum = 0;
    for (const run of runs) sum += Number(measure(run.text)) || 0;
    const whole = Number(measure(canary));
    if (!Number.isFinite(sum) || !Number.isFinite(whole)) return false;
    if (sum !== whole && f32BitsOf(sum) !== f32BitsOf(whole)) return false;
  }
  return true;
}

export function mapRunsToScalarOffsets(runs = []) {
  return (Array.isArray(runs) ? runs : []).map((run) => ({
    start: Number(run.scalarStart) || 0,
    end: Number(run.scalarEnd) || 0,
  }));
}

export default segmentShapingRuns;
