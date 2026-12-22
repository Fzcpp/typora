# Typora 渲染性能持续优化目标（2026-12-16 更新）

## 当前目标与最新实测坐标（2026-12-23 最新，优先于下文旧周期目标）

> **口径声明**：本节与根仓 `docs/ARCHITECTURE-AND-VISION.md`（**权威版 v2**，单一事实源）对齐。下方 §0 / §0.1 / §0.2 / §4 / §6 中 **2026-12-22 之前的旧周期目标、26/26 完整门、SDF 混合生产化等表述均为对应 commit 的历史留档**，不再作为当前达标判据（SDF 已于 `d4c580b` 彻底删除）。

### 当前目标（50 / 33 / 16.7ms 与不可让渡边界）

| 口径 | 当前目标（未达不宣布完成） | 当前进度（持锁正式计时口径） |
|---|---|---|
| **冷首切峰值帧**（标题→卡组 / 卡组→对战） | **≤ 50 ms**（同窗多轮中位） | `d360c19` off 当前 **123.3 / 61.9 ms**（批二 v1 on 冷首切回退至 169.1 / 99.6ms，默认 off；v2 PR #213 已合入 147f2f9（仍默认 off，正式 A/B 复测中）） |
| **稳态回切峰值帧**（菜单切屏） | **≤ 33 ms** | 批二 v1 on：稳对战 **31.1 ms（已达标）**；稳卡组 **45.0 ms（−52.6%，推进中）**；`d360c19` off 为 94.9 / 42.75 ms |
| **单帧预算**（切屏相关绘制帧） | **无单帧 > 16.7 ms** | 由 Phase 2 分片调度（6ms 软 / 8ms 硬预算 + 双缓冲原子切换，路线 D）与路线 A/B/C 减量协同推进；分片不单独等于 ≤50ms 冷首切总时延 |
| 正式性能门（归一化主判定） | `deck ≤10、battle ≤4、elixir ≤0.5、timer 0.3`；`p99 idle ≤8.0、active ≤16.7`；**模板命中仅观察** | `d4c580b` 现 **3 PASS / 2 FAIL**：`timer` 0.37–0.40（门 0.3）FAIL、`elixir` 0.75–0.79（门 0.5）FAIL（与菜单切屏属不同工作面） |
| 判定与预算硬门 | 判定集 192/192、runtime 双口径 192/192；`inkMassMax=0.15` 与硬计数 `213/201/361/421` 不动；预热 763/763、5000/2500/1200ms 预算与 1536/50MiB 顶不动 | golden 只能由原版 Chrome 生成；改级联须用新鲜 `typora-compat.js`（见下） |
| 开发期 Editor 烘焙 | 9 项完美硬门（正确性零退化、零错用旧表、Editor 零进包、不改游戏源码、包体积与内存受控、预热/切屏收益可测、跨平台兼容） | 见根仓 `EDITOR-PREBAKE-ROADMAP.md`（PREBAKE-0 摸底完成部分回填，B1 为首优先，B4 已实测否决关闭） |

硬边界（优先级高于性能数字）：不改游戏源码（`games/*` 只读，全站接入仅 `lowpoly.json` typora 标记走 PR）；不降画质（DPR 降清/放宽容差换性能一律否决，字形仅位图路径）；缓存/增量与 Full oracle **逐 bit** 一致，不用容差掩盖回归。

### 最新实测坐标表（菜单切屏峰值帧 `frameMs` 中位，390×844，持锁 `chrome.lock`）

| 基线 / 配置 | 冷首切卡组 | 冷首切对战 | 稳态卡组 | 稳态对战 | 备注 |
|---|---:|---:|---:|---:|---|
| `57d5baf` | 135.6 ms | 69.5 ms | 121.0 ms | 71.3 ms | 早期持锁基线（含 observer 溢出与全树背景扫描） |
| `48bcfdc` off（P0 + #204/#205） | 133.4 ms | 64.1 ms | 108.4 ms | 45.75 ms | scanMs 17.5→0.1–0.4ms；稳对战 −35.8%（post 探针漂移 windowValid=false，配对方向一致） |
| `d360c19` off（含批一 #211） | 123.3 ms | 61.9 ms | 94.9 ms | 42.75 ms | 与下行同 HEAD 同窗 |
| `d360c19` 批二 v1 on | 169.1 ms（冷回退） | 99.6 ms（冷回退） | **45.0 ms（−52.6%）** | **31.1 ms（达 ≤33ms）** | **20/20 逐 bit PASS、763/763 PASS、off 零缓存 PASS**；默认仍 off |

已合入收益与内核/prep 事实：
- **#204**（`cd3c7c8`）稳态编码 14.2→0.3ms（175.7KB→19.7KB）；**#205**（`356d0c9`）scanMs 17.5→0.1–0.4ms；**P0 #206/#207/#208/#209** 完成 DPR 端到端、compat 文本缓存版本化与 fonts-pending/cursor 取消；**批一 #211**（`c718dc6`，开关 `__typoraDisableTextBatchMetaCache`）prep 等价提速。
- 内核 `wasmMs` 仅 **1.4–6.5ms 非瓶颈**；`prepMs` 大头为**级联 ~24–29ms（42.5–45%）**与 **text-batch 规范化拼键 ~22ms（35–40%）**，`compactStyle` 仅 ~5ms。
- **PR #210 子树盒恢复路线已否决关闭**；现行路线为 **批二快照 v2（PR #213 已合入 147f2f9（仍默认 off，正式 A/B 复测中）：二次准入+键轻量化+候选级 childPos）+ 开发期 Editor 烘焙（B1–B5）+ draw/collect 治理（路线 C）+ Phase 2 分片双缓冲（路线 D）**。

### 权威文档指针（先读顺序）

1. **根仓 `docs/ARCHITECTURE-AND-VISION.md`**（路径 `D:/Projects2027/lowpoly-game/docs/ARCHITECTURE-AND-VISION.md`，权威版 **v2**，2026-12-23）：愿景、硬边界、五层管线、实测账本、路线 A/B/C/D 与已否决清单、达标线与发布/部署状态——**引擎性能达标与架构的单一事实源**。
2. **根仓 `docs/EDITOR-PREBAKE-ROADMAP.md`**（路径 `D:/Projects2027/lowpoly-game/docs/EDITOR-PREBAKE-ROADMAP.md`）：开发期 Editor 烘焙（Prebake / Asset Cooking）专项权威文档——B1–B5 范围（B4 已否决）、9 项完美验收硬门、进包/不进包白名单、版本与回退契约、PREBAKE-0..3 里程碑。
3. 本仓 `PERFORMANCE.md` 文首 **「当前架构与性能口径（2026-12-23 最新，优先读）」**：完整开关清单、prep 分段与 A/B 表。

> **测试工具链提醒**：`template-gate.mjs` **不重打 `typora-compat.js`**（只重打 `typora-runtime.js`），`boot.js` 优先加载 compat bundle——**凡改 `compat/src/ui/tree.js` 级联或解析器，必须用新鲜 compat bundle（route 拦截或重打夹具并核 sha256）验证**；而 `runtime-layout.mjs` 主样式走 Chrome 原生 `getComputedStyle` 不经 `tree.js`，不能用来证明级联改动生效。另外当前根仓 typora **gitlink 仍 `57d5baf` 未 bump**，微信 **`minigame-1` 仍 `730166c`**，均未包含本页主线收益。

---

（以下为 2026-12-16 起各旧周期原始目标与执行日志，作为历史留档保留，不再单独代表当前目标口径。）


> 用法：把本文件作为持续自主优化任务的唯一目标文档；每轮严格按第 5 节循环，并按第 8 节汇报。最新交接记录见 `docs/PERF-HANDOFF-2026-12-15.md`；文档地图与当前快照见 [README.md](README.md)，九份报告的逐项状态见 [ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)。

