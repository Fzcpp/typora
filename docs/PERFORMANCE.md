# typora 性能手册（2026-12-16 更新）

## 当前架构与性能口径（2026-12-23 最新，优先读）

> **口径声明（单一事实源对齐）**：本节为当前唯一现行性能口径。**下方 2026-12-22 之前的数字与叙述均为对应 commit 的历史记录**（含早期 SDF 原型/混合讨论、141/141 或 136/136 判定集、27/27 完整门、`7b29000` / `minigame-1` 已同步最新等表述），不代表现行基线或当前状态。引擎权威总纲与权威达标线以根仓 `docs/ARCHITECTURE-AND-VISION.md`（权威版 **v2.1**，2026-12-23）与 `docs/EDITOR-PREBAKE-ROADMAP.md` 为准；冲突时以根仓 v2 与最新持锁实测报告为准。

### A. 当前主线（`147f2f9`）已合入内容与回退开关

主线 HEAD：`147f2f9468b90340fc602e13d941d91d779af032`（`147f2f9`，含批二 v2 #213）。字形已于 `d4c580b`（PR #201）**彻底删除 SDF、只保留位图**（缩放文本按整数 boost 烘焙并纳入缓存键），SDF 无双图集/着色器/开关残留。

| 项 | PR / 提交 | 内容与实测收益 | 开关（未特别注明均默认保持现行行为） |
|---|---|---|---|
| Observer 批量记录 | **#204** `cd3c7c8` | innerHTML 事务内暂停细粒度记录、事务后一次性 remove/rebuild，消除稳态 678 节点整树 reset 溢出：增量编码 **14.2ms → 0.3ms**、载荷 **175.7KB（175,685B）→ 19.7KB（19,728B）** | `__typoraDisableObserverOverflowFix` |
| 背景扫描增量 | **#205** `356d0c9` | 无 CSS url 背景时只扫变化源内联 URL，`scanMs` **17.5ms → 0.1–0.4ms**（styleReads=0） | `__typoraDisableBackgroundSourceScan` |
| P0①（布局侧）/ P0①b | **#206** `6b38124` / **#209** | #206 把 DPR 贯通 buildRequest/compute/observer/sameViewport/`viewportBitsOf` 三元串与内核 `viewport_gen`；#209 补齐 boot `applyResize` DPR 早退与 `viewport.dpr`、`setViewport({pixelRatio})` 与 resolution MQL | **布局侧 P0① #206 无开关**（回滚=revert）；boot 段 #209 开关 `__typoraDisableBootDprSync` |
| P0②（prewarm 键与游标） | **#208** `a60eda8` | `styleCache` 复合键（styleRef + viewportBits 含 DPR + rootPx/parentPx f32 bits + baselineOff）+ `activeV2Cursor` 在 finish/abort/dispose 取消释放；`V2_P3_CURSOR_MAX_MS=100` 保留（压到 5ms 会掉 763→759 撞爆 5000ms 预算），仅加只读超限计数 | **布局线 P0② #208 无开关**（回滚=revert） |
| P0④（文本缓存与 fonts-pending） | **#207** `4481c79` | compat `measureCache` 纳入 `measureGeneration+metricsRev`、字体/metricsRev 失效清缓存；fonts-pending 带 generation/metricsRev/viewportBits 严格校验重放；cursor `cancel` 与自停守卫 | `__typoraDisableTextMeasureCacheRev`、`__typoraDisableWarmGenerationCancel` |
| 批一 prep 等价提速 | **#211** `c718dc6` | `styleCompactKeyOf` 单趟收集+原生 stringify（V8 手工拼串实测更慢已弃用）、text-batch `metaOf` 内容 LRU（含 `metricsRev`/`fontKey`，512 条）与预拼 `fontStylePrefix`、纯单 `px` 正则快路径、单趟 `removeLiveSubtrees`、级联少分配；输出逐字节等价 | `__typoraDisableTextBatchMetaCache` |
| 批二 v1（共享快照，**默认 off**） | **#212**（并入 `d360c19`） | 同内容键命中的节点共享深拷贝后深冻结的 `_computed` 快照引用，下游引用 WeakMap（`COMPACT_STYLE_CACHE`、text-batch `styleMetaCache`）连锁命中 | **实验期默认 off**：`__typoraEnableComputedContentCache === true` 开启 |
| 批二 v2（二次准入修正，**默认 off**） | **#213**（合入为 `147f2f9`） | 64KB Bloom 二次见到才写快照（Map 查找仍用完整精确 key）、netstring 轻量键与候选规则级 `childPos` 门控；本地微基准冷首轮相对 OFF 由正额外开销转为无正额外开销，正式 A/B 复测中 | **实验期默认 off**：`__typoraEnableComputedContentCache === true` 开启 |

### B. 持锁 A/B 实测坐标（菜单切屏峰值帧 `frameMs` 中位）

场景：皇室战争标题→卡组→对战（390×844，seed 1592594996，`chrome.lock` 正式持锁计时口径；跨表不同窗口比较仅作趋势参考，结论以同 HEAD 同窗 on/off 配对为准）：

| 基线 / 配置 | 冷首切卡组 | 冷首切对战 | 稳态卡组 | 稳态对战 | 说明 |
|---|---:|---:|---:|---:|---|
| `57d5baf`（#203 专测基线） | **135.6 ms** | **69.5 ms** | **121.0 ms** | **71.3 ms** | 含 observer 4096 记录溢出整树 reset 与全树背景扫描 |
| `48bcfdc` off（P0+#204/#205） | **133.4 ms** | **64.1 ms** | **108.4 ms** | **45.75 ms** | scanMs 降至 0.1–0.4ms；该窗 post 探针漂移使 windowValid=false，但配对方向一致 |
| `d360c19` off（含批一 #211，批二关） | **123.3 ms** | **61.9 ms** | **94.9 ms** | **42.75 ms** | 与下一行**同 HEAD、同窗严格对比** |
| `d360c19` 批二 v1 **on** | **169.1 ms（冷回退）** | **99.6 ms（冷回退）** | **45.0 ms（−52.6%）** | **31.1 ms（达 ≤33ms）** | **20/20 逐 bit PASS、763/763 PASS、off 零缓存 PASS** |

- **批二 v1 正确性**：20/20 canonical checkpoint **逐 bit PASS**（与 Full oracle 逐 bit 一致）、预热 **763/763 PASS**、`budgetExceeded=false`、`off` 臂**零缓存 PASS**（关态确实不走共享快照缓存）。但**冷首切回退**，因此当前**默认保持 off**，未切默认。
- **v1 冷回退根因**：菜单切屏 `innerHTML` 重建约 311 个新 DOM 节点，按对象身份的 WeakMap 缓存大面积 miss；v1 冷首切内容键查找**全 miss**（miss 13,935 次），先付复杂长键构造税（`keyMs` 90 窗口累计 859ms，均值 **9.55ms/窗**）与**全 miss 时的深拷贝 + 深冻结**快照写入成本（GC 后堆多 7.87MiB）。结果是冷首切多花约 21µs/次无效开销，稳态则因共享引用命中大幅受益（稳卡组 −52.6%、稳对战 31.1ms）。
- **v2 修正（PR #213 已合入 147f2f9 主线，仍默认 off，正式 A/B 复测中）**：二次准入 + 键轻量化 + 候选级门控。
  1. **二次准入**：轻量 Bloom 指纹只决定「miss 是否写入快照」，Map 查找始终用完整精确 key（指纹碰撞绝不错命中），首见跳过深拷贝/深冻结/写 LRU；
  2. **键轻量化**：减少长字符串拼键开销；
  3. **候选级 `childPos`**：`childIdx`/`className` 位置与属性门控细化到**本节点候选规则**而非全局规则表（避免 40 张卡因位置序号不同拆键）。
  达标门：冷首切相对 off 不回退（≤3% 内或更快）且稳态保持大胜、正确性全过，再由 Chief 裁决是否切默认开启。

### C. 瓶颈分工与 `prepMs` 拆分（为什么不再优先改 Rust/wasm）

- **内核 wasm 非菜单切屏瓶颈**：峰值帧 `wasmMs` 实测仅 **1.4–6.5ms**（opsPrep 1–5ms），TextBatch 度量 `preloadHits` 100%、预热 763/763 且模板命中稳定。因此下一阶段杠杆在 **JS 适配层 prep/collect/draw 与开发期预构建前移**，不优先改 Rust/wasm。
- **`prepMs` 互斥拆分**（off 冷卡组约 **63.5ms** / 稳卡组约 **57.25ms**）：
  - **级联读取 `layoutStyleOf`**：**42.5–45%（约 24–29ms；对战占 67–73%）**——`resolveComputedStyle` 选择器匹配、`Object.keys`/`applyEntries` 展开；
  - **text-batch 规范化拼键 `text-batch.request`**（`metaOf` → `cssStyleOf`/`fontSignatureOf`/`styleCompactKeyOf`）：**35–40%（约 22ms）**——每峰值帧 **735–1,061 次 `JSON.stringify`**、约 **5,600 次 `Object.keys`**，只为查已预热的度量缓存；
  - **`compactStyle`**：**7.8–10%（约 5ms）**；prep 内 GC self 为 **0ms**。

### D. 路线取舍与新路线全景（取代旧「仅线性三件套」表述）

- **已否决关闭（防回潮）**：PR #210（`305418b`）**子树盒恢复路线已否决关闭**——Phase 1 首版「子树 canonical 长串 + NodeId 转移/旧盒快照恢复 + L3 collect replay」实测 on 比 off **慢 49.7% / 27.8% / 7.7% / 39.7%**，L1 命中率仅 **3.77%**（parentSig 读写时点错位），`collectMs` 因 canonical 与重绑倒挂，盒恢复还引入 2⁻¹³px f32 加和顺序差。禁止再走「每次拼接整子树 JSON/canonical 长串做键」或「JS 重放 collect 列表替代直接 collect」路线。
- **当前新路线（多路线协同）**：
  1. **路线 A：批二快照 v2**（PR #213 已合入 147f2f9（仍默认 off，正式 A/B 复测中））：二次准入 + 键轻量化 + 候选级 `childPos`，修复冷首切回退后裁决默认开启；
  2. **路线 B：开发期 Editor 烘焙（B1–B5）**：打包前由引擎 Editor 脚本对游戏构建产物预计算并产出紧凑数据文件进包，**Editor 脚本与开发期依赖零进包**，运行期只留轻量只读查表加载器与未命中回退。细则、9 项完美硬门与 PREBAKE-0..3 里程碑见根仓 `docs/EDITOR-PREBAKE-ROADMAP.md`：
     - **B1** 静态样式键与度量 meta 预烘表（目标砍掉 ~22ms 规范化拼键税的可命中部分；须 O(1) 轻量入口索引，先算长键再查表等于白忙）；
     - **B2** CSS 规则解析与选择器预编译桶索引产物；
     - **B3** 模板快速装载（缩短 3.2–4.7s 运行期预热至毫秒级装载；严禁 dump 含 NodeId 指针的 wasm 内存快照硬灌）；
     - ~~B4 innerHTML 骨架模板克隆~~：**已实测预研否决关闭**（原 `parseFragment` 整屏解析仅 ~1.3ms，骨架走 UINode setter 加速比 0.82–1.0×，最多省 ~1.23ms；副发现 `syncMs` 大头在外层 `createElement`/DOM API 组装与失效标记）；
     - **B5** 运行时绘制侧配套线（run 动静分离、FBO/纹理池化、渲染样式按共享快照复用与参数预烘）。
  3. **路线 C：draw / buildRun / collect / rendererDraw 治理**：runCache 命中率已 95–97.9%，但每次切换固定 **60–90 次 runBuilds**「钉子户」段；冷首切 `collectMs` ~21.6ms（`cssStyleOf` self 约 25%、`resolveViewportUnits` 约 10%）、`buildRun` 约 23–25ms、`rendererDraw` 约 14ms。先由性能官专项 CPU profile 定量冻结参数，再动 `scene.js`（动静拆 run、FBO 尺寸池化、渲染样式按快照引用缓存/预烘、`TypedArray` 缓冲复用与按纹理批处理）。
  4. **路线 D：Phase 2 分片调度 + 双缓冲原子切换**：prep/collect/draw 非原子部分按 **6ms 软 / 8ms 硬** 帧预算切片，旧屏保持显示、新屏后台建成后原子替换（`kernel_step` 单次原子段与 GL layer 原子操作不可中断）。明确物理边界：分片消除单帧 >16.7ms 长帧体感卡顿，但**不单独等于 ≤50ms 冷首切总时延答案**，必须与 A/B/C 减量协同。

### E. ⚠️ 工具链重大陷阱（2026-12-23 实测发现，改动级联必读）

> **`template-gate.mjs` 不重打 `typora-compat.js`！** 标准 `template-gate` 只重建 `typora-runtime.js`，而 `boot.js` **优先加载 compat bundle（`typora-compat.js`）**。因此：
> - **凡修改 `compat/src/ui/tree.js` 级联或 `tree.js` 内解析器，必须用新鲜 compat bundle 验证**：通过 `page.route` 拦截注入由当前源码现打包的 `typora-compat.js`，或重打夹具（重跑夹具准备脚本），并**核对 `typora-compat.js` 的 sha256 与标记字符串**，否则会得到「改动未生效」的假绿或「零收益」假结论！
> - **`runtime-layout.mjs` 主布局样式走 Chrome 原生 `getComputedStyle`，不经 `tree.js` 级联**：`runtime-layout` 192/192 通过**不能**证明 `tree.js` 级联改动已生效，更不能替代级联等价/逐 bit 对拍验证！
> - 另注意本机 Chrome 159 headless 环境限制：CDP `Emulation.setDeviceMetricsOverride` 仅改 `deviceScaleFactor` 不自动派发 resize/MQL change，DPR 相关测试须显式触发 resize 验证逻辑链。

### F. 正式 Gate 门与发布状态现状（2026-12-23）

