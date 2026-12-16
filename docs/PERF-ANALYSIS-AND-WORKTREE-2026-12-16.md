# Typora 性能瓶颈分析与独立工作树交接（2026-12-16）

> 用途：本文件同时承担「当前性能瓶颈分析报告」与「独立性能工作树交接记录」。
> 下个会话继续优化前请先读本文件，再读 [PERFORMANCE.md](PERFORMANCE.md)、[RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md)、[ANALYSIS-REPORT-STATUS.md](ANALYSIS-REPORT-STATUS.md)。
> 本文件位于独立工作树分支 `perf/engine-perf-20261216`（未合并主分支，未 push）。

## 0. 工作树与当前提交状态

- 路径：`D:\Projects2027\lowpoly-game\typora-perf`
- 子仓库：`Fzcpp/typora`，分支 `perf/engine-perf-20261216`，已于 2026-12-16 rebase 到 `origin/main` 的 `3c33dce`（原基于 `790997c`；rebase 时 `docs/PERFORMANCE.md`、`docs/README.md` 有文档冲突，按语义同时保留主分支圣水条/141 用例更新与本性能分支状态）。`src/gl/renderer.js` 自动合入无冲突。
- 依赖：已在工作树内执行 `npm ci --no-audit --no-fund`（esbuild postinstall 被 npm 12 拦截，但构建正常）。
- 根仓库 `D:\Projects2027\lowpoly-game` 的 `.git/info/exclude` 已加入 `/typora-perf/`（本地排除，未提交），根仓库状态不显示该目录。
- 主工作树 `typora/` 有同事未提交改动（`compile.js`、`transform.js`、`scene.js`、`cases.json`、`elixir-bar-charge` 等），本工作树不包含、不触碰；根仓 gitlink 未 bump。
- 当前工作树改动：`src/gl/renderer.js`（第 1 轮渲染热路径优化）+ 本文件与相关文档；已本地提交到该分支（不 push、不合并 main）。
- 本工作树 `verify-output/conformance` 参考图从主工作树 `typora/verify-output/conformance` 复制（146 个目录，仅本地产物，不提交）；`out/runtime` 由本工作树 `runtime-layout.mjs --all` 生成。
- 临时脚本与报告在 `typora-perf/out/`（已忽略，不提交）：`ab-glyph-clip.mjs`、`stress-post1.json`、`stress-post2.json`、`stress-post3.json` 等。

## 1. 第 1 轮已落地改动（`src/gl/renderer.js`）

### 1.1 字形裁剪链复用（开关 `__typoraDisableGlyphClipReuse`）

- 问题：`scene.drawItem()` 在每项绘制前调用 `renderer.setClip(item.clipChain)`，随后 `renderer.draw()` 处理字形时又对同一裁剪链调用 `if (glyphs.clips) setClip(glyphs.clips)`；`setClip` 每次都会 `clear(STENCIL_BUFFER_BIT)` + 禁 colorMask + 逐层 `fill()` 圆角裁剪遮罩。动态（非静态段缓存）的带文字裁剪项因此每帧白付第二遍。
- 改法：新增 `clipStencilReady` 状态，仅在 `drawTarget` 的 stencil 已装着 `lastClips` 且 `STENCIL_TEST` 开启时为 true；`setClip` 非空完成置 true，`setClip(empty)`、帧 `clear()`、`pushLevel`、`compositeGroup`、`compositeMask`、`ownGroup` 清目标、`drawLayer` 置 false。`draw()` 字形块仅在 `clipStencilReady && lastClips === glyphs.clips && lastClipTarget === drawTarget` 时跳过重复 `setClip`；组切换重放条件补上 `|| !clipStencilReady`，修复复用池目标时「目标相同但 stencil 已清」的隐患。
- 回退：`globalThis.__typoraDisableGlyphClipReuse = true`。

### 1.2 视口边缘平移阴影本地完整缓存（开关 `__typoraDisableShadowLocalCapture`）

