# 微信真机性能手册（2026-12-16 更新）

> **当前状态（2026-12-16）**：点击延迟两段根因已修复；直绘共享上下文已消除每帧整图上传，深度顺序与真机图标根因均已定位修复，`directScreenCanvas:true` 保持启用。全部临时诊断与纹理上传实验已撤除。启动期容器登记、boot 文本解析、结构/样式失效范围、CSS 规则索引、字体度量缓存、局部 HUD 布局、可见性裁剪与选择器缓存等已落地；首屏文本测量的字形整形下限已核实。下一性能项是 HUD/切屏剩余内核几何成本、保留式渲染与通用 2D 合批等（见第 3 节及 `RENDER-PERF-GOAL.md`）。浏览器基线见 `PERFORMANCE.md`，适配踩坑见 `WX-MINIGAME.md`。
>
> **2026-12-16 更新**：最新完整门 `full-2026-12-16T07-20-33-026Z.json` **27/27（766.9s）**；三款 wx-smoke steady p99 为 20.2/20.2/20.2ms，transition p99 羊/砖/果为 79.9/420/419.9ms（均 `glyph full-atlas=true`）。`minigame-1` 已同步最新 Typora 运行时与当前内核（修复真机字形图集整图上传、包内图片解析（含 .gz）、base64 内联 SVG 与渲染器 knownSrc），并替换皇战 `compiled.json.gz`（圣水条伪元素/`scaleX(0)` 修复）；微信开发者工具模拟器完成 lobby → 皇室战争标题 → 战斗卡组 → 对战冒烟（圣水条 6/10、10/10 按格充能；console 无 TypeError/RET_NOT_EXISTS 图片错误）；同步细节、哈希与回滚见 `MINIGAME-1-SYNC.md`。用户真机 3.18.2 / 360×803 仍需重新预览确认；此验证仅覆盖一条模拟器路径，不替代真机/全矩阵结论。

> **独立工作树第 1 轮（2026-12-16）**：共享渲染器 `src/gl/renderer.js` 落地字形裁剪链复用（`__typoraDisableGlyphClipReuse`）与视口边缘平移阴影本地完整缓存（`__typoraDisableShadowLocalCapture`）；rebase 到 `3c33dce` 后完整门 **27/27**（`full-2026-12-16T08-17-17-128Z.json`）通过，三款 `wx-smoke` 均 PASS（steady p99 20.1/20.2/20.2ms，transition p99 59.9/339.9/280ms，均 `glyph full-atlas=true`）；微信开发者工具模拟器/真机与九款全矩阵尚未在本分支复验，详见 [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md)。

## 1. 测量方法（真机）

真机断点不在 JS 侧单步，只能靠游戏自己的日志对齐时间戳。历史使用的 `[typora-diag-input/fly/layout/text/flight]` 与 `[typora-diag-direct]` **已全部撤除，源码 grep 为零**；后续若新增短探针，仍须按标签用后清除。保留的常驻量具是 `__typora.lastFrame`（frame/layout/sync/collect/draw/paint/gpuMs）、模拟器截图区域取色和浏览器/真机 A/B 帧间隔。

### 当前浏览器 mock wx-smoke 口径

`tools/wx-smoke.mjs` 在本机 Chrome 中加载微信小游戏包 mock。当前版本在游戏 bundle 执行前安装 sampler，记录包含最早启动、首次 forced layout 和首帧编译的 180 个过渡间隔；再等待 3.5s（覆盖 wx 启动加载页的 3s 最短展示及其一次性摘除排版）并记录 180 个稳定帧间隔，分位使用 `floor((n - 1) * q)`。稳定帧门槛为 p99 < 60ms，过渡数据仅作诊断并写入报告。最新完整门报告 `full-2026-12-16T07-20-33-026Z.json` 已生成（27/27）：三款 transition p50/p90/p99/max 为羊 **20/20.2/79.9/1480ms**（4 个间隔 ≥60ms）、砖 **20/80/420/619.9ms**（24 个）、果 **20/20.1/419.9/1580ms**（3 个）；steady p99 为 **20.2/20.2/20.2ms**（各 180 帧、0 个 ≥60ms、全部 PASS），三款均断言 `glyph full-atlas=true`。单次复跑 transition 读数会受宿主调度波动影响；新旧 transition 口径不可直接横比。这些是浏览器 mock/SwiftShader 结果，不是微信开发者工具模拟器或真机结果。

WechatIDE 本轮已完成授权与扫码登录：`check_wechatide_status` 返回 `versionRelation=equal`、`loginExpired=false`。在 `C:\Users\ScottMeyers\WeChatProjects\minigame-1` 上打开了项目窗口（reuse），模拟器刷新后完成 lobby → 羊了个羊 → 教程确认 → 点击亮牌入槽的主路径，并截图、做区域像素采样与控制台取证：控制台无 error，卡槽计数 0/7→1/7，天空/草地/沙地等区域取色正常。本次取证时该工程包内仍是旧 `shared/typora.js` 与旧 `layout_kernel.wasm.br`，因此这份模拟器证据只证明旧包在模拟器的运行路径。**2026-12-16 用户明确要求同步后**：已按 Typora `7b29000` 源码重建集合并替换 minigame-1 的 `shared/typora.js`（SHA-256 `ae6ae67528893932…`）与 `layout_kernel.wasm.br`（解压后 SHA-256 `47669540df827252…`，544419 B）；186 个生成文件与新 `out/wx-collection` 逐字节一致，`project.config.json`/`project.private.config.json`/`README.md`/`.eslintrc.js` 保留原样；WeChat DevTools 模拟器 refresh 后 lobby → 皇室战争标题 → 卡组 → 对战正常，error 日志为空。旧包点牌后卡槽图标未显示的问题未在本次复核范围内，仍待验证。

