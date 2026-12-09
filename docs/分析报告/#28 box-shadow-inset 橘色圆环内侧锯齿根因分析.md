# #28 box-shadow-inset 橘色圆环内侧锯齿根因分析

日期：2026-12-10
范围：只分析，不改代码（用例、golden、渲染器、兼容层、判定集、看板数据、gitlink 均不动）。
观察入口：`games/switch-lab` 看板第 28 例 `box-shadow-inset`。判定用例在
`typora/conformance/cases/box-shadow-inset/`，三张截图由 `typora/tools/conformance-typora.mjs`
产出、`games/switch-lab/tools/refresh.mjs` 收进 `data/`（`data/report.json` 的
`updatedAt = 2026-12-09T15:35:12.830Z`，数据反映的是 12-09 晚间的渲染器）。

## 1. 现象

用例构造（`conformance/cases/box-shadow-inset/style.css:5–8`）里，被吐槽的是第二个元素
`.ring`：80×80、`border-radius: 50%` 的绿圆，外挂一圈橙色 spread 阴影和一圈深色 inset 阴影。

```css
.ring { width: 80px; height: 80px; margin: 20px; border-radius: 50%; background: #2fbf71;
  box-shadow: 0 0 0 8px rgba(255, 159, 67, 0.65), inset 0 0 0 6px #0b0f14; }
```

按 golden 的几何（`golden/box-shadow-inset.json:332–476`），元素盒是 `[20,220,80,80]`、
圆心 `(60,260)`，三条边界的半径分别是：

| 边界 | 半径 | 来源 |
| --- | --- | --- |
| 橙色环外沿 | 48 | 外阴影 spread 8（40+8） |
| **橙色环内沿 / 深色环外沿** | **40** | 边框盒（元素圆） |
| 深色环内沿 | 34 | inset spread 6（40−6） |

看板上该例**全绿**（`games/switch-lab/data/report.json:694–716`）：

```
paint 0 · blob 0 · ink 0 · rects 0 · compared 3 · maxDelta 0 · text 0
```

把两张截图在环区域放大 6 倍对比：参考图三条边界都是平滑圆；适配图的**橙色环内沿**
（橙/深交界）是明显的硬台阶，尤其在圆顶、圆底等近水平段出现长直边再跳变，深色环的
两条边界也跟着显得多边形化。用户说的「橘色圆环内侧锯齿感」就是这一圈。

## 2. 结论

**不是布局或圆角半径算错，也不是圆角着色器没做抗锯齿。** `rect`、`layout`、`radii` 与
golden 完全一致（40px 真圆，半径 48/40/34 都对），`FRAGMENT` 的 SDF 覆盖率
`clamp(0.5 - d, 0, 1)` 也在工作——橙色环**外沿**和深色环两侧都有正常的过渡像素。

真正原因是**橙色环内沿不是画出来的，而是被「擦」出来的，而擦除是二值的**：

`drawShadow()`（`src/gl/renderer.js:1361–1394`）先把 spread 后的圆（半径 48）画进 `targetA`，
再用 `gl.blendFunc(gl.ZERO, gl.ZERO)` + `fill(rect, [0,0,0], radii, 1)` 把边框盒圆（半径 40）
从 `targetA` 里清零（`:1385–1389`），最后 `composite()` 到 `sceneTarget`。`ZERO/ZERO` 的混合
公式是 `dst = src*0 + dst*0 = 0`：着色器只要没 `discard`，该像素的 RGBA 就被**整颗清零**，
着色器算出的覆盖率 `a` 被完全无视。而 `FRAGMENT` 只在 `a <= 0` 时 `discard`（`:78`），圆的
覆盖率是 `clamp(0.5 - d, 0, 1)`（`:67`），`a > 0` 一直持续到 `d = 0.5`——也就是**半径 40.5**。

于是：

- Chrome 把外阴影按边框盒做**带抗锯齿的裁剪**：半径约 39.5–40.5 之间有一圈部分覆盖的
  橙色像素，橙→深的过渡是软的；
- 适配版是**半径 40.5 处的一刀二值切断**：40.5 以内全清、以外全留，没有部分覆盖，而且
  比真实边界外扩了 0.5px。

