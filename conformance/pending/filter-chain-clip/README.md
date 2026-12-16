# #154 filter-chain-clip（待修 · 探针官 E4 2026-12-16；与 #150 同根）

**状态**：真实渲染缺口，**与 #150 同根**（GL/判定路径未实现 CSS `filter` 链与 `clip-path`，且 golden 未采集 `filter`/`clipPath`）；本例是不带图片的纯色/渐变形态，作为 #150 的独立佐证证据。未登记 `cases.json`。编号 **154** 由 Chief 预留。

## 机制（四块 176×180 纯色，.row 横排）
1. `bright`：`filter: brightness(1.8)` on #2d6cdf；
2. `contrast`：`filter: contrast(1.8)` on #2fbf71；
3. `hue`：`filter: hue-rotate(120deg)` on #e04343；
4. `clipfilter`：`clip-path: circle(42% at 50% 50%)` + `filter: saturate(2.2) brightness(0.65)` on #2fbf71（考同元素 clip+filter 是否都生效/顺序）。

## 最小复现
`conformance/pending/filter-chain-clip/index.html` + `style.css`。复制到 `conformance/cases/filter-chain-clip` 临时登记 #154 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case filter-chain-clip
node tools\reference.mjs --case filter-chain-clip
node tools\runtime-layout.mjs --case filter-chain-clip --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=filter-chain-clip --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
| 块 | 原版中心色 | 适配中心色 | 未掩码差异（>32/通道） |
| --- | --- | --- | --- |
| ① bright | rgb(81,194,255)（亮蓝） | rgb(45,108,223)（原色） | 31680px（100%） |
| ② contrast | rgb(0,242,101)（高对比） | rgb(47,191,113)（原色） | 31680px（100%） |
| ③ hue | rgb(10,137,10)（转绿） | rgb(224,67,67)（原色） | 31680px（100%） |
| ④ clipfilter | rgb(0,152,41) 的圆（角为底 rgb(11,15,20)） | rgb(47,191,113) 的完整矩形 | 31680px（100%） |

- 运行时表：**PASS**（filter/clip 不影响布局，盒 0/6）。
- 判定：**FAIL** · `paint 25.69%` · `连通块 30972px` · `墨迹 0px` · `墨重 0.0%` · `盒 0/6` · 原因 `paint+blob`。总未掩码差异 126720px（26.40%，四块全部 100%）。

## 与 #150 的关系（同根结论）
- #150（图片/渐变形态，U4 未做）：paint 16.97% / 连通块 30972px——本例四块连通块同为 **30972px**，paint 更大（25.69%，因四块全色差、无底色缓冲）。
- 同根三点：① GL/判定路径（`src/render-golden.js`、`src/page/scene.js`、`src/gl/renderer.js`）只有 `backdrop-filter` 的 blur，无 CSS `filter` 函数链（brightness/contrast/hue-rotate/saturate/blur/grayscale/drop-shadow 等）、无 `clip-path` 形状裁剪；② `compat/src/ui/painter.js`（2D canvas）已有 `applyClipPath`（解析于 `compat/src/css/values.js`）与 `mapFilter` 链，GL 未接；③ `tools/golden.mjs` 的 `STYLE_KEYS` 未采集 `filter`/`clipPath`/`backdropFilter`/`mixBlendMode`/`isolation`。
- **建议**：不另立项——并入 U4（#150）一并修复；本 fixture 作为纯色形态回归（修好 #150 需同时转绿本 fixture）。`filter` 与 `clip-path` 的合成顺序在④已覆盖（同元素叠加），修完后可直接判读。

## 证据
`verify-output\conformance\filter-chain-clip\reference.png`、`verify-output\conformance-explore\filter-chain-clip\{adapted,diff}.png`、`verify-output\conformance-explore\report-e4-154-filter-chain-clip.json`。
