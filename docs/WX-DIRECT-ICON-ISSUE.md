# 直绘模式图标丢失问题记录（2026-12-13，根因已修复）

> 状态：**ROOT-CAUSED / FIX VERIFIED**。真机已确认牌面图案恢复。根因是共享上下文快照把设备不可信的 `null ELEMENT_ARRAY_BUFFER` 写回 three 的图标 VAO，清空索引缓冲后 three 缓存又跳过重绑。本文保留排查证据、16 条已排除假设与最终修复；清理版最终真机回归和提交状态见第 4、6 节。
>
> **2026-12-16 复核**：最新完整门 `full-2026-12-15T15-27-54-565Z.json` 26/26（unit 140/140、conformance 136/136、pixel probes 69/69、三款 wx-smoke PASS）；WechatIDE 已登录（client `dsh`、`loginExpired=false`）；`minigame-1` 已同步最新 runtime/kernel，模拟器 lobby → 皇室战争标题 → 卡组 → 对战无 error。同步细节见 `MINIGAME-1-SYNC.md`。

## 1. 症状

- 环境：真机 vivo V2445A / Android 15 / 微信基础库 3.18.2；模拟器基础库 3.18.1（NW）。
- 纹理合成模式（`directScreenCanvas: false`）：真机与模拟器图标均正常。
- 直绘模式（`directScreenCanvas: true`，当前工作区状态）：模拟器图标正常；真机牌座底色、地面、阴影、树木、羊、HUD 文字、卡槽图标（typora 自己的纹理）全部正常，唯独 three 绘制的牌面图标面（tile 子网格，`iconNormal/iconDim` 材质）采样到透明像素，整块不可见。
- 直绘已确认收益：飞行帧率明显提升、点击跟手（真机实测；`threeAgg` 约 15ms 回调但帧间隔约 19ms）。

## 2. 已确认的设备证据（按探针轮次）

| 探针/实验 | 设备结果 | 结论 |
| --- | --- | --- |
| 深度状态（draw 时） | `depthTest=true depthFunc=515 depthMask=1 cull=true cullFace=1029 frontFace=2305 blend=true`，与模拟器逐字段一致 | 深度/剔除/混合状态不是原因 |
| `depthBits` | 24 | 排除浅深度缓冲 |
| polygon offset 拉近图标面 | 无变化 | 不是 z-fighting/深度拒绝 |
| draws6 计数 | 5400/300帧 = 18 次/帧，与模拟器相同 | 图标面 draw 调用在发（非剔除/不可见） |
| afterThreePx / postIconDrawPx | three 回调后、typora 绘制前，图标像素即为牌座底色（无跃迁）；模拟器同点出现奶油色跃迁 | 图标颜色在 three 帧内就没落进缓冲（非 present 覆盖） |
| bindTexture 日志 | 每图标 draw 前有 bind（槽位 33985=TEXTURE1，6 种纹理轮换） | 绑定调用在发生，设备分配槽位为 1（模拟器为 0） |
| texStorage2D | err=0（首个 1280 为残留队列） | 设备支持，排除 |
| texSubImage2D / texImage2D 上传 | 各种路径 err=0 | 上传 API 返回成功 |
| texReadback（FBO 读回纹理对象） | status=36053，中心像素 (234,197,117,255) 等真实图标色，alpha=255 | 数据确实在被追踪的纹理对象里（早期 emu 构建轮次） |
| generateMipmap | err=0；强制 LINEAR+MAX_LEVEL=0 后仍空白 | 不是 mipmap 完整性（过滤参数与模拟器一致：min=9729 maxLevel=0） |
| mapUniform1i 拦截 | val=1 写入一次（首次使用），之后 three 缓存跳过 | three 意图槽位=1 |
| mat3IdentityOnMapProg | 单位阵上传出现 1 次（与模拟器一致） | three 侧 mapTransform 值正确 |
| 替换实验（提红像素替换上传数据） | typora 自己的图标变品红；three 图标仍空白（texSubImage2D 与 texImage2D 两条像素路径都试过） | 上传数据内容不是问题 |
| 镜像绑定（draw 前把图标纹理同时绑到 0 号单元） | 应用过日志，仍空白 | 采样器若指向 0 或 1 都应出图；排除“uniform 指错槽”单独成立 |
| 恢复阶段重传槽位/单位阵/opacity + draw 时重写（三者） | 仍空白 | 首次落点脱同步若存在，draw 时重写应可纠正——未纠正说明不是（或重写落点对象不对） |
| 活跃单元追踪 | tracked==actual（33985）于恢复点与 draw 点 | activeTexture 同步无误 |
| save/restore 抛错 | 无 saveFail/restoreFail 行 | 快照路径不抛异常 |

### 单变量实验一：draw 时强制完整 NormalBlending（真机否定）

假设：图标是场景中唯一 `transparent:true` 的材质，既往只记录了 `blend=true`，未记录混合方程与源/目标因子；若设备快照读回或 three 的 `NormalBlending` 缓存脱同步，可能只让透明图标不写颜色，而不透明牌座不受影响。