- 问题：`drawShadow` 的纯平移缓存只在 `translationOnly && unclipped` 时写入 `T|localKey`；支撑集碰到视口边缘的动画阴影每帧落回 `F|fullKey`，每帧重新 clear + fill + 3 档盒式模糊（6 趟 blur pass）+ 擦除 + copy，并每帧新建/淘汰纹理。300 卡片 `anim-all` 稳态约 20–21 张可见卡片阴影/帧走此路径。
- 改法：对 `translationOnly`、支撑集被视口裁切、且完整支撑集 `sw × sh` 不超视口的阴影（仅 `Number.isInteger(PS)` 时启用，避免分数像素缩放改变抗锯齿）：把 `currentTransform` 平移整数 px（`-rx0, -ry0`）使支撑集落在 `targetA` 内的 `[0,sw]×[0,sh]`，正常 clear/fill/blur/擦除/copy 后恢复 `currentTransform`，把缓存条目的 `region` 记回原屏幕坐标并同样写入 `T` 缓存（记录创建时 `tx/ty`）。后续平移只贴纹理。非平移、分数 PS、支撑集超视口仍走旧路径。
- 回退：`globalThis.__typoraDisableShadowLocalCapture = true`。

## 2. 验证与 A/B 读数（rebase 到 `3c33dce` 后补跑）

> rebase 前在 `790997c` 上曾跑过 `npm test 179/179`、runtime 140/140、conformance 140/140、dynamic-render 21/21、layer 0、hover、frame-budget、page-diff 等；**rebase 后以本节报告为唯一当前口径**。

### 2.1 完整门（本分支自身报告）

- 命令：`$env:CHROME = 'C:\Program Files\Google\Chrome\Application\chrome.exe'; node tools\verify-performance.mjs full`
- 报告：`verify-output/performance/full-2026-12-16T08-17-17-128Z.json` — **27/27 PASS（735.2s，08:17:17Z→08:29:32Z，0 failed）**；前后 source fixture 核对 PASS（41 files）。
- unit：**182/182**。
- runtime layout：**141/141 通过 · 节点 1006**。
- conformance：**141/141 PASS**，含 `3c33dce` 新增 `elixir-bar-charge`（paint 0.00% · 盒 0/14）。
- frame budget（羊了个羊）：**PASS** — 空闲重排 0/s、空闲重绘 51/s、空闲帧中位 **1.4ms** / p90 **2.4ms**、点击重绘 8/8、点击中位 **12.6ms** / p90 **17.2ms**。
- Clash Royale 六轮 A/B（390×844，seed 1592594996，报告 `verify-output/performance/clash-frame-2026-12-16T08-23-35-318Z.json`）：
  - collect 中位 **8.1 → 4.0ms（−50.6%）**；frame 中位 **10.8 → 6.9ms（−36.1%）**；pooled frame p99 **34.8 → 24.8ms（−28.7%）**；layout build 中位 1.5 → 1.8ms；
  - optimized 臂样式缓存 hits **155,430** / misses **21,652**；
  - `geometryEquivalent=true`、`layoutGeometryEquivalent=true`、`cardStateEquivalent=true`、`noFullLayouts=true`，6 轮 5 个 HUD 区域像素门全部 PASS，`perfPass=true`。
