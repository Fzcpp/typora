# typora 性能手册（2026-12-13）

本文记录 typora 当前的性能基线、测量入口、已落地优化和下一步空间。**改渲染/布局/启动路径前先读一遍，改完按这里的门验证。** 持续自主打磨的目标、约束与验收见 `docs/RENDER-PERF-GOAL.md`。

## 1. 当前基线

环境：1000×900，Chrome headless（SwiftShader），真实鼠标事件。

| 指标 | 读数 | 备注 |
| --- | --- | --- |
| 真实连点（6 次，含两轮消除） | p50/p90/p99 **20/20/20ms**，max 21ms | 原版 20/20/20，max 21ms |
| 点牌首次 | **5–8ms（空闲；负载下 11–15ms）** | 首张 96px 图标 PNG + 首点 3D 材质准备；稳定点牌 3.4–6.3ms |
| 点牌首帧 | **10–11ms** | 首帧要补建卡槽段；后续帧 1–3ms |
| 点牌布局 | **1.1–2.8ms / 2 scopes** | `.progress-wrap` + `.fly-tile`，HUD 被同宽文本跳过 |
| 空闲 CPU frame | **1.2–1.6ms** | 3D canvas 每帧更新 |
| 空闲 GPU UI pass | **1.7–2.9ms** | WebGL2 timer query（SwiftShader） |
| UI draw call / segments | **4 / 8** | fixed 子树 + 大的绝对定位 transform 子树分段 |
| 首屏热启动 | **381–389ms** | 本地静态服务 |
| 首屏冷启动 | **约 1.05s** | 浏览器缓存空 |
| 压力门（800 卡、DPR2、CPU 4× 降频） | p99 **20.5ms** | 原版 20.5ms |
| 判定集 / 像素探针 / 图层门 | **136/136 / 69/69 / 0 差异** | |
| 页面对拍羊了个羊 | **0.28% / 0.25%** | 800×997 / 1440×900，2026-12-13 清理版复测 |
| 页面对拍打砖块 | **1.38%** | 800×997 |
| 页面对拍水果忍者 | **3–4%** | 已知基线漂移（画布动画噪声约 2%） |

> 20ms 帧间隔是 headless 环境的 vsync（约 50Hz），不是引擎算不过来。60Hz 预算 16.7ms、120Hz 预算 8.3ms，当前 CPU+GPU 约 3.7ms，仍有明显余量。

### 微信真机基线（2026-12-13，羊了个羊，直绘 + 真实 DPR）

真机与浏览器不是同一台机器：历史整图上传、全树同步排版、文本探针在设备上都是数十毫秒级。直绘已删除整图上传，分段口径见 `docs/WX-PERFORMANCE.md`。

| 指标 | 真机读数 | 备注 |
| --- | --- | --- |
| 菜单 typora paint（纹理合成历史基线） | 11–17ms/帧 | 几乎全是 three 画布整图上传（约 15ms/帧）；直绘已删除 |
| 进入牌局首帧 | 历史 480–490ms 毛刺 | 全树布局约 330–390ms + 首次编译；下一性能项 |
| 点牌分发 | 504–668ms → 真机 6–17ms（首击约 40ms） | data URL 绕过 + 关闭 DOM 探针 |
| 砖块飞行帧率 | 直绘实测明显恢复流畅，截图 HUD 达 60fps | 连续帧间隔分布仍需自动化量具补齐 |

> 降 DPR/降 backing 分辨率换帧率已被否决（发糊不可接受）；后续真机优化聚焦局部布局、首帧与可重复帧间隔量具。

## 2. 测量入口

- `__typora.lastFrame`：
  - `frameMs / tickMs / dirtyMs / scanMs / layoutMs / paintMs / gpuMs`
  - `syncLayoutMs / syncScopes`（同步几何读取触发的布局）
  - `collectMs / drawMs`（scene 收集/绘制）
  - `items / texts / drawCalls / segCount / runBuilds / runHits / atlas`
