# #155 nested-layer-composite（待修/深化 · 探针官 E5 2026-12-17）

**状态**：真实渲染缺口（FAIL），未登记 `conformance/cases.json`（复制到 cases/ 临时登记验证后已恢复，不留红门）。编号 **155** 由 Chief 预留（E5）。

## 机制（三层嵌套：条纹底 + 玻璃 backdrop + 内层亮色 filter 块）
- p1（有 opacity 组）：祖先 `.wrap-opacity{opacity:.55}` 包面板（[16,52,280,180]）+玻璃（[28,52,240,96]，rgba(255,255,255,.22)+backdrop-filter: blur(8px)）+亮色块（[28,160,120,48]，#2d6cdf + filter: brightness(1.8)）。
- p2（无组对照）：面板 [312,52,280,180]、玻璃 [324,52,240,96]、亮色块 [324,160,120,48]，其余同 p1。
- p3（宽面板复核）：[16,284,480,180]，玻璃/亮色块同尺寸（左上锚点）。
考：opacity 组内 backdrop 采样是否正确、组内 filter 是否在组内先应用再以组透明度合成、组外 filter 是否独立生效。

## 最小复现
`conformance/pending/nested-layer-composite/index.html` + `style.css`。复制到 `conformance/cases/nested-layer-composite` 并临时登记 #155 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case nested-layer-composite
node tools\reference.mjs --case nested-layer-composite
node tools\runtime-layout.mjs --case nested-layer-composite --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=nested-layer-composite --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
- 运行时：PASS（盒 0/18）。判定：**FAIL** · paint 3.65% · 连通块 5428px · 墨迹 0px · 墨重 0.0% · 原因 `paint+blob`。未掩码差异（>32/通道）总 21642px：p1 6022px、p2 7810px、p3 7810px。
- p1 玻璃中心：原版 rgb(71,88,123) vs 适配 rgb(72,89,125) —— opacity 组内 backdrop 模糊已正确（U13 后），此子项 PASS。
- p1 亮色块中心：原版 rgb(49,113,149)（先 brightness 提亮到 rgb(81,194,255) 再以 0.55 组透明度叠条纹底）vs 适配 rgb(30,66,132)（原色蓝 ×0.55，未提亮）。
- p2/p3 亮色块中心：原版 rgb(81,194,255) vs 适配 rgb(45,108,223)（原色，未提亮）；两面板玻璃中心均与原版一致 rgb(120,147,208)。
- 可见现象：适配版亮色块与条纹底的蓝条同色，整块“消失”在底纹里；原版为醒目的亮天蓝矩形。

## 怀疑层与修复建议
- 渲染（主，与 #150/#154 同根）：GL/判定路径未实现 CSS `filter` 函数链（brightness 等），组内组外一致未生效；backdrop 部分（玻璃）已由 U13 采集+组内快照修复并在本例验证正确。
- 工具：`tools/golden.mjs` 的 `STYLE_KEYS` 未采集 `filter`/`clipPath`（`backdropFilter` 已由 U13 补）。
- 修复后本例可直接判读嵌套合成顺序（组内先 filter 后组透明度 vs 组外独立），无需新夹具。
- 优先级：并入 U4（#150）；本例为嵌套层叠回归，P1。

## 证据
`verify-output/conformance/nested-layer-composite/reference.png`、`verify-output/conformance-explore/nested-layer-composite/{adapted,diff}.png`、`verify-output/conformance-explore/report-e5-155-nested-layer-composite.json`。
