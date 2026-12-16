> **当前状态（2026-12-16，S3 转正批）**：探针官 S3 转正 #151 `pseudo-first-line` 与 #152 `fixed-in-transformed`（均已合入修复，单例 PASS：#151 paint 0.00% / 连通块 0px / 墨重 2.7% / 盒 0/2；#152 paint 0.00% / 连通块 0px / 墨重 0.0% / 盒 0/5；`runtime-layout` 两例各 PASS，未复跑全量）。#153 `backdrop-filter-combo` 未转正：U13/U14 已修其两大缺陷（backdrop 采集、margin 穿出），仍剩约 890px 玻璃右缘残差（paint 0.29% / 连通块 890px，原因 `blob`），留在 `conformance/pending/`。已登记 **145** 例，`next = 153`（#150 `clip-path-filter-chain` 待 U4 修复后另行转正；#154 同根并入）。本轮 `npm test` 与基线以 S3 回报为准；完整性能门 27/27 为历史快照；动态门（layout 29/29、render 21/21、input 7/7、touch-scroll 3/3）单独运行。> 新增 #147 `elixir-bar-charge`：皇战圣水条逐格充能进度。首跑红（paint 1.25% / blob 1054px）；配套修了 `compat/src/css/compile.js` 的两个根因（无 `content` 的后继伪元素规则伪造 `content:none` 冲掉前一条、样式表未声明的运行时自定义属性带兜底时被编译期烘焙）、`compat/src/css/transform.js` 把合法 `scaleX(0)` 兜成 1，以及 `tools/golden.mjs` / `tools/runtime-layout.mjs` 对伪元素 transform 矩阵的漏采；单测增至 182 项。
> 本轮把 5 个机制缺口里的 4 个补齐并转正：`grid-auto-fill`（span 起点的网格跨度）、`text-decorations`（GL 装饰线 + text-shadow + stroke）、`opacity-group-transform`（组透明度隔离）、`inline-text-align-element`（block 容器里的裸 inline 元素居中）。`flex-column-text-ink` 复核为 LCD 次像素 AA 的判定口径盲区，留在 `pending/` 作为观察，不登记。
> 另外，判定集读的是 Chrome 展开后的 computedStyle，覆盖不到 authored 网格语法；`test/grid-authored.test.mjs` 与 `test/grid-named-flow.test.mjs` 直接喂 `repeat(auto-fill/auto-fit)`、`grid-template-areas`、`grid-auto-flow`、`justify-self` 等 authored CSS。
> 新增 #131 `font-variant-numeric`：tabular/oldstyle/slashed-zero 与 kerning 开关进判定集。canvas 没有 fontVariantNumeric setter，靠「画布元素挂进文档 + 元素样式 + 重设 ctx.font」让 Skia 真整形（脱离画布恒为比例宽）；判定真值表的逐字符步进按 variant 分键，同一串文本在不同 variant 下不再互相覆盖。
> 新增 #132 `text-fill-color`：`-webkit-text-fill-color` 覆盖 `color`、透明 fill 只剩描边进判定集（`background-clip:text` 时该属性不压过遮罩白）。
> 新增 #133 `text-clip`：纯色与渐变 `background-clip:text` 进判定集。两个连带修复：遮罩字形不再用白色光栅而取背景色（纯色直用、渐变取色标平均），且 clip 着色器对 mask 做 `pow(·, 2.2)`——canvas 字形 alpha 是 gamma 膨胀值（实测 ≈ 线性覆盖率^0.46），Chrome clip:text 走线性覆盖；墨重从 ×1.19 降到 ×1.045。
> 新增 #134 `opacity-group-clip-first`（测试先行，先红）：`overflow:hidden` 祖先 + 祖先透明度组切换次序——opacity 1 的卡直画，`.42` 组内首元素在新组 FBO 的空模板上被 `EQUAL` 测试全灭（背景/边框缺失、子文字正常），组内后续元素正常；判据 paint 5.21% / 连通块 55093px（`paint+blob+ink-mass`），盒与墨迹位移零差。根因与修复方向见 `docs/分析报告/#104 opacity-group-first-box-clip 菜单第二关背景边框缺失根因分析.md`；修复 `renderer.draw` 的裁剪链重放守卫后本例应转绿。
> 新增 #135 `has-selector` 与 #136 `container-query`：后者同时覆盖 container-type 尺寸 containment（auto 高为 0）。
> 新增 #137 `multicol`：两栏文本与三列块子盒平衡分发；顺带修 golden 行生成（同行双列矩形不再按行顶吞并、行序改阅读序）。
> 修复 #104/#128/#132 三份分析报告：#134 转绿（133/133）；#128 判定路径改走节点组链 + 组目标 MSAA；#132 kernLike 判定含空格/看中位数且高度不缩放；pixel-probes 新增 6 条定点断言（69/69）。
> 新增 #138 `anonymous-inline-block`（pending 转正）、#139 `mask`（判定路径补 mask 组链）、#140 `table-spans`（border-spacing/collapse、fixed 列宽、colspan/rowspan、caption）。
> 新增 #143 `glyph-mixed-tint`；#144 `line-height-edge-probe` 与 #145 `mixed-font-linebox` 从 pending 转正（运行时布局与出图均通过），配套修复 `line-height:0`、`line-height:normal` 的主字体 strut、混排行内盒/空格行高与 `<br>` 基线；`flex-column-text-ink` 仍留在 pending 作为 LCD 次像素 AA 观察。
> 新增 #146 `flex-button-zfill`：负 z-index 填充伪元素必须落在本元素背景之后、自身文字/内联内容之前；`src/page/scene.js` 与 `src/render-golden.js` 都把这类元素的文字拆成独立文字趟，kernel `<button>` 的垂直居中兜底不再覆盖 flex/inline-flex 布局。顺带修 `compat` 的 `innerHTML` 片段解析：void 标签（`img`/`br` 等）与嵌套标签此前会被后一个关闭标签吞掉（`<img src><i>` 变成带 img 属性的 `<I>`），皇战标题页卡组预览图标因此缺失。
> 新增 #149 `line-clamp-full-ellipsis`（探针官 E1）：宽 180px / 24px、`-webkit-line-clamp: 2` 且末行排满——Chrome 先丢掉末行最后一字再补 `…`。渲染路径 `src/text/glyphs.js` 的 `fit()` 已实现「最长前缀 + …」截断，本例单例 PASS（paint 0.00% / 连通块 0px / 墨重 4.4% / 盒 0/9）；原先「还没做」里的 line-clamp 条目已过时并移除。
> 新增 #148 `float-inline-wrap`（原 `conformance/pending/float-inline-wrap` 转正，布局官 2026-12-16）：左 float 140×140 + margin-right/bottom 16 旁的 24px/32px 文本行盒按行避让（前 5 行 x=172 / 宽 312，第 6 行恢复整宽 480，段落高 224、色条 y=240）；内核 `layout-kernel/src/layout.rs` 增加 float exclusion 行盒避让并重建 wasm；`conformance-typora --only=float-inline-wrap,float-wrap` 2/2 PASS（#148 paint 0.00% / 连通块 0px / 墨重 3.9% / 盒 0/5；#33 无回归）。
>

