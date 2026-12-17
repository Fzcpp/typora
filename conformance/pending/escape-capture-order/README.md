# #177 escape-capture-order（待判定 · PAT-35 复诊探针，2026-12-17）

**状态**：已实测分层——静态门 PASS 对照，built 行为门部分红。编号 **#177** 为本轮分诊顺延号（临时登记验证后已恢复未登记，主线以届时实测为准）。基线 `origin/main@498d8f5`（含 PAT-35/36 合入 `2bbe2ed` 与 elementFromPoint `31715f9`），Chrome 159.0.8154.59，800x600。失败入 pending，不留红门；本单不改产品代码。

## 机制（真实页链）

- 菜单：`games/boxhead/ui/core.js` 在 `window` 以 capture 注册 keydown；暂停打开时 `navScope()` 返回 `#pause`，先 `e.stopImmediatePropagation()`，Escape 再经 `BH.back.resume` 调用 `game.setPaused(false)`。
- 引擎：`games/boxhead/src/game/Game.ts` 在 `window` 以 bubble 注册 keydown；Escape/KeyP 调用 `togglePause()`。浏览器次序为 window capture → target → document/window bubble，capture 的立即停止应阻止 bubble toggle。
- 当前 shim：`addListener` 只保存 handler，不保存 options.capture；平台键盘路径固定 `dispatchTo(document) → dispatchTo(window)`，`dispatchTo` 仅在同一 listener 集合内按 `stopImmediatePropagation` 截断。

## 与 #173 的区别

#173 只测同目标（document）两个 bubble listener 的立即停止，未覆盖 capture/bubble 相位差。真实页失败是相位与跨目标次序问题，不是同目标循环问题。

## 最小复现与读数

夹具 `conformance/pending/escape-capture-order/`：格 1 capture 恢复执行、格 2 bubble toggle 抑制、格 3 最终 RUNNING、格 4 注册顺序无关（bubble 先注册仍须 capture 先行）。在分支上复制到 cases 并临时登记 #177 后，以原版 Chrome 生成 golden/reference，再跑：

```powershell
node tools\golden.mjs --case escape-capture-order
node tools\reference.mjs --case escape-capture-order
node tools\runtime-layout.mjs --case escape-capture-order --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=escape-capture-order --out verify-output\conformance-explore
node tools\build-page.mjs --case escape-capture-order
```

- 静态门：runtime **PASS**（8 节点）；conformance **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 7.8% · 盒 0/8。静态路径的事件对象/派发次序与原版一致，只作契约对照。
- built 行为门：格 1/2/3 绿、格 4 红（先注册 bubble 时未按 capture 相位优先，状态仍 RUNNING 但顺序断言失败）。这与真实页「两监听都执行、最终切回 paused」同指 capture 相位丢失；#173 同目标用例不覆盖此分量。
- 回归：`npm test` 314/314。

## 定性与转正条件

根因层为 compat 事件派发：window/document listener 记录须区分 capture，平台键盘路径须按 capture → target → bubble 次序派发，且立即停止须跨相位生效。修复后须以本例 built 格 1–4 全绿 + boxhead 双视口两轮 Escape 复巡（250/900ms 均 playing）定夺；静态绿不单独转正。