- **正式性能门（非菜单切屏工作面）**：`timer` **0.37–0.40（门 0.3）FAIL**、`elixir` **0.75–0.79（门 0.5）FAIL**（`d4c580b` 归一化主判定现 3 PASS / 2 FAIL），与菜单切屏属不同工作面，另行定性不混派；`battle` 门存在贴线风险需关注。**模板命中仅观察**，不作硬阻断门。
- **硬约束不变**：`inkMassMax=0.15` 不放宽、硬计数 `213/201/361/421` 不动、golden 只能由原版 Chrome 生成（不得手改）、预热 763/763 与 5000/2500/1200ms 预算及 1536 entries / 50MiB TemplateCache 顶不动；判定集与 runtime 现行口径为 **192/192 全绿、runtime 双口径 192/192**。
- **子仓主线 ≠ 已部署**：typora `origin/main` 已到 `147f2f9`，但根仓 `origin/main`（经 GitHub `ls-remote` 核实的完整 sha `3c8138113c770b78f2601b410f9e7bae2809b1e5`，短哈希 `3c81381`）的 **typora gitlink 仍指 `57d5baf` 未 bump**——#204/#205/P0/批一/批二均**未部署上线**（根仓 bump 与部署仅在用户点名发布节点执行）。
- **微信端滞后**：微信 `minigame-1` **仍为 `730166c`**，不含 #204/#205、P0 与批一/批二；微信模拟器切屏峰值未实测，真机 DPR 发糊与水果忍者首帧错位未闭环（证据分层：mock < 插件 H5 < 模拟器 < 真机，真机复验须用户亲自执行）。

---

（以下为 2026-12-22 之前各轮原始性能手册记录，按 commit 历史留档保留。）


本文记录 typora 当前的性能基线、测量入口、已落地优化和下一步空间。**改渲染/布局/启动路径前先读一遍，改完按这里的门验证。** 持续自主打磨的目标、约束与验收见 `docs/RENDER-PERF-GOAL.md`；文档地图与最新快照见 `docs/README.md`。

> **当前状态（2026-12-16）**：最新完整门 `full-2026-12-16T07-20-33-026Z.json` **27/27（766.9s）**，unit 182/182、runtime layout 141/141、conformance 141/141、pixel probes 69/69、page-diff 羊 0.38%/0.32%、三款 wx-smoke PASS（均 `glyph full-atlas=true`）。皇战最新六轮 A/B 为 `clash-frame-2026-12-16T07-27-21-014Z.json`：frame 中位 **8.8→5.2ms**、frame p99 **24.3→18.3ms**、collect 中位 **6.6→3.1ms**（圣水条恢复逐格充能后的真实 HUD 工作量，A/B 门槛通过）。九份分析报告目标**未全部完成**；`minigame-1` 已同步最新 runtime 与皇战 compiled（圣水条修复），详见 `docs/MINIGAME-1-SYNC.md`。**独立性能工作树第 1 轮（`typora-perf`，分支 `perf/engine-perf-20261216`，已 rebase 到 `3c33dce`）已完成渲染热路径两处优化（字形裁剪链复用、视口边缘平移阴影本地缓存）；补跑完整门 `full-2026-12-16T08-17-17-128Z.json` **27/27（735.2s）**（unit 182/182、runtime 141/141、conformance 141/141、pixel probes 69/69、layer 0 差异、page-diff 羊 0.38%/0.32%、三款 wx-smoke PASS），三轮 `anim-all` 压力门 PASS（typora p99 40.1ms ≤ 48.11ms、>30ms 34/540）；微信模拟器/真机/九款全矩阵未在本分支复验，分析、A/B 与交接见 [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md)。**

> **T13 轮（2026-12-16，分支 `perf/next-round-20261216`，基于 `dccb58d`）**：`compat/src/ui/tree.js` Style Proxy setter 对「同键同原始值 + 非过渡键 + 非 boot 规则拍平键」的重复写入直接返回（空操作，回退开关 `__typoraDisableStyleNoopSkip`），消除游戏 HUD 每帧无条件写相同 `--p` 等值导致的每帧 10 源 / 20 item 重收。交替臂 A/B（皇战对战 390×844，180 帧 × 3 对，同 seed）：collect 中位 **2.1→0.7ms**、frame 中位 **3.9→1.9ms**（p99 两臂 ~10–12ms 持平）。本分支完整门 `full-2026-12-16T12-11-37-753Z.json` **27/27（613.1s）**：unit 205/205、runtime 143/143、conformance 143/143、pixel probes 69/69、layer 0 差异、page-diff 羊 0.38%/0.31%、皇战六轮 A/B collect 中位 1.1→0.7ms / frame 2.4→1.9ms / p99 19.6→11.7ms、stress n=400 2 轮 PASS、三款 wx-smoke PASS；微信模拟器/真机未在本分支复验。**

> **T14/S7 渲染性能理论上限审计（2026-12-16，分支 `perf/theoretical-limit-audit`，基于 `5bea7e3`；仅审计，不改生产代码）**：Chrome headless/SwiftShader（Windows，390×844，seed 1592594996；`chrome.lock` 独占窗口 2026-12-17 00:05–00:13，结束已释放）。**判定：未达理论上限，目标保持 active。** 皇战对战稳态（180 帧 ×3）：Typora frame p50 **1.6ms** / p99 **7.2ms**（max 7.1–8.7）、collect p50 0.6 / p99 1.6、draw p50 0.9 / p99 3.3、interval p99 20.5ms 无掉帧；排除 scoped 事件的 170/180 clean 帧 frame p99 **2.3ms**、collect p99 1.0、draw p99 1.3。原版 DOM 同场景：interval p99 20.4ms、rAF 回调 p50 4.9 / p99 6.7ms、CDP 样式+布局均摊 **0.45ms/帧**（style 0.28 + layout 0.18）。稳态主缺口是 5/180 帧（2.8%）的 timer/圣水计数 scoped layout **双帧尖峰**（本帧 6.1–8.7ms + 下一帧静态段重建 2.3–5.5ms，平均 ~10.5ms/次，占 180 帧总帧时 **15.2–17.3%**）。切屏峰值（5 次中位）：标题→卡组 **166.4ms**（layout 102.1 = build 78.2 + kernel 21.1，collect 30.3，draw 17.8）；卡组→对战 **91.1ms**（layout 35.0 = build 24.9 + kernel 7.0，collect 15.1，draw 10.3）；原版 DOM 暖机后对应单帧尖峰 40–60ms / 20–40ms（Typora 仍为 ~3–4× / ~2–5× 且 >40ms 毛刺）。字形：稳态暖图集后 clean 帧 0 新字形，新字形增量 ~0.15ms/字（16px）~0.3ms/字（32px，位图，含上传）；SDF 原型（`e8816cb`）图集生成 24–96px 为 **1.8–19.5ms/字**（位图 33–227×），混合 SDF 若同步首帧烘大字/缩放文本会新增 2–20ms/字毛刺，需空闲预热或分帧预算后再启用。下一切口优先级与预估收益见 §3 T14 条目及 §4「上限审计结论」。

## 1. 当前基线

环境：Chrome headless（SwiftShader），本机 Chrome，测试夹具由当前 `src/`、`compat/` 和 WASM 临时构建；帧基准使用 390×844，压力门使用 1440×900。下表部分交互读数为此前采样；当前验收以最新完整门报告（`verify-output/performance/full-2026-12-16T07-20-33-026Z.json`）与最新皇战 A/B 为准。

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
| 压力门（400 节点、1440×900、动画/背景滤镜/文本） | 原版/Typora p99 约 **20.3/20.4ms** | 两轮共 360 帧/模式；两边均无 >25ms 间隔 |
| 单元测试 / 判定集 / 像素探针 / 图层门 | **182/182 / 141/141 / 69/69 / 0 差异** | 最新完整门 |
| 页面对拍羊了个羊 | **0.38% / 0.32%** | 800×997 / 1440×900，当前完整门禁 |
| 页面对拍打砖块 | **1.38%** | 800×997 |
| 页面对拍水果忍者 | **3–4%** | 已知基线漂移（画布动画噪声约 2%） |

### 皇战帧基准（最新：2026-12-15 第 24 轮 A/B，390×844，Chrome headless / SwiftShader）

固定随机种子 `1592594996`、同一帧窗口，六轮交替各采 180 帧（每种模式 1080 帧）；截图区域使用采样时的视觉 `getBoundingClientRect()`，并要求每个 HUD 区域非空且与视口相交。最新报告为 `verify-output/performance/clash-frame-2026-12-15T15-33-01-753Z.json`：

| 指标 | baseline | optimized | 变化 |
| --- | ---: | ---: | ---: |
| Typora frame 中位数 | 3.7ms | 2.3ms | −37.8% |
| Typora frame p99 | 6.6ms | 5.3ms | −19.7% |
| collect 中位数 | 2.3ms | 1.0ms | −56.5% |
| layout build 中位数 | 1.3ms | 1.1ms | −15.4% |
| 样式缓存 | — | hits 76,020 / misses 10,560 | 仅 optimized 臂记录 |

几何、布局几何、牌态等价，`noFullLayouts=true`，五个 HUD 区域像素门全部 PASS。当前 A/B 反映的是第 24 轮完整运行时；更早的样式缓存专项（旧报告 `clash-frame-2026-12-14T21-37-07-351Z.json`，frame 中位 4.1→2.9ms、collect 2.3→1.1ms，样式缓存命中 81,660/92,442）属于历史读数。headless 调度有波动，计时、布局和截图门均在浏览器环境完成，不代表微信设备实测。

> 20ms 帧间隔是 headless 环境的 vsync（约 50Hz），不是引擎算不过来。60Hz 预算 16.7ms、120Hz 预算 8.3ms；当前 3.7→2.3ms 的引擎帧时间仍有明显余量。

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

- 分层门禁（串行执行，避免多个 Chromium/SwiftShader 实例争抢资源污染帧耗时）：
  - `npm run verify:perf:fast`：全量单测、16 个覆盖布局/绘制/字体/合成机制的 conformance 样例、frame-budget，适合每个优化小步后运行。
  - `npm run verify:perf:render`：69 个 pixel probes、layer cache、800×997 与 1440×900 页面像素差。
  - `npm run verify:perf:full`：刷新 runtime-layout 快照后依序跑单测、完整 141 例 conformance、frame-budget、render 项，再跑 hover/fly/screen/viewport/scroll/font/SVG/mask/container/multicol、400 节点压力测试及三款 wx-smoke。
  - 每档逐项打印运行时间、失败项与退出码，并保留时间戳结果与 `verify-output/performance/latest-<tier>.json`；完整门禁较慢，采用里程碑验收时运行。
  - 开始前自动把当前 `src/`、`compat/`、WASM 同步到忽略的 `site/typora/` 测试夹具并重建相关页面，避免对着旧网页包测当前源码；这部分准备时间也单独计时。
  - 完整 Conformance 覆盖 141 例；独立像素渲染默认用 2 个有界 worker 并行，`TYPORA_CONFORMANCE_JOBS=1..8` 可调整。按渲染源码、运行时表、黄金图与 Chrome 版本哈希缓存不变用例；改动绘制依赖时自动失效。帧预算和其它计时门仍严格串行。
  - 浏览器门缺 Playwright 自带 Chromium 时设置 `CHROME` 为本机 Chrome 路径；整套严格串行，勿并行启动以免测量互扰。
- 皇战真帧基准：`npm run bench:game-frame` 自动构建隔离的皇战浏览器夹具，完成 title→deck→battle 路径并预热后采 180 帧；默认 A/B 各两次，可用 `TYPORA_FRAME_TRIALS=2..6` 和固定 `TYPORA_FRAME_SEED` 控制。检查场景状态、同组 HUD 截图/像素、视觉矩形、布局范围及 frame/collect p50/p90/p99；报告和截图分别写入 `verify-output/performance/clash-frame-*.json` 与同名目录。样式缓存比较通过 `__typoraDisableSceneStyleCache` 关闭 viewport-resolved scene-style cache。
- Rust 布局回放：`npm run bench:layout-replay -- --compare <before.wasm>` 捕获固定种子皇战的真实 kernel_step LK2/LKO2 二进制帧序（schema v2：`{version:2, frames:[{treeKey,kind,input,output}]}`），交替回放当前/旧 WASM，逐帧比较输出字节并报告分位耗时；`--input <*.frames.json>` 可复用上次捕获，不依赖实时页面。旧 JSON payload（`payloads.json`/数组）会以 exit 2 明确拒绝并提示重采，不会静默消费。
- `__typora.lastFrame`：
  - `frameMs / tickMs / dirtyMs / scanMs / layoutMs / paintMs / gpuMs`
  - `syncLayoutMs / syncScopes`（同步几何读取触发的布局）
  - `collectMs / drawMs`（scene 收集/绘制）
  - `items / texts / drawCalls / segCount / runBuilds / runHits / atlas`
- `__typoraLayoutTrace`（数组）：每次 Rust 布局的 `{ buildMs, kernelMs, applyMs, containerMs, upserts, nodes }`；2026-12-15 起附带 `visitedNodes / scopeNodes / removed / reset / jsonEncodeMs / wasmCallMs / jsonParseMs / responseBytes / responseNodes / kernelCalls`（`nodes` 仍为 buildRequest 访问节点数；`reset=true` 表示首次 scope 全量）。
- **布局回放口径纠正**：`layout-replay` 的 `target60`（upserts=60）此前是 `reset=true` 的首次 scope 样本；报告现已拆成 `target60Reset` 与 `steadyRows/steadyPooled`，不要把 reset 样本当稳态 delta。Clash 某个 scope 的稳态样本是 `header.battle-top` 约 28 节点/4 upserts（build≈1.2–1.6ms、kernel≈1.1–1.4ms，trace 随宿主波动）；历史文档若统称“60-node”请按此区分。
- `node tools/bench-layout.mjs`：增量布局量具（初始帧 / 文本变宽 / 无变化读几何三段 trace 读数）。
- 门：
  - `node tools/frame-budget.mjs`：空闲重排 0、点击延迟。
  - `node tools/fly-animation.mjs`：飞牌帧数/transform/持续时间，no-preference + reduce；同时把卡槽矩形与原版 Chrome 对拍（≤1px）、检查落点误差（≤6px）和落点像素（首槽亮、其余槽暗）。
  - `node tools/stress-check.mjs --count 400 --backdrop --anim --text --rounds 2`：压力/降频。
  - `node tools/stress-check.mjs --count 300 --anim-all --text --rounds 2`：大量 UI 同屏动画专项（`--anim-all` 让所有卡片跑 transform + color CSS 动画；当前 Typora 回合 p99 80.1ms vs 原版 20.2ms，作为新目标基线）。
  - `node tools/layer-check.mjs`：段纹理与直接绘制逐像素。
  - `node tools/page-diff.mjs --game sheep-sheep`：两个尺寸。
