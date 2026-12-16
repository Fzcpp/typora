// Shared runner for dynamic Typora fixture tests. Test-only code: it never changes
// engine behaviour. It boots the same fixture in Chrome (reference) and in the
// adapted page, drives identical DOM operations, and compares screenshots,
// geometry and optional semantic state at each step.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const requireFromTypora = createRequire(path.join(root, 'package.json'));
const { chromium } = requireFromTypora('playwright');
const { PNG } = requireFromTypora('pngjs');
const pixelmatchModule = requireFromTypora('pixelmatch');
const pixelmatch = pixelmatchModule.default || pixelmatchModule;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.gif': 'image/gif'
};

export const repoRoot = root;

export function parseDynamicArgs(argv = process.argv.slice(2)) {
  const args = { only: null, verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--only=')) args.only = arg.slice('--only='.length).split(',').filter(Boolean);
    else if (arg === '--only') args.only = String(argv[++i] || '').split(',').filter(Boolean);
    else if (arg === '--verbose') args.verbose = true;
  }
  return args;
}

function buildFixture(name, viewport) {
  const fixtureDir = path.join(root, 'tools', 'fixtures', name);
  const outDir = path.join(root, 'out', name);
  if (!existsSync(path.join(fixtureDir, 'index.html'))) throw new Error('找不到夹具: ' + fixtureDir);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const built = spawnSync(process.execPath, [
    path.join(root, 'compat', 'tools', 'build-game.mjs'), name,
    '--src', fixtureDir, '--out', outDir,
    '--viewport', viewport.width + 'x' + viewport.height
  ], { cwd: root, encoding: 'utf8' });
  if (built.status !== 0) throw new Error('[dynamic] 夹具编译失败 ' + name + '\n' + (built.stderr || built.stdout || ''));
  // build-game does not include inline scripts; mirror hover-check so the adapted
  // page executes exactly the same fixture logic as the original page.
  const html = readFileSync(path.join(fixtureDir, 'index.html'), 'utf8');
  const inlineScripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[1]).filter((code) => code.trim());
  if (inlineScripts.length) appendFileSync(path.join(outDir, 'game.iife.js'), '\n' + inlineScripts.join('\n') + '\n');
  writeFileSync(path.join(outDir, 'typora-boot.js'), [
    'import { startTypora } from "../../src/page/boot.js";',
    'await startTypora({',
    '  compatBase: "../../compat/src",',
    '  wasmUrl: "../../layout-kernel/dist/layout_kernel.wasm",',
    '  compiledUrl: "./compiled.json",',
    '  scriptUrl: "./game.iife.js"',
    '});',
    ''
  ].join('\n'));
  writeFileSync(path.join(outDir, 'index.html'), [
    '<!doctype html>', '<html lang="zh-CN">', '<head>', '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>typora · ' + name + '</title>',
    '<style>html, body { margin: 0; padding: 0; background: #0b0f14; overflow: hidden; }',
    'body > canvas { display: block; }</style>',
    '</head>', '<body>', '<script type="module" src="./typora-boot.js"></script>', '</body>', '</html>', ''
  ].join('\n'));
  return { fixtureDir, outDir };
}

async function startServer() {
  const server = createServer((request, response) => {
    let url = decodeURIComponent(String(request.url || '/').split('?')[0]);
    if (url.endsWith('/')) url += 'index.html';
    const file = path.join(root, url);
    if (!file.startsWith(root) || !existsSync(file) || statSync(file).isDirectory()) {
      response.statusCode = 404; response.end('not found'); return;
    }
    response.setHeader('content-type', MIME[path.extname(file)] || 'application/octet-stream');
    response.setHeader('cache-control', 'no-store');
    response.end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, base: 'http://127.0.0.1:' + server.address().port };
}

async function waitSettled(page, ms = 140) {
  await page.waitForTimeout(ms);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.waitForTimeout(50);
}

async function openPage(browser, { url, adapted, arm, viewport, readyWaitMs, contextOptions }) {
  const page = await browser.newPage({ viewport, deviceScaleFactor: 1, ...(contextOptions || {}) });
  page._dynErrors = [];
  page.on('pageerror', (error) => page._dynErrors.push(String(error && error.message ? error.message : error)));
  for (const flag of arm.flags || []) {
    await page.addInitScript((key) => { globalThis[key] = true; }, flag);
  }
  for (const code of arm.initScripts || []) await page.addInitScript({ content: code });
  await page.goto(url, { waitUntil: 'load' });
  if (adapted) {
    await page.waitForFunction(() => globalThis.__typora && globalThis.__typora.lastFrame, null, { timeout: 60000 });
  } else {
    await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
  }
  await waitSettled(page, readyWaitMs ?? 450);
  return page;
}

export function pngDiff(a, b) {
  if (!a || !b || a.width !== b.width || a.height !== b.height) {
    return { ratio: 1, changed: Infinity, widthMismatch: true };
  }
  const changed = pixelmatch(a.data, b.data, null, a.width, a.height, { threshold: 0.1 });
  return { ratio: changed / (a.width * a.height), changed };
}

function cropPng(png, rect) {
  if (!png || !rect) return null;
  const x0 = Math.max(0, Math.floor(rect.x));
  const y0 = Math.max(0, Math.floor(rect.y));
  const x1 = Math.min(png.width, Math.ceil(rect.x + rect.w));
  const y1 = Math.min(png.height, Math.ceil(rect.y + rect.h));
  const w = x1 - x0; const h = y1 - y0;
  if (!(w > 0 && h > 0)) return null;
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const si = ((y0 + y) * png.width + (x0 + x)) * 4;
      const di = (y * w + x) * 4;
      png.data.copy(out.data, di, si, si + 4);
    }
  }
  return out;
}

