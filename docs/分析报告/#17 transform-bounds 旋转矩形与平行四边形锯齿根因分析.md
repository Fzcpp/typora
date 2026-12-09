# #17 transform-bounds 旋转矩形与平行四边形锯齿根因分析

日期：2026-12-10
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、总站均不动）。
观察入口：`games/switch-lab` 看板第 17 例 `transform-bounds`。判定用例在
`typora/conformance/cases/transform-bounds/`，三张截图由 `typora/tools/conformance-typora.mjs`
产出、`games/switch-lab/tools/refresh.mjs:84–90` 收进 `data/`（`data/report.json` 的
`updatedAt = 2026-12-09T15:35:12.830Z`，即数据反映的是 12-09 晚间的渲染器）。

## 1. 现象

用例构造（`conformance/cases/transform-bounds/style.css:1–5`）只有三个变换块，都在
200×120 的深色舞台里：

```css
.rot    { ... width:100px; height:60px; background:#e4572e; transform:rotate(20deg)    }
.scaled { ... width:100px; height:60px; background:#2d6cdf; transform:scale(1.25)      }
.skewed { ... width:100px; height:60px; background:#2fbf71; transform:skewX(12deg)     }
```

看板上该例**全绿**（`games/switch-lab/data/report.json:418–442`）：

```
paint 0 · blob 0 · ink 0 · rects 0/7 · maxDelta 0 · text 0 · 结构 0/0
```

但实际并排看截图：橙色的旋转矩形、绿色的平行四边形（skewX 后的平行四边形）边缘
**没有过渡像素**，斜边是一列列的硬台阶，锯齿感明显；蓝色的缩放矩形边是横平竖直的，
不产生「阶梯」，只是比原版更硬、少了一圈半透明边。用户反馈的「旋转后的矩形以及
平行四边形锯齿感明显」指的就是前两者的斜边。

`typora-diff.png` 不是空白图：浅灰底上有 6666 个纯白像素描出三个图形与舞台的轮廓，
但**没有任何红色差异像素**。这些白线是 `render-golden.mjs:366–397` 涂白的「边缘遮罩」，
不是差异标记；`games/switch-lab/app.js:108–110` 那句「paint 为 0 则差异图空白」在本例
会误导人。

## 2. 结论

**不是布局或变换矩阵算错。** 三种变换的 `matrix`、`transform-origin`、未变换布局盒
`layout` 与 Chrome 的视觉包围盒 `rect` 都与 golden 一致（`rects = 0/7`、`maxDelta = 0`），
`aboutOrigin()` 把原点折进世界矩阵的算法也正确。用例要考的「绘制 + 包围盒」在几何层面是对的。

真正原因是 **变换后图形的边缘覆盖率没有进入最终画面**：

- 主路径（运行时 `src/page/scene.js` 与判定出图 `src/render-golden.js`）都走 GL 渲染器：
  顶点着色器把矩形四角按矩阵变换后交给光栅器；无圆角的片元着色器只有 `a = 1` / `discard`
  两种结果，**没有解析式的边缘覆盖率**（`renderer.js:42–81`，`:74` 的 `a = 1`）。圆角盒的直边
  分支也是硬 `step()`（`:63`），只有曲线分支有 `clamp(0.5 - d, 0, 1)`；渐变着色器同样
  （`:259`）。相比之下 `INSET_FRAGMENT:112` 的边框环已把直边改成半像素覆盖。
  所以斜边的抗锯齿只能依赖 GL 的多重采样（MSAA）对图元边给部分覆盖。
  兼容层另有一条 canvas2d painter 路径（`compat/src/ui/painter.js:1323–1331,1466–1475`），
  它靠 `ctx.transform` + 浏览器原生 AA；但看板截图与实际游戏走的是 GL 路径，不享受这条。
  `src/render-golden.js:26–27` 的注释自己就写明「旋转/变换过的内容要靠 MSAA 才有边缘覆盖」。
- 但 12-09 起整帧绘制目标从默认帧缓冲改成了**单采样的离屏纹理 FBO `sceneTarget`**
  （`renderer.js:940–966`、`1390`、`1738`）。`makeTarget()` 只挂一张 RGBA8 纹理，
  没有 `renderbufferStorageMultisample`；帧末 `present()` 再用一张全屏四边形以 **NEAREST**
  贴回默认帧缓冲（`renderer.js:1593–1612`）。默认帧缓冲上确实开了 `antialias: true`
  （`render-golden.js:24–28`、`boot.js:26–28`、`page/boot.js:83–86`），但最后这张全屏四边形
  铺满每个像素，MSAA 解析时每像素采样全部命中，**已经丢掉的图元边缘覆盖率无法事后恢复**。
