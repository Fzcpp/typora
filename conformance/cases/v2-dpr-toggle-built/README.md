# #207 v2-dpr-toggle-built（批三 · 探针官续单 2026-12-22，基线 53e3c2f）

> **状态**：harness 双门 PASS 已登记（192 例/next=208；#206 构建页红入 pending 另计）。机制面以构建页同口径为准（见分层证据）。

## 机制

DPR/backing 维度以构建页口径补证：容器宽变回退。双 rAF 后量宽修正同步读旧布局之误置；构建页 changed 格仍红为量宽时序差（回退帧首格已绿），分层标注待定。

## 最小复现

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case v2-dpr-toggle-built
node tools\reference.mjs --case v2-dpr-toggle-built
node tools\runtime-layout.mjs --case v2-dpr-toggle-built --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=v2-dpr-toggle-built --out verify-output\conformance-batch3
node tools\build-page.mjs --case v2-dpr-toggle-built
```

## 复测读数（53e3c2f 亲跑）

- harness：runtime PASS（节点 7）+ conformance PASS（paint 0.00%/连通块 0px/墨重 6.5%/盒 0/7）。管线原生 DOM Full 采样，绿仅子集记录。
- 浏览器构建页：ok,bad,ok（back-eq 已绿，changed 红为量宽时序）（证据 `.team/work/patrol/batch3-built/built-results.json`）。
- golden：原版 Chrome 159.0.8154.113 现采，未手改期望、未放宽 inkMassMax=0.15。

## 未覆盖面

DPR 2x/3x 真机 backing 对照（harness 固定口径外）、template/cache 计数原文（无全局直读口）。
