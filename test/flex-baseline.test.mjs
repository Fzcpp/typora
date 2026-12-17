import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRequest, compactStyle } from '../src/layout/rust-backend.js';

const FLAG = '__typoraDisableFlexBaselineAlign';
const VIEWPORT = { width: 400, height: 300 };

function withFallback(value, fn) {
  const previous = globalThis[FLAG];
  if (value === undefined) delete globalThis[FLAG];
  else globalThis[FLAG] = value;
  try { return fn(); } finally {
    if (previous === undefined) delete globalThis[FLAG];
    else globalThis[FLAG] = previous;
  }
}

const el = (tag, style, children = []) => ({
  nodeType: 1,
  tagName: tag,
  tag,
  style,
  _children: children,
  children,
  childNodes: children,
  text: '',
});

function tree() {
  const child = el('span', { alignSelf: 'baseline' });
  const flex = el('div', { display: 'flex', alignItems: 'baseline', justifyContent: 'center' }, [child]);
  const body = el('body', { display: 'block', width: '400px', height: '300px' }, [flex]);
  return { body, flex, child };
}

function pickEntries(entries) {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const flex = [...byPath.values()].find((entry) => entry.tag === 'div');
  const child = [...byPath.values()].find((entry) => entry.tag === 'span');
  return { flex, child };
}

function emptyDelta() {
  return { cache: new Map(), upserts: [], visited: new Set(), oldKeys: new Set() };
}

const measure = () => null;

test('__typoraDisableFlexBaselineAlign 在请求侧把 alignItems/alignSelf baseline 降级，且不碰其他值', () => {
  const source = { display: 'flex', alignItems: 'baseline', alignSelf: ' BASELINE ', justifyContent: 'center' };
  const normal = withFallback(undefined, () => compactStyle({ ...source }, VIEWPORT, 16, 16));
  assert.equal(normal.alignItems, 'baseline');
  assert.equal(normal.alignSelf, ' BASELINE ');
  assert.equal(normal.justifyContent, 'center');
  const fallback = withFallback(true, () => compactStyle({ ...source }, VIEWPORT, 16, 16));
  assert.equal(fallback.alignItems, 'flex-start');
  assert.equal(fallback.alignSelf, 'flex-start');
  assert.equal(fallback.justifyContent, 'center');
  const centered = withFallback(true, () => compactStyle({ alignItems: 'center', alignSelf: 'flex-end' }, VIEWPORT, 16, 16));
  assert.equal(centered.alignItems, 'center');
  assert.equal(centered.alignSelf, 'flex-end');
});

test('COMPACT_STYLE_CACHE 键包含 baseline 回退开关，切换开关不返回旧值', () => {
  const source = { display: 'flex', alignItems: 'baseline', alignSelf: 'baseline' };
  const normal = withFallback(false, () => compactStyle(source, VIEWPORT, 16, 16));
  assert.equal(normal.alignItems, 'baseline');
  assert.equal(normal.alignSelf, 'baseline');
  const fallback = withFallback(true, () => compactStyle(source, VIEWPORT, 16, 16));
  assert.equal(fallback.alignItems, 'flex-start');
  assert.equal(fallback.alignSelf, 'flex-start');
  const again = withFallback(false, () => compactStyle(source, VIEWPORT, 16, 16));
  assert.equal(again.alignItems, 'baseline');
  assert.equal(again.alignSelf, 'baseline');
});

test('full/delta 与普通/批量探针 walk 都遵守 __typoraDisableFlexBaselineAlign', () => {
  for (const mode of ['full', 'delta', 'full-batched', 'delta-batched']) {
    const { body } = tree();
    const delta = mode.startsWith('delta') ? emptyDelta() : null;
    const options = { measure };
    if (mode.startsWith('delta')) options.delta = delta;
    if (mode.endsWith('batched')) options.prefetchMeasures = () => {};
    const fallbackEntries = withFallback(true, () => {
      const request = buildRequest(body, VIEWPORT, options);
      return delta ? delta.upserts : request.nodes;
    });
    const fallback = pickEntries(fallbackEntries);
    assert.ok(fallback.flex && fallback.child, mode + ': 两个节点都应产出');
    assert.equal(fallback.flex.style.alignItems, 'flex-start', mode + ': flex alignItems');
    assert.equal(fallback.child.style.alignSelf, 'flex-start', mode + ': child alignSelf');

    const baselineTree = tree();
    const baselineDelta = mode.startsWith('delta') ? emptyDelta() : null;
    const baselineOptions = { measure };
    if (mode.startsWith('delta')) baselineOptions.delta = baselineDelta;
    if (mode.endsWith('batched')) baselineOptions.prefetchMeasures = () => {};
    const baselineEntries = withFallback(undefined, () => {
      const request = buildRequest(baselineTree.body, VIEWPORT, baselineOptions);
      return baselineDelta ? baselineDelta.upserts : request.nodes;
    });
    const baseline = pickEntries(baselineEntries);
    assert.ok(baseline.flex && baseline.child, mode + ': 基线模式节点完整');
    assert.equal(baseline.flex.style.alignItems, 'baseline', mode + ': 默认保留 alignItems');
    assert.equal(baseline.child.style.alignSelf, 'baseline', mode + ': 默认保留 alignSelf');
  }
});