改动（`src/page/boot.js`，临时诊断）：六索引图标 draw 前记录 `BLEND_EQUATION_RGB/ALPHA`、`BLEND_SRC/DST_RGB`、`BLEND_SRC/DST_ALPHA`，随后在紧挨原始 draw 的位置强制 `FUNC_ADD` 与 `blendFuncSeparate(SRC_ALPHA, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA)`。这不是恢复阶段的间接校正，而是对实际 draw 状态的直接覆盖。

已验证：构建与目标包 SHA-256 一致；`npm test` 132/132、conformance 136/136、`wx-smoke` sheep-sheep PASS；开发者工具模拟器菜单→教程→牌局→剪刀牌入槽截图正常，牌面图标与地面顺序无回归，控制台无错误，图标奶油色像素采样为 `(250,242,223,255)`。

**真机结果：仍空白。** 图标 draw 时原始读数本来就正确：`blendEqSrcDst=32774/32774/770/771/1/771`，即 `FUNC_ADD/FUNC_ADD`、`SRC_ALPHA/ONE_MINUS_SRC_ALPHA`、`ONE/ONE_MINUS_SRC_ALPHA`；强制重写后 `postIconDrawPx` 仍持续为牌座色 `(230,206,148,255)`。因此混合方程/因子脱同步假设排除。

### 单变量实验二：draw 时关闭混合并记录属性/目标（真机否定混合，暴露 VAO 索引缓冲线索）

在相同 draw 位置改为 `disable(BLEND)`，同时只读记录 `FRAMEBUFFER/CURRENT_PROGRAM/VERTEX_ARRAY/ARRAY_BUFFER/ELEMENT_ARRAY_BUFFER` 身份、viewport/scissor/stencil/colorMask/rasterizerDiscard，以及 icon program 各 active attribute 的 location、enabled、size、stride、buffer、offset、divisor。

**真机结果：无任何变化，仍无图标，postIconDrawPx 持续为牌座色。** 因而不是“纹理 RGB 正常、仅输出 alpha 为 0”这种情况。设备属性为 `uv@0/size2/stride8`、`normal@1/size3/stride12`、`position@2/size3/stride12`，location 顺序与模拟器不同但合法；enabled 与 divisor=0 均正常。`fbo#0 prog#1 vao#2`，viewport 全屏，scissor/stencil/rasterizerDiscard/colorMask 均正常。关键异常是 `elementBuf#0`（模拟器为非空 buffer），且设备 getVertexAttrib 的各 buffer 也读成 #0——设备对象查询本身已知不可靠，不能仅凭 #0 定性，但它指出了一个实际写回风险。

### 单变量实验三：恢复时不再把 null ELEMENT_ARRAY_BUFFER 写回 VAO（真机确认修复）

机制假设：`saveGlState()` 在 three 末尾（最后通常是透明图标 draw）保存当前图标 VAO；设备 `getParameter(ELEMENT_ARRAY_BUFFER_BINDING)` 返回 null，旧 `restoreGlState()` 随后在同一个 VAO 上执行 `bindBuffer(ELEMENT_ARRAY_BUFFER, null)`，真正清掉其索引缓冲。three `WebGLBindingStates` 仍认为该 VAO/index 已设置而跳过重绑，后续 `drawElements` 没有索引缓冲便静默落空。其他 VAO 不在帧末保存/清空路径上，牌座与地面因此仍可正常。

修复实验：`ELEMENT_ARRAY_BUFFER` 属于 VAO 自身状态，typora 已有自有 VAO，切回 three VAO 时索引绑定会随之恢复；仅当保存值非 null 时才显式重绑，null 不再写回。同时撤掉上一轮 `disable(BLEND)`，恢复正常透明混合。

**真机结果：牌面图案明确恢复，根因成立。** 这不是纹理/混合补丁，而是恢复 VAO 时保留其原有索引绑定。后续收尾只保留该状态语义，不再针对图标 draw 做任何特殊处理。

## 3. 已排除的假设（不要重复走）

1. 深度测试锁死（已修：`resetGlStateToDefaults` 对齐 three 构造初值；顺序恢复正常，图标仍缺）。
2. 快照纹理绑定恢复把 three 绑定绑空（已改为：typora 只用高单元、跳过低单元恢复；纹理分配改 TEX_BASE 94→30→8 均空白）。
3. texStorage2D 不支持（err=0；模拟成逐层 texImage2D 空分配、再改空操作，均空白）。
4. texSubImage2D 静默失效（重定向为 texImage2D 画布源/像素源均空白；而 texSubImage2D 画布源在 emu 轮次回读证明数据落盘）。
5. 源画布数据为空（替换像素实验：数据换品红仍空白；回读证明对象内有数据）。
6. mipmap 不完整（generateMipmap err=0；强制 LINEAR/MAX_LEVEL=0 仍空白）。
7. anisotropy 枚举毒化完整性（拦截 TEXTURE_MAX_ANISOTROPY_EXT 后仍空白）。
8. 内部格式不一致（SRGB 分配与 RGBA8 上传对齐后仍空白；重定向内部格式 35907 与 32856 两版都空白）。
9. 采样器槽位脱同步（uniform1i val=1 已写入；镜像绑 0 号无效；draw 时用 three 自己捕获的位置对象重写槽位/矩阵/opacity 无效）。
10. mapTransform 为零矩阵（单位阵上传在设备出现 1 次；draw 时强制单位阵无效）。
11. opacity=0（draw 时重写 1 无效；且颜色若为黑会显黑色块而非全透明）。
12. typora 绘制污染低单元（审计后所有 bindTexture 前置 TEX_BASE；createTexture/updateTexture/makeTarget 等懒创建路径已补；仍空白）。
13. present 覆盖（afterThreePx 在 typora 绘制前读数即无图标）。
14. 浅深度缓冲/z-fighting（depthBits=24；polygonOffset 拉近无效）。
15. 混合方程/因子错误（draw 原始读数即为正确 NormalBlending；draw 时强制完整重写仍空白）。
16. 仅输出 alpha 为 0、RGB 已正常光栅化（draw 时关闭混合仍无任何颜色跃迁）。

