# #67 current-color 圆点拉长与黑点未复现根因分析

日期：2026-12-10
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、看板数据、总站均不动）。
观察入口：`games/switch-lab` 看板第 67 例 `current-color`（`cases.json:359–363`，2026-12-08 加入）；
截图由 `typora/tools/conformance-typora.mjs` 产出、`games/switch-lab/tools/refresh.mjs:85–90`
收进 `data/`，用例源码在 `typora/conformance/cases/current-color/`。
用户反馈两条：(1) 看板上「立体三消」左侧的橘色圆点在适配版里**被拉长**；
(2) 该用例本是为复现 `https://fzcpp.github.io/lowpoly-game/#/game/sheep-sheep`
里「LOWPOLY 游戏厅」左侧圆点**变黑**的 bug，但线上 bug 依旧，说明用例没反映出真 bug。

## 1. 现象

看板 `data/report.json:1668–1700` 里 #67 是**全绿**：`pass: true`、`paint 0`、
`blob 0`、`ink 0`、`rects 0`、`compared 6`、`maxDelta 0.01`、`text 0`、
`onlyReference 0`、`onlyAdapted 0`。差异图（`typora-diff.png`）几乎空白。
但逐像素看两张 800×600 截图，两个症状都是真实的：

| 症状 | reference（Chrome） | typora（适配版） |
| --- | --- | --- |
| 绿色圆点核心（x16–24） | y18–26，**9×9** | y18–26，**9×9**（无差异） |
| 橘色圆点核心（x16–24） | y58–66，**9 行** | y58–67，**10 行**；y67 的 x20 是 `243,168,56`，约为橘色的 95% 覆盖率 |
| 绿色光晕（偏离底色 ≥60） | **13×13** | **15×15** |
| 橘色光晕（偏离底色 ≥60） | **13×13** | **15×16** |
| 光晕总量（偏离底色绝对值累加） | 绿 14,557 / 橘 14,800 | 绿 16,603（+14%）/ 橘 19,854（+34%，含文字边缘污染） |

也就是：**核心没有被均匀放大，而是橘色点单独多了底部一行，光晕整体更宽更重**——
这正是肉眼说的「被拉长」（椭圆化 + 一圈偏肥的晕）。绿色点因为恰好落在半像素边界，
行数和参考一致，所以症状只在橘色点上明显。

线上黑点已直接核对：拉取
`https://fzcpp.github.io/lowpoly-game/typora/sheep-sheep/compiled.json`，
`.eyebrow .dot` 的规则是

```json
{
  "display": "inline-block", "width": 7, "height": 7,
  "borderRadius": "50%",
  "background": { "color": "currentColor", "raw": "currentColor" },
  "boxShadow": { "color": "rgba(0,0,0,0.35)", "blur": 12 }
}
```

本地 `site/typora/sheep-sheep/index.html` 用浏览器打开，菜单里
「● LOWPOLY 游戏厅 · 立体三消」前面的点是**黑的**；同一地址下原版
`site/games/sheep-sheep/game.html` 则是亮绿色带绿晕。两者是同一份部署产物，
与用户线上所见一致。

## 2. 结论

三个独立问题叠在一起，缺一不可：

1. **橘点拉长 = 真圆填充的边界取整不对称。**
   `src/gl/renderer.js:1056–1058` 对 `border-radius: 50%` 的轴对齐圆，左上角用
   `Math.round`、右下角用 `Math.ceil`，且 `:1062` 把 SDF 直径仍设为
   `Math.ceil(w/h)`。橘点的分数盒是 `[16, 58.296875, 9, 9]`：顶边 round→58，
   底边 **ceil→68**，得到 10px 高的矩形，却塞进一个 9px 的圆，于是圆被纵向拉成
   椭圆并多出 y=67 一行。Chrome 两端都 round（58 / 67），是正圆 9px。
   绿点盒是 `[16, 17.5, 9, 9]`，round+ceil 恰好也是 18–27（9px），所以看不出差别。
