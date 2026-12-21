import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWasmKernel } from '../src/layout/wasm-kernel.js';
import { buildRequest } from '../src/layout/rust-backend.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wasmBytes = readFileSync(path.join(rootDir, 'layout-kernel', 'dist', 'layout_kernel.wasm'));

const VP = { width: 480, height: 600 };
const METRICS = {
  width: 20, ascent: 14, descent: 4, strutAscent: 14, normalLineHeight: 20,
  xHeight: 7, trimWidth: 20, chWidth: 8, spaceWidth: 5, lineAscent: 14, lineBoxHeight: 20,
};
const measure = (style, text) => {
  const value = text == null ? '' : String(text);
  const width = Array.from(value).length * 10;
  return { ...METRICS, width, trimWidth: width, spaceWidth: 5 };
};
const advances = (style, text) => Array.from(String(text == null ? '' : text)).map(() => 10);
const textNode = (text) => ({ nodeType: 3, tagName: '#text', tag: '#text', text, textContent: text, nodeValue: text, style: {}, children: [], childNodes: [] });
const el = (tag, style, children = []) => ({
  nodeType: 1, tagName: tag, tag, style, childNodes: children, children, _children: children, text: '',
});
const BODY_STYLE = { display: 'block', width: '480px', fontSize: '15px', lineHeight: '20px' };
const CARD_STYLE = {
  display: 'block', overflow: 'hidden', boxSizing: 'border-box', width: '240px',
  margin: '4px', padding: '4px', borderWidth: '1px', borderStyle: 'solid',
  fontSize: '15px', lineHeight: '20px',
};
const LABEL_STYLE = { display: 'block', fontSize: '15px', lineHeight: '20px' };

async function freshKernel(options = {}) {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const kernel = createWasmKernel(instance.exports, options);
  assert.equal(kernel.kernelV2Available, true);
  return kernel;
}
function requestFor(tree) {
  return buildRequest(tree, VP, { measure, advances });
}
function makeBodyOnlyTree() {
  return el('body', { ...BODY_STYLE });
}
function makeFullTree() {
  const label = el('div', { ...LABEL_STYLE }, [textNode('AB')]);
  const card = el('div', { ...CARD_STYLE }, [label]);
  return el('body', { ...BODY_STYLE }, [card]);
}
function entryByTagStyle(entries, testFn) {
  return entries.find((entry) => entry && testFn(entry));
}
function assertResponseMatches(actualNodes, oracleNodes, label) {
  const a = new Map((actualNodes || []).map((node) => [node.path, node]));
  for (const want of oracleNodes || []) {
    const got = a.get(want.path);
    assert.ok(got, label + ': missing node ' + want.path);
    assert.deepEqual(got.rect, want.rect, label + ': rect ' + want.path);
    assert.deepEqual(got.content, want.content, label + ': content ' + want.path);
    assert.deepEqual(got.lines || [], want.lines || [], label + ': lines ' + want.path);
  }
}

