#!/usr/bin/env node
/**
 * Deterministic in-game A/B for cached viewport-resolved scene styles.
 * Boots the real Clash Royale page, opens one battle, warms the countdown, and
 * samples the same stable battle window with the optimization bypassed/enabled.
 *
 *   npm run bench:game-frame
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const site = process.env.TYPORA_TEST_SITE ? path.resolve(process.env.TYPORA_TEST_SITE) : path.join(root, 'out', 'performance-fixtures', 'site');
if (!process.env.TYPORA_TEST_SITE) {
  execFileSync(process.execPath, ['tools/prepare-performance.mjs', 'battle'], { cwd: root, stdio: 'inherit' });
}
const game = 'clash-royale';
const width = 390;
const height = 844;
const sampleFrames = Math.max(120, Math.floor(Number(process.env.TYPORA_FRAME_SAMPLES) || 180));
const warmupMs = Math.max(3500, Number(process.env.TYPORA_FRAME_WARMUP_MS) || 4500);
const trials = Math.max(1, Math.min(6, Math.floor(Number(process.env.TYPORA_FRAME_TRIALS) || 2)));
const randomSeed = Number(process.env.TYPORA_FRAME_SEED) || 0x5eed1234;
const requireFromTypora = createRequire(path.join(root, 'package.json'));
const { chromium } = requireFromTypora('playwright');
const { PNG } = requireFromTypora('pngjs');
const outDir = path.join(root, 'verify-output', 'performance');
const runName = `clash-frame-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const shotDir = path.join(outDir, runName);
mkdirSync(shotDir, { recursive: true });

const mime = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.wasm': 'application/wasm', '.css': 'text/css; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.glb': 'model/gltf-binary', '.mp3': 'audio/mpeg'
};
const server = createServer((request, response) => {
  let url = decodeURIComponent(String(request.url || '/').split('?')[0]);
  if (url.endsWith('/')) url += 'index.html';
  const file = path.join(site, url);
  if (!file.startsWith(site + path.sep) || !existsSync(file) || statSync(file).isDirectory()) {
    response.statusCode = 404;
    response.end('not found');
    return;
  }
  response.setHeader('content-type', mime[path.extname(file)] || 'application/octet-stream');
  response.end(readFileSync(file));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
const samplesByMode = { baseline: [], optimized: [] };
const pageErrors = [];

const stats = (values) => {
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, median: null, p90: null, p95: null, p99: null, max: null, mean: null };
  const at = (q) => +sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))].toFixed(3);
  return {
    n: sorted.length,
    median: at(0.5), p90: at(0.9), p95: at(0.95), p99: at(0.99),
    max: +sorted[sorted.length - 1].toFixed(3),
    mean: +(sorted.reduce((sum, value) => sum + value, 0) / sorted.length).toFixed(3)
  };
};

function compareStableHudScreenshots() {
  const regionsFor = (check) => {
    const regions = [];
    const invalid = [];
    const add = (name, rect) => {
      if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) {
        invalid.push({ name, reason: 'missing-or-nonfinite-rect', rect: rect ?? null });
        return;
      }
      const [x, y, w, h] = rect;
      if (w <= 0 || h <= 0) {
        invalid.push({ name, reason: 'empty-rect', rect });
        return;
      }
      const left = Math.max(0, Math.floor(x));
      const top = Math.max(0, Math.floor(y));
      const right = Math.min(width, Math.ceil(x + w));
      const bottom = Math.min(height, Math.ceil(y + h));
      if (right <= left || bottom <= top) {
        invalid.push({ name, reason: 'out-of-viewport', rect, viewport: [width, height] });
        return;
      }
      regions.push({ name, x: left, y: top, width: right - left, height: bottom - top, sourceRect: rect });
    };
    for (const name of ['enemy', 'clock', 'player']) add(`top-${name}`, check?.topHudRects?.[name]);
    add('elixir', check?.hudRects?.elixir);
    const hand = check?.hudRects?.hand || [];
    if (hand.length) {
      const left = Math.min(...hand.map((rect) => rect[0]));
      const top = Math.min(...hand.map((rect) => rect[1]));
      const right = Math.max(...hand.map((rect) => rect[0] + rect[2]));
      const bottom = Math.max(...hand.map((rect) => rect[1] + rect[3]));
      add('hand', [left, top, right - left, bottom - top]);
    } else {
      invalid.push({ name: 'hand', reason: 'missing-hand-rects', rect: hand });
    }
    return { regions, invalid };
  };
  const calibrationSet = regionsFor(samplesByMode.baseline[0]?.check);
  if (calibrationSet.invalid.length) {
    return {
      pass: false,
      reason: 'invalid-baseline-regions',
      invalid: calibrationSet.invalid,
      calibration: {},
      comparisons: []
    };
  }
  const calibrationRegions = calibrationSet.regions;
  const images = { baseline: [], optimized: [] };
  for (const mode of Object.keys(images)) {
    for (let trial = 1; trial <= trials; trial += 1) {
      images[mode].push(PNG.sync.read(readFileSync(path.join(shotDir, `${mode}-${trial}.png`))));
    }
  }
  const compareRegion = (a, b, region) => {
    let changedPixels = 0;
    let maxChannelDelta = 0;
    for (let y = region.y; y < Math.min(a.height, region.y + region.height); y += 1) {
      for (let x = region.x; x < Math.min(a.width, region.x + region.width); x += 1) {
        const at = (y * a.width + x) * 4;
        let changed = false;
        for (let channel = 0; channel < 4; channel += 1) {
          const delta = Math.abs(a.data[at + channel] - b.data[at + channel]);
          if (delta) changed = true;
          if (delta > maxChannelDelta) maxChannelDelta = delta;
        }
        if (changed) changedPixels += 1;
      }
    }
    return { changedPixels, maxChannelDelta };
  };
  const calibration = Object.fromEntries(calibrationRegions.map((region) => [region.name, { maxChannelDelta: 0, changedPixels: 0, pairs: 0 }]));
  // Estimate unavoidable screenshot/AA variance from same-mode captures; the A/B
  // gate must stay inside that measured envelope for each HUD region.
  if (trials >= 2) {
    for (const mode of Object.keys(images)) {
      for (let left = 0; left < trials; left += 1) for (let right = left + 1; right < trials; right += 1) {
        if ([images[mode][left], images[mode][right]].some((png) => png.width !== width || png.height !== height)) continue;
        for (const region of calibrationRegions) {
          const diff = compareRegion(images[mode][left], images[mode][right], region);
          calibration[region.name].maxChannelDelta = Math.max(calibration[region.name].maxChannelDelta, diff.maxChannelDelta);
          calibration[region.name].changedPixels = Math.max(calibration[region.name].changedPixels, diff.changedPixels);
          calibration[region.name].pairs += 1;
        }
      }
    }
  }
  const comparisons = [];
  for (let trial = 1; trial <= trials; trial += 1) {
    const baseline = images.baseline[trial - 1];
    const optimized = images.optimized[trial - 1];
    if ([baseline, optimized].some((png) => png.width !== width || png.height !== height)) {
      comparisons.push({ trial, pass: false, reason: 'screenshot-size' });
      continue;
    }
    const result = {};
    let pass = true;
    const regionSet = regionsFor(samplesByMode.baseline[trial - 1]?.check);
    if (regionSet.invalid.length) {
      comparisons.push({ trial, pass: false, invalid: regionSet.invalid });
      continue;
    }
    for (const region of regionSet.regions) {
      const diff = compareRegion(baseline, optimized, region);
      const tolerance = trials >= 2 ? Math.max(1, calibration[region.name].maxChannelDelta) : Infinity;
      result[region.name] = { ...diff, tolerance, sameModeCalibration: calibration[region.name] };
      if (diff.maxChannelDelta > tolerance) pass = false;
    }
    comparisons.push({ trial, pass, regions: result });
  }
  return { pass: trials >= 2 && comparisons.length === trials && comparisons.every((row) => row.pass), calibration, comparisons };
}

async function runTrial(mode, trial) {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
  page.on('pageerror', (error) => pageErrors.push(String(error && error.message ? error.message : error)));
  const perfLogs = [];
  page.on('console', (message) => {
    if (message.type() === 'log' && /^\[typora-perf(?:\]|-spike\])/.test(message.text())) perfLogs.push(message.text());
  });
  await page.addInitScript(({ disableSceneStyleCache, seed }) => {
    Object.defineProperty(globalThis, '__typoraPerf', { value: true, configurable: true });
    Object.defineProperty(globalThis, '__typoraDisableSceneStyleCache', { value: disableSceneStyleCache, configurable: true });
    Object.defineProperty(globalThis, '__typoraSceneStyleCacheProbe', { value: { hits: 0, misses: 0 }, configurable: true });
    Object.defineProperty(globalThis, '__typoraLayoutTrace', { value: [], configurable: true });
    let state = seed >>> 0;
    Math.random = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  }, { disableSceneStyleCache: mode === 'baseline', seed: randomSeed });
  await page.goto(`http://127.0.0.1:${server.address().port}/typora/${game}/index.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => globalThis.__typora?.lastFrame, null, { timeout: 60000 });
  await page.waitForFunction(() => {
    const doc = globalThis.__typora?.dom?.window?.document;
    return doc && doc.querySelector('#screen-title') && !doc.querySelector('#screen-title').hidden;
  }, null, { timeout: 120000 });

  const dispatchClick = (selector) => page.evaluate((query) => {
    const target = globalThis.__typora.dom.window.document.querySelector(query);
    if (!target) throw new Error('missing benchmark target ' + query);
    target.dispatchEvent({ type: 'click', bubbles: true });
  }, selector);

  await dispatchClick('[data-action="play"]');
  await page.waitForFunction(() => {
    const doc = globalThis.__typora?.dom?.window?.document;
    return doc && doc.querySelector('#screen-deck') && !doc.querySelector('#screen-deck').hidden;
  }, null, { timeout: 10000 });
  await dispatchClick('#start-battle');
  await page.waitForFunction(() => {
    const doc = globalThis.__typora?.dom?.window?.document;
    return doc && doc.querySelector('#screen-battle') && !doc.querySelector('#screen-battle').hidden;
  }, null, { timeout: 15000 });
  await page.waitForTimeout(warmupMs);
  const sample = await page.evaluate((count) => new Promise((resolve) => {
    const intervals = [];
    const frameMs = [];
    const collectMs = [];
    const drawMs = [];
    const layoutMs = [];
    const syncLayoutMs = [];
    const layoutKinds = {};
    const layoutWho = {};
    const layoutSources = {};
    const layoutTraces = [];
    const layoutGeometry = [];
    let lastTraceCount = 0;
    let last, previousFrame;
    const tick = (now) => {
      const app = globalThis.__typora;
      if (last === undefined) {
        last = now;
        previousFrame = app.lastFrame;
        Object.assign(globalThis.__typoraSceneStyleCacheProbe, { hits: 0, misses: 0 });
        globalThis.__typoraLayoutTrace.length = 0;
        requestAnimationFrame(tick);
        return;
      }
      intervals.push(now - last);
      last = now;
      const frame = app && app.lastFrame;
      if (frame && frame !== previousFrame) {
        previousFrame = frame;
        frameMs.push(Number(frame.frameMs) || 0);
        collectMs.push(Number(frame.collectMs) || 0);
        drawMs.push(Number(frame.drawMs) || 0);
        layoutMs.push(Number(frame.layoutMs) || 0);
        syncLayoutMs.push(Number(frame.syncLayoutMs) || 0);
        if (frame.layoutKind && frame.layoutKind !== 'none') layoutKinds[frame.layoutKind] = (layoutKinds[frame.layoutKind] || 0) + 1;
        if (frame.layoutWho) layoutWho[frame.layoutWho] = (layoutWho[frame.layoutWho] || 0) + 1;
        if (frame.layoutSources) {
          for (const source of frame.layoutSources.split(',')) layoutSources[source] = (layoutSources[source] || 0) + 1;
        }
        if (frame.layoutKind && frame.layoutKind !== 'none') {
          const doc = app.dom.window.document;
          const rect = (selector) => {
            const box = doc.querySelector(selector)?.layout;
            return box ? [box.x, box.y, box.w, box.h] : null;
          };
          layoutGeometry.push({
            frame: frameMs.length - 1,
            sources: frame.layoutSources,
            timer: rect('#timer'),
            clock: rect('#battle-clock'),
            clockRow: rect('.clock-row'),
            enemy: rect('.battle-side.enemy'),
            player: rect('.battle-side.player'),
            elixirCount: rect('#elixir-count'),
            elixirOrb: rect('.elixir-orb'),
            bottom: rect('.battle-bottom'),
            hand: rect('#hand')
          });
        }
        const traces = globalThis.__typoraLayoutTrace || [];
        while (lastTraceCount < traces.length) {
          layoutTraces.push({ frame: frameMs.length - 1, who: frame.layoutWho, sources: frame.layoutSources, ...traces[lastTraceCount] });
          lastTraceCount += 1;
        }
      }
      if (intervals.length < count) requestAnimationFrame(tick);
      else resolve({ intervals, frameMs, collectMs, drawMs, layoutMs, syncLayoutMs, layoutKinds, layoutWho, layoutSources, layoutTraces, layoutGeometry,
        styleCache: { ...globalThis.__typoraSceneStyleCacheProbe } });
    };
    requestAnimationFrame(tick);
  }), sampleFrames);

  const { styleCache } = sample;
  const check = await page.evaluate(() => {
    const doc = globalThis.__typora.dom.window.document;
    const visualRect = (node) => {
      if (!node || typeof node.getBoundingClientRect !== 'function') return null;
      const box = node.getBoundingClientRect();
      return [Number(box.x ?? box.left), Number(box.y ?? box.top), Number(box.width), Number(box.height)];
    };
    return {
      battleVisible: !doc.querySelector('#screen-battle').hidden,
      handCards: doc.querySelectorAll('#hand .card').length,
      handIds: [...doc.querySelectorAll('#hand .card')].map((node) => node.dataset.cardId || ''),
      nextCardId: doc.querySelector('#next-card [data-card-id]')?.dataset.cardId || null,
      elixirSegments: doc.querySelectorAll('#elixir-bar i').length,
      canvas: [globalThis.__typora.canvas.width, globalThis.__typora.canvas.height],
      topHudRects: {
        enemy: visualRect(doc.querySelector('.battle-side.enemy')),
        clock: visualRect(doc.querySelector('#battle-clock')),
        player: visualRect(doc.querySelector('.battle-side.player'))
      },
      hudRects: {
        battle: visualRect(doc.querySelector('#screen-battle')),
        timer: visualRect(doc.querySelector('#timer')),
        elixir: visualRect(doc.querySelector('#elixir-bar')),
        hand: [...doc.querySelectorAll('#hand .card')].map(visualRect),
        segments: [...doc.querySelectorAll('#elixir-bar i')].map(visualRect)
      }
    };
  });
  await page.screenshot({ path: path.join(shotDir, `${mode}-${trial + 1}.png`) });
  await page.close();
  const metrics = ['intervals', 'frameMs', 'collectMs', 'drawMs', 'layoutMs', 'syncLayoutMs'];
  return {
    mode, trial: trial + 1, check, styleCache, perfLogs,
    raw: Object.fromEntries(metrics.map((key) => [key, sample[key]])),
    ...Object.fromEntries(metrics.map((key) => [key, stats(sample[key])])),
    layoutKinds: sample.layoutKinds,
    layoutWho: sample.layoutWho,
    layoutSources: sample.layoutSources,
    layoutTraces: sample.layoutTraces,
    layoutGeometry: sample.layoutGeometry
  };
}

try {
  // Alternate order between trials to reduce warm-cache and clock-order bias.
  for (let trial = 0; trial < trials; trial += 1) {
    const order = trial % 2 === 0 ? ['baseline', 'optimized'] : ['optimized', 'baseline'];
    for (const mode of order) {
      console.log(`[game-frame] START mode=${mode} trial=${trial + 1}/${trials}`);
      const result = await runTrial(mode, trial);
      samplesByMode[mode].push(result);
      console.log(`[game-frame] ${mode} trial=${trial + 1} interval p50/p90/p99=${result.intervals.median}/${result.intervals.p90}/${result.intervals.p99}ms frame p50/p90/p99=${result.frameMs.median}/${result.frameMs.p90}/${result.frameMs.p99}ms collect p50/p90=${result.collectMs.median}/${result.collectMs.p90}ms styleCache=${JSON.stringify(result.styleCache)} sources=${JSON.stringify(result.layoutSources)}`);
    }
  }
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}

const summary = {
  game, viewport: { width, height }, warmupMs, sampleFrames, trials, randomSeed,
  chrome: process.env.CHROME || null,
  modes: samplesByMode,
  errors: pageErrors
};
const pooledCollect = (mode) => stats(samplesByMode[mode].flatMap((trial) => trial.raw.collectMs));
const pooledFrame = (mode) => stats(samplesByMode[mode].flatMap((trial) => trial.raw.frameMs));
const baselineCollect = pooledCollect('baseline');
const optimizedCollect = pooledCollect('optimized');
const baselineFrame = pooledFrame('baseline');
const optimizedFrame = pooledFrame('optimized');
const baselineFrameTail = stats(samplesByMode.baseline.flatMap((trial) => trial.raw.frameMs));
const optimizedFrameTail = stats(samplesByMode.optimized.flatMap((trial) => trial.raw.frameMs));
const pooledLayoutBuild = (mode) => stats(samplesByMode[mode].flatMap((trial) => trial.layoutTraces.map((trace) => trace.buildMs)));
const baselineLayoutBuild = pooledLayoutBuild('baseline');
const optimizedLayoutBuild = pooledLayoutBuild('optimized');
const rectsClose = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
  && a.every((value, index) => Number.isFinite(value) && Number.isFinite(b[index]) && Math.abs(value - b[index]) <= 0.5);
// 计时器数字和圣水计数文本按当前秒数/计数变化，字宽会自然改变；这是内容差异，不是布局回归。
// 比较位置/高度等不稳定字段时忽略宽度（elixirCount 居中时 x 也随宽度变化），避免计时相位误报。
const rectsCloseWidthFree = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length
  && a.every((value, index) => index === 2 || (Number.isFinite(value) && Number.isFinite(b[index]) && Math.abs(value - b[index]) <= 0.5));
const checkGeometry = (base, candidate) => {
  if (!base?.hudRects || !candidate?.hudRects) return false;
  return ['battle', 'elixir'].every((key) => rectsClose(base.hudRects[key], candidate.hudRects[key]))
    && rectsCloseWidthFree(base.hudRects.timer, candidate.hudRects.timer)
    && ['enemy', 'clock', 'player'].every((key) => rectsClose(base.topHudRects?.[key], candidate.topHudRects?.[key]))
    && base.hudRects.hand.length === candidate.hudRects.hand.length
    && base.hudRects.hand.every((rect, index) => rectsClose(rect, candidate.hudRects.hand[index]))
    && base.hudRects.segments.length === candidate.hudRects.segments.length
    && base.hudRects.segments.every((rect, index) => rectsClose(rect, candidate.hudRects.segments[index]));
};
const geometryEquivalent = samplesByMode.baseline.length === trials && samplesByMode.optimized.length === trials
  && samplesByMode.baseline.every((baseline, trial) => checkGeometry(baseline.check, samplesByMode.optimized[trial]?.check));
// 计时器/圣水倒计时会在不同 wall-clock 相位触发额外的 scoped layout，事件次数和时间戳也不应作为回归信号；
// 只比较归一化后的唯一布局快照集合，并忽略由动态文本造成的宽度/x 变化；其他 HUD 几何仍严格比较。
const layoutGeometryKey = (geometry) => JSON.stringify({
  sources: geometry.sources || "",
  timer: Array.isArray(geometry.timer) ? [geometry.timer[0], geometry.timer[1], geometry.timer[3]] : geometry.timer,
  clockRow: Array.isArray(geometry.clockRow) ? [geometry.clockRow[0], geometry.clockRow[1], geometry.clockRow[3]] : geometry.clockRow,
  elixirCount: Array.isArray(geometry.elixirCount) ? [geometry.elixirCount[1], geometry.elixirCount[3]] : geometry.elixirCount,
  clock: geometry.clock,
  enemy: geometry.enemy,
  player: geometry.player,
  elixirOrb: geometry.elixirOrb,
  bottom: geometry.bottom,
  hand: geometry.hand
});
const layoutGeometryEquivalent = samplesByMode.baseline.length === trials && samplesByMode.optimized.length === trials
  && samplesByMode.baseline.every((baseline, trial) => {
    const candidate = samplesByMode.optimized[trial];
    if (!candidate) return false;
    const baselineSet = new Set(baseline.layoutGeometry.map(layoutGeometryKey));
    const candidateSet = new Set(candidate.layoutGeometry.map(layoutGeometryKey));
    return baselineSet.size === candidateSet.size && [...baselineSet].every((key) => candidateSet.has(key));
  });
const baselineCheck = samplesByMode.baseline[0]?.check;
const cardStateEquivalent = Boolean(baselineCheck)
  && ['baseline', 'optimized'].every((mode) => samplesByMode[mode].every((row) =>
    JSON.stringify(row.check.handIds) === JSON.stringify(baselineCheck.handIds)
    && row.check.nextCardId === baselineCheck.nextCardId));
const noFullLayouts = ['baseline', 'optimized'].every((mode) => samplesByMode[mode].every((row) =>
  !Object.keys(row.layoutKinds).some((kind) => kind.startsWith('full'))));
const hudPixels = compareStableHudScreenshots();
const collectGain = baselineCollect.median > 0 ? (baselineCollect.median - optimizedCollect.median) / baselineCollect.median : 0;
const frameDelta = baselineFrame.median > 0 ? optimizedFrame.median / baselineFrame.median - 1 : Infinity;
summary.comparison = {
  baselineCollectMedian: baselineCollect.median,
  optimizedCollectMedian: optimizedCollect.median,
  collectGainPercent: +(collectGain * 100).toFixed(1),
  baselineFrameMedian: baselineFrame.median,
  optimizedFrameMedian: optimizedFrame.median,
  frameDeltaPercent: +(frameDelta * 100).toFixed(1),
  baselineFrameP99: baselineFrameTail.p99,
  optimizedFrameP99: optimizedFrameTail.p99,
  frameP99DeltaPercent: baselineFrameTail.p99 > 0
    ? +((optimizedFrameTail.p99 / baselineFrameTail.p99 - 1) * 100).toFixed(1)
    : null,
  optimizedStyleCacheHits: samplesByMode.optimized.reduce((sum, trial) => sum + trial.styleCache.hits, 0),
  optimizedStyleCacheMisses: samplesByMode.optimized.reduce((sum, trial) => sum + trial.styleCache.misses, 0),
  baselineStyleCacheHits: samplesByMode.baseline.reduce((sum, trial) => sum + trial.styleCache.hits, 0),
  baselineLayoutBuildMedian: baselineLayoutBuild.median,
  optimizedLayoutBuildMedian: optimizedLayoutBuild.median,
  geometryEquivalent,
  layoutGeometryEquivalent,
  geometryNormalization: "dynamic text widths normalized; unique layout snapshots (timer/clockRow/elixirCount content-dependent fields ignored)",
  cardStateEquivalent,
  noFullLayouts,
  hudPixels
};
const report = path.join(outDir, `${runName}.json`);
const scenesValid = ['baseline', 'optimized'].every((mode) => samplesByMode[mode].length === trials
  && samplesByMode[mode].every((row) => row.check.battleVisible && row.check.handCards === 4 && row.check.elixirSegments === 10
    && row.check.handIds.every(Boolean) && row.check.nextCardId && row.check.canvas[0] === width && row.check.canvas[1] === height
    && row.frameMs.n === sampleFrames && row.collectMs.n === sampleFrames
    && (mode === 'baseline' ? row.styleCache.hits === 0 && row.styleCache.misses > 0
      : row.styleCache.hits > 0 && row.styleCache.misses > 0)));
const frameP99Delta = baselineFrameTail.p99 > 0 ? optimizedFrameTail.p99 / baselineFrameTail.p99 - 1 : Infinity;
const perfPass = frameDelta <= 0.05 && frameP99Delta <= 0.05 && optimizedCollect.median <= baselineCollect.median * 1.05;
summary.gates = {
  scenesValid, geometryEquivalent, layoutGeometryEquivalent, cardStateEquivalent, noFullLayouts, perfPass,
  hudPixels: hudPixels.pass,
  maxCollectRegressionPercent: 5, maxFrameRegressionPercent: 5, maxFrameP99RegressionPercent: 5
};
writeFileSync(report, JSON.stringify(summary, null, 2) + '\n');
console.log(`[game-frame] A/B collect median ${baselineCollect.median} → ${optimizedCollect.median}ms (${summary.comparison.collectGainPercent}% faster); frame median ${baselineFrame.median} → ${optimizedFrame.median}ms (${summary.comparison.frameDeltaPercent}%); style cache hits=${summary.comparison.optimizedStyleCacheHits}`);
console.log(`[game-frame] layout build median ${baselineLayoutBuild.median} → ${optimizedLayoutBuild.median}ms; geometryEquivalent=${geometryEquivalent} layoutGeometryEquivalent=${layoutGeometryEquivalent} cardStateEquivalent=${cardStateEquivalent} noFullLayouts=${noFullLayouts}`);
console.log(`[game-frame] stable HUD pixel check=${hudPixels.pass} regions=${JSON.stringify(hudPixels.comparisons)}`);
console.log(`[game-frame] pooled frame p99 ${baselineFrameTail.p99} → ${optimizedFrameTail.p99}ms (${summary.comparison.frameP99DeltaPercent}%); gate ≤5% regression`);
console.log(`[game-frame] ${scenesValid && geometryEquivalent && layoutGeometryEquivalent && cardStateEquivalent && noFullLayouts && hudPixels.pass && perfPass && !pageErrors.length ? 'PASS' : 'FAIL'} report=${path.relative(root, report)} errors=${pageErrors.length}`);
process.exitCode = scenesValid && geometryEquivalent && layoutGeometryEquivalent && cardStateEquivalent && noFullLayouts && hudPixels.pass && perfPass && !pageErrors.length ? 0 : 1;