# 机制判定集（conformance suite）

一个用例 = 一页纯 HTML/CSS，只考**一个机制**。runner 把每页在真 Chrome 与 typora
内核下各跑一遍，逐例给出像素差、矩形偏差、文本与结构差异——把「像不像」拆成可归因的机制分数。

## 运行

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools/reference.mjs --all                              # 原版 Chrome 生成参考图（本地产物）
node tools/runtime-layout.mjs --all --emit-dir out/runtime  # 真字体/真度量的运行时表
node tools/conformance-typora.mjs                           # 判定集结论（paint + 盒 + 墨迹）
```

参考图只由原版 Chrome 生成（`reference.mjs`），任何实现都不能自己产出期望值。
参考页取 `conformance/cases/<id>/index.html`，参考图落在
`verify-output/conformance/<id>/reference.png`，结论在
`verify-output/conformance-typora/report.json`。

## 编号

`conformance/cases.json` 是编号表：**一例一号，列表一律按编号排**（这份表格、看板、runner 输出都一样）。
编号只追加、不重排——删掉某例时留空号，后面不会跳号；新用例在末尾追加
`{ "number": next, "id": …, "added": … }` 并把 `next` 加一。
用例可以在登记表里加 `"clicks": [[x, y], …]`，runner 会把它们转成 `--click` 交给对拍脚本（原版与适配版各点一遍）。没有登记的用例目录会让判定集直接报错退出（`这些用例没有编号，先在 conformance/cases.json 里登记（next = 117）`），
所以「加了什么」在列表里立刻可见。

## 两个像素列

表格里的 `paint` 与 `glyph` 是两个问题：`glyph` 是整帧像素差，`paint` 是把参考页
逐行字形盒盖掉之后的像素差。canvas `fillText` 与 DOM 文本由不同栅格器绘制，逐像素
相同是不可能的，所以判定只看 `paint`——字形由矩形与文本内容比对负责。文本密集的
用例（`text-mechanics`、`line-height-normal`、`transform-units`）`paint` 为 `0.00%`。

### 为什么 `glyph` 永远差一点（2026-12 实测，不是能拧的参数）

同一行 14px 白字（`#fff`，避免字色本身的通道差干扰），DOM 与 canvas `fillText`
画在同一张图、同一个原点，量「着墨像素」与「实心像素（亮度 > 215）」：

