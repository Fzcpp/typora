# #173 escape-immediate-stop（已登记待质检 · PAT-35 探针官建例）

**状态**：已修复并登记（待质检复核）。编号 **173** 由 Chief 分配（`cases.json` 163 例 / `next=175`，与 #169 登记并集）。修复基线 `origin/main@245b93e`，Chrome 159.0.8154.59，800x600；修复前 FAIL 证据保留见下。

## 机制（最小复现）

同目标多监听器立即停止：document 上注册两个 Escape keydown 监听器，先者 resume 并调 `stopImmediatePropagation()`，后者（切换暂停）不得执行。原版 Chrome：先者执行、后者被抑制、面板 RUNNING。

## 来源证据（B17 boxhead 独立验收）

- boxhead 两视口 Typora 第二次 Escape 后仍停 #pause（`escapeResumeWorked=false`），恢复按钮可用；原版恢复成功（`.team/work/autoplay/validation/logs/boxhead-*-typora.json`，基线 `1494d8b`）。
- 源码：`compat/src/dom/shim.js:358` `stopImmediatePropagation` 仅转调 `stopPropagation`（设 `propagationStopped`）；`dispatchTo`（`:465-470`）循环从不检查该标记，后续 handler 继续执行。另 `:872` document 侧同样仅设标记。

## 最小复现

`conformance/pending/escape-immediate-stop/index.html` + `style.css` + `case.js`。在分支上复制到 `conformance/cases/escape-immediate-stop` 并临时登记 #173 后：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case escape-immediate-stop
node tools\reference.mjs --case escape-immediate-stop
node tools\runtime-layout.mjs --case escape-immediate-stop --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=escape-immediate-stop --out verify-output\conformance-explore
node tools\build-page.mjs --case escape-immediate-stop
```

## 原版 vs 适配（Chrome 159.0.8154.59，800x600；基线 880f279）

- 原版 golden（11 节点）：面板 RUNNING（绿），span 纵位 y=242。
- 适配 runtime：**FAIL**（盒 2/11）——面板 text `PAUSED`（先者 resume 被后者切回暂停，行为格 3 红的布局投影）；两 span 纵移 Δ9（y 期望 242 vs 适配 233），body 高 Δ1.02。静态断言格 1,2,3,4 在 built 页全绿（构建页走另一派发路径），静态内核门为准（分层记账，与 #158/#166 同类）。
- 判定 conformance：**FAIL** · paint 0.03% · 连通块 151px · 墨迹 0px · 墨重 275.1% · 盒 2/11 · 原因 `blob+ink-mass+rects`。

## 怀疑层与转正条件

- compat 事件派发（主）：`dispatchTo` 须在 handler 返回后检查立即停止标记并终止循环；`ShimEvent.stopImmediatePropagation` 须设独立标记（现与 stopPropagation 共用 `propagationStopped`，无法区分同目标后续 handler 与冒泡停止）。
- 转正条件：修复后本例静态门全过 + built 页行为门绿（两格断言框架不变）再登记转正；不放宽判据。与 #157（keydown 字段）区别：本例为同目标派发次序语义，字段已由 #157 补齐；与 #158（document 委托尾段）区别：本例为同 store 内立即停止，委托链本身通。

## 证据

`verify-output/conformance/escape-immediate-stop/reference.png`、`verify-output/conformance-explore/escape-immediate-stop/{adapted,diff}.png`；B17 证据 `.team/work/autoplay/validation/logs/boxhead-*-typora.json`。
