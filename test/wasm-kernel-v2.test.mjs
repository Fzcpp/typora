import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createWasmKernel, styleSignature, extraKeyOf, extraKeyPartsOf, STYLE_SCHEMA_REV } from '../src/layout/wasm-kernel.js';
import { buildRequest, applyBoxes, createRustBackend } from '../src/layout/rust-backend.js';
import { createTextRegistry, viewportBitsOf } from '../src/layout/text-registry.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(bytes, {});
const api = instance.exports;
let oracleFullSeq = 0;
function oracleLayoutFull(request) {
  const kernel = createWasmKernel(api);
  return kernel.layout({ ...request, tree: 'oracle_full_' + (++oracleFullSeq) });
}

function trackedWasmApi(onStep = null) {
  const allowedExports = new Set(['memory', 'alloc', 'result_ptr', 'kernel_step']);
  const forbiddenExportsCalled = [];
  let stepCalls = 0;
  const target = {
    memory: api.memory,
    alloc: (...args) => api.alloc(...args),
    result_ptr: () => api.result_ptr(),
    kernel_step: (pointer, length) => {
      stepCalls += 1;
      const out = api.kernel_step(pointer, length);
      if (onStep) onStep(out, pointer, length);
      return out;
    },
  };
  const wrapped = new Proxy(target, {
    get(t, prop, receiver) {
      if (typeof prop === 'string' && !allowedExports.has(prop)) {
        return (...args) => {
          forbiddenExportsCalled.push(prop);
          return typeof api[prop] === 'function' ? api[prop](...args) : api[prop];
        };
      }
      return Reflect.get(t, prop, receiver);
    },
  });
  return { api: wrapped, forbiddenExportsCalled, getStepCalls: () => stepCalls };
}

function createFullOnlyOracleKernel(options = {}) {
  const kernel = createWasmKernel(api, { ...options });
  return {
    layout: (request, detail) => kernel.layout(request, detail),
    layoutDelta: (delta, detail) => kernel.layoutDelta(delta, detail),
    kernelV2Available: false,
  };
}

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function bitsOf(value) {
  f32Scratch[0] = Number(value);
  return u32Scratch[0];
}

function assertResponsesEqual(actual, expected, label = '') {
  const a = new Map((actual.nodes || []).map((node) => [node.path, node]));
  const b = new Map((expected.nodes || []).map((node) => [node.path, node]));
  assert.equal(a.size, b.size, label + ' node count');
  for (const [nodePath, left] of a) {
    const right = b.get(nodePath);
    assert.ok(right, label + ' missing ' + nodePath);
    for (let index = 0; index < 4; index += 1) {
      assert.equal(bitsOf(left.rect[index]), bitsOf(right.rect[index]), label + ' rect[' + index + '] ' + nodePath);
      assert.equal(bitsOf(left.content[index]), bitsOf(right.content[index]), label + ' content[' + index + '] ' + nodePath);
    }
    const la = left.lines || [];
    const lb = right.lines || [];
    assert.equal(la.length, lb.length, label + ' lines length ' + nodePath);
    for (let index = 0; index < la.length; index += 1) {
      assert.equal(la[index].start, lb[index].start, label + ' line start ' + nodePath);
      assert.equal(la[index].end, lb[index].end, label + ' line end ' + nodePath);
      assert.equal(bitsOf(la[index].x), bitsOf(lb[index].x), label + ' line x ' + nodePath);
      assert.equal(bitsOf(la[index].width), bitsOf(lb[index].width), label + ' line width ' + nodePath);
      assert.equal(bitsOf(la[index].baseline), bitsOf(lb[index].baseline), label + ' line baseline ' + nodePath);
    }
  }
}

function assertBoxesEqual(actual, expected, label = '') {
  assert.equal(actual.length, expected.length, label + ' box count');
  for (let index = 0; index < actual.length; index += 1) {
    const left = actual[index];
    const right = expected[index];
    assert.equal(left[0], right[0], label + ' path');
    for (let k = 1; k < left.length; k += 1) {
      assert.equal(bitsOf(left[k]), bitsOf(right[k]), label + ' ' + left[0] + ' dim ' + k + ': ' + left[k] + ' vs ' + right[k]);
    }
  }
}

const DECK6_DETERMINISTIC_FIELDS = [
  'upserts', 'newNodesCount', 'oldEntriesCount', 'removeCount', 'topRemovalsCount',
  'prepareNodePayloadCalls', 'newTextBuildCalls', 'existingTextBuildCalls', 'textInlineEntriesBuilt', 'newTextBuildCacheHits',
  'styleSigPairsTotal', 'styleSigNewCalls', 'styleSigNewBuilds',
  'extraKeyNewBuilds', 'extraKeyChecks', 'extraKeyReuseHits',
  'textChanged', 'textBuilds', 'textReuseHits', 'textRefHits', 'textCompareHits', 'textCompareSkipped',
  'styleSigCalls', 'styleSigBuilds', 'styleSigCacheHits', 'styleSigReuseHits',
  'textRefChecks', 'textDeepChecks', 'textInlineEntriesCompared', 'textMetricFieldsCompared',
  'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars',
  'styleIdLookups', 'styleIdMisses', 'styleOpChecks', 'styleOpAdded', 'textOpChecks', 'textOpAdded',
  'prepCommitCalls', 'prepCommitMetaEntries', 'prepCommitStyleEntries', 'prepCommitTextEntries',
  'cloneEntries', 'cloneEntriesBaseline', 'metaOverlayWrites', 'sentStylesAdded', 'sentTextsAdded',
  'removeSetAllocations', 'removedMapAllocations', 'removalSorts', 'removalSortsBaseline',
  'newNodeSorts', 'newNodeSortsBaseline',
  'materializeLinesCopyCalls', 'materializeLineCopies', 'materializeLineArrays', 'materializeBoxCopies',
  'materializeAllocations', 'materializeNodes',
  'opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText',
  'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset', 'opsTotal', 'opsPushCalls',
];
function assertDeck6DeterministicCounters(actual, expected, label) {
  for (const key of DECK6_DETERMINISTIC_FIELDS) {
    assert.equal(Number(actual[key]) || 0, Number(expected[key]) || 0, label + '.' + key + ' 开/关计数对账');
  }
}

function resetGlobals() {
}

function measure(style, text) {
  const value = text == null ? '' : String(text);
  const width = Array.from(value).length * 10;
  return {
    width,
    ascent: 14,
    descent: 4,
    strutAscent: 14,
    normalLineHeight: 20,
    xHeight: 7,
    trimWidth: value.trim() === value ? width : Array.from(value.trim()).length * 10,
    spaceWidth: 5,
    lineAscent: 14,
    lineBoxHeight: 20,
  };
}
function advances(style, text) {
  return Array.from(String(text || '')).map(() => 10);
}
const textOf = (text) => ({ tagName: '#text', tag: '#text', nodeType: 3, text, textContent: text, children: [], childNodes: [], style: {} });
const el = (tag, style, children = [], textNode = null) => ({
  tagName: tag,
  tag,
  style,
  _children: children,
  children,
  childNodes: textNode ? [textNode, ...children] : children,
  text: '',
});

function buildHudTree() {
  const numText = textOf('0');
  const num = el('div', { fontSize: '14px', lineHeight: '20px' }, [], numText);
  const labelText = textOf('SCORE');
  const label = el('div', { fontSize: '14px', lineHeight: '20px' }, [], labelText);
  const hud = el('div', { display: 'block', padding: '8px' }, [label, num]);
  const body = el('body', { width: '800px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [hud]);
  return { body, hud, label, num, numText, labelText };
}

function buildStructTree() {
  const aText = textOf('AA');
  const a = el('div', { width: '80px', height: '20px' }, [], aText);
  const bText = textOf('BB');
  const b = el('div', { width: '70px', height: '20px' }, [], bText);
  const cText = textOf('CC');
  const c = el('div', { width: '60px', height: '20px' }, [], cText);
  const box = el('div', { display: 'block', padding: '4px' }, [a, b]);
  const body = el('body', { width: '500px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [box]);
  return { body, box, a, b, c, aText, bText, cText };
}

function collectBoxes(root) {
  const out = [];
  const walk = (node, nodePath) => {
    const box = node.layout || { x: 0, y: 0, w: 0, h: 0 };
    out.push([nodePath, box.x, box.y, box.w, box.h]);
    const counters = new Map();
    for (const child of node.children || []) {
      const tag = String(child.tagName || child.tag || '').toLowerCase();
      if (tag === '#text') continue;
      const index = (counters.get(tag) || 0) + 1;
      counters.set(tag, index);
      walk(child, nodePath + '/' + tag + '[' + index + ']');
    }
  };
  walk(root, 'body');
  return out;
}

const measureOptions = { measure, advances };

test('Stage J：无门控恒 v2，默认与重复调用均经 kernel_step 传输', () => {
  resetGlobals();
  const tracked = trackedWasmApi();
  const tree = buildHudTree();
  const request = buildRequest(tree.body, { width: 800, height: 600 }, measureOptions);
  const expected = oracleLayoutFull(request);
  const kernel = createWasmKernel(tracked.api);
  assert.equal(kernel.kernelV2Available, true);
  assert.equal(typeof kernel.layoutDelta, 'function');
  const actual = kernel.layout({ ...request, tree: 'js_flag_default' });
  assert.equal(tracked.getStepCalls(), 1, '默认应经 kernel_step Full');
  assert.deepEqual(tracked.forbiddenExportsCalled, [], '默认路径对旧 ABI 导出调用计数 0');
  assertResponsesEqual(actual, expected, 'default v2 transport');

  const second = kernel.layout({ ...request, tree: 'js_repeat' });
  assert.equal(tracked.getStepCalls(), 2, '重复调用仍经 kernel_step');
  assert.deepEqual(tracked.forbiddenExportsCalled, [], 'v2 路径对旧 ABI 导出调用计数 0');
  assertResponsesEqual(second, expected, 'repeat v2 transport');
  resetGlobals();
});

test('默认实例：经 kernel_step 且不依赖全局状态；无门控恒 v2', () => {
  resetGlobals();
  const tree = buildHudTree();
  const request = buildRequest(tree.body, { width: 800, height: 600 }, measureOptions);
  const expected = oracleLayoutFull(request);

  // 默认实例（无选项、无全局开关）经 kernel_step Full，不触碰旧 ABI 导出。
  const tracked = trackedWasmApi();
  const kernel = createWasmKernel(tracked.api);
  const response = kernel.layout({ ...request, tree: 'm1_default_v2' });
  assertResponsesEqual(response, expected, 'default full');
  assert.equal(tracked.getStepCalls(), 1, '默认实例必须经 kernel_step');
  assert.deepEqual(tracked.forbiddenExportsCalled, [], '默认实例对旧 ABI 导出调用计数 0');
  resetGlobals();
});

test('无门控恒 v2：默认实例重复调用走 v2 Full 与 oracle 逐盒一致', () => {
  resetGlobals();
  const tree = buildHudTree();
  const request = buildRequest(tree.body, { width: 800, height: 600 }, measureOptions);
  const reference = oracleLayoutFull(request);
  const kernel = createWasmKernel(api);
  const first = kernel.layout({ ...request, tree: 'js_full_match' });
  assertResponsesEqual(first, reference, 'v2 full');
  const second = kernel.layout({ ...request, tree: 'js_full_match' });
  assertResponsesEqual(second, reference, 'v2 full repeat');
  resetGlobals();
});

test('v2 Full 路径（无 observer）：文本/样式/隐藏显示/结构增删改序/视口变化与 Full oracle 一致', () => {
  resetGlobals();
  const tracked = trackedWasmApi();
  const v2Kernel = createWasmKernel(tracked.api);
  const oracleBackend = createRustBackend({ kernel: createFullOnlyOracleKernel(), ...measureOptions });
  const v2Backend = createRustBackend({ kernel: v2Kernel, ...measureOptions });
  const oracleTree = buildHudTree();
  const v2Tree = buildHudTree();
  oracleBackend.mount(oracleTree.body);
  v2Backend.mount(v2Tree.body);
  const step = (label, viewport, mutate) => {
    if (mutate) mutate(oracleTree, v2Tree);
    oracleBackend.compute(viewport);
    v2Backend.compute(viewport);
    assertBoxesEqual(collectBoxes(v2Tree.body), collectBoxes(oracleTree.body), label);
  };
  step('initial', { width: 800, height: 600 });
  step('text+style', { width: 800, height: 600 }, (a, b) => {
    for (const tree of [a, b]) {
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
    }
  });
  step('label font', { width: 800, height: 600 }, (a, b) => {
    for (const tree of [a, b]) tree.label.style = { ...tree.label.style, fontSize: '18px', lineHeight: '24px' };
  });
  step('hide', { width: 800, height: 600 }, (a, b) => {
    for (const tree of [a, b]) tree.hud.style = { ...tree.hud.style, display: 'none' };
  });
  step('show', { width: 800, height: 600 }, (a, b) => {
    for (const tree of [a, b]) tree.hud.style = { ...tree.hud.style, display: 'block' };
  });
  step('viewport resize', { width: 640, height: 480 });

  const oracleStruct = buildStructTree();
  const v2Struct = buildStructTree();
  const oracleStructBackend = createRustBackend({ kernel: createFullOnlyOracleKernel(), ...measureOptions });
  const v2StructBackend = createRustBackend({ kernel: v2Kernel, ...measureOptions });
  oracleStructBackend.mount(oracleStruct.body);
  v2StructBackend.mount(v2Struct.body);
  const structStep = (label, viewport, mutate) => {
    if (mutate) mutate(oracleStruct, v2Struct);
    oracleStructBackend.compute(viewport);
    v2StructBackend.compute(viewport);
    assertBoxesEqual(collectBoxes(v2Struct.body), collectBoxes(oracleStruct.body), label);
  };
  structStep('struct initial', { width: 500, height: 400 });
  structStep('struct remove', { width: 500, height: 400 }, (a, b) => {
    for (const tree of [a, b]) tree.box.children.splice(tree.box.children.indexOf(tree.b), 1);
  });
  structStep('struct add', { width: 500, height: 400 }, (a, b) => {
    for (const tree of [a, b]) tree.box.children.push(tree.c);
  });
  structStep('struct reorder', { width: 500, height: 400 }, (a, b) => {
    for (const tree of [a, b]) tree.box.children.reverse();
  });
  structStep('struct flex style', { width: 500, height: 400 }, (a, b) => {
    for (const tree of [a, b]) tree.box.style = { ...tree.box.style, display: 'flex', flexDirection: 'row', columnGap: '6px' };
  });
  assert.equal(tracked.getStepCalls(), 11, '每次 compute 发一帧 v2 Full');
  assert.deepEqual(tracked.forbiddenExportsCalled, [], '不得调用旧 ABI 导出');
  resetGlobals();
});

test('无 observer 附加字段变化走 v2 Full 重建并保持逐盒一致', () => {
  resetGlobals();
  const v2Kernel = createWasmKernel(api);
  const oracleBackend = createRustBackend({ kernel: createFullOnlyOracleKernel(), ...measureOptions });
  const v2Backend = createRustBackend({ kernel: v2Kernel, ...measureOptions });
  const oracleTree = buildStructTree();
  const v2Tree = buildStructTree();
  oracleBackend.mount(oracleTree.body);
  v2Backend.mount(v2Tree.body);
  oracleBackend.compute({ width: 500, height: 400 });
  v2Backend.compute({ width: 500, height: 400 });
  // 非样式字段变化（colSpan）在无 observer 时由 v2 Full 重建直接吸收。
  oracleTree.box.colSpan = 2;
  v2Tree.box.colSpan = 2;
  oracleBackend.compute({ width: 500, height: 400 });
  v2Backend.compute({ width: 500, height: 400 });
  assertBoxesEqual(collectBoxes(v2Tree.body), collectBoxes(oracleTree.body), 'colSpan full');
  resetGlobals();
});

test('状态 2 单帧自动 Full 重试一次并成功恢复', () => {
  resetGlobals();
  let corruptNextFrame = false;
  const tracked = trackedWasmApi((out) => {
    if (corruptNextFrame) {
      corruptNextFrame = false;
      const view = new Uint8Array(api.memory.buffer, api.result_ptr(), out);
      view[6] = 2; // LKO2 header: magic(4)+version(2)+status(1)
    }
  });
  const v2Kernel = createWasmKernel(tracked.api);
  const oracleBackend = createRustBackend({ kernel: createFullOnlyOracleKernel(), ...measureOptions });
  const v2Backend = createRustBackend({ kernel: v2Kernel, ...measureOptions });
  const oracleTree = buildHudTree();
  const v2Tree = buildHudTree();
  oracleBackend.mount(oracleTree.body);
  v2Backend.mount(v2Tree.body);
  const viewport = { width: 800, height: 600 };
  const step = (label, mutate) => {
    if (mutate) mutate(oracleTree, v2Tree);
    oracleBackend.compute(viewport);
    v2Backend.compute(viewport);
    assertBoxesEqual(collectBoxes(v2Tree.body), collectBoxes(oracleTree.body), label);
  };
  step('init', null);
  assert.equal(tracked.getStepCalls(), 1, '初始 Full 发一帧');

  corruptNextFrame = true;
  step('retry once', (a, b) => {
    for (const tree of [a, b]) {
      tree.labelText.text = 'HELLO';
      tree.labelText.textContent = 'HELLO';
    }
  });
  assert.equal(tracked.getStepCalls(), 3, 'Full 初始帧 + 同帧 Full 重试');
  assert.deepEqual(tracked.forbiddenExportsCalled, [], '不得调用旧 ABI 导出');
  resetGlobals();
});

test('状态 2 连续失败抛结构化 V2_STATE_INVARIANT，不回退旧响应且恢复后可重建', () => {
  resetGlobals();
  let corrupt = true;
  const tracked = trackedWasmApi((out) => {
    if (corrupt) {
      const view = new Uint8Array(api.memory.buffer, api.result_ptr(), out);
      view[6] = 2; // LKO2 header: magic(4)+version(2)+status(1)
    }
  });
  const kernel = createWasmKernel(tracked.api);
  const tree = buildHudTree();
  const viewport = { width: 800, height: 600 };
  const request = buildRequest(tree.body, viewport, measureOptions);
  let returned = false;
  let caught = null;
  try {
    kernel.layout({ ...request, tree: 'state2_persistent' });
    returned = true;
  } catch (error) { caught = error; }
  assert.equal(returned, false, '连续失败不得返回旧响应');
  assert.ok(caught, '连续失败必须抛结构化错误');
  assert.equal(caught.kind, 'state_invariant');
  assert.equal(caught.code, 'V2_STATE_INVARIANT');
  assert.equal(caught.needsFullRebuild, true);
  assert.equal(tracked.getStepCalls(), 2, '仅初始 Full + 同帧 Full 重试');
  assert.deepEqual(tracked.forbiddenExportsCalled, [], '不得调用旧 ABI 导出');

  corrupt = false;
  const recovered = kernel.layout({ ...request, tree: 'state2_persistent' });
  assertResponsesEqual(recovered, oracleLayoutFull(request), 'recovered after persistent status2');
  assert.equal(tracked.getStepCalls(), 3);
  resetGlobals();
});

test('v2 重复 Full 与删除后再加节点不复用墓碑 NodeId', () => {
  resetGlobals();
  const kernel = createWasmKernel(api);
  const tree = buildHudTree();
  const viewport = { width: 800, height: 600 };
  const requestA = buildRequest(tree.body, viewport, measureOptions);
  const first = kernel.layout({ ...requestA, tree: 'js_lifecycle' });
  const second = kernel.layout({ ...requestA, tree: 'js_lifecycle' });
  assertResponsesEqual(second, first, 'repeat full');

  // 删除 label 节点，再以同 path 重新出现：JS 侧必须分配新 NodeId（> high_water）。
  const requestRemoved = { ...requestA, nodes: requestA.nodes.filter((node) => node.path !== 'body/div[1]/div[1]').map((node) => (
    node.path === 'body/div[1]'
      ? { ...node, inline: (node.inline || []).filter((entry) => !(entry.type === 'element' && entry.path === 'body/div[1]/div[1]')) }
      : node
  )) };
  const removed = kernel.layout({ ...requestRemoved, tree: 'js_lifecycle' });
  assert.equal(new Map(removed.nodes.map((node) => [node.path, node])).has('body/div[1]/div[1]'), false);
  const oracleRemoved = oracleLayoutFull(requestRemoved);
  assertResponsesEqual(removed, oracleRemoved, 'removed full');

  const readdedRequest = { ...requestA, tree: 'js_lifecycle' };
  const readded = kernel.layout(readdedRequest);
  const oracleReadded = oracleLayoutFull(requestA);
  assertResponsesEqual(readded, oracleReadded, 'readded full');
  resetGlobals();
});
test('v2 Delta 稀疏响应：只物化 changed/removed，不再回传整棵 nodes', () => {
  resetGlobals();
  const kernel = createWasmKernel(api);
  const viewport = { width: 800, height: 600 };
  const hud = buildHudTree();
  const request = buildRequest(hud.body, viewport, measureOptions);
  const full = kernel.layout({ ...request, tree: 'sparse_hud' });
  assert.equal(full.nodes.length, request.nodes.length, 'Full 仍是完整 nodes 快照');
  hud.numText.text = '100';
  hud.numText.textContent = '100';
  const nextRequest = buildRequest(hud.body, viewport, measureOptions);
  const delta = kernel.layoutDelta({ tree: 'sparse_hud', viewport, reset: false, remove: [], upsert: nextRequest.nodes });
  assert.equal(delta.delta, true, 'Delta 响应须标记为稀疏');
  assert.ok(delta.nodes.length >= 1 && delta.nodes.length < full.nodes.length, `Delta 只应物化 changed 节点（${delta.nodes.length}/${full.nodes.length}）`);
  const changedPaths = delta.nodes.map((node) => node.path);
  assert.ok(changedPaths.includes('body/div[1]/div[2]'), '变化 num 节点须在响应内');
  assert.ok(!changedPaths.includes('body/div[1]/div[1]'), '未变 label 不得出现在稀疏响应');
  assert.ok(!changedPaths.includes('body'), '未变 body 不得回传');
  const changed = delta.nodes.find((node) => node.path === 'body/div[1]/div[2]');
  assert.equal(changed.key, 'body/div[1]/div[2]');
  assert.deepEqual(delta.removed, []);
  const empty = kernel.layoutDelta({ tree: 'sparse_hud', viewport, reset: false, remove: [], upsert: [] });
  assert.deepEqual({ delta: empty.delta, nodes: empty.nodes.length, removed: empty.removed }, { delta: true, nodes: 0, removed: [] });

  const struct = buildStructTree();
  const structRequest = buildRequest(struct.body, viewport, measureOptions);
  const structFull = kernel.layout({ ...structRequest, tree: 'sparse_struct' });
  assert.equal(structFull.nodes.length, structRequest.nodes.length);
  const removedPath = 'body/div[1]/div[2]';
  struct.box.children.splice(struct.box.children.indexOf(struct.b), 1);
  const afterRemove = buildRequest(struct.body, viewport, measureOptions);
  const removed = kernel.layoutDelta({ tree: 'sparse_struct', viewport, reset: false, remove: [removedPath], upsert: afterRemove.nodes });
  assert.equal(removed.delta, true);
  assert.ok(removed.removed.includes(removedPath), 'removed 须返回被删节点键');
  assert.ok(removed.nodes.length < structFull.nodes.length, '删除帧不得回传全量 nodes');
  assert.ok(!removed.nodes.some((node) => node.path === removedPath), '被删节点不得出现在 changed nodes');
  resetGlobals();
});

test('decodedToResponse 不变量错误走 R5 结构化通道，不回退旧响应', () => {
  resetGlobals();
  let corruptOnce = true;
  const wrapped = {
    memory: api.memory,
    alloc: (...args) => api.alloc(...args),
    result_ptr: () => api.result_ptr(),
    kernel_step: (pointer, length) => {
      const out = api.kernel_step(pointer, length);
      if (corruptOnce) {
        corruptOnce = false;
        const view = new Uint8Array(api.memory.buffer, api.result_ptr(), out);
        let pos = 12; // magic4 + version2 + status1 + frameId4 + flags1
        for (let index = 0; index < 8; index += 1) { while (view[pos++] & 0x80) { /* skip varint */ } }
        while (view[pos] & 0x80) pos += 1; // box_count varint
        pos += 1;
        view[pos] = 0; // 首个 box id（原为 1）改为未知 id 0
      }
      return out;
    },
  };
  const kernel = createWasmKernel(wrapped);
  const tree = buildHudTree();
  const request = buildRequest(tree.body, { width: 800, height: 600 }, measureOptions);
  let error = null;
  try { kernel.layout({ ...request, tree: 'sparse_bad_full' }); } catch (caught) { error = caught; }
  assert.ok(error, '非法 box id 应抛结构化错误');
  assert.equal(error.kind, 'decode_invariant');
  assert.equal(error.code, 'V2_DECODE_INVARIANT');
  assert.equal(error.needsFullRebuild, true);
  assert.deepEqual(Object.keys(wrapped).sort(), ['alloc', 'kernel_step', 'memory', 'result_ptr'], '仅暴露 kernel_step ABI，无旧导出');
  resetGlobals();
});

test('R5 计时包装适配 canonical R3 两参 decodedToResponse：稀疏 Delta 计 materializeMs，decode 错误计 decodeErrors', () => {
  resetGlobals();
  const viewport = { width: 800, height: 600 };
  const kernel = createWasmKernel(api);
  const tree = buildHudTree();
  const request = buildRequest(tree.body, viewport, measureOptions);
  const full = kernel.layout({ ...request, tree: 'r5_timing_sparse' });
  assert.equal(full.nodes.length, request.nodes.length);
  tree.num.style = { ...tree.num.style, marginTop: '12px' };
  const nextRequest = buildRequest(tree.body, viewport, measureOptions);
  const okDetail = {};
  const delta = kernel.layoutDelta({
    tree: 'r5_timing_sparse', viewport, reset: false, remove: [], upsert: nextRequest.nodes,
  }, okDetail);
  assert.equal(delta.delta, true, '须拿到 canonical R3 稀疏 Delta 响应');
  assert.ok(Array.isArray(delta.removed) && Array.isArray(delta.nodes), '响应字段为 canonical delta/removed');
  assert.ok(delta.nodes.length >= 1 && delta.nodes.length < full.nodes.length, '稀疏响应只含 changed 节点');
  assert.equal(typeof okDetail.materializeMs, 'number', '成功稀疏帧必须经 decodedToResponseTimed 记录 materializeMs');
  assert.ok(okDetail.materializeMs >= 0);
  assert.equal(okDetail.decodeErrors, undefined, '成功帧不得增加 decodeErrors');

  let corruptNextDelta = true;
  const wrapped = {
    memory: api.memory,
    alloc: (...args) => api.alloc(...args),
    result_ptr: () => api.result_ptr(),
    kernel_step: (pointer, length) => {
      const out = api.kernel_step(pointer, length);
      if (corruptNextDelta) {
        const view = new Uint8Array(api.memory.buffer, api.result_ptr(), out);
        if ((view[11] & 1) === 0 && view[6] === 0) {
          corruptNextDelta = false;
          let pos = 12; // magic4 + version2 + status1 + frameId4 + flags1
          const readVarint = () => {
            let value = 0;
            let shift = 0;
            while (pos < view.length) {
              const byte = view[pos++];
              value |= (byte & 0x7F) << shift;
              if ((byte & 0x80) === 0) break;
              shift += 7;
            }
            return value >>> 0;
          };
          for (let index = 0; index < 8; index += 1) readVarint(); // stats
          const removedCount = readVarint();
          for (let index = 0; index < removedCount; index += 1) readVarint();
          const boxCount = readVarint();
          if (boxCount > 0) view[pos] = 0; // 首个 changed box id -> 未知 id 0
        }
      }
      return out;
    },
  };
  const errorTree = buildHudTree();
  const errorKernel = createWasmKernel(wrapped);
  const errorRequest = buildRequest(errorTree.body, viewport, measureOptions);
  errorKernel.layout({ ...errorRequest, tree: 'r5_timing_error' });
  errorTree.num.style = { ...errorTree.num.style, marginTop: '12px' };
  const errorNext = buildRequest(errorTree.body, viewport, measureOptions);
  const errorDetail = {};
  let caught = null;
  try {
    errorKernel.layoutDelta({
      tree: 'r5_timing_error', viewport, reset: false, remove: [], upsert: errorNext.nodes,
    }, errorDetail);
  } catch (error) { caught = error; }
  assert.ok(caught, '损坏的稀疏 Delta 必须抛结构化错误');
  assert.equal(caught.kind, 'decode_invariant');
  assert.equal(caught.code, 'V2_DECODE_INVARIANT');
  assert.equal(caught.needsFullRebuild, true);
  assert.equal(errorDetail.decodeErrors, 1, '计时包装须在 decode_invariant 时计 decodeErrors');
  assert.equal(typeof errorDetail.materializeMs, 'number', '错误帧 finally 也须记录 materializeMs');
  assert.deepEqual(Object.keys(wrapped).sort(), ['alloc', 'kernel_step', 'memory', 'result_ptr'], '仅暴露 kernel_step ABI，无旧导出');
  resetGlobals();
});

test('PR-A1：TextRegistry canonicalBytes 直写 wire 与 reference encodeTextBundle 路径 full/delta 逐字节一致', async () => {
  resetGlobals();

  const VP = { width: 500, height: 400 };
  const buildRichTree = (next = false) => {
    const label = el('div', { fontSize: '14px', lineHeight: '18px', display: 'inline-block' }, [], textOf(next ? 'SCORE2' : 'SCORE'));
    label.firstLineStyle = { fontSize: '16px', lineHeight: 'normal' };
    const num = el('div', { fontSize: '14px', lineHeight: '18px', display: 'inline-block' }, [], textOf(next ? '99' : '12'));
    const empty = el('div', { width: '20px', height: '10px' }, [], null);
    const children = next
      ? [label, num, empty, el('div', { width: '12px', height: '12px' }, [], textOf('X'))]
      : [label, num, empty];
    const hud = el('div', { display: 'block', padding: '8px', fontSize: '14px', lineHeight: '20px' }, children, textOf(next ? 'HUD2 ' : 'HUD '));
    const body = el('body', { width: '500px', height: '400px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [hud]);
    return { body, hud, label, num, empty };
  };
  const decorate = (request, phase) => {
    const byPath = new Map(request.nodes.map((node) => [node.path, node]));
    const hud = byPath.get('body/div[1]');
    const label = byPath.get('body/div[1]/div[1]');
    const num = byPath.get('body/div[1]/div[2]');
    const empty = byPath.get('body/div[1]/div[3]');
    const extra = byPath.get('body/div[1]/div[4]') || null;
    assert.ok(hud && label && num && empty, 'rich fixture nodes must exist');
    const full = phase === 'full';
    label.metricsRev = full ? 7 : 9;
    hud.metricsRev = full ? 13 : 17;
    num.metricsRev = full ? 5 : 11;
    empty.text = '';
    empty.inline = null;
    empty.textMetrics = null;
    empty.fontMetrics = null;
    empty.metricsRev = full ? 19 : 29;
    if (extra) extra.metricsRev = 23;
    return { hud, label, num, empty, extra };
  };
  const buildRequestForPhase = (next, phase) => {
    const tree = buildRichTree(next);
    const request = buildRequest(tree.body, VP, {
      ...measureOptions,
      firstLineStyleOf: (node) => (node && node.firstLineStyle) || null,
    });
    const entries = decorate(request, phase);
    return { request, entries };
  };
  const wrapCaptureApi = (instance, frames) => {
    const exp = instance.exports;
    return {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        frames.push(Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length)));
        return exp.kernel_step(pointer, length);
      },
    };
  };
  const newRegistry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
  const oldRegistry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
  let newBytesReturned = 0;
  const origNewIntern = newRegistry.internBundle.bind(newRegistry);
  newRegistry.internBundle = (bundle) => {
    const interned = origNewIntern(bundle);
    if (interned && interned.canonicalBytes instanceof Uint8Array) newBytesReturned += 1;
    return interned;
  };
  const origOldIntern = oldRegistry.internBundle.bind(oldRegistry);
  oldRegistry.internBundle = (bundle) => {
    const interned = origOldIntern(bundle);
    // 强制走 getOrCreateTextId 的 bytes=null 分支，即旧 encodeTextBundle 路径。
    return { textId: interned.textId, key: interned.key, created: interned.created };
  };
  const run = async (registry, frames) => {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const kernel = createWasmKernel(wrapCaptureApi(instance, frames), { textRegistry: registry });
    const first = buildRequestForPhase(false, 'full');
    const fullResponse = kernel.layout({ ...first.request, tree: 'a1_wire_byte_equal' });
    const second = buildRequestForPhase(true, 'delta');
    const deltaResponse = kernel.layoutDelta({
      tree: 'a1_wire_byte_equal', viewport: VP, reset: false, remove: [], upsert: second.request.nodes,
    });
    return { fullResponse, deltaResponse, first: first.entries, second: second.entries };
  };
  try {
    const framesNew = [];
    const framesOld = [];
    const newRun = await run(newRegistry, framesNew);
    const oldRun = await run(oldRegistry, framesOld);

    // 夹具覆盖：inline 同时含 element/text、firstLine、textMetrics/fontMetrics、空文本、非零 metricsRev。
    assert.ok(newRun.first.label.firstLine, 'firstLine 必须进入 request');
    assert.ok(newRun.first.label.inline.some((entry) => entry.type === 'text'), 'inline 需含 text 元素');
    assert.ok(newRun.first.hud.inline.some((entry) => entry.type === 'text'), 'hud inline 需含 text 元素');
    assert.ok(newRun.first.hud.inline.some((entry) => entry.type === 'element'), 'hud inline 需含 element 元素');
    assert.ok(newRun.first.label.textMetrics && newRun.first.label.fontMetrics, '需含 textMetrics/fontMetrics');
    assert.equal(newRun.first.empty.text, '');
    assert.equal(newRun.first.empty.inline, null);
    assert.equal(newRun.first.empty.textMetrics, null);
    assert.equal(newRun.first.empty.fontMetrics, null);
    assert.equal(newRun.first.empty.metricsRev, 19, '空文本 bundle 需带非零 metricsRev');
    assert.equal(newRun.first.label.metricsRev, 7);
    assert.ok(newRun.second.extra, 'Delta 阶段需插入新节点覆盖 ensureTextOp(bytes)');
    assert.equal(newRun.second.empty.metricsRev, 29, 'Delta 阶段空文本 bundle metricsRev 需变化');
    assert.notEqual(newRun.second.label.metricsRev, newRun.first.label.metricsRev);

    assert.ok(newBytesReturned > 0, '新路径必须拿到 canonicalBytes');
    assert.ok(framesNew.some((frame) => frame[6] === 0), '需实际覆盖 Full 帧');
    assert.ok(framesNew.some((frame) => frame[6] === 1), '需实际覆盖 Delta 帧');
    assert.equal(framesNew.length, framesOld.length, '新旧路径帧数必须一致');
    assert.ok(framesNew.length >= 2, '至少应有 Full + Delta 两帧');
    for (let index = 0; index < framesNew.length; index += 1) {
      assert.deepEqual(framesNew[index], framesOld[index], 'frame ' + index + ' bytes must match old encode path');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(newRun.fullResponse)), JSON.parse(JSON.stringify(oldRun.fullResponse)), 'full 响应一致');
    assert.deepEqual(JSON.parse(JSON.stringify(newRun.deltaResponse)), JSON.parse(JSON.stringify(oldRun.deltaResponse)), 'delta 响应一致');
  } finally {
    resetGlobals();
  }
});

test('Gate B ops-bundle：文本引用缓存复用与全量构建一致，不同文本不串扰，metricsRev 失效重算可计数', () => {
  resetGlobals();
  const viewport = { width: 800, height: 600 };
  const registry = createTextRegistry({ viewportBits: viewportBitsOf(viewport), metricsRev: 7 });
  const internLog = [];
  const origIntern = registry.internBundle.bind(registry);
  registry.internBundle = (bundle) => {
    const interned = origIntern(bundle);
    internLog.push({
      textId: interned.textId,
      created: interned.created,
      text: bundle.text,
      metricsRev: bundle.metricsRev,
      canonicalHex: Buffer.from(interned.canonicalBytes).toString('hex'),
    });
    return interned;
  };
  const captureHex = (run) => {
    const out = [];
    const registryRun = createTextRegistry({ viewportBits: viewportBitsOf(viewport), metricsRev: 7 });
    const orig = registryRun.internBundle.bind(registryRun);
    registryRun.internBundle = (bundle) => {
      const interned = orig(bundle);
      out.push(Buffer.from(interned.canonicalBytes).toString('hex'));
      return interned;
    };
    const kernelRun = createWasmKernel(api, { textRegistry: registryRun });
    run(kernelRun);
    return out;
  };
  try {
    const kernel = createWasmKernel(api, { textRegistry: registry });
    const tree = buildHudTree();
    tree.label.firstLineStyle = { fontSize: '16px', lineHeight: 'normal' };
    const requestOptions = { ...measureOptions, firstLineStyleOf: (node) => (node && node.firstLineStyle) || null };
    const fullReq = buildRequest(tree.body, viewport, requestOptions);
    const full = kernel.layout({ ...fullReq, tree: 'deck_ops_bundle' });
    assert.equal(full.nodes.length, fullReq.nodes.length);
    const baselineHex = internLog.map((entry) => entry.canonicalHex).sort();
    const baselineTextIds = new Set(internLog.map((entry) => entry.textId));
    const nodeCount = fullReq.nodes.length;
    assert.equal(internLog.length, nodeCount, 'Full 构建每个节点各 intern 一次');

    // 1) 首次 Delta（样式变化、文本未变）：精确轻量校验命中，跳过 buildTextBundle 与递归比较。
    internLog.length = 0;
    tree.num.style = { ...tree.num.style, marginTop: '12px' };
    const req1 = buildRequest(tree.body, viewport, requestOptions);
    const detail1 = {};
    const delta1 = kernel.layoutDelta({ tree: 'deck_ops_bundle', viewport, reset: false, remove: [], upsert: req1.nodes }, detail1);
    assert.equal(delta1.delta, true);
    assert.ok(delta1.nodes.some((node) => node.path === 'body/div[1]/div[2]'), '样式变化节点应物化');
    assert.equal(detail1.upserts, nodeCount);
    assert.equal(detail1.textChanged, 0);
    assert.equal(detail1.textBuilds, 0);
    assert.equal(detail1.textReuseHits, nodeCount);
    assert.equal(detail1.textCompareHits, nodeCount);
    assert.equal(detail1.textRefHits || 0, 0);
    assert.equal(detail1.textCompareSkipped, nodeCount);
    assert.equal(internLog.length, 0, '文本未变不应重新 intern/编码 canonical bytes');

    // 2) 复用同一批节点引用（只改非文本 style）：引用缓存直接命中，跳过字段比较。
    internLog.length = 0;
    const refNode = req1.nodes.find((node) => node.path === 'body/div[1]/div[2]');
    refNode.style = { ...refNode.style, paddingTop: '1px' };
    const detail2 = {};
    const delta2 = kernel.layoutDelta({ tree: 'deck_ops_bundle', viewport, reset: false, remove: [], upsert: req1.nodes }, detail2);
    assert.equal(delta2.delta, true);
    assert.equal(detail2.upserts, nodeCount);
    assert.equal(detail2.textChanged, 0);
    assert.equal(detail2.textBuilds, 0);
    assert.equal(detail2.textReuseHits, nodeCount);
    assert.equal(detail2.textRefHits, nodeCount);
    assert.equal(detail2.textCompareHits || 0, 0);
    assert.equal(detail2.textCompareSkipped, nodeCount);
    assert.equal(internLog.length, 0);
    // 复用结果与新请求逐字节一致：用同状态新树走全量构建，canonical bytes 应等于基线 bundle 集。
    const currentHex = captureHex((freshKernel) => {
      const freshReq = buildRequest(tree.body, viewport, requestOptions);
      freshKernel.layout({ ...freshReq, tree: 'deck_ops_bundle_fresh_ref' });
    }).sort();
    assert.deepEqual(currentHex, baselineHex, '样式变化不改变文本 bundle，缓存复用应与全量构建逐字节一致');

    // 3) 仅 label 文本变化：仅该节点重建，其他节点复用且不串扰。
    internLog.length = 0;
    tree.labelText.text = 'SCORE2';
    tree.labelText.textContent = 'SCORE2';
    const req2 = buildRequest(tree.body, viewport, requestOptions);
    const detail3 = {};
    const delta3 = kernel.layoutDelta({ tree: 'deck_ops_bundle', viewport, reset: false, remove: [], upsert: req2.nodes }, detail3);
    assert.equal(delta3.delta, true);
    assert.equal(detail3.upserts, nodeCount);
    assert.equal(detail3.textChanged, 1);
    assert.equal(detail3.textBuilds, 1);
    assert.equal(detail3.textReuseHits, nodeCount - 1);
    assert.equal(detail3.textRefHits || 0, 0);
    assert.equal(detail3.textCompareHits, nodeCount - 1);
    assert.equal(detail3.textCompareSkipped, nodeCount);
    assert.equal(internLog.length, 1, '仅变化文本节点进入 registry');
    assert.equal(internLog[0].text, 'SCORE2');
    assert.equal(internLog[0].created, true);
    assert.equal(internLog[0].metricsRev, 7);
    assert.ok(!baselineTextIds.has(internLog[0].textId), '新文本必须分配新 TextId');
    const changedHex = internLog[0].canonicalHex;
    const controlHex = captureHex((freshKernel) => {
      const freshReq = buildRequest(tree.body, viewport, requestOptions);
      freshKernel.layout({ ...freshReq, tree: 'deck_ops_bundle_fresh_text' });
    }).sort();
    const baseCounts = new Map();
    for (const hex of baselineHex) baseCounts.set(hex, (baseCounts.get(hex) || 0) + 1);
    const controlCounts = new Map();
    for (const hex of controlHex) controlCounts.set(hex, (controlCounts.get(hex) || 0) + 1);
    let addedCount = 0;
    let removedCount = 0;
    for (const key of new Set([...baseCounts.keys(), ...controlCounts.keys()])) {
      const deltaCount = (controlCounts.get(key) || 0) - (baseCounts.get(key) || 0);
      if (deltaCount > 0) addedCount += deltaCount;
      else removedCount -= deltaCount;
    }
    assert.equal(addedCount, 1, '全量构建只应新增 1 个 bundle');
    assert.equal(removedCount, 1, '全量构建只应替换 1 个 bundle');
    assert.ok(controlCounts.has(changedHex), '缓存路径 intern 的 bundle 应与全量构建一致');

    // 4) metricsRev 变化：所有 bundle 重算，不复用旧 metricsRev。
    internLog.length = 0;
    registry.setMetricsRev(8);
    const req3 = buildRequest(tree.body, viewport, requestOptions);
    const detail4 = {};
    const delta4 = kernel.layoutDelta({ tree: 'deck_ops_bundle', viewport, reset: false, remove: [], upsert: req3.nodes }, detail4);
    assert.equal(delta4.delta, true);
    assert.equal(detail4.upserts, nodeCount);
    assert.equal(detail4.textChanged, nodeCount);
    assert.equal(detail4.textBuilds, nodeCount);
    assert.equal(detail4.textReuseHits || 0, 0);
    assert.equal(detail4.textRefHits || 0, 0);
    assert.equal(detail4.textCompareHits || 0, 0);
    assert.equal(detail4.textCompareSkipped, nodeCount);
    assert.equal(internLog.length, nodeCount);
    assert.ok(internLog.every((entry) => entry.metricsRev === 8 && entry.created === true), 'metricsRev 变化必须生成新 bundle');
    assert.ok(internLog.every((entry) => !baselineTextIds.has(entry.textId)), '重算后的 TextId 不得复用旧号');

    // 新 metricsRev 下的引用缓存应继续命中。
    internLog.length = 0;
    const refNode3 = req3.nodes.find((node) => node.path === 'body/div[1]/div[2]');
    refNode3.style = { ...refNode3.style, paddingTop: '2px' };
    const detail5 = {};
    const delta5 = kernel.layoutDelta({ tree: 'deck_ops_bundle', viewport, reset: false, remove: [], upsert: req3.nodes }, detail5);
    assert.equal(delta5.delta, true);
    assert.equal(detail5.textChanged, 0);
    assert.equal(detail5.textBuilds, 0);
    assert.equal(detail5.textRefHits, nodeCount);
    assert.equal(detail5.textReuseHits, nodeCount);
    assert.equal(internLog.length, 0);

    // 5) 指标失效（invalidateMetrics）后再次变更 metricsRev：必须重算而非复用旧缓存。
    internLog.length = 0;
    registry.invalidateMetrics('font-metrics-invalidated');
    registry.setMetricsRev(9);
    const req4 = buildRequest(tree.body, viewport, requestOptions);
    const detail6 = {};
    const delta6 = kernel.layoutDelta({ tree: 'deck_ops_bundle', viewport, reset: false, remove: [], upsert: req4.nodes }, detail6);
    assert.equal(delta6.delta, true);
    assert.equal(detail6.textChanged, nodeCount);
    assert.equal(detail6.textBuilds, nodeCount);
    assert.equal(detail6.textReuseHits || 0, 0);
    assert.equal(internLog.length, nodeCount);
    assert.ok(internLog.every((entry) => entry.metricsRev === 9 && entry.created === true));
  } finally {
    resetGlobals();
  }
});

test('Gate B ops-bundle：缓存复用与 metricsRev 变化/同路径重建后与 Full oracle 逐盒一致', () => {
  resetGlobals();
  const viewport = { width: 800, height: 600 };
  let metricsRev = 7;
  const registry = createTextRegistry({ viewportBits: viewportBitsOf(viewport), metricsRev });
  const v2Kernel = createWasmKernel(api, { textRegistry: registry, getMetricsRev: () => metricsRev });
  const oracleBackend = createRustBackend({ kernel: createFullOnlyOracleKernel(), ...measureOptions });
  const v2Backend = createRustBackend({ kernel: v2Kernel, ...measureOptions });
  const oracleTree = buildHudTree();
  const v2Tree = buildHudTree();
  oracleBackend.mount(oracleTree.body);
  v2Backend.mount(v2Tree.body);
  const step = (label, mutate) => {
    if (mutate) mutate(oracleTree, v2Tree);
    oracleBackend.compute(viewport);
    v2Backend.compute(viewport);
    assertBoxesEqual(collectBoxes(v2Tree.body), collectBoxes(oracleTree.body), label);
  };
  try {
    step('initial', null);
    step('style-only 1', (a, b) => { for (const tree of [a, b]) tree.num.style = { ...tree.num.style, marginTop: '12px' }; });
    step('style-only 2', (a, b) => { for (const tree of [a, b]) tree.label.style = { ...tree.label.style, paddingTop: '2px' }; });
    step('label text', (a, b) => {
      for (const tree of [a, b]) {
        tree.labelText.text = 'SCORE2';
        tree.labelText.textContent = 'SCORE2';
      }
    });
    step('num text', (a, b) => {
      for (const tree of [a, b]) {
        tree.numText.text = '12345';
        tree.numText.textContent = '12345';
      }
    });
    metricsRev = 9;
    registry.setMetricsRev(9);
    step('metricsRev 9 + style', (a, b) => { for (const tree of [a, b]) tree.num.style = { ...tree.num.style, marginLeft: '3px' }; });
    step('remove label', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.splice(tree.hud.children.indexOf(tree.label), 1);
    });
    step('readd label same path', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.unshift(tree.label);
    });
    step('post-readd num text', (a, b) => {
      for (const tree of [a, b]) {
        tree.numText.text = '7';
        tree.numText.textContent = '7';
      }
    });
  } finally {
    resetGlobals();
  }
});
test('Gate B ops-style：样式签名引用复用与全量重算逐帧逐字节一致，不同样式不串扰，计数可测', async () => {
  resetGlobals();
  const VP = { width: 800, height: 600 };
  const requestOptions = { ...measureOptions, firstLineStyleOf: (node) => (node && node.firstLineStyle) || null };
  const makeTree = () => {
    const tree = buildHudTree();
    tree.label.firstLineStyle = { fontSize: '16px', lineHeight: 'normal' };
    return tree;
  };
  const cloneNodeStyles = (nodes) => nodes.map((node) => {
    const copy = { ...node, style: node.style && typeof node.style === 'object' ? { ...node.style } : node.style };
    if (node.firstLine && typeof node.firstLine === 'object') {
      const firstCopy = { ...node.firstLine };
      if (node.firstLine.style && typeof node.firstLine.style === 'object') firstCopy.style = { ...node.firstLine.style };
      if (node.firstLine.fontMetrics && typeof node.firstLine.fontMetrics === 'object') firstCopy.fontMetrics = { ...node.firstLine.fontMetrics };
      copy.firstLine = firstCopy;
    }
    return copy;
  });
  const run = async (freshStyles) => {
    const { instance: inst } = await WebAssembly.instantiate(bytes, {});
    const exp = inst.exports;
    const frames = [];
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        frames.push(Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length)));
        return exp.kernel_step(pointer, length);
      },
    };
    const kernel = createWasmKernel(wrapped);
    const tree = makeTree();
    const details = [];
    const prepare = (nodes) => (freshStyles ? cloneNodeStyles(nodes) : nodes);
    const fullReq = buildRequest(tree.body, VP, requestOptions);
    kernel.layout({ ...fullReq, tree: 'deck_ops_style' });
    const step = (mutate) => {
      mutate(tree);
      const req = buildRequest(tree.body, VP, requestOptions);
      const detail = {};
      kernel.layoutDelta({ tree: 'deck_ops_style', viewport: VP, reset: false, remove: [], upsert: prepare(req.nodes) }, detail);
      details.push(detail);
    };
    step((t) => { t.labelText.text = 'SCORE2'; t.labelText.textContent = 'SCORE2'; });
    step((t) => { t.num.style = { ...t.num.style, marginTop: '12px' }; });
    step((t) => { t.num.style = { ...t.num.style, marginTop: '18px' }; });
    step((t) => { t.label.style = { ...t.label.style, paddingLeft: '4px' }; });
    return { frames, details };
  };
  try {
    const reuse = await run(false);
    const control = await run(true);
    assert.equal(reuse.frames.length, 5, 'Full + 4 Delta 帧');
    assert.equal(control.frames.length, reuse.frames.length);
    for (let index = 0; index < reuse.frames.length; index += 1) {
      assert.deepEqual(reuse.frames[index], control.frames[index], 'frame ' + index + ' 引用复用与 fresh 重算逐字节一致');
    }
    const [d1, d2, d3, d4] = reuse.details;
    for (const detail of [d1, d2, d3, d4]) {
      assert.equal(detail.upserts, 4);
      assert.equal(detail.extraKeyChecks, 4);
      assert.equal(detail.extraKeyReuseHits, 4, 'extraKey 各片相同应全部复用');
    }
    assert.equal(d1.styleSigCalls, 0, '同对象样式签名不应再调用');
    assert.equal(d1.styleSigBuilds, 0);
    assert.equal(d1.styleSigCacheHits, 0);
    assert.equal(d1.styleSigReuseHits, 5, '4 节点样式 + label firstLine 样式引用复用');
    for (const detail of [d2, d3, d4]) {
      assert.equal(detail.styleSigCalls, 1, '仅变化样式节点重建签名');
      assert.equal(detail.styleSigBuilds, 1);
      assert.equal(detail.styleSigReuseHits, 4, '其余 3 节点 + firstLine 样式复用');
    }
    for (const detail of control.details) {
      assert.equal(detail.styleSigReuseHits, 0);
      assert.equal(detail.styleSigCalls, 5, '克隆样式对象需 4 节点 + firstLine 重算');
      assert.equal(detail.styleSigBuilds, 5);
      assert.equal(detail.styleSigCacheHits, 0);
      assert.equal(detail.extraKeyReuseHits, 4);
    }
  } finally {
    resetGlobals();
  }
});

