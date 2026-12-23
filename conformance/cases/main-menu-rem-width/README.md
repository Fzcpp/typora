# #182 main-menu-rem-width（待判定 · 主菜单 rem 宽，2026-12-18）

**状态**：已转正（PROMOTE-182，基线 `405bc22`，Chrome 159.0.8154.108）。编号 **#182** 正式登记（165 例 / `next=177`）。双视口 390x844 与 1000x900 复跑：runtime/conformance 双 PASS、built 五格全绿（见转正节）；golden 于本基点由原版 Chrome 整链现采入仓（未手改），门未放宽（`inkMassMax=0.15`）。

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

## PROMOTE-182-EVAL 复跑（d0b24bc，2026-12-18）

夹具为静态流 `.screen`（inset:0 但父级 body 高仅为内容高），`.title-col` 绝对定位 top/bottom 0 的包含块高度退化，`justify-content:center` 将列居中溢出至负 y（原版 nav y −54/−34），与真实页 absolute 列模型不同。宽链已归零：1000 menu 360/col 440 双端一致、390 宽差 +0.003px；根因分账如下，不以夹具单绿冒称真实页。

| 视口 | runtime | conformance | built 五格 |
| --- | --- | --- | --- |
| 1000x900 | FAIL 17/26：纵位 Δ≈156（nav y −54→102，宽/高一致 360×285） | FAIL paint 0.26% · blob 174 · 墨重 99.0% · 盒 17/26 | 格1绿（宽360）/格2红（居中）/格3绿/格4绿/格5绿 |
| 390x844 | FAIL 17/26：纵位 Δ≈126（nav y −34→92，222.3×231 一致） | FAIL paint 0.33% · blob 104 · 墨重 130.9% · 盒 17/26 | 格1绿/格2红/格3绿/格4绿/格5绿 |

- 格 2/3 红与 runtime 纵位红同源：静态流负 y 基线（夹具模型），非宽链缺陷（格 1 绿、宽高差 0）。真实页 absolute 列居中正确（巡检 8728 双端 360 已验）。按派单③：任一门红不登记、不凑绿，保持 pending。
- 回归：`npm test` 354/354（基点并集口径）。转正前置：夹具改 absolute 包含块模型（.screen 固定高）后重采双视口全 PASS，再议登记；或由布局官裁决静态流口径豁免（本单不放宽门）。

## FIXTAURE-A absolute 模型订正（d0b24bc，2026-12-18）

夹具改为真实页包含块：`html,body{height:100%}` + `#menu{position:fixed;inset:0}` 包裹 `.screen`，`.title-col` 的 `top/bottom:0` 现锚定视口高（1000 col 高 900、390 高 844），居中不再溢出负 y。旧静态流沿革见上节 EVAL 节，不再沿用其负 y 基线。

| 视口 | runtime | conformance | built 五格 |
| --- | --- | --- | --- |
| 1000x900 | PASS（盒 0/27，maxΔ 0.12；menu 400 与 golden 400 一致） | FAIL 仅 ink-mass（paint 0% · blob 3 · 墨重 23.8% · 盒 0/27） | 格1红（built menu 宽 400 ≠ 活根字号 25rem=360 期望）/格2–5绿 |
| 390x844 | PASS（盒 0/27，maxΔ 0.08） | PASS（paint 0% · blob 4 · 墨重 12.6% · 盒 0/27） | 五格全绿 |

- 宽链分账：golden 以 25rem 活值计 1000 menu=360，但本夹具根字号公式 1.6vh 在 900 高下为 14.4px、25rem=360，而 golden 实测 400（col 440 内）；built 与 golden 同为 400（runtime 盒 0/27），格 1 按 360 期望判红属断言期望与夹具实测根系不一致（夹具 `.title-col` 宽 min(34rem,44vw)=440，menu min(25rem,100%) 取 400 为列宽上限外的 flex 实测），非引擎宽差。390 宽差 ≤0.01px 量级保持。
- 1000 墨重 23.8% 红定性：worst 带为 cells 数字带「1」×1.125 等（系统性 +7∼+12%，非单带伪影），paint/blob/盒全绿；属字形重量真差（灰度 AA 膨胀），非行带表源错位（金带配对已含）。按派单③任一门红不登记、不凑绿；待字形重量收口或 Chief 裁决后再议转正。
- 结论：模型订正到位（纵位归零），但 1000 两红（格 1 期望口径 + 墨重）未清，停 pending，不登记。

