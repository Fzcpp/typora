# #208 grid-row-fr-minmax（pending · 巡检移交 N1 · 2026-12-23，基线 9b273aa）

**级别**：P1（Chief 裁定）。**状态**：RED 入 pending 不登记默认集（`cases.json` 保持 192 例/`next=208`，本例临时登记验后已恢复）。

## 机制

`minmax(10rem,1fr) auto` 行轨道：下限丢失 + 行方向缺 Fr 剩余分配（`layout-kernel/src/layout/grid.rs:337` 取上限、` :1045-1067` 内容量高、`:1108-1115` stretch 只喂 Auto 行）。
最小形态：定高 756px grid（padding 14、row-gap 18），Row1 隐藏子项量高 0，Row2 两列 flex 纵向居中各放 200+150 两块。

## 复现与读数（9b273aa 构建页，`__typora.dom.document`）

- Typora：row1 h=0、colA h=710、panelA y=222；原版：row1 h=348、colA h=362、panelA y=396。格子 Typora bad/bad/bad、原版 ok/ok/ok（第三格 panel-pos 已按巡检验收修正为 |pa.y-ca.y|<=2：原版差 0 绿、Typora 差 174 红）。
- harness 子集（临时登记）：runtime PASS（节点 14）、conformance PASS（paint 0.00%/墨重 6.7%/盒 0/14）——原生采样面与构建页轨向不同，绿仅子集记录，不得冒称机制通过。
- golden：原版 Chrome 159.0.8154.113 现采隔离件（14 节点，已移证据区 `golden-grid-row-fr-minmax.json`），未进默认 golden。

## 转正条件

布局线修复行方向 Fr 分配与 minmax 下限后，构建页三格主判据（row1≥144 且 Row2 首面板 y 与原版差<1px）转绿再登记 #208。不放宽阈值。
