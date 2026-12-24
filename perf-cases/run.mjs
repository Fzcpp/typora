// 复杂场景 Web 交互性能回归测试集入口。非正式计时（除非 --exclusive-timing 且持 chrome.lock）。
// 用法: node perf-cases/run.mjs --out <绝对输出目录> [--only id1,id2] [--trials 1] [--gate] [--functional-only] [--viewport 390x844] [--exclusive-timing]
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const args = { out: '', only: null, trials: 1, gate: false, functionalOnly: false, viewport: null, exclusiveTiming: false };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--out') args.out = process.argv[++i] || '';
  else if (a === '--only') args.only = String(process.argv[++i] || '').split(',').filter(Boolean);
  else if (a === '--trials') args.trials = Math.max(1, Math.min(6, parseInt(process.argv[++i] || '1', 10) || 1));
  else if (a === '--gate') args.gate = true;
  else if (a === '--functional-only') args.functionalOnly = true;
  else if (a === '--exclusive-timing') args.exclusiveTiming = true;
  else if (a === '--viewport') { const [w, h] = String(process.argv[++i] || '').split('x').map(Number); if (w > 0 && h > 0) args.viewport = { width: w, height: h }; }
  else if (a.startsWith('--')) throw new Error('unknown arg ' + a);
}
if (!args.out || !path.isAbsolute(args.out)) { console.error('[perf-cases] --out 必须是绝对路径'); process.exit(2); }
const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const GAMES_ROOT = process.env.TYPORA_GAMES_ROOT ? path.resolve(process.env.TYPORA_GAMES_ROOT) : path.resolve(root, '..', 'games');
const NM_DIR = process.env.TYPORA_NODE_MODULES ? path.resolve(process.env.TYPORA_NODE_MODULES) : path.join(root, 'node_modules');
const req = createRequire(path.join(NM_DIR, 'noop.js'));
const { chromium } = req('playwright');
const MIME = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8', '.json':'application/json', '.css':'text/css; charset=utf-8', '.wasm':'application/wasm', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.svg':'image/svg+xml', '.glb':'model/gltf-binary', '.bin':'application/octet-stream', '.mp3':'audio/mpeg', '.woff':'font/woff', '.woff2':'font/woff2', '.ttf':'font/ttf', '.ico':'image/x-icon' };
const buildCache = new Map();
function ensureBuilt(gameId, viewport) {
  const key = gameId + '@' + viewport.width + 'x' + viewport.height;
  if (buildCache.has(key)) return buildCache.get(key);
  const srcDir = path.join(GAMES_ROOT, gameId, 'site');
  const outDir = path.join(args.out, 'build', key.replace(/[@]/g, '_'));
  fs.mkdirSync(outDir, { recursive: true });
  execFileSync(process.execPath, ['tools/build-game.mjs', gameId, '--src', srcDir, '--out', outDir, '--viewport', viewport.width + 'x' + viewport.height, '--no-prebake'], { cwd: root, stdio: 'pipe', env: { ...process.env, TYPORA_GAMES_ROOT: GAMES_ROOT } });
  buildCache.set(key, outDir);
  return outDir;
}
function gameEntry(gameId) {
  for (const name of ['game.html', 'index.html']) {
    const p = path.join(GAMES_ROOT, gameId, 'site', name);
    if (fs.existsSync(p)) return { file: p, name };
  }
  return { file: path.join(GAMES_ROOT, gameId, 'site', 'index.html'), name: 'index.html' };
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
let helpersBaseRef = { base: '', root: '', gamesRoot: '', typoraDir: null };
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
  if (!s.length) return { n: 0, p50: null, p95: null, max: null, over25: 0, over40: 0 };
  const at = (q) => +s[Math.min(s.length - 1, Math.floor(s.length * q))].toFixed(2);
  return { n: s.length, p50: at(0.5), p95: at(0.95), max: +s[s.length - 1].toFixed(2), over25: s.filter(v => v > 25).length, over40: s.filter(v => v > 40).length };
}
async function readMetrics(page) {
  return page.evaluate(() => {
    const deltas = Array.isArray(window.__perfRafDeltas) ? window.__perfRafDeltas : [];
    const obs = window.__perfMutations || { added: 0, removed: 0, attrs: 0, text: 0 };
    const t = window.__typora;
    const lf = t && t.lastFrame ? t.lastFrame : null;
    const hasTypora = !!t;
    return {
      rafDeltas: deltas,
      mutations: obs,
      domNodes: document.querySelectorAll('*').length,
      hasTypora,
      lastFrame: lf ? { texts: lf.texts ?? null, items: lf.items ?? null, drawn: lf.drawn ?? null, segCount: lf.segCount ?? null, runBuilds: lf.runBuilds ?? null, layoutKind: lf.layoutKind ?? null, layoutMs: lf.layoutMs ?? null, collectMs: lf.collectMs ?? null, drawMs: lf.drawMs ?? null, backdropN: lf.diagBackdropN ?? null, backdropMs: lf.diagBackdropMs ?? null } : null
    };
  }).catch(() => null);
}
function parsePerfLine(line) {
  const out = {};
  const re = /(\w+)=([^\s]+)/g;
  let m;
  while ((m = re.exec(line)) !== null) out[m[1]] = m[2];
  return out;
}
async function runScenario(browser, scenario, viewport, trial) {
  const perfLines = [];
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, hasTouch: scenario.id.includes('touch') || scenario.id.endsWith('touch') });
  await ctx.addInitScript(initScript());
  const page = await ctx.newPage();
  page.on('console', (msg) => { const text = msg.text(); if (text.includes('[typora-perf]') || text.includes('[typora-perf-spike]')) perfLines.push(text); });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e && e.message || e).slice(0, 200)));
  const helpers = { viewport, trial, perfLines, base: helpersBaseRef.base, root: helpersBaseRef.root, gamesRoot: helpersBaseRef.gamesRoot, typoraDir: helpersBaseRef.typoraDir };
  let functional = { ok: false, detail: 'not-run' };
  let traceMeta = null;
  try {
    await scenario.setup(page, ctx, helpers);
    const before = await readMetrics(page);
    const t0 = Date.now();
    traceMeta = await scenario.runTrace(page, ctx, helpers);
    const wallMs = Date.now() - t0;
    const after = await readMetrics(page);
    functional = await scenario.assertState(page, ctx, helpers).catch(e => ({ ok: false, detail: String(e && e.message || e) }));
    const deltas = after && after.rafDeltas ? after.rafDeltas : [];
    const mutA = before ? before.mutations : { added: 0, removed: 0, attrs: 0, text: 0 };
    const mutB = after ? after.mutations : mutA;
    return {
      id: scenario.id, title: scenario.title, game: scenario.game, viewport,
      trial, wallMs, functionalOk: !!(functional && functional.ok), functionalDetail: functional && functional.detail ? String(functional.detail) : '',
      pageErrors,
      metrics: {
        raf: stats(deltas),
        mutationsDelta: { added: mutB.added - mutA.added, removed: mutB.removed - mutA.removed, attrs: mutB.attrs - mutA.attrs, text: mutB.text - mutA.text },
        domNodes: after ? after.domNodes : null,
        hasTypora: after ? !!after.hasTypora : false,
        lastFrame: after ? after.lastFrame : null,
        trace: traceMeta || null,
        perfSpikeLines: perfLines.filter(x => x.includes('spike')).length,
        perfLinesSample: perfLines.slice(0, 3).map(parsePerfLine)
      }
    };
  } catch (e) {
    return { id: scenario.id, title: scenario.title, game: scenario.game, viewport, trial, wallMs: 0, functionalOk: false, functionalDetail: 'error: ' + String(e && e.message || e).slice(0, 500), pageErrors, metrics: null };
  } finally {
    await ctx.close().catch(() => {});
  }
}
const scenarioFiles = fs.readdirSync(path.join(here, 'scenarios')).filter(f => f.endsWith('.mjs')).sort();
const scenarios = [];
for (const f of scenarioFiles) {
  const mod = await import(pathToFileURL(path.join(here, 'scenarios', f)).href);
  scenarios.push(...(Array.isArray(mod.default) ? mod.default : [mod.default]));
}
const selected = args.only ? scenarios.filter(s => args.only.includes(s.id)) : scenarios;
if (!selected.length) { console.error('[perf-cases] 没有匹配场景', JSON.stringify(scenarios.map(s => s.id))); process.exit(2); }
fs.mkdirSync(args.out, { recursive: true });
const budgets = JSON.parse(fs.readFileSync(path.join(here, 'budgets.json'), 'utf8'));
const browser = await chromium.launch({ headless: true, executablePath: CHROME, args: ['--autoplay-policy=no-user-gesture-required'] });
const results = [];
let servers = [];
try {
  for (const scenario of selected) {
    const typoraDir = scenario.game === 'composed-scroll-layers' ? null : ensureBuilt(scenario.game, scenario.viewports[0]);
    const routes = [];
    if (scenario.game === 'composed-scroll-layers') routes.push(['/pages', path.join(here, 'pages')]);
    else {
      routes.push(['/typora', typoraDir]);
      routes.push(['/games', path.join(GAMES_ROOT, scenario.game, 'site')]);
      routes.push(['/src', path.join(root, 'src')]);
      routes.push(['/compat/src', path.join(root, 'compat', 'src')]);
      routes.push(['/layout-kernel', path.join(root, 'layout-kernel')]);
    }
    const { server, base } = await makeServer(routes);
    servers.push(server);
    const helpersBase = { base, root, gamesRoot: GAMES_ROOT, typoraDir };
    helpersBaseRef = helpersBase;
    for (const viewport of (args.viewport ? [args.viewport] : scenario.viewports)) {
      for (let trial = 1; trial <= args.trials; trial++) {
        const scRunTrace = (p, c, h) => scenario.runTrace(p, c, h);
        const sc = { ...scenario, setup: (p, c, h) => scenario.setup(p, c, h), runTrace: scRunTrace, assertState: (p, c, h) => scenario.assertState(p, c, h) };
        const r = await runScenario(browser, sc, viewport, trial);
        r.viewport = viewport;
        results.push(r);
        console.log('[perf-cases] ' + r.id + ' ' + viewport.width + 'x' + viewport.height + ' trial=' + trial + ' functionalOk=' + r.functionalOk + ' rafP95=' + (r.metrics ? r.metrics.raf.p95 : 'null'));
      }
    }
    server.close();
    servers = servers.filter(s => s !== server);
  }
} finally {
  for (const s of servers) { try { s.close(); } catch(e) {} }
  await browser.close().catch(() => {});
}
const report = {
  generatedAt: new Date().toISOString(),
  wallClockTimingKind: args.exclusiveTiming ? 'exclusive' : 'non-exclusive-reference',
  functionalOnly: !!args.functionalOnly,
  trials: args.trials,
  gate: args.gate,
  results
};
fs.writeFileSync(path.join(args.out, 'report.json'), JSON.stringify(report, null, 2));
console.log('[perf-cases] wrote ' + path.join(args.out, 'report.json') + ' results=' + results.length);
if (args.gate) {
  const confirmed = (budgets.budgets || []).filter(b => b.confirmed === true);
  if (!confirmed.length) console.log('[perf-cases] WARNING: 无 confirmed:true 预算项，仅打印不拦截');
  let failed = 0;
  for (const r of results) {
    if (!r.functionalOk) { console.log('[perf-cases][gate] FAIL functional ' + r.id + ' ' + r.functionalDetail); failed++; }
    for (const b of confirmed) {
      const v = r.metrics && r.metrics[b.metric];
      if (typeof v !== 'number' || !Number.isFinite(v)) continue;
      const pass = b.op === '<=' ? v <= b.limit : v >= b.limit;
      if (!pass) { console.log('[perf-cases][gate] FAIL ' + r.id + ' ' + b.metric + '=' + v + ' limit ' + b.op + ' ' + b.limit); failed++; }
    }
  }
  console.log('[perf-cases][gate] failed=' + failed);
  if (failed) process.exit(1);
}
