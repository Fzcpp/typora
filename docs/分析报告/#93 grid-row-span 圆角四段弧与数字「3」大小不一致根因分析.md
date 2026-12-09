# #93 grid-row-span 圆角四段弧与数字「3」大小不一致根因分析

日期：2026-12-09
范围：只分析，不改代码（游戏源码、兼容层、渲染器、布局内核、判定集、总站均不动）。
观察入口：`games/switch-lab` 看板第 93 例 `grid-row-span`。判定用例在
`typora/conformance/cases/grid-row-span/`；截图由 `typora/tools/conformance-typora.mjs`
出图、`games/switch-lab/tools/refresh.mjs:85–90` 收进 `data/`。

## 1. 现象

用例 `.glyph` 是一个 46×46 的黑框（`background: #0f1520`、`border-radius: 11px`、
无边框），里面居中一个 `斩` 字；旁边 `.copy small` 是 10px 的「3 条命 · 不限时」。

看板上该例显示**通过**：`paint 0`、`blob 3`、`ink 0`、`inkMass 3.1%`、
`rects 0/10`、`maxDelta 2`、`text 0`。但放大 `typora.png` 与 `reference.png`：
1. 黑框四个角各多出一段浅色四分之一圆弧，参考图四角是平滑的纯圆角；
2. 「3 条命」里的 `3` 比后面的汉字小一号，且后面的汉字整体比参考左移约 1px。

用户描述的两个症状都指向**像素绘制层**，不是 #93 名义上的 `grid-row: 1 / 3` 跨行布局。

## 2. 结论

- **布局没坏**：golden 与运行时表的盒一致，`rects 0/10`、`text 0`；`maxDelta 2`
  是 `README.md:84` 已记的 `grid-row-span` 已知 2px 残差，盒容差 3px 所以放行。
- **四段弧是 `border()` 的零宽圆角边框被当成虚线边框绘制**：`.glyph` 四边
  `border-width: 0`、`border-style: none`，但有 `border-radius: 11px`；
  `border()` 的前两个快路径要求 `solid(0)` 所以不进，第三个分支只判「有圆角」
  就进去了。四角 `ring()` 无条件调用，用 `border-*-color`（缺省取 currentColor
  `#f3ead8`，alpha 1）画了一个内外半径相同的圆角环，`outer*(1-hole)` 在边缘给出
  约 0.25 alpha，于是每个角留下 1px 的浅色弧。
- **「3」偏小是字体度量不同源**：布局宽度由 DOM 探针量（整行 67.16px），
  字形由 canvas 2D 光栅；同一机器上 DOM 的 `3` 步进是 5.88px，canvas 用
  `400 10px "Times New Roman"` 量出来是 5.00px，而汉字两边都约 10px。
  `lineQuads()` 只用整行比例 `scale≈1.02` 缩放**步进**，不缩放已光栅的字形
  cell，数字就比汉字小一圈，并把误差往后传 1px。

两个症状都被当前量具放过：强梯度边缘涂白 + 文字矩形涂白 + 只看整行墨迹重心/总量。

## 3. 证据链

### 3.1 截图逐点对照

`games/switch-lab/data/grid-row-span/{reference,typora}.png`，取黑框左上角附近：

| 像素 | reference（Chrome） | typora（适配版） | 说明 |
| --- | --- | --- | --- |
| (44, 37) | `16,23,34` | `71,74,78` | 左上弧上的一点，适配版明显变亮 |
| (42, 38) | `15,21,32` | `40,44,52` | 同一段弧的次外圈 |
| (50, 40) | `15,21,32` | `15,21,32` | 框内纯背景一致 |
| (38, 46) | `15,21,32` | `15,21,32` | 直边段一致 |

`71,74,78` 恰是 `#f3ead8=(243,234,216)` 以约 0.25 alpha 叠在底色上的结果
（`(15+0.25*228 ≈ 72)`、`(21+0.25*213 ≈ 74)`、`(32+0.25*184 ≈ 78)`）。

「3 条命」逐列墨迹范围（阈值：与卡片底色 `#141b27` 三通道差之和 > 40）：

| 对象 | reference | typora |
| --- | --- | --- |
| `3` | x 94–99（约 6px），y 61–68（8px） | x 94–98（5px），y 62–68（7px） |
| 第一个汉字「条」 | 起点 x 103 | 起点 x 102 |
| 后续汉字墨迹尺寸 | 10px 级 | 10px 级，基本一致 |

即：**只有拉丁数字小了一圈，汉字没小**，后续文字被往前带 1px。

### 3.2 隔离绘制：弧线来自 `border()`，不是背景也不是文字

用 `globalThis.__typoraRender.renderer` 在判定出图页里分图层重绘（临时脚本只写在
`typora/out/`，未入库）：