## 0. 当前状态（2026-12-16）

- **最新完整门**：`verify-output/performance/full-2026-12-15T15-27-54-565Z.json` — **26/26**（608.6s）。unit **140/140**、runtime layout **136/136**、conformance **136/136**、pixel probes **69/69**、layer 0 差异、page-diff 羊了个羊 **0.29%/0.26%**、stress p99 约 20.1–20.5ms 且无 >25ms 间隔、三款 wx-smoke PASS（羊/砖/果 transition p99 140/320/280ms，steady p99 20.2/20.2/20.2ms）。
- **皇战六轮 A/B（390×844，固定 seed 1592594996，Chrome headless/SwiftShader）**：最新报告 `clash-frame-2026-12-15T15-33-01-753Z.json`，frame 中位 **3.7→2.3ms**、frame p99 **6.6→5.3ms**、collect 中位 **2.3→1.0ms**；读数以同报告 A/B 为准。
- **brick-breaker 启动拆解（浏览器 mock wx trace；基线 `wx-brick-breaker-2026-12-14T18-42-02-484Z.json`）**：
  - 首屏同步布局（约 324 节点）：当前 build 约 **105–121ms**（其中 `measure` 约 100–118ms）、kernel 约 **23–27ms**（调度波动可到 ~32ms）、apply 1–3ms；`containerMs` 14–18ms→**0**（调度波动明显，需多次复测）。
  - 首帧 forced full layout（343 节点）：build 1–3ms、kernel 5–7ms、apply 1–2ms；delta upserts 343→**10**。
  - 加载页 3s 摘除（330 节点）：trace 合计约 **46→7–8ms**（build 1–2ms、kernel 5–6ms、container 0），upserts 330→**6**。
  - 浏览器 mock/SwiftShader 一次性宿主成本：`createGLContext` 约 195–376ms 仍为宿主成本；第 10 轮已去除首个组目标 `checkFramebufferStatus` 约 278–333ms 的停顿；第 11 轮批量并行 shader link 把启动期 GL 慢调用（≥5ms）从 130–153ms 降到 23ms，首帧 draw 最新 trace 约 38ms。游戏回调曾出现一次 `gameCb=47ms`。
- **已落地**：直绘 P0（深度/剔除初值、VAO null 索引恢复）、viewport-resolved scene style cache、局部 layout/collect、容器登记按需、boot 空白文本延后解析、结构/样式失效收敛、字体度量缓存、Rust session/样式/长度/热样式/热长度缓存、渲染器模糊 shader 惰性化、组目标 FBO 校验去除、批量并行 shader 链接、验证管线（verify-performance、wx-smoke 双窗口 trace 等）。详见 `docs/PERFORMANCE.md` 与 `docs/WX-PERFORMANCE.md`。
- **第 1 轮（2026-12-15）**：CSS 右端复合选择器规则索引落地（brick 启动 profile：matches 自身 ~35→14ms、resolveComputedStyle 自身 ~21→17ms）。核实文本测量下限：brick 首屏约 103 次唯一 (font,text) 未命中≈100ms，由 headless Chrome 首次字形整形主导；按字体分画布池实测无净收益并已回退。完整门 26/26 通过。
- **第 2 轮（2026-12-15）**：Rust session 热路径落地（preorder Vec、原位 upsert、reset preorder 快速接管、借用 `&str` 的 children/path_index；WASM SHA-256 `5a6cba73…`）。`layout-replay` 20 payloads×200 轮 `outputEquivalent=true`：60-node p50 6.527→5.902ms、pooled mean 5.092→4.513ms、reset payload 0 2.717→1.607ms。brick trace 首屏 kernel 25–28ms、加载页摘除 7–8ms、后续 full-tree kernel 5–7ms。完整门 26/26 通过。
- **第 3 轮（2026-12-15）**：Rust Engine 样式热字段缓存落地（每节点 display/position/非 em fontSize 与 display_none/out_of_flow/flex/grid 布尔标志只解析一次；WASM SHA-256 `50393d19…`）。原生 bench payload9 run 20.045→16.045ms、payload19 4.459→3.781ms；`layout-replay` 对第 2 轮 wasm `outputEquivalent=true`：60-node p50 6.094→4.986ms（−18.2%）、p99 6.833→5.745ms，pooled p90 19.014→15.546ms、p99 27.111→22.677ms。完整门 26/26 通过。
- **第 4 轮（2026-12-15）**：`style.rs` 整数 px 快速解析 + Engine margin/padding/border 三组长度缓存落地（60 处调用改 Engine 方法；WASM SHA-256 `105a85af…`）。`layout-replay` 对第 3 轮 wasm `outputEquivalent=true`：60-node p50 5.034→3.601ms（−28.5%）、p90 5.234→3.768ms、p99 5.489→4.165ms；pooled p90 15.596→11.422ms、p99 22.714→17.308ms。brick trace 首屏 kernel 最新单次 24ms、后续 full-tree kernel 6–7ms。完整门 26/26 通过。
- **第 5 轮（2026-12-15）**：渲染器模糊 shader 惰性化落地（`src/gl/renderer.js`：BACKDROP_FRAGMENT/BOX_FRAGMENT program 拆开各自首次使用时链接，uniform/attr 位置首次缓存）。brick 标题页启动期 program link 总计约 **126→116ms**（backdrop 约 12ms 不再编译；box 在首帧按需创建）。完整门 26/26 通过（conformance 缓存因渲染源码变更全量失效，耗时 566.3s）。
- **第 6 轮（2026-12-15）**：Rust `StyleText` 每节点热样式原文缓存落地（`layout.rs` 38 热键一次预取，payload9 约 9.5 万次 text_of → 约 1.16 万次预取；WASM SHA-256 `e1d51fe1…`）。`layout-replay` 对前一轮 wasm `outputEquivalent=true`：60-node p50 3.397→2.784ms（−18.0%）、p99 3.713→3.001ms，pooled p90 10.624→8.630ms、p99 16.145→13.659ms。brick trace 首屏 kernel 23ms、后续 full-tree 5ms。完整门 26/26 通过。
- **第 7 轮（2026-12-15）**：Rust 热长度预解析落地（`StyleLengths` 19 键一次解析，%/em 动态 fallback；WASM SHA-256 `0e96faf0…`）。`layout-replay` 对第 6 轮 wasm `outputEquivalent=true`：60-node p50 2.800→2.559ms（−8.6%）、p99 3.289→3.049ms，pooled p90 8.667→8.130ms、p99 13.768→12.948ms。完整门 26/26 通过。
- **第 8 轮（2026-12-15）**：Rust flex 主轴 `clamp_main_size` 改走 Engine 缓存，marginTop/Bottom 与 gridAuto*/gridTemplateAreas 补键预取落地（WASM SHA-256 `3d53423e…`）。`layout-replay` 对第 7 轮 wasm `outputEquivalent=true`：60-node p50 2.563→2.463ms（−3.9%）、p90 2.830→2.670ms、p99 3.988→3.713ms；pooled p90 8.089→7.808ms、p99 13.341→12.802ms。完整门 26/26 通过。
- **第 9 轮（2026-12-15）**：Rust CachedLength 增加 Percent/Em/Rem 系数缓存与 lineHeight 预分类（WASM SHA-256 `47669540…`）。`layout-replay` 对第 8 轮 wasm `outputEquivalent=true`：60-node p50 2.509→2.448ms（−2.4%）、p90 2.673→2.624ms、p99 2.982→3.014ms，pooled p90 7.896→7.670ms、p99 12.772→12.423ms。内核收益已递减；渲染器启动慢点定位为首个组目标的 checkFramebufferStatus 停顿（.crt/.shell 都触发组），下轮转渲染器启动安全优化。完整门 26/26 通过。
- **第 10 轮（2026-12-15）**：渲染器组目标 FBO 校验去除（`makeTarget(validate=false)` 用于组目标，启动目标继续校验；MSAA/单采样由同格式主目标的有效性保证）。brick 浏览器 mock 慢 GL 调用（≥5ms）合计 395–467ms→130–153ms，`checkFramebufferStatus` 278–333ms 停顿消失；完整门 26/26 通过（conformance 缓存因渲染源码变更全量失效，562.7s）。下一目标：评估 `KHR_parallel_shader_compile` 异步编译与首次使用等待。
- **第 11 轮（2026-12-15）**：渲染器批量并行 shader 链接落地（7 个常用 program 一起 link，`KHR_parallel_shader_compile` + `COMPLETION_STATUS_KHR` 等待，无扩展回退同步；`shaderCache` 与失败诊断保留）。fresh Chrome 真实 shader 微基准同步 140.5/183.4/140.4ms，批量并行 59.4/66.7/55.2ms；应用内 ≥5ms GL 慢调用合计 130–153ms→23ms；完整门 26/26 通过（588.9s）。剩余主要是 createGLContext 宿主成本与首屏文本测量下限。
- **第 12 轮（2026-12-15）**：终局核对：最新完整门 `full-2026-12-14T21-32-17-694Z.json` 26/26；皇战 optimized 1080 帧稳态无 >40ms，分段 collect p99 1.8ms、draw p99 3.0ms、layout p99 4.6ms；未达到“稳态最大分段 ≤ 帧预算 10%”（60Hz 16.7ms 的 10%=1.67ms），目标保持 active，不标记 complete。仅测试启动期未用离屏目标惰性化（GL 慢调用 23→19ms，但 boot 中位 1062→1081ms，无净收益），已回退，未提交代码。
- **微信侧**：WechatIDE CLI 已授权登录（`versionRelation=equal`、`loginExpired=false`）；`minigame-1` 此前为旧包，已在模拟器完成 lobby→羊了个羊→教程确认→点亮牌主路径截图/控制台/pixel 取证（无 error，卡槽计数 0/7→1/7；旧包卡槽图标未显示待复核）。**2026-12-16 用户明确要求后已同步到最新 Typora 构建**：Typora `7b29000` 源码、kernel SHA-256 `47669540…`、186 个生成文件与 `out/wx-collection` 逐字节一致；模拟器 lobby→皇室战争标题→卡组→对战正常、error 日志为空。旧包卡槽图标问题未在本次复核，仍待验证。浏览器 mock、模拟器、真机三层结论不可互相替代。
- **本周期收尾状态（2026-12-16，Round 24/24）**：Phase 1 九份报告目标仍未全部完成。已完成到 Round 24（选择器缓存）；剩余大项与报告对照见 [ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)，下一周期优先级见 §4/§6。不要再把“硬门全绿”等同于目标 complete。
- **提交状态**：远程 `Fzcpp/typora` main 已含旧周期第 1–11 轮代码提交（至 `543a96f`）、终局文档 `c42d023`、动画目标开工提交 `5074167` 与动画周期第 1 轮 `0c90cb3`；根仓 gitlink 已推 `72da80c`。之后日常迭代只提交/推送 typora 子仓库，**不自动 bump 根仓 gitlink**（发布节点由用户点名）。