### 启动拆解（brick-breaker，浏览器 mock trace，2026-12-15）

用 `TYPORA_WX_TRACE=1 node tools/wx-smoke.mjs brick-breaker` 对比基线 `wx-brick-breaker-2026-12-14T18-42-02-484Z.json` 与优化后 trace（如 `wx-brick-breaker-2026-12-14T19-05-20-002Z.json`）：

- **首屏同步布局（游戏脚本 resize 读 clientWidth 触发）**：约 324 节点；当前 build 约 **105–133ms**（其中 `measure` 约 100–118ms，见下）、kernel 约 **24–28ms**（最新单次 24ms；调度波动时可到 ~32ms）、apply 1–3ms；`containerMs` 由 **14–18ms 降到 0**。
- **首帧 forced full layout**：343 节点；优化后 trace build 1–3ms、kernel 5–7ms、apply 1–2ms；delta upserts 由 **343 降到 10**（结构/样式失效收敛后只重发变化节点）。
- **加载页 3s 摘除（330 节点整树）**：trace 合计由 **约 46ms 降到 7–8ms**；build 13→1–2ms、kernel 16→5–6ms、container 16→0，upserts 由 **330 降到 6**。
- **容器查询收敛**：当前三款游戏编译产物都没有 `@container` 规则，故在 boot 期按 `rules/pseudoRules` 的 `container` 元数据直接跳过 afterLayout 登记遍历；有规则的页面（容器查询门）仍走原两趟收敛并通过逐项盒子/像素对拍。
- **GPU/驱动一次性成本（仅 mock 口径）**：Chrome SwiftShader headless 中 `createGLContext` 约 195–376ms、shader `program` 约 132–199ms、首帧首个组目标 `makeTarget` 约 285ms（首帧 draw 约 310–354ms，稳态 draw 迅速回落到 <1ms 量级）；这是浏览器宿主/驱动成本，不能外推微信设备，也是后续 shader 延迟/并行项的测量参考。
- **游戏回调**：启动期 `[typora-perf-spike]` 曾记录一次 `gameCb=47ms`（游戏自身 attract/首帧初始化），不归因 Typora 布局。
- **样式匹配索引**：`compat/src/ui/tree.js` 为 `ACTIVE_RULES` 建右端复合选择器索引（tag/id/class 桶、保持原规则顺序、自定义 rules 数组仍全量扫描）；启动 profile 中 `matches` 自身约 **35→14ms**、`resolveComputedStyle` 自身约 **21→17ms**（单次 headless profile，宿主调度有波动），完整 conformance 136/136。
- **文本测量下限（本轮新发现）**：brick 启动窗口约 103 次唯一 (font,text) 缓存未命中（约 21 个 fontKey），每次约 1ms；微基准显示 91 条中文句子单字体首次约 16–29ms、预热 166 个唯一字形后再测仅 0.3–0.4ms。尝试按 font+spacing+variant 分画布池消除 `ctx.font` 切换，实测 `measure` 仍约 120ms、无净收益，**已回退**。因此首屏 build 的主要成本是 Chrome/Skia 首次字形整形，短期不再以 build ≤70ms 为硬目标；改为约束测量未命中次数/唯一文本不增加，并把精力放到 kernel wasm（首布局 170KB delta 的 wasm 约 25ms）/渲染器启动与运行时布局。
- **Rust session 热路径**：`layout-kernel/src/lib.rs` 的 session 改为确定性 preorder `Vec<Node>`，文本/样式原位 upsert 不重排；reset 校验已为 preorder 时直接接管，否则走确定性重排；`layout.rs` 的 `run_nodes` 借出节点切片，Engine 的 children/path_index 改用 `&str` 借用键，去掉每趟约 660 次 path/parent String clone。`layout-replay`（20 payloads × 200 轮，`outputEquivalent=true`）：60-node 圣水 payload p50 **6.527→5.902ms**、p90 6.817→6.157ms；pooled mean 5.092→4.513ms；reset payload 0 2.717→1.607ms、payload 9 28.15→25.426ms。新 WASM SHA-256 `5a6cba73ffcd26b879f67e6cebdfb75c312648c7fd9b23ca6747f67cb6d87252`。
- **Rust Engine 样式热字段缓存**：`layout.rs` 在 run_nodes 一次性解析每个节点的 display/position/非 em fontSize 与 display_none/out_of_flow/flex/grid 布尔标志，布局过程不再反复查 serde_json Map/解析字符串。原生 bench：payload 9 run **20.045→16.045ms**、60-node payload 19 **4.459→3.781ms**；`layout-replay` 对第 2 轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **6.094→4.986ms（−18.2%）**、p99 6.833→5.745ms；pooled p90 19.014→15.546ms、p99 27.111→22.677ms。新 WASM SHA-256 `50393d19c6b2cac7f08fd9484ce91a7d9f3f74b9d7269837e15c5fec14770925`。
- **Rust 长度解析与边界缓存**：`style.rs` 的 `fast_px` 对整数 `Npx` 快速解析（小数/科学计数法仍走 `f32::from_str` 保持舍入逐字节一致）；`layout.rs` Engine 预解析每节点 margin/padding/border 三组长度（不含 `%`/`em` 时一次解析，含则运行时 fallback），60 处调用改为 Engine 方法。`layout-replay` 对第 3 轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **5.034→3.601ms（−28.5%）**、p99 5.489→4.165ms；pooled p90 **15.596→11.422ms**、p99 **22.714→17.308ms**。新 WASM SHA-256 `105a85af2294af59227ec95bd7730f8cb9e5680c92ea23ca932bee869efa3837`。
- **渲染器模糊 shader 惰性化**：`src/gl/renderer.js` 将 backdrop-filter 与 box-shadow 共享的 BACKDROP_FRAGMENT/BOX_FRAGMENT program 拆开各自按首次使用链接，uniform/attr 位置首次创建时缓存。brick 标题页启动期 program link 总计约 **126→116ms**（backdrop 约 12ms 不再编译；box 在首帧按需创建）。
- **Rust StyleText 热样式原文缓存**：`layout.rs` 对 38 个高频键（lineHeight/boxSizing/width/height/min/max/margin auto/容器/多列/flex/grid 等）在 run_nodes 一次性取原文，布局函数改用 `raw/keyword/resolved_px_key`（payload9 的 306 节点约从 9.5 万次 style::text_of 读取降到约 1.16 万次预取 + 少量兜底）。`layout-replay` 对前一轮 wasm（`outputEquivalent=true`）：60-node p50 **3.397→2.784ms（−18.0%）**、p99 3.713→3.001ms；pooled p90 10.624→8.630ms、p99 16.145→13.659ms。brick trace 首屏 kernel 单次 23ms、后续 full-tree 5ms。新 WASM SHA-256 `e1d51fe111fc0511bed4e15ca062c9afdd326c5cfac733100d8ca596025ac50f`。
- **Rust 热长度预解析**：`StyleLengths` 对 19 个长度键预解析（不含 %/em 的样式原文在 run_nodes 缓存 resolved 值，含则 Dynamic 走运行时）；left/right/top/bottom 加入 StyleText。`layout-replay` 对第 6 轮 wasm（`outputEquivalent=true`）：60-node p50 **2.800→2.559ms（−8.6%）**、p90 2.944→2.744ms、p99 3.289→3.049ms；pooled p90 8.667→8.130ms、p99 13.768→12.948ms（极小 payload 的预解析使 pooled p50 0.303→0.365ms）。新 WASM SHA-256 `0e96faf0a8a8f9fe1af22b7a3067ce7d89f9d5c0b5bde32c7232de250597d965`。
- **Rust flex clamp/补键缓存**：`clamp_main_size` 改接收 `&Engine`+节点下标（boxSizing/min/max 全走缓存）；marginTop/Bottom 与 gridTemplateAreas/gridAutoFlow/gridAutoRows/gridAutoColumns 加入 StyleText。`layout-replay` 对第 7 轮 wasm（`outputEquivalent=true`）：60-node p50 **2.563→2.463ms（−3.9%）**、p90 2.830→2.670ms、p99 3.988→3.713ms；pooled p90 8.089→7.808ms、p99 13.341→12.802ms。新 WASM SHA-256 `3d53423e7dafebaf973255ce8b3b09acb1b6ea7ade6a50b42ca28de6a7ef7a20`。
- **Rust 长度表达系数与 lineHeight 预分类**：CachedLength 增加 Percent/Em/Rem 系数缓存（按 %→rem→em 顺序），空/auto/none/normal 直接 Known(None)；line_height_of 改 Normal/Factor/Absolute/Vanished/Dynamic 预分类。`layout-replay` 对第 8 轮 wasm（`outputEquivalent=true`）：60-node p50 **2.509→2.448ms（−2.4%）**、p90 2.673→2.624ms、p99 2.982→3.014ms；pooled p50 0.374→0.320ms、p90 7.896→7.670ms、p99 12.772→12.423ms。新 WASM SHA-256 `47669540df82725256b843ff1fbeca2575c44ef0374494cc882ff956aafe0847`。
- **渲染器启动诊断（第 10 轮已落地校验优化）**：brick 启动期慢调用主要是首个 `makeGroupTarget`→`makeTarget` 的 `checkFramebufferStatus`（267–337ms Chrome/SwiftShader 宿主停顿）和 program link（约 120–160ms）。opacity 组由 `.crt`（0.25）与动画中的 `.shell`（≈0.9，含子树）等触发；跳过 `.crt` 不能消除首组，需专门去掉组目标校验。
- **渲染器组目标 FBO 校验去除**：`makeTarget(validate=false)` 用于组目标；启动目标仍校验，MSAA/单采样分支有效性由启动时同格式主目标校验保证（`mainTarget === sceneTarget` 决定回退）。brick 慢 GL 调用（≥5ms）合计 395–467ms→130–153ms，`checkFramebufferStatus` 宿主停顿消失；conformance/pixel probes/mask/wx-smoke 全绿。
- **渲染器批量并行 shader 链接**：`src/gl/renderer.js` 启动期 7 个常用 program 一起 `linkProgram`，用 `KHR_parallel_shader_compile` + `COMPLETION_STATUS_KHR` 等待；无扩展回退逐个同步。fresh Chrome 真实 shader 微基准同步 140.5/183.4/140.4ms，批量并行 59.4/66.7/55.2ms；应用内 ≥5ms GL 慢调用合计 130–153ms→23ms。

