# 布局内核（Rust）

> **当前状态（2026-12-16）**：内核已接浏览器/微信小游戏；最新完整门 `full-2026-12-15T15-27-54-565Z.json` **26/26（608.6s）**，runtime layout **136/136**、conformance **136/136**、pixel probes **69/69**。生产路径为 WASM 持久 session + JSON delta（整树/局部 scope/隐藏后代裁剪）；当前内核 `layout-kernel/dist/layout_kernel.wasm` 的 SHA-256 为 `47669540df82725256b843ff1fbeca2575c44ef0374494cc882ff956aafe0847`（544,419 B），微信集合 `layout_kernel.wasm.br` 解压后与此一致。
>
> 性能相关已落地：session 改确定性 preorder `Vec<Node>`、文本/样式原位 upsert、reset preorder 接管；`Engine` 借用请求树、`style_of`/`inline_of`/`text_of` 借用；Engine 样式热字段、StyleText、StyleLengths、CachedLength 系数与 lineHeight 预分类；JS 侧局部子树布局、隐藏后代请求裁剪、`layoutPlan` 源集合。微信真机下文本 DOM 探针关闭（`domProbes:false`），浏览器判定不受影响。
>
> 仍未完成：changed-only 输出与 JS 增量 apply、输出缓冲复用、session 释放/内存、out-of-flow clean 子树复用；首屏/切屏仍有 JS build 与文本测量成本。惰性 session path→index 在真实 delta 上实测无收益，已回退。
>
> 以下至文末是 2026-12-08–13 的迁移/正确性记录；其中“未做”“下一增量”等表述描述当时状态，不代表当前实现。当前口径以本节、`README.md` 与 `PERFORMANCE.md` 为准。

`layout-kernel/` 是 T3 的布局内核：Rust 写、原生二进制、stdin/stdout 走 JSON。
浏览器里的 WASM 打包留到 T4 接线，现在先把「算得对不对」这条回路跑通。

## 当前生产协议（2026-12-16）

- 内核源码在 `layout-kernel/src/`，浏览器/微信通过 `wasm32-unknown-unknown` 模块加载；JS 侧在 `src/layout/rust-backend.js` 维护 root/local scope。
- 首次或需要重置的 scope 发完整骨架；后续发签名变化的节点（JSON delta），内核按 parent/path 合并并在 session 中重排；同一会话内响应盒传回 JS。
- 隐藏 `display:none` 后代在增量请求中不发送（保留隐藏根）；局部子树布局可在固定/绝对定位 scope 内合成局部根，核对旧盒不一致时回退外围 scope。
- 错误/异常响应时 JS 清理 session 并退回无状态全量，保证不回传坏状态。
- 当前限制：输出仍是 scope 内完整结果（非 changed-only）；局部 out-of-flow clean 子树复用、session 生命周期/内存预算未做。

## 契约（历史原型，2026-12-08）

- 请求：`{ viewport, nodes: [{ path, parent, tag, text, style }] }`，样式是 Chrome 的计算样式原始字符串，
  **一个坐标都不给**。
- 结果：`{ version: 0, engine: "typora-layout-rust", nodes: [{ path, rect, content }] }`。
- 判定：`node tools/layout-rust.mjs --all` → `tools/verify-boxes.mjs --skip-pseudo --layout-only --use-layout`，
  比**未变换的布局盒**（`golden.nodes[].layout`），容差 0.5px。用视觉 `rect` 判会把 transform 用例判成永远不过。
- 逐节点查差：`node tools/layout-diff.mjs --case <id>`，直接打出 want/got 与关键样式。

## 已落地机制

1. 盒模型：`box-sizing`、内边距、边框（`borderTopWidth` 这类带 `Width` 的键）、`min/max` 夹取。
2. **外边距穿透**：自身没有上边框/内边距/文本时，首个子盒的顶边距塌到外面（`body` 的 y=16 就是这条）。
3. 相邻外边距合并（正取大、负取小再相加）与底边距外溢。
4. 绝对定位：containing block 是最近定位祖先的 **padding box**，支持 left/right/top/bottom 与宽高组合。
5. `display:none` 产出 0 盒，免得判定把「没产出」算成「缺节点」。
6. **flex**：row/column、nowrap/wrap、justify 五档、align（stretch/center/flex-start/flex-end）、
   gap（row/column）、order、grow/shrink/basis；交叉轴 auto 尺寸先量一次内容再定。