圆的边缘相对像素网格时而穿过像素中心、时而从缝里过。Chrome 在穿过中心的行给出半透明
过渡，二值切断则在同样的行直接由橙跳深——沿圆周看就是一列列的硬台阶，即肉眼所见的锯齿。

一句话：`fill()` 的 SDF 抗锯齿在**绘制**路径上生效，但外阴影的内沿走的是**擦除**路径，
`ZERO/ZERO` 把这份覆盖率丢掉了。

## 3. 证据链

### 3.1 几何层没有差异

`golden/box-shadow-inset.json:338–343` 的 `rect` 是 `[20,220,80,80]`，`:404–421` 的
`borderRadius` 是 `50%`，`:379` 的 computed `boxShadow` 与 CSS 声明一致。判定集
`maxDelta = 0`、`rects = 0`（`report.json:701–703`），容差 3px（`conformance-typora.mjs:36`）。
`fill()` 对真圆按原始分数边界 + 取整直径画（`:1049–1058`），圆心 `(60,260)`、半径 48/40
都是对的。几何无从解释锯齿。

### 3.2 逐像素：差异全部集中在橙色环内沿

用 `pngjs` 对 `games/switch-lab/data/box-shadow-inset/{reference,typora}.png`（均 800×600）
逐点比对：

- 全图 6294 个像素不同，其中 **5998 个只是 ±1 的取整差**；
- 环区域（x 6–114、y 206–314）里通道差 > 10 的像素有 **172 个**，按到圆心距离分桶：
  `r > 42`（橙环主体）0 个、`39 ≤ r < 42`（**橙环内沿**）**172 个**、`r < 39` 0 个。
  最大差 151，全部落在这一圈。即差异**精确地**只发生在橙/深交界。
- 用**像素中心**（`x+0.5, y+0.5`）量半径，这些点落在 40.2–41.1，与理论切断半径 40.5 吻合。

定点剖面（列 x=51，即圆心左上方近水平段）：

```text
 y    中心半径   reference          typora
 218    43.0     170,110,53         170,110,53     ← 橙环主体，一致
 219    42.0     170,110,53         170,110,53     ← 橙环主体，一致
 220    40.4     144,107,54          14,29,29      ← 参考是半覆盖橙，适配版是深色
 221    39.4      11,15,20           11,15,20      ← 深色环，一致
```

`144,107,54` 是橙 `170,109,51` 与深 `11,15,20` 的部分混合；适配版同一像素已被擦成深色。
另一列 x=45 的 y=222（中心半径 40.2）同样是参考 `98,98,55`（部分橙）对适配 `15,41,32`（深）。

对照**外沿**（列 x=51、y=212，中心半径 48.8）两边都是 `54,49,52`——外沿的半覆盖过渡完好。
这证明 `fill()` 的 SDF AA 本身正常，问题只在内沿的擦除。

再看圆顶正中的列 x=60：y=219（中心半径 41.0）两边都是满橙，y=220（中心半径 40.0）两边
都是深色，恰好没有差异——因为这里边界落在两行像素之间，二值切断与抗锯齿的结果一致。
**差异只在边界穿过像素中心的方位出现**，这正是「沿圆周一段平滑、一段跳变」的锯齿成因。

### 3.3 绘制路径：覆盖率在哪一步丢掉

1. `draw()` 按 CSS 阴影顺序倒序画：外阴影在背景之前（`renderer.js:1632–1637`）。
2. `drawShadow()` 把 orange tint 以 `tint[3] = 0.65` 画进 `targetA`：
   `srect = [12,212,96,96]`、`sradii = 48`，`fill()` 用 `FRAGMENT`（`:42–81`）的
   `clamp(0.5-d,0,1)` 算出外沿半透明像素——这一步没问题。
3. `:1385–1389` 擦除：`gl.blendFunc(gl.ZERO, gl.ZERO)` 后 `fill(rect=[20,220,80,80], radii=40)`。
   着色器仍按 SDF 给出 `a`，但混合把 `dst` 整颗写 0；`a > 0` 的判定边界是 `d = 0.5`，
   于是有效擦除半径变成 40.5，且没有部分覆盖。