| 绘制内容 | (44,37) RGB | 结论 |
| --- | --- | --- |
| 只画 `.card` 背景/边框 | `20,27,39` | 无弧 |
| 只画 `.glyph` 的盒子（`draw(..., {skipText:true})`） | `70,71,74` | **弧出现** |
| 直接 `renderer.fill(glyph rect, #0f1520, r=11)` | `14,19,28` | 背景填充无弧 |
| 直接 `renderer.border(glyph rect, glyph.style)` | `67,68,68` | **弧复现** |

（调试画布清屏色为 `11,15,20`，所以带 alpha 的混合值略有差异。）

差异图右上角的小红点 `.mark`（`border-radius:50%`、同样零宽边框）也有一圈细线，
是同一个根因。

### 3.3 `border()` 零宽圆角分支与覆盖率

`typora/src/gl/renderer.js:1072–1202`：

1. `solid(index)`（1082）要求宽度 > 0 且样式不是 none/hidden；`.glyph` 四边宽度 0，
   所以 1088、1095 两个快路径都不进。
2. 1102 行的分支条件只有 `radii.some(...)`——**只判有圆角，不判是否真有边框**。
3. `paintWidths` 全为 0、`insets` 全为 0；1133–1136 的四角 `ring()` 却在判定
   `solid(index)` **之前**无条件调用，颜色用 `parseColorAlpha(colors[0])`，即
   `rgb(243,234,216)`（CSS 里没写 border-color，取 currentColor）。
4. `insetFill()`（1321–1359）的孔 = 同一个 rect、同一组半径（1332–1339，内缩全 0）。
5. `INSET_FRAGMENT`（83–129）算 `outer * (1 - hole)`。边缘上 `outer=hole=0.5`
   （直边分支 `clamp(0.5-d,0,1)`、圆角分支 SDF 0.5 覆盖），于是环的 alpha = 0.25。
6. scissor 把每次 `ring()` 限制在对应角的半径方块内，所以只剩四段弧；直边 spans
   （1138–1161）有 `solid(index)` 判断（1145），因此没有整圈边框。

注意这个 0.25 环是**抗锯齿公式的产物**：即使内外半径完全相同，`outer*(1-hole)`
在边界上也不为 0。要消除弧线必须从「不要调用 ring」入手，而不是调半径或颜色。

### 3.4 数字大小与字体度量

实测（本机 Chrome，直接打开判定用例页）：

| 字符 | DOM（`Range.getBoundingClientRect()` 的步进） | canvas（`measureText()`） |
| --- | --- | --- |
| `3` @10px | **5.88px** | **5.00px** |
| `条` / `命` @10px | 10.02px | 10.00px |

`getComputedStyle(small).fontFamily` 是 `"Times New Roman"`，canvas 的 `ctx.font`
也是 `400 10px "Times New Roman"`（浏览器归一化为 `10px "Times New Roman"`），
但拉丁数字的实际字面/度量口径不同。具体是哪一层回退未进一步反推；这里只需确认
**DOM 与 canvas 对同一个族字符串给出的数字宽度不一致**。

链路：
- `src/text/measure.js:157–166` 用 DOM 探针 `layoutRun()` 得到整行宽 67.16px
  （golden 的 `line.width`、`textMetrics.width=65.83` 也来自这里）；
- `src/text/glyphs.js:23–29` 的 `fontOf()` 把计算出的族字符串原样交给 canvas 光栅；
- `src/text/glyphs.js:242–276` 的 `lineQuads()` 用 `scale = target/measured ≈ 1.02`
  缩放每字步进（248 行），**字形 cell 本身仍是按 canvas 的字体光栅出来的**，
  没有跟着放大；
- 运行时表的 `lines[0].starts` 是 `null`（内核没给 Chrome 的逐字起点），
  于是不能用 `starts` 校正「3 + 空格」这两步，误差按 canvas 的错误步进累积，
  后面的汉字整体左移约 1px。

### 3.5 为什么看板仍然 PASS

| 门 | 为什么看不见 |
| --- | --- |
| 盒/结构 | 容差 3px（`conformance-typora.mjs:36`），`rects 0/10`、`maxDelta 2` 本来就在容差内 |
| paint / blob | `tools/render-golden.mjs:366–397` 把参考图强梯度像素（正是圆角弧所在处）两边都涂白，再 pixelmatch；弧几乎全被涂掉，只剩极少残点（`blob 3`，`paint` 四舍五入为 0） |
| 文字矩形 | `tools/render-golden.mjs:120–136、343–344` 把 `textRects` 两边涂白，数字大小不参与像素比 |
| ink | `ink 0` 只说明整行重心没位移；数字小一圈不改变重心 |
| inkMass | 3.1%，远低于 15% 阈值；且数值上被整行汉字摊薄 |
| 用例局限 | `docs/RENDER-GAPS.md:71` 已写明 paint/blob 门会放过「圆角缺失、字距被压」这类只有边缘在变的缺陷 |

