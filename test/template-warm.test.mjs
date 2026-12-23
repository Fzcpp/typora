import test from 'node:test';
import assert from 'node:assert/strict';
import { createV2MetricsRevisionController } from '../src/page/boot.js';

function makeFakeMeasure() {
  let rev = 0;
  const listeners = new Set();
  return {
    getMetricsRev: () => rev,
    onMetricsRevChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    emit(nextRev, meta = { reason: 'test' }) { rev = nextRev; for (const cb of [...listeners]) cb(rev, meta); },
    setRev(v) { rev = v; },
    listeners,
  };
}

test('createV2MetricsRevisionController：handle/rev 变化同步 textRegistry、observer、清 measureCache 与 fullRemeasure 单次消费', () => {
  const measure = makeFakeMeasure();
  const regCalls = [], obsCalls = [], replays = [];
  let cleared = 0;
  const ctrl = createV2MetricsRevisionController({
    measure,
    textRegistry: { setMetricsRev: (rev, reason) => regCalls.push([rev, reason]) },
    treeObserver: { bumpMetricsRev: (rev) => obsCalls.push(rev) },
    clearMeasureCache: () => { cleared += 1; },
    replayPendingTemplateWarm: (rev, meta, reason) => replays.push([rev, reason]),
  });
  assert.equal(ctrl.metricsRev, 0);
  assert.equal(ctrl.pendingFullRemeasure, false);
  measure.emit(1, { reason: 'fonts-loadingdone' });
  assert.equal(ctrl.metricsRev, 1);
  assert.equal(ctrl.lastReason, 'fonts-loadingdone');
  assert.deepEqual(regCalls, [[1, 'fonts-loadingdone']]);
  assert.deepEqual(obsCalls, [1]);
  assert.equal(cleared, 1);
  assert.deepEqual(replays, [[1, 'fonts-loadingdone']]);
  assert.equal(ctrl.pendingFullRemeasure, true);
  assert.equal(ctrl.consumeFullRemeasure(), true, 'fullRemeasure 首次消费返回 true');
  assert.equal(ctrl.consumeFullRemeasure(), false, '第二次消费返回 false 不重复发 Full');
  assert.equal(ctrl.changes, 1);
  ctrl.dispose();
});

test('createV2MetricsRevisionController：dispose 取消 pending 钩子、退订监听并清 fullRemeasure 标记', () => {
  const measure = makeFakeMeasure();
  const cancels = [];
  let emittedAfterDispose = 0;
  const ctrl = createV2MetricsRevisionController({
    measure,
    cancelPendingTemplateWarm: (reason) => cancels.push(reason),
    replayPendingTemplateWarm: () => { emittedAfterDispose += 1; },
  });
  ctrl.handle(4, { reason: 'manual' });
  assert.equal(ctrl.metricsRev, 4);
  assert.equal(ctrl.pendingFullRemeasure, true);
  ctrl.dispose();
  assert.equal(ctrl.pendingFullRemeasure, false);
  assert.deepEqual(cancels, ['metrics-dispose']);
  assert.equal(measure.listeners.size, 0, 'dispose 后无残留订阅');
  const before = ctrl.metricsRev;
  measure.emit(9, { reason: 'after-dispose' });
  assert.equal(ctrl.metricsRev, before, 'dispose 后不再响应 metricsRev 变化');
  assert.equal(emittedAfterDispose, 1, 'dispose 前只触发过一次 replay');
});

test('createV2MetricsRevisionController：初始 metricsRev 读取与小数/负值规范化', () => {
  const measure = makeFakeMeasure();
  measure.setRev(2.7);
  const ctrl = createV2MetricsRevisionController({ measure });
  assert.equal(ctrl.metricsRev, 2);
  ctrl.handle(-5, {});
  assert.equal(ctrl.metricsRev, 0, '负值 rev 规范化为 0');
  ctrl.handle(7.9, {});
  assert.equal(ctrl.metricsRev, 7);
  ctrl.dispose();
});
