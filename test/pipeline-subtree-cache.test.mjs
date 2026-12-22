import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { createRustBackend, buildRequest, applyBoxes } from '../src/layout/rust-backend.js';
import {
  UINode, layoutStyleOf, TreeMutationObserver, setActiveRules, setActivePseudoRules,
  setActiveVariables, setTextWidthHook,
} from '../compat/src/ui/tree.js';
import { resetPipelineCache, pipelineCacheStats, PIPELINE_LIMITS } from '../src/page/pipeline-cache.js';
import { createScenePainter } from '../src/page/scene.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const api = instance.exports;

let oracleSeq = 0;
function oracleLayoutFull(request) {
  const kernel = createWasmKernel(api);
  return kernel.layout({ ...request, tree: 'pipeline_oracle_' + (++oracleSeq) });
}

function measure(style, text) {
  const value = text == null ? '' : String(text);
  const width = Array.from(value).length * 10;
  return {
    width, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20, xHeight: 7,
    trimWidth: value.trim() === value ? width : Array.from(value.trim()).length * 10,
    spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
  };
}
function advances(style, text) { return Array.from(String(text || '')).map(() => 10); }
const measureOptions = { measure, advances };

const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function bitsOf(value) { f32Scratch[0] = Number(value); return u32Scratch[0]; }
function collectState(root) {
  const out = new Map();
  const walk = (node, nodePath) => {
    const layout = node.layout || { x: 0, y: 0, w: 0, h: 0 };
    const content = node.contentLayout || { x: 0, y: 0, w: 0, h: 0 };
    out.set(nodePath, {
      layout: [bitsOf(layout.x), bitsOf(layout.y), bitsOf(layout.w), bitsOf(layout.h)],
      content: [bitsOf(content.x), bitsOf(content.y), bitsOf(content.w), bitsOf(content.h)],
      lines: (node.lines || []).map((line) => [line.start, line.end, bitsOf(line.x), bitsOf(line.width), bitsOf(line.baseline)]),
    });
    const counters = new Map();
    for (const child of node._children || []) {
      if (child.nodeType === 3) continue;
      if (child._pseudo) { walk(child, nodePath + '::' + child.pseudo); continue; }
      const tag = String(child.tagName || '').toLowerCase();
      const index = (counters.get(tag) || 0) + 1;
      counters.set(tag, index);
      walk(child, nodePath + '/' + tag + '[' + index + ']');
    }
  };
  walk(root, String(root.tagName || 'body').toLowerCase());
  return out;
}
function assertSameState(actual, expected, label = '') {
  assert.deepEqual([...actual.keys()], [...expected.keys()], label + ' node paths');
  for (const [nodePath, left] of actual) {
    const right = expected.get(nodePath);
    assert.deepEqual(left, right, label + ' state bits ' + nodePath);
  }
}
function stats() { return pipelineCacheStats(); }
function statsDelta(before, after) {
  const out = { layers: {}, extra: {} };
  for (const layer of Object.keys(after.layers)) {
    out.layers[layer] = {};
    for (const field of ['hits', 'misses', 'stores', 'evictions', 'entries']) {
      out.layers[layer][field] = after.layers[layer][field] - before.layers[layer][field];
    }
  }
  for (const key of Object.keys(after.extra)) out.extra[key] = after.extra[key] - before.extra[key];
  return out;
}
function resetEnv() {
  delete globalThis.__typoraDisablePipelineReuse;
  globalThis.__typoraEnablePipelineReuse = true; // Phase1 实验期默认 off，既有复用用例显式开启
  delete globalThis.__typoraPipelineFontsReady;
  delete globalThis.__typoraPipelineDpr;
  delete globalThis.__typoraPipelineCacheMask;
  delete globalThis.__typoraDisableObserverOverflowFix;
  globalThis.__typoraLayoutTrace = [];
  TreeMutationObserver.reset();
  setTextWidthHook(null);
  setActiveRules([]);
  setActivePseudoRules([]);
  if (setActiveVariables) setActiveVariables({});
  resetPipelineCache();
}

after(() => {
  delete globalThis.__typoraEnablePipelineReuse;
  delete globalThis.__typoraDisablePipelineReuse;
  delete globalThis.__typoraPipelineFontsReady;
  delete globalThis.__typoraPipelineCacheMask;
  resetPipelineCache();
});

function countElements(node) {
  if (!node || node.nodeType === 3) return 0;
  let total = 1;
  for (const kid of node._children || []) total += countElements(kid);
  return total;
}

