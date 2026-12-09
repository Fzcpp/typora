# #56 canvas-in-frame 适配版锯齿感根因分析

日期：2026-12-10
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、golden、运行时表、总站均不动）。
观察入口：`games/switch-lab` 看板第 56 例 `canvas-in-frame`。用例在
`typora/conformance/cases/canvas-in-frame/`；看板三张截图由 `typora/tools/conformance-typora.mjs`
出图、`games/switch-lab/tools/refresh.mjs` 收进 `data/`（`data/report.json` 的
`updatedAt = 2026-12-09T15:35:12.830Z`，即数据反映的是 12-09 晚间的渲染器）。

## 1. 现象

用例构造（`conformance/cases/canvas-in-frame/style.css:3–6`）把一块 120×80 的 canvas 放进
160×120 的框里，框带 2px 边框、10px 圆角、`overflow: hidden`，并整体 `rotate(-4deg)`：

```css
body { margin: 0; background: #0b0f14; }
.frame { margin: 24px; width: 160px; height: 120px; padding: 8px; border: 2px solid #22303d;
  border-radius: 10px; background: #111a24; overflow: hidden; transform: rotate(-4deg); }
canvas { display: block; width: 120px; height: 80px; margin: 8px auto; }
```

canvas 内容（`case.js:9–26`）是确定性的四色象限 + 4px 白对角条 + 24×16 深色中心方块，
位置/缩放错了立刻可见。

看板上该例**全绿**（`games/switch-lab/data/report.json:1394–1416`）：

```
paint 0 · blob 0 · ink 0 · rects 0/3 · maxDelta 0 · text 0 · 结构 0/0
```

但把 `reference.png` 与 `typora.png` 的框区域放大 4 倍并排看，**适配版的斜边全是硬台阶**：

- 外框上/下直边：参考是逐像素渐变过渡，适配版是几像素一跳的锯齿；
- canvas 四象限的水平/垂直分界：参考平滑，适配版呈明显阶梯；
- canvas 外沿与深色中心方块的斜边：参考有过渡带，适配版直接变色；
- 白对角条：适配版边缘也更硬。

`typora-diff.png` 不是红色差异图：全图只有 8 种颜色，全是灰阶
（`#e6e6e6` 454088 px、`#e7e7e7` 13279 px、`#ffffff` 5235 px 等），**没有任何红色差异像素**。
这些白线是 `render-golden.mjs:366–397` 涂白的「边缘遮罩」，不是差异标记；
`games/switch-lab/app.js:108–110` 那句「paint 为 0 则差异图空白」在本例会误导人。

## 2. 结论

**不是布局或变换算错。** 三个节点的 `matrix`、`transform-origin`、未变换 `layout` 都与 golden
一致（`rects 0/3`、`maxDelta 0`）。真正原因是**变换后图形的边缘覆盖率没有进入最终画面**，
而且本例比 #17 多了两条 canvas 特有的削弱路径。叠起来共四层：

1. **着色器直边没有覆盖率。** `src/gl/renderer.js:42–81` 的 `FRAGMENT`：只有 `u_hasRadius > 0.5`
   才走 SDF；且 SDF 的直边分支是硬 `step()`（`:63`），只有圆角曲线分支有
   `clamp(0.5 - d, 0, 1)`（`:67,71`）。框的四条直边、canvas 四边形、边框直边全部 `a = 1`，
   斜边的抗锯齿只能依赖 GL 的多重采样（MSAA）。`src/render-golden.js:26–27` 的注释自己就写明
   「旋转/变换过的内容要靠 MSAA 才有边缘覆盖（canvas-in-frame 整块 rotate(-4deg)，关掉抗锯齿
   就是硬台阶）」。