| 渲染 | 着墨像素 | 实心像素 | 实心占比 |
| --- | --- | --- | --- |
| DOM（原版） | 158 | 103 | 65.2% |
| canvas `fillText` | 205 | 105 | 51.2% |
| DOM · Chrome 加 `--disable-lcd-text` | 205 | 105 | 51.2% |

最后一行是关键：**把 LCD 抗锯齿关掉，DOM 文本就变得和 canvas 逐像素同类**（着墨
205、实心 105，与 canvas 完全一致）。所以差别只有一个来源——DPR 1 下 Chromium 给
DOM 文本开次像素（LCD）抗锯齿，横向按子像素采样，竖笔画能整格填满；canvas 2D 只有
灰阶 AA，同一笔画被摊到相邻两列，于是我们的字看起来发虚、墨量多 9%、左右各溢出 1px，
而**字形盒与基线是对的**（`dom-runtime` `rects` 0/8 命中、maxΔ 0.5）。切到 DPR 2
再量，实心占比 52.6%（DOM）对 47.4%（canvas）、墨量只差 2.4%，差距基本消失——这正是
真机（DPR 2–3）上看不出差别的原因。

基线要落到像素网格（`Math.floor(baselineY)`）。DOM 布局保留小数基线，但它的 LCD 抗锯齿让笔画留在
同一像素行内；canvas 在 279.5 上填字会摊到两行，视觉上整整低 1px。`pseudo-content` 里 13px/20px
那行（半行距正好 .5）量到重心 274.62 对参考 273.58，floor 之后是 273.62；全套 glyph 跟着下降
（`text-mechanics` 0.86% → 0.24% 以下，水果忍者 1.44% → 1.33%）。

canvas 没有开关能要求 LCD AA：`textRendering` 的 `geometricPrecision` /
`optimizeLegibility` 只影响 hinting 与 GSUB，不改抗锯齿；`ctx.textRendering` 回
`auto`、基线取整都试过，墨迹零变化。**所以 `glyph` 只作参考，判定只看 `paint`**。
真要压这张表，只能在 1x 下模拟次像素（每帧所有文本按子像素超采样），不值得。

## 历史成绩（60 例阶段 · 55 PASS + 5 已知残差；当前以 116/116 为准）