踩过的两个坑（都在 flex 里）：

- `"nowrap".contains("wrap")` 恒为真 —— wrap 判定不能用子串。
- Chrome 把 `justify-content: flex-end` 的计算值序列化成 **`flow-end`**（走 box-alignment 词表），
  不归一化就永远匹配不上，整行往错的方向偏。

## 历史分数（62 例阶段）

最新（T4c 收尾）：**盒 62/62、行盒 62/62（187 行）、wasm 62/62、黄金像素 62/62**；
运行时回路 60/62、运行时出图 57/62（平均 paint 0.018%）；级联路径 26/62、出图 16/61
（受兼容层 CSS 保真上限约束，paused）。黄金判定集没有 known-failures 文件，
所以「全绿」就是四条口径全 62/62。

下面是本文件早期（盒判定只覆盖 60 例时）的记录，数字与剩余项都已过时，留作轨迹：

`node tools/layout-rust.mjs --all`：**40/60** 用例盒全对（容差 0.5px，未变换布局盒）。
轨迹 0 → 24（块流+穿透）→ 25（零盒）→ 36（flex+flow-end）→ 40（判定改 layout）。

剩余 20 个的签名：

| 组 | 用例 | 缺的机制 |
| --- | --- | --- |
| 行内流 | `inline-baseline`、`inline-boxes`、`line-height-normal`、`inline-flex-trim`、`dom-runtime`、`float-wrap` | 行内格式化上下文：inline-block 横排、断行、行盒高度、基线对齐、`vertical-align` |
| grid | `grid-placement`、`grid-tracks`、`flex-in-grid`、`ui-animation` | 轨道（`repeat(3, 1fr)`）、gap、放置 |
| table | `table-cell-*`、`table-layout` | `display: table/table-cell` 的表格布局 |
| 根盒特殊 | `dom-semantics`、`storage-api`、`dom-api` | `html/body` 的 BFC 边界与缺节点 |
| 小差 | `background-sizing` 2px、`flex-wrap-rows` 2px、`ui-controls` 1px、`margin-collapse` 12px | 行内/基线细节 |

## 下一增量

行内格式化上下文。文字度量必须由平台给（内核不碰字体）：请求里补每个文本节点的
宽度与行高度量，内核只负责排布与断行；断行边界用 Chrome 的行数据当判据。

## 行内流（T3c，进行中）

已落地：

- 黄金新增 `inline` 序列：容器里「文本段 / 元素」的真实顺序，文本段带平台度量（宽度、上下沿、
  normal 行高）。内核不碰字体，只按这个序列装行。
- `line-height: normal` 的真实行高用 **DOM 探针**量（Chrome 会再加 line gap：11px monospace 是 13 vs 14，
  canvas 的 ascent+descent 给不出来）。
- 行盒：`ascent = max(各项 ascent, strut*0.8)`、`descent = max(..., strut*0.2)`；行内块基线含半行距；
  按可用宽度贪心断行（`white-space: nowrap` 不断）。

效果：`inline-boxes` 的最大偏移从 **141px → 6px**，`line-height-normal` 从 36px → 3.6px。
但判定是全节点 ≤0.5px，所以分数还没动（仍是 40/60）。

未落地（下一步）：`vertical-align` 的 middle/top/bottom（`inline-baseline` 的 Δ5–9px 全在这里）、
行盒高度在混合对齐下的精确构造、行内块内部的再断行、双向文字。

### 行内流第二轮（vertical-align + BFC）

已落地：

- `vertical-align`：`middle` 的上沿是 **高/2 + 父级 x-height/2**（符号写反过一次，`inline-baseline` 的
  徽标立刻差 6.6px）；`top`/`bottom` 只贴行盒边缘，行盒够高就不动，装不下才往对应方向长。
- **BFC 根**（`overflow != visible`、`float`、`inline-block/inline-flex/inline-table`、`flex/grid`、
  `table-cell`、绝对定位）不与子盒合并外边距。少了这条，`overflow:hidden` 的面板会把子元素的
  12px 顶到 body 外面（`dom-semantics`/`storage-api` 的 `body Δ12` 就是这条）。
- 黄金补 `xHeight`（canvas 量 "x" 的 actualBoundingBoxAscent），`middle` 要用它。

轨迹：40 → 42（BFC）→ 43（middle 符号）。

仍差的两类：