2. **变换盒保留分数边界，把 AA 全押在 MSAA 上。** `renderer.js:1019–1025` 的 `frame()` /
   `snapFrame()`，配合 `:1046–1058` 的 `axisAligned` 判定（要求 `m = [1,0,0,1]`）：
   `rotate(-4deg)` 不满足，于是用未吸附的 `frame(rect)`。分数边界本身是对的，只是下游已经没有
   AA 可用。
3. **整帧离屏目标是单采样 FBO，默认帧缓冲的 MSAA 保护不到它。** `renderer.js:940–966` 的
   `makeTarget()` 只挂一张 RGBA8 纹理（`framebufferTexture2D`），没有
   `renderbufferStorageMultisample`；`:1390`、`:1738` 把 `clear()`/`draw()` 全部指向
   `sceneTarget`。`:1593–1612` 的 `present()` 再用一张全屏四边形以 **NEAREST** 贴回默认帧缓冲。
   虽然 `render-golden.js:24–28`、`boot.js:26–28` 都开了 `antialias: true`，但最后这张四边形
   铺满每个像素，解析时每像素采样全部命中同一纹素——**图元边缘覆盖率在画进 FBO 时已按单采样
   判决完，无法事后恢复**。
4. **canvas 位图与裁剪栈进一步削弱过渡。** 位图经 `fillTexture()`（`:848–876`）贴到旋转后的
   四边形上（`:1716–1719`），`TEXTURE_FRAGMENT`（`:131–151`）用 LINEAR 采样，能平滑纹素，
   但**四边形自身边界仍是二值**；`overflow: hidden`/圆角裁剪走 stencil（`:967–974`），也是
   二值 mask。于是 canvas 内部的四色边界和中心方块在旋转后过渡像素大幅减少。

因此本例的绿是**量具盲区**：边缘抗锯齿像素在判定前两边都被涂白（见 §3.5），`paint/blob`
对「同一条边有没有过渡像素」无感；而 `rects` 只比未变换的 `layout`，连 §3.1 的 `rect` 差异
都不看。

### 历史对照：这是一次回归

| 时间 | 提交 | 事件 |
| --- | --- | --- |
| 12-08 14:23 | `980ee88` | 渲染器开 `antialias: true`；`docs/RENDER-GAPS.md:89` 记录 `#56 canvas-in-frame` 被 `rotate(-4deg)` 后「边缘全是硬台阶」的差异降到 **4 px**——说明当时直接画到默认帧缓冲，MSAA 生效 |
| 12-08 19:39 | `a9f8317` | 运行时接入 WebGL2 |
| 12-09 03:59 | `265f5a8` | 为 backdrop-filter 快照去掉 `readPixels`（7.4ms/帧）引入整帧离屏 `sceneTarget`，所有绘制改进单采样 FBO，并加 `present()` 贴屏；`git log -S sceneTarget` 确认由该提交引入 |
| 12-09 15:35 | — | switch-lab 数据刷新（`report.json` 的 `updatedAt`）；此时几何对齐已修好，只剩边缘覆盖率差异 |
| 12-09 23:35 | `edc8bcf`（switch-lab） | 判定数据刷新到 101/101，截图反映回归后的渲染器 |

`docs/RENDER-GAPS.md:89` 的「已修」结论只对 `265f5a8` 之前的代码成立；现在同一类旋转锯齿
在 `sceneTarget` 上重新出现了。`conformance/known-failures.json:3` 与
`conformance/README.md:123` 写的「像素差 1.73%」是 12-08 几何未对齐时的旧数；
12-09 的截图里几何已经对齐，原始像素差降到 0.237%，但锯齿没修。

## 3. 证据链

### 3.1 几何层：`rect` 差异被判据忽略

| 节点 | golden `rect`（含祖先变换） | golden `layout`（未变换） | 运行时表 `rect` / `layout` |
| --- | --- | --- | --- |
| `body/div[1]` 外框 | `[19.34,17.89,189.33,152.22]`（`golden:181–186`） | `[24,24,180,140]`（`:211–216`） | 同 `layout` |
| `canvas` | `[50.52,37.94,125.29,88.18]`（`golden:342–347`） | `[54,42,120,80]`（`:376–381`） | `[54,42,120,80]`（`out/runtime/canvas-in-frame.json:390–401`） |

