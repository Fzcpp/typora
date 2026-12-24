/**
 * Build-time CSS subset compiler.
 *
 * It does not try to be a browser. It expands CSS variables, converts the
 * properties the games actually use into style objects, stamps every rule with
 * the specificity triple and source order the runtime needs, and reports what
 * it cannot represent so the build fails loudly instead of drawing wrong.
 *
 * Returned keys (kept stable for existing callers):
 *   rules, variables, diagnostics, unsupportedProperties
 * Additive keys:
 *   pseudoRules, deferredProperties, ignoredProperties, keyframes, animations
 *
 * Motion (animation and transition properties) is NOT a layout or paint value. It is emitted
 * as metadata on each rule (`rule.motion`) and mirrored into `rule.style` as raw
 * strings so the existing cascade can hand the longhands to the runtime through
 * resolveComputedStyle. The strings are never coerced and are absent from the
 * layout engine's key list, so geometry (and the judgement set) is unchanged.
 */

import { matches } from '../ui/tree.js';
import { parseFontShorthand } from '../ui/text.js';
import {
  IMPLEMENTED, SUPPORTED, BORDER_SIDES, LOGICAL_SIDES, MOTION_PROPS,
  ANIMATION_LONGHANDS, ANIMATION_INITIAL_VALUES,
  TRANSITION_LONGHANDS, TRANSITION_INITIAL_VALUES,
  classify
} from './properties.js';
import { normalizeSelector, splitPseudoElement, specificityOf, compareCascade } from './selector.js';
import {
  splitTopLevel, coerceLength, coerceNumber, parseBox, parseBorderShorthand,
  parseShadow, parseShadowLayers, parseBackground, parseContent, isMathExpression, evaluateMath,
  resolveColorMix, resolveCurrentColor, normalizeAccentColor
} from './values.js';

export { SUPPORTED, matches };

const SIDE_NAMES = ['Top', 'Right', 'Bottom', 'Left'];

const LENGTH_PROPS = new Set([
  'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'left', 'top', 'right', 'bottom', 'gap', 'rowGap', 'columnGap', 'flexBasis',
  'borderRadius', 'fontSize', 'letterSpacing', 'wordSpacing', 'textUnderlineOffset',
  'outlineOffset', 'textIndent', 'borderWidth', 'borderTopWidth', 'borderRightWidth',
  'borderBottomWidth', 'borderLeftWidth', 'marginTop', 'marginRight', 'marginBottom',
  'marginLeft', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft'
]);

const NUMBER_PROPS = new Set(['opacity', 'zIndex', 'flexGrow', 'flexShrink', 'order']);

/**
 * `aspect-ratio` is a ratio, not a number: `16 / 9` coerced by parseFloat became
 * 16, and a 160px-wide box came out 10px tall instead of 90.
 */
function ratioOf(text) {
  const parts = String(text).trim().split('/');
  const values = parts.map((part) => parseFloat(part));
  if (parts.length > 1) {
    return values[0] > 0 && values[1] > 0 ? values[0] / values[1] : null;
  }
  const single = values[0];
  return Number.isFinite(single) && single > 0 ? single : null;
}

const KEYWORDS = new Set(['auto', 'none', 'inherit', 'initial', 'unset', 'revert', 'normal', 'transparent']);

/* ------------------------------------------------------------------ */
/* Motion metadata (animation* / transition*)                          */
/* ------------------------------------------------------------------ */

const TIME_TOKEN_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:ms|s)$/i;
const TIMING_KEYWORDS = new Set(['linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']);
const DIRECTION_KEYWORDS = new Set(['normal', 'reverse', 'alternate', 'alternate-reverse']);
const FILL_KEYWORDS = new Set(['none', 'forwards', 'backwards', 'both']);
const PLAY_KEYWORDS = new Set(['running', 'paused']);

