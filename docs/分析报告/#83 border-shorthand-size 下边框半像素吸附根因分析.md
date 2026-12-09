# #83 border-shorthand-size 下边框半像素吸附根因分析

日期：2026-12-09
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、总站均不动）。
观察入口：`games/switch-lab` 看板第 83 例 `border-shorthand-size`。截图由
`typora/tools/conformance-typora.mjs` 产出，`games/switch-lab/tools/refresh.mjs:85–90`
收进 `data/`；判定用例在 `typora/conformance/cases/border-shorthand-size/`。
用户反馈：「框的高度错了大概 1 像素」。

## 1. 现象

用例构造（`index.html:10`、`style.css:5–6`）：

```html
<div class="card"><p>边框简写</p></div>
```

```css
body { margin: 0; background: #0b0f14; color: #e8eef6; }
.card { margin: 30px; padding: 12px 18px; border: 2px solid #a6e15c;
        border-radius: 10px; font: 15px/1.5 sans-serif; width: 240px; }
.card p { margin: 0; }
```

`15px × 1.5 = 22.5px` 行盒 + `padding 12×2` + `border 2×2` = **50.5px** 边框盒高度。
看板上该例显示**通过**：`paint 0`、`blob 0`、`ink 0`、`rects 0/3`、`maxDelta 0`
（`games/switch-lab/data/report.json:2068–2092`）。但并排看两张截图，卡片的**下边框**
位置/覆盖率与原版差约 1px。

看板三张图与 `typora/verify-output/`、`typora/out/render/` 下的源文件 SHA-256 一致
（diff 图 `633b2efabd…`），不是缓存旧图。

## 2. 结论

**不是布局高度算错**：Chrome 真盒和 typora 运行时表都是 `[30, 30, 280, 50.5]`，
`maxDelta = 0`、`rects = 0/3`，`50.5px` 本来就是正确高度。

真正原因是 **2px 圆角实线边框的绘制没有做 Chrome 那样的像素吸附**：

- Chrome 把下边框吸附到 **y=79、80 两整行满色**；
- typora 用未吸附的 `[30,30,280,50.5]` 画「外圆角环减内孔」，底边落在 `80.5`：
  得到 **y=78 半色、y=79 满色、y=80 半色**；
- 上边框因 y=30 恰好是整数，两版逐像素一致——差异只在半像素的那条边上出现。

所以肉眼看到的是「下边缘发虚、满色行比原版少一行」，即所谓「高度差 1 像素」。
本例的 PASS 同样是**量具盲区**：边缘抗锯齿差异被判定口径整行涂白遮掉。

## 3. 证据链

### 3.1 布局层无差异

`typora/golden/border-shorthand-size.json:181–186`（Chrome 真盒）与
`typora/out/runtime/border-shorthand-size.json:246–256`（运行时表）：

| 节点 | golden layout | 运行时表 layout |
| --- | --- | --- |
| `body` | `[0, 30, 800, 50.5]` | `[0, 30, 800, 50.5]` |
| `body/div[1]`（`.card`） | `[30, 30, 280, 50.5]` | `[30, 30, 280, 50.5]` |
| `body/div[1]/p[1]` | `[50, 44, 240, 22.5]` | `[50, 44, 240, 22.5]` |

`typora/tools/conformance-typora.mjs:36` 的盒容差是 3px，这里实际 `maxDelta = 0`。
CSS 简写 `border: 2px solid` 的展开也正确（四边 `border*Width = 2px`），
所以「简写读不到宽度」这个本例原本要防的缺陷并不在本次现象里。

### 3.2 逐像素：下边框一行满色变三行半覆盖

`games/switch-lab/data/border-shorthand-size/{reference,typora}.png`，用 `pngjs` 逐像素比：

- 尺寸均 800×600；**924 个像素不同**，差异包围盒 `x=30–309, y=30–80`；
- 其中 `y=78` 有 272 px、`y=80` 有 268 px 不同，几乎横跨整条 280px 下边框；
- `y=30–39` 与 `y=71–77` 的少量差异集中在圆角处；`y=49–61` 的 318 px 是文字抗锯齿。

取远离圆角、纯直边段的 `x=100`，逐行 RGB（边框色 `166,225,92`，底色 `11,15,20`）：

| 行 | reference（Chrome） | typora（适配版） | 说明 |
| --- | --- | --- | --- |
| y=30–31 | `166,225,92` | `166,225,92` | 上边框，整像素，一致 |
| y=49 | `232,238,246` | `232,238,246` | 文字「边框简写」 |
| **y=78** | `11,15,20`（底色） | **`88,120,56`（半色）** | **多出的半行下边框** |
| **y=79** | **`166,225,92`（满色）** | **`166,225,92`（满色）** | 唯一满色行 |
| **y=80** | **`166,225,92`（满色）** | **`88,120,56`（半色）** | **下边框只剩另一半** |
| y=81 | `11,15,20` | `11,15,20` | 卡片外 |

