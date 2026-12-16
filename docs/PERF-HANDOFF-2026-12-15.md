# Typora 性能优化交接（2026-12-15 起，2026-12-16 更新）

本文是当前会话的可执行交接记录。新会话应先读本文，再读 [README.md](README.md)、[ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)、[PERFORMANCE.md](PERFORMANCE.md)、[WX-PERFORMANCE.md](WX-PERFORMANCE.md)、[WX-MINIGAME.md](WX-MINIGAME.md) 和 [RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md)，然后从第 7 节和 §4/§6 的当前剩余项继续。报告文件的时间戳使用 UTC；当前本地工作目录是 Windows。

> **最新状态（2026-12-16，后续会话请先读本节）**：Typora 引擎代码止于 `7b29000`；`c336d0a` 与本次文档整理只改 docs/同步记录。最新完整门 `full-2026-12-15T15-27-54-565Z.json` **26/26（608.6s）**；皇战最新 A/B `clash-frame-2026-12-15T15-33-01-753Z.json` frame 中位 3.7→2.3ms、p99 6.6→5.3ms、collect 2.3→1.0ms。九份同事报告目标**未完成**，Phase 1 目标轮已完成到 Round 24/24；`minigame-1` 已按用户明确要求同步 runtime/kernel（[MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)），并完成皇室战争一条模拟器主路径（console error 为空）。下方第 1–8 节是第一周期交接原文，其中“未提交/下一步/微信未登录”等说法已被后续轮次覆盖；第 9 节是滚动日志，末尾为最新。当前优先级以 [ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md) 与 [RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md) §4/§6 为准。

> **独立性能工作树（2026-12-16）**：新会话继续性能优化请先读 [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md)（工作树 `typora-perf`、分支 `perf/engine-perf-20261216`，已 rebase 到 `3c33dce`；第 1 轮改动、A/B、完整门 27/27 与三轮 anim-all PASS 结果）。

## 1. 任务边界与工作区状态

- 工作目录：`D:\Projects2027\lowpoly-game\typora`
- 第一周期起点 Typora HEAD 为 `9823850…`；截至 2026-12-16，引擎代码已推送至 `7b29000`，其后文档提交 `c336d0a` 与本轮文档整理不含引擎改动。
- 第一周期的改动已提交并推送 Typora 子仓；不自动 bump 根仓 gitlink。当前工作树状态以 `git status` 为准。
- 目标是只优化 Typora 适配层、Rust 布局内核和验证工具；不改任何游戏源码，不降低 DPR、backing 分辨率、阴影、后处理或纹理质量。
- `D:\Projects2027\lowpoly-game\games\random-dice\src\render\stage.ts` 是其他工作留下的修改，必须保持不动。
- `C:\Users\ScottMeyers\WeChatProjects\minigame-1` 在本轮时仍使用自己包内的旧 `shared/typora.js` 与 `layout_kernel.wasm.br`；本轮没有重编、替换或同步它。
- **2026-12-16 用户明确要求同步**：已按 Typora `7b29000` 源码重建集合，仅替换 minigame-1 的 `shared/typora.js`（SHA-256 `ae6ae67528893932…`）与 `layout_kernel.wasm.br`（解压后 SHA-256 `47669540df827252…`，544419 B）；其余 184 个生成文件与重建产物逐字节一致，`project.config.json`/`project.private.config.json`/`README.md`/`.eslintrc.js` 保留原样；WeChat DevTools 模拟器刷新后 lobby → 皇室战争标题 → 卡组 → 对战通过，console error grep 为空；更新前备份在 `typora/out/minigame-1-backup-20261216-001600`。
- 第一周期结束时工作树的改动文件如下（历史；现已全部提交）：

```text
README.md
compat/src/ui/tree.js
docs/PERFORMANCE.md
docs/RENDER-PERF-GOAL.md
docs/WX-DIRECT-ICON-ISSUE.md
docs/WX-MINIGAME.md
docs/WX-PERFORMANCE.md
layout-kernel/dist/layout_kernel.wasm
layout-kernel/src/layout.rs
layout-kernel/src/style.rs
package.json
src/layout/rust-backend.js
src/page/boot.js
src/page/css.js
src/page/scene.js
tools/conformance-typora.mjs
tools/fly-animation.mjs
tools/frame-budget.mjs
tools/page-diff.mjs
tools/render-golden.mjs
tools/screen-cycle.mjs
tools/viewport-adapt.mjs
tools/wx-smoke.mjs
test/viewport-style-cache.test.mjs
tools/check-performance-fixture.mjs
tools/game-frame-budget.mjs
tools/layout-replay.mjs
tools/prepare-performance.mjs
tools/verify-performance.mjs
```

`out/`、`verify-output/`、`node_modules/`、`layout-kernel/target/` 是本地验证产物，不提交。

## 2. 已完成的实现（第一周期，历史）

### 2.1 绘制样式缓存

- `src/page/css.js` 新增 `createViewportStyleCache()`。
- `src/page/boot.js` 为每次 boot 建立 `WeakMap`，以计算样式对象身份、viewport 宽高为键，缓存绘制端可直接使用的样式转换结果。
- 计算样式对象因级联、class 或属性变化而替换时自然失效；resize 改变宽高时失效。
- `__typoraDisableSceneStyleCache === true` 只用于 A/B 基线关闭缓存；默认开启。
- 相对字号缓存也改为同时校验计算样式对象身份和 viewport，避免旧的按节点永久缓存污染 resize 或级联变化。
- `test/viewport-style-cache.test.mjs` 覆盖同一对象命中、viewport 变化、对象替换和显式 clear。

### 2.2 局部布局、脏源诊断和增量收集

- `compat/src/ui/tree.js` 区分真正的 layout source 与祖先的 aggregate dirty 标记；新增 fixed/absolute 浮层时，父级只作聚合脏，新增节点才是布局源。
- `layoutPlan()` 返回布局源标签，`src/page/boot.js` 将其记录到 `lastFrame.layoutKind/layoutWho/layoutSources`，并保留 full/scoped 的计数。
- `src/page/scene.js` 对 fixed 子树做局部 recollect；运行时子树替换后若旧 item 已脱离 rendering root，则走 `fullCollect()`，避免残留绘制节点。祖先检查限定在传入 root 内，避免把 `html` 外层误判为脱离。
- `src/layout/rust-backend.js` 修正 delta layout 的时间归属，记录 `buildMs/kernelMs/applyMs/containerMs/upserts/nodes`；容器查询需要时最多收敛三趟。
- `lastFrame` 增加同步布局是否发生、作用域数、来源和类型。微信诊断日志增加 full/scoped layout、sync layout、游戏回调和 Typora 合成耗时。
- timer 和 elixir-count 的文字宽度变化仍然会触发布局；没有用“文本内容相同就跳过所有 reflow”的方式掩盖真实几何变化。

### 2.3 Rust/WASM

- `layout-kernel/src/layout.rs`：边距和内边距属性名使用静态键，减少热路径中的临时字符串分配。
- `layout-kernel/src/style.rs`：`calc/min/max/clamp` 函数名用不分配小写副本的 ASCII 大小写无关前缀判断；增加混合大小写、`rem/em/%` 回归测试。
- 已用 release 构建更新 `layout-kernel/dist/layout_kernel.wasm`。当前新 WASM SHA-256：`0d8c0c4b957960383abbd5fffe61ad64369206586475a14ad3b54b6ff09d3a75`。
- 旧基线 `out/pre-edges.wasm` SHA-256：`7661d8955f64b421c9170565913b7b1b5cb2c4144493de118a3a80540a8fe171`。
- 新旧 WASM 的实战 delta 回放输出逐请求、逐轮逐字节一致。

### 2.4 验证管线

