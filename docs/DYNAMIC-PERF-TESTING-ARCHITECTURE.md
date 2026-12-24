# AI 原生动态性能与渲染回归测试架构契约（v1 定案）

> 状态：2026-12-24 由用户拍板定案（「全按你推荐的来」「开关 Typora 对比能同时发现性能问题和渲染 bug」「按你的方案来」）。
> 本文是跨团队执行契约；具体 CLI 用法见 `perf-cases/README.md`。本契约不改动像素判定集 `conformance/cases.json` 的职责。

## 1. 定位与原则

- `conformance/` 管**静态/定点像素与布局正确性**（`paint`/`blob`/`inkMass`/rect）；`perf-cases/` 管**真实复杂页面 + 固定交互轨迹回放**下的动态性能瓶颈与交互后渲染回归。两者互补，不合并污染。
- **先证明实验是真的，再谈数字**：宁可判样本 `valid:false` 并说明原因，也不让假开关、空负载、被污染的墙钟进入统计误导 AI。
- **不降画质**：RSCALE 默认 2x 不动，`inkMassMax` 等容差不放宽；golden 只能由官方 Chrome 生成；不改 `games/` 源码（除用户明确另行授权外）。

## 2. 场景与声明式轨迹

- 两类互补：① 真实游戏复杂剖面（官方 `build-game --no-prebake` 构建、只读 `games/`、真实 UI 点击进入、保留原 CSS 复杂度）；② 最小组合机制压力页（如 `composed-scroll-layers`，支持 `backdrop=0/1` 自对照）。
- 场景声明包含：`id`、`game`、`viewports`、`setup(page)`、`trace` 步骤（`scrollTop` / `wheel` / `touchDrag` / `tap` / `hover` / `key` / `waitFrames`）、`assertState` 业务断言、`minTravelPx` 负载阈值、`variants` 消融定义与检查点选择器。
- 每个样本使用全新 `browser.newContext()`，测完立即 `close()`；禁止跨样本共享页面缓存。

## 3. 节点性能指标的三个维度与低开销采集

1. **管线阶段节点**：游戏 JS tick/脏检查 → 布局（区分 `full`/`scoped`/`delta`/`sync` 次数与耗时）→ 场景收集（全量 vs 滚动局部重收 `collectMs`）→ 静态段纹理（`buildRunMs` 重烘 vs `layerMs` 贴图命中）→ 背景模糊 `backdropMs` → 字形 `glyphsMs` / `drawItemMs` → `drawCalls` → `presentMs`/`gpuMs`。
2. **DOM/场景树节点归因**：布局触发来源 `topLayoutWho` / `topLayoutSources`、滚动重收来源与规模、段纹理失效原因与段首标识 `buildWho`、可见裁剪比（收集项数 vs 可见项数）、被遮挡仍每帧重传纹理的 canvas。
3. **环境节点指纹**：每次结果必带引擎 commit sha、`layout_kernel.wasm` sha256、Chrome 版本、`WEBGL_debug_renderer_info` 的 vendor/renderer（区分硬件 GPU 与 SwiftShader）、DPR/RSCALE、计时模式、`windowValid` 与锁前 Chrome 进程数。
- **防观察者效应**：热路径默认只累加整数计数与标签，不做全量逐节点掐表；帧分段只测十来个粗边界；逐节点细测仅在抽样帧、点名 watch 子树或 `--deep-node-trace` 显式模式下开启。
- 引擎官方出口：`globalThis.__typoraMetrics`（`boot.js` 提供，**默认关闭、懒分配预建槽环形缓冲**，默认 `capacity=600`；`start/stop/snapshot/reset/isActive`，默认输出预聚合 mean/p50/p95/max、layoutKindCounts、Top-10 `topLayoutWho`/`topLayoutSources`，`includeFrames:true` 时才展开帧明细）。脚本侧采集适配器在接口存在时优先用它，否则回退到已验证的兼容读取路径并保证非 NaN。

## 4. 四道防假实验硬校验（运行器强制执行）

