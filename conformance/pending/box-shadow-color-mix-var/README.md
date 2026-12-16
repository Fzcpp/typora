# #160 box-shadow-color-mix-var（待修 · 探针官 E7 2026-12-17；巡检 PAT-03/04/05 同族）

**状态**：真实渲染缺口（FAIL，仅 blob），未登记 `cases.json`。编号 **160** 由 Chief 预留（repro-shadow 形态）。试点区域 diff 约 1.32%，本例实跑确认（见下）。

## 机制（三对照）
- ① `.die`：176×176 亮青块，`box-shadow: 0 0 32px color-mix(in srgb, var(--c) 45%, transparent)`（--c:#22d3ee，random-dice `.die-logo` 形态）；
- ② `.dot`：14×10 小圆角点，`box-shadow: 0 0 10px color-mix(in srgb, var(--c) 45%, transparent)`（brick 图鉴形态，--c:#ff9f43）；
- ③ `.ctl`：同 .die 尺寸/阴影形状，`box-shadow: 0 0 32px rgba(34,211,238,.45)` 直写对照。

## 最小复现
`conformance/pending/box-shadow-color-mix-var/index.html` + `style.css`。复制到 `conformance/cases/box-shadow-color-mix-var` 并临时登记 #160 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case box-shadow-color-mix-var
node tools\reference.mjs --case box-shadow-color-mix-var
node tools\runtime-layout.mjs --case box-shadow-color-mix-var --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=box-shadow-color-mix-var --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
- 运行时：PASS（盒 0/5）。判定：**FAIL** · paint 0.10%（门内）· 连通块 858px（>16px）· 墨迹 0px · 墨重 0.0% · 原因 `blob`。未掩码差异（>32/通道）总 4151px（0.86%，试点口径 1.32% 同量级）：die+halo 区 4151px、dot 区 0px、ctl+halo 区 696px。
- .die 光晕带：顶部/左缘采样原版带淡青光（rgb(12,23,29)/rgb(12,19,25)），适配为纯底 rgb(11,15,20)——大光晕整体缺失/显著变弱（截图左块无光晕、右块有淡晕）。
- .dot（小点）：两边一致（中心与光晕采样同为 rgb(34,211,238) 附近），0px 差异。
- .ctl（rgba 直写对照）：中心采样反而偏位（采样点落到底色区，系光晕带横向错位），区内差异 696px——光晕形状/回退带与 Chrome 有小差，但远小于 color-mix 侧。
- golden 采集值：die `boxShadow=color(srgb 0.133333 0.827451 0.933333 / 0.45) 0px 0px 32px 0px`（Chrome 已把 color-mix(var) 展开为 srgb 色值）——判定路径拿到的是展开后色值，缺口在 GL 阴影解析/合成（对 `color(...)` 颜色语法的识别），非采集。

## 怀疑层与修复建议
- 渲染：`src/gl/renderer.js` 阴影解析对 Chrome 展开的 `color(srgb … / α)` 颜色语法未识别 → 光晕近乎缺失（.die 4151px）。compat 侧 `parseShadowLayer`（values.js）有 color-mix 处理，但判定路径吃的是 golden 的展开值。
- 建议：GL 阴影颜色解析补 `color(srgb r g b / a)`；同时核查 .ctl 的 696px 回退带（blur 边缘回退采样与 Chrome clamp，小残差可与 #153 右缘带一并排查）。
- 优先级：P1（巡检 PAT-03/04/05 同族：brick/flippy 已启用款图鉴/商店光斑；本例大光晕缺失形态与巡检“变大光斑”相反方向——同一解析层，修后需两形态复测）。

## 证据
`verify-output/conformance/box-shadow-color-mix-var/reference.png`、`verify-output/conformance-explore/box-shadow-color-mix-var/{adapted,diff}.png`、`verify-output/conformance-explore/report-e7-160-box-shadow-color-mix-var.json`。
