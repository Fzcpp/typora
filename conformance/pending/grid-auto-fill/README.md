# 待办：`repeat(auto-fill, minmax())` 的网格列数

2026-12-11 新增判定用例时发现。

**症状**：`conformance/pending/grid-auto-fill`（用例 121）在 typora 下运行时表 6/10 节点盒差异：

- `grid-column: span 2` 的项宽 **101px**，Chrome 是 **209px**；
- 后续项 x=350，Chrome 是 458；
- paint 1.33%，连通块 10632px。

**归因**：布局内核的 grid 轨道分配覆盖 `auto` / `minmax(0,1fr)`（判定 4 `grid-tracks` 已通过），但没有实现 `auto-fill` 的可变列数与 `minmax()` 下限驱动的轨道尺寸。

**状态**：未实现；登记会让判定集变红，故留在 `pending/`。修好后移进 `cases/` 并按 `next` 取号。
