#!/usr/bin/env node
/**
 * Capture and replay Clash Royale layout frames on the LK2/LKO2 binary ABI.
 *
 *   node tools/layout-replay.mjs --rounds 100
 *   node tools/layout-replay.mjs --compare path/to/before.wasm --rounds 100
 *   node tools/layout-replay.mjs --input verify-output/performance/layout-replay-*.frames.json
 *
 * With no --input the current isolated battle fixture is opened, the title -> deck ->
 * battle path is driven with a fixed seed, and every kernel_step(input) -> output frame
 * is recorded as base64 in a schema v2 capture file:
 *   { version: 2, game, seed, capturedAt, captureWasmSha256, frames: [{ treeKey, kind, input, output }] }
 * Replay calls only kernel_step() and compares LKO2 output bytes as well as kernel time.
 * Legacy JSON payload files ({ game, seed, payloads: [...] }) are rejected with exit code 2
 * and an explicit re-capture hint; they are never consumed silently.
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
const utf8 = new TextDecoder();

const argv = process.argv.slice(2);
const option = (name, fallback = null) => {
  const at = argv.indexOf(name);
  return at >= 0 ? String(argv[at + 1] || fallback || '') : fallback;
};
const has = (name) => argv.includes(name);
if (has('--help') || has('-h')) {
  console.log('usage: node tools/layout-replay.mjs [--input frames.json] [--compare before.wasm] [--wasm after.wasm] [--rounds N] [--out report.json]');
  console.log('[layout-replay] capture schema v2: { version: 2, frames: [{ treeKey, kind, input, output }] } (LK2/LKO2 base64)');
  console.log('[layout-replay] legacy JSON payload files are rejected; re-capture without --input.');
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
const outputPath = path.resolve(option('--out', path.join(root, 'verify-output', 'performance', 'layout-replay-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json')));
let capturePath = null;

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stats = (values) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, p50: null, p90: null, p99: null, max: null, mean: null };
  const at = (q) => +sorted[Math.floor((sorted.length - 1) * q)].toFixed(3);
  return { n: sorted.length, p50: at(.5), p90: at(.9), p99: at(.99), max: at(1), mean: +(sorted.reduce((a, b) => a + b, 0) / sorted.length).toFixed(3) };
};

function rejectInput(message) {
  console.error('[layout-replay] ' + message);
  console.error('[layout-replay] re-capture binary LK2 frames without --input: node tools/layout-replay.mjs --rounds 100');
  process.exit(2);
}

function decodeBase64Strict(text, label) {
  if (typeof text !== 'string' || text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    rejectInput(label + ' is not valid base64');
  }
  const bytes = Buffer.from(text, 'base64');
  if (bytes.toString('base64') !== text) rejectInput(label + ' is not canonical base64');
  return bytes;
}

function createBytesReader(bytes) {
  let pos = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (n) => { if (n < 0 || pos + n > bytes.length) throw new Error('truncated frame'); };
  return {
    get pos() { return pos; },
    get length() { return bytes.length; },
    u8() { need(1); return bytes[pos++]; },
    u16() { need(2); const value = view.getUint16(pos, true); pos += 2; return value; },
    u32() { need(4); const value = view.getUint32(pos, true); pos += 4; return value; },
    f32() { need(4); const value = view.getFloat32(pos, true); pos += 4; return value; },
    bytes(n) { need(n); const out = bytes.subarray(pos, pos + n); pos += n; return out; },
    varint() {
      let value = 0;
      for (let index = 0; index < 5; index += 1) {
        const byte = this.u8();
        value += (byte & 0x7F) * (2 ** (index * 7));
        if ((byte & 0x80) === 0) return value;
      }
      throw new Error('invalid varint');
    },
    str() { const n = this.varint(); return utf8.decode(this.bytes(n)); },
    opt(read) { return this.u8() ? read() : null; },
  };
}

function skipFontMetrics(r) {
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32());
}
function skipTextMetrics(r) {
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32(); r.f32(); r.f32();
}
function skipFirstLineText(r) {
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32()); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32();
  if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) r.f32(); }
}
function skipInlineEntry(r) {
  if (r.u8() === 1) { r.varint(); return; }
  r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32()); r.f32();
  r.opt(() => r.str()); r.opt(() => r.varint());
  if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) r.f32(); }
  r.f32(); r.f32(); r.u8(); r.opt(() => r.f32());
  if (r.u8()) skipFirstLineText(r);
}
function skipTextBundle(r) {
  const text = r.str();
  if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) skipInlineEntry(r); }
  if (r.u8()) skipTextMetrics(r);
  if (r.u8()) skipFontMetrics(r);
  r.u32();
  return text;
}
function skipStyleValue(r) {
  const tag = r.u8();
  if (tag === 1) r.str();
  else if (tag === 2) { for (let k = 0; k < 8; k += 1) r.u8(); }
  else if (tag === 3) r.u8();
  else if (tag !== 0) throw new Error('bad style value tag');
}
function skipStyleRecord(r, typedStyle) {
  if (typedStyle) {
    if (r.u8() !== 0xFF || r.u8() !== 2) throw new Error('bad typed style header');
    r.u32();
    const known = r.varint();
    for (let i = 0; i < known; i += 1) { r.varint(); skipStyleValue(r); }
    const extras = r.varint();
    for (let i = 0; i < extras; i += 1) { r.str(); skipStyleValue(r); }
    return;
  }
  const count = r.varint();
  for (let i = 0; i < count; i += 1) { r.str(); skipStyleValue(r); }
}
function readNodeRecord(r) {
  r.varint(); r.varint(); r.varint();
  r.varint(); r.varint(); r.str();
  r.varint(); r.varint();
  const flags = r.u8();
  if (flags & 1) { r.f32(); r.f32(); }
  if (flags & 2) { r.varint(); if (r.u8()) skipFontMetrics(r); }
}

function parseLk2Meta(bytes) {
  const r = createBytesReader(bytes);
  if (utf8.decode(r.bytes(4)) !== 'LK2\0') throw new Error('input magic is not LK2');
  if (r.u16() !== 2) throw new Error('input version is not 2');
  const kindByte = r.u8();
  if (kindByte !== 0 && kindByte !== 1) throw new Error('invalid input frame kind');
  const kind = kindByte === 0 ? 'full' : 'delta';
  const flags = r.u8();
  if (flags & ~0x07) throw new Error('invalid input frame flags');
  const frameId = r.u32();
  const viewport = { width: r.f32(), height: r.f32(), dpr: r.f32() };
  const treeKey = r.str();
  const typedStyle = (flags & 0x04) !== 0;
  let nodeCount = null;
  let opsCount = null;
  if (kindByte === 0) {
    const roots = r.varint();
    for (let i = 0; i < roots; i += 1) r.varint();
    const styles = r.varint();
    for (let i = 0; i < styles; i += 1) { r.varint(); skipStyleRecord(r, typedStyle); }
    const texts = r.varint();
    for (let i = 0; i < texts; i += 1) { r.varint(); skipTextBundle(r); }
    nodeCount = r.varint();
    for (let i = 0; i < nodeCount; i += 1) readNodeRecord(r);
    if (flags & 0x01) {
      const marks = r.varint();
      for (let i = 0; i < marks; i += 1) { r.varint(); r.varint(); }
    }
  } else {
    opsCount = r.varint();
    for (let i = 0; i < opsCount; i += 1) {
      const op = r.u8();
      if (op === 0x01) { r.f32(); r.f32(); r.f32(); }
      else if (op === 0x02) readNodeRecord(r);
      else if (op === 0x03) r.varint();
      else if (op === 0x04) { r.varint(); r.varint(); r.varint(); }
      else if (op === 0x05) { r.varint(); r.varint(); }
      else if (op === 0x06) { r.varint(); r.varint(); }
      else if (op === 0x07) { r.varint(); const count = r.varint(); for (let k = 0; k < count; k += 1) r.varint(); }
      else if (op === 0x08) { r.u8(); if (r.u8()) r.varint(); }
      else if (op === 0x09) { r.varint(); skipStyleRecord(r, typedStyle); }
      else if (op === 0x0A) { r.varint(); skipTextBundle(r); }
      else if (op === 0x0B) { /* Reset has no payload */ }
      else if (op === 0x0D) { r.varint(); r.varint(); }
      else throw new Error('unknown delta opcode ' + op);
    }
  }
  if (r.pos !== bytes.length) throw new Error('input frame trailing bytes');
  return { kind, kindByte, flags, frameId, viewport, treeKey, nodeCount, opsCount };
}