test('warmTemplateFrame 写入、live 增量命中与 Full oracle 逐 bit 一致，Reset 保留全局缓存', async () => {
  const prevV2 = globalThis.__typoraKernelV2;
  const prevDisable = globalThis.__typoraDisableTemplateCache;
  const prevProbe = globalThis.__typoraKernelV2Probe;
  globalThis.__typoraKernelV2 = true;
  delete globalThis.__typoraDisableTemplateCache;
  try {
    const kernel = await freshKernel();
    const bodyOnlyEntry = requestFor(makeBodyOnlyTree()).nodes[0];
    const fullEntries = requestFor(makeFullTree()).nodes;
    const cardEntry = entryByTagStyle(fullEntries, (entry) => entry.path.split('/').length === 2 && entry.tag === 'div');
    const labelEntry = entryByTagStyle(fullEntries, (entry) => entry.path.split('/').length === 3 && entry.tag === 'div');
    assert.ok(cardEntry && labelEntry);

    const warm = kernel.warmTemplateFrame({
      treeKey: 'warm:js:t1', viewport: VP, entries: fullEntries,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(warm.ok, true);
    assert.equal(warm.status, 0);
    assert.equal(warm.templateHits, 0);
    assert.equal(warm.templateMisses, 0);
    assert.ok(warm.templateEntries >= 1, 'warm 应写入模板条目');
    assert.ok(warm.templateBytes > 0 && warm.templateBytes <= 12 * 1024 * 1024);

    const liveFull = kernel.layout({
      tree: 'live:js:t1', viewport: VP, nodes: [bodyOnlyEntry],
    });
    assert.ok(Array.isArray(liveFull.nodes) && liveFull.nodes.length === 1);

    globalThis.__typoraKernelV2Probe = {};
    const liveDelta = kernel.layoutDelta({
      tree: 'live:js:t1', viewport: VP, reset: false, remove: [],
      upsert: [cardEntry, labelEntry],
    });
    assert.ok(liveDelta && Array.isArray(liveDelta.nodes));
    const stats = kernel.getTemplateStats();
    assert.ok(stats.last.hits >= 1, 'live 增量插入应命中模板');
    assert.equal(stats.last.misses, 0, '同结构/样式/文本/revision 不应 miss');
    assert.ok(stats.last.entries >= 1);
    assert.ok(stats.last.bytes <= 12 * 1024 * 1024);
    assert.equal(globalThis.__typoraKernelV2Probe.templateHits >= 1, true, 'probe 增 templateHits');
    assert.ok(globalThis.__typoraKernelV2Probe.templateEntries >= 1);

    // Full oracle：新实例禁用模板，逐 bit 对比
    const oracleKernel = await freshKernel();
    globalThis.__typoraDisableTemplateCache = true;
    const fullEntriesForOracle = requestFor(makeFullTree()).nodes;
    const oracle = oracleKernel.layout({
      tree: 'oracle:js', viewport: VP, nodes: fullEntriesForOracle,
    });
    assert.ok(oracle && Array.isArray(oracle.nodes));
    assertResponseMatches(liveDelta.nodes, oracle.nodes, 'template hit vs oracle');
    assert.equal(oracleKernel.getTemplateStats().last.hits, 0, 'disable 不命中');
    assert.equal(oracleKernel.getTemplateStats().last.entries, 0);
    delete globalThis.__typoraDisableTemplateCache;

    // Reset 释放 warm session 但保留全局 TemplateCache；另一个 live 会话仍可命中
    const reset = kernel.resetWarmTree('warm:js:t1', VP);
    assert.equal(reset.ok, true);
    assert.ok(reset.templateEntries >= 1, 'Reset 保留模板条目');
    assert.ok(reset.templateBytes > 0);

    const live2Full = kernel.layout({
      tree: 'live:js:t2', viewport: VP, nodes: [bodyOnlyEntry],
    });
    assert.ok(live2Full && Array.isArray(live2Full.nodes));
    const fullEntries2 = requestFor(makeFullTree()).nodes;
    const card2 = entryByTagStyle(fullEntries2, (entry) => entry.path.split('/').length === 2 && entry.tag === 'div');
    const label2 = entryByTagStyle(fullEntries2, (entry) => entry.path.split('/').length === 3 && entry.tag === 'div');
    const live2Delta = kernel.layoutDelta({
      tree: 'live:js:t2', viewport: VP, reset: false, remove: [],
      upsert: [card2, label2],
    });
    assert.ok(live2Delta && Array.isArray(live2Delta.nodes));
    assert.ok(kernel.getTemplateStats().last.hits >= 1, 'Reset 后 template cache 仍命中');
    assertResponseMatches(live2Delta.nodes, oracle.nodes, 'post-reset hit vs oracle');
  } finally {
    if (prevV2 === undefined) delete globalThis.__typoraKernelV2; else globalThis.__typoraKernelV2 = prevV2;
    if (prevDisable === undefined) delete globalThis.__typoraDisableTemplateCache; else globalThis.__typoraDisableTemplateCache = prevDisable;
    if (prevProbe === undefined) delete globalThis.__typoraKernelV2Probe; else globalThis.__typoraKernelV2Probe = prevProbe;
  }
});

test('warmTemplateFrame 校验/禁用开关与 warm-live 同 key 混合', async () => {
  const prevV2 = globalThis.__typoraKernelV2;
  const prevDisable = globalThis.__typoraDisableTemplateCache;
  globalThis.__typoraKernelV2 = true;
  try {
    const kernel = await freshKernel();
    const bodyOnlyEntry = requestFor(makeBodyOnlyTree()).nodes[0];
    const fullEntries = requestFor(makeFullTree()).nodes;
    const cardEntry = entryByTagStyle(fullEntries, (entry) => entry.path.split('/').length === 2 && entry.tag === 'div');
    const labelEntry = entryByTagStyle(fullEntries, (entry) => entry.path.split('/').length === 3 && entry.tag === 'div');

    // warm + 全局 disable：不写模板
    globalThis.__typoraDisableTemplateCache = true;
    const disabledWarm = kernel.warmTemplateFrame({
      treeKey: 'warm:js:dis', viewport: VP, entries: fullEntries,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(disabledWarm.ok, true);
    assert.equal(disabledWarm.templateEntries, 0);
    assert.equal(disabledWarm.templateBytes, 0);
    delete globalThis.__typoraDisableTemplateCache;

    // 坏 marks：无效/重复
    const bad1 = kernel.warmTemplateFrame({
      treeKey: 'warm:js:bad1', viewport: VP, entries: fullEntries,
      templateMarks: [{ path: 'missing/path', templateId: 1 }],
    });
    assert.equal(bad1.ok, false);
    const bad2 = kernel.warmTemplateFrame({
      treeKey: 'warm:js:bad2', viewport: VP, entries: fullEntries,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }, { path: cardEntry.path, templateId: 2 }],
    });
    assert.equal(bad2.ok, false);

    // 正常 warm 写入
    const warm = kernel.warmTemplateFrame({
      treeKey: 'warm:js:ok', viewport: VP, entries: fullEntries,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(warm.ok, true);
    assert.ok(warm.templateEntries >= 1);

    // 已存在 live 会话同 tree_key 发 warm → status=2 / ok=false
    const live = kernel.layout({ tree: 'mixed:js', viewport: VP, nodes: [bodyOnlyEntry] });
    assert.ok(live && Array.isArray(live.nodes));
    const mixed = kernel.warmTemplateFrame({
      treeKey: 'mixed:js', viewport: VP, entries: fullEntries,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(mixed.ok, false);
    assert.equal(mixed.status, 2);

    // live disable 帧：hits/misses=0，条目保留
    globalThis.__typoraDisableTemplateCache = true;
    const liveDis = kernel.layout({
      tree: 'live:js:dis', viewport: VP,
      nodes: requestFor(makeFullTree()).nodes,
    });
    assert.ok(liveDis && Array.isArray(liveDis.nodes));
    let stats = kernel.getTemplateStats();
    assert.equal(stats.last.hits, 0);
    assert.equal(stats.last.misses, 0);
    assert.ok(stats.last.entries >= 1, 'disable 不删除已有模板');
    delete globalThis.__typoraDisableTemplateCache;

    // 正常 live 插入同结构子树命中（使用另一会话）
    const liveFull = kernel.layout({ tree: 'live:js:fresh', viewport: VP, nodes: [bodyOnlyEntry] });
    assert.ok(liveFull && Array.isArray(liveFull.nodes));
    const delta = kernel.layoutDelta({
      tree: 'live:js:fresh', viewport: VP, reset: false, remove: [],
      upsert: [cardEntry, labelEntry],
    });
    assert.ok(delta && Array.isArray(delta.nodes));
    stats = kernel.getTemplateStats();
    assert.ok(stats.last.hits >= 1);
    assert.equal(stats.last.misses, 0);
  } finally {
    if (prevV2 === undefined) delete globalThis.__typoraKernelV2; else globalThis.__typoraKernelV2 = prevV2;
    if (prevDisable === undefined) delete globalThis.__typoraDisableTemplateCache; else globalThis.__typoraDisableTemplateCache = prevDisable;
  }
});

test('metricsRev 失配：旧模板条目保留但永不命中，重算结果与 oracle 逐 bit 一致', async () => {
  const prevV2 = globalThis.__typoraKernelV2;
  const prevDisable = globalThis.__typoraDisableTemplateCache;
  const prevProbe = globalThis.__typoraKernelV2Probe;
  globalThis.__typoraKernelV2 = true;
  delete globalThis.__typoraDisableTemplateCache;
  delete globalThis.__typoraKernelV2Probe;
  try {
    let rev = 0;
    const kernel = await freshKernel({ getMetricsRev: () => rev });
    const bodyOnlyEntry = requestFor(makeBodyOnlyTree()).nodes[0];
    const fullEntries = requestFor(makeFullTree()).nodes;
    const cardEntry = entryByTagStyle(fullEntries, (entry) => entry.path.split('/').length === 2 && entry.tag === 'div');
    const labelEntry = entryByTagStyle(fullEntries, (entry) => entry.path.split('/').length === 3 && entry.tag === 'div');
    assert.ok(cardEntry && labelEntry);
    const warm = kernel.warmTemplateFrame({
      treeKey: 'warm:rev', viewport: VP, entries: fullEntries,
      templateMarks: [{ path: cardEntry.path, templateId: 1 }],
    });
    assert.equal(warm.ok, true);
    assert.ok(warm.templateEntries >= 1);

    // rev0：live 插入命中模板
    kernel.layout({ tree: 'live:rev0', viewport: VP, nodes: [bodyOnlyEntry] });
    const hit = kernel.layoutDelta({ tree: 'live:rev0', viewport: VP, reset: false, remove: [], upsert: [cardEntry, labelEntry] });
    assert.ok(hit && Array.isArray(hit.nodes));
    const hitStats = kernel.getTemplateStats();
    assert.ok(hitStats.last.hits >= 1, 'rev0 同结构命中');
    const entriesAfterWarm = hitStats.last.entries;
    assert.ok(entriesAfterWarm >= 1);

    // rev 0→1：同结构/样式/文本但 TextBundle metrics_rev 变为 1
    rev = 1;
    const bodyOnlyEntry1 = requestFor(makeBodyOnlyTree()).nodes[0];
    kernel.layout({ tree: 'live:rev1', viewport: VP, nodes: [bodyOnlyEntry1] });
    const before = kernel.getTemplateStats().total;
    const miss = kernel.layoutDelta({ tree: 'live:rev1', viewport: VP, reset: false, remove: [], upsert: [cardEntry, labelEntry] });
    assert.ok(miss && Array.isArray(miss.nodes));
    const after = kernel.getTemplateStats();
    assert.equal(after.total.hits - before.hits, 0, '旧 font_metrics_rev 条目永不命中');
    assert.ok(after.total.misses - before.misses >= 1, '版本失配必 miss');
    assert.ok(after.last.entries >= 1, '旧模板条目仍保留在缓存中');

    // oracle：禁用模板同 revision Full 布局，逐 bit 对比 miss 后重算几何
    const oracleEntries = requestFor(makeFullTree()).nodes;
    globalThis.__typoraDisableTemplateCache = true;
    const oracle = kernel.layout({ tree: 'oracle:rev1', viewport: VP, nodes: oracleEntries });
    delete globalThis.__typoraDisableTemplateCache;
    const oracleByPath = new Map((oracle.nodes || []).map((node) => [node.path, node]));
    for (const node of miss.nodes) {
      const want = oracleByPath.get(node.path);
      assert.ok(want, 'oracle missing ' + node.path);
      assert.deepEqual(node.rect, want.rect, 'rect ' + node.path);
      assert.deepEqual(node.content, want.content, 'content ' + node.path);
      assert.deepEqual(node.lines || [], want.lines || [], 'lines ' + node.path);
    }
  } finally {
    if (prevV2 === undefined) delete globalThis.__typoraKernelV2; else globalThis.__typoraKernelV2 = prevV2;
    if (prevDisable === undefined) delete globalThis.__typoraDisableTemplateCache; else globalThis.__typoraDisableTemplateCache = prevDisable;
    if (prevProbe === undefined) delete globalThis.__typoraKernelV2Probe; else globalThis.__typoraKernelV2Probe = prevProbe;
  }
});
