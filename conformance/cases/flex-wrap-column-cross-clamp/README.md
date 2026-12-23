# #211 flex-wrap-column-cross-clamp（正式转正 · 2026-12-23，基线 15bdd94）

**级别**：轻 P1（Chief 裁定，PM-HUD-1）。**状态**：修复 PR #240（15bdd94，column flex 非 stretch auto 项 fit-content 交叉宽）合入后正式转正登记（198 例/`next=213`，按升序补登于 210 与 212 之间）。

## 机制

`.hud`（横向 flex，`.hud-mid` flex:1）内 `.hud-left`（column flex、align-items:flex-start、min-width:0）之子 `.hud-sub`（flex-wrap:wrap、gap:6px）总 max-content 约 120px。原版 Chrome 按父可用宽夹取交叉收缩使末项折行（三行）；修复前 Typora 按 max-content 宽排（两行），后继兄弟右推约 7.4px。修复后 fit-content 交叉宽与原版一致。

## 形态（打砖块真实 HUD 最小化，390×844）

- .hud 宽 390、padding 8px 10px、justify space-between、gap 12px；.hud-left column/flex-start/gap 1；.hud-sub wrap/gap 6、10px 字（480 以下 9px）；三项文案「最高 0 /」「无尽回廊 · 第 1 波」与得分 88、危险徽章（静态样式同真实值，含右侧挤压控件）。

## 断言（顶态只读，R100 原样保留）

- sub-width-clamp：`.hud-sub` 宽 ≤116（原版 ≤116 绿，错版 120.35 红，卡差 7.37）。
- level-row：`#hud-level.top - .hud-sub.top ≥15`（原版第三行 ~20.4 绿，错版第二行 ~0 红）。
- level-left：`#hud-level.left` 与 `.hud-left.left` 差 ≤2（原版同缘绿，错版右移 ~43.4 红）。
- 三件 index/style/case.js 与 pending 原件逐字节一致（转正仅迁位 + 本 README 更新）。

## 历史读数

- 原生 Chrome（pending 双臂）：sub 109.25、level [10,53.39,76.95]、dy 20.39、dx 0 → 三格全绿。
- Typora 修复前（eb90fb9 构建页）：sub 120.35、level [53.4,33,76.95]、dy 0、dx 43.4 → 三格全红（与巡检真实页错版逐字一致）。
- 修复后（15bdd94）：双门 198/198，本例三格绿（见转正报告）。

## 转正说明

不手改 golden 凑绿；golden/reference 由原版 Chrome 官方 tools 现采。