时钟注意：真机上 `performance.now()`、rAF 时间戳与 `Date.now()` 同为 epoch 毫秒量级，可直接互减对齐；但触摸事件 `timeStamp` 是另一时间轴（单调小数值），须**差分**比较（同一次点击前后两个触摸的间隔差）才有意义，单值不可减。模拟器自动化合成触摸的时间戳不可信，别拿它做绝对延迟结论。

### 终局评估（历史：2026-12-15 第 12 轮）

当时完整门为 `full-2026-12-14T21-32-17-694Z.json`（26/26）；wx-smoke 三款 steady 帧间隔均无 >40ms；皇战 optimized 1080 帧稳态分段 collect p99 1.8ms、draw p99 3.0ms、layout p99 4.6ms，无 >40ms。最大分段仍高于 16.7ms 帧预算的 10%，未达到 `RENDER-PERF-GOAL.md` 的停维护门槛；第 12 轮尝试启动期未用离屏目标惰性化，慢 GL 调用 23→19ms 但 boot 中位无明确收益（1062→1081ms），已回退。该段是历史记录；当前完整门与最新结果见本文顶部和 `README.md`。

MCP 自动化（截图/控制台/点击）只作用于模拟器，真机通道连上后仍指向模拟器（已实证：系统信息返回 devtools 机型）；
真机侧可自动化的只有两件事：`automation_viewport_action(remote, auto:true)` 触发“自动真机调试”对话框（最后“编译并自动调试”须人工点）、`auto_preview` 免扫码推预览到手机。看画面、读设备日志仍须人工。

