# #100 radius-dashed-alpha-border 虚线分段与原版不一致根因分析

日期：2026-12-09
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、看板数据、总站均不动）。
观察入口：`games/switch-lab` 看板第 100 例 `radius-dashed-alpha-border`。截图由
`typora/tools/conformance-typora.mjs` 产出，`games/switch-lab/tools/refresh.mjs:85–90`
收进 `data/`；判定用例在 `typora/conformance/cases/radius-dashed-alpha-border/`。

## 1. 现象

用例构造（`index.html:10–17`、`style.css:1–3`）：6 个 110×110 的空槽，
`border:8px dashed rgba(255,255,255,.12)`、`border-radius:12px`，用大槽放大面积。

看板上该例显示**通过**（`paint 0`、`blob 0`、`ink 0`、`rects 0/8`、`maxDelta 0.01`），
但放大 `reference.png` 与 `typora.png`：虚线的**分段节奏不一致**——原版的虚线跨过圆角继续走，
适配版四个角是整块实心、四边虚线从切线处重新开始，且间距略宽，越往后错位越明显。
`typora-diff.png` 里每个虚线段周围都有明显的轮廓线，正是这些差异被画了出来，但没有计入判据。

## 2. 结论

**看板的 PASS 是量具盲区，不是虚线一致。**

两个独立缺陷叠加：

1. **圆角没有参与虚线**：`renderer.js:1132–1136` 把四个圆角区当实心环整块画掉；原版的虚线
   沿边框路径跨角连续，角上既有段也有缺口。
2. **直段相位与周期不对**：`renderer.js:1138–1160` 每条边从切线起算、`dashPattern()`
   固定返回 `[2×width, 1×width]`（8px 边框 → 16px 段 + 8px 间距，周期 24px）；
   原版实测段长 16px、间距约 7.5px（周期约 23.5px），且各边相位不同、不归零。

因此第一个虚线段被「实心角 + 16px 段」连成约 25.5px 的长条，后续每段相对原版漂移
0.5px 左右；左侧累计到 +5～6px。

## 3. 证据链

### 3.1 四边虚线起点逐段对照

对 `games/switch-lab/data/radius-dashed-alpha-border/{reference,typora}.png`，沿四条边中线
（上 `y=20`、下 `y=138`、左 `x=20`、右 `x=131`）取 50% 灰度交点（底色约 R=13、边框约 R=42，
阈值 R=27.5），分数位置单位 px，只列第一个槽：

| 边 | reference（Chrome） | typora（适配版） |
| --- | --- | --- |
| 上 | 26.7, 51.0, 74.3, 97.7, 121.3 | 18（实心角+段连体）, 51.5, 75.5, 99.5, 122.5 |
| 下 | 26.0, 49.5, 72.7, 96.3, 119.7 | 19（连体）, 51.5, 75.5, 99.5, 122.5 |
| 左 | 23.0, 46.7, 70.3, 93.7, 117.0 | 18（连体）, 51.5, 75.5, 99.5, 123.5 |
| 右 | 18.0, 36.0, 59.5, 83.0, 106.5, 129.7 | 19（连体）, 51.5, 75.5, 99.5, 123.5 |

| 量 | reference | typora |
| --- | --- | --- |
| 段长 | 16.0px（=2×边框宽） | 16.0px |
| 间距 | 7.3–7.6px | 8.0px |
| 周期 | ≈23.5px | 24px（精确） |
| 四边相位 | 各不相同（26.7 / 26.0 / 23.0 / 18.0） | 完全相同（51.5 / 75.5 / 99.5 / 123.5） |
| 圆角 | 虚线跨角，有半段和缺口 | 整块实心，缺口丢失 |

原版右侧边首段 `18.0–28.7`、末段 `129.7–139.0` 都是跨角的半段，这正是「相位沿周长推进」
的直接证据；适配版没有对应的半段。

### 3.2 为什么判据必然看不见

