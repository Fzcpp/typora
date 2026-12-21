#!/usr/bin/env node
/**
 * B18 Step2c C5：运行期模板/量测确定性门（功能门，非计时门）。
 * - 只用 .team/slots 并发位（最多 2），不占用 .team/chrome.lock；结束立即释放。
 * - 复制 out/performance-fixtures/site → out/template-gate/site，刷新当前 src/compat/wasm/manifest，
 *   仅在副本 measure.js 注入只读审计计数并重建 runtime bundle（不改产品源码）。
 * - 跑 prewarm-on / prewarm-off / disable-template / disable-retain / version-mismatch 五遍，
 *   输出 out/template-gate/report.json（首访残留、模板命中/预算、禁用/失配、刷新统计）。
 */
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'out', 'template-gate');
const site = path.join(outDir, 'site');
const fixtureSite = path.join(root, 'out', 'performance-fixtures', 'site');
const reportPath = path.join(outDir, 'report.json');
const manifestPath = path.join(root, 'tools', 'warm-manifests', 'clash-royale.json');
const wasmPath = path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm');

const teamDirCandidates = [path.resolve(root, '..', '.team'), path.join(root, '.team')];
const teamDir = teamDirCandidates.find((dir) => existsSync(dir)) || teamDirCandidates[0];
const chromeLock = path.join(teamDir, 'chrome.lock');
const slotsDir = path.join(teamDir, 'slots');
const slotFile = path.join(slotsDir, 'slot-layout-template-gate-' + process.pid + '.lock');

const VIEWPORT = { width: 390, height: 844 };
const SEED = 1592594996;
const TEMPLATE_MAX_ENTRIES = 1536;
const TEMPLATE_MAX_BYTES = 50 * 1024 * 1024; // 52428800 硬顶安全阀（非填充目标）
// 分层字节口径：12MiB 是完整303运营预期（elixir 根改指 .elixir-orb 后实测约4.99MB / 4,994,920 B）；门禁按约<=6MiB 量级断言并如实单列余量，
// 同时断言 <=50MiB 硬顶，防止膨胀回归静默放行。
const TEMPLATE_OPERATING_BYTES_LIMIT = 6 * 1024 * 1024;
const TEMPLATE_OPERATING_EXPECTATION_BYTES = 12 * 1024 * 1024;
const bytesBudgetDetail = (bytes) => ({
  actual: bytes,
  operatingLimit: TEMPLATE_OPERATING_BYTES_LIMIT,
  operatingMargin: TEMPLATE_OPERATING_BYTES_LIMIT - bytes,
  operatingExpectation: TEMPLATE_OPERATING_EXPECTATION_BYTES,
  operatingExpectationMargin: TEMPLATE_OPERATING_EXPECTATION_BYTES - bytes,
  hardLimit: TEMPLATE_MAX_BYTES,
  hardMargin: TEMPLATE_MAX_BYTES - bytes,
});
const L2B_MAX_BYTES = 3 * 1024 * 1024;
// 预热预算分界：基础路径 2500ms 不变；仅完整303档（battle-clock 303 变体）首访 pass 用 3500ms。
const PREWARM_BUDGET_MS_BASE = 2500;
const PREWARM_BUDGET_MS_FULL = 3500;
// 首访 pass 受 PREWARM_BUDGET_MS（按 manifest 分界）约束；其余 pass 只做功能断言，依赖 P3 模板预热完整执行，
// 不能因宿主抖动撞上产品内预热预算而被截断（通过现有测试钩子放宽该 pass 的内部预算，
// 不改产品基础/完整预算分界、不改 PREWARM_BUDGET_MS 门与断言）。
const FUNCTIONAL_PREWARM_BUDGET_MS = 30000;
const NAV_LABELS = ['help', 'settings', 'deck', 'battle', 'battle-pause', 'battle-resume', 'battle-sample'];
const WARM_MANIFEST = JSON.parse(readFileSync(manifestPath, 'utf8'));
const HUD_VARIANT_COUNT = (WARM_MANIFEST.states || []).reduce((sum, st) => {
  const classes = st && st.snapshot && st.snapshot.templateVariants && Array.isArray(st.snapshot.templateVariants.classes)
    ? st.snapshot.templateVariants.classes : [];
  return sum + classes.reduce((n, cls) => n + (cls && Array.isArray(cls.variants) ? cls.variants.length : 0), 0);
}, 0);
const BASE_WARM_ENTRIES = 90;
const BASE_WARM_BYTES = 349810;
const A0_WARM_BYTES = 866250;
// A0→A1-78/完整303 命中对账基线（固定 seed/fixture）：
// elixir-row 变体根改指 .elixir-orb（无伪元素/无 out-of-flow）后，battle 插入命中 32/0（原 36/10），
// postPrewarm 86/39（原 90/49）；deck 仍 25/39。A0 历史基线保留作对照。
const A0_TEMPLATE_HIT_BASELINE = { deckHits: 25, deckMisses: 39, battleHits: 43, battleMisses: 21, postHits: 97, postMisses: 60 };
const A1_TEMPLATE_HIT_EXPECTED = { deckHits: 25, deckMisses: 39, battleHits: 32, battleMisses: 0, postHits: 86, postMisses: 39 };
const A1_78_WARM_ENTRIES = 304;
const A1_78_WARM_BYTES = 2021702;
const FULL_TIER_BATTLE_CLOCK_VARIANTS = 303;
const FULL_TIER_VARIANT_COUNT = 323; // A0 20 + battle-clock 303
// 每变体 captures 的 constraint entry 数（A0/A1 实测：elixir-row 2、phase-label 4、elixir-rate 4、battle-clock 2）；
// 用于 demand 下界，防止 LRU 静默淘汰时 warm 仍返回 ok=true 而仅上界门误放行。
const HUD_VARIANT_ENTRY_COST = { 'elixir-row': 2, 'phase-label': 4, 'elixir-rate': 4, 'battle-clock': 2 };
const HUD_VARIANT_CLASSES = (WARM_MANIFEST.states || []).flatMap((st) => {
  const classes = st && st.snapshot && st.snapshot.templateVariants && Array.isArray(st.snapshot.templateVariants.classes)
    ? st.snapshot.templateVariants.classes : [];
  return classes.map((cls) => ({ stateId: st.id, id: cls && cls.id, variants: cls && Array.isArray(cls.variants) ? cls.variants.length : 0 }));
});
const HUD_VARIANT_UNKNOWN_CLASSES = HUD_VARIANT_CLASSES.filter((cls) => !Object.prototype.hasOwnProperty.call(HUD_VARIANT_ENTRY_COST, cls.id)).map((cls) => cls.id);
const HUD_VARIANT_EXPECTED_ENTRIES = HUD_VARIANT_CLASSES.reduce((sum, cls) => sum + cls.variants * (HUD_VARIANT_ENTRY_COST[cls.id] || 0), 0);
const EXPECTED_WARM_ENTRIES = BASE_WARM_ENTRIES + HUD_VARIANT_EXPECTED_ENTRIES;
const A1_CLOCK_VARIANT_COUNT = HUD_VARIANT_CLASSES.filter((cls) => cls.id === 'battle-clock').reduce((sum, cls) => sum + cls.variants, 0);
const IS_FULL_TIER = A1_CLOCK_VARIANT_COUNT === FULL_TIER_BATTLE_CLOCK_VARIANTS && HUD_VARIANT_COUNT === FULL_TIER_VARIANT_COUNT;
const PREWARM_BUDGET_MS = IS_FULL_TIER ? PREWARM_BUDGET_MS_FULL : PREWARM_BUDGET_MS_BASE;
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary', '.mp3': 'audio/mpeg', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};

function log(...args) { console.log('[template-gate]', ...args); }
function abort(code, message) { console.error('[template-gate] ' + message); process.exit(code); }

function activeSlotFiles() {
  try {
    return readdirSync(slotsDir).filter((name) => name.endsWith('.lock')
      && !name.startsWith('released-') && name !== path.basename(slotFile));
  } catch { return []; }
}
function assertNoChromeLock(stage) {
  if (existsSync(chromeLock)) abort(3, 'chrome.lock exists (' + stage + '); yielding to timing gate');
}
function acquireSlot() {
  assertNoChromeLock('acquire');
  const active = activeSlotFiles();
  if (active.length >= 2) abort(4, 'slots full (' + active.join(',') + '); yielding');
  mkdirSync(slotsDir, { recursive: true });
  writeFileSync(slotFile, 'owner=布局官; task=C5-template-gate; start=' + new Date().toISOString() + '\n', 'utf8');
}
function releaseSlot() {
  try { if (existsSync(slotFile)) unlinkSync(slotFile); } catch { /* ignore */ }
}

function replaceOnce(text, findRaw, replaceRaw, tag) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const find = findRaw.replace(/\n/g, eol);
  const replace = replaceRaw.replace(/\n/g, eol);
  const count = text.split(find).length - 1;
  if (count !== 1) throw new Error('audit patch "' + tag + '" expected 1 match, got ' + count);
  return text.replace(find, replace);
}