- pixel probes：**69/69 PASS**（0 条 FAIL）。
- layer cache：差异像素 **0 / 714,400**，最大通道差 0。
- page-diff（sheep-sheep）：**800×997 差异像素 0.38%**（平均通道差 1.3）；**1440×900 差异像素 0.32%**（平均通道差 1.2）。
- hover：**PASS**（空闲帧差 0.47%，悬停变化 0.41–0.47%，还原差 0.00%）。
- fly animation：**PASS**（no-preference + reduce）。
- screen cycle：**PASS**（玩法说明→返回差异像素 0.12% / 1056，阈值 1%）。
- viewport adapt：**PASS**（800×997 / 1440×900 / 1100×700 + resize）。
- scroll **PASS**；touch scroll **3 passed, 0 failed**；font variants **PASS**；SVG **PASS**；mask **PASS**（0.12% / 576px）；container queries **PASS**（0.12% / 577px）；multi-column **PASS**（0.59% / 2813px）。
- stress（n=400，1440×900，anim/backdrop/text，rounds 2）：**PASS** — original 20/20.1/20.2/20.2ms（>25ms 0/360、>30ms 0/360，cb 0.1/0.1ms）；typora 20/20.1/20.2/20.3ms（>25ms 0/360、>30ms 0/360，cb 1.6/2.2ms）；判据 ≤ 25.23ms。
- wx-smoke（浏览器 mock）三款 **PASS**，均 `glyphAtlasFull=true`：
  - sheep-sheep（`wx-sheep-sheep-2026-12-16T08-29-00-893Z.json`）：transition p50/p90/p99/max **20/20.1/59.9/959.8ms**（≥60ms 2）；steady **20/20.1/20.1/20.2ms**（≥60ms 0）；items 37 / layer true / layouts 5 / paints 359。
  - brick-breaker（`wx-brick-breaker-2026-12-16T08-29-16-761Z.json`）：transition **20/40.1/339.9/539.9ms**（≥60ms 15）；steady **20/20.1/20.2/20.2ms**（≥60ms 0）；items 73 / layouts 45 / paints 357。
  - fruit-ninja（`wx-fruit-ninja-2026-12-16T08-29-32-110Z.json`）：transition **20/20.1/280/1120ms**（≥60ms 3）；steady **20/20.1/20.2/20.2ms**（≥60ms 0）；items 57 / layouts 44 / paints 357。
  - wx-smoke 只把 steady p99 < 60ms 作为门，transition 仅作定位诊断；浏览器 mock 不替代微信开发者工具模拟器或真机。

### 2.2 三轮 `anim-all` 压力门（300 卡片，1440×900，Chrome headless/SwiftShader）

- 命令：`node tools/stress-check.mjs --count 300 --anim-all --text --rounds 3 --json out\stress-post3.json`（`out/` 已忽略，不提交）
- 判据：`typora.p99 ≤ original.p99 × 1.15 + 2 ms`
- 汇总：original p50/p90/p99/max **20/40/40.1/40.2ms**，>25ms **82/540**、>30ms **81/540**，cb p50/p90 **0.1/0.2ms**；typora **20/20.1/40.1/40.2ms**，>25ms **34/540**、>30ms **34/540**，cb p50/p90 **15.7/24.8ms** → **PASS**（判据上限 48.11ms；每轮 p99：original 40.1 / 40.1 / 40.1，typora 40.1 / 40 / 40）。
- 对照修改前三轮基线（§3.1，本机同口径）：typora p50/p90/p99 **20.1/40/60ms**、cb p50/p90 **21.8/30.4ms**、>30ms **197/540**、FAIL → 本轮 typora p99 **40.1ms**、>30ms **34/540**、PASS。注意：三轮复测中 typora p99 仍与本机原版（40.1ms）持平，未回到此前单轮安静读数 20.1ms；因此稳定性口径以本三轮 PASS 为准，不宣称 p99 已稳定降到 20ms。
- 同页/同夹具开关 A/B（300 卡片 `anim-all+text`，Steady 12–60 帧均值，按 `WebGL2RenderingContext` 原型包裹统计，含夹具自带 1 次 clear/draw）：
  - 修改前基线：`clear 99.5、useProgram 420、drawArrays 385、bindFramebuffer 332.5、uniform 调用 4049 / frame`；
  - 仅开字形裁剪复用：`clear 64.5、useProgram 385、drawArrays 350、uniform 3594、bindFramebuffer 332.5`（每帧少 35 次 clear/mask fill、35 次 useProgram/drawArrays、约 455 次 uniform）；
  - 双开：`clear 44、useProgram 221、drawArrays 186、bindFramebuffer 148、uniform 2692`（阴影 miss 的 ~21 次 clear、~126 趟 blur pass、额外纹理会话与绑定消失）。
  - 注意：`out/ab-glyph-clip.mjs` 在同一页面内切换开关时，enabled 臂产生的 `T` 阴影缓存会被 disabled 臂继承，因此该脚本的 disabled 计数不能当完整修改前基线；严格分项 A/B 请每个臂新开页面。