2. **黑点 = 编译期/运行期都没有把 `currentColor` 解析成继承来的 color。**
   真实游戏写的是 `:root { --accent: #a6e15c }` → `.eyebrow { color: var(--accent) }`
   → `.dot { background: currentColor; box-shadow: 0 0 12px currentColor }`。
   typora 的 CSS 编译器能正确把 `var(--accent)` 内联成 `#a6e15c`（`compiled.json`
   里 `.eyebrow.color = "#a6e15c"`），但 `currentColor` 一路保持字面量：
   - `compat/src/css/values.js:392–395` 的阴影颜色正则**不含 currentColor**，
     于是 `box-shadow: … currentColor` 被直接烘成 `rgba(0,0,0,0.35)`；
   - `compat/src/css/values.js:484` 的背景颜色正则**包含** currentColor，
     所以 `background.color` 原样保留字符串；
   - `compat/src/ui/tree.js:69–76、1036–1044` 正确把父级 `color` 继承下来，
     但 `src/page/css.js:62–164` 没有 `currentColor` 分支，
     `compat/src/ui/painter.js:77–82` 原样返回颜色字符串；
   - 落到 GL 时 `src/background.js:48` 对未知 token 返回 `[0,0,0]`（不透明黑），
     `src/gl/renderer.js:628–629` 对认不出的阴影颜色回退 `rgb(0,0,0)`。

   结果：7px 绿色核心被同色系里更大的**黑色晕**盖住，肉眼看就是黑点。这正是
   `conformance/cases/current-color/style.css:1–2` 注释所说的
   「取不到就是透明底 + 黑色阴影（羊了个羊 eyebrow 前面那个点就是这样变黑的）」。
3. **用例没复现 bug = 判定管线根本没走编译路径。**
   #67 的出图用 Chrome 抓的 golden 计算样式（`tools/golden.mjs:117–121`），
   `currentColor` 在那里**早已被 Chrome 解析成 `rgb(166,225,92)`**；
   `tools/runtime-layout.mjs:160–167` 又直接复制 `golden.style`，
   所以运行时表和 golden 的 `.dot` 三色字符串一字不差。判定时 `render-golden.mjs`
   拿到的已是解析好的颜色，兼容层/编译器的 `currentColor` 缺陷**永远进不了视野**。
   另外用例自己写的是 `.green { color: #a6e15c }` 字面量，没有 `var(--accent)`；
   #68 `css-var` 测的是运行时 `setProperty` 的 `var()`，#30 `css-vars` 测的是
   兜底/链式/子覆盖，两者都不测「`color: var()` 继承 → 子元素 `currentColor`」这条链。
   所以**三个用例加起来也盖不住线上这个 bug**。

光晕偏大属第三层放大因素：`blurShadow()`（`src/gl/renderer.js:1264–1290`）用
σ = blur/2 = 6 的三次盒式近似，盒半径取整、1px 抽头；比 Skia 的边缘能量略高、
尾部略宽。代码注释（`:166–167`）已承认约 1px 差距，单独看不算机制缺陷，
但它叠加到被拉长的橘点上，让「肥晕 + 椭圆」更明显。

## 3. 证据链

### 3.1 看板截图逐点采样

用 `pngjs` 读 `games/switch-lab/data/current-color/{reference,typora}.png`
（均为 800×600），底色 `#0b0f14`，去掉半径 ≤5 的核心后统计晕：

| 探针 | reference | typora |
| --- | --- | --- |
| 绿点核心中心列 x=20，y18–26 | `166,225,92`（9 行） | `166,225,92`（9 行） |
| 橘点核心中心列 x=20，y58–66 | `255,176,58`（9 行） | `255,176,58`；y67 还有 `243,168,56` |
| 绿晕偏离底色 ≥60 的包围盒 | x14–26 / y16–28，13×13 | x13–27 / y15–29，15×15 |
| 橘晕偏离底色 ≥60 的包围盒 | x14–26 / y56–68，13×13 | x13–27 / y55–70，15×16 |
| 橘点晕总量（偏离绝对值累加） | 14,800 | 19,854 |