function patchMeasureAudit(file) {
  let text = readFileSync(file, 'utf8');
  text = replaceOnce(text,
`  const cache = new Map();
  const profiler = createMeasureProfiler();`,
`  const cache = new Map();
  const profiler = createMeasureProfiler();
  const __auditMeta = () => ({
    state: globalThis.__typoraMeasureAuditState || 'unknown',
    prewarmStatus: globalThis.__typoraPrewarmState && globalThis.__typoraPrewarmState.status ? String(globalThis.__typoraPrewarmState.status) : '',
  });
  const __auditHit = (phase) => {
    const a = globalThis.__typoraMeasureAudit;
    if (a && a.hits) a.hits[phase] = (a.hits[phase] || 0) + 1;
  };
  const __auditEvent = (phase, fields) => {
    const a = globalThis.__typoraMeasureAudit;
    if (!a || !Array.isArray(a.events)) return;
    const meta = __auditMeta();
    a.events.push({ phase, state: meta.state, prewarmStatus: meta.prewarmStatus, ts: +performance.now().toFixed(3), ...fields });
  };`,
  'audit-helpers');
  text = replaceOnce(text,
`    const cached = cache.get(key);
    if (cached) { profiler.bump("node", "hits"); return cached; }
    profiler.bump("node", "misses");`,
`    const cached = cache.get(key);
    if (cached) { __auditHit('measure'); profiler.bump("node", "hits"); return cached; }
    __auditEvent('measure', { key: 'legacy|' + key, font, text: value, spacing, variant: variant.key, host: host ? 1 : 0, styleTag, sampleFallback, lineHeight, textTransform, wordSpacing });
    profiler.bump("node", "misses");`,
  'legacy-measure');
  text = replaceOnce(text,
`    const cached = cache.get(key);
    if (cached) { profiler.bump("advances", "hits"); return cached; }
    profiler.bump("advances", "misses");`,
`    const cached = cache.get(key);
    if (cached) { __auditHit('advances'); profiler.bump("advances", "hits"); return cached; }
    __auditEvent('advances', { key: 'legacy|' + key, font, text: value, spacing, variant: variant.key, host: host ? 1 : 0, styleTag, textTransform, wordSpacing });
    profiler.bump("advances", "misses");`,
  'legacy-advances');
  text = replaceOnce(text,
`  const ctx = {
    measureText(value) {
      return surface.measureMetrics(value, profiler);
    },
  };`,
`  const ctx = {
    measureText(value) {
      const a = globalThis.__typoraMeasureAudit;
      if (a) a.measureTextCalls = (a.measureTextCalls || 0) + 1;
      return surface.measureMetrics(value, profiler);
    },
  };`,
  'measure-ctx-count');
  text = replaceOnce(text,
`    const cached = shapingCache.node.get(fontSigId, nodeKey);
    if (cached) {
      profiler.bump("node", "hits");
      return cached;
    }
    profiler.bump("node", "misses");`,
`    const cached = shapingCache.node.get(fontSigId, nodeKey);
    if (cached) {
      __auditHit('measure');
      profiler.bump("node", "hits");
      return cached;
    }
    __auditEvent('measure', { key: 'hostless|' + meta.key + '|' + nodeKey, font: meta.font, text: value, spacing: meta.spacing, variant: meta.variant.key, host: 0, styleTag, sampleFallback, lineHeight, textTransform: sourceStyle.textTransform ? String(sourceStyle.textTransform) : 'none', wordSpacing: meta.wordSpacing });
    profiler.bump("node", "misses");`,
  'hostless-measure');
  text = replaceOnce(text,
`    const cached = shapingCache.advances.get(fontSigId, innerKey);
    if (cached) {
      profiler.bump("advances", "hits");
      return cached;
    }
    profiler.bump("advances", "misses");`,
`    const cached = shapingCache.advances.get(fontSigId, innerKey);
    if (cached) {
      __auditHit('advances');
      profiler.bump("advances", "hits");
      return cached;
    }
    __auditEvent('advances', { key: 'hostless|' + meta.key + '|' + innerKey, font: meta.font, text: value, spacing: meta.spacing, variant: meta.variant.key, host: 0, styleTag, textTransform: sourceStyle.textTransform ? String(sourceStyle.textTransform) : 'none', wordSpacing: meta.wordSpacing });
    profiler.bump("advances", "misses");`,
  'hostless-advances');
  writeFileSync(file, text, 'utf8');
}

function prepareAuditSite() {
  if (!existsSync(fixtureSite)) throw new Error('missing fixture site: ' + fixtureSite + ' (run: node tools/prepare-performance.mjs battle)');
  if (!existsSync(manifestPath)) throw new Error('missing warm manifest: ' + manifestPath);
  mkdirSync(outDir, { recursive: true });
  rmSync(site, { recursive: true, force: true });
  cpSync(fixtureSite, site, { recursive: true });
  const destTypora = path.join(site, 'typora');
  for (const [srcRel, destRel] of [['src', 'src'], ['compat/src', 'compat/src']]) {
    const src = path.join(root, srcRel);
    const dest = path.join(destTypora, destRel);
    rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, { recursive: true });
  }
  cpSync(wasmPath, path.join(destTypora, 'layout_kernel.wasm'));
  cpSync(manifestPath, path.join(destTypora, 'clash-royale', 'warm-manifest.json'));
  patchMeasureAudit(path.join(destTypora, 'src', 'text', 'measure.js'));
  const requireFromRoot = createRequire(path.join(root, 'package.json'));
  const { buildSync } = requireFromRoot('esbuild');
  buildSync({
    entryPoints: [path.join(destTypora, 'src', 'page', 'boot.js')],
    outfile: path.join(destTypora, 'clash-royale', 'typora-runtime.js'),
    bundle: true, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'silent', legalComments: 'none',
    external: ['taffy-layout'],
  });
}

function summarizePrewarmState(s) {
  if (!s) return null;
  return {
    status: s.status, elapsedMs: s.elapsedMs, prewarmMs: s.prewarmMs, budgetMs: s.budgetMs, budgetTier: s.budgetTier,
    budgetExceeded: s.budgetExceeded, total: s.total, completed: s.completed,
    textMeasured: s.textMeasured, textEntries: s.textEntries, dynamicSamples: s.dynamicSamples,
    emptySamples: s.emptySamples, runPreloaded: s.runPreloaded, runHitsOnPreload: s.runHitsOnPreload,
    runCacheEntries: s.runCacheEntries, glyphAdvancesPreloaded: s.glyphAdvancesPreloaded,
    advancesWarmed: s.advancesWarmed, glyphEntries: s.glyphEntries, glyphChars: s.glyphChars,
    glyphPrepared: s.glyphPrepared, layoutStatesWarmed: s.layoutStatesWarmed, glProgramsWarmed: s.glProgramsWarmed,
    prefetchCalls: s.prefetchCalls, prefetchMs: s.prefetchMs, measureMs: s.measureMs,
    advancesMs: s.advancesMs, glyphMs: s.glyphMs, activeMs: s.activeMs, maxSliceMs: s.maxSliceMs,
    slices: s.slices, skipped: s.skipped, skipReasons: s.skipReasons, errors: s.errors,
    atlasFillStopped: s.atlasFillStopped, stageMs: s.stageMs, v2: s.v2,
  };
}

function phaseStats(events) {
  const out = {
    measure: { total: 0, uniqueKeys: 0, empty: 0, whitespace: 0, nonWs: 0, keys: [] },
    advances: { total: 0, uniqueKeys: 0, keys: [] },
  };
  for (const e of events || []) {
    if (!e) continue;
    if (e.phase === 'measure') {
      out.measure.total += 1;
      if (e.text === '') out.measure.empty += 1;
      else if (!String(e.text || '').trim()) out.measure.whitespace += 1;
      else out.measure.nonWs += 1;
      if (e.key != null) out.measure.keys.push(e.key);
    } else if (e.phase === 'advances') {
      out.advances.total += 1;
      if (e.key != null) out.advances.keys.push(e.key);
    }
  }
  out.measure.uniqueKeys = new Set(out.measure.keys).size;
  out.advances.uniqueKeys = new Set(out.advances.keys).size;
  delete out.measure.keys;
  delete out.advances.keys;
  return out;
}

function pickProfiler(snapshot) {
  if (!snapshot) return null;
  return {
    metricsRev: snapshot.metricsRev, fontMetricsRev: snapshot.fontMetricsRev,
    nodeHits: snapshot.node?.hits || 0, nodeMisses: snapshot.node?.misses || 0,
    nodeAssemblyMisses: snapshot.nodeAssemblyMisses || 0, coldShapingMisses: snapshot.coldShapingMisses || 0,
    nodeMaxMissMs: snapshot.node?.maxMissMs || 0,
    advancesHits: snapshot.advances?.hits || 0, advancesMisses: snapshot.advances?.misses || 0,
    runHits: snapshot.run?.hits || 0, runMisses: snapshot.run?.misses || 0,
    glyphHits: snapshot.glyphAdvance?.hits || 0, glyphMisses: snapshot.glyphAdvance?.misses || 0,
    probeHits: snapshot.probe?.hits || 0, probeMisses: snapshot.probe?.misses || 0,
    ctxMeasureTextCalls: snapshot.ctx?.measureTextCalls || 0, ctxMeasureTextMs: snapshot.ctx?.measureTextMs || 0,
    cacheBytesTotal: snapshot.cacheBytes?.total || 0,
  };
}
function profilerDelta(after, before) {
  const a = pickProfiler(after); const b = pickProfiler(before);
  if (!a || !b) return null;
  const out = {};
  for (const key of Object.keys(a)) {
    if (['metricsRev', 'fontMetricsRev', 'nodeMaxMissMs'].includes(key)) out[key] = a[key];
    else out[key] = +(a[key] - b[key]).toFixed(4);
  }
  return out;
}
function templateStatsDelta(after, before) {
  const at = after && after.total ? after.total : { hits: 0, misses: 0, frames: 0 };
  const bt = before && before.total ? before.total : { hits: 0, misses: 0, frames: 0 };
  const al = after && after.last ? after.last : { hits: 0, misses: 0, entries: 0, bytes: 0 };
  return {
    hits: (at.hits || 0) - (bt.hits || 0),
    misses: (at.misses || 0) - (bt.misses || 0),
    frames: (at.frames || 0) - (bt.frames || 0),
    entries: al.entries || 0, bytes: al.bytes || 0,
  };
}
function probeDelta(after, before) {
  const a = after || {}; const b = before || {};
  const num = (v) => Number(v) || 0;
  return {
    frames: num(a.frames) - num(b.frames), full: num(a.full) - num(b.full),
    delta: num(a.delta) - num(b.delta), resync: num(a.resync) - num(b.resync),
    protocol_error: num(a.protocol_error) - num(b.protocol_error),
    templateHits: num(a.templateHits) - num(b.templateHits),
    templateMisses: num(a.templateMisses) - num(b.templateMisses),
    templateEntries: num(a.templateEntries), templateBytes: num(a.templateBytes),
  };
}

async function readAdapterSummary(page) {
  return page.evaluate(() => {
    const a = globalThis.__typoraV2PrewarmAdapter;
    if (!a) return null;
    return {
      enabled: a.enabled === true,
      size: a.size,
      metricsSeen: a.metricsSeen,
      preloadAccepted: a.preloadAccepted,
      preloadRejected: a.preloadRejected,
      pendingTemplateWarm: a.pendingTemplateWarm,
      registry: a.registry && typeof a.registry.stats === 'function' ? a.registry.stats() : null,
      templateStats: typeof a.getTemplateStats === 'function' ? a.getTemplateStats() : null,
      metricsRev: a.measure && typeof a.measure.getMetricsRev === 'function' ? a.measure.getMetricsRev() : null,
    };
  });
}

