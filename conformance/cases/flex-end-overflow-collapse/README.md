# #187 flex-end-overflow-collapse（pending · 探针官续单 2026-12-22，基线 9912cda）

> **转正（2026-12-22，基线 d50c9ec/PR #198 修复后）**：#187 `flex-end-overflow-collapse` 已登记入默认集（175 例/next=190）。回退开关（编译期）：`layout-kernel/src/layout/mod.rs:64` 的 `FLEX_END_OVERFLOW_COLLAPSE_FIX`（默认 true），置 false 重建 wasm 恢复旧对齐语义。
**状态**：FAIL（双门均红，同一根因），按纪律入 pending 不登记红门、**不放宽阈值、不改 golden 期望凑绿**。编号 **187** 已由总组长预留（`next=187` 起点，`cases.json` 未登记此例）；转正条件见文末。

## 机制

flex 容器 `justify-content:flex-end` + `overflow:hidden` + 固定宽 248px，组内含定宽按钮与可收缩尾部文本盒。内容总宽溢出容器时，尾部文本（对手波次“第 1 波”）须被收成 0 宽，后续盒右锚对齐。
两条 bar：bar1 溢出态（波次盒在场，复刻真实面对账形态），bar2 不溢出对照（无波次盒）。
真实面：`games/random-dice` hud.ts:133-134 对手波次盒在 Typora 臂显形（w=48.19）、原版收起为无可见子盒；叠加 flex-end 溢出对齐差后暂停钮 cx 右移 57.39px、投降钮 cx=1016.39 溢出 1000px 视口（分流报告 `probe-round3-diversion.md` §3）。

## 最小复现

复制 `conformance/pending/flex-end-overflow-collapse/` 到 `conformance/cases/` 并临时登记 #187 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case flex-end-overflow-collapse
node tools\reference.mjs --case flex-end-overflow-collapse
node tools\runtime-layout.mjs --case flex-end-overflow-collapse --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=flex-end-overflow-collapse --out verify-output\conformance-case187
```

## 复测读数（9912cda，Chrome 159.0.8154.113 现采）

- `runtime-layout`：**FAIL** · 0/1 · 节点 28。首差：`body/div[1]/div[1]/span[1]`（波次盒）Δ87，want **-50,39,0,20** got **37,39,0,20**；波次文本 span[2] want **-30,39,0,20** got **57,39,44,20**。原版把波次盒与文本收成 0 宽并负坐标左溢出裁剪；适配侧波次盒宽 0 已对，但整组按左锚排布、文本仍 44 宽显形。
- `conformance`：**FAIL** · paint 0.38%（门内）· 连通块 550px（>16 超门）· 墨重 436.4%（>15% 超门）· 盒 19/28 · maxΔ 87 · 原因 `blob+ink-mass+rects`。
- 首版形态（波次盒 `flex:none`）同红：Δ150.58，want 波次盒 x=-114 got x=37——上一版文本盒整体未收起。现形态已贴真实 CSS（`min-width:0`，`games/random-dice/styles/game.css:549-567` 的 `.tb-wave/.tb-wave-text`），仍红，排除夹具形态误置为主因。
- 证据：`verify-output\conformance-case187\flex-end-overflow-collapse\{adapted,diff}.png`、黄金 `golden\flex-end-overflow-collapse.json`（已移至 pending 证据目录，见分流报告附带说明）。

## 怀疑层（待修复单拆解，本单不断言）

- 溢出态下 flex-end 容器的安全对齐/收起语义：原版把溢出内容向左推出容器（负坐标 + overflow:hidden 裁剪），适配侧按内容总宽左锚起排。
- 尾部文本盒收起：原版文本宽收为 0，适配侧仍按文本宽排布。
- 与 #165（flex-shrink 默认值面）不同面：本例考 justify-content:flex-end + overflow:hidden 下的溢出对齐与子盒收起，不涉及 shrink 计算本身。

## 转正条件

- 布局面修复后双门转绿（不放宽 paint/blob/ink-mass/rects 任一阈值），再走同一流程登记 #187。
