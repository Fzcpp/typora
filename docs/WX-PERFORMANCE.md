# 微信真机性能手册（2026-12-13）

> **当前状态（2026-12-13）**：点击延迟两段根因已修复；直绘共享上下文已消除每帧整图上传，深度顺序与真机图标根因均已定位修复，`directScreenCanvas:true` 保持启用。全部临时诊断与纹理上传实验已撤除。下一性能项转入起飞/落地布局与首帧毛刺（见第 3 节及 `RENDER-PERF-GOAL.md`）。浏览器基线见 `PERFORMANCE.md`，适配踩坑见 `WX-MINIGAME.md` 4.13–4.15。

## 1. 测量方法（真机）

真机断点不在 JS 侧单步，只能靠游戏自己的日志对齐时间戳。历史使用的 `[typora-diag-input/fly/layout/text/flight]` 与 `[typora-diag-direct]` **已全部撤除，源码 grep 为零**；后续若新增短探针，仍须按标签用后清除。保留的常驻量具是 `__typora.lastFrame`（frame/layout/sync/collect/draw/paint/gpuMs）、模拟器截图区域取色和浏览器/真机 A/B 帧间隔。

时钟注意：真机上 `performance.now()`、rAF 时间戳与 `Date.now()` 同为 epoch 毫秒量级，可直接互减对齐；但触摸事件 `timeStamp` 是另一时间轴（单调小数值），须**差分**比较（同一次点击前后两个触摸的间隔差）才有意义，单值不可减。模拟器自动化合成触摸的时间戳不可信，别拿它做绝对延迟结论。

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
- 清理版门禁：132/132、136/136、69/69、wx-smoke 三款、page-diff 0.28%/0.25%；最终真机回归以图标/顺序/点击/飞行为准。
- 下一优先项不再是整图上传：转入起飞/落地残余布局（历史真机全树排版约 53–60ms）、进入牌局首帧（历史约 480–490ms）及 three 回调耗时。先补可重复分段读数，再做最小改动；不得凭体感继续调 GL 状态。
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
| 模拟器 typora paint | 1–2ms | NW 里上传几乎免费，不可外推真机 |

## 5. 性能改动的验证门

改共享代码（measure/boot/scene/canvas/平台层）后：模拟器全流程截图 + 控制台零错误、`wx-smoke` 三款、`npm test`、conformance + pixel-probes、page-diff 两尺寸；涉及直绘/上传路径的还必须真机逐项回归图标、渲染顺序、点击跟手、飞行帧率——模拟器全绿不构成真机通过（4.14 已两次回退）。

提交纪律：`[typora-diag-*]` 临时诊断全部撤除后才可提交；真机贴回的日志只认过滤后的分段行，宿主噪音（`baseOperateWXData` 等）不要贴、不要据此下结论。
