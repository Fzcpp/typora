# #165 flex-shrink-default（已复测 PASS，待转正候选 · 探针官 E9 2026-12-17）

**状态**：隔离形态复测 PASS。先落 pending，是否转正请 Chief 定。编号 **165** 由 Chief 预留（E9，PAT-25）。

## 机制（隔离形态）
- panel：`display:flex; width:640px; padding:34px; border:4px`（内容盒 564），内子项 `.inner{width:960px;height:64px}` 不写 flex-shrink（默认 1）——Chrome 收缩到 564，Typora 若保持 960 则溢出。
- 对照：第二张 `.shrink0{flex-shrink:0}` 应保持 960；第三张 auto 宽按内容宽。

## 最小复现
`conformance/pending/flex-shrink-default/index.html` + `style.css`。复制到 `conformance/cases/flex-shrink-default` 并临时登记 #165 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case flex-shrink-default
node tools\reference.mjs --case flex-shrink-default
node tools\runtime-layout.mjs --case flex-shrink-default --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=flex-shrink-default --out verify-output\conformance-explore
```

## 读数（Chrome 159.0.8154.59，基线 73e659b）
- 运行时：PASS。判定：**PASS** · paint 0.00% · 连通块 0px · 墨迹 0px · 墨重 7.4% · 盒 0/7。
- 盒对表：默认收缩子项 want=got=[54,54,564,64]；shrink0 对照 [54,210,960,64] 两边一致；auto 对照 [54,366,32,64] 一致。默认 flex-shrink:1 生效，无溢出。

## 首版误测订正（如实）
- 初版夹具把 panel 设为 flex 行内定宽并排，测得的是外层 flex 收缩等分差异（paint 6.68%、盒 Δ544：面板 920→376），并非子项默认收缩，已弃用并改为上表单子项隔离形态；首版读数不作机制结论。

## 结论
- PAT-25（shop 面板 920→960）在隔离形态下未复现；原报宽度差可能来自 `.shop-panel{width:min(960px,96vw)}` 的 min() 求值或其父级 flex 收缩（见首版误测形态），建议与 PAT-10（min(px,vw)+hitTest）合并排查后再切夹具。

## 证据
`verify-output/conformance/flex-shrink-default/reference.png`、`verify-output/conformance-explore/flex-shrink-default/{adapted,diff}.png`、`verify-output/conformance-explore/report-e9-165-flex-shrink-default.json`。