| # | 用例 | 结论 | 归因 |
| --- | --- | --- | --- |
| 1 | `absolute-inset` | PASS | 四边 inset、margin 定位、auto 尺寸 |
| 2 | `box-sizing` | PASS | content-box 默认值、border-box 声明、内边距与边框补偿 |
| 3 | `flex-shrink` | PASS | 默认 shrink 1，按 scaled shrink factor 分配负自由空间 |
| 4 | `grid-tracks` | PASS | `auto` 轨道与 `minmax(0,1fr)` 分配 |
| 5 | `inline-boxes` | PASS | 带边框内联盒的基线按内容区对齐；边框与内边距**不撑高行盒**（CSS 2.1 10.8），把一个 20px 段落算成 21.5px 会让后面整段下移；`vertical-align: middle` 对普通 `span` 也生效（按整条内联盒居中）；残差 maxΔ 1.5px 来自 `middle` 盒 0.5px 与 p2 的行高（Chrome 25.48，我们 24） |
| 6 | `min-max-clamp` | PASS | `min()`/`clamp()`/`calc()` 与 vw、百分比混算 |
| 7 | `percentage-height` | PASS | 百分比高度相对包含块高度，indefinite 时按 auto；相邻块外边距合并 |
| 8 | `radius-shadow` | PASS | `50%` 圆角、椭圆角、多层阴影与扩散 |
| 9 | `inline-baseline` | PASS | `vertical-align: middle/top` 的原子内联盒，大小字号混排行盒 |
| 10 | `text-indent` | PASS | 首行缩进：em 相对字号、百分比相对包含块，只作用于第一行 |
| 11 | `text-mechanics` | PASS | 缩进 + 截断 + 内联对齐的组合回归 |
| 12 | `text-overflow` | PASS | `nowrap` + `overflow: hidden` 的裁剪 |
| 13 | `overflow-clip` | PASS | `overflow: hidden` 裁掉超出的子盒与渐变 |
| 14 | `z-index` | PASS | 同一层叠上下文内先分绘制阶段（负 z → 普通流 → 定位且 z-index:auto → 正 z），同阶段再按 z-index 与文档顺序 |
| 15 | `background-layers` | PASS | 多层渐变叠加、颜色在前的 `background` 简写 |
| 16 | `border-sides` | PASS | 各边不同宽度/颜色、不对称圆角、dashed 分割线 |
| 17 | `transform-bounds` | PASS | `rotate`/`scale`/`skewX` 的绘制与包围盒 |
| 18 | `flex-wrap-rows` | PASS | 换行 flex 的行高用**交叉轴** gap（`gap: 5px 10px` 里是 5），只有断行才用主轴 gap；按钮按 UA 的 `padding: 1px 6px` + `box-sizing: border-box` 算内容宽——缺内边距时 48px 按钮的内容宽多 12px，「音效：开」就挤回一行 |
| 19 | `inline-flex-trim` | PASS | 匿名 flex item 去掉文本两端的空白（带字距的 inline-flex 曾因此宽 7.7px），并且**自己走一遍行内布局**拿到行片段与基线：没有片段时绘制端按 item 宽度重新折行（189.2px 的 eyebrow 断成两行），还把盒顶当成 alphabetic 基线，整行高 9px |
| 20 | `line-height-normal` | PASS | `normal` 取该行**实际用到**的字体的 strut（CJK 走回退字体：10px 等宽行是 14px，不是 11px） |
| 21 | `transform-units` | PASS | transform 里的 em/rem/%/vw：`translateY(.05em)` 按元素字号解析，单参 `translateY` 不再被丢掉 |
| 22 | `whitespace-align` | PASS | `white-space: pre/pre-wrap` 保留原始空白与换行，多行分片对齐 |
| 23 | `webgl-context` | PASS | 2D 宿主里的真 WebGL2：`instanceof` 判定、canvas 源纹理上传、`dFdx` 的 GLSL300 着色器、绘制缓冲可合成 |
| 24 | `background-sizing` | PASS | 每层各自的 `background-size`/`position`/`repeat`：20px 平铺圆点、8px 底线、`cover` 与百分比双轴 |
| 25 | `dom-runtime` | PASS | 运行时建出的节点照样走级联：`innerHTML`/`insertAdjacent*`/`replaceWith`，图标 `color`、30px 渐变标题（`background-clip: text` 受元素盒裁剪，渐变也按元素背景框铺——四个字只看到 760px 渐变最左的一小段，所以是纯青色）、`color-mix` 按钮底色 |
| 26 | `aspect-ratio` | PASS | 只给一侧尺寸时按比例推另一侧；`16 / 9` 曾被子或字符串化当成数字 16（160 宽算出 10 高）；content-box 与 border-box 的比例基准 |
| 27 | `background-clip` | PASS | 背景的绘制区域按 border/padding/content box 收边，背景色与背景图一起受影响 |
| 28 | `box-shadow-inset` | PASS | `inset` 层按「外框与内缩框之间的环带」画，模糊交给 `ctx.filter`；内侧圆角取 `max(0, R − spread)`（10px 圆角配 40px 扩散留直角），画环带时不能继承外阴影的模糊（否则软边投进洞里） |
| 29 | `canvas2d-draw` | PASS | 线性/径向渐变、状态栈与 `rotate`、圆弧与贝塞尔、`globalAlpha`、`multiply` 合成；画布缓冲按**内容盒**合成（带 1px 边框时不能拉伸到边框盒） |
| 30 | `css-vars` | PASS | 多次声明的自定义属性不再烘焙，随规则记录并在运行时按元素解析（含继承、`attr` 段与 `transform` 里的 var）；子元素覆盖 `--accent` 只影响自己 |
| 31 | `dom-semantics` | PASS | `children` 只返回元素、`childNodes` 含文本，内部遍历走 `_children`：8 条语义断言全中（矩形 0/10） |
| 32 | `flex-alignment` | PASS | `justify-content: space-between/center`、`align-self`、`order: -1`（曾按文档顺序排）、`flex-direction: column` 的 `flex-end`、`gap` |
| 33 | `float-wrap` | PASS | 浮动盒沿当前行左/右堆叠、不推进块游标，`clear` 把后续块推到浮动底部之下 |
| 34 | `gradient-kinds` | PASS | 条纹渐变按周期展开停靠点；径向渐变补上 corner 尺寸的 √2 系数（原来渐隐提前 41% 结束在盒内）；**停靠点按预乘 sRGB 插值**——CSS 里 `到 transparent` 是颜色不变、只掉 alpha，canvas 按通道插值会混向黑，光晕中段因此只有 0.18 而不是 0.45（整例 1.41% → 0.00%） |
| 35 | `grid-placement` | PASS | `grid-column: 1 / span 2`、`grid-row` 跨行、`grid-column-start`/`grid-row-start` 定点，显式项先落位、其余按文档顺序填充 |
| 36 | `line-clamp` | PASS | 布局按容器样式截断行盒（盒子高 40 而不是 60），末行的文本尾部真的补上 `…`：Chrome 不删字符、把点画到内容边之外，参考页第 2 行 222–231 的墨迹现在逐像素一致 |
| 37 | `list-markers` | PASS | `disc` 直径 0.35em、圆心在内容边左侧 `0.527em + 7.41px`、在行盒中线上抬 0.0433em（10/13/20/40/80/150px 六个字号实测，按亮度加权重心校到 0.04px）；行盒顶取**内容盒**而不是边框盒（`li { padding: 2px 0 }` 曾让 150px 圆点高 1px），`listStyleType` 走继承 |
| 38 | `margin-collapse` | PASS | 三种合并都实现：相邻兄弟取最大值、父盒末尾下外边距不撑高、首个子元素上外边距穿出（根、定位与浮动盒例外）；矩形 0/8 |
| 39 | `pseudo-content` | PASS | `::before` / `::after` 在布局前物化成宿主的真实子盒：绝对定位的装饰条与圆点、`content: ""` 的空盒、字符串与 `attr()` 内容、内联元素的左右外边距、`textContent` 不含生成内容 |
| 40 | `storage-api` | PASS | Web Storage 的字符串语义：缺 key 返回 null、写入按字符串存、`length`/`key()` 跟随增删、`clear`、两个 storage 互不干扰 |
| 41 | `table-layout` | PASS | `display: table / table-row / table-cell`：列宽按各列内容的 max-content 取最大值，声明宽度按比例分摊，同一行的单元格等高（矩形 11/11）；背景绘制边按设备像素取整——参考页 129 处是硬边，按 129.4 直接填会多出一列混色像素 |
| 42 | `text-align-kinds` | PASS | `left`/`center`/`right` 的对齐基准点，以及 `direction: rtl` 下 `text-align: start` 落到右边 |
| 43 | `visibility-display` | PASS | `visibility: hidden` 保留几何（曾被当成不占位直接塌掉）、`display: none` 移出布局、`opacity: 0` 照旧占位 |
| 44 | `table-cell-align` | PASS | 单元格的 `vertical-align: top/middle/bottom`，以及默认的 baseline 对齐（矮格内容下沉到同排基线）；`display: table` 直接挂块子元素时逐个成匿名行、保留自身宽度 |
| 45 | `media-query` | PASS | `@media` 在编译期按 `--viewport` 求值：`min-width: 600px` 命中、`max-width: 500px` 不命中、`orientation: landscape and min-width` 组合命中 |
| 46 | `paint-order` | PASS | 定位盒（`position: relative`、`z-index: auto`）画在普通流盒之后：200×140 的重叠区（5.8%）不会被后面的蓝块盖住；把阶段判断退化回「只按 z-index」时这一例会判 5.83% 失败 |
| 47 | `canvas-image` | PASS | 位图相关的绘制面：`drawImage` 的最近邻/双线性放大、`createPattern` 平铺、`globalCompositeOperation`（multiply / destination-out / source-atop）、`clip` 与状态栈、阴影偏移模糊、`setLineDash` + `lineDashOffset`、`measureText` 定宽 |
| 48 | `dom-api` | PASS | DOM 接口语义八条：`classList`（add/remove/强制 toggle/replace/length）、`dataset` 与 `data-*` 双向、属性枚举与 `toggleAttribute`、`textContent` 不解析 HTML、`innerHTML` 解析、`insertBefore`/`removeChild`/`insertAdjacentHTML` 顺序、`cloneNode(true)` 深拷贝 + 属性选择器命中 |
| 49 | `event-dispatch` | PASS | 事件语义八条：`new MouseEvent` 的 clientX/Y 与 target、冒泡顺序 leaf→host→stage 与 currentTarget 逐层、`stopPropagation` 只断冒泡、`preventDefault` 让 `dispatchEvent` 返回 false 并置 `defaultPrevented`、`{ once: true }` 只触发一次、`removeEventListener`、非冒泡不上浮、`CustomEvent.detail` |
| 50 | `canvas-pixels` | PASS | 像素级接口：`getImageData` 读回（通道顺序与 alpha）、`putImageData` 平移写回、`createImageData` 逐像素写入、`toDataURL` 前缀、`new ImageData` 构造 |
| 51 | `image-object-fit` | PASS | `<img>` 加载与 `object-fit`：源图用 `toDataURL` 现场生成，两侧同字节；`naturalWidth/Height`、`complete`、fill/contain/cover 三种适配。残差 1.31% 来自 DOM 与 canvas 的图像重采样（与字形 AA 同类） |
| 52 | `raf-timing` | PASS | 帧循环：三个 rAF 的注册顺序、`cancelAnimationFrame` 不再触发、回调里再排一帧落到下一帧、时间戳是数字、id 是数字 |
| 53 | `block-auto-height` | 已知残差 | 块级 auto 高度：容器里同时有替换元素（canvas）与跨行 flex 时，测量高度按 3 行算（754.4），实际排好 354——子节点位置正确，只有容器盒子多 400.4 |
| 54 | `flex-in-grid` | PASS | **组合**：grid `repeat(3, 1fr)` 轨道里放 flex 卡（`flex: none` 圆点 + `flex: 1; min-width: 0` 可换行文字）。曾因 `flex: none` 被当成可收缩、圆点压成 0 宽而判差 |
| 55 | `absolute-in-flex` | PASS | **组合**：flex 容器里的绝对定位子节点不参与主轴分配、`justify-content: space-between` 不被挤歪、定位基准是 padding box（`right: -6px` 溢出） |
| 56 | `canvas-in-frame` | 已知残差 | **组合**：画布放进「变换 + 圆角 + overflow:hidden + 边框」的框。参考的 canvas client rect 含祖先变换（125.29×88.18），我们只报 120×80；像素差 1.73% 全在画布区域 |
| 57 | `table-cell-flex` | 已知残差 | **组合**：表格单元格里放 flex 行。列宽要取单元格内容的 max-content（参考 291px 不换行），我们按可换行算成 86px，整表列宽跟着错（maxΔ 204.8） |
| 58 | `ui-controls` | PASS | **UI 控件**：按钮（主/次/幽灵/禁用）、开关（`is-on` + 圆点位移）、标签页（`is-active`）、进度条 62%、`appearance: none` 的复选框（`:checked` 着色）、角标。状态语义另画格子：`checked` 属性与反射、`disabled`、`is-on`/`is-active` 类、进度条宽度 |
| 59 | `ui-animation` | 已知残差 | **UI 动画**：`@keyframes` + `animation-play-state: paused` + 负 delay 钉在 0.5s。声明（name/play-state/delay）两侧一致，但帧没有应用：参考 pulse 缩到 28×28、slide 位移 60px，我们保持基态（40×40、0） |
| 60 | `ui-interactive` | 已知残差 | **交互**：判定集按 `cases.json` 的 `clicks` 真点四个按钮（切换类 / `:hover` / `:focus` / disabled 无反应）。hover 生效但点击没送达，5.64% |

