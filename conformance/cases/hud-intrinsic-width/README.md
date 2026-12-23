# #179 hud-intrinsic-width（待判定 · boxhead HUD 几何真实选择器订正，2026-12-17）

**状态**：已转正（PROMOTE-179/180，基线 `54ef689`，Chrome 159.0.8154.108）。编号 **#179** 正式登记（167 例 / `next=179`）。双视口 runtime/conformance 全 PASS、built 五格全绿（见转正节）；golden 于本基点由原版 Chrome 整链现采入仓（未手改），门未放宽（`inkMassMax=0.15`）。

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


## 复跑（主线 2f9be06，2026-12-18）

基线 `2f9be06`（含 2a `4fd438c`、2b `6a8ccd3`、PAT-12 `754984d`）。built 五格：双视口均为格 1 红、格 2/3/4/5 绿（格 2/3 已归零：#h-p1 1000=280.80/390=263.33、hud-tr 右缘 982.72/373.80、wave 右缘 969.56/361.44；格 4 逐行 62.21×6+61.21 / 58.39×6+57.39，格 5 sheet 高 582.6/700 不超 90vh）。

runtime-layout：#179 仍 FAIL，仅左下卡纵向分量（390：#h-p1 高 65.84→63.92 Δ1.93、span Δ4.72；1000：Δ1.95/Δ4.71），水平盒与原版一致（宽 263.31→263.33、hud-tr 右缘 373.80 一致、sheet-body 364.59×434.28→364.60×434.59、逐行 58.33→58.37）；#180 PASS。

conformance（门未放宽：paintMax 0.5% / blobMax 16px / inkMassMax 15% / tol 3px）：#179 双 FAIL（1000：paint 0.10% · 连通块 120px · 墨重 64.3% · 盒 1/82；390：paint 0.30% · 连通块 120px · 墨重 140.1% · 盒 6/82，maxΔ 24.36，含 clip 区域像素差）；#180 双 FAIL 仅 blob（连通块 158/148px · 墨重 10.9%/11.0% · 盒 0/13）。

残差单列：① `.pl` 左卡纵向高差约 1.9px（根因：行内/字形度量层，非 A/B/C）；② 390 像素连通块/clip 墨重区（渲染 paint 层）；③ 格 1 built 根字号 `getComputedStyle(documentElement).fontSize` 读 ERR（strict 读取面，与格 2–5 几何分离）。三根因 A/B/C 水平几何已对账一致，不得以此冒称全门通过。

回归：`npm test` 345/345。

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

## 只读分诊增补（2026-12-18，2f9be06）

不改产品代码、不占 `chrome.lock`、不跑计时门。原版 Chrome 159.0.8154.59 对当前 pending 夹具新采双视口 golden（82 节点）并复跑 `tools/runtime-layout.mjs`；另用 Playwright 加载 `out/hud-intrinsic-width/index.html` 读取 built 页 `__typora.root`、shim `getComputedStyle` 与 `pageerror`。两项残差分账如下。

### ① `.pl` 纵向高差：flex `align-items: baseline` 未实现（布局内核交叉轴层）

**首差节点**是 `.pl-top`（`display:flex; align-items:baseline; gap:.5rem`，路径 `body/div[2]/div[3]/div[1]/div[1]/div[1]`）。三个子项各自的字体度量、文本宽度、单行行盒高都与原版一致，错的是基线对齐后的子项 `y` 与容器交叉轴高：

