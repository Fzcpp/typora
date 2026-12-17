# #176 hud-progress-overlap（待判定 · PAT-38 探针官 2026-12-17）

**状态**：已转正（PROMOTE-176，基线 `origin/main@8728f82`，Chrome 159.0.8154.59）。编号 **#176** 正式登记（164 例 / `next=176`）。双视口 390x844 与 1000x900 复跑：runtime/conformance 双 PASS（见转正节），built 四格全绿；golden 均于本基点由原版 Chrome 现生成（未手改），门未放宽。

## 几何口径订正（渲染官协查，基线 245b93e 复跑）

此前把 golden 视觉 `rect` 与 runtime 未变换 `layout` 混比，得到「进度条右偏 136.5px」的假偏差。实测双口径：

- `.progress-wrap`：golden `rect=[58.5,58,273,27.39]`、`layout=[195,58,273,27.39]`、`matrix=[1,0,0,1,-136.5,0]`；runtime `layout=[195,58,273,27.39]`、同 matrix。**进度条 layout 一致，视觉盒由同一矩阵居中后一致**；此前 adapt x=195 vs 原版 58.5 的表述作废。
- 静态 layout 最大差 16.937px 来自左 HUD（level-chip/stat 文本盒与换行），与进度条居中变换无关，须单列为量测/换行分量。

## 机制与几何前提（最小夹具不重叠）

最小夹具复刻窄屏 HUD 同层结构：`.hud{position:fixed;z-index:10}` 与 `.progress-wrap{position:fixed;z-index:10;top:58px;left:50%;transform:translateX(-50%);width:min(360px,70vw)}`。但在**本最小夹具的真实参考图**中，暂停钮中心为 `(321,43.39)`，位于进度条 top=58 之上，两盒不重叠；原版断言为 1,2,3 红、4 绿（格 4 `z-index` 同层），状态 `paused`——即原版命中暂停钮并暂停。

真实页几何不同：B17 原版暂停钮 rect `{304,41,34,34}`、中心 `(321,58)`，中心恰为进度条顶边，`elementFromPoint` 返回 `DIV#progress-wrap`（0/36），点击不暂停（Escape 另路打开）。两者差异来自真实页 HUD 高度/按钮纵位（中心 y=58）与最小夹具（中心 y=43.39）的几何前提不同，不得把真实页遮挡结论套到本夹具，也不得把夹具不重叠反推真实页无遮挡。

## 来源证据（B17 独立验收）

- .team/work/autoplay/validation/logs/sheep-sheep-390x844-{original,typora}.json 与截图 `evidence/sheep-sheep/390x844/original/before-pause.png`：原版 390 Typora 路径失败分量为中心命中 progress-wrap、点击后仍 playing；同路径 Typora 命中按钮并成功暂停。
- CSS：`games/sheep-sheep/styles.css` `.hud{z-index:10}`、`.progress-wrap{z-index:10;top:70px}` 窄屏 `top:58px`，与 34px 暂停钮重叠（原页）。

## 最小复现

