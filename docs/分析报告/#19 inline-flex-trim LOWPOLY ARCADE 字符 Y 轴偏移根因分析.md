# #19 inline-flex-trim LOWPOLY ARCADE 字符 Y 轴偏移根因分析

日期：2026-12-10
范围：只分析，不改代码（游戏源码、兼容层、布局内核、渲染器、判定集、看板数据、总站均不动）。
观察入口：`games/switch-lab` 看板第 19 例 `inline-flex-trim`（`conformance/cases.json:96–99`）。截图由
`typora/tools/conformance-typora.mjs` 产出，`games/switch-lab/tools/refresh.mjs:85–90` 收进 `data/`；
用例在 `typora/conformance/cases/inline-flex-trim/`，黄金在 `typora/golden/inline-flex-trim.json`。

## 1. 现象

用例正文是三个 `display: inline-flex` 的 `.row`，它们作为行内级盒排在同一行：

```html
<div class="row" id="r1"><i id="dot1"></i>
  LOWPOLY ARCADE · 非官方复刻
</div>
<div class="row" id="r2">  前导空格 <b id="b2">加粗</b>
  尾随空格  </div>
<div class="row" id="r3"><i id="dot3"></i> <span id="s3">两段</span>
  <span id="s3b">文本</span></div>
```

```css
.row { display: inline-flex; align-items: center; gap: 9px;
       font: 10px "Cascadia Code", Consolas, monospace;
       letter-spacing: .18em; text-transform: uppercase; }
.row i { width: 7px; height: 7px; border-radius: 50%; background: #ffb03a; }
```

肉眼看 `games/switch-lab/data/inline-flex-trim/{reference,typora}.png` 几乎一样，但把逐行墨迹
（非背景像素的亮度之和）压成一维剖面后，**带橙色圆点的 r1、r3 的整行文字在适配版里比原版高 1px；
没有圆点的 r2 完全对齐**：

| 文本段 | x 范围 | 参考墨迹行 | 适配版墨迹行 | 剖面最优位移 |
| --- | --- | --- | --- | --- |
| `LOWPOLY ARCADE`（r1 纯 ASCII） | 40–150 | y=35–41 | y=34–40 | **+1px（适配版需下移 1px）** |
| r1 的 CJK 尾段「非官方复刻」 | 170–229 | y=33–43 | y=32–42 | **+1px** |
| r2「前导空格 / 加粗 / 尾随空格」 | 233–370 | y=32–41 | y=32–41 | **0px（对齐）** |
| r3 的「两段 / 文本」 | 390–447 | y=33–43 | y=32–42 | **+1px** |

重心口径同样：`LOWPOLY ARCADE` 参考 37.914、适配版 36.981（−0.933）；r2 参考 36.962、
适配版 36.958（−0.004）。差异是一整个像素的平移，不是字形变粗/变细或 AA 噪声。

看板上这一例显示 **PASS**（`games/switch-lab/data/report.json:469–492`：`paint 0 / blob 0 /
ink 0 / inkMass 0.084 / rects 0/9 / maxDelta 0`）。这也解释了为什么问题一直没被发现。

## 2. 结论

**不是布局错了**：黄金盒与运行时表的 `rect`、`layout`、`lines[].baseline` 逐项一致，
`maxDelta = 0`、`rects 0/9`。`41.5` 这条基线本身是对的。

真正原因在**绘制端的基线取整**：`typora/src/text/glyphs.js:255`

```js
const top = Math.floor(line.baseline + 0.4999) - ascent - PAD;
```

这条「四舍五入、`.5` 向下」的规则把基线 **41.5 → 41**；而 Chrome 把 `.5` 基线按**向上**落点
（实测等效于 42），于是同样 10px 的字形在我们这边整体高 1px。**r2 的基线是整数 41，取整前后
都不变，所以只有 r1 / r3 出错**——这正是「带圆点的行错、不带圆点的行对」的分界线。