test('Gate B ops-style：styleSignature 缓存不重建，extraKey 增量片与旧串等价，切片变化触发 Full', () => {
  const stats = {};
  const styleA = { width: '10px', color: 'red', opacity: 1 };
  const sigA1 = styleSignature(styleA, stats);
  const sigA2 = styleSignature(styleA, stats);
  assert.equal(sigA1, sigA2, '同对象缓存命中应返回同一签名');
  assert.equal(stats.styleSigCalls, 2);
  assert.equal(stats.styleSigCacheHits, 1);
  assert.equal(stats.styleSigBuilds, 1, '同对象第二次不应重建 pairs');
  const styleB = { ...styleA };
  assert.equal(styleSignature(styleB, stats), sigA1, '不同对象同内容签名一致');
  assert.equal(stats.styleSigBuilds, 2);
  const styleC = { ...styleA, width: '20px' };
  assert.notEqual(styleSignature(styleC, stats), sigA1, '不同样式签名不串扰');

  const f32OfReference = (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.fround(number) : 0;
  };
  const f32KeyReference = (value) => {
    const n = f32OfReference(value);
    return n === 0 ? '0' : String(n);
  };
  const intOfReference = (value) => {
    const number = Number(value);
    return Number.isFinite(number) ? Math.trunc(number) : 0;
  };
  const normalizeFmReference = (metrics) => {
    const source = metrics || {};
    return {
      ascent: f32OfReference(source.ascent),
      descent: f32OfReference(source.descent),
      strutAscent: f32OfReference(source.strutAscent),
      normalLineHeight: source.normalLineHeight == null ? null : f32OfReference(source.normalLineHeight),
      lineAscent: f32OfReference(source.lineAscent),
      lineBoxHeight: f32OfReference(source.lineBoxHeight),
      primaryNormalLineHeight: source.primaryNormalLineHeight == null ? null : f32OfReference(source.primaryNormalLineHeight),
      primaryLineAscent: source.primaryLineAscent == null ? null : f32OfReference(source.primaryLineAscent),
    };
  };
  const referenceExtraKeyOf = (node) => {
    const source = node || {};
    const tag = String(source.tag == null ? '' : source.tag);
    const colSpan = intOfReference(source.colSpan == null ? 1 : source.colSpan);
    const rowSpan = intOfReference(source.rowSpan == null ? 1 : source.rowSpan);
    const tcb = source.transformContainingBlock === true ? 1 : 0;
    const intrinsic = Array.isArray(source.intrinsic) && source.intrinsic.length >= 2
      ? f32KeyReference(source.intrinsic[0]) + 'x' + f32KeyReference(source.intrinsic[1])
      : '';
    let first = '';
    if (source.firstLine) {
      const fm = source.firstLine.fontMetrics ? normalizeFmReference(source.firstLine.fontMetrics) : null;
      first = styleSignature(source.firstLine.style || {}) + '/' + (fm ? [
        fm.ascent, fm.descent, fm.strutAscent, fm.normalLineHeight, fm.lineAscent,
        fm.lineBoxHeight, fm.primaryNormalLineHeight, fm.primaryLineAscent,
      ].map(f32KeyReference).join(',') : 'null');
    }
    return tag + '|' + colSpan + '|' + rowSpan + '|' + tcb + '|' + intrinsic + '|' + first;
  };
  const fixtures = [
    {
      tag: 'div', colSpan: 2, rowSpan: 3, transformContainingBlock: true, intrinsic: [12.345678, -0],
      firstLine: {
        style: { fontSize: '16px', lineHeight: 'normal' },
        fontMetrics: {
          ascent: 12.5, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 12,
          lineBoxHeight: 20, primaryNormalLineHeight: 22, primaryLineAscent: 13,
        },
      },
    },
    { tag: null, colSpan: 0, rowSpan: 'bad', intrinsic: [1], firstLine: null },
    { tag: 'span', colSpan: '3', rowSpan: 2.9, transformContainingBlock: false, intrinsic: [NaN, Infinity], firstLine: { style: null, fontMetrics: null } },
    {},
  ];
  for (const fixture of fixtures) {
    const parts = extraKeyPartsOf(fixture);
    const composed = parts.tag + '|' + parts.colSpan + '|' + parts.rowSpan + '|' + parts.tcb + '|' + parts.intrinsic + '|' + parts.first;
    const expected = referenceExtraKeyOf(fixture);
    assert.equal(extraKeyOf(fixture), expected, 'extraKey 增量片拼串与旧串一致');
    assert.equal(composed, expected, 'extraKeyParts 与旧串逐片一致');
  }

  const VP = { width: 800, height: 600 };
  const targetPath = 'body/div[1]/div[2]';
  const withTarget = (request, mutate) => ({
    ...request,
    nodes: request.nodes.map((node) => {
      if (node.path !== targetPath) return node;
      const copy = { ...node };
      mutate(copy);
      return copy;
    }),
  });
  const firstLineFixture = () => ({
    style: { fontSize: '16px', lineHeight: 'normal' },
    fontMetrics: {
      ascent: 12, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 12,
      lineBoxHeight: 20, primaryNormalLineHeight: 22, primaryLineAscent: 13,
    },
  });
  const runSlice = (label, initialRequest, nextRequest) => {
    const tracked = trackedWasmApi();
    const kernel = createWasmKernel(tracked.api);
    kernel.layout({ ...initialRequest, tree: 'style_slice_' + label });
    const detail = {};
    const response = kernel.layoutDelta({
      tree: 'style_slice_' + label,
      viewport: VP,
      reset: false,
      remove: [],
      upsert: nextRequest.nodes,
    }, detail);
    const expected = oracleLayoutFull(nextRequest);
    assertResponsesEqual(response, expected, 'slice ' + label);
    assert.equal(tracked.getStepCalls(), 2, label + ' 切片变化触发同 tree_key Full 重建');
    assert.equal(detail.extraKeyChecks, initialRequest.nodes.length);
    assert.equal(detail.extraKeyReuseHits, initialRequest.nodes.length - 1);
  };
  const tree = buildHudTree();
  const baseRequest = buildRequest(tree.body, VP, measureOptions);
  const withFirst = withTarget(baseRequest, (node) => { node.firstLine = firstLineFixture(); });
  runSlice('tag', baseRequest, withTarget(baseRequest, (node) => { node.tag = 'span'; }));
  runSlice('colSpan', baseRequest, withTarget(baseRequest, (node) => { node.colSpan = 2; }));
  runSlice('rowSpan', baseRequest, withTarget(baseRequest, (node) => { node.rowSpan = 2; }));
  runSlice('tcb', baseRequest, withTarget(baseRequest, (node) => { node.transformContainingBlock = true; }));
  runSlice('intrinsic', baseRequest, withTarget(baseRequest, (node) => { node.intrinsic = [24, 12]; }));
  runSlice('first-add', baseRequest, withTarget(baseRequest, (node) => { node.firstLine = firstLineFixture(); }));
  runSlice('first-remove', withFirst, withTarget(withFirst, (node) => { node.firstLine = undefined; }));
  runSlice('first-style', withFirst, withTarget(withFirst, (node) => {
    node.firstLine = { ...node.firstLine, style: { ...node.firstLine.style, fontSize: '18px' } };
  }));
  runSlice('first-font', withFirst, withTarget(withFirst, (node) => {
    node.firstLine = { ...node.firstLine, fontMetrics: { ...node.firstLine.fontMetrics, ascent: 13 } };
  }));
  // 未变 extraKey（新对象、同值）不应触发 Full，走 Delta 并复用片。
  const sameKinds = [];
  const sameKernel = createWasmKernel({
    memory: api.memory,
    alloc: (...args) => api.alloc(...args),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => { sameKinds.push(new Uint8Array(api.memory.buffer, p, l)[6]); return api.kernel_step(p, l); },
  });
  sameKernel.layout({ ...withFirst, tree: 'style_slice_same' });
  const sameDetail = {};
  const sameResponse = sameKernel.layoutDelta({
    tree: 'style_slice_same', viewport: VP, reset: false, remove: [],
    upsert: withFirst.nodes.map((node) => ({ ...node })),
  }, sameDetail);
  assert.equal(sameResponse.delta, true);
  assert.equal(sameDetail.extraKeyChecks, withFirst.nodes.length);
  assert.equal(sameDetail.extraKeyReuseHits, withFirst.nodes.length);
  assert.equal(sameKinds.filter((kind) => kind === 0).length, 1, '同值新对象不应触发 Full');
  // extraKey 旧串用 f32Key 折叠 -0/0：增量片比较必须同样不把 -0→0 误判为变化。
  const negZero = withTarget(withFirst, (node) => {
    node.firstLine = { ...node.firstLine, fontMetrics: { ...node.firstLine.fontMetrics, ascent: -0 } };
  });
  const posZero = withTarget(withFirst, (node) => {
    node.firstLine = { ...node.firstLine, fontMetrics: { ...node.firstLine.fontMetrics, ascent: 0 } };
  });
  const zeroKinds = [];
  const zeroKernel = createWasmKernel({
    memory: api.memory,
    alloc: (...args) => api.alloc(...args),
    result_ptr: () => api.result_ptr(),
    kernel_step: (p, l) => { zeroKinds.push(new Uint8Array(api.memory.buffer, p, l)[6]); return api.kernel_step(p, l); },
  });
  zeroKernel.layout({ ...negZero, tree: 'style_slice_zero' });
  const zeroDetail = {};
  const zeroResponse = zeroKernel.layoutDelta({
    tree: 'style_slice_zero', viewport: VP, reset: false, remove: [], upsert: posZero.nodes,
  }, zeroDetail);
  assert.equal(zeroResponse.delta, true, '-0/0 在 reference extraKey 中同串，不应触发 Full');
  assert.equal(zeroDetail.extraKeyReuseHits, posZero.nodes.length);
  assert.equal(zeroKinds.filter((kind) => kind === 0).length, 1, '同串 -0/0 不应触发 Full');
});
// Gate B ops-clone 对照：把现行 wasm-kernel.js 的 opsPrep 状态工厂替换为旧版全量克隆实现后以 data URL 加载，
// 不向产品代码引入测试开关；用于同一请求序列下逐帧逐字节对拍，并记录旧路径克隆/排序次数。
let referenceFullCloneKernelPromise = null;
function loadReferenceFullCloneKernel() {
  if (!referenceFullCloneKernelPromise) {
    referenceFullCloneKernelPromise = (async () => {
      let source = readFileSync(path.join(rootDir, 'src/layout/wasm-kernel.js'), 'utf8');
      const fontImport = 'from "../text/font-signature.js"';
      assert.ok(source.includes(fontImport), '全量克隆对照：font-signature 导入标记必须存在');
      const fontUrl = pathToFileURL(path.join(rootDir, 'src/text/font-signature.js')).href;
      source = source.replace(fontImport, 'from "' + fontUrl + '"');
      const startMarker = '  function createDeltaOpsPrepState(tree, detail) {';
      const endMarker = '  function layoutDeltaV2(delta, detail) {';
      const start = source.indexOf(startMarker);
      const end = source.indexOf(endMarker, start);
      assert.ok(start >= 0 && end > start, '全量克隆对照：必须定位 opsPrep 增量状态工厂');
      const referenceFactory = [
        '  function createDeltaOpsPrepState(tree, detail) {',
        '    const baseline = tree.meta.size + tree.sentStyles.size + tree.sentTexts.size;',
        '    const localSentStyles = new Set(tree.sentStyles);',
        '    const localSentTexts = new Set(tree.sentTexts);',
        '    const pendingMeta = new Map(tree.meta);',
        '    const removedKeyById = new Map();',
        '    tree.removedKeyById = removedKeyById;',
        '    if (detail) {',
        '      detail.cloneEntries = (detail.cloneEntries || 0) + baseline;',
        '      detail.cloneEntriesBaseline = (detail.cloneEntriesBaseline || 0) + baseline;',
        '      detail.metaOverlayWrites = detail.metaOverlayWrites || 0;',
        '      detail.sentStylesAdded = detail.sentStylesAdded || 0;',
        '      detail.sentTextsAdded = detail.sentTextsAdded || 0;',
        '      detail.removeSetAllocations = detail.removeSetAllocations || 0;',
        '      detail.removedMapAllocations = (detail.removedMapAllocations || 0) + 1;',
        '      detail.removalSorts = detail.removalSorts || 0;',
        '      detail.removalSortsBaseline = (detail.removalSortsBaseline || 0) + 1;',
        '      detail.newNodeSorts = detail.newNodeSorts || 0;',
        '      detail.newNodeSortsBaseline = (detail.newNodeSortsBaseline || 0) + 1;',
        '    }',
        '    return {',
        '      hasSentStyle(styleId) { return localSentStyles.has(styleId); },',
        '      addSentStyle(styleId) { localSentStyles.add(styleId); if (detail) detail.sentStylesAdded += 1; },',
        '      hasSentText(textId) { return localSentTexts.has(textId); },',
        '      addSentText(textId) { localSentTexts.add(textId); if (detail) detail.sentTextsAdded += 1; },',
        '      readMeta(nodePath) { return pendingMeta.get(nodePath) || tree.meta.get(nodePath); },',
        '      deleteMeta(nodePath) { pendingMeta.delete(nodePath); },',
        '      writeMeta(nodePath, meta) { pendingMeta.set(nodePath, meta); if (detail) detail.metaOverlayWrites += 1; },',
        '      removedMap() { return removedKeyById; },',
        '      shouldBuildRemoveSet() { return true; },',
        '      shouldSortRemovals() { return true; },',
        '      shouldSortNewNodes() { return true; },',
        '      commit() { tree.meta = pendingMeta; tree.sentStyles = localSentStyles; tree.sentTexts = localSentTexts; },',
        '    };',
        '  }',
      ].join('\n');
      source = source.slice(0, start) + referenceFactory + '\n\n' + source.slice(end);
      return import('data:text/javascript;base64,' + Buffer.from(source, 'utf8').toString('base64'));
    })();
  }
  return referenceFullCloneKernelPromise;
}

test('Gate B ops-clone：增量簿记克隆/排序计数下降，与全量克隆对照逐帧逐字节一致', async () => {
  resetGlobals();
  const legacyModule = await loadReferenceFullCloneKernel();
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (module) => {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    const frames = [];
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        frames.push(Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length)));
        return exp.kernel_step(pointer, length);
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = module.createWasmKernel(wrapped, { textRegistry: registry });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const stepFrames = {};
    const treeKey = 'deck_ops_clone3';
    const step = (name, fn) => {
      const detail = {};
      const before = frames.length;
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
      stepFrames[name] = frames.length - before;
    };
    step('full', () => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('unchanged', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('style-text', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      const removePath = 'body/div[1]/div[4]';
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [removePath], upsert: req.nodes }, detail);
    });
    step('readd-tail', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-multi', (detail) => {
      const removePaths = ['body/div[1]/div[4]', 'body/div[1]/div[3]'];
      tree.hud.children.splice(tree.hud.children.indexOf(extraA), 1);
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: removePaths, upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      extraA.style = { ...extraA.style, marginTop: '9px' };
      const extraText = extraA.childNodes[0];
      extraText.text = 'Z';
      extraText.textContent = 'Z';
      tree.label.colSpan = 2;
      tree.hud.children.push(extraA);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '16px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses, stepFrames };
  };
  try {
    const optimized = await run({ createWasmKernel });
    const legacy = await run(legacyModule);
    assert.equal(optimized.frames.length, legacy.frames.length, '增量路径与全量克隆对照帧数一致');
    assert.equal(optimized.frames.length, 13, 'Full + 12 个需出帧 Delta（空/无变化帧 0 内核调用）');
    for (let index = 0; index < optimized.frames.length; index += 1) {
      assert.deepEqual(optimized.frames[index], legacy.frames[index], 'frame ' + index + ' 增量与全量克隆逐字节一致');
    }
    for (const name of Object.keys(optimized.responses)) {
      assert.deepEqual(
        JSON.parse(JSON.stringify(optimized.responses[name])),
        JSON.parse(JSON.stringify(legacy.responses[name])),
        name + ' 响应一致'
      );
    }
    const od = optimized.details;
    const ld = legacy.details;
    // 旧全量克隆在删除帧会保留 clearPathState 删掉的 meta 幽灵条目（拷贝发生在删除前）；
    // 增量路径不复活已删路径 meta，因此旧克隆基线在这几帧多出对应幽灵数，帧/响应仍逐字节一致。
    const legacyGhostMetaEntries = {
      'readd-tail': 1,
      'remove-subtree': 2,
      'readd-subtree': 5,
      needfull: 2,
    };
    for (const name of Object.keys(od)) {
      if (name === 'full') continue;
      assert.equal(od[name].cloneEntries, 0, name + ' 增量路径不得整表克隆');
      assert.ok(ld[name].cloneEntries > 0, name + ' 全量克隆对照应产生克隆条目');
      assert.ok(od[name].cloneEntriesBaseline > 0, name + ' 克隆条数基线必须可测');
      const ghostEntries = legacyGhostMetaEntries[name] || 0;
      assert.equal(
        ld[name].cloneEntries,
        od[name].cloneEntriesBaseline + ghostEntries,
        name + ' 克隆条数基线口径（含旧路径删除鬼影差异）'
      );
      assert.equal(od[name].removalSortsBaseline, 1, name + ' 旧移除排序每帧 1 次');
      assert.equal(ld[name].removalSorts, 1, name + ' 对照每帧排序移除列表');
      assert.equal(od[name].newNodeSortsBaseline, 1, name + ' 旧新节点排序每帧 1 次');
      assert.equal(ld[name].newNodeSorts, 1, name + ' 对照每帧排序新节点');
      assert.ok(od[name].removalSorts <= od[name].removalSortsBaseline);
      assert.ok(od[name].newNodeSorts <= od[name].newNodeSortsBaseline);
    }

    const empty = od.empty;
    assert.equal(empty.metaOverlayWrites, 0);
    assert.equal(empty.sentStylesAdded, 0);
    assert.equal(empty.sentTextsAdded, 0);
    assert.equal(empty.removeSetAllocations, 0);
    assert.equal(empty.removedMapAllocations, 0);
    assert.equal(empty.removalSorts, 0);
    assert.equal(empty.newNodeSorts, 0);
    assert.equal(optimized.stepFrames.empty, 0);
    assert.equal(ld.empty.removeSetAllocations, 1, '旧路径空 remove 仍建 Set');
    assert.equal(ld.empty.removedMapAllocations, 1, '旧路径每 Delta 建 removed Map');

    const unchanged = od.unchanged;
    assert.equal(unchanged.cloneEntriesBaseline, empty.cloneEntriesBaseline, '无 sent 新增时基线不变');
    assert.equal(unchanged.metaOverlayWrites, 4);
    assert.equal(unchanged.sentStylesAdded, 0);
    assert.equal(unchanged.sentTextsAdded, 0);
    assert.equal(unchanged.removeSetAllocations, 0);
    assert.equal(unchanged.removedMapAllocations, 0);
    assert.equal(unchanged.removalSorts, 0);
    assert.equal(unchanged.newNodeSorts, 0);
    assert.equal(optimized.stepFrames.unchanged, 0);

    const styleText = od['style-text'];
    assert.equal(styleText.sentStylesAdded, 1);
    assert.equal(styleText.sentTextsAdded, 1);
    assert.equal(styleText.metaOverlayWrites, 4);
    assert.equal(optimized.stepFrames['style-text'], 1);

    const addNew = od['add-new'];
    assert.equal(addNew.sentStylesAdded, 1, '两个新节点共享同一样式只发 1 个 UPSERT_STYLE');
    assert.equal(addNew.sentTextsAdded, 3, '两个新节点文本 + 父节点 inline 引用变化各新增 1 个文本引用');
    assert.equal(addNew.metaOverlayWrites, 6);
    assert.equal(addNew.newNodeSorts, 0, '单调 NodeId 新节点不需排序');
    assert.equal(addNew.removalSorts, 0);
    assert.equal(optimized.stepFrames['add-new'], 1);

    assert.equal(od.move.newNodeSorts, 0);
    assert.equal(optimized.stepFrames.move, 1);
    assert.equal(optimized.stepFrames['move-back'], 1);
    assert.equal(od['remove-single-tail'].removeSetAllocations, 0);
    assert.equal(od['remove-single-tail'].removedMapAllocations, 1);
    assert.equal(od['remove-single-tail'].removalSorts, 0);
    assert.ok(optimized.responses['remove-single-tail'].removed.includes('body/div[1]/div[4]'));

    const readdTail = od['readd-tail'];
    assert.equal(readdTail.sentStylesAdded, 0);
    assert.equal(readdTail.sentTextsAdded, 1, '重加节点引用使父 inline 条目 NodeId 变化，新增 1 个文本 bundle');
    assert.equal(readdTail.newNodeSorts, 0);
    assert.equal(readdTail.removedMapAllocations, 0);
    assert.equal(optimized.stepFrames['readd-tail'], 1);

    const removeMulti = od['remove-multi'];
    assert.equal(removeMulti.removeSetAllocations, 1);
    assert.equal(removeMulti.removedMapAllocations, 1);
    assert.equal(removeMulti.removalSorts, 1, '多个顶层移除仍需排序以保持旧 op 顺序');
    assert.deepEqual(
      [...optimized.responses['remove-multi'].removed].sort(),
      ['body/div[1]/div[3]', 'body/div[1]/div[4]']
    );

    const removeSubtree = od['remove-subtree'];
    assert.equal(removeSubtree.removeSetAllocations, 0);
    assert.equal(removeSubtree.removedMapAllocations, 1);
    assert.equal(removeSubtree.removalSorts, 0);
    assert.ok(optimized.responses['remove-subtree'].removed.includes('body/div[1]'));
    assert.ok(optimized.responses['remove-subtree'].removed.includes('body/div[1]/div[1]'));
    assert.ok(optimized.responses['remove-subtree'].removed.includes('body/div[1]/div[2]'));

    const readdSubtree = od['readd-subtree'];
    assert.equal(readdSubtree.sentStylesAdded, 0);
    assert.equal(readdSubtree.sentTextsAdded, 2, 'body/hud 的 inline 元素 NodeId 变化各新增 1 个文本 bundle');
    assert.equal(readdSubtree.newNodeSorts, 0);
    assert.equal(readdSubtree.metaOverlayWrites, 4);
    assert.equal(optimized.stepFrames['readd-subtree'], 1);

    const needFull = od.needfull;
    assert.equal(needFull.cloneEntries, 0);
    assert.equal(needFull.newNodeSorts, 0);
    assert.equal(optimized.responses.needfull.delta, undefined, 'needFull 收敛为 Full 响应');
    assert.equal(optimized.stepFrames.needfull, 1);

    const postFull = od['post-full-style'];
    assert.equal(postFull.sentStylesAdded, 1);
    assert.equal(postFull.sentTextsAdded, 0);
    assert.equal(postFull.cloneEntries, 0);
    assert.equal(optimized.responses['post-full-style'].delta, true);
    assert.equal(od.viewport.sentTextsAdded, 1);
    assert.equal(optimized.responses.viewport.delta, true);
  } finally {
    resetGlobals();
  }
});

