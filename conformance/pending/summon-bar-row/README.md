# summon-bar-row（待修 · PAT-37 探针官 2026-12-17；编号待 Chief 确认）

**状态**：静态门 PASS 对照（390 视口单例），built 行为门 FAIL（真实居中定位链）。编号拟顺延 #175，已向 Chief 申请确认（临时登记验证后已恢复未登记，主线 160 例 / `next=169`，#169 待新口径转正）。基线 `origin/main@b9ed6ad`（含 PAT-34 修复 `73d11c1` 与 ink-mass 口径 `b9ed6ad`），Chrome 159.0.8154.59，视口 390x844（本例单例视口，golden viewport=390x844，工具链随 golden 视口）。失败入 pending，不留红门，不直接登记转正（待修复后由 Chief 定转正时点）。

## 机制（最小复现）

random-dice ≤520px 战斗底栏两行形态的 1:1 最小复刻：`.bottombar{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);flex-wrap:wrap}` 内 `.sp-box` 与 `.btn.summon` 各 `flex:1 1 0;min-width:0` 第一行，`.powers{flex:1 1 100%}` 五钮第二行。原版召唤钮在底栏第一行右侧、中心命中 BUTTON 并扣费（SP 100→90、费用 10→20）。

## 来源证据（B17 独立验收）

- 仅 390x844 Typora 失败：shim `.btn.summon` rect x=196,y=723.8,w=179,h=51.2，中心 (286,749) hitTest=null，点击后 SP/费用不变（100/10）、结算 0 召唤；原版 y=704.8125、点击 (286,730) 后 SP 100→90。
- 1000x900 Typora 同路径 hit=BUTTON 且召唤成功（rect y=821.8）——故不扩大为全模式失败（`.team/work/autoplay/validation/logs/random-dice-*-typora.json`、`random-dice-390x844-original.json`）。

## 最小复现

`conformance/pending/summon-bar-row/index.html` + `style.css` + `case.js`。在分支上复制到 `conformance/cases/summon-bar-row` 并临时登记后（视口随 golden=390x844）：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case summon-bar-row --width 390 --height 844
node tools\reference.mjs --case summon-bar-row
node tools\runtime-layout.mjs --case summon-bar-row --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=summon-bar-row --out verify-output\conformance-explore
node tools\build-page.mjs --case summon-bar-row --viewport 390x844
```

## 原版 vs 适配（Chrome 159.0.8154.59，390x844；基线 b9ed6ad）

- golden（25 节点，viewport 390x844）：底栏 `[6,831.22,378,118.78]`、召唤 span `[256.86,858.02,32,19.19]`（钮盒 x=196）。
- 静态门：runtime **PASS**（25 节点）；conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 13.2% · 盒 0/25（五门全绿）。静态内核路径几何与命中语义正确。
- **built 行为门：FAIL（真实缺口）**——构建页（`--viewport 390x844`）底栏整体右移 189px：召唤钮 adapt x=385 vs 原版 196（span [445.86,858.02] vs [256.86,858.02]），连带 SP/powers 全行右移、四格断言 1,2,3,4 在构建页执行后全绿（页面脚本自洽）但几何与原版不一致。与 B17 实测「y 偏高 19px 且中心 hitTest=null」同指窄视口定位/命中链失效（本例定位为 `left:50%+translateX(-50%)` 居中链在 built 路径未生效致整体偏右，命中中心随之落空）。
- 回归：`npm test` 301/301。

## 与 PAT-34 / PAT-09 同源判断

- PAT-34（#169）：shrink-to-fit flex 项内在宽 min-width 钳制（已修复合入 `73d11c1`）；本例静态门已全绿，与其无关。
- PAT-09（#167）：flex 列交叉尺寸；本例静态门全绿，无关。
- 本例新分量：**built 构建路径的绝对定位居中（left:50% + translateX(-50%)）在窄视口下整体右偏 189px**，与 B17 的 y+19/hit=null 为同一窄视口定位链现象的两种投影（构建页整栏偏右 vs 真实页按钮下偏+命中落空），需布局/compat 以真实页 `.bottombar`（含 sp-box 高度/第二行 powers 自然高）复核精确投影，本例为最小复现基线。

## 转正条件

built 行为门全绿（召唤钮 rect 与原版逐盒差 ≤3px 且中心 hitTest 命中 BUTTON、点击扣费）后，静态门 + 行为门双绿再由 Chief 定转正时点登记；静态 PASS 单独不转正。不放宽判据。

## 证据

`verify-output/conformance/summon-bar-row/reference.png`、`verify-output/conformance-explore/summon-bar-row/{adapted,diff}.png`；B17 证据 `.team/work/autoplay/validation/logs/random-dice-*-typora.json`。
