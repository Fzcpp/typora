# #16 border-sides 虚线与原版未严丝合缝根因分析

日期：2026-12-10
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、看板数据、总站均不动）。
观察入口：`games/switch-lab` 看板第 16 例 `border-sides`。截图由
`typora/tools/conformance-typora.mjs` 产出，`games/switch-lab/tools/refresh.mjs:85–90`
收进 `data/`；判定用例在 `typora/conformance/cases/border-sides/`。
用户反馈：「虚线咱们跟原版没有严丝合缝」。

## 1. 现象

用例构造（`conformance/cases/border-sides/style.css:1–5`）：

```css
body{margin:0;padding:20px;background:#0b0f14;font:13px/20px sans-serif;color:#e6edf3}
.mixed{...border-top:6px solid #e4572e;border-right:2px solid #2d6cdf;...}
.asym {...border:8px solid #e4572e;border-radius:10px 0 20px 4px}
.divider{border-top:3px dashed #2d6cdf;margin:10px 0}
```

唯一的虚线是 `.divider`：Chrome 真盒 `[20, 204, 760, 3]`（`golden/border-sides.json:499–643`），
运行时表完全一致（`maxDelta=0`、`rects=0/5`），所以**布局和盒模型没有问题**，差的是边框绘制。

看板上该例显示**通过**：`paint 0`、`blob 3`、`ink 0`、`inkMass 0`、`rects 0/5`、`maxDelta 0`
（`games/switch-lab/data/report.json:393–417`、`typora/verify-output/conformance-typora/report.json:258–273`）。
但放大 `reference.png` 与 `typora.png`：左端前十几段严丝合缝，越往右虚线越往右错，
到最右端原版是一段完整的 6px 蓝线，适配版只剩 4px，明显「没对齐」。

## 2. 结论

**看板的 PASS 是量具盲区，不是虚线一致。** 根因是无圆角 `side()` 的虚线用
**固定 `3×边框宽 = 9px` 周期 + 每段 `Math.round` 吸附**，而 Chrome 是
**段长固定 6px、间距分数化 2.976px**。760px 长边累积出约 **2px 相位漂移**，
最后一段被截短 2px；同时 Chrome 段端有亚像素抗锯齿，我们只有硬边。

一句话：**段长对了，周期错了，误差沿长边累积，而判据把误差所在的端点像素涂白了。**

## 3. 证据链

### 3.1 逐段起点对照（y=204 中线，蓝色像素判定：B>120 且 B>R+60、G<160）

对 `games/switch-lab/data/border-sides/{reference,typora}.png` 逐 x 扫描段起点：

| 量 | reference（Chrome） | typora（适配版） |
| --- | --- | --- |
| 段数 | 85 | 85 |
| 段长 | 6px（另有 22 段因 AA 边缘量到 7px） | 84 段 6px + 末段 4px |
| 段起点（前 16 段） | `20,29,38,…,155`（步长 9） | 完全相同 |
| 第 17 段起 | `163`（步长变 8） | `164`（仍是 9）→ **相位 +1px** |
| 第 58→59 段 | `532→540`（步长变 8） | `533→542`（仍是 9）→ **相位 +2px** |
| 末段 | `774–779`（完整 6px） | `776–779`（被裁到 **4px**） |
| 间距（整数采样） | 交错出现 3px / 2px（24 处 2px） | **84 个间距全是 3px** |
| 蓝色像素总数 | 532 | 508（少 24 = 2px 截短 + 22 处 AA 边缘） |

相对偏移序列（typora − reference，按段序号）：**0 ×16 → +1 ×42 → +2 ×27**。
这不是随机抖动，是单调累积漂移，方向、拐点与「周期差 0.024px × 段号」完全吻合。

### 3.2 Chrome 口径反推

把段长锁死为 `2×3px=6px`，用 760px 边长反推：

```
85 段 × 6px = 510px
84 个间距 = 760 − 510 = 250px → 每隙 250/84 = 2.97619px
周期 = 6 + 2.97619 = 8.97619px（不是 9px）
```

`85×6 + 84×2.97619 = 760px`，正好铺满，末段仍是完整 6px。
分数间距落到整数像素上时，就表现为参考图里「3,3,3…,2,2,2…,3…」的交错步长
（22 处 7px 段是段端亚像素覆盖被我的蓝色阈值吃到），与实测一致。

我们这边：`85×6 + 84×3 = 762px`，比 760px 多 2px → 末段被裁到 4px。
漂移量 `84 × (9 − 8.97619) = 2.016px`，与实测末段 +2px 完全一致。

