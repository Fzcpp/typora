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
const kernel = {
  layout(request) {
    const input = new TextEncoder().encode(JSON.stringify(request));
    const pointer = api.alloc(input.length);
    new Uint8Array(api.memory.buffer, pointer, input.length).set(input);
    const length = api.layout_len(pointer, input.length);
    return JSON.parse(new TextDecoder().decode(new Uint8Array(api.memory.buffer, api.result_ptr(), length)));
  }
};

const node = (tag, style, children = []) => ({
  tagName: tag,
  style,
  _children: children,
  children,
  text: '',
  tag
});

// bottom-only + 高度由内容决定：y 必须在算出内容高度之后才定。
// 羊了个羊左侧工具栏（bottom:136px）和底部卡槽（bottom:18px）都走这条路。
const tree = node('body', { width: '400px', height: '300px', margin: '0px' }, [
  node('div', { position: 'relative', width: '400px', height: '300px' }, [
    node('div', { position: 'absolute', bottom: '24px', left: '20px', display: 'grid', gap: '8px' }, [
      node('div', { width: '60px', height: '30px' }),
      node('div', { width: '60px', height: '30px' }),
      node('div', { width: '60px', height: '30px' })
    ]),
    node('div', { position: 'absolute', bottom: '24px', right: '20px', paddingTop: '10px', paddingBottom: '10px', paddingLeft: '14px', paddingRight: '14px' })
  ])
]);

test('bottom-only 绝对定位按内容高度对齐到底部', () => {
  const response = kernel.layout(buildRequest(tree, { width: 400, height: 300 }));
  applyBoxes(tree, response);
  const stack = tree.children[0].children[0].layout;
  const tray = tree.children[0].children[1].layout;
  assert.ok(stack && stack.h > 0, 'auto 高度的盒子必须有内容高度');
  assert.ok(Math.abs(stack.y + stack.h - 276) <= 0.5, `stack 下沿应在 276，实际 ${stack.y + stack.h}`);
  assert.ok(Math.abs(tray.y + tray.h - 276) <= 0.5, `tray 下沿应在 276，实际 ${tray.y + tray.h}`);
});
