import test, { after } from "node:test";
import assert from "node:assert/strict";
import {
  SWITCHES,
  restoreFakeDocument,
  runFullSwitchMatrix,
  probeR2RadiusMutation
} from "./helpers/v3b-switch-matrix.mjs";

after(restoreFakeDocument);

const matrix = runFullSwitchMatrix();
const radiusMutation = probeR2RadiusMutation();

const R2_HIT_MISS_KEYS = [
  "styleHits", "styleMisses", "radiiHits", "radiiMisses", "shadowsHits", "shadowsMisses",
  "tintHits", "tintMisses", "effectHits", "effectMisses", "backgroundHits", "backgroundMisses",
  "borderHits", "borderMisses", "clipHits", "clipMisses"
];
const R3_CACHE_KEYS = [
  "planCacheHits", "planCacheMisses", "textKeyStyleHits", "textKeyStyleMisses",
  "textKeyLinesHits", "textKeyLinesMisses", "glyphsForPlanHits", "glyphsForMisses"
];

test("Stage V V3b 渲染开关矩阵：7 开关 128 组全组合输出逐字节一致", () => {
  assert.equal(SWITCHES.length, 7, "矩阵必须覆盖 7 个渲染/生命周期开关");
  assert.equal(matrix.totalGroups, 128, "7 开关全组合共 128 组");
  assert.equal(new Set(matrix.groups.map((group) => group.mask)).size, 128, "mask 0..127 无重复");
  assert.ok(matrix.baselineBytes > 0, "基准规范化输出非空");
  assert.equal(matrix.bytesEqualGroups, 128, "128 组规范化视觉输出必须与 all-on 基准逐字节一致");
  assert.equal(matrix.uniqueOutputHashes, 1, "128 组 SHA-256 必须唯一");
  assert.match(matrix.baselineSha256, /^[0-9a-f]{64}$/);
  for (const group of matrix.groups) {
    assert.equal(group.bytesEqual, true, "mask " + group.mask + " 输出未逐字节对齐");
    assert.equal(group.matchesBaselineSha, true, "mask " + group.mask + " 输出哈希不一致");
    assert.equal(group.outputBytes, matrix.baselineBytes, "mask " + group.mask + " 输出长度不一致");
  }
});

test("Stage V V3b R1 双开关：__typoraDisableV2DeltaScopedRefresh 与 scoped incremental 回退计数回基线", () => {
  for (const group of matrix.groups) {
    const f = group.flags;
    const r1 = group.counters.r1;
    if (f.v2DeltaScoped) {
      assert.equal(r1.planCalls, 0, "mask " + group.mask + " R1 boot 开关必须跳过 layoutPlan");
      assert.equal(r1.planReturned, false);
      assert.equal(r1.planScopeCount, 0);
      assert.equal(r1.deriveCount, 0, "derive scopes 同样受回退开关门控");
      assert.equal(r1.scopedCalls, 0);
      assert.equal(r1.live, 0, "R1 boot 关态必须 fullCollect");
      assert.equal(r1.runBuilds, 1);
      assert.equal(r1.runHits, 0);
      assert.equal(r1.segCount, 5);
    } else if (f.scopedIncremental) {
      assert.equal(r1.planCalls, 1, "R1 boot 开启时调用 layoutPlan 一次");
      assert.equal(r1.planReturned, true);
      assert.equal(r1.planScopeCount, 1);
      assert.equal(r1.planScopeIsHarnessScope, true);
      assert.equal(r1.deriveCount, 1);
      assert.equal(r1.scopedCalls, 0, "scoped incremental 开关关态不得进入新增量路径");
      assert.equal(r1.live, 0, "scope 外 paint 源 + 关增量路径回 fullCollect");
      assert.equal(r1.runBuilds, 1);
      assert.equal(r1.runHits, 0);
      assert.equal(r1.segCount, 5);
    } else {
      assert.equal(r1.planCalls, 1);
      assert.equal(r1.planReturned, true);
      assert.equal(r1.planScopeCount, 1);
      assert.equal(r1.planScopeIsHarnessScope, true);
      assert.equal(r1.deriveCount, 1);
      assert.ok(r1.scopedCalls >= 1, "R1 双开关开启必须走 scoped incremental");
      assert.equal(r1.live, 1, "局部增量保留 scope 外 live");
      assert.equal(r1.runBuilds, 0);
      assert.equal(r1.runHits, 1);
      assert.equal(r1.segCount, 7);
    }
    assert.equal(r1.items, 13);
    assert.equal(r1.texts, 2);
  }
  const distinct = new Set(matrix.groups.map((group) => JSON.stringify(group.counters.r1)));
  assert.equal(distinct.size, 3, "R1 计数口径仅三态：新增量 / legacy scoped 回退 / R1 boot full");
});

