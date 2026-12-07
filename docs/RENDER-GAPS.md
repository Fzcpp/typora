# 渲染缺口（2026-12-08）

全量 60 个黄金样本，`node tools/render-all.mjs` 的结果：**55 PASS / 5 FAIL**。
判定不看总像素比，而是「paint ≤ 0.5% 且最大连通块 ≤ 16px」；文本区域两边都遮掉。

## 已通过

盒模型、绝对定位、flex / grid 盒、圆角（圆/椭圆/四角不同）、外阴影、inset 阴影、
实线/虚线边框、linear / repeating / radial 渐变、多层背景、transform 之外的大部分静态盒。

## 失败分组

| 组 | 用例 | 根因 |
| --- | --- | --- |
| 图片 | `image-object-fit` | cover 裁切边缘半像素 |
| 文字裁切 | `background-clip` | `background-clip:text` 需要字形遮罩 |
| 运行时 DOM | `dom-runtime` | 动态 DOM 的等待时间与参考不一致 |
| 文字 / 动画 | `inline-baseline`、`list-markers`、`ui-controls`、`ui-animation` | 不画字；列表标记与 keyframes 未实现 |
| 运行时 DOM | `dom-runtime` | 抽取等待时间与参考不一致，动态节点可能少 |

## 优先顺序

6. 文字与伪元素（T2）