- **混合字号的整行盒**：`inline-baseline` 的 `.big`（30px 行内文字）在 14px 行里，Chrome 让行盒
  向上长出内容盒（div 高 29、字号盒 155..195），我们按 max(ascent/descent) 算成 40 高。
- **行内块自身高度**：`inline-boxes` 的 `p[2]` 有 `middle` 的 kbd 与 24px 行内块，
  高度 22 vs 期望 17——行内块高度应按它自己的行盒取，而不是我们的「内容 + 内边距」。

### grid（T3d）

- 轨道解析：`Npx` / `Nfr` / `auto` / `N%` / `minmax(a,b)`（取上限）/ `repeat(N, …)`（含组合）。
- 尺寸：先按 max-content 定 `auto` 列，再把剩余空间按 fr 权重摊给 `1fr` 列；行高按内容（显式高度优先）。
- 放置：显式项（行列都有号）先占位 → 只定行/只定列的次之 → 其余行优先自动填充，跳过已占格；
  占用表按跨度展开。

`grid-tracks`、`grid-placement`、`flex-in-grid` 三个用例全部 0px（1fr 轨道 + gap + span 跨列跨行都对）。

### table（T3d）

- `display: table` → `table-row` → `table-cell`；**缺省时生成匿名行与匿名单元格**（`.anon` 里的块子盒各成一行）。
- 列宽 = 各列单元格 max-content（内容 + 内边距 + 边框），总和小于表宽时按比例摊掉剩余空间；
  行高 = 该行最高单元格，同格等高。
- 单元格内 `vertical-align`：middle/bottom 直接偏移；默认 `baseline` 在**有文本的格**等价于贴顶、
  **无文本的格**等价于贴底（内容是一个块，基线就是它的底边）——`table-layout` 的 8px 就是这么来的。
- 未做：`border-collapse`、`table-layout: fixed` 的强制列宽、colspan/rowspan。

### flex 的匿名文本项 + 行内空白（T3c 收尾）

- 黄金的 `inline` 序列里，文本段同时给 `width`（原样）与 `trimWidth`（裁掉首尾空白）：
  **flex 的匿名 item 用 trimWidth，行内流用 width**。flex 里零宽的匿名项直接丢弃，否则会白吃一个 gap。
- 纯空白文本节点在行内流里是**一个空格**（之前被整个丢掉，`inline 元素之间的空隙`就没了），
  折叠规则下量一个空格宽度；`pre*` 不折叠则跳过。
- `inline-flex` / `inline-grid` 的基线取**第一个 flex item 的基线**（flex 规范），
  不再是「底边」。

效果：`inline-flex-trim` 最大偏移 **60.9px → 4px**（剩 2.5px 空白步进 + 1.9px 首项基线偏移），
`ui-controls` 只剩 1px。判定要求全节点 ≤0.5px，所以分数仍是 50/60。

下一步（就差这几处）：

- 首个 flex item 的基线要带上它在交叉轴上的对齐偏移（`align-items: center` 时 `i` 的底边在 10.5 而不是 7）。
- 带 `letter-spacing` 的空格步进：我们每格多 1.27px（两个空格共 2.53px）。

### 行盒度量（strut）与折叠空格（T3c 二次收尾）

- 黄金给**每个节点**补 `fontMetrics`（ascent/descent/normalLineHeight）。无文本容器的 strut 之前只能按
  `font*1.2` 猜（0.8/0.2 拆分），这就是那一族 1–3.6px 偏差的来源。
- `line-height: normal` 的字面语义：行盒 = 字体自然行高，**没有半行距**；只有显式行高才算
  `(行高 − 自然行高)/2`。之前把 normal 也代进 font*1.2 算了半行距。
- 折叠空格的宽度问**布局**要（`Range.getClientRects()` 的片段宽），不是 canvas 的 `measureText(" ")`：
  16px Times 里前者是 4.73、后者是 4.0。
- 行首 / 行尾的折叠空格不占位（CSS 的 white-space 处理）。

`inline-flex-trim` 的 x 已经**逐像素吻合**（374.7 / 390.7 / 423.31 全中），只剩 y 上 1.86px：
`inline-flex` 的基线取第一个 item 的基线时，还要带上它在交叉轴上的对齐偏移
（`align-items: center` 时圆点底边在 10.5，而我用的是它的高度 7）。Chrome 的等效值落在 8.86，
既不是 7 也不是 10.5，还需要一组对照实验把这条规则钉住。

