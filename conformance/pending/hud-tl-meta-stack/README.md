# #181 hud-tl-meta-stack（待判定 · HUD 左板纵向堆叠，2026-12-18）

**状态**：新建 pending（Chief 预留 #181，163 例/`next=175` 未动）。根系与 #179 `.pl-top` baseline 同族（`2f9be06` 分诊 ① 已定性，见 hud-intrinsic-width README）。编号 **#181** 为 Chief 预留号（登记未动 163 例/`next=175`，复跑验证后恢复未登记）。基线 `typora@2f9be06`，Chrome 159；golden 只能原版 Chrome 生成，不得手改。不占 `chrome.lock`、不跑计时门。

## 机制

- 左板：`.hud .plate` 绝对定位（`top:1.1rem`）+ `.hud-tl{left:1.2rem;min-width:11rem}`（`game.css:645-652`）；板内三行块级堆叠 lbl → `.score`（2.3rem/1.05）→ `.meta` flex 行（`game.css:654-658`）。巡检实测 `#h-kills/#h-time` y 差 −24.81（1000）/−23.27（390），而 `#h-score` 无差。复跑订正（2f9be06）：夹具内 kills/time/meta 几何与原版一致（390 meta y70.72、kills/time 同 y；1000 meta y75.38），大差来自真实页 `.hud` 定位链（inset var(--game-y/x) 偏移），夹具未含该链，格 1–3 仅作堆叠契约对照；可判红项为格 4（pl-top baseline）。

## 断言

- 下半：`.pl-top`（`align-items:baseline`）同在夹具内作对照（`.pl-tag/.pl-name/.pl-hp` 三档字号），与 #179 分诊 ① 的内核切口共用（flex baseline 未实现）。格 4/5 以此区分块堆叠与 flex 交叉轴两根系。

## 复现

```powershell
$env:CHROME='C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools\golden.mjs --case hud-tl-meta-stack --width 1000 --height 900
node tools\reference.mjs --case hud-tl-meta-stack
node tools\runtime-layout.mjs --case hud-tl-meta-stack --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=hud-tl-meta-stack --out verify-output\conformance-explore
node tools\build-page.mjs --case hud-tl-meta-stack --viewport 390x844
```

390 视口须重生成 golden 后再跑（视口随 golden.viewport）。

## 基线读数（2f9be06 双视口，双视口报告以 390 为主证）

| 项 | 1000x900 | 390x844 |
| --- | --- | --- |
| runtime | FAIL：plate 高 87→17（Δ70.15）、pl 纵向 Δ1.95 | FAIL：plate 高 82→16（Δ65.91）、pl 纵向 Δ1.93 |
| conformance | FAIL paint 0.70% · blob 6188 · 墨重 100% · 盒 2/28 | FAIL paint 0.55% · blob 1686 · 墨重 100% · 盒 2/28 |
| built 五格 | 格4红（pl-top baseline），格1/2/3/5绿 | 格4红，格1/2/3/5绿 |
| 关键盒（原版→built） | hud-tl 158.4×87.31、kills y75.38/time y75.38；pl-top 高 20.34→18.36 | hud-tl 148.53×82.09、kills/time y70.72；pl-top 19.22→17.22 |

定性：格 1–3 堆叠契约在夹具内成立（built 与原版同），真实页 −24.81 y 差未在此复现（定位链缺失，另案）；格 4 为 #179 分诊 ① baseline 同根。可判红项仅格 4，不得冒称左板堆叠已定性缺口。转正待 baseline 修复 + 真实页定位链夹具另案。