- `node tools/wx-smoke.mjs <game>`：小游戏包浏览器 mock 冒烟；当前版本在 bundle 执行前装 rAF sampler，记录包含最早启动阶段的 180 个过渡间隔，再等待 3.5s 后记录 180 个稳定帧间隔，分位索引为 `floor((n - 1) * q)`；只有稳定帧执行 p99 < 60ms 门，过渡数据保留在报告中用于定位一次性排版/编译。最新本分支完整门报告 `full-2026-12-16T08-17-17-128Z.json` 中三款均 PASS：transition p50/p90/p99/max 为羊 **20/20.1/59.9/959.8ms**、砖 **20/40.1/339.9/539.9ms**、果 **20/20.1/280/1120ms**；steady p50/p90/p99/max 为羊 **20/20.1/20.1/20.2ms**、砖 **20/20.1/20.2/20.2ms**、果 **20/20.1/20.2/20.2ms**（均无 ≥60ms 帧）。单次复跑 transition 数值会波动（只作定位用）；它不替代微信开发者工具模拟器或真机测量。
- 临时 `[typora-diag-*]` / `__diagDirect*` 已全部撤除；后续真机短探针口径与使用纪律见 `docs/WX-PERFORMANCE.md` 第 1 节。

## 3. 已落地优化

### 布局

- fixed 子树局部排版（`layoutPlan`）：布局源按最近 fixed 祖先分组，只排受影响的 fixed 子树；皇战当前热点是 `b#timer` 的 `header.battle-top` 和 `b#elixir-count` 的 `div.battle-bottom`，后者一次提交 60 个节点。
- 同步排版单次化（`layoutVersion` + `clearLayoutSources`）：同一帧重复 `getBoundingClientRect` 不重复整树重排。
- 局部收集（`recollectScopes`）：已存在的 fixed 子树原地刷新 item（几何/样式/文字），只有新可见节点才替换块。
- 同宽文本跳过重排：新旧文本宽度/自然行高一致且单行时只标 paint；宽度不同自动回退。
- 持久 Rust 布局树（session 增量，JSON 协议）：内核按 tree 存节点，JS 只发签名变化的节点（计算样式对象身份 + 直系浅签名 + 父字号 + 视口 + 固有尺寸/跨格），内核合并后整树重排；最新 `layout-replay` 捕获 20 个皇战实战请求，200 轮共比较 4,040 个 payload-round 组合，输出逐字节一致。精确 60-upsert 圣水请求（index 19）一次复测的新/旧 WASM p50/p90/p99 为 **6.875/8.492/10.906ms** 与 **9.125/12.019/14.211ms**；同输入重复回放仍等价，读数会受主机调度影响。此前羊了个羊 scoped 增量帧约 0.5ms；整树变更仍受全树 walk 限制。内核报错/响应异常自动清 session 退回无状态全量。
- 新增节点只让子级成为布局源，父级只标聚合脏（追加 fixed 浮层不再触发整页重排）。
- `textContent` 相同、`classList` 状态未变、CSS 未引用的 `data-*` 都不再标脏。
- 内核：借用请求树、`style_of`/`inline_of` 借出、`text_of` 返回 `&str`，去掉整棵 clone 和逐属性 String 分配。
- 帧级源集合（Round 14–22）：`markDirtySource` 登记 `PAINT_SOURCES`，场景收集、帧末清脏、背景图扫描、布局后清源与 `layoutPlan` 布局源发现都只处理源节点/源列表，避免每帧整树扫描；新增节点/空源列表保留旧回退。`layoutPlan` 实测从每次约 995–1,092 节点扫描降到 0 节点扫描，源检查约 85–90/plan；完整源集合与 A/B 见 Round 14–22 日志。
- 局部子树布局（Round 6/7）：HUD header 选 `.battle-clock`、底栏选 `.elixir-row` 作为盒尺寸与内容无关的局部根，模拟器实测 header 28→5 节点、底栏 60→16 节点，kernel 10–26ms→0–2ms 级（宿主噪声内）。

### 绘制

- 静态段纹理缓存；按 fixed 子树切段，HUD 更新只重建 HUD 小段；大的绝对定位 + transform 子树（卡槽面板）单独成段，首张牌不再连带重建整个 play-ui 的 30 个 item。
- 动画/backdrop/canvas 作为动态项，只重画动态子树。
- 视口裁剪（96px 余量），长列表只收集可见项。
- 字形图集 1024² 自适应 2048；阴影缓存、backdrop 半分辨率。
- Viewport-resolved scene style cache：以计算样式对象身份 + 视口宽高缓存绘制端样式转换；样式级联产生新对象或 resize 时重新计算。样式缓存专项目标报告（历史 `clash-frame-2026-12-14T21-37-07-351Z.json`）中 collect 中位 **2.1→1.0ms（−52.4%）**、frame p99 **12.7→10.0ms（−21.3%）**；原先“跳过相同 inline style 写入”实验因 p99 与缓存段正确性门未通过而撤回。最新皇战 A/B 见 §1。
- Rust 长度/边距热路径：边距与内边距属性名改为静态键，`calc/min/max/clamp` 前缀判断不再创建小写副本；WASM 输出保持逐字节一致，实战回放与六轮页面 A/B 均通过。
- 小画布 `willReadFrequently` + stored-deflate PNG + 缓存；RGBA 无损，PNG 直接写进最终 buffer，省掉 IDAT 的 37KB CRC 拷贝和 chunk 二次复制，96×96 首张编码约 4.0 → 3.1ms；失败时回退宿主原生 `canvas.toDataURL()`。真机已确认颜色正常，点击延迟由 data URL 画布直传解决。
- 画布绘制版本：2D/WebGL 内容未变时跳过整张 `texImage2D`。
- 增量刷新重算祖先世界矩阵：`refreshItem` 沿真实 DOM 祖先链累计 transform/opacity，不再依赖「最近有文字的父 item」；卡槽等无文字元素填充后不会丢掉面板的 `translateX(-50%)`。
- 文字计划键纳入 `node.lines`：screen 隐藏期间内核不给文本行，返回显示后行恢复；键变化才会重建字形计划，避免「盒还在、文字全丢」。
- GPU 计时：`EXT_disjoint_timer_query_webgl2`，无扩展零开销。
- 字形实例化批次与图集局部上传（Round 4/8）：同图集同 tint 字形在 WebGL2 下合并为 `drawArraysInstanced`（无图层 200 卡动画文本画测：字形 draw call 3700→200、总 drawArrays 约 19000→15300）；图集按脏矩形 `texSubImage2D` 局部上传（每帧新增 2 字形、40 帧：区域上传合计约 0.85MB，整图上传约 167.77MB）。
- 渲染器缓存专项：渐变解析缓存（Round 1）、纯平移阴影缓存与 miss 支撑集 scissor clear（动画周期第 2 轮）；与静态段/字形缓存共同覆盖当前渲染热路径。

### 输入与查询

- 输入快路径（Round 10/11/13/23）：`painted` 单次样式查表、hitTest 去重复样式查询、pointermove 未按下单次命中复用、粗指针移动跳过 hover、事件派发跳过无监听祖先、pointerup/click 无树变更且无待排 layout 时复用 hover 命中。
- 简单选择器缓存（Round 24）：tag/#id/.class + 后代/子组合器查询按 scope 缓存，元素结构、id/class、`textContent` 清除元素子节点、伪元素创建/移除时失效；输出数组隔离。皇战 battle 5s A/B（每臂 1757 次查询）legacy scanNodes 2,705,780 → fast 75,460（−97.2%）。

### 微信真机

- data URL 图片绕过解码：canvas `toDataURL` 登记产出画布，wx `loadImage` 命中直接用画布作纹理源（飞行 ghost 第一帧可见，不等 `wx.createImage` 解码）。
- wx 平台关闭文本 DOM 探针（`domProbes:false`）：无真实 DOM 时探针读矩形会触发整树同步排版（真机约 175ms/个新文本），关闭后走 canvas 度量兜底；浏览器探针不变。
- pixelRatio 用真实设备值（画质红线）；直绘共享上下文已启用，删除每帧整图上传。深度缓存对齐 three 初值，VAO 索引恢复不回写设备不可信的 null，真机图标/顺序/点击/飞行均已恢复（见 `WX-DIRECT-ICON-ISSUE.md`）。

### 启动