## 2. 点击延迟复盘：两段根因，都在适配层

现象：点牌后约 500ms 才看到飞行动画，像是“卡顿一会儿才播放”。分段数据一路收窄到两处独立问题：

### 2.1 data URL 解码等待（已修复）

ghost 是 `<img src=dataURL>`，真机 `wx.createImage` 对 data URL 的异步解码迟迟不完成，解码前元素不可见（动画时钟本身健康：创建→首 tick 1–3ms、340ms 正常播完）。修复：compat canvas 的 `toDataURL` 登记产出画布（上限 64 条），wx 平台 `loadImage` 命中登记时直接以画布作纹理源（`compat/src/dom/canvas.js`、`compat/src/platform/wx.js`）。卡槽图标同受益。快速 stored-deflate PNG 保留：RGBA 无损、编码更快，失败时回退宿主原生 `canvas.toDataURL()`；真机已确认颜色正常。画布直传与编码优化是两条独立修复。

### 2.2 文本度量 DOM 探针级联（已修复）

只修 2.1 后仍有延迟。第二轮分段数据（真机，6 次点牌一致）：命中测试 1–2ms，但整个 `touchStart` 分发 504–668ms，且 ghost 的 `created` 落在分发结束的最后一刻——时间全花在创建 ghost 之前。继续追 `syncLayout/measure` 日志确认：每次点击 HUD 三个数字（剩余数、步数、进度）都变、必然缓存未命中，而 `measure()` 未命中时的 DOM 探针（`probe/probeLine/probeFontBox/layoutRun`）每次读矩形都会经 `flushLayout` 触发整树同步排版（真机 `full=true`、55–65ms/次，一个文本 2–3 次，合计约 175ms/个）。三处数字 ≈ 525ms，与分发耗时吻合。

修复：真机（wx 平台）关闭 DOM 探针（`createTextMeasure({ domProbes: platform.name !== 'wx' })`，`src/page/boot.js`；探针回零后内核省略行盒字段、走 canvas 度量兜底，`src/page/scene.js` 无需改）。浏览器路径探针保持开启，判定集与页面对拍不受影响。模拟器验证：点牌分发 6–9ms、落槽/文字布局正常、wx-smoke PASS。

教训：**在没有真实 DOM 的宿主上，任何“量一下真实布局”的探针都是自我触发的同步排版**。wx 路径上凡是需要几何读数的代码，先想它会不会 flush，再想读到的值是否比缓存/上次布局更可信。

## 3. 直绘合成与飞行帧率复盘（P0 已解决）

### 3.1 原瓶颈

纹理合成基线下，three 画布 backing 为 `min(devicePixelRatio,2)`（设备 DPR3 时约 780×1688、5.3MB），typora 每帧整图上传实测约 15ms，几乎吃满 60fps 的 16.7ms 预算；飞行期叠加 ghost/UI 绘制后从 60 降至 30fps。直绘让 three 与 UI 共用上屏画布，从路径上删除这笔上传，真机已确认飞行明显恢复流畅，且不再产生 `texAgg`。

### 3.2 两个共享上下文根因

1. **深度/剔除缓存脱同步**：typora 绘制改变实际状态，three 的 `enabledCapabilities` 却按旧缓存跳过重设，导致地面侧壁覆盖顶盖。修复：`resetGlStateToDefaults` 对齐 three 构造初值（DEPTH_TEST/CULL_FACE 开、LEQUAL、BACK、CCW），模拟器环带像素恢复至 `(97,164,67)`，真机顺序恢复。
2. **VAO 索引缓冲被快照清空**：设备把 `ELEMENT_ARRAY_BUFFER_BINDING` 读成 null，旧恢复逻辑又在 three 帧末的图标 VAO 上写回 null；three `WebGLBindingStates` 缓存随后跳过重绑，图标 draw 静默落空。修复：null 索引绑定不回写，利用 VAO 自身保存的元素缓冲恢复。真机已确认图案出现。完整证据见 `WX-DIRECT-ICON-ISSUE.md`。

### 3.3 清理版结论与剩余性能项