这条规则来自 `8528412`（2026-12-08「文本基线取整改为 .5 向下」）：当时是为了修 `#5 inline-boxes`
的 `vertical-align: middle`。它修好的其实不是 Chrome 的取整规则，而是**布局内核把真实基线 72.48
量化成 72.5 带来的半像素误差**（见 §3.4）。对「真值本来就是 `.5`」的基线，这条补偿会把字再压低一档。

## 3. 证据链

### 3.1 布局层逐项一致

`typora/golden/inline-flex-trim.json:196–315`（Chrome 真盒）与
`typora/out/runtime/inline-flex-trim.json:142–279`（运行时表）：

| 节点 | golden layout | 运行时表 layout | golden baseline | 运行时表 baseline |
| --- | --- | --- | --- | --- |
| `body/div[1]`（r1） | `[24, 30.5, 205.22, 14]` | `[24, 30.5, 205.21875, 14]` | `41.5` | `41.5` |
| `body/div[2]`（r2） | `[233.95, 30, 136.02, 14]` | 同值 | `41` | `41` |
| `body/div[3]`（r3） | `[374.7, 30.5, 72.22, 14]` | 同值 | `41.5` | `41.5` |

`conformance-typora.mjs:36` 的盒容差是 3px，这里实际 `maxDelta = 0`。盒判定、结构判定、
行文本切分判定都看不见这 1px。

### 3.2 `.5` 基线的来源：`align-items: center` 的圆点

`body` 的 16px 字体 strut 基线在 `24 + 17 = 41`。r1 / r3 的首个弹性项是 7×7 的 `<i>`：
在 14px 高的 flex 行里被 `align-items: center` 居中，顶边 `30.5 + 3.5 = 34`、下边 `41`。
它没有文字，按规范用**下边框边**作合成基线，所以 inline-flex 盒的基线是 41；为了与 `body`
的 strut 对齐，盒顶落在 `30.5`。盒内文本行用自己的 strut（`fontMetrics.strutAscent = 11`），
基线 = `30.5 + 11 = **41.5**`。r2 没有 `<i>`，最高的弹性项就是文本行本身，盒顶 30、基线 **41**。

因此 `.5` 不是随机的：凡是「`inline-flex` 首项是无文字的原子盒 + 后面的文字项」的 eyebrow
结构都会产生它。待登记用例 `conformance/pending/anonymous-inline-block/README.md:10–15` 记录的
打砖块 / 水果忍者 `.brand > .eyebrow`（6×6 的 `<i>`）就是同一形状，真实游戏页里也会出现这条误差。

### 3.3 绘制端：贴字基线的落点

`src/render-golden.js:102–125` 与运行时路径 `src/page/scene.js:278–289` 都把 `line.baseline`
原样交给 `atlas.lineQuads()`。`src/text/glyphs.js:242–276` 的关键两步：

- `top = floor(baseline + 0.4999) - ascent - PAD`（第 255 行）；
- 字形在 cell 里画在 `atY = PAD + ascent`（第 202 行，整数，没有 y 方向分桶）。

两者相加使贴字基线精确落在 `floor(baseline)`：`41.5 → 41`。中文/英文 cell 的 `ascent`
（第 148 行取 `measureText("Hg中").fontBoundingBoxAscent`）在相加时抵消，不解释这 1px。

### 3.4 Chrome 对 `.5` 基线的落点：向上，不是向下

用同一字体（`10px "Cascadia Code", Consolas, monospace`，`letter-spacing:1.8px`，
`text-transform:uppercase`）在 Chrome 158 做受控探针：四行 `LOWPOLY ARCADE`，各插一个
零高 inline-block 读真实基线，再量每行墨迹重心与「整数基线行」的差：

| 行 | 探针读到的基线 | 墨迹重心 | 相对整数基线的偏移 |
| --- | --- | --- | --- |
| 1 | `10.0` | 6.077 | 0（基准） |
| 2 | `24.0` | 20.118 | +0.041 |
| 3 | `39.5` | 36.041 | **+0.464** |
| 4 | `53.5` | 50.118 | **+0.541** |