- runtime/compat 各一个 esbuild bundle；preload 加 `crossorigin` 避免重复下载。
- wasm `instantiateStreaming`（wx fetch shim 走 arrayBuffer 兜底）。
- 冷门 shader 惰性编译；同源码 shader 复用。
- 首击预热：脚本启动 180ms 后用 96×96 画布走两遍 `toDataURL`、解码一次 data URL、上传一次纹理、跑一次 `.animate()`（解析数组关键帧 / offset / cubic-bezier / transform 插值）并读一次 `getBoundingClientRect()`，把 PNG/图像/WAAPI/几何的首次 JIT 与初始化从第一次点牌挪到菜单空闲期。
- G1 启动 shader 预热（Round 20/21）：启动期 7 个 eager program 提前 kick 并可延迟创建 renderer，kick 后 `gl.flush()` 推动后台编译；fresh Chrome A/B 中 ensure 等待约 88–163ms 降到 2.7–4.2ms（编译等待被启动工作隐藏），但首帧总时刻无明确净收益，不宣称总启动时延下降。
- 容器登记按需：只有编译后的 `rules/pseudoRules` 实际带 `container` 元数据（存在 `@container` 规则）时才注册 `afterLayout` 修容器尺寸；当前三款游戏都没有 `@container` 规则，省掉每次布局后整树扫计算样式的成本。brick-breaker trace：首屏 full layout 的 `containerMs` **14–18ms→0**，加载页摘除的 **16ms→0**。
- boot 空白文本延后解析：raw 空白文本不再在 `buildNode` 时逐个调用 `layoutStyleOf(parent)`（此前每次 appendChild 还会失效父/祖先计算样式，导致重复级联），改为整棵树建完后一次性解析；headless profile 中 `resolveComputedStyle` inclusive 约 **294ms→140ms**（单次 profile，机器调度有波动）。
- 结构选择器失效收敛（`compat/src/ui/tree.js`）：按活动 CSS 选择器能力决定计算样式失效范围。无结构伪类时 append/insert/remove 不再清整棵父/子树；仅有 `:first-child` 时 append 不失效、insert/remove 只失效旧/新首元素；class/attr/id 变更只在存在 `:has`/`+`/`~` 时上溯祖先/兄弟。brick-breaker 启动 delta：首帧 forced layout upserts **343→10**，加载页摘除 upserts **330→6**；加载页摘除 trace 合计 **约46ms→13–14ms**（build 13→1–2ms、kernel 16→9–12ms、container 16→0）。
- 字体级度量缓存（`src/text/measure.js`）：`xHeight` 与 `spaceWidth` 按 font+spacing+variant+host 只量一次，之前每段新文本都会重复 `measureText("x")`/`measureText(" ")`。
- CSS 右端复合选择器索引：`resolveComputedStyle` 只对节点 tag/id/class 能命中的规则桶取候选，并保持原规则顺序；传入自定义 rules 数组时仍全量扫描，保证测试/容器查询语义不变。brick 启动 headless profile 中 `matches` 自身约 **35→14ms**、`resolveComputedStyle` 自身约 **21→17ms**（单次 profile，宿主调度有波动）。
- 文本测量下限（brick 启动，headless Chrome）：首屏同步布局 build 约 109–121ms 中 `measure` 约 100–118ms；启动窗口约 103 次唯一 (font,text) 未命中（约 21 个唯一 fontKey），每次约 1ms。微基准显示 91 条中文句子在单一字体首次合计约 16–29ms、预热 166 个唯一字形后再测仅 0.3–0.4ms；按字体分画布/合批只省 `ctx.font` 切换，实测 `measure` 仍约 120ms、无净收益，已回退。后续不把 build ≤70ms 作为短期硬目标，改为约束测量未命中次数/唯一文本不增加并继续压非测量 JS、wasm 与渲染器启动成本。
- Rust 持久 session 热路径（`layout-kernel/src/lib.rs`、`layout-kernel/src/layout.rs`）：session 从 `HashMap<String, Node>` 改为确定性 preorder `Vec<Node>`；增量 upsert 只改文本/样式且父级与 orderIndex 不变时原位替换、不重排；reset 全量先校验是否已是确定性 preorder（借出 path/parent 字符串），是则直接接管否则走确定性重排；`layout::run_nodes` 借出 `&[Node]`，Engine 的 children/path_index 改用 `&str` 借用键，去掉每趟布局约 660 次 path/parent String clone。`layout-replay`（20 payloads × 200 轮，`outputEquivalent=true`）：60-node 圣水 payload p50 **6.527→5.902ms（−9.6%）**、p90 6.817→6.157ms；pooled mean 5.092→4.513ms；reset payload 0 2.717→1.607ms、payload 9 28.15→25.426ms、payload 10 13.305→10.745ms。brick trace 首屏 kernel 约 **25–28ms**，后续 full-tree/scoped kernel 约 **5–7ms**（此前约 7–14ms）。新 WASM SHA-256 `5a6cba73ffcd26b879f67e6cebdfb75c312648c7fd9b23ca6747f67cb6d87252`（472KB）。
- Rust Engine 样式热字段缓存（`layout-kernel/src/layout.rs`）：run_nodes 一次性解析每节点的 `display`、`position`、非 em 的 `fontSize` 与 display_none/out_of_flow/flex/grid 布尔标志，布局过程中不再反复查 serde_json Map/解析字符串；含 em 的相对字号仍按 fallback 老路径。原生 bench（同进程 20 次）：payload 9 的 run **20.045→16.045ms（−20.0%）**、60-node payload 19 **4.459→3.781ms（−15.2%）**；`layout-replay` 对比第 2 轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **6.094→4.986ms（−18.2%）**、p90 6.437→5.232ms、p99 6.833→5.745ms；pooled p90 19.014→15.546ms、p99 27.111→22.677ms。新 WASM SHA-256 `50393d19c6b2cac7f08fd9484ce91a7d9f3f74b9d7269837e15c5fec14770925`（532,719 字节）。
- Rust 长度解析与边界缓存（`layout-kernel/src/style.rs`、`layout.rs`）：`fast_px` 仅对整数 `Npx` 走快速路径，小数/科学计数法仍由 `f32::from_str` 保证与旧实现逐字节相同；Engine 预解析每节点 margin/padding/border 三组长度（不含 `%`/`em` 时一次解析，含则保留运行时 fallback），60 处调用改为 Engine 方法并删除旧 free helpers。`layout-replay` 对比第 3 轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **5.034→3.601ms（−28.5%）**、p90 5.234→3.768ms、p99 5.489→4.165ms；pooled p50 0.317→0.287ms、p90 **15.596→11.422ms**、p99 **22.714→17.308ms**。brick trace 首屏 kernel 最新单次 **24ms**、后续 full-tree kernel 6–7ms。新 WASM SHA-256 `105a85af2294af59227ec95bd7730f8cb9e5680c92ea23ca932bee869efa3837`（539,438 字节）。
- 渲染器启动惰性模糊 shader（`src/gl/renderer.js`）：把 backdrop-filter 与 box-shadow 共享的 BACKDROP_FRAGMENT / BOX_FRAGMENT 两个 program 拆成各自惰性创建，uniform/attribute 位置在首次创建时缓存。brick 标题页实测启动期 program link 总计约 **126→116ms**（backdrop program 约 12ms 不再发生；box 仍需 shadows，按首次使用创建；首帧 group program 保持原惰性）。无行为开关，走原惰性 program 模式；mask/hover/fly/layer/wx-smoke 与完整门全绿。
- Rust StyleText 每节点热样式原文缓存（`layout-kernel/src/layout.rs`）：对 38 个高频样式键在 run_nodes 一次性取原文存入 `StyleText`，布局函数改为 `raw/keyword/resolved_px_key` 取缓存（未列键仍走 `style::text_of` 兜底）。payload 9（306 节点）原本约 9.5 万次 style::text_of 读取，缓存预取约 1.16 万次。`layout-replay` 对比前一轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **3.397→2.784ms（−18.0%）**、p90 3.541→2.942ms、p99 3.713→3.001ms；pooled p90 **10.624→8.630ms**、p99 **16.145→13.659ms**（极小 payload 的首帧预取代价使 pooled p50 从 0.271 略升到 0.301ms）。brick trace 首屏 kernel 最新单次 **23ms**、后续 full-tree kernel 5ms。新 WASM SHA-256 `e1d51fe111fc0511bed4e15ca062c9afdd326c5cfac733100d8ca596025ac50f`（541,435 字节）。
- Rust 热长度预解析（`layout-kernel/src/layout.rs`）：`StyleLengths` 对 19 个长度键（lineHeight/width/height/min/max/top/right/bottom/left/columnWidth/gap/flexBasis/flexGrow/Shrink/order/textIndent）做一次预解析：不含 `%`/`em` 的样式原文在 run_nodes 用 `style::resolved(raw,0,0)` 缓存结果，含 `%`/`em` 留 `Dynamic` 运行时 fallback；同时把 left/right/top/bottom 加入 StyleText。调用点改用 `length_key/resolved_px_key`。`layout-replay` 对比第 6 轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **2.800→2.559ms（−8.6%）**、p90 2.944→2.744ms、p99 3.289→3.049ms；pooled p90 8.667→8.130ms、p99 13.768→12.948ms（极小 payload 的预解析使 pooled p50 从 0.303 升到 0.365ms）。brick trace 首屏 kernel 单次 26ms（波动）、后续 full-tree 5ms。新 WASM SHA-256 `0e96faf0a8a8f9fe1af22b7a3067ce7d89f9d5c0b5bde32c7232de250597d965`（549,835 字节）。
- Rust flex 主轴 clamp 与补键缓存（`layout-kernel/src/layout.rs`）：`clamp_main_size` 从接收原始 style_value 改为接收 `&Engine` + 节点下标，其 boxSizing/minWidth/maxWidth/minHeight/maxHeight 全部走缓存；新增 marginTop/marginBottom 与 gridTemplateAreas/gridAutoFlow/gridAutoRows/gridAutoColumns 的 StyleText 预取并在调用点使用。`layout-replay` 对比第 7 轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **2.563→2.463ms（−3.9%）**、p90 2.830→2.670ms、p99 3.988→3.713ms；pooled p90 8.089→7.808ms、p99 13.341→12.802ms。新 WASM SHA-256 `3d53423e7dafebaf973255ce8b3b09acb1b6ea7ade6a50b42ca28de6a7ef7a20`（550,483 字节）。
- Rust 长度表达系数缓存与 lineHeight 预分类（`layout-kernel/src/layout.rs`）：`CachedLength` 增加 Percent/Em/Rem 系数变体（按 `resolved_single` 的 %→rem→em 顺序缓存系数，运行时乘 basis/font/16），并为空/auto/none/normal 直接缓存 Known(None)；`line_height_of` 改用 Normal/Factor/Absolute/Vanished/Dynamic 预分类，不再每次 parse 字符串。`layout-replay` 对比第 8 轮 wasm（20 payloads×200 轮，`outputEquivalent=true`）：60-node p50 **2.509→2.448ms（−2.4%）**、p90 2.673→2.624ms、p99 2.982→3.014ms（尾部波动）；pooled p50 **0.374→0.320ms**、p90 **7.896→7.670ms**、p99 **12.772→12.423ms**。新 WASM SHA-256 `47669540df82725256b843ff1fbeca2575c44ef0374494cc882ff956aafe0847`（544,419 字节）。
- 渲染器组目标 FBO 校验去除（`src/gl/renderer.js`）：`makeTarget` 增加 `validate` 参数，启动目标（targetA/B、textTarget、sceneTarget）仍校验；`makeGroupTarget` 用 `makeTarget(false)`，且 MSAA/单采样分支不再重复 `checkFramebufferStatus`（有效性由启动时同附件格式的主目标校验保证；`mainTarget === sceneTarget` 判断回退）。brick 浏览器 mock 慢 GL 调用（≥5ms）合计由 **395–467ms** 降到 **130–153ms**，其中 `checkFramebufferStatus` 278–333ms 的宿主停顿消失；conformance 136/136、pixel probes 69/69、mask-check 与三款 wx-smoke 全绿，无画质/格式变化。
- 渲染器启动批量并行 shader 链接（`src/gl/renderer.js`）：启动期 7 个常用 program（rect/poly/inset/texture/gradient/composite/shadowBlit）一次提交 `linkProgram`，用 `KHR_parallel_shader_compile` + 同步等待 `COMPLETION_STATUS_KHR`；无扩展的环境回退原来的逐个同步路径；复用 `shaderCache` 并保留 shader/program 失败诊断；box/backdrop/group/textClip/mask 仍按首次使用惰性编译。独立微基准（fresh Chrome、同组真实 shader 源码，各 3 次）逐个同步 **140.5/183.4/140.4ms**，批量并行 **59.4/66.7/55.2ms**；应用内临时 GL 慢调用（≥5ms）合计由 **130–153ms** 降到 **23ms**（只剩 texImage2D 11ms 与两次 <8ms 查询）。完整门通过；brick mock 启动中位约 1.06s（3 次 995–1074ms，宿主噪声较大）。
- 启动分段实测（brick-breaker，浏览器 mock wx，`wx-brick-breaker-2026-12-14T19-05-20-002Z.json` / 基线 `wx-brick-breaker-2026-12-14T18-42-02-484Z.json`）：首屏同步布局约 324 节点，trace build 约 111–151ms、kernel 约 29–52ms（宿主调度波动）、container 0；首帧 forced layout 343 节点，trace build 3–7ms、kernel 7–14ms、upserts 10（基线 343）；加载页 3s 摘除整树 330 节点，trace build 1–2ms、kernel 9–12ms、upserts 6（基线 330）、总 13–14ms（基线 46ms）。浏览器 mock/SwiftShader 的 `createGLContext` 约 195–376ms、shader `program` 约 132–199ms、首次首个组目标 `makeTarget` 约 285ms（首帧 draw 约 310–354ms）属于宿主/驱动一次性成本，不是设备实测结论；游戏自身首帧回调曾出现 `gameCb=47ms`。

### 动画/兼容

- `prefers-reduced-motion` 只压缩 CSS animation/transition，`Element.animate()` 保持原版行为（飞牌在 reduce 下仍可见）。
- 飞牌门覆盖 no-preference 与 reduce。
- **动画 overlay 渲染样式快路径（2026-12-15，第 1 轮）**：`compat/src/ui/tree.js` 拆出 `baseLayoutStyleOf` 并导出（含 `compat/src/bundle.js`）；`src/page/scene.js` 允许注入渲染态 styleResolver；`src/page/boot.js` 新增 `sceneRenderStyleOf`：缓存节点基态渲染样式，仅把 `node._animatedStyle` 的 `transform/opacity/color/backgroundColor` 叠加进去；出现过其他动画键、`currentColor`、非字符串/数字值则回退原来的完整样式路径。A/B 开关 `globalThis.__typoraDisableAnimatedRenderStyleFastPath = true` 可强制走旧路径（默认关闭开关即启用快路径）。同页 n=300 anim-all/text 的 90 帧窗口 A/B：collect p50 **35.0→5.3ms / 40.3→8.5ms**、frame p50 **50.2→33.4ms / 57.8→51.9ms**，场景样式缓存 miss **59,055 / 59,690 → 0**；300 个动画节点的快/慢渲染样式 JSON 采样完全相等（临时诊断已撤除）。完整门通过；端到端该压测仍受 SwiftShader 的绘制/GPU 时间限制（draw 与 collect 存在重叠），下一步转 shadow cache 与 2D 合批。

## 3.1 下一阶段：大量 UI 同屏动画（2026-12-15 开工）

目标从“启动 + 静态/少量动态 UI”切换到“大量 UI 同屏动画”。本轮先建立基准：

- 命令：`node tools/stress-check.mjs --count 300 --text --anim-all --rounds 2 --json out/ui-anim-css-baseline.json`（1440×900、dpr=1、Chrome headless/SwiftShader，原版 Chrome 与 Typora 同夹具 A/B）。`--anim-all` 让 300 张卡片全部跑 1.2s `transform + color + background-color` CSS 动画。
- 基线（n=300，anim-all + text）：Typora frame 间隔 **p50 40.1 / p90 60.1 / p99 80.1 / max 119.8ms**（>30ms 351/360）、rAF 回调 **p50 48 / p90 60.5ms**；原版 Chrome **p50 20 / p99 20.2 / max 40ms**、回调 0.1–0.2ms。Typora 稳态 `items 75 / drawn 75 / paints +183 每帧 / layouts +0`。
- 对照：n=300 `anim-all` 无文字时 Typora p50 40.1 / p99 100 / 回调 46.4–61ms，说明主要成本不是文字颜色重栅格；n=300 静态文字不放动画时 Typora p50 20 / p99 20.1 / 回调 0.8–1.1ms，通过。既有压力门（n=400，仅 8 张卡片动画 + backdrop + text）仍为 p99 20.1ms / 回调 2.4–2.9ms，PASS。
- 结论：**瓶颈在动画通路/动态绘制，而不是布局或文本静态缓存**。下一轮先用 CDP/CPU profile 拆出 300 卡片动画下每帧的样式更新、collect、GFX/绘制耗时，再按序实现：保留式渲染命令 + 2D 合批；transform/opacity 动画快路径（跳过级联/布局/全树收集）；字形/图集与 opacity 组/阴影专项；布局属性动画需要时再做跨布局样式缓存。
- **第 1 轮（2026-12-15，动画周期）**：CDP/`lastFrame` 归因显示 collectMs 约 22–35ms、样式缓存每秒约 1.8 万次 miss、drawMs 约 6–10ms；实现动画 overlay 渲染样式快路径（见「动画/兼容」）后，collect p50 降到 4–6ms、样式 miss 清零，完整门 `full-2026-12-15T06-36-39-434Z.json` **26/26**（400.9s）。同页 A/B 的 frame 中位数受 SwiftShader draw/GPU 漂移影响，稳定收益体现在 collect/style CPU；端到端 `anim-all` 仍需下一阶段的绘制成本优化（shadow cache 命中动画 transform、2D 合批）。
- **第 2 轮（2026-12-15，动画周期）**：阴影绘制专项优化（`src/gl/renderer.js`）：
  - 纯平移变换的阴影缓存复用：缓存键拆成 `T|localKey`（平移复用）和 `F|localKey|matrix|origin`（完整矩阵回退）；首次平移生成成功且支撑集未出屏时缓存基准纹理与基准平移，后续帧只按平移差做 GPU 纹理位移，不再每帧执行 clear/fill/blur/copy。屏幕边缘导致支撑集被裁剪的首次捕获仍走完整矩阵路径（保持像素语义）；纹理过滤改为 `LINEAR`。
  - 缓存 miss 的 `targetA` 清理只清当前阴影支撑集（shape 包围盒 + blur reach，受 viewport/既有 scissor 约束），不再每个 miss 清整屏。
  - 同页 A/B（n=300 `--anim-all --text`，90 帧窗口，`__typoraDisableShadowTranslationCache` 切换）：平移缓存开启 vs 完整矩阵 —— frame p50 **23.2→35.7ms / 32.2→45.3ms**、draw p50 **12.9→25.6ms / 20.0→32.3ms**、gpu p50 **20.1→30.3ms / 26.6→38.3ms**（同一轮内对比，宿主时间漂移明显，但两组方向一致）。`__typoraDisableShadowScissorClear` 可关闭支撑集 scissor 清理做 A/B。
  - 定向门：unit **134/134**、fly PASS、page-diff **0.29%/0.26%**、hover PASS、layer 0；三款 wx-smoke PASS。完整门 `full-2026-12-15T07-21-32-464Z.json` **26/26**（457.0s）。
  - 测试稳定性修复：Clash 六轮 A/B 的几何比较对 `timer`/`clockRow` 宽度、`elixirCount` x/宽度做内容宽度归一化，并把布局几何改为唯一快照集合比较（事件次数/时间戳不作回归信号）；否则不同 wall-clock 相位触发的额外 timer/elixir layout 会把正常差异误报为几何失败。完整门内 Clash `clash-frame-2026-12-15T07-23-04-813Z.json`：frame 中位 **5.7→4.1ms**、collect **3.4→1.7ms**、p99 **19.7→19.0ms**，性能/几何/HUD 像素门均 PASS。