绘制阶段是 `pseudo-content` 逼出来的：`.badge` 是 `position: relative`、`z-index: auto`，Chrome 把它排在
整块普通流内容之后，它的绝对定位 `::before` 才盖住后面那段文字里被压住的笔画像。只按 z-index 排序时
两者按文档顺序画，白色的「星标」就透在橘色方块上了（重叠区纯方块像素 296 对 296，修前是 189 个像素的差）。

阶段判断只作用于**同一个父节点的子盒**：绝对定位盒如果挂在一个 `position: static` 的祖先下，仍然是那颗
子树的成员，排在它后面的兄弟会把整棵子树盖住。CSS 会把这类盒提升到最近的层叠上下文再画，这一版没有实现；
`paint-order` 用例覆盖的是 `position: relative` 包裹层（语料里最常见的形态）。

另外记三条已生效但不单独设用例的机制：**行盒度量取整**（Chrome 的字体上沿是整像素、行基线 ascent 向下取整：13px/20px 的行是 ascent 15 而不是 15.5，差的那半分给 descent；`font` 简写省略行高时把 `line-height` 重置为 `normal`）、**UA 默认样式**（`p`/`h1..h6`/`ul` 的 margin 与列表缩进、
`b/strong/th` 与标题的 `font-weight: 700`、`button/input` 的 `padding: 1px 6px` + `box-sizing: border-box` +
标签居中，作者样式优先）和**多行文本分片**（按行 box 切分，之前整段并成一个分片会被画成一行）。

