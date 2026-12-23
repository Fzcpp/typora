# #216 abs-left50-margin-auto-coord（正式转正 · 2026-12-24，基线 baae1cc→bf01239）

**状态**：修复 PR #256（070906f，compat hit-test 改视觉客户坐标）合入、补牙夹具（PR #262，d925941）入主线 pending 后正式转正登记（206 例/`next=219`，预留号 #216 正式入账；本批 215–218 一次转正）。

## 判定口径（关键纠正）

`node.layout` 是规范预变换布局坐标（与 Chrome 未变换 left 一致，**不要求等于视觉 x**）；错的是 compat 命中测试用未变换 layout 兜底产生幽灵命中盒（PR #256 前 events.js hitTest 按 layout 判定）。golden layout 剥 transform 比内部 layout、visualRectOf 后加矩阵得视觉盒——本夹具双抓：elementFromPoint(视觉中心) 命中按钮（用户可见面）+ 幽灵点反向拒绝。

## 首版为何在 baae1cc 假绿（QA #257 复核）与补牙几何

- 首版固定子宽（sp 96 / btn 179、底栏高 80、stage relative 无 hud pointer-events:none 相位）：旧布局盒与视觉盒无重叠抢占——roll 旧盒不在按钮视觉中心采样点上，hitTest(layout) 与 hitTest(visual) 在中心点恰同解（都落按钮或都落底栏），无牙。
- 本夹具（入仓版）1:1 复刻 #256 单测（compat/test/hit-test-visual.test.js makeCenteredBottomBarRoot 同几何）：hud(390×844, absolute, pointer-events:none) > bottombar(absolute left:50% bottom:10、宽 378 高 119.2、padding10/border1、transform translateX(-50%)、z3、PE auto) > sp-box(relative、宽 175) > b.roll(38.852×25.2) 与 button.summon(static、宽 179)。布局盒：bar x195（视觉 6）、sp 204、roll 272.074、btn 385（视觉 196）；视觉中心 (285.5,749.4) 落在 roll 旧布局盒 [272..311] 内——修前 layout 命中必抢为 roll（红），修后视觉命中 btn（绿）。`.cells` 已移至左上角（8,8）40×24，消除格挡假差。

## 夹具与断言（3 格）

- hit-center：elementFromPoint(btn 视觉中心) === btn 或其子元素。
- ghost-roll-reject：同点不命中 roll（幽灵拒绝反向格，与上格同点双向锁）。
- bar-width-fit：底栏视觉宽 ∈(300,380] 对照（两臂同）。

## 历史读数

- 修前 baae1cc 引擎构建页（仓外双基线双跑）：btn 视觉 [198.29,725.8,174.71,97.2]、layout.x=387.29（比视觉 +189）→ hit-center 红、ghost-roll-reject 红、bar-width-fit 绿；微调后命中落 **B.roll#roll**（幽灵命中）。原生 Chrome 同页：btn [198.16,725.81,174.84,97.19]、命中 BUTTON#summon 本身，三格全绿。

## 转正实测（bf01239，官方 Chrome golden 现采）

- runtime-layout 206/206 PASS；conformance PASS：paint 0.00% · blob 0px · inkMass 0.26% · 盒 0/10（rects 0，maxDelta 0.01，阈值 paint≤0.5%/blob≤16/inkMass≤0.15）。三格全绿，含命中面 elementFromPoint 视觉口径（不可由只比视觉 rect 的门替代）。
- 三件与 pending（补牙版）原件逐字节一致（R100）；不手改 golden 凑绿。