// ---------- 布局侧场景（真实 UINode + wasm 观察器） ----------

const SCENARIO = {
  slots: ['s0', 's1', 's2', 's3'],
  cards: ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'],
  changed: null, // { group, index, kind }
};
function cardMarkup(label, extraStyle) {
  return '<span class="cost" style="display:inline-block;width:10px;height:12px">' + label + '</span>'
    + '<span class="art" style="display:inline-block;width:20px;height:16px"><img alt="" style="display:inline-block;width:12px;height:12px"></span>'
    + '<span class="name" style="display:inline-block;width:40px;height:12px' + (extraStyle ? ';' + extraStyle : '') + '">' + label + '</span>';
}
function isChanged(state, group, index) {
  return state.changed && state.changed.group === group && state.changed.index === index;
}
function createScenario() {
  const body = new UINode('body');
  body._ownerDocument = {};
  body.style.width = '800px';
  body.style.fontSize = '14px';
  body.style.lineHeight = '20px';
  const slots = new UINode('div');
  slots.style.display = 'block';
  slots.style.width = '240px';
  slots.style.height = '24px';
  const collection = new UINode('div');
  collection.style.display = 'block';
  collection.style.width = '400px';
  collection.style.height = '120px';
  body.appendChild(slots);
  body.appendChild(collection);
  return { body, slots, collection };
}
function renderDeck(scenario, state) {
  const fill = (container, group, labels) => {
    container.innerHTML = '';
    for (let i = 0; i < labels.length; i += 1) {
      const label = labels[i];
      const btn = new UINode('button');
      const changed = isChanged(state, group, i);
      let extraStyle = '';
      btn.style.display = 'block';
      btn.style.width = group === 'slots' ? '50px' : '60px';
      btn.style.height = group === 'slots' ? '20px' : '24px';
      if (changed && state.changed.kind === 'text') {
        btn.innerHTML = cardMarkup(label + 'X', '');
      } else if (changed && state.changed.kind === 'style') {
        btn.style.width = '77px';
        btn.style.backgroundColor = 'rgb(200, 30, 30)';
        btn.innerHTML = cardMarkup(label, 'color:#00ff00');
      } else {
        btn.innerHTML = cardMarkup(label, extraStyle);
      }
      container.appendChild(btn);
    }
  };
  fill(scenario.slots, 'slots', state.slotsLabels || SCENARIO.slots);
  fill(scenario.collection, 'cards', state.cardLabels || SCENARIO.cards);
}
function makeState(overrides = {}) {
  return { slotsLabels: SCENARIO.slots, cardLabels: SCENARIO.cards, changed: null, ...overrides };
}
function oracleFor(state, options = {}) {
  const viewport = options.viewport || { width: 800, height: 600 };
  const fresh = createScenario();
  renderDeck(fresh, state);
  const request = buildRequest(fresh.body, viewport, {
    ...measureOptions,
    styleOf: layoutStyleOf,
    fullHiddenWalk: true,
    ...(options.rootFontSize != null ? { rootFontSize: options.rootFontSize } : {}),
  });
  applyBoxes(fresh.body, oracleLayoutFull(request));
  return collectState(fresh.body);
}
function createArm(options = {}) {
  const scenario = createScenario();
  const state = makeState();
  renderDeck(scenario, state);
  const frames = [];
  const wrapped = {
    memory: api.memory,
    alloc: (n) => api.alloc(n),
    result_ptr: () => api.result_ptr(),
  };
  wrapped.kernel_step = (pointer, length) => {
    const input = new Uint8Array(api.memory.buffer, pointer, length).slice();
    const out = api.kernel_step(pointer, length);
    const output = new Uint8Array(api.memory.buffer, api.result_ptr(), out).slice();
    frames.push({ input, output });
    return out;
  };
  const rootFontSize = options.rootFontSize || undefined;
  const backend = createRustBackend({
    kernel: createWasmKernel(wrapped),
    measure,
    advances,
    styleOf: layoutStyleOf,
    treeObserver: TreeMutationObserver,
    ...(rootFontSize ? { rootFontSize } : {}),
  });
  setTextWidthHook((node, text) => measure(layoutStyleOf(node), text));
  backend.mount(scenario.body);
  backend.compute(options.viewport || { width: 800, height: 600 });
  TreeMutationObserver.reset();
  globalThis.__typoraLayoutTrace.length = 0;
  const rerender = (viewport, nextState = state) => {
    TreeMutationObserver.reset();
    renderDeck(scenario, nextState);
    globalThis.__typoraLayoutTrace.length = 0;
    frames.length = 0;
    backend.compute(viewport || options.viewport || { width: 800, height: 600 });
  };
  return { scenario, state, frames, backend, rerender, viewport: options.viewport || { width: 800, height: 600 } };
}