差异图里没有任何目标色像素，说明差异图只画了阈值以上的边缘，纯色偏移/单行溢出都被吞掉。

### 3.2 真圆取整：round + ceil 造成 10px 高

`typora/golden/current-color.json` 的直接盒：

- `body/p[1]/span[1]`（绿）：`rect = [16, 17.5, 9, 9]`
  → round 顶 18、ceil 底 `26.5→27`，高 9；Chrome round 底也是 27，一致。
- `body/p[2]/span[1]`（橘）：`rect = [16, 58.296875, 9, 9]`
  → round 顶 58、ceil 底 `67.296875→68`，高 **10**；Chrome round 底是 67，高 9。

`src/gl/renderer.js:1052` 的 `isCircle` 对 9×9 + `border-radius:50%` 成立
（半径 4.5 ≥ half−0.01），于是走 `:1056–1058` 的特殊分支，而不是普通
`snapFrame()`（`:1022–1025`，两端都 round）。同一处 `:1062` 又把
`sizeLoc` 设为 `Math.ceil(9)=9`，于是「9px 的 SDF 圆画在 10px 高的盒里」，
纵向被拉伸 10/9 ≈ 1.11 倍——这就是「被拉长」的字面原因。

### 3.3 光晕偏大：三次盒式近似的量化

`src/gl/renderer.js:643–659` 的 `boxRadiiFor(6)` 给出 `[5,5,6]`，
每侧支撑 16px、总 32px；盒着色器 `:168–184` 按 1px 纹素抽头。
`blurShadow()` 逐趟把 scissor 支撑收紧（`:1274–1284`），合成时
`:1381–1389` 把边框盒内的阴影裁掉。这套近似整体比 Chrome 的
Skia 边缘略强，测到晕总量绿 +14%、橘 +34%（橘含 y=67 文字/边缘污染）。
它属于 `docs/RENDER-GAPS.md` 已记录的口径差距，不是本例要修的机制。

### 3.4 线上与原版对照：黑点确实存在

- 线上 `compiled.json`（实际部署产物）：`.eyebrow.color = "#a6e15c"`，
  但 `.eyebrow .dot.background.color = "currentColor"`、
  `.boxShadow.color = "rgba(0,0,0,0.35)"`；变量表里 `--accent: #a6e15c`。
  即**变量解析成功、`currentColor` 解析失败、阴影颜色被烘成黑**。
- 本地浏览器对照（同一 `site/`）：适配版菜单点是黑色小点；原版菜单点是
  亮绿色带绿色晕。URL 分别是 `typora/sheep-sheep/index.html` 与
  `games/sheep-sheep/game.html`。
- 失败点分布在三个模块，fallback 也三种：背景 `[0,0,0,1]`（`src/background.js:48`）、
  GL 阴影 `rgb(0,0,0)`（`src/gl/renderer.js:629`）、兼容层阴影 `rgba(0,0,0,.35)`
  （`compat/src/css/values.js:395`）。统一成「从继承的 `color` 解析」才是根治。

### 3.5 golden / runtime 表为什么全绿

`typora/golden/current-color.json` 与 `typora/out/runtime/current-color.json`
的 `.dot` 三色完全相同：

| 节点 | color | backgroundColor | boxShadow |
| --- | --- | --- | --- |
| 绿 `body/p[1]/span[1]` | `rgb(166, 225, 92)` | `rgb(166, 225, 92)` | `rgb(166, 225, 92) 0px 0px 12px 0px` |
| 橘 `body/p[2]/span[1]` | `rgb(255, 176, 58)` | `rgb(255, 176, 58)` | `rgb(255, 176, 58) 0px 0px 12px 0px` |

这些 `rgb(...)` 来自 `tools/golden.mjs:117–121` 对 Chrome `getComputedStyle`
的序列化，不是 typora 自己算出来的；`tools/runtime-layout.mjs:165` 把它们
原样复制到运行时表。所以判定集证明的是「给对颜色时能画对」，不是
「从 CSS 能算对颜色」。