test('Gate B ops-clone：删除/移动/重加后的布局状态与 oracle 逐盒一致', () => {
  resetGlobals();
  const v2Kernel = createWasmKernel(api);
  const oracleBackend = createRustBackend({ kernel: createFullOnlyOracleKernel(), ...measureOptions });
  const v2Backend = createRustBackend({ kernel: v2Kernel, ...measureOptions });
  const oracleTree = buildHudTree();
  const v2Tree = buildHudTree();
  oracleBackend.mount(oracleTree.body);
  v2Backend.mount(v2Tree.body);
  const viewport = { width: 800, height: 600 };
  const step = (label, mutate) => {
    if (mutate) mutate(oracleTree, v2Tree);
    oracleBackend.compute(viewport);
    v2Backend.compute(viewport);
    assertBoxesEqual(collectBoxes(v2Tree.body), collectBoxes(oracleTree.body), label);
  };
  try {
    step('initial', null);
    step('text+style', (a, b) => {
      for (const tree of [a, b]) {
        tree.numText.text = '100';
        tree.numText.textContent = '100';
        tree.num.style = { ...tree.num.style, marginTop: '12px' };
      }
    });
    step('reorder reverse', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.reverse();
    });
    step('remove label', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.splice(tree.hud.children.indexOf(tree.label), 1);
    });
    step('readd label front', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.unshift(tree.label);
    });
    step('remove hud subtree', (a, b) => {
      for (const tree of [a, b]) tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
    });
    step('readd hud subtree', (a, b) => {
      for (const tree of [a, b]) tree.body.children.push(tree.hud);
    });
    step('post readd style+text', (a, b) => {
      for (const tree of [a, b]) {
        tree.label.style = { ...tree.label.style, paddingTop: '4px' };
        tree.labelText.text = 'BACK';
        tree.labelText.textContent = 'BACK';
      }
    });
    step('final reorder', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.reverse();
    });
  } finally {
    resetGlobals();
  }
});

// Gate B ops-materialize 对照：把现行 wasm-kernel.js 的 decodedToResponse 替换为旧全量物化实现后以 data URL 加载，
// 不向产品代码引入测试开关；用于逐帧响应字节/字段对拍，并记录旧路径 linesCopy 与显式分配次数。
let referenceFullMaterializeKernelPromise = null;
function loadReferenceFullMaterializeKernel() {
  if (!referenceFullMaterializeKernelPromise) {
    referenceFullMaterializeKernelPromise = (async () => {
      let source = readFileSync(path.join(rootDir, 'src/layout/wasm-kernel.js'), 'utf8');
      const fontImport = 'from "../text/font-signature.js"';
      assert.ok(source.includes(fontImport), '全量物化对照：font-signature 导入标记必须存在');
      const fontUrl = pathToFileURL(path.join(rootDir, 'src/text/font-signature.js')).href;
      source = source.replace(fontImport, 'from "' + fontUrl + '"');
      const startMarker = '  function decodedToResponse(tree, decoded, detail = null) {';
      const endMarker = '  function decodedToResponseTimed(tree, decoded, detail) {';
      const start = source.indexOf(startMarker);
      const end = source.indexOf(endMarker, start);
      assert.ok(start >= 0 && end > start, '全量物化对照：必须定位 decodedToResponse');
      const referenceMaterialize = [
        '  function referenceMaterializeLinesCopy(entry) {',
        '    if (!entry || !Array.isArray(entry.lines)) return [];',
        '    return entry.lines.map((line) => ({',
        '      start: line.start,',
        '      end: line.end,',
        '      x: line.x,',
        '      width: line.width,',
        '      baseline: line.baseline,',
        '    }));',
        '  }',
        '',
        '  function decodedToResponse(tree, decoded, detail = null) {',
        '    let lineCopyCalls = 0;',
        '    let lineCopies = 0;',
        '    let lineArrays = 0;',
        '    let boxCopies = 0;',
        '    let allocations = 0;',
        '    let responseNodes = 0;',
        '    const removedKeyById = tree.removedKeyById || null;',
        '    if (decoded.status !== 0) throw invariantError("decode_invariant", "unexpected non-ok status in response conversion");',
        '    const full = (decoded.flags & 1) === 1;',
        '    if (full) {',
        '      tree.removedKeyById = null;',
        '      tree.boxStates.clear();',
        '      tree.lastLineRevs.clear();',
        '      tree.lastLines.clear();',
        '      if (decoded.boxes.length !== tree.liveNodes.size) {',
        '        throw invariantError("decode_invariant", "full_snapshot box count mismatch");',
        '      }',
        '      const seenIds = new Set();',
        '      allocations += 1;',
        '      for (const box of decoded.boxes) {',
        '        if (seenIds.has(box.id)) throw invariantError("decode_invariant", "duplicate box node id");',
        '        seenIds.add(box.id);',
        '        const path = tree.idToPath.get(box.id);',
        '        if (path === undefined || !tree.liveNodes.has(path)) {',
        '          throw invariantError("decode_invariant", "output box references unknown node id " + box.id);',
        '        }',
        '        tree.boxStates.set(box.id, {',
        '          rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],',
        '          content: [box.content[0], box.content[1], box.content[2], box.content[3]],',
        '        });',
        '        boxCopies += 1;',
        '        allocations += 3;',
        '      }',
        '      if (decoded.lines.length !== tree.liveNodes.size) {',
        '        throw invariantError("decode_invariant", "full_snapshot line entry count mismatch");',
        '      }',
        '      const seenLineIds = new Set();',
        '      allocations += 1;',
        '      for (const entry of decoded.lines) {',
        '        if (seenLineIds.has(entry.id)) throw invariantError("decode_invariant", "duplicate line entry node id");',
        '        seenLineIds.add(entry.id);',
        '        const path = tree.idToPath.get(entry.id);',
        '        if (path === undefined || !tree.liveNodes.has(path)) {',
        '          throw invariantError("decode_invariant", "line entry references unknown node id " + entry.id);',
        '        }',
        '        tree.lastLineRevs.set(path, entry.rev);',
        '        const copied = referenceMaterializeLinesCopy(entry);',
        '        lineCopyCalls += 1;',
        '        lineArrays += 1;',
        '        lineCopies += copied.length;',
        '        allocations += 1 + copied.length;',
        '        tree.lastLines.set(path, copied);',
        '      }',
        '      const entries = [];',
        '      allocations += 1;',
        '      for (const path of tree.liveNodes.keys()) {',
        '        const id = tree.pathToId.get(path);',
        '        if (id === undefined) throw invariantError("state_invariant", "live node missing id for " + path);',
        '        const live = tree.liveNodes.get(path);',
        '        entries.push({ path: live && typeof live.applyPath === "string" ? live.applyPath : path, key: path, id });',
        '        allocations += 1;',
        '      }',
        '      entries.sort((a, b) => a.id - b.id);',
        '      const nodes = [];',
        '      allocations += 1;',
        '      responseNodes = entries.length;',
        '      for (const { path, key, id } of entries) {',
        '        const box = tree.boxStates.get(id);',
        '        if (!box) throw invariantError("decode_invariant", "missing box state for live node id " + id);',
        '        const lines = tree.lastLines.get(key) || [];',
        '        const copied = lines.map((line) => ({',
        '          start: line.start,',
        '          end: line.end,',
        '          x: line.x,',
        '          width: line.width,',
        '          baseline: line.baseline,',
        '        }));',
        '        lineArrays += 1;',
        '        lineCopies += copied.length;',
        '        boxCopies += 1;',
        '        allocations += 4 + copied.length;',
        '        nodes.push({',
        '          path,',
        '          rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],',
        '          content: [box.content[0], box.content[1], box.content[2], box.content[3]],',
        '          lines: copied,',
        '        });',
        '      }',
        '      const response = { version: 0, engine: "typora-layout-rust", nodes };',
        '      allocations += 1;',
        '      addMaterializeMetrics(detail, lineCopyCalls, lineCopies, lineArrays, boxCopies, allocations, responseNodes);',
        '      return response;',
        '    }',
        '    const removed = [];',
        '    allocations += 1;',
        '    for (const id of decoded.removedIds || []) {',
        '      tree.boxStates.delete(id);',
        '      const key = removedKeyById ? removedKeyById.get(id) : undefined;',
        '      if (key !== undefined) removed.push(key);',
        '    }',
        '    const dirty = new Map();',
        '    allocations += 1;',
        '    for (const box of decoded.boxes) {',
        '      const key = tree.idToPath.get(box.id);',
        '      if (key === undefined || !tree.liveNodes.has(key)) {',
        '        throw invariantError("decode_invariant", "changed box references unknown node id " + box.id);',
        '      }',
        '      tree.boxStates.set(box.id, {',
        '        rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],',
        '        content: [box.content[0], box.content[1], box.content[2], box.content[3]],',
        '      });',
        '      boxCopies += 1;',
        '      allocations += 3;',
        '      dirty.set(key, box.id);',
        '    }',
        '    for (const entry of decoded.lines) {',
        '      const key = tree.idToPath.get(entry.id);',
        '      if (key === undefined || !tree.liveNodes.has(key)) {',
        '        throw invariantError("decode_invariant", "changed line entry references unknown node id " + entry.id);',
        '      }',
        '      const previousRev = tree.lastLineRevs.get(key);',
        '      if (previousRev === undefined || entry.rev > previousRev) {',
        '        tree.lastLineRevs.set(key, entry.rev);',
        '        const copied = referenceMaterializeLinesCopy(entry);',
        '        lineCopyCalls += 1;',
        '        lineArrays += 1;',
        '        lineCopies += copied.length;',
        '        allocations += 1 + copied.length;',
        '        tree.lastLines.set(key, copied);',
        '        dirty.set(key, entry.id);',
        '      }',
        '    }',
        '    const ordered = [...dirty.entries()].sort((a, b) => a[1] - b[1]);',
        '    allocations += 1 + dirty.size;',
        '    const nodes = [];',
        '    allocations += 1;',
        '    for (const [key, id] of ordered) {',
        '      const live = tree.liveNodes.get(key);',
        '      const path = live && typeof live.applyPath === "string" ? live.applyPath : key;',
        '      const box = tree.boxStates.get(id);',
        '      if (!box) throw invariantError("decode_invariant", "missing box state for live node id " + id);',
        '      const lines = tree.lastLines.get(key) || [];',
        '      const copied = lines.map((line) => ({',
        '        start: line.start,',
        '        end: line.end,',
        '        x: line.x,',
        '        width: line.width,',
        '        baseline: line.baseline,',
        '      }));',
        '      lineArrays += 1;',
        '      lineCopies += copied.length;',
        '      boxCopies += 1;',
        '      allocations += 4 + copied.length;',
        '      responseNodes += 1;',
        '      nodes.push({',
        '        path,',
        '        key,',
        '        rect: [box.rect[0], box.rect[1], box.rect[2], box.rect[3]],',
        '        content: [box.content[0], box.content[1], box.content[2], box.content[3]],',
        '        lines: copied,',
        '      });',
        '    }',
        '    if (tree.removedKeyById === removedKeyById) tree.removedKeyById = null;',
        '    const response = { version: 0, engine: "typora-layout-rust", delta: true, nodes, removed };',
        '    allocations += 1;',
        '    addMaterializeMetrics(detail, lineCopyCalls, lineCopies, lineArrays, boxCopies, allocations, responseNodes);',
        '    return response;',
        '  }',
      ].join('\n');
      source = source.slice(0, start) + referenceMaterialize + '\n\n' + source.slice(end);
      return import('data:text/javascript;base64,' + Buffer.from(source, 'utf8').toString('base64'));
    })();
  }
  return referenceFullMaterializeKernelPromise;
}

test('Gate B ops-materialize：复用与全量物化逐帧响应一致，linesCopy/分配计数下降', async () => {
  resetGlobals();
  const legacyModule = await loadReferenceFullMaterializeKernel();
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (module) => {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    const frames = [];
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        frames.push(Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length)));
        return exp.kernel_step(pointer, length);
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = module.createWasmKernel(wrapped, { textRegistry: registry });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const stepFrames = {};
    const treeKey = 'deck_ops_materialize4';
    const step = (name, fn) => {
      const detail = {};
      const before = frames.length;
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
      stepFrames[name] = frames.length - before;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      const removePath = 'body/div[1]/div[4]';
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [removePath], upsert: req.nodes }, detail);
    });
    step('readd-after-delete', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      tree.label.colSpan = 2;
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses, stepFrames };
  };
  try {
    const optimized = await run({ createWasmKernel });
    const legacy = await run(legacyModule);
    assert.equal(optimized.frames.length, legacy.frames.length, '物化路径不得影响 wire 帧数');
    for (let index = 0; index < optimized.frames.length; index += 1) {
      assert.deepEqual(optimized.frames[index], legacy.frames[index], 'wire frame ' + index + ' 应一致');
    }
    for (const name of Object.keys(optimized.responses)) {
      assert.equal(
        JSON.stringify(optimized.responses[name]),
        JSON.stringify(legacy.responses[name]),
        name + ' 响应逐字节/逐字段一致'
      );
      assert.deepEqual(optimized.responses[name], legacy.responses[name], name + ' 响应深等');
    }

    const od = optimized.details;
    const ld = legacy.details;
    let optAllocTotal = 0;
    let legacyAllocTotal = 0;
    let optNodesTotal = 0;
    let legacyNodesTotal = 0;
    let legacyLineCopiesTotal = 0;
    let legacyLinesCopyCallsTotal = 0;
    let legacyBoxCopiesTotal = 0;
    for (const name of Object.keys(od)) {
      assert.equal(od[name].materializeLinesCopyCalls, 0, name + ' 新路径不得调用 linesCopy');
      assert.equal(od[name].materializeLineCopies, 0, name + ' 新路径不得复制 line 对象');
      assert.equal(od[name].materializeLineArrays, 0, name + ' 新路径不得复制 lines 数组');
      assert.equal(od[name].materializeBoxCopies, 0, name + ' 新路径不得复制 box/rect/content');
      assert.equal(od[name].materializeNodes, ld[name].materializeNodes, name + ' 响应节点数一致');
      assert.ok(od[name].materializeAllocations < ld[name].materializeAllocations, name + ' 显式分配数必须下降');
      optAllocTotal += od[name].materializeAllocations;
      legacyAllocTotal += ld[name].materializeAllocations;
      optNodesTotal += od[name].materializeNodes;
      legacyNodesTotal += ld[name].materializeNodes;
      legacyLineCopiesTotal += ld[name].materializeLineCopies;
      legacyLinesCopyCallsTotal += ld[name].materializeLinesCopyCalls;
      legacyBoxCopiesTotal += ld[name].materializeBoxCopies;
    }
    assert.equal(optNodesTotal, legacyNodesTotal, '总物化节点数一致');
    assert.equal(legacyLinesCopyCallsTotal, 29, '旧路径 linesCopy 调用累计');
    assert.equal(legacyLineCopiesTotal, 50, '旧路径 line 对象复制累计');
    assert.equal(legacyBoxCopiesTotal, 91, '旧路径 box 复制累计');
    assert.equal(optAllocTotal, 104, '新路径显式分配累计');
    assert.equal(legacyAllocTotal, 514, '旧路径显式分配累计');
    assert.ok(optAllocTotal * 2 < legacyAllocTotal, '新路径显式分配总数应显著低于旧全量物化');

    assert.equal(od.empty.materializeNodes, 0);
    assert.equal(od.empty.materializeAllocations, 3, '空 Delta 仅 removed/nodes/return 3 个数组/对象');
    assert.equal(ld.empty.materializeAllocations, 5, '旧空 Delta 多建 Map/ordered 数组/entry pairs');
    assert.equal(ld.full.materializeLinesCopyCalls, 4);
    assert.equal(ld.full.materializeLineCopies, 4);
    assert.equal(ld.full.materializeLineArrays, 8);
    assert.equal(ld.full.materializeBoxCopies, 8);
    assert.equal(ld.full.materializeAllocations, 45);
    assert.equal(od.full.materializeAllocations, 9, 'Full 4 节点新路径仅响应/校验/跟踪 9 个显式分配');
    assert.ok(od.full.materializeAllocations < ld.full.materializeAllocations);
    assert.equal(od['text-style'].materializeNodes, 3);
    assert.equal(od['text-style'].materializeAllocations, 7);
    assert.equal(ld['text-style'].materializeAllocations, 32);
    assert.equal(ld['text-style'].materializeLinesCopyCalls, 1, '文本变化 Delta 旧路径 linesCopy 可测');
    assert.equal(od['move'].materializeAllocations, 10);
    assert.equal(ld['move'].materializeAllocations, 65);
    assert.equal(od['needfull'].materializeAllocations, 11);
    assert.equal(ld['needfull'].materializeAllocations, 67);
    assert.ok(od['remove-single-tail'].materializeNodes >= 0);
    assert.ok(optimized.responses['remove-single-tail'].removed.includes('body/div[1]/div[4]'));
    assert.ok(optimized.responses['remove-subtree'].removed.includes('body/div[1]'));
    assert.ok(optimized.responses['remove-subtree'].removed.includes('body/div[1]/div[1]'));
    assert.equal(legacy.responses.needfull.delta, undefined);
    assert.equal(optimized.responses.needfull.delta, undefined, 'needFull 应走 Full 物化');
    assert.ok(od.needfull.materializeNodes >= 5);
    assert.equal(optimized.stepFrames.empty, 0, '空 Delta 仍 0 内核调用');
  } finally {
    resetGlobals();
  }
});

test('Gate B ops-materialize：删后重加/子树删重加/needFull 后布局与 oracle 逐盒一致', () => {
  resetGlobals();
  const v2Kernel = createWasmKernel(api);
  const oracleBackend = createRustBackend({ kernel: createFullOnlyOracleKernel(), ...measureOptions });
  const v2Backend = createRustBackend({ kernel: v2Kernel, ...measureOptions });
  const oracleTree = buildHudTree();
  const v2Tree = buildHudTree();
  oracleBackend.mount(oracleTree.body);
  v2Backend.mount(v2Tree.body);
  const viewport = { width: 800, height: 600 };
  const step = (label, mutate) => {
    if (mutate) mutate(oracleTree, v2Tree);
    oracleBackend.compute(viewport);
    v2Backend.compute(viewport);
    assertBoxesEqual(collectBoxes(v2Tree.body), collectBoxes(oracleTree.body), label);
  };
  try {
    step('initial', null);
    step('text+style', (a, b) => {
      for (const tree of [a, b]) {
        tree.numText.text = '100';
        tree.numText.textContent = '100';
        tree.num.style = { ...tree.num.style, marginTop: '12px' };
      }
    });
    step('reorder reverse', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.reverse();
    });
    step('remove label', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.splice(tree.hud.children.indexOf(tree.label), 1);
    });
    step('readd label front', (a, b) => {
      for (const tree of [a, b]) tree.hud.children.unshift(tree.label);
    });
    step('remove hud subtree', (a, b) => {
      for (const tree of [a, b]) tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
    });
    step('readd hud subtree', (a, b) => {
      for (const tree of [a, b]) tree.body.children.push(tree.hud);
    });
    step('needfull colSpan', (a, b) => {
      for (const tree of [a, b]) tree.label.colSpan = 2;
    });
    step('post needfull style+text', (a, b) => {
      for (const tree of [a, b]) {
        tree.label.style = { ...tree.label.style, paddingTop: '4px' };
        tree.labelText.text = 'BACK';
        tree.labelText.textContent = 'BACK';
        tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      }
    });
  } finally {
    resetGlobals();
  }
});