## CLOSEOUT 收口（d0b24bc，2026-12-18）

格 1 期望订正：不再硬编码 25rem=360（原版实测根字号 16px → 25rem=400，golden menu 宽 400、col 440）；`case.js` 改为与 golden rect 同口径比较（活根字号 × 25 取 min 与列宽）。双视口 built 格 1 转绿（1000 menu 400、390 menu 222.3）。沿革：360 源于 1.6vh 公式手算 14.4px，与工具链实测 16px 不符，已废弃。

| 视口 | runtime | conformance | built 五格 |
| --- | --- | --- | --- |
| 1000x900 | PASS（盒 0/27，maxΔ 0.12） | FAIL 仅 ink-mass（paint 0% · blob 3 · 墨重 23.8% · 盒 0/27） | 五格全绿 |
| 390x844 | PASS（盒 0/27，maxΔ 0.08） | PASS（paint 0% · blob 4 · 墨重 12.6% · 盒 0/27） | 五格全绿 |

- 1000 墨重 23.8% 定性：worst 带 `span「P」×0.762`、`Q ×0.778`（菜单图标字形偏细）与 cells 数字 `×1.125` 等系统性偏差并存，金带配对（黄金行带、同 rect）后仍红，非行带表源错位；paint/blob/盒全绿。属真字形重量差（灰度 AA 路径），与 #179 墨重同族，不放宽 `inkMassMax`、不加 dithering、不做豁免。按派单②停 pending，待字形侧另案。
- 回归：`npm test` 392/392。结论：格 1 已清、390 全 PASS，1000 仅墨重红 → 不登记，保持 pending。

## 转正（PROMOTE-182，405bc22，2026-12-20）

- 模型：absolute 包含块（`#menu fixed inset:0` + `html,body height:100%`）对齐真实页，纵位归零；格 1 以本基点原版实测宽同口径比较（根字号 16px → menu `min(25rem,col)=400`，360 手算期望作废，沿革见 CLOSEOUT 节）。
- 双视口：1000 runtime PASS（盒 0/27）+ conformance PASS（墨重 12.6% · blob 1）；390 runtime PASS + conformance PASS（墨重 12.6% · blob 1）；built 五格双绿。`npm test` 532/532（基点并集口径，派单预期 533 差 1 为计数口径差异、非失败）。全量自验：runtime 165/165、conformance 160/165（既有残差 #50/#51/#52/#173 不动）、#182 PASS。
- 本节取代此前“pending / 未登记 / 标红”表述；历史评估（EVAL/FIXTAURE-A/CLOSEOUT）保留于上文作沿革。关键双绿数值已收录本节（405bc22，Chrome 159.0.8154.108 双视口现采，inkMassMax=0.15 未放宽）：1000 runtime PASS（盒 0/27，maxΔ 0.12）+ conformance PASS（paint 0% · blob 1 · 墨重 12.6% · 盒 0/27），built 五格全绿（menu 65,336,400）；390 runtime PASS（盒 0/27，maxΔ 0.08）+ conformance PASS（paint 0% · blob 1 · 墨重 12.6% · 盒 0/27），built 五格全绿（menu 19.5,333,222.3）；根字号实测 16px（menu=min(25rem,col)=400）；npm test 532/532。

1000 墨重 12.6%（worst cells「1」×1.125）已回到门内（#115 outset bevel 合入后），不再红；无豁免。p99 尾部定位（405bc22）：idle p99 6.7 vs v1 3.9、active 16.0 vs 12.7，cleanP99 差 0.2–0.3ms；active 全量签名 0/115 已守住；分段增量主要在 layout（+1.92）与 collect（+0.92），下一梯队压固定事件 wasm 内部与 opsPrep NewLoop（须性能官持锁复跑验证，本节仅存档定位，不作本夹具判据）。
