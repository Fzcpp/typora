# typora

`switch` 的下一代渲染与布局引擎：WebGL2 单一渲染后端 + Rust 布局内核。
与 `../switch` 同级，独立仓库；判定集、语料与兼容层仍由 `switch` 维护。

## 定位

重写的是**引擎实现**：

- 绘制：`switch/src/ui/painter.js`（canvas2d）→ `src/gl/`（WebGL2，批处理 + 图集 + SDF 圆角）
- 布局运行时：`switch/src/layout/js.js`（JS，2890 行）→ `src/layout/`（JS 参考）→ `crates/typora-layout/`（Rust）
- 入口：`src/boot.js`，`mode: gl2 / exact`；exact 用于归因

不重写兼容层：DOM shim、级联、选择器、事件、构建期编译、平台文字光栅化。

## 契约 v0

- [`contract/box.schema.json`](contract/box.schema.json)：黄金盒树（golden boxes）格式
- [`contract/README.md`](contract/README.md)：绘制 IR、度量接口、并行边界

黄金样本由**原版 Chrome**生成，存放在 `golden/`；任何实现都不能自己生成期望值。

## 快速开始

```powershell
# 自检基座：回显必须 PASS，故意偏移 5px 必须 FAIL
node tools/verify-boxes.mjs --canary

# 从 switch 的判定用例抽取黄金盒树（需要 switch/node_modules 里的 playwright）
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools/golden.mjs --case absolute-inset --case box-sizing --case inline-boxes

# 校验全部黄金样本
node tools/verify-boxes.mjs --all

# T0 空壳：组装页面并读回背景像素
node tools/build-page.mjs --case box-sizing
node tools/smoke.mjs --case box-sizing

# T1 gl2 矩形：吃黄金盒树出图，遮文字后与原版对拍
node tools/render-golden.mjs --case box-sizing
node tools/render-golden.mjs --case radius-shadow   # 圆角/阴影未实现，应 FAIL
```

## 状态

- S0 契约 v0：盒树 schema、IR 草稿、度量接口；60 个黄金样本（全量判定用例）
- T0 空壳：`src/boot.js` 读 compiled.json，用 WebGL2 铺文档背景；`build-page` + `smoke` 读回 Δ0
- T1 gl2 矩形：背景 + 四边实线/虚线边框；`box-sizing`、`absolute-inset` 0.00%（遮文字，最大连通块 0）
- T1b 圆角：圆形、椭圆、百分比半径；`css-vars` 0.00%
- T1c 阴影：外阴影 FBO 两趟高斯 + 无模糊 inset 环；`radius-shadow`、`box-shadow-inset` 0.00%
- T1d 核心渲染：六个用例全 PASS（box-sizing / absolute-inset / css-vars / radius-shadow / box-shadow-inset / border-sides）
- T1e 渐变：linear / repeating / radial / 多层叠加，`gradient-kinds`、`background-layers` 0.00%
- T1f 裁剪：stencil 圆角裁剪栈，`overflow-clip` 0.00%
- T1g 层序：普通流后画定位盒、按 z-index 排序，`paint-order`、`z-index` 0.00%
- T1h 图片与 canvas：纹理上传 + object-fit，`canvas-image`、`canvas-pixels`、`canvas2d-draw` 0.00%
- T1i 变换：未变换布局盒 + matrix + origin，`transform-bounds`、`transform-units` 0.00%
- T1j 背景尺寸：每层独立 size/position/repeat，`background-sizing` 0.06%
- T1k 伪元素：::before/::after 进黄金盒树，`pseudo-content` 0.00%
- T1l 变换继承与裁剪矩阵：`canvas-in-frame` 0.00%
- T1m 背景裁切与 `color(srgb)`：`background-clip`、`dom-runtime` 0.00%
- T2a 列表标记：CDP 取 `::marker` 盒，`list-markers` 0.00%
- T2b 透明度与动画帧：`ui-animation`、`canvas-in-frame` 0.00%
- 全量扫描：60 个样本 **59 PASS / 1 FAIL**，缺口见 [docs/RENDER-GAPS.md](docs/RENDER-GAPS.md)
- 已知缺口：变换、裁剪、图片；60 例全量尚未覆盖
- S2 布局 / S3 文字 / Rust：未开始

目标、达门与每轮循环见 `../switch/docs/GOAL-typora.md`，分层与并行边界见 `../switch/docs/ARCHITECTURE.md`。
