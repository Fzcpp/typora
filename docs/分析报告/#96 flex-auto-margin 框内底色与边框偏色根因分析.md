# #96 flex-auto-margin 框内底色与边框偏色根因分析

日期：2026-12-09
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、总站均不动）。
观察入口：`games/switch-lab` 看板第 96 例 `flex-auto-margin`；看板截图由
`typora/tools/conformance-typora.mjs` 产出、`games/switch-lab/tools/refresh.mjs:85–90`
收进 `data/`，判定用例在 `typora/conformance/cases/flex-auto-margin/`。
用户反馈：「适配版框内的颜色跟原版不一致」。

## 1. 现象

用例构造（`index.html:10–18`、`style.css:10–19`）：两个 `.bar` 盒子，主轴上分别用
`margin-left:auto` 和 `margin:0 auto` 分配剩余空间；盒子本身是

```css
.bar {
  display: flex; align-items: center; flex-wrap: wrap; gap: 10px;
  width: 420px; margin: 20px 0 0 20px; padding: 10px 14px;
  border: 1px solid #2a3240; border-radius: 10px; background: rgba(255, 255, 255, .03);
}
```

看板上该例显示**通过**：`paint 0`、`blob 0`、`ink 0`、`rects 8/8`、`maxDelta 0.02`、
`text 0`（`games/switch-lab/data/report.json:2393–2417`）。
但把 `reference.png` 与 `typora.png` 逐像素采样，框内底色与边框确实有颜色偏差：
**计算值一致、像素不一致**，属于光栅化/合成层缺口，不是级联丢色。

看板两张图与 `typora/verify-output/` 下的源文件哈希一致
（reference `4e8a8dc863`、adapted `926c57f37d`），不是缓存旧图。

## 2. 结论

有三类真实色差，只有第三类是已知平台限制，前两类都可修：

1. **框内底色整片偏暗 1 档**：原版 `19,23,27`，适配版 `18,22,27`（R/G 各 −1）。
   根因是 Chrome/Skia 把 `rgba(255,255,255,.03)` 的 alpha **先量化成 8-bit 预乘**
   （`round(.03×255)=8`，有效 α=8/255）再合成；typora 的 GL 管线直接用浮点 α=0.03。
2. **边框行偏暗 + 向框内渗色**：边框色 `42,50,64` 在 3 条分数边界行上变成
   `37,44,57`，紧邻的内侧一行从 `19,23,27` 变成 `23,28,34`。
   根因与 #101 同源：`insetFill()` 用未吸附的分数矩形画边框环，Chrome 把边框吸附到整像素。
3. **文字边缘的亚像素抗锯齿差异**：字形核心颜色两边逐点相同，但边缘像素原版是
   LCD 亚像素（如 `56,23,27`、`19,23,56`），适配版是灰度抗锯齿（如 `33,40,46`）。
   这是 `docs/RENDER-GAPS.md:43–51` 已记录的平台差距，不建议为判定集改光栅化路径。

所以 #96 的 PASS 同样是**量具盲区**：paint/blob/ink/rects 四道门结构上就看不到这些差异。

## 3. 证据链

### 3.1 布局与计算值无差异

`typora/golden/flex-auto-margin.json` 与 `typora/out/runtime/flex-auto-margin.json`
逐节点比对，颜色与盒都相同：

| 节点 | backgroundColor | color | layout |
| --- | --- | --- | --- |
| `body` | `rgb(11,15,20)` | `rgb(231,238,247)` | `[0,20,800,100.78]` |
| `body/div[1]` | `rgba(255,255,255,0.03)` | `rgb(231,238,247)` | `[20,20,420,41.19]` |
| `body/div[1]/span[2]` | `rgba(0,0,0,0)` | `rgb(138,148,166)` | `[365,32.59,60,16]` |
| `body/div[2]/span[2]` | `rgba(0,0,0,0)` | `rgb(200,255,87)` | `[230.61,92.19,33,17.59]` |
| `body/div[1]` 边框色 | golden `rgb(42,50,64)` | 运行时 `rgb(42,50,64)` | — |

