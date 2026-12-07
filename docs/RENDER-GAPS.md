# 渲染缺口（2026-12-08）

全量 60 个黄金样本，`node tools/render-all.mjs` 的结果：**41 PASS / 19 FAIL**。
判定不看总像素比，而是「paint ≤ 0.5% 且最大连通块 ≤ 16px」；文本区域两边都遮掉。

## 已通过

盒模型、绝对定位、flex / grid 盒、圆角（圆/椭圆/四角不同）、外阴影、inset 阴影、
实线/虚线边框、linear / repeating / radial 渐变、多层背景、transform 之外的大部分静态盒。

## 失败分组

| 组 | 用例 | 根因 |
| --- | --- | --- |
| 图片 / 画布 | `canvas-image`、`canvas-in-frame`、`canvas-pixels`、`canvas2d-draw`、`image-object-fit` | 还没有纹理上传与 `object-fit`；canvas 子节点没有合成 |
| 裁剪 / 背景尺寸 | `background-clip`、`background-sizing`、`overflow-clip` | 没有裁剪栈；`background-size / position` 未消费 |
| 层序 | `paint-order`、`z-index`、`pseudo-content` | 绘制顺序按 DOM，没有 stacking context；伪元素还没进黄金盒树 |
| 变换 | `transform-bounds`、`transform-units` | 没有矩阵；黄金只有变换后的 rect，缺未变换布局盒 |
| 文字 / 动画 | `inline-baseline`、`list-markers`、`ui-controls`、`ui-animation` | 不画字；列表标记与 keyframes 未实现 |
| 交互快照 | `ui-interactive` | 黄金抽取没执行 `cases.json` 的 clicks，参考图是点击后状态 |
| 运行时 DOM | `dom-runtime` | 抽取等待时间与参考不一致，动态节点可能少 |

## 优先顺序

1. 黄金抽取支持 clicks（修 `ui-interactive`，一行开关）
2. 裁剪栈（`overflow-clip`、`background-clip`、`canvas-in-frame`，约 5.5 万像素）
3. 层序（`paint-order`、`z-index`，约 3.7 万像素）
4. 变换（`transform-bounds`、`transform-units`，约 0.2 万像素，但要先扩 schema）
5. 图片 / canvas 纹理（约 6 万像素）
6. 文字与伪元素（T2）