### 2.3 尚未验证 / 风险

- 本分支未在微信开发者工具模拟器或真机复验；改动位于共享渲染器 `src/gl/renderer.js`，三款 wx-smoke 仅为浏览器 mock，合并后需真机复核。
- 九款全矩阵、iOS JSVM、模拟器/真机连续帧量具未验证。
- 分支只在本地提交，未 push、未合并 main；验收与推送由 Chief 统一执行。
- 完整门与压力门都在本机 Chrome headless / SwiftShader（Windows）测得，不代表移动设备读数。
- 未改动游戏源码、DPR/分辨率/阴影/纹理/采样；两处改动分别有默认关闭回退开关 `__typoraDisableGlyphClipReuse` / `__typoraDisableShadowLocalCapture`。

## 3. 性能瓶颈分析（本轮之前的深入分析摘要）

### 3.1 稳态画像（本机 Chrome headless / SwiftShader）

- 皇战六轮最新（`clash-frame-2026-12-16T08-23-35-318Z.json`，本分支完整门内）：collect 中位 **8.1→4.0ms**、frame 中位 **10.8→6.9ms**、frame p99 **34.8→24.8ms**、layout build 中位 1.5→1.8ms。距离「最大可测分段 ≤ 帧预算 10%（1.67ms）」仍有明显差距。
- 大量 UI 动画（300 卡片 `--anim-all --text`）：本机修改前三轮为 Typora frame p50/p90/p99 **20.1/40/60ms**、回调 **21.8/30.4ms**、>30ms 197/540；原版 p50 20 / p99 40.1ms、回调 0.1/0.2ms；判据 FAIL。第 1 轮后三轮复测 p99 **40.1ms**、>30ms **34/540**、PASS（详见 §2.2）。

### 3.2 五大结构性瓶颈

1. **文本 DOM 探针度量（启动/切屏/新文本的头号成本）**：`src/text/measure.js` 每个新的 `(font, spacing, variant, host, text)` 未命中都会建隐藏 wrapper、`getBoundingClientRect` + 零高 marker、`probeFontBox`、`layoutRun` 每字符建 `Range` 调 `getClientRects()`。实测皇战标题→卡组→对局 `probeWrappers` 68 → 153 → 188；卡组切屏 307 节点布局 `build 111.1ms + kernel 26.4ms`，标题初始化两次 100 节点布局 `build 96.1ms / 19.4ms`；brick 启动 `build 105–133ms` 中 `measure≈100–118ms`（约 103 个唯一文本 × ~1ms 首次整形）；点牌时钟 5 节点局部布局 `build 1.7ms` 也主要来自新时间字符串度量（kernel 仅 0.6ms）。微信真机为避开 175ms/文本 的探针级联同步排版直接关闭 DOM 探针，行盒走 canvas 近似；无 DOM 时 `advances()` 走逐字符前缀 `measureText`，最坏 O(L²)。
2. **渲染器即时逐图元提交 + 缓存命中面窄**：`src/gl/renderer.js` 每项即时发 fill/gradient/border/shadow/texture/glyph 多个 draw call；本轮前 300 卡片动画每帧检测到 35 个可见卡片/70 items：clear 99、useProgram ~416、bindFramebuffer ~328、drawArrays ~381。除本轮修掉的「字形重复裁剪」和「边缘平移阴影重生成」外，仍有：
   - 每个 `overflow` 裁剪文本项在 `drawItem` 侧仍要做一次 `setClip`（35 次/帧），同裁剪链跨项/跨帧未缓存，裁剪遮罩不可复用；
   - opacity < 1 元素每项独立走离屏 FBO（创建/清 scissor 区域/resolve/composite，`ownGroups`），整屏大量半透明卡片成本线性增长；
   - 纯色/圆角/渐变/边框/阴影/字形等没有通用合批与保留式命令列表（字形实例化只做同 item 内，25 个文本项仍是 25 次 instanced draw）；`draw()` 每帧重复 `parseShadows`、`radiusOf`、背景解析；
   - `backdrop-filter` 因 `present()` 每帧 `backdropGen += 1` 没有跨帧缓存；只要页面有动画/重绘，每个 backdrop 每帧整屏快照 + 6 趟模糊（皇战稳态 4 个/帧，卡组页 ~4 个/帧）；
   - 静态段缓存被 live 项切碎，皇战稳态 `runBuilds=17–23 / 60 帧`。
