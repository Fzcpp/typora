# #101 half-pixel-rounded-border 上边框半像素吸附根因分析

日期：2026-12-09
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、总站均不动）。
观察入口：`games/switch-lab` 看板第 101 例 `half-pixel-rounded-border`。截图由
`typora/tools/conformance-typora.mjs` 产出，`games/switch-lab/tools/refresh.mjs:85–90`
收进 `data/`；判定用例在 `typora/conformance/cases/half-pixel-rounded-border/`。

## 1. 现象

用例构造（见 `index.html:10–11`、`style.css:2–4`）：

```html
<div class="hud" id="half"><button class="view-btn"></button></div>      <!-- 高 73px -->
<div class="hud integer" id="integer"><button class="view-btn"></button></div> <!-- 高 72px -->
```

```css
.hud{display:flex;align-items:center;height:73px;padding:0 12px;background:#13271d;margin-bottom:8px}
.hud.integer{height:72px}
.view-btn{box-sizing:border-box;width:600px;height:38px;padding:0;border:1px solid #a6e15c;border-radius:11px;background:rgba(9,22,19,.74)}
```

38px 按钮在 73px 的 flex 容器里垂直居中，落位 `y=17.5`（半像素）；对照组在 72px 容器里
落位 `y=98`（整像素）。

看板上该例显示**通过**（`paint 0`、`blob 0`、`ink 0`、`rects 0/5`、`maxDelta 0`），
但放大 `reference.png` 与 `typora.png` 对比：半像素那颗按钮的**绿色上边框只有一半亮度**，
下边框被摊成两行半亮度；整像素对照组的四边完全一致。用户反馈的「上面的框 Y 轴坐标还是错误的」
指的就是这条上边框的落位/覆盖率。

## 2. 结论

**不是布局 Y 坐标错了**：golden 盒与运行时表都是 `[12, 17.5, 600, 38]`，`maxDelta = 0`、
`rects = 0/5`，`y=17.5` 与 Chrome 一致；CSS 与编译后的级联结果也正确。

真正原因是 **1px 圆角边框的绘制没有做 Chrome 那样的像素吸附**：

- Chrome 把上边框吸附到 `y=18` 整行满色、下边框吸附到 `y=55` 整行满色；
- typora 的 `border() → insetFill()` 环用未吸附的 `[12,17.5,600,38]` 绘制：上边框只在 `y=18`
  得到 **50% 覆盖**（`89,125,57` = 边框色与按钮底色的中点），`y=17` 完全没有像素贡献；
  下边框在 `y=54`、`y=55` 各得 50% 覆盖；
- 整像素按钮（`y=98`）四边逐像素一致，证明问题只在**半像素边界**被触发。

因此 #101 的 PASS 不能证明缺陷不存在——`case.js:1–5` 自己也写明了这一局限。

## 3. 证据链

### 3.1 布局层无差异

`typora/golden/half-pixel-rounded-border.json:347–352`（Chrome 真盒）与
`typora/out/runtime/half-pixel-rounded-border.json`（运行时表）：

| 节点 | golden layout | 运行时表 layout |
| --- | --- | --- |
| `body/div[1]/button[1]` | `[12, 17.5, 600, 38]` | `[12, 17.5, 600, 38]` |
| `body/div[2]/button[1]` | `[12, 98, 600, 38]` | `[12, 98, 600, 38]` |

`conformance-typora.mjs:36` 的盒容差是 **3px**，`0.5px` 的偏差即使有也会被吞；
这里实际 `maxDelta = 0`。

### 3.2 逐行像素：上边框半亮、下边框摊成两行

`games/switch-lab/data/half-pixel-rounded-border/{reference,typora}.png`，取 `x=300`
（远离圆角，纯直边段），RGB：