- 于是 `renderer.js:1046–1058` 那句「只有单位阵才吸附；变换过的盒子保持分数边界」
  留下的分数边界，在单采样 FBO 里被按像素中心硬判为内/外：斜边就成了二值阶梯。

因此 #17 的绿是**量具盲区**：边缘抗锯齿像素在判定前两边都被涂白（见 §3.5），
`paint/blob` 对「同一条边有没有过渡像素」完全无感。

### 历史对照：这是一次回归

| 时间 | 提交 | 事件 |
| --- | --- | --- |
| 12-08 14:23 | `980ee88` | 渲染器开 `antialias: true`；`docs/RENDER-GAPS.md:89` 记录 `#56 canvas-in-frame` 被 `rotate(-4deg)` 后「边缘全是硬台阶」的差异降到 **4 px**——说明当时直接画到默认帧缓冲，MSAA 生效 |
| 12-08 19:39 | `a9f8317` | 运行时接入 WebGL2 |
| 12-09 03:59 | `265f5a8` | 为 backdrop-filter 快照去掉 `readPixels`（7.4ms/帧）引入整帧离屏 `sceneTarget`，所有绘制改进单采样 FBO，并加 `present()` 贴屏 |
| 12-09 23:35 | `edc8bcf`（switch-lab） | 判定数据刷新到 101/101，截图反映回归后的渲染器 |

`docs/RENDER-GAPS.md:89` 的「已修」结论只对 `265f5a8` 之前的代码成立；现在同一类旋转锯齿
在 `sceneTarget` 上重新出现了。

## 3. 证据链

### 3.1 布局 / 变换层无差异

`typora/golden/transform-bounds.json` 的三个图形节点：

| 节点 | `layout`（未变换盒） | `matrix` | `origin` | `rect`（视觉包围盒，2 位舍入） |
| --- | --- | --- | --- | --- |
| `#rot`（:347–503） | `[64,44,100,60]` | `[0.939693,0.34202,-0.34202,0.939693,0,0]` | `[50,30]` | `[56.75,28.71,114.49,90.58]` |
| `#scaled`（:656–813） | `[64,182,100,60]` | `[1.25,0,0,1.25,0,0]` | `[50,30]` | `[51.5,174.5,125,75]` |
| `#skewed`（:965–1122） | `[64,320,100,60]` | `[1,0,0.212557,1,0,0]`（tan12°） | `[50,30]` | `[57.62,320,112.75,60]` |

- `origin = [50,30]` 正是 100×60 盒的中心；`matrix` 直接来自 Chrome 的 computed 值
  （`tools/golden.mjs:487–499`），运行时侧同样解析（`tools/runtime-layout.mjs:158,179–181,292`）。
- `src/render-golden.js:160–168` 的 `aboutOrigin()` 把原点平移折进矩阵的 `e/f` 项：
  `ox = layout.x + origin.x`，`e' = e + ox - a·ox - c·oy`，随后 `world = compose(parentWorld, own)`
  （`:192–193`）并以 `{ matrix: world, origin: [0,0] }` 交给绘制器（`:202`）。这与顶点着色器的
  `u_origin + (u_matrix * vec3(q,1.0)).xy`（`renderer.js:30–33`）是一致的。
- `conformance-typora.mjs:36` 的盒容差是 3px，且布局比的是**未变换的 `layout`**
  （`docs/LAYOUT-KERNEL.md:11–12`），本例 `maxDelta = 0`、`rects = 0/7`。几何层无从解释锯齿。

### 3.2 逐像素：适配版没有任何中间覆盖像素

用 `pngjs` 对 `games/switch-lab/data/transform-bounds/{reference,typora}.png`（均 800×600）
按「颜色投影到前景-底色连线」计算覆盖率，统计盒内中间覆盖（`0.02 < coverage < 0.98`）像素：

| 图形 | 原版（Chrome）中间覆盖像素 | 适配版（typora） | 原版覆盖档位分布 |
| --- | --- | --- | --- |
| 旋转矩形（橙 `#e4572e` / 舞台底 `#111a24`） | **306** | **0** | 0.1–0.9 各档 26–42 px，均匀分布 |
| 平行四边形（绿 `#2fbf71`） | **116** | **0** | 各档 8–14 px |
| 缩放矩形（蓝 `#2d6cdf`） | **400** | **0** | **全部 0.5**：分数边界 `[51.5,174.5,125,75]` 的半像素覆盖 |

