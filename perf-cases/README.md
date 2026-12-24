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

- `--out` 必填绝对路径；构建产物写到 `<out>/build/`，报告写 `<out>/report.json`（均在仓库外，不入库）。
- `--only id1,id2` 子集；`--trials N` 每场景重复次数（自检默认 1）；`--viewport WxH` 覆盖视口；`--functional-only` 只做功能自检不跑轨迹耗时门；`--gate` 只查 `budgets.json` 中 `confirmed:true`。
- 环境变量：`CHROME`、`TYPORA_GAMES_ROOT`（默认 `<worktree>/../games`）、`TYPORA_NODE_MODULES`（可选，指向有 playwright/esbuild 的 node_modules）。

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

## 预算纪律

`budgets.json` 初始建议值除合成页确定项外全 `confirmed:false`。`--gate` 无 confirmed 项时只警告不红。收紧 confirmed 预算可随优化 PR 走；放宽须经 Chief 批准。正式独占窗口基线由性能分析官持 chrome.lock 标定，本套件不抢正式结论。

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