## 0.1 新周期目标：大量 UI 同屏动画（2026-12-15 开工）

- **目标**：在保持 DOM/CSS 兼容、像素门和画质硬约束下，把大量 UI 同屏动画的每帧成本从“随节点数线性增长的逐图元绘制”压到以合批、实际变化节点和 GPU 填充为主；优先顺序：保留式渲染命令/2D 合批 → transform/opacity 动画快路径（绕过级联/布局/全树收集）→ 字形/图集缓存 → opacity 组/遮罩/阴影 → 有布局属性动画需要时的跨布局布局缓存。
- **专项基线（2026-12-15，n=300，1440×900，Chrome headless/SwiftShader，`--anim-all` 全卡片 1.2s transform+color CSS 动画）**：Typora frame p50/p90/p99/max **40.1/60.1/80.1/119.8ms**、rAF 回调 p50/p90 **48/60.5ms**；原版 Chrome p50/p99 **20/20.2ms**、回调 0.1–0.2ms；items 75、paints +183/帧、layouts +0。无文字同场景仍为 40.1/100ms（主因不是文字颜色重栅格）；静态文字同规模为 20/20.1ms（通过）；既有压力门（n=400、8 张动画卡片）p99 20.1ms PASS。
- **第 1 轮（2026-12-15，动画周期）**：CDP/`lastFrame` 归因：300 卡片动画下 collectMs 约 22–35ms、样式缓存约 1.8 万 miss/s、drawMs 6–10ms，collect 主要成本是动画节点每帧反复展开整份样式并执行 viewport/css 转换。实现动画 overlay 渲染样式快路径（`baseLayoutStyleOf` + `sceneRenderStyleOf` + scene 注入，复杂键/currentColor 回退旧路径），同页 A/B 90 帧窗口 collect p50 **35.0→5.3 / 40.3→8.5ms**、frame p50 **50.2→33.4 / 57.8→51.9ms**、样式 miss **59,055 / 59,690→0**；300 个节点快/慢样式 JSON 采样全等。完整门 `full-2026-12-15T06-36-39-434Z.json` **26/26**（400.9s；首次完整门在 Clash 六轮 A/B 出现 timer 宽度/布局 trace 计数时序性误报，单独六轮与次轮完整门均 PASS；记录为测试时序脆弱项）。
- **第 2 轮（2026-12-15，动画周期）**：`src/gl/renderer.js` 实现纯平移阴影缓存复用（T/F 双键、基准平移位移贴图、未裁剪才缓存；非平移/裁剪边界保留完整矩阵路径）与 miss 支撑集 scissor clear，纹理过滤改 LINEAR；同页 A/B frame p50 23.2→35.7 / 32.2→45.3ms（translate-cache vs full-matrix）、draw p50 12.9→25.6 / 20.0→32.3ms、gpu p50 20.1→30.3 / 26.6→38.3ms。另修复 Clash 六轮 A/B 的 wall-clock 计时相位误报（动态文本宽度归一化 + 唯一布局快照集合比较），完整门 `full-2026-12-15T07-21-32-464Z.json` **26/26**（457.0s）。下一轮转动画绘制合批与保留式命令列表。
- **下一轮第一步**：阴影平移复用后，动画场景剩余成本主要在逐图元 draw/uniform 与动态文本/组；下一步实现保留式渲染命令 + 2D 合批（纯色/圆角/文本/图片 quad 优先），同时保持静态层缓存与像素等价；不降画质、不改游戏源码。
- **第 3 轮（2026-12-16，独立工作树 `typora-perf` / 分支 `perf/engine-perf-20261216`）**：`src/gl/renderer.js` 落地字形裁剪链复用（`__typoraDisableGlyphClipReuse`）与视口边缘平移阴影本地完整缓存（`__typoraDisableShadowLocalCapture`），修复「每项重复 setClip」和「被视口裁切的动画卡片阴影每帧重跑 6 趟模糊」两个热路径缺口。300 卡片 `anim-all+text` 每帧 GL 调用从 `clear 99.5 / useProgram 420 / drawArrays 385 / bindFramebuffer 332.5 / uniform 4049` 降到 `44 / 221 / 186 / 148 / 2692`；`stress-check --count 300 --anim-all --text --rounds 1` Typora frame p99 **20.1ms**、>30ms 0/180、回调 p50/p90 **10.7/12.5ms**，PASS（原版 p99 39.9ms；修改前本机三轮基线 p99 60ms、回调 21.8/30.4ms、FAIL）。rebase 到 `3c33dce` 后完整门 `full-2026-12-16T08-17-17-128Z.json` **27/27（735.2s）**：unit 182/182、runtime 141/141、conformance 141/141（含 elixir-bar-charge）、pixel probes 69/69、layer 0、page-diff 羊 0.38%/0.32%、皇战六轮 A/B（collect 8.1→4.0ms、frame 10.8→6.9ms、frame p99 34.8→24.8ms）、三款 wx-smoke（steady p99 20.1/20.2/20.2ms）与其余专项门全部 PASS；三轮 `anim-all` 压力门 PASS（`out/stress-post3.json`：typora p99 40.1ms ≤ 48.11ms、>30ms 34/540，原版 p99 40.1ms；相对修改前三轮 p99 60ms/>30ms 197/540 改善，但 p99 仍与本机原版持平）。模拟器/真机/九款全矩阵未在本分支复验。第 3 轮后续可继续：裁剪遮罩跨项/跨帧缓存、opacity 组合并、backdrop 跨帧缓存、保留式命令/通用合批，以及文本度量烘焙/预取与场景/内核增量（完整分析见 [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md)）。
- **第 4 轮 / T13（2026-12-16，独立工作树 `typora-perf` / 分支 `perf/next-round-20261216`，基于 `dccb58d`）**：现场 profile（皇战对战 390×844，warmup 4.5s，180 帧）发现稳态 `collectMs` 中位 2.0ms 占 `frameMs` 均值 3.61ms 的 57%，且 175/180 帧无布局——成本来自游戏 `updateHud()` 每帧无条件写 10 段 `--p`（9 段值不变）与 `Style` Proxy setter 缺同值空操作。`compat/src/ui/tree.js` Style setter 对「同键同原始值 + 非 `TRANSITION_ANIMATABLE` 键 + 非 `_bootRuleKeys` 键」的写入直接返回（回退开关 `__typoraDisableStyleNoopSkip`），`_inlineBackground` 提前更新保持旧语义；新增 `compat/test/style-noop-skip.test.js` 6 条，`npm test` **205/205**。交替臂 A/B（同 seed，180 帧 × 3 对，旧臂开关回退）：`collectMs` 中位 **2.1→0.7ms**（均值 2.18–2.36→0.74–0.80ms）、`frameMs` 中位 **3.9→1.9ms**（均值 4.08–4.37→2.17–2.32ms）、`drawMs` 中位 1.6→1.0ms、`liveCount` 20→2、静态段 32→14；frame p99 两臂 ~10–12ms 持平（每秒 scoped layout 帧主导）。门禁：`dynamic-render-check` 21/21、`dynamic-input-check` 7/7、`dynamic-layout-check` 29/29；完整门 `full-2026-12-16T12-11-37-753Z.json` **27/27（613.1s）**（unit 205/205、runtime 143/143、conformance 143/143、pixel probes 69/69、layer 0、page-diff 羊 0.38%/0.31%、皇战六轮 A/B collect 1.1→0.7ms / frame 2.4→1.9ms / p99 19.6→11.7ms、stress n=400 2 轮 PASS、三款 wx-smoke PASS、其余专项门全 PASS）。未验证：微信模拟器/真机、九款全矩阵、iOS JSVM。下一假设：scoped 布局帧的 `recollectScopes` 仍 refreshItem 未变 item 并丢弃其静态段（runBuilds 3 / buildRun ~3.8ms），可局部保留以压 frame p99。

