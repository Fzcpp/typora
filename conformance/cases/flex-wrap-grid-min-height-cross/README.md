# #220 flex-wrap-grid-min-height-cross（pending · 预留号 #220 · 2026-12-24，基线 fff015e）

**级别**：P2 布局（巡检 R-P2-2）。**状态**：入 pending 不占 cases.json（206 例/`next=219` 不变，转正预留号 #220）。

## 机制

flex-wrap 容器第二折行内嵌 grid 按钮（display:grid; grid-template-rows:auto auto; min-height:44px）时，交叉轴固有外高被 min-height 截成 44，不按 grid 内容（28+21+padding12+border2=63）撑开；内部 grid 行偏移两臂一致（28/21 轨道已对），错在外层折行交叉尺寸测量（Taffy 对嵌套 flex 行内 flex:1 1 0 + min-height 子项的固有交叉尺寸取了 min-height）。

## Chrome 真值（官方实测）

- .power 外高 63（clientH 61）、.cost 底边在按钮内（余约 7px）；nowrap 对照行同样 63；固定高 63px 对照格 63。

## 夹具（两折行 + 对照，五格）

- 目标行 .powers（align-items:flex-start，两格 .power）；对照行 .powers2（nowrap，含一格 .powerFx 固定高 63）。断言：power-height-content（>=61）、cost-inside-button（cost 底<=power 底）、nowrap-control-height（>=61 对照）、fixed-height-control（|h-63|<=2 对照）、power-offset（宽探针）。

## 修前实测（fff015e）

- 原生 Chrome：五格全绿；.power 高 63、cost 在按钮内。
- Typora fff015e：conformance FAIL · paint 1.64% · blob 2880px · inkMass 152.19% · 盒 13/24 · maxDelta 19（reason=paint+blob+ink-mass+rects）；runtime FAIL body Δ18.99（want 800x221 got 800x202）。nowrap 对照均绿（63），证红来自 wrap 折行交叉尺寸而非 grid 本身。

## 转正判据

折行交叉固有尺寸按内容撑开后：五格全绿 + conformance PASS，再按预留号 #220 登记（next=max(当前next,221)）；不手改 golden 凑绿。转正步骤：复制到 cases/、cases.json 按 number 升序插入 220、官方 golden/reference 现采、runtime+conformance 含本例全 PASS。