- `tools/prepare-performance.mjs` 将当前 `src/`、`compat/src/` 和 WASM 复制到忽略的 `out/performance-fixtures/site`，只在隔离夹具中构建网页适配版；支持 `fast/render/full/battle`。
- `tools/check-performance-fixture.mjs` 在测试前后核对源文件列表和 SHA-256，防止对旧 fixture 测量。
- `tools/verify-performance.mjs` 增加 `fast`、`render`、`full` 三档，计时任务串行，渲染 conformance 可有界并行且有按源码/运行时表/黄金图/Chrome 版本的缓存。
- `tools/conformance-typora.mjs` 支持 `--out` 和 `TYPORA_CONFORMANCE_JOBS=1..8`；`tools/render-golden.mjs` 支持可配置 ready timeout。
- `game-frame-budget.mjs` 使用固定种子、交替 A/B 顺序、独立 raw timings、几何和卡牌状态检查；HUD 区域由采样时的 transformed `getBoundingClientRect()` 得到，要求非空且与 viewport 相交。像素门按同模式校准噪声，不允许 elixir 区域出现超出校准的差异。
- `tools/layout-replay.mjs` 可以自动捕获皇战真实 delta 请求并保存 `.payloads.json`，也可以用 `--input` 复用；提供逐 payload、逐 round 的输出比较和 raw timings。没有 `--compare` 时 `outputEquivalent` 为 `null`，不会把未比较误报成等价。
- `tools/wx-smoke.mjs` 现在在 bundle 执行前开始启动窗口采样；`TYPORA_WX_TRACE=1` 时还收集 `[typora-perf]`、`[typora-perf-spike]` 和布局 trace。稳定窗口仍是等待 3.5 秒后另采 180 个 rAF 间隔。

### 2.5 文件变更索引

| 文件 | 本轮职责 |
| --- | --- |
| `compat/src/ui/tree.js` | layout source/aggregate dirty 区分、scoped layout source 标签、局部布局计划与脏标记行为 |
| `src/page/boot.js` | viewport 样式/相对字号缓存接线、full/scoped/sync layout 诊断、微信 perf 日志、加载页生命周期字段 |
| `src/page/css.js` | `createViewportStyleCache()` |
| `src/page/scene.js` | scoped recollect、detached item 的 full collect 回退、静态段清理 |
| `src/layout/rust-backend.js` | delta build/kernel/apply/container 计时与容器收敛 pass |
| `layout-kernel/src/layout.rs` | edges 热路径静态属性键 |
| `layout-kernel/src/style.rs` | CSS math function 无分配 ASCII case-insensitive 识别与测试 |
| `layout-kernel/dist/layout_kernel.wasm` | Rust release 产物，必须和内核源码一起处理 |
| `test/viewport-style-cache.test.mjs` | 新样式缓存单测 |
| `package.json` | 新增单测文件和 `bench:layout-replay`、`bench:game-frame`、三档 `verify:perf` script |
| `tools/prepare-performance.mjs` | 隔离 fixture 构建，支持 fast/render/full/battle |
| `tools/check-performance-fixture.mjs` | fixture 与当前源码/WASM SHA-256 equality gate |
| `tools/verify-performance.mjs` | 串行性能 suite、分档、报告和 fixture 前后检查 |
| `tools/game-frame-budget.mjs` | 固定 seed 皇战 A/B、HUD transformed rect、几何/牌态/像素/尾延迟门 |
| `tools/layout-replay.mjs` | 皇战真实 delta 捕获、payload 保存、旧新 WASM 逐轮逐请求输出等价和 raw timing |
| `tools/wx-smoke.mjs` | wx mock 双窗口采样；当前 sampler 在 bundle 执行前启动，trace 可选 |
| `tools/conformance-typora.mjs` | `--out`、有界 render worker、源码/浏览器版本缓存、错误退出码 |
| `tools/render-golden.mjs` | 可配置 render ready timeout、render error 进入结果 |
| `tools/fly-animation.mjs`、`frame-budget.mjs`、`page-diff.mjs`、`screen-cycle.mjs`、`viewport-adapt.mjs` | 支持 `TYPORA_TEST_SITE`，让所有性能/正确性门使用隔离 fixture |
| `README.md`、`docs/PERFORMANCE.md`、`docs/WX-PERFORMANCE.md`、`docs/WX-MINIGAME.md`、`docs/WX-DIRECT-ICON-ISSUE.md`、`docs/RENDER-PERF-GOAL.md` | 基线、方法、wx 限制、直绘状态和交接口径更新 |

## 3. 已验证数字（第一周期，历史）

### 3.1 完整浏览器门

完整报告：`verify-output/performance/full-2026-12-14T17-37-03-654Z.json`，运行时间 389.7 秒，**26/26 通过**，前后 fixture 源核对均通过（40 个文件）。报告生成时的主要结果：

| 门 | 结果 |
| --- | --- |
| unit tests | 134/134 |
| runtime layout | 136/136 |
| conformance | 136/136 |
| pixel probes | 69/69 |
| layer equivalence | 0 差异 |
| page diff（羊，800×997 / 1440×900） | 0.29% / 0.26% |
| stress（400 节点，1440×900，动画/滤镜/文本，原版/Typora 各 360 帧） | p99 约 20.3 / 20.4ms；两边均无 >25ms 间隔 |
| wx-smoke 稳态门 | 羊、砖、果均 PASS；各稳定窗口 180 帧，p99 <60ms |

注意：这份完整报告生成于本次 `wx-smoke` 启动采样改为“bundle 执行前开始”之前。它仍是完整门的最后一份 26/26 证据，但修改 `tools/wx-smoke.mjs` 后应重新跑 full，不能把旧报告当作新采样器的完整回归。

### 3.2 皇战样式缓存 A/B

报告：`verify-output/performance/clash-frame-2026-12-14T17-38-05-091Z.json`。Chrome headless/SwiftShader，390×844，固定 seed `1592594996`，六轮交替，每种模式 1080 个采样帧。该报告的所有 correctness gate 均通过：scene、geometry、layout geometry、card state、no full layouts、HUD pixels。

| 指标 | 无缓存 | 样式缓存 | 变化 |
| --- | ---: | ---: | ---: |
| collect p50 | 2.7ms | 1.9ms | -29.6% |
| frame p50 | 4.6ms | 3.9ms | -15.2% |
| frame p90 | 6.1ms | 5.6ms | -8.2% |
| frame p99 | 14.6ms | 12.8ms | -12.3% |
| frame max | 40.9ms | 28.7ms | |
| interval p99 | 20.4ms | 20.2ms | |
| cache hits | 0 | 81,660 / 92,442 lookups（88.3%） | |

稳态布局源仍是 `b#timer → header.battle-top`（28 nodes、4 upserts）和 `b#elixir-count → div.battle-bottom`（60 nodes）；两模式没有 full layout，几何与 HUD 像素门相同。此前更早报告中的 `4.5→3.4ms`、`15.2→10.4ms` 是较早成功测量，不是本轮最终 17:38 报告的数字。

### 3.3 Rust delta replay

现场捕获报告：`verify-output/performance/layout-replay-2026-12-14T17-46-47-543Z.json`，输入：`verify-output/performance/layout-replay-2026-12-14T17-46-47-543Z.payloads.json`。

- 自动捕获到 20 条请求；请求中包含 title/deck/battle 路径和精确 60-upsert 的 elixir 请求（index 19，tree `t9`，`reset:true`）。
- `--compare out/pre-edges.wasm --rounds 200`：两版本共比较 4,040 个 payload-round 组合，`outputEquivalent=true`。
- 精确 60-upsert 请求 index 19：新 WASM p50/p90/p99 `6.875/8.492/10.906ms`；旧 WASM `9.125/12.019/14.211ms`。
- 同一输入再次 `--rounds 200` 的复测报告 `layout-replay-2026-12-14T17-50-48-939Z.json` 仍逐字节等价，60-upsert p50/p90/p99 为新 `6.352/7.314/11.264ms`、旧 `8.353/9.864/13.474ms`。这是主机调度噪声下的复测范围，不应把一次 p99 当成跨机器固定常数。
- `layout-replay-2026-12-14T17-48-29-726Z.json` 只使用新 WASM，故 `outputEquivalent:null`；这是工具预期行为，不是失败。
- 旧的 `verify-output/performance/layout-replay-final.json` 在修正精确 `upserts===60` 聚合前生成；其 index-18 单项原始数据可参考，但 pooled target60 不能引用。