function parseLko2Header(bytes) {
  const r = createBytesReader(bytes);
  if (utf8.decode(r.bytes(4)) !== 'LKO2') throw new Error('output magic is not LKO2');
  if (r.u16() !== 2) throw new Error('output version is not 2');
  const status = r.u8();
  const frameId = r.u32();
  return { status, frameId };
}

function normalizeFrames(rawFrames, sourceLabel) {
  if (!Array.isArray(rawFrames) || !rawFrames.length) rejectInput(sourceLabel + ' has no frames');
  return rawFrames.map((raw, index) => {
    const label = sourceLabel + ' frames[' + index + ']';
    if (!raw || typeof raw !== 'object') rejectInput(label + ' is not an object');
    const input = decodeBase64Strict(raw.input, label + '.input');
    const output = decodeBase64Strict(raw.output, label + '.output');
    let meta;
    try { meta = parseLk2Meta(input); } catch (error) { rejectInput(label + '.input is not a valid LK2 frame: ' + (error && error.message || error)); }
    if (typeof raw.treeKey !== 'string' || raw.treeKey !== meta.treeKey) rejectInput(label + '.treeKey does not match LK2 header');
    if (raw.kind !== meta.kind) rejectInput(label + '.kind does not match LK2 header');
    let outHeader;
    try { outHeader = parseLko2Header(output); } catch (error) { rejectInput(label + '.output is not a valid LKO2 frame: ' + (error && error.message || error)); }
    if (outHeader.status !== 0) rejectInput(label + '.output has status ' + outHeader.status + '; re-capture clean frames');
    if (outHeader.frameId !== meta.frameId) rejectInput(label + '.output frameId does not match input frameId');
    return {
      treeKey: meta.treeKey,
      kind: meta.kind,
      input: raw.input,
      output: raw.output,
      inputBuffer: input,
      outputBuffer: output,
      meta,
      inputBytes: input.length,
      outputBytes: output.length,
    };
  });
}

