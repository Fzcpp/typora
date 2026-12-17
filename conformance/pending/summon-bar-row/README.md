# #175 summon-bar-row（待判定 · PAT-37 探针官 2026-12-17；Chief 已确认编号）

**状态**：静态门 PASS 对照（390 视口单例），built 视觉盒一致；built 行为门因 strict shim 缺 `document.elementFromPoint` 映射中断。编号 **#175**（Chief 已确认预留）；临时登记验证后已恢复未登记（主线 160 例时为 `next=169`，#169 合入后以届时实测为准）。基线复跑 `origin/main@245b93e`（含 PAT-34 修复、ink-mass 口径与 #169 转正），Chrome 159.0.8154.59，视口 390x844（本例单例视口，golden viewport=390x844，工具链随 golden 视口）。失败入 pending，不留红门，不直接登记转正（待修复后由 Chief 定转正时点）。

## 几何口径订正（渲染官协查，基线 245b93e 复跑）

原 README 将 golden 视觉 `rect`（含 `translateX(-50%)`）与 runtime 未变换 `layout` 混比，得到「右偏 189px」的假偏差。实测双口径如下：

- `.bottombar`：golden `rect=[6,831.22,378,118.78]`、`layout=[195,831.22,378,118.78]`（变换 tx=-189）；runtime `layout=[195,831.219,378,118.781]`、`matrix=[1,0,0,1,-189,0]`。**layout 最大差 0.022px，视觉盒由同一 matrix 居中后一致**（built `getBoundingClientRect` 召唤钮 x=196）。
- 召唤 span：golden `rect x=256.86`、`layout x=445.86`；runtime `layout x=445.86`。此前 adapt x=385/445.86 vs 原版 196/256.86 的「右偏」表述作废。

## 机制（最小复现）

random-dice ≤520px 战斗底栏两行形态的 1:1 最小复刻：`.bottombar{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);flex-wrap:wrap}` 内 `.sp-box` 与 `.btn.summon` 各 `flex:1 1 0;min-width:0` 第一行，`.powers{flex:1 1 100%}` 五钮第二行。原版召唤钮在底栏第一行右侧、中心命中 BUTTON 并扣费（SP 100→90、费用 10→20）。

## 来源证据（B17 独立验收）

- 仅 390x844 Typora 失败：shim `.btn.summon` rect x=196,y=723.8,w=179,h=51.2，中心 (286,749) hitTest=null，点击后 SP/费用不变（100/10）、结算 0 召唤；原版 y=704.8125、点击 (286,730) 后 SP 100→90。
- 1000x900 Typora 同路径 hit=BUTTON 且召唤成功（rect y=821.8）——故不扩大为全模式失败（`.team/work/autoplay/validation/logs/random-dice-*-typora.json`、`random-dice-390x844-original.json`）。真实页 y 偏高约 19px 与本最小夹具的静态几何无关（夹具为定高舞台最小形态，真实页另含 sp-box 高度/第二行自然高等累积），见转正条件。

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

## 原版 vs 适配（Chrome 159.0.8154.59，390x844；基线 245b93e）

- golden（25 节点，viewport 390x844）：底栏视觉 rect `[6,831.22,378,118.78]`、layout `[195,831.22,378,118.78]`（tx=-189），召唤 span rect x=256.86/layout x=445.86。
- 静态门：runtime **PASS**（25 节点，layout 与 golden layout 最大差 0.022px）；conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 13.2% · 盒 0/25（五门全绿）。
- **built 行为门（订正记录）**：构建页（`--viewport 390x844`）视觉盒居中一致（`.bottombar matrix tx=-189`，召唤钮视觉 x=196，与原版同；layout 最大差 0.022px），非「整栏右偏」。页面脚本调用 `document.elementFromPoint` 时 strict shim 抛 `document.elementFromPoint is not mapped`（与 PAT-36 同类适配映射缺口）；订正后断言脚本对该格单独记失败且其余格继续生成（格 1/3/4 通过、格 2 红）。此前「断言格未生成/状态停留在初始值/四格全绿」表述均已作废。点击扣费格 3 在当前脚本下通过（SP 90、费用 20），但中心命中格 2 须待该映射补齐后在 built 路径复测。
- 回归：`npm test` 301/301。

## 与 PAT-34 / PAT-09 同源判断（订正）

- PAT-34（#169）：shrink-to-fit flex 项内在宽 min-width 钳制（已修复合入）；本例 layout/视觉盒均对齐，与其无关。
- PAT-09（#167）：flex 列交叉尺寸；本例静态门全绿，无关。
- 订正后分量：**built 路径 `document.elementFromPoint` 适配映射缺失**（strict shim 抛错中断断言），属命中探测 API 映射层，与 PAT-36（`document.contains` 未映射）同族；静态布局几何无缺陷。B17 真实页的 y+19px/hit=null 仍须以真实 `.bottombar`（含 sp-box 高度/第二行 powers 自然高）另行复核，不得由本最小夹具的视觉盒一致外推为真实页已修复。

## 转正条件

built 行为门全绿（`elementFromPoint` 映射补齐后，召唤钮视觉 rect 与原版逐盒差 ≤3px、中心命中 BUTTON、点击扣费）再由 Chief 定转正时点登记；静态 PASS 单独不转正。不放宽判据。

## 证据

`verify-output/conformance/summon-bar-row/reference.png`、`verify-output/conformance-explore/summon-bar-row/{adapted,diff}.png`；B17 证据 `.team/work/autoplay/validation/logs/random-dice-*-typora.json`。几何双口径以 golden/runtime 的 `rect` 与 `layout` 字段及 runtime `matrix` 为准。