test('pipeline 复用：同子树 innerHTML 重建命中 NodeId/布局盒，Full oracle 逐盒一致，下一 delta 与回退等价', () => {
  resetEnv();
  const arm = createArm();
  const oldCards = [
    ...arm.scenario.slots._children.map((node) => node),
    ...arm.scenario.collection._children.map((node) => node),
  ];
  const oldIds = oldCards.map((node) => node._nodeId);
  assert.ok(oldIds.every((id) => Number.isInteger(id) && id > 0), '初始 Full 应分配 NodeId');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'initial');

  // 第 1 次重建：旧子树有上下文标注，直接命中并写入 layout 快照。
  let before = stats();
  arm.rerender();
  let delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdRejected, 0, '有效重建不应拒绝对账');
  assert.equal(delta.extra.nodeIdReused, 12 * 5, '12 张卡的元素对账全部复用');
  assert.ok(delta.layers.layout.misses >= 12, '首次命中按卡级写 layout 快照');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'rebuild-cycle-1');
  const newCards = [
    ...arm.scenario.slots._children.map((node) => node),
    ...arm.scenario.collection._children.map((node) => node),
  ];
  for (let i = 0; i < newCards.length; i += 1) {
    assert.notEqual(newCards[i], oldCards[i], '新 DOM 对象应替换旧对象');
    assert.equal(newCards[i]._nodeId, oldIds[i], '同内容重建应保留原 NodeId');
    assert.ok(newCards[i].layout && newCards[i].layout.w > 0, '新节点应拿到复用布局盒');
  }

  // 第 2 次重建：layout 快照命中，不再写缓存。
  before = stats();
  arm.rerender();
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 12 * 5);
  assert.ok(delta.layers.layout.hits >= 12, 'layout 快照应命中');
  assert.equal(delta.layers.layout.stores, 0, '命中不应重复写 layout');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'rebuild-cycle-2');

  // 下一 delta：文本变化与样式变化后仍与 Full oracle 及回退档逐盒一致。
  const runDeltaSteps = (targetArm, onMode) => {
    const states = [];
    targetArm.state.changed = { group: 'cards', index: 2, kind: 'text' };
    targetArm.rerender();
    const textState = collectState(targetArm.scenario.body);
    assertSameState(textState, oracleFor(targetArm.state), (onMode ? 'on' : 'off') + '-text-change');
    states.push(textState);
    targetArm.state.changed = { group: 'cards', index: 2, kind: 'style' };
    targetArm.rerender();
    const styleState = collectState(targetArm.scenario.body);
    assertSameState(styleState, oracleFor(targetArm.state), (onMode ? 'on' : 'off') + '-style-change');
    states.push(styleState);
    return states;
  };
  const onStates = runDeltaSteps(arm, true);
  resetEnv();
  globalThis.__typoraDisablePipelineReuse = true;
  const offArm2 = createArm();
  const offStates = runDeltaSteps(offArm2, false);
  for (let i = 0; i < onStates.length; i += 1) {
    assert.deepEqual([...onStates[i].entries()], [...offStates[i].entries()], 'on/off 第 ' + i + ' 步逐盒一致');
  }
  const offStats = stats();
  for (const layer of Object.keys(offStats.layers)) {
    assert.equal(offStats.layers[layer].hits + offStats.layers[layer].misses + offStats.layers[layer].stores, 0, 'off 不写 ' + layer);
  }
  delete globalThis.__typoraDisablePipelineReuse;
  resetEnv();
});

