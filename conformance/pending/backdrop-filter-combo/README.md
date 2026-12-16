# #153 backdrop-filter-combo（转正暂缓 · 探针官 E4 发现 / S3 复测 2026-12-16）

**状态**：缺陷 A（判定路径 backdrop 采集）已由 U13 合入、缺陷 B（margin 穿出）已由 U14 合入；本批 S3 临时登记复跑后仍为 **FAIL**（仅玻璃右缘残差，paint 在门内、连通块超门），按 Chief 指示**暂不转正**，保持 pending。编号 **153** 已预留。`cases.json` 未登记此例，`next=153`（即下一个可登记号亦为 153，转正时不再改号）。

## 机制（高对比蓝 #2d6cdf/橙 #ff9f43 条纹底 + 半透明玻璃 rgba(255,255,255,.22) + backdrop-filter: blur(8px)）
- ① `baseline`：单元素 backdrop-filter（面板 [16,16,280,180]、玻璃 [28,28,240,132]）。
- ② `wrap-opacity`：祖先 opacity .55 包住面板+玻璃（opacity 组内绘制顺序/采样）。
- ③ `rounded`：面板圆角 48 + overflow:hidden，玻璃 border-radius 32（backdrop 圆角裁剪）。
- ④ `wrap-transform`：祖先 transform: translate(48px,32px)（采样/UV 是否随世界变换）。

## 最小复现
`conformance/pending/backdrop-filter-combo/index.html` + `style.css`。复制到 `conformance/cases/backdrop-filter-combo` 并在 `cases.json` 临时登记 #153 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case backdrop-filter-combo
node tools\reference.mjs --case backdrop-filter-combo
node tools\runtime-layout.mjs --case backdrop-filter-combo --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=backdrop-filter-combo --out verify-output\conformance-explore
```

## 复测读数（U13/U14 合入后，Chrome 159.0.8154.59）
- `runtime-layout`：**PASS**（三例批测 3/3 通过，153 盒 0 错——缺陷 B 已修：margin 不再穿出）。
- `conformance`：**FAIL** · `paint 0.29%`（≤0.5% 门内）· `连通块 890px`（>16px 门）· `墨迹 0px` · `墨重 0.0%` · `盒 0/12` · 原因 `blob`。
- 残差归属（像素采样）：四面板中心色与原版一致（baseline/rounded/transform rgb(120,147,208)、opacity rgb(71/72,88/89,123/125) 均在容差内）；残差集中在玻璃**右缘内侧约 7px 带**——以 baseline 为例，右缘内侧 (262,94) 原版 rgb(91,140,230) vs 适配 rgb(132,150,200)，缘外 (270,94) 两边同为橙条纹 rgb(255,159,67)，y=94 行扫描差异带宽 7px（x≈261-267）；未掩码差异（>32/通道）总 4302px，transform 面板区最多（2302px），四面均有右缘带。
- 证据：`verify-output\conformance\backdrop-filter-combo\reference.png`、`verify-output\conformance-explore\backdrop-filter-combo\{adapted,diff}.png`、`verify-output\conformance-explore\report-s3-backdrop-filter-combo.json`。

## 怀疑层与下一步
- 渲染/判定出图：backdrop blur 的边缘采样/盒式回退带（判定路径刷新快照后，右缘回退像素与 Chrome 的 clamp 行为不一致——Chrome 边缘采样贴近原像素，适配回退带偏向中性色）。非布局、非采集问题。
- 转正条件：在不放宽判据前提下消除右缘带（连通块 ≤16px），再走同一流程登记。**不要**为过门放宽 `blob` 门或改 golden；golden 只能由原版 Chrome 重新生成。

## 历史缺陷记录（E4 初测，已修复）
- 缺陷 A：四面板玻璃层锐利无模糊（`tools/golden.mjs` 未采集 `backdropFilter`，`backdropRadiusOf` 取 0）——U13 补采集并按绘制刷新组内快照后解决。
- 缺陷 B：`.glass{margin:12px 0 0 12px}` 的 margin-top 穿出 panel（玻璃 y 28→16、包高 192→180）——U14 以 flex/grid item 建立 BFC 根阻断穿出后解决（本复测盒 0/12）。
- 初测读数：FAIL · paint 10.97% · 连通块 6440px · 盒 11/12（`paint+blob+rects`）。
