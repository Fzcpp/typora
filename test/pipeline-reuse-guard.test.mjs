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
import {
  resetPipelineCache, pipelineCacheStats, PIPELINE_LIMITS, pipelineDpr,
  pipelineSubtreeDigest, pipelineNodeSelfDigest, pipelineCacheLookup, pipelineCacheSet,
} from '../src/page/pipeline-cache.js';
import { viewportDprOf } from '../src/layout/text-registry.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));
const { instance } = await WebAssembly.instantiate(wasmBytes, {});
const api = instance.exports;

let oracleSeq = 0;
function oracleLayoutFull(request) {
  const kernel = createWasmKernel(api);
  return kernel.layout({ ...request, tree: 'guard_oracle_' + (++oracleSeq) });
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
const advances = (style, text) => Array.from(String(text || '')).map(() => 10);

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);
function bitsOf(v) { f32[0] = Number(v); return u32[0]; }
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
  for (const [k, left] of actual) assert.deepEqual(left, expected.get(k), label + ' bits ' + k);
}

const LABELS = ['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
function cardMarkup(label, extraStyle) {
  return '<span class="cost" style="display:inline-block;width:10px;height:12px">' + label + '</span>'
    + '<span class="art" style="display:inline-block;width:20px;height:16px"><img alt="" style="display:inline-block;width:12px;height:12px"></span>'
    + '<span class="name" style="display:inline-block;width:40px;height:12px' + (extraStyle ? ';' + extraStyle : '') + '">' + label + '</span>';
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
function renderDeck(scenario, labels = LABELS) {
  const fill = (container, texts) => {
    container.innerHTML = '';
    for (const label of texts) {
      const btn = new UINode('button');
      btn.style.display = 'block';
      btn.style.width = container === scenario.slots ? '50px' : '60px';
      btn.style.height = container === scenario.slots ? '20px' : '24px';
      btn.innerHTML = cardMarkup(label, '');
      container.appendChild(btn);
    }
  };
  fill(scenario.slots, ['s0', 's1', 's2', 's3']);
  fill(scenario.collection, labels);
}
function oracleFor(labels, options = {}) {
  const fresh = createScenario();
  renderDeck(fresh, labels);
  const viewport = options.viewport || { width: 800, height: 600, dpr: 1 };
  const request = buildRequest(fresh.body, viewport, {
    measure, advances, styleOf: layoutStyleOf, fullHiddenWalk: true,
    ...(options.rootFontSize != null ? { rootFontSize: options.rootFontSize } : {}),
  });
  applyBoxes(fresh.body, oracleLayoutFull(request));
  return collectState(fresh.body);
}

function cleanAllFlags() {
  for (const k of [
    '__typoraEnablePipelineReuse', '__typoraDisablePipelineReuse', '__typoraPipelineFontsReady',
    '__typoraPipelineDpr', '__typoraPipelineCacheMask', '__typoraDisableFlexBaselineAlign',
    '__typoraDisableObserverOverflowFix', '__typoraFontGeneration', '__typoraFontsGeneration',
  ]) { try { delete globalThis[k]; } catch { /* ignore */ } }
  try { delete globalThis.devicePixelRatio; } catch { globalThis.devicePixelRatio = undefined; }
  TreeMutationObserver.reset();
  setTextWidthHook(null);
  setActiveRules([]);
  setActivePseudoRules([]);
  if (setActiveVariables) setActiveVariables({});
  resetPipelineCache();
}
after(() => { cleanAllFlags(); globalThis.__typoraLayoutTrace = undefined; });

function makeArm(options = {}) {
  cleanAllFlags();
  if (options.enable !== false) globalThis.__typoraEnablePipelineReuse = true;
  if (options.disable) globalThis.__typoraDisablePipelineReuse = true;
  const labels = LABELS.slice();
  const scenario = createScenario();
  renderDeck(scenario, labels);
  const kernel = options.kernel || createWasmKernel(api);
  let rev = 0;
  const observer = {
    takeInvalidations: (root) => TreeMutationObserver.takeInvalidations(root),
    getMetricsRev: () => rev,
  };
  const backend = createRustBackend({
    kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: observer,
    ...(options.rootFontSize ? { rootFontSize: options.rootFontSize } : {}),
  });
  setTextWidthHook((node, text) => measure(layoutStyleOf(node), text));
  backend.mount(scenario.body);
  const vp = options.viewport || { width: 800, height: 600 };
  backend.compute(vp);
  TreeMutationObserver.reset();
  return {
    scenario, labels, backend, options,
    setRev: (v) => { rev = v; },
    compute: (viewport) => {
      TreeMutationObserver.reset();
      backend.compute(viewport || vp);
    },
    rerender: (viewport, nextLabels) => {
      TreeMutationObserver.reset();
      renderDeck(scenario, nextLabels || labels);
      backend.compute(viewport || vp);
    },
  };
}
function layerActivityDelta(before, after, field) {
  return ['prep', 'layout', 'collect'].reduce((s, l) => s + (after.layers[l][field] - before.layers[l][field]), 0);
}
const apiCache = () => globalThis.__typoraPipelineCache;

test('guard 1：默认 off（Enable 未设）enabled=false/disabled=true、零 store 零 NodeId 改写且输出与基线逐盒一致', () => {
  cleanAllFlags();
  globalThis.devicePixelRatio = 1;
  const cache = apiCache();
  assert.equal(cache.enabled(), false);
  assert.equal(cache.disabled(), true);
  assert.equal(cache.disabled(), !cache.enabled());

  // 默认 off 跑多轮同场景 innerHTML 重建
  const offArm = makeArm({ enable: false });
  offArm.rerender();
  offArm.rerender();
  const s = cache.stats();
  assert.equal(s.enabled, false);
  assert.equal(s.disabled, true);
  assert.equal(layerActivityDelta({ layers: { prep: { stores: 0, hits: 0, misses: 0 }, layout: { stores: 0, hits: 0, misses: 0 }, collect: { stores: 0, hits: 0, misses: 0 } } }, s, 'stores'), 0);
  assert.equal(s.layers.prep.hits + s.layers.prep.misses + s.layers.layout.hits + s.layers.layout.misses + s.layers.collect.hits + s.layers.collect.misses, 0);
  assert.equal(s.totalBytes, 0);
  assert.equal(cache.getTotalBytes(), 0);
  assertSameState(collectState(offArm.scenario.body), oracleFor(LABELS), 'default-off oracle');

  // 显式 Enable=true 开启并有真实缓存活动
  globalThis.__typoraEnablePipelineReuse = true;
  assert.equal(cache.enabled(), true);
  assert.equal(cache.disabled(), false);
  const onArm = makeArm({ enable: true });
  onArm.rerender();
  const warm = cache.stats();
  assert.ok(warm.layers.prep.stores + warm.layers.layout.stores > 0 || warm.extra.nodeIdReused > 0, 'Enable 开启后应有写入或复用活动');
  assert.ok(warm.extra.nodeIdReused > 0, 'Enable 开启后同子树重建应发生 NodeId 对账复用');

  // Disable=true 优先于 Enable=true 强制关
  globalThis.__typoraDisablePipelineReuse = true;
  assert.equal(cache.enabled(), false);
  assert.equal(cache.disabled(), true);
  assert.equal(cache.stats().enabled, false);
  assert.equal(cache.stats().disabled, true);
  const beforeOff = cache.stats();
  const prevLabels = onArm.labels.slice();
  onArm.labels[2] = 'changed-' + prevLabels[2];
  onArm.rerender(undefined, onArm.labels);
  const afterOff = cache.stats();
  assert.equal(afterOff.layers.prep.stores - beforeOff.layers.prep.stores, 0);
  assert.equal(afterOff.layers.layout.stores - beforeOff.layers.layout.stores, 0);
  assert.equal(afterOff.layers.collect.stores - beforeOff.layers.collect.stores, 0);
  assert.equal(afterOff.extra.nodeIdReused - beforeOff.extra.nodeIdReused, 0, 'off 臂零 NodeId 改写');
  assertSameState(collectState(onArm.scenario.body), oracleFor(onArm.labels), 'disable-priority oracle');
  cleanAllFlags();
});

test('guard 2：__typoraPipelineCache 接口契约（limits 精确值、JSON 克隆快照、totalBytes 与各层闭合）', () => {
  cleanAllFlags();
  globalThis.__typoraEnablePipelineReuse = true;
  const cache = apiCache();
  assert.equal(typeof cache.enabled, 'function');
  assert.equal(typeof cache.disabled, 'function');
  assert.equal(typeof cache.stats, 'function');
  assert.equal(typeof cache.getTotalBytes, 'function');
  const L = cache.limits;
  assert.deepEqual(L, {
    prep: { entries: 512, bytes: 8388608 },
    layout: { entries: 128, bytes: 16777216 },
    collect: { entries: 64, bytes: 25165824 },
    totalBytes: 50331648,
  });
  assert.equal(L.prep.bytes, 8 * 1024 * 1024);
  assert.equal(L.layout.bytes, 16 * 1024 * 1024);
  assert.equal(L.collect.bytes, 24 * 1024 * 1024);
  assert.equal(L.totalBytes, 48 * 1024 * 1024);
  const st = cache.stats();
  assert.deepEqual(st.limits, cache.limits);
  assert.equal(st.disabled, !st.enabled);
  assert.equal(typeof st.schema, 'string');
  assert.ok(st.schema.length > 0);
  for (const name of ['prep', 'layout', 'collect']) {
    for (const f of ['hits', 'misses', 'stores', 'evictions', 'entries', 'bytes']) {
      assert.equal(typeof st.layers[name][f], 'number', name + '.' + f);
    }
  }
  for (const f of ['styleSigReused', 'nodeIdReused', 'nodeIdRejected', 'layoutApplied', 'collectItemsReused', 'commitRejects', 'canonicalByteVerifyRejects']) {
    assert.equal(typeof st.extra[f], 'number', 'extra.' + f);
  }
  assert.equal(typeof st.rejectReasons, 'object');
  assert.equal(JSON.stringify(JSON.parse(JSON.stringify(st))), JSON.stringify(st), 'stats 快照纯 JSON 可克隆往返不变');
  assert.equal(typeof cache.getTotalBytes(), 'number');
  assert.equal(typeof globalThis.__typoraPipelineState.stats.totalBytes, 'number');
  cleanAllFlags();
});

test('guard 3：统一 DPR 源（key dpr 与内核 writeHeader viewport.dpr 同源，显式 dpr 优先于全局 DPR）与 DPR-only 隔离', () => {
  cleanAllFlags();
  globalThis.devicePixelRatio = 9; // 全局 DPR 故意与显式 viewport.dpr 不同
  const kernel = createWasmKernel(api);
  const seenKernelDprs = [];
  const wrappedKernel = {
    kernelV2Available: kernel.kernelV2Available,
    layout: (req, detail) => { if (req && req.viewport) seenKernelDprs.push(req.viewport.dpr); return kernel.layout(req, detail); },
    layoutDelta: (d, detail) => { if (d && d.viewport) seenKernelDprs.push(d.viewport.dpr); return kernel.layoutDelta(d, detail); },
  };
  const arm = makeArm({ enable: true, kernel: wrappedKernel, viewport: { width: 800, height: 600, dpr: 1.75 } });
  assert.equal(pipelineDpr({ dpr: 1.75 }), viewportDprOf({ dpr: 1.75 }));
  arm.rerender({ width: 800, height: 600, dpr: 1.75 });
  const b1 = pipelineCacheStats();
  arm.rerender({ width: 800, height: 600, dpr: 1.75 });
  const s1 = pipelineCacheStats();
  assert.ok(s1.extra.nodeIdReused - b1.extra.nodeIdReused >= 60, '显式 viewport.dpr 不变时即使全局 devicePixelRatio=9 也不应假失配');
  assert.ok(seenKernelDprs.every((d) => d === 1.75), '内核请求收到的 viewport.dpr 恒为显式归一值 1.75');

  // 同宽高仅改显式 dpr（1.75 -> 2）→ 必须隔离不命中并写新上下文快照，输出与 Full oracle 一致
  const b2 = pipelineCacheStats();
  const vp2 = { width: 800, height: 600, dpr: 2 };
  arm.rerender(vp2);
  const s2 = pipelineCacheStats();
  assert.equal(s2.extra.nodeIdReused - b2.extra.nodeIdReused, 0, 'DPR-only 变化不得转移 NodeId');
  assert.ok(s2.layers.prep.misses - b2.layers.prep.misses >= 12, 'DPR-only 变化 prep 旧上下文不命中');
  assert.ok(s2.layers.prep.stores - b2.layers.prep.stores >= 12, '新 DPR 上下文写新快照');
  assertSameState(collectState(arm.scenario.body), oracleFor(LABELS, { viewport: vp2 }), 'dpr-2 oracle');
  cleanAllFlags();
});

test('guard 4：metricsRev / fontsReady（真实 document.fonts.status）/ rootFontPx / baselineOff 上下文隔离与回切不污染', () => {
  cleanAllFlags();
  let rootFont = 16;
  const arm = makeArm({ enable: true, rootFontSize: () => rootFont });
  arm.rerender();
  const warmBase = pipelineCacheStats();
  arm.rerender();
  assert.ok(pipelineCacheStats().extra.nodeIdReused > warmBase.extra.nodeIdReused, '基线上下文热身命中');

  // metricsRev 变化
  arm.setRev(1);
  let b = pipelineCacheStats();
  arm.rerender();
  let s = pipelineCacheStats();
  assert.equal(s.extra.nodeIdReused - b.extra.nodeIdReused, 0, 'metricsRev 变化不得命中旧上下文');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.labels), 'metricsRev-change oracle');
  arm.setRev(0);

  // fontsReady 真实 document.fonts.status='loading'（无测试覆盖 flag）
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { fonts: { status: 'loading' } };
    b = pipelineCacheStats();
    arm.rerender();
    s = pipelineCacheStats();
    assert.equal(s.layers.prep.hits + s.layers.prep.misses + s.layers.prep.stores - (b.layers.prep.hits + b.layers.prep.misses + b.layers.prep.stores), 0, 'fonts.status=loading 时不查不写 prep');
    assert.equal(s.extra.nodeIdReused - b.extra.nodeIdReused, 0);
    assertSameState(collectState(arm.scenario.body), oracleFor(arm.labels), 'fonts-loading oracle');
    globalThis.document = { fonts: { status: 'loaded' } };
    assert.equal(pipelineDpr({ dpr: 2 }), 2);
  } finally {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
  }
  // 字体恢复后同上下文可再次建立复用
  arm.rerender();
  arm.rerender();
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.labels), 'fonts-restored oracle');

  // rootFontPx 变化隔离
  rootFont = 20;
  b = pipelineCacheStats();
  arm.rerender();
  s = pipelineCacheStats();
  assert.equal(s.extra.nodeIdReused - b.extra.nodeIdReused, 0, 'rootFontPx 变化不得复用旧上下文');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.labels, { rootFontSize: 20 }), 'rootFont-20 oracle');
  rootFont = 16;

  // baselineOff 变化隔离
  globalThis.__typoraDisableFlexBaselineAlign = true;
  b = pipelineCacheStats();
  arm.rerender();
  s = pipelineCacheStats();
  assert.equal(s.extra.nodeIdReused - b.extra.nodeIdReused, 0, 'baselineOff 变化不得复用旧上下文');
  assertSameState(collectState(arm.scenario.body), oracleFor(arm.labels), 'baselineOff oracle');
  delete globalThis.__typoraDisableFlexBaselineAlign;
  cleanAllFlags();
});

