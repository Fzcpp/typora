# #204 bitmap-scale-bake-text（批三 · 探针官续单 2026-12-22，基线 53e3c2f）

> **状态**：harness 双门 PASS 已登记（192 例/next=208；#206 构建页红入 pending 另计）。机制面以构建页同口径为准（见分层证据）。

## 机制

删 SDF 后位图缩放烘焙：同字号(32px)文本纵向堆叠 scale 1.5/2/4。首版并排+56px 溢出重叠误置（墨重约 1.0 仍在、连通块 7069px 超门），已修正纵向堆叠+32px 重采转绿。

## 最小复现

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case bitmap-scale-bake-text
node tools\reference.mjs --case bitmap-scale-bake-text
node tools\runtime-layout.mjs --case bitmap-scale-bake-text --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=bitmap-scale-bake-text --out verify-output\conformance-batch3
node tools\build-page.mjs --case bitmap-scale-bake-text
```

## 复测读数（53e3c2f 亲跑）

- harness：runtime PASS（节点 9）+ conformance PASS（paint 0.00%/连通块 0px/墨重 7.7%/盒 0/9）。管线原生 DOM Full 采样，绿仅子集记录。
- 浏览器构建页：三格全 ok（grow-order/texts/big-size）（证据 `.team/work/patrol/batch3-built/built-results.json`）。
- golden：原版 Chrome 159.0.8154.113 现采，未手改期望、未放宽 inkMassMax=0.15。

## 未覆盖面

DPR 2x/3x 真机 backing 对照（harness 固定口径外）、template/cache 计数原文（无全局直读口）。