3. **场景收集结构性退化**：`src/page/scene.js` 的 `fullCollect()` 重建 `items/textByItem/itemByNode` 并 `clearRuns()` 丢弃所有静态段纹理；首次收集、图集溢出、`layoutDirty` 无 scopes、`treeDirty` 出现新 item（除 body 末尾 fixed/absolute 浮层特判）、layout 标记、hidden/positioned 变化都会触发；`recollectScopes` 仅支持 fixed 子树；`textOnly` 仅同宽文本。切屏 `collect 21.5–35.5ms`、标题初始化 `collect 39–51ms` 均在这条路径。场景样式缓存切屏期 miss 仍高（标题 252/608、卡组 561/1311、对战 4s 窗口 4,731/34,762）。
4. **Rust 布局内核/协议「减传不减算、不减回」**：`layout-kernel/src/lib.rs` 增量合并对每个 upsert 做 `nodes.iter().position`（O(U×N)），结构变化整表 drain 成 `HashMap<String, Node>` 重建排序；`layout.rs:run_nodes` 每次为整个 scope 所有节点重建 children/path_index、StyleText(38 键)、StyleLengths(19 键)、边距/边框缓存，然后全 scope 重排并输出全部节点 JSON。实测 19 条真实 delta 回放：306 节点 reset 输入 436,605B，`encode 5.23 + wasm 17.17 + parse 0.57 = 23.03ms`；617-upsert delta 输入 232KB `encode 2.54 + wasm 8.4 + parse 0.74 = 11.75ms`；人工 313 节点 scope 只改 1 个文本节点仍要 1.11ms 并返回 313 节点/33KB。JS 侧 `buildRequest` 对 clean 节点仍遍历并分配 entry/sig 字符串，每次 `new Set(cache.keys())`+过滤 removals；`applyBoxes` 每次递归 reset 全 scope 对象再整树建 path Map 全量写回。局部布局（只对部分 flex/block/显式尺寸候选）把 Clash 热点压到 5/16 节点，但其他游戏/结构会回退外围 scope 或全量。**已排除不要重试**：独立持久样式预处理缓存（L1）无收益；惰性 path→index 无收益；按字体分画布池无收益；normal 探针推导显式 line-height / 常驻 marker 探针不一致；降 DPR/分辨率是画质红线。
5. **启动、切屏与微信约束**：
   - 启动热 381–389ms / 冷约 1.05s（文档）；`createGLContext 195–376ms` 为宿主/SwiftShader 成本；shader 提前 kick + `gl.flush()` 把等待隐藏到 ~3–5ms 但首帧总时刻无稳定净收益；首屏文本度量约 100ms + kernel 24–28ms 是主要可压项。
   - 切屏尖峰不进任何门：标题→卡组帧 224.8ms（layout 142.3 / collect 35.5 / draw 25.9）、卡组→对局 139.8ms（layout 54.2 / collect 21.5 / draw 16.7）；wx-smoke 只判 steady p99<60ms，transition 仅诊断；皇战帧基准先 warmup 到对战稳态再采样。**完整门 27/27 全绿不代表动画压测自动覆盖**（`--anim-all` 不在 full 门里，本分支已单独补跑三轮，见 §2.2）。
   - 微信模拟器 wasm 比桌面慢 5–8 倍（局部布局前 28 节点 HUD kernel 16–42ms、60 节点 32–40ms；局部布局后 5/16 节点 0–2ms）；模拟器 transition p99 60/320/260ms；真机只覆盖羊历史路径 + 皇战模拟器主路径，最新包真机/九款全矩阵/iOS JSVM/120Hz/DPR 连续帧未完成；真机不支持 `UNPACK_SKIP_PIXELS/ROWS` 字形图集整图上传；字形按填充色烘入图集，继承色动画可能使图集 cell 持续增长并触发 `atlasOverflow → reset + fullCollect`。
   - 文档口径有漂移：`docs/README.md`/`PERFORMANCE.md` 写 27/27、unit 182、conformance/runtime 141，`LAYOUT-KERNEL.md`/`PERF-HANDOFF` 仍写 26/26、136 等；多处写引擎止于 `7b29000`、wasm `4766…`，实际当前 `main`= `3c33dce`、`layout-kernel/dist/layout_kernel.wasm`= `9D77AB9B…`。下次整理文档时应统一。