async function takeSnap(page) {
  return page.evaluate(() => {
    const a = globalThis.__typoraMeasureAudit || { hits: {}, events: [] };
    const profiler = globalThis.__typoraMeasureProfiler && typeof globalThis.__typoraMeasureProfiler.snapshot === 'function'
      ? globalThis.__typoraMeasureProfiler.snapshot() : null;
    const adapter = globalThis.__typoraV2PrewarmAdapter;
    return {
      state: globalThis.__typoraMeasureAuditState || '',
      hits: { ...(a.hits || {}) },
      eventsLen: (a.events || []).length,
      measureJsCtxCalls: a.measureTextCalls || 0,
      canvasMeasureTextCalls: globalThis.__auditMeasureTextCalls || 0,
      profiler,
      templateStats: adapter && typeof adapter.getTemplateStats === 'function' ? adapter.getTemplateStats() : null,
      probe: globalThis.__typoraKernelV2Probe ? JSON.parse(JSON.stringify(globalThis.__typoraKernelV2Probe)) : null,
      traceLen: Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace.length : 0,
      ts: +performance.now().toFixed(2),
    };
  });
}

function makePageHelpers(page) {
  const docExpr = "((globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window && globalThis.__typora.dom.window.document) || document)";
  const waitVisible = (selector, timeout = 20000) => page.waitForFunction(({ sel, expr }) => {
    const d = eval(expr); const el = d.querySelector(sel); return !!el && !el.hidden;
  }, { sel: selector, expr: docExpr }, { timeout });
  const waitHidden = (selector, timeout = 10000) => page.waitForFunction(({ sel, expr }) => {
    const d = eval(expr); const el = d.querySelector(sel); return !el || el.hidden;
  }, { sel: selector, expr: docExpr }, { timeout });
  const clickSel = async (selector) => {
    const ok = await page.evaluate(({ sel, expr }) => {
      const d = eval(expr); const el = d.querySelector(sel); if (!el) return false;
      el.dispatchEvent({ type: 'click', bubbles: true }); return true;
    }, { sel: selector, expr: docExpr });
    if (!ok) throw new Error('click target missing: ' + selector);
  };
  const setState = (label) => page.evaluate((s) => { globalThis.__typoraMeasureAuditState = s; }, label);
  const step = async (steps, label, action, waitFn, settleMs) => {
    await setState(label);
    const before = await takeSnap(page);
    await action();
    if (waitFn) await waitFn();
    if (settleMs) await page.waitForTimeout(settleMs);
    const after = await takeSnap(page);
    steps.push({ label, before, after });
    return { before, after };
  };
  const navigate = async () => {
    const steps = [];
    await step(steps, 'help', () => clickSel('[data-action="help"]'), () => waitVisible('#screen-help'), 200);
    await step(steps, 'help-back', () => clickSel('#screen-help [data-back]'), () => waitVisible('#screen-title'), 150);
    await step(steps, 'settings', () => clickSel('[data-action="settings"]'), () => waitVisible('#screen-settings'), 200);
    await step(steps, 'settings-back', () => clickSel('#screen-settings [data-back]'), () => waitVisible('#screen-title'), 150);
    await step(steps, 'deck', () => clickSel('[data-action="play"]'), () => waitVisible('#screen-deck'), 300);
    await step(steps, 'battle', () => clickSel('#start-battle'), () => waitVisible('#screen-battle'), 650);
    let paused = false;
    await setState('battle-pause');
    const beforePause = await takeSnap(page);
    const hasPauseBtn = await page.evaluate(({ expr }) => {
      const d = eval(expr); const el = d.querySelector('#pause-btn'); if (!el) return false;
      el.dispatchEvent({ type: 'click', bubbles: true }); return true;
    }, { expr: docExpr });
    if (hasPauseBtn) {
      await waitVisible('#pause-modal', 3000);
      await page.waitForTimeout(200);
      const afterPause = await takeSnap(page);
      steps.push({ label: 'battle-pause', before: beforePause, after: afterPause });
      paused = true;
    }
    if (paused) {
      await step(steps, 'battle-resume', () => clickSel('#resume-btn'), () => waitHidden('#pause-modal', 5000), 1200);
    }
    await step(steps, 'battle-sample', async () => {}, null, 200);
    return steps;
  };
  // 稳态 idle 回归：在 battle 正常推进期采集 timer / elixir 文本变化对应的模板 trace 事件。
  // 早停于同时捕到 timer 与 elixir 事件；最坏等待 maxMs。只读 trace/文本，不改页面状态。
  const captureSteadyElixir = (maxMs = 8000) => page.evaluate(async ({ expr, maxMs }) => {
    const d = eval(expr);
    const textOf = (sel) => {
      const el = d.querySelector(sel);
      return el ? String(el.textContent == null ? '' : el.textContent).trim() : null;
    };
    const tr0 = Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : [];
    const startTrace = tr0.length;
    let cursor = startTrace;
    let lastTimer = textOf('#timer');
    let lastCount = textOf('#elixir-count');
    let pendingTimer = false;
    let pendingElixir = false;
    const events = [];
    const startedAt = performance.now();
    await new Promise((resolve) => {
      const poll = setInterval(() => {
        const tm = textOf('#timer');
        const ct = textOf('#elixir-count');
        if (tm !== lastTimer) { lastTimer = tm; pendingTimer = true; }
        if (ct !== lastCount) { lastCount = ct; pendingElixir = true; }
        const tr = Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : [];
        while (cursor < tr.length) {
          const e = tr[cursor] || {};
          cursor += 1;
          const kind = pendingTimer && pendingElixir ? 'both' : pendingTimer ? 'timer' : pendingElixir ? 'elixir' : 'unknown';
          events.push({
            index: cursor - 1, kind,
            opsSetText: Number(e.opsSetText) || 0, opsSetStyle: Number(e.opsSetStyle) || 0,
            nodes: Number(e.nodes) || 0, upserts: Number(e.upserts) || 0,
            templateHits: Number(e.templateHits) || 0, templateMisses: Number(e.templateMisses) || 0,
            templateEntries: Number(e.templateEntries) || 0, templateBytes: Number(e.templateBytes) || 0,
            reflow: Number(e.reflowNodes) || 0, cacheHits: Number(e.cacheHits) || 0, cacheMisses: Number(e.cacheMisses) || 0,
            atMs: +(performance.now() - startedAt).toFixed(1),
          });
          pendingTimer = false;
          pendingElixir = false;
        }
        const hasTimer = events.some((e) => e.kind === 'timer' || e.kind === 'both');
        const hasElixir = events.some((e) => e.kind === 'elixir' || e.kind === 'both');
        if ((hasTimer && hasElixir) || performance.now() - startedAt >= maxMs) {
          clearInterval(poll);
          resolve();
        }
      }, 25);
    });
    return {
      startTrace,
      endTrace: Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace.length : 0,
      elapsedMs: +(performance.now() - startedAt).toFixed(1),
      timer: textOf('#timer'), count: textOf('#elixir-count'), events,
    };
  }, { expr: docExpr, maxMs });
  return { setState, navigate, waitVisible, waitHidden, captureSteadyElixir };
}

async function readTail(page) {
  return page.evaluate(() => {
    const a = globalThis.__typoraV2PrewarmAdapter;
    const audit = globalThis.__typoraMeasureAudit || { hits: {}, events: [] };
    const trace = Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : [];
    return {
      events: audit.events || [],
      hits: audit.hits || {},
      probe: globalThis.__typoraKernelV2Probe ? JSON.parse(JSON.stringify(globalThis.__typoraKernelV2Probe)) : null,
      templateStats: a && typeof a.getTemplateStats === 'function' ? a.getTemplateStats() : null,
      registry: a && a.registry && typeof a.registry.stats === 'function' ? a.registry.stats() : null,
      adapter: a ? {
        enabled: a.enabled === true, size: a.size, metricsSeen: a.metricsSeen,
        preloadAccepted: a.preloadAccepted, preloadRejected: a.preloadRejected,
        pendingTemplateWarm: a.pendingTemplateWarm,
        measureRev: a.measure && typeof a.measure.getMetricsRev === 'function' ? a.measure.getMetricsRev() : null,
      } : null,
      trace: trace.map((entry) => ({
        reset: entry.reset === true, delta: entry.delta !== false,
        fullRemeasure: entry.fullRemeasure === true,
        templateHits: entry.templateHits, templateMisses: entry.templateMisses,
        templateEntries: entry.templateEntries, templateBytes: entry.templateBytes,
        textBatch: entry.textBatch || null,
      })),
      profiler: globalThis.__typoraMeasureProfiler && typeof globalThis.__typoraMeasureProfiler.snapshot === 'function'
        ? globalThis.__typoraMeasureProfiler.snapshot() : null,
    };
  });
}

async function readAuditEvents(page) {
  return page.evaluate(() => ({
    events: (globalThis.__typoraMeasureAudit && globalThis.__typoraMeasureAudit.events) || [],
    hits: (globalThis.__typoraMeasureAudit && globalThis.__typoraMeasureAudit.hits) || {},
    probe: globalThis.__typoraKernelV2Probe ? JSON.parse(JSON.stringify(globalThis.__typoraKernelV2Probe)) : null,
    traceLen: Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace.length : 0,
  }));
}

function analyzeNav(auditEvents, steps, baseEventsLen) {
  const navSteps = steps.filter((s) => NAV_LABELS.includes(s.label));
  let navMeasureUnique = 0;
  let navAdvancesUnique = 0;
  const stepSummaries = [];
  for (const s of steps) {
    const evs = auditEvents.slice(s.before.eventsLen, s.after.eventsLen);
    const stats = phaseStats(evs);
    const prof = profilerDelta(s.after.profiler, s.before.profiler);
    const tstat = templateStatsDelta(s.after.templateStats, s.before.templateStats);
    const pdelta = probeDelta(s.after.probe, s.before.probe);
    const summary = {
      label: s.label,
      events: { measure: stats.measure, advances: stats.advances },
      profiler: prof,
      measureJsCtxCalls: (Number(s.after.measureJsCtxCalls) || 0) - (Number(s.before.measureJsCtxCalls) || 0),
      templateStats: tstat,
      probe: pdelta,
    };
    stepSummaries.push(summary);
    if (NAV_LABELS.includes(s.label)) {
      navMeasureUnique += stats.measure.uniqueKeys;
      navAdvancesUnique += stats.advances.uniqueKeys;
    }
  }
  const postEvents = auditEvents.slice(baseEventsLen);
  const post = phaseStats(postEvents);
  const residualKeys = {
    measure: [...new Set(postEvents.filter((e) => e && e.phase === 'measure' && e.key != null).map((e) => e.key))].slice(0, 20),
    advances: [...new Set(postEvents.filter((e) => e && e.phase === 'advances' && e.key != null).map((e) => e.key))].slice(0, 20),
  };
  const navTotals = steps.reduce((acc, s) => {
    const d = profilerDelta(s.after.profiler, s.before.profiler);
    if (!d) return acc;
    for (const key of ['nodeMisses', 'nodeAssemblyMisses', 'coldShapingMisses', 'advancesMisses', 'runMisses', 'glyphMisses', 'probeMisses', 'ctxMeasureTextCalls']) {
      acc[key] = +(acc[key] + d[key]).toFixed(4);
    }
    acc.measureJsCtxCalls += (Number(s.after.measureJsCtxCalls) || 0) - (Number(s.before.measureJsCtxCalls) || 0);
    acc.ctxMeasureTextMs = +(acc.ctxMeasureTextMs + d.ctxMeasureTextMs).toFixed(4);
    acc.nodeMaxMissMs = Math.max(acc.nodeMaxMissMs, d.nodeMaxMissMs || 0);
    return acc;
  }, { nodeMisses: 0, nodeAssemblyMisses: 0, coldShapingMisses: 0, advancesMisses: 0, runMisses: 0, glyphMisses: 0, probeMisses: 0, ctxMeasureTextCalls: 0, measureJsCtxCalls: 0, ctxMeasureTextMs: 0, nodeMaxMissMs: 0 });
  const preEvents = auditEvents.slice(0, baseEventsLen);
  const pre = phaseStats(preEvents);
  const totalKeysOf = (events, phase) => new Set((events || []).filter((e) => e && e.phase === phase && e.key != null).map((e) => e.key)).size;
  return {
    steps: stepSummaries,
    prePrewarm: { measure: pre.measure, advances: pre.advances },
    postPrewarm: { measure: post.measure, advances: post.advances, residualKeys },
    navTotals,
    baselineKeys: { measureUnique: navMeasureUnique, advancesUnique: navAdvancesUnique },
    totalUniqueKeys: { measure: totalKeysOf(auditEvents, 'measure'), advances: totalKeysOf(auditEvents, 'advances') },
  };
}

