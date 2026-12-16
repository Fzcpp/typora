# 九份分析报告实施状态（2026-12-16 盘点）

本表对应 `C:\Users\ScottMeyers\Desktop\新建文件夹` 下的 9 份同事分析报告。状态由 `PERFORMANCE.md`、`WX-PERFORMANCE.md`、`RENDER-PERF-GOAL.md` 与本周期第 0–24 轮日志归纳，**不是逐条验收报告**；最终口径仍以可复现 A/B、完整硬门与 `git log` 为准。

> 总状态：**目标未全部完成，保持 active**。本周期已完成到 Phase 1 / Round 24；下面列出的“仍未完成”是下一周期的主要候选，不能因完整门全绿而视为报告全部关闭。

## 1. 场景 O(N) 遍历与全量收集收敛

- **已落地**：`painter.isDirty` 改为读根聚合标记的 O(1) 检查；`PAINT_SOURCES` 帧级脏源集合用于场景收集、清脏、背景图扫描、layout 后清源；`layoutPlan` 走源集合跳过整树 DFS；简单 tag/#id/.class 选择器按 scope 缓存；增量布局请求跳过隐藏后代。
- **仍未完成**：`fullCollect` 几何-only 与局部增删收敛、普通流全树收集回退路径、`hasLayoutSource`/局部候选子树等读取路径的剩余扫描、复杂选择器（属性/伪类/兄弟等）仍走整树遍历。
- **证据**：Round 12/14–17/22/24 日志（[PERFORMANCE.md](PERFORMANCE.md)、[RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md)）。

## 2. 大量 UI 同屏动画

- **已落地**：动画 overlay 渲染样式快路径（collect 35→5ms 级）、纯平移阴影缓存、字形图集脏矩形上传、字形实例化合批、渐变解析缓存、阴影缓存。
- **仍未完成**：保留式渲染命令、通用 2D 合批（矩形/圆角/图片/渐变等仍有逐图元 draw）、opacity 组/backdrop 区域化、GPU fill 成本收敛；`--anim-all` 专项端到端仍未达到原版水平。
- **证据**：[RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md) §0.1 与 Round 1–2、Round 8、Round 24 日志。

## 3. 动态文字：优化到理论极限

- **已落地**：DOM 探针 normal/显式 line-height 合并（wrapper/文本节点复用）；textContent 同宽快路径与旧文本度量缓存；文字专用 scene 刷新；`xHeight`/空格宽度缓存；`textContent` 文本替换的安全失效跳过；首屏/字形测量的理论下限已量化。
- **仍未完成**：首屏唯一 (font,text) 未命中的 Chrome/Skia 首次字形整形约 100ms 下限尚未绕开；切屏文字 probe 仍约 82 个 wrapper/次；行高 0px 等边界下 marker 常驻探针不等价（已排除）；部分字体度量/行盒近似仍存在。
- **证据**：Round 2/4/5/18 日志；`PERFORMANCE.md` 文本测量下限节。

## 4. 动态样式、文本、类名更新路径

- **已落地**：B-P1-3 布局属性分类补全（`LAYOUT_PROPS` 对齐内核读取键）、`Style.removeProperty`/`removeAttribute` 与 setter 分类一致；结构选择器按能力收敛失效；textContent 同宽/文本替换失效收敛；CSS 右端复合选择器规则索引；简单选择器缓存随 id/class/结构/伪元素变化失效；同名内联样式同值重复写为空操作（`Style` Proxy setter 跳过标脏/失效，回退开关 `__typoraDisableStyleNoopSkip`；皇战对战 collect 中位 2.1→0.7ms，见 PERFORMANCE.md T13 轮）。
- **仍未完成**：报告 B-P1 系列中仍有未逐条闭环/未重新对照的失效路径；动态样式缓存的更广覆盖、运行时真实页面的属性分类核对仍需继续。
- **证据**：Round 1、Round 5、Round 19–20、Round 24 日志；完整门 unit 140/140。

## 5. 皇室战争微信模拟器性能实测与问题记录

