# typora

低多边形游戏厅的 v2 布局与渲染引擎：**Rust 布局内核（wasm） + WebGL2 单一渲染后端**。
独立仓库，判定语料、DOM 兼容层、构建期编译、微信小游戏适配都在本仓库内（`conformance/`、`compat/`、`src/page/`），不依赖旧仓库。

## 定位

重写的是**引擎实现**，不是兼容层：

| 层 | v1（历史） | typora（本仓库） |
| --- | --- | --- |
| 布局 | `src/layout/js.js`（JS） | `layout-kernel/`（Rust → `wasm32-unknown-unknown`） |
| 绘制 | `src/ui/painter.js`（canvas2d） | `src/gl/renderer.js`（WebGL2；WebGL1 自动降级） |
| 文字 | canvas2d `fillText` | 字形图集 + 平台文字度量 + 内核断行 |
| 入口 | `src/boot.js`（`mode: gl2 / exact`） | `src/page/boot.js`（整页可见面就是 GL 画布） |
| 小游戏 | 无 | `src/page/wx-entry.js` + `compat/src/platform/wx.js` + `tools/build-wx.mjs` |

**不重写**：DOM shim、级联与选择器、事件、构建期 HTML/CSS 编译、平台文字度量。这些在 `compat/src`，随 typora 一起维护。

## 运行时数据流

```text
compiled.json ──┐
                ├─→ 兼容层（树 + 级联 + 事件）
game.iife.js ───┘            │
                             ▼
              layoutPlan（fixed 子树 / 整页）
                             │
              buildRequest（样式 + 文本度量 + inline 序列）
                             │
                             ▼
              layout-kernel.wasm（盒模型 / 块流 / flex / grid / IFC）
                             │
                             ▼
              applyBoxes（只写回变化的子树）
                             │
                             ▼
              scene.paint（静态段纹理 + 动态项 + GPU 计时）
                             │
                             ▼
                    WebGL2（离屏目标 + present）
```

**视口**：取实时 `window.innerWidth / innerHeight`（`compiled.viewport` 只作无 window 的兜底），
窗口尺寸变化时更新视口 → 改画布尺寸 → 重建 renderer / scene → 强制整页重排重绘。

## 渲染与性能要点

- **增量布局**：布局源按最近的 fixed 祖先分组，只排 `.hud` / `.progress-wrap` / 新浮层等子树；
  同一帧多次几何读取只排一次（`layoutVersion` + `clearLayoutSources`）。
- **增量收集**：已存在的 fixed 子树原地刷新 item（几何/样式/文字计划），只有新可见节点才替换块。
- **同宽文本跳过重排**：`textContent` 的新旧文本宽度、字体自然行高一致且单行时只标 paint；
  宽度不同自动回退 Rust 重排。