再加量具本身的口径：

| 门 | 为什么看不见 |
| --- | --- |
| paint / blob | `tools/render-golden.mjs:400–416` 的阈值约 30/255，1 行溢出与晕变化都低于阈值；强梯度边缘还在 `:366–397` 两边涂白 |
| ink / 文本 | 墨迹剖面按行带算并减均值，单行变化不改变重心；`text 0` 只说明文字落点没动 |
| rects | `tools/conformance-typora.mjs:58–86` 只比布局数字与行文本，容差 3px，不比颜色、不比绘制颜色 |
| 用例自身 | `style.css:1–12` 用字面量颜色、9px 圆点；真实游戏是 7px + `var(--accent)` + `currentColor` |
| 用例族 | #30 `css-vars` 测 var 兜底/链/覆盖，#68 `css-var` 测运行时 `setProperty`，都不经过子元素 `currentColor` |

因此「#67 通过」与「线上黑点」「橘点拉长」可以同时成立，二者不矛盾。

## 4. 修复方向（本次不实施）

1. **把 `currentColor` 解析统一到继承来的 `color`。**
   在兼容层计算样式/painter 与 GL 取色处共用一个解析函数：遇到 `currentColor`
   就用节点（或父级继承）的 `color`。至少要覆盖
   `compat/src/css/values.js:394`（阴影）、`:476`（背景）、
   `src/page/css.js:62–164`、`compat/src/ui/painter.js:77–82`、
   `src/background.js:6–49`、`src/gl/renderer.js:626–635`，
   并把三种黑色 fallback 收敛成同一种正确口径。
   **不要改游戏 CSS 绕开**——按项目约束，兼容能力放共享层，游戏源码不动。
2. **修真圆的边界取整。**
   `src/gl/renderer.js:1056–1062` 目前是 round(左上)+ceil(右下)，
   但 `sizeLoc` 用 ceil 直径，二者不一致才产生椭圆。应按 Chrome 的圆点口径
   两端同为 round，或按覆盖率决定边界，并让 SDF 直径与盒尺寸一致。
   注意 `:1049–1055` 的注释说改成 round 曾让 `list-markers` 差 1px，
   所以不能整段回退，要针对「盒高与直径不一致」的分数边界做定点修复，
   并回归 `list-markers`、`progress-track-radius`、`radius-shadow` 等圆点用例。
3. **补一条真正走编译路径的判定用例。**
   新用例必须包含真实链条：`:root { --accent: #a6e15c }` →
   父元素 `color: var(--accent)` → 7×7 子元素
   `background: currentColor; box-shadow: 0 0 12px currentColor`，
   并从**编译产物**（而非 Chrome golden 的计算样式）驱动绘制；
   断言核心色与晕色都是 `#a6e15c`、核心 7×7 正圆。
   现有的 #67/#68/#30 都不满足这一点，不能只靠给 #67 加断言。
4. **补一道数值色门。**
   对「核心/晕的 modal RGB」逐通道比对（容差 ±1），
   而不是只靠阈值化后的 paint/blob。这条同时能抓住「整片偏 1 档」
   （#96 同类）和「阴影被烘成黑」。
5. 光晕宽度差异保持现状即可；属平台光栅化差距，改动风险高、收益低。

## 5. 验证方式（修复后）

- 浏览器 smoke：`typora/sheep-sheep/index.html` 菜单的 eyebrow 圆点应为亮绿色
  带绿晕，与原版 `games/sheep-sheep/game.html` 同色；线上部署后重新打开
  `https://fzcpp.github.io/lowpoly-game/#/game/sheep-sheep` 确认（注意
  `localStorage.lowpoly:switch` 需处于适配版）。
- 产物断言：`site/typora/sheep-sheep/compiled.json` 里 `.eyebrow .dot`
  的 `boxShadow.color` 应解析为绿色（`rgb(166,225,92)` / `#a6e15c`），
  不再是 `rgba(0,0,0,0.35)`；`background.color` 也不再是 `currentColor` 字面量。
