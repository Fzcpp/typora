# #198 v2-viewport-resize-toggle（承压批二 · 探针官续单 2026-12-22，基线 d4c580b）

> **状态**：harness 双门 PASS 已登记（189 例/next=204；预留 #198-#205 实占 #198-#203，余 #204-#205 未用）。机制面以构建页同口径为准（见分层证据）。

## 机制

见 case.js 注释（一例一机制，多帧含变异帧+回退帧）。

## 最小复现

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case v2-viewport-resize-toggle
node tools\reference.mjs --case v2-viewport-resize-toggle
node tools\runtime-layout.mjs --case v2-viewport-resize-toggle --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=v2-viewport-resize-toggle --out verify-output\conformance-v2pressure2
node tools\build-page.mjs --case v2-viewport-resize-toggle
```

## 复测读数（d4c580b 亲跑）

- harness：runtime PASS（节点 7）+ conformance PASS（paint 0.00%/连通块 0px/墨重 6.7%/盒 0/7）。管线原生 DOM Full 采样，绿仅子集记录。
- 浏览器构建页（`__typora.dom.document`，冻结泵帧后格子）：bad,ok,ok（back-eq 红：构建页同步量宽读旧布局）。stats 可达面原文：`{"layouts":3,"paints":3}`（lastFrame.texts 见证据 json；template/cache 计数在 wasm 解码面、构建页未挂全局直读口，以盒面+格子为准，stats 直读列未覆盖面）。
- 备注：首格红为量宽时序南向差（同步读 offsetWidth），回退帧盒在 harness 与截图均一致；不冒称机制通过，登记保留并标注待定。
- golden：原版 Chrome 159.0.8154.113 现采（隔离登记路径），未手改期望、未放宽 inkMassMax=0.15。证据 `.team/work/patrol/v2pressure2-built/built-results.json`。

## 未覆盖面

Viewport DPR 连发（harness 固定 DPR1 无入口，构建页补证未做）；template hit/miss 计数直读（无全局读口）；deltaGuard 空输出计数原文。
