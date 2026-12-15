> **当前状态（2026-12-16）**：最新完整门 `full-2026-12-15T15-27-54-565Z.json` **26/26（608.6s）**，判定集 136/136、像素探针 69/69、图层门 0 差异、页面对拍羊了个羊 **0.29%/0.26%**（800×997 / 1440×900）。本文是早期 60 例阶段的渲染缺口与机制记录，保留作细节参考；当前性能/硬门口径以 [README.md](README.md)、`PERFORMANCE.md` 与 `RENDER-PERF-GOAL.md` 为准。
>

# 渲染缺口（2026-12-08 历史记录）

全量 60 个黄金样本，`node tools/render-all.mjs`：**60 PASS / 0 FAIL**（文字遮罩口径）。
`TYPORA_TEXT=1` 画真字并按落点判定：同样 **60 PASS**。

判定口径：paint ≤ 0.5% 且最大连通块 ≤ 16px；字形盒在 pixelmatch 前两边盖掉（与判定集一致），
文字另判「墨迹剖面最优位移」≤ 0.5px。

## 已落地机制

盒模型、绝对定位、flex / grid 盒、圆角（圆/椭圆/四角不同）、外阴影、inset 阴影、
实线/虚线边框、linear / repeating / radial 渐变、多层背景、background-size/position/repeat、
background-clip、层序与 z-index、变换继承、opacity、列表标记、伪元素、canvas / img 纹理、
字形图集与行内贴字、text-transform / letter-spacing、行宽残差重分配、
nowrap + ellipsis 截断、line-clamp、background-clip:text 渐变字。

### 图片重采样口径（T1 末定）

Chrome 画 `<img>` 用的是 **双线性 + 采样钳位在源矩形边界**：`drawImageRect` 的 src rect
既参与映射，也把过滤足迹限制在矩形内，裁切边不会混进矩形外的纹素。

走过弯路（勿重复）：canvas2d `imageSmoothingQuality:"high"` 预缩放 = Mitchell 立方核，
边界外溢 1.5 源像素；半纹素 UV 偏移、`drawImage` 源矩形、「整图缩放后取中心」都只改映射偏移，
不改「过滤足迹是否越界」这条语义。现在的做法：原图上传 + `fillTexture({ natural })`，
片元着色器在纹素坐标里把采样点钳到 `[x0+0.5, x1-0.5]`。`image-object-fit` 26px → 0px。

### 文字（T2）

1. **字形光栅化留在平台**：`src/text/glyphs.js` 用 canvas2d `fillText` 把字形画进图集，GL 只贴块并按颜色着色。
   亚像素按 1/4px 分桶（`BUCKETS = 4`）；字形原点取整。
2. **基线必须用探针量**：在文本后面插一个零高 inline-block，它的 `top` 就是行盒基线。
   「行片段顶 + canvas ascent」在 `line-height` 小于字身时会整段错位（96px 字实测差 16px，
   `transform-units` 用例就是这条）。探针与「H 的墨迹底边」逐像素对得上。
   微信真机例外：无真实 DOM 时探针读矩形会自我触发整树同步排版（真机实测约 175ms/个新文本），
   wx 平台已整关 DOM 探针走 canvas 兜底（行盒字段省略由内核兜底），该环境行盒高度为近似值；浏览器判定不受影响。见 `docs/WX-PERFORMANCE.md` 第 2 节。
3. **文本行在未变换的布局空间里量**：渲染器会自己叠 world matrix，给视觉坐标会被变换两次。
4. **逐字符偏移**（`lines[].starts`）先由黄金给，用来落点；自测步进只作回退，
   并用 Chrome 给的整行宽度做残差重分配，行尾不会累积漂移。
   canvas 的 `measureText` 会把每个字形步进量化（空格 3.25 vs DOM 3.86，数字 6.5 vs 7.64），
   直接拿来排整行会差 4%，`line-height-normal` 就是这条。
5. **元素自身的 `overflow` 也裁自己的文字**（省略号用例的溢出段必须被裁掉）。
6. **`background-clip:text`**：背景画进离屏 FBO，字形 alpha 当遮罩、按屏空间取色；
   FBO 里是预乘结果，片元里先反预乘再交给直通 alpha 混合。

### 平台光栅化偏差（已知、无法页内消除）