4. `:1390–1391` `composite(targetA.texture)` 用 `SRC_ALPHA / ONE_MINUS_SRC_ALPHA`
   （`:1292–1305`）把结果贴上 `sceneTarget`——此时橙环内沿已经是二值的了。
5. 之后才画绿色背景圆（`:1649–1651`）和深色 inset 环（`:1656–1714`，走 `INSET_FRAGMENT`
   `:83–129`，`a = outer * (1 - hole)`，本身有解析 AA）。绿/深边界是软的，但紧贴着的橙环
   内沿是硬的，对比之下更显锯齿。

注：`:1698` 的「只带偏移的内阴影」也用了同样的 `ZERO/ZERO` 二值擦除，是同一机制的潜在
同类点；本例的深色 inset 带 `spread=6`，走 `:1704` 的 `insetFill()`，不受影响。

### 3.4 为什么三道判定门全绿

| 门 | 为什么看不见 |
| --- | --- |
| 盒 / 结构 | golden 与运行时表的 `rect`/`layout`/`radii` 一致，`maxDelta = 0`、`rects = 0` |
| paint / blob | `render-golden.mjs:366–397` 对参考图强梯度（相邻通道差 > 8）像素在**两张图上都涂白**，`:401` 的 `pixelmatch` 又默认 `includeAA: false`；橙环内沿正是强梯度带，涂白后 `changed = 0` |
| ink | 墨迹只对文本行带计算，本例无文字 |
| 阈值 | 172 个大差像素 / 480000 ≈ **0.036%**，远低于 `paintMax = 0.5%`（`conformance-typora.mjs:37`）与 `blobMax = 16`；`page-diff.mjs` 的 2% 阈值同样够不着 |

这与 #17、#83、#101 记录的是同一套「边缘被涂白 + 比例门限」盲区：常规工具链里没有任何
一道门会因为「一条圆边少了抗锯齿过渡」变红。

### 3.5 历史对照：擦除本身是一次修复

| 时间 | 提交 | 事件 |
| --- | --- | --- |
| 12-09 00:27 | `6918200` | 为修外阴影透过半透明背景（羊了个羊面板内部被压暗 `(5,6,4)`）引入边框盒内侧 `ZERO/ZERO` 擦除，页面差异 5.14% → 4.85%，判定集 86 → 89 |
| 12-09 03:59 | `265f5a8` | 引入整帧离屏 `sceneTarget`（与 #17 的 MSAA 回归同一提交） |
| 12-09 15:35 | 看板 `updatedAt` | 截图反映的是上述代码 |

`6918200` 的提交说明强调「不裁的话半透明背景会把暗阴影透上来」，方向是对的；但 `ZERO/ZERO`
是把「按覆盖率的裁剪」实现成了「二值裁剪」，顺手丢掉了无模糊 spread 阴影的内沿抗锯齿。
它让页面级平均差异下降，却在局部留下这圈硬边——总量门限看不见，肉眼能看见。

## 4. 修复方向（本次不实施）

1. **推荐：让擦除尊重覆盖率。** 把 `:1388` 的 `gl.blendFunc(gl.ZERO, gl.ZERO)` 换成
   `gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA)`。
   `fill()` 写出的 src alpha 正是边框盒覆盖率 `a`，于是 `dst *= (1 - a)`：半径 ≤39.5 全擦、
   ≥40.5 全留、中间按覆盖率部分保留，与 Chrome 的裁剪一致。`:1698` 的偏移型 inset 擦除
   同理。改动只在擦除的混合因子，不动几何、着色器和阴影模糊。
2. **备选：在阴影 FBO 里用裁剪路径代替「画完再擦」。** 直接按边框盒覆盖率生成阴影环带，
   可同时避免擦除的两次全屏绘制；但要重做 `drawShadow` 的合成流程，风险高于方案 1。
3. **不推荐：** 调大 `blur`、把橙色改全不透明、或改 `radii`/`srect` 来「掩盖」锯齿——
   这些只会改变现象或破坏 golden 口径，没有修到覆盖率丢失。
4. **不要改布局内核、golden、用例 CSS 或看板数据。** 几何本来就是对的，改它们只会破坏
   判定口径，并违反「兼容能力放共享层」的约束。