test('guard 5：提交前复核拒绝——捕获后 env metricsRev 变化丢弃候选，commitRejects 与 rejectReason 增加且不写脏 prep', () => {
  cleanAllFlags();
  globalThis.__typoraEnablePipelineReuse = true;
  let bumpRevDuringKernel = false;
  let rev = 10;
  const baseKernel = createWasmKernel(api);
  const triggerMutationAfterCall = (fn) => (req, detail) => {
    const res = fn(req, detail);
    if (bumpRevDuringKernel) {
      bumpRevDuringKernel = false;
      rev += 1; // 模拟内核运行/重入回调后度量代次已变化
    }
    return res;
  };
  const kernel = {
    kernelV2Available: true,
    layout: triggerMutationAfterCall((r, d) => baseKernel.layout(r, d)),
    layoutDelta: triggerMutationAfterCall((d, detail) => baseKernel.layoutDelta(d, detail)),
  };
  const scenario = createScenario();
  const labels = LABELS.slice();
  renderDeck(scenario, labels);
  const observer = {
    takeInvalidations: (root) => TreeMutationObserver.takeInvalidations(root),
    getMetricsRev: () => rev,
  };
  const backend = createRustBackend({ kernel, measure, advances, styleOf: layoutStyleOf, treeObserver: observer });
  setTextWidthHook((node, text) => measure(layoutStyleOf(node), text));
  backend.mount(scenario.body);
  backend.compute({ width: 800, height: 600, dpr: 1 });
  TreeMutationObserver.reset();

  // 先切一个变化内容并跑一帧拿 prep 基线，再切新内容使本帧必有候选深建
  const nextLabels = labels.slice();
  nextLabels[3] = 'card-3-mutated';
  TreeMutationObserver.reset();
  renderDeck(scenario, nextLabels);
  backend.compute({ width: 800, height: 600, dpr: 1 });

  // 本帧：切到另一个新内容让 prep 候选深建，并在 layoutDelta 内核调用返回后把 metricsRev 改掉 → 提交复核应拦截
  const nextLabels2 = nextLabels.slice();
  nextLabels2[3] = 'card-3-mutated-again';
  TreeMutationObserver.reset();
  renderDeck(scenario, nextLabels2);
  const before = pipelineCacheStats();
  bumpRevDuringKernel = true;
  backend.compute({ width: 800, height: 600, dpr: 1 });
  const after = pipelineCacheStats();

  assert.ok(after.extra.commitRejects - before.extra.commitRejects >= 1, 'commitRejects 应因提交前复核失败增加');
  assert.ok((after.rejectReasons['commit-revalidate-failed'] || 0) - (before.rejectReasons['commit-revalidate-failed'] || 0) >= 1, 'rejectReasons 记录 commit-revalidate-failed');
  assert.equal(after.layers.prep.stores - before.layers.prep.stores, 0, '复核失败帧 post-layout prep 不得写入');
  assertSameState(collectState(scenario.body), oracleFor(nextLabels2), 'commit-rejected frame oracle');

  // 后续 env 稳定帧仍可正常写缓存，说明丢弃候选未破坏缓存状态
  TreeMutationObserver.reset();
  const labels3 = nextLabels2.slice();
  labels3[4] = 'card-4-next';
  renderDeck(scenario, labels3);
  const beforeStable = pipelineCacheStats();
  backend.compute({ width: 800, height: 600, dpr: 1 });
  const afterStable = pipelineCacheStats();
  assert.ok(afterStable.layers.prep.stores - beforeStable.layers.prep.stores >= 1, 'env 稳定后恢复正常写入');
  assertSameState(collectState(scenario.body), oracleFor(labels3), 'stable-after-reject oracle');
  cleanAllFlags();
});