- 直绘保持 `directScreenCanvas:true`；渲染器自有 VAO、完整快照、低纹理单元隔离和真实 pixelRatio 保留。
- 所有临时探针、uniform/draw 干预、texStorage 空操作与 texSubImage 重定向均已撤除；three 原生上传路径通过模拟器全流程和完整浏览器门。
- 当前浏览器门禁：最新完整报告 `full-2026-12-16T07-20-33-026Z.json` 为 **27/27（766.9s）**，包含 unit 182/182、runtime layout 141/141、conformance 141/141、pixel probes 69/69、layer 0、page-diff 0.38%/0.32%、三款 wx-smoke PASS（均 `glyph full-atlas=true`）与 stress 门；报告覆盖至 Round 24 与 2026-12-16 的 wx 真机字形图集整图上传、包内图片解析、base64 内联 SVG、渲染器 knownSrc 与圣水条伪元素/`scaleX(0)` 修复。wx-smoke 是浏览器 mock；WechatIDE 已登录（client dsh、loginExpired=false），并已对最新同步的 `minigame-1` 完成 lobby → 皇室战争标题 → 战斗卡组 → 对战模拟器主路径（圣水条 6/10、10/10 按格充能；console 无 TypeError / RET_NOT_EXISTS 图片错误）。同步详情见 `MINIGAME-1-SYNC.md`；用户真机（3.18.2 / 360×803）重新预览、最新模拟器/真机全矩阵与旧包羊了个羊卡槽图标问题仍需复测。
- 当时下一优先项（后续路线以 `README.md` / `ANALYSIS-REPORT-STATUS.md` 为准）不再是整图上传：继续实测起飞/落地残余布局（历史真机全树排版约 53–60ms）、进入牌局首帧（历史约 480–490ms）及 three 回调耗时。浏览器皇战热点已覆盖固定种子 replay：60-node 圣水布局的新 WASM 输出与旧 WASM 逐字节相同，最新一次 200 轮内核 p50/p90/p99 连续优化到 6.875→5.902→4.986→3.601→2.784→2.559→2.463→2.448ms（旧基线 9.125/12.019/14.211ms，且逐字节等价）；页面 A/B 六轮几何、牌态、HUD 像素和帧门均通过。砖块启动分段已按新 sampler 与 trace 拆分记录（见上文「启动拆解」）：container 扫描已消除、加载页摘除与 forced layout 的 upserts 已收敛、规则匹配、Rust session、Engine 样式与边界缓存、StyleText 热样式缓存、热长度预解析、flex clamp 缓存、系数/lineHeight 预分类、模糊 shader 惰性化、组目标 FBO 校验去除、批量并行 shader 链接已优化；剩余渲染器 createGLContext 宿主成本与首屏文本测量下限，不再凭体感继续调 GL 状态。
- 部分区域上传、隔帧上传不再是主路径需求；除非直绘在新设备回归失败，不引入额外上传策略。任何时间维度降级仍须独立开关、默认关并附 A/B。

### 3.4 明确不做的（画质红线）

- 降低 pixelRatio / backing 分辨率换帧率：DPR1 曾试，宿主放大后明显发糊，用户判定不可接受，已恢复真实值。任何“先降分辨率”的方案直接否决，除非用户另行批准。

## 4. 基线速查（真机，羊了个羊）

| 场景 | 读数 | 备注 |
| --- | --- | --- |
| 菜单 typora paint（纹理合成历史基线） | 11–17ms/帧 | 几乎全是画布纹理上传（约 15ms）；直绘已删除该成本 |
| 进入牌局首帧 | 历史 480–490ms 毛刺 | 全树布局约 330–390ms + 首次纹理/着色器编译；下一性能项 |
| 点牌分发（探针修复前） | 504–668ms | 3 处新文本探针级联 |
| 点牌分发（探针修复后） | 真机 6–17ms（首击约 40ms） | data URL 绕过 + 关闭 DOM 探针，见第 2 节 |
| 飞行（纹理合成历史基线） | 60→30fps | 整图上传吃满帧预算 |
| 飞行（直绘） | 真机实测明显恢复流畅，截图 HUD 达 60fps | 连续帧间隔分布仍需自动化量具补齐，不把单张截图当最终性能门 |
| 浏览器 mock wx-smoke 稳态帧间隔 | 羊：20/20.1/20.2ms；砖：20/20.1/20.2ms；果：20/20.1/20.2ms（p50/p90/p99） | 两段各 180 帧，间隔 3.5s；最新完整门，不可外推微信设备 |
| 模拟器 HUD layout | **29–66ms**（当前源码本地模拟器包，2026-12-15） | `header.battle-top` 28 节点 / `div.battle-bottom` 60 节点；build 1–2ms，Rust kernel/wasmCall 16–42/32–40ms；详见下方 4.1。该表数据来自独立模拟器包；`minigame-1` 已于 2026-12-16 按用户要求同步到最新 Typora 构建 |

### 4.1 微信开发者工具模拟器实测（2026-12-15，皇战 HUD）

> 日期：2026-12-15。环境：微信开发者工具 3.18.2（2026.12.10）、模拟器 WebGL2、390×844、直绘。项目为本会话独立导入的 `typora/out/wx-sim/clash-royale`（由当前 Typora 源码 `tools/build-wx.mjs clash-royale` 生成；未改 `minigame-1`）；仅在本地实验包的 `game.js` 追加重建 `__typoraLayoutTrace` 每秒输出日志与启用 `__typora_perf`，这些诊断修改不提交仓库。