### 3.3 绘制路径

判定集走 gl2 管线：`conformance-typora.mjs:100` → `tools/render-golden.mjs` →
`src/render-golden.js` → `src/gl/renderer.js`，**不是** `compat/src/ui/painter.js`。

`renderer.js` 的无圆角虚线分支（`:1167–1192`）：

1. `:1180` `const period = width * 3` —— 周期恒为 9px；
2. `:1183` `for (offset = 0; offset < length; offset += period)` —— 每段起点按整数周期推进；
3. `:1184` `dash = Math.min(width * 2, length - offset)` —— 段长 6px 是对的；
4. `:1186–1187` 每段起点/终点 `Math.round`，没有亚像素覆盖，也没有「按边长摊开间距」；
5. `:1190` `fill()` 画轴对齐硬边矩形，段端没有 AA。

`dashPattern()`（`:392–401`）同样返回 `[2w, w]`，圆角兜底分支（#100）也复用它，
所以 #100 报告里「四边相位不归零、角区实心」的问题与本例同根：都把周期当成整数宽度。

### 3.4 为什么判据给 PASS

`tools/render-golden.mjs:366–397` 在 pixelmatch 之前做「参考图强梯度边缘遮罩」：
若相邻像素色差 >8，就把两张图的这两个像素**都涂白**。虚线的每一段首尾都恰好是强梯度，
于是**相位差异唯一可见的位置被整片涂白**；段内部在两版里都是同样的蓝色，pixelmatch 看不到差异。

- `paint 0`：剩下的真实差异只有最右端一小截（diff 图右端那条细红线），
  约 20px / 480000px = 0.004%，`round(...,4)` 后记作 0；`paintMax=0.5%` 自然通过；
- `blob 3`：非遮罩区里最大连通块只有 3px，`blobMax=16px`，通过；
- `ink 0` / `inkMass 0`：段内墨迹剖面完全一致（内部像素 Indeed 相同），只有端点在错；
- `maxDelta 0`：盒布局本来就对。

`typora/verify-output/conformance-typora/border-sides/diff.png` 印证了这一点：
整条分隔线是一排白色描边（被遮罩涂白），**只有最右端一小段红色**——那就是未被遮罩吞掉的真实差异。

### 3.5 与既有记录、代码注释的对照

- `docs/RENDER-GAPS.md:81` 早有记录：「#16 虚线段数差一段……长边上 Chrome 的逐段吸附与我们的定周期
  会积累偏差。试过『按边长摊平』反而 702→1335px，已回退，待做：复刻 Chrome 的逐段吸附」。
  本次实测把「积累偏差」量化为 +2px，把「差一段」定位为**末段被裁成 4px**。
- `renderer.js:1179–1182` 的注释说「实测前 20 段与 Chrome 逐段对齐；长边上的偏差来自 Chrome
  的逐段吸附，不这么做会累积成 167 处 1px 差异」。这与本次实测**方向相反**：
  Chrome 并没有逐段取整（它的间距是 2.976px），逐段 `Math.round` 的正是我们；
  167 处 1px 差异就是 85 段×2 个端点附近被涂白的那些像素。该注释描述了现象，
  但把因果归错了对象，不能当作「已对齐」的依据。
- `git blame` 显示这段注释和 `Math.round` 来自 `980ee88`（2026-12-08）：当时先是「按边长摊平周期」
  使可见差异 702→1335px 被回退，再加了逐段取整把差异压到约 167 处 1px。
  注意「摊平周期」失败不等于「摊平间距」失败：前者把周期也改成了 `length/count`，
  段长会变成 5.96px 并挪动首段；正确做法是**只摊间距、锁死段长 6px 和首段相位**。
- `compat/src/ui/painter.js:984–1002` 的 canvas 实现写对了口径（「段长固定、间距按边长摊开，
  760px/3px = 85 段×6px + 84 隙×2.976px」），但它不在 gl2 判定管线里，不能直接拿来用。

## 4. 影响范围

- 判定集 #16 本身永远 PASS，看板无法暴露这条偏差。
- 同一条无圆角 `side()` 分支服务所有非圆角 `dashed` 边框；真游戏里
  `games/sheep-sheep/styles.css:228` 的 `2px dashed rgba(255,255,255,.16)` 等会走同一路径，
  长边上同样有累积漂移，只是低 alpha + 边缘遮罩让所有门都看不见。
- 圆角 `dashed` 是另一条分支（`:1100–1165`），问题更严重，详见同目录 #100 报告；
  两处应一起按「沿边框路径按周长推进」的统一算法处理。