test('J1 opsPrep Level0：粗分段/新老节点计数/intern/opcode 透出，深剖析默认关', () => {
  resetGlobals();
  delete globalThis.__typoraOpsPrepDeep;
  const viewport = { width: 800, height: 600 };
  const registry = createTextRegistry({ viewportBits: viewportBitsOf(viewport), metricsRev: 7 });
  const kernel = createWasmKernel(api, { textRegistry: registry, getMetricsRev: () => 7 });
  const tree = buildHudTree();
  try {
    const fullDetail = {};
    kernel.layout({ ...buildRequest(tree.body, viewport, measureOptions), tree: 'j1_level0' }, fullDetail);
    assert.ok(fullDetail.prepareNodePayloadCalls >= 4, 'Full 新节点路径也应统计 prepareNodePayloadCalls');
    assert.ok(fullDetail.styleSigCalls >= 4, 'Full 准备路径 styleSignature 计数');
    assert.ok(fullDetail.internCalls >= 4, 'Full 准备路径 intern 计数');
    assert.equal(fullDetail.opsPrepMs || 0, 0, 'Full 帧无 Delta opsPrep');
    assert.equal(fullDetail.opsTotal || 0, 0, 'Full 帧无 Delta opcode');
    assert.ok(!fullDetail.opsPrepDeep, '深剖析默认关');

    const extraA = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('B'));
    tree.hud.children.push(extraA, extraB);
    tree.labelText.text = 'SCORE2';
    tree.labelText.textContent = 'SCORE2';
    tree.num.style = { ...tree.num.style, marginTop: '4px' };
    const req = buildRequest(tree.body, viewport, measureOptions);
    const detail = {};
    const response = kernel.layoutDelta({ tree: 'j1_level0', viewport, reset: false, remove: [], upsert: req.nodes }, detail);
    assert.equal(response.delta, true);
    assert.ok(!detail.opsPrepDeep, '深剖析默认关时 detail.opsPrepDeep 不应为 true');
    assert.equal(detail.newNodesCount, 2, 'newNodesCount');
    assert.equal(detail.oldEntriesCount, 4, 'oldEntriesCount');
    assert.equal(detail.prepareNodePayloadCalls, 2, 'Delta 只对两个新节点调用 prepareNodePayload');
    assert.equal(detail.styleSigNewCalls, 2, 'new 路径 styleSig 调用覆盖');
    assert.ok(detail.styleSigCalls >= detail.styleSigNewCalls, 'styleSigCalls 应覆盖 new 路径');
    assert.ok(detail.styleSigNewBuilds >= 2, 'new 路径样式签名构建计数');
    assert.ok(detail.styleSigPairsTotal > 0, 'styleSigPairsTotal');
    assert.equal(detail.extraKeyNewBuilds, 2, 'new 路径 extraKey 构建计数');
    assert.equal(detail.extraKeyChecks, 4, 'existing 路径 extraKey 检查计数');
    assert.equal(detail.extraKeyReuseHits, 4, 'existing 路径 extraKey 复用命中');
    assert.equal(detail.newTextBuildCalls, 2, 'new 路径文本构建计数');
    assert.ok(detail.textBuilds >= 1, 'existing 路径文本重建计数');
    assert.ok(detail.internCalls >= 3, 'new+existing 变更文本 intern 计数');
    assert.ok(detail.internCreated >= 3, 'internCreated');
    assert.ok(detail.internTotalBytes > 0, 'internTotalBytes');
    assert.ok(detail.internKeyChars > 0, 'internKeyChars');
    assert.equal(detail.textRefChecks, 4, 'existing 路径 textRef 检查计数');
    assert.ok(detail.styleIdLookups >= 2, 'styleIdLookups');
    assert.ok(detail.opsTotal > 0 && detail.opsPushCalls === detail.opsTotal, 'opsTotal/opsPushCalls');
    assert.equal(detail.opsInsertNode, 2, '两个新节点各一个 InsertNode op');
    assert.ok(detail.opsUpsertStyle >= 1, '新节点样式 UpsertStyle');
    assert.ok(detail.opsUpsertText >= 3, '新节点文本 + 变化文本 UpsertText');
    const opSum = ['opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText',
      'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset']
      .reduce((sum, key) => sum + (detail[key] || 0), 0);
    assert.equal(opSum, detail.opsTotal, '各 opcode 计数之和必须等于 opsTotal');
    for (const key of ['opsPrepStateMs', 'opsPrepSplitMs', 'opsPrepNewLoopMs', 'opsPrepExistingLoopMs', 'opsPrepCommitMs']) {
      assert.equal(typeof detail[key], 'number', key + ' 应为数字');
      assert.ok(detail[key] >= 0, key + ' 不应为负');
    }
    const coarseSum = detail.opsPrepStateMs + detail.opsPrepSplitMs + detail.opsPrepNewLoopMs + detail.opsPrepExistingLoopMs;
    assert.ok(Math.abs(coarseSum - detail.opsPrepMs) < 0.01, '四段粗计时之和应覆盖 opsPrepMs: ' + coarseSum + ' vs ' + detail.opsPrepMs);
    assert.ok(detail.opsPrepCommitMs >= 0);
    assert.equal(detail.prepCommitCalls, 1, '正常 Delta commit 一次');
    assert.ok(detail.prepCommitMetaEntries >= 6, 'commit 回写 overlay 条数');
    for (const key of ['opsPrepStyleSigMs', 'opsPrepNewTextBuildMs', 'opsPrepExistingTextBuildMs', 'opsPrepTextRefMs',
      'opsPrepTextDeepMs', 'opsPrepInternTotalMs', 'opsPrepInternEncodeMs', 'opsPrepInternKeyMapMs',
      'opsPrepOpsPushMs', 'opsPrepMetaBuildMs', 'opsPrepMetaWriteMs', 'opsPrepNewPrepareMs']) {
      assert.equal(Number(detail[key]) || 0, 0, '深剖析关时 ' + key + ' 应为 0');
    }
  } finally {
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('J1 深剖析开/关：wire 逐字节一致、既有计数零扰动、深字段全覆盖', async () => {
  const viewport = { width: 800, height: 600 };
  const runScenario = async (deep) => {
    resetGlobals();
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    else delete globalThis.__typoraOpsPrepDeep;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const wireFrames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        wireFrames.push(Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length)));
        return wasm.kernel_step(pointer, length);
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(viewport), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    const responses = [];
    const details = [];
    const treeKey = 'j1_deep';
    responses.push(kernel.layout({ ...buildRequest(tree.body, viewport, measureOptions), tree: treeKey }, {}));
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('B'));
    tree.hud.children.push(extraA, extraB);
    tree.labelText.text = 'SCORE2';
    tree.labelText.textContent = 'SCORE2';
    tree.num.style = { ...tree.num.style, marginTop: '4px' };
    let detail = {};
    details.push(detail);
    responses.push(kernel.layoutDelta({ tree: treeKey, viewport, reset: false, remove: [], upsert: buildRequest(tree.body, viewport, measureOptions).nodes }, detail));
    extraA.childNodes[0].text = 'AA';
    extraA.childNodes[0].textContent = 'AA';
    detail = {};
    details.push(detail);
    responses.push(kernel.layoutDelta({ tree: treeKey, viewport, reset: false, remove: [], upsert: buildRequest(tree.body, viewport, measureOptions).nodes }, detail));
    tree.label.colSpan = 2;
    detail = {};
    details.push(detail);
    responses.push(kernel.layoutDelta({ tree: treeKey, viewport, reset: false, remove: [], upsert: buildRequest(tree.body, viewport, measureOptions).nodes }, detail));
    return { wireFrames, details, responses };
  };
  try {
    const off = await runScenario(false);
    const on = await runScenario(true);
    assert.equal(off.wireFrames.length, on.wireFrames.length, 'wire 帧数一致');
    for (let index = 0; index < off.wireFrames.length; index += 1) {
      assert.ok(off.wireFrames[index].equals(on.wireFrames[index]), '深剖析开/关 wire 帧 ' + index + ' 应逐字节一致');
    }
    assert.deepEqual(off.responses, on.responses, '深剖析开/关响应应深等');

    const deterministicFields = [
      'newNodesCount', 'oldEntriesCount', 'removeCount', 'topRemovalsCount',
      'prepareNodePayloadCalls', 'newTextBuildCalls', 'existingTextBuildCalls', 'textInlineEntriesBuilt',
      'styleSigPairsTotal', 'styleSigNewCalls', 'styleSigNewBuilds',
      'extraKeyNewBuilds', 'extraKeyFailTag', 'extraKeyFailColSpan', 'extraKeyFailRowSpan', 'extraKeyFailTcb',
      'extraKeyFailIntrinsic', 'extraKeyFailFirstPresent', 'extraKeyFailFirstStyle', 'extraKeyFailFirstFont',
      'textChanged', 'textBuilds', 'textReuseHits', 'textRefHits', 'textCompareHits', 'textCompareSkipped',
      'styleSigCalls', 'styleSigBuilds', 'styleSigCacheHits', 'styleSigReuseHits',
      'extraKeyChecks', 'extraKeyReuseHits',
      'textRefChecks', 'textDeepChecks', 'textDeepFailText', 'textDeepFailMetricsRev', 'textDeepFailInline',
      'textDeepFailTextMetrics', 'textDeepFailFontMetrics', 'textInlineEntriesCompared', 'textMetricFieldsCompared',
      'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars',
      'styleIdLookups', 'styleIdMisses', 'styleOpChecks', 'styleOpAdded', 'textOpChecks', 'textOpAdded',
      'prepCommitCalls', 'prepCommitMetaEntries', 'prepCommitStyleEntries', 'prepCommitTextEntries',
      'opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText',
      'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset', 'opsTotal', 'opsPushCalls',
      'cloneEntries', 'cloneEntriesBaseline', 'metaOverlayWrites', 'sentStylesAdded', 'sentTextsAdded',
      'removeSetAllocations', 'removedMapAllocations', 'removalSorts', 'removalSortsBaseline',
      'newNodeSorts', 'newNodeSortsBaseline',
    ];
    const deepTimingFields = [
      'opsPrepCreateStateMs', 'opsPrepRemoveMs', 'opsPrepSplitScanMs', 'opsPrepAllocateIdsMs',
      'opsPrepNewSortSetupMs', 'opsPrepNewPrepareMs', 'opsPrepNewStyleSigMs', 'opsPrepExistingStyleSigMs',
      'opsPrepStyleSigMs', 'opsPrepExtraKeyMs', 'opsPrepNewTextBuildMs', 'opsPrepExistingTextBuildMs', 'opsPrepTextBuildMs',
      'opsPrepTextRefMs', 'opsPrepTextDeepMs', 'opsPrepNewInternMs', 'opsPrepExistingInternMs', 'opsPrepInternTotalMs',
      'opsPrepInternEncodeMs', 'opsPrepInternKeyMapMs', 'opsPrepOpsPushMs', 'opsPrepMetaBuildMs',
      'opsPrepNewMetaBuildMs', 'opsPrepExistingMetaBuildMs', 'opsPrepMetaWriteMs', 'opsPrepNewMetaWriteMs',
      'opsPrepExistingMetaWriteMs',
    ];
    for (let index = 0; index < off.details.length; index += 1) {
      const offDetail = off.details[index];
      const onDetail = on.details[index];
      assert.ok(!offDetail.opsPrepDeep, 'off detail' + index + ' 不应标记 deep');
      assert.equal(onDetail.opsPrepDeep, true, 'on detail' + index + ' 应标记 deep');
      for (const key of deterministicFields) {
        assert.equal(Number(offDetail[key]) || 0, Number(onDetail[key]) || 0, 'detail' + index + '.' + key + ' 开关不应改变既有计数');
      }
      for (const key of deepTimingFields) {
        assert.equal(Number(offDetail[key]) || 0, 0, 'off detail' + index + '.' + key + ' 应为 0');
        assert.ok(onDetail[key] === undefined || (typeof onDetail[key] === 'number' && onDetail[key] >= 0), 'on detail' + index + '.' + key + ' 应为非负数字或未触发');
      }
    }
    const addDetail = on.details[0];
    assert.ok(addDetail.opsPrepStateMs >= 0 && addDetail.opsPrepSplitMs >= 0);
    assert.ok(addDetail.opsPrepNewLoopMs > 0, '新节点循环应有实测耗时');
    assert.ok(addDetail.opsPrepExistingLoopMs >= 0);
    assert.ok(addDetail.opsPrepCommitMs >= 0);
    assert.ok(addDetail.opsPrepNewPrepareMs > 0, 'new prepare 深剖析计时');
    assert.ok(addDetail.opsPrepNewTextBuildMs >= 0 && addDetail.opsPrepTextBuildMs >= 0);
    assert.ok(addDetail.opsPrepInternTotalMs > 0 && addDetail.opsPrepInternEncodeMs > 0);
    assert.ok(addDetail.opsPrepInternKeyMapMs >= 0);
    assert.ok(addDetail.opsPrepMetaBuildMs >= 0 && addDetail.opsPrepMetaWriteMs >= 0);
    assert.ok(addDetail.styleSigCalls > 0 && addDetail.opsPrepStyleSigMs >= 0);
    assert.ok(addDetail.extraKeyNewBuilds >= 2 && addDetail.opsPrepExtraKeyMs >= 0);
    assert.ok(addDetail.textDeepChecks > 0, 'existing 路径应触发深比较');
    assert.ok(addDetail.opsPrepTextDeepMs >= 0 && addDetail.opsPrepTextRefMs >= 0);
    assert.ok(addDetail.opsPrepOpsPushMs >= 0);
    assert.ok(addDetail.opsPrepCreateStateMs >= 0 && addDetail.opsPrepRemoveMs >= 0);
    assert.ok(addDetail.opsPrepSplitScanMs >= 0 && addDetail.opsPrepAllocateIdsMs >= 0);
    assert.ok(addDetail.opsPrepNewSortSetupMs >= 0);
    assert.ok(on.details[2].extraKeyFailColSpan >= 1, 'extraKey colSpan 失败分桶');
  } finally {
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('J2：bundle/bytes 复用与 __typoraDisableBundleEncodeReuse 回退 wire 逐字节一致，简单缓存有牙', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled, deep) => {
    resetGlobals();
    if (disabled) globalThis.__typoraDisableBundleEncodeReuse = true;
    else delete globalThis.__typoraDisableBundleEncodeReuse;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    else delete globalThis.__typoraOpsPrepDeep;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: 'j2_bundle_switch' });
    const extra1 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('JDUP1'));
    const extra2 = el('div', { fontSize: '18px', lineHeight: '24px' }, [], textOf('JDUP1'));
    const extra3 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf(''));
    const cmpl1 = el('div', { fontSize: '16px', lineHeight: '24px' }, [], textOf('J2COMPLEX'));
    const cmpl2 = el('div', { fontSize: '16px', lineHeight: '24px' }, [], textOf('J2COMPLEX'));
    tree.hud.children.push(extra1, extra2, extra3, cmpl1, cmpl2);
    const deltaReq = buildRequest(tree.body, VP, measureOptions);
    const newPaths = new Set(['body/div[1]/div[3]', 'body/div[1]/div[4]', 'body/div[1]/div[5]']);
    for (const node of deltaReq.nodes) {
      if (!newPaths.has(node.path)) continue;
      delete node.inline;
      delete node.textMetrics;
      delete node.fontMetrics;
      delete node.firstLine;
    }
    const detail = {};
    kernel.layoutDelta({ tree: 'j2_bundle_switch', viewport: VP, reset: false, remove: [], upsert: deltaReq.nodes }, detail);
    return { frames, detail };
  };
  try {
    const disabled = await run(true, false);
    const enabled = await run(false, false);
    const disabledDeep = await run(true, true);
    const enabledDeep = await run(false, true);
    const runs = [disabled, enabled, disabledDeep, enabledDeep];
    const labels = ['disabled', 'enabled', 'disabledDeep', 'enabledDeep'];
    for (let r = 0; r < runs.length; r += 1) {
      assert.equal(runs[r].frames.length, runs[0].frames.length, labels[r] + ' wire 帧数一致');
    }
    for (let f = 0; f < runs[0].frames.length; f += 1) {
      for (let r = 1; r < runs.length; r += 1) {
        assert.ok(runs[r].frames[f].input.equals(runs[0].frames[f].input), labels[r] + ' 输入帧 ' + f + ' 逐字节一致');
        assert.ok(runs[r].frames[f].output.equals(runs[0].frames[f].output), labels[r] + ' 输出帧 ' + f + ' 逐字节一致');
      }
    }
    assert.ok(!disabled.detail.opsPrepDeep, 'disabled 的 deep 标记应保持未开启');
    assert.equal(disabledDeep.detail.opsPrepDeep, true);
    assert.equal(enabledDeep.detail.opsPrepDeep, true);
    const enabledEncodeCalls = enabledDeep.detail.opsPrepInternEncodeCalls || 0;
    const enabledEncodeBytes = enabledDeep.detail.opsPrepInternEncodeBytes || 0;
    assert.ok(enabledEncodeCalls < disabledDeep.detail.opsPrepInternEncodeCalls,
      '简单文本缓存应跳过重复 encode：enabled=' + enabledEncodeCalls + ' disabled=' + disabledDeep.detail.opsPrepInternEncodeCalls);
    assert.ok(enabledEncodeBytes < disabledDeep.detail.opsPrepInternEncodeBytes,
      '跳过的 encode 应同时减少实际编码字节总量');
    assert.equal(enabledDeep.detail.internCalls, disabledDeep.detail.internCalls, 'intern 调用次数不变');
    assert.equal(enabledDeep.detail.internCreated, disabledDeep.detail.internCreated, 'intern 新建条目数不变');
    assert.equal(enabledDeep.detail.newTextBuildCalls, disabledDeep.detail.newTextBuildCalls, 'new 文本构建调用数不变');
  } finally {
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});
test('J3：__typoraDisableNewNodeStyleSigCache 回退 wire 逐字节一致，new 路径内容复用命中且 pairs 下降', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled, deep) => {
    resetGlobals();
    if (disabled) globalThis.__typoraDisableNewNodeStyleSigCache = true;
    else delete globalThis.__typoraDisableNewNodeStyleSigCache;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    else delete globalThis.__typoraOpsPrepDeep;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: 'j3_style_switch' });
    const dup1 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('J3DUP1'));
    const dup2 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('J3DUP2'));
    const dup3 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf(''));
    tree.hud.children.push(dup1, dup2, dup3);
    const deltaReq = buildRequest(tree.body, VP, measureOptions);
    const detail = {};
    kernel.layoutDelta({ tree: 'j3_style_switch', viewport: VP, reset: false, remove: [], upsert: deltaReq.nodes }, detail);
    return { frames, detail };
  };
  try {
    const disabled = await run(true, false);
    const enabled = await run(false, false);
    const disabledDeep = await run(true, true);
    const enabledDeep = await run(false, true);
    const runs = [disabled, enabled, disabledDeep, enabledDeep];
    const labels = ['disabled', 'enabled', 'disabledDeep', 'enabledDeep'];
    for (let r = 0; r < runs.length; r += 1) {
      assert.equal(runs[r].frames.length, runs[0].frames.length, labels[r] + ' wire 帧数一致');
    }
    for (let f = 0; f < runs[0].frames.length; f += 1) {
      for (let r = 1; r < runs.length; r += 1) {
        assert.ok(runs[r].frames[f].input.equals(runs[0].frames[f].input), labels[r] + ' 输入帧 ' + f + ' 逐字节一致');
        assert.ok(runs[r].frames[f].output.equals(runs[0].frames[f].output), labels[r] + ' 输出帧 ' + f + ' 逐字节一致');
      }
    }
    assert.equal(disabled.detail.opsPrepDeep, undefined, 'deep off 不标记');
    assert.equal(disabledDeep.detail.opsPrepDeep, true);
    assert.equal(enabledDeep.detail.opsPrepDeep, true);
    assert.equal(enabledDeep.detail.styleSigNewCalls, disabledDeep.detail.styleSigNewCalls, 'new 路径调用次数不变');
    assert.equal(enabledDeep.detail.styleSigNewBuilds, disabledDeep.detail.styleSigNewBuilds, 'new 路径对象解析计数与基线下口径一致');
    assert.ok((disabledDeep.detail.styleSigContentHits || 0) === 0, '开关关闭时不命中新内容缓存');
    assert.ok(enabledDeep.detail.styleSigContentHits >= 3, '重复 new 样式内容应命中内容候选缓存：' + enabledDeep.detail.styleSigContentHits);
    assert.equal(enabledDeep.detail.styleSigPairsTotal, disabledDeep.detail.styleSigPairsTotal, 'pairsTotal 既有口径不随缓存预热变化');
    assert.ok(enabledDeep.detail.styleSigPairsReused >= 6, '内容命中复用键对数：' + enabledDeep.detail.styleSigPairsReused);
    assert.ok((enabledDeep.detail.styleSigPairsEncoded || 0) < disabledDeep.detail.styleSigPairsTotal,
      '内容命中应减少实际编码键对数：encoded=' + enabledDeep.detail.styleSigPairsEncoded + ' baseline=' + disabledDeep.detail.styleSigPairsTotal);
    assert.equal(enabledDeep.detail.opsTotal, disabledDeep.detail.opsTotal, 'op 总数不变');
  } finally {
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('J3：new 样式签名内容缓存与原地 mutate 失效、JSON 转义及 extraKey 切片等价', () => {
  const baselineOf = (style) => styleSignature({ ...style }, {}, '');
  try {
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    const content = { J3Probe: 'value-"quoted"\\slash\nline\u0001', fontSize: '14px', opacity: 0.5 };
    const statsA = {};
    const sigA = styleSignature({ ...content }, statsA, 'new');
    const statsB = {};
    const sigB = styleSignature({ ...content }, statsB, 'new');
    assert.equal(sigB, sigA, '不同对象同内容 new 签名一致');
    assert.equal(sigB, baselineOf(content), '与基线签名逐字符一致');
    assert.ok(statsB.styleSigContentHits >= 1, '第二个不同对象应命中内容候选缓存');
    assert.equal(statsB.styleSigPairsEncoded || 0, 0, '内容命中不应重复编码键值对');
    assert.equal(statsB.styleSigPairsReused, Object.keys(content).length, '内容命中复用键对数');
    const reversed = {};
    for (const key of Object.keys(content).reverse()) reversed[key] = content[key];
    const statsOrder = {};
    assert.equal(styleSignature(reversed, statsOrder, 'new'), sigA, '不同键序同内容签名一致');
    assert.equal(statsOrder.styleSigPairsEncoded || 0, 0, '不同键序应命中内容缓存');
    assert.ok(statsOrder.styleSigContentHits >= 1);
    globalThis.__typoraDisableNewNodeStyleSigCache = true;
    const statsDisabled = {};
    const disabled1 = styleSignature({ ...content }, statsDisabled, 'new');
    const disabled2 = styleSignature({ ...content }, statsDisabled, 'new');
    assert.equal(disabled1, sigA);
    assert.equal(disabled2, sigA);
    assert.equal(statsDisabled.styleSigContentHits || 0, 0, '开关回退不应走新内容缓存');
    assert.equal(statsDisabled.styleSigPairsTotal, Object.keys(content).length * 2, '开关回退保持逐对象全量编码');
    delete globalThis.__typoraDisableNewNodeStyleSigCache;

    const obj = { color: 'red', 'q"k': 'x\\y', pad: 4 };
    const statsMut = {};
    const m1 = styleSignature(obj, statsMut, 'new');
    assert.equal(m1, baselineOf(obj));
    obj.color = 'blue';
    const m2 = styleSignature(obj, statsMut, 'new');
    assert.notEqual(m2, m1, '原地改值必须产生新签名');
    assert.equal(m2, baselineOf(obj), '改值后签名与基线一致');
    obj.color = 'red';
    assert.equal(styleSignature(obj, statsMut, 'new'), m1, '改回原值应回到原签名');
    delete obj.pad;
    obj.extra = '1px';
    const m3 = styleSignature(obj, statsMut, 'new');
    assert.equal(m3, baselineOf(obj), '增删键后签名与基线一致');
    assert.notEqual(m3, m1, '增删键必须使旧签名失效');
    obj.extra = undefined;
    const m4 = styleSignature(obj, statsMut, 'new');
    assert.equal(m4, baselineOf(obj), 'undefined 键过滤与基线一致');
    obj.pad = 8;
    obj.extra = '1px';
    assert.equal(styleSignature(obj, statsMut, 'new'), baselineOf(obj));

    const cases = [
      { z: 1, a: 'plain', 'q"k': 'quote"back\\slash' },
      { a: null, b: true, c: false, d: NaN, e: Infinity, f: -0, g: 1.25 },
      { s: 'line\nbreak\t\u0001', u: '\ud800', emoji: '😀' },
      { k: { toString() { return 'obj'; } }, arr: [1, 2] },
      { u: undefined, a: 2 },
      { 'a\u0001b': 'v', c: 1 },
      { a: 'v', b: 1 },
      {},
    ];
    for (const item of cases) {
      assert.equal(styleSignature({ ...item }, {}, 'new'), styleSignature({ ...item }, {}, ''), '转义/特殊值与基线签名逐字符一致');
    }

    const stEx = {};
    const ex1 = extraKeyPartsOf({ tag: 'div', firstLine: { style: { fontSize: '17px', letterSpacing: '0.1em' }, fontMetrics: null } }, stEx, 'new');
    const ex2 = extraKeyPartsOf({ tag: 'div', firstLine: { style: { fontSize: '17px', letterSpacing: '0.1em' }, fontMetrics: null } }, stEx, 'new');
    assert.equal(ex1.first, ex2.first, 'extraKey 切片签名一致');
    assert.ok(stEx.styleSigContentHits >= 1, 'extraKeyPartsOf new 切片共享样式内容缓存');
    assert.equal(ex1.first, styleSignature({ fontSize: '17px', letterSpacing: '0.1em' }, {}, '') + '/null', '切片与基线串一致');
  } finally {
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    resetGlobals();
  }
});
test('A1：__typoraDisableStyleSigLastHit 回退线性扫描且 wire 逐字节一致，last-hit 复用有牙', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled, deep) => {
    resetGlobals();
    if (disabled) globalThis.__typoraDisableStyleSigLastHit = true;
    else delete globalThis.__typoraDisableStyleSigLastHit;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    else delete globalThis.__typoraOpsPrepDeep;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: 'a1_hash_index' });
    const dup1 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A1DUP1'));
    const dup2 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A1DUP2'));
    const dup3 = el('div', { fontSize: '16px', lineHeight: '24px' }, [], textOf('A1DUP3'));
    tree.hud.children.push(dup1, dup2, dup3);
    const deltaReq = buildRequest(tree.body, VP, measureOptions);
    const detail = {};
    kernel.layoutDelta({ tree: 'a1_hash_index', viewport: VP, reset: false, remove: [], upsert: deltaReq.nodes }, detail);
    return { frames, detail };
  };
  try {
    const disabled = await run(true, false);
    const enabled = await run(false, false);
    const disabledDeep = await run(true, true);
    const enabledDeep = await run(false, true);
    const runs = [disabled, enabled, disabledDeep, enabledDeep];
    const labels = ['disabled', 'enabled', 'disabledDeep', 'enabledDeep'];
    for (let r = 0; r < runs.length; r += 1) {
      assert.equal(runs[r].frames.length, runs[0].frames.length, labels[r] + ' wire 帧数一致');
    }
    for (let f = 0; f < runs[0].frames.length; f += 1) {
      for (let r = 1; r < runs.length; r += 1) {
        assert.ok(runs[r].frames[f].input.equals(runs[0].frames[f].input), labels[r] + ' 输入帧 ' + f + ' 逐字节一致');
        assert.ok(runs[r].frames[f].output.equals(runs[0].frames[f].output), labels[r] + ' 输出帧 ' + f + ' 逐字节一致');
      }
    }
    assert.equal(disabled.detail.opsPrepDeep, undefined, 'deep off 不标记');
    assert.equal(disabledDeep.detail.opsPrepDeep, true);
    assert.equal(enabledDeep.detail.opsPrepDeep, true);
    assert.equal(disabledDeep.detail.styleSigLastHitChecks || 0, 0, '回退开关关闭 last-hit 复用');
    assert.equal(disabledDeep.detail.styleSigLastHitHits || 0, 0, '回退开关不产生 last-hit 命中');
    assert.ok(enabledDeep.detail.styleSigLastHitChecks > 0, '默认路径执行 last-hit 候选校验：' + enabledDeep.detail.styleSigLastHitChecks);
    assert.ok(enabledDeep.detail.styleSigLastHitHits <= enabledDeep.detail.styleSigLastHitChecks, 'last-hit 命中数不超过校验数');
    assert.equal(enabledDeep.detail.styleSigNewCalls, disabledDeep.detail.styleSigNewCalls, 'new 路径调用次数不变');
    assert.equal(enabledDeep.detail.styleSigNewBuilds, disabledDeep.detail.styleSigNewBuilds, 'new 路径解析计数口径不变');
    assert.equal(enabledDeep.detail.styleSigPairsTotal, disabledDeep.detail.styleSigPairsTotal, 'pairsTotal 口径不变');
    assert.equal(enabledDeep.detail.styleSigContentHits, disabledDeep.detail.styleSigContentHits, '内容命中次数与线性扫描一致');
    assert.equal(enabledDeep.detail.opsTotal, disabledDeep.detail.opsTotal, 'op 总数不变');
  } finally {
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('A2：__typoraDisableNewTextBundleBuildCache 回退 wire 逐字节一致，new 文本构建复用命中且精确校验不串扰', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled, deep) => {
    resetGlobals();
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    if (disabled) globalThis.__typoraDisableNewTextBundleBuildCache = true;
    else delete globalThis.__typoraDisableNewTextBundleBuildCache;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    else delete globalThis.__typoraOpsPrepDeep;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: 'a2_text_build' });
    const dup1 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A2DUP'));
    const dup2 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A2DUP'));
    const dup3 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A2DUP'));
    tree.hud.children.push(dup1, dup2, dup3);
    const deltaReq = buildRequest(tree.body, VP, measureOptions);
    const fmA = { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: null, primaryLineAscent: null };
    const fmB = { ...fmA, ascent: 18 };
    for (const node of deltaReq.nodes) {
      if (node.path === 'body/div[1]/div[3]') node.fontMetrics = { ...fmA };
      else if (node.path === 'body/div[1]/div[4]') node.fontMetrics = { ...fmA };
      else if (node.path === 'body/div[1]/div[5]') node.fontMetrics = { ...fmB };
    }
    const detail = {};
    kernel.layoutDelta({ tree: 'a2_text_build', viewport: VP, reset: false, remove: [], upsert: deltaReq.nodes }, detail);
    return { frames, detail };
  };
  try {
    const disabled = await run(true, false);
    const enabled = await run(false, false);
    const disabledDeep = await run(true, true);
    const enabledDeep = await run(false, true);
    const runs = [disabled, enabled, disabledDeep, enabledDeep];
    const labels = ['disabled', 'enabled', 'disabledDeep', 'enabledDeep'];
    for (let r = 0; r < runs.length; r += 1) {
      assert.equal(runs[r].frames.length, runs[0].frames.length, labels[r] + ' wire 帧数一致');
    }
    for (let f = 0; f < runs[0].frames.length; f += 1) {
      for (let r = 1; r < runs.length; r += 1) {
        assert.ok(runs[r].frames[f].input.equals(runs[0].frames[f].input), labels[r] + ' 输入帧 ' + f + ' 逐字节一致');
        assert.ok(runs[r].frames[f].output.equals(runs[0].frames[f].output), labels[r] + ' 输出帧 ' + f + ' 逐字节一致');
      }
    }
    assert.equal(disabled.detail.opsPrepDeep, undefined, 'deep off 不标记');
    assert.equal(disabledDeep.detail.opsPrepDeep, true);
    assert.equal(enabledDeep.detail.opsPrepDeep, true);
    assert.equal(disabledDeep.detail.newTextBuildCacheHits || 0, 0, '回退开关不命中文本构建缓存');
    assert.ok(enabledDeep.detail.newTextBuildCacheHits >= 1, '不同 new 节点相同文本应命中文本文本构建缓存：' + enabledDeep.detail.newTextBuildCacheHits);
    assert.equal(enabledDeep.detail.newTextBuildCalls, disabledDeep.detail.newTextBuildCalls, 'new 文本构建调用计数不变');
    assert.equal(enabledDeep.detail.textInlineEntriesBuilt, disabledDeep.detail.textInlineEntriesBuilt, 'inline 条目构建计数不变');
    assert.equal(enabledDeep.detail.internCalls, disabledDeep.detail.internCalls, 'intern 调用次数不变');
    assert.equal(enabledDeep.detail.internCreated, disabledDeep.detail.internCreated, 'intern 新建条目数不变');
    assert.equal(enabledDeep.detail.internTotalBytes, disabledDeep.detail.internTotalBytes, 'intern 总字节不变');
    assert.equal(enabledDeep.detail.internKeyChars, disabledDeep.detail.internKeyChars, 'intern key 字符数不变');
    assert.equal(enabledDeep.detail.opsTotal, disabledDeep.detail.opsTotal, 'op 总数不变');
  } finally {
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('A1/A2：J2/J3/A1/A2 回退开关全组合 wire 逐字节一致，新开关回退态计数有牙', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (mask) => {
    resetGlobals();
    const setSwitch = (name, on) => { if (on) globalThis[name] = true; else delete globalThis[name]; };
    setSwitch('__typoraDisableBundleEncodeReuse', (mask & 1) !== 0);
    setSwitch('__typoraDisableNewNodeStyleSigCache', (mask & 2) !== 0);
    setSwitch('__typoraDisableStyleSigLastHit', (mask & 4) !== 0);
    setSwitch('__typoraDisableNewTextBundleBuildCache', (mask & 8) !== 0);
    delete globalThis.__typoraOpsPrepDeep;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: 'a2_combo_matrix' });
    const dup1 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A2COMBO1'));
    const dup2 = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('A2COMBO1'));
    const dup3 = el('div', { fontSize: '16px', lineHeight: '24px' }, [], textOf('A2COMBO2'));
    tree.hud.children.push(dup1, dup2, dup3);
    const deltaReq = buildRequest(tree.body, VP, measureOptions);
    const detail = {};
    kernel.layoutDelta({ tree: 'a2_combo_matrix', viewport: VP, reset: false, remove: [], upsert: deltaReq.nodes }, detail);
    return { frames, detail };
  };
  try {
    const results = [];
    for (let mask = 0; mask < 16; mask += 1) results.push(await run(mask));
    const reference = results[0];
    for (let mask = 0; mask < 16; mask += 1) {
      const current = results[mask];
      assert.equal(current.frames.length, reference.frames.length, 'mask=' + mask + ' wire 帧数一致');
      for (let f = 0; f < reference.frames.length; f += 1) {
        assert.ok(current.frames[f].input.equals(reference.frames[f].input), 'mask=' + mask + ' 输入帧 ' + f + ' 逐字节一致');
        assert.ok(current.frames[f].output.equals(reference.frames[f].output), 'mask=' + mask + ' 输出帧 ' + f + ' 逐字节一致');
      }
      const detail = current.detail;
      const j2Disabled = (mask & 1) !== 0;
      const j3Disabled = (mask & 2) !== 0;
      const a1Disabled = (mask & 4) !== 0;
      const a2Disabled = (mask & 8) !== 0;
      assert.equal((detail.styleSigLastHitChecks || 0) > 0, !j3Disabled && !a1Disabled, 'mask=' + mask + ' 样式 last-hit 开关组合路径');
      assert.equal((detail.newTextBuildCacheHits || 0) > 0, !j2Disabled && !a2Disabled, 'mask=' + mask + ' 文本构建缓存开关组合路径');
      assert.equal(detail.newTextBuildCalls, reference.detail.newTextBuildCalls, 'mask=' + mask + ' new 文本构建计数一致');
      assert.equal(detail.internCalls, reference.detail.internCalls, 'mask=' + mask + ' internCalls 一致');
      assert.equal(detail.internCreated, reference.detail.internCreated, 'mask=' + mask + ' internCreated 一致');
      assert.equal(detail.styleSigNewCalls, reference.detail.styleSigNewCalls, 'mask=' + mask + ' styleSigNewCalls 一致');
      assert.equal(detail.opsTotal, reference.detail.opsTotal, 'mask=' + mask + ' opsTotal 一致');
    }
  } finally {
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    resetGlobals();
  }
});

test('E1：ByteWriter 预分配/复用/finishView 与 __typoraDisableByteWriterPrealloc 回退 wire 逐字节一致且确实生效', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled) => {
    resetGlobals();
    if (disabled) globalThis.__typoraDisableByteWriterPrealloc = true;
    else delete globalThis.__typoraDisableByteWriterPrealloc;
    delete globalThis.__typoraDisableByteWriterFastPath;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    let corruptNextDelta = true;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        if (corruptNextDelta && input[6] === 1) {
          corruptNextDelta = false;
          const view = new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen);
          view[6] = 2;
        }
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    const details = [];
    const d0 = {};
    details.push(d0);
    kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: 'e1_writer' }, d0);
    tree.labelText.text = 'RETRY';
    tree.labelText.textContent = 'RETRY';
    tree.num.style = { ...tree.num.style, marginTop: '6px' };
    const d1 = {};
    details.push(d1);
    kernel.layoutDelta({ tree: 'e1_writer', viewport: VP, reset: false, remove: [], upsert: buildRequest(tree.body, VP, measureOptions).nodes }, d1);
    const extra = el('div', { fontSize: '14px', lineHeight: '20px' }, [], textOf('E1X'));
    tree.hud.children.push(extra);
    tree.label.style = { ...tree.label.style, paddingLeft: '4px' };
    const d2 = {};
    details.push(d2);
    kernel.layoutDelta({ tree: 'e1_writer', viewport: VP, reset: false, remove: [], upsert: buildRequest(tree.body, VP, measureOptions).nodes }, d2);
    return { frames, details };
  };
  try {
    const disabled = await run(true);
    const enabled = await run(false);
    assert.equal(enabled.frames.length, disabled.frames.length, '帧数一致');
    assert.ok(enabled.frames.length >= 4, '包含初始 Full、失败 Delta + Full 自愈、后续 Delta');
    for (let index = 0; index < enabled.frames.length; index += 1) {
      assert.ok(enabled.frames[index].input.equals(disabled.frames[index].input), '输入帧 ' + index + ' 逐字节一致');
      assert.ok(enabled.frames[index].output.equals(disabled.frames[index].output), '输出帧 ' + index + ' 逐字节一致');
    }
    const sum = (details, field) => details.reduce((total, detail) => total + (Number(detail[field]) || 0), 0);
    assert.ok(sum(enabled.details, 'byteWriterNewCalls') >= 1, '启用时首次创建 per-tree writer');
    assert.ok(sum(enabled.details, 'byteWriterReuseCalls') >= 1, '启用时同 tree 后续帧复用 writer');
    assert.ok(sum(enabled.details, 'byteWriterViewFinishes') >= enabled.frames.length, '启用时帧编码走 finishView');
    assert.equal(sum(disabled.details, 'byteWriterNewCalls'), 0, '回退开关不预分配');
    assert.equal(sum(disabled.details, 'byteWriterReuseCalls'), 0, '回退开关不复用 writer');
    assert.equal(sum(disabled.details, 'byteWriterViewFinishes'), 0, '回退开关不走 finishView');
  } finally {
    delete globalThis.__typoraDisableByteWriterPrealloc;
    delete globalThis.__typoraDisableByteWriterFastPath;
    resetGlobals();
  }
});
test('E2：ByteWriter 快写开关 wire 逐字节一致，覆盖多字节 varint/UTF8/f64/f32 与 op 矩阵', async () => {
  const VP = { width: 390, height: 844 };
  const makeNodes = () => {
    const nodes = [{
      path: 'body', parent: null, tag: 'body', orderIndex: 0,
      style: { display: 'block', width: '390px', height: '844px', opacity: 0.5, myNum: 12345.6789, myBool: true, myNull: null, myText: '中文😀' },
      text: '' ,
    }];
    for (let i = 0; i < 140; i += 1) {
      nodes.push({
        path: 'body/div[' + (i + 1) + ']', parent: 'body', tag: i % 3 === 0 ? 'span' : 'div', orderIndex: i + 1,
        style: {
          display: 'block', width: (100 + (i % 17)) + 'px', height: '20px', fontSize: '14px', lineHeight: '20px',
          marginTop: (i % 5) + 'px', opacity: (i % 10) / 10, myBool: i % 2 === 0, myNull: null, myNum: i * 1.25,
          myText: '值-' + i + '-文😀-' + 'x'.repeat(i % 40),
          ['extra' + (i % 7)]: 'unicode-中文-😀-' + 'y'.repeat(150),
        },
        text: i % 4 === 0 ? '' : ('文本😀' + i + '-') .repeat(i % 3 === 0 ? 45 : 1),
        intrinsic: i % 11 === 0 ? [i * 0.3333333, -(i % 7) * 0.25] : undefined,
        firstLine: i % 13 === 0 ? { style: { fontSize: '16px', color: 'red' }, fontMetrics: { ascent: 12, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 12, lineBoxHeight: 20, primaryNormalLineHeight: 22, primaryLineAscent: 13 } } : undefined,
      });
    }
    return nodes;
  };
  const run = async (disabledFast) => {
    resetGlobals();
    if (disabledFast) globalThis.__typoraDisableByteWriterFastPath = true;
    else delete globalThis.__typoraDisableByteWriterFastPath;
    delete globalThis.__typoraDisableByteWriterPrealloc;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const details = [];
    const d0 = {};
    details.push(d0);
    kernel.layout({ tree: 'e2_writer', viewport: VP, nodes: makeNodes() }, d0);
    const next = makeNodes();
    next[1].style = { ...next[1].style, marginTop: '9px', extraX: '新值😀'.repeat(30) };
    next[2].text = 'changed-text😀'.repeat(20);
    next[3].orderIndex = 139;
    next.splice(4, 0, { path: 'body/div[200]', parent: 'body', tag: 'div', orderIndex: 5, style: { display: 'block', width: '55px', height: '10px', opacity: 0.25 }, text: 'inserted' });
    const d1 = {};
    details.push(d1);
    kernel.layoutDelta({ tree: 'e2_writer', viewport: VP, reset: false, remove: [], upsert: next }, d1);
    const reduced = next.filter((node) => node.path !== 'body/div[5]' && node.path !== 'body/div[6]');
    for (const node of reduced) if (node.path === 'body/div[1]') node.style = { ...node.style, opacity: 0.75, myNum: -98765.4321 };
    const d2 = {};
    details.push(d2);
    kernel.layoutDelta({ tree: 'e2_writer', viewport: VP, reset: false, remove: ['body/div[5]', 'body/div[6]'], upsert: reduced }, d2);
    const d3 = {};
    details.push(d3);
    kernel.layoutDelta({ tree: 'e2_writer', viewport: { width: 400, height: 844 }, reset: false, remove: [], upsert: reduced }, d3);
    return { frames, details };
  };
  try {
    const disabled = await run(true);
    const enabled = await run(false);
    assert.equal(enabled.frames.length, disabled.frames.length, '帧数一致');
    assert.ok(enabled.frames.length >= 4);
    for (let index = 0; index < enabled.frames.length; index += 1) {
      assert.ok(enabled.frames[index].input.equals(disabled.frames[index].input), 'E2 输入帧 ' + index + ' 逐字节一致');
      assert.ok(enabled.frames[index].output.equals(disabled.frames[index].output), 'E2 输出帧 ' + index + ' 逐字节一致');
    }
    const sum = (details, field) => details.reduce((total, detail) => total + (Number(detail[field]) || 0), 0);
    assert.ok(sum(enabled.details, 'byteWriterFastPathFinishes') >= enabled.frames.length, '快写路径确实执行');
    assert.equal(sum(disabled.details, 'byteWriterFastPathFinishes'), 0, '回退开关禁用快写');
  } finally {
    delete globalThis.__typoraDisableByteWriterFastPath;
    delete globalThis.__typoraDisableByteWriterPrealloc;
    resetGlobals();
  }
});
test('E3：StyleRecord 编码元数据缓存开关 wire 逐字节一致，命中/原地 mutate 失效/typed 与 legacy 等价', async () => {
  const VP = { width: 390, height: 844 };
  const styleBase = { display: 'block', width: '200px', height: '40px', fontSize: '14px', lineHeight: '20px', color: 'red', extraKey: 'v1' };
  const nodeOf = (style) => [{ path: 'body', parent: null, tag: 'body', orderIndex: 0, style, text: '' }];
  const makeKernel = async ({ disableCache, disableTyped }) => {
    resetGlobals();
    if (disableCache) globalThis.__typoraDisableStyleEncodeCache = true;
    else delete globalThis.__typoraDisableStyleEncodeCache;
    if (disableTyped) globalThis.__typoraDisableTypedCompiledStyle = true;
    else delete globalThis.__typoraDisableTypedCompiledStyle;
    delete globalThis.__typoraDisableByteWriterPrealloc;
    delete globalThis.__typoraDisableByteWriterFastPath;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    return { kernel, frames };
  };
  const runTwoFrames = async (opts) => {
    const { kernel, frames } = await makeKernel(opts);
    const style = { ...styleBase };
    const d0 = {};
    kernel.layout({ tree: 'e3_a', viewport: VP, nodes: nodeOf(style) }, d0);
    const d1 = {};
    kernel.layout({ tree: 'e3_b', viewport: VP, nodes: nodeOf(style) }, d1);
    return { frames, details: [d0, d1] };
  };
  try {
    for (const disableTyped of [false, true]) {
      const disabled = await runTwoFrames({ disableCache: true, disableTyped });
      const enabled = await runTwoFrames({ disableCache: false, disableTyped });
      assert.equal(enabled.frames.length, 2);
      for (let index = 0; index < 2; index += 1) {
        assert.ok(enabled.frames[index].input.equals(disabled.frames[index].input), 'E3 typed=' + !disableTyped + ' 输入帧 ' + index + ' 逐字节一致');
        assert.ok(enabled.frames[index].output.equals(disabled.frames[index].output), 'E3 typed=' + !disableTyped + ' 输出帧 ' + index + ' 逐字节一致');
      }
      assert.equal((disabled.details[0].styleEncodeMetaHits || 0) + (disabled.details[1].styleEncodeMetaHits || 0), 0, '关闭时禁用元数据缓存');
      assert.ok((enabled.details[0].styleEncodeMetaHits || 0) + (enabled.details[1].styleEncodeMetaHits || 0) >= 1, '同 style 对象重复编码命中元数据缓存');
      assert.ok((enabled.details[0].styleEncodeMetaBuilds || 0) + (enabled.details[1].styleEncodeMetaBuilds || 0) >= 1, '元数据构建计数');
    }

    // 原地 mutate（改值/字体串/增删键）必须失效重建，结果与全新对象基准逐字节一致
    const mutatedKernel = await makeKernel({ disableCache: false, disableTyped: false });
    const liveStyle = { ...styleBase };
    const dm0 = {};
    mutatedKernel.kernel.layout({ tree: 'e3_pre', viewport: VP, nodes: nodeOf(liveStyle) }, dm0);
    liveStyle.color = 'blue';
    liveStyle.fontSize = '18px';
    liveStyle.marginTop = '7px';
    delete liveStyle.extraKey;
    const dm1 = {};
    mutatedKernel.kernel.layout({ tree: 'e3_mut', viewport: VP, nodes: nodeOf(liveStyle) }, dm1);
    assert.ok((dm1.styleEncodeMetaMisses || 0) >= 1, '原地 mutate 必须使旧元数据失效并重建');
    const freshStyle = { ...liveStyle };
    const reference = await makeKernel({ disableCache: true, disableTyped: false });
    const dref0 = {};
    reference.kernel.layout({ tree: 'e3_ref_pre', viewport: VP, nodes: nodeOf({ ...styleBase }) }, dref0);
    const dref1 = {};
    reference.kernel.layout({ tree: 'e3_mut', viewport: VP, nodes: nodeOf(freshStyle) }, dref1);
    assert.equal(mutatedKernel.frames.length, 2);
    assert.equal(reference.frames.length, 2);
    assert.ok(mutatedKernel.frames[1].input.equals(reference.frames[1].input), 'mutate 后输入帧与全新对象基准逐字节一致');
    assert.ok(mutatedKernel.frames[1].output.equals(reference.frames[1].output), 'mutate 后输出帧与全新对象基准逐字节一致');
  } finally {
    delete globalThis.__typoraDisableStyleEncodeCache;
    delete globalThis.__typoraDisableTypedCompiledStyle;
    delete globalThis.__typoraDisableByteWriterPrealloc;
    delete globalThis.__typoraDisableByteWriterFastPath;
    resetGlobals();
  }
});
test('E1+E2+E3 开关组合 x deep on/off：随机 op 矩阵捕获帧 wire 逐字节对拍', async () => {
  const VP_BASE = { width: 390, height: 844 };
  const VP_NEXT = { width: 420, height: 844 };
  const textPool = ['SCORE', '文本😀长-0123456789', 'x'.repeat(140), '空', 'LINE-😀-中文', ''];
  const stylePatches = [
    { marginTop: '3px', paddingLeft: '2px' },
    { color: 'rgb(240, 10, 20)', opacity: '0.6' },
    { fontSize: '17px', lineHeight: '23px', letterSpacing: '0.5px' },
    { marginLeft: '5px', paddingTop: '1px', display: 'block' },
  ];
  const steps = [
    { kind: 'text', target: 'label', text: textPool[1] },
    { kind: 'style', target: 'num', patch: stylePatches[0] },
    { kind: 'add', index: 0, text: 'ADD0😀', style: { fontSize: '13px', lineHeight: '18px', color: 'green' } },
    { kind: 'style', target: 'label', patch: stylePatches[1] },
    { kind: 'resize', viewport: VP_NEXT },
    { kind: 'text', target: 'num', text: textPool[2] },
    { kind: 'add', index: 1, text: '', style: { fontSize: '15px', lineHeight: '20px', color: 'purple' } },
    { kind: 'reorder' },
    { kind: 'reset' },
    { kind: 'style', target: 'num', patch: stylePatches[2] },
    { kind: 'text', target: 'label', text: textPool[4] },
  ];
  const buildTree = () => {
    const tree = buildHudTree();
    for (let index = 0; index < 6; index += 1) {
      const item = el('div', { fontSize: (12 + (index % 4)) + 'px', lineHeight: '20px', color: index % 2 ? 'red' : 'blue', padding: '2px' }, [], textOf('R' + index));
      tree.hud.children.push(item);
    }
    return tree;
  };
  const applyStep = (tree, step) => {
    if (step.kind === 'text') {
      const node = step.target === 'label' ? tree.labelText : tree.numText;
      node.text = step.text;
      node.textContent = step.text;
    } else if (step.kind === 'style') {
      const node = step.target === 'label' ? tree.label : tree.num;
      node.style = { ...node.style, ...step.patch };
    } else if (step.kind === 'add') {
      const item = el('div', step.style, [], textOf(step.text));
      if (step.index === 0) tree.hud.children.unshift(item);
      else tree.hud.children.push(item);
    } else if (step.kind === 'reorder') {
      tree.hud.children.reverse();
    }
  };
  const run = async (mask, deep) => {
    resetGlobals();
    if (mask & 1) globalThis.__typoraDisableByteWriterPrealloc = true; else delete globalThis.__typoraDisableByteWriterPrealloc;
    if (mask & 2) globalThis.__typoraDisableByteWriterFastPath = true; else delete globalThis.__typoraDisableByteWriterFastPath;
    if (mask & 4) globalThis.__typoraDisableStyleEncodeCache = true; else delete globalThis.__typoraDisableStyleEncodeCache;
    if (deep) globalThis.__typoraOpsPrepDeep = true; else delete globalThis.__typoraOpsPrepDeep;
    delete globalThis.__typoraDisableTypedCompiledStyle;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP_BASE), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildTree();
    let viewport = VP_BASE;
    const d0 = {};
    kernel.layout({ ...buildRequest(tree.body, viewport, measureOptions), tree: 'e_matrix' }, d0);
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      if (step.kind === 'resize') viewport = step.viewport;
      else if (step.kind !== 'reset') applyStep(tree, step);
      const request = buildRequest(tree.body, viewport, measureOptions);
      const detail = {};
      if (step.kind === 'reset') {
        kernel.layoutDelta({ tree: 'e_matrix', viewport, reset: true, remove: [], upsert: request.nodes }, detail);
      } else {
        kernel.layoutDelta({ tree: 'e_matrix', viewport, reset: false, remove: [], upsert: request.nodes }, detail);
      }
    }
    return { frames };
  };
  try {
    const reference = await run(0, false);
    assert.ok(reference.frames.length >= 8, '捕获多帧 Full/Delta/Reset');
    for (let mask = 0; mask < 8; mask += 1) {
      for (const deep of [false, true]) {
        if (mask === 0 && deep === false) continue;
        const got = await run(mask, deep);
        const label = 'mask=' + mask + ' deep=' + deep;
        assert.equal(got.frames.length, reference.frames.length, label + ' 帧数一致');
        for (let index = 0; index < reference.frames.length; index += 1) {
          assert.ok(got.frames[index].input.equals(reference.frames[index].input), label + ' 输入帧 ' + index + ' 逐字节一致');
          assert.ok(got.frames[index].output.equals(reference.frames[index].output), label + ' 输出帧 ' + index + ' 逐字节一致');
        }
      }
    }
  } finally {
    delete globalThis.__typoraDisableByteWriterPrealloc;
    delete globalThis.__typoraDisableByteWriterFastPath;
    delete globalThis.__typoraDisableStyleEncodeCache;
    delete globalThis.__typoraDisableTypedCompiledStyle;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

function stagevOutputCorruptor(apiRef, mode) {
  const state = { armed: false, tampered: 0 };
  const wrapped = {
    memory: apiRef.memory,
    alloc: (...args) => apiRef.alloc(...args),
    result_ptr: () => apiRef.result_ptr(),
    kernel_step: (pointer, length) => {
      const out = apiRef.kernel_step(pointer, length);
      if (!state.armed) return out;
      const view = new Uint8Array(apiRef.memory.buffer, apiRef.result_ptr(), out);
      const full = (view[11] & 1) === 1;
      if (view[6] !== 0 || full !== (mode === 'full')) return out;
      let pos = 12; // magic4 + version2 + status1 + frameId4 + flags1
      const readVarint = () => {
        let value = 0;
        let shift = 0;
        while (pos < view.length) {
          const byte = view[pos++];
          value |= (byte & 0x7F) << shift;
          if ((byte & 0x80) === 0) break;
          shift += 7;
        }
        return value >>> 0;
      };
      for (let index = 0; index < 8; index += 1) readVarint(); // stats
      if (!full) {
        const removedCount = readVarint();
        for (let index = 0; index < removedCount; index += 1) readVarint();
      }
      const boxCount = readVarint();
      if (boxCount > 0 && view[pos] < 0x80) {
        view[pos] = 0; // 首个 box / changed box NodeId 改为未知 id 0（等长单字节）
        state.armed = false;
        state.tampered += 1;
      }
      return out;
    },
  };
  return { wrapped, state };
}

function stagevStatusCorruptor(apiRef) {
  const state = { armed: false };
  const wrapped = {
    memory: apiRef.memory,
    alloc: (...args) => apiRef.alloc(...args),
    result_ptr: () => apiRef.result_ptr(),
    kernel_step: (pointer, length) => {
      const out = apiRef.kernel_step(pointer, length);
      if (state.armed) {
        const view = new Uint8Array(apiRef.memory.buffer, apiRef.result_ptr(), out);
        if (view[6] === 0) view[6] = 2;
      }
      return out;
    },
  };
  return { wrapped, state };
}

test('Stage V R5 直断言：篡改稀疏 Delta 首个 changed box id 抛 V2_DECODE_INVARIANT，且 structured 错误不落 fallbackCount', () => {
  resetGlobals();
  const viewport = { width: 800, height: 600 };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    const corruptor = stagevOutputCorruptor(api, 'delta');
    const kernel = createWasmKernel(corruptor.wrapped);
    const tree = buildHudTree();
    const initial = buildRequest(tree.body, viewport, measureOptions);
    const first = kernel.layout({ ...initial, tree: 'stagev_delta_changed_box' });
    assert.ok(first && Array.isArray(first.nodes), '初始 Full 正常');
    tree.num.style = { ...tree.num.style, marginTop: '12px' };
    const next = buildRequest(tree.body, viewport, measureOptions);
    corruptor.state.armed = true;
    const detail = {};
    let returned = false;
    let caught = null;
    try {
      kernel.layoutDelta({
        tree: 'stagev_delta_changed_box', viewport, reset: false, remove: [], upsert: next.nodes,
      }, detail);
      returned = true;
    } catch (error) { caught = error; }
    assert.equal(corruptor.state.tampered, 1, '必须真实篡改首个 changed box id');
    assert.equal(returned, false, '损坏帧不得返回旧响应');
    assert.ok(caught, '损坏 changed box id 必须抛结构化错误');
    assert.equal(caught.kind, 'decode_invariant');
    assert.equal(caught.code, 'V2_DECODE_INVARIANT');
    assert.equal(caught.needsFullRebuild, true);
    assert.equal(detail.decodeErrors, 1);
    assert.equal(typeof detail.materializeMs, 'number', '错误帧也须记录 materializeMs');
    assert.equal(detail.fallbackCount, undefined, 'structured 错误不写 fallbackCount');
    assert.equal(warnings.length, 0, 'structured 错误不得走 logStepFailure');
  } finally {
    console.warn = originalWarn;
    resetGlobals();
  }
});

