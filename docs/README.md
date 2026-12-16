# Typora 文档导航（2026-12-16 更新）

本目录是 Typora 适配引擎的文档入口。引擎代码基线为 `7b29000`；`c336d0a` 与后续文档提交只记录 minigame-1 同步和文档整理，不改引擎代码。（2026-12-16 独立性能工作树：`perf/engine-perf-20261216` 的 T1 渲染优化已并入 main（PR #1 → `d7549c1`）；新分支 `perf/next-round-20261216` 基于 `dccb58d` 含 T13 Style 同值写空操作优化，见 [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md)。）

> **当前结论**：浏览器完整门 **27/27**（`full-2026-12-16T07-20-33-026Z.json`，766.9s）；九份同事分析报告的目标**仍未全部完成**，目标保持 active。已同步 `minigame-1` 的最新 runtime 与皇战 `compiled.json.gz`（含真机字形图集整图上传、包内图片解析（含 .gz）、base64 内联 SVG/渲染器 knownSrc，以及本轮圣水条伪元素/`scaleX(0)` 修复），并在微信开发者工具模拟器验证 lobby → 皇室战争标题 → 战斗卡组 → 对战（圣水条 6/10、10/10 按格充能正常；console 无 TypeError / RET_NOT_EXISTS 图片错误）；**用户真机（WeChat Lib 3.18.2 / 360×803）仍需重新预览确认**。最新细节见 [PERFORMANCE.md](PERFORMANCE.md)、[RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md)、[ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md) 与 [MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)。

## 1. 文档地图

| 文档 | 用途 | 时效/状态 |
| --- | --- | --- |
| [README.md](README.md) | 本索引、当前快照、阅读顺序 | 2026-12-16 |
| [PERFORMANCE.md](PERFORMANCE.md) | 浏览器/运行时性能手册：基线、量具、已落地优化、下一步 | 主性能文档，持续更新 |
| [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md) | 性能瓶颈分析、第 1 轮（T1）与 T13 轮 A/B 及独立性能工作树交接 | 2026-12-16 更新（`perf/engine-perf-20261216` 已合并为 #1；T13 `perf/next-round-20261216` 基于 `dccb58d`，完整门 27/27） |
| [RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md) | 性能目标、硬约束、量化目标、每轮循环与路线图 | 活跃目标；含 Phase 0–24 日志 |
| [ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md) | 九份同事分析报告的已落地项与未完成项对照 | 2026-12-16 盘点 |
| [WX-PERFORMANCE.md](WX-PERFORMANCE.md) | 微信真机/模拟器测量方法、HUD、切屏、点击与直绘复盘 | 2026-12-16 更新 |
| [WX-MINIGAME.md](WX-MINIGAME.md) | 微信小游戏适配手册：打包管线、踩坑记录、冒烟清单 | 适配手册，2026-12-16 更新 |
| [MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md) | `minigame-1` 合集同步步骤、本次记录、哈希与验证 | 2026-12-16 新增 |
| [WX-DIRECT-ICON-ISSUE.md](WX-DIRECT-ICON-ISSUE.md) | 直绘图标丢失的根因、排查证据与收口 | 已关闭（2026-12-13 根因修复；2026-12-16 复核） |
| [LAYOUT-KERNEL.md](LAYOUT-KERNEL.md) | Rust 布局内核契约、迁移期机制与历史分数 | 历史迁移记录 + 当前状态摘要 |
| [RENDER-GAPS.md](RENDER-GAPS.md) | 2026-12-08 渲染缺口与像素修复记录 | 历史记录；当前门禁以本文与 PERFORMANCE 为准 |

早期 `docs/分析报告/` 下最后 3 份旧报告已在本轮整理中移除；其内容仍可从 Git 历史（`c336d0a` 及以前）查看。当前九份同事报告的状态见 [ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)。

## 2. 当前硬门与读数

最新完整门：`verify-output/performance/full-2026-12-16T07-20-33-026Z.json`（27/27，766.9s）。独立性能工作树 T13（`typora-perf`，分支 `perf/next-round-20261216`，基于 `dccb58d`）自身完整门 **27/27**（`full-2026-12-16T12-11-37-753Z.json`，613.1s：unit 205/205、runtime 143/143、conformance 143/143、pixel probes 69/69、page-diff 羊 0.38%/0.31%、皇战六轮 A/B collect 中位 1.1→0.7ms / frame 2.4→1.9ms / p99 19.6→11.7ms、stress n=400 2 轮与三款 wx-smoke PASS）；交替臂 A/B（180 帧 × 3 对）collect 中位 2.1→0.7ms、frame 中位 3.9→1.9ms。微信模拟器/真机/九款全矩阵未在该分支复验。验证状态、A/B 读数与交接见 [PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md](PERF-ANALYSIS-AND-WORKTREE-2026-12-16.md)。