- **段内固定分组**：分段图层按 fixed 子树切段，HUD 更新只重建 HUD 小纹理。
- **文字计划**：缓存键包含 `node.lines`（行起止/文本），隐藏再显示不会因早退丢字；GL 文字趟支持装饰线、`text-shadow`、`-webkit-text-stroke`。
- **透明度组**：元素 opacity 作为子树组一次乘 alpha，组内背景/文字/子元素先离屏合成，避免逐元素叠加变亮。
- **网格/行内**：`grid-column/grid-row: span N`、`repeat(auto-fill/auto-fit, minmax())`、`grid-auto-rows/columns`、`grid-template-areas`/`grid-area`、`grid-auto-flow: column / row dense`、`justify-self`/`align-self`、命名线（`[name]` 轨道标记、`name` / `name 2` / `span name` 放置、负数线号、区域生成的隐式命名线）、`subgrid`（沿父轨道与命名线切片，含关键字后附加线名）都已进入内核；`test/grid-authored.test.mjs` 与 `test/grid-named-flow.test.mjs` 直接喂 authored CSS，不依赖 Chrome 展开后的 computedStyle；块容器里裸 inline 元素的 `text-align` 也按父级对齐。
- **滚动与 sticky**：`overflow: auto/scroll/overlay` 是可滚动容器，`scrollTop/scrollLeft` 按内容范围钳制并派发 `scroll`；`scrollTo/scrollBy/scrollIntoView` 可用；绘制按祖先滚动偏移平移子树，`position: sticky` 在滚动时按 `top/bottom/left/right` 平移并夹在父块内；鼠标滚轮命中滚动容器时直接滚动，没有滚动容器才把 `wheel` 派发给游戏。`tools/scroll-check.mjs` 用原版 Chrome 对拍滚动后的 sticky/内容位置和像素。
- **字体 variant**：`font-variant-numeric`（tabular/oldstyle/lining/proportional/slashed-zero/ordinal/diagonal-fractions）、`font-feature-settings`、`font-kerning` 已贯通。度量侧 DOM 探针复制这三条长属性，量宽与布局同源；光栅侧 canvas 没有 `fontVariantNumeric` setter，靠「图集画布挂进 `<html>` + 元素样式 + 重设 `ctx.font`」让 Skia 真整形（脱离文档的画布恒为比例宽），`fontKerning` 在设完 `ctx.font` 后再设（简写会重置它）。判定真值表的逐字符步进按 variant 分键，同一串文本不同 variant 不互相覆盖；行内字形缩放区分「字体不同源」（逐字符全量）与「kerning 分布」（钳 ±3%，位置由步进承载）。`tools/font-variant-check.mjs` 用原版 Chrome 对拍 Arial tabular/kerning/liga 的宽度与像素，并点名采样 `-webkit-text-fill-color` 的填充色/透明描边语义。`background-clip:text` 的遮罩字形按背景色（纯色直用/渐变取平均）而非白色光栅，且着色器对 mask 做 gamma 校正（`pow(·, 2.2)`，canvas alpha 是膨胀值、Chrome clip 走线性覆盖），墨重从 ×1.19 降到 ×1.045。
- **内联 SVG**：`<svg>` 当替换元素处理——版式上只给内在尺寸（width/height 属性 → viewBox → 300×150），子树不进 CSS 排版；绘制端把子树序列化成独立 SVG 文档当图片解码（编译期走原始标记串并替换 `currentColor`，编译规则里的类名 fill/stroke 注成 `<style>` 带进去，运行时子树另注回计算出的表现属性，补 xmlns 并按绘制尺寸改写 width/height）。`tools/svg-check.mjs` 对拍五种形态的盒子与像素。修内核两处连带问题：替换元素无 CSS 宽时 max-content 取固有宽，行内容器的收缩宽按行内项求和（绝对定位图标排因此不再被挤成竖排）。
- **选择器**：`:has()` 相对选择器（后代/子/邻接/兄弟组合子）已实现，匹配链作用域限在锚点子树内；后代的类名/属性/结构变化会向上失效祖先的计算样式缓存（`invalidateAncestorComputed`），`:has` 规则在运行时翻转正确。容器查询 `@container`（具名/匿名、size 与 inline-size、`container-type` 尺寸 containment）同样已通：编译保留条件元数据，级联按上一趟版式登记的容器尺寸页面，后端两趟收敛。多列布局（`columns`/`column-count`/`column-width`）由内核探针排版后按行/子盒平衡分发：列高取 max(总高/列数, 最小可行)，列断点处底 margin 截断，与 Chrome 一致；长 inline 元素跨列折行仍是已知限制。表格（`border-collapse`/`border-spacing`、`table-layout: fixed`、colspan/rowspan、caption、`-webkit-center`）与 mask 判定路径已通，生产路径的 UA 显示值也补齐了 table 系。
- **CSS mask**：`mask-image` / `-webkit-mask-image`（linear/radial 渐变含 repeating、url 图）整子树合成，支持多层 `mask-composite`（add/intersect/subtract，exclude 近似 add）、`mask-mode: luminance`、repeat 平铺、mask-size/position/origin。场景侧把各层遮罩合成一张纹理（渐变走 canvas、url 走图片缓存），渲染器组栈扩出 mask 级别，合成时按元素逆世界矩阵采样 tile。判定出图路径暂不画 mask（浏览器门覆盖）。`tools/mask-check.mjs` 对拍渐变淡出/径向/url/多层交集/luminance/条纹六种形态并点名采样遮住处须回到面板底色。静态段烘焙在捕获前会冲刷组栈（段尾组未关时内容不再被吞）。
- **无变化不标脏**：`classList` 状态未变、`textContent` 内容相同、CSS 未引用的 `data-*` 都不再失效样式/布局。
- **小画布**：≤256px 的 2D 画布默认 `willReadFrequently`，图标 `toDataURL` 用自带 stored-deflate PNG 并缓存。
- **画布上传**：compat 记录 2D/WebGL 绘制版本，内容未变时跳过整张 `texImage2D`。
- **内核**：借用 style/inline、`text_of` 返回 `&str`、隐藏子树剪枝、去掉整棵请求 clone。
- **首屏**：compat/runtime 各一个 esbuild bundle；wasm `instantiateStreaming`；preload 凭证匹配。