- **已落地**：HUD header 局部子树布局（28→5 节点；kernel 12–16→0–1ms）与底栏圣水行局部布局（60→16 节点；kernel 21–26→1–2ms）；隐藏后代请求裁剪（标题→卡组隐藏标题 scope 100→1、卡组→对局 body 617→106）；文字探针合并；组合选择器缓存；`minigame-1` 已同步最新运行时与内核，并在模拟器通过皇室战争主路径。
- **仍未完成**：报告/独立模拟器包中标题→卡组、卡组→对局切屏帧峰值（约 616/241ms，含可见卡组 273 节点首次 build 与布局 374/108ms）尚需在最新包上复测与继续收敛；真机全矩阵、iOS JSVM 未完成。
- **证据**：[WX-PERFORMANCE.md](WX-PERFORMANCE.md) §4.1、[WX-PERFORMANCE.md](WX-PERFORMANCE.md) Round 4/6/7/9/18/24 日志、[MINIGAME-1-SYNC.md](MINIGAME-1-SYNC.md)。

## 6. 启动期 shader 编译与布局重叠

- **已落地**：启动期 7 个 eager program 提前 kick + `gl.flush()`；renderer 延迟创建（KHR 可用时）；7 个 program 批量并行链接；backdrop/box program 惰性化；组目标 FBO 校验去除；首屏 measurement 下限、createGLContext 宿主成本已分区计量。
- **仍未完成**：true overlap 后总启动时延没有稳定净收益证据；逐 program 惰性 wait、uniform location 查询延迟、G1 后续；真机 `KHR_parallel_shader_compile` 行为未验证；首屏文本测量与 kernel 首次布局仍是启动主成本。
- **证据**：Round 5/10/11/20/21 日志；[PERFORMANCE.md](PERFORMANCE.md) 启动节。

## 7. 输入 hover / hitTest / 首击延迟

- **已落地**：`painted` 单次样式查表、hitTest 去重复查询、pointermove 单次命中复用、粗指针移动零命中、事件派发快路径、无副作用点击复用 pointerup 命中、启动期首击预热。
- **仍未完成**：画布 rect 缓存等输入尾部优化、更多首击场景预热、真实微信触摸时间戳/真机手感验证；首击剩余游戏侧成本按约束需用户另行批准。
- **证据**：Round 10/11/13/23 日志；[PERFORMANCE.md](PERFORMANCE.md) §3；[WX-PERFORMANCE.md](WX-PERFORMANCE.md) 点击延迟复盘。

## 8. 渲染四类瓶颈

- **已落地**：阴影缓存（纯平移复用、scissor 清理）、渐变解析缓存、字形实例化/脏矩形图集上传、背景图相关缓存、backdrop/box shader 惰性化、组目标校验去除、批量并行 shader 链接。
- **仍未完成**：opacity 组单图元/区域化、backdrop 区域化/跨帧缓存、保留式渲染/节点内容纹理缓存、字形以外的通用 2D 合批、图集颜色分离等高风险项。
- **证据**：Round 1/2/5/8/10/11/24 日志；[RENDER-PERF-GOAL.md](RENDER-PERF-GOAL.md) §0.1、§6。

## 9. Rust 布局 session 增量计算

- **已落地**：session 改确定性 preorder Vec、文本/样式原位 upsert、reset preorder 接管、借用 path/parent；Engine 样式热字段、热样式原文、热长度预解析、`CachedLength` 系数缓存与 lineHeight 预分类；隐藏后代请求裁剪；局部作用域 session。
- **仍未完成**：changed-only 输出与 JS 增量 apply、输出缓冲复用、session 释放/内存预算、真正局部 out-of-flow clean 子树复用；惰性 path→index 在真实 delta 上无净收益，已回退（未提交）。
- **证据**：Round 2–9 日志；当前内核 `layout-kernel/dist/layout_kernel.wasm` SHA-256 `47669540df82725256b843ff1fbeca2575c44ef0374494cc882ff956aafe0847`。

## 当前优先级（下一周期起点）

1. 场景 `fullCollect` 几何-only / 局部增删与剩余全树扫描；
2. 保留式渲染与通用 2D 合批（含 opacity/backdrop 专项）；
3. Rust session changed-only/JS 增量与 release；
4. 切屏可见卡组首次 build/kernel 与 G1 后续启动验证；
5. 真机/模拟器最新包全矩阵复核与剩余输入/测量尾部成本。
