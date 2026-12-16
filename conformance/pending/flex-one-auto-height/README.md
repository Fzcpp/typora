# 待分配编号 · flex-one-auto-height（B5 PAT-06 最小形态；同族 PAT-08）

**状态**：修复已在本分支完成（fix/pat06-sheet），编号待 Chief 分配（申请 #166），未登记 cases.json（仅本地临时登记验证后已还原）。静态 conformance 是 PASS 对照；真实缺口在构建页的 compat 样式展开路径（与 #158 同类分层）。

## 机制（flex:1 在未定高列容器内的基准坍缩）
- CSS Flexbox 7.1.1：`flex: <number>` 的省略 flex-basis 是 `0%`；当 flex 容器主轴尺寸未定（height:auto 的列）时，百分比 flex-basis 解析为 content（Chrome 也是这么算的），容器自动高由子项内容撑开，再受 max-height 约束。
- 夹具两形态：
  - `.sheet`（display:flex; flex-direction:column; width:360px; max-height:90vh）+ `.sheet-body{ flex:1; min-height:0; padding:12px 18px 16px; overflow:auto }` 内 4 个 `.set-row`（高 32px，间距 8px）。原版 .sheet-body 高 180px。
  - `.panel-actions`（display:flex; flex-direction:column; gap:8px）+ 3 个 `.btn{ flex:1; padding:10px 14px }`（PAT-08 同族形态）。原版按钮高 40px。
- 根因：compat 的 flex 简写展开把省略 basis 写成数字 0（compile.js / tree.js），`styleFor` 按长度类数字补 px 变成 `0px`；内核在容器主轴未定时按 0px 处理（0% 才会回退 content），导致 flex:1 项只剩 padding（body 28px、按钮 20px → 弹层塌缩到 122px）。
- 修法：compat 的 flex 简写省略第三项时输出字符串 `'0%'`（compile.js 构建期 + tree.js 运行时 var 展开两处）。内核无需改动（内核已正确区分 0% 与 0px）。

## 复现与读数（Chrome 159.0.8154.59，viewport 800×600）
```powershell
node tools/build-page.mjs --case flex-one-auto-height
node tools/golden.mjs --case flex-one-auto-height
node tools/runtime-layout.mjs --case flex-one-auto-height --emit-dir out/runtime
node tools/conformance-typora.mjs --only=flex-one-auto-height --out verify-output/conformance-explore
```
- 静态对照（Chrome computed style flexBasis=0%）：golden 15 节点；`runtime-layout` PASS；`conformance-typora` PASS · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 1.4% · 盒 0/15（静态路径不能暴露 compat 展开 bug）。
- 构建页适配读数（`out/flex-one-auto-height/index.html`）：
  - 修前：`.sheet 360×122`、`.sheet-body 358×28`、`.btn 200×20`（flexBasis=0 → 0px）。
  - 修后：`.sheet 360×274`、`.sheet-body 358×180`、`.btn 200×40`，与原版逐项一致。

## 回退口径
- 按分支 revert（纯 JS，无 wasm 变更）；无需运行时开关。
