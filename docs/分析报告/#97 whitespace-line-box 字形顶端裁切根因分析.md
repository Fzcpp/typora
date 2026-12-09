# #97 whitespace-line-box 字形顶端裁切根因分析

日期：2026-12-09
范围：只分析，不改代码。
观察入口：`games/switch-lab` 看板第 97 例 `whitespace-line-box`（截图由 `typora/tools/conformance-typora.mjs` 产出，
`games/switch-lab/tools/refresh.mjs:85–90` 收进 `data/`）。

## 1. 现象

用例 HTML 是两行同样的「打砖块」：

```html
<p class="tight"><span class="a">打砖</span>
      <span class="b">块</span></p>   <!-- 第一行：span 之间有换行/缩进，多一个纯空白文本段 -->
<p class="tight"><span class="a">打砖</span><span class="b">块</span></p> <!-- 第二行：对照组，无空白文本段 -->
```

`p` 的样式是 `font-size: 96px; line-height: .84; font-weight: 900`（行盒 80.64px）。

对比 `reference.png`（Chrome）与 `typora.png`（我们，800×600）：

- **唯一有意义的差异在 y=93、94 两行**：参考图各有 **55 个墨迹像素**（橙色 `#ffb03a` / 灰色 `#7c8b9c`），
  我们这边是纯背景 `#0b0f14`；反向没有任何一行是我们多画了东西。
- 这两行的 x 范围：`35–49`（「打」顶横）、`171–185`（「砖」顶横）、`224–233` 与 `263–276`（「块」顶横），
  正好是**第二行**三个字顶端横画的起始处。放大看，参考图顶端有轻微出挑，我们的顶端是一条切平的水平线，
  视觉上就像第二行「打砖块」的上沿被背景错误地覆盖了一小条。

## 2. 结论

**不是空白文本段把行盒撑高的机制回退**——那部分是对的（盒子 7/7、`maxDelta 0.03`，第二行 `p`  ours `80.625` vs Chrome `80.625`）。

真正原因：**字形图集（glyph atlas）的 cell 按 `fontBoundingBoxAscent` 分配，装不下汉字实际墨迹
`actualBoundingBoxAscent`，`PAD=2` 不够吸收 4px 的出挑；贴字 quad 的 UV 上沿把第二行字形顶端约 2px 裁掉了。**
Chrome 直接绘制字形、不按字体盒裁切，所以它有这几行墨迹。

## 3. 证据链

### 3.1 字体度量：实测墨迹比字体盒高 4px

在 Chrome 里对 `900 96px "Bahnschrift", "Segoe UI", sans-serif` 用 canvas `measureText` 实测：

| 度量 | 值 |
| --- | --- |
| `fontBoundingBoxAscent` | 76 |
| `fontBoundingBoxDescent` | 20 |
| **`actualBoundingBoxAscent`** | **80** |
| `actualBoundingBoxDescent` | 14 |

即 CJK 字形实际墨迹顶端比字体盒上沿**高 4px**（`80 - 76`）。
黄金快照里 `textMetrics.ascent = 76` 也是字体盒口径，不含 `actualBoundingBoxAscent`，所以盒子层面看不出问题。

### 3.2 图集 cell 的分配与裁切

`src/text/glyphs.js`：

- `metrics()`（142–153 行）取 `fontBoundingBoxAscent/Descent` = 76 / 20。
- `cellFor()`（185–202 行）按它分配 cell：
  `height = ceil(76 + 20) + 2 × PAD(2) = 100`，字形基线画在 cell 内 `PAD + ascent = 78` 处。
  实际墨迹顶端在 cell 局部 `78 - 80 = -2`，**超出 cell 上边界 2px**；
  `PAD = 2 < 出挑 4`，超出的部分落在分配的 cell 之外，不会被贴字 quad 的 UV 采到。
  （用 400×100 的 cell 模拟 `fillText`，也实测到顶端 2 行被切掉。）
- `lineQuads()`（255、272 行）的贴块上沿 = `floor(line.baseline + 0.4999) - ascent - PAD`。
  第二行 `baseline = 172.625` → 取整 173 → 上沿 `173 - 76 - 2 = 95`；
  Chrome 墨迹顶端约 `172.625 - 80 = 92.6`。于是 y=93、94 落在贴块之外，正好对应像素差的两行。
  基线本身是对齐的（192.6 的位置两边一致），所以墨迹剖面/重心看不出竖直错位。

### 3.3 为什么只有第二行看得见

第一行 baseline = 68，同样的裁切让墨迹顶端落在 `68 - 80 = -12`，在视口外（y<0），所以肉眼不可见。
两行其实都被裁，只是第二行紧接在 24px 的 `margin-bottom` 之后，出挑部分落在 margin 区域、背景是深色，才暴露出来。

## 4. 为什么判定集仍然 PASS

`typora/verify-output/conformance-typora/report.json` 里 #97：`paint 0 / blob 10 / ink 0 / inkMass 0.0093 / boxes 7/7`，
门槛是 `paint ≤ 0.5%`、`blob ≤ 16px`、`ink ≤ 0.5px`、`inkMass ≤ 15%`。差异被三道口径挡掉：

1. `tools/render-golden.mjs:119–137` 把文字 `textRects` 在两边涂白后才算 paint/blob（文字差异另判）——
   这一步直接让 paint = 0。
2. `render-golden.mjs:366–397` 把参考图的强梯度边缘像素当 AA 涂白；字形顶横恰好是强梯度边缘，
   残余差异只剩单通道 ±1 的噪声。
3. 墨迹判据是**一维剖面最优位移**（`profileOf/bestShift`，175–224 行）：顶端少两行不改变最佳位移，`ink = 0`；
   墨重只少 `0.93%`，离 15% 阈值很远。

所以这条绿是「口径放过」，不代表渲染无缺陷。`#97` 的目标机制（纯空白文本段不参与行盒高度）本身已经修好。

## 5. 后续修法方向（本次未改）

落点只在 `src/text/glyphs.js` 的光栅化/贴图环节，**不要动 `src/text/measure.js` 喂给布局内核的 `ascent=76`**
（那会改变布局盒，导致盒判定全红）：

1. `cellFor()` 的 cell 高度按 `max(fontBoundingBoxAscent, actualBoundingBoxAscent)` 预留，
   或至少令 `PAD ≥ fontAscent与inkAscent之差`；字形在 cell 内的基线位置随之调整。
2. `lineQuads()` 的 `top` 同步上移同样的量，保证 quad 采样包含出挑部分且基线仍对齐。
3. 注意 cell 几何变化影响**所有**字形贴块与图集容量；改完必须重跑 typora 四道门
   （判定集 / 运行时表 / 帧预算 / 视口自适应），page-diff 至少两个尺寸。

这条缺陷不只存在于用例：打砖块的 96px 标题就是该用例的抽象来源，游戏里的大字号标题同样会受影响。

## 6. 复现方法（只测量，不落代码）

1. 像素：`PIL` 打开 `games/switch-lab/data/whitespace-line-box/{reference,typora}.png`，
   以背景 `(11,15,20)` 为阈值逐行统计「仅参考有墨 / 仅我们有墨」，可见 y=93、94 各 55px 的单向差异。
2. 字体：Chrome 打开空白页，canvas `ctx.font = '900 96px "Bahnschrift", "Segoe UI", sans-serif'`，
   `ctx.measureText('打砖块')` 打印 `fontBoundingBoxAscent=76`、`actualBoundingBoxAscent=80`。
3. 用例源码：`typora/conformance/cases/whitespace-line-box/`；黄金快照：`typora/golden/whitespace-line-box.json`。