- #67 截图：橘点核心回到 9 行、晕包围盒回到 13×13（偏离底色 ≥60），
  绿点不得退化；`typora-diff.png` 应继续接近空白。
- 常规门不得退化：判定集全绿、`runtime-layout --all`（96/97）、
  `page-diff` 至少两个尺寸、`frame-budget`、`viewport-adapt` 全部保持当前结论。
- 看板刷新与 gitlink bump 属于发布动作，本次不做。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/current-color/{index.html,style.css}` | `style.css:1–12` | 用字面量颜色 + 9px 圆点；注释声称对应羊了个羊黑点 |
| `typora/conformance/cases/{css-vars,css-var}/style.css` | 全文 | 变量相关；都不覆盖 `color:var()` → 子元素 `currentColor` |
| `typora/conformance/cases.json` | 150–154、359–368 | #30 / #67 / #68 编号与加入时间 |
| `games/switch-lab/data/report.json` | 1668–1700 | #67 全绿结论与用例源码 |
| `games/switch-lab/data/current-color/*.png` | — | 原版 / 适配版 / 差异截图 |
| `typora/golden/current-color.json` | 457、496–497、803、842–843 | Chrome 已解析的 `.dot` 三色 |
| `typora/out/runtime/current-color.json` | 288、327–328、560、599–600 | 复制 golden.style，与 golden 一致 |
| `tools/golden.mjs` | 66–93、117–121 | `getComputedStyle` 序列化，Chrome 在此解析 currentColor |
| `tools/runtime-layout.mjs` | 160–167、263–293 | 复制 golden.style，绕过 typora 计算样式 |
| `tools/render-golden.mjs` | 366–397、400–416 | paint/blob 阈值与边缘涂白 |
| `tools/conformance-typora.mjs` | 58–86 | 盒容差 3px，只比几何与文本 |
| `compat/src/css/values.js` | 392–395、476、484 | 阴影正则漏 currentColor → 烘成 `rgba(0,0,0,.35)`；背景保留字面量 |
| `compat/src/css/compile.js` | 174–186、194–212、341、453–482 | `var()` 编译期内联；`:root` 自定义属性处理 |
| `compat/src/ui/tree.js` | 69–76、730–780、1036–1092 | `color` 继承正确，但没有 `currentColor` 解析 |
| `compat/src/ui/painter.js` | 77–82 | `resolveColor()` 原样返回字符串 |
| `src/page/css.js` | 62–164 | `cssStyleOf()` 无 currentColor 分支 |
| `src/background.js` | 6–49 | `parseColorAlpha("currentColor")` → 不透明黑 |
| `src/gl/renderer.js` | 626–641、643–659 | 阴影颜色解析缺 currentColor；`boxRadiiFor` 整数半径 |
| `src/gl/renderer.js` | 1022–1025、1046–1062 | `snapFrame()` 与真圆 round+ceil 分支（拉长根因） |
| `src/gl/renderer.js` | 1234–1290、1361–1393 | 阴影模糊与合成；σ=blur/2 的三次盒式 |
| `games/sheep-sheep/site/styles.css` | 2–4、41–49 | `--accent`、`.eyebrow` 的 `var()`、7px `.dot` 的 `currentColor` |
| `site/typora/sheep-sheep/compiled.json`（线上同名） | `.eyebrow .dot` 规则 | 黑点根因的直接产物证据 |
| `hub/hub.js` | 42–44、85–88、149–167 | `lowpoly:switch` 决定进原版还是适配版 |

## 7. 非目标

- 不改任何代码；不改判定用例、golden、运行时表、`games/switch-lab/data/`。
- 不 bump 任何 gitlink，不触发 CI/部署。
- 临时像素探针脚本写在系统临时目录（`%TEMP%\opencode\`），未入库。
- 本分析只解释 #67 的两个症状；#96/#97/#101 等已知缺陷不在范围内。