`typora/tools/render-golden.mjs:401` 用 `pixelmatch(..., { threshold: 0.12 })`，
按 8bit 通道算，只有差值 > 0.12×255 ≈ **30.6** 才计为「变化像素」。
而 `.slot` 边框色是 `rgba(255,255,255,.12)`，叠在 `#11241c` / `rgba(0,0,0,.22)` 上，
**画与不画的最大通道差只有约 29**。也就是说这条用例无论虚线画成什么样，paint 都只能是 0。

直接对两张截图跑 pixelmatch 验证：

| threshold | 变化像素 | 占比 |
| --- | --- | --- |
| 0.12（判定集口径） | 0 | 0.000% |
| 0.06 | 6426 | 1.34% |
| 0.04 | 6432 | 1.34% |

最大通道差为 30（仍低于 30.6）；连通块门更严：`blobDelta=32`（`render-golden.mjs:28,405–415`），
同样不可能被触发。`typora-diff.png` 的轮廓来自 pixelmatch「低于阈值也画差异」的行为，不是计数结果。

`report.json` 里的 `maxDelta: 0.01` 也不是像素差，而是 `conformance-typora.mjs:58–86`
`compareBoxes()` 的盒布局最大差（来自 `119.671875` 这类分数宽度），不能拿来证明虚线一致。

### 3.3 绘制路径

判定集走 gl2 管线：`conformance-typora.mjs:100` → `tools/render-golden.mjs` →
`typora/src/render-golden.js` → `src/gl/renderer.js`，不是 `compat/src/ui/painter.js`。

`renderer.js` 的圆角非实线分支（`:1100–1165`）：

1. `:1102` 判定有圆角且存在非实线 → 进入该分支；
2. `:1132–1136` 四个圆角区调用 `ring()` **整块画满**，没有虚线切段；
3. `:1138–1143` 四边直段从 `x + radii[0][0]` 等切线位置起算，每条边独立；
4. `:397–401` `dashPattern()` 返回 `[2w, w]`，间距恒为 8px；
5. `:1154–1160` 从每条边的 `offset=0` 开始，`Math.round` 逐段吸附，相位在每条边重置。

无圆角的 `side()` 虚线分支（`:1167–1192`）也是固定 `3×width` 周期 + 逐段吸附，
这正是 `docs/RENDER-GAPS.md` #16 `border-sides` 记录的老问题（「长边上 Chrome 的逐段吸附与
我们的定周期会积累偏差」）。#100 是同一类偏差在圆角场景下的新表现。

### 3.4 原版口径的补充实测

同一台机器上另用高对比夹具（8px dashed 白线、黑底）在 Chrome 里量了一遍，临时脚本不入仓库：

- 110px 直边：虚线起点 `7.5, 31.0, 54.5, 78.0, 101.5`，段长 16px、间距 7.5px，
  5×16 + 4×7.5 = 110px 正好铺满一条边；
- 带 12px 圆角的盒子：虚线端点越过切线进入圆角区（首段从上边切线前约 1.3px 开始），
  说明圆角弧计入虚线路径。

这与 `compat/src/ui/painter.js:985–1002` 注释里「段长固定、间距按边长摊开」的口径一致。
精确公式（尤其圆角弧如何计入）还需另行反推；本例可以确定的是：**间距不是固定 `1×width`，
相位不按边重置，圆角必须参与切段**。`painter.js` 的 canvas 实现虽已做分数间距，
但既没处理圆角虚线，也不在 gl2 判定管线里，不能直接当修复用。

## 4. 影响范围

不只这一条用例。线上羊了个羊空槽是 `2px dashed rgba(255,255,255,.12)` +
`border-radius:11px`，走同一分支，只是线更细、偏差更不明显；`page-diff` 的阈值同样量不到
低 alpha 边框。即「视觉上虚线节奏不对」在真游戏里也存在，只是当前所有门都看不见。

## 5. 修复方向（本次不实施）