- **新总周期第 1 轮（2026-12-15）**：渐变解析缓存与 uniform scratch 复用（`src/gl/renderer.js`）：以背景原文 + 背景盒尺寸为键缓存 `parseGradients` 结果（上限 256；`__typoraGradientCacheProbe` 记录 hits/misses；`__typoraDisableGradientSpecCache=true` 回退纯解析 A/B）；`fillGradient` 复用 `Float32Array(32/8)`，不再每帧新建 stop 数组。同页 A/B（n=300 `--anim-all --text`，1440×900，120 帧窗口）：cache vs 每次解析 frame p50 **42.7→46.7ms / 49.5→51.4ms**、draw p50 **24.4→28.3ms / 31.5→32.3ms**；缓存臂每 120 帧 hits=4410 / misses=0。完整门 `full-2026-12-15T08-05-57-065Z.json` 26/26（812.5s）。
- **同轮负结果（未保留）**：尝试把 `run_nodes` 的 StyleText/StyleLengths/样式预处理缓存持久化到 Rust session/Node（L1 样式缓存假设）。`layout-replay` 输出逐字节等价；2000 轮 4-upsert HUD payload p50 **0.213 vs 0.211ms**、200 轮 steady pooled p50 **0.284→0.307ms**，收益在噪声内且大 payload 无收益；已回退 Rust/wasm 改动，未提交。后续 L1 若继续，需要改结构索引/布局几何跳过（或 L4 局部布局），不能只缓存样式原文。

- **新总周期第 2 轮（2026-12-15）**：textContent 同宽快路径缓存与安全失效（`compat/src/ui/tree.js`）：只有规则选择器出现 `:empty`/`:has(`/`::first-letter`/`::first-line` 时 `TEXT_CONTENT_INVALIDATES_COMPUTED` 才为真；无内容依赖选择器时同宽文本更新保留 `_computed` 并跳过 `invalidateComputed()`。节点缓存上次 `(computedStyle, text, width/normalLineHeight)`，旧文本不再重复 measure（仅 style 对象与原文本一致时命中）；正常重排/需要失效时清空缓存。A/B 开关 `__typoraDisableTextContentFastPath=true` 强制旧路径；探针 `__typoraTextUpdateProbe` 记录 measureCalls/cachedOldMeasurements/fastUpdates/invalidationSkipped。定向 A/B（n=300 `--anim-all --text`，每帧更新 300 个 `.note` 同宽文本，80 帧窗口、toggle）：fast/old 对比 measureCalls **29,850/30,225 vs 48,000**、collect p50 **11.3 vs 14.8ms / 11.1 vs 15.2ms**（约 −25%）、frame p50 **91.4 vs 99.5ms / 94.1 vs 102.5ms**（约 −8%）；缓存命中旧度量 17,550/17,775 次，跳过 invalidation 17,775/18,000 次。完整门 `full-2026-12-15T08-22-43-959Z.json` 26/26（846.7s）。

- **新总周期第 3 轮（2026-12-15）**：文字专用 scene 刷新（A-P1-1 后半）：`compat/src/ui/tree.js` 为无失效的同宽 `textContent` 更新打 `_paintTextSource`；同一帧内若本节点已有 class/style/layout 非文本改动则不置位，避免漏算样式；`src/page/scene.js` 抽出 `refreshTextPlan`，treeDirty 分支将 text-only 来源放入 `textOnly`，只重算该 item 的文字计划；普通来源及其后代进入 `fullRefresh` 仍走完整刷新，`clearDirtyTree/clearDirty` 清理标记。A/B 开关 `__typoraDisableTextOnlySceneRefresh=true` 回退完整 refreshItem。定向 A/B（300 个 `.note` 每帧同宽更新，80 帧窗口，toggle）：textscene vs fullscene 的 collect p50 **11.5 vs 12.3ms / 11.2 vs 11.3ms**（小幅）；frame p50 95.1 vs 103ms / 100.9 vs 94.6ms（宿主噪声大）；draw 基本持平。完整门 `full-2026-12-15T08-40-57-066Z.json` 26/26（861.1s）。

- **新总周期第 4 轮（2026-12-15）**：字形图集脏矩形局部上传（A-P1-3）：`src/text/glyphs.js` 在 cellFor 光栅化时按 canvas 后备像素累计本帧脏矩形，`reset/扩容` 置 full；新增 `takeUpload()` 返回 `{full, rect, width, height}`。`src/gl/renderer.js` 新增 `updateTextureRegion`：用 WebGL2 `texSubImage2D` + `UNPACK_SKIP_PIXELS/ROWS` 从源 canvas 偏移裁剪子矩形上传，并复位 pixelStore；`src/page/scene.js` 在首次创建纹理时消费初始 full，版本变化时按 `upload.full/rect` 选择整图或局部上传（`__typoraDisableGlyphAtlasPartialUpload=true` 可 A/B 回退，`__typoraGlyphUploadProbe` 记录 full/region/bytes）。定向 A/B（每帧向可见文本追加 2 个新字符、40 帧窗口、n=20 stress static+anim）：局部 arm **39/40 次区域上传、853,776 / 863,184 bytes**；整图 arm **40 次全量上传、167,772,160 bytes**（每次 1024²×4，约 196× 上传量下降）。frame p50 13.9/18.0 vs 14.8/15.9ms（宿主噪声，字节与上传次数为确定量）。完整门 `full-2026-12-15T08-59-03-236Z.json` 26/26（877.3s）。

- **微信模拟器复测补充（2026-12-15）**：当前源码独立模拟器包（未改 minigame-1）的皇战 HUD trace 显示 `header.battle-top` 28 节点 4-upsert：build 1–2ms、kernel 16–42ms；`div.battle-bottom` 60 节点 14-upsert：build 1–2ms、kernel 32–40ms；scoped 布局帧 layoutMs 29–66ms、frameMs 41–83ms。最大分段是 Rust 内核几何布局（wasmCall），不是 JS build/request 或样式预处理；下一步优先验证减少内核布局范围/次数的改动。详见 [WX-PERFORMANCE.md](WX-PERFORMANCE.md) 4.1。

- **新总周期第 5 轮（2026-12-15）**：宽度变化 `textContent` 替换不误清祖先计算样式（B-P2-3 安全子集）：`compat/src/ui/tree.js` 在“单个 Text 子节点被另一个 Text 节点替换”时保留新 Text 节点语义，但不走 `appendChild` 的 APPEND 结构失效链；只有 `TEXT_CONTENT_INVALIDATES_COMPUTED`（存在 `:empty/:has(/::first-letter/::first-line`）为真时才清本节点/祖先计算样式；元素子节点结构不变，`+`/`~`/`:last-child` 等选择器无需失效。A/B 开关 `__typoraDisableTextReplaceNoInvalidate=true`。桌面完整门 `full-2026-12-15T09-25-33-289Z.json` 26/26（550.0s）。模拟器同场景 A/B（当前源码独立包，未改 minigame-1）：旧 arm 头 HUD upserts **4**、kernel 11–25ms；新 arm upserts **1**、kernel 13–19ms；底部旧 upserts **14**、kernel 21–26ms，新 upserts **11**、kernel 24–30ms；build 均 0–3ms。upserts/计算样式失效下降，但 kernel 几何时间未降（宿主噪声内），再次确认 HUD 尖峰要继续从内核布局范围/几何计算下手。

- **新总周期第 6 轮（2026-12-15）**：局部子树布局（HUD 定时器）：`compat/src/ui/tree.js` 在现有 fixed/absolute scope 内为布局源选择“盒尺寸不依赖内容”的容器（flex row 且宽自动、flex-basis 确定、min-width 非 auto、不换行；普通块流 width:auto；显式宽度；overflow 非 auto/scroll；无百分比 padding；static 候选不含脱流/粘性后代），返回 `locals` 描述。`src/layout/rust-backend.js` 支持 `localRoot` 合成样式（绝对定位到旧盒坐标、margin 清零、旧宽、border-box，height 显式保留/auto 探测），并按合成几何变化重置该 root 的内核 session；trace 增加 `local` 标记。`src/page/boot.js` 调用局部布局并核对旧盒（x/y/w/h 误差 ≤0.02），不一致回退外围 scope，场景按局部 scope 重收。开关 `__typoraDisableLocalScopedLayout=true`。模拟器同包 A/B（当前源码、未改 minigame-1）：禁用局部时 header 28 节点 / 1 upsert / kernel **12–16ms**；启用局部时 header **5 节点 / 1 upsert / kernel 0–1ms**（首次 reset 约 1ms），底栏仍为 60 节点 / 11 upserts / kernel 24–30ms。桌面 browser local 样本也显示 header 28→5 节点、kernel 1.4–3.1→0.3–0.8ms。完整门 `full-2026-12-15T09-54-25-720Z.json` 26/26（539.6s）。

- **新总周期第 7 轮（2026-12-15）**：局部子树布局扩展到圣水行：`compat/src/ui/tree.js` 允许 flex **column** 父级中“显式宽度”的交叉轴候选（`.elixir-row`；主轴上的 min-width:auto 仍只对 row 父级保守拒绝），使底栏圣水计数更新只重排 16 节点的 `.elixir-row`，不再重排 60 节点的 `div.battle-bottom`。模拟器同包 A/B：禁用局部时 header 28 节点/1 upsert/kernel 10–16ms，底栏 60 节点/11 upserts/kernel 21–26ms；启用局部时 header **5 节点/1 upsert/kernel 0–2ms**，底栏 **16 节点/11 upserts/kernel 1–2ms**。桌面浏览器候选验证：`.elixir-row` 局部 16 节点/kernel 0.4ms vs 非局部 60 节点/kernel 3ms，盒结果一致。完整门 `full-2026-12-15T10-05-55-121Z.json` 26/26（501.7s）。

- **新总周期第 8 轮（2026-12-15）**：字形实例化批次（2D 合批第一段）：`src/gl/renderer.js` 新增惰性创建的 `GLYPH_BATCH` 着色器与批次 VAO；WebGL2 有 `drawArraysInstanced`/VAO 时，同图集同 tint 的多个字形 quad 合并为一次 `drawArraysInstanced`（逐实例矩形/UVRect/clamp，逐顶点仍走 4 顶点 TRIANGLE_STRIP，三角剖分与混合顺序保持逐 quad 一致）；单字形、WebGL1 无实例化能力、tint 不一致或 background-clip 文本路径保留原逐 quad 路径；新增 `__typoraDisableGlyphBatch` A/B 开关与 `__typoraGlyphBatchProbe`（batches/batchedQuads/fallbackCalls/fallbackQuads）。A/B（无图层 200 卡片动画文本压测、2s 窗口交替）：字形 draw call **3700→200**、总 `drawArrays` **约 19000→15300（-19.4%）**；drawMs p50 1.3→1.3–1.4ms（CPU 读数无显著变化，收益以 draw call 计）。完整门 `full-2026-12-15T10-22-57-497Z.json` 26/26（610.3s）。

- **新总周期第 9 轮（2026-12-15）**：增量布局请求跳过隐藏后代：`src/layout/rust-backend.js` 的 delta `buildRequest` 默认不为 `display:none` 子树的后代发送骨架条目，只保留隐藏根（父节点 inline 仍可解引用），会话差异负责移除旧后代，`applyBoxes` 统一归零；非增量请求保留原骨架以维持判定/回退路径；开关 `__typoraDisableHiddenSubtreePrune`。桌面/模拟器节点 A/B：标题→卡组隐藏标题 scope **100→1**、卡组 scope **306→273**；卡组→对局 full body **617→106**（hidden title/deck 后代不再入请求）；可见屏盒结果不变。模拟器该轮切屏帧时间受宿主负载漂移主导（同一 enabled 开关两次标题→卡组 602/763ms vs disabled 389ms，且后次更慢），不把帧时间当成本轮净收益；请求节点减少是确定性结果。完整门 `full-2026-12-15T10-41-57-587Z.json` 26/26（395.9s）。

- **新总周期第 10 轮（2026-12-15）**：输入命中热路径：`compat/src/ui/tree.js` 的 `painted` 合并为一次 `layoutStyleOf`；`compat/src/ui/events.js` 的 `hitTest` 不再在 `painted` 之后再取一遍 display/visibility，`onTouchMove` 对未按下移动只做一次命中并同时供 hover 与 pointermove target 复用（开关 `__typoraDisableInputFastPath` 回退，探针 `__typoraInputProbe` 记录 hitTestCalls/nodesVisited）。stress 页面 1440×900、400 次同点 pointermove A/B：legacy **178.3–194.5ms / 2 hitTest/事件 / 322 节点/事件**，fast **90.1–92.7ms / 1 hitTest/事件 / 161 节点/事件**（约 2× handler 速度、访问节点减半）；painted 语义保持（hidden/display:none/visibility:hidden）。完整门 `full-2026-12-15T10-51-24-589Z.json` 26/26（695.7s）。

- **新总周期第 11 轮（2026-12-15）**：粗指针（触摸/无 hover 设备）移动时跳过 hover 命中：`compat/src/ui/events.js` 在 `coarsePointer` 下清理已有 hover 后不再为 `.hover` 做 `hitTest`；拖动（`pressed` 已确定）时零命中测试。wx 平台 `pointerCoarse=true`，`refreshHover` 原本就已跳过；`__typoraDisableCoarseHoverSkip` 可回退，`__typoraForceCoarsePointer` 仅诊断。stress 页强制粗指针 + 卡片 pointerdown 后 400 次 pointermove A/B：legacy **89–106.7ms / 1 hitTest/事件 / 163 节点/事件**；新路径 **1.7–2.2ms / 0 hitTest / 0 节点**（目标 pointermove 派发与业务 handler 仍保留）。完整门 `full-2026-12-15T11-04-19-922Z.json` 26/26（536.1s）。