| 项 | 结果 |
| --- | --- |
| unit | **182/182** |
| runtime layout | **141/141** |
| conformance | **141/141** |
| pixel probes | **69/69** |
| layer cache | 0 差异 |
| page-diff 羊了个羊 | **0.38% / 0.32%**（800×997 / 1440×900） |
| 专项门 | frame-budget、viewport、hover、fly、screen、scroll、font、svg、mask、container、multicol、stress 全 PASS |
| wx-smoke | 羊/砖/果 PASS |
| wx-smoke transition p50/p90/p99/max | 羊 20/20.2/79.9/1480ms；砖 20/80/420/619.9ms；果 20/20.1/419.9/1580ms |
| wx-smoke steady p99 | 20.2/20.2/20.2ms（各 180 帧、0 个 ≥60ms；三款均 glyph full-atlas=true） |

最新皇战六轮 A/B：`clash-frame-2026-12-16T07-27-21-014Z.json` —— frame 中位 **8.8→5.2ms**、frame p99 **24.3→18.3ms**、collect 中位 **6.6→3.1ms**（圣水条恢复逐格充能后的真实 HUD 工作量；A/B 方向与门槛均通过）；几何、布局几何、牌态、无 full layout 与 HUD 像素门全 PASS。

最新一轮关键 A/B：

- 布局源发现走帧级源集合（Round 22）：legacy 约 995–1,092 节点/plan、0.34–0.38ms/plan；fast 0 节点扫描、约 85–90 源检查/plan、0.16–0.19ms/plan。
- 无副作用点击复用 hover 命中（Round 23）：legacy 每次点击 3 次 hitTest，fast 2 次；有 DOM 重建的点击仍走旧路径。
- 简单选择器结果缓存（Round 24）：皇战 battle 5s A/B（每臂 1757 次查询），legacy scanNodes **2,705,780**；fast cacheHits 1708 / cacheMisses 49 / scanNodes **75,460**（−97.2%）。

## 3. 当前状态与剩余项

- 引擎代码已提交并推送 Typora `main`（最新引擎提交 `7b29000`）；根仓 gitlink **未 bump**，不自动部署。
- 游戏源码未改；`games/random-dice` 中他人留下的修改保持不动。
- `minigame-1` 已同步：只替换 `shared/typora.js`（SHA-256 `ae6ae67528893932…`）与 `layout_kernel.wasm.br`（解压 SHA-256 `47669540df827252…`，544419 B），186 个生成文件与 `out/wx-collection` 逐字节一致，自定义工程配置保留。详见 [MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)。
- 微信开发者工具：`check_wechatide_status` 返回 `versionRelation=equal`、`loginExpired=false`（客户端 `dsh`）；模拟器最新包 lobby → 皇室战争标题 → 卡组 → 对战无 error。真机全矩阵、iOS JSVM 与更新后复测仍未完成。
- 性能目标剩余重点：`fullCollect` 几何-only / 局部增删收敛、保留式渲染与通用 2D 合批、opacity 组/backdrop 专项、Rust session changed-only 输出与释放、切屏可见卡组首次 build/kernel、G1 后续真机/逐 program 验证，以及输入/测量尾部成本。详见 [RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md) 与 [ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)。

## 4. 常用命令

```powershell
# 完整浏览器门（约 8–13 分钟；避免同时开模拟器/Chrome）
cd D:\Projects2027\lowpoly-game\typora
$env:CHROME='C:\Program Files\Google\Chrome\Application\chrome.exe'
Remove-Item Env:TYPORA_TEST_SITE -ErrorAction SilentlyContinue
node tools/verify-performance.mjs full

# 单测 / 皇战六轮 A/B
npm test
$env:TYPORA_FRAME_TRIALS=6; $env:TYPORA_FRAME_SEED=1592594996
node tools/game-frame-budget.mjs

# 九款合集重建（同步 minigame-1 前先看 MINIGAME-1-SYNC.md）
node tools/build-collection.mjs --games boxhead,brick-breaker,clash-royale,crossy-road,flippy-knife,fruit-ninja,metro-dash,random-dice,sheep-sheep --dist out/wx-collection
```

## 5. 口径约定

- 报告时间戳使用 UTC；当前工作目录为 Windows，本地日期按 Asia/Shanghai。
- 浏览器 mock、微信开发者工具模拟器、真机三层证据不可互相替代；wx-smoke 只是浏览器 mock。
- 改动必须附可复现 A/B、正确性硬门与像素核对；不得降低 DPR/分辨率/阴影/后处理/纹理/采样。
- 脚本临时诊断用后撤除；`out/`、`verify-output/`、`node_modules/`、`layout-kernel/target/` 不提交。
- Typora 子仓 commit + push；根仓 gitlink 仅在用户点名发布节点时处理。