`.5` 行的墨迹都比「按整数基线外推」低约 0.5px，即 Chrome 的栅格化落点在 `x.5 → x+1`。
`/16` 基线 `41.5` 落到 42，而我们落到 41，净差 ≈1px，与 §1 的像素剖面完全吻合。

对照 `#5 inline-boxes`：golden 的那条基线是 **`72.48`**（`golden/inline-boxes.json:1453`），
运行时表被量化成 **`72.5`**（`out/runtime/inline-boxes.json:1129`）。Chrome 真值小于 `.5`，
正确落点是 72；`Math.round(72.5)` 会进位到 73 才错。`8528412` 的 `floor(+0.4999)` 恰好把
72.5 压回 72，所以那一例被修好。**它是一个针对「内核量化到 .5、真值 < .5」的补偿，
不是通用取整规则**；遇到真值就是 `.5` 的 #19，方向反了。

### 3.5 影响范围

扫描全部 golden，**报告为 `.5` 的基线只出现在 4 例**：

| 用例 | `.5` 行数 |
| --- | --- |
| `inline-flex-trim` | 3（r1、r3 的两个 span） |
| `button-center` | 2 |
| `filter-drop-shadow` | 2 |
| `grid-center-stretch` | 1 |

即这是一个**小范围、可枚举**的缺陷，但 #19 三行全中。判定集之外的真实页面（带 `<i>` 的
`.eyebrow`，如 `hub/index.html:52`、打砖块/水果忍者/flippy-knife 首页）同样受影响。

## 4. 为什么判定集仍然 PASS（量具盲区）

| 门 | 为什么看不见 |
| --- | --- |
| 盒 / 结构 | golden 与运行时表的 `layout`、`baseline` 本来就一致，`maxDelta = 0`、`rects 0/9`；且容差 3px |
| `paint` / `blob` | `tools/render-golden.mjs:366–397` 把参考图的**强梯度像素**两边涂白；文字笔画边缘全是强梯度，整行文字被涂成白色后再比，`paint = 0`、`blob = 0` |
| `ink`（墨迹位移） | `render-golden.mjs:231–249` 遍历 `golden.nodes[].textRects` 求剖面位移，但这里传入的 `golden` 是**运行时表**（`conformance-typora.mjs:103` 的 `--golden tablePath`），而运行时表**没有 `textRects` 字段**（0 处，golden 有 9 处），循环一次都不执行 → `shiftWorst` 恒为 0 → 报告里 `ink = 0` |
| `inkMass`（墨重） | 由 `lines` 算，#19 是 `0.084`（8.4%），低于 15% 阈值；整体平移不改变墨重，只改变位置 |

所以看板的「19 通过」和之前 #97 / #101 一样是**量具盲区**：目标机制（匿名 flex item 去空白、
自己走一遍行内布局拿到行片段与基线）确实已经修好，但「字形落在哪一像素」不在这套口径的覆盖内。
`conformance/README.md:183–200` 早已写明纪律：涉及文字位置的差异必须用墨迹测量验收，不能只看判定数字。

## 5. 修复方向（本次不实施）

1. **不要改布局内核或用例期望。** golden 给的就是 `41.5`，内核目前也输出 `41.5`，
   改内核会破坏盒判定并让 `maxDelta` 变红。
2. **绘制端要把 `.5` 向上落点，同时保住 #5。** 不能把 `floor(baseline+0.4999)` 直接换成
   `round`/`ceil`——那会让 #5（`72.48` 被量化成 `72.5`）退回 73。可行方向：
   - 让运行时表保留 Chrome 的真实基线小数（不要先量化到 `0.5`），绘制端按真值取整；
   - 或在取整规则里区分「内核量化产生的 0.5、真值 < 0.5」与「真值恰为 0.5」两种情况；
   - 或给 y 方向也加类似 x 的 1/4px 分桶光栅化（`glyphs.js:262–270` 目前只分桶 x），
     让半像素基线自然分布在两行之间。这一条改动面最大，需先做 against #5 的回归。
3. **回归集合必须包含四例**：`#5 inline-boxes`、`#19 inline-flex-trim`、`#73 button-center`、
   `#75 filter-drop-shadow`、`#77 grid-center-stretch`（后三例也含 `.5` 基线）。
