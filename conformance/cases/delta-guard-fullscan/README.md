# #185 delta-guard-fullscan（正式转正 · 2026-12-23）

- 夹具 `conformance/cases/delta-guard-fullscan` 双门 PASS（墨重 6.8% / 盒 0/9）：display:none 行整行消失。
- 代码面增量守卫在 `src/page/scene.js` `recollectScopedIncremental` 的 deltaGuard 段（约 :2587-2615：来源 >64/root/无 markDirtySource 契约回全量，回退开关 `__typoraDisableDeltaGuardIncremental`）；由现存 `test/scoped-incremental-refresh.test.mjs` 锁（2026-12-22 复跑 35/35 历史记）。