canvas2d `fillText`、SVG `foreignObject`（转图片再画）、DOM 文字是三条不同的光栅路径：
同一串文字画在同一位置，`fillText` 与 DOM 的**逐像素平均差 7.6–8.7/255**，墨迹重心差 0.5–0.9px
（汉字 +0.89、拉丁 −0.50）。gamma 拟合到 3.0 也只从 7.58 降到 7.56，说明不是亮度曲线问题，
是字形轮廓抗锯齿的差别。

所以文字判据用**墨迹剖面最优位移**（对「笔画更细」不敏感、对整行错位敏感），
重心继续作为参考量打印。实测位移 ≤ 0.10px，重心参考 0.2–3.8px。

## 已知缺口

| 组 | 现状 |
| --- | --- |
| 真实页面文字 | **已落地**：T3/T4 后真实页面已接 Rust 内核与 WebGL2；Rust 布局契约见 `LAYOUT-KERNEL.md` |
| 断行 / shaping | **已落地核心路径**：Rust 内核接管断行；混排/跨元素等已知近似见 `LAYOUT-KERNEL.md`，判定集当前 136/136 |
| 图片降采样 | 只用 GL 双线性，没有 mipmap；源图远大于盒子时会比 Chrome 锐（本表保留为历史缺口，未在最新门单独复核） |
| 动画 | **已落地** CSS animation/WAAPI 路径；大量同屏动画性能是后续新目标，见 `RENDER-PERF-GOAL.md` §0.1 |
| 命中测试与变换 | **已改善**：事件层已有 visualRectOf 视觉盒命中并保留布局盒兜底，判定含 `hit-transform-visual`；本表为 2026-12-08 历史记录 |
| 文字裁剪 + 裁剪栈 | `background-clip:text` 的离屏目标裁剪栈为历史待办，未在最新门单独复核 |

## 下一站（历史：当时 T3 计划）

T3：布局重写与 Rust 内核（`src/layout/js.js` 2890 行）。先把「行内流 + 断行」从黄金接管，
判定仍用现在的黄金数据：逐字符偏移、行盒、基线都能直接比对。该迁移已完成；本节保留为当时的计划记录。

## 肉眼点验的 9 条（2026-12-08，看板 v2 列）

paint 门槛（0.5%）与连通块（16px）会放过「整体位移 1px、圆角缺失、字距被压」这类缺陷：
那里只有边缘在变，比例极小。所以另用「可见色差（Δ>32/255）连通块」量一遍，逐条记在这里。
判据：`node out/blobs2.mjs <golden> <render.png> <reference.png>`。

| # | 用例 | 现象 | 根因 | 状态 |
| --- | --- | --- | --- | --- |
| 5 | inline-boxes | kbd 圆角变直角 | `border()` 对「圆角 + 各边不等宽」直接退回矩形四边 | **已修**：外圆角环 + 按边内缩的内孔 |
| 11 | text-mechanics | 字距被压 0.815 倍 | `measure.advances()` 量的是原文，没走 `text-transform` | **已修**：advances 走变换后文本 |
| 15 | background-layers | 多层背景是直角 | `backgroundClip` 是多层列表，`=== "border-box"` 判等落空 → 圆角清零 | **已修**：按逗号列表逐项判 |
| 13 | overflow-clip | 圆角裁剪有硬台阶 | 圆角裁剪用模板缓冲（二值）；顺带 MSAA 生效后为 28px | **改善**：44 → 28px，仍待离屏遮罩 |
| 16 | border-sides | 虚线段数差一段 | 前 20 段逐段对齐；长边上 Chrome 的逐段吸附与我们的定周期会积累偏差。试过「按边长摊平」反而 702 → 1335px，已回退 | 待做：复刻 Chrome 的逐段吸附 |
| 23 | webgl-context | 两边都没有可见内容 | 用例只验 `getContext("webgl2")`，参考图本来就是空的；两边差异 0px | **无需改** |
| 24 | background-sizing | 有 1px 细线与角偏差 | `background-position` 的定位区域应是 **padding box**（`background-origin`），我们按 `border-box` 算，整体下沉 1px | **已修**：4023 → 0 px |
| 37 | list-markers | 圆点边缘略糙 | 覆盖率已改解析式（`fwidth`），但圆环仍有 1008px 的 ±0.15 α 差异 | **改善**：1056 → 1008px，待逐像素核对 Skia 的 conic AA |
| 61 | inline-linebox | 蓝框底部少 3 行 | **绘制顺序**：溢出父盒的行内盒被后面兄弟的块背景盖住；CSS 2.1 E.2 要求块背景全部先画 | **已修**：830 → 698 px（大带子消失），看板 blob 100 → 14px |

### 追加（同轮）

