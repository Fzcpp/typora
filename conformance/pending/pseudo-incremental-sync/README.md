#183 pseudo-incremental-sync（代码面 pending 说明）

- 夹具 `conformance/cases/pseudo-incremental-sync` 双门 PASS（墨重 4.3% / 盒 0/11）：元素增删 + 类切换 + attr() 伪盒增减。
- 规则热变更/容器保守全量/回退开关在代码面：`compat/src/ui/tree.js` syncPseudoElements 增量计划（unsafe 时全量、规则 rev 失效清脏集合）。由 `compat/test/pseudo-first-line.test.js` P99 增量五测锁（逐帧等价全量扫描），2026-12-22 复跑 8/8 PASS。
- 热变更入口（setActiveRules/setActiveVariables/setMediaEnvironment/视口失效）无法由静态夹具表达，保留代码面锁定。
