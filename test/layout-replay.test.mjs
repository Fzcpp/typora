import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { buildRequest } from '../src/layout/rust-backend.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toolPath = path.join(rootDir, 'tools', 'layout-replay.mjs');
const wasmPath = path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm');

function measure(style, text) {
  const value = text == null ? '' : String(text);
  const width = Array.from(value).length * 10;
  return {
    width, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7,
    trimWidth: value.trim() === value ? width : Array.from(value.trim()).length * 10,
    spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
  };
}
function advances(style, text) {
  return Array.from(String(text || '')).map(() => 10);
}
const textOf = (text) => ({ tagName: '#text', tag: '#text', nodeType: 3, text, textContent: text, children: [], childNodes: [], style: {} });
const el = (tag, style, children = [], textNode = null) => ({
  tagName: tag, tag, style, _children: children, children,
  childNodes: textNode ? [textNode, ...children] : children, text: '',
});
function buildTree() {
  const numText = textOf('0');
  const num = el('div', { fontSize: '14px', lineHeight: '20px' }, [], numText);
  const label = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('SCORE'));
  const hud = el('div', { display: 'block', padding: '8px' }, [label, num]);
  const body = el('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [hud]);
  return { body, hud, label, num, numText };
}

async function makeCaptureFrames() {
  const bytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const api = instance.exports;
  const frames = [];
  const kernel = createWasmKernel({
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
    kernel_step: (pointer, length) => {
      const input = Buffer.from(new Uint8Array(api.memory.buffer, pointer, length));
      const out = api.kernel_step(pointer, length);
      const output = Buffer.from(new Uint8Array(api.memory.buffer, api.result_ptr(), out));
      frames.push({
        treeKey: 'test_tree',
        kind: input[6] === 0 ? 'full' : 'delta',
        input: input.toString('base64'),
        output: output.toString('base64'),
      });
      return out;
    },
  });
  const tree = buildTree();
  const viewport = { width: 800, height: 600 };
  const options = { measure, advances };
  const request = buildRequest(tree.body, viewport, options);
  kernel.layout({ ...request, tree: 'test_tree' });
  tree.numText.text = 'HELLO';
  tree.numText.textContent = 'HELLO';
  const next = buildRequest(tree.body, viewport, options);
  kernel.layoutDelta({ tree: 'test_tree', viewport, reset: false, remove: [], upsert: next.nodes });
  assert.equal(frames.length, 2, 'fixture should emit Full + Delta frame');
  assert.deepEqual(frames.map((frame) => frame.kind), ['full', 'delta']);
  return frames;
}

function runCli(args) {
  return spawnSync(process.execPath, [toolPath, ...args], { cwd: rootDir, encoding: 'utf8', timeout: 30000 });
}

test('layout-replay --help 说明 LK2 schema v2 与旧格式拒绝', () => {
  const result = runCli(['--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /capture schema v2/);
  assert.match(result.stdout, /LK2\/LKO2 base64/);
  assert.match(result.stdout, /legacy JSON payload files are rejected/);
});

test('layout-replay 拒绝旧 JSON payload（exit 2 + 重采提示，不静默消费）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'typora-layout-replay-legacy-'));
  try {
    const legacy = path.join(dir, 'layout-replay-old.payloads.json');
    writeFileSync(legacy, JSON.stringify({ game: 'clash-royale', seed: 1592594996, payloads: ['{}'] }) + '\n');
    const result = runCli(['--input', legacy, '--rounds', '1']);
    assert.equal(result.status, 2, 'legacy JSON payload must exit 2');
    assert.match(result.stderr, /legacy JSON payload format is no longer supported/);
    assert.match(result.stderr, /re-capture binary LK2 frames/);
    const legacyArray = path.join(dir, 'layout-replay-old-array.json');
    writeFileSync(legacyArray, JSON.stringify([{ tree: 't1', reset: true, upsert: [] }]) + '\n');
    const arrayResult = runCli(['--input', legacyArray, '--rounds', '1']);
    assert.equal(arrayResult.status, 2);
    assert.match(arrayResult.stderr, /legacy JSON payload format is no longer supported/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('layout-replay 校验 schema v2 帧头并拒绝不匹配/畸形输入', async () => {
  const frames = await makeCaptureFrames();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'typora-layout-replay-bad-'));
  try {
    const badKind = path.join(dir, 'bad-kind.frames.json');
    writeFileSync(badKind, JSON.stringify({ version: 2, frames: frames.map((frame, index) => (index === 0 ? { ...frame, kind: 'delta' } : frame)) }) + '\n');
    const kindResult = runCli(['--input', badKind, '--rounds', '1']);
    assert.equal(kindResult.status, 2);
    assert.match(kindResult.stderr, /kind does not match LK2 header/);

    const badBase64 = path.join(dir, 'bad-base64.frames.json');
    writeFileSync(badBase64, JSON.stringify({ version: 2, frames: [{ ...frames[0], input: 'not-base64!' }] }) + '\n');
    const baseResult = runCli(['--input', badBase64, '--rounds', '1']);
    assert.equal(baseResult.status, 2);
    assert.match(baseResult.stderr, /not valid base64/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('layout-replay 回放 LK2 帧序并支持 --compare 逐字节输出等价', async () => {
  const frames = await makeCaptureFrames();
  const wasmSha = createHash('sha256').update(readFileSync(wasmPath)).digest('hex');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'typora-layout-replay-replay-'));
  try {
    const captureFile = path.join(dir, 'capture.frames.json');
    writeFileSync(captureFile, JSON.stringify({
      version: 2, game: 'clash-royale', seed: 1592594996, capturedAt: '2026-12-19T00:00:00.000Z',
      captureWasmSha256: wasmSha, frames,
    }) + '\n');

    const reportPath = path.join(dir, 'report.json');
    const single = runCli(['--input', captureFile, '--wasm', wasmPath, '--rounds', '1', '--out', reportPath]);
    assert.equal(single.status, 0, single.stderr + single.stdout);
    assert.match(single.stdout, /outputEquivalent=null/);
    assert.match(single.stdout, /captureEquivalent=true/);
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.version, 2);
    assert.equal(report.frames, 2);
    assert.equal(report.fullFrames, 1);
    assert.equal(report.deltaFrames, 1);
    assert.equal(report.outputEquivalent, null);
    assert.equal(report.captureEquivalent, true);
    assert.equal(report.rows.length, 2);
    assert.equal(report.rows[0].kind, 'full');
    assert.equal(report.rows[1].kind, 'delta');

    const compareReportPath = path.join(dir, 'compare-report.json');
    const compared = runCli(['--input', captureFile, '--wasm', wasmPath, '--compare', wasmPath, '--rounds', '1', '--out', compareReportPath]);
    assert.equal(compared.status, 0, compared.stderr + compared.stdout);
    assert.match(compared.stdout, /outputEquivalent=true/);
    const compareReport = JSON.parse(readFileSync(compareReportPath, 'utf8'));
    assert.equal(compareReport.outputEquivalent, true);
    assert.equal(compareReport.compared, 2 * (1 + 2));
    assert.deepEqual(compareReport.wasm, { after: wasmSha, before: wasmSha });
    assert.equal(compareReport.captureEquivalent, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