## 0.2 新总目标：九份同事分析报告全部实施（2026-12-15 起）

- **工作清单来源**：`C:\Users\ScottMeyers\Desktop\新建文件夹` 下 9 份报告：场景 O(N)/全量收集收敛、大量 UI 同屏动画下一步、动态文字、动态样式/文本/类名更新路径、皇室战争微信模拟器实测与问题记录、启动期 shader 编译与布局重叠、输入 hover/hitTest/首击、渲染四类瓶颈、Rust 布局 session 增量计算。逐项实施清单保存在本会话本地 `out/colleague-*-plan.md`（不提交）。
- **优先级**：① 微信模拟器 HUD scoped layout 26–70ms（`header.battle-top`/`div.battle-bottom`）与切屏 572/277ms 尖峰归因；② 动态文字/类名/style 更新路径与属性分类正确性；③ Rust session L0–L4、场景 S0–S4、启动 G0–G2；④ 输入语义门与快路径；⑤ 阴影/图集/opacity 组/backdrop/字形渐变与保留式 2D 合批。每项先量具后改、单假设、开关默认关、同场景 A/B、像素对齐、硬门全绿。
- **Phase 0 已完成（2026-12-15）**：`callKernel` 增加 JSON encode / wasm call / JSON parse / response 字节与节点分项；`__typoraLayoutTrace` 增加 `visitedNodes/scopeNodes/removed/reset/responseBytes/responseNodes/kernelCalls`；全量路径 `delta=false/reset=true`；`layout-replay` 报告拆 `target60Reset` + `steadyRows/steadyPooled`；`glyphsFor` 改 `textByItem.get` 热路径查找；PERFORMANCE 口径纠正。完整门 `full-2026-12-15T07-45-52-434Z.json` 26/26（707.3s）。
- **Phase 1 / 第 1 轮（2026-12-15）**：渐变解析缓存 + uniform scratch 复用落地（`src/gl/renderer.js`；同页 A/B frame p50 42.7→46.7 / 49.5→51.4ms、draw p50 24.4→28.3 / 31.5→32.3ms，cache hits 4410/120 帧、misses 0）；完整门 `full-2026-12-15T08-05-57-065Z.json` 26/26（812.5s）。同期验证 Rust 样式预处理缓存 L1 假设：输出等价但 HUD payload 2000 轮 p50 0.213 vs 0.211ms、steady pooled p50 0.284→0.307ms，收益在噪声内，已回退且未提交；后续 L1 需改结构索引/布局几何跳过。
- **Phase 1 / 第 2 轮（2026-12-15）**：`compat/src/ui/tree.js` textContent 同宽快路径缓存与安全失效（只 measure 新文本；无 `:empty/:has(/::first-letter/::first-line` 规则时跳过 `invalidateComputed()`；A/B 开关 `__typoraDisableTextContentFastPath`、探针 `__typoraTextUpdateProbe`）。定向 A/B（300 个 `.note` 每帧同宽更新、80 帧窗口）：measureCalls 29,850/30,225 vs 48,000，collect p50 11.3/11.1 vs 14.8/15.2ms，frame p50 91.4/94.1 vs 99.5/102.5ms，跳过 invalidation 17,775/18,000 次；完整门 `full-2026-12-15T08-22-43-959Z.json` 26/26（846.7s）。
- **Phase 1 / 第 3 轮（2026-12-15）**：文字专用 scene 刷新（A-P1-1 后半）落地：`tree.js` 的 `_paintTextSource` 标记（同帧已有非文本改动时不置位）+ `scene.js` `refreshTextPlan` 抽取与 text-only/fullRefresh 集合分离；A/B 开关 `__typoraDisableTextOnlySceneRefresh`。定向 A/B（300 个 `.note` 每帧同宽更新、80 帧窗口）：textscene vs fullscene collect p50 11.5 vs 12.3ms / 11.2 vs 11.3ms，frame p50 95.1 vs 103ms / 100.9 vs 94.6ms（宿主噪声大，保留为后续源集合优化的基础）；完整门 `full-2026-12-15T08-40-57-066Z.json` 26/26（861.1s）。
- **Phase 1 / 第 4 轮（2026-12-15）**：字形图集脏矩形局部上传（A-P1-3）落地：`glyphs.js` 累计 cell 后备像素脏矩形、reset/扩容置 full 并提供 `takeUpload()`；`renderer.js` 新增 `updateTextureRegion`（WebGL2 `texSubImage2D` + `UNPACK_SKIP_PIXELS/ROWS`，finally 复位）；`scene.js` 按 full/rect 选择整图或局部上传（`__typoraDisableGlyphAtlasPartialUpload` 回退，`__typoraGlyphUploadProbe` 计数）。A/B：每帧新增 2 个字形、40 帧窗口，局部 arm 39/40 次区域上传 **0.85/0.86MB**，整图 arm 40 次全量上传 **167.77MB**（约 196×）；frame p50 13.9/18.0 vs 14.8/15.9ms（噪声）。完整门 `full-2026-12-15T08-59-03-236Z.json` 26/26（877.3s）。
- **Phase 1 / 第 5 轮（2026-12-15）**：宽度变化 `textContent` 替换不再误清祖先计算样式（`onlyTextChild` 快路径保留新 Text 节点语义，仅 `TEXT_CONTENT_INVALIDATES_COMPUTED` 为真时失效本节点/祖先；开关 `__typoraDisableTextReplaceNoInvalidate`）。模拟器同场景 A/B：头 HUD upserts 4→1、kernel 11–25→13–19ms；底部 upserts 14→11、kernel 21–26→24–30ms（kernel 噪声内，几何耗时未降）。桌面完整门 `full-2026-12-15T09-25-33-289Z.json` 26/26（550.0s）。下一假设：局部子树布局/减少内核全 scope 几何计算。
- **Phase 1 / 第 6 轮（2026-12-15）**：局部子树布局落地（HUD header）：`tree.js` 选择盒尺寸与内容无关的局部根（`.battle-clock` 类 flex row width:auto + 确定 flex-basis + 非 auto min-width/nowrap；普通块 width:auto；显式宽度；排除 overflow auto/scroll、百分比 padding、含脱流后代的 static 候选）；`rust-backend.js` 合成 root 样式（旧盒坐标/宽、margin 0、border-box、height 固定或 auto）、localKey 变化重置本地内核 session、trace 标注 local；`boot.js` 核对旧盒不一致则回退外围 scope，场景按局部 scope 重收；开关 `__typoraDisableLocalScopedLayout`。模拟器同包 A/B：header 28 节点/1 upsert/kernel 12–16ms → **5 节点/1 upsert/kernel 0–1ms**；底栏 60 节点仍 24–30ms（下轮扩展固定槽候选）。完整门 `full-2026-12-15T09-54-25-720Z.json` 26/26（539.6s）。
- **Phase 1 / 第 7 轮（2026-12-15）**：局部子树布局覆盖底栏圣水行：允许 flex column 父级的显式宽度交叉轴候选（`.elixir-row`）；同包模拟器 A/B 禁用局部时 header 28 节点/kernel 10–16ms、底栏 60 节点/kernel 21–26ms；启用时 header **5 节点/kernel 0–2ms**、底栏 **16 节点/kernel 1–2ms**。完整门 `full-2026-12-15T10-05-55-121Z.json` 26/26（501.7s）。下一项：title→deck 尖峰与剩余 HUD 局部化、渲染/合批与报告其余项。
- **Phase 1 / 第 8 轮（2026-12-15）**：字形实例化批次（2D 合批第一段）落地：`src/gl/renderer.js` 新增惰性 `GLYPH_BATCH` 着色器/批次 VAO，WebGL2 下同图集同 tint 的字形 quad 合并为一次 `drawArraysInstanced`，逐顶点 4 顶点 TRIANGLE_STRIP 保持三角剖分/混合顺序；单字形、WebGL1、tint 不一致与 background-clip 文本保留逐 quad；开关 `__typoraDisableGlyphBatch`、探针 `__typoraGlyphBatchProbe`。无图层 200 卡片动画文本 2s 窗口 A/B：字形 draw call 3700→200、总 drawArrays 19000→15300（-19.4%），drawMs 无显著变化。完整门 `full-2026-12-15T10-22-57-497Z.json` 26/26（610.3s）。下一项：保留式渲染命令/图层与背景图元 2D 合批，覆盖压力场景里仍逐图元绘制的 19000 draw call 主体。
- **Phase 1 / 第 9 轮（2026-12-15）**：增量布局请求跳过隐藏后代：`rust-backend.js` delta 请求只保留 display:none 根，不再发送后代骨架（会话差值移除旧路径，`applyBoxes` 归零；非增量路径保留骨架，开关 `__typoraDisableHiddenSubtreePrune`）。桌面/模拟器节点 A/B：标题→卡组隐藏标题 scope 100→1、卡组 scope 306→273；卡组→对局 full body 617→106；可见屏盒结果不变。模拟器帧时间宿主噪声大，本轮不据此宣称净帧收益；剩余切屏瓶颈为可见卡组 273 节点首次 build/kernel 与首帧绘制。完整门 `full-2026-12-15T10-41-57-587Z.json` 26/26（395.9s）。
- **Phase 1 / 第 10 轮（2026-12-15）**：输入命中热路径：`tree.js` 的 `painted` 单次样式查表；`events.js` 的 `hitTest` 去掉重复 display/visibility 查询，`onTouchMove` 未按下时复用单次命中结果供 hover/pointermove（开关 `__typoraDisableInputFastPath`、探针 `__typoraInputProbe`）。stress 页面 400 次同点 pointermove A/B：legacy 约 178.3–194.5ms、2 hitTest/事件、322 节点/事件；fast 约 90.1–92.7ms、1 hitTest/事件、161 节点/事件。完整门 `full-2026-12-15T10-51-24-589Z.json` 26/26（695.7s）。下一项：输入粗指针 skip hover/refreshHover 缓存、场景脏源与 collect 收敛、启动 shader 重叠与保留式渲染。
- **Phase 1 / 第 11 轮（2026-12-15）**：粗指针移动零命中：`events.js` 在 `coarsePointer` 下 `onTouchMove` 跳过 hover `hitTest` 并清理 hover；拖动时 `pressed` 已知，不再为 pointermove 重走整棵树。强制粗指针 stress A/B（pressed 后 400 次 pointermove）：legacy 约 89–106.7ms / 1 hitTest/事件 / 163 节点/事件 → 1.7–2.2ms / 0 hitTest；桌面鼠标行为不变。完整门 `full-2026-12-15T11-04-19-922Z.json` 26/26（536.1s）。下一项：wx 模拟器拖动触摸复核、refreshHover/canvas rect/事件派发快路径、场景脏源/collect、启动 shader 重叠与保留式渲染。
- **Phase 1 / 第 12 轮（2026-12-15）**：空闲帧脏检查 O(1)：`painter.js` `isDirty(root)` 直接读布局根聚合 dirty 标志，去掉每帧全树递归（旧递归在 `__typoraDisableFastIsDirty` 后）；1093 节点干净树 50k 次调用微基准 legacy 1183.9–1361.9ms → fast 0.25–2.83ms，深层 markDirty 传播校验通过；皇战卡组强制刷新 A/B dirtyMs 中位 0.8–1.0 → 0.0ms。完整门 `full-2026-12-15T11-19-30-134Z.json` 26/26（743.7s）。下一项：继续 S1 帧级脏源集合/clearDirtyTree 与 fullCollect 收敛；切屏可见卡组 273 节点首次 build/measure/kernel；启动 shader 重叠与保留式渲染。
- **Phase 1 / 第 13 轮（2026-12-15）**：事件派发快路径：普通合成事件直接赋字段；`dispatchEvent` 对无监听/无 `on*` 的祖先跳过 currentTarget 设置与空数组复制（`__typoraDisableDispatchFastPath`）。20 层祖先链+根监听、20k 次冒泡派发：196–212ms → 49–56ms；once/stopPropagation/on* 语义校验通过。另排除 lineHeight:normal probe 复用（Clash 实际全为 1.5）与显式 line-height 解析公式（ascent 偏差 0.1–1.75px，不提交）。完整门 `full-2026-12-15T11-37-04-047Z.json` 26/26（558.2s）。
- **Phase 1 / 第 14 轮（2026-12-15）**：场景脏帧绘制源集合（S1 轻量版）：`tree.js` 维护 `PAINT_SOURCES` 并导出 `takePaintSources`，boot 在 layout 后取走传给 scene；scene 对全部为已有 item 的源直接处理，跳过全树 `_paintSource` 扫描，新节点/空列表回退旧扫描；开关 `__typoraDisablePaintSourceList`、探针 `__typoraPaintSourceProbe`；`bundle.js` 与 `tools/build-game.mjs` 补导出。皇战 battle A/B：5s 窗口扫描节点 140,896–152,847 → 0（tracked 245–246 帧/约 10 源每帧），collectMs 各窗口 1.0/1.0/1.6 → 0.7/0.8/0.6ms。完整门 `full-2026-12-15T11-51-50-455Z.json` 26/26（551.0s）。下一项：脏帧清理（clearDirtyTree）/普通流 fullCollect 收敛、切屏可见卡组首次 build、启动 shader 重叠与保留式渲染。
- **Phase 1 / 第 15 轮（2026-12-15）**：脏帧清标记走源集合：`tree.js` 新增 `clearDirtyNodes(sources, root)` 只清源与祖先链；removeChild 纯聚合脏登记 DIRTY_AGGREGATE_ROOTS；boot→scene clearDirty 回调，空列表回退全树清除；开关 `__typoraDisableTrackedDirtyClear`、探针 `__typoraDirtyClearProbe`。皇战 battle A/B：legacy 每 5s 窗口 163–250 次全树清理、25.1–38.5 万节点；fast 0 次全树清理、241–251 tracked 帧；frameMs 2.3/2.1/2.8 → 2.2/1.7/1.2ms。完整门 `full-2026-12-15T12-03-48-805Z.json` 26/26（598.2s）。下一项：backgroundImages/其他全树扫描、普通流 fullCollect 收敛、切屏卡组首次 build、启动 shader 重叠与保留式渲染。
- **Phase 1 / 第 16 轮（2026-12-15）**：背景图 dirty 扫描走源集合：`peekPaintSources` 经 boot 在建布局前传给 `backgroundImages.scanDirty`；root 是源时保持整树重扫，否则只扫描源列表中已挂载元素；开关 `__typoraDisableBackgroundSourceScan`、探针 `__typoraBackgroundScanProbe`。皇战 battle 5s 窗口 A/B：legacy 118–251 次全树扫描、18.2–38.7 万节点；fast 0 全树节点、236–250 次源扫描（2,371–2,512 源节点），root 整树重扫 0 次；scanMs 0.4/0.3/0.1 → 0/0/0。完整门 `full-2026-12-15T12-15-49-205Z.json` 26/26（661.7s）。
- **Phase 1 / 第 17 轮（2026-12-15）**：布局后清源走源列表：`tree.js` `clearLayoutSources(node, sources)` 传入源列表时只清这些源的 dirty.layout，legacy 递归回退；boot 在 `runPendingLayout` 末尾用 `peekPaintSources` 传入；开关 `__typoraDisableLayoutSourceClear`、探针 `__typoraLayoutClearProbe`。桌面皇战标题→卡组→对局 6s A/B：legacy 整树递归 28,836 节点访问；fast 17 次 sourceCalls/2,496 源、fullCalls/fullNodes 0（节点访问约 −91%）。完整门 `full-2026-12-15T12-28-30-331Z.json` 26/26（603.9s）。下一项：fullCollect 收敛、切屏可见卡组首次 build/measure/kernel、启动 shader 重叠与保留式渲染。
- **Phase 1 / 第 18 轮（2026-12-15）**：切屏文字探针合并：`measure.js` 把 normal 与显式 line-height 两次 DOM 探针合进一个 wrapper/文本节点；旧双 wrapper 保留回退；无 DOM 小游戏早退；开关 `__typoraDisableCombinedMeasureProbe`、探针 `__typoraMeasureProbe`。本地 42 组 font×text 对比 0 差异；桌面皇战标题→卡组 3 轮 A/B：probeWrappers 164 → 82，clickToDeck 中位 279 → 265ms，sumBuild 105.6 → 109.2ms（噪声内）。首跑因宿主 CPU 满载导致 wx-smoke p99 噪声失败；负载回落后完整门 `full-2026-12-15T13-05-48-498Z.json` 26/26（494.0s）。下一项：切屏 build/kernel、fullCollect 收敛、启动 shader 重叠、保留式渲染与动态样式属性分类。
- **Phase 1 / 第 19 轮（2026-12-15）**：动态样式失效分类补全（B-P1-3）：`tree.js` `LAYOUT_PROPS` 与 Rust 布局读取键对齐并补齐字体/度量、flex/grid、盒模型/列/表格/边框；`Style.removeProperty` 按表分 layout/paint；`removeAttribute` 与 `setAttribute` 失效对称；4 个单测（unit 138/138）；boot 前开关 `__typoraDisableLayoutPropClassification` 可复现旧行为。皇战标题→卡组→对局+4s 新旧 A/B：layouts 计数一致（1/1/6），无新增布局触发。完整门 `full-2026-12-15T14-05-02-472Z.json` 26/26（486.1s）。下一项：切屏 build/kernel、fullCollect 收敛、启动 shader 重叠、保留式渲染与动态样式精确失效。
- **Phase 1 / 第 20 轮（2026-12-15）**：启动期 shader 提前 kick 与 renderer 延迟创建（G1 第一阶段）：`renderer.js` 拆分 kick/wait 并按 gl 缓存 7 个 eager program；`createDeferredRectRenderer` 首次 API 访问才建真实 renderer；boot 在 createGLContext 后尽早 kick，仅 KHR_parallel_shader_compile 可用时启用；`__typoraShaderProbe` / `__typoraDisableDeferredRenderer`。fresh Chrome A/B：legacy 程序等待 70.2/78.1ms；deferred 之间运行 246/277ms 启动工作，ensure 剩余等待 46.5/47.9ms（kick 提交 <1ms），约 25ms 等待被隐藏；首帧总时刻无明确净收益。完整门 `full-2026-12-15T14-20-19-136Z.json` 26/26（734.7s）。下一项：fullCollect 收敛、保留式渲染/2D 合批、Rust session O(U)/释放与切屏 build 降低。
- **Phase 1 / 第 21 轮（2026-12-15）**：G1 kick 后补 `gl.flush()`，让已提交的 shader/link 命令真正进入后台编译；fresh Chrome A/B：legacy 程序等待 88.5/162.7ms，deferred 在 565/383ms 其他启动工作后 ensure 仅剩 4.2/2.7ms 等待（提交 <1ms），编译等待几乎完全隐藏；首帧总时刻在宿主噪声内，不宣称总启动时延下降。完整门 `full-2026-12-15T14-34-32-983Z.json` 26/26（646.2s）。下一项：fullCollect 收敛、保留式渲染与 2D 合批、Rust session O(U)/释放、切屏 build 降低与 G1 后续逐 program 细粒度等待。
- **Phase 1 / 第 22 轮（2026-12-15）**：布局源发现走源集合：`layoutPlan` 遍历 `PAINT_SOURCES` 而非整树 DFS，保留祖先布局源剪枝；`__typoraLayoutPlanProbe` / `__typoraDisableSourceLayoutPlan`。皇战标题→卡组→对局+6s A/B：legacy 约 995–1,092 节点/plan、0.34–0.38ms/plan；fast 0 节点扫描，约 85–90 源检查/plan、0.16–0.19ms/plan。完整门 `full-2026-12-15T14-49-22-952Z.json` 26/26（772.3s）。下一项：局部布局候选的子树扫描复用、hasLayoutSource 读取路径、fullCollect 收敛、保留式渲染/2D 合批、Rust session O(U)/释放与切屏 build。
- **Phase 1 / 第 23 轮（2026-12-15）**：无副作用点击复用 hover 命中：`tree.js` 新增 `MUTATION_EPOCH`（`markDirtySource`/`removeChild` 递增）；`events.js` 在 pointerup→click 期间无树变更且 root 无待排 layout 时，`refreshHover` 复用 pointerup 命中，省一次同步 flushLayout+hitTest；有改动的点击仍走旧刷新路径；开关 `__typoraDisableRefreshHoverFastPath`。皇战页注入无副作用按钮 A/B：legacy 每次点击 3 次 hitTest，fast 2 次，clicks 1→4；有 DOM 重建的点击由 hover-check 覆盖。完整门 `full-2026-12-15T15-09-15-562Z.json` 26/26（731.3s）。下一项：保留式渲染/2D 合批、fullCollect 收敛、输入其余分段、切屏 build 与 G1 后续。
- **Phase 1 / 第 24 轮（2026-12-15）**：简单选择器结果缓存：`tree.js` 缓存 tag/#id/.class + 后代/子组合器查询结果，元素结构、id/class、textContent 清除元素子节点和伪元素变化时整体失效；输出数组复制隔离；开关 `__typoraDisableSimpleSelectorCache`、探针 `__typoraQueryProbe`。皇战 battle 5s A/B（每臂 1757 次查询）：legacy scanNodes 2,705,780；fast 1708 hits / 49 misses / scanNodes 75,460（−97.2%）；2 个新单测（unit 140/140）。完整门 `full-2026-12-15T15-27-54-565Z.json` 26/26（608.6s）。目标仍未全部完成；下一周期优先 fullCollect 收敛、保留式渲染/2D 合批、Rust session 增量输出与切屏/真机启动复核。
- **微信模拟器复测（2026-12-15，Round 4 附带）**：新建独立 `typora/out/wx-sim/clash-royale` 并导入微信开发者工具（未改 minigame-1），当前源码 + 本地仅实验包 trace 日志。实测 HUD：28 节点 4-upsert build 1–2ms / kernel **16–42ms**；60 节点 14-upsert build 1–2ms / kernel **32–40ms**；scoped 布局帧 layoutMs 29–66ms、frameMs 41–83ms；标题→卡组 scoped frameMs **616ms**（layout 374ms）、卡组→对局 full frameMs **241ms**（layout 108ms）。最大分段明确为 Rust 内核几何布局，不是 JS build/request 或样式预处理；下轮假设转向「避免不必要内核布局/固定槽局部布局」或内核几何计算减量。详见 WX-PERFORMANCE.md 4.1。
- **纪律不变**：不改游戏源码、不降 DPR/分辨率/字号/阴影/描边/纹理/采样；`minigame-1` 未经用户明确要求不自动同步/修改（**2026-12-16 已获明确要求并完成同步，见 `MINIGAME-1-SYNC.md`**）；不自动 bump 根仓 gitlink。
- **Phase 顺序**：Phase 0 量具/归因 → 低风险确定性收益（Rust L1/L2、文本/度量快路径、属性分类、场景脏源、输入双 hitTest、G1）→ 增量协议/收集（L3/S2/G2）→ 高风险（L4/S3/图集颜色分离、opacity 组/backdrop、保留式 2D 合批）。