`conformance/pending/hud-progress-overlap/index.html` + `style.css` + `case.js`。在分支上复制到 `conformance/cases/hud-progress-overlap` 并临时登记 #176 后（视口随 golden=390x844）：

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case hud-progress-overlap --width 390 --height 844
node tools\reference.mjs --case hud-progress-overlap
node tools\runtime-layout.mjs --case hud-progress-overlap --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=hud-progress-overlap --out verify-output\conformance-explore
node tools\build-page.mjs --case hud-progress-overlap --viewport 390x844
```

## 原版 vs 适配（Chrome 159.0.8154.59，390x844；基线 245b93e）

- golden（30 节点，viewport 390x844，由原版 Chrome 生成，未手改）：进度条视觉 rect `[58.5,58,273,27.39]`、layout `[195,58,273,27.39]`；暂停中心 `(321,43.39)` 在进度条之上；状态 `paused`；断言真值按参考图为格 1/2/3 红、格 4 绿（见 case.js 订正注释）。
- 静态门：runtime **FAIL**（盒 16/30）——左 HUD 量测/换行分量：`.hud-left` 期望 `[10,8,180,71]` vs 适配 `[10,14,195,58]`（Δ14.7），level-chip 内 small/strong Δ12.58、stat Δ0.02 另计；进度条 layout 一致（最大 layout 差 16.937px 全部来自左 HUD 分量）。conformance **FAIL** · paint 0.22% · 连通块 163px · 墨迹 0px · 墨重 720.8% · 盒 16/30 · 原因 `blob+ink-mass+rects+text`。
- built 行为门（订正记录）：构建页四格均生成，状态 `paused`；视觉盒由 matrix tx=-136.5 居中，与原版视觉 rect 一致。`document.elementFromPoint` 在 strict shim 下的可用性须以其自身错误记录为准（断言格 2 已容错记红，不再沿用旧「四格全绿」表述）。
- 回归：`npm test` 301/301。

## 同源判断与定性（订正）

- **真实页遮挡：原页 CSS 缺陷**（同 z-index:10 靠文档序、窄屏 top:58px 盖钮），非 Typora 回归；Typora 390 PASS 不得反向豁免，B17 sheep 原版仍记 FAIL。修复属原页子仓 PR（避让/降层级/pointer-events），须另行授权。
- **引擎侧进度条居中：无缺陷**——layout 与视觉 rect 双口径均一致，此前「右偏 136.5px」为混比假偏差。
- **静态 16/30 真因：左 HUD 量测/换行/flex shrink 分量**（level-chip 文本盒与容器高），须与遮挡分开分诊；与 PAT-34（#169 内在宽钳制）、PAT-09（#167 列交叉）、PAT-35/36（事件派发/适配映射）不同源。

## 转正条件

原页侧修复真实页重叠（子仓 PR，经授权）且引擎侧左 HUD 量测分量收口后，双端几何/命中一致时再由 Chief 定 #176 登记/转正时点；不放宽判据。最小夹具当前按参考图真值记格，不得改写为真实页遮挡断言。

## 证据

`verify-output/conformance/hud-progress-overlap/reference.png`、`verify-output/conformance-explore/hud-progress-overlap/{adapted,diff}.png`；B17 证据 `.team/work/autoplay/validation/logs/sheep-sheep-390x844-{original,typora}.json` 与截图 `evidence/sheep-sheep/390x844/original/before-pause.png`。几何双口径以 golden/runtime 的 `rect`、`layout` 与 `matrix` 字段为准。

## 复测（PAT-38 子仓 PR #1 合入 aa209cd 后，af6ba64，2026-12-18）

口径：子仓 `.progress-wrap` z-index 10→9（`styles.css:159`，HUD 保持 10）；夹具已订正为 hud 10 / wrap 9 后双视口复跑（golden 原版 Chrome 现生成、未手改；门未放宽）。

| 层/视口 | runtime | conformance | built 五格（1/2/3/4/5…实为 4 格） |
| --- | --- | --- | --- |
| 1000x900 | PASS（盒 0/30，maxΔ 0.02） | PASS（paint 0% · blob 0 · 墨重 13.2% · 盒 0/30） | 1/2/3 绿，4 红（golden 仍记 wrap z=10，见下） |
| 390x844 | FAIL（盒 16/30，maxΔ 16.94；左 HUD 量测分量） | FAIL（paint 0.22% · blob 163 · 墨重 720.8% · 盒 16/30 · text 2） | 1/2/3 绿（命中 BUTTON#pause-btn、status paused），4 红 |

- 双侧命中一致：原版 390 pause 中心 (321,43.39) 在 wrap（top 58）之上，`elementFromPoint=BUTTON#pause-btn`、点击 `paused`；Typora built 同路径同命中、同 `paused`（双视口）。真实页中心 y=58 遮挡已由子仓修复消除（质检双视口实测），夹具不重叠前提成立。
- 格 4 红定性订正（PAT38-FIXTURE-CORRECT，2026-12-18）：更正提交前夹具 `style.css` 实际仍为 `.progress-wrap{z-index:10}`（与格 4 期望 9 矛盾），故格 4 红与 golden 滞后无关。本单已将该一处改至 `z-index:9` 并同步注释，以原版 Chrome 重采 golden（节点 `hud z=10/fixed`、`progress-wrap z=9/fixed`），双视口 built 四格全绿（格 4 转绿）。
- 390 静态残差仍红（不放宽门）：左 HUD `.hud-left` 量测/换行（want 10,8,180,71 vs got 10,14,195,58，Δ14.7；level-chip small/strong Δ12.58/9.05），与 #179 图形项同类；进度条 layout 一致（rect 58.5,58,273,27.39 / layout 195,58 同 matrix）。墨重 720.8% 为左 HUD 文本带行宽差放大（shiftWorst 0），单列口径观察。
- 结论：双侧命中一致已达标，1000 全门 PASS；390 几何/像素残差仍红，**不议直接转正**，待左 HUD 量测修复 + golden 重采格 4 转绿后双视口全绿再议登记。静态 HUD 窄宽残差单列，不以命中一致冒称全门通过。

回归：`npm test` 见提交说明。

## 更正提交（PAT38-FIXTURE-CORRECT，2026-12-18）

- `style.css`：`.progress-wrap` z-index 10→9（仅此一处）并同步文件头注释为修后口径（hud 10 / wrap 9，对齐子仓 `aa209cd`）；其余样式未动。`case.js` 格 4 期望不变（10/9）。
- golden/reference 以原版 Chrome 159 重采（390x844 与 1000x900，未手改）：层级快照 `hud z=10/fixed`、`progress-wrap z=9/fixed`。
- 复跑：1000 runtime PASS + conformance PASS（paint 0% · blob 0 · 墨重 13.2% · 盒 0/30），390 仅左 HUD 量测残差红（盒 16/30 · blob 163 · 墨重 720.8%，与更正前同值，门未放宽）；built 双视口四格全绿、双侧 `BUTTON#pause-btn` 命中 + `paused` 一致。`npm test` 345/345。
- 结论不变：命中一致与格 4 均已达标，390 左 HUD 残差仍红（另派 layout 只读分诊，不在本单范围），夹具订正后仍按 pending 存档，不冒称转正。

## 转正（PROMOTE-176，8728f82，2026-12-18）

- 层级已收口：`.hud` z-index 10 / `.progress-wrap` z-index 9（子仓 PR #1 `aa209cd`），夹具与 golden 快照同值（`hud z=10/fixed`、`wrap z=9/fixed`）；真实页暂停钮遮挡消除，双侧同路径命中 `BUTTON#pause-btn` 并暂停。
- 390 左 HUD 量测残差已随 #108（`8728f82` row flex auto min-content floor）收口：双视口 runtime/conformance 全 PASS（数值见提交回报）；仅 `.level-dot` 约 0.21px 差（maxΔ 约 0.41）在既有 3px 容差内，据实单列，不放宽门。
- 本节取代此前“保持 pending / 未登记 / 390 仍红 / 左 HUD 另案”表述；历史分诊与更正记录保留于上文各节作沿革。
