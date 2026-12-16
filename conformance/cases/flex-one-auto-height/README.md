# #166 flex-one-auto-height（已转正 · B5 PAT-06 最小形态；同族 PAT-08）

**状态**：已转正。编号 **166** 由 Chief 分配（`cases.json` 158 例 / `next=167`，末位追加）。基线 `origin/main@0036309`（B5 修复 `flex 简写省略 basis 输出 0% 解 sheet 塌缩 (PAT-06/B5)`），Chrome 159.0.8154.59，800x600。

## 机制（flex:1 在未定高列容器内的基准坍缩）

- CSS Flexbox 7.1.1：`flex: <number>` 的省略 flex-basis 是 `0%`；当 flex 容器主轴尺寸未定（height:auto 的列）时，百分比 flex-basis 解析为 content，容器自动高由子项内容撑开，再受 max-height 约束。
- 夹具两形态：`.sheet`（column flex、width 360、max-height 90vh）+ `.sheet-body{ flex:1 }` 内 4 行；`.panel-actions`（column flex）+ 3 个 `.btn{ flex:1 }`（PAT-08 同族）。
- 根因（已修）：compat 的 flex 简写展开把省略 basis 写成数字 0，`styleFor` 按长度类补 px 变 `0px`；内核在容器主轴未定时按 0px 处理，导致 flex:1 项只剩 padding（弹层塌缩）。
- 修法（PR #68 / `0036309`）：compat 的 flex 简写省略第三项时输出字符串 `'0%'`（compile.js 构建期 + tree.js 运行时 var 展开两处）。内核无需改动。

## 转正复测读数（基线 0036309）

- 静态门（对照）：`golden` 15 节点；`runtime-layout` **PASS**；`conformance-typora` **PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 1.4% · 盒 0/15。静态路径不能暴露 compat 展开 bug，仅作对照。
- **built 页行为门（关键证据）**：`node tools/build-page.mjs --case flex-one-auto-height` 构建；compiled.json 两处 `flexBasis` 均为 `"0%"`（修复前为 `0`→`0px`）。逐节点与原版 golden 对照全差 0.00：`.sheet 360×274`、`.sheet-body 358×180`（4 行各 32px）、`.btn 200×40`（×3），与原版逐项一致；修前为 `.sheet 360×122`、`.sheet-body 358×28`、`.btn 200×20`（塌缩）。
- 回归：`npm test` → 284/284 通过。
- 两门分开记账：静态门 PASS 对照 + built 页行为门 PASS 为准定夺转正，均已实测。

## 复现命令

```powershell
node tools/build-page.mjs --case flex-one-auto-height
node tools/golden.mjs --case flex-one-auto-height
node tools/runtime-layout.mjs --case flex-one-auto-height --emit-dir out/runtime --verbose
node tools/conformance-typora.mjs --only=flex-one-auto-height --out verify-output/conformance-explore
```

## 回退口径

纯 JS 修复（compat 两处展开），回退按分支 revert，无需运行时开关。

## 证据路径

`verify-output/conformance/flex-one-auto-height/reference.png`、`verify-output/conformance-explore/flex-one-auto-height/{adapted,diff}.png`、`out/flex-one-auto-height/compiled.json`（flexBasis="0%"）。