颜色种类也印证这一点：参考图有 160 种颜色（大量过渡色），适配图只有 5 种
（页面底色、舞台底色、橙/蓝/绿三种纯色）——**适配版是纯二值光栅**。

取旋转矩形左上角斜边（x=70–92 逐列，`#`=满色、`.`=底色、数字=覆盖率×10）：

```text
y=29  ref .......#741............   typ .......##..............
y=30  ref ......3####741.........   typ .......#####...........
y=31  ref ......7#######63.......   typ ......#########........
y=32  ref .....1##########852....   typ ......############.....
```

原版每次跨行沿斜边给出 2–4 个过渡像素，适配版直接从底色跳到满色；沿对角线逐行取样时
「满/空」交替，这就是肉眼看到的阶梯。缩放矩形之所以不显锯齿，是因为它的边是水平/垂直的，
硬边只表现为「少了一圈 50% 过渡、边界偏硬」，不会形成斜向台阶。

原始两图共有 **850 个像素不同**，差异包围盒 `[51,28,176,379]`。最大的两簇是蓝色矩形
边界：201 px 的 `31,67,129`（原版半覆盖）对 `17,26,36`（适配版底色），以及 199 px 的
`31,67,129` 对 `45,108,223`（适配版满色）——正是同一条边在两侧被二值化的结果。

### 3.3 绘制路径：覆盖率在哪一步丢掉

1. `src/render-golden.js:24–28` 建 WebGL2 上下文，`antialias: true`；`:35` 建绘制器；
   `:129` `renderer.clear()`；`:192–202` 每个节点把世界矩阵传进 `draw()`；`:255` `renderer.present()`。
2. `src/gl/renderer.js:21–40` 的 `VERTEX`：四角 `u_rect` 经 `u_matrix` 变换后写 `gl_Position`。
   几何是 2 个三角形，斜边就是三角形的斜边。
3. `src/gl/renderer.js:42–81` 的 `FRAGMENT`：只有 `u_hasRadius > 0.5` 时才用 SDF 算覆盖率；
   且 SDF 的直边分支是硬 `step()`（`:63`），只有圆角曲线分支有
   `clamp(0.5 - d, 0, 1)`（`:67,71`）；渐变版 `GRADIENT_FRAGMENT:259` 同样是硬 step。
   本例三个块都没有圆角，于是 `a = 1`，`discard` 只发生在三角形之外。
   **斜边没有任何着色器级 AA**；全文件没有 `fwidth`、没有 `SAMPLE_ALPHA_TO_COVERAGE`、
   没有 `renderbufferStorageMultisample`。
4. `src/gl/renderer.js:1019–1025` 定义 `frame()`（原样分数边界）与 `snapFrame()`（round 吸附）；
   `:1046–1058` 的 `axisAligned` 判定要求 `m = [1,0,0,1]`，rotate(20°)、scale(1.25)、skewX(12°)
   都不满足，因此三例都用**未吸附的 `frame(rect)`**，注释明确把边缘 AA 委托给 MSAA。
   即：分数边界本身是对的，只是下游已经没有 AA 可用。
5. `src/gl/renderer.js:940–956` 的 `makeTarget()`：`texImage2D(..., gl.RGBA, width, height, ...)`
   建**单采样**纹理 FBO，只有 `COLOR_ATTACHMENT0`；`:966` 建 `sceneTarget`；`:970–974` 另挂
   stencil；`:980–983` 把它的采样器改成 NEAREST。`:1390`（`clear`）与 `:1738`（`draw`）都
   `bindFramebuffer(..., sceneTarget.framebuffer)`——所有图元画进单采样目标。
6. `src/gl/renderer.js:1593–1612` 的 `present()`：绑定默认帧缓冲、禁用 BLEND/STENCIL/SCISSOR，
   贴一张覆盖全屏的四边形。注释 `:1602–1604` 说明「默认帧缓冲开了 antialias（多重采样），
   单采样 FBO 不能 blit 过去，所以改贴四边形；采样器设 NEAREST」。但这张四边形每个像素
   100% 覆盖，默认帧缓冲的 MSAA 在 resolve 时得到的是**同一个纹素**——三角形的覆盖率早在
   第 5 步就按单采样判决完了，无法恢复。