| 节点/量 | 1000×900 原版 → runtime | 390×844 原版 → runtime |
| --- | --- | --- |
| `.pl-top` 高 | 20.3438 → 18.3600（Δ1.9838） | 19.2188 → 17.2188（Δ2.0000） |
| `.pl-tag` y / 基线 | 826.375 → 821.668 / 837.660 → 832.956（Δ−4.707 / −4.704） | 775.109 → 770.389 / 785.380 → 780.659（Δ−4.721） |
| `.pl-name` y / 基线 | 823.656 → 821.668 / 837.660 → 835.668（Δ−1.988 / −1.992） | 772.375 → 770.389 / 785.380 → 783.389（Δ−1.986） |
| `.pl-hp` y / 基线 | 821.656 → 821.668 / 837.660 → 837.668（不动） | 770.375 → 770.389 / 785.380 → 785.389（不动） |
| `.pl-main` 高 | 55.0469 → 53.0707（Δ1.9761） | 51.7188 → 49.7634（Δ1.9554） |
| `#h-p1` 高 | 69.9844 → 68.0308（Δ1.9536） | 65.8438 → 63.9170（Δ1.9268） |

- 原版子项基线偏移（子项顶到文字基线）：1000×900 为 `.pl-tag` 11.285 / `.pl-name` 14.004 / `.pl-hp` 16.004；390×844 为 10.271 / 13.005 / 15.005。baseline 布局须把 `.pl-tag` 顶下移 4.7188/4.7344、`.pl-name` 下移 2.0，容器高取 `max(位移 + 子项高)` = 20.3438/19.2188。
- runtime 三子项顶偏移全为 0.012/0.014（都贴 `.pl-top` 顶），容器高退化为 `max(子项高)` = `.pl-name` 的 18.36/17.2188。逐项 `fontMetrics`（ascent/descent/strutAscent/normalLineHeight/lineAscent/lineBoxHeight）与原版一致，因此**不是“字形/行内度量层”**；原因是 flex 交叉轴未执行 `align-items: baseline` 的位移与行高公式。
- built 页实测同根：`.pl-top` 高 18.359985/17.218750，`.pl-tag`、`.pl-name`、`.pl-hp` 顶均等于 `.pl-top` 顶；`#h-p1` 高 68.030754/63.916990。因 `.hud-bl` 底锚定，built 页 `.pl` 顶边随高度缩短下移约 1.94/1.92px；`.pl-tag` 相对 `.pl-top` 的内差仍为 −4.72/−4.73px（绝对 y 上移约 2.76–2.80px）。runtime-layout 中 `.hpbar`/`.pl-bot` 随 `.pl-main` 上移约 1.97/1.94px，`.pl-face` 由 `.pl` 的 `align-items:center` 重排；built 页的绝对 y 另受底锚定影响。
- 内核切口：`layout-kernel/src/layout/flex.rs`。`align_items` 规范化在 L95–98，子项 `align` 在 L269–271 保留 `"baseline"`；`line_cross` 在 L499–506 只取 `natural_max = max(natural[*slot])`；落位 `cross_offset` 在 L563–587 只处理 auto margin、`center`、`flex-end|end`，其余落 `_ => 0.0`。`baseline` 没有分支，导致子项全部顶对齐、行高退化为最高子项。`.pl-bot` 也写 `align-items:baseline`，因两项基线偏移碰巧相同而通过，掩盖了缺口；回归夹具应以 `.pl-top`（不同字号/行高/内边距）为准。
- 修复切口建议：在 `flex.rs` 交叉轴分行阶段为 `align == "baseline"` 的子项取首基线偏移（已排行盒用 `lines[0].baseline - y`，无文字时按 CSS 合成基线回退），按 `max(子项外框上沿到基线)` 定行基线，行交叉尺寸按 `max(上沿到基线) + max(基线到下沿)` 计算，落位 `cross_offset = 行基线 − 子项基线`；`align-self:baseline` 与 row/column 共用。回退开关建议沿用 `__typoraDisable*` 约定：在 `src/layout/rust-backend.js` 构造请求时若 `globalThis.__typoraDisableFlexBaselineAlign === true`，将 `alignItems`/`alignSelf` 的 `"baseline"` 降级为 `"flex-start"`（等价旧实现的顶对齐 + max 子项高），便于急停而不动 golden。