外框 `matrix = [0.997564,-0.0697565,0.0697565,0.997564,0,0]`、`origin = [90,70]`
（`golden:223–234`），即绕 180×140 盒中心转 −4°；canvas 的 125.29×88.18 正是 120×80 被
祖先旋转后的视觉包围盒。

`known-failures.json:3` 说的「参考的 canvas client rect 含祖先变换（125.29×88.18），我们只报
120×80」**至今仍然成立**，但 `conformance-typora.mjs:58–85` 的 `compareBoxes()` 只比
`layout`（`:72`），从不比 `rect`；所以报告里是 `rects 0/3`、`maxDelta 0`。几何差异不是锯齿的
原因，但这条残差一直被判据漏掉，值得单独记一笔。

### 3.2 逐像素：1138 个差异像素全部落在边缘

用 `pngjs` 对 `games/switch-lab/data/canvas-in-frame/{reference,typora,typora-diff}.png`
（均 800×600）逐像素比对：

| 指标 | 数值 |
| --- | --- |
| 原始差异像素 | **1138 / 480000 = 0.237%** |
| 差异包围盒 | `[20,18,207,169]` |
| 外框视觉包围盒（golden） | `[19.34,17.89,208.67,170.11]` |
| 参考图不同颜色数 | **1044** |
| 适配图不同颜色数 | **635** |
| `typora-diff.png` 颜色数 | 8（全灰阶，无红色） |

差异包围盒几乎与外框包围盒重合，说明差异 100% 集中在框内、且全部是边缘像素——
差异最大的颜色对全部是「舞台底色 ↔ 框底色/边框色」的中间覆盖值被换成了纯底色，例如：

```
16 px  20,28,36  -> 11,15,20      （参考的半覆盖 -> 适配版纯舞台底）
14 px  17,24,31  -> 11,15,20
14 px  19,26,34  -> 11,15,20
12 px  13,18,24  -> 11,15,20
...
```

按「颜色投影到前景-底色连线」统计中间覆盖像素（`0.02 < coverage < 0.98`，离连线 > 12 的
像素忽略）：

| 颜色对 | 区域 | 原版中间覆盖 | 适配版中间覆盖 | 原版分布 |
| --- | --- | --- | --- | --- |
| 舞台底 `#0b0f14` → 框底 `#111a24` | 画布区 | 391 | 347 | 各档均匀 |
| 框底 `#111a24` → 边框 `#22303d` | 画布区 | 264 | **211** | 23/42/29/28/28/28/23/23/24/16 |
| 中心方块 `#0f1520` → 橙 `#ff9f43` | 画布区 | 153 | **37** | 45/13/11/12/12/9/12/13/14/12 |

最后一行损失最重（−76%）：中心方块与橙色象限的边界在 canvas2d 里本来就是整数坐标硬边，
参考页靠**合成阶段的旋转**给它补上覆盖，而适配版把它当作旋转四边形重采样，过渡像素大幅减少。

取外框上边缘（舞台底 → 边框，`y=18..30`、`x=30..110`）的覆盖率剖面：

```text
y=24  ref .......................................................................0012234556778
      typ ..............................................................................677889
y=25  ref .....................................................01123345567889#############
      typ ............................................................6778899#############
y=26  ref .......................................01223445667899###############988877665544
      typ ..............................................7778899###############988877665544
```

参考图每次跨行沿斜边给出 `0,0,1,2,2,3,4,5,5,6,7,7,8` 这样的完整过渡串；适配版要么直接跳到
满色，要么只在最末 1–2 像素留一点过渡——这就是肉眼看到的硬台阶。

### 3.3 放大对照