## 1. 使命与工作仓

你是 Typora 渲染性能持续打磨 agent。在**不改任何游戏源码、不降画质**的前提下，把 typora 适配层（浏览器运行时 + 微信小游戏运行时 + Rust 布局内核 + WebGL2 渲染器）在自动化可测环境中持续打磨到当前硬件/环境下的理论上限，并用可复现的数字门禁代替人工体感。

工作仓：`D:\Projects2027\lowpoly-game\typora`（`src/`、`compat/`、`tools/`、`layout-kernel/`、`docs/`）。`games/` 下游戏源码只读参考；低代码根仓 gitlink 不主动更新；`minigame-1` 未经用户明确要求不修改、不同步。

## 2. 硬约束（违反任一条即回滚该改动）

1. **画质红线**：不降 pixelRatio/分辨率/backing、不关阴影/后处理、不降纹理质量、不降低采样。时间维度降级（如隔帧上传）必须有独立开关、默认关闭，并附 A/B 证明稳态帧间隔净收益；没有证据不启用。
2. **正确性门先于性能**：以当次运行全绿为准：unit tests、runtime layout、conformance、pixel probes、layer cache、page-diff 两尺寸、fly/screens/scroll/font/svg/mask/container/multicol、stress、三款 wx-smoke；任一门红先修正确性或回滚。日常小步至少跑 `npm run verify:perf:fast` + 相关专项；里程碑跑 `verify:perf:full`。
3. **风险功能默认关**：改变合成路径、上传策略、布局作用域、缓存失效范围等高风险项必须走开关且默认关；开启必须附浏览器门 + 截图区域像素采样/模拟器证据（若允许同步），不能“看起来能跑”就默认开。
4. **三层证据分层**：浏览器 mock 只证明包代码路径自洽；微信开发者工具模拟器证明微信 JSVM/NW 环境、截图、控制台、点击链路；真机证明设备 GL、DPR、触摸时间戳、帧率和真实手感。禁止用浏览器 mock 宣称微信/真机通过。
5. **文档纪律**：每项落地优化更新 `docs/PERFORMANCE.md`（浏览器基线 + 优化）、`docs/WX-PERFORMANCE.md`（微信/模拟器/启动拆解），必要时 `docs/WX-MINIGAME.md`、`docs/PERF-HANDOFF-2026-12-15.md`；记录基线 → 改动点 → 复测数字 → 门禁结果。临时诊断 `[typora-diag-*]` 提交前按标签 grep 清零；保留的常驻量具 `__typora.lastFrame` / `__typoraLayoutTrace` 不得刷屏。
6. **微信开发者工具纪律**：先 `check_wechatide_status --skill-version 0.4.2`，授权/登录（CLI 客户端按当前环境；本次为 `-c dsh`，其它环境按实际 clientName），再复用 `open_project_window`（已是 `reuse` 不重复新建）→ `simulator_refresh` → `simulator_screenshot` → `get_simulator_console`（过滤 error）→ `automation_game_action`（`coordinateSpace:"image"` 且 imageWidth/imageHeight 必须与参照截图一致）→ 再截图/像素复核。登录过期先 `login --type window` 并轮询；不在登录过期时硬调业务工具；不改客户端名、不猜 token；不用模拟器合成触摸时间戳做绝对延迟结论；未经明确授权不向 `minigame-1` 同步新运行时（**2026-12-16 已获授权并同步，见 `MINIGAME-1-SYNC.md`**）。工具细节以 status 返回的 `skillPath` 下 scene 文档为准。
7. **提交纪律**：验收通过的改动在 typora 子仓小步提交并推送 `main`（提交信息写清改动文件、基线、A/B 数字与门禁）；**不自动 bump 根仓 gitlink、不推总站、不等总站 CI**，除非用户点名发布节点；不提交 `out/`、`verify-output/`、`node_modules/`、`layout-kernel/target/`；不改动其他会话留下的无关改动（如 `games/random-dice`）。