当前实测（1000×900，Chrome headless/SwiftShader）：

| 指标 | 读数 |
| --- | --- |
| 真实鼠标连点（6 次，含两轮消除） | p50/p90/p99 **20/20/20ms**，max 21ms（原版 20/20/20，max 21） |
| 点牌首次 / 点牌首帧 | **5–8ms（空闲；负载下 11–15ms）/ 10–11ms**（稳定点牌 3.4–6.3ms） |
| 空闲 CPU frame / GPU UI pass | **1.2–1.6ms / 1.7–2.9ms** |
| UI draw call / segments | **4 / 8** |
| 首屏热启动 / 冷启动 | **381–389ms / 约 1.05s** |
| 压力门（400 节点、1440×900、动画/背景滤镜/文本） | 原版/Typora p99 约 **20.3/20.4ms**；两边均无 >25ms 间隔 |

> GPU 计时走 WebGL2 `EXT_disjoint_timer_query_webgl2`，无扩展时零开销；
> `lastFrame.gpuMs` 和 `frame-budget` 一起判断 CPU/GPU 谁先撞墙。
> 首击已做引擎侧预热（PNG/图像/WAAPI/几何）；首点剩余 6–8ms 在 three.js 首次 dim 材质/VAO 绑定和 96px 图标绘制，属于游戏侧。
> 测量入口、优化清单和下一步空间见 [`docs/PERFORMANCE.md`](docs/PERFORMANCE.md)。

## 微信小游戏

- 入口 `src/page/wx-entry.js`，由 `tools/build-wx.mjs` 打成 IIFE `game.js`（运行时 + 兼容层一个包）。
- `compat/src/platform/wx.js` 提供画布、触摸、存储、网络、图片、音频、系统信息、包内文件读取；
  `src/page/wx-globals.js` 装浏览器形状的 `document/window/fetch/WebAssembly/rAF`。
- 资源默认打进包（`compiled.json` / `layout_kernel.wasm` / `assets/`），游戏源码构建期静态内联进 `game.js`（真机 JSVM 禁 Function/eval、包内 .js 读不到），细节与踩坑见 [docs/WX-MINIGAME.md](docs/WX-MINIGAME.md)；
  超过主包限制时用 `--remote <cdn>`（仅 compiled/资源，wasm 远程路径真机不可行）。
- WebGL2 优先，WebGL1 兜底；`?gl=1` 可强制 WebGL1 做兼容验证。
- 冒烟门：`node tools/wx-smoke.mjs <game>`（浏览器 mock wx 跑真实小游戏包；bundle 执行前装 sampler，启动过渡与 3.5s 后稳态各采 180 帧，稳态 p99 < 60ms；最新完整门 `full-2026-12-16T07-20-33-026Z.json` 三款全 PASS）。
- 浏览器页面门使用 DPR1；微信直绘路径保留真实 `pixelRatio`，高 DPR 设备仍需在授权的模拟器/真机环境补做持续帧间隔与锐度取证。