- **新总周期第 12 轮（2026-12-15）**：空闲帧脏检查 O(1)：`compat/src/ui/painter.js` 的 `isDirty(root)` 直接读布局根的 `dirty.paint/layout` 聚合标志（`markDirty`/`markDirtyAggregate` 已负责传播），不再每帧递归扫描整棵树；旧递归保留在开关 `__typoraDisableFastIsDirty` 后。1093 节点干净树 50,000 次调用微基准：legacy **1183.9–1361.9ms**、fast **0.25–2.83ms**；深层节点 `markDirty('paint'/'layout')` 后根聚合仍检测到。皇战卡组页强制刷新 A/B（当前 fixture）：`dirtyMs` 中位 legacy **0.8–1.0ms** → fast **0.0ms**；强制刷新时的 frameMs 受布局/绘制主导，不混作总帧收益。完整门 `full-2026-12-15T11-19-30-134Z.json` 26/26（743.7s）。

- **新总周期第 13 轮（2026-12-15）**：事件派发快路径：`compat/src/ui/tree.js` 对普通合成事件直接赋字段（真实 `Event` 仍用 defineProperty），`dispatchEvent` 在无监听者/无 `on*` 处理器的祖先上不再逐层设置 `currentTarget`、也不再复制空监听数组；开关 `__typoraDisableDispatchFastPath`。20 层祖先链、根上一各 `pointermove` 监听、20,000 次冒泡派发微基准：legacy **196–212ms** → fast **49–56ms**；`once`、中途 `stopPropagation`、根 `on*` 处理器语义检查通过。完整门 `full-2026-12-15T11-37-04-047Z.json` 26/26（558.2s）。
  - 排除记录：lineHeight:normal 的 probe 复用未命中（皇战卡组计算值全为 `1.5`）；尝试用 normal probe 解析推导显式 line-height 1.2/1.5/2 的 ascent，实测偏差 0.1–1.75px，已放弃未提交。

- **新总周期第 14 轮（2026-12-15）**：场景脏帧绘制源集合（S1 轻量版）：`compat/src/ui/tree.js` 的 `markDirtySource` 把源登记进本帧 `PAINT_SOURCES`，新增 `takePaintSources()`；`boot.js` 在 layout 后取走并在 scene 传入；`scene.js` 当本帧源全部是已有 item 的元素时直接使用该列表，跳过整树 `_paintSource` 扫描，遇到新节点或列表为空则回退旧扫描。新增 `__typoraPaintSourceProbe`（scanFrames/scannedNodes/trackedFrames/trackedSources）与回退开关 `__typoraDisablePaintSourceList`；`bundle.js` 与 `tools/build-game.mjs` 补导出。皇战 battle 5s 窗口交替 A/B：legacy **224–243 次整树扫描 / 140,896–152,847 访问节点**，fast **0 次扫描 / 245–246 次 tracked 帧（约 10 源/帧）**；collectMs 各窗口读数 **1.0/1.0/1.6ms → 0.7/0.8/0.6ms**，frameMs 各窗口 **2.7/2.2/3.5 → 1.9/2.5/2.6ms**（宿主噪声大，扫描节点数为确定性指标）。完整门 `full-2026-12-15T11-51-50-455Z.json` 26/26（551.0s）。

- **新总周期第 15 轮（2026-12-15）**：脏帧清标记走源集合（S1 后半）：`compat/src/ui/tree.js` 新增 `clearDirtyNodes(sources, root)`，只清本帧源及其祖先链（含 `dirty.layout/paint`、`_paintSource/_styleSource/_paintTextSource`），`removeChild` 的纯聚合脏登记到 `DIRTY_AGGREGATE_ROOTS`；`boot.js` 把 layout 后取到的源列表作为 `clearDirty` 回调传给 scene；scene 在 `treeDirty` 帧优先走该回调，源列表为空时回退 `clearDirtyTree` 全树递归。开关 `__typoraDisableTrackedDirtyClear`，探针 `__typoraDirtyClearProbe`（trackedFrames/fullFrames/fullClearNodes）。皇战 battle 5s 交替 A/B：legacy **250/163/250 帧全树清理、385,250/251,183/385,250 节点**；fast **0 全树清理、251/241/251 tracked 帧**；frameMs 各窗口 **2.3/2.1/2.8 → 2.2/1.7/1.2ms**（宿主噪声大；被清节点数是确定性指标）。完整门 `full-2026-12-15T12-03-48-805Z.json` 26/26（598.2s）。

- **新总周期第 16 轮（2026-12-15）**：背景图帧内扫描也改走源集合：`compat/src/ui/tree.js` 新增 `peekPaintSources()` 供 boot 在 layout 前取得本帧源；`src/page/background-images.js` 的 `scanDirty(root, styleReader, sources)` 在 `root._paintSource` 时仍整树扫描，否则只处理源列表里已挂载的元素；`src/page/boot.js` 传入源列表，开关 `__typoraDisableBackgroundSourceScan`，探针 `__typoraBackgroundScanProbe`。皇战 battle 5s 窗口 A/B：legacy **118–251 次全树扫描、181,838–386,791 节点**；fast **0 全树节点、236–250 次源扫描、2,371–2,512 源节点**（root 整树扫描 0 次）；`lastFrame.scanMs` 0.4/0.3/0.1 → 0/0/0。完整门 `full-2026-12-15T12-15-49-205Z.json` 26/26（661.7s）。

- **新总周期第 17 轮（2026-12-15）**：布局后清源也改走源列表：`compat/src/ui/tree.js` 的 `clearLayoutSources(node, sources)` 在传入源列表时只清这些源上的 `dirty.layout`，旧“整树递归找 `_paintSource`”保留为回退；`src/page/boot.js` 在 `runPendingLayout` 末尾用 `peekPaintSources()` 传入（列表为空则回退旧扫描）。新开关 `__typoraDisableLayoutSourceClear`，探针 `__typoraLayoutClearProbe`（sourceCalls/sourceNodes/fullCalls/fullNodes）。桌面皇战标题→卡组→对局并等待 6s 的 A/B：legacy 整树递归 **28,836 次节点访问**；fast **17 次 sourceCalls、2,496 个源**，fullCalls/fullNodes **0**（节点访问约 91% 减少）。完整门 `full-2026-12-15T12-28-30-331Z.json` 26/26（603.9s）。

- **新总周期第 18 轮（2026-12-15）**：切屏文字探针合并：`src/text/measure.js` 把同一文本的 normal 与显式 line-height 两次 DOM 探针合成一个 wrapper/文本节点顺序测量（先量盒再插零尺寸 marker；显式行高量盒前取下 marker）。本地 42 组 font×text 与旧双 wrapper 逐位对比 0 差异；开关 `__typoraDisableCombinedMeasureProbe`，探针 `__typoraMeasureProbe.probeWrappers/pairedProbeBuilds`；无 DOM 的小游戏先走早退。桌面皇战标题→卡组 3 轮交替 A/B：probeWrappers **164 → 82**（pairedProbeBuilds 82）；clickToDeck 中位 **279 → 265ms**，layout trace sumBuild 中位 **105.6 → 109.2ms**（宿主噪声内，不宣称内核耗时下降）。首跑完整门时宿主 VBCSCompiler 占满 CPU，wx-smoke 两处 p99 噪声失败；负载回落后复跑完整门 `full-2026-12-15T13-05-48-498Z.json` **26/26（494.0s）**。

- **新总周期第 19 轮（2026-12-15）**：动态样式失效分类补全（B-P1-3）：`compat/src/ui/tree.js` 的 `LAYOUT_PROPS` 与 Rust 内核实际读取键对齐，补入字体/度量（fontSize/fontFamily/fontWeight/fontStyle/fontStretch/lineHeight/letterSpacing/wordSpacing/fontVariant*/fontFeature*/fontKerning/textTransform/textIndent/textAlign/verticalAlign/whiteSpace/direction/wordBreak/overflowWrap/textOverflow/webkitLineClamp）、flex/grid（flexBasis/flexWrap/order/alignSelf/alignContent/justifyItems/justifySelf/grid tracks/areas/auto/start-end/rowGap/columnGap）、盒模型/列/表格/边框（boxSizing/aspectRatio/containerType/float/clear/overflowX/Y/columns/columnCount/columnWidth/border widths/borderSpacing/borderCollapse）等；`Style.removeProperty` 按同一张表分 layout/paint，且删除布局属性会标 layout；`removeAttribute` 改为与 `setAttribute` 镜像（markDirty style+layout），不再只标 paint。新增 4 个单测（字体类、内联字体/网格属性、removeProperty、removeAttribute），unit **138/138**。旧手写集合与旧失效路径保留为 boot 前开关 `__typoraDisableLayoutPropClassification` 的 A/B 回退。皇战标题→卡组→对局+4s 两轮 A/B：新旧分类的 `stats.layouts` 完全相同（标题→卡组 1、卡组→对局 1、对局 4s 6）；未观察到新增布局触发，正确性修复不引入布局回退。期间宿主高负载使 fly/stress/game-frame 的计时/快照门噪声失败，负载回落后最新完整门 `full-2026-12-15T14-05-02-472Z.json` **26/26（486.1s）**。

- **新总周期第 20 轮（2026-12-15）**：启动期 shader 编译与首屏工作重叠（G1 第一阶段）：`src/gl/renderer.js` 把 7 个 eager program 拆成 `kickRendererPrograms`（只 compile/link，不查状态与 location）与 `waitRendererPrograms`（首次 ensure 时才等待 COMPLETION_STATUS_KHR、校验并查 location），program 批次按 gl 缓存、dispose 时与 shaderCache 一并清理；新增 `createDeferredRectRenderer`（Proxy 门面，首次访问 renderer API 时才创建真实 renderer，透明转发 `setDirectPresent/texBase/gpuMs/dispose`）。`src/page/boot.js` 在 createGLContext 后尽早 kick；仅当存在 `KHR_parallel_shader_compile` 时启用延迟 renderer，否则保持旧同步路径；开关 `__typoraDisableDeferredRenderer`，探针 `__typoraShaderProbe`（kickAt/submitMs/waitStartAt/waitEndAt/waitMs/overlapMs/kickedEarly/parallel/programs）。fresh Chrome 每模式两次（禁用 shader disk/program cache）A/B：legacy 程序等待 **70.2/78.1ms**；deferred kick 与 ensure 之间运行 **246.1/277.3ms** 其他启动工作，ensure 时剩余等待 **46.5/47.9ms**（kick 提交 0.6–0.9ms），约 **25ms** 编译等待被隐藏在启动工作之后；总首帧在 SwiftShader 与宿主负载下无明确净收益（另两轮 legacy 68–74ms vs deferred 47–48ms，跨样本首帧均值约 919 vs 917ms），因此不宣称总启动时延下降。完整门 `full-2026-12-15T14-20-19-136Z.json` **26/26（734.7s）**。

- **新总周期第 21 轮（2026-12-15）**：G1 第一阶段补齐 `gl.flush()`：上一轮 kick 后编译命令可能停在命令缓冲里，直到 ensure 查询状态才送达，导致 47–48ms 等待只是被推迟而没有真正后台推进。`kickRendererPrograms` 在提交 link 后调用 `gl.flush()`（只提交不等结果；失败保持原语义）。fresh Chrome（禁用 shader disk/program cache）A/B：legacy 程序等待 **88.5/162.7ms**；deferred 在 kick 与 ensure 之间有 **564.9/382.7ms** 其他启动工作，ensure 时剩余等待 **4.2/2.7ms**（kick 提交 0.9–1.0ms），程序编译等待几乎全部被隐藏。首帧总时刻仍在宿主负载噪声内（legacy 1428/1567ms vs deferred 1590/1411ms），不宣称总启动时延下降。完整门 `full-2026-12-15T14-34-32-983Z.json` **26/26（646.2s）**。

- **新总周期第 22 轮（2026-12-15）**：布局源发现改走帧级源集合：`layoutPlan` 不再对整棵树做 DFS 找 `dirty.layout && _paintSource`，而是遍历本帧 `PAINT_SOURCES`，只保留挂载在当前 root 下的 layout 源；祖先本身是布局源时抑制后代源，保持旧 DFS 的剪枝语义。开关 `__typoraDisableSourceLayoutPlan`，探针 `__typoraLayoutPlanProbe`（calls/sourcePlans/scanPlans/scannedNodes/sourceChecks/planSources/totalMs）。皇战标题→卡组→对局+6s 两轮 A/B：legacy 每次 plan 扫描 **17,467–23,867 节点 / 16–24 plans（约 995–1,092 节点/plan）**，总计 **5.4–9.2ms**；fast 扫描节点 **0**，**16–17 plans** 共检查 **1,440–1,445 个源（约 85–90/plan）**、planSources 19–20、总计 **2.6–3.2ms**（每 plan 约 0.16–0.19ms vs 0.34–0.38ms；两臂 HUD 定时器相位不同导致 planner 调用次数不同，节点/源计数为每 plan 对照）。完整门 `full-2026-12-15T14-49-22-952Z.json` **26/26（772.3s）**。

- **新总周期第 23 轮（2026-12-15）**：无副作用点击的 hover 命中复用（输入 P1）：`compat/src/ui/tree.js` 新增 `MUTATION_EPOCH`（`markDirtySource` 与 `removeChild` 等树变更递增；导出 `mutationEpoch()`）；`compat/src/ui/events.js` 在 pointerup/click 派发前记录 epoch，派发后若 epoch 未变且 root 没有待排 layout，则 `refreshHover` 直接复用 pointerup 的命中结果，省掉一次同步 `flushLayout + hitTest`；有 DOM/样式改动或待排 layout 时仍走旧的重新命中路径。开关 `__typoraDisableRefreshHoverFastPath`。在皇战页注入一个无副作用点击的固定按钮做 A/B：legacy 每次点击 **3** 次 hitTest，fast **2** 次，四次交替点击 handler 均触发（clicks 1→4），root layout 均保持 clean；有 DOM 重建的点击由 hover-check 门覆盖并保持旧刷新语义。完整门 `full-2026-12-15T15-09-15-562Z.json` **26/26（731.3s）**。

