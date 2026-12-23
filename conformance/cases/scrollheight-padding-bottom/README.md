# #210 scrollheight-padding-bottom（正式转正 · 2026-12-23，基线 eb90fb9）

**级别**：P2（Chief 裁定）。**状态**：已登记默认集（195 例/`next=211`，#206 悬空不登记）。引擎修复 PR #225（417f46c）：可滚动容器 scrollHeight 计入 padding-bottom。

## 机制

`get scrollHeight`（`compat/src/ui/tree.js`）对可滚动容器（overflow auto/scroll/overlay/hidden）在内容底之上加自身底 padding；visible/clip 不计。横向 `scrollWidth` 保持旧逻辑（不在本例范围）。最小形态：358×300 scroller（padding 18/16、overflow-y:auto、border-box）> 500px 内块 + 44px CTA。

## 判据

- harness（本例落点）：顶态只读断言 `scrollHeight>=570`、`scrollHeight-clientHeight>=275`、`clientHeight===300`。真值 580/300；旧公式 562/300 必 FAIL。**严禁在 case.js 写 scrollTop**——置底使采样态与 golden 顶态差 280px（N3 转正时实测 inkMass 0.9947）。
- 构建页三项（`__typora.dom.document`，与原版 Chrome 对照）：scrollHeight=580、置 scrollTop=99999 后钳位 280、滚到底 CTA y=254；差<1px 为准入。
- golden/reference：原版 Chrome 官方 tools 现采，不手改。

## 历史

- 9b273aa pending 时构建页 Typora 562/262/272 vs 原版 580/280/254（差恰底 padding 18）。
- 2026-12-23 转正：删置底段改顶态只读断言，迁入 cases/，登记 #210。