test('guard 6：canonical 字节复核与 hash 索引键上下文复核（命中索引但字节被篡改/上下文不符拒绝并走原路径）', () => {
  cleanAllFlags();
  globalThis.__typoraEnablePipelineReuse = true;
  const labels = LABELS.slice();
  // 先用与 pipeline-subtree-cache 相同的流程让 card2 拥有 prep 快照
  const arm = makeArm({ enable: true });
  arm.rerender();
  labels[2] = 'c2X';
  arm.rerender(undefined, labels);
  // 再切走再切回，先确认 prep 确实已有 c2X 条目可被命中
  const labelsBack = LABELS.slice();
  arm.rerender(undefined, labelsBack);
  const beforeHit = pipelineCacheStats();
  arm.rerender(undefined, labels);
  const hitConfirm = pipelineCacheStats();
  assert.ok(hitConfirm.layers.prep.hits - beforeHit.layers.prep.hits >= 1, '前置条件：目标子树 prep 快照可被命中');

  // 找到 prep 层内对应条目并篡改其模板对象（使 canonical(value) != record.canonical）
  const map = globalThis.__typoraPipelineState.layers.prep;
  let targetKey = null;
  for (const [k, rec] of map) {
    if (rec && rec.value && Array.isArray(rec.value.entries) && rec.value.entries.some((e) => e && e.text && String(e.text).includes('c2X'))) {
      targetKey = k;
      break;
    }
  }
  assert.ok(targetKey, '找到 c2X 的 prep 缓存键');
  const targetRec = map.get(targetKey);
  // 篡改模板字段（hash key 本身不变，map.get(key) 必然命中索引）
  targetRec.value.entries[0].style = { ...(targetRec.value.entries[0].style || {}), width: '9999px' };

  const b = pipelineCacheStats();
  arm.rerender(undefined, labelsBack);
  arm.rerender(undefined, labels);
  const s = pipelineCacheStats();
  assert.ok(s.extra.canonicalByteVerifyRejects - b.extra.canonicalByteVerifyRejects >= 1, 'canonical 字节被篡改必须触发 canonicalByteVerifyRejects');
  assert.ok((s.rejectReasons['byte-verify-fail'] || 0) - (b.rejectReasons['byte-verify-fail'] || 0) >= 1, 'rejectReasons 记 byte-verify-fail');
  assertSameState(collectState(arm.scenario.body), oracleFor(labels), 'byte-verify-reject fallback oracle 逐盒一致');

  cleanAllFlags();
});

