# #158 document-delegation（巡检 PAT-02 / U-02 复现 · 探针官 E6）

**状态**：真实 shim 路径缺口（FAIL），静态 conformance 夹具为 PASS 对照。未登记 `cases.json`；临时登记 #158 验证后已恢复。编号 158 为顺延号，请 Chief 确认。

## 机制
委托冒泡：子元素 click（bubbles:true）应触发 document 委托监听与 window 监听（boxhead `[data-close]` 设置弹层关闭模式）；host 冒泡为对照组。夹具 `conformance/pending/document-delegation/`（三格断言：1=document 委托 target=leaf，2=window 委托，3=host 冒泡对照）。

## 静态对照读数（Chrome 159.0.8154.59）
- 生成：`node tools/golden.mjs --case document-delegation`；`node tools/reference.mjs --case document-delegation`
- 运行时：`node tools/runtime-layout.mjs --case document-delegation --emit-dir out/runtime` → PASS
- 判定：`node tools/conformance-typora.mjs --only=document-delegation --out verify-output/conformance-explore` → PASS · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 6.9% · 盒 0/8
- 说明：静态路径在真实 Chrome 派发（原生冒泡到 document/window），只证明浏览器契约；不覆盖 shim 的 Element.dispatchEvent。

## 真实路径 FAIL 证据（巡检 + 源码）
- 巡检 PAT-02（`.team/work/patrol/P0/diffs.md`）：`document.addEventListener('click', ...)` 点子元素不触发；boxhead 设置弹层 `[data-close]` 永久不关闭（叠加 PAT-01/PAT-06 构成 P0 死锁）。对照图：`boxhead/settings/compare.png`。
- 源码：`compat/src/ui/tree.js:3361-3417` `Element.dispatchEvent` 仅沿 `node = node.parentElement` 链派发，循环结束直接返回，从不调用 shim 的 documentListeners/windowListeners（`compat/src/dom/shim.js:726-728, 818-824` 的独立存储与 `dispatchTo` 仅在 `documentObject.dispatchEvent`/`windowObject.dispatchEvent` 入口被调用）。元素冒泡到 documentElement 即止，document/window 委托收不到。

## 怀疑层与修复建议
- compat 事件派发（tree.js + shim.js）：元素冒泡链结束后，若 `bubbles && !propagationStopped`，应继续派发到 document 监听器、再到 window 监听器（与浏览器路径一致：element → … → document → window），并正确设置 `currentTarget`/`target`，尊重 document 层 `stopPropagation`。
- 建议补行为门：built 页点击子元素断言 document 委托命中（boxhead 设置关闭）+ compat 单测覆盖 document/window 两段。
- 优先级：P1（跨游戏；boxhead 弹层死锁为 P0 表现）。

## 证据路径
`verify-output/conformance/document-delegation/reference.png`、`verify-output/conformance-explore/document-delegation/{adapted,diff}.png`（静态对照）；巡检证据 `.team/work/patrol/P0/diffs.md` PAT-02、`.team/work/patrol/P0/boxhead/settings/compare.png`、`scripts/probe-boxhead-modal*.mjs`。
