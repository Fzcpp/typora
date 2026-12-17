# #174 document-contains-map（已登记待质检 · PAT-36 探针官建例）

**状态**：已修复并登记（待质检复核）。编号 **174** 由 Chief 分配（`cases.json` 163 例 / `next=175`，与 #169 登记并集）。修复基线 `origin/main@245b93e`，Chrome 159.0.8154.59，800x600。静态门 PASS 对照；平台行为门由 compat strict-dom `document.contains` 映射修复并加单测锁定。

## 机制（最小复现）

`document.contains(node)` 须返回布尔：已挂载 true、未挂载 false、null false，且不抛错。原版 Chrome 四格断言全过。

## 来源证据（B17 boxhead 独立验收）

- Typora 两视口关闭设置/排行榜/帮助各产生 1 次 pageerror `[strict-dom] document.contains is not mapped by the adapter`（每组合 3 次），原版 0 次（`.team/work/autoplay/validation/logs/boxhead-*-typora.json`，基线 `1494d8b`）。
- 调用点：`games/boxhead/ui/core.js:389` 关闭弹层时 `document.contains(top.opener)`。
- 源码：compat 的 `documentObject` 未映射 `contains`（strict-dom 适配层按白名单映射，缺映射即抛错）；同文件 `scope.contains`（Node.prototype 形态）为另一路径，不混。

## 最小复现

`conformance/pending/document-contains-map/index.html` + `style.css` + `case.js`。在分支上复制到 `conformance/cases/document-contains-map` 并临时登记 #174 后：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case document-contains-map
node tools\reference.mjs --case document-contains-map
node tools\runtime-layout.mjs --case document-contains-map --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=document-contains-map --out verify-output\conformance-explore
node tools\build-page.mjs --case document-contains-map
```

## 原版 vs 适配（Chrome 159.0.8154.59，800x600；基线 880f279）

- 静态门：runtime **PASS**（9 节点）；conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 7.8% · 盒 0/9；built 页四格全绿、逐节点最大差 0.000px。静态与 built 静态路径均不经 strict-dom 适配层，故全绿只证明浏览器契约。
- 平台行为门（真实失败层）：strict-dom 适配器缺 `document.contains` 映射，调用即抛 pageerror（B17 两视口各 3 次实证）。修复须在 compat 适配层补映射（contains 沿 parentElement 链判祖先），静态门保持全绿不变。

## 怀疑层与转正条件

- compat strict-dom 适配（主）：`documentObject.contains` 映射缺失。
- 转正条件：平台路径行为门（strict-dom 下 contains 三态返回布尔不抛错，compat 单测或 built 页断言）通过后，同例静态门全过再登记转正；静态 PASS 单独不构成转正依据。与 #158（委托冒泡）/ #157（键盘字段）区别：本例为适配层 API 映射缺口，非派发链问题。

## 证据

`verify-output/conformance/document-contains-map/reference.png`、`verify-output/conformance-explore/document-contains-map/{adapted,diff}.png`；B17 证据 `.team/work/autoplay/validation/logs/boxhead-*-typora.json`（no-pageerror 步 3 次 pageerror）。
