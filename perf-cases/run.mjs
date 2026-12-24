import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { metricsProbeSource, collectEngineMetrics, startMetricsProbe, summarizeFrames } from './lib/metrics-adapter.mjs';
import { summarizeCpuProfile } from './lib/cpuprofile-summary.mjs';
import { buildHints } from './lib/hints.mjs';
import { evaluateGate, computeWindowValid } from './lib/gate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const args = { out: '', only: null, trials: 1, pairs: 0, gate: false, functionalOnly: false, viewport: null, exclusiveTiming: false, exclusive: false, useLock: false, profile: false, baseline: '', saveFrames: false };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--out') args.out = process.argv[++i] || '';
  else if (a === '--only') args.only = String(process.argv[++i] || '').split(',').filter(Boolean);
  else if (a === '--trials') args.trials = Math.max(1, Math.min(6, parseInt(process.argv[++i] || '1', 10) || 1));
  else if (a === '--pairs') args.pairs = Math.max(0, parseInt(process.argv[++i] || '0', 10) || 0);
  else if (a === '--gate') args.gate = true;
  else if (a === '--functional-only') args.functionalOnly = true;
  else if (a === '--exclusive-timing') args.exclusiveTiming = true;
  else if (a === '--exclusive' || a === '--use-lock') { args.exclusive = true; args.useLock = true; }
  else if (a === '--profile') args.profile = true;
  else if (a === '--save-frames') args.saveFrames = true;
  else if (a === '--baseline') args.baseline = process.argv[++i] || '';
  else if (a === '--viewport') { const [w, h] = String(process.argv[++i] || '').split('x').map(Number); if (w > 0 && h > 0) args.viewport = { width: w, height: h }; }
  else if (a.startsWith('--')) throw new Error('unknown arg ' + a);
}
if (!args.out || !path.isAbsolute(args.out)) { console.error('[perf-cases] --out 必须是绝对路径'); process.exit(2); }
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const GAMES_ROOT = process.env.TYPORA_GAMES_ROOT ? path.resolve(process.env.TYPORA_GAMES_ROOT) : path.resolve(root, '..', 'games');
const NM_DIR = process.env.TYPORA_NODE_MODULES ? path.resolve(process.env.TYPORA_NODE_MODULES) : path.join(root, 'node_modules');
const TEAM_DIR = process.env.TYPORA_TEAM_DIR ? path.resolve(process.env.TYPORA_TEAM_DIR) : path.resolve(root, '..', '.team');
const SLOTS_DIR = path.join(TEAM_DIR, 'slots');
const CHROME_LOCK = path.join(TEAM_DIR, 'chrome.lock');
const req = createRequire(path.join(NM_DIR, 'noop.js'));
const { chromium } = req('playwright');
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8', '.json':'application/json', '.css':'text/css; charset=utf-8', '.wasm':'application/wasm', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.svg':'image/svg+xml', '.glb':'model/gltf-binary', '.bin':'application/octet-stream', '.mp3':'audio/mpeg', '.woff':'font/woff', '.woff2':'font/woff2', '.ttf':'font/ttf', '.ico':'image/x-icon' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function activeSlotCount() {
  try { return fs.readdirSync(SLOTS_DIR).filter(n => !n.includes('released') && n !== 'README.md' && !n.startsWith('V5-CLEANUP')).length; } catch { return 0; }
}
function chromeCount() {
  try {
    const out = execSync('powershell -NoProfile -Command "(Get-Process chrome -ErrorAction SilentlyContinue | Measure-Object).Count"', { encoding: 'utf8', timeout: 15000 });
    return parseInt(String(out).trim(), 10) || 0;
  } catch { return -1; }
}
function gitSha() {
  try { return execSync('git rev-parse HEAD', { cwd: root, encoding: 'utf8' }).trim(); } catch { return 'unknown'; }
}
function wasmSha256() {
  const p = path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm');
  try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch { return 'unknown'; }
}
function readCurrentLockPid() {
  try {
    const raw = fs.readFileSync(CHROME_LOCK, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.pid === 'number' ? parsed.pid : null;
  } catch { return null; }
}
function verifyExclusiveLockOwnership(held) {
  if (!held) return false;
  const ok = readCurrentLockPid() === process.pid;
  if (!ok) {
    held.lockHeldThroughout = false;
    held.lockMissingCount = (held.lockMissingCount || 0) + 1;
  }
  return ok;
}
async function acquireExclusiveLock() {
  const deadline = Date.now() + 20 * 60 * 1000;
  let preSlots = -1, preChrome = -1, lockExists = false;
  while (true) {
    preSlots = activeSlotCount();
    preChrome = chromeCount();
    lockExists = fs.existsSync(CHROME_LOCK);
    if (preSlots === 0 && preChrome === 0 && !lockExists) {
      const checkSlots = activeSlotCount();
      const checkChrome = chromeCount();
      if (checkSlots === 0 && checkChrome === 0 && !fs.existsSync(CHROME_LOCK)) {
        preSlots = checkSlots; preChrome = checkChrome;
        const payload = JSON.stringify({ owner: 'perf-cases', pid: process.pid, createdAt: new Date().toISOString(), createdAtMs: Date.now(), preSlotsBeforeLock: preSlots, preChromeCount: preChrome }) + '\n';
        let fd = null;
        try {
          fd = fs.openSync(CHROME_LOCK, 'wx');
          fs.writeFileSync(fd, payload, 'utf8');
          fs.closeSync(fd); fd = null;
        } catch (e) {
          if (fd !== null) { try { fs.closeSync(fd); } catch {} }
          if (e && e.code === 'EEXIST') { await sleep(5000); continue; }
          throw e;
        }
        return { preSlotsBeforeLock: preSlots, preChromeCount: preChrome, pid: process.pid, createdAtMs: Date.now(), lockHeldThroughout: true, lockMissingCount: 0, lockReleased: false };
      }
    }
    if (Date.now() >= deadline) throw new Error('exclusive lock preconditions not met after 20min slots=' + preSlots + ' chrome=' + preChrome + ' lockExists=' + lockExists);
    console.log('[perf-cases] exclusive wait: slots=' + preSlots + ' chrome=' + preChrome + ' lockExists=' + lockExists);
    await sleep(15000);
  }
}
function releaseExclusiveLock(held) {
  if (!held) return false;
  const pid = readCurrentLockPid();
  if (pid !== process.pid) {
    held.lockHeldThroughout = false;
    held.lockMissingCount = (held.lockMissingCount || 0) + 1;
    held.lockReleased = false;
    console.log('[perf-cases] lock release skipped: lock missing or foreign pid=' + pid + ' expected=' + process.pid);
    return false;
  }
  try {
    const dst = CHROME_LOCK + '.released-' + Date.now();
    fs.renameSync(CHROME_LOCK, dst);
    held.lockReleased = true;
    held.releasedTo = dst;
    return true;
  } catch (e) {
    held.lockReleased = false;
    held.lockHeldThroughout = false;
    held.releaseError = String(e && e.message || e);
    console.log('[perf-cases] lock release failed: ' + held.releaseError);
    return false;
  }
}
function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    try {
      if (typeof server.closeAllConnections === 'function') { try { server.closeAllConnections(); } catch {} }
      server.close(() => resolve());
    } catch { resolve(); }
  });
}
const buildCache = new Map();
function ensureBuilt(gameId, viewport) {
  const key = gameId + '@' + viewport.width + 'x' + viewport.height;
  if (buildCache.has(key)) return buildCache.get(key);
  const srcDir = path.join(GAMES_ROOT, gameId, 'site');
  const outDir = path.join(args.out, 'build', key.replace(/[@]/g, '_'));
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync(process.execPath, ['tools/build-game.mjs', gameId, '--src', srcDir, '--out', outDir, '--viewport', viewport.width + 'x' + viewport.height, '--no-prebake', '--compat-prefix', '../compat/src', '--wasm', '../layout-kernel/dist/layout_kernel.wasm'], { cwd: root, stdio: 'pipe', env: { ...process.env, TYPORA_GAMES_ROOT: GAMES_ROOT } });
  buildCache.set(key, outDir);
  return outDir;
}
function makeServer(routes) {
  const server = http.createServer((rq, res) => {
    const u = decodeURIComponent(String(rq.url || '/').split('?')[0]);
    const p = u.endsWith('/') ? u + 'index.html' : u;
    let file = null;
    for (const [prefix, baseDir] of routes) {
      if (p === prefix || p.startsWith(prefix + '/')) { file = path.join(baseDir, p.slice(prefix.length)); break; }
    }
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.statusCode = 404; res.end('nf'); return; }
    res.setHeader('content-type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.setHeader('cache-control', 'no-store');
    res.end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: 'http://127.0.0.1:' + server.address().port })));
}
function initScript() {
  return `(() => {
    window.__typoraPerf = true;
    const obs = { added: 0, removed: 0, attrs: 0, text: 0 };
    try {
      const mo = new MutationObserver((muts) => {
        for (const m of muts) {
          if (m.type === 'childList') { obs.added += m.addedNodes.length; obs.removed += m.removedNodes.length; }
          else if (m.type === 'attributes') obs.attrs += 1;
          else if (m.type === 'characterData') obs.text += 1;
        }
      });
      mo.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
      window.__perfMutationObserver = mo;
    } catch (e) { window.__perfMutationObserver = null; }
    window.__perfMutations = obs;
    window.__perfRafDeltas = [];
    window.__perfLastRaf = 0;
    window.__perfRafTick = (ts) => {
      if (window.__perfLastRaf) window.__perfRafDeltas.push(ts - window.__perfLastRaf);
      window.__perfLastRaf = ts;
      window.requestAnimationFrame(window.__perfRafTick);
    };
    window.requestAnimationFrame(window.__perfRafTick);
  })()`;
}
function stats(values) {
  const s = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return { n: 0, p50: null, p95: null, p99: null, max: null, mean: null, over25: 0, over40: 0 };
  const at = (q) => +s[Math.min(s.length - 1, Math.floor(s.length * q))].toFixed(2);
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: +s[s.length - 1].toFixed(2), mean: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(2), over25: s.filter(v => v > 25).length, over40: s.filter(v => v > 40).length };
}
function parsePerfLine(line) {
  const out = {};
  const re = /(\w+)=([^\s]+)/g;
  let m;
  while ((m = re.exec(line)) !== null) out[m[1]] = m[2];
  return out;
}
async function readMetrics(page) {
  return page.evaluate(() => {
    const deltas = Array.isArray(window.__perfRafDeltas) ? window.__perfRafDeltas : [];
    const obs = window.__perfMutations || { added: 0, removed: 0, attrs: 0, text: 0 };
    const t = window.__typora;
    return { rafDeltas: deltas, mutations: obs, domNodes: document.querySelectorAll('*').length, hasTypora: !!t };
  }).catch(() => null);
}
function medianOf(vals) {
  const s = vals.filter(Number.isFinite).sort((a, b) => a - b);
  if (!s.length) return null;
  return +s[Math.floor(s.length / 2)].toFixed(4);
}
function travelOf(trace) {
  if (!trace) return null;
  const pts = [trace.start, trace.mid, trace.end].filter(x => x && typeof x.scrollTop === 'number');
  if (pts.length < 2) return { travelPx: null, deltaPx: null };
  let travel = 0;
  for (let i = 1; i < pts.length; i++) travel += Math.abs(pts[i].scrollTop - pts[i - 1].scrollTop);
  return { travelPx: Math.round(travel), deltaPx: Math.abs(pts[pts.length - 1].scrollTop - pts[0].scrollTop) };
}
async function captureRender(page, scenario, helpers, arm) {
  try {
    const boxInfo = await page.evaluate(({ sels, isT }) => {
      const t = window.__typora;
      const d = isT && t && t.dom ? t.dom.document : document;
      const out = [];
      for (const sel of sels) {
        const els = Array.from(d.querySelectorAll(sel)).slice(0, 60);
        for (const el of els) { const r = el.getBoundingClientRect(); out.push({ sel, x: +r.x.toFixed(2), y: +r.y.toFixed(2), w: +r.width.toFixed(2), h: +r.height.toFixed(2) }); }
      }
      return { rects: out, textNodes: d.querySelectorAll('*').length };
    }, { sels: scenario.renderRectSelectors || ['body'], isT: helpers.isT !== false }).catch(() => ({ rects: [], textNodes: 0 }));
    const needsShot = !args.functionalOnly || args.saveFrames;
    let shotPath = null;
    if (needsShot) {
      const dir = path.join(args.out, 'shots');
      fs.mkdirSync(dir, { recursive: true });
      shotPath = path.join(dir, scenario.id + '-' + arm + '-' + helpers.viewport.width + 'x' + helpers.viewport.height + '-trial' + helpers.trial + '.png');
      await page.screenshot({ path: shotPath }).catch(() => {});
    }
    return { rects: boxInfo.rects, textNodes: boxInfo.textNodes, shotPath };
  } catch { return { rects: [], textNodes: 0, shotPath: null }; }
}
async function runOne(browser, scenario, variant, viewport, trial, helpersBase, arm) {
  const perfLines = [];
  const hasTouch = scenario.id.includes('touch');
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, hasTouch });
  await ctx.addInitScript(initScript());
  const page = await ctx.newPage();
  page.on('console', (msg) => { const text = msg.text(); if (text.includes('[typora-perf]') || text.includes('[typora-perf-spike]')) perfLines.push(text); });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e).slice(0, 200)));
  const helpers = { viewport, trial, perfLines, ...helpersBase, arm: arm || 'typBase' };
  let variantVerify = { engaged: true, readback: {}, kind: 'baseline' };
  let profileSummary = null;
  let cdp = null;
  try {
    const isNativeArm = (arm || 'typBase') === 'native';
    if (isNativeArm) helpers.isT = false;
    await scenario.setup(page, ctx, helpers);
    if (!isNativeArm) await startMetricsProbe(page);
    if (!isNativeArm && variant && variant.apply) await variant.apply(page, ctx);
    if (!isNativeArm && variant && variant.verify) variantVerify = await variant.verify(page, ctx).catch(() => ({ engaged: false, readback: {} }));
    const before = await readMetrics(page);
    if (args.profile) {
      cdp = await ctx.newCDPSession(page);
      await cdp.send('Profiler.enable');
      await cdp.send('Profiler.setSamplingInterval', { interval: 100 });
      await cdp.send('Profiler.start');
    }
    const renderStart = await captureRender(page, scenario, helpers, (arm || 'typBase') + '-start');
    const t0 = Date.now();
    const traceMeta = await scenario.runTrace(page, ctx, helpers);
    const wallMs = Date.now() - t0;
    const renderEnd = await captureRender(page, scenario, helpers, (arm || 'typBase') + '-end');
    if (cdp) {
      try {
        const stopped = await cdp.send('Profiler.stop');
        const profDir = path.join(args.out, 'profiles');
        fs.mkdirSync(profDir, { recursive: true });
        const pf = path.join(profDir, scenario.id + '-' + (variant ? variant.name : 'baseline') + '-' + viewport.width + 'x' + viewport.height + '-trial' + trial + '.cpuprofile');
        fs.writeFileSync(pf, JSON.stringify(stopped.profile));
        profileSummary = summarizeCpuProfile(stopped.profile);
        profileSummary.file = pf;
      } catch (e) { profileSummary = { error: String(e && e.message || e) }; }
      await cdp.detach().catch(() => {}); cdp = null;
    }
    const after = await readMetrics(page);
    const engineRaw = isNativeArm ? null : await collectEngineMetrics(page);
    const functional = await scenario.assertState(page, ctx, helpers).catch(e => ({ ok: false, detail: String(e && e.message || e) }));
    const deltas = after && after.rafDeltas ? after.rafDeltas : [];
    const mutA = before ? before.mutations : { added: 0, removed: 0, attrs: 0, text: 0 };
    const mutB = after ? after.mutations : mutA;
    const engine = isNativeArm
      ? { unavailableOnNative: true, frameCount: 0, avg: summarizeFrames([]).avg }
      : summarizeFrames((engineRaw && engineRaw.frames) || []);
    if (!isNativeArm && engineRaw) {
      engine.metricSource = engineRaw.source;
      engine.hasTypora = !!engineRaw.hasTypora;
      if (engineRaw.official) engine.official = engineRaw.official;
      if (engineRaw.officialNote) engine.officialNote = engineRaw.officialNote;
      if (engineRaw.crossCheck) engine.crossCheck = engineRaw.crossCheck;
    }
    const travel = travelOf(traceMeta);
    const invalidReasons = [];
    if (!functional || !functional.ok) invalidReasons.push('functional-failed');
    if (pageErrors.length) invalidReasons.push('pageErrors:' + pageErrors.length);
    if (variant && variantVerify && variantVerify.engaged === false) invalidReasons.push('variant-not-engaged');
    const minTravel = Number(scenario.minTravelPx) || 0;
    if (travel && travel.travelPx !== null && minTravel > 0 && travel.travelPx < minTravel) invalidReasons.push('travel-below-min:' + travel.travelPx + '<' + minTravel);
    const structDelta = (mutB.added - mutA.added) + (mutB.removed - mutA.removed);
    const expectStruct = variant && variant.expectStructDelta;
    if (expectStruct && !(structDelta > 0)) invalidReasons.push('engagement-struct-delta-missing');
    const valid = invalidReasons.length === 0;
    const result = {
      scenarioId: scenario.id, variant: variant ? variant.name : 'baseline', arm: arm || 'typBase', viewport, trial,
      expectInvalid: !!(variant && variant.expectInvalid),
      expectRenderRegression: !!(variant && variant.expectRenderRegression),
      render: { start: renderStart, end: renderEnd },
      functionalOk: !!(functional && functional.ok), functionalDetail: functional && functional.detail ? String(functional.detail) : '',
      valid, invalidReasons,
      engagement: { engaged: variantVerify ? !!variantVerify.engaged : true, kind: variant && variant.expectStructDelta ? 'struct-delta' : 'readback', readback: variantVerify ? variantVerify.readback : {} },
      workload: { travelPx: travel ? travel.travelPx : null, deltaPx: travel ? travel.deltaPx : null, minTravelPx: minTravel || null },
      wallMs,
      metrics: {
        raf: stats(deltas),
        mutationsDelta: { added: mutB.added - mutA.added, removed: mutB.removed - mutA.removed, attrs: mutB.attrs - mutA.attrs, text: mutB.text - mutA.text },
        domNodes: after ? after.domNodes : null,
        hasTypora: after ? !!after.hasTypora : false,
        engine,
        trace: traceMeta || null,
        perfSpikeLines: perfLines.filter(x => x.includes('spike')).length,
        perfLinesSample: perfLines.slice(0, 3).map(parsePerfLine),
        cpuProfile: profileSummary
      }
    };
    if (args.saveFrames) result.metrics.engineFrames = ((engineRaw && engineRaw.frames) || []).slice(0, 500);
    return result;
  } catch (e) {
    return { scenarioId: scenario.id, variant: variant ? variant.name : 'baseline', arm: arm || 'typBase', viewport, trial, expectInvalid: !!(variant && variant.expectInvalid), expectRenderRegression: !!(variant && variant.expectRenderRegression), functionalOk: false, functionalDetail: 'error: ' + String(e && e.message || e).slice(0, 500), valid: false, invalidReasons: ['error'], pageErrors, metrics: null };
  } finally {
    if (cdp) await cdp.detach().catch(() => {});
    await ctx.close().catch(() => {});
  }
}
async function envFingerprint(browser, viewport) {
  let gpu = null;
  try {
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    gpu = await page.evaluate(() => {
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2') || c.getContext('webgl');
        if (!gl) return null;
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        if (!ext) return { vendor: gl.getParameter(gl.VENDOR), renderer: gl.getParameter(gl.RENDERER), dpr: window.devicePixelRatio };
        return { vendor: gl.getParameter(ext.UNMASKED_VENDOR_WEBGL), renderer: gl.getParameter(ext.UNMASKED_RENDERER_WEBGL), dpr: window.devicePixelRatio };
      } catch (e) { return { error: String(e && e.message || e) }; }
    }).catch(() => null);
    await ctx.close().catch(() => {});
  } catch {}
  let chromeVersion = 'unknown';
  try { chromeVersion = browser.version(); } catch {}
  return { gitSha: gitSha(), wasmSha256: wasmSha256(), chromeVersion, gpu, viewport };
}
function aggregateResults(samples) {
  const byKey = new Map();
  for (const s of samples) {
    const key = s.scenarioId + '|' + s.variant + '|' + s.viewport.width + 'x' + s.viewport.height;
    if (!byKey.has(key)) byKey.set(key, { scenarioId: s.scenarioId, variant: s.variant, viewport: s.viewport, samples: [], invalidSamples: [] });
    const g = byKey.get(key);
    if (s.valid) g.samples.push(s); else g.invalidSamples.push(s);
  }
  const out = [];
  for (const g of byKey.values()) {
    const fpsVals = g.samples.map(s => s.metrics && s.metrics.raf && s.metrics.raf.mean ? +(1000 / s.metrics.raf.mean) : null).filter(Number.isFinite);
    const p95Vals = g.samples.map(s => s.metrics && s.metrics.raf ? s.metrics.raf.p95 : null);
    const travelVals = g.samples.map(s => s.workload ? s.workload.travelPx : null);
    const rbVals = g.samples.map(s => s.metrics && s.metrics.engine && s.metrics.engine.avg ? s.metrics.engine.avg.runBuilds : null);
    const cmVals = g.samples.map(s => s.metrics && s.metrics.engine && s.metrics.engine.avg ? s.metrics.engine.avg.collectMs : null);
    const dmVals = g.samples.map(s => s.metrics && s.metrics.engine && s.metrics.engine.avg ? s.metrics.engine.avg.drawMs : null);
    const mutVals = g.samples.map(s => s.metrics && s.metrics.mutationsDelta ? (s.metrics.mutationsDelta.added + s.metrics.mutationsDelta.removed) : null);
    out.push({
      scenarioId: g.scenarioId, variant: g.variant, viewport: g.viewport,
      validSampleCount: g.samples.length, invalidSampleCount: g.invalidSamples.length,
      invalidReasons: g.invalidSamples.flatMap(s => s.invalidReasons || []),
      fpsMedian: medianOf(fpsVals), intervalP95Median: medianOf(p95Vals),
      engine: g.variant === 'native' || (g.samples[0] && g.samples[0].arm === 'native') ? { unavailableOnNative: true, frameCount: 0 } : (g.samples.length ? ((g.samples[0].metrics && g.samples[0].metrics.engine) || {}) : {}),
      engineAvg: { runBuilds: medianOf(rbVals), collectMs: medianOf(cmVals), drawMs: medianOf(dmVals) },
      mutationsMedian: medianOf(mutVals), travelPxMedian: medianOf(travelVals)
    });
  }
  return out;
}
function maxBoxDelta(aRects, bRects) {
  if (!aRects || !bRects || !aRects.length || !bRects.length) return null;
  let m = 0;
  const n = Math.min(aRects.length, bRects.length);
  for (let i = 0; i < n; i++) { const a = aRects[i], b = bRects[i]; m = Math.max(m, Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.w - b.w), Math.abs(a.h - b.h)); }
  return +m.toFixed(2);
}
function rectDiffCount(aRects, bRects) {
  if (!aRects || !bRects) return 0;
  const n = Math.min(aRects.length, bRects.length);
  let c = 0;
  for (let i = 0; i < n; i++) { const a = aRects[i], b = bRects[i]; if (Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5 || Math.abs(a.h - b.h) > 0.5) c++; }
  return c;
}
function validSamplesOf(samples, arm, variantName) { return samples.filter(s => s.arm === arm && (variantName === undefined || s.variant === variantName) && s.valid); }
function computeRenderChecks(samples) {
  const checks = [];
  const byScene = new Map();
  for (const s of samples) {
    const key = s.scenarioId + '|' + s.viewport.width + 'x' + s.viewport.height;
    if (!byScene.has(key)) byScene.set(key, []);
    byScene.get(key).push(s);
  }
  for (const [key, list] of byScene) {
    const pick = (arm, variant) => list.filter(s => s.valid && s.arm === arm && (variant === undefined || s.variant === variant))[0] || null;
    const nat = pick('native');
    const base = pick('typBase', 'baseline');
    const vars = [...new Set(list.filter(s => s.arm === 'typVariant').map(s => s.variant))];
    for (const vn of vars) {
      const vr = pick('typVariant', vn);
      if (!vr || !base) continue;
      const vb = maxBoxDelta(vr.render && vr.render.end ? vr.render.end.rects : [], base.render && base.render.end ? base.render.end.rects : []);
      const vbCount = rectDiffCount(vr.render && vr.render.end ? vr.render.end.rects : [], base.render && base.render.end ? base.render.end.rects : []);
      let entry = { pair: key, variantVsBase: { variant: vn, maxBoxDelta: vb, rectDiffCount: vbCount }, renderRegressionSuspect: false };
      if (nat) {
        const dBase = maxBoxDelta(base.render && base.render.end ? base.render.end.rects : [], nat.render && nat.render.end ? nat.render.end.rects : []);
        const dVar = maxBoxDelta(vr.render && vr.render.end ? vr.render.end.rects : [], nat.render && nat.render.end ? nat.render.end.rects : []);
        const excess = (dBase !== null && dVar !== null) ? +(dVar - dBase).toFixed(2) : null;
        const baseCount = rectDiffCount(base.render && base.render.end ? base.render.end.rects : [], nat.render && nat.render.end ? nat.render.end.rects : []);
        const varCount = rectDiffCount(vr.render && vr.render.end ? vr.render.end.rects : [], nat.render && nat.render.end ? nat.render.end.rects : []);
        const excessCount = varCount - baseCount;
        entry.vsNative = { dBaseMaxBoxDelta: dBase, dVarMaxBoxDelta: dVar, excessMaxBoxDelta: excess, baseRectDiffCount: baseCount, varRectDiffCount: varCount, excessRectDiffCount: excessCount, baselineKnownDiff: dBase };
        if ((excess !== null && excess > 1.5) || excessCount > 2 || (vb !== null && vb > 1.5)) entry.renderRegressionSuspect = true;
      } else if (vb !== null && vb > 1.5) entry.renderRegressionSuspect = true;
      checks.push(entry);
    }
  }
  return checks;
}
function pairComparisons(samples) {
  const comps = [];
  const groups = new Map();
  for (const s of samples) {
    if (!s.valid) continue;
    const key = s.scenarioId + '|' + s.viewport.width + 'x' + s.viewport.height;
    if (!groups.has(key)) groups.set(key, new Map());
    const m = groups.get(key);
    if (!m.has(s.variant)) m.set(s.variant, []);
    m.get(s.variant).push(s);
  }
  for (const [key, variants] of groups) {
    const names = [...variants.keys()];
    for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) {
      const a = variants.get(names[i]), b = variants.get(names[j]);
      const fps = (arr) => arr.map(s => s.metrics && s.metrics.raf && s.metrics.raf.mean ? 1000 / s.metrics.raf.mean : null).filter(Number.isFinite);
      const fa = fps(a), fb = fps(b);
      const wins = Math.min(fa.length, fb.length);
      let aWins = 0;
      for (let k = 0; k < wins; k++) if (fa[k] > fb[k]) aWins++;
      const med = (arr) => { const s2 = [...arr].sort((x, y) => x - y); return s2.length ? s2[Math.floor(s2.length / 2)] : null; };
      const ma = med(fa), mb = med(fb);
      comps.push({
        pair: key, a: names[i], b: names[j],
        fpsRatioMedian_bOverA: ma && mb ? +(mb / ma).toFixed(4) : null,
        fpsRatioDirection: 'higher-is-better (b/a > 1 means b faster)',
        intervalRatioMedian: null,
        pairsCompared: wins, aWins: wins ? +(aWins / wins).toFixed(2) : null
      });
    }
  }
  return comps;
}
function discoverScenarioFiles() {
  const dir = path.join(here, 'scenarios');
  const out = [];
  for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
    if (name.isFile() && name.name.endsWith('.mjs')) out.push(path.join(dir, name.name));
    else if (name.isDirectory()) { const idx = path.join(dir, name.name, 'index.mjs'); if (fs.existsSync(idx)) out.push(idx); }
  }
  return out.sort();
}
const scenarios = [];
const seenIds = new Map();
for (const file of discoverScenarioFiles()) {
  const mod = await import(pathToFileURL(file).href);
  const list = Array.isArray(mod.default) ? mod.default : [mod.default];
  for (const sc of list) {
    if (!sc || !sc.id) throw new Error('场景缺少 id: ' + file);
    if (seenIds.has(sc.id)) throw new Error('场景 id 重复: ' + sc.id + ' 已在 ' + seenIds.get(sc.id) + '，又在 ' + file);
    seenIds.set(sc.id, file);
    scenarios.push(sc);
  }
}
scenarios.sort((x, y) => String(x.id).localeCompare(String(y.id)));
const selected = args.only ? scenarios.filter(s => args.only.includes(s.id)) : scenarios;
if (!selected.length) { console.error('[perf-cases] 没有匹配场景', JSON.stringify(scenarios.map(s => s.id))); process.exit(2); }
async function main() {
  fs.mkdirSync(args.out, { recursive: true });
  const budgets = JSON.parse(fs.readFileSync(path.join(here, 'budgets.json'), 'utf8'));
  const exclusiveRequested = args.exclusive || args.exclusiveTiming;
  const timingKind = exclusiveRequested ? 'exclusive' : 'non-exclusive-reference';
  let lockInfo = null;
  let fatalError = null;
  let browser = null;
  let browserClosed = false;
  const servers = [];
  const samples = [];
  const invalidSamples = [];
  let postChromeCount = null;
  let openContextsAfterClose = null;
  let fingerprint = null;

  try {
    if (exclusiveRequested) {
      lockInfo = await acquireExclusiveLock();
      console.log('[perf-cases] exclusive lock acquired pid=' + process.pid + ' preSlots=' + lockInfo.preSlotsBeforeLock + ' preChrome=' + lockInfo.preChromeCount);
    }
    browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--autoplay-policy=no-user-gesture-required'] });
    try {
      for (const scenario of selected) {
        if (lockInfo) verifyExclusiveLockOwnership(lockInfo);
        const firstVp = (args.viewport ? [args.viewport] : scenario.viewports)[0];
        const typoraDir = scenario.game === 'composed-scroll-layers' ? null : ensureBuilt(scenario.game, firstVp);
        const routes = [];
        if (scenario.game === 'composed-scroll-layers') routes.push(['/pages', path.join(here, 'pages')]);
        else {
          const wtName = path.basename(root);
          routes.push(['/' + wtName + '/build', typoraDir]);
          routes.push(['/' + wtName + '/site', path.join(GAMES_ROOT, scenario.game, 'site')]);
          routes.push(['/' + wtName, root]);
        }
        const { server, base } = await makeServer(routes);
        servers.push(server);
        try {
          const helpersBase = { base, nativeBase: base, root, gamesRoot: GAMES_ROOT, typoraDir, wtName: path.basename(root) };
          const variantList = scenario.variants && scenario.variants.length ? scenario.variants : [{ name: 'baseline' }];
          const viewports = args.viewport ? [args.viewport] : scenario.viewports;
          for (const viewport of viewports) {
            const order = [];
            for (let round = 0; round < (args.pairs > 0 ? args.pairs : args.trials); round++) {
              const seq = round % 2 === 0 ? variantList : [...variantList].reverse();
              for (const v of seq) order.push({ variant: v, trial: round + 1 });
            }
            for (const item of order) {
              const armsToRun = [];
              const vname = item.variant.name;
              const isFirstItem = item === order[0];
              if (scenario.nativeArm && isFirstItem) armsToRun.push({ arm: 'native', variant: { name: 'native' }, base: helpersBase.nativeBase });
              if (item.variant.name === 'baseline' || vname === 'baseline') armsToRun.push({ arm: 'typBase', variant: { name: 'baseline' }, base: helpersBase.base });
              else armsToRun.push({ arm: 'typVariant', variant: item.variant, base: helpersBase.base });
              for (const a of armsToRun) {
                if (lockInfo) verifyExclusiveLockOwnership(lockInfo);
                const hb = { ...helpersBase, base: a.base };
                const r = await runOne(browser, scenario, a.variant, viewport, item.trial, hb, a.arm);
                samples.push(r);
                if (!r.valid) invalidSamples.push(r);
                console.log('[perf-cases] ' + r.scenarioId + ' variant=' + r.variant + ' arm=' + r.arm + ' ' + viewport.width + 'x' + viewport.height + ' trial=' + item.trial + ' valid=' + r.valid + ' ok=' + r.functionalOk + ' p95=' + (r.metrics ? r.metrics.raf.p95 : 'null'));
              }
            }
          }
        } finally {
          const idx = servers.indexOf(server);
          if (idx >= 0) servers.splice(idx, 1);
          await closeServer(server);
        }
      }
      try { fingerprint = await envFingerprint(browser, (args.viewport || selected[0].viewports[0])); }
      catch (e) { fingerprint = { gitSha: gitSha(), wasmSha256: wasmSha256(), error: String(e && e.message || e) }; }
    } catch (e) {
      fatalError = String(e && e.stack || e && e.message || e);
      console.error('[perf-cases] run error: ' + fatalError);
    }
  } catch (e) {
    fatalError = String(e && e.stack || e && e.message || e);
    console.error('[perf-cases] fatal error: ' + fatalError);
  } finally {
    for (const s of [...servers]) await closeServer(s);
    servers.length = 0;
    try {
      if (browser) {
        const closeResult = await Promise.race([
          browser.close().then(() => 'closed').catch(() => 'close-error'),
          sleep(15000).then(() => 'timeout')
        ]);
        if (closeResult !== 'closed') {
          try { const p = typeof browser.process === 'function' ? browser.process() : null; if (p) p.kill(); } catch {}
          await sleep(1000);
        }
        browserClosed = true;
      }
    } catch (e) {
      console.log('[perf-cases] browser close note: ' + String(e && e.message || e));
    }
    try {
      const postDeadline = Date.now() + 15000;
      postChromeCount = chromeCount();
      while (postChromeCount !== 0 && Date.now() < postDeadline) {
        await sleep(500);
        postChromeCount = chromeCount();
      }
    } catch { postChromeCount = -1; }
    try {
      openContextsAfterClose = browser ? browser.contexts().length : 0;
    } catch {
      openContextsAfterClose = browserClosed ? 0 : null;
    }
    if (lockInfo) {
      verifyExclusiveLockOwnership(lockInfo);
      releaseExclusiveLock(lockInfo);
    }
  }

  let aggregates = [], comparisons = [], renderChecks = [], hints = [], allProfiles = [];
  let computeError = null;
  try {
    aggregates = aggregateResults(samples);
    comparisons = pairComparisons(samples);
    renderChecks = computeRenderChecks(samples);
    allProfiles = samples.map(s => s.metrics && s.metrics.cpuProfile).filter(Boolean);
    hints = buildHints(aggregates, allProfiles[0] || null);
  } catch (e) {
    computeError = String(e && e.stack || e && e.message || e);
    console.error('[perf-cases] summary aggregation error: ' + computeError);
  }
  const effectiveFatal = fatalError || computeError || null;
  const windowValid = computeWindowValid({
    exclusiveRequested,
    fatalError: effectiveFatal,
    preSlotsBeforeLock: lockInfo ? lockInfo.preSlotsBeforeLock : null,
    preChromeCount: lockInfo ? lockInfo.preChromeCount : null,
    lockHeldThroughout: lockInfo ? lockInfo.lockHeldThroughout === true : false,
    lockReleased: lockInfo ? lockInfo.lockReleased === true : false,
    postChromeCount,
    openContextsAfterClose
  });
  const timing = {
    wallClockTimingKind: timingKind,
    exclusive: exclusiveRequested,
    windowValid,
    fatalError: effectiveFatal,
    lock: lockInfo,
    preSlotsBeforeLock: lockInfo ? lockInfo.preSlotsBeforeLock : null,
    preChromeCount: lockInfo ? lockInfo.preChromeCount : null,
    postChromeCount,
    openContextsAfterClose,
    lockHeldThroughout: lockInfo ? lockInfo.lockHeldThroughout === true : false,
    lockReleased: lockInfo ? lockInfo.lockReleased === true : false
  };
  const gate = evaluateGate({ enabled: args.gate, budgets, samples, renderChecks });

  const summary = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    timing,
    env: fingerprint || { gitSha: gitSha(), wasmSha256: wasmSha256() },
    scenarios: aggregates,
    samples,
    comparisons,
    renderChecks,
    gate,
    hints,
    invalidSamples: invalidSamples.map(s => ({ scenarioId: s.scenarioId, variant: s.variant, reasons: s.invalidReasons })),
    profile: allProfiles[0] || null,
    fatalError: effectiveFatal
  };

  let writeError = null;
  try {
    fs.writeFileSync(path.join(args.out, 'summary.json'), JSON.stringify(summary, null, 2));
    fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify({ schemaVersion: 2, generatedAt: summary.generatedAt, timing, samples, gate }, null, 2));
    const lines = [];
    lines.push('# perf-cases v2 summary (' + timingKind + ')');
    lines.push('');
    lines.push('| scenario | variant | valid | FPS med | interval p95 med | runBuilds | collectMs | mut |');
    lines.push('|---|---|---|---|---|---|---|---|');
    for (const a of aggregates) lines.push('| ' + a.scenarioId + ' | ' + a.variant + ' | ' + a.validSampleCount + '/' + (a.validSampleCount + a.invalidSampleCount) + ' | ' + (a.fpsMedian ?? '-') + ' | ' + (a.intervalP95Median ?? '-') + ' | ' + (a.engineAvg.runBuilds ?? '-') + ' | ' + (a.engineAvg.collectMs ?? '-') + ' | ' + (a.mutationsMedian ?? '-') + ' |');
    lines.push('');
    lines.push('## timing window');
    lines.push('- exclusive: ' + timing.exclusive + ' · windowValid: ' + timing.windowValid + ' · preSlotsBeforeLock: ' + timing.preSlotsBeforeLock + ' · preChromeCount: ' + timing.preChromeCount + ' · postChromeCount: ' + timing.postChromeCount + ' · openContextsAfterClose: ' + timing.openContextsAfterClose + ' · lockHeldThroughout: ' + timing.lockHeldThroughout + ' · lockReleased: ' + timing.lockReleased);
    if (effectiveFatal) { lines.push(''); lines.push('## fatalError'); lines.push('```'); lines.push(String(effectiveFatal)); lines.push('```'); }
    lines.push('');
    lines.push('## hints');
    for (const h of hints) lines.push('- [' + h.severity + '] ' + h.ruleId + ' (' + h.scenarioId + '): ' + h.suggestedNextStep);
    if (!hints.length) lines.push('- (none)');
    lines.push('');
    lines.push('gate: ' + gate.status + ' · failed: ' + gate.failed + ' · negativeControlsRejected: ' + gate.negativeControlsRejected + ' · invalid: ' + invalidSamples.length);
    if (args.gate) {
      lines.push('');
      lines.push('## gate checks');
      for (const bc of gate.budgetChecks) lines.push('- budget ' + bc.scenario + ' ' + bc.metric + ' ' + bc.op + ' ' + bc.limit + ': ' + (bc.ok ? 'PASS' : 'FAIL') + ' (evaluated=' + bc.evaluated + ', failed=' + bc.failed + (bc.reason ? ', reason=' + bc.reason : '') + ')');
      lines.push('- negativeControlsRejected: ' + gate.negativeControlsRejected + ', unexpectedInvalid: ' + gate.unexpectedInvalid.length + ', negativeControlUnexpectedlyValid: ' + gate.negativeControlUnexpectedlyValid.length + ', renderToothFailures: ' + gate.renderToothFailures.length + ', unexpectedRenderSuspect: ' + gate.unexpectedRenderSuspect.length);
    }
    fs.writeFileSync(path.join(args.out, 'report.md'), lines.join('\n') + '\n');
    if (args.baseline) {
      try {
        const base = JSON.parse(fs.readFileSync(path.resolve(args.baseline), 'utf8'));
        const baseMap = new Map((base.scenarios || []).map(s => [s.scenarioId + '|' + s.variant + '|' + s.viewport.width + 'x' + s.viewport.height, s]));
        const rows = [];
        for (const a of aggregates) {
          const b = baseMap.get(a.scenarioId + '|' + a.variant + '|' + a.viewport.width + 'x' + a.viewport.height);
          if (!b) continue;
          const metrics = [['fpsMedian', 'higher-is-better'], ['intervalP95Median', 'lower-is-better'], ['engineAvg.runBuilds', 'lower-is-better'], ['engineAvg.collectMs', 'lower-is-better']];
          for (const [pathKey, dir] of metrics) {
            const get = (o, k) => k.split('.').reduce((x, p) => x && x[p], o);
            const bv = get(b, pathKey), cv = get(a, pathKey);
            const deltaPct = (typeof bv === 'number' && typeof cv === 'number' && bv !== 0) ? +(((cv - bv) / bv) * 100).toFixed(2) : null;
            const directionOk = deltaPct === null ? null : (dir === 'higher-is-better' ? deltaPct >= 0 : deltaPct <= 0);
            rows.push({ scenarioId: a.scenarioId, variant: a.variant, metric: pathKey, base: bv ?? null, current: cv ?? null, deltaPct, direction: dir, directionOk });
          }
        }
        fs.writeFileSync(path.join(args.out, 'compare.json'), JSON.stringify({ generatedAt: new Date().toISOString(), baseline: path.resolve(args.baseline), rows }, null, 2));
        console.log('[perf-cases] wrote compare.json rows=' + rows.length);
      } catch (e) { console.log('[perf-cases] baseline compare skipped: ' + String(e && e.message || e)); }
    }
  } catch (e) {
    writeError = String(e && e.stack || e && e.message || e);
    console.error('[perf-cases] failed writing output files: ' + writeError);
  }
  console.log('[perf-cases] wrote summary.json samples=' + samples.length + ' windowValid=' + windowValid + ' postChromeCount=' + postChromeCount + ' lockReleased=' + (lockInfo ? lockInfo.lockReleased : false));
  if (args.gate) {
    for (const line of gate.messages) console.log(line);
    console.log('[perf-cases][gate] failed=' + gate.failed + ' negativeControlsRejected=' + gate.negativeControlsRejected + ' status=' + gate.status);
  }
  process.exitCode = (effectiveFatal || writeError || (args.gate && gate.failed > 0)) ? 1 : 0;
}
await main();