test('guard 6b：直接验证 pipelineCacheLookup 在 hash 索引命中但完整内容/上下文不符时不计 hit 并拒绝', () => {
  cleanAllFlags();
  globalThis.__typoraEnablePipelineReuse = true;

  // 用公开写入接口写入一条纯数据值，再用错误的预期上下文 verifyFn 查同一 key
  assert.equal(typeof pipelineCacheSet, 'function');
  pipelineCacheSet('prep', 'idx-key-hash-collide', { expected: 'A', payload: [1, 2, 3] }, 2048, { digest: 'dA', contextKey: 'ctxA' });
  const before = pipelineCacheStats();
  const missHit = pipelineCacheLookup('prep', 'idx-key-hash-collide', (val) => (val.expected === 'B' ? null : 'context-mismatch'));
  const after = pipelineCacheStats();
  assert.equal(missHit, undefined, '复核不通过不得返回缓存值');
  assert.equal(after.layers.prep.hits - before.layers.prep.hits, 0, '复核拒绝不得计 hits');
  assert.equal(after.layers.prep.misses - before.layers.prep.misses, 1, '复核拒绝按 miss 计');
  assert.equal(after.layers.prep.rejects - before.layers.prep.rejects, 1, '复核拒绝计 rejects');
  assert.equal((after.rejectReasons['context-mismatch'] || 0) - (before.rejectReasons['context-mismatch'] || 0), 1);
  // 正确复核则命中
  const okHit = pipelineCacheLookup('prep', 'idx-key-hash-collide', (val) => (val.expected === 'A' ? null : 'context-mismatch'));
  assert.ok(okHit && okHit.expected === 'A');
  cleanAllFlags();
});