### 3.4 微信 mock 启动与稳态

完整门旧采样（报告：`wx-sheep-sheep-2026-12-14T17-43-05-056Z.json`、`wx-brick-breaker-2026-12-14T17-43-18-937Z.json`、`wx-fruit-ninja-2026-12-14T17-43-33-225Z.json`）的 transition 是在 `__typora.lastFrame` 出现后才开始，稳态前等待 3.5 秒：

| 游戏 | transition p99/max | steady p99/max | ≥60ms transition |
| --- | ---: | ---: | ---: |
| sheep-sheep | 20.3 / 20.6ms | 20.5 / 20.7ms | 0 |
| brick-breaker | 40.3 / 60.0ms | 20.4 / 21.0ms | 2 |
| fruit-ninja | 20.5 / 20.7ms | 20.2 / 20.4ms | 0 |

为避免漏掉 bundle 执行、首个 forced layout 和首帧编译，当前 `wx-smoke.mjs` 已改为在页面 init script 中先装 rAF sampler，再加载游戏 bundle。带 `TYPORA_WX_TRACE=1` 的砖块报告为 `wx-brick-breaker-2026-12-14T17-58-23-324Z.json`：

- transition `p50/p90/p99/max = 20/40/359.9/600.1ms`，11 个间隔 ≥60ms；这是包含最早启动阶段的新口径，不能与旧 transition 数字直接横比。
- steady `p50/p90/p99/max = 20/20.1/20.4/20.6ms`，0 个间隔 ≥60ms，报告 PASS。
- trace 确实看到一次约 330 节点的 full layout：采样 paint 记录约 `frameMs=89ms`、`layoutMs=74ms`，delta trace 约 `buildMs=24ms`、`kernelMs=20ms`、`containerMs=27ms`。这说明启动/加载页转换仍是主要热点之一。
- 同一 trace 的游戏回调 `gameMax` 约 7ms；因此这次证据支持“至少一次慢帧由 Typora full layout/容器收敛造成”，但不能把所有启动窗口间隔都归因给这一帧。初始强制布局、GPU 编译和浏览器调度仍需分开测量。

## 4. 已否决或撤回的实验

1. **跳过相同 inline style 写入**：六轮 A/B 的 frame median 曾约 `4.5→2.6ms`（-42.2%），collect median 约 `2.7→0.8ms`，但 frame p99 `15.0→17.2ms`（+14.7%），并且 elixir bar 出现可重复的 1,717 像素差异。已撤回，不要重新启用或把这组数字当最终收益。
2. **dirty-node index 实验**：早期 A/B 没有可靠地走到 indexed build，不能作为性能结论，已放弃。
3. **改变 timer/elixir 的布局触发**：文字宽度真实改变，会改变几何；保留 reflow。
4. **降低 DPR/backing 分辨率或隔帧上传**：违反画质约束，未启用。微信直绘继续使用真实 `pixelRatio`。
5. **把浏览器 mock 结果当成真机结论**：不允许。mock 只验证真实小游戏包和 wx 分支在 Chrome 宿主下的行为；模拟器、真机、DPR/120Hz 连续帧和锐度仍需独立证据。

## 5. WeChatIDE 状态与 blocker（2026-12-16 更新）

- `check_wechatide_status --skill-version 0.4.2`（client `dsh`）返回 `versionRelation=equal`、`loginExpired=false`；CLI token 不要求，MCP token 由工具管理。
- 已复用打开 `minigame-1` 项目窗口、`simulator_refresh`；对最新同步包完成 lobby → 皇室战争标题 → 卡组 → 对战，`get_simulator_console` 过滤 error 为空。
- 尚未完成：九款全矩阵、最新包真机、iOS JSVM、旧包羊了个羊卡槽图标复核、自动真机调试/连续帧量具。不要因为浏览器 mock 或一条模拟器路径 PASS 就宣称微信设备性能通过。
- 最新同步步骤/哈希/回滚见 [MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)；`minigame-1` 无本地 Git，回滚依赖 `out/` 备份。

## 6. 复现命令

在 PowerShell 中执行，先设置本机 Chrome：

```powershell
cd D:\Projects2027\lowpoly-game\typora
$env:CHROME = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
```

准备隔离夹具并核对：

```powershell
node tools/prepare-performance.mjs full
$env:TYPORA_TEST_SITE = (Resolve-Path 'out/performance-fixtures/site').Path
node tools/check-performance-fixture.mjs
```

完整门（当前启动采样器改动后必须重新跑一次）：

```powershell
Remove-Item Env:TYPORA_TEST_SITE -ErrorAction SilentlyContinue
node tools/verify-performance.mjs full
```

`verify-performance` 会自己设置隔离 `TYPORA_TEST_SITE`。报告会写到 `verify-output/performance/full-*.json` 和 `latest-full.json`。

单独跑皇战 A/B：

```powershell
$env:TYPORA_TEST_SITE = (Resolve-Path 'out/performance-fixtures/site').Path
$env:TYPORA_FRAME_TRIALS = '6'
$env:TYPORA_FRAME_SEED = '1592594996'
node tools/game-frame-budget.mjs
```

捕获并回放真实布局请求：

```powershell
$env:TYPORA_TEST_SITE = (Resolve-Path 'out/performance-fixtures/site').Path
node tools/layout-replay.mjs --compare out/pre-edges.wasm --rounds 200
```

复用已有输入时直接用 `node` 最稳妥（Windows 下不要依赖 npm PowerShell shim 转发参数）：

```powershell
node tools/layout-replay.mjs `
  --input verify-output/performance/layout-replay-2026-12-14T17-46-47-543Z.payloads.json `
  --compare out/pre-edges.wasm --rounds 200
```

只测新 WASM 时：

```powershell
node tools/layout-replay.mjs `
  --input verify-output/performance/layout-replay-2026-12-14T17-46-47-543Z.payloads.json `
  --rounds 3
```

此时报告的 `outputEquivalent` 应为 `null`，这是因为没有提供比较 WASM。

当前 wx trace：

```powershell
$env:TYPORA_TEST_SITE = (Resolve-Path 'out/performance-fixtures/site').Path
$env:TYPORA_WX_TRACE = '1'
node tools/wx-smoke.mjs brick-breaker
node tools/wx-smoke.mjs sheep-sheep
node tools/wx-smoke.mjs fruit-ninja
Remove-Item Env:TYPORA_WX_TRACE -ErrorAction SilentlyContinue
```

## 7. 新会话的下一步顺序（2026-12-16 更新）

1. 先读 [README.md](README.md)、[ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)、[PERFORMANCE.md](PERFORMANCE.md)、[WX-PERFORMANCE.md](WX-PERFORMANCE.md)、[WX-MINIGAME.md](WX-MINIGAME.md)、[RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md) 和本文；确认 `git status`，不要清理或覆盖他人未提交改动（如 `games/random-dice`）。
2. 最新完整门已全绿（26/26，608.6s）；若改动后回归，按 `PERFORMANCE.md` §2 运行 `node tools/verify-performance.mjs full`。单测为 140/140。
3. 剩余优先级：场景 `fullCollect`/局部增删收敛 → 保留式渲染与通用 2D 合批 → Rust session changed-only/JS 增量与 release → 切屏可见卡组首次 build/kernel 与 G1 后续 → 真机/模拟器全矩阵与输入/测量尾部。详见 [RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md) §4/§6。
4. 改布局时同时记录 build/kernel/apply、布局触发来源与节点数；改渲染时同时保留像素/几何/HUD 门；不把宿主噪声或单次 60ms rAF 当结论。
5. WeChatIDE 登录态正常（client `dsh`）；`minigame-1` 已同步并验证一条皇室战争模拟器路径，后续同步按 [MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)，不要覆盖其 `project.config.json`/`project.private.config.json` 等自定义文件。
6. 验收通过的改动仍按纪律在 typora 子仓小步 commit + push，不自动 bump 根仓 gitlink；只有用户点名发布节点才处理根仓。