### ② built 格 1 根字号：shim `getComputedStyle` 返回未求值 `calc(...)`，不是抛异常

2f9be06 实跑 built 页（`out/hud-intrinsic-width/index.html` 与 `out/rem-range-baseline/index.html`，双视口）`pageerror` 均为 0，格 1 路径**未抛错、无异常栈**；真实读数是：

- `getComputedStyle(document.documentElement).fontSize` → 字符串 `calc(clamp(12px, 1.6vh, 36px) * 1)`（两视口相同）。
- `case.js` L21 `parseFloat(...) || 0`：该串 `parseFloat` 为 `NaN`，`|| 0` 得 `0`；格 1 比较失败判红。两夹具双视口五格实测均为 `bad, ok, ok, ok, ok`（格 2–5 已绿）。
- 同页 `rootFontSizeOf(documentElement)` / `resolvedFontPxOf` 实测 14.4（1000×900）、13.504（390×844），即布局几何走的是正确 clamp 根字号，格 1 红与几何分账，仅属 compat CSSOM 读面。`getComputedStyle(html).lineHeight` 返回 `19.2px`（两视口相同）是同一原因：`lineHeightOf` 遇到 `calc(...)` 按 16px 回退（`compat/src/ui/text.js:86-103`）。

**调用链（2f9be06）**：

1. `out/.../typora-boot.js` → `startTypora`（`src/page/boot.js:153`）→ 取 `game.iife.js`（`:219`）→ `compat.boot` 建树并 `installDomShim`（`compat/src/boot.js:291`）。`strict` 缺省 true（`compat/src/dom/shim.js:323`）；`documentObject.documentElement` 是自有 `new UINode('html')`（`:693`），`root` body 挂在其下（`:910`）；`documentValue = strictProxy(documentObject, 'document')`（`:1027`）。
2. 执行脚本：`scope = { ...booted.dom.globals, window, document }`（`src/page/boot.js:1210`），`names = Object.keys(scope)`（`:1284`），`runner.run(...names.map(...))`（`:1546`），由 `script-runner.js:48` 的 `new Function(params, source)` 执行 `game.iife.js`。因此 `case.js` 裸 `getComputedStyle` 是 `booted.dom.globals.getComputedStyle`（shim 别名，`shim.js:1080`），裸 `document` 是 strictProxy 的 `documentValue`，不是宿主 `window.getComputedStyle`。
3. `document.documentElement`：strictProxy `get`（`shim.js:60-66`）因 `property in object` 为真（自有属性 `:693`）直接返回 UINode；映射存在，不会触发 `[strict-dom] document.<prop> is not mapped by the adapter`。
4. `getComputedStyle(element)`（`shim.js:493`）：`element && element.style` 为真 → `target=documentElement`（`:494`）→ `computed = resolveComputedStyle(target, rules, variables)`（`:512`；`compat/src/ui/tree.js:2641`）把 `html{font-size:calc(...)}` 的级联原值留在 `computed.fontSize` 并缓存到 `node._computed`（`tree.js:2771`）。返回的 `api` Proxy（`shim.js:527-533`）读 `.fontSize` 走 `getPropertyValue`（`:516-523`）→ `formatComputedValue`（`:85,97`）对非数值字符串原样返回 `calc(...)`。
5. 布局侧 `rootFontSizeOf`（`tree.js:1328`→`rootFontPxFromRaw` `:1301`）用 `evaluateMath` 按实时视口求值 `calc(clamp(...))`，实测 14.4/13.504；所以 `#h-p1` 宽、range 等几何正确，格 1 只是 CSSOM 读值未转 px。