test('pipeline 复用：文本变化失效（该卡不转移 NodeId，其余卡复用；恢复后 prep 命中重绑定）', () => {
  resetEnv();
  const arm = createArm();
  let before = stats();
  arm.rerender();
  let delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 12 * 5, '热身帧全量复用');

  const oldCard2 = arm.scenario.collection._children[2];
  const oldCard2Id = oldCard2._nodeId;
  arm.state.changed = { group: 'cards', index: 2, kind: 'text' };
  before = stats();
  arm.rerender();
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, (12 - 1) * 5, '仅未变 11 张卡复用');
  assert.equal(delta.extra.nodeIdRejected, 0, '内容变化不算对账失败');
  assert.equal(delta.layers.prep.misses, 1, '变化卡深建查 prep miss');
  assert.equal(delta.layers.prep.stores, 1, '变化卡重建后写入 prep 快照');
  assert.equal(delta.extra.styleSigReused, 0, 'prep 未命中时不计样式签名复用');
  const newCard2 = arm.scenario.collection._children[2];
  assert.notEqual(newCard2._nodeId, oldCard2Id, '文本变化卡必须分配新 NodeId（墓碑不复用）');
  assert.ok(newCard2._nodeId > oldCard2Id, '新 NodeId 应高于旧高水位');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'text-change');

  // 同内容再渲染：全量命中。
  before = stats();
  arm.rerender();
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 12 * 5, '变化后的新内容二次重建应全量复用');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'text-changed-again');

  // 切回原文：该卡旧内容尚无 prep 快照 → miss 并写入。
  arm.state.changed = null;
  before = stats();
  arm.rerender();
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, (12 - 1) * 5);
  assert.equal(delta.layers.prep.misses, 1);
  assert.equal(delta.layers.prep.stores, 1);
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'text-revert');

  // 再切到变化内容：该内容已有 prep 快照 → 命中并按新 key 重绑定。
  arm.state.changed = { group: 'cards', index: 2, kind: 'text' };
  before = stats();
  arm.rerender();
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, (12 - 1) * 5);
  assert.equal(delta.layers.prep.hits, 1, '已缓存内容换新 key 应命中 prep');
  assert.ok(delta.extra.styleSigReused >= 5, 'prep 命中应计样式/条目复用');
  assert.equal(delta.layers.prep.misses, 0, '命中时不应 miss');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'text-change-prep-hit');
  resetEnv();
});

test('pipeline 复用：样式变化失效（宽度/背景/内联样式进入内容键）', () => {
  resetEnv();
  const arm = createArm();
  arm.rerender();
  const oldCard = arm.scenario.collection._children[4];
  const oldId = oldCard._nodeId;
  const oldLayout = { ...oldCard.layout };
  arm.state.changed = { group: 'cards', index: 4, kind: 'style' };
  const before = stats();
  arm.rerender();
  const delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, (12 - 1) * 5, '样式变化的卡不复用 NodeId');
  assert.equal(delta.layers.prep.misses, 1);
  const newCard = arm.scenario.collection._children[4];
  assert.notEqual(newCard._nodeId, oldId);
  assert.notEqual(newCard.layout.w, oldLayout.w, '宽度样式变化应反映到几何');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'style-change');
  // 同内容再渲染命中
  const before2 = stats();
  arm.rerender();
  const delta2 = statsDelta(before2, stats());
  assert.equal(delta2.extra.nodeIdReused, 12 * 5);
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'style-changed-again');
  resetEnv();
});

test('pipeline 复用：字体未就绪全程不读写缓存、不转移 NodeId；恢复后重新热身', () => {
  resetEnv();
  globalThis.__typoraPipelineFontsReady = true;
  const arm = createArm();
  arm.rerender();
  const warm = stats();
  assert.ok(warm.extra.nodeIdReused >= 12 * 5, '字体就绪时先热身命中');
  const oldCards = [...arm.scenario.slots._children, ...arm.scenario.collection._children];
  const oldIds = oldCards.map((node) => node._nodeId);

  globalThis.__typoraPipelineFontsReady = false;
  const before = stats();
  arm.rerender();
  const delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 0, '字体未就绪不得转移 NodeId');
  assert.equal(delta.extra.layoutApplied, 0);
  assert.equal(delta.layers.prep.hits + delta.layers.prep.misses + delta.layers.prep.stores, 0, '字体未就绪不查/不写 prep');
  assert.equal(delta.layers.layout.hits + delta.layers.layout.misses + delta.layers.layout.stores, 0, '字体未就绪不查/不写 layout');
  const freshCards = [...arm.scenario.slots._children, ...arm.scenario.collection._children];
  for (let i = 0; i < freshCards.length; i += 1) assert.notEqual(freshCards[i]._nodeId, oldIds[i], '字体未就绪走现路径分配新 NodeId');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'fonts-not-ready');
  assert.equal(freshCards[0]._pipelineCacheRoot, undefined, '字体未就绪不写缓存标记');

  // 恢复就绪：旧节点缺少上下文标注 → 本帧只重建并写入快照，不转移。
  globalThis.__typoraPipelineFontsReady = true;
  let before2 = stats();
  arm.rerender();
  let delta2 = statsDelta(before2, stats());
  assert.equal(delta2.extra.nodeIdReused, 0, '字体刚恢复首帧旧节点无上下文标注，应重建');
  assert.ok(delta2.layers.prep.stores >= 12, '首帧重建后应写入 prep 快照');
  assert.ok(stats().layers.layout.entries >= 12, '首帧重建后 layout 快照存在（可覆盖旧同键快照）');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'fonts-restored-warm');
  before2 = stats();
  arm.rerender();
  delta2 = statsDelta(before2, stats());
  assert.equal(delta2.extra.nodeIdReused, 12 * 5, '字体恢复后的二次重建应全量复用');
  assert.ok(delta2.layers.layout.hits >= 12);
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'fonts-restored-hit');
  resetEnv();
});