1. **先修量具，否则修完无法验证。** 给 #100 单独加一条几何判据：沿边框中线采样虚线起点序列，
   逐段比较段长、间距、相位和角区缺口；或只对本例降低 pixelmatch threshold（如 0.06，
   能稳定报出 1.34%）。**不要全局放宽阈值**，否则会削弱其余 100 例。
2. **渲染端按周长推进虚线。** 沿「外环内缩半边框宽」的圆角路径累计直线段 + 圆弧长度，
   段长取 `2w`，间距按 Chrome 的摊开口径（亚像素），跨角切段，四边不重置相位。
   现有 `scissor + insetFill()` 结构可保留；角区需要按弧长切成若干段，或者在 shader 里按路径参数裁剪。
   必须继续保留 `parseColorAlpha()`，不能把 0.12 的 alpha 丢掉。
3. **顺带统一无圆角 `side()` 的周期口径**，可一并推进 `RENDER-GAPS.md` #16。
4. **不要改布局内核、golden 或游戏 CSS**：本例盒布局本来就是对的，改这些会破坏判定口径并违反
   「不改游戏源码、兼容能力放共享层」的约束。

## 6. 验证方式（修复后）

- 定点像素探针：对 `out/render/radius-dashed-alpha-border/render.png` 与参考图，
  沿第一条边的中线取 50% 灰度交点，检查上边起点回到 `≈27`、间距 `≈7.5`、第一段不再出现
  25px 连体，左右边相位与原版一致（不再四边相同）。
- 常规门不得退化：判定集 101/101、运行时表 100/101（已知 2px）、`page-diff` 至少两个尺寸、
  帧预算 PASS、视口自适应 PASS。
- 若改了量具阈值，需说明只作用于本例，并确认其余用例读数不变。
- 浏览器 smoke：进入羊了个羊关卡后，空槽是暗灰虚线圆角框，虚线节奏与原版一致；
  刷新 `games/switch-lab` 的 `data/` 后再看板验收。

## 7. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/radius-dashed-alpha-border/{index.html,style.css,case.js}` | 全文 | 用例构造（6 个大槽放大虚线） |
| `typora/golden/radius-dashed-alpha-border.json` | 10–1286 | Chrome 真盒与样式（slot rect `[16,16,119.67,126]`） |
| `typora/src/gl/renderer.js` | 392–401 | `dashPattern()`，固定 `[2w,w]` |
| `typora/src/gl/renderer.js` | 1100–1165 | 圆角 + 非实线分支：角区实心、四边重置相位 |
| `typora/src/gl/renderer.js` | 1167–1192 | 无圆角 `side()` 的虚线分支，#16 同根问题 |
| `typora/compat/src/ui/painter.js` | 965–1014 | canvas 版的「间距摊开」算法（不在 gl2 管线里） |
| `typora/tools/render-golden.mjs` | 28、400–415 | `pixelmatch threshold=0.12`、`blobDelta=32` |
| `typora/tools/conformance-typora.mjs` | 36–41、58–86 | paint/blob/ink 判据与盒对比（`maxDelta` 来源） |
| `games/switch-lab/data/report.json` | 2493–2517 | #100 看板结论与用例源码 |
| `games/switch-lab/data/radius-dashed-alpha-border/*.png` | — | 原版 / 适配版 / 差异截图 |
| `typora/docs/RENDER-GAPS.md` | 81（#16） | 无圆角虚线长边漂移的既有记录 |
| `docs/HANDOFF.md`（总站） | 14 | `51355d0` 圆角虚线修复与新增 100/101 的记录 |

## 8. 非目标

- 不改任何游戏源码、兼容层、渲染器、判定集或看板数据。
- 不改 golden、不改用例期望、不 bump 总站 gitlink。
- 不把本次分析用的临时像素探针脚本写进仓库。
- 不触碰 `typora/` 工作区里其他会话未提交的 `compat/` 改动。
