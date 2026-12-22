# #188 doc-query-root-self（pending · 探针官续单 2026-12-22，基线 876c22a）

> **转正（2026-12-22，基线 d50c9ec/PR #198 修复后）**：#188 `doc-query-root-self` 已登记入默认集（175 例/next=190）。回退开关（运行期）：`globalThis.__typoraDisableDocumentRootSelfQuery === true` 恢复旧委托行为（`compat/src/dom/shim.js:711-720`）。harness 绿仅子集记录，机制判据为浏览器构建页同口径四路（d50c9ec 复测四路全中、四格全绿）。
**状态**：FAIL（浏览器构建页同口径实测三查无一真，与真实游戏面一致），按纪律入 pending 不登记、不以 harness 全绿转正。编号 **188** 已由总组长预留（`next=187` 起点，`cases.json` 未登记此例）；转正条件见文末。**harness 双门全绿为空转**：判定管线在原生 DOM 上采样、从不经 shim 文档查询，本例在 harness 下恒绿，不能外推、不能作转正依据。

## 机制

脚本给 `html` 加类后，文档级 `querySelector`/`querySelectorAll`/`getElementsByClassName` 须能命中根元素自身；`documentElement.matches` 为对照（两臂应一致为真）。四格承载结论：绿=查询命中/真，红=查无。
真实面：`games/boxhead` 的 `html.has-stage` 就绪信号——类名在场、`matches` 为真，但文档查询查无（876c22a 实测）。

## 机理（代码级，与读数互证）

- 游戏侧：`games/boxhead/src/demo/gameDemo.ts:443` 在 `MenuStage.create` 成功后执行 `root.classList.add("has-stage")`，`root` 为 `document.documentElement`。两臂类名均已写入，写入路径无差。
- 文档对象：`compat/src/dom/shim.js:707-709` 的 `documentElement` 是独立 `new UINode("html")`，`body`（即 compiled 根）在 `shim.js:924-927` 被挂到其下；`documentObject.querySelector/querySelectorAll`（`shim.js:773-774`）与 `getElementsByClassName`（`756-758`）全部委托 `root.querySelector`，而 `root` 即 `body` UINode。
- 元素查询：`compat/src/ui/tree.js:412-436` 的 `scanSimpleSelector` 从 `scope._children` 起遍历、只测后代，从不测 `scope` 自身；非简单选择器路径（`tree.js:4298-4314`）同样只遍历子节点。故以 `body` 为作用域的文档查询天然漏掉 `html` 自身。
- 级联不受影响：选择器匹配走节点自身祖先链，`html.has-stage .fallback{display:none}` 两臂均生效；本例只考 JS 侧文档查询/等待语义。

## 最小复现

```js
document.documentElement.classList.add("probe-root");
document.querySelector(".probe-root");              // 期望 HTML，实测 null
document.querySelectorAll(".probe-root").length;     // 期望 1，实测 0
document.getElementsByClassName("probe-root").length;// 期望 1，实测 0
document.documentElement.matches(".probe-root");     // true（两臂一致）
```

## 复测读数（876c22a 双构建同口径，Chrome 159.0.8154.113）

同口径四路读数（`probe-split/clues4b-results.json` 构建页、`probe-split/clues4-results.json` 真实页）：

| 口径 | 原版 | Typora 臂（真实页） | Typora 臂（浏览器构建页） |
|---|---|---|---|
| htmlClassName | "has-stage"（含 menu-open） | 同 | "probe-root" |
| querySelector | HTML | null | null |
| querySelector("html.probe-root") | HTML | null | null |
| querySelectorAll 长度 | 1 | 0 | 0 |
| getElementsByClassName 长度 | 1 | 0 | 0 |
| documentElement.matches | true | true | true |
| 格子（构建页） | — | — | bad/bad/bad/ok |
| 根结构 | de 子=[head,body] | de 子=[body]，body 父=de | de 子=[body]，body 父=de |

- 浏览器构建页四格为 bad/bad/bad/ok，与真实页四路查无逐字一致——矛盾闭环：harness 全绿不是构建形态差异，是判定管线空转（见下）。
- harness 侧（`tools/runtime-layout.mjs`）：管线在原生 DOM 上直接 `build(document.body)` 采样（`:363`），从不安装 shim 文档对象；`conformance-typora` 渲染吃同一份原生采样结果。故本例 harness 双门恒绿，与 shim 查询语义无关。已附运行期报告：runtime 格子背景全绿（`rgb(47, 191, 113)` ×4）。

## 怀疑层（待修复单拆解，本单不断言）

- 文档级作用域含根错误：`compat/src/dom/shim.js` 文档查询入口须在文档作用域时先测 `documentElement` 自身，或 `tree.js` 文档级入口补根自测；元素级 `querySelector` 保持不含自身语义不变。
- 附带结构差：根 `de` 子节点仅 `[body]`，原版为 `[head,body]`（`head` 为独立空节点未挂根下）。本例四路不依赖 head，作线索登记，不在本例判定内。

## 转正条件

- compat 面修复文档级查询作用域后，以**浏览器构建页同口径实测**（四路全命中 + 格子全绿）为准入复测：转绿后再走登记流程登记 #188。harness 双门绿不作数（空转面）。
- 不放宽任一阈值、不改 golden 期望凑绿。
