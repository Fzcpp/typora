/**
 * Live Self-Warm：加载幕内真实 DOM 自采样预热（唯一预热路径，不读任何外部清单）。
 *
 * 时机：startTypora 在首屏脚本执行完、真实布局已排、字体就绪、loading 幕尚未撤除时
 * 调用 prewarmController.start() 并 await 其终态，幕撤除门禁在预热结束后才放行。
 * 只读收集真实根 UINode 树里非空白文本与计算样式（compactStyle → cssStyleOf 与 P1 同款），
 * 按「紧凑样式键 + text」去重，上限 512 条文本计划；再对每个去重样式补充固定数值短样本，
 * 额外总量上限 256 条；随后按图集水位线 warmGlyphs 暖字形并 kickPrograms 暖 GL program。
 * 开关：__typoraDisablePrewarm === true 完全关闭（合并前 A/B 基线对照臂）；
 *       __typoraPrewarmBudgetMs（web/wx 默认 1200ms）、__typoraPrewarmChunkMs（默认 4ms，1..8）、
 *       __typoraPrewarmMaxGlyphCells（默认 3200）、__typoraPrewarmWarmAdvances（默认开）、
 *       __typoraPrewarmProgress（函数或对象）。
 */

import { compactStyle } from '../layout/rust-backend.js';
import { styleCompactKeyOf, viewportBitsOf } from '../layout/text-registry.js';
import { cssStyleOf } from './css.js';

export const PREWARM_SAMPLE_LIMITS = Object.freeze({
  maxTextItems: 512,
  maxNumericItems: 256,
  maxCharsPerStyle: 160,
});

// 每去重样式补充的少量通用数值短样本：合并数字串一次暖全部 0-9 advances/字形，再加计时/百分比/比值分隔符。
export const PREWARM_NUMERIC_SAMPLES = Object.freeze(['0123456789', '00:00', '100%', '1/1']);

const PREWARM_DEFAULT_BUDGET_MS = 1200; // web 与 wx 统一 1200ms：幕内预热、有预算硬顶，超预算完成当前小项即收尾

const nowMs = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now());
const round3 = (v) => Math.round(v * 1000) / 1000;

function nonNegativeCap(raw, fallback, ceiling) {
  if (raw == null || raw === '') return Math.min(ceiling, fallback);
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(ceiling, Math.floor(n)) : Math.min(ceiling, fallback);
}

function nodeTextOf(node) {
  if (!node) return '';
  if (node.nodeType === 3 || node.tag === '#text') {
    return String(node.text != null ? node.text : (node.textContent != null ? node.textContent : node.nodeValue || ''));
  }
  const kids = node.childNodes || node._children || node.children || [];
  let text = '';
  for (const child of kids) {
    if (child && (child.nodeType === 3 || child.tag === '#text')) {
      text += String(child.text != null ? child.text : (child.textContent != null ? child.textContent : child.nodeValue || ''));
    }
  }
  if (!text.trim() && typeof node.text === 'string') text = node.text;
  return text;
}

function elementChildrenOf(node) {
  const raw = node._children || node.children || [];
  const out = [];
  for (const child of raw) {
    if (!child) continue;
    if (child.nodeType && child.nodeType !== 1) continue;
    out.push(child);
  }
  return out;
}

function defaultStyleOf(node) {
  return (node && (node._computed || node.style)) || {};
}

/**
 * 只读采样真实 DOM 树：不写任何节点属性/样式、不派发事件、不触发 layout。
 * 返回 { items, textPairCount, numericCount, glyphCount, uniqueStyleCount, sampledPairCount }。
 */
