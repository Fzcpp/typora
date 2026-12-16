# #151 pseudo-first-line-marker（待修 · 探针官 E2 2026-12-16 发现）

**状态**：真实适配层缺口（`::first-line`），未登记进 `conformance/cases.json`；编号 **151** 已由 Chief 分配并预留给本例。fixture 同时含 `::marker` 圆点自定义颜色面板，该面板当前已正确渲染（golden 的 `markerColor` 路径生效），失败集中在 `::first-line`。

## 机制
- 段落 `.lead`：宽 640、`22px/32px` 灰色 `#8fa3b8`，59 字中文；`::first-line { color:#ff9f43; font-size:36px; line-height:46px; font-weight:700 }`（首行字号/行高/字重/颜色都变，既改断行点也改行盒高度）。
- 列表 `.tags`：`ul` 56px 圆点列表，`li::marker { color:#2fbf71 }`（验证 marker 颜色）。

## 最小复现
`conformance/pending/pseudo-first-line-marker/index.html` + `style.css`（case.js 仅占位）。复制到 `conformance/cases/pseudo-first-line-marker` 并临时登记 #151 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case pseudo-first-line-marker
node tools\reference.mjs --case pseudo-first-line-marker
node tools\runtime-layout.mjs --case pseudo-first-line-marker --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=pseudo-first-line-marker --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
- **原版**：`.lead` 首行 36px/46px 粗橙 `#ff9f43`（首行文本「低多边形游戏厅的每一款小游戏都值得」x=24 w=612 baseline=46），后两行 22px 灰（baseline 94/126）；段落盒 `[24,24,640,110]`；`.tags` y=150；3 个 `::marker` 圆点绿色 rgb(47,191,113)、rect x≈74.1 y≈163.1/238.1/313.1。
- **适配**：`::first-line` 完全未生效——段落按统一 22px/32px 灰排 3 行（首行 30 字），盒 `[24,24,640,96]`（Δ14）；`.tags` y=136（整体上移 14）；body 高 351.56→337.61；`.lead` 行文本与 Chrome 不符；marker 圆点相对列表位置/颜色正确（`markerColor` 生效）。
- **判定**：**FAIL** · `paint 2.34%` · `连通块 466px` · `墨迹 0px` · `墨重 44.8%` · `盒 6/6（maxΔ 14）` · `text 1` · 原因 `paint+blob+ink-mass+rects+text`。
- 运行时表：`FAIL`（p[1] want `[24,24,640,110]` got `[24,24,640,96]`，ul/li 全部上移 14）。
- 证据：`verify-output\conformance\pseudo-first-line-marker\reference.png`、`verify-output\conformance-explore\pseudo-first-line-marker\{adapted,diff}.png`、`verify-output\conformance-explore\report-e2-150-151.json`。

## 怀疑层与优先级
- **怀疑层**：跨 compat CSS 编译 / 布局 / golden 采集 / 渲染：
  - `compat/src/css/compile.js` 对 `::first-line`/`::marker` 无编译处理（`selector.js` 的正则只用于失效判断）；
  - 布局内核/JS 行盒按元素自身样式断行，未把 `::first-line` 的字号/行高作用到首行；
  - `tools/golden.mjs` 只物化 `::before`/`::after`（+`::marker` CDP 盒），未采集 `::first-line` 计算样式；
  - `src/render-golden.js` 按节点单一字体/颜色画所有行，无按行样式覆盖。
- **优先级**：建议 P2（首行样式常见于导语/摘要；判定集此前 0 覆盖；修复面跨四层，可拆「布局首行度量」与「首行颜色/字重渲染」两步）。

## 附：::marker 判定盲区观察（未纳入本 fixture）
`tools/golden.mjs` / `tools/runtime-layout.mjs` 对非 disc marker（`list-style-type: decimal` 等）只记 `painted:false` 且 `text:""`、`textRects:[rect]`——而 `render-golden` 的 paint 掩码会盖掉 `textRects`、盒比对又跳过带 `::` 的路径，因此「decimal 数字标记缺失」在当前量具下会被假通过（参考图有数字、适配版不画也测不出）。若后续要做 decimal/custom `::marker` 用例，需先补 golden/runtime-layout 的 marker 文本与样式采集（工具层改动，非探针夹具能单独解决）。