### 两个「实测对不上」的冲突（记下来，别重复试）

1. **strut 上沿**：用「块里放零高 inline-block」量 Times 16px 得到 14（`fontMetrics.strutAscent`），
   但 `inline-flex-trim` 里倒推 body 首行的 strut 上沿是 17。两者差 3px。
   现在内核仍用 `canvas ascent + 半行距`（14 + 0），`strutAscent` 只抽进黄金、**没有启用**。
   要钉住这条，得先弄清那 3px 是不是来自行盒被行内块顶高（行盒上沿可以低于块内容顶）。

2. **inline-flex 基线**：对照实验（`display:inline-flex; height:14px; align-items:center` 放 7px 圆点）
   量到基线在 10.5（= 交叉轴偏移 3.5 + 底边 7）；但 `inline-flex-trim` 的 `div[3]` 反向推出 7.5。
   差值正好也是 3px。当前实现取「子盒自身基线、不含交叉轴偏移」，残差 1.0px。

3 和 3 都指向同一件事：**行盒在竖直方向的起点不是块的内容顶**。这两条凑到一起反而更像同一个 bug 的两次投影，
下一步应该用一条同时含大字号行内块与 inline-flex 的用例，一次把「行盒上沿」钉死。

### 新用例 `inline-linebox`（#61）与行盒三条规则

出题：一条同时含「30px 行内文字（line-height 22）」「40px 行内块」「显式高度的 inline-flex」
「自动高度的 inline-flex」的用例。它在改之前有 7 个节点偏移（最大 9px），现在 0.5px 通过。

钉住的三条规则：

1. **行内元素的 ascent 用元素自己的 `line-height` 算半行距**，不是字体的自然行高：
   `.tall`（30px 字、line-height 22）→ `(22 − 40)/2 + 32 = 23`，行基线 43、字体盒顶 11。
   之前用自然行高（40）算，半行距变 0，字体盒整体低 7–9px。
2. **行内元素对外报的盒**：零内边距边框的报**字体盒**；带内边距/边框的（`kbd`）报**边框盒**。
   前者是 `.tall` 溢出行盒上下沿的原因，后者是 `kbd` 的 18 宽盒。
3. **inline-flex 的基线 = 第一个 item 在交叉轴对齐之后的基线**（含偏移）：
   `inline-linebox` 里圆点 8 + 底边 8 = 16；这条让该用例一次过。

另修一个老 bug：块容器里的裸行内元素以前被当块盒铺满一行（`dom-runtime` 里 760 宽），
现在按文字盒落位。

轨迹：50/60 → **54/61**（`inline-linebox`、`inline-baseline`、`inline-boxes`、`dom-runtime` 四个转绿）。
剩余 7 例：`background-sizing` 2、`flex-wrap-rows` 2、`ui-controls` 1、`inline-flex-trim` 3、
`line-height-normal` 4、`margin-collapse` 12、`float-wrap` 80（float 未做）。

### 浮动与折叠底边距（T3d）

- **浮动**：`float: left|right` 贴当前流位置并排（左浮动累加左边已占宽度、右浮动从右边起算），
  放不下就下移到「同带浮动的最低底边」；浮动**不推进流游标、不撑高父盒**；
  `clear: left|right|both` 把流游标推到对应浮动的底边之下。`float-wrap` 0px。
- **折叠底边距外溢**：末尾子盒的下边距也会穿出父盒，和父盒自身的下边距一起参与邻居折叠
  （`max(24, 12) = 24`）。之前只带父盒自己的 12，`margin-collapse` 差 12px；现在 0px。

`block_fill` 的返回从 `f32` 改成 `(用掉的高度, 可外溢的底边距)`，table 的三个调用点同步取 `.0`。

轨迹：54 → 55（float）→ **56/61**（折叠底边距）。

### 剩余 5 例的共同点（下一步就啃这一族）

`background-sizing` 2、`flex-wrap-rows` 2、`inline-flex-trim` 3、`line-height-normal` 4–5、`ui-controls` 1。
全部是**行内内容的竖直落点**，方向不一致（有的偏高、有的偏低）说明不是单一常量偏差，而是
「行盒基线」在两处算法不同：

- 我们的行基线 = `max(各项 ascent, strut)`；Chrome 在**有行内盒比 strut 高**时按行内盒重算行盒高度，
  而块的首行还有一次「行盒上沿 vs 内容顶」的取舍。`line-height-normal` 的 `p[5]/span[1]`
  （want 135 / got 130，字体盒 46 高）就是这条：它比所在行的 strut 高 26px。