test('pipeline 复用：DPR 变化失效且隔离上下文，回切后仍需重新匹配', () => {
  resetEnv();
  globalThis.devicePixelRatio = 1;
  const arm = createArm();
  arm.rerender();
  const warm = stats();
  assert.ok(warm.extra.nodeIdReused >= 12 * 5);
  const oldCards = [...arm.scenario.slots._children, ...arm.scenario.collection._children];
  const oldIds = oldCards.map((node) => node._nodeId);

  globalThis.devicePixelRatio = 2;
  const before = stats();
  arm.rerender();
  const delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 0, 'DPR 变化不得复用旧 NodeId/布局');
  assert.equal(delta.extra.layoutApplied, 0);
  assert.ok(delta.layers.prep.misses >= 12, 'DPR 上下文不同 prep 必须 miss');
  assert.ok(delta.layers.prep.stores >= 12, '新 DPR 上下文应写入独立快照');
  const newCards = [...arm.scenario.slots._children, ...arm.scenario.collection._children];
  for (let i = 0; i < newCards.length; i += 1) assert.notEqual(newCards[i]._nodeId, oldIds[i]);
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'dpr-2');

  let before2 = stats();
  arm.rerender();
  let delta2 = statsDelta(before2, stats());
  assert.equal(delta2.extra.nodeIdReused, 12 * 5, '同 DPR 二次重建应复用');
  assert.ok(delta2.layers.layout.hits >= 12);
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'dpr-2-hit');

  globalThis.devicePixelRatio = 1;
  before2 = stats();
  arm.rerender();
  delta2 = statsDelta(before2, stats());
  assert.equal(delta2.extra.nodeIdReused, 0, 'DPR 回切不得复用 DPR=2 的缓存');
  assert.ok(delta2.layers.prep.misses >= 12, 'DPR 回切旧上下文无 prep 快照需重写');
  assert.ok(delta2.layers.prep.stores >= 12);
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'dpr-1-again');
  delete globalThis.devicePixelRatio;
  resetEnv();
});

test('pipeline 复用：viewport 与 rootFont 变化失效，回到旧上下文重新热身', () => {
  resetEnv();
  let rootFontValue = 14;
  const rootFontOption = () => rootFontValue;
  const arm = createArm({ rootFontSize: rootFontOption });
  // createArm uses fixed viewport object; backend.compute accepts per-call viewport.
  arm.rerender();
  const warm = stats();
  assert.ok(warm.extra.nodeIdReused >= 12 * 5);
  const oldCards = [...arm.scenario.slots._children, ...arm.scenario.collection._children];
  const oldIds = oldCards.map((node) => node._nodeId);

  const viewport2 = { width: 640, height: 480 };
  let before = stats();
  arm.rerender(viewport2);
  let delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 0, 'viewport 变化不得复用');
  assert.ok(delta.layers.prep.misses >= 12);
  const newCards = [...arm.scenario.slots._children, ...arm.scenario.collection._children];
  for (let i = 0; i < newCards.length; i += 1) assert.notEqual(newCards[i]._nodeId, oldIds[i]);
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state, { viewport: viewport2, rootFontSize: rootFontValue }), 'viewport-change');
  before = stats();
  arm.rerender(viewport2);
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 12 * 5, '同 viewport 二次重建应复用');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state, { viewport: viewport2, rootFontSize: rootFontValue }), 'viewport-2-hit');

  rootFontValue = 18;
  before = stats();
  arm.rerender(viewport2);
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 0, 'rootFont 变化不得复用');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state, { viewport: viewport2, rootFontSize: rootFontValue }), 'rootfont-change');
  before = stats();
  arm.rerender(viewport2);
  delta = statsDelta(before, stats());
  assert.equal(delta.extra.nodeIdReused, 12 * 5, '新 rootFont 二次重建应复用');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state, { viewport: viewport2, rootFontSize: rootFontValue }), 'rootfont-hit');
  resetEnv();
});