- **HUD 稳态 trace**：`header.battle-top` 28 节点、4 upserts、reset=false 时 build **1–2ms**、kernel **16–42ms**（其中 wasmCall 16–40ms、jsonEncode/jsonParse 0–1ms）、apply 0–1ms；`div.battle-bottom` 60 节点、14 upserts 时 build **1–2ms**、kernel **32–40ms**；首次 60 节点 reset build 4ms、kernel 40–42ms。
- **帧尖峰**：scoped 布局帧 frameMs **41–83ms**、layoutMs **29–66ms**、collect 2–6ms、draw 5–13ms；可见 `layoutWho=header.battle-top`、`div.battle-bottom`（某一帧两者同排：layout 66ms、frame 83ms），与同事报告 26–70ms 量级一致。
- **切屏**：标题→卡组 scoped frameMs **616ms**（layout 374ms、collect 83ms、draw 100ms；buildWho 含 deck-head n=132）；卡组→对局 full frameMs **241ms**（layout 108ms、collect 27ms、draw 32ms）。同一次会话受模拟器宿主抖动、日志开销影响，不能直接作为真机结论。
- **归因结论**：HUD 尖峰的最大分段是 **Rust 内核几何布局（wasmCall）**，不是 JS `buildRequest`（1–2ms），也不是样式/文本预处理；因此 L2/L3 的 JS 构建、协议、apply 优化对 HUD 尖峰的直接影响有限。`__typora_perf` 里 `gameCb` 仍可出现 556/48/41ms 级别的游戏侧回调，需与 Typora 分账。
- **下一步假设**：先在模拟器同场景验证「避免不必要内核布局」（固定槽/局部子树布局）或「内核侧减少全 scope 几何计算」的单项改动；任何样本都要同时记录 build/kernel/apply 与布局触发来源，不能用渲染/collect 数据代替。
- **Round 5 追加 A/B（基于当前源码）**：宽度变化 `textContent` 替换不再误清祖先计算样式（`__typoraDisableTextReplaceNoInvalidate` 可回退）。同一模拟器包、同一流程：旧 arm 头 HUD 28 节点 upserts **4** / kernel **11–25ms**，新 arm upserts **1** / kernel **13–19ms**；底部 60 节点旧 upserts **14** / kernel **21–26ms**，新 upserts **11** / kernel **24–30ms**；build 均 0–3ms。减少的是 upserts 与计算样式失效，kernel 几何耗时未降（噪声内），与「最大分段在 Rust 几何布局」的归因一致。
- **Round 6 A/B（局部子树布局）**：同一当前源码包、同一导航流程；`__typoraDisableLocalScopedLayout` 切换。禁用局部时 header HUD **28 节点 / 1 upsert / kernel 12–16ms**；启用局部时 **5 节点 / 1 upsert / kernel 0–1ms**（首次 reset 约 1ms）。底栏（`div.battle-bottom` 60 节点 / 11 upserts）仍走外围 scope，kernel **24–30ms**；下一步需在不放松 flex min-width 语义的前提下扩展到固定尺寸的 `.elixir-orb` 等候选。
- **Round 7 A/B（局部子树布局扩展到圣水行）**：`tree.js` 允许 flex column 父级的显式宽度交叉轴候选（`.elixir-row`），仍拒绝 flex row 主轴 min-width:auto 无证明的候选。同一当前包 A/B：禁用局部时 header **28 节点/1 upsert/kernel 10–16ms**、底栏 **60 节点/11 upserts/kernel 21–26ms**；启用局部时 header **5 节点/1 upsert/kernel 0–2ms**、底栏 **16 节点/11 upserts/kernel 1–2ms**（首次底栏局部 reset 16 节点/1 upsert/kernel 1ms）。
- **Round 8（字形实例化批次）**：`src/gl/renderer.js` 对同图集同 tint 的字形 quad 走 WebGL2 实例化单次 draw；微信上下文没有 `drawArraysInstanced`/自有 VAO 时自动保留逐 quad 路径，功能与像素路径不变。Chrome 无图层 200 卡片动画文本 A/B（2s 窗口）：字形 draw call **3700→200**、总 `drawArrays` **19000→15300（-19.4%）**；本轮未在微信模拟器单独采样 glyph 路径，wx-smoke 三款全 PASS。
- **Round 9（隐藏后代不再进增量请求）**：`src/layout/rust-backend.js` delta 请求跳过 `display:none` 后代骨架（保留隐藏根；非增量请求仍发骨架）；`__typoraDisableHiddenSubtreePrune` 可回退。模拟器当前源码节点 A/B：标题→卡组隐藏标题 scope **100→1**、卡组 scope **306→273**；卡组→对局 full body **617→106**；title/deck/battle 可见盒与 `removed`（85）语义不变。模拟器帧时间被宿主负载漂移主导（enabled 两次标题→卡组 602/763ms，disabled 389ms），本轮只记录确定性节点下降；剩余切屏瓶颈是可见卡组 273 节点的首次 build/kernel 与新屏首帧绘制。
- **Round 10（输入命中热路径）**：`painted` 单次样式查表、`hitTest` 去掉重复 display/visibility 查询、`onTouchMove` 复用单次命中同时给 hover 与 pointermove；微信触摸同样走该路径（`__typoraDisableInputFastPath` 回退、`__typoraInputProbe` 计数）。浏览器 stress 页 pointermove A/B：2→1 hitTest/事件，322→161 访问节点/事件，400 事件耗时约 194→91ms。本轮未单独在微信模拟器做触摸 A/B，wx-smoke 三款 PASS。
- **Round 11（粗指针移动零命中）**：`coarsePointer`（wx 恒为 true，浏览器触摸设备为 matchMedia coarse/hover:none）下 `onTouchMove` 跳过 hover 命中并清空既有 hover；拖动时 `pressed` 已知，不再为 pointermove 反复重走整棵树。`__typoraDisableCoarseHoverSkip` 回退、`__typoraForceCoarsePointer` 诊断。强制粗指针 stress A/B（pointerdown 建立 pressed 后 400 次 pointermove）：legacy 89–106.7ms / 1 hitTest/事件 / 163 节点/事件；新路径 1.7–2.2ms / 0 hitTest。桌面鼠标（pointerCoarse=false）行为不变。
- **Round 12（每帧脏检查 O(1)）**：`compat/src/ui/painter.js` `isDirty` 直接读布局根聚合标记，避免每帧全树递归；`__typoraDisableFastIsDirty` 回退旧递归。1093 节点干净树 50k 次调用：legacy 1183.9–1361.9ms → fast 0.25–2.83ms；皇战卡组强制刷新 A/B dirtyMs 中位 0.8–1.0 → 0.0ms。本轮未在微信模拟器单独采样该指标；wx-smoke 三款 PASS。
- **Round 13（事件派发快路径）**：普通合成事件直接字段赋值；`dispatchEvent` 跳过无监听/无 `on*` 祖先的 currentTarget 设置与空数组复制；开关 `__typoraDisableDispatchFastPath`。20 层祖先链 + 根监听 20k 次冒泡派发：196–212ms → 49–56ms；微信/浏览器的触摸转 pointer 同样走该派发路径，本轮未在模拟器单独采样，wx-smoke 三款 PASS。
- **Round 14（场景脏帧绘制源集合）**：`tree.js` 维护本帧源集合并由 boot 传给 scene；scene 对已有 item 的源直接处理，跳过全树 `_paintSource` 扫描，新节点/空列表回退旧扫描；`__typoraPaintSourceProbe` 计数、`__typoraDisablePaintSourceList` 回退；`tools/build-game.mjs` 与 bundle 导出补齐。皇战 battle A/B：5s 窗口扫描节点 140,896–152,847 → 0（tracked 245–246 帧、约 10 源/帧），collectMs 各窗口 1.0/1.0/1.6 → 0.7/0.8/0.6ms；wx 共用该路径，本轮未在模拟器单独采样，wx-smoke 三款 PASS。
- **Round 15（源集合清除脏标记）**：`clearDirtyNodes` 只清源与其祖先链；removeChild 纯聚合脏登记 `DIRTY_AGGREGATE_ROOTS`；boot→scene `clearDirty` 回调，空源列表回退全树清理；`__typoraDirtyClearProbe` / `__typoraDisableTrackedDirtyClear`。皇战 battle A/B：legacy 每个 5s 窗口 163–250 次全树清理、25.1–38.5 万节点清理，fast 0 次全树清理、241–251 tracked 帧。wx 共用该路径，本轮未在模拟器单独采样，wx-smoke 三款 PASS。
- **Round 16（背景图 dirty 扫描走源集合）**：`peekPaintSources` 供 boot 在 layout 前传给 `backgroundImages.scanDirty`；root 是源时仍整树重扫（var 背景语义），否则只处理源列表已挂载元素；`__typoraBackgroundScanProbe` / `__typoraDisableBackgroundSourceScan`。皇战 battle 5s 窗口 A/B：legacy 118–251 次全树扫描、18.2–38.7 万节点；fast 0 全树节点、236–250 次源扫描（2,371–2,512 源节点），root 整树重扫 0 次；scanMs 0.4/0.3/0.1 → 0/0/0。wx 共用该路径，本轮未在模拟器单独采样，wx-smoke 三款 PASS。
- **Round 17（布局后清源走源列表）**：`clearLayoutSources(node, sources)` 传入源列表时只清这些源的 dirty.layout，legacy 递归回退；boot 在 runPendingLayout 末尾用 peekPaintSources 传入；`__typoraLayoutClearProbe` / `__typoraDisableLayoutSourceClear`。桌面皇战标题→卡组→对局 6s A/B：legacy 整树递归 28,836 节点访问；fast 17 次 sourceCalls/2,496 源、fullCalls/fullNodes 0。wx 共用该路径，本轮未在模拟器单独采样，wx-smoke 三款 PASS。
- **Round 18（文字测量 normal/显式行高探针合并）**：`measure.js` 同一 wrapper/文本节点顺序量 normal 与显式 line-height，旧双 wrapper 保留回退；无 DOM 小游戏早退避免额外 key 开销；`__typoraDisableCombinedMeasureProbe` / `__typoraMeasureProbe`。桌面皇战标题→卡组 A/B：probeWrappers 164 → 82；clickToDeck 中位 279 → 265ms，sumBuild 在宿主噪声内。wx 共用该路径；完整门 `full-2026-12-15T13-05-48-498Z.json` 26/26（494.0s），三款 wx-smoke PASS。