**“ERR”口径校正**：上述路径不抛异常，Playwright `pageerror` 为空，没有错误文本/栈；旧句“读 ERR”应理解为“读不到数值（`parseFloat`→`NaN`→`0`）”。两种易混淆的真实异常均非本路径：① strictProxy 访问未映射 `document` 成员会抛 `Error: [strict-dom] document.<prop> is not mapped by the adapter`（`shim.js:66`），但 `documentElement` 已在 `:693` 映射；② 若绕过作用域注入改用宿主原生 `window.getComputedStyle(UINode)`，报 `TypeError: Failed to execute 'getComputedStyle' on 'Window': parameter 1 is not of type 'Element'.`（`globalThis.getComputedStyle` 仍是宿主原生，但 `case.js` 实际参数作用域里的 `getComputedStyle` 已被 shim 遮蔽）。

**修复切口建议**：在 compat `getComputedStyle` 返回面（`shim.js:516-523` 的 `getPropertyValue`/Proxy 序列化）把 `fontSize` 按 `resolvedFontPxOf(target)`（`tree.js` 已有导出）解析为 used px 字符串；`lineHeight` 分支也传入解析后的字号（或按目标已用字号求值）。不要改 `node._computed.fontSize` 的原始级联值，以免影响 `rem`/继承与 `rootFontSizeOf` 既有链。补 compat 测：1000×900/390×844 下 `getComputedStyle(document.documentElement).fontSize` 分别为 `14.4px`/`13.504px`，并回归 #179/#180 格 1。回退开关建议 `globalThis.__typoraDisableComputedFontPx === true` 时保留旧的 raw `calc(...)` 返回，隔离兼容层序列化变更。

以上为只读分诊结论，供 Chief 派修复单；产品源码未改。

## 像素残差只读定性（2026-12-18，2f9be06 双图复算）

方法：390x844 原版 `reference.png` 与适配 `adapted.png` 逐像素复算（通道差 >32/255 连通域，与 `tools/render-golden.mjs` 同口径并叠加其 edge 掩码：参考图强梯度像素两边涂白后计数）。报告值与复算一致：#179 最大块 120px、#180 最大块 148px；门未放宽（paintMax 0.5% / blobMax 16px / inkMassMax 15% / tol 3px）。1000x900 同口径复跑结论同向（#179 blob 120、#180 blob 158），下表以 390 为主证。

### ① 真渲染差异（建议渲染修复，非口径/噪声）

- **#179 range 拇指 7 处全缺**：edge 掩码后 7 个 120px 块 `x269-280, y159-170/217-228/275-286/334-345/392-403/450-461/509-520`（间距 58px，与七行一一对应）。采样 `(274,164)` 原版 `0,117,255`（拇指蓝）→ 适配 `22,27,34`（底色），即拇指未绘制。`1000x900` 同型（块 120px）。归属：render 层 range 拇指绘制缺失（几何盒已对，paint 未画）。
- **#180 range 轨道+拇指整带缺失**：最大块 148px `x281-354,y146-147` 与 146px `x195-267,y146-147` 为轨道横带，144px `x270-278,y139-154` 为拇指竖带。采样 `y146` 全带原版轨道色 `53,80,110`、拇指中心 `(274,146)` 原版 `255,198,41`，适配全为 `22,27,34`。即轨道高度 0.3rem 带与拇指 0.8rem×1.3rem 均未画出（`d1d286b` 的 paint 修复在判定出图路径未生效/未命中该夹具绘制分支）。归属：render 层 range 轨道/拇指 paint。
- **#179 tabs/标题带色差**：掩码后次大块 90px `x246-264,y102-111` 与 76px `x180-191,y102-111` 落在 sheet-head tabs 区。采样 `(185,106)` 原版 `22,27,34` → 适配 `151,121,38`，`(274,105)` 原版 `22,27,34` → 适配 `56,61,69`。与 inkMassWorst 的 AUDIO 按钮带（见②）同区，属选中态/边框绘制差异。归属：render 层（与②口径放大共同作用，先修绘制再复测口径）。
- **#179 `.pl` 底部色差**：64px `x80-98,y784-787`，采样 `(90,786)` 原版 `18,34,53` → 适配 `6,7,10`，与 §① `.pl-top` baseline 高差（Δ1.93px）同源的纵向错位在像素层的外溢，非独立根因。归属：布局内核（同 §①修复单）。

