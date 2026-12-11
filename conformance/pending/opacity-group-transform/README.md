# 待办：opacity 分组 + transform 的合成顺序

2026-12-11 新增判定用例时发现。

**症状**：`conformance/pending/opacity-group-transform`（用例 124）：

- paint **12.22%**，最大连通块 **29693px**；
- 旋转的半透明父组 + 内层位移 / 嵌套 opacity，与原版合成结果差异明显；
- 盒 0/7，说明是绘制而非排版问题。

**归因**：`renderer` 的 own-group 区域对轴对齐元素走 scissor 小区域，旋转元素退回全屏；组内元素的 transform/程序化混合顺序可能与 Chrome 的离屏组合成不一致。需要逐层 FBO 对拍定位。

**状态**：未实现；登记会让判定集变红，故留在 `pending/`。