`88,120,56` 正是边框色与底色的 50% 混合：`(11+166)/2≈88`、`(15+225)/2=120`、
`(20+92)/2=56`，覆盖率精确为 0.5。

### 3.3 绘制路径与覆盖率计算

1. `typora/src/render-golden.js:5、35` 用 `createRectRenderer()` 建 GL 绘制器；
   `:191、201` 把 golden 的 `node.layout`（含分数 `50.5`）原样交给绘制器。
2. `typora/src/gl/renderer.js:1721` 调 `border(rect, style)`。
3. 本例有圆角、四边等宽 2px、同色、全 `solid`，命中
   `renderer.js:1088–1090` 的快路径：`insetFill(rect, tint, radii, {spread: top})`。
4. `fill()` 在 `renderer.js:1046–1058` 对轴对齐盒子做 `snapFrame()` 吸附；但
   **`insetFill()` 在 `renderer.js:1344` 用的是未吸附的 `frame(rect)`**，
   `insetSize` 也用原始 `rect[2], rect[3]`（`:1347`）。于是外框仍是 `y=30–80.5`，
   内孔（`spread=2`）是 `y=32–78.5`。
5. `INSET_FRAGMENT`（`renderer.js:83–129`）：`:112` 直边分支
   `clamp(0.5 - max(e.x,e.y), 0, 1)` 给分数边界半覆盖，`:125` 用
   `outer × (1 - hole)` 得到环覆盖率。

按 `y=30, h=50.5`（中心 `55.25`，外框半高 `25.25`，内孔半高 `23.25`）计算直边段：

| 像素行（中心 y+0.5） | 外框 coverage | 内孔 coverage | 环 coverage | 对应像素 |
| --- | --- | --- | --- | --- |
| y=30（30.5） | 1 | 0 | **1** | 满色 |
| y=31（31.5） | 1 | 0 | **1** | 满色 |
| y=78（78.5） | 1 | 0.5 | **0.5** | 半色，多出的一行 |
| y=79（79.5） | 1 | 0 | **1** | 满色 |
| y=80（80.5） | 0.5 | 0 | **0.5** | 半色，满色行少了一半 |

Chrome 把外边界 `round(80.5)=81`、内边界 `round(78.5)=79`，得到 `y=79、80` 两个满色行。
与 #101 的上边框缺口同源：**分数边界 + 未吸附的圆角环**。

### 3.4 差异图里的白线不是差异标记

`typora-diff.png` 放大后能看到卡片轮廓和文字的白色线，但它并不是差异：
统计该 PNG 只有两种颜色——`#e6e6e6`（230,230,230）476,598 px 与
`#ffffff` 3,402 px，**没有任何红色差异像素**。白线正是 `render-golden.mjs:366–397`
涂白的「边缘遮罩区」。因此 `games/switch-lab/app.js:108–110` 那句
「paint 为 0 时差异图是空白」在本例会误导人：空白指的是没有红色差异，不是图上没有白线。

### 3.5 为什么判定集仍然全绿

| 门 | 为什么看不见 |
| --- | --- |
| 盒/结构 | golden 与运行时表都是 `50.5`，容差 3px，`maxDelta=0`、`rects=0/3` |
| paint / blob | `tools/render-golden.mjs:366–397` 把参考图强梯度像素（正是边框行与文字边缘）两边都涂白，与 `includeAA:false` 同口径；遮罩后 `changed=0` |
| ink | 墨迹剖面只对文本行带计算（`render-golden.mjs:179–201`），这条边框不参与 |
| 用例自身 | `conformance/cases/border-shorthand-size/case.js` 只标注用例名，没有像 #101 那样声明遮罩盲区；看板因此显示为完全干净 |

同类盲区已在 `docs/分析报告/#101 half-pixel-rounded-border 上边框半像素吸附根因分析.md`
的 §3.5 明确记录；#83 是同一机制在「下边框 + 50.5px 高度」上的又一次显形。

## 4. 修复方向（本次不实施）

1. **推荐：在绘制端吸附边框环，不改布局。**
   在 `border(rect, style)` 的圆角等宽实线分支（`renderer.js:1088–1090`）先把 `rect`
   按 `snapFrame()` 口径吸附成 `[30,30,310,81]`，再交给 `insetFill()`。此时内孔上下沿
   在 `32/79`，`y=79`、`y=80` 的像素中心分别得到 `outer=1, hole=0` → 两行满色，
   与 Chrome 一致；上边框和整像素边界不变。
   **必须限定在该分支**：`insetFill()` 还被内阴影、背景、非均匀边框调用，全局吸附会引入回归
   （同 #101、#96 的结论）。
