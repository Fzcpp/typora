# #180 rem-range-baseline（待判定 · boxhead 根字号与 range 基线，2026-12-17）

**状态**：已转正（PROMOTE-179/180，基线 `54ef689`，Chrome 159.0.8154.108）。编号 **#180** 正式登记（167 例 / `next=179`）。双视口 runtime/conformance 全 PASS、built 五格全绿（见转正节）；golden 于本基点由原版 Chrome 整链现采入仓（未手改），门未放宽（`inkMassMax=0.15`）。

## 机制（真实链）

- 根字号：`games/boxhead/ui/game.css:36-38` `html{font-size:calc(clamp(12px,1.6vh,36px)*var(--ui-scale))}`（`--ui-scale:1`，`core.js` 写回）。1000x900 → 14.4px；390x844 → 13.504px。硬编码 16px 即根因 A。
- range 尺寸：`game.css:551-559` `input[type=range]{width:12rem;height:1.5rem}` + `-webkit-appearance:none`。原版 12rem×1.5rem；适配版现 0×0（type 反射与尺寸同根，2b 范围）。
- 逐行高度：真实设置页 `.set-row`（`game.css:529-541`）为 `1fr auto` 双行 grid，390 窄屏 sheet 高 `min(90vh,700px)`（`game.css:1140`，`max-width:480px`），`.sheet-body{flex:0 1 auto}`（`game.css:1141`）。#179 夹具七行给出逐行高度与第 7 行底距基线（原版第 7 行底距 body 底 -91.74px 为 Chrome 滚动区裁切，属实测生产基线，不作失败）。

## 原版基线（Chrome golden，2026-12-17）

| 视口 | 根字号 | range 宽×高 | probe 宽×高 |
| --- | --- | --- | --- |
| 1000x900 | 14.4px | 172.80×21.60 | 172.80×21.60 |
| 390x844 | 13.504px | 162.05×20.26 | 162.05×20.26 |

## 适配版读数（基线 84b5e3d）

- runtime-layout：双视口 PASS（盒 0/13，maxΔ 0.06）；range/probe 与原版一致（390 为 162.05×20.26）。
- conformance：双视口 FAIL 仅 blob（1000：paint 0.05% · 连通块 158px · 墨重 10.9%；390：paint 0.13% · 连通块 148px · 墨重 11.0%），盒 0/13。
- built 断言格（HTTP 挂载）：两视口均为格 1 红（根字号不可读）、格 2 红（`type=undefined`）、格 3 红（宽 192≠12rem 活值）、格 4 绿、格 5 红；range 实测 192×24。分层属平台 strict/compat 反射面：runtime 路径几何正确，built 路径 type 反射与根字号读取失效。

## 断言（三根因分判，均须区分）

格 1 根字号等于 clamp 公式；格 2 `range.type` 反射为 `range`；格 3 宽 = 12rem（活根字号）；格 4 高 = 1.5rem；格 5 `.probe` 宽 = 12rem（与 range 同值则仅 range 链坏，prof 与 rem 链分开）。任一格红即在对应层定性，禁止只放最小子集冒称几何归零。转正条件为 built 双视口五格全绿 + conformance 双视口 PASS（2b 修复合入后复测）。


## 复跑（主线 2f9be06，2026-12-18）

基线 `2f9be06`（含 2b `6a8ccd3`、range paint `d1d286b`）。built 五格：双视口均为格 1 红、格 2/3/4/5 绿（`type=range` 已归零；range 1000=172.8×21.6、390=162.05×20.26，与原版 172.80×21.60 / 162.05×20.26 一致；格 5 probe 同值绿）。

runtime-layout：双视口 PASS（盒 0/13，maxΔ 0.04/0.06）。conformance（门未放宽）：双 FAIL 仅 blob（1000：paint 0.05% · 连通块 158px · 墨重 10.9%；390：paint 0.13% · 连通块 148px · 墨重 11.0%）。残差单列：range 轨道/拇指像素连通块（paint 层，非几何）。格 1 built 根字号读取 ERR 与几何分离（strict 读取面）。回归：`npm test` 345/345。

## 复现

```powershell
$env:CHROME='C:\Program Files\Google\Chrome\Application\chrome.exe'
node tools\golden.mjs --case rem-range-baseline --width 1000 --height 900
node tools\reference.mjs --case rem-range-baseline
node tools\runtime-layout.mjs --case rem-range-baseline --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=rem-range-baseline --out verify-output\conformance-explore
node tools\build-page.mjs --case rem-range-baseline --viewport 390x844
```

注：390 视口须在 1000 基线之后重新生成 golden（工具链随 golden viewport 取值）；golden/reference 只能由原版 Chrome 捕获，不得手改。

## 只读分诊增补（2026-12-18，2f9be06）

- built 格 1 根字号读数值校正：`getComputedStyle(document.documentElement).fontSize` 在 2f9be06 built 页（双视口）**不抛异常**（`pageerror=0`，无错误栈）；shim 返回未求值字符串 `calc(clamp(12px, 1.6vh, 36px) * 1)`，`case.js` 的 `parseFloat(...) || 0` 得 `0`，故格 1 判红。两视口五格实测均为 `bad, ok, ok, ok, ok`（格 2–5 已归零）。
- 同页 `rootFontSizeOf(documentElement)` / `resolvedFontPxOf` 实测 14.4（1000×900）、13.504（390×844），布局几何正确；格 1 仅属 compat `getComputedStyle` 读面（详见 `../hud-intrinsic-width/README.md` 同节调用链、修复切口与 `__typoraDisableComputedFontPx` 回退开关）。

以上为只读分诊结论，供 Chief 派修复单；产品源码未改。

## 像素残差只读定性（2026-12-18，2f9be06 双图复算）

方法同 `../hud-intrinsic-width/README.md` 像素残差节（390 主证 + 1000 同向；门未放宽）。

- **① 真渲染差异（blob 唯一超门项）**：edge 掩码后最大块 148px `x281-354,y146-147` + 146px `x195-267,y146-147`（轨道横带）与 144px `x270-278,y139-154`（拇指竖带），掩码后总差 441px 仅 6 个连通域。采样 `y146`：原版轨道 `53,80,110`、拇指中心 `(274,146)` `255,198,41`，适配全为 `22,27,34`。归属 render 层 range paint（轨道/拇指未画），非几何、非口径。
- **② 口径**：墨重 worst 11.0%（格数带「1」×1.110）未超 15% 门，paint 0.13% 未超 0.5% 门，盒 0/13；blob 阈值 32/255 对实色缺失无误判。口径层本轮无故障项。
- **③ 字形噪声否定**：残余小块仅 1px×3（probe 文字边缘），与 148px 轨道带不同量级；不得类比 PAT-30 关停。保持 FAIL 待渲染修复后复测。

以上只读定性，未改产品源码、未放宽门。
