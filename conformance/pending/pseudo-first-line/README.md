# #151 pseudo-first-line（待修 · 探针官 E2 2026-12-16 发现）

**状态**：真实适配层缺口（`::first-line`），未登记进 `conformance/cases.json`；编号 **151** 已由 Chief 分配并预留给本例。按 Chief E2 范围决定收窄为只做 `::first-line` 面板（`::marker` decimal/custom 拆到后续候选，不混在本 fixture）。

## 机制
单一面板：段落 `.lead` 宽 640、`22px/32px` 灰色 `#8fa3b8`，59 字中文；
`::first-line { color:#ff9f43; font-size:36px; line-height:46px; font-weight:700 }`——首行字号/行高/字重/颜色都变，既改断行点也改行盒高度，后续行位置随之变化。

## 最小复现
`conformance/pending/pseudo-first-line/index.html` + `style.css`（case.js 仅占位）。复制到 `conformance/cases/pseudo-first-line` 并在 `conformance/cases.json` 临时登记 #151 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case pseudo-first-line
node tools\reference.mjs --case pseudo-first-line
node tools\runtime-layout.mjs --case pseudo-first-line --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=pseudo-first-line --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
- **原版**：`.lead` 首行 36px/46px 粗橙 `#ff9f43`（首行文本「低多边形游戏厅的每一款小游戏都值得」x=24 w=612 baseline=46），后两行 22px 灰（baseline 94/126）；段落盒 `[24,24,640,110]`，body `[0,24,800,110]`。
- **适配**：`::first-line` 完全未生效——段落按统一 22px/32px 灰排 3 行（首行 30 字），行文本与 Chrome 不符；段落盒 `[24,24,640,96]`（Δ14），body `[0,24,800,96]`。
- **判定**：**FAIL** · `paint 1.03%` · `连通块 257px` · `墨迹 0px` · `墨重 44.8%` · `盒 2/2（maxΔ 14）` · `text 1` · 原因 `paint+blob+ink-mass+rects+text`。
- 运行时表：`FAIL`（p[1] want `[24,24,640,110]` got `[24,24,640,96]`）。
- 证据：`verify-output\conformance\pseudo-first-line\reference.png`、`verify-output\conformance-explore\pseudo-first-line\{adapted,diff}.png`、`verify-output\conformance-explore\report-e2-151-pseudo-first-line.json`。

## 怀疑层与所需支持
- **compat CSS 编译**：`compat/src/css/compile.js` 对 `::first-line`/`::marker` 无编译处理（`selector.js` 正则只用于失效判断）；需把 `::first-line` 规则展开/保留。
- **布局**：内核/JS 行盒按元素自身样式断行，未把 `::first-line` 的字号/行高/字重作用到首行（含断行与行高）。
- **golden 采集**：`tools/golden.mjs` 只物化 `::before`/`::after`（+`::marker` CDP 盒），未采集 `::first-line` 计算样式（`getComputedStyle(el, "::first-line")`）；修判定路径需同步加采集键，golden 只能由原版 Chrome 重新生成。
- **渲染**：`src/render-golden.js` 按节点单一字体/颜色画所有行，无按行样式覆盖；需按行应用首行样式。
- **优先级**：建议 P2（首行样式常见于导语/摘要；判定集此前 0 覆盖；修复面跨四层，可拆「首行度量」与「首行样式渲染」两步）。

## 后续候选线索（未纳入本 fixture）
`::marker` 非 disc（decimal 等）golden/runtime 记 `painted:false`、`text:""`、`textRects:[rect]`，paint 掩码与盒比对跳过 `::` 路径 → 当前量具对 decimal 数字标记缺失会假通过；以后做 marker 用例需先补 golden/runtime-layout 的 marker 文本/样式采集。