async function captureAt(page, scenario, { rectSelectors, regionSelectors, stateFn }) {
  const png = PNG.sync.read(await page.screenshot());
  await waitSettled(page, 24);
  const rects = rectSelectors.length ? await page.evaluate((selectors) => {
    const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
    const out = {};
    for (const selector of selectors) {
      const el = doc.querySelector(selector);
      if (!el) { out[selector] = null; continue; }
      const r = el.getBoundingClientRect();
      out[selector] = { x: r.x, y: r.y, w: r.width, h: r.height };
    }
    return out;
  }, rectSelectors) : {};
  const regionRects = regionSelectors.length ? await page.evaluate((selectors) => {
    const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
    const out = {};
    for (const selector of selectors) {
      const el = doc.querySelector(selector);
      if (!el) { out[selector] = null; continue; }
      const r = el.getBoundingClientRect();
      out[selector] = { x: r.x, y: r.y, w: r.width, h: r.height };
    }
    return out;
  }, regionSelectors) : {};
  const state = stateFn ? await stateFn(page) : undefined;
  return { png, rects, regionRects, state };
}

async function runCapture({ browser, base, viewport, scenario, arm, adapted, readyWaitMs, evidenceDir, contextOptions }) {
  const url = base + (adapted ? '/out/' + scenario.fixture + '/index.html' : '/tools/fixtures/' + scenario.fixture + '/index.html');
  const page = await openPage(browser, { url, adapted, arm, viewport, readyWaitMs, contextOptions });
  const rectSelectors = scenario.rects || [];
  const regionSelectors = scenario.regions || [];
  const stateFn = scenario.state ? (p => scenario.state({ page: p, adapted })) : null;
  const errors = [];
  const steps = [];
  try {
    if (adapted && scenario.before) {
      try { await scenario.before({ page, arm }); } catch (error) { errors.push('before: ' + (error && error.message || error)); }
    }
    steps.push({ name: 'initial', ...(await captureAt(page, scenario, { rectSelectors, regionSelectors, stateFn })) });
    for (const step of scenario.steps || []) {
      try {
        if (step.run) await step.run({ page, adapted, arm });
        await waitSettled(page, step.settleMs ?? scenario.settleMs ?? 140);
      } catch (error) {
        errors.push('step ' + step.name + ': ' + (error && error.message || error));
        break;
      }
      steps.push({ name: step.name, ...(await captureAt(page, scenario, { rectSelectors, regionSelectors, stateFn })) });
    }
    if (adapted && scenario.verify && (scenario.verifyArms ? scenario.verifyArms.includes(arm.name) : arm.name === 'fast')) {
      try {
        const found = await scenario.verify({ page, arm });
        if (Array.isArray(found)) errors.push(...found);
      } catch (error) { errors.push('verify: ' + (error && error.message || error)); }
    }
    if (page._dynErrors.length) errors.push(...page._dynErrors.map((e) => 'pageerror: ' + e));
  } finally {
    await page.close();
  }
  return { steps, errors };
}

function compareRect(original, got) {
  if (!original && !got) return 0;
  if (!original || !got) return Infinity;
  let delta = 0;
  for (const key of ['x', 'y', 'w', 'h']) delta = Math.max(delta, Math.abs((original[key] || 0) - (got[key] || 0)));
  return delta;
}

