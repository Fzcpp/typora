# hud-progress-overlap（待修/定性 · PAT-38 探针官 2026-12-17；编号待 Chief 确认）

**状态**：已实测双端对照——原版遮挡成立（原页 CSS 缺陷）、Typora 命中次序与原版相反。编号拟顺延（#169 后：#173 PAT-35、#174 PAT-36、#175 PAT-37 已申请，本例拟 #176，已向 Chief 申请确认；临时登记验证后已恢复未登记，主线 160 例 / `next=169`）。基线 `origin/main@b9ed6ad`，Chrome 159.0.8154.59，视口 390x844（本例单例视口，golden viewport=390x844）。失败入 pending，不留红门；修复须另走子仓 PR 并经 Chief 授权，本单不改 games 源码、不改产品代码。

## 机制（最小复现）

sheep-sheep 窄屏 HUD/进度条同层叠的 1:1 最小形态：`.hud{position:fixed;z-index:10}` 与 `.progress-wrap{position:fixed;z-index:10;top:58px;left:50%;transform:translateX(-50%);width:min(360px,70vw)}` 同为 z-index 10，progress 按文档序在后；窄屏 hud padding 8px 10px、icon-btn 34px。暂停钮中心 (321,58) 同时落在两盒内。

- 原版（宿主 elementFromPoint）：中心命中 `DIV#progress-wrap`（0/36），点击无效、仍 playing——原页 CSS 层叠缺陷（非 Typora 回归）。
- Typora（hitTest）：同路径命中 `BUTTON#pause-btn` 并成功暂停/恢复——命中结果与原版相反。

## 来源证据（B17 独立验收）

- 原版 390x844：`#pause-btn` rect {x:304,y:41,w:34,h:34}、中心 (321,58) hit=DIV#progress-wrap 0/36，点击后 pauseClickOpened=false（Escape 随后打开暂停，路径分账）；Typora 同路径 hit=BUTTON#pause-btn 且暂停/恢复成功（`.team/work/autoplay/validation/logs/sheep-sheep-390x844-{original,typora}.json`，截图 `evidence/sheep-sheep/390x844/original/before-pause.png`）。
- CSS：`games/sheep-sheep/styles.css` `.hud{z-index:10}`、`.progress-wrap{z-index:10;top:70px}` 窄屏 `top:58px`，与暂停钮重叠（原页）。

## 最小复现

`conformance/pending/hud-progress-overlap/index.html` + `style.css` + `case.js`。在分支上复制到 `conformance/cases/hud-progress-overlap` 并临时登记后（视口随 golden=390x844）：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case hud-progress-overlap --width 390 --height 844
node tools\reference.mjs --case hud-progress-overlap
node tools\runtime-layout.mjs --case hud-progress-overlap --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=hud-progress-overlap --out verify-output\conformance-explore
node tools\build-page.mjs --case hud-progress-overlap --viewport 390x844
```

## 原版 vs 适配（Chrome 159.0.8154.59，390x844；基线 b9ed6ad）

- golden（25→30 节点，viewport 390x844，由原版 Chrome 生成，未手改）：原版中心命中 progress-wrap、点击不暂停（断言格 1,2,3,4 按原版真值编码）。
- 静态门：runtime **FAIL**（盒 16/30）——进度条 adapt x=195 vs 原版 58.5（整体右偏 136.5px）、暂停钮 adapt x=313 vs 原版 304；conformance **FAIL** · paint 0.22% · 连通块 163px · 墨迹 0px · 墨重 720.8% · 盒 16/30 · 原因 `blob+ink-mass+rects+text`。左侧 level-chip 文本盒差（Δ12.58）为移植字体度量噪声，非本例机制。
- built 行为门：四格断言在构建页自洽全绿，但状态节点为 `paused`（适配侧中心命中暂停钮并触发暂停），与原版「遮挡不暂停」相反；逐节点最大差 136.5px（20 节点 >3px）。静态与 built 两路径一致显示适配命中次序与原版相反。
- 回归：`npm test` 301/301。

## 同源判断与定性

- 遮挡本身：**原页 CSS 缺陷**（同 z-index 10 靠文档序、窄屏 top:58px 与钮重叠），非 Typora 引入；Typora 390 PASS 不得反向豁免原版缺陷，B17 矩阵 sheep 390 原版仍记 FAIL。
- 引擎次序差：适配 hitTest 在同 z-index+文档序后置时返回下层按钮而非上层进度条，与宿主 elementFromPoint 相反——此为命中层级判定口径差，需布局/compat 分诊（疑与 PAT-37 窄视口定位链同族：均涉 fixed/transform 居中链在窄宽下的几何与命中，静态门与 built 门投影不同）。
- 与 PAT-34（#169 shrink-to-fit 内在宽）、PAT-09（#167 列交叉）、PAT-35/36（事件派发/适配映射）均不同源：本例为同层叠命中次序 + 居中变换几何。

## 转正条件

原页侧（子仓 PR，经 Chief 授权）：progress-wrap 避让（top 下移/z-index 低于 hud/pointer-events:none）后原版中心命中按钮；引擎侧：hitTest 同 z-index 文档序次序与宿主一致。双端一致后同例全门 PASS 再由 Chief 定转正时点登记；不放宽判据。

## 证据

`verify-output/conformance/hud-progress-overlap/reference.png`、`verify-output/conformance-explore/hud-progress-overlap/{adapted,diff}.png`；B17 证据 `.team/work/autoplay/validation/logs/sheep-sheep-390x844-{original,typora}.json` 与截图 `evidence/sheep-sheep/390x844/original/before-pause.png`。