export function collectLiveSelfWarmSamples(root, options = {}) {
  const maxTextItems = nonNegativeCap(options.maxItems, PREWARM_SAMPLE_LIMITS.maxTextItems, PREWARM_SAMPLE_LIMITS.maxTextItems);
  const maxNumericItems = nonNegativeCap(options.maxExtraItems, PREWARM_SAMPLE_LIMITS.maxNumericItems, PREWARM_SAMPLE_LIMITS.maxNumericItems);
  const styleOf = typeof options.styleOf === 'function' ? options.styleOf : defaultStyleOf;
  const fontPxOf = typeof options.fontPxOf === 'function' ? options.fontPxOf : null;
  const glyphStyleOf = typeof options.glyphStyleOf === 'function' ? options.glyphStyleOf : null;
  const viewport = options.viewport || { width: 0, height: 0 };
  const rootFontSize = () => {
    const raw = typeof options.rootFontSize === 'function' ? options.rootFontSize() : options.rootFontSize;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 16;
  };
  const rootPx = rootFontSize();
  const excludeFn = typeof options.excludeNode === 'function' ? options.excludeNode : (options.excludeNode ? (n) => n === options.excludeNode : null);

  const seenPairs = new Set();
  const styleMap = new Map(); // styleKey -> { styleKey, css, glyphCss, styleRef }
  const orderedCandidates = []; // { styleKey, text }

  // 显式节点栈做前序 DFS（反序压栈子节点，pop 时严格按文档序处理）
  const stack = root ? [root] : [];
  while (stack.length) {
    const node = stack.pop();
    if (!node) continue;
    if (excludeFn && excludeFn(node)) continue;
    const rawStyle = styleOf(node) || {};
    const display = String(rawStyle.display || '').trim().toLowerCase();
    if (display === 'none') continue; // 隐藏子树不进首屏采样，子节点也不入栈

    const text = nodeTextOf(node).trim();
    if (text) {
      const parentNode = node.parentElement || node.parent || null;
      const parentFontPx = fontPxOf && parentNode
        ? Number(fontPxOf(parentNode)) || rootPx
        : (Number.parseFloat(String((parentNode ? styleOf(parentNode) : rawStyle)?.fontSize)) || rootPx);
      const compact = compactStyle(rawStyle, viewport, parentFontPx, rootPx);
      const css = cssStyleOf(compact);
      const styleKey = styleCompactKeyOf(css);
      if (!styleMap.has(styleKey)) {
        let glyphCss = css;
        if (glyphStyleOf) {
          try { glyphCss = glyphStyleOf(node) || css; } catch { glyphCss = css; }
        }
        styleMap.set(styleKey, { styleKey, css, glyphCss });
      }
      const pairKey = styleKey + '\u0000' + text;
      if (!seenPairs.has(pairKey)) {
        seenPairs.add(pairKey);
        orderedCandidates.push({ styleKey, text });
      }
    }

    const kids = elementChildrenOf(node);
    for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
  }

  const textItems = [];
  for (const cand of orderedCandidates) {
    if (textItems.length >= maxTextItems) break;
    textItems.push({
      type: 'measure', stage: 'P1', role: 'text',
      styleKey: cand.styleKey, styleRef: cand.styleKey, text: cand.text,
      css: styleMap.get(cand.styleKey).css, glyphCss: styleMap.get(cand.styleKey).glyphCss,
    });
  }

  // 通用数值短样本：每个去重样式补极少量固定样本，额外总量硬顶 maxNumericItems（默认 256）
  const numericItems = [];
  if (maxNumericItems > 0) {
    outer: for (const st of styleMap.values()) {
      for (const sample of PREWARM_NUMERIC_SAMPLES) {
        const pairKey = st.styleKey + '\u0000' + sample;
        if (seenPairs.has(pairKey)) continue;
        seenPairs.add(pairKey);
        numericItems.push({
          type: 'measure', stage: 'P1', role: 'numeric',
          styleKey: st.styleKey, styleRef: st.styleKey, text: sample,
          css: st.css, glyphCss: st.glyphCss,
        });
        if (numericItems.length >= maxNumericItems) break outer;
      }
    }
  }

  const measureItems = [...textItems, ...numericItems];
  // 字形预热按去重样式汇总本次实际预热的字符集（去重字符，限长防爆）
  const charsByStyle = new Map();
  for (const it of measureItems) {
    let rec = charsByStyle.get(it.styleKey);
    if (!rec) { rec = { glyphCss: it.glyphCss, chars: new Set() }; charsByStyle.set(it.styleKey, rec); }
    for (const ch of Array.from(it.text)) {
      if (rec.chars.size >= PREWARM_SAMPLE_LIMITS.maxCharsPerStyle) break;
      if (ch.trim()) rec.chars.add(ch);
    }
  }
  const glyphItems = [];
  for (const [styleKey, rec] of charsByStyle) {
    const text = Array.from(rec.chars).join('');
    if (text) glyphItems.push({ type: 'glyph', stage: 'P2', styleKey, styleRef: styleKey, text, glyphCss: rec.glyphCss });
  }
  glyphItems.push({ type: 'programs', stage: 'P4', text: '', styleKey: '' });

  return {
    items: [...measureItems, ...glyphItems],
    textPairCount: textItems.length,
    numericCount: numericItems.length,
    glyphCount: glyphItems.length - 1,
    uniqueStyleCount: styleMap.size,
    sampledPairCount: orderedCandidates.length,
  };
}