一句话：`antialias: true` 仍在，但它保护的帧缓冲已经不是图形实际被绘制的地方。

### 3.4 看板 diff 图里白线的来历

`typora-diff.png` 的 6 种颜色全是灰阶（`#e6e6e6` 底 406080 px、`#ffffff` 6666 px 等），
**没有红色差异像素**。`render-golden.mjs:366–397` 对参考图的强梯度像素（相邻通道差 > 8）
在两个图上同时涂白，`pixelmatch(..., { threshold: 0.12 })` 又在 `:401` 以默认
`includeAA: false` 运行。本例 850 个原始差异像素正好全部落在边缘遮罩区，涂白后
`changed = 0` → `paint = 0`。这与 `#83`、`#101` 等分析报告 §3.4/§3.5 记录的是同一套口径。

### 3.5 为什么三道判定门都看不见

| 门 | 为什么看不见 |
| --- | --- |
| 盒 / 结构 | golden 与运行时表的 `layout`/`matrix` 一致，容差 3px，`maxDelta = 0`、`rects = 0/7` |
| paint / blob | `render-golden.mjs:366–397` 把抗锯齿边缘两边涂白（`:401` 又默认 `includeAA: false`），遮罩后差异为 0 |
| ink | 墨迹只对文本行带计算，本例无文字 |
| 用例自身 | `case.js` 只有一行用例名，没有像 #101 那样声明遮罩盲区 |

`tools/page-diff.mjs` 是另一套口径——DPR 1、`delta > 12` 逐像素计数、**不做 AA 遮罩**
（`:85–136`），它会计入这 850 个像素；但 850 / 480000 ≈ **0.18%**，仍低于其默认 2% 阈值，
所以也不会判失败。也就是说，常规工具链里目前没有任何一道门会因为「斜边没有过渡像素」变红。

## 4. 修复方向（本次不实施）

1. **推荐：让 `sceneTarget` 真正多重采样，并在取样前解析。**
   - 用 `gl.getParameter(gl.MAX_SAMPLES)` 与 4 取较小值，建多重采样颜色渲染缓冲
     （`gl.renderbufferStorageMultisample(..., gl.RGBA8, ...)`）作为绘制 FBO 的颜色附件，
     stencil 用 `DEPTH24_STENCIL8` 的多重采样渲染缓冲或保持分离；
   - 所有 `draw()`/`clear()`/`setClip()` 继续写这个 MS FBO；帧末先 `blitFramebuffer`
     解析到单采样的 `sceneTarget` 纹理，再按现有 `present()` 用 NEAREST 贴屏；
   - `backdrop-filter` 的 `copyTexSubImage2D` 快照必须从**解析后的单采样纹理**取，不能直接
     从多重采样 FBO 复制。
   - 这样 `renderer.js:1046` 的假设重新成立：rotate/skew/scale 的分数边界会得到 1–2px
     覆盖率过渡，与 Chrome 同类；圆角路径已有解析 AA，不会重复软化。
2. **备选：着色器解析覆盖率。** 对变换后的矩形在片元里算屏幕空间 SDF，用 `fwidth` 给斜边
   覆盖率。能绕开 FBO 改动，但要同时覆盖纯色、渐变、纹理、边框、阴影与裁剪栈，改动面远大于
   方案 1，不建议作为第一步。
3. **不推荐：** 把整帧画回默认帧缓冲（回到 `readPixels` 7.4ms/帧的开销）；或把 `sceneTarget`
   做成 2× 超采样再降采样（4× 填充，字形/纹理被重采样，帧预算门风险高）。
4. **不要改布局内核、golden、用例或游戏 CSS。** `layout`/`matrix` 本来就是对的；改它们只会
   破坏判定口径，并违反「兼容能力放共享层」的约束。

## 5. 验证方式（修复后）

现有 `paint/blob/ink` 与判定集**不能**作为修复证据（修复前后都是 0）。需要直接量边缘：

- 用 `pngjs` 对 `out/render/transform-bounds/render.png` 重跑 §3.2 的覆盖率统计：
  旋转矩形中间覆盖像素应从 0 升到接近参考的 306（0.1–0.9 分布），平行四边形接近 116，
  缩放矩形应重新出现 400 个 0.5 覆盖像素；原始差异像素应从 850 明显下降。
- 定点剖面：`y=29/30/31`、x=70–92 应再次出现 `#741`、`3####741`、`7#######63` 这样的
  过渡串，而不是 `##`、`#####`、`#########` 的硬跳变。