- **Round 19（动态样式布局属性分类补全）**：`tree.js` `LAYOUT_PROPS` 补齐字体/度量、flex/grid、盒模型/列/表格/边框等真实布局属性；`Style.removeProperty` 与 `removeAttribute` 失效分类对齐 setter；4 个单测覆盖（unit 138/138）；`__typoraDisableLayoutPropClassification` 保留旧行为回退。皇战标题→卡组→对局+4s A/B：新旧分类 layouts 完全一致（1/1/6），无新增布局触发。wx 共用该分类表，本轮未在模拟器单独采样；完整门 `full-2026-12-15T14-05-02-472Z.json` 26/26（486.1s），三款 wx-smoke PASS。

- **Round 20（启动期 shader 提前 kick / renderer 延迟创建，G1 第一阶段）**：`renderer.js` 拆分 kick/wait 并按 gl 缓存 eager program 批次；`createDeferredRectRenderer` 首次访问才建真实 renderer；boot 在 createGLContext 后尽早 kick，仅 KHR_parallel_shader_compile 可用时启用；`__typoraShaderProbe` / `__typoraDisableDeferredRenderer`。fresh Chrome A/B：程序等待 70–78ms → ensure 剩余 47–48ms（中间 246–277ms 其余启动工作，kick 提交 <1ms），约 25ms 等待被隐藏；总首帧无明确净收益。wx 共用该路径；真机 KHR 扩展支持与后台编译行为本轮未取样，缺失时回退旧同步路径；三款 wx-smoke PASS。