把两图的框区域裁出、按最近邻放大 4 倍并排（左=参考，右=适配版）：

- 左：外框直边、canvas 四象限分界、对角条边缘都有连续的中间色带；
- 右：canvas 上边界与左右边界呈一列列的像素台阶，橙/绿、蓝/紫的分界线是锯齿，
  白对角条边缘也更硬；圆角因为走 SDF（`renderer.js:67,71`）反而相对平滑。

这与 #17 的 transform-bounds 是同一类现象，只是本例的锯齿同时出现在**外框、canvas 四边形、
位图内部边界和裁剪边**上，来源更多。

### 3.4 绘制路径：覆盖率在哪一步丢掉

1. `src/render-golden.js:24–32` 建 WebGL2 上下文，`antialias: true`（注释点名本例）；`:35`
   建绘制器；`:129` `clear()`；`:192–202` 每个节点把世界矩阵传进 `draw()`；`:255` `present()`。
2. `src/gl/renderer.js:21–40` 的 `VERTEX`：四角 `u_rect` 经 `u_matrix` 变换后写 `gl_Position`，
   几何是 2 个三角形，斜边就是三角形的斜边。
3. `renderer.js:42–81` 的 `FRAGMENT`：无圆角时 `a = 1`，`discard` 只发生在三角形之外；
   直边的 `step()` 只在圆角分支内，渐变着色器同样。**文件里没有 `fwidth`、没有
   `SAMPLE_ALPHA_TO_COVERAGE`、没有 `renderbufferStorageMultisample`**。
4. `renderer.js:1019–1025` / `:1046–1058`：`rotate(-4deg)` 不满足 `axisAligned`，用未吸附的
   `frame(rect)`，边缘 AA 完全委托给 MSAA。
5. `renderer.js:940–956` 的 `makeTarget()`：单采样纹理 FBO；`:966` `sceneTarget`；`:970–974`
   另挂 stencil（裁剪是二值）；`:980–983` 采样器设 NEAREST；`:1390`、`:1738` 所有绘制进这个
   目标。
6. `renderer.js:848–876` `fillTexture()` + `:1716–1719`：canvas 位图按 LINEAR 贴到旋转四边形；
   `TEXTURE_FRAGMENT:131–151` 只能平滑纹素，四边形边界仍是二值。
7. `renderer.js:1593–1612` 的 `present()`：绑定默认帧缓冲、禁用 BLEND/STENCIL/SCISSOR，
   贴一张覆盖全屏的四边形。注释 `:1602–1604` 说明「默认帧缓冲开了 antialias，单采样 FBO
   不能 blit 过去，所以改贴四边形」。但每个像素 100% 覆盖，MSAA 解析拿到的是同一个纹素。

一句话：`antialias: true` 仍在，但它保护的帧缓冲已经不是图形实际被绘制的地方。

### 3.5 为什么所有判定门都看不见

| 门 | 为什么看不见 |
| --- | --- |
| 盒 / 结构 | `compareBoxes()` 只比未变换 `layout`（`conformance-typora.mjs:72`），容差 3px，`maxDelta = 0`、`rects = 0/3`；§3.1 的 `rect` 差异从不进入判定 |
| paint | `render-golden.mjs:366–397` 把参考图强梯度像素（相邻通道差 > 8）在两图同时涂白，`:401` 又用默认 `includeAA: false` 的 `pixelmatch`；遮罩后 `changed = 0` |
| paint（不遮罩） | 即使不涂白，原始 **0.237%** 也低于 `paintMax = 0.5%`（`conformance-typora.mjs:37`）——阈值本身放过了整幅画面的锯齿 |
| blob | 边缘像素在 `render-golden.mjs:408` 被 `if (edge[i]) continue` 跳过，且差异都是 1px 宽的小段，连通块远小于 16px |
| ink | 墨迹只对文本行带计算，本例无文字 |
| 用例自身 | `case.js` 没有像 #101 那样声明遮罩盲区 |
| `page-diff.mjs` | 另一套口径（DPR 1、`delta > 12`、不做 AA 遮罩，`:112–114`），会计入这 1138 像素；但 0.237% 仍远低于其默认 2% 阈值，也不会判失败 |

