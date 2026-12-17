# #179 hud-intrinsic-width（待判定 · boxhead HUD 几何真实选择器订正，2026-12-17）

**状态**：已实测分层——runtime 布局小差、conformance 像素/墨重红、built 断言格 2/3 红。编号 **#179** 为 Chief 预留号（复跑时临时登记号验证后已恢复未登记，修复合入后才转正）。基线 `typora@84b5e3d`（PR #89），Chrome 159.0.8154.59；双视口 1000x900 与 390x844 分别生成 golden（工具链随 golden viewport）。不占 `chrome.lock`、不跑计时门；golden/reference 只能由原版 Chrome 生成，不得手改。

## 机制（真实选择器链）

- 根字号：`html{font-size:calc(clamp(12px,1.6vh,36px)*var(--ui-scale))}`（`game.css:36-38`）；1000x900 为 14.4px、390x844 为 13.504px。硬编码 16px 即根因 A（适配版 built 根字号不可读，格 1 红）。
- 左卡：`.hud-bl`（`left:1.2rem;bottom:1.1rem`）内 `.pl#h-p1`（`min-width:19.5rem`）；百分比/intrinsic 宽须夹取（根因 B）；右缘由左锚点决定，格 2 判 `#h-p1` 宽与右缘是否出界。
- 右板：`.plate.hud-tr`（`right:1.2rem;min-width:7rem`）内 `#h-wave`；右锚点夹取即根因 C，格 3 判板右缘与波形右缘。
- 设置表：`.sheet`（`width:min(44rem,94vw);max-height:90vh`）+ `.sheet-body{flex:1}` 容纳七行 `.set-row`；390 命中 `max-width:480px`（`game.css:1110`）：sheet 高 `min(90vh,700px)`（`game.css:1140`）、body `flex:0 1 auto`（`game.css:1141`）。格 4 判七行不出 body，格 5 判 sheet 不超 90vh。

## 原版数值表（Chrome golden，2026-12-17）

| 视口 | #h-p1 宽 | .hud-tr 右缘 | #h-wave 右缘 | sheet-body 宽×高 | 第 7 行底距 body 底 | 逐行高度 |
| --- | --- | --- | --- | --- | --- | --- |
| 1000x900 | 280.80 | 982.74 | 967.78 | 631.59×463.09 | +15.83 | 62.19×6 + 61.19 |
| 390x844 | 263.31 | 373.80 | 359.65 | 364.59×434.28 | +14.84 | 58.33×6 + 57.33 |

注：真实页在册基线曾有第 7 行超出 body 91.74px（390，`2bbe2ed` 证据 `geometry-compare.json`）；本夹具原版为 body 内（+14.84），差异来自夹具行文案为单行短文本。逐行高度以本表为准，禁止以最小子集全绿冒称几何归零。

## 适配版读数（基线 84b5e3d）

- runtime-layout：#179 FAIL 仅左卡纵向小差（390：高 65.84→63.92，Δ1.93–4.72；1000 同向）；关键盒宽/右缘/逐行与原版一致（390 #h-p1 263.31→263.33、hud-tr 右缘 373.80、逐行 58.37）。#180 runtime PASS。
- conformance：1000 #179 FAIL（paint 0.10% · 连通块 120px · 墨重 64.3% · 盒 1/82）；390 #179 FAIL（paint 0.30% · 连通块 120px · 墨重 140.1% · 盒 6/82，maxΔ 24.36）；#180 双视口 FAIL 仅 blob（paint 0.05%/0.13% · 连通块 158/148px · 墨重 10.9%/11.0% · 盒 0/13）。
- built 断言格（HTTP 挂载，`case.js` 判定）：#179 两视口均为格 1 红（根字号）、格 2 红（#h-p1 宽 370.8/980.8 贴满视口）、格 3 红（hud-tr 右缘 420.92/1030.92 出界）、格 4 绿、格 5 绿；#180 格 1/2/3/5 红、格 4 绿（1000 格 4 绿），range 实测 192×24 且 `type=undefined`（反射丢失，2b 范围）。built 根字号经 shim 读为 ERR（`getComputedStyle(documentElement).fontSize` 不可读），与真实页 16px 硬编码同根，格 1 以此判红。
- 回归：见提交说明（`npm test`）。

## 定性（三根因分判）

A 根字号硬编码：built 格 1 红，两视口根字号均非 clamp 值（应 14.4/13.504）；runtime 路径根字号正确（逐行/range 盒与原版一致），分层属平台 compat/strict 回归面。B 百分比 intrinsic：built 格 2 红，#h-p1 宽撑满视口（390 为 370.8、1000 为 980.8），与真实页在册 +107.49/+700.00 同向。C 锚点未夹 min-width：built 格 3 红，hud-tr 右缘出界 30.92/30.92px。2a（B+C，PR #90）已合入、2b（rem 方案 3 + range type 反射，PR #91）待质检；本例保留 pending，转正条件为 built 双视口五格全绿 + conformance 双视口 PASS，禁止只放最小子集冒称几何归零。

## 复现

```powershell
$env:CHROME='C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools\golden.mjs --case hud-intrinsic-width --width 1000 --height 900
node tools\reference.mjs --case hud-intrinsic-width
node tools\runtime-layout.mjs --case hud-intrinsic-width --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=hud-intrinsic-width --out verify-output\conformance-explore
node tools\build-page.mjs --case hud-intrinsic-width --viewport 390x844
```

390 视口须重新生成 golden 后再跑 runtime/conformance（视口取自 golden 的 `viewport` 字段）。