function defaultFontsReady() {
  try {
    const fonts = typeof document !== 'undefined' ? document.fonts : null;
    return !fonts || fonts.status === 'loaded';
  } catch { return true; }
}

/**
 * @param {object} options
 * @param {object} options.root 真实首屏 UINode 根节点（只读）
 * @param {Function} [options.styleOf] 计算样式读取（默认 node._computed || node.style）
 * @param {Function} [options.fontPxOf] 节点 px 字号读取（用于父字号 em 折算）
 * @param {Function} [options.glyphStyleOf] 字形样式口径（运行期 sceneRenderStyleOf 同源）
 * @param {Function} [options.excludeNode] 排除某子树（如品牌 loading 幕自身节点）
 * @param {{width:number,height:number}} [options.viewport]
 * @param {string} [options.platformName]
 * @param {object} [options.measure] 文字度量对象（preloadRuns/preloadGlyphAdvances/fontSignatureOf 复用）
 * @param {Function} [options.measureFn] (cssStyle, text, node) => metrics（css 已完成 cssStyleOf）
 * @param {Function} [options.advancesFn] (cssStyle, text, node) => advances
 * @param {{warmGlyphs?:Function,atlasUsage?:Function}} [options.scene]
 * @param {Function} [options.kickPrograms] 暖 GL shader program
 * @param {Function} [options.isStopped] 代次/停止检查
 * @param {object} [options.bootToken] 同代 token（.stopped 置位即中止）
 * @param {Function} [options.fontsReady] 字体是否 ready
 * @param {object} [options.v2Adapter] 仅沿用 P1 onTextMetric（内部走 textRegistry.preload）
 */
