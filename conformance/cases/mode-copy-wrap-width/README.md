# #213 mode-copy-wrap-width（正式转正 · 2026-12-23，基线 768c892）

**级别**：P2（正式折行/内宽 bug）。**状态**：修复 PR #243（768c892，block-in-inline 包含宽与 clientWidth border 回退）合入后正式转正登记（199 例/`next=214`）。

## 机制与 2px 结论（仓外变体隔离）

- 原版真实页：.mode-copy 内容宽 152（card 178 − padding 24 − border 2），<small>「原地翻刀，攒满连击条得分翻倍」14 字折 2 行（高 33，line-height 16.5）；卡宽 +2px（copy 154）即折 1 行（16.5）——临界点恰在 154。
- Typora 修复前：card clientWidth 报 178（未扣 padding/border），copy 154，small 1 行，grid 273 vs 306。letter-spacing 变体证伪：原生设 0px 与 normal 均 2 行（0.04em 才变宽）；根因落在盒尺寸计算（grid 内容宽扣除，border 2px）。修复后 clientWidth 176、copy 152（见转正报告双门）。

## 夹具（Flippy #mode-grid 最小化，390×844）

- 366px 两列 grid（gap 10、卡 padding 12、border 1、min-width:0、min-height:104）×4 卡，文案与真实页一致（「标准」+「原地翻刀，攒满连击条得分翻倍」，11px/1.5）；附 150/152/154/156 四档定宽梯度（块级堆叠）钉临界点。
- 断言（顶态只读）：card-two-lines（卡内 small 高 ≥30，两行）；grid-height-fit（grid 高 ≥240）；tier-152-two（152 档 2 行）；tier-154-one（154 档恰 1 行 16.5）。

## 实测对照（本夹具）

- 原版 Chrome（同静态页）：copy 152px、small 2 行 33px、grid 256px，四格全绿。
- Typora 修复前（5c14480 构建页）：copy 154px、small 1 行 16.5px、card 105.5 vs 123、grid 221 vs 256 → 卡内两格红，梯度两格绿。
- 修复后（768c892）：双门 199/199，本例四格绿（见转正报告）。
- 真实页（巡检）：grid 306 vs 273（修复前）、卡 148 vs 131.5、copy 152 vs 154；修复后金标核对 card clientWidth 176、copy 152 与原版一致。

## 转正说明

不手改 golden 凑绿；golden/reference 由原版 Chrome 官方 tools 现采。#mode-bar 宽差（巡检 195 vs 203）为附带 Minor P2，未纳入本例断言。
