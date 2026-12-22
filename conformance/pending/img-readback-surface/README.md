# #206 img-readback-surface（pending · 探针官续单 2026-12-22，基线 53e3c2f）

**状态**：构建页红（格子空白），按纪律入 pending 不登记默认集。编号 **206** 由总组长预留保留（`cases.json` 未登记此例，登记口径 192 例/`next=208`）；转正条件见文末。harness 双门 PASS 仅子集记录（原生 DOM 采样走到 onload），不得冒称构建页读回面通过。

## 机制

赋值后读回面：两路直写同一 data URL 到新 img，断言 `complete===true`、`naturalWidth===40`、`currentSrc===url`（#189 遗留状态格面）。与绘制面分开记录：构建页截图两图均已画出（四色块完整），仅状态格空白。

## 最小复现

```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case img-readback-surface   # 须临时登记后隔离现采（已隔离件见证据区）
node tools\build-page.mjs --case img-readback-surface
# 构建页读 __typora.dom.document：两 img 的 complete/naturalWidth/currentSrc 与 .cell 状态
```

## 复测读数（53e3c2f）

- harness（临时登记）：runtime PASS（节点 10）+ conformance PASS（paint 0.00%/墨重 0.0%/盒 0/10）——原生采样面 onload 回调到达。
- 浏览器构建页：两图绘制完成（截图四色块在），状态格全空白（onload 未触发、complete/naturalWidth/currentSrc 读回缺失），`lastFrame.texts=0`（无文本段）。
- 机理（与 #189/#200 同面）：`compat/src/ui/tree.js` 与 `painter.js` 全无 onload 分发点，shim 节点 complete/naturalWidth 不回填；`scene.js:246-256` 按 attrs.src 经原生 Image 纹理缓存绘制，与 shim 读回面分开。
- 证据：`.team/work/patrol/batch3-built/built-results.json`（img-readback-surface 条目）、`built-img-readback-surface.png`；隔离 golden `golden-img-readback-pending.json`。

## 转正条件

- compat 面补 img load 事件与 complete/naturalWidth/currentSrc 回填后，以**浏览器构建页同口径**（三读回断言全真 + 截图画出）为准入复测转绿，再登记 #206。不放宽阈值、不改 golden 期望凑绿。