## 8. 建议的新会话开场文本

可将下面这段直接发给新会话：

> 请在 `D:\Projects2027\lowpoly-game\typora` 继续 Typora 性能优化。先完整阅读 `docs/README.md`、`docs/ANALYSIS-REPORT-STATUS.md`、`docs/PERF-HANDOFF-2026-12-15.md`、`docs/PERFORMANCE.md`、`docs/WX-PERFORMANCE.md`、`docs/WX-MINIGAME.md`、`docs/RENDER-PERF-GOAL.md`。当前引擎代码到 `7b29000`、最新完整门 `full-2026-12-15T15-27-54-565Z.json` 26/26（608.6s），九份同事报告目标未完成、Phase 1 已完成到 Round 24/24；`minigame-1` 已同步（见 `docs/MINIGAME-1-SYNC.md`）。请保持 `games/random-dice` 中他人改动不动；按 `RENDER-PERF-GOAL.md` §4/§6 的剩余优先级继续，每轮先复测基线、单假设最小改动、同场景 A/B、硬门全绿，更新文档并小步提交推送 typora 子仓；未经明确要求不要再改 `minigame-1`、不自动 bump 根仓 gitlink。所有结论须有可复现 A/B/tail latency/正确性门证据，不降低 DPR/分辨率/阴影/后处理/纹理/采样。

## 9. 本轮续作进展（2026-12-15，本地）

- **WechatIDE**：`wechatide -c OpenCode auth` 授权成功，`check_wechatide_status --skill-version 0.4.2` 返回 `versionRelation=equal`、`loginExpired=false`（当前用户已登录）。`minigame-1` 以 reuse 打开窗口，`simulator_refresh` 后截图/控制台取证：lobby → 羊了个羊 → 教程确认 → 点一张亮牌，控制台无 error，卡槽计数 0/7→1/7，天空/草地/沙地像素采样正常。注意该工程包内仍是旧 `shared/typora.js` 与旧 `layout_kernel.wasm.br`（未同步本轮改动）；旧包点牌后卡槽占位移动但牌面图标未显示，需在允许同步当前 Typora 构建后复核。未修改 `minigame-1`。
- **完整门（优化前，新 sampler）**：`full-2026-12-14T18-33-14-726Z.json`，26/26，424.0s；三款 wx-smoke 均 PASS（transition 羊 20/20.1/80/980ms、砖 20/40/379.9/580.1ms、果 20/20.1/299.8/1180ms）。
- **本轮新增优化（仍在工作树，未 commit/push）**：
  - `src/page/boot.js`：仅在编译产物存在 `@container` 规则时注册 `afterLayout` 容器尺寸登记；无规则页面跳过整树样式扫描（brick 启动 trace containerMs 14–18→0、加载页摘除 16→0）。
  - `compat/src/boot.js`：boot 期 raw 空白文本延后到整棵树建完后统一解析，避免 appendChild 反复失效父/祖先计算样式后的重复级联（profile 中 resolveComputedStyle inclusive 约 294→140ms）。
  - `compat/src/ui/tree.js`：按活动选择器能力收敛计算样式失效（无结构伪类跳过 append/insert/remove 整树失效；仅 :first-child 时走首元素快路径；class/attr 仅在 :has/+/~ 存在时上溯）；brick 启动 forced layout upserts 343→10、加载页摘除 330→6，加载页摘除 trace 约 46→13–14ms。
  - `src/text/measure.js`：xHeight/spaceWidth 按 font+spacing+variant+host 缓存。
  - 文档已回填新数字；`docs/PERFORMANCE.md` 启动节与 `docs/WX-PERFORMANCE.md` 启动拆解有分段表。
