# #194 v2-template-constraint-boundary（转正 · 探针官续单 2026-12-22，基线 dbfbe0b）

> **转正（2026-12-22，基线 dbfbe0b）**：#194 `v2-template-constraint-boundary` 已登记入默认集（183 例/next=198；本批预留 #190-#205，实占 #190-#197，余 #198-#205 未用）。机制归属：C 模板缓存边界。

## 机制

同构子树异约束（250/100px）不得误命中彼此恢复结果，同约束须一致。夹具注记：flex 行内须 flex:none 固定约束（首版未禁收缩致误置，已修正重采）。
核心断言：变异帧后回退帧逐盒与 Full oracle/原版同路径现采一致（harness runtime/conformance 双门读数）；格子只承载绿/红结论。

## 分层证据

- harness 子集：`runtime-layout` PASS + `conformance` PASS（paint 0.00%/连通块 0px/盒 0/N，墨重见双门读数表）。harness 管线在原生 DOM 上 `build(document.body)` 采样走 Full（`runtime:full`），不经 v2 增量路径，绿仅记子集（对照 #188 空转教训）。
- 浏览器构建页同口径：经 `build-page.mjs` 产出（`out/v2-template-constraint-boundary/`），冻结泵帧后 `__typora.dom.document` 三格均 `cell ok`（证据 `.team/work/patrol/v2pressure-built/built-results.json` 与 `built-v2-template-constraint-boundary.png`）。v2 增量在构建页运行时默认启用（`kernelV2Available` + TreeMutationObserver），回退帧格子绿为机制面通过证据。
- golden：原版 Chrome 159.0.8154.113 现采（隔离登记路径，`golden/v2-template-constraint-boundary.json`），未手改期望、未放宽阈值（inkMassMax=0.15）。

## 未覆盖面

Viewport resize/DPR 连发、deltaGuard 干净帧计数、模板同约束 hit 计数、浅层兄弟子树盒不变的跨帧对照未在本例覆盖（见批次回报未覆盖面清单）。
