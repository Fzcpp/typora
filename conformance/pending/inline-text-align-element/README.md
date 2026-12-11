# 待办：`text-align:center` 容器中的 inline 子元素

2026-12-11 新增 css-wide-keywords 判定用例时发现。

**症状**：按钮里一个仅含字形的 `<span>`：

- Chrome 的 span 盒 `x=168.28`（在 300px 容器里居中）；
- typora 运行时表 `x=37`（贴内容左边），最大盒差 131.28px；
- 同一行的块级 `<strong>` / `<small>` 位置正确。

**归因**：Rust 内核内联行组装已经按 `text-align` 算 `aligned` 偏移，但 inline **元素**项（`InlineEntry::Element`）在行内的可见宽度或游标推进没有按同样口径参与居中，或者首行被当作块级内容处理。需要单独定位，不与 CSS 全局关键字混入同一用例。

**状态**：未实现；登记会让判定集变红，故留在 `pending/`。