export async function runDynamicSuite({ toolName, fixture = null, viewport = { width: 800, height: 600 }, contextOptions = null, scenarios, only = null, verbose = false }) {
  const selected = scenarios.filter((s) => !only || only.includes(s.id));
  if (!selected.length) { console.error('[' + toolName + '] 没有匹配的场景'); return 1; }
  for (const scenario of selected) if (!scenario.fixture) scenario.fixture = fixture;
  if (selected.some((s) => !s.fixture)) { console.error('[' + toolName + '] 场景缺少 fixture'); return 1; }
  const fixtureNames = [...new Set(selected.map((s) => s.fixture))];
  const evidenceDir = path.join(root, 'out', 'dynamic-check', toolName);
  rmSync(evidenceDir, { recursive: true, force: true });
  mkdirSync(evidenceDir, { recursive: true });
  for (const name of fixtureNames) { console.log('[' + toolName + '] build fixture ' + name); buildFixture(name, viewport); }
  const { server, base } = await startServer();
  const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
  const report = { tool: toolName, fixtures: fixtureNames, viewport, startedAt: new Date().toISOString(), scenarios: [] };
  let failures = 0; let passes = 0;
  try {
    for (const scenario of selected) {
      const arms = scenario.arms && scenario.arms.length ? scenario.arms : [{ name: 'fast' }];
      const record = { id: scenario.id, arms: [], errors: [] };
      let reference = null;
      try {
        reference = await runCapture({ browser, base, viewport, scenario, arm: { name: 'reference' }, adapted: false, readyWaitMs: scenario.readyWaitMs, contextOptions });
        if (reference.errors.length) record.errors.push(...reference.errors);
      } catch (error) { record.errors.push('reference: ' + (error && error.stack || error)); }
      if (reference) {
        for (const arm of arms) {
          const armRecord = { name: arm.name, steps: [], errors: [] };
          let captured = null;
          try {
            captured = await runCapture({ browser, base, viewport, scenario, arm, adapted: true, readyWaitMs: scenario.readyWaitMs, evidenceDir, contextOptions });
            armRecord.errors.push(...captured.errors);
          } catch (error) { armRecord.errors.push('arm: ' + (error && error.stack || error)); }
          if (captured) {
            const labels = reference.steps.map((s) => s.name);
            for (const step of reference.steps) {
              const mine = captured.steps.find((s) => s.name === step.name);
              if (!mine) { armRecord.errors.push('missing step ' + step.name); continue; }
              const compare = { step: step.name, globalRatio: null, regions: [], rectMaxDelta: null };
              const globalThreshold = scenario.maxGlobalRatio ?? 0.005;
              const diff = pngDiff(step.png, mine.png);
              compare.globalRatio = Number(diff.ratio.toFixed(6));
              if (!(diff.ratio <= globalThreshold)) armRecord.errors.push('step ' + step.name + ' global diff ' + (diff.ratio * 100).toFixed(3) + '% > ' + (globalThreshold * 100).toFixed(2) + '%');
              const regionThreshold = scenario.maxRegionRatio ?? 0.02;
              for (const selector of scenario.regions || []) {
                const rect = step.regionRects && step.regionRects[selector];
                const a = cropPng(step.png, rect); const b = cropPng(mine.png, rect);
                if (!a || !b) { compare.regions.push({ selector, skipped: true }); continue; }
                const rd = pngDiff(a, b);
                compare.regions.push({ selector, ratio: Number(rd.ratio.toFixed(6)), changed: rd.changed });
                if (!(rd.ratio <= regionThreshold)) armRecord.errors.push('step ' + step.name + ' region ' + selector + ' diff ' + (rd.ratio * 100).toFixed(3) + '% > ' + (regionThreshold * 100).toFixed(2) + '%');
              }
              if (scenario.rects && scenario.rects.length) {
                let maxDelta = 0;
                for (const selector of scenario.rects) {
                  const delta = compareRect(step.rects[selector], mine.rects[selector]);
                  if (!Number.isFinite(delta)) { maxDelta = Infinity; break; }
                  maxDelta = Math.max(maxDelta, delta);
                }
                compare.rectMaxDelta = Number.isFinite(maxDelta) ? Number(maxDelta.toFixed(3)) : maxDelta;
                const tolerance = scenario.rectTolerance ?? 2.5;
                if (!(maxDelta <= tolerance)) armRecord.errors.push('step ' + step.name + ' rect max delta ' + compare.rectMaxDelta + ' > ' + tolerance);
              }
              if (scenario.state) {
                const same = isDeepStrictEqual(step.state, mine.state);
                compare.stateEqual = same;
                if (!same) armRecord.errors.push('step ' + step.name + ' state differs');
              }
              armRecord.steps.push(compare);
            }
          }
          const failed = armRecord.errors.length > 0;
          if (failed) {
            failures += 1;
            const dir = path.join(evidenceDir, scenario.id); mkdirSync(dir, { recursive: true });
            if (reference) for (const step of reference.steps) writeFileSync(path.join(dir, 'ref-' + step.name + '.png'), PNG.sync.write(step.png));
            if (captured) for (const step of captured.steps) writeFileSync(path.join(dir, arm.name + '-' + step.name + '.png'), PNG.sync.write(step.png));
            writeFileSync(path.join(dir, arm.name + '-errors.json'), JSON.stringify(armRecord, null, 2) + '\n');
            console.log('[' + toolName + '] FAIL ' + scenario.id + ' · ' + arm.name + ' · ' + armRecord.errors.join(' | '));
          } else {
            passes += 1;
            console.log('[' + toolName + '] PASS ' + scenario.id + ' · ' + arm.name);
          }
          record.arms.push(armRecord);
          if (verbose) console.log('  ' + JSON.stringify(armRecord.steps));
        }
      }
      if (record.errors.length) { failures += 1; console.log('[' + toolName + '] FAIL ' + scenario.id + ' · reference: ' + record.errors.join(' | ')); }
      report.scenarios.push(record);
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
  report.finishedAt = new Date().toISOString();
  report.passes = passes; report.failures = failures;
  const reportDir = path.join(root, 'verify-output'); mkdirSync(reportDir, { recursive: true });
  const reportFile = path.join(reportDir, 'dynamic-' + toolName + '.json');
  writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
  console.log('[' + toolName + '] ' + passes + ' passed, ' + failures + ' failed · ' + reportFile);
  return failures ? 1 : 0;
}

// Small page-side helpers shared by scenario files. They auto-detect the adapted
// page (__typora) vs the original Chrome page.
export const pageHelpers = {
  async setText(page, selector, text) {
    await page.evaluate(({ selector, text }) => {
      const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
      const el = doc.querySelector(selector); if (!el) throw new Error('missing ' + selector);
      el.textContent = text;
    }, { selector, text });
  },
  async setClass(page, selector, value) {
    await page.evaluate(({ selector, value }) => {
      const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
      const el = doc.querySelector(selector); if (!el) throw new Error('missing ' + selector);
      el.className = value;
    }, { selector, value });
  },
  async toggleClass(page, selector, name, force) {
    await page.evaluate(({ selector, name, force }) => {
      const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
      const el = doc.querySelector(selector); if (!el) throw new Error('missing ' + selector);
      el.classList.toggle(name, force);
    }, { selector, name, force });
  },
  async setAttr(page, selector, name, value) {
    await page.evaluate(({ selector, name, value }) => {
      const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
      const el = doc.querySelector(selector); if (!el) throw new Error('missing ' + selector);
      if (value === null) el.removeAttribute(name); else el.setAttribute(name, value);
    }, { selector, name, value });
  },
  async setStyle(page, selector, prop, value, important = false) {
    await page.evaluate(({ selector, prop, value, important }) => {
      const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
      const el = doc.querySelector(selector); if (!el) throw new Error('missing ' + selector);
      if (important) el.style.setProperty(prop, value, 'important'); else el.style.setProperty(prop, value);
    }, { selector, prop, value, important });
  },
  async clickPoint(page, x, y) {
    await page.mouse.move(x, y);
    await page.mouse.click(x, y);
  },
  async clickSelector(page, selector) {
    const point = await page.evaluate((selector) => {
      const adapted = !!globalThis.__typora;
      const doc = adapted ? globalThis.__typora.dom.document : document;
      const el = doc.querySelector(selector); if (!el) throw new Error('missing ' + selector);
      const r = el.getBoundingClientRect();
      let ox = 0; let oy = 0;
      if (adapted) { const c = globalThis.__typora.canvas.getBoundingClientRect(); ox = c.left; oy = c.top; }
      return { x: ox + r.left + r.width / 2, y: oy + r.top + r.height / 2 };
    }, selector);
    await page.mouse.move(point.x, point.y);
    await page.mouse.click(point.x, point.y);
  },
  async readText(page, selector) {
    return page.evaluate((selector) => {
      const doc = globalThis.__typora ? globalThis.__typora.dom.document : document;
      const el = doc.querySelector(selector); return el ? el.textContent : null;
    }, selector);
  },
  async evalProbe(page, name) {
    return page.evaluate((name) => {
      const value = globalThis[name];
      if (typeof value === 'object' && value) return JSON.parse(JSON.stringify(value));
      return value;
    }, name);
  },
};
