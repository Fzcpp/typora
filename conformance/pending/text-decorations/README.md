# 待办：GL 文字路径缺 text-decoration / text-shadow / text-stroke

2026-12-11 新增判定用例时发现。

**症状**：`conformance/pending/text-decorations`（用例 123）与 `current-color-system` 的早期版本：

- Chrome 的下划线 / 上划线 / 删除线与 `text-underline-offset` 正常绘制；
- typora 适配版完全没有这些线；
- `text-shadow` 的偏移影也没有；墨重差 46–58%。

**归因**：`compat/src/ui/painter.js` 有 `paintDecorations()` 和 text-shadow 分支，但浏览器运行走 `src/page/scene.js` → `src/gl/renderer.js` 的字形图集贴图路径，只画 quad，没有接文字装饰与阴影。

**状态**：未实现；登记会让判定集变红，故留在 `pending/`。