常规工具链里目前没有任何一道门会因为「斜边没有过渡像素」变红。

## 4. 修复方向（本次不实施）

1. **推荐：让 `sceneTarget` 真正多重采样，并在取样前解析。**
   - `gl.getParameter(gl.MAX_SAMPLES)` 与 4 取较小值，建多重采样颜色渲染缓冲
     （`gl.renderbufferStorageMultisample(..., gl.RGBA8, ...)`）作为绘制 FBO 的颜色附件；
     stencil 用 `DEPTH24_STENCIL8` 的多重采样渲染缓冲或保持分离。
   - 所有 `draw()`/`clear()`/`setClip()` 继续写这个 MS FBO；帧末先 `blitFramebuffer` 解析到
     单采样的 `sceneTarget` 纹理，再按现有 `present()` 用 NEAREST 贴屏。
   - `backdrop-filter` 的 `copyTexSubImage2D` 快照必须从**解析后的单采样纹理**取，不能直接从
     多重采样 FBO 复制。
   - 这样 `renderer.js:1046` 的假设重新成立：rotate/skew/scale 的分数边界会得到 1–2px 覆盖率
     过渡；canvas 四边形与位图内部边界也随之平滑。圆角路径已有解析 AA，不会重复软化。
2. **备选：着色器解析覆盖率。** 对变换后的矩形在片元里算屏幕空间 SDF，用 `fwidth` 给斜边
   覆盖率。能绕开 FBO 改动，但要同时覆盖纯色、渐变、纹理、边框、阴影与裁剪栈，改动面远大于
   方案 1，不建议作为第一步。
3. **不推荐：** 把整帧画回默认帧缓冲（回到 `readPixels` 7.4ms/帧）；或把 `sceneTarget` 做成
   2× 超采样再降采样（4× 填充，字形/纹理被重采样，帧预算门风险高）。
4. **不要改布局内核、golden、用例或游戏 CSS。** `layout`/`matrix` 本来就是对的；
   `rect` 口径差异应另立残差项，不要靠改它来「修」锯齿，否则破坏判定口径并违反
   「兼容能力放共享层」的约束。

## 5. 验证方式（修复后）

现有 `paint/blob/ink` 与判定集**不能**作为修复证据（修复前后都是 0，且原始 0.237% 本就低于
0.5% 阈值）。需要直接量边缘：

- 用 `pngjs` 重跑 §3.2 的覆盖率统计：外框「框底→边框」中间覆盖像素应从 211 升到接近参考的
  264（各档均匀），中心方块→橙色的 37 应接近 153；原始差异像素应从 1138 明显下降。
- 定点剖面：`y=24/25/26`、`x=30–110` 应再次出现 `0012234556778`、`01123345567889`、
  `01223445667899` 这样的过渡串，而不是 `677889` 的硬跳变。
- 放大对照：修复后右侧（适配版）的 canvas 四象限分界与外框直边应出现连续色带，不再有台阶。
- 修复前可做一次 A/B 诊断（不提交）：临时把上下文 `antialias` 改成 `false` 重新出图；
  若两版输出逐像素完全一致，就直接证明默认帧缓冲的 MSAA 没有参与几何栅格化；修好后同样的
  A/B 必须让锯齿明显变化。
- 常规门不得退化：判定集仍全绿、`runtime-layout --all`、`page-diff` 至少两个尺寸（这道门计入
  AA 像素，最可能先显形）、`frame-budget`、`viewport-adapt` 全部保持当前结论；特别关注
  `frame-budget`：MS FBO + resolve 不能把空闲帧/点击延迟打回 `265f5a8` 之前。