test('pipeline 复用：回退开关与基线逐盒一致且不触碰缓存/观察器状态', () => {
  resetEnv();
  globalThis.__typoraDisablePipelineReuse = true;
  const arm = createArm();
  const stepState = () => collectState(arm.scenario.body);
  assertSameState(stepState(), oracleFor(arm.state), 'off-initial');
  arm.rerender();
  assertSameState(stepState(), oracleFor(arm.state), 'off-rebuild');
  arm.state.changed = { group: 'cards', index: 1, kind: 'text' };
  arm.rerender();
  assertSameState(stepState(), oracleFor(arm.state), 'off-text');
  arm.state.changed = { group: 'slots', index: 0, kind: 'style' };
  arm.rerender();
  assertSameState(stepState(), oracleFor(arm.state), 'off-style');
  const off = stats();
  for (const layer of Object.keys(off.layers)) {
    assert.equal(off.layers[layer].hits + off.layers[layer].misses + off.layers[layer].stores, 0, 'off 不读写 ' + layer);
  }
  for (const value of Object.values(off.extra)) assert.equal(value, 0, 'off 不累计复用统计');
  const nodes = [...arm.scenario.slots._children, ...arm.scenario.collection._children];
  assert.ok(nodes.every((node) => node._pipelineCacheRoot === undefined && node._pipelineDigest === undefined), 'off 不写子树标记');
  delete globalThis.__typoraDisablePipelineReuse;
  resetEnv();
});

test('pipeline 复用：删除后重挂同一 JS 对象仍分配新 NodeId（墓碑不复用）', () => {
  resetEnv();
  const arm = createArm();
  arm.rerender();
  const card = arm.scenario.collection._children[0];
  const oldId = card._nodeId;
  TreeMutationObserver.reset();
  arm.scenario.collection.removeChild(card);
  arm.backend.compute(arm.viewport);
  TreeMutationObserver.reset();
  arm.scenario.collection.appendChild(card);
  globalThis.__typoraLayoutTrace.length = 0;
  arm.backend.compute(arm.viewport);
  assert.notEqual(card._nodeId, oldId, '删除后重挂同一对象必须分配新 NodeId');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.state), 'reattach-tombstone');
  resetEnv();
});

// ---------- scene collect 计划缓存 ----------

