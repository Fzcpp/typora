import { UINode, matches, uaStyleFor, setActiveRules, setActivePseudoRules, setActiveVariables, setMediaEnvironment, ruleMediaMatches, layoutStyleOf } from './ui/tree.js';
import { installDomShim, setElementFromPointHook } from './dom/shim.js';
import { setFontLineHeightProvider } from './layout/js.js';
import { setActiveKeyframes } from './ui/animation.js';
import { hitTestVisual } from './ui/events.js';
import { flushLayout } from './ui/layout-host.js';

setElementFromPointHook((hitRoot, x, y) => {
  flushLayout();
  return hitTestVisual(hitRoot, x, y);
});

/**
 * 启动期：把构建产物 CompiledDocument 变成运行时可用的 UINode 树。
 *
 * 这里只做「编译产物 → 节点基线样式」的静态级联：
 * - 规则按 specificity → order 升序应用（后应用的覆盖先应用的）；
 * - 编译期内联 style 在规则之后写入（同一条基线里内联优先级最高）；
 * - 继承、动态 class/属性变化后的重算、getComputedStyle 都归 CSS 引擎（C），此处不重复实现。
 */

/** src/dom/canvas.js（C 提供）存在时优先使用；不存在时退回下面的最小 canvas 节点。 */
// 静态 import（以前是模块顶层 `await import(...)`）：顶层 await 会让整个运行时
// 打不成微信小游戏要求的 IIFE/CommonJS 包。canvas.js 在本仓库里始终存在。
import * as domCanvasModule from './dom/canvas.js';

let domCanvasFactory = null;
let domCanvasSource = 'polyfill';
try {
  const factory = domCanvasModule.createCanvasNode || domCanvasModule.default;
  if (typeof factory === 'function') {
    domCanvasFactory = factory;
    domCanvasSource = 'dom/canvas.js';
  }
} catch {
  // C 的 canvas.js 尚未落地：保持启动链路可用，并在 boot 结果里标注 canvasFactorySource。
}

/**
 * 兜底 canvas 节点（契约 2.4 的最小子集）。C 的 src/dom/canvas.js 到位后自动让位。
 * @param {any} platform
 * @param {object} attrs
 */
export function createPolyfillCanvasNode(platform, attrs = {}) {
  const width = Math.max(1, Number(attrs.width) || 300);
  const height = Math.max(1, Number(attrs.height) || 150);
  const canvasRef = platform.createCanvas(width, height);
  const node = new UINode('canvas', { attrs: { ...attrs } });
  node.width = width;
  node.height = height;
  node.intrinsicSize = { width, height };
  node.attrs.canvasRef = canvasRef;
  node.getContext = (type = '2d') => canvasRef.getContext(type);
  node.toDataURL = (...args) => (canvasRef.toDataURL ? canvasRef.toDataURL(...args) : '');
  return node;
}

/** specificity → order 升序。返回新数组，不改调用方数据。 */
export function sortRules(rules = []) {
  return [...rules].sort((left, right) => {
    // CSS cascade: !important declarations beat every normal declaration,
    // regardless of specificity, so they must be applied last.
    const important = (left.important ? 1 : 0) - (right.important ? 1 : 0);
    if (important !== 0) return important;
    const a = left.specificity || [0, 0, 0];
    const b = right.specificity || [0, 0, 0];
    for (let index = 0; index < 3; index++) {
      const delta = (Number(a[index]) || 0) - (Number(b[index]) || 0);
      if (delta !== 0) return delta;
    }
    return (Number(left.order) || 0) - (Number(right.order) || 0);
  });
}