- **完整门（优化后）**：`full-2026-12-14T18-53-47-059Z.json`，26/26，635.5s（conformance 渲染缓存因运行时变更全量失效）；unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke PASS（transition 羊 20/20.1/60/980ms、砖 20/39.8/280/580ms、果 20/20.1/259.9/1080ms；steady p99 均 ≤20.5ms）。皇战最新 A/B：frame 中位 5.4→3.8ms、collect 3.3→1.9ms、p99 18.1→12.4ms。
- **下一步**：首屏同步布局 build 仍约 111–151ms（文本度量 + 样式级联/内核）、kernel 约 29–52ms；渲染器浏览器 mock 一次性成本（createGLContext、shader program、首个组目标）与 getUniformLocation 延迟是后续分段。继续保持「不改游戏源码、不降画质、不 commit/push/同步 minigame-1」。
- **第 1 轮（2026-12-15，目标模式）**：`compat/src/ui/tree.js` 增加 `ACTIVE_RULES` 右端复合选择器索引（tag/id/class 桶 + 原规则顺序；自定义 rules 数组仍全量扫描）：启动 profile 中 `matches` 自身约 35→14ms、`resolveComputedStyle` 约 21→17ms。核实文本测量下限：brick 首屏约 103 次唯一 (font,text) miss≈100ms，headless Chrome 首次字形整形主导；按字体分画布池实验无净收益已回退，因此不再以 build ≤70ms 为短期硬目标。完整门 `full-2026-12-14T19-25-10-839Z.json` 26/26（573.9s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS；皇战最新 A/B frame 中位 3.8→2.8ms、collect 2.1→1.0ms、p99 12.7→10.0ms。改动已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 2 轮（2026-12-15，目标模式）**：`layout-kernel/src/lib.rs` 与 `layout.rs` 持久 session 热路径优化：session 改 preorder `Vec<Node>`、文本/样式原位 upsert、reset preorder 快速接管、Engine children/path_index 借用 `&str` 键；新 WASM SHA-256 `5a6cba73ffcd26b879f67e6cebdfb75c312648c7fd9b23ca6747f67cb6d87252`。`layout-replay` 20 payloads×200 轮 `outputEquivalent=true`，60-node p50 6.527→5.902ms、pooled mean 5.092→4.513ms、reset payload 0 2.717→1.607ms。brick trace 首屏 kernel 25–28ms、加载页摘除合计 7–8ms、后续 full-tree kernel 5–7ms。完整门 `full-2026-12-14T19-42-46-433Z.json` 26/26（392.9s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 3 轮（2026-12-15，目标模式）**：`layout-kernel/src/layout.rs` Engine 缓存每节点 display/position/非 em fontSize 与 display_none/out_of_flow/flex/grid 布尔标志，避免布局过程反复查 serde_json Map/解析字符串；新 WASM SHA-256 `50393d19c6b2cac7f08fd9484ce91a7d9f3f74b9d7269837e15c5fec14770925`。原生 bench payload9 run 20.045→16.045ms、payload19 4.459→3.781ms；`layout-replay` 对第 2 轮 wasm `outputEquivalent=true`：60-node p50 6.094→4.986ms、p99 6.833→5.745ms，pooled p90 19.014→15.546ms、p99 27.111→22.677ms。完整门 `full-2026-12-14T19-53-35-576Z.json` 26/26（396.0s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 4 轮（2026-12-15，目标模式）**：`layout-kernel/src/style.rs` 整数 `Npx` 快速解析（小数/科学计数法保留 `f32::from_str` 舍入）；`layout.rs` Engine 预解析每节点 margin/padding/border 三组长度（%`/`em 留运行时 fallback），60 处调用改 Engine 方法并删除旧 free helpers；新 WASM SHA-256 `105a85af2294af59227ec95bd7730f8cb9e5680c92ea23ca932bee869efa3837`。`layout-replay` 对第 3 轮 wasm `outputEquivalent=true`：60-node p50 5.034→3.601ms（−28.5%）、p99 5.489→4.165ms，pooled p90 15.596→11.422ms、p99 22.714→17.308ms。完整门 `full-2026-12-14T20-12-29-737Z.json` 26/26（407.8s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 5 轮（2026-12-15，目标模式）**：`src/gl/renderer.js` 将 backdrop-filter 与 box-shadow 的 BACKDROP_FRAGMENT/BOX_FRAGMENT program 拆成各自惰性初始化，uniform/attr 位置在首次创建时缓存；brick 标题页启动期 program link 总计约 126→116ms（backdrop ~12ms 不再编译；box 首帧按需）。完整门 `full-2026-12-14T20-24-29-236Z.json` 26/26（566.3s，conformance 缓存因渲染源码变更全量失效），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 6 轮（2026-12-15，目标模式）**：`layout-kernel/src/layout.rs` 增加 StyleText 每节点热样式原文缓存（38 键一次预取，raw/keyword/resolved_px_key 读取，未列键兜底）；新 WASM SHA-256 `e1d51fe111fc0511bed4e15ca062c9afdd326c5cfac733100d8ca596025ac50f`。`layout-replay` 对前一轮 wasm `outputEquivalent=true`：60-node p50 3.397→2.784ms（−18.0%）、p99 3.713→3.001ms，pooled p90 10.624→8.630ms、p99 16.145→13.659ms。完整门 `full-2026-12-14T20-39-17-203Z.json` 26/26（381.9s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 7 轮（2026-12-15，目标模式）**：`layout.rs` 增加 `StyleLengths` 热长度预解析（19 键，不含 %/em 一次解析，%/em 动态 fallback；left/right/top/bottom 加入 StyleText；调用点改 length_key/resolved_px_key）；新 WASM SHA-256 `0e96faf0a8a8f9fe1af22b7a3067ce7d89f9d5c0b5bde32c7232de250597d965`。`layout-replay` 对第 6 轮 wasm `outputEquivalent=true`：60-node p50 2.800→2.559ms（−8.6%）、p99 3.289→3.049ms，pooled p90 8.667→8.130ms、p99 13.768→12.948ms。完整门 `full-2026-12-14T20-48-28-857Z.json` 26/26（378.8s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 8 轮（2026-12-15，目标模式）**：`clamp_main_size` 改用 `&Engine`+index 缓存读取 boxSizing/min/maxWidth/min/maxHeight；marginTop/Bottom 与 gridTemplateAreas/gridAutoFlow/gridAutoRows/gridAutoColumns 补进 StyleText 预取；新 WASM SHA-256 `3d53423e7dafebaf973255ce8b3b09acb1b6ea7ade6a50b42ca28de6a7ef7a20`。`layout-replay` 对第 7 轮 wasm `outputEquivalent=true`：60-node p50 2.563→2.463ms（−3.9%）、p90 2.830→2.670ms、p99 3.988→3.713ms，pooled p90 8.089→7.808ms、p99 13.341→12.802ms。完整门 `full-2026-12-14T20-57-36-668Z.json` 26/26（375.7s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 9 轮（2026-12-15，目标模式）**：CachedLength 增加 Percent/Em/Rem 系数缓存（按 %→rem→em 顺序）与空/auto/none/normal 快速路径；line_height_of 改 Normal/Factor/Absolute/Vanished/Dynamic 预分类；新 WASM SHA-256 `47669540df82725256b843ff1fbeca2575c44ef0374494cc882ff956aafe0847`。`layout-replay` 对第 8 轮 wasm `outputEquivalent=true`：60-node p50 2.509→2.448ms（−2.4%）、p90 2.673→2.624ms、p99 2.982→3.014ms，pooled p90 7.896→7.670ms、p99 12.772→12.423ms。完整门 `full-2026-12-14T21-07-20-529Z.json` 26/26（379.7s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。另用临时 GL 慢调用插桩（已撤除）定位 brick 启动慢点：首个 makeGroupTarget→makeTarget 的 checkFramebufferStatus 267–337ms（Chrome/SwiftShader 宿主）、program link 约 120–160ms；opacity 组由 .crt 与动画中的 .shell 等触发，不能简单消除。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 10 轮（2026-12-15，目标模式）**：`src/gl/renderer.js` makeTarget 增加 validate 参数（启动目标继续校验）；makeGroupTarget 用 validate=false 且 MSAA/单采样分支不再重复 checkFramebufferStatus（有效性由启动时同格式主目标校验，mainTarget===sceneTarget 决定回退）。brick mock 慢 GL 调用（≥5ms）合计 395–467ms→130–153ms，checkFramebufferStatus 停顿消失。完整门 `full-2026-12-14T21-16-38-206Z.json` 26/26（562.7s，conformance 缓存因渲染源码变更全量失效），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 11 轮（2026-12-15，目标模式）**：`src/gl/renderer.js` 启动期 7 个常用 program 批量并行链接（`KHR_parallel_shader_compile` + `COMPLETION_STATUS_KHR`，无扩展回退同步；复用 shaderCache、保留失败诊断）。fresh Chrome 真实 shader 微基准同步 140.5/183.4/140.4ms vs 批量 59.4/66.7/55.2ms；应用内 ≥5ms GL 慢调用 130–153ms→23ms。完整门 `full-2026-12-14T21-32-17-694Z.json` 26/26（588.9s），unit 134/134、conformance 136/136、pixel probes 69/69、page-diff 0.29%/0.26%、三款 wx-smoke 全 PASS。已提交推送 typora 子仓，未 bump 根仓 gitlink、未同步 minigame-1。
- **第 12 轮（2026-12-15，目标模式，终局核对）**：最新完整门 `full-2026-12-14T21-32-17-694Z.json` 26/26；皇战 optimized 1080 帧稳态无 >40ms，分段 collect p99 1.8ms、draw p99 3.0ms、layout p99 4.6ms——未达到“稳态最大分段 ≤ 16.7ms 的 10%”，目标保持 active，不标记 complete。尝试惰性创建启动未用离屏目标（textTarget/snapTexture/backdropA/B/backdropFbo）：≥5ms GL 慢调用 23→19ms，但 brick boot 中位 1062→1081ms（宿主噪声，无净收益），已回退，未提交代码。本轮无代码改动；文档提交后继续可见剩余瓶颈：测量下限、createGLContext 宿主成本、稳态 draw/layout 分段。未 bump 根仓 gitlink、未同步 minigame-1。
- **新周期开工（2026-12-15 晚，目标模式）**：新目标为大量 UI 同屏动画渲染效率（见 `docs/RENDER-PERF-GOAL.md` §0.1）。新增 `stress-check.mjs --anim-all`（所有卡片 1.2s transform+color CSS 动画）并建立基线：n=300、1440×900、text 时 Typora frame p50/p90/p99/max **40.1/60.1/80.1/119.8ms**、回调 p50 48ms；原版 Chrome p99 20.2ms。对照无文字 anim-all 仍 40.1/100ms，静态文字 20/20.1ms，既有 n=400 压力门 p99 20.1ms PASS；瓶颈在动画/动态绘制通路而非静态布局或文字栅格。本轮仅新增夹具模式、工具参数与基线文档，未改运行时源码；下一步做 CDP/`lastFrame` 分段归因后开始合批/动画快路径。新增夹具模式与基线已提交推送 typora 子仓；未 bump 根仓 gitlink、未同步 minigame-1。
- **动画周期第 1 轮（2026-12-15）**：实现动画 overlay 渲染样式快路径（`compat/src/ui/tree.js` 新增并导出 `baseLayoutStyleOf`，`src/page/boot.js` `sceneRenderStyleOf` 缓存基态并只合并 transform/opacity/color/backgroundColor，复杂键/currentColor 回退旧路径；`src/page/scene.js` 支持注入 renderStyleOf；`compat/src/bundle.js` 导出更新）。CDP/`lastFrame` 归因 collect 22–35ms、样式约 1.8 万 miss/s；同页 A/B collect p50 35.0→5.3 / 40.3→8.5ms、frame p50 50.2→33.4 / 57.8→51.9ms、样式 miss 59,055/59,690→0，300 节点快/慢样式 JSON 全等。完整门 `full-2026-12-15T06-36-39-434Z.json` 26/26（400.9s；首次完整门报 Clash 六轮 timer/trace 时序误报，单独六轮与次轮完整门 PASS）。端到端 anim-all 仍受绘制/SwiftShader 限制；下一目标 shadow cache 与 2D 合批。未 bump 根仓 gitlink、未同步 minigame-1。
- **动画周期第 2 轮（2026-12-15）**：`src/gl/renderer.js` 纯平移阴影缓存复用（拆 T/F 缓存键、基准平移位移贴图、屏幕边界裁剪时回退完整矩阵；纹理 LINEAR）与 miss 支撑集 scissor clear。同页 A/B（n=300 anim-all/text, 90 帧窗口）translate-cache vs full-matrix：frame p50 23.2→35.7 / 32.2→45.3ms、draw p50 12.9→25.6 / 20.0→32.3ms、gpu p50 20.1→30.3 / 26.6→38.3ms；定向门 npm 134/134、fly、page-diff 0.29%/0.26%、hover、layer 0 全 PASS。另修复 `tools/game-frame-budget.mjs` 的 wall-clock 相位误报（timer/clockRow 宽度与 elixirCount x/宽度归一化，布局几何改唯一快照集合比较；报告写入 geometryNormalization）。完整门 `full-2026-12-15T07-21-32-464Z.json` 26/26（457.0s），皇战报告 `clash-frame-2026-12-15T07-23-04-813Z.json`（frame 5.7→4.1ms、collect 3.4→1.7ms、p99 19.7→19.0ms，全部门 PASS）。下一目标：保留式渲染命令 + 2D 合批。未 bump 根仓 gitlink、未同步 minigame-1。
- **新总目标周期 Phase 0（2026-12-15）**：以 Desktop 九份同事分析报告为工作清单（含皇室战争微信模拟器实测 26–70ms HUD scoped layout / 572/277ms 切屏尖峰）。Phase 0 量具：`callKernel` 拆 JSON encode/wasm call/parse 与 response 字节/节点；layout trace 增加 visited/scope/removed/reset/kernelCalls；`layout-replay` 拆 `target60Reset` 与 `steadyRows/steadyPooled`（纠正 60-node reset 口径）；`glyphsFor` 改用 `textByItem` Map。完整门 `full-2026-12-15T07-45-52-434Z.json` 26/26（707.3s）。9 份报告实施清单见本地 `out/colleague-*-plan.md`；未改游戏源码，未 bump 根仓 gitlink，未同步 minigame-1。
- **新总周期第 1 轮（2026-12-15）**：`src/gl/renderer.js` 渐变解析缓存（背景原文+背景盒尺寸键，上限 256，`__typoraGradientCacheProbe` hits/misses，`__typoraDisableGradientSpecCache` A/B 开关）与 fillGradient 的 Float32Array(32/8) scratch 复用落地。同页 A/B（n=300 anim-all/text，120 帧窗口）：cache vs 每次解析 frame p50 42.7→46.7 / 49.5→51.4ms、draw p50 24.4→28.3 / 31.5→32.3ms，缓存臂 hits 4410、misses 0。完整门 `full-2026-12-15T08-05-57-065Z.json` 26/26（812.5s）。负结果：Rust L1 样式预处理缓存（Node.prepared OwnedStyleText）输出等价但 2000 轮 HUD payload p50 0.213 vs 0.211ms、200 轮 steady pooled 0.284→0.307ms，无明确收益且增加内存，已回退未提交；后续 L1 需改结构索引/布局几何跳过。未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 2 轮（2026-12-15）**：`compat/src/ui/tree.js` textContent 同宽快路径升级：安全跳过无内容依赖选择器场景的 `invalidateComputed()`（`:empty/:has(/::first-letter/::first-line` 存在时保持旧失效语义），并为旧文本宽度/行高增加按 computedStyle+text 的节点缓存，旧文本不再重复 measure；`__typoraDisableTextContentFastPath` 可回退旧路径。定向 A/B（300 个 .note 每帧更新同宽数字，80 帧窗口，toggle）：measureCalls 29,850/30,225 vs 48,000、collect p50 11.3/11.1 vs 14.8/15.2ms、frame p50 91.4/94.1 vs 99.5/102.5ms，缓存命中旧度量 17,550/17,775 次、跳过 invalidation 17,775/18,000 次。完整门 `full-2026-12-15T08-22-43-959Z.json` 26/26（846.7s）。未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 3 轮（2026-12-15）**：`compat/src/ui/tree.js` + `src/page/scene.js` 文字专用刷新：同宽 textContent（无失效且同帧无其他本节点非文本改动）打 `_paintTextSource`，scene 将这类来源只做 `refreshTextPlan`，普通来源及后代用 `fullRefresh` 走完整 refreshItem；`__typoraDisableTextOnlySceneRefresh` 可回退。定向 A/B（300 个 .note 每帧同宽更新，80 帧窗口）：collect p50 11.5 vs 12.3 / 11.2 vs 11.3ms，frame p50 95.1 vs 103 / 100.9 vs 94.6ms（噪声大）；完整门 `full-2026-12-15T08-40-57-066Z.json` 26/26（861.1s）。未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 4 轮（2026-12-15）**：字形图集脏矩形局部上传落地：`glyphs.js` `takeUpload()`（canvas 后备像素脏矩形，reset/扩容 full）；`renderer.js` `updateTextureRegion`（WebGL2 texSubImage2D + UNPACK_SKIP_PIXELS/ROWS 源裁剪，finally 复位）；`scene.js` 首次消费 full、版本变化按 full/rect 上传；`__typoraDisableGlyphAtlasPartialUpload` A/B 开关，`__typoraGlyphUploadProbe` counters。A/B（每帧新增 2 字形、40 帧、n=20）：区域 arm 39/40 次上传 0.85/0.86MB，整图 arm 40 次 167.77MB（约 196×减少），frame p50 13.9/18.0 vs 14.8/15.9ms（噪声）。完整门 `full-2026-12-15T08-59-03-236Z.json` 26/26（877.3s）。WeChat DevTools CLI 登录/授权现已通过（client dsh，skillPath 可用）；尚未用独立 wx 构建跑模拟器 trace。未 bump 根仓 gitlink、未同步 minigame-1。
- **微信模拟器复测（2026-12-15，Round 4 附带）**：WeChat DevTools CLI 授权通过（client dsh，skillPath 可用），独立导入 `typora/out/wx-sim/clash-royale`（未改 minigame-1、未改游戏源码）；本地实验包追加 trace 日志（未提交）。当前源码实测：HUD header 28 节点 4-upsert build 1–2ms / kernel 16–42ms；bottom 60 节点 14-upsert build 1–2ms / kernel 32–40ms；scoped 布局帧 layoutMs 29–66ms、frameMs 41–83ms；标题→卡组 frameMs 616ms（layout 374ms）、卡组→对局 frameMs 241ms（layout 108ms）。归因：HUD 最大分段为 Rust 内核几何布局，不是 JS build/request 或样式预处理；后续应验证局部布局/避免不必要内核布局路线，旧 minigame-1 未同步。
- **新总周期第 5 轮（2026-12-15）**：宽度变化 `textContent` 替换绕过无意义 APPEND 祖先失效：`tree.js` `onlyTextChild` 快路径保留新 Text 节点语义、跳过 `appendChild`，只有 `TEXT_CONTENT_INVALIDATES_COMPUTED` 为真时清本节点/祖先计算样式；开关 `__typoraDisableTextReplaceNoInvalidate`。模拟器同包同流程 A/B：头 HUD upserts 4→1、kernel 11–25→13–19ms；底部 60 节点 upserts 14→11、kernel 21–26→24–30ms；build 0–3ms；kernel 几何耗时未降。桌面完整门 `full-2026-12-15T09-25-33-289Z.json` 26/26（550.0s）。未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1；模拟器包为 out/wx-sim 独立导入。
- **新总周期第 6 轮（2026-12-15）**：局部子树布局（HUD 定时器）：`compat/src/ui/tree.js` 选取内容尺寸无关的容器（flex row width:auto + 确定 flex-basis + 非 auto min-width + nowrap；普通块 width:auto；显式宽度；排除 overflow auto/scroll、百分比 padding、static 候选含脱流后代）；`src/layout/rust-backend.js` 合成绝对定位旧盒（margin 0、border-box、height 固定或 auto），localKey 变化重置该 root session；`src/page/boot.js` 核对旧盒不一致则回退外围 scope；`compat/src/layout/index.js` layout 透传 options。开关 `__typoraDisableLocalScopedLayout`。模拟器 A/B：header 28 节点/1 upsert/kernel 12–16ms → 5 节点/1 upsert/kernel 0–1ms；底栏 60 节点/11 upserts/kernel 24–30ms 未变。桌面 local 样本 kernel 1.4–3.1→0.3–0.8ms。完整门 `full-2026-12-15T09-54-25-720Z.json` 26/26（539.6s）。未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 7 轮（2026-12-15）**：局部子树布局扩展到底栏圣水行：`tree.js` 允许 flex column 父级的显式宽度交叉轴候选（`.elixir-row`；flex row 主轴 min-width:auto 仍拒绝）。模拟器同包 A/B：禁用局部 header 28 节点/1 upsert/kernel 10–16ms、底栏 60 节点/11 upserts/kernel 21–26ms；启用局部 header 5 节点/1 upsert/kernel 0–2ms、底栏 16 节点/11 upserts/kernel 1–2ms。桌面候选验证：`.elixir-row` 局部 16 节点/kernel 0.4ms vs 非局部 60 节点/kernel 3ms，盒结果一致。完整门 `full-2026-12-15T10-05-55-121Z.json` 26/26（501.7s）。未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 8 轮（2026-12-15）**：字形实例化批次（2D 合批第一段）：`src/gl/renderer.js` 新增惰性 `GLYPH_BATCH` 着色器与批次 VAO；WebGL2 有 `drawArraysInstanced`/VAO 时同图集同 tint 字形 quad 合并为一次调用，4 顶点 TRIANGLE_STRIP 不变；单字形/WebGL1/不同 tint/background-clip 保留逐 quad；开关 `__typoraDisableGlyphBatch`、探针 `__typoraGlyphBatchProbe`。无图层 200 卡片动画文本 A/B（2s 窗口）：字形 draw call 3700→200，总 drawArrays 19000→15300（-19.4%），drawMs p50 无显著变化。完整门 `full-2026-12-15T10-22-57-497Z.json` 26/26（610.3s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 9 轮（2026-12-15）**：增量布局请求跳过隐藏后代（`src/layout/rust-backend.js`，开关 `__typoraDisableHiddenSubtreePrune`）：delta 请求仅保留 display:none 根，后代不入内核请求/序列化；会话差值移除旧路径、`applyBoxes` 归零；非增量请求仍发骨架。桌面/模拟器 A/B 节点：标题→卡组隐藏标题 scope 100→1、卡组 scope 306→273；卡组→对局 full body 617→106；可见屏盒和 removed(85)/hide 语义一致。模拟器切屏帧时间受宿主负载漂移大，未作净帧收益宣称；剩余瓶颈是可见卡组 273 节点首次 build/kernel + 首帧绘制。完整门 `full-2026-12-15T10-41-57-587Z.json` 26/26（395.9s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 10 轮（2026-12-15）**：输入命中热路径（`compat/src/ui/tree.js` `painted` 单次样式查表；`compat/src/ui/events.js` `hitTest` 去掉重复 display/visibility 查询、`onTouchMove` 复用单次命中给 hover/pointermove；开关 `__typoraDisableInputFastPath`，探针 `__typoraInputProbe`）。stress 页面 1440×900、400 次同点 pointermove A/B：legacy 178.3–194.5ms / 2 hitTest/事件 / 322 节点/事件；fast 90.1–92.7ms / 1 hitTest/事件 / 161 节点/事件。完整门 `full-2026-12-15T10-51-24-589Z.json` 26/26（695.7s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 11 轮（2026-12-15）**：粗指针移动零命中：`compat/src/ui/events.js` 在 `coarsePointer` 下跳过 hover hitTest 并清空 hover，拖动时不再为 pointermove 重跑整树命中；开关 `__typoraDisableCoarseHoverSkip`，诊断 `__typoraForceCoarsePointer`（wx 平台 pointerCoarse=true）。stress 强制粗指针 A/B（pointerdown 建立 pressed 后 400 次 pointermove）：legacy 89–106.7ms / 1 hitTest/事件 / 163 节点/事件；新路径 1.7–2.2ms / 0 hitTest。完整门 `full-2026-12-15T11-04-19-922Z.json` 26/26（536.1s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 12 轮（2026-12-15）**：空闲帧脏检查 O(1)：`compat/src/ui/painter.js` `isDirty(root)` 直接读布局根聚合 dirty 标志，不再每帧全树递归；旧递归开关 `__typoraDisableFastIsDirty`。1093 节点干净树 50k 次调用微基准 legacy 1183.9–1361.9ms vs fast 0.25–2.83ms；深层 markDirty 传播校验通过；皇战卡组强制刷新 A/B dirtyMs 中位 0.8–1.0 → 0.0ms。完整门 `full-2026-12-15T11-19-30-134Z.json` 26/26（743.7s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 13 轮（2026-12-15）**：事件派发快路径：`compat/src/ui/tree.js` 普通合成事件直接字段赋值，`dispatchEvent` 对无监听/无 on* 的祖先跳过 currentTarget 设置和空数组复制；开关 `__typoraDisableDispatchFastPath`。20 层祖先链 + 根监听、20k 次冒泡派发：legacy 196–212ms → fast 49–56ms，once/stopPropagation/on* 语义检查通过。排除：lineHeight:normal probe 复用（Clash 卡组计算值全 1.5 未命中）与显式 line-height 解析公式（ascent 偏差 0.1–1.75px）均未提交。完整门 `full-2026-12-15T11-37-04-047Z.json` 26/26（558.2s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 14 轮（2026-12-15）**：场景脏帧绘制源集合：`markDirtySource` 登记 `PAINT_SOURCES`，`takePaintSources` 经 boot 传给 scene；scene 对已有 item 的源直接使用，跳过整树 `_paintSource` 扫描，新节点/空列表回退旧扫描；开关 `__typoraDisablePaintSourceList`、探针 `__typoraPaintSourceProbe`；`compat/src/bundle.js`、`tools/build-game.mjs` 补 takePaintSources 导出。皇战 battle 5s 窗口 A/B：扫描节点 140,896–152,847 → 0，tracked 245–246 帧、约 10 源/帧；collectMs 各窗口 1.0/1.0/1.6 → 0.7/0.8/0.6ms。完整门 `full-2026-12-15T11-51-50-455Z.json` 26/26（551.0s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 15 轮（2026-12-15）**：源集合清除脏标记：`tree.js` 新增 `clearDirtyNodes(sources, root)`，只清源与祖先链（含 source 标记和 dirty 位），`removeChild` 聚合根登记 `DIRTY_AGGREGATE_ROOTS`；boot 传 `clearDirty` 回调给 scene，空源列表回退全树清理；探针 `__typoraDirtyClearProbe`，开关 `__typoraDisableTrackedDirtyClear`；`compat/src/bundle.js` 与 `tools/build-game.mjs` 补 `clearDirtyNodes` 导出。皇战 battle 5s 窗口 A/B：legacy 163–250 次全树清理、25.1–38.5 万节点；fast 0 次全树清理、241–251 tracked 帧；frameMs 2.3/2.1/2.8 → 2.2/1.7/1.2ms（宿主噪声大，被清节点数为确定性指标）。完整门 `full-2026-12-15T12-03-48-805Z.json` 26/26（598.2s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 16 轮（2026-12-15）**：背景图 dirty 扫描走源集合：`tree.js` 新增 `peekPaintSources`，boot 在建布局前传入 `backgroundImages.scanDirty`；root 是源时仍整树重扫（var 背景语义），否则只扫源列表已挂载元素；`__typoraBackgroundScanProbe` / `__typoraDisableBackgroundSourceScan`。皇战 battle 5s 窗口 A/B：legacy 118–251 次全树扫描、18.2–38.7 万节点；fast 0 全树节点、236–250 次源扫描（2,371–2,512 源节点），root 整树重扫 0 次；scanMs 0.4/0.3/0.1 → 0/0/0。完整门 `full-2026-12-15T12-15-49-205Z.json` 26/26（661.7s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 17 轮（2026-12-15）**：布局后清源走源列表：`tree.js` `clearLayoutSources(node, sources)` 传入源列表时只清这些源的 dirty.layout，legacy 递归回退；boot 在 runPendingLayout 末尾用 peekPaintSources 传入；开关 `__typoraDisableLayoutSourceClear`、探针 `__typoraLayoutClearProbe`。桌面皇战标题→卡组→对局 6s A/B：legacy 整树递归 28,836 节点访问；fast 17 次 sourceCalls/2,496 源、fullCalls/fullNodes 0。完整门 `full-2026-12-15T12-28-30-331Z.json` 26/26（603.9s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 18 轮（2026-12-15）**：切屏文字探针合并：`measure.js` 的 probePair 复用一个 wrapper/文本节点顺序量 normal 与显式 line-height，读数与旧双 wrapper 逐位一致；旧路径保留为 `__typoraDisableCombinedMeasureProbe` 回退，探针 `__typoraMeasureProbe`；无 DOM 小游戏早退。桌面皇战标题→卡组 3 轮 A/B：probeWrappers 164 → 82，clickToDeck 中位 279 → 265ms，sumBuild 105.6 → 109.2ms（宿主噪声内）。首跑因宿主 VBCSCompiler 1000% CPU 导致 wx-smoke p99 噪声失败；负载回落后完整门 `full-2026-12-15T13-05-48-498Z.json` 26/26（494.0s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 19 轮（2026-12-15）**：动态样式失效分类补全（B-P1-3）：`tree.js` `LAYOUT_PROPS` 与 Rust 布局读取键对齐并补齐字体/度量、flex/grid、盒模型/列/表格/边框；`Style.removeProperty` 按表分 layout/paint；`removeAttribute` 与 `setAttribute` 失效对称；4 个单测（unit 138/138）；`__typoraDisableLayoutPropClassification`（boot 前设置）可复现旧行为。皇战标题→卡组→对局+4s 两轮 A/B：新旧分类 layouts 完全相同（1/1/6），无新增布局触发。期间宿主高负载导致 fly/stress/game-frame 计时门噪声失败，最终完整门 `full-2026-12-15T14-05-02-472Z.json` 26/26（486.1s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 20 轮（2026-12-15）**：启动期 shader 提前 kick / renderer 延迟创建（G1 第一阶段）：`renderer.js` 拆分 kick/wait，program 批次按 gl 缓存、dispose 时清 shaderCache/eager cache；`createDeferredRectRenderer` Proxy 首次访问才建真实 renderer，提前拦截 setDirectPresent/texBase/gpuMs/dispose；boot 在 createGLContext 后尽早 kick，仅 KHR_parallel_shader_compile 可用时启用（开关 `__typoraDisableDeferredRenderer`），探针 `__typoraShaderProbe`。fresh Chrome A/B：legacy 程序等待 70–78ms；deferred 在 kick 与 ensure 间运行 246–277ms 其他启动工作，ensure 剩余 47–48ms（kick 提交 <1ms），约 25ms 等待被隐藏；总首帧在 SwiftShader/宿主噪声下无明确净收益。完整门 `full-2026-12-15T14-20-19-136Z.json` 26/26（734.7s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 21 轮（2026-12-15）**：G1 kick 后补 `gl.flush()`（只提交不等结果）；fresh Chrome A/B：legacy 程序等待 88.5/162.7ms；deferred 在 kick 与 ensure 间运行 565/383ms 其他启动工作，ensure 剩余等待 4.2/2.7ms（kick 提交 0.9–1.0ms），编译等待几乎完全隐藏；首帧总时刻无明确净收益。完整门 `full-2026-12-15T14-34-32-983Z.json` 26/26（646.2s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 22 轮（2026-12-15）**：布局源发现改走帧级源集合：`layoutPlan` 遍历 PAINT_SOURCES，仅保留挂在当前 root 下的 layout 源，祖先布局源抑制后代源以保持旧 DFS 剪枝；`__typoraLayoutPlanProbe` / `__typoraDisableSourceLayoutPlan`。皇战标题→卡组→对局+6s A/B：legacy 约 995–1,092 节点/plan（合计 1.7–2.4 万）/0.34–0.38ms/plan；fast 0 节点扫描、约 85–90 源检查/plan（合计 1,440–1,445）/0.16–0.19ms/plan。完整门 `full-2026-12-15T14-49-22-952Z.json` 26/26（772.3s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 23 轮（2026-12-15）**：无副作用点击复用 hover 命中（输入 P1）：`tree.js` 新增 `MUTATION_EPOCH`（markDirtySource/removeChild 递增）；`events.js` 在 pointerup/click 期间 epoch 未变且 root 无待排 layout 时复用 pointerup 命中，省一次 flushLayout+hitTest；有改动或待排 layout 时回退旧路径；开关 `__typoraDisableRefreshHoverFastPath`。皇战页注入无副作用固定按钮 A/B：legacy 3 次 hitTest/click，fast 2 次，四次交替 handler 均触发、layout 保持 clean。完整门 `full-2026-12-15T15-09-15-562Z.json` 26/26（731.3s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **新总周期第 24 轮（2026-12-15）**：简单选择器结果缓存：`tree.js` 对 tag/#id/.class + 后代/子组合器查询按 scope 缓存，元素结构、id/class、textContent 清除元素子节点、伪元素创建/移除时通过 `invalidateSelectorCache` 失效；输出数组复制；新增 id accessor；开关 `__typoraDisableSimpleSelectorCache`，探针 `__typoraQueryProbe`。皇战 battle 5s A/B（每臂 1757 次查询）：legacy scanNodes 2,705,780；fast cacheHits 1708、cacheMisses 49、scanNodes 75,460（−97.2%）；新增 2 个单测（unit 140/140）。完整门 `full-2026-12-15T15-27-54-565Z.json` 26/26（608.6s）；未改游戏源码、未 bump 根仓 gitlink、未同步 minigame-1。
- **未提交排除项**：Rust session 惰性 path→index 在 layout-replay 19 个真实 delta×100 轮上输出等价但无收益（t1 313 in-place upsert p50 1.683→1.802ms、steady pooled p50 0.261→0.3ms）；DOM 探针 marker 全程存在在 lineHeight 0px 等边界改变显式行盒（912 组中 171 组差异）。
- **2026-12-16（同步与文档收尾）**：用户明确要求后把 `minigame-1` 更新到 Typora `7b29000` runtime 与内核 `47669540…`（见 `MINIGAME-1-SYNC.md`，模拟器皇室战争主路径已验）；随后统一整理 `docs/`（新建 README.md / ANALYSIS-REPORT-STATUS.md / MINIGAME-1-SYNC.md，更新全部现有文档，并清理 `docs/分析报告/` 下最后 3 份旧报告）。本轮不改引擎代码、不改游戏源码、不 bump 根仓 gitlink；最新完整门仍为 `full-2026-12-15T15-27-54-565Z.json` 26/26。