- `ui-controls` 的 `input`（14×14，margin 3）偏低 1px：`label` 里的基线对齐我们按块处理了。

试过但**回退**的：把 `line-height: normal` 换成平台自然行高 → `line-height-normal` 从 Δ4 变 Δ5，
说明问题不在「自然行高取哪个数」，而在「行内盒比 strut 高时行盒怎么长」。

### 度量来源：canvas 的字体度量 ≠ 布局的字体度量（关键一条）

40px 的 Cascadia 里放「打砖块」：canvas `measureText` 报 ascent 37 / descent 9（**主字体**），
而 Chrome 的行盒按 **CJK 回退字体**排（ascent 42 / descent 10，自然行高 52）。
所以同一段文字必须有两套数：

- **定位**用它：`textMetrics.strutAscent` / `normalLineHeight`（DOM 探针：块里放零高 inline-block，
  探针 top 就是基线；块高就是自然行高）。
- **报盒**用另一套：Chrome 对裸行内元素报的仍是主字体的字体盒（46 高，不是 52）。

`line-height: normal` 的行内盒高度也必须取这个自然行高（52），退回 `font*1.2`（48）会让半行距
多算 2px —— 这正是 `line-height-normal` 最后一处 Δ2 的来源。现在该用例 **0.01px**。

微信真机例外（2026-12-13）：wx 平台传 `domProbes:false` 后，探针三件套（`probe/probeLine/probeFontBox`）与 `layoutRun` 直接回零/回退，`strutAscent/normalLineHeight` 用 canvas 字体盒（ascent+descent），`lineAscent/lineBoxHeight` 回零并在请求中省略，内核按 ascent/descent 兜底。代价是 CJK 回退字体行盒高度近似，换来避免探针矩形读取触发整树同步排版（真机约 175ms/新文本，见 `WX-PERFORMANCE.md` 第 2 节）。浏览器与判定集仍走 DOM 探针，口径不变。

轨迹：56 → **57/61**。剩余 4：`ui-controls` 1、`background-sizing` 2、`flex-wrap-rows` 2、
`inline-flex-trim` 3（inline-flex 行在自动高度下的基线仍差 3px）。

### 一次失败的实验（记下来别再试）

想让 flex 里**文字项**的基线也按 CJK 回退字体算：给 `inline` 序列的文本段加了 `strutAscent`，
并把 `normalLineHeight` 换成 DOM 量到的（含 line gap）值。结果 `inline-flex-trim` 从 Δ2 恶化到 Δ12：
段落级的 `normalLineHeight` 一变大，flex 的交叉尺寸（`cross`）跟着变，整行高度全偏。

结论：**行内项的交叉尺寸（行盒高度）不能直接用 DOM 探针的自然行高**，它和「报盒高度」是两回事；
要动必须先把 `cross` 与 `strut` 分开建模。已回滚，当前 57/61。

### cross 与 strut 分开建模（有效）

上一轮失败的实验证明「行盒高度」和「基线上沿」不能共用一对数。这一轮按分开的做法重做：

- `inline` 序列的文本段**只增加** `strutAscent`（DOM 探针，CJK 回退字体），
  `normalLineHeight` 保持原样（交叉尺寸用它）。
- 内核里只有一处用它：`inline-flex` 容器基线取第一个 item 时用 `strutAscent`，
  交叉尺寸仍读 `normalLineHeight`。

效果：`inline-flex-trim` 从 Δ2 到 **0.01px**，全量 **58/61**。
剩余 3：`ui-controls` 1、`background-sizing` 2、`flex-wrap-rows` 2。

### 交叉轴按边框盒算（有效，+1 例）

`<button>` 有 UA 默认内边距，`box-sizing: border-box` 下内容盒是 36×26、边框盒是 48×28。
我们内容盒算对了，但**行交叉尺寸与对齐用的是内容盒**，于是第一行只有 26 高，第二行整体上移 2px。

修法：`Item` 增加 `chrome_cross`，`natural`（行高与对齐的依据）用**边框盒**，
而 `forced` 传给 `layout_box` 的仍是内容盒（`cross_used - chrome_cross`）。

