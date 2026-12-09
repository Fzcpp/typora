# typora

低多边形游戏厅的 v2 布局与渲染引擎：**Rust 布局内核（wasm） + WebGL2 单一渲染后端**。
独立仓库，判定语料、DOM 兼容层、构建期编译都在本仓库内（`conformance/` 与 `compat/`），不依赖 v1 仓库。

## 定位

重写的是**引擎实现**，不是兼容层：

| 层 | v1（历史） | typora（本仓库） |
| --- | --- | --- |
| 布局 | `src/layout/js.js`（JS） | `layout-kernel/`（Rust → `wasm32-unknown-unknown`） |
| 绘制 | `src/ui/painter.js`（canvas2d） | `src/gl/renderer.js`（WebGL2，批处理 + 图集 + SDF 圆角） |
| 文字 | canvas2d `fillText` | 字形图集（按文字自身颜色光栅化）+ 可选 `-webkit-text-stroke` |
| 入口 | `src/boot.js`（`mode: gl2 / exact`） | `src/page/boot.js`（整页可见面就是 GL 画布） |

**不重写**：DOM shim、级联与选择器、事件、构建期 HTML/CSS 编译、平台文字度量。这些收在本仓库 `compat/src`，随 typora 一起维护。

## 运行时数据流

```text
compiled.json ──┐
                ├─→ 兼容层（树 + 级联 + 事件）
game.iife.js ───┘            │
                             ▼
             buildRequest（样式 + 文本度量 + inline 序列）
                             │
                             ▼
              layout-kernel.wasm（盒模型 / 块流 / flex / grid / IFC）
                             │
                             ▼
                scene.paint → WebGL2（离屏 RGBA8 + DEPTH_STENCIL）
```

**视口**：取实时 `window.innerWidth / innerHeight`（`compiled.viewport` 只作无 window 的兜底），
窗口尺寸变化时更新视口 → 改画布尺寸 → 重建 renderer / scene → 强制重排重绘。
早期版本优先用构建时烘焙的 `compiled.viewport` 且没有 resize 处理，导致内嵌在总站里时
页面永远按 800×997 排（右侧整片黑、3D 画布错位），已修并有门守着（见下）。

## 判定与门

全部命令都在本目录执行；`$env:CHROME` 指向本机 Chrome。

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"

# 判定集：97 例机制用例，语料在本仓库 conformance/
npm ci                                                       # 自带依赖（esbuild/playwright/pngjs/pixelmatch）
node tools/reference.mjs --all                               # 原版 Chrome 生成参考图（verify-output/，本地产物）
node tools/runtime-layout.mjs --all --emit-dir out/runtime   # 运行时请求回路（真字体、真度量）
node tools/conformance-typora.mjs                            # 结论（paint + 盒 + 墨迹重量比）

# 页面级像素对比（必须至少跑两个尺寸）
node tools/page-diff.mjs --game sheep-sheep
node tools/page-diff.mjs --game sheep-sheep --width 1440 --height 900

# 帧预算：空闲不得重排，点击延迟要对得上原版
node tools/frame-budget.mjs

# 视口自适应：多尺寸 + 真实 resize，--break 可复现旧行为的失败
node tools/viewport-adapt.mjs

# 页面路径悬浮门：真实鼠标悬停，位移 / 背景 / 阴影都要和 Chrome 一致
# （判定集测不到：它没有鼠标，transform 矩阵还取自 Chrome 的计算样式）
node tools/hover-check.mjs

# 单测
npm test
```

`page-diff` 会等适配页真的出了第一帧（`__typora.lastFrame`）再截图——
适配页是几百字节的加载页，首帧是异步的，固定超时会截到未渲染画面并给出假读数。

## 当前成绩

三款游戏已接入（游戏仓库 `lowpoly.json` 里 `"typora": true`）：

| 游戏 | 1440×900 | 800×997 | 主要残差 |
| --- | --- | --- | --- |
| 羊了个羊 | **0.36%** | 0.50% | 亚像素：`br` 之后那行低 1px、`.dot` 偏 0.28px |
| 打砖块 | 1.51% | 1.65% | `.title-slash` 的 `skewX` 已随页面路径的 transform 一起画出来 |
| 水果忍者 | **11.86%** | 13.38% | `.eyebrow` 内容宽等；其动画画布自身噪声 1.94% |

门的状态：判定集 **97/97**、运行时表 **96/97**（差 `grid-row-span` 已知 2px）、
帧预算 PASS（空闲重排 0/s、空闲帧中位 ~7.9ms、点击中位 ~18.7ms，原版约 17ms）、
视口自适应 PASS（3 个尺寸 + resize）、
页面路径悬浮门 PASS（位移 + 背景 + 阴影，与 Chrome 逐像素对拍）。

## 目录

```text
layout-kernel/        Rust 布局内核（src/ + dist/layout_kernel.wasm）
compat/src/           DOM shim / 级联 / 事件 / 编译产物读取（构建期编译器在 compat/tools/）
conformance/          97 例判定语料（cases.json / cases/ / pending/）
src/page/boot.js      页面运行时：视口、GL 画布、帧循环、resize
src/gl/               WebGL2 渲染器（矩形/圆角/阴影/渐变/裁剪/变换/图集）
src/text/             文字度量与字形图集
src/layout/           buildRequest / applyBoxes（请求与结果的桥）
tools/                golden / reference / page-diff / frame-budget / viewport-adapt / conformance-typora / runtime-layout
golden/               由原版 Chrome 生成的黄金样本（任何实现都不能自己产出期望值）
verify-output/        本地对拍产物：reference.png / 判定集结论（gitignore）
test/                 单测（含 compat/test 的级联回归）
```

## 已知缺口

- 亚像素级行盒差异（见上表「主要残差」），以及 `.title-slash` 这类**变换 + 阴影**的绘制
- 网格跨行项的行高分配按 §8.5 做了均摊，但个别页面的行内盒上下沿拆分仍与 Chrome 差 0.3–1px
- `line-height: normal` 与字体的上下沿拆分在 12px 等小字号下仍有 1px 级差异
- 还有 6 款游戏未接入（3D 场景需要 WebGL 宿主之外的处理）

判定集与「哪些机制还没实现、因此暂不入册」的清单见 `conformance/pending/README.md`。