export function createPrewarm(options = {}) {
  const state = {
    status: 'idle',
    stage: null,
    completed: 0,
    total: 0,
    elapsedMs: 0,
    prewarmMs: 0,
    budgetMs: 0,
    budgetTier: '',
    chunkMs: 0,
    skipped: [],
    skipReasons: {},
    errors: [],
    budgetExceeded: false,
    abortedByInput: false,
    abortedReason: '',
    slices: 0,
    activeMs: 0,
    maxSliceMs: 0,
    textEntries: 0,
    numericSamples: 0,
    uniqueStyleCount: 0,
    sampledPairCount: 0,
    textMeasured: 0,
    advancesWarmed: 0,
    measureMs: 0,
    advancesMs: 0,
    runPreloaded: 0,
    glyphAdvancesPreloaded: 0,
    preloadAdvanceMs: 0,
    glyphEntries: 0,
    glyphCalls: 0,
    glyphPrepared: 0,
    glyphMs: 0,
    glProgramsWarmed: 0,
    programsKickCalls: 0,
    cellsBefore: 0,
    cellsAfter: 0,
    atlasUsageBefore: null,
    atlasUsageAfter: null,
    atlasFillStopped: false,
    atlasOverflowSeen: false,
    startedAt: 0,
    endedAt: 0,
    stageMs: {},
    mode: 'live-self-warm',
  };
  try { globalThis.__typoraPrewarmState = state; } catch { /* 只读全局忽略 */ }

  const platformName = String(options.platformName || 'web');
  const isWx = platformName === 'wx';
  const isStopped = () => {
    try { if (typeof options.isStopped === 'function' && options.isStopped()) return true; } catch { return true; }
    try { if (options.bootToken && options.bootToken.stopped === true) return true; } catch { /* ignore */ }
    return false;
  };
  const fontsReady = () => {
    try { return typeof options.fontsReady === 'function' ? options.fontsReady() !== false : defaultFontsReady(); }
    catch { return true; }
  };

  let plan = [];
  let cursor = 0;
  let timerHandle = null;
  let started = false;
  let finished = false;
  let startedAt = 0;
  const glyphAdvancesDone = new Set();
  let resolveDone;
  const donePromise = new Promise((resolve) => { resolveDone = resolve; });

  const emitProgress = () => {
    try {
      const cb = globalThis.__typoraPrewarmProgress;
      if (typeof cb === 'function') cb(state);
      else if (cb && typeof cb === 'object') {
        cb.status = state.status; cb.stage = state.stage; cb.completed = state.completed; cb.total = state.total;
        cb.elapsedMs = state.elapsedMs; cb.skipped = state.skipped; cb.errors = state.errors;
      }
    } catch { /* 进度回调异常不阻断 */ }
  };
  const recordSkip = (stage, reason) => {
    if (!state.skipped.includes(stage)) state.skipped.push(stage);
    state.skipReasons[stage] = String(reason || '');
  };
  const recordError = (e) => {
    if (state.errors.length < 30) state.errors.push(String(e && e.message ? e.message : e));
  };
  const clearSchedule = () => {
    if (timerHandle != null) { try { clearTimeout(timerHandle); } catch { /* ignore */ } timerHandle = null; }
  };
  const refreshAtlasState = () => {
    try {
      const usage = options.scene && typeof options.scene.atlasUsage === 'function' ? options.scene.atlasUsage() : null;
      if (usage && typeof usage === 'object') {
        state.atlasUsageAfter = JSON.parse(JSON.stringify(usage));
        if (typeof usage.size === 'number') state.cellsAfter = usage.size;
        if (Number(usage.overflow) > 0) state.atlasOverflowSeen = true;
      }
    } catch { /* ignore */ }
  };

  const finish = (status, reason) => {
    if (finished) return;
    finished = true;
    clearSchedule();
    const now = nowMs();
    if (started) {
      state.elapsedMs = round3(now - startedAt);
      state.prewarmMs = state.elapsedMs;
    }
    state.endedAt = now;
    state.status = status;
    if (reason) state.abortedReason = state.abortedReason || String(reason);
    state.stage = null;
    refreshAtlasState();
    emitProgress();
    resolveDone(state);
  };

  const abort = (reason = 'aborted') => {
    if (finished) return;
    if (!started) { cancelBeforeStart(reason); return; }
    const stageAtAbort = state.stage;
    if (stageAtAbort) recordSkip(stageAtAbort, reason);
    state.abortedReason = String(reason || 'aborted');
    finish('aborted', reason || 'aborted');
  };
  const cancelBeforeStart = (reason = 'cancelled') => {
    if (finished) return;
    startedAt = startedAt || nowMs();
    started = true;
    state.abortedReason = String(reason || 'aborted');
    if (reason === 'input') state.abortedByInput = true;
    recordSkip('P1', reason || 'aborted');
    finish('aborted', reason || 'aborted');
  };
  const dispose = (reason = 'disposed') => {
    if (finished) { clearSchedule(); return; }
    abort(reason || 'disposed');
  };

  const scheduleNext = () => {
    clearSchedule();
    timerHandle = setTimeout(() => { timerHandle = null; runSlice(); }, 0);
  };

  const doMeasure = (css, text) => {
    if (typeof options.measureFn === 'function') return options.measureFn(css, text, null);
    if (options.measure && typeof options.measure.measure === 'function') return options.measure.measure(css, text, null);
    return null;
  };
  const doAdvances = (css, text) => {
    if (typeof options.advancesFn === 'function') return options.advancesFn(css, text, null);
    if (options.measure && typeof options.measure.advances === 'function') return options.measure.advances(css, text, null);
    return null;
  };

  const measureItem = (item) => {
    const mStart = nowMs();
    const metrics = doMeasure(item.css, item.text);
    state.textMeasured += 1;
    let adv = null;
    if (globalThis.__typoraPrewarmWarmAdvances !== false && item.text.trim()) {
      const aStart = nowMs();
      try { adv = doAdvances(item.css, item.text); state.advancesWarmed += 1; } catch { /* advances 单项失败不挡 */ }
      state.advancesMs = round3(state.advancesMs + (nowMs() - aStart));
    }
    const measure = options.measure;
    if (measure && typeof measure.preloadRuns === 'function') {
      const pStart = nowMs();
      try {
        const res = measure.preloadRuns([{ style: item.css, text: item.text, kind: item.role === 'numeric' ? 'dynamic' : 'text', role: '' }]);
        if (res && typeof res === 'object') state.runPreloaded += Number(res.runWarmed) || 0;
      } catch { /* 忽略 */ }
      state.preloadAdvanceMs = round3(state.preloadAdvanceMs + (nowMs() - pStart));
    }
    if (measure && typeof measure.preloadGlyphAdvances === 'function' && !glyphAdvancesDone.has(item.styleKey)) {
      glyphAdvancesDone.add(item.styleKey);
      // 用本样式预热项字符集预喂 glyph advances（在 slice 结束或当前项已含文本字符）
      const chars = item.text;
      try {
        const gres = measure.preloadGlyphAdvances([{ styleCss: item.css, text: chars }]);
        if (gres && typeof gres === 'object') {
          const count = Number.isFinite(Number(gres.chars)) ? Number(gres.chars) : (Number(gres.cached) || 0) + (Number(gres.measured) || 0);
          state.glyphAdvancesPreloaded += count;
        }
      } catch { /* 忽略 */ }
    }
    const adapter = options.v2Adapter;
    if (adapter && typeof adapter === 'object' && typeof adapter.onTextMetric === 'function') {
      try {
        const record = { styleRef: item.styleKey, text: item.text, metrics, advances: adv };
        record.styleCompactKey = styleCompactKeyOf(item.css);
        record.viewportBits = viewportBitsOf(options.viewport || { width: 0, height: 0 });
        if (measure && typeof measure.fontSignatureOf === 'function') {
          const sig = measure.fontSignatureOf(item.css);
          if (sig) { record.fontSigId = sig.id; record.fontSigKey = sig.key; record.variant = sig.variant; record.metricsRev = sig.metricsRev; }
        }
        adapter.onTextMetric(record);
      } catch { /* textRegistry.preload 失败不阻断 */ }
    }
    state.measureMs = round3(state.measureMs + (nowMs() - mStart));
  };

  const glyphItem = (item) => {
    if (state.atlasFillStopped) return;
    if (!options.scene || typeof options.scene.warmGlyphs !== 'function') { recordSkip('P2', 'no-scene-hook'); state.atlasFillStopped = true; return; }
    const maxCells = Math.max(256, Number(globalThis.__typoraPrewarmMaxGlyphCells) || 3200);
    let usage = null;
    try { usage = typeof options.scene.atlasUsage === 'function' ? options.scene.atlasUsage() : null; } catch { usage = null; }
    const fillRatio = Math.min(0.95, Math.max(0.3, Number(globalThis.__typoraPrewarmMaxAtlasFill) || 0.83));
    const pageHeight = usage && Number(usage.page) > 0 ? Number(usage.page) : 1024;
    const usedHeight = usage && Number(usage.usedHeight) > 0 ? Number(usage.usedHeight) : 0;
    const overflow = usage ? Number(usage.overflow) || 0 : 0;
    if (overflow > 0 || usedHeight >= pageHeight * fillRatio || (usage && typeof usage.size === 'number' && usage.size >= maxCells)) {
      state.atlasFillStopped = true;
      recordSkip('P2', overflow > 0 ? 'atlas-overflow' : 'atlas-fill');
      return;
    }
    const gStart = nowMs();
    const prepared = options.scene.warmGlyphs([{ style: item.glyphCss, text: item.text }]);
    state.glyphCalls += 1;
    state.glyphPrepared += Number(prepared) || 0;
    state.glyphMs = round3(state.glyphMs + (nowMs() - gStart));
  };

  const runItem = (item) => {
    if (item.type === 'measure') { measureItem(item); return; }
    if (item.type === 'glyph') { glyphItem(item); return; }
    if (item.type === 'programs') {
      if (typeof options.kickPrograms === 'function') {
        const res = options.kickPrograms();
        state.programsKickCalls += 1;
        state.glProgramsWarmed = res && Array.isArray(res.programs) && res.programs.length ? res.programs.length : Math.max(1, state.glProgramsWarmed);
      }
    }
  };

  const runSlice = () => {
    if (finished) return;
    if (isStopped()) { abort('disposed'); return; }
    const sliceStart = nowMs();
    try {
      while (cursor < plan.length) {
        if (finished) return;
        if (nowMs() - startedAt >= state.budgetMs) {
          state.budgetExceeded = true;
          const remaining = new Set();
          for (let i = cursor; i < plan.length; i += 1) if (plan[i] && plan[i].stage) remaining.add(plan[i].stage);
          for (const st of remaining) recordSkip(st, 'budget');
          finish('done', 'budget');
          return;
        }
        if (isStopped()) { abort('disposed'); return; }
        const item = plan[cursor];
        state.stage = item.stage;
        const st = item.stage;
        const t0 = nowMs();
        try { runItem(item); } catch (e) { recordError(e); }
        if (finished) return;
        const dt = nowMs() - t0;
        state.stageMs[st] = round3((state.stageMs[st] || 0) + dt);
        cursor += 1;
        state.completed += 1;
        if (nowMs() - sliceStart >= state.chunkMs) break;
      }
      if (cursor >= plan.length) { finish('done'); return; }
      const now = nowMs();
      state.slices += 1;
      const dur = round3(now - sliceStart);
      state.activeMs = round3(state.activeMs + dur);
      if (dur > state.maxSliceMs) state.maxSliceMs = dur;
      state.elapsedMs = round3(now - startedAt);
      if (state.stage === 'P2' || state.atlasFillStopped) refreshAtlasState();
      emitProgress();
      scheduleNext();
    } catch (e) {
      recordError(e);
      finish('error', 'exception');
    }
  };

  const start = () => {
    if (started) return donePromise;
    if (globalThis.__typoraDisablePrewarm === true) {
      state.status = 'disabled';
      state.abortedReason = 'disabled';
      state.endedAt = nowMs();
      emitProgress();
      resolveDone(state);
      return donePromise;
    }
    started = true;
    startedAt = nowMs();
    state.startedAt = startedAt;
    state.status = 'running';
    state.stage = 'P0';
    const explicit = Number(globalThis.__typoraPrewarmBudgetMs);
    const hasExplicit = Number.isFinite(explicit) && explicit > 0;
    state.budgetMs = hasExplicit ? Math.max(1, explicit) : PREWARM_DEFAULT_BUDGET_MS;
    state.budgetTier = hasExplicit ? 'override' : (isWx ? 'wx' : 'web');
    state.chunkMs = Math.min(8, Math.max(1, Number(globalThis.__typoraPrewarmChunkMs) || 4));

    if (!fontsReady()) {
      recordSkip('P1', 'fonts-not-ready');
      finish('skipped', 'fonts-not-ready');
      return donePromise;
    }
    try {
      const usage = options.scene && typeof options.scene.atlasUsage === 'function' ? options.scene.atlasUsage() : null;
      state.atlasUsageBefore = usage && typeof usage === 'object' ? JSON.parse(JSON.stringify(usage)) : null;
      state.cellsBefore = usage && typeof usage.size === 'number' ? usage.size : 0;
      state.cellsAfter = state.cellsBefore;
      const sampled = collectLiveSelfWarmSamples(options.root || null, {
        styleOf: options.styleOf,
        fontPxOf: options.fontPxOf,
        glyphStyleOf: options.glyphStyleOf,
        excludeNode: options.excludeNode,
        viewport: options.viewport,
        rootFontSize: options.rootFontSize,
        maxItems: options.maxItems,
        maxExtraItems: options.maxExtraItems,
      });
      plan = sampled.items;
      state.total = plan.length;
      state.textEntries = sampled.textPairCount;
      state.numericSamples = sampled.numericCount;
      state.uniqueStyleCount = sampled.uniqueStyleCount;
      state.sampledPairCount = sampled.sampledPairCount;
      state.glyphEntries = sampled.glyphCount;
      state.stage = 'P1';
      emitProgress();
      if (!plan.length) { finish('done'); return donePromise; }
      scheduleNext();
    } catch (e) {
      recordError(e);
      finish('error', 'exception');
    }
    return donePromise;
  };

  return {
    state,
    start,
    abort,
    dispose,
    cancelBeforeStart,
    whenDone: () => donePromise,
  };
}

export default createPrewarm;