### 非 CSS 机制怎么判（断言画成格子）

CSS 用例靠几何和像素直接说话，DOM/事件这类接口没有「形状」可比，所以这三例用同一个
套路：**脚本把每条断言的结果画成一格**——通过 `#2fbf71`、不通过 `#e04343`。参考页与
适配版跑同一份脚本，任一接口语义不同，那一格就变色，像素差就是判定。

格子刻意做成 80×160（12800 像素 = 视口的 2.7%）：**一条断言失败就超过 2% 阈值**。
60×60 的格子只占 0.75%，一格错会被判定集放过（试过）。

破坏验证（把 `dispatchEvent` 的冒泡判断改成恒真）：`event-dispatch` 立刻判 2.56% FAIL；
恢复后回到 0.00%。`dom-api` 同理——`cloneNode` 没实现时它会以 `script` 失败并露出 10 个
只有参考页才有的节点。

这三例逼出了三处适配缺口，都已补上：`cloneNode(deep)`（属性、class、内联样式一起拷）、
**按类型的事件构造器**（原来 `MouseEvent`/`PointerEvent`/`KeyboardEvent` 全指向
`CustomEvent`，`new MouseEvent('click', { clientX: 12 })` 丢掉 clientX/clientY，合成点击
落在 (0,0)）、**事件派发语义**（target 固定、currentTarget 逐层、`stopPropagation` 截断、
`preventDefault` 影响返回值、`{ once: true }`、`bubbles` 默认 false）。