- **Round 21（kick 后 gl.flush 让后台编译真正推进）**：`kickRendererPrograms` 在 link 后调用 `gl.flush()`（只提交、不等待）；fresh Chrome A/B 中 ensure 剩余等待由上一轮 47–48ms 降到 4.2/2.7ms，kick 与 ensure 间有 383–565ms 其他启动工作；首帧总时刻仍受宿主负载噪声影响，不宣称总启动时延下降。wx 共用该路径：真机若有 KHR_parallel_shader_compile，flush 后驱动可能后台编译；缺失时仍回退旧同步路径，本轮未在模拟器/真机单独采样。完整门 `full-2026-12-15T14-34-32-983Z.json` 26/26（646.2s），三款 wx-smoke PASS。

- **Round 22（布局源发现走帧级源集合）**：`layoutPlan` 遍历 `PAINT_SOURCES` 而非整树 DFS，保留 ancestor-source 剪枝；`__typoraLayoutPlanProbe` / `__typoraDisableSourceLayoutPlan`。皇战标题→卡组→对局+6s A/B：legacy 约 995–1,092 节点/plan（合计 1.7–2.4 万节点）/0.34–0.38ms/plan；fast 0 节点扫描，约 85–90 源检查/plan（合计 1,440–1,445）/0.16–0.19ms/plan。wx 共用该路径，本轮未在模拟器单独采样；完整门 `full-2026-12-15T14-49-22-952Z.json` 26/26（772.3s），三款 wx-smoke PASS。改共享代码（measure/boot/scene/canvas/平台层）后：模拟器全流程截图 + 控制台零错误、`wx-smoke` 三款、`npm test`、conformance + pixel-probes、page-diff 两尺寸；涉及直绘/上传路径的还必须真机逐项回归图标、渲染顺序、点击跟手、飞行帧率——模拟器全绿不构成真机通过（4.14 已两次回退）。

- **Round 23（无副作用点击复用 hover 命中）**：`tree.js` 新增 `MUTATION_EPOCH`，`events.js` 在 pointerup/click 期间无树变更且无待排 layout 时复用 pointerup 命中，省一次 flushLayout+hitTest；开关 `__typoraDisableRefreshHoverFastPath`。皇战页注入无副作用按钮 A/B：legacy 每次点击 3 次 hitTest，fast 2 次，click handler 均触发；有 DOM 改动的点击仍走旧刷新路径。wx 共用该输入路径，真机触摸/原生 hover 语义未单独采样；完整门 `full-2026-12-15T15-09-15-562Z.json` 26/26（731.3s），三款 wx-smoke PASS。

- **Round 24（简单选择器结果缓存）**：`tree.js` 缓存 tag/#id/.class + 后代/子组合器查询结果，按 scope 存储、class/id/结构/伪元素变化失效；开关 `__typoraDisableSimpleSelectorCache`，探针 `__typoraQueryProbe`。皇战 battle 5s A/B（每臂 1757 次查询）：legacy scanNodes 2,705,780；fast cacheHits 1708、cacheMisses 49、scanNodes 75,460（−97.2%）。wx 游戏脚本使用同一 DOM shim/查询路径，本轮未在模拟器单独采样；完整门 `full-2026-12-15T15-27-54-565Z.json` 26/26（608.6s），三款 wx-smoke PASS。
- **2026-12-16（minigame-1 最新包）**：仅替换 `shared/typora.js` 与 `layout_kernel.wasm.br`，模拟器刷新后 lobby → 皇室战争标题 → 卡组 → 对战正常，console error grep 为空；仅验证这一条模拟器路径，未做真机/全矩阵。详见 `MINIGAME-1-SYNC.md`。

### 大量 UI 同屏动画（2026-12-15 开工）

浏览器专项基线已建（`tools/stress-check.mjs --anim-all`）：n=300、全卡片 1.2s transform+color CSS 动画时，Typora 在 Chrome headless/SwiftShader 下 frame p99 80.1ms（原版 20.2ms）。该场景尚未加入 `wx-smoke` 包级门；真机动画矩阵仍待补，不能把浏览器基线外推为微信设备结论。

2026-12-15 第 1 轮已落地动画 overlay 渲染样式快路径（compat/boot 共享，详见 `docs/PERFORMANCE.md`）；第 2 轮落地纯平移阴影缓存复用与支撑集 scissor 清理（`src/gl/renderer.js`）。两轮 wx-smoke 三款均 PASS，但微信侧尚未单独采集这两项优化的动画收益。

2026-12-15 新总周期第 1 轮新增渐变解析缓存与 uniform scratch 复用（src/gl/renderer.js，共享渲染器）；三款 wx-smoke 仍 PASS，微信真机侧未单独测该快路径收益。

## 5. 性能改动的验证门

- 改共享代码（measure/boot/scene/canvas/平台层）后：模拟器全流程截图 + 控制台零错误、`wx-smoke` 三款、`npm test`、conformance + pixel-probes、page-diff 两尺寸；涉及直绘/上传路径的还必须真机回归图标、渲染顺序、点击跟手与飞行帧率——模拟器全绿不构成真机通过（记录见 `WX-MINIGAME.md` 4.14）。
- 提交纪律：`[typora-diag-*]` 临时诊断全部撤除后才可提交；真机贴回的日志只认过滤后的分段行，宿主噪音（`baseOperateWXData` 等）不要贴、不要据此下结论。
