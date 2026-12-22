/**
 * B15 切口①：加载期全量预热（manifest 唯一输入；只读，不改游戏状态、不重放点击）。
 *
 * 设计：.team/work/perf/B15-cut1-prewarm-design.md（Chief 拍板五项）+ B18 性能侧设计
 *       .team/work/perf/B18-kernel-v2-perf-design.md（14:52 版 §2.4/§4）。
 * 现状（v1 路径，默认 v1）：
 *   P0 manifest 解析 → P1 文本度量/探针/advances 缓存 → P2 字形图集 prepare →
 *   P3 合成 layout 请求跑一次内核（JIT 热身；不触碰活树/画面）→ P4 GL program kick。
 * 预留 v2 接口钩子（Step2b 切换时平移）：
 *   - FRAME_WARM_TEMPLATE=0x01 / FRAME_DISABLE_TEMPLATE=0x02 / Op 0x0D TemplateMark；
 *   - TextRegistry.preload / TextBatch：P1 的 measure 请求/结果通过 options.v2Adapter 钩子导出；
 *   - v2Adapter.warmTemplateState(state, entries) 由 Step2b 传入，存在时优先于 v1 P3。
 * 开关：__typoraDisablePrewarm === true 时完全关闭（boot 不创建/不调用本模块）；
 *       __typoraPrewarmBudgetMs（默认 web 2500 / wx 1200）、__typoraPrewarmChunkMs（1..8，默认 6）、
 *       __typoraPrewarmDisabledStages（如 ['P3','P4']）、__typoraPrewarmMaxGlyphCells（默认 3200）、
 *       __typoraPrewarmProgress（函数/对象）、__typoraPrewarmWarmAdvances（默认开；显式 false 关闭）。
 *
 * 量测覆盖（B18 量测审计切口2）：P1 默认同时预热非空白文本的 advances（含动态样本），
 * 并为 manifest 中全部 style 补一条空文本 measure 样本；manifest 空白文本（含合并空白）
 * 纳入 P1/P3；P3 合成树子项上限提高到 512（原 48），并纳入各状态命中的动态样式样本。
 */

import { buildRequest, compactStyle, resolveViewportUnits } from '../layout/rust-backend.js';
import { styleCompactKeyOf, viewportBitsOf, f32BitsOf } from '../layout/text-registry.js';
import { cssStyleOf } from './css.js';

export const PREWARM_MANIFEST_SCHEMA = 'b17-warm-manifest-v1';
export const PREWARM_V2 = Object.freeze({
  FRAME_WARM_TEMPLATE: 0x01,
  FRAME_DISABLE_TEMPLATE: 0x02,
  TEMPLATE_MARK_OP: 0x0D,
  RESERVED_OP: 0x0E,
});

const nowMs = () => (typeof performance !== 'undefined' && performance && typeof performance.now === 'function' ? performance.now() : Date.now());
const round3 = (v) => Math.round(v * 1000) / 1000;
const toArray = (v) => (Array.isArray(v) ? v : []);

// 预热预算分界：基础路径 web 2500ms / wx 1200ms 不变；只有完整303档（battle-clock 303 变体）web 路径用 5000ms。
// 显式 __typoraPrewarmBudgetMs 覆盖优先（测试/功能 pass），不得全局抬高预算掩盖基础路径回归。
const PREWARM_BUDGET_BASE_WEB_MS = 2500;
const PREWARM_BUDGET_FULL_WEB_MS = 5000;
const PREWARM_BUDGET_WX_MS = 1200;
const FULL_TIER_BATTLE_CLOCK_VARIANTS = 303;
// P3 变体 warm 单游标步进上限：分批/让出，避免 303+ 变体同步阻塞主线程；plan 条目数/763 口径不变。
const V2_P3_CURSOR_MAX_VARIANTS = 32;
const V2_P3_CURSOR_MAX_MS = 100;

const isFullTemplateTierManifest = (m) => {
  const states = m && Array.isArray(m.states) ? m.states : [];
  const battle = states.find((st) => st && st.id === 'battle');
  const classes = battle && battle.snapshot && battle.snapshot.templateVariants && Array.isArray(battle.snapshot.templateVariants.classes)
    ? battle.snapshot.templateVariants.classes : [];
  const clock = classes.find((cls) => cls && cls.id === 'battle-clock');
  return !!(clock && Array.isArray(clock.variants) && clock.variants.length === FULL_TIER_BATTLE_CLOCK_VARIANTS);
};

// 动态文本按 manifest role 取代表性样本（全量数字/计时组合在运行期仍有增量兜底）。
// 只对这些 (style,text) 做 measure 预热；字形则按下表字符集去重准备，避免每样式 30+ 条目的膨胀。
const DYNAMIC_ROLE_SAMPLES = {
  timer: ['2:59', '1:30', '0:09', '0:00'],
  'elixir-rate': ['×2', '×3'],
  'deck-count': ['7/8', '0/8'],
  'avg-cost': ['0.0', '3.4', '8.8'],
  'title-avg': ['0.0', '3.4', '8.8'],
  'collection-count': ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  'player-level': ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  'title-deck-count': ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  'elixir-count': ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10'],
  'phase-label': ['对战结束', '双倍圣水', '加时赛', '三倍圣水', '常规时间'],
  countdown: ['2', '开战!'],
};

const PAINT_KEYS = [
  'color', 'backgroundClip', 'background', 'backgroundImage', 'webkitTextFillColor', 'WebkitTextFillColor', 'textFillColor',
  'webkitTextStrokeWidth', 'WebkitTextStrokeWidth', 'webkitTextStrokeColor', 'WebkitTextStrokeColor',
  'textStroke', 'textShadow', 'textDecorationLine', 'textDecorationColor', 'textDecorationThickness',
  'textUnderlineOffset'
];

const STATE_PRIORITY = { title: 0, deck: 1, battle: 2, 'battle-pause': 3, 'battle-sample': 4 };
// P2 字形容量优先级：先 warm 首次切屏目标 deck/battle（title 字形在预热启动前已由活树渲染入图集）。
const GLYPH_STATE_PRIORITY = { deck: 0, battle: 1, 'battle-pause': 2, 'battle-sample': 3, help: 4, settings: 5, title: 9 };
const STAGE_ORDER = ['P1', 'P2', 'P3', 'P4'];
const COMPACT_GENERIC_KEYS = [
  'display', 'fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing',
  'fontVariantNumeric', 'fontFeatureSettings', 'fontKerning', 'textTransform', 'textAlign', 'whiteSpace',
  'width', 'height', 'marginTop', 'marginLeft', 'paddingTop', 'paddingLeft'
];

function orderedStatesOf(manifest) {
  return manifest.states.map((st, idx) => ({ st, idx, pri: st && Object.prototype.hasOwnProperty.call(STATE_PRIORITY, st.id) ? STATE_PRIORITY[st.id] : 90 }))
    .sort((a, b) => (a.pri - b.pri) || (a.idx - b.idx))
    .map((x) => x.st);
}