## 3. 立即可用的量具（不需要人）

- 分层跑门：`npm run verify:perf:fast`、`npm run verify:perf:render`、`npm run verify:perf:full`（自动刷新隔离 fixture 并校验源码/WASM 哈希；串行执行）。
- 启动 trace：`$env:TYPORA_WX_TRACE='1'; node tools/wx-smoke.mjs brick-breaker`（报告在 `verify-output/performance/wx-*.json`，含 transition/steady 帧间隔与 `__typoraLayoutTrace`、perf spikes）；可用 `TYPORA_TEST_SITE=out/performance-fixtures/site` 复用 fixture。
- 定时/性能专项：`node tools/game-frame-budget.mjs`（皇战固定 seed 六轮 A/B、HUD 像素/几何门）、`node tools/layout-replay.mjs --input <payloads.json> --compare <old.wasm> --rounds 200`、`node tools/frame-budget.mjs`、`node tools/page-diff.mjs --game sheep-sheep --width 800 --height 997` 等。
- 常驻读数：`__typora.lastFrame`（frameMs/tickMs/dirtyMs/scanMs/layoutMs/paintMs/gpuMs/syncLayoutMs/collectMs/drawMs/items/texts/drawCalls/runBuilds/atlas…）与 `__typoraLayoutTrace`（buildMs/kernelMs/applyMs/containerMs/upserts/nodes）。
- 微信模拟器/真机：按第 2 节第 6 条与 `docs/WX-PERFORMANCE.md`、`docs/MINIGAME-1-SYNC.md` / skillPath scene 执行；MCP/CLI 自动化只作用于模拟器；真机可自动化的仅“自动真机调试”入口与 `auto_preview`，画面/日志仍需设备侧确认。
- CPU 采样辅助：可用外部 Playwright CDP Profiler 对 `out/wx/<game>` 做无侵入热点归因（只写 `out/` 本地脚本，不提交）。

