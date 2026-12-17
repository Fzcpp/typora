#!/usr/bin/env node
/**
 * Refresh only the generated web fixtures used by Typora's browser gates.
 * The game source/submodules remain untouched; this copies the current Typora
 * runtime into ignored site output, then rebuilds the requested adapter pages.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { GAMES_ROOT } from '../compat/tools/paths.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = path.join(root, 'out', 'performance-fixtures');
const testSite = path.join(fixtureRoot, 'site');
const tier = process.argv[2] || 'fast';
if (!['fast', 'render', 'full', 'battle'].includes(tier)) {
  console.error('[perf-fixtures] usage: node tools/prepare-performance.mjs <fast|render|full|battle>');
  process.exit(2);
}

const fastCases = [
  'absolute-inset', 'grid-tracks', 'text-mechanics', 'background-layers',
  'transform-bounds', 'box-shadow-inset', 'canvas-pixels', 'ui-controls',
  'opacity-group-transform', 'font-variant-numeric', 'text-clip',
  'container-query', 'multicol', 'mask', 'table-spans', 'css-vars'
];
const games = {
  full: ['sheep-sheep', 'brick-breaker', 'fruit-ninja', 'clash-royale'],
  fast: ['sheep-sheep', 'clash-royale'],
  render: ['sheep-sheep'],
  battle: ['clash-royale']
}[tier];
const typoraSite = path.join(testSite, 'typora');
rmSync(fixtureRoot, { recursive: true, force: true });
mkdirSync(path.join(testSite, 'games'), { recursive: true });
mkdirSync(typoraSite, { recursive: true });

for (const [source, destination] of [
  [path.join(root, 'src'), path.join(typoraSite, 'src')],
  [path.join(root, 'compat', 'src'), path.join(typoraSite, 'compat', 'src')]
]) {
  if (!existsSync(source)) throw new Error(`[perf-fixtures] missing source directory: ${source}`);
  rmSync(destination, { recursive: true, force: true });
  cpSync(source, destination, { recursive: true, force: true });
}

const wasm = path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm');
if (!existsSync(wasm)) throw new Error(`[perf-fixtures] missing layout wasm: ${wasm}`);
copyFileSync(wasm, path.join(typoraSite, 'layout_kernel.wasm'));

for (const game of games) {
  const src = path.join(GAMES_ROOT, game, 'site');
  if (!existsSync(path.join(src, 'game.html')) && !existsSync(path.join(src, 'index.html'))) throw new Error(`[perf-fixtures] missing built source game page: ${src}`);
  const originalTarget = path.join(testSite, 'games', game);
  cpSync(src, originalTarget, { recursive: true, force: true });
  const desktopTarget = path.join(typoraSite, game);
  rmSync(desktopTarget, { recursive: true, force: true });
  const viewport = game === 'clash-royale' ? '390x844' : '800x997';
  const args = [
    path.join(root, 'tools', 'build-game.mjs'), game,
    '--src', src,
    '--out', desktopTarget,
    '--viewport', viewport,
    '--runtime-prefix', '../src',
    '--compat-prefix', '../compat/src',
    '--wasm', '../layout_kernel.wasm'
  ];
  console.log(`[perf-fixtures] build ${game}`);
  const result = spawnSync(process.execPath, args, { cwd: root, env: process.env, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status || 1);
  const warmManifest = path.join(root, 'tools', 'warm-manifests', game + '.json');
  if (existsSync(warmManifest)) copyFileSync(warmManifest, path.join(desktopTarget, 'warm-manifest.json'));
}

if (tier === 'fast' || tier === 'render') {
  const runtimeArgs = [path.join(root, 'tools', 'runtime-layout.mjs')];
  if (tier === 'fast') for (const id of fastCases) runtimeArgs.push('--case', id);
  else runtimeArgs.push('--all');
  runtimeArgs.push('--emit-dir', 'out/runtime');
  console.log(`[perf-fixtures] refresh runtime layout (${tier === 'fast' ? fastCases.length : 'all'} cases)`);
  const runtime = spawnSync(process.execPath, runtimeArgs, { cwd: root, env: process.env, stdio: 'inherit' });
  if (runtime.status !== 0) process.exit(runtime.status || 1);
}

console.log(`[perf-fixtures] ready: ${games.join(', ')} · ${testSite}`);