- **新总周期第 24 轮（2026-12-15）**：简单选择器结果缓存（battle `querySelector` 热路径）：`compat/src/ui/tree.js` 对 tag/#id/.class + 后代/子组合器（无属性/伪类/兄弟选择器）的查询按 scope 缓存 `querySelector`/`querySelectorAll` 结果；输出数组对调用方复制，不让外部改动污染缓存。元素结构、id/class、`textContent` 清除元素子节点及伪元素创建/移除时整体失效（新增 id accessor；`invalidateSelectorCache` 版本号）；开关 `__typoraDisableSimpleSelectorCache`，探针 `__typoraQueryProbe`。皇战 battle 5s A/B（每臂 1757 次查询）：legacy **scanCalls 1757 / scanNodes 2,705,780**；fast **cacheHits 1708 / cacheMisses 49 / scanCalls 49 / scanNodes 75,460**（节点遍历下降约 **97.2%**）；`lastFrame` frameMs legacy 2.3/2.1 vs fast 1.6/1.9ms（宿主噪声内，方向一致）。新增 2 个缓存失效/数组隔离单测，unit **140/140**。完整门 `full-2026-12-15T15-27-54-565Z.json` **26/26（608.6s）**。
- **排除项（未提交）**：Rust session 惰性 path→index 在 `layout-replay` 19 个真实 delta×100 轮上输出等价但无收益（t1 313 个 in-place upsert p50 1.683→1.802ms、steady pooled p50 0.261→0.3ms）；DOM 探针 marker 全程存在在 lineHeight 0px 等边界改变显式行盒（912 组中 171 组差异），未采用。

- **独立性能工作树第 1 轮（2026-12-16，worktree `typora-perf` / 分支 `perf/engine-perf-20261216`）**：`src/gl/renderer.js` 两处渲染热路径优化（各自带默认关闭开关的语义是「关掉回退旧行为」：`__typoraDisableGlyphClipReuse` / `__typoraDisableShadowLocalCapture`）：(1) **字形裁剪链复用**：新增 `clipStencilReady` 追踪 drawTarget 上 stencil 是否装着 lastClips；`scene.drawItem()` 刚设过同一裁剪链时 `draw()` 不再重复 `setClip`（旧路径每项重复 clear stencil + 逐层 fill 圆角遮罩），并在帧 clear/组栈切换/ownGroup 清目标/组合成/图层切换时失效状态；(2) **视口边缘平移阴影本地完整缓存**：`translationOnly` 且支撑集被视口裁切的阴影，把渲染坐标系平移整数 px 后在 targetA 内完整生成并写入 T 缓存（仅整数 PS；支撑集超视口/分数 PS 走旧路径），避免边缘卡片阴影每帧重跑 6 趟模糊与纹理新建/淘汰。同页/同夹具 A/B（300 卡片 `anim-all+text`，1440×900，Chrome headless/SwiftShader，Steady 12–60 帧均值）：每帧 GL 调用从 `clear 99.5 / useProgram 420 / drawArrays 385 / bindFramebuffer 332.5 / uniform 4049` 降到 `44 / 221 / 186 / 148 / 2692`（单开裁剪复用已降到 `64.5 / 385 / 350 / 332.5 / 3594`）。`stress-check --count 300 --anim-all --text --rounds 1`：Typora frame p50/p90/p99/max **20/20.1/20.1/20.1ms**、>30ms **0/180**，rAF 回调 p50/p90/p99 **10.7/12.5/15.2ms**，PASS（原版 p99 39.9ms；修改前本机三轮基线 p50/p90/p99 20.1/40/60ms、回调 21.8/30.4ms、FAIL）。rebase 到 `3c33dce` 后已通过完整门 `full-2026-12-16T08-17-17-128Z.json` **27/27（735.2s）**：unit 182/182、runtime 141/141（节点 1006）、conformance 141/141（含 elixir-bar-charge）、pixel probes 69/69、layer 0 差异、page-diff 羊 0.38%/0.32%、frame-budget、皇战六轮 A/B（collect 中位 8.1→4.0ms、frame 中位 10.8→6.9ms、frame p99 34.8→24.8ms，几何/像素门 PASS）、fly/screen/viewport/scroll/touch-scroll/font/SVG/mask/container/multicol、stress n=400 2 轮与三款 wx-smoke（steady p99 20.1/20.2/20.2ms，均 glyph full-atlas=true）全部 PASS；三轮 `anim-all` 压力门 PASS（`out/stress-post3.json`，typora p99 40.1ms ≤ 48.11ms、>30ms 34/540，原版 p99 40.1ms、>30ms 81/540；相对修改前三轮 p99 60ms/>30ms 197/540 改善，但 p99 仍与本机原版持平，不宣称稳定到 20ms）。**未验证**：微信开发者工具模拟器/真机、九款全矩阵、iOS JSVM；本分支未 push/未合并，验收由 Chief 统一执行。详细 A/B 与瓶颈分析见 [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md)。
- **T13 轮（2026-12-16，worktree `typora-perf` / 分支 `perf/next-round-20261216`，基于 `dccb58d`）**：现场 profile（皇战 390×844，warmup 4.5s，180 帧，`out/t13-profile-clash-baseline.json`）显示稳态 `collectMs` 中位 **2.0ms** / 均值 2.05ms，占 `frameMs` 均值 3.61ms 的 57%，且 175/180 帧 `layoutKind=none`、未触发 fullCollect——成本来自游戏 `updateHud()` 每帧对 10 段圣水条无条件 `style.setProperty('--p', 相同值)`，而 `compat/src/ui/tree.js` 的 `Style` Proxy setter 缺同值空操作判断：每次写入都 `markDirty` + `invalidateComputed`，导致每帧 10 个源 / 20 个 item 被重收（`liveCount=20`、静态段 32）。改动：Style setter 在「同键同原始值（`key in _values && _values[key] === value`）+ 非 `TRANSITION_ANIMATABLE` 键 + 非 boot 规则拍平键（`_bootRuleKeys`）」时直接返回，不标脏、不失效计算样式、不删除内联覆盖（浏览器空操语义）；`_inlineBackground` 标记更新提前到跳过判断之前保持旧语义；回退开关 `__typoraDisableStyleNoopSkip`；新增 `compat/test/style-noop-skip.test.js` 6 条（自定义属性同值不标脏/值变失效、普通键同值不标脏/值变 layout、boot 规则拍平键写同值仍转真内联、background/backgroundImage 同值重写仍刷新 `_inlineBackground`、过渡键同值维持旧路径、开关回退旧行为）并接入 `npm test`。交替臂 A/B（同一构建、每臂新开页、同 seed 1592594996、180 帧，旧臂 `__typoraDisableStyleNoopSkip=true`，`out/t13-ab-{old,new}-{1..3}.json`）：`collectMs` p50 **2.1–2.2 → 0.7–0.8ms**（均值 2.18–2.36 → 0.74–0.80ms，约 −65%）；`frameMs` p50 **3.8–4.1 → 1.8–2.0ms**（均值 4.08–4.37 → 2.17–2.32ms，约 −48%）；`drawMs` p50 1.6–1.7 → 1.0–1.1ms；`liveCount` 20 → 2（175/180 帧）、静态段 32 → 14；`layoutKind=scoped` 帧数（5/180）与布局 trace（battle-clock ×4、elixir-row ×1）两臂一致；frame p99 两臂均 9.8–11.7ms（每秒 timer/elixir 的 scoped layout 帧重建静态段主导，不构成回归）。门禁：`npm test` **205/205**；`dynamic-render-check` 21/21、`dynamic-input-check` 7/7、`dynamic-layout-check` 29/29；完整门 `full-2026-12-16T12-11-37-753Z.json` **27/27（613.1s）**：unit 205/205、runtime 143/143（节点 1020）、conformance 143/143（含 elixir-bar-charge、float-inline-wrap）、pixel probes 69/69、layer 0/714400、page-diff 羊 0.38%/0.31%、frame-budget PASS（空闲重排 0/s、空闲重绘 50/s、空闲帧中位 1.2ms/p90 2.2ms、点击重绘 8/8、点击中位 13.4ms/p90 16.9ms）、皇战六轮 A/B（`clash-frame-2026-12-16T12-16-39-794Z.json`，style cache 两臂均含本轮改动）collect 中位 **1.1→0.7ms**、frame 中位 **2.4→1.9ms**、frame p99 **19.6→11.7ms**、geometryEquivalent/layoutGeometryEquivalent/cardStateEquivalent/noFullLayouts=true、5 HUD 像素门 PASS、stress n=400 2 轮 PASS（typora p99 20.2ms ≤ 25.23ms、>30ms 0/360）、三款 wx-smoke PASS（steady p99 20.1/20.2/20.2ms、transition p99 59.9/280/320ms 仅诊断）与 hover/fly/screen/viewport/scroll/touch-scroll/font/SVG/mask/container/multicol 全 PASS。**未验证**：微信开发者工具模拟器/真机、九款全矩阵、iOS JSVM。**下一假设**：每秒 1 次的 timer/圣水计数 scoped layout 帧里 `recollectScopes` 仍对范围内未变 item 逐个 refreshItem 并丢弃其所在静态段（`runBuilds 3 / buildRun 约 3.8ms`），使 frame p99 约 10ms；下一步做「scoped 布局帧只刷新真正变化的 item、保留未变 item 的静态段」以压尾帧。

