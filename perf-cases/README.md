# 复杂场景 Web 交互性能回归测试集（perf-cases/）

## 设计理念：静态像素 vs 交互期帧预算

现有 conformance（206 例）判定的是单机制静态页的像素/盒差：页面排对了，但「滚动时每帧重排多少次、模糊跑几遍、DOM 增删多少」测不出来；合成文本卡滚动夹具又太干净，缺少真实游戏里的组合拳（容器自身 backdrop-filter + 背后动态 canvas + sticky 子项 + grid 卡 + hover 变影 + 触摸路径）。

本测试集测两层：
1. **结构计数（日常硬门候选）**：trace 全程 MutationObserver 增删改数、滚动容器位移、可见卡数、引擎 lastFrame 的 runBuilds/layoutKind/backdropN。结构病根在任何机器上都同构，抗抖动。
2. **墙钟帧间隔（参考层）**：rAF 回调间隔 p50/p95/max 与 >25ms/>40ms 帧数。输出明确标 `non-exclusive-reference`（`--exclusive-timing` 才标 exclusive）；墙钟受邻居负载影响，日常不作硬门。

为什么结构计数 + 相对原版比值比绝对毫秒更抗平台差异：微信 JSVM 无 JIT/受限 JIT、GPU 填充率与模拟器软渲染会放大绝对毫秒，但「每帧重排次数、模糊次数、DOM 变更次数」这类结构病根在 Web 上就能提前抓出来，迁移到真机只会更明显。

## 用法

```powershell
$env:CHROME='C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
node perf-cases/run.mjs --out D:\\perf-out --functional-only
node perf-cases/run.mjs --out D:\\perf-out --only composed-scroll-layers --trials 1
node perf-cases/run.mjs --out D:\\perf-out --gate
```

- `--out` 必填绝对路径；构建产物写到 `<out>/build/`，报告写 `<out>/summary.json`、`report.json`、`report.md`（均在仓库外，不入库）。
- `--only id1,id2` 子集；`--trials N` 每场景重复次数（自检默认 1）；`--viewport WxH` 覆盖视口；`--functional-only` 只做功能自检不截图（仍跑轨迹与 renderChecks 盒模型对比）；`--gate` 跑确认预算 + 样本有效性 + 渲染牙齿硬门；`--exclusive` 持 `.team/chrome.lock` 干净独占窗口跑。
- 环境变量：`CHROME`、`TYPORA_GAMES_ROOT`（默认 `<worktree>/../games`）、`TYPORA_TEAM_DIR`（默认 `<worktree>/../.team`，决定 `chrome.lock` 与 `slots/` 所在目录；在独立 worktree 或嵌套 worktree 运行时务必显式指向主仓 `.team`）、`TYPORA_NODE_MODULES`（可选，指向有 playwright/esbuild 的 node_modules）。

### 依赖说明（junction）

官方 `tools/build-game.mjs` 内部 `createRequire(import.meta.url)('esbuild')`，干净 checkout 需 worktree 根有 `node_modules`。推荐自检时建 junction（不提交）：

```powershell
New-Item -ItemType Junction -Path .\\node_modules -Target D:\\Projects2027\\lowpoly-game\\typora-wt-explore\\node_modules
```

run.mjs 通过 `TYPORA_NODE_MODULES`（或 worktree node_modules）加载 playwright；esbuild 由 build-game.mjs 按 worktree 解析。

## 场景

| id | 游戏 | 轨迹 | 看什么 |

| cr-deck-scroll-js / -wheel / -touch | clash-royale 390+1280 | 进卡组页后 JS 改 scrollTop / 滚轮 / CDP 触摸上下往返 | 三路径分工：hover/触摸路径是否多干活；集合 >=20 张卡断言 |
| cr-help-scroll | clash-royale | 点「玩法」进入 #screen-help 后长页滚动往返 | #screen-help 真实可滚动（scrollHeight>clientHeight+40）且 trace travel≥minTravelPx(400)、6 张 help-card 断言 |
| rd-battle-hud | random-dice 390 | 开始对战→简单→出战，战斗中召唤连点 x12 | 动态 canvas + DOM HUD 每帧量 |
| boxhead-overlay | boxhead 390 | 开浮层后 6 点悬停轨迹 ~6s | 毛玻璃/阴影/SVG 混合层重绘 |
| composed-scroll-layers | 合成页 | canvas 持续背景 + sticky 头 + 40 张 grid 卡，滚轮往返；`?backdrop=1/0` 自对照 | backdrop 开/关结构差（日常回归门候选） |

合成页在 `pages/composed-scroll-layers/`（纯 HTML/CSS/JS，不走 build-game）。

## 指标口径