test("Stage V V3b R2：draw style 缓存开关开/关计数回基线且有牙", () => {
  for (const group of matrix.groups) {
    const f = group.flags;
    const scene = group.counters.r2Scene;
    const renderer = group.counters.r2Renderer.renderer;
    assert.equal(scene.drawCount1, 13);
    assert.equal(scene.drawCount2, 13);
    assert.equal(scene.items, 13);
    assert.equal(scene.texts, 2);
    if (f.drawStyleCache) {
      assert.equal(scene.extraReuse, 0, "mask " + group.mask + " 关态不得复用 item._drawExtra");
      assert.ok((renderer.bypass || 0) > 0, "mask " + group.mask + " 关态必须逐次走原始解析");
      for (const key of R2_HIT_MISS_KEYS) {
        assert.equal(renderer[key] || 0, 0, "mask " + group.mask + " 关态不得累加 " + key);
      }
    } else {
      assert.equal(scene.extraReuse, scene.drawCount1, "mask " + group.mask + " 开态必须复用 draw extra");
      assert.equal(renderer.bypass || 0, 0, "mask " + group.mask + " 开态不得走 bypass");
      for (const key of R2_HIT_MISS_KEYS) {
        assert.ok((renderer[key] || 0) > 0, "mask " + group.mask + " 开态 " + key + " 应有命中/未命中计数");
      }
    }
  }
  const sceneDistinct = new Set(matrix.groups.map((group) => JSON.stringify(group.counters.r2Scene)));
  const rendererDistinct = new Set(matrix.groups.map((group) => JSON.stringify(group.counters.r2Renderer)));
  assert.equal(sceneDistinct.size, 2);
  assert.equal(rendererDistinct.size, 2);
});

// R2 关态同对象圆角原地变异（原 R2-OFF-RADIUS-STALE）：PR #158 已修复，关态逐次解析；
// 开/关 afterRadii 均为 16，保留完整 off/on deepEqual。
test("Stage V V3b R2 关态同对象圆角原地变异与开态一致（已修复）", () => {
  assert.deepEqual(radiusMutation.off, radiusMutation.on, "R2 关态与开态在同对象圆角变异后必须一致");
});

test("Stage V V3b R3：glyph plan 缓存开关开/关计数回基线且有牙", () => {
  for (const group of matrix.groups) {
    const f = group.flags;
    const r3 = group.counters.r3;
    assert.equal(r3.fullItems, 13);
    assert.equal(r3.fullTexts, 2);
    assert.equal(r3.refreshItems, 13);
    assert.equal(r3.refreshTexts, 2);
    if (f.glyphPlanCache) {
      for (const key of R3_CACHE_KEYS) {
        assert.equal(r3.full[key] || 0, 0, "mask " + group.mask + " full 关态 " + key + " 必须归零");
        assert.equal(r3.refresh[key] || 0, 0, "mask " + group.mask + " refresh 关态 " + key + " 必须归零");
      }
      assert.equal(r3.full.collectPlanCalls, 2);
      assert.equal(r3.full.collectPlanHits || 0, 0);
      assert.equal(r3.full.collectPlanMisses || 0, 0);
      assert.equal(r3.full.collectPlanBypass, 2);
      assert.equal(r3.full.textKeyCalls, 2);
      assert.equal(r3.full.textKeyBypass, 2);
      assert.equal(r3.full.glyphsForBypass, 2);
      assert.equal(r3.full.prepareCalls, 3);
      assert.equal(r3.refresh.textKeyBypass, 1);
      assert.equal(r3.refresh.glyphsForBypass, 1);
      assert.equal(r3.refresh.refreshTextPlanCalls, 1);
      assert.equal(r3.refresh.refreshTextPlanHits || 0, 0);
      assert.equal(r3.refresh.refreshTextPlanMisses, 1);
      assert.equal(r3.refresh.refreshTextPlanBypass, 1);
      assert.equal(r3.full.lineQuadsBypass, 3);
      assert.equal(r3.refresh.lineQuadsBypass, 2);
      assert.equal(r3.atlas.lineQuadsCalls, 2);
      assert.equal(r3.atlas.lineQuadsHits || 0, 0);
      assert.equal(r3.atlas.lineQuadsMisses || 0, 0);
      assert.equal(r3.atlas.lineQuadsBypass, 2);
    } else {
      assert.ok(r3.full.planCacheHits >= 1, "mask " + group.mask + " full 必须命中计划缓存");
      assert.ok(r3.full.collectPlanHits >= 1);
      assert.ok(r3.full.textKeyStyleHits >= 1);
      assert.ok(r3.full.textKeyLinesHits >= 1);
      assert.ok(r3.full.glyphsForPlanHits >= 1);
      assert.equal(r3.full.collectPlanBypass || 0, 0);
      assert.equal(r3.full.textKeyBypass || 0, 0);
      assert.equal(r3.full.glyphsForBypass || 0, 0);
      assert.equal(r3.full.prepareCalls || 0, 0, "计划命中不得重跑 atlas.prepare");
      assert.equal(r3.refresh.refreshTextPlanCalls, 1);
      assert.equal(r3.refresh.refreshTextPlanHits || 0, 0);
      assert.equal(r3.refresh.refreshTextPlanMisses, 1);
      assert.equal(r3.refresh.refreshTextPlanBypass || 0, 0);
      assert.equal(r3.refresh.textKeyBypass || 0, 0);
      assert.equal(r3.refresh.glyphsForBypass || 0, 0);
      assert.ok(r3.refresh.planCacheMisses >= 1);
      assert.ok(r3.refresh.textKeyStyleMisses >= 1);
      assert.ok(r3.refresh.textKeyLinesMisses >= 1);
      assert.ok(r3.refresh.prepareCalls >= 1);
      assert.ok(r3.refresh.lineQuadsMisses >= 1);
      assert.equal(r3.refresh.lineQuadsBypass || 0, 0);
      assert.equal(r3.atlas.lineQuadsCalls, 2);
      assert.equal(r3.atlas.lineQuadsHits, 1);
      assert.equal(r3.atlas.lineQuadsMisses, 1);
      assert.equal(r3.atlas.lineQuadsBypass || 0, 0);
    }
  }
  const distinct = new Set(matrix.groups.map((group) => JSON.stringify(group.counters.r3)));
  assert.equal(distinct.size, 2, "R3 计数口径仅开/关两态");
});

