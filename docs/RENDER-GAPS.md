# 渲染缺口（2026-12-08）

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
| 真实页面文字 | 黄金驱动的渲染已通；真实页面要等 T3 布局给出每行文本与位置 |
| 断行 / shaping | 现在由 Chrome（黄金）给行；Rust 内核要在 T3 复刻，边界由逐字符偏移判定 |
| 图片降采样 | 只用 GL 双线性，没有 mipmap；源图远大于盒子时会比 Chrome 锐 |
| 动画 | 只按合成器当前帧抽一次，未做时间轴回路 |
| 文字裁剪 + 裁剪栈 | `background-clip:text` 的离屏目标没接裁剪栈（标题一般不被裁） |

## 下一站

T3：布局重写与 Rust 内核（`src/layout/js.js` 2890 行）。先把「行内流 + 断行」从黄金接管，
判定仍用现在的黄金数据：逐字符偏移、行盒、基线都能直接比对。