async function main() {
  acquireSlot();
  assertNoChromeLock('start');
  prepareAuditSite();
  log('audit site ready:', site);
  const requireFromRoot = createRequire(path.join(root, 'package.json'));
  const { chromium } = requireFromRoot('playwright');
  const server = createServer((request, response) => {
    let url = decodeURIComponent(String(request.url || '/').split('?')[0]);
    if (url.endsWith('/')) url += 'index.html';
    const file = path.join(site, url);
    if (!file.startsWith(site + path.sep) || !existsSync(file) || statSync(file).isDirectory()) {
      response.statusCode = 404; response.end('not found'); return;
    }
    response.setHeader('content-type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    response.end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const chromePath = process.env.CHROME || (existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : undefined);
  const browser = await chromium.launch({ headless: true, ...(chromePath ? { executablePath: chromePath } : {}) });

  async function openPass(options) {
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(String(error && error.message ? error.message : error)));
    await page.addInitScript(({ seed, disablePrewarm, disableTemplate, kernelV2, prewarmBudgetMs }) => {
      let state = seed >>> 0;
      Math.random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };
      if (prewarmBudgetMs > 0) {
        try { Object.defineProperty(globalThis, '__typoraPrewarmBudgetMs', { value: prewarmBudgetMs, configurable: true, writable: true }); } catch { globalThis.__typoraPrewarmBudgetMs = prewarmBudgetMs; }
      }
      if (disablePrewarm) {
        try { Object.defineProperty(globalThis, '__typoraDisablePrewarm', { value: true, configurable: true, writable: true }); } catch { globalThis.__typoraDisablePrewarm = true; }
      }
      if (disableTemplate) {
        try { Object.defineProperty(globalThis, '__typoraDisableTemplateCache', { value: true, configurable: true, writable: true }); } catch { globalThis.__typoraDisableTemplateCache = true; }
      }
      if (kernelV2) Object.defineProperty(globalThis, '__typoraKernelV2', { value: true, configurable: true, writable: true });
      Object.defineProperty(globalThis, '__typoraKernelV2Probe', { value: {}, configurable: true, writable: true });
      Object.defineProperty(globalThis, '__typoraLayoutTrace', { value: [], configurable: true, writable: true });
      globalThis.__typoraMeasureAudit = { events: [], hits: { measure: 0, advances: 0 }, measureTextCalls: 0 };
      globalThis.__typoraMeasureAuditState = 'boot';
      globalThis.__typoraMeasureProbe = {};
      globalThis.__auditMeasureTextCalls = 0;
      try {
        const orig = CanvasRenderingContext2D.prototype.measureText;
        if (orig) {
          CanvasRenderingContext2D.prototype.measureText = function (text) {
            globalThis.__auditMeasureTextCalls = (globalThis.__auditMeasureTextCalls || 0) + 1;
            return orig.call(this, text);
          };
        }
      } catch { /* ignore */ }
    }, { seed: SEED, disablePrewarm: options.disablePrewarm === true, disableTemplate: options.disableTemplate === true, kernelV2: options.kernelV2 !== false, prewarmBudgetMs: options.functionalPrewarm === true ? FUNCTIONAL_PREWARM_BUDGET_MS : 0 });
    await page.goto(origin + '/typora/clash-royale/index.html', { waitUntil: 'load' });
    await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
    const helpers = makePageHelpers(page);
    await helpers.waitVisible('#screen-title', 120000);
    await page.waitForTimeout(400);
    await helpers.setState('title-loaded');
    const titleSnap = await takeSnap(page);
    return { page, pageErrors, helpers, titleSnap };
  }

  async function waitPrewarm(page) {
    const t0 = Date.now();
    try {
      await page.waitForFunction(() => {
        const s = globalThis.__typoraPrewarmState;
        return !!s && ['done', 'skipped', 'aborted', 'error', 'disabled'].includes(s.status);
      }, null, { timeout: 30000 });
    } catch { /* record timeout state */ }
    return Date.now() - t0;
  }

  async function preparePass(options) {
    const opened = await openPass(options);
    const { page, helpers } = opened;
    const prewarmWaitMs = options.disablePrewarm ? 0 : await waitPrewarm(page);
    await helpers.setState('post-prewarm');
    const baseSnap = await takeSnap(page);
    const prewarmState = await page.evaluate(() => globalThis.__typoraPrewarmState ? JSON.parse(JSON.stringify(globalThis.__typoraPrewarmState)) : null);
    const adapterAfterPrewarm = await readAdapterSummary(page);
    return { ...opened, prewarmWaitMs, baseSnap, prewarmState, adapterAfterPrewarm };
  }

  const passes = {};

  // Pass 1: prewarm-on-default（首访残留 + 模板命中证据）
  assertNoChromeLock('prewarm-on');
  {
    const st = await preparePass({});
    const steps = await st.helpers.navigate();
    const tail = await readTail(st.page);
    const steadyElixir = await st.helpers.captureSteadyElixir(8000);
    const audit = { events: tail.events, hits: tail.hits, probe: tail.probe };
    const adapterFinal = { ...(st.adapterAfterPrewarm || {}), ...(tail.adapter || {}), registry: tail.registry, templateStats: tail.templateStats };
    const analysis = analyzeNav(audit.events, steps, st.baseSnap.eventsLen);
    const finalTemplateStats = adapterFinal ? adapterFinal.templateStats : null;
    const baseTemplateStats = st.baseSnap.templateStats;
    const deckStep = analysis.steps.find((s) => s.label === 'deck');
    const battleStep = analysis.steps.find((s) => s.label === 'battle');
    const trace = tail.trace;
    passes.prewarmOn = {
      pageErrors: st.pageErrors,
      prewarmWaitMs: st.prewarmWaitMs,
      prewarm: summarizePrewarmState(st.prewarmState),
      adapterAfterPrewarm: st.adapterAfterPrewarm,
      adapterFinal,
      baseSnap: { eventsLen: st.baseSnap.eventsLen, templateStats: baseTemplateStats, probe: st.baseSnap.probe, profiler: pickProfiler(st.baseSnap.profiler) },
      finalProbe: audit.probe,
      templateStatsPrewarmToFinal: templateStatsDelta(finalTemplateStats, baseTemplateStats),
      deckStep, battleStep,
      analysis,
      traceTemplate: {
        entries: trace.length,
        withTemplateFields: trace.filter((e) => e.templateEntries != null).length,
        hitEntries: trace.filter((e) => (e.templateHits || 0) > 0).length,
        sumHits: trace.reduce((sum, e) => sum + (e.templateHits || 0), 0),
        sumMisses: trace.reduce((sum, e) => sum + (e.templateMisses || 0), 0),
      },
      steadyElixir,
    };
    await st.page.close();
  }

  // Pass 2: prewarm-off（首访 baseline 分母与 ctx 对照）
  assertNoChromeLock('prewarm-off');
  {
    const st = await preparePass({ disablePrewarm: true });
    const steps = await st.helpers.navigate();
    const tail = await readTail(st.page);
    const audit = { events: tail.events, hits: tail.hits, probe: tail.probe };
    const analysis = analyzeNav(audit.events, steps, st.baseSnap.eventsLen);
    const adapterFinal = { ...(st.adapterAfterPrewarm || {}), ...(tail.adapter || {}), registry: tail.registry, templateStats: tail.templateStats };
    passes.prewarmOff = {
      pageErrors: st.pageErrors,
      prewarm: summarizePrewarmState(st.prewarmState),
      baseSnap: { eventsLen: st.baseSnap.eventsLen, probe: st.baseSnap.probe, profiler: pickProfiler(st.baseSnap.profiler) },
      finalProbe: audit.probe,
      analysis,
      adapterAfterPrewarm: st.adapterAfterPrewarm,
      adapterFinal,
    };
    await st.page.close();
  }

  // Pass 3: disable-template（启动即禁用：warm 不写、live 不查）
  assertNoChromeLock('disable-template');
  {
    const st = await preparePass({ disableTemplate: true, functionalPrewarm: true });
    const steps = await st.helpers.navigate();
    const tail = await readTail(st.page);
    const audit = { events: tail.events, hits: tail.hits, probe: tail.probe };
    const adapterFinal = { ...(st.adapterAfterPrewarm || {}), ...(tail.adapter || {}), registry: tail.registry, templateStats: tail.templateStats };
    const analysis = analyzeNav(audit.events, steps, st.baseSnap.eventsLen);
    passes.disableTemplate = {
      pageErrors: st.pageErrors,
      prewarm: summarizePrewarmState(st.prewarmState),
      adapterAfterPrewarm: st.adapterAfterPrewarm,
      adapterFinal,
      templateStatsPrewarmToFinal: templateStatsDelta(adapterFinal ? adapterFinal.templateStats : null, st.adapterAfterPrewarm ? st.adapterAfterPrewarm.templateStats : null),
      finalProbe: audit.probe,
      analysis,
      pageErrorsCount: st.pageErrors.length,
    };
    await st.page.close();
  }

  // Pass 4: disable-retain（warm 后禁用：保留条目且不再查询/写入）
  assertNoChromeLock('disable-retain');
  {
    const st = await preparePass({ functionalPrewarm: true });
    const entriesBefore = st.adapterAfterPrewarm && st.adapterAfterPrewarm.templateStats ? st.adapterAfterPrewarm.templateStats.entries : 0;
    const statsBefore = st.adapterAfterPrewarm ? st.adapterAfterPrewarm.templateStats : null;
    await st.page.evaluate(() => {
      try { Object.defineProperty(globalThis, '__typoraDisableTemplateCache', { value: true, configurable: true, writable: true }); }
      catch { globalThis.__typoraDisableTemplateCache = true; }
    });
    const steps = await st.helpers.navigate();
    const tail = await readTail(st.page);
    const audit = { events: tail.events, hits: tail.hits, probe: tail.probe };
    const adapterFinal = { ...(st.adapterAfterPrewarm || {}), ...(tail.adapter || {}), registry: tail.registry, templateStats: tail.templateStats };
    const analysis = analyzeNav(audit.events, steps, st.baseSnap.eventsLen);
    passes.disableRetain = {
      pageErrors: st.pageErrors,
      entriesBefore,
      adapterFinal,
      templateStatsDelta: templateStatsDelta(adapterFinal ? adapterFinal.templateStats : null, statsBefore),
      finalProbe: audit.probe,
      analysis,
    };
    await st.page.close();
  }

  // Pass 5: version-mismatch（warm 后 rev 0→1：同会话 Full 重测/registry 失效/旧模板必 miss）
  assertNoChromeLock('version-mismatch');
  {
    const st = await preparePass({ functionalPrewarm: true });
    const beforeInv = await st.page.evaluate(() => {
      const a = globalThis.__typoraV2PrewarmAdapter;
      const root = globalThis.__typora.root;
      const collectIds = (node) => {
        const out = [];
        const walk = (n) => {
          if (!n || n.nodeType !== 1) return;
          out.push(Number.isInteger(n._nodeId) ? n._nodeId : 0);
          for (const child of n.childNodes || []) walk(child);
        };
        walk(node);
        return out;
      };
      return {
        rev: a && a.measure ? a.measure.getMetricsRev() : null,
        registry: a && a.registry && typeof a.registry.stats === 'function' ? a.registry.stats() : null,
        templateStats: a && typeof a.getTemplateStats === 'function' ? a.getTemplateStats() : null,
        probe: globalThis.__typoraKernelV2Probe ? JSON.parse(JSON.stringify(globalThis.__typoraKernelV2Probe)) : null,
        traceLen: Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace.length : 0,
        nodeIds: collectIds(root),
        controller: globalThis.__typoraV2MetricsRevision ? {
          changes: globalThis.__typoraV2MetricsRevision.changes,
          metricsRev: globalThis.__typoraV2MetricsRevision.metricsRev,
          pending: globalThis.__typoraV2MetricsRevision.pendingFullRemeasure,
        } : null,
      };
    });
    const invMeta = await st.page.evaluate(() => {
      const a = globalThis.__typoraV2PrewarmAdapter;
      a.measure.invalidateFontMetrics('template-gate-fonts-ready');
      return { rev: a.measure.getMetricsRev() };
    });
    await st.page.waitForFunction(() => (globalThis.__typoraLayoutTrace || []).some((e) => e && e.fullRemeasure === true), null, { timeout: 4000 }).catch(async () => {
      await st.page.evaluate(() => { if (globalThis.__typora && typeof globalThis.__typora.refresh === 'function') globalThis.__typora.refresh(); });
      await st.page.waitForFunction(() => (globalThis.__typoraLayoutTrace || []).some((e) => e && e.fullRemeasure === true), null, { timeout: 6000 });
    });
    await st.page.waitForTimeout(150);
    const afterInv = await st.page.evaluate(() => {
      const a = globalThis.__typoraV2PrewarmAdapter;
      const root = globalThis.__typora.root;
      const collectIds = (node) => {
        const out = [];
        const walk = (n) => {
          if (!n || n.nodeType !== 1) return;
          out.push(Number.isInteger(n._nodeId) ? n._nodeId : 0);
          for (const child of n.childNodes || []) walk(child);
        };
        walk(node);
        return out;
      };
      const trace = Array.isArray(globalThis.__typoraLayoutTrace) ? globalThis.__typoraLayoutTrace : [];
      const fullEntries = trace.filter((e) => e && e.fullRemeasure === true);
      const reg = a && a.registry;
      return {
        rev: a && a.measure ? a.measure.getMetricsRev() : null,
        registry: reg && typeof reg.stats === 'function' ? reg.stats() : null,
        templateStats: a && typeof a.getTemplateStats === 'function' ? a.getTemplateStats() : null,
        probe: globalThis.__typoraKernelV2Probe ? JSON.parse(JSON.stringify(globalThis.__typoraKernelV2Probe)) : null,
        traceLen: trace.length,
        fullRemeasureEntries: fullEntries.map((e) => ({
          reset: e.reset === true, delta: e.delta !== false,
          templateHits: e.templateHits, templateMisses: e.templateMisses,
          templateEntries: e.templateEntries, templateBytes: e.templateBytes,
          upserts: e.upserts, nodes: e.nodes,
        })),
        nodeIds: collectIds(root),
        profiler: globalThis.__typoraMeasureProfiler && typeof globalThis.__typoraMeasureProfiler.snapshot === 'function'
          ? globalThis.__typoraMeasureProfiler.snapshot() : null,
        controller: globalThis.__typoraV2MetricsRevision ? {
          changes: globalThis.__typoraV2MetricsRevision.changes,
          metricsRev: globalThis.__typoraV2MetricsRevision.metricsRev,
          pending: globalThis.__typoraV2MetricsRevision.pendingFullRemeasure,
        } : null,
      };
    });
    const staleCheck = await st.page.evaluate(({ revBefore, bundlesBefore }) => {
      const a = globalThis.__typoraV2PrewarmAdapter;
      const reg = a.registry;
      const before = reg.stats();
      const res = reg.preload([{
        fontKey: 'gate-font', styleCompactKey: 'gate-style', text: 'gate', variant: '',
        viewportBits: reg.getViewportBits(), metricsRev: revBefore, metrics: { width: 10, ascent: 10, descent: 2 },
      }]);
      const after = reg.stats();
      return {
        accepted: res.accepted, rejected: res.rejected,
        staleRejectedDelta: (after.preloadRejectedByReason['stale-metrics-rev'] || 0) - (before.preloadRejectedByReason['stale-metrics-rev'] || 0),
        metricsRev: after.metricsRev, preloadEntries: after.preloadEntries,
        bundlesDelta: after.bundles - (bundlesBefore || 0),
      };
    }, { revBefore: beforeInv.rev, bundlesBefore: beforeInv.registry ? beforeInv.registry.bundles : 0 });
    const steps = await st.helpers.navigate();
    const tail = await readTail(st.page);
    const audit = { events: tail.events, hits: tail.hits, probe: tail.probe };
    const adapterFinal = { ...(st.adapterAfterPrewarm || {}), ...(tail.adapter || {}), registry: tail.registry, templateStats: tail.templateStats };
    const analysis = analyzeNav(audit.events, steps, 0);
    const deckStep = analysis.steps.find((s) => s.label === 'deck');
    const battleStep = analysis.steps.find((s) => s.label === 'battle');
    const sameNodeIds = beforeInv.nodeIds.length > 0 && JSON.stringify(beforeInv.nodeIds) === JSON.stringify(afterInv.nodeIds);
    passes.versionMismatch = {
      pageErrors: st.pageErrors,
      prewarm: summarizePrewarmState(st.prewarmState),
      beforeInv: { rev: beforeInv.rev, registry: beforeInv.registry, templateStats: beforeInv.templateStats, probe: beforeInv.probe, traceLen: beforeInv.traceLen, controller: beforeInv.controller, nodeIdCount: beforeInv.nodeIds.length },
      invMeta,
      afterInv: {
        rev: afterInv.rev, registry: afterInv.registry, templateStats: afterInv.templateStats, probe: afterInv.probe,
        traceLen: afterInv.traceLen, fullRemeasureEntries: afterInv.fullRemeasureEntries,
        nodeIdCount: afterInv.nodeIds.length, sameNodeIds, controller: afterInv.controller,
        profiler: pickProfiler(afterInv.profiler),
      },
      staleCheck,
      deckStep, battleStep,
      adapterFinal,
      finalProbe: audit.probe,
      templateStatsAfterInvToFinal: templateStatsDelta(adapterFinal ? adapterFinal.templateStats : null, afterInv.templateStats),
      analysis,
      probeDeltaInvToFinal: probeDelta(audit.probe, afterInv.probe),
    };
    await st.page.close();
  }

  // Pass 6/7: 既有切口2 量测审计路径（v1 默认）——历史分母 187/169 与首访残留 0 保持
  assertNoChromeLock('v1-prewarm-on');
  {
    const st = await preparePass({ kernelV2: false, functionalPrewarm: true });
    const steps = await st.helpers.navigate();
    const tail = await readTail(st.page);
    const analysis = analyzeNav(tail.events, steps, st.baseSnap.eventsLen);
    passes.v1PrewarmOn = {
      pageErrors: st.pageErrors,
      prewarm: summarizePrewarmState(st.prewarmState),
      baseSnap: { eventsLen: st.baseSnap.eventsLen, probe: st.baseSnap.probe, profiler: pickProfiler(st.baseSnap.profiler) },
      analysis,
      finalProbe: tail.probe,
    };
    await st.page.close();
  }
  assertNoChromeLock('v1-prewarm-off');
  {
    const st = await preparePass({ disablePrewarm: true, kernelV2: false });
    const steps = await st.helpers.navigate();
    const tail = await readTail(st.page);
    const analysis = analyzeNav(tail.events, steps, st.baseSnap.eventsLen);
    passes.v1PrewarmOff = {
      pageErrors: st.pageErrors,
      prewarm: summarizePrewarmState(st.prewarmState),
      baseSnap: { eventsLen: st.baseSnap.eventsLen, probe: st.baseSnap.probe, profiler: pickProfiler(st.baseSnap.profiler) },
      analysis,
      finalProbe: tail.probe,
    };
    await st.page.close();
  }

  await browser.close();
  await new Promise((resolve) => server.close(resolve));

  const on = passes.prewarmOn;
  const off = passes.prewarmOff;
  const dis = passes.disableTemplate;
  const ret = passes.disableRetain;
  const ver = passes.versionMismatch;
  const warmV2 = on.prewarm && on.prewarm.v2 ? on.prewarm.v2 : {};
  const warmStats = {
    templateWarmed: warmV2.templateWarmed || 0, templateSkipped: warmV2.templateSkipped || 0,
    templatePending: warmV2.templatePending || 0, templateEntries: warmV2.templateEntries || 0,
    templateBytes: warmV2.templateBytes || 0, templateHits: warmV2.templateHits || 0, templateMisses: warmV2.templateMisses || 0,
    skippedReasons: warmV2.skippedReasons || {},
  };
  const warmVariants = {
    total: warmV2.templateVariantsTotal || 0,
    warmed: warmV2.templateVariantsWarmed || 0,
    skipped: warmV2.templateVariantsSkipped || 0,
  };
  const postDelta = templateStatsDelta(on.adapterFinal ? on.adapterFinal.templateStats : null, on.baseSnap.templateStats);
  const probePostDelta = probeDelta(on.finalProbe, on.baseSnap.probe);
  const traceWithFields = on.traceTemplate.withTemplateFields;
  const statsConsistent = probePostDelta.templateHits === postDelta.hits
    && probePostDelta.templateMisses === postDelta.misses
    && traceWithFields > 0;
  const v1On = passes.v1PrewarmOn;
  const v1Off = passes.v1PrewarmOff;
  const v1ResidualMeasure = v1On.analysis.postPrewarm.measure.total;
  const v1ResidualAdvances = v1On.analysis.postPrewarm.advances.total;
  const v1Baseline = v1Off.analysis.baselineKeys;
  const onResidualMeasure = on.analysis.postPrewarm.measure.total;
  const onResidualAdvances = on.analysis.postPrewarm.advances.total;
  const offBaselineMeasure = off.analysis.baselineKeys.measureUnique;
  const offBaselineAdvances = off.analysis.baselineKeys.advancesUnique;
  const offTotalKeys = off.analysis.totalUniqueKeys;
  const onTotalKeys = on.analysis.totalUniqueKeys;
  const onNavProbeDelta = probeDelta(on.finalProbe, on.baseSnap.probe);
  const offNavProbeDelta = probeDelta(off.finalProbe, off.baseSnap.probe);
  const nav = on.analysis.navTotals;
  const warmEntries = warmStats.templateEntries;
  const warmBytes = warmStats.templateBytes;
  // 稳态 idle 回归：elixir 事件 hits>0 且 misses==0；timer 事件保持 2 hits/0 misses。
  const steadyEvents = on.steadyElixir && Array.isArray(on.steadyElixir.events) ? on.steadyElixir.events : [];
  const steadyTimerEvents = steadyEvents.filter((e) => e && (e.kind === 'timer' || e.kind === 'both')
    && e.opsSetText > 0 && e.templateEntries === warmEntries);
  const steadyElixirEvents = steadyEvents.filter((e) => e && (e.kind === 'elixir' || e.kind === 'both')
    && e.opsSetText > 0 && e.templateEntries === warmEntries);
  const steadyTimerOk = steadyTimerEvents.length > 0
    && steadyTimerEvents.every((e) => e.templateHits === 2 && e.templateMisses === 0);
  const steadyElixirOk = steadyElixirEvents.length > 0
    && steadyElixirEvents.every((e) => e.templateHits > 0 && e.templateMisses === 0);
  const verInv = ver.afterInv;
  const verDeck = ver.deckStep ? ver.deckStep.templateStats : { hits: 0, misses: 0, entries: 0, bytes: 0 };
  const verBattle = ver.battleStep ? ver.battleStep.templateStats : { hits: 0, misses: 0, entries: 0, bytes: 0 };
  const verTotalHits = verDeck.hits + verBattle.hits;
  const verTotalMisses = verDeck.misses + verBattle.misses;

  const gates = {
    slotAndChromeLock: { ok: true, note: 'slot acquired/released; chrome.lock absent during all passes' },
  };
  const setGate = (name, ok, detail) => { gates[name] = { ok: !!ok, ...detail }; };

  setGate('prewarmBudget', on.prewarm && on.prewarm.status === 'done'
    && Number(on.prewarm.elapsedMs) <= PREWARM_BUDGET_MS && on.prewarm.budgetExceeded === false
    && on.prewarm.budgetMs === PREWARM_BUDGET_MS
    && (on.prewarm.errors || []).length === 0 && (on.pageErrors || []).length === 0,
    { status: on.prewarm && on.prewarm.status, elapsedMs: on.prewarm && on.prewarm.elapsedMs, budgetMs: PREWARM_BUDGET_MS, budgetTier: IS_FULL_TIER ? 'full303' : 'base', budgetExceeded: on.prewarm && on.prewarm.budgetExceeded, errors: on.prewarm && on.prewarm.errors, pageErrors: on.pageErrors });
  setGate('p1PreloadAccepted', Boolean(on.adapterAfterPrewarm && on.adapterAfterPrewarm.preloadAccepted > 0 && on.adapterAfterPrewarm.preloadRejected === 0),
    { accepted: on.adapterAfterPrewarm && on.adapterAfterPrewarm.preloadAccepted, rejected: on.adapterAfterPrewarm && on.adapterAfterPrewarm.preloadRejected });
  setGate('warmFramesWriteOnly', warmStats.templateWarmed > 0 && warmStats.templateHits === 0 && warmStats.templateMisses === 0
    && warmEntries > 0 && warmEntries <= TEMPLATE_MAX_ENTRIES && warmBytes > 0 && warmBytes <= TEMPLATE_OPERATING_BYTES_LIMIT && warmBytes <= TEMPLATE_MAX_BYTES,
    { templateWarmed: warmStats.templateWarmed, templateSkipped: warmStats.templateSkipped, templatePending: warmStats.templatePending, templateEntries: warmEntries, templateBytes: warmBytes, templateHits: warmStats.templateHits, templateMisses: warmStats.templateMisses, skippedReasons: warmStats.skippedReasons, limits: { entries: TEMPLATE_MAX_ENTRIES, bytesOperating: TEMPLATE_OPERATING_BYTES_LIMIT, bytesHard: TEMPLATE_MAX_BYTES }, bytesBudget: bytesBudgetDetail(warmBytes) });
  setGate('hudTemplateVariantsWarm', HUD_VARIANT_COUNT > 0 && HUD_VARIANT_UNKNOWN_CLASSES.length === 0
      && warmVariants.total === HUD_VARIANT_COUNT && warmVariants.warmed === HUD_VARIANT_COUNT && warmVariants.skipped === 0
      && warmStats.templateWarmed > 0 && warmStats.templateHits === 0 && warmStats.templateMisses === 0
      && warmEntries >= EXPECTED_WARM_ENTRIES && warmEntries <= TEMPLATE_MAX_ENTRIES
      && warmBytes > BASE_WARM_BYTES && warmBytes <= TEMPLATE_OPERATING_BYTES_LIMIT && warmBytes <= TEMPLATE_MAX_BYTES
      && onResidualMeasure === 0 && onResidualAdvances === 0
      && on.analysis.baselineKeys.measureUnique === 0 && on.analysis.baselineKeys.advancesUnique === 0,
    { expectedVariants: HUD_VARIANT_COUNT, expectedVariantEntries: HUD_VARIANT_EXPECTED_ENTRIES, variants: warmVariants, warmFramesWriteOnly: { templateWarmed: warmStats.templateWarmed, templateEntries: warmEntries, templateBytes: warmBytes, templateHits: warmStats.templateHits, templateMisses: warmStats.templateMisses }, entriesBudget: { baseline: BASE_WARM_ENTRIES, expectedMin: EXPECTED_WARM_ENTRIES, limit: TEMPLATE_MAX_ENTRIES }, bytesBudget: { baseline: BASE_WARM_BYTES, ...bytesBudgetDetail(warmBytes) }, residual: { v2Measure: onResidualMeasure, v2Advances: onResidualAdvances, navMeasureUnique: on.analysis.baselineKeys.measureUnique, navAdvancesUnique: on.analysis.baselineKeys.advancesUnique } });
  setGate('resetRetainsEntries', warmEntries > 0 && on.analysis && Boolean(on.adapterAfterPrewarm && on.adapterAfterPrewarm.templateStats && on.adapterAfterPrewarm.templateStats.entries > 0),
    { warmTemplateEntries: warmEntries, adapterAfterPrewarmEntries: on.adapterAfterPrewarm && on.adapterAfterPrewarm.templateStats && on.adapterAfterPrewarm.templateStats.entries });
  setGate('firstDeckInsertTemplateHit', Boolean(on.deckStep && on.deckStep.templateStats.hits > 0 && on.deckStep.templateStats.entries > 0 && on.deckStep.templateStats.entries <= TEMPLATE_MAX_ENTRIES && on.deckStep.templateStats.bytes <= TEMPLATE_OPERATING_BYTES_LIMIT && on.deckStep.templateStats.bytes <= TEMPLATE_MAX_BYTES),
    { deck: on.deckStep && on.deckStep.templateStats, probe: on.deckStep && on.deckStep.probe });
  setGate('firstBattleInsertTemplateHit', Boolean(on.battleStep && on.battleStep.templateStats.hits > 0 && on.battleStep.templateStats.entries > 0 && on.battleStep.templateStats.entries <= TEMPLATE_MAX_ENTRIES && on.battleStep.templateStats.bytes <= TEMPLATE_OPERATING_BYTES_LIMIT && on.battleStep.templateStats.bytes <= TEMPLATE_MAX_BYTES),
    { battle: on.battleStep && on.battleStep.templateStats, probe: on.battleStep && on.battleStep.probe });
  setGate('templateStatsConsistent', statsConsistent,
    { statsTotalDelta: postDelta, probeTotalDelta: probePostDelta, traceWithTemplateFields: traceWithFields, traceHitEntries: on.traceTemplate.hitEntries, traceSumHits: on.traceTemplate.sumHits, traceSumMisses: on.traceTemplate.sumMisses });
  const a1Battle = on.battleStep && on.battleStep.templateStats ? on.battleStep.templateStats : { hits: 0, misses: 0, entries: 0, bytes: 0, frames: 0 };
  const a1Deck = on.deckStep && on.deckStep.templateStats ? on.deckStep.templateStats : { hits: 0, misses: 0, entries: 0, bytes: 0, frames: 0 };
  const a1BattleProbe = on.battleStep && on.battleStep.probe ? on.battleStep.probe : {};
  const a1DeckProbe = on.deckStep && on.deckStep.probe ? on.deckStep.probe : {};
  const a1HitReconciled = Boolean(
    a1Battle.hits > 0 && a1Deck.hits > 0
    && a1Deck.hits === A0_TEMPLATE_HIT_BASELINE.deckHits && a1Deck.misses === A0_TEMPLATE_HIT_BASELINE.deckMisses
    && a1Battle.hits === A1_TEMPLATE_HIT_EXPECTED.battleHits && a1Battle.misses === A1_TEMPLATE_HIT_EXPECTED.battleMisses
    && postDelta.hits === A1_TEMPLATE_HIT_EXPECTED.postHits && postDelta.misses === A1_TEMPLATE_HIT_EXPECTED.postMisses
    && a1Battle.misses < A0_TEMPLATE_HIT_BASELINE.battleMisses
    && (a1Battle.hits + a1Battle.misses) < (A0_TEMPLATE_HIT_BASELINE.battleHits + A0_TEMPLATE_HIT_BASELINE.battleMisses)
    && a1Battle.hits === a1BattleProbe.templateHits && a1Battle.misses === a1BattleProbe.templateMisses
    && a1Deck.hits === a1DeckProbe.templateHits && a1Deck.misses === a1DeckProbe.templateMisses
    && postDelta.hits === probePostDelta.templateHits && postDelta.misses === probePostDelta.templateMisses
    && a1Battle.entries === warmEntries && a1Deck.entries === warmEntries && postDelta.entries === warmEntries
    && a1BattleProbe.templateEntries === warmEntries && a1DeckProbe.templateEntries === warmEntries && probePostDelta.templateEntries === warmEntries
  );
  setGate('hudTemplateA1Warm',
    A1_CLOCK_VARIANT_COUNT > 0 && HUD_VARIANT_UNKNOWN_CLASSES.length === 0
      && warmVariants.total === HUD_VARIANT_COUNT && warmVariants.warmed === HUD_VARIANT_COUNT && warmVariants.skipped === 0
      && warmStats.templateWarmed > 0 && warmStats.templateHits === 0 && warmStats.templateMisses === 0
      && warmEntries >= EXPECTED_WARM_ENTRIES && warmEntries <= TEMPLATE_MAX_ENTRIES
      && warmBytes > A0_WARM_BYTES && warmBytes <= TEMPLATE_OPERATING_BYTES_LIMIT && warmBytes <= TEMPLATE_MAX_BYTES
      && a1HitReconciled,
    { a1Class: 'battle-clock', a1ClassVariants: A1_CLOCK_VARIANT_COUNT, expectedVariants: HUD_VARIANT_COUNT, variants: warmVariants, classDemand: HUD_VARIANT_CLASSES, expectedVariantEntries: HUD_VARIANT_EXPECTED_ENTRIES, expectedWarmEntries: EXPECTED_WARM_ENTRIES,
      warmFramesWriteOnly: { templateWarmed: warmStats.templateWarmed, templateEntries: warmEntries, templateBytes: warmBytes, templateHits: warmStats.templateHits, templateMisses: warmStats.templateMisses },
      entriesBudget: { base: BASE_WARM_ENTRIES, expectedMin: EXPECTED_WARM_ENTRIES, limit: TEMPLATE_MAX_ENTRIES }, bytesBudget: { a0Baseline: A0_WARM_BYTES, ...bytesBudgetDetail(warmBytes) },
      hitReconcile: { baselineA0: A0_TEMPLATE_HIT_BASELINE, expectedA1: A1_TEMPLATE_HIT_EXPECTED, deltaVsA0: { battleHits: a1Battle.hits - A0_TEMPLATE_HIT_BASELINE.battleHits, battleMisses: a1Battle.misses - A0_TEMPLATE_HIT_BASELINE.battleMisses, battleProbes: (a1Battle.hits + a1Battle.misses) - (A0_TEMPLATE_HIT_BASELINE.battleHits + A0_TEMPLATE_HIT_BASELINE.battleMisses), postHits: postDelta.hits - A0_TEMPLATE_HIT_BASELINE.postHits, postMisses: postDelta.misses - A0_TEMPLATE_HIT_BASELINE.postMisses }, battle: a1Battle, battleProbe: { templateHits: a1BattleProbe.templateHits, templateMisses: a1BattleProbe.templateMisses, templateEntries: a1BattleProbe.templateEntries }, deck: a1Deck, deckProbe: { templateHits: a1DeckProbe.templateHits, templateMisses: a1DeckProbe.templateMisses, templateEntries: a1DeckProbe.templateEntries }, postPrewarmDelta: postDelta, probePostDelta, reconciled: a1HitReconciled } });
  setGate('hudTemplateFull303Warm',
    IS_FULL_TIER
      && HUD_VARIANT_COUNT === FULL_TIER_VARIANT_COUNT
      && warmVariants.total === HUD_VARIANT_COUNT && warmVariants.warmed === HUD_VARIANT_COUNT && warmVariants.skipped === 0
      && warmStats.templateWarmed > 0 && warmStats.templateHits === 0 && warmStats.templateMisses === 0
      && warmEntries >= EXPECTED_WARM_ENTRIES && warmEntries <= TEMPLATE_MAX_ENTRIES
      && warmBytes > A1_78_WARM_BYTES && warmBytes <= TEMPLATE_OPERATING_BYTES_LIMIT && warmBytes <= TEMPLATE_MAX_BYTES
      && on.prewarm && on.prewarm.status === 'done' && on.prewarm.budgetMs === PREWARM_BUDGET_MS_FULL
      && Number(on.prewarm.elapsedMs) <= PREWARM_BUDGET_MS_FULL && on.prewarm.budgetExceeded === false
      && on.prewarm.total === 763 && on.prewarm.completed === 763
      && onResidualMeasure === 0 && onResidualAdvances === 0
      && on.analysis.baselineKeys.measureUnique === 0 && on.analysis.baselineKeys.advancesUnique === 0
      && v1ResidualMeasure === 0 && v1ResidualAdvances === 0
      && v1Baseline.measureUnique === 187 && v1Baseline.advancesUnique === 169
      && a1HitReconciled,
    { fullTier: IS_FULL_TIER, expectedVariants: FULL_TIER_VARIANT_COUNT, a1ClassVariants: A1_CLOCK_VARIANT_COUNT, variants: warmVariants, classDemand: HUD_VARIANT_CLASSES, expectedVariantEntries: HUD_VARIANT_EXPECTED_ENTRIES, expectedWarmEntries: EXPECTED_WARM_ENTRIES,
      warmFramesWriteOnly: { templateWarmed: warmStats.templateWarmed, templateEntries: warmEntries, templateBytes: warmBytes, templateHits: warmStats.templateHits, templateMisses: warmStats.templateMisses },
      entriesBudget: { base: BASE_WARM_ENTRIES, expectedMin: EXPECTED_WARM_ENTRIES, limit: TEMPLATE_MAX_ENTRIES }, bytesBudget: { a1_78Baseline: A1_78_WARM_BYTES, ...bytesBudgetDetail(warmBytes) },
      prewarm: { elapsedMs: on.prewarm && on.prewarm.elapsedMs, budgetMs: on.prewarm && on.prewarm.budgetMs, budgetTier: on.prewarm && on.prewarm.budgetTier, budgetExceeded: on.prewarm && on.prewarm.budgetExceeded, total: on.prewarm && on.prewarm.total, completed: on.prewarm && on.prewarm.completed },
      residual: { v2Measure: onResidualMeasure, v2Advances: onResidualAdvances, navMeasureUnique: on.analysis.baselineKeys.measureUnique, navAdvancesUnique: on.analysis.baselineKeys.advancesUnique, v1Measure: v1ResidualMeasure, v1Advances: v1ResidualAdvances, v1Baseline },
      hitReconcile: { baselineA0: A0_TEMPLATE_HIT_BASELINE, expectedA1: A1_TEMPLATE_HIT_EXPECTED, computed: a1HitReconciled, battle: a1Battle, battleProbe: { templateHits: a1BattleProbe.templateHits, templateMisses: a1BattleProbe.templateMisses, templateEntries: a1BattleProbe.templateEntries }, deck: a1Deck, postPrewarmDelta: postDelta, probePostDelta } });
  setGate('templateBytesLayeredBudget',
    warmBytes > A1_78_WARM_BYTES && warmBytes <= TEMPLATE_OPERATING_BYTES_LIMIT && warmBytes <= TEMPLATE_MAX_BYTES,
    { ...bytesBudgetDetail(warmBytes), note: '50MiB=52428800 硬顶安全阀；12MiB 为完整303运营预期（elixir 根改指 .elixir-orb 后实测约4.99MB/4,994,920 B）；运营量级门<=6MiB 且如实单列余量；非填充目标' });
  setGate('steadyElixirTemplateHit', steadyTimerOk && steadyElixirOk,
    { timerOk: steadyTimerOk, elixirOk: steadyElixirOk, timerEvents: steadyTimerEvents, elixirEvents: steadyElixirEvents, allEvents: steadyEvents, elapsedMs: on.steadyElixir && on.steadyElixir.elapsedMs, timer: on.steadyElixir && on.steadyElixir.timer, count: on.steadyElixir && on.steadyElixir.count, note: '稳态 idle 回归：elixir 事件 hits>0 且 misses==0；timer 事件保持 2 hits/0 misses' });
  setGate('p3BatchedYield',
    IS_FULL_TIER && Boolean(on.prewarm)
      && Number(on.prewarm.slices) >= 50
      && Number(on.prewarm.maxSliceMs) > 0 && Number(on.prewarm.maxSliceMs) <= 200
      && Number(on.prewarm.v2 && on.prewarm.v2.templateCursorYields) >= 8
      && Number(on.prewarm.v2 && on.prewarm.v2.templateCursorSteps) >= 10
      && Boolean(on.prewarm.stageMs && Number(on.prewarm.stageMs.P3) > 0),
    { fullTier: IS_FULL_TIER, slices: on.prewarm && on.prewarm.slices, maxSliceMs: on.prewarm && on.prewarm.maxSliceMs, p3Ms: on.prewarm && on.prewarm.stageMs && on.prewarm.stageMs.P3, cursorSteps: on.prewarm && on.prewarm.v2 && on.prewarm.v2.templateCursorSteps, cursorYields: on.prewarm && on.prewarm.v2 && on.prewarm.v2.templateCursorYields, sliceLogTail: on.prewarm && Array.isArray(on.prewarm.sliceLog) ? on.prewarm.sliceLog.slice(-6) : [], note: 'P3 变体游标分批/让出；单 P3 item 跨分片推进，763 口径不变' });
  setGate('firstVisitResidualZero', onResidualMeasure === 0 && onResidualAdvances === 0 && on.analysis.baselineKeys.measureUnique === 0 && on.analysis.baselineKeys.advancesUnique === 0
    && v1ResidualMeasure === 0 && v1ResidualAdvances === 0 && v1On.analysis.baselineKeys.measureUnique === 0 && v1On.analysis.baselineKeys.advancesUnique === 0,
    { v2: { residualMeasure: onResidualMeasure, residualAdvances: onResidualAdvances, residualKeys: on.analysis.postPrewarm.residualKeys, onNavUnique: on.analysis.baselineKeys, baselineOff: { navUnique: { measure: offBaselineMeasure, advances: offBaselineAdvances }, totalUnique: offTotalKeys } }, v1: { residualMeasure: v1ResidualMeasure, residualAdvances: v1ResidualAdvances, residualKeys: v1On.analysis.postPrewarm.residualKeys, onNavUnique: v1On.analysis.baselineKeys, baselineOff: v1Baseline } });
  setGate('baselineResidual187_169', v1Baseline.measureUnique === 187 && v1Baseline.advancesUnique === 169,
    { v1Baseline, expected: { measure: 187, advances: 169 }, v2BaselineNav: { measure: offBaselineMeasure, advances: offBaselineAdvances }, note: '187/169 为既有切口2（v1 默认）分母；v2 observer 初始 fullHiddenWalk 把隐藏屏量测前移，导航段分母如实列在 v2BaselineNav' });
  setGate('firstVisitCtxProbeZero', nav.measureJsCtxCalls === 0 && nav.probeMisses === 0 && nav.coldShapingMisses === 0
    && nav.runMisses === 0 && nav.glyphMisses === 0 && nav.advancesMisses === 0 && nav.nodeMisses === nav.nodeAssemblyMisses,
    { navTotals: nav, nodeMissesAllowedAsAssembly: nav.nodeMisses === nav.nodeAssemblyMisses, profilerCtxIncludesRenderer: { ctxMeasureTextCalls: nav.ctxMeasureTextCalls, ctxMeasureTextMs: nav.ctxMeasureTextMs } });
  setGate('l2bCacheBudget', Boolean(on.baseSnap && on.baseSnap.profiler && on.baseSnap.profiler.cacheBytesTotal <= L2B_MAX_BYTES),
    { cacheBytesTotal: on.baseSnap && on.baseSnap.profiler && on.baseSnap.profiler.cacheBytesTotal, limit: L2B_MAX_BYTES });
  setGate('disableTemplateNoWriteNoQuery', Boolean(dis.templateStatsPrewarmToFinal.hits === 0 && dis.templateStatsPrewarmToFinal.misses === 0
    && dis.adapterFinal && dis.adapterFinal.templateStats && dis.adapterFinal.templateStats.entries === 0
    && dis.adapterFinal.templateStats.bytes === 0
    && ((dis.finalProbe && dis.finalProbe.templateHits) || 0) === 0
    && ((dis.finalProbe && dis.finalProbe.templateEntries) || 0) === 0
    && dis.prewarm && dis.prewarm.v2 && dis.prewarm.v2.templateWarmed === 0),
    { prewarmV2: dis.prewarm && dis.prewarm.v2, templateStatsDelta: dis.templateStatsPrewarmToFinal, adapterFinalStats: dis.adapterFinal && dis.adapterFinal.templateStats, probe: dis.finalProbe, pageErrors: dis.pageErrors });
  setGate('disableRetainEntries', Boolean(ret.entriesBefore > 0 && ret.templateStatsDelta.hits === 0 && ret.templateStatsDelta.misses === 0
    && ret.templateStatsDelta.entries === ret.entriesBefore && ((ret.finalProbe && ret.finalProbe.templateHits) || 0) === 0),
    { entriesBefore: ret.entriesBefore, templateStatsDelta: ret.templateStatsDelta, probe: ret.finalProbe, pageErrors: ret.pageErrors });
  setGate('versionRevBumpAndFullRemeasure', Boolean(ver.beforeInv.rev === 0 && ver.invMeta.rev === 1 && verInv.rev === 1
    && verInv.registry && verInv.registry.metricsRev === 1 && verInv.registry.preloadEntries === 0
    && ver.staleCheck.accepted === 0 && ver.staleCheck.rejected === 1 && ver.staleCheck.staleRejectedDelta === 1
    && verInv.fullRemeasureEntries.length >= 1 && verInv.fullRemeasureEntries.every((e) => e.reset === true && e.delta === false)
    && verInv.sameNodeIds === true && verInv.controller && verInv.controller.changes >= 1 && verInv.controller.metricsRev === 1),
    { revBefore: ver.beforeInv.rev, invMeta: ver.invMeta, revAfter: verInv.rev, registryBefore: ver.beforeInv.registry, registryAfter: verInv.registry, staleCheck: ver.staleCheck, fullRemeasureEntries: verInv.fullRemeasureEntries, sameNodeIds: verInv.sameNodeIds, controllerBefore: ver.beforeInv.controller, controllerAfter: verInv.controller });
  setGate('versionOldTemplateMiss', Boolean(verDeck.hits === 0 && verBattle.hits === 0 && (verDeck.misses + verBattle.misses) > 0
    && (verDeck.entries >= 1 || verBattle.entries >= 1)),
    { deck: verDeck, battle: verBattle, totalHits: verTotalHits, totalMisses: verTotalMisses, entries: Math.max(verDeck.entries || 0, verBattle.entries || 0) });
  setGate('protocolErrorZero', Boolean(((on.finalProbe && on.finalProbe.protocol_error) || 0) === 0
    && onNavProbeDelta.resync === 0 && onNavProbeDelta.protocol_error === 0
    && offNavProbeDelta.resync === 0 && offNavProbeDelta.protocol_error === 0
    && ver.probeDeltaInvToFinal.protocol_error === 0 && ver.probeDeltaInvToFinal.resync === 0
    && ((dis.finalProbe && dis.finalProbe.protocol_error) || 0) === 0
    && ((off.finalProbe && off.finalProbe.protocol_error) || 0) === 0),
    { onProbe: on.finalProbe, onNavDelta: onNavProbeDelta, offProbe: off.finalProbe, offNavDelta: offNavProbeDelta, disableProbe: dis.finalProbe, versionProbeDelta: ver.probeDeltaInvToFinal, note: 'browser fixture boot resync=2 既有值；导航增量 resync/protocol_error=0' });
  setGate('noPageErrors', [on, off, dis, ret, ver, v1On, v1Off].every((p) => !p.pageErrors || p.pageErrors.length === 0),
    { prewarmOn: on.pageErrors, prewarmOff: off.pageErrors, disableTemplate: dis.pageErrors, disableRetain: ret.pageErrors, versionMismatch: ver.pageErrors, v1PrewarmOn: v1On.pageErrors, v1PrewarmOff: v1Off.pageErrors });

  const report = {
    tool: 'b18-step2c-template-gate',
    generatedAt: new Date().toISOString(),
    viewport: VIEWPORT,
    seed: SEED,
    fixture: 'out/performance-fixtures/site → out/template-gate/site',
    manifest: 'tools/warm-manifests/clash-royale.json',
    note: '功能门（slots 并发位，不占 chrome.lock）；非锁窗计时门',
    gates,
    ok: Object.values(gates).every((g) => g && g.ok === true),
    summary: {
      prewarm: { status: on.prewarm && on.prewarm.status, elapsedMs: on.prewarm && on.prewarm.elapsedMs, budgetExceeded: on.prewarm && on.prewarm.budgetExceeded, skipped: on.prewarm && on.prewarm.skipped, skipReasons: on.prewarm && on.prewarm.skipReasons, p1: { textMeasured: on.prewarm && on.prewarm.textMeasured, textEntries: on.prewarm && on.prewarm.textEntries, dynamicSamples: on.prewarm && on.prewarm.dynamicSamples, runPreloaded: on.prewarm && on.prewarm.runPreloaded, runHitsOnPreload: on.prewarm && on.prewarm.runHitsOnPreload, glyphAdvancesPreloaded: on.prewarm && on.prewarm.glyphAdvancesPreloaded, advancesWarmed: on.prewarm && on.prewarm.advancesWarmed }, p3: warmStats },
      residual: { prewarmOn: { measure: onResidualMeasure, advances: onResidualAdvances, navUnique: on.analysis.baselineKeys }, prewarmOffBaseline: { navUnique: { measure: offBaselineMeasure, advances: offBaselineAdvances }, totalUnique: offTotalKeys }, offPrePrewarm: off.analysis.prePrewarm, navTotals: nav, v1: { prewarmOn: { measure: v1ResidualMeasure, advances: v1ResidualAdvances, navUnique: v1On.analysis.baselineKeys }, prewarmOffBaseline: v1Baseline, prewarm: { status: v1On.prewarm && v1On.prewarm.status, elapsedMs: v1On.prewarm && v1On.prewarm.elapsedMs, textMeasured: v1On.prewarm && v1On.prewarm.textMeasured } } },
      template: { afterPrewarm: { entries: warmEntries, bytes: warmBytes }, deck: on.deckStep && on.deckStep.templateStats, battle: on.battleStep && on.battleStep.templateStats, postPrewarmDelta: postDelta, steadyElixir: { ok: steadyTimerOk && steadyElixirOk, timerOk: steadyTimerOk, elixirOk: steadyElixirOk, elapsedMs: on.steadyElixir && on.steadyElixir.elapsedMs, timer: on.steadyElixir && on.steadyElixir.timer, count: on.steadyElixir && on.steadyElixir.count, timerEvents: steadyTimerEvents, elixirEvents: steadyElixirEvents } },
      versionMismatch: { revBefore: ver.beforeInv.rev, revAfter: verInv.rev, deck: verDeck, battle: verBattle, fullRemeasure: verInv.fullRemeasureEntries, staleCheck: ver.staleCheck },
      disable: { startup: { stats: dis.adapterFinal && dis.adapterFinal.templateStats, prewarmV2: dis.prewarm && dis.prewarm.v2 }, afterWarm: { entriesBefore: ret.entriesBefore, delta: ret.templateStatsDelta } },
    },
    passes,
  };
  mkdirSync(outDir, { recursive: true });
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  log('report=' + reportPath);
  for (const [name, gate] of Object.entries(gates)) log((gate.ok ? 'PASS' : 'FAIL') + ' ' + name + ' ' + JSON.stringify(gate).slice(0, 500));
  log('ok=' + report.ok + ' elapsed=' + ((Date.now() - startMs) / 1000).toFixed(1) + 's');
  if (!report.ok) process.exitCode = 1;
}

const startMs = Date.now();
try {
  await main();
} catch (error) {
  console.error('[template-gate] failed:', error && error.stack ? error.stack : error);
  process.exitCode = 1;
} finally {
  releaseSlot();
}
