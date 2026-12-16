# #156 clip-overflow-radius（复测定夺仍 FAIL · 探针官 E5 发现 / 巡检 PAT-16 复巡后复测 2026-12-17）

**状态**：巡检 R2（`15c87e1`，浏览器实测层）报告 help/settings/pause 切角已生效并建议转正；探针在同一基线正式复跑 conformance 后仍为 **FAIL**。按分层口径保持 pending，不登记、不以游戏侧结论直接转正。编号 **156** 由 Chief 预留（E5）。

## 机制
frame 320×220，子块 `.kid` 360×240 溢出，`.row` 横排三帧：① both（`clip-path: inset(24px 32px round 40px)` + `overflow:hidden` + `border-radius:48px` + 文字）② cliponly（仅 clip-path）③ radiusonly（仅 overflow+圆角）。考双裁剪叠加与文字裁剪。

## 最小复现
`conformance/pending/clip-overflow-radius/index.html` + `style.css`。复制到 `conformance/cases/clip-overflow-radius` 并临时登记 #156 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case clip-overflow-radius
node tools\reference.mjs --case clip-overflow-radius
node tools\runtime-layout.mjs --case clip-overflow-radius --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=clip-overflow-radius --out verify-output\conformance-explore
```

## 复测读数（基线 15c87e1，Chrome 159.0.8154.59）
- 运行时：**FAIL** · frame ① want [16,16,208,220] got [16,16,245,220]（Δ37.33）· ② want [240,16,320,220] got [277,16,245,220]（Δ74.67）· ③ want [576,16,208,220] got [539,16,245,220]（Δ37.33）。即 overflow:hidden 帧的 min-content 被压小、overflow:visible 帧拒收缩的 Chrome 语义仍未实现；内核三帧等分 245.33。
- 判定：**FAIL** · paint 10.80% · 连通块 30873px · 墨迹 0px · 墨重 24.0% · 盒 6/9 · 原因 `paint+blob+ink-mass+rects`。未掩码总差 61679px：① both 32822px ② cliponly 24795px ③ radiusonly 10338px。
- 渲染采样：① both 圆角处 (30,30) 原版为底 rgb(11,15,20)，适配仍为渐变蓝 rgb(55,110,215)（inset 环带+圆角双裁未完整生效）；② cliponly 角点 (250,26) 两边同为底色，但帧位错位致中心色偏移（原版 rgb(153,134,142) vs 适配 rgb(141,131,152)）。golden 已采集 `clipPath=inset(24px 32px round 40px)`，缺口在判定路径对 inset+round 与 overflow 的复合裁剪合成，以及 flex min-content 收缩语义。

## 与巡检结论的衔接
- 巡检游戏侧（clash-royale help/settings/pause，polygon 切角）已生效并大幅收窄残差；本夹具测的是 inset+round 与 overflow/radius 的复合裁剪及三帧 flex 收缩分配，属于判定路径另一形态。两层结论分开记：游戏侧机制通过，本 conformance 形态仍 FAIL。
- 建议：修复① flex min-content/overflow 收缩语义（布局，已与 PAT-11/PAT-25 同族记账）② GL 判定路径 inset+round 与 overflow 的复合裁剪（渲染）；修复后以本命令复测定夺。

## 证据
`verify-output/conformance/clip-overflow-radius/reference.png`、`verify-output/conformance-explore/clip-overflow-radius/{adapted,diff}.png`、`verify-output/conformance-explore/report-promote156-clip-overflow-radius.json`。