## 4. 量化目标（Definition of Done）

> 本节保留第一/动画周期的量化目标；0.2 九份报告目标的逐项状态见 [ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)，当前优先项以 §6 为准。

- **硬门全绿**：每次验收运行全部硬门通过；页面像素差保持在既有门槛内（羊 0.29%/0.26% 等不劣化）。
- **浏览器基线不回退**：`PERFORMANCE.md` 第 1 节现行指标（点击延迟、空闲帧、p99、collect、布局 scopes、首屏热/冷启动）保持或更优；皇战六轮 A/B 满足 gate（collect/frame/frame p99 回归均 ≤5%）。
- **当前周期主攻目标（启动 + 运行时布局）**：
  - brick-breaker 浏览器 mock 启动：首屏同步布局（324 节点）build 以 **测量未命中次数/唯一 font-text 对不增加** 为硬约束，非测量 JS/样式/签名开销不劣化（测量下限约 100ms 源自 Chrome/Skia 首次字形整形，不再以 build ≤70ms 为短期硬目标）；kernel **当前约 24–28ms（最新 trace 24ms）→ 稳定 ≤25ms**（继续压 wasm 布局/解析）；加载页摘除 trace **当前 7–8ms（已到 ≤8ms 目标）**，后续守住不回退或消除非必要 full relayout；forced layout upserts 不回升；用 3 次以上运行中位数/范围评估，不拿单次调度波动当结论。
  - 运行时布局：三款 mock 稳态无 >40ms 毛刺帧；除首帧/切页外无无意的全树 layout；起飞/落地/点牌路径继续降低布局/收集/绘制分段而不引入 HUD/卡槽像素回归。
  - 渲染器启动（mock 单列）：评估并落地可验证的 lazy shader/lazy `getUniformLocation`/按需 backdrop 资源/首个组目标成本削减；记录 SwiftShader 与 JS 层各自耗时，不把 mock GPU 成本直接当设备目标。