test('guard 7：NodeId 墓碑复核——已删除（非 obs.live）旧节点放进 rebuild 快照也不复活，nodeIdRejected 增加且结果与 oracle 一致', () => {
  cleanAllFlags();
  globalThis.__typoraEnablePipelineReuse = true;
  // 构建小场景：容器 C 只有一个与 oldCard 结构完全一致的卡片，便于把 tombstone oldCard 放进快照
  const body = new UINode('body');
  body._ownerDocument = {};
  body.style.width = '800px'; body.style.fontSize = '14px';
  const c = new UINode('div');
  c.style.display = 'block'; c.style.width = '400px';
  const cardBtnHtml = (label) => '<button style="display:block;width:60px">' + cardMarkup(label, '') + '</button>';
  body.appendChild(c);
  c.innerHTML = cardBtnHtml('card-A');
  const oldCard = c._children.find((n) => n.nodeType !== 3);
  setTextWidthHook((n, t) => measure(layoutStyleOf(n), t));
  const backend = createRustBackend({
    kernel: createWasmKernel(api), measure, advances, styleOf: layoutStyleOf, treeObserver: TreeMutationObserver,
  });
  backend.mount(body);
  backend.compute({ width: 800, height: 600, dpr: 1 });
  TreeMutationObserver.reset();

  // 删除 oldCard 并跑一帧让它从 obs.live / 内核中移除成为墓碑
  c.removeChild(oldCard);
  backend.compute({ width: 800, height: 600, dpr: 1 });
  TreeMutationObserver.reset();

  // 塞入伪造的旧快照（oldChildren 指向已删除的 oldCard），再触发一次同内容 innerHTML rebuild
  const digest = pipelineSubtreeDigest(oldCard, layoutStyleOf, null);
  c._pipelineRebuildSnapshot = {
    oldChildren: [oldCard],
    oldDigests: [digest],
    parentSelfDigest: pipelineNodeSelfDigest(c, layoutStyleOf, null),
  };
  const before = pipelineCacheStats();
  c.innerHTML = cardBtnHtml('card-A'); // 同内容完整 button 子节点 + op:'rebuild' 记录，保留已有快照
  backend.compute({ width: 800, height: 600, dpr: 1 });
  const after = pipelineCacheStats();
  const newCard = c._children.find((n) => n.nodeType !== 3 && !n.pseudo);
  assert.ok(newCard, '新卡存在');
  assert.notEqual(newCard._nodeId, oldCard._nodeId, '墓碑旧卡 NodeId 不得复活到新 DOM 节点');
  assert.ok(after.extra.nodeIdRejected - before.extra.nodeIdRejected >= 1, '墓碑/非 live 拒绝应计 nodeIdRejected');
  assert.ok((after.rejectReasons['nodeid-tombstone'] || 0) - (before.rejectReasons['nodeid-tombstone'] || 0) >= 1, 'rejectReasons 记 nodeid-tombstone');

  const oracleBody = new UINode('body');
  oracleBody.style.width = '800px'; oracleBody.style.fontSize = '14px';
  const oracleC = new UINode('div');
  oracleC.style.display = 'block'; oracleC.style.width = '400px';
  oracleBody.appendChild(oracleC);
  oracleC.innerHTML = cardBtnHtml('card-A');
  const oracleReq = buildRequest(oracleBody, { width: 800, height: 600, dpr: 1 }, { measure, advances, styleOf: layoutStyleOf, fullHiddenWalk: true });
  applyBoxes(oracleBody, oracleLayoutFull(oracleReq));
  const oracleCard = oracleC._children.find((n) => n.nodeType !== 3);
  assert.deepEqual(
    newCard.layout && [bitsOf(newCard.layout.x), bitsOf(newCard.layout.y), bitsOf(newCard.layout.w), bitsOf(newCard.layout.h)],
    [bitsOf(oracleCard.layout.x), bitsOf(oracleCard.layout.y), bitsOf(oracleCard.layout.w), bitsOf(oracleCard.layout.h)],
    '新卡布局盒与 Full oracle 一致',
  );
  cleanAllFlags();
});

