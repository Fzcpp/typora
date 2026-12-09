# #65 attr-reflection 禁用按钮颜色与边缘模糊根因分析

日期：2026-12-10
范围：只分析，不改代码（游戏源码、兼容层、渲染器、判定集、golden、总站均不动）。
观察入口：`games/switch-lab` 看板第 65 例 `attr-reflection`；看板截图由
`typora/tools/conformance-typora.mjs` 产出、`games/switch-lab/tools/refresh.mjs` 收进 `data/`；
判定用例在 `typora/conformance/cases/attr-reflection/`。

用户反馈：「咱们适配版脚本禁用的按钮颜色与文字颜色与原版不符，并且原版的边缘更加模糊。」

## 1. 现象

用例构造（`index.html:10–14`、`style.css:3–9`、`case.js:4–5`）：三个 `.btn` 按钮，脚本把
`#on` 的 `disabled` 取消、把 `#off` 设为 `disabled`，`#plain` 原样。相关 CSS：

```css
[disabled] { opacity: .35; background: #2a3340; color: #7d8899; }   /* 第 3 行 */
body { margin: 0; background: #0b0f14; }
.btn { padding: 10px 16px; border-radius: 9px; border: 1px solid #3a4552;
       background: #2d6cdf; color: #eef4fb; font: 14px/1.4 "Segoe UI", sans-serif; }
```

看板上该例显示**通过**：`paint 0`、`blob 2`、`ink 0`、`rects 0`、`compared 5`、
`maxDelta 0.01`、`text 0`（`games/switch-lab/data/report.json:1618–1642`）。
但把 `reference.png` 与 `typora.png` 逐像素采样，中间那个「脚本禁用」按钮的底色、边框、
文字颜色确实不一致，边缘观感也不同：**计算值一致、像素不一致**，属于合成层缺口。

## 2. 结论

一句话：**不是级联/属性反射错，也不是真的加了 blur，而是元素 `opacity: .35` 的「组透明度」
语义没实现**——适配版把 α 分别乘到背景、边框、文字三次，Chrome 是把三者合成一个组后整体乘一次。
一次偏差同时造成用户看到的三件事：

1. **文字颜色不符**：禁用按钮文字原版是 `90,95,101`（近中性暗灰），适配版是 `98,117,147`（偏亮的蓝灰）。
2. **边框/底色不符**：按钮底色两边恰好一致（`23,48,91`），但 1px 边框原版 `27,34,42`、
   适配版 `35,55,88`；圆角抗锯齿过渡像素也整体偏亮偏蓝。
3. **「原版边缘更模糊」**：原版边框与页面底色只差约 `(16,19,22)`，适配版差约 `(24,40,68)`，
   对比度是原版的 2–3 倍；文字同样是原版更暗、更贴底。原版轮廓低对比、软，适配版轮廓亮而锐——
   这不是 `filter: blur()`（本例所有节点 `boxShadow: none`，也没有任何 `filter`），
   而是单次组合成导致的低对比过渡。

属性反射本身是好的：`case.js` 改 `.disabled` 后，`golden/attr-reflection.json` 与
`out/runtime/attr-reflection.json` 的 `button[2]` 都是 `opacity: 0.35`；
`[disabled]` 里的 `background:#2a3340; color:#7d8899` 两边都**没有**生效——
`[disabled]` 与 `.btn` 同为 (0,1,0) 特异度，`.btn` 写在后面，颜色/背景由 `.btn` 胜出，
只有 `.btn` 没声明的 `opacity` 来自 `[disabled]`。所以「禁用按钮应变成深灰」这个直觉在本例不成立，
不要误判成级联丢色。

## 3. 证据链

### 3.1 计算值与布局无差异

`typora/golden/attr-reflection.json` 与 `typora/out/runtime/attr-reflection.json` 逐节点比对，
`body/div[1]/button[2]`（「脚本禁用」）：

| 属性 | golden（Chrome） | 运行时表（适配版） |
| --- | --- | --- |
| `opacity` | `0.35` | `0.35` |
| `color` | `rgb(238, 244, 251)` | `rgb(238, 244, 251)` |
| `backgroundColor` | `rgb(45, 108, 223)` | `rgb(45, 108, 223)` |
| `borderTopColor` | `rgb(58, 69, 82)` | `rgb(58, 69, 82)` |
| `layout` / `contentLayout` | `[114,12,90,41.59]` / `[131,23,56,19.59]` | 同左 |

