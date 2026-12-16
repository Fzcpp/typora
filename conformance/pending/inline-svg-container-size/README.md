# #162 inline-svg-container-size（待修 · 探针官 E8 2026-12-17；复测 2026-12-18）

**状态**：已实测 FAIL（有牙）。编号 **162** 由 Chief 预留（PAT-23，P2）。未登记 `cases.json` 转正，不留红门。根因已由渲染官 #162 分诊拆开：布局半边已修（`abe862d`），像素半边未修；本轮在最新主线复测证实仍 FAIL，故保持 pending、**不转正**。

## 机制（最小复现）

容器 `.crown{width:50px}` 内放无 `width/height` 属性、无 CSS 尺寸的 inline SVG（`viewBox="0 0 64 64"`），内有金色 `path`（crown 形）与 `rect`（底带）。

- 原版 Chrome：SVG 按容器宽排成 50x50（高按 viewBox 比例），path/rect 有盒且像素绘制出来。
- E8 初测（基线 `origin/main@4ac816d`）：适配版取默认 replaced 尺寸 300x150（或巡检构建走 viewBox 64x64），溢出容器并撑高父容器，path/rect 无盒——**布局缺陷**。
- 本轮复测（基线 `f9bdf79`，含 `abe862d` SVG 布局修复）：适配版 svg/path/rect 盒全对（7/7），但 SVG 图形本体未绘制出来——**渲染像素缺陷**（见下）。

## 最新复测（基线 `f9bdf79`，Chrome 159.0.8154.59，800x600）

- runtime：**PASS** · 节点 7 · 盒 7/7 delta 0（svg `[40,40,50,50]`、path `[46.25,46.25,37.5,29.6875]`、rect `[45.5,77.5,39.1,6.3]` 均与 golden 一致）——布局半边已修由此证实。
- conformance：**FAIL** · paint 0.13% · 连通块 530px · 墨迹 0px · 墨重 9.6% · 盒 0/7 · 原因 `blob`。未掩码像素差（>32/通道）总 1221px，全部在卡片区（x 32..118, y 32..114）；采样 crown 中心原版金色 `rgb(244,196,77)` vs 适配版深底 `rgb(26,36,48)`，band 原版 `rgb(168,114,35)` vs 适配版深底。
- 归因：盒已对齐、像素缺失 → **SVG path/rect 图形未绘制**（渲染层），非布局层。质检临时验证口径一致（runtime 7/7 盒 delta 0、整例仍 FAIL 属渲染像素残差）。

## 复现命令

`conformance/pending/inline-svg-container-size/index.html` + `style.css`。在分支上复制到 `conformance/cases/inline-svg-container-size` 并临时登记 #162（`cases.json` 160 之后、`added=2026-12-17`）后：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case inline-svg-container-size
node tools\reference.mjs --case inline-svg-container-size
node tools\runtime-layout.mjs --case inline-svg-container-size --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=inline-svg-container-size --out verify-output\conformance-explore
```

## 转正条件（不变）

- 渲染官修复 SVG path/rect 绘制（像素半边）后，同一命令复测全门 PASS（paint ≤0.5%、连通块 ≤16px、墨迹 ≤0.5px、墨重 ≤15%、盒容差 3px）再登记转正并删除本 pending；不放宽门限、不手改 golden。
- 优先级：P2（溢出撑高父容器已修，剩余为 crown 图形不绘制，视觉差已知、非阻断）。

## 证据

巡检证据：`.team/work/patrol/P1/`；E8 初测：`verify-output/conformance/inline-svg-container-size/reference.png`、`verify-output/conformance-explore/inline-svg-container-size/{adapted,diff}.png`。本轮复测输出在探针树 `verify-output/conformance-explore/inline-svg-container-size/`（临时件，未入册）。