function applyBaselineStyle(node, data, context) {
  // 记下哪些键是**规则派生**的（UA 表 + 命中的规则）。resolveComputedStyle 不再把它们
  // 当内联压住级联：类一变（`:hover` → `.hover`、`:active`、游戏自己切类）规则就该重新
  // 说话，否则悬浮/按下/选中全都改不动 boot 时已有的值。拍平本身留着——布局后端与绘制器
  // 的兜底还在直接读 node.style。
  const ruleKeys = new Set();
  const write = (key, value, fromRule) => {
    node.style[key] = value;
    if (fromRule) ruleKeys.add(key); else ruleKeys.delete(key);
  };
  // The UA sheet comes first so every author declaration overrides it.
  for (const [key, value] of Object.entries(uaStyleFor(node.tagName, node.attrs))) write(key, value, true);
  const lateImportant = [];
  // `[hidden] { display: none }` 不能拍平进 node.style：这份基线在运行时被当成内联
  // 声明（resolveComputedStyle 里最后叠加），取消隐藏后 rule 不再匹配，但内联的
  // display:none 再也撤不掉 —— 羊了个羊的 HUD/卡槽整层就是这么丢的。隐藏本身已经由
  // node.hidden（visible/painted/布局）负责，这里只丢掉这一条 display。
  const hiddenAtBoot = Object.prototype.hasOwnProperty.call(node.attrs, 'hidden');
  const isHiddenRule = (selector) => hiddenAtBoot && /\[hidden\]/.test(String(selector || ''));
  const writeRuleStyle = (rule) => {
    const skipDisplay = isHiddenRule(rule.selector);
    for (const [key, value] of Object.entries(rule.style)) {
      if (skipDisplay && key === 'display') continue;
      write(key, value, true);
    }
  };
  for (const rule of context.rules) {
    if (!rule.style) continue;
    if (rule.media && !ruleMediaMatches(rule)) continue;
    if (!matches(node, rule.selector)) continue;
    if (rule.important) { lateImportant.push(rule); continue; }
    writeRuleStyle(rule);
  }
  // 作者内联（HTML 上的 style 属性）是真的内联：必须压过任何规则，包括 hover。
  for (const [key, value] of Object.entries(data.style || {})) write(key, value, false);
  for (const rule of lateImportant) writeRuleStyle(rule);
  node._bootRuleKeys = ruleKeys;
}

function textForWhiteSpace(folded, source, keyword) {
  if (keyword === 'pre' || keyword === 'pre-wrap' || keyword === 'break-spaces') return String(source);
  // pre-line keeps newlines but still collapses the other white space runs.
  if (keyword === 'pre-line') return String(source).replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n');
  return folded;
}

/**
 * Resolve the untouched whitespace runs after the whole tree exists.
 *
 * Doing this while buildNode appends children used to call layoutStyleOf(parent)
 * for every text node, and each sibling append invalidated the parent/ancestors
 * again — rebuilding the same cascades many times during boot. One post-build
 * pass resolves each parent once and the computed styles stay cached for layout.
 */
function resolveRawText(node) {
  if (!node) return;
  if (node.nodeType === 3) {
    const raw = node._rawText;
    if (raw != null && raw !== node._text) {
      let keyword = 'normal';
      try {
        if (node.parentElement) keyword = String(layoutStyleOf(node.parentElement).whiteSpace || 'normal').trim().toLowerCase();
      } catch {
        keyword = 'normal';
      }
      node._text = textForWhiteSpace(node._text, raw, keyword);
    }
    node._rawText = null;
    return;
  }
  for (const child of node._children || []) resolveRawText(child);
}

function buildNode(data, context, parent = null) {
  if (!data) return null;
  const tag = String(data.tag || 'div');
  const classes = Array.isArray(data.classes) ? data.classes : [];
  const classText = classes.join(' ');

  if (tag === '#text') {
    const node = new UINode('#text');
    node._text = data.text ?? '';
    if (data.raw != null) node._rawText = String(data.raw);
    if (parent) parent.appendChild(node);
    // 文本节点不参与级联，颜色/字号由父节点继承（C 负责）。
    return node;
  }

  const attrs = { ...(data.attrs || {}) };
  if (data.id) attrs.id = data.id;
  if (classText) attrs.class = classText;

  let node;
  if (tag.toLowerCase() === 'canvas') {
    node = context.canvasFactory(context.platform, attrs);
    if (!node || typeof node.appendChild !== 'function') {
      throw new Error('[boot] createCanvasNode(platform, attrs) 必须返回 UINode 兼容的 canvas 节点');
    }
    context.canvasNodes.push(node);
  } else {
    node = new UINode(tag, { attrs });
  }

  if (data.id) node.id = data.id;
  if (classText) node.className = classText;
  if (Object.prototype.hasOwnProperty.call(attrs, 'hidden')) node.hidden = true;

  // 先接到父节点，后代选择器才能在递归子节点时看到完整祖先链。
  if (parent) parent.appendChild(node);

  applyBaselineStyle(node, data, context);

  // `data` is a compiled JSON node: its key is `children`, not the live array.
  for (const child of data.children || []) buildNode(child, context, node);

  // Adjacent text runs are one inline run in CSS. Keeping them as separate
  // nodes would lay each one over the whole content box and paint on top of
  // each other, so merge them and drop source-formatting whitespace.
  if (node._children.length) {
    const merged = [];
    for (const child of node._children) {
      const last = merged[merged.length - 1];
      if (child.nodeType === 3 && last && last.nodeType === 3) {
        const folded = String(last._text) + String(child._text);
        if (last._rawText != null || child._rawText != null) {
          last._rawText = String(last._rawText != null ? last._rawText : last._text)
            + String(child._rawText != null ? child._rawText : child._text);
        }
        last._text = folded;
        continue;
      }
      merged.push(child);
    }
    node._children.length = 0;
    for (const child of merged) {
      child.parentElement = node;
      node._children.push(child);
    }
  }
  return node;
}