## 5. 修复方向（本次不实施）

1. **先补量具**：给 #16 单独加一条几何判据——沿分隔线中线采样 85 个段起点，
   检查段长=6px、间距≈2.976px、首段=20、末段不被裁短；或只对 #16 降低阈值并关掉该例的边缘遮罩。
   **不要全局放宽 pixelmatch 阈值**，否则会削弱其余用例。
2. **渲染端只摊间距、不摊周期**：`dashLength = 2×width` 固定，
   `gap = (length − count×dashLength) / (count−1)` 取分数（`count = round(length/(3×width))+1`），
   按 `offset = index×(dashLength+gap)` 画段；首段相位保持 0，末段自然落在 760px 边界内。
3. **补段端亚像素覆盖**：`Math.round` 改成按分数边界绘制（或 shader 里按覆盖率裁剪），
   让 22 处 AA 边缘与参考图一致；不要只把整数周期改成分数但仍逐段取整。
4. **与 #100 统一**：圆角场景要把弧长计入虚线路径、跨角切段、四边相位连续，
   不能把角区整块画实心；保留 `parseColorAlpha()` 的 alpha。
5. **不要改布局内核、golden 或游戏 CSS**：本例盒布局本来就对，改这些会破坏判定口径，
   并违反「不改游戏源码、兼容能力放共享层」的约束。

## 6. 验证方式（修复后）

- 定点像素探针：对 `verify-output/conformance-typora/border-sides/adapted.png` 与
  `verify-output/conformance/border-sides/reference.png`，沿 y=204 取蓝色段起点，
  要求首段 `20–25`、第 17 段回到 `163`、第 59 段 `540`、末段 `774–779`，
  段起点偏移序列全为 0，蓝色像素总数回到 532。
- diff 图右端的红线消失，整条分隔线只剩被遮罩涂白的描边。
- 常规门不得退化：判定集 101/101、运行时表 100/101（已知 2px）、`page-diff` 至少两个尺寸、
  帧预算 PASS、视口自适应 PASS；若改了量具，确认其余用例读数不变。
- 浏览器 smoke：羊了个羊空槽、其它 `dashed` 边框的虚线节奏与原版一致；
  刷新 `games/switch-lab` 的 `data/` 后再看板验收。

## 7. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/border-sides/{index.html,style.css,case.js}` | style.css:5 | 用例构造（`.divider` 3px dashed 760px） |
| `typora/golden/border-sides.json` | 499–643 | Chrome 真盒 `[20,204,760,3]` 与 `borderTopStyle:"dashed"` |
| `typora/src/gl/renderer.js` | 392–401 | `dashPattern()` 固定 `[2w,w]` |
| `typora/src/gl/renderer.js` | 1167–1192 | 无圆角 `side()` 虚线分支：固定 9px 周期 + 逐段 `Math.round`，本例根因 |
| `typora/src/gl/renderer.js` | 1100–1165 | 圆角 + 非实线分支，#100 同根问题 |
| `typora/compat/src/ui/painter.js` | 965–1014 | canvas 版「间距摊开」的正确口径（不在 gl2 管线里） |
| `typora/tools/render-golden.mjs` | 366–397、400–415 | 边缘遮罩涂白 + `pixelmatch(threshold=0.12)` + `blobDelta=32` |
| `typora/tools/conformance-typora.mjs` | 34–41、119–148 | paint/blob/ink 判据与盒对比 |
| `games/switch-lab/data/report.json` | 393–417 | #16 看板结论与用例源码 |
| `typora/verify-output/conformance-typora/border-sides/{adapted,diff}.png` | — | 适配版 / 差异截图；diff 右端红线是唯一未遮罩差异 |
| `games/switch-lab/data/border-sides/{reference,typora}.png` | — | 原版 / 适配版截图（本次逐段测量对象） |
| `typora/docs/RENDER-GAPS.md` | 81（#16） | 「虚线段数差一段、摊平周期回退」的既有记录 |
| `typora/docs/分析报告/#100 radius-dashed-alpha-border 虚线分段与原版不一致根因分析.md` | 全文 | 圆角虚线同类问题与修复方向 |

## 8. 非目标

- 不改任何游戏源码、兼容层、渲染器、判定集或看板数据。
- 不改 golden、不改用例期望、不 bump 总站 gitlink。
- 不把本次分析用的临时像素探针脚本写进仓库。
- 不触碰 `typora/` 工作区里其他会话未提交的改动。