| 行 | reference（Chrome） | typora（适配版） | 说明 |
| --- | --- | --- | --- |
| y=17 | `19,39,29` | `19,39,29` | 上方 HUD 底色 |
| **y=18** | **`166,225,92`（满色）** | **`89,125,57`（半色）** | **上边框：缺陷所在** |
| y=19 | `12,26,22` | `12,26,22` | 按钮内部（半透明底色叠 HUD） |
| y=54 | `12,26,22` | `89,125,57`（多出半行） | 下边框被摊开的一半 |
| **y=55** | **`166,225,92`（满色）** | **`89,125,57`（半色）** | **下边框只剩另一半** |
| y=56 | `19,39,29` | `19,39,29` | 下方 HUD 底色 |

`89,125,57` 恰是 `(166,225,92)` 与底色 `(12,26,22)` 的 50% 混合
（`(12+166)/2=89`、`(26+225)/2≈125`、`(22+92)/2=57`），覆盖率精确为 0.5。

整像素对照组：两版在 `y=98`（上）与 `y=135`（下）都是满色 `166,225,92`，无任何差异。

### 3.3 绘制路径与覆盖率计算

1. `src/gl/renderer.js:1087–1092`：四边等宽等色、全 `solid`、有圆角 → 走
   `insetFill(rect, tint, radii, {spread: top})` 的「外圆角环减内孔」快路径。
2. `renderer.js:1022–1025` 定义了 `snapFrame()`（分数边界 `Math.round`），
   `fill()` 在 `renderer.js:1046–1058` 对轴对齐盒子调用它；但
   **`insetFill()` 在 `renderer.js:1344` 用的是未吸附的 `frame(rect)`**。
   于是环的外边界仍在 `17.5 / 55.5`。
3. `INSET_FRAGMENT`（`renderer.js:83–129`）：`v_pos` 以边框盒中心为原点，
   `rounded()` 直边分支（`renderer.js:112`）经 `51355d0` 从硬 `step()` 改成
   `clamp(0.5 - d, 0, 1)` 抗锯齿覆盖。

按 `y=17.5, h=38` 计算（中心 `36.5`，外框半高 19，内孔半高 18）：

| 像素中心 | `v_pos.y` | 外框 coverage | 内孔 coverage | 环 coverage |
| --- | --- | --- | --- | --- |
| y=17.5 | -19 | 0.5 | 0 | 理论 0.5，但该行压在 quad 边界上，实测没有任何片元贡献 |
| y=18.5 | -18 | 1 | 0.5 | **0.5** |
| y=54.5 | 18 | 1 | 0.5 | **0.5** |
| y=55.5 | 19 | 0.5 | 0 | **0.5** |

即：上边框丢掉一半（`y=17` 无贡献、`y=18` 只剩 0.5），下边框摊成两行 0.5。
Chrome 则是对每条边做像素吸附（上 `ceil(17.5)=18`、下 `floor(55.5)=55`），
得到两个整像素满色行。

### 3.4 历史修复状态

`51355d0`（HANDOFF 第二段更新）把 `step()` 改成 `clamp(0.5-d,0,1)`，并新增 100/101 两例。
这一步让上边框**从完全消失变成半可见**，但没有解决半像素吸附本身。
`games/switch-lab` 的 `edc8bcf`（刷新于 23:35，晚于 `51355d0` 的 23:31）确认数据反映的是当前代码；
`site/typora/src/gl/renderer.js:112` 的构建产物也包含该修改。

### 3.5 为什么判定集仍然绿

| 门 | 为什么看不见 |
| --- | --- |
| 盒/结构 | 容差 3px，且 golden 与运行时表本来都是 `17.5`，`maxDelta=0`、`rects=0/5` |
| paint / blob | `tools/render-golden.mjs:366–397` 把参考图的强梯度像素（正是边框行）两边都涂白，与 `includeAA:false` 同口径 |
| ink | `render-golden` 的墨迹剖面只对文本行带计算，这条 1px 边框不参与 |
| 用例自觉 | `case.js:1–5` 明确写「缺口只有 1px 高，边缘遮罩会把整行盖白，paint/blob 口径抓不到它；不要用本例 PASS 证明该缺陷不存在」 |