/**
 * 用编译产物启动运行时。
 *
 * @param {{
 *   platform: any,
 *   compiled: any,
 *   host?: 'auto'|'canvas2d'|'webgl',
 *   installGlobals?: boolean,
 *   createCanvasNode?: (platform:any, attrs:object) => any
 * }} options
 * @returns {{ root: any, dom: any, rules: any[], canvasNodes: any[], canvasFactorySource: string }}
 */
export function boot(options = {}) {
  const { platform, compiled } = options;
  if (!platform) throw new Error('[boot] platform is required');
  if (!compiled || !compiled.root) throw new Error('[boot] compiled.root is required');

  // `line-height: normal` needs the strut of the fonts a run really uses, and
  // canvas cannot report the fallback font's metrics. A browser host can measure
  // it in the real document; without that capability the layout keeps the
  // primary font's strut.
  setFontLineHeightProvider(
    typeof platform.fontLineHeight === 'function'
      ? (font, sample) => platform.fontLineHeight(font, sample)
      : null
  );

  // 媒体查询按**实时视口**求值：初始环境取调用方传入的视口（页面启动时是实时窗口），
  // 否则取平台系统信息，最后退回编译产物里的 viewport（无 window 的小游戏兜底）。
  const platformInfo = typeof platform.getSystemInfoSync === 'function' ? (platform.getSystemInfoSync() || {}) : {};
  const suppliedViewport = options.viewport || null;
  const viewport = {
    width: Number(suppliedViewport && suppliedViewport.width != null ? suppliedViewport.width
      : (platformInfo.windowWidth ?? platformInfo.screenWidth ?? (compiled.viewport && compiled.viewport.width))) || 0,
    height: Number(suppliedViewport && suppliedViewport.height != null ? suppliedViewport.height
      : (platformInfo.windowHeight ?? platformInfo.screenHeight ?? (compiled.viewport && compiled.viewport.height))) || 0
  };
  let reducedMotion = typeof options.reducedMotion === 'boolean' ? options.reducedMotion : null;
  let colorScheme = options.colorScheme || null;
  try {
    const matchMedia = typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia.bind(globalThis) : null;
    if (matchMedia) {
      if (reducedMotion == null) reducedMotion = !!matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (colorScheme == null) colorScheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    }
  } catch { /* 无 matchMedia 的宿主按默认值 */ }
  const mediaEnv = {
    reducedMotion: reducedMotion === true,
    colorScheme: colorScheme || 'light',
    pointerCoarse: platformInfo.pointerCoarse === true,
    devicePixelRatio: Number(platformInfo.pixelRatio) || 1
  };
  setMediaEnvironment(viewport, mediaEnv);

  const rules = sortRules(compiled.rules || []);
  // Layout resolves computed styles against this cascade; runtime-created nodes
  // need it just as much as the ones booted here.
  setActiveRules(rules);
  // ::before / ::after become real child boxes during layout; the rules come
  // from the same compile pass as the cascade.
  setActivePseudoRules(compiled.pseudoRules || []);
  // Custom properties declared more than once stay var() and are resolved per
  // element; the :root values are their defaults. Root variables must be in the
  // defaults too: an element var like --fill: var(--accent) recurses into it,
  // and without --accent in scope the substitution collapses to '' (transparent).
  setActiveVariables({ ...(compiled.variables || {}), ...(compiled.dynamicVariables || {}) });
  // CSS @keyframes have no consumer unless the runtime receives them. The
  // animation module resolves animation-name against this map.
  setActiveKeyframes(compiled.keyframes || {});
  const canvasFactory = options.createCanvasNode || domCanvasFactory || createPolyfillCanvasNode;
  const context = { platform, rules, canvasFactory, canvasNodes: [] };

  const root = buildNode(compiled.root, context);
  resolveRawText(root);
  const dom = installDomShim(platform, root, {
    installGlobals: options.installGlobals !== false,
    rules,
    variables: compiled.variables || {},
    pseudoRules: compiled.pseudoRules || [],
    viewport,
    reducedMotion: mediaEnv.reducedMotion,
    colorScheme: mediaEnv.colorScheme
  });

  return {
    root,
    dom,
    rules,
    canvasNodes: context.canvasNodes,
    canvasFactorySource: options.createCanvasNode ? 'injected' : domCanvasSource
  };
}

export default boot;
