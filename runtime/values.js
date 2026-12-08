/**
 * 长度的运行时解析：px / % / em / rem / vw / vh，以及 calc/min/max/clamp。
 *
 * 编译器只保留表达式本身（含运行时单位的表达式不在构建期求值），这里按真实视口、
 * 父字号、根字号和百分比基准求值 —— clamp(38px,6vw,62px) 在 1334 宽上必须是 62。
 */

const RUNTIME_UNIT_RE = /(?:\d|\.)(?:vw|vh|vmin|vmax|rem|em|%)/i;

export function hasRuntimeUnit(value) {
  return typeof value === 'string' && RUNTIME_UNIT_RE.test(value);
}

/** 把单个数+单位换算成 px；百分比交给调用方（要看基准）。 */
export function unitToPx(amount, unit, context = {}) {
  switch (String(unit || '').toLowerCase()) {
    case '':
    case 'px':
      return amount;
    case 'vw':
      return context.width != null ? (amount * context.width) / 100 : null;
    case 'vh':
      return context.height != null ? (amount * context.height) / 100 : null;
    case 'vmin':
      return context.width != null && context.height != null ? (amount * Math.min(context.width, context.height)) / 100 : null;
    case 'vmax':
      return context.width != null && context.height != null ? (amount * Math.max(context.width, context.height)) / 100 : null;
    case 'rem':
      return amount * (context.rootFontSize != null ? context.rootFontSize : 16);
    case 'em':
      return context.fontSize != null ? amount * context.fontSize : null;
    case '%':
      return context.percentBase != null ? (amount * context.percentBase) / 100 : null;
    default:
      return null;
  }
}

const TOKEN_RE = /(\d*\.\d+|\d+)(px|%|em|rem|vw|vh|vmin|vmax)?/gi;

/**
 * 求一个长度值。能算成 px 就返回 number；算不出来（缺基准）返回原字符串，
 * 让布局后端自己带上下文再算一次。
 */
export function resolveLength(value, context = {}) {
  if (typeof value === 'number') return value;
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return text;
  if (!/calc\(|min\(|max\(|clamp\(/i.test(text)) {
    const match = /^(-?\d*\.?\d+)(px|%|em|rem|vw|vh|vmin|vmax)?$/i.exec(text);
    if (!match) return text;
    const px = unitToPx(Number(match[1]), match[2] || '', context);
    return px == null ? text : px;
  }
  const parsed = parseMath(text, context);
  return parsed == null ? text : parsed;
}

/** calc/min/max/clamp：只做长度算术，够用即可（不让表达式漏进布局）。 */
export function parseMath(expression, context = {}) {
  const text = String(expression || '').trim();
  const name = /^(calc|min|max|clamp)\(/i.exec(text);
  if (!name) return null;
  const inner = text.slice(name[0].length, -1);
  const args = splitTop(inner);
  const values = args.map((arg) => evalSum(arg, context));
  if (values.some((value) => value == null)) return null;
  const keyword = name[1].toLowerCase();
  if (keyword === 'calc') return values[0];
  if (keyword === 'min') return Math.min(...values);
  if (keyword === 'max') return Math.max(...values);
  if (values.length < 3) return null;
  return Math.min(Math.max(values[1], values[0]), values[2]);
}

function splitTop(text) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) { out.push(text.slice(start, index)); start = index + 1; }
  }
  out.push(text.slice(start));
  return out.map((part) => part.trim()).filter(Boolean);
}

function evalSum(text, context) {
  const parts = splitSum(String(text).trim());
  if (!parts.length) return null;
  let total = null;
  for (const part of parts) {
    const value = part.sign * evalFactor(part.text, context);
    if (!Number.isFinite(value)) return null;
    total = total == null ? value : total + value;
  }
  return total;
}

/** 首次运算项带符号：+3px / -2em / 3px。 */
function splitSum(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  let sign = 1;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth === 0 && (ch === '+' || ch === '-') && index > 0 && !/[eE]/.test(text[index - 1])) {
      parts.push({ sign, text: text.slice(start, index).trim() });
      sign = ch === '-' ? -1 : 1;
      start = index + 1;
    }
  }
  parts.push({ sign, text: text.slice(start).trim() });
  return parts.filter((part) => part.text);
}

function evalFactor(text, context) {
  const trimmed = String(text).trim();
  if (/^(calc|min|max|clamp)\(/i.test(trimmed)) {
    const nested = parseMath(trimmed, context);
    return nested == null ? null : nested;
  }
  const multiplied = /^(-?\d*\.?\d+(?:px|%|em|rem|vw|vh|vmin|vmax)?)\s*\*\s*(-?\d*\.?\d+)$/i.exec(trimmed);
  if (multiplied) {
    const base = resolveSimple(multiplied[1], context);
    const factor = Number(multiplied[2]);
    return base == null || !Number.isFinite(factor) ? null : base * factor;
  }
  return resolveSimple(trimmed, context);
}

function resolveSimple(token, context) {
  const match = /^(-?\d*\.?\d+)(px|%|em|rem|vw|vh|vmin|vmax)?$/i.exec(String(token).trim());
  if (!match) return null;
  return unitToPx(Number(match[1]), match[2] || '', context);
}
