# #182 main-menu-rem-width（待判定 · 主菜单 rem 宽，2026-12-18）

**状态**：新建 pending（Chief 预留 #182）。**当前基线标红原因**：`2f9be06` 上 `#main-menu` 宽差 +40px（1000）未归零；须待 1/2 号 PR #100 合入后复测才可转正（Chief 口径），本夹具先落基线。编号 **#182** 为 Chief 预留号（登记未动 163 例/`next=175`，复跑验证后恢复未登记）。基线 `typora@2f9be06`，Chrome 159；golden 只能原版 Chrome 生成，不得手改。不占 `chrome.lock`、不跑计时门。

## 机制

- 标题列：`.title-col` 绝对定位居中列（`left:6.5vw;width:min(34rem,44vw);justify-content:center`，`game.css:272-281`）；`#main-menu{width:min(25rem,100%);margin-top:1.2rem}`（`game.css:286`）为列内 flex 子项；`.menu-list` column flex + `.mi` 全宽行（`game.css:202-229`）。

## 断言

- 窄屏（`max-width:480px`）：`.title-col{width:min(34rem,57vw)}`、`#main-menu{width:100%}`、`.mi` 字号收小（`game.css:1110-1118`）。巡检实测：1000 宽 360→400、y +8.22；390 高 268.13→249.63、y +9.28。格 1 以活根字号 25rem 对账（根因 A/B 分离）。

## 复现

```powershell
$env:CHROME='C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools\golden.mjs --case main-menu-rem-width --width 1000 --height 900
node tools\reference.mjs --case main-menu-rem-width
node tools\runtime-layout.mjs --case main-menu-rem-width --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=main-menu-rem-width --out verify-output\conformance-explore
node tools\build-page.mjs --case main-menu-rem-width --viewport 390x844
```

390 视口须重生成 golden 后再跑。

## 基线读数（2f9be06 双视口）

| 项 | 1000x900 | 390x844 |
| --- | --- | --- |
| runtime | FAIL 17/26：nav y −54→53（Δ262.83）、col 子高塌陷 | FAIL 17/26：nav y −34→50（Δ210.3） |
| conformance | FAIL paint 0.16% · blob 136 · 墨重 93.6% · 盒 17/26 | FAIL paint 0.27% · blob 64 · 墨重 62.0% · 盒 17/26 |
| built 五格 | 格1/2/3红、格4/5绿（menu 400×22.7、y52.9） | 格1绿、格2/3红、格4/5绿（menu 222.3×21、y49.9） |
| 关键盒（原版） | col 440 wide、nav 360×285（y−54 居中溢出） | col 222.3、nav 222.3×231.14（y−34） |

定性：宽 400 与巡检 +40 同值复现（格1 红，25rem 活值应 360）；居中/堆叠红含夹具流模型负 y 基线因素，与真实页 absolute 列分账。**当前基线标红，待 PR #100 合入后复测转正**，不登记。

