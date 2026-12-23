# #216 abs-left50-margin-auto-coord（pending · 预留号 #216 · 补牙版 2026-12-24）

**级别**：P1（巡检 F2）。**状态**：入 pending 不占 cases.json（200 例/`next=215` 不变，转正预留号 #216）。

## 判定口径（关键纠正）

`node.layout` 是规范预变换布局坐标（与 Chrome 未变换 left 一致，**不要求等于视觉 x**）；错的是 compat 命中测试用未变换 layout 兜底产生幽灵命中盒（PR #256 前 events.js hitTest 按 layout 判定）。golden layout 剥 transform 比内部 layout、visualRectOf 后加矩阵得视觉盒——本夹具双抓：elementFromPoint(视觉中心) 命中按钮（用户可见面）+ 幽灵点反向拒绝。

## 首版为何在 baae1cc 假绿（QA #257 复核）

- 首版固定子宽（sp 96 / btn 179、底栏高 80、stage relative 无 hud pointer-events:none 相位）：旧布局盒与视觉盒无重叠抢占——roll 旧盒不在按钮视觉中心采样点上，hitTest(layout) 与 hitTest(visual) 在中心点恰同解（都落按钮或都落底栏），无牙。
- 本版 1:1 复刻 #256 单测（compat/test/hit-test-visual.test.js makeCenteredBottomBarRoot + document-delegation/pointer-event-identity 同几何）：hud(390×844, absolute, pointer-events:none) > bottombar(absolute left:50% bottom:10、宽 378 高 119.2、padding10/border1、transform translateX(-50%)、z3、PE auto) > sp-box(relative、宽 175) > b.roll(38.852×25.2) 与 button.summon(static、宽 179)。布局盒：bar x195（视觉 6）、sp 204、roll 272.074、btn 385（视觉 196）；视觉中心 (285.5,749.4) 落在 roll 旧布局盒 [272..311] 内——修前 layout 命中必抢为 roll（红），修后视觉命中 btn（绿）。

## 夹具与断言（3 格）

- hit-center：elementFromPoint(btn 视觉中心) === btn 或其子元素。
- ghost-roll-reject：同点不命中 roll（幽灵拒绝反向格，与上格同点双向锁）。
- bar-width-fit：底栏视觉宽 ∈(300,380] 对照（两臂同）。

## 实测对照（本夹具，仓外双基线双跑）

- 修前 baae1cc 引擎构建页（仓外 git archive 导出，双跑一致）：btn 视觉 [198.29,725.8,174.71,97.2]、layout.x=387.29（比视觉 +189）→ hit-center **红**、ghost-roll-reject 红、bar-width-fit 绿；二次复跑逐值一致。原生 Chrome 同页：btn [198.16,725.81,174.84,97.19]、命中 BUTTON#summon 本身，三格全绿（双跑一致）。
- 含 #256 最新主线（双跑一致）：visual 盒与 layout.x=387.29 同修前（layout 本就是规范预变换坐标），但 elementFromPoint 按视觉命中按钮 → 三格全绿。
- 真实页（巡检）：原版视觉 [196,704.81] 中心命中按钮；Typora layout.x +189、中心点击 0 次（Space 正常）。

## 转正条件

修复后构建页三格全绿 + conformance 盒比 PASS（剥 transform layout 本就与 Chrome 未变换一致，不红于盒比；牙在命中面由 case 格 + 子盒像素共同守），再按预留号 #216 登记（number 升序插入 214 之后末尾，next=max(当前next,217) 单调计算）；不手改 golden 凑绿。转正步骤：复制到 cases/、cases.json 升序插入 216、官方 golden/reference 现采、runtime+conformance 含本例全 PASS。


## conformance 级复测注记（微调后，2026-12-24）

- .cells 已移至左上角（left:8px;top:8px）并缩小至 40×24：修复前右下角三格 100×120（ok 绿 #2fbf71）正压底栏按钮区、红绿随状态翻转刷出 paint/blob 假差（adapted 绿 47,191,113 即格底色），与命中机制无关，已消除。
- 修前 baae1cc 引擎双跑：hit 落 **B.roll#roll**（幽灵命中），hit-center/ghost-roll-reject 红、bar-width-fit 绿（逐值一致）。
- 修后最新主线临时登记单例（官方 golden 现采 + runtime + conformance）：runtime PASS（盒 0/10）；conformance **PASS paint 0.00% · blob 0px · inkMass 0.3% · 盒 0/10**（阈值 paint≤0.5%/blob≤16/inkMass≤0.15），三格全绿。转正时以此口径登记，不再有格挡假差。