效果：`background-sizing` 转绿，`flex-wrap-rows` Δ2 → Δ1，全量 **58 → 59/61**。
剩余 2：`flex-wrap-rows` 1（按钮 y 差 1）、`ui-controls` 2（label 里的 checkbox）。

## 里程碑：盒判定 61/61（连续 3 次一致）

`node tools/layout-rust.mjs --all` 连续三次 **61/61**；`TYPORA_TEXT=1` 与默认口径的渲染判定也各 61/61。
也就是说：**布局内核在 61 个黄金用例上逐节点复现了 Chrome 的盒子（容差 0.5px）**。

最后两条是同一个错：`cross_offset`（中心/末对齐的偏移）还在用内容盒算，
补回 `chrome_cross` 后 `flex-wrap-rows` 与 `ui-controls` 一起归零。

### 这 61 例覆盖的机制

块流与外边距穿透/折叠、绝对定位、flex（row/column、wrap、justify/align、gap、order、grow/shrink）、
grid（轨道解析、显式放置、自动填充）、table（匿名行/格、列宽分配、格内 vertical-align）、
float 与 clear、行内格式化（行盒高度、基线、vertical-align、inline-flex 基线、度量分两套）、
文字度量（平台给：宽度、上下沿、normal 行高、x-height、折叠空格宽）。

### 还没做（T4 起）

- 内核还没进浏览器：需要 WASM 打包 + `boot.js` 接上（现在 boot 只铺背景）。
- 真实页面（水果忍者 / 打砖块 / 实验室）的盒与字还没接。
- 断行已由内核自己做（逐字符步进 → 断行单元 → 装行 → 回填 `lines`）；
  仍是近似的部分见下面的「已知近似」。

### 已知近似（TODO，别当成已收敛）

- **字体自然行高按段量，不按行量**：`naturalLineHeight` 是拿整段文本量的，
  而 Chrome 的行盒上沿按**该行实际用到的字体**算。混排（拉丁 + CJK 回退字体）
  且行高较小的段落会差 1px：`whitespace-align` 的 `pre` 基线 114 vs 113。
  要做对得把文本切成字体段（font run），按段求上下沿再合并。
- **跨元素的行内折断**：inline 元素整体不可分，长 `<span>` 内部不会换行。
- **flex 容器不跑 IFC**：容器自身文字按匿名 item 逐段发行盒，不参与断行。
- ~~行盒的 half-leading 与 Chrome 差 0.8–1.5px~~ **已修**：根因不是公式，是度量宿主的
  字体上下文（族「从默认值继承」vs「显式写出」在 Chrome 里走两套解析）。见文末「度量口径第二轮」。
- ~~伪元素不占行内位置~~ **已修**：带文字的生成盒按 `advanceOnly` 条目占住父级行内流的宽度
  （内核不建伪元素盒；伪元素自己的盒与行仍由判定口径侧直接量）。
- **表格格内的 vertical-align 只做 baseline/top/bottom 的近似**（`table-cell-align` 差 12px）。
- **行盒上沿探针的两个坑（实测）**：
  1. 零高 marker 会参与行盒计算。先插 marker 再量宿主盒，盒会被撑高（150px 字 + 90px 行高：
     探针 105、真值 90），基线读数也偏（96px 字号偏 6.8px）。**正确顺序是先量宿主盒、
     再插 marker 读基线**——实测 96px 的基线从 72 变回 78（真值 78）、13px 从 12 变回 13（真值 13）。
  2. ~~顺序修对后仍有 1px 残差（Chrome 内部用整数字体的 ascent/descent）~~ **归因错了**。
     1px / 6px 的残差来自**度量的字体上下文**：命中元素若从 UA 默认继承字体族，
     探针却用 `font` 简写把族显式写出来，Chrome 给汉字挑的回退字体就不同。
     96px 的样本里二者字体盒是 127 对 107、基线 78 对 72；13px 的样本差 1px。
     修法与复现见文末「度量口径第二轮」。
- ~~级联路径上裸行内元素的行盒基线错位~~ **已定位并修复**：根因是单位无的 `line-height`。
  switch 把 `line-height: 34px` 存成数字 34，`styleFor` 原样传给浏览器时，CSS 把它当成
  **34 倍字号**（26px 字 → 884px 行盒），探针量出的基线跑到 452。修法：数字 ≥ 4 补 px，
  小于 4 按倍数保留。修后 `text-wrap` 的级联 paint 0.06% → 0.06%（连通块 484px，只剩细边），
  `line-height-normal` 3.5% → 0.03%。

