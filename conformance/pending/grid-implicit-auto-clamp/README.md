# #209 grid-implicit-auto-clamp（pending · 巡检移交 N2 · 2026-12-23，基线 9b273aa）

**级别**：P1（Chief 裁定）。**状态**：RED 入 pending 不登记默认集（`cases.json` 保持 192 例/`next=208`）。

## 机制

隐式 `auto` 单列被 flex 子项 max-content 超定宽不收缩（`grid.rs:995-997` 取 intrinsic_width、`:1016` free_w 只加宽不夹取）。最小形态：304 定宽 grid（省略 columns）> flex 行（28px 序章 + 普通 div·min-width:auto）含 300px 高内块 + 长中文段。
注：首版纯文本子项在双臂均 304 不复现（量高路径不同），换高内容形态后复现——夹具形态已按真实面修正。

## 复现与读数（9b273aa 构建页）

- Typora：step w=537.4（超定宽 304）、p w=469.4 h=36 right=539.4；原版：step w=304、p w=236 h=54 right=306。格子 Typora bad/bad/bad、原版三格 ok（p-wraps 阈值已收紧为 >=48：原版 3 行 h=54 绿、Typora 2 行 h=36 红）。
- harness 子集（临时登记、新形态）：runtime/conformance 以本次亲跑读数为准入子集（见报告）；构建页 RED 为主判据。
- golden：原版 Chrome 159.0.8154.113 现采隔离件（11 节点，已移证据区），未进默认 golden。

## 转正条件

布局线给 Auto 列加 used>cw 负向夹取后，构建页 step 宽≈304 且 p 高≈两行以上转绿再登记 #209。
