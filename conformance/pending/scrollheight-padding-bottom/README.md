# #210 scrollheight-padding-bottom（pending · 巡检移交 N3 · 2026-12-23，基线 9b273aa）

**级别**：P2（Chief 裁定）。**状态**：构建页 RED 入 pending 不登记默认集（`cases.json` 保持 192 例/`next=208`）。**harness 空转**：`scrollHeight` 为 shim UINode getter，原生 DOM 采样恒正确，harness 绿不得冒称通过（同 #188 教训）。

## 机制

`get scrollHeight`（`compat/src/ui/tree.js:4576-4579`）= `max(clientHeight, contentExtent.bottom - layout.y - clientTop)`，`contentExtent` 只取子盒最大底边，从不加自身 `paddingBottom`。同构 `scrollWidth:4572` 未加 paddingRight（代码推断、未单测）。
最小形态：358×300 scroller（padding 18/16、overflow-y:auto）> 500px 内块 + 44px CTA。

## 复现与读数（9b273aa 构建页，`__typora.dom.document`）

- Typora：scrollHeight=562（=子底 544+顶 padding 18，漏底 18px）、scrollTop 钳位 262（=562-300）、CTA y=272；原版：scrollHeight=580（+底 padding 18）、钳位 280、CTA y=254。差值恰 18px 闭合。
- harness（临时登记）：runtime FAIL / conformance FAIL 为滚动位置采样差（goto 采样期 scrollTop 已被脚本置底、golden 顶态对账），与本例 scrollHeight 判定面无关，不作准入；构建页三项（scrollHeight 含底 padding、scrollTop 钳位上限、滚到底 CTA 位置）为准入面；格子阈值已收紧为 sh>=570 且 st>=275（原版 580/280 绿、Typora 562/262 红），harness 原生 DOM 下 sh 为正确值亦过。
- 不立 Space 键断言（Chrome 原版亦不滚，巡检已证）。
- golden：原版 Chrome 159.0.8154.113 现采隔离件（7 节点，已移证据区），未进默认 golden。

## 转正条件

compat 修复 scrollHeight/scrollWidth 计入 padding 后，构建页三项读数与原版一致（差<1px）再登记 #210。