报告 `maxDelta = 0.02` 是几何量；这里 Golden 与运行时表的样式字符串也一字不差。
问题不在 CSS 解析、级联或布局内核。

### 3.2 像素采样：框内底色整片偏 1 档

取远离文字与边框的平坦区域（如 `x=300,y=40`、`x=250,y=103`）：

| 位置 | reference（Chrome） | typora（适配版） |
| --- | --- | --- |
| 页面底色 `x=600,y=300` | `11,15,20` | `11,15,20` |
| 框内底色 `x=300,y=40` | `19,23,27` | `18,22,27` |
| 框内底色 `x=250,y=103` | `19,23,27` | `18,22,27` |

全图最主要的颜色跃迁就是 `19,23,27 → 18,22,27`，共 **29,917 px**，覆盖两个盒子的整片内部。
这不是抗锯齿边缘，而是平坦区域的均匀偏移。

### 3.3 根因复现：Chrome 的 8-bit 预乘 alpha

按 `dst = (11,15,20)`、`src = 255` 计算：

```
rgba(255,255,255,.03)
  Chrome/Skia 预乘：a8 = round(0.03×255) = 8
    round(11×247/255 + 8) = 19 ; 15 → 23 ; 20 → 27     ⇒ 19,23,27  ✅ 参考图
  typora GL 浮点直通：α = 0.03
    round(11×0.97 + 255×0.03) = 18 ; 15 → 22 ; 20 → 27 ⇒ 18,22,27  ✅ 适配图
```

交叉验证（同口径、不同 alpha）：#3 `em-font-size` 与 #18 `button-center`
用 `rgba(255,255,255,.06)`，参考 `25,29,34`、适配 `26,29,34`（分别 664 / 5,221 px）：

```
a8 = round(0.06×255) = 15
  预乘：11×240/255+15 = 25 ; 15 → 29 ; 20 → 34   ⇒ 25,29,34  ✅ 参考
  浮点：11×0.94+15.3 = 25.64→26 ; 29.4→29 ; 34.1→34 ⇒ 26,29,34 ✅ 适配
```

两例方向相反却都能被同一公式解释，说明这是**系统性的透明度取整差异**，不是 #96 独有。

### 3.4 边框偏暗与内侧渗色：分数边界未吸附

`x=300`（远离圆角，纯直边段）逐行采样：

| 行 | reference | typora | 说明 |
| --- | --- | --- | --- |
| y=20 | `42,50,64` | `42,50,64` | 盒子 1 上边框，整数边界，一致 |
| y=21 | `19,23,27` | `18,22,27` | 框内底色（3.2 的偏移） |
| **y=60** | **`42,50,64`** | **`37,44,57`** | 盒子 1 下边框，分数边界 |
| **y=81** | **`42,50,64`** | **`37,44,57`** | 盒子 2 上边框（顶边 y=81.1875） |
| y=82 | `19,23,27` | `23,28,34` | 边框向框内渗约 20% |
| **y=120** | **`42,50,64`** | **`37,44,57`** | 盒子 2 下边框 |
| y=119 | `19,23,27` | `23,28,34` | 同上 |

`42,50,64 → 37,44,57` 恰好各 400 px，共 3 行；`19,23,27 → 23,28,34` 共 800 px。
唯一完全一致的是落在整数 y=20 的上边框——证明问题只由分数边界触发。

绘制路径与 #101 相同：

1. `src/gl/renderer.js:1087–1092`：四边等宽等色、全 `solid`、有圆角 →
   `border()` 走 `insetFill(rect, tint, radii, {spread: top})` 的外圆角环快路径。
2. `fill()` 在 `src/gl/renderer.js:1046–1058` 对轴对齐盒子调用 `snapFrame()`；
   但 **`insetFill()` 在 `src/gl/renderer.js:1344` 用的是未吸附的 `frame(rect)`**。
