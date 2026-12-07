# 渲染缺口（2026-12-08）

全量 60 个黄金样本，`node tools/render-all.mjs` 的结果：**60 PASS / 0 FAIL**。
判定不看总像素比，而是「paint ≤ 0.5% 且最大连通块 ≤ 16px」；T2 之前文本区域两边都遮掉。

## 已落地机制

盒模型、绝对定位、flex / grid 盒、圆角（圆/椭圆/四角不同）、外阴影、inset 阴影、
实线/虚线边框、linear / repeating / radial 渐变、多层背景、background-size/position/repeat、
background-clip、层序与 z-index、变换继承、opacity、列表标记、伪元素、canvas / img 纹理。

### 图片重采样口径（2026-12-08 定）

Chrome 画 `<img>` 用的是 **双线性 + 采样钳位在源矩形边界**：`drawImageRect` 的 src rect
既参与映射，也把过滤足迹限制在矩形内，裁切边不会混进矩形外的纹素。

一次走过的弯路（勿重复）：

1. 用 canvas2d `imageSmoothingQuality:"high"` 预缩放 → 那是 Mitchell 立方核，
   边界外溢 1.5 个源像素，参考图 `cover` 两边各差 1–2px（最大连通块 26px）；`"low"` 也只是双线性，
   但仍会在裁切边外溢半纹素。
2. 半纹素 UV 偏移、`drawImage` 源矩形预缩放、「整图缩放后取中心」都没有解决，
   因为它们只改映射偏移，没有改「过滤足迹是否越界」这条语义。

现在的做法：纹理上传原图，`fillTexture` 传 `natural`（真实像素尺寸）与
`clampRect`（纹素边界 `[x0,y0,x1,y1]`），片元着色器在纹素坐标里把采样点钳到
`[x0+0.5, x1-0.5]`，再由 GL 做双线性。`image-object-fit` 从 26px → 0px。

## 已知缺口

| 组 | 现状 |
| --- | --- |
| 文字 | gl2 不画字，比对时两边遮罩；T2 目标 |
| 图片降采样 | 只用 GL 双线性，没有 mipmap；源图远大于盒子时会比 Chrome 锐 |
| 动画 | 只按合成器当前帧抽一次，未做时间轴回路 |

## 下一站

T2：字形图集、度量、行内流；先把 `inline-baseline`、`text-mechanics`、`background-clip:text`
从遮罩换成真实绘制，再加墨迹重心 ≤0.5px 的判定。