4. **验收必须加定点像素探针**，不能只看判定数字：

   - 用 `games/switch-lab/data/inline-flex-trim/reference.png` 与适配版出图，
     统计 x=40–150 的逐行墨迹剖面，要求参考 / 适配版峰值行一致（当前参考 y=35、适配版 y=34）；
   - r2（x=233–370）作对照，必须保持 0px 位移；
   - 常规门不得退化：判定集 101/101、运行时表、帧预算、视口自适应，`page-diff` 至少两个尺寸；
   - 浏览器 smoke：打砖块 / 水果忍者首页的 `.eyebrow` 与原版放大对比，`LOWPOLY ARCADE`
     与圆点的相对高度一致。

## 6. 复现方法（只测量，不落代码）

1. **像素**：`PIL` 打开 `games/switch-lab/data/inline-flex-trim/{reference,typora}.png`，
   以背景 `(11,15,20)` 为阈值，对 x=40–150（纯 ASCII）、233–370（r2）、390–447（r3）
   分别统计逐行墨迹，做 ±3px 的剖面最优位移；得到 +1 / 0 / +1 的结论。
2. **布局**：对比 `typora/golden/inline-flex-trim.json` 与 `typora/out/runtime/inline-flex-trim.json`
   的 `rect`、`lines[].baseline`，确认布局无差异。
3. **取整规则**：读 `typora/src/text/glyphs.js:255` 与 `git show 8528412`，确认
   `floor(+0.4999)` 的引入动机是 #5。
4. **Chrome 探针**：Chrome 158 打开含四行零高 inline-block 的空白页，`getBoundingClientRect().top`
   读基线、`--screenshot` 出图后按 §3.4 量墨迹重心。
5. **看板数据**：`games/switch-lab/data/report.json:469–492` 与
   `typora/verify-output/conformance-typora/report.json:307–320`（#19 的 `ink = 0`、`inkMass = 0.084`）。

## 7. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/inline-flex-trim/{index.html,style.css}` | 全文 | 用例构造（三个 inline-flex 行、7×7 圆点） |
| `typora/conformance/cases.json` | 96–99 | #19 编号 |
| `typora/golden/inline-flex-trim.json` | 196–315、575–703、1008–1064 | r1 / r2 / r3 的 Chrome 真盒与基线（41.5 / 41 / 41.5） |
| `typora/out/runtime/inline-flex-trim.json` | 142–279 | 运行时表，与 golden 完全一致（且无 `textRects`） |
| `typora/src/text/glyphs.js` | 142–152、174–226、242–276 | 字体度量、cell 光栅化、`lineQuads` 的基线 floor |
| `typora/src/render-golden.js` | 102–125 | 判定出图的文字计划，直接传 `line.baseline` |
| `typora/src/page/scene.js` | 278–289 | 运行时页面走同一条 `lineQuads` |
| `typora/tools/render-golden.mjs` | 119–136、175–249、366–397、401–402 | 文字遮罩、墨迹位移口径、边缘遮罩、paint 计算 |
| `typora/tools/conformance-typora.mjs` | 36–41、100–106、114 | 阈值、传入运行时表出图、盒对比 |
| `typora/golden/inline-boxes.json` / `out/runtime/inline-boxes.json` | 1453 / 1129 | #5 的真值 72.48 与量化值 72.5，解释 floor 规则 |
| `typora/conformance/pending/anonymous-inline-block/README.md` | 10–15 | 真实游戏 `.eyebrow` 的同源结构 |
| `games/switch-lab/data/report.json` | 469–492 | 看板结论与用例源码 |
| `games/switch-lab/data/inline-flex-trim/*.png` | — | 原版 / 适配版 / 差异截图 |

## 8. 非目标

- 不改任何游戏源码（含 `hub/index.html:52`、brick-breaker / fruit-ninja / flippy-knife 的 eyebrow）。
- 不改判定用例期望、不改 golden、不 bump 总站 gitlink、不刷新看板数据。
- 不把本次分析用的临时探针脚本写进仓库。
