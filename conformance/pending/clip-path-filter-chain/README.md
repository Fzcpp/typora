# #150 clip-path-filter-chain（待修 · 探针官 E2 2026-12-16 发现）

**状态**：真实适配层缺口（渲染/兼容层），未登记进 `conformance/cases.json`；编号 **150** 已由 Chief 分配并预留给本例。转正前 fixture 放这里。

## 机制
body 深色底，一行 4 个 176×180 纯色/渐变方块（无文字依赖，纯像素判定）：
1. `.clip-circle`：`clip-path: circle(50% at 50% 50%)`（蓝渐变）；
2. `.clip-inset`：`clip-path: inset(20px 28px round 36px)`（橙红渐变圆角内框）；
3. `.filter-chain`：`filter: grayscale(1) brightness(1.25)`（#ff9f43）；
4. `.clip-filter`：`clip-path: circle(42% at 50% 50%)` + `filter: hue-rotate(120deg) saturate(1.5)`（#2fbf71）。

## 最小复现
`conformance/pending/clip-path-filter-chain/index.html` + `style.css`（case.js 仅占位）。把本目录复制到 `conformance/cases/clip-path-filter-chain` 并在 `conformance/cases.json` 临时登记 #150 后执行：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case clip-path-filter-chain
node tools\reference.mjs --case clip-path-filter-chain
node tools\runtime-layout.mjs --case clip-path-filter-chain --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=clip-path-filter-chain --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
| 方块 | 原版 Chrome | 适配版（实测） | 未掩码差异像素（>32/通道） |
| --- | --- | --- | --- |
| ① clip-circle | 蓝渐变圆，四角为底 #0b0f14（角点 rgb 11,15,20） | 完整蓝渐变矩形（角点 rgb 46,110,223） | 7032 px（22.2%） |
| ② clip-inset | 圆角内框（内缩 20/28、圆角 36），环带为底 | 完整橙红渐变矩形 | 16068 px（50.7%） |
| ③ filter-chain | grayscale(1) brightness(1.25) → rgb(216,216,216) | 原色 rgb(255,159,67) | 31680 px（100%） |
| ④ clip-filter | hue-rotate(120deg) saturate(1.5) → 紫 rgb(182,130,255) 的圆 | 原色 rgb(47,191,113) 的完整矩形 | 31680 px（100%） |

- 运行时表：**PASS**（clip-path / filter 不影响布局，盒 0/6）。
- 判定：**FAIL** · `paint 16.97%` · `连通块 30972px` · `墨迹 0px` · `墨重 0.0%` · `盒 0/6` · 原因 `paint+blob`。
- 证据：`verify-output\conformance\clip-path-filter-chain\reference.png`、`verify-output\conformance-explore\clip-path-filter-chain\{adapted,diff}.png`、`verify-output\conformance-explore\report-e2-150-clip-path-filter-chain.json`（从 report-e2-150-151.json 提取 150 行）。

## 怀疑层与优先级
- **怀疑层**：渲染（GL/判定路径）+ 兼容采集。
  - `src/render-golden.js` / `src/page/scene.js` / `src/gl/renderer.js` 只实现 `backdrop-filter: blur`，没有 CSS `clip-path` 形状裁剪、没有 CSS `filter` 函数链（blur/brightness/grayscale/hue-rotate/saturate/drop-shadow…）。
  - `compat/src/ui/painter.js`（2D canvas 路径）已有 `applyClipPath`（inset/circle/ellipse，解析在 `compat/src/css/values.js`）与 `mapFilter` 滤镜链、`BLEND_MODES`；GL 管线未接。
  - `tools/golden.mjs` 的 `STYLE_KEYS` 未采集 `clipPath` / `filter`（`mixBlendMode`/`isolation` 也未采集）；修复 GL 路径需先在 golden 采集里加这些键（**golden 只能由原版 Chrome 重新生成，不得手改**）。
  - 现行 #75 `filter-drop-shadow` 把深色阴影落在深色底上（paint 0 / 墨重 0.03%），可见 filter 效果实际无覆盖。
- **优先级**：P1（渲染/兼容；形状裁剪与滤镜链在卡片/图标着色常见，判定集此前 0 覆盖）。