test('Stage V R5 结构化错误对照：Full/Delta 的 needsFullRebuild 不写 fallbackCount，普通错误才写 detail.fallbackCount 并 warn', () => {
  resetGlobals();
  const viewport = { width: 800, height: 600 };
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  try {
    // ① Full 路径 decode 不变量：layout() catch 必须原样上抛，不累加 fallbackCount、不报 step failure。
    const fullCorruptor = stagevOutputCorruptor(api, 'full');
    const fullKernel = createWasmKernel(fullCorruptor.wrapped);
    const fullTree = buildHudTree();
    const fullRequest = buildRequest(fullTree.body, viewport, measureOptions);
    fullCorruptor.state.armed = true;
    const fullDetail = {};
    let fullReturned = false;
    let fullCaught = null;
    try {
      fullKernel.layout({ ...fullRequest, tree: 'stagev_structured_full' }, fullDetail);
      fullReturned = true;
    } catch (error) { fullCaught = error; }
    assert.equal(fullCorruptor.state.tampered, 1, 'Full 首个 box id 篡改生效');
    assert.equal(fullReturned, false);
    assert.equal(fullCaught && fullCaught.kind, 'decode_invariant');
    assert.equal(fullCaught && fullCaught.code, 'V2_DECODE_INVARIANT');
    assert.equal(fullCaught && fullCaught.needsFullRebuild, true);
    assert.equal(fullDetail.fallbackCount, undefined);
    assert.equal(warnings.length, 0, 'Full structured 错误不得 warn');

    // ② Delta 路径 decode 不变量：layoutDelta() catch 同样不得累加 fallbackCount。
    const deltaCorruptor = stagevOutputCorruptor(api, 'delta');
    const deltaKernel = createWasmKernel(deltaCorruptor.wrapped);
    const deltaTree = buildHudTree();
    const deltaInitial = buildRequest(deltaTree.body, viewport, measureOptions);
    deltaKernel.layout({ ...deltaInitial, tree: 'stagev_structured_delta' });
    deltaTree.num.style = { ...deltaTree.num.style, marginTop: '12px' };
    const deltaNext = buildRequest(deltaTree.body, viewport, measureOptions);
    deltaCorruptor.state.armed = true;
    const deltaDetail = {};
    let deltaReturned = false;
    let deltaCaught = null;
    try {
      deltaKernel.layoutDelta({
        tree: 'stagev_structured_delta', viewport, reset: false, remove: [], upsert: deltaNext.nodes,
      }, deltaDetail);
      deltaReturned = true;
    } catch (error) { deltaCaught = error; }
    assert.equal(deltaCorruptor.state.tampered, 1, 'Delta 首个 changed box id 篡改生效');
    assert.equal(deltaReturned, false);
    assert.equal(deltaCaught && deltaCaught.kind, 'decode_invariant');
    assert.equal(deltaCaught && deltaCaught.code, 'V2_DECODE_INVARIANT');
    assert.equal(deltaCaught && deltaCaught.needsFullRebuild, true);
    assert.equal(deltaDetail.fallbackCount, undefined);
    assert.equal(warnings.length, 0, 'Delta structured 错误不得 warn');

    // ③ 对照：非 needsFullRebuild 的普通 transport 错误才计入 fallbackCount 并 warn 一次。
    const plainKernel = createWasmKernel({
      memory: api.memory,
      alloc: (...args) => api.alloc(...args),
      result_ptr: () => api.result_ptr(),
      kernel_step: () => { throw new Error('stagev transport down'); },
    });
    const plainTree = buildHudTree();
    const plainRequest = buildRequest(plainTree.body, viewport, measureOptions);
    const plainDetail = {};
    let plainReturned = false;
    let plainCaught = null;
    try {
      plainKernel.layout({ ...plainRequest, tree: 'stagev_structured_plain' }, plainDetail);
      plainReturned = true;
    } catch (error) { plainCaught = error; }
    assert.equal(plainReturned, false);
    assert.equal(plainCaught && plainCaught.message, 'stagev transport down');
    assert.equal(plainCaught && plainCaught.needsFullRebuild, undefined);
    assert.equal(plainDetail.fallbackCount, 1);
    assert.equal(warnings.length, 1, '普通错误 warn 一次');
    assert.ok(warnings[0].includes('kernel step failure'), 'warn 文案应为 step failure');
  } finally {
    console.warn = originalWarn;
    resetGlobals();
  }
});

test('Stage V R5 状态错误码直断言：Delta 与同帧 Full 重试均 status=2 抛 V2_STATE_INVARIANT', () => {
  resetGlobals();
  const viewport = { width: 800, height: 600 };
  try {
    const corruptor = stagevStatusCorruptor(api);
    const kernel = createWasmKernel(corruptor.wrapped);
    const tree = buildHudTree();
    const initial = buildRequest(tree.body, viewport, measureOptions);
    kernel.layout({ ...initial, tree: 'stagev_state_delta' });
    tree.num.style = { ...tree.num.style, marginTop: '12px' };
    const next = buildRequest(tree.body, viewport, measureOptions);
    corruptor.state.armed = true;
    let returned = false;
    let caught = null;
    try {
      kernel.layoutDelta({
        tree: 'stagev_state_delta', viewport, reset: false, remove: [], upsert: next.nodes,
      });
      returned = true;
    } catch (error) { caught = error; }
    assert.equal(returned, false, '持续 status=2 不得返回响应');
    assert.ok(caught, '必须抛结构化错误');
    assert.equal(caught.kind, 'state_invariant');
    assert.equal(caught.code, 'V2_STATE_INVARIANT');
    assert.equal(caught.needsFullRebuild, true);
  } finally {
    resetGlobals();
  }
});

test('Stage V 守卫：JS typed style schema rev 与 Rust 双端口径一致', () => {
  assert.equal(STYLE_SCHEMA_REV, 2, 'STYLE_SCHEMA_REV 与 Rust v2::STYLE_SCHEMA_REV/TEMPLATE_STYLE_SCHEMA_REV 同步');
});

describe('StageV V3a 布局开关矩阵', () => {
  const SEVEN_SWITCHES = [
    ['J2', '__typoraDisableBundleEncodeReuse', 1],
    ['J3', '__typoraDisableNewNodeStyleSigCache', 2],
    ['A1', '__typoraDisableStyleSigLastHit', 4],
    ['A2', '__typoraDisableNewTextBundleBuildCache', 8],
    ['E1', '__typoraDisableByteWriterPrealloc', 16],
    ['E2', '__typoraDisableByteWriterFastPath', 32],
    ['E3', '__typoraDisableStyleEncodeCache', 64],
  ];
  const V3A_VP_BASE = { width: 390, height: 844 };
  const V3A_VP_NEXT = { width: 420, height: 844 };
  const V3A_STEPS = [
    { kind: 'text', target: 'label', text: '文本😀长-0123456789' },
    { kind: 'style', target: 'num', patch: { marginTop: '3px', paddingLeft: '2px' } },
    { kind: 'add', index: 0, text: 'ADD0😀', style: { fontSize: '13px', lineHeight: '18px', color: 'green' } },
    { kind: 'style', target: 'label', patch: { color: 'rgb(240, 10, 20)', opacity: '0.6' } },
    { kind: 'resize', viewport: V3A_VP_NEXT },
    { kind: 'text', target: 'num', text: 'x'.repeat(140) },
    { kind: 'add', index: 1, text: '', style: { fontSize: '15px', lineHeight: '20px', color: 'purple' } },
    { kind: 'reorder' },
    { kind: 'reset' },
    { kind: 'style', target: 'num', patch: { fontSize: '17px', lineHeight: '23px', letterSpacing: '0.5px' } },
    { kind: 'text', target: 'label', text: 'LINE-😀-中文' },
  ];
  function clearSevenSwitches() {
    for (const [, name] of SEVEN_SWITCHES) delete globalThis[name];
  }
  function setSevenSwitches(mask) {
    for (const [, name, bit] of SEVEN_SWITCHES) {
      if (mask & bit) globalThis[name] = true;
      else delete globalThis[name];
    }
  }
  function buildV3aMatrixTree() {
    const tree = buildHudTree();
    for (let index = 0; index < 6; index += 1) {
      const item = el('div', { fontSize: (12 + (index % 4)) + 'px', lineHeight: '20px', color: index % 2 ? 'red' : 'blue', padding: '2px' }, [], textOf('DUP' + (index % 2)));
      tree.hud.children.push(item);
    }
    return tree;
  }
  function applyV3aStep(tree, step) {
    if (step.kind === 'text') {
      const node = step.target === 'label' ? tree.labelText : tree.numText;
      node.text = step.text;
      node.textContent = step.text;
    } else if (step.kind === 'style') {
      const node = step.target === 'label' ? tree.label : tree.num;
      node.style = { ...node.style, ...step.patch };
    } else if (step.kind === 'add') {
      const item = el('div', step.style, [], textOf(step.text));
      if (step.index === 0) tree.hud.children.unshift(item);
      else if (step.index === 1) tree.hud.children.splice(1, 0, item);
      else tree.hud.children.push(item);
    } else if (step.kind === 'reorder') {
      tree.hud.children.reverse();
    }
  }
  async function runV3aMask(mask) {
    resetGlobals();
    setSevenSwitches(mask);
    globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(V3A_VP_BASE), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildV3aMatrixTree();
    let viewport = V3A_VP_BASE;
    const details = [];
    const d0 = {};
    details.push(d0);
    kernel.layout({ ...buildRequest(tree.body, viewport, measureOptions), tree: 'v3a_matrix' }, d0);
    for (const step of V3A_STEPS) {
      if (step.kind === 'resize') viewport = step.viewport;
      else if (step.kind !== 'reset') applyV3aStep(tree, step);
      const request = buildRequest(tree.body, viewport, measureOptions);
      const detail = {};
      details.push(detail);
      if (step.kind === 'reset') kernel.layoutDelta({ tree: 'v3a_matrix', viewport, reset: true, remove: [], upsert: request.nodes }, detail);
      else kernel.layoutDelta({ tree: 'v3a_matrix', viewport, reset: false, remove: [], upsert: request.nodes }, detail);
    }
    const aggregate = {};
    for (const detail of details) {
      for (const [key, value] of Object.entries(detail)) {
        if (typeof value === 'number' && !key.endsWith('Ms')) aggregate[key] = (aggregate[key] || 0) + value;
      }
    }
    return { frames, aggregate };
  }
  function wireDigest(frames) {
    const inputHash = createHash('sha256');
    const outputHash = createHash('sha256');
    let inputBytes = 0;
    let outputBytes = 0;
    for (const frame of frames) {
      inputHash.update(frame.input);
      outputHash.update(frame.output);
      inputBytes += frame.input.length;
      outputBytes += frame.output.length;
    }
    return {
      frameCount: frames.length,
      inputBytes,
      outputBytes,
      inputSha256: inputHash.digest('hex'),
      outputSha256: outputHash.digest('hex'),
    };
  }
  test('七开关逐一与 128 全组合：wire 逐字节一致且关态计数回基线口径', async () => {
    try {
      const results = [];
      for (let mask = 0; mask < 128; mask += 1) results.push(await runV3aMask(mask));
      const reference = results[0];
      const allOff = results[127];
      const referenceAggregate = reference.aggregate;
      const allOffAggregate = allOff.aggregate;
      assert.equal(reference.frames.length, 12, '矩阵固定 12 帧');
      const mismatches = [];
      const groups = [];
      const invariantKeys = ['opsTotal', 'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars', 'newTextBuildCalls', 'textInlineEntriesBuilt', 'styleSigCalls', 'styleSigNewCalls', 'prepareNodePayloadCalls'];
      for (let mask = 0; mask < 128; mask += 1) {
        const current = results[mask];
        const aggregate = current.aggregate;
        const label = 'mask=' + mask;
        assert.equal(current.frames.length, reference.frames.length, label + ' 帧数一致');
        for (let index = 0; index < reference.frames.length; index += 1) {
          const sameInput = current.frames[index].input.equals(reference.frames[index].input);
          const sameOutput = current.frames[index].output.equals(reference.frames[index].output);
          if (!sameInput || !sameOutput) {
            mismatches.push({ mask, frame: index, input: sameInput, output: sameOutput });
            assert.fail(label + ' wire 帧 ' + index + ' 与全开基线不一致');
          }
        }
        for (const key of invariantKeys) {
          assert.equal(aggregate[key] || 0, referenceAggregate[key] || 0, label + ' ' + key + ' 计数口径一致');
        }
        const j2Disabled = (mask & 1) !== 0;
        const j3Disabled = (mask & 2) !== 0;
        const a1Disabled = (mask & 4) !== 0;
        const a2Disabled = (mask & 8) !== 0;
        const e1Disabled = (mask & 16) !== 0;
        const e2Disabled = (mask & 32) !== 0;
        const e3Disabled = (mask & 64) !== 0;
        assert.equal((aggregate.styleSigLastHitChecks || 0) > 0, !j3Disabled && !a1Disabled, label + ' A1/J3 last-hit 路径');
        assert.equal((aggregate.styleSigLastHitHits || 0) > 0, !j3Disabled && !a1Disabled, label + ' A1 last-hit 命中牙');
        assert.equal((aggregate.newTextBuildCacheHits || 0) > 0, !j2Disabled && !a2Disabled, label + ' A2/J2 文本构建缓存路径');
        if (j2Disabled) {
          assert.equal(aggregate.newTextBuildCacheHits || 0, 0, label + ' J2 关态无文本构建缓存命中');
          assert.equal(aggregate.opsPrepInternEncodeCalls || 0, allOffAggregate.opsPrepInternEncodeCalls || 0, label + ' J2 关态 encode 调用回基线');
          assert.equal(aggregate.opsPrepInternEncodeBytes || 0, allOffAggregate.opsPrepInternEncodeBytes || 0, label + ' J2 关态 encode 字节回基线');
        } else {
          assert.ok((aggregate.opsPrepInternEncodeCalls || 0) < (aggregate.internCalls || 1), label + ' J2 开态复用减少 encode 调用');
        }
        if (j3Disabled) {
          assert.equal(aggregate.styleSigContentHits || 0, 0, label + ' J3 关态无内容缓存命中');
          assert.equal(aggregate.styleSigPairsEncoded || 0, 0, label + ' J3 关态无 pairsEncoded');
          assert.equal(aggregate.styleSigPairsReused || 0, 0, label + ' J3 关态无 pairsReused');
          assert.equal(aggregate.styleSigPairsTotal || 0, allOffAggregate.styleSigPairsTotal || 0, label + ' J3 关态 pairsTotal 回基线');
          assert.equal(aggregate.styleSigNewBuilds || 0, allOffAggregate.styleSigNewBuilds || 0, label + ' J3 关态 newBuilds 回基线');
        } else {
          assert.ok((aggregate.styleSigContentHits || 0) > 0, label + ' J3 开态内容缓存有命中');
          assert.ok((aggregate.styleSigNewBuilds || 0) > 0, label + ' J3 开态 new 构建计数有牙');
        }
        if (a2Disabled) assert.equal(aggregate.newTextBuildCacheHits || 0, 0, label + ' A2 关态无构建缓存命中');
        if (a1Disabled) assert.equal(aggregate.styleSigLastHitChecks || 0, 0, label + ' A1 关态无 last-hit 校验');
        if (e1Disabled) {
          assert.equal(aggregate.byteWriterNewCalls || 0, 0, label + ' E1 关态不预分配');
          assert.equal(aggregate.byteWriterReuseCalls || 0, 0, label + ' E1 关态不复用 writer');
          assert.equal(aggregate.byteWriterViewFinishes || 0, 0, label + ' E1 关态不走 finishView');
        } else {
          assert.ok((aggregate.byteWriterNewCalls || 0) >= 1, label + ' E1 开态创建 writer');
          assert.ok((aggregate.byteWriterReuseCalls || 0) >= 1, label + ' E1 开态复用 writer');
          assert.ok((aggregate.byteWriterViewFinishes || 0) >= reference.frames.length, label + ' E1 开态 finishView');
        }
        if (e2Disabled) assert.equal(aggregate.byteWriterFastPathFinishes || 0, 0, label + ' E2 关态无快写 finish');
        else assert.ok((aggregate.byteWriterFastPathFinishes || 0) > 0, label + ' E2 开态快写 finish 有牙');
        if (e3Disabled) {
          assert.equal(aggregate.styleEncodeMetaHits || 0, 0, label + ' E3 关态无元数据命中');
          assert.equal(aggregate.styleEncodeMetaMisses || 0, 0, label + ' E3 关态无元数据 miss');
          assert.equal(aggregate.styleEncodeMetaBuilds || 0, 0, label + ' E3 关态无元数据构建');
        } else {
          assert.ok(((aggregate.styleEncodeMetaHits || 0) + (aggregate.styleEncodeMetaMisses || 0)) > 0, label + ' E3 开态元数据缓存有牙');
        }
        groups.push({
          mask,
          disabled: SEVEN_SWITCHES.filter(([, , bit]) => (mask & bit) !== 0).map(([name]) => name),
          wireMatched: true,
          wire: wireDigest(current.frames),
          counters: aggregate,
        });
      }
      assert.deepEqual(mismatches, [], 'wire 不一致项须为 0');
      assert.equal(groups.length, 128, '矩阵覆盖 128 组');
      assert.equal(groups.filter((group) => group.disabled.length === 1).length, 7, '含 7 个单开关关态组');
      assert.equal(groups[127].disabled.length, 7, '含全关态组');
      const evidenceDir = path.join(rootDir, 'out', 'stagev-v3a');
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(path.join(evidenceDir, 'wire-matrix.json'), JSON.stringify({
        tool: 'stagev-v3a-layout-matrix',
        baseline: '8ec4d830b3d89edb0840f4d1ff702e892490d3c9',
        switches: SEVEN_SWITCHES.map(([name, globalName, bit]) => ({ name, globalName, bit })),
        groups: 128,
        singleOffMasks: [1, 2, 4, 8, 16, 32, 64],
        allOffMask: 127,
        mismatches,
        results: groups,
      }, null, 2) + '\n');
    } finally {
      clearSevenSwitches();
      delete globalThis.__typoraOpsPrepDeep;
      resetGlobals();
    }
  });

  test('template DISABLE 路径复核：hits/misses 恒 0 且模板快照保留', async () => {
    resetGlobals();
    const prevDisable = globalThis.__typoraDisableTemplateCache;
    delete globalThis.__typoraDisableTemplateCache;
    try {
      const VP = { width: 480, height: 600 };
      const labelText = textOf('AB');
      const label = el('div', { display: 'block', fontSize: '15px', lineHeight: '20px' }, [], labelText);
      const card = el('div', {
        display: 'block', overflow: 'hidden', boxSizing: 'border-box', width: '240px',
        margin: '4px', padding: '4px', borderWidth: '1px', borderStyle: 'solid', fontSize: '15px', lineHeight: '20px',
      }, [label]);
      const bodyStyle = { display: 'block', width: '480px', fontSize: '15px', lineHeight: '20px' };
      const body = el('body', { ...bodyStyle }, [card]);
      const bodyOnly = el('body', { ...bodyStyle });
      const fullEntries = buildRequest(body, VP, measureOptions).nodes;
      const bodyOnlyEntries = buildRequest(bodyOnly, VP, measureOptions).nodes;
      const cardEntry = fullEntries.find((entry) => entry && entry.tag === 'div' && entry.path.split('/').length === 2);
      const labelEntry = fullEntries.find((entry) => entry && entry.tag === 'div' && entry.path.split('/').length === 3);
      assert.ok(cardEntry && labelEntry, '模板夹具条目存在');
      async function freshKernel() {
        const { instance } = await WebAssembly.instantiate(bytes, {});
        return createWasmKernel(instance.exports);
      }
      const kernel = await freshKernel();
      const warm = kernel.warmTemplateFrame({
        treeKey: 'warm:v3a:dis', viewport: VP, entries: fullEntries,
        templateMarks: [{ path: cardEntry.path, templateId: 1 }],
      });
      assert.equal(warm.ok, true, 'warm 成功');
      assert.equal(warm.templateHits, 0);
      assert.equal(warm.templateMisses, 0);
      assert.ok(warm.templateEntries >= 1, 'warm 写入模板条目');
      assert.ok(warm.templateBytes > 0, 'warm 写入模板字节');
      const snapshot = { entries: warm.templateEntries, bytes: warm.templateBytes };
      globalThis.__typoraDisableTemplateCache = true;
        const liveFull = kernel.layout({ tree: 'live:v3a:dis:full', viewport: VP, nodes: bodyOnlyEntries });
      assert.ok(Array.isArray(liveFull.nodes), 'disable live Full 有响应');
      let stats = kernel.getTemplateStats();
      assert.equal(stats.last.hits, 0, 'disable live Full hits=0');
      assert.equal(stats.last.misses, 0, 'disable live Full misses=0');
      assert.equal(stats.last.entries, snapshot.entries, 'disable live Full 保留模板条目快照');
      assert.equal(stats.last.bytes, snapshot.bytes, 'disable live Full 保留模板字节快照');
      const liveDelta = kernel.layoutDelta({
        tree: 'live:v3a:dis:full', viewport: VP, reset: false, remove: [],
        upsert: [cardEntry, labelEntry],
      });
      assert.ok(liveDelta && Array.isArray(liveDelta.nodes), 'disable live Delta 有响应');
      stats = kernel.getTemplateStats();
      assert.equal(stats.last.hits, 0, 'disable live Delta hits=0');
      assert.equal(stats.last.misses, 0, 'disable live Delta misses=0');
      assert.equal(stats.last.entries, snapshot.entries, 'disable live Delta 保留模板快照');
      assert.equal(stats.last.bytes, snapshot.bytes, 'disable live Delta 保留字节快照');
      const oracleKernel = await freshKernel();
      const oracle = oracleKernel.layout({ tree: 'oracle:v3a:dis', viewport: VP, nodes: fullEntries });
      assert.ok(Array.isArray(oracle.nodes) && oracle.nodes.length >= 3, 'disable oracle Full 完整');
      const liveCard = kernel.layout({ tree: 'live:v3a:dis:card', viewport: VP, nodes: fullEntries });
      assert.equal(liveCard.nodes.length, oracle.nodes.length, 'disable Full 与 oracle 节点数一致');
      stats = kernel.getTemplateStats();
      assert.equal(stats.last.hits, 0, 'disable 带模板子树 Full hits=0');
      assert.equal(stats.last.misses, 0, 'disable 带模板子树 Full misses=0');
      assert.equal(stats.last.entries, snapshot.entries, 'disable Full 保留条目快照');
      const reset = kernel.resetWarmTree('warm:v3a:dis', VP);
      assert.equal(reset.ok, true, 'disable resetWarmTree 成功');
      assert.equal(reset.templateHits, 0, 'disable reset hits=0');
      assert.equal(reset.templateMisses, 0, 'disable reset misses=0');
      assert.equal(reset.templateEntries, snapshot.entries, 'disable reset 保留模板条目快照');
      assert.equal(reset.templateBytes, snapshot.bytes, 'disable reset 保留模板字节快照');
      stats = kernel.getTemplateStats();
      assert.equal(stats.last.hits, 0, 'disable reset 后 last hits=0');
      assert.equal(stats.last.misses, 0, 'disable reset 后 last misses=0');
      assert.equal(stats.last.entries, snapshot.entries, 'disable reset 后条目快照保留');
      delete globalThis.__typoraDisableTemplateCache;
      kernel.layout({ tree: 'live:v3a:on', viewport: VP, nodes: bodyOnlyEntries });
      const liveOn = kernel.layoutDelta({
        tree: 'live:v3a:on', viewport: VP, reset: false, remove: [],
        upsert: [cardEntry, labelEntry],
      });
      assert.ok(liveOn && Array.isArray(liveOn.nodes), '恢复后 live Delta 有响应');
      stats = kernel.getTemplateStats();
      assert.ok(stats.last.hits >= 1, '恢复后旧模板快照仍可命中');
      assert.equal(stats.last.entries, snapshot.entries, '恢复后条目快照一致');
      assert.equal(stats.last.bytes, snapshot.bytes, '恢复后字节快照一致');
      const evidenceDir = path.join(rootDir, 'out', 'stagev-v3a');
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(path.join(evidenceDir, 'template-disable.json'), JSON.stringify({
        snapshot,
        disableFrames: { fullHits: 0, fullMisses: 0, deltaHits: 0, deltaMisses: 0, entries: stats.last.entries, bytes: stats.last.bytes },
        resetRetained: true,
        reenabledHits: stats.last.hits,
      }, null, 2) + '\n');
    } finally {
      if (prevDisable === undefined) delete globalThis.__typoraDisableTemplateCache; else globalThis.__typoraDisableTemplateCache = prevDisable;
      resetGlobals();
    }
  });
});