盒子、字体、行宽、颜色字符串都一致（`maxDelta 0.01` 是几何量）。问题不在 CSS 解析、级联或布局内核。

### 3.2 像素采样：差异集中在禁用按钮

取 `games/switch-lab/data/attr-reflection/reference.png` 与 `typora.png`（800×600）逐点比对：

| 位置 | 含义 | reference（Chrome） | typora（适配版） |
| --- | --- | --- | --- |
| `x=600,y=300` | 页面底色 | `11,15,20` | `11,15,20` |
| `x=160,y=33` | 禁用按钮底色平坦处 | `23,48,91` | `23,48,91` ✅ |
| `x=119,y=33`（左边缘）/ `x=160,y=12`（上边缘） | 1px 边框 | `27,34,42` | `35,55,88` |
| 文字行众数色 | 「脚本禁用」核心笔画 | `90,95,101`（101 px） | `98,117,147`（101 px） |
| 对照：文字行众数色 | 「脚本启用」核心笔画 | `238,244,251`（100 px） | `238,244,251`（100 px） |

禁用按钮框内 90×42 区域共 806/3780 px 不同（21.3%，最大通道差 47）；
全图 1730/480000 px 不同（0.4%）。出现次数最多的三条跃迁正是上面三项：

```
120 px  (27,34,42)  -> (35,55,88)      边框
101 px  (90,95,101) -> (98,117,147)    文字核心
 74 px  (23,48,91)  -> (28,51,90)      圆角/边框抗锯齿过渡
```

「脚本启用」「原样」两个未禁用按钮的文字核心色两边完全相同，差异只在字形边缘
（`238,244,251` 相同，边缘像素一边是 LCD 亚像素、一边是灰度抗锯齿）——那是
`docs/RENDER-GAPS.md:43–51` 已记录的平台差距，不是本例的机制问题。

### 3.3 根因复现：组透明度被拆成逐层透明度

记页面底色 `P=(11,15,20)`、按钮底色 `B=(45,108,223)`、边框 `C=(58,69,82)`、
文字 `T=(238,244,251)`、`α=0.35`。

Chrome 把整个元素（背景 + 边框 + 文字）画进一个组，再对 `P` 做一次 `SRC_OVER`：

```
bg:     α·B + (1−α)·P = (22.9, 47.6, 91.1)  → 23,48,91   ✅ reference
border: α·C + (1−α)·P = (27.5, 33.9, 41.7)  → 27,34,42   ✅ reference
text:   α·T + (1−α)·P = (90.5, 95.2, 100.9) → 90,95,101  ✅ reference
```

适配版把三个图元各自以 α 直接混到已经变暗的按钮底色 `23,48,91` 上（等价于「每层乘一次 α」）：

```
bg:     第一步仍为 23,48,91                              ✅ 两边相同
border: 0.35·C + 0.65·(23,48,91) = (35.3,55.4,87.9) → 35,55,88   ✅ typora
text:   0.35·T + 0.65·(23,48,91) = (98.3,116.6,147)  → 98,117,147 ✅ typora
```

三条公式与两张图逐点吻合。底色之所以一致，是因为它第一个画、背后只有页面底色；
边框和文字都画在「已经乘过 α 的底色」之上，于是 α 被乘了第二次。

代码路径：`src/gl/renderer.js:1623–1630` 在 `draw()` 里把元素自己的 `opacity` 与
`ancestorOpacity` 相乘得到 `currentOpacity`，随后 `fill()`（`:1068`）、边框/inset（`:1357`）、
纹理（`:871`）、渐变（`:914`）、文字遮罩（`:1007`）把它当 `u_opacity` 乘进各自片元 alpha，
再由 `blendFunc(SRC_ALPHA, ONE_MINUS_SRC_ALPHA)`（`:1585`）逐图元混到 FBO 上。
整个场景共用一个不透明 FBO（`:1580–1616`），**没有为单个元素的 `opacity` 开离屏组**；
唯一的离屏 FBO 是 `background-clip:text`（`:1640–1642`、`:990–1007`）。
`src/page/scene.js:194–198` 与 `src/render-golden.js:187–188、208` 的注释都写了
「祖先组透明度一路乘到子树」，但只解决了**跨元素**的继承，没有解决**同一元素内**
背景/边框/文字应作为一组一次性合成。