function normalizeManifest(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('manifest 不是对象');
  if (raw.schema !== PREWARM_MANIFEST_SCHEMA) throw new Error('unsupported manifest schema: ' + String(raw.schema));
  return {
    schema: raw.schema,
    game: String(raw.game || ''),
    generatedAt: raw.generatedAt || '',
    seed: raw.seed,
    viewports: toArray(raw.viewports),
    paths: toArray(raw.paths),
    styles: raw.styles && typeof raw.styles === 'object' ? raw.styles : {},
    states: toArray(raw.states),
    charsets: raw.charsets && typeof raw.charsets === 'object' ? raw.charsets : {},
    formats: toArray(raw.formats),
    dynamicStyles: toArray(raw.dynamicStyles).map(String),
    assets: raw.assets && typeof raw.assets === 'object' ? raw.assets : {},
    programs: toArray(raw.programs),
  };
}

function styleRefOfEntry(entry) {
  if (!entry) return '';
  return String(entry.styleRef != null ? entry.styleRef : (entry.style || ''));
}

function collectStyleRolesAndSamples(manifest) {
  const map = new Map();
  for (const st of manifest.states) {
    for (const e of toArray(st && st.texts)) {
      if (!e) continue;
      const ref = styleRefOfEntry(e);
      if (!ref) continue;
      let rec = map.get(ref);
      if (!rec) { rec = { roles: new Set(), samples: new Set() }; map.set(ref, rec); }
      if (e.role) rec.roles.add(String(e.role));
      if (e.sample != null) rec.samples.add(String(e.sample));
    }
  }
  return map;
}

function buildDynamicPlan(manifest, dynStyles, infoByStyle) {
  const map = new Map();
  for (const ref of dynStyles) {
    const info = infoByStyle.get(ref) || { roles: new Set(), samples: new Set() };
    const roles = Array.from(info.roles);
    const samples = new Set();
    let known = false;
    for (const role of roles) {
      if (Object.prototype.hasOwnProperty.call(DYNAMIC_ROLE_SAMPLES, role)) {
        known = true;
        for (const sample of DYNAMIC_ROLE_SAMPLES[role]) samples.add(sample);
      }
    }
    if (!known) {
      for (const sample of ['0', '1', '8', '10']) samples.add(sample);
    }
    map.set(ref, { samples: Array.from(samples) });
  }
  return map;
}

const MAX_SYNTHETIC_CHILDREN = 512;

function buildSyntheticLayoutTree(state, viewport, resolveRaw, styleForRef, extraEntries = []) {
  const texts = toArray(state && state.texts);
  const extras = toArray(extraEntries);
  if (!texts.length && !extras.length) return null;
  const seen = new Set();
  const children = [];
  for (const entry of [...texts, ...extras]) {
    if (!entry) continue;
    const text = String(entry.sample == null ? (entry.text == null ? '' : entry.text) : entry.sample);
    // 保留空白文本（整段空白也是运行期量测键）；仅跳过空串（空样本由 P1 直接预热）。
    if (!text) continue;
    const ref = styleRefOfEntry(entry);
    if (!ref) continue;
    const key = ref + '|' + text;
    if (seen.has(key)) continue;
    seen.add(key);
    const resolved = styleForRef(ref);
    const raw = resolveRaw(ref) || {};
    const compact = resolved && resolved.compact ? resolved.compact : raw;
    const style = {};
    for (const k of COMPACT_GENERIC_KEYS) if (compact && compact[k] != null) style[k] = compact[k];
    style.display = 'block';
    if (style.width == null) style.width = 'auto';
    if (style.height == null) style.height = 'auto';
    if (style.textAlign == null) style.textAlign = 'left';
    children.push({
      nodeType: 1,
      tagName: 'DIV',
      tag: 'div',
      style,
      children: [{ nodeType: 3, tag: '#text', text }],
    });
    if (children.length >= MAX_SYNTHETIC_CHILDREN) break;
  }
  if (!children.length) return null;
  return {
    nodeType: 1,
    tagName: 'DIV',
    tag: 'div',
    style: {
      display: 'block',
      width: String(viewport.width) + 'px',
      height: 'auto',
      marginTop: '0px', marginLeft: '0px', marginRight: '0px', marginBottom: '0px',
      paddingTop: '0px', paddingLeft: '0px', paddingRight: '0px', paddingBottom: '0px',
      fontFamily: 'sans-serif', fontSize: '16px', fontWeight: '400', fontStyle: 'normal',
      lineHeight: 'normal', color: '#000',
    },
    children,
  };
}

/**
 * @param {object} options
 * @param {string} options.manifestUrl
 * @param {Promise<string|null>} [options.manifestPromise]
 * @param {{width:number,height:number}} options.viewport
 * @param {string} [options.platformName]
 * @param {{measure:Function,advances:Function,prefetchProbes?:Function}} options.measure
 * @param {Function} options.measureFn  (style, text, node, options) => metrics（与 rust-backend 注入一致）
 * @param {Function} [options.advancesFn]
 * @param {{warmGlyphs?:Function,atlasUsage?:Function}} [options.scene]
 * @param {object} [options.renderer]
 * @param {Function} [options.kickPrograms]
 * @param {object} [options.kernel]
 * @param {object} [options.win]
 * @param {Function} [options.isStopped]
 * @param {object} [options.v2Adapter]
 */
