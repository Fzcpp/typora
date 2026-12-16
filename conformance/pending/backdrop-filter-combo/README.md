# #153 backdrop-filter-combo（待修/深化 · 探针官 E4 2026-12-16；U7 已修单元素，本例测组合语义）

**状态**：适配层存在组合缺口（见下「两个可分离缺陷」），已确认 FAIL；未登记进 `conformance/cases.json`（复制到 cases/ 临时登记做本地验证后已恢复，不留红门）。编号 **153** 由 Chief 预留。

## 机制（高对比蓝 #2d6cdf/橙 #ff9f43 条纹底 + 半透明玻璃 rgba(255,255,255,.22) + backdrop-filter: blur(8px)）
- ① `baseline`：单元素 backdrop-filter（面板 [16,16,280,180]、玻璃 [28,28,240,132]）——U7 声称已修单元素，本例做回归对照。
- ② `wrap-opacity`：祖先 opacity .55 包住面板（[312,28,280,180]）+玻璃（[324,28,240,132]）（opacity 组内绘制顺序/采样）。
- ③ `rounded`：面板 [16,224,280,180] 圆角 48 + overflow:hidden，玻璃 border-radius 32（backdrop 圆角裁剪）。
- ④ `wrap-transform`：祖先 transform: translate(48px,32px)，面板未变换 [312,236,280,180]、视觉 [360,268,...]，玻璃视觉 [372,268,240,132]（采样/UV 是否随世界变换）。

## 最小复现
`conformance/pending/backdrop-filter-combo/index.html` + `style.css`。复制到 `conformance/cases/backdrop-filter-combo` 并在 `cases.json` 临时登记 #153 后：
```powershell
$env:CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe"
node tools\golden.mjs --case backdrop-filter-combo
node tools\reference.mjs --case backdrop-filter-combo
node tools\runtime-layout.mjs --case backdrop-filter-combo --emit-dir out\runtime --verbose
node tools\conformance-typora.mjs --only=backdrop-filter-combo --out verify-output\conformance-explore
```

## 原版 vs 适配（Chrome 159.0.8154.59）
- **判定**：**FAIL** · `paint 10.97%` · `连通块 6440px` · `墨迹 0px` · `墨重 0.0%` · `盒 11/12` · 原因 `paint+blob+rects`。未掩码像素差（>32/通道）总 90847px（18.93%）：① 19200px ② 14448px ③ 25903px ④ 27936px。

**缺陷 A（判定路径 backdrop 未生效；最重要）**
- 四面板玻璃层都是锐利原条纹（蓝 rgb(91,140,230)、橙），未见任何模糊；采样：baseline 玻璃中心 ref rgb(120,147,208) vs adapted rgb(91,140,230)；opacity 玻璃中心 ref rgb(71,88,123) vs adapted rgb(56,85,137)；rounded/transform 玻璃中心同 baseline。
- `tools/golden.mjs` 的 `STYLE_KEYS` 未采集 `backdropFilter`（与 `filter/clipPath` 同类缺口）：golden 节点无该键，`src/render-golden.js` 的 `backdropRadiusOf` 因此取 0，`renderer.draw` 不会进 backdrop 路径。修判定路径需先补采集键并由原版 Chrome 重生成 golden。
- 注：生产路径 `src/page/scene.js` 同样读 `style.backdropFilter`（U7 已含 opacity 组内同步），但 compat 编译 `backdropFilter` 后由浏览器 computed 给 golden，本批未做 scene 路径二次验证（E4 只走判定门）。

**缺陷 B（margin 折叠导致全部上移 12px；运行时盒错、不受 blur 采集问题影响）**
- 运行时表玻璃/面板 y 统一比 Chrome 少 12px：baseline 玻璃 want [28,28,...] got [28,16,...]；opacity 包裹 want [312,16,280,192] got [312,16,280,180]（包内 panel y 28 vs 16）；rounded 面板 want y=224 got y=212；transform 包裹 want [312,224,...] got [312,212,...]；body/board 高 want 432 got 408。根源：`.glass{margin:12px 0 0 12px}` 的 margin-top 穿出 panel（panel 无 border/padding）——Chrome 此面板形态下 margin 不穿出（golden 玻璃 y=28），内核把它穿出到 y=16；且 wrap-opacity/wrap-transform 的包高少了 12（want 192 got 180）。
- 即便先修缺陷 A（补 blur），缺陷 B 仍会让 `rects`（12/12 盒）继续 FAIL——需布局官单独确认 margin-collapse 在「子盒带 backdrop-filter、父盒无 BFC」组合下的规则（浏览器把 backdrop-filter 元素视为不穿出？或 panel 需要 overflow 之外的 containment——③ 面板有 overflow:hidden，同样 Δ12，说明穿出并非 overflow 门）。

## 怀疑层与优先级
- 缺陷 A → 渲染/工具层（golden 采集 + render-golden 出图前序）：补 `backdropFilter`/`WebkitBackdropFilter` 采集键，再验证 `backdropRadiusOf`→`draw` 的 opacity 组/圆角/transform 子路径（②③④ 目前全量不可见，需修完缺陷 A 再分面板判读）。
- 缺陷 B → 布局层（margin collapse 穿出判定）。
- **优先级**：P1（渲染组合缺口；现有 alpha-over-backdrop 只考 alpha 合成，未覆盖 backdrop-filter 任何组合）。

## 证据
`verify-output\conformance\backdrop-filter-combo\reference.png`、`verify-output\conformance-explore\backdrop-filter-combo\{adapted,diff}.png`、`verify-output\conformance-explore\report-e4-153-backdrop-filter-combo.json`。