const SCENE_BASE = {
  display: 'block', position: 'static', color: '#111111', opacity: '1', overflow: 'visible',
  visibility: 'visible', backgroundColor: 'rgba(0, 0, 0, 0)', fontSize: '14px',
  fontFamily: 'Arial, sans-serif', fontWeight: '400', fontStyle: 'normal',
  lineHeight: '20px', textTransform: 'none', letterSpacing: '0px', wordSpacing: '0px',
  textAlign: 'left', whiteSpace: 'normal', borderWidth: '0px', borderRadius: '0px',
};
function fakeCanvas() {
  const ctx = {
    textAlign: 'left', textBaseline: 'alphabetic', fillStyle: '#000000', font: '10px sans-serif',
    letterSpacing: '0px', lineWidth: 1, strokeStyle: '#000000', lineJoin: 'miter',
    fontKerning: 'auto', fontVariantNumeric: 'normal',
    setTransform() {}, clearRect() {}, fillText() {}, strokeText() {},
    measureText(text) {
      const width = Array.from(String(text)).reduce((sum, ch) => sum + (ch.codePointAt(0) > 0x2e80 ? 16 : 8), 0);
      return { width, fontBoundingBoxAscent: 12, fontBoundingBoxDescent: 4, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width };
    },
  };
  return { width: 0, height: 0, style: {}, getContext: (kind) => (kind === '2d' ? ctx : null) };
}
function createSceneRenderer() {
  let textureSeq = 0;
  const calls = { begin: 0, capture: 0, end: 0, layers: [], draws: [], deleted: [] };
  return {
    calls,
    clear() {}, present() {}, setClip() {}, updateTexture() {}, updateTextureRegion() {}, setBackgroundImages() {},
    createTexture() { textureSeq += 1; return { id: textureSeq }; },
    deleteTexture(texture) { if (texture) calls.deleted.push(texture.id); },
    backdropBlur() { return false; },
    beginLayer() { calls.begin += 1; },
    captureLayer() { calls.capture += 1; textureSeq += 1; return { id: textureSeq }; },
    endLayer() { calls.end += 1; },
    drawLayer(texture) { calls.layers.push(texture ? texture.id : 0); },
    draw(rect, style) { calls.draws.push({ rect: [...rect], style }); return true; },
  };
}
function sceneMakeNode(tag, style, layout, extra = {}) {
  const node = {
    nodeType: 1, tagName: tag, className: '', attrs: {}, id: '',
    layout: { x: layout[0], y: layout[1], w: layout[2], h: layout[3] },
    _children: [], children: null, childNodes: null,
    _computed: style, style,
    ...extra,
  };
  return node;
}
function sceneAppend(parent, child) {
  parent._children.push(child);
  child.parentElement = parent;
  parent.children = parent._children;
  parent.childNodes = parent._children;
}
function sceneCard(card, x, y, label, background) {
  const cardStyle = { ...SCENE_BASE, backgroundColor: background || 'rgb(30, 40, 50)', width: '80px', height: '30px' };
  const cardNode = sceneMakeNode('DIV', cardStyle, [x, y, 80, 30]);
  const labelStyle = { ...SCENE_BASE, display: 'inline-block', width: '60px', height: '20px', color: '#ffffff' };
  const labelNode = sceneMakeNode('SPAN', labelStyle, [x + 4, y + 4, 60, 20]);
  const text = { nodeType: 3, _text: label, textContent: label, nodeValue: label, parentElement: labelNode };
  labelNode._children.push(text);
  labelNode.children = labelNode._children;
  labelNode.childNodes = labelNode._children;
  labelNode.lines = [{ start: 0, end: label.length, text: label, x: x + 4, baseline: y + 17, width: label.length * 8, trueBaseline: y + 17 }];
  sceneAppend(cardNode, labelNode);
  cardNode._pipelineCacheRoot = true;
  cardNode._pipelineDigest = 'scene-card-' + card;
  return cardNode;
}
function createSceneHarness() {
  const rootStyle = { ...SCENE_BASE, width: '800px', height: '600px' };
  const root = sceneMakeNode('BODY', rootStyle, [0, 0, 800, 600]);
  const deckStyle = { ...SCENE_BASE, width: '400px', height: '200px' };
  const deck = sceneMakeNode('DIV', deckStyle, [0, 0, 400, 200]);
  sceneAppend(root, deck);
  const renderer = createSceneRenderer();
  const painter = createScenePainter({
    renderer,
    viewport: { width: 800, height: 600 },
    renderStyleOf: (node) => node._computed || SCENE_BASE,
    rasterScale: 1,
  });
  const labels = ['C0', 'C1', 'C2', 'C3'];
  const paintCards = (spec) => {
    deck._children = [];
    deck.children = deck._children;
    deck.childNodes = deck._children;
    for (let i = 0; i < spec.length; i += 1) {
      const item = spec[i];
      sceneAppend(deck, sceneCard(i, 4, 4 + i * 36, item.label, item.background));
    }
  };
  paintCards(labels.map((label) => ({ label })));
  return { root, deck, renderer, painter, paintCards };
}
function normalizeSceneDraws(renderer) {
  return JSON.stringify({
    draws: renderer.calls.draws.map((entry) => ({ rect: entry.rect, bg: entry.style && entry.style.backgroundColor, color: entry.style && entry.style.color })),
    layers: renderer.calls.layers.length,
    captures: renderer.calls.capture,
  });
}
test('scene collect 计划缓存：同子树重建命中，文本/样式/DPR/字体变化失效，绘制输出与回退一致', () => {
  const prevDocument = globalThis.document;
  globalThis.document = { documentElement: { appendChild() {} }, createElement(tag) { if (String(tag).toLowerCase() === 'canvas') return fakeCanvas(); throw new Error('unexpected createElement: ' + tag); } };
  resetEnv();
  try {
    globalThis.devicePixelRatio = 1;
    globalThis.__typoraPipelineFontsReady = true;
    const runScript = (disabled) => {
      resetEnv();
      resetPipelineCache();
      delete globalThis.__typoraDisablePipelineReuse;
      if (disabled) globalThis.__typoraDisablePipelineReuse = true;
      globalThis.devicePixelRatio = 1;
      globalThis.__typoraPipelineFontsReady = true;
      const h = createSceneHarness();
      const out = [];
      const frame = () => {
        h.painter.paint(h.root, { treeDirty: true });
        out.push(normalizeSceneDraws(h.renderer));
      };
      frame(); // 冷收集：写入 collect 计划
      const cold = pipelineCacheStats();
      // 重建相同卡片（新对象、同内容）
      h.paintCards([{ label: 'C0' }, { label: 'C1' }, { label: 'C2' }, { label: 'C3' }]);
      frame();
      const hit = pipelineCacheStats();
      // 文本变化
      h.paintCards([{ label: 'C0' }, { label: 'CX' }, { label: 'C2' }, { label: 'C3' }]);
      frame();
      const textChanged = pipelineCacheStats();
      // 样式变化
      h.paintCards([{ label: 'C0' }, { label: 'CX' }, { label: 'C2', background: 'rgb(90, 20, 20)' }, { label: 'C3' }]);
      frame();
      const styleChanged = pipelineCacheStats();
      // DPR 变化
      globalThis.devicePixelRatio = 2;
      h.paintCards([{ label: 'C0' }, { label: 'CX' }, { label: 'C2', background: 'rgb(90, 20, 20)' }, { label: 'C3' }]);
      frame();
      const dprChanged = pipelineCacheStats();
      // 字体未就绪：不读不写
      globalThis.__typoraPipelineFontsReady = false;
      h.paintCards([{ label: 'C0' }, { label: 'CX' }, { label: 'C2', background: 'rgb(90, 20, 20)' }, { label: 'C3' }]);
      frame();
      const fontsOff = pipelineCacheStats();
      return { out, cold, hit, textChanged, styleChanged, dprChanged, fontsOff, final: pipelineCacheStats() };
    };
    const on = runScript(false);
    const off = runScript(true);
    assert.deepEqual(on.out, off.out, 'scene on/off 绘制输出逐帧一致');
    const ln = (s) => s.layers.collect;
    assert.equal(on.cold.layers.collect.stores, 4, '冷帧 4 张卡写入 collect 计划');
    assert.equal(on.cold.extra.collectItemsReused, 0);
    assert.equal(ln(on.hit).hits, 4, '重建相同卡片 collect 命中 4 次');
    assert.equal(ln(on.hit).misses, 0 + (on.hit.layers.collect.hits - on.cold.layers.collect.hits > 0 ? ln(on.hit).misses : 0));
    assert.equal(ln(on.hit).stores, 4, '命中帧不新增写入');
    assert.equal(ln(on.hit).misses, 4, '重建命中帧不再新增 miss');
    const hitReuse = on.hit.extra.collectItemsReused - on.cold.extra.collectItemsReused;
    assert.equal(hitReuse, 8, '4 张卡共 8 个 item（卡 + 标签）复用');
    assert.equal(ln(on.textChanged).hits - ln(on.hit).hits, 3, '文本变化卡 miss，其余 3 卡命中');
    assert.equal(ln(on.textChanged).stores - ln(on.hit).stores, 1, '文本变化卡写入新计划');
    assert.equal(ln(on.styleChanged).hits - ln(on.textChanged).hits, 3, '样式变化卡 miss，其余 3 卡命中');
    assert.equal(ln(on.styleChanged).stores - ln(on.textChanged).stores, 1);
    assert.equal(ln(on.dprChanged).hits - ln(on.styleChanged).hits, 0, 'DPR 变化全部失效');
    assert.equal(ln(on.dprChanged).stores - ln(on.styleChanged).stores, 4, 'DPR 2 新上下文写入 4 条计划');
    assert.equal(ln(on.fontsOff).hits - ln(on.dprChanged).hits, 0, '字体未就绪不查缓存');
    assert.equal(ln(on.fontsOff).stores - ln(on.dprChanged).stores, 0, '字体未就绪不写缓存');
    assert.equal(on.fontsOff.extra.collectItemsReused - on.dprChanged.extra.collectItemsReused, 0, '字体未就绪不累计复用');
    for (const layer of Object.keys(off.final.layers)) {
      assert.equal(off.final.layers[layer].hits + off.final.layers[layer].misses + off.final.layers[layer].stores, 0, 'off 不读写 ' + layer);
    }
    for (const value of Object.values(off.final.extra)) assert.equal(value, 0);
    assert.ok(PIPELINE_LIMITS.totalBytes >= 48 * 1024 * 1024, '预算上限保持 48MiB');
  } finally {
    delete globalThis.devicePixelRatio;
    delete globalThis.__typoraPipelineFontsReady;
    delete globalThis.__typoraDisablePipelineReuse;
    if (prevDocument === undefined) delete globalThis.document; else globalThis.document = prevDocument;
    resetEnv();
  }
});