3. `body/div[1]` 的 layout 高度是 `41.1875`、`div[2]` 的顶边是 `81.1875`，
   环的外/孔边界落到 `60.19 / 60.19`、`81.19 / 82.19`。解析覆盖率使边框行只剩约 0.81
   （`42×0.81 + 18×0.19 ≈ 37`），孔边界又向内渗约 0.2
   （`42×0.2 + 18×0.8 ≈ 23`）。Chrome 把边框吸附到整像素行，得到满色 `42,50,64`。

详细覆盖率推导见同目录 `docs/分析报告/#101 half-pixel-rounded-border 上边框半像素吸附根因分析.md`。

### 3.5 文字核心色一致，差异只在抗锯齿边缘

用 `pngjs` 统计各文字行的众数颜色（括号内为像素数）：

| 文本 | 期望色 | reference | typora |
| --- | --- | --- | --- |
| 通关进度 | `#7c8b9c` | `124,139,156` (94) | `124,139,156` (94) |
| 0 / 6 星 | `#ffb03a` | `255,176,58` (64) | `255,176,58` (64) |
| 从第一关开始 | `#8a94a6` | `138,148,166` (78) | `138,148,166` (78) |
| 居中项 | `#c8ff57` | `200,255,87` (61) | `200,255,87` (61) |

边缘像素则明显不同：参考是 Windows Chrome 的 LCD 亚像素（同一像素里 G 或 B 通道单独有覆盖率，
如 `56,23,27`、`19,23,56`、`36,91,139`）；适配版来自 `src/text/glyphs.js` 的 canvas2d
灰度光栅化（如 `33,40,46`、`62,70,80`）。核心颜色、落点与行宽都一致，肉眼上的「字色发虚」
来自这里；`docs/RENDER-GAPS.md:43–51` 已有结论，不归到本例的机制缺陷。

### 3.6 为什么判定集仍然全绿

| 门 | 为什么看不见 |
| --- | --- |
| paint | `tools/render-golden.mjs:400–403` 用 `pixelmatch` 阈值 `0.12`（约 30/255）；底色差 1 档、边框差 5 档都低于阈值 |
| blob | `tools/render-golden.mjs:25–28、405–416` 的 `blobDelta = 32/255`，且 `:366–397` 把参考图强梯度像素（正是边框/文字边缘）两边涂白 |
| ink | 墨迹剖面按文本行带计算并减去均值（`render-golden.mjs:179–201`），均匀偏色被抵消；核心色相同则墨重比也在 15% 容差内 |
| rects | `tools/conformance-typora.mjs:58–86` 只比布局数字与行文本，容差 3px，不比颜色 |
| 用例自身 | `style.css:1–8` 的注释只声明本例验证 flex `margin:auto`，没有声明颜色口径 |

因此看板上的差异图几乎空白，但用户肉眼看到的框内偏色是真实存在的。

## 4. 修复方向（本次不实施）

1. **底色：统一到 Chrome 的 8-bit 预乘口径。**
   在 `src/background.js:6–25` 的 `parseColorAlpha()`（或绘制端取色处）把
   `alpha` 量化为 `round(alpha×255)/255` 后再送进 `fill()` 的 uniform。
   预期 `.03` 从 `18,22,27` → `19,23,27`、`.06` 从 `26,29,34` → `25,29,34`。
   注意必须回归所有带低透明度背景的用例（#3、#18、#96 及真实页面），
   避免把已经对齐的中高透明度颜色推偏。
2. **边框：把环吸附到整像素。**
   在 `border()` 的圆角快路径里先用 `fill()` 的 `snapFrame()` 口径处理矩形，
   再交给 `insetFill()`；修复 y=60/81/120 三行与 y=82/119 的向内渗色。
   必须限定在该分支，`insetFill()` 还被内阴影/背景复用，全局吸附会引入回归（同 #101 的建议）。
3. **补一道数值门。**
   现有 paint/blob/ink 都基于阈值或遮罩，抓不到「平坦区域整体偏 1 档」。
   建议对盒子内部与边框直边段取 modal RGB 做逐通道数值比对（容差 ±1/255），
   并把 #96、#3、#18 作为回归样例。#96 正好是这类缺陷的最小复现用例。