- **微信/真机层**：`minigame-1` 已于 2026-12-16 获用户明确要求后同步，并完成皇室战争模拟器主路径（截图、console error 零、点击/交互）；仍需九款全矩阵、旧包卡槽图标复核与真机 DPR/120Hz 连续帧/触摸差分/图标与渲染顺序回归；未完成前不声称真机通过，禁止降画质换帧率。
- **停止/转维护**：连续两轮“稳态最大可测分段 ≤ 对应帧预算 10% 且无 >40ms 毛刺帧”、关键目标达成且硬门全绿，判定该环境达理论极限量级，将目标标记 complete 并转维护模式（之后只跑回归门 + 用户新需求）；启动首帧/加载页一次性分段单独建账，不混入稳态 10% 判据。
  - 第 12 轮实测：稳态无 >40ms 毛刺、硬门全绿，但 draw p99 3.0ms、layout p99 4.6ms 仍高于 16.7ms 的 10%，未满足本停止条件，目标保持 active。

## 5. 每轮工作循环（严格按序）

1. **复测基线**：跑相关门/取 trace，记录当前最大分段数字与报告出处（先有数字再动手）。
2. **最大分段定位**：按分段耗时排序取第一名；用二分法缩小（开关、CDP/CPU profile、trace 字段、像素采样、layoutSources 点名）。
3. **最小改动**：单假设、单文件域优先；高风险项先加默认关开关再验证。
4. **A/B 验证**：同门、同输入、同 seed 对比前后读数；正确性硬门全绿；页面对拍/截图/像素无回归；tail latency 与中位数一起看。
5. **文档与提交**：更新 `docs/PERFORMANCE.md`、`docs/WX-PERFORMANCE.md`（必要时其他文档），撤临时诊断并 grep 清零；typora 子仓小步 commit + push（不 bump 根仓）。
6. **进入下一分段**：同一问题连续三轮二分无进展，写清已排除项与新假设清单，换方向；不停滞、不向用户索要人工测试。

## 6. 当前路线图（优先级由测量决定，调整须记理由）

- **P0 场景收敛与启动尾项**：`fullCollect` 几何-only/局部增删、剩余全树扫描（hasLayoutSource/复杂选择器按热点处理）；启动侧首屏字形整形约 100ms、内核首次布局与 `createGLContext` 宿主成本已量化，除更大改动外不设不切实际门槛。
- **P1 渲染与合批**：保留式渲染命令、通用 2D 合批、opacity 组/backdrop 区域化与跨帧缓存、字形以外的图元合批；保留静态层缓存与像素等价（[ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md) 第 2、8 项）。
- **P2 切屏与 Rust session**：可见卡组首次 build/kernel、标题→卡组/卡组→对局尖峰复测；session changed-only 输出/JS 增量 apply、缓冲复用/释放、out-of-flow clean 子树复用；path→index 已排除。
- **P3 微信/模拟器/真机**：已同步 `minigame-1` 并完成一条模拟器主路径；继续九款全矩阵、旧包羊了个羊卡槽图标复核，以及真机平台矩阵（DPR、120Hz、连续帧、触摸差分）；模拟器/浏览器不能互相替代。
- **P4 输入与量具固化**：canvas rect 缓存等输入尾部、首击预热；多运行统计/中位数与噪声处理、wx-smoke 分段阈值、模拟器操作脚本化与回归门常绿。

## 7. 验收、回滚与停止

- 任一改动使 page-diff/conformance/pixel-probes/layer/wx-smoke 变红，或截图像素核对发现材质/顺序/图标异常：立即回滚该改动，不解释性保留。
- 到达理论极限后仍须完成：诊断标签清零、基线表终版、三文档口径一致、typora 子仓已推送；根仓 gitlink 由用户指示处理。
- 触及画质红线（DPR/分辨率/阴影/后处理/纹理/采样）一律否决，除非用户另行批准。

## 8. 每轮向用户汇报的格式（只报四件事）

1. 本轮最大分段与数字出处（报告文件名/trace 字段）。
2. 改动点（文件 + 开关状态；若无落地改动写清排除项）。
3. A/B 读数与门禁结果（含是否提交/推送 typora）。
4. 下一分段与假设。

禁止体感结论、无效铺垫与混用不同口径的报告。