test('DeckOps2：__typoraDisableDeckOps2 回退 wire/响应逐字节一致，14 帧显式分配与计数对账', async () => {
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (disabled, deep) => {
    resetGlobals();
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    if (disabled) globalThis.__typoraDisableDeckOps2 = true; else delete globalThis.__typoraDisableDeckOps2;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const stepFrames = {};
    const treeKey = 'deck_ops2_quota14';
    const step = (name, fn) => {
      const detail = {};
      const before = frames.length;
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
      stepFrames[name] = frames.length - before;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      const removePath = 'body/div[1]/div[4]';
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [removePath], upsert: req.nodes }, detail);
    });
    step('readd-after-delete', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      tree.label.colSpan = 2;
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses, stepFrames };
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    const arms = [off, on, offDeep, onDeep];
    assert.equal(Object.keys(off.details).length, 14, '14 帧场景完整');
    for (const arm of arms) {
      assert.equal(arm.frames.length, off.frames.length, '四臂 wire 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), 'input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), 'output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.responses)), JSON.parse(JSON.stringify(off.responses)), '四臂响应一致');
    }
    assert.equal(on.details.full.opsPrepDeckOps2, true, '开态 Full 标记 DeckOps2');
    assert.equal(on.details['add-new'].opsPrepDeckOps2, true, '开态 Delta 标记 DeckOps2');
    assert.equal(off.details['add-new'].opsPrepDeckOps2, undefined, '回退态不标记 DeckOps2');
    assert.equal(onDeep.details['add-new'].opsPrepDeckOps2, true, '开态深剖析也标记 DeckOps2');
    assert.equal(off.details['add-new'].opsPrepDeep, undefined, '回退态深剖析关');
    assert.equal(offDeep.details['add-new'].opsPrepDeep, true, '回退态深剖析开');
    assert.equal(onDeep.details['add-new'].opsPrepDeep, true, '开态深剖析开');
    assert.ok(onDeep.details['add-new'].opsPrepNewPrepareMs > 0, '开态深剖析 NewPrepare 有计时');
    assert.ok(onDeep.details['add-new'].opsPrepRemoveMs >= 0, '开态深剖析 Remove 计时存在');
    const deterministicFields = [
      'upserts', 'newNodesCount', 'oldEntriesCount', 'removeCount', 'topRemovalsCount',
      'prepareNodePayloadCalls', 'newTextBuildCalls', 'existingTextBuildCalls', 'textInlineEntriesBuilt',
      'styleSigPairsTotal', 'styleSigNewCalls', 'styleSigNewBuilds',
      'extraKeyNewBuilds', 'extraKeyChecks', 'extraKeyReuseHits',
      'textChanged', 'textBuilds', 'textReuseHits', 'textRefHits', 'textCompareHits', 'textCompareSkipped',
      'styleSigCalls', 'styleSigBuilds', 'styleSigCacheHits', 'styleSigReuseHits',
      'textRefChecks', 'textDeepChecks', 'textInlineEntriesCompared', 'textMetricFieldsCompared',
      'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars',
      'styleIdLookups', 'styleIdMisses', 'styleOpChecks', 'styleOpAdded', 'textOpChecks', 'textOpAdded',
      'prepCommitCalls', 'prepCommitMetaEntries', 'prepCommitStyleEntries', 'prepCommitTextEntries',
      'cloneEntries', 'cloneEntriesBaseline', 'metaOverlayWrites', 'sentStylesAdded', 'sentTextsAdded',
      'removeSetAllocations', 'removedMapAllocations', 'removalSorts', 'removalSortsBaseline',
      'newNodeSorts', 'newNodeSortsBaseline',
      'materializeLinesCopyCalls', 'materializeLineCopies', 'materializeLineArrays', 'materializeBoxCopies',
      'materializeAllocations', 'materializeNodes', 'opsPrepInternEncodeCalls', 'opsPrepInternEncodeBytes',
    ];
    const opcodeFields = [
      'opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText',
      'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset',
    ];
    let offAllocTotal = 0;
    let onAllocTotal = 0;
    let offNodesTotal = 0;
    let onNodesTotal = 0;
    for (const name of Object.keys(off.details)) {
      const d = off.details[name];
      const e = on.details[name];
      const response = off.responses[name];
      for (const key of deterministicFields) {
        assert.equal(Number(e[key]) || 0, Number(d[key]) || 0, name + '.' + key + ' 开/关计数对账');
      }
      offAllocTotal += Number(d.materializeAllocations) || 0;
      onAllocTotal += Number(e.materializeAllocations) || 0;
      offNodesTotal += Number(d.materializeNodes) || 0;
      onNodesTotal += Number(e.materializeNodes) || 0;
      if (name === 'full') continue;
      const opSum = opcodeFields.reduce((sum, key) => sum + (Number(d[key]) || 0), 0);
      assert.equal(opSum, Number(d.opsTotal) || 0, name + ' opcode 计数之和等于 opsTotal');
      assert.equal(Number(d.opsPushCalls) || 0, Number(d.opsTotal) || 0, name + ' opsPushCalls 等于 opsTotal');
      assert.equal(Number(d.cloneEntries) || 0, 0, name + ' 增量路径不得整表克隆');
      if (!response || response.delta !== true) continue;
      assert.equal(Number(d.prepareNodePayloadCalls) || 0, Number(d.newNodesCount) || 0, name + ' 新节点 prepare 次数对账');
      assert.equal(
        (Number(d.newNodesCount) || 0) + (Number(d.oldEntriesCount) || 0),
        Number(d.upserts) || 0,
        name + ' 新老节点拆分计数对账'
      );
    }
    assert.equal(offAllocTotal, 104, '回退态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, 104, '开态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, offAllocTotal, '显式分配开/关一致');
    assert.equal(onNodesTotal, offNodesTotal, '物化节点数开/关一致');
    assert.equal(onAllocTotal, 104, '显式分配计数基线逐帧对账');
  } finally {
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraOpsPrepDeep;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    resetGlobals();
  }
});

test('DeckOps2：批量删除覆盖非前缀父链与多顶层根，开关开/关 wire 逐字节一致', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled) => {
    resetGlobals();
    if (disabled) globalThis.__typoraDisableDeckOps2 = true; else delete globalThis.__typoraDisableDeckOps2;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const nodeStyle = { display: 'block', width: '20px', height: '20px' };
    const mkNode = (nodePath, parent, orderIndex) => ({ path: nodePath, parent, tag: 'div', text: '', style: { ...nodeStyle }, orderIndex });
    const nodes = [
      mkNode('root', null, 0),
      mkNode('root/hud', 'root', 0),
      mkNode('root/hud/label', 'root/hud', 0),
      mkNode('root/hud/num', 'root/hud', 1),
      mkNode('legacy-orphan', 'root/hud', 2),
      mkNode('alias', 'root', 1),
      mkNode('alias/child', 'alias', 2),
      mkNode('sibling', 'root', 3),
    ];
    const kernel = createWasmKernel(wrapped);
    const fullDetail = {};
    const parentDetail = {};
    const aliasDetail = {};
    const treeKey = 'deck_ops2_remove_batch';
    const full = kernel.layout({ tree: treeKey, viewport: VP, nodes }, fullDetail);
    const removedParent = kernel.layoutDelta({
      tree: treeKey, viewport: VP, reset: false, remove: ['root/hud', 'legacy-orphan'], upsert: [],
    }, parentDetail);
    const removedAlias = kernel.layoutDelta({
      tree: treeKey, viewport: VP, reset: false, remove: ['alias', 'alias/child', 'sibling'], upsert: [],
    }, aliasDetail);
    return { frames, full, removedParent, removedAlias, details: { fullDetail, parentDetail, aliasDetail } };
  };
  try {
    const off = await run(true);
    const on = await run(false);
    assert.equal(on.frames.length, off.frames.length, '批量删除开/关帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), '批量删除 input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), '批量删除 output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.removedParent)), JSON.parse(JSON.stringify(off.removedParent)), '非前缀父链子树删除响应一致');
    assert.deepEqual(JSON.parse(JSON.stringify(on.removedAlias)), JSON.parse(JSON.stringify(off.removedAlias)), '重叠顶层根删除响应一致');
    assert.ok((off.removedParent.removed || []).includes('legacy-orphan'), '回退态删除前子树带走非前缀父链子节点');
    assert.ok((on.removedParent.removed || []).includes('legacy-orphan'), '开态批量删除带走非前缀父链子节点');
    assert.ok((on.removedParent.removed || []).includes('root/hud'), '开态移除子树根');
    assert.ok((off.removedParent.removed || []).includes('legacy-orphan'), '回退态移除非前缀父链子节点');
    assert.ok((on.removedAlias.removed || []).includes('alias/child'), '开态多根删除带走父子链子节点');
    assert.ok((on.removedAlias.removed || []).includes('sibling'), '开态多根删除包含第二顶层根');
    assert.equal(Number(on.details.parentDetail.topRemovalsCount) || 0, 1, '开态祖先-后代重复删除仅 1 个顶层根');
    assert.equal(Number(on.details.parentDetail.opsRemoveSubtree) || 0, 1, '开态祖先-后代重复删除仅 1 个 Remove 操作');
    assert.equal(Number(on.details.aliasDetail.topRemovalsCount) || 0, 2, '开态多顶层根计数 2');
    assert.equal(Number(off.details.aliasDetail.topRemovalsCount) || 0, 2, '回退态多顶层根计数 2');
    assert.equal(Number(on.details.aliasDetail.opsRemoveSubtree) || 0, 2, '开态多顶层根出 2 个 Remove 操作');
    assert.equal(Number(off.details.aliasDetail.opsRemoveSubtree) || 0, 2, '回退态多顶层根出 2 个 Remove 操作');
    assert.equal(on.details.parentDetail.opsPrepDeckOps2, true, '开态批量删除执行 DeckOps2');
    assert.equal(off.details.parentDetail.opsPrepDeckOps2, undefined, '回退态批量删除不标记 DeckOps2');
  } finally {
    delete globalThis.__typoraDisableDeckOps2;
    resetGlobals();
  }
});

test('DeckOps2：样式 schema 最近缓存支持交替键集合/键序与原地 mutate，签名与基线一致', () => {
  resetGlobals();
  delete globalThis.__typoraDisableDeckOps2;
  delete globalThis.__typoraDisableNewNodeStyleSigCache;
  delete globalThis.__typoraDisableStyleSigLastHit;
  const baselineOf = (style) => styleSignature({ ...style }, {}, '');
  try {
    const a = { fontSize: '14px', color: 'red', lineHeight: '20px' };
    const b = { display: 'block', width: '10px', position: 'absolute' };
    const stats = {};
    for (let round = 0; round < 8; round += 1) {
      assert.equal(styleSignature({ ...a }, stats, 'new'), baselineOf(a), '交替 schema A round ' + round);
      assert.equal(styleSignature({ ...b }, stats, 'new'), baselineOf(b), '交替 schema B round ' + round);
      const reversed = {};
      for (const key of Object.keys(a).reverse()) reversed[key] = a[key];
      assert.equal(styleSignature(reversed, stats, 'new'), baselineOf(a), '键序反转签名一致 round ' + round);
    }
    const mutable = { ...a };
    const first = styleSignature(mutable, stats, 'new');
    mutable.fontSize = '18px';
    assert.equal(styleSignature(mutable, stats, 'new'), baselineOf(mutable), '原地 mutate 新签名与基线一致');
    mutable.fontSize = '14px';
    assert.equal(styleSignature(mutable, stats, 'new'), first, '原地改回原值回到原签名');
  } finally {
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    resetGlobals();
  }
});

test('DeckOps3：__typoraDisableDeckOps3 回退 wire/响应逐字节一致，14 帧显式分配与计数对账', async () => {
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (disabled, deep) => {
    resetGlobals();
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    if (disabled) globalThis.__typoraDisableDeckOps3 = true; else delete globalThis.__typoraDisableDeckOps3;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const stepFrames = {};
    const treeKey = 'deck_ops3_quota14';
    const step = (name, fn) => {
      const detail = {};
      const before = frames.length;
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
      stepFrames[name] = frames.length - before;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      const removePath = 'body/div[1]/div[4]';
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [removePath], upsert: req.nodes }, detail);
    });
    step('readd-after-delete', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      tree.label.colSpan = 2;
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses, stepFrames };
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    const arms = [off, on, offDeep, onDeep];
    assert.equal(Object.keys(off.details).length, 14, '14 帧场景完整');
    for (const arm of arms) {
      assert.equal(arm.frames.length, off.frames.length, '四臂 wire 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), 'input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), 'output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.responses)), JSON.parse(JSON.stringify(off.responses)), '四臂响应一致');
    }
    assert.equal(on.details.full.opsPrepDeckOps3, true, '开态 Full 标记 DeckOps3');
    assert.equal(on.details['add-new'].opsPrepDeckOps3, true, '开态 Delta 标记 DeckOps3');
    assert.equal(off.details['add-new'].opsPrepDeckOps3, undefined, '回退态不标记 DeckOps3');
    assert.equal(onDeep.details['add-new'].opsPrepDeckOps3, true, '开态深剖析也标记 DeckOps3');
    assert.equal(offDeep.details['add-new'].opsPrepDeep, true, '回退态深剖析开');
    assert.equal(onDeep.details['add-new'].opsPrepDeep, true, '开态深剖析开');
    assert.ok(onDeep.details['add-new'].opsPrepNewPrepareMs > 0, '开态深剖析 NewPrepare 有计时');
    const deterministicFields = [
      'upserts', 'newNodesCount', 'oldEntriesCount', 'removeCount', 'topRemovalsCount',
      'prepareNodePayloadCalls', 'newTextBuildCalls', 'existingTextBuildCalls', 'textInlineEntriesBuilt',
      'styleSigPairsTotal', 'styleSigNewCalls', 'styleSigNewBuilds',
      'extraKeyNewBuilds', 'extraKeyChecks', 'extraKeyReuseHits',
      'textChanged', 'textBuilds', 'textReuseHits', 'textRefHits', 'textCompareHits', 'textCompareSkipped',
      'styleSigCalls', 'styleSigBuilds', 'styleSigCacheHits', 'styleSigReuseHits',
      'textRefChecks', 'textDeepChecks', 'textInlineEntriesCompared', 'textMetricFieldsCompared',
      'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars',
      'styleIdLookups', 'styleIdMisses', 'styleOpChecks', 'styleOpAdded', 'textOpChecks', 'textOpAdded',
      'prepCommitCalls', 'prepCommitMetaEntries', 'prepCommitStyleEntries', 'prepCommitTextEntries',
      'cloneEntries', 'cloneEntriesBaseline', 'metaOverlayWrites', 'sentStylesAdded', 'sentTextsAdded',
      'removeSetAllocations', 'removedMapAllocations', 'removalSorts', 'removalSortsBaseline',
      'newNodeSorts', 'newNodeSortsBaseline',
      'materializeLinesCopyCalls', 'materializeLineCopies', 'materializeLineArrays', 'materializeBoxCopies',
      'materializeAllocations', 'materializeNodes',
    ];
    const opcodeFields = [
      'opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText',
      'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset',
    ];
    let offAllocTotal = 0;
    let onAllocTotal = 0;
    for (const name of Object.keys(off.details)) {
      const d = off.details[name];
      const e = on.details[name];
      const response = off.responses[name];
      for (const key of deterministicFields) {
        assert.equal(Number(e[key]) || 0, Number(d[key]) || 0, name + '.' + key + ' 开/关计数对账');
      }
      offAllocTotal += Number(d.materializeAllocations) || 0;
      onAllocTotal += Number(e.materializeAllocations) || 0;
      if (name === 'full') continue;
      const opSum = opcodeFields.reduce((sum, key) => sum + (Number(d[key]) || 0), 0);
      assert.equal(opSum, Number(d.opsTotal) || 0, name + ' opcode 计数之和等于 opsTotal');
      assert.equal(Number(d.opsPushCalls) || 0, Number(d.opsTotal) || 0, name + ' opsPushCalls 等于 opsTotal');
      if (!response || response.delta !== true) continue;
      assert.equal(Number(d.prepareNodePayloadCalls) || 0, Number(d.newNodesCount) || 0, name + ' 新节点 prepare 次数对账');
      assert.equal(
        (Number(d.newNodesCount) || 0) + (Number(d.oldEntriesCount) || 0),
        Number(d.upserts) || 0,
        name + ' 新老节点拆分计数对账'
      );
    }
    assert.equal(offAllocTotal, 104, '回退态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, 104, '开态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, offAllocTotal, '显式分配开/关一致');
  } finally {
    delete globalThis.__typoraDisableDeckOps3;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraOpsPrepDeep;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    resetGlobals();
  }
});

test('DeckOps3：inline element 稳定目标缓存命中，NodeId 变化回退且 wire 逐字节一致', async () => {
  const VP = { width: 800, height: 600 };
  const tm = { width: 10, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 };
  const fm = { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 };
  const mkTextEntry = (text) => ({
    type: 'text', width: 10, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: null,
    strutAscent: 14, text, textOffset: 0, advances: [5, 5], lineAscent: 14, lineBoxHeight: 20,
    advanceOnly: false, naturalLineHeight: 20, firstLine: null,
  });
  const mkNode = (nodePath, parent, orderIndex, inline, text) => ({
    path: nodePath, parent, orderIndex, tag: 'div',
    style: { display: 'block', width: '100px', height: '20px', fontSize: '14px', lineHeight: '20px' },
    text, textMetrics: { ...tm }, fontMetrics: { ...fm }, metricsRev: 7, inline,
    colSpan: 1, rowSpan: 1, intrinsic: null, transformContainingBlock: false, firstLine: null,
  });
  const root = {
    path: 'root', parent: null, orderIndex: 0, tag: 'div',
    style: { display: 'block', width: '300px', height: '200px' },
    text: '', textMetrics: null, fontMetrics: null, metricsRev: 7, inline: null,
    colSpan: 1, rowSpan: 1, intrinsic: null, transformContainingBlock: false, firstLine: null,
  };
  const atom = {
    path: 'root/atom', parent: 'root', orderIndex: 0, tag: 'span',
    style: { display: 'inline-block', width: '8px', height: '8px' },
    text: '', textMetrics: null, fontMetrics: null, metricsRev: 7, inline: null,
    colSpan: 1, rowSpan: 1, intrinsic: null, transformContainingBlock: false, firstLine: null,
  };
  const mkBatch = (prefix) => [0, 1, 2, 3].map((index) => mkNode(
    'root/' + prefix + index, 'root', index + 1,
    [{ type: 'element', path: 'root/atom' }, mkTextEntry('T' + index)], 'T' + index
  ));
  const run = async (disabled) => {
    resetGlobals();
    if (disabled) globalThis.__typoraDisableDeckOps3 = true; else delete globalThis.__typoraDisableDeckOps3;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const treeKey = 'deck_ops3_element_cache';
    const detail = {};
    const responses = {};
    const batchA = mkBatch('a');
    const batchB = mkBatch('b');
    const batchC = mkBatch('c');
    responses.full = kernel.layout({ tree: treeKey, viewport: VP, nodes: [root, atom] });
    responses.addA = kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: batchA }, {});
    const detailB = {};
    responses.addB = kernel.layoutDelta({
      tree: treeKey, viewport: VP, reset: false,
      remove: batchA.map((n) => n.path), upsert: batchB,
    }, detailB);
    const detailC = {};
    responses.addC = kernel.layoutDelta({
      tree: treeKey, viewport: VP, reset: false,
      remove: ['root/atom', ...batchB.map((n) => n.path)], upsert: [atom, ...batchC],
    }, detailC);
    return { frames, responses, detailB, detailC };
  };
  try {
    const off = await run(true);
    const on = await run(false);
    assert.equal(on.frames.length, off.frames.length, '帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), 'input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), 'output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.responses)), JSON.parse(JSON.stringify(off.responses)), '响应一致');
    assert.equal(on.detailB.opsPrepDeckOps3, true, '稳定目标开态标记 DeckOps3');
    assert.equal(off.detailB.opsPrepDeckOps3, undefined, '回退态不标记 DeckOps3');
    assert.equal(Number(off.detailB.newTextBuildCacheHits) || 0, 0, '回退态 inline element 不命中构建缓存');
    assert.equal(Number(on.detailB.newTextBuildCacheHits) || 0, 4, '稳定 inline element 目标应命中元素缓存：' + on.detailB.newTextBuildCacheHits);
    assert.equal(Number(on.detailB.newTextBuildCalls) || 0, 4, '命中仍保留 newTextBuildCalls 计数');
    assert.equal(Number(on.detailB.textInlineEntriesBuilt) || 0, 8, '命中仍保留 inline 条目计数');
    assert.equal(
      Number(on.detailC.newTextBuildCacheHits) || 0,
      Number(off.detailC.newTextBuildCacheHits) || 0,
      'NodeId 变化后元素缓存必须失效重建（仅允许无关节点的 A2 命中一致）'
    );
    assert.equal(Number(on.detailC.internCalls) || 0, Number(off.detailC.internCalls) || 0, 'NodeId 变化 internCalls 一致');
    assert.equal(Number(on.detailC.internCreated) || 0, Number(off.detailC.internCreated) || 0, 'NodeId 变化 internCreated 一致');
    assert.equal(Number(on.detailC.internTotalBytes) || 0, Number(off.detailC.internTotalBytes) || 0, 'NodeId 变化 intern 字节一致');
  } finally {
    delete globalThis.__typoraDisableDeckOps3;
    resetGlobals();
  }
});

test('DeckOps4：__typoraDisableDeckOps4 回退 wire/响应逐字节一致，14 帧显式分配与计数对账', async () => {
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (disabled, deep) => {
    resetGlobals();
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    if (disabled) globalThis.__typoraDisableDeckOps4 = true; else delete globalThis.__typoraDisableDeckOps4;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const stepFrames = {};
    const treeKey = 'deck_ops4_quota14';
    const step = (name, fn) => {
      const detail = {};
      const before = frames.length;
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
      stepFrames[name] = frames.length - before;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      const removePath = 'body/div[1]/div[4]';
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [removePath], upsert: req.nodes }, detail);
    });
    step('readd-after-delete', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      tree.label.colSpan = 2;
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses, stepFrames };
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    const arms = [off, on, offDeep, onDeep];
    assert.equal(Object.keys(off.details).length, 14, '14 帧场景完整');
    for (const arm of arms) {
      assert.equal(arm.frames.length, off.frames.length, '四臂 wire 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), 'input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), 'output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.responses)), JSON.parse(JSON.stringify(off.responses)), '四臂响应一致');
    }
    assert.equal(on.details.full.opsPrepDeckOps4, true, '开态 Full 标记 DeckOps4');
    assert.equal(on.details['add-new'].opsPrepDeckOps4, true, '开态 Delta 标记 DeckOps4');
    assert.equal(off.details['add-new'].opsPrepDeckOps4, undefined, '回退态不标记 DeckOps4');
    assert.equal(onDeep.details['add-new'].opsPrepDeckOps4, true, '开态深剖析也标记 DeckOps4');
    assert.equal(offDeep.details['add-new'].opsPrepDeep, true, '回退态深剖析开');
    assert.equal(onDeep.details['add-new'].opsPrepDeep, true, '开态深剖析开');
    assert.ok(onDeep.details['add-new'].opsPrepNewPrepareMs > 0, '开态深剖析 NewPrepare 有计时');
    const deterministicFields = [
      'upserts', 'newNodesCount', 'oldEntriesCount', 'removeCount', 'topRemovalsCount',
      'prepareNodePayloadCalls', 'newTextBuildCalls', 'existingTextBuildCalls', 'textInlineEntriesBuilt',
      'styleSigPairsTotal', 'styleSigNewCalls', 'styleSigNewBuilds',
      'extraKeyNewBuilds', 'extraKeyChecks', 'extraKeyReuseHits',
      'textChanged', 'textBuilds', 'textReuseHits', 'textRefHits', 'textCompareHits', 'textCompareSkipped',
      'styleSigCalls', 'styleSigBuilds', 'styleSigCacheHits', 'styleSigReuseHits',
      'textRefChecks', 'textDeepChecks', 'textInlineEntriesCompared', 'textMetricFieldsCompared',
      'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars',
      'styleIdLookups', 'styleIdMisses', 'styleOpChecks', 'styleOpAdded', 'textOpChecks', 'textOpAdded',
      'prepCommitCalls', 'prepCommitMetaEntries', 'prepCommitStyleEntries', 'prepCommitTextEntries',
      'cloneEntries', 'cloneEntriesBaseline', 'metaOverlayWrites', 'sentStylesAdded', 'sentTextsAdded',
      'removeSetAllocations', 'removedMapAllocations', 'removalSorts', 'removalSortsBaseline',
      'newNodeSorts', 'newNodeSortsBaseline',
      'materializeLinesCopyCalls', 'materializeLineCopies', 'materializeLineArrays', 'materializeBoxCopies',
      'materializeAllocations', 'materializeNodes',
    ];
    const opcodeFields = [
      'opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText',
      'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset',
    ];
    let offAllocTotal = 0;
    let onAllocTotal = 0;
    for (const name of Object.keys(off.details)) {
      const d = off.details[name];
      const e = on.details[name];
      const response = off.responses[name];
      for (const key of deterministicFields) {
        assert.equal(Number(e[key]) || 0, Number(d[key]) || 0, name + '.' + key + ' 开/关计数对账');
      }
      offAllocTotal += Number(d.materializeAllocations) || 0;
      onAllocTotal += Number(e.materializeAllocations) || 0;
      if (name === 'full') continue;
      const opSum = opcodeFields.reduce((sum, key) => sum + (Number(d[key]) || 0), 0);
      assert.equal(opSum, Number(d.opsTotal) || 0, name + ' opcode 计数之和等于 opsTotal');
      assert.equal(Number(d.opsPushCalls) || 0, Number(d.opsTotal) || 0, name + ' opsPushCalls 等于 opsTotal');
      if (!response || response.delta !== true) continue;
      assert.equal(Number(d.prepareNodePayloadCalls) || 0, Number(d.newNodesCount) || 0, name + ' 新节点 prepare 次数对账');
      assert.equal(
        (Number(d.newNodesCount) || 0) + (Number(d.oldEntriesCount) || 0),
        Number(d.upserts) || 0,
        name + ' 新老节点拆分计数对账'
      );
    }
    for (const name of Object.keys(off.details)) {
      assert.equal(Number(onDeep.details[name].opsPrepInternEncodeCalls) || 0, Number(offDeep.details[name].opsPrepInternEncodeCalls) || 0, name + ' 深剖析 InternEncodeCalls 对账');
      assert.equal(Number(onDeep.details[name].opsPrepInternEncodeBytes) || 0, Number(offDeep.details[name].opsPrepInternEncodeBytes) || 0, name + ' 深剖析 InternEncodeBytes 对账');
    }
    assert.equal(offAllocTotal, 104, '回退态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, 104, '开态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, offAllocTotal, '显式分配开/关一致');
  } finally {
    delete globalThis.__typoraDisableDeckOps4;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraOpsPrepDeep;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    resetGlobals();
  }
});


test('DeckOps4：样式 schema 键序索引/逆向扫描与淘汰路径，签名与基线一致', () => {
  resetGlobals();
  delete globalThis.__typoraDisableDeckOps4;
  delete globalThis.__typoraDisableDeckOps2;
  delete globalThis.__typoraDisableNewNodeStyleSigCache;
  delete globalThis.__typoraDisableStyleSigLastHit;
  delete globalThis.__typoraOpsPrepDeep;
  const baselineOf = (style) => styleSignature({ ...style }, {}, '');
  try {
    const a = { fontSize: '14px', color: 'red', lineHeight: '20px', fontWeight: '700', marginTop: '1px', paddingLeft: '2px', opacity: '0.9', zIndex: '3' };
    const b = { display: 'block', width: '10px', position: 'absolute', top: '1px', left: '2px', right: '3px', bottom: '4px' };
    const stats = {};
    for (let round = 0; round < 6; round += 1) {
      assert.equal(styleSignature({ ...a }, stats, 'new'), baselineOf(a), '键序索引 A round ' + round);
      assert.equal(styleSignature({ ...b }, stats, 'new'), baselineOf(b), '键序索引 B round ' + round);
      const reversed = {};
      for (const key of Object.keys(a).reverse()) reversed[key] = a[key];
      assert.equal(styleSignature(reversed, stats, 'new'), baselineOf(a), '反转键序签名一致 round ' + round);
      const rotated = {};
      const keys = Object.keys(b);
      for (let index = 0; index < keys.length; index += 1) rotated[keys[(index + 3) % keys.length]] = b[keys[(index + 3) % keys.length]];
      assert.equal(styleSignature(rotated, stats, 'new'), baselineOf(b), '旋转键序签名一致 round ' + round);
    }
    const mutable = { ...a };
    const first = styleSignature(mutable, stats, 'new');
    mutable.color = 'blue';
    assert.equal(styleSignature(mutable, stats, 'new'), baselineOf(mutable), '原地 mutate 签名与基线一致');
    mutable.color = 'red';
    assert.equal(styleSignature(mutable, stats, 'new'), first, '改回原值回到原签名');
    for (let index = 0; index < 72; index += 1) {
      const style = { ['k' + index]: 'v' + index, color: 'red' };
      assert.equal(styleSignature(style, stats, 'new'), baselineOf(style), '淘汰压力键集合 ' + index);
    }
    assert.equal(styleSignature({ ...a }, stats, 'new'), baselineOf(a), '淘汰后旧 schema A 仍与基线一致');
    assert.equal(styleSignature({ ...b }, stats, 'new'), baselineOf(b), '淘汰后旧 schema B 仍与基线一致');
    assert.ok((Number(stats.styleSigContentHits) || 0) > 0, '命中计数有值');
  } finally {
    delete globalThis.__typoraDisableDeckOps4;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('DeckOps4：writer 池与缓存 textId 快路径命中/epoch 失效回退，wire 与计数对账', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled, deep) => {
    resetGlobals();
    delete globalThis.__typoraDisableDeckOps4;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableDeckOps3;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    if (disabled) globalThis.__typoraDisableDeckOps4 = true;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    const treeKey = 'deck_ops4_text_fast';
    const details = {};
    const responses = {};
    const step = (name, fn) => {
      const detail = {};
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
    };
    const upsertAll = () => buildRequest(tree.body, VP, measureOptions).nodes;
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('add', (detail) => {
      tree.hud.children.push(extraA, extraB);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: upsertAll() }, detail);
    });
    step('remove', (detail) => {
      const remove = ['body/div[1]/div[3]', 'body/div[1]/div[4]'];
      tree.hud.children.splice(tree.hud.children.indexOf(extraA), 1);
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove, upsert: upsertAll() }, detail);
    });
    step('readd', (detail) => {
      tree.hud.children.push(extraA, extraB);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: upsertAll() }, detail);
    });
    registry.invalidateMetrics('deckops4-epoch-bump');
    step('remove2', (detail) => {
      const remove = ['body/div[1]/div[3]', 'body/div[1]/div[4]'];
      tree.hud.children.splice(tree.hud.children.indexOf(extraA), 1);
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove, upsert: upsertAll() }, detail);
    });
    step('readd2', (detail) => {
      tree.hud.children.push(extraA, extraB);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: upsertAll() }, detail);
    });
    return { frames, details, responses };
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    assert.equal(on.frames.length, off.frames.length, '四臂帧数一致');
    for (const arm of [on, offDeep, onDeep]) {
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), 'input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), 'output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.responses)), JSON.parse(JSON.stringify(off.responses)), '四臂响应一致');
    }
    assert.equal(on.details.readd.opsPrepDeckOps4, true, '开态 Delta 标记 DeckOps4');
    assert.equal(off.details.readd.opsPrepDeckOps4, undefined, '回退态不标记 DeckOps4');
    assert.equal(onDeep.details.readd.opsPrepDeckOps4, true, '开态深剖析也标记 DeckOps4');
    const fields = ['upserts', 'newNodesCount', 'oldEntriesCount', 'removeCount', 'prepareNodePayloadCalls', 'newTextBuildCalls', 'newTextBuildCacheHits', 'textInlineEntriesBuilt', 'styleSigNewCalls', 'styleSigNewBuilds', 'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars', 'opsTotal', 'opsPushCalls', 'materializeAllocations'];
    for (const name of Object.keys(off.details)) {
      const d = off.details[name];
      const e = on.details[name];
      for (const key of fields) {
        assert.equal(Number(e[key]) || 0, Number(d[key]) || 0, name + '.' + key + ' 开/关计数对账');
      }
      for (const key of ['opsPrepInternEncodeCalls', 'opsPrepInternEncodeBytes']) {
        assert.equal(Number(onDeep.details[name][key]) || 0, Number(offDeep.details[name][key]) || 0, name + '.' + key + ' 深剖析对账');
      }
    }
    assert.equal(Number(on.details.readd.newTextBuildCacheHits) || 0, 2, 'readd 命中文本构建缓存');
    assert.equal(Number(on.details.readd.internCalls) || 0, 3, 'readd 保留 internCalls 计数');
    assert.equal(Number(on.details.readd.internCreated) || 0, Number(off.details.readd.internCreated) || 0, 'readd 快路径重建计数与回退态一致');
    assert.ok((Number(on.details.readd.internCreated) || 0) < (Number(on.details.readd.newTextBuildCalls) || 0), 'readd 复用缓存 textId 少于构建次数');
    assert.equal(Number(on.details.readd2.internCreated) || 0, Number(off.details.readd2.internCreated) || 0, 'epoch 失效后重建计数与回退态一致');
    assert.ok((Number(on.details.readd2.internCreated) || 0) > (Number(on.details.readd.internCreated) || 0), 'epoch 失效后重建文本计数上升');
    assert.ok((Number(onDeep.details.readd.opsPrepNewInternMs) || 0) >= 0, '开态深剖析 NewIntern 计时存在');
  } finally {
    delete globalThis.__typoraDisableDeckOps4;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableDeckOps3;
    delete globalThis.__typoraOpsPrepDeep;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    resetGlobals();
  }
});

