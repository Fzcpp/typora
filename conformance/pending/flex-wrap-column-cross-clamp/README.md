# PM-HUD-1 flex-wrap-column-cross-clamp（pending · 预留 #211 · 2026-12-23，基线 eb90fb9）

**级别**：轻 P1（Chief 裁定）。**状态**：入 pending 不占 cases.json（cases 194 例/next=210 不变；#206/#210 不受影响）。

## 机制

`.hud`（横向 flex，`.hud-mid` flex:1）内 `.hud-left`（column flex、align-items:flex-start、min-width:0）之子 `.hud-sub`（flex-wrap:wrap、gap:6px）总 max-content 约 120px。原版 Chrome 按父可用宽夹取交叉收缩使末项折行（三行）；Typora eb90fb9 按 max-content 宽排（两行），后继兄弟右推约 7.4px。怀疑层：布局 Flex 交叉轴收缩/内在宽夹取。

## 形态（打砖块真实 HUD 最小化，390×844）

- .hud 宽 390、padding 12px 10px、justify space-between、gap 12px；.hud-left column/flex-start/gap 1；.hud-sub wrap/gap 6、10px 字；三项文案「最高 0 /」「无尽回廊 · 第 1 波」与得分 88、危险徽章（静态样式同真实值）。

## 断言（顶态只读，有牙）

- sub-width-clamp：`.hud-sub` 宽 ≤116（原版 112.98 绿，Typora 120.35 红，卡差 7.37）。
- level-row：`#hud-level.top - .hud-sub.top ≥15`（原版第三行 ~20.4 绿，Typora 第二行 ~10 红）。
- level-left：`#hud-level.left` 与 `.hud-left.left` 差 ≤2（原版同缘绿，Typora 右移 ~43.4 红）。
- 真实页读数（巡检 PM 轮，play/pause）：#hud-level Typora [53.4,33,76.95,14.4] vs 原版 [10,53.39,76.95,14.39]；.hud-sub 宽 120.35 vs 112.98。

## 转正条件

布局修复后构建页三格全绿且原生 Chrome 同断言全绿，再由 Chief 分配 #211 登记；不手改 golden 凑绿。
