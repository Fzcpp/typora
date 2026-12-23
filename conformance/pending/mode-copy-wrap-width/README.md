# #213 mode-copy-wrap-width（pending · Chief 预留专号 · 2026-12-23，基线 5c14480）

**级别**：P2（正式折行/内宽 bug 立例）。**状态**：入 pending 不占 cases.json（198 例/`next=213` 不变）。

## 机制与 2px 定点结论（仓外变体隔离）

- 原版真实页：.mode-copy 内容宽 152（card 178 − padding 24 − border 2），<small>「原地翻刀，攒满连击条得分翻倍」14 字折 2 行（高 33，line-height 16.5）；卡宽微调探针：+2px（copy 154）即折 1 行（16.5）——临界点恰在 154。
- Typora 构建页同卡：copy 宽 154（card clientW 报 178，减 padding/border 后应 152，实得 154），<small> 1 行、卡矮 16.5、grid 273 vs 306。letter-spacing 读回 Typora 0 vs 原版 normal，但原生变体证伪其参与排版（设 0px 与 normal 均 2 行 33px；0.04em 才变宽）。a) 文本多算 2px 与 c) normal 规范化参与排版排除；根因落在 b) 盒尺寸计算（grid 轨道/内宽多 2px）。
- 可疑落点：compat/src/ui/tree.js:696 INITIAL letterSpacing:0 与 INITIAL_STYLE 继承链；src/text/measure.js:110 normal→0px 规范化（读回面）；grid 内宽需查 layout-kernel grid 轨道宽与 padding/border 扣除（rust-backend buildRequest 尺寸口径）。letterSpacing 0 vs normal 仅读回差，非折行主因。

## 夹具（Flippy #mode-grid 最小化）

- 366px 两列 grid（gap 10、卡 padding 12、border 1、min-width:0、min-height:104）×4 卡，文案与真实页一致（「标准」+「原地翻刀，攒满连击条得分翻倍」，11px/1.5）；附 150/152/154/156 四档定宽梯度钉临界点。
- 断言：card-two-lines（卡内 small 高 ≥30，两行）；grid-height-fit（grid 高 ≥240）；tier-152-two（152 档 2 行）；tier-154-one（154 档恰 1 行 16.5）。梯度为块级定宽堆叠（flex 行会收缩定宽项，不可用）。

## 实测对照

- 原版 Chrome（同静态页）：copy 152px、small 2 行 33px、grid 256px，四格全绿 ok/ok/ok/ok（tier-154-one 为断言 154px 档 1 行，梯度 150/152 两行、154/156 一行）。
- Typora 5c14480 构建页：copy 154px（多 2px）、small 1 行 16.5px、card 105.5 vs 原版 123、grid 221 vs 256 → card-two-lines/grid-height-fit 红，tier-152-two/tier-154-one 绿（梯度证明字体/临界无漂移，断裂在轨道内宽）。
- 真实页（巡检）：grid 306 vs 273、卡 148 vs 131.5、copy 152 vs 154、letterSpacing normal vs 0px。

## 转正条件

修复后构建页四格全绿且原生同断言全绿，再转移达 #213 登记（next=max(213,214)=214）；不手改 golden 凑绿。