test('DeckOps5：批量删除覆盖非前缀父链与多顶层根，开关开/关 wire 逐字节一致', async () => {
  const VP = { width: 800, height: 600 };
  const run = async (disabled) => {
    resetGlobals();
    if (disabled) globalThis.__typoraDisableDeckOps5 = true; else delete globalThis.__typoraDisableDeckOps5;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const nodeStyle = { display: 'block', width: '20px', height: '20px' };
    const mkNode = (nodePath, parent, orderIndex) => ({ path: nodePath, parent, tag: 'div', text: '', style: { ...nodeStyle }, orderIndex });
    const nodes = [
      mkNode('root', null, 0),
      mkNode('root/hud', 'root', 0),
      mkNode('root/hud/label', 'root/hud', 0),
      mkNode('root/hud/num', 'root/hud', 1),
      mkNode('legacy-orphan', 'root/hud', 2),
      mkNode('alias', 'root', 1),
      mkNode('alias/child', 'alias', 2),
      mkNode('sibling', 'root', 3),
    ];
    const kernel = createWasmKernel(wrapped);
    const fullDetail = {};
    const parentDetail = {};
    const aliasDetail = {};
    const treeKey = 'deck_ops2_remove_batch';
    const full = kernel.layout({ tree: treeKey, viewport: VP, nodes }, fullDetail);
    const removedParent = kernel.layoutDelta({
      tree: treeKey, viewport: VP, reset: false, remove: ['root/hud', 'legacy-orphan'], upsert: [],
    }, parentDetail);
    const removedAlias = kernel.layoutDelta({
      tree: treeKey, viewport: VP, reset: false, remove: ['alias', 'alias/child', 'sibling'], upsert: [],
    }, aliasDetail);
    return { frames, full, removedParent, removedAlias, details: { fullDetail, parentDetail, aliasDetail } };
  };
  try {
    const off = await run(true);
    const on = await run(false);
    assert.equal(on.frames.length, off.frames.length, '批量删除开/关帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), '批量删除 input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), '批量删除 output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.removedParent)), JSON.parse(JSON.stringify(off.removedParent)), '非前缀父链子树删除响应一致');
    assert.deepEqual(JSON.parse(JSON.stringify(on.removedAlias)), JSON.parse(JSON.stringify(off.removedAlias)), '重叠顶层根删除响应一致');
    assert.ok((off.removedParent.removed || []).includes('legacy-orphan'), '回退态删除前子树带走非前缀父链子节点');
    assert.ok((on.removedParent.removed || []).includes('legacy-orphan'), '开态批量删除带走非前缀父链子节点');
    assert.ok((on.removedParent.removed || []).includes('root/hud'), '开态移除子树根');
    assert.ok((off.removedParent.removed || []).includes('legacy-orphan'), '回退态移除非前缀父链子节点');
    assert.ok((on.removedAlias.removed || []).includes('alias/child'), '开态多根删除带走父子链子节点');
    assert.ok((on.removedAlias.removed || []).includes('sibling'), '开态多根删除包含第二顶层根');
    assert.equal(Number(on.details.parentDetail.topRemovalsCount) || 0, 1, '开态祖先-后代重复删除仅 1 个顶层根');
    assert.equal(Number(on.details.parentDetail.opsRemoveSubtree) || 0, 1, '开态祖先-后代重复删除仅 1 个 Remove 操作');
    assert.equal(Number(on.details.aliasDetail.topRemovalsCount) || 0, 2, '开态多顶层根计数 2');
    assert.equal(Number(off.details.aliasDetail.topRemovalsCount) || 0, 2, '回退态多顶层根计数 2');
    assert.equal(Number(on.details.aliasDetail.opsRemoveSubtree) || 0, 2, '开态多顶层根出 2 个 Remove 操作');
    assert.equal(Number(off.details.aliasDetail.opsRemoveSubtree) || 0, 2, '回退态多顶层根出 2 个 Remove 操作');
    assert.equal(on.details.parentDetail.opsPrepDeckOps5, true, '开态批量删除执行 DeckOps5');
    assert.equal(off.details.parentDetail.opsPrepDeckOps5, undefined, '回退态批量删除不标记 DeckOps5');
  } finally {
    delete globalThis.__typoraDisableDeckOps5;
    resetGlobals();
  }
});

test('DeckOps5：__typoraDisableDeckOps5 回退 wire/响应逐字节一致，14 帧显式分配与计数对账', async () => {
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (disabled, deep) => {
    resetGlobals();
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    if (disabled) globalThis.__typoraDisableDeckOps5 = true; else delete globalThis.__typoraDisableDeckOps5;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const stepFrames = {};
    const treeKey = 'deck_ops5_quota14';
    const step = (name, fn) => {
      const detail = {};
      const before = frames.length;
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
      stepFrames[name] = frames.length - before;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      const removePath = 'body/div[1]/div[4]';
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [removePath], upsert: req.nodes }, detail);
    });
    step('readd-after-delete', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      tree.label.colSpan = 2;
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses, stepFrames };
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    const arms = [off, on, offDeep, onDeep];
    assert.equal(Object.keys(off.details).length, 14, '14 帧场景完整');
    for (const arm of arms) {
      assert.equal(arm.frames.length, off.frames.length, '四臂 wire 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), 'input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), 'output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.responses)), JSON.parse(JSON.stringify(off.responses)), '四臂响应一致');
    }
    assert.equal(on.details.full.opsPrepDeckOps5, true, '开态 Full 标记 DeckOps5');
    assert.equal(on.details['add-new'].opsPrepDeckOps5, true, '开态 Delta 标记 DeckOps5');
    assert.equal(off.details['add-new'].opsPrepDeckOps5, undefined, '回退态不标记 DeckOps5');
    assert.equal(onDeep.details['add-new'].opsPrepDeckOps5, true, '开态深剖析也标记 DeckOps5');
    assert.equal(offDeep.details['add-new'].opsPrepDeep, true, '回退态深剖析开');
    assert.equal(onDeep.details['add-new'].opsPrepDeep, true, '开态深剖析开');
    assert.ok(onDeep.details['add-new'].opsPrepNewPrepareMs > 0, '开态深剖析 NewPrepare 有计时');
    const deterministicFields = [
      'upserts', 'newNodesCount', 'oldEntriesCount', 'removeCount', 'topRemovalsCount',
      'prepareNodePayloadCalls', 'newTextBuildCalls', 'existingTextBuildCalls', 'textInlineEntriesBuilt',
      'styleSigPairsTotal', 'styleSigNewCalls', 'styleSigNewBuilds',
      'extraKeyNewBuilds', 'extraKeyChecks', 'extraKeyReuseHits',
      'textChanged', 'textBuilds', 'textReuseHits', 'textRefHits', 'textCompareHits', 'textCompareSkipped',
      'styleSigCalls', 'styleSigBuilds', 'styleSigCacheHits', 'styleSigReuseHits',
      'textRefChecks', 'textDeepChecks', 'textInlineEntriesCompared', 'textMetricFieldsCompared',
      'internCalls', 'internCreated', 'internTotalBytes', 'internKeyChars',
      'styleIdLookups', 'styleIdMisses', 'styleOpChecks', 'styleOpAdded', 'textOpChecks', 'textOpAdded',
      'prepCommitCalls', 'prepCommitMetaEntries', 'prepCommitStyleEntries', 'prepCommitTextEntries',
      'cloneEntries', 'cloneEntriesBaseline', 'metaOverlayWrites', 'sentStylesAdded', 'sentTextsAdded',
      'removeSetAllocations', 'removedMapAllocations', 'removalSorts', 'removalSortsBaseline',
      'newNodeSorts', 'newNodeSortsBaseline',
      'materializeLinesCopyCalls', 'materializeLineCopies', 'materializeLineArrays', 'materializeBoxCopies',
      'materializeAllocations', 'materializeNodes',
    ];
    const opcodeFields = [
      'opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText',
      'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset',
    ];
    const deck5OpcodeFields = ['opsSetViewport', 'opsInsertNode', 'opsRemoveSubtree', 'opsMoveNode', 'opsSetStyle', 'opsSetText', 'opsSetChildrenOrder', 'opsInvalidate', 'opsUpsertStyle', 'opsUpsertText', 'opsReset'];
    for (const name of Object.keys(off.details)) {
      const d = off.details[name];
      const e = on.details[name];
      for (const key of deck5OpcodeFields) assert.equal(Number(e[key]) || 0, Number(d[key]) || 0, name + '.' + key + ' opcode 计数开/关对账');
      assert.equal(Number(e.opsPushCalls) || 0, Number(d.opsPushCalls) || 0, name + '.opsPushCalls 开/关对账');
      assert.equal(Number(e.prepCommitMetaEntries) || 0, Number(d.prepCommitMetaEntries) || 0, name + '.prepCommitMetaEntries 开/关对账');
      assert.equal(Number(e.metaOverlayWrites) || 0, Number(d.metaOverlayWrites) || 0, name + '.metaOverlayWrites 开/关对账');
    }
    let offAllocTotal = 0;
    let onAllocTotal = 0;
    for (const name of Object.keys(off.details)) {
      const d = off.details[name];
      const e = on.details[name];
      const response = off.responses[name];
      for (const key of deterministicFields) {
        assert.equal(Number(e[key]) || 0, Number(d[key]) || 0, name + '.' + key + ' 开/关计数对账');
      }
      offAllocTotal += Number(d.materializeAllocations) || 0;
      onAllocTotal += Number(e.materializeAllocations) || 0;
      if (name === 'full') continue;
      const opSum = opcodeFields.reduce((sum, key) => sum + (Number(d[key]) || 0), 0);
      assert.equal(opSum, Number(d.opsTotal) || 0, name + ' opcode 计数之和等于 opsTotal');
      assert.equal(Number(d.opsPushCalls) || 0, Number(d.opsTotal) || 0, name + ' opsPushCalls 等于 opsTotal');
      if (!response || response.delta !== true) continue;
      assert.equal(Number(d.prepareNodePayloadCalls) || 0, Number(d.newNodesCount) || 0, name + ' 新节点 prepare 次数对账');
      assert.equal(
        (Number(d.newNodesCount) || 0) + (Number(d.oldEntriesCount) || 0),
        Number(d.upserts) || 0,
        name + ' 新老节点拆分计数对账'
      );
    }
    for (const name of Object.keys(off.details)) {
      assert.equal(Number(onDeep.details[name].opsPrepInternEncodeCalls) || 0, Number(offDeep.details[name].opsPrepInternEncodeCalls) || 0, name + ' 深剖析 InternEncodeCalls 对账');
      assert.equal(Number(onDeep.details[name].opsPrepInternEncodeBytes) || 0, Number(offDeep.details[name].opsPrepInternEncodeBytes) || 0, name + ' 深剖析 InternEncodeBytes 对账');
    }
    assert.equal(offAllocTotal, 104, '回退态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, 104, '开态 14 帧显式分配合计 104');
    assert.equal(onAllocTotal, offAllocTotal, '显式分配开/关一致');
  } finally {
    delete globalThis.__typoraDisableDeckOps5;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraOpsPrepDeep;
    delete globalThis.__typoraDisableBundleEncodeReuse;
    delete globalThis.__typoraDisableNewTextBundleBuildCache;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    resetGlobals();
  }
});


test('DeckOps5：样式 schema 键序索引/逆向扫描与淘汰路径，签名与基线一致', () => {
  resetGlobals();
  delete globalThis.__typoraDisableDeckOps5;
  delete globalThis.__typoraDisableDeckOps2;
  delete globalThis.__typoraDisableNewNodeStyleSigCache;
  delete globalThis.__typoraDisableStyleSigLastHit;
  delete globalThis.__typoraOpsPrepDeep;
  const baselineOf = (style) => styleSignature({ ...style }, {}, '');
  try {
    const a = { fontSize: '14px', color: 'red', lineHeight: '20px', fontWeight: '700', marginTop: '1px', paddingLeft: '2px', opacity: '0.9', zIndex: '3' };
    const b = { display: 'block', width: '10px', position: 'absolute', top: '1px', left: '2px', right: '3px', bottom: '4px' };
    const stats = {};
    for (let round = 0; round < 6; round += 1) {
      assert.equal(styleSignature({ ...a }, stats, 'new'), baselineOf(a), '键序索引 A round ' + round);
      assert.equal(styleSignature({ ...b }, stats, 'new'), baselineOf(b), '键序索引 B round ' + round);
      const reversed = {};
      for (const key of Object.keys(a).reverse()) reversed[key] = a[key];
      assert.equal(styleSignature(reversed, stats, 'new'), baselineOf(a), '反转键序签名一致 round ' + round);
      const rotated = {};
      const keys = Object.keys(b);
      for (let index = 0; index < keys.length; index += 1) rotated[keys[(index + 3) % keys.length]] = b[keys[(index + 3) % keys.length]];
      assert.equal(styleSignature(rotated, stats, 'new'), baselineOf(b), '旋转键序签名一致 round ' + round);
    }
    const mutable = { ...a };
    const first = styleSignature(mutable, stats, 'new');
    mutable.color = 'blue';
    assert.equal(styleSignature(mutable, stats, 'new'), baselineOf(mutable), '原地 mutate 签名与基线一致');
    mutable.color = 'red';
    assert.equal(styleSignature(mutable, stats, 'new'), first, '改回原值回到原签名');
    for (let index = 0; index < 72; index += 1) {
      const style = { ['k' + index]: 'v' + index, color: 'red' };
      assert.equal(styleSignature(style, stats, 'new'), baselineOf(style), '淘汰压力键集合 ' + index);
    }
    assert.equal(styleSignature({ ...a }, stats, 'new'), baselineOf(a), '淘汰后旧 schema A 仍与基线一致');
    assert.equal(styleSignature({ ...b }, stats, 'new'), baselineOf(b), '淘汰后旧 schema B 仍与基线一致');
    assert.ok((Number(stats.styleSigContentHits) || 0) > 0, '命中计数有值');
  } finally {
    delete globalThis.__typoraDisableDeckOps5;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('DeckOps5：existing 作用域样式签名快路径与基线签名/计数一致（WeakMap/内容命中/原地 mutate/键序）', () => {
  resetGlobals();
  delete globalThis.__typoraDisableDeckOps5;
  delete globalThis.__typoraDisableDeckOps2;
  delete globalThis.__typoraDisableDeckOps3;
  delete globalThis.__typoraDisableDeckOps4;
  delete globalThis.__typoraDisableNewNodeStyleSigCache;
  delete globalThis.__typoraDisableStyleSigLastHit;
  delete globalThis.__typoraOpsPrepDeep;
  const baselineOf = (style) => styleSignature({ ...style }, null, '');
  const a = { fontSize: '14px', color: 'red', lineHeight: '20px', fontWeight: '700', marginTop: '1px', paddingLeft: '2px', opacity: '0.9', zIndex: '3' };
  const expectedBlue = baselineOf({ ...a, color: 'blue' });
  const expectedGreen = baselineOf({ ...a, color: 'green' });
  const expectedA = baselineOf(a);
  const expectedUndef = baselineOf({ fontSize: '14px', color: undefined, marginTop: '1px' });
  const run = (disabled) => {
    delete globalThis.__typoraDisableDeckOps5;
    if (disabled) globalThis.__typoraDisableDeckOps5 = true;
    const stats = {};
    const out = {};
    const first = { ...a };
    out.a1 = styleSignature(first, stats, 'existing');
    out.a2 = styleSignature(first, stats, 'existing');
    const second = { ...a };
    out.a3 = styleSignature(second, stats, 'existing');
    const blue = { ...a };
    blue.color = 'blue';
    out.a4 = styleSignature(blue, stats, 'existing');
    const blueAgain = { ...a };
    blueAgain.color = 'blue';
    out.a4b = styleSignature(blueAgain, stats, 'existing');
    const green = { ...a };
    green.color = 'green';
    out.a4c = styleSignature(green, stats, 'existing');
    out.a5 = styleSignature(second, stats, 'existing');
    const reversed = {};
    for (const key of Object.keys(a).reverse()) reversed[key] = a[key];
    out.rev = styleSignature(reversed, stats, 'existing');
    const empty = {};
    out.empty1 = styleSignature(empty, stats, 'existing');
    out.empty2 = styleSignature(empty, stats, 'existing');
    out.undef = styleSignature({ fontSize: '14px', color: undefined, marginTop: '1px' }, stats, 'existing');
    return { out, stats };
  };
  try {
    const off = run(true);
    const on = run(false);
    assert.equal(on.out.a1, expectedA, '首次 existing 签名与基线一致');
    assert.equal(on.out.a2, expectedA, '同对象 WeakMap 命中签名不变');
    assert.equal(on.out.a3, expectedA, '新对象同值内容命中签名一致');
    assert.equal(on.out.a4, expectedBlue, '新值对象内容未命中时签名与基线一致');
    assert.equal(on.out.a4b, expectedBlue, '新值再次命中内容缓存签名与基线一致');
    assert.equal(on.out.a4c, expectedGreen, '另一种新值签名与基线一致');
    assert.equal(on.out.a5, expectedA, '同对象 WeakMap 命中保持基线签名');
    assert.equal(on.out.rev, expectedA, '反转键序签名与基线一致');
    assert.equal(on.out.empty1, '[]', '空样式签名与基线一致');
    assert.equal(on.out.empty2, '[]', '空样式再次命中仍为基线签名');
    assert.equal(on.out.undef, expectedUndef, '含 undefined 值样式回退基线签名一致');
    for (const key of ['a1','a2','a3','a4','a4b','a4c','a5','rev','empty1','empty2','undef']) assert.equal(on.out[key], off.out[key], key + ' 开/关签名逐字一致');
    for (const key of ['styleSigCalls','styleSigBuilds','styleSigCacheHits','styleSigPairsTotal']) {
      assert.equal(Number(on.stats[key]) || 0, Number(off.stats[key]) || 0, key + ' 开/关计数一致');
    }
  } finally {
    delete globalThis.__typoraDisableDeckOps5;
    delete globalThis.__typoraDisableDeckOps2;
    delete globalThis.__typoraDisableDeckOps3;
    delete globalThis.__typoraDisableDeckOps4;
    delete globalThis.__typoraDisableNewNodeStyleSigCache;
    delete globalThis.__typoraDisableStyleSigLastHit;
    delete globalThis.__typoraOpsPrepDeep;
    resetGlobals();
  }
});

test('DeckOps6：__typoraDisableDeckOps6 回退 wire/响应逐字节一致，14 帧显式分配与计数对账', async () => {
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const clearDeckFlags = () => {
    for (const flag of [
      '__typoraDisableDeckOps2', '__typoraDisableDeckOps3', '__typoraDisableDeckOps4', '__typoraDisableDeckOps5',
      '__typoraDisableDeckOps6', '__typoraDisableBundleEncodeReuse', '__typoraDisableNewTextBundleBuildCache',
      '__typoraDisableNewNodeStyleSigCache', '__typoraDisableStyleSigLastHit', '__typoraDisableByteWriterPrealloc',
      '__typoraDisableByteWriterFastPath', '__typoraOpsPrepDeep',
    ]) delete globalThis[flag];
  };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (disabled, deep) => {
    resetGlobals();
    clearDeckFlags();
    if (disabled) globalThis.__typoraDisableDeckOps6 = true; else delete globalThis.__typoraDisableDeckOps6;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const treeKey = 'deck_ops6_quota14';
    const step = (name, fn) => {
      const detail = {};
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]/div[4]'], upsert: req.nodes }, detail);
    });
    step('readd-after-delete', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      tree.label.colSpan = 2;
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses };
  };
  const compareCounters = (a, b, label) => {
    for (const name of Object.keys(b.details)) {
      assertDeck6DeterministicCounters(a.details[name], b.details[name], label + '.' + name);
    }
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    assert.equal(Object.keys(off.details).length, 14, '14 帧场景完整');
    for (const arm of [on, offDeep, onDeep]) {
      assert.equal(arm.frames.length, off.frames.length, '四臂 wire 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), 'DeckOps6 input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), 'DeckOps6 output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.responses)), JSON.parse(JSON.stringify(off.responses)), 'DeckOps6 四臂响应一致');
    }
    compareCounters(on, off, 'level0');
    compareCounters(onDeep, offDeep, 'deep');
    assert.equal(on.details.full.opsPrepDeckOps6, true, '开态 Full 标记 DeckOps6');
    assert.equal(on.details['add-new'].opsPrepDeckOps6, true, '开态 Delta 标记 DeckOps6');
    assert.equal(off.details['add-new'].opsPrepDeckOps6, undefined, '回退态不标记 DeckOps6');
    assert.equal(onDeep.details['add-new'].opsPrepDeckOps6, true, '开态深剖析也标记 DeckOps6');
    assert.equal(offDeep.details['add-new'].opsPrepDeep, true, '回退态深剖析开');
    assert.equal(onDeep.details['add-new'].opsPrepDeep, true, '开态深剖析开');
    assert.ok(onDeep.details['add-new'].opsPrepNewPrepareMs > 0, '开态深剖析 NewPrepare 有计时');
    assert.equal(onDeep.details['add-new'].opsPrepInternEncodeCalls, offDeep.details['add-new'].opsPrepInternEncodeCalls, '深剖析 InternEncodeCalls 对账');
    assert.equal(onDeep.details['add-new'].opsPrepInternEncodeBytes, offDeep.details['add-new'].opsPrepInternEncodeBytes, '深剖析 InternEncodeBytes 对账');
    const allocOff = Object.values(off.details).reduce((sum, d) => sum + (Number(d.materializeAllocations) || 0), 0);
    const allocOn = Object.values(on.details).reduce((sum, d) => sum + (Number(d.materializeAllocations) || 0), 0);
    assert.equal(allocOff, 104, '回退态 14 帧显式分配合计 104');
    assert.equal(allocOn, 104, '开态 14 帧显式分配合计 104');
  } finally {
    clearDeckFlags();
    resetGlobals();
  }
});

test('DeckOps6：大帧混合新节点/既有文本复用/Unicode/元素/首行文本 wire 与计数开/关对账', async () => {
  const VP = { width: 390, height: 844 };
  const tm = { width: 20, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 };
  const fm = { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 };
  const inlineText = (text, extra = {}) => ({
    type: 'text', width: 10 + Array.from(String(text)).length, ascent: 14, descent: 4, normalLineHeight: 20,
    trimWidth: null, strutAscent: 14, text, textOffset: 0, advances: [5, 5], lineAscent: 14,
    lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20, firstLine: null, ...extra,
  });
  const mkNode = (nodePath, parent, order, tag, style, text, inline, extra = {}) => ({
    path: nodePath, parent, orderIndex: order, tag, style, text,
    textMetrics: { ...tm }, fontMetrics: { ...fm }, metricsRev: 7, inline,
    colSpan: 1, rowSpan: 1, intrinsic: null, transformContainingBlock: false, firstLine: null, ...extra,
  });
  const styleVariants = [
    { display: 'block', width: '10px', height: '20px', fontSize: '14px', lineHeight: '20px', fontFamily: 'sans-serif' },
    { display: 'block', width: '11px', height: '20px', fontSize: '14px', lineHeight: '20px', fontFamily: 'sans-serif', marginTop: '1px' },
    { display: 'flex', width: '12px', height: '20px', fontSize: '14px', lineHeight: '20px', fontFamily: 'sans-serif', justifyContent: 'center' },
    { display: 'block', width: '13px', height: '20px', fontSize: '14px', lineHeight: '20px', fontFamily: 'sans-serif', paddingLeft: '2px' },
    { display: 'block', width: '14px', height: '20px', fontSize: '14px', lineHeight: '20px', fontFamily: 'sans-serif', marginLeft: '3px' },
  ];
  const firstLine = {
    width: 10, ascent: 14, descent: 4, normalLineHeight: 20, trimWidth: 8,
    strutAscent: 14, naturalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, advances: [5, 5],
  };
  const buildInitial = () => {
    const root = mkNode('root', null, 0, 'div', { display: 'block', width: '390px', height: '844px', position: 'relative' }, '', null);
    const atom = mkNode('root/atom', 'root', 400, 'span', { display: 'inline-block', width: '8px', height: '8px' }, '', null);
    const oldNodes = [];
    for (let i = 0; i < 9; i += 1) {
      oldNodes.push(mkNode('root/old' + i, 'root', 401 + i, 'div',
        { display: 'block', width: '20px', height: '20px', marginTop: (i + 1) + 'px' },
        'O' + i, [inlineText('o' + i)]));
    }
    return { root, atom, oldNodes };
  };
  const buildDelta = (oldNodes) => {
    const upsert = [];
    for (let i = 0; i < 311; i += 1) {
      const g = i % 90;
      let text = 'T' + g;
      let inline;
      if (i === 1) {
        inline = [{ type: 'element', path: 'root/atom' }, inlineText('elem')];
      } else if (i === 2) {
        inline = [inlineText('wrap', { firstLine: { ...firstLine, advances: firstLine.advances.slice() } })];
      } else if (i === 3) {
        text = '中文😀';
        inline = [inlineText('中文'), inlineText('emoji😀')];
      } else {
        inline = [inlineText('t' + g), inlineText('u' + g)];
      }
      const style = i === 4
        ? { ...styleVariants[0], fontFamily: '微软雅黑' }
        : { ...styleVariants[i % styleVariants.length] };
      upsert.push(mkNode('root/new' + i, 'root', i, 'div', style, text, inline));
    }
    for (let i = 0; i < 8; i += 1) {
      const old = oldNodes[i];
      const changed = i < 7;
      upsert.push(mkNode(old.path, 'root', old.orderIndex, 'div',
        { ...old.style, marginTop: (i + 5) + 'px' },
        changed ? 'T' + i : old.text,
        changed ? [inlineText('t' + i), inlineText('u' + i)] : [inlineText('o' + i)]));
    }
    return { upsert, remove: ['root/old8'] };
  };
  const clearDeckFlags = () => {
    for (const flag of [
      '__typoraDisableDeckOps2', '__typoraDisableDeckOps3', '__typoraDisableDeckOps4', '__typoraDisableDeckOps5',
      '__typoraDisableDeckOps6', '__typoraDisableBundleEncodeReuse', '__typoraDisableNewTextBundleBuildCache',
      '__typoraDisableNewNodeStyleSigCache', '__typoraDisableStyleSigLastHit', '__typoraDisableByteWriterPrealloc',
      '__typoraDisableByteWriterFastPath', '__typoraOpsPrepDeep',
    ]) delete globalThis[flag];
  };
  const run = async (disabled, deep) => {
    resetGlobals();
    clearDeckFlags();
    if (disabled) globalThis.__typoraDisableDeckOps6 = true; else delete globalThis.__typoraDisableDeckOps6;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const { root, atom, oldNodes } = buildInitial();
    const treeKey = 'deck_ops6_large_mixed';
    const initDetail = {};
    const initResponse = kernel.layout({ tree: treeKey, viewport: VP, nodes: [root, atom, ...oldNodes] }, initDetail);
    const { upsert, remove } = buildDelta(oldNodes);
    const deltaDetail = {};
    const deltaResponse = kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove, upsert }, deltaDetail);
    return { frames, initDetail, initResponse, deltaDetail, deltaResponse };
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    for (const arm of [on, offDeep, onDeep]) {
      assert.equal(arm.frames.length, off.frames.length, '大帧 wire 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), '大帧 input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), '大帧 output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.initResponse)), JSON.parse(JSON.stringify(off.initResponse)), '大帧 init 响应一致');
      assert.deepEqual(JSON.parse(JSON.stringify(arm.deltaResponse)), JSON.parse(JSON.stringify(off.deltaResponse)), '大帧 delta 响应一致');
    }
    const compareDetail = (a, b, label) => {
      assertDeck6DeterministicCounters(a, b, label);
    };
    compareDetail(on.initDetail, off.initDetail, 'large.init');
    compareDetail(on.deltaDetail, off.deltaDetail, 'large.delta');
    compareDetail(onDeep.initDetail, offDeep.initDetail, 'largeDeep.init');
    compareDetail(onDeep.deltaDetail, offDeep.deltaDetail, 'largeDeep.delta');
    assert.equal(on.initDetail.opsPrepDeckOps6, true, '大帧 Full 标记 DeckOps6');
    assert.equal(on.deltaDetail.opsPrepDeckOps6, true, '大帧 Delta 标记 DeckOps6');
    assert.equal(off.deltaDetail.opsPrepDeckOps6, undefined, '大帧回退态不标记 DeckOps6');
    assert.ok(off.deltaDetail.newTextBuildCacheHits > 0, '大帧有新文本构建缓存命中');
    assert.equal(on.deltaDetail.newTextBuildCacheHits, off.deltaDetail.newTextBuildCacheHits, '大帧新文本构建缓存命中数对账');
    assert.ok(off.deltaDetail.existingTextBuildCalls > 0, '大帧既有节点文本构建计数有值');
    assert.equal(on.deltaDetail.existingTextBuildCalls, off.deltaDetail.existingTextBuildCalls, '大帧既有节点文本构建计数对账');
    assert.equal(onDeep.deltaDetail.opsPrepInternEncodeCalls, offDeep.deltaDetail.opsPrepInternEncodeCalls, '大帧深剖析 InternEncodeCalls 对账');
    assert.equal(onDeep.deltaDetail.opsPrepInternEncodeBytes, offDeep.deltaDetail.opsPrepInternEncodeBytes, '大帧深剖析 InternEncodeBytes 对账');
  } finally {
    clearDeckFlags();
    resetGlobals();
  }
});

