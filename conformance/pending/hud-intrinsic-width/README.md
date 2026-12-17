# #179 hud-intrinsic-width（探边负对照 · boxhead HUD 几何，2026-12-17）

**状态**：最小形态无牙（静态双视口通过）。编号 **#179** 为本轮分诊顺延号（临时登记验证后已恢复未登记）。基线 `origin/main@498d8f5`，Chrome 159.0.8154.59；本例以 1000x900 与 390x844 双视口分别生成 golden（工具链随 golden viewport）。失败不入红门；本例仅记录负对照，不单独登记转正。

## 机制（最小形态）

复刻真实页两个几何机制：HUD 左侧 `#h-p1` 为 shrink-to-fit flex 项（face+meta），`#h-wave` 须留在视口内；sheet 为 column flex，`.sheet-body{flex:1}` 容纳七个 grid 行且 sheet 受 `max-height:90vh` 约束。断言：p1/wave 不出界、七行不出 body、sheet 高不超 90vh。

## 读数（双视口，基线 498d8f5）

- 1000x900：runtime FAIL 仅右侧按钮 y 差 1.00px（期望 126 vs 适配 127），conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 13.2% · 盒 0/46；built 四格全绿。
- 390x844：同上（按钮 y 差 1.00px），conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 13.2% · 盒 0/46；built 四格全绿。
- 回归：`npm test` 314/314。

## 定性（与真实页大偏差分开）

本最小形态在双视口均无牙：p1 未被内在宽顶穿、wave 未出界、七行未超出 body、sheet 未超 max-height。真实页证据中的 #h-p1 宽差 +700.003125px（1000）/+107.4875px（390）、sheet-body 高差 +83.22711px 且第 7 行超出 body，未在本最小子集复现，属完整 HUD/设置页结构（真实字号、行内容量测、滚动区高度链）分量，不得外推为本夹具缺陷，也不得以本例全绿宣称真实页几何已修复。后续须以真实页选择器几何（#h-p1/#h-wave/.sheet-body/.set-row）逐项分诊量测与 flex 层。

## 复现

```powershell
node tools\golden.mjs --case hud-intrinsic-width --width 1000 --height 900
node tools\reference.mjs --case hud-intrinsic-width
node tools\runtime-layout.mjs --case hud-intrinsic-width --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=hud-intrinsic-width --out verify-output\conformance-explore
node tools\build-page.mjs --case hud-intrinsic-width --viewport 390x844
```