## 5. 验证方式（修复后）

现有 `paint/blob/ink` 与判定集**不能**作为修复证据（修复前后都是 0）。需要直接量边缘：

- 用 `pngjs` 对 `out/render/box-shadow-inset/render.png` 重跑 §3.2 的统计：环区域
  `39 ≤ 中心半径 < 42` 的通道差 > 10 像素应从 172 降到接近 0；列 x=51 的 y=220 应从
  `14,29,29` 回到接近 `144,107,54`。
- 定点剖面：x=51/x=45 等边界穿过像素中心的列，应重新出现 `144,107,54`、`98,98,55`
  这样的部分覆盖色，而不是直接跳到深色。
- 常规门不得退化：判定集仍全绿、`runtime-layout --all`、`page-diff` 至少两个尺寸、
  `frame-budget`、`viewport-adapt` 全部保持当前结论；重点看 `page-baseline.json` 的平均
  通道差——`6918200` 当年靠这次擦除把 5.14% 降到 4.85%，改成按覆盖率擦除后应维持或更好。
- 浏览器 smoke：switch-lab #28 并排对比，橙环内沿与深环边界都平滑；真实游戏里带 spread
  的外阴影（如半透明面板）内侧没有漏光、也没有新增硬边。
- 看板数据刷新需在修完并验证后另行决定；本次只写分析，不刷新 `data/`、不 bump gitlink。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/box-shadow-inset/{index.html,style.css,case.js}` | `style.css:5–8` | 用例构造：蓝卡 + 橙环绿圆 |
| `typora/conformance/README.md` | 95 | #28 的 PASS 口径（环带画法、`max(0,R−spread)`） |
| `typora/golden/box-shadow-inset.json` | 332–476、338–343、379、404–421 | Chrome 真盒：圆心 `(60,260)`、`50%` 圆角、computed `boxShadow` |
| `typora/src/gl/renderer.js` | 42–81、63、67、78 | `FRAGMENT`：直边 `step()`、圆 `clamp(0.5-d,0,1)`、仅 `a<=0` 时 `discard` |
| `typora/src/gl/renderer.js` | 83–129 | `INSET_FRAGMENT`：`outer * (1 - hole)`，深色环自身有解析 AA |
| `typora/src/gl/renderer.js` | 1039–1070、1049–1058 | `fill()`；真圆按原始分数边界 + 取整直径 |
| `typora/src/gl/renderer.js` | 1292–1305 | `composite()`：`SRC_ALPHA / ONE_MINUS_SRC_ALPHA` |
| `typora/src/gl/renderer.js` | 1361–1394、1373、1385–1389 | `drawShadow()`：spread 圆 + **二值擦除**（根因） |
| `typora/src/gl/renderer.js` | 1632–1637、1649–1651、1656–1714、1698 | 阴影/背景/inset 的绘制顺序；偏移型 inset 的同类擦除 |
| `typora/tools/render-golden.mjs` | 366–397、400–403 | 边缘强梯度涂白 + `pixelmatch` 默认 `includeAA:false` |
| `typora/tools/conformance-typora.mjs` | 34–41 | `paintMax=0.5%`、`blobMax=16`、`inkMax=0.5` 判据 |
| `typora/docs/RENDER-GAPS.md` | 89–91 | 抗锯齿/覆盖率修复的历史记录 |
| `games/switch-lab/data/report.json` | 694–716 | #28 看板结论、截图路径与用例源码 |
| `games/switch-lab/data/box-shadow-inset/*.png` | — | 原版 / 适配版 / 边缘遮罩截图 |
| `typora` commit `6918200` | — | 引入 `ZERO/ZERO` 擦除的修复提交 |

## 7. 非目标

- 不改渲染器、兼容层、判定用例、golden、运行时表、看板数据；不 bump 任何 gitlink、不触发部署。
- 不把本次统计用的临时脚本写进仓库。
- 本分析只针对 #28 的「外阴影被二值擦除导致橙环内沿丢抗锯齿」；#17 的变换图形边缘无覆盖率
  属于离屏 FBO 单采样问题，两者机制不同，不归到本例。