test('DeckOps6：既有开关逐一叠加时 wire/响应/计数仍与关态回退一致', async () => {
  const VP = { width: 800, height: 600 };
  const allFlags = [
    '__typoraDisableDeckOps2', '__typoraDisableDeckOps3', '__typoraDisableDeckOps4', '__typoraDisableDeckOps5',
    '__typoraDisableDeckOps6', '__typoraDisableBundleEncodeReuse', '__typoraDisableNewTextBundleBuildCache',
    '__typoraDisableNewNodeStyleSigCache', '__typoraDisableStyleSigLastHit', '__typoraDisableByteWriterPrealloc',
    '__typoraDisableByteWriterFastPath', '__typoraDisableTypedCompiledStyle', '__typoraDisableTemplateCache',
    '__typoraDisableStyleEncodeCache', '__typoraOpsPrepDeep',
  ];
  const extraFlags = [
    null, '__typoraDisableDeckOps2', '__typoraDisableDeckOps3', '__typoraDisableDeckOps4', '__typoraDisableDeckOps5',
    '__typoraDisableBundleEncodeReuse', '__typoraDisableNewTextBundleBuildCache', '__typoraDisableNewNodeStyleSigCache',
    '__typoraDisableStyleSigLastHit', '__typoraDisableByteWriterPrealloc', '__typoraDisableByteWriterFastPath',
    '__typoraDisableTypedCompiledStyle', '__typoraDisableTemplateCache', '__typoraDisableStyleEncodeCache',
  ];
  const run = async (disabled, extraFlag) => {
    resetGlobals();
    for (const flag of allFlags) delete globalThis[flag];
    if (extraFlag) globalThis[extraFlag] = true;
    if (disabled) globalThis.__typoraDisableDeckOps6 = true; else delete globalThis.__typoraDisableDeckOps6;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const tree = buildHudTree();
    const treeKey = 'deck_ops6_flags_' + String(extraFlag || 'base');
    const details = {};
    const responses = {};
    const step = (name, fn) => {
      const detail = {};
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px', fontFamily: '微软雅黑' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses };
  };
  try {
    for (const flag of extraFlags) {
      const off = await run(true, flag);
      const on = await run(false, flag);
      const label = String(flag || 'default');
      assert.equal(on.frames.length, off.frames.length, label + ' 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(on.frames[index].input.equals(off.frames[index].input), label + ' input frame ' + index + ' 逐字节一致');
        assert.ok(on.frames[index].output.equals(off.frames[index].output), label + ' output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(on.responses)), JSON.parse(JSON.stringify(off.responses)), label + ' 响应一致');
      for (const name of Object.keys(off.details)) {
        const od = off.details[name];
        const nd = on.details[name];
        assertDeck6DeterministicCounters(nd, od, label + '.' + name);
        assert.equal(nd.opsPrepDeckOps6, true, label + '.' + name + ' 开态标记 DeckOps6');
        assert.equal(od.opsPrepDeckOps6, undefined, label + '.' + name + ' 回退态不标记 DeckOps6');
      }
    }
  } finally {
    for (const flag of allFlags) delete globalThis[flag];
    resetGlobals();
  }
});

test('DeckOps7：__typoraDisableDeckOps7 回退 wire/响应逐字节一致，14 帧显式分配与计数对账', async () => {
  const VP = { width: 800, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const clearDeckFlags = () => {
    for (const flag of [
      '__typoraDisableDeckOps2', '__typoraDisableDeckOps3', '__typoraDisableDeckOps4', '__typoraDisableDeckOps5',
      '__typoraDisableDeckOps6', '__typoraDisableDeckOps7', '__typoraDisableBundleEncodeReuse', '__typoraDisableNewTextBundleBuildCache',
      '__typoraDisableNewNodeStyleSigCache', '__typoraDisableStyleSigLastHit', '__typoraDisableByteWriterPrealloc',
      '__typoraDisableByteWriterFastPath', '__typoraOpsPrepDeep',
    ]) delete globalThis[flag];
  };
  const buildScenarioTree = () => {
    const tree = buildHudTree();
    const extraA = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('A'));
    const extraB = el('div', { fontSize: '14px', lineHeight: '20px', marginTop: '6px' }, [], textOf('B'));
    return { tree, extraA, extraB };
  };
  const run = async (disabled, deep) => {
    resetGlobals();
    clearDeckFlags();
    if (disabled) globalThis.__typoraDisableDeckOps7 = true; else delete globalThis.__typoraDisableDeckOps7;
    if (deep) globalThis.__typoraOpsPrepDeep = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const { tree, extraA, extraB } = buildScenarioTree();
    const details = {};
    const responses = {};
    const treeKey = 'deck_ops7_quota14';
    const step = (name, fn) => {
      const detail = {};
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
    };
    step('full', (detail) => kernel.layout({ ...buildRequest(tree.body, VP, measureOptions), tree: treeKey }, detail));
    step('empty', (detail) => kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [] }, detail));
    step('text-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100';
      tree.numText.textContent = '100';
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('box-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '18px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('add-new', (detail) => {
      tree.hud.children.push(extraA, extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('move', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      const nodes = req.nodes.map((node) => (node.path === 'body/div[1]/div[1]' ? { ...node, orderIndex: 9 } : node));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: nodes }, detail);
    });
    step('move-back', (detail) => {
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-single-tail', (detail) => {
      tree.hud.children.splice(tree.hud.children.indexOf(extraB), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]/div[4]'], upsert: req.nodes }, detail);
    });
    step('readd-after-delete', (detail) => {
      tree.hud.children.push(extraB);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('remove-subtree', (detail) => {
      tree.body.children.splice(tree.body.children.indexOf(tree.hud), 1);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: ['body/div[1]'], upsert: req.nodes }, detail);
    });
    step('readd-subtree', (detail) => {
      tree.body.children.push(tree.hud);
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('needfull', (detail) => {
      tree.label.colSpan = 2;
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('post-full-style', (detail) => {
      tree.num.style = { ...tree.num.style, marginLeft: '3px' };
      const req = buildRequest(tree.body, VP, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    step('viewport', (detail) => {
      tree.labelText.text = 'BACK';
      tree.labelText.textContent = 'BACK';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: treeKey, viewport: VP2, reset: false, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses };
  };
  const compareCounters = (a, b, label) => {
    for (const name of Object.keys(b.details)) {
      assertDeck6DeterministicCounters(a.details[name], b.details[name], label + '.' + name);
    }
  };
  try {
    const off = await run(true, false);
    const on = await run(false, false);
    const offDeep = await run(true, true);
    const onDeep = await run(false, true);
    assert.equal(Object.keys(off.details).length, 14, '14 帧场景完整');
    for (const arm of [on, offDeep, onDeep]) {
      assert.equal(arm.frames.length, off.frames.length, '四臂 wire 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(arm.frames[index].input.equals(off.frames[index].input), 'DeckOps7 input frame ' + index + ' 逐字节一致');
        assert.ok(arm.frames[index].output.equals(off.frames[index].output), 'DeckOps7 output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(arm.responses)), JSON.parse(JSON.stringify(off.responses)), 'DeckOps7 四臂响应一致');
    }
    compareCounters(on, off, 'level0');
    compareCounters(onDeep, offDeep, 'deep');
    assert.equal(on.details.full.opsPrepDeckOps7, true, '开态 Full 标记 DeckOps7');
    assert.equal(on.details['add-new'].opsPrepDeckOps7, true, '开态 Delta 标记 DeckOps7');
    assert.equal(off.details['add-new'].opsPrepDeckOps7, undefined, '回退态不标记 DeckOps7');
    assert.equal(onDeep.details['add-new'].opsPrepDeckOps7, true, '开态深剖析也标记 DeckOps7');
    assert.equal(offDeep.details['add-new'].opsPrepDeep, true, '回退态深剖析开');
    assert.equal(onDeep.details['add-new'].opsPrepDeep, true, '开态深剖析开');
    const allocOff = Object.values(off.details).reduce((sum, d) => sum + (Number(d.materializeAllocations) || 0), 0);
    const allocOn = Object.values(on.details).reduce((sum, d) => sum + (Number(d.materializeAllocations) || 0), 0);
    assert.equal(allocOff, 104, '回退态 14 帧显式分配合计 104');
    assert.equal(allocOn, 104, '开态 14 帧显式分配合计 104');
  } finally {
    clearDeckFlags();
    resetGlobals();
  }
});

test('DeckOps7：大帧累加器阈值、既有文本直通 intern 与重复文本回退计数对账', async () => {
  const VP = { width: 390, height: 844 };
  const tm = { width: 20, ascent: 14, descent: 4, normalLineHeight: 20, xHeight: 7, strutAscent: 14, lineAscent: 14, lineBoxHeight: 20 };
  const fm = { ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, lineAscent: 14, lineBoxHeight: 20, primaryNormalLineHeight: 20, primaryLineAscent: 14 };
  const inlineText = (text) => ({
    type: 'text', width: 10 + String(text).length, ascent: 14, descent: 4, normalLineHeight: 20,
    trimWidth: null, strutAscent: 14, text, textOffset: 0, advances: [5, 5], lineAscent: 14,
    lineBoxHeight: 20, advanceOnly: false, naturalLineHeight: 20, firstLine: null,
  });
  const mkNode = (nodePath, parent, order, style, text) => ({
    path: nodePath, parent, orderIndex: order, tag: 'div', style, text,
    textMetrics: { ...tm }, fontMetrics: { ...fm }, metricsRev: 7, inline: [inlineText(text)],
    colSpan: 1, rowSpan: 1, intrinsic: null, transformContainingBlock: false, firstLine: null,
  });
  const rootStyle = { display: 'block', width: '390px', height: '844px', position: 'relative' };
  const oldStyle = (i) => ({ display: 'block', width: '20px', height: '20px', marginTop: (i + 1) + 'px' });
  const newStyle = (i) => ({ display: 'block', width: (30 + i) + 'px', height: '20px', marginLeft: (i % 3) + 'px', fontSize: '14px', lineHeight: '20px' });
  const clearDeckFlags = () => {
    for (const flag of [
      '__typoraDisableDeckOps2', '__typoraDisableDeckOps3', '__typoraDisableDeckOps4', '__typoraDisableDeckOps5',
      '__typoraDisableDeckOps6', '__typoraDisableDeckOps7', '__typoraDisableBundleEncodeReuse', '__typoraDisableNewTextBundleBuildCache',
      '__typoraDisableNewNodeStyleSigCache', '__typoraDisableStyleSigLastHit', '__typoraDisableByteWriterPrealloc',
      '__typoraDisableByteWriterFastPath', '__typoraOpsPrepDeep',
    ]) delete globalThis[flag];
  };
  const run = async (disabled) => {
    resetGlobals();
    clearDeckFlags();
    if (disabled) globalThis.__typoraDisableDeckOps7 = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const wasm = instance.exports;
    const frames = [];
    const wrapped = {
      memory: wasm.memory,
      alloc: (...args) => wasm.alloc(...args),
      result_ptr: () => wasm.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(wasm.memory.buffer, pointer, length));
        const outLen = wasm.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const kernel = createWasmKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const treeKey = 'deck_ops7_large';
    const details = {};
    const responses = {};
    const step = (name, fn) => {
      const detail = {};
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
    };
    const root = mkNode('root', null, 0, rootStyle, '');
    const oldNodes = [0, 1, 2, 3].map((i) => mkNode('root/old' + i, 'root', 10 + i, oldStyle(i), 'A' + i));
    step('full', (detail) => kernel.layout({ tree: treeKey, viewport: VP, nodes: [root, ...oldNodes] }, detail));
    step('large', (detail) => {
      const upsert = [];
      for (let i = 0; i < 10; i += 1) upsert.push(mkNode('root/new' + i, 'root', 100 + i, newStyle(i), 'N' + (i % 3)));
      for (let i = 0; i < 4; i += 1) upsert.push(mkNode('root/old' + i, 'root', 10 + i, { ...oldStyle(i), marginTop: (i + 7) + 'px' }, 'A' + (i + 1)));
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert }, detail);
    });
    step('small-new', (detail) => {
      const node = mkNode('root/single', 'root', 200, newStyle(5), 'S');
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [node] }, detail);
    });
    step('small-text', (detail) => {
      const node = mkNode('root/old0', 'root', 10, { ...oldStyle(0), marginTop: '7px' }, 'A2');
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [node] }, detail);
    });
    step('small-repeat', (detail) => {
      const node = mkNode('root/old0', 'root', 10, { ...oldStyle(0), marginTop: '7px' }, 'A1');
      return kernel.layoutDelta({ tree: treeKey, viewport: VP, reset: false, remove: [], upsert: [node] }, detail);
    });
    return { frames, details, responses };
  };
  try {
    const off = await run(true);
    const on = await run(false);
    assert.equal(off.details.large.upserts, 14, '大帧 14 upsert 触发累加器路径');
    assert.equal(off.details['small-text'].upserts, 1, '小帧 1 upsert 走无累加器路径');
    assert.equal(on.frames.length, off.frames.length, '帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), 'DeckOps7 input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), 'DeckOps7 output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.responses)), JSON.parse(JSON.stringify(off.responses)), 'DeckOps7 大帧/小帧响应一致');
    for (const name of Object.keys(off.details)) {
      assertDeck6DeterministicCounters(on.details[name], off.details[name], 'large.' + name);
      assert.equal(on.details[name].opsPrepDeckOps7, true, name + ' 开态标记 DeckOps7');
      assert.equal(off.details[name].opsPrepDeckOps7, undefined, name + ' 回退态不标记 DeckOps7');
    }
    assert.ok(off.details.large.existingTextBuildCalls >= 1, '大帧既有点文本构建路径');
    assert.ok(off.details['small-text'].internCalls >= 1, '小帧既有文本 intern 路径');
  } finally {
    clearDeckFlags();
    resetGlobals();
  }
});

// DeckOps8 event fast path test helpers
const EVENT_FAST_FLAGS = [
  '__typoraDisableEventFastPath', '__typoraDisableTemplateCache', '__typoraDisablePrewarm',
  '__typoraPrewarmDisabledStages', '__typoraPrewarmWarmAdvances', '__typoraOpsPrepDeep',
];
function clearEventFastFlags() {
  for (const flag of EVENT_FAST_FLAGS) delete globalThis[flag];
}
function buildEventWarmCard() {
  const labelText = textOf('AB');
  const label = el('div', { display: 'block', fontSize: '15px', lineHeight: '20px' }, [], labelText);
  const card = el('div', {
    display: 'block', overflow: 'hidden', boxSizing: 'border-box', width: '240px',
    margin: '4px', padding: '4px', borderWidth: '1px', borderStyle: 'solid', fontSize: '15px', lineHeight: '20px',
  }, [label]);
  const body = el('body', { display: 'block', width: '480px', fontSize: '15px', lineHeight: '20px' }, [card]);
  return { body, card, label, labelText };
}
function makeEventPreinitDetail() {
  return {
    opsPrepMs: 0, opsPrepStateMs: 0, opsPrepSplitMs: 0, opsPrepNewLoopMs: 0, opsPrepExistingLoopMs: 0, opsPrepCommitMs: 0,
    opsPrepDeep: 0, opsPrepNewTextBuildMs: 0, opsPrepInternEncodeCalls: 0, decodeErrors: 0,
    jsonEncodeMs: 0, jsonParseMs: 0, wasmCallMs: 0, materializeMs: 0,
    cloneEntries: 0, cloneEntriesBaseline: 0, metaOverlayWrites: 0, sentStylesAdded: 0, sentTextsAdded: 0,
    removeSetAllocations: 0, removedMapAllocations: 0, removalSorts: 0, removalSortsBaseline: 0,
    newNodeSorts: 0, newNodeSortsBaseline: 0, removeCount: 0, topRemovalsCount: 0, upserts: 0,
    oldEntriesCount: 0, newNodesCount: 0, textChanged: 0, textBuilds: 0, textReuseHits: 0, textRefHits: 0,
    textCompareHits: 0, textCompareSkipped: 0, styleSigCalls: 0, styleSigBuilds: 0, styleSigCacheHits: 0,
    styleSigReuseHits: 0, extraKeyChecks: 0, extraKeyReuseHits: 0, textOpChecks: 0, textOpAdded: 0,
    textRefChecks: 0, textDeepChecks: 0, textDeepFailText: 0, textDeepFailMetricsRev: 0, textDeepFailInline: 0,
    textDeepFailTextMetrics: 0, textDeepFailFontMetrics: 0, textInlineEntriesCompared: 0, textMetricFieldsCompared: 0,
    existingTextBuildCalls: 0, textInlineEntriesBuilt: 0, internCalls: 0, internCreated: 0, internTotalBytes: 0, internKeyChars: 0,
    opsTotal: 0, opsPushCalls: 0, opsSetText: 0, opsUpsertText: 0, opsInsertNode: 0, opsUpsertStyle: 0, opsSetStyle: 0,
    prepCommitCalls: 0, prepCommitMetaEntries: 0, prepCommitStyleEntries: 0, prepCommitTextEntries: 0,
    byteWriterNewCalls: 0, byteWriterReuseCalls: 0, byteWriterFastPathFinishes: 0, byteWriterViewFinishes: 0,
    inputBytes: 0, outputBytes: 0, responseBytes: 0, kernelCalls: 0, responseNodes: 0, changedBoxes: 0, changedLines: 0, kernelRemoved: 0,
    templateHits: 0, templateMisses: 0, templateEntries: 0, templateBytes: 0,
    cacheHits: 0, cacheMisses: 0, invalidatedNodes: 0, reflowNodes: 0,
    materializeLinesCopyCalls: 0, materializeLineCopies: 0, materializeLineArrays: 0, materializeBoxCopies: 0,
    materializeAllocations: 0, materializeNodes: 0, fallbackCount: 0,
  };
}
function assertEventDetailParity(actual, expected, label) {
  const keys = new Set([...Object.keys(actual || {}), ...Object.keys(expected || {})]);
  for (const key of keys) {
    if (key.endsWith('Ms') || key === 'opsPrepEventFastPath') continue;
    const a = actual ? actual[key] : undefined;
    const b = expected ? expected[key] : undefined;
    if (typeof a === 'number' || typeof b === 'number') {
      assert.equal(Number(a) || 0, Number(b) || 0, label + '.' + key + ' 计数/状态对账');
    } else {
      assert.equal(a, b, label + '.' + key + ' 标记对账');
    }
  }
}
let deck8KernelModuleSeq = 0;
async function importFreshEventKernel() {
  deck8KernelModuleSeq += 1;
  const url = new URL('../src/layout/wasm-kernel.js', import.meta.url);
  url.searchParams.set('deck8_arm', String(deck8KernelModuleSeq));
  return (await import(url.href)).createWasmKernel;
}
function eventFastFrames(wrapped) {
  return {
    memory: wrapped.memory,
    alloc: (...args) => wrapped.alloc(...args),
    result_ptr: () => wrapped.result_ptr(),
    kernel_step: (pointer, length) => wrapped.kernel_step(pointer, length),
  };
}

test('DeckOps8：warm 模板 1-upsert 文本事件快路径 on/off wire/响应/计数逐字节一致', async () => {
  const VP = { width: 480, height: 600 };
  const run = async (disabled) => {
    clearEventFastFlags();
    if (disabled) globalThis.__typoraDisableEventFastPath = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    const frames = [];
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length));
        const outLen = exp.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(exp.memory.buffer, exp.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const createIsolatedKernel = await importFreshEventKernel();
    const kernel = createIsolatedKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const warmTree = buildEventWarmCard();
    const warmReq = buildRequest(warmTree.body, VP, measureOptions);
    const cardEntry = warmReq.nodes.find((n) => n && n.tag === 'div' && n.path.split('/').length === 2);
    const warm = kernel.warmTemplateFrame({
      treeKey: 'deck8_warm', viewport: VP, entries: warmReq.nodes,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(warm.ok, true, 'DeckOps8 warm 成功');
    assert.ok(warm.templateEntries >= 1, 'DeckOps8 warm 模板条目存在');
    const tree = buildHudTree();
    const initReq = buildRequest(tree.body, VP, measureOptions);
    const numPath = initReq.nodes.find((n) => n && n.text === '0').path;
    const labelPath = initReq.nodes.find((n) => n && n.text === 'SCORE').path;
    const details = {};
    const responses = {};
    const stepFrames = {};
    const templateStats = {};
    const step = (name, fn) => {
      const detail = {};
      const before = frames.length;
      const response = fn(detail);
      details[name] = detail;
      responses[name] = response;
      stepFrames[name] = frames.length - before;
      templateStats[name] = kernel.getTemplateStats();
    };
    const nodeAt = (path, buildViewport = VP) => {
      const req = buildRequest(tree.body, buildViewport, measureOptions);
      return req.nodes.find((n) => n.path === path);
    };
    step('full', (detail) => kernel.layout({ ...initReq, tree: 'deck8_live' }, detail));
    step('text-timer', (detail) => {
      tree.numText.text = '100'; tree.numText.textContent = '100';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [nodeAt(numPath)] }, detail);
    });
    step('text-repeat', (detail) => {
      tree.numText.text = '0'; tree.numText.textContent = '0';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [nodeAt(numPath)] }, detail);
    });
    step('text-unicode', (detail) => {
      tree.numText.text = '中文😀'; tree.numText.textContent = '中文😀';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [nodeAt(numPath)] }, detail);
    });
    step('label-text', (detail) => {
      tree.labelText.text = 'S1'; tree.labelText.textContent = 'S1';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [nodeAt(labelPath)] }, detail);
    });
    step('event-noop', (detail) => kernel.layoutDelta({
      tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [nodeAt(numPath)],
    }, detail));
    step('text-metrics', (detail) => {
      const node = nodeAt(numPath);
      const metrics = { ...node.textMetrics, width: (Number(node.textMetrics.width) || 0) + 5 };
      return kernel.layoutDelta({
        tree: 'deck8_live', viewport: VP, reset: false, remove: [],
        upsert: [{ ...node, textMetrics: metrics }],
      }, detail);
    });
    step('style-text', (detail) => {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '222'; tree.numText.textContent = '222';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [nodeAt(numPath)] }, detail);
    });
    step('move-text', (detail) => {
      tree.numText.text = '333'; tree.numText.textContent = '333';
      const node = nodeAt(numPath);
      const moved = { ...node, orderIndex: (Number(node.orderIndex) || 0) + 7 };
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [moved] }, detail);
    });
    step('multi-upsert', (detail) => {
      tree.numText.text = '444'; tree.numText.textContent = '444';
      tree.labelText.text = 'T2'; tree.labelText.textContent = 'T2';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: [], upsert: [nodeAt(labelPath), nodeAt(numPath)] }, detail);
    });
    step('remove-plus-text', (detail) => {
      tree.numText.text = '555'; tree.numText.textContent = '555';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP, reset: false, remove: ['body/missing-remove-guard'], upsert: [nodeAt(numPath)] }, detail);
    });
    const VP2 = { width: 640, height: 480 };
    step('viewport', (detail) => {
      tree.numText.text = '666'; tree.numText.textContent = '666';
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP2, reset: false, remove: [], upsert: [nodeAt(numPath, VP2)] }, detail);
    });
    step('reset', (detail) => {
      tree.numText.text = '777'; tree.numText.textContent = '777';
      const req = buildRequest(tree.body, VP2, measureOptions);
      return kernel.layoutDelta({ tree: 'deck8_live', viewport: VP2, reset: true, remove: [], upsert: req.nodes }, detail);
    });
    return { frames, details, responses, stepFrames, templateStats };
  };
  try {
    const off = await run(true);
    const on = await run(false);
    assert.equal(on.frames.length, off.frames.length, 'DeckOps8 帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), 'DeckOps8 input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), 'DeckOps8 output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.responses)), JSON.parse(JSON.stringify(off.responses)), 'DeckOps8 响应一致');
    for (const name of Object.keys(off.responses)) {
      assertResponsesEqual(on.responses[name], off.responses[name], 'DeckOps8 ' + name);
    }
    for (const name of Object.keys(off.details)) {
      assertEventDetailParity(on.details[name], off.details[name], 'DeckOps8.' + name);
      assert.deepEqual(JSON.parse(JSON.stringify(on.templateStats[name])), JSON.parse(JSON.stringify(off.templateStats[name])), 'DeckOps8 template stats ' + name);
    }
    for (const name of ['text-timer', 'text-repeat', 'text-unicode', 'label-text', 'text-metrics']) {
      assert.equal(on.details[name].opsPrepEventFastPath, true, name + ' 快路径触发');
      assert.equal(off.details[name].opsPrepEventFastPath, undefined, name + ' 关态不标记');
    }
    for (const name of ['event-noop', 'style-text', 'move-text', 'multi-upsert', 'remove-plus-text', 'viewport', 'reset']) {
      assert.equal(on.details[name].opsPrepEventFastPath, undefined, name + ' 非快路径场景不触发');
    }
    assert.equal(on.stepFrames['event-noop'], 0, '无变化帧 0 内核调用');
    assert.equal(on.details['text-repeat'].opsTotal, 1, '重复文本仅 SetText op');
    assert.equal(on.details['text-repeat'].opsUpsertText || 0, 0, '重复文本无需 UpsertText');
  } finally {
    clearEventFastFlags();
    resetGlobals();
  }
});

test('DeckOps8：模板/预热/深剖析/Reset/Full/metricsRev/viewport 等回退矩阵 on/off 一致', async () => {
  const VP = { width: 480, height: 600 };
  const VP2 = { width: 640, height: 480 };
  const cases = [
    { name: 'default-warm', expectFast: true },
    { name: 'preinit-detail', expectFast: true, preinitDetail: true },
    { name: 'template-disabled-after-warm', expectFast: false, afterWarm: { __typoraDisableTemplateCache: true } },
    { name: 'prewarm-disabled-after-warm', expectFast: false, afterWarm: { __typoraDisablePrewarm: true } },
    { name: 'prewarm-stages-p3', expectFast: false, afterWarm: { __typoraPrewarmDisabledStages: ['P3'] } },
    { name: 'prewarm-advances-false', expectFast: false, afterWarm: { __typoraPrewarmWarmAdvances: false } },
    { name: 'no-warm-missing-template', expectFast: false, noWarm: true },
    { name: 'deep-fallback', expectFast: false, atEvent: { __typoraOpsPrepDeep: true } },
    { name: 'viewport-change', expectFast: false, event: 'viewport', viewport: VP2 },
    { name: 'reset-full', expectFast: false, event: 'reset' },
    { name: 'metrics-rev-change', expectFast: false, changeMetricsRev: true },
    { name: 'remove-nonempty', expectFast: false, event: 'remove' },
    { name: 'multi-upsert', expectFast: false, event: 'multi' },
    { name: 'new-node', expectFast: false, event: 'new-node' },
    { name: 'style-changed', expectFast: false, event: 'style' },
    { name: 'order-changed', expectFast: false, event: 'move' },
    { name: 'text-noop', expectFast: false, event: 'noop' },
  ];
  const runArm = async (disabled, cfg) => {
    clearEventFastFlags();
    if (disabled) globalThis.__typoraDisableEventFastPath = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    const frames = [];
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length));
        const outLen = exp.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(exp.memory.buffer, exp.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    let currentRev = 7;
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const createIsolatedKernel = await importFreshEventKernel();
    const kernel = createIsolatedKernel(wrapped, { textRegistry: registry, getMetricsRev: () => currentRev });
    let warmEntries = 0;
    if (!cfg.noWarm) {
      const warmTree = buildEventWarmCard();
      const warmReq = buildRequest(warmTree.body, VP, measureOptions);
      const cardEntry = warmReq.nodes.find((n) => n && n.tag === 'div' && n.path.split('/').length === 2);
      const warm = kernel.warmTemplateFrame({
        treeKey: 'deck8_guard_warm', viewport: VP, entries: warmReq.nodes,
        templateMarks: [{ path: cardEntry.path, templateId: 1 }],
      });
      assert.equal(warm.ok, true, cfg.name + ' warm 成功');
      warmEntries = warm.templateEntries;
    }
    if (cfg.afterWarm) {
      for (const key of Object.keys(cfg.afterWarm)) globalThis[key] = cfg.afterWarm[key];
    }
    const tree = buildHudTree();
    const initReq = buildRequest(tree.body, VP, measureOptions);
    const numPath = initReq.nodes.find((n) => n && n.text === '0').path;
    const labelPath = initReq.nodes.find((n) => n && n.text === 'SCORE').path;
    kernel.layout({ ...initReq, tree: 'deck8_guard_live' }, {});
    if (cfg.atEvent) {
      for (const key of Object.keys(cfg.atEvent)) globalThis[key] = cfg.atEvent[key];
    }
    if (cfg.changeMetricsRev) currentRev = 8;
    let eventViewport = cfg.viewport || VP;
    let remove = [];
    let reset = false;
    let upsert = [];
    const nodeIn = (req, path) => req.nodes.find((n) => n.path === path);
    if (cfg.event === 'new-node') {
      const extra = el('div', { display: 'block', fontSize: '15px', lineHeight: '20px' }, [], textOf('NEW'));
      tree.hud.children.push(extra);
      const req = buildRequest(tree.body, VP, measureOptions);
      const extraNode = req.nodes.find((n) => n && n.text === 'NEW');
      upsert = [extraNode];
    } else if (cfg.event === 'reset') {
      tree.numText.text = '100'; tree.numText.textContent = '100';
      const req = buildRequest(tree.body, eventViewport, measureOptions);
      reset = true;
      upsert = req.nodes;
    } else if (cfg.event === 'multi') {
      tree.numText.text = '100'; tree.numText.textContent = '100';
      tree.labelText.text = 'T2'; tree.labelText.textContent = 'T2';
      const req = buildRequest(tree.body, eventViewport, measureOptions);
      upsert = [nodeIn(req, labelPath), nodeIn(req, numPath)];
    } else if (cfg.event === 'style') {
      tree.num.style = { ...tree.num.style, marginTop: '12px' };
      tree.numText.text = '100'; tree.numText.textContent = '100';
      const req = buildRequest(tree.body, eventViewport, measureOptions);
      upsert = [nodeIn(req, numPath)];
    } else if (cfg.event === 'move') {
      tree.numText.text = '100'; tree.numText.textContent = '100';
      const req = buildRequest(tree.body, eventViewport, measureOptions);
      const node = nodeIn(req, numPath);
      upsert = [{ ...node, orderIndex: (Number(node.orderIndex) || 0) + 7 }];
    } else if (cfg.event === 'remove') {
      tree.numText.text = '100'; tree.numText.textContent = '100';
      const req = buildRequest(tree.body, eventViewport, measureOptions);
      remove = ['body/missing-remove-guard'];
      upsert = [nodeIn(req, numPath)];
    } else if (cfg.event === 'noop') {
      const req = buildRequest(tree.body, eventViewport, measureOptions);
      upsert = [nodeIn(req, numPath)];
    } else {
      tree.numText.text = '100'; tree.numText.textContent = '100';
      const req = buildRequest(tree.body, eventViewport, measureOptions);
      upsert = [nodeIn(req, numPath)];
    }
    const detail = cfg.preinitDetail ? makeEventPreinitDetail() : {};
    const response = kernel.layoutDelta({
      tree: 'deck8_guard_live', viewport: eventViewport, reset, remove, upsert,
    }, detail);
    if (cfg.preinitDetail) {
      for (const key of Object.keys(detail)) {
        if (typeof detail[key] === 'number') assert.ok(Number.isFinite(detail[key]), cfg.name + ' preinit detail 非 NaN: ' + key);
      }
    }
    return { frames, detail, response, warmEntries };
  };
  try {
    for (const cfg of cases) {
      clearEventFastFlags();
      const off = await runArm(true, cfg);
      clearEventFastFlags();
      const on = await runArm(false, cfg);
      clearEventFastFlags();
      assert.equal(on.frames.length, off.frames.length, cfg.name + ' 帧数一致');
      for (let index = 0; index < off.frames.length; index += 1) {
        assert.ok(on.frames[index].input.equals(off.frames[index].input), cfg.name + ' input frame ' + index + ' 逐字节一致');
        assert.ok(on.frames[index].output.equals(off.frames[index].output), cfg.name + ' output frame ' + index + ' 逐字节一致');
      }
      assert.deepEqual(JSON.parse(JSON.stringify(on.response)), JSON.parse(JSON.stringify(off.response)), cfg.name + ' 响应一致');
      assertResponsesEqual(on.response, off.response, cfg.name);
      assertEventDetailParity(on.detail, off.detail, cfg.name);
      if (cfg.expectFast) {
        assert.equal(on.detail.opsPrepEventFastPath, true, cfg.name + ' 应触发快路径');
      } else {
        assert.equal(on.detail.opsPrepEventFastPath, undefined, cfg.name + ' 不应触发快路径');
      }
      assert.equal(off.detail.opsPrepEventFastPath, undefined, cfg.name + ' 关态不标记快路径');
      if (cfg.noWarm) assert.equal(on.warmEntries, 0, cfg.name + ' 模板条目缺失');
      if (!cfg.noWarm) assert.ok(on.warmEntries >= 1, cfg.name + ' 模板已预热');
    }
  } finally {
    clearEventFastFlags();
    resetGlobals();
  }
});

test('DeckOps8：inline 含元素的 1-upsert 文本事件快路径 on/off 逐字节一致', async () => {
  const VP = { width: 500, height: 400 };
  const runArm = async (disabled) => {
    clearEventFastFlags();
    if (disabled) globalThis.__typoraDisableEventFastPath = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    const frames = [];
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length));
        const outLen = exp.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(exp.memory.buffer, exp.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const createIsolatedKernel = await importFreshEventKernel();
    const kernel = createIsolatedKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const warmTree = buildEventWarmCard();
    const warmReq = buildRequest(warmTree.body, VP, measureOptions);
    const cardEntry = warmReq.nodes.find((n) => n && n.tag === 'div' && n.path.split('/').length === 2);
    const warm = kernel.warmTemplateFrame({
      treeKey: 'deck8_inline_warm', viewport: VP, entries: warmReq.nodes,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(warm.ok, true, 'DeckOps8 inline warm 成功');
    assert.ok(warm.templateEntries >= 1, 'DeckOps8 inline 模板条目存在');
    const label = el('div', { fontSize: '14px', lineHeight: '18px', display: 'inline-block' }, [], textOf('SCORE'));
    const num = el('div', { fontSize: '14px', lineHeight: '18px', display: 'inline-block' }, [], textOf('12'));
    const empty = el('div', { width: '20px', height: '10px' }, [], null);
    const hudText = textOf('HUD');
    const hud = el('div', { display: 'block', padding: '8px', fontSize: '14px', lineHeight: '20px' }, [label, num, empty], hudText);
    const body = el('body', { width: '500px', height: '400px', margin: '0px', fontSize: '14px', lineHeight: '20px' }, [hud]);
    const initReq = buildRequest(body, VP, measureOptions);
    const hudPath = initReq.nodes.find((n) => n && n.text === 'HUD').path;
    const initHud = initReq.nodes.find((n) => n.path === hudPath);
    assert.ok(initHud.inline.some((entry) => entry && entry.type === 'element'), '夹具 inline 含 element');
    assert.ok(initHud.inline.some((entry) => entry && entry.type === 'text'), '夹具 inline 含 text');
    kernel.layout({ ...initReq, tree: 'deck8_inline_live' }, {});
    hudText.text = 'HUD2'; hudText.textContent = 'HUD2';
    const nextReq = buildRequest(body, VP, measureOptions);
    const nextHud = nextReq.nodes.find((n) => n.path === hudPath);
    assert.ok(nextHud.inline.some((entry) => entry && entry.type === 'element'), '变更后 inline 仍含 element');
    const detail = {};
    const before = frames.length;
    const response = kernel.layoutDelta({
      tree: 'deck8_inline_live', viewport: VP, reset: false, remove: [], upsert: [nextHud],
    }, detail);
    return { frames, detail, response, deltaFrames: frames.length - before };
  };
  try {
    const off = await runArm(true);
    const on = await runArm(false);
    assert.equal(on.deltaFrames, 1, 'inline 事件快路径 1 内核帧');
    assert.equal(on.frames.length, off.frames.length, 'inline 帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), 'inline input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), 'inline output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.response)), JSON.parse(JSON.stringify(off.response)), 'inline 响应一致');
    assertResponsesEqual(on.response, off.response, 'DeckOps8 inline');
    assertEventDetailParity(on.detail, off.detail, 'DeckOps8.inline');
    assert.equal(on.detail.opsPrepEventFastPath, true, 'inline 快路径触发');
    assert.equal(off.detail.opsPrepEventFastPath, undefined, 'inline 关态不标记');
    assert.equal(on.detail.textDeepFailText, 1, 'inline 文本变化计数');
  } finally {
    clearEventFastFlags();
    resetGlobals();
  }
});

test('DeckOps8：生产式 chWidth 新样式对象（同内容不同引用）1-upsert 文本快路径 on/off 一致', async () => {
  const VP = { width: 480, height: 600 };
  const measureOptionsCh = {
    measure: (style, text) => Object.assign({}, measure(style, text), { chWidth: 8 }),
    advances,
  };
  const runArm = async (disabled) => {
    clearEventFastFlags();
    if (disabled) globalThis.__typoraDisableEventFastPath = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    const frames = [];
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length));
        const outLen = exp.kernel_step(pointer, length);
        const output = Buffer.from(new Uint8Array(exp.memory.buffer, exp.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const createIsolatedKernel = await importFreshEventKernel();
    const kernel = createIsolatedKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const warmTree = buildEventWarmCard();
    const warmReq = buildRequest(warmTree.body, VP, measureOptionsCh);
    const cardEntry = warmReq.nodes.find((n) => n && n.tag === 'div' && n.path.split('/').length === 2);
    const warm = kernel.warmTemplateFrame({
      treeKey: 'deck8_ch_warm', viewport: VP, entries: warmReq.nodes,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(warm.ok, true, 'DeckOps8 ch warm 成功');
    const tree = buildHudTree();
    const initReq = buildRequest(tree.body, VP, measureOptionsCh);
    const numPath = initReq.nodes.find((n) => n && n.text === '0').path;
    const initNum = initReq.nodes.find((n) => n.path === numPath);
    assert.ok(initNum.style && initNum.style.chWidth === '8px', '夹具请求样式含注入 chWidth');
    kernel.layout({ ...initReq, tree: 'deck8_ch_live' }, {});
    tree.numText.text = '100'; tree.numText.textContent = '100';
    const nextReq = buildRequest(tree.body, VP, measureOptionsCh);
    const nextNum = nextReq.nodes.find((n) => n.path === numPath);
    assert.notEqual(nextNum.style, initNum.style, '请求样式为新对象引用');
    assert.deepEqual(nextNum.style, initNum.style, '请求样式内容相同');
    const detail = {};
    const before = frames.length;
    const response = kernel.layoutDelta({
      tree: 'deck8_ch_live', viewport: VP, reset: false, remove: [], upsert: [nextNum],
    }, detail);
    return { frames, detail, response, deltaFrames: frames.length - before };
  };
  try {
    const off = await runArm(true);
    const on = await runArm(false);
    assert.equal(on.deltaFrames, 1, 'chWidth 事件快路径 1 内核帧');
    assert.equal(on.frames.length, off.frames.length, 'chWidth 帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), 'chWidth input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), 'chWidth output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.response)), JSON.parse(JSON.stringify(off.response)), 'chWidth 响应一致');
    assertResponsesEqual(on.response, off.response, 'DeckOps8 chWidth');
    assertEventDetailParity(on.detail, off.detail, 'DeckOps8.chWidth');
    assert.equal(on.detail.opsPrepEventFastPath, true, 'chWidth 快路径触发');
    assert.equal(off.detail.opsPrepEventFastPath, undefined, 'chWidth 关态不标记');
    assert.equal(on.detail.styleSigCalls, 1, '同内容新样式对象计一次样式签名');
    assert.equal(on.detail.styleSigReuseHits || 0, 0, '新样式对象不计引用复用');
  } finally {
    clearEventFastFlags();
    resetGlobals();
  }
});

test('DeckOps8：快路径状态 2 走既有 Full 重试并保持与关态逐字节/响应/计数一致', async () => {
  const VP = { width: 480, height: 600 };
  const runArm = async (disabled) => {
    clearEventFastFlags();
    if (disabled) globalThis.__typoraDisableEventFastPath = true;
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const exp = instance.exports;
    const frames = [];
    let corruptNext = false;
    const wrapped = {
      memory: exp.memory,
      alloc: (...args) => exp.alloc(...args),
      result_ptr: () => exp.result_ptr(),
      kernel_step: (pointer, length) => {
        const input = Buffer.from(new Uint8Array(exp.memory.buffer, pointer, length));
        const outLen = exp.kernel_step(pointer, length);
        if (corruptNext) {
          corruptNext = false;
          const view = new Uint8Array(exp.memory.buffer, exp.result_ptr(), outLen);
          if (view[6] === 0) view[6] = 2;
        }
        const output = Buffer.from(new Uint8Array(exp.memory.buffer, exp.result_ptr(), outLen));
        frames.push({ input, output });
        return outLen;
      },
    };
    const registry = createTextRegistry({ viewportBits: viewportBitsOf(VP), metricsRev: 7 });
    const createIsolatedKernel = await importFreshEventKernel();
    const kernel = createIsolatedKernel(wrapped, { textRegistry: registry, getMetricsRev: () => 7 });
    const warmTree = buildEventWarmCard();
    const warmReq = buildRequest(warmTree.body, VP, measureOptions);
    const cardEntry = warmReq.nodes.find((n) => n && n.tag === 'div' && n.path.split('/').length === 2);
    kernel.warmTemplateFrame({
      treeKey: 'deck8_retry_warm', viewport: VP, entries: warmReq.nodes,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    const tree = buildHudTree();
    const initReq = buildRequest(tree.body, VP, measureOptions);
    const numPath = initReq.nodes.find((n) => n && n.text === '0').path;
    kernel.layout({ ...initReq, tree: 'deck8_retry_live' }, {});
    tree.numText.text = '100'; tree.numText.textContent = '100';
    const req = buildRequest(tree.body, VP, measureOptions);
    const numNode = req.nodes.find((n) => n.path === numPath);
    const detail = {};
    corruptNext = true;
    const response = kernel.layoutDelta({
      tree: 'deck8_retry_live', viewport: VP, reset: false, remove: [], upsert: [numNode],
    }, detail);
    assert.equal(corruptNext, false, '状态 2 注入已消费');
    return { frames, detail, response };
  };
  try {
    const off = await runArm(true);
    const on = await runArm(false);
    assert.equal(on.frames.length, off.frames.length, '重试帧数一致');
    for (let index = 0; index < off.frames.length; index += 1) {
      assert.ok(on.frames[index].input.equals(off.frames[index].input), '重试 input frame ' + index + ' 逐字节一致');
      assert.ok(on.frames[index].output.equals(off.frames[index].output), '重试 output frame ' + index + ' 逐字节一致');
    }
    assert.deepEqual(JSON.parse(JSON.stringify(on.response)), JSON.parse(JSON.stringify(off.response)), '重试响应一致');
    assertEventDetailParity(on.detail, off.detail, 'retry');
    assert.equal(on.detail.opsPrepEventFastPath, true, '重试场景快路径触发');
    assert.equal(off.detail.opsPrepEventFastPath, undefined, '重试场景关态不标记');
    assert.equal(on.detail.fallbackCount || 0, 0, '状态 2 自愈不累加 fallbackCount');
  } finally {
    clearEventFastFlags();
    resetGlobals();
  }
});