## 判定与门

全部命令都在本目录执行；`$env:CHROME` 指向本机 Chrome。

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
npm ci

# 判定集 + 运行时回路
node tools/conformance-typora.mjs                            # 141/141
node tools/runtime-layout.mjs --all --emit-dir out/runtime    # 141/141

# 视觉门
node tools/pixel-probes.mjs                                  # 69/69 定点像素
node tools/page-diff.mjs --game sheep-sheep                  # 800×997
node tools/page-diff.mjs --game sheep-sheep --width 1440 --height 900

# 性能/自适应/动画
node tools/frame-budget.mjs                                  # 空闲不重排、点击延迟
node tools/viewport-adapt.mjs                                # 多尺寸 + 真实 resize
node tools/hover-check.mjs                                   # 真实鼠标 hover
node tools/fly-animation.mjs                                 # 飞牌两模式；卡槽几何对拍 + 落点误差 + 落点像素
node tools/screen-cycle.mjs                                  # 菜单 → 玩法说明 → 返回；文字不丢
node tools/scroll-check.mjs                                  # 滚动容器 + sticky；滚轮与位置对拍
node tools/font-variant-check.mjs                            # tabular/kerning/liga 宽度与像素对拍
node tools/svg-check.mjs                                   # 内联 SVG 五种形态对拍
node tools/mask-check.mjs                                  # CSS mask 三种形态对拍
node tools/container-check.mjs                             # @container 查询与运行期翻转对拍
node tools/multicol-check.mjs                              # 多列布局双侧平衡分发对拍
node tools/stress-check.mjs --count 400 --backdrop --anim --text --rounds 2
node tools/layer-check.mjs                                   # 图层 vs 直接绘制逐像素
node tools/layout-replay.mjs --compare <before.wasm>          # 皇战真实 LK2 帧回放，输出逐帧等价 + 分位（旧 JSON payload 拒绝）

# 小游戏
node tools/wx-smoke.mjs sheep-sheep
node tools/wx-smoke.mjs brick-breaker
node tools/wx-smoke.mjs fruit-ninja

