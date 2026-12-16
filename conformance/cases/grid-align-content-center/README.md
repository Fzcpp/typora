# #161 grid-align-content-center（已转正 · 探针官 E8/E9 2026-12-17；巡检 PAT-22）

**状态**：已转正。编号 **161** 由 Chief 预留（PAT-22，P1），已登记 `cases.json`（`next=166` 不变）。布局修复 `17a847c`（`styleFor` 透传 `alignContent`）合入后复测定夺：runtime-layout PASS（5 节点）· conformance PASS（paint 0.00%、连通块 0px、墨重 4.7%、盒 0/5）。期望值仅由原版 Chrome 159.0.8154.59 生成（800x600），未手改。

## 机制（最小复现）

定高 grid 容器（`position:fixed; inset:0`）+ 单列 + 三行 `auto`（60/150/220px）+ `align-content:center; row-gap:8px; padding:18px`。原版 Chrome 把三条 auto 轨道按内容高打包并整组居中；修复前适配版整组贴顶（各行高正确、纵向偏移 -59px）。

与既有 `grid-center-stretch` 的区别：那例是单条 auto 轨道在 `align-content:normal`（≈stretch）下吃满 + `place-items:center` 居中子元素；本例是多条 auto 轨道在显式 `align-content:center` 下的整组对齐，机制不同、不重复。

## 来源证据（巡检 P1，本地构建层 @390x844）

- clash `.title-shell`：computed `gridTemplateRows="auto auto auto"` + `alignContent="center"` 一致；原版整组 y175..629 居中（lobby-badge y=175），适配版 lobby-badge y=18、main-menu y=566 vs 原版 409（`.team/work/patrol/P1/logs/probe-390-layout.json`、`probe-gridrows.json`）。@1000x900 该页为 `1fr auto` 形态、不触发本机制。

## 最小复现

`conformance/cases/grid-align-content-center/index.html` + `style.css`（已登记 #161）：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\\golden.mjs --case grid-align-content-center
node tools\\reference.mjs --case grid-align-content-center
node tools\\runtime-layout.mjs --case grid-align-content-center --emit-dir out\\runtime --verbose
node tools\\conformance-typora.mjs --only=grid-align-content-center --out verify-output\\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59，800x600）

- 原版 golden：`.shell alignContent=center, gridTemplateRows=60px 150px 220px`；三行盒 `[18,77,764,60]`、`[18,145,764,150]`、`[18,303,764,220]`（整组高 446，上下余白对称）。
- 修复前适配版（E8 @4ac816d）：FAIL（盒 3/5）——三行整组上移 Δ59px：`[18,18,764,60]`、`[18,86,764,150]`、`[18,244,764,220]`；判定 paint 28.59% / 连通块 44282px。
- 修复后适配版（E9 @17a847c）：runtime-layout **PASS**（5 节点）；conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 4.7% · 盒 0/5。

## 怀疑层与转正条件

- 根因（已修）：rust-backend 的 `styleFor` 白名单漏透传 `alignContent`，内核恒读默认 normal（≈stretch），未按内容高打包后居中；布局官 `fix/grid-align-content` 补透传已合入主线 `17a847c`，本例复测全门 PASS 后登记转正（不放宽门限）。
- 优先级：P1（390x844 移动视口整屏竖向错位，clash title 页实证）。

## 证据

巡检证据：`.team/work/patrol/P1/`；本例：`verify-output/conformance/grid-align-content-center/reference.png`、`verify-output/conformance-explore/grid-align-content-center/{adapted,diff}.png`、`verify-output/conformance-explore/report.json`。