test('guard 8：预算硬顶强制——持续超量写入后各层 entries/bytes 与 totalBytes 恒不超 limits，evictions 增长且存活条目正确', () => {
  cleanAllFlags();
  globalThis.__typoraEnablePipelineReuse = true;
  const cache = apiCache();
  resetPipelineCache();

  const writeMany = (layer, count, payloadChars) => {
    const blob = 'x'.repeat(payloadChars);
    for (let i = 0; i < count; i += 1) {
      const key = layer + '-budget-key-' + i;
      // 写入时调用公开 API（走内部 store；同时验证接口存在）
      const ok = pipelineCacheSet(layer, key, { i, layer, blob }, null, { digest: 'd' + i, contextKey: 'ctx-budget' });
      assert.equal(typeof ok, 'boolean');
    }
  };
  // prep：>512 条且字节超 8MiB
  writeMany('prep', 900, 28 * 1024); // 900 × ~56KB UTF16 ≈ 50MB 压力
  // layout：>128 条且字节超 16MiB
  writeMany('layout', 180, 120 * 1024);
  // collect：>64 条且字节超 24MiB
  writeMany('collect', 110, 280 * 1024);

  // 单条超过单层 8MiB 上限的巨型值必须被拒绝且不破坏预算
  const huge = 'z'.repeat(10 * 1024 * 1024);
  const beforeOversize = cache.stats();
  const okHuge = pipelineCacheSet('prep', 'oversize-single-entry', { huge }, null, { digest: 'big', contextKey: 'ctx-budget' });
  assert.equal(okHuge, false, '单条超 prep 层字节上限必须拒绝写入');
  const afterOversize = cache.stats();
  assert.equal(afterOversize.layers.prep.entries, beforeOversize.layers.prep.entries);
  assert.ok((afterOversize.rejectReasons.budget || 0) >= 1, '超预算拒绝记 budget reason');

  const st = cache.stats();
  assert.ok(st.layers.prep.entries <= 512 && st.layers.prep.bytes <= L_bytes('prep'));
  assert.ok(st.layers.layout.entries <= 128 && st.layers.layout.bytes <= L_bytes('layout'));
  assert.ok(st.layers.collect.entries <= 64 && st.layers.collect.bytes <= L_bytes('collect'));
  assert.ok(st.totalBytes <= L_bytes('total'));
  assert.equal(st.totalBytes, st.layers.prep.bytes + st.layers.layout.bytes + st.layers.collect.bytes, 'totalBytes 与各层 bytes 求和闭合');
  assert.equal(cache.getTotalBytes(), st.totalBytes, 'getTotalBytes 与 stats.totalBytes 闭合');
  assert.equal(globalThis.__typoraPipelineState.stats.totalBytes, st.totalBytes, '共享 state 标量同步');
  assert.ok(st.layers.prep.evictions > 0 && st.layers.layout.evictions > 0 && st.layers.collect.evictions > 0, '三层超量均发生 LRU 淘汰');

  // 存活条目（最近写入/命中的 MRU）读取仍正确且内容未被篡改
  const newestCollectKey = 'collect-budget-key-109';
  const beforeRead = cache.stats();
  const hit = pipelineCacheLookup('collect', newestCollectKey, (v) => (v && v.i === 109 ? null : 'context-mismatch'));
  const afterRead = cache.stats();
  assert.ok(hit && hit.i === 109 && hit.layer === 'collect' && typeof hit.blob === 'string', '存活 MRU 条目内容完整可读');
  assert.equal(afterRead.layers.collect.hits - beforeRead.layers.collect.hits, 1);
  cleanAllFlags();
});

