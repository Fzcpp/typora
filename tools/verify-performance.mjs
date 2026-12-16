#!/usr/bin/env node
/**
 * Repeatable, serial verification profiles for Typora iteration.
 *
 *   node tools/verify-performance.mjs fast
 *   node tools/verify-performance.mjs render
 *   CHROME=/path/to/chrome node tools/verify-performance.mjs full
 *
 * Browser tests are deliberately serial: concurrent Chromium/SwiftShader jobs
 * distort frame timings and can make pixel captures compete for GPU resources.
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tier = process.argv[2] || 'fast';
const validTiers = new Set(['fast', 'render', 'full']);
const gitOutput = (args) => {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return null; }
};

if (!validTiers.has(tier)) {
  console.error('[perf-suite] usage: node tools/verify-performance.mjs <fast|render|full>');
  process.exit(2);
}

const runNode = (label, args, env = null) => ({ label, command: [process.execPath, ...args].join(' '), executable: process.execPath, args, env });
const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const unitScript = String(packageJson.scripts?.test || '').trim().split(/\s+/);
if (unitScript[0] !== 'node' || unitScript[1] !== '--test') {
  throw new Error('[perf-suite] expected package.json test script to use node --test');
}

const fast = [
  runNode('prepare current browser fixture', ['tools/prepare-performance.mjs', 'fast']),
  runNode('verify current browser fixture', ['tools/check-performance-fixture.mjs']),
  // The runner supplies process.execPath itself; keep --test and all test files.
  runNode('unit tests', unitScript.slice(1)),
  runNode('conformance · 16 representative cases', [
    'tools/conformance-typora.mjs',
    '--only', 'absolute-inset,grid-tracks,text-mechanics,background-layers,transform-bounds,box-shadow-inset,canvas-pixels,ui-controls,opacity-group-transform,font-variant-numeric,text-clip,container-query,multicol,mask,table-spans,css-vars',
    '--out', 'verify-output/conformance-fast'
  ]),
  runNode('frame budget · sheep', ['tools/frame-budget.mjs']),
  runNode('frame budget · Clash Royale', ['tools/game-frame-budget.mjs'], { TYPORA_FRAME_TRIALS: '6', TYPORA_FRAME_SEED: '1592594996' })
];

const renderChecks = [
  runNode('pixel probes', ['tools/pixel-probes.mjs']),
  runNode('layer cache', ['tools/layer-check.mjs']),
  runNode('page diff 800x997', ['tools/page-diff.mjs', '--game', 'sheep-sheep', '--width', '800', '--height', '997']),
  runNode('page diff 1440x900', ['tools/page-diff.mjs', '--game', 'sheep-sheep', '--width', '1440', '--height', '900'])
];
const render = [
  runNode('prepare current browser fixture', ['tools/prepare-performance.mjs', 'render']),
  runNode('verify current browser fixture', ['tools/check-performance-fixture.mjs']),
  ...renderChecks
];

const full = [
  runNode('prepare current browser fixtures', ['tools/prepare-performance.mjs', 'full']),
  runNode('verify current browser fixture', ['tools/check-performance-fixture.mjs']),
  runNode('unit tests', unitScript.slice(1)),
  // conformance consumes out/runtime snapshots; refresh them before comparing
  // so a full run never silently validates against a stale runtime table.
  runNode('runtime layout', ['tools/runtime-layout.mjs', '--all', '--emit-dir', 'out/runtime']),
  runNode('conformance', ['tools/conformance-typora.mjs']),
  runNode('frame budget', ['tools/frame-budget.mjs']),
  runNode('frame budget · Clash Royale', ['tools/game-frame-budget.mjs'], { TYPORA_FRAME_TRIALS: '6', TYPORA_FRAME_SEED: '1592594996' }),
  ...renderChecks,
  runNode('hover', ['tools/hover-check.mjs']),
  runNode('fly animation', ['tools/fly-animation.mjs']),
  runNode('screen cycle', ['tools/screen-cycle.mjs']),
  runNode('viewport adapt', ['tools/viewport-adapt.mjs']),
  runNode('scroll', ['tools/scroll-check.mjs']),
  runNode('touch scroll', ['tools/touch-scroll-check.mjs']),
  runNode('font variants', ['tools/font-variant-check.mjs']),
  runNode('SVG', ['tools/svg-check.mjs']),
  runNode('mask', ['tools/mask-check.mjs']),
  runNode('container queries', ['tools/container-check.mjs']),
  runNode('multi-column', ['tools/multicol-check.mjs']),
  runNode('stress', ['tools/stress-check.mjs', '--count', '400', '--backdrop', '--anim', '--text', '--rounds', '2']),
  runNode('wx smoke sheep-sheep', ['tools/wx-smoke.mjs', 'sheep-sheep']),
  runNode('wx smoke brick-breaker', ['tools/wx-smoke.mjs', 'brick-breaker']),
  runNode('wx smoke fruit-ninja', ['tools/wx-smoke.mjs', 'fruit-ninja'])
];

const selected = tier === 'fast' ? fast : tier === 'render' ? render : full;
selected.push(runNode('verify fixture after tests', ['tools/check-performance-fixture.mjs']));
const startedAt = new Date();
const results = [];
const suiteStart = performance.now();
const isolatedTestSite = path.join(root, 'out', 'performance-fixtures', 'site');
const suiteEnv = { ...process.env, TYPORA_TEST_SITE: isolatedTestSite };

console.log(`[perf-suite] tier=${tier} steps=${selected.length} execution=serial`);
console.log(`[perf-suite] CHROME=${process.env.CHROME || '(Playwright default)'}`);
console.log('[perf-suite] Set CHROME to a local Chrome executable if Playwright Chromium is unavailable.');

for (let index = 0; index < selected.length; index += 1) {
  const step = selected[index];
  const stepStart = performance.now();
  console.log(`\n[${index + 1}/${selected.length}] START ${step.label}`);
  const code = await new Promise((resolve) => {
    const child = spawn(step.executable, step.args, {
      cwd: root,
      env: { ...suiteEnv, ...(step.env || {}) },
      stdio: 'inherit',
      windowsHide: true
    });
    child.once('error', (error) => {
      console.error(`[perf-suite] spawn error: ${error.message}`);
      resolve(127);
    });
    child.once('exit', (status, signal) => resolve(status == null ? (signal ? 128 : 1) : status));
  });
  const durationMs = Math.round(performance.now() - stepStart);
  const result = { label: step.label, command: step.command, exitCode: code, durationMs };
  results.push(result);
  console.log(`[${index + 1}/${selected.length}] ${code === 0 ? 'PASS' : 'FAIL'} ${step.label} (${(durationMs / 1000).toFixed(1)}s, exit=${code})`);
  if (code !== 0 && index < 2) break; // No timings against a missing or stale build.
}

const durationMs = Math.round(performance.now() - suiteStart);
const passed = results.filter((entry) => entry.exitCode === 0).length;
const failed = results.length - passed;
const summary = {
  tier,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  durationMs,
  environment: {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    gitHead: gitOutput(['rev-parse', 'HEAD']),
    workingTreeModified: Boolean(gitOutput(['status', '--porcelain']))
  },
  chrome: process.env.CHROME || null,
  passed,
  failed,
  results
};
const reportDir = path.join(root, 'verify-output', 'performance');
mkdirSync(reportDir, { recursive: true });
const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
const reportPath = path.join(reportDir, `${tier}-${stamp}.json`);
const latestPath = path.join(reportDir, `latest-${tier}.json`);
const report = JSON.stringify(summary, null, 2) + '\n';
writeFileSync(reportPath, report);
writeFileSync(latestPath, report);

console.log(`\n[perf-suite] ${passed}/${results.length} passed, ${failed} failed in ${(durationMs / 1000).toFixed(1)}s`);
console.log(`[perf-suite] report: ${path.relative(root, reportPath)} (latest: ${path.relative(root, latestPath)})`);
process.exitCode = failed === 0 ? 0 : 1;