1. **Engagement（开关生效）**：所有消融通过统一的单个托管 `<style id="__perfAblationStyle">` 注入 CSS、通过单次 `page.evaluate` 写入 JS 开关并**立即回读**；禁用带参 `context.addInitScript(fn, arg)` 和叠加 `route` 覆盖。对有结构副作用的变体还须结构指标佐证（如 `no-layer` 必须实测 `runBuilds` 归零），否则标 `valid:false`（`engagementKind` 注明）。
2. **Workload（负载完成）**：轨迹结束后实际滚动位移须达 `minTravelPx`、业务状态 `assertState` 为真、`pageErrors` 为 0；两臂负载不一致判 `workloadMismatch` 无效。
3. **Isolation（上下文隔离）**：每样本新 context 且用后关闭，验证无残留 context；每个轨迹样本独立环境。
4. **Timing Window（计时窗真实性）**：非独占运行所有墙钟指标标 `wallClockTimingKind:"non-exclusive-reference"`；正式 `--exclusive` 必须在建 `.team/chrome.lock` **之前**循环确认 `.team/slots` 活跃非计时槽为 0 且系统 `chrome.exe` 进程数为 0（`preChromeCount=0`），锁全程持有、样本退出码正常、无外来 Chrome 混入，最后通过改名释放锁，才判 `windowValid:true`。

## 5. 三臂开关 Typora 对比与「差分之差」渲染回归判定

为同时发现性能问题与渲染 bug，复杂场景支持三臂：
- **`native`**：Typora 关闭 / 原版站点纯 DOM（官方 Chrome）。提供视觉基准与原生性能上限。
- **`typBase`**：Typora 开、当前默认行为（或候选开关 OFF）。
- **`typVariant`**：Typora 开、候选变体 ON（或测试消融变体）。

对比规则：
- **公共指标**（rAF 帧间隔/FPS、长帧、`pageErrors`、负载 travel、CPU Profile Top 摘要）三臂互比；**引擎内部专有指标**（`layoutKind`/`collectMs`/`runBuilds` 等）只在 `typBase` 与 `typVariant` 间比较，`native` 标 `null` + `unavailableOnNative`，不输出跨类 deltaPct。
- **同引擎 `typVariant` vs `typBase`**：抓变体自身回归的主力，采用严格逐像素差 `diffPixels`/`maxDelta` 与盒 `maxBoxDelta`（停稳态应达 0 或场景声明的极小容差内）。
- **跨引擎对 `native`（差分之差 delta-of-deltas）**：因字形 AA/光栅器与既有 P2 残差客观存在，真实复杂页默认计算增量 `excessDiffPixels = diffPixels(typVariant,native) - diffPixels(typBase,native)` 及 `rectMaxDeltaWorsening`，并保存差异热区 PNG。`baselineKnownDiff` 记录引擎既有差异；仅当增量超场景阈值或出现变体独有的结构/文本缺失时标 `renderRegressionSuspect` 并产高优 hint。简单纯几何页可用 `nativeParityStrict` 严门。
- 自检必须含负例自测：假开关未生效变体须被判 `valid:false`；人为注入位移 CSS 变体须被抓为 `renderRegressionSuspect`。

## 6. 双层门禁与吞吐纪律

- **日常非独占 `--gate`（PR 与看门狗常规跑）**：只检查 `perf-cases/budgets.json` 里 `confirmed:true` 的**确定性结构计数与负载/像素断言**（如纯滚动 layout 次数、纹理重烘次数、DOM 增删次数），不硬卡墙钟毫秒以防邻居负载造成 flaky。预算收紧可随优化 PR 走，放宽必须由 Chief 批准。
- **正式默认开启裁决（Layer 2）**：性能候选切默认 true 必须在 `chrome.lock` 干净独占窗口、`windowValid=true` 下做 `windowValid` 校验通过的 ABBA 配对（`n≥8`）且净正收益、停稳像素达标、engagement 回读通过；不满足保持默认 off 或止损记档（与 Live Self-Warm 止损纪律一致）。
- 重任务调度：非计时功能测试最多占 `.team/slots` 1 个槽且全目录活跃槽 ≤2；`chrome.lock` 存在时一切非计时 Chrome 任务让路。`__typoraMetrics` 与性能默认开关都保留运行时回退。

## 7. AI 优先产物协议

每次运行输出到 `--out`：
- `summary.json`（`schemaVersion:2`，AI 首读）：环境指纹、各臂有效样本聚合、配对比较（含 `direction` 说明比值方向）、`gate`、`renderChecks`、`hints`（`ruleId/severity/evidence/suspectedArea/suggestedNextStep/kind:"heuristic-hint"` 确定性规则提示）、`invalidSamples` 与原因；`--profile` 时直接内嵌 Top self 函数与 Top 调用边摘要。
- `compare.json`（传 `--baseline` 时）：逐项 `base/current/deltaPct/directionOk`，AI 无需对比两份原始大 JSON。
- `report.md`：不超过约 80 行的简明人读表与 hints。
- 按需下钻产物：`--save-frames` 的帧明细、`--profile` 的原始 `.cpuprofile`、差异热区 PNG。默认不全量落盘大文件。