2. **备选：着色器里按像素中心吸附边界。** 改动面更大，风险高于方案 1。
3. **不要改布局内核、golden 或游戏 CSS。** 前者会改变判定集期望的 `50.5px` 盒口径；
   后者违反「不改游戏源码、兼容能力放共享层」的约束。
4. **补一道不被遮罩吞掉的度量。** 现有 paint/blob/ink 都基于阈值或边缘遮罩，
   建议增加定点像素探针或「边框满色行数」断言，并把 #83、#101、#96 作为回归样例。

## 5. 验证方式（修复后）

- 出图：
  `node tools/render-golden.mjs --case border-shorthand-size --golden out/runtime/border-shorthand-size.json --text --report <tmp>`
  然后用 `pngjs` 读 `out/render/border-shorthand-size/render.png` 定点采样：
  - `x=100, y=78` 应等于 `11,15,20`（底色，不再有半行）；
  - `x=100, y=79` 与 `y=80` 应等于 `166,225,92`（允许 ±2，两行满色）；
  - `x=100, y=30/31` 与整像素对照保持满色。
- 原始像素差总量应从 924 降到接近 0（仅剩文字抗锯齿那部分，且被文字遮罩排除）。
- 常规门不得退化：判定集全量、`runtime-layout --all`、`page-diff` 至少两个尺寸、
  `frame-budget`、`viewport-adapt` 全部保持当前结论。
- 浏览器 smoke：switch-lab #83 并排对比，卡片下边框为两行满色、不再发虚；
  羊了个羊按钮/卡片的半像素边界不出现新的错位。
- 看板刷新需在改完并验证后另行决定；本次只写分析，不刷新 `data/`、不 bump gitlink。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/border-shorthand-size/{index.html,style.css,case.js}` | `style.css:5–6` | 用例构造（简写边框 + `15px/1.5` 行盒 → 50.5px） |
| `typora/golden/border-shorthand-size.json` | 181–186、326–335 | Chrome 真盒与文字行数据 |
| `typora/out/runtime/border-shorthand-size.json` | 246–263 | 运行时表，盒与 golden 一致 |
| `typora/src/render-golden.js` | 5、35、191–215 | 判定集出图入口，把 golden 分数盒交给 GL 渲染器 |
| `typora/src/gl/renderer.js` | 83–129 | `INSET_FRAGMENT`，环覆盖率计算（`:112` 半像素覆盖） |
| `typora/src/gl/renderer.js` | 1019–1025 | `frame()` 与 `snapFrame()` 两种口径 |
| `typora/src/gl/renderer.js` | 1046–1058 | `fill()` 对轴对齐盒子才吸附（对照） |
| `typora/src/gl/renderer.js` | 1072–1092 | `border()` 的圆角等宽实线快路径 → `insetFill()` |
| `typora/src/gl/renderer.js` | 1321–1358 | `insetFill()`，`:1344` 用未吸附的 `frame(rect)` |
| `typora/src/gl/renderer.js` | 1721 | 绘制顺序：`border()` 在背景之后、文字之前 |
| `typora/tools/render-golden.mjs` | 119–135、366–397、400–403 | 文字/边缘遮罩与 pixelmatch 口径 |
| `typora/tools/conformance-typora.mjs` | 36、58–86、119–120 | 盒容差 3px、通过判据、复制 adapted/diff 图 |
| `typora/docs/分析报告/#101 half-pixel-rounded-border 上边框半像素吸附根因分析.md` | §3.5 | 同一遮罩盲区的已有记录 |
| `games/switch-lab/data/report.json` | 2068–2092 | #83 看板结论与用例源码 |
| `games/switch-lab/app.js` | 108–110 | paint 为 0 时「差异图空白」的提示（本例易误导） |
| `games/switch-lab/data/border-shorthand-size/*.png` | — | 原版 / 适配版 / 差异截图 |

## 7. 非目标

- 不改渲染器、兼容层、判定用例、golden、运行时表或游戏源码。
- 不刷新 `games/switch-lab/data/`，不 bump 任何 gitlink，不触发部署。
- 不把本次采样用的临时探针脚本写进仓库。
- 本分析只针对 #83 的「下边框半像素覆盖」；文字抗锯齿属于
  `docs/RENDER-GAPS.md:43–51` 已记录的平台差距，不归到本例机制缺陷。