所以 `#93` 的「通过」不能证明这两个症状不存在，它证明的只是布局盒与整行文本落点对了。

## 4. 修复方向（本次不实施）

1. **`border()` 先判有无边框**。进入 1102 行分支前加
   `if (!widths.some((_, i) => solid(i))) return;`；四角 `ring()` 也要按对应边的
   `solid(index)` / `paintWidths[index] > 0` 过滤。没有边框的圆角元素应直接返回，
   而不是走虚线环。改一处即可同时消掉 `.glyph` 四角弧与 `.mark` 的细线圈。
   不要去调 `radiusOf()` 或背景 SDF——它们不是来源。
2. **文字光栅与 DOM 度量同源**。可选：给 canvas 一个能命中同一字面的字体串；
   或把 DOM 探针量出的逐字符 advance / `starts` 传给图集，按字符缩放 cell，
   而不是只缩放步进；`starts` 可用时优先用。只调 `scale` 解决不了数字字形本身偏小。
3. **补门**。现有门对这两类问题都是盲的：
   - 圆角：对「有圆角、零宽边框」的节点做定点比色（角的中间像素），
     不要把强梯度像素涂白后再判；
   - 文字：按字符比较墨迹宽/高（数字与汉字的相对尺寸），而不是只看整行重心与总墨重。
4. **不要改布局内核或游戏 CSS**：#93 的盒本来就是对的；改 `#93` 用例期望值、
   golden 或游戏源码都违反「不改游戏源码、兼容能力放共享层」的约束。

## 5. 验证方式（修复后）

- 弧线：用 `node tools/render-golden.mjs --case grid-row-span --golden out/runtime/grid-row-span.json --text --report <tmp>`
  出图后读 `out/render/grid-row-span/render.png`：
  - `(44,37)` 应从 `71,74,78` 回到参考的 `16,23,34`（±2）；
  - `(42,38)` 应从 `40,44,52` 回到 `15,21,32`；
  - 黑框直边段、卡片圆角边框、`.mark` 红点不得退化。
- 数字：`3` 的墨迹宽度应接近 6px、高度 8px，第一个「条」起点回到 x≈103；
  逐字符墨迹宽/高的新检查项须纳入判定，而不只看 `ink`/`inkMass`。
- 常规门不得退化：判定集保持全绿、运行时表保持 96/97（已知 2px）、
  `page-diff` 至少两个尺寸、`frame-budget` PASS、`viewport-adapt` PASS。
- 浏览器 smoke：水果忍者模式卡的「斩」黑框四角干净，「3 条命」字号与汉字协调。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/grid-row-span/{index.html,style.css}` | 全文 | `.glyph` 零宽边框 + 11px 圆角、`.copy small` 10px 文本 |
| `typora/golden/grid-row-span.json` | 676–864、1214–1414 | Chrome 真盒、`.glyph` 计算样式、`small` 的 starts/advances |
| `typora/out/runtime/grid-row-span.json` | — | 运行时表，`lines[0].starts: null`、整行宽 67.15625 |
| `typora/src/gl/renderer.js` | 83–129 | `INSET_FRAGMENT`，`outer*(1-hole)` 的 0.25 环 |
| `typora/src/gl/renderer.js` | 1072–1202 | `border()`，1102 分支与 1133–1136 无条件四角 `ring()` |
| `typora/src/gl/renderer.js` | 1321–1359 | `insetFill()`，零内缩时孔与外框同半径 |
| `typora/src/text/measure.js` | 157–166 | DOM 探针量宽（67.16px） |
| `typora/src/text/glyphs.js` | 23–29、242–276 | `fontOf()` 与 `lineQuads()` 的 `scale` 口径 |
| `typora/tools/render-golden.mjs` | 120–136、343–344、366–397 | 文本矩形涂白、强梯度边缘涂白：量具盲区 |
| `typora/tools/conformance-typora.mjs` | 36、58–86 | 盒容差 3px 与通过判据 |
| `typora/verify-output/conformance-typora/report.json` | `cases[id=grid-row-span]` | 看板结论：`paint 0`、`blob 3`、`inkMass 0.031` |
| `games/switch-lab/data/report.json` | 2318–2341 | #93 看板数据与用例源码 |
| `games/switch-lab/data/grid-row-span/*.png` | — | 原版 / 适配版 / 差异截图 |
| `docs/RENDER-GAPS.md`（typora） | 69–85 | 「paint 门放过圆角缺失」的已知说明 |

## 7. 非目标

- 不改任何游戏源码、不改 #93 判定用例与 golden、不 bump 总站 gitlink。
- 不把本次分析用的临时探针脚本（`typora/out/debug-*.mjs`、`zoom-*.png`）写进仓库。
- 不反推 Chrome 具体命中了哪个回退字体；本分析的结论是「DOM 与 canvas 度量不同源」，
  落点在适配层，不在字体文件本身。
