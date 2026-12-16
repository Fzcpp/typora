# #155 nested-layer-composite（转正暂缓 · 探针官 E5 发现 / S4 复测 2026-12-17）

**状态**：U4 已修组内/组外 `filter` 链，嵌套合成顺序现正确；仅剩玻璃右缘带残差（与 #153 同族）致 FAIL（仅 blob）。转正暂缓，保持 pending，未登记 `cases.json`。编号 **155** 由 Chief 预留（E5）。

## 机制（三层嵌套：条纹底 + 玻璃 backdrop + 内层亮色 filter 块）
- p1（有 opacity 组）：祖先 `.wrap-opacity{opacity:.55}` 包面板（[16,52,280,180]）+玻璃（[28,52,240,96]，rgba(255,255,255,.22)+backdrop-filter: blur(8px)）+亮色块（[28,160,120,48]，#2d6cdf + filter: brightness(1.8)）。
- p2（无组对照）：面板 [312,52,280,180]、玻璃 [324,52,240,96]、亮色块 [324,160,120,48]，其余同 p1。
- p3（宽面板复核）：[16,284,480,180]，玻璃/亮色块同尺寸（左上锚点）。
考：opacity 组内 backdrop 采样、组内 filter 先应用再组透明度合成、组外 filter 独立生效。

## 最小复现
`conformance/pending/nested-layer-composite/index.html` + `style.css`。复制到 `conformance/cases/nested-layer-composite` 并临时登记 #155 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case nested-layer-composite
node tools\reference.mjs --case nested-layer-composite
node tools\runtime-layout.mjs --case nested-layer-composite --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=nested-layer-composite --out verify-output\conformance-explore
```

## S4 复测读数（U4 `6e912bb` 合入后，Chrome 159.0.8154.59）
- `runtime-layout`：PASS（盒 0/18）。判定：**FAIL** · paint 0.26%（门内）· 连通块 674px（>16px）· 墨迹 0px · 墨重 0.0% · 盒 0/18 · 原因 `blob`。
- 三面板中心色均与原版一致：p1 玻璃 rgb(71/72,88/89,123/125)、p1 亮色块 rgb(49,113,149)（先 brightness 再 0.55 组合成，顺序正确）、p2/p3 玻璃 rgb(120,147,208)、亮色块 rgb(81,194,255)。未掩码差异（>32/通道）总 4362px：p1 262px、p2 2050px、p3 2050px。
- 残差集中在玻璃**右缘内侧带**（p2 右缘内侧 (558,100)：原版 rgb(91,140,230) vs 适配 rgb(132,150,200)；缘外同为橙条纹 rgb(255,159,67)）——与 #153 右缘残差（blob 890px）同族同形态（backdrop blur 边缘回退采样与 Chrome clamp 不一致）。
- 证据：`verify-output/conformance/nested-layer-composite/reference.png`、`verify-output/conformance-explore/nested-layer-composite/{adapted,diff}.png`、`verify-output/conformance-explore/report-s4-155-nested-layer-composite.json`。

## 历史缺陷记录（E5 初测，已修复）
- 初测（U4 前）：FAIL · paint 3.65% · 连通块 5428px（`paint+blob`）——亮色块 `filter: brightness(1.8)` 组内组外均未生效（p1 中心原版 rgb(49,113,149) vs 适配 rgb(30,66,132)；p2/p3 原版 rgb(81,194,255) vs 适配原色 rgb(45,108,223)）。U4 在 GL 路径实现 filter 颜色链 + golden 补采 `filter/clipPath` 后解决。

## 转正条件
- 消除玻璃右缘带（连通块 ≤16px，不放宽 blob 门），再走同一流程登记。建议与 #153 右缘残差（渲染官独立小项）一并排查。
