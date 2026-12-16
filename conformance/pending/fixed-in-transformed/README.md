# #152 fixed-in-transformed（待修 · 探针官 E3 2026-12-16 发现）

**状态**：真实适配层缺口（布局层，P1），未登记进 `conformance/cases.json`；编号 **152** 已由 Chief 分配并预留给本例。按惯例复制到 `conformance/cases/` 临时登记做本地验证后已恢复，不留红门。

## 机制（两枚 120×64 纯色块，无文字依赖，视口 800×600）
- **a) `pin-a`（紫 #b18cff）**：`position:fixed; right:20px; bottom:20px`，祖先是 `position:relative` 的 `.card-a`（[24,24,300,160]，深青 #123a3a）。fixed 应相对**视口（ICB）**定位，与 positioned 祖先无关。
- **b) `pin-b`（蓝 #2d6cdf）**：`position:fixed; right:24px; bottom:24px`，祖先是 **static + `transform: translate(60px,40px)`** 的 `.card-b`（未变换盒 [24,208,360,200]，深绿 #162820）。按 CSS 规范，transform 祖先成为 fixed 的包含块：应以祖先 padding box 为包含块并随变换平移。

## 原版 vs 适配（Chrome 159.0.8154.59）
| 盒 | 原版 Chrome（golden） | 适配版（运行时表） | 差 |
| --- | --- | --- | --- |
| `body/div[1]/div[1]` pin-a | `layout=[660,516,120,64]` `rect=[660,516,120,64]`（紧贴视口右下：800−20−120 / 600−20−64） | `layout=[684,540,120,64]` | **Δ24**（右沿 824 / 下沿 624，恰为视口尺寸 +24） |
| `body/div[2]` card-b | `layout=[24,208,360,200]`，`rect=[84,248,360,200]`，`matrix=[1,0,0,1,60,40]` | `layout=[24,208,360,200]`，matrix 同（rect 字段未变换，两边一致） | 盒一致 |
| `body/div[2]/div[1]` pin-b | `layout=[656,512,120,64]`（golden 摘掉祖先 transform 后量得，相对 ICB），`rect=[300,360,120,64]`（真视觉：祖先未变换 padding box [24,208,360,200] 右下 −24 后再 +translate(60,40) = [240+60, 320+40] = [300,360]） | `layout=[216,112,120,64]` | **Δ440**（按 golden 口径）；且渲染时再叠 card-b 的 world matrix，蓝块被画到约 [276,152]，与原版 [300,360] 完全错位 |

- 可见现象（截图核对）：原版紫块在视口右下角内、蓝块在已平移内框右下；适配版紫块被推出视口下沿（只剩上半截贴在右下角）、蓝块跑到 card-a 右侧中部压在两框之间。
- 判定：**FAIL** · `paint 4.16%` · `连通块 7316px` · `墨迹 0px` · `墨重 0.0%` · `盒 2/5（maxΔ 440）` · 原因 `paint+blob+rects`。未掩码像素差（>32/通道）：总 20784px（4.33%）；视口 pin-a 区 6960px、card-b 视觉框区 7680px、幽灵 pin-b 区 10944px（有重叠）。
- 运行时表：**FAIL 0/1**（pin-a Δ24、pin-b Δ440）。

## 最小复现
`conformance/pending/fixed-in-transformed/index.html` + `style.css`（case.js 仅占位）。复制到 `conformance/cases/fixed-in-transformed` 并在 `conformance/cases.json` 临时登记 #152 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case fixed-in-transformed
node tools\reference.mjs --case fixed-in-transformed
node tools\runtime-layout.mjs --case fixed-in-transformed --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=fixed-in-transformed --out verify-output\conformance-explore
```

## 怀疑层与所需支持
- **布局内核（主）**：`layout-kernel/src/layout.rs` 把 `fixed` 与 `absolute` 同列为 out_of_flow（`out_of_flow: matches!(position, "absolute" | "fixed")`，L4507），包含块统一取最近 positioned 祖先 padding box（`positioned = position != "static"`，L1390；`base_for_abs`，L1467）；根级才落到 `viewport_base`。对 pin-a 因此错按 positioned 祖先链定位（实测还多出恰等于 body margin-collapse 抬升的 24px，疑似 ICB 原点/尺寸被穿透边距影响）；对 pin-b 则完全无视 transform 祖先包含块（内核全文不读 transform）。
- **请求管道**：`src/layout/rust-backend.js` 给内核的样式键不含 transform 矩阵（含包含块判定所需的「祖先 transform 链」），内核改 fixed 包含块需先补传矩阵/标志。
- **JS 布局回退**：`compat/src/layout/js.js` 同样把 fixed 当 absolute（`placeAbsolute(child, containing)`，L2425，containing 为最近 positioned 祖先，L2406），无 transform 包含块逻辑，需同改。
- **golden 采集口径（转正前需同步）**：`tools/golden.mjs` 量 `layout` 时临时摘掉自身+祖先链 transform 再取 rect（L534-545）——对 pin-b 摘掉 transform 后其包含块退回 ICB，采到 `[656,512,...]` 而非真未变换布局 `[240,320,...]`。即便内核修好（layout=[240,320]，渲染叠 world matrix 得视觉 [300,360] ✓），`compareBoxes` 仍会按 golden.layout 判 Δ416 假红。转正时需让 fixed-in-transformed 后代的 layout 采用「保留 transform 包含块」口径（或记录 containing-block 相对坐标），golden 只能由原版 Chrome 重新生成、不得手改。
- **优先级**：P1（布局；fixed 浮层/HUD 在 transform 容器里是常见形态，且错位量级大、直接可见）。

## 判定量具备注
本例 a 面板单独就超过 paint 门（4.16%）；b 面板的 layout Δ440 与视觉错位双重红。现有 conformance 中 fixed 仅 `grid-center-stretch`/`max-height-vh` 两例（body 直下 `.stage{position:fixed;inset:0}`，无祖先干扰），sticky 由 `tools/scroll-check.mjs` 专门覆盖——本例不与已有用例重复。

## 证据
`verify-output\conformance\fixed-in-transformed\reference.png`、`verify-output\conformance-explore\fixed-in-transformed\{adapted,diff}.png`、`verify-output\conformance-explore\report-e3-152-fixed-in-transformed.json`。
