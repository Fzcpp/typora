# #183 pseudo-incremental-sync（正式转正 · 2026-12-23）

- 夹具 `conformance/cases/pseudo-incremental-sync` 双门 PASS（墨重 4.3% / 盒 0/11）：元素增删 + 类切换 + attr() 伪盒增减。
- 规则热变更/容器保守全量/回退开关在代码面：`compat/src/ui/tree.js` `syncPseudoElements`（:2599）增量计划（unsafe 时全量、规则 rev 失效清脏集合）；热变更入口 `setActiveRules`（:2334）/`setActiveVariables`（:1954）/`setMediaEnvironment`（:1657）无法由静态夹具表达，保留代码面锁定。
- 单测锁：`compat/test/pseudo-first-line.test.js`（现存，P99 增量与逐帧补测）；2026-12-22 复跑口径沿用（8/8 历史记）。