- **T14/S7 渲染性能理论上限审计（2026-12-16，分支 `perf/theoretical-limit-audit`，基于 `5bea7e3`；仅审计，不改生产代码）**：口径=Chrome headless/SwiftShader（Windows，390×844，seed 1592594996，Typora 与同页原版 DOM 对照）；计时测量持 `.team/chrome.lock` 独占（owner=性能官；task=S7/T14；quiet=1；窗口 2026-12-17 00:05–00:13），开始前确认 slots 为空，结束已删除锁；审计脚本 `out/t14/{steady,transition,glyph-bench,glyph-sdf-micro}.mjs` 与报告 `out/t14/{steady-typora,steady-original,transition-typora,transition-original,glyph-frame,glyph-sdf-micro}.json` 均在忽略的 `out/`（不提交；夹具源码 `out/glyph-audit-src/`）。**判定：未达理论上限，目标保持 active。**
  - **① 稳态帧分段（皇战对战，warmup 4.5s 后 180 帧 ×3）**：Typora 全部帧 frame p50 **1.6** / p90 2.0–2.1 / p99 **6.8–8.1（中位 7.2）** / max 7.1–8.7ms；collect p50 0.6 / p99 1.5–1.8、draw p50 0.9 / p99 3.3–3.9、layout 仅 5 帧 scoped（sum 9.7–11.5ms）；interval p50 20 / p99 20.4–20.6 / max 20.7ms（无掉帧）；rAF 回调 p50 7.3–7.4 / p99 12.9–14.6ms。排除 scoped 事件及其次帧的 170/180 clean 帧：frame p50 1.6 / p90 1.9–2.0 / p99 **2.2–2.4** / max 2.3–2.8ms，collect p50 0.6 / p99 0.9–1.0，draw p50 0.9 / p99 1.3。**scoped 慢帧**：5/180（2.8%）= 4× `#battle-clock`（源 `b#timer`，5 节点 local scope：trace build 0.7–1.5 / kernel 0.3–0.5 / apply 0–0.1，layoutMs 1.2–2.2，collect 1.2–2.4，draw 3.1–3.9，runBuilds 3 / buildRun 2.3–4.5ms）+ 1× `.elixir-row`（源 `b#elixir-count`，26 节点 local reset：build 2.1–2.3 / kernel 0.8–1.1，layoutMs 3.9–4.2，collect 0.7–1.4，draw 2.2–3.0，runBuilds 1 / buildRun 1.5–2.0ms）；scoped 帧本身 6.1–8.7ms，**紧跟的下一帧**因静态段被丢弃重建再付 runBuilds 2（2.3–5.5ms / buildRun 1.5–2.6ms；segCount 11→14），双帧合计 **9.8–12ms/事件**（scoped 帧占总帧时 10.2–11.5%，双帧占 **15.2–17.3%**，平均 ~10.5ms/事件）。5 次 scoped 事件均伴随图集新增 cell（timer/圣水新数字/颜色），clean 帧图集不变。**原版 DOM 同场景**（3 次）：interval p50 20 / p90 20.1 / p99 20.4–20.5 / max 20.5–20.7ms（无掉帧），rAF 回调 p50 4.9 / p99 6.3–6.9ms，CDP Performance（180 帧）：Task 6.03–6.25ms/帧、Script 4.98–5.04ms/帧、Layout 0.17–0.19ms/帧（30.8–34.5ms 合计）、RecalcStyle 0.28–0.29ms/帧（50.4–52.5ms 合计，layoutCount/styleCount 各 ≈1/帧）；即原版 DOM 浏览器样式+布局均摊 **0.45–0.48ms/帧**。差距：clean 帧 Typora 引擎 p50 1.6ms ≈ 原版浏览器渲染均摊（~0.46ms）的 3.4×，p99 2.2–2.4ms 略超 60Hz 预算 10%（1.67ms）；scoped 双帧尖峰（p99 7.2ms）是稳态 tail 主因；Typora rAF 回调 p50 7.3 / p99 14.5ms 比原版 4.9 / 6.7ms 高约 +2.4 / +7.8ms。**T13 下一假设可回收量化**：若 scoped 布局帧只刷新真正变化的 item（timer/elixir 文本）并保留未变 item 的静态段（避免 3 个静态段重建及次帧二次重建），collect 可省 ~1–1.7ms（回到 ~0.6–0.7）、draw/buildRun 可省 ~2.3–4.5ms、次帧 2.3–5.5ms 大部分消失 → 每次事件 ~10.5→**~3.5–4.5ms**（余下为真实局部布局 1.2–2.0 与必要重建），全窗口省 ~30–35ms（~总帧时 10%），稳态 p99 **6.8–8.1→~3–4ms**；但 timer/elixir 真实 layout（1.2–4.2ms）本身仍 >1.67ms，单靠该切口不能达 10% 预算。
  - **② 切屏峰值（标题→卡组、卡组→对战；5 次/臂，390×844，同 seed）**：Typora 标题→卡组：click 同步 handler 9.9–10.3ms；峰值帧 **155.9–177.9ms（中位 166.4）**：layoutMs 100.9–107.6（scoped title+deck，307 节点 reset：build **77.4–82.4（中位 78.2）** = wasmCall 13.2–14.7 + jsonEncode 6.0–6.7 + buildRequest/新文本测量等 ~57ms；kernel **19.5–21.6（中位 21.1）**；apply 0.7–1.0；responseBytes 54,132/307 节点）、collect **25.7–34.9（中位 30.3）**、draw **16.2–20.4（中位 17.8；runBuilds 2 / buildRun 11.5–14.5ms，glyphs 2.8–3.8ms）**；次帧另有 runBuilds 2（7.1–8.4ms，buildRun 6.2–7.5ms）。卡组→对战：同步 8.2–12.4ms；峰值帧 **90.5–101ms（中位 91.1）**：layout 33.8–37.5（body.in-battle full，121 节点：build 23.3–26.4 中位 24.9 = wasmCall 4.5–5.2 + jsonEncode 2.0–2.3 + 其余；kernel 6.9–7.7 中位 7.0；apply 1.3–1.7；responseBytes 17,829）、collect **14.3–22.2（中位 15.1）**、draw **9.5–13.2（中位 10.3；runBuilds 3 / buildRun 6.5–9.8ms）**；次帧 runBuilds 3（4.3–6.0ms）。原版 DOM（warm r2–r5；r1 首个页面冷启动异常高：deck 同步 60.4ms / interval 尖峰 260ms，battle 尖峰 260ms）：标题→卡组同步 15.2–19.5ms（中位 16.0）、单帧 interval 尖峰 40–60ms（中位 40；LayoutDuration 28.1–36.3ms 中位 30.7、LayoutCount 2；RecalcStyle 2.6–3.1ms；rAF 回调峰值 6.6–11.7ms）；卡组→对战同步 7.1–10.0ms（中位 7.8）、interval 尖峰 20.3–40.1ms（中位 20.4，2/4 次无掉帧）、LayoutDuration 22.4–25.7ms（LayoutCount 48 含每帧 HUD）、RecalcStyle 6.3–9.7ms。**缺口**：Typora 标题→卡组 166ms ≈ 原版暖机 40–60ms 的 3–4×（+110ms 级），卡组→对战 91ms ≈ 原版 20–40ms 的 2–5×（+50–70ms），均 >40ms 毛刺闸值；最大块为新文本测量/buildRequest（78ms）、内核（21ms）、场景重收+新字图集（30ms）、静态段重建（~13ms）。注：文档旧值 616/241ms 属微信开发者工具模拟器口径，本轮浏览器审计未复测模拟器；桌面旧值 224.8/139.8ms → 最新 166.4/91.1ms（约 −26% / −35%）。
  - **③ 字形稳态成本（新字形涌入单帧增量；SDF 混合衔接）**：现网 5bea7e3（位图图集）皇战稳态窗口内图集仅在 scoped 帧新增少量 cell（每事件 penX +64–112px 或 +24–27px row / 新数字或颜色），clean 帧 0 新 cell；新字形成本已计入 scoped 帧 collect 1.2–2.4ms，不是 clean 帧尾部来源。帧级窄口径 A/B（夹具 `out/glyph-audit`，单文本节点每帧改 textContent，800×600，3 试验中位；`mode=new` 每帧全新 CJK 字符 vs `mode=repeat` 等宽已缓存两串切换，报告 `out/t14/glyph-frame.json`）：16px、4 新字符/帧（16 新 cell）：frame p50 **1.1 vs 0.5ms**（Δ+0.6ms/帧，≈0.15ms/新字符）、collect 0.4–0.5 vs 0.1（Δ+0.35，≈0.09ms/字符）、draw 0.6 vs 0.3（Δ+0.3，≈0.075ms/字符，含脏矩形上传）；32px、2 新字符/帧：frame 1.1 vs 0.5（Δ+0.6，≈0.3ms/字符）、collect 0.3 vs 0–0.1（Δ+0.25，≈0.11）、draw 0.7 vs 0.35–0.4（Δ+0.3，≈0.15）；两臂 p99 均 1.4–1.8ms（首帧 full layout 等固定成本相同，new 不劣化尾部）。位图 vs SDF 原型（commit `e8816cb`，带 4 字/2 字热身后计时，每字号 3 次中位，按「唯一字符 ×4 buckets」；脚本 `out/t14/glyph-sdf-micro.mjs`，报告 `out/t14/glyph-sdf-micro.json`）：bitmap **0.119 / 0.081 / 0.088 / 0.056 / 0.031 / 0.025 / 0.200 ms/字**（12/16/20/24/32/48/96px；≈0.006–0.050ms/cell），SDF 原型 **0.969 / 1.263 / 1.450 / 1.831 / 2.806 / 5.675 / 19.475 ms/字**（≈0.24–4.87ms/cell），相对位图 **8.2× / 15.5× / 16.6× / 32.6× / 89.8× / 227× / 97×**；与 SDF-SPIKE 首屏探针一致（全量 SDF brick 首屏 rasterMs 272.2 vs 位图 18.9ms、840–848 cells；sheep 214.7 vs 6.1ms、604 cells）。**衔接结论**：SDF 混合（≥24px 或 scale>1 才走 SDF）不影响稳态暖图集（clean 帧 0 新字形）；风险在首次出现的大字/缩放文本：同步烘 1 个新 24/32/48/96px 字符 ≈1.8/2.8/5.7/19.5ms（原型），4 字 32px 题目 ~11ms、4 字 96px 标题 ~78ms 单帧毛刺（位图同场景 0.03–0.8ms）。S1 若启用混合 SDF，应先在空闲/上一屏预热或加每帧新 SDF cell 预算并保留默认关回退开关；EDT 复用工作区落地后按同口径复测。
  - **是否达上限**：**未达**——clean 帧 frame p50 1.6ms 已接近 60Hz 预算 10%（1.67ms），但 clean p99 2.2–2.4ms 略超、scoped 双帧尖峰 p99 6.8–8.1ms 远超、切屏 166/91ms 仍 >40ms 且为原版 3–4×；SDF 大字首次烘焙若不做预热会放大新字形增量。目标保持 active，不登记停维护。
  - **下一切口优先级与预估**：**P0/P1 ① 切屏预热/移出首帧**：把下一屏文本度量与字形烘焙移到空闲/上一屏预热（复用静态文本度量缓存），粗估标题→卡组 166→**~70–90ms**、卡组→对战 91→**~50–60ms**（保留 kernel 21/7 + 必要 draw/collect）；建议开关 `__typoraDisableNextScreenWarmup`。**P0/P1 ② scoped 布局帧增量刷新**：只刷新真正变化 item、保留未变 item 静态段，预估稳态 p99 7.2→**~3–4ms**、总帧时 −~10%，开关 `__typoraDisableScopedIncrementalRefresh`。**P2 ③ 内核/协议**：deck 307 节点 kernel 21ms（wasmCall 14.5）/ elixir-row reset 26 节点 build 2.1–2.3ms，changed-only 输出/更多局部化（§4 第 3 项）。**P2 ④ SDF**：只在具备空闲预热/分帧预算后启用大字/缩放 SDF，保留 `__typoraGlyphSDF` 默认关回退。不做：为 10% 预算降画质/DPR（红线）；重试已排除实验（L1 样式预处理缓存、惰性 path→index、按字体分画布池）。

## 4. 下一步空间（2026-12-16）

1. **场景收集/遍历收敛**：`fullCollect` 几何-only、局部增删收敛与普通流回退路径；加快 `hasLayoutSource`/局部候选子树的剩余读取；复杂选择器仍走整树遍历（保留到有真实热点时再处理）。
2. **保留式渲染与通用 2D 合批**：字形实例化只是第一段；矩形/圆角/图片/渐变等通用图元、opacity 组（单图元/区域化）、backdrop 区域化/跨帧缓存、节点内容纹理缓存仍未做。
3. **Rust session 增量输出**：changed-only 输出与 JS 增量 apply、输出缓冲复用、session 释放与内存预算、out-of-flow clean 子树复用；惰性 path→index 已实测无收益，不重复。
4. **切屏与启动账**：可见卡组首次 build/kernel、标题→卡组/卡组→对局切屏峰值需在最新包复测；G1 后续逐 program 惰性 wait 与 `getUniformLocation` 延后；首屏字形整形约 100ms 与 `createGLContext` 宿主成本仍在。
5. **微信/真机**：`minigame-1` 已同步（见 [MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)）；下一步跑九款全矩阵模拟器、真机 DPR/120Hz/连续帧/触摸差分与 iOS JSVM；旧包卡槽图标问题需在最新包复核。
6. **输入与首击尾部**：画布 rect 缓存等输入尾项、更多首击场景预热；首击剩余的 three.js 游戏侧预建（dim 材质/96px 图标）需要改游戏源码，未经批准不做。
7. **其他**：通用画布脏子矩形上传（网页端已做字形图集局部上传；wx 端因真机不支持 `UNPACK_SKIP_PIXELS/ROWS` 已改为整图上传）、内存预算（run texture/阴影缓存按设备内存自适应）。

### 当前评估（2026-12-16）

- 最新完整门 `full-2026-12-16T07-20-33-026Z.json` 为 **27/27（766.9s）**；皇战最新 A/B `clash-frame-2026-12-16T07-27-21-014Z.json`：frame 中位 **8.8→5.2ms**、frame p99 **24.3→18.3ms**、collect 中位 **6.6→3.1ms**，几何/布局/牌态/无 full layout/HUD 像素门全 PASS（圣水条恢复逐格充能的真实 HUD 工作量）。
- 停维护门槛仍未达到：启动侧仍受首次字形整形（约 100ms）与内核首次布局约束；运行时仍有上述收集、保留式绘制、切屏和会话增量大项。九份报告目标**未完成**，目标保持 active。
- 本轮微信侧完成 `minigame-1` 最新 runtime 与皇战 `compiled.json.gz` 同步，并在模拟器验证 lobby → 标题 → 战斗卡组 → 对战（圣水条按格充能）；同时修复了字形图集整图上传、包内图片解析（含 .gz）、base64 内联 SVG/渲染器 knownSrc，以及圣水条的伪元素 content/variable/`scaleX(0)` 与伪元素 transform 测试矩阵问题；不替代用户真机/九款全矩阵结论。

### 上限审计结论（T14/S7，2026-12-16，基于 `5bea7e3`）

- **未达理论上限，目标保持 active。** 稳态 clean 帧（170/180）frame p50 1.6ms / p99 2.2–2.4ms（60Hz 预算 10%=1.67ms）、collect p99 1.0ms、draw p99 1.3ms；但 timer/圣水计数 scoped layout 帧 5/180（2.8%）形成 ~10.5ms 双帧尖峰（本帧 6.1–8.7 + 次帧 2.3–5.5），占 180 帧总帧时 15.2–17.3%，把稳态 p99 拉到 6.8–8.1ms；切屏首帧 166.4/91.1ms（标题→卡组/卡组→对战）仍 >40ms 且为原版 DOM 暖机（40–60/20–40ms）的 3–4×/2–5×。原版 DOM 稳态样式+布局均摊 0.45–0.48ms/帧、interval 无掉帧。
- **下一切口（按收益/成本）**：① 切屏新文本度量 + 新字图集烘焙移出首帧（空闲/上一屏预热；预估 166→70–90ms、91→50–60ms；开关 `__typoraDisableNextScreenWarmup`）；② scoped 布局帧只刷新变化 item、保留未变静态段（预估稳态 p99 7.2→3–4ms、总帧时 −~10%；开关 `__typoraDisableScopedIncrementalRefresh`）；③ Rust 内核/协议 changed-only 与局部 scope（deck kernel 21ms、elixir-row reset 26 节点 build 2.1–2.3ms）；④ SDF 混合须先做空闲预热/每帧预算再启用（原型 24–96px 新字形 1.8–19.5ms/字，位图 33–227× 更慢；稳态暖图集下无影响），保留 `__typoraGlyphSDF` 默认关回退。
- 审计明细见 §3 T14/S7 条目；报告与脚本在忽略的 `out/t14/`（不提交），可用 `out/t14/{steady,transition,glyph-bench,glyph-sdf-micro}.mjs` 复现（$env:CHROME 指向本机 Chrome；计时类需 chrome.lock 独占）。

### 终局评估（历史：2026-12-15 第 12 轮）

- 最新完整门 `verify-output/performance/full-2026-12-14T21-32-17-694Z.json` 为 26/26。皇战 optimized 1080 帧核验：frame 中位 2.9ms、p99 8.4ms、max 14.6ms（无 >40ms）；分段 collect p99 1.8ms、draw p99 3.0ms、layout p99 4.6ms、syncLayout 0。
- 停维护门槛核对：稳态无 >40ms 毛刺、硬门全绿；但“稳态最大可测分段 ≤ 帧预算 10%”未达到（60Hz 预算 16.7ms 的 10% 为 1.67ms，draw p99 3.0ms、layout p99 4.6ms 仍高于门槛），因此目标保持 active，不标记 complete。启动侧同样受不可压下限约束：build ~104–133ms（首次字形整形约 100ms 下限）、kernel ~23–27ms（layout-replay reset 60-node p50 2.448ms）、createGLContext 宿主约 200ms。
- 第 12 轮仅测试“惰性创建启动未用离屏目标”（textTarget、snapTexture、backdropA/B、backdropFbo）：临时 GL 慢调用合计 23→19ms，但 brick boot 中位 1062→1081ms（宿主噪声，无净收益），已回退且未提交代码。
- 继续优化需要更大改动：Rust session 的跨布局样式缓存/内核 memoization（降低 scoped layout p99），或把 shader location 查询/首次等待进一步延后到与布局/测量重叠（本轮批量并行 link 已省去大部分 program link 同步成本）。

## 5. 纪律

- 任何优化先有基线读数，再有 A/B；不要把「看起来更快」当结论。
- 判定集 136/136、像素探针 69/69、图层 0、page-diff 两尺寸、`check:fly`、`check:screens`、`check:scroll`、`check:font`、`check:svg`、`check:mask`、`check:container`、`check:multicol`、`wx-smoke` 是硬门。
- 改 `layout-kernel/` 必须重建 wasm 并一起提交。
- 不要把 `out/`、`verify-output/`、`node_modules/`、`layout-kernel/target/` 提交。