所以看板的「通过 101/101」是一个**量具盲区**，不是该缺陷已修复的证据。

## 4. 修复方向（本次不实施）

1. **推荐：在绘制端吸附，而不是改布局。**
   在 `border()` 的 axis-aligned 圆角环分支，先把 `rect` 按 `fill()` 的 `snapFrame()` 吸附
   （`[12,17.5,600,38] → [12,18,600,38]`，外边界 `18/56`），再交给 `insetFill()`。
   此时内孔上/下沿在 `19/55`，`y=18` 与 `y=55` 的像素中心分别得到
   `outer=1, hole=0` → 单行满色，与 Chrome 一致；整像素按钮不变。
   **必须限定在该分支**：`insetFill()` 还被内阴影、圆角裁剪、背景等调用，全局吸附会引入回归。
2. **备选：着色器像素中心吸附。** 把小数边界偏移作为 uniform 传入，在 `rounded()` 取样前吸附；
   改动面更大，风险高于方案 1。
3. **不要改布局内核或游戏 CSS。** 前者会改变 golden 盒口径（判定集期望 `y=17.5`），
   后者违反「不改游戏源码、兼容能力放共享层」的约束。

## 5. 验证方式（修复后）

单靠 `paint/blob` 不够，必须加定点像素探针：

- 用 `node tools/render-golden.mjs --case half-pixel-rounded-border --golden out/runtime/half-pixel-rounded-border.json --text --report <tmp>` 出图后，用 `pngjs` 读
  `out/render/half-pixel-rounded-border/render.png`：
  - `x=300, y=18` 应等于 `166,225,92`（满色，允许 ±2）；
  - `x=300, y=54` 应等于 `12,26,22`（内部色，不能再有半行）；
  - `x=300, y=55` 应等于 `166,225,92`；
  - 整像素对照 `y=98 / y=135` 保持满色。
- 常规门不得退化：判定集 101/101、运行时表 100/101（已知 2px）、`page-diff` 至少两个尺寸、
  帧预算 PASS、视口自适应 PASS。
- 浏览器 smoke：羊了个羊关卡内「俯视」按钮四边完整，放大对比原版与 Typora。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/half-pixel-rounded-border/{index.html,style.css,case.js}` | 全文 | 用例构造与盲区声明 |
| `typora/golden/half-pixel-rounded-border.json` | 347–352、649–654 | 半像素 / 整像素两个按钮的 Chrome 真盒 |
| `typora/out/runtime/half-pixel-rounded-border.json` | — | 运行时表，盒与 golden 一致 |
| `typora/src/gl/renderer.js` | 83–129 | `INSET_FRAGMENT`，环覆盖率计算 |
| `typora/src/gl/renderer.js` | 1022–1058 | `snapFrame()` 与 `fill()` 的吸附口径（对照） |
| `typora/src/gl/renderer.js` | 1087–1092 | 圆角等宽等色边框走 `insetFill()` |
| `typora/src/gl/renderer.js` | 1321–1358 | `insetFill()`，本例未吸附的入口 |
| `typora/tools/render-golden.mjs` | 366–397 | 边缘遮罩，解释 paint/blob 为何为 0 |
| `typora/tools/conformance-typora.mjs` | 36、58–86 | 盒容差 3px 与通过判据 |
| `games/switch-lab/data/report.json` | 2518–2542 | #101 看板结论与用例源码 |
| `games/switch-lab/data/half-pixel-rounded-border/*.png` | — | 原版 / 适配版 / 差异截图 |
| `docs/HANDOFF.md`（总站） | 14 | `51355d0` 修复与新增 100/101 的记录 |

## 7. 非目标

- 不改任何游戏源码（含 `sheep-sheep` 的 `.icon-btn.view-btn`）。
- 不改判定用例的期望值、不改 golden、不 bump 总站 gitlink。
- 不把本次分析用的临时探针脚本写进仓库。