- rAF 采样器在 addInitScript 注入（`__perfRafDeltas`），统计 p50/p95/max、>25/>40 帧数。
- MutationObserver 统计 childList 增删、attributes、characterData；引擎绘制本身的 canvas 状态变化不计入（非 DOM 突变）。
- Typora 臂另读 `window.__typora.lastFrame`（texts/items/drawn/runBuilds/layoutKind/backdrop）与 console `[typora-perf]`/`[typora-perf-spike]` 原文（boot.js 在 `__typoraPerf=true` 时每 120 帧一行）。原版臂 lastFrame 为 null。
- 每场景 `assertState` 失败标 `functionalOk:false`，宁可报错不产误导数。

## 预算纪律与 `--gate` 硬门

`budgets.json` 初始建议值除合成页确定项外全 `confirmed:false`。收紧 confirmed 预算可随优化 PR 走；放宽须经 Chief 批准。正式独占窗口基线由性能分析官持 chrome.lock 标定，本套件不抢正式结论。

日常非独占 `--gate` 按 Doc 04 §2.3 硬卡「确定性结构预算 + 负载完成/状态断言 + 渲染检查牙齿」，不硬卡绝对墙钟毫秒（墙钟候选保持 `confirmed:false`）。所有纯逻辑在 `perf-cases/lib/gate.mjs`（纯 ESM、零副作用，可纯 Node 单测）：

### 预算求值（`evaluateBudget` / `resolveMetricValue`）

- 只评估 `confirmed: true` 的项；每项结果写入 `summary.gate.budgetChecks`（含 `scenario/variant/metric/op/limit/aggregate/matched/evaluated/passedCount/failed/reason/failures` 等）。
- 指标路径：`metric` 按点路径解析 `sample.metrics`（如 `mutationsDelta.added`、`engine.avg.runBuilds`、`engine.nonNoneLayoutFrames`、`engine.layoutKindCounts.none`、`raf.p95`），前缀 `workload.` 解析 `sample.workload`（如 `workload.travelPx`）。
- 过滤口径：只取 `s.valid && !s.expectInvalid` 的样本；`b.scenario === '*'` 或等于 `s.scenarioId`；可选 `b.variant`（字符串或字符串数组）过滤变体；`engine.*` 指标默认跳过 `s.arm === 'native'`（`engine` 在无 Typora 臂上为 `unavailableOnNative`，跳过避免 native 0 值稀释；可用 `skipNative:false` 覆盖，`skipNative:true` 则对任意指标跳过 native）。
- 比较符 `op` 仅允许 `<=`、`<`、`>=`、`>`、`==`，且 `limit` 必须是有限数值。
- 聚合方式：默认 `per-sample` 逐样本比较；`aggregate: 'median'` 先取有限值中位数再比较一次。
- 失败关闭（绝不静默放绿）：
  - 未知 `op` / 非法 `limit` / 非法 `variant` 过滤 / 未知 `aggregate` → 预算失败（`unknownOp` / `invalidLimit` / `invalidVariantFilter` / `unknownAggregate`）。
  - 匹配样本数为 0 → 失败 `noSamplesEvaluated`（变体名或指标过滤写错也会红）。
  - 解析出 `null` / `undefined` / 非有限数 → 失败 `unresolvedMetric`（未知指标名即使 `limit` 设成 `999999999` 也会红）；仅显式 `allowNull: true` 才跳过空值样本（median 模式下若连一个有限值都没有仍失败 `noFiniteValues`）。

### 样本有效性与渲染牙齿

- 非 `expectInvalid` 样本：`valid !== true` 或 `functionalOk === false` 记入 `unexpectedInvalid` 并失败。
- `expectInvalid: true` 负例：`valid` 为真记入 `negativeControlUnexpectedlyValid` 并失败；`valid` 为假计入 `negativeControlsRejected`。
- 渲染牙齿（`renderChecks` 中按 `rc.pair` 前缀 `scenarioId + '|'` 且 `rc.variantVsBase.variant === variant` 匹配）：
  - 变体声明 `expectRenderRegression: true`（如 `cr-deck-scroll-*` 的 `fake-render-break`、`composed-scroll-layers` 的 `render-break`）：要求匹配到的 `renderChecks` 非空且**每一条** `renderRegressionSuspect === true`，否则记入 `renderToothFailures` 失败（防止位移负例夹具失效却照样绿）。
  - 未声明 `expectRenderRegression` 的变体：任何匹配 `renderChecks` 出现 `renderRegressionSuspect === true` 记入 `unexpectedRenderSuspect` 失败（防正常消融/优化变体引入渲染回归）。
  - 非 `expectInvalid` 无效样本所在组已由 `unexpectedInvalid` 判红，渲染检查跳过该组避免噪音。
- `summary.gate.failed` = 上述失败项总数（预算按失败计数累加 + 各失败数组长度之和）；`args.gate` 开启且 `gate.failed > 0`，或运行发生 `fatalError` / 写文件失败时，进程退出码为 **1**（通过 `process.exitCode` 在文件写完后设置，绝不提前 `process.exit` 丢报告）。`summary.gate` 向后兼容保留 `status/confirmedCount/failed/negativeControlsRejected`。

## `--exclusive` 锁生命周期与 `windowValid`

`--exclusive`（含 `--exclusive-timing`）独占窗口规则：