- 浏览器 smoke：switch-lab #56 并排对比，旋转外框与 canvas 分界的台阶消失；真实游戏里的旋转
  元素（如 `random-dice` 的旋转圆点）边缘同样平滑。
- 看板数据刷新需在修完并验证后另行决定；本次只写分析，不刷新 `data/`、不 bump gitlink、
  不触发部署。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/canvas-in-frame/{index.html,style.css,case.js}` | `style.css:3–6`、`case.js:9–26` | 用例构造：旋转框 + 圆角 + 裁剪 + canvas 四色象限 |
| `typora/golden/canvas-in-frame.json` | 181–186、211–216、223–234、342–347、371、376–381 | Chrome 真盒：`matrix`/`origin`/`layout`/`rect` 与 canvas 位图 |
| `typora/out/runtime/canvas-in-frame.json` | 390–401 | 运行时表：canvas `rect`/`layout` 均为 `[54,42,120,80]` |
| `typora/tools/conformance-typora.mjs` | 34–41、58–85（`:72`）、100–106、124–129 | 盒容差 3px；**只比 `layout`**；`paintMax = 0.5%` |
| `typora/tools/render-golden.mjs` | 366–397、400–403、408 | 边缘涂白 + `pixelmatch` 默认 `includeAA:false` |
| `typora/tools/page-diff.mjs` | 112–114 | 不做 AA 遮罩的另一套口径，阈值 2% |
| `typora/src/render-golden.js` | 24–32（含 26–27 注释）、35、129、192–202、255 | `antialias:true` 并点名本例；世界矩阵折叠；`present()` |
| `typora/src/boot.js` / `typora/src/page/boot.js` | 26–28 / 83–86 | 运行时上下文同样 `antialias:true` |
| `typora/src/gl/renderer.js` | 21–40 | `VERTEX`：矩阵变换四角，几何为两个三角形 |
| `typora/src/gl/renderer.js` | 42–81 | `FRAGMENT`：直边硬 `step()`，无解析边缘 AA |
| `typora/src/gl/renderer.js` | 131–151、848–876、1716–1719 | 位图 LINEAR 采样：平滑纹素但四边形边界二值 |
| `typora/src/gl/renderer.js` | 940–983 | `makeTarget()` 单采样 FBO；`sceneTarget`；stencil；NEAREST |
| `typora/src/gl/renderer.js` | 1019–1058 | `frame`/`snapFrame`；仅单位阵才吸附，变换盒依赖 MSAA |
| `typora/src/gl/renderer.js` | 1390、1738 | `clear()`/`draw()` 把图元画进 `sceneTarget` |
| `typora/src/gl/renderer.js` | 1593–1612 | `present()` 全屏四边形贴屏，默认帧缓冲 MSAA 无法补救 |
| `typora/conformance/known-failures.json` / `README.md` | `:3` / `:123,160–162` | 仍挂着的残差说明（1.73% 为 12-08 旧数） |
| `typora/docs/RENDER-GAPS.md` | 89、104–114 | MSAA 曾修好 #56；`fill()` 吸附口径的历史 |
| `games/switch-lab/data/report.json` | 2、1394–1416 | 12-09 看板结论与用例源码 |
| `games/switch-lab/data/canvas-in-frame/*.png` | — | 原版 / 适配版 / 边缘遮罩截图 |
| `games/switch-lab/app.js` | 106–110 | `paint=0` 时「差异图空白」的提示对本例不成立 |

## 7. 非目标

- 不改渲染器、兼容层、判定用例、golden、运行时表、看板数据或游戏源码；不 bump 任何 gitlink、
  不触发部署。
- 不把本次统计用的临时脚本写进仓库。
- 本分析只针对 #56 的「变换后画布与外框边缘覆盖率丢失」；`docs/RENDER-GAPS.md:43–51` 记录的
  字形光栅化平台差异属于另一条问题，不归到本例机制缺陷。