test("Stage V V3b Active-A/B/C 纳入矩阵抽验：开关有牙且计数回各自基线", () => {
  for (const group of matrix.groups) {
    const f = group.flags;
    const a = group.counters.activeA;
    const b = group.counters.activeB;
    const c = group.counters.activeC;
    const basePathOn = !f.v2DeltaScoped && !f.scopedIncremental;
    assert.equal(a.appearItems, 14);
    assert.equal(a.appearTexts, 3);
    assert.equal(a.hideItems, 13);
    assert.equal(a.hideTexts, 2);
    if (basePathOn && !f.overlayLocal) {
      assert.equal(a.appearLive, 1, "mask " + group.mask + " Active-A 出现应局部化");
      assert.equal(a.appearRunBuilds, 0);
      assert.equal(a.appearRunHits, 1);
      assert.equal(a.hideLive, 1, "mask " + group.mask + " Active-A 隐藏应局部化");
      assert.equal(a.hideRunBuilds, 0);
      assert.equal(a.hideRunHits, 1);
    } else {
      assert.equal(a.appearLive, 0, "mask " + group.mask + " Active-A 关态或无基础路径应回 fullCollect");
      assert.equal(a.appearRunBuilds, 1);
      assert.equal(a.appearRunHits, 0);
      assert.equal(a.hideLive, 0);
      assert.equal(a.hideRunBuilds, 1);
      assert.equal(a.hideRunHits, 0);
    }
    assert.equal(b.items, 20);
    assert.equal(b.texts, 4);
    if (basePathOn && !f.scopedMissingBatch) {
      assert.equal(b.live, 2, "mask " + group.mask + " Active-B 批量应局部化");
      assert.equal(b.runBuilds, 0);
      assert.equal(b.runHits, 1);
      assert.equal(b.segCount, 9);
    } else if (basePathOn) {
      assert.equal(b.live, 0, "mask " + group.mask + " Active-B 关态回整 scope recollectScopes");
      assert.equal(b.runBuilds, 0);
      assert.equal(b.runHits, 1);
      assert.equal(b.segCount, 8);
    } else {
      assert.equal(b.live, 0);
      assert.equal(b.runBuilds, 1);
      assert.equal(b.runHits, 0);
      assert.equal(b.segCount, 8);
    }
    assert.equal(c.items, 37);
    assert.equal(c.texts, 9);
    if (basePathOn && !f.handComposite) {
      assert.equal(c.live, 1, "mask " + group.mask + " Active-C 手牌事务应局部化");
      assert.equal(c.runBuilds, 1);
      assert.equal(c.runHits, 1);
      assert.equal(c.segCount, 8);
    } else {
      assert.equal(c.live, 0, "mask " + group.mask + " Active-C 关态或无基础路径应回 fullCollect");
      assert.equal(c.runBuilds, 2);
      assert.equal(c.runHits, 0);
      assert.equal(c.segCount, 6);
    }
  }
  const aDistinct = new Set(matrix.groups.map((group) => JSON.stringify(group.counters.activeA)));
  const bDistinct = new Set(matrix.groups.map((group) => JSON.stringify(group.counters.activeB)));
  const cDistinct = new Set(matrix.groups.map((group) => JSON.stringify(group.counters.activeC)));
  assert.equal(aDistinct.size, 2);
  assert.equal(bDistinct.size, 3);
  assert.equal(cDistinct.size, 2);
});