## 4. 下个会话的继续顺序

1. 进入 `D:\Projects2027\lowpoly-game\typora-perf`（分支 `perf/engine-perf-20261216`），先看本条与 `git diff`。
2. 本分支第 1 轮验证已完成：完整门 **27/27**、三轮 `anim-all` **PASS**（见 §2）；等待首席/质检官验收合并。若进入下一轮优化，从最新 `origin/main` 重新开分支 `perf/<短名>`（或继续授权分支），先复测基线再动手，同 seed A/B 与硬门全绿后再本地提交。
3. 下一批优化候选（按证据优先级）：
   - **文本度量流水线**：按字体缓存字符 advance 表（短数字/HUD 不再每字符串 DOM 探针）；构建期烘焙静态屏幕文本度量并在运行时校验回退；加载/空闲期预热下一屏；微信端 `advances()` O(L²) 前缀测量改线性。
   - **渲染器**：跨项/跨帧裁剪遮罩缓存或减少 `setClip` 频次；opacity 组合并/缓存；保留式绘制命令 + 通用 2D 合批（矩形/圆角/渐变/边框/阴影/字形跨 item）；跨帧/脏区 backdrop 缓存；缓存解析后的阴影/背景/圆角；避免静态段被 live 项反复切碎。
   - **场景收集**：通用新节点插入/移除增量收集（不限 fixed 浮层），`fullCollect` 保留未受影响的 run 缓存，宽度变化文本局部刷新替代回退全量，缓存每节点结构分类。
   - **内核/协议**：changed-only 响应 + JS 持久 path→node 映射原地 apply（取消全树 reset/全树 byPath），扁平/二进制响应减少 JSON 编解码；内核侧脏子树布局/几何复用与更广的局部 scope 候选；扩大局部布局到 9 款游戏 HUD。不要重复已排除实验。
   - **微信/真机**：按模拟器 wasm 慢 5–8 倍把 9 款游戏动态 HUD/动画收敛到局部 scope；补真机矩阵与连续帧量具。
4. 流程提醒：
   - 改布局/渲染前先读 `docs/PERFORMANCE.md`、`docs/RENDER-PERF-GOAL.md`、`docs/WX-PERFORMANCE.md`；不要改游戏源码；不要降 DPR/分辨率/阴影/后处理/纹理/采样。
   - 任何优化：先基线、单假设、默认开关可回退、同页/同 seed A/B、硬门全绿、文档与截图核对；临时诊断用后撤除（`out/` 不提交）。
   - 主工作树 `typora/` 是同事并行工作区，不要覆盖或清理其中未提交改动（以及 `games/random-dice` 的他处修改）。