function installPageCapture(payload) {
  const seed = payload.seed;
  const frames = [];
  Object.defineProperty(globalThis, '__typoraReplayFrames', { value: frames, configurable: true });
  let state = seed >>> 0;
  Math.random = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };

  const textDecoder = new TextDecoder();
  function bytesToBase64(bytes) {
    let binary = '';
    const chunk = 0x8000;
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
  }
  function createReader(bytes) {
    let pos = 0;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const need = (n) => { if (n < 0 || pos + n > bytes.length) throw new Error('truncated frame'); };
    return {
      get pos() { return pos; },
      u8() { need(1); return bytes[pos++]; },
      u16() { need(2); const value = view.getUint16(pos, true); pos += 2; return value; },
      u32() { need(4); const value = view.getUint32(pos, true); pos += 4; return value; },
      f32() { need(4); const value = view.getFloat32(pos, true); pos += 4; return value; },
      bytes(n) { need(n); const out = bytes.subarray(pos, pos + n); pos += n; return out; },
      varint() {
        let value = 0;
        for (let index = 0; index < 5; index += 1) {
          const byte = this.u8();
          value += (byte & 0x7F) * (2 ** (index * 7));
          if ((byte & 0x80) === 0) return value;
        }
        throw new Error('invalid varint');
      },
      str() { const n = this.varint(); return textDecoder.decode(this.bytes(n)); },
      opt(read) { return this.u8() ? read() : null; },
    };
  }
  function skipFontMetrics(r) {
    r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32());
  }
  function skipTextMetrics(r) {
    r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32(); r.f32(); r.f32();
  }
  function skipFirstLineText(r) {
    r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32()); r.f32(); r.opt(() => r.f32()); r.f32(); r.f32();
    if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) r.f32(); }
  }
  function skipInlineEntry(r) {
    if (r.u8() === 1) { r.varint(); return; }
    r.f32(); r.f32(); r.f32(); r.opt(() => r.f32()); r.opt(() => r.f32()); r.f32();
    r.opt(() => r.str()); r.opt(() => r.varint());
    if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) r.f32(); }
    r.f32(); r.f32(); r.u8(); r.opt(() => r.f32());
    if (r.u8()) skipFirstLineText(r);
  }
  function skipTextBundle(r) {
    const text = r.str();
    if (r.u8()) { const count = r.varint(); for (let i = 0; i < count; i += 1) skipInlineEntry(r); }
    if (r.u8()) skipTextMetrics(r);
    if (r.u8()) skipFontMetrics(r);
    r.u32();
    return text;
  }
  function skipStyleValue(r) {
    const tag = r.u8();
    if (tag === 1) r.str();
    else if (tag === 2) { for (let k = 0; k < 8; k += 1) r.u8(); }
    else if (tag === 3) r.u8();
    else if (tag !== 0) throw new Error('bad style value tag');
  }
  function skipStyleRecord(r, typedStyle) {
    if (typedStyle) {
      if (r.u8() !== 0xFF || r.u8() !== 2) throw new Error('bad typed style header');
      r.u32();
      const known = r.varint();
      for (let i = 0; i < known; i += 1) { r.varint(); skipStyleValue(r); }
      const extras = r.varint();
      for (let i = 0; i < extras; i += 1) { r.str(); skipStyleValue(r); }
      return;
    }
    const count = r.varint();
    for (let i = 0; i < count; i += 1) { r.str(); skipStyleValue(r); }
  }
  function readNodeRecord(r) {
    r.varint(); r.varint(); r.varint();
    r.varint(); r.varint(); r.str();
    r.varint(); r.varint();
    const flags = r.u8();
    if (flags & 1) { r.f32(); r.f32(); }
    if (flags & 2) { r.varint(); if (r.u8()) skipFontMetrics(r); }
  }
  function parseInputMeta(bytes) {
    const r = createReader(bytes);
    if (textDecoder.decode(r.bytes(4)) !== 'LK2\0') throw new Error('input magic is not LK2');
    if (r.u16() !== 2) throw new Error('input version is not 2');
    const kindByte = r.u8();
    if (kindByte !== 0 && kindByte !== 1) throw new Error('invalid input frame kind');
    const kind = kindByte === 0 ? 'full' : 'delta';
    const flags = r.u8();
    r.u32();
    r.f32(); r.f32(); r.f32();
    const treeKey = r.str();
    const typedStyle = (flags & 0x04) !== 0;
    let nodeCount = null;
    let opsCount = null;
    const texts = [];
    if (kindByte === 0) {
      const roots = r.varint();
      for (let i = 0; i < roots; i += 1) r.varint();
      const styles = r.varint();
      for (let i = 0; i < styles; i += 1) { r.varint(); skipStyleRecord(r, typedStyle); }
      const textCount = r.varint();
      for (let i = 0; i < textCount; i += 1) { r.varint(); texts.push(skipTextBundle(r)); }
      nodeCount = r.varint();
      for (let i = 0; i < nodeCount; i += 1) readNodeRecord(r);
      if (flags & 0x01) {
        const marks = r.varint();
        for (let i = 0; i < marks; i += 1) { r.varint(); r.varint(); }
      }
    } else {
      opsCount = r.varint();
      for (let i = 0; i < opsCount; i += 1) {
        const op = r.u8();
        if (op === 0x01) { r.f32(); r.f32(); r.f32(); }
        else if (op === 0x02) readNodeRecord(r);
        else if (op === 0x03) r.varint();
        else if (op === 0x04) { r.varint(); r.varint(); r.varint(); }
        else if (op === 0x05) { r.varint(); r.varint(); }
        else if (op === 0x06) { r.varint(); r.varint(); }
        else if (op === 0x07) { r.varint(); const count = r.varint(); for (let k = 0; k < count; k += 1) r.varint(); }
        else if (op === 0x08) { r.u8(); if (r.u8()) r.varint(); }
        else if (op === 0x09) { r.varint(); skipStyleRecord(r, typedStyle); }
        else if (op === 0x0A) { r.varint(); skipTextBundle(r); }
        else if (op === 0x0B) { /* Reset */ }
        else if (op === 0x0D) { r.varint(); r.varint(); }
        else throw new Error('unknown delta opcode ' + op);
      }
    }
    return { kind, flags, treeKey, nodeCount, opsCount, texts };
  }

  function recordFrame(input, output) {
    let meta = null;
    try { meta = parseInputMeta(input); } catch { meta = null; }
    const frame = {
      treeKey: meta ? meta.treeKey : '',
      kind: meta ? meta.kind : 'unknown',
      flags: meta ? meta.flags : 0,
      nodeCount: meta ? meta.nodeCount : null,
      opsCount: meta ? meta.opsCount : null,
      texts: meta ? meta.texts : [],
      input: bytesToBase64(input),
      output: bytesToBase64(output),
    };
    frames.push(frame);
  }

  function wrapExports(realExports) {
    return {
      memory: realExports.memory,
      alloc: (length) => realExports.alloc(length),
      result_ptr: () => realExports.result_ptr(),
      kernel_step: (pointer, length) => {
        const memory = realExports.memory;
        const input = new Uint8Array(memory.buffer, pointer, length).slice();
        const outLength = realExports.kernel_step(pointer, length);
        const output = new Uint8Array(memory.buffer, realExports.result_ptr(), outLength).slice();
        try { recordFrame(input, output); } catch { /* capture must never break layout */ }
        return outLength;
      },
    };
  }
  function wrapResult(result) {
    if (result && result.instance && result.instance.exports) {
      return { module: result.module, instance: { exports: wrapExports(result.instance.exports) } };
    }
    if (result && result.exports) return { exports: wrapExports(result.exports) };
    return result;
  }
  const originalStreaming = WebAssembly.instantiateStreaming;
  if (typeof originalStreaming === 'function') {
    WebAssembly.instantiateStreaming = function patchedInstantiateStreaming(...args) {
      return originalStreaming.apply(this, args).then(wrapResult);
    };
  }
  const originalInstantiate = WebAssembly.instantiate;
  if (typeof originalInstantiate === 'function') {
    WebAssembly.instantiate = function patchedInstantiate(...args) {
      return Promise.resolve(originalInstantiate.apply(this, args)).then(wrapResult);
    };
  }
}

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
    await page.addInitScript(installPageCapture, { seed });
    await page.goto('http://127.0.0.1:' + server.address().port + '/typora/' + game + '/index.html', { waitUntil: 'load' });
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
    try {
      await page.waitForFunction(() => {
        const doc = globalThis.__typora?.dom?.window?.document;
        if (!doc || doc.querySelector('#screen-battle')?.hidden) return false;
        const count = String(doc.querySelector('#elixir-count')?.textContent || '').trim();
        if (!count || count === '5') return false;
        const captured = globalThis.__typoraReplayFrames || [];
        return captured.some((frame) => frame.kind === 'full' && frame.treeKey && !frame.treeKey.startsWith('warm:') && Array.isArray(frame.texts) && frame.texts.includes(count));
      }, null, { timeout: 30000 });
    } catch (error) {
      const diagnostics = await page.evaluate(() => {
        const doc = globalThis.__typora?.dom?.window?.document;
        const frames = globalThis.__typoraReplayFrames || [];
        return {
          battleHidden: doc ? doc.querySelector('#screen-battle')?.hidden : null,
          elixir: doc ? String(doc.querySelector('#elixir-count')?.textContent || '') : null,
          frames: frames.slice(-40).map((frame) => ({
            kind: frame.kind, treeKey: frame.treeKey, nodeCount: frame.nodeCount, opsCount: frame.opsCount,
            texts: Array.isArray(frame.texts) ? frame.texts.slice(0, 12) : [],
          })),
        };
      });
      console.error('[layout-replay] capture wait diagnostics: ' + JSON.stringify(diagnostics));
      throw error;
    }
    const frames = await page.evaluate(() => globalThis.__typoraReplayFrames.map(({ treeKey, kind, input, output }) => ({ treeKey, kind, input, output })));
    const wasmFile = path.join(site, 'typora', 'layout_kernel.wasm');
    const captureWasmSha256 = existsSync(wasmFile) ? sha256(readFileSync(wasmFile)) : null;
    return { frames, captureWasmSha256 };
  } finally {
    await browser?.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

let frames;
let captureWasmSha256 = null;
if (inputPath) {
  let loaded;
  try {
    loaded = JSON.parse(readFileSync(path.resolve(inputPath), 'utf8'));
  } catch (error) {
    rejectInput('cannot read capture file ' + inputPath + ': ' + (error && error.message || error));
  }
  const object = loaded && typeof loaded === 'object' && !Array.isArray(loaded);
  if (!object || loaded.version !== 2 || !Array.isArray(loaded.frames) || !loaded.frames.length) {
    if (Array.isArray(loaded) || (object && Object.prototype.hasOwnProperty.call(loaded, 'payloads'))) {
      rejectInput('legacy JSON payload format is no longer supported' + (inputPath ? ' (' + inputPath + ')' : '') + '; old payloads.json files cannot be replayed.');
    }
    rejectInput('input must be a schema v2 capture { version: 2, frames: [{ treeKey, kind, input, output }] }' + (inputPath ? ' (' + inputPath + ')' : ''));
  }
  captureWasmSha256 = typeof loaded.captureWasmSha256 === 'string' ? loaded.captureWasmSha256 : null;
  frames = normalizeFrames(loaded.frames, inputPath);
} else {
  const captured = await capture();
  capturePath = /\.json$/i.test(outputPath) ? outputPath.replace(/\.json$/i, '.frames.json') : outputPath + '.frames.json';
  mkdirSync(path.dirname(capturePath), { recursive: true });
  const record = {
    version: 2,
    game,
    seed,
    capturedAt: new Date().toISOString(),
    ...(captured.captureWasmSha256 ? { captureWasmSha256: captured.captureWasmSha256 } : {}),
    frames: captured.frames,
  };
  writeFileSync(capturePath, JSON.stringify(record, null, 2) + '\n');
  captureWasmSha256 = captured.captureWasmSha256 || null;
  frames = normalizeFrames(captured.frames, capturePath);
  console.log('[layout-replay] captured frames=' + frames.length + ' game=' + game + ' seed=' + seed + ' -> ' + path.relative(root, capturePath));
}

for (const file of [wasmAfter, ...(wasmBefore ? [wasmBefore] : [])]) {
  if (!existsSync(file)) throw new Error('[layout-replay] missing wasm ' + file);
}

async function createRunner(file) {
  const bytes = readFileSync(file);
  const { module } = await WebAssembly.instantiate(bytes, {});
  const probeApi = new WebAssembly.Instance(module, {}).exports;
  if (!probeApi || !probeApi.memory || typeof probeApi.alloc !== 'function' || typeof probeApi.result_ptr !== 'function' || typeof probeApi.kernel_step !== 'function') {
    throw new Error('[layout-replay] wasm must expose the LK2 kernel_step/alloc/result_ptr ABI: ' + file);
  }
  return {
    hash: sha256(bytes),
    module,
    run(api, frame) {
      const input = frame.inputBuffer;
      const pointer = api.alloc(input.length);
      new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
      const started = process.hrtime.bigint();
      const length = api.kernel_step(pointer, input.length);
      const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
      const output = Buffer.from(new Uint8Array(api.memory.buffer, api.result_ptr(), length));
      return { elapsed, output };
    },
  };
}

const runners = { after: await createRunner(wasmAfter) };
if (wasmBefore) runners.before = await createRunner(wasmBefore);
const measurements = Object.fromEntries(Object.keys(runners).map((name) => [name, frames.map(() => [])]));
const runOrder = Object.keys(runners);
const expected = [];
const captureMatches = frames.map(() => null);
let compared = 0;
for (let round = 0; round < warmupRounds + rounds; round += 1) {
  const order = round % 2 === 0 ? runOrder : [...runOrder].reverse();
  const roundApis = Object.fromEntries(runOrder.map((name) => [name, new WebAssembly.Instance(runners[name].module, {}).exports]));
  for (const name of order) {
    const api = roundApis[name];
    for (let index = 0; index < frames.length; index += 1) {
      const result = runners[name].run(api, frames[index]);
      if (round >= warmupRounds) measurements[name][index].push(result.elapsed);
      if (!expected[index]) {
        const header = parseLko2Header(result.output);
        if (header.status !== 0) throw new Error('[layout-replay] non-ok output status ' + header.status + ' in ' + name + ', frame ' + index);
        if (header.frameId !== frames[index].meta.frameId) throw new Error('[layout-replay] output frameId mismatch in ' + name + ', frame ' + index);
        expected[index] = result.output;
      } else if (!expected[index].equals(result.output)) {
        throw new Error('[layout-replay] output mismatch in ' + name + ', round ' + (round + 1) + ', frame ' + index);
      }
      if (name === 'after' && captureMatches[index] === null) captureMatches[index] = result.output.equals(frames[index].outputBuffer);
      if (wasmBefore && name === order[1]) compared += 1;
    }
  }
}
const rows = frames.map((frame, index) => {
  const row = {
    index,
    tree: frame.treeKey,
    kind: frame.kind,
    flags: frame.meta.flags,
    frameId: frame.meta.frameId,
    inputBytes: frame.inputBytes,
    outputBytes: frame.outputBytes,
  };
  if (frame.meta.nodeCount != null) row.nodeCount = frame.meta.nodeCount;
  if (frame.meta.opsCount != null) row.opsCount = frame.meta.opsCount;
  for (const name of Object.keys(runners)) row[name] = stats(measurements[name][index]);
  return row;
});
const fullRows = rows.filter((row) => row.kind === 'full');
const deltaRows = rows.filter((row) => row.kind === 'delta');
const steadyRows = deltaRows;
const steadyPooled = Object.fromEntries(Object.keys(runners).map((name) => [name, steadyRows.length ? stats(steadyRows.flatMap((row) => measurements[name][row.index])) : null]));
const captureEquivalent = captureMatches.every((value) => value === true);
const report = {
  version: 2,
  game,
  seed,
  rounds,
  warmupRounds,
  frames: frames.length,
  fullFrames: fullRows.length,
  deltaFrames: deltaRows.length,
  capture: capturePath ? path.relative(root, capturePath) : path.relative(root, path.resolve(inputPath)),
  captureWasmSha256,
  captureEquivalent,
  wasm: Object.fromEntries(Object.entries(runners).map(([name, runner]) => [name, runner.hash])),
  outputEquivalent: wasmBefore ? compared === frames.length * (rounds + warmupRounds) : null,
  compared,
  rawMs: measurements,
  pooled: Object.fromEntries(Object.keys(runners).map((name) => [name, stats(measurements[name].flat())])),
  target60Reset: rows.filter((row) => row.kind === 'full' && row.nodeCount === 60),
  steadyRows,
  steadyPooled,
  rows,
};
mkdirSync(path.dirname(outputPath), { recursive: true });
writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n');
console.log('[layout-replay] frames=' + frames.length + ' full=' + fullRows.length + ' delta=' + deltaRows.length + ' rounds=' + rounds + ' outputEquivalent=' + report.outputEquivalent + ' captureEquivalent=' + report.captureEquivalent);
console.log('[layout-replay] pooled ' + Object.entries(report.pooled).map(([name, value]) => name + ' p50/p90/p99=' + value.p50 + '/' + value.p90 + '/' + value.p99 + 'ms').join(' · '));
if (report.target60Reset.length) console.log('[layout-replay] reset 60-node ' + report.target60Reset.map((row) => Object.keys(runners).map((name) => name + '=' + row[name].p50 + '/' + row[name].p90 + '/' + row[name].p99).join(',')).join(' · '));
if (report.steadyRows.length) console.log('[layout-replay] steady pooled ' + Object.entries(report.steadyPooled).map(([name, value]) => name + '=' + (value ? value.p50 + '/' + value.p90 + '/' + value.p99 : '-')).join(' · '));
console.log('[layout-replay] rows steady=' + report.steadyRows.length + ' full=' + fullRows.length);
console.log('[layout-replay] report=' + path.relative(root, outputPath));
const captureHashMismatch = !!(captureWasmSha256 && runners.after.hash === captureWasmSha256 && !report.captureEquivalent);
if (captureHashMismatch) console.error('[layout-replay] replaying captured frames on the capture wasm must reproduce output bytes exactly');
process.exitCode = (report.outputEquivalent === false || captureHashMismatch) ? 1 : 0;
