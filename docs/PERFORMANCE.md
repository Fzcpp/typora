# typora 性能手册（2026-12-11）

本文记录 typora 当前的性能基线、测量入口、已落地优化和下一步空间。**改渲染/布局/启动路径前先读一遍，改完按这里的门验证。**

## 1. 当前基线

环境：1000×900，Chrome headless（SwiftShader），真实鼠标事件。

| 指标 | 读数 | 备注 |
| --- | --- | --- |
| 真实连点（6 次，含两轮消除） | p50/p90/p99 **20/20/20ms**，max 21ms | 原版 20/20/20，max 21ms |
| 点牌首次 | **5.1ms** | 含图标、DOM、布局、3D pick |
| 点牌首帧 | **5.3ms** | frame callback |
| 点牌布局 | **1.1ms / 2 scopes** | `.progress-wrap` + `.fly-tile`，HUD 被同宽文本跳过 |
| 空闲 CPU frame | **0.7–0.9ms** | 3D canvas 每帧更新 |
| 空闲 GPU UI pass | **2.4–2.8ms** | WebGL2 timer query |
| UI draw call / segments | **6 / 6** | 按 fixed 子树分段 |
| 首屏热启动 | **381–389ms** | 本地静态服务 |
| 首屏冷启动 | **约 1.05s** | 浏览器缓存空 |
| 压力门（800 卡、DPR2、CPU 4× 降频） | p99 **20.5ms** | 原版 20.5ms |
| 判定集 / 像素探针 / 图层门 | **116/116 / 63/63 / 0 差异** | |
| 页面对拍羊了个羊 | **0.38% / 0.30%** | 800×997 / 1440×900 |
| 页面对拍打砖块 | **1.38%** | 800×997 |
| 页面对拍水果忍者 | **3–4%** | 已知基线漂移（画布动画噪声约 2%） |

> 20ms 帧间隔是 headless 环境的 vsync（约 50Hz），不是引擎算不过来。60Hz 预算 16.7ms、120Hz 预算 8.3ms，当前 CPU+GPU 约 3.7ms，仍有明显余量。

## 2. 测量入口

- `__typora.lastFrame`：
  - `frameMs / tickMs / dirtyMs / scanMs / layoutMs / paintMs / gpuMs`
  - `syncLayoutMs / syncScopes`（同步几何读取触发的布局）
  - `collectMs / drawMs`（scene 收集/绘制）
  - `items / texts / drawCalls / segCount / runBuilds / runHits / atlas`
- `__typoraLayoutTrace`（数组）：每次 Rust 布局的 `{ buildMs, kernelMs, applyMs, nodes }`。
- 门：
  - `node tools/frame-budget.mjs`：空闲重排 0、点击延迟。
  - `node tools/fly-animation.mjs`：飞牌帧数/transform/持续时间，no-preference + reduce；同时把卡槽矩形与原版 Chrome 对拍（≤1px）、检查落点误差（≤6px）和落点像素（首槽亮、其余槽暗）。
  - `node tools/stress-check.mjs --count 400 --backdrop --anim --text --rounds 2`：压力/降频。
  - `node tools/layer-check.mjs`：段纹理与直接绘制逐像素。
  - `node tools/page-diff.mjs --game sheep-sheep`：两个尺寸。
  - `node tools/wx-smoke.mjs <game>`：小游戏包冒烟。

## 3. 已落地优化

### 布局

- fixed 子树局部排版（`layoutPlan`）：布局源按最近 fixed 祖先分组，只排 `.hud`/`.progress-wrap`/浮层。
- 同步排版单次化（`layoutVersion` + `clearLayoutSources`）：同一帧重复 `getBoundingClientRect` 不重复整树重排。
- 局部收集（`recollectScopes`）：已存在的 fixed 子树原地刷新 item（几何/样式/文字），只有新可见节点才替换块。
- 同宽文本跳过重排：新旧文本宽度/自然行高一致且单行时只标 paint；宽度不同自动回退。
- 新增节点只让子级成为布局源，父级只标聚合脏（追加 fixed 浮层不再触发整页重排）。
- `textContent` 相同、`classList` 状态未变、CSS 未引用的 `data-*` 都不再标脏。
- 内核：借用请求树、`style_of`/`inline_of` 借出、`text_of` 返回 `&str`，去掉整棵 clone 和逐属性 String 分配。

### 绘制

- 静态段纹理缓存；按 fixed 子树切段，HUD 更新只重建 HUD 小段。
- 动画/backdrop/canvas 作为动态项，只重画动态子树。
- 视口裁剪（96px 余量），长列表只收集可见项。
- 字形图集 1024² 自适应 2048；阴影缓存、backdrop 半分辨率。
- 小画布 `willReadFrequently` + stored-deflate PNG + 缓存；图标编码 20ms → ~1ms。
- 画布绘制版本：2D/WebGL 内容未变时跳过整张 `texImage2D`。
- 增量刷新重算祖先世界矩阵：`refreshItem` 沿真实 DOM 祖先链累计 transform/opacity，不再依赖「最近有文字的父 item」；卡槽等无文字元素填充后不会丢掉面板的 `translateX(-50%)`。
- GPU 计时：`EXT_disjoint_timer_query_webgl2`，无扩展零开销。

### 启动

- runtime/compat 各一个 esbuild bundle；preload 加 `crossorigin` 避免重复下载。
- wasm `instantiateStreaming`（wx fetch shim 走 arrayBuffer 兜底）。
- 冷门 shader 惰性编译；同源码 shader 复用。

### 动画/兼容

- `prefers-reduced-motion` 只压缩 CSS animation/transition，`Element.animate()` 保持原版行为（飞牌在 reduce 下仍可见）。
- 飞牌门覆盖 no-preference 与 reduce。

## 4. 下一步空间

1. **持久 Rust 布局树 + 二进制协议**：覆盖宽度真的变化的文本和复杂结构，目标 HUD build 2.1 + kernel 1.5 → <1ms。
2. **画布脏子矩形上传**：当前只做“没画就不传”，下一步“画了只传变化区域”，主要改善 2D 游戏和低端机。
3. **高 DPR / 微信画质**：当前 DPR1，高 DPI 屏会被系统放大；需要 DPR 缩放、动态分辨率与 120Hz 真机矩阵。
4. **首屏 shader 并行**：只延迟 link 状态不够，`getUniformLocation` 仍同步阻塞；需要把 location 查询也延迟到首次使用。
5. **内存预算**：run texture 256MB/阴影缓存 512 条按设备内存自适应。

## 5. 纪律

- 任何优化先有基线读数，再有 A/B；不要把「看起来更快」当结论。
- 判定集 116/116、像素探针 63/63、图层 0、page-diff 两尺寸、`check:fly`、`wx-smoke` 是硬门。
- 改 `layout-kernel/` 必须重建 wasm 并一起提交。
- 不要把 `out/`、`verify-output/`、`node_modules/`、`layout-kernel/target/` 提交。