### 已知残差：5 条

`conformance/known-failures.json` 里挂着 5 条：`block-auto-height`、`canvas-in-frame`、`table-cell-flex`、`ui-animation`、`ui-interactive`。
块容器里 **替换元素（canvas）+ 跨行 flex** 同时存在时，容器的测量高度按「3 行」算（754.4），
实际排好只有 354——子节点位置正确，只有容器盒子多 400.4。`paint` 0.00%，仅 `rects` 命中，
说明错在「块级 auto 高度取的是测量值而不是排好的高度」。这一轮新发现的，尚未修。

其余 52 例全部通过（阈值 2%、容差 3px）。
本轮之前挂着的 11 条残差是这样收掉的——伪元素、字形基线与绘制阶段在上一轮，
背景裁切、内阴影、列表标记、径向与条纹渐变、行数截断、`children` 语义、`float`/`clear`、
边距合并、元素级自定义属性在这一轮。

还没做、但已知会影响真实页面的：

- `colspan`/`rowspan`、`border-collapse`、`table-layout: fixed`、`caption`；
- 静态父级里的绝对定位盒不会被提升到最近的层叠上下文（见绘制阶段边界）；
- `::marker`、`::placeholder`、`::first-line` 这类改写内容的伪元素；
- `direction: rtl` 只翻转行盒对齐，不做 bidi 重排（英文与数字夹在 RTL 文本里的顺序）；
- 列表标记只校准了 `disc` 的圆心与直径，`decimal` 仍按 0.4em 右对齐的旧锚点，且没有用例覆盖。

### 通过 ≠ 正确（第二轮人工点验收回的 7 条）

`paint` 把字形盒盖掉、矩形只比元素盒，于是「盒子对、内容错」的差异它完全看不见。这一轮
用户肉眼点验出 7 处全绿但渲染不对的地方，全靠**墨迹测量**（逐行/逐列扫描、连通区段、
同区域着墨像素计数）定位：

| 现象 | 真实原因 |
| --- | --- |
| 「开」没换到第二行 | UA 的 `button { padding: 1px 6px; box-sizing: border-box }` 缺失，内容宽多 12px |
| inline-flex 排版错 | 匿名 flex item 的文本没有行片段：绘制端按 item 宽度重新折行，并把盒顶当 alphabetic 基线，整行高 9px |
| 少三个点 | `-webkit-line-clamp` 只截了行盒，末行没有真的补 `…` |
| `×3` 不粗 | `b/strong` 的 UA `font-weight: bolder` 缺失（Chrome 计算值 700） |
| 圆点差 1px | 行盒顶要取内容盒（`li { padding: 2px 0 }`），圆心规律是 `0.532em + 7.2px` |
| 分界线偏移 | 背景绘制边要按设备像素取整：Chrome 画到 129，按 129.4 填会多一列混色 |
| RTL 反向错 | `text-align: start/end` 没有按 `direction` 解析 |

这 7 例的 `paint` 当时都 ≤ 0.01%，是 `glyph`（0.02%–0.16%）和墨迹剖面暴露的问题。所以纪律
补一条：**涉及文字位置、颜色、遮挡的差异，一律用墨迹测量验收，不能只看判定数字**。

