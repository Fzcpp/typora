# #178 element-client-rects（待判定 · PAT-36 后续缺口探针，2026-12-17）

**状态**：已实测分层——静态门 FAIL（有牙），内置 built 路径格全绿。编号 **#178** 为本轮分诊顺延号（临时登记验证后已恢复未登记）。基线 `origin/main@498d8f5`，Chrome 159.0.8154.59，800x600。失败入 pending，不留红门；本单不改产品代码。

## 机制（真实调用链）

`games/boxhead/ui/core.js:389` 关闭弹层时为 `document.contains(top.opener) && top.opener.getClientRects().length` 后聚焦 opener。PAT-36 已补 `document.contains`，但元素 `getClientRects()` 在当前树实现中缺失（仅 Range 桩返回空数组），真实页因此产生 `top.opener.getClientRects is not a function`。

## 浏览器契约

可见元素返回长度 1 的列表且首项与 `getBoundingClientRect()` 一致；脱离文档或 `display:none` 返回空列表；全程不抛错。Range 的空列表语义不得冒充元素实现。

## 最小复现与读数

夹具 `conformance/pending/element-client-rects/`：格 1 可见长度、格 2 首项几何、格 3 脱离文档空列表、格 4 隐藏空列表。复制到 cases、临时登记 #178 后原版 Chrome 生成 golden/reference，再跑 runtime/conformance 与 built：

```powershell
node tools\golden.mjs --case element-client-rects
node tools\reference.mjs --case element-client-rects
node tools\runtime-layout.mjs --case element-client-rects --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=element-client-rects --out verify-output\conformance-explore
node tools\build-page.mjs --case element-client-rects
```

- 静态门：runtime **FAIL**（盒 5/10）：body/stage/host/opener/leaf 高度累计差 4–7.5px（夹具行盒量测噪声另计）；conformance **FAIL** · paint 0.38% · 连通块 553px · 墨迹 0px · 墨重 50.8% · 盒 5/10 · `blob+ink-mass+rects`。行为格在静态参考侧为全绿真值，红门来自适配布局/文字量测分量，不冒充 API 结论。
- strict 行为门（探针）：`typeof element.getClientRects === 'undefined'`，调用即 TypeError——与真实页关闭弹层 pageerror 同链。修复切口为 UINode 补元素 `getClientRects()`（可见单盒、隐藏/脱离空列表）。
- 内置 built 页格 1–4 绿（该路径不经 strict 元素代理），静态与平台路径分开记账；`npm test` 314/314。

## 与 #174 的区别

#174 只测 `document.contains` 三态；本例在其之后紧接的元素几何 API。两者同属 strict-dom 映射层，但不是同一缺口。转正条件：元素 API 补齐且静态门全绿、关闭弹层无 pageerror 后再定夺。