- `__typoraLayoutTrace`（数组）：每次 Rust 布局的 `{ buildMs, kernelMs, applyMs, nodes }`。
- `node tools/bench-layout.mjs`：增量布局量具（初始帧 / 文本变宽 / 无变化读几何三段 trace 读数）。
- 门：
  - `node tools/frame-budget.mjs`：空闲重排 0、点击延迟。
  - `node tools/fly-animation.mjs`：飞牌帧数/transform/持续时间，no-preference + reduce；同时把卡槽矩形与原版 Chrome 对拍（≤1px）、检查落点误差（≤6px）和落点像素（首槽亮、其余槽暗）。
  - `node tools/stress-check.mjs --count 400 --backdrop --anim --text --rounds 2`：压力/降频。
  - `node tools/layer-check.mjs`：段纹理与直接绘制逐像素。
  - `node tools/page-diff.mjs --game sheep-sheep`：两个尺寸。
  - `node tools/wx-smoke.mjs <game>`：小游戏包冒烟。
- 临时 `[typora-diag-*]` / `__diagDirect*` 已全部撤除；后续真机短探针口径与使用纪律见 `docs/WX-PERFORMANCE.md` 第 1 节。

## 3. 已落地优化

### 布局

- fixed 子树局部排版（`layoutPlan`）：布局源按最近 fixed 祖先分组，只排 `.hud`/`.progress-wrap`/浮层。
- 同步排版单次化（`layoutVersion` + `clearLayoutSources`）：同一帧重复 `getBoundingClientRect` 不重复整树重排。
- 局部收集（`recollectScopes`）：已存在的 fixed 子树原地刷新 item（几何/样式/文字），只有新可见节点才替换块。
- 同宽文本跳过重排：新旧文本宽度/自然行高一致且单行时只标 paint；宽度不同自动回退。
- 持久 Rust 布局树（session 增量，JSON 协议）：内核按 tree 存节点，JS 只发签名变化的节点（计算样式对象身份 + 直系浅签名 + 父字号 + 视口 + 固有尺寸/跨格），内核合并后整树重排；scoped 增量帧 build+kernel ≈0.5ms（bench:layout 实测），整树变更帧 kernel 0.1–0.5ms、build 仍受全树 walk 限制。内核报错/响应异常自动清 session 退回无状态全量。
- 新增节点只让子级成为布局源，父级只标聚合脏（追加 fixed 浮层不再触发整页重排）。
- `textContent` 相同、`classList` 状态未变、CSS 未引用的 `data-*` 都不再标脏。
- 内核：借用请求树、`style_of`/`inline_of` 借出、`text_of` 返回 `&str`，去掉整棵 clone 和逐属性 String 分配。

### 绘制

- 静态段纹理缓存；按 fixed 子树切段，HUD 更新只重建 HUD 小段；大的绝对定位 + transform 子树（卡槽面板）单独成段，首张牌不再连带重建整个 play-ui 的 30 个 item。
- 动画/backdrop/canvas 作为动态项，只重画动态子树。
- 视口裁剪（96px 余量），长列表只收集可见项。
- 字形图集 1024² 自适应 2048；阴影缓存、backdrop 半分辨率。
- 小画布 `willReadFrequently` + stored-deflate PNG + 缓存；RGBA 无损，PNG 直接写进最终 buffer，省掉 IDAT 的 37KB CRC 拷贝和 chunk 二次复制，96×96 首张编码约 4.0 → 3.1ms；失败时回退宿主原生 `canvas.toDataURL()`。真机已确认颜色正常，点击延迟由 data URL 画布直传解决。
- 画布绘制版本：2D/WebGL 内容未变时跳过整张 `texImage2D`。
- 增量刷新重算祖先世界矩阵：`refreshItem` 沿真实 DOM 祖先链累计 transform/opacity，不再依赖「最近有文字的父 item」；卡槽等无文字元素填充后不会丢掉面板的 `translateX(-50%)`。
- 文字计划键纳入 `node.lines`：screen 隐藏期间内核不给文本行，返回显示后行恢复；键变化才会重建字形计划，避免「盒还在、文字全丢」。
- GPU 计时：`EXT_disjoint_timer_query_webgl2`，无扩展零开销。