为什么数字会这么盲：像素差用 `pixelmatch({ threshold: 0.12, diffMask: true })`，它把**抗锯齿
像素排除在差异之外**（`includeAA` 默认 false），而 `--tolerance 3` 只作用于矩形比较。于是
**半像素的错位在 `paint` 和 `glyph` 里都是 0**：`table-layout` 的列分界线原来落在 129.4，多出
一列混色像素，判定从头到尾都是 0.00%——只有列扫描（`y=40` 沿 x 找颜色突变点）能看见。

### 新用例必须「有牙齿」（本轮踩到的坑）

判定阈值是 2%：缺口造成的差异面积必须显著超过它，否则用例会**假通过**。本轮先写的五例
就栽在这里——`pseudo-content` 的伪元素一个都没画，面积只有 0.16%；`list-markers` 的圆点全缺，
0.01%；`box-shadow-inset` 的 `inset` 层没画，0.24%；`background-clip` 的 content-box 没生效，1.12%；
`css-vars` 的子元素覆盖没生效，0.90%。五例全 PASS，是逐张看截图才发现的。

写法：把要考的那部分**放大到足够面积**。伪元素做成 120×240 的条、内阴影用 40px 扩散画成实心内框、
列表字号拉到 150px、卡片做到 400×160。改完这五例分别是 7.81% / 2.65% / 6.89% / 4.37% / 16.24%，
缺口立刻显形。**加新用例时先确认「故意弄坏它」能被判出来，再收进判定集**。

表里每个数字都能在 `verify-output/conformance/<id>/report.json` 的 `rects.worst` 里找到对应节点路径。
## 新增用例

```text
conformance/cases/<id>/
├─ index.html   # 必须含 <link rel="stylesheet" href="style.css"> 与一个 <script src>（编译器要求）
├─ style.css    # 只写考这一个机制需要的规则，不要外部字体/图片/动画
└─ case.js      # 可为空，用来满足「站点有脚本」的约定
```

## 语料层面（2026-12 实测）

把此前没进过链路的 `sheep-sheep`、`random-dice` 拉进来之后，暴露的是**引擎能力缺口**而不是用例问题：

| 游戏 | 当时的现象 | 缺什么 |
| --- | --- | --- |
| `random-dice` | Vite SPA，`compiled.json` 只有 10 个节点，整页空白 | 页面 DOM 全部由 JS 生成，需要「运行时创建的节点也走编译期层叠」 |
| `sheep-sheep` | 关卡卡片是 `innerHTML` 生成的：`node.style.display` 为空、`getComputedStyle` 却是 `block`，卡片高 40 而参考 98 | 同上；另外它是第 6 款 three.js 游戏，还需要 WebGL 宿主 |

第一次是在「创建节点处补一次应用」上试的：两款 2D 对拍毫无变化（3.71% / 2.59%），`sheep-sheep` 反而从 17.7% 恶化到 91%（maxDelta 987），已整体回退。真正的原因记在这里：**布局读的是 `node.style`（编译期层叠的扁平结果），而 `getComputedStyle` 走另一条路径**，两者对动态节点必然不一致。

现在按那条结论落地了：布局、背景、边框、滤镜、文字排版一律读 `layoutStyleOf(node)`（计算样式），painter 不再碰扁平袋。当前残差（`tools/verify-game.mjs`，阈值 6%）：

| 游戏 | paint | glyph | rects |
| --- | --- | --- | --- |
| `fruit-ninja` | 0.34% | 0.77% | 0/56，maxΔ 0.02 |
| `brick-breaker` | 0.14% | 0.87% | 0/69，maxΔ 0.99 |
| `random-dice` | 0.52% | 2.72% | 每次跑都不同（9/49、maxΔ 33.1 是其中一次）：3 个 `.floater.dmg` 浮动数字是随机数值 + 动画相位；稳定的只有导航按钮标签 8px、旋转圆点 `i.b`/`i.e` 2.4px |
| `sheep-sheep` | 0.69% | 2.39% | 3/41，maxΔ 7.5：内联 `b` 7.5px、`kbd` 1.3px、卡片 1.2px |

一条踩过的坑也记在这儿：painter 一度把 `textStyleOf` 改成直接返回节点缓存的 `_computed`，而 `paintTextChild` 会往这个对象上写 `paddingLeft = 0` 之类——绘制于是擦掉了 `.screen { padding: 24px }`，下一帧布局整页跑到原点（`fruit-ninja` 51 处、maxΔ 48）。**计算样式是只读的**：要去掉内边距就传 `insetByPadding: false`，绝不就地改。

约定：视口 800×600 下布局确定、无随机、无动画（否则对拍数字会抖）。用例应尽量小，
一个失败只指向一个机制；跨机制的组合放在总站的真实游戏里对拍（`tools/verify-game.mjs`）。
