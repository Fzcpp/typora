# 契约 v0

三个契约沿用 `../switch/docs/ARCHITECTURE.md` 第四节，不新增：A 布局、B 绘制、C 对拍。
这里只冻结「输入/输出样本」，让并行 track 各自验收。

## 1. 黄金盒树

格式见 [`box.schema.json`](box.schema.json)，由 `tools/golden.mjs` 从**原版 Chrome**抽取。

- `path`：从 `body` 开始的结构路径 `body/div[1]/span[2]`，与 `verify-scene` 的匹配口径一致；
- `rect`：`getBoundingClientRect()`，border box，视口坐标；
- `content`：content box，由 `rect` 减 border 与 padding 算出（替换元素按内容区处理）；
- `text`：元素自身的直接文本（不含子元素文本）；
- `textRects`：每个文本节点的每个行片段矩形，`Range.getClientRects()`；
- `painted`：`display != none && visibility != hidden && opacity > 0 && 面积 > 0`；
- `style`：只保留布局与绘制需要的计算值（display、position、盒模型、字体、颜色、flex/grid、变换等）。

黄金样本只由 owner 用原版 Chrome 生成；更新必须单独提交并写明 Chrome/字体/平台变化。

## 2. 绘制 IR

六类记录，按 `order` 稳定排序：

| 类型 | 字段 | 说明 |
| --- | --- | --- |
| `rect` | `box, color, radius, clip` | 背景、边框、纯色块 |
| `glyph` | `box, text, font, color, baseline` | 文字；运行期按图集合并 |
| `image` | `box, src, fit, clip` | 图片与 canvas 纹理 |
| `clip` | `box, radius, mode` | 裁剪栈（矩形或圆角） |
| `effect` | `box, shadow, blur, blend` | 阴影、模糊、混合 |
| `order` | `box, z, stacking` | 层序（CSS 2.1 附录 E） |

所有坐标是布局输出的 CSS px；`exact` 模式逐条绘制，`fast` 模式批处理。
IR 不包含布局计算，也不包含字形的像素——字形由文字层提供图集条目。

## 3. 度量接口

```text
measureBatch(items: {text, font}[]) -> {width, ascent, descent, lineGap}[]
```

- 一次批量进出，**禁止**在布局过程中逐属性回调 JS；
- 结果按 `font` 缓存，缓存键包含字体、字号、字重、字距；
- 桌面用平台光栅器，微信按平台各烘一份图集。

## 4. 并行边界

- 布局 track 只吃「样式树 + 冻结度量表」，输出盒树；
- 渲染 track 只吃「黄金盒树 + 预烘焙图集」，输出像素；
- 文字 track 只吃「文本 + 样式」，输出度量与字形；
- 判定 track 维护 runner、墨迹、归因、fuzz、teeth、宪法；
- 共享文件由 owner 独占：`boot.js`、`package.json`、CI、`conformance/cases.json`。

## 5. 变更流程

契约 v0 改动走 RFC：

1. 在 `contract/CHANGELOG.md` 追加一条，写清动机与影响面；
2. 重新生成全部黄金样本；
3. 全量判定集重跑，确认没有实现侧回归；
4. owner 合并后，四个 track 同步升级。

没有 RFC 的契约改动一律拒绝——并行开发最怕的不是错，是各写各的。