function isTimingFunction(token) {
  return TIMING_KEYWORDS.has(String(token).toLowerCase())
    || /^(?:cubic-bezier|steps)\s*\(/i.test(String(token));
}

/**
 * Parse one comma item of an `animation` shorthand into the longhands it
 * actually declares. Values stay raw strings: 's'/'ms', cubic-bezier(...),
 * var(...) and 'infinite' must reach the runtime intact. The first time token
 * is duration, the second is delay (CSS order is flexible, so keywords are
 * classified by shape, not by position). splitTopLevel keeps the commas inside
 * cubic-bezier()/steps() and keeps a function token in one piece.
 */
function parseAnimationItem(item, variables) {
  const fields = {};
  let times = 0;
  let hasName = false;
  for (const token of splitTopLevel(String(item).trim(), ' ')) {
    if (!token) continue;
    // A var() token must stay in the longhand so the runtime can substitute the
    // element's own custom property, but its role has to be known now: otherwise
    // `animation: slideIn .45s var(--ease) forwards` names the animation
    // "var(--ease)" and it never matches a keyframe. Classify by the resolved
    // build-time value and keep the original token.
    const isVar = /^var\(/i.test(token);
    const probe = isVar
      ? String(resolveVars(token, variables || {}, 0, null) || '').trim()
      : token;
    if (isVar && (!probe || probe.includes('var('))) continue;
    const lower = probe.toLowerCase();
    if (TIME_TOKEN_RE.test(probe)) {
      if (times === 0) fields.animationDuration = token;
      else fields.animationDelay = token;
      times += 1;
      continue;
    }
    if (isTimingFunction(probe)) { fields.animationTimingFunction = token; continue; }
    if (DIRECTION_KEYWORDS.has(lower)) { fields.animationDirection = token; continue; }
    if (FILL_KEYWORDS.has(lower) && hasName) { fields.animationFillMode = token; continue; }
    if (PLAY_KEYWORDS.has(lower)) { fields.animationPlayState = token; continue; }
    if (lower === 'infinite' || /^\d+(?:\.\d+)?$/.test(probe)) {
      fields.animationIterationCount = token;
      continue;
    }
    // Anything else is the animation name (including 'none' before a name is seen).
    fields.animationName = token;
    hasName = true;
  }
  return fields;
}

/**
 * Expand the `animation` shorthand into the longhands the animation module
 * reads from the computed style. A single animation keeps the original shape
 * (only the longhands it declared). A comma-separated list emits EVERY
 * longhand with one top-level-comma-separated item per animation, padding
 * omissions with CSS initial values so the runtime can pair them by index
 * (see splitCssList in ui/animation.js).
 */
export function animationShorthand(value, variables) {
  const raw = String(value);
  const fields = { animation: raw };
  const items = splitTopLevel(raw, ',').filter((item) => item.trim());
  if (items.length <= 1) {
    return Object.assign(fields, parseAnimationItem(items[0] || '', variables));
  }
  const parsed = items.map((item) => parseAnimationItem(item, variables));
  for (const name of ANIMATION_LONGHANDS) {
    fields[name] = parsed.map((item) => item[name] ?? ANIMATION_INITIAL_VALUES[name]).join(', ');
  }
  return fields;
}

/** Parse one comma item of a `transition` shorthand. */
function parseTransitionItem(item, variables) {
  const fields = {};
  let times = 0;
  for (const token of splitTopLevel(String(item).trim(), ' ')) {
    if (!token) continue;
    const isVar = /^var\(/i.test(token);
    const probe = isVar
      ? String(resolveVars(token, variables || {}, 0, null) || '').trim()
      : token;
    if (isVar && (!probe || probe.includes('var('))) continue;
    if (TIME_TOKEN_RE.test(probe)) {
      if (times === 0) fields.transitionDuration = token;
      else fields.transitionDelay = token;
      times += 1;
      continue;
    }
    if (isTimingFunction(probe)) { fields.transitionTimingFunction = token; continue; }
    fields.transitionProperty = token;
  }
  return fields;
}

/**
 * Expand the `transition` shorthand into its four longhands. Multiple
 * transitions are emitted as aligned top-level comma lists, exactly like
 * `animation`; a single transition keeps the original minimal shape.
 */
export function transitionShorthand(value, variables) {
  const raw = String(value);
  const fields = { transition: raw };
  const items = splitTopLevel(raw, ',').filter((item) => item.trim());
  if (items.length <= 1) {
    return Object.assign(fields, parseTransitionItem(items[0] || '', variables));
  }
  const parsed = items.map((item) => parseTransitionItem(item, variables));
  for (const name of TRANSITION_LONGHANDS) {
    fields[name] = parsed.map((item) => item[name] ?? TRANSITION_INITIAL_VALUES[name]).join(', ');
  }
  return fields;
}

/** Motion declaration -> raw-string metadata fields. Never coerced. */
export function motionDeclaration(key, value, variables) {
  if (key === 'animation') return animationShorthand(value, variables);
  if (key === 'transition') return transitionShorthand(value, variables);
  if (MOTION_PROPS.has(key)) return { [key]: String(value) };
  return {};
}

/** Build the evaluation context for calc()/clamp()/min()/max() resolution. */
function mathContext(options) {
  const viewport = options.viewport || {};
  const width = viewport.width ?? viewport.windowWidth ?? viewport.screenWidth;
  const height = viewport.height ?? viewport.windowHeight ?? viewport.screenHeight;
  return {
    width: width ?? null,
    height: height ?? null,
    min: width != null && height != null ? Math.min(width, height) : null,
    max: width != null && height != null ? Math.max(width, height) : null,
    rootFontSize: options.rootFontSize ?? viewport.rootFontSize ?? null,
    fontSize: null
  };
}

function stripComments(source) {
  return String(source || '').replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Collect every custom property declaration, regardless of the rule block.
 *
 * The count matters: a name declared more than once is not a constant, because
 * the winner depends on the element (a child that overrides it only restyles
 * that subtree). Those stay as var() and are resolved per element at runtime;
 * everything else remains a build-time constant.
 */
function collectCustomProperties(css) {
  const variables = {};
  const counts = new Map();
  const pattern = /(?:^|[;{\s])(--[\w-]+)\s*:\s*([^;{}]*)/g;
  let match;
  while ((match = pattern.exec(css))) {
    const value = match[2].trim();
    if (!value) continue;
    variables[match[1]] = value;
    counts.set(match[1], (counts.get(match[1]) || 0) + 1);
  }
  return { variables, counts };
}

/**
 * Resolve var() references, including chains and fallback values, and then any
 * `color-mix()` the substitution just completed: the mix is usually written as
 * `color-mix(in srgb, var(--cyan) 14%, var(--panel))`, so it can only be resolved
 * once the variables are in.
 */
export function resolveVars(value, variables = {}, depth = 0, keep = null) {
  return resolveColorMix(resolveVarReferences(value, variables, depth, keep));
}

function resolveVarReferences(value, variables = {}, depth = 0, keep = null) {
  if (depth > 8 || value == null) return value;
  const output = String(value);
  if (!output.includes('var(')) return output;
  const next = output.replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/g, (whole, name, fallback) => {
    // A per-element variable stays in the value; the runtime substitutes it
    // once the element's own cascade is known.
    if (keep && keep.has(name)) return whole;
    const found = variables[name];
    if (found != null) return found;
    if (fallback != null && fallback.trim()) return resolveVarReferences(fallback.trim(), variables, depth + 1);
    return '';
  });
  return next === output ? output : resolveVarReferences(next, variables, depth + 1);
}

function parseDeclarations(body) {
  const declarations = [];
  for (const part of splitTopLevel(body, ';')) {
    const index = part.indexOf(':');
    if (index < 0) continue;
    const rawKey = part.slice(0, index).trim();
    let value = part.slice(index + 1).trim();
    if (!rawKey || !value) continue;
    let important = false;
    if (/!\s*important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!\s*important\s*$/i, '').trim();
    }
    // `color-mix()` is resolved here, before any property-specific parser:
    // background/filter/shadow parsing would otherwise keep the raw function and
    // canvas ignores a fillStyle it cannot parse (cards painted nothing).
    declarations.push({ key: kebabToCamel(rawKey), value: resolveColorMix(value), important });
  }
  return declarations;
}

const kebabToCamel = (key) => {
  const value = String(key).trim();
  if (value.startsWith('--')) return value; // CSS custom properties stay verbatim
  if (/\.Webkit-/.test(value) || /^-webkit-/.test(value)) {
    return 'Webkit' + value.replace(/^(-webkit-|Webkit-)/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      .replace(/^([a-z])/, (c) => c.toUpperCase());
  }
  return value.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
};

function walkBlocks(css, visit) {
  let index = 0;
  while (index < css.length) {
    const open = css.indexOf('{', index);
    const semicolon = css.indexOf(';', index);
    if (open < 0) break;
    let prelude = css.slice(index, open);
    // Skip statement at-rules such as @import url(...); before the selector.
    if (semicolon >= 0 && semicolon < open) {
      const statement = css.slice(index, semicolon + 1).trim();
      if (statement.startsWith('@')) visit.statement?.(statement);
      prelude = css.slice(semicolon + 1, open);
    }
    let depth = 1;
    let cursor = open + 1;
    while (cursor < css.length && depth > 0) {
      if (css[cursor] === '{') depth++;
      else if (css[cursor] === '}') depth--;
      cursor++;
    }
    const body = css.slice(open + 1, depth === 0 ? cursor - 1 : css.length);
    visit.block(prelude.trim(), body);
    index = cursor;
  }
}

/**
 * The colour a rule contributes to its descendants. Only a concrete, already
 * resolved declaration counts: `var(...)` is element-scoped and `currentColor`
 * needs the very ancestor we are looking for.
 */
function declaredColor(rule) {
  const value = rule.style && rule.style.color;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text || /var\(/.test(text) || /^currentcolor$/i.test(text)) return null;
    return text;
  }
  if (value && typeof value === 'object' && typeof value.color === 'string') return value.color;
  return null;
}

/**
 * Static `currentColor` resolution for the compiled artifact.
 *
 * `currentColor` means "the inherited color", so a rule such as
 * `.eyebrow .dot { background: currentColor }` cannot be understood without
 * knowing that `.eyebrow` set `color: var(--accent)` (already inlined here).
 * The runtime also resolves it from the live cascade; this pass makes the
 * compiled document self-describing and keeps the GL/text backup paths from
 * ever seeing the literal token when an ancestor colour is unambiguous.
 */
function resolveCurrentColors(rules) {
  const ancestors = rules.filter((rule) => declaredColor(rule));
  for (const rule of rules) {
    const own = declaredColor(rule);
    const parts = String(rule.selector || '').trim().split(/\s+/).filter(Boolean);
    let inherited = null;
    let depth = -1;
    let order = -Infinity;
    for (const candidate of ancestors) {
      const prefix = String(candidate.selector || '').trim().split(/\s+/).filter(Boolean);
      if (!prefix.length || prefix.length >= parts.length) continue;
      if (!prefix.every((token, index) => token === parts[index])) continue;
      const candidateOrder = candidate.order ?? 0;
      if (prefix.length > depth || (prefix.length === depth && candidateOrder >= order)) {
        inherited = declaredColor(candidate);
        depth = prefix.length;
        order = candidateOrder;
      }
    }
    const color = own || inherited;
    if (!color) continue; // no reliable colour: leave the token for the runtime
    rule.style = resolveCurrentColor(rule.style, color);
  }
}

/**
 * @param {string} source CSS text
 * @param {{strict?:boolean,viewport?:object,reducedMotion?:boolean}} options
 */
export function compileCSS(source, options = {}) {
  const diagnostics = [];
  const ctx = mathContext(options);
  const rules = [];
  const pseudoRules = [];
  const keyframes = {};
  const animations = [];
  const unsupported = new Set();
  const deferred = new Set();
  const ignored = new Set();
  let order = 0;

  const css = stripComments(source);
  const collected = collectCustomProperties(css);
  const variables = collected.variables;
  // Custom properties are writable at runtime (style.setProperty('--x', ...));
  // keep all var() references so per-element resolution sees live values.
  const dynamic = new Set();
  for (const name of collected.counts.keys()) dynamic.add(name);
  // JS 还能在运行时用 style.setProperty('--p', ...) 写入样式表里从未声明的自定义属性
  // （皇战圣水条每格就是 --p）。这类名字不在 variables 里，带兜底的 var(--p, 0)
  // 会在编译期被兜底值替换，运行时再写 --p 也看不到；必须同样保留 var() 到运行时。
  const referenced = /var\(\s*(--[\w-]+)/g;
  let ref;
  while ((ref = referenced.exec(css))) {
    if (!(ref[1] in variables)) dynamic.add(ref[1]);
  }
  // The :root value becomes the runtime default for a scoped variable.
  const rootDefaults = {};
  // Resolve custom-property chains once so var() consumers see final values.
  for (const key of Object.keys(variables)) {
    if (dynamic.has(key)) continue;
    variables[key] = resolveVars(variables[key], variables);
  }

  const report = (selector, property, message, category) => {
    diagnostics.push({ selector, property, message, category });
  };

  let containerContext = null;
  // @media 条件按源序堆栈保留（嵌套即同时满足）；不按构建视口求值丢弃。
  const mediaStack = [];
  const currentMedia = () => (mediaStack.length
    ? (mediaStack.length === 1 ? mediaStack[0] : mediaStack.slice())
    : null);
  const handleBlock = (selectorText, body, media) => {
    const trimmed = selectorText.trim();
    if (!trimmed) return;
    if (trimmed.startsWith('@')) {
      const name = /^@([\w-]+)/.exec(trimmed)?.[1]?.toLowerCase() || 'rule';
      if (name === 'keyframes') {
        report(trimmed.split('{')[0].trim(), '@rule', `@${name} rules are not compiled`, 'at-rule');
        const label = trimmed.replace(/^@keyframes\s+/i, '').trim();
        keyframes[label] = parseKeyframes(body);
        return;
      }
      if (name === 'media') {
        // 媒体条件运行时才知道（实时视口/窗口尺寸）：规则带条件元数据进产物，
        // 运行时级联按实时环境过滤，视口变化时失效重算（见 tree.js）。
        const query = trimmed.replace(/^@media\s+/i, '').trim();
        if (query) {
          mediaStack.push(query);
          walkBlocks(body, { block: handleBlock, statement: () => {} });
          mediaStack.pop();
        }
        return;
      }
      if (name === 'supports') {
        if (supportsMatches(trimmed.replace(/^@supports\s+/i, ''))) {
          walkBlocks(body, { block: handleBlock, statement: () => {} });
        }
        return;
      }
      if (name === 'container') {
        // 容器尺寸运行时才知道：规则带着条件元数据进产物，运行时两趟排版收敛（见 tree.js）。
        const cond = parseContainerPrelude(trimmed);
        if (cond) {
          const prev = containerContext;
          containerContext = prev && (prev.name === cond.name || !prev.name || !cond.name)
            ? { name: cond.name || prev.name, conditions: [...prev.conditions, ...cond.conditions] }
            : cond;
          walkBlocks(body, { block: handleBlock, statement: () => {} });
          containerContext = prev;
        }
        return;
      }
      report(trimmed.split('{')[0].trim(), '@rule', `@${name} rules are not compiled`, 'at-rule');
      return; // font-face, page, layer ... intentionally skipped
    }

    const declarations = parseDeclarations(body);
    let sawDeclaration = false;
    const style = {};
    const ruleMotion = {};
    const ruleVars = {};
    const counters = { increment: [], reset: [] };
    let importantRule = false;
    for (const declaration of declarations) {
      const key = declaration.key;
      const resolvedValue = resolveVars(declaration.value, variables, 0, dynamic);
      // 整条值只剩 var() 引用且该名称样式表里从未声明（由 JS 运行时 setProperty 注入，
      // 如 flippy 的 --blade）：编译期替换成空串会把声明整条丢掉，运行时元素变量永远
      // 补不回来。保留原串到运行时替换；运行时仍无定义时替换为空串，语义与
      // CSS invalid-at-computed-value 一致。
      const value = resolvedValue || (declaration.value.includes('var(') ? declaration.value : resolvedValue);
      if (!value) continue;
      const kind = classify(key);
      if (kind === 'custom') {
        // Kept on the rule so the runtime can scope it to the matched elements.
        // It counts as a declaration: a rule that only overrides variables is
        // not empty and must survive.
        ruleVars[key] = declaration.value.trim();
        sawDeclaration = true;
        continue;
      }
      sawDeclaration = true;
      if (kind === 'unsupported') {
        unsupported.add(key);
        report(trimmed, key, 'unknown property', 'unsupported');
        continue;
      }
      if (kind === 'motion') {
        // Emit as metadata, not as a coerced layout/paint value. The mirrored
        // strings let the existing cascade expose them through
        // resolveComputedStyle without changing any geometry key.
        if (declaration.important) importantRule = true;
        // Motion shorthands cannot be expanded at runtime: the longhands feed
        // syncCssAnimations/transitionSpecFor directly. Keep var() tokens in the
        // emitted longhands (the runtime cascades them per element) but classify
        // each token now using the stylesheet's variables.
        const fields = motionDeclaration(key, value, variables);
        Object.assign(ruleMotion, fields);
        for (const [name, raw] of Object.entries(fields)) style[name] = raw;
        continue;
      }
      if (kind === 'deferred') {
        deferred.add(key);
        report(trimmed, key, 'known property, not implemented in this round', 'deferred');
        continue;
      }
      if (kind === 'ignored') {
        ignored.add(key);
        continue;
      }
      if (declaration.important) importantRule = true;
      if (value.includes('var(')) {
        // Element-scoped value: it must stay a string so the runtime can
        // substitute it once the element variables are known.
        style[key] = value;
        continue;
      }
      if (key === 'counterIncrement') counters.increment.push(value);
      if (key === 'counterReset') counters.reset.push(value);
      applyDeclaration(style, key, value, ctx, (property, message, category = 'value') => report(trimmed, property, message, category));
    }

    // Keep rules whose declarations were all deferred/ignored: dropping them
    // would shift source order and hide selectors from the cascade.
    if (!sawDeclaration) return;

    for (const rawSelector of splitTopLevel(trimmed, ',')) {
      const selector = rawSelector.trim();
      if (!selector) continue;
      if (/:hover\b/.test(selector) || /:active\b/.test(selector)) {
        // Emulate browser hover/active with dedicated classes the events layer
        // toggles. `:active` must NOT become `.active`: games use `.active` for
        // their own "selected" state and setPressed(null) would erase it.
        const rewritten = selector.replace(/:hover\b/g, '.hover').replace(/:active\b/g, '.pressed');
        emit(normalizeSelector(rewritten), style, false);
        continue;
      }
      emit(selector, style, true);
    }

    function emit(rawSelector, sourceStyle, allowPseudo) {
      const split = splitPseudoElement(rawSelector);
      const entryOrder = order++;
      const motion = Object.keys(ruleMotion).length ? { ...ruleMotion } : null;
      const remember = (selector) => {
        if (!motion) return;
        const entry = { selector, motion, order: entryOrder, important: importantRule };
        // The index stays one entry per rule (the existing contract), but expose
        // the names of every animation in the list so an inspector can see all
        // of them, not only the first.
        if (motion.animationName) {
          entry.names = splitTopLevel(motion.animationName, ',')
            .filter((name) => name && name.toLowerCase() !== 'none');
        }
        animations.push(entry);
      };
      if (split.pseudo) {
        const painted = split.pseudo === '::before' || split.pseudo === '::after';
        const firstLine = split.pseudo === '::first-line';
        if (!allowPseudo || (!painted && !firstLine)) {
          report(normalizeSelector(rawSelector), '@pseudo', `${split.pseudo} rules are not painted`, 'at-rule');
          return;
        }
        const pseudoStyle = { ...sourceStyle };
        // 只有本规则真的声明了 content 才写进 entry。伪造 content:none 会在
        // syncPseudo 里把先前规则的 content:"" 覆盖掉——皇战圣水条的基础规则
        // 声明 content:""、后续规则只换背景，后者曾让整条进度伪元素不生成。
        const hasContent = !firstLine && Object.prototype.hasOwnProperty.call(pseudoStyle, 'content');
        const content = hasContent
          ? (pseudoStyle.content && typeof pseudoStyle.content === 'object'
            ? pseudoStyle.content
            : parseContent(pseudoStyle.content))
          : undefined;
        const mediaCondition = currentMedia();
        const entry = {
          selector: split.selector,
          pseudo: split.pseudo,
          // ::first-line 的伪元素本身也计入标签级优先级（两条同基选择器规则仍按源序）。
          specificity: specificityOf(firstLine ? rawSelector : split.selector),
          order: entryOrder,
          style: pseudoStyle,
          ...(hasContent ? { content } : {}),
          counters: { increment: [...counters.increment], reset: [...counters.reset] },
          important: importantRule,
          ...(mediaCondition ? { media: mediaCondition } : {}),
          ...(containerContext ? { container: containerContext } : {}),
          ...(motion ? { motion } : {}),
          ...(Object.keys(ruleVars).length ? { vars: ruleVars } : {})
        };
        delete pseudoStyle.content;
        pseudoRules.push(entry);
        remember(split.selector);
        return;
      }
      const selector = normalizeSelector(rawSelector);
      const mediaCondition = currentMedia();
      rules.push({
        selector,
        specificity: specificityOf(rawSelector),
        order: entryOrder,
        style: sourceStyle,
        important: importantRule,
        ...(mediaCondition ? { media: mediaCondition } : {}),
        ...(containerContext ? { container: containerContext } : {}),
        // Motion is metadata, never a coerced geometry/paint value.
        ...(motion ? { motion } : {}),
        // Custom declarations stay on the rule so the runtime can scope them.
        ...(Object.keys(ruleVars).length ? { vars: ruleVars } : {})
      });
      remember(selector);
    }
  };

  const withoutRoot = css.replace(/:root\s*(?:,[^{]*)?\{([^{}]*)\}/gi, (_match, body) => {
    // :root only contributes custom properties, already collected above.
    for (const declaration of parseDeclarations(body)) {
      if (!declaration.key.startsWith('--')) continue;
      const raw = declaration.value.trim();
      if (dynamic.has(declaration.key)) {
        // Keep the root value as the runtime default; the element may override it.
        rootDefaults[declaration.key] = raw;
        variables[declaration.key] = raw;
        continue;
      }
      variables[declaration.key] = resolveVars(raw, variables);
    }
    return '';
  });

  walkBlocks(withoutRoot, { block: handleBlock, statement: () => {} });
  // Resolve literal `currentColor` in the artifact now that every rule exists;
  // the runtime pass in tree.js still handles nodes/states unknown at build time.
  resolveCurrentColors(rules);
  resolveCurrentColors(pseudoRules);

  return {
    rules,
    pseudoRules,
    variables,
    dynamicVariables: rootDefaults,
    diagnostics,
    unsupportedProperties: [...unsupported],
    deferredProperties: [...deferred],
    ignoredProperties: [...ignored],
    keyframes,
    animations
  };
}

function parseKeyframes(body) {
  const frames = [];
  walkBlocks(body, {
    block(selectorText, frameBody) {
      const style = {};
      for (const declaration of parseDeclarations(frameBody)) {
        if (classify(declaration.key) !== 'implemented') continue;
        style[declaration.key] = coerceValue(declaration.key, resolveVars(declaration.value, {}), {});
      }
      frames.push({ offset: selectorText, style });
    },
    statement() {}
  });
  return frames;
}

/**
 * @container 条件解析：`@container sidebar (min-width: 400px) and (max-width: 700px)`。
 * 只支持 and 连接的 min/max/width/height 条件；not/or/逗号列表返回 null（整块跳过）。
 */
function parseContainerPrelude(prelude) {
  let rest = String(prelude || "").trim().replace(/^@container\s+/i, "").trim();
  let name = null;
  if (!rest.startsWith("(")) {
    const named = /^([a-zA-Z_][\w-]*)\s+/.exec(rest);
    if (!named) return null;
    name = named[1];
    rest = rest.slice(named[0].length).trim();
  }
  if (!rest) return null;
  if (/\bnot\b|\bor\b|,/.test(rest.replace(/\([^)]*\)/g, ""))) return null;
  const conditions = [];
  const re = /\(\s*([a-z-]+)\s*:\s*([^)]+)\)/g;
  let match;
  while ((match = re.exec(rest))) {
    conditions.push({ feature: match[1].toLowerCase(), value: match[2].trim() });
  }
  if (!conditions.length) return null;
  // and 之外的连接词出现即放弃（避免误读 or/not 的条件）。
  const joiners = rest.replace(/\([^)]*\)/g, " ").trim().toLowerCase();
  if (joiners.split(/\s+/).filter(Boolean).some((word) => word !== "and")) return null;
  return { name, conditions };
}

function supportsMatches(condition) {
  const text = String(condition).trim().toLowerCase();
  if (!text) return false;
  if (/^not\b/.test(text)) return false;
  const declarations = text.match(/\(([^)]+)\)/g) || [];
  if (!declarations.length) return false;
  return declarations.every((entry) => {
    const body = entry.slice(1, -1).trim();
    const index = body.indexOf(':');
    if (index < 0) return false;
    const key = kebabToCamel(body.slice(0, index).trim());
    const kind = classify(key);
    return kind === 'implemented' || kind === 'ignored';
  });
}

function coerceValue(key, value, ctx, warn) {
  // `color-mix(in srgb, ...)` has to become a real color before it reaches the
  // painter: canvas silently ignores a fillStyle it cannot parse, which left
  // every card that mixes a tint into the panel with no background at all.
  const source = String(value);
  const text = (/color-mix\(/i.test(source) ? resolveColorMix(source) : source).trim();
  const RUNTIME_UNIT_RE = /(?:\d|\.)(?:vw|vh|vmin|vmax|rem|em|%)/i;
  if (!text) return text;
  if (key === 'accentColor') return normalizeAccentColor(text);
  const keyword = text.toLowerCase();
  if (isMathExpression(text)) {
    // 依赖运行时的表达式（vw/vh/rem/em/%）不能在这里求值：ctx 是构建视口，
    // 会把 clamp(38px,6vw,62px) 钉成 48px（羊了个羊的标题因此比原版小一圈）。
    if (RUNTIME_UNIT_RE.test(text)) {
      warn?.(key, 'runtime unit inside a math expression: left to the runtime', 'runtime');
      return text;
    }
    const resolved = evaluateMath(text, ctx);
    if (resolved != null) return resolved;
    warn?.(key, 'length expression resolved by the layout engine at runtime', 'runtime');
    return text;
  }
  if (key === 'aspectRatio') {
    const ratio = ratioOf(text);
    return ratio == null ? text : ratio;
  }
  if (LENGTH_PROPS.has(key)) return coerceLength(text, ctx);
  if (NUMBER_PROPS.has(key)) return coerceNumber(text);
  if (key === 'lineHeight') {
    if (keyword === 'normal') return 'normal';
    // Unitless line-height is a multiplier; keep it as a string so the text
    // layer can multiply by the resolved font size. px becomes a number.
    if (/^-?(?:\d+\.?\d*|\.\d+)$/.test(text)) return text;
    return coerceLength(text, ctx);
  }
  if (key === 'borderRadius' && /%/.test(text)) return text;
  if (KEYWORDS.has(keyword)) return keyword;
  return text;
}

/** Expand one declaration into style entries (shorthands -> longhands). */
function applyDeclaration(style, key, value, ctx, warn) {
  const set = (name, raw) => { style[name] = coerceValue(name, raw, ctx, warn); };

  if (key === 'padding' || key === 'margin') {
    const box = parseBox(value, coerceLength, ctx);
    if (!box) return;
    style[key] = { top: box.top, right: box.right, bottom: box.bottom, left: box.left };
    for (const side of SIDE_NAMES) set(key + side, box[side.toLowerCase()]);
    return;
  }
  if (LOGICAL_SIDES[key]) {
    const box = parseBox(value, coerceLength, ctx);
    if (!box) return;
    const [first, second] = LOGICAL_SIDES[key];
    set(first, boxTokensOf(value)[0] ?? box.top);
    set(second, boxTokensOf(value)[1] ?? boxTokensOf(value)[0] ?? box.top);
    return;
  }
  // `place-items` / `place-content` / `place-self`：单值同时给两轴，双值先对齐后主轴。
  // 不展开的话运行时拿不到 justifyItems/alignItems，羊了个羊的 `.screen{place-items:center}`
  // 就完全失效——菜单卡贴左上角，而不是居中。
  // `gap` 是 row-gap / column-gap 的简写：不展开，flex/grid 的间距就是 0
  // （羊了个羊的关卡卡四列各宽 171 而不是 163.5）。
  if (key === 'gap' || key === 'gridGap') {
    const parts = splitTopLevel(String(value == null ? '' : value).trim(), ' ').filter(Boolean);
    if (!parts.length) return;
    set('rowGap', parts[0]);
    set('columnGap', parts[1] != null ? parts[1] : parts[0]);
    return;
  }
  if (key === 'placeItems' || key === 'placeContent' || key === 'placeSelf') {
    const parts = splitTopLevel(String(value == null ? '' : value).trim(), ' ').filter(Boolean);
    if (!parts.length) return;
    const first = parts[0];
    const second = parts[1] != null ? parts[1] : first;
    if (key === 'placeItems') { set('alignItems', first); set('justifyItems', second); }
    else if (key === 'placeContent') { set('alignContent', first); set('justifyContent', second); }
    else { set('alignSelf', first); set('justifySelf', second); }
    return;
  }
  if (key === 'inset') {
    const box = parseBox(value, coerceLength, ctx);
    if (!box) return;
    set('top', box.top);
    set('right', box.right);
    set('bottom', box.bottom);
    set('left', box.left);
    return;
  }
  if (key === 'border') {
    const parsed = parseBorderShorthand(value, ctx);
    style.borderWidth = parsed.width;
    style.borderColor = parsed.color;
    style.borderStyle = parsed.style;
    // 也要展开成四条边：布局内核按 borderTopWidth 这类长写读，只留简写它会当 0 ——
    // 盒子因此比 Chrome 窄/矮 2px（羊了个羊的按钮 129×50 而非 131×52）。
    for (const side of SIDE_NAMES) {
      style['border' + side + 'Width'] = parsed.width;
      style['border' + side + 'Color'] = parsed.color;
      style['border' + side + 'Style'] = parsed.style;
    }
    return;
  }
  if (BORDER_SIDES[key]) {
    const side = BORDER_SIDES[key];
    const parsed = parseBorderShorthand(value, ctx);
    style[`border${side}Width`] = parsed.width;
    style[`border${side}Color`] = parsed.color;
    style[`border${side}Style`] = parsed.style;
    return;
  }
  if (key === 'borderWidth' || key === 'borderColor' || key === 'borderStyle') {
    const suffix = key.slice('border'.length);
    const parts = splitTopLevel(value, ' ');
    const values = parts.length ? parts : [value];
    const sides = ['top', 'right', 'bottom', 'left'];
    const mapped = { top: values[0], right: values[1] ?? values[0], bottom: values[2] ?? values[0], left: values[3] ?? values[1] ?? values[0] };
    for (const side of sides) {
      const name = 'border' + side[0].toUpperCase() + side.slice(1) + suffix;
      set(name, mapped[side]);
    }
    set(key, values[0]);
    return;
  }
  if (key === 'flex') {
    const lower = String(value == null ? '' : value).trim().toLowerCase();
    // `flex: none` is 0 0 auto, `auto` is 1 1 auto, `initial` is 0 1 auto
    // (CSS Flexbox 7.1.1). Reading a keyword as a grow factor left `flex: none`
    // shrinkable, so a 10px dot next to a flexible label collapsed to 0.
    if (lower === 'none' || lower === 'auto' || lower === 'initial') {
      style.flex = lower;
      style.flexGrow = lower === 'auto' ? 1 : 0;
      style.flexShrink = lower === 'none' ? 0 : 1;
      style.flexBasis = 'auto';
      return;
    }
    const parts = splitTopLevel(value, ' ');
    const grow = parts[0] != null ? coerceNumber(parts[0]) : 0;
    const shrink = parts[1] != null ? coerceNumber(parts[1]) : 1;
    // One or two numbers mean a 0% basis; only an explicit third value overrides it
    // (`flex: 0` used to fall back to auto, which is `flex: none`'s basis).
    // Keep the percentage as a string: a bare numeric 0 becomes "0px" downstream,
    // which collapses flex:1 items in an indefinite-height column (PAT-06/PAT-08).
    const basis = parts[2] != null ? coerceLength(parts[2], ctx) : '0%';
    style.flex = typeof grow === 'number' ? grow : coerceLength(value, ctx);
    style.flexGrow = grow;
    style.flexShrink = shrink;
    style.flexBasis = basis;
    return;
  }
  if (key === 'flexFlow') {
    const parts = splitTopLevel(value, ' ');
    for (const part of parts) {
      if (/wrap/.test(part)) style.flexWrap = part;
      else style.flexDirection = part;
    }
    return;
  }
  if (key === 'textDecoration') {
    style.textDecoration = value;
    for (const part of splitTopLevel(value, ' ')) {
      if (/^(underline|overline|line-through|none)$/i.test(part)) style.textDecorationLine = part.toLowerCase();
      else if (/^(solid|double|dotted|dashed|wavy)$/i.test(part)) style.textDecorationStyle = part.toLowerCase();
      else if (/^(#[\da-fA-F]{3,8}|rgba?\(|hsla?\(|transparent)/i.test(part)) style.textDecorationColor = part;
    }
    return;
  }
  // grid-column / grid-row / grid-area 是简写，两个排版后端都只读长属性
  // （内核的 parse_line 取 gridColumnStart/gridColumnEnd）。不展开的话
  // `grid-column: 2` 等于没写，那个子项被自动放进第 1 列——水果忍者的模式卡
  // 因此多出一行、整张卡高 101.5 而非 80.3，把整块内容顶高 14px。
  if (key === 'gridColumn' || key === 'gridRow') {
    const parts = splitTopLevel(String(value == null ? '' : value), '/').map((part) => part.trim()).filter(Boolean);
    const prefix = key;
    // 简写本身也要留着：v1 的 JS 排版读的是 gridColumn / gridRow 原文，
    // 只写长属性会让它整条丢失（#35 grid-placement 的 5/6 个盒当场错位）。
    style[key] = value;
    if (parts.length) style[prefix + 'Start'] = parts[0];
    style[prefix + 'End'] = parts.length > 1 ? parts[1] : 'auto';
    return;
  }
  if (key === 'gridArea') {
    const parts = String(value == null ? '' : value).split('/').map((part) => part.trim());
    // 简写省略值要按 CSS 规则复制：`grid-area: a` 是 4 条线都叫 a；
    // `grid-area: a / b` 是 row-start a / column-start b / row-end a / column-end b。
    const rowStart = parts[0] && parts[0] !== '' ? parts[0] : 'auto';
    const colStart = parts[1] && parts[1] !== '' ? parts[1] : rowStart;
    const rowEnd = parts[2] && parts[2] !== '' ? parts[2] : rowStart;
    const colEnd = parts[3] && parts[3] !== '' ? parts[3] : colStart;
    style.gridRowStart = rowStart;
    style.gridColumnStart = colStart;
    style.gridRowEnd = rowEnd;
    style.gridColumnEnd = colEnd;
    return;
  }
  if (key === 'textStroke' || key === 'WebkitTextStroke') {
    const parsed = parseBorderShorthand(value, ctx);
    style.textStroke = { width: parsed.width || 1, color: parsed.color || 'currentColor' };
    return;
  }
  if (key === 'boxShadow') {
    // Keep every layer: the painter draws hard spread rings and one soft shadow
    // per pass, and a single mixed layer would lose the glow.
    const layers = parseShadowLayers(value);
    style.boxShadow = layers[0] || parseShadow('none');
    style.boxShadowLayers = layers;
    return;
  }
  if (key === 'textShadow') {
    style.textShadow = parseShadow(value);
    return;
  }
  if (key === 'background' || key === 'backgroundImage') {
    // Always store the layer model so the painter never sees a raw string.
    const parsed = parseBackground(value) || { type: 'background', layers: [], color: null, raw: String(value ?? ''), unsupported: [] };
    style[key] = parsed;
    // Report what the painter cannot represent instead of drawing it wrong.
    if (parsed.unsupported.length) {
      warn?.(key, 'unsupported background function: ' + parsed.unsupported.join(', '));
    }
    return;
  }
  if (key === 'content') {
    style.content = parseContent(value);
    return;
  }
  if (key === 'font') {
    // Expand the shorthand so the cascade resolves font-size/weight/family
    // independently of the (canvas-incompatible) `/line-height` form.
    style.font = value;
    const parsed = parseFontShorthand(value, { keepRelative: true });
    if (parsed) {
      style.fontStyle = parsed.fontStyle;
      style.fontWeight = parsed.fontWeight;
      style.fontSize = parsed.fontSize;
      style.fontFamily = parsed.fontFamily;
      // The `font` shorthand *resets* line-height to `normal` when it omits the
      // `/ <line-height>` part (CSS Fonts 3 §4). Leaving it unset kept the parent's
      // 20px, so `kbd { font: 11px monospace }` inside `body { font: 13px/20px }`
      // laid its digits out against a 20px strut and put them 4px too low.
      style.lineHeight = parsed.lineHeight != null ? parsed.lineHeight : 'normal';
    }
    return;
  }
  if (key === 'transform' || key === 'filter' || key === 'backdropFilter' || key === 'WebkitBackdropFilter' || key === 'clipPath' || key === 'mixBlendMode') {
    style[key] = value;
    return;
  }
  if (key === 'backgroundPosition' || key === 'backgroundSize' || key === 'objectPosition') {
    style[key] = value;
    return;
  }
  set(key, value);
}

function boxTokensOf(value) {
  return splitTopLevel(String(value).trim(), ' ');
}

/** Compute the final style of a node from matching compiled rules. */
export function resolveStyle(node, rules = [], variables = {}) {
  const style = {};
  const ordered = [...rules]
    .map((rule) => (rule.specificity
      ? rule
      : { ...rule, specificity: specificityOf(rule.selector), order: rule.order ?? 0 }))
    .sort(compareCascade);
  for (const rule of ordered) {
    if (!matches(node, rule.selector)) continue;
    for (const [key, value] of Object.entries(rule.style)) {
      style[key] = typeof value === 'string' && value.includes('var(') ? resolveVars(value, variables) : value;
    }
  }
  return style;
}

export default compileCSS;