### 3.4 为什么「边缘更模糊」是一次合成的副作用

禁用按钮左上角（x=112–126, y=12–21）的过渡序列，两边都是 3–4 px 渐变，但目标值不同：

```
y=12 参考：… (16,21,27) (22,29,38) (26,33,42) (27,34,42)…   → 页面 11,15,20 到边框 27,34,42
y=12 适配：… (20,30,46) (28,43,69) (32,51,82) (35,55,88)…   → 页面 11,15,20 到边框 35,55,88
直边 x=114：参考 (27,34,42)，适配 (35,55,88)
```

原版轮廓相对页面的通道差约 `(16,19,22)`，适配版约 `(24,40,68)`；再加上原版文字
`90,95,101` 比适配版 `98,117,147` 更暗、更接近灰，肉眼上原版边缘是「软/糊」的，
适配版是「亮蓝、锐利」的。没有任何滤镜参与，纯粹是同一个 α 乘一次与乘两次的差别。

### 3.5 为什么判定集仍然全绿

| 门 | 为什么看不见 |
| --- | --- |
| `report.json` | 该例 `pass:true`，四道门都没有把这次色差记为失败 |
| paint | `tools/render-golden.mjs:400–402` 用 `pixelmatch` 阈值 `0.12`（约 30/255）；且 `:366–397` 把参考图强梯度像素（正是边框/圆角/字形边缘）两边涂白，差异最大的像素都被排除；不去遮罩也只有 0.4% |
| blob | `render-golden.mjs:405–439` 的 `blobDelta=32/255`，边框通道差 8–46、文字核心差 8–46，大多落在边缘遮罩/阈值以下（本例 blob=2） |
| ink / ink-mass | 墨迹剖面按文本行带计算；`render-golden.mjs:304–308、326–328` 明确把「自身 opacity<1」的行带标成 `skip:"组透明度"`，不让它判失败。`out/inkmass-attr-reflection.json` 记着本次被跳过的异常：`button[2]`「脚本禁用」`want 13705 / have 22097 = ×1.612`——正好等于上面文字核心色相对底色的平均增量之比 `(66.7/41.3≈1.61)` |
| rects / text | `tools/conformance-typora.mjs:58–86` 只比布局数字与行文本，容差 3px，不比颜色 |
| 用例自身 | `style.css:1–2` 的注释只声明本例验证 `disabled` 属性反射，没有声明颜色口径 |

所以看板差异图几乎空白，但用户肉眼看到的偏色/边缘差异是真实存在的。

## 4. 修复方向（本次不实施）

1. **给 `opacity < 1` 的元素开离屏组。** 在 `src/gl/renderer.js` 的 `draw()` 中，
   当元素自身 `opacity < 1` 且子树非空时，把该元素的背景/边框/文字画进临时 FBO，
   再以一次 `u_opacity` 贴回场景 FBO；祖先累积透明度仍沿用现有 `ancestorOpacity` 乘法，
   不要再在子树图元上重复乘这一份。预期：
   - 禁用按钮文字 `98,117,147 → 90,95,101`；
   - 边框 `35,55,88 → 27,34,42`，圆角过渡随之变软；
   - `out/inkmass-attr-reflection.json` 的 `×1.612` 应回落到普通按钮的 `×1.07` 量级。
2. **回归面要覆盖所有半透明组用例。** 尤其 `opacity-group`（真实游戏里 `.level-card:disabled{opacity:.42}`
   的文字与徽标要一起变暗）、`alpha-over-backdrop`、`alpha-stack-gradient`、锁卡样式，
   避免把已经对齐的跨元素透明度推偏。
3. **保留平台字形差异的现状。** 未禁用按钮的 LCD/灰度抗锯齿差异属
   `docs/RENDER-GAPS.md:43–51` 的已知限制，不借此改字形光栅化路径。