## 4. 清理版当前状态

开关：`compat/src/platform/wx.js` 的 `directScreenCanvas: true`，直绘保持启用。

保留的功能修复：

- `src/page/boot.js`：完整 GL 快照/恢复；`resetGlStateToDefaults` 对齐 three 构造初值；活跃纹理单元跟踪；恢复 VAO 时**不把 null 索引缓冲写回**。
- `src/gl/renderer.js`：typora 自有 VAO；`TEX_BASE` 避开 three 低单元（当前 `maxTexUnits>=10 ? 8 : 0`）；纹理创建/更新/目标分配统一走该基址。
- `src/gl/context.js`：直绘使用 `preserveDrawingBuffer:false`，保留深度/模板能力。
- `compat/src/dom/canvas.js`：保留纹理源解包和 WebGL2 判定补丁；three 原生 `texStorage2D/texSubImage2D` 路径已恢复。快速 stored-deflate PNG 保留（RGBA 无损、原生编码兜底），真机已确认颜色正常；data URL 画布直传保留。
- data URL 画布登记绕过 wx 图片解码、wx 关闭文本 DOM 探针、`layoutPlan` 脱流祖先作用域等已验证修复保持不变。

已撤除：全部 `[typora-diag-*]`、`__diagDirect*`、draw/uniform/bind 包装、像素回读、品红替换、mipmap/anisotropy 干预、texStorage 空操作及 texSubImage 重定向。源码 grep 已清零；`compat/src/ui/events.js` 与 `animation.js` 也恢复到无诊断改动。

当前最新完整门禁报告 `full-2026-12-15T15-27-54-565Z.json` 为 **26/26（608.6s）**：`npm test` 140/140、runtime layout 136/136、conformance 136/136、pixel-probes 69/69、wx-smoke 三款 PASS、page-diff 0.29%/0.26%；临时诊断已撤除。WechatIDE 现为已授权/已登录（client `dsh`、`versionRelation=equal`、`loginExpired=false`）；2026-12-16 已把最新 Typora runtime/kernel 同步到 `minigame-1`，模拟器完成 lobby → 皇室战争标题 → 卡组 → 对战（console error 为空）。最新包的九款全矩阵与真机侧回归仍需复验。

## 5. 根因与正确恢复语义

1. three 帧末通常最后绘制透明图标，快照记录的就是图标 VAO。
2. vivo/微信 GL 层对 `ELEMENT_ARRAY_BUFFER_BINDING` 等对象查询可能返回 null；这只是查询结果，不代表真实 VAO 没有索引缓冲。
3. 旧恢复代码在绑回图标 VAO 后又执行 `bindBuffer(ELEMENT_ARRAY_BUFFER, null)`，把不可信查询变成真实破坏。
4. `WebGLBindingStates` 的 JS 缓存仍认为 VAO 和 index 已设置，下一帧不会重绑，索引 draw 因此落空；纹理、uniform、混合参数全都正常也无法出图。
5. `ELEMENT_ARRAY_BUFFER` 是 VAO 自身状态。typora 已使用独立 VAO，切回 three VAO 时其索引绑定自动恢复；只有读到非 null 值才允许显式重绑，null 一律不回写。

通则：**共享上下文快照不是把每个查询值盲目写回。对象查询不可信时，应利用 VAO 自身包含的状态恢复，或基于调用追踪恢复，不能主动 bind null。**

## 6. 收口标准

- [x] 真机牌面图案恢复；此前已确认直绘下飞行/点击收益。
- [x] 撤除全部 `[typora-diag-*]`、`__diagDirect*` 与纹理替换/重定向实验。
- [x] `npm test`、conformance、pixel-probes、wx-smoke 三款、双尺寸 page-diff、模拟器全流程全绿。
- [x] 回写 `WX-MINIGAME.md` 4.14、`WX-PERFORMANCE.md` 3.3 与性能目标。
- [x] 清理版真机回归：图标与颜色已确认；顺序/点击/飞行沿用同一功能代码的前述设备确认。
- [x] 用户已授权提交并推送 typora 子仓，以及更新 lowpoly-game 根仓 gitlink。