test('guard 9：固定种子 40 步随机 innerHTML 重建/文本/视口/DPR 混合变更，Pipeline on 连续会话与 off 及 Full oracle 三方逐盒一致', () => {
  cleanAllFlags();
  let seed = 0x48bcfdc;
  const rand = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
  const labels = LABELS.map((s) => 'lbl-' + s);
  // 两个独立臂各自绑定独立 backend/DOM；共享的全局 TreeMutationObserver 在每步每臂操作前后 reset 隔离。
  const offArm = makeArm({ enable: false });
  const onArmOnly = makeArm({ enable: true });
  const currentLabels = labels.slice();
  let vp = { width: 800, height: 600, dpr: 1 };
  for (let step = 0; step < 40; step += 1) {
    const r = rand();
    if (r < 0.35) {
      // 同内容重建
    } else if (r < 0.7) {
      const idx = Math.floor(rand() * currentLabels.length);
      currentLabels[idx] = currentLabels[idx] + '-' + Math.floor(rand() * 1000).toString(36);
    } else if (r < 0.88) {
      vp = { width: 640 + Math.floor(rand() * 5) * 40, height: 600, dpr: [1, 1.5, 2][Math.floor(rand() * 3)] };
    } else {
      currentLabels.reverse();
    }
    TreeMutationObserver.reset();
    globalThis.__typoraEnablePipelineReuse = true;
    delete globalThis.__typoraDisablePipelineReuse;
    onArmOnly.rerender({ ...vp }, currentLabels);
    assertSameState(collectState(onArmOnly.scenario.body), oracleFor(currentLabels, { viewport: { ...vp } }), 'step-' + step + '-on-vs-oracle');
    // off 对照：同一步在 off 臂重放同一变更
    TreeMutationObserver.reset();
    globalThis.__typoraDisablePipelineReuse = true;
    delete globalThis.__typoraEnablePipelineReuse;
    offArm.rerender({ ...vp }, currentLabels);
    globalThis.__typoraEnablePipelineReuse = true;
    delete globalThis.__typoraDisablePipelineReuse;
    assertSameState(collectState(onArmOnly.scenario.body), collectState(offArm.scenario.body), 'step-' + step + '-on-vs-off');
    TreeMutationObserver.reset();
  }
  assert.ok(onArmOnly.scenario.body.layout.w > 0);
  cleanAllFlags();
});

function L_bytes(name) {
  if (name === 'total') return 50331648;
  return PIPELINE_LIMITS[name].bytes;
}
