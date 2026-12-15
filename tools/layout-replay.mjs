#!/usr/bin/env node
/**
 * Capture and replay real Clash Royale layout-delta requests.
 *
 *   node tools/layout-replay.mjs --compare path/to/before.wasm
 *   node tools/layout-replay.mjs --input verify-output/performance/layout-replay-*.payloads.json
 *
 * With no --input the current isolated battle fixture is opened, the title →
 * deck → battle path is driven with a fixed seed, and the delta JSON payloads
 * are saved before replay. Replay compares output bytes as well as kernel time.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromTypora = createRequire(path.join(root, 'package.json'));
const { chromium } = requireFromTypora('playwright');

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 ? String(argv[at + 1] || fallback || '') : fallback;
};
const has = (name) => argv.includes(name);
if (has('--help') || has('-h')) {
  console.log('usage: node tools/layout-replay.mjs [--input file] [--compare before.wasm] [--wasm after.wasm] [--rounds N]');
  process.exit(0);
}

const game = 'clash-royale';
const seed = 1592594996;
const rounds = Number(option('--rounds', 100));
if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error('[layout-replay] --rounds must be a positive integer');
const warmupRounds = 2;
const wasmAfter = path.resolve(option('--wasm', path.join(root, 'layout-kernel', 'dist', 'layout_kernel.wasm')));
const wasmBefore = option('--compare') ? path.resolve(option('--compare')) : null;
const inputPath = option('--input');
const outputPath = path.resolve(option('--out', path.join(root, 'verify-output', 'performance', `layout-replay-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)));
let capturePath = null;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stats = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, p50: null, p90: null, p99: null, max: null, mean: null };
  const at = (q) => +sorted[Math.floor((sorted.length - 1) * q)].toFixed(3);
  return { n: sorted.length, p50: at(.5), p90: at(.9), p99: at(.99), max: at(1), mean: +(sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(3) };
};

async function capture() {
  const site = path.resolve(process.env.TYPORA_TEST_SITE || path.join(root, 'out', 'performance-fixtures', 'site'));
  const pageRoot = path.join(site, 'typora', game);
  if (!process.env.TYPORA_TEST_SITE) {
    execFileSync(process.execPath, ['tools/prepare-performance.mjs', 'battle'], { cwd: root, stdio: 'inherit' });
  }
  if (!existsSync(path.join(pageRoot, 'compiled.json'))) throw new Error('[layout-replay] missing fixture ' + pageRoot);
  execFileSync(process.execPath, ['tools/check-performance-fixture.mjs'], { cwd: root, stdio: 'inherit' });
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png' };
  const server = createServer((request, response) => {
    let url = decodeURIComponent(String(request.url || '/').split('?')[0]);
    if (url.endsWith('/')) url += 'index.html';
    const file = path.join(site, url);
    if (!file.startsWith(site + path.sep) || !existsSync(file) || statSync(file).isDirectory()) { response.statusCode = 404; response.end('not found'); return; }
    response.setHeader('content-type', mime[path.extname(file)] || 'application/octet-stream');
    response.end(readFileSync(file));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.CHROME ? { executablePath: process.env.CHROME } : {}) });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
    await page.addInitScript(({ seed: initial }) => {
      Object.defineProperty(globalThis, '__typoraReplayPayloads', { value: [], configurable: true });
      const originalStringify = JSON.stringify;
      JSON.stringify = function stringify(value, ...args) {
        const text = originalStringify.call(JSON, value, ...args);
        if (value && value.tree && Array.isArray(value.upsert) && Object.prototype.hasOwnProperty.call(value, 'reset') && value.viewport) {
          globalThis.__typoraReplayPayloads.push(text);
        }
        return text;
      };
      let state = initial >>> 0;
      Math.random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };
    }, { seed });
    await page.goto(`http://127.0.0.1:${server.address().port}/typora/${game}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => globalThis.__typora?.lastFrame, null, { timeout: 60000 });
    await page.waitForFunction(() => globalThis.__typora?.dom?.window?.document?.querySelector('#screen-title') && !globalThis.__typora.dom.window.document.querySelector('#screen-title').hidden, null, { timeout: 120000 });
    const click = (selector) => page.evaluate((query) => {
      const target = globalThis.__typora.dom.window.document.querySelector(query);
      if (!target) throw new Error('missing replay target ' + query);
      target.dispatchEvent({ type: 'click', bubbles: true });
    }, selector);
    await click('[data-action="play"]');
    await page.waitForFunction(() => globalThis.__typora.dom.window.document.querySelector('#screen-deck')?.hidden === false, null, { timeout: 10000 });
    await click('#start-battle');
    await page.waitForFunction(() => globalThis.__typora.dom.window.document.querySelector('#screen-battle')?.hidden === false, null, { timeout: 15000 });
    await page.waitForFunction(() => {
      const doc = globalThis.__typora?.dom?.window?.document;
      if (!doc || doc.querySelector('#screen-battle')?.hidden) return false;
      const count = String(doc.querySelector('#elixir-count')?.textContent || '').trim();
      if (!count || count === '5') return false;
      return globalThis.__typoraReplayPayloads.some((text) => {
        const delta = JSON.parse(text);
        return delta.upsert.length === 60
          && delta.upsert.some((node) => node.path === 'div/div[1]/div[1]/b[1]' && node.text === count);
      });
    }, null, { timeout: 30000 });
    return await page.evaluate(() => globalThis.__typoraReplayPayloads.slice());
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

let payloads;
if (inputPath) {
  const loaded = JSON.parse(readFileSync(path.resolve(inputPath), 'utf8'));
  payloads = Array.isArray(loaded) ? loaded : loaded.payloads;
} else {
  payloads = await capture();
  capturePath = /\.json$/i.test(outputPath) ? outputPath.replace(/\.json$/i, '.payloads.json') : outputPath + '.payloads.json';
  mkdirSync(path.dirname(capturePath), { recursive: true });
  writeFileSync(capturePath, JSON.stringify({ game, seed, capturedAt: new Date().toISOString(), payloads }, null, 2) + '\n');
}
if (!Array.isArray(payloads) || !payloads.length) throw new Error('[layout-replay] no payloads');
payloads = payloads.map((payload) => typeof payload === 'string' ? payload : JSON.stringify(payload));
for (const file of [wasmAfter, ...(wasmBefore ? [wasmBefore] : [])]) if (!existsSync(file)) throw new Error('[layout-replay] missing wasm ' + file);

async function createRunner(file) {
  const bytes = readFileSync(file);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const api = instance.exports;
  return {
    hash: sha256(bytes),
    run(text) {
      const input = Buffer.from(text);
      const pointer = api.alloc(input.length);
      new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
      const started = process.hrtime.bigint();
      const length = api.layout_delta_len(pointer, input.length);
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      return { elapsed, output: Buffer.from(new Uint8Array(api.memory.buffer, api.result_ptr(), length)) };
    }
  };
}

const runners = { after: await createRunner(wasmAfter) };
if (wasmBefore) runners.before = await createRunner(wasmBefore);
const measurements = Object.fromEntries(Object.keys(runners).map((name) => [name, payloads.map(() => [])]));
const runOrder = Object.keys(runners);
const expected = [];
let compared = 0;
for (let round = 0; round < warmupRounds + rounds; round += 1) {
  const order = round % 2 === 0 ? runOrder : [...runOrder].reverse();
  for (const name of order) {
    for (let index = 0; index < payloads.length; index += 1) {
      const result = runners[name].run(payloads[index]);
      if (round >= warmupRounds) measurements[name][index].push(result.elapsed);
      if (!expected[index]) {
        const response = JSON.parse(result.output);
        if (response.error || !Array.isArray(response.nodes)) throw new Error(`[layout-replay] invalid response at payload ${index}`);
        expected[index] = result.output;
      } else if (!expected[index].equals(result.output)) {
        throw new Error(`[layout-replay] output mismatch in ${name}, round ${round + 1}, payload ${index}`);
      }
      if (wasmBefore && name === order[1]) compared += 1;
    }
  }
}
const rows = payloads.map((text, index) => {
  const request = JSON.parse(text);
  return { index, tree: request.tree, reset: request.reset, upserts: request.upsert.length, bytes: Buffer.byteLength(text), ...Object.fromEntries(Object.keys(runners).map((name) => [name, stats(measurements[name][index])])) };
});
const steadyRows = rows.filter((row) => !row.reset);
const report = {
  game, seed, rounds, warmupRounds, payloads: payloads.length,
  capture: capturePath ? path.relative(root, capturePath) : path.relative(root, path.resolve(inputPath)),
  wasm: Object.fromEntries(Object.entries(runners).map(([name, runner]) => [name, runner.hash])),
  outputEquivalent: wasmBefore ? compared === payloads.length * (rounds + warmupRounds) : null,
  compared, rawMs: measurements,
  pooled: Object.fromEntries(Object.keys(runners).map((name) => [name, stats(measurements[name].flat())])),
  // 口径：upserts===60 且 reset===true 是首次进入 scope 的 reset 样本，不是稳态 delta。
  target60Reset: rows.filter((row) => row.upserts === 60 && row.reset),
  steadyRows,
  steadyPooled: Object.fromEntries(Object.keys(runners).map((name) => [name, steadyRows.length ? stats(steadyRows.flatMap((row) => measurements[name][row.index])) : null])),
  rows
};
mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log(`[layout-replay] payloads=${payloads.length} rounds=${rounds} outputEquivalent=${report.outputEquivalent}`);
console.log('[layout-replay] pooled ' + Object.entries(report.pooled).map(([name, value]) => `${name} p50/p90/p99=${value.p50}/${value.p90}/${value.p99}ms`).join(' · '));
if (report.target60Reset.length) console.log('[layout-replay] reset 60-node ' + report.target60Reset.map((row) => `${Object.keys(runners).map((name) => `${name}=${row[name].p50}/${row[name].p90}/${row[name].p99}`).join(',')}`).join(' · '));
if (report.steadyRows.length) console.log('[layout-replay] steady pooled ' + Object.entries(report.steadyPooled).map(([name, value]) => `${name}=${value ? value.p50 + '/' + value.p90 + '/' + value.p99 : '-'}`).join(' · '));
console.log('[layout-replay] rows steady=' + report.steadyRows.length + ' reset=' + (rows.length - report.steadyRows.length));
console.log('[layout-replay] report=' + path.relative(root, outputPath));
process.exitCode = report.outputEquivalent === false ? 1 : 0;