- 修复前可做一次 A/B 诊断（不提交）：临时把上下文的 `antialias` 改成 `false` 重新出图，
  若两版输出逐像素完全一致，就直接证明默认帧缓冲的 MSAA 没有参与几何栅格化；修好后
  同样的 A/B 必须让锯齿明显变化。
- 常规门不得退化：判定集仍全绿、`runtime-layout --all`、`page-diff` 至少两个尺寸
  （这道门计入 AA 像素，最可能先显形）、`frame-budget`、`viewport-adapt` 全部保持当前结论；
  特别关注 `frame-budget`：MS FBO + resolve 不能把空闲帧/点击延迟打回 265f5a8 之前。
- 浏览器 smoke：switch-lab #17 并排对比，橙色旋转块与绿色平行四边形的斜边不再有硬台阶；
  真实游戏里的旋转元素（如 `random-dice` 的旋转圆点）边缘同样平滑。
- 看板数据刷新需在修完并验证后另行决定；本次只写分析，不刷新 `data/`、不 bump gitlink。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/transform-bounds/{index.html,style.css,case.js}` | `style.css:1–5` | 用例构造：rotate/scale/skewX 三个 100×60 色块 |
| `typora/golden/transform-bounds.json` | 347–503、656–813、965–1122 | Chrome 真盒：`matrix`/`origin`/`layout`/`rect` |
| `typora/tools/golden.mjs` | 473–499、686 | 视觉盒与未变换盒的两套测量；matrix/origin 解析 |
| `typora/tools/runtime-layout.mjs` | 158、179–181、292 | 运行时表同样读 computed transform/origin |
| `typora/src/render-golden.js` | 24–32（含 26–27 注释）、35、129、160–168、192–202、255 | `antialias:true` 并注明变换内容依赖 MSAA；世界矩阵折叠；`present()` |
| `typora/src/page/scene.js` | 21–30、168–183、211–219、294–311、335 | 运行时同款 `aboutOrigin`/world 合成，把变换交给 GL；帧末 `present()` |
| `typora/compat/src/ui/painter.js` | 1323–1331、1466–1475 | 另一条 canvas2d 路径，用 `ctx.transform` 走浏览器原生 AA（非本例截图路径） |
| `typora/src/gl/renderer.js` | 21–40 | `VERTEX`：矩阵变换四角，几何为两个三角形 |
| `typora/src/gl/renderer.js` | 42–81 | `FRAGMENT`：无圆角时 `a=1`/`discard`，无解析边缘 AA |
| `typora/src/gl/renderer.js` | 940–983 | `makeTarget()` 单采样 FBO；`sceneTarget`；NEAREST |
| `typora/src/gl/renderer.js` | 1019–1058 | `frame`/`snapFrame`；仅单位阵才吸附，变换盒依赖 MSAA |
| `typora/src/gl/renderer.js` | 1390、1738 | `clear()`/`draw()` 把图元画进 `sceneTarget` |
| `typora/src/gl/renderer.js` | 1593–1612 | `present()` 全屏四边形贴屏，默认帧缓冲 MSAA 无法补救 |
| `typora/tools/render-golden.mjs` | 366–397、400–403 | 边缘涂白 + `pixelmatch` 默认 `includeAA:false` |
| `typora/tools/conformance-typora.mjs` | 34–41、58–86、92–121 | 盒容差 3px、paint≤0.5%/blob≤16/ink≤0.5 判据 |
| `typora/docs/RENDER-GAPS.md` | 89、104–114 | MSAA 曾修好 #56；`fill()` 吸附口径的历史 |
| `typora/src/boot.js` / `typora/src/page/boot.js` | 26–28 / 83–86 | 运行时上下文同样 `antialias:true` |
| `games/switch-lab/data/report.json` | 418–442 | #17 看板结论与用例源码 |
| `games/switch-lab/data/transform-bounds/*.png` | — | 原版 / 适配版 / 边缘遮罩截图 |
| `games/switch-lab/app.js` | 106–110 | `paint=0` 时「差异图空白」的提示对本例不成立 |

## 7. 非目标

- 不改渲染器、兼容层、判定用例、golden、运行时表或游戏源码；不 bump 任何 gitlink、不触发部署。
- 不把本次统计用的临时脚本写进仓库。
- 本分析只针对 #17 的「变换后图形边缘覆盖率丢失」；`docs/RENDER-GAPS.md:43–51` 记录的字形
  光栅化平台差异属于另一条问题，不归到本例机制缺陷。
