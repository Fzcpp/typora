import test from 'node:test';
import assert from 'node:assert/strict';
import { UINode, layoutPlan, takePaintSources } from '../src/ui/tree.js';

const viewport = { width: 800, height: 600 };

function clearTree(node) {
  const stack = [node];
  while (stack.length) {
    const current = stack.pop();
    if (!current) continue;
    if (current.dirty) { current.dirty.layout = false; current.dirty.paint = false; }
    current._paintSource = false; current._styleSource = false; current._paintTextSource = false;
    for (const child of current._children || []) stack.push(child);
  }
  takePaintSources();
}

function makeTree() {
  const root = new UINode('body', { id: 'root' });
  const fixed = new UINode('div', { id: 'fixedWrap' });
  fixed.style.position = 'fixed';
  const parent = new UINode('div', { id: 'parent' });
  const child = new UINode('span', { id: 'child' });
  const sibling = new UINode('div', { id: 'sibling' });
  root.appendChild(fixed); root.appendChild(sibling); fixed.appendChild(parent); parent.appendChild(child);
  clearTree(root);
  return { root, parent, child, sibling, fixed };
}

function withProbe(fn, extra = {}) {
  const previous = { ...globalThis.__typoraLayoutPlanProbe };
  const probe = {};
  globalThis.__typoraLayoutPlanProbe = probe;
  try { return fn(probe); }
  finally {
    if (previous && Object.keys(previous).length) globalThis.__typoraLayoutPlanProbe = previous;
    else delete globalThis.__typoraLayoutPlanProbe;
    for (const key of Object.keys(extra)) { if (extra[key] === undefined) delete globalThis[key]; }
  }
}

test('layoutPlan 只遍历本帧 PAINT_SOURCES，祖先源抑制后代源', () => {
  const { root, parent, child } = makeTree();
  parent.markDirty('layout');
  child.markDirty('layout');
  withProbe((probe) => {
    const plan = layoutPlan(root, viewport);
    assert.equal(probe.sourcePlans, 1);
    assert.equal(probe.scanPlans, undefined, '不应回退整树 DFS');
    assert.equal(probe.sourceChecks, 2, '两个布局源都应被检查');
    assert.equal(probe.planSources, 1, '祖先源命中后抑制后代源');
    assert.deepEqual(plan.sources, ['div#parent']);
  });
  clearTree(root);
});

test('未挂载到当前 root 的源不进入 layoutPlan', () => {
  const { root } = makeTree();
  const detached = new UINode('div', { id: 'detached' });
  clearTree(detached);
  detached.markDirty('layout');
  withProbe((probe) => {
    const plan = layoutPlan(root, viewport);
    assert.equal(probe.sourceChecks, 1);
    assert.equal(probe.planSources, undefined);
    assert.deepEqual(plan.sources, []);
  });
  clearTree(root);
  clearTree(detached);
});

test('__typoraDisableSourceLayoutPlan 回退旧 DFS，结果与源集合一致', () => {
  const { root, parent, child } = makeTree();
  parent.markDirty('layout');
  child.markDirty('layout');
  globalThis.__typoraDisableSourceLayoutPlan = true;
  try {
    withProbe((probe) => {
      const plan = layoutPlan(root, viewport);
      assert.equal(probe.scanPlans, 1);
      assert.equal(probe.sourcePlans, undefined);
      assert.deepEqual(plan.sources, ['div#parent']);
    }, { __typoraDisableSourceLayoutPlan: undefined });
  } finally {
    delete globalThis.__typoraDisableSourceLayoutPlan;
  }
  clearTree(root);
});

test('普通后代源 + 无祖先源时按源集合加入 plan', () => {
  const { root, child } = makeTree();
  child.markDirty('layout');
  withProbe((probe) => {
    const plan = layoutPlan(root, viewport);
    assert.equal(probe.sourceChecks, 1);
    assert.equal(probe.planSources, 1);
    assert.deepEqual(plan.sources, ['span#child']);
  });
  clearTree(root);
});