### ② 判定口径问题（建议口径修复，附证据）

- **#179 墨重 AUDIO 带 ×2.401 是口径放大而非墨量翻倍**：`render-cache.json` 行带 `button[3]「AUDIO」want727?/have17521`（390 报告 `inkMassWorstAt @.../button[3] ×2.401`），但同带 shape 行宽差仅 0.02px（`want40.61/got40.60`）、shiftWorst=0。`tools/ink-mass.mjs` 以行带外扩环带众数估背景（`delta>8` 计墨），tabs 按钮底色为透明/近背景色时，环带众数与带内底色不一致，边框像素被计为墨。VIDEO/GAME 同型（×1.337/×1.894）而 SETTINGS ×0.724，方向相反，符合背景估计漂移特征，非同一绘制增减。归属：口径层（环带背景对透明底按钮失效），不放宽 inkMassMax，先以纯色底对照夹具验证口径后再定修法。
- **#179 其余高墨重带多为行宽差跳过项**：VOLUME/MUSIC/SFX/BRIGHT/SENS/SHAKE/UI SCALE 七带 ratio 0.66–0.79 且 `skip=行宽差`（不计 inkMassWorst），属字体回退宽度差的已知跳过类，不另计口径故障；仅 AUDIO/VIDEO/GAME 三带未跳过而拉高 worst。归属：口径层同上，与真渲染分账。
- **blob 阈值本身无误判证据**：复算的 120px/148px 块均为拇指/轨道实色缺失（色差远超 32），非渐变误连；edge 掩码已排除抗锯齿边缘（hud 原始 >32 像素 8654 → 掩码后 1347）。paint 比（0.30%/0.13%）均在 0.5% 门内，唯一超门项为 blob 与 inkMass，口径问题限于 inkMass 背景估计，不扩至 blob 阈值。

### ③ 字形边缘噪声（同 PAT-30 先例须实测，本轮否定）

- **不成立**：PAT-30 先例为纵向盒差 0.01px 且 48px blob 经实测为 SDF 字形噪声后关停。本轮 #179 有 6/82 盒超 3px tol（maxΔ 24.36）、#180 盒 0/13 但 blob 148px 为轨道实色带；字形带（如 `12rem` probe，掩码后仅 1px 级残点）与拇指/轨道带不在同一量级与位置，不得类比关停。掩码后残余小块（≤21px，多为文字边缘）单独观察，不作整例噪声豁免。归属：保持 FAIL，按①②派修后复测。

## 归属建议（汇总）

| 项 | 证据 | 归属 |
| --- | --- | --- |
| #179 拇指×7、#180 轨道+拇指 | 120px×7 / 148+146+144px 实色带，采样原版实色→适配底色 | 渲染修复 |
| #179 tabs 带、`.pl` 底 | 90/76px 带 + 64px 带 | 渲染修复（tabs 先修绘制）/ 布局内核（`.pl`） |
| #179 AUDIO 墨重 ×2.401 | 行宽差 0.02px 而 ratio 2.4，环带背景漂移 | 口径修复 |
| 字形边缘小块 | ≤21px 残点 | 不关停，随主项复测 |

以上只读定性，未改产品源码、未放宽门；修复合入后须双视口五格 + conformance 全门复测才议转正。


## 历史证据包

- 转正前双视口证据见同目录 `EVAL-54-EVIDENCE.md`（54ef689 基线：1000 runtime 盒 0/82 maxΔ 0.18 + conformance paint 0%/blob 1/墨重 11.7%；390 盒 0/82 maxΔ 0.33 + blob 0/墨重 7.4%；#180 同表）。本 README 正文沿革保留，不重复全文。