# 单测
npm test                                                     # 182/182
```

`page-diff` 会等适配页真的出了第一帧（`__typora.lastFrame`）再截图——
适配页是几百字节的加载页，首帧是异步的，固定超时会截到未渲染画面并给出假读数。

## 当前成绩

已接入三款（游戏仓库 `lowpoly.json` 里 `"typora": true`）：

| 游戏 | 800×997 | 1440×900 | 说明 |
| --- | --- | --- | --- |
| 羊了个羊 | **0.39%** | **0.30%** | 飞牌、卡槽、HUD、拖尾 |
| 打砖块 | **1.38%** | 在默认 2% 门内 | 2D canvas 游戏 |
| 水果忍者 | 3–4% | 3–4% | 已知基线漂移（画布动画噪声，非本轮改动） |

门的状态：最后一份完整报告 `full-2026-12-16T07-20-33-026Z.json` 为 **27/27**（766.9s，包含新 wx-smoke 启动前采样器、启动期布局优化、CSS 规则索引、Rust session 热路径、Engine 样式/长度/热样式缓存与热长度预解析、flex clamp 缓存、长度表达系数缓存、lineHeight 预分类、渲染器模糊 shader 惰性化、组目标 FBO 校验去除、批量并行 shader 链接、动画 overlay 渲染样式快路径、纯平移阴影缓存复用、布局 trace 分项、渐变解析缓存、textContent 同宽快路径缓存、文字专用 scene 刷新、字形图集局部上传、文本替换失效收敛、局部子树布局与底栏圣水行局部化、字形实例化合批、增量请求隐藏后代剪枝、输入命中热路径复用、粗指针拖动零命中、空闲帧脏检查 O(1)、事件派发快路径、场景脏帧绘制源集合与源集合清除、背景图 dirty 扫描源集合化、布局清源走源列表、切屏文字探针合并、动态样式布局属性分类补全、启动期 shader 提前 kick + gl.flush / renderer 延迟创建、布局源发现走帧级源集合、无副作用点击复用 hover 命中、简单选择器结果缓存、2026-12-16 的伪元素、动态变量简写、命中顺序与行盒测量修复，以及 flex 按钮负 z 层叠、motion var 简写、innerHTML void 标签修复、wx 真机字形图集整图上传/包内图片解析（含 .gz）/base64 内联 SVG/渲染器 knownSrc 修复，以及本轮圣水条伪元素 content 合并、运行时 `--p` 保留、`scaleX(0)` 零缩放与伪元素 transform 测试矩阵修复 #147 elixir-bar-charge），包含判定集 **141/141**、单测 **182/182**、运行时布局 **141/141**、像素探针 **69/69**、图层门 **0 差异**、页面对拍羊了个羊 **0.38%/0.32%**、
`frame-budget`/`viewport-adapt`/`hover-check`/`check:fly`/`check:screens`/`scroll-check`/`touch-scroll-check`/`check:font`/`check:svg`/`check:mask`/`check:container`/`check:multicol`/`stress-check` 全 PASS、三款 `wx-smoke` PASS；皇战六轮 A/B（`clash-frame-2026-12-16T07-27-21-014Z.json`）的 frame 中位 **8.8→5.2ms**、collect 中位 **6.6→3.1ms**、frame p99 **24.3→18.3ms**（圣水条恢复逐格充能后的真实 HUD 工作量，A/B 门槛通过）。动态门（layout **29/29**、render **21/21**、input **7/7**）单独运行，touch-scroll **3/3** 已并入 `verify:perf:full`。

## 目录

```text
layout-kernel/        Rust 布局内核（src/ + dist/layout_kernel.wasm）
compat/src/           DOM shim / 级联 / 事件 / 平台适配（browser、wx）
compat/tools/         构建期编译器
conformance/          141 例判定语料（cases.json / cases/ / pending/）
docs/                 LAYOUT-KERNEL / RENDER-GAPS / PERFORMANCE
src/page/boot.js      页面运行时：视口、GL 画布、帧循环、resize、布局调度
src/page/wx-entry.js  微信小游戏入口
src/page/wx-globals.js 小游戏浏览器形状全局 shim
src/gl/               WebGL2 渲染器（矩形/圆角/阴影/渐变/裁剪/变换/图集/GPU 计时）
src/layout/           buildRequest / applyBoxes / 局部布局与收集
src/text/             文字度量与字形图集
tools/                golden / reference / page-diff / frame-budget / viewport-adapt /
                      conformance-typora / runtime-layout / pixel-probes / hover-check /
                      fly-animation / screen-cycle / scroll-check / font-variant-check / svg-check / mask-check /
                      stress-check / layer-check / build-wx / wx-smoke
golden/               原版 Chrome 生成的黄金样本
verify-output/        本地对拍产物（gitignore）
test/                 单测（含 compat/test 的级联/动画/脏布局回归）
```

## 已知缺口

- 运行时表已无已知残差（`dom-api` 的零尺寸盒缺盒已随 buildRequest 骨架条目修复）。
- 水果忍者页面对拍在 3–4% 基线漂移内（其动画画布自身噪声约 2%）。
- 120Hz 真机矩阵、高 DPR（浏览器/微信）、GPU 合成上限尚未系统验证。
- 持久 Rust 布局树/二进制协议尚未落地；宽度真的变化的文本仍走一次子树重排。
- 画布上传目前只做到「未重绘就跳过」，还没有按脏子矩形 `texSubImage2D`。
- 复杂文字 shaping、`float` 以外的部分 CSS 机制以判定集为准，未覆盖的不承诺。
