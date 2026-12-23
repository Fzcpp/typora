# #206 img-readback-surface（正式转正补登 · 2026-12-23，基线 b579ec2）

**状态**：修复 PR #234（b579ec2）合入后正式转正。编号 **206** 为总组长预留正式号，按 number 升序补登于 205 与 207 之间；`cases.json` 196 例/`next=211`（next 不回退）。

## 机制

赋值后读回面：两路直写同一 data URL 到新 img，断言 `complete===true`、`naturalWidth===40`、`currentSrc===url`（#189 遗留状态格面）。与绘制面分开记录：构建页两图均画出（四色块完整）。修复前（eb90fb9/53e3c2f）构建页三读回全假、格子 0（UINode img 无回填/onload）；修复后 Fut 三真全绿（见下）。

## 最小复现

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case img-readback-surface
node tools\reference.mjs --case img-readback-surface
node tools\runtime-layout.mjs --all --emit-dir out/runtime
node tools\conformance-typora.mjs
# 构建页读 __typora.dom.document：两 img complete/naturalWidth/currentSrc 与 .cell 状态
```

## 判据与历史读数

- harness：原生 DOM 采样 onload 到达后三格 ok（子集面）；真判据为浏览器构建页同口径三读回断言 + 截图画出。
- 修复前（eb90fb9 构建页探针）：两 img complete 假、natural 0、currentSrc 空、格子 0，drawn=11（绘制正常、读回断裂）——有牙红。
- 修复后（b579ec2 构建页）：三读回全真、格子 ok/ok/ok，原生与 Typora 像素差 0（QA PASS，PR #234）。
- golden/reference：原版 Chrome 官方 tools 现采，不手改。

## 转正说明

compat 面补 UINode img 的 complete/naturalWidth/currentSrc 回填与异步 load/error 分发后登记 #206。断言与几何原样保留（case.js R100），仅迁入默认集。