4. **补一道数值门。** 现有 paint/blob/ink 都基于阈值或边缘遮罩，抓不到「同一元素内
   逐图元重复乘 α」。建议对 `opacity<1` 元素的文字核心色、边框直边、底色取 modal RGB
   做数值比对（容差 ±1/255），并以 #65 作为最小复现样例；同时把 `inkMass` 的
   `skip:"组透明度"` 从「永久跳过」改为「跳过了但出报告」，避免修复后无人发现退化。

## 5. 验证方式（修复后）

- 出图：`node tools/render-golden.mjs --case attr-reflection --golden out/runtime/attr-reflection.json --text --report <tmp>`
  然后用 `pngjs` 读 `out/render/attr-reflection/render.png` 做定点探针：
  - `x=160,y=33` 底色仍为 `23,48,91`（±1）；
  - `x=119,y=33`、`x=160,y=12` 边框应为 `27,34,42`（±1）；
  - 文字行众数色应为 `90,95,101`（±1），不再是 `98,117,147`；
  - 未禁用按钮文字核心色仍为 `238,244,251`。
- 交叉回归：`opacity-group` 的文字与徽标必须继续随父盒一起变暗；
  `ui-controls` / `ui-interactive` 的 `:disabled` 深灰按钮不受影响。
- 常规门不得退化：判定集全量（当前 97/97）、`runtime-layout --all`、
  `page-diff` 至少两个尺寸、`frame-budget`、`viewport-adapt` 全部保持当前结论。
- 浏览器 smoke：switch-lab #65 原版/适配版并排看，禁用按钮边框与文字不再偏亮偏蓝、
  轮廓不再比原版锐利；水果忍者/打砖块中带 `opacity<1` 的卡片不出现新的色差。
- 看板刷新需在改完并验证后另行决定；本次只写分析，不刷新 `data/`、不 bump gitlink。

## 6. 关键文件索引

| 文件 | 关键行 | 作用 |
| --- | --- | --- |
| `typora/conformance/cases/attr-reflection/{index.html,style.css,case.js}` | `style.css:3–9` | 用例构造（`[disabled]` + `.btn` 同特异度、α=.35） |
| `typora/conformance/cases.json` | 343–347 | #65 登记 |
| `typora/golden/attr-reflection.json` | `button[2]` 节点 `:556–747` | Chrome 真盒与计算样式 |
| `typora/out/runtime/attr-reflection.json` | `button[2]` 节点 | 运行时表，计算值与 golden 一致 |
| `typora/src/gl/renderer.js` | 1623–1630 | `currentOpacity = style.opacity × ancestorOpacity` |
| `typora/src/gl/renderer.js` | 79、127、149、226、307、871、914、1007、1068、1357 | `u_opacity` 乘进各图元 alpha |
| `typora/src/gl/renderer.js` | 1580–1616 | 全场景单个不透明 FBO，元素级 opacity 无离屏组 |
| `typora/src/page/scene.js` | 194–198、214–215 | 只把祖先 opacity 传给子树，本元素自己由 `draw()` 乘 |
| `typora/src/render-golden.js` | 185–215、227–249 | 判定出图同样按图元传 `ancestorOpacity` |
| `typora/tools/render-golden.mjs` | 304–308、326–328、366–397、400–402、405–439 | ink-mass 跳过、边缘遮罩、paint/blob 阈值 |
| `typora/tools/conformance-typora.mjs` | 58–86、123–131 | rects/text 比布局、四道判定门 |
| `typora/out/inkmass-attr-reflection.json` | 11–27 | 被跳过的 `×1.612` 文字墨重异常 |
| `typora/docs/RENDER-GAPS.md` | 43–51 | 平台字形光栅化偏差（与本例机制无关） |
| `games/switch-lab/data/report.json` | 1618–1642 | #65 看板结论与用例源码 |
| `games/switch-lab/data/attr-reflection/*.png` | — | 原版 / 适配版 / 差异截图 |

## 7. 非目标

- 不改渲染器、兼容层、判定用例、golden、运行时表或游戏源码。
- 不刷新 `games/switch-lab/data/`，不 bump 任何 gitlink，不触发部署。
- 不把本次采样用的临时探针脚本写进仓库。
- 本分析只针对 #65 禁用按钮的「颜色 + 边缘」；未禁用按钮的字形抗锯齿差异、
  其他用例的分数边框吸附等问题不在本文范围内。