4. **文字亚像素抗锯齿保持现状**：属于平台光栅化差距，改动字形图集风险高、收益低。

## 5. 验证方式（修复后）

- 出图：
  `node tools/render-golden.mjs --case flex-auto-margin --golden out/runtime/flex-auto-margin.json --text --report <tmp>`
  然后用 `pngjs` 读 `out/render/flex-auto-margin/render.png` 做定点探针：
  - `x=300,y=40` 与 `x=250,y=103` 应为 `19,23,27`（允许 ±1）；
  - `x=300,y=60/81/120` 应为 `42,50,64`（允许 ±1）；
  - `x=300,y=82/119` 应为 `19,23,27`（不再有边框渗色）；
  - 文字核心色四种仍为 `#7c8b9c / #ffb03a / #8a94a6 / #c8ff57`。
- 交叉回归：`em-font-size`、`button-center` 的框内众数色应变为 `25,29,34`。
- 常规门不得退化：判定集全量、`runtime-layout --all`、`page-diff` 至少两个尺寸、
  `frame-budget`、`viewport-adapt` 全部保持当前结论。
- 浏览器 smoke：switch-lab #96 的原版/适配版并排看，盒子底色与边框不再有可见色差；
  水果忍者/打砖块中 `.progress-note` 所在的进度条不出现新偏差。
- 看板刷新需在改完并验证后另行决定；本次只写分析，不刷新 `data/`、不 bump gitlink。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/flex-auto-margin/{index.html,style.css,case.js}` | `style.css:10–19` | 用例构造（半透明底色 + 1px 边框 + flex auto margin） |
| `typora/golden/flex-auto-margin.json` | 全文 | Chrome 真盒与计算样式 |
| `typora/out/runtime/flex-auto-margin.json` | — | 运行时表，与 golden 计算值一致 |
| `typora/src/background.js` | 6–25 | `parseColorAlpha()` 返回浮点 alpha |
| `typora/src/gl/renderer.js` | 679、751、774 | `blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)` |
| `typora/src/gl/renderer.js` | 1039–1069 | `fill()`，`snapFrame()` 只在这里用于轴对齐盒子 |
| `typora/src/gl/renderer.js` | 1087–1092 | 圆角等宽等色边框走 `insetFill()` 快路径 |
| `typora/src/gl/renderer.js` | 1321–1359 | `insetFill()`，`:1344` 用未吸附的 `frame(rect)` |
| `typora/src/gl/renderer.js` | 1648–1651 | 背景色 tint 送入 `fill()` |
| `typora/src/text/glyphs.js` | 112–125 | 字形图集，canvas2d 灰度抗锯齿 |
| `typora/src/render-golden.js` | 110–113、129、1721–1722 | 文字填充色、页面底色 clear、边框绘制顺序 |
| `typora/tools/render-golden.mjs` | 25–28、366–397、400–416 | paint/blob 阈值、边缘遮罩、像素差口径 |
| `typora/tools/conformance-typora.mjs` | 36、58–86 | 盒容差 3px 与判定项 |
| `typora/docs/RENDER-GAPS.md` | 43–51 | 平台文字光栅化偏差（已知、无法页内消除） |
| `typora/docs/分析报告/#101 half-pixel-rounded-border 上边框半像素吸附根因分析.md` | 3.4 节 | 分数边框吸附缺口的同源推导 |
| `games/switch-lab/data/report.json` | 2393–2417 | #96 看板结论与用例源码 |
| `games/switch-lab/app.js` | 79、104–107 | 截图以 `width:100%` 展示，1 档偏色在缩放后更容易被察觉 |
| `games/switch-lab/data/flex-auto-margin/*.png` | — | 原版 / 适配版 / 差异截图 |

## 7. 非目标

- 不改渲染器、兼容层、判定用例、golden、运行时表或游戏源码。
- 不刷新 `games/switch-lab/data/`，不 bump 任何 gitlink，不触发部署。
- 不把本次采样用的临时探针脚本写进仓库。
- 本分析只针对 #96 的「框内颜色」；#101 的半像素边框吸附问题不在本文修复范围内。