## 度量口径第二轮：字体上下文与布局步进（T3c/T4c 收尾）

### 现象

行盒判定 57/62，剩下的红例全是 1–6px 的基线偏差：`transform-units` 96 vs 102、
`ui-controls` 32 vs 33、`line-height-normal` 1px + 行宽 7.44px、`inline-boxes` 1.5px。
为此试过改公式（行盒 55 → 50、盒 61 → 59），也试过让 `inline_element_item` 优先用
`lineAscent`（黄金当时自相矛盾，改了没动）。

### 根因（实证）

同一个元素、同一份 computed 字体串，**「族从默认值继承」与「族显式写出来」在 Chrome 里
走两套字体解析**：

| 度量宿主写法 | 汉字「打砖」96px 的字体盒 | 行盒顶到基线（line-height 80.64） |
| --- | --- | --- |
| 继承字体族（只写 font-size） | 127 | 78（真值） |
| 显式写 font-family / 用 font 简写 | 107 | 72 |

旧口径的探针宿主用 `font: 400 96px` 加字体名合成字体，等于把族写成显式，
于是 `lineAscent`（72）与黄金自己的 `baseline`（在真元素上量的 78）自相矛盾——
内核照着 72 排，必然差 6px。13px 的样本差 1px，是同一件事的小字号投影。

同一条也解释了行宽：canvas 的 `measureText` 只能吃显式字体串，默认族段落里它给的
`M` 是 11.56、真布局是 12.7（整行 177.67 对 185.11）。

### 改法

1. `metricHost`：宿主挂到元素父级下，只覆盖元素自己相对父级改过的字体长属性
   （family/weight/style/stretch/size、letter-spacing、word-spacing）；
   `select`/`option` 这类放不进可布局块的容器退回 body，并把字体全写成显式。
2. `runLayout`：一次宿主测量给出整段宽、逐字符步进（逐字符 Range 左沿差）、
   自然行高、行盒上下沿（先量盒、再插零高 marker）。
3. 五处探针（`metricsOf` / `fontMetricsOf` / 自然行高 / 段 strut / 行盒上下沿）合并到这套宿主。
4. 生成内容（`::before` / `::after` 的文字）按 `advanceOnly` 条目占住父级行内流的宽度。

### 内核侧的四条（改完才是全绿）

- 行内盒的 ascent 用**平台实测**的 `fontMetrics.lineAscent`（已含半行距、且按这段文本
  真正解析到的字体算），半行距公式只作退路。`inline-boxes` 的 `.tall`：实测 19、公式 19.5。
- 非原子行内盒（`display:inline`）的垂直 padding/border 只外溢、**不撑行盒**（CSS 2.1 §10.8）。
  `InlineItem.line_metrics` 只给行盒增长用，定位仍走边框盒——`kbd` 因此既画对位置又不撑高 1px。
- `button` 的内容在内容盒里垂直居中（Chrome UA 给按钮内部块 `align-items: center`）。
  内容盒 18、行盒 16 时基线多 1px。
- 块容器里的裸行内元素推进游标用**行盒**高度（自己的 line-height 与父级 strut 取大），
  对外报的仍是字体盒（`dom-runtime` 尾部 13px/20px 的 span：19 与 20）。

### 分数

| 口径 | 改前 | 改后 |
| --- | --- | --- |
| 盒判定 | 61/62 | **62/62** |
| 行盒判定 | 57/62 | **62/62**（187 行） |
| wasm | 61/62 | **62/62** |
| 黄金像素 | 62/62 | 62/62 |
| 运行时回路 | 59/62 | 60/62 |
| 运行时出图 | 57/62（0.018%） | 57/62（0.018%） |
| 级联路径 | 26/62 · 16/61 | 26/62 · 16/61（兼容层上限，paused） |

### 踩过的坑

- `block_fill` 返回 `(内容高, 折叠底边距)`：只取 `.0` 会丢掉末子盒的折叠下边距，
  `margin-collapse` 当场 Δ12px。
- 度量宿主在 `-9999px` 处：逐字符步进前必须把左沿平移到 0，否则最后一段步进会多出 9999。
- 宿主必须带 `text-transform: none`，文本由调用端先变换（`text-transform` 改的是真正排版的文本）。
- `letter-spacing` / `word-spacing` 属于「这段文字怎么排」：漏了它，`.06em` 字距每字差 0.84px。