export function createPrewarm(options = {}) {
  const rootFontPx = () => {
    const raw = options.rootFontSize;
    let value = raw;
    try { if (typeof raw === 'function') value = raw(options.viewport); } catch { value = null; }
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 16;
  };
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
    manifestSchema: '',
    manifestGame: '',
    manifestBytes: 0,
    p0FetchMs: 0,
    p0ParseMs: 0,
    p0PlanMs: 0,
    slices: 0,
    activeMs: 0,
    maxSliceMs: 0,
    prefetchCalls: 0,
    prefetchMs: 0,
    measureMs: 0,
    advancesWarmed: 0,
    advancesMs: 0,
    runPreloaded: 0,
    runHitsOnPreload: 0,
    glyphAdvancesPreloaded: 0,
    preloadAdvanceMs: 0,
    runCacheEntries: 0,
    glyphMs: 0,
    sliceLog: [],
    firstSliceAt: 0,
    lastScheduleAt: 0,
    timerKind: '',
    manifestStates: 0,
    textEntries: 0,
    dynamicStyles: 0,
    dynamicSamples: 0,
    emptySamples: 0,
    textMeasured: 0,
    glyphEntries: 0,
    glyphChars: 0,
    glyphPrepared: 0,
    layoutStatesWarmed: 0,
    glProgramsWarmed: 0,
    cellsBefore: 0,
    cellsAfter: 0,
    atlasUsageBefore: null,
    atlasUsageAfter: null,
    atlasFillStopped: false,
    atlasOverflowSeen: false,
    p2PreparedStyles: [],
    p2SkippedStyles: [],
    stageMs: {},
    v2: {
      interface: 'step2c-warm-template',
      frameFlags: { FRAME_WARM_TEMPLATE: PREWARM_V2.FRAME_WARM_TEMPLATE, FRAME_DISABLE_TEMPLATE: PREWARM_V2.FRAME_DISABLE_TEMPLATE },
      templateMarkOp: PREWARM_V2.TEMPLATE_MARK_OP,
      reservedOp: PREWARM_V2.RESERVED_OP,
      states: 0,
      templateWarmed: 0,
      templateSkipped: 0,
      templatePending: 0,
      templateEntries: 0,
      templateBytes: 0,
      templateHits: 0,
      templateMisses: 0,
      templateVariantsWarmed: 0,
      templateVariantsTotal: 0,
      templateVariantsSkipped: 0,
      templateCursorSteps: 0,
      templateCursorYields: 0,
      // P0② 新增只读观测计数（不改既有字段语义）：
      activeCursorCancelCount: 0,
      v2P3StepOverChunkCount: 0,
      v2P3MaxStepMs: 0,
      skippedReasons: {},
    },
  };
  globalThis.__typoraPrewarmState = state;

  let manifest = null;
  let plan = [];
  let cursor = 0;
  let activeV2Cursor = null;
  let startedAt = 0;
  let started = false;
  let stageStartedAt = 0;
  let currentStage = null;
  let idleHandle = null;
  let timerHandle = null;
  let listenersAttached = false;
  let finished = false;
  const styleCache = new Map();
  const p2PreparedSet = new Set();
  let infoByStyle = new Map();
  let dynamicPlan = new Map();
  let glyphAdvanceTextByStyle = new Map();
  const glyphAdvancePreloadedRefs = new Set();

  const platformName = String(options.platformName || 'web');
  const isWx = platformName === 'wx';
  const warmAdvances = globalThis.__typoraPrewarmWarmAdvances !== false;

  const collectDynamicEntriesForState = (st) => {
    const refs = new Set(toArray(st && st.texts).map(styleRefOfEntry));
    const extras = [];
    for (const [ref, dyn] of dynamicPlan) {
      if (!refs.has(ref)) continue;
      for (const sample of dyn.samples) extras.push({ styleRef: ref, sample });
    }
    return extras;
  };

  const emitProgress = () => {
    try {
      const cb = globalThis.__typoraPrewarmProgress;
      if (typeof cb === 'function') cb(state);
      else if (cb && typeof cb === 'object') {
        cb.status = state.status; cb.stage = state.stage; cb.completed = state.completed; cb.total = state.total;
        cb.elapsedMs = state.elapsedMs; cb.skipped = state.skipped; cb.errors = state.errors;
      }
    } catch { /* 进度回调失败不影响预热 */ }
  };

  const recordSkip = (stage, reason) => {
    if (!state.skipped.includes(stage)) state.skipped.push(stage);
    state.skipReasons[stage] = String(reason || '');
  };

  const winTarget = options.win || (typeof window !== 'undefined' ? window : null);
  const detachInput = () => {
    if (!listenersAttached || !winTarget) return;
    listenersAttached = false;
    try { winTarget.removeEventListener('pointerdown', onInput, true); } catch { /* ignore */ }
    try { winTarget.removeEventListener('keydown', onInput, true); } catch { /* ignore */ }
    try { winTarget.removeEventListener('touchstart', onInput, true); } catch { /* ignore */ }
  };
  const attachInput = () => {
    if (listenersAttached || !winTarget || typeof winTarget.addEventListener !== 'function') return;
    listenersAttached = true;
    try { winTarget.addEventListener('pointerdown', onInput, true); } catch { /* ignore */ }
    try { winTarget.addEventListener('keydown', onInput, true); } catch { /* ignore */ }
    try { winTarget.addEventListener('touchstart', onInput, true); } catch { /* ignore */ }
  };
  function onInput() {
    if (finished) return;
    state.abortedByInput = true;
    abort('input');
  }

  const clearSchedule = () => {
    if (idleHandle != null) {
      try {
        if (typeof cancelIdleCallback === 'function') cancelIdleCallback(idleHandle);
        else clearTimeout(idleHandle);
      } catch { /* ignore */ }
      idleHandle = null;
    }
    if (timerHandle != null) {
      try { clearTimeout(timerHandle); } catch { /* ignore */ }
      timerHandle = null;
    }
  };

  const finishStageTiming = () => {
    if (!currentStage) return;
    const elapsed = nowMs() - stageStartedAt;
    state.stageMs[currentStage] = round3((state.stageMs[currentStage] || 0) + elapsed);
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

  const cancelActiveV2Cursor = (reason) => {
    if (!activeV2Cursor) return;
    const entry = activeV2Cursor;
    activeV2Cursor = null;
    state.v2.activeCursorCancelCount += 1;
    try {
      if (entry.cursor && typeof entry.cursor.cancel === 'function') entry.cursor.cancel(reason);
    } catch { /* 取消回调异常不阻断清理 */ }
  };

  const finish = (status, reason) => {
    if (finished) return;
    finished = true;
    cancelActiveV2Cursor(reason || status || 'finish');
    clearSchedule();
    detachInput();
    finishStageTiming();
    const now = nowMs();
    state.endedAt = now;
    if (started) {
      state.elapsedMs = round3(now - startedAt);
      state.prewarmMs = state.elapsedMs;
    }
    state.status = status;
    if (reason) state.abortedReason = state.abortedReason || reason;
    state.stage = null;
    refreshAtlasState();
    emitProgress();
  };

  const cancelBeforeStart = (reason) => {
    if (finished) return;
    finished = true;
    cancelActiveV2Cursor(reason || 'cancelled');
    clearSchedule();
    detachInput();
    state.status = 'aborted';
    state.abortedReason = String(reason || 'aborted');
    if (reason === 'input') state.abortedByInput = true;
    state.elapsedMs = 0;
    state.prewarmMs = 0;
    for (const st of ['P0', 'P1', 'P2', 'P3', 'P4']) recordSkip(st, reason || 'aborted');
    state.stage = null;
    emitProgress();
  };

  const abort = (reason) => {
    if (finished) return;
    if (!started) { cancelBeforeStart(reason); return; }
    if (cursor < plan.length) {
      const remaining = new Set();
      for (let i = cursor; i < plan.length; i += 1) if (plan[i] && plan[i].stage) remaining.add(plan[i].stage);
      for (const st of remaining) recordSkip(st, reason || 'aborted');
    }
    state.abortedReason = String(reason || 'aborted');
    finish('aborted', reason || 'aborted');
  };

  const resolveRawStyle = (ref) => {
    const key = String(ref || '');
    if (manifest && manifest.styles && manifest.styles[key]) return manifest.styles[key];
    if (key && key.startsWith('{')) {
      try { return JSON.parse(key); } catch { return null; }
    }
    return null;
  };

  // 运行期 sceneStyleOf 解析字号：视口单位先解（resolveViewportUnits），em 按父字号、rem 按 16、百分比按父字号。
  const sceneFontPx = (style, parentPx) => {
    const raw = String(style && style.fontSize != null ? style.fontSize : '').trim();
    if (!raw) return parentPx;
    let px = Number.parseFloat(raw);
    if (/^-?[\d.]+em$/i.test(raw) && !/rem$/i.test(raw)) px = Number.parseFloat(raw) * parentPx;
    else if (/^-?[\d.]+%$/.test(raw)) px = (Number.parseFloat(raw) / 100) * parentPx;
    else if (/rem$/i.test(raw)) px = Number.parseFloat(raw) * rootFontPx();
    return Number.isFinite(px) && px > 0 ? px : parentPx;
  };
  const stylesFor = (ref) => {
    const styleKey = String(ref || '');
    const raw = resolveRawStyle(styleKey) || {};
    const parentRaw = raw.parentFontPx != null ? Number(raw.parentFontPx) : 16;
    const parentFontPx = Number.isFinite(parentRaw) && parentRaw > 0 ? parentRaw : 16;
    const rootPx = rootFontPx();
    // P0② 复合键：styleRef + 当前 viewport bits（P0① 合入后自动含 DPR）+ 根/父字号 f32 bits
    // + flex baseline 回退开关位。复合键保留跨上下文条目，pending replay 晚到时可按新上下文重建。
    const key = styleKey
      + '|' + viewportBitsOf(options.viewport)
      + '|' + f32BitsOf(rootPx)
      + '|' + f32BitsOf(parentFontPx)
      + '|' + (globalThis.__typoraDisableFlexBaselineAlign === true ? '1' : '0');
    let cached = styleCache.get(key);
    if (cached) return cached;
    const compact = compactStyle(raw, options.viewport, parentFontPx, rootPx);
    // P1 度量样式：与运行期 measure 回调一致（rust 布局 compactStyle → cssStyleOf）。
    const css = cssStyleOf(compact);
    // P2 字形样式：与运行期 sceneRenderStyleOf 一致 = cssStyleOf(buildSceneStyle(node))。
    // 顺序很关键：先对原始 computed 值 resolveViewportUnits（letterSpacing 的 em 按原始 rem 数值换算），
    // 再按视觉字号解析 fontSize 为 px，最后 cssStyleOf 规范化阴影/描边/背景。
    const glyphInput = { ...raw };
    delete glyphInput.parentFontPx;
    try { resolveViewportUnits(glyphInput, options.viewport, rootPx, parentFontPx); } catch { /* ignore */ }
    glyphInput.fontSize = sceneFontPx(glyphInput, parentFontPx) + 'px';
    for (const k of PAINT_KEYS) if (raw[k] != null) glyphInput[k] = raw[k];
    const glyph = cssStyleOf(glyphInput);
    if (glyph.color == null) glyph.color = '#000';
    cached = { raw, compact, css, glyph };
    styleCache.set(key, cached);
    return cached;
  };

  const buildPlan = () => {
    infoByStyle = collectStyleRolesAndSamples(manifest);
    const orderedStates = orderedStatesOf(manifest);
    const textMap = new Map();
    const glyphCharRank = new Map();
    const usedStyleRefs = new Set();
    const styleTextChars = new Map();
    const addStyleTextChars = (ref, text) => {
      if (!ref || !text) return;
      let set = styleTextChars.get(ref);
      if (!set) { set = new Set(); styleTextChars.set(ref, set); }
      for (const ch of Array.from(String(text))) if (ch && !/\s/.test(ch)) set.add(ch);
    };
    const addGlyphChars = (ref, text, rank) => {
      let map = glyphCharRank.get(ref);
      if (!map) { map = new Map(); glyphCharRank.set(ref, map); }
      for (const ch of Array.from(String(text == null ? '' : text))) {
        if (!ch || !ch.trim()) continue;
        const prev = map.get(ch);
        if (prev == null || rank < prev) map.set(ch, rank);
      }
    };
    for (const st of orderedStates) {
      const rank = st && Object.prototype.hasOwnProperty.call(GLYPH_STATE_PRIORITY, st.id) ? GLYPH_STATE_PRIORITY[st.id] : 90;
      for (const entry of toArray(st && st.texts)) {
        if (!entry) continue;
        const text = String(entry.sample == null ? '' : entry.sample);
        const styleRef = styleRefOfEntry(entry);
        if (!styleRef) continue;
        // P2 字形只预热运行期会实际绘制的文本（onScreen !== false，且跳过合并文本条目）。
        const joined = String(entry.role || '').endsWith(':joined');
        if (text.trim() && entry.onScreen !== false && !joined) addGlyphChars(styleRef, text, rank);
        const key = styleRef + '\u0000' + text;
        if (!usedStyleRefs.has(styleRef)) usedStyleRefs.add(styleRef);
        addStyleTextChars(styleRef, text);
        if (textMap.has(key)) continue;
        textMap.set(key, { styleRef, text, role: entry.role || '', onScreen: entry.onScreen !== false });
      }
    }
    const dynStyles = manifest.dynamicStyles.length
      ? manifest.dynamicStyles.slice()
      : Array.from(usedStyleRefs).filter((ref) => {
        const info = infoByStyle.get(ref);
        return info && Array.from(info.roles).some((role) => Object.prototype.hasOwnProperty.call(DYNAMIC_ROLE_SAMPLES, role));
      });
    dynamicPlan = buildDynamicPlan(manifest, dynStyles, infoByStyle);
    // 动态样本并入 P1（按 (styleRef,text) 去重；已有实际文本样本的跳过重复项）。
    const dynamicTextItems = [];
    for (const [ref, dyn] of dynamicPlan) {
      for (const sample of dyn.samples) {
        const key = ref + '\u0000' + sample;
        if (textMap.has(key)) continue;
        textMap.set(key, { styleRef: ref, text: sample, role: 'dynamic' });
        dynamicTextItems.push({ styleRef: ref, text: sample });
      }
    }
    state.textEntries = textMap.size - dynamicTextItems.length;
    state.dynamicStyles = dynStyles.length;
    state.dynamicSamples = dynamicTextItems.length;
    // 空文本样本：运行期无自身文本的元素会按该元素 styleRef 调 measure('', node)；
    // manifest 无对应文本条目，这里为全部已采集 styleRef 补一条空 measure（空白文本按原文预热）。
    const emptyItems = [];
    for (const ref of Object.keys(manifest.styles || {})) {
      const key = ref + '\u0000';
      if (textMap.has(key)) continue;
      textMap.set(key, { styleRef: ref, text: '', role: 'empty' });
      emptyItems.push(ref);
    }
    state.emptySamples = emptyItems.length;
    state.v2.states = manifest.states.length;

    // P1b 字符 advance 喂入目标：所有 states texts 字符 + manifest charsets（数字范围 '0-9' 展开）。
    const charsetChars = new Set();
    const charsetValueText = (value) => {
      if (value == null) return '';
      if (Array.isArray(value)) return value.map((item) => String(item == null ? '' : item)).join('');
      const text = String(value);
      const range = /^(\d)-(\d)$/.exec(text);
      if (range) {
        const start = range[1].charCodeAt(0);
        const end = range[2].charCodeAt(0);
        let expanded = '';
        if (end >= start && end - start <= 32) for (let cp = start; cp <= end; cp += 1) expanded += String.fromCharCode(cp);
        return expanded || text;
      }
      return text;
    };
    for (const key of ['digits', 'symbols', 'cjk', 'latin']) {
      const expanded = charsetValueText(manifest.charsets ? manifest.charsets[key] : null);
      for (const ch of Array.from(expanded)) if (ch && !/\s/.test(ch)) charsetChars.add(ch);
    }
    glyphAdvanceTextByStyle = new Map();
    glyphAdvancePreloadedRefs.clear();
    for (const [ref, set] of styleTextChars) glyphAdvanceTextByStyle.set(ref, Array.from(set).join(''));
    const charsetTargets = dynStyles.length ? dynStyles : Array.from(usedStyleRefs);
    if (charsetChars.size) {
      const charsetText = Array.from(charsetChars).join('');
      for (const ref of charsetTargets) {
        if (!ref) continue;
        const existing = glyphAdvanceTextByStyle.get(ref) || '';
        const merged = existing + charsetText;
        glyphAdvanceTextByStyle.set(ref, merged);
      }
    }

    const work = [];
    const disabled = new Set(toArray(globalThis.__typoraPrewarmDisabledStages).map((s) => String(s).toUpperCase()));
    if (isWx) disabled.add('P3');
    const addStage = (stage, items) => {
      if (disabled.has(stage)) { recordSkip(stage, 'disabled'); return; }
      work.push(...items);
    };

    // P1: 所有实际 (style,text)（含空白/合并空白）+ 动态样本 + 全 style 空样本；走 measure/prefetch 同源缓存。
    const p1 = [];
    for (const item of textMap.values()) p1.push({
      stage: 'P1', type: 'textWarm', styleRef: item.styleRef, text: item.text,
      role: item.role || '', dynamic: item.role === 'dynamic',
    });
    addStage('P1', p1);

    // P2: 字形按 (styleRef,char) 去重，并按状态优先级分层（deck→battle→...）：
    // 普通字号按字符组分片，大字号单字符一片；跨屏共享样式的字符只在对应层出现。
    let totalGlyphChars = 0;
    const p2 = [];
    const refGlyphRank = new Map();
    for (const st of manifest.states) {
      const rank = st && Object.prototype.hasOwnProperty.call(GLYPH_STATE_PRIORITY, st.id) ? GLYPH_STATE_PRIORITY[st.id] : 90;
      for (const e of toArray(st && st.texts)) {
        const ref = styleRefOfEntry(e);
        if (!ref) continue;
        const prev = refGlyphRank.get(ref);
        if (prev == null || rank < prev) refGlyphRank.set(ref, rank);
      }
    }
    const glyphStyleOrder = Array.from(glyphCharRank.keys()).map((ref, idx) => ({
      ref, idx, rank: refGlyphRank.has(ref) ? refGlyphRank.get(ref) : 95,
    })).sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx));
    const allRanks = new Set();
    for (const charMap of glyphCharRank.values()) for (const rankVal of charMap.values()) allRanks.add(rankVal);
    const sortedRanks = Array.from(allRanks).sort((a, b) => a - b);
    for (const rankVal of sortedRanks) {
      for (const orderItem of glyphStyleOrder) {
        const ref = orderItem.ref;
        const charMap = glyphCharRank.get(ref);
        if (!charMap) continue;
        const chars = [];
        for (const pair of charMap) if (pair[1] === rankVal) chars.push(pair[0]);
        if (!chars.length) continue;
        totalGlyphChars += chars.length;
        const compact = stylesFor(ref).compact || {};
        const fontPx = parseFloat(compact.fontSize);
        const big = Number.isFinite(fontPx) && fontPx >= 24;
        if (big) {
          for (const ch of chars) p2.push({ stage: 'P2', type: 'glyphWarm', styleRef: ref, text: ch });
        } else {
          for (let i = 0; i < chars.length; i += 16) {
            p2.push({ stage: 'P2', type: 'glyphWarm', styleRef: ref, text: chars.slice(i, i + 16).join('') });
          }
        }
      }
    }
    state.glyphChars = totalGlyphChars;
    state.glyphEntries = p2.length;
    addStage('P2', p2);

    // P3: 合成 layout 请求跑一次内核（JIT 热身；不触碰活树/画面）。
    // v2TemplateWarm 仅在 L2a/Step2c 实际提供 warmTemplateState 时启用；否则保留 v1 layoutWarm 热身。
    const v2WarmHook = typeof options.v2Adapter === 'object' && options.v2Adapter
      && options.v2Adapter.enabled === true && typeof options.v2Adapter.warmTemplateState === 'function';
    if (v2WarmHook) {
      const p3v2 = manifest.states.map((st, idx) => ({ stage: 'P3', type: 'v2TemplateWarm', stateIndex: idx }));
      addStage('P3', p3v2);
    } else if (options.kernel && typeof options.kernel.layout === 'function' && typeof options.measureFn === 'function') {
      const p3 = manifest.states.map((st, idx) => ({ stage: 'P3', type: 'layoutWarm', stateIndex: idx }));
      addStage('P3', p3);
    } else {
      recordSkip('P3', 'no-kernel');
    }

    // P4: GL program kick（幂等；复用 renderer 启动期同一入口）。
    if (typeof options.kickPrograms === 'function') {
      addStage('P4', [{ stage: 'P4', type: 'glWarm' }]);
    } else {
      recordSkip('P4', 'no-gl-hook');
    }

    plan = work;
    state.total = plan.length;
  };

  const recordError = (e) => {
    if (state.errors.length < 30) state.errors.push(String(e && e.message ? e.message : e));
  };

  const measureOne = (item) => {
    const mStart = nowMs();
    const styles = stylesFor(item.styleRef);
    const measure = options.measure;
    if (!measure || typeof measure.measure !== 'function') return;
    if (item.type === 'textWarm') {
      const metrics = measure.measure(styles.css, item.text, null);
      let adv = null;
      let preloadRes = null;
      const nonWhitespace = !!(item.text && item.text.trim());
      // P1：显式喂入词/run 缓存（先于 advances，使 runPreloaded 反映本次新增条目）。
      if (nonWhitespace && typeof measure.preloadRuns === 'function') {
        const preloadStart = nowMs();
        try {
          const kind = item.role === 'dynamic' ? 'dynamic' : 'text';
          const role = item.role || '';
          preloadRes = measure.preloadRuns([{ style: styles.css, text: item.text, kind, role }]);
          if (preloadRes && typeof preloadRes === 'object') {
            state.runPreloaded += Number(preloadRes.runWarmed) || 0;
            state.runHitsOnPreload += Number(preloadRes.runHits) || 0;
            if (preloadRes.runCacheEntries != null && Number.isFinite(Number(preloadRes.runCacheEntries))) {
              state.runCacheEntries = Number(preloadRes.runCacheEntries);
            } else {
              state.runCacheEntries = Math.max(state.runCacheEntries, state.runPreloaded);
            }
          }
        } catch { /* 纯预热喂入失败不影响基础 measure/advances */ }
        state.preloadAdvanceMs = round3(state.preloadAdvanceMs + (nowMs() - preloadStart));
      }
      // P1b：每个 style 首次遇到时喂入 manifest states texts + charsets 字符集合（独立于 P2 水位线）。
      if (!glyphAdvancePreloadedRefs.has(item.styleRef) && typeof measure.preloadGlyphAdvances === 'function') {
        const plannedText = glyphAdvanceTextByStyle.get(item.styleRef);
        if (plannedText) {
          glyphAdvancePreloadedRefs.add(item.styleRef);
          const glyphPreloadStart = nowMs();
          try {
            const glyphRes = measure.preloadGlyphAdvances([{ styleCss: styles.css, text: plannedText }]);
            if (glyphRes && typeof glyphRes === 'object') {
              const count = Number.isFinite(Number(glyphRes.chars))
                ? Number(glyphRes.chars)
                : (Number(glyphRes.cached) || 0) + (Number(glyphRes.measured) || 0);
              state.glyphAdvancesPreloaded += count;
            }
          } catch { /* 忽略 */ }
          state.preloadAdvanceMs = round3(state.preloadAdvanceMs + (nowMs() - glyphPreloadStart));
        }
      }
      // 运行期只为非空白文本调用 advances（rust-backend 空白分支只取 measure.spaceWidth）；
      // 空白/空的 advances 键不会被消费，跳过可避免无谓的前缀 measureText。
      if (warmAdvances && item.text.trim() && typeof measure.advances === 'function') {
        const aStart = nowMs();
        try {
          adv = measure.advances(styles.css, item.text, null);
          state.advancesWarmed += 1;
        } catch { /* ignore */ }
        state.advancesMs = round3(state.advancesMs + (nowMs() - aStart));
      }
      let sigInfo = null;
      if (typeof measure.fontSignatureOf === 'function') {
        try { sigInfo = measure.fontSignatureOf(styles.css); } catch { sigInfo = null; }
      }
      if (typeof options.v2Adapter === 'object' && options.v2Adapter && typeof options.v2Adapter.onTextMetric === 'function') {
        try {
          const record = { styleRef: item.styleRef, text: item.text, metrics, advances: adv };
          record.styleCompactKey = styleCompactKeyOf(styles.css);
          record.viewportBits = viewportBitsOf(options.viewport);
          if (sigInfo) {
            record.fontSigId = sigInfo.id;
            record.fontSigKey = sigInfo.key;
            record.variant = sigInfo.variant;
            record.metricsRev = sigInfo.metricsRev;
          }
          if (preloadRes && preloadRes.runWarmed != null) record.runEntries = preloadRes.runWarmed;
          options.v2Adapter.onTextMetric(record);
        } catch { /* v2 钩子失败不影响 v1 预热 */ }
      }
      state.textMeasured += 1;
      state.measureMs = round3(state.measureMs + (nowMs() - mStart));
    }
  };

  const prefetchBatch = (batch) => {
    const measure = options.measure;
    if (!measure || typeof measure.prefetchProbes !== 'function') return;
    if (globalThis.__typoraDisableMeasureProbeBatch === true) return;
    const requests = [];
    for (const item of batch) {
      if (item.type !== 'textWarm') continue;
      const styles = stylesFor(item.styleRef);
      requests.push({ style: styles.css, text: item.text, node: null, options: null });
    }
    if (!requests.length) return;
    const pfStart = nowMs();
    try { measure.prefetchProbes(requests); } catch { /* 预填失败回退逐探针 */ }
    state.prefetchCalls += 1;
    state.prefetchMs = round3(state.prefetchMs + (nowMs() - pfStart));
  };

  const collectV2WarmEntries = (st) => {
    const entries = toArray(st && st.texts).map((e) => ({ styleRef: styleRefOfEntry(e), text: String(e && e.sample != null ? e.sample : '') }));
    const seenEntries = new Set(entries.map((e) => e.styleRef + '\\u0000' + e.text));
    for (const extra of collectDynamicEntriesForState(st)) {
      const key = extra.styleRef + '\\u0000' + extra.sample;
      if (seenEntries.has(key)) continue;
      seenEntries.add(key);
      entries.push({ styleRef: extra.styleRef, text: extra.sample });
    }
    return entries;
  };

  const buildV2WarmStateArg = (item, st) => {
    const template = st && st.snapshot && st.snapshot.template && st.snapshot.template.root ? st.snapshot.template : null;
    return {
      id: st && st.id,
      viewport: st && st.viewport,
      templateId: item.stateIndex + 1,
      stateIndex: item.stateIndex,
      rootSelector: st && st.snapshot ? st.snapshot.rootSelector || null : null,
      template,
      hasTemplate: !!template,
      markCount: template && Array.isArray(template.marks) ? template.marks.length : 0,
      templateVariants: st && st.snapshot ? st.snapshot.templateVariants || null : null,
      budgetRemainingMs: Math.max(0, state.budgetMs - (nowMs() - startedAt)),
    };
  };

  const applyV2WarmResult = (res) => {
    if (res && res.ok === true) {
      state.layoutStatesWarmed += 1;
      state.v2.templateWarmed += 1;
      const entriesCount = Number(res.templateEntries) || 0;
      const bytes = Number(res.templateBytes) || 0;
      if (entriesCount > state.v2.templateEntries) state.v2.templateEntries = entriesCount;
      if (bytes > state.v2.templateBytes) state.v2.templateBytes = bytes;
      if (Number.isFinite(Number(res.templateHits))) state.v2.templateHits += Number(res.templateHits) || 0;
      if (Number.isFinite(Number(res.templateMisses))) state.v2.templateMisses += Number(res.templateMisses) || 0;
      const variantTotal = Number(res.variantsTotal) || 0;
      if (variantTotal > 0) {
        state.v2.templateVariantsTotal += variantTotal;
        state.v2.templateVariantsWarmed += Number(res.variantsWarmed) || 0;
        const variantSkipped = Number(res.variantsSkipped) || 0;
        if (variantSkipped > 0) {
          state.v2.templateVariantsSkipped += variantSkipped;
          const reason = res.variantsSkippedReason || 'budget';
          state.v2.skippedReasons[reason] = (state.v2.skippedReasons[reason] || 0) + variantSkipped;
        }
      }
    } else if (res && res.skipped) {
      state.v2.templateSkipped += 1;
      state.v2.skippedReasons[res.skipped] = (state.v2.skippedReasons[res.skipped] || 0) + 1;
      if (res.pending === true) state.v2.templatePending += 1;
    } else if (res && res.ok === false) {
      state.v2.templateSkipped += 1;
      const reason = res.error ? 'error' : 'skipped';
      state.v2.skippedReasons[reason] = (state.v2.skippedReasons[reason] || 0) + 1;
      if (res.error && state.errors.length < 30) state.errors.push(String(res.error));
    } else {
      // 兼容旧测试替身：未返回结果按成功计数。
      state.layoutStatesWarmed += 1;
      state.v2.templateWarmed += 1;
    }
  };

  const supportsV2Cursor = () => !!(options.v2Adapter && typeof options.v2Adapter.createWarmTemplateCursor === 'function');

  const runItem = (item) => {
    if (item.type === 'textWarm') {
      measureOne(item);
      return;
    }
    if (item.type === 'glyphWarm') {
      if (!options.scene || typeof options.scene.warmGlyphs !== 'function') { recordSkip('P2', 'no-scene-hook'); return; }
      const maxCells = Math.max(256, Number(globalThis.__typoraPrewarmMaxGlyphCells) || 3200);
      let usage = null;
      try { usage = typeof options.scene.atlasUsage === 'function' ? options.scene.atlasUsage() : null; } catch { usage = null; }
      // 安全水位线：留足余量避免 bitmap 1024 页溢出触发 scene.paint 的 atlas.reset()（扩容到 2048 并清空已预热 cell）。
      // 默认在 usedHeight >= page*0.83 时停止剩余 P2（优先级排序保证 deck/battle 先全量预热；
      // 实测结束约 855px，给后续动态字形留 ~169px 余量，不触发 1024 页扩容）。
      const fillRatio = Math.min(0.95, Math.max(0.3, Number(globalThis.__typoraPrewarmMaxAtlasFill) || 0.83));
      const pageHeight = usage && Number(usage.page) > 0 ? Number(usage.page) : 1024;
      const usedHeight = usage && Number(usage.usedHeight) > 0 ? Number(usage.usedHeight) : 0;
      const overflow = usage ? Number(usage.overflow) || 0 : 0;
      if (overflow > 0 || usedHeight >= pageHeight * fillRatio || (usage && typeof usage.size === 'number' && usage.size >= maxCells)) {
        state.atlasFillStopped = true;
        recordSkip('P2', overflow > 0 ? 'atlas-overflow' : 'atlas-fill');
        const skippedRefs = new Set();
        while (cursor < plan.length && plan[cursor].stage === 'P2') {
          if (plan[cursor].styleRef) skippedRefs.add(plan[cursor].styleRef);
          cursor += 1; state.completed += 1;
        }
        for (const ref of skippedRefs) state.p2SkippedStyles.push(ref);
        return;
      }
      const gStart = nowMs();
      const styles = stylesFor(item.styleRef);
      const prepared = options.scene.warmGlyphs([{ style: styles.glyph, text: item.text }]);
      if (!p2PreparedSet.has(item.styleRef)) { p2PreparedSet.add(item.styleRef); state.p2PreparedStyles.push(item.styleRef); }
      state.glyphPrepared += Number(prepared) || 0;
      state.glyphMs = round3(state.glyphMs + (nowMs() - gStart));
      return;
    }
    if (item.type === 'layoutWarm') {
      const st = manifest.states[item.stateIndex];
      const dynamicEntries = collectDynamicEntriesForState(st);
      const tree = buildSyntheticLayoutTree(st, options.viewport, resolveRawStyle, stylesFor, dynamicEntries);
      if (!tree) return;
      const request = buildRequest(tree, options.viewport, {
        rootFontSize: rootFontPx(),
        measure: options.measureFn,
        advances: options.advancesFn || ((style, text, node) => options.measure.advances(cssStyleOf(style), text, node)),
        styleOf: (node) => (node && node.style) || {},
      });
      const res = options.kernel.layout(request);
      if (res && res.error) throw new Error(String(res.error));
      state.layoutStatesWarmed += 1;
      return;
    }
    if (item.type === 'v2TemplateWarm') {
      const st = manifest.states[item.stateIndex];
      const entries = collectV2WarmEntries(st);
      if (options.v2Adapter && typeof options.v2Adapter.warmTemplateState === 'function') {
        const stateArg = buildV2WarmStateArg(item, st);
        const res = options.v2Adapter.warmTemplateState(stateArg, entries, stylesFor);
        applyV2WarmResult(res);
      }
      return;
    }
    if (item.type === 'glWarm') {
      const batch = options.kickPrograms();
      state.glProgramsWarmed = batch && Array.isArray(batch.programs) ? batch.programs.length : (typeof batch === 'number' ? batch : 1);
      return;
    }
  };

  const scheduleNext = () => {
    if (finished) return;
    state.lastScheduleAt = round3(nowMs() - startedAt);
    state.timerKind = typeof setTimeout;
    // 默认 setTimeout(0) 逐片让出：持续动画的页面上 requestIdleCallback 会被帧节奏拖到每帧
    // 一次甚至超时，切片多时会把总时长从 <1s 拉到 >2.5s；每片仍严格受 chunkMs(<=8ms) 约束。
    // 需要严格空闲调度的场景可置 __typoraPrewarmUseIdleCallback=true。
    if (globalThis.__typoraPrewarmUseIdleCallback === true && typeof requestIdleCallback === 'function') {
      idleHandle = requestIdleCallback(() => { idleHandle = null; runSlice(); }, { timeout: 240 });
    } else {
      timerHandle = setTimeout(() => { timerHandle = null; runSlice(); }, 0);
    }
  };

  let p1PrefetchNext = 0;
  const prefetchWindow = (startIdx) => {
    const reqItems = [];
    let idx = startIdx;
    while (idx < plan.length && reqItems.length < 8 && plan[idx].stage === 'P1' && plan[idx].type === 'textWarm') {
      reqItems.push(plan[idx]);
      idx += 1;
    }
    if (reqItems.length) prefetchBatch(reqItems);
    return idx;
  };

  const runSlice = () => {
    if (finished) return;
    if (typeof options.isStopped === 'function' && options.isStopped()) { abort('stopped'); return; }
    if (globalThis.__typoraDisablePrewarm === true) { abort('disabled'); return; }
    const now = nowMs();
    const elapsed = now - startedAt;
    state.elapsedMs = round3(elapsed);
    if (!state.firstSliceAt) state.firstSliceAt = round3(elapsed);
    if (state.sliceLog.length < 60) state.sliceLog.push(round3(elapsed));
    if (elapsed >= state.budgetMs) {
      state.budgetExceeded = true;
      const remaining = new Set();
      for (let i = cursor; i < plan.length; i += 1) if (plan[i] && plan[i].stage) remaining.add(plan[i].stage);
      for (const st of remaining) recordSkip(st, 'budget');
      finish('done', 'budget');
      return;
    }
    const sliceStart = now;
    const chunkMs = state.chunkMs;
    try {
      while (cursor < plan.length) {
        if (finished) return;
        const item = plan[cursor];
        if (item.stage !== currentStage) {
          finishStageTiming();
          if (currentStage === 'P2') refreshAtlasState();
          currentStage = item.stage;
          state.stage = currentStage;
          stageStartedAt = nowMs();
          if (currentStage === 'P1') p1PrefetchNext = cursor;
        }
        if (currentStage === 'P1' && item.type === 'textWarm') {
          if (p1PrefetchNext <= cursor) p1PrefetchNext = prefetchWindow(cursor);
          cursor += 1;
          try { measureOne(item); } catch (e) { recordError(e); }
          state.completed += 1;
        } else if (item.type === 'v2TemplateWarm' && supportsV2Cursor()) {
          // P3 模板变体游标：单 item 跨分片推进；未完成不推进 cursor/completed，plan.total=763 口径不变。
          if (!activeV2Cursor || activeV2Cursor.item !== item) {
            const st = manifest.states[item.stateIndex];
            const entries = collectV2WarmEntries(st);
            const stateArg = buildV2WarmStateArg(item, st);
            const cursorObj = options.v2Adapter.createWarmTemplateCursor(stateArg, entries, stylesFor);
            activeV2Cursor = { item, cursor: cursorObj };
          }
          if (finished || !activeV2Cursor) {
            if (finished) return;
            continue;
          }
          const activeEntry = activeV2Cursor;
          const cur = activeEntry.cursor;
          let step = null;
          const stepStarted = nowMs();
          try {
            if (cur && !cur.done) {
              state.v2.templateCursorSteps += 1;
              step = cur.step({ maxVariants: V2_P3_CURSOR_MAX_VARIANTS, maxMs: V2_P3_CURSOR_MAX_MS });
            } else {
              step = { done: true, result: cur && cur.result, processed: 0 };
            }
            if (!step || typeof step !== 'object') step = { done: true, result: cur && cur.result };
          } catch (e) {
            recordError(e);
            step = { done: true, result: { ok: false, error: String(e && e.message ? e.message : e) } };
          }
          // P0②：只读观测 P3 单次 step 耗时超过 chunkMs 的次数（不改 maxMs 100 原行为）。
          const stepMs = nowMs() - stepStarted;
          if (stepMs > state.v2.v2P3MaxStepMs) state.v2.v2P3MaxStepMs = round3(stepMs);
          if (stepMs > chunkMs) state.v2.v2P3StepOverChunkCount += 1;
          // step 内若同步触发 abort/dispose/finish，activeV2Cursor 已被清空且 finished=true：
          // 不再应用旧 result、不推进 cursor/completed、不继续 step。
          if (finished || activeV2Cursor !== activeEntry) {
            if (finished) return;
            continue;
          }
          if (!step.done) state.v2.templateCursorYields += 1;
          if (step.done) {
            applyV2WarmResult(step.result);
            activeV2Cursor = null;
            cursor += 1;
            state.completed += 1;
          } else {
            // 游标未完成：让出本片，下一片从同一 P3 item 继续。
            break;
          }
        } else {
          cursor += 1;
          try { runItem(item); } catch (e) { recordError(e); }
          state.completed += 1;
        }
        state.elapsedMs = round3(nowMs() - startedAt);
        if (state.elapsedMs >= state.budgetMs) break;
        if (nowMs() - sliceStart >= chunkMs && cursor < plan.length) break;
      }
      state.elapsedMs = round3(nowMs() - startedAt);
      if (currentStage === 'P2') refreshAtlasState();
      if (cursor >= plan.length) {
        finish('done');
        return;
      }
      if (state.elapsedMs >= state.budgetMs) {
        state.budgetExceeded = true;
        const remaining = new Set();
        for (let i = cursor; i < plan.length; i += 1) if (plan[i] && plan[i].stage) remaining.add(plan[i].stage);
        for (const st of remaining) recordSkip(st, 'budget');
        finish('done', 'budget');
        return;
      }
      state.slices += 1;
      const durNow = round3(nowMs() - sliceStart);
      state.activeMs = round3(state.activeMs + durNow);
      if (durNow > state.maxSliceMs) state.maxSliceMs = durNow;
      emitProgress();
      scheduleNext();
    } catch (e) {
      recordError(e);
      finish('error', 'exception');
    }
  };

  const start = async () => {
    if (state.status === 'running' || finished) return;
    if (globalThis.__typoraDisablePrewarm === true) {
      state.status = 'disabled';
      return;
    }
    started = true;
    startedAt = nowMs();
    state.startedAt = startedAt;
    state.status = 'running';
    state.stage = 'P0';
    currentStage = 'P0';
    stageStartedAt = startedAt;
    const configuredBudgetRaw = Number(globalThis.__typoraPrewarmBudgetMs);
    const explicitBudgetMs = Number.isFinite(configuredBudgetRaw) && configuredBudgetRaw > 0 ? configuredBudgetRaw : 0;
    state.budgetMs = Math.max(100, explicitBudgetMs || (isWx ? PREWARM_BUDGET_WX_MS : PREWARM_BUDGET_BASE_WEB_MS));
    state.budgetTier = explicitBudgetMs ? 'override' : (isWx ? 'wx' : 'base');
    state.chunkMs = Math.min(8, Math.max(1, Number(globalThis.__typoraPrewarmChunkMs) || 6));
    const p0Start = nowMs();
    attachInput();
    let text = '';
    try {
      const hasPromise = options.manifestPromise && typeof options.manifestPromise.then === 'function';
      if (hasPromise) {
        const manifestValue = await options.manifestPromise;
        state.p0FetchMs = round3(nowMs() - p0Start);
        if (finished) return;
        if (manifestValue instanceof Error) throw manifestValue;
        if (manifestValue && typeof manifestValue === 'object' && typeof manifestValue.manifestError === 'string') {
          throw new Error(manifestValue.manifestError);
        }
        text = manifestValue;
        if (!text) {
          recordSkip('P0', 'manifest-unavailable');
          finish('skipped', 'manifest-unavailable');
          return;
        }
      } else {
        const fetcher = typeof fetch === 'function' ? fetch : null;
        if (!fetcher) { recordSkip('P0', 'no-fetch'); finish('skipped', 'no-fetch'); return; }
        const url = String(options.manifestUrl || './warm-manifest.json');
        let resolved = url;
        try { resolved = new URL(url, document.baseURI).href; } catch { /* 保留原值 */ }
        const response = await fetcher(resolved, { cache: 'default' });
        if (!response || response.status === 404) {
          state.p0FetchMs = round3(nowMs() - p0Start);
          recordSkip('P0', 'manifest-unavailable');
          finish('skipped', 'manifest-unavailable');
          return;
        }
        if (!response.ok) {
          state.p0FetchMs = round3(nowMs() - p0Start);
          throw new Error('warm-manifest HTTP ' + (response.status != null ? response.status : 'error'));
        }
        text = await response.text();
        state.p0FetchMs = round3(nowMs() - p0Start);
        if (finished) return;
      }
      let byteLength = 0;
      try { byteLength = typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : text.length; } catch { byteLength = text.length; }
      state.manifestBytes = byteLength;
      const parseStart = nowMs();
      manifest = normalizeManifest(JSON.parse(text));
      if (!explicitBudgetMs && !isWx && isFullTemplateTierManifest(manifest)) {
        state.budgetMs = PREWARM_BUDGET_FULL_WEB_MS;
        state.budgetTier = 'full';
      }
      state.p0ParseMs = round3(nowMs() - parseStart);
      state.manifestSchema = manifest.schema;
      state.manifestGame = manifest.game;
      state.manifestStates = manifest.states.length;
      try {
        const usage = options.scene && typeof options.scene.atlasUsage === 'function' ? options.scene.atlasUsage() : null;
        state.atlasUsageBefore = usage && typeof usage === 'object' ? JSON.parse(JSON.stringify(usage)) : null;
        state.cellsBefore = usage && typeof usage.size === 'number' ? usage.size : 0;
        state.cellsAfter = state.cellsBefore;
      } catch { /* ignore */ }
      const planStart = nowMs();
      buildPlan();
      state.p0PlanMs = round3(nowMs() - planStart);
      emitProgress();
      if (!plan.length) { finish('done'); return; }
      // P0 结束即让出主线程，P1 起按片执行。
      finishStageTiming();
      currentStage = null;
      state.stage = null;
      scheduleNext();
    } catch (e) {
      recordError(e);
      state.stageMs.P0 = round3(nowMs() - p0Start);
      recordSkip('P0', 'manifest-error');
      finish('skipped', 'manifest-error');
    }
  };

  const dispose = () => {
    if (finished) { cancelActiveV2Cursor('disposed'); clearSchedule(); detachInput(); return; }
    if (!started) { cancelBeforeStart('disposed'); return; }
    abort('disposed');
  };

  const controller = {
    state,
    start,
    abort,
    dispose,
    cancelBeforeStart,
    get manifest() { return manifest; },
    v2: {
      constants: PREWARM_V2,
      buildTemplatePlan() {
        if (!manifest) return [];
        return manifest.states.map((st, idx) => {
          const template = st && st.snapshot && st.snapshot.template ? st.snapshot.template : null;
          return {
            templateId: idx + 1,
            id: st && st.id ? String(st.id) : ('state-' + idx),
            viewport: st && st.viewport ? st.viewport : null,
            rootSelector: st && st.snapshot ? st.snapshot.rootSelector || null : null,
            textCount: toArray(st && st.texts).length,
            hasTemplate: !!(template && template.root),
            templateMarkCount: template && Array.isArray(template.marks) ? template.marks.length : 0,
            frameFlags: PREWARM_V2.FRAME_WARM_TEMPLATE,
            templateMarkOp: PREWARM_V2.TEMPLATE_MARK_OP,
          };
        });
      },
    },
  };
  return controller;
}

export default createPrewarm;