1. **建锁前排空**：循环最多 20 分钟，确认 `slots/` 活跃非计时槽为 0、系统 `chrome.exe` 进程数为 0、且 `chrome.lock` 不存在；在 `wx` 原子创建前**再复核一次** `slots=0` 且 `chrome=0`，然后以 `fs.openSync(CHROME_LOCK, 'wx')` 原子写入 JSON（`owner/pid/createdAt/preSlotsBeforeLock/preChromeCount`）。超时抛错 → `fatalError`、退出码 1。
2. **持锁校验**：每个场景前（及每样本前）和释放锁前读取锁文件核对 `pid === process.pid`；缺失或被替换计入 `lockMissingCount` 并置 `lockHeldThroughout = false`。**绝不删除或覆盖外来锁**。
3. **先关浏览器与服务器再测尾态**：`finally` 中先关闭所有 HTTP server 与 `browser.close()`（异常也会执行），随后轮询最长 15s 直到 `chromeCount() === 0` 记录最终 `postChromeCount`，并读取 `browser.contexts().length` 作为 `openContextsAfterClose`；之后再核对锁归属并用 `fs.renameSync` 改名为 `chrome.lock.released-<ts>` 释放（若锁已缺失或 pid 不符则不 rename 外来锁，`lockReleased=false` 且 `lockHeldThroughout=false`）。
4. **清理后计算并落盘**：`windowValid` 在所有清理与测量完成后计算，公式为：
   `exclusiveRequested && !fatalError && preSlotsBeforeLock === 0 && preChromeCount === 0 && lockHeldThroughout === true && lockReleased === true && postChromeCount === 0 && openContextsAfterClose === 0`。
   随后才写 `summary.json` / `report.json` / `report.md`，最后设置 `process.exitCode`。非独占运行时 `windowValid` 恒为 `false` 且不影响 `--gate`（非独占 gate 不卡墙钟窗口）。

## v2 架构（AI 原生流水线）

三臂 native/typBase/typVariant；公共指标三臂比，引擎专有指标只比 typ 两臂。差分之差看 excessMaxBoxDelta，renderRegressionSuspect 触发 high hint。先读 summary.json → hints → compare.json，再按需 --profile/--save-frames 下钻。

### 引擎指标来源（metrics-adapter ↔ `__typoraMetrics`）

- `startMetricsProbe` 在 `scenario.setup` 之后注入 rAF 探针（`__perfFrameProbe`）作兜底与交叉核对，并在页面挂载了 `globalThis.__typoraMetrics.start` 时调用 `start('perf-cases', { capacity: 2000 })`。
- 采集时 `__typoraMetrics` 存在且处于 active：`collectEngineMetrics` 调 `stop({ includeFrames: true })` 停止录制，把官方槽位映射成标准帧（`diagDrawCalls→drawCalls`、`diagBackdropMs→backdropMs`、`diagBuildRunMs→buildRunMs` 等），`engine.metricSource` 标为 `'__typoraMetrics'`，`engine.avg`/`frameCount` 即官方录制帧的聚合；`engine.official` 只存摘要对象（`schemaVersion/active/label/capacity/recordedFrames/overwrittenFrames/summary/layoutKindCounts/topLayoutWho/topLayoutSources`，不重复存大 `frames` 数组）。
- 同时输出 `engine.crossCheck`（`officialFrameMsMean` vs rAF 探针 `probeFrameMsMean`、`probeFrameCount`、`deltaPct`，任一均值缺失或为 0 时 `deltaPct` 为 `null`），用于核对官方帧摘要与 rAF 探针口径。
- `__typoraMetrics` 存在但未 active（如 variant 重载页面或 start 失败）：不误标官方来源，回退 rAF 探针 / `lastFrame` 帧并标 `metricSource: 'lastFrame-rAF-probe'`、`officialNote: 'present-but-inactive'`（附 `official` 摘要）。页面无 `__typoraMetrics`（如合成页 `composed-scroll-layers`）同样走 `'lastFrame-rAF-probe'`。
- `native` 臂不采集 Typora 引擎指标，`engine` 标 `unavailableOnNative: true`、`frameCount: 0`，不计算跨类 deltaPct。

防假位移负例（render-break）必须证明位移落到真实 DOM 盒上：合成页用 `cssAblation(..., { rectSelector })` 注入 `<style>` 并前后对比 DOMRect；Typora 页的 `document.head` 是 shim、动态 `<style>` 不进构建期级联，改用 `inlineTransformVariant(selector, transform)` 写内联样式，再经 `getBoundingClientRect` 回读位移量（verify 返回 `maxShiftPx`/`computedTransform`）。


## 并行撰写约定

新增场景放独立目录 scenarios/<caseId>/index.mjs 或独立 .mjs 文件，默认导出标准场景对象，由 run.mjs 自动发现（按 id 排序，id 重复硬报错）。子代理只写文件不跑 Chrome、不改 run.mjs/budgets.json/他人场景，父 Bot 统一回放。

