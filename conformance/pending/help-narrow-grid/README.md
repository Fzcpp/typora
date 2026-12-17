# #183 help-narrow-grid（待判定 · 帮助窄屏单列，2026-12-18）

**状态**：新建 pending（Chief 预留 #183）。次级 sheet 差（≤1.79px）随主项单列观察，不另占号。编号 **#183** 为 Chief 预留号（登记未动 163 例/`next=175`，复跑验证后恢复未登记）。基线 `typora@2f9be06`，Chrome 159；golden 只能原版 Chrome 生成，不得手改。不占 `chrome.lock`、不跑计时门。

## 机制

- 帮助弹层：`.sheet.wide`（`width:min(58rem,94vw)`）内 `.sheet-body{flex:1}`（`game.css:482-503`）含 `.help-grid{repeat(3,1fr)}`（`game.css:597`）。

## 断言

- 窄屏两段：`max-aspect-ratio:4/3` 时 `.help-grid{grid-template-columns:1fr}`（`game.css:1096-1105`）；`max-width:480px` 时 `.sheet{height:min(90vh,700px)}`、`.sheet-body{flex:0 1 auto}`（`game.css:1140-1141`）。巡检实测 390 help sheet-body 高 +20.20、y −11.04；settings/scores body y 约 −1.79 为次级项。

## 复现

```powershell
$env:CHROME='C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools\golden.mjs --case help-narrow-grid --width 1000 --height 900
node tools\reference.mjs --case help-narrow-grid
node tools\runtime-layout.mjs --case help-narrow-grid --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=help-narrow-grid --out verify-output\conformance-explore
node tools\build-page.mjs --case help-narrow-grid --viewport 390x844
```

390 视口须重生成 golden 后再跑；1000x900（aspect 1.11 ≤4/3）亦命中单列，格 1 以运行时宽高比判定。

## 基线读数（2f9be06 双视口）

| 项 | 1000x900 | 390x844 |
| --- | --- | --- |
| runtime | PASS（盒 0/59，maxΔ 0.16） | PASS（盒 0/59，maxΔ 0.39） |
| conformance | FAIL paint 0.01% · blob 32 · 墨重 21.8% · 盒 0/59 | FAIL paint 0.01% · blob 25 · 墨重 12.8% · 盒 0/59 |
| built 五格 | 全绿（格1–5 ok） | 全绿（格1–5 ok） |
| 关键盒（原版→built） | sheet-body 833.2×638.62→615.87、grid 792.88×503.52 | sheet-body 364.59×591.27→577.94（Δ13.33）、grid 326.81×472.42→472.61 |

定性：几何近绿（built 五格全绿），仅剩 blob 像素项（32/25 超 16 门）与 1000 墨重 21.8% 超 15% 门；真实页 +20.20 高差未在此复现（卡内容短行模型差），次级 ≤1.79px 同步单列。转正待像素项修复后双视口全绿复测，不以当前 built 全绿冒称 conformance 通过。

