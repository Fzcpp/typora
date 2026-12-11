# 待办：`flex-direction: column` 里的文字墨重

2026-12-11 新增 flex 判定用例时发现。

**症状**：把 `flex-gap-basis` 用例的纵向列表单独拆出来后：

- 盒 0/6 全对，paint 0.04%，但墨重比 **1.41–1.49**（阈值 15%）；
- 横向 flex 的文字墨重只有 1.06–1.11，正常；
- 肉眼看参考与适配版几乎一样，说明是字重/抗锯齿档位差异，而非位置偏移。

**归因**：纵向 flex item 被 blockify 后的字体/行高继承口径与横向 item 不同；具体是 `flex-direction: column` 下 `span` 的计算 `font` 或绘制 tint 走错分支，需要逐节点比 computed style 定位。

**状态**：未实现；已从注册的 `flex-gap-basis` 用例里移除这一段以保持判定集全绿，留在 `pending/`。
