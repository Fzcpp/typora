#185 delta-guard-fullscan（代码面 pending 说明）

- 夹具 `conformance/cases/delta-guard-fullscan` 双门 PASS（墨重 6.8% / 盒 0/9）：display:none 行整行消失。
- 代码面增量守卫在 `src/page/scene.js:2620-2652`：来源 >64/root/无 markDirtySource 契约回全量。由 `test/scoped-incremental-refresh.test.mjs` P99-Render B 锁（样式源/溢出回退），2026-12-22 复跑 35/35 PASS。
