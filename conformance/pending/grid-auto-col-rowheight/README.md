# #164 grid-auto-col-rowheight（已复测 PASS，待转正候选 · 探针官 E9 2026-12-17）

**状态**：在最新主线（基线 73e659b）单例复测 PASS。先落 pending，是否转正请 Chief 定。编号 **164** 由 Chief 预留（E9，PAT-23/24 合并）。

## 机制（两卡对照）
- 卡 A（menu-row 形态）：`.card{display:grid;width:510px}` 单一 auto 列，内 `.menu-row{display:flex;flex-wrap:wrap}`，按钮 `flex:1 1 130px`（继续游戏/返回大厅）。
- 卡 B（tutorial-step 形态）：单列 grid `.steps-card`，`.step{display:flex}`（序号圆 + 说明文字）。
考单一 auto 列先按 max-content 窄宽预量行高、子项最终单行/单排时的幻影行高（巡检原报 menu-row 112 vs 52、tutorial step 83.1 vs 66.05）。

## 最小复现
`conformance/pending/grid-auto-col-rowheight/index.html` + `style.css`。复制到 `conformance/cases/grid-auto-col-rowheight` 并临时登记 #164 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case grid-auto-col-rowheight
node tools\reference.mjs --case grid-auto-col-rowheight
node tools\runtime-layout.mjs --case grid-auto-col-rowheight --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=grid-auto-col-rowheight --out verify-output\conformance-explore
```

## 读数（Chrome 159.0.8154.59，基线 73e659b）
- 运行时：PASS（盒 0/13）。判定：**PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 9.7% · 盒 0/13。
- 两卡按钮分行与 step 高度均与原版一致，无幻影行高抬升。

## 证据
`verify-output/conformance/grid-auto-col-rowheight/reference.png`、`verify-output/conformance-explore/grid-auto-col-rowheight/{adapted,diff}.png`、`verify-output/conformance-explore/report-e9-164-grid-auto-col-rowheight.json`。

## 结论与订正
- PAT-23（menu 高 +60px）/PAT-24（tutorial 卡高 +34px）在本最小形态下未复现；原报几何差可能来自游戏页的 grid/flex 组合宽度（min(510px,92vw)、clamp padding 等）而非单一 auto 列预量本身。建议巡检以原页几何复巡（R2 已确认未变）与本夹具分开记；如需收窄，用原页 computedStyle 形态再切一夹具。
