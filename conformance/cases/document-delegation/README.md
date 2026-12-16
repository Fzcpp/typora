# #158 document-delegation（已转正 · 探针官 E6 建例；巡检 PAT-02）

**状态**：已转正。编号 **158** 回填登记（`cases.json` 157 例 / `next=166`，#158 位于 157 与 159 之间）。基线 `origin/main@c9009a6`（B4 PAT-02 修复 `document 委托冒泡尾段派发`），Chrome 159.0.8154.59，800x600。

## 机制

委托冒泡：子元素 click（bubbles:true）应触发 document 委托监听与 window 监听（boxhead `[data-close]` 设置弹层关闭模式）；host 冒泡为对照组。夹具 `conformance/cases/document-delegation/`（三格断言：1=document 委托 target=leaf，2=window 委托，3=host 冒泡对照）。

## 转正复测读数（基线 c9009a6）

- 生成：`node tools/golden.mjs --case document-delegation` → 8 节点；`node tools/reference.mjs --case document-delegation` → OK。
- 运行时：`node tools/runtime-layout.mjs --case document-delegation --emit-dir out/runtime --verbose` → **PASS** · 1/1 通过 · 节点 8。
- 判定：`node tools/conformance-typora.mjs --only=document-delegation --out verify-output/conformance-explore` → **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 7.8% · 盒 0/8。
- 回归：`npm test` → 282/282 通过（行为路径：修复合 `c9009a6` 后元素冒泡尾段派发到 document/window 监听器，三格断言全过；静态路径与真实 shim 路径结论一致）。

## 历史

- E6 建例时：真实 shim 路径 FAIL（`Element.dispatchEvent` 仅沿 parentElement 链派发，document/window 委托收不到），静态 conformance 为 PASS 对照；#158 临时登记验证后已恢复，夹具留 pending。
- B4 修复（PAT-02/PR #66，`c9009a6`）：元素冒泡链结束后继续派发到 document、再到 window 监听器，尊重 `stopPropagation` 与 `currentTarget/target`。质检独立复测 runtime PASS 8 节点、conformance 全门 PASS。

## 证据路径

`verify-output/conformance/document-delegation/reference.png`、`verify-output/conformance-explore/document-delegation/{adapted,diff}.png`；巡检证据 `.team/work/patrol/P0/diffs.md` PAT-02、`.team/work/patrol/P0/boxhead/settings/compare.png`。
