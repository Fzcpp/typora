# 契约变更记录

## v0.5 · 2026-12-08

- 背景支持 linear / repeating-linear / radial 渐变与多层叠加

## v0.4 · 2026-12-08

- 圆角按四角分别解析（左上/右上/右下/左下）

## v0.3 · 2026-12-08

- 盒树补采 `boxShadow`；百分比圆角按 border box 的宽高解析

## v0.2 · 2026-12-08

- 盒树补采 `boxShadow` 计算值（多重阴影、inset）

## v0.1 · 2026-12-08

- 盒树补采边框颜色/样式/圆角、background-clip/origin
- 黄金样本扩到全量 60 例

## v0 · 2026-12-08

- 盒树 schema：path / rect / content / text / textRects / painted / style
- 绘制 IR 六类记录：rect、glyph、image、clip、effect、order
- 度量接口：`measureBatch(items) -> {width, ascent, descent, lineGap}[]`
- 黄金样本：`absolute-inset`、`box-sizing`、`inline-boxes`（Chrome 158.0.8127.108）
