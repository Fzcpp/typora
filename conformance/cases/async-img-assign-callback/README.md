# #189 async-img-assign-callback（pending · 探针官续单 2026-12-22，基线 876c22a）

> **转正（2026-12-22，基线 d50c9ec/PR #198 修复后）**：#189 `async-img-assign-callback` 已登记入默认集（175 例/next=190）。回退开关（运行期）：`__typoraDisableLateDomContentLoaded === true` 不补发 DOMContentLoaded、恢复旧行为（`compat/src/dom/shim.js:1075`，`readyState` 仍恒 complete）。harness 绿仅子集记录，机制判据为浏览器构建页同口径 A/B/C 属性+截图（d50c9ec 复测三格属性均 370 且画出）；`complete`/`naturalWidth` 读回面为单列线索，不在本例判定内。
**状态**：FAIL（浏览器构建页同口径实测 C 格为空、A/B 绿，按补遗单判据准入），按纪律入 pending 不登记默认集、**不放宽阈值、不改 golden 期望凑绿**。编号 **189** 由总组长预留保留不顺延（`cases.json` 未登记此例，保持 172 例/`next=187`）；转正条件见文末。**harness 双门绿仅子集参考、不得冒称真实页通过**：`runtime/conformance` 管线在原生 DOM 上采样、从不经 shim 生命周期，`DOMContentLoaded` 在原生页必触发，本例 harness 恒绿无牙（对照 #188 同类教训）。

## 机制

三格同一 data URL（370 字符、40×40 四色+中心黑点，Chrome 现场 canvas 生成后写入三格同源）、盒固定 80×80：

- A 格：静态 HTML 直写 data URL 的 img（`index.html` 内，脚本不写）。
- B 格：运行时脚本直赋值同一 data URL 到新 `img.src`（脚本直赋值，同步定帧）。
- C 格：赋值登记在 `DOMContentLoaded` 处理器内（`games/boxhead/ui/menu.js:37` 同款模式：处理器内 `await __bh.thumb` 后赋值，静态夹具以同源直赋值代偿异步生成）。

真实面：`games/boxhead` 三处 await 后赋值（`ui/menu.js:47,65`、`ui/hud.js:68`）在 Typora 臂从未触发（876c22a 三时点实测 Lobby 终态全空，`probe-boxhead-cluesB-oneneedle.md`）；C 格考填充登记时机这一面。

## 最小复现

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case async-img-assign-callback
node tools\reference.mjs --case async-img-assign-callback
node tools\runtime-layout.mjs --case async-img-assign-callback --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=async-img-assign-callback --out verify-output\conformance-case189
```

## 复测读数（876c22a）

harness 子集（临时登记+隔离现采，验后已恢复登记，golden 移至证据区）：

- golden：13 节点，三格 img 盒 [16,16,80,80] / [106,16,80,80] / [196,16,80,80]，状态格三格 `cell ok`（原生 DOM 全解码）。
- `runtime-layout`：**PASS** · 1/1 · 节点 13。
- `conformance`：**PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 0.0% · 盒 0/13。

浏览器构建页同口径（`tools/build-page.mjs` 产出，经 `__typora.dom.document` 读数，`probe-split/case189b-results.json`，截图 `probe-split/case189b-{typora-built,original}.png`，脚本 `probe-split/probe-case189b-built.mjs`）：

| 格 | 构建页 getAttribute(src) | 构建页截图 | 原版 getAttribute(src) | 原版截图 |
|---|---|---|---|---|
| A 静态直写 | 370（前缀一致） | 已画出 | 370 | 已画出 |
| B 脚本直赋值 | 370（同） | 已画出 | 370 | 已画出 |
| C DOMContentLoaded 登记 | 0（空） | 空白灰格 | 370 | 已画出 |

- 判据（补遗单硬约束）：字段以赋值后属性长度 + 截图画出为准，原版同路径对照。**结论：A/B 绿、C 红**——C 格赋值处理器在构建页从未执行。
- 状态格（构建页）：三格均为 `cell bad`，系判定面读回分开标注（`complete`/`naturalWidth` 在 shim 节点为 null、定格判定不成立），不作准入判据；原版三格均为 `cell ok`。
- 证据：`probe-split/case189b-results.json`、双臂截图；黄金隔离件 `probe-split/golden-case189-threecell.json`（临时登记现采件，验后移出默认 `golden/`）。

## 机理（与读数互证，不断言到行）

- A/B 两路（静态解析写属性、脚本直写 `.src`）在构建页均落地并绘制，排除解析赋值与属性同步两段。
- C 路登记于 `DOMContentLoaded` 处理器：构建页 `readyState` 恒 `complete`（`compat/src/dom/shim.js:712`）且游戏脚本后注入，监听者错过事件即填充永不执行，与 `menu.js:37` 填充登记同形。修复面在 compat 文档生命周期（`boot.js`/`shim.js` 的 readyState 与 DOMContentLoaded 分发），不在渲染线、不在 painter、不在属性同步。

## 附带线索（单列，本例不判定）

- 构建页赋值后 `currentSrc`/`complete`/`naturalWidth` 持续缺失（T2/T3 泵 30+ 帧仍为 null/0）而截图已画出：属 UINode img 的 complete/naturalWidth 回填读回面，与绘制面分开。`compat/src/ui/tree.js` 与 `painter.js` 全无 `onload` 分发点，`scene.js:246-256` 按 `attrs.src` 经原生 Image 纹理缓存绘制，与 shim 节点读回面不一致。是否另立小例请总组长裁决，本例不立、不修。

## 转正条件

- compat 面修复文档生命周期后，以**浏览器构建页同口径实测**（A/B/C 三格属性长度与截图全出）为准入复测：转绿后再走登记流程登记 #189。harness 双门绿不作数（无牙面）。
- 不放宽任一阈值、不改 golden 期望凑绿。