- `#56 canvas-in-frame` 锯齿：WebGL 上下文 `antialias: false`，整块被 `rotate(-4deg)` 旋转后边缘全是硬台阶。改 `antialias: true` 后可见差异降到 **4 px**。
- `#5 inline-boxes` 的 kbd「阴影方向反了」：`insetFill` 的 hole 偏移在着色器里是**居中坐标**，我按左上角传，结果「上 1px、下 2px」的边框把 2px 边推到了上方。改成 `(left-right)/2, (top-bottom)/2`。
- 圆角/圆形覆盖率从 8×8 超采样改成解析式（`clamp(0.5 - d)`，SDF 距离本身就是像素单位），去掉三处循环。

### 绘制顺序的正确形态（推翻上一版）

上一版「把溢出的行内盒延后到全树之后」是错的：行内层内部**仍按树序**，`inline-linebox` 的绿方块（后面的 inline-block）必须盖住前面的蓝色行内背景。
现在的做法（`src/render-golden.js`）是两趟，阶段按**最近的行内祖先**判定：

1. 阶段 3/4：非行内层的背景与边框（`draw(..., null, { skipText: true })`）；
2. 阶段 5：行内层（含其内部的块级子盒）的背景 + 所有文字，按树序（`{ skipBox: true }` 给纯文字的块）。

每趟都要 `setClip(item.clipChain)`——第一版漏了这步，`overflow-clip` 的裁剪直接消失（paint 2.14%）。
结果：`inline-linebox` 830 → 674 px，遮挡关系与参考一致（蓝 46–47、绿 48+）。

### 像素吸附：一次修好三条亚像素偏差

开 MSAA 后，轴对齐矩形的**分数边界**会产生半覆盖，Chrome 是把边界吸附到整像素的。
`fill()` 新增：无变换（单位阵）的矩形用 `round` 吸附边界；真圆（50% 半径）用「左 round / 右 ceil」的非对称吸附。

- `#41 table-layout` 分界线：格子边界 129.390625 → 129，可见差异 **184 → 0 px**。
- `#5 inline-boxes` 的 middle：`vertical-align: middle` 那行分数边界导致整行偏近 1px，墨迹位移 **0.93 → 0.09px**（与参考逐像素对齐）。
- `#37 list-markers` 圆点：原始 rect [38.5025, 38.5025, 52.995, 52.995]，中心 65.0；非对称吸附后 bbox **39–91、中心 (65.00, 65.00)、白色像素 2161**，与参考 0px 差异。

踩坑：真圆若也用 round，91.4975 被压到 91、右下边界整列掉在圆外（横纵各差 1px）；
floor/ceil 双外扩更差（1086px）；覆盖率公式从 `0.5-d` 改成 `1.0-d` 会把圆扩张过头（1254px）。

### 仍差：`#13 overflow-clip` 圆角裁剪

字符画对比：参考的角有 `.` 过渡像素（部分覆盖），我们是硬切 `O/#`——裁剪走 stencil，
二值 mask 没有覆盖率。可见差异 28px（4 角各 7px），判据 paint 0.00% / blob 0 全绿。
真修要把裁剪改成着色器里的 SDF 覆盖率合成（影响所有着色器），风险大，暂记待办。

### 绘制顺序第三趟：定位盒（阶段 8）

上一版两趟把「定位盒」也归进块级那一趟，于是绝对定位伪元素的背景（`.badge::before` 的橘块）
被画在**文字之前**，后面的兄弟块文字反而压在它上面——`pseudo-content` 里「星」字的上半截露了出来。
CSS 2.1 E.2 的阶段 8 在文字之后，所以补第三趟：定位盒（含它内部的普通流内容）最后画。

验证：x=40 那一列，参考与我们的 296–303 行全为橘色、304 行白字，逐行一致；
`pseudo-content` 596 → 570 px，v2 严判据回到 **62/62**（blob 19 → 0）。

### 待办：`pseudo-content` 的 1px

黄金路径 0 px，运行时路径 blob 19px（阈值 16）：两个伪元素文字（`★`、attr 的 `A`）在运行时表里比参考低 1px，
是行盒基线在「伪元素作为行内元素」时的量化差，与 #61 同源。


修完后按可见色差复量：background-layers 100 → **0 px**；text-mechanics 4675 → 3898 px
（大块消失，剩下的是字形级）；inline-boxes 1554 → 1770 px（kbd 圆角改对后，剩下的集中在
`vertical-align: middle` 那一段的字形位置）。

