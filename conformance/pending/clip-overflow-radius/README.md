# #156 clip-overflow-radius（待修/深化 · 探针官 E5 2026-12-17）

**状态**：真实渲染缺口（FAIL）+ 一个附带发现的 flex 收缩布局差异。未登记 `cases.json`。编号 **156** 由 Chief 预留（E5）。因 clip-path 本体未实现（#150 同根），「双裁剪叠加顺序」本身在修复前无法独立判读，见下。

## 机制（frame 320×220，子块 .kid 360×240 溢出，.row 横排三帧）
- ① both：`clip-path: inset(24px 32px round 40px)` + `overflow:hidden` + `border-radius:48px`（+ .note 文字）。
- ② cliponly：仅 clip-path。③ radiusonly：仅 overflow+圆角。考双裁剪是否叠加、文字是否被双重裁剪。
注：三帧同宽 320+gap16 溢出 800 视口，Chrome 按 flex 收缩分配（①③ 收缩到 208、② 保持 320），此收缩差异本身是附带布局证据（见下缺陷 B），像素归因已按帧拆分。

## 最小复现
`conformance/pending/clip-overflow-radius/index.html` + `style.css`。复制到 `conformance/cases/clip-overflow-radius` 临时登记 #156 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case clip-overflow-radius
node tools\reference.mjs --case clip-overflow-radius
node tools\runtime-layout.mjs --case clip-overflow-radius --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=clip-overflow-radius --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
- 运行时：**FAIL**（frame 框 Δ37.33~74.67，见缺陷 B）。判定：**FAIL** · paint 10.80% · 连通块 30873px · 墨迹 0px · 墨重 25.6% · 盒 6/9 · 原因 `paint+blob+ink-mass+rects`。未掩码差异总 61539px：① both 32682px ② cliponly 24697px ③ radiusonly 10296px（③ 主要是布局位移，渲染裁剪本身近似）。

**缺陷 A（渲染，主）：clip-path 完全未生效，与 #150 同根**
- ① both 圆角处 (30,30)：原版为底 rgb(11,15,20)（inset 环带+圆角双裁），适配为渐变蓝 rgb(55,110,215)——只剩 overflow+radius 的方角裁剪，inset 环带未裁。
- ① 内 .note「文字」：原版被 inset 左边（32px）+圆角截掉左半，只剩右半；适配完整可见。
- ② cliponly 中心色亦偏（原版 rgb(153,134,142) vs 适配 rgb(141,131,152)，因帧位移落点不同），且适配帧为直角大矩形压住 ③，无 inset 裁剪。
- 怀疑层：GL/判定路径未实现 `clip-path`（circle/inset/ellipse），compat 2D painter 有 `applyClipPath` 未接 GL（同 #150/#154）；golden 未采集 `clipPath`。双裁剪叠加顺序须修完 clip-path 后再判读，本例 fixture 已备好。

**缺陷 B（布局，附带发现）：flex 行收缩分配与 Chrome 不一致**
- Chrome（golden）：① both [16,16,208,220]（overflow:hidden，min-content 被裁剪语义压小）、② cliponly [240,16,320,220]、③ radiusonly [576,16,208,220]。
- 适配（运行时表）：三帧等分收缩 [16,16,245.33,220] / [277,16,245.33,220] / [539,16,245.33,220]。
- 即 overflow:hidden 帧的 min-content（被裁 .kid 360）Chrome 按可收缩处理、overflow:visible 帧按 min-content 拒绝收缩；内核等分收缩。建议布局官单独立项核查 flex min-content 与 overflow 的关系（与 PAT-11 hud-stats 宽塌缩可能同族）。

## 怀疑层与优先级
- A → 渲染（并入 U4/#150）；B → 布局内核（P1/P2 待定，可与 PAT-11 合并排查）。
- 转正条件：A 修好后本例可直接判读双裁剪叠加；B 若先修，帧位归位后像素归因更干净。

## 证据
`verify-output/conformance/clip-overflow-radius/reference.png`、`verify-output/conformance-explore/clip-overflow-radius/{adapted,diff}.png`、`verify-output/conformance-explore/report-e5-156-clip-overflow-radius.json`。
