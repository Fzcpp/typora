import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRequest, applyBoxes } from '../src/layout/rust-backend.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(bytes, {});
const api = instance.exports;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
function call(fnName, payload) {
  const input = encoder.encode(JSON.stringify(payload));
  const pointer = api.alloc(input.length);
  new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
  const length = api[fnName](pointer, input.length);
  return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
}
const measure = () => ({
  width: 0, ascent: 0, descent: 0, strutAscent: 0, normalLineHeight: 0,
  xHeight: 0, trimWidth: 0, spaceWidth: 0
});
const advances = () => [];
const node = (tag, style, children = []) => ({
  tagName: tag, tag, style, _children: children, children, childNodes: children, text: ''
});

function buildFixture(cardBTransform = 'translate(60px, 40px)') {
  const pinA = node('div', {
    display: 'block', position: 'fixed', right: '20px', bottom: '20px', width: '120px', height: '64px'
  });
  const cardA = node('div', {
    display: 'block', position: 'relative',
    marginTop: '24px', marginRight: '24px', marginBottom: '24px', marginLeft: '24px',
    width: '300px', height: '160px'
  }, [pinA]);
  const pinB = node('div', {
    display: 'block', position: 'fixed', right: '24px', bottom: '24px', width: '120px', height: '64px'
  });
  const cardBStyle = {
    display: 'block', position: 'static',
    marginTop: '24px', marginRight: '24px', marginBottom: '24px', marginLeft: '24px',
    width: '360px', height: '200px'
  };
  if (cardBTransform) cardBStyle.transform = cardBTransform;
  const cardB = node('div', cardBStyle, [pinB]);
  const body = node('body', {
    display: 'block', marginTop: '0px', marginRight: '0px', marginBottom: '0px', marginLeft: '0px', width: '800px'
  }, [cardA, cardB]);
  return { body, cardA, cardB, pinA, pinB };
}

test('fixed：无 transform 祖先时相对视口（ICB）定位，与 positioned 祖先/body 边距穿透无关', () => {
  const t = buildFixture();
  const request = buildRequest(t.body, { width: 800, height: 600 }, { measure, advances });
  const entryOf = (pathName) => request.nodes.find((entry) => entry.path === pathName);
  assert.ok(!entryOf('body').transformContainingBlock);
  assert.ok(!entryOf('body/div[1]').transformContainingBlock);
  assert.equal(entryOf('body/div[2]').transformContainingBlock, true, 'card-b 带 transform 要传给内核');
  assert.ok(!entryOf('body/div[2]/div[1]').transformContainingBlock);
  const response = call('layout_len', request);
  assert.ok(!response.error, response.error);
  applyBoxes(t.body, response);
  assert.deepEqual([t.pinA.layout.x, t.pinA.layout.y, t.pinA.layout.w, t.pinA.layout.h], [660, 516, 120, 64]);
});

test('fixed：transform 祖先成为包含块，按祖先 padding box 定位（随变换绘制）', () => {
  const t = buildFixture();
  const response = call('layout_len', buildRequest(t.body, { width: 800, height: 600 }, { measure, advances }));
  assert.ok(!response.error, response.error);
  applyBoxes(t.body, response);
  // card-b padding box [24,208,360,200]，right:24 bottom:24 120x64 -> [240,320]（再叠 translate(60,40) 视觉为 [300,360]）
  assert.deepEqual([t.cardB.layout.x, t.cardB.layout.y, t.cardB.layout.w, t.cardB.layout.h], [24, 208, 360, 200]);
  assert.deepEqual([t.pinB.layout.x, t.pinB.layout.y, t.pinB.layout.w, t.pinB.layout.h], [240, 320, 120, 64]);
});

test('fixed：transform 取消后回到视口包含块（含 incremental request 的重发签名）', () => {
  const t = buildFixture('translate(60px, 40px)');
  const first = buildRequest(t.body, { width: 800, height: 600 }, { measure, advances });
  const firstEntry = first.nodes.find((entry) => entry.path === 'body/div[2]');
  assert.equal(firstEntry.transformContainingBlock, true);
  // 用同一棵树把 transform 改为 none 再建请求：transformKey 变化要进入签名并在请求里去掉标志。
  t.cardB.style = { ...t.cardB.style, transform: 'none' };
  const second = buildRequest(t.body, { width: 800, height: 600 }, { measure, advances });
  const secondEntry = second.nodes.find((entry) => entry.path === 'body/div[2]');
  assert.ok(!secondEntry.transformContainingBlock);
  const response = call('layout_len', second);
  applyBoxes(t.body, response);
  assert.deepEqual([t.pinB.layout.x, t.pinB.layout.y, t.pinB.layout.w, t.pinB.layout.h], [656, 512, 120, 64]);
});