### 微信真机

- data URL 图片绕过解码：canvas `toDataURL` 登记产出画布，wx `loadImage` 命中直接用画布作纹理源（飞行 ghost 第一帧可见，不等 `wx.createImage` 解码）。
- wx 平台关闭文本 DOM 探针（`domProbes:false`）：无真实 DOM 时探针读矩形会触发整树同步排版（真机约 175ms/个新文本），关闭后走 canvas 度量兜底；浏览器探针不变。
- pixelRatio 用真实设备值（画质红线）；直绘共享上下文已启用，删除每帧整图上传。深度缓存对齐 three 初值，VAO 索引恢复不回写设备不可信的 null，真机图标/顺序/点击/飞行均已恢复（见 `WX-DIRECT-ICON-ISSUE.md`）。

### 启动

- runtime/compat 各一个 esbuild bundle；preload 加 `crossorigin` 避免重复下载。
- wasm `instantiateStreaming`（wx fetch shim 走 arrayBuffer 兜底）。
- 冷门 shader 惰性编译；同源码 shader 复用。
- 首击预热：脚本启动 180ms 后用 96×96 画布走两遍 `toDataURL`、解码一次 data URL、上传一次纹理、跑一次 `.animate()`（解析数组关键帧 / offset / cubic-bezier / transform 插值）并读一次 `getBoundingClientRect()`，把 PNG/图像/WAAPI/几何的首次 JIT 与初始化从第一次点牌挪到菜单空闲期。

### 动画/兼容

- `prefers-reduced-motion` 只压缩 CSS animation/transition，`Element.animate()` 保持原版行为（飞牌在 reduce 下仍可见）。
- 飞牌门覆盖 no-preference 与 reduce。

## 4. 下一步空间

1. **首击剩余成本在游戏侧**：引擎侧 PNG/图像/WAAPI/几何已预热；首点仍有约 6–8ms 花在 three.js 首次 dim 材质/VAO 绑定和 96px 图标绘制上。要压到 5–6ms，需要游戏开局后预建 96px 图标、预渲染一次 dim 材质；这与「不改游戏源码」约束冲突，需单独批准。
2. **持久布局树二期**：session 增量已落地（JSON delta）；整树变更帧的 build 仍是全树 walk+签名（bench:layout 实测 7–12ms，kernel 已 0.1–0.5ms）。下一步二进制协议 + 节点级版本号剪枝（免 walk 未变子树），目标整树变更帧 build+kernel <1ms。
3. **画布脏子矩形上传**：当前只做“没画就不传”，下一步“画了只传变化区域”，主要改善 2D 游戏和低端机。
4. **高 DPR / 微信画质**：直绘已在真实 pixelRatio 下消除整图上传，浏览器仍 DPR1。下一步是补齐连续帧间隔量具、起飞/落地残余布局与 120Hz 真机矩阵，禁止降分辨率换帧率。细则见 `WX-PERFORMANCE.md` 第 3 节。
5. **首屏 shader 并行**：只延迟 link 状态不够，`getUniformLocation` 仍同步阻塞；需要把 location 查询也延迟到首次使用。
6. **内存预算**：run texture 256MB/阴影缓存 512 条按设备内存自适应。

## 5. 纪律

- 任何优化先有基线读数，再有 A/B；不要把「看起来更快」当结论。
- 判定集 136/136、像素探针 69/69、图层 0、page-diff 两尺寸、`check:fly`、`check:screens`、`check:scroll`、`check:font`、`check:svg`、`check:mask`、`check:container`、`check:multicol`、`wx-smoke` 是硬门。
- 改 `layout-kernel/` 必须重建 wasm 并一起提交。
- 不要把 `out/`、`verify-output/`、`node_modules/`、`layout-kernel/target/` 提交。